// 免鉴权探针、会话查询与登录/登出。

import { DAEMON_VERSION } from "../../core/config.mjs";
import { verifyHostedCookieWriteCsrf } from "../../core/hosted-policy.mjs";
import { resolveConfiguredHubLocale } from "../../core/i18n.mjs";
import {
  buildSetSessionCookieHeader,
  createSessionCookieValue,
  resolveRequestActorAsync,
  timingSafeEqualStr,
} from "../auth.mjs";
import { readJsonBody, sendError, sendJson } from "./helpers.mjs";

export async function handlePublicAuthRoutes(ctx) {
  const {
    req, res, method, pathname,
    store, broker, serverSecret, curOwnerToken, configDir, env, processEnv,
    hosted = false, hostedPolicy = null, hostedOrigin = "",
  } = ctx;
  if (method === "GET" && pathname === "/api/v1/health") {
    return sendJson(res, 200, {
      ok: true,
      version: DAEMON_VERSION,
      seq: broker.currentSeq(),
      auth_required: true,
      ...(hosted ? { hosted: true } : {}),
    });
  }

  if (method === "GET" && pathname === "/.well-known/agent.json") {
    return sendJson(res, 200, {
      name: "a2a-hub",
      version: DAEMON_VERSION,
      protocol: "a2a-hub-v2",
      auth_required: true,
    });
  }

  if (method === "GET" && pathname === "/api/v1/auth/session") {
    const actor = await resolveRequestActorAsync(req, {
      ownerToken: curOwnerToken,
      store,
      serverSecret,
      hosted,
      hostedPolicy,
    });
    const isOwner = Boolean(actor.authenticated && actor.kind === "owner");
    return sendJson(res, 200, {
      ok: true,
      authenticated: isOwner,
      auth_required: true,
      ...(hosted
        ? {
            hosted: true,
            csrf_token: isOwner ? (actor.csrfToken || "") : null,
            capabilities: isOwner ? {
              outbound: hostedPolicy?.allowOutbound === true,
              mcp_events: hostedPolicy?.allowOutbound === true,
            } : null,
          }
        : {}),
      actor_kind: actor.kind,
      locale: resolveConfiguredHubLocale({ env, configDir, processEnv }),
    });
  }

  if (method === "POST" && pathname === "/api/v1/auth/login") {
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用机主口令登录，请通过平台登录入口进入", "hosted_login_disabled");
    }
    const body = await readJsonBody(req);
    const token = String(body.token || "").trim();
    if (!curOwnerToken || !token || !timingSafeEqualStr(token, curOwnerToken)) {
      return sendError(res, 401, "机主密钥不正确", "invalid_credentials");
    }
    const cookieVal = createSessionCookieValue(curOwnerToken, serverSecret);
    return sendJson(
      res,
      200,
      { ok: true, authenticated: true },
      { "Set-Cookie": buildSetSessionCookieHeader(req, cookieVal) }
    );
  }

  if (method === "POST" && pathname === "/api/v1/auth/logout") {
    if (hosted) {
      const actor = await resolveRequestActorAsync(req, {
        ownerToken: "",
        store,
        serverSecret,
        hosted: true,
        hostedPolicy,
      });
      const isCookieOwner = Boolean(actor.authenticated && actor.kind === "owner" && actor.viaCookie);
      const csrfCheck = verifyHostedCookieWriteCsrf(req, {
        expectedOrigin: hostedOrigin,
        expectedCsrfToken: isCookieOwner ? actor.csrfToken : "",
        requireCsrfToken: isCookieOwner,
      });
      if (!csrfCheck.ok) {
        return sendError(res, 403, csrfCheck.error, csrfCheck.reason || "csrf_forbidden");
      }
      await hostedPolicy.logout(req, res);
      if (res.writableEnded || res.destroyed) return true;
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": buildSetSessionCookieHeader(req, "", { clear: true }) }
    );
  }
  return false;
}
