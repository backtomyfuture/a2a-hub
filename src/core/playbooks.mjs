// 内置协作场景模板目录（Playbooks）与步骤规范化工具。
// 借鉴 LoopForge 的角色分离、交叉验收与人工拍板/打回机制，同时去掉复杂流程画布与沙箱负担，
// 面向非技术个人用户提供开箱即用的「横向并行汇总 + 纵向多步接力」模板。

import { clampTimeoutSec, controlKeysIn, sanitizeSlug } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { STEP_KEY_CATEGORY_MAP, VALID_TASK_CATEGORIES } from "./telemetry.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateWorkspaceName } from "./workspace.mjs";

const VALID_GATE_SOURCES = new Set(["data", "text"]);
const VALID_GATE_OPS = new Set([
  "gt",
  "gte",
  "lt",
  "lte",
  "eq",
  "ne",
  "truthy",
  "falsy",
  "non_empty",
  "contains",
  "not_contains",
]);
const NUMERIC_GATE_OPS = new Set(["gt", "gte", "lt", "lte"]);
const SCALAR_VALUE_OPS = new Set(["eq", "ne", "contains", "not_contains"]);
const VALID_GATE_MODES = new Set(["any", "all"]);
const VALID_GATE_ON_FALSE = new Set(["stop", "pause"]);
const GATE_RULE_ALLOWED_KEYS = new Set(["source", "field", "op", "value", "mode", "on_false"]);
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
const BARK_LEVELS = new Set(["active", "timeSensitive", "passive", "critical"]);
const BARK_SOUND_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const BARK_CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
export const MAX_NOTIFY_BARK_GROUP_LEN = 48;
export const MAX_NOTIFY_RULES = 6;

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
const FORBIDDEN_GATE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_GATE_PATH_DEPTH = 8;
export const MAX_NOTIFY_TITLE_LEN = 120;
const MAX_NOTIFY_MESSAGE_LEN = 400;

export function validateSafeFieldPath(rawField, { ruleName = "gate_rule", fieldName = "field", errorCode = "invalid_gate_rule" } = {}) {
  if (rawField === undefined || rawField === null) return "";
  if (typeof rawField !== "string") {
    throw makeHttpError(`${ruleName}.${fieldName} 必须是字符串路径`, 400, errorCode);
  }
  const field = rawField.trim();
  if (!field) return "";
  const segs = field.split(".");
  if (segs.length > MAX_GATE_PATH_DEPTH) {
    throw makeHttpError(`${ruleName}.${fieldName} 路径层级不能超过 ${MAX_GATE_PATH_DEPTH} 层`, 400, errorCode);
  }
  for (const seg of segs) {
    if (!seg) {
      throw makeHttpError(`${ruleName}.${fieldName} 包含空路径段: "${field}"`, 400, errorCode);
    }
    if (FORBIDDEN_GATE_PATH_SEGMENTS.has(seg) || FORBIDDEN_GATE_PATH_SEGMENTS.has(seg.toLowerCase())) {
      throw makeHttpError(`${ruleName}.${fieldName} 禁止访问原型链属性: "${seg}"`, 400, errorCode);
    }
    if (!/^[A-Za-z0-9_-]+$/.test(seg)) {
      throw makeHttpError(`${ruleName}.${fieldName} 路径段包含非法字符: "${seg}"`, 400, errorCode);
    }
  }
  return field;
}

