// 入站事件触发器（Event Push Hook）纯内核模块（零外部依赖）。
// 负责：
// 1) task_template.trigger(type="event") 校验与归一化；
// 2) 基于 server.secret 的无状态 HMAC 令牌派生与恒定时间校验（零密钥落库）；
// 3) 防抖 key / 外部 payload 安全校验、Markdown 提示格式化、meta 键拼装与内存令牌桶限流。

import crypto from "node:crypto";
import { controlKeysIn } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";

export const PENDING_HOOK_PREFIX = "pending_hook:";
export const HOOK_DEDUP_PREFIX = "hook_dedup:";
export const HOOK_TOKEN_PREFIX = "ah_hk_";
export const MAX_HOOK_PAYLOAD_BYTES = 16 * 1024;
export const MAX_PENDING_HOOKS_PER_SCHEDULE = 32;
export const MAX_HOOK_DEBOUNCE_SEC = 1800;
export const MAX_HOOK_DEDUP_SEC = 86400;
export const MIN_HOOK_MAX_WAIT_SEC = 30;
export const DEFAULT_HOOK_MAX_WAIT_SEC = 3600;
export const MAX_HOOK_MAX_WAIT_SEC = 86400;

const VALID_DEBOUNCE_MODES = new Set(["fixed", "sliding"]);
const VALID_HOOK_ACTIONS = new Set(["fire", "cancel"]);
const TRIGGER_ALLOWED_KEYS = new Set([
  "type",
  "debounce_sec",
  "debounce_mode",
  "dedup_window_sec",
  "max_wait_sec",
  "allowed_actions",
  "key_version",
  "token_salt",
]);
const HOOK_KEY_RE = /^[A-Za-z0-9._-]+$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function clampIntInRange(raw, fallback, min, max, fieldLabel, errorCode) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw makeHttpError(`${fieldLabel} 必须是 ${min}..${max} 之间的整数`, 400, errorCode);
  }
  return n;
}

export function normalizeEventTriggerConfig(raw, { existingTrigger = null } = {}) {
  if (!isPlainObject(raw)) {
    throw makeHttpError("task_template.trigger 必须是对象", 400, "invalid_trigger");
  }
  for (const k of Object.keys(raw)) {
    if (!TRIGGER_ALLOWED_KEYS.has(k)) {
      throw makeHttpError(`task_template.trigger 包含不支持的字段: ${k}`, 400, "invalid_trigger");
    }
  }
  const type = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  if (type !== "event") {
    throw makeHttpError(`无效的 trigger.type "${raw.type}"（仅支持 event）`, 400, "invalid_trigger");
  }

  const debounceSec = clampIntInRange(
    raw.debounce_sec,
    0,
    0,
    MAX_HOOK_DEBOUNCE_SEC,
    "trigger.debounce_sec",
    "invalid_trigger"
  );

  const debounceMode =
    raw.debounce_mode !== undefined && raw.debounce_mode !== null && raw.debounce_mode !== ""
      ? String(raw.debounce_mode).trim().toLowerCase()
      : "fixed";
  if (!VALID_DEBOUNCE_MODES.has(debounceMode)) {
    throw makeHttpError(
      `无效的 trigger.debounce_mode "${raw.debounce_mode}"（仅支持 fixed / sliding）`,
      400,
      "invalid_trigger"
    );
  }

  const dedupWindowSec = clampIntInRange(
    raw.dedup_window_sec,
    0,
    0,
    MAX_HOOK_DEDUP_SEC,
    "trigger.dedup_window_sec",
    "invalid_trigger"
  );

  const maxWaitSec = clampIntInRange(
    raw.max_wait_sec,
    DEFAULT_HOOK_MAX_WAIT_SEC,
    MIN_HOOK_MAX_WAIT_SEC,
    MAX_HOOK_MAX_WAIT_SEC,
    "trigger.max_wait_sec",
    "invalid_trigger"
  );

  let allowedActions = ["fire", "cancel"];
  if (raw.allowed_actions !== undefined && raw.allowed_actions !== null) {
    if (!Array.isArray(raw.allowed_actions) || raw.allowed_actions.length === 0) {
      throw makeHttpError("trigger.allowed_actions 必须是非空数组", 400, "invalid_trigger");
    }
    const dedup = [];
    for (const item of raw.allowed_actions) {
      const act = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (!VALID_HOOK_ACTIONS.has(act)) {
        throw makeHttpError(
          `trigger.allowed_actions 包含不支持的动作 "${item}"（仅支持 fire / cancel）`,
          400,
          "invalid_trigger"
        );
      }
      if (!dedup.includes(act)) dedup.push(act);
    }
    allowedActions = dedup;
  }

  // key_version 与 token_salt 严格由服务端维护，防止客户端回滚、伪造或在删建/重建后复活旧令牌
  const existingVer = Math.trunc(Number(existingTrigger?.key_version || 0));
  const keyVersion = existingVer >= 1 ? existingVer : 1;
  const tokenSalt =
    typeof existingTrigger?.token_salt === "string" && existingTrigger.token_salt.trim()
      ? existingTrigger.token_salt.trim()
      : generateHookTokenSalt();

  return {
    type: "event",
    debounce_sec: debounceSec,
    debounce_mode: debounceMode,
    dedup_window_sec: dedupWindowSec,
    max_wait_sec: maxWaitSec,
    allowed_actions: allowedActions,
    key_version: keyVersion,
    token_salt: tokenSalt,
  };
}

