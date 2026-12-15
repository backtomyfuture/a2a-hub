// 固定脚本 Worker（kind="script"）纯内核模块（零外部依赖）。
// 负责：
// 1) 识别 script worker 与归一化精简 args_schema 白名单（仅保留 type/flag/required/default/enum/description）；
// 2) 同步视图脱敏（剥离 flag，不向 Hub/Agent 暴露内部命令行细节）；
// 3) 安全展开未加引号的独立 ~ token，零 shell 构造 argv；
// 4) 严格解析脚本 stdout（json 必须为顶层对象，绝不劫持 summary/result/message/content/status；text 原样文本）。

import os from "node:os";
import path from "node:path";
import { EXEC_CONTROL_KEYS } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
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
  if (String(workerOrAgent.kind || "").trim().toLowerCase() === "script") return true;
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
export function validateScriptInputs(rawInputs, rawArgsSchema, { label = "" } = {}) {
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
  for (const name of schemaKeys) {
    const spec = schema[name];
    if (!isPlainObject(spec)) continue;
    const type = VALID_PARAM_TYPES.has(spec.type) ? spec.type : "string";
    const hasOwn = Object.prototype.hasOwnProperty.call(inputObj, name) && inputObj[name] !== undefined;
    const val = hasOwn ? inputObj[name] : spec.default;

    if (val === undefined || val === null) {
      if (spec.required) {
        throw makeHttpError(`${prefix}缺少必填参数「${name}」`, 400, "missing_script_input");
      }
      continue;
    }
    if (!matchesParamType(val, type)) {
      throw makeHttpError(`${prefix}参数「${name}」类型错误（期望 ${type}）`, 400, "invalid_script_input");
    }
    if (type === "string") {
      if (val.includes("\0")) {
        throw makeHttpError(`${prefix}参数「${name}」禁止包含空字节`, 400, "invalid_script_input");
      }
      if (val.length > MAX_STRING_LEN) {
        throw makeHttpError(`${prefix}参数「${name}」长度超过上限 ${MAX_STRING_LEN}`, 400, "invalid_script_input");
      }
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      throw makeHttpError(
        `${prefix}参数「${name}」取值不在白名单内（可选：${spec.enum.join(", ")}）`,
        400,
        "invalid_script_input"
      );
    }
    normalizedInputs[name] = val;
  }
  return { normalizedInputs, schema };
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
