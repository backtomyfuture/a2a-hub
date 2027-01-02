// 首页纯数据投影模型（零 DOM 依赖，供 views/home.js、app.js 与 Node 单测共用）。
// 遵循全站统一判断规则：
// - 一件事按 context_id 聚合（直接复用 thread-view-model.js 的 buildThreadListItem）
// - 同一协作的多项审批/回复保留各自独立操作对象，角标与总览按事项组计数
// - 漏报定时任务独立入待办，绝不凭名称或复用上下文关联到旧成功记录
// - 连接中断、缺少完整性标记或窗口截断时绝不报全局平安

import { isEn, localizeHubSystemText, tr } from "./i18n.js";
import {
  buildThreadListItem,
  evaluateReceiptQualityVM,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
} from "./thread-view-model.js";
import { isScriptAgent } from "./utils.js";

export const HOME_IN_PROGRESS_LIMIT = 3;
export const HOME_RECENT_DONE_LIMIT = 5;

export const DEFAULT_TEST_PROMPT = "你好，这是一条连接测试。请用一句话回复你当前已连通。";

export function defaultTestPrompt() {
  return tr(DEFAULT_TEST_PROMPT, "Hello, this is a connection test. Reply in one sentence to confirm you are connected.");
}

const CJK_RE = /[\u3400-\u9fff]/;

function parseValidProgressPct(progress) {
  const raw = progress?.pct ?? progress?.percent;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 && raw <= 100 ? Math.round(raw) : null;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null;
  }
  return null;
}

// 首页执行进展文案：只采用含中文的步骤摘要（天然排除裸英文状态与工具占位词），其次有效进度百分比（含 0%），
// 再回退到友好状态；绝不把 stage 与 detail 原样拼接（详情页保留完整排查信息）。
export function formatHomeProgressText(progress) {
  if (!progress || typeof progress !== "object") return "";
  const en = isEn();
  const candidates = [progress.summary, progress.message, progress.stage, progress.detail];
  let summary = "";
  for (const raw of candidates) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    if (en) {
      // 英文模式下跳过裸占位词（如 running/working/step），保留自然描述
      if (/^(?:running|working|queued|submitted|pending|ok|done|step)$/i.test(s)) continue;
      summary = s;
      break;
    }
    if (CJK_RE.test(s)) {
      summary = s;
      break;
    }
  }
  const pct = parseValidProgressPct(progress);
  if (summary) {
    return pct !== null ? (en ? `${summary} (${pct}%)` : `${summary}（${pct}%）`) : summary;
  }
  if (pct !== null) {
    return en ? `Progress ${pct}%` : `进度 ${pct}%`;
  }
  return "";
}

function isActiveState(state) {
  return state === "working" || state === "submitted" || state === "input-required" || state === "auth-required";
}

function isFailedState(state) {
  return state === "failed" || state === "rejected";
}

function isAbnormalSchedule(sch) {
  return Boolean(sch && (sch.health === "missed" || sch.health === "failing" || sch.health === "attention"));
}

function isDeliveryFailedSchedule(sch) {
  if (!sch || sch.driver === "edge") return false;
  const run = sch.last_run;
  if (!run || run.state !== "completed") return false;
  const deliveryStatus = String(run.notify_audit?.delivery?.status || "").trim().toLowerCase();
  return deliveryStatus === "failed" || deliveryStatus === "partial";
}

function isEventScheduleObj(sch) {
  if (!sch) return false;
  if (sch.trigger_type === "event") return true;
  return Boolean(sch.task_template?.trigger && typeof sch.task_template.trigger === "object");
}

function getBlockingConstraints(agent) {
  const list = Array.isArray(agent?.constraints) ? agent.constraints : [];
  return list.filter((c) => c && c.severity === "blocking" && c.message);
}

function getAgentBlockingReason(agent, devMap, { hasValidLease = false } = {}) {
  if (!agent) return "";
  const en = isEn();
  if (agent.enabled === false) return en ? "Target agent is paused" : "目标助手已暂停";
  const dev = agent.device_id ? devMap.get(agent.device_id) : null;
  if (dev && dev.enabled === false) {
    return en ? `Host device "${dev.name || dev.id}" is paused` : `所属电脑「${dev.name || dev.id}」已暂停`;
  }
  const cmdErr = String(agent.command_error || agent.metadata?.command_error || "").trim();
  if (cmdErr) return en ? `Local launch config error: ${cmdErr}` : `本地启动配置异常：${cmdErr}`;
  const blocking = getBlockingConstraints(agent);
  if (blocking.length > 0) return en ? `Blocked: ${blocking[0].message}` : `受限无法接单：${blocking[0].message}`;
  // 执行中任务租约仍有效时，仅超过轮询窗口不算阻塞，避免误报需要机主处理。
  if (hasValidLease) return "";
  const online = Boolean(agent.online);
  const reachable = agent.reachable !== undefined ? Boolean(agent.reachable) : online;
  if (!online && !reachable) {
    if (dev && !dev.last_seen_at) {
      return en ? `Host device "${dev.name || dev.id}" has not connected yet` : `所属电脑「${dev.name || dev.id}」尚未连通`;
    }
    if (dev && !dev.online) {
      return en ? `Host device "${dev.name || dev.id}" is currently offline` : `所属电脑「${dev.name || dev.id}」当前离线`;
    }
    return en ? "Target agent is offline with no wake channel" : "目标助手当前离线且无可用唤醒路径";
  }
  return "";
}

function isDispatchableConnectedAgent(agent, devMap) {
  if (!agent || agent.kind === "controller") return false;
  if (agent.enabled === false) return false;
  const dev = agent.device_id ? devMap.get(agent.device_id) : null;
  if (dev && dev.enabled === false) return false;
  if (String(agent.command_error || agent.metadata?.command_error || "").trim()) return false;
  if (getBlockingConstraints(agent).length > 0) return false;
  const online = Boolean(agent.online);
  const reachable = agent.reachable !== undefined ? Boolean(agent.reachable) : online;
  if (!online && !reachable) return false;
  return true;
}

function isExplicitDefaultAgent(agent) {
  return Boolean(agent?.is_default === true || agent?.metadata?.is_default === true);
}

