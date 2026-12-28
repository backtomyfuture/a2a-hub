// 回执结构契约 (receipt_schema) 校验与增量交接对象 (transfer) 归一化工具（零外部依赖）。

import { makeHttpError } from "./errors.mjs";
import { validateJsonSchema } from "./mcp/json-schema.mjs";

export const MAX_RECEIPT_SCHEMA_BYTES = 16 * 1024;
export const MAX_RECEIPT_SCHEMA_DEPTH = 8;
export const CODEX_VERIFIED_MIN_VERSION = "0.180.0";
export const CLAUDE_VERIFIED_MIN_VERSION = "2.1.358";

const STRICT_COMMON_KEYWORDS = new Set(["type", "title", "description"]);
const STRICT_KEYWORDS_BY_KIND = {
  object: new Set([...STRICT_COMMON_KEYWORDS, "properties", "required", "additionalProperties"]),
  array: new Set([...STRICT_COMMON_KEYWORDS, "items"]),
  scalar: new Set([...STRICT_COMMON_KEYWORDS, "enum"]),
};
const CODEX_VERIFIED_SCHEMA_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "title",
  "description",
]);
const CODEX_SCALAR_TYPES = new Set(["string", "number", "integer", "boolean", "null"]);

function parseSemverParts(raw) {
  const m = /\b(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[\s)])/.exec(String(raw || ""));
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    prerelease: m[4] || "",
  };
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const xa = pa[i];
    const xb = pb[i];
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa);
    const nb = /^\d+$/.test(xb);
    if (na && nb) return Number(xa) < Number(xb) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}

export function parseCliSemver(raw) {
  const parts = parseSemverParts(raw);
  return parts ? parts.core : null;
}

