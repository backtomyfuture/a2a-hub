// 统一失败分类协议纯函数模块（零外部依赖，供端侧、Hub 状态机、遥测、编排、通知与 CLI 共用）。
// 仅依赖 receipt.mjs 的 redactSensitiveText 做凭据脱敏，不触碰数据库与文件系统。

import { redactSensitiveText } from "./receipt.mjs";

export const FAILURE_CLASSES = [
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
  "provider_error",
  "task_error",
  "unknown",
];

const FAILURE_CLASS_SET = new Set(FAILURE_CLASSES);

export const NON_RETRYABLE_FAILURE_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
]);

// 容量与鉴权类失败属于外部环境阻塞，不计入执行节点性能窗口（样本率/延迟/健康状态）。
export const TELEMETRY_EXEMPT_FAILURE_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
]);

// 上游服务抖动（provider_error）仍记入样本，但不递增连续失败计数、不触发 degraded。
export const NO_DEGRADE_FAILURE_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
  "provider_error",
]);

export const COOLDOWN_FAILURE_CLASSES = new Set([
  "quota_exhausted",
  "rate_limited",
  "auth_expired",
]);

export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;

const RESET_AT_PAST_GRACE_MS = 60_000;
const RESET_AT_MAX_FUTURE_MS = 30 * 86_400_000;
const DEFAULT_DISPLAY_TIMEZONE = "Asia/Shanghai";

export const FAILURE_CLASS_LABELS = {
  quota_exhausted: "额度阻塞",
  rate_limited: "暂时限流",
  auth_expired: "需重新登录",
  provider_error: "服务暂不可用",
  task_error: "执行失败",
  unknown: "执行失败",
};

const BARE_EXIT_RE =
  /^(?:exit[_ -]?code[ \t]*[:=]?[ \t]*-?\d{1,5}|exit[_-]?\d{1,5}|execution_failed|failed|error|process exited abnormally)$/i;

function isBareExitString(s) {
  return s.length <= 64 && BARE_EXIT_RE.test(s);
}
const BARE_WRAPPER_KEYS = new Set([
  "threadid",
  "thread_id",
  "runid",
  "run_id",
  "status",
  "threadlink",
  "thread_link",
  "actualmodel",
  "actual_model",
  "providerinstanceid",
  "provider_instance_id",
  "model",
  "sessionid",
  "session_id",
  "usage",
  "code",
  "type",
  "subtype",
  "is_error",
  "iserror",
  "ok",
]);
const HUMAN_TEXT_KEYS = [
  "error",
  "message",
  "text",
  "reply",
  "output",
  "result",
  "detail",
  "reason",
  "summary",
];

const HUMAN_TEXT_KEY_SET = new Set(HUMAN_TEXT_KEYS);

function isEmptyWrapperVal(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return !v.trim() || isBareExitString(v.trim());
  if (typeof v === "object" && !Array.isArray(v)) return Object.keys(v).length === 0;
  return false;
}

// 无有效人话的纯包装报错判定，防止裸 JSON / exit_1 污染 error_text 与展示摘要。
export function isBareWrapperErrorText(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 4096) return false;
  if (isBareExitString(s)) return true;
  if (s.startsWith("{") && s.endsWith("}")) {
    let parsed = null;
    try {
      parsed = JSON.parse(s);
    } catch {
      return false;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 0) return true;
      for (const k of HUMAN_TEXT_KEYS) {
        const v = parsed[k];
        if (typeof v === "string" && v.trim() && !isBareExitString(v.trim())) {
          return false;
        }
        if (v && typeof v === "object") {
          const inner = v.message ?? v.text ?? v.detail ?? v.reason ?? v.error;
          if (typeof inner === "string" && inner.trim()) return false;
        }
      }
      if (
        keys.every((k) => {
          const lk = k.toLowerCase();
          if (BARE_WRAPPER_KEYS.has(lk)) return true;
          return HUMAN_TEXT_KEY_SET.has(lk) && isEmptyWrapperVal(parsed[k]);
        })
      ) {
        return true;
      }
      // 显式含 threadId/runId/status 却无任何有效人话字段时也视为裸包装。
      const lowerKeys = new Set(keys.map((k) => k.toLowerCase()));
      if (
        (lowerKeys.has("threadid") || lowerKeys.has("runid") || lowerKeys.has("sessionid")) &&
        lowerKeys.has("status")
      ) {
        return true;
      }
    }
  }
  return false;
}

const CODEX_ERROR_INFO_CLASS_MAP = new Map([
  ["usagelimitexceeded", "quota_exhausted"],
  ["usage_limit_exceeded", "quota_exhausted"],
  ["insufficientquota", "quota_exhausted"],
  ["insufficient_quota", "quota_exhausted"],
  ["ratelimitexceeded", "rate_limited"],
  ["rate_limit_exceeded", "rate_limited"],
  ["ratelimited", "rate_limited"],
  ["rate_limited", "rate_limited"],
  ["toomanyrequests", "rate_limited"],
  ["too_many_requests", "rate_limited"],
  ["unauthorized", "auth_expired"],
  ["authenticationfailed", "auth_expired"],
  ["authentication_failed", "auth_expired"],
  ["authexpired", "auth_expired"],
  ["auth_expired", "auth_expired"],
  ["invalidapikey", "auth_expired"],
  ["invalid_api_key", "auth_expired"],
  ["servererror", "provider_error"],
  ["server_error", "provider_error"],
  ["internalservererror", "provider_error"],
  ["internal_server_error", "provider_error"],
  ["badgateway", "provider_error"],
  ["bad_gateway", "provider_error"],
  ["serviceunavailable", "provider_error"],
  ["service_unavailable", "provider_error"],
  ["overloaded", "provider_error"],
  ["httpconnectionfailed", "provider_error"],
  ["http_connection_failed", "provider_error"],
  ["responsestreamdisconnected", "provider_error"],
  ["response_stream_disconnected", "provider_error"],
  ["responsestreamconnectionfailed", "provider_error"],
  ["response_stream_connection_failed", "provider_error"],
  ["contextwindowexceeded", "task_error"],
  ["context_window_exceeded", "task_error"],
  ["sandboxerror", "task_error"],
  ["sandbox_error", "task_error"],
  ["badrequest", "task_error"],
  ["bad_request", "task_error"],
]);

const CLAUDE_ASSISTANT_ERROR_CLASS_MAP = new Map([
  ["rate_limit", "rate_limited"],
  ["usage_limit", "quota_exhausted"],
  ["billing_error", "quota_exhausted"],
  ["authentication_failed", "auth_expired"],
  ["auth_error", "auth_expired"],
  ["server_error", "provider_error"],
]);

