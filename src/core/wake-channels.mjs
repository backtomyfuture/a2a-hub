// 云端 Agent 聊天类门铃调度器（WakeChannelScheduler，Issue #195）。
// 职责：
// 1. 只调度已实现的 iMessage 设备侧提醒；Webhook 仍由 WebhookDispatcher 原样投递，互不接管；
// 2. 严格遵守 I1~I7：零正文/附件/凭据泄漏、异步不阻断主链路、防骚扰状态机、目标白名单、零新表零外部依赖；
// 3. 内存维护唤醒状态与健康度，reachable 仅在显式 iMessage 门铃健康且对方有实证应答时为 true。

import crypto from "node:crypto";
import { validateWebhookUrl } from "./webhooks.mjs";

export const VALID_WAKE_TYPES = new Set(["imessage", "webhook"]);
export const DEFAULT_WAKE_RETRY_AFTER_MIN = 5;
export const DEFAULT_POST_RECEIPT_RECHECK_MS = 15_000;
export const DEFAULT_DEVICE_WAKE_TTL_MS = 120_000;
export const DEFAULT_WAKE_TEST_WAIT_MS = 18_000;
export const UNRESPONSIVE_WAKE_THRESHOLD = 3;

// 严格白名单正则：杜绝引号、反斜杠、换行、控制字符与任意 Shell 元字符。
const E164_PHONE_RE = /^\+[1-9]\d{6,14}$/;
const SAFE_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
const DEVICE_VIA_RE = /^device:([A-Za-z0-9._-]{1,64})$/;
const FORBIDDEN_TARGET_CHARS_RE = /[\x00-\x1f\x7f"'`\\;|&$(){}<>\s]/;

export function validateImessageTarget(rawTarget) {
  const target = String(rawTarget ?? "").trim();
  if (!target) return { ok: false, error: "iMessage 目标不能为空", code: "invalid_wake_target" };
  if (target.length > 128 || FORBIDDEN_TARGET_CHARS_RE.test(target)) {
    return { ok: false, error: "iMessage 目标包含非法字符", code: "invalid_wake_target" };
  }
  if (E164_PHONE_RE.test(target) || SAFE_EMAIL_RE.test(target)) {
    return { ok: true, target };
  }
  return {
    ok: false,
    error: "iMessage 目标仅支持 E.164 手机号（如 +8613800138000）或 Apple ID 邮箱",
    code: "invalid_wake_target",
  };
}

export function parseImessageWakeTargets(raw) {
  const str = String(raw || "").trim();
  if (!str) return [];
  return str.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
}

export function parseDeviceVia(via) {
  const s = String(via || "").trim();
  const m = DEVICE_VIA_RE.exec(s);
  return m ? m[1] : "";
}

// 校验并规范化 Agent 级 metadata.wake 配置（仅机主可写）。门铃话术固定，不接受自定义正文。
export function normalizeWakeConfig(raw, { store = null, webhookUrl = "" } = {}) {
  if (raw === null || raw === false) {
    return { ok: true, value: null };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "wake 配置必须是 JSON 对象或 null", code: "invalid_wake_config" };
  }

  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
  const type = String(raw.type || "").trim().toLowerCase();
  if (!enabled && !type) {
    return { ok: true, value: { enabled: false, type: "", via: "", target: "", retry_after_min: DEFAULT_WAKE_RETRY_AFTER_MIN } };
  }
  if (!VALID_WAKE_TYPES.has(type)) {
    return { ok: false, error: `不支持的唤醒通道类型: ${type || "(空)"}`, code: "invalid_wake_type" };
  }

  let retryAfterMin = DEFAULT_WAKE_RETRY_AFTER_MIN;
  if (raw.retry_after_min !== undefined && raw.retry_after_min !== null && raw.retry_after_min !== "") {
    const n = Number(raw.retry_after_min);
    if (!Number.isFinite(n) || n < 1 || n > 60) {
      return { ok: false, error: "retry_after_min 必须是 1 到 60 之间的数字（分钟）", code: "invalid_wake_config" };
    }
    retryAfterMin = Math.round(n);
  }

  let via = String(raw.via || "").trim();
  let target = String(raw.target || "").trim();

  if (type === "imessage") {
    if (!via && raw.device_id) {
      via = `device:${String(raw.device_id).trim()}`;
    }
    const devId = parseDeviceVia(via);
    if (!devId) {
      return { ok: false, error: "iMessage 唤醒必须指定已接入 Mac 设备（via: device:<device_id>）", code: "invalid_wake_via" };
    }
    if (store && typeof store.getDevice === "function" && !store.getDevice(devId)) {
      return { ok: false, error: `指定的 Mac 设备不存在: ${devId}`, code: "wake_device_not_found" };
    }
    if (enabled || target) {
      const chk = validateImessageTarget(target);
      if (!chk.ok) return chk;
      target = chk.target;
    }
    via = `device:${devId}`;
  } else if (type === "webhook") {
    // webhook 类型仅作配置兼容；实际投递仍走 webhook_url，不由本调度器发送。
    via = "hub";
    const effectiveUrl = String(webhookUrl || target || "").trim();
    if (enabled && effectiveUrl) {
      const chk = validateWebhookUrl(effectiveUrl);
      if (!chk.ok) return { ok: false, error: chk.error, code: "invalid_webhook_url" };
    }
    target = "";
  }

  return {
    ok: true,
    value: {
      enabled,
      type,
      via,
      target,
      retry_after_min: retryAfterMin,
    },
  };
}

