// OAuth 控制端授权列表与撤销（已并入 agents 表 kind='controller'），仅机主可管理。

import { serializeOAuthGrantSummary } from "../../store/db.mjs";
import { requireOwner, sendError, sendJson } from "./helpers.mjs";

export async function handleControllerRoutes(ctx) {
  const { res, method, pathname, actor, store, controllerPresence } = ctx;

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
    const ctlAgents = store.listAgents({ kind: "controller" });
    const credentials = ctlAgents.map((ag) => {
      const allGrants = grantsByCtl.get(ag.id) || [];
      const activeGrants = allGrants.filter((g) => !g.revoked).map(serializeOAuthGrantSummary);
      const revokedAt = ag.metadata?.revoked_at ?? (ag.enabled ? null : ag.updated_at ?? null);
      const revoked = !ag.enabled || Boolean(ag.metadata?.revoked_at);
      return {
        id: ag.id,
        name: ag.name,
        token_prefix: ag.token_prefix || "",
        has_token: Boolean(ag.has_token),
        revoked,
        revoked_at: revoked ? revokedAt : null,
        created_at: ag.created_at,
        updated_at: ag.updated_at,
        via_oauth: true,
        oauth_grants: activeGrants,
      };
    });
    const sessions = typeof controllerPresence?.list === "function" ? controllerPresence.list() : [];
    const namedSessions = sessions.map((session) => ({
      ...session,
      name: session.name || store.resolveActorName(session.controller_id),
    }));
    return sendJson(res, 200, {
      ok: true,
      mcp_url: `${String(ctx.getHubUrl() || "").replace(/\/+$/, "")}/api/v1/mcp`,
      credentials,
      sessions: namedSessions,
    });
  }

  const m = /^\/api\/v1\/admin\/controllers\/([^/]+)\/revoke$/.exec(pathname);
  if ((method === "POST" || method === "DELETE") && m) {
    if (!requireOwner(res, actor)) return true;
    const id = decodeURIComponent(m[1]);
    const revoked = store.revokeController(id);
    if (!revoked) return sendError(res, 404, "控制端凭证不存在", "not_found");
    ctx.oauthService?.clearGraceCacheForActor?.(id);
    controllerPresence?.endAll?.(id);
    return sendJson(res, 200, { ok: true, controller: revoked });
  }

  return false;
}