// 归一化 Codex/Claude/T3 结构化错误元信息（仅读取允许的标量字段，严禁透传整帧原始事件）。
export function normalizeCliFailureMeta(errorMeta) {
  if (!errorMeta || typeof errorMeta !== "object" || Array.isArray(errorMeta)) {
    return { errorClass: "", resetAt: "", errorText: "" };
  }
  let errorClass = "";
  const explicitClass = typeof errorMeta.error_class === "string" ? errorMeta.error_class.trim().toLowerCase() : "";
  if (explicitClass && FAILURE_CLASS_SET.has(explicitClass)) {
    errorClass = explicitClass;
  } else if (explicitClass && CLAUDE_ASSISTANT_ERROR_CLASS_MAP.has(explicitClass)) {
    errorClass = CLAUDE_ASSISTANT_ERROR_CLASS_MAP.get(explicitClass);
  }
  if (!errorClass && typeof errorMeta.codex_error_info === "string") {
    const key = errorMeta.codex_error_info.trim().toLowerCase();
    if (CODEX_ERROR_INFO_CLASS_MAP.has(key)) {
      errorClass = CODEX_ERROR_INFO_CLASS_MAP.get(key);
    }
  }
  if (!errorClass && typeof errorMeta.failure_code === "string") {
    const key = errorMeta.failure_code.trim().toLowerCase();
    if (CODEX_ERROR_INFO_CLASS_MAP.has(key)) {
      errorClass = CODEX_ERROR_INFO_CLASS_MAP.get(key);
    } else if (CLAUDE_ASSISTANT_ERROR_CLASS_MAP.has(key)) {
      errorClass = CLAUDE_ASSISTANT_ERROR_CLASS_MAP.get(key);
    }
  }
  if (!errorClass && typeof errorMeta.assistant_error === "string") {
    const key = errorMeta.assistant_error.trim().toLowerCase();
    if (CLAUDE_ASSISTANT_ERROR_CLASS_MAP.has(key)) {
      errorClass = CLAUDE_ASSISTANT_ERROR_CLASS_MAP.get(key);
    }
  }
  if (!errorClass && typeof errorMeta.subtype === "string") {
    const sub = errorMeta.subtype.trim().toLowerCase();
    if (sub === "error_max_turns" || sub === "error_max_budget_usd" || sub === "error_max_structured_output_retries") {
      errorClass = "task_error";
    }
  }

  let resetAt = "";
  const rawReset = errorMeta.reset_at ?? errorMeta.resets_at;
  if (typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0) {
    // Codex 等提供方常以 Unix 秒数上报 resets_at，统一转为毫秒数字再交给 parseResetAt 校验边界。
    resetAt = rawReset >= 1e9 && rawReset < 1e11 ? Math.trunc(rawReset * 1000) : Math.trunc(rawReset);
  } else if (typeof rawReset === "string") {
    const trimmed = rawReset.trim();
    if (/^\d{9,11}$/.test(trimmed)) {
      resetAt = Number(trimmed) * 1000;
    } else if (/^\d{12,15}$/.test(trimmed)) {
      resetAt = Number(trimmed);
    } else if (trimmed) {
      resetAt = trimmed.slice(0, 256);
    }
  }

  let errorText = "";
  if (Array.isArray(errorMeta.errors) && errorMeta.errors.length > 0) {
    const uniq = [];
    const seen = new Set();
    for (const item of errorMeta.errors) {
      if (typeof item !== "string") continue;
      const clean = sanitizeFailureText(item, { maxLen: 600 });
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      uniq.push(clean);
      if (uniq.length >= 8) break;
    }
    if (uniq.length > 0) {
      errorText = sanitizeFailureText(uniq.join("\n"), { maxLen: 2000 });
    }
  }

  return { errorClass, resetAt, errorText };
}

export function normalizeFailureClass(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return FAILURE_CLASS_SET.has(s) ? s : "unknown";
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function sanitizeFailureText(raw, { maxLen = 2000 } = {}) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.trunc(Number(maxLen)) : 2000;
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_ESCAPE_RE, "");
  // 先剥离 ANSI 转义再脱敏，最后清理其余不可见控制字符（保留换行与制表符），确保着色凭据绝不漏脱敏。
  const cleaned = redactSensitiveText(normalized)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= limit) return cleaned;
  if (limit === 1) return cleaned.slice(0, 1);
  // 超长错误（尤其是长 stderr）保留头尾，避免末尾真实额度/鉴权报错被截断丢失。
  const marker = "\n…[已省略中间内容]…\n";
  if (limit <= marker.length + 40) return cleaned.slice(-limit);
  const headLen = Math.min(500, Math.floor((limit - marker.length) / 4));
  const tailLen = limit - marker.length - headLen;
  return `${cleaned.slice(0, headLen).trimEnd()}${marker}${cleaned.slice(-tailLen).trimStart()}`;
}

