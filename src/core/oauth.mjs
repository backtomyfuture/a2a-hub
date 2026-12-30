// MCP OAuth 2.1 + PKCE 核心模块（零外部依赖）。
// 负责元数据发现（RFC 9728 / RFC 8414）、动态注册（RFC 7591）、授权码与 PKCE S256 校验、
// 滚动刷新令牌（含 30 秒并发宽限与超时重放整条吊销）以及 RFC 7009 令牌撤销。

import crypto from "node:crypto";
import { timingSafeEqualStr } from "./access.mjs";
import { MCP_BASE_PATH, buildAgentMcpUrl, normalizeOAuthOrigin, parseOAuthResource } from "./mcp-path.mjs";
import { generateToken, hashToken } from "../store/db.mjs";

export const OAUTH_ACCESS_TOKEN_TTL_SEC = 7200;
export const OAUTH_REFRESH_TOKEN_TTL_SEC = 7_776_000;
export const OAUTH_AUTH_CODE_TTL_MS = 120_000;
export const OAUTH_REFRESH_GRACE_MS = 30_000;
export const OAUTH_MAX_AUTH_CODES = 500;
export const OAUTH_MAX_CLIENTS = 200;
export const OAUTH_ZOMBIE_CLIENT_MAX_AGE_MS = 24 * 3600 * 1000;
export const OAUTH_DCR_WINDOW_MS = 10 * 60 * 1000;
export const OAUTH_DCR_MAX_PER_IP = 60;
export const OAUTH_MAX_DCR_IPS = 5000;
export const OAUTH_AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;
export const OAUTH_AUTH_MAX_FAILS_PER_IP = 10;
export const OAUTH_MAX_AUTH_FAIL_IPS = 5000;
export const OAUTH_CSRF_TTL_MS = 15 * 60 * 1000;
export const OAUTH_MAX_USED_CSRF_NONCES = 5000;

const UNSAFE_DISPLAY_RE = /[\x00-\x1f\x7f-\x9f\u200b-\u200d\ufeff\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;

// 剥离控制字符、Unicode 双向控制符与零宽字符，防止同意页或后台列表出现 RLO 视觉欺骗。
export function sanitizeDisplayText(raw, maxLen = 80) {
  const limit = Number(maxLen) > 0 ? Number(maxLen) : 80;
  return String(raw ?? "")
    .replace(UNSAFE_DISPLAY_RE, "")
    .trim()
    .slice(0, limit);
}

export function normalizeOAuthScope() {
  return "mcp";
}

export function normalizeOAuthResource(raw) {
  const parsed = parseOAuthResource(raw, "");
  return parsed.ok && !parsed.empty ? parsed.resource : "";
}

// RFC 8707 resource 校验：未传则兼容放行；传了则必须精确匹配本 Hub 的通用或合法专属 MCP 资源。
export function isValidOAuthResource(rawResource, origin) {
  const parsed = parseOAuthResource(rawResource, origin);
  return parsed.ok && (parsed.empty || Boolean(parsed.origin && origin));
}

const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "blob:",
  "about:",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);
const LOOPBACK_REDIRECT_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackHostname(hostname) {
  const norm = String(hostname || "").trim().toLowerCase();
  return LOOPBACK_HOSTS.has(norm);
}

export function isLoopbackRemoteAddress(addr) {
  const norm = String(addr || "").trim().toLowerCase();
  return LOOPBACK_REMOTE_ADDRS.has(norm);
}

function isLoopbackRedirectHost(hostname) {
  const norm = String(hostname || "").trim().toLowerCase();
  return LOOPBACK_REDIRECT_HOSTS.has(norm);
}

function firstHeaderSegment(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.split(",")[0].trim();
}

