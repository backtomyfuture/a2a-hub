// 多租户运行时池（TenantPool）与可靠唤醒调度器（PR07–08）。
// 职责：
// 1) 单户单写与单飞并发加载：cold -> loading -> hot -> draining -> cold，禁止双开；
// 2) 开库前按 IP / 户 / 全站限频（429），满载按槽位保护已有租户与关键动作（503 + Retry-After）；
// 3) 首次加载前先提交平台 dirty=1 + generation，正常卸载在 drain + 计算最早到期 + 关库后按 generation 条件清 dirty；
// 4) 提前 5 秒预热但不提前派单，到点立即执行到期业务；异常重启优先扫描 dirty / 到期 / 缺索引活跃户并周期分批核对；
// 5) 冷户维护与业务错峰、不刷新用户活跃时间、完成即释放；默认安全（状态不明保活、停机失败留 dirty 禁重开）。

import fs from "node:fs";
import path from "node:path";
import { PoolRateLimiter, TenantReplayStore } from "./rate-limit.mjs";
import {
  collectRuntimeActiveReasons,
  computeTenantWakeSchedule,
  DEFAULT_IDEMPOTENCY_MAX_AGE_MS,
  DEFAULT_OAUTH_CLIENT_MAX_AGE_MS,
  executeTenantDueWork,
  executeTenantMaintenance,
  WakeIndexStore,
} from "./wake-index.mjs";

const DEFAULT_MAX_HOT = 16;
const DEFAULT_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_PREWARM_LEAD_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_RECONCILE_BATCH_SIZE = 20;
const DEFAULT_RECOVERY_CONCURRENCY = 4;
const DEFAULT_MAINTENANCE_CONCURRENCY = 1;
const DEFAULT_LOAD_BACKOFF_BASE_MS = 1_000;
const DEFAULT_LOAD_BACKOFF_MAX_MS = 60_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 10_000;

function makePoolError(message, { status = 503, code = "pool_error", retryAfterSec = null, cause = null } = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  if (retryAfterSec !== null && retryAfterSec !== undefined) {
    err.retryAfterSec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  }
  if (cause) err.cause = cause;
  return err;
}

function makeAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  err.status = 499;
  err.statusCode = 499;
  return err;
}

function normalizePositiveInt(raw, fallback, min = 1) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function normalizeNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function validateConfigDir(dir) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw makePoolError("configDirFor 返回了空路径", { status: 500, code: "invalid_config_dir" });
  }
  if (dir.includes("\0")) {
    throw makePoolError("configDirFor 路径包含非法空字符", { status: 400, code: "invalid_config_dir" });
  }
  if (!path.isAbsolute(dir)) {
    throw makePoolError(`configDirFor 必须返回绝对路径: ${dir}`, { status: 500, code: "invalid_config_dir" });
  }
  const normalized = path.normalize(dir);
  const parsed = path.parse(normalized);
  if (normalized === parsed.root) {
    throw makePoolError("configDirFor 不允许指向文件系统根目录", { status: 500, code: "invalid_config_dir" });
  }
  const segments = dir.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw makePoolError("configDirFor 路径禁止包含 .. 越界段", { status: 400, code: "invalid_config_dir" });
  }
  try {
    const st = fs.lstatSync(normalized);
    if (st.isSymbolicLink()) {
      throw makePoolError("configDirFor 目标目录禁止为符号链接", { status: 400, code: "symlink_config_dir" });
    }
    if (!st.isDirectory()) {
      throw makePoolError("configDirFor 目标路径必须是目录", { status: 500, code: "invalid_config_dir" });
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  return normalized;
}

function waitPromiseWithTimeoutAndSignal(promise, { timeoutMs, signal = null, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimer(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          makePoolError("等待租户状态切换超时，请稍后重试", {
            status: 503,
            code: "tenant_wait_timeout",
            retryAfterSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
          })
        );
      }, timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    }

    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function withTimeout(promise, timeoutMs, label, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimer(() => {
      if (settled) return;
      settled = true;
      reject(
        makePoolError(`${label} 超时 (${timeoutMs}ms)`, {
          status: 503,
          code: `${label}_timeout`,
          retryAfterSec: 5,
        })
      );
    }, timeoutMs);
    if (timer && typeof timer.unref === "function") timer.unref();

    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        reject(err);
      }
    );
  });
}