function cleanFirstLine(text, maxLen = 160) {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] || "";
  if (!first) return "";
  if (first.length <= maxLen) return first;
  return `${first.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function isValidIanaTimezone(tz) {
  const s = String(tz || "").trim();
  if (!s) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s });
    return true;
  } catch {
    return false;
  }
}

function getZonedParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const hour = parts.hour === 24 ? 0 : parts.hour;
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour,
    minute: parts.minute,
    second: parts.second || 0,
  };
}

// 利用零依赖 Intl.DateTimeFormat 将 IANA 时区的挂钟时间换算为 UTC 毫秒，两次迭代消除夏令时偏移偏差。
function zonedWallTimeToUtcMs({ year, month, day, hour, minute, second = 0 }, timeZone) {
  if (!isValidIanaTimezone(timeZone)) return NaN;
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = guess;
  for (let i = 0; i < 2; i += 1) {
    const zp = getZonedParts(ts, timeZone);
    const asUtc = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, zp.second);
    const diff = asUtc - ts;
    ts = guess - diff;
  }
  const check = getZonedParts(ts, timeZone);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  ) {
    return NaN;
  }
  return ts;
}

function addCalendarDay({ year, month, day }, deltaDays = 1) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function normalizeOffsetString(rawOffset) {
  const s = String(rawOffset || "").trim();
  const m = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(s);
  if (!m) return null;
  const sign = m[1];
  const hh = Number(m[2]);
  const mm = Number(m[3] || "0");
  if (hh > 14 || mm > 59) return null;
  return `${sign}${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

const MONTH_NAME_MAP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const TZ_ABBR_OFFSETS = {
  UTC: "+00:00",
  GMT: "+00:00",
  Z: "+00:00",
  PST: "-08:00",
  PDT: "-07:00",
  EST: "-05:00",
  EDT: "-04:00",
  MST: "-07:00",
  MDT: "-06:00",
  CDT: "-05:00",
  BST: "+01:00",
  CET: "+01:00",
  CEST: "+02:00",
  JST: "+09:00",
  KST: "+09:00",
  IST: "+05:30",
  SGT: "+08:00",
  HKT: "+08:00",
  AEST: "+10:00",
  AEDT: "+11:00",
};

const TZ_ABBR_IANA = {
  PT: "America/Los_Angeles",
  ET: "America/New_York",
  MT: "America/Denver",
  CT: "America/Chicago",
};

function resolveTimezoneToken(rawToken, deviceTimezone = "") {
  const token = String(rawToken || "").trim().replace(/^\(|\)$/g, "");
  if (!token) return null;
  const upper = token.toUpperCase();
  // CST 在北美设备时区下表示美国中部 (-06:00)，其余场景默认按中国标准时间 (+08:00) 对齐国内用法。
  if (upper === "CST") {
    return { offset: String(deviceTimezone || "").startsWith("America/") ? "-06:00" : "+08:00" };
  }
  if (TZ_ABBR_IANA[upper]) {
    return { iana: TZ_ABBR_IANA[upper] };
  }
  if (TZ_ABBR_OFFSETS[upper]) {
    return { offset: TZ_ABBR_OFFSETS[upper] };
  }
  const gmtM = /^(?:GMT|UTC)([+-]\d{1,2}(?::?\d{2})?)$/i.exec(token);
  if (gmtM) {
    const norm = normalizeOffsetString(gmtM[1]);
    return norm ? { offset: norm } : null;
  }
  if (token.includes("/") && isValidIanaTimezone(token)) {
    return { iana: token };
  }
  return null;
}

function toHour24(hourRaw, ampmRaw) {
  const h = Number(hourRaw);
  if (!Number.isInteger(h)) return null;
  const ampm = String(ampmRaw || "").trim().toUpperCase();
  if (ampm) {
    if (h < 1 || h > 12) return null;
    if (ampm === "AM") return h === 12 ? 0 : h;
    if (ampm === "PM") return h === 12 ? 12 : h + 12;
    return null;
  }
  if (h < 0 || h > 23) return null;
  return h;
}

function isValidCalendarDate(year, month, day) {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function wallTimeWithTzToMs({ year, month, day, hour, minute, second = 0 }, tzInfo) {
  if (!isValidCalendarDate(year, month, day)) return NaN;
  if (tzInfo.offset) {
    const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}${tzInfo.offset}`;
    return Date.parse(iso);
  }
  if (tzInfo.iana) {
    return zonedWallTimeToUtcMs({ year, month, day, hour, minute, second }, tzInfo.iana);
  }
  return NaN;
}

function parseEnglishDurationMs(fragment) {
  let totalMs = 0;
  let matched = false;
  const unitRe = /(\d{1,6})\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])/gi;
  for (const m of String(fragment || "").matchAll(unitRe)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const u = m[2].toLowerCase();
    matched = true;
    if (u.startsWith("d")) totalMs += n * 86_400_000;
    else if (u.startsWith("h")) totalMs += n * 3_600_000;
    else if (u.startsWith("m")) totalMs += n * 60_000;
    else if (u.startsWith("s")) totalMs += n * 1000;
  }
  return matched && totalMs > 0 ? totalMs : 0;
}

const RESET_CONTEXT_BEFORE_RE =
  /(?:resets?(?:\s+(?:at|on|in|after))?|try\s+again(?:\s+(?:at|on|in|after))?|retry(?:\s+(?:at|on|in|after))?|available(?:\s+(?:at|on|in|after))?|unlocks?(?:\s+(?:at|on|in|after))?|wait\s+(?:until|after|for)|until|after|(?:恢复|重置|重试|可用)(?:时间)?)[ \t:：,，=-]*$/i;

function isStandaloneMatch(text, matchIndex, matchLen) {
  const before = text.slice(0, matchIndex).trim();
  if (before && before !== "(") return false;
  const after = text.slice(matchIndex + matchLen).replace(/^[)\s.,;。；]+$/, "");
  return after === "";
}

function hasResetContextBefore(text, matchIndex) {
  const start = Math.max(0, matchIndex - 48);
  const prefix = text.slice(start, matchIndex);
  return RESET_CONTEXT_BEFORE_RE.test(prefix);
}

function hasTrailingUnknownTz(text, endIdx, validDeviceTz) {
  const tail = text.slice(endIdx);
  const parenM = /^[ \t]*\(([^)\r\n]{1,64})\)/.exec(tail);
  if (parenM) {
    if (!resolveTimezoneToken(parenM[1], validDeviceTz)) return true;
  }
  const bareTzM = /^[ \t]+([A-Za-z]{2,8}|[A-Za-z_]+\/[A-Za-z0-9_+-]+|(?:GMT|UTC)[+-]\d{1,2}(?::?\d{2})?)(?![A-Za-z0-9_])/.exec(tail);
  if (bareTzM) {
    const tok = bareTzM[1];
    const looksLikeTz = /^[A-Z]{2,8}$/.test(tok) || tok.includes("/") || /^(?:GMT|UTC)[+-]/i.test(tok);
    if (looksLikeTz && !resolveTimezoneToken(tok, validDeviceTz)) return true;
  }
  return false;
}

function extractClockFields(hourMin, min, sec, ampm1, hourOnly, ampm2) {
  const hasAmPm = Boolean(ampm1 || ampm2);
  if (hourOnly !== undefined && ampm2) {
    const hour = toHour24(hourOnly, ampm2);
    return { hour, minute: 0, second: 0, hasAmPm: true, isStrict24h: false };
  }
  const isStrict24h = !hasAmPm && String(hourMin || "").length === 2;
  const hour = toHour24(hourMin, ampm1);
  const minute = Number(min);
  const second = Number(sec || "0");
  return { hour, minute, second, hasAmPm, isStrict24h };
}

function resolveClockWithTzToMs(clock, tzInfo, baseMs, minMs) {
  if (clock.hour === null || clock.minute > 59 || clock.second > 59) return NaN;
  if (!clock.hasAmPm && !clock.isStrict24h) return NaN;
  if (tzInfo.iana) {
    const localNow = getZonedParts(baseMs, tzInfo.iana);
    let targetMs = zonedWallTimeToUtcMs(
      { year: localNow.year, month: localNow.month, day: localNow.day, hour: clock.hour, minute: clock.minute, second: clock.second },
      tzInfo.iana
    );
    if (Number.isFinite(targetMs) && targetMs < minMs) {
      const nextDay = addCalendarDay(localNow, 1);
      targetMs = zonedWallTimeToUtcMs(
        { year: nextDay.year, month: nextDay.month, day: nextDay.day, hour: clock.hour, minute: clock.minute, second: clock.second },
        tzInfo.iana
      );
    }
    return targetMs;
  }
  if (tzInfo.offset) {
    const sign = tzInfo.offset[0] === "-" ? -1 : 1;
    const offMin = sign * (Number(tzInfo.offset.slice(1, 3)) * 60 + Number(tzInfo.offset.slice(4, 6)));
    const shifted = new Date(baseMs + offMin * 60_000);
    const localDate = {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
    };
    let targetMs = wallTimeWithTzToMs(
      { ...localDate, hour: clock.hour, minute: clock.minute, second: clock.second },
      tzInfo
    );
    if (Number.isFinite(targetMs) && targetMs < minMs) {
      const nextDay = addCalendarDay(localDate, 1);
      targetMs = wallTimeWithTzToMs(
        { ...nextDay, hour: clock.hour, minute: clock.minute, second: clock.second },
        tzInfo
      );
    }
    return targetMs;
  }
  return NaN;
}

const EN_DURATION_SRC = String.raw`((?:\d{1,6}[ \t]*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![A-Za-z])[ \t,]*(?:and[ \t]+)?){1,4})`;
const EN_REL_EXPLICIT_RE = new RegExp(
  String.raw`\b(?:resets?[ \t]+in|try[ \t]+again[ \t]+in|retry[ \t]+(?:after|in)|available[ \t]+in)[ \t]+${EN_DURATION_SRC}`,
  "i"
);
const EN_REL_BARE_RE = new RegExp(String.raw`\bin[ \t]+${EN_DURATION_SRC}`, "gi");
const ELAPSED_PREFIX_RE =
  /\b(?:failed|exited|finished|completed|timed[ \t]+out|died|crashed|ran|succeeded|terminated|stopped|aborted|elapsed)[ \t]*$/i;
const EN_REL_STANDALONE_RE = new RegExp(String.raw`^${EN_DURATION_SRC}$`, "i");
// 以 (?=\d) 起头且各可选组仅在单位字符内部含空白，彻底消除相邻 \s* 回溯（O(n)）。
const ZH_REL_RE =
  /(?=\d)(?:(\d{1,3})[ \t]*天[ \t]*)?(?:(\d{1,3})[ \t]*小时[ \t]*)?(?:(\d{1,4})[ \t]*分钟?[ \t]*)?(?:(\d{1,5})[ \t]*秒[ \t]*)?后[ \t]*(?:恢复|重试|重置|可用)/;
const CLOCK_PART_SRC = String.raw`(?:(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[ \t]*(AM|PM))?|(\d{1,2})[ \t]*(AM|PM))`;
const TZ_TOKEN_SRC = String.raw`(\([A-Za-z0-9_/+:-]+\)|(?:GMT|UTC)[+-]\d{1,2}(?::?\d{2})?|UTC|GMT|CST|PST|PDT|EST|EDT|MST|MDT|CDT|PT|ET|MT|CT|BST|CET|CEST|JST|KST|IST|SGT|HKT|AEST|AEDT|[A-Za-z_]+\/[A-Za-z0-9_+-]+)`;
const MON_NAMES_SRC =
  "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";

// 宁缺毋滥的 reset_at 安全解析：无合法时区绝不猜测无时区时刻，且越界（过去 >60s / 未来 >30d）一律丢弃为 null。
export function parseResetAt(input, { failedAt = Date.now(), timezone = "", maxLen = 0 } = {}) {
  const baseMs = Number.isFinite(Number(failedAt)) ? Number(failedAt) : Date.now();
  const minMs = baseMs - RESET_AT_PAST_GRACE_MS;
  const maxMs = baseMs + RESET_AT_MAX_FUTURE_MS;
  const clampIso = (ms) => {
    if (!Number.isFinite(ms) || ms < minMs || ms > maxMs) return null;
    return new Date(ms).toISOString();
  };

  if (input === undefined || input === null) return null;
  if (typeof input === "number") return clampIso(input);
  if (input instanceof Date) return clampIso(input.getTime());
  let text = String(input).trim();
  if (!text) return null;
  if (maxLen > 0 && text.length > maxLen) return null;
  if (text.length > 4096) {
    text = `${text.slice(0, 2000)}\n${text.slice(-2000)}`;
  }

  const validDeviceTz = isValidIanaTimezone(timezone) ? String(timezone).trim() : "";

  // 1) 相对倒计时（Retry-After / 英文显式重置提示词优先 / 裸 in ... / 独立裸时长 / 中文 X小时Y分钟后恢复）
  const retryAfterM = /\bretry[-_ ]after\s*[:=]\s*(\d{1,7})\b/i.exec(text);
  if (retryAfterM) {
    const sec = Number(retryAfterM[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return clampIso(baseMs + sec * 1000);
    }
  }

  let enRelM = EN_REL_EXPLICIT_RE.exec(text);
  if (!enRelM) {
    for (const m of text.matchAll(EN_REL_BARE_RE)) {
      const mIdx = m.index ?? 0;
      const prefix = text.slice(Math.max(0, mIdx - 24), mIdx);
      if (ELAPSED_PREFIX_RE.test(prefix)) continue;
      enRelM = m;
      break;
    }
  }
  if (!enRelM) {
    enRelM = EN_REL_STANDALONE_RE.exec(text);
  }
  if (enRelM) {
    const deltaMs = parseEnglishDurationMs(enRelM[1]);
    if (deltaMs > 0) {
      return clampIso(baseMs + deltaMs);
    }
  }

  const zhRelM = ZH_REL_RE.exec(text);
  if (zhRelM && (zhRelM[1] || zhRelM[2] || zhRelM[3] || zhRelM[4])) {
    const deltaMs =
      Number(zhRelM[1] || 0) * 86_400_000 +
      Number(zhRelM[2] || 0) * 3_600_000 +
      Number(zhRelM[3] || 0) * 60_000 +
      Number(zhRelM[4] || 0) * 1000;
    if (deltaMs > 0) {
      return clampIso(baseMs + deltaMs);
    }
  }

  // 2) ISO 8601（显式 Z 或 ±HH:MM / ±HHMM 偏移，须为独立入参或具前置重置上下文，跳过日志时间戳）
  const isoRe =
    /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?[ \t]*(Z|[+-]\d{2}:?\d{2})(?![A-Za-z0-9_])/gi;
  for (const isoM of text.matchAll(isoRe)) {
    const mIdx = isoM.index ?? 0;
    if (!isStandaloneMatch(text, mIdx, isoM[0].length) && !hasResetContextBefore(text, mIdx)) {
      continue;
    }
    const year = Number(isoM[1]);
    const month = Number(isoM[2]);
    const day = Number(isoM[3]);
    const hour = Number(isoM[4]);
    const minute = Number(isoM[5]);
    const second = Number(isoM[6] || "0");
    const rawOff = isoM[8].toUpperCase() === "Z" ? "Z" : normalizeOffsetString(isoM[8]);
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59 || !rawOff) {
      return null;
    }
    const frac = isoM[7] ? `.${isoM[7]}` : "";
    const parsed = Date.parse(
      `${isoM[1]}-${isoM[2]}-${isoM[3]}T${isoM[4]}:${isoM[5]}:${isoM[6] || "00"}${frac}${rawOff}`
    );
    return clampIso(parsed);
  }

  // 3a) YYYY-MM-DD HH:MM(:SS)? (AM/PM)? <TZ> 或括号时区（跳过无上下文的日志时间戳；命中有效上下文后立即决断不穿透）
  const ymdTzRe = new RegExp(
    String.raw`\b(\d{4})-(\d{2})-(\d{2})[T \t]+${CLOCK_PART_SRC}[ \t]*${TZ_TOKEN_SRC}(?![A-Za-z0-9_])`,
    "gi"
  );
  for (const ymdTzM of text.matchAll(ymdTzRe)) {
    const mIdx = ymdTzM.index ?? 0;
    if (!isStandaloneMatch(text, mIdx, ymdTzM[0].length) && !hasResetContextBefore(text, mIdx)) {
      continue;
    }
    const year = Number(ymdTzM[1]);
    const month = Number(ymdTzM[2]);
    const day = Number(ymdTzM[3]);
    const clock = extractClockFields(ymdTzM[4], ymdTzM[5], ymdTzM[6], ymdTzM[7], ymdTzM[8], ymdTzM[9]);
    const tzInfo = resolveTimezoneToken(ymdTzM[10], validDeviceTz);
    if (!isValidCalendarDate(year, month, day) || clock.hour === null || clock.minute > 59 || clock.second > 59 || !tzInfo) {
      return null;
    }
    return clampIso(wallTimeWithTzToMs({ year, month, day, hour: clock.hour, minute: clock.minute, second: clock.second }, tzInfo));
  }

  // 3b) Mon DD, YYYY H:MM(:SS)? (AM/PM)? <TZ>（跳过无上下文的日志时间戳；命中有效上下文后立即决断不穿透）
  const monTzRe = new RegExp(
    String.raw`\b(${MON_NAMES_SRC})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(?:at\s+)?${CLOCK_PART_SRC}[ \t]*${TZ_TOKEN_SRC}(?![A-Za-z0-9_])`,
    "gi"
  );
  for (const monTzM of text.matchAll(monTzRe)) {
    const mIdx = monTzM.index ?? 0;
    if (!isStandaloneMatch(text, mIdx, monTzM[0].length) && !hasResetContextBefore(text, mIdx)) {
      continue;
    }
    const month = MONTH_NAME_MAP[monTzM[1].toLowerCase()];
    const day = Number(monTzM[2]);
    const year = Number(monTzM[3]);
    const clock = extractClockFields(monTzM[4], monTzM[5], monTzM[6], monTzM[7], monTzM[8], monTzM[9]);
    const tzInfo = resolveTimezoneToken(monTzM[10], validDeviceTz);
    if (!month || !isValidCalendarDate(year, month, day) || clock.hour === null || clock.minute > 59 || clock.second > 59 || !tzInfo) {
      return null;
    }
    return clampIso(wallTimeWithTzToMs({ year, month, day, hour: clock.hour, minute: clock.minute, second: clock.second }, tzInfo));
  }

  // 3c) 纯时钟 + 显式时区（如 `resets at 14:00 UTC` / `resets at 3:00 PM (America/Los_Angeles)` / `resets 7pm (Asia/Shanghai)`）
  // 跳过无重置上下文的日志时钟，命中有效上下文后优先于无时区回退且绝不被设备时区静默覆盖。
  const clockTzRe = new RegExp(
    String.raw`\b${CLOCK_PART_SRC}[ \t]*${TZ_TOKEN_SRC}(?![A-Za-z0-9_])`,
    "gi"
  );
  for (const clockTzM of text.matchAll(clockTzRe)) {
    const tzInfo = resolveTimezoneToken(clockTzM[7], validDeviceTz);
    const clock = extractClockFields(clockTzM[1], clockTzM[2], clockTzM[3], clockTzM[4], clockTzM[5], clockTzM[6]);
    const rawTzToken = String(clockTzM[7] || "");
    const looksExplicitTz =
      Boolean(tzInfo) ||
      rawTzToken.startsWith("(") ||
      rawTzToken.includes("/") ||
      /^(?:GMT|UTC)[+-]/i.test(rawTzToken) ||
      /^[A-Z]{2,8}$/.test(rawTzToken);
    if (!looksExplicitTz) continue;
    const mIdx = clockTzM.index ?? 0;
    const isOkContext = isStandaloneMatch(text, mIdx, clockTzM[0].length) || hasResetContextBefore(text, mIdx);
    if (!isOkContext) continue;
    if (!tzInfo) return null;
    return clampIso(resolveClockWithTzToMs(clock, tzInfo, baseMs, minMs));
  }

  // 4) 缺失显式时区的日期时间（命中任何带日期形态后一律决断，绝不穿透回退成纯时钟捏造今日/明日时间）
  const ymdNoTzRe = new RegExp(
    String.raw`\b(\d{4})-(\d{2})-(\d{2})[T \t]+${CLOCK_PART_SRC}(?![A-Za-z0-9_])`,
    "i"
  );
  const ymdNoTzM = ymdNoTzRe.exec(text);
  if (ymdNoTzM) {
    const mIdx = ymdNoTzM.index ?? 0;
    const endIdx = mIdx + ymdNoTzM[0].length;
    if (hasTrailingUnknownTz(text, endIdx, validDeviceTz)) return null;
    if (!validDeviceTz) return null;
    if (!isStandaloneMatch(text, mIdx, ymdNoTzM[0].length) && !hasResetContextBefore(text, mIdx)) return null;
    const clock = extractClockFields(ymdNoTzM[4], ymdNoTzM[5], ymdNoTzM[6], ymdNoTzM[7], ymdNoTzM[8], ymdNoTzM[9]);
    const year = Number(ymdNoTzM[1]);
    const month = Number(ymdNoTzM[2]);
    const day = Number(ymdNoTzM[3]);
    if (!isValidCalendarDate(year, month, day) || clock.hour === null || clock.minute > 59 || clock.second > 59) return null;
    if (!clock.hasAmPm && !clock.isStrict24h) return null;
    return clampIso(
      zonedWallTimeToUtcMs({ year, month, day, hour: clock.hour, minute: clock.minute, second: clock.second }, validDeviceTz)
    );
  }

  const monNoTzRe = new RegExp(
    String.raw`\b(${MON_NAMES_SRC})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(?:at\s+)?${CLOCK_PART_SRC}(?![A-Za-z0-9_])`,
    "i"
  );
  const monNoTzM = monNoTzRe.exec(text);
  if (monNoTzM) {
    const mIdx = monNoTzM.index ?? 0;
    const endIdx = mIdx + monNoTzM[0].length;
    if (hasTrailingUnknownTz(text, endIdx, validDeviceTz)) return null;
    if (!validDeviceTz) return null;
    if (!isStandaloneMatch(text, mIdx, monNoTzM[0].length) && !hasResetContextBefore(text, mIdx)) return null;
    const month = MONTH_NAME_MAP[monNoTzM[1].toLowerCase()];
    const day = Number(monNoTzM[2]);
    const year = Number(monNoTzM[3]);
    const clock = extractClockFields(monNoTzM[4], monNoTzM[5], monNoTzM[6], monNoTzM[7], monNoTzM[8], monNoTzM[9]);
    if (!month || !isValidCalendarDate(year, month, day) || clock.hour === null || clock.minute > 59 || clock.second > 59) return null;
    if (!clock.hasAmPm && !clock.isStrict24h) return null;
    return clampIso(
      zonedWallTimeToUtcMs({ year, month, day, hour: clock.hour, minute: clock.minute, second: clock.second }, validDeviceTz)
    );
  }

  // 5) 纯时钟文案（如 7:00 AM / 7pm / 14:30）：须具备合法设备时区且满足独立入参或前置重置上下文；早于 failedAt - 60s 时顺延次日。
  if (!validDeviceTz) return null;

  const bareClockRe = new RegExp(String.raw`\b${CLOCK_PART_SRC}(?![A-Za-z0-9_])`, "i");
  const bareClockM = bareClockRe.exec(text);
  if (bareClockM) {
    const mIdx = bareClockM.index ?? 0;
    const endIdx = mIdx + bareClockM[0].length;
    if (hasTrailingUnknownTz(text, endIdx, validDeviceTz)) return null;
    if (!isStandaloneMatch(text, mIdx, bareClockM[0].length) && !hasResetContextBefore(text, mIdx)) return null;
    const clock = extractClockFields(bareClockM[1], bareClockM[2], bareClockM[3], bareClockM[4], bareClockM[5], bareClockM[6]);
    return clampIso(resolveClockWithTzToMs(clock, { iana: validDeviceTz }, baseMs, minMs));
  }

  return null;
}

function normalizeProviderSlug(raw) {
  const s = String(raw ?? "")
    .slice(0, 256)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  while (start < s.length && s[start] === "-") start += 1;
  let end = s.length;
  while (end > start && s[end - 1] === "-") end -= 1;
  return s.slice(start, end).slice(0, 64);
}

export function extractErrorProvider({
  errorProvider = "",
  error_provider = "",
  actualModel = "",
  actual_model = "",
  model = "",
  platform = "",
} = {}) {
  const explicit = normalizeProviderSlug(errorProvider || error_provider);
  if (explicit) return explicit;
  const effActual = String(actualModel || actual_model || "").trim();
  if (effActual.includes("/")) {
    const prefix = normalizeProviderSlug(effActual.split("/", 1)[0]);
    if (prefix) return prefix;
  }
  const effModel = String(model || "").trim();
  if (effModel.includes("/")) {
    const prefix = normalizeProviderSlug(effModel.split("/", 1)[0]);
    if (prefix) return prefix;
  }
  return normalizeProviderSlug(platform);
}

// 用于按目标步骤模型精准匹配 (agent_id, provider) 冷却表；无前缀时回退 platform 或 "*"。
export function resolveModelProvider(model = "", platform = "") {
  const m = String(model || "").trim();
  if (m.includes("/")) {
    const prefix = normalizeProviderSlug(m.split("/", 1)[0]);
    if (prefix) return prefix;
  }
  return normalizeProviderSlug(platform) || "*";
}

export function formatResetAtDisplay(isoUtc, { timezone = "", short = false } = {}) {
  const ms = Date.parse(String(isoUtc || ""));
  if (!Number.isFinite(ms)) return "";
  const tz = isValidIanaTimezone(timezone) ? String(timezone).trim() : DEFAULT_DISPLAY_TIMEZONE;
  const p = getZonedParts(ms, tz);
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const min = String(p.minute).padStart(2, "0");
  return short ? `${mm}-${dd} ${hh}:${min}` : `${p.year}-${mm}-${dd} ${hh}:${min}`;
}

const NETWORK_TYPE_ERROR_RE =
  /\bTypeError\s*:\s*(?:fetch\s+failed|failed\s+to\s+fetch|networkerror|load\s+failed)/i;

// 高置信度代码/测试自身失败特征：优先于容量与鉴权关键词，避免断言/变量名误判。
const CODE_OR_TEST_FAILURE_RE =
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|CompileError)\b|\bFAIL\s+\S*(?:test|spec)\b|\b(?:test(?:s)?|spec(?:s)?)\s+failed\b|单元测试失败|断言(?:失败|不通过)|expected[ \t]+\S[^\r\n]{0,60}[ \t]+(?:to[ \t]+be|received)\b/i;

const QUOTA_RE =
  /\busage[ _-]?limit\s+(?:reached|exceeded|hit)\b|\b(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:(?:current|daily|weekly|monthly|5-?hour|plan|subscription|account|spending|billing)\s+)?(?:usage|quota|credit|spending|billing|plan|subscription|message|token\s+allowance|session|weekly|monthly|daily)\s+limit\b|\bout\s+of\s+credits?\b|\binsufficient[_ ]?quota\b|\bquota\s+exceeded\b|\bexceeded\s+your\s+(?:current\s+)?quota\b|\bcredit\s+balance\s+is\s+too\s+low\b|\bbilling\s+(?:hard\s+)?limit\b|\bbilling[_ ]error\b|\bbalance\s+(?:is\s+)?exhausted\b|(?:plan|weekly|monthly|daily)\s+limit\s+(?:reached|exceeded|hit)|\b402\s+payment\s+required\b|(?:http|status|code|error)\s*[:=]?\s*402\b|额度已用完|额度用尽|额度不足|配额已用完|配额耗尽|余额不足/i;

const RESOURCE_EXHAUSTED_RE = /\bresource[_ ]?exhausted\b/i;
const PER_MIN_RATE_HINT_RE = /\b(?:per\s+minute|rpm|tpm|rate[ _-]?limit(?:ed|\s+exceeded)?|too\s+many\s+requests|429)\b/i;

const AUTH_EXPIRED_RE =
  /\b401\s+unauthorized\b|(?:http|status|code|error)\s*[:=]?\s*401\b|invalid[_ ]?api[_ ]?key|authentication\s+(?:failed|required|error|expired|invalid)|auth(?:entication)?\s+(?:expired|invalid|required)|token\s+(?:expired|revoked|invalid)|expired[_ ]?token|invalid[_ ]?grant|oauth.{0,24}expired|session\s+expired|credential(?:s)?\s+(?:expired|invalid|missing)|not\s+logged\s+in|please\s+(?:log\s*in|sign\s*in|re-?authenticate)|login\s+required|re-?login|refresh_token_reused|t3_mcp_unauthorized|\bunauthorized\b|登录已过期|授权已过期|未登录|请重新登录|认证失败|令牌已过期/i;

const RATE_LIMIT_RE =
  /\b429\s+too\s+many\s+requests\b|(?:http|status|code|error)\s*[:=]?\s*429\b|too\s+many\s+requests|rate[_ -]?limit(?:ed|\s+exceeded|_exceeded)?|\brpm\s+limit\b|\btpm\s+limit\b|request(?:s)?\s+(?:was|were|is|are|been)?\s*throttled|rate\s+throttl(?:ed|ing)|throttling\s*exception|触发限流|已被限流|暂时(?:被)?限流|请求(?:过于|太)频繁|速率限制|超过(?:请求|速率)限制/i;

const PROVIDER_ERROR_RE =
  /\b502\s+bad\s+gateway\b|\b503\s+service\s+unavailable\b|\b504\s+gateway\s+timeout\b|(?:http(?:\/[0-9.]+)?|status|status[_ ]?code|error)\s*[:=]?\s*50[0234]\b|\boverloaded(?:_error)?\b|(?:http|status|code|error)\s*[:=]?\s*529\b|\b529\b.*overload|bad\s+gateway|service\s+unavailable|gateway\s+timeout|internal\s+server\s+error|\bserver_error\b|temporarily\s+unavailable|upstream\s+(?:error|timeout|unavailable)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket\s+hang\s+up|connection\s+reset|network\s+(?:error|timeout)|fetch\s+failed|No\s+running\s+T3\s+Code\s+server|Could\s+not\s+reach\s+the\s+T3\s+Code\s+server|t3_mcp_server_offline/i;

const TASK_ERROR_RE =
  /receipt_schema_violation|task_lease_expired|command\s+not\s+found|invalid\s+(?:option|flag|argument)|unknown\s+option|No\s+T3\s+Code\s+project\s+matches|Pass\s+modelSelection|\b(?:ENOENT|EACCES|EISDIR)\b|exit_code=|timed\s*out|参数错误|工作区|未找到\s*Worker|审批|compilation\s+failed|build\s+failed/i;

function pickRuleFailureClass(matchPool, { timedOut = false } = {}) {
  if (matchPool) {
    if (NETWORK_TYPE_ERROR_RE.test(matchPool)) return "provider_error";
    if (CODE_OR_TEST_FAILURE_RE.test(matchPool)) return "task_error";
    if (QUOTA_RE.test(matchPool)) return "quota_exhausted";
    if (AUTH_EXPIRED_RE.test(matchPool)) return "auth_expired";
    if (RESOURCE_EXHAUSTED_RE.test(matchPool)) {
      return PER_MIN_RATE_HINT_RE.test(matchPool) ? "rate_limited" : "quota_exhausted";
    }
    if (RATE_LIMIT_RE.test(matchPool)) return "rate_limited";
    if (PROVIDER_ERROR_RE.test(matchPool)) return "provider_error";
    if (TASK_ERROR_RE.test(matchPool)) return "task_error";
  }
  if (timedOut) return "task_error";
  return "unknown";
}

function buildFailureCopy({ errorClass, errorProvider, resetAt, errorText, timezone = "" }) {
  const providerLabel = errorProvider ? `（${errorProvider}）` : "";
  const resetDisplay = resetAt ? formatResetAtDisplay(resetAt, { timezone }) : "";
  const firstLine = cleanFirstLine(errorText, 160);

  if (errorClass === "quota_exhausted") {
    const tail = resetDisplay ? `，预计 ${resetDisplay} 恢复` : "，请等待额度重置或切换其他模型";
    return {
      summary: `额度阻塞${providerLabel}${tail}`,
      error_message: `额度已用完${providerLabel}${tail}`,
      leader_hint: `该提供方额度已用完（勿同模型重试）${resetDisplay ? `，预计 ${resetDisplay} 恢复` : ""}；若节点有多模型或有其他可用节点，可改派其他模型/节点。`,
    };
  }
  if (errorClass === "rate_limited") {
    const tail = resetDisplay ? `，预计 ${resetDisplay} 恢复` : "，请稍后再试";
    return {
      summary: `暂时限流${providerLabel}${tail}`,
      error_message: `请求太频繁，暂时被限流${providerLabel}${tail}`,
      leader_hint: `该提供方暂时限流（已拦截立即重试）${resetDisplay ? `，预计 ${resetDisplay} 恢复` : ""}；请延后或改派其他模型/节点。`,
    };
  }
  if (errorClass === "auth_expired") {
    return {
      summary: `登录已过期${providerLabel}，请在本机重新登录或授权`,
      error_message: `登录或授权已过期${providerLabel}，需重新登录`,
      leader_hint: "该提供方登录/授权已过期，无法通过重试恢复；请提示机主在本机重新登录或授权，或改派其他提供方/节点。",
    };
  }
  if (errorClass === "provider_error") {
    const base = `上游 AI 服务暂时不可用${providerLabel}`;
    const suffix = firstLine && firstLine !== base ? `：${firstLine}` : "";
    return {
      summary: `${base}${suffix}`,
      error_message: `${base}${suffix}`,
      leader_hint: "上游服务瞬时异常，可稍后重试或改派其他节点。",
    };
  }
  if (errorText) {
    return {
      summary: firstLine || errorText.slice(0, 160),
      error_message: errorText.slice(0, 1000),
      leader_hint: "请检查失败原因后决定是否修正指令重试或改派其他节点。",
    };
  }
  return {
    summary: "执行失败（上游未返回具体错误详情）",
    error_message: "执行失败（上游未返回具体错误详情）",
    leader_hint: "上游未返回具体错误详情，请检查目标节点日志或改派其他节点。",
  };
}

function boundLargeErrorInput(raw) {
  const s = String(raw ?? "");
  if (s.length <= 16384) return s;
  return `${s.slice(0, 4096)}\n${s.slice(-12288)}`;
}

function boundMetaInput(raw) {
  const s = String(raw ?? "");
  return s.length <= 256 ? s : s.slice(0, 256);
}

export function classifyFailure({
  error = "",
  errorText = "",
  error_text = "",
  stderr = "",
  errorClass = "",
  error_class = "",
  resetAt = "",
  reset_at = "",
  errorProvider = "",
  error_provider = "",
  actualModel = "",
  actual_model = "",
  model = "",
  platform = "",
  timezone = "",
  displayTimezone = "",
  code = null,
  signal = null,
  timedOut = false,
  failedAt = Date.now(),
} = {}) {
  const boundedError = boundLargeErrorInput(error);
  const boundedErrorText = boundLargeErrorInput(errorText || error_text);
  const boundedStderr = boundLargeErrorInput(stderr);
  const boundedErrorClass = boundMetaInput(errorClass || error_class);
  const boundedErrorProvider = boundMetaInput(errorProvider || error_provider);
  const boundedActualModel = boundMetaInput(actualModel || actual_model);
  const boundedModel = boundMetaInput(model);
  const boundedPlatform = boundMetaInput(platform);
  const boundedTimezone = boundMetaInput(timezone);
  const boundedDisplayTimezone = boundMetaInput(displayTimezone);

  const cleanTextCandidate = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s || isBareWrapperErrorText(s)) return "";
    return sanitizeFailureText(s, { maxLen: 2000 });
  };

  const fromExplicitText = cleanTextCandidate(boundedErrorText);
  const fromError = cleanTextCandidate(boundedError);
  const fromStderr = cleanTextCandidate(boundedStderr);
  const finalErrorText = fromExplicitText || fromError || fromStderr || "";
  const primaryPool = [fromExplicitText, fromError].filter(Boolean).join("\n");

  const rawExplicitClass = boundedErrorClass.trim();
  const hasExplicitClass = rawExplicitClass.length > 0;
  let resolvedClass = "unknown";
  if (hasExplicitClass) {
    resolvedClass = normalizeFailureClass(rawExplicitClass);
  } else {
    const primaryClass = primaryPool
      ? pickRuleFailureClass(primaryPool, { code, signal, timedOut: false })
      : "unknown";
    resolvedClass =
      primaryClass !== "unknown"
        ? primaryClass
        : pickRuleFailureClass(fromStderr, { code, signal, timedOut });
  }
  const classifiedBy = hasExplicitClass ? "caller" : "rule";

  const rawExplicitReset = resetAt !== undefined && resetAt !== null && String(resetAt).trim() !== ""
    ? resetAt
    : reset_at;
  const hasExplicitReset = rawExplicitReset !== undefined && rawExplicitReset !== null && String(rawExplicitReset).trim() !== "";
  let resolvedResetAt = null;
  if (hasExplicitReset) {
    resolvedResetAt = parseResetAt(rawExplicitReset, { failedAt, timezone: boundedTimezone, maxLen: 256 });
  } else if (resolvedClass === "quota_exhausted" || resolvedClass === "rate_limited") {
    resolvedResetAt =
      (primaryPool ? parseResetAt(primaryPool, { failedAt, timezone: boundedTimezone }) : null) ||
      (fromStderr ? parseResetAt(fromStderr, { failedAt, timezone: boundedTimezone }) : null);
  }

  const resolvedProvider = extractErrorProvider({
    errorProvider: boundedErrorProvider,
    actualModel: boundedActualModel,
    model: boundedModel,
    platform: boundedPlatform,
  });

  // timezone 仅用于解析无时区 reset_at；展示文案统一使用 displayTimezone 或中台默认时区，保证 error_message 与 failure.summary 一致。
  const copy = buildFailureCopy({
    errorClass: resolvedClass,
    errorProvider: resolvedProvider,
    resetAt: resolvedResetAt,
    errorText: finalErrorText,
    timezone: boundedDisplayTimezone || DEFAULT_DISPLAY_TIMEZONE,
  });

  return {
    error_class: resolvedClass,
    error_text: finalErrorText,
    reset_at: resolvedResetAt,
    error_provider: resolvedProvider,
    actual_model: sanitizeFailureText(boundedActualModel, { maxLen: 160 }),
    classified_by: classifiedBy,
    summary: copy.summary,
    error_message: copy.error_message,
    leader_hint: copy.leader_hint,
  };
}

export function formatCooldownSummary(cd, { timezone = "" } = {}) {
  if (!cd || typeof cd !== "object") return "";
  const provider = String(cd.provider || "*").trim() || "*";
  const cls = normalizeFailureClass(cd.error_class);
  if (cls === "auth_expired") {
    return `${provider} 登录已过期（需在本机重登）`;
  }
  const kindLabel = cls === "rate_limited" ? "限流" : "额度";
  const until = cd.reset_at ? formatResetAtDisplay(cd.reset_at, { timezone, short: true }) : "";
  if (until) {
    return `${provider} ${kindLabel}冷却至 ${until}${cd.estimated ? "（估算）" : ""}`;
  }
  return `${provider} ${kindLabel}冷却中`;
}

// 为任务详情、Leader 增量与 MCP 读面生成统一只读派生 failure 视图。
export function presentTaskFailure(task, { timezone = "" } = {}) {
  if (!task || typeof task !== "object") return null;
  const meta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const isFailedState = task.state === "failed" || task.state === "rejected";
  if (!isFailedState && !meta?.error_class) return null;

  const hasMetaClass = Boolean(meta?.error_class);
  const failedAt = Number(task.completed_at || task.updated_at || Date.now());
  const classified = hasMetaClass
    ? classifyFailure({
        errorClass: meta.error_class,
        errorText: meta.error_text || "",
        error: task.error_message || "",
        resetAt: meta.reset_at || "",
        errorProvider: meta.error_provider || "",
        actualModel: meta.actual_model || "",
        model: task.model || "",
        timezone,
        failedAt,
      })
    : classifyFailure({
        error: task.error_message || "",
        actualModel: meta?.actual_model || "",
        model: task.model || "",
        timezone,
        failedAt,
      });

  const errorClass = classified.error_class;
  if (task.state === "rejected" && !hasMetaClass) {
    const rawErr = sanitizeFailureText(task.error_message || "", { maxLen: 2000 });
    return {
      error_class: "unknown",
      error_provider: classified.error_provider || "",
      reset_at: null,
      error_text: rawErr,
      classified_by: "rule",
      label: "审批被拒",
      summary: rawErr ? `审批被拒：${cleanFirstLine(rawErr, 160)}` : "审批被拒",
      leader_hint: "该操作未获机主审批通过，请尊重机主决定并向机主反馈，切勿擅自再次发起相同操作。",
    };
  }
  const classifiedBy = hasMetaClass && meta.classified_by ? String(meta.classified_by) : classified.classified_by;
  const resetAt = hasMetaClass ? (meta.reset_at ?? classified.reset_at ?? null) : classified.reset_at;
  const errorText = hasMetaClass && meta.error_text !== undefined
    ? sanitizeFailureText(meta.error_text, { maxLen: 2000 })
    : classified.error_text;
  const copy = buildFailureCopy({
    errorClass,
    errorProvider: classified.error_provider,
    resetAt,
    errorText,
    timezone: timezone || DEFAULT_DISPLAY_TIMEZONE,
  });

  const replayGuarded = meta?.replay_guarded === true;
  const mayHaveExecuted = meta?.may_have_executed === true;
  const leaderHint =
    replayGuarded &&
    mayHaveExecuted &&
    !NON_RETRYABLE_FAILURE_CLASSES.has(errorClass)
      ? "该任务在失联或中断前可能已执行（不保证外部操作仅执行一次），请勿自动重派；先提示机主核对结果后再决定是否明确人工重试。"
      : copy.leader_hint;

  return {
    error_class: errorClass,
    error_provider: classified.error_provider || "",
    reset_at: resetAt || null,
    error_text: errorText,
    classified_by: classifiedBy,
    label: FAILURE_CLASS_LABELS[errorClass] || "执行失败",
    summary: copy.summary,
    leader_hint: leaderHint,
    ...(replayGuarded ? { replay_guarded: true } : {}),
    ...(mayHaveExecuted ? { may_have_executed: true } : {}),
  };
}
