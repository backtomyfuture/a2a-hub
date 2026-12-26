import { makeHttpError } from "./errors.mjs";
import { sliceCodePoints } from "./event-hooks.mjs";
import { extractDeliverables, redactSensitiveText } from "./receipt.mjs";
import { collectTaskDeliverables, formatDeliverablesLine } from "./task-present.mjs";
import {
  VALID_GATE_SOURCES, VALID_GATE_MODES, validateSafeFieldPath, isGateScalarValue,
  normalizeGateRule, resolveGateFieldValue, evalGatePredicate, evaluateGateRule,
} from "./gate-rules.mjs";

const NOTIFY_RULE_ALLOWED_KEYS = new Set([
  "source",
  "field",
  "op",
  "value",
  "mode",
  "message_field",
  "title_field",
  "title",
  "bark",
]);
const BARK_ALLOWED_KEYS = new Set(["sound", "level", "call", "group", "volume"]);
export const BARK_LEVELS = new Set(["active", "timeSensitive", "passive", "critical"]);
export const BARK_SOUND_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const BARK_CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
export const MAX_NOTIFY_BARK_GROUP_LEN = 48;

export function normalizeBarkOptions(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw makeHttpError("notify_rule.bark 必须是对象", 400, "invalid_notify_rule");
  }
  for (const k of Object.keys(raw)) {
    if (!BARK_ALLOWED_KEYS.has(k)) {
      throw makeHttpError(
        `notify_rule.bark 包含不支持的字段: ${k}（仅支持 sound / level / call / group / volume）`,
        400,
        "invalid_notify_rule"
      );
    }
  }
  const out = {};
  if (raw.sound !== undefined && raw.sound !== null && raw.sound !== "") {
    const sound = String(raw.sound).trim();
    if (!BARK_SOUND_RE.test(sound)) {
      throw makeHttpError("notify_rule.bark.sound 仅允许 1..48 位字母、数字、点、下划线与连字符", 400, "invalid_notify_rule");
    }
    out.sound = sound;
  }
  if (raw.level !== undefined && raw.level !== null && raw.level !== "") {
    const level = String(raw.level).trim();
    if (!BARK_LEVELS.has(level)) {
      throw makeHttpError("notify_rule.bark.level 仅支持 active / timeSensitive / passive / critical", 400, "invalid_notify_rule");
    }
    out.level = level;
  }
  if (raw.call !== undefined && raw.call !== null) {
    if (typeof raw.call !== "boolean") {
      throw makeHttpError("notify_rule.bark.call 必须是布尔值", 400, "invalid_notify_rule");
    }
    if (raw.call) out.call = true;
  }
  if (raw.group !== undefined && raw.group !== null) {
    if (typeof raw.group !== "string") {
      throw makeHttpError("notify_rule.bark.group 必须是字符串", 400, "invalid_notify_rule");
    }
    if (BARK_CONTROL_CHARS_RE.test(raw.group)) {
      throw makeHttpError("notify_rule.bark.group 禁止包含换行或控制字符", 400, "invalid_notify_rule");
    }
    const group = raw.group.trim();
    if (group.length > MAX_NOTIFY_BARK_GROUP_LEN) {
      throw makeHttpError(`notify_rule.bark.group 长度不能超过 ${MAX_NOTIFY_BARK_GROUP_LEN} 个字符`, 400, "invalid_notify_rule");
    }
    if (group) out.group = group;
  }
  if (raw.volume !== undefined && raw.volume !== null) {
    if (typeof raw.volume !== "number" || !Number.isFinite(raw.volume) || !Number.isInteger(raw.volume) || raw.volume < 0 || raw.volume > 10) {
      throw makeHttpError("notify_rule.bark.volume 必须是 0..10 之间的整数", 400, "invalid_notify_rule");
    }
    out.volume = raw.volume;
  }
  return Object.keys(out).length ? out : null;
}
export const MAX_NOTIFY_TITLE_LEN = 120;
const MAX_NOTIFY_MESSAGE_LEN = 400;
export const VALID_NOTIFY_MODES = new Set(["errors_only", "always", "receipt", "rule"]);
export const VALID_NOTIFY_URGENCIES = new Set(["none", "low", "normal", "high", "urgent"]);
const URGENCY_RANK = { none: 0, low: 1, normal: 2, high: 3, urgent: 4 };