function isValidHostHeader(host) {
  if (!host || host.length > 255) return false;
  if (/[\s@/\\?#\x00-\x1f\x7f]/.test(host)) return false;
  let portStr = "";
  const v6Match = /^\[([0-9A-Fa-f:]+)\](?::(\d{1,5}))?$/.exec(host);
  if (v6Match) {
    portStr = v6Match[2] || "";
  } else {
    const v4Match = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(host);
    if (!v4Match) return false;
    const name = v4Match[1];
    if (!name || name.startsWith(".") || name.endsWith(".") || name.includes("..")) return false;
    portStr = v4Match[2] || "";
  }
  if (portStr) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

// 推导对外 OAuth 发现 Origin：优先使用已配置的非回环 Hub 公网 URL，
// 托管模式（fixedOrigin=true）下严格锁定租户固定 publicUrl，绝不采信请求 Host 或转发头；
// 自托管模式下仅当 TCP 对端为本机回环反代时采信 X-Forwarded-*，其余情况仅参考校验后的 Host。
export function resolveOAuthOrigin(req, getHubUrl, { fixedOrigin = false } = {}) {
  const hubRaw = typeof getHubUrl === "function" ? String(getHubUrl() || "").trim() : String(getHubUrl || "").trim();
  let fallbackOrigin = "http://127.0.0.1:8787";
  if (hubRaw) {
    try {
      const hubUrl = new URL(hubRaw);
      if (hubUrl.protocol === "http:" || hubUrl.protocol === "https:") {
        fallbackOrigin = hubUrl.origin.replace(/\/+$/, "");
        if (fixedOrigin || !isLoopbackHostname(hubUrl.hostname)) {
          return fallbackOrigin;
        }
      }
    } catch {}
  }
  if (fixedOrigin) {
    return fallbackOrigin.replace(/\/+$/, "");
  }

  const trustForwarded = isLoopbackRemoteAddress(req?.socket?.remoteAddress);
  const forwardedHost = trustForwarded ? firstHeaderSegment(req?.headers?.["x-forwarded-host"]) : "";
  const directHost = String(req?.headers?.host || "").trim();
  const candidateHost = forwardedHost || directHost;
  if (isValidHostHeader(candidateHost)) {
    const forwardedProto = trustForwarded
      ? firstHeaderSegment(req?.headers?.["x-forwarded-proto"]).toLowerCase()
      : "";
    const proto = forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : (req?.socket?.encrypted ? "https" : "http");
    try {
      const parsed = new URL(`${proto}://${candidateHost}`);
      if (
        !parsed.username &&
        !parsed.password &&
        parsed.pathname === "/" &&
        !parsed.search &&
        !parsed.hash
      ) {
        return parsed.origin.replace(/\/+$/, "");
      }
    } catch {}
  }

  return fallbackOrigin.replace(/\/+$/, "");
}

export function validateRedirectUri(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 2048) {
    return { ok: false, error: "redirect_uri 必须为 1-2048 字符的非空字符串" };
  }
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: "redirect_uri 不得包含空白或控制字符" };
  }
  if (raw.includes("#")) {
    return { ok: false, error: "redirect_uri 不得包含片段标识符 #" };
  }
  if (raw.includes("@")) {
    return { ok: false, error: "redirect_uri 不得包含 @ 或用户信息" };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "redirect_uri 不是合法 URL" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "redirect_uri 不得包含用户名或口令" };
  }
  const proto = parsed.protocol.toLowerCase();
  if (FORBIDDEN_REDIRECT_SCHEMES.has(proto)) {
    return { ok: false, error: `禁止使用 ${proto} 作为回调地址` };
  }
  if (proto === "https:") {
    if (!parsed.hostname) {
      return { ok: false, error: "https redirect_uri 必须包含域名" };
    }
    return { ok: true, uri: raw };
  }
  if (proto === "http:") {
    if (!isLoopbackRedirectHost(parsed.hostname)) {
      return { ok: false, error: "非回环地址禁止使用明文 http 回调" };
    }
    return { ok: true, uri: raw };
  }
  if (/^[a-z][a-z0-9+.-]*:$/.test(proto)) {
    return { ok: true, uri: raw };
  }
  return { ok: false, error: "不支持的 redirect_uri 协议" };
}

function hasExplicitPort(rawUri) {
  const schemeEnd = rawUri.indexOf("://");
  if (schemeEnd < 0) return false;
  const afterScheme = rawUri.slice(schemeEnd + 3);
  const authority = afterScheme.split(/[/?#]/)[0];
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    return close >= 0 && authority.slice(close + 1).startsWith(":");
  }
  return authority.includes(":");
}

// 授权阶段匹配已注册回调 URI：优先逐字节匹配，并按 RFC 8252 兼容未指定端口的回环动态端口。
export function matchRegisteredRedirectUri(registeredUris, requestedUri) {
  if (!Array.isArray(registeredUris) || !registeredUris.length) return false;
  const check = validateRedirectUri(requestedUri);
  if (!check.ok) return false;
  if (registeredUris.includes(requestedUri)) return true;

  let reqUrl;
  try {
    reqUrl = new URL(requestedUri);
  } catch {
    return false;
  }
  if (reqUrl.protocol !== "http:" || !isLoopbackRedirectHost(reqUrl.hostname)) {
    return false;
  }
  for (const reg of registeredUris) {
    if (typeof reg !== "string") continue;
    let regUrl;
    try {
      regUrl = new URL(reg);
    } catch {
      continue;
    }
    if (
      regUrl.protocol === "http:" &&
      isLoopbackRedirectHost(regUrl.hostname) &&
      !hasExplicitPort(reg) &&
      regUrl.hostname === reqUrl.hostname &&
      regUrl.pathname === reqUrl.pathname &&
      regUrl.search === reqUrl.search
    ) {
      return true;
    }
  }
  return false;
}

export function isValidCodeChallenge(challenge) {
  return typeof challenge === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}

export function verifyPkceS256(codeVerifier, codeChallenge) {
  if (typeof codeVerifier !== "string" || !/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier)) {
    return false;
  }
  if (!isValidCodeChallenge(codeChallenge)) {
    return false;
  }
  const computed = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return timingSafeEqualStr(computed, codeChallenge);
}