// 构造严格零正文、零凭据的固定门铃文本（I1）。
export function buildDoorbellMessage({ role = "worker", taskId = "", isTest = false } = {}) {
  if (isTest) {
    return "[A2A-WAKE] 测试提醒：这是来自 a2a-hub 的连通性测试，收到后可忽略。";
  }
  const safeId = /^[A-Za-z0-9._-]{1,48}$/.test(String(taskId || "").trim())
    ? String(taskId).trim().slice(0, 24)
    : "";
  const idPart = safeId ? ` (${safeId})` : "";
  if (role === "leader") {
    return `[A2A-WAKE] 你派发的 A2A 任务有新动态${idPart}，请调用 a2a_check_updates 检查更新。`;
  }
  return `[A2A-WAKE] 你有新的 A2A 待办任务${idPart}，请调用 a2a_poll_inbox 检查收件箱。`;
}

export class WakeChannelScheduler {
  constructor({
    store,
    broker,
    webhooks = null,
    taskService = null,
    envResolver = () => process.env,
    postReceiptRecheckMs = DEFAULT_POST_RECEIPT_RECHECK_MS,
    deviceWakeTtlMs = DEFAULT_DEVICE_WAKE_TTL_MS,
    testWaitMs = DEFAULT_WAKE_TEST_WAIT_MS,
    logger = console,
  } = {}) {
    this.store = store;
    this.broker = broker;
    this.webhooks = webhooks;
    this.taskService = taskService;
    this.envResolver = envResolver;
    this.postReceiptRecheckMs = Math.max(0, Number(postReceiptRecheckMs ?? DEFAULT_POST_RECEIPT_RECHECK_MS));
    this.deviceWakeTtlMs = Math.max(5_000, Number(deviceWakeTtlMs ?? DEFAULT_DEVICE_WAKE_TTL_MS));
    this.testWaitMs = Math.max(100, Number(testWaitMs ?? DEFAULT_WAKE_TEST_WAIT_MS));
    this.logger = logger;

    // 内存级状态（零新表）：agentId -> WakeRuntimeState
    this._states = new Map();
    // 15 秒终态回执后复查定时器：agentId -> Timeout
    this._recheckTimers = new Map();
    // wake_id -> { agentId, deviceId, createdAt, resolveTest }
    this._inFlightDeviceWakes = new Map();
  }

  _getState(agentId) {
    let st = this._states.get(agentId);
    if (!st) {
      st = {
        wake_sent_at: 0,
        last_seen_ms: 0,
        unacked_retry_count: 0,
        unanswered_auto_wakes: 0,
        unanswered_counted_at: 0,
        last_trigger: "",
        last_status: "idle",
        last_error: "",
        last_error_code: "",
        last_latency_ms: null,
        last_wake_id: "",
        last_result_at: 0,
        consecutive_failures: 0,
        health: "ok",
      };
      this._states.set(agentId, st);
    }
    return st;
  }