async function runWithConcurrency(items, limit, worker) {
  if (!items.length) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: cap }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export class TenantPool {
  constructor({
    db,
    load,
    configDirFor,
    maxHot = DEFAULT_MAX_HOT,
    idleTtlMs = DEFAULT_IDLE_TTL_MS,
    autoUnload = undefined,
    autoEvict = undefined,
    maxTenants = Infinity,
    maxCommittedHot = undefined,
    interactiveSlots = undefined,
    wakeReservedSlots = undefined,
    maxLongPollHot = undefined,
    prewarmLeadMs = DEFAULT_PREWARM_LEAD_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
    reconcileBatchSize = DEFAULT_RECONCILE_BATCH_SIZE,
    recoveryConcurrency = DEFAULT_RECOVERY_CONCURRENCY,
    maintenanceConcurrency = DEFAULT_MAINTENANCE_CONCURRENCY,
    maintenanceStaggerMs = 0,
    loadBackoffBaseMs = DEFAULT_LOAD_BACKOFF_BASE_MS,
    loadBackoffMaxMs = DEFAULT_LOAD_BACKOFF_MAX_MS,
    drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    queueWaitTimeoutMs = DEFAULT_QUEUE_WAIT_TIMEOUT_MS,
    approvalTimeoutMin = undefined,
    idempotencyMaxAgeMs = DEFAULT_IDEMPOTENCY_MAX_AGE_MS,
    oauthClientMaxAgeMs = DEFAULT_OAUTH_CLIENT_MAX_AGE_MS,
    driveHotDueWork = false,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    rateLimiter = null,
    replayStore = null,
    onLifecycleEvent = null,
    logger = console,
  } = {}) {
    if (!db) throw new Error("TenantPool 需要平台 DatabaseSync 实例 (db)");
    if (typeof load !== "function") throw new Error("TenantPool 需要异步 load(tenant) 函数");
    if (typeof configDirFor !== "function") throw new Error("TenantPool 需要 configDirFor(tenant) 函数");

    this.db = db;
    this.loadFn = load;
    this.configDirFor = configDirFor;
    this.wakeIndex = new WakeIndexStore(db);

    this.maxHot = normalizePositiveInt(maxHot, DEFAULT_MAX_HOT, 1);
    this.idleTtlMs =
      idleTtlMs === Infinity
        ? Infinity
        : normalizeNonNegativeInt(idleTtlMs, DEFAULT_IDLE_TTL_MS);
    // 默认关闭自动卸载（安全保守模式，仅显式开启 autoUnload: true 后执行空闲与唤醒后自动卸载）。
    this.autoUnload =
      autoUnload !== undefined
        ? Boolean(autoUnload)
        : autoEvict !== undefined
          ? Boolean(autoEvict)
          : false;

    this.maxTenants =
      maxTenants === Infinity ? Infinity : normalizePositiveInt(maxTenants, Infinity, 1);

    // 显式区分总槽位、到期保留槽、交互槽、常驻承诺名额与长轮询上限，保证长轮询不会耗尽到期唤醒容量。
    if (wakeReservedSlots !== undefined) {
      this.wakeReservedSlots = Math.min(this.maxHot - 1, normalizeNonNegativeInt(wakeReservedSlots, 0));
      this.interactiveSlots =
        interactiveSlots !== undefined
          ? Math.min(this.maxHot - this.wakeReservedSlots, normalizePositiveInt(interactiveSlots, this.maxHot - this.wakeReservedSlots, 1))
          : Math.max(1, this.maxHot - this.wakeReservedSlots);
    } else if (interactiveSlots !== undefined) {
      this.interactiveSlots = Math.min(this.maxHot, normalizePositiveInt(interactiveSlots, this.maxHot, 1));
      this.wakeReservedSlots = Math.max(0, this.maxHot - this.interactiveSlots);
    } else {
      this.wakeReservedSlots = 0;
      this.interactiveSlots = this.maxHot;
    }

    this.maxCommittedHot =
      maxCommittedHot !== undefined
        ? Math.min(this.interactiveSlots, normalizePositiveInt(maxCommittedHot, this.interactiveSlots, 1))
        : this.interactiveSlots;

    this._explicitMaxLongPollHot =
      maxLongPollHot !== undefined
        ? Math.min(this.interactiveSlots, normalizePositiveInt(maxLongPollHot, this.interactiveSlots, 1))
        : null;
    this.maxLongPollHot = this._resolveMaxLongPollHot();

    this.prewarmLeadMs = normalizeNonNegativeInt(prewarmLeadMs, DEFAULT_PREWARM_LEAD_MS);
    this.pollIntervalMs = normalizePositiveInt(pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 10);
    this.reconcileIntervalMs = normalizeNonNegativeInt(reconcileIntervalMs, DEFAULT_RECONCILE_INTERVAL_MS);
    this.reconcileBatchSize = normalizePositiveInt(reconcileBatchSize, DEFAULT_RECONCILE_BATCH_SIZE, 1);
    this.recoveryConcurrency = normalizePositiveInt(recoveryConcurrency, DEFAULT_RECOVERY_CONCURRENCY, 1);
    this.maintenanceConcurrency = normalizePositiveInt(maintenanceConcurrency, DEFAULT_MAINTENANCE_CONCURRENCY, 1);
    this.maintenanceStaggerMs = normalizeNonNegativeInt(maintenanceStaggerMs, 0);
    this.loadBackoffBaseMs = normalizePositiveInt(loadBackoffBaseMs, DEFAULT_LOAD_BACKOFF_BASE_MS, 10);
    this.loadBackoffMaxMs = normalizePositiveInt(loadBackoffMaxMs, DEFAULT_LOAD_BACKOFF_MAX_MS, this.loadBackoffBaseMs);
    this.drainTimeoutMs = normalizePositiveInt(drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS, 50);
    this.queueWaitTimeoutMs = normalizePositiveInt(queueWaitTimeoutMs, DEFAULT_QUEUE_WAIT_TIMEOUT_MS, 50);

    this.approvalTimeoutMin = approvalTimeoutMin;
    this.idempotencyMaxAgeMs = idempotencyMaxAgeMs;
    this.oauthClientMaxAgeMs = oauthClientMaxAgeMs;
    this.driveHotDueWork = Boolean(driveHotDueWork);

    this._now = typeof now === "function" ? now : () => Date.now();
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this.rateLimiter = rateLimiter || new PoolRateLimiter({ enabled: false });
    this.replayStore = replayStore || new TenantReplayStore();
    this.onLifecycleEvent = typeof onLifecycleEvent === "function" ? onLifecycleEvent : null;
    this.logger = logger;

    this._entries = new Map(); // tenantId -> Entry
    this._started = false;
    this._stopping = false;
    this._pollTimer = null;
    this._tickInFlight = null;
    this._startupRecoveryPromise = null;
    this._lastReconcileAt = 0;
    this._reconcileCursor = "";
    this._lastMaintenanceAt = 0;
  }

  now() {
    return Number(this._now());
  }

  _resolveMaxLongPollHot() {
    if (this._explicitMaxLongPollHot !== null) {
      return this._explicitMaxLongPollHot;
    }
    if (this.wakeReservedSlots > 0) {
      return this.interactiveSlots;
    }
    // 常驻模式（autoUnload=false）未显式划分到期保留槽时，所有承诺常驻交互槽位均允许保活，
    // 避免最后一位承诺常驻用户始终无法保持长轮询/SSE；
    // 自动卸载模式（autoUnload=true）且总容量 >= 2 时默认留出 1 槽给到期唤醒。
    if (!this.autoUnload) {
      return this.interactiveSlots;
    }
    return this.maxHot >= 2 ? Math.max(1, this.interactiveSlots - 1) : 1;
  }

  get autoEvict() {
    return this.autoUnload;
  }

  set autoEvict(enabled) {
    this.autoUnload = Boolean(enabled);
    this.maxLongPollHot = this._resolveMaxLongPollHot();
  }

  setAutoUnload(enabled) {
    this.autoUnload = Boolean(enabled);
    this.maxLongPollHot = this._resolveMaxLongPollHot();
  }

  setAutoEvict(enabled) {
    this.autoUnload = Boolean(enabled);
    this.maxLongPollHot = this._resolveMaxLongPollHot();
  }

  _emit(phase, detail = {}) {
    if (!this.onLifecycleEvent) return;
    this.onLifecycleEvent(phase, detail);
  }

  _assertTenantActiveState(state) {
    if (!state || state === "active") return;
    const status = state === "deleted" || state === "deleting" ? 410 : 403;
    throw makePoolError(`租户当前状态不可服务: ${state}`, {
      status,
      code: state === "suspended" ? "tenant_suspended" : "tenant_not_active",
    });
  }

  _resolveTenantRecord(tenantOrId) {
    if (typeof tenantOrId === "string") {
      const tid = tenantOrId.trim();
      if (!tid) throw makePoolError("缺少 tenant.id", { status: 400, code: "invalid_tenant" });
      const row = this.wakeIndex.getTenant(tid);
      if (row) {
        this._assertTenantActiveState(row.state);
        return row;
      }
      return { id: tid, state: "active" };
    }
    if (!tenantOrId || typeof tenantOrId !== "object" || !String(tenantOrId.id || "").trim()) {
      throw makePoolError("缺少有效的 tenant 对象", { status: 400, code: "invalid_tenant" });
    }
    const tid = String(tenantOrId.id).trim();
    this._assertTenantActiveState(tenantOrId.state);
    const dbRow = this.wakeIndex.getTenant(tid);
    if (dbRow) {
      this._assertTenantActiveState(dbRow.state);
      return { ...tenantOrId, ...dbRow };
    }
    return { ...tenantOrId, id: tid };
  }

  _occupiedEntries() {
    const list = [];
    for (const entry of this._entries.values()) {
      if (entry.state === "loading" || entry.state === "hot" || entry.state === "draining") {
        list.push(entry);
      }
    }
    return list;
  }

  _countOccupiedSlots() {
    return this._occupiedEntries().length;
  }

  _countInteractiveOccupiedSlots() {
    let n = 0;
    for (const entry of this._entries.values()) {
      if (entry.state !== "loading" && entry.state !== "hot" && entry.state !== "draining") continue;
      if (entry.slotClass === "interactive" || entry.slotClass === "longpoll") n += 1;
    }
    return n;
  }

  _countLongPollTenants() {
    let n = 0;
    for (const entry of this._entries.values()) {
      if (entry.state !== "loading" && entry.state !== "hot") continue;
      if (entry.longPollRefs > 0 || entry.pendingLongPollAcquirers > 0) n += 1;
    }
    return n;
  }

  _hasRuntimeWorkload(runtime, now = this.now()) {
    const reasons = collectRuntimeActiveReasons(runtime, now);
    if (reasons.length === 0) return false;

    let idleStatus = null;
    if (runtime && typeof runtime.getIdleStatus === "function") {
      try {
        idleStatus = runtime.getIdleStatus(now);
      } catch {
        return true;
      }
    }

    const counts =
      idleStatus && typeof idleStatus === "object" && idleStatus.counts && typeof idleStatus.counts === "object"
        ? idleStatus.counts
        : null;

    for (const reason of reasons) {
      if (
        reason === "sse_connected" ||
        reason === "longpoll_connected" ||
        reason === "broker_waiters_active"
      ) {
        continue;
      }
      if (reason === "http_in_flight") {
        if (!counts) return true;
        const httpCount = Number(counts.http || 0);
        const waitHttpCount = Number(counts.sse || 0) + Number(counts.longpoll || 0);
        if (!Number.isFinite(httpCount) || !Number.isFinite(waitHttpCount) || httpCount > waitHttpCount) {
          return true;
        }
        continue;
      }
      // 其余任意活跃原因（draining、async_callbacks_in_flight、schedule_checks_in_flight、
      // mcp_events、wake_channels、active_tasks、running_workflows、pending_advances、未知/异常等）均视为工作负载。
      return true;
    }

    return false;
  }

  _isEntryBusy(entry, now = this.now()) {
    if (!entry || entry.state === "cold") return false;
    if (entry.state === "loading" || entry.state === "draining") return true;
    if (entry.state !== "hot") return false;
    // 纯 SSE / Agent 或设备空等长轮询仅占驻留名额，不单独计为工作负载；
    // 存在非长轮询句柄（普通/重型请求、调度唤醒、维护等）或运行时存在实际工作负载时才计为忙。
    const nonLongPollRefs = Math.max(0, entry.refs - entry.longPollRefs);
    const nonLongPollPending = Math.max(0, entry.pendingAcquirers - entry.pendingLongPollAcquirers);
    if (nonLongPollRefs > 0 || nonLongPollPending > 0) return true;
    if (entry.prewarmUntil && now < entry.prewarmUntil) return true;
    if (entry.pendingWakeAt !== null && entry.pendingWakeAt !== undefined && now >= entry.pendingWakeAt) {
      return true;
    }
    return this._hasRuntimeWorkload(entry.runtime, now);
  }

  _countBusySlots(now = this.now()) {
    let n = 0;
    for (const entry of this._entries.values()) {
      if (this._isEntryBusy(entry, now)) n += 1;
    }
    return n;
  }

  _countBusyWakeSlots(now = this.now()) {
    let n = 0;
    for (const entry of this._entries.values()) {
      if (entry.slotClass !== "wake" && entry.slotClass !== "maintenance") continue;
      if (this._isEntryBusy(entry, now)) n += 1;
    }
    return n;
  }

  _isResidentSignupAtCapacity() {
    if (this.autoUnload) return false;
    return (
      this._countOccupiedSlots() >= this.maxHot ||
      this._countInteractiveOccupiedSlots() >= this.interactiveSlots
    );
  }

  _hasTenantActiveSlot(tenantId) {
    if (!tenantId) return false;
    const entry = this._entries.get(String(tenantId).trim());
    return Boolean(entry && (entry.state === "hot" || entry.state === "loading" || entry.state === "draining"));
  }

  isOverloaded(now = this.now()) {
    const occupied = this._countOccupiedSlots();
    if (occupied < this.maxHot) return false;
    if (this.autoUnload) return true;
    // 常驻模式（autoUnload=false）区分驻留数量与实际工作负载：
    // 已驻留且空闲（或仅维持纯 SSE / 空等长轮询）的租户不会触发永久 503；
    // 仅当显式预留的到期唤醒槽正在承压，或实际忙工作负载达到交互容量上限时才对高成本动作让路。
    if (this.wakeReservedSlots > 0 && this._countBusyWakeSlots(now) > 0) {
      return true;
    }
    return this._countBusySlots(now) >= this.interactiveSlots;
  }

  // 统一准入检查：满载时优先拒绝开户、导出与高成本查询，保护已有心跳、审批、回执与取消。
  checkAdmission({
    kind = "interactive",
    tenantId = null,
    ip = null,
    cost = "normal",
    now = this.now(),
  } = {}) {
    if (this._stopping) {
      return {
        allowed: false,
        status: 503,
        code: "pool_stopping",
        retryAfterSec: 5,
      };
    }

    const effectiveCost =
      kind === "signup" || kind === "export" || kind === "fts" || kind === "download"
        ? "heavy"
        : kind === "heartbeat" || kind === "approval" || kind === "receipt" || kind === "cancel"
          ? "critical"
          : cost;

    if (kind === "signup" && Number.isFinite(this.maxTenants)) {
      try {
        const hasTenants = Boolean(
          this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'").get()
        );
        if (hasTenants) {
          const cnt = Number(
            this.db.prepare("SELECT COUNT(*) AS cnt FROM tenants WHERE state IN ('provisioning', 'active', 'suspended')").get()?.cnt || 0
          );
          if (cnt >= this.maxTenants) {
            return {
              allowed: false,
              status: 503,
              code: "signup_capacity_full",
              retryAfterSec: 60,
            };
          }
        }
      } catch {}
    }

    // 满载卸载保护：高成本操作先行让路，已热租户的关键控制动作直接放行。
    const overloaded = this.isOverloaded(now);
    if (overloaded && effectiveCost === "heavy") {
      return {
        allowed: false,
        status: 503,
        code: "pool_overloaded_shed",
        retryAfterSec: 10,
      };
    }

    if (kind === "signup" && this._isResidentSignupAtCapacity()) {
      return {
        allowed: false,
        status: 503,
        code: "signup_capacity_full",
        retryAfterSec: 60,
      };
    }

    if (tenantId && kind !== "signup" && !this._hasTenantActiveSlot(tenantId)) {
      const coldPurpose =
        kind === "wake" || kind === "prewarm" || kind === "recovery" || kind === "maintenance" || kind === "longpoll"
          ? kind
          : "interactive";
      if (
        !this._canAcquireSlotForColdTenant(coldPurpose, now) &&
        !this._findExpiredIdleCandidate(now, String(tenantId).trim())
      ) {
        return {
          allowed: false,
          status: 503,
          code: coldPurpose === "longpoll" ? "longpoll_capacity_exhausted" : "pool_at_capacity",
          retryAfterSec: 5,
        };
      }
    }

    const rl = this.rateLimiter.checkPreOpen({
      ip,
      tenantId,
      cost: effectiveCost,
      now,
    });
    if (!rl.allowed) {
      return {
        allowed: false,
        status: 429,
        code: rl.code || "rate_limited",
        retryAfterSec: rl.retryAfterSec,
      };
    }

    if (kind && this.rateLimiter.budgetBuckets?.has(kind)) {
      const budgetRes = this.rateLimiter.consumeBudget(kind, {
        tenantId: tenantId || "global",
        cost: 1,
        now,
      });
      if (!budgetRes.allowed) {
        return {
          allowed: false,
          status: 429,
          code: budgetRes.code || "budget_exceeded",
          retryAfterSec: budgetRes.retryAfterSec,
        };
      }
    }

    return { allowed: true, status: 200, retryAfterSec: 0 };
  }

  consumeBudget(kind, { tenantId = "global", cost = 1, now = this.now() } = {}) {
    const isHeavyKind = kind === "export" || kind === "fts" || kind === "download" || kind === "signup";
    if (this.isOverloaded(now) && isHeavyKind) {
      return {
        allowed: false,
        status: 503,
        code: "pool_overloaded_shed",
        retryAfterSec: 10,
      };
    }
    if (kind === "signup" && this._isResidentSignupAtCapacity()) {
      return {
        allowed: false,
        status: 503,
        code: "signup_capacity_full",
        retryAfterSec: 60,
      };
    }
    if (
      (kind === "export" || kind === "fts" || kind === "download") &&
      tenantId &&
      tenantId !== "global" &&
      !this._hasTenantActiveSlot(tenantId) &&
      !this._canAcquireSlotForColdTenant("interactive", now) &&
      !this._findExpiredIdleCandidate(now, String(tenantId).trim())
    ) {
      return {
        allowed: false,
        status: 503,
        code: "pool_at_capacity",
        retryAfterSec: 5,
      };
    }
    const res = this.rateLimiter.consumeBudget(kind, { tenantId, cost, now });
    if (!res.allowed) {
      return {
        allowed: false,
        status: 429,
        code: res.code,
        retryAfterSec: res.retryAfterSec,
      };
    }
    return { allowed: true, status: 200, remaining: res.remaining, retryAfterSec: 0 };
  }

  _isEntryIdleForEviction(entry, now) {
    if (!entry || entry.state !== "hot") return { idle: false, reasons: ["not_hot"] };
    if (entry.pendingAcquirers > 0) {
      return { idle: false, reasons: ["pending_acquirers"] };
    }
    if (entry.refs > 0) {
      const activeReasons = [...entry.reasonCounts.entries()]
        .filter(([, cnt]) => cnt > 0)
        .map(([r]) => `ref:${r}`);
      return { idle: false, reasons: activeReasons.length ? activeReasons : ["active_refs"] };
    }
    if (entry.prewarmUntil && now < entry.prewarmUntil) {
      return { idle: false, reasons: ["prewarm_hold"] };
    }
    if (entry.pendingWakeAt !== null && entry.pendingWakeAt !== undefined && now >= entry.pendingWakeAt) {
      return { idle: false, reasons: ["pending_due_wake"] };
    }
    const runtimeReasons = collectRuntimeActiveReasons(entry.runtime, now);
    if (runtimeReasons.length > 0) {
      return { idle: false, reasons: runtimeReasons };
    }
    // 校验可恢复性：若无法只读计算下次唤醒时间，默认安全保持常驻，绝不盲目卸载
    try {
      const schedule = computeTenantWakeSchedule(entry.runtime, now, {
        approvalTimeoutMin: this.approvalTimeoutMin,
        idempotencyMaxAgeMs: this.idempotencyMaxAgeMs,
        oauthClientMaxAgeMs: this.oauthClientMaxAgeMs,
      });
      if (schedule.wakeAt !== null && schedule.wakeAt <= now && schedule.reason === "workflow.pending_advance") {
        return { idle: false, reasons: ["pending_advance_due"] };
      }
    } catch {
      return { idle: false, reasons: ["wake_schedule_error"] };
    }
    return { idle: true, reasons: [] };
  }

  _isIdleTtlExpired(entry, now) {
    if (this.idleTtlMs === Infinity) return false;
    // 后台维护/定时唤醒加载的租户 lastUserActivityAt 为 0，无用户请求到达时完成即释放；
    // 有用户交互的租户严格按 lastUserActivityAt 计时，后台维护或探针绝不延长该时间。
    if (entry.lastUserActivityAt === 0) return true;
    return now - entry.lastUserActivityAt >= this.idleTtlMs;
  }

  _findExpiredIdleCandidate(now, excludeTenantId = "") {
    if (!this.autoEvict) return null;
    let best = null;
    for (const entry of this._entries.values()) {
      if (entry.tenantId === excludeTenantId) continue;
      if (entry.state !== "hot") continue;
      if (!this._isIdleTtlExpired(entry, now)) continue;
      const idleCheck = this._isEntryIdleForEviction(entry, now);
      if (!idleCheck.idle) continue;
      if (!best || entry.lastUserActivityAt < best.lastUserActivityAt) {
        best = entry;
      }
    }
    return best;
  }

  _canAcquireSlotForColdTenant(purpose, now) {
    const occupied = this._countOccupiedSlots();
    const isWakeClass = purpose === "wake" || purpose === "prewarm" || purpose === "recovery";
    const isMaintClass = purpose === "maintenance";
    const isLongPoll = purpose === "longpoll";

    if (isWakeClass) {
      return occupied < this.maxHot;
    }
    if (isMaintClass) {
      // 维护严格让位于业务，仅在留有到期余量时执行
      const maintCap = Math.max(1, this.maxHot - this.wakeReservedSlots);
      return occupied < maintCap;
    }
    if (isLongPoll) {
      if (occupied >= this.maxHot) return false;
      if (this._countInteractiveOccupiedSlots() >= this.interactiveSlots) return false;
      return this._countLongPollTenants() < this.maxLongPollHot;
    }
    // interactive / priority
    if (occupied >= this.maxHot) return false;
    return this._countInteractiveOccupiedSlots() < this.interactiveSlots;
  }

  async _ensureSlotForColdTenant(tenantId, purpose, now) {
    if (this._canAcquireSlotForColdTenant(purpose, now)) {
      return true;
    }
    // 满载时仅允许回收「已明确超过 idleTtlMs 且完全空闲」的租户，绝不挤走活跃或尚在保活期内的其他租户。
    const candidate = this._findExpiredIdleCandidate(now, tenantId);
    if (candidate) {
      try {
        await this._unloadEntry(candidate, { reason: "idle_ttl_reclaim" });
      } catch {}
      if (this._canAcquireSlotForColdTenant(purpose, this.now())) {
        return true;
      }
    }
    return false;
  }

  _grantHandle(entry, { purpose = "interactive", reason = "", touchActivity = undefined, now = this.now() } = {}) {
    const effectiveTouch =
      touchActivity !== undefined
        ? Boolean(touchActivity)
        : purpose === "interactive" || purpose === "longpoll" || purpose === "priority";
    const refReason = String(reason || purpose || "interactive");
    const isLongPoll = purpose === "longpoll" || refReason === "longpoll";

    entry.refs += 1;
    entry.reasonCounts.set(refReason, (entry.reasonCounts.get(refReason) || 0) + 1);
    if (effectiveTouch) {
      entry.lastUserActivityAt = Math.max(entry.lastUserActivityAt, now);
      entry.evictAfterRelease = false;
      if (entry.slotClass !== "interactive" && entry.slotClass !== "longpoll") {
        entry.slotClass = isLongPoll ? "longpoll" : "interactive";
      }
    }
    if (isLongPoll) {
      entry.longPollRefs += 1;
      entry.slotClass = "longpoll";
    }

    const gen = entry.generation;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // 仅扣减归属代次的引用，绝不误伤重建后的新一代运行时
      if (entry.generation !== gen) return;
      entry.refs = Math.max(0, entry.refs - 1);
      if (isLongPoll) {
        entry.longPollRefs = Math.max(0, entry.longPollRefs - 1);
        if (entry.longPollRefs === 0 && entry.slotClass === "longpoll") {
          entry.slotClass = "interactive";
        }
      }
      const prevCnt = entry.reasonCounts.get(refReason) || 0;
      if (prevCnt <= 1) {
        entry.reasonCounts.delete(refReason);
      } else {
        entry.reasonCounts.set(refReason, prevCnt - 1);
      }
      entry.lastRefReleasedAt = this.now();

      if (entry.refs === 0 && entry._zeroRefWaiters.length > 0) {
        const waiters = entry._zeroRefWaiters.splice(0, entry._zeroRefWaiters.length);
        for (const resolve of waiters) resolve();
      }

      if (entry.refs === 0 && entry.evictAfterRelease && this.autoEvict && entry.state === "hot") {
        const tNow = this.now();
        if (entry.lastUserActivityAt === 0 && this._isEntryIdleForEviction(entry, tNow).idle) {
          void this._unloadEntry(entry, { reason: "post_background_release" }).catch(() => {});
        }
      }
    };

    return {
      runtime: entry.runtime,
      release,
      generation: gen,
      tenantId: entry.tenantId,
    };
  }

  async acquire(
    tenantOrId,
    {
      purpose = "interactive",
      reason = "",
      touchActivity = undefined,
      ip = null,
      signal = null,
      cost = "normal",
    } = {}
  ) {
    if (signal?.aborted) throw makeAbortError();
    if (this._stopping) {
      throw makePoolError("运行时池正在关闭，暂不接受新请求", {
        status: 503,
        code: "pool_stopping",
        retryAfterSec: 5,
      });
    }

    const now = this.now();
    const tenant = this._resolveTenantRecord(tenantOrId);
    const tenantId = String(tenant.id);

    // 1) 开库前先执行路径校验（拒绝相对路径、越界、符号链接）与限频/预算检查
    const configDir = validateConfigDir(this.configDirFor(tenant));

    const isInternal = purpose === "wake" || purpose === "prewarm" || purpose === "maintenance" || purpose === "recovery";
    if (!isInternal) {
      const existingHot = this._entries.get(tenantId);
      const isAlreadyHot = existingHot && existingHot.state === "hot";
      // 满载卸载策略：高成本请求先行让路，已热租户的关键动作（heartbeat/approval/receipt/cancel）受保护。
      if (cost === "heavy" && this.isOverloaded(now)) {
        throw makePoolError("服务当前负载较高，高成本操作暂缓执行，请稍后重试", {
          status: 503,
          code: "pool_overloaded_shed",
          retryAfterSec: 10,
        });
      }
      if (!isAlreadyHot || cost !== "critical") {
        this.rateLimiter.assertPreOpen({ ip, tenantId, cost, now });
      }
    }

    while (true) {
      if (signal?.aborted) throw makeAbortError();
      if (this._stopping) {
        throw makePoolError("运行时池正在关闭", { status: 503, code: "pool_stopping", retryAfterSec: 5 });
      }

      const curNow = this.now();
      let entry = this._entries.get(tenantId);

      // 停机/排空失败的异常残留：禁止并发重开，保护数据一致性
      if (entry && entry.stopFailed) {
        throw makePoolError("租户上次卸载异常未恢复，已禁止并发重开", {
          status: 503,
          code: "tenant_unload_failed",
          retryAfterSec: 15,
        });
      }

      // 正在卸载（draining）：新请求排队等待卸载完成再重建，超时返回 503 Retry-After，绝不双开
      if (entry && entry.state === "draining") {
        if (entry.suspended) {
          throw makePoolError("租户已暂停服务", { status: 403, code: "tenant_suspended" });
        }
        await waitPromiseWithTimeoutAndSignal(entry.drainPromise, {
          timeoutMs: this.queueWaitTimeoutMs,
          signal,
          setTimer: this._setTimer,
          clearTimer: this._clearTimer,
        });
        const freshAfterDrain = this.wakeIndex.getTenant(tenantId);
        if (freshAfterDrain) this._assertTenantActiveState(freshAfterDrain.state);
        continue;
      }

      // 已热（hot）：直接复用并计数（无需占用新槽位）
      if (entry && entry.state === "hot") {
        if (entry.suspended) {
          throw makePoolError("租户已暂停服务", { status: 403, code: "tenant_suspended" });
        }
        // 已热租户新增 longpoll 时仍需校验长轮询上限（若当前未持有活跃长轮询连接）
        if (
          purpose === "longpoll" &&
          entry.longPollRefs === 0 &&
          this._countLongPollTenants() >= this.maxLongPollHot
        ) {
          throw makePoolError("长轮询名额已满，请稍后重试", {
            status: 503,
            code: "longpoll_capacity_exhausted",
            retryAfterSec: 5,
          });
        }
        return this._grantHandle(entry, { purpose, reason, touchActivity, now: curNow });
      }

      // 正在加载（loading）：严格单飞复用同一个 loadPromise
      if (entry && entry.state === "loading") {
        if (entry.suspended) {
          throw makePoolError("租户已暂停服务", { status: 403, code: "tenant_suspended" });
        }
        const isLpWaiter = purpose === "longpoll";
        if (
          isLpWaiter &&
          entry.longPollRefs === 0 &&
          entry.pendingLongPollAcquirers === 0 &&
          this._countLongPollTenants() >= this.maxLongPollHot
        ) {
          throw makePoolError("长轮询名额已满，请稍后重试", {
            status: 503,
            code: "longpoll_capacity_exhausted",
            retryAfterSec: 5,
          });
        }
        entry.pendingAcquirers += 1;
        if (isLpWaiter) entry.pendingLongPollAcquirers += 1;
        try {
          await waitPromiseWithTimeoutAndSignal(entry.loadPromise, {
            timeoutMs: this.queueWaitTimeoutMs,
            signal,
            setTimer: this._setTimer,
            clearTimer: this._clearTimer,
          });
        } finally {
          entry.pendingAcquirers = Math.max(0, entry.pendingAcquirers - 1);
          if (isLpWaiter) entry.pendingLongPollAcquirers = Math.max(0, entry.pendingLongPollAcquirers - 1);
        }
        const freshAfterLoad = this.wakeIndex.getTenant(tenantId);
        if (freshAfterLoad) this._assertTenantActiveState(freshAfterLoad.state);
        // 等待完成后回到循环顶部复验 state === 'hot' 与非 suspended
        continue;
      }

      // cold（或加载退避期内）
      if (entry && entry.state === "cold" && entry.backoffUntil > curNow) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.backoffUntil - curNow) / 1000));
        throw makePoolError("租户近期加载失败，处于退避冷却期", {
          status: 503,
          code: "tenant_load_backoff",
          retryAfterSec,
        });
      }

      // 同步原子校验槽位容量（满载一户无权挤走另一户；长轮询不能耗尽到期保留槽）。
      // 注意：同步判定与 this._entries.set 之间绝不插入 await，彻底杜绝并发冷户超卖 maxHot！
      if (!this._canAcquireSlotForColdTenant(purpose, curNow)) {
        const candidate = this._findExpiredIdleCandidate(curNow, tenantId);
        if (candidate) {
          try {
            await this._unloadEntry(candidate, { reason: "idle_ttl_reclaim" });
          } catch {}
          continue;
        }
        const isLp = purpose === "longpoll";
        throw makePoolError(
          isLp ? "长轮询容量已满，保留到期唤醒名额" : "服务当前热实例已满载，请稍后重试",
          {
            status: 503,
            code: isLp ? "longpoll_capacity_exhausted" : "pool_at_capacity",
            retryAfterSec: 5,
          }
        );
      }

      const isLpInit = purpose === "longpoll";
      const prevFailures = entry?.consecutiveLoadFailures || 0;
      const newEntry = {
        tenantId,
        tenant,
        configDir,
        state: "loading",
        slotClass:
          isLpInit
            ? "longpoll"
            : purpose === "wake" || purpose === "prewarm" || purpose === "recovery"
              ? "wake"
              : purpose === "maintenance"
                ? "maintenance"
                : "interactive",
        generation: 0,
        runtime: null,
        refs: 0,
        longPollRefs: 0,
        pendingAcquirers: 1,
        pendingLongPollAcquirers: isLpInit ? 1 : 0,
        reasonCounts: new Map(),
        loadedAt: 0,
        lastUserActivityAt: 0,
        lastRefReleasedAt: 0,
        prewarmUntil: 0,
        pendingWakeAt: null,
        evictAfterRelease: false,
        suspended: false,
        stopFailed: false,
        lastError: null,
        consecutiveLoadFailures: prevFailures,
        backoffUntil: 0,
        loadPromise: null,
        drainPromise: null,
        _zeroRefWaiters: [],
      };
      this._entries.set(tenantId, newEntry);

      const loadPromise = this._performLoad(newEntry);
      newEntry.loadPromise = loadPromise;
      // 防止无其他监听者时出现 unhandledRejection
      loadPromise.catch(() => {});

      try {
        await waitPromiseWithTimeoutAndSignal(loadPromise, {
          timeoutMs: this.queueWaitTimeoutMs,
          signal,
          setTimer: this._setTimer,
          clearTimer: this._clearTimer,
        });
      } finally {
        newEntry.pendingAcquirers = Math.max(0, newEntry.pendingAcquirers - 1);
        if (isLpInit) {
          newEntry.pendingLongPollAcquirers = Math.max(0, newEntry.pendingLongPollAcquirers - 1);
        }
      }

      // 加载完成后回到循环，验证最新状态并安全签发引用句柄
      continue;
    }
  }

  async _performLoad(entry) {
    const startNow = this.now();
    let markedDirty = false;
    let runtime = null;

    try {
      // 步骤 1：在打开租户 SQLite 之前，先在平台库核验 active 状态并提交 dirty=1 + generation
      const dirtyRes = this.wakeIndex.markDirtyForLoad(entry.tenantId, startNow, {
        requireActiveTenant: true,
      });
      markedDirty = true;
      entry.generation = dirtyRes.generation;
      if (dirtyRes.tenant) {
        entry.tenant = { ...entry.tenant, ...dirtyRes.tenant };
      }

      this._emit("after_mark_dirty", {
        tenantId: entry.tenantId,
        generation: entry.generation,
        configDir: entry.configDir,
      });

      if (entry.suspended || this._stopping) {
        throw makePoolError(this._stopping ? "运行时池正在关闭" : "租户已暂停服务", {
          status: this._stopping ? 503 : 403,
          code: this._stopping ? "pool_stopping" : "tenant_suspended",
        });
      }

      // 步骤 2：异步加载租户运行时（开库与原启动补偿由 load 实现）
      runtime = await this.loadFn(entry.tenant, {
        configDir: entry.configDir,
        generation: entry.generation,
      });
      if (!runtime || typeof runtime !== "object") {
        throw makePoolError("load(tenant) 未返回有效的 runtime 对象", {
          status: 500,
          code: "invalid_runtime",
        });
      }

      // 加载期间若收到 suspend 或 stop，立刻有序清理半成品，严禁残留热实例
      if (entry.suspended || this._stopping) {
        entry.runtime = runtime;
        entry.state = "draining";
        await this._teardownLoadedRuntime(entry, { reason: entry.suspended ? "suspended_during_load" : "stopping_during_load" });
        throw makePoolError(this._stopping ? "运行时池正在关闭" : "租户已暂停服务", {
          status: this._stopping ? 503 : 403,
          code: this._stopping ? "pool_stopping" : "tenant_suspended",
        });
      }

      entry.runtime = runtime;
      entry.state = "hot";
      entry.loadedAt = this.now();
      entry.consecutiveLoadFailures = 0;
      entry.backoffUntil = 0;
      entry.lastError = null;
      entry.loadPromise = null;

      this._emit("after_load", {
        tenantId: entry.tenantId,
        generation: entry.generation,
      });
      return runtime;
    } catch (err) {
      // 释放半成品运行时
      if (runtime && entry.state === "loading") {
        try {
          await withTimeout(runtime.drain?.(), this.drainTimeoutMs, "partial_drain", {
            setTimer: this._setTimer,
            clearTimer: this._clearTimer,
          });
        } catch {}
        try {
          await withTimeout(runtime.stop?.(), this.drainTimeoutMs, "partial_stop", {
            setTimer: this._setTimer,
            clearTimer: this._clearTimer,
          });
        } catch {}
      }

      entry.runtime = null;
      entry.loadPromise = null;
      entry.lastError = err;

      // 明确状态拒绝（403/404/410）或停机/冻结不计入加载退避；真实加载异常进入指数退避并保留 dirty=1
      const isStatusReject = err?.status === 403 || err?.status === 404 || err?.status === 410;
      if (isStatusReject || entry.suspended || this._stopping) {
        if (this._entries.get(entry.tenantId) === entry) {
          this._entries.delete(entry.tenantId);
        }
      } else {
        const failures = (entry.consecutiveLoadFailures || 0) + 1;
        const backoffMs = Math.min(this.loadBackoffMaxMs, this.loadBackoffBaseMs * Math.pow(2, failures - 1));
        entry.state = "cold";
        entry.consecutiveLoadFailures = failures;
        entry.backoffUntil = this.now() + backoffMs;
        if (!markedDirty) {
          // 平台库提交失败时未打开租户库，安全退避
          this.logger?.warn?.(`[tenant-pool] platform dirty mark failed for ${entry.tenantId}: ${err?.message || err}`);
        }
      }
      throw err;
    }
  }

  async _waitForZeroRefs(entry, timeoutMs) {
    if (entry.refs <= 0) return true;
    return new Promise((resolve) => {
      let done = false;
      const timer = this._setTimer(() => {
        if (done) return;
        done = true;
        const idx = entry._zeroRefWaiters.indexOf(onZero);
        if (idx >= 0) entry._zeroRefWaiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();

      const onZero = () => {
        if (done) return;
        done = true;
        this._clearTimer(timer);
        resolve(true);
      };
      entry._zeroRefWaiters.push(onZero);
    });
  }

  async _teardownLoadedRuntime(entry, { reason = "unload", force = false, alreadyDrained = false } = {}) {
    const runtime = entry.runtime;
    const gen = entry.generation;
    let wakeSchedule = { wakeAt: null, reason: "", maintenanceAt: null };

    // 1) 排空回调与刷盘（兼容 hub-runtime.mjs 的 drain({ timeoutMs }) 返回 { ok, timedOut }）
    if (!alreadyDrained && runtime && typeof runtime.drain === "function") {
      const drainRes = await withTimeout(
        runtime.drain({ timeoutMs: this.drainTimeoutMs }),
        this.drainTimeoutMs,
        "runtime_drain",
        {
          setTimer: this._setTimer,
          clearTimer: this._clearTimer,
        }
      );
      if (drainRes && typeof drainRes === "object" && (drainRes.timedOut === true || drainRes.ok === false)) {
        throw makePoolError("runtime.drain 未在时限内排空所有在途操作", {
          status: 503,
          code: "runtime_drain_timeout",
          retryAfterSec: 5,
        });
      }
    }
    if (runtime?.store && typeof runtime.store.flushPresence === "function") {
      try {
        runtime.store.flushPresence();
      } catch {}
    }

    // 2) 若强停或等待引用耗尽仍未归零，记录日志但继续尝试安全停库（仅在 suspend/stop force 场景）
    if (entry.refs > 0 && !force) {
      throw makePoolError("租户仍有活跃引用，取消卸载", {
        status: 409,
        code: "tenant_busy",
      });
    }

    // 3) 按最后已提交状态只读计算最早唤醒与维护时间（关库前计算，绝不推进水位）
    const calcNow = this.now();
    let scheduleValid = true;
    if (runtime) {
      try {
        wakeSchedule = computeTenantWakeSchedule(runtime, calcNow, {
          approvalTimeoutMin: this.approvalTimeoutMin,
          idempotencyMaxAgeMs: this.idempotencyMaxAgeMs,
          oauthClientMaxAgeMs: this.oauthClientMaxAgeMs,
        });
      } catch (err) {
        scheduleValid = false;
        this.logger?.warn?.(`[tenant-pool] computeTenantWakeSchedule failed for ${entry.tenantId}: ${err?.message || err}`);
      }
    }

    this._emit("before_runtime_stop", {
      tenantId: entry.tenantId,
      generation: gen,
      reason,
      wakeSchedule,
    });

    // 4) 关闭租户库与服务
    if (runtime && typeof runtime.stop === "function") {
      await withTimeout(runtime.stop({ timeoutMs: this.drainTimeoutMs }), this.drainTimeoutMs, "runtime_stop", {
        setTimer: this._setTimer,
        clearTimer: this._clearTimer,
      });
    }

    this._emit("after_runtime_stop", {
      tenantId: entry.tenantId,
      generation: gen,
      reason,
      wakeSchedule,
    });

    // 5) 关库成功后，才在平台同一笔事务按 generation 条件更新唤醒索引并清 dirty=0
    if (scheduleValid && gen > 0) {
      const commitRes = this.wakeIndex.commitCleanUnload(entry.tenantId, gen, {
        wakeAt: wakeSchedule.wakeAt,
        reason: wakeSchedule.reason,
        maintenanceAt: wakeSchedule.maintenanceAt,
        now: this.now(),
      });
      this._emit("after_commit_wake_index", {
        tenantId: entry.tenantId,
        generation: gen,
        updated: commitRes.updated,
        wakeSchedule,
      });
    }
    return wakeSchedule;
  }

  async _unloadEntry(entry, { reason = "idle", force = false } = {}) {
    if (!entry) return null;
    if (entry.state === "draining" && entry.drainPromise) {
      return entry.drainPromise;
    }
    if (entry.state === "cold") return null;

    if (entry.state === "loading") {
      if (force) {
        entry.suspended = true;
      }
      try {
        await entry.loadPromise;
      } catch {
        return null;
      }
      const latest = this._entries.get(entry.tenantId);
      if (!latest || latest.state !== "hot") return null;
      entry = latest;
    }

    // 非强制卸载（如空闲回收）发现仍有活跃引用直接放弃
    if (!force && entry.refs > 0) {
      return null;
    }

    entry.state = "draining";
    const drainPromise = (async () => {
      try {
        let alreadyDrained = false;
        if (force && entry.refs > 0) {
          // 冻结/停机时先调用 runtime.drain 促使长连/SSE 断开，并限时等待引用释放
          if (entry.runtime && typeof entry.runtime.drain === "function") {
            const drainRes = await withTimeout(
              entry.runtime.drain({ timeoutMs: this.drainTimeoutMs }),
              this.drainTimeoutMs,
              "runtime_drain",
              {
                setTimer: this._setTimer,
                clearTimer: this._clearTimer,
              }
            );
            if (drainRes && typeof drainRes === "object" && (drainRes.timedOut === true || drainRes.ok === false)) {
              throw makePoolError("runtime.drain 未在时限内排空所有在途操作", {
                status: 503,
                code: "runtime_drain_timeout",
                retryAfterSec: 5,
              });
            }
            alreadyDrained = true;
          }
          await this._waitForZeroRefs(entry, Math.min(this.drainTimeoutMs, 2_000));
        }

        const schedule = await this._teardownLoadedRuntime(entry, { reason, force, alreadyDrained });
        entry.runtime = null;
        entry.state = "cold";
        entry.drainPromise = null;
        entry.prewarmUntil = 0;
        entry.pendingWakeAt = null;
        entry.evictAfterRelease = false;
        if (this._entries.get(entry.tenantId) === entry && !entry.stopFailed) {
          this._entries.delete(entry.tenantId);
        }
        return schedule;
      } catch (err) {
        // 排空或关库失败：保留异常标记与平台 dirty=1，严禁并发重开
        entry.stopFailed = true;
        entry.lastError = err;
        entry.drainPromise = null;
        this.logger?.error?.(
          `[tenant-pool] unload failed for ${entry.tenantId} (gen=${entry.generation}, reason=${reason}): ${err?.message || err}`
        );
        throw err;
      }
    })();

    entry.drainPromise = drainPromise;
    return drainPromise;
  }

  // 冻结单户：拒绝后续请求、标记 suspended、排空并停库、清理该户代次临时防重放与限频状态（绝不影响其他租户）。
  async suspend(tenantId) {
    const tid = String(tenantId || "").trim();
    if (!tid) throw makePoolError("缺少 tenantId", { status: 400, code: "invalid_tenant" });

    this.wakeIndex.markTenantSuspended(tid);
    this.replayStore.invalidateTenant(tid);
    this.rateLimiter.clearTenant(tid);

    const entry = this._entries.get(tid);
    if (!entry) {
      return { ok: true, tenantId: tid, wasHot: false };
    }

    entry.suspended = true;
    const wasHot = entry.state === "hot" || entry.state === "loading";
    if (entry.state === "loading" && entry.loadPromise) {
      try {
        await entry.loadPromise;
      } catch {}
    }
    const afterLoad = this._entries.get(tid);
    if (afterLoad && (afterLoad.state === "hot" || afterLoad.state === "draining")) {
      await this._unloadEntry(afterLoad, { reason: "suspend", force: true });
    } else if (afterLoad && afterLoad.state === "cold" && !afterLoad.stopFailed) {
      this._entries.delete(tid);
    }
    return { ok: true, tenantId: tid, wasHot };
  }

  // 单户撤权时仅失效该户防重放/限频代次，绝不影响同名另一户。
  invalidateTenantSession(tenantId) {
    const tid = String(tenantId || "").trim();
    if (!tid) return 0;
    this.rateLimiter.clearTenant(tid);
    return this.replayStore.invalidateTenant(tid);
  }

  // 故障恢复后人工/运维显式重置 stopFailed 标记（须确认底层句柄已关闭后调用）。
  clearUnloadFault(tenantId) {
    const entry = this._entries.get(String(tenantId || "").trim());
    if (!entry || !entry.stopFailed) return false;
    entry.stopFailed = false;
    entry.state = "cold";
    entry.runtime = null;
    this._entries.delete(entry.tenantId);
    return true;
  }

  // ---- 到期唤醒、崩溃恢复、空闲回收与冷户维护 ----

  async _runTenantDueCycle(tenantRow, now, { isRecovery = false } = {}) {
    const tenantId = String(tenantRow.id || tenantRow.tenant_id);
    const existing = this._entries.get(tenantId);
    if (existing && existing.stopFailed) {
      return { tenantId, status: "skipped_fault" };
    }

    let handle = null;
    try {
      handle = await this.acquire(tenantRow, {
        purpose: isRecovery ? "recovery" : "wake",
        reason: isRecovery ? "recovery" : "due_wake",
        touchActivity: false,
      });
    } catch (err) {
      return { tenantId, status: "acquire_failed", code: err?.code || "error", message: err?.message || String(err) };
    }

    const entry = this._entries.get(tenantId);
    let dueResult = null;
    let nextSchedule = null;
    try {
      dueResult = await executeTenantDueWork(handle.runtime, now, {
        approvalTimeoutMin: this.approvalTimeoutMin,
        logger: this.logger,
      });
      if (entry && entry.generation === handle.generation) {
        entry.pendingWakeAt = null;
        entry.prewarmUntil = 0;
      }
      nextSchedule = computeTenantWakeSchedule(handle.runtime, now, {
        approvalTimeoutMin: this.approvalTimeoutMin,
        idempotencyMaxAgeMs: this.idempotencyMaxAgeMs,
        oauthClientMaxAgeMs: this.oauthClientMaxAgeMs,
      });
    } finally {
      handle.release();
    }

    // 若本轮是由恢复/到期唤醒拉起且无用户活跃请求，在 autoEvict 开启且空闲时立即落盘索引并释放
    const freshEntry = this._entries.get(tenantId);
    if (
      freshEntry &&
      freshEntry.state === "hot" &&
      freshEntry.generation === handle.generation &&
      freshEntry.refs === 0 &&
      freshEntry.lastUserActivityAt === 0 &&
      this.autoEvict &&
      this._isEntryIdleForEviction(freshEntry, now).idle
    ) {
      try {
        await this._unloadEntry(freshEntry, { reason: isRecovery ? "post_recovery" : "post_due_wake" });
      } catch (err) {
        return {
          tenantId,
          status: "unload_failed",
          dueResult,
          nextSchedule,
          message: err?.message || String(err),
        };
      }
    }

    return {
      tenantId,
      status: "ok",
      dueResult,
      nextSchedule,
    };
  }

  async _prewarmColdTenant(tenantRow, wakeAt, now) {
    const tenantId = String(tenantRow.id || tenantRow.tenant_id);
    const existing = this._entries.get(tenantId);
    if (existing && (existing.state === "hot" || existing.state === "loading" || existing.stopFailed)) {
      if (existing.state === "hot") {
        existing.prewarmUntil = Math.max(existing.prewarmUntil || 0, Number(wakeAt));
        existing.pendingWakeAt =
          existing.pendingWakeAt === null ? Number(wakeAt) : Math.min(existing.pendingWakeAt, Number(wakeAt));
      }
      return { tenantId, status: "already_warm" };
    }
    try {
      const handle = await this.acquire(tenantRow, {
        purpose: "prewarm",
        reason: "prewarm",
        touchActivity: false,
      });
      const entry = this._entries.get(tenantId);
      if (entry && entry.generation === handle.generation) {
        entry.prewarmUntil = Number(wakeAt);
        entry.pendingWakeAt = Number(wakeAt);
        entry.evictAfterRelease = false;
      }
      handle.release();
      return { tenantId, status: "prewarmed", wakeAt: Number(wakeAt) };
    } catch (err) {
      return { tenantId, status: "prewarm_skipped", code: err?.code || "error" };
    }
  }

  // 异常重启恢复：优先扫描 dirty=1 与缺失索引的活跃租户，限并发对账恢复。
  async runRecovery(now = this.now()) {
    if (this._stopping) return { dirty: [], missing: [] };
    const ts = Number(now);

    const dirtyRows = this.wakeIndex.listDirtyActiveTenants({ limit: this.reconcileBatchSize });
    const dirtyTargets = dirtyRows.filter((row) => {
      const e = this._entries.get(String(row.id));
      // 已正常在内存运行的热实例无需重复恢复
      return !e || e.state === "cold";
    });
    const dirtyResults = await runWithConcurrency(dirtyTargets, this.recoveryConcurrency, (row) =>
      this._runTenantDueCycle(row, ts, { isRecovery: true })
    );

    const missingRows = this.wakeIndex.listMissingIndexActiveTenants({ limit: this.reconcileBatchSize });
    const missingTargets = missingRows.filter((row) => {
      const e = this._entries.get(String(row.id));
      return !e || e.state === "cold";
    });
    const missingResults = await runWithConcurrency(missingTargets, this.recoveryConcurrency, (row) =>
      this._runTenantDueCycle(row, ts, { isRecovery: true })
    );

    return {
      dirty: dirtyResults,
      missing: missingResults,
    };
  }

  // 周期分批核对缺失索引的活跃租户，避免历史异常遗漏索引行。
  async reconcileMissingIndex(now = this.now()) {
    if (this._stopping) return [];
    const ts = Number(now);
    const batch = this.wakeIndex.listMissingIndexActiveTenants({
      limit: this.reconcileBatchSize,
      afterTenantId: this._reconcileCursor,
    });
    if (!batch.length) {
      this._reconcileCursor = "";
      return [];
    }
    this._reconcileCursor = String(batch[batch.length - 1].id);
    if (batch.length < this.reconcileBatchSize) {
      this._reconcileCursor = "";
    }
    const coldOnly = batch.filter((r) => {
      const e = this._entries.get(String(r.id));
      return !e || e.state === "cold";
    });
    return runWithConcurrency(coldOnly, this.recoveryConcurrency, (row) =>
      this._runTenantDueCycle(row, ts, { isRecovery: true })
    );
  }

  // 扫描并处理到期业务（先执行已预热到点的热户，再扫描平台索引中到点冷户，最后对 5 秒预热窗内的冷户预热但不派单）。
  async runDueWakes(now = this.now()) {
    if (this._stopping) return { executed: [], prewarmed: [] };
    const ts = Number(now);
    const executed = [];
    const prewarmed = [];

    // 1) 已预热并到达 wakeAt 的热户（或开启 driveHotDueWork 的常驻户）立即执行到期业务
    const dueHotEntries = [];
    for (const entry of this._entries.values()) {
      if (entry.state !== "hot" || entry.suspended || entry.stopFailed) continue;
      if (entry.pendingWakeAt !== null && entry.pendingWakeAt !== undefined && ts >= entry.pendingWakeAt) {
        dueHotEntries.push(entry);
      } else if (this.driveHotDueWork && entry.runtime) {
        try {
          const sched = computeTenantWakeSchedule(entry.runtime, ts, {
            approvalTimeoutMin: this.approvalTimeoutMin,
            idempotencyMaxAgeMs: this.idempotencyMaxAgeMs,
            oauthClientMaxAgeMs: this.oauthClientMaxAgeMs,
          });
          if (sched.wakeAt !== null && sched.wakeAt <= ts) {
            dueHotEntries.push(entry);
          }
        } catch {}
      }
    }
    if (dueHotEntries.length) {
      const hotRes = await runWithConcurrency(dueHotEntries, this.recoveryConcurrency, (entry) =>
        this._runTenantDueCycle(entry.tenant, ts, { isRecovery: false })
      );
      executed.push(...hotRes);
    }

    // 2) 扫描平台索引中已到期与进入预热窗（now + prewarmLeadMs）的活跃冷户
    const horizon = ts + this.prewarmLeadMs;
    const candidates = this.wakeIndex.listDueActiveTenants(horizon, { limit: this.reconcileBatchSize * 2 });
    const dueNowRows = [];
    const prewarmRows = [];

    for (const row of candidates) {
      const tid = String(row.id);
      const entry = this._entries.get(tid);
      if (entry && (entry.state === "hot" || entry.state === "loading" || entry.state === "draining" || entry.stopFailed)) {
        continue;
      }
      if (Number(row.wake_at) <= ts) {
        dueNowRows.push(row);
      } else if (this.prewarmLeadMs > 0 && Number(row.wake_at) <= horizon) {
        prewarmRows.push(row);
      }
    }

    if (dueNowRows.length) {
      const coldDueRes = await runWithConcurrency(dueNowRows, this.recoveryConcurrency, (row) =>
        this._runTenantDueCycle(row, ts, { isRecovery: false })
      );
      executed.push(...coldDueRes);
    }

    // 3) 提前 5 秒预热，严禁在 prewarm 阶段执行 tick / tickAsync 或派单
    if (prewarmRows.length) {
      for (const row of prewarmRows) {
        if (this._countOccupiedSlots() >= this.maxHot) break;
        const res = await this._prewarmColdTenant(row, Number(row.wake_at), ts);
        if (res.status === "prewarmed") prewarmed.push(res);
      }
    }

    return { executed, prewarmed };
  }

  // 空闲卸载：仅在 autoEvict 开启且完全空闲并越过 idleTtlMs 时卸载。
  async evictIdle(now = this.now()) {
    if (!this.autoEvict || this._stopping) return [];
    const ts = Number(now);
    const evicted = [];
    for (const entry of [...this._entries.values()]) {
      if (entry.state !== "hot" || entry.stopFailed) continue;
      if (!this._isIdleTtlExpired(entry, ts)) continue;
      const check = this._isEntryIdleForEviction(entry, ts);
      if (!check.idle) continue;
      try {
        await this._unloadEntry(entry, { reason: "idle_ttl" });
        evicted.push(entry.tenantId);
      } catch {}
    }
    return evicted;
  }

  // 冷户维护：与业务错峰执行，不刷新用户活跃时间，完成即释放回冷态。
  async runMaintenance(now = this.now()) {
    if (this._stopping) return [];
    const ts = Number(now);
    if (this.maintenanceStaggerMs > 0 && ts - this._lastMaintenanceAt < this.maintenanceStaggerMs) {
      return [];
    }
    // 若当前存在待处理的到期业务，维护主动让路错峰
    const pendingDue = this.wakeIndex.listDueActiveTenants(ts, { limit: 1 });
    if (pendingDue.length > 0) {
      return [];
    }

    const candidates = this.wakeIndex.listDueMaintenanceTenants(ts, { limit: this.maintenanceConcurrency });
    const coldCandidates = candidates.filter((row) => {
      const e = this._entries.get(String(row.id));
      return !e || e.state === "cold";
    });
    if (!coldCandidates.length) return [];

    const results = await runWithConcurrency(coldCandidates, this.maintenanceConcurrency, async (row) => {
      const tenantId = String(row.id);
      let handle = null;
      try {
        handle = await this.acquire(row, {
          purpose: "maintenance",
          reason: "cold_maintenance",
          touchActivity: false,
        });
      } catch (err) {
        return { tenantId, status: "skipped", code: err?.code || "error" };
      }

      let maintRes = null;
      try {
        maintRes = await executeTenantMaintenance(handle.runtime, ts, {
          idempotencyMaxAgeMs: this.idempotencyMaxAgeMs,
          oauthClientMaxAgeMs: this.oauthClientMaxAgeMs,
          logger: this.logger,
        });
      } finally {
        handle.release();
      }

      const freshEntry = this._entries.get(tenantId);
      if (
        freshEntry &&
        freshEntry.state === "hot" &&
        freshEntry.generation === handle.generation &&
        freshEntry.refs === 0 &&
        freshEntry.lastUserActivityAt === 0 &&
        this._isEntryIdleForEviction(freshEntry, ts).idle
      ) {
        // 即使 autoEvict=false，纯冷户维护结束后也应优先释放（若 autoEvict=true 则必卸载；若 autoEvict=false 则保留常驻以遵循紧急止血模式）
        if (this.autoEvict) {
          try {
            await this._unloadEntry(freshEntry, { reason: "post_maintenance" });
          } catch {}
        }
      }
      this._lastMaintenanceAt = ts;
      return { tenantId, status: "ok", maintenance: maintRes };
    });

    return results;
  }

  // 单轮完整调度步进（供定时轮询与假时钟测试直接驱动）。
  async tick(now = this.now()) {
    if (this._stopping) return null;
    if (this._tickInFlight) return this._tickInFlight;

    const ts = Number(now);
    const run = (async () => {
      const recovery = await this.runRecovery(ts);
      const due = await this.runDueWakes(ts);
      const evicted = await this.evictIdle(ts);
      const maintenance = await this.runMaintenance(ts);
      let reconciled = [];
      if (this.reconcileIntervalMs === 0 || ts - this._lastReconcileAt >= this.reconcileIntervalMs) {
        this._lastReconcileAt = ts;
        reconciled = await this.reconcileMissingIndex(ts);
      }
      return { recovery, due, evicted, maintenance, reconciled };
    })();

    this._tickInFlight = run;
    try {
      return await run;
    } finally {
      if (this._tickInFlight === run) {
        this._tickInFlight = null;
      }
    }
  }

  _scheduleNextPoll() {
    if (!this._started || this._stopping) return;
    if (this._pollTimer !== null) return;
    const timer = this._setTimer(() => {
      this._pollTimer = null;
      if (!this._started || this._stopping) return;
      void this.tick()
        .catch((err) => {
          this.logger?.error?.(`[tenant-pool] tick failed: ${err?.message || err}`);
        })
        .finally(() => {
          this._scheduleNextPoll();
        });
    }, this.pollIntervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    this._pollTimer = timer;
  }

  start() {
    if (this._started && !this._stopping) return this._startupRecoveryPromise;
    this._stopping = false;
    this._started = true;
    this._startupRecoveryPromise = this.runRecovery(this.now())
      .catch((err) => {
        this.logger?.error?.(`[tenant-pool] startup recovery failed: ${err?.message || err}`);
      })
      .finally(() => {
        this._scheduleNextPoll();
      });
    return this._startupRecoveryPromise;
  }

  async stop() {
    if (this._stopping && !this._started && this._entries.size === 0) return;
    this._stopping = true;
    this._started = false;
    if (this._pollTimer !== null) {
      this._clearTimer(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._startupRecoveryPromise) {
      try {
        await this._startupRecoveryPromise;
      } catch {}
      this._startupRecoveryPromise = null;
    }
    if (this._tickInFlight) {
      try {
        await this._tickInFlight;
      } catch {}
    }

    const activeEntries = [...this._entries.values()].filter(
      (e) => e.state === "loading" || e.state === "hot" || e.state === "draining"
    );
    const errors = [];
    await runWithConcurrency(activeEntries, Math.max(1, this.recoveryConcurrency), async (entry) => {
      try {
        await this._unloadEntry(entry, { reason: "pool_stop", force: true });
      } catch (err) {
        errors.push({ tenantId: entry.tenantId, error: err });
      }
    });
    if (errors.length > 0) {
      this.logger?.warn?.(`[tenant-pool] stop finished with ${errors.length} tenant unload errors`);
    }
  }

  getTenantStatus(tenantId) {
    const tid = String(tenantId || "").trim();
    const entry = this._entries.get(tid);
    const wakeRow = this.wakeIndex.getRow(tid);
    if (!entry) {
      return {
        tenantId: tid,
        state: "cold",
        refs: 0,
        residencyReasons: [],
        wakeIndex: wakeRow,
      };
    }
    const now = this.now();
    const idleCheck = entry.state === "hot" ? this._isEntryIdleForEviction(entry, now) : { idle: false, reasons: [entry.state] };
    return {
      tenantId: tid,
      state: entry.state,
      slotClass: entry.slotClass,
      generation: entry.generation,
      refs: entry.refs,
      reasonCounts: Object.fromEntries(entry.reasonCounts.entries()),
      residencyReasons: idleCheck.reasons,
      lastUserActivityAt: entry.lastUserActivityAt,
      loadedAt: entry.loadedAt,
      prewarmUntil: entry.prewarmUntil,
      pendingWakeAt: entry.pendingWakeAt,
      stopFailed: entry.stopFailed,
      backoffUntil: entry.backoffUntil,
      wakeIndex: wakeRow,
    };
  }

  getStats() {
    const states = { loading: 0, hot: 0, draining: 0, faulted: 0 };
    const tenants = [];
    for (const entry of this._entries.values()) {
      if (entry.state === "loading") states.loading += 1;
      else if (entry.state === "hot") states.hot += 1;
      else if (entry.state === "draining") states.draining += 1;
      if (entry.stopFailed) states.faulted += 1;
      tenants.push(this.getTenantStatus(entry.tenantId));
    }
    return {
      started: this._started,
      stopping: this._stopping,
      autoUnload: this.autoUnload,
      autoEvict: this.autoUnload,
      maxHot: this.maxHot,
      maxCommittedHot: this.maxCommittedHot,
      interactiveSlots: this.interactiveSlots,
      wakeReservedSlots: this.wakeReservedSlots,
      maxLongPollHot: this.maxLongPollHot,
      maxTenants: this.maxTenants,
      occupied: this._countOccupiedSlots(),
      busy: this._countBusySlots(),
      overloaded: this.isOverloaded(),
      interactiveOccupied: this._countInteractiveOccupiedSlots(),
      longPollTenants: this._countLongPollTenants(),
      states,
      tenants,
    };
  }
}
