// 控制出口凭证：签发、列表、轮换、撤销，仅机主可管理。

import { isControlPlaneLeader } from "../../core/control-plane.mjs";
import { buildControllerMcpOnboarding } from "../../core/templates.mjs";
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
    const credentials = store.listControllers();
    const sessions = typeof controllerPresence?.list === "function" ? controllerPresence.list() : [];
    const namedSessions = sessions.map((session) => ({
      ...session,
      name: session.name || store.resolveActorName(session.controller_id),
    }));
    const controlPlaneLeaders = store
      .listAgents()
      .filter((agent) => isControlPlaneLeader(agent))
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        platform: agent.platform,
        kind: agent.kind,
      }));
    return sendJson(res, 200, {
      ok: true,
      mcp_url: `${String(ctx.getHubUrl() || "").replace(/\/+$/, "")}/api/v1/mcp`,
      credentials,
      sessions: namedSessions,
      control_plane_leaders: controlPlaneLeaders,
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
      const rotated = store.rotateControllerToken(decodeURIComponent(m[1]));
      if (!rotated) return sendError(res, 404, "控制端凭证不存在", "not_found");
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
    controllerPresence?.endAll?.(id);
    return sendJson(res, 200, { ok: true, controller: revoked });
  }

  return false;
}