function deriveCsrfSecret(csrfSecret, serverSecret) {
  if (csrfSecret) {
    return crypto.createHash("sha256").update("ah-oauth-csrf-v1:").update(csrfSecret).digest();
  }
  if (serverSecret) {
    const keyMaterial = Buffer.isBuffer(serverSecret) ? serverSecret : String(serverSecret);
    if (keyMaterial && keyMaterial.length > 0) {
      return crypto.createHash("sha256").update("ah-oauth-csrf-v1:").update(keyMaterial).digest();
    }
  }
  return crypto.randomBytes(32);
}

export class OAuthService {
  constructor({
    store,
    controllerPresence = null,
    now = () => Date.now(),
    dcrWindowMs = OAUTH_DCR_WINDOW_MS,
    dcrMaxPerIp = OAUTH_DCR_MAX_PER_IP,
    authFailWindowMs = OAUTH_AUTH_FAIL_WINDOW_MS,
    authMaxFailsPerIp = OAUTH_AUTH_MAX_FAILS_PER_IP,
    maxClients = OAUTH_MAX_CLIENTS,
    maxCodes = OAUTH_MAX_AUTH_CODES,
    authCodeTtlMs = OAUTH_AUTH_CODE_TTL_MS,
    accessTokenTtlSec = OAUTH_ACCESS_TOKEN_TTL_SEC,
    refreshTokenTtlSec = OAUTH_REFRESH_TOKEN_TTL_SEC,
    refreshGraceMs = OAUTH_REFRESH_GRACE_MS,
    zombieClientMaxAgeMs = OAUTH_ZOMBIE_CLIENT_MAX_AGE_MS,
    csrfSecret = "",
    serverSecret = "",
  } = {}) {
    this.store = store;
    this.controllerPresence = controllerPresence;
    this._now = typeof now === "function" ? now : () => Date.now();
    this.dcrWindowMs = Number(dcrWindowMs) || OAUTH_DCR_WINDOW_MS;
    this.dcrMaxPerIp = Number(dcrMaxPerIp) || OAUTH_DCR_MAX_PER_IP;
    this.authFailWindowMs = Number(authFailWindowMs) || OAUTH_AUTH_FAIL_WINDOW_MS;
    this.authMaxFailsPerIp = Number(authMaxFailsPerIp) || OAUTH_AUTH_MAX_FAILS_PER_IP;
    this.maxClients = Number(maxClients) || OAUTH_MAX_CLIENTS;
    this.maxCodes = Number(maxCodes) || OAUTH_MAX_AUTH_CODES;
    this.authCodeTtlMs = Number(authCodeTtlMs) || OAUTH_AUTH_CODE_TTL_MS;
    this.accessTokenTtlSec = Number(accessTokenTtlSec) || OAUTH_ACCESS_TOKEN_TTL_SEC;
    this.refreshTokenTtlSec = Number(refreshTokenTtlSec) || OAUTH_REFRESH_TOKEN_TTL_SEC;
    this.refreshGraceMs = Number(refreshGraceMs) || OAUTH_REFRESH_GRACE_MS;
    this.zombieClientMaxAgeMs = Number(zombieClientMaxAgeMs) || OAUTH_ZOMBIE_CLIENT_MAX_AGE_MS;
    this._csrfSecret = deriveCsrfSecret(csrfSecret, serverSecret);

    this._authCodes = new Map();
    this._graceCache = new Map();
    this._dcrRates = new Map();
    this._ownerAuthFails = new Map();
    this._usedCsrfNonces = new Map();
  }

  setNow(nowFn) {
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
  }

  now() {
    return Number(this._now()) || Date.now();
  }

  getProtectedResourceMetadata(origin, agentId = "") {
    const cleanOrigin = normalizeOAuthOrigin(origin) || String(origin || "").replace(/\/+$/, "");
    const resource = agentId ? buildAgentMcpUrl(cleanOrigin, agentId) : `${cleanOrigin}${MCP_BASE_PATH}`;
    return {
      resource,
      authorization_servers: [cleanOrigin],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
    };
  }