// 线性时间 O(n) 剥离 Markdown 链接 [text](url) 与图片 ![alt](url)，
// 消除嵌套括号量词造成的灾难性回溯 ReDoS，同时支持 URL 内单层成对括号（如 Wikipedia 链接）。
function stripMarkdownLinksLinear(input) {
  const len = input.length;
  if (!input.includes("[")) return input;
  let out = "";
  let i = 0;
  // 记录“已确认到该行尾均无 `]`”的位置边界，使 `[`×N 同行缺失 `]` 严格退化为 O(n) 而非 O(n²)
  let noCloseBracketUntil = -1;
  while (i < len) {
    const isImg = input[i] === "!" && i + 1 < len && input[i + 1] === "[";
    if (!isImg && input[i] !== "[") {
      out += input[i];
      i += 1;
      continue;
    }
    const labelStart = isImg ? i + 2 : i + 1;
    if (labelStart < noCloseBracketUntil) {
      out += input[i];
      i += 1;
      continue;
    }
    let labelEnd = -1;
    let lineEnd = len;
    for (let j = labelStart; j < len; j += 1) {
      const ch = input[j];
      if (ch === "\n") {
        lineEnd = j;
        break;
      }
      if (ch === "]") {
        labelEnd = j;
        break;
      }
    }
    if (labelEnd < 0) {
      noCloseBracketUntil = lineEnd;
      out += input[i];
      i += 1;
      continue;
    }
    if ((!isImg && labelEnd === labelStart) || labelEnd + 1 >= len || input[labelEnd + 1] !== "(") {
      out += input[i];
      i += 1;
      continue;
    }
    let k = labelEnd + 2;
    let parenDepth = 0;
    let urlEnd = -1;
    let hasUrlChar = false;
    while (k < len) {
      const ch = input[k];
      if (ch === "\n" || ch === " " || ch === "\t" || ch === "\r") break;
      if (ch === "(") {
        if (parenDepth >= 2) break;
        parenDepth += 1;
        hasUrlChar = true;
      } else if (ch === ")") {
        if (parenDepth === 0) {
          urlEnd = k;
          break;
        }
        parenDepth -= 1;
        hasUrlChar = true;
      } else {
        hasUrlChar = true;
      }
      k += 1;
    }
    if (urlEnd >= 0 && hasUrlChar) {
      out += input.slice(labelStart, labelEnd);
      i = urlEnd + 1;
    } else {
      out += input[i];
      i += 1;
    }
  }
  return out;
}

// 线性时间 O(n) 剥离行内反引号 `code` / ``code``，避免 (`+)([^\n]*?)\1 在连续反引号上产生回溯。
function stripInlineBackticksLinear(input) {
  if (!input.includes("`")) return input;
  const len = input.length;
  let out = "";
  let i = 0;
  while (i < len) {
    if (input[i] !== "`") {
      out += input[i];
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < len && input[i + ticks] === "`") ticks += 1;
    const delim = "`".repeat(ticks);
    const nl = input.indexOf("\n", i + ticks);
    const searchEnd = nl >= 0 ? nl : len;
    const closeIdx = input.indexOf(delim, i + ticks);
    if (closeIdx >= 0 && closeIdx < searchEnd && input[closeIdx + ticks] !== "`") {
      out += input.slice(i + ticks, closeIdx);
      i = closeIdx + ticks;
    } else {
      out += delim;
      i += ticks;
    }
  }
  return out;
}

// 纯文本去 Markdown（内置于 core，不反向依赖 web/markdown.js），保护标识符下划线不被剥离。
// 行级规则一律使用 [ \t] 而非 \s，禁止跨行回溯造成 ReDoS。
export function stripMarkdownText(raw) {
  let s = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (!s.trim()) return "";
  s = s.replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ");
  s = s.replace(/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, " ");
  s = s.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, " ");
  s = s.replace(/^ {0,3}#{1,6}[ \t]+/gm, "");
  s = s.replace(/^ {0,3}>[ \t]?/gm, "");
  s = s.replace(/^ {0,6}[-*+][ \t]+\[[ xX]\][ \t]+/gm, "");
  s = s.replace(/^ {0,6}(?:[-*+]|\d{1,9}[.)])[ \t]+/gm, "");
  s = s.replace(/\|/g, " ");
  s = stripMarkdownLinksLinear(s);
  s = stripInlineBackticksLinear(s);
  s = s.replace(/(?<!\*)\*\*\*(?![ \t\n*])([^*\n]+?)(?<![ \t\n*])\*\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<!\*)\*\*(?![ \t\n*])([^*\n]+?)(?<![ \t\n*])\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])__(?![ \t\n_])([^_\n]+?)(?<![ \t\n_])__(?![A-Za-z0-9_])/g, (m, inner) =>
    /^[a-z][a-z0-9]*$/.test(inner) ? m : inner
  );
  s = s.replace(/~~(?![ \t\n~])([^~\n]+?)(?<![ \t\n~])~~/g, "$1");
  s = s.replace(/(?<!\*)\*(?![ \t\n*])([^*\n]+?)(?<![ \t\n*])\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])_(?![ \t\n_])([^_\n]+?)(?<![ \t\n_])_(?![A-Za-z0-9_])/g, "$1");
  return s.replace(/\s+/g, " ").trim();
}