export function generateHookTokenSalt() {
  return crypto.randomBytes(12).toString("base64url");
}

export function stripInternalTriggerFields(taskTemplate) {
  if (!taskTemplate || typeof taskTemplate !== "object" || Array.isArray(taskTemplate)) {
    return taskTemplate;
  }
  if (!taskTemplate.trigger || typeof taskTemplate.trigger !== "object" || Array.isArray(taskTemplate.trigger)) {
    return taskTemplate;
  }
  const { token_salt: _omitTokenSalt, ...cleanTrigger } = taskTemplate.trigger;
  return {
    ...taskTemplate,
    trigger: cleanTrigger,
  };
}

export function isEventTriggerSchedule(sch) {
  return Boolean(sch && sch.driver === "hub" && sch.task_template?.trigger?.type === "event");
}

function deriveHookKey(serverSecret) {
  const mat = Buffer.isBuffer(serverSecret) ? serverSecret : Buffer.from(String(serverSecret || ""), "utf8");
  return crypto.createHash("sha256").update("ah-event-hook-v1\n").update(mat).digest();
}

export function deriveHookToken(serverSecret, scheduleId, keyVersion = 1, tokenSalt = "") {
  const secret = String(serverSecret || "");
  const sid = String(scheduleId || "").trim();
  if (!secret || !sid) return "";
  const ver = Math.max(1, Math.trunc(Number(keyVersion) || 1));
  const salt = typeof tokenSalt === "string" ? tokenSalt.trim() : "";
  const msg = salt ? `${sid}:${salt}:${ver}` : `${sid}:${ver}`;
  const sig = crypto.createHmac("sha256", deriveHookKey(secret)).update(msg, "utf8").digest("base64url");
  return `${HOOK_TOKEN_PREFIX}${sig}`;
}

