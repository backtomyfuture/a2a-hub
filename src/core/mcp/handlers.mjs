// MCP 工具执行 handler：入口鉴权已由声明式注册表覆盖，这里只做业务逻辑与资源级校验。

import { randomId } from "../../store/db.mjs";
import { controlKeysIn } from "../config.mjs";
import { isCoordinatorRequested } from "../coordinator-service.mjs";
import { buildDispatchWarnings, buildHubBrief } from "../hub-health.mjs";
import { DEPRECATED_HUB_TEMPLATE_KEYS, HUB_SCHEDULE_OWNER } from "../schedules.mjs";
import { computeIdempotencyHash, readIdempotencyWithHash, saveIdempotencyWithHash, TERMINAL_STATES } from "../task-service.mjs";
import { normalizeReceiptTransfer } from "../receipt-schema.mjs";
import { truncateWithoutSplittingRedacted } from "../t3-transcript.mjs";
import { isValidModelInput, normalizeThinkingLevel, normalizeThinkingLevelsList } from "../thinking.mjs";
import { actorCanAccessFile, actorCanControlTaskAsSender, actorCanOperateTaskAsWorker, actorCanReadTask, actorCanSeeTask } from "../access.mjs";
import { extractHubFileId, guessMimeByFilename, MCP_INLINE_MAX_BYTES, inlineUploadTooLargeMessage } from "../../store/files.mjs";
import { MAX_MCP_WAIT_SEC, assertMcpToolAccess } from "./tools.mjs";
import {
  annotateThreadView,
  readerActorId,
  summarizeWorkflowRun,
  tagTaskMine,
  collectTaskAttachments,
  collectTaskDeliverables,
  evaluateReceiptQuality,
  evaluateReceiptSchemaValidation,
  presentTaskActivity,
  presentTaskFailure,
} from "./present.mjs";
import { assertNoLegacyWorkflowArgs, clampWaitSec, makeToolError } from "./util.mjs";


function touchActorSeen(store, ctx, id = ctx.agentId) {
  if (!id || id === "owner" || ctx.actorKind === "controller") return;
  store.touchAgentSeen(id);
}

// 公共长等待循环：统一管理截止时间、外部 AbortSignal 联动与 5 秒切片进度回调。
async function waitForBrokerCondition({ broker, agentId, waitSec, signal, onProgress, evaluate, onWake }) {
  const deadline = Date.now() + waitSec * 1000;
  const hasProgress = typeof onProgress === "function";
  let lastWaitSeq = broker.currentSeq();
  const deadlineAc = new AbortController();
  const onExtAbort = () => deadlineAc.abort();
  if (signal) {
    if (signal.aborted) deadlineAc.abort();
    else signal.addEventListener("abort", onExtAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => deadlineAc.abort(), waitSec * 1000);
  if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

  try {
    let stateInfo = evaluate();
    if (hasProgress) {
      onProgress({ progress: stateInfo.progress, total: stateInfo.total, message: stateInfo.message });
    }
    while (!stateInfo.settled && Date.now() < deadline && !signal?.aborted) {
      const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const sliceSec = hasProgress ? Math.min(remainSec, 5) : remainSec;
      const waitRes = await broker.waitForChange({
        scope: "agent",
        sinceSeq: lastWaitSeq,
        timeoutSec: sliceSec,
        agentId,
        signal: deadlineAc.signal,
      });
      lastWaitSeq = Math.max(lastWaitSeq, Number(waitRes?.seq || 0), broker.currentSeq());
      onWake();
      stateInfo = evaluate();
      if (hasProgress) {
        onProgress({ progress: stateInfo.progress, total: stateInfo.total, message: stateInfo.message });
      }
      if (waitRes?.aborted || waitRes?.deleted || deadlineAc.signal.aborted || Date.now() >= deadline) break;
    }
  } finally {
    clearTimeout(deadlineTimer);
    if (signal) signal.removeEventListener("abort", onExtAbort);
  }
}

function withFromNodeName(payload, store) {
  if (!payload || typeof payload !== "object" || typeof store?.resolveActorName !== "function") return payload;
  const nameOf = (id) => store.resolveActorName(id);
  const next = { ...payload };
  if (payload.from_node) next.from_node_name = nameOf(payload.from_node);
  if (Array.isArray(payload.tasks)) {
    next.tasks = payload.tasks.map((task) => (
      task && task.from_node ? { ...task, from_node_name: nameOf(task.from_node) } : task
    ));
  }
  return next;
}

const SCHEDULE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SCHEDULE_WRITE_KEYS = [
  "name",
  "driver",
  "cron_expr",
  "every",
  "interval_min",
  "timezone",
  "grace_sec",
  "summary",
  "context_mode",
  "triggerable",
  "enabled",
];
const SCHEDULE_TEMPLATE_KEYS = [
  "title",
  "input_text",
  "summarize_by",
  "summarize_prompt",
  "summarize_model",
  "summarize_thinking_level",
  "summarize_workspace",
  "coordinator",
  "model",
  "thinking_level",
  "workspace",
  "priority",
  "timeout_sec",
  "max_retries",
  "params",
  "inputs",
];

function assertSchedulesReady(ctx) {
  if (!ctx.schedules) throw makeToolError("ScheduleService 未就绪", "no_schedule_service", 500);
}

function resolveScheduleId(args, { required = true } = {}) {
  const id = String(args.schedule_id || "").trim();
  if (!id) {
    if (!required) return "";
    throw makeToolError("缺少 schedule_id", "missing_schedule_id", 400);
  }
  if (!SCHEDULE_ID_RE.test(id) || id === "." || id === "..") {
    throw makeToolError("schedule_id 仅允许字母、数字、点、下划线和短横线，且不可为 . 或 ..", "invalid_schedule_id", 400);
  }
  return id;
}

function resolveScheduleAgentId(args, { required = true } = {}) {
  const agentId = String(args.agent_id || "").trim();
  if (!agentId && required) throw makeToolError("缺少 agent_id", "missing_agent_id", 400);
  return agentId;
}

function isLeaderOrControllerCtx(ctx) {
  return ctx.actorKind === "controller" || (ctx.actorKind === "agent" && ctx.role === "leader");
}

// Worker 视角剥离 task_template、pinned_context_id 等无关内部字段，保留观测与管理所需精简字段。
function presentEdgeScheduleForMcp(sch) {
  if (!sch || typeof sch !== "object") return sch;
  const {
    task_template: _omitTpl,
    pinned_context_id: _omitCtx,
    effective_steps: _omitEff,
    has_invalid_model: _omitInv,
    legacy_top_level_ignored: _omitLeg,
    recent_ticks: _omitTicks,
    ...rest
  } = sch;
  return {
    ...rest,
    cadence_configured: sch.cadence_configured !== undefined ? Boolean(sch.cadence_configured) : true,
  };
}

function makeWorkerEdgeSlug(name = "") {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `job-${randomId().slice(0, 4)}`;
}

const WORKER_EDGE_WRITE_KEYS = [
  "name",
  "cron_expr",
  "every",
  "interval_min",
  "timezone",
  "grace_sec",
  "summary",
  "enabled",
];

const WORKER_CHECKIN_KEYS = [
  "outcome",
  "summary",
  "error",
  "duration_ms",
  "window_key",
  "name",
  "cron_expr",
  "every",
  "timezone",
  "enabled",
];

function scheduleWriteBody(args) {
  const body = {};
  for (const key of SCHEDULE_WRITE_KEYS) {
    if (args[key] !== undefined) body[key] = args[key];
  }
  return body;
}

// 与 a2a_get_thread 同一套只读校验：不存在返回 null；存在但调用方一条都看不见则 403。
// 不读写 watermarks。
function readThreadForActor(ctx, contextId) {
  const id = String(contextId || "").trim();
  if (!id) throw makeToolError("缺少 context_id", "missing_context_id", 400);
  const thread = ctx.taskService.getThread(id);
  if (!thread) return null;
  const tasks = (thread.tasks || []).filter((t) => actorCanReadTask(ctx.rawActor, t, ctx.store));
  if (!tasks.length) {
    throw makeToolError("无权查看该 Thread", "forbidden", 403);
  }
  return { ...thread, tasks };
}

const INSPECT_ACTIVE_STATES = ["submitted", "working", "input-required", "auth-required"];
const INSPECT_APPROVAL_KINDS = new Set(["auth_request", "auth_decision"]);

function compactInspectTask(task, actorId) {
  const tagged = tagTaskMine(task, actorId);
  return {
    id: tagged.id,
    context_id: tagged.context_id,
    parent_task_id: tagged.parent_task_id ?? null,
    from_node: tagged.from_node,
    mine: tagged.mine,
    to_agent_id: tagged.to_agent_id,
    title: tagged.title,
    state: tagged.state,
    created_at: tagged.created_at,
    updated_at: tagged.updated_at,
    completed_at: tagged.completed_at ?? null,
  };
}

function listReadableTasks(ctx, filter) {
  return ctx.store.listTasks(filter).filter((task) => actorCanReadTask(ctx.rawActor, task, ctx.store));
}

function buildContextTimeline(thread) {
  const events = [];
  for (const task of thread.tasks || []) {
    if (task.created_at) {
      events.push({
        at: task.created_at,
        type: "task_created",
        task_id: task.id,
        title: task.title || "",
        state: task.state,
        from_node: task.from_node || "",
        to_agent_id: task.to_agent_id || "",
      });
    }
    for (const msg of task.messages || []) {
      events.push({
        at: msg.created_at,
        type: "message",
        task_id: task.id,
        kind: msg.kind,
        from_node: msg.from_node || "",
        body: String(msg.body || "").slice(0, 200),
      });
    }
    if (task.completed_at) {
      events.push({
        at: task.completed_at,
        type: "task_completed",
        task_id: task.id,
        state: task.state,
      });
    }
  }
  events.sort((a, b) => Number(a.at || 0) - Number(b.at || 0) || String(a.task_id || "").localeCompare(String(b.task_id || "")));
  return events;
}

function withMcpFullHookUrl(hook, ctx) {
  if (!hook || typeof hook !== "object") return hook;
  const base = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "").replace(/\/+$/, "") : "";
  return {
    ...hook,
    ...(base ? { url: `${base}${hook.path}` } : {}),
  };
}

function inspectScheduleHookView(ctx, args) {
  assertSchedulesReady(ctx);
  const scheduleId = String(args.schedule_id || args.id || "").trim();
  if (!scheduleId) {
    throw makeToolError("请提供 schedule_id（或 id）", "missing_schedule_id", 400);
  }
  if (!SCHEDULE_ID_RE.test(scheduleId) || scheduleId === "." || scheduleId === "..") {
    throw makeToolError("schedule_id 仅允许字母、数字、点、下划线和短横线，且不可为 . 或 ..", "invalid_schedule_id", 400);
  }
  const hook = ctx.schedules.getHookAccessInfo(scheduleId, { actor: ctx.rawActor });
  return {
    ok: true,
    view: "schedule_hook",
    schedule_id: hook.schedule_id,
    hook: withMcpFullHookUrl(hook, ctx),
  };
}