function mergeById(primary = [], extras = [], getKey = (x) => x?.id) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(extras) ? extras : [])]) {
    if (!item) continue;
    const key = String(getKey(item) || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function formatClockHHMM(ts, timezone = "") {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return "";
  try {
    const opts = { hour: "2-digit", minute: "2-digit", hour12: false };
    if (timezone) opts.timeZone = timezone;
    return new Intl.DateTimeFormat("zh-CN", opts).format(new Date(num));
  } catch {
    const d = new Date(num);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
}

function calendarDayKey(ts, timezone = "") {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return "";
  try {
    const opts = { year: "numeric", month: "2-digit", day: "2-digit" };
    if (timezone) opts.timeZone = timezone;
    return new Intl.DateTimeFormat("en-CA", opts).format(new Date(num));
  } catch {
    const d = new Date(num);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
}

export function formatNextRunLabel(ts, now = Date.now(), timezone = "") {
  const target = Number(ts);
  if (!Number.isFinite(target) || target <= 0) return "";
  const en = isEn();
  const timeText = formatClockHHMM(target, timezone);
  const todayKey = calendarDayKey(now, timezone);
  const tomorrowKey = calendarDayKey(now + 86_400_000, timezone);
  const targetKey = calendarDayKey(target, timezone);
  if (target <= now) return en ? "soon" : "即将运行";
  if (targetKey === todayKey) return en ? `Today ${timeText}` : `今天 ${timeText}`;
  if (targetKey === tomorrowKey) return en ? `Tomorrow ${timeText}` : `明天 ${timeText}`;
  try {
    const opts = { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false };
    if (timezone) opts.timeZone = timezone;
    return new Intl.DateTimeFormat(en ? "en-US" : "zh-CN", opts).format(new Date(target));
  } catch {
    const d = new Date(target);
    return `${d.getMonth() + 1}/${d.getDate()} ${timeText}`;
  }
}

function extractRequestIdFromTask(task, kind) {
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.kind === kind && msgs[i]?.data?.request_id) {
      return String(msgs[i].data.request_id);
    }
  }
  return "";
}

export function getTaskActionRequestId(task) {
  if (!task) return "";
  if (task.state === "auth-required") return extractRequestIdFromTask(task, "auth_request");
  if (task.state === "input-required") return extractRequestIdFromTask(task, "question");
  return "";
}

function isLegacyCompletedHistoryTask(task) {
  if (!task || task.state !== "completed") return false;
  if (task.receipt_quality === "empty") return false;
  // 若 mock/旧服务完全没带 receipt 字段，不误判为空回执以免把老用户挡回引导。
  if (task.receipt === undefined) return true;
  if (task.receipt === null) return false;
  if (typeof task.receipt === "object" && Object.keys(task.receipt).length === 0) return false;
  return evaluateReceiptQualityVM(task) !== "empty";
}

function isTrackedTestCompleted(task, { threads, totalTasksKnown, hasEffectiveCompletion }) {
  if (isLegacyCompletedHistoryTask(task)) return true;
  if (task?.state !== "completed" || task.receipt_quality === "empty" || !hasEffectiveCompletion) return false;
  // 摘要列表不含结构化 data；仅在服务端统计能精确归因到本测试时信任有效交付标志。
  if (totalTasksKnown === 1) return true;
  const thread = threads.find((item) => item?.context_id && item.context_id === task.context_id);
  return Boolean(
    thread &&
    Number(thread.states?.completed) === 1 &&
    thread.empty_receipt_count !== undefined &&
    thread.empty_receipt_count !== null &&
    Number(thread.empty_receipt_count) === 0
  );
}

// 仅凭真实运行/打卡记录判定自动化老用户，不把仅新建但从未运行过的空排期当成已使用。
function hasScheduleRunHistory(schedules) {
  if (!Array.isArray(schedules) || schedules.length === 0) return false;
  return schedules.some((sch) => {
    if (!sch || typeof sch !== "object") return false;
    if (Number(sch.last_run_at || 0) > 0 || Number(sch.last_tick_at || 0) > 0) return true;
    if (sch.last_run && typeof sch.last_run === "object") return true;
    if (Array.isArray(sch.recent_runs) && sch.recent_runs.length > 0) return true;
    if (sch.last_outcome && String(sch.last_outcome).trim() !== "") return true;
    return false;
  });
}

function buildOnboardingSuggestions({ eligibleAiAgents = [], onlineLeaderCount = 0 } = {}) {
  if (!eligibleAiAgents.length) return [];
  if (eligibleAiAgents.length === 1) {
    const solo = eligibleAiAgents[0];
    return [
      {
        id: "single-research",
        label: tr("先调研再总结", "Research then summarize"),
        prompt: tr(
          "请帮我调研 [主题]，列出关键事实与来源，最后给出简洁总结。",
          "Research [topic], list key facts and sources, and finish with a concise summary."
        ),
        target: "dispatch",
        preselect: [solo.id],
      },
      {
        id: "single-review",
        label: tr("写完后再自查一遍", "Draft and self-review"),
        prompt: tr(
          "请先起草 [内容]，完成后对照目标检查遗漏并给出修订版。",
          "Draft [content], check it against the goal for gaps, and provide a revised version."
        ),
        target: "dispatch",
        preselect: [solo.id],
      },
      {
        id: "daily-digest",
        label: tr("每天整理重要消息", "Daily digest of key updates"),
        prompt: tr(
          "每天早上 9 点帮我整理过去 24 小时的重要消息与待办事项。",
          "Every morning at 9:00, summarize important updates and action items from the past 24 hours."
        ),
        target: "schedule",
        preselect: [solo.id],
      },
    ];
  }
  if (onlineLeaderCount > 0) {
    return [
      {
        id: "multi-research",
        label: tr("分别调研后汇总", "Research in parallel, then synthesize"),
        prompt: tr(
          "请分别让两位助手调研 [主题]，再汇总成一份对比结论。",
          "Have two agents independently research [topic], then synthesize a side-by-side conclusion."
        ),
        target: "dispatch",
        preselect: [],
      },
      {
        id: "multi-review",
        label: tr("写完后请另一位助手校对", "Draft, then have another agent review"),
        prompt: tr(
          "先请一位助手写好 [内容] 初稿，等我确认后再交给另一位助手校对润色。",
          "Ask one agent to draft [content], pause for my confirmation, then pass it to another agent to review and polish."
        ),
        target: "dispatch_custom",
        preselect: [],
      },
      {
        id: "daily-digest",
        label: tr("每天整理重要消息", "Daily digest of key updates"),
        prompt: tr(
          "每天早上 9 点帮我整理昨天的关键消息与待办，只在我需要关注时提醒。",
          "Every morning at 9:00, organize yesterday's key updates and to-dos, and alert me only when attention is needed."
        ),
        target: "schedule",
        preselect: [],
      },
    ];
  }
  return [
    {
      id: "direct-research",
      label: tr("分别调研后汇总", "Research in parallel, then synthesize"),
      prompt: tr(
        "把 [主题] 同时发给两位助手分别调研，再选一位助手帮你汇总。",
        "Send [topic] to two agents in parallel, then choose one synthesizer to combine their findings."
      ),
      target: "dispatch",
      preselect: [],
    },
    {
      id: "direct-review",
      label: tr("写完后请另一位助手校对", "Draft, then have another agent review"),
      prompt: tr(
        "先让助手甲起草 [内容]，勾选完成后等我确认，再交给助手乙校对。",
        "Have Agent A draft [content] with confirmation enabled, then pass it to Agent B to review."
      ),
      target: "dispatch_custom",
      preselect: [],
    },
    {
      id: "daily-digest",
      label: tr("每天整理重要消息", "Daily digest of key updates"),
      prompt: tr(
        "每天早上 9 点帮我整理关键消息与待办，只在出错或需要时提醒。",
        "Every morning at 9:00, organize key updates and to-dos, notifying me only on errors or required actions."
      ),
      target: "schedule",
      preselect: [],
    },
  ];
}

export const ONBOARDING_QUEUED_TIMEOUT_MS = 45_000;
export const ONBOARDING_WORKING_TIMEOUT_MS = 120_000;

const CLASSIFIED_ENV_ERROR_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
  "provider_error",
]);

function formatOnboardingAttemptError(task, agentMap) {
  if (!task || typeof task !== "object") return "";
  const ag = task.to_agent_id && agentMap instanceof Map ? agentMap.get(task.to_agent_id) || null : null;
  const failure = resolveTaskFailureInfo(task, { agent: ag });
  if (failure) {
    const errClass = String(failure.error_class || "").trim().toLowerCase();
    if (CLASSIFIED_ENV_ERROR_CLASSES.has(errClass) || failure.known) {
      return String(failure.summary || "").trim();
    }
    const diagnostic = String(failure.rawEvidence || failure.error_text || "")
      .replace(/\s+/g, " ")
      .trim();
    if (diagnostic) {
      return diagnostic.length > 240 ? `${diagnostic.slice(0, 239).trimEnd()}…` : diagnostic;
    }
    return String(failure.summary || "").trim();
  }
  const raw = String(task.error_message || task.receipt?.error || "").trim();
  if (!raw) return "";
  const safe = redactSensitiveDisplayText(localizeHubSystemText(raw)).replace(/\s+/g, " ").trim();
  return safe.length > 240 ? `${safe.slice(0, 239).trimEnd()}…` : safe;
}

