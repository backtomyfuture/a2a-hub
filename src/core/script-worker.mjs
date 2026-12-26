// 固定脚本 Worker（kind="script"）纯内核模块（零外部依赖）。
// 负责：
// 1) 识别 script worker 与归一化精简 args_schema 白名单（仅保留 type/flag/required/default/enum/description）；
// 2) 同步视图脱敏（剥离 flag，不向 Hub/Agent 暴露内部命令行细节）；
// 3) 安全展开未加引号的独立 ~ token，零 shell 构造 argv；
// 4) 严格解析脚本 stdout（json 必须为顶层对象，绝不劫持 summary/result/message/content/status；text 原样文本）。

import os from "node:os";
import path from "node:path";
import { EXEC_CONTROL_KEYS, controlKeysIn } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { resolveGateFieldValue, validateSafeFieldPath } from "./gate-rules.mjs";
import { parseDirectPosixCommand, splitCommandLine } from "./proc.mjs";

export const VALID_SCRIPT_OUTPUT_MODES = new Set(["json", "text"]);
export const VALID_SCRIPT_APPROVAL_POLICIES = new Set(["never", "always"]);

const MAX_ARGS_SCHEMA_KEYS = 20;
const MAX_STRING_LEN = 4000;
const MAX_ENUM_ITEMS = 64;
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,47}$/;
const FLAG_NAME_RE = /^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const FORBIDDEN_PARAM_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const VALID_PARAM_TYPES = new Set(["string", "boolean", "integer", "number"]);
const SPEC_ALLOWED_KEYS = new Set(["type", "flag", "required", "default", "enum", "description"]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function matchesParamType(val, type) {
  if (type === "boolean") return typeof val === "boolean";
  if (type === "integer") return typeof val === "number" && Number.isInteger(val) && Number.isFinite(val);
  if (type === "number") return typeof val === "number" && Number.isFinite(val);
  return typeof val === "string";
}

function expandHomePrefix(token, homeDir, isWin) {
  const s = String(token ?? "");
  const base = homeDir || os.homedir();
  if (s === "~") return base;
  if (s.startsWith("~/") || (isWin && s.startsWith("~\\"))) {
    return (isWin ? path.win32 : path.posix).join(base, s.slice(2));
  }
  return s;
}

export function expandHomePath(token, { homeDir = os.homedir(), platform = process.platform } = {}) {
  return expandHomePrefix(token, homeDir, platform === "win32");
}

// 仅展开未加引号的独立 ~ 或 ~/... token，绝不改写单/双引号字符串内的文本（如 python3 -c "print('a ~/b')"）。
export function expandHomeToken(command, { homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = String(command || "").trim();
  if (!raw || !raw.includes("~")) return raw;
  const isWin = platform === "win32";
  if (isWin) return raw;
  const home = String(homeDir || os.homedir());
  const quotedHome = `'${home.replace(/'/g, "'\\''")}'`;
  let out = "";
  let inQuote = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (inQuote) {
      out += ch;
      if (ch === "\\" && inQuote === '"' && i + 1 < raw.length) {
        out += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = "";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out += ch;
      i += 1;
      continue;
    }
    const atTokenStart = i === 0 || /\s/.test(raw[i - 1]);
    if (atTokenStart && ch === "~" && (i + 1 === raw.length || raw[i + 1] === "/" || /\s/.test(raw[i + 1]))) {
      out += quotedHome;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function normalizeWorkerKind(raw) {
  return String(raw || "").trim().toLowerCase() === "script" ? "script" : "agent";
}

export function isScriptWorker(workerOrAgent) {
  if (!workerOrAgent || typeof workerOrAgent !== "object") return false;
  const kind = String(workerOrAgent.kind || "").trim().toLowerCase();
  if (kind === "script") return true;
  if (kind) {
    // 明确携带 kind 的 Hub Agent 记录，仅信任挂靠设备的 device-worker；禁止 cloud/independent/controller 借 metadata 冒充 script
    if (kind !== "device-worker" || !String(workerOrAgent.device_id || "").trim()) {
      return false;
    }
    return (
      String(workerOrAgent.worker_kind || "").trim().toLowerCase() === "script" ||
      String(workerOrAgent.metadata?.worker_kind || "").trim().toLowerCase() === "script"
    );
  }
  if (String(workerOrAgent.worker_kind || "").trim().toLowerCase() === "script") return true;
  if (String(workerOrAgent.metadata?.worker_kind || "").trim().toLowerCase() === "script") return true;
  return false;
}

export function normalizeScriptOutputMode(raw) {
  return String(raw || "").trim().toLowerCase() === "text" ? "text" : "json";
}

// 快捷命令审批二元硬开关：仅支持 never（直接执行）与 always（每次执行前确认）；
// 存量配置若写了失效的 risk 或其他未知值，非严格模式下安全收紧为 always，绝不静默放行。
export function normalizeScriptApprovalPolicy(raw, { strict = false, allowEmpty = true } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return "never";
    throw makeHttpError(
      "快捷命令仅支持直接执行（never）或每次执行前确认（always）",
      400,
      "invalid_approval_policy"
    );
  }
  if (typeof raw !== "string") {
    if (strict) {
      throw makeHttpError(
        "快捷命令审批策略 approval_policy 必须是字符串（never 或 always）",
        400,
        "invalid_approval_policy"
      );
    }
    return "always";
  }
  const val = raw.trim().toLowerCase();
  if (!val) {
    if (allowEmpty) return "never";
    throw makeHttpError(
      "快捷命令仅支持直接执行（never）或每次执行前确认（always）",
      400,
      "invalid_approval_policy"
    );
  }
  if (val === "never" || val === "always") return val;
  if (strict) {
    throw makeHttpError(
      "快捷命令仅支持直接执行（never）或每次执行前确认（always），不支持 risk 或其他策略",
      400,
      "invalid_approval_policy"
    );
  }
  return "always";
}

export function scriptRequiresApproval(workerOrAgent) {
  if (!isScriptWorker(workerOrAgent)) return false;
  return normalizeScriptApprovalPolicy(workerOrAgent?.approval_policy) === "always";
}

// 格式化安全可读的审批参数预览：仅展示参数名与值（单值限长 + 总长截断），绝不暴露本机绝对脚本路径或 CLI flag。
export function formatScriptInputsPreview(rawInputs, { maxLen = 280 } = {}) {
  if (!isPlainObject(rawInputs)) return "";
  const entries = Object.entries(rawInputs).filter(([k, v]) => !FORBIDDEN_PARAM_NAMES.has(k) && v !== undefined);
  if (!entries.length) return "";
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) >= 24 ? Math.trunc(Number(maxLen)) : 280;
  const perValueLimit = entries.length > 1 ? Math.max(36, Math.min(96, Math.floor(limit / entries.length))) : Math.max(48, limit - 24);
  const parts = [];
  for (const [k, v] of entries) {
    let valText;
    if (typeof v === "string") {
      const flat = v.replace(/[\r\n\t]+/g, " ").trim();
      const clipped = flat.length > perValueLimit ? `${flat.slice(0, perValueLimit - 1)}…` : flat;
      valText = JSON.stringify(clipped);
    } else {
      const rawJson = JSON.stringify(v);
      valText = rawJson.length > perValueLimit ? `${rawJson.slice(0, perValueLimit - 1)}…` : rawJson;
    }
    parts.push(`${k}=${valText}`);
  }
  const joined = parts.join(", ");
  if (joined.length <= limit) return joined;
  return `${joined.slice(0, Math.max(0, limit - 1))}…`;
}

export function normalizeArgsSchema(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw makeHttpError("args_schema 必须是 JSON 对象（键为参数名，值为参数规则）", 400, "invalid_args_schema");
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) return {};
  if (keys.length > MAX_ARGS_SCHEMA_KEYS) {
    throw makeHttpError(`args_schema 最多允许定义 ${MAX_ARGS_SCHEMA_KEYS} 个参数`, 400, "invalid_args_schema");
  }

  const out = {};
  for (const name of keys) {
    if (FORBIDDEN_PARAM_NAMES.has(name) || FORBIDDEN_PARAM_NAMES.has(name.toLowerCase())) {
      throw makeHttpError(`args_schema 包含非法参数名: ${name}`, 400, "invalid_args_schema");
    }
    if (!PARAM_NAME_RE.test(name)) {
      throw makeHttpError(
        `args_schema 参数名「${name}」无效（仅允许字母/下划线开头，后接字母/数字/_/-，最长 48 位）`,
        400,
        "invalid_args_schema"
      );
    }
    // 禁止参数名与 EXEC_CONTROL_KEYS 重名，避免配置通过却在派单时被安全红线永久拦截。
    if (EXEC_CONTROL_KEYS.has(name.toLowerCase())) {
      throw makeHttpError(`args_schema 参数名「${name}」与系统保留控制字段冲突`, 400, "invalid_args_schema");
    }
    const spec = raw[name];
    if (!isPlainObject(spec)) {
      throw makeHttpError(`args_schema.${name} 必须是对象`, 400, "invalid_args_schema");
    }
    for (const k of Object.keys(spec)) {
      if (!SPEC_ALLOWED_KEYS.has(k)) {
        throw makeHttpError(
          `args_schema.${name} 包含不支持的字段: ${k}（仅支持 type / flag / required / default / enum / description）`,
          400,
          "invalid_args_schema"
        );
      }
    }

    const flag = typeof spec.flag === "string" ? spec.flag.trim() : "";
    if (!FLAG_NAME_RE.test(flag)) {
      throw makeHttpError(
        `args_schema.${name}.flag 必填且须形如 --date 或 -d`,
        400,
        "invalid_args_schema"
      );
    }

    const type = spec.type !== undefined ? String(spec.type || "").trim().toLowerCase() : "string";
    if (!VALID_PARAM_TYPES.has(type)) {
      throw makeHttpError(
        `args_schema.${name}.type 无效（仅支持 string / boolean / integer / number）`,
        400,
        "invalid_args_schema"
      );
    }

    const entry = { type, flag };
    if (spec.required !== undefined) {
      if (typeof spec.required !== "boolean") {
        throw makeHttpError(`args_schema.${name}.required 必须是布尔值`, 400, "invalid_args_schema");
      }
      if (spec.required) entry.required = true;
    }
    if (spec.description !== undefined && spec.description !== null && spec.description !== "") {
      if (typeof spec.description !== "string") {
        throw makeHttpError(`args_schema.${name}.description 必须是字符串`, 400, "invalid_args_schema");
      }
      entry.description = spec.description.trim().slice(0, 160);
    }
    if (spec.enum !== undefined && spec.enum !== null) {
      if (!Array.isArray(spec.enum) || spec.enum.length === 0 || spec.enum.length > MAX_ENUM_ITEMS) {
        throw makeHttpError(`args_schema.${name}.enum 必须是 1..${MAX_ENUM_ITEMS} 项的非空数组`, 400, "invalid_args_schema");
      }
      const dedup = [];
      for (const item of spec.enum) {
        if (!matchesParamType(item, type)) {
          throw makeHttpError(`args_schema.${name}.enum 项类型必须与 type="${type}" 一致`, 400, "invalid_args_schema");
        }
        if (type === "string" && item.includes("\0")) {
          throw makeHttpError(`args_schema.${name}.enum 不允许包含空字节`, 400, "invalid_args_schema");
        }
        if (!dedup.includes(item)) dedup.push(item);
      }
      entry.enum = dedup;
    }
    if (spec.default !== undefined) {
      if (!matchesParamType(spec.default, type)) {
        throw makeHttpError(`args_schema.${name}.default 类型必须与 type="${type}" 一致`, 400, "invalid_args_schema");
      }
      if (entry.enum && !entry.enum.includes(spec.default)) {
        throw makeHttpError(`args_schema.${name}.default 必须包含在 enum 中`, 400, "invalid_args_schema");
      }
      entry.default = spec.default;
    }
    out[name] = entry;
  }
  return out;
}

// 同步给 Hub 与云端 Agent（如 Muse）的公开参数声明：剥离本机 flag，绝不暴露命令行构造细节。
export function summarizeArgsSchemaForSync(raw) {
  let normalized;
  try {
    normalized = normalizeArgsSchema(raw);
  } catch {
    return null;
  }
  if (!normalized || Object.keys(normalized).length === 0) return {};
  const out = {};
  for (const [name, spec] of Object.entries(normalized)) {
    const { flag: _omitFlag, ...pub } = spec;
    out[name] = pub;
  }
  return out;
}

// 校验参数取值（Hub 侧与本机侧完全一致：不再依赖剥离后的 flag 字段）。
// 当 allowFromRefs=true 时（仅限协作/定时保存与启动期预检），允许单键对象 { "$from": "..." } 通过静态语法校验。
export function isScriptInputFromBinding(val) {
  return isPlainObject(val) && Object.prototype.hasOwnProperty.call(val, "$from");
}

export function hasAnyScriptInputFromBinding(rawInputs) {
  if (!isPlainObject(rawInputs)) return false;
  return Object.values(rawInputs).some((v) => isPlainObject(v));
}

export function parseScriptInputFromRef(rawBinding, { paramName = "", label = "" } = {}) {
  const prefix = label ? `${label} · ` : "";
  if (!isPlainObject(rawBinding)) {
    throw makeHttpError(`${prefix}参数「${paramName}」引用必须是对象 { "$from": "..." }`, 400, "invalid_script_input");
  }
  const keys = Object.keys(rawBinding);
  if (keys.length !== 1 || keys[0] !== "$from") {
    throw makeHttpError(
      `${prefix}参数「${paramName}」引用对象仅允许唯一键 "$from"（禁止额外字段或静默 default）`,
      400,
      "invalid_script_input"
    );
  }
  const rawVal = rawBinding.$from;
  if (typeof rawVal !== "string" || !rawVal.trim()) {
    throw makeHttpError(`${prefix}参数「${paramName}」$from 必须是非空字符串路径`, 400, "invalid_script_input");
  }
  const rawRef = rawVal.trim();

  if (rawRef.startsWith("trigger.payload.")) {
    const rawField = rawRef.slice("trigger.payload.".length);
    if (!rawField || rawField !== rawField.trim()) {
      throw makeHttpError(`${prefix}参数「${paramName}」$from 缺少有效的 trigger.payload 字段路径`, 400, "invalid_script_input");
    }
    const cleanPath = validateSafeFieldPath(rawField, {
      ruleName: "inputs.$from",
      fieldName: paramName || "$from",
      errorCode: "invalid_script_input",
    });
    if (!cleanPath) {
      throw makeHttpError(`${prefix}参数「${paramName}」$from 路径不能为空`, 400, "invalid_script_input");
    }
    return { kind: "trigger_payload", raw: `trigger.payload.${cleanPath}`, path: cleanPath };
  }

  if (rawRef.startsWith("steps.")) {
    const rest = rawRef.slice("steps.".length);
    const dotIdx = rest.indexOf(".");
    if (dotIdx <= 0) {
      throw makeHttpError(
        `${prefix}参数「${paramName}」$from 引用格式无效: "${rawRef}"（期望 steps.<idx|key>.data.<path>）`,
        400,
        "invalid_script_input"
      );
    }
    const stepRef = rest.slice(0, dotIdx);
    if (
      !stepRef ||
      stepRef.startsWith("-") ||
      FORBIDDEN_PARAM_NAMES.has(stepRef) ||
      FORBIDDEN_PARAM_NAMES.has(stepRef.toLowerCase()) ||
      !/^(?:0|[1-9]\d*|[A-Za-z0-9_][A-Za-z0-9_-]{0,63})$/.test(stepRef)
    ) {
      throw makeHttpError(`${prefix}参数「${paramName}」$from 步骤标识无效: "${stepRef}"`, 400, "invalid_script_input");
    }
    const afterStep = rest.slice(dotIdx + 1);
    let rawField = "";
    let aliasMode = false;
    if (afterStep.startsWith("receipt.data.")) {
      rawField = afterStep.slice("receipt.data.".length);
      aliasMode = true;
    } else if (afterStep.startsWith("data.")) {
      rawField = afterStep.slice("data.".length);
    } else {
      throw makeHttpError(
        `${prefix}参数「${paramName}」$from 引用格式无效: "${rawRef}"（仅支持 steps.<idx|key>.data.<path>）`,
        400,
        "invalid_script_input"
      );
    }
    if (!rawField || rawField !== rawField.trim()) {
      throw makeHttpError(`${prefix}参数「${paramName}」$from 缺少有效的步骤数据字段路径`, 400, "invalid_script_input");
    }
    const cleanPath = validateSafeFieldPath(rawField, {
      ruleName: "inputs.$from",
      fieldName: paramName || "$from",
      errorCode: "invalid_script_input",
    });
    if (!cleanPath) {
      throw makeHttpError(`${prefix}参数「${paramName}」$from 路径不能为空`, 400, "invalid_script_input");
    }
    return {
      kind: "step_data",
      raw: `steps.${stepRef}.${aliasMode ? "receipt.data" : "data"}.${cleanPath}`,
      stepRef,
      path: cleanPath,
    };
  }

  throw makeHttpError(
    `${prefix}参数「${paramName}」$from 引用根不受支持: "${rawRef}"（仅支持 trigger.payload.<path> 与 steps.<idx|key>.data.<path>）`,
    400,
    "invalid_script_input"
  );
}

export function validateScriptInputs(rawInputs, rawArgsSchema, { label = "", allowFromRefs = false } = {}) {
  const prefix = label ? `${label} · ` : "";
  const schema = rawArgsSchema && isPlainObject(rawArgsSchema) ? rawArgsSchema : {};
  const schemaKeys = Object.keys(schema).filter((k) => !FORBIDDEN_PARAM_NAMES.has(k));
  const inputObj = rawInputs === undefined || rawInputs === null ? {} : rawInputs;
  if (!isPlainObject(inputObj)) {
    throw makeHttpError(`${prefix}inputs 必须是 JSON 对象`, 400, "invalid_script_input");
  }

  for (const k of Object.keys(inputObj)) {
    if (FORBIDDEN_PARAM_NAMES.has(k) || !Object.prototype.hasOwnProperty.call(schema, k)) {
      const hint = schemaKeys.length ? `允许的参数：${schemaKeys.join(", ")}` : "该快捷命令不接受任何参数";
      throw makeHttpError(`${prefix}不允许的参数「${k}」（${hint}）`, 400, "unknown_script_input");
    }
  }

  const normalizedInputs = {};
  const fromRefs = [];
  for (const name of schemaKeys) {
    const spec = schema[name];
    if (!isPlainObject(spec)) continue;
    const type = VALID_PARAM_TYPES.has(spec.type) ? spec.type : "string";
    const hasOwn = Object.prototype.hasOwnProperty.call(inputObj, name) && inputObj[name] !== undefined;
    const val = hasOwn ? inputObj[name] : spec.default;

    if (allowFromRefs && hasOwn && isPlainObject(inputObj[name])) {
      const parsedRef = parseScriptInputFromRef(inputObj[name], { paramName: name, label });
      normalizedInputs[name] = { $from: parsedRef.raw };
      fromRefs.push({ paramName: name, spec, ref: parsedRef });
      continue;
    }

    if (val === undefined || val === null) {
      if (spec.required) {
        const err = makeHttpError(`${prefix}缺少必填参数「${name}」`, 400, "missing_script_input");
        err.paramName = name;
        throw err;
      }
      continue;
    }
    if (!matchesParamType(val, type)) {
      const err = makeHttpError(`${prefix}参数「${name}」类型错误（期望 ${type}）`, 400, "invalid_script_input");
      err.paramName = name;
      throw err;
    }
    if (type === "string") {
      if (val.includes("\0")) {
        const err = makeHttpError(`${prefix}参数「${name}」禁止包含空字节`, 400, "invalid_script_input");
        err.paramName = name;
        throw err;
      }
      if (val.length > MAX_STRING_LEN) {
        const err = makeHttpError(`${prefix}参数「${name}」长度超过上限 ${MAX_STRING_LEN}`, 400, "invalid_script_input");
        err.paramName = name;
        throw err;
      }
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      const err = makeHttpError(
        `${prefix}参数「${name}」取值不在白名单内（可选：${spec.enum.join(", ")}）`,
        400,
        "invalid_script_input"
      );
      err.paramName = name;
      throw err;
    }
    normalizedInputs[name] = val;
  }
  return { normalizedInputs, schema, fromRefs };
}

function describeNonScalarType(val) {
  if (val === undefined) return "undefined（缺失）";
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  if (typeof val === "number" && !Number.isFinite(val)) return String(val);
  return typeof val;
}

function isStrictScalarInputValue(val) {
  if (typeof val === "string" || typeof val === "boolean") return true;
  if (typeof val === "number") return Number.isFinite(val);
  return false;
}

// 保存期与启动期静态预检（Fail-Fast）：校验 $from 引用根、上游拓扑可达性、单目标性与上游结构化输出能力。
export function validateWorkflowStepScriptInputRefs({
  steps = [],
  store = null,
  triggerType = "manual",
  hasHookEvent = false,
  getTransitiveUpstreamIndices = null,
} = {}) {
  const stepList = Array.isArray(steps) ? steps : [];
  const stepIndexByKey = new Map();
  for (let i = 0; i < stepList.length; i++) {
    const k = stepList[i]?.key;
    if (k) stepIndexByKey.set(String(k), i);
  }

  for (let i = 0; i < stepList.length; i++) {
    const st = stepList[i];
    const rawInputs = st?.inputs !== undefined ? st.inputs : st?.params?.inputs;
    if (rawInputs === undefined || rawInputs === null) continue;
    if (!isPlainObject(rawInputs)) {
      throw makeHttpError(`第 ${i + 1} 步 inputs 必须是 JSON 对象`, 400, "invalid_script_input");
    }
    const forbidden = controlKeysIn(rawInputs);
    if (forbidden.length) {
      throw makeHttpError(`第 ${i + 1} 步 inputs 严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
    }

    const agentsList = Array.isArray(st?.agents) ? st.agents : [];
    const hasBranches = Array.isArray(st?.branches) && st.branches.length > 0;
    const agentObjs = store ? agentsList.map((aid) => store.getAgent(aid)).filter(Boolean) : [];
    const scriptAgents = agentObjs.filter((ag) => isScriptWorker(ag));
    const hasBindingLike = hasAnyScriptInputFromBinding(rawInputs);

    if ((agentsList.length > 1 || hasBranches) && (scriptAgents.length > 0 || hasBindingLike)) {
      throw makeHttpError(`第 ${i + 1} 步快捷命令传参 (inputs) 仅支持单目标步骤`, 400, "script_inputs_single_target_only");
    }
    if (agentsList.length !== 1) continue;

    const targetAgent = store ? store.getAgent(agentsList[0]) : null;
    if (!targetAgent || !isScriptWorker(targetAgent)) {
      if (hasBindingLike) {
        throw makeHttpError(`第 ${i + 1} 步目标不是快捷命令，不支持 $from 动态参数绑定`, 400, "invalid_script_input");
      }
      continue;
    }

    const { fromRefs } = validateScriptInputs(rawInputs, targetAgent.metadata?.args_schema, {
      label: `第 ${i + 1} 步（${st?.name || ""}）· ${targetAgent.name || targetAgent.id}`,
      allowFromRefs: true,
    });
    if (!fromRefs.length) continue;

    const upstreamSet = new Set(
      typeof getTransitiveUpstreamIndices === "function"
        ? getTransitiveUpstreamIndices(i)
        : Array.from({ length: i }, (_, k) => k)
    );

    for (const { paramName, ref } of fromRefs) {
      if (ref.kind === "trigger_payload") {
        if (triggerType !== "event" && !hasHookEvent) {
          throw makeHttpError(
            `第 ${i + 1} 步参数「${paramName}」引用 ${ref.raw} 仅允许用于事件触发器 (trigger.type="event")`,
            400,
            "invalid_script_input_ref"
          );
        }
        continue;
      }

      if (ref.kind === "step_data") {
        const targetIdx = /^(?:0|[1-9]\d*)$/.test(ref.stepRef)
          ? Number(ref.stepRef)
          : (stepIndexByKey.has(ref.stepRef) ? stepIndexByKey.get(ref.stepRef) : -1);
        if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= stepList.length) {
          throw makeHttpError(
            `第 ${i + 1} 步参数「${paramName}」引用的步骤 "${ref.stepRef}" 不存在`,
            400,
            "invalid_script_input_ref"
          );
        }
        if (targetIdx === i || !upstreamSet.has(targetIdx)) {
          throw makeHttpError(
            `第 ${i + 1} 步参数「${paramName}」引用的步骤「${stepList[targetIdx]?.name || ref.stepRef}」不是当前步骤的上游依赖（禁止自引用、前向引用或无关并行分支引用）`,
            400,
            "invalid_script_input_ref"
          );
        }
        const upStep = stepList[targetIdx];
        const upAgents = Array.isArray(upStep?.agents) ? upStep.agents : [];
        const upBranches = Array.isArray(upStep?.branches) && upStep.branches.length > 0;
        if (upBranches || upAgents.length !== 1) {
          throw makeHttpError(
            `第 ${i + 1} 步参数「${paramName}」引用的上游步骤「${upStep?.name || ref.stepRef}」不是单目标步骤，无法确定唯一数据源`,
            400,
            "invalid_script_input_ref"
          );
        }
        const upSchema = upStep?.receipt_schema || upStep?.params?.receipt_schema || null;
        const upAgent = store ? store.getAgent(upAgents[0]) : null;
        const rootField = ref.path.split(".")[0];
        if (!upSchema) {
          if (upAgent && isScriptWorker(upAgent)) {
            if (String(upAgent.metadata?.output_mode || "json").toLowerCase() !== "json") {
              throw makeHttpError(
                `第 ${i + 1} 步参数「${paramName}」引用了 ${ref.raw}，但上游快捷命令「${upAgent.name || upAgent.id}」为 text 输出模式，请改为 json 模式`,
                400,
                "script_text_incompatible_with_data_rule"
              );
            }
          } else if (!upAgent || upAgent.kind === "device-worker") {
            throw makeHttpError(
              `第 ${i + 1} 步参数「${paramName}」引用了 ${ref.raw}，但上游本地执行节点必须显式配置包含 required:["${rootField}"] 的 receipt_schema`,
              400,
              "device_worker_requires_receipt_schema"
            );
          }
        } else {
          const types = Array.isArray(upSchema.type) ? upSchema.type : [upSchema.type];
          const req = Array.isArray(upSchema.required) ? upSchema.required : [];
          if (!types.includes("object") || !req.includes(rootField)) {
            throw makeHttpError(
              `第 ${i + 1} 步参数「${paramName}」引用了 ${ref.raw}，但上游 receipt_schema 必须声明 type="object" 且在 required 中包含 "${rootField}"`,
              400,
              "rule_field_not_required_in_schema"
            );
          }
        }
      }
    }
  }
}

function makeScriptRuntimeInputError(err) {
  if (err && typeof err === "object") {
    err.isScriptInputRuntimeError = true;
  }
  return err;
}

// 运行期一次性解析 $from 标量绑定（Fail-Closed：缺失、非标量或未过目标 args_schema 一律确定性失败）。
export function resolveScriptInputsAtRuntime({
  rawInputs,
  targetAgent,
  stepIndex = 0,
  stepName = "",
  steps = [],
  stepStates = [],
  hookPayload = undefined,
  getTaskFn = null,
  upstreamIndices = [],
} = {}) {
  if (rawInputs === undefined || rawInputs === null) {
    return { resolvedInputs: rawInputs, resolvedInputRefs: null };
  }
  if (!isPlainObject(rawInputs)) {
    throw makeScriptRuntimeInputError(
      makeHttpError(`第 ${stepIndex + 1} 步（${stepName}）inputs 必须是 JSON 对象`, 400, "invalid_script_input")
    );
  }
  const hasBindingLike = hasAnyScriptInputFromBinding(rawInputs);
  if (!hasBindingLike) {
    return { resolvedInputs: rawInputs, resolvedInputRefs: null };
  }
  if (!targetAgent || !isScriptWorker(targetAgent)) {
    throw makeScriptRuntimeInputError(
      makeHttpError(`第 ${stepIndex + 1} 步（${stepName}）目标不是快捷命令，无法解析 $from 参数`, 400, "invalid_script_input")
    );
  }

  const upstreamSet = new Set(Array.isArray(upstreamIndices) ? upstreamIndices : []);
  const stepIndexByKey = new Map();
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]?.key) stepIndexByKey.set(String(steps[i].key), i);
  }

  const resolvedObj = {};
  const resolvedInputRefs = {};
  const stepLabel = `第 ${stepIndex + 1} 步（${stepName || steps[stepIndex]?.name || ""}）`;

  for (const [paramName, rawVal] of Object.entries(rawInputs)) {
    if (FORBIDDEN_PARAM_NAMES.has(paramName)) continue;
    if (!isPlainObject(rawVal)) {
      resolvedObj[paramName] = rawVal;
      continue;
    }

    let ref;
    try {
      ref = parseScriptInputFromRef(rawVal, { paramName, label: stepLabel });
    } catch (err) {
      throw makeScriptRuntimeInputError(err);
    }

    let actualVal;
    let sourceTaskId = "";
    if (ref.kind === "trigger_payload") {
      if (!hookPayload || typeof hookPayload !== "object") {
        throw makeScriptRuntimeInputError(
          makeHttpError(
            `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 失败：缺少事件触发载荷 trigger.payload`,
            400,
            "script_input_ref_missing"
          )
        );
      }
      actualVal = resolveGateFieldValue(hookPayload, ref.path);
    } else if (ref.kind === "step_data") {
      const upIdx = /^(?:0|[1-9]\d*)$/.test(ref.stepRef)
        ? Number(ref.stepRef)
        : (stepIndexByKey.has(ref.stepRef) ? stepIndexByKey.get(ref.stepRef) : -1);
      if (!Number.isInteger(upIdx) || upIdx < 0 || upIdx >= steps.length || upIdx === stepIndex || !upstreamSet.has(upIdx)) {
        throw makeScriptRuntimeInputError(
          makeHttpError(
            `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 失败：上游步骤 "${ref.stepRef}" 无效或不可达`,
            400,
            "script_input_ref_unavailable"
          )
        );
      }
      const upState = stepStates[upIdx];
      if (!upState || upState.status !== "completed") {
        throw makeScriptRuntimeInputError(
          makeHttpError(
            `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 失败：上游步骤未处于完成态（当前：${upState?.status || "unknown"}）`,
            400,
            "script_input_ref_unavailable"
          )
        );
      }
      const taskIds = Array.isArray(upState.task_ids) ? upState.task_ids : [];
      const completedTasks = typeof getTaskFn === "function"
        ? taskIds.map((id) => getTaskFn(id)).filter((t) => t && t.state === "completed")
        : [];
      if (completedTasks.length !== 1) {
        throw makeScriptRuntimeInputError(
          makeHttpError(
            `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 失败：上游步骤须有且仅有 1 个已完成任务（实际 ${completedTasks.length} 个）`,
            400,
            "script_input_ref_unavailable"
          )
        );
      }
      const upTask = completedTasks[0];
      sourceTaskId = upTask.id || "";
      const upData = upTask?.receipt?.data;
      if (!upData || typeof upData !== "object") {
        throw makeScriptRuntimeInputError(
          makeHttpError(
            `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 失败：上游任务 ${upTask.id} 未返回结构化 receipt.data`,
            400,
            "script_input_ref_missing"
          )
        );
      }
      actualVal = resolveGateFieldValue(upData, ref.path);
    }

    if (!isStrictScalarInputValue(actualVal)) {
      throw makeScriptRuntimeInputError(
        makeHttpError(
          `${stepLabel} 参数「${paramName}」引用 ${ref.raw} 返回 ${describeNonScalarType(actualVal)}，快捷命令参数仅支持标量（string/number/boolean）`,
          400,
          "invalid_script_input_ref_value"
        )
      );
    }

    resolvedObj[paramName] = actualVal;
    resolvedInputRefs[paramName] = {
      from: ref.raw,
      value: actualVal,
      ...(sourceTaskId ? { source_task_id: sourceTaskId } : {}),
    };
  }

  try {
    const { normalizedInputs } = validateScriptInputs(resolvedObj, targetAgent.metadata?.args_schema, {
      label: `${stepLabel} · ${targetAgent.name || targetAgent.id}`,
      allowFromRefs: false,
    });
    return {
      resolvedInputs: normalizedInputs,
      resolvedInputRefs: Object.keys(resolvedInputRefs).length ? resolvedInputRefs : null,
    };
  } catch (err) {
    const pName = err?.paramName || (/参数「([^」]+)」/.exec(String(err?.message || ""))?.[1] || "");
    const refMeta = pName && Object.prototype.hasOwnProperty.call(resolvedInputRefs, pName)
      ? resolvedInputRefs[pName]
      : null;
    if (refMeta?.from && err && typeof err.message === "string" && !err.message.includes("$from:")) {
      err.message = `${err.message}（来源 $from: ${refMeta.from}）`;
    }
    throw makeScriptRuntimeInputError(err);
  }
}

export function buildScriptArgvFromInputs(rawInputs, rawArgsSchema, { label = "" } = {}) {
  const normalizedSchema = normalizeArgsSchema(rawArgsSchema) || {};
  const { normalizedInputs } = validateScriptInputs(rawInputs, normalizedSchema, { label });
  const args = [];
  for (const [name, spec] of Object.entries(normalizedSchema)) {
    if (!Object.prototype.hasOwnProperty.call(normalizedInputs, name)) continue;
    const val = normalizedInputs[name];
    if (spec.type === "boolean") {
      if (val === true) args.push(spec.flag);
      continue;
    }
    const strVal = String(val);
    // 长选项遇 '-' 开头值改用 --flag=value，避免 Python argparse/click 等解析器把值误当成选项而报错。
    if (spec.flag.startsWith("--") && strVal.startsWith("-")) {
      args.push(`${spec.flag}=${strVal}`);
    } else {
      args.push(spec.flag, strVal);
    }
  }
  return { args, normalizedInputs };
}

export function parseScriptBaseCommand(command, { homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = String(command || "").trim();
  if (!raw) {
    throw makeHttpError("快捷命令未配置可执行 command", 400, "missing_command");
  }
  const isWin = platform === "win32";
  if (isWin) {
    const parts = splitCommandLine(raw);
    if (!parts.length || !parts[0]) {
      throw makeHttpError("快捷命令 command 解析失败", 400, "invalid_script_command");
    }
    return {
      file: expandHomePrefix(parts[0], homeDir, true),
      args: parts.slice(1).map((t) => expandHomePrefix(t, homeDir, true)),
    };
  }
  const expanded = expandHomeToken(raw, { homeDir, platform });
  const parsed = parseDirectPosixCommand(expanded);
  if (!parsed) {
    throw makeHttpError(
      "快捷命令为安全直跑（禁用 shell），不支持管道、重定向、环境变量前缀或 $()；请直接填写可执行文件路径与参数（或封装进脚本文件）",
      400,
      "script_shell_meta_forbidden"
    );
  }
  return { file: parsed.file, args: parsed.args };
}

export function resolveScriptCommandSpec(
  worker,
  rawInputs,
  { homeDir = os.homedir(), platform = process.platform } = {}
) {
  const base = parseScriptBaseCommand(worker?.command, { homeDir, platform });
  const { args: inputArgs, normalizedInputs } = buildScriptArgvFromInputs(rawInputs, worker?.args_schema, {
    label: worker?.key || "",
  });
  return {
    file: base.file,
    args: [...base.args, ...inputArgs],
    normalizedInputs,
  };
}

function formatScriptJsonSummary(parsed) {
  const sum = parsed.summary;
  if (typeof sum === "string" && sum.trim()) return sum.trim().slice(0, 240);
  if (Array.isArray(sum)) {
    const joined = sum.map((x) => String(x ?? "").trim()).filter(Boolean).join("；");
    if (joined) return joined.slice(0, 240);
  }
  return JSON.stringify(parsed).slice(0, 240);
}

// 两态严格解析：
// - json（默认）：必须是顶层 JSON 对象（非 JSON、空输出、null、数组或标量一律 fail，杜绝告警静默漏报），且绝不剥离 summary/result/message/content；
// - text：原样返回文本。
export function parseScriptOutput(stdout, stderr = "", exitCode = 0, { outputMode = "json" } = {}) {
  const mode = normalizeScriptOutputMode(outputMode);
  const rawOut = String(stdout || "").trim();
  const rawErr = String(stderr || "").trim();

  if (exitCode !== 0) {
    const errMsg = rawErr || rawOut || `脚本退出码 ${exitCode}`;
    return {
      isError: true,
      errorMessage: errMsg.slice(0, 2000),
      text: rawOut || rawErr,
      summary: errMsg.slice(0, 240),
      rawJson: null,
      hasJson: false,
    };
  }

  if (mode === "text") {
    const text = rawOut || "(执行完成，无输出文本)";
    return {
      isError: false,
      errorMessage: "",
      text,
      summary: text.slice(0, 240),
      rawJson: null,
      hasJson: false,
    };
  }

  if (!rawOut) {
    return {
      isError: true,
      errorMessage: rawErr ? `脚本未输出 JSON（stderr: ${rawErr.slice(0, 500)}）` : "脚本输出为空，期望 JSON 对象",
      text: rawErr,
      summary: "脚本输出为空",
      rawJson: null,
      hasJson: false,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawOut);
  } catch {
    return {
      isError: true,
      errorMessage: `脚本输出不是合法 JSON 对象: ${rawOut.slice(0, 500)}`,
      text: rawOut,
      summary: "脚本输出不是合法 JSON",
      rawJson: null,
      hasJson: false,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      isError: true,
      errorMessage: `脚本输出顶层必须是 JSON 对象（实际为 ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed}）`,
      text: rawOut,
      summary: "脚本输出顶层不是 JSON 对象",
      rawJson: null,
      hasJson: false,
    };
  }

  // 仅当顶层 JSON 对象存在非空 truthy error 字段时判为失败（error: null / "" 属正常成功响应）。
  const hasErrField =
    typeof parsed.error === "string" ? parsed.error.trim().length > 0 : Boolean(parsed.error);
  const pretty = JSON.stringify(parsed, null, 2);
  if (hasErrField) {
    const errText = typeof parsed.error === "string" ? parsed.error.trim() : JSON.stringify(parsed.error);
    return {
      isError: true,
      errorMessage: errText.slice(0, 2000),
      text: pretty,
      summary: errText.slice(0, 240),
      rawJson: parsed,
      hasJson: true,
    };
  }

  return {
    isError: false,
    errorMessage: "",
    text: pretty,
    summary: formatScriptJsonSummary(parsed),
    rawJson: parsed,
    hasJson: true,
  };
}
