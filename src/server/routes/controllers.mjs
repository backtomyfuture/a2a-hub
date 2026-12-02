// 控制出口凭证：签发、列表、轮换、撤销，仅机主可管理。

import { buildControllerMcpOnboarding } from "../../core/templates.mjs";
import { serializeOAuthGrantSummary } from "../../store/db.mjs";
import { readJsonBody, requireOwner, sendError, sendJson } from "./helpers.mjs";

function mcpOnboardingFor(ctx, controller, token) {
  return buildControllerMcpOnboarding({
    hubUrl: ctx.getHubUrl(),
    token,
    name: controller?.name,
  });
}

export async function handleControllerRoutes(ctx) {
  const { req, res, method, pathname, actor, store, controllerPresence } = ctx;

  if (method === "GET" && pathname === "/api/v1/admin/controllers") {
    if (!requireOwner(res, actor)) return true;
    const allCtlGrants = typeof store.listOAuthGrants === "function"
      ? store.listOAuthGrants({ actorKind: "controller", includeRevoked: true })
      : [];
    const grantsByCtl = new Map();
    for (const g of allCtlGrants) {
      if (!grantsByCtl.has(g.actor_id)) grantsByCtl.set(g.actor_id, []);
      grantsByCtl.get(g.actor_id).push(g);
    }
    const credentials = store.listControllers().map((cred) => {
      const allGrants = grantsByCtl.get(cred.id) || [];
      const activeGrants = allGrants.filter((g) => !g.revoked).map(serializeOAuthGrantSummary);
      return {
        ...cred,
        via_oauth: !cred.has_token && allGrants.length > 0,
        oauth_grants: activeGrants,
      };
    });
    const sessions = typeof controllerPresence?.list === "function" ? controllerPresence.list() : [];
    const namedSessions = sessions.map((session) => ({
      ...session,
      name: session.name || store.resolveActorName(session.controller_id),
    }));
    const convertibleLeaders = store.listAgents()
      .filter((a) => a.kind !== "device-worker" && a.role === "leader")
      .map((a) => ({
        id: a.id,
        name: a.name,
        platform: a.platform,
        enabled: Boolean(a.enabled),
        last_seen_at: a.last_seen_at ?? null,
        has_token: Boolean(a.has_token),
      }));
    return sendJson(res, 200, {
      ok: true,
      mcp_url: `${String(ctx.getHubUrl() || "").replace(/\/+$/, "")}/api/v1/mcp`,
      credentials,
      sessions: namedSessions,
      convertible_leaders: convertibleLeaders,
    });
  }

  if (method === "POST" && pathname === "/api/v1/admin/controllers") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    if (body && Object.prototype.hasOwnProperty.call(body, "id")) {
      return sendError(res, 400, "控制端凭证 id 由中台签发，不能自行指定", "invalid_id");
    }
    try {
      const { controller, token } = store.createController({ name: body.name });
      return sendJson(res, 201, {
        ok: true,
        controller,
        token,
        mcp_onboarding: mcpOnboardingFor(ctx, controller, token),
      });
    } catch (err) {
      const status = Number(err?.statusCode) || 400;
      return sendError(res, status, err.message, err.code || "create_failed");
    }
  }

  let m = /^\/api\/v1\/admin\/controllers\/([^/]+)\/rotate$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    try {
      const id = decodeURIComponent(m[1]);
      const rotated = store.rotateControllerToken(id);
      if (!rotated) return sendError(res, 404, "控制端凭证不存在", "not_found");
      ctx.oauthService?.clearGraceCacheForActor?.("controller", id);
      controllerPresence?.endAll?.(id);
      return sendJson(res, 200, {
        ok: true,
        controller: rotated.controller,
        token: rotated.token,
        mcp_onboarding: mcpOnboardingFor(ctx, rotated.controller, rotated.token),
      });
    } catch (err) {
      const status = Number(err?.statusCode) || 400;
      return sendError(res, status, err.message, err.code || "rotate_failed");
    }
  }

  m = /^\/api\/v1\/admin\/controllers\/([^/]+)\/revoke$/.exec(pathname);
  if ((method === "POST" || method === "DELETE") && m) {
    if (!requireOwner(res, actor)) return true;
    const id = decodeURIComponent(m[1]);
    const revoked = store.revokeController(id);
    if (!revoked) return sendError(res, 404, "控制端凭证不存在", "not_found");
    ctx.oauthService?.clearGraceCacheForActor?.("controller", id);
    controllerPresence?.endAll?.(id);
    return sendJson(res, 200, { ok: true, controller: revoked });
  }

  m = /^\/api\/v1\/admin\/agents\/([^/]+)\/convert-to-controller$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const id = decodeURIComponent(m[1]);
    const converted = store.convertLeaderAgentToController(id);
    // 清理旧 agent 宽限缓存失败不得吞掉刚签发的一次性 ah_ctl_ 凭证。
    try {
      ctx.oauthService?.clearGraceCacheForActor?.("agent", id);
    } catch {}
    return sendJson(res, 200, {
      ok: true,
      controller: converted.controller,
      token: converted.token,
      mcp_onboarding: mcpOnboardingFor(ctx, converted.controller, converted.token),
    });
  }

  return false;
}