function buildOnboardingModel({
  state,
  agents,
  devices,
  devMap,
  agentMap,
  tasks,
  rawActiveTasks = [],
  rawFailed = [],
  threads,
  schedules,
  completeness,
  onboardingSkipped,
  onboardingTestTaskId = "",
  now = Date.now(),
}) {
  if (onboardingSkipped) {
    return {
      show: false,
      phase: "done",
      reason: "skipped",
      hasConnectedPeer: false,
      controllerOnly: false,
      eligibleAiAgents: [],
      eligibleScriptAgents: [],
      hasLeader: false,
      onlineLeaderCount: 0,
      defaultTargetId: "",
      scriptOnly: false,
      waitingTaskId: "",
      waitingContextId: "",
      waitingTaskState: "",
      waitingTaskAgeMs: 0,
      waitingTimedOut: false,
      waitingAgentId: "",
      waitingAgentOnline: false,
      hadEmptyLastAttempt: false,
      lastAttemptOutcome: "",
      lastAttemptError: "",
      canSkip: false,
      suggestions: [],
    };
  }

  // 已有正常使用历史的用户不重走引导；旧服务无完整性字段时保守识别已有记录。
  const hasScheduleUsage = hasScheduleRunHistory(schedules);
  const hasWorkflowHistory = completeness
    ? Boolean(completeness.has_workflow_history)
    : Array.isArray(state?.workflow_runs) && state.workflow_runs.length > 0;
  const hasEffectiveCompletion = completeness
    ? Boolean(completeness.has_effective_completion)
    : tasks.some(isLegacyCompletedHistoryTask) || threads.some((th) => Number(th?.states?.completed || 0) > 0);
  const totalTasksKnown = completeness && completeness.tasks_total !== undefined && completeness.tasks_total !== null
    ? Number(completeness.tasks_total)
    : tasks.length;
  const totalThreadsKnown = completeness && completeness.threads_total !== undefined && completeness.threads_total !== null
    ? Number(completeness.threads_total)
    : threads.length;
  const hasExistingUsage = completeness
    ? Boolean(
        completeness.has_existing_usage ||
        completeness.has_effective_completion ||
        completeness.has_workflow_history ||
        hasScheduleUsage
      )
    : Boolean(
        hasWorkflowHistory ||
        hasEffectiveCompletion ||
        tasks.length >= 2 ||
        hasScheduleUsage
      );

  const peers = agents.filter((a) => a && a.kind !== "controller");
  const hasAnyPeer = peers.length > 0 || devices.length > 0;
  const hasController =
    agents.some((a) => a && a.kind === "controller") ||
    (Array.isArray(state?.controllers) && state.controllers.length > 0) ||
    (Array.isArray(state?.controller_sessions) && state.controller_sessions.length > 0);
  const controllerOnly = !hasAnyPeer && hasController;
  const dispatchable = peers.filter((a) => isDispatchableConnectedAgent(a, devMap));
  const eligibleAiAgents = dispatchable.filter((a) => !isScriptAgent(a));
  const eligibleScriptAgents = dispatchable.filter((a) => isScriptAgent(a));
  const allLeaders = peers.filter((a) => a.role === "leader");
  const onlineLeaders = eligibleAiAgents.filter((a) => a.role === "leader");

  // 仅当存在唯一明确默认负责人，或全场只有 1 位可用 AI 助手时才预选；多总管未指定默认时交由用户选择。
  const explicitDefaults = eligibleAiAgents.filter(isExplicitDefaultAgent);
  const defaultTargetId =
    explicitDefaults.length === 1
      ? explicitDefaults[0].id
      : eligibleAiAgents.length === 1
        ? eligibleAiAgents[0].id
        : "";

  const normalizedTestTaskId = String(onboardingTestTaskId || "").trim();
  const knownTaskPool = mergeById(mergeById(tasks, rawActiveTasks, (t) => t?.id), rawFailed, (t) => t?.id);
  const trackedTestTask = normalizedTestTaskId
    ? knownTaskPool.find((t) => t && t.id === normalizedTestTaskId) || null
    : null;

  const activeFirstTask = trackedTestTask && isActiveState(trackedTestTask.state) ? trackedTestTask : null;
  const testCompleted = isTrackedTestCompleted(trackedTestTask, { threads, totalTasksKnown, hasEffectiveCompletion });
  if (hasExistingUsage) {
    // 测试刚成功后，在原引导区提供自然语言建议（只复制或预填，不自动派单或创建自动化）；
    // 复用既有 ah_onboarding_skipped，不新增持久化设置或常驻首页卡片。
    // 若首次测试曾超时取消或失败重试后再成功，允许至多 2 条线程中恰有 1 条已完成线程。
    const completedThreadCount = threads.filter((th) => Number(th?.states?.completed || 0) > 0).length;
    const isSingleCompletedThreadAfterRetry =
      totalThreadsKnown <= 2 &&
      threads.length === totalThreadsKnown &&
      completedThreadCount === 1;
    const showPostTestSuggestions =
      !activeFirstTask &&
      testCompleted &&
      hasEffectiveCompletion &&
      !hasWorkflowHistory &&
      !hasScheduleUsage &&
      eligibleAiAgents.length >= 1 &&
      totalTasksKnown >= 1 &&
      totalTasksKnown <= 2 &&
      (totalThreadsKnown <= 1 || isSingleCompletedThreadAfterRetry);
    if (showPostTestSuggestions) {
      return {
        show: true,
        phase: "suggestions",
        reason: "post_first_test",
        hasConnectedPeer: true,
        controllerOnly: false,
        eligibleAiAgents,
        eligibleScriptAgents,
        hasLeader: allLeaders.length > 0,
        onlineLeaderCount: onlineLeaders.length,
        defaultTargetId,
        scriptOnly: false,
        waitingTaskId: "",
        waitingContextId: "",
        waitingTaskState: "",
        waitingTaskAgeMs: 0,
        waitingTimedOut: false,
        waitingAgentId: "",
        waitingAgentOnline: false,
        hadEmptyLastAttempt: false,
        lastAttemptOutcome: "",
        lastAttemptError: "",
        canSkip: true,
        suggestions: buildOnboardingSuggestions({
          eligibleAiAgents,
          onlineLeaderCount: onlineLeaders.length,
        }),
      };
    }
    return {
      show: false,
      phase: "done",
      reason: "existing_usage",
      hasConnectedPeer: true,
      controllerOnly: false,
      eligibleAiAgents: [],
      eligibleScriptAgents: [],
      hasLeader: false,
      onlineLeaderCount: 0,
      defaultTargetId: "",
      scriptOnly: false,
      waitingTaskId: "",
      waitingContextId: "",
      waitingTaskState: "",
      waitingTaskAgeMs: 0,
      waitingTimedOut: false,
      waitingAgentId: "",
      waitingAgentOnline: false,
      hadEmptyLastAttempt: false,
      lastAttemptOutcome: "",
      lastAttemptError: "",
      canSkip: false,
      suggestions: [],
    };
  }
  // 首单失败/取消提示只认本次测试任务 ID（onboardingTestTaskId），绝不把无关普通任务失败混入首单提示。
  const hadEmptyLastAttempt =
    !activeFirstTask &&
    Boolean(trackedTestTask && trackedTestTask.state === "completed" && !testCompleted);
  const lastAttemptOutcome = hadEmptyLastAttempt
    ? "empty"
    : trackedTestTask && (trackedTestTask.state === "failed" || trackedTestTask.state === "rejected")
      ? "failed"
      : trackedTestTask && trackedTestTask.state === "canceled"
        ? "canceled"
        : "";
  const lastAttemptError =
    lastAttemptOutcome === "failed"
      ? formatOnboardingAttemptError(trackedTestTask, agentMap)
      : "";

  if (activeFirstTask) {
    const waitingTaskState = String(activeFirstTask.state || "submitted");
    const taskRefTs =
      waitingTaskState === "working"
        ? Number(activeFirstTask.claimed_at || activeFirstTask.created_at || activeFirstTask.updated_at || now)
        : Number(Math.max(Number(activeFirstTask.created_at || 0), Number(activeFirstTask.updated_at || 0)) || now);
    const waitingTaskAgeMs = Math.max(0, Number(now) - taskRefTs);
    const waitingTimedOut =
      (waitingTaskState === "submitted" && waitingTaskAgeMs >= ONBOARDING_QUEUED_TIMEOUT_MS) ||
      (waitingTaskState === "working" && waitingTaskAgeMs >= ONBOARDING_WORKING_TIMEOUT_MS);
    const waitingAg = peers.find((a) => a.id === activeFirstTask.to_agent_id) || null;
    return {
      show: true,
      phase: "waiting_result",
      reason: waitingTaskState === "submitted" ? "awaiting_claim" : "awaiting_first_receipt",
      hasConnectedPeer: dispatchable.length > 0,
      controllerOnly: false,
      eligibleAiAgents,
      eligibleScriptAgents,
      hasLeader: allLeaders.length > 0,
      onlineLeaderCount: onlineLeaders.length,
      defaultTargetId,
      scriptOnly: eligibleAiAgents.length === 0 && eligibleScriptAgents.length > 0,
      waitingTaskId: activeFirstTask.id,
      waitingContextId: activeFirstTask.context_id || "",
      waitingTaskState,
      waitingTaskAgeMs,
      waitingTimedOut,
      waitingAgentId: activeFirstTask.to_agent_id || "",
      waitingAgentOnline: Boolean(waitingAg?.online || waitingAg?.reachable),
      hadEmptyLastAttempt: false,
      lastAttemptOutcome: "",
      lastAttemptError: "",
      canSkip: true,
    };
  }

  if (!hasAnyPeer) {
    return {
      show: true,
      phase: "connect_first",
      reason: controllerOnly ? "controller_only" : "no_peer",
      hasConnectedPeer: false,
      controllerOnly,
      eligibleAiAgents: [],
      eligibleScriptAgents: [],
      hasLeader: false,
      onlineLeaderCount: 0,
      defaultTargetId: "",
      scriptOnly: false,
      waitingTaskId: "",
      waitingContextId: "",
      waitingTaskState: "",
      waitingTaskAgeMs: 0,
      waitingTimedOut: false,
      waitingAgentId: "",
      waitingAgentOnline: false,
      hadEmptyLastAttempt: false,
      lastAttemptOutcome: "",
      lastAttemptError: "",
      canSkip: true,
    };
  }

  if (dispatchable.length === 0) {
    const enabledPeers = peers.filter((a) => {
      if (a.enabled === false) return false;
      const dev = a.device_id ? devMap.get(a.device_id) : null;
      return !dev || dev.enabled !== false;
    });
    const onlineZeroToolDevices = devices.filter(
      (d) =>
        d &&
        d.enabled !== false &&
        (d.online || d.connected) &&
        !peers.some((a) => a.device_id === d.id && !a.grant_unavailable && !a.metadata?.grant_unavailable)
    );
    let reason = "not_connected";
    if (onlineZeroToolDevices.length > 0 && enabledPeers.length === 0) {
      reason = "zero_tools";
    } else if (peers.length > 0 && enabledPeers.length === 0) {
      reason = "all_paused";
    } else if (
      enabledPeers.length > 0 &&
      enabledPeers.every(
        (a) => Boolean(String(a.command_error || a.metadata?.command_error || "").trim()) || getBlockingConstraints(a).length > 0
      )
    ) {
      reason = "config_blocked";
    } else if (onlineZeroToolDevices.length > 0) {
      reason = "zero_tools";
    }
    return {
      show: true,
      phase: "finish_connect",
      zeroToolDevices: onlineZeroToolDevices,
      reason,
      hasConnectedPeer: false,
      controllerOnly: false,
      eligibleAiAgents: [],
      eligibleScriptAgents: [],
      hasLeader: allLeaders.length > 0,
      onlineLeaderCount: 0,
      defaultTargetId: "",
      scriptOnly: false,
      waitingTaskId: "",
      waitingContextId: "",
      waitingTaskState: "",
      waitingTaskAgeMs: 0,
      waitingTimedOut: false,
      waitingAgentId: "",
      waitingAgentOnline: false,
      hadEmptyLastAttempt,
      lastAttemptOutcome,
      lastAttemptError,
      canSkip: true,
    };
  }

  return {
    show: true,
    phase: "send_test",
    reason: hadEmptyLastAttempt ? "previous_receipt_empty" : lastAttemptOutcome === "failed" ? "previous_failed" : "ready",
    hasConnectedPeer: true,
    controllerOnly: false,
    eligibleAiAgents,
    eligibleScriptAgents,
    hasLeader: allLeaders.length > 0,
    onlineLeaderCount: onlineLeaders.length,
    defaultTargetId,
    scriptOnly: eligibleAiAgents.length === 0 && eligibleScriptAgents.length > 0,
    waitingTaskId: "",
    waitingContextId: "",
    waitingTaskState: "",
    waitingTaskAgeMs: 0,
    waitingTimedOut: false,
    waitingAgentId: "",
    waitingAgentOnline: false,
    hadEmptyLastAttempt,
    lastAttemptOutcome,
    lastAttemptError,
    canSkip: true,
  };
}

