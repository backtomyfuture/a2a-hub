// 本机设备授权、离线暂停与永久撤权内核（Issue #75 A2）。
// 仅在短码配对受控目录（config.json 含 paired=true / hosted=true 或存在 device-grants.json）生效；
// 传统自部署配置目录保持原有行为完全不变。
// 核心安全边界：
// 1. 零工具起步：新配对设备初始无任何授权工具或目录，执行端未授权前一律拒绝（零进程启动）。
// 2. 隔离目录白名单：仅允许本机显式授权的非符号链接目录，执行前实时 lstat + realpath 复核，目录失效或真实路径漂移即拒绝。
// 3. 按中台与设备隔离：绑定 hub_url 与 device_id，跨中台/跨设备禁止复用授权与会话，另一台电脑不受影响。
// 4. 离线可用与永久撤权：离线可随时暂停/恢复；永久撤权立即清空授权、强制禁用 workers.json、清除凭据与会话目录，重连须重新配对并重新授权。
// 5. 不放开不受控执行：拒绝脚本 Worker、shell 注入/包装器与全权限危险参数；磁盘 workers.json 保持受限与默认禁用，旧程序无法当作全权限加载。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  invalidateConfigCache,
  loadConfigJson,
  loadWorkersJson,
  resolveWorkerCliSpec,
  sanitizeSlug,
  saveConfigJson,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
import { mutateWorkersJson } from "./node-config.mjs";
import { parseDirectPosixCommand } from "./proc.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import { parseTrustedFolderPath, validateWorkspaceName } from "./workspace.mjs";

export const DEVICE_GRANTS_VERSION = 1;
export const DEVICE_GRANTS_FILE = "device-grants.json";

export const WORKER_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export const FORBIDDEN_GRANT_PARAM_KEYS = Object.freeze([
  "local_confirmation",
  "localConfirmation",
  "hosted_policy",
  "hostedPolicy",
  "device_grants",
  "deviceGrants",
  "bypass_local_policy",
  "bypassLocalPolicy",
  "bypass_local_grants",
  "bypassLocalGrants",
  "bypass_sandbox",
  "bypassSandbox",
  "sandbox_override",
  "sandboxOverride",
]);

export const DEVICE_CANCELLATION_NOTICE = Object.freeze({
  zh: "停用或撤权会立即阻止新任务、关闭轮询连接并向正在运行的本机子进程发送中止信号；但外部进程已经完成的本地修改或外部网络副作用无法自动回滚。",
  en: "Disabling or revoking immediately blocks new tasks, closes polling, and signals active local subprocesses to stop; any local edits or external side effects already executed cannot be automatically rolled back.",
});

// 供受控模式扫描本机 CLI 时使用的保守受限命令模板（A3 再扩展完整档位与本机确认流）。
export const CONTROLLED_CLI_TEMPLATES = Object.freeze({
  codex: Object.freeze({
    specKey: "codex",
    label: "Codex CLI",
    outputMode: "jsonl",
    modelFlag: "-m",
    command: "{bin} exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    summaryZh: "Codex CLI 受限只读模式（仅限本机已授权隔离目录，禁全权限标志）",
    summaryEn: "Codex CLI restricted read-only mode (authorized isolated directory only, no full-permission flags)",
  }),
  claude: Object.freeze({
    specKey: "claude",
    label: "Claude Code",
    outputMode: "jsonl",
    modelFlag: "--model",
    command: '{bin} -p --output-format stream-json --verbose --permission-mode plan --tools "" {model_args} {thinking_args} {schema_args}',
    summaryZh: 'Claude Code 严格只读无工具模式（--permission-mode plan --tools ""）',
    summaryEn: 'Claude Code strict read-only no-tools mode (--permission-mode plan --tools "")',
  }),
});

const FORBIDDEN_WRAPPER_BASES = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "powershell", "pwsh",
  "env", "npx", "bunx", "npm", "pnpm", "yarn", "pnpx", "bun", "deno",
  "command", "exec", "eval", "nohup", "timeout", "sudo", "su", "doas",
  "xargs", "nice", "stdbuf", "time", "source", ".",
]);

const FORBIDDEN_PERMISSION_MODES = new Set([
  "bypasspermissions",
  "acceptedits",
  "dontask",
  "auto",
]);

const FORBIDDEN_CODEX_CONFIG_RE = /(?:sandbox_mode|sandbox|approval_policy|ask_for_approval)/i;
const PLACEHOLDER_TOKEN_RE = /(^|[\s='"])\{(bin|session|prompt_file|prompt|model|model_args|thinking_args|schema_args|cwd)\}(?=$|[\s'"])/g;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NODE_SAFE_FLAGS = new Set(["--no-warnings", "--no-deprecation"]);

const WIN_UNQUOTED_META_RE = /[|&;><$`*?(){}\[\]\n\r#~!%^]/;
const WIN_DQUOTE_META_RE = /[$`!\n\r%^]/;
const WIN_SQUOTE_META_RE = /[|&;><%^\n\r]/;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:$/;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WIN_POSIX_ABS_PATH_RE = /^\/(?!\/)[A-Za-z0-9._/+-]+$/;
const WIN_SIMPLE_BIN_RE = /^[A-Za-z0-9._+-]+$/;

const SENSITIVE_HOME_SUBDIRS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".a2a-hub",
  ".a2a-hub-paired",
]);

const SENSITIVE_POSIX_PREFIXES = [
  "/etc",
  "/private/etc",
  "/var",
  "/private/var",
  "/usr",
  "/System",
  "/Library",
  "/bin",
  "/sbin",
];

// 进程内按规范化 configDir 隔离的变更监听器，让同进程 DeviceDaemon 瞬间感知暂停、恢复或撤权。
const grantChangeListeners = new Map();

function normalizeConfigDirKey(configDir) {
  return path.resolve(String(configDir || ""));
}

export function onDeviceGrantsChanged(configDir, listener) {
  if (!configDir || typeof listener !== "function") return () => {};
  const key = normalizeConfigDirKey(configDir);
  let set = grantChangeListeners.get(key);
  if (!set) {
    set = new Set();
    grantChangeListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const bucket = grantChangeListeners.get(key);
    if (!bucket) return;
    bucket.delete(listener);
    if (bucket.size === 0) grantChangeListeners.delete(key);
  };
}