// 推送外部通知前先做预截断（防大载荷拖慢事件循环）与凭据脱敏，再清理 Markdown 格式符号、压平单行并按码点截断，
// 防止 stderr/摘要中的 Token 或 URL 凭据外发到飞书/Telegram，也避免手机推送露出裸 ** / ### / | 符号或半个 emoji。
export function sanitizeAlertDetail(raw, maxLen = 160) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.trunc(Number(maxLen)) : 160;
  const rawStr = String(raw ?? "");
  const preCap = Math.max(limit * 8, 2048);
  const bounded = rawStr.length > preCap ? sliceCodePoints(rawStr, preCap) : rawStr;
  // 保留 ah_[REDACTED] 前缀约定（先于 redactSensitiveText 处理，避免 ah_* 被吞成裸 [REDACTED]），
  // 再复用统一凭据脱敏内核覆盖 Bearer、sk-*/AIza*/ghp_*、Cookie/Set-Cookie、PEM 等，最后叠加 URL/查询串/Markdown 清理。
  const redacted = redactSensitiveText(bounded.replace(/\bah_[A-Za-z0-9_-]+/g, "ah_[REDACTED]"))
    .replace(/\r\n?/g, "\n")
    .replace(/(https?:\/\/)[^/\s?#]+@/gi, "$1[REDACTED]@")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bah_[A-Za-z0-9_-]+/g, "ah_[REDACTED]")
    .replace(
      /([?&;](?:token|access_token|refresh_token|api_key|apikey|key|secret|client_secret|password|pwd|sig|signature|x-amz-signature|x-amz-security-token|auth|authorization|jwt)=)[^&\s;#]+/gi,
      "$1[REDACTED]"
    )
    .replace(/((?:token|api_key|secret|password|pwd)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  const flat = stripMarkdownText(redacted);
  if (Array.from(flat).length <= limit) return flat;
  return `${sliceCodePoints(flat, limit)}…`;
}

// 声明式终态通知规则校验与规范化（复用 gate_rule 谓词，额外支持无条件兜底 op="always"，禁止 on_false）。
function normalizeSingleNotifyRule(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw makeHttpError("notify_rule 必须是对象", 400, "invalid_notify_rule");
  }
  for (const k of Object.keys(raw)) {
    if (!NOTIFY_RULE_ALLOWED_KEYS.has(k)) {
      throw makeHttpError(`notify_rule 包含不支持的字段: ${k}`, 400, "invalid_notify_rule");
    }
  }
  const messageField = validateSafeFieldPath(raw.message_field, {
    ruleName: "notify_rule",
    fieldName: "message_field",
    errorCode: "invalid_notify_rule",
  });
  const titleField = validateSafeFieldPath(raw.title_field, {
    ruleName: "notify_rule",
    fieldName: "title_field",
    errorCode: "invalid_notify_rule",
  });
  let title = "";
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== "string") {
      throw makeHttpError("notify_rule.title 必须是字符串", 400, "invalid_notify_rule");
    }
    title = raw.title.trim().slice(0, MAX_NOTIFY_TITLE_LEN);
  }

  const rawOp = typeof raw.op === "string" ? raw.op.trim().toLowerCase() : "";
  let pred;
  if (rawOp === "always") {
    const source = raw.source !== undefined ? String(raw.source || "").trim().toLowerCase() : "data";
    if (!VALID_GATE_SOURCES.has(source)) {
      throw makeHttpError(`无效的 notify_rule.source "${raw.source}"（仅支持 data / text）`, 400, "invalid_notify_rule");
    }
    if (raw.field !== undefined && raw.field !== null && raw.field !== "") {
      validateSafeFieldPath(raw.field, {
        ruleName: "notify_rule",
        fieldName: "field",
        errorCode: "invalid_notify_rule",
      });
    }
    if (raw.value !== undefined && !isGateScalarValue(raw.value)) {
      throw makeHttpError("notify_rule.value 仅支持标量值", 400, "invalid_notify_rule");
    }
    const mode = raw.mode !== undefined ? String(raw.mode || "").trim().toLowerCase() : "any";
    if (!VALID_GATE_MODES.has(mode)) {
      throw makeHttpError(`无效的 notify_rule.mode "${raw.mode}"（仅支持 any / all）`, 400, "invalid_notify_rule");
    }
    pred = { source, field: "", op: "always", mode };
  } else {
    const predInput = {
      ...(raw.source !== undefined ? { source: raw.source } : {}),
      ...(raw.field !== undefined ? { field: raw.field } : {}),
      ...(raw.op !== undefined ? { op: raw.op } : {}),
      ...(raw.value !== undefined ? { value: raw.value } : {}),
      ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
    };
    try {
      pred = normalizeGateRule(predInput);
    } catch (err) {
      const msg = String(err?.message || "notify_rule 配置无效").replace(/\bgate_rule\b/g, "notify_rule");
      throw makeHttpError(msg, err?.statusCode || 400, "invalid_notify_rule");
    }
  }
  const bark = normalizeBarkOptions(raw.bark);
  return {
    source: pred.source,
    field: pred.field,
    op: pred.op,
    ...(Object.prototype.hasOwnProperty.call(pred, "value") ? { value: pred.value } : {}),
    mode: pred.mode,
    ...(messageField ? { message_field: messageField } : {}),
    ...(titleField ? { title_field: titleField } : {}),
    ...(title ? { title } : {}),
    ...(bark ? { bark } : {}),
  };
}

export function normalizeNotifyRule(raw) {
  if (Array.isArray(raw)) {
    throw makeHttpError(
      'notify_rule 仅支持单条条件对象；多分支分级提醒请改用 notify_mode: "receipt"，由脚本回执输出 receipt.data.notify',
      400,
      "invalid_notify_rule"
    );
  }
  if (!raw || typeof raw !== "object") {
    throw makeHttpError("notify_rule 必须是对象", 400, "invalid_notify_rule");
  }
  return normalizeSingleNotifyRule(raw);
}

// 统一读取侧老库多分支数组兼容提取器：跳过 null / 非对象脏项，返回首个合法条件对象及截断标记（绝不抛异常）。
export function pickLegacyNotifyRule(rawRule) {
  if (!Array.isArray(rawRule)) {
    const obj = rawRule && typeof rawRule === "object" ? rawRule : null;
    return { rule: obj, fromLegacyArray: false, truncated: false, totalCount: obj ? 1 : 0 };
  }
  let first = null;
  let validCount = 0;
  for (const item of rawRule) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (!first) first = item;
      validCount += 1;
    }
  }
  return {
    rule: first,
    fromLegacyArray: true,
    truncated: validCount > 1,
    totalCount: rawRule.length,
  };
}

