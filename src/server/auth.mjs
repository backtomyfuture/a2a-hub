// 统一身份认证与路由级访问控制（v2.0）。
// 区分四种上下文：
// - owner：持机主 Bearer Token 或已验签 HttpOnly 会话 Cookie（全权限，含机主审批）
// - device：持电脑设备 Token（仅可同步自身 workers.json、长轮询并操作所属 worker 任务）
// - agent：持独立 Agent Token 或 OAuth 2.1 Token（仅可读写自己身份与名下任务；仅 role=leader 允许派单与拉取 updates）
// - controller：持 OAuth 2.1 控制端 Token（权限对齐 Leader 控制面，不登记为 Agent，不能审批或改系统设置）

import crypto from "node:crypto";
import {
  actorCanAccessFile,
  actorCanControlTaskAsSender,
  actorCanOperateTaskAsWorker,
  actorCanReadTask,
  actorCanSeeTask,
  deviceOwnsAgent,
  isLeaderLikeActor,
  isSelfIdentifiedSender,
  resolveSenderFromNode,
  timingSafeEqualStr,
} from "../core/access.mjs";
import { hashToken } from "../store/db.mjs";

export const SESSION_COOKIE_NAME = "ah_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

const SESSION_KEY_CACHE_MAX = 8;
const _sessionSigningKeyCache = new Map();

function sessionSigningKey(ownerToken, serverSecret = "") {
  const cacheKey = `${ownerToken || ""}\0${serverSecret || ""}`;
  const cached = _sessionSigningKeyCache.get(cacheKey);
  if (cached) return cached;
  const material = `sess:${ownerToken || ""}:${serverSecret || ""}`;
  const key = crypto.createHash("sha256").update(material, "utf8").digest();
  if (_sessionSigningKeyCache.size >= SESSION_KEY_CACHE_MAX) {
    const oldest = _sessionSigningKeyCache.keys().next().value;
    if (oldest !== undefined) _sessionSigningKeyCache.delete(oldest);
  }
  _sessionSigningKeyCache.set(cacheKey, key);
  return key;
}

export function createSessionCookieValue(ownerToken, serverSecret = "", now = Date.now()) {
  const exp = now + SESSION_TTL_MS;
  const payload = String(exp);
  const sig = crypto
    .createHmac("sha256", sessionSigningKey(ownerToken, serverSecret))
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionCookieValue(rawValue, ownerToken, serverSecret = "", now = Date.now()) {
  if (!ownerToken) return false;
  const parts = String(rawValue || "").split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= now) return false;
  const expectedSig = crypto
    .createHmac("sha256", sessionSigningKey(ownerToken, serverSecret))
    .update(expStr)
    .digest("base64url");
  return timingSafeEqualStr(sig, expectedSig);
}

export function parseCookies(req) {
  const raw = String(req.headers.cookie || "");
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // 其他站点写入的畸形百分号编码不得让本次鉴权整段崩溃。
      out[k] = v;
    }
  }
  return out;
}

function hasExplicitAuthorizationHeader(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== "object") return false;
  return Object.prototype.hasOwnProperty.call(headers, "authorization") && headers.authorization !== undefined;
}

function extractHeaderBearer(req) {
  const raw = req?.headers?.authorization;
  const auth = Array.isArray(raw) ? String(raw[0] || "") : String(raw || "");
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : "";
}

function normalizeHostedOwnerActor(resolved) {
  if (!resolved || typeof resolved !== "object") return null;
  if (resolved.authenticated !== true || resolved.kind !== "owner" || resolved.id !== "owner") {
    return null;
  }
  return {
    id: "owner",
    kind: "owner",
    authenticated: true,
    viaCookie: resolved.viaCookie !== false,
    csrfToken: typeof resolved.csrfToken === "string" ? resolved.csrfToken : "",
  };
}

function resolveBearerActor(req, { ownerToken = "", store, now = Date.now(), recordOAuthUsage = true, hosted = false } = {}) {
  const headerBearer = extractHeaderBearer(req);
  if (!headerBearer) {
    return { kind: "anonymous", authenticated: false, invalidToken: true };
  }
  if (!hosted && ownerToken && timingSafeEqualStr(headerBearer, ownerToken)) {
    return { kind: "owner", id: "owner", authenticated: true };
  }
  if (headerBearer.startsWith("ah_oa_")) {
    const oaMatch = typeof store?.authenticateOAuthAccessToken === "function"
      ? store.authenticateOAuthAccessToken(headerBearer, now, { recordUsage: recordOAuthUsage })
      : null;
    if (oaMatch?.ok) {
      const actor = actorFromDbMatch(oaMatch);
      if (actor) return actor;
    }
    return { kind: "anonymous", authenticated: false, invalidToken: true };
  }
  const actor = actorFromDbMatch(store?.authenticateToken?.(headerBearer, now));
  if (actor) return actor;
  return { kind: "anonymous", authenticated: false, invalidToken: true };
}

