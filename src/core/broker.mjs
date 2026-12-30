// 长轮询与在线状态中心（LongPollBroker）。
// 维护单调事件流（上限 40 秒 hold，防止 Cloudflare/Nginx 60 秒断连），
// 并依据活跃连接与名片轮询间隔 × 1.5 动态计算 Agent 与电脑设备的在线状态。

import {
  sanitizeDeviceCapabilities,
  sanitizeDoctorReport,
  sanitizeSettingsApplyResult,
} from "./device-settings.mjs";

export const MAX_LONGPOLL_SEC = 40;
const WORKSPACE_APPLY_TTL_MS = 10 * 60 * 1000;
const DEVICE_SETTINGS_APPLY_TTL_MS = 10 * 60 * 1000;
const DEVICE_DOCTOR_REQUEST_TTL_MS = 10 * 60 * 1000;

const DEVICE_WAKE_EVENT_TYPES = new Set([
  "task.created",
  "task.resumed",
  "task.requeued",
  "task.canceled",
  "task.steered",
  "device.updated",
  "device.refresh_requested",
  "device.wake_requested",
  "device.settings_apply_requested",
  "device.doctor_requested",
  "agent.updated",
  "agent.created",
]);

const DEVICE_CONTROL_EVENT_TYPES = new Set([
  "task.steered",
  "task.canceled",
  "device.refresh_requested",
  "device.workspace_apply_requested",
  "device.settings_apply_requested",
  "device.doctor_requested",
  "device.wake_requested",
  "device.updated",
]);

const DEVICE_SUPPRESS_EVENT_TYPES = new Set([
  "task.working",
  "task.completed",
  "task.failed",
  "task.input_required",
  "task.auth_required",
  "task.updated",
  "task.rejected",
  "task.resolved",
  "task.deleted",
  "task.activities_updated",
  "thread.deleted",
  "device.synced",
  "device.deleted",
  "device.settings_applied",
  "device.doctor_reported",
  "agent.deleted",
  "oauth.grant_revoked",
  "oauth.actor_grants_revoked",
]);

function isDeviceWakeEvent(event) {
  const t = String(event?.type || "");
  if (!t) return true;
  if (DEVICE_WAKE_EVENT_TYPES.has(t)) return true;
  if (DEVICE_SUPPRESS_EVENT_TYPES.has(t)) return false;
  return true;
}

export function isDeviceControlEvent(event) {
  const t = String(event?.type || "");
  return Boolean(t) && DEVICE_CONTROL_EVENT_TYPES.has(t);
}

export function normalizePollIdList(raw, maxLen = 64, maxItemLen = 128) {
  const arr = Array.isArray(raw) || raw instanceof Set
    ? [...raw]
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item || "").trim();
    if (!s || s.length > maxItemLen || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxLen) break;
  }
  return out;
}