function emitDeviceGrantsChanged(configDir, event) {
  const key = normalizeConfigDirKey(configDir);
  const bucket = grantChangeListeners.get(key);
  if (!bucket || bucket.size === 0) return;
  for (const fn of [...bucket]) {
    try {
      fn(event);
    } catch {}
  }
}

function makeGrantError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

export function normalizeGrantHubUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s.includes("://") ? s : `https://${s}`);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "").toLowerCase();
  } catch {
    return s.replace(/\/+$/, "").toLowerCase();
  }
}

export function grantHubFingerprint(hubUrl) {
  const norm = normalizeGrantHubUrl(hubUrl);
  return crypto.createHash("sha256").update(norm || "empty-hub").digest("hex").slice(0, 16);
}

export function buildGrantSessionContextKey(hubUrl, deviceId, contextId) {
  const ctx = String(contextId || "").trim();
  if (!ctx) return "";
  const devSlug = sanitizeSlug(deviceId || "device", "device");
  return `grant:${grantHubFingerprint(hubUrl)}:${devSlug}:${ctx}`;
}

export function deviceGrantsPath(configDir) {
  return path.join(String(configDir || ""), DEVICE_GRANTS_FILE);
}

// 仅当 config.json 显式标记 paired=true / hosted=true 或存在 device-grants.json 时进入本机授权受控模式；
// 传统自部署配置返回 false，100% 保持既有行为。
export function isPairedGrantDevice(configDir, { cfg = null, fsImpl = fs } = {}) {
  if (cfg && typeof cfg === "object" && (cfg.paired === true || cfg.hosted === true)) return true;
  if (!configDir) return false;
  try {
    const loaded = cfg || loadConfigJson(configDir);
    if (loaded && (loaded.paired === true || loaded.hosted === true)) return true;
  } catch {}
  try {
    const p = deviceGrantsPath(configDir);
    if (fsImpl.existsSync(p)) {
      // 文件存在即视为受控目录（即便损坏或删除 paired 字段也 fail-closed，防降级回全权限）
      return true;
    }
  } catch {}
  return false;
}

export function findForbiddenGrantParamKeys(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return [];
  const found = [];
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_GRANT_PARAM_KEYS.includes(key)) {
      found.push(key);
    }
  }
  return found;
}

function stripBaseExeLower(tok) {
  const base = String(tok || "").split(/[\\/]/).pop() || "";
  const lower = base.replace(/\.(?:exe|cmd|bat|ps1|mjs|cjs|js|ts|mts|cts)$/i, "").toLowerCase();
  return lower === "claude-code" ? "claude" : lower;
}

function makeUniqueSentinel(raw, label) {
  let token = `__AH_GRANT_${label}__`;
  while (raw.includes(token)) token += "_X";
  return token;
}

function parseStrictWindowsCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return null;
  const parts = [];
  let current = "";
  let hasToken = false;
  let inQuotes = false;
  let quoteChar = "";
  let tokenInWinPath = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inQuotes) {
      if (ch === " " || ch === "\t") {
        if (hasToken || current.length > 0) {
          parts.push(current);
          current = "";
          hasToken = false;
        }
        tokenInWinPath = false;
        continue;
      }
      if (/\s/.test(ch)) return null;
      if (ch === "'" || ch === '"') {
        inQuotes = true;
        quoteChar = ch;
        hasToken = true;
        continue;
      }
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (!next || /\s/.test(next) || next === "'" || next === '"') return null;
        if (tokenInWinPath) {
          if (next === "\\") return null;
          current += ch;
          hasToken = true;
          continue;
        }
        const seg = current.slice(current.lastIndexOf("=") + 1);
        if (WIN_DRIVE_PREFIX_RE.test(seg)) {
          if (next === "\\") return null;
          tokenInWinPath = true;
          current += ch;
          hasToken = true;
          continue;
        }
        return null;
      }
      if (WIN_UNQUOTED_META_RE.test(ch)) return null;
      if (ch === "=") tokenInWinPath = false;
      current += ch;
      hasToken = true;
    } else if (quoteChar === "'") {
      if (ch === "'") {
        inQuotes = false;
        quoteChar = "";
        continue;
      }
      if (WIN_SQUOTE_META_RE.test(ch)) return null;
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (next === "'" || next === '"' || next === "\\") return null;
      }
      current += ch;
    } else {
      if (ch === '"') {
        inQuotes = false;
        quoteChar = "";
        continue;
      }
      if (WIN_DQUOTE_META_RE.test(ch)) return null;
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (next === '"' || next === "\\") return null;
      }
      current += ch;
    }
  }
  if (inQuotes) return null;
  if (hasToken || current.length > 0) parts.push(current);
  if (!parts.length) return null;
  const bin = parts[0];
  if (!bin || bin.startsWith("~") || ENV_ASSIGN_RE.test(bin)) return null;
  if (!WIN_DRIVE_PATH_RE.test(bin) && !WIN_POSIX_ABS_PATH_RE.test(bin) && !WIN_SIMPLE_BIN_RE.test(bin)) return null;
  return { file: bin, args: parts.slice(1) };
}

function isScriptLikeWorker(worker) {
  if (!worker || typeof worker !== "object") return false;
  if (isScriptWorker(worker)) return true;
  return String(worker.type || "").trim().toLowerCase() === "script";
}

function normalizeCliSpecKey(worker) {
  if (!worker || typeof worker !== "object") return "";
  if (isScriptLikeWorker(worker)) return "";
  const spec = resolveWorkerCliSpec(worker);
  const raw = String(spec?.key || worker.platform || worker.preset || worker.key || "").trim().toLowerCase();
  if (raw === "claude-code" || raw === "claude") return "claude";
  if (raw === "codex") return "codex";
  return raw;
}

