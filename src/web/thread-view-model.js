// 纯前端任务记录视图模型（零 DOM 依赖，可供 Node 单元测试直接导入验证）。
// 负责把底层线程/任务/活动原始数据投影为三层阅读深度：
// Depth 1（协作概览）、Depth 2（节点内联详情）、Depth 3（原始执行日志）。

const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const FAILED_STATES = new Set(["failed", "rejected"]);
const ACTIVE_COORD_STATUSES = new Set(["running", "waiting_subtasks"]);
// 仅 running 算活跃推进；waiting_confirm / paused_error 需机主决策，不算进行中但仍禁止删除线程
const RUNNING_WF_STATUSES = new Set(["running"]);
const NON_TERMINAL_WF_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);

// 执行器自动写入的运行元数据键，不代表业务回执产出（与后端 task-present.mjs 对齐）。
const RECEIPT_META_DATA_KEYS = new Set([
  "worker_key",
  "session_id",
  "requested_model",
  "actual_model",
  "thinking_level",
  "effective_thinking",
  "workspace",
]);

function hasMeaningfulReceiptData(data, { hasDeclaredSchema = false } = {}) {
  if (hasDeclaredSchema && data !== undefined && (data === null || typeof data !== "object")) {
    return true;
  }
  if (Array.isArray(data)) return data.length > 0;
  if (!data || typeof data !== "object") return false;
  for (const [k, v] of Object.entries(data)) {
    if (RECEIPT_META_DATA_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    return true;
  }
  return false;
}

// 兼容旧数据或精简回执：若 receipt.text 为空，则回退取任务消息流中最新一条 receipt 消息正文。
function getTaskReceiptText(task) {
  const direct = String(task?.receipt?.text || "").trim();
  if (direct) return direct;
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.kind === "receipt" && String(m.body || "").trim()) {
      return String(m.body).trim();
    }
  }
  return "";
}