function formatGroupMetaLabel(counts) {
  const en = isEn();
  const parts = [];
  if (en) {
    if (counts.auth > 0) parts.push(`${counts.auth} ${counts.auth === 1 ? "approval" : "approvals"}`);
    if (counts.input > 0) parts.push(`${counts.input} ${counts.input === 1 ? "reply" : "replies"}`);
    if (counts.confirm > 0) parts.push(`${counts.confirm} ${counts.confirm === 1 ? "confirmation" : "confirmations"}`);
    if (counts.pausedError > 0) parts.push("workflow blocked");
    if (counts.failed > 0 && counts.pausedError === 0) parts.push(`${counts.failed} ${counts.failed === 1 ? "failure" : "failures"}`);
    else if (counts.failed > 0) parts.push(`${counts.failed} more ${counts.failed === 1 ? "error" : "errors"}`);
    if (counts.blocking > 0) parts.push(`${counts.blocking} blocked`);
    return parts.join(", ") || "Action needed";
  }
  if (counts.auth > 0) parts.push(`${counts.auth} 项审批`);
  if (counts.input > 0) parts.push(`${counts.input} 项回复`);
  if (counts.confirm > 0) parts.push(`${counts.confirm} 项待确认`);
  if (counts.pausedError > 0) parts.push(`流程受阻`);
  if (counts.failed > 0 && counts.pausedError === 0) parts.push(`${counts.failed} 项失败异常`);
  else if (counts.failed > 0) parts.push(`另有 ${counts.failed} 项异常`);
  if (counts.blocking > 0) parts.push(`${counts.blocking} 项执行受阻`);
  return parts.join("、") || "待处理";
}