// 只读容错辅助：提取合法非空 bark.group（兼容老库遗留单对象或数组，供 paused_error 分组继承，绝不抛异常）。
export function extractNotifyBarkGroup(rawRule) {
  try {
    if (!rawRule) return "";
    const first = pickLegacyNotifyRule(rawRule).rule;
    const g = first?.bark?.group;
    if (typeof g !== "string" || BARK_CONTROL_CHARS_RE.test(g)) return "";
    const trimmed = g.trim();
    return trimmed && trimmed.length <= MAX_NOTIFY_BARK_GROUP_LEN ? trimmed : "";
  } catch {
    return "";
  }
}

function extractReceiptScalarText(orderedTasks, fieldPath, maxLen) {
  if (!fieldPath) return "";
  for (const t of orderedTasks) {
    const val = resolveGateFieldValue(t?.receipt?.data, fieldPath);
    if (typeof val === "string") {
      const s = val.trim();
      if (s) return s.slice(0, maxLen);
    } else if ((typeof val === "number" && Number.isFinite(val)) || typeof val === "boolean") {
      return String(val).trim().slice(0, maxLen);
    }
  }
  return "";
}

function evaluateSingleNotifyRule(rule, taskList) {
  if (rule.op === "always") {
    const passed = taskList.length > 0;
    const matchedCount = taskList.length;
    const reason = `${rule.source} always (${rule.mode}, ${matchedCount}/${taskList.length})`;
    const matchedTasks = passed ? taskList : [];
    const message = passed ? extractReceiptScalarText(matchedTasks, rule.message_field, MAX_NOTIFY_MESSAGE_LEN) : "";
    const dynamicTitle = passed ? extractReceiptScalarText(matchedTasks, rule.title_field, MAX_NOTIFY_TITLE_LEN) : "";
    const finalTitle = passed ? (dynamicTitle || rule.title || "") : (rule.title || "");
    return {
      passed,
      mode: rule.mode,
      matched_count: matchedCount,
      total: taskList.length,
      reason,
      ...(message ? { message } : {}),
      ...(finalTitle ? { title: finalTitle } : {}),
      ...(rule.bark ? { bark: rule.bark } : {}),
    };
  }

  const predRule = {
    source: rule.source,
    field: rule.field,
    op: rule.op,
    ...(Object.prototype.hasOwnProperty.call(rule, "value") ? { value: rule.value } : {}),
    mode: rule.mode,
  };
  const gateEval = evaluateGateRule(predRule, taskList);

  let message = "";
  let dynamicTitle = "";
  if (gateEval.passed && (rule.message_field || rule.title_field)) {
    const matchedTasks = taskList.filter((t) => {
      const rootVal = rule.source === "text" ? (t?.receipt?.text ?? "") : (t?.receipt?.data ?? undefined);
      return evalGatePredicate(resolveGateFieldValue(rootVal, rule.field), rule.op, rule.value);
    });
    const ordered = [...matchedTasks, ...taskList.filter((t) => !matchedTasks.includes(t))];
    if (rule.message_field) {
      message = extractReceiptScalarText(ordered, rule.message_field, MAX_NOTIFY_MESSAGE_LEN);
    }
    if (rule.title_field) {
      dynamicTitle = extractReceiptScalarText(ordered, rule.title_field, MAX_NOTIFY_TITLE_LEN);
    }
  }
  const finalTitle = gateEval.passed ? (dynamicTitle || rule.title || "") : (rule.title || "");

  return {
    passed: gateEval.passed,
    mode: gateEval.mode,
    matched_count: gateEval.matched_count,
    total: gateEval.total_count,
    reason: gateEval.reason,
    ...(message ? { message } : {}),
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(rule.bark ? { bark: rule.bark } : {}),
  };
}

