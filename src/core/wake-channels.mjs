// 统一双向门铃唤醒调度器（WakeChannelScheduler，Issue #195）。
// 职责：
// 1. 统一抽象并调度云端 Agent（Worker 接单 + Leader 收回执）的门铃唤醒通道（imessage / webhook / email / feishu）；
// 2. 严格遵守 I1~I7 不变量：零正文/附件/凭据泄漏、异步不阻断主链路、防骚扰与防打断状态机、目标白名单与命令注入防线、零新表零外部依赖；
// 3. 维护内存级唤醒状态与健康度（wake_sent_at、unacked_retry_count、health），支撑可达性（reachable）与在线（online）解耦。

import crypto from "node:crypto";
import { validateWebhookUrl } from "./webhooks.mjs";

export const VALID_WAKE_TYPES = new Set(["imessage", "webhook", "email", "feishu"]);
export const DEFAULT_WAKE_RETRY_AFTER_MIN = 5;
export const DEFAULT_POST_RECEIPT_RECHECK_MS = 15_000;
export const DEFAULT_DEVICE_WAKE_TTL_MS = 120_000;
export const DEFAULT_WAKE_TEST_WAIT_MS = 18_000;

// 严格白名单正则：杜绝引号、反斜杠、换行、控制字符与任意 Shell 元字符。
const E164_PHONE_RE = /^\+[1-9]\d{6,14}$/;
const SAFE_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{4,64}$/;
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

export function validateEmailTarget(rawTarget) {
  const target = String(rawTarget ?? "").trim();
  if (!target || target.length > 128 || FORBIDDEN_TARGET_CHARS_RE.test(target) || !SAFE_EMAIL_RE.test(target)) {
    return { ok: false, error: "邮箱目标格式无效", code: "invalid_wake_target" };
  }
  return { ok: true, target };
}

export function validateFeishuTarget(rawTarget) {
  const target = String(rawTarget ?? "").trim();
  if (!target || target.length > 80 || FORBIDDEN_TARGET_CHARS_RE.test(target) || !FEISHU_CHAT_ID_RE.test(target)) {
    return { ok: false, error: "飞书目标仅支持合法群聊 ID（oc_...）", code: "invalid_wake_target" };
  }
  return { ok: true, target };
}

export function parseDeviceVia(via) {
  const s = String(via || "").trim();
  const m = DEVICE_VIA_RE.exec(s);
  return m ? m[1] : "";
}

function parseAllowlistValues(raw) {
  if (!raw) return [];
  if (raw instanceof Set) {
    return [...raw].map((x) => String(x || "").trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || "").trim()).filter(Boolean);
  }
  const str = String(raw || "").trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x || "").trim()).filter(Boolean);
    } catch {}
  }
  return str.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
}

export function collectRegisteredFeishuTargets({ store = null, env = process.env, extraAllowlist = null } = {}) {
  const set = new Set();
  for (const item of parseAllowlistValues(env?.AH_FEISHU_WAKE_ALLOWLIST)) set.add(item);
  for (const item of parseAllowlistValues(env?.AH_FEISHU_CHAT_ID)) set.add(item);
  for (const item of parseAllowlistValues(extraAllowlist)) set.add(item);
  if (store && typeof store.getSetting === "function") {
    try {
      for (const item of parseAllowlistValues(store.getSetting("feishu_wake_allowlist"))) set.add(item);
      for (const item of parseAllowlistValues(store.getSetting("feishu_registered_chats"))) set.add(item);
    } catch {}
  }
  return set;
}