  // 仅显式 metadata.wake.type=imessage 才进入聊天门铃；webhook_url 不在此解析，避免老节点被当成可唤醒。
  resolveEffectiveWakeConfig(agent) {
    if (!agent || !agent.id) return null;
    const raw = agent.metadata?.wake;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.enabled === false) return null;
    const norm = normalizeWakeConfig(raw, { store: this.store });
    if (!norm.ok || !norm.value || !norm.value.enabled) return null;
    if (norm.value.type !== "imessage") return null;
    return norm.value;
  }

  _refreshUnansweredState(agent, st, cfg, now) {
    if (!st || !cfg) return;
    const lastSeen = Math.max(Number(agent?.last_seen_at || 0), Number(st.last_seen_ms || 0));
    if (st.wake_sent_at > 0 && lastSeen >= st.wake_sent_at) {
      st.unacked_retry_count = 0;
      st.unanswered_auto_wakes = 0;
      st.unanswered_counted_at = 0;
      if (st.last_error_code === "unacked_retry" || st.last_error_code === "unresponsive") {
        st.health = "ok";
        st.last_error = "";
        st.last_error_code = "";
      }
      return;
    }
    if (!(st.wake_sent_at > 0 && st.wake_sent_at > lastSeen)) return;
    const retryAfterMs = cfg.retry_after_min * 60_000;
    if (now - st.wake_sent_at < retryAfterMs) return;
    // 同一轮门铃只计 1 次未应答；补发会刷新 wake_sent_at，从而进入下一轮计数。
    if (st.unanswered_counted_at !== st.wake_sent_at) {
      st.unanswered_auto_wakes = Number(st.unanswered_auto_wakes || 0) + 1;
      st.unanswered_counted_at = st.wake_sent_at;
    }
    // 补发上限仍为 1 次；之后按 retry_after_min 继续累计未应答窗口，满 3 次才判无响应。
    if (st.unacked_retry_count > 0) {
      const extraWindows = Math.floor((now - st.wake_sent_at) / retryAfterMs) - 1;
      if (extraWindows > 0) {
        st.unanswered_auto_wakes = Math.max(Number(st.unanswered_auto_wakes || 0), 2 + extraWindows);
      }
    }
    if (st.unanswered_auto_wakes >= UNRESPONSIVE_WAKE_THRESHOLD) {
      st.health = "degraded";
      st.last_error_code = "unresponsive";
      st.last_error = "连续 3 次提醒后对方仍未上线领取任务";
    }
  }

  getAgentWakeHealth(agent, deviceMap = null, now = Date.now()) {
    if (typeof deviceMap === "number") {
      now = deviceMap;
      deviceMap = null;
    }
    const ag = typeof agent === "string" ? this.store?.getAgent?.(agent) : agent;
    if (!ag) return null;
    const cfg = this.resolveEffectiveWakeConfig(ag);
    if (!cfg) {
      return {
        enabled: false,
        type: "",
        via: "",
        health: "disabled",
        status: "disabled",
        reachable: false,
        last_status: "idle",
        last_error: "",
        last_error_code: "",
        wake_sent_at: 0,
        unacked_retry_count: 0,
      };
    }
    const st = this._states.get(ag.id);
    let health = st?.health || "ok";
    let lastError = st?.last_error || "";
    let lastErrorCode = st?.last_error_code || "";

    if (st) {
      this._refreshUnansweredState(ag, st, cfg, now);
      health = st.health || health;
      lastError = st.last_error || lastError;
      lastErrorCode = st.last_error_code || lastErrorCode;
    }

    const lastSeen = Math.max(Number(ag.last_seen_at || 0), Number(st?.last_seen_ms || 0));
    if (st && st.wake_sent_at > 0 && lastSeen >= st.wake_sent_at && (st.last_error_code === "unacked_retry" || st.last_error_code === "unresponsive")) {
      health = "ok";
      lastError = "";
      lastErrorCode = "";
    }

    // I6：iMessage 需中继设备在线且本机已开启提醒；通道健康仍不够，连续未应答则不可达。
    const devId = parseDeviceVia(cfg.via);
    const dev = devId ? (deviceMap?.get?.(devId) || this.store?.getDevice?.(devId)) : null;
    const devOnline = Boolean(dev && dev.enabled && this.broker?.isDeviceOnline?.(dev, now));
    if (!dev || !dev.enabled || !devOnline) {
      health = "degraded";
      if (!lastErrorCode) {
        lastErrorCode = "device_offline";
        lastError = dev ? `中继 Mac 设备「${dev.name || dev.id}」当前离线` : `中继 Mac 设备 ${devId} 不存在`;
      }
    } else {
      const caps = typeof this.broker?.getDeviceCapabilities === "function"
        ? this.broker.getDeviceCapabilities(devId)
        : null;
      if (caps?.imessage_wake_enabled !== true) {
        health = "degraded";
        if (!lastErrorCode) {
          lastErrorCode = "disabled";
          lastError = `中继 Mac 设备「${dev.name || dev.id}」未开启本地 iMessage 提醒开关（可在控制台「设备设置」开启，或在 app.env 设置 AH_IMESSAGE_WAKE=1）`;
        }
      }
    }

    if (st?.last_error_code === "unresponsive") {
      health = "degraded";
      lastErrorCode = "unresponsive";
      lastError = st.last_error || "连续 3 次提醒后对方仍未上线领取任务";
    }

    const reachable = Boolean(ag.enabled && cfg.enabled && health === "ok");
    return {
      enabled: true,
      type: cfg.type,
      via: cfg.via,
      health,
      status: health,
      reachable,
      last_status: st?.last_status || "idle",
      last_error: lastError,
      last_error_code: lastErrorCode,
      last_latency_ms: st?.last_latency_ms ?? null,
      last_result_at: st?.last_result_at || 0,
      wake_sent_at: st?.wake_sent_at || 0,
      unacked_retry_count: st?.unacked_retry_count || 0,
      unanswered_auto_wakes: st?.unanswered_auto_wakes || 0,
    };
  }

  // I6：供 LongPollBroker.isAgentReachable 判定 Agent 是否可通过健康且有实证应答的 iMessage 门铃唤醒。
  isAgentWakeReachable(agent, deviceMap = null, now = Date.now()) {
    const info = this.getAgentWakeHealth(agent, deviceMap, now);
    return Boolean(info && info.enabled && info.reachable);
  }

  getSummary(deviceMap = null, now = Date.now()) {
    if (typeof deviceMap === "number") {
      now = deviceMap;
      deviceMap = null;
    }
    const agents = this.store?.listAgents?.({ enabled: true }) || [];
    const degraded = [];
    let configuredCount = 0;
    let healthyCount = 0;
    for (const ag of agents) {
      if (ag.kind === "controller" || ag.kind === "device-worker") continue;
      const info = this.getAgentWakeHealth(ag, deviceMap, now);
      if (!info || !info.enabled) continue;
      configuredCount += 1;
      if (info.health === "ok") {
        healthyCount += 1;
      } else {
        degraded.push({
          agent_id: ag.id,
          agent_name: ag.name || ag.id,
          name: ag.name || ag.id,
          type: info.type,
          via: info.via,
          health: info.health,
          error_code: info.last_error_code || "degraded",
          last_error: info.last_error || "唤醒通道异常",
          detail: info.last_error || "唤醒通道异常",
        });
      }
    }
    return {
      configured: configuredCount,
      healthy: healthyCount,
      degraded_count: degraded.length,
      degraded,
    };
  }

  getHealthSummary(deviceMap = null, now = Date.now()) {
    const summary = this.getSummary(deviceMap, now);
    return {
      configured: summary.configured,
      healthy: summary.healthy,
      degraded: summary.degraded_count,
      degraded_agents: summary.degraded,
    };
  }

  countPendingInbox(agentId) {
    if (!agentId) return 0;
    // 分层：收件箱计数走 TaskService 既有入口，避免调度器直接写 SQL。
    if (this.taskService && typeof this.taskService.checkAgentInbox === "function") {
      return Number(this.taskService.checkAgentInbox(agentId)?.pending_count || 0);
    }
    const tasks = this.store?.listTasks?.({ to_agent_id: agentId, state: "submitted", limit: 1000 }) || [];
    return tasks.length;
  }

  _hasActiveWorkingLease(agentId, now = Date.now()) {
    if (!this.store || !agentId) return false;
    const tasks = typeof this.store.listTasks === "function"
      ? this.store.listTasks({ to_agent_id: agentId, state: "working", limit: 1000 })
      : [];
    return tasks.some((t) => t.lease_until == null || Number(t.lease_until) > Number(now));
  }

  _hasPendingWork(agent, { forLeaderUpdate = false } = {}) {
    if (!agent || !agent.enabled) return { hasWork: false, role: agent?.role || "worker", pendingInbox: 0, pendingUpdates: 0 };
    const inbox = this.taskService && typeof this.taskService.checkAgentInbox === "function"
      ? this.taskService.checkAgentInbox(agent.id)
      : null;
    const pendingInbox = inbox ? Number(inbox.pending_count || 0) : this.countPendingInbox(agent.id);
    if (pendingInbox > 0) {
      return { hasWork: true, role: "worker", pendingInbox, pendingUpdates: 0 };
    }
    const pendingUpdates = inbox ? Number(inbox.leader_updates_count || 0) : 0;
    if (agent.role === "leader" && pendingUpdates > 0) {
      return { hasWork: true, role: "leader", pendingInbox: 0, pendingUpdates };
    }
    if (forLeaderUpdate && agent.role === "leader") {
      return { hasWork: true, role: "leader", pendingInbox: 0, pendingUpdates: 1 };
    }
    return { hasWork: false, role: agent.role || "worker", pendingInbox: 0, pendingUpdates: 0 };
  }

  // 当 Agent 主动拉取收件箱、认领任务或拉取更新时调用：更新内存活跃时间戳、清零未应答计数并取消 15 秒复查。
  onAgentSeen(agentId, now = Date.now()) {
    const id = String(agentId || "").trim();
    if (!id) return;
    this.cancelPostReceiptRecheck(id);
    const st = this._states.get(id);
    if (!st) return;
    st.last_seen_ms = Math.max(Number(st.last_seen_ms || 0), Number(now || Date.now()));
    if (st.wake_sent_at > 0 && st.last_seen_ms >= st.wake_sent_at) {
      st.unacked_retry_count = 0;
      st.unanswered_auto_wakes = 0;
      st.unanswered_counted_at = 0;
      if (st.last_error_code === "unacked_retry" || st.last_error_code === "unresponsive") {
        st.health = "ok";
        st.last_error = "";
        st.last_error_code = "";
        st.last_status = "ok";
      }
    }
  }

  cleanupAgent(agentId) {
    const id = String(agentId || "").trim();
    if (!id) return;
    this.cancelPostReceiptRecheck(id);
    this._states.delete(id);
  }

  cancelPostReceiptRecheck(agentId) {
    const id = String(agentId || "").trim();
    const timer = this._recheckTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._recheckTimers.delete(id);
    }
  }

  // I3：提交终态回执后若收件箱仍有排队任务或 Leader 仍有未读回执更新，延迟 15 秒复查；若期间已认领/拉取则取消，否则响铃一次。
  schedulePostReceiptRecheck(agentId, { delayMs = this.postReceiptRecheckMs } = {}) {
    const id = String(agentId || "").trim();
    if (!id) return false;
    const agent = this.store?.getAgent?.(id);
    if (!agent || !agent.enabled) return false;
    const cfg = this.resolveEffectiveWakeConfig(agent);
    if (!cfg || !cfg.enabled) return false;
    const work = this._hasPendingWork(agent);
    if (!work.hasWork) {
      this.cancelPostReceiptRecheck(id);
      return false;
    }
    this.cancelPostReceiptRecheck(id);
    const waitMs = Math.max(0, Number(delayMs ?? this.postReceiptRecheckMs));
    const timer = setTimeout(() => {
      this._recheckTimers.delete(id);
      void this.evaluateAndWake(id, {
        trigger: "post_receipt",
        forLeaderUpdate: work.role === "leader",
      }).catch((err) => {
        this.logger?.warn?.(`[wake-channels] post-receipt recheck failed (${id}): ${err?.message || err}`);
      });
    }, waitMs);
    if (typeof timer.unref === "function") timer.unref();
    this._recheckTimers.set(id, timer);
    return true;
  }

  async evaluateAndWake(
    agentId,
    {
      trigger = "worker_task",
      taskId = "",
      event = null,
      forLeaderUpdate = false,
      bypassGuards = false,
      now = Date.now(),
    } = {}
  ) {
    const id = String(agentId || "").trim();
    if (!id || id === "owner") return { ok: false, skipped: true, reason: "invalid_agent" };
    const agent = this.store?.getAgent?.(id);
    if (!agent) return { ok: false, skipped: true, reason: "agent_not_found", error: "Agent 不存在" };
    if (!bypassGuards && !agent.enabled) {
      return { ok: false, skipped: true, reason: "agent_disabled" };
    }
    const cfg = this.resolveEffectiveWakeConfig(agent);
    if (!cfg || !cfg.enabled) {
      return { ok: false, skipped: true, reason: "wake_not_configured", error: "该 Agent 未启用唤醒提醒" };
    }

    const st = this._getState(id);
    let roleForMsg = forLeaderUpdate ? "leader" : "worker";
    let isUnackedRetry = false;

    if (!bypassGuards) {
      const work = this._hasPendingWork(agent, { forLeaderUpdate });
      if (!work.hasWork) {
        return { ok: true, skipped: true, reason: "inbox_empty" };
      }
      roleForMsg = work.role;

      if (this._hasActiveWorkingLease(id, now)) {
        return { ok: true, skipped: true, reason: "agent_working" };
      }

      this._refreshUnansweredState(agent, st, cfg, now);
      const lastSeen = Math.max(Number(agent.last_seen_at || 0), Number(st.last_seen_ms || 0));
      if (st.wake_sent_at > 0 && st.wake_sent_at > lastSeen) {
        const retryAfterMs = cfg.retry_after_min * 60_000;
        if (now - st.wake_sent_at >= retryAfterMs && st.unacked_retry_count === 0) {
          isUnackedRetry = true;
        } else {
          return {
            ok: true,
            skipped: true,
            reason: st.unacked_retry_count > 0 ? "retry_exhausted" : "unacked_cooldown",
          };
        }
      }
    }

    // 在实际异步发送前同步记录状态，防并发连发瞬间击穿防骚扰；
    // 仅首次自动唤醒保留回滚快照，未应答补发失败时严禁回滚重试计数。
    const prevSnapshot = !bypassGuards && !isUnackedRetry
      ? {
          wake_sent_at: st.wake_sent_at,
          last_trigger: st.last_trigger,
          unacked_retry_count: st.unacked_retry_count,
        }
      : null;

    if (!bypassGuards) {
      st.wake_sent_at = now;
      st.last_trigger = isUnackedRetry ? "unacked_retry" : trigger;
      if (isUnackedRetry) {
        st.unacked_retry_count = 1;
        st.health = "degraded";
        st.last_error_code = "unacked_retry";
        st.last_error = "上次提醒后对方未响应，已自动补发 1 次";
      } else {
        st.unacked_retry_count = 0;
      }
    }

    return await this._dispatchChannel(agent, cfg, {
      role: roleForMsg,
      taskId,
      event,
      isTest: bypassGuards,
      isUnackedRetry,
      prevSnapshot,
      now,
    });
  }

  async _dispatchChannel(agent, cfg, { role = "worker", taskId = "", isTest = false, isUnackedRetry = false, prevSnapshot = null, now = Date.now() } = {}) {
    const st = this._getState(agent.id);
    const message = buildDoorbellMessage({
      role,
      taskId,
      isTest,
    });

    const devId = parseDeviceVia(cfg.via);
    const targetCheck = validateImessageTarget(cfg.target);
    if (!targetCheck.ok) {
      this._markFailure(st, targetCheck.code || "invalid_target", targetCheck.error, now, { rollbackSnapshot: prevSnapshot });
      return { ok: false, channel: "imessage", error_code: "invalid_target", error: targetCheck.error };
    }
    const dev = this.store?.getDevice?.(devId);
    if (!dev || !dev.enabled || !this.broker?.isDeviceOnline?.(dev, now)) {
      const msg = dev ? `中继 Mac 设备「${dev.name || dev.id}」当前离线` : `中继 Mac 设备不存在: ${devId}`;
      this._markFailure(st, "device_offline", msg, now, { rollbackSnapshot: prevSnapshot });
      return { ok: false, channel: "imessage", error_code: "device_offline", error: msg };
    }
    const wakeId = `wk_${crypto.randomBytes(6).toString("hex")}`;
    const signalPayload = {
      wake_id: wakeId,
      channel: "imessage",
      agent_id: agent.id,
      target: targetCheck.target,
      message,
      expires_at: now + this.deviceWakeTtlMs,
    };
    st.last_wake_id = wakeId;
    st.last_status = "pending";

    let testPromise = null;
    let resolveTest = null;
    if (isTest) {
      testPromise = new Promise((resolve) => {
        resolveTest = resolve;
      });
    }
    this._inFlightDeviceWakes.set(wakeId, {
      agentId: agent.id,
      deviceId: devId,
      createdAt: now,
      isUnackedRetry,
      prevSnapshot,
      resolveTest,
    });

    this.broker.requestDeviceWake(devId, signalPayload, { now, ttlMs: this.deviceWakeTtlMs });

    if (isTest && testPromise) {
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const entry = this._inFlightDeviceWakes.get(wakeId);
          if (entry) {
            entry.resolveTest = null;
          }
          this._markFailure(st, "timeout", "等待 Mac 执行 iMessage 提醒超时，请检查设备是否开启本地提醒开关", Date.now());
          resolve({
            ok: false,
            channel: "imessage",
            wake_id: wakeId,
            error_code: "timeout",
            error: "等待 Mac 执行 iMessage 提醒超时，请检查设备是否开启本地提醒开关",
          });
        }, this.testWaitMs);
        if (typeof timer.unref === "function") timer.unref();
        testPromise.then((res) => {
          clearTimeout(timer);
          resolve(res);
        });
      });
      return result;
    }

    return { ok: true, queued: true, channel: "imessage", wake_id: wakeId, device_id: devId };
  }

  _markSuccess(st, { latencyMs = null, isUnackedRetry = false, now = Date.now() } = {}) {
    st.last_status = "ok";
    st.last_result_at = now;
    st.last_latency_ms = latencyMs;
    st.consecutive_failures = 0;
    if (!isUnackedRetry) {
      st.health = "ok";
      st.last_error = "";
      st.last_error_code = "";
    }
  }

  _markFailure(st, errorCode, errorMsg, now = Date.now(), { latencyMs = null, rollbackSnapshot = null } = {}) {
    // 提醒实际未发出时回滚冷却时间戳与重试计数，避免一次离线/拒权烧掉后续恢复后的正常响铃
    if (rollbackSnapshot) {
      st.wake_sent_at = rollbackSnapshot.wake_sent_at;
      st.last_trigger = rollbackSnapshot.last_trigger;
      st.unacked_retry_count = rollbackSnapshot.unacked_retry_count;
    }
    st.last_status = "failed";
    st.last_result_at = now;
    st.last_latency_ms = latencyMs;
    st.last_error_code = String(errorCode || "wake_failed");
    st.last_error = String(errorMsg || "唤醒发送失败").slice(0, 200);
    st.consecutive_failures = Number(st.consecutive_failures || 0) + 1;
    // 失败永不阻断派单，仅标黄以便控制台与健康简报提醒
    st.health = "degraded";
  }

  recordDeviceWakeResult(deviceId, result = {}, now = Date.now()) {
    const wakeId = String(result?.wake_id || "").trim();
    if (!wakeId) return { ok: false, error: "缺少 wake_id" };
    const entry = this._inFlightDeviceWakes.get(wakeId);
    if (!entry || (deviceId && entry.deviceId !== deviceId)) {
      return { ok: false, ignored: true, reason: "unknown_or_mismatched_wake_id" };
    }
    this._inFlightDeviceWakes.delete(wakeId);
    const st = entry.agentId ? this._getState(entry.agentId) : null;
    const rawStatus = String(result.status || "").trim().toLowerCase();
    const isOk = rawStatus ? rawStatus === "ok" : Boolean(result.ok);
    const status = rawStatus || (isOk ? "ok" : String(result.error_code || "imessage_failed").trim().toLowerCase());
    const latencyMs = Number.isFinite(Number(result.latency_ms)) ? Number(result.latency_ms) : Math.max(0, now - entry.createdAt);

    let out;
    if (isOk) {
      if (st) this._markSuccess(st, { latencyMs, isUnackedRetry: entry.isUnackedRetry, now });
      out = { ok: true, channel: "imessage", wake_id: wakeId, status: "ok", latency_ms: latencyMs };
    } else {
      const errCode = status || "imessage_failed";
      const errText =
        errCode === "macos_permission_denied"
          ? "macOS 未授予「信息 (Messages)」自动化权限，请在系统设置 → 隐私与安全性 → 自动化 中勾选允许"
          : errCode === "disabled"
            ? "Mac 设备未开启 iMessage 提醒开关（可在控制台「设备设置」开启，或在对应电脑 app.env 设置 AH_IMESSAGE_WAKE=1）"
            : errCode === "targets_not_configured"
              ? "这台 Mac 已打开提醒开关，但还没有填写允许接收的联系人。请在控制台「设备设置」添加白名单，或在该电脑配置目录的 app.env 写入 AH_IMESSAGE_WAKE_TARGETS（手机号或 Apple ID 邮箱）"
              : errCode === "target_not_allowed"
                ? "该联系人不在这台 Mac 的允许名单内。请在控制台「设备设置」加入白名单，或把号码或邮箱加入 AH_IMESSAGE_WAKE_TARGETS"
                : String(result.error || `iMessage 发送失败 (${errCode})`);
      if (st) {
        const rollbackSnapshot = st.last_wake_id === wakeId ? entry.prevSnapshot : null;
        this._markFailure(st, errCode, errText, now, { latencyMs, rollbackSnapshot });
      }
      out = { ok: false, channel: "imessage", wake_id: wakeId, status: errCode, error_code: errCode, error: errText, latency_ms: latencyMs };
    }

    if (typeof entry.resolveTest === "function") {
      try { entry.resolveTest(out); } catch {}
    }
    return out;
  }

  async testAgentWake(agentId, { now = Date.now() } = {}) {
    const id = String(agentId || "").trim();
    const agent = this.store?.getAgent?.(id);
    if (!agent) return { ok: false, error: "Agent 不存在", error_code: "agent_not_found" };
    const cfg = this.resolveEffectiveWakeConfig(agent);
    if (cfg) {
      return this.evaluateAndWake(id, {
        trigger: "manual_test",
        bypassGuards: true,
        now,
      });
    }
    // 仅配置 webhook_url 的节点不走聊天门铃，测试仍发一条 Webhook 连通性载荷。
    const wh = typeof this.store?.getAgentWebhookSecret === "function"
      ? this.store.getAgentWebhookSecret(id)
      : null;
    if (wh?.url && this.webhooks && typeof this.webhooks.sendToAgent === "function") {
      const hubUrl = typeof this.webhooks._hubBaseUrl === "function" ? this.webhooks._hubBaseUrl() : "";
      const res = await this.webhooks.sendToAgent(id, {
        event: "wake.test",
        agent_id: id,
        ...(hubUrl ? { hub_url: hubUrl } : {}),
        timestamp: now,
        message: "来自 a2a-hub 的 Webhook 连通性测试消息",
      });
      return { ...res, channel: "webhook" };
    }
    return { ok: false, skipped: true, reason: "wake_not_configured", error: "该 Agent 未启用唤醒提醒", error_code: "wake_not_configured" };
  }

  // 设备级 iMessage 连通性测试（控制台「设备设置」直测，不绑定任何 Agent 且不污染 Agent 唤醒健康态）。
  async testDeviceImessageWake(deviceId, target, { now = Date.now() } = {}) {
    const devId = String(deviceId || "").trim();
    if (!devId) return { ok: false, channel: "imessage", error_code: "invalid_device", error: "设备 ID 不能为空" };
    const targetCheck = validateImessageTarget(target);
    if (!targetCheck.ok) {
      return { ok: false, channel: "imessage", error_code: targetCheck.code || "invalid_target", error: targetCheck.error };
    }
    const dev = this.store?.getDevice?.(devId);
    if (!dev) return { ok: false, channel: "imessage", error_code: "device_not_found", error: "设备不存在" };
    if (!dev.enabled || !this.broker?.isDeviceOnline?.(dev, now)) {
      return { ok: false, channel: "imessage", error_code: "device_offline", error: `中继 Mac 设备「${dev.name || dev.id}」当前离线` };
    }

    const wakeId = `wk_${crypto.randomBytes(6).toString("hex")}`;
    const message = buildDoorbellMessage({ isTest: true });
    const signalPayload = {
      wake_id: wakeId,
      channel: "imessage",
      agent_id: "",
      target: targetCheck.target,
      message,
      expires_at: now + this.deviceWakeTtlMs,
    };

    let resolveTest = null;
    const testPromise = new Promise((resolve) => {
      resolveTest = resolve;
    });
    this._inFlightDeviceWakes.set(wakeId, {
      agentId: null,
      deviceId: devId,
      createdAt: now,
      isUnackedRetry: false,
      prevSnapshot: null,
      resolveTest,
    });

    this.broker.requestDeviceWake(devId, signalPayload, { now, ttlMs: this.deviceWakeTtlMs });

    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this._inFlightDeviceWakes.get(wakeId);
        if (entry) entry.resolveTest = null;
        resolve({
          ok: false,
          channel: "imessage",
          wake_id: wakeId,
          error_code: "timeout",
          error: "等待 Mac 执行 iMessage 测试提醒超时，请检查设备是否在线并已开启本地提醒开关",
        });
      }, this.testWaitMs);
      if (typeof timer.unref === "function") timer.unref();
      testPromise.then((res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  // 只处理聊天类门铃事件；Webhook 由 hub-runtime 并行调用 WebhookDispatcher.handleEvent。
  handleEvent(event) {
    try {
      this._handleEventInner(event);
    } catch (err) {
      this.logger?.warn?.(`[wake-channels] handleEvent failed: ${err?.message || err}`);
    }
  }

  _handleEventInner(event) {
    if (!event || typeof event !== "object") return;

    if (
      event.runId &&
      event.fromNode &&
      event.fromNode !== "owner" &&
      ["workflow.completed", "workflow.confirm_required", "workflow.paused_error"].includes(event.type)
    ) {
      void this.evaluateAndWake(event.fromNode, {
        trigger: "leader_workflow",
        event,
        forLeaderUpdate: true,
      }).catch((err) => {
        this.logger?.warn?.(`[wake-channels] workflow wake failed (${event.fromNode}): ${err?.message || err}`);
      });
      return;
    }

    if (!event.taskId) return;

    if (event.type === "task.working" && event.agentId) {
      this.onAgentSeen(event.agentId);
      return;
    }

    if (event.type === "task.canceled" && event.agentId) {
      const ag = this.store?.getAgent?.(event.agentId);
      if (!ag || !this._hasPendingWork(ag).hasWork) {
        this.cancelPostReceiptRecheck(event.agentId);
      }
      return;
    }

    if (event.type === "task.created" && event.state === "submitted" && event.agentId) {
      void this.evaluateAndWake(event.agentId, {
        trigger: "worker_task",
        taskId: event.taskId,
        event,
      }).catch((err) => {
        this.logger?.warn?.(`[wake-channels] worker wake failed (${event.agentId}): ${err?.message || err}`);
      });
    } else if ((event.type === "task.resumed" || event.type === "task.requeued") && event.agentId) {
      void this.evaluateAndWake(event.agentId, {
        trigger: "worker_resumed",
        taskId: event.taskId,
        event,
      }).catch((err) => {
        this.logger?.warn?.(`[wake-channels] worker resume wake failed (${event.agentId}): ${err?.message || err}`);
      });
    }

    if (
      event.agentId &&
      ["task.completed", "task.failed", "task.input_required", "task.auth_required", "task.rejected"].includes(event.type)
    ) {
      this.schedulePostReceiptRecheck(event.agentId);
    }

    const isCoordSubtaskBlocked =
      event.coordinatorSubtask && ["task.input_required", "task.auth_required"].includes(event.type);
    if (
      (!event.coordinatorSubtask || isCoordSubtaskBlocked) &&
      event.fromNode &&
      event.fromNode !== "owner" &&
      ["task.completed", "task.failed", "task.input_required", "task.auth_required", "task.rejected"].includes(event.type)
    ) {
      void this.evaluateAndWake(event.fromNode, {
        trigger: "leader_update",
        taskId: event.taskId,
        event,
        forLeaderUpdate: true,
      }).catch((err) => {
        this.logger?.warn?.(`[wake-channels] leader wake failed (${event.fromNode}): ${err?.message || err}`);
      });
    }
  }

  async tick(now = Date.now()) {
    const retried = [];
    for (const [wakeId, entry] of [...this._inFlightDeviceWakes.entries()]) {
      if (now - entry.createdAt > this.deviceWakeTtlMs * 2) {
        this._inFlightDeviceWakes.delete(wakeId);
        try {
          const st = entry.agentId ? this._states.get(entry.agentId) : null;
          if (st && st.last_wake_id === wakeId && st.last_status === "pending") {
            this._markFailure(st, "device_result_timeout", "中继 Mac 长时间未回传提醒执行结果", now);
          }
        } catch {}
      }
    }
    for (const [agentId, st] of [...this._states.entries()]) {
      try {
        if (!st.wake_sent_at) continue;
        const agent = this.store?.getAgent?.(agentId);
        if (!agent || !agent.enabled) continue;
        const cfg = this.resolveEffectiveWakeConfig(agent);
        if (!cfg || !cfg.enabled) continue;
        this._refreshUnansweredState(agent, st, cfg, now);
        const lastSeen = Math.max(Number(agent.last_seen_at || 0), Number(st.last_seen_ms || 0));
        if (lastSeen >= st.wake_sent_at) {
          st.unacked_retry_count = 0;
          continue;
        }
        if (st.unacked_retry_count > 0) continue;
        if (now - st.wake_sent_at < cfg.retry_after_min * 60_000) continue;
        const res = await this.evaluateAndWake(agentId, { trigger: "unacked_retry", now });
        if (res && !res.skipped) {
          retried.push({ agent_id: agentId, result: res });
        }
      } catch (err) {
        this.logger?.warn?.(`[wake-channels] tick failed for ${agentId}: ${err?.message || err}`);
      }
    }
    return retried;
  }

  stop() {
    for (const timer of this._recheckTimers.values()) {
      clearTimeout(timer);
    }
    this._recheckTimers.clear();
    for (const entry of this._inFlightDeviceWakes.values()) {
      if (typeof entry.resolveTest === "function") {
        try { entry.resolveTest({ ok: false, error_code: "stopped", error: "Hub 正在停止" }); } catch {}
      }
    }
    this._inFlightDeviceWakes.clear();
  }
}
