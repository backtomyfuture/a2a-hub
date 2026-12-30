// SSE 视图感知增量过滤与指数退避重连纯逻辑（供 app.js 与 Node 单测共用）。

const GLOBAL_BADGE_EVENT_TYPES = new Set([
  "task.input_required",
  "task.auth_required",
  "task.auth_decided",
  "task.replied",
  "task.resolved",
  "task.resumed",
  "task.completed",
  "task.failed",
  "task.canceled",
  "task.rejected",
  "task.orphan_submitted",
  "schedule.missed",
  "schedule.failed",
  "schedule.hook_dropped",
]);

export function classifySseRefresh({
  events = [],
  activeTab = "home",
  selectedThreadId = "",
  selectedAgentId = "",
  selectedDeviceId = "",
  selectedScheduleKey = "",
  showSettingsDrawer = false,
} = {}) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  if (!list.length) {
    return { shouldRefreshState: false, shouldRefreshThread: false, skippedForTabs: [] };
  }

  let shouldRefreshState = false;
  let shouldRefreshThread = false;
  const skippedTabs = new Set();
  const activityUpdates = [];

  for (const ev of list) {
    const type = String(ev.type || "").trim();
    if (type === "task.activities_updated") {
      // 终态摘录晚到仅精准失效对应节点缓存，不触发全局 state 或列表刷新，也不推进水位。
      if (ev.taskId || ev.contextId) {
        activityUpdates.push({
          taskId: String(ev.taskId || ""),
          contextId: String(ev.contextId || ""),
        });
      }
      continue;
    }
    const isBadgeEvent = GLOBAL_BADGE_EVENT_TYPES.has(type) || type.startsWith("workflow.");
    if (isBadgeEvent) {
      shouldRefreshState = true;
    } else if (type.startsWith("schedule.")) {
      if (activeTab === "home" || activeTab === "schedules" || Boolean(selectedScheduleKey)) {
        shouldRefreshState = true;
      } else {
        skippedTabs.add("schedules");
        skippedTabs.add("home");
      }
    } else if (type === "agent.heartbeat") {
      if (activeTab === "home" || activeTab === "agents" || Boolean(selectedAgentId) || Boolean(selectedDeviceId)) {
        shouldRefreshState = true;
      } else {
        skippedTabs.add("agents");
        skippedTabs.add("home");
      }
    } else if (type.startsWith("agent.") || type.startsWith("device.")) {
      if (activeTab !== "schedules" || Boolean(selectedAgentId) || Boolean(selectedDeviceId) || Boolean(showSettingsDrawer)) {
        shouldRefreshState = true;
      } else {
        skippedTabs.add("agents");
        skippedTabs.add("home");
      }
    } else if (type === "task.updated" || type === "task.progress") {
      const hasScheduleRef = Boolean(ev.scheduleId || ev.schedule_id);
      if (activeTab === "schedules" && !selectedAgentId && !hasScheduleRef) {
        skippedTabs.add("home");
        skippedTabs.add("threads");
        skippedTabs.add("agents");
      } else {
        // 始终保留 task.updated / task.progress 在相关视图（home/agents/threads）中的实时刷新
        shouldRefreshState = true;
      }
    } else {
      shouldRefreshState = true;
    }

    if (activeTab === "threads" && selectedThreadId) {
      if ((ev.contextId && ev.contextId === selectedThreadId) || (!ev.contextId && type === "task.resolved")) {
        shouldRefreshThread = true;
      }
    }
  }

  return {
    shouldRefreshState,
    shouldRefreshThread,
    skippedForTabs: shouldRefreshState ? [] : [...skippedTabs],
    ...(activityUpdates.length ? { activityUpdates } : {}),
  };
}

function isInlineProgressPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return (
    (typeof raw.stage === "string" && raw.stage.trim().length > 0) ||
    (typeof raw.detail === "string" && raw.detail.trim().length > 0) ||
    (typeof raw.message === "string" && raw.message.trim().length > 0) ||
    (raw.pct !== undefined && raw.pct !== null && Number.isFinite(Number(raw.pct)))
  );
}

const TERMINAL_PROGRESS_STATES = new Set(["completed", "failed", "canceled", "rejected"]);