  getAuthorizationServerMetadata(origin) {
    const cleanOrigin = normalizeOAuthOrigin(origin) || String(origin || "").replace(/\/+$/, "");
    return {
      issuer: cleanOrigin,
      authorization_endpoint: `${cleanOrigin}/oauth/authorize`,
      token_endpoint: `${cleanOrigin}/oauth/token`,
      registration_endpoint: `${cleanOrigin}/oauth/register`,
      revocation_endpoint: `${cleanOrigin}/oauth/revoke`,
      scopes_supported: ["mcp"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      revocation_endpoint_auth_methods_supported: ["none"],
    };
  }

  _hashAuthorizationIntent(intent = {}) {
    const canonical = JSON.stringify([
      String(intent.client_id ?? ""),
      String(intent.redirect_uri ?? ""),
      String(intent.response_type ?? ""),
      String(intent.code_challenge ?? ""),
      String(intent.code_challenge_method ?? ""),
      normalizeOAuthScope(intent.scope),
      String(intent.resource ?? ""),
      String(intent.state ?? ""),
    ]);
    return crypto.createHash("sha256").update(canonical, "utf8").digest("base64url");
  }

  _verifyCsrfBrowserCookie(rawCookie, ts = this.now()) {
    const c = String(rawCookie || "").trim();
    if (!c) return null;
    const parts = c.split(".");
    if (parts.length !== 3) return null;
    const [expStr, browserToken, mac] = parts;
    if (
      !/^\d+$/.test(expStr) ||
      !/^[A-Za-z0-9_-]{16,64}$/.test(browserToken) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(mac)
    ) {
      return null;
    }
    const exp = Number(expStr);
    if (!Number.isSafeInteger(exp) || exp <= ts) return null;
    const expectedMac = crypto
      .createHmac("sha256", this._csrfSecret)
      .update(`browser-v2:${expStr}.${browserToken}`)
      .digest("base64url");
    if (!timingSafeEqualStr(mac, expectedMac)) return null;
    return { browserToken };
  }

  // 浏览器级绑定 Cookie 与单次表单 nonce 解耦：复用浏览器标识并续期，避免多标签页或切语言互相覆盖。
  ensureCsrfBrowserBinding(existingCookie = "") {
    const ts = this.now();
    const valid = this._verifyCsrfBrowserCookie(existingCookie, ts);
    const exp = ts + OAUTH_CSRF_TTL_MS;
    const browserToken = valid ? valid.browserToken : crypto.randomBytes(16).toString("base64url");
    const payload = `${exp}.${browserToken}`;
    const mac = crypto
      .createHmac("sha256", this._csrfSecret)
      .update(`browser-v2:${payload}`)
      .digest("base64url");
    return { browserToken, browserCookieValue: `${payload}.${mac}` };
  }

  // 无状态 HMAC 签发绑定浏览器标识与完整授权意图的单次表单令牌（防同步篡改 target+resource）。
  issueFormCsrfToken({ browserToken, intent = {} } = {}) {
    const ts = this.now();
    const exp = ts + OAUTH_CSRF_TTL_MS;
    const nonce = crypto.randomBytes(16).toString("base64url");
    const intentHash = this._hashAuthorizationIntent(intent);
    const mac = crypto
      .createHmac("sha256", this._csrfSecret)
      .update(`form-v2:${exp}.${nonce}.${String(browserToken || "")}.${intentHash}`)
      .digest("base64url");
    return `${exp}.${nonce}.${mac}`;
  }

  consumeFormCsrfToken({ browserCookie = "", formToken = "", intent = {} } = {}) {
    const ts = this.now();
    for (const [k, exp] of this._usedCsrfNonces) {
      if (exp <= ts) this._usedCsrfNonces.delete(k);
    }
    const browser = this._verifyCsrfBrowserCookie(browserCookie, ts);
    if (!browser) return { ok: false };
    const f = String(formToken || "").trim();
    const parts = f.split(".");
    if (parts.length !== 3) return { ok: false };
    const [expStr, nonce, mac] = parts;
    if (
      !/^\d+$/.test(expStr) ||
      !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(mac)
    ) {
      return { ok: false };
    }
    const exp = Number(expStr);
    if (!Number.isSafeInteger(exp) || exp <= ts) return { ok: false };
    const intentHash = this._hashAuthorizationIntent(intent);
    const expectedMac = crypto
      .createHmac("sha256", this._csrfSecret)
      .update(`form-v2:${expStr}.${nonce}.${browser.browserToken}.${intentHash}`)
      .digest("base64url");
    if (!timingSafeEqualStr(mac, expectedMac)) return { ok: false };
    if (this._usedCsrfNonces.has(nonce)) return { ok: false };
    while (this._usedCsrfNonces.size >= OAUTH_MAX_USED_CSRF_NONCES) {
      const oldest = this._usedCsrfNonces.keys().next().value;
      if (!oldest) break;
      this._usedCsrfNonces.delete(oldest);
    }
    this._usedCsrfNonces.set(nonce, exp);
    return { ok: true };
  }

  _pruneOwnerAuthFailures(ts) {
    for (const [k, entry] of this._ownerAuthFails) {
      if (entry.resetAt <= ts) this._ownerAuthFails.delete(k);
    }
  }

  checkOwnerAuthRateLimit(ip) {
    const ts = this.now();
    this._pruneOwnerAuthFailures(ts);
    const key = String(ip || "unknown").trim() || "unknown";
    const cur = this._ownerAuthFails.get(key);
    if (!cur || cur.resetAt <= ts) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (cur.count >= this.authMaxFailsPerIp) {
      const retryAfterSec = Math.max(1, Math.ceil((cur.resetAt - ts) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordOwnerAuthFailure(ip) {
    const ts = this.now();
    this._pruneOwnerAuthFailures(ts);
    const key = String(ip || "unknown").trim() || "unknown";
    let cur = this._ownerAuthFails.get(key);
    if (!cur || cur.resetAt <= ts) {
      while (this._ownerAuthFails.size >= OAUTH_MAX_AUTH_FAIL_IPS) {
        const oldest = this._ownerAuthFails.keys().next().value;
        if (!oldest) break;
        this._ownerAuthFails.delete(oldest);
      }
      cur = { count: 1, resetAt: ts + this.authFailWindowMs };
      this._ownerAuthFails.set(key, cur);
    } else {
      cur.count += 1;
    }
    const blocked = cur.count >= this.authMaxFailsPerIp;
    const retryAfterSec = blocked ? Math.max(1, Math.ceil((cur.resetAt - ts) / 1000)) : 0;
    return { blocked, retryAfterSec };
  }

  clearOwnerAuthFailures(ip) {
    const key = String(ip || "unknown").trim() || "unknown";
    this._ownerAuthFails.delete(key);
  }

  _checkDcrRateLimit(ip, ts) {
    const key = String(ip || "unknown").trim() || "unknown";
    for (const [k, entry] of this._dcrRates) {
      if (entry.resetAt <= ts) this._dcrRates.delete(k);
    }
    const cur = this._dcrRates.get(key);
    if (!cur || cur.resetAt <= ts) {
      while (this._dcrRates.size >= OAUTH_MAX_DCR_IPS) {
        const oldest = this._dcrRates.keys().next().value;
        if (!oldest) break;
        this._dcrRates.delete(oldest);
      }
      this._dcrRates.set(key, { count: 1, resetAt: ts + this.dcrWindowMs });
      return true;
    }
    if (cur.count >= this.dcrMaxPerIp) {
      return false;
    }
    cur.count += 1;
    return true;
  }

  registerClient(body = {}, { ip = "" } = {}) {
    const ts = this.now();
    if (!this._checkDcrRateLimit(ip, ts)) {
      return {
        ok: false,
        status: 429,
        error: "too_many_requests",
        error_description: "动态客户端注册请求过于频繁，请稍后再试",
      };
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {
        ok: false,
        status: 400,
        error: "invalid_client_metadata",
        error_description: "请求体必须是 JSON 对象",
      };
    }

    const authMethod = body.token_endpoint_auth_method === undefined
      ? "none"
      : String(body.token_endpoint_auth_method).trim();
    if (authMethod !== "none") {
      return {
        ok: false,
        status: 400,
        error: "invalid_client_metadata",
        error_description: "仅支持公开客户端 token_endpoint_auth_method=none",
      };
    }

    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 20) {
      return {
        ok: false,
        status: 400,
        error: "invalid_redirect_uri",
        error_description: "redirect_uris 必须为 1-20 个回调地址的数组",
      };
    }
    const redirectUris = [];
    for (const item of rawUris) {
      const check = validateRedirectUri(item);
      if (!check.ok) {
        return {
          ok: false,
          status: 400,
          error: "invalid_redirect_uri",
          error_description: check.error,
        };
      }
      if (!redirectUris.includes(check.uri)) {
        redirectUris.push(check.uri);
      }
    }

    const grantTypes = body.grant_types === undefined
      ? ["authorization_code", "refresh_token"]
      : body.grant_types;
    if (
      !Array.isArray(grantTypes) ||
      !grantTypes.length ||
      !grantTypes.includes("authorization_code") ||
      grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")
    ) {
      return {
        ok: false,
        status: 400,
        error: "invalid_client_metadata",
        error_description: "grant_types 必须包含 authorization_code 且仅支持 authorization_code / refresh_token",
      };
    }

    if (body.response_types !== undefined) {
      const rTypes = body.response_types;
      if (!Array.isArray(rTypes) || !rTypes.includes("code") || rTypes.some((r) => r !== "code")) {
        return {
          ok: false,
          status: 400,
          error: "invalid_client_metadata",
          error_description: "response_types 仅支持 code",
        };
      }
    }

    const clientName = sanitizeDisplayText(body.client_name, 120);

    if (this.store.countOAuthClients() >= this.maxClients) {
      this.store.pruneUnusedOAuthClients(this.zombieClientMaxAgeMs, ts);
      if (this.store.countOAuthClients() >= this.maxClients) {
        return {
          ok: false,
          status: 429,
          error: "too_many_clients",
          error_description: "已注册 OAuth 客户端数量已达上限",
        };
      }
    }

    const client = this.store.createOAuthClient({
      clientName,
      redirectUris,
      grantTypes,
      tokenEndpointAuthMethod: "none",
      now: ts,
    });

    return {
      ok: true,
      status: 201,
      payload: {
        client_id: client.client_id,
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        grant_types: client.grant_types,
        response_types: ["code"],
        token_endpoint_auth_method: client.token_endpoint_auth_method,
        client_id_issued_at: Math.floor(client.created_at / 1000),
      },
    };
  }

  _pruneExpiredAuthCodes(ts) {
    for (const [k, entry] of this._authCodes) {
      if (entry.expiresAt <= ts) this._authCodes.delete(k);
    }
  }

  _pruneExpiredGraceCache(ts) {
    for (const [k, entry] of this._graceCache) {
      if (entry.expiresAt <= ts) this._graceCache.delete(k);
    }
  }

  hasActiveAuthCodes(ts = this.now()) {
    this._pruneExpiredAuthCodes(ts);
    return this._authCodes.size > 0;
  }

  clearTransientState() {
    this._authCodes.clear();
    this._graceCache.clear();
    this._dcrRates.clear();
    this._ownerAuthFails.clear();
    this._usedCsrfNonces.clear();
  }

  issueAuthorizationCode({
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod = "S256",
    scope = "mcp",
    resource = "",
    targetKind,
    targetId = "",
    controllerName = "",
  } = {}) {
    if (targetKind !== "agent" && targetKind !== "controller") {
      const err = new Error("不允许绑定该身份类型");
      err.statusCode = 403;
      err.code = "forbidden_target";
      throw err;
    }
    const ts = this.now();
    this._pruneExpiredAuthCodes(ts);
    while (this._authCodes.size >= this.maxCodes) {
      const oldest = this._authCodes.keys().next().value;
      if (!oldest) break;
      this._authCodes.delete(oldest);
    }
    const code = generateToken("ah_oc_");
    this._authCodes.set(code, {
      code,
      clientId: String(clientId),
      redirectUri: String(redirectUri),
      codeChallenge: String(codeChallenge),
      codeChallengeMethod: String(codeChallengeMethod),
      scope: normalizeOAuthScope(scope),
      resource: normalizeOAuthResource(resource),
      targetKind,
      targetId: String(targetId || ""),
      controllerName: sanitizeDisplayText(controllerName, 80),
      expiresAt: ts + this.authCodeTtlMs,
    });
    return { code, expiresIn: Math.floor(this.authCodeTtlMs / 1000) };
  }

  exchangeCode({ code, clientId, redirectUri, codeVerifier, resource = "", origin = "" } = {}) {
    const ts = this.now();
    this._pruneExpiredAuthCodes(ts);
    const rawCode = String(code || "").trim();
    if (!rawCode) {
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        error_description: "缺少授权码 code",
      };
    }

    const entry = this._authCodes.get(rawCode);
    // 授权码严格单次消费：一旦进入兑换校验即删除，避免重放或暴力探测 code_verifier。
    this._authCodes.delete(rawCode);
    if (!entry || entry.expiresAt <= ts) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "授权码无效、已使用或已过期",
      };
    }

    const reqClientId = String(clientId || "").trim();
    if (!reqClientId || entry.clientId !== reqClientId) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "client_id 与授权请求不匹配",
      };
    }