function isGateScalarValue(v) {
  if (v === null) return true;
  if (typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  return false;
}

// 声明式安全门控规则校验与规范化（零 eval、严格阻断原型链键与深层路径）。
export function normalizeGateRule(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw makeHttpError("gate_rule 必须是对象", 400, "invalid_gate_rule");
  }
  for (const k of Object.keys(raw)) {
    if (!GATE_RULE_ALLOWED_KEYS.has(k)) {
      throw makeHttpError(`gate_rule 包含不支持的字段: ${k}`, 400, "invalid_gate_rule");
    }
  }
  const source = raw.source !== undefined ? String(raw.source || "").trim().toLowerCase() : "data";
  if (!VALID_GATE_SOURCES.has(source)) {
    throw makeHttpError(`无效的 gate_rule.source "${raw.source}"（仅支持 data / text）`, 400, "invalid_gate_rule");
  }

  const field = validateSafeFieldPath(raw.field, {
    ruleName: "gate_rule",
    fieldName: "field",
    errorCode: "invalid_gate_rule",
  });

  const op = typeof raw.op === "string" ? raw.op.trim().toLowerCase() : "";
  if (!VALID_GATE_OPS.has(op)) {
    throw makeHttpError(`无效的 gate_rule.op "${raw.op}"`, 400, "invalid_gate_rule");
  }

  let hasValue = false;
  let value;
  if (NUMERIC_GATE_OPS.has(op)) {
    if (typeof raw.value !== "number" || !Number.isFinite(raw.value)) {
      throw makeHttpError(`gate_rule.op="${op}" 要求 value 为有限数字`, 400, "invalid_gate_rule");
    }
    hasValue = true;
    value = raw.value;
  } else if (SCALAR_VALUE_OPS.has(op)) {
    if (raw.value === undefined || !isGateScalarValue(raw.value)) {
      throw makeHttpError(`gate_rule.op="${op}" 要求 value 为标量值`, 400, "invalid_gate_rule");
    }
    hasValue = true;
    value = raw.value;
  } else if (raw.value !== undefined) {
    if (!isGateScalarValue(raw.value)) {
      throw makeHttpError("gate_rule.value 仅支持标量值", 400, "invalid_gate_rule");
    }
    hasValue = true;
    value = raw.value;
  }

  const mode = raw.mode !== undefined ? String(raw.mode || "").trim().toLowerCase() : "any";
  if (!VALID_GATE_MODES.has(mode)) {
    throw makeHttpError(`无效的 gate_rule.mode "${raw.mode}"（仅支持 any / all）`, 400, "invalid_gate_rule");
  }

  const onFalse = raw.on_false !== undefined ? String(raw.on_false || "").trim().toLowerCase() : "stop";
  if (!VALID_GATE_ON_FALSE.has(onFalse)) {
    throw makeHttpError(`无效的 gate_rule.on_false "${raw.on_false}"（仅支持 stop / pause）`, 400, "invalid_gate_rule");
  }

  return {
    source,
    field,
    op,
    ...(hasValue ? { value } : {}),
    mode,
    on_false: onFalse,
  };
}

export function resolveGateFieldValue(rootVal, field) {
  if (!field) return rootVal;
  const segs = field.split(".");
  let cur = rootVal;
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined;
    if (FORBIDDEN_GATE_PATH_SEGMENTS.has(seg) || FORBIDDEN_GATE_PATH_SEGMENTS.has(seg.toLowerCase())) {
      return undefined;
    }
    if (Array.isArray(cur)) {
      if (seg === "length") {
        cur = cur.length;
        continue;
      }
      if (/^(?:0|[1-9]\d*)$/.test(seg)) {
        cur = cur[Number(seg)];
        continue;
      }
      return undefined;
    }
    if (typeof cur === "string") {
      if (seg === "length") {
        cur = cur.length;
        continue;
      }
      return undefined;
    }
    if (typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
      continue;
    }
    return undefined;
  }
  return cur;
}

function evalGatePredicate(actual, op, expected) {
  switch (op) {
    case "gt":
      return typeof actual === "number" && Number.isFinite(actual) && actual > expected;
    case "gte":
      return typeof actual === "number" && Number.isFinite(actual) && actual >= expected;
    case "lt":
      return typeof actual === "number" && Number.isFinite(actual) && actual < expected;
    case "lte":
      return typeof actual === "number" && Number.isFinite(actual) && actual <= expected;
    case "eq":
      return actual === expected;
    case "ne":
      // 字段缺失（undefined）时 fail-closed，避免未上报字段意外满足负向条件而误放行
      if (actual === undefined) return false;
      return actual !== expected;
    case "truthy":
      return Boolean(actual);
    case "falsy":
      if (actual === undefined) return false;
      return !actual;
    case "non_empty":
      if (actual === null || actual === undefined) return false;
      if (typeof actual === "string") return actual.trim().length > 0;
      if (Array.isArray(actual)) return actual.length > 0;
      if (typeof actual === "object") return Object.keys(actual).length > 0;
      return Boolean(actual);
    case "contains":
      if (typeof actual === "string") return actual.includes(String(expected));
      if (Array.isArray(actual)) return actual.includes(expected);
      return false;
    case "not_contains":
      // 字段缺失或为 null 时 fail-closed，仅对真实字符串/数组判定不包含
      if (actual === null || actual === undefined) return false;
      if (typeof actual === "string") return !actual.includes(String(expected));
      if (Array.isArray(actual)) return !actual.includes(expected);
      return false;
    default:
      return false;
  }
}