function buildAutomationLine(schedules, { now = Date.now(), hubTimezone = "" } = {}) {
  const en = isEn();
  const list = Array.isArray(schedules) ? schedules : [];
  if (!list.length) {
    return {
      hidden: true,
      tone: "idle",
      text: "",
      detailText: "",
      hasAbnormal: false,
      hasDeliveryIssue: false,
      abnormalCount: 0,
      actionTab: "schedules",
      actionFilter: "all",
      targetScheduleKey: "",
    };
  }

  const abnormal = list.filter(isAbnormalSchedule);
  const deliveryIssues = list.filter(isDeliveryFailedSchedule);
  const enabledList = list.filter((s) => s.enabled !== false);

  if (abnormal.length > 0) {
    const single = abnormal.length === 1 ? abnormal[0] : null;
    const deliveryNote = deliveryIssues.length > 0
      ? en
        ? `; ${deliveryIssues.length} alert${deliveryIssues.length === 1 ? "" : "s"} undelivered`
        : `；另有 ${deliveryIssues.length} 项通知未送达`
      : "";
    return {
      hidden: false,
      tone: "warn",
      text: en
        ? `Automations: ${abnormal.length} need${abnormal.length === 1 ? "s" : ""} review${deliveryNote}`
        : `自动化：有 ${abnormal.length} 项需要查看${deliveryNote}`,
      detailText: single ? single.name : "",
      hasAbnormal: true,
      hasDeliveryIssue: deliveryIssues.length > 0,
      abnormalCount: abnormal.length,
      actionTab: "schedules",
      actionFilter: "attention",
      targetScheduleKey: single ? `${single.agent_id}:::${single.id}` : "",
    };
  }

  if (deliveryIssues.length > 0) {
    const single = deliveryIssues.length === 1 ? deliveryIssues[0] : null;
    return {
      hidden: false,
      tone: "warn",
      text: en
        ? `Automations: ${deliveryIssues.length} finished, but notification delivery failed`
        : `自动化：有 ${deliveryIssues.length} 项已完成，通知未送达`,
      detailText: single ? single.name : "",
      hasAbnormal: false,
      hasDeliveryIssue: true,
      abnormalCount: 0,
      actionTab: "schedules",
      actionFilter: "attention",
      targetScheduleKey: single ? `${single.agent_id}:::${single.id}` : "",
    };
  }

  if (enabledList.length === 0) {
    return {
      hidden: false,
      tone: "idle",
      text: en
        ? `Automations: ${list.length} total, all paused or muted`
        : `自动化：共 ${list.length} 项，均已暂停或关闭提醒`,
      detailText: "",
      hasAbnormal: false,
      hasDeliveryIssue: false,
      abnormalCount: 0,
      actionTab: "schedules",
      actionFilter: "all",
      targetScheduleKey: "",
    };
  }

  // 仅把中台 cron 项的 next_expected_at 写成确定的「下次运行在…」；助手自管项绝不写成确定启动时间。
  const hubCronUpcoming = enabledList
    .filter((s) => s.driver === "hub" && !isEventScheduleObj(s) && Number(s.next_expected_at || 0) > 0)
    .sort((a, b) => Number(a.next_expected_at) - Number(b.next_expected_at));

  if (hubCronUpcoming.length > 0) {
    const nextSch = hubCronUpcoming[0];
    const nextLabel = formatNextRunLabel(nextSch.next_expected_at, now, nextSch.timezone || hubTimezone);
    return {
      hidden: false,
      tone: "ok",
      text: en ? `Automations healthy · Next run ${nextLabel}` : `自动化运行正常 · 下次运行在${nextLabel}`,
      detailText: "",
      hasAbnormal: false,
      hasDeliveryIssue: false,
      abnormalCount: 0,
      actionTab: "schedules",
      actionFilter: "all",
      targetScheduleKey: "",
    };
  }

  const eventEnabled = enabledList.filter(isEventScheduleObj);
  if (eventEnabled.length === enabledList.length) {
    const pendingSum = eventEnabled.reduce((sum, s) => sum + Math.max(0, Number(s.pending_hooks_count || 0)), 0);
    return {
      hidden: false,
      tone: "ok",
      text: pendingSum > 0
        ? en
          ? `Automations: ${pendingSum} queued event trigger${pendingSum === 1 ? "" : "s"}`
          : `自动化：事件触发等待处理 ${pendingSum} 条`
        : en
          ? `Automations: ${enabledList.length} event trigger${enabledList.length === 1 ? "" : "s"} listening`
          : `自动化：${enabledList.length} 项事件触发等待中`,
      detailText: "",
      hasAbnormal: false,
      hasDeliveryIssue: false,
      abnormalCount: 0,
      actionTab: "schedules",
      actionFilter: "all",
      targetScheduleKey: "",
    };
  }

  const edgeOnly = enabledList.every((s) => s.driver === "edge");
  return {
    hidden: false,
    tone: "ok",
    text: edgeOnly
      ? en
        ? `Automations: ${enabledList.length} agent-managed schedule${enabledList.length === 1 ? "" : "s"} healthy`
        : `自动化：${enabledList.length} 项由助手自管，目前正常`
      : en
        ? `Automations healthy (${enabledList.length} active)`
        : `自动化运行正常（共 ${enabledList.length} 项启用）`,
    detailText: "",
    hasAbnormal: false,
    hasDeliveryIssue: false,
    abnormalCount: 0,
    actionTab: "schedules",
    actionFilter: "all",
    targetScheduleKey: "",
  };
}