// 当整批 SSE delta 均为携带内联 progress 的 task.progress 事件时，原地更新 state 中的对应任务，
// 避免触发全量 /api/v1/state 重拉或整页重绘打断输入框焦点；缺 payload 时返回 handledAll=false 自动降级。
// 严格保护终态任务与较新进度不被迟到事件覆盖，仅返回实际被接受的更新。
export function applyInlineTaskProgressEvents(state, events = []) {
  const list = Array.isArray(events) ? events.filter(Boolean) : [];
  if (!state || !list.length) {
    return { handledAll: false, patched: false, updates: [] };
  }
  const allInline = list.every(
    (ev) =>
      String(ev?.type || "").trim() === "task.progress" &&
      Boolean(ev.taskId || ev.task_id) &&
      isInlineProgressPayload(ev.progress)
  );
  if (!allInline) {
    return { handledAll: false, patched: false, updates: [] };
  }

  let patched = false;
  const updates = [];
  const canApplyToList = (arr, taskId, updatedAt) => {
    if (!Array.isArray(arr)) return { found: false, allowed: true, maxUpdatedAt: 0 };
    let found = false;
    let maxUpdatedAt = 0;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || item.id !== taskId) continue;
      found = true;
      if (TERMINAL_PROGRESS_STATES.has(String(item.state || ""))) {
        return { found: true, allowed: false, maxUpdatedAt: Number(item.updated_at || 0) };
      }
      const curTs = Number(item.updated_at || 0);
      if (curTs > maxUpdatedAt) maxUpdatedAt = curTs;
    }
    if (found && Number.isFinite(updatedAt) && updatedAt < maxUpdatedAt) {
      return { found: true, allowed: false, maxUpdatedAt };
    }
    return { found, allowed: true, maxUpdatedAt };
  };
  const patchList = (arr, taskId, nextProgress, updatedAt) => {
    if (!Array.isArray(arr)) return false;
    let changed = false;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || item.id !== taskId) continue;
      arr[i] = {
        ...item,
        progress: { ...(item.progress && typeof item.progress === "object" ? item.progress : {}), ...nextProgress },
        updated_at: Math.max(Number(item.updated_at || 0), updatedAt),
      };
      changed = true;
    }
    return changed;
  };

  for (const ev of list) {
    const taskId = String(ev.taskId || ev.task_id || "").trim();
    const contextId = String(ev.contextId || ev.context_id || "").trim();
    const evState = String(ev.state || "").trim();
    if (evState && TERMINAL_PROGRESS_STATES.has(evState)) continue;
    const rawTs = ev.updatedAt ?? ev.updated_at;
    const updatedAt = rawTs !== undefined && rawTs !== null && Number.isFinite(Number(rawTs)) ? Number(rawTs) : Date.now();

    const chkTasks = canApplyToList(state.tasks, taskId, updatedAt);
    const chkActive = canApplyToList(state.active_tasks, taskId, updatedAt);
    if (!chkTasks.allowed || !chkActive.allowed) continue;
    const knownMax = Math.max(chkTasks.maxUpdatedAt, chkActive.maxUpdatedAt);
    if ((chkTasks.found || chkActive.found) && updatedAt < knownMax) continue;

    const nextProgress = { ...ev.progress };
    const hitTasks = patchList(state.tasks, taskId, nextProgress, updatedAt);
    const hitActive = patchList(state.active_tasks, taskId, nextProgress, updatedAt);
    let hitThread = false;
    if (contextId && Array.isArray(state.threads)) {
      for (let i = 0; i < state.threads.length; i++) {
        const th = state.threads[i];
        if (!th || th.context_id !== contextId) continue;
        if (updatedAt > Number(th.updated_at || 0)) {
          state.threads[i] = { ...th, updated_at: updatedAt };
          hitThread = true;
        }
      }
    }
    if (hitTasks || hitActive || hitThread) patched = true;
    updates.push({ taskId, contextId, progress: nextProgress, updatedAt });
  }

  return { handledAll: true, patched, updates };
}

export function computeReconnectDelayMs(
  attempt,
  { baseMs = 1000, maxMs = 30000, jitterRatio = 0.2, random = Math.random } = {}
) {
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const safeBase = Math.max(100, Number(baseMs) || 1000);
  const safeMax = Math.max(safeBase, Number(maxMs) || 30000);
  const exp = Math.min(safeMax, safeBase * 2 ** safeAttempt);
  const ratio = Math.max(0, Math.min(1, Number(jitterRatio) || 0));
  const r = typeof random === "function" ? Number(random()) : 0.5;
  const clampedR = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const jitter = (clampedR * 2 - 1) * (exp * ratio);
  return Math.max(100, Math.min(safeMax, Math.round(exp + jitter)));
}