// 校验并规范化 Agent 级 metadata.wake 配置（仅机主可写）。
export function normalizeWakeConfig(raw, { store = null, webhookUrl = "", env = process.env, allowedFeishuTargets = null } = {}) {
  if (raw === null || raw === false) {
    return { ok: true, value: null };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "wake 配置必须是 JSON 对象或 null", code: "invalid_wake_config" };
  }

  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
  const type = String(raw.type || "").trim().toLowerCase();
  if (!enabled && !type) {
    return { ok: true, value: { enabled: false, type: "", via: "", target: "", retry_after_min: DEFAULT_WAKE_RETRY_AFTER_MIN, text_override: null } };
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

  let textOverride = null;
  if (raw.text_override !== undefined && raw.text_override !== null && String(raw.text_override).trim() !== "") {
    const txt = String(raw.text_override).trim();
    if (/[\r\n\x00-\x1f\x7f]/.test(txt) || txt.length > 120) {
      return { ok: false, error: "text_override 必须为不超过 120 字的单行纯文本", code: "invalid_wake_config" };
    }
    textOverride = txt;
  }

  let via = String(raw.via || "").trim();
  let target = String(raw.target || "").trim();
  let subjectTag = "";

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
    via = "hub";
    const effectiveUrl = String(webhookUrl || target || "").trim();
    if (enabled && effectiveUrl) {
      const chk = validateWebhookUrl(effectiveUrl);
      if (!chk.ok) return { ok: false, error: chk.error, code: "invalid_webhook_url" };
    }
    target = "";
  } else if (type === "email") {
    via = "hub";
    if (enabled || target) {
      const chk = validateEmailTarget(target);
      if (!chk.ok) return chk;
      target = chk.target;
    }
    const rawTag = String(raw.subject_tag || "[A2A-WAKE]").trim();
    if (/[\r\n\x00-\x1f\x7f]/.test(rawTag) || rawTag.length > 32) {
      return { ok: false, error: "subject_tag 必须为不超过 32 字的单行文本", code: "invalid_wake_config" };
    }
    subjectTag = rawTag || "[A2A-WAKE]";
  } else if (type === "feishu") {
    via = "hub";
    if (enabled || target) {
      const chk = validateFeishuTarget(target);
      if (!chk.ok) return chk;
      target = chk.target;
      // I5 安全边界：Hub 强制校验飞书目标白名单，拒绝向未登记的外部群或未知用户发送唤醒消息
      const allowlist = collectRegisteredFeishuTargets({ store, env, extraAllowlist: allowedFeishuTargets });
      if (!allowlist.has(target)) {
        return {
          ok: false,
          error: `飞书目标 ${target} 不在 Hub 已登记的白名单内，已拒绝配置`,
          code: "wake_target_not_whitelisted",
        };
      }
    }
  }

  return {
    ok: true,
    value: {
      enabled,
      type,
      via,
      target,
      retry_after_min: retryAfterMin,
      text_override: textOverride,
      ...(subjectTag ? { subject_tag: subjectTag } : {}),
    },
  };
}

