// 中台与执行端定时任务（含 Agent 作用域的 edge 打卡接口）。

import { readJsonBody, requireOwner, requireOwnerOrLeader, requireSelfOrOwner, sendError, sendJson } from "./helpers.mjs";

export async function handleScheduleRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, workflowService, broker, fileStore, webhooks, notifier, schedules,
    approvalPublicKey, approvalPrivateKey, feishuApproval,
    configDir, hubDeviceId, getOwnerToken, getHubUrl, curOwnerToken,
    enrichStateSnapshot, formatAgentsPublicList, loggedDeprecatedKit,
  } = ctx;
  let m;
  if (method === "GET" && pathname === "/api/v1/schedules") {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可查看定时任务列表")) return true;
    return sendJson(res, 200, { ok: true, schedules: schedules ? schedules.listWithStatus() : [] });
  }

  // 中台级定时编排 REST 接口（机主全权，总管 Agent 允许管理 driver=hub 且受 ≥30 分钟护栏约束；Edge 定时一律 403 edge_self_managed）
  if (method === "POST" && pathname === "/api/v1/schedules") {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可创建中台定时任务")) return true;
    const body = await readJsonBody(req);
    const resSch = schedules.upsertHubSchedule(body.id || "", body, { actor });
    return sendJson(res, 201, { ok: true, ...resSch });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/trigger$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可触发中台定时任务")) return true;
    const body = await readJsonBody(req);
    const fromNode = actor.kind === "agent" || actor.kind === "controller" ? actor.id : "owner";
    const trigRes = schedules.triggerHubSchedule(m[1], {
      fromNode,
      source: "manual",
      title: body.title || "",
      inputText: body.input_text || "",
      contextId: body.context_id || "",
      actor,
    });
    return sendJson(res, 200, { ok: true, ...trigRes });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/ack$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可消除中台定时告警")) return true;
    const ackRes = schedules.ackHubSchedule(m[1], { actor });
    return sendJson(res, 200, { ok: true, ...ackRes });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可修改或删除中台定时任务")) return true;
    const scheduleId = m[1];
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const resSch = schedules.upsertHubSchedule(scheduleId, body, { actor });
      return sendJson(res, 200, { ok: true, ...resSch });
    }
    if (method === "DELETE") {
      const ok = schedules.deleteHubSchedule(scheduleId, { actor });
      if (!ok) return sendError(res, 404, "定时条目不存在", "not_found");
      return sendJson(res, 200, { ok: true });
    }
  }

  // 极简短路径打卡入口：持专属 Agent Token 时自动识别身份，默认返回精简回包省 Token（传 full=1 返回完整详情）。
  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/runs$/.exec(pathname);
  if (method === "POST" && m) {
    const scheduleId = m[1];
    const body = await readJsonBody(req);
    let targetAgentId = "";
    if (actor.kind === "agent" || actor.kind === "controller") {
      const requested = String(body.agent_id || "").trim();
      if (requested && requested !== actor.id) {
        return sendError(res, 403, "无权上报其他身份的定时运行状态", "forbidden");
      }
      targetAgentId = actor.id;
    } else if (actor.kind === "owner") {
      targetAgentId = String(body.agent_id || url.searchParams.get("agent") || "").trim();
      if (!targetAgentId) {
        return sendError(res, 400, "使用机主 Token 调用短路径时请指定 agent_id", "missing_agent_id");
      }
    } else {
      return sendError(res, 403, "仅独立 Agent、控制端或机主可上报定时状态", "forbidden");
    }
    const idempotencyKey =
      body.window_key ||
      body.idempotency_key ||
      body.client_token ||
      req.headers["idempotency-key"] ||
      "";
    const runRes = schedules.recordEdgeRun(targetAgentId, scheduleId, body, {
      actor,
      idempotencyKey,
    });
    if (url.searchParams.get("full") === "1" || body.full) {
      return sendJson(res, 200, { ok: true, ...runRes });
    }
    return sendJson(res, 200, {
      ok: true,
      outcome: runRes.outcome,
      ...(runRes.task?.id ? { task_id: runRes.task.id } : {}),
      ...(runRes.muted ? { muted: true } : {}),
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules$/.exec(pathname);
  if (method === "GET" && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权查看其他 Agent 的定时条目")) return true;
    const list = schedules ? schedules.listWithStatus(agentId) : [];
    const mutedSchedules = list
      .filter((s) => s.driver === "edge" && s.agent_id === agentId && !s.enabled)
      .map((s) => s.id);
    return sendJson(res, 200, { ok: true, schedules: list, muted_schedules: mutedSchedules });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/runs$/.exec(pathname);
  if (method === "POST" && m) {
    const [, agentId, scheduleId] = m;
    if (!requireSelfOrOwner(res, actor, agentId, "无权上报其他 Agent 的定时运行回执")) return true;
    const body = await readJsonBody(req);
    const idempotencyKey =
      body.window_key ||
      body.idempotency_key ||
      body.client_token ||
      req.headers["idempotency-key"] ||
      "";
    const runRes = schedules.recordEdgeRun(agentId, scheduleId, body, {
      actor,
      idempotencyKey,
    });
    if (url.searchParams.get("full") === "1" || body.full) {
      return sendJson(res, 200, { ok: true, ...runRes });
    }
    return sendJson(res, 200, {
      ok: true,
      outcome: runRes.outcome,
      ...(runRes.task?.id ? { task_id: runRes.task.id } : {}),
      ...(runRes.muted ? { muted: true } : {}),
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/trigger$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, agentId, scheduleId] = m;
    const body = await readJsonBody(req);
    const trigRes = schedules.triggerNow(agentId, scheduleId, {
      fromNode: "owner",
      source: "manual",
      title: body.title || "",
      inputText: body.input_text || "",
      contextId: body.context_id || "",
      actor,
    });
    return sendJson(res, 200, { ok: true, ...trigRes });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/ack$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, agentId, scheduleId] = m;
    const ackRes = schedules.acknowledge(agentId, scheduleId);
    return sendJson(res, 200, { ok: true, ...ackRes });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    const [, agentId, scheduleId] = m;
    if (!requireSelfOrOwner(res, actor, agentId, "无权修改其他 Agent 的定时条目")) return true;
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const resSch = schedules.upsertForAgent(agentId, scheduleId, body, { actor });
      return sendJson(res, 200, { ok: true, ...resSch });
    }
    if (method === "DELETE") {
      const ok = schedules.deleteForAgent(agentId, scheduleId, { actor });
      if (!ok) return sendError(res, 404, "定时条目不存在", "not_found");
      return sendJson(res, 200, { ok: true });
    }
  }
  return false;
}
