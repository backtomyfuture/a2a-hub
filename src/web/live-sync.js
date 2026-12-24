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