export function evaluateNotifyRule(rawRule, tasks = []) {
  // 对老库遗留的旧数组规则在读取侧平滑取首个合法对象兼容，新建/修改由 normalizeNotifyRule 严格收口为单条对象
  const picked = pickLegacyNotifyRule(rawRule);
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  if (picked.fromLegacyArray && !picked.rule) {
    return {
      passed: false,
      mode: "any",
      matched_count: 0,
      total: taskList.length,
      reason: "legacy_array_empty",
    };
  }
  const normalized = normalizeSingleNotifyRule(picked.rule);
  const single = evaluateSingleNotifyRule(normalized, taskList);
  if (picked.truncated) {
    return {
      ...single,
      reason: `${single.reason} [legacy_array_truncated]`,
      legacy_array_truncated: true,
    };
  }
  return single;
}

// 严格校验可信本地 Script Worker 身份：
// 仅信任经设备 workers.json 同步落库的 device-worker（且挂靠真实 device_id），或直接标记为 kind="script" 的本地定义；
// 绝不允许独立/云端 AI Agent 通过自写 metadata.worker_kind="script" 绕过 urgent 封顶。
function isScriptAgentRecord(ag) {
  if (!ag || typeof ag !== "object") return false;
  const kind = String(ag.kind || "").trim().toLowerCase();
  if (kind === "script") return true;
  if (kind === "device-worker" && String(ag.device_id || "").trim()) {
    return (
      String(ag.worker_kind || "").trim().toLowerCase() === "script" ||
      String(ag.metadata?.worker_kind || "").trim().toLowerCase() === "script"
    );
  }
  return false;
}

// 容错提取并校验 receipt.data.notify.bark：非法字段静默忽略不拖垮整个 run；
// 非 script Agent 试图通过 level="critical" / call=true 提权时强制剥离 critical/call/sound/volume 并标记越权。
export function sanitizeReceiptBarkOptions(rawBark, { allowUrgent = false } = {}) {
  const input = rawBark && typeof rawBark === "object" && !Array.isArray(rawBark) ? rawBark : null;
  if (!input) return { bark: null, escalatedByBark: false };
  const out = {};
  let escalatedByBark = false;

  if (typeof input.group === "string" && !BARK_CONTROL_CHARS_RE.test(input.group)) {
    const g = input.group.trim();
    if (g && g.length <= MAX_NOTIFY_BARK_GROUP_LEN) {
      out.group = g;
    }
  }
  const rawLevel = typeof input.level === "string" ? input.level.trim() : "";
  const rawCall = input.call === true || input.call === "1" || input.call === 1;
  if (!allowUrgent && (rawLevel === "critical" || rawCall)) {
    escalatedByBark = true;
  }

  if (rawLevel && BARK_LEVELS.has(rawLevel)) {
    if (allowUrgent || rawLevel !== "critical") {
      out.level = rawLevel;
    }
  }
  if (allowUrgent) {
    if (rawCall) out.call = true;
    if (typeof input.sound === "string") {
      const s = input.sound.trim();
      if (BARK_SOUND_RE.test(s)) out.sound = s;
    }
    if (typeof input.volume === "number" && Number.isFinite(input.volume) && Number.isInteger(input.volume) && input.volume >= 0 && input.volume <= 10) {
      out.volume = input.volume;
    }
  }
  return {
    bark: Object.keys(out).length ? out : null,
    escalatedByBark,
  };
}

export function resolveScheduleNotifyMode(tpl) {
  if (!tpl || typeof tpl !== "object") return "errors_only";
  const raw = typeof tpl.notify_mode === "string" ? tpl.notify_mode.trim().toLowerCase() : "";
  if (VALID_NOTIFY_MODES.has(raw)) return raw;
  if (tpl.notify_rule !== undefined && tpl.notify_rule !== null) return "rule";
  return "errors_only";
}

