// 一次性电脑接入码 HTTP 路由（Issue #310 Phase 2）。
// 公开接口（IP 限流）：
//   POST /api/v1/join/exchange           { code, client_nonce, ... } -> { ok, device_id, token, reconnected }
// 机主接口（owner-only）：
//   POST /api/v1/devices/join-codes      { device_id? }              -> { ok, code_id, code, expires_at, ... }
//   GET  /api/v1/devices/join-codes/:id                              -> { ok, code_id, status, ... }

import { resolveRequestLocale } from "../../core/i18n.mjs";
import { readRawBody, requireOwner, sendJson } from "./helpers.mjs";

const MAX_JOIN_BODY_BYTES = 16 * 1024;

const JOIN_SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
});

function clientIpFromReq(req) {
  return String(req?.socket?.remoteAddress || "unknown").trim() || "unknown";
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function resolveHubUrlForJoin(req, getHubUrl) {
  let configured = "";
  let configuredPath = "";
  let configuredLoopback = true;
  if (typeof getHubUrl === "function") {
    const raw = String(getHubUrl() || "").trim();
    if (raw) {
      try {
        const u = new URL(raw);
        if (u.protocol === "http:" || u.protocol === "https:") {
          configuredPath = u.pathname.replace(/\/+$/, "");
          configured = `${u.origin}${configuredPath}`;
          configuredLoopback = isLoopbackHost(u.hostname);
        }
      } catch {}
    }
  }
  if (configured && !configuredLoopback) return configured;

  const host = String(req?.headers?.host || "").trim();
  if (host) {
    const fwdProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const proto = req?.socket?.encrypted || fwdProto === "https" ? "https" : "http";
    try {
      const u = new URL(`${proto}://${host}`);
      if (u.protocol === "http:" || u.protocol === "https:") {
        return `${u.origin}${configuredPath}`;
      }
    } catch {}
  }
  return configured;
}

async function readJoinJsonBody(req) {
  const buf = await readRawBody(req, MAX_JOIN_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("请求体必须是 JSON 对象");
      err.statusCode = 400;
      err.code = "invalid_body";
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error("JSON 解析失败");
    parseErr.statusCode = 400;
    parseErr.code = "invalid_json";
    throw parseErr;
  }
}

function sendJoinResult(res, result) {
  const headers = { ...JOIN_SECURITY_HEADERS, ...(result.headers || {}) };
  if (result.ok) {
    return sendJson(res, result.statusCode || 200, result.data, headers);
  }
  return sendJson(
    res,
    result.statusCode || 400,
    {
      ok: false,
      error: result.code || "error",
      message: result.message || "Request failed",
      ...(result.extra && typeof result.extra === "object" ? result.extra : {}),
    },
    headers
  );
}

export async function handlePublicJoinRoutes(ctx) {
  const { req, res, url, method, pathname, joinCodeService, configDir, env, processEnv } = ctx;
  if (!joinCodeService) return false;
  if (method !== "POST" || pathname !== "/api/v1/join/exchange") return false;

  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
  const ip = clientIpFromReq(req);

  let body;
  try {
    body = await readJoinJsonBody(req);
  } catch (err) {
    return sendJoinResult(res, {
      ok: false,
      statusCode: err.statusCode || 400,
      code: err.code || "invalid_body",
      message: err.message || "Invalid request body",
    });
  }

  const result = joinCodeService.exchange(body, { ip, locale });
  return sendJoinResult(res, result);
}

export async function handleOwnerJoinCodeRoutes(ctx) {
  const { req, res, url, method, pathname, actor, joinCodeService, getHubUrl, configDir, env, processEnv } = ctx;
  if (!joinCodeService) return false;

  const isIssue = method === "POST" && pathname === "/api/v1/devices/join-codes";
  const statusMatch = method === "GET" ? /^\/api\/v1\/devices\/join-codes\/([^/]+)$/.exec(pathname) : null;
  if (!isIssue && !statusMatch) return false;

  if (!requireOwner(res, actor)) return true;

  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });

  if (statusMatch) {
    let codeId = "";
    try {
      codeId = decodeURIComponent(statusMatch[1]);
    } catch {
      codeId = "";
    }
    const result = joinCodeService.getStatus(codeId, { locale });
    return sendJoinResult(res, result);
  }

  let body;
  try {
    body = await readJoinJsonBody(req);
  } catch (err) {
    return sendJoinResult(res, {
      ok: false,
      statusCode: err.statusCode || 400,
      code: err.code || "invalid_body",
      message: err.message || "Invalid request body",
    });
  }

  const hubUrl = resolveHubUrlForJoin(req, getHubUrl);
  const result = joinCodeService.issue(body, { hubUrl, locale });
  return sendJoinResult(res, result);
}