// 校验受控模式下的命令安全性：拒绝壳注入、壳包装器与全权限/跳过审批标志，避免放开不受控执行。
export function validateGrantCommandString(command, { platform = process.platform, isRendered = false } = {}) {
  const raw = String(command || "").trim();
  if (!raw || /[\r\n\0]/.test(raw)) {
    return { ok: false, code: "empty_or_invalid_command", message: "执行命令为空或包含非法控制字符" };
  }

  let binSentinel = "";
  let argSentinel = "";
  let parseInput = raw;
  if (!isRendered) {
    binSentinel = makeUniqueSentinel(raw, "BIN");
    argSentinel = makeUniqueSentinel(raw, "ARG");
    parseInput = raw.replace(PLACEHOLDER_TOKEN_RE, (_m, prefix, name) =>
      `${prefix}${name === "bin" ? binSentinel : argSentinel}`
    );
  }

  const parsed = platform === "win32"
    ? parseStrictWindowsCommand(parseInput)
    : parseDirectPosixCommand(parseInput);
  if (!parsed) {
    return { ok: false, code: "unsafe_command_forbidden", message: "命令包含禁止的 Shell 元字符或无法零壳直跑" };
  }

  const exeTok = String(parsed.file || "");
  const args = parsed.args;
  if (!exeTok || (argSentinel && exeTok === argSentinel)) {
    return { ok: false, code: "unsafe_command_forbidden", message: "命令缺少合法可执行程序" };
  }

  const isBinPlaceholder = Boolean(binSentinel && exeTok === binSentinel);
  const exeBase = isBinPlaceholder ? "" : stripBaseExeLower(exeTok);
  if (exeBase && FORBIDDEN_WRAPPER_BASES.has(exeBase)) {
    return { ok: false, code: "unsafe_command_forbidden", message: `禁止通过壳或包装器执行受控工具: ${exeBase}` };
  }

  let argsStartIdx = 0;
  if (exeBase === "node") {
    let scriptIdx = -1;
    for (let j = 0; j < args.length; j += 1) {
      const a = String(args[j] ?? "");
      if (a.startsWith("-")) {
        if (!NODE_SAFE_FLAGS.has(a)) {
          return { ok: false, code: "unsafe_command_forbidden", message: `禁止的 Node 运行参数: ${a}` };
        }
        continue;
      }
      scriptIdx = j;
      break;
    }
    if (scriptIdx < 0) {
      return { ok: false, code: "unsafe_command_forbidden", message: "Node 命令缺少目标脚本" };
    }
    const scriptTok = String(args[scriptIdx] ?? "");
    if (!scriptTok || scriptTok.startsWith("-") || ENV_ASSIGN_RE.test(scriptTok) || (argSentinel && scriptTok === argSentinel)) {
      return { ok: false, code: "unsafe_command_forbidden", message: "Node 目标脚本非法" };
    }
    const scriptBase = stripBaseExeLower(scriptTok);
    if (scriptBase === "node" || FORBIDDEN_WRAPPER_BASES.has(scriptBase)) {
      return { ok: false, code: "unsafe_command_forbidden", message: "禁止通过 Node 包装壳执行" };
    }
    argsStartIdx = scriptIdx + 1;
  }

  for (let i = argsStartIdx; i < args.length; i += 1) {
    const tok = String(args[i] ?? "");
    const eqIdx = tok.indexOf("=");
    const flag = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    const flagLower = flag.toLowerCase();
    const hasInline = eqIdx >= 0;
    const inlineVal = hasInline ? tok.slice(eqIdx + 1) : "";

    if (
      (flagLower.startsWith("--") && flagLower.includes("dangerously")) ||
      flagLower === "--yolo" ||
      flagLower === "--full-auto" ||
      flagLower === "--auto" ||
      flagLower === "--allow-all"
    ) {
      return { ok: false, code: "full_permission_command_forbidden", message: `受控模式禁止全权限参数: ${flag}` };
    }

    if (flagLower === "--allowedtools" || flagLower === "--allowed-tools") {
      return { ok: false, code: "full_permission_command_forbidden", message: `受控模式禁止放宽工具白名单: ${flag}` };
    }

    if (flagLower === "--config" || flag === "-c" || (flag.startsWith("-c") && !flag.startsWith("--") && flag.length > 2)) {
      let val;
      if (flag.startsWith("-c") && !flag.startsWith("--") && flag.length > 2) {
        val = tok.slice(2);
      } else if (hasInline) {
        val = inlineVal;
      } else if (i + 1 < args.length) {
        val = String(args[i + 1] ?? "");
        i += 1;
      } else {
        val = "";
      }
      if (FORBIDDEN_CODEX_CONFIG_RE.test(val)) {
        return { ok: false, code: "full_permission_command_forbidden", message: "禁止通过 --config/-c 覆盖沙箱或审批策略" };
      }
      continue;
    }

    if (flagLower === "--ask-for-approval" || flagLower === "-a") {
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) return { ok: false, code: "unsafe_command_forbidden", message: "缺少审批参数值" };
        val = String(args[i + 1] ?? "");
        i += 1;
      }
      if (val.trim().toLowerCase() === "never") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 --ask-for-approval never" };
      }
      continue;
    }
    if (flagLower.startsWith("-a") && !flagLower.startsWith("--") && flagLower.length > 2) {
      if (tok.slice(2).trim().toLowerCase() === "never") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 -a never" };
      }
      continue;
    }

    if (flagLower === "--permission-mode") {
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) return { ok: false, code: "unsafe_command_forbidden", message: "缺少 permission-mode 参数值" };
        val = String(args[i + 1] ?? "");
        i += 1;
      }
      if (FORBIDDEN_PERMISSION_MODES.has(val.trim().toLowerCase())) {
        return { ok: false, code: "full_permission_command_forbidden", message: `受控模式禁止 permission-mode=${val}` };
      }
      continue;
    }

    if (flagLower === "--sandbox" || flagLower === "-s") {
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) return { ok: false, code: "unsafe_command_forbidden", message: "缺少 --sandbox 参数值" };
        val = String(args[i + 1] ?? "");
        i += 1;
      }
      if (val.trim().toLowerCase() === "danger-full-access") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 --sandbox danger-full-access" };
      }
      continue;
    }
    if (flagLower.startsWith("-s") && !flagLower.startsWith("--") && flagLower.length > 2) {
      if (tok.slice(2).trim().toLowerCase() === "danger-full-access") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 -s danger-full-access" };
      }
    }
  }

  return { ok: true };
}

export function validateGrantWorkerCommand(worker, { platform = process.platform } = {}) {
  if (!worker || typeof worker !== "object") {
    return { ok: false, code: "invalid_worker", message: "Worker 配置无效" };
  }
  if (isScriptLikeWorker(worker)) {
    return { ok: false, code: "script_worker_forbidden", message: "配对受控模式当前不开放脚本 Worker" };
  }
  const cmdCheck = validateGrantCommandString(worker.command, { platform, isRendered: false });
  if (!cmdCheck.ok) return cmdCheck;

  if (worker.resume_command && String(worker.resume_command).trim()) {
    const resumeCheck = validateGrantCommandString(worker.resume_command, { platform, isRendered: false });
    if (!resumeCheck.ok) {
      return {
        ok: false,
        code: resumeCheck.code,
        message: `续聊命令未通过受控安全校验: ${resumeCheck.message}`,
      };
    }
  }
  return { ok: true };
}