// 评估脚本/任务回执中的语义化通知协议 receipt.data.notify：
// 仅 script Worker 允许 urgent（critical/call/sound/volume），非 script 一律安全封顶至 high 并审计标记 capped_urgency。
export function evaluateReceiptNotify(tasks = [], { store = null } = {}) {
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  let best = null;

  for (const t of taskList) {
    const rawNotify = t?.receipt?.data?.notify;
    if (!rawNotify || typeof rawNotify !== "object" || Array.isArray(rawNotify)) continue;

    const ag =
      store && typeof store.getAgent === "function" && t.to_agent_id
        ? store.getAgent(t.to_agent_id)
        : (t._agent && typeof t._agent === "object" ? t._agent : null);
    const allowUrgent = isScriptAgentRecord(ag);

    const rawUrgency = typeof rawNotify.urgency === "string" ? rawNotify.urgency.trim().toLowerCase() : "";
    const title =
      typeof rawNotify.title === "string" || typeof rawNotify.title === "number"
        ? sanitizeAlertDetail(rawNotify.title, MAX_NOTIFY_TITLE_LEN)
        : "";
    const body =
      typeof rawNotify.body === "string" || typeof rawNotify.body === "number"
        ? sanitizeAlertDetail(rawNotify.body, MAX_NOTIFY_MESSAGE_LEN)
        : "";

    let urgency;
    if (VALID_NOTIFY_URGENCIES.has(rawUrgency)) {
      urgency = rawUrgency;
    } else if (rawUrgency || title || body) {
      urgency = "normal";
    } else {
      urgency = "none";
    }

    const rawBark =
      rawNotify.bark && typeof rawNotify.bark === "object" && !Array.isArray(rawNotify.bark)
        ? { ...rawNotify.bark }
        : {};
    if (typeof rawNotify.group === "string" && rawBark.group === undefined) {
      rawBark.group = rawNotify.group;
    }
    const { bark, escalatedByBark } = sanitizeReceiptBarkOptions(rawBark, { allowUrgent });

    let cappedUrgency = false;
    if (!allowUrgent && (urgency === "urgent" || escalatedByBark)) {
      urgency = "high";
      cappedUrgency = true;
    }

    const rank = URGENCY_RANK[urgency] ?? 0;
    if (!best || rank > best.rank) {
      best = { rank, urgency, cappedUrgency, title, body, bark, taskId: t.id || "" };
    }
  }

  if (!best) {
    return {
      matched: false,
      passed: false,
      source: "receipt",
      urgency: "none",
      capped_urgency: false,
      title: "",
      body: "",
      bark: null,
      reason: "no_receipt_notify",
    };
  }

  if (best.urgency === "none") {
    return {
      matched: false,
      passed: false,
      source: "receipt",
      urgency: "none",
      capped_urgency: best.cappedUrgency,
      title: best.title,
      body: best.body,
      bark: best.bark,
      reason: "urgency=none",
    };
  }

  return {
    matched: true,
    passed: true,
    source: "receipt",
    urgency: best.urgency,
    capped_urgency: best.cappedUrgency,
    title: best.title,
    body: best.body,
    bark: best.bark,
    reason: best.cappedUrgency
      ? `receipt.notify(${best.urgency}, capped_from_urgent)`
      : `receipt.notify(${best.urgency})`,
  };
}

const SENSITIVE_URL_PARAM_RE =
  /(?:^|[_-])(?:token|secret|sig|signature|auth|authorization|key|apikey|pass|passwd|password|pwd|cred|credential|jwt|session|cookie)(?:$|[_-])|token|secret|signature|password|credential|apikey/i;
const SENSITIVE_URL_VAL_RE =
  /^(?:ah_[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]+|sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|bearer\s+)/i;
