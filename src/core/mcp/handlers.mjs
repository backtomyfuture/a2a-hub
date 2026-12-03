// MCP 工具执行 handler：入口鉴权已由声明式注册表覆盖，这里只做业务逻辑与资源级校验。

import { controlKeysIn } from "../config.mjs";
import { suggestAgentsForPlaybook } from "../playbooks.mjs";
import { buildDispatchWarnings, buildHubBrief } from "../hub-health.mjs";
import { DEPRECATED_HUB_TEMPLATE_KEYS, HUB_SCHEDULE_OWNER } from "../schedules.mjs";
import { TERMINAL_STATES } from "../task-service.mjs";
import { isValidModelInput, normalizeThinkingLevel, normalizeThinkingLevelsList } from "../thinking.mjs";
import { actorCanAccessFile, actorCanControlTaskAsSender, actorCanOperateTaskAsWorker, actorCanReadTask, actorCanSeeTask } from "../../server/auth.mjs";
import { extractHubFileId, guessMimeByFilename, MCP_INLINE_MAX_BYTES, inlineUploadTooLargeMessage, isPendingFileMeta } from "../../store/files.mjs";
import { assertMcpToolAccess } from "./tools.mjs";
import {
  annotateThreadView,
  collectTaskAttachments,
  collectTaskDeliverables,
  evaluateReceiptQuality,
  readerActorId,
  summarizeWorkflowRun,
  tagTaskMine,
} from "./present.mjs";
import { clampWaitSec, makeToolError } from "./util.mjs";