function extractLeadingBinToken(rawCommand) {
  const parsed = parseDirectPosixCommand(String(rawCommand || "").trim());
  if (parsed?.file) {
    const exeBase = stripBaseExeLower(parsed.file);
    if (exeBase === "node" && parsed.args.length > 0 && !String(parsed.args[0]).startsWith("-")) {
      const f = /\s/.test(parsed.file) ? `"${parsed.file.replace(/"/g, '\\"')}"` : parsed.file;
      const s = /\s/.test(parsed.args[0]) ? `"${parsed.args[0].replace(/"/g, '\\"')}"` : parsed.args[0];
      return `${f} ${s}`;
    }
    return parsed.file;
  }
  const first = String(rawCommand || "").trim().split(/\s+/)[0] || "";
  return first.replace(/^['"]|['"]$/g, "");
}

function formatBinToken(binToken) {
  const s = String(binToken || "").trim();
  if (!s) return "";
  const parsed = parseDirectPosixCommand(s);
  if (parsed && stripBaseExeLower(parsed.file) === "node" && parsed.args.length === 1) {
    const f = /\s/.test(parsed.file) ? `"${parsed.file.replace(/"/g, '\\"')}"` : parsed.file;
    const sc = /\s/.test(parsed.args[0]) ? `"${parsed.args[0].replace(/"/g, '\\"')}"` : parsed.args[0];
    return `${f} ${sc}`;
  }
  return /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

// 扫描本机 CLI 时，为配对受控目录构造「全部禁用 + 安全受限命令」的本地条目，绝不写入全权限标志。
export function buildControlledDiscoveredWorkers(discovered = []) {
  const list = Array.isArray(discovered) ? discovered : [];
  const workers = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || typeof item !== "object" || !item.key) continue;
    if (isScriptLikeWorker(item)) continue;
    const key = String(item.key).trim();
    if (!key || !WORKER_KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);

    const specKey = normalizeCliSpecKey(item);
    const tpl = CONTROLLED_CLI_TEMPLATES[specKey] || null;
    const binToken = extractLeadingBinToken(item.command) || key;

    if (tpl) {
      const restrictedCmd = tpl.command.replace(/\{bin\}/g, formatBinToken(binToken));
      workers.push({
        key,
        name: String(item.name || tpl.label || key),
        platform: String(item.platform || tpl.specKey),
        summary: String(item.summary || tpl.summaryZh),
        tools: Array.isArray(item.tools) ? [...item.tools] : [],
        command: restrictedCmd,
        resume_command: "",
        output_mode: tpl.outputMode,
        model_flag: String(item.model_flag || tpl.modelFlag),
        timeout_sec: Number(item.timeout_sec) || 600,
        save_transcript_excerpts: false,
        workspace_root: "",
        enabled: false,
        grant_managed: true,
      });
    } else {
      const rawCheck = validateGrantCommandString(item.command);
      workers.push({
        key,
        name: String(item.name || key),
        platform: String(item.platform || key),
        summary: String(item.summary || ""),
        tools: Array.isArray(item.tools) ? [...item.tools] : [],
        command: rawCheck.ok ? String(item.command) : "",
        resume_command: "",
        ...(item.output_mode ? { output_mode: String(item.output_mode) } : {}),
        ...(item.model_flag ? { model_flag: String(item.model_flag) } : {}),
        timeout_sec: Number(item.timeout_sec) || 600,
        save_transcript_excerpts: false,
        workspace_root: "",
        enabled: false,
        grant_managed: true,
        ...(rawCheck.ok ? {} : { grant_command_blocked_reason: rawCheck.code }),
      });
    }
  }
  return workers;
}

function isSameOrChildPath(parentReal, candidateReal, pApi = path) {
  const rel = pApi.relative(parentReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !pApi.isAbsolute(rel));
}

function safeRealpathLocal(p, fsImpl = fs) {
  return fsImpl.realpathSync(p);
}

// 严格校验隔离目录：绝对路径或 ~/、存在且为目录、非符号链接、禁止根/主目录/敏感目录/配置目录重叠。
export function validateGrantWorkspacePath(
  rawPath,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  const pApi = path;
  const parsed = parseTrustedFolderPath(rawPath, { homeDir, platform, pApi });
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code || "invalid_path",
      message: "目录路径格式不合法（必须是绝对路径或 ~/，且禁止 .. 与环境变量）",
    };
  }
  const configuredPath = parsed.configuredPath;
  let lst;
  try {
    lst = fsImpl.lstatSync(configuredPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { ok: false, code: "path_not_found", message: `授权目录不存在: ${configuredPath}` };
    }
    return { ok: false, code: "path_inaccessible", message: `无法访问授权目录: ${configuredPath}` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, code: "trailing_symlink_forbidden", message: "授权目录不能是符号链接" };
  }
  if (!lst.isDirectory()) {
    return { ok: false, code: "path_not_directory", message: "目标路径不是目录" };
  }

  let realPath;
  try {
    realPath = safeRealpathLocal(configuredPath, fsImpl);
  } catch {
    return { ok: false, code: "path_realpath_failed", message: "无法解析授权目录真实路径" };
  }

  const isFsRoot = (p) => pApi.parse(p).root === p;
  if (isFsRoot(configuredPath) || isFsRoot(realPath)) {
    return { ok: false, code: "root_forbidden", message: "不能授权文件系统根目录" };
  }

  if (homeDir) {
    let realHome = "";
    try {
      realHome = safeRealpathLocal(homeDir, fsImpl);
    } catch {
      realHome = pApi.resolve(homeDir);
    }
    const homes = new Set([pApi.resolve(homeDir), realHome]);
    if (homes.has(configuredPath) || homes.has(realPath)) {
      return { ok: false, code: "home_forbidden", message: "不能授权整个用户主目录，请指定独立的项目子目录" };
    }
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      const sensitivePath = pApi.join(realHome, sub);
      if (isSameOrChildPath(sensitivePath, realPath, pApi)) {
        return { ok: false, code: "sensitive_dir_forbidden", message: `禁止授权敏感凭据目录: ${sub}` };
      }
    }
  }

  if (configDir) {
    let realCfg = "";
    try {
      realCfg = safeRealpathLocal(configDir, fsImpl);
    } catch {
      realCfg = pApi.resolve(configDir);
    }
    if (isSameOrChildPath(realCfg, realPath, pApi) || isSameOrChildPath(realPath, realCfg, pApi)) {
      return { ok: false, code: "config_dir_overlap_forbidden", message: "授权目录不能与 a2a-hub 配置目录重叠或包含配置目录" };
    }
  }

  if (platform !== "win32") {
    for (const prefix of SENSITIVE_POSIX_PREFIXES) {
      if (realPath === prefix || realPath.startsWith(`${prefix}/`)) {
        // macOS 临时目录位于 /private/var/folders/，放行以便隔离目录与测试使用
        if (realPath.startsWith("/var/folders/") || realPath.startsWith("/private/var/folders/")) {
          continue;
        }
        return { ok: false, code: "sensitive_dir_forbidden", message: `禁止授权系统敏感目录: ${prefix}` };
      }
    }
  }

  return { ok: true, configuredPath, realPath };
}

