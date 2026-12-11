// 回执结构契约 (receipt_schema) 校验与增量交接对象 (transfer) 归一化工具（零外部依赖）。

import { makeHttpError } from "./errors.mjs";
import { validateJsonSchema } from "./mcp/json-schema.mjs";

export const MAX_RECEIPT_SCHEMA_BYTES = 16 * 1024;
export const MAX_RECEIPT_SCHEMA_DEPTH = 8;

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
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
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

function tryParseJsonCandidate(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { ok: false };
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

const MAX_TAIL_SCAN_CHARS = 65536;
const MAX_TAIL_CANDIDATES = 20;

// 单趟 O(n) 字符串感知括号配平扫描：仅扫尾部 64KB，按逆序收集所有可解析的顶层 JSON 片段，
// 既消除病态输入下的 O(n^2) 阻塞，也避免尾随注释 [1] 或 {see above} 干扰真实 JSON 候选。
function extractJsonCandidatesFromTail(text) {
  const full = String(text || "");
  const s = full.length > MAX_TAIL_SCAN_CHARS ? full.slice(-MAX_TAIL_SCAN_CHARS) : full;
  const spans = [];
  const stack = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push({ ch, idx: i });
    } else if (ch === "}" || ch === "]") {
      const want = ch === "}" ? "{" : "[";
      if (stack.length > 0 && stack[stack.length - 1].ch === want) {
        const top = stack.pop();
        if (stack.length === 0) {
          spans.push([top.idx, i + 1]);
        }
      } else {
        // 遇到不配对闭合括号时重置栈，继续扫描后续独立片段
        stack.length = 0;
      }
    }
  }

  const out = [];
  for (let i = spans.length - 1; i >= 0 && out.length < MAX_TAIL_CANDIDATES; i--) {
    const [start, end] = spans[i];
    const parsed = tryParseJsonCandidate(s.slice(start, end));
    if (parsed.ok) out.push(parsed.value);
  }
  return out;
}

function unwrapStructuredCandidate(val, schema) {
  if (isPlainObject(val) && Object.prototype.hasOwnProperty.call(val, "data")) {
    const schemaExpectsData = Boolean(
      schema?.properties && Object.prototype.hasOwnProperty.call(schema.properties, "data")
    );
    const directValid = schema ? validateReceiptDataAgainstSchema(schema, val).valid : false;
    const innerValid = schema ? validateReceiptDataAgainstSchema(schema, val.data).valid : true;
    if (!directValid && (innerValid || !schemaExpectsData)) {
      return {
        data: val.data,
        transfer: normalizeReceiptTransfer(val.transfer, { strict: false }),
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
      const directValid = schema ? validateReceiptDataAgainstSchema(schema, val).valid : false;
      const restValid = schema ? validateReceiptDataAgainstSchema(schema, rest).valid : true;
      if (!directValid && restValid) {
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

  const candidates = [];
  const direct = tryParseJsonCandidate(raw);
  if (direct.ok) candidates.push(direct.value);

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  const fencedMatches = [];
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    fencedMatches.push(m[1]);
  }
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const parsed = tryParseJsonCandidate(fencedMatches[i]);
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

// 归一化回执中的增量交接对象 transfer: { decisions[], files[], commands[], conclusions[] }。
// 全部字段均为空时返回 null（视为未提供，回退现状全量/截断交接）。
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
    for (const entry of val) {
      if (items.length >= MAX_TRANSFER_ITEMS_PER_FIELD) break;
      if (entry === undefined || entry === null) continue;
      if (typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean") {
        if (strict) {
          throw makeHttpError(`transfer.${field} 的元素必须是字符串`, 400, "invalid_transfer");
        }
        continue;
      }
      const clean = String(entry).trim().slice(0, MAX_TRANSFER_ITEM_LEN);
      if (!clean) continue;
      items.push(clean);
    }
    if (items.length) {
      out[field] = items;
      totalItems += items.length;
    }
  }
  return totalItems > 0 ? out : null;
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
  return lines;
}