function touchActorSeen(store, ctx, id = ctx.agentId) {
  if (!id || id === "owner" || ctx.actorKind === "controller") return;
  store.touchAgentSeen(id);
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

function assertLeaderReadTool(ctx, actionLabel) {
  if (ctx.actorKind === "device") {
    throw makeToolError("电脑宿主凭据不可调用总管协作或派单工具", "forbidden", 403);
  }
  if (ctx.actorKind === "agent" && ctx.role !== "leader") {
    throw makeToolError(`仅总管 Agent (Leader) 或机主可${actionLabel}`, "leader_required", 403);
  }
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
  "task_template",
  "context_mode",
  "triggerable",
  "enabled",
];

function assertSchedulesReady(ctx) {
  if (!ctx.schedules) throw makeToolError("ScheduleService 未就绪", "no_schedule_service", 500);
}

function assertScheduleSelfOrOwner(ctx, agentId, message) {
  if (ctx.actorKind === "owner") return;
  if ((ctx.actorKind === "agent" || ctx.actorKind === "controller") && ctx.agentId === agentId) return;
  throw makeToolError(message, "forbidden", 403);
}

function assertScheduleOwner(ctx, message) {
  if (ctx.actorKind !== "owner") {
    throw makeToolError(message, "owner_required", 403);
  }
}

function resolveScheduleId(args, { required = true } = {}) {
  const id = String(args.schedule_id || args.id || "").trim();
  if (!id) {
    if (!required) return "";
    throw makeToolError("缺少 schedule_id", "missing_schedule_id", 400);
  }
  if (!SCHEDULE_ID_RE.test(id)) {
    throw makeToolError("schedule_id 仅允许字母、数字、点、下划线和短横线", "invalid_schedule_id", 400);
  }
  return id;
}

function resolveScheduleAgentId(args, { required = true } = {}) {
  const agentId = String(args.agent_id || "").trim();
  if (!agentId && required) throw makeToolError("缺少 agent_id", "missing_agent_id", 400);
  return agentId;
}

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

function inspectOverview(ctx) {
  assertLeaderReadTool(ctx, "只读巡检中台状态");
  const brief = buildHubBrief({
    store: ctx.store,
    broker: ctx.broker,
    schedules: ctx.schedules || null,
    hubUrlResolver: ctx.hubUrlResolver,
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
    counts: brief.counts,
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

function inspectTaskView(ctx, args) {
  assertLeaderReadTool(ctx, "只读查看任务");
  const taskId = String(args.task_id || "").trim();
  if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
  const detail = ctx.taskService.getTaskDetail(taskId);
  if (!detail) throw makeToolError("任务不存在", "not_found", 404);
  if (!actorCanReadTask(ctx.rawActor, detail, ctx.store)) {
    throw makeToolError("无权查看该任务", "forbidden", 403);
  }
  const actorId = readerActorId(ctx);
  const tagged = tagTaskMine(detail, actorId);
  const run = detail.run_id
    ? ctx.store.getWorkflowRun(detail.run_id)
    : (typeof ctx.store.getLatestWorkflowRunByContext === "function"
      ? ctx.store.getLatestWorkflowRunByContext(detail.context_id)
      : null);
  const messages = Array.isArray(tagged.messages) ? tagged.messages : [];
  const approvals = messages.filter((msg) => INSPECT_APPROVAL_KINDS.has(msg.kind));
  const subtasks = listReadableTasks(ctx, { parent_task_id: taskId, limit: 200 })
    .map((task) => tagTaskMine(task, actorId));
  return {
    ok: true,
    view: "task",
    from_node: tagged.from_node,
    mine: tagged.mine,
    state: tagged.state,
    receipt_quality: evaluateReceiptQuality(tagged),
    receipt_text: String(tagged.receipt?.text || tagged.receipt?.summary || ""),
    attachments: collectTaskAttachments(tagged),
    deliverables: collectTaskDeliverables(tagged),
    workflow_run: summarizeWorkflowRun(run),
    task: tagged,
    approvals,
    subtasks,
  };
}

function inspectContextView(ctx, args) {
  assertLeaderReadTool(ctx, "只读查看协作线程");
  const thread = readThreadForActor(ctx, args.context_id);
  if (!thread) throw makeToolError("Thread 不存在", "not_found", 404);
  const annotated = annotateThreadView(thread, readerActorId(ctx), { includeMessages: true, actor: ctx.rawActor });
  return {
    ok: true,
    view: "context",
    thread: annotated,
    tasks: annotated.tasks || [],
    timeline: buildContextTimeline(annotated),
  };
}


export async function executeMcpTool(toolName, rawArgs, ctx) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { store, taskService, broker, formatAgentsPublicList, signal } = ctx;

  assertMcpToolAccess(toolName, ctx, makeToolError);

  if (toolName === "a2a_register") {
    const requestedId = String(args.id || "").trim();
    if (ctx.actorKind === "agent" && requestedId && requestedId !== ctx.agentId) {
      throw makeToolError(`禁止冒充其他 Agent (${requestedId})`, "impersonation_forbidden", 403);
    }
    const targetId = ctx.actorKind === "agent" ? ctx.agentId : requestedId || (ctx.agentId !== "owner" ? ctx.agentId : "");
    if (!targetId) {
      throw makeToolError("请使用专属 Agent Token 连接，或在参数中提供 id", "missing_id", 400);
    }
    const existing = store.getAgent(targetId);
    if (!existing) {
      throw makeToolError(`Agent (${targetId}) 尚未在 Hub 创建，请先在控制台添加`, "not_found", 404);
    }
    if (ctx.actorKind === "device" && existing.device_id !== ctx.rawActor.id) {
      throw makeToolError(`设备凭据无权操作非本机 Agent (${targetId})`, "forbidden", 403);
    }
    const patch = {};
    if (args.name) patch.name = String(args.name).trim();
    if (args.summary !== undefined) patch.summary = String(args.summary).trim();
    if (Array.isArray(args.skills)) patch.skills = args.skills.map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(args.tools)) patch.tools = args.tools.map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(args.models)) patch.models = args.models;
    if (Array.isArray(args.model_catalog)) patch.model_catalog = args.model_catalog;
    if (args.capabilities_reported !== undefined) patch.capabilities_reported = Boolean(args.capabilities_reported);
    if (Array.isArray(args.runtime_modes)) patch.runtime_modes = args.runtime_modes;
    if (Array.isArray(args.constraints)) patch.constraints = args.constraints;
    if (args.default_model !== undefined) {
      if (!isValidModelInput(args.default_model)) {
        throw makeToolError(`非法模型参数: ${String(args.default_model).slice(0, 40)}`, "invalid_model", 400);
      }
      patch.default_model = String(args.default_model).trim();
    }
    if (args.default_thinking !== undefined) {
      patch.default_thinking = normalizeThinkingLevel(args.default_thinking, { strict: true });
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
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起派单", "leader_required", 403);
    }
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    touchActorSeen(store, ctx, fromNode);

    const rawTo = Array.isArray(args.to) ? args.to : args.to ? [args.to] : [];
    const uniqTo = [...new Set(rawTo.map((x) => String(x || "").trim()).filter(Boolean))];
    const summarizeBy = String(args.summarize_by || "").trim();

    if (summarizeBy && uniqTo.length < 2) {
      throw makeToolError("使用 summarize_by 自动汇总至少需要 2 位执行 Agent", "summarize_requires_multiple_targets", 400);
    }

    const dispatched = ctx.workflowService && summarizeBy && uniqTo.length >= 2
      ? ctx.workflowService.startParallelSummarize({
          fromNode,
          to: uniqTo,
          summarizeBy,
          summarizePrompt: args.summarize_prompt || "",
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          params: args.params || {},
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          contextId: args.context_id || "",
          priority: args.priority,
          model: args.model || "",
          thinkingLevel: args.thinking_level ?? "",
          ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
          ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
        })
      : taskService.dispatchTasks({
          fromNode,
          to: args.to,
          title: args.title || "",
          inputText: args.input_text ?? args.prompt ?? "",
          contextId: args.context_id || "",
          priority: args.priority,
          model: args.model || "",
          thinkingLevel: args.thinking_level ?? "",
          params: args.params || {},
          attachments: Array.isArray(args.attachments) ? args.attachments : [],
          actor: ctx.rawActor,
          ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
          ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
        });

    const warnings = buildDispatchWarnings({ tasks: dispatched.tasks, store, broker });

    const waitSec = clampWaitSec(args.wait_sec);
    if (waitSec > 0 && broker) {
      const deadline = Date.now() + waitSec * 1000;
      const taskIds = dispatched.tasks.map((t) => t.id);
      const wfId = dispatched.workflow_run?.id || "";
      while (Date.now() < deadline) {
        if (wfId) {
          const wf = store.getWorkflowRun(wfId);
          if (wf && ["completed", "waiting_confirm", "paused_error", "canceled"].includes(wf.status)) break;
        } else {
          const latest = taskIds.map((id) => store.getTask(id)).filter(Boolean);
          const allSettledOrBlocked = latest.every(
            (t) => TERMINAL_STATES.has(t.state) || t.state === "input-required" || t.state === "auth-required"
          );
          if (allSettledOrBlocked) break;
        }
        const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        const waitRes = await broker.waitForChange({
          scope: "agent",
          sinceSeq: broker.currentSeq(),
          timeoutSec: remainSec,
          agentId: fromNode,
          signal,
        });
        if (waitRes.aborted || waitRes.timeout) break;
      }
      const refreshedTasks = dispatched.tasks.map((t) => taskService.getTaskDetail(t.id, { includeContextHistory: false }));
      return withFromNodeName({
        ok: true,
        context_id: dispatched.context_id,
        from_node: fromNode,
        tasks: refreshedTasks,
        ...(wfId ? { workflow_run: store.getWorkflowRun(wfId) } : {}),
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

  if (toolName === "a2a_list_playbooks") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可查看场景协作模板", "leader_required", 403);
    }
    touchActorSeen(store, ctx);
    const allAgents = typeof formatAgentsPublicList === "function"
      ? formatAgentsPublicList(ctx.rawActor)
      : store.listAgents();
    const playbooks = store.listPlaybooks().map((p) => ({
      ...p,
      suggested_agents: suggestAgentsForPlaybook(p, allAgents),
    }));
    return {
      ok: true,
      count: playbooks.length,
      playbooks,
    };
  }

  if (toolName === "a2a_start_workflow") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起协作流程", "leader_required", 403);
    }
    if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    touchActorSeen(store, ctx, fromNode);

    const resRun = ctx.workflowService.startRun({
      fromNode,
      playbookId: args.playbook_id || null,
      title: args.title || "",
      goalText: args.goal_text || "",
      steps: Array.isArray(args.steps) ? args.steps : null,
      stepAgents: args.step_agents && typeof args.step_agents === "object" ? args.step_agents : {},
      skipSteps: Array.isArray(args.skip_steps) ? args.skip_steps : [],
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
      contextId: args.context_id || "",
      thinkingLevel: args.thinking_level ?? "",
      ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
      ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
    });
    const hasConfirmGate = Boolean(resRun.workflow_run?.steps?.some((s) => s.confirm_after));
    return {
      ok: true,
      ...resRun,
      ...(hasConfirmGate
        ? { confirm_hint: "此流程包含人工确认卡点，到达卡点后将暂停等待机主在控制台或手机通知中确认通过或退回修改。" }
        : {}),
    };
  }

  if (toolName === "a2a_get_workflow") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅总管 Agent (Leader) 或机主可查看协作流程", "leader_required", 403);
    }
    touchActorSeen(store, ctx);
    const runId = String(args.run_id || "").trim();
    const ctxId = String(args.context_id || "").trim();
    if (!runId && !ctxId) {
      throw makeToolError("请提供 run_id 或 context_id", "missing_id", 400);
    }
    const run = runId ? store.getWorkflowRun(runId) : store.getLatestWorkflowRunByContext(ctxId);
    if (!run) throw makeToolError("协作流程不存在", "not_found", 404);
    const isLeaderOrController =
      ctx.actorKind === "controller" || (ctx.actorKind === "agent" && ctx.role === "leader");
    const canReadScheduleRun = Boolean(run.schedule_id && isLeaderOrController);
    if ((ctx.actorKind === "agent" || ctx.actorKind === "controller") && run.from_node !== ctx.agentId && !canReadScheduleRun) {
      throw makeToolError("无权查看其他发起方的协作流程", "forbidden", 403);
    }
    const tasks = store
      .listTasks({ run_id: run.id, order: "asc", limit: 200 })
      .filter((t) => actorCanReadTask(ctx.rawActor, t, store));
    const curStepIdx = Number(run.current_step_index ?? 0);
    const curStepState = run.step_states?.[curStepIdx];
    let nextActionHint = "";
    if (run.status === "waiting_confirm") {
      nextActionHint = "当前停在人工确认卡点，请提醒机主在控制台或手机通知中确认通过或退回修改";
    } else if (run.status === "paused_error") {
      nextActionHint = curStepState?.gate_blocked
        ? "当前检查关卡未收到明确 flow_action（continue/stop）放行判定，已暂停拦截后续步骤；请提醒机主在控制台重跑本步、跳过继续或终止流程"
        : "当前步骤执行异常暂停，请提醒机主在控制台重试失败项、跳过继续或终止流程";
    } else if (run.status === "completed" && Array.isArray(run.step_states) && run.step_states.some((s) => s?.status === "skipped")) {
      nextActionHint = "检查关卡已判定无需继续，本轮已提前完成并跳过后续步骤";
    }
    return {
      ok: true,
      run,
      workflow_run: run,
      tasks,
      ...(nextActionHint ? { next_action_hint: nextActionHint } : {}),
    };
  }

  if (toolName === "a2a_relay_task") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可发起接力派单", "leader_required", 403);
    }
    if (!ctx.workflowService) throw makeToolError("WorkflowService 未就绪", "no_workflow_service", 500);
    const taskId = String(args.task_id || "").trim();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    const fromNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : "owner";
    touchActorSeen(store, ctx, fromNode);

    const resRelay = ctx.workflowService.relayFromTask(taskId, {
      fromNode,
      to: args.to,
      title: args.title || "",
      instruction: args.instruction || "",
      summarizeBy: args.summarize_by || "",
      summarizePrompt: args.summarize_prompt || "",
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
      model: args.model || "",
      thinkingLevel: args.thinking_level ?? "",
      ...(args.timeout_sec !== undefined ? { timeoutSec: args.timeout_sec } : {}),
      ...(args.max_retries !== undefined ? { maxRetries: args.max_retries } : {}),
    });
    return withFromNodeName({ ok: true, from_node: fromNode, ...resRelay }, store);
  }

  if (toolName === "a2a_hub_status") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader Agent 或机主可查看中台全局健康简报", "leader_required", 403);
    }
    touchActorSeen(store, ctx);
    return buildHubBrief({
      store,
      broker,
      schedules: ctx.schedules || null,
      hubUrlResolver: ctx.hubUrlResolver,
    });
  }

  if (toolName === "a2a_list_threads") {
    assertLeaderReadTool(ctx, "只读查看协作线程");
    touchActorSeen(store, ctx);
    const scope = String(args.scope || "all").trim().toLowerCase();
    if (scope !== "all" && scope !== "mine") {
      throw makeToolError("scope 只能是 all 或 mine", "invalid_scope", 400);
    }
    const rawLimit = args.limit === undefined || args.limit === null || args.limit === "" ? 20 : Number(args.limit);
    if (!Number.isFinite(rawLimit)) throw makeToolError("limit 必须是数字", "invalid_limit", 400);
    const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 100);
    const state = String(args.state || "").trim();
    const cursor = args.cursor !== undefined && args.cursor !== null ? String(args.cursor).trim() : "";
    const titleContains = args.title_contains !== undefined && args.title_contains !== null ? String(args.title_contains) : "";
    const actorId = readerActorId(ctx);
    // scope=mine 传 visibleTo；scope=all 对 Leader 只读全局。两条路径都不写 watermarks。
    const paged = taskService.listThreadsPage({
      limit,
      visibleTo: scope === "mine" ? actorId : null,
      state: state || null,
      includeTasks: true,
      cursor: cursor || null,
      titleContains,
    });
    const threads = paged.threads.map((thread) => annotateThreadView(thread, actorId, { actor: ctx.rawActor }));
    return { ok: true, scope, count: threads.length, threads, next_cursor: paged.next_cursor };
  }

  if (toolName === "a2a_get_thread") {
    assertLeaderReadTool(ctx, "只读查看协作线程");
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

  if (toolName === "a2a_search_threads") {
    assertLeaderReadTool(ctx, "只读检索协作线程");
    // 严格只读：不推进任何水位（watermarks）
    const scope = String(args.scope || "all").trim().toLowerCase();
    if (scope !== "all" && scope !== "mine") {
      throw makeToolError("scope 只能是 all 或 mine", "invalid_scope", 400);
    }
    const rawLimit = args.limit === undefined || args.limit === null || args.limit === "" ? 20 : Number(args.limit);
    if (!Number.isFinite(rawLimit)) throw makeToolError("limit 必须是数字", "invalid_limit", 400);
    const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 50);
    const actorId = readerActorId(ctx);
    const results = taskService.searchThreads({
      query: args.query,
      visibleTo: scope === "mine" ? actorId : null,
      actorId,
      limit,
    });
    return {
      ok: true,
      query: String(args.query || "").trim(),
      scope,
      count: results.length,
      results,
    };
  }

  if (toolName === "a2a_get_task") {
    assertLeaderReadTool(ctx, "只读查看任务");
    touchActorSeen(store, ctx);
    const taskId = String(args.task_id || "").trim();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    const detail = taskService.getTaskDetail(taskId);
    if (!detail) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanReadTask(ctx.rawActor, detail, store)) {
      throw makeToolError("无权查看该任务", "forbidden", 403);
    }
    const actorId = readerActorId(ctx);
    const tagged = tagTaskMine(detail, actorId);
    const run = detail.run_id
      ? store.getWorkflowRun(detail.run_id)
      : (typeof store.getLatestWorkflowRunByContext === "function"
        ? store.getLatestWorkflowRunByContext(detail.context_id)
        : null);
    return withFromNodeName({
      ok: true,
      from_node: tagged.from_node,
      mine: tagged.mine,
      state: tagged.state,
      receipt_quality: evaluateReceiptQuality(tagged),
      receipt_text: String(tagged.receipt?.text || tagged.receipt?.summary || ""),
      attachments: collectTaskAttachments(tagged),
      deliverables: collectTaskDeliverables(tagged),
      workflow_run: summarizeWorkflowRun(run),
      task: tagged,
    }, store);
  }


  if (toolName === "a2a_inspect") {
    const view = String(args.view || "overview").trim().toLowerCase() || "overview";
    if (view === "overview") return inspectOverview(ctx);
    if (view === "task") return inspectTaskView(ctx, args);
    if (view === "context") return inspectContextView(ctx, args);
    throw makeToolError("view 只能是 overview、task 或 context", "invalid_view", 400);
  }

  if (toolName === "a2a_check_updates") {
    if (ctx.actorKind === "device" || (ctx.actorKind === "agent" && ctx.role !== "leader")) {
      throw makeToolError("仅 Leader 角色可使用 updates 水位增量拉取", "leader_required", 403);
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
    const leaderId = ctx.actorKind === "owner"
      ? String(args.leader_id || (ctx.agentId !== "owner" ? ctx.agentId : "owner")).trim()
      : ctx.agentId;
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

    const waitSec = clampWaitSec(args.wait_sec);
    if (resUpd.updates.length === 0 && waitSec > 0 && broker) {
      await broker.waitForChange({
        scope: "agent",
        sinceSeq: broker.currentSeq(),
        timeoutSec: waitSec,
        agentId: leaderId,
        signal,
      });
      touchActorSeen(store, ctx, leaderId);
      resUpd = taskService.getLeaderUpdates(leaderId, { ...updOpts, ackSeq: null });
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
    const body = String(args.body || "").trim();
    const action = String(args.action || "reply").toLowerCase();
    if (!taskId) throw makeToolError("缺少 task_id", "missing_task_id", 400);
    if (!body && action === "reply") throw makeToolError("回复内容 body 不能为空", "missing_body", 400);

    const existing = store.getTask(taskId);
    if (!existing) throw makeToolError("任务不存在", "not_found", 404);
    if (!actorCanControlTaskAsSender(ctx.rawActor, existing)) {
      throw makeToolError("仅机主或任务发起方可回复或取消该任务", "forbidden", 403);
    }

    const fromNode = (ctx.actorKind === "agent" || ctx.actorKind === "controller") ? ctx.agentId : existing.from_node || "owner";
    if (action === "cancel") {
      const task = taskService.cancel(taskId, { fromNode, reason: body || "canceled via mcp" });
      return { ok: true, task };
    }
    const task = taskService.reply(taskId, {
      fromNode,
      body,
      attachments: Array.isArray(args.attachments) ? args.attachments : [],
      actor: ctx.rawActor,
    });
    return { ok: true, task };
  }

  if (toolName === "a2a_poll_inbox") {
    const requestedId = String(args.agent_id || "").trim();
    if (ctx.actorKind === "agent" && requestedId && requestedId !== ctx.agentId) {
      throw makeToolError("无权检查其他 Agent 的收件箱", "forbidden", 403);
    }
    const targetId = ctx.actorKind === "agent"
      ? ctx.agentId
      : requestedId || (ctx.agentId !== "owner" ? ctx.agentId : "");
    if (!targetId) {
      throw makeToolError("请使用专属 Agent Token 连接，或在参数中指定 agent_id", "missing_agent_id", 400);
    }
    if (ctx.actorKind === "device") {
      const targetAg = store.getAgent(targetId);
      if (targetAg && targetAg.device_id !== ctx.rawActor.id) {
        throw makeToolError("设备凭据无权检查其他设备的 Agent 收件箱", "forbidden", 403);
      }
    }

    store.touchAgentSeen(targetId);
    let checked = taskService.checkAgentInbox(targetId);
    if (!checked) throw makeToolError(`Agent (${targetId}) 不存在`, "not_found", 404);

    const waitSec = clampWaitSec(args.wait_sec);
    if (checked.pending_count === 0 && !checked.paused && waitSec > 0 && broker) {
      await broker.waitForChange({
        scope: "agent",
        sinceSeq: broker.currentSeq(),
        timeoutSec: waitSec,
        agentId: targetId,
        signal,
      });
      store.touchAgentSeen(targetId);
      checked = taskService.checkAgentInbox(targetId);
    }

    if (args.auto_claim && checked.tasks?.length > 0) {
      try {
        const claimed = taskService.claimTaskById(checked.tasks[0].id, {
          claimant: targetId,
          allowedAgentIds: [targetId],
        });
        return {
          ...checked,
          claimed_task: claimed,
        };
      } catch {
        // 若并发被抢先认领则退回普通列表结果
      }
    }
    return checked;
  }

  if (toolName === "a2a_claim_task") {
    const taskId = String(args.task_id || "").trim();
    const targetId = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.actorKind === "device"
        ? ctx.agentId
        : ctx.agentId !== "owner"
          ? ctx.agentId
          : "";
    if (targetId) store.touchAgentSeen(targetId);
    else if (ctx.actorKind === "device") store.touchDeviceSeen(ctx.rawActor.id);

    if (taskId) {
      const existing = store.getTask(taskId);
      if (!existing) throw makeToolError("任务不存在", "not_found", 404);
      if (!actorCanOperateTaskAsWorker(ctx.rawActor, existing, store)) {
        throw makeToolError("无权以执行方认领此任务", "forbidden", 403);
      }
      const allowed = ctx.actorKind === "owner"
        ? null
        : ctx.actorKind === "agent"
          ? [ctx.agentId]
          : ctx.actorKind === "device"
            ? store.listAgents({ device_id: ctx.rawActor.id }).map((a) => a.id)
            : [];
      const task = taskService.claimTaskById(taskId, {
        claimant: targetId || (ctx.actorKind === "device" ? ctx.rawActor.id : existing.to_agent_id),
        allowedAgentIds: allowed,
        leaseSec: args.lease_sec,
      });
      return { ok: true, task };
    }

    const candidateIds = ctx.actorKind === "device"
      ? (targetId ? [targetId] : store.listAgents({ device_id: ctx.rawActor.id, enabled: true }).map((a) => a.id))
      : targetId
        ? [targetId]
        : store.listAgents({ enabled: true }).map((a) => a.id);
    const task = taskService.claimNext({
      agentIds: candidateIds,
      claimant: targetId || (ctx.actorKind === "device" ? ctx.rawActor.id : "owner"),
      leaseSec: args.lease_sec,
    });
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
    const actorId = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.agentId && ctx.agentId !== "owner"
        ? ctx.agentId
        : existing.to_agent_id;

    if (status === "completed" || status === "complete") {
      const summary = String(args.summary || args.text || "").trim();
      const text = String(args.text || "").trim();
      const hasAtts = Array.isArray(args.attachments) && args.attachments.length > 0;
      const hasDelivs = Array.isArray(args.deliverables) && args.deliverables.length > 0;
      if (!summary && !text && !hasAtts && !hasDelivs) {
        throw makeToolError("status=completed 时请提供 summary 或 text", "missing_summary", 400);
      }
      const task = taskService.complete(taskId, {
        actorId,
        summary: summary || text.slice(0, 200),
        text,
        deliverables: Array.isArray(args.deliverables) ? args.deliverables : [],
        attachments: Array.isArray(args.attachments) ? args.attachments : [],
        flowAction: args.flow_action !== undefined ? args.flow_action : args.flowAction,
        actor: ctx.rawActor,
      });
      return { ok: true, task };
    }

    if (status === "input-required" || status === "ask") {
      const prompt = String(args.prompt || args.text || args.summary || "").trim();
      const task = taskService.ask(taskId, {
        actorId,
        prompt,
        actionSummary: String(args.action_summary || ""),
        diffPreview: String(args.diff_preview || ""),
        options: Array.isArray(args.options) ? args.options : [],
      });
      return { ok: true, task };
    }

    if (status === "auth-required" || status === "auth") {
      const reason = String(args.reason || args.prompt || args.summary || "").trim();
      const task = taskService.requestAuth(taskId, {
        actorId,
        reason,
        commandPreview: String(args.command_preview || ""),
        riskLevel: "high",
        actionSummary: String(args.action_summary || ""),
        diffPreview: String(args.diff_preview || ""),
      });
      return { ok: true, task };
    }

    if (status === "failed" || status === "fail") {
      const errText = String(args.error || args.reason || args.summary || "execution_failed").trim();
      const task = taskService.fail(taskId, {
        actorId,
        error: errText,
        retryable: Boolean(args.retryable),
      });
      return { ok: true, task };
    }

    if (status === "heartbeat") {
      const task = taskService.heartbeat(taskId, {
        actorId,
        progress: args.progress || {},
        leaseSec: args.lease_sec,
      });
      return { ok: true, task };
    }

    throw makeToolError(`不支持的 status 动作: ${status}`, "invalid_status", 400);
  }

  if (toolName === "a2a_list_schedules") {
    assertSchedulesReady(ctx);
    assertLeaderReadTool(ctx, "只读查看定时任务列表");
    // 严格只读：不调用 touchActorSeen / touchAgentSeen，也不推进任何水位
    const agentId = resolveScheduleAgentId(args, { required: false });
    const driver = String(args.driver || "all").trim().toLowerCase();
    if (!["all", "hub", "edge"].includes(driver)) {
      throw makeToolError("driver 只能是 all、hub 或 edge", "invalid_driver", 400);
    }
    const onlyAbnormal = Boolean(args.only_abnormal);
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
    assertLeaderReadTool(ctx, "创建或修改定时任务");
    touchActorSeen(store, ctx);

    const rawAgentId = resolveScheduleAgentId(args, { required: false });
    const rawScheduleId = resolveScheduleId(args, { required: false });
    const requestedDriver =
      args.driver !== undefined && args.driver !== null && String(args.driver).trim() !== ""
        ? String(args.driver).trim().toLowerCase()
        : "";
    if (requestedDriver && !["hub", "edge"].includes(requestedDriver)) {
      throw makeToolError("driver 只能是 hub 或 edge", "invalid_driver", 400);
    }

    const existingExact = rawAgentId && rawScheduleId ? store.getSchedule(rawAgentId, rawScheduleId) : null;
    const existingHub = rawScheduleId ? ctx.schedules._findHubSchedule(rawScheduleId) : null;
    const existingEdge = !existingExact && rawScheduleId ? ctx.schedules._findEdgeSchedule(rawScheduleId) : null;

    const hasHubTopFields =
      args.steps !== undefined ||
      args.to !== undefined ||
      args.summarize_by !== undefined ||
      args.summarize_prompt !== undefined ||
      args.goal_text !== undefined;

    let isHubFlow = false;
    let targetAgentId = rawAgentId;

    if (requestedDriver === "edge") {
      if (!rawAgentId) {
        if (ctx.actorKind !== "owner") throw ctx.schedules._edgeSelfManagedError();
        throw makeToolError("缺少 agent_id", "missing_agent_id", 400);
      }
      isHubFlow = false;
      targetAgentId = rawAgentId;
    } else if (requestedDriver === "hub") {
      isHubFlow = true;
      if (!rawAgentId || rawAgentId === HUB_SCHEDULE_OWNER) {
        if (rawScheduleId && !existingHub && existingEdge) {
          throw ctx.schedules._edgeSelfManagedError();
        }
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
    } else if (hasHubTopFields || args.task_template) {
      isHubFlow = true;
      targetAgentId = rawAgentId;
    } else {
      isHubFlow = false;
      targetAgentId = rawAgentId;
    }

    const { task_template: _skipTplForTopCheck, ...topArgs } = args && typeof args === "object" ? args : {};
    const forbiddenTop = controlKeysIn(topArgs);
    if (forbiddenTop.length) {
      throw makeToolError(
        `定时任务参数严禁包含执行控制字段: ${forbiddenTop.join(", ")}`,
        "exec_control_key_forbidden",
        400
      );
    }
    if (requestedDriver !== "edge") {
      for (const k of Object.keys(topArgs)) {
        if (DEPRECATED_HUB_TEMPLATE_KEYS.has(k) && topArgs[k] !== undefined) {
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

    const hasInputText = args.input_text !== undefined || args.goal_text !== undefined;
    const rawGoal = String(args.input_text ?? args.goal_text ?? "").trim();
    const hasAnyTemplateField =
      args.task_template !== undefined || hasHubTopFields || hasInputText;

    if (hasAnyTemplateField) {
      const normalizeTo = (val) =>
        val === undefined
          ? undefined
          : (Array.isArray(val) ? val : [val]).map((x) => String(x || "").trim()).filter(Boolean);

      if (args.task_template !== undefined && (typeof args.task_template !== "object" || args.task_template === null)) {
        body.task_template = args.task_template;
      } else {
        const baseTpl =
          args.task_template && typeof args.task_template === "object"
            ? { ...args.task_template }
            : existingRecord?.task_template && typeof existingRecord.task_template === "object"
              ? { ...existingRecord.task_template }
              : {};
        if (args.steps !== undefined) {
          baseTpl.steps = args.steps;
          delete baseTpl.to;
        } else if (args.to !== undefined) {
          baseTpl.to = normalizeTo(args.to);
          delete baseTpl.steps;
        }
        if (args.summarize_by !== undefined) baseTpl.summarize_by = String(args.summarize_by || "").trim();
        if (args.summarize_prompt !== undefined) baseTpl.summarize_prompt = String(args.summarize_prompt || "").trim();
        if (hasInputText) baseTpl.input_text = rawGoal;

        body.task_template = baseTpl;
      }
    }

    if (!existingRecord && body.name === undefined && isHubFlow) {
      body.name =
        String(rawGoal || body.task_template?.input_text || body.task_template?.title || "").trim().slice(0, 30) ||
        "中台定时任务";
    }

    let resSch;
    if (isHubFlow && !rawScheduleId) {
      resSch = ctx.schedules.upsertHubSchedule("", body, { actor: ctx.rawActor });
    } else {
      const scheduleId = rawScheduleId || resolveScheduleId(args);
      resSch = ctx.schedules.upsertForAgent(targetAgentId, scheduleId, body, {
        actor: ctx.rawActor,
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
      schedule: enriched,
    };
  }

  if (toolName === "a2a_delete_schedule") {
    assertSchedulesReady(ctx);
    assertLeaderReadTool(ctx, "删除定时任务");
    touchActorSeen(store, ctx);
    const agentId = resolveScheduleAgentId(args, { required: false });
    const scheduleId = resolveScheduleId(args);
    let ok = false;
    if (agentId) {
      const existing =
        store.getSchedule(agentId, scheduleId) ||
        (agentId === HUB_SCHEDULE_OWNER ? ctx.schedules._findHubSchedule(scheduleId) : null);
      if (!existing) throw makeToolError("定时条目不存在", "not_found", 404);
      ok = ctx.schedules.deleteForAgent(existing.agent_id, scheduleId, { actor: ctx.rawActor });
    } else {
      ok = ctx.schedules.deleteHubSchedule(scheduleId, { actor: ctx.rawActor });
    }
    if (!ok) throw makeToolError("定时条目不存在", "not_found", 404);
    return { ok: true, deleted: true, schedule_id: scheduleId };
  }

  if (toolName === "a2a_run_schedule_now") {
    assertSchedulesReady(ctx);
    assertLeaderReadTool(ctx, "立即触发定时任务");
    touchActorSeen(store, ctx);
    const agentId = resolveScheduleAgentId(args, { required: false });
    const scheduleId = resolveScheduleId(args);
    const fromNode =
      ctx.actorKind === "agent" || ctx.actorKind === "controller"
        ? ctx.agentId
        : "owner";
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
        trigRes = ctx.schedules.triggerNow(existing.agent_id, existing.id, trigOpts);
      } else {
        if (ctx.actorKind !== "owner") {
          if (ctx.schedules._isLeader(ctx.rawActor)) {
            throw ctx.schedules._edgeSelfManagedError();
          }
          throw makeToolError("仅机主可立即触发外部自管定时任务", "owner_required", 403);
        }
        trigRes = ctx.schedules.triggerNow(existing.agent_id, existing.id, trigOpts);
      }
    } else {
      trigRes = ctx.schedules.triggerHubSchedule(scheduleId, trigOpts);
    }
    const enriched =
      (ctx.schedules.listWithStatus(trigRes.schedule.agent_id) || []).find(
        (s) => s.id === trigRes.schedule.id && s.agent_id === trigRes.schedule.agent_id
      ) || trigRes.schedule;
    return { ok: true, ...trigRes, schedule: enriched };
  }

  if (toolName === "a2a_prepare_upload") {
    if (!ctx.fileStore) throw makeToolError("FileStore 未就绪", "no_file_store", 500);
    const name = String(args.name || "").trim();
    if (!name) throw makeToolError("请提供文件名 name", "missing_name", 400);
    const taskId = args.task_id ? String(args.task_id).trim() : null;
    if (taskId) {
      const targetTask = store.getTask(taskId);
      if (!targetTask) throw makeToolError("关联任务不存在", "task_not_found", 404);
      if (!actorCanSeeTask(ctx.rawActor, targetTask, store)) {
        throw makeToolError("无权向该任务上传附件", "forbidden", 403);
      }
    }
    const mime = String(args.mime || "").trim() || guessMimeByFilename(name);
    const ownerNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.actorKind === "device"
        ? (ctx.agentId || ctx.rawActor.id)
        : ctx.agentId && ctx.agentId !== "owner"
          ? ctx.agentId
          : "owner";
    const meta = ctx.fileStore.prepare({
      name,
      mime,
      size: args.size,
      ownerNode,
      taskId,
    });
    const hubUrl = typeof ctx.hubUrlResolver === "function" ? String(ctx.hubUrlResolver() || "") : "";
    const uploadPath = "/api/v1/files";
    const downloadPath = `/api/v1/files/${meta.id}`;
    return {
      ok: true,
      pending: true,
      inline_max_bytes: MCP_INLINE_MAX_BYTES,
      file: {
        ...meta,
        download_path: downloadPath,
        ...(hubUrl ? { download_url: `${hubUrl}${downloadPath}` } : {}),
      },
      upload_method: "POST",
      upload_path: uploadPath,
      ...(hubUrl ? { upload_url: `${hubUrl}${uploadPath}` } : {}),
      upload_headers: {
        "X-File-Id": meta.id,
        "X-File-Name": encodeURIComponent(meta.name),
        "X-File-Mime": meta.mime,
        "Content-Type": "application/octet-stream",
      },
      message:
        `请用同一凭据将 ${meta.size} 字节的原始文件 POST 到 ${uploadPath}，请求头必须带 X-File-Id: ${meta.id}。` +
        `内联通道 a2a_upload_file 仅支持 ${MCP_INLINE_MAX_BYTES} 字节（512KB）以内的文件。上传完成后该 id 即成为正式 ${meta.uri}。`,
    };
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
    const ownerNode = ctx.actorKind === "agent"
      ? ctx.agentId
      : ctx.actorKind === "device"
        ? (ctx.agentId || ctx.rawActor.id)
        : ctx.agentId && ctx.agentId !== "owner"
          ? ctx.agentId
          : "owner";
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
    const pendingMeta = ctx.fileStore.getMeta(fileId);
    if (!pendingMeta) throw makeToolError("文件不存在或已过期", "not_found", 404);
    if (!actorCanAccessFile(ctx.rawActor, pendingMeta, store)) {
      throw makeToolError("无权读取该文件", "forbidden", 403);
    }
    if (isPendingFileMeta(pendingMeta)) {
      throw makeToolError("附件尚未完成上传，请先将原始字节 POST 到 /api/v1/files（请求头带 X-File-Id）", "file_upload_pending", 409);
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