export function createEmptyDeviceGrants({
  hubUrl = "",
  deviceId = "",
  now = Date.now(),
} = {}) {
  return {
    version: DEVICE_GRANTS_VERSION,
    hub_url: normalizeGrantHubUrl(hubUrl),
    device_id: String(deviceId || "").trim(),
    disabled: false,
    disabled_at: null,
    disabled_reason: "",
    revoked: false,
    revoked_at: null,
    revoked_by: "",
    revoked_reason: "",
    grants: {},
    updated_at: now,
  };
}

function makeFailClosedGrants(configDir, reason = "grants_corrupted") {
  return {
    ...createEmptyDeviceGrants({}),
    disabled: true,
    disabled_reason: reason,
    corrupted: true,
    config_dir: configDir,
  };
}

function normalizeLoadedGrantsMap(rawGrants) {
  if (!rawGrants || typeof rawGrants !== "object" || Array.isArray(rawGrants)) {
    return null;
  }
  const normalized = {};
  for (const [wk, entry] of Object.entries(rawGrants)) {
    if (!WORKER_KEY_RE.test(wk)) return null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const rawWs = entry.workspaces;
    if (!rawWs || typeof rawWs !== "object" || Array.isArray(rawWs)) return null;
    const cleanWs = {};
    for (const [wsName, wsEntry] of Object.entries(rawWs)) {
      let safeName = "";
      try {
        safeName = validateWorkspaceName(wsName);
      } catch {
        return null;
      }
      if (!safeName || !wsEntry || typeof wsEntry !== "object" || Array.isArray(wsEntry)) return null;
      const wsPath = String(wsEntry.path || "").trim();
      const wsReal = String(wsEntry.real_path || "").trim();
      if (!wsPath || !wsReal) return null;
      cleanWs[safeName] = {
        name: safeName,
        path: wsPath,
        real_path: wsReal,
        granted_at: Number(wsEntry.granted_at) || 0,
      };
    }
    const workspaceNames = Object.keys(cleanWs).sort();
    if (workspaceNames.length === 0) continue;
    normalized[wk] = {
      worker_key: wk,
      enabled: entry.enabled !== false,
      workspaces: cleanWs,
      workspace_names: workspaceNames,
      granted_at: Number(entry.granted_at) || 0,
      updated_at: Number(entry.updated_at) || Number(entry.granted_at) || 0,
    };
  }
  return normalized;
}

function resolveBindingFromConfig(configDir) {
  try {
    const cfg = loadConfigJson(configDir) || {};
    return {
      paired: Boolean(cfg.paired === true || cfg.hosted === true),
      hubUrl: normalizeGrantHubUrl(cfg.hubUrl || ""),
      deviceId: String(cfg.deviceId || "").trim(),
    };
  } catch {
    return { paired: false, hubUrl: "", deviceId: "" };
  }
}

export function loadDeviceGrants(configDir, { fsImpl = fs } = {}) {
  const file = deviceGrantsPath(configDir);
  if (!fsImpl.existsSync(file)) {
    const binding = resolveBindingFromConfig(configDir);
    return {
      ...createEmptyDeviceGrants({ hubUrl: binding.hubUrl, deviceId: binding.deviceId, now: 0 }),
      exists: false,
      paired: binding.paired,
      corrupted: false,
    };
  }
  try {
    const st = fsImpl.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      return makeFailClosedGrants(configDir, "grants_symlink_forbidden");
    }
    const raw = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Number(raw.version) !== DEVICE_GRANTS_VERSION
    ) {
      return makeFailClosedGrants(configDir, "grants_invalid_schema");
    }
    const grants = normalizeLoadedGrantsMap(raw.grants ?? {});
    if (grants === null) {
      return makeFailClosedGrants(configDir, "grants_invalid_schema");
    }
    const binding = resolveBindingFromConfig(configDir);
    return {
      version: DEVICE_GRANTS_VERSION,
      exists: true,
      paired: true,
      corrupted: false,
      hub_url: normalizeGrantHubUrl(raw.hub_url || binding.hubUrl),
      device_id: String(raw.device_id || binding.deviceId || "").trim(),
      disabled: Boolean(raw.disabled || raw.revoked),
      disabled_at: raw.disabled_at ?? null,
      disabled_reason: String(raw.disabled_reason || ""),
      revoked: Boolean(raw.revoked),
      revoked_at: raw.revoked_at ?? null,
      revoked_by: String(raw.revoked_by || ""),
      revoked_reason: String(raw.revoked_reason || ""),
      grants,
      updated_at: Number(raw.updated_at) || 0,
    };
  } catch {
    return makeFailClosedGrants(configDir, "grants_parse_failed");
  }
}

export function saveDeviceGrants(configDir, state, { fsImpl = fs, eventType = "updated" } = {}) {
  fsImpl.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const grantsInput = state?.grants && typeof state.grants === "object" && !Array.isArray(state.grants)
    ? state.grants
    : {};
  const cleanGrants = normalizeLoadedGrantsMap(grantsInput) || {};
  const now = Date.now();
  const next = {
    version: DEVICE_GRANTS_VERSION,
    hub_url: normalizeGrantHubUrl(state?.hub_url || ""),
    device_id: String(state?.device_id || "").trim(),
    disabled: Boolean(state?.disabled || state?.revoked),
    disabled_at: state?.disabled_at ?? null,
    disabled_reason: String(state?.disabled_reason || ""),
    revoked: Boolean(state?.revoked),
    revoked_at: state?.revoked_at ?? null,
    revoked_by: String(state?.revoked_by || ""),
    revoked_reason: String(state?.revoked_reason || ""),
    grants: cleanGrants,
    updated_at: now,
  };
  writeJsonAtomic(deviceGrantsPath(configDir), next, 0o600, { fsImpl });
  emitDeviceGrantsChanged(configDir, { type: eventType, state: next });
  return next;
}