// 构造严格零正文、零凭据的固定门铃文本（I1）。
export function buildDoorbellMessage({ role = "worker", taskId = "", textOverride = null, isTest = false } = {}) {
  if (isTest) {
    return "[A2A-WAKE] 测试提醒：这是来自 a2a-hub 的连通性测试，收到后可忽略。";
  }
  const cleanOverride =
    typeof textOverride === "string" && textOverride.trim() && !/[\r\n\x00-\x1f\x7f]/.test(textOverride)
      ? textOverride.trim().slice(0, 120)
      : "";
  if (cleanOverride) {
    return cleanOverride.startsWith("[A2A-WAKE]") ? cleanOverride : `[A2A-WAKE] ${cleanOverride}`;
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

  // 解析 Agent 当前生效的唤醒配置（显式 metadata.wake 优先；无显式配置时自动兼容旧版 webhook_url）。
  resolveEffectiveWakeConfig(agent) {
    if (!agent || !agent.id) return null;
    const raw = agent.metadata?.wake;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (raw.enabled === false) return null;
      // I4/I5 二次校验：即使底层记录被异常写入，消费前仍强制经过 normalizeWakeConfig 白名单校验
      const wh = typeof this.store?.getAgentWebhookSecret === "function"
        ? this.store.getAgentWebhookSecret(agent.id)
        : null;
      const norm = normalizeWakeConfig(raw, {
        store: this.store,
        webhookUrl: wh?.url || "",
        env: typeof this.envResolver === "function" ? this.envResolver() : process.env,
      });
      if (!norm.ok || !norm.value || !norm.value.enabled) return null;
      return {
        ...norm.value,
        legacy_webhook: false,
      };
    }
    // I7 向后兼容：未配置 metadata.wake 但配置了旧版 webhook_url 的 Agent 自动纳入健康度与测试支持
    const wh = typeof this.store?.getAgentWebhookSecret === "function"
      ? this.store.getAgentWebhookSecret(agent.id)
      : null;
    if (wh && wh.url) {
      return {
        enabled: true,
        type: "webhook",
        via: "hub",
        target: "",
        retry_after_min: DEFAULT_WAKE_RETRY_AFTER_MIN,
        text_override: null,
        legacy_webhook: true,
      };
    }
    return null;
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

    // 若上次响铃后对方已重新活跃，自动清除 unacked_retry 黄色告警（结合内存 last_seen_ms 避免 10 秒节流窗口）
    const lastSeen = Math.max(Number(ag.last_seen_at || 0), Number(st?.last_seen_ms || 0));
    if (st && st.wake_sent_at > 0 && lastSeen >= st.wake_sent_at && st.last_error_code === "unacked_retry") {
      health = "ok";
      lastError = "";
      lastErrorCode = "";
    }

    // I6：按通道核验真实可达条件（iMessage 需设备在线且显式开启开关；Webhook 需有效 URL；未实现通道不可判可达）
    if (cfg.type === "imessage") {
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
            lastError = `中继 Mac 设备「${dev.name || dev.id}」未开启本地 iMessage 提醒开关（AH_IMESSAGE_WAKE=1）`;
          }
        }
      }
    } else if (cfg.type === "webhook") {
      const wh = typeof this.store?.getAgentWebhookSecret === "function"
        ? this.store.getAgentWebhookSecret(ag.id)
        : null;
      if (!wh || !wh.url) {
        health = "degraded";
        if (!lastErrorCode) {
          lastErrorCode = "missing_webhook_url";
          lastError = "未配置有效的 Webhook 推送地址";
        }
      }
    } else {
      health = "degraded";
      if (!lastErrorCode) {
        lastErrorCode = "channel_not_implemented";
        lastError = `${cfg.type} 唤醒通道尚未启用`;
      }
    }

    const reachable = Boolean(ag.enabled && cfg.enabled && health === "ok");
    return {
      enabled: true,
      type: cfg.type,
      via: cfg.via,
      legacy_webhook: Boolean(cfg.legacy_webhook),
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
    };
  }

  // I6：供 LongPollBroker.isAgentReachable 判定 Agent 是否可通过健康门铃唤醒。
  isAgentWakeReachable(agent, deviceMap = null, now = Date.now()) {
    const info = this.getAgentWakeHealth(agent, deviceMap, now);
    return Boolean(info && info.enabled && info.reachable);
  }

  // 供 HubHealthMonitor / buildHubBrief 汇总全站门铃通道健康摘要。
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
    if (!this.store || !agentId) return 0;
    const stmt = typeof this.store.stmt === "function"
      ? (sql) => this.store.stmt(sql)
      : (sql) => this.store.db.prepare(sql);
    const row = stmt("SELECT COUNT(*) AS cnt FROM tasks WHERE to_agent_id = ? AND state = 'submitted'").get(agentId);
    return Number(row?.cnt || 0);
  }

  _hasActiveWorkingLease(agentId, now = Date.now()) {
    if (!this.store || !agentId) return false;
    const stmt = typeof this.store.stmt === "function"
      ? (sql) => this.store.stmt(sql)
      : (sql) => this.store.db.prepare(sql);
    const row = stmt(
      "SELECT 1 FROM tasks WHERE to_agent_id = ? AND state = 'working' AND (lease_until IS NULL OR lease_until > ?) LIMIT 1"
    ).get(agentId, Number(now));
    return Boolean(row);
  }

  _hasPendingWork(agent, { forLeaderUpdate = false } = {}) {
    if (!agent || !agent.enabled) return { hasWork: false, role: agent?.role || "worker", pendingInbox: 0, pendingUpdates: 0 };
    const pendingInbox = this.countPendingInbox(agent.id);
    if (pendingInbox > 0) {
      return { hasWork: true, role: "worker", pendingInbox, pendingUpdates: 0 };
    }
    if (agent.role === "leader" && this.taskService && typeof this.taskService.getLeaderUpdates === "function") {
      try {
        const upd = this.taskService.getLeaderUpdates(agent.id, { advance: false });
        const cnt = Array.isArray(upd?.updates) ? upd.updates.length : 0;
        if (cnt > 0) {
          return { hasWork: true, role: "leader", pendingInbox: 0, pendingUpdates: cnt };
        }
      } catch {}
    }
    if (forLeaderUpdate && agent.role === "leader") {
      return { hasWork: true, role: "leader", pendingInbox: 0, pendingUpdates: 1 };
    }
    return { hasWork: false, role: agent.role || "worker", pendingInbox: 0, pendingUpdates: 0 };
  }

  // 当 Agent 主动拉取收件箱、认领任务或拉取更新时调用：更新内存活跃时间戳、重置未确认重试计数并取消 15 秒复查。
  onAgentSeen(agentId, now = Date.now()) {
    const id = String(agentId || "").trim();
    if (!id) return;
    this.cancelPostReceiptRecheck(id);
    const st = this._states.get(id);
    if (!st) return;
    st.last_seen_ms = Math.max(Number(st.last_seen_ms || 0), Number(now || Date.now()));
    if (st.wake_sent_at > 0 && st.last_seen_ms >= st.wake_sent_at) {
      st.unacked_retry_count = 0;
      if (st.last_error_code === "unacked_retry") {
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
    if (cfg.legacy_webhook && typeof this.webhooks?.handleEvent === "function") {
      return false;
    }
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

  // 核心门铃评估与派发状态机（I1~I5）。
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
    // I7 零回归：存量仅配 webhook_url 且未显式配置 metadata.wake 的 Agent，事件投递已完整委托给 WebhookDispatcher.handleEvent
    if (!bypassGuards && cfg.legacy_webhook && typeof this.webhooks?.handleEvent === "function") {
      return { ok: true, skipped: true, reason: "legacy_webhook_delegated" };
    }

    const st = this._getState(id);
    let roleForMsg = forLeaderUpdate ? "leader" : "worker";
    let isUnackedRetry = false;

    if (!bypassGuards) {
      // 1) 收件箱或 Leader 更新非空？
      const work = this._hasPendingWork(agent, { forLeaderUpdate });
      if (!work.hasWork) {
        return { ok: true, skipped: true, reason: "inbox_empty" };
      }
      roleForMsg = work.role;

      // 2) 已有未过期 working 租约？不打断单会话工作中的 Agent
      if (this._hasActiveWorkingLease(id, now)) {
        return { ok: true, skipped: true, reason: "agent_working" };
      }

      // 3) 上次响铃后对方是否尚未上线拉取？
      // 注：机器对机器的 Webhook 工作流生命周期事件（workflow.completed 等）需保真透传，避免被同毫秒触发的 task.completed 冷却吞掉；
      // 面向人类的通知通道（iMessage / 邮件 / 飞书）则严格合并防骚扰。
      const isWebhookWorkflowLifecycle =
        cfg.type === "webhook" &&
        Boolean(event?.runId) &&
        ["workflow.completed", "workflow.confirm_required", "workflow.paused_error"].includes(event?.type);
      const lastSeen = Math.max(Number(agent.last_seen_at || 0), Number(st.last_seen_ms || 0));
      if (st.wake_sent_at > 0 && lastSeen >= st.wake_sent_at) {
        st.unacked_retry_count = 0;
        if (st.last_error_code === "unacked_retry") {
          st.health = "ok";
          st.last_error = "";
          st.last_error_code = "";
        }
      }
      if (!isWebhookWorkflowLifecycle && st.wake_sent_at > 0 && st.wake_sent_at > lastSeen) {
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

    // 在实际异步发送前同步记录状态，防并发连发 4 单瞬间击穿防骚扰（T1）；
    // 仅首次自动唤醒保留回滚快照，未应答补发（isUnackedRetry）失败时严禁回滚重试计数，消除每 60s 重试风暴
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

  async _dispatchChannel(agent, cfg, { role = "worker", taskId = "", event = null, isTest = false, isUnackedRetry = false, prevSnapshot = null, now = Date.now() } = {}) {
    const st = this._getState(agent.id);
    const message = buildDoorbellMessage({
      role,
      taskId,
      textOverride: cfg.text_override,
      isTest,
    });

    if (cfg.type === "webhook") {
      if (!this.webhooks) {
        this._markFailure(st, "no_webhook_dispatcher", "Webhook 派发器未就绪", now, { rollbackSnapshot: prevSnapshot });
        return { ok: false, channel: "webhook", error_code: "no_webhook_dispatcher", error: "Webhook 派发器未就绪" };
      }
      // 严守 I1：Webhook 门铃载荷仅含元事件与固定唤醒句，绝不塞入任务正文/附件/凭据；
      // 同时保持 I7 向后兼容的旧版事件名映射（task.created -> task.submitted 等）与安全元字段。
      const webhookEvent = event?.type === "task.created"
        ? "task.submitted"
        : (event?.type === "task.requeued" || event?.type === "task.resumed")
          ? "task.resumed"
          : (event?.type || (role === "leader" ? "task.updated" : "task.submitted"));
      const hubUrl = typeof this.webhooks._hubBaseUrl === "function" ? this.webhooks._hubBaseUrl() : "";
      const payload = isTest
        ? {
            event: "wake.test",
            agent_id: agent.id,
            ...(hubUrl ? { hub_url: hubUrl } : {}),
            timestamp: now,
            message,
          }
        : {
            event: webhookEvent,
            seq: Number(event?.seq || 0),
            ...(taskId ? { task_id: taskId } : {}),
            ...(event?.runId ? { run_id: event.runId } : {}),
            ...(event?.contextId ? { context_id: event.contextId } : {}),
            ...(event?.fromNode ? { from_node: event.fromNode } : {}),
            ...(event?.state ? { state: event.state } : {}),
            ...(event?.stepIndex !== undefined ? { step_index: event.stepIndex } : {}),
            ...(event?.stepName ? { step_name: event.stepName } : {}),
            ...(event?.early_stopped === true ? { early_stopped: true } : {}),
            ...(hubUrl ? { hub_url: hubUrl } : {}),
            agent_id: agent.id,
            timestamp: now,
            message,
          };
      const res = await this.webhooks.sendToAgent(agent.id, payload);
      if (res.ok) {
        this._markSuccess(st, { latencyMs: res.latency_ms ?? null, isUnackedRetry, now });
      } else {
        const errCode = res.status >= 500 ? `http_${res.status}` : (res.reason || "webhook_failed");
        this._markFailure(st, errCode, res.error || "Webhook 投递失败", now, { latencyMs: res.latency_ms ?? null, rollbackSnapshot: prevSnapshot });
      }
      return { ...res, channel: "webhook" };
    }

    if (cfg.type === "imessage") {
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

    // email / feishu 留作 PR 2 / PR 3 实机验证后开放真实投递，此处返回结构化未启用提示（仍遵守白名单校验）
    const unavailMsg = `${cfg.type} 唤醒通道尚未启用`;
    this._markFailure(st, "channel_not_implemented", unavailMsg, now, { rollbackSnapshot: prevSnapshot });
    return { ok: false, channel: cfg.type, error_code: "channel_not_implemented", error: unavailMsg };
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
    // P1-2：提醒实际未发出时回滚冷却时间戳与重试计数，避免一次离线/拒权烧掉后续恢复后的正常响铃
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
    // I2/I6：失败永不阻断派单，仅标黄（degraded）以便控制台与健康简报提醒
    st.health = "degraded";
  }

  // 设备执行完 pending_wakes 后回传结构化结果。
  recordDeviceWakeResult(deviceId, result = {}, now = Date.now()) {
    const wakeId = String(result?.wake_id || "").trim();
    if (!wakeId) return { ok: false, error: "缺少 wake_id" };
    const entry = this._inFlightDeviceWakes.get(wakeId);
    if (!entry || (deviceId && entry.deviceId !== deviceId)) {
      return { ok: false, ignored: true, reason: "unknown_or_mismatched_wake_id" };
    }
    this._inFlightDeviceWakes.delete(wakeId);
    const st = this._getState(entry.agentId);
    const rawStatus = String(result.status || "").trim().toLowerCase();
    const isOk = rawStatus ? rawStatus === "ok" : Boolean(result.ok);
    const status = rawStatus || (isOk ? "ok" : String(result.error_code || "imessage_failed").trim().toLowerCase());
    const latencyMs = Number.isFinite(Number(result.latency_ms)) ? Number(result.latency_ms) : Math.max(0, now - entry.createdAt);

    let out;
    if (isOk) {
      this._markSuccess(st, { latencyMs, isUnackedRetry: entry.isUnackedRetry, now });
      out = { ok: true, channel: "imessage", wake_id: wakeId, status: "ok", latency_ms: latencyMs };
    } else {
      const errCode = status || "imessage_failed";
      const errText =
        errCode === "macos_permission_denied"
          ? "macOS 未授予「信息 (Messages)」自动化权限，请在系统设置 → 隐私与安全性 → 自动化 中勾选允许"
          : errCode === "disabled"
            ? "Mac 设备未开启 iMessage 提醒开关（请在对应电脑 app.env 设置 AH_IMESSAGE_WAKE=1）"
            : String(result.error || `iMessage 发送失败 (${errCode})`);
      const rollbackSnapshot = st.last_wake_id === wakeId ? entry.prevSnapshot : null;
      this._markFailure(st, errCode, errText, now, { latencyMs, rollbackSnapshot });
      out = { ok: false, channel: "imessage", wake_id: wakeId, status: errCode, error_code: errCode, error: errText, latency_ms: latencyMs };
    }

    if (typeof entry.resolveTest === "function") {
      try { entry.resolveTest(out); } catch {}
    }
    return out;
  }

  // 手动测试按钮：绕过防骚扰与 working 守卫，直接实发一条测试提醒并返回实时结果（I3/T7）。
  async testAgentWake(agentId, { now = Date.now() } = {}) {
    return this.evaluateAndWake(agentId, {
      trigger: "manual_test",
      bypassGuards: true,
      now,
    });
  }

  // 订阅 store.setChangeHook 的总入口（覆盖 Worker 侧与 Leader 侧双向事件，同时对存量 webhook_url 零回归委托）。
  handleEvent(event) {
    try {
      this._handleEventInner(event);
    } catch (err) {
      this.logger?.warn?.(`[wake-channels] handleEvent failed: ${err?.message || err}`);
    }
  }

  _handleEventInner(event) {
    if (!event || typeof event !== "object") return;

    // I7 零回归：存量仅配 webhook_url 且无显式 metadata.wake 的 Agent 由 WebhookDispatcher 原样处理
    if (typeof this.webhooks?.handleEvent === "function") {
      try {
        this.webhooks.handleEvent(event);
      } catch (err) {
        this.logger?.warn?.(`[wake-channels] legacy webhook delegate failed: ${err?.message || err}`);
      }
    }

    // 1) 工作流卡点/完成事件 -> 通知非 owner 发起方 Leader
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

    // 2) 任务被认领进入 working：取消可能挂起的 15 秒终态复查，并标记对方已活跃
    if (event.type === "task.working" && event.agentId) {
      this.onAgentSeen(event.agentId);
      return;
    }

    // 3) Worker 侧门铃：新任务入队或暂停后恢复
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

    // 4) 终态回执或阻塞态后，若该 Worker 收件箱仍有排队任务，挂起 15 秒延迟复查（I3/T2）
    if (
      event.agentId &&
      ["task.completed", "task.failed", "task.input_required", "task.auth_required", "task.rejected"].includes(event.type)
    ) {
      this.schedulePostReceiptRecheck(event.agentId);
    }

    // 5) Leader 侧门铃：非 owner 发起方收到子任务终态或阻塞态通知（与旧 WebhookDispatcher 过滤语义一致）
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

  // 周期巡检：对已响铃但超过 retry_after_min 仍未响应且尚未重试的 Agent 执行一次补发（上限 1 次，标黄）。
  async tick(now = Date.now()) {
    const retried = [];
    // 清理超期未回传结果的 in-flight device wakes，记失败并回滚冷却，避免永久停留在 pending
    for (const [wakeId, entry] of [...this._inFlightDeviceWakes.entries()]) {
      if (now - entry.createdAt > this.deviceWakeTtlMs * 2) {
        this._inFlightDeviceWakes.delete(wakeId);
        try {
          const st = this._states.get(entry.agentId);
          if (st && st.last_wake_id === wakeId && st.last_status === "pending") {
            // 仅记超时告警但不清零 wake_sent_at，确保后续仍按 retry_after_min 触发最多 1 次未响应补发
            this._markFailure(st, "device_result_timeout", "中继 Mac 长时间未回传提醒执行结果", now);
          }
        } catch {}
      }
    }
    for (const [agentId, st] of [...this._states.entries()]) {
      try {
        if (!st.wake_sent_at || st.unacked_retry_count > 0) continue;
        const agent = this.store?.getAgent?.(agentId);
        if (!agent || !agent.enabled) continue;
        const cfg = this.resolveEffectiveWakeConfig(agent);
        if (!cfg || !cfg.enabled) continue;
        if (cfg.legacy_webhook && typeof this.webhooks?.handleEvent === "function") continue;
        const lastSeen = Math.max(Number(agent.last_seen_at || 0), Number(st.last_seen_ms || 0));
        if (lastSeen >= st.wake_sent_at) {
          st.unacked_retry_count = 0;
          continue;
        }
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
