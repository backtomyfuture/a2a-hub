// 任务派单、认领、状态迁移、审批、线程只读与终态接力。

import { isLeaderLikeActor } from "../../core/access.mjs";
import { controlKeysIn } from "../../core/config.mjs";
import { isCoordinatorRequested, RESERVED_INTERNAL_TASK_SOURCES } from "../../core/coordinator-service.mjs";
import { buildDispatchWarnings } from "../../core/hub-health.mjs";
import { T3_TRANSCRIPT_BATCH_MAX_BYTES } from "../../core/t3-transcript.mjs";
import { presentThreadForReader } from "../../core/task-present.mjs";
import {
  actorCanControlTaskAsSender,
  actorCanOperateTaskAsWorker,
  actorCanReadTask,
  isSelfIdentifiedSender,
  resolveSenderFromNode,
} from "../auth.mjs";
import {
  readJsonBody,
  requireLeaderAccess,
  requireOwner,
  sendError,
  sendJson,
} from "./helpers.mjs";

function resolveClaimTargetIds(actor, store, body = {}, { forQueue = false } = {}) {
  if (actor.kind === "agent") return [actor.id];
  if (actor.kind === "device") {
    const list = store.listAgents({ device_id: actor.id });
    const devIds = (forQueue ? list.filter((a) => a.enabled) : list).map((a) => a.id);
    if (forQueue && Array.isArray(body.agent_ids) && body.agent_ids.length) {
      return body.agent_ids.filter((id) => devIds.includes(id));
    }
    return devIds;
  }
  return forQueue
    ? (Array.isArray(body.agent_ids) ? body.agent_ids : store.listAgents({ enabled: true }).map((a) => a.id))
    : null;
}

function sendClaimResponse(res, taskService, { taskId = null, claimant, agentIds, leaseSec, grantId = "" } = {}) {
  const task = taskId
    ? taskService.claimTaskById(taskId, { claimant, allowedAgentIds: agentIds, leaseSec, grantId })
    : taskService.claimNext({ agentIds: agentIds || [], claimant, leaseSec, grantId });
  return sendJson(res, 200, { ok: true, task });
}