export function clearDeviceSessionsDir(configDir, { fsImpl = fs } = {}) {
  const sessDir = path.join(String(configDir || ""), "sessions");
  try {
    if (fsImpl.existsSync(sessDir)) {
      fsImpl.rmSync(sessDir, { recursive: true, force: true });
    }
  } catch {}
}

function wipeDeviceCredentials(configDir, { fsImpl = fs } = {}) {
  try {
    writeLockedAppEnvVars(configDir, { AH_API_TOKEN: null }, { fsImpl });
  } catch {}
  try {
    const cfgPath = path.join(String(configDir || ""), "config.json");
    if (fsImpl.existsSync(cfgPath)) {
      const cfg = loadConfigJson(configDir);
      if (cfg && typeof cfg === "object") {
        let changed = false;
        if (Object.prototype.hasOwnProperty.call(cfg, "deviceToken")) {
          delete cfg.deviceToken;
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(cfg, "token")) {
          delete cfg.token;
          changed = true;
        }
        if (changed) {
          saveConfigJson(configDir, cfg);
        }
      }
    }
  } catch {}
  invalidateConfigCache(configDir);
}

function disableAllWorkersInDiskFile(configDir, { fsImpl = fs } = {}) {
  try {
    const workersPath = path.join(String(configDir || ""), "workers.json");
    if (!fsImpl.existsSync(workersPath)) return;
    mutateWorkersJson(
      configDir,
      (workers) =>
        workers.map((w) =>
          w && typeof w === "object"
            ? { ...w, enabled: false, workspace_root: "", save_transcript_excerpts: false }
            : w
        ),
      { fsImpl }
    );
  } catch {}
}

// 初始化或重置配对设备授权状态（在配对落盘或重新配对时调用）：
// 始终以零授权起步；若切换中台或曾撤权，自动清空旧会话目录。
export function initDeviceGrants(
  configDir,
  { hubUrl = "", deviceId = "", reset = true, clearSessions = true, fsImpl = fs } = {}
) {
  fsImpl.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const prev = fsImpl.existsSync(deviceGrantsPath(configDir))
    ? loadDeviceGrants(configDir, { fsImpl })
    : null;
  const normHub = normalizeGrantHubUrl(hubUrl);
  const cleanDev = String(deviceId || "").trim();
  const bindingChanged = Boolean(
    prev && !prev.corrupted && ((prev.hub_url && normHub && prev.hub_url !== normHub) || (prev.device_id && cleanDev && prev.device_id !== cleanDev))
  );
  if (clearSessions || bindingChanged || prev?.revoked) {
    clearDeviceSessionsDir(configDir, { fsImpl });
  }
  if (reset || !prev || prev.corrupted || prev.revoked || bindingChanged) {
    const fresh = createEmptyDeviceGrants({ hubUrl: normHub, deviceId: cleanDev });
    return saveDeviceGrants(configDir, fresh, { fsImpl, eventType: "init" });
  }
  const merged = {
    ...prev,
    hub_url: normHub || prev.hub_url,
    device_id: cleanDev || prev.device_id,
    disabled: false,
    disabled_at: null,
    disabled_reason: "",
    revoked: false,
    revoked_at: null,
    revoked_by: "",
    revoked_reason: "",
  };
  return saveDeviceGrants(configDir, merged, { fsImpl, eventType: "init" });
}

function buildWorkspacesSummary(grantsMap) {
  const summary = {};
  for (const [workerKey, grant] of Object.entries(grantsMap || {})) {
    if (!grant || typeof grant !== "object") continue;
    for (const [wsName, ws] of Object.entries(grant.workspaces || {})) {
      if (!summary[wsName]) {
        summary[wsName] = {
          name: wsName,
          path: ws.path,
          real_path: ws.real_path,
          workers: [workerKey],
        };
      } else if (!summary[wsName].workers.includes(workerKey)) {
        summary[wsName].workers.push(workerKey);
        summary[wsName].workers.sort();
      }
    }
  }
  return summary;
}

// 约定导出 1：读取本机授权脱敏视图（含 disabled / revoked / grants 按 workerKey 索引）。
export function getDeviceGrants(configDir, { fsImpl = fs } = {}) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  const grantsView = {};
  for (const [wk, entry] of Object.entries(state.grants || {})) {
    const wsCopy = {};
    for (const [wsName, ws] of Object.entries(entry.workspaces || {})) {
      wsCopy[wsName] = {
        name: ws.name,
        path: ws.path,
        real_path: ws.real_path,
        granted_at: ws.granted_at,
      };
    }
    grantsView[wk] = {
      worker_key: wk,
      enabled: entry.enabled !== false,
      workspaces: wsCopy,
      workspace_names: Object.keys(wsCopy).sort(),
      granted_at: entry.granted_at,
      updated_at: entry.updated_at,
    };
  }
  return {
    version: DEVICE_GRANTS_VERSION,
    paired: Boolean(state.paired || state.exists),
    corrupted: Boolean(state.corrupted),
    hub_url: state.hub_url || "",
    device_id: state.device_id || "",
    disabled: Boolean(state.disabled),
    disabled_at: state.disabled_at ?? null,
    disabled_reason: state.disabled_reason || "",
    revoked: Boolean(state.revoked),
    revoked_at: state.revoked_at ?? null,
    revoked_by: state.revoked_by || "",
    revoked_reason: state.revoked_reason || "",
    grants: grantsView,
    workspaces: buildWorkspacesSummary(grantsView),
    updated_at: state.updated_at || 0,
    cancellation_notice: DEVICE_CANCELLATION_NOTICE,
  };
}