function inspectOverview(ctx) {
  const brief = buildHubBrief({
    store: ctx.store,
    broker: ctx.broker,
    schedules: ctx.schedules || null,
    wakeChannels: ctx.wakeChannels || null,
    hubUrlResolver: ctx.hubUrlResolver,
    notifier: ctx.notifier || null,
    configDir: ctx.configDir || null,
    processEnv: ctx.processEnv || null,
  });
  const actorId = readerActorId(ctx);
  const activeTasks = listReadableTasks(ctx, { states: INSPECT_ACTIVE_STATES, limit: 50 })
    .map((task) => compactInspectTask(task, actorId));
  // 单独按 auth-required 查询，避免活跃任务超过 50 条时漏掉较早的待审批任务。
  const pendingApprovals = listReadableTasks(ctx, { state: "auth-required", limit: 50 })
    .map((task) => compactInspectTask(task, actorId));
  const updates = ctx.taskService.getLeaderUpdates(actorId, { advance: false });
  return {
    ok: true,
    view: "overview",
    summary: brief.summary,
    healthy: brief.healthy,
    notify_on: brief.notify_on,
    notify_muted: brief.notify_muted,
    notify_on_source: brief.notify_on_source,
    counts: brief.counts,
    attention_items: brief.attention_items,
    checked_at: brief.checked_at,
    agents: { online: brief.counts.agents_online, total: brief.counts.agents_total },
    devices: { online: brief.counts.devices_online, total: brief.counts.devices_total },
    active_tasks: activeTasks,
    pending_approvals: pendingApprovals,
    unread: {
      actor_id: updates.actor_id,
      count: (updates.updates || []).length,
      watermark: updates.watermark,
      next_seq: updates.next_seq,
    },
  };
}

function deduplicateTaskMessages(task) {
  if (!task || !Array.isArray(task.messages) || !task.messages.length) return task;
  const recText = String(task.receipt?.text || "");
  const recSummary = String(task.receipt?.summary || "");
  const inputText = String(task.input_text || "");
  const messages = task.messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    if (m.kind === "receipt" && task.receipt) {
      const bodyStr = typeof m.body === "string" ? m.body : "";
      const dataText = typeof m.data?.text === "string" ? m.data.text : "";
      const dupBody = Boolean(
        bodyStr &&
          (bodyStr === recText ||
            (recText && bodyStr.length > 500) ||
            (recSummary && bodyStr === recSummary && bodyStr.length > 240))
      );
      const dupData = Boolean(dataText && (dataText === recText || (recText && dataText.length > 500)));
      if (dupBody || dupData) {
        const shortSummary = recSummary ? recSummary.slice(0, 240) : "";
        const nextData = {
          ...(shortSummary ? { summary: shortSummary } : {}),
          deduplicated: true,
          ref: "task.receipt",
        };
        return {
          ...m,
          body: dupBody ? shortSummary : bodyStr,
          data: nextData,
        };
      }
    }
    if (m.kind === "dispatch" && inputText) {
      const bodyStr = typeof m.body === "string" ? m.body : "";
      if (bodyStr && (bodyStr === inputText || bodyStr.length > 500)) {
        const nextData = m.data && typeof m.data === "object"
          ? {
              ...(m.data.title !== undefined ? { title: m.data.title } : {}),
              ...(m.data.model !== undefined ? { model: m.data.model } : {}),
              ...(m.data.thinking_level !== undefined ? { thinking_level: m.data.thinking_level } : {}),
              ...(m.data.workspace !== undefined ? { workspace: m.data.workspace } : {}),
              ...(m.data.to_agent_id !== undefined ? { to_agent_id: m.data.to_agent_id } : {}),
            }
          : {};
        nextData.deduplicated = true;
        nextData.ref = "task.input_text";
        return {
          ...m,
          body: bodyStr.length > 240 ? "" : bodyStr,
          data: nextData,
        };
      }
    }
    return m;
  });
  return { ...task, messages };
}

function compactThreadTaskSummary(task) {
  return {
    id: task.id,
    context_id: task.context_id,
    parent_task_id: task.parent_task_id ?? null,
    from_node: task.from_node || "",
    mine: Boolean(task.mine),
    to_agent_id: task.to_agent_id || "",
    title: task.title || "",
    state: task.state,
    receipt_quality: task.receipt_quality ?? null,
    ...(task.receipt_schema_validation ? { receipt_schema_validation: task.receipt_schema_validation } : {}),
    deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
    summary: String(task.receipt?.summary || task.receipt?.text || "").slice(0, 240),
    created_at: task.created_at,
    updated_at: task.updated_at,
    completed_at: task.completed_at ?? null,
  };
}

function inspectTaskView(ctx, args) {
  const taskId = String(args.task_id || "").trim();
  if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
  const detail = ctx.taskService.getTaskDetail(taskId);
  if (!detail) throw makeToolError("任务不存在", "not_found", 404);
  if (!actorCanReadTask(ctx.rawActor, detail, ctx.store)) {
    throw makeToolError("无权查看该任务", "forbidden", 403);
  }
  const actorId = readerActorId(ctx);
  const taggedRaw = tagTaskMine(detail, actorId);
  const tagged = deduplicateTaskMessages(taggedRaw);
  const failure = tagged.failure || presentTaskFailure(tagged);
  const run = detail.run_id
    ? ctx.store.getWorkflowRun(detail.run_id)
    : (typeof ctx.store.getLatestWorkflowRunByContext === "function"
      ? ctx.store.getLatestWorkflowRunByContext(detail.context_id)
      : null);
  const rawMessages = Array.isArray(taggedRaw.messages) ? taggedRaw.messages : [];
  const approvals = rawMessages.filter((msg) => INSPECT_APPROVAL_KINDS.has(msg.kind));
  const subtasks = listReadableTasks(ctx, { parent_task_id: taskId, limit: 200 })
    .map((task) => deduplicateTaskMessages(tagTaskMine(task, actorId)));
  const recentPack = typeof ctx.store.listRecentTaskActivities === "function"
    ? ctx.store.listRecentTaskActivities(detail.id, { limit: 8 })
    : { items: [], total: 0 };
  const recentActivities = (Array.isArray(recentPack?.items) ? recentPack.items : []).map((act) => {
    const presented = presentTaskActivity(act);
    const rawBody = typeof presented?.body === "string" ? presented.body : String(presented?.body ?? "");
    return {
      id: Number(presented?.id ?? 0),
      kind: String(presented?.kind || ""),
      source_type: String(presented?.source_type || ""),
      body: truncateWithoutSplittingRedacted(rawBody, 200),
      created_at: String(presented?.created_at || ""),
    };
  });
  const activityCount = Math.max(0, Number(recentPack?.total || 0));
  return withFromNodeName({
    ok: true,
    view: "task",
    from_node: tagged.from_node,
    mine: tagged.mine,
    state: tagged.state,
    receipt_quality: evaluateReceiptQuality(tagged),
    ...(tagged.receipt_schema_validation ? { receipt_schema_validation: tagged.receipt_schema_validation } : {}),
    ...(failure ? { failure, next_action_hint: failure.leader_hint } : {}),
    receipt_text: String(tagged.receipt?.text || tagged.receipt?.summary || ""),
    attachments: collectTaskAttachments(tagged),
    deliverables: collectTaskDeliverables(tagged),
    workflow_run: summarizeWorkflowRun(run),
    task: tagged,
    approvals,
    subtasks,
    recent_activities: recentActivities,
    activity_count: activityCount,
  }, ctx.store);
}

function inspectContextView(ctx, args) {
  const thread = readThreadForActor(ctx, args.context_id);
  if (!thread) throw makeToolError("Thread 不存在", "not_found", 404);
  const annotated = annotateThreadView(thread, readerActorId(ctx), { includeMessages: true, actor: ctx.rawActor });
  const timeline = buildContextTimeline(annotated);
  const detailedTasks = (annotated.tasks || []).map(deduplicateTaskMessages);
  const summaryTasks = detailedTasks.map(compactThreadTaskSummary);
  return {
    ok: true,
    view: "context",
    thread: { ...annotated, tasks: summaryTasks },
    tasks: detailedTasks,
    timeline,
  };
}

function inspectWorkflowView(ctx, args) {
  const rawRunId = String(args.run_id || "").trim();
  const rawCtxId = String(args.context_id || "").trim();
  const rawId = String(args.id || "").trim();
  const runId = rawRunId || (rawId && !rawId.startsWith("ctx_") ? rawId : "");
  const ctxId = rawCtxId || (rawId && rawId.startsWith("ctx_") ? rawId : "");
  if (!runId && !ctxId) {
    throw makeToolError("请提供 id、run_id 或 context_id", "missing_id", 400);
  }
  const run = runId
    ? ctx.store.getWorkflowRun(runId)
    : ctx.store.getLatestWorkflowRunByContext(ctxId);
  if (!run) throw makeToolError("协作流程不存在", "not_found", 404);
  const isLeaderOrController =
    ctx.actorKind === "controller" || (ctx.actorKind === "agent" && ctx.role === "leader");
  const canReadScheduleRun = Boolean(run.schedule_id && isLeaderOrController);
  if (run.from_node !== ctx.agentId && !canReadScheduleRun) {
    throw makeToolError("无权查看其他发起方的协作流程", "forbidden", 403);
  }
  const tasks = ctx.store
    .listTasks({ run_id: run.id, order: "asc", limit: 200 })
    .filter((t) => actorCanReadTask(ctx.rawActor, t, ctx.store));
  const curStepIdx = Number(run.current_step_index ?? 0);
  const curStepState = run.step_states?.[curStepIdx];
  let nextActionHint = "";
  if (run.status === "waiting_confirm") {
    nextActionHint = "当前停在人工确认卡点，请提醒机主回到控制台确认通过、提交当前步修改或终止协作（通知仅提供入口，不能直接放行）";
  } else if (run.status === "paused_error") {
    nextActionHint = curStepState?.gate_blocked
      ? "当前检查关卡未收到明确 flow_action（continue/stop）放行判定，已暂停拦截后续步骤；请提醒机主在控制台重跑本步、跳过继续或终止流程"
      : "当前步骤执行异常暂停，请提醒机主在控制台重试失败项、跳过继续或终止流程";
  } else if (run.status === "completed" && Array.isArray(run.step_states) && run.step_states.some((s) => s?.status === "skipped")) {
    nextActionHint = "检查关卡已判定无需继续，本轮已提前完成并跳过后续步骤";
  }
  return withFromNodeName({
    ok: true,
    view: "workflow",
    run,
    workflow_run: run,
    tasks,
    ...(nextActionHint ? { next_action_hint: nextActionHint } : {}),
  }, ctx.store);
}


