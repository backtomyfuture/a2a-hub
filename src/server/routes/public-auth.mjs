// 免鉴权探针、会话查询与登录/登出。

import { DAEMON_VERSION } from "../../core/config.mjs";
import { isEnLocale, resolveConfiguredHubLocale, resolveRequestLocale } from "../../core/i18n.mjs";
import {
  buildSetSessionCookieHeader,
  createSessionCookieValue,
  resolveRequestActor,
  timingSafeEqualStr,
} from "../auth.mjs";
import { readJsonBody, sendError, sendJson } from "./helpers.mjs";

export async function handlePublicAuthRoutes(ctx) {
  const {
    req, res, url, method, pathname,
    store, broker, joinCodeService, serverSecret, curOwnerToken, configDir, env, processEnv,
  } = ctx;
  if (method === "GET" && pathname === "/api/v1/health") {
    return sendJson(res, 200, {
      ok: true,
      version: DAEMON_VERSION,
      seq: broker.currentSeq(),
      auth_required: true,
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
    const actor = resolveRequestActor(req, {
      ownerToken: curOwnerToken,
      store,
      serverSecret,
    });
    const isOwner = Boolean(actor.authenticated && actor.kind === "owner");
    const reqLocale = resolveRequestLocale(req, { url, env, configDir, processEnv });
    let capabilities = undefined;
    if (isOwner) {
      const enabled = Boolean(joinCodeService);
      capabilities = {
        device_pairing: enabled,
        device_pairing_reason: enabled
          ? ""
          : isEnLocale(reqLocale)
            ? "One-command device onboarding is not enabled on this hub."
            : "当前中台未启用一键接入电脑功能。",
      };
    }
    return sendJson(res, 200, {
      ok: true,
      authenticated: isOwner,
      auth_required: true,
      actor_kind: actor.kind,
      locale: resolveConfiguredHubLocale({ env, configDir, processEnv }),
      ...(capabilities ? { capabilities } : {}),
    });
  }

  if (method === "POST" && pathname === "/api/v1/auth/login") {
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
    return sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": buildSetSessionCookieHeader(req, "", { clear: true }) }
    );
  }
  return false;
}
