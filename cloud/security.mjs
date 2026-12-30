// 云端安全原语：严格 Host/代理头解析、__Host- Cookie 与 CSRF、同源校验、日志与错误脱敏、路径防逃逸。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PORTAL_SESSION_COOKIE = "__Host-ah_cloud_session";
export const PORTAL_CSRF_COOKIE = "X-AH-CLOUD-CSRF";
export const TENANT_SESSION_COOKIE = "__Host-ah_tenant_session";
export const TENANT_CSRF_COOKIE = "X-AH-CSRF";
export const TENANT_SSO_NONCE_COOKIE = "__Host-ah_sso_nonce";

export const DEFAULT_TRUSTED_PROXIES = Object.freeze([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

export const RESERVED_SLUGS = new Set([
  "_cloud",
  "about",
  "account",
  "accounts",
  "admin",
  "api",
  "app",
  "assets",
  "auth",
  "billing",
  "blog",
  "cdn",
  "cloud",
  "console",
  "dashboard",
  "delete",
  "demo",
  "dev",
  "docs",
  "download",
  "downloads",
  "export",
  "exports",
  "files",
  "ftp",
  "gateway",
  "health",
  "help",
  "hooks",
  "hub",
  "imap",
  "internal",
  "legal",
  "local",
  "localhost",
  "login",
  "logout",
  "mail",
  "mcp",
  "media",
  "metrics",
  "mx",
  "ns",
  "ns1",
  "ns2",
  "oauth",
  "pair",
  "platform",
  "pop",
  "portal",
  "privacy",
  "proxy",
  "public",
  "register",
  "root",
  "security",
  "signup",
  "smtp",
  "ssh",
  "sso",
  "staging",
  "static",
  "status",
  "support",
  "system",
  "tenant",
  "tenants",
  "terms",
  "test",
  "vpn",
  "webhook",
  "webhooks",
  "ws",
  "wss",
  "www",
]);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;

export function isValidTenantSlug(slug) {
  if (typeof slug !== "string") return false;
  if (slug.length < 3 || slug.length > 30) return false;
  if (!SLUG_RE.test(slug)) return false;
  if (slug.includes("--")) return false;
  return true;
}

export function isReservedSlug(slug) {
  const norm = String(slug || "").trim().toLowerCase();
  return !norm || RESERVED_SLUGS.has(norm);
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex");
}

export function hmacSha256Hex(secret, input) {
  return crypto.createHmac("sha256", String(secret || "")).update(String(input ?? ""), "utf8").digest("hex");
}

export function randomTokenBase64Url(byteLen = 24) {
  return crypto.randomBytes(byteLen).toString("base64url");
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function normalizeHostValue(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s.length > 255) return null;
  if (/[\s,@/\\?#\x00-\x1f\x7f]/.test(s)) return null;
  const v6 = /^\[([0-9a-f:]+)\](?::(\d{1,5}))?$/.exec(s);
  if (v6) {
    const port = v6[2] ? Number(v6[2]) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
    return { hostname: `[${v6[1]}]`, port, host: port ? `[${v6[1]}]:${port}` : `[${v6[1]}]` };
  }
  const v4 = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s);
  if (!v4) return null;
  const hostname = v4[1];
  if (!hostname || hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) return null;
  const port = v4[2] ? Number(v4[2]) : null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  return { hostname, port, host: port ? `${hostname}:${port}` : hostname };
}

export function normalizeAddress(addr) {
  const s = String(addr || "").trim().toLowerCase();
  if (!s) return "";
  return s.startsWith("::ffff:") ? s.slice(7) : s;
}

export function isTrustedProxyAddress(remoteAddress, trustedProxies = DEFAULT_TRUSTED_PROXIES) {
  const norm = normalizeAddress(remoteAddress);
  if (!norm) return false;
  for (const item of trustedProxies || DEFAULT_TRUSTED_PROXIES) {
    if (normalizeAddress(item) === norm) return true;
  }
  return false;
}

export function resolveClientIp(req, { trustProxy = false, trustedProxies = DEFAULT_TRUSTED_PROXIES } = {}) {
  const remote = String(req?.socket?.remoteAddress || "");
  if (trustProxy && isTrustedProxyAddress(remote, trustedProxies)) {
    const realIp = String(req.headers?.["x-real-ip"] || "").trim();
    if (realIp && realIp.length <= 64 && /^[a-fA-F0-9:.]+$/.test(realIp)) {
      return normalizeAddress(realIp);
    }
    const xff = String(req.headers?.["x-forwarded-for"] || "").trim();
    if (xff) {
      const first = xff.split(",")[0].trim();
      if (first && first.length <= 64 && /^[a-fA-F0-9:.]+$/.test(first)) {
        return normalizeAddress(first);
      }
    }
  }
  return normalizeAddress(remote) || "unknown";
}

// 拒绝不可信来源伪造转发头，并严格按固定主站与单层租户子域分流。
export function classifyCloudHost(req, {
  portalHost,
  tenantBaseDomain,
  protocol = "https",
  trustProxy = false,
  trustedProxies = DEFAULT_TRUSTED_PROXIES,
} = {}) {
  const rawHostHeader = req?.headers?.host;
  if (Array.isArray(rawHostHeader) || !rawHostHeader) {
    return { ok: false, status: 400, code: "missing_host", reason: "Missing or duplicate Host header" };
  }
  const fromTrustedProxy = Boolean(trustProxy && isTrustedProxyAddress(req?.socket?.remoteAddress, trustedProxies));
  const xfh = req?.headers?.["x-forwarded-host"];
  if (xfh !== undefined && !fromTrustedProxy) {
    return { ok: false, status: 400, code: "spoofed_forwarded_header", reason: "Untrusted X-Forwarded-Host header" };
  }
  const xfp = req?.headers?.["x-forwarded-proto"];
  if (xfp !== undefined && !fromTrustedProxy) {
    return { ok: false, status: 400, code: "spoofed_forwarded_header", reason: "Untrusted X-Forwarded-Proto header" };
  }

  const parsedReq = normalizeHostValue(rawHostHeader);
  if (!parsedReq) {
    return { ok: false, status: 400, code: "invalid_host", reason: "Invalid Host header" };
  }
  const parsedPortal = normalizeHostValue(portalHost);
  const parsedBase = normalizeHostValue(tenantBaseDomain);
  if (!parsedPortal || !parsedBase) {
    return { ok: false, status: 500, code: "misconfigured_host", reason: "Cloud host configuration invalid" };
  }

  // 如果来自可信反代且存在 X-Forwarded-Host / X-Forwarded-Proto，须与配置严格一致，防止反代漂移或伪造多值。
  if (fromTrustedProxy && xfh !== undefined) {
    if (Array.isArray(xfh) || String(xfh).includes(",")) {
      return { ok: false, status: 400, code: "forwarded_host_mismatch", reason: "Duplicate X-Forwarded-Host values are forbidden" };
    }
    const parsedXfh = normalizeHostValue(String(xfh).trim());
    if (!parsedXfh || parsedXfh.hostname !== parsedReq.hostname) {
      return { ok: false, status: 400, code: "forwarded_host_mismatch", reason: "X-Forwarded-Host mismatches Host" };
    }
  }
  if (fromTrustedProxy && xfp !== undefined) {
    if (Array.isArray(xfp) || String(xfp).includes(",")) {
      return { ok: false, status: 400, code: "forwarded_proto_mismatch", reason: "Duplicate X-Forwarded-Proto values are forbidden" };
    }
    const normXfp = String(xfp).trim().toLowerCase();
    if (normXfp !== String(protocol || "https").toLowerCase()) {
      return { ok: false, status: 400, code: "forwarded_proto_mismatch", reason: "X-Forwarded-Proto mismatches configured protocol" };
    }
  }

  // 严格匹配主站（端口若配置则必须精确一致）
  const portalPortMatches = parsedPortal.port === null
    ? (parsedReq.port === null || parsedReq.port === 443 || parsedReq.port === 80)
    : parsedReq.port === parsedPortal.port;
  if (parsedReq.hostname === parsedPortal.hostname && portalPortMatches) {
    return { ok: true, kind: "portal", host: parsedPortal.host, hostname: parsedPortal.hostname, fromTrustedProxy };
  }

  // 严格匹配单层子域：<slug>.<tenantBaseDomain>
  const suffix = `.${parsedBase.hostname}`;
  const basePortMatches = parsedBase.port === null
    ? (parsedReq.port === null || parsedReq.port === 443 || parsedReq.port === 80)
    : parsedReq.port === parsedBase.port;
  if (basePortMatches && parsedReq.hostname.endsWith(suffix)) {
    const prefix = parsedReq.hostname.slice(0, -suffix.length);
    // 禁止多层子域（如 a.b.base）
    if (!prefix || prefix.includes(".")) {
      return { ok: false, status: 404, code: "invalid_tenant_host", reason: "Multi-level subdomain is not allowed" };
    }
    if (!isValidTenantSlug(prefix) || isReservedSlug(prefix)) {
      return { ok: false, status: 404, code: "reserved_or_invalid_slug", reason: "Tenant slug is reserved or invalid" };
    }
    const host = parsedBase.port ? `${prefix}.${parsedBase.hostname}:${parsedBase.port}` : `${prefix}.${parsedBase.hostname}`;
    return { ok: true, kind: "tenant", slug: prefix, host, hostname: parsedReq.hostname, fromTrustedProxy };
  }

  return { ok: false, status: 404, code: "unknown_host", reason: "Host not recognized" };
}

export function parseCookies(req) {
  const raw = String(req?.headers?.cookie || "");
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

// 始终输出 host-only（无 Domain）、Path=/、Secure、SameSite=Lax；仅 CSRF Cookie 可设 httpOnly=false。
export function buildCookieHeader(name, value, {
  maxAge = 0,
  httpOnly = true,
  sameSite = "Lax",
  clear = false,
} = {}) {
  const parts = [
    `${name}=${clear ? "" : encodeURIComponent(String(value ?? ""))}`,
    "Path=/",
    "Secure",
    `SameSite=${sameSite}`,
  ];
  if (httpOnly) parts.push("HttpOnly");
  if (clear) {
    parts.push("Max-Age=0");
  } else if (Number.isFinite(Number(maxAge)) && Number(maxAge) > 0) {
    parts.push(`Max-Age=${Math.trunc(Number(maxAge))}`);
  }
  return parts.join("; ");
}

export function appendSetCookie(res, cookieHeaders) {
  const list = Array.isArray(cookieHeaders) ? cookieHeaders.filter(Boolean) : [cookieHeaders].filter(Boolean);
  if (!list.length) return;
  const existing = res.getHeader("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", list.length === 1 ? list[0] : list);
    return;
  }
  const merged = Array.isArray(existing) ? [...existing, ...list] : [String(existing), ...list];
  res.setHeader("Set-Cookie", merged);
}

export function applySensitiveHeaders(res, { referrerPolicy = "no-referrer" } = {}) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", referrerPolicy || "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
}

export function verifyOrigin(req, allowedOrigins) {
  const allowed = Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins];
  const rawOrigin = req?.headers?.origin;
  if (Array.isArray(rawOrigin)) {
    return { ok: false, code: "origin_mismatch", message: "请求来源不匹配", message_en: "Origin mismatch" };
  }
  const origin = String(rawOrigin || "").trim();
  const fetchSite = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return { ok: false, code: "cross_site_forbidden", message: "拒绝跨站请求", message_en: "Cross-site requests are forbidden" };
  }
  if (!origin) {
    return { ok: false, code: "missing_origin", message: "缺少 Origin 请求头", message_en: "Missing Origin header" };
  }
  if (!allowed.includes(origin)) {
    return { ok: false, code: "origin_mismatch", message: "请求来源不匹配", message_en: "Origin mismatch" };
  }
  return { ok: true, origin };
}