// 约定导出 2：本机显式授权单个工具访问指定隔离目录。
export function grantDeviceWorker(
  configDir,
  { workerKey, workspaceName, path: rawPath } = {},
  { homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  if (!configDir) {
    throw makeGrantError("配置目录不能为空", "invalid_config_dir", 400);
  }
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (state.corrupted) {
    throw makeGrantError("本机授权文件已损坏或不可信，拒绝修改（请修复或重新配对）", state.disabled_reason || "grants_corrupted", 400);
  }
  if (state.revoked) {
    throw makeGrantError("该设备已被永久撤权，禁止授权工具，请重新配对后再授权", "device_revoked_repair_required", 409);
  }

  const key = String(workerKey || "").trim();
  if (!key || !WORKER_KEY_RE.test(key)) {
    throw makeGrantError("workerKey 非法（仅允许 1~64 位字母、数字、. _ -）", "invalid_worker_key", 400);
  }

  let safeWorkspaceName = "";
  try {
    safeWorkspaceName = validateWorkspaceName(workspaceName);
  } catch (err) {
    throw makeGrantError(err?.message || "工作区名称非法", err?.code || "invalid_workspace", 400);
  }
  if (!safeWorkspaceName) {
    throw makeGrantError("workspaceName 不能为空", "invalid_workspace", 400);
  }

  const pathCheck = validateGrantWorkspacePath(rawPath, {
    configDir,
    homeDir,
    platform,
    fsImpl,
  });
  if (!pathCheck.ok) {
    throw makeGrantError(pathCheck.message, pathCheck.code, 400);
  }

  // 禁止提前给尚未安装的同名工具授权。
  const existingWorker = loadWorkersJson(configDir).find((w) => w?.key === key);
  if (!existingWorker) {
    throw makeGrantError("请先在本机扫描并选择已安装的工具", "grant_worker_not_found", 404);
  }
  const cmdCheck = validateGrantWorkerCommand(existingWorker, { platform });
  if (!cmdCheck.ok) {
    throw makeGrantError(cmdCheck.message, cmdCheck.code, cmdCheck.code === "script_worker_forbidden" ? 403 : 400);
  }
  // 确保持久化到磁盘的 workers.json 仍带有受限保护标记且不以全权限默认开启，防止旧版程序误当作全权限配置加载。
  mutateWorkersJson(
    configDir,
    (workers) =>
      workers.map((w) => {
        if (!w || w.key !== key) return w;
        return {
          ...w,
          enabled: false,
          workspace_root: "",
          save_transcript_excerpts: false,
          grant_managed: true,
        };
      }),
    { fsImpl }
  );

  const now = Date.now();
  const binding = resolveBindingFromConfig(configDir);
  const nextHub = state.hub_url || binding.hubUrl;
  const nextDev = state.device_id || binding.deviceId;
  const prevGrant = state.grants?.[key];
  const nextWorkspaces = {
    ...(prevGrant?.workspaces || {}),
    [safeWorkspaceName]: {
      name: safeWorkspaceName,
      path: pathCheck.configuredPath,
      real_path: pathCheck.realPath,
      granted_at: now,
    },
  };
  const nextGrants = {
    ...(state.grants || {}),
    [key]: {
      worker_key: key,
      enabled: true,
      workspaces: nextWorkspaces,
      workspace_names: Object.keys(nextWorkspaces).sort(),
      granted_at: prevGrant?.granted_at || now,
      updated_at: now,
    },
  };

  saveDeviceGrants(
    configDir,
    {
      ...state,
      hub_url: nextHub,
      device_id: nextDev,
      grants: nextGrants,
    },
    { fsImpl, eventType: "granted" }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 撤销单个 Worker 的全部授权，或撤销该 Worker 下的单个目录授权。
export function revokeDeviceWorkerGrant(
  configDir,
  workerKey,
  { workspaceName = "", fsImpl = fs } = {}
) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (state.corrupted) {
    throw makeGrantError("本机授权文件已损坏或不可信", state.disabled_reason || "grants_corrupted", 400);
  }
  const key = String(workerKey || "").trim();
  if (!key || !state.grants?.[key]) {
    throw makeGrantError(`未找到 Worker 授权: ${workerKey}`, "grant_not_found", 404);
  }

  const nextGrants = structuredClone(state.grants);
  const targetWs = String(workspaceName || "").trim();
  if (targetWs) {
    const safeWs = validateWorkspaceName(targetWs);
    if (!nextGrants[key].workspaces?.[safeWs]) {
      throw makeGrantError(`Worker「${key}」下未找到目录授权「${safeWs}」`, "workspace_grant_not_found", 404);
    }
    delete nextGrants[key].workspaces[safeWs];
    const remaining = Object.keys(nextGrants[key].workspaces).sort();
    if (remaining.length === 0) {
      delete nextGrants[key];
    } else {
      nextGrants[key].workspace_names = remaining;
      nextGrants[key].updated_at = Date.now();
    }
  } else {
    delete nextGrants[key];
  }

  saveDeviceGrants(
    configDir,
    {
      ...state,
      grants: nextGrants,
    },
    { fsImpl, eventType: "grant_removed" }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 约定导出 3：本机离线暂停（断网可用，保留授权、凭据与会话，可恢复）。
export function disableDeviceLocal(
  configDir,
  { reason = "disabled_by_user", fsImpl = fs } = {}
) {
  if (!configDir) {
    throw makeGrantError("配置目录不能为空", "invalid_config_dir", 400);
  }
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (state.corrupted) {
    throw makeGrantError("本机授权文件已损坏或不可信", state.disabled_reason || "grants_corrupted", 400);
  }
  const binding = resolveBindingFromConfig(configDir);
  saveDeviceGrants(
    configDir,
    {
      ...state,
      hub_url: state.hub_url || binding.hubUrl,
      device_id: state.device_id || binding.deviceId,
      disabled: true,
      disabled_at: Date.now(),
      disabled_reason: String(reason || "disabled_by_user").slice(0, 120),
    },
    { fsImpl, eventType: "disabled" }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 约定导出 4：本机恢复启用（永久撤权后禁止直接恢复，必须重新配对）。
export function enableDeviceLocal(configDir, { fsImpl = fs } = {}) {
  if (!configDir) {
    throw makeGrantError("配置目录不能为空", "invalid_config_dir", 400);
  }
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (state.corrupted) {
    throw makeGrantError("本机授权文件已损坏或不可信", state.disabled_reason || "grants_corrupted", 400);
  }
  if (state.revoked) {
    throw makeGrantError(
      "该设备已被永久撤权，无法直接重新启用，请先通过新配对码重新配对并重新授权",
      "device_revoked_repair_required",
      409
    );
  }
  const binding = resolveBindingFromConfig(configDir);
  saveDeviceGrants(
    configDir,
    {
      ...state,
      hub_url: state.hub_url || binding.hubUrl,
      device_id: state.device_id || binding.deviceId,
      disabled: false,
      disabled_at: null,
      disabled_reason: "",
    },
    { fsImpl, eventType: "enabled" }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 约定导出 5：本机离线永久撤权（清空所有授权、强制禁用 workers.json、清除凭据与会话目录，通知在途执行立即中止）。
export function revokeDeviceLocal(
  configDir,
  { reason = "revoked_locally", wipeCredentials = true, clearSessions = true, fsImpl = fs } = {}
) {
  if (!configDir) {
    throw makeGrantError("配置目录不能为空", "invalid_config_dir", 400);
  }
  const state = loadDeviceGrants(configDir, { fsImpl });
  const binding = resolveBindingFromConfig(configDir);
  const now = Date.now();
  const cleanReason = String(reason || "revoked_locally").slice(0, 120);

  // 即使策略文件原本损坏，本机撤权也应强制覆写为已撤权空授权，确保离线可紧急止损。
  const base = state.corrupted
    ? createEmptyDeviceGrants({ hubUrl: binding.hubUrl, deviceId: binding.deviceId, now })
    : state;

  saveDeviceGrants(
    configDir,
    {
      ...base,
      hub_url: base.hub_url || binding.hubUrl,
      device_id: base.device_id || binding.deviceId,
      revoked: true,
      revoked_at: now,
      revoked_by: "local",
      revoked_reason: cleanReason,
      disabled: true,
      disabled_at: now,
      disabled_reason: cleanReason,
      grants: {},
    },
    { fsImpl, eventType: "revoked" }
  );

  disableAllWorkersInDiskFile(configDir, { fsImpl });

  if (wipeCredentials) {
    wipeDeviceCredentials(configDir, { fsImpl });
  }
  if (clearSessions) {
    clearDeviceSessionsDir(configDir, { fsImpl });
  }

  return {
    ...getDeviceGrants(configDir, { fsImpl }),
    credentials_wiped: Boolean(wipeCredentials),
    sessions_cleared: Boolean(clearSessions),
    cancellation_notice: DEVICE_CANCELLATION_NOTICE,
  };
}

// 服务端撤权（收到 Hub 401/403 或明确撤权错误码时落盘）：标记撤权、清空授权、清凭据与会话。
export function markDeviceRevokedByHub(
  configDir,
  { reason = "revoked_by_hub", wipeCredentials = true, clearSessions = true, fsImpl = fs } = {}
) {
  if (!configDir) return null;
  const state = loadDeviceGrants(configDir, { fsImpl });
  const binding = resolveBindingFromConfig(configDir);
  const now = Date.now();
  const cleanReason = String(reason || "revoked_by_hub").slice(0, 120);
  const base = state.corrupted
    ? createEmptyDeviceGrants({ hubUrl: binding.hubUrl, deviceId: binding.deviceId, now })
    : state;

  const saved = saveDeviceGrants(
    configDir,
    {
      ...base,
      hub_url: base.hub_url || binding.hubUrl,
      device_id: base.device_id || binding.deviceId,
      revoked: true,
      revoked_at: now,
      revoked_by: "hub",
      revoked_reason: cleanReason,
      disabled: true,
      disabled_at: base.disabled_at || now,
      disabled_reason: cleanReason,
      grants: {},
    },
    { fsImpl, eventType: "revoked" }
  );

  disableAllWorkersInDiskFile(configDir, { fsImpl });

  if (wipeCredentials) {
    wipeDeviceCredentials(configDir, { fsImpl });
  }
  if (clearSessions) {
    clearDeviceSessionsDir(configDir, { fsImpl });
  }
  return saved;
}

// 执行期实时复核工作区：必须显式指定、已授权给该 Worker、非符号链接、仍存在为目录，且 realpath 未漂移。
export function resolveGrantedWorkspaceDir(
  state,
  workerKey,
  workspaceName,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  if (!state || state.corrupted) {
    return { ok: false, code: "device_grants_unavailable", message: "本机授权配置不可用或已损坏" };
  }
  if (state.revoked) {
    return { ok: false, code: "device_revoked", message: "该设备已被永久撤权，拒绝执行" };
  }
  if (state.disabled) {
    return { ok: false, code: "device_disabled", message: "该设备已在本机暂停，拒绝执行" };
  }

  const reqName = String(workspaceName || "").trim();
  if (!reqName) {
    return {
      ok: false,
      code: "workspace_required",
      message: "受控配对设备必须显式指定已授权的隔离工作区，禁止使用默认主目录",
    };
  }
  let safeName;
  try {
    safeName = validateWorkspaceName(reqName);
  } catch (err) {
    return { ok: false, code: "invalid_workspace", message: err?.message || "工作区名称非法" };
  }

  const grant = state.grants?.[workerKey];
  if (!grant || grant.enabled === false) {
    return {
      ok: false,
      code: "worker_not_authorized",
      message: `Worker「${workerKey}」尚未在本机显式授权`,
    };
  }
  const wsEntry = grant.workspaces?.[safeName];
  if (!wsEntry || !wsEntry.path || !wsEntry.real_path) {
    return {
      ok: false,
      code: "worker_workspace_not_authorized",
      message: `Worker「${workerKey}」未被授权访问目录「${safeName}」`,
    };
  }

  const live = validateGrantWorkspacePath(wsEntry.path, {
    configDir,
    homeDir,
    platform,
    fsImpl,
  });
  if (!live.ok) {
    return { ok: false, code: live.code, message: `已授权目录校验失败: ${live.message}` };
  }
  if (live.realPath !== wsEntry.real_path) {
    return {
      ok: false,
      code: "workspace_realpath_changed",
      message: `目录「${safeName}」的真实路径已变更，执行前已拒绝（请在本机重新核对并授权）`,
    };
  }
  return { ok: true, name: safeName, path: wsEntry.path, realPath: live.realPath };
}

export function listGrantedWorkspacesForWorker(
  state,
  workerKey,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  if (!state || state.corrupted || state.disabled || state.revoked) return [];
  const grant = state.grants?.[workerKey];
  if (!grant || grant.enabled === false) return [];
  const valid = [];
  for (const name of Object.keys(grant.workspaces || {}).sort()) {
    const res = resolveGrantedWorkspaceDir(state, workerKey, name, {
      configDir,
      homeDir,
      platform,
      fsImpl,
    });
    if (res.ok) valid.push(res.name);
  }
  return valid;
}
