// 本机回环一次性登录码：只在 Hub 进程内存中签发与核销。
// 用于启动提示打印短时登录链接，避免把长期有效的机主 Token 写进网址、书签或浏览器历史。
// 安全边界：同时校验真实 TCP 对端与 Host 是否为本机回环，绝不信任 X-Forwarded-For；
// 单次使用、默认 5 分钟过期。经 Tailscale Funnel / Cloudflare Tunnel 进来的公网 Host 会被拒绝且不核销该码。

import crypto from "node:crypto";
import { hashToken } from "../store/db.mjs";

export const LOOPBACK_LOGIN_TTL_MS = 5 * 60 * 1000;
export const LOOPBACK_LOGIN_QUERY = "login";

function stripIpv4Mapped(addr) {
  return String(addr || "").trim().replace(/^::ffff:/i, "").toLowerCase();
}

function isIpv4Loopback(raw) {
  const parts = raw.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return nums[0] === 127;
}

export function isLoopbackAddress(addr) {
  const raw = stripIpv4Mapped(addr);
  if (!raw) return false;
  if (raw === "::1" || raw === "localhost") return true;
  return isIpv4Loopback(raw);
}

export function isLoopbackHost(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return true;
  let host = raw;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) host = host.slice(0, end + 1);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
      host = host.slice(0, colon);
    }
  }
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const addr = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return isLoopbackAddress(addr);
}

export function isLoopbackRequest(req) {
  // 只看真实 TCP 对端与 Host。转发头可以被远端伪造，不能用来判定“这是本机访问”。
  return isLoopbackAddress(req?.socket?.remoteAddress) && isLoopbackHost(req?.headers?.host);
}

export const PROXY_FORWARD_HEADERS = Object.freeze([
  "x-forwarded-for",
  "x-forwarded-host",
  "forwarded",
  "cf-connecting-ip",
  "tailscale-user-login",
]);

function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, "utf8");
  const bb = Buffer.from(sb, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function hasProxyForwardHeaders(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== "object") return false;
  for (const name of PROXY_FORWARD_HEADERS) {
    const val = headers[name];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return true;
    }
  }
  return false;
}

function parseStrictHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw || /[\s/\\@?#]/.test(raw)) return null;
  let host = raw;
  let port = null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end <= 1) return null;
    host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      port = Number(rest.slice(1));
    }
  } else {
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      // 未加方括号的 IPv6 Host 头不符合 RFC 3986
      return null;
    }
    if (lastColon > 0) {
      const portStr = raw.slice(lastColon + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      host = raw.slice(0, lastColon);
      port = Number(portStr);
    }
  }
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return null;
  }
  return { host, port, raw };
}

// 严格本机高权接口守卫：TCP 对端回环 + 非空精确回环 Host/端口 + 零代理转发头。
export function checkStrictLocalControlRequest(req, expectedPort = null) {
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) {
    return { ok: false, reason: "not_loopback_peer", error: "仅允许本机回环连接访问本机节点管理接口" };
  }
  if (hasProxyForwardHeaders(req)) {
    return { ok: false, reason: "proxy_header_forbidden", error: "禁止经由代理或隧道转发访问本机节点管理接口" };
  }
  const rawHost = String(req?.headers?.host || "").trim();
  if (!rawHost) {
    return { ok: false, reason: "missing_host", error: "缺少 Host 请求头" };
  }
  const parsed = parseStrictHostHeader(rawHost);
  if (!parsed || !isLoopbackAddress(parsed.host)) {
    return { ok: false, reason: "invalid_host", error: "Host 头必须为本机回环地址（防 DNS Rebinding）" };
  }
  const expPort = expectedPort !== null && expectedPort !== undefined ? Number(expectedPort) : null;
  if (Number.isInteger(expPort) && expPort > 0) {
    const effectivePort = parsed.port ?? 80;
    if (effectivePort !== expPort) {
      return { ok: false, reason: "port_mismatch", error: `Host 端口与监听端口不匹配（期望 ${expPort}）` };
    }
  }
  const originHost = parsed.host.includes(":") ? `[${parsed.host}]` : parsed.host;
  const origin = parsed.port ? `http://${originHost}:${parsed.port}` : `http://${originHost}`;
  return { ok: true, host: parsed.host, port: parsed.port, origin };
}