export async function handleTaskRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, taskService, workflowService, broker, wakeChannels } = ctx;
  let m;
  if (method === "GET" && pathname === "/api/v1/tasks") {
    const statesRaw = String(url.searchParams.get("states") || "").trim();
    const states = statesRaw
      ? [...new Set(statesRaw.split(",").map((s) => s.trim()).filter(Boolean))]
      : undefined;
    const filter = {
      state: url.searchParams.get("state") || undefined,
      ...(states?.length ? { states } : {}),
      to_agent_id: url.searchParams.get("agent") || url.searchParams.get("to") || undefined,
      context_id: url.searchParams.get("context_id") || undefined,
      summaryOnly: url.searchParams.get("summary") === "1",
      limit: Number(url.searchParams.get("limit") || 150),
    };
    if (isSelfIdentifiedSender(actor)) {
      // 与 GET /api/v1/threads、actorCanReadTask 对齐：Leader / 控制端默认可读全局任务列表，
      // scope=mine 时仍只看自己参与的任务。普通 Worker 始终只看自己参与的任务。
      const scope = String(url.searchParams.get("scope") || "all").trim().toLowerCase();
      const leaderReadsAll = (actor.kind === "controller" || actor.role === "leader") && scope !== "mine";
      if (!leaderReadsAll) filter.visible_to = actor.id;
    } else if (actor.kind === "device") {
      const devAgents = store.listAgents({ device_id: actor.id }).map((a) => a.id);
      if (devAgents.length === 0) return sendJson(res, 200, { ok: true, tasks: [] });
      // 在 SQL 层过滤可见范围，避免全局 LIMIT 把本设备的非终态任务截断
      return sendJson(res, 200, { ok: true, tasks: store.listTasks({ ...filter, visible_to_any: devAgents }) });
    }
    return sendJson(res, 200, { ok: true, tasks: store.listTasks(filter) });
  }

  if (method === "POST" && pathname === "/api/v1/tasks") {
    if (!requireLeaderAccess(res, actor, {
      deviceMessage: "电脑宿主凭据不可发起派单",
      leaderMessage: "仅 Leader Agent 或机主可发起派单",
    })) return true;
    const body = await readJsonBody(req);
    const requestedFrom = String(body.from_node || body.from || "").trim();
    const fromNode = resolveSenderFromNode(actor, requestedFrom);
    const rawTo = body.to || body.to_agent_id || body.agent_id;
    const toList = [...new Set((Array.isArray(rawTo) ? rawTo : rawTo ? [rawTo] : []).map((x) => String(x || "").trim()).filter(Boolean))];
    const summarizeBy = String(body.summarize_by || "").trim();
    const hasCoordinator = isCoordinatorRequested(body.coordinator);
    // 定时归属仅由 ScheduleService 内部写入（协作子任务自动继承），禁止普通派单手动伪造 schedule_id 干扰定时账本与防重入
    if (body.schedule_id !== undefined && body.schedule_id !== null && String(body.schedule_id).trim() !== "") {
      return sendError(res, 400, "普通派单禁止手动指定 schedule_id（定时归属仅由定时调度器写入）", "schedule_id_forbidden");
    }
    const rawSource = String(body.source || "direct").trim() || "direct";
    if (RESERVED_INTERNAL_TASK_SOURCES.has(rawSource)) {
      return sendError(res, 400, `普通派单禁止使用系统保留任务来源 source=${rawSource}`, "invalid_source");
    }
    if (summarizeBy && hasCoordinator) {
      return sendError(res, 400, "负责人异步协作不可与 summarize_by 同时使用", "coordinator_incompatible_with_summarize");
    }
    if (summarizeBy && toList.length < 2) {
      return sendError(res, 400, "指定 summarize_by 自动汇总时，请至少选择 2 位执行 Agent", "summarize_requires_multiple_targets");
    }
    const idempotencyKey = String(body.client_token || body.idempotency_key || req.headers["idempotency-key"] || "").trim();
    if (body.params !== undefined && body.params !== null && (typeof body.params !== "object" || Array.isArray(body.params))) {
      return sendError(res, 400, "params 必须是 JSON 对象", "invalid_params");
    }
    const mergedParams = body.params && typeof body.params === "object" ? { ...body.params } : {};
    if (mergedParams.inputs !== undefined && (mergedParams.inputs === null || typeof mergedParams.inputs !== "object" || Array.isArray(mergedParams.inputs))) {
      return sendError(res, 400, "params.inputs 必须是 JSON 对象", "invalid_script_input");
    }
    // 兼容顶层 body.inputs，与 MCP 保持一致（拒绝 null / 非对象），合并进 params.inputs 统一校验并受 EXEC_CONTROL_KEYS 拦截
    if (body.inputs !== undefined) {
      if (body.inputs === null || typeof body.inputs !== "object" || Array.isArray(body.inputs)) {
        return sendError(res, 400, "inputs 必须是 JSON 对象", "invalid_script_input");
      }
      const baseInputs = mergedParams.inputs && typeof mergedParams.inputs === "object" ? mergedParams.inputs : {};
      mergedParams.inputs = { ...baseInputs, ...body.inputs };
    }
    if (workflowService && summarizeBy && toList.length >= 2) {
      const paramsForControlCheck = (() => {
        const copy = { ...mergedParams };
        delete copy.receipt_schema;
        return copy;
      })();
      const forbidden = controlKeysIn(paramsForControlCheck);
      if (forbidden.length) {
        return sendError(res, 400, `任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
      }
      const wfRes = workflowService.startParallelSummarize({
        fromNode,
        to: toList,
        summarizeBy,
        summarizePrompt: body.summarize_prompt || "",
        summarizeModel: body.summarize_model || "",
        summarizeThinkingLevel:
          body.summarize_thinking_level !== undefined
            ? body.summarize_thinking_level
            : (body.summarizeThinkingLevel ?? ""),
        summarizeWorkspace: body.summarize_workspace ?? body.summarizeWorkspace ?? "",
        title: body.title || "",
        inputText: body.input_text ?? body.prompt ?? body.input ?? "",
        params: mergedParams,
        attachments: body.attachments || [],
        actor,
        contextId: body.context_id || "",
        priority: body.priority,
        model: body.model || "",
        thinkingLevel: body.thinking_level !== undefined ? body.thinking_level : (body.thinkingLevel ?? ""),
        workspace: body.workspace ?? "",
        isolation: body.isolation ?? "",
        baseRef: body.base_ref ?? body.baseRef ?? "",
        receiptSchema: body.receipt_schema ?? body.receiptSchema ?? null,
        idempotencyKey,
        timeoutSec: body.timeout_sec,
        maxRetries: body.max_retries,
      });
      return sendJson(res, 201, { ok: true, ...wfRes });
    }
    const result = taskService.dispatchTasks({
      fromNode,
      to: rawTo,
      title: body.title || "",
      inputText: body.input_text ?? body.prompt ?? body.input ?? "",
      params: mergedParams,
      attachments: body.attachments || [],
      actor,
      model: body.model || "",
      thinkingLevel: body.thinking_level !== undefined ? body.thinking_level : (body.thinkingLevel ?? ""),
      workspace: body.workspace ?? "",
      isolation: body.isolation ?? "",
      baseRef: body.base_ref ?? body.baseRef ?? "",
      receiptSchema: body.receipt_schema ?? body.receiptSchema ?? null,
      priority: body.priority,
      contextId: body.context_id || "",
      parentTaskId: body.parent_task_id || null,
      source: rawSource,
      scheduleId: null,
      idempotencyKey,
      timeoutSec: body.timeout_sec,
      maxRetries: body.max_retries,
      coordinator: body.coordinator,
      summarizeBy,
      claimToken: body.claim_token ?? body.claimToken ?? body.parent_claim_token ?? body.parentClaimToken ?? null,
      triggeredByActivityId: body.triggered_by_activity_id ?? body.triggeredByActivityId ?? null,
      notifyOnComplete: body.notify_on_complete !== undefined ? body.notify_on_complete : body.notifyOnComplete,
    });
    const warnings = buildDispatchWarnings({ tasks: result.tasks, store, broker, wakeChannels });
    return sendJson(res, 201, {
      ok: true,
      ...result,
      ...(warnings.length ? { warnings } : {}),
    });
  }

  if (method === "POST" && pathname === "/api/v1/tasks/claim") {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "controller") return sendError(res, 403, "控制端凭证不可认领工人任务", "forbidden");
    const body = await readJsonBody(req);
    return sendClaimResponse(res, taskService, {
      // device 凭据代领旗下 Worker 任务时，统一落为实际执行的 candidate.to_agent_id，
      // 与 POST /tasks/:id/claim 及后续 heartbeat/complete 的归属校验对齐。
      claimant: actor.kind === "device" ? "" : actor.id,
      agentIds: resolveClaimTargetIds(actor, store, body, { forQueue: true }),
      leaseSec: body.lease_sec,
      grantId: actor.oauthGrantId || "",
    });
  }

  if (method === "POST" && pathname === "/api/v1/tasks/resolve-all") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const result = taskService.resolveAllFailed({
      contextId: body.context_id || null,
      sinceMs: body.since_ms ?? null,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    if (method === "GET") {
      const detail = taskService.getTaskDetail(m[1], { includeContextHistory: true });
      if (!detail) return sendError(res, 404, "任务不存在", "not_found");
      if (!actorCanReadTask(actor, detail, store)) {
        return sendError(res, 403, "无权查看该任务", "forbidden");
      }
      return sendJson(res, 200, { ok: true, task: detail });
    }
    if (method === "DELETE") {
      if (!requireOwner(res, actor)) return true;
      const result = taskService.deleteTask(m[1]);
      return sendJson(res, 200, { ok: true, ...result });
    }
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/relay$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireLeaderAccess(res, actor, {
      deviceMessage: "电脑宿主凭据不可发起接力派单",
      leaderMessage: "仅总管 Agent (Leader) 或机主可发起接力派单",
    })) return true;
    if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
    const body = await readJsonBody(req);
    const fromNode = resolveSenderFromNode(actor);
    const resRelay = workflowService.relayFromTask(m[1], {
      fromNode,
      to: body.to || body.to_agent_id || body.agent_id,
      title: body.title || "",
      instruction: body.instruction ?? body.input_text ?? body.text ?? body.prompt ?? "",
      summarizeBy: body.summarize_by || "",
      summarizePrompt: body.summarize_prompt || "",
      summarizeModel: body.summarize_model || "",
      summarizeThinkingLevel:
        body.summarize_thinking_level !== undefined
          ? body.summarize_thinking_level
          : (body.summarizeThinkingLevel ?? ""),
      summarizeWorkspace: body.summarize_workspace ?? body.summarizeWorkspace ?? "",
      attachments: body.attachments || [],
      actor,
      priority: body.priority,
      model: body.model || "",
      thinkingLevel: body.thinking_level !== undefined ? body.thinking_level : (body.thinkingLevel ?? ""),
      workspace: body.workspace ?? "",
      timeoutSec: body.timeout_sec,
      maxRetries: body.max_retries,
    });
    return sendJson(res, 201, { ok: true, ...resRelay });
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/(resolve|retry)$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, taskId, action] = m;
    if (action === "resolve") {
      const result = taskService.resolveTask(taskId);
      return sendJson(res, 200, { ok: true, ...result });
    }
    const body = await readJsonBody(req);
    const result = taskService.retryTask(taskId, {
      fromNode: "owner",
      actor,
      inputText: body.input_text !== undefined ? body.input_text : undefined,
      to: body.to !== undefined ? body.to : undefined,
      model: body.model !== undefined ? body.model : undefined,
      thinkingLevel: body.thinking_level !== undefined ? body.thinking_level : body.thinkingLevel,
      workspace: body.workspace !== undefined ? body.workspace : undefined,
      confirmReplay: body.confirm_replay === true || body.confirmReplay === true,
    });
    return sendJson(res, 201, { ok: true, ...result });
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/activities$/.exec(pathname);
  if (m) {
    const taskId = m[1];
    if (method === "GET") {
      if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
      const scope = url.searchParams.get("scope") || "chain";
      const afterId = url.searchParams.get("after_id") ?? url.searchParams.get("afterId") ?? 0;
      const limit = url.searchParams.get("limit") ?? 100;
      const result = taskService.listTaskActivities(taskId, {
        scope,
        afterId,
        limit,
        actor,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (method === "POST") {
      if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
      const existing = store.getTask(taskId);
      if (!existing) return sendError(res, 404, "任务不存在", "not_found");
      if (!actorCanOperateTaskAsWorker(actor, existing, store)) {
        return sendError(res, 403, "无权以执行方上报任务动态", "forbidden");
      }
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendError(res, 400, "请求体必须为 JSON 对象", "invalid_json");
      }
      const actorId = actor.kind === "device" || actor.kind === "owner" ? existing.to_agent_id : actor.id;
      const claimToken = body.claim_token ?? body.claimToken ?? null;
      const result = taskService.reportActivity(taskId, {
        actorId,
        claimToken,
        kind: body.kind || "progress",
        body: body.body !== undefined ? body.body : body.text,
        evidence: body.evidence || [],
        dedupeKey: body.dedupe_key ?? body.dedupeKey ?? "",
        ackInstructionIds: body.ack_instruction_ids ?? body.ackInstructionIds ?? [],
        actor,
        requireClaimToken: true,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/transcript-excerpts$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind !== "device") return sendError(res, 403, "仅执行设备可提交过程摘录", "forbidden");
    const taskId = m[1];
    const body = await readJsonBody(req, T3_TRANSCRIPT_BATCH_MAX_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须为 JSON 对象", "invalid_json");
    }
    const forbidden = controlKeysIn(body);
    if (forbidden.length) {
      return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
    }
    const result = taskService.submitTranscriptExcerpts(taskId, {
      deviceId: actor.id,
      grantToken: body.grant_token ?? body.grantToken ?? "",
      claimToken: body.claim_token ?? body.claimToken ?? "",
      phase: body.phase ?? "",
      items: body.items,
      partial: Boolean(body.partial),
      actor,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/instructions$/.exec(pathname);
  if (method === "POST" && m) {
    const taskId = m[1];
    const existing = store.getTask(taskId);
    if (!existing) return sendError(res, 404, "任务不存在", "not_found");
    if (!actorCanControlTaskAsSender(actor, existing)) {
      return sendError(res, 403, "仅机主或任务发起方可向运行中任务发送指示", "forbidden");
    }
    const body = await readJsonBody(req);
    const forbidden = controlKeysIn(body);
    if (forbidden.length) {
      return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
    }
    const idempotencyKey = String(body.idempotency_key || body.client_token || req.headers["idempotency-key"] || "").trim();
    const result = taskService.sendTaskInstruction(taskId, {
      fromNode: actor.id,
      text: body.text ?? body.note ?? body.body ?? "",
      actor,
      idempotencyKey,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/(claim|heartbeat|complete|fail|ask|auth|reply|steer|cancel)$/.exec(pathname);
  if (method === "POST" && m) {
    const [, taskId, action] = m;
    const existing = store.getTask(taskId);
    if (!existing) return sendError(res, 404, "任务不存在", "not_found");
    const body = await readJsonBody(req);

    if (["claim", "heartbeat", "complete", "fail", "ask", "auth"].includes(action)) {
      if (!actorCanOperateTaskAsWorker(actor, existing, store)) {
        return sendError(res, 403, "无权以执行方操作此任务", "forbidden");
      }
      const actorId = actor.kind === "device" ? existing.to_agent_id : actor.id;
      const claimToken = body.claim_token ?? body.claimToken ?? null;
      if (action === "claim") {
        return sendClaimResponse(res, taskService, {
          taskId,
          claimant: actorId,
          agentIds: resolveClaimTargetIds(actor, store, body, { forQueue: false }),
          leaseSec: body.lease_sec,
          grantId: actor.oauthGrantId || "",
        });
      }
      if (action === "heartbeat") {
        const replayGuardArm =
          body.replay_guard_arm !== undefined ? body.replay_guard_arm : body.replayGuardArm;
        const verifyOnly =
          body.verify_only !== undefined ? body.verify_only : body.verifyOnly;
        const task = taskService.heartbeat(taskId, {
          actorId,
          claimToken,
          progress: body.progress || {},
          leaseSec: body.lease_sec,
          ackSteerIds: body.ack_steer_ids ?? body.ackSteerIds ?? [],
          steerResults: body.steer_results ?? body.steerResults ?? [],
          actor,
          requireClaimTokenOnRetry: true,
          replayGuardArm,
          verifyOnly,
        });
        const slimTask = {
          id: task.id,
          state: task.state,
          lease_until: task.lease_until,
          updated_at: task.updated_at,
          progress: task.progress,
        };
        return sendJson(res, 200, {
          ok: true,
          task: slimTask,
          pending_steers: task.pending_steers || [],
          ...(Number.isFinite(task.server_now) ? { server_now: task.server_now } : {}),
          ...(task.replay_guard ? { replay_guard: task.replay_guard } : {}),
          ...(task.verify_only ? { verify_only: true } : {}),
        });
      }
      if (action === "complete") {
        let transcriptGrant = null;
        const task = taskService.complete(taskId, {
          actorId,
          claimToken,
          summary: body.summary || "",
          text: body.text || body.output || "",
          artifacts: body.artifacts || [],
          deliverables: body.deliverables || [],
          data: body.data !== undefined ? body.data : {},
          meta: body.meta ?? null,
          transfer: body.transfer ?? null,
          usage: body.usage || null,
          attachments: body.attachments || [],
          flowAction: body.flow_action !== undefined ? body.flow_action : body.flowAction,
          actor,
          requireClaimTokenOnRetry: true,
          onTranscriptGrant: actor.kind === "device" ? (g) => { transcriptGrant = g; } : null,
        });
        const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
        return sendJson(res, 200, {
          ok: true,
          task,
          pending_inbox_count: pendingInboxCount,
          ...(transcriptGrant ? { transcript_grant: transcriptGrant } : {}),
        });
      }
      if (action === "fail") {
        let transcriptGrant = null;
        const task = taskService.fail(taskId, {
          actorId,
          claimToken,
          error: body.error || body.message || "execution_failed",
          retryable: Boolean(body.retryable),
          error_class: body.error_class ?? body.errorClass,
          error_text: body.error_text ?? body.errorText,
          reset_at: body.reset_at ?? body.resetAt,
          error_provider: body.error_provider ?? body.errorProvider,
          actual_model: body.actual_model ?? body.actualModel,
          timezone: body.timezone,
          data: body.data || {},
          actor,
          requireClaimTokenOnRetry: true,
          onTranscriptGrant: actor.kind === "device" ? (g) => { transcriptGrant = g; } : null,
        });
        const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
        return sendJson(res, 200, {
          ok: true,
          task,
          pending_inbox_count: pendingInboxCount,
          ...(transcriptGrant ? { transcript_grant: transcriptGrant } : {}),
        });
      }
      if (action === "ask") {
        const task = taskService.ask(taskId, {
          actorId,
          claimToken,
          prompt: body.prompt || body.question || "",
          choices: body.choices || [],
          actionSummary: body.action_summary || "",
          diffPreview: body.diff_preview || "",
          options: body.options || [],
          data: body.data || {},
          actor,
          requireClaimTokenOnRetry: true,
        });
        const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
        return sendJson(res, 200, { ok: true, task, pending_inbox_count: pendingInboxCount });
      }
      if (action === "auth") {
        const task = taskService.requestAuth(taskId, {
          actorId,
          claimToken,
          reason: body.reason || "",
          commandPreview: body.command_preview || "",
          riskLevel: body.risk_level || "high",
          actionSummary: body.action_summary || "",
          diffPreview: body.diff_preview || "",
          data: body.data || {},
          actor,
          requireClaimTokenOnRetry: true,
        });
        const pendingInboxCount = taskService.checkAgentInbox(actorId)?.pending_count ?? 0;
        return sendJson(res, 200, { ok: true, task, pending_inbox_count: pendingInboxCount });
      }
    }

    if (action === "reply") {
      if (!actorCanControlTaskAsSender(actor, existing)) {
        return sendError(res, 403, "仅机主或任务发起方可补充回复", "forbidden");
      }
      const idempotencyKey = String(body.idempotency_key || body.client_token || req.headers["idempotency-key"] || "").trim();
      const task = taskService.reply(taskId, {
        fromNode: actor.id,
        body: body.body ?? body.text ?? body.answer ?? "",
        data: body.data || {},
        attachments: body.attachments || [],
        requestId: body.request_id ?? body.requestId ?? "",
        idempotencyKey,
        actor,
      });
      return sendJson(res, 200, { ok: true, task });
    }

    if (action === "steer") {
      if (!actorCanControlTaskAsSender(actor, existing)) {
        return sendError(res, 403, "仅机主或任务发起方可对运行中任务纠偏", "forbidden");
      }
      const forbidden = controlKeysIn(body);
      if (forbidden.length) {
        return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
      }
      const idempotencyKey = String(body.idempotency_key || body.client_token || req.headers["idempotency-key"] || "").trim();
      const rawNonDestructive =
        body.non_destructive !== undefined ? body.non_destructive : body.nonDestructive;
      if (rawNonDestructive !== undefined && typeof rawNonDestructive !== "boolean") {
        return sendError(res, 400, "non_destructive 必须是布尔值", "invalid_param");
      }
      const nonDestructive = rawNonDestructive === true;
      const result = nonDestructive
        ? taskService.sendTaskInstruction(taskId, {
            fromNode: actor.id,
            text: body.text ?? body.note ?? body.body ?? "",
            actor,
            idempotencyKey,
          })
        : taskService.steerTask(taskId, {
            fromNode: actor.id,
            text: body.text ?? body.note ?? body.body ?? "",
            actor,
            idempotencyKey,
          });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (action === "cancel") {
      if (!actorCanControlTaskAsSender(actor, existing)) {
        return sendError(res, 403, "仅机主或任务发起方可取消任务", "forbidden");
      }
      const task = taskService.cancel(taskId, { fromNode: actor.id, reason: body.reason || "" });
      return sendJson(res, 200, { ok: true, task });
    }
  }

  m = /^\/api\/v1\/pending-requests\/([A-Za-z0-9._-]+)\/reply$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可回复提问", "forbidden");
    const body = await readJsonBody(req);
    const forbidden = controlKeysIn(body);
    if (forbidden.length) {
      return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
    }
    const idempotencyKey = String(body.idempotency_key || body.client_token || req.headers["idempotency-key"] || "").trim();
    const task = taskService.replyPendingRequest(m[1], {
      fromNode: actor.id,
      body: body.body ?? body.text ?? body.answer ?? "",
      data: body.data || {},
      attachments: body.attachments || [],
      actor,
      idempotencyKey,
    });
    return sendJson(res, 200, { ok: true, task });
  }

  m = /^\/api\/v1\/approvals\/([A-Za-z0-9._-]+)\/decide$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const task = taskService.decideApproval(m[1], {
      fromNode: "owner",
      decision: body.decision,
      note: body.note || "",
      requestId: body.request_id || "",
      channel: body.channel === "cli" ? "cli" : "console",
    });
    return sendJson(res, 200, { ok: true, task });
  }

  if (method === "GET" && pathname === "/api/v1/threads") {
    if (actor.kind === "device") return sendError(res, 403, "forbidden", "forbidden");
    const leaderReadsAll = actor.kind === "owner" || actor.kind === "controller" || (actor.kind === "agent" && actor.role === "leader");
    const isSummary = url.searchParams.get("summary") === "1";
    const rawView = String(url.searchParams.get("view") || "").trim().toLowerCase();
    if (rawView && rawView !== "all" && rawView !== "attention") {
      return sendError(res, 400, "view 只能是 all 或 attention", "invalid_view");
    }
    const agentId = url.searchParams.get("agent") || null;
    const titleContains = url.searchParams.get("title_contains") || "";

    if (rawView === "attention") {
      if (!leaderReadsAll) {
        return sendError(res, 403, "仅机主或具备全局读取权限的 Leader 可使用 view=attention", "forbidden");
      }
      if (!isSummary) {
        return sendError(res, 400, "view=attention 仅支持 summary=1 摘要模式", "summary_required");
      }
      if (agentId) {
        return sendError(res, 400, "view=attention 不支持按 agent 过滤（避免裁切同线程兄弟任务影响分类）", "agent_filter_not_supported");
      }
      const ATTENTION_CANDIDATES_MAX = 1000;
      const rawLimit = url.searchParams.get("limit");
      const maxTotal = rawLimit !== null && rawLimit !== "" && Number.isFinite(Number(rawLimit))
        ? Math.min(Math.max(Math.trunc(Number(rawLimit)), 1), ATTENTION_CANDIDATES_MAX)
        : ATTENTION_CANDIDATES_MAX;
      const threads = [];
      const seen = new Set();
      let curCursor = url.searchParams.get("cursor") || null;
      let nextCursor = null;
      while (threads.length < maxTotal) {
        const batchLimit = Math.min(300, maxTotal - threads.length);
        const page = taskService.listThreadsPage({
          limit: batchLimit,
          visibleTo: null,
          includeTasks: false,
          cursor: curCursor,
          titleContains,
          scheduledFilter: "attention",
        });
        for (const th of page.threads) {
          if (!th?.context_id || seen.has(th.context_id)) continue;
          seen.add(th.context_id);
          threads.push(th);
        }
        nextCursor = page.next_cursor || null;
        if (!nextCursor || !page.threads.length) break;
        curCursor = nextCursor;
      }
      return sendJson(res, 200, {
        ok: true,
        threads,
        next_cursor: nextCursor,
        has_more: Boolean(nextCursor),
      });
    }

    const defaultLimit = isSummary ? 30 : 60;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit !== null && rawLimit !== "" && Number.isFinite(Number(rawLimit))
      ? Number(rawLimit)
      : defaultLimit;
    const isRestrictedWorker = !leaderReadsAll && isSelfIdentifiedSender(actor);
    const { threads, next_cursor } = taskService.listThreadsPage({
      limit,
      agentId,
      visibleTo: isRestrictedWorker ? actor.id : null,
      hideForeignOrigin: isSummary && isRestrictedWorker,
      includeTasks: isSummary ? false : true,
      cursor: url.searchParams.get("cursor") || null,
      titleContains,
    });
    return sendJson(res, 200, {
      ok: true,
      threads,
      next_cursor,
      ...(isSummary ? { has_more: Boolean(next_cursor) } : {}),
    });
  }

  if (method === "GET" && pathname === "/api/v1/threads/search") {
    if (actor.kind === "device") return sendError(res, 403, "forbidden", "forbidden");
    const q = String(url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
    const rawScope = String(url.searchParams.get("scope") || "all").trim().toLowerCase();
    if (rawScope !== "all" && rawScope !== "mine") {
      return sendError(res, 400, "scope 只能是 all 或 mine", "invalid_scope");
    }
    const leaderReadsAll = actor.kind === "owner" || actor.kind === "controller" || (actor.kind === "agent" && actor.role === "leader");
    const effectiveScope = leaderReadsAll ? rawScope : "mine";
    const actorId = actor.kind === "owner" ? "owner" : actor.id;
    const rawLimit = Number(url.searchParams.get("limit") || 30);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 30;
    const results = taskService.searchThreads({
      query: q,
      visibleTo: effectiveScope === "mine" ? actorId : null,
      actorId,
      limit,
    });
    return sendJson(res, 200, { ok: true, query: q, scope: effectiveScope, count: results.length, results });
  }

  m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)\/cancel$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可取消协作记录", "forbidden");
    const body = await readJsonBody(req);
    const result = taskService.cancelThread(m[1], {
      fromNode: actor.kind === "owner" ? "owner" : actor.id,
      reason: body.reason || "",
      actor,
      workflowService,
    });
    return sendJson(res, 200, result);
  }

  m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)\/coordinator\/stop$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可操作协作线程", "forbidden");
    const body = await readJsonBody(req);
    const result = taskService.coordinatorService.stopCoordinator(m[1], {
      rootTaskId: body.root_task_id || null,
      fromNode: actor.kind === "owner" ? "owner" : actor.id,
      reason: body.reason || "",
      actor,
    });
    return sendJson(res, 200, result);
  }

  m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)\/coordinator\/steer$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可操作协作线程", "forbidden");
    const body = await readJsonBody(req);
    const forbidden = controlKeysIn(body);
    if (forbidden.length) {
      return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
    }
    const result = taskService.coordinatorService.steerCoordinator(m[1], {
      rootTaskId: body.root_task_id || null,
      fromNode: actor.kind === "owner" ? "owner" : actor.id,
      note: body.note ?? body.instruction ?? body.body ?? "",
      actor,
    });
    return sendJson(res, 200, result);
  }

  m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)\/coordinator\/continue$/.exec(pathname);
  if (method === "POST" && m) {
    if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可操作协作线程", "forbidden");
    const body = await readJsonBody(req);
    const forbidden = controlKeysIn(body);
    if (forbidden.length) {
      return sendError(res, 400, `请求参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
    }
    const result = taskService.coordinatorService.continueCoordinator(m[1], {
      rootTaskId: body.root_task_id || null,
      fromNode: actor.kind === "owner" ? "owner" : actor.id,
      instruction: body.instruction ?? body.note ?? body.text ?? "",
      addRounds: body.add_rounds,
      addSubtasks: body.add_subtasks,
      actor,
    });
    return sendJson(res, 200, result);
  }

  m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    if (method === "GET") {
      const thread = taskService.getThread(m[1], {
        includeReviewMeta: actor.kind === "owner",
        limit: url.searchParams.get("limit"),
        beforeCreatedAt: url.searchParams.get("before_created_at") ?? url.searchParams.get("beforeCreatedAt"),
        beforeRowid: url.searchParams.get("before_rowid") ?? url.searchParams.get("beforeRowid"),
        offset: url.searchParams.get("offset"),
      });
      if (!thread) return sendError(res, 404, "Thread 不存在", "not_found");
      if (actor.kind !== "owner") {
        let visible =
          isLeaderLikeActor(actor) ||
          thread.tasks.some((t) => actorCanReadTask(actor, t, store));
        if (!visible) {
          if (actor.kind === "device") {
            const devAgentIds = store.listAgents({ device_id: actor.id }).map((a) => a.id);
            visible =
              devAgentIds.length > 0 &&
              store.listTasks({ context_id: m[1], visible_to_any: devAgentIds, limit: 1 }).length > 0;
          } else {
            visible = store.listTasks({ context_id: m[1], visible_to: actor.id, limit: 1 }).length > 0;
          }
        }
        if (!visible) return sendError(res, 403, "无权查看该 Thread", "forbidden");
      }
      return sendJson(res, 200, { ok: true, thread: presentThreadForReader(thread, actor) });
    }
    if (method === "DELETE") {
      if (!requireOwner(res, actor)) return true;
      const result = taskService.deleteThread(m[1]);
      return sendJson(res, 200, { ok: true, ...result });
    }
  }
  return false;
}
