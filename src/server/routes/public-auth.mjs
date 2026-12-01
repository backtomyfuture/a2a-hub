// 免鉴权探针、会话查询与登录/登出。

import { DAEMON_VERSION } from "../../core/config.mjs";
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
    store, broker, approvalPublicKey, approvalPrivateKey, curOwnerToken,
  } = ctx;
  if (method === "GET" && pathname === "/api/v1/health") {
    return sendJson(res, 200, {
      ok: true,
      version: DAEMON_VERSION,
      seq: broker.currentSeq(),
      auth_required: Boolean(curOwnerToken),
    });
  }

  if (method === "GET" && pathname === "/.well-known/agent.json") {
    return sendJson(res, 200, {
      name: "a2a-hub",
      version: DAEMON_VERSION,
      protocol: "a2a-hub-v2",
      approval_public_key: approvalPublicKey,
      auth_required: Boolean(curOwnerToken),
    });
  }

  if (method === "GET" && pathname === "/api/v1/auth/session") {
    const actor = resolveRequestActor(req, {
      ownerToken: curOwnerToken,
      store,
      approvalPrivateKey,
    });
    return sendJson(res, 200, {
      ok: true,
      authenticated: actor.authenticated && actor.kind === "owner",
      auth_required: Boolean(curOwnerToken),
      actor_kind: actor.kind,
    });
  }

  if (method === "POST" && pathname === "/api/v1/auth/login") {
    if (!curOwnerToken) {
      return sendJson(res, 200, { ok: true, authenticated: true, open: true });
    }
    const body = await readJsonBody(req);
    const token = String(body.token || "").trim();
    if (!token || !timingSafeEqualStr(token, curOwnerToken)) {
      return sendError(res, 401, "机主密钥不正确", "invalid_credentials");
    }
    const cookieVal = createSessionCookieValue(curOwnerToken, approvalPrivateKey);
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