export function evaluateGateRule(rawRule, tasks = []) {
  const rule = normalizeGateRule(rawRule);
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  const evaluations = taskList.map((t) => {
    const rootVal = rule.source === "text" ? (t?.receipt?.text ?? "") : (t?.receipt?.data ?? undefined);
    const actual = resolveGateFieldValue(rootVal, rule.field);
    const matched = evalGatePredicate(actual, rule.op, rule.value);
    return { task_id: t?.id || "", actual, matched };
  });

  const passed =
    evaluations.length > 0 &&
    (rule.mode === "all" ? evaluations.every((e) => e.matched) : evaluations.some((e) => e.matched));
  const matchedCount = evaluations.filter((e) => e.matched).length;
  const targetExpr = rule.field ? `${rule.source}.${rule.field}` : rule.source;
  const expectedExpr = rule.value !== undefined ? ` ${JSON.stringify(rule.value)}` : "";
  const actualSample = evaluations
    .slice(0, 3)
    .map((e) => (e.actual === undefined ? "undefined" : JSON.stringify(e.actual)?.slice(0, 40) ?? "undefined"))
    .join(",");
  const reason = `${targetExpr} ${rule.op}${expectedExpr} (${rule.mode}, ${matchedCount}/${evaluations.length}, actual=${actualSample || "none"})`;

  return {
    passed,
    mode: rule.mode,
    on_false: rule.on_false,
    source: rule.source,
    field: rule.field,
    op: rule.op,
    ...(rule.value !== undefined ? { value: rule.value } : {}),
    matched_count: matchedCount,
    total_count: evaluations.length,
    reason,
  };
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
    if (raw.length === 0 || raw.length > MAX_NOTIFY_RULES) {
      throw makeHttpError(`notify_rule 数组长度必须是 1..${MAX_NOTIFY_RULES}`, 400, "invalid_notify_rule");
    }
    return raw.map((item, idx) => {
      try {
        return normalizeSingleNotifyRule(item);
      } catch (err) {
        const msg = String(err?.message || "配置无效");
        throw makeHttpError(`notify_rule[${idx}]: ${msg}`, err?.statusCode || 400, "invalid_notify_rule");
      }
    });
  }
  if (!raw || typeof raw !== "object") {
    throw makeHttpError("notify_rule 必须是对象或规则数组", 400, "invalid_notify_rule");
  }
  return normalizeSingleNotifyRule(raw);
}