export function compareSemver(a, b) {
  const pa = Array.isArray(a) ? { core: a, prerelease: "" } : parseSemverParts(a);
  const pb = Array.isArray(b) ? { core: b, prerelease: "" } : parseSemverParts(b);
  if (!pa || !pb) return NaN;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

const CODEX_BRANDED_VER_RE = /(?:^|\r?\n)\s*codex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*(?:$|\r?\n)/i;
const CLAUDE_BRANDED_VER_RE = /(?:^|\r?\n)\s*(?:(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*\(Claude Code\)|claude(?:-code)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?))\s*(?:$|\r?\n)/i;
const BARE_SEMVER_ONLY_RE = /^\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*$/;

export function checkVerifiedCliVersion(cliKey, rawVersion, minVersion) {
  const text = String(rawVersion || "").trim();
  if (!text) return { ok: false, reason: "cli_version_unknown" };
  const brandedRe = cliKey === "codex" ? CODEX_BRANDED_VER_RE : CLAUDE_BRANDED_VER_RE;
  const brandedMatch = brandedRe.exec(text);
  if (brandedMatch) {
    const verToken = brandedMatch[1] || brandedMatch[2] || "";
    const parsed = parseSemverParts(verToken);
    if (!parsed) return { ok: false, reason: "cli_version_unknown" };
    // 预发布版本未经正式版实测，即使核心版本号 >= minVersion 也一律视为未验证并回退。
    if (parsed.prerelease || compareSemver(verToken, minVersion) < 0) {
      return {
        ok: false,
        reason: "cli_version_unverified",
        cliVersion: `${parsed.core.join(".")}${parsed.prerelease ? `-${parsed.prerelease}` : ""}`,
      };
    }
    return { ok: true, cliVersion: parsed.core.join(".") };
  }
  // 仅当输出为纯裸版本号且明确低于门槛或带预发布标记时返回 cli_version_unverified；绝不凭裸 >= 版本放行。
  const bareMatch = BARE_SEMVER_ONLY_RE.exec(text);
  if (bareMatch) {
    const parsed = parseSemverParts(bareMatch[1]);
    if (parsed && (parsed.prerelease || compareSemver(bareMatch[1], minVersion) < 0)) {
      return {
        ok: false,
        reason: "cli_version_unverified",
        cliVersion: `${parsed.core.join(".")}${parsed.prerelease ? `-${parsed.prerelease}` : ""}`,
      };
    }
  }
  return { ok: false, reason: "cli_version_unknown" };
}

export function isNativeSchemaDisabled(cliKey = "", env = process.env) {
  const raw = String(env?.AH_DISABLE_NATIVE_SCHEMA ?? "").trim().toLowerCase();
  if (!raw || raw === "0" || raw === "false" || raw === "off" || raw === "none") return false;
  if (raw === "1" || raw === "true" || raw === "on" || raw === "all" || raw === "*") return true;
  const target = String(cliKey || "").trim().toLowerCase();
  if (!target) return false;
  const disabledSet = new Set(
    raw
      .split(/[,\s;]+/)
      .map((item) => item.trim())
      .filter(Boolean)
  );
  return disabledSet.has(target) || disabledSet.has("all");
}

function matchesCodexScalarType(expectedType, value) {
  if (expectedType === "null") return value === null;
  if (expectedType === "boolean") return typeof value === "boolean";
  if (expectedType === "string") return typeof value === "string";
  if (expectedType === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expectedType === "number") return typeof value === "number" && Number.isFinite(value);
  return false;
}

function checkCodexStrictNode(node, depth = 0, path = "$") {
  if (depth > MAX_RECEIPT_SCHEMA_DEPTH) {
    return { compatible: false, reason: "schema_too_deep", path };
  }
  if (!isPlainObject(node)) {
    return { compatible: false, reason: "invalid_schema_node", path };
  }
  for (const key of Object.keys(node)) {
    if (!CODEX_VERIFIED_SCHEMA_KEYWORDS.has(key)) {
      return { compatible: false, reason: `unverified_keyword:${key}`, path };
    }
  }
  // 首版只下发单一明确 type，避免 union/nullable 等未实测分支导致 turn.failed。
  if (typeof node.type !== "string") {
    return { compatible: false, reason: "unsupported_or_missing_type", path };
  }
  if (depth === 0 && node.type !== "object") {
    return { compatible: false, reason: "root_must_be_object", path };
  }
  const typeKind = node.type === "object"
    ? "object"
    : node.type === "array"
      ? "array"
      : (CODEX_SCALAR_TYPES.has(node.type) ? "scalar" : "");
  if (!typeKind) {
    return { compatible: false, reason: "unsupported_or_missing_type", path };
  }
  const allowedForKind = STRICT_KEYWORDS_BY_KIND[typeKind];
  for (const key of Object.keys(node)) {
    if (!allowedForKind.has(key)) {
      return { compatible: false, reason: `keyword_type_mismatch:${key}`, path };
    }
  }
  if (node.type === "object") {
    if (node.additionalProperties !== false) {
      return { compatible: false, reason: "additional_properties_must_be_false", path };
    }
    if (!isPlainObject(node.properties)) {
      return { compatible: false, reason: "missing_properties", path };
    }
    const propKeys = Object.keys(node.properties);
    if (!Array.isArray(node.required) || node.required.some((r) => typeof r !== "string" || !r)) {
      return { compatible: false, reason: "required_must_cover_all_properties", path };
    }
    const reqSet = new Set(node.required);
    if (reqSet.size !== node.required.length) {
      return { compatible: false, reason: "duplicate_required_key", path };
    }
    for (const pk of propKeys) {
      if (!reqSet.has(pk)) {
        return { compatible: false, reason: "optional_property_unsupported", path: `${path}.${pk}` };
      }
    }
    for (const rk of reqSet) {
      if (!Object.prototype.hasOwnProperty.call(node.properties, rk)) {
        return { compatible: false, reason: "unknown_required_property", path: `${path}.${rk}` };
      }
    }
    for (const [pk, sub] of Object.entries(node.properties)) {
      const subRes = checkCodexStrictNode(sub, depth + 1, `${path}.${pk}`);
      if (!subRes.compatible) return subRes;
    }
    return { compatible: true, reason: "ok", path };
  }
  if (node.type === "array") {
    if (!isPlainObject(node.items)) {
      return { compatible: false, reason: "array_items_must_be_schema_object", path };
    }
    return checkCodexStrictNode(node.items, depth + 1, `${path}.items`);
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      return { compatible: false, reason: "invalid_enum", path };
    }
    if (node.enum.some((val) => !matchesCodexScalarType(node.type, val))) {
      return { compatible: false, reason: "enum_type_mismatch", path };
    }
  }
  return { compatible: true, reason: "ok", path };
}

