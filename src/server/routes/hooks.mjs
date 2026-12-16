// 入站事件触发器公开路由：POST /api/v1/hooks/:id
// 独立于全局 resolveRequestActor（在鉴权中间件前拦截），仅接受专用 HMAC 派生令牌 ah_hk_*；
// 不配置 CORS *、不读 URL query 令牌、按 scheduleId 做内存令牌桶限流并严格限制请求体大小。

import { createHookRateLimiter, MAX_HOOK_PAYLOAD_BYTES } from "../../core/event-hooks.mjs";
import { readRawBody, sendError, sendJson } from "./helpers.mjs";

const HOOK_MAX_BODY_BYTES = MAX_HOOK_PAYLOAD_BYTES + 2048;
const ACCEPTED_STATUSES = new Set(["fired", "scheduled", "queued_overlap"]);

function extractHookToken(req) {
  const auth = String(req.headers?.authorization || "").trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer && bearer[1]) return bearer[1].trim();
  const hdr = String(req.headers?.["x-ah-hook-token"] || "").trim();
  if (hdr) return hdr;
  return "";
}

export function createHookRouteHandler({ rateLimiter = null, unauthRateLimiter = null } = {}) {
  const limiter = rateLimiter || createHookRateLimiter({ capacity: 20, refillPerSec: 1, maxBuckets: 256 });
  const unauthLimiter = unauthRateLimiter || createHookRateLimiter({ capacity: 60, refillPerSec: 1, maxBuckets: 1024 });

  return async function handleHookRoutes(ctx) {
    const { req, res, method, pathname, schedules } = ctx;
    const m = /^\/api\/v1\/hooks\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (!m) return false;

    const scheduleId = decodeURIComponent(m[1]);
    if (method !== "POST") {
      return sendJson(
        res,
        405,
        { ok: false, error: "method_not_allowed", message: "仅支持 POST 请求" },
        { Allow: "POST" }
      );
    }

    if (!schedules || typeof schedules.verifyHookAccess !== "function") {
      return sendError(res, 404, "事件触发器不存在或令牌无效", "hook_not_found");
    }

    // 先做无状态 HMAC 令牌验签，再按 scheduleId 扣减业务桶，防止未鉴权请求耗尽或挤出合法触发器限流桶
    const token = extractHookToken(req);
    const verified = schedules.verifyHookAccess(scheduleId, token);
    if (!verified) {
      const clientIp = String(req.socket?.remoteAddress || "unknown");
      const badRate = unauthLimiter.consume(clientIp);
      if (!badRate.allowed) {
        return sendJson(
          res,
          429,
          { ok: false, error: "rate_limited", message: "事件触发请求过于频繁，请稍后再试" },
          { "Retry-After": String(badRate.retryAfterSec) }
        );
      }
      return sendError(res, 404, "事件触发器不存在或令牌无效", "hook_not_found");
    }

    const rate = limiter.consume(verified.id);
    if (!rate.allowed) {
      return sendJson(
        res,
        429,
        { ok: false, error: "rate_limited", message: "事件触发请求过于频繁，请稍后再试" },
        { "Retry-After": String(rate.retryAfterSec) }
      );
    }

    const rawBuf = await readRawBody(req, HOOK_MAX_BODY_BYTES);
    const rawText = rawBuf.toString("utf8").trim();
    let body = {};
    if (rawText) {
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return sendError(res, 400, "JSON 解析失败", "invalid_json");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return sendError(res, 400, "hook 请求体必须是 JSON 对象", "invalid_hook_payload");
      }
      body = parsed;
    }

    const result = schedules.receiveHookEvent(verified.id, body, { token });
    const httpStatus = result?.status === "paused_error"
      ? 422
      : ACCEPTED_STATUSES.has(result?.status)
        ? 202
        : 200;
    return sendJson(res, httpStatus, result);
  };
}
