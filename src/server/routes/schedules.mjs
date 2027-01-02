// 中台与执行端定时任务统一 REST 路由族（通过 agent_id / driver 区分 Hub 与 Edge，保留双模全部能力与权限边界）。

import crypto from "node:crypto";
import { resolveRequestLocale } from "../../core/i18n.mjs";
import { readJsonBody, requireOwner, requireOwnerOrLeader, requireSelfOrOwner, sendError, sendJson } from "./helpers.mjs";

function readRequestedAgentId(body, url) {
  const raw = body?.agent_id ?? url.searchParams.get("agent_id") ?? url.searchParams.get("agent") ?? "";
  return String(raw).trim();
}

function isHubManagerActor(actor) {
  return actor?.kind === "owner" || actor?.kind === "controller" || (actor?.kind === "agent" && actor?.role === "leader");
}

function isSelfScheduleActor(actor) {
  return actor?.kind === "agent" || actor?.kind === "controller";
}

function makeEdgeSlug(body = {}) {
  const explicit = String(body.id || "").trim();
  if (explicit) return explicit;
  const raw = String(body.name || body.task_template?.title || "job")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${raw || "job"}-${crypto.randomUUID().slice(0, 4)}`;
}

function formatEdgeMutedIds(list, agentId) {
  return list
    .filter((s) => s.driver === "edge" && s.agent_id === agentId && !s.enabled)
    .map((s) => s.id);
}

function withFullHookUrl(resSch, ctx) {
  if (!resSch?.hook) return resSch;
  const base = String(ctx.getHubUrl?.() || "").replace(/\/+$/, "");
  return {
    ...resSch,
    hook: {
      ...resSch.hook,
      ...(base ? { url: `${base}${resSch.hook.path}` } : {}),
    },
  };
}

export async function handleScheduleRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, schedules } = ctx;
  let m;

  if (method === "GET" && pathname === "/api/v1/schedules") {
    const requestedAgent = String(url.searchParams.get("agent_id") || url.searchParams.get("agent") || "").trim();
    if (!isHubManagerActor(actor)) {
      if (actor?.kind !== "agent") {
        requireOwnerOrLeader(res, actor, "仅机主、总管或所属 Agent 可查看定时任务列表");
        return true;
      }
      if (requestedAgent && requestedAgent !== actor.id) {
        return sendError(res, 403, "无权查看其他 Agent 的定时条目", "forbidden");
      }
      const list = schedules ? schedules.listWithStatus(actor.id, Date.now(), { driver: "edge" }) : [];
      return sendJson(res, 200, { ok: true, schedules: list, muted_schedules: formatEdgeMutedIds(list, actor.id) });
    }
    if (requestedAgent === "__hub__") {
      const list = (schedules ? schedules.listWithStatus() : []).filter((s) => s.driver === "hub");
      return sendJson(res, 200, { ok: true, schedules: list });
    }
    if (requestedAgent) {
      const list = schedules ? schedules.listWithStatus(requestedAgent) : [];
      return sendJson(res, 200, {
        ok: true,
        schedules: list,
        muted_schedules: formatEdgeMutedIds(list, requestedAgent),
      });
    }
    return sendJson(res, 200, { ok: true, schedules: schedules ? schedules.listWithStatus() : [] });
  }

  // 创建定时：未传 agent_id（或 __hub__）按 Hub 处理；传 agent_id 或 driver="edge" 按 Edge 处理；Agent/Controller 可省略 agent_id 绑定自身。
  if (method === "POST" && pathname === "/api/v1/schedules") {
    const body = await readJsonBody(req);
    const reqAgent = readRequestedAgentId(body, url);
    let targetAgentId = "";
    if (reqAgent && reqAgent !== "__hub__") {
      targetAgentId = reqAgent;
    } else if (body.driver === "edge") {
      if (isSelfScheduleActor(actor)) {
        targetAgentId = actor.id;
      } else if (actor?.kind === "owner") {
        return sendError(res, 400, "创建 Edge 定时任务时请指定 agent_id", "missing_agent_id");
      } else {
        return sendError(res, 403, "无权创建外部自管定时条目", "forbidden");
      }
    }

    if (targetAgentId) {
      if (!requireSelfOrOwner(res, actor, targetAgentId, "无权创建其他 Agent 的定时条目")) return true;
      const expectedDriver =
        body?.expected_driver === "edge" || body?.expected_driver === "hub"
          ? body.expected_driver
          : body?.driver === "edge"
            ? "edge"
            : null;
      const resSch = withFullHookUrl(
        schedules.upsertForAgent(targetAgentId, makeEdgeSlug(body), body, {
          actor,
          requireCadenceOnNew: true,
          expectedDriver,
          mustExist: Boolean(body?.must_exist),
        }),
        ctx
      );
      return sendJson(res, 201, { ok: true, ...resSch });
    }

    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可创建中台定时任务")) return true;
    const explicitHub = body?.driver === "hub" || reqAgent === "__hub__";
    const resSch = withFullHookUrl(schedules.upsertHubSchedule(body.id || "", body, { actor, explicitHub }), ctx);
    return sendJson(res, 201, { ok: true, ...resSch });
  }

  if (method === "POST" && pathname === "/api/v1/schedules/enable-all") {
    if (!requireOwner(res, actor)) return true;
    const locale = resolveRequestLocale(req, {
      url,
      configDir: ctx.configDir,
      env: ctx.env,
      processEnv: ctx.processEnv,
    });
    const result = schedules.enableAll({
      actor,
      hubDeviceId: ctx.hubDeviceId || "",
      locale,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/trigger$/.exec(pathname);
  if (method === "POST" && m) {
    const body = await readJsonBody(req);
    const reqAgent = readRequestedAgentId(body, url);
    const targetAgentId = reqAgent && reqAgent !== "__hub__" ? reqAgent : "";
    const fromNode = actor.kind === "agent" || actor.kind === "controller" ? actor.id : "owner";
    if (targetAgentId) {
      if (actor?.kind === "controller" || (actor?.kind === "agent" && actor?.role === "leader")) {
        throw schedules._edgeSelfManagedError();
      }
      if (!requireOwner(res, actor)) return true;
      const trigRes = schedules.triggerNow(targetAgentId, m[1], {
        fromNode: "owner",
        source: "manual",
        title: body.title || "",
        inputText: body.input_text || "",
        contextId: body.context_id || "",
        actor,
      });
      return sendJson(res, 200, { ok: true, ...trigRes });
    }
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可触发中台定时任务")) return true;
    const trigRes = await schedules.triggerHubScheduleAsync(m[1], {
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
    const body = await readJsonBody(req);
    const reqAgent = readRequestedAgentId(body, url);
    const targetAgentId = reqAgent && reqAgent !== "__hub__" ? reqAgent : "";
    if (targetAgentId) {
      if (actor?.kind === "controller" || (actor?.kind === "agent" && actor?.role === "leader")) {
        throw schedules._edgeSelfManagedError();
      }
      if (!requireOwner(res, actor)) return true;
      const ackRes = schedules.acknowledge(targetAgentId, m[1], { actor });
      return sendJson(res, 200, { ok: true, ...ackRes });
    }
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可消除中台定时告警")) return true;
    const ackRes = schedules.ackHubSchedule(m[1], { actor });
    return sendJson(res, 200, { ok: true, ...ackRes });
  }

  // Edge 定时打卡上报：Agent/Controller 自动绑定自身 actor.id，机主可传 agent_id；默认精简回包省 Token（full=1 返回完整详情）。
  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/runs$/.exec(pathname);
  if (method === "POST" && m) {
    const scheduleId = m[1];
    const body = await readJsonBody(req);
    let targetAgentId = "";
    if (isSelfScheduleActor(actor)) {
      const requested = readRequestedAgentId(body, url);
      if (requested && requested !== actor.id) {
        return sendError(res, 403, "无权上报其他身份的定时运行状态", "forbidden");
      }
      targetAgentId = actor.id;
    } else if (actor.kind === "owner") {
      targetAgentId = readRequestedAgentId(body, url);
      if (!targetAgentId || targetAgentId === "__hub__") {
        return sendError(res, 400, "使用机主 Token 上报定时运行状态时请指定 agent_id", "missing_agent_id");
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
      strictCadenceOnCreate: false,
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

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/hook$/.exec(pathname);
  if (method === "GET" && m) {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可查看事件触发器令牌", "owner_or_leader_required")) return true;
    const hook = schedules.getHookAccessInfo(decodeURIComponent(m[1]), { actor });
    const wrapped = withFullHookUrl({ hook }, ctx);
    return sendJson(res, 200, { ok: true, hook: wrapped.hook });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/rotate-hook-token$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可轮换事件触发器令牌", "owner_or_leader_required")) return true;
    const rotated = withFullHookUrl(schedules.rotateHookToken(decodeURIComponent(m[1]), { actor }), ctx);
    return sendJson(res, 200, { ok: true, ...rotated });
  }

  m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m && (method === "PUT" || method === "DELETE")) {
    const scheduleId = m[1];
    const body = method === "PUT" ? await readJsonBody(req) : null;
    const reqAgent = readRequestedAgentId(body, url);
    const rawQueryDriver = String(url.searchParams.get("driver") || url.searchParams.get("expected_driver") || "").trim().toLowerCase();
    const requestedDriver = String(body?.driver || body?.expected_driver || rawQueryDriver || "").trim().toLowerCase();
    const explicitExpectedDriver =
      body?.expected_driver === "edge" || body?.expected_driver === "hub"
        ? body.expected_driver
        : rawQueryDriver === "edge" || rawQueryDriver === "hub"
          ? rawQueryDriver
          : body?.driver === "edge"
            ? "edge"
            : null;
    let targetAgentId = "";
    if (reqAgent && reqAgent !== "__hub__") {
      targetAgentId = reqAgent;
    } else if (requestedDriver === "edge") {
      if (isSelfScheduleActor(actor)) {
        targetAgentId = actor.id;
      } else if (actor?.kind === "owner") {
        return sendError(
          res,
          400,
          method === "DELETE" ? "删除 Edge 定时任务时请指定 agent_id" : "修改 Edge 定时任务时请指定 agent_id",
          "missing_agent_id"
        );
      } else {
        return sendError(res, 403, "无权操作外部自管定时条目", "forbidden");
      }
    } else if (reqAgent !== "__hub__" && requestedDriver !== "hub" && isSelfScheduleActor(actor)) {
      // 未显式声明 agent_id 或 driver 时：
      // 若 Hub 与调用者名下 Edge 定时同名共存，严禁静默抢占某一方，必须返回 409 让调用方显式消除歧义；
      // 仅非 Leader 的 Worker 在只有自己 Edge（或 Hub 不存在）时路由至自身 Edge，Leader/Controller 一律走 Hub。
      const hubSch = schedules?._findHubSchedule(scheduleId);
      const ownSch = store.getSchedule(actor.id, scheduleId);
      const ownEdge = ownSch?.driver === "edge" ? ownSch : null;
      if (hubSch && ownEdge) {
        return sendError(
          res,
          409,
          `同时存在中台定时与自身 Edge 定时（${scheduleId}），请显式指定 agent_id=${actor.id} 或 agent_id=__hub__`,
          "ambiguous_schedule_id"
        );
      }
      if (!isHubManagerActor(actor) && (ownEdge || !hubSch)) {
        targetAgentId = actor.id;
      }
    }

    if (targetAgentId) {
      if (!requireSelfOrOwner(res, actor, targetAgentId, "无权修改其他 Agent 的定时条目")) return true;
      if (method === "PUT") {
        const resSch = withFullHookUrl(
          schedules.upsertForAgent(targetAgentId, scheduleId, body, {
            actor,
            requireCadenceOnNew: true,
            expectedDriver: explicitExpectedDriver,
            mustExist: Boolean(body?.must_exist),
          }),
          ctx
        );
        return sendJson(res, 200, { ok: true, ...resSch });
      }
      const ok = schedules.deleteForAgent(targetAgentId, scheduleId, { actor, expectedDriver: explicitExpectedDriver });
      if (!ok) return sendError(res, 404, "定时条目不存在", "not_found");
      return sendJson(res, 200, { ok: true });
    }

    if (!requireOwnerOrLeader(res, actor, "仅机主或总管 Agent (Leader) 可修改或删除中台定时任务")) return true;
    if (method === "PUT") {
      const explicitHub = requestedDriver === "hub" || reqAgent === "__hub__";
      const resSch = withFullHookUrl(schedules.upsertHubSchedule(scheduleId, body, { actor, explicitHub }), ctx);
      return sendJson(res, 200, { ok: true, ...resSch });
    }
    const ok = schedules.deleteHubSchedule(scheduleId, { actor });
    if (!ok) return sendError(res, 404, "定时条目不存在", "not_found");
    return sendJson(res, 200, { ok: true });
  }
  return false;
}