// 判定 receipt_schema 是否落在目标 CLI 已验证可原生下发的兼容子集内；只读校验，绝不改写原对象。
export function checkNativeReceiptSchemaCompatibility(
  schema,
  { cliKey = "", cliVersion = "", platform = process.platform, env = process.env } = {}
) {
  const key = String(cliKey || "").trim().toLowerCase();
  if (isNativeSchemaDisabled(key, env)) {
    return { compatible: false, reason: "native_schema_disabled" };
  }
  if (!isPlainObject(schema) || Object.keys(schema).length === 0) {
    return { compatible: false, reason: "invalid_schema" };
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return { compatible: false, reason: "unserializable_schema" };
  }
  const byteLen = Buffer.byteLength(serialized, "utf8");
  if (byteLen > MAX_RECEIPT_SCHEMA_BYTES) {
    return { compatible: false, reason: "schema_too_large", byteLen, maxBytes: MAX_RECEIPT_SCHEMA_BYTES };
  }
  if (key === "claude" && platform === "win32" && byteLen > 2048) {
    return { compatible: false, reason: "schema_too_large", byteLen, maxBytes: 2048 };
  }
  if (key === "codex" || key === "claude") {
    const minVer = key === "codex" ? CODEX_VERIFIED_MIN_VERSION : CLAUDE_VERIFIED_MIN_VERSION;
    const verCheck = checkVerifiedCliVersion(key, cliVersion, minVer);
    if (!verCheck.ok) {
      return { compatible: false, reason: verCheck.reason, ...(verCheck.cliVersion ? { cliVersion: verCheck.cliVersion } : {}) };
    }
    const subsetRes = checkCodexStrictNode(schema, 0, "$");
    if (!subsetRes.compatible) return subsetRes;
  }
  return { compatible: true, reason: "ok" };
}

const VALID_JSON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const TRANSFER_FIELDS = ["decisions", "files", "commands", "conclusions"];
const TRANSFER_FIELD_LABELS = {
  decisions: "决策",
  files: "改动文件",
  commands: "执行命令",
  conclusions: "结论",
};
const MAX_TRANSFER_ITEMS_PER_FIELD = 30;
const MAX_TRANSFER_ITEM_LEN = 400;

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "oneOf",
  "anyOf",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "title",
  "description",
  "default",
  "examples",
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isNonNegativeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

// 安全截断 UTF-16 字符串：避免在代理对（如 emoji）中间拦腰截断产生孤立代理项，并去除截断后尾部空白以保证二次归一化严格幂等。
function sliceSafeUtf16(str, maxLen) {
  let end = Math.min(str.length, maxLen);
  if (end > 0 && end < str.length) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end).trimEnd();
}