const SENSITIVE_URL_EMBEDDED_RE =
  /(?:(?:^|[?&;#])(?:token|access_token|refresh_token|secret|client_secret|sig|signature|x-amz-signature|x-amz-security-token|auth|authorization|key|api_key|apikey|pass|passwd|password|pwd|cred|credential|jwt|session)\s*=|https?:\/\/[^/\s?#]+@|(?:ah_|gh[pousr]_|github_pat_|glpat-|AIza[A-Za-z0-9_-]{16}|xox[baprs]-|sk-)[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i;

// 严格按 WHATWG URL 清洗外发通知交付物链接：剥离 userinfo 凭据、删除敏感 query/fragment（含分号参数与嵌套凭据），超长整条放弃以免截成死链。
export function sanitizeDeliverableUrl(raw, maxLen = 240) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n\t\u0000-\u001f\u007f\u0080-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, "")
    .trim();
  if (!cleaned) return "";
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  parsed.username = "";
  parsed.password = "";
  for (const [k, v] of [...parsed.searchParams.entries()]) {
    const valStr = String(v || "").trim();
    // 对含分号分隔参数（如 ?a=1;token=x）或嵌套 URL 凭据（如 ?next=https://u:p@...）一并剔除
    if (
      SENSITIVE_URL_PARAM_RE.test(k) ||
      SENSITIVE_URL_VAL_RE.test(valStr) ||
      SENSITIVE_URL_EMBEDDED_RE.test(valStr)
    ) {
      parsed.searchParams.delete(k);
    }
  }
  if (parsed.hash && SENSITIVE_URL_EMBEDDED_RE.test(parsed.hash)) {
    parsed.hash = "";
  }
  const out = parsed.toString();
  if (out.length > maxLen) return "";
  return out;
}

// 统一终态通知评估入口（供 WorkflowService._completeRun 与 CoordinatorService 共用，保持单引擎一致性）。
export function evaluateScheduleNotification({
  schedule = null,
  sinkTasks = [],
  allTasks = null,
  finalSummary = "",
  earlyStopped = false,
  store = null,
  logger = null,
} = {}) {
  const mode = schedule ? resolveScheduleNotifyMode(schedule.task_template) : "errors_only";
  if (earlyStopped) {
    return {
      mode,
      matched: false,
      source: mode,
      urgency: "none",
      capped_urgency: false,
      title: "",
      body: "",
      bark: null,
      reason: "early_stopped",
      suppressed: true,
      notifyExtra: {},
    };
  }

  if (!schedule) {
    return {
      mode: "errors_only",
      matched: false,
      source: "errors_only",
      urgency: null,
      capped_urgency: false,
      title: "",
      body: "",
      bark: null,
      reason: "no_schedule",
      suppressed: false,
      notifyExtra: {},
    };
  }

  if (mode === "always") {
    const primaryTasks = Array.isArray(sinkTasks) ? sinkTasks.filter(Boolean) : [];
    const candidateTasks = [];
    const seenTaskIds = new Set();
    const pushTasks = (list) => {
      for (const t of Array.isArray(list) ? list : []) {
        if (!t) continue;
        if (t.id) {
          if (seenTaskIds.has(t.id)) continue;
          seenTaskIds.add(t.id);
        }
        candidateTasks.push(t);
      }
    };
    pushTasks(primaryTasks);
    pushTasks(allTasks);

    // 仅剥离中台 WorkflowService._formatTaskHandoffBody 自动拼接的精确「交付物：...」行，保留 Agent 正文自写的交付物说明
    const autoDelivLines = new Set(primaryTasks.map((t) => formatDeliverablesLine(t)).filter(Boolean));
    const summaryWithoutAutoDeliv = String(finalSummary || "")
      .split(/\r?\n/)
      .filter((line) => !autoDelivLines.has(line.trim()))
      .join("\n");
    const rawSummary = sanitizeAlertDetail(summaryWithoutAutoDeliv, 240);

    const safeDelivs = [];
    const seenUrls = new Set();
    const pushDeliverable = (d) => {
      if (safeDelivs.length >= 2) return;
      const cleanUrl = sanitizeDeliverableUrl(d?.url, 240);
      if (!cleanUrl || seenUrls.has(cleanUrl)) return;
      seenUrls.add(cleanUrl);
      const label = sanitizeAlertDetail(d?.title || d?.type || d?.kind || "链接", 40) || "链接";
      safeDelivs.push({ label, url: cleanUrl });
    };
    // 优先取显式结构化 deliverables（末端任务优先，其次整轮/整链任务），不足 2 条再从正文提取标准 PR/Issue/Commit 交付物链接
    for (const t of candidateTasks) {
      for (const d of collectTaskDeliverables(t)) {
        pushDeliverable(d);
        if (safeDelivs.length >= 2) break;
      }
      if (safeDelivs.length >= 2) break;
    }
    if (safeDelivs.length < 2) {
      for (const t of candidateTasks) {
        const textPool = [t?.receipt?.text, t?.receipt?.summary].filter(Boolean).join("\n");
        if (!textPool) continue;
        for (const d of extractDeliverables(textPool)) {
          pushDeliverable(d);
          if (safeDelivs.length >= 2) break;
        }
        if (safeDelivs.length >= 2) break;
      }
    }

    const MAX_ALWAYS_BODY = 360;
    let summaryPart = rawSummary || (safeDelivs.length ? "" : "任务已完成（无摘要正文）");
    const chosenDelivs = [];
    const buildDelivBlock = (items) =>
      items.length ? `交付物:\n${items.map((d) => `- ${d.label}: ${d.url}`).join("\n")}` : "";

    // 整条装不下则省略该条链接，绝不从 URL 中间截断成死链
    for (const d of safeDelivs) {
      const nextItems = [...chosenDelivs, d];
      const nextDelivBlock = buildDelivBlock(nextItems);
      if (nextDelivBlock.length > MAX_ALWAYS_BODY) continue;
      const joined = [summaryPart, nextDelivBlock].filter(Boolean).join("\n");
      if (joined.length <= MAX_ALWAYS_BODY) {
        chosenDelivs.push(d);
        continue;
      }
      const availForSummary = MAX_ALWAYS_BODY - nextDelivBlock.length - 1;
      if (!summaryPart || availForSummary >= 61) {
        if (summaryPart) summaryPart = sanitizeAlertDetail(summaryWithoutAutoDeliv, availForSummary - 1);
        chosenDelivs.push(d);
      }
    }

    const delivBlock = buildDelivBlock(chosenDelivs);
    const bodyText = [summaryPart, delivBlock].filter(Boolean).join("\n") || "任务已完成（无摘要正文）";
    return {
      mode: "always",
      matched: true,
      source: "always",
      urgency: "normal",
      capped_urgency: false,
      title: "",
      body: bodyText,
      bark: null,
      reason: "always",
      suppressed: false,
      notifyExtra: {
        notify_matched: true,
        notify_urgency: "normal",
        notify_message: summaryPart,
        ...(chosenDelivs.length ? { notify_deliverables: chosenDelivs } : {}),
      },
    };
  }

  if (mode === "receipt") {
    const recEval = evaluateReceiptNotify(sinkTasks, { store });
    if (recEval.matched) {
      const bodyText = recEval.body || sanitizeAlertDetail(finalSummary, 240);
      return {
        mode: "receipt",
        matched: true,
        source: "receipt",
        urgency: recEval.urgency,
        capped_urgency: recEval.capped_urgency,
        title: recEval.title,
        body: bodyText,
        bark: recEval.bark,
        reason: recEval.reason,
        suppressed: false,
        notifyExtra: {
          notify_matched: true,
          notify_urgency: recEval.urgency,
          notify_capped_urgency: recEval.capped_urgency,
          notify_message: bodyText,
          ...(recEval.title ? { notify_title: recEval.title } : {}),
          ...(recEval.bark ? { notify_bark: recEval.bark } : {}),
          notify_receipt_result: recEval,
        },
      };
    }
    return {
      mode: "receipt",
      matched: false,
      source: "receipt",
      urgency: recEval.urgency || "none",
      capped_urgency: recEval.capped_urgency,
      title: recEval.title,
      body: recEval.body,
      bark: recEval.bark,
      reason: recEval.reason,
      suppressed: recEval.urgency === "none" && recEval.reason === "urgency=none",
      notifyExtra: recEval.urgency === "none" && recEval.reason === "urgency=none" ? { notify_suppressed: true } : {},
    };
  }

  if (mode === "rule" && schedule?.task_template?.notify_rule) {
    try {
      const notifyEval = evaluateNotifyRule(schedule.task_template.notify_rule, sinkTasks);
      if (notifyEval?.passed === true) {
        const bodyText = notifyEval.message || sanitizeAlertDetail(finalSummary, 240);
        return {
          mode: "rule",
          matched: true,
          source: "rule",
          urgency: null,
          capped_urgency: false,
          title: notifyEval.title || "",
          body: bodyText,
          bark: notifyEval.bark || null,
          reason: notifyEval.reason || "matched",
          ...(notifyEval.legacy_array_truncated ? { legacy_array_truncated: true } : {}),
          suppressed: false,
          notifyExtra: {
            notify_matched: true,
            notify_message: bodyText,
            ...(notifyEval.title ? { notify_title: notifyEval.title } : {}),
            ...(notifyEval.bark ? { notify_bark: notifyEval.bark } : {}),
            ...(notifyEval.legacy_array_truncated ? { legacy_array_truncated: true } : {}),
            notify_rule_result: notifyEval,
          },
        };
      }
      return {
        mode: "rule",
        matched: false,
        source: "rule",
        urgency: null,
        capped_urgency: false,
        title: "",
        body: "",
        bark: null,
        reason: notifyEval?.reason || "not_matched",
        ...(notifyEval?.legacy_array_truncated ? { legacy_array_truncated: true } : {}),
        suppressed: false,
        notifyExtra: notifyEval?.legacy_array_truncated ? { legacy_array_truncated: true } : {},
      };
    } catch (err) {
      const msg = `[notify_rule] 终态通知规则求值异常: ${err?.message || err}`;
      if (typeof logger?.warn === "function") logger.warn(msg);
      else console.warn(msg);
      return {
        mode: "rule",
        matched: false,
        source: "rule",
        urgency: null,
        capped_urgency: false,
        title: "",
        body: "",
        bark: null,
        reason: msg,
        suppressed: false,
        notifyExtra: {},
      };
    }
  }

  return {
    mode: "errors_only",
    matched: false,
    source: "errors_only",
    urgency: null,
    capped_urgency: false,
    title: "",
    body: "",
    bark: null,
    reason: "errors_only",
    suppressed: false,
    notifyExtra: {},
  };
}
