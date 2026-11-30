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

export function buildLoopbackLoginUrl(baseUrl, code) {
  const base = String(baseUrl || "").replace(/\/+$/, "") || "http://127.0.0.1";
  return `${base}/?${LOOPBACK_LOGIN_QUERY}=${encodeURIComponent(code)}`;
}
