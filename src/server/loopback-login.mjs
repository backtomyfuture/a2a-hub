// 本机回环一次性登录码：只在 Hub 进程内存中签发与核销。
// 用于启动提示打印短时登录链接，避免把长期有效的机主 Token 写进网址、书签或浏览器历史。
// 安全边界：只认 TCP 对端地址是否为本机回环，绝不信任 X-Forwarded-For；单次使用、默认 5 分钟过期。

import crypto from "node:crypto";
import { hashToken } from "../store/db.mjs";

export const LOOPBACK_LOGIN_TTL_MS = 5 * 60 * 1000;
export const LOOPBACK_LOGIN_QUERY = "login";

export function isLoopbackAddress(addr) {
  const raw = String(addr || "").trim().replace(/^::ffff:/i, "").toLowerCase();
  if (!raw) return false;
  return raw === "127.0.0.1" || raw === "::1" || raw === "localhost";
}

export function isLoopbackRequest(req) {
  // 只看真实 TCP 对端。转发头可以被远端伪造，不能用来判定“这是本机访问”。
  return isLoopbackAddress(req?.socket?.remoteAddress);
}

export function createLoopbackLoginIssuer({ ttlMs = LOOPBACK_LOGIN_TTL_MS } = {}) {
  const pending = new Map();
  const safeTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : LOOPBACK_LOGIN_TTL_MS;

  function prune(now) {
    for (const [digest, rec] of pending) {
      if (!rec || rec.consumed || rec.exp <= now) pending.delete(digest);
    }
  }

  function issue(now = Date.now()) {
    prune(now);
    const code = `ah_login_${crypto.randomBytes(18).toString("base64url")}`;
    const digest = hashToken(code);
    const expiresAt = now + safeTtl;
    pending.set(digest, { exp: expiresAt, consumed: false });
    return { code, expiresAt, ttlMs: safeTtl };
  }

  function consume(code, req, now = Date.now()) {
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
    if (rec.consumed) {
      pending.delete(digest);
      return { ok: false, reason: "used" };
    }
    if (rec.exp <= now) {
      pending.delete(digest);
      return { ok: false, reason: "expired" };
    }
    rec.consumed = true;
    pending.delete(digest);
    return { ok: true };
  }

  return { issue, consume };
}

export function buildLoopbackLoginUrl(baseUrl, code) {
  const base = String(baseUrl || "").replace(/\/+$/, "") || "http://127.0.0.1";
  return `${base}/?${LOOPBACK_LOGIN_QUERY}=${encodeURIComponent(code)}`;
}