    // 换令牌阶段 redirect_uri 必须与授权阶段严格逐字节一致。
    if (typeof redirectUri !== "string" || entry.redirectUri !== redirectUri) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "redirect_uri 与授权请求不匹配",
      };
    }

    const parsedRes = parseOAuthResource(resource, origin);
    if (!parsedRes.ok) {
      return {
        ok: false,
        status: 400,
        error: "invalid_target",
        error_description: "resource 与当前 Hub MCP 资源不匹配",
      };
    }
    if (!parsedRes.empty) {
      if (entry.resource && entry.resource !== parsedRes.resource) {
        return {
          ok: false,
          status: 400,
          error: "invalid_target",
          error_description: "resource 与授权阶段不一致",
        };
      }
      // 授权时缺传 resource、换票时补传专属 resource，仍必须与签发目标身份及类型一致。
      if (
        parsedRes.kind === "agent" &&
        (entry.targetKind !== "agent" || entry.targetId !== parsedRes.agentId)
      ) {
        return {
          ok: false,
          status: 400,
          error: "invalid_target",
          error_description: "resource 与授权绑定助手不匹配",
        };
      }
    }

    if (entry.codeChallengeMethod !== "S256" || !verifyPkceS256(codeVerifier, entry.codeChallenge)) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "PKCE code_verifier 校验失败",
      };
    }

    const client = this.store.getOAuthClient(entry.clientId);
    if (!client) {
      return {
        ok: false,
        status: 400,
        error: "invalid_client",
        error_description: "OAuth 客户端不存在",
      };
    }

    const accessToken = generateToken("ah_oa_");
    const refreshToken = generateToken("ah_or_");
    const accessExp = ts + this.accessTokenTtlSec * 1000;
    const refreshExp = ts + this.refreshTokenTtlSec * 1000;

    try {
      this.store.transaction(() => {
        let actorId = entry.targetId;
        if (entry.targetKind === "controller") {
          const existingCtl = typeof this.store.findActiveOAuthControllerByClientId === "function"
            ? this.store.findActiveOAuthControllerByClientId(client.client_id)
            : null;
          const nextName = sanitizeDisplayText(entry.controllerName, 80);
          if (existingCtl) {
            actorId = existingCtl.id;
            if (nextName && nextName !== existingCtl.name && typeof this.store.renameController === "function") {
              this.store.renameController(existingCtl.id, nextName);
            }
          } else {
            const created = this.store.createController({
              name: nextName || sanitizeDisplayText(client.client_name, 80) || "OAuth 控制端",
              issueToken: false,
            });
            actorId = created.controller.id;
          }
        } else if (entry.targetKind === "agent") {
          const ag = this.store.getAgent(actorId);
          if (!ag || ag.kind === "device-worker" || ag.kind === "controller") {
            const err = new Error("目标 Agent 不存在或不允许绑定");
            err.statusCode = 400;
            err.code = "invalid_grant";
            throw err;
          }
        } else {
          const err = new Error("不允许绑定该身份类型");
          err.statusCode = 400;
          err.code = "invalid_grant";
          throw err;
        }

        this.store.createOAuthGrant({
          clientId: client.client_id,
          clientName: sanitizeDisplayText(client.client_name, 120),
          actorId,
          scope: normalizeOAuthScope(entry.scope),
          accessTokenHash: hashToken(accessToken),
          accessTokenExpiresAt: accessExp,
          refreshTokenHash: hashToken(refreshToken),
          refreshTokenExpiresAt: refreshExp,
          now: ts,
        });
      });
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: err?.message || "签发授权失败",
      };
    }

    return {
      ok: true,
      status: 200,
      payload: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: this.accessTokenTtlSec,
        refresh_token: refreshToken,
        scope: normalizeOAuthScope(entry.scope),
      },
    };
  }

  _getActiveGrantActor(grant) {
    if (!grant) return null;
    const ag = this.store.getAgent(grant.actor_id);
    if (!ag || ag.kind === "device-worker") return null;
    if (ag.kind === "controller") {
      return ag.enabled && !ag.metadata?.revoked_at ? ag : null;
    }
    return ag;
  }

  _matchesRequestedResource(parsedRes, actor) {
    if (!parsedRes || parsedRes.empty || parsedRes.kind !== "agent") return true;
    return Boolean(
      actor &&
      actor.kind !== "device-worker" &&
      actor.kind !== "controller" &&
      actor.id === parsedRes.agentId
    );
  }

  clearGraceCacheForGrant(grantId) {
    for (const [k, entry] of this._graceCache) {
      if (entry.grantId === grantId) this._graceCache.delete(k);
    }
  }

  clearGraceCacheForActor(actorIdOrKind, maybeActorId = undefined) {
    const actorId = typeof maybeActorId === "string" && maybeActorId ? maybeActorId : actorIdOrKind;
    for (const [k, entry] of this._graceCache) {
      if (entry.actorId === actorId) {
        this._graceCache.delete(k);
      }
    }
  }

  _revokeGrantAndCleanup(grant, ts = this.now()) {
    if (!grant) return null;
    this.clearGraceCacheForGrant(grant.id);
    const revoked = this.store.revokeOAuthGrant(grant.id, ts);
    const ag = this.store.getAgent(grant.actor_id);
    if (ag?.kind === "controller") {
      this.controllerPresence?.endAll?.(grant.actor_id);
      const remaining = this.store.listOAuthGrants({
        actorId: grant.actor_id,
      });
      if (ag.enabled && !ag.metadata?.revoked_at && !ag.has_token && remaining.length === 0) {
        this.store.revokeController(grant.actor_id);
      }
    }
    return revoked;
  }

  revokeGrantById(grantId) {
    const grant = this.store.getOAuthGrant(grantId);
    if (!grant) return null;
    return this._revokeGrantAndCleanup(grant, this.now());
  }

  refreshAccessToken({ refreshToken, clientId = "", resource = "", origin = "" } = {}) {
    const ts = this.now();
    this._pruneExpiredGraceCache(ts);

    const parsedRes = parseOAuthResource(resource, origin);
    if (!parsedRes.ok) {
      return {
        ok: false,
        status: 400,
        error: "invalid_target",
        error_description: "resource 与当前 Hub MCP 资源不匹配",
      };
    }

    const rawRefresh = String(refreshToken || "").trim();
    if (!rawRefresh) {
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        error_description: "缺少 refresh_token",
      };
    }

    const reqClientId = String(clientId || "").trim();
    const digest = hashToken(rawRefresh);
    const currentGrant = this.store.findOAuthGrantByRefreshTokenHash(digest);

    if (currentGrant) {
      if (currentGrant.revoked) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          error_description: "授权已撤销",
        };
      }
      if (reqClientId && currentGrant.client_id !== reqClientId) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          error_description: "client_id 与授权不匹配",
        };
      }
      if (
        currentGrant.refresh_token_expires_at !== null &&
        ts >= Number(currentGrant.refresh_token_expires_at)
      ) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          error_description: "refresh_token 已过期",
        };
      }
      const activeActor = this._getActiveGrantActor(currentGrant);
      if (!activeActor) {
        this._revokeGrantAndCleanup(currentGrant, ts);
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          error_description: "关联身份已失效",
        };
      }
      // 轮换前校验专属 resource 与真实身份 ID/类型一致，避免错配刷新错误轮换令牌。
      if (!this._matchesRequestedResource(parsedRes, activeActor)) {
        return {
          ok: false,
          status: 400,
          error: "invalid_target",
          error_description: "resource 与当前授权身份不匹配",
        };
      }

      const newAccess = generateToken("ah_oa_");
      const newRefresh = generateToken("ah_or_");
      const graceUntil = ts + this.refreshGraceMs;
      const rotated = this.store.rotateOAuthGrantTokens(currentGrant.id, {
        accessTokenHash: hashToken(newAccess),
        accessTokenExpiresAt: ts + this.accessTokenTtlSec * 1000,
        refreshTokenHash: hashToken(newRefresh),
        refreshTokenExpiresAt: ts + this.refreshTokenTtlSec * 1000,
        prevRefreshTokenHash: digest,
        prevGraceUntil: graceUntil,
        expectedRefreshTokenHash: digest,
        now: ts,
      });
      if (!rotated) {
        return {
          ok: false,
          status: 400,
          error: "invalid_grant",
          error_description: "刷新令牌已被并发轮换或撤销",
        };
      }

      const payload = {
        access_token: newAccess,
        token_type: "Bearer",
        expires_in: this.accessTokenTtlSec,
        refresh_token: newRefresh,
        scope: normalizeOAuthScope(currentGrant.scope),
      };
      // 内存短期宽限缓存仅用于吸收双窗口并发刷新，不落盘，超时自动失效。
      this._graceCache.set(digest, {
        grantId: currentGrant.id,
        clientId: currentGrant.client_id,
        actorId: currentGrant.actor_id,
        actorKind: activeActor.kind,
        expiresAt: graceUntil,
        payload,
      });
      return { ok: true, status: 200, payload };
    }

    const prevGrant = this.store.findOAuthGrantByPrevRefreshTokenHash(digest);
    if (!prevGrant || prevGrant.revoked) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "refresh_token 无效或已撤销",
      };
    }
    if (reqClientId && prevGrant.client_id !== reqClientId) {
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "client_id 与授权不匹配",
      };
    }

    const inGrace = prevGrant.prev_grace_until !== null && ts < Number(prevGrant.prev_grace_until);
    if (!inGrace) {
      // 超过 30 秒宽限期重放已轮换的旧 Refresh Token，先于专属 resource 校验立即吊销整条授权，
      // 防止攻击者借错配 resource 绕过重放吊销。
      this._revokeGrantAndCleanup(prevGrant, ts);
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "检测到旧刷新令牌重放，授权已吊销",
      };
    }

    const activePrevActor = this._getActiveGrantActor(prevGrant);
    if (!activePrevActor) {
      this._revokeGrantAndCleanup(prevGrant, ts);
      return {
        ok: false,
        status: 400,
        error: "invalid_grant",
        error_description: "关联身份已失效",
      };
    }

    // 宽限缓存返回前同样校验专属 resource 与真实身份 ID/类型一致。
    if (!this._matchesRequestedResource(parsedRes, activePrevActor)) {
      return {
        ok: false,
        status: 400,
        error: "invalid_target",
        error_description: "resource 与当前授权身份不匹配",
      };
    }

    const cached = this._graceCache.get(digest);
    if (
      cached &&
      cached.grantId === prevGrant.id &&
      cached.clientId === prevGrant.client_id &&
      cached.actorId === activePrevActor.id &&
      cached.actorKind === activePrevActor.kind &&
      ts < cached.expiresAt
    ) {
      return { ok: true, status: 200, payload: cached.payload };
    }

    // 重启后内存宽限缓存未命中但仍在 30 秒宽限期内：严禁二次轮换或覆盖数据库哈希，
    // 直接拒绝但不吊销 grant，确保合法客户端手上的最新令牌保持有效。
    return {
      ok: false,
      status: 400,
      error: "invalid_grant",
      error_description: "刷新令牌已轮换，请使用最新令牌重试",
    };
  }

  revokeToken({ token, clientId = "" } = {}) {
    const raw = String(token || "").trim();
    if (!raw) {
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        error_description: "缺少 token 参数",
      };
    }
    const ts = this.now();
    const digest = hashToken(raw);
    const grant =
      this.store.findOAuthGrantByAccessTokenHash(digest) ||
      this.store.findOAuthGrantByRefreshTokenHash(digest) ||
      this.store.findOAuthGrantByPrevRefreshTokenHash(digest);
    if (!grant) {
      // RFC 7009：对不存在或已失效的令牌同样返回 200。
      return { ok: true, status: 200, revoked: false };
    }
    const reqClientId = String(clientId || "").trim();
    if (reqClientId && grant.client_id !== reqClientId) {
      return { ok: true, status: 200, revoked: false };
    }
    this._revokeGrantAndCleanup(grant, ts);
    return { ok: true, status: 200, revoked: true };
  }
}