function validateSchemaNode(node, depth = 0, path = "$") {
  if (depth > MAX_RECEIPT_SCHEMA_DEPTH) {
    throw makeHttpError(
      `receipt_schema 嵌套层级超过上限（最多 ${MAX_RECEIPT_SCHEMA_DEPTH} 层，位置 ${path}）`,
      400,
      "invalid_receipt_schema"
    );
  }
  if (!isPlainObject(node)) {
    throw makeHttpError(`receipt_schema 节点必须是对象（位置 ${path}）`, 400, "invalid_receipt_schema");
  }

  for (const key of Object.keys(node)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      throw makeHttpError(
        `receipt_schema 包含不支持的关键字 "${key}"（位置 ${path}）`,
        400,
        "invalid_receipt_schema"
      );
    }
  }

  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (!types.length || types.some((t) => typeof t !== "string" || !VALID_JSON_SCHEMA_TYPES.has(t))) {
      throw makeHttpError(
        `receipt_schema 包含不支持的 type: ${JSON.stringify(node.type)}（位置 ${path}）`,
        400,
        "invalid_receipt_schema"
      );
    }
  }

  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((r) => typeof r !== "string" || !r)) {
      throw makeHttpError(`receipt_schema.required 必须是非空字符串数组（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
  }

  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
    throw makeHttpError(
      `receipt_schema.additionalProperties 必须是布尔值（位置 ${path}）`,
      400,
      "invalid_receipt_schema"
    );
  }

  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      throw makeHttpError(`receipt_schema.enum 必须是非空数组（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
  }

  for (const k of ["minLength", "maxLength", "minItems", "maxItems"]) {
    if (node[k] !== undefined && !isNonNegativeInt(node[k])) {
      throw makeHttpError(`receipt_schema.${k} 必须是非负整数（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
  }

  for (const k of ["minimum", "maximum"]) {
    if (node[k] !== undefined && (typeof node[k] !== "number" || !Number.isFinite(node[k]))) {
      throw makeHttpError(`receipt_schema.${k} 必须是有限数字（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
  }

  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      throw makeHttpError(`receipt_schema.properties 必须是对象（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
    for (const [propName, propSchema] of Object.entries(node.properties)) {
      validateSchemaNode(propSchema, depth + 1, `${path}.properties.${propName}`);
    }
  }

  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      if (node.items.length === 0) {
        throw makeHttpError(`receipt_schema.items 数组不能为空（位置 ${path}）`, 400, "invalid_receipt_schema");
      }
      node.items.forEach((sub, idx) => validateSchemaNode(sub, depth + 1, `${path}.items[${idx}]`));
    } else if (isPlainObject(node.items)) {
      validateSchemaNode(node.items, depth + 1, `${path}.items`);
    } else {
      throw makeHttpError(`receipt_schema.items 必须是 schema 对象或非空 schema 数组（位置 ${path}）`, 400, "invalid_receipt_schema");
    }
  }

  for (const branchKey of ["oneOf", "anyOf"]) {
    if (node[branchKey] !== undefined) {
      if (!Array.isArray(node[branchKey]) || node[branchKey].length === 0) {
        throw makeHttpError(
          `receipt_schema.${branchKey} 必须是非空 schema 数组（位置 ${path}）`,
          400,
          "invalid_receipt_schema"
        );
      }
      node[branchKey].forEach((sub, idx) => validateSchemaNode(sub, depth + 1, `${path}.${branchKey}[${idx}]`));
    }
  }
}

// 归一化派单时声明的 receipt_schema：接受 JSON 字符串或普通对象，校验体积、关键字白名单与结构深度后返回深拷贝。
export function normalizeReceiptSchema(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw makeHttpError(`receipt_schema 不是合法 JSON: ${err.message}`, 400, "invalid_receipt_schema");
    }
  }
  if (!isPlainObject(parsed)) {
    throw makeHttpError("receipt_schema 必须是非空 JSON Schema 对象", 400, "invalid_receipt_schema");
  }
  const keys = Object.keys(parsed);
  if (!keys.length) {
    throw makeHttpError("receipt_schema 不能为空对象", 400, "invalid_receipt_schema");
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(parsed);
  } catch {
    throw makeHttpError("receipt_schema 无法序列化为 JSON", 400, "invalid_receipt_schema");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_RECEIPT_SCHEMA_BYTES) {
    throw makeHttpError(
      `receipt_schema 体积超过上限（最大 ${MAX_RECEIPT_SCHEMA_BYTES} 字节）`,
      400,
      "invalid_receipt_schema"
    );
  }
  const cloned = JSON.parse(serialized);
  validateSchemaNode(cloned, 0, "$");
  return cloned;
}

export function validateReceiptDataAgainstSchema(schema, data) {
  if (!schema || typeof schema !== "object") {
    return { valid: true, errors: [] };
  }
  const errors = validateJsonSchema(schema, data, "$", { checkBounds: true });
  return {
    valid: errors.length === 0,
    errors: errors.slice(0, 20),
  };
}

const SCALAR_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "null"]);

function schemaAllowsScalarRoot(schema) {
  if (!schema || typeof schema !== "object") return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.some((t) => SCALAR_SCHEMA_TYPES.has(t))) return true;
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (schema.const === null || typeof schema.const !== "object") return true;
  }
  if (Array.isArray(schema.enum)) {
    if (schema.enum.some((v) => v === null || typeof v !== "object")) return true;
  }
  for (const branchKey of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[branchKey]) && schema[branchKey].some((sub) => schemaAllowsScalarRoot(sub))) {
      return true;
    }
  }
  return false;
}

function tryParseJsonCandidate(raw, { allowScalar = false } = {}) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { ok: false };
  if (!allowScalar && !(trimmed.startsWith("{") || trimmed.startsWith("["))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

const MAX_TAIL_SCAN_CHARS = 65536;
const MAX_TAIL_CANDIDATES = 20;
const MAX_BACKWARD_STEPS = 256 * 1024;
const MAX_PARSE_ATTEMPTS = 200;
const MAX_FORWARD_RETRIES = 16;

function findFirstOpenIndex(s) {
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "{" || ch === "[") return i;
  }
  return -1;
}

// 从闭合点自后向前执行局部字符串感知括号配平：不依赖前文任何全局引号状态，彻底免疫正文孤立引号与 64KB 切片截断。
function findBackwardBalancedStart(s, closeIdx, minOpenIdx, stepBudgetRef) {
  const closeCh = s[closeIdx];
  const stack = [closeCh];
  let inString = false;
  for (let i = closeIdx - 1; i >= minOpenIdx; i--) {
    stepBudgetRef.steps += 1;
    if (stepBudgetRef.steps > MAX_BACKWARD_STEPS) return -2;
    const ch = s[i];
    if (ch === '"') {
      let bs = 0;
      for (let k = i - 1; k >= minOpenIdx && s[k] === "\\"; k--) bs += 1;
      if ((bs & 1) === 0) {
        inString = !inString;
      }
      continue;
    }
    if (inString) continue;
    if (ch === "}" || ch === "]") {
      stack.push(ch);
    } else if (ch === "{" || ch === "[") {
      const want = ch === "{" ? "}" : "]";
      if (stack[stack.length - 1] !== want) return -1;
      stack.pop();
      if (stack.length === 0) {
        return i;
      }
    }
  }
  return -1;
}

// 局部前向括号配平补充：绝不在 JSON 对象/数组之外维护全局 inString，遇到未闭合引号时从该引号后重试。
function collectForwardBalancedSpans(s) {
  const spans = [];
  let scanFrom = 0;
  let retries = 0;
  while (scanFrom < s.length && retries <= MAX_FORWARD_RETRIES) {
    const stack = [];
    let inString = false;
    let escaped = false;
    let stringOpenIdx = -1;
    for (let i = scanFrom; i < s.length; i++) {
      const ch = s[i];
      if (stack.length === 0) {
        if (ch === "{" || ch === "[") {
          stack.push({ ch, idx: i });
        }
        continue;
      }
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
          stringOpenIdx = -1;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        stringOpenIdx = i;
        continue;
      }
      if (ch === "{" || ch === "[") {
        stack.push({ ch, idx: i });
      } else if (ch === "}" || ch === "]") {
        const want = ch === "}" ? "{" : "[";
        if (stack[stack.length - 1].ch === want) {
          const top = stack.pop();
          spans.push([top.idx, i + 1]);
        } else {
          stack.length = 0;
        }
      }
    }
    if (inString && stringOpenIdx >= scanFrom) {
      scanFrom = stringOpenIdx + 1;
      retries += 1;
    } else {
      break;
    }
  }
  return spans;
}

function looksPlausibleJsonSpan(s, start, end) {
  if (end - start < 2) return false;
  if (s[start] === "{") {
    for (let k = start + 1; k < end; k++) {
      const c = s.charCodeAt(k);
      if (c === 32 || c === 9 || c === 10 || c === 13) continue;
      return c === 34 || c === 125;
    }
    return false;
  }
  return true;
}

// 在尾部 64KB 内提取合法 JSON 候选（有界复杂度，防孤立引号反相、切片截断、嵌套内层误提与病态括号 O(n^2) 退化）。
function extractJsonCandidatesFromTail(text) {
  const full = String(text || "");
  const s = full.length > MAX_TAIL_SCAN_CHARS ? full.slice(-MAX_TAIL_SCAN_CHARS) : full;
  const minOpenIdx = findFirstOpenIndex(s);
  if (minOpenIdx < 0) return [];

  const outEntries = [];
  const seenSpans = new Set();
  let parseAttempts = 0;

  const isContainedInAccepted = (start, end) =>
    outEntries.some((entry) => start >= entry.start && end <= entry.end);

  const trySpan = (start, end) => {
    if (outEntries.length >= MAX_TAIL_CANDIDATES || parseAttempts >= MAX_PARSE_ATTEMPTS) return false;
    if (isContainedInAccepted(start, end)) return false;
    const key = `${start}:${end}`;
    if (seenSpans.has(key)) return false;
    seenSpans.add(key);
    if (!looksPlausibleJsonSpan(s, start, end)) return false;
    parseAttempts += 1;
    const parsed = tryParseJsonCandidate(s.slice(start, end));
    if (parsed.ok) {
      // 若新命中的更外层合法 JSON 包裹了早先落入的内层片段，剔除被包裹的内层，只保留顶层候选。
      for (let idx = outEntries.length - 1; idx >= 0; idx--) {
        if (outEntries[idx].start >= start && outEntries[idx].end <= end) {
          outEntries.splice(idx, 1);
        }
      }
      outEntries.push({ start, end, value: parsed.value });
      return true;
    }
    return false;
  };

  const stepBudgetRef = { steps: 0 };
  for (let i = s.length - 1; i > minOpenIdx && outEntries.length < MAX_TAIL_CANDIDATES && parseAttempts < MAX_PARSE_ATTEMPTS; i--) {
    const ch = s[i];
    if (ch !== "}" && ch !== "]") continue;
    const start = findBackwardBalancedStart(s, i, minOpenIdx, stepBudgetRef);
    if (start === -2) break;
    if (start >= 0 && trySpan(start, i + 1)) {
      // 外层 JSON 已成功解析，直接跳过其内部嵌套括号，杜绝把违规外层的内层子对象伪装成独立顶层候选。
      i = start;
    }
  }

  if (outEntries.length < MAX_TAIL_CANDIDATES && parseAttempts < MAX_PARSE_ATTEMPTS) {
    const forwardSpans = collectForwardBalancedSpans(s);
    let blockedOuterStart = -1;
    let consecutiveFailsInOuter = 0;
    for (let i = forwardSpans.length - 1; i >= 0 && outEntries.length < MAX_TAIL_CANDIDATES && parseAttempts < MAX_PARSE_ATTEMPTS; i--) {
      const [start, end] = forwardSpans[i];
      if (isContainedInAccepted(start, end)) {
        continue;
      }
      if (blockedOuterStart >= 0 && start >= blockedOuterStart && consecutiveFailsInOuter >= 16) {
        continue;
      }
      const ok = trySpan(start, end);
      if (!ok) {
        if (blockedOuterStart < 0 || start < blockedOuterStart) {
          blockedOuterStart = start;
          consecutiveFailsInOuter = 1;
        } else {
          consecutiveFailsInOuter += 1;
        }
      } else {
        blockedOuterStart = -1;
        consecutiveFailsInOuter = 0;
      }
    }
  }

  return outEntries.map((entry) => entry.value);
}

function unwrapStructuredCandidate(val, schema) {
  if (isPlainObject(val) && Object.prototype.hasOwnProperty.call(val, "data")) {
    const schemaExpectsData = Boolean(
      schema?.properties && Object.prototype.hasOwnProperty.call(schema.properties, "data")
    );
    const schemaExpectsTransfer = Boolean(
      schema?.properties && Object.prototype.hasOwnProperty.call(schema.properties, "transfer")
    );
    const parsedTransfer = normalizeReceiptTransfer(val.transfer, { strict: false });
    const directValid = schema ? validateReceiptDataAgainstSchema(schema, val).valid : false;
    const innerValid = schema ? validateReceiptDataAgainstSchema(schema, val.data).valid : true;
    const isPureDataEnvelope = Object.keys(val).every((k) => k === "data" || k === "transfer");
    if (
      (!directValid && (innerValid || !schemaExpectsData)) ||
      (directValid && !schemaExpectsData && !schemaExpectsTransfer && parsedTransfer && innerValid && isPureDataEnvelope)
    ) {
      return {
        data: val.data,
        transfer: parsedTransfer,
      };
    }
  }
  if (isPlainObject(val) && Object.prototype.hasOwnProperty.call(val, "transfer")) {
    const schemaExpectsTransfer = Boolean(
      schema?.properties && Object.prototype.hasOwnProperty.call(schema.properties, "transfer")
    );
    const parsedTransfer = normalizeReceiptTransfer(val.transfer, { strict: false });
    if (parsedTransfer && !schemaExpectsTransfer) {
      const rest = { ...val };
      delete rest.transfer;
      const restValid = schema ? validateReceiptDataAgainstSchema(schema, rest).valid : true;
      if (restValid) {
        return { data: rest, transfer: parsedTransfer };
      }
    }
  }
  return { data: val, transfer: null };
}

// 从 CLI 文本输出中提取符合 receipt_schema 的结构化 JSON（及可选 transfer），供 DeviceDaemon 提交回执使用。
export function extractStructuredReceiptFromText(text, schema = null) {
  const raw = String(text || "").trim();
  if (!raw) return { found: false, data: undefined, transfer: null };

  const allowScalar = schemaAllowsScalarRoot(schema);
  const candidates = [];
  const direct = tryParseJsonCandidate(raw, { allowScalar });
  if (direct.ok) candidates.push(direct.value);

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  const fencedMatches = [];
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    fencedMatches.push(m[1]);
  }
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const parsed = tryParseJsonCandidate(fencedMatches[i], { allowScalar });
    if (parsed.ok) candidates.push(parsed.value);
  }

  if (!candidates.length) {
    candidates.push(...extractJsonCandidatesFromTail(raw));
  }

  if (!candidates.length) {
    return { found: false, data: undefined, transfer: null };
  }

  // 优先返回通过 schema 校验的候选，否则返回最后一个可解析 JSON 以便 Hub 给出字段级校验错误。
  let fallback = null;
  for (const cand of candidates) {
    const unwrapped = unwrapStructuredCandidate(cand, schema);
    if (!fallback) fallback = unwrapped;
    if (!schema || validateReceiptDataAgainstSchema(schema, unwrapped.data).valid) {
      return { found: true, data: unwrapped.data, transfer: unwrapped.transfer };
    }
  }
  return { found: true, data: fallback.data, transfer: fallback.transfer };
}

function parseIncomingTruncated(rawTruncated) {
  if (!isPlainObject(rawTruncated)) return null;
  const dropped = isNonNegativeInt(rawTruncated.dropped_items) ? rawTruncated.dropped_items : 0;
  const clipped = isNonNegativeInt(rawTruncated.clipped_items) ? rawTruncated.clipped_items : 0;
  if (dropped <= 0 && clipped <= 0) return null;
  const fields = Array.isArray(rawTruncated.fields)
    ? TRANSFER_FIELDS.filter((f) => rawTruncated.fields.includes(f))
    : [];
  return {
    dropped_items: dropped,
    clipped_items: clipped,
    fields,
  };
}

// 归一化回执中的增量交接对象 transfer: { decisions[], files[], commands[], conclusions[] }。
// 全部业务字段均为空时返回 null（视为未提供，回退现状全量/截断交接）；
// 仅在发生条数/长度截断（或透传上游已落库的合法 truncated 元信息）时附加顶层 truncated 对象，保证二次归一化幂等。
export function normalizeReceiptTransfer(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null || raw === "") return null;
  let obj = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch (err) {
      if (strict) throw makeHttpError(`transfer 不是合法 JSON: ${err.message}`, 400, "invalid_transfer");
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    if (strict) throw makeHttpError("transfer 必须是 JSON 对象（支持 decisions/files/commands/conclusions）", 400, "invalid_transfer");
    return null;
  }

  const out = {};
  let totalItems = 0;
  let droppedItems = 0;
  let clippedItems = 0;
  const truncatedFields = new Set();

  for (const field of TRANSFER_FIELDS) {
    const val = obj[field];
    if (val === undefined || val === null) continue;
    if (!Array.isArray(val)) {
      if (strict) {
        throw makeHttpError(`transfer.${field} 必须是字符串数组`, 400, "invalid_transfer");
      }
      continue;
    }
    const items = [];
    let fieldDropped = 0;
    let fieldClipped = 0;
    for (const entry of val) {
      if (entry === undefined || entry === null) continue;
      if (typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean") {
        if (strict) {
          throw makeHttpError(`transfer.${field} 的元素必须是字符串`, 400, "invalid_transfer");
        }
        continue;
      }
      const trimmedEntry = String(entry).trim();
      if (!trimmedEntry) continue;
      if (items.length >= MAX_TRANSFER_ITEMS_PER_FIELD) {
        fieldDropped += 1;
        continue;
      }
      if (trimmedEntry.length > MAX_TRANSFER_ITEM_LEN) {
        fieldClipped += 1;
        items.push(sliceSafeUtf16(trimmedEntry, MAX_TRANSFER_ITEM_LEN));
      } else {
        items.push(trimmedEntry);
      }
    }
    if (fieldDropped > 0 || fieldClipped > 0) {
      droppedItems += fieldDropped;
      clippedItems += fieldClipped;
      truncatedFields.add(field);
    }
    if (items.length) {
      out[field] = items;
      totalItems += items.length;
    }
  }

  if (totalItems === 0) return null;

  const prevTrunc = parseIncomingTruncated(obj.truncated);
  const mergedDropped = (prevTrunc?.dropped_items || 0) + droppedItems;
  const mergedClipped = (prevTrunc?.clipped_items || 0) + clippedItems;
  if (mergedDropped > 0 || mergedClipped > 0) {
    const fieldSet = new Set([...(prevTrunc?.fields || []), ...truncatedFields]);
    out.truncated = {
      dropped_items: mergedDropped,
      clipped_items: mergedClipped,
      fields: TRANSFER_FIELDS.filter((f) => fieldSet.has(f)),
    };
  }
  return out;
}

export function formatTransferTruncatedNotice(truncated) {
  const info = parseIncomingTruncated(truncated);
  if (!info) return "";
  const parts = [];
  if (info.dropped_items > 0) parts.push(`省略 ${info.dropped_items} 条`);
  if (info.clipped_items > 0) parts.push(`截短 ${info.clipped_items} 条`);
  const fieldLabels = info.fields.map((f) => TRANSFER_FIELD_LABELS[f] || f);
  const fieldPart = fieldLabels.length ? `，涉及：${fieldLabels.join("、")}` : "";
  return `⚠️ 交接包已截断（${parts.join("、")}${fieldPart}），如需完整细节请查看该任务完整回执或附件。`;
}

function cleanTransferLine(value, maxLen = MAX_TRANSFER_ITEM_LEN) {
  return String(value ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

// 渲染带来源标识的增量交接文本，供 Coordinator 唤醒与 Workflow 交接共用（放于不可信围栏内）。
export function formatReceiptTransferLines(transfer, { agentId = "", taskId = "" } = {}) {
  const norm = normalizeReceiptTransfer(transfer, { strict: false });
  if (!norm) return [];
  const lines = [];
  const srcParts = [];
  if (agentId) srcParts.push(cleanTransferLine(agentId, 80));
  if (taskId) srcParts.push(cleanTransferLine(taskId, 80));
  lines.push(`【增量交接 Context Transfer${srcParts.length ? ` · 来源：${srcParts.join(" / ")}` : ""}】`);

  const labels = [
    ["decisions", "决策"],
    ["files", "改动文件"],
    ["commands", "执行命令"],
    ["conclusions", "结论"],
  ];
  for (const [key, label] of labels) {
    const items = norm[key];
    if (!Array.isArray(items) || !items.length) continue;
    lines.push(`- ${label}：`);
    for (const item of items) {
      lines.push(`  - ${cleanTransferLine(item)}`);
    }
  }
  const truncNotice = formatTransferTruncatedNotice(norm.truncated);
  if (truncNotice) {
    lines.push(truncNotice);
  }
  return lines;
}