export function verifyHookToken(token, serverSecret, scheduleId, keyVersion = 1, tokenSalt = "") {
  if (typeof token !== "string" || !token.startsWith(HOOK_TOKEN_PREFIX)) return false;
  const expected = deriveHookToken(serverSecret, scheduleId, keyVersion, tokenSalt);
  if (!expected) return false;
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function normalizeHookKey(rawKey) {
  if (rawKey === undefined || rawKey === null || rawKey === "") return "default";
  if (typeof rawKey !== "string") {
    throw makeHttpError("hook key 必须是字符串", 400, "invalid_hook_key");
  }
  const s = rawKey.trim();
  if (!s) return "default";
  if (s.length > 64 || !HOOK_KEY_RE.test(s)) {
    throw makeHttpError("hook key 仅允许 1..64 位字母、数字、点、下划线与连字符", 400, "invalid_hook_key");
  }
  return s;
}

export function normalizeHookPayload(rawPayload) {
  if (rawPayload === undefined || rawPayload === null) return {};
  if (!isPlainObject(rawPayload)) {
    throw makeHttpError("hook payload 必须是 JSON 对象", 400, "invalid_hook_payload");
  }
  const jsonStr = JSON.stringify(rawPayload);
  if (Buffer.byteLength(jsonStr, "utf8") > MAX_HOOK_PAYLOAD_BYTES) {
    throw makeHttpError(`hook payload 体积超过上限（最大 ${MAX_HOOK_PAYLOAD_BYTES} 字节）`, 400, "payload_too_large");
  }
  const forbidden = controlKeysIn(rawPayload);
  if (forbidden.length) {
    throw makeHttpError(`hook payload 严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
  }
  return JSON.parse(jsonStr);
}

export function sliceCodePoints(raw, maxLen) {
  const s = String(raw ?? "");
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 0;
  if (!limit) return "";
  const chars = Array.from(s);
  return chars.length <= limit ? s : chars.slice(0, limit).join("");
}

// 剥离事件触发任务标题中来自外部不可信 payload 的动态后缀，保留中台自身添加的前后缀（如 [第2轮]、· 步骤名），
// 供提示词标题区、同线程历史区块与终态接力共用，防止外部标题绕过 <external-check-data> 围栏注入指令。
export function trustedTaskTitle(task) {
  const raw = String(task?.title || "");
  const hookEvt = task?.params?.hook_event;
  if (!hookEvt || typeof hookEvt !== "object" || !hookEvt.has_untrusted_title_hint) {
    return raw;
  }
  const baseTitle = String(hookEvt.base_title || "").trim();
  const enrichedTitle = String(hookEvt.enriched_title || "").trim();
  if (enrichedTitle && raw.includes(enrichedTitle)) {
    return raw.replace(enrichedTitle, baseTitle).trim();
  }
  return baseTitle;
}

export function extractHookEventTitleHint({ key, payload } = {}) {
  const cleanLine = (raw) =>
    String(raw ?? "")
      .replace(/[\r\n\t\u0000-\u001f\u007f\u0080-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  let hint = "";
  if (isPlainObject(payload)) {
    const priorityKeys = ["title", "subject", "summary", "name"];
    let text = "";
    for (const k of priorityKeys) {
      const val = payload[k];
      if (typeof val === "string") {
        const cleaned = cleanLine(val);
        if (cleaned) {
          text = cleaned;
          break;
        }
      }
    }
    const rawNum = payload.number;
    let num = NaN;
    if (typeof rawNum === "number") {
      num = rawNum;
    } else if (typeof rawNum === "string") {
      const trimmedNum = rawNum.trim();
      // 限制长度 ≤ 15 位并校验安全整数，避免超大数字精度丢失或变成科学计数法（如 #1e+21）
      if (/^\d{1,15}$/.test(trimmedNum)) {
        num = Number(trimmedNum);
      }
    }
    const numTag = Number.isSafeInteger(num) && num > 0 ? `#${num}` : "";
    if (numTag && text) {
      const startsWithNum = new RegExp(`^#${num}(?:$|[^0-9])`).test(text);
      hint = startsWithNum ? text : `${numTag} ${text}`;
    } else if (numTag) {
      hint = numTag;
    } else if (text) {
      hint = text;
    }
  }

  if (!hint) {
    const cleanKey = cleanLine(key);
    if (cleanKey && cleanKey !== "default") {
      hint = cleanKey;
    }
  }

  if (!hint) return "";
  return sliceCodePoints(hint, 80).trim();
}

export function formatHookPayloadForPrompt({ scheduleId, key, payload, receivedAt = Date.now() } = {}) {
  const iso = new Date(Number(receivedAt) || Date.now()).toISOString();
  const payloadObj = isPlainObject(payload) ? payload : {};
  let jsonBlock = JSON.stringify(payloadObj, null, 2);
  if (jsonBlock.length > 8000) {
    jsonBlock = `${jsonBlock.slice(0, 8000)}\n... (已截断)`;
  }
  return [
    `- 触发器: ${String(scheduleId || "")}`,
    `- 事件键: ${String(key || "default")}`,
    `- 接收时间: ${iso}`,
    "- 事件载荷 (JSON):",
    "```json",
    jsonBlock,
    "```",
  ].join("\n");
}

export function pendingHookMetaKey(scheduleId, key = "default") {
  return `${PENDING_HOOK_PREFIX}${String(scheduleId).trim()}:${String(key || "default").trim()}`;
}

export function pendingHookPrefixForSchedule(scheduleId) {
  return `${PENDING_HOOK_PREFIX}${String(scheduleId).trim()}:`;
}

export function hookDedupMetaKey(scheduleId, key = "default") {
  return `${HOOK_DEDUP_PREFIX}${String(scheduleId).trim()}:${String(key || "default").trim()}`;
}

export function hookDedupPrefixForSchedule(scheduleId) {
  return `${HOOK_DEDUP_PREFIX}${String(scheduleId).trim()}:`;
}

export function createHookRateLimiter({ capacity = 20, refillPerSec = 1, maxBuckets = 256 } = {}) {
  const buckets = new Map();
  const cap = Math.max(1, Number(capacity) || 20);
  const rate = Math.max(0.01, Number(refillPerSec) || 1);
  const limit = Math.max(8, Number(maxBuckets) || 256);

  return {
    consume(bucketKey, now = Date.now()) {
      const k = String(bucketKey || "default");
      let entry = buckets.get(k);
      if (!entry) {
        if (buckets.size >= limit) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
        entry = { tokens: cap, lastAt: Number(now) };
      } else {
        // 刷新 LRU 顺位
        buckets.delete(k);
        const elapsedSec = Math.max(0, (Number(now) - entry.lastAt) / 1000);
        entry.tokens = Math.min(cap, entry.tokens + elapsedSec * rate);
        entry.lastAt = Number(now);
      }

      if (entry.tokens >= 1) {
        entry.tokens -= 1;
        buckets.set(k, entry);
        return { allowed: true, remaining: Math.floor(entry.tokens), retryAfterSec: 0 };
      }

      buckets.set(k, entry);
      const retryAfterSec = Math.max(1, Math.ceil((1 - entry.tokens) / rate));
      return { allowed: false, remaining: 0, retryAfterSec };
    },
    clear() {
      buckets.clear();
    },
  };
}