export function evaluateReceiptQualityVM(task) {
  if (!task || task.state !== "completed") return null;
  if (task.receipt_quality) return task.receipt_quality;
  const r = task.receipt || {};
  const summary = String(r.summary || "").trim();
  const text = getTaskReceiptText(task);
  const hasAtts = Array.isArray(r.attachments) && r.attachments.length > 0;
  const hasDelivs =
    (Array.isArray(task.deliverables) && task.deliverables.length > 0) ||
    (Array.isArray(r.deliverables) && r.deliverables.length > 0);
  const hasDeclaredSchema = Boolean(task.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const hasData = hasMeaningfulReceiptData(r.data, { hasDeclaredSchema });
  const hasTransfer = Boolean(
    r.transfer &&
      typeof r.transfer === "object" &&
      !Array.isArray(r.transfer) &&
      (String(r.transfer.summary || "").trim() ||
        (Array.isArray(r.transfer.artifacts) && r.transfer.artifacts.length > 0) ||
        (Array.isArray(r.transfer.open_questions) && r.transfer.open_questions.length > 0) ||
        (r.transfer.data && typeof r.transfer.data === "object" && Object.keys(r.transfer.data).length > 0))
  );
  if (!summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "empty";
  if (summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "summary_only";
  return "verified";
}

// 剥离中台自动附加的负责人协作指引、不可信回执围栏与协议标记，让主视图只呈现人话需求或结论。
export function stripProtocolNoise(rawText, task = null) {
  let s = String(rawText || "");
  if (!s) return "";
  const coord = task?.params?.coordinator;
  if (coord && Number.isInteger(coord.guide_offset) && coord.guide_offset >= 0 && coord.guide_offset <= s.length) {
    s = s.slice(0, coord.guide_offset);
  }
  // 兜底去除系统注入的协议指引与围栏；对协议标签仅剥壳保留业务正文，避免误删用户内容
  // 注意：不可加 /m 标志，否则 $ 会在指引首行末尾提前截断匹配
  s = s
    .replace(/\n*---\s*\n+(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/\n*(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/&lt;system-reminder&gt;[\s\S]*?&lt;\/system-reminder&gt;/gi, "")
    .replace(/<\/?(?:coordinator-[a-z0-9_-]+|a2a-[a-z0-9_-]+|untrusted-[a-z0-9_-]+|external-check-data)(?:\s+[^>]*)?>/gi, "")
    .replace(/\[A2A_FLOW:\s*(?:CONTINUE|STOP)\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

export function isCoordinatorTaskVM(task) {
  return Boolean(task?.params?.coordinator?.enabled);
}

export function isCoordinatorSubtaskVM(task) {
  return task?.source === "coordinator_subtask" || Boolean(task?.params?._coord_subtask?.root_task_id);
}

export function isZeroActionProactiveTurn(task, { directSubtaskCount = 0, sentInstructionCount = 0, finalTaskIds = null } = {}) {
  if (!isCoordinatorTaskVM(task)) return false;
  const c = task.params?.coordinator || {};
  if (c.wake_kind !== "proactive" && c.wake_reason !== "proactive") return false;
  if (task.state !== "completed") return false;
  if (directSubtaskCount > 0) return false;
  if (sentInstructionCount > 0) return false;
  if (finalTaskIds && finalTaskIds.has(task.id)) return false;
  return true;
}

export function splitAttachmentsByRole(attachments, fallbackRole = "user_input") {
  const userInput = [];
  const deliverables = [];
  const workerArtifacts = [];
  const internalHandoffs = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att) continue;
    const role = typeof att === "object" && att.attachment_role ? String(att.attachment_role) : fallbackRole;
    if (role === "internal_handoff") internalHandoffs.push(att);
    else if (role === "deliverable") deliverables.push(att);
    else if (role === "worker_artifact") workerArtifacts.push(att);
    else userInput.push(att);
  }
  return { userInput, deliverables, workerArtifacts, internalHandoffs };
}

// 统一解析成员/设备/控制器称呼：设备 Worker 保留「设备名 · 成员名」前缀，控制器解析为友好名，绝不向页面泄漏原始 ctl_* ID。
function getActorDisplayName(actorId, agentMap, controllerMap = null) {
  if (!actorId) return "未知成员";
  if (actorId === "owner") return "我";
  if (actorId === "console") return "控制台";
  const ctl = controllerMap instanceof Map ? controllerMap.get(actorId) : controllerMap?.[actorId];
  if (ctl) return ctl.name || "外部控制台";
  if (String(actorId).startsWith("ctl_")) return "外部控制台";
  const ag = agentMap instanceof Map ? agentMap.get(actorId) : agentMap?.[actorId];
  if (ag) {
    const name = ag.name || actorId;
    const dev = ag.device_name || ag.device_id || "";
    if ((ag.kind === "device-worker" || dev) && dev && !String(name).startsWith(`${dev} · `)) {
      return `${dev} · ${name}`;
    }
    return name;
  }
  return actorId;
}

function formatTaskProgressText(progress) {
  if (!progress || typeof progress !== "object") return "";
  const parts = [];
  if (progress.stage && String(progress.stage).trim()) parts.push(String(progress.stage).trim());
  const detailText = String(progress.detail || progress.message || "").trim();
  if (detailText) parts.push(detailText);
  const rawPct = progress.pct ?? progress.percent;
  if (typeof rawPct === "number" && Number.isFinite(rawPct)) {
    const clamped = Math.max(0, Math.min(100, Math.round(rawPct)));
    parts.push(`${clamped}%`);
  }
  return parts.join(" · ");
}

const FAILURE_LABELS_VM = {
  quota_exhausted: "额度阻塞",
  rate_limited: "暂时限流",
  auth_expired: "需重新登录",
  provider_error: "服务暂不可用",
  task_error: "执行失败",
  unknown: "执行失败",
};

function formatResetShortVM(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

// 保持 thread-view-model.js 零外部依赖（不引入 api.js），供 Node 单测直接导入验证。
function resolveTaskFailureInfo(task) {
  if (!task || typeof task !== "object") return null;
  const f = task.failure && typeof task.failure === "object" ? task.failure : null;
  const meta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const rawClass = String(f?.error_class || meta?.error_class || "").trim().toLowerCase();
  if (!rawClass && !FAILED_STATES.has(task.state)) return null;
  const errorClass = rawClass in FAILURE_LABELS_VM ? rawClass : "unknown";
  const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
  const resetAt = f?.reset_at || meta?.reset_at || null;
  const errorText = String(f?.error_text ?? meta?.error_text ?? "").trim();
  const label = String(f?.label || FAILURE_LABELS_VM[errorClass] || "执行失败");
  const isCapacityBlocked = errorClass === "quota_exhausted" || errorClass === "rate_limited";
  const isAuthExpired = errorClass === "auth_expired";
  let summary = String(f?.summary || "").trim();
  if (!summary) {
    const provPart = errorProvider ? `（${errorProvider}）` : "";
    const resetPart = resetAt ? formatResetShortVM(resetAt) : "";
    if (errorClass === "quota_exhausted") {
      summary = `额度阻塞${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，请等待额度重置或切换其他模型"}`;
    } else if (errorClass === "rate_limited") {
      summary = `暂时限流${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，请稍后再试"}`;
    } else if (errorClass === "auth_expired") {
      summary = `登录已过期${provPart}，请在本机重新登录或授权`;
    } else {
      summary = String(task.error_message || (task.state === "rejected" ? "审批被拒绝" : "执行失败")).trim();
    }
  }
  return {
    error_class: errorClass,
    error_provider: errorProvider,
    reset_at: resetAt,
    error_text: errorText,
    label,
    summary,
    leader_hint: String(f?.leader_hint || "").trim(),
    isCapacityBlocked,
    isAuthExpired,
  };
}

function getAttentionFailCount(th) {
  if (th?.needs_attention_fail_count !== undefined && th?.needs_attention_fail_count !== null) {
    return Number(th.needs_attention_fail_count) || 0;
  }
  return Number(th?.unresolved_failed_count || 0);
}

// 左侧列表单条线程摘要投影：极简双行卡片（标题+时间 / 状态点+诚实一句进展+最多3个头像）。
export function buildThreadListItem(th, { agentMap = null, controllerMap = null } = {}) {
  const st = th?.states || {};
  const workingCount = Number(st.working || 0);
  const submittedCount = Number(st.submitted || 0);
  const activeTaskCount = workingCount + submittedCount;
  const pendingCount = Number(th?.pending_action_count || 0) + (th?.workflow?.status === "waiting_confirm" ? 1 : 0);
  const attentionFailCount = getAttentionFailCount(th);
  const capacityBlockedCount = Number(th?.capacity_blocked_count || 0);
  const authBlockedCount = Number(th?.auth_blocked_count || 0);
  const wfStatus = th?.workflow?.status || "";
  const coordStatus = th?.coordinator?.status || "";
  const isCoordActive = ACTIVE_COORD_STATUSES.has(coordStatus);
  const isWfActive = RUNNING_WF_STATUSES.has(wfStatus);
  const isActive = activeTaskCount > 0 || isCoordActive || isWfActive;
  const isAbnormal =
    attentionFailCount > 0 ||
    wfStatus === "paused_error" ||
    coordStatus === "failed";
  const isStopped =
    !isActive &&
    !pendingCount &&
    !isAbnormal &&
    (coordStatus === "stopped" ||
      wfStatus === "canceled" ||
      (Number(st.canceled || 0) > 0 && Number(st.completed || 0) === 0));

  let overallStatus = "completed";
  let statusDotTone = "green";
  let subtitle = "已完成";

  if (pendingCount > 0) {
    overallStatus = "pending";
    statusDotTone = "amber";
    if (th?.workflow?.status === "waiting_confirm") {
      subtitle = "待你确认进入下一步";
    } else if ((st["auth-required"] || 0) > 0 && (st["input-required"] || 0) > 0) {
      subtitle = `待你审批与回复（${pendingCount} 项）`;
    } else if ((st["auth-required"] || 0) > 0) {
      subtitle = `待你审批${(st["auth-required"] || 0) > 1 ? `（${st["auth-required"]} 项）` : ""}`;
    } else {
      subtitle = `待你回复${(st["input-required"] || 0) > 1 ? `（${st["input-required"]} 项）` : ""}`;
    }
  } else if (isActive) {
    overallStatus = "active";
    statusDotTone = "blue";
    if (th?.workflow && isWfActive) {
      const stepName = th.workflow.current_step_name || `第 ${Number(th.workflow.current_step_index || 0) + 1} 步`;
      subtitle = `进行中 · ${stepName}`;
    } else if (th?.coordinator && isCoordActive) {
      subtitle = workingCount > 0
        ? `协作中 · ${workingCount} 项执行中`
        : (submittedCount > 0 ? `协作中 · ${submittedCount} 项排队中` : "协作进行中");
    } else if (workingCount > 0) {
      subtitle = workingCount > 1 ? `${workingCount} 项处理中` : "处理中";
    } else {
      subtitle = "排队等待执行";
    }
  } else if (isAbnormal) {
    overallStatus = "abnormal";
    statusDotTone = "red";
    if (wfStatus === "paused_error") {
      subtitle = "协作暂停 · 需处理异常";
    } else if (coordStatus === "failed") {
      subtitle = "协作未完成 · 需处理";
    } else if (authBlockedCount > 0 && authBlockedCount === attentionFailCount) {
      subtitle = `需重新登录${authBlockedCount > 1 ? `（${authBlockedCount} 项）` : ""}`;
    } else {
      subtitle = `执行异常${attentionFailCount > 1 ? `（${attentionFailCount} 项）` : ""}`;
    }
  } else if (capacityBlockedCount > 0 && coordStatus !== "completed" && wfStatus !== "completed") {
    overallStatus = "capacity_blocked";
    statusDotTone = "amber";
    subtitle = `额度阻塞${capacityBlockedCount > 1 ? `（${capacityBlockedCount} 项）` : ""}`;
  } else if (isStopped) {
    overallStatus = "stopped";
    statusDotTone = "gray";
    subtitle = "已停止";
  } else {
    overallStatus = "completed";
    statusDotTone = "green";
    if (th?.coordinator?.status === "completed") {
      subtitle = `协作完成 · ${th.coordinator.total_subtasks || th.task_count || 1} 项记录`;
    } else if (th?.workflow?.status === "completed") {
      subtitle = "流程已完成";
    } else {
      subtitle = "已完成";
    }
  }

  const isScheduled = Boolean(th?.is_scheduled);
  const isRoutineScheduled = isScheduled && (overallStatus === "completed" || overallStatus === "stopped");
  const agents = Array.isArray(th?.agents) ? th.agents : [];

  return {
    context_id: th.context_id,
    title: th.title || th.context_id,
    updated_at: Number(th.updated_at || 0),
    created_at: Number(th.created_at || 0),
    from_node: th.from_node || "",
    fromName: getActorDisplayName(th.from_node || "owner", agentMap, controllerMap),
    agents,
    visibleAgents: agents.slice(0, 3).map((id) => ({ id, name: getActorDisplayName(id, agentMap, controllerMap) })),
    extraAgentCount: Math.max(0, agents.length - 3),
    overallStatus,
    statusDotTone,
    subtitle,
    isScheduled,
    isRoutineScheduled,
    isActive,
    pendingCount,
    attentionFailCount,
    capacityBlockedCount,
    authBlockedCount,
    raw: th,
  };
}

// 构建左侧列表完整视图模型：4 个筛选 Tab（全部/进行中/待处理/异常）+ 定时记录折叠栏。
export function buildThreadListModel(threads, { filter = "all", agentMap = null, controllerMap = null, scheduledSummary = null } = {}) {
  const allItems = (Array.isArray(threads) ? threads : []).map((th) => buildThreadListItem(th, { agentMap, controllerMap }));

  const mainAll = allItems.filter((item) => !item.isRoutineScheduled);
  const routineScheduled = allItems.filter((item) => item.isRoutineScheduled);

  const counts = {
    all: mainAll.length,
    active: allItems.filter((item) => item.overallStatus === "active").length,
    pending: allItems.filter((item) => item.overallStatus === "pending").length,
    abnormal: allItems.filter((item) => item.overallStatus === "abnormal").length,
  };

  let visibleItems = mainAll;
  if (filter === "active") {
    visibleItems = allItems.filter((item) => item.overallStatus === "active");
  } else if (filter === "pending") {
    visibleItems = allItems.filter((item) => item.overallStatus === "pending");
  } else if (filter === "abnormal") {
    visibleItems = allItems.filter((item) => item.overallStatus === "abnormal");
  }

  const todayOkCount = Number(scheduledSummary?.today_ok_count ?? routineScheduled.length);
  const abnormalScheduledCount = Number(
    scheduledSummary?.abnormal_count ??
      allItems.filter((item) => item.isScheduled && (item.overallStatus === "abnormal" || item.overallStatus === "pending")).length
  );

  return {
    filter,
    counts,
    visibleItems,
    routineScheduled,
    scheduledBar: {
      show: filter === "all" && (routineScheduled.length > 0 || todayOkCount > 0),
      todayOkCount,
      routineCount: routineScheduled.length,
      abnormalCount: abnormalScheduledCount,
    },
  };
}

function buildTextPreview(text, maxLines = 4, maxChars = 320) {
  const clean = String(text || "").trim();
  if (!clean) return { preview: "", isLong: false };
  const lines = clean.split(/\r?\n/);
  const clippedLines = lines.slice(0, maxLines).join("\n");
  if (lines.length > maxLines || clippedLines.length > maxChars) {
    const base = clippedLines.length > maxChars ? clippedLines.slice(0, maxChars) : clippedLines;
    return { preview: `${base.trimEnd()}…`, isLong: true };
  }
  return { preview: clean, isLong: false };
}

function isRedundantWithTitle(title, reqText) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  const r = String(reqText || "").replace(/\s+/g, " ").trim();
  if (!r) return true;
  if (!t) return false;
  if (t === r) return true;
  return r.length <= 100 && r.startsWith(t) && r.length - t.length <= 16;
}

function inferVerifiableFailureReason(tasks, { agentMap = null, controllerMap = null, coordinator = null, workflowRun = null } = {}) {
  const failedTasks = tasks.filter((t) => FAILED_STATES.has(t.state));
  const reasons = [];
  const seen = new Set();
  const add = (msg) => {
    const s = String(msg || "").trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      reasons.push(s);
    }
  };
  if (coordinator?.error_message) add(coordinator.error_message);
  if (workflowRun?.error_message) add(workflowRun.error_message);
  for (const t of failedTasks) {
    const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
    const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const err = String(t.error_message || "").trim();
    if (/task_lease_expired/i.test(err)) {
      add(`${agName} 执行超时（租约已过期）`);
    } else if (t.state === "rejected") {
      add(`${agName} 的操作未获审批通过${err ? `（${err}）` : ""}`);
    } else if (ag && ag.online === false) {
      add(`${agName} 当前处于离线状态${err ? `（${err}）` : ""}`);
    } else if (err) {
      add(`${agName}：${err}`);
    }
  }
  if (!reasons.length) {
    return "暂时无法判断原因（未收到明确错误回执）";
  }
  return reasons.slice(0, 3).join("；");
}

function collectUniqueDeliverables(tasks) {
  const byKey = new Map();
  for (const t of tasks) {
    for (const d of Array.isArray(t?.deliverables) ? t.deliverables : []) {
      const k = String(d?.url || d?.uri || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "link", ...d, task_id: t.id, agent_id: t.to_agent_id });
    }
    const { deliverables } = splitAttachmentsByRole(t?.receipt?.attachments, "deliverable");
    for (const att of deliverables) {
      const k = String(att?.id || att?.uri || att?.url || att?.name || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "attachment", ...att, task_id: t.id, agent_id: t.to_agent_id });
    }
  }
  return [...byKey.values()];
}

function buildNodeTimeline(task, taskActivities = []) {
  const items = [];
  for (const act of Array.isArray(taskActivities) ? taskActivities : []) {
    items.push({
      source: "activity",
      kind: act.kind || "progress",
      actor: act.actor_id || task.to_agent_id,
      body: act.body || "",
      evidence: Array.isArray(act.evidence) ? act.evidence : [],
      created_at: Number(act.created_at || 0),
      id: act.id,
      raw: act,
    });
  }
  // 从 messages 中提取人机/上下游交互事件（排除纯 status 噪声与重复 dispatch/receipt）
  for (const m of Array.isArray(task?.messages) ? task.messages : []) {
    if (!m || !["question", "answer", "auth_request", "auth_decision", "steer", "instruction", "error", "retry", "cancel"].includes(m.kind)) {
      continue;
    }
    items.push({
      source: "message",
      kind: m.kind,
      actor: m.from_node || "",
      body: m.body || "",
      data: m.data || {},
      attachments: Array.isArray(m.attachments) ? m.attachments : [],
      created_at: Number(m.created_at || 0),
      id: m.id,
      raw: m,
    });
  }
  items.sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
  return items;
}

function buildProcessNode(task, { agentMap = null, controllerMap = null, activitiesByTask = null, followUps = [], triggerActivity = null, roleLabel = "" } = {}) {
  const taskActs = activitiesByTask instanceof Map
    ? (activitiesByTask.get(task.id) || [])
    : (activitiesByTask?.[task.id] || []);
  const quality = evaluateReceiptQualityVM(task);
  const isActive = task.state === "working" || task.state === "submitted";
  const isTerminal = TERMINAL_STATES.has(task.state);
  const cleanInput = stripProtocolNoise(task.input_text, task);
  const receiptText = getTaskReceiptText(task);
  const receiptSummary = String(task.receipt?.summary || "").trim();
  const progressText = formatTaskProgressText(task.progress);
  const failureInfo = FAILED_STATES.has(task.state) ? resolveTaskFailureInfo(task) : null;
  const shortResult =
    task.state === "completed"
      ? (receiptSummary || receiptText.split(/\r?\n/)[0] || (quality === "empty" ? "无实质回执" : "已完成")).slice(0, 120)
      : FAILED_STATES.has(task.state)
        ? String(failureInfo?.summary || task.error_message || (task.state === "rejected" ? "审批被拒绝" : "执行失败")).slice(0, 120)
        : task.state === "canceled"
          ? "已取消"
          : task.state === "auth-required"
            ? "等待机主审批"
            : task.state === "input-required"
              ? "等待补充回复"
              : task.state === "working"
                ? (progressText || (taskActs.length ? String(taskActs[taskActs.length - 1].body || "执行中").slice(0, 120) : "执行中"))
                : "排队等待认领";

  const durationMs =
    task.created_at && (task.completed_at || isTerminal)
      ? Math.max(0, Number(task.completed_at || task.updated_at || task.created_at) - Number(task.created_at))
      : null;

  const inputAttSplit = splitAttachmentsByRole(task.attachments, "user_input");
  const receiptAttSplit = splitAttachmentsByRole(task.receipt?.attachments, "worker_artifact");
  const businessAttachments = [
    ...inputAttSplit.userInput,
    ...receiptAttSplit.deliverables,
    ...receiptAttSplit.workerArtifacts,
  ];
  const internalHandoffs = [
    ...inputAttSplit.internalHandoffs,
    ...receiptAttSplit.internalHandoffs,
  ];

  const recentActivities = isActive ? taskActs.slice(-3) : [];
  const t3Pulse = task.progress?.t3_pulse && typeof task.progress.t3_pulse === "object" ? task.progress.t3_pulse : null;
  const receiptMeta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const receiptData = task.receipt?.data && typeof task.receipt.data === "object" ? task.receipt.data : null;
  const t3ThreadLink = String(receiptMeta?.thread_link || receiptData?.thread_link || t3Pulse?.thread_link || "").trim();
  const t3ThreadId = String(t3Pulse?.thread_id || receiptMeta?.session_id || receiptData?.session_id || "").trim();
  const t3SourceDeviceId = String(t3Pulse?.source_device_id || "").trim();
  const t3ThreadStatus = String(receiptMeta?.thread_status || receiptData?.thread_status || t3Pulse?.thread_status || "").trim();
  const t3Info = (t3Pulse || t3ThreadLink || t3ThreadStatus)
    ? {
        thread_link: t3ThreadLink,
        thread_id: t3ThreadId,
        source_device_id: t3SourceDeviceId,
        thread_status: t3ThreadStatus,
      }
    : null;

  return {
    task,
    taskId: task.id,
    agentId: task.to_agent_id,
    agentName: getActorDisplayName(task.to_agent_id, agentMap, controllerMap),
    roleLabel,
    state: task.state,
    isActive,
    isTerminal,
    isCoordinatorSubtask: isCoordinatorSubtaskVM(task),
    resolvedAt: task.resolved_at || null,
    failureInfo,
    receiptQuality: quality,
    actualModel: String(receiptMeta?.actual_model || receiptData?.actual_model || "").trim(),
    schemaValidation: task.receipt_schema_validation || task.progress?.receipt_schema_validation || null,
    progressText,
    title: task.title || cleanInput.slice(0, 60) || task.id,
    shortResult,
    durationMs,
    recentActivities,
    allActivities: taskActs,
    timeline: buildNodeTimeline(task, taskActs),
    cleanInput,
    receiptText,
    receiptSummary,
    deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
    businessAttachments,
    internalHandoffs,
    triggerActivity,
    followUps,
    t3Info,
    runtimeInfo: {
      model: task.model || "",
      thinkingLevel: task.thinking_level || String(task.receipt?.data?.effective_thinking || "").trim(),
      workspace: task.workspace || "",
      retryCount: Number(task.retry_count || 0),
      maxRetries: Number(task.max_retries || 0),
      createdAt: task.created_at,
      completedAt: task.completed_at,
      claimedBy: task.claimed_by || "",
    },
  };
}

// 构建右侧线程详情完整三层阅读深度视图模型。
export function buildThreadViewModel(detail, { agentMap = null, controllerMap = null, activitiesByTask = null, activities = null, now = Date.now() } = {}) {
  if (!activitiesByTask && Array.isArray(activities) && activities.length > 0) {
    const map = new Map();
    for (const act of activities) {
      const tid = String(act?.task_id || "").trim();
      if (!tid) continue;
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push(act);
    }
    activitiesByTask = map;
  }
  const tasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
  const coordinators = Array.isArray(detail?.coordinators) && detail.coordinators.length
    ? detail.coordinators
    : (detail?.coordinator ? [detail.coordinator] : []);
  const latestCoordinator = coordinators.length ? coordinators[coordinators.length - 1] : null;
  const activeCoordinator = coordinators.find((c) => ACTIVE_COORD_STATUSES.has(c.status)) || null;
  const workflowRun = detail?.workflow_run || null;

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const hasActiveTasks = tasks.some((t) => t.state === "working" || t.state === "submitted");
  const hasPendingTasks = tasks.some((t) => t.state === "auth-required" || t.state === "input-required");
  const hasActiveWorkflow = Boolean(workflowRun && RUNNING_WF_STATUSES.has(workflowRun.status));
  const hasNonTerminalWorkflow = Boolean(workflowRun && NON_TERMINAL_WF_STATUSES.has(workflowRun.status));
  const hasActiveCoord = Boolean(activeCoordinator);
  const isActive = hasActiveTasks || hasActiveWorkflow || hasActiveCoord;
  const canDelete = !hasActiveTasks && !hasPendingTasks && !hasNonTerminalWorkflow && !hasActiveCoord;

  // 判定线程编排模式：coordinator / workflow / fanout / direct
  const rootTasks = tasks.filter((t) => !t.parent_task_id);
  let threadMode = "direct";
  if (coordinators.length > 0) threadMode = "coordinator";
  else if (workflowRun) threadMode = "workflow";
  else if (rootTasks.length >= 2) threadMode = "fanout";

  // 1. 原始需求（严格使用 detail.origin，确保长线程分页切片不会把中间任务当成首条需求）
  const originSrc = detail?.origin || tasks[0] || null;
  const originTaskObj = originSrc?.task_id ? (taskById.get(originSrc.task_id) || originSrc) : originSrc;
  const rawReqText = stripProtocolNoise(originSrc?.input_text || "", originTaskObj);
  const reqPreview = buildTextPreview(rawReqText, 3, 220);
  const originAttSplit = splitAttachmentsByRole(originSrc?.attachments || [], "user_input");
  const requirement = {
    taskId: originSrc?.task_id || originSrc?.id || "",
    fromNode: originSrc?.from_node || detail?.from_node || "",
    fromName: getActorDisplayName(originSrc?.from_node || detail?.from_node || "owner", agentMap, controllerMap),
    createdAt: Number(originSrc?.created_at || tasks[0]?.created_at || 0),
    text: rawReqText,
    previewText: reqPreview.preview,
    isLong: reqPreview.isLong,
    redundantWithTitle: isRedundantWithTitle(detail?.title, rawReqText),
    attachments: originAttSplit.userInput,
  };

  // 2. 责任分级「待你处理」行动区（唯一交互源，保证每个 auth/input 任务在页面上仅渲染 1 个表单 DOM）
  const coordByRootId = new Map(coordinators.map((c) => [c.root_task_id, c]));
  const actionItems = [];
  const handledActionTaskIds = new Set();

  for (const t of tasks) {
    if (t.state === "auth-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "auth", key: `auth:${t.id}`, taskId: t.id, task: t, severity: "action" });
    } else if (t.state === "input-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "input", key: `input:${t.id}`, taskId: t.id, task: t, severity: "action" });
    }
  }
  if (workflowRun?.status === "waiting_confirm") {
    actionItems.push({ kind: "workflow_confirm", key: `wf_confirm:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, severity: "action" });
  } else if (workflowRun?.status === "paused_error") {
    // 流程暂停报错需机主决定重试/跳过/终止，归类为待你处理而非进行中
    actionItems.push({ kind: "workflow_error", key: `wf_error:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, severity: "action" });
  }

  for (const t of tasks) {
    if (handledActionTaskIds.has(t.id)) continue;
    const isUnresolvedFail = FAILED_STATES.has(t.state) && !t.resolved_at;
    const isEmptyCompleted = t.state === "completed" && evaluateReceiptQualityVM(t) === "empty";
    if (!isUnresolvedFail && !isEmptyCompleted) continue;

    // 关键责任分级：属于协作链子任务的失败，若所属协作链仍在运行或已成功收口，由负责人吸收，绝不置顶报错。
    if (isCoordinatorSubtaskVM(t)) {
      const rootId = t.params?._coord_subtask?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && (ACTIVE_COORD_STATUSES.has(chain.status) || chain.status === "completed")) {
        continue;
      }
    }
    // 协作轮次自身的空回执若不是最终收口轮次，也不误报
    if (isCoordinatorTaskVM(t) && isEmptyCompleted) {
      const rootId = t.params?.coordinator?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && chain.final_task_id !== t.id) continue;
    }
    if (workflowRun && workflowRun.status === "paused_error" && t.run_id === workflowRun.id) {
      // 已由 workflow_error 卡片统一承接
      continue;
    }
    const failureInfo = isUnresolvedFail ? resolveTaskFailureInfo(t) : null;
    actionItems.push({
      kind: isUnresolvedFail ? "failed" : "empty_receipt",
      key: `${isUnresolvedFail ? "fail" : "empty"}:${t.id}`,
      taskId: t.id,
      task: t,
      ...(failureInfo ? { failureInfo } : {}),
      severity: isUnresolvedFail ? (failureInfo?.isCapacityBlocked ? "warn" : "error") : "warn",
    });
  }

  if (latestCoordinator?.status === "failed" && !actionItems.some((a) => a.kind === "failed" && a.taskId === latestCoordinator.final_task_id)) {
    actionItems.push({
      kind: "coordinator_failed",
      key: `coord_failed:${latestCoordinator.root_task_id}`,
      coordinator: latestCoordinator,
      severity: "error",
    });
  }

  // 若协作链已完成，但仍有未成功的子任务（失败/取消），给出温和中性局限提示而非红色报警
  let partialLimitationNotice = "";
  if (latestCoordinator?.status === "completed") {
    const chainSubtasks = tasks.filter(
      (t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === latestCoordinator.root_task_id
    );
    const failedSubtasks = chainSubtasks.filter((t) => FAILED_STATES.has(t.state) || t.state === "canceled");
    if (failedSubtasks.length > 0) {
      const names = [...new Set(failedSubtasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      partialLimitationNotice = `注：协作过程中有 ${failedSubtasks.length} 项子任务未成功完成（${names}），负责人已基于其余已完成结果完成汇总。`;
    }
  }

  // 3. 整体唯一状态
  let overallStatus = "completed";
  let overallStatusLabel = "已完成";
  let overallStatusTone = "green";
  if (actionItems.some((a) => a.severity === "action")) {
    overallStatus = "pending";
    overallStatusLabel = "待你处理";
    overallStatusTone = "amber";
  } else if (isActive) {
    overallStatus = "active";
    overallStatusLabel = "进行中";
    overallStatusTone = "blue";
  } else if (actionItems.some((a) => a.severity === "error")) {
    overallStatus = "incomplete";
    overallStatusLabel = "未完成";
    overallStatusTone = "red";
  } else if (actionItems.some((a) => a.kind === "failed" && a.failureInfo?.isCapacityBlocked)) {
    overallStatus = "capacity_blocked";
    overallStatusLabel = "额度阻塞";
    overallStatusTone = "amber";
  } else if (latestCoordinator?.status === "stopped" || workflowRun?.status === "canceled" || (tasks.length > 0 && tasks.every((t) => t.state === "canceled"))) {
    overallStatus = "stopped";
    overallStatusLabel = "已停止";
    overallStatusTone = "gray";
  } else if (partialLimitationNotice) {
    overallStatus = "partial";
    overallStatusLabel = "部分完成";
    overallStatusTone = "teal";
  }

  const totalDurationMs =
    tasks.length > 0
      ? Math.max(
          0,
          (isActive ? now : Math.max(...tasks.map((t) => Number(t.completed_at || t.updated_at || t.created_at || 0)))) -
            Math.min(...tasks.map((t) => Number(t.created_at || now)))
        )
      : 0;

  const header = {
    contextId: detail?.context_id || "",
    title: detail?.title || detail?.context_id || "",
    overallStatus,
    overallStatusLabel,
    overallStatusTone,
    fromName: requirement.fromName,
    createdAt: requirement.createdAt,
    updatedAt: Number(detail?.updated_at || 0),
    totalDurationMs,
    isActive,
    canDelete,
    activeCoordinator,
    latestCoordinator,
    workflowRun,
    threadMode,
  };

  // 4. 诚实实时进度条（仅活跃态）
  let liveProgress = null;
  if (isActive) {
    const activeTasks = tasks.filter((t) => t.state === "working" || t.state === "submitted");
    const workingTasks = activeTasks.filter((t) => t.state === "working");
    const offlineTasks = activeTasks.filter((t) => {
      const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
      return ag && ag.online === false;
    });

    // 收集活跃任务的最新业务活动（finding 优先）与结构化 progress
    const activeActs = [];
    for (const t of workingTasks) {
      const list = activitiesByTask instanceof Map ? (activitiesByTask.get(t.id) || []) : (activitiesByTask?.[t.id] || []);
      for (const act of list) {
        activeActs.push({ ...act, task_id: t.id, agent_name: getActorDisplayName(t.to_agent_id, agentMap, controllerMap) });
      }
    }
    activeActs.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    const latestFinding = activeActs.find((a) => a.kind === "finding") || null;
    const latestAct = latestFinding || activeActs[0] || null;
    const taskWithProgress = workingTasks.find((t) => formatTaskProgressText(t.progress));
    const taskProgressLine = taskWithProgress ? formatTaskProgressText(taskWithProgress.progress) : "";

    let signalType = "lease";
    let headline = "";
    let detailLine = "";

    if (offlineTasks.length > 0 && offlineTasks.length === activeTasks.length) {
      signalType = "offline";
      const names = [...new Set(offlineTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = `${names} 当前离线，等待恢复上线后继续`;
    } else if (latestAct) {
      signalType = "activity";
      headline = `${latestAct.agent_name} ${latestAct.kind === "finding" ? "发现新线索" : "最新进展"}`;
      detailLine = String(latestAct.body || "").slice(0, 160);
    } else if (taskProgressLine) {
      signalType = "activity";
      headline = `${getActorDisplayName(taskWithProgress.to_agent_id, agentMap, controllerMap)} 执行进展`;
      detailLine = taskProgressLine;
    } else if (activeCoordinator?.status === "waiting_subtasks") {
      signalType = "waiting";
      const workerNames = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))];
      headline = workerNames.length
        ? `${getActorDisplayName(activeCoordinator.agent_id, agentMap, controllerMap)} 正在等待 ${workerNames.join("、")} 完成子任务`
        : `${getActorDisplayName(activeCoordinator.agent_id, agentMap, controllerMap)} 正在等待成员回报`;
      detailLine = "成员在线执行中，暂无新的阶段上报";
    } else if (workingTasks.length > 0) {
      signalType = "lease";
      const names = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = `${names} 正在执行中`;
      detailLine = "任务在线续租中，尚未收到中间阶段进展";
    } else {
      signalType = "waiting";
      const names = [...new Set(activeTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = names ? `已派发给 ${names}，等待认领执行` : "等待成员认领执行";
    }

    const pendingNotes = Array.isArray(activeCoordinator?.pending_owner_notes)
      ? activeCoordinator.pending_owner_notes
      : (Array.isArray(activeCoordinator?.pending_notes) ? activeCoordinator.pending_notes : []);
    const isFinalRound = Boolean(
      activeCoordinator &&
        Number(activeCoordinator.max_rounds || 0) > 0 &&
        Number(activeCoordinator.business_round ?? activeCoordinator.current_round ?? 0) >= Number(activeCoordinator.max_rounds || 0)
    );

    liveProgress = {
      signalType,
      headline,
      detailLine,
      latestActivityAt: latestAct ? Number(latestAct.created_at || 0) : 0,
      workingCount: workingTasks.length,
      queuedCount: activeTasks.length - workingTasks.length,
      canSteerCoordinator: Boolean(activeCoordinator),
      isFinalRound,
      pendingNotes,
      activeCoordinatorRootId: activeCoordinator?.root_task_id || "",
    };
  }

  // 5. 成果与答复区（按模式分治）
  let resultSection = null;
  if (!isActive) {
    // 扇出模式只要存在已完成成员（即便个别失败），也保留完整成员意见卡与一键综合按钮，避免成果被压缩截断
    if (threadMode === "fanout" && overallStatus !== "stopped" && tasks.some((t) => t.state === "completed")) {
      // 按执行成员折叠重试历史，每位成员只保留最新一条终态意见，避免重试后把同一成员展示两遍。
      const latestByAgent = new Map();
      for (const t of tasks) {
        if (t.state === "completed" || FAILED_STATES.has(t.state)) {
          latestByAgent.set(t.to_agent_id || t.id, t);
        }
      }
      const opinionTasks = [...latestByAgent.values()];
      resultSection = {
        mode: "fanout_opinions",
        canSummarize: opinionTasks.filter((t) => t.state === "completed").length >= 2,
        opinions: opinionTasks.map((t) => ({
          taskId: t.id,
          agentId: t.to_agent_id,
          agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
          state: t.state,
          receiptQuality: evaluateReceiptQualityVM(t),
          text: String(getTaskReceiptText(t) || t.receipt?.summary || t.error_message || "").trim(),
          deliverables: collectUniqueDeliverables([t]),
        })),
      };
    } else if (overallStatus === "incomplete" || overallStatus === "stopped") {
      const completedTasks = tasks.filter((t) => t.state === "completed" && evaluateReceiptQualityVM(t) !== "empty");
      const partialDeliverables = collectUniqueDeliverables(completedTasks);
      const cause = overallStatus === "stopped"
        ? (latestCoordinator?.stop_reason || "协作已由机主手动停止")
        : inferVerifiableFailureReason(tasks, { agentMap, controllerMap, coordinator: latestCoordinator, workflowRun });
      resultSection = {
        mode: "incomplete",
        stopped: overallStatus === "stopped",
        cause,
        partialCount: completedTasks.length,
        partialDeliverables,
        partialOutputs: completedTasks.slice(-3).map((t) => ({
          taskId: t.id,
          agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
          summary: String(t.receipt?.summary || getTaskReceiptText(t) || "").trim().slice(0, 200),
        })),
      };
    } else if (threadMode === "coordinator" && latestCoordinator?.status === "completed") {
      const finalTask = (latestCoordinator.final_task_id && taskById.get(latestCoordinator.final_task_id)) ||
        [...tasks].reverse().find((t) => isCoordinatorTaskVM(t) && t.state === "completed");
      const fullText = String(getTaskReceiptText(finalTask) || finalTask?.receipt?.summary || "").trim();
      const preview = buildTextPreview(fullText, 5, 360);
      const deliverables = collectUniqueDeliverables(finalTask ? [finalTask] : []);
      resultSection = {
        mode: "orchestrated_final",
        authorName: getActorDisplayName(finalTask?.to_agent_id || latestCoordinator.agent_id, agentMap, controllerMap),
        taskId: finalTask?.id || "",
        fullText,
        previewText: preview.preview,
        isLong: preview.isLong,
        deliverables,
        limitationNotice: partialLimitationNotice,
      };
    } else if (threadMode === "workflow" && workflowRun?.status === "completed") {
      const lastStep = workflowRun.step_states?.[workflowRun.step_states.length - 1];
      const finalTasks = (lastStep?.task_ids || []).map((id) => taskById.get(id)).filter(Boolean);
      const primaryTask = finalTasks[0] || [...tasks].reverse().find((t) => t.state === "completed");
      const fullText = String(workflowRun.final_summary || getTaskReceiptText(primaryTask) || primaryTask?.receipt?.summary || "").trim();
      const preview = buildTextPreview(fullText, 5, 360);
      const deliverables = collectUniqueDeliverables(finalTasks.length ? finalTasks : (primaryTask ? [primaryTask] : []));
      resultSection = {
        mode: "orchestrated_final",
        authorName: workflowRun.playbook_name || getActorDisplayName(primaryTask?.to_agent_id, agentMap, controllerMap),
        taskId: primaryTask?.id || "",
        fullText,
        previewText: preview.preview,
        isLong: preview.isLong,
        deliverables,
        limitationNotice: "",
      };
    } else {
      const latestCompleted = [...tasks].reverse().find((t) => t.state === "completed");
      if (latestCompleted) {
        const fullText = String(getTaskReceiptText(latestCompleted) || latestCompleted.receipt?.summary || "").trim();
        resultSection = {
          mode: "direct_reply",
          authorName: getActorDisplayName(latestCompleted.to_agent_id, agentMap, controllerMap),
          taskId: latestCompleted.id,
          fullText,
          deliverables: collectUniqueDeliverables([latestCompleted]),
        };
      }
    }
  }

  // 6. 协作记录骨架（支持多委托链分层、零动作 proactive 过滤、triggered_by_activity_id 因果嵌套）
  const finalTaskIds = new Set(coordinators.map((c) => c.final_task_id).filter(Boolean));
  const activityById = new Map();
  if (activitiesByTask instanceof Map) {
    for (const list of activitiesByTask.values()) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  } else if (activitiesByTask && typeof activitiesByTask === "object") {
    for (const list of Object.values(activitiesByTask)) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  }

  let hiddenProactiveCount = 0;
  const chains = [];

  if (coordinators.length > 0) {
    const usedTaskIds = new Set();
    coordinators.forEach((coord, idx) => {
      const rootId = coord.root_task_id;
      const chainIsActive = ACTIVE_COORD_STATUSES.has(coord.status);
      const roundTasks = tasks
        .filter((t) => isCoordinatorTaskVM(t) && t.params?.coordinator?.root_task_id === rootId)
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      const allSubtasks = tasks
        .filter((t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === rootId)
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));

      for (const t of [...roundTasks, ...allSubtasks]) usedTaskIds.add(t.id);

      // 建立 triggered_by_activity_id -> followUp 子任务的因果映射
      const followUpsByParentTaskId = new Map();
      const nestedSubtaskIds = new Set();
      for (const sub of allSubtasks) {
        const trigId = Number(sub.params?._coord_subtask?.triggered_by_activity_id || sub.params?.triggered_by_activity_id || 0);
        if (trigId > 0) {
          const act = activityById.get(trigId);
          const sourceTaskId = act?.task_id || "";
          if (sourceTaskId && sourceTaskId !== sub.id && allSubtasks.some((s) => s.id === sourceTaskId)) {
            if (!followUpsByParentTaskId.has(sourceTaskId)) followUpsByParentTaskId.set(sourceTaskId, []);
            followUpsByParentTaskId.get(sourceTaskId).push({ task: sub, triggerActivity: act });
            nestedSubtaskIds.add(sub.id);
          }
        }
      }

      const subtasksByParentRound = new Map();
      for (const sub of allSubtasks) {
        if (nestedSubtaskIds.has(sub.id)) continue;
        const pid = sub.parent_task_id || rootId;
        if (!subtasksByParentRound.has(pid)) subtasksByParentRound.set(pid, []);
        subtasksByParentRound.get(pid).push(sub);
      }

      const countSentInstructionsForTurn = (rt) => {
        const rtStart = Number(rt.created_at || 0);
        const rtEnd = Number(rt.completed_at || rt.updated_at || 0) || Infinity;
        let count = 0;
        for (const sub of allSubtasks) {
          for (const m of Array.isArray(sub.messages) ? sub.messages : []) {
            if (!m || m.kind !== "instruction") continue;
            const srcTid = m.data?.source_task_id || m.data?.coordinator_task_id || m.data?.from_task_id || "";
            if (srcTid && srcTid === rt.id) {
              count += 1;
              continue;
            }
            const fromMatch = !m.from_node || m.from_node === rt.to_agent_id || m.from_node === coord.agent_id;
            const mTime = Number(m.created_at || 0);
            if (fromMatch && mTime > 0 && mTime >= rtStart && mTime <= rtEnd) {
              count += 1;
            }
          }
        }
        return count;
      };

      const stages = [];
      let stageOrder = 0;
      for (const rt of roundTasks) {
        const directSubs = subtasksByParentRound.get(rt.id) || [];
        const rawDirectSubtaskCount = allSubtasks.filter((s) => s.parent_task_id === rt.id).length;
        const sentInstructionCount = countSentInstructionsForTurn(rt);
        if (isZeroActionProactiveTurn(rt, { directSubtaskCount: rawDirectSubtaskCount, sentInstructionCount, finalTaskIds })) {
          hiddenProactiveCount += 1;
          continue;
        }
        stageOrder += 1;
        const isFinalRound = coord.final_task_id === rt.id;
        const stageKind = (directSubs.length > 0 || rawDirectSubtaskCount > 0)
          ? "dispatch"
          : (isFinalRound ? "summary" : "coord_step");
        const stageLabel =
          stageKind === "dispatch"
            ? (stageOrder === 1 ? "分配任务" : `补充跟进`)
            : (stageKind === "summary" ? "汇总与结论" : "协调评估");

        const leaderNode = buildProcessNode(rt, {
          agentMap,
          controllerMap,
          activitiesByTask,
          roleLabel: "负责人",
        });

        const buildSubNodeWithFollowUps = (subTask, triggerAct = null) => {
          const rawChildren = followUpsByParentTaskId.get(subTask.id) || [];
          const children = rawChildren.map((ch) => buildSubNodeWithFollowUps(ch.task, ch.triggerActivity));
          return buildProcessNode(subTask, {
            agentMap,
            controllerMap,
            activitiesByTask,
            triggerActivity: triggerAct,
            followUps: children,
            roleLabel: triggerAct ? "线索追派" : "执行成员",
          });
        };

        const workerNodes = directSubs.map((sub) => buildSubNodeWithFollowUps(sub, null));
        stages.push({
          id: rt.id,
          kind: stageKind,
          label: stageLabel,
          leaderNode,
          workerNodes,
        });
      }

      chains.push({
        rootTaskId: rootId,
        agentId: coord.agent_id,
        agentName: getActorDisplayName(coord.agent_id, agentMap, controllerMap),
        status: coord.status,
        isActive: chainIsActive,
        subtaskCount: allSubtasks.length,
        collapsedByDefault: !chainIsActive && idx < coordinators.length - 1,
        stages,
      });
    });

    // 额外不属于任何协调链的普通任务（例如同线程内后续直派或接力）
    const extraTasks = tasks.filter((t) => !usedTaskIds.has(t.id));
    if (extraTasks.length > 0) {
      chains.push({
        rootTaskId: `extra:${extraTasks[0].id}`,
        agentId: "",
        agentName: "独立补充记录",
        status: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)) ? "running" : "completed",
        isActive: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)),
        subtaskCount: extraTasks.length,
        collapsedByDefault: false,
        stages: [
          {
            id: `extra_stage:${extraTasks[0].id}`,
            kind: "direct",
            label: "后续任务",
            leaderNode: null,
            workerNodes: extraTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask })),
          },
        ],
      });
    }
  } else if (workflowRun && Array.isArray(workflowRun.steps) && workflowRun.steps.length > 0) {
    const stages = workflowRun.steps.map((step, idx) => {
      const ss = workflowRun.step_states?.[idx] || {};
      const stepTasks = (ss.task_ids || []).map((id) => taskById.get(id)).filter(Boolean);
      return {
        id: `wf_step:${idx}`,
        kind: "workflow_step",
        label: step.name || `步骤 ${idx + 1}`,
        stepStatus: ss.status || "pending",
        skipReason: ss.skip_reason || "",
        leaderNode: null,
        workerNodes: stepTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask })),
      };
    });
    chains.push({
      rootTaskId: `wf:${workflowRun.id}`,
      agentId: "",
      agentName: workflowRun.playbook_name || "协作流程",
      status: workflowRun.status,
      isActive: hasActiveWorkflow,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages,
    });
  } else {
    chains.push({
      rootTaskId: `direct:${detail?.context_id || "root"}`,
      agentId: "",
      agentName: threadMode === "fanout" ? "并行成员执行" : "执行记录",
      status: isActive ? "running" : "completed",
      isActive,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages: [
        {
          id: "direct_stage",
          kind: "direct",
          label: threadMode === "fanout" ? "成员独立执行" : "执行步骤",
          leaderNode: null,
          workerNodes: tasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask })),
        },
      ],
    });
  }

  return {
    header,
    requirement,
    actionItems,
    actionTaskIds: new Set(actionItems.map((a) => a.taskId).filter(Boolean)),
    liveProgress,
    resultSection,
    processModel: {
      chains,
      hiddenProactiveCount,
    },
    pagination: detail?.pagination || null,
    rawTasks: tasks,
  };
}
