// 协作流程（workflow runs）路由及已退役模板/打回入口的 410 迁移提示。

import {
  assertNoForbiddenReviewFields,
  assertNoLegacyWorkflowStartFields,
  decorateWorkflowRunForOwnerReview,
  resolveAliasedField,
} from "../../core/workflow-review.mjs";
import { actorCanReadTask, isSelfIdentifiedSender, resolveSenderFromNode } from "../auth.mjs";
import {
  readJsonBody,
  requireLeaderAccess,
  requireOwner,
  sendError,
  sendJson,
} from "./helpers.mjs";

const PLAYBOOK_REMOVED_MESSAGE =
  "协作场景模板（playbooks）已下线，请改用 POST /api/v1/workflows/runs 并显式提交非空 steps 数组；历史流程快照仍可正常读取。";
const SEND_BACK_REMOVED_MESSAGE =
  "任意步骤退回接口（/send-back）已下线，请改用 POST /api/v1/workflows/runs/:id/revise 并携带 step_index、review_ref 与 feedback 仅修改当前待确认步骤。";

export async function handleWorkflowRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, workflowService } = ctx;
  let m;

  // 过渡期保留原权限校验，但不读写 playbooks 表，统一返回 410 迁移提示。
  if (pathname === "/api/v1/playbooks" || pathname.startsWith("/api/v1/playbooks/")) {
    if (method === "GET" || method === "HEAD") {
      if (!requireLeaderAccess(res, actor, {
        deviceMessage: "电脑宿主凭据不可读取协作模板",
        leaderMessage: "仅总管 Agent (Leader) 或机主可查看场景协作模板",
      })) return true;
    } else {
      if (!requireOwner(res, actor)) return true;
    }
    return sendError(res, 410, PLAYBOOK_REMOVED_MESSAGE, "playbook_removed");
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
      assertNoLegacyWorkflowStartFields(body);
      const requestedFrom = String(body.from_node || body.from || "").trim();
      const fromNode = resolveSenderFromNode(actor, requestedFrom);
      const resRun = workflowService.startRun({
        fromNode,
        title: body.title || "",
        goalText: body.goal_text ?? body.goal ?? body.input_text ?? body.prompt ?? "",
        steps: Array.isArray(body.steps) ? body.steps : null,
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
    const viewRun = actor.kind === "owner" ? decorateWorkflowRunForOwnerReview(run, store) : run;
    return sendJson(res, 200, { ok: true, run: viewRun, tasks });
  }

  m = /^\/api\/v1\/workflows\/runs\/([A-Za-z0-9._-]+)\/(confirm|revise|send-back|retry|skip|cancel)$/.exec(pathname);
  if (method === "POST" && m) {
    const [, runId, action] = m;
    if (action === "send-back") {
      if (!requireOwner(res, actor)) return true;
      return sendError(res, 410, SEND_BACK_REMOVED_MESSAGE, "workflow_send_back_removed");
    }
    if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
    if (action === "cancel") {
      const body = await readJsonBody(req);
      const existing = store.getWorkflowRun(runId);
      if (!existing) return sendError(res, 404, "协作流程不存在", "not_found");
      if (actor.kind !== "owner" && (!isSelfIdentifiedSender(actor) || existing.from_node !== actor.id)) {
        return sendError(res, 403, "仅机主或协作发起方可终止流程", "forbidden");
      }
      const resCancel = workflowService.cancelRun(runId, { fromNode: actor.id, reason: body.reason || "" });
      return sendJson(res, 200, { ok: true, ...resCancel });
    }
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    if (action === "confirm") {
      assertNoForbiddenReviewFields(body, "confirm");
      const stepIndex = resolveAliasedField(body, "step_index", "stepIndex");
      const reviewRef = resolveAliasedField(body, "review_ref", "reviewRef");
      const resConfirm = workflowService.confirmStep(runId, {
        stepIndex,
        reviewRef,
        note: body.note || "",
      });
      return sendJson(res, 200, {
        ok: true,
        ...resConfirm,
        workflow_run: decorateWorkflowRunForOwnerReview(resConfirm.workflow_run, store),
      });
    }
    if (action === "revise") {
      assertNoForbiddenReviewFields(body, "revise");
      const stepIndex = resolveAliasedField(body, "step_index", "stepIndex");
      const reviewRef = resolveAliasedField(body, "review_ref", "reviewRef");
      const resRevise = workflowService.reviseStep(runId, {
        stepIndex,
        reviewRef,
        feedback: body.feedback,
      });
      return sendJson(res, 200, {
        ok: true,
        ...resRevise,
        workflow_run: decorateWorkflowRunForOwnerReview(resRevise.workflow_run, store),
      });
    }
    if (action === "retry") {
      const resRetry = workflowService.retryStep(runId, {
        confirmReplay: body.confirm_replay === true || body.confirmReplay === true,
      });
      return sendJson(res, 200, {
        ok: true,
        ...resRetry,
        workflow_run: decorateWorkflowRunForOwnerReview(resRetry.workflow_run, store),
      });
    }
    if (action === "skip") {
      const resSkip = workflowService.skipFailedAndContinue(runId, {
        note: body.note || "",
        force: Boolean(body.force),
      });
      return sendJson(res, 200, {
        ok: true,
        ...resSkip,
        workflow_run: decorateWorkflowRunForOwnerReview(resSkip.workflow_run, store),
      });
    }
  }
  return false;
}
