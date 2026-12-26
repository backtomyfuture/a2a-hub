import { makeHttpError } from "./errors.mjs";
export const VALID_GATE_SOURCES = new Set(["data", "text"]);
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
export const VALID_GATE_MODES = new Set(["any", "all"]);
const VALID_GATE_ON_FALSE = new Set(["stop", "pause"]);
const GATE_RULE_ALLOWED_KEYS = new Set(["source", "field", "op", "value", "mode", "on_false"]);
const FORBIDDEN_GATE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_GATE_PATH_DEPTH = 8;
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

export function isGateScalarValue(v) {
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

export function evalGatePredicate(actual, op, expected) {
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