export function isStrictLocalControlRequest(req, expectedPort = null) {
  return checkStrictLocalControlRequest(req, expectedPort).ok;
}

// 写接口同源与 CSRF 校验：校验 Sec-Fetch-Site（若存在）+ Origin 同源 + X-AH-Local-CSRF 常量时间比对。
export function verifySameOriginCsrf(req, { expectedOrigin = "", expectedPort = null, expectedCsrfToken = "" } = {}) {
  const secFetchSite = req?.headers?.["sec-fetch-site"];
  if (secFetchSite !== undefined && String(secFetchSite).trim() !== "") {
    if (String(secFetchSite).trim().toLowerCase() !== "same-origin") {
      return { ok: false, reason: "cross_site_fetch", error: "拒绝跨站写请求（Sec-Fetch-Site 必须为 same-origin）" };
    }
  }

  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (!rawOrigin) {
    return { ok: false, reason: "missing_origin", error: "写请求缺少同源 Origin 头" };
  }
  let parsedOrigin;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return { ok: false, reason: "invalid_origin", error: "Origin 头格式非法" };
  }
  if (parsedOrigin.protocol !== "http:" || !isLoopbackHost(parsedOrigin.host)) {
    return { ok: false, reason: "invalid_origin", error: "Origin 必须为本机回环 HTTP 同源" };
  }

  let targetOrigin = String(expectedOrigin || "").trim().toLowerCase();
  if (!targetOrigin) {
    const hostCheck = checkStrictLocalControlRequest(req, expectedPort);
    if (!hostCheck.ok) return hostCheck;
    targetOrigin = hostCheck.origin.toLowerCase();
  }
  if (parsedOrigin.origin.toLowerCase() !== targetOrigin) {
    return { ok: false, reason: "origin_mismatch", error: "Origin 与本机服务来源不匹配" };
  }

  const providedCsrf = String(req?.headers?.["x-ah-local-csrf"] || "").trim();
  if (!providedCsrf || !expectedCsrfToken || !timingSafeEqualStr(providedCsrf, expectedCsrfToken)) {
    return { ok: false, reason: "invalid_csrf", error: "缺少或无效的 X-AH-Local-CSRF 校验令牌" };
  }

  return { ok: true };
}

export function deriveLocalCsrfToken(secret, sessionKey) {
  const s = String(secret || "");
  const k = String(sessionKey || "");
  if (!s || !k) return "";
  return `ah_csrf_${crypto.createHmac("sha256", s).update(`local-node-csrf:${k}`).digest("base64url")}`;
}

export function createLoopbackLoginIssuer({ ttlMs = LOOPBACK_LOGIN_TTL_MS } = {}) {
  const pending = new Map();
  const safeTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : LOOPBACK_LOGIN_TTL_MS;

  function prune(now) {
    for (const [digest, rec] of pending) {
      if (!rec || rec.exp <= now) pending.delete(digest);
    }
  }

  function issue(now = Date.now()) {
    prune(now);
    const code = `ah_login_${crypto.randomBytes(18).toString("base64url")}`;
    const digest = hashToken(code);
    const expiresAt = now + safeTtl;
    pending.set(digest, { exp: expiresAt });
    return { code, expiresAt, ttlMs: safeTtl };
  }

  function consume(code, req, now = Date.now()) {
    // 先做回环（TCP + Host）校验：失败时不碰码，避免公网探测或错误 Host 把有效码作废。
    if (!isLoopbackRequest(req)) {
      return { ok: false, reason: "not_loopback" };
    }
    const raw = String(code || "").trim();
    if (!raw) return { ok: false, reason: "invalid" };
    const digest = hashToken(raw);
    const rec = pending.get(digest);
    if (!rec) {
      prune(now);
      return { ok: false, reason: "invalid" };
    }
    if (rec.exp <= now) {
      pending.delete(digest);
      return { ok: false, reason: "expired" };
    }
    pending.delete(digest);
    return { ok: true };
  }

  return { issue, consume };
}