export function verifyOriginAndCsrf(req, { expectedOrigin, allowedOrigins = null, expectedCsrfToken, cookieCsrfToken = "" }) {
  const originCheck = verifyOrigin(req, allowedOrigins || [expectedOrigin]);
  if (!originCheck.ok) return originCheck;
  const headerToken = String(req?.headers?.["x-ah-csrf"] || req?.headers?.["x-ah-cloud-csrf"] || "").trim();
  if (!headerToken) {
    return { ok: false, code: "csrf_missing", message: "缺少 CSRF 令牌", message_en: "Missing CSRF token" };
  }
  if (expectedCsrfToken && !timingSafeEqualStr(headerToken, expectedCsrfToken)) {
    return { ok: false, code: "csrf_invalid", message: "CSRF 令牌校验失败", message_en: "Invalid CSRF token" };
  }
  if (cookieCsrfToken && !timingSafeEqualStr(headerToken, cookieCsrfToken)) {
    return { ok: false, code: "csrf_invalid", message: "CSRF 令牌校验失败", message_en: "Invalid CSRF token" };
  }
  return { ok: true };
}

// 校验子目录路径不含越界与符号链接逃逸。
export function assertSafeChildPath(parentDir, childName) {
  if (!childName || typeof childName !== "string") {
    const err = new Error("Invalid child path");
    err.code = "invalid_path";
    throw err;
  }
  if (childName.includes("/") || childName.includes("\\") || childName.includes("..") || childName.includes("\0")) {
    const err = new Error("Path traversal forbidden");
    err.code = "path_traversal";
    throw err;
  }
  const realParent = fs.realpathSync(parentDir);
  const full = path.join(realParent, childName);
  const rel = path.relative(realParent, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    const err = new Error("Path escapes parent directory");
    err.code = "path_escape";
    throw err;
  }
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      const err = new Error("Symlink forbidden in tenant path");
      err.code = "symlink_forbidden";
      throw err;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  return full;
}