function actorFromDbMatch(dbMatch) {
  if (!dbMatch) return null;
  if (dbMatch.actorType === "device") {
    return {
      kind: "device",
      id: dbMatch.device.id,
      device: dbMatch.device,
      authenticated: true,
    };
  }
  if (dbMatch.actorType === "agent") {
    return {
      kind: "agent",
      id: dbMatch.agent.id,
      role: dbMatch.agent.role,
      agent: dbMatch.agent,
      authenticated: true,
      ...(dbMatch.viaOAuth
        ? {
            viaOAuth: true,
            oauthGrantId: dbMatch.oauthGrantId,
            oauthClientId: dbMatch.oauthClientId,
          }
        : {}),
    };
  }
  if (dbMatch.actorType === "controller") {
    return {
      kind: "controller",
      id: dbMatch.controller.id,
      role: "controller",
      controller: dbMatch.controller,
      authenticated: true,
      ...(dbMatch.viaOAuth
        ? {
            viaOAuth: true,
            oauthGrantId: dbMatch.oauthGrantId,
            oauthClientId: dbMatch.oauthClientId,
          }
        : {}),
    };
  }
  return null;
}

export function resolveRequestActor(
  req,
  { ownerToken = "", store, serverSecret = "", now = Date.now(), recordOAuthUsage = true, hosted = false } = {}
) {
  // 显式携带 Authorization（含空串、非 Bearer 或非法令牌）一律不得降级为 Cookie 会话。
  if (hasExplicitAuthorizationHeader(req)) {
    return resolveBearerActor(req, { ownerToken, store, now, recordOAuthUsage, hosted });
  }
  if (hosted) {
    return { kind: "anonymous", authenticated: false, invalidToken: false };
  }

  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME] && verifySessionCookieValue(cookies[SESSION_COOKIE_NAME], ownerToken, serverSecret, now)) {
    return { kind: "owner", id: "owner", viaCookie: true, authenticated: true };
  }

  return { kind: "anonymous", authenticated: false, invalidToken: false };
}

export async function resolveRequestActorAsync(
  req,
  {
    ownerToken = "",
    store,
    serverSecret = "",
    now = Date.now(),
    recordOAuthUsage = true,
    hosted = false,
    hostedPolicy = null,
  } = {}
) {
  // 显式携带 Authorization（含空串、非 Bearer 或非法令牌）一律不得降级为 Cookie 或托管会话。
  if (hasExplicitAuthorizationHeader(req)) {
    return resolveBearerActor(req, { ownerToken, store, now, recordOAuthUsage, hosted });
  }

  if (hosted) {
    if (hostedPolicy && typeof hostedPolicy.resolveOwner === "function") {
      const resolved = await hostedPolicy.resolveOwner(req);
      const owner = normalizeHostedOwnerActor(resolved);
      if (owner) return owner;
    }
    return { kind: "anonymous", authenticated: false, invalidToken: false };
  }

  return resolveRequestActor(req, { ownerToken, store, serverSecret, now, recordOAuthUsage, hosted: false });
}

export function checkSpoofedHeader(req, actor) {
  const xNode = req.headers["x-a2a-node"];
  if (!xNode) return null;
  if (actor.kind === "owner") return null;
  if (String(xNode).trim() !== actor.id) {
    return `X-A2A-Node (${xNode}) 与当前凭据 (${actor.id}) 不符`;
  }
  return null;
}

export function buildSetSessionCookieHeader(req, tokenValue, { clear = false } = {}) {
  const isHttps = req.socket?.encrypted || String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? "" : encodeURIComponent(tokenValue)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    clear ? "Max-Age=0" : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export {
  actorCanAccessFile,
  actorCanControlTaskAsSender,
  actorCanOperateTaskAsWorker,
  actorCanReadTask,
  actorCanSeeTask,
  deviceOwnsAgent,
  hashToken,
  isLeaderLikeActor,
  isSelfIdentifiedSender,
  resolveSenderFromNode,
  timingSafeEqualStr,
};