// 采集单设备在途任务的控制信令（取消/状态偏离 + 未投递 steer），供 HTTP 与同进程 poll 复用。
// 仅检查设备当前显式上报的 activeTaskIds（且严格归属本设备 agentIds），避免扫描孤儿 working 任务触发 0ms 空转或 O(200) 全扫。
export function collectDeviceControlSignals({
  store,
  deviceId = "",
  agentIds = null,
  activeTaskIds = [],
  seenSteerIds = [],
} = {}) {
  const activeIds = normalizePollIdList(activeTaskIds, 64);
  if (!store || activeIds.length === 0) {
    return { canceled_task_ids: [], pending_steers: [] };
  }
  const allowedAgentSet = new Set(
    (Array.isArray(agentIds) || agentIds instanceof Set
      ? [...agentIds]
      : deviceId && store
        ? store.listAgents({ device_id: deviceId }).map((a) => a.id)
        : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );
  if (allowedAgentSet.size === 0) {
    return { canceled_task_ids: [], pending_steers: [] };
  }

  const seenSteerSet = new Set(normalizePollIdList(seenSteerIds, 128));
  const canceledTaskIds = [];
  const pendingSteers = [];

  for (const tid of activeIds) {
    const task = store.getTask(tid);
    // 严格越权边界：只检查属于本设备 Agent 的任务，绝不暴露其他设备任务状态
    if (!task || !allowedAgentSet.has(task.to_agent_id)) continue;
    if (task.state !== "working") {
      canceledTaskIds.push(task.id);
      continue;
    }
    const rawSteers = Array.isArray(task?.progress?.pending_steers) ? task.progress.pending_steers : [];
    if (rawSteers.length === 0) continue;
    const unseen = rawSteers.filter((s) => {
      const sid = String(s?.steer_id || "").trim();
      return Boolean(sid) && !seenSteerSet.has(sid);
    });
    if (unseen.length > 0) {
      pendingSteers.push({ task_id: task.id, steers: unseen });
    }
  }

  return {
    canceled_task_ids: canceledTaskIds,
    pending_steers: pendingSteers,
  };
}

export class LongPollBroker {
  constructor(store) {
    this.store = store;
    this._lastSeq = 0;
    this._initSeq = 0;
    try {
      if (this.store) {
        const s = Number(this.store.currentSeq() || 0);
        this._initSeq = s;
        this._lastSeq = s;
      }
    } catch {}
    this._waiters = new Set();
    this._subscribers = new Set();
    // 仅供 Hub 内部状态缓存失效使用，绝不计入 _subscribers（SSE 客户端连接数）。
    this._invalidationListeners = new Set();
    // scopeKey -> count（当前正挂在 /poll 上的连接数）
    this._liveDevices = new Map();
    this._liveAgents = new Map();
    // 作用域最新相关 seq，避免无关事件导致设备/Agent 长轮询立即假唤醒
    this._deviceSeq = new Map();
    this._agentDeviceWakeSeq = new Map();
    this._deviceControlSeq = new Map();
    this._agentControlSeq = new Map();
    this._agentSeq = new Map();
    // deviceId -> { requested_at, worker_key }（跨机一键刷新能力信号，复用长轮询零新连接）
    this._pendingDeviceRefresh = new Map();
    // `${deviceId}\u0000${workerKey}` -> 待设备落盘的工作区根目录修改（{ mode, path }；内存级、短 TTL，Hub 重启即丢弃，控制台会显示未确认）
    this._pendingWorkspaceApply = new Map();
    // deviceId -> Array<WakeSignal>（Mac iMessage 门铃内存控制信令，零新 SSE、短 TTL）
    this._pendingDeviceWakes = new Map();
    // deviceId -> Array<SettingsApplySignal>（控制台远程设备设置内存信令队列，短 TTL，零新表）
    this._pendingDeviceSettingsApply = new Map();
    // `${deviceId}\u0000${requestId}` -> { worker_key, enabled, expires_at }（仅记录机主签发的待确认 Worker 启停请求，防被控设备自行恢复已暂停 Agent）
    this._pendingWorkerEnabledByRequest = new Map();
    // deviceId -> { request_id, requested_at }（控制台触发设备 doctor 自检的一次性内存信令）
    this._pendingDeviceDoctor = new Map();
    // deviceId -> 脱敏后的最近一次设备 doctor 自检报告（仅内存，仅机主可读）
    this._deviceDoctorReports = new Map();
    // deviceId -> 最近一次远程设备设置应用回执（仅内存）
    this._deviceSettingsResults = new Map();
    // deviceId -> 经白名单清洗的设备内存能力快照（零新表；Hub 重启后为空，由 poll 触发 sync_requested 补同步）
    this._deviceCapabilities = new Map();
    // 额外的只读可达性判定器（如 MCP Events 实时订阅健康），避免各调用方重复透传模块实例
    this._reachabilityProviders = new Set();
  }

  registerReachabilityProvider(fn) {
    if (typeof fn !== "function") return () => {};
    this._reachabilityProviders.add(fn);
    return () => {
      this._reachabilityProviders.delete(fn);
    };
  }

  currentSeq() {
    try {
      if (!this.store) return this._lastSeq;
      const seq = Number(this.store.currentSeq() || 0);
      if (seq > this._lastSeq) this._lastSeq = seq;
      return this._lastSeq;
    } catch {
      // 服务优雅关闭阶段 store 可能先于 socket close 回调关闭，此时回退最近已知 seq 避免未捕获异常
      return this._lastSeq;
    }
  }

  addStateInvalidationListener(fn) {
    if (typeof fn !== "function") return () => {};
    this._invalidationListeners.add(fn);
    return () => {
      this._invalidationListeners.delete(fn);
    };
  }

  _notifyInvalidation() {
    if (!this._invalidationListeners.size) return;
    for (const fn of [...this._invalidationListeners]) {
      try {
        fn();
      } catch {}
    }
  }

  _incMap(map, key) {
    if (!key) return;
    const prev = map.get(key) || 0;
    map.set(key, prev + 1);
    if (prev === 0 && (map === this._liveDevices || map === this._liveAgents)) {
      this._notifyInvalidation();
    }
  }

  _decMap(map, key) {
    if (!key) return;
    const next = (map.get(key) || 0) - 1;
    if (next <= 0) {
      map.delete(key);
      if (map === this._liveDevices || map === this._liveAgents) {
        this._notifyInvalidation();
      }
    } else {
      map.set(key, next);
    }
  }

  isDeviceConnected(deviceId) {
    return (this._liveDevices.get(deviceId) || 0) > 0;
  }

  isAgentConnected(agentId) {
    return (this._liveAgents.get(agentId) || 0) > 0;
  }

  isDeviceOnline(device, now = Date.now()) {
    if (!device) return false;
    if (this.isDeviceConnected(device.id)) return true;
    if (!device.last_seen_at) return false;
    const minPoll = device.transport === "longpoll" ? Math.max(Number(device.poll_interval_min || 5), 2) : Math.max(Number(device.poll_interval_min || 5), 1);
    const windowMs = minPoll * 60_000 * 1.5;
    return now - Number(device.last_seen_at) <= windowMs;
  }

  isAgentOnline(agent, deviceMap = new Map(), now = Date.now()) {
    if (!agent) return false;
    if (String(agent.metadata?.command_error || "").trim()) return false;
    if (agent.kind === "device-worker" && agent.device_id) {
      const dev = deviceMap.get(agent.device_id);
      if (dev) return this.isDeviceOnline(dev, now);
    }
    if (this.isAgentConnected(agent.id)) return true;
    if (!agent.last_seen_at) return false;
    const defaultMin = agent.transport === "webhook" ? 30 : agent.transport === "longpoll" ? 2 : 5;
    const pollMin = Number(agent.poll_interval_min || defaultMin) || defaultMin;
    const windowMs = pollMin * 60_000 * 1.5;
    return now - Number(agent.last_seen_at) <= windowMs;
  }

  // I6：可达性（reachable）与在线（online）解耦；即使超过轮询窗口，只要已配置且健康的门铃或实时事件订阅即视为可派单可达。
  isAgentReachable(agent, deviceMap = new Map(), now = Date.now(), wakeChannels = null) {
    if (!agent || !agent.enabled) return false;
    if (String(agent.metadata?.command_error || "").trim()) return false;
    if (this.isAgentOnline(agent, deviceMap, now)) return true;
    if (wakeChannels && typeof wakeChannels.isAgentWakeReachable === "function") {
      if (wakeChannels.isAgentWakeReachable(agent, deviceMap, now)) return true;
    }
    for (const provider of this._reachabilityProviders) {
      try {
        if (provider(agent, deviceMap, now)) return true;
      } catch {}
    }
    return false;
  }

  setDeviceCapabilities(deviceId, caps = {}, now = Date.now()) {
    const id = String(deviceId || "").trim();
    if (!id || !caps || typeof caps !== "object") return;
    const prev = this._deviceCapabilities.get(id) || {};
    // 安全边界：仅白名单记录已知设备能力字段，避免远端设备注入任意键进入状态快照
    const sanitized = sanitizeDeviceCapabilities(caps, now);
    const next = { ...prev, ...sanitized, updated_at: now };
    if (Object.prototype.hasOwnProperty.call(sanitized, "settings_apply") && sanitized.settings_apply) {
      this._deviceSettingsResults.set(id, sanitized.settings_apply);
    }
    this._deviceCapabilities.set(id, next);
    this._notifyInvalidation();
  }

  deleteAgentState(agentId) {
    const id = String(agentId || "").trim();
    if (!id) return;
    this._agentDeviceWakeSeq.delete(id);
    this._agentControlSeq.delete(id);
    this._agentSeq.delete(id);
    for (const waiter of [...this._waiters]) {
      if (waiter.agentId === id) {
        // 使用 deleted 而非 aborted，确保在途 HTTP 长轮询立即返回 404 关闭连接，避免挂死到客户端超时。
        waiter.resolve({ woke: false, seq: this.currentSeq(), deleted: true });
      }
    }
    this._notifyInvalidation();
  }

  deleteDeviceCapabilities(deviceId, { agentIds = [] } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return;
    this._deviceCapabilities.delete(id);
    this._deviceSeq.delete(id);
    this._deviceControlSeq.delete(id);
    this._pendingDeviceRefresh.delete(id);
    this._pendingDeviceWakes.delete(id);
    this._pendingDeviceSettingsApply.delete(id);
    const reqPrefix = `${id}\u0000`;
    for (const k of [...this._pendingWorkspaceApply.keys()]) {
      if (k.startsWith(reqPrefix)) this._pendingWorkspaceApply.delete(k);
    }
    for (const k of [...this._pendingWorkerEnabledByRequest.keys()]) {
      if (k.startsWith(reqPrefix)) this._pendingWorkerEnabledByRequest.delete(k);
    }
    this._pendingDeviceDoctor.delete(id);
    this._deviceDoctorReports.delete(id);
    this._deviceSettingsResults.delete(id);
    const childList = Array.isArray(agentIds) ? agentIds.map((x) => String(x || "").trim()).filter(Boolean) : [];
    const childSet = new Set(childList);
    for (const aid of childList) {
      this._agentDeviceWakeSeq.delete(aid);
      this._agentControlSeq.delete(aid);
      this._agentSeq.delete(aid);
    }
    // 主动结束归属被删设备或子 Agent 的在途长轮询 waiter，使用 deleted 让 HTTP 路由立刻返回 404 关闭连接并清零计数。
    for (const waiter of [...this._waiters]) {
      if (waiter.deviceId === id || (waiter.agentId && childSet.has(waiter.agentId))) {
        waiter.resolve({ woke: false, seq: this.currentSeq(), deleted: true });
      }
    }
    this._notifyInvalidation();
  }

  getDeviceCapabilities(deviceId) {
    const id = String(deviceId || "").trim();
    return id ? (this._deviceCapabilities.get(id) || null) : null;
  }

  setDeviceSettingsResult(deviceId, result, now = Date.now()) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const sanitized = sanitizeSettingsApplyResult(result, now);
    if (!sanitized) return null;
    this._deviceSettingsResults.set(id, sanitized);
    const prev = this._deviceCapabilities.get(id);
    if (prev) {
      this._deviceCapabilities.set(id, { ...prev, settings_apply: sanitized, updated_at: now });
    }
    this._notifyInvalidation();
    return sanitized;
  }

  getDeviceSettingsResult(deviceId) {
    const id = String(deviceId || "").trim();
    return id ? (this._deviceSettingsResults.get(id) || null) : null;
  }

  setDeviceDoctorReport(deviceId, report, now = Date.now()) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    // Hub 接收侧二次脱敏与限长，防止异常或被控设备上报未脱敏凭据或超长列表
    const sanitized = sanitizeDoctorReport(report, { now });
    this._deviceDoctorReports.set(id, sanitized);
    this._notifyInvalidation();
    return sanitized;
  }

  getDeviceDoctorReport(deviceId) {
    const id = String(deviceId || "").trim();
    return id ? (this._deviceDoctorReports.get(id) || null) : null;
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._subscribers.add(listener);
    return () => {
      this._subscribers.delete(listener);
    };
  }

  _matchesEvent(waiter, event) {
    if (!event) return false;
    const evSeq = Number(event.seq || 0);
    if (evSeq <= waiter.sinceSeq) return false;
    if (waiter.scope === "all" || waiter.scope === "web") return true;
    if (waiter.scope === "device") {
      // 过滤掉 DeviceDaemon 自身状态回响（working/completed/failed 等），只在新单/恢复/取消/配置变更时唤醒
      if (!isDeviceWakeEvent(event)) return false;
      if (event.deviceId && event.deviceId === waiter.deviceId) return true;
      if (event.agentId && waiter.agentIds?.has(event.agentId)) return true;
      return false;
    }
    if (waiter.scope === "device_control") {
      if (!isDeviceControlEvent(event)) return false;
      if (event.deviceId && event.deviceId === waiter.deviceId) return true;
      if (event.agentId && waiter.agentIds?.has(event.agentId)) return true;
      return false;
    }
    if (waiter.scope === "agent") {
      if (event.agentId && event.agentId === waiter.agentId) return true;
      if (event.fromNode && event.fromNode === waiter.agentId) return true;
      return false;
    }
    return true;
  }

  publish(event) {
    if (!event) return;
    const rawSeq = Number(event.seq || 0);
    if (rawSeq > this._lastSeq) this._lastSeq = rawSeq;
    const effectiveSeq = rawSeq > 0 ? rawSeq : this._lastSeq;

    if (effectiveSeq > 0) {
      if (isDeviceWakeEvent(event)) {
        if (event.deviceId) {
          this._deviceSeq.set(event.deviceId, Math.max(this._deviceSeq.get(event.deviceId) || 0, effectiveSeq));
        }
        if (event.agentId) {
          this._agentDeviceWakeSeq.set(
            event.agentId,
            Math.max(this._agentDeviceWakeSeq.get(event.agentId) || 0, effectiveSeq)
          );
        }
      }
      if (isDeviceControlEvent(event)) {
        if (event.deviceId) {
          this._deviceControlSeq.set(event.deviceId, Math.max(this._deviceControlSeq.get(event.deviceId) || 0, effectiveSeq));
        }
        if (event.agentId) {
          this._agentControlSeq.set(
            event.agentId,
            Math.max(this._agentControlSeq.get(event.agentId) || 0, effectiveSeq)
          );
        }
      }
      if (event.agentId) {
        this._agentSeq.set(event.agentId, Math.max(this._agentSeq.get(event.agentId) || 0, effectiveSeq));
      }
      if (event.fromNode) {
        this._agentSeq.set(event.fromNode, Math.max(this._agentSeq.get(event.fromNode) || 0, effectiveSeq));
      }
    }

    for (const waiter of [...this._waiters]) {
      if (this._matchesEvent(waiter, event)) {
        waiter.resolve({ woke: true, seq: effectiveSeq || this.currentSeq(), event });
      }
    }
    if (this._subscribers.size > 0) {
      for (const listener of [...this._subscribers]) {
        try {
          listener(event);
        } catch {}
      }
    }
    this._notifyInvalidation();
  }

  // 轻量瞬态事件通道（如节流后的 task.progress）：仅广播给 SSE 订阅者，不推进 seq 也不唤醒任何设备/Agent 长轮询。
  publishEphemeral(event) {
    if (!event || this._subscribers.size === 0) return;
    const payload = { ...event, ephemeral: true };
    delete payload.seq;
    for (const listener of [...this._subscribers]) {
      try {
        listener(payload);
      } catch {}
    }
  }

  // 内存级一次性刷新信令（TTL 24h；若 Hub 重启，设备重连时本身会自动触发 startup 探测）。
  requestDeviceRefresh(deviceId, { workerKey = "", now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const reqKey = String(workerKey || "").trim();
    const prev = this._pendingDeviceRefresh.get(id);
    const prevFresh = prev && now - Number(prev.requested_at || 0) <= 24 * 3600 * 1000 ? prev : null;
    const mergedKey = prevFresh
      ? (prevFresh.worker_key && prevFresh.worker_key === reqKey ? reqKey : "")
      : reqKey;
    const req = {
      requested_at: now,
      worker_key: mergedKey,
    };
    this._pendingDeviceRefresh.set(id, req);
    for (const waiter of [...this._waiters]) {
      if ((waiter.scope === "device" || waiter.scope === "device_control") && waiter.deviceId === id) {
        waiter.resolve({
          woke: true,
          seq: this.currentSeq(),
          event: { type: "device.refresh_requested", deviceId: id, workerKey: mergedKey },
        });
      }
    }
    return req;
  }

  consumeDeviceRefresh(deviceId, { now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const req = this._pendingDeviceRefresh.get(id) || null;
    if (!req) return null;
    this._pendingDeviceRefresh.delete(id);
    if (now - Number(req.requested_at || 0) > 24 * 3600 * 1000) return null;
    return req;
  }

  requestWorkspaceApply(deviceId, { workerKey, root, requestId, operator = "owner", now = Date.now() }) {
    const id = String(deviceId || "").trim();
    this._pendingWorkspaceApply.set(`${id}\u0000${workerKey}`, {
      request_id: requestId,
      worker_key: workerKey,
      root,
      operator,
      requested_at: now,
    });
    for (const waiter of [...this._waiters]) {
      if ((waiter.scope === "device" || waiter.scope === "device_control") && waiter.deviceId === id) {
        waiter.resolve({
          woke: true,
          seq: this.currentSeq(),
          event: { type: "device.workspace_apply_requested", deviceId: id, workerKey },
        });
      }
    }
  }

  consumeWorkspaceApply(deviceId, { now = Date.now() } = {}) {
    const prefix = `${String(deviceId || "").trim()}\u0000`;
    const out = [];
    for (const [key, req] of [...this._pendingWorkspaceApply]) {
      if (!key.startsWith(prefix)) continue;
      this._pendingWorkspaceApply.delete(key);
      if (now - req.requested_at <= WORKSPACE_APPLY_TTL_MS) out.push(req);
    }
    return out;
  }

  // 内存级远程设备设置信令队列（复用设备既有长轮询，短 TTL 自动丢弃过期请求）。
  requestDeviceSettingsApply(deviceId, { requestId, patch, operator = "owner", now = Date.now(), ttlMs = DEVICE_SETTINGS_APPLY_TTL_MS } = {}) {
    const id = String(deviceId || "").trim();
    if (!id || !patch || typeof patch !== "object") return null;
    const item = {
      request_id: String(requestId || "").trim(),
      patch,
      operator: String(operator || "owner"),
      requested_at: now,
      expires_at: now + Math.max(5_000, Number(ttlMs) || DEVICE_SETTINGS_APPLY_TTL_MS),
    };
    const list = (this._pendingDeviceSettingsApply.get(id) || []).filter((x) => Number(x.expires_at || 0) > now);
    list.push(item);
    this._pendingDeviceSettingsApply.set(id, list.slice(-16));
    if (item.request_id && patch.worker_enabled && typeof patch.worker_enabled.enabled === "boolean" && patch.worker_enabled.worker_key) {
      for (const [k, v] of [...this._pendingWorkerEnabledByRequest.entries()]) {
        if (Number(v?.expires_at || 0) <= now) this._pendingWorkerEnabledByRequest.delete(k);
      }
      this._pendingWorkerEnabledByRequest.set(`${id}\u0000${item.request_id}`, {
        worker_key: String(patch.worker_enabled.worker_key),
        enabled: Boolean(patch.worker_enabled.enabled),
        expires_at: item.expires_at,
      });
    }
    for (const waiter of [...this._waiters]) {
      if ((waiter.scope === "device" || waiter.scope === "device_control") && waiter.deviceId === id) {
        waiter.resolve({
          woke: true,
          seq: this.currentSeq(),
          event: { type: "device.settings_apply_requested", deviceId: id, requestId: item.request_id },
        });
      }
    }
    return item;
  }

  consumeDeviceSettingsApply(deviceId, { now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return [];
    const list = this._pendingDeviceSettingsApply.get(id);
    if (!list || !list.length) return [];
    this._pendingDeviceSettingsApply.delete(id);
    return list.filter((x) => Number(x.expires_at || 0) > now);
  }

  // 仅当设备回传与机主签发 requestId 匹配且 ok=true 的确认回执时消费并返回目标 worker_enabled，
  // 用于 Hub 侧同步落库 agents.enabled；未签发或已过期的 requestId 一律返回 null，防被控设备擅自篡改启用态。
  consumeConfirmedWorkerEnabled(deviceId, requestId, { ok = false, now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    const reqId = String(requestId || "").trim();
    if (!id || !reqId) return null;
    const key = `${id}\u0000${reqId}`;
    const entry = this._pendingWorkerEnabledByRequest.get(key) || null;
    if (!entry) return null;
    this._pendingWorkerEnabledByRequest.delete(key);
    if (!ok || Number(entry.expires_at || 0) <= now) return null;
    return { worker_key: entry.worker_key, enabled: entry.enabled };
  }

  // 内存级远程触发设备 doctor 自检信令（合并同设备重复请求）。
  requestDeviceDoctor(deviceId, { requestId = "", now = Date.now(), ttlMs = DEVICE_DOCTOR_REQUEST_TTL_MS } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const req = {
      request_id: String(requestId || "").trim(),
      requested_at: now,
      expires_at: now + Math.max(5_000, Number(ttlMs) || DEVICE_DOCTOR_REQUEST_TTL_MS),
    };
    this._pendingDeviceDoctor.set(id, req);
    for (const waiter of [...this._waiters]) {
      if ((waiter.scope === "device" || waiter.scope === "device_control") && waiter.deviceId === id) {
        waiter.resolve({
          woke: true,
          seq: this.currentSeq(),
          event: { type: "device.doctor_requested", deviceId: id, requestId: req.request_id },
        });
      }
    }
    return req;
  }

  consumeDeviceDoctor(deviceId, { now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return null;
    const req = this._pendingDeviceDoctor.get(id) || null;
    if (!req) return null;
    this._pendingDeviceDoctor.delete(id);
    if (Number(req.expires_at || 0) <= now) return null;
    return req;
  }

  // 内存级设备门铃信令队列（复用设备既有长轮询，不新增 SSE，短 TTL 自动丢弃过期信令）。
  requestDeviceWake(deviceId, wakeSignal, { now = Date.now(), ttlMs = 120_000 } = {}) {
    const id = String(deviceId || "").trim();
    if (!id || !wakeSignal || typeof wakeSignal !== "object") return null;
    const item = {
      ...wakeSignal,
      expires_at: Number(wakeSignal.expires_at || (now + Math.max(5_000, Number(ttlMs) || 120_000))),
      requested_at: now,
    };
    const list = (this._pendingDeviceWakes.get(id) || []).filter((x) => Number(x.expires_at || 0) > now);
    list.push(item);
    // 防异常积压，仅保留最新 32 条未过期门铃
    this._pendingDeviceWakes.set(id, list.slice(-32));
    for (const waiter of [...this._waiters]) {
      if ((waiter.scope === "device" || waiter.scope === "device_control") && waiter.deviceId === id) {
        waiter.resolve({
          woke: true,
          seq: this.currentSeq(),
          event: { type: "device.wake_requested", deviceId: id, wakeId: item.wake_id },
        });
      }
    }
    return item;
  }

  consumeDeviceWakes(deviceId, { now = Date.now() } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) return [];
    const list = this._pendingDeviceWakes.get(id);
    if (!list || !list.length) return [];
    this._pendingDeviceWakes.delete(id);
    return list
      .filter((x) => Number(x.expires_at || 0) > now)
      .map((x) => ({
        ...x,
        remaining_ttl_ms: Math.max(0, Number(x.expires_at) - now),
      }));
  }

  waitForChange({
    scope = "all",
    sinceSeq = 0,
    timeoutSec = 30,
    deviceId = null,
    agentId = null,
    agentIds = null,
    signal = null,
  } = {}) {
    const curSeq = this.currentSeq();
    const since = Number(sinceSeq || 0);
    const agentIdSet = agentIds ? new Set(agentIds) : null;

    let shouldWakeImmediate = false;
    if (scope === "device_control") {
      // 控制轮询的初始态已由前置数据库快照判定；since === 0 时绝不因历史 curSeq > 0 假唤醒
      if (since > 0 && curSeq > since) {
        let scopeSeq = deviceId ? (this._deviceControlSeq.get(deviceId) || 0) : 0;
        if (agentIdSet) {
          for (const aid of agentIdSet) {
            const aSeq = this._agentControlSeq.get(aid) || 0;
            if (aSeq > scopeSeq) scopeSeq = aSeq;
          }
        }
        shouldWakeImmediate = scopeSeq > since;
      }
    } else if (curSeq > since) {
      if (scope === "all" || scope === "web" || since === 0 || since < this._initSeq) {
        shouldWakeImmediate = true;
      } else if (scope === "device") {
        let scopeSeq = deviceId ? (this._deviceSeq.get(deviceId) || 0) : 0;
        if (agentIdSet) {
          for (const aid of agentIdSet) {
            const aSeq = this._agentDeviceWakeSeq.get(aid) || 0;
            if (aSeq > scopeSeq) scopeSeq = aSeq;
          }
        }
        shouldWakeImmediate = scopeSeq > since;
      } else if (scope === "agent") {
        const scopeSeq = agentId ? (this._agentSeq.get(agentId) || 0) : 0;
        shouldWakeImmediate = scopeSeq > since;
      } else {
        shouldWakeImmediate = true;
      }
    }
    if (shouldWakeImmediate) {
      return Promise.resolve({ woke: true, seq: curSeq, immediate: true });
    }
    const clampedSec = Math.min(Math.max(Number(timeoutSec || 30), 1), MAX_LONGPOLL_SEC);
    if (clampedSec <= 0) {
      return Promise.resolve({ woke: false, seq: curSeq, timeout: true });
    }

    return new Promise((resolve) => {
      let settled = false;

      if (deviceId) this._incMap(this._liveDevices, deviceId);
      if (agentId) this._incMap(this._liveAgents, agentId);

      const cleanup = () => {
        if (deviceId) this._decMap(this._liveDevices, deviceId);
        if (agentId) this._decMap(this._liveAgents, agentId);
        this._waiters.delete(waiter);
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const waiter = {
        scope,
        sinceSeq: Number(sinceSeq || 0),
        deviceId,
        agentId,
        agentIds: agentIdSet,
        resolve: finish,
      };
      this._waiters.add(waiter);

      const onAbort = () => finish({ woke: false, seq: this.currentSeq(), aborted: true });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        finish({ woke: false, seq: this.currentSeq(), timeout: true });
      }, clampedSec * 1000);
      if (typeof timer.unref === "function") timer.unref();
    });
  }
}
