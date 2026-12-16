// 协作场景模板与 workflow runs。

import { sanitizeSlug } from "../../core/config.mjs";
import { normalizePlaybookSteps, resetBuiltinPlaybook, suggestAgentsForPlaybook } from "../../core/playbooks.mjs";
import { actorCanReadTask, isSelfIdentifiedSender, resolveSenderFromNode } from "../auth.mjs";
import { randomId } from "../../store/db.mjs";
import {
  readJsonBody,
  requireLeaderAccess,
  requireOwner,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleWorkflowRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, workflowService, formatAgentsPublicList } = ctx;
  let m;
  if (method === "GET" && pathname === "/api/v1/playbooks") {
    if (!requireLeaderAccess(res, actor, {
      deviceMessage: "电脑宿主凭据不可读取协作模板",
      leaderMessage: "仅总管 Agent (Leader) 或机主可查看场景协作模板",
    })) return true;
    const allAgents = formatAgentsPublicList(actor);
    const list = store.listPlaybooks().map((p) => ({
      ...p,
      suggested_agents: suggestAgentsForPlaybook(p, allAgents),
    }));
    return sendJson(res, 200, { ok: true, playbooks: list });
  }

  if (method === "POST" && pathname === "/api/v1/playbooks") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || "").trim();
    if (!name) return sendError(res, 400, "请填写模板名称 name", "missing_name");
    const steps = normalizePlaybookSteps(body.steps);
    let id = sanitizeSlug(body.id || name, "playbook");
    if (body.id && store.getPlaybook(id)) {
      return sendError(res, 409, `模板 ID 已存在: ${id}`, "already_exists");
    }
    if (!body.id && store.getPlaybook(id)) {
      id = `${id}-${randomId().slice(0, 6)}`;
    }
    const playbook = store.upsertPlaybook({
      id,
      name,
      icon: String(body.icon || "✨").trim().slice(0, 16),
      category: String(body.category || "custom").trim().slice(0, 40),
      description: String(body.description || "").trim(),
      builtin: false,
      steps,
    });
    return sendJson(res, 201, { ok: true, playbook });
  }

  m = /^\/api\/v1\/playbooks\/([A-Za-z0-9._-]+)\/reset$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const playbook = resetBuiltinPlaybook(store, m[1]);
    if (!playbook) return sendError(res, 404, "仅内置场景模板支持恢复默认", "not_found");
    return sendJson(res, 200, { ok: true, playbook });
  }

  m = /^\/api\/v1\/playbooks\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    const playbookId = m[1];
    if (method === "PUT") {
      if (!requireOwner(res, actor)) return true;
      const existing = store.getPlaybook(playbookId);
      if (!existing) return sendError(res, 404, "模板不存在", "not_found");
      const body = await readJsonBody(req);
      const steps = body.steps !== undefined ? normalizePlaybookSteps(body.steps) : existing.steps;
      const playbook = store.upsertPlaybook({
        id: existing.id,
        name: body.name !== undefined ? String(body.name).trim() || existing.name : existing.name,
        icon: body.icon !== undefined ? String(body.icon).trim().slice(0, 16) : existing.icon,
        category: body.category !== undefined ? String(body.category).trim().slice(0, 40) : existing.category,
        description: body.description !== undefined ? String(body.description).trim() : existing.description,
        builtin: existing.builtin,
        steps,
      });
      return sendJson(res, 200, { ok: true, playbook });
    }
    if (method === "DELETE") {
      if (!requireOwner(res, actor)) return true;
      const ok = store.deletePlaybook(playbookId);
      if (!ok) return sendError(res, 404, "模板不存在", "not_found");
      return sendJson(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/v1/workflows/runs") {
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可访问协作流", "forbidden");
    if (method === "GET") {
      const isLeaderOrController =
        actor.kind === "controller" || (actor.kind === "agent" && actor.role === "leader");
      const runs = store.listWorkflowRuns({
        status: url.searchParams.get("status") || undefined,
        context_id: url.searchParams.get("context_id") || undefined,
        schedule_id: url.searchParams.get("schedule_id") || undefined,
        from_node: isSelfIdentifiedSender(actor) ? actor.id : undefined,
        include_schedule_runs: isLeaderOrController,
        limit: Number(url.searchParams.get("limit") || 60),
      });
      return sendJson(res, 200, { ok: true, runs });
    }
    if (method === "POST") {
      if (actor.kind === "agent" && actor.role !== "leader") {
        return sendError(res, 403, "仅总管 Agent (Leader) 或机主可发起协作流程", "leader_required");
      }
      if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
      const body = await readJsonBody(req);
      const requestedFrom = String(body.from_node || body.from || "").trim();
      const fromNode = resolveSenderFromNode(actor, requestedFrom);
      const resRun = workflowService.startRun({
        fromNode,
        playbookId: body.playbook_id || null,
        title: body.title || "",
        goalText: body.goal_text ?? body.goal ?? body.input_text ?? body.prompt ?? "",
        steps: Array.isArray(body.steps) ? body.steps : null,
        stepAgents: body.step_agents && typeof body.step_agents === "object" ? body.step_agents : {},
        skipSteps: Array.isArray(body.skip_steps) ? body.skip_steps : [],
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        actor,
        contextId: body.context_id || "",
        priority: body.priority,
        thinkingLevel: body.thinking_level !== undefined ? body.thinking_level : (body.thinkingLevel ?? ""),
        workspace: body.workspace ?? "",
        timeoutSec: body.timeout_sec,
        maxRetries: body.max_retries,
      });
      return sendJson(res, 201, { ok: true, ...resRun });
    }
  }

  m = /^\/api\/v1\/workflows\/runs\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (method === "GET" && m) {
    if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可访问协作流", "forbidden");
    const run = store.getWorkflowRun(m[1]);
    if (!run) return sendError(res, 404, "协作流程不存在", "not_found");
    const isLeaderOrController =
      actor.kind === "controller" || (actor.kind === "agent" && actor.role === "leader");
    const canReadScheduleRun = Boolean(run.schedule_id && isLeaderOrController);
    if (isSelfIdentifiedSender(actor) && run.from_node !== actor.id && !canReadScheduleRun) {
      return sendError(res, 403, "无权查看其他发起方的协作流程", "forbidden");
    }
    const tasks = store
      .listTasks({ run_id: run.id, order: "asc", limit: 200 })
      .filter((t) => actorCanReadTask(actor, t, store));
    return sendJson(res, 200, { ok: true, run, tasks });
  }

  m = /^\/api\/v1\/workflows\/runs\/([A-Za-z0-9._-]+)\/(confirm|send-back|retry|skip|cancel)$/.exec(pathname);
  if (method === "POST" && m) {
    if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
    const [, runId, action] = m;
    const body = await readJsonBody(req);
    if (action === "cancel") {
      const existing = store.getWorkflowRun(runId);
      if (!existing) return sendError(res, 404, "协作流程不存在", "not_found");
      if (actor.kind !== "owner" && (!isSelfIdentifiedSender(actor) || existing.from_node !== actor.id)) {
        return sendError(res, 403, "仅机主或协作发起方可终止流程", "forbidden");
      }
      const resCancel = workflowService.cancelRun(runId, { fromNode: actor.id, reason: body.reason || "" });
      return sendJson(res, 200, { ok: true, ...resCancel });
    }
    if (!requireOwner(res, actor)) return true;
    if (action === "confirm") {
      const resConfirm = workflowService.confirmStep(runId, {
        note: body.note || "",
        ...(body.step_index !== undefined || body.stepIndex !== undefined
          ? { stepIndex: body.step_index ?? body.stepIndex }
          : {}),
      });
      return sendJson(res, 200, { ok: true, ...resConfirm });
    }
    if (action === "send-back") {
      const resBack = workflowService.sendBackStep(runId, {
        targetStepIndex: body.target_step_index ?? body.step_index ?? 0,
        feedback: body.feedback ?? body.note ?? "",
        agentsOverride: Array.isArray(body.agents) ? body.agents : null,
        force: Boolean(body.force),
      });
      return sendJson(res, 200, { ok: true, ...resBack });
    }
    if (action === "retry") {
      const resRetry = workflowService.retryStep(runId);
      return sendJson(res, 200, { ok: true, ...resRetry });
    }
    if (action === "skip") {
      const resSkip = workflowService.skipFailedAndContinue(runId, {
        note: body.note || "",
        force: Boolean(body.force),
      });
      return sendJson(res, 200, { ok: true, ...resSkip });
    }
  }
  return false;
}