export function buildHomeViewModel(
  state,
  {
    now = Date.now(),
    pollConnected = true,
    hasSyncedOnce = true,
    lastSyncedAt = 0,
    onboardingSkipped = false,
    onboardingTestTaskId = "",
    extraPendingActions = [],
    extraPendingConfirms = [],
    extraFailedTasks = [],
    agentMap: inputAgentMap = null,
    controllerMap: inputControllerMap = null,
  } = {}
) {
  const s = state || {};
  const agents = Array.isArray(s.agents) ? s.agents : [];
  const devices = Array.isArray(s.devices) ? s.devices : [];
  const tasks = Array.isArray(s.tasks) ? s.tasks : [];
  const threads = Array.isArray(s.threads) ? s.threads : [];
  const schedules = Array.isArray(s.schedules) ? s.schedules : [];
  const completeness = s.state_completeness && typeof s.state_completeness === "object" ? s.state_completeness : null;
  const hasCompleteness = Boolean(completeness);

  const devMap = new Map(devices.map((d) => [d.id, d]));
  const agentMap = inputAgentMap instanceof Map ? inputAgentMap : new Map(agents.map((a) => [a.id, a]));
  const controllerMap =
    inputControllerMap instanceof Map
      ? inputControllerMap
      : new Map((Array.isArray(s.controllers) ? s.controllers : []).filter((c) => c?.id).map((c) => [c.id, c]));

  const threadByCtx = new Map(threads.map((th) => [th.context_id, th]));

  // 旧服务缺少字段时兼容回退至 tasks 窗口，但绝不因此断言全局正常。
  const rawActions = Array.isArray(s.pending_actions)
    ? mergeById(s.pending_actions, extraPendingActions, (t) => t?.id)
    : tasks.filter((t) => t.state === "auth-required" || t.state === "input-required");
  const rawConfirms = mergeById(Array.isArray(s.pending_confirms) ? s.pending_confirms : [], extraPendingConfirms, (r) => r?.id);

  // 未解决失败任务：新版优先取独立全库查询 attention_failed_tasks（已按负责人链吸收和 paused_error 去重）。
  const baseFailed = Array.isArray(s.attention_failed_tasks)
    ? s.attention_failed_tasks
    : tasks.filter((t) => {
        if (!isFailedState(t.state) || t.resolved_at) return false;
        const th = threadByCtx.get(t.context_id);
        if (
          th &&
          t.source === "coordinator_subtask" &&
          th.coordinator &&
          ["running", "waiting_subtasks", "completed"].includes(th.coordinator.status)
        ) {
          return false;
        }
        return true;
      });
  const rawFailed = mergeById(baseFailed, extraFailedTasks, (t) => t?.id);

  const rawActiveTasks = Array.isArray(s.active_tasks)
    ? s.active_tasks
    : tasks.filter((t) => t.state === "working" || t.state === "submitted");

  // 建立 context_id -> 待办组映射
  const groupMap = new Map();
  const ensureContextGroup = (ctxId, fallbackTitle = "", updatedAt = 0, createdAt = 0) => {
    const cid = String(ctxId || "").trim();
    let g = groupMap.get(cid);
    if (!g) {
      const th = threadByCtx.get(cid);
      g = {
        key: `ctx:${cid}`,
        kind: "context",
        contextId: cid,
        title: localizeHubSystemText(String(th?.title || fallbackTitle || cid)),
        thread: th || null,
        updatedAt: Number(updatedAt || th?.updated_at || 0),
        oldestAt: Number(createdAt || updatedAt || 0) || now,
        authTasks: [],
        inputTasks: [],
        confirmRuns: [],
        pausedErrorRuns: [],
        failedTasks: [],
        blockingTasks: [],
        schedule: null,
        linkedSchedules: [],
        activeSubtaskCount: 0,
      };
      groupMap.set(cid, g);
    } else {
      const u = Number(updatedAt || 0);
      if (u > g.updatedAt) g.updatedAt = u;
      const c = Number(createdAt || updatedAt || 0);
      if (c > 0 && c < g.oldestAt) g.oldestAt = c;
    }
    return g;
  };

  // 用于把有明确同一运行记录的异常定时任务并入对应组，绝不按名称或复用上下文误合并。
  const taskIdToCtx = new Map();
  const runIdToCtx = new Map();

  for (const t of rawActions) {
    const g = ensureContextGroup(t.context_id, t.title, t.updated_at, t.created_at);
    if (t.state === "auth-required") {
      if (!g.authTasks.some((x) => x.id === t.id)) g.authTasks.push(t);
    } else if (t.state === "input-required") {
      if (!g.inputTasks.some((x) => x.id === t.id)) g.inputTasks.push(t);
    }
    taskIdToCtx.set(t.id, t.context_id);
    if (t.run_id) runIdToCtx.set(t.run_id, t.context_id);
  }

  const pausedErrorRunIds = new Set();
  for (const r of rawConfirms) {
    const fallbackTitle =
      r.title ||
      r.playbook_name ||
      r.steps?.[Number(r.current_step_index ?? 0)]?.name ||
      r.steps?.[0]?.name ||
      "";
    const g = ensureContextGroup(r.context_id, fallbackTitle, r.updated_at, r.created_at);
    if (r.status === "paused_error") {
      if (!g.pausedErrorRuns.some((x) => x.id === r.id)) g.pausedErrorRuns.push(r);
      pausedErrorRunIds.add(r.id);
    } else {
      if (!g.confirmRuns.some((x) => x.id === r.id)) g.confirmRuns.push(r);
    }
    runIdToCtx.set(r.id, r.context_id);
  }

  // 流程受阻与该步骤失败合并解释，但审批与回复绝不被合并掉。
  for (const t of rawFailed) {
    if (t.run_id && pausedErrorRunIds.has(t.run_id)) continue;
    const g = ensureContextGroup(t.context_id, t.title, t.updated_at, t.created_at);
    if (!g.failedTasks.some((x) => x.id === t.id)) g.failedTasks.push(t);
    taskIdToCtx.set(t.id, t.context_id);
    if (t.run_id) runIdToCtx.set(t.run_id, t.context_id);
  }

  // 仅当活跃/排队任务确实被暂停、配置异常或离线不可达阻塞时，才把受阻原因提上首页待办。
  for (const t of rawActiveTasks) {
    if (t.state !== "working" && t.state !== "submitted") continue;
    const ag = agentMap.get(t.to_agent_id);
    if (!ag) continue;
    const hasLeaseValue = t.lease_until !== null && t.lease_until !== undefined && t.lease_until !== "";
    const hasValidLease = t.state === "working" && hasLeaseValue && Number.isFinite(Number(t.lease_until)) && Number(t.lease_until) > now;
    const reason = getAgentBlockingReason(ag, devMap, { hasValidLease });
    if (!reason) continue;
    // 若任务已经在某个待办组内，直接附着阻塞原因；否则建立受阻待办组提示影响范围。
    const g = ensureContextGroup(t.context_id, t.title, t.updated_at, t.created_at);
    if (!g.blockingTasks.some((x) => x.id === t.id)) {
      g.blockingTasks.push({ ...t, _blocking_reason: reason });
    }
    taskIdToCtx.set(t.id, t.context_id);
  }

  // 统计同一待办组内仍在执行/排队的子任务数，避免在「正在进行」重复出现同一件事。
  const activeTaskCountByCtx = new Map();
  for (const t of rawActiveTasks) {
    if (t.state !== "working" && t.state !== "submitted") continue;
    activeTaskCountByCtx.set(t.context_id, (activeTaskCountByCtx.get(t.context_id) || 0) + 1);
  }
  for (const g of groupMap.values()) {
    g.activeSubtaskCount = activeTaskCountByCtx.get(g.contextId) || 0;
  }

  // 处理异常自动化：漏报永远独立入待办；failing/attention 仅在命中同一 run_id / task_id 时合并。
  const standaloneScheduleGroups = [];
  for (const sch of schedules) {
    if (!isAbnormalSchedule(sch)) continue;
    let matchedCtx = "";
    if (sch.health !== "missed") {
      const runId = String(sch.last_run?.run_id || "").trim();
      const lastRunTaskId = String(sch.last_run?.id || "").trim();
      const lastTaskId = String(sch.last_task_id || "").trim();
      if (runId && runIdToCtx.has(runId)) matchedCtx = runIdToCtx.get(runId);
      else if (lastRunTaskId && taskIdToCtx.has(lastRunTaskId)) matchedCtx = taskIdToCtx.get(lastRunTaskId);
      else if (lastTaskId && taskIdToCtx.has(lastTaskId)) matchedCtx = taskIdToCtx.get(lastTaskId);
    }
    if (matchedCtx && groupMap.has(matchedCtx)) {
      groupMap.get(matchedCtx).linkedSchedules.push(sch);
      continue;
    }
    const ts = Number(sch.last_tick_at || sch.last_run_at || sch.updated_at || now);
    standaloneScheduleGroups.push({
      key: `sch_${sch.health}:${sch.agent_id}:${sch.id}`,
      kind: "schedule",
      contextId: "",
      title: sch.name || sch.id,
      thread: null,
      updatedAt: ts,
      oldestAt: ts,
      authTasks: [],
      inputTasks: [],
      confirmRuns: [],
      pausedErrorRuns: [],
      failedTasks: [],
      blockingTasks: [],
      schedule: sch,
      linkedSchedules: [sch],
      activeSubtaskCount: 0,
    });
  }

  const finalizeGroup = (g) => {
    const counts = {
      auth: g.authTasks.length,
      input: g.inputTasks.length,
      confirm: g.confirmRuns.length,
      pausedError: g.pausedErrorRuns.length,
      failed: g.failedTasks.length,
      blocking: g.blockingTasks.length,
      schedule: g.kind === "schedule" ? 1 : 0,
    };
    counts.decisionTotal =
      counts.auth + counts.input + counts.confirm + counts.pausedError + counts.failed + counts.blocking + counts.schedule;
    let tier = 4;
    if (counts.auth > 0) tier = 1;
    else if (counts.input > 0 || counts.confirm > 0) tier = 2;
    else if (counts.pausedError > 0 || counts.failed > 0 || counts.schedule > 0) tier = 3;
    const metaLabel =
      g.kind === "schedule"
        ? g.schedule?.health === "missed"
          ? tr("超时未上报", "Missed check-in")
          : g.schedule?.health === "attention"
            ? tr("等待处理", "Needs attention")
            : tr("执行失败", "Execution failed")
        : formatGroupMetaLabel(counts);
    return {
      ...g,
      tier,
      counts,
      metaLabel,
      isMultiDecision: counts.decisionTotal > 1,
    };
  };

  const todoGroups = [...[...groupMap.values()].map(finalizeGroup), ...standaloneScheduleGroups.map(finalizeGroup)].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    // 审批与回复按等待最久排前；异常按最新变化排前。
    if (a.tier <= 2) {
      if (a.oldestAt !== b.oldestAt) return a.oldestAt - b.oldestAt;
    } else if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.key.localeCompare(b.key);
  });

  // 计算截断与分页续拉元信息（绝不把局部窗口计数冒充成全局总数）
  const authTotal = completeness ? Number(completeness.pending_actions?.auth_total ?? 0) : 0;
  const inputTotal = completeness ? Number(completeness.pending_actions?.input_total ?? 0) : 0;
  const confirmTotal = completeness ? Number(completeness.pending_confirms?.waiting_confirm_total ?? 0) : 0;
  const pausedErrorTotal = completeness ? Number(completeness.pending_confirms?.paused_error_total ?? 0) : 0;
  const failedTotal = completeness ? Number(completeness.attention_failed?.total ?? 0) : 0;

  const loadedAuthCount = rawActions.filter((t) => t.state === "auth-required").length;
  const loadedInputCount = rawActions.filter((t) => t.state === "input-required").length;
  const loadedConfirmCount = rawConfirms.filter((r) => r.status !== "paused_error").length;
  const loadedPausedErrorCount = rawConfirms.filter((r) => r.status === "paused_error").length;
  const loadedFailedCount = rawFailed.length;

  const moreAuthCount = completeness ? Math.max(0, authTotal - loadedAuthCount) : 0;
  const moreInputCount = completeness ? Math.max(0, inputTotal - loadedInputCount) : 0;
  const moreConfirmCount = completeness ? Math.max(0, confirmTotal - loadedConfirmCount) : 0;
  const morePausedErrorCount = completeness ? Math.max(0, pausedErrorTotal - loadedPausedErrorCount) : 0;
  const moreFailedCount = completeness ? Math.max(0, failedTotal - loadedFailedCount) : 0;

  const pendingTruncated = Boolean(
    moreAuthCount > 0 ||
    moreInputCount > 0 ||
    moreConfirmCount > 0 ||
    morePausedErrorCount > 0 ||
    moreFailedCount > 0 ||
    completeness?.scheduled_attention_truncated
  );
  const activeTruncated = Boolean(completeness?.active_tasks?.truncated);
  const hasAnyTruncation = Boolean(pendingTruncated || activeTruncated);
  const totalIsExact = Boolean(hasCompleteness && !pendingTruncated);

  // 角标与总览严格按事项组计数；若存在截断，明确标注「+」/「至少」而不是冒充精确总数。
  const visibleGroupCount = todoGroups.length;
  const pendingContextTotal = completeness ? Number(completeness.pending_context_total || 0) : 0;
  const badgeCount = totalIsExact
    ? visibleGroupCount
    : Math.max(visibleGroupCount, pendingContextTotal + standaloneScheduleGroups.length);
  const badgeText = badgeCount <= 0 ? "" : totalIsExact ? String(badgeCount) : `${badgeCount}+`;
  const en = isEn();
  const badgeTitle =
    badgeCount <= 0
      ? ""
      : totalIsExact
        ? en
          ? `${badgeCount} ${badgeCount === 1 ? "item needs" : "items need"} your attention`
          : `${badgeCount} 件事项待你处理`
        : !hasCompleteness
          ? en
            ? `${badgeCount} loaded item${badgeCount === 1 ? "" : "s"} (global completeness unavailable)`
            : `当前已加载 ${badgeCount} 件待办（部分全局状态暂无法确认）`
          : en
            ? `At least ${badgeCount} items need your attention (more not loaded)`
            : `至少 ${badgeCount} 件事项待你处理（还有未加载项）`;

  const todoSummary = {
    groupCount: badgeCount,
    visibleGroupCount,
    badgeCount,
    badgeText,
    badgeTitle,
    totalIsExact,
    isTruncated: pendingTruncated,
    pendingContextTotal,
    moreAuthCount,
    moreInputCount,
    moreConfirmCount,
    morePausedErrorCount,
    moreFailedCount,
    hasMoreToLoad: moreAuthCount > 0 || moreInputCount > 0 || moreConfirmCount > 0 || morePausedErrorCount > 0 || moreFailedCount > 0,
    authNextCursor: completeness?.pending_actions?.auth_next_cursor || null,
    inputNextCursor: completeness?.pending_actions?.input_next_cursor || null,
    confirmNextCursor: completeness?.pending_confirms?.waiting_confirm_next_cursor || null,
    pausedErrorNextCursor: completeness?.pending_confirms?.paused_error_next_cursor || null,
    failedNextCursor: completeness?.attention_failed?.next_cursor || null,
  };

  // 进行中与最近完成：按 context_id 聚合，直接复用 thread-view-model.js 的 buildThreadListItem。
  const todoCtxIds = new Set([...groupMap.keys()]);
  const inProgressItems = [];
  const inProgressCtxIds = new Set();
  const recentDoneItems = [];

  // 仅采信服务端统计的 empty_receipt_count 或任务显式标记的 receipt_quality === "empty"，
  // 旧接口缺少上述字段时绝不凭 summary 为空猜测空回执。
  const explicitEmptyCountByCtx = new Map();
  for (const t of tasks) {
    if (t?.context_id && t.state === "completed" && t.receipt_quality === "empty") {
      explicitEmptyCountByCtx.set(t.context_id, (explicitEmptyCountByCtx.get(t.context_id) || 0) + 1);
    }
  }

  for (const th of threads) {
    if (!th?.context_id) continue;
    const item = buildThreadListItem(th, { agentMap, controllerMap });
    if (todoCtxIds.has(item.context_id)) continue;
    if (item.overallStatus === "active") {
      inProgressItems.push({ ...item, isSynthetic: false });
      inProgressCtxIds.add(item.context_id);
    } else if (item.overallStatus === "completed" && !item.isRoutineScheduled) {
      const hasEmptyField = th.empty_receipt_count !== undefined && th.empty_receipt_count !== null;
      const emptyReceiptCount = hasEmptyField
        ? Math.max(0, Number(th.empty_receipt_count || 0))
        : (explicitEmptyCountByCtx.get(item.context_id) || 0);
      if (emptyReceiptCount > 0) {
        const isMulti = emptyReceiptCount > 1 || Number(th.task_count || 0) > 1;
        recentDoneItems.push({
          ...item,
          hasEmptyReceipt: true,
          emptyReceiptCount,
          statusDotTone: "amber",
          subtitle: isMulti
            ? en
              ? `${emptyReceiptCount} empty receipts · no substantive output`
              : `${emptyReceiptCount} 项空回执 · 未收到有效交付`
            : en
              ? "Empty receipt · no substantive output"
              : "空回执 · 未收到有效交付",
        });
      } else {
        recentDoneItems.push(item);
      }
    }
  }

  // 若有进行中任务被 200 条 threads 快照挤出（仅在 active_tasks 中），按 context_id 去重补齐 1 条。
  const fallbackActiveByCtx = new Map();
  for (const t of rawActiveTasks) {
    if (!t?.context_id || todoCtxIds.has(t.context_id) || inProgressCtxIds.has(t.context_id)) continue;
    if (t.state !== "working" && t.state !== "submitted") continue;
    let bucket = fallbackActiveByCtx.get(t.context_id);
    if (!bucket) {
      bucket = {
        context_id: t.context_id,
        title: t.title || t.context_id,
        from_node: t.from_node || "owner",
        created_at: Number(t.created_at || 0),
        updated_at: Number(t.updated_at || 0),
        agents: [],
        states: { working: 0, submitted: 0 },
      };
      fallbackActiveByCtx.set(t.context_id, bucket);
    }
    bucket.states[t.state] = (bucket.states[t.state] || 0) + 1;
    if (Number(t.updated_at || 0) > bucket.updated_at) bucket.updated_at = Number(t.updated_at || 0);
    if (t.to_agent_id && !bucket.agents.includes(t.to_agent_id)) bucket.agents.push(t.to_agent_id);
  }
  for (const synthetic of fallbackActiveByCtx.values()) {
    const item = buildThreadListItem(synthetic, { agentMap, controllerMap });
    inProgressItems.push({ ...item, isSynthetic: true });
    inProgressCtxIds.add(item.context_id);
  }

  inProgressItems.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
  recentDoneItems.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));

  const inProgressTotalIsExact = Boolean(hasCompleteness && !activeTruncated);
  const inProgress = {
    items: inProgressItems,
    visibleItems: inProgressItems.slice(0, HOME_IN_PROGRESS_LIMIT),
    totalCount: inProgressItems.length,
    totalIsExact: inProgressTotalIsExact,
    isTruncated: activeTruncated,
    hasOverflow: inProgressItems.length > HOME_IN_PROGRESS_LIMIT || activeTruncated,
    hiddenCount: Math.max(0, inProgressItems.length - HOME_IN_PROGRESS_LIMIT),
  };

  const recentDoneTotalIsExact = Boolean(hasCompleteness && !completeness?.threads_truncated);
  const recentDone = {
    items: recentDoneItems,
    visibleItems: recentDoneItems.slice(0, HOME_RECENT_DONE_LIMIT),
    totalCount: recentDoneItems.length,
    totalIsExact: recentDoneTotalIsExact,
    hasOverflow: recentDoneItems.length > HOME_RECENT_DONE_LIMIT || Boolean(completeness?.threads_truncated),
  };

  const automationLine = buildAutomationLine(schedules, {
    now,
    hubTimezone: s.hub_timezone || "",
  });

  const onboarding = buildOnboardingModel({
    state: s,
    agents,
    devices,
    devMap,
    agentMap,
    tasks,
    rawActiveTasks,
    rawFailed,
    threads,
    schedules,
    completeness,
    onboardingSkipped,
    onboardingTestTaskId,
    now,
  });

  const isDisconnected = !pollConnected;
  const syncClock = lastSyncedAt ? formatClockHHMM(lastSyncedAt, s.hub_timezone || "") : "";
  const showSyncWarning = isDisconnected || !hasSyncedOnce || !hasCompleteness || hasAnyTruncation;
  let syncText = "";
  let partialReason = "";
  if (isDisconnected) {
    syncText = syncClock
      ? en
        ? `Disconnected, reconnecting… Showing snapshot from ${syncClock}; will re-verify once back online`
        : `连接已中断，正在重新连接 · 当前显示 ${syncClock} 的内容，恢复后会自动核对`
      : en
        ? "Disconnected, reconnecting… Will re-verify automatically once back online"
        : "连接已中断，正在重新连接 · 恢复后会自动核对";
    partialReason = "disconnected";
  } else if (!hasSyncedOnce) {
    syncText = en ? "Syncing latest state; some details are still loading" : "正在同步最新状态，部分信息尚未确认";
    partialReason = "initial_sync";
  } else if (!hasCompleteness) {
    syncText = en
      ? "Some global status could not be confirmed (completeness metadata missing); visible items remain shown"
      : "部分状态暂时无法确认（服务端未返回完整性信息），已保留当前可见待办";
    partialReason = "missing_completeness";
  } else if (hasAnyTruncation) {
    const parts = [];
    if (pendingTruncated) parts.push(en ? "action items" : "待办");
    if (activeTruncated) parts.push(en ? "active tasks" : "进行中任务");
    syncText = en
      ? `Some ${parts.join(" and ")} exceed the Home window. Load more or open Tasks to see everything.`
      : `当前${parts.join("和")}超出首页默认窗口，仅展示部分内容，可继续加载或进入任务记录查看`;
    partialReason = "truncated";
  }

  // 一句话总览：断线、缺完整性或截断时绝不说「暂无需要你处理的事项」或全局平安。
  let headlineTone = "ok";
  let headlineText = "";
  let headlineSubText = "";

  if (badgeCount > 0) {
    headlineTone = "attention";
    const countPhrase = en
      ? totalIsExact
        ? `${badgeCount} ${badgeCount === 1 ? "item needs" : "items need"} your attention`
        : `At least ${badgeCount} ${badgeCount === 1 ? "item needs" : "items need"} your attention`
      : totalIsExact
        ? `有 ${badgeCount} 件事需要你处理`
        : `至少有 ${badgeCount} 件事需要你处理`;
    const activeSuffix =
      inProgressItems.length > 0
        ? en
          ? inProgressTotalIsExact
            ? `, plus ${inProgressItems.length} in progress`
            : ", plus more in progress"
          : inProgressTotalIsExact
            ? `，另有 ${inProgressItems.length} 件事正在进行`
            : `，另有进行中事项`
        : "";
    headlineText = `${countPhrase}${activeSuffix}`;
  } else if (isDisconnected) {
    headlineTone = "warn";
    headlineText = inProgressItems.length > 0
      ? en
        ? `Showing ${inProgressItems.length} in-progress ${inProgressItems.length === 1 ? "item" : "items"} from last sync`
        : `已显示上次同步的 ${inProgressItems.length} 件事正在进行`
      : en
        ? "Unable to confirm whether new items need attention"
        : "当前无法确认是否还有新的待办";
  } else if (!hasCompleteness || pendingTruncated) {
    headlineTone = "warn";
    headlineText = inProgressItems.length > 0
      ? en
        ? `${inProgressTotalIsExact ? `${inProgressItems.length}` : `At least ${inProgressItems.length}`} in progress; some pending items unconfirmed`
        : `${inProgressTotalIsExact ? `${inProgressItems.length} 件事正在进行` : `至少 ${inProgressItems.length} 件事正在进行`}，部分待办状态暂时无法确认`
      : en
        ? "No pending items in loaded window; global status partially unconfirmed"
        : "当前已加载内容中暂无待办，部分全局状态暂时无法确认";
  } else if (
    onboarding.show &&
    onboarding.phase === "waiting_result" &&
    onboarding.waitingTimedOut &&
    (inProgressItems.length === 0 ||
      (inProgressItems.length === 1 && inProgressItems[0].context_id === onboarding.waitingContextId))
  ) {
    headlineTone = "warn";
    headlineText =
      onboarding.waitingTaskState === "submitted"
        ? tr("测试任务等待领取超时，请检查助手后重试", "Test task timed out waiting to be claimed — inspect agent or retry")
        : tr("测试任务等待回执时间较长，可查看进展或重试", "Test task is taking longer than expected — view progress or retry");
  } else if (inProgressItems.length > 0) {
    headlineTone = "running";
    headlineText = en
      ? inProgressTotalIsExact
        ? `${inProgressItems.length} ${inProgressItems.length === 1 ? "item" : "items"} in progress, nothing needs your attention`
        : `At least ${inProgressItems.length} items in progress, nothing needs your attention`
      : inProgressTotalIsExact
        ? `${inProgressItems.length} 件事正在进行，暂无需要你处理的事项`
        : `至少 ${inProgressItems.length} 件事正在进行，暂无需要你处理的事项`;
  } else if (onboarding.show) {
    if (onboarding.phase === "suggestions") {
      headlineTone = "ok";
      headlineText = tr("连接测试已通过，暂无需要你处理的事项", "Connection verified — nothing needs your attention");
    } else if (onboarding.phase === "waiting_result") {
      if (onboarding.waitingTimedOut) {
        headlineTone = "warn";
        headlineText =
          onboarding.waitingTaskState === "submitted"
            ? tr("测试任务等待领取超时，请检查助手后重试", "Test task timed out waiting to be claimed — inspect agent or retry")
            : tr("测试任务等待回执时间较长，可查看进展或重试", "Test task is taking longer than expected — view progress or retry");
      } else if (onboarding.waitingTaskState === "auth-required" || onboarding.waitingTaskState === "input-required") {
        headlineTone = "attention";
        headlineText = tr("测试任务正在等待你的处理", "Test task is waiting for your response");
      } else if (onboarding.waitingTaskState === "submitted") {
        headlineTone = "running";
        headlineText = tr("首条测试任务已排队，等待助手领取", "Test task queued — waiting for agent to claim");
      } else {
        headlineTone = "running";
        headlineText = tr("助手已领取测试任务，等待有效回执", "Test task claimed — waiting for a final receipt");
      }
    } else {
      headlineTone = "idle";
      headlineText = onboarding.phase === "connect_first"
        ? onboarding.controllerOnly
          ? tr("已接入外部控制端，还差一位可执行助手", "External controller connected — add an executable agent next")
          : tr("还没有接入助手或电脑，先完成第一步", "No agents or devices connected yet — start with step 1")
        : onboarding.phase === "finish_connect"
          ? onboarding.reason === "zero_tools"
            ? tr("电脑已连接，还差在本机授权工具", "Device connected — authorize a local tool next")
            : tr("已添加助手或电脑，还差一步连通", "Agent or device added — finish connecting it")
          : tr("已就绪，可以发送一条测试任务验证连通", "Ready — send a quick test task to verify connection");
    }
  } else {
    headlineTone = "ok";
    headlineText = tr("暂无需要你处理的事项", "All clear — nothing needs your attention");
  }

  return {
    syncStatus: {
      pollConnected: Boolean(pollConnected),
      hasSyncedOnce: Boolean(hasSyncedOnce),
      lastSyncedAt: Number(lastSyncedAt || 0),
      syncClock,
      isDisconnected,
      hasCompleteness,
      hasAnyTruncation,
      partialReason,
      showSyncWarning,
      syncText,
    },
    headline: {
      tone: headlineTone,
      text: headlineText,
      subText: headlineSubText,
    },
    onboarding,
    todoGroups,
    todoSummary,
    inProgress,
    recentDone,
    automationLine,
  };
}

// 供 app.js 导航角标调用，保证角标数字与首页总览完全一致。
export function computeHomeBadgeInfo(state, opts = {}) {
  const vm = buildHomeViewModel(state, opts);
  return {
    count: vm.todoSummary.badgeCount,
    text: vm.todoSummary.badgeText,
    title: vm.todoSummary.badgeTitle,
    isExact: vm.todoSummary.totalIsExact,
  };
}