export async function executeMcpTool(toolName, rawArgs, ctx) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { store, taskService, broker, formatAgentsPublicList, signal } = ctx;

  assertMcpToolAccess(toolName, ctx, makeToolError);

  if (toolName === "a2a_register") {
    const requestedId = String(args.id || "").trim();
    if (requestedId && requestedId !== ctx.agentId) {
      throw makeToolError(`禁止冒充其他 Agent (${requestedId})`, "impersonation_forbidden", 403);
    }
    const targetId = ctx.agentId;
    if (!targetId) {
      throw makeToolError("当前 OAuth 凭据未绑定有效 Agent", "missing_id", 400);
    }
    const existing = store.getAgent(targetId);
    if (!existing) {
      throw makeToolError(`Agent (${targetId}) 尚未在 Hub 创建，请先在控制台添加`, "not_found", 404);
    }
    const patch = {};
    if (args.name) patch.name = String(args.name).trim();
    if (args.summary !== undefined) patch.summary = String(args.summary).trim();
    if (Array.isArray(args.tools)) patch.tools = args.tools.map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(args.models)) patch.models = args.models;
    if (Array.isArray(args.model_catalog)) patch.model_catalog = args.model_catalog;
    if (args.capabilities_reported !== undefined) patch.capabilities_reported = Boolean(args.capabilities_reported);
    if (Array.isArray(args.runtime_modes)) patch.runtime_modes = args.runtime_modes;
    if (Array.isArray(args.constraints)) patch.constraints = args.constraints;
    // SSOT 边界：a2a_register 仅上报能力名片与本地默认观测事实（detected_model / detected_thinking），
    // 绝不覆写机主在中台配置的 default_model / default_thinking。
    let reportedDetectedModel;
    if (args.detected_model !== undefined) {
      if (!isValidModelInput(args.detected_model)) {
        throw makeToolError(`非法模型参数: ${String(args.detected_model).slice(0, 40)}`, "invalid_model", 400);
      }
      reportedDetectedModel = String(args.detected_model).trim();
    }
    if (args.default_model !== undefined) {
      if (!isValidModelInput(args.default_model)) {
        throw makeToolError(`非法模型参数: ${String(args.default_model).slice(0, 40)}`, "invalid_model", 400);
      }
      const normModel = String(args.default_model).trim();
      if (reportedDetectedModel === undefined && normModel) reportedDetectedModel = normModel;
    }
    if (reportedDetectedModel !== undefined) {
      patch.detected_model = reportedDetectedModel;
    }

    let reportedDetectedThinking;
    if (args.detected_thinking !== undefined) {
      reportedDetectedThinking = normalizeThinkingLevel(args.detected_thinking, { strict: true });
    }
    if (args.default_thinking !== undefined) {
      const normThinking = normalizeThinkingLevel(args.default_thinking, { strict: true });
      if (reportedDetectedThinking === undefined && normThinking) reportedDetectedThinking = normThinking;
    }
    if (reportedDetectedThinking !== undefined) {
      const nextMeta = { ...(existing.metadata || {}) };
      if (reportedDetectedThinking) nextMeta.detected_thinking = reportedDetectedThinking;
      else delete nextMeta.detected_thinking;
      patch.metadata = nextMeta;
    }
    if (Array.isArray(args.thinking_levels)) {
      patch.thinking_levels = normalizeThinkingLevelsList(args.thinking_levels);
    }

    store.updateAgent(targetId, patch);
    store.touchAgentSeen(targetId, Date.now(), 0);
    const updated = store.getAgent(targetId);
    return {
      ok: true,
      agent_id: updated.id,
      name: updated.name,
      role: updated.role,
      summary: updated.summary,
      skills: updated.skills,
      models: updated.models || [],
      capabilities_reported: Boolean(updated.capabilities_reported),
      model_catalog: updated.model_catalog || [],
      runtime_modes: updated.runtime_modes || [],
      constraints: updated.constraints || [],
      default_model: updated.default_model || "",
      detected_model: updated.detected_model || "",
      default_thinking: updated.default_thinking || "",
      detected_thinking: String(updated.metadata?.detected_thinking || ""),
      thinking_levels: Array.isArray(updated.thinking_levels) ? updated.thinking_levels : [],
      online: true,
      muted_schedules: store.listMutedScheduleIds(targetId),
    };
  }

  if (toolName === "a2a_list_agents") {
    touchActorSeen(store, ctx);
    const allAgents = typeof formatAgentsPublicList === "function"
      ? formatAgentsPublicList(ctx.rawActor)
      : store.listAgents();
    const onlyEnabled = Boolean(args.only_enabled);
    const agents = onlyEnabled ? allAgents.filter((a) => a.enabled) : allAgents;
    return {
      ok: true,
      count: agents.length,
      agents,
    };
  }

  if (toolName === "a2a_dispatch_task") {
    const fromNode = ctx.agentId;
    touchActorSeen(store, ctx, fromNode);

    const hasCoordinator = isCoordinatorRequested(args.coordinator);
    const idempotencyKey = String(args.idempotency_key || "").trim();
    const relayFromTaskId = String(args.relay_from_task_id || "").trim();

    let dispatched;
    if (relayFromTaskId) {
      if (hasCoordinator) {
        throw makeToolError("负责人异步协作不可与 relay_from_task_id 同时使用", "coordinator_incompatible_with_relay", 400);
      }
      if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
      const idemScope = `relay_mcp:${fromNode}`;
      const relayPayload = {
        relayFromTaskId,
        to: args.to,
        title: args.title || "",
        instruction: args.input_text ?? args.instruction ?? "",
        summarizeBy: args.summarize_by || "",
        summarizePrompt: args.summarize_prompt || "",
        summarizeModel: args.summarize_model || "",
        summarizeThinkingLevel: args.summarize_thinking_level ?? "",
        summarizeWorkspace: args.summarize_workspace ?? "",
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        priority: args.priority ?? null,
        model: args.model || "",
        thinkingLevel: args.thinking_level ?? "",
        workspace: args.workspace ?? "",
        timeoutSec: args.timeout_sec ?? null,
        maxRetries: args.max_retries ?? null,
      };
      const idemHash = idempotencyKey ? computeIdempotencyHash(relayPayload) : "";
      dispatched = store.transaction(() => {
        const cachedRelay = readIdempotencyWithHash(store, idemScope, idempotencyKey, idemHash);
        if (cachedRelay) return cachedRelay;
        const res = ctx.workflowService.relayFromTask(relayFromTaskId, {
          fromNode,
          to: args.to,
          title: args.title || "",
          instruction: args.input_text ?? args.instruction ?? "",
          summarizeBy: args.summarize_by || "",
          summarizePrompt: args.summarize_prompt || "",
          summarizeModel: args.summarize_model || "",
          summarizeThinkingLevel: args.summarize_thinking_level ?? "",
          summarizeWorkspace: args.summarize_workspace ?? "",
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          priority: args.priority,
          model: args.model || "",
          thinkingLevel: args.thinking_level ?? "",
          workspace: args.workspace ?? "",
          ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
          ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
        });
        if (idempotencyKey) saveIdempotencyWithHash(store, idemScope, idempotencyKey, idemHash, res);
        return res;
      });
    } else {
      const rawTo = Array.isArray(args.to) ? args.to : args.to ? [args.to] : [];
      const uniqTo = [...new Set(rawTo.map((x) => String(x || "").trim()).filter(Boolean))];
      const summarizeBy = String(args.summarize_by || "").trim();

      if (summarizeBy && hasCoordinator) {
        throw makeToolError("负责人异步协作不可与 summarize_by 同时使用", "coordinator_incompatible_with_summarize", 400);
      }
      if (summarizeBy && uniqTo.length < 2) {
        throw makeToolError("使用 summarize_by 自动汇总至少需要 2 位执行 Agent", "summarize_requires_multiple_targets", 400);
      }

      if (args.params !== undefined && (args.params === null || typeof args.params !== "object" || Array.isArray(args.params))) {
        throw makeToolError("params 必须是 JSON 对象", "invalid_params", 400);
      }
      const dispatchParams = args.params && typeof args.params === "object" ? { ...args.params } : {};
      if (dispatchParams.inputs !== undefined && (dispatchParams.inputs === null || typeof dispatchParams.inputs !== "object" || Array.isArray(dispatchParams.inputs))) {
        throw makeToolError("params.inputs 必须是 JSON 对象", "invalid_script_input", 400);
      }
      if (args.inputs !== undefined) {
        if (args.inputs === null || typeof args.inputs !== "object" || Array.isArray(args.inputs)) {
          throw makeToolError("inputs 必须是 JSON 对象", "invalid_script_input", 400);
        }
        const baseInputs = dispatchParams.inputs && typeof dispatchParams.inputs === "object" ? dispatchParams.inputs : {};
        dispatchParams.inputs = { ...baseInputs, ...args.inputs };
      }

      if (ctx.workflowService && summarizeBy && uniqTo.length >= 2) {
        dispatched = ctx.workflowService.startParallelSummarize({
          fromNode,
          to: uniqTo,
          summarizeBy,
          summarizePrompt: args.summarize_prompt || "",
          summarizeModel: args.summarize_model || "",
          summarizeThinkingLevel: args.summarize_thinking_level ?? "",
          summarizeWorkspace: args.summarize_workspace ?? "",
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          params: dispatchParams,
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          contextId: args.context_id || "",
          priority: args.priority,
          model: args.model || "",
          thinkingLevel: args.thinking_level ?? "",
          workspace: args.workspace ?? "",
          isolation: args.isolation ?? "",
          baseRef: args.base_ref ?? "",
          receiptSchema: args.receipt_schema ?? null,
          idempotencyKey,
          ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
          ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
        });
      } else {
        dispatched = taskService.dispatchTasks({
          fromNode,
          to: args.to,
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          contextId: args.context_id || "",
          parentTaskId: args.parent_task_id || null,
          claimToken: args.claim_token ?? args.parent_claim_token ?? null,
          triggeredByActivityId: args.triggered_by_activity_id ?? null,
          notifyOnComplete: args.notify_on_complete,
          coordinator: args.coordinator ?? null,
          summarizeBy,
          idempotencyKey,
          priority: args.priority,
          model: args.model || "",
          thinkingLevel: args.thinking_level ?? "",
          workspace: args.workspace ?? "",
          isolation: args.isolation ?? "",
          baseRef: args.base_ref ?? "",
          receiptSchema: args.receipt_schema ?? dispatchParams.receipt_schema ?? null,
          params: dispatchParams,
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
          ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
        });
      }
    }

    const warnings = buildDispatchWarnings({ tasks: dispatched.tasks, store, broker, wakeChannels: ctx.wakeChannels || null });

    const maxWait = Number(ctx.maxWaitSec) > 0 ? Number(ctx.maxWaitSec) : MAX_MCP_WAIT_SEC;
    const waitSec = clampWaitSec(args.wait_sec, maxWait);
    if (waitSec > 0 && broker) {
      const taskIds = (dispatched.tasks || []).map((t) => t.id);
      const wfId = dispatched.workflow_run?.id || "";

      const computeProgress = () => {
        if (wfId) {
          const wf = store.getWorkflowRun(wfId);
          const total = Array.isArray(wf?.steps) && wf.steps.length ? wf.steps.length : 1;
          const done = Array.isArray(wf?.step_states)
            ? wf.step_states.filter((s) => s?.status === "completed").length
            : 0;
          const curIdx = Number(wf?.current_step_index ?? 0);
          const curName = wf?.steps?.[curIdx]?.name || "";
          const settled = Boolean(wf && ["completed", "waiting_confirm", "paused_error", "canceled"].includes(wf.status));
          return {
            settled,
            progress: settled && wf?.status === "completed" ? total : done,
            total,
            message: wf
              ? `协作流程 ${done}/${total} 步（${curName || wf.status}）`
              : "等待协作流程执行...",
          };
        }
        const latest = taskIds.map((id) => store.getTask(id)).filter(Boolean);
        const total = latest.length || 1;
        const doneCount = latest.filter(
          (t) => TERMINAL_STATES.has(t.state) || t.state === "input-required" || t.state === "auth-required"
        ).length;
        const workingCount = latest.filter((t) => t.state === "working").length;
        return {
          settled: latest.length > 0 && doneCount === latest.length,
          progress: doneCount,
          total,
          message: `已完成 ${doneCount}/${total}，执行中 ${workingCount}`,
        };
      };

      await waitForBrokerCondition({
        broker,
        agentId: fromNode,
        waitSec,
        signal,
        onProgress: ctx.onProgress,
        evaluate: computeProgress,
        onWake: () => touchActorSeen(store, ctx, fromNode),
      });

      const sourceTasks = wfId
        ? store.listTasks({ run_id: wfId, order: "asc", limit: 200 })
        : dispatched.tasks;
      const refreshedTasks = (sourceTasks?.length ? sourceTasks : dispatched.tasks)
        .map((t) => taskService.getTaskDetail(t.id, { includeContextHistory: false }));
      return withFromNodeName({
        ok: true,
        context_id: dispatched.context_id,
        from_node: fromNode,
        tasks: refreshedTasks,
        ...(wfId ? { workflow_run: store.getWorkflowRun(wfId) } : {}),
        ...(dispatched.coordinator ? { coordinator: dispatched.coordinator } : {}),
        ...(dispatched.relayed_from ? { relayed_from: dispatched.relayed_from } : {}),
        ...(dispatched.dropped_attachments !== undefined ? { dropped_attachments: dispatched.dropped_attachments } : {}),
        ...(dispatched.dropped_attachment_names ? { dropped_attachment_names: dispatched.dropped_attachment_names } : {}),
        ...(dispatched.idempotent ? { idempotent: true } : {}),
        ...(warnings.length ? { warnings } : {}),
      }, store);
    }

    return withFromNodeName({
      ok: true,
      from_node: fromNode,
      ...dispatched,
      ...(warnings.length ? { warnings } : {}),
    }, store);
  }

  if (toolName === "a2a_start_workflow") {
    if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
    assertNoLegacyWorkflowArgs(args);
    if (!Array.isArray(args.steps) || args.steps.length === 0) {
      throw makeToolError("请通过 steps 提供至少 1 个显式步骤", "missing_steps", 400);
    }
    const fromNode = ctx.agentId;
    touchActorSeen(store, ctx, fromNode);

    const resRun = ctx.workflowService.startRun({
      fromNode,
      title: args.title || "",
      goalText: args.goal_text || "",
      steps: args.steps,
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
      contextId: args.context_id || "",
      thinkingLevel: args.thinking_level ?? "",
      workspace: args.workspace ?? "",
      ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
      ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
    });
    const hasConfirmGate = Boolean(resRun.workflow_run?.steps?.some((s) => s.confirm_after));
    return {
      ok: true,
      ...resRun,
      ...(hasConfirmGate
        ? { confirm_hint: "此流程包含人工确认卡点，到达卡点后将暂停等待机主回到控制台确认通过、提交当前步修改或终止协作；通知仅提供入口，不能直接放行。" }
        : {}),
    };
  }

  if (toolName === "a2a_list_threads") {
    const scope = String(args.scope || "all").trim().toLowerCase();
    if (scope !== "all" && scope !== "mine") {
      throw makeToolError("scope 只能是 all 或 mine", "invalid_scope", 400);
    }
    const query = args.query !== undefined && args.query !== null ? String(args.query).trim() : "";
    const rawLimit = args.limit === undefined || args.limit === null || args.limit === "" ? 20 : Number(args.limit);
    if (!Number.isFinite(rawLimit)) throw makeToolError("limit 必须是数字", "invalid_limit", 400);
    const actorId = readerActorId(ctx);
    if (query) {
      // 检索路径严格只读：不刷 last_seen，不推进任何水位（watermarks）。
      const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 50);
      const results = taskService.searchThreads({
        query,
        visibleTo: scope === "mine" ? actorId : null,
        actorId,
        limit,
      });
      return {
        ok: true,
        query,
        scope,
        count: results.length,
        results,
      };
    }
    touchActorSeen(store, ctx);
    const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 100);
    const state = String(args.state || "").trim();
    const cursor = args.cursor !== undefined && args.cursor !== null ? String(args.cursor).trim() : "";
    const titleContains = args.title_contains !== undefined && args.title_contains !== null ? String(args.title_contains) : "";
    // scope=mine 传 visibleTo；scope=all 对 Leader 只读全局。两条路径都不写 watermarks。
    const paged = taskService.listThreadsPage({
      limit,
      visibleTo: scope === "mine" ? actorId : null,
      state: state || null,
      includeTasks: "summary",
      cursor: cursor || null,
      titleContains,
    });
    const threads = paged.threads.map((thread) => annotateThreadView(thread, actorId, { actor: ctx.rawActor }));
    return { ok: true, scope, count: threads.length, threads, next_cursor: paged.next_cursor };
  }

  if (toolName === "a2a_get_thread") {
    touchActorSeen(store, ctx);
    const includeMessages = args.include_messages !== false;
    const thread = readThreadForActor(ctx, args.context_id);
    if (!thread) throw makeToolError("Thread 不存在", "not_found", 404);
    const allTasks = thread.tasks || [];
    const totalTasks = allTasks.length;

    const parseOptionalNonNegInt = (val, fieldName) => {
      if (val === undefined || val === null || val === "") return null;
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0 || Math.trunc(n) !== n) {
        throw makeToolError(`${fieldName} 必须是非负整数`, `invalid_${fieldName}`, 400);
      }
      return Math.trunc(n);
    };

    const afterIndex = parseOptionalNonNegInt(args.after_index, "after_index");
    const beforeIndex = parseOptionalNonNegInt(args.before_index, "before_index");
    let pageLimit = null;
    if (args.limit !== undefined && args.limit !== null && args.limit !== "") {
      const n = Number(args.limit);
      if (!Number.isFinite(n) || n < 1) throw makeToolError("limit 必须是 1-200 的整数", "invalid_limit", 400);
      pageLimit = Math.min(Math.max(Math.trunc(n), 1), 200);
    }
    let maxChars = null;
    if (args.max_chars_per_item !== undefined && args.max_chars_per_item !== null && args.max_chars_per_item !== "") {
      const n = Number(args.max_chars_per_item);
      if (!Number.isFinite(n) || n < 1) throw makeToolError("max_chars_per_item 必须是正整数", "invalid_max_chars_per_item", 400);
      maxChars = Math.trunc(n);
    }

    // 统一决定单条任务的主文本源，确保列表截断与 item_task_id 续读严格基于同一字段。
    const resolvePrimaryTaskText = (task) => {
      if (task?.receipt && typeof task.receipt.text === "string" && task.receipt.text.length > 0) {
        return { field: "receipt.text", text: task.receipt.text };
      }
      if (task?.receipt && typeof task.receipt.summary === "string" && task.receipt.summary.length > 0) {
        return { field: "receipt.summary", text: task.receipt.summary };
      }
      if (typeof task?.input_text === "string" && task.input_text.length > 0) {
        return { field: "input_text", text: task.input_text };
      }
      return { field: "none", text: "" };
    };

    const itemTaskId = String(args.item_task_id || "").trim();
    let itemChunk;
    if (itemTaskId) {
      const targetTask = allTasks.find((t) => t.id === itemTaskId);
      if (!targetTask) throw makeToolError(`任务 ${itemTaskId} 不在此线程中`, "task_not_found", 404);
      const offset = parseOptionalNonNegInt(args.text_offset, "text_offset") ?? 0;
      const chunkSize = maxChars || 4000;
      const { text: fullText } = resolvePrimaryTaskText(targetTask);
      const slice = fullText.slice(offset, offset + chunkSize);
      const nextOffset = offset + slice.length;
      const truncated = nextOffset < fullText.length;
      itemChunk = {
        task_id: targetTask.id,
        offset,
        next_offset: truncated ? nextOffset : null,
        total_chars: fullText.length,
        truncated,
        text: slice,
      };
    }

    const minIdx = afterIndex !== null ? afterIndex + 1 : 0;
    const maxExclusive = beforeIndex !== null ? Math.min(beforeIndex, totalTasks) : totalTasks;
    let sliced = [];
    let startIndex = null;
    let endIndex = null;
    if (minIdx < maxExclusive) {
      let start = minIdx;
      let end = maxExclusive;
      if (pageLimit !== null) {
        if (beforeIndex !== null && afterIndex === null) {
          start = Math.max(minIdx, maxExclusive - pageLimit);
          end = maxExclusive;
        } else {
          start = minIdx;
          end = Math.min(maxExclusive, start + pageLimit);
        }
      }
      sliced = allTasks.slice(start, end);
      if (sliced.length > 0) {
        startIndex = start;
        endIndex = start + sliced.length - 1;
      }
    }

    const truncateTaskItem = (task) => {
      if (!maxChars) return task;
      let next = { ...task };
      const primary = resolvePrimaryTaskText(next);
      if (primary.text.length > maxChars) {
        const totalChars = primary.text.length;
        if (primary.field === "receipt.text") {
          next.receipt = { ...next.receipt, text: primary.text.slice(0, maxChars) };
        } else if (primary.field === "receipt.summary") {
          next.receipt = { ...next.receipt, summary: primary.text.slice(0, maxChars) };
        } else if (primary.field === "input_text") {
          next.input_text = primary.text.slice(0, maxChars);
        }
        next.text_truncated = true;
        next.next_text_offset = maxChars;
        next.total_text_chars = totalChars;
      }
      if (includeMessages && Array.isArray(next.messages)) {
        next.messages = next.messages.map((m) => {
          if (!m || typeof m !== "object") return m;
          let copy = m;
          if (typeof m.body === "string" && m.body.length > maxChars) {
            copy = { ...copy, body: m.body.slice(0, maxChars), body_truncated: true, total_body_chars: m.body.length };
          }
          if (copy.data && typeof copy.data.text === "string" && copy.data.text.length > maxChars) {
            copy = { ...copy, data: { ...copy.data, text: copy.data.text.slice(0, maxChars) } };
          }
          return copy;
        });
      }
      return next;
    };

    const pagedTasks = sliced.map(truncateTaskItem);
    const annotated = annotateThreadView(
      { ...thread, tasks: pagedTasks },
      readerActorId(ctx),
      { includeMessages, actor: ctx.rawActor }
    );
    const page = {
      total_tasks: totalTasks,
      returned_count: pagedTasks.length,
      start_index: startIndex,
      end_index: endIndex,
      has_more_before: startIndex !== null ? startIndex > 0 : minIdx > 0 && totalTasks > 0,
      has_more_after: endIndex !== null ? endIndex < totalTasks - 1 : maxExclusive < totalTasks,
    };

    return {
      ok: true,
      thread: annotated,
      page,
      ...(itemChunk ? { item_chunk: itemChunk } : {}),
    };
  }

  if (toolName === "a2a_inspect") {
    const view = String(args.view || "overview").trim().toLowerCase() || "overview";
    if (view === "overview") return inspectOverview(ctx);
    if (view === "task") return inspectTaskView(ctx, args);
    if (view === "context") return inspectContextView(ctx, args);
    if (view === "workflow") return inspectWorkflowView(ctx, args);
    if (view === "schedule_hook") return inspectScheduleHookView(ctx, args);
    throw makeToolError("view 只能是 overview、task、context、workflow 或 schedule_hook", "invalid_view", 400);
  }

  if (toolName === "a2a_check_updates") {
    if (ctx.agentId && ctx.agentId !== "owner" && ctx.actorKind !== "controller") {
      ctx.wakeChannels?.onAgentSeen?.(ctx.agentId);
    }
    // context_id 与 a2a_get_thread 用同一套只读校验，禁止无条件 getThread()。
    // 校验放在水位读写之前：无权时直接拒绝，不借这次调用推进任何 Leader 的水位。
    // 线程不存在时返回 thread: null，并且不确认、不推进调用者自己的水位，
    // 避免写错的 context_id 把尚未阅读的回执标成已消费。更新列表仍返回。
    let sideThread;
    let threadMissing = false;
    if (args.context_id) {
      sideThread = readThreadForActor(ctx, args.context_id);
      threadMissing = !sideThread;
    }
    const leaderId = ctx.agentId;
    touchActorSeen(store, ctx, leaderId);

    const hasAck = !threadMissing && args.ack_seq !== undefined && args.ack_seq !== null && args.ack_seq !== "";
    // 传入 ack_seq 时默认不预推进本次新回执水位（实现至少投递一次）；未传时保持旧默认 advance=true 兼容存量客户端
    const advance = threadMissing
      ? false
      : (args.advance !== undefined ? Boolean(args.advance) : !hasAck);
    const updOpts = {
      sinceSeq: args.since_seq,
      advance,
      ackSeq: hasAck ? args.ack_seq : null,
      full: Boolean(args.full),
      includeWorking: Boolean(args.include_working),
    };
    let resUpd = taskService.getLeaderUpdates(leaderId, updOpts);
    const hasCustomSinceSeq =
      args.since_seq !== undefined && args.since_seq !== null && String(args.since_seq).trim() !== "";
    const callerGrantId = ctx.rawActor?.oauthGrantId || "";
    ctx.mcpEvents?.onLeaderUpdatesConsumed?.(leaderId, {
      grantId: callerGrantId,
      seenSeq: resUpd.next_seq,
      watermark: resUpd.watermark,
      hasCustomSinceSeq,
    });

    const maxWait = Number(ctx.maxWaitSec) > 0 ? Number(ctx.maxWaitSec) : MAX_MCP_WAIT_SEC;
    const waitSec = clampWaitSec(args.wait_sec, maxWait);
    if (resUpd.updates.length === 0 && waitSec > 0 && broker) {
      await waitForBrokerCondition({
        broker,
        agentId: leaderId,
        waitSec,
        signal,
        onProgress: ctx.onProgress,
        evaluate: () => ({
          settled: resUpd.updates.length > 0,
          progress: resUpd.updates.length > 0 ? 1 : 0,
          total: 1,
          message: resUpd.updates.length > 0 ? `收到 ${resUpd.updates.length} 条回执` : "等待任务增量回执...",
        }),
        onWake: () => {
          touchActorSeen(store, ctx, leaderId);
          resUpd = taskService.getLeaderUpdates(leaderId, { ...updOpts, ackSeq: null });
          ctx.mcpEvents?.onLeaderUpdatesConsumed?.(leaderId, {
            grantId: callerGrantId,
            seenSeq: resUpd.next_seq,
            watermark: resUpd.watermark,
            hasCustomSinceSeq,
          });
        },
      });
    }

    const out = { ok: true, ...resUpd };
    if (args.context_id) {
      out.thread = sideThread
        ? annotateThreadView(sideThread, readerActorId(ctx), { actor: ctx.rawActor })
        : null;
    }
    return out;
  }

  if (toolName === "a2a_reply_task") {
    const taskId = String(args.task_id || "").trim();
    const contextIdInput = String(args.context_id || "").trim();
    const requestId = String(args.request_id || "").trim();
    const idempotencyKey = String(args.idempotency_key || "").trim();
    const action = String(args.action || "reply").trim().toLowerCase();
    const fromNode = ctx.agentId;

    if (action === "steer_task") {
      if (!taskId) throw makeToolError("action=steer_task 必须提供 task_id", "missing_task_id", 400);
      const targetTask = store.getTask(taskId);
      if (!targetTask) throw makeToolError("任务不存在", "not_found", 404);
      if (!actorCanControlTaskAsSender(ctx.rawActor, targetTask)) {
        throw makeToolError("仅机主或任务发起方可对运行中任务纠偏", "forbidden", 403);
      }
      const note = String(args.note ?? args.body ?? args.reason ?? "").trim();
      const res = taskService.steerTask(taskId, {
        fromNode,
        text: note,
        actor: ctx.rawActor,
        idempotencyKey,
      });
      return { ok: true, action: "steer_task", ...res };
    }

    if (action === "instruct") {
      if (!taskId) throw makeToolError("action=instruct 必须提供 task_id", "missing_task_id", 400);
      const targetTask = store.getTask(taskId);
      if (!targetTask) throw makeToolError("任务不存在", "not_found", 404);
      if (!actorCanControlTaskAsSender(ctx.rawActor, targetTask)) {
        throw makeToolError("仅机主或任务发起方可向运行中任务发送指示", "forbidden", 403);
      }
      const note = String(args.note ?? args.body ?? args.reason ?? "").trim();
      const res = taskService.sendTaskInstruction(taskId, {
        fromNode,
        text: note,
        actor: ctx.rawActor,
        idempotencyKey,
      });
      return { ok: true, action: "instruct", ...res };
    }

    if (action === "steer" || action === "stop" || action === "continue") {
      const coordSvc = taskService.coordinatorService;
      if (!coordSvc) throw makeToolError("CoordinatorService 未就绪", "no_coordinator_service", 500);
      let resolvedContextId = contextIdInput;
      let resolvedRootTaskId = null;
      if (taskId) {
        const targetTask = store.getTask(taskId);
        if (!targetTask) throw makeToolError("任务不存在", "not_found", 404);
        if (!actorCanControlTaskAsSender(ctx.rawActor, targetTask)) {
          throw makeToolError("仅机主或任务发起方可操作该协作链", "forbidden", 403);
        }
        resolvedContextId = resolvedContextId || targetTask.context_id;
        if (targetTask.params?.coordinator?.enabled) {
          resolvedRootTaskId = targetTask.params.coordinator.root_task_id || targetTask.id;
        } else if (targetTask.params?._coord_subtask?.root_task_id) {
          resolvedRootTaskId = targetTask.params._coord_subtask.root_task_id;
        }
      }
      if (!resolvedContextId) {
        throw makeToolError("steer/stop/continue 需要提供 task_id 或 context_id", "missing_context_id", 400);
      }

      if (action === "steer") {
        const note = String(args.note ?? args.body ?? args.reason ?? "").trim();
        const res = coordSvc.steerCoordinator(resolvedContextId, {
          rootTaskId: resolvedRootTaskId,
          fromNode,
          note,
          actor: ctx.rawActor,
        });
        const rootTask = store.getTask(res.root_task_id);
        return { ...res, action: "steer", task: rootTask };
      }

      if (action === "stop") {
        const reason = String(args.reason ?? args.body ?? args.note ?? "").trim();
        const res = coordSvc.stopCoordinator(resolvedContextId, {
          rootTaskId: resolvedRootTaskId,
          fromNode,
          reason,
          actor: ctx.rawActor,
        });
        const rootTask = store.getTask(res.root_task_id);
        return { ...res, action: "stop", task: rootTask };
      }

      const instruction = String(args.note ?? args.body ?? args.reason ?? "").trim();
      let addRounds = args.add_rounds;
      let addSubtasks = args.add_subtasks;
      if (addRounds === undefined && args.max_rounds !== undefined) {
        const nMax = Number(args.max_rounds);
        if (!Number.isInteger(nMax) || nMax < 1) {
          throw makeToolError("max_rounds 必须是正整数", "invalid_coordinator_config", 400);
        }
        const targetRoot = coordSvc._findStopTargetRoot(resolvedContextId, resolvedRootTaskId);
        const curMax = Number(targetRoot?.params?.coordinator?.max_rounds || 8);
        addRounds = Math.max(1, Math.min(10, nMax - curMax));
      }
      if (addSubtasks === undefined && args.max_subtasks !== undefined) {
        const nMaxSub = Number(args.max_subtasks);
        if (!Number.isInteger(nMaxSub) || nMaxSub < 0) {
          throw makeToolError("max_subtasks 必须是非负整数", "invalid_coordinator_config", 400);
        }
        const targetRoot = coordSvc._findStopTargetRoot(resolvedContextId, resolvedRootTaskId);
        const curMaxSub = Number(targetRoot?.params?.coordinator?.max_subtasks || 12);
        addSubtasks = Math.max(0, Math.min(30, nMaxSub - curMaxSub));
      }
      const res = coordSvc.continueCoordinator(resolvedContextId, {
        rootTaskId: resolvedRootTaskId,
        fromNode,
        instruction,
        addRounds,
        addSubtasks,
        actor: ctx.rawActor,
      });
      return { ...res, action: "continue" };
    }

    if (action !== "reply" && action !== "cancel") {
      throw makeToolError(`不支持的 action: ${action}`, "invalid_action", 400);
    }

    const body = String(args.body ?? args.reason ?? args.note ?? "").trim();
    if (action === "reply" && !taskId && requestId) {
      if (!body) throw makeToolError("回复内容 body 不能为空", "missing_body", 400);
      const task = taskService.replyPendingRequest(requestId, {
        fromNode,
        body,
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        actor: ctx.rawActor,
        idempotencyKey,
      });
      return { ok: true, task };
    }

    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    if (!body && action === "reply") throw makeToolError("回复内容 body 不能为空", "missing_body", 400);

    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanControlTaskAsSender(ctx.rawActor, existing)) {
      throw makeToolError("仅机主或任务发起方可回复或取消该任务", "forbidden", 403);
    }

    if (action === "cancel") {
      const task = taskService.cancel(taskId, { fromNode, reason: body || "canceled via mcp" });
      return { ok: true, task };
    }
    const task = taskService.reply(taskId, {
      fromNode,
      body,
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
      requestId,
      idempotencyKey,
    });
    return { ok: true, task };
  }

  if (toolName === "a2a_poll_inbox") {
    const requestedId = String(args.agent_id || "").trim();
    if (requestedId && requestedId !== ctx.agentId) {
      throw makeToolError("无权检查其他 Agent 的收件箱", "forbidden", 403);
    }
    const targetId = ctx.agentId;
    if (!targetId) {
      throw makeToolError("当前 OAuth 凭据未绑定有效 Agent", "missing_agent_id", 400);
    }

    store.touchAgentSeen(targetId);
    ctx.wakeChannels?.onAgentSeen?.(targetId);
    let checked = taskService.checkAgentInbox(targetId);
    if (!checked) throw makeToolError(`Agent (${targetId}) 不存在`, "not_found", 404);
    const callerGrantId = ctx.rawActor?.oauthGrantId || "";
    ctx.mcpEvents?.onAgentInboxConsumed?.(targetId, { grantId: callerGrantId });

    const maxWait = Number(ctx.maxWaitSec) > 0 ? Number(ctx.maxWaitSec) : MAX_MCP_WAIT_SEC;
    const waitSec = clampWaitSec(args.wait_sec, maxWait);
    if (checked.pending_count === 0 && !checked.paused && waitSec > 0 && broker) {
      await waitForBrokerCondition({
        broker,
        agentId: targetId,
        waitSec,
        signal,
        onProgress: ctx.onProgress,
        evaluate: () => ({
          settled: checked.pending_count > 0 || Boolean(checked.paused),
          progress: checked.pending_count > 0 ? 1 : 0,
          total: 1,
          message: checked.pending_count > 0 ? `收到 ${checked.pending_count} 条待办` : "等待收件箱新任务...",
        }),
        onWake: () => {
          store.touchAgentSeen(targetId);
          ctx.wakeChannels?.onAgentSeen?.(targetId);
          checked = taskService.checkAgentInbox(targetId);
          if (checked) {
            ctx.mcpEvents?.onAgentInboxConsumed?.(targetId, { grantId: callerGrantId });
          }
        },
      });
    }

    if (args.auto_claim && checked.tasks?.length > 0) {
      try {
        const claimed = taskService.claimTaskById(checked.tasks[0].id, {
          claimant: targetId,
          allowedAgentIds: [targetId],
          grantId: callerGrantId,
        });
        const refreshed = taskService.checkAgentInbox(targetId);
        checked = {
          ...(refreshed || checked),
          claimed_task: claimed,
        };
      } catch {
        // 若并发被抢先认领则退回普通列表结果
      }
    }
    if (args.include_updates && ctx.role === "leader") {
      checked = {
        ...checked,
        leader_updates: taskService.getLeaderUpdates(targetId, { advance: false }),
      };
    }
    return checked;
  }

  if (toolName === "a2a_claim_task") {
    const taskId = String(args.task_id || "").trim();
    const targetId = ctx.agentId;
    const callerGrantId = ctx.rawActor?.oauthGrantId || "";

    if (taskId) {
      const existing = store.getTask(taskId);
      if (!existing) throw makeToolError("任务不存在", "not_found", 404);
      if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
        throw makeToolError("无权以执行方认领此任务", "forbidden", 403);
      }
      if (targetId) {
        store.touchAgentSeen(targetId);
        ctx.wakeChannels?.onAgentSeen?.(targetId);
      }
      const task = taskService.claimTaskById(taskId, {
        claimant: targetId,
        allowedAgentIds: [targetId],
        leaseSec: args.lease_sec,
        grantId: callerGrantId,
      });
      if (targetId) {
        ctx.mcpEvents?.onAgentInboxConsumed?.(targetId, { grantId: callerGrantId });
      }
      return { ok: true, task };
    }

    if (targetId) {
      store.touchAgentSeen(targetId);
      ctx.wakeChannels?.onAgentSeen?.(targetId);
    }
    const task = taskService.claimNext({
      agentIds: [targetId],
      claimant: targetId,
      leaseSec: args.lease_sec,
      grantId: callerGrantId,
    });
    if (targetId && task) {
      ctx.mcpEvents?.onAgentInboxConsumed?.(targetId, { grantId: callerGrantId });
    }
    return { ok: true, task };
  }

  if (toolName === "a2a_submit_receipt") {
    const taskId = String(args.task_id || "").trim();
    const status = String(args.status || "").trim().toLowerCase();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    if (!status) throw makeToolError("缺少 status", "missing_status", 400);

    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
      throw makeToolError("无权以执行方操作此任务", "forbidden", 403);
    }
    const actorId = ctx.agentId;
    const claimToken = args.claim_token ?? null;
    const hasDeclaredSchema = Boolean(existing.params?.receipt_schema && typeof existing.params.receipt_schema === "object");
    const isScalarData =
      args.data !== undefined && (args.data === null || typeof args.data !== "object");
    if (isScalarData && !((status === "completed" || status === "complete") && hasDeclaredSchema)) {
      throw makeToolError("未声明 receipt_schema 的任务 data 必须为对象", "invalid_params", 400);
    }

    if (status === "completed" || status === "complete") {
      const summary = String(args.summary || args.text || "").trim();
      const text = String(args.text || "").trim();
      const hasAtts = Array.isArray(args.attachments) && args.attachments.length > 0;
      const hasDelivs = Array.isArray(args.deliverables) && args.deliverables.length > 0;
      const hasData = Array.isArray(args.data)
        ? args.data.length > 0
        : hasDeclaredSchema && isScalarData
          ? true
          : Boolean(
              args.data && typeof args.data === "object" &&
              Object.values(args.data).some((v) => v !== undefined && v !== null && v !== "")
            );
      const hasTransfer = normalizeReceiptTransfer(args.transfer, { strict: false }) !== null;
      if (!summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) {
        throw makeToolError("status=completed 时请提供 summary 或 text", "missing_summary", 400);
      }
      const task = taskService.complete(taskId, {
        actorId,
        claimToken,
        summary: summary || text.slice(0, 200),
        text,
        data: args.data !== undefined ? args.data : {},
        transfer: args.transfer ?? null,
        deliverables: Array.isArray(args.deliverables) ? args.deliverables : [],
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        flowAction: args.flow_action !== undefined ? args.flow_action : args.flowAction,
        actor: ctx.rawActor,
        requireClaimTokenOnRetry: true,
      });
      const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
      return { ok: true, task, pending_inbox_count: pendingInboxCount };
    }

    if (status === "input-required" || status === "ask") {
      const prompt = String(args.prompt || args.text || args.summary || "").trim();
      const task = taskService.ask(taskId, {
        actorId,
        claimToken,
        prompt,
        actionSummary: String(args.action_summary || ""),
        diffPreview: String(args.diff_preview || ""),
        options: Array.isArray(args.options) ? args.options : [],
        actor: ctx.rawActor,
        requireClaimTokenOnRetry: true,
      });
      const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
      return { ok: true, task, pending_inbox_count: pendingInboxCount };
    }

    if (status === "auth-required" || status === "auth") {
      const reason = String(args.reason || args.prompt || args.summary || "").trim();
      const task = taskService.requestAuth(taskId, {
        actorId,
        claimToken,
        reason,
        commandPreview: String(args.command_preview || ""),
        riskLevel: "high",
        actionSummary: String(args.action_summary || ""),
        diffPreview: String(args.diff_preview || ""),
        actor: ctx.rawActor,
        requireClaimTokenOnRetry: true,
      });
      const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
      return { ok: true, task, pending_inbox_count: pendingInboxCount };
    }

    if (status === "failed" || status === "fail") {
      const errText = String(args.error || args.reason || args.summary || "execution_failed").trim();
      const task = taskService.fail(taskId, {
        actorId,
        claimToken,
        error: errText,
        retryable: Boolean(args.retryable),
        error_class: args.error_class,
        error_text: args.error_text,
        reset_at: args.reset_at,
        error_provider: args.error_provider,
        actual_model: args.actual_model,
        timezone: args.timezone,
        actor: ctx.rawActor,
        requireClaimTokenOnRetry: true,
      });
      const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
      return { ok: true, task, pending_inbox_count: pendingInboxCount };
    }

    if (status === "heartbeat") {
      const task = taskService.heartbeat(taskId, {
        actorId,
        claimToken,
        progress: args.progress || {},
        leaseSec: args.lease_sec,
        actor: ctx.rawActor,
        requireClaimTokenOnRetry: true,
      });
      return { ok: true, task };
    }

    throw makeToolError(`不支持的 status 动作: ${status}`, "invalid_status", 400);
  }

  if (toolName === "a2a_report") {
    const taskId = String(args.task_id || "").trim();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
      throw makeToolError("无权以执行方上报该任务动态", "forbidden", 403);
    }
    const res = taskService.reportActivity(taskId, {
      actorId: ctx.agentId,
      claimToken: args.claim_token ?? null,
      kind: args.kind || "progress",
      text: args.text ?? "",
      evidence: Array.isArray(args.evidence) ? args.evidence : [],
      dedupeKey: args.dedupe_key ?? "",
      ackInstructionIds: Array.isArray(args.ack_instruction_ids) ? args.ack_instruction_ids : [],
      actor: ctx.rawActor,
      requireClaimToken: false,
    });
    return {
      ok: true,
      activity_id: res.activity.id,
      activity: res.activity,
      deduplicated: res.deduplicated,
      pending_instructions: res.pending_instructions,
    };
  }

  if (toolName === "a2a_list_schedules") {
    assertSchedulesReady(ctx);
    // 严格只读：不调用 touchActorSeen / touchAgentSeen，也不推进任何水位
    const onlyAbnormal = Boolean(args.only_abnormal);
    if (!isLeaderOrControllerCtx(ctx)) {
      const rawList = ctx.schedules.listWithStatus(ctx.agentId, Date.now(), { driver: "edge" });
      const list = rawList
        .filter((s) => !onlyAbnormal || ["missed", "failing", "attention"].includes(s.health))
        .map(presentEdgeScheduleForMcp);
      return {
        ok: true,
        count: list.length,
        schedules: list,
        muted_schedules: store.listMutedScheduleIds(ctx.agentId),
      };
    }
    const agentId = resolveScheduleAgentId(args, { required: false });
    const driver = String(args.driver || "all").trim().toLowerCase();
    if (!["all", "hub", "edge"].includes(driver)) {
      throw makeToolError("driver 只能是 all、hub 或 edge", "invalid_driver", 400);
    }
    const rawList = ctx.schedules.listWithStatus(agentId || null);
    const list = rawList.filter((s) => {
      if (driver !== "all" && s.driver !== driver) return false;
      if (onlyAbnormal && !["missed", "failing", "attention"].includes(s.health)) return false;
      return true;
    });
    return {
      ok: true,
      count: list.length,
      schedules: list,
      ...(agentId ? { muted_schedules: store.listMutedScheduleIds(agentId) } : {}),
    };
  }

  if (toolName === "a2a_create_schedule") {
    assertSchedulesReady(ctx);
    touchActorSeen(store, ctx);

    // Worker 分支：严守白名单提取，强制 driver='edge' 与绑定自身 agent_id，严格执行方案 A。
    if (!isLeaderOrControllerCtx(ctx)) {
      const scheduleId = resolveScheduleId(args, { required: false }) || makeWorkerEdgeSlug(args.name);
      const body = { driver: "edge" };
      for (const k of WORKER_EDGE_WRITE_KEYS) {
        if (args[k] !== undefined) body[k] = args[k];
      }
      const resSch = ctx.schedules.upsertForAgent(ctx.agentId, scheduleId, body, {
        actor: ctx.rawActor,
        requireCadenceOnNew: true,
      });
      const savedId = resSch.schedule.id;
      const enriched =
        (ctx.schedules.listWithStatus(ctx.agentId, Date.now(), { driver: "edge" }) || []).find(
          (s) => s.id === savedId && s.agent_id === ctx.agentId
        ) || resSch.schedule;
      return {
        ok: true,
        schedule: presentEdgeScheduleForMcp(enriched),
        task: null,
      };
    }

    const rawAgentId = resolveScheduleAgentId(args, { required: false });
    const rawScheduleId = resolveScheduleId(args, { required: false });
    const requestedDriver =
      args.driver !== undefined && args.driver !== null && String(args.driver).trim() !== ""
        ? String(args.driver).trim().toLowerCase()
        : "";
    if (requestedDriver && !["hub", "edge"].includes(requestedDriver)) {
      throw makeToolError("driver 只能是 hub 或 edge", "invalid_driver", 400);
    }

    if (args.rotate_hook_token === true) {
      const scheduleId = resolveScheduleId(args);
      if (requestedDriver === "edge" || (rawAgentId && rawAgentId !== HUB_SCHEDULE_OWNER)) {
        throw makeToolError("仅中台派发 (driver=hub) 的事件触发器支持轮换令牌", "invalid_arguments", 400);
      }
      const allowedRotateKeys = new Set(["schedule_id", "rotate_hook_token", "driver", "agent_id"]);
      const extraKeys = Object.keys(args).filter((k) => !allowedRotateKeys.has(k) && args[k] !== undefined);
      if (extraKeys.length) {
        throw makeToolError("rotate_hook_token=true 仅用于轮换令牌，请勿同时混传其他修改字段", "invalid_arguments", 400);
      }
      const rotated = ctx.schedules.rotateHookToken(scheduleId, { actor: ctx.rawActor });
      const savedId = rotated.schedule.id;
      const savedAgentId = rotated.schedule.agent_id;
      const enriched =
        (ctx.schedules.listWithStatus(savedAgentId) || []).find(
          (s) => s.id === savedId && s.agent_id === savedAgentId
        ) || rotated.schedule;
      return {
        ok: true,
        schedule: enriched,
        hook: withMcpFullHookUrl(rotated.hook, ctx),
      };
    }

    const existingExact = rawAgentId && rawScheduleId ? store.getSchedule(rawAgentId, rawScheduleId) : null;
    const existingHub = rawScheduleId ? ctx.schedules._findHubSchedule(rawScheduleId) : null;
    const existingEdge = !existingExact && rawScheduleId ? ctx.schedules._findEdgeSchedule(rawScheduleId) : null;

    const hasHubTopFields =
      args.steps !== undefined ||
      args.to !== undefined ||
      args.summarize_by !== undefined ||
      args.summarize_prompt !== undefined ||
      args.summarize_model !== undefined ||
      args.summarize_thinking_level !== undefined ||
      args.summarize_workspace !== undefined ||
      args.coordinator !== undefined ||
      args.trigger !== undefined ||
      args.notify_mode !== undefined ||
      args.notify_rule !== undefined ||
      args.summarize_receipt_schema !== undefined ||
      args.inputs !== undefined;

    let isHubFlow = false;
    let targetAgentId = rawAgentId;

    if (requestedDriver === "edge") {
      // 未传 agent_id 时绑定当前调用者自身 Edge（修复此前误抛 edge_self_managed）。
      targetAgentId = rawAgentId || ctx.agentId;
      isHubFlow = false;
    } else if (requestedDriver === "hub") {
      isHubFlow = true;
      if (!rawAgentId || rawAgentId === HUB_SCHEDULE_OWNER) {
        // 显式声明 driver="hub"（或 agent_id="__hub__"）允许与同名 Edge 并存，不误判抢占。
        targetAgentId = existingHub ? existingHub.agent_id : HUB_SCHEDULE_OWNER;
      } else {
        targetAgentId = existingExact ? existingExact.agent_id : rawAgentId;
      }
    } else if (existingExact) {
      isHubFlow = existingExact.driver === "hub";
      targetAgentId = existingExact.agent_id;
    } else if (!rawAgentId) {
      if (rawScheduleId && !existingHub && existingEdge) {
        throw ctx.schedules._edgeSelfManagedError();
      }
      isHubFlow = true;
      targetAgentId = existingHub ? existingHub.agent_id : HUB_SCHEDULE_OWNER;
    } else if (existingHub && rawAgentId === HUB_SCHEDULE_OWNER) {
      isHubFlow = true;
      targetAgentId = existingHub.agent_id;
    } else if (hasHubTopFields) {
      isHubFlow = true;
      targetAgentId = rawAgentId;
    } else {
      isHubFlow = false;
      targetAgentId = rawAgentId;
    }

    const topControlCheck = { ...args };
    delete topControlCheck.timeout_sec;
    delete topControlCheck.summarize_receipt_schema;
    if (topControlCheck.params && typeof topControlCheck.params === "object" && !Array.isArray(topControlCheck.params)) {
      const { receipt_schema: _ignoredParamSchema, ...cleanParams } = topControlCheck.params;
      topControlCheck.params = cleanParams;
    }
    if (Array.isArray(topControlCheck.steps)) {
      topControlCheck.steps = topControlCheck.steps.map((st) => {
        if (!st || typeof st !== "object" || Array.isArray(st)) return st;
        const { receipt_schema: _ignoredStepSchema, ...cleanStep } = st;
        return cleanStep;
      });
    }
    const forbiddenTop = controlKeysIn(topControlCheck);
    if (forbiddenTop.length) {
      throw makeToolError(
        `定时任务参数严禁包含执行控制字段: ${forbiddenTop.join(", ")}`,
        "exec_control_key_forbidden",
        400
      );
    }
    if (requestedDriver !== "edge") {
      for (const k of Object.keys(args)) {
        if (DEPRECATED_HUB_TEMPLATE_KEYS.has(k) && args[k] !== undefined) {
          throw makeToolError(
            k === "mode" ? "中台定时已统一为分步协作流，不再支持 mode 字段" : `中台定时已废除字段 ${k}，请直接使用 steps 配置步骤`,
            k === "mode" ? "invalid_mode" : "deprecated_template_field",
            400
          );
        }
      }
    }

    const existingRecord = existingExact || (isHubFlow ? existingHub : null);
    const body = scheduleWriteBody(args);
    if (isHubFlow) body.driver = "hub";
    if (args.every !== undefined && args.cron_expr === undefined) {
      // 显式使用 every 覆盖既有 cron_expr，避免旧 cron 继续主导下次触发时间
      body.cron_expr = "";
    }
    if (args.run_now !== undefined) {
      body.run = Boolean(args.run_now);
    }

    const hasAnyTemplateField =
      hasHubTopFields || SCHEDULE_TEMPLATE_KEYS.some((k) => args[k] !== undefined);
    if (hasAnyTemplateField) {
      const baseTpl =
        existingRecord?.task_template && typeof existingRecord.task_template === "object"
          ? { ...existingRecord.task_template }
          : {};
      if (isHubFlow) {
        // 增量更新已有 Hub 定时时剥离老库残留顶层 model / thinking_level，避免被新步级规范误拦
        if (args.model === undefined) delete baseTpl.model;
        if (args.thinking_level === undefined) delete baseTpl.thinking_level;
      }
      if (args.steps !== undefined) {
        baseTpl.steps = args.steps;
        delete baseTpl.to;
      } else if (args.to !== undefined) {
        baseTpl.to = (Array.isArray(args.to) ? args.to : [args.to]).map((x) => String(x || "").trim()).filter(Boolean);
        delete baseTpl.steps;
      }
      if (args.trigger === null) {
        body.trigger = null;
        delete baseTpl.trigger;
      } else if (args.trigger !== undefined) {
        baseTpl.trigger = args.trigger;
      }
      if (args.notify_mode === null) {
        delete baseTpl.notify_mode;
      } else if (args.notify_mode !== undefined) {
        baseTpl.notify_mode = args.notify_mode;
      }
      if (args.notify_rule === null) {
        delete baseTpl.notify_rule;
      } else if (args.notify_rule !== undefined) {
        baseTpl.notify_rule = args.notify_rule;
      } else {
        const normMcpNotifyMode =
          typeof args.notify_mode === "string" ? args.notify_mode.trim().toLowerCase() : "";
        if (normMcpNotifyMode === "always" || normMcpNotifyMode === "receipt" || normMcpNotifyMode === "errors_only") {
          // 增量切换通知模式且未传入 notify_rule 时清理旧规则，避免模式冲突误报
          delete baseTpl.notify_rule;
        }
      }
      if (args.summarize_receipt_schema === null) {
        delete baseTpl.summarize_receipt_schema;
      } else if (args.summarize_receipt_schema !== undefined) {
        baseTpl.summarize_receipt_schema = args.summarize_receipt_schema;
      }
      for (const k of SCHEDULE_TEMPLATE_KEYS) {
        if (args[k] === undefined) continue;
        if (k === "inputs") {
          if (args.steps !== undefined) {
            throw makeToolError(
              "传入 steps 时请将快捷命令参数写在对应步骤的 steps[].inputs 中，不要同时传顶层 inputs",
              "ambiguous_inputs_target",
              400
            );
          }
          if (args.to === undefined && Array.isArray(baseTpl.steps) && baseTpl.steps.length > 1) {
            throw makeToolError(
              "多步定时任务不支持仅传顶层 inputs，请通过 steps[].inputs 显式指定目标步骤参数",
              "ambiguous_inputs_target",
              400
            );
          }
          if (args.to === undefined && Array.isArray(baseTpl.steps) && baseTpl.steps.length === 1) {
            // 增量只改 inputs 时同步落入已规范化的单步 steps[0]，避免被旧步骤遮蔽
            baseTpl.steps = [{ ...baseTpl.steps[0], inputs: args[k] }];
            delete baseTpl.inputs;
          } else {
            baseTpl.inputs = args[k];
          }
        } else if (k === "input_text" || k === "summarize_by" || k === "summarize_prompt" || k === "summarize_model" || k === "summarize_workspace" || k === "model" || k === "workspace") {
          baseTpl[k] = String(args[k] ?? "").trim();
        } else {
          baseTpl[k] = args[k];
        }
      }
      body.task_template = baseTpl;
    }

    if (!existingRecord && body.name === undefined && isHubFlow) {
      body.name =
        String(body.task_template?.input_text || body.task_template?.title || "").trim().slice(0, 30) ||
        "中台定时任务";
    }

    let resSch;
    if (isHubFlow && !rawScheduleId) {
      const explicitHub = requestedDriver === "hub" || rawAgentId === HUB_SCHEDULE_OWNER;
      resSch = ctx.schedules.upsertHubSchedule("", body, { actor: ctx.rawActor, explicitHub });
    } else if (isHubFlow && (requestedDriver === "hub" || rawAgentId === HUB_SCHEDULE_OWNER) && targetAgentId === HUB_SCHEDULE_OWNER) {
      resSch = ctx.schedules.upsertHubSchedule(rawScheduleId, body, { actor: ctx.rawActor, explicitHub: true });
    } else {
      const scheduleId = rawScheduleId || (!isHubFlow ? makeWorkerEdgeSlug(body.name) : resolveScheduleId(args));
      resSch = ctx.schedules.upsertForAgent(targetAgentId, scheduleId, body, {
        actor: ctx.rawActor,
        requireCadenceOnNew: !isHubFlow,
        expectedDriver: !isHubFlow ? "edge" : null,
      });
    }

    const savedId = resSch.schedule.id;
    const savedAgentId = resSch.schedule.agent_id;
    const enriched =
      (ctx.schedules.listWithStatus(savedAgentId) || []).find(
        (s) => s.id === savedId && s.agent_id === savedAgentId
      ) || resSch.schedule;
    return {
      ok: true,
      ...resSch,
      ...(resSch.hook ? { hook: withMcpFullHookUrl(resSch.hook, ctx) } : {}),
      schedule: enriched,
    };
  }

  if (toolName === "a2a_delete_schedule") {
    assertSchedulesReady(ctx);
    touchActorSeen(store, ctx);
    const scheduleId = resolveScheduleId(args);
    if (!isLeaderOrControllerCtx(ctx)) {
      const own = store.getSchedule(ctx.agentId, scheduleId);
      if (!own || own.driver !== "edge") {
        throw makeToolError("定时条目不存在", "not_found", 404);
      }
      const ok = ctx.schedules.deleteForAgent(ctx.agentId, scheduleId, { actor: ctx.rawActor });
      if (!ok) throw makeToolError("定时条目不存在", "not_found", 404);
      return { ok: true, deleted: true, schedule_id: scheduleId };
    }
    const agentId = resolveScheduleAgentId(args, { required: false });
    let ok = false;
    if (agentId) {
      const existing =
        store.getSchedule(agentId, scheduleId) ||
        (agentId === HUB_SCHEDULE_OWNER ? ctx.schedules._findHubSchedule(scheduleId) : null);
      if (!existing) throw makeToolError("定时条目不存在", "not_found", 404);
      ok = ctx.schedules.deleteForAgent(existing.agent_id, scheduleId, { actor: ctx.rawActor });
    } else {
      const hubSch = ctx.schedules._findHubSchedule(scheduleId);
      const ownSch = store.getSchedule(ctx.agentId, scheduleId);
      if (hubSch && ownSch?.driver === "edge") {
        throw makeToolError(
          `同时存在中台定时与自身 Edge 定时（${scheduleId}），请显式指定 agent_id="${ctx.agentId}" 或 agent_id="${HUB_SCHEDULE_OWNER}"`,
          "ambiguous_schedule_id",
          409
        );
      }
      ok = ctx.schedules.deleteHubSchedule(scheduleId, { actor: ctx.rawActor });
    }
    if (!ok) throw makeToolError("定时条目不存在", "not_found", 404);
    return { ok: true, deleted: true, schedule_id: scheduleId };
  }

  if (toolName === "a2a_schedule_checkin") {
    assertSchedulesReady(ctx);
    const scheduleId = resolveScheduleId(args);
    const body = {};
    for (const k of WORKER_CHECKIN_KEYS) {
      if (args[k] !== undefined) body[k] = args[k];
    }
    const res = ctx.schedules.recordEdgeRun(ctx.agentId, scheduleId, body, {
      actor: ctx.rawActor,
      idempotencyKey: body.window_key || "",
      strictCadenceOnCreate: true,
      allowEnabledOnCreate: true,
    });
    const nextExpectedAt = res.schedule?.enabled ? ctx.schedules._resolveExpectedNextAt(res.schedule) : null;
    return {
      ok: true,
      schedule_id: scheduleId,
      outcome: res.outcome,
      enabled: Boolean(res.schedule?.enabled),
      cadence_configured: Boolean(res.schedule?.cadence_configured),
      next_expected_at: nextExpectedAt,
      muted: Boolean(res.muted),
      ...(res.idempotent ? { idempotent: true } : {}),
      ...(res.task?.id ? { task_id: res.task.id } : {}),
    };
  }

  if (toolName === "a2a_run_schedule_now") {
    assertSchedulesReady(ctx);
    touchActorSeen(store, ctx);
    const agentId = resolveScheduleAgentId(args, { required: false });
    const scheduleId = resolveScheduleId(args);
    const fromNode = ctx.agentId;
    const trigOpts = {
      fromNode,
      source: "manual",
      title: args.title || "",
      inputText: args.input_text || "",
      contextId: args.context_id || "",
      actor: ctx.rawActor,
    };
    let trigRes;
    if (agentId) {
      const existing =
        store.getSchedule(agentId, scheduleId) ||
        (agentId === HUB_SCHEDULE_OWNER ? ctx.schedules._findHubSchedule(scheduleId) : null);
      if (!existing) throw makeToolError(`定时条目不存在: ${scheduleId}`, "not_found", 404);
      if (existing.driver === "hub") {
        ctx.schedules._assertHubActor(ctx.rawActor);
        trigRes = await ctx.schedules.triggerHubScheduleAsync(existing.id, trigOpts);
      } else {
        if (ctx.schedules._isLeader(ctx.rawActor)) {
          throw ctx.schedules._edgeSelfManagedError();
        }
        throw makeToolError("仅机主可立即触发外部自管定时任务", "owner_required", 403);
      }
    } else {
      trigRes = await ctx.schedules.triggerHubScheduleAsync(scheduleId, trigOpts);
    }
    const enriched =
      (ctx.schedules.listWithStatus(trigRes.schedule.agent_id) || []).find(
        (s) => s.id === trigRes.schedule.id && s.agent_id === trigRes.schedule.agent_id
      ) || trigRes.schedule;
    return { ok: true, ...trigRes, schedule: enriched };
  }

  if (toolName === "a2a_upload_file") {
    if (!ctx.fileStore) throw makeToolError("FileStore 未就绪", "no_file_store", 500);
    const name = String(args.name || "").trim();
    if (!name) throw makeToolError("请提供文件名 name", "missing_name", 400);
    if (args.content_base64 === undefined && args.content === undefined) {
      throw makeToolError("请提供 content 或 content_base64", "missing_content", 400);
    }
    const buf = args.content_base64 !== undefined
      ? Buffer.from(String(args.content_base64), "base64")
      : Buffer.from(String(args.content ?? ""), "utf8");
    if (buf.byteLength > MCP_INLINE_MAX_BYTES) {
      throw makeToolError(inlineUploadTooLargeMessage(buf.byteLength, MCP_INLINE_MAX_BYTES), "inline_file_too_large", 413);
    }
    const mime = String(args.mime || "").trim() || guessMimeByFilename(name);
    const taskId = args.task_id ? String(args.task_id).trim() : null;
    if (taskId) {
      const targetTask = store.getTask(taskId);
      if (!targetTask) throw makeToolError("关联任务不存在", "task_not_found", 404);
      if (!actorCanSeeTask(ctx.rawActor, targetTask, store)) {
        throw makeToolError("无权向该任务上传附件", "forbidden", 403);
      }
    }
    const ownerNode = ctx.agentId;
    const meta = ctx.fileStore.put({
      buffer: buf,
      name,
      mime,
      ownerNode,
      taskId,
    });
    const hubUrl = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "") : "";
    const downloadPath = `/api/v1/files/${meta.id}`;
    return {
      ok: true,
      file: {
        ...meta,
        download_path: downloadPath,
        ...(hubUrl ? { download_url: `${hubUrl}${downloadPath}` } : {}),
      },
    };
  }

  if (toolName === "a2a_read_file") {
    if (!ctx.fileStore) throw makeToolError("FileStore 未就绪", "no_file_store", 500);
    const fileId = extractHubFileId(args.uri || "") || extractHubFileId({ file_id: args.file_id });
    if (!fileId) {
      throw makeToolError("请提供有效的 file_id 或 hub://files/<id> uri", "invalid_file_id", 400);
    }
    const meta = store.getFileMeta(fileId);
    if (!meta) throw makeToolError("文件不存在或已过期", "not_found", 404);
    if (!actorCanAccessFile(ctx.rawActor, meta, store)) {
      throw makeToolError("无权读取该文件", "forbidden", 403);
    }
    const read = ctx.fileStore.readBuffer(fileId);
    if (!read) throw makeToolError("文件不存在或已过期", "not_found", 404);

    const rawMax = Number(args.max_bytes || 524288);
    const maxBytes = Math.min(Math.max(Number.isFinite(rawMax) ? Math.trunc(rawMax) : 524288, 1024), 2097152);
    const hubUrl = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "") : "";
    const downloadPath = `/api/v1/files/${read.meta.id}`;
    const downloadUrl = hubUrl ? `${hubUrl}${downloadPath}` : downloadPath;

    if (read.buffer.byteLength > maxBytes) {
      return {
        ok: true,
        file: {
          ...read.meta,
          download_path: downloadPath,
          download_url: downloadUrl,
        },
        truncated: true,
        max_bytes: maxBytes,
        message: `文件大小 (${read.buffer.byteLength} bytes) 超过直接读取上限 (${maxBytes} bytes)，请通过 download_url 下载查看`,
      };
    }

    const reqEnc = String(args.encoding || "auto").toLowerCase();
    let usedEnc = reqEnc;
    if (reqEnc === "auto") {
      const baseMime = String(read.meta.mime || "").split(";")[0].trim().toLowerCase();
      const textLikeMime =
        baseMime.startsWith("text/") ||
        ["application/json", "application/xml", "application/yaml", "application/javascript", "application/typescript", "application/x-sh"].includes(baseMime);
      const isValidUtf8 = !read.buffer.includes(0) && Buffer.from(read.buffer.toString("utf8"), "utf8").equals(read.buffer);
      usedEnc = textLikeMime || isValidUtf8 ? "utf8" : "base64";
    }

    return {
      ok: true,
      file: {
        ...read.meta,
        download_path: downloadPath,
        download_url: downloadUrl,
      },
      encoding: usedEnc,
      ...(usedEnc === "utf8"
        ? { content: read.buffer.toString("utf8") }
        : { content_base64: read.buffer.toString("base64") }),
      truncated: false,
    };
  }

  const notFoundErr = new Error(`未知 MCP 工具: ${toolName}`);
  notFoundErr.rpcCode = -32602;
  throw notFoundErr;
}