const SENSITIVE_KEY_RE = /^(cookie|set-cookie|authorization|proxy-authorization|x-ah-csrf|x-ah-cloud-csrf|ticket|token|otp|code|secret|password|access_token|refresh_token|client_secret|body|rawBody)$/i;

export function redactPathAndQuery(rawUrl) {
  const s = String(rawUrl || "");
  if (!s) return "/";
  const qIdx = s.indexOf("?");
  let pathname = qIdx >= 0 ? s.slice(0, qIdx) : s;
  pathname = pathname.replace(/\/approve\/[^/]+/gi, "/approve/[REDACTED]");
  pathname = pathname.replace(/\/hooks\/[^/]+/gi, "/hooks/[REDACTED]");
  return qIdx >= 0 ? `${pathname}?[REDACTED]` : pathname;
}

export function redactForLog(value, depth = 0) {
  if (depth > 4) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
      .replace(/((?:__Host-|__Secure-)?[A-Za-z0-9_.-]*session[A-Za-z0-9_.-]*=)[^;\s]+/gi, "$1[REDACTED]")
      .replace(/(ah_(?:oa|ag|dv|owner|hk)_[A-Za-z0-9_-]+)/gi, "[REDACTED]");
  }
  if (value instanceof Error) {
    return {
      name: value.name || "Error",
      code: value.code || "",
      status: value.status || value.statusCode || undefined,
      message: redactForLog(value.message || "", depth + 1),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactForLog(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else if (k === "url" || k === "path" || k === "location") {
        out[k] = redactPathAndQuery(v);
      } else {
        out[k] = redactForLog(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function sendCloudJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return true;
  applySensitiveHeaders(res);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  };
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "set-cookie") {
      appendSetCookie(res, v);
    } else if (v !== undefined) {
      res.setHeader(k, v);
    }
  }
  res.statusCode = status;
  res.end(JSON.stringify(payload));
  return true;
}

export function sendCloudError(res, status, code, messageZh, messageEn, extra = {}, extraHeaders = {}) {
  return sendCloudJson(
    res,
    status,
    {
      ok: false,
      error: code,
      message: messageZh,
      message_en: messageEn,
      ...extra,
    },
    extraHeaders
  );
}

export async function readBodyBuffer(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("Payload too large");
      err.status = 413;
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonOrFormBody(req, maxBytes = 64 * 1024) {
  const ct = String(req?.headers?.["content-type"] || "").toLowerCase();
  const buf = await readBodyBuffer(req, maxBytes);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  if (ct.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("Request body must be a JSON object");
      err.status = 400;
      err.code = "invalid_body";
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err?.code === "invalid_body") throw err;
    const parseErr = new Error("Invalid JSON body");
    parseErr.status = 400;
    parseErr.code = "invalid_json";
    throw parseErr;
  }
}