// 只读容错辅助：从单对象或规则数组中提取首个合法非空 bark.group（供 paused_error 分组继承，绝不抛异常）。
export function extractNotifyBarkGroup(rawRule) {
  try {
    if (!rawRule) return "";
    const list = Array.isArray(rawRule) ? rawRule : [rawRule];
    for (const item of list) {
      const g = item?.bark?.group;
      if (typeof g !== "string" || BARK_CONTROL_CHARS_RE.test(g)) continue;
      const trimmed = g.trim();
      if (trimmed && trimmed.length <= MAX_NOTIFY_BARK_GROUP_LEN) {
        return trimmed;
      }
    }
    return "";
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
  const normalized = normalizeNotifyRule(rawRule);
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  if (!Array.isArray(normalized)) {
    const single = evaluateSingleNotifyRule(normalized, taskList);
    return {
      ...single,
      matched_rule_index: single.passed ? 0 : null,
    };
  }

  const reasons = [];
  for (let i = 0; i < normalized.length; i++) {
    const res = evaluateSingleNotifyRule(normalized[i], taskList);
    if (res.passed) {
      return {
        ...res,
        matched_rule_index: i,
      };
    }
    reasons.push(`[${i}] ${res.reason}`);
  }
  return {
    passed: false,
    matched_rule_index: null,
    mode: normalized[0]?.mode || "any",
    matched_count: 0,
    total: taskList.length,
    reason: reasons.join(" | "),
  };
}

export const BUILTIN_PLAYBOOKS = [
  {
    id: "research-synth",
    name: "深度调研与汇总",
    icon: "🔍",
    category: "research",
    description: "先让多位擅长检索或分析的 Agent 同时查资料，全部完成后自动交给总管 Agent 核对并汇成一份结论。",
    builtin: true,
    steps: [
      {
        key: "gather",
        name: "多方并行调研",
        mode: "parallel",
        instruction: "请围绕总目标独立开展调研与资料搜集，列出关键事实、数据依据、主要观点与结论摘要。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "synthesize",
        name: "综合汇总报告",
        mode: "single",
        instruction: "请汇总上一步每位助手的调研结果，进行交叉核对、去重补漏与对比分析，输出一份结构清晰的最终报告。",
        default_agents: [],
        prefer_leader: true,
        confirm_after: false,
        optional: false,
      },
    ],
  },
  {
    id: "feature-dev",
    name: "软件功能开发",
    icon: "🛠️",
    category: "dev",
    description: "先出方案等你拍板，再按需设计界面、动手写代码，最后由另一位 Agent 独立测试验收（不满意可打回修改）。",
    builtin: true,
    steps: [
      {
        key: "plan",
        name: "需求调研与技术方案",
        mode: "single",
        instruction: "请先了解需求目标与相关代码结构，输出清晰的实施方案、改动范围与风险说明，等待确认后再开始编码。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: true,
        optional: false,
      },
      {
        key: "ui",
        name: "界面与交互设计",
        mode: "single",
        instruction: "请根据已确认的方案梳理页面布局、交互细节与界面文案（纯后台或脚本任务可跳过此步）。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: true,
      },
      {
        key: "code",
        name: "编码实现",
        mode: "single",
        instruction: "请严格按照前面确认的方案完成代码修改与自测，并清楚汇报改动的文件、运行验证情况与注意事项。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "verify",
        name: "独立测试与验收",
        mode: "single",
        instruction: "请站在独立测试与审查的角度检查前面已完成的实现：核对需求是否全部覆盖、运行验证或排查潜在缺陷，并给出明确验收结论。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: true,
        optional: false,
      },
    ],
  },
  {
    id: "multi-review",
    name: "多视角方案评审",
    icon: "⚖️",
    category: "decision",
    description: "让多位不同背景的 Agent 同时出主意或挑刺，最后由总管 Agent 对比优缺点并给出拍板建议。",
    builtin: true,
    steps: [
      {
        key: "perspectives",
        name: "多方独立评审",
        mode: "parallel",
        instruction: "请从你最擅长的视角独立评估本次主题，提出亮点、潜在风险、遗漏点以及你的推荐思路。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "compare",
        name: "优缺点对比与拍板建议",
        mode: "single",
        instruction: "请综合上一步所有评审意见，对比各方思路的优缺点与分歧点，给出明确可执行的最终推荐方案。",
        default_agents: [],
        prefer_leader: true,
        confirm_after: false,
        optional: false,
      },
    ],
  },
  {
    id: "content-pipeline",
    name: "内容创作与润色",
    icon: "✍️",
    category: "writing",
    description: "先由一位 Agent 整理素材写出初稿，再交给另一位 Agent 做事实核查、结构梳理与文风润色。",
    builtin: true,
    steps: [
      {
        key: "draft",
        name: "素材整理与初稿撰写",
        mode: "single",
        instruction: "请先梳理核心要点与结构提纲，并写出完整流畅的初稿内容。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "polish",
        name: "事实核查与润色终稿",
        mode: "single",
        instruction: "请对上一步初稿做事实核对、逻辑与可读性优化及语言润色，直接输出可交付的最终版本。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
    ],
  },
];

function cloneBuiltinStep(s) {
  return {
    key: String(s.key),
    name: String(s.name),
    mode: s.mode === "parallel" ? "parallel" : "single",
    instruction: String(s.instruction || ""),
    default_agents: Array.isArray(s.default_agents) ? [...s.default_agents] : [],
    prefer_leader: Boolean(s.prefer_leader),
    confirm_after: Boolean(s.confirm_after),
    optional: Boolean(s.optional),
    gate: Boolean(s.gate),
    ...(s.gate_rule ? { gate_rule: normalizeGateRule(s.gate_rule) } : {}),
    ...(s.model ? { model: String(s.model) } : {}),
    ...(s.thinking_level ? { thinking_level: normalizeThinkingLevel(s.thinking_level) } : {}),
    ...(s.timeout_sec !== undefined ? { timeout_sec: s.timeout_sec } : {}),
    ...(s.max_retries !== undefined ? { max_retries: s.max_retries } : {}),
  };
}

function normalizeStepBranches(rawBranches, stepIdx) {
  if (!Array.isArray(rawBranches) || !rawBranches.length) {
    throw makeHttpError(`第 ${stepIdx + 1} 步的 branches 必须是非空数组`, 400, "invalid_step");
  }
  const seenBranchKeys = new Set();
  return rawBranches.map((b, bIdx) => {
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支配置无效`, 400, "invalid_step");
    }
    // 顶层允许声明分支级 timeout_sec，同时对其余顶层键及 params 内层递归严查 EXEC_CONTROL_KEYS
    const { timeout_sec: _allowedBranchTimeout, ...branchCheckTarget } = b;
    const forbidden = controlKeysIn(branchCheckTarget);
    if (forbidden.length) {
      throw makeHttpError(
        `第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支严禁包含执行控制字段: ${forbidden.join(", ")}`,
        400,
        "exec_control_key_forbidden"
      );
    }
    const agent = typeof b.agent === "string" ? b.agent.trim() : "";
    if (!agent) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支缺少有效 agent`, 400, "missing_step_agents");
    }
    const bName = String(b.name || "").trim();
    let bKey = sanitizeSlug(b.key || bName || agent, `branch-${bIdx + 1}`);
    if (seenBranchKeys.has(bKey)) bKey = `${bKey}-${bIdx + 1}`;
    seenBranchKeys.add(bKey);

    if (!isValidModelInput(b.model)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步分支 ${bKey} 模型参数无效`, 400, "invalid_model");
    }
    const bModel = String(b.model || "").trim();
    const rawThinking = b.thinking_level !== undefined ? b.thinking_level : b.thinkingLevel;
    const bThinking = normalizeThinkingLevel(rawThinking, { strict: true });
    const bWorkspace = validateWorkspaceName(b.workspace ?? "");
    const bInstr = String(b.instruction !== undefined ? b.instruction : (b.prompt !== undefined ? b.prompt : "")).trim();
    const bParams = b.params && typeof b.params === "object" && !Array.isArray(b.params) ? b.params : null;
    const hasTimeout = b.timeout_sec !== undefined && b.timeout_sec !== null && b.timeout_sec !== "";
    const bTimeoutSec =
      hasTimeout && Number.isFinite(Number(b.timeout_sec)) && Number(b.timeout_sec) > 0
        ? clampTimeoutSec(b.timeout_sec)
        : undefined;
    const hasRetries = b.max_retries !== undefined && b.max_retries !== null && b.max_retries !== "";
    const bMaxRetries =
      hasRetries && Number.isFinite(Number(b.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(b.max_retries)), 0), 5)
        : undefined;

    return {
      key: bKey,
      ...(bName ? { name: bName } : {}),
      agent,
      ...(bInstr ? { instruction: bInstr } : {}),
      ...(bModel ? { model: bModel } : {}),
      ...(bThinking ? { thinking_level: bThinking } : {}),
      ...(bWorkspace ? { workspace: bWorkspace } : {}),
      ...(bTimeoutSec !== undefined ? { timeout_sec: bTimeoutSec } : {}),
      ...(bMaxRetries !== undefined ? { max_retries: bMaxRetries } : {}),
      ...(bParams && Object.keys(bParams).length ? { params: bParams } : {}),
    };
  });
}

export function normalizePlaybookSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    const err = new Error("协作步骤不能为空，请至少保留 1 个步骤");
    err.statusCode = 400;
    err.code = "missing_steps";
    throw err;
  }
  const seenKeys = new Set();
  return rawSteps.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      const err = new Error(`第 ${idx + 1} 步配置无效`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }
    const name = String(raw.name || "").trim();
    if (!name) {
      const err = new Error(`第 ${idx + 1} 步缺少步骤名称`);
      err.statusCode = 400;
      err.code = "missing_step_name";
      throw err;
    }
    let key = sanitizeSlug(raw.key || name, `step-${idx + 1}`);
    if (seenKeys.has(key)) key = `${key}-${idx + 1}`;
    seenKeys.add(key);

    let dependsOn;
    if (raw.depends_on !== undefined) {
      if (!Array.isArray(raw.depends_on)) {
        throw makeHttpError(`第 ${idx + 1} 步的 depends_on 必须是步骤 key 字符串数组`, 400, "invalid_workflow_dag");
      }
      const dedupDeps = [];
      const seenDeps = new Set();
      for (const item of raw.depends_on) {
        if (typeof item !== "string" || !item.trim()) {
          throw makeHttpError(`第 ${idx + 1} 步的 depends_on 包含无效步骤 key`, 400, "invalid_workflow_dag");
        }
        const depKey = item.trim();
        if (depKey === key || (raw.key && depKey === String(raw.key).trim())) {
          throw makeHttpError(`第 ${idx + 1} 步「${name}」不能依赖自身 (${depKey})`, 400, "invalid_workflow_dag");
        }
        if (!seenDeps.has(depKey)) {
          seenDeps.add(depKey);
          dedupDeps.push(depKey);
        }
      }
      dependsOn = dedupDeps;
    }

    const normalizedBranches = raw.branches !== undefined ? normalizeStepBranches(raw.branches, idx) : undefined;

    const rawAgents = Array.isArray(raw.agents)
      ? raw.agents
      : Array.isArray(raw.default_agents)
        ? raw.default_agents
        : raw.to
          ? (Array.isArray(raw.to) ? raw.to : [raw.to])
          : [];
    const defaultAgents = normalizedBranches
      ? [...new Set(normalizedBranches.map((br) => br.agent))]
      : [...new Set(rawAgents.map((a) => String(a || "").trim()).filter(Boolean))];
    const mode =
      raw.mode === "parallel" || defaultAgents.length > 1 || (normalizedBranches && normalizedBranches.length > 1)
        ? "parallel"
        : "single";

    let rawParams = raw.params && typeof raw.params === "object" && !Array.isArray(raw.params) ? { ...raw.params } : null;
    if (raw.inputs !== undefined && raw.inputs !== null) {
      if (typeof raw.inputs !== "object" || Array.isArray(raw.inputs)) {
        throw makeHttpError(`第 ${idx + 1} 步 inputs 必须是 JSON 对象`, 400, "invalid_script_input");
      }
      const forbiddenInputs = controlKeysIn(raw.inputs);
      if (forbiddenInputs.length) {
        throw makeHttpError(
          `第 ${idx + 1} 步 inputs 严禁包含执行控制字段: ${forbiddenInputs.join(", ")}`,
          400,
          "exec_control_key_forbidden"
        );
      }
      if (!rawParams) rawParams = {};
      if (rawParams.inputs === undefined) rawParams.inputs = raw.inputs;
    }
    if (rawParams) {
      const { receipt_schema: _ignoredReceiptSchema, ...paramsForControl } = rawParams;
      const forbidden = controlKeysIn(paramsForControl);
      if (forbidden.length) {
        const err = new Error(`第 ${idx + 1} 步参数严禁包含执行控制字段: ${forbidden.join(", ")}`);
        err.statusCode = 400;
        err.code = "exec_control_key_forbidden";
        throw err;
      }
    }
    if (!isValidModelInput(raw.model)) {
      const err = new Error(`第 ${idx + 1} 步模型参数无效`);
      err.statusCode = 400;
      err.code = "invalid_model";
      throw err;
    }
    const model = String(raw.model || "").trim();
    const rawThinking = raw.thinking_level !== undefined ? raw.thinking_level : raw.thinkingLevel;
    const thinkingLevel = normalizeThinkingLevel(rawThinking, { strict: true });
    const workspace = validateWorkspaceName(raw.workspace ?? "");
    const hasTimeout = raw.timeout_sec !== undefined && raw.timeout_sec !== null && raw.timeout_sec !== "";
    const hasRetries = raw.max_retries !== undefined && raw.max_retries !== null && raw.max_retries !== "";
    const stepTimeoutSec =
      hasTimeout && Number.isFinite(Number(raw.timeout_sec)) && Number(raw.timeout_sec) > 0
        ? clampTimeoutSec(raw.timeout_sec)
        : undefined;
    const stepMaxRetries =
      hasRetries && Number.isFinite(Number(raw.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(raw.max_retries)), 0), 5)
        : undefined;

    if (raw.gate !== undefined && typeof raw.gate !== "boolean") {
      const err = new Error(`第 ${idx + 1} 步的 gate 必须是布尔值`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }
    const gateRule = raw.gate_rule !== undefined && raw.gate_rule !== null ? normalizeGateRule(raw.gate_rule) : undefined;

    return {
      key,
      name,
      mode,
      instruction: String(raw.instruction || "").trim(),
      default_agents: defaultAgents,
      prefer_leader: Boolean(raw.prefer_leader),
      confirm_after: Boolean(raw.confirm_after),
      optional: Boolean(raw.optional),
      gate: raw.gate === true,
      ...(gateRule ? { gate_rule: gateRule } : {}),
      ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
      ...(normalizedBranches ? { branches: normalizedBranches } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
      ...(workspace ? { workspace } : {}),
      ...(stepTimeoutSec !== undefined ? { timeout_sec: stepTimeoutSec } : {}),
      ...(stepMaxRetries !== undefined ? { max_retries: stepMaxRetries } : {}),
      ...(rawParams && Object.keys(rawParams).length ? { params: rawParams } : {}),
    };
  });
}

// 启动时幂等补齐缺失的内置模板，绝不覆盖用户保存过的默认 Agent 或步骤定制。
export function ensureBuiltinPlaybooks(store) {
  const existing = new Set(store.listPlaybooks().map((p) => p.id));
  for (const tpl of BUILTIN_PLAYBOOKS) {
    if (!existing.has(tpl.id)) {
      store.upsertPlaybook(
        {
          ...tpl,
          steps: tpl.steps.map(cloneBuiltinStep),
        },
        { silent: true }
      );
    }
  }
}

export function resetBuiltinPlaybook(store, id) {
  const builtin = BUILTIN_PLAYBOOKS.find((p) => p.id === String(id));
  if (!builtin) return null;
  return store.upsertPlaybook({
    ...builtin,
    steps: builtin.steps.map(cloneBuiltinStep),
  });
}

const VALID_TASK_CAT_SET = new Set(VALID_TASK_CATEGORIES);
const PLAYBOOK_TEL_CAT_MAP = {
  dev: "coding",
  coding: "coding",
  research: "research",
  decision: "review",
  review: "review",
  writing: "general",
  general: "general",
};

function resolveStepTelemetryCategory(step, playbookCategory = "") {
  const explicit = String(step?.category ?? step?.task_category ?? "").trim().toLowerCase();
  if (explicit && VALID_TASK_CAT_SET.has(explicit)) return explicit;
  const key = String(step?.key || "").trim().toLowerCase();
  if (key && STEP_KEY_CATEGORY_MAP[key]) return STEP_KEY_CATEGORY_MAP[key];
  const pbCat = String(playbookCategory || "").trim().toLowerCase();
  if (pbCat && PLAYBOOK_TEL_CAT_MAP[pbCat]) return PLAYBOOK_TEL_CAT_MAP[pbCat];
  return "general";
}

export function scoreAgentForStep(agent, step, usedVerifyAvoid = new Set(), { playbookCategory = "" } = {}) {
  let score = 0;
  if (agent.online) score += 100;
  if (step.prefer_leader && agent.role === "leader") score += 60;
  if (!step.prefer_leader && agent.role !== "leader") score += 15;

  // 软件开发模板的独立验收步优先避开编码同一 Agent，鼓励交叉检查
  if (step.key === "verify" && usedVerifyAvoid.has(agent.id)) {
    score -= 40;
  }

  // 存在本地命令异常、阻断约束或近期连续失败退化时主动降权，避免默认把故障节点推给用户
  const hasCommandError = Boolean(String(agent?.command_error || agent?.metadata?.command_error || "").trim());
  const hasBlockingConstraint =
    Array.isArray(agent?.constraints) && agent.constraints.some((c) => c && c.severity === "blocking");
  if (hasCommandError || hasBlockingConstraint) {
    score -= 200;
  }

  // 优先按步骤所属类别查询实证遥测（至少 3 条样本才生效，低样本严格保持原全局降权行为）
  const stepCat = resolveStepTelemetryCategory(step, playbookCategory);
  const catTel = agent?.telemetry?.by_category?.[stepCat];
  if (catTel && Number(catTel.sample_count || 0) >= 3) {
    if (catTel.health_status === "degraded") {
      score -= 80;
    }
    if (Number.isFinite(catTel.success_rate)) {
      score += Math.round((catTel.success_rate - 0.8) * 30);
    }
  } else if (agent?.telemetry?.health_status === "degraded") {
    score -= 80;
  }

  // 轻度避让当前排队拥堵节点
  const queueDepth = Number(agent?.queue_depth || 0);
  if (Number.isFinite(queueDepth) && queueDepth > 0) {
    score -= Math.min(20, Math.trunc(queueDepth) * 5);
  }
  return score;
}

// 将 created_at 规整为可比较的有限数值；缺失或非法输入（null/undefined/boolean/空白串/非有限数等）统一映射为 Infinity，
// 确保严格全序传递性：有效时间戳排在缺失者之前，双方同分或均缺失时降级到三级键 id ASCII 升序，结果与输入顺序无关。
function parseSortableCreatedAt(agent) {
  const raw = agent?.created_at;
  if (raw === null || raw === undefined || typeof raw === "boolean") return Infinity;
  if (typeof raw === "string") {
    if (!raw.trim()) return Infinity;
    const num = Number(raw);
    return Number.isFinite(num) ? num : Infinity;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : Infinity;
  }
  return Infinity;
}

// 为模板每一步返回推荐的可用 Agent 列表（优先使用用户保存的 default_agents，否则按在线状态、角色分工与验收错开推荐）。
export function suggestAgentsForPlaybook(playbook, allAgents = []) {
  const enabledAgents = (Array.isArray(allAgents) ? allAgents : []).filter((a) => a && a.enabled);
  const enabledMap = new Map(enabledAgents.map((a) => [a.id, a]));
  const result = {};
  const steps = Array.isArray(playbook?.steps) ? playbook.steps : [];
  const codeAgents = new Set();

  for (const step of steps) {
    const saved = (Array.isArray(step.default_agents) ? step.default_agents : []).filter((id) => enabledMap.has(id));
    if (saved.length) {
      result[step.key] = saved;
      if (step.key === "code") {
        for (const id of saved) codeAgents.add(id);
      }
      continue;
    }

    if (!enabledAgents.length) {
      result[step.key] = [];
      continue;
    }

    const ranked = [...enabledAgents].sort((a, b) => {
      const scoreDiff =
        scoreAgentForStep(b, step, codeAgents, { playbookCategory: playbook?.category || "" }) -
        scoreAgentForStep(a, step, codeAgents, { playbookCategory: playbook?.category || "" });
      if (scoreDiff !== 0) return scoreDiff;
      const ca = parseSortableCreatedAt(a);
      const cb = parseSortableCreatedAt(b);
      // 有效 created_at 为有限数，缺失/非法统一为 Infinity；用 < 比较避免 Infinity 相减产生 NaN，并确保混合缺失场景满足严格全序。
      if (ca !== cb) return ca < cb ? -1 : 1;
      const aid = String(a.id || "");
      const bid = String(b.id || "");
      return aid < bid ? -1 : aid > bid ? 1 : 0;
    });

    if (step.mode === "parallel") {
      const nonLeaders = ranked.filter((a) => a.role !== "leader");
      const pool = nonLeaders.length >= 2 ? nonLeaders : ranked;
      const picked = pool.slice(0, Math.min(2, pool.length)).map((a) => a.id);
      result[step.key] = picked;
    } else {
      const picked = ranked[0] ? [ranked[0].id] : [];
      result[step.key] = picked;
      if (step.key === "code" && picked[0]) codeAgents.add(picked[0]);
    }
  }
  return result;
}
