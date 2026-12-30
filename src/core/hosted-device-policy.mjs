// 托管云个人电脑受限执行策略内核（Issue #75 PR12 / PR13）。
// 仅在 hosted=true 的托管设备配置目录下生效；传统自托管配置目录完全不受影响。
// 核心安全边界：
// 1. 空权限起步：发现的本机工具默认全部禁用，不继承自托管全权限命令，不开放脚本/远程设置/过程摘录。
// 2. 沙箱能力硬门槛：仅开放具备可验证受限沙箱参数的 CLI（Codex read-only/workspace-write、Claude read-only 无工具），其余保持关闭。
// 3. 隔离目录白名单：仅允许本机显式授权的非符号链接隔离目录，执行前实时复核 realpath 一致性。
// 4. 本机确认不可由云端冒充：使用仅存于本机 0600 hosted-local.secret 的 HMAC-SHA256 绑定中台、设备、Worker、任务、执行轮次、目录与实际参数，且单次消费防重试重放。
// 5. 双向撤权与离线停用：支持服务端 401/403 立即停机断连，以及本机断网状态下独立停用、清凭据与清会话。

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
  saveWorkersJson,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
import { parseDirectPosixCommand } from "./proc.mjs";
import { redactSensitiveText } from "./receipt.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import { parseTrustedFolderPath, validateWorkspaceName } from "./workspace.mjs";

export const HOSTED_POLICY_VERSION = 1;
export const HOSTED_POLICY_FILE = "hosted-policy.json";
export const HOSTED_LOCAL_SECRET_FILE = "hosted-local.secret";
export const HOSTED_ACCESS_LEVELS = Object.freeze(["read-only", "workspace-write"]);
export const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;
export const MAX_CONFIRMATION_TTL_MS = 60 * 60 * 1000;
export const MAX_CONSUMED_ROUNDS = 500;
export const MAX_LOCAL_CONFIRMATIONS = 200;
export const MAX_PENDING_CONFIRMATIONS = 100;

export const HOSTED_FORBIDDEN_CLOUD_PARAM_KEYS = Object.freeze([
  "local_confirmation",
  "localConfirmation",
  "hosted_policy",
  "hostedPolicy",
  "bypass_local_policy",
  "bypassLocalPolicy",
  "bypass_sandbox",
  "bypassSandbox",
  "sandbox_override",
  "sandboxOverride",
]);

export const HOSTED_CANCELLATION_NOTICE = Object.freeze({
  zh: "停用或撤权会立即阻止新任务、关闭轮询连接并向正在运行的本机子进程发送中止信号；但外部进程已经完成的本地修改或外部网络副作用无法自动回滚。",
  en: "Disabling or revoking immediately blocks new tasks, closes polling, and signals active local subprocesses to stop; any local edits or external side effects already executed cannot be automatically rolled back.",
});

// 仅内置具备确定性受限沙箱参数的 CLI；无法保证沙箱的工具一律保持关闭。
export const HOSTED_SANDBOX_PROFILES = Object.freeze({
  codex: Object.freeze({
    specKey: "codex",
    label: "Codex CLI",
    supportedAccessLevels: Object.freeze(["read-only", "workspace-write"]),
    defaultAccessLevel: "read-only",
    outputMode: "jsonl",
    templates: Object.freeze({
      "read-only": "{bin} exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      "workspace-write": "{bin} exec --sandbox workspace-write --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    }),
    summaryZh: "Codex CLI 受限沙箱（read-only / workspace-write），仅限已授权隔离目录，禁全权限标志",
    summaryEn: "Codex CLI sandboxed mode (read-only / workspace-write), isolated directory only, no full-permission flags",
  }),
  claude: Object.freeze({
    specKey: "claude",
    label: "Claude Code",
    supportedAccessLevels: Object.freeze(["read-only"]),
    defaultAccessLevel: "read-only",
    outputMode: "jsonl",
    templates: Object.freeze({
      "read-only": '{bin} -p --output-format stream-json --verbose --permission-mode plan --tools "" {model_args} {thinking_args} {schema_args}',
    }),
    summaryZh: 'Claude Code 严格只读无工具模式（--permission-mode plan --tools ""），仅开放只读分析',
    summaryEn: 'Claude Code strict read-only no-tools mode (--permission-mode plan --tools ""), read-only only',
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

function makePolicyError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

export function normalizeHostedHubUrl(rawUrl) {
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

export function hostedHubFingerprint(hubUrl) {
  const norm = normalizeHostedHubUrl(hubUrl);
  return crypto.createHash("sha256").update(norm || "empty-hub").digest("hex").slice(0, 16);
}

export function buildHostedSessionContextKey(hubUrl, contextId) {
  const ctx = String(contextId || "").trim();
  if (!ctx) return "";
  return `hosted:${hostedHubFingerprint(hubUrl)}:${ctx}`;
}

export function deriveHostedDeviceConfigDir({
  hubUrl,
  deviceId = "",
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const baseRoot = String(env?.AH_HOME || "").trim()
    ? path.resolve(String(env.AH_HOME).trim())
    : path.join(homeDir, ".a2a-hub");
  const hubHash = hostedHubFingerprint(hubUrl);
  const devSlug = sanitizeSlug(deviceId || os.hostname(), "device");
  return path.join(baseRoot, "hosted-devices", `${hubHash}-${devSlug}`);
}

export function hostedPolicyPath(configDir) {
  return path.join(String(configDir || ""), HOSTED_POLICY_FILE);
}

export function hostedLocalSecretPath(configDir) {
  return path.join(String(configDir || ""), HOSTED_LOCAL_SECRET_FILE);
}

// 仅当 config.json 显式标记 hosted=true 或存在 hosted-policy.json 时才进入托管受限模式；
// 传统自托管目录返回 false，保持 100% 既有行为不变。
export function isHostedDeviceConfig(configDir, { cfg = null, fsImpl = fs } = {}) {
  if (cfg && typeof cfg === "object" && cfg.hosted === true) return true;
  if (!configDir) return false;
  try {
    const loaded = cfg || loadConfigJson(configDir);
    if (loaded && loaded.hosted === true) return true;
  } catch {}
  try {
    const p = hostedPolicyPath(configDir);
    if (fsImpl.existsSync(p)) {
      // 文件存在即视作托管目录（即便被破坏也 fail-closed，防止删字段降级回全权限模式）
      return true;
    }
  } catch {}
  return false;
}

// 禁止托管模式覆盖或复用任何既有自托管配置目录（含 hub.db、无 hosted 标记的 config.json / workers.json / app.env）。
export function assertNotSelfHostedConfigDir(configDir, { homeDir = os.homedir(), fsImpl = fs } = {}) {
  const resolved = path.resolve(String(configDir || ""));
  if (!resolved) {
    throw makePolicyError("配置目录不能为空", "invalid_config_dir", 400);
  }
  const defaultSelfHostedDir = homeDir ? path.resolve(path.join(homeDir, ".a2a-hub")) : "";
  if (defaultSelfHostedDir && resolved === defaultSelfHostedDir) {
    throw makePolicyError(
      "托管设备必须使用独立配置目录，禁止直接复用默认自托管目录 ~/.a2a-hub",
      "self_hosted_config_conflict",
      409
    );
  }
  if (!fsImpl.existsSync(resolved)) return;

  const hubDbPath = path.join(resolved, "hub.db");
  if (fsImpl.existsSync(hubDbPath)) {
    throw makePolicyError(
      "目标配置目录包含自托管 Hub 数据库（hub.db），禁止复用为托管设备目录",
      "self_hosted_config_conflict",
      409
    );
  }

  const policyExists = fsImpl.existsSync(hostedPolicyPath(resolved));
  const cfgPath = path.join(resolved, "config.json");
  if (fsImpl.existsSync(cfgPath)) {
    let parsedCfg = null;
    try {
      parsedCfg = JSON.parse(fsImpl.readFileSync(cfgPath, "utf8"));
    } catch {
      throw makePolicyError(
        "目标配置目录存在无法解析的 config.json，拒绝覆盖以防破坏既有自托管配置",
        "self_hosted_config_conflict",
        409
      );
    }
    if (!parsedCfg || parsedCfg.hosted !== true || parsedCfg.mode === "hub") {
      throw makePolicyError(
        "目标配置目录已存在自托管配置（config.json 未标记 hosted=true），禁止复用或覆盖",
        "self_hosted_config_conflict",
        409
      );
    }
    return;
  }

  if (!policyExists) {
    for (const marker of ["workers.json", "app.env", "server.secret"]) {
      if (fsImpl.existsSync(path.join(resolved, marker))) {
        throw makePolicyError(
          `目标配置目录已存在既有自托管文件（${marker}），禁止复用为托管设备目录`,
          "self_hosted_config_conflict",
          409
        );
      }
    }
  }
}

function assertSafeLocalFileTarget(filePath, fsImpl = fs) {
  const parent = path.dirname(filePath);
  try {
    if (fsImpl.lstatSync(parent).isSymbolicLink()) {
      throw makePolicyError(`拒绝通过符号链接目录写入文件: ${parent}`, "symlink_target_forbidden", 400);
    }
  } catch (err) {
    if (err?.code === "symlink_target_forbidden") throw err;
    if (err?.code !== "ENOENT") throw err;
  }
  try {
    const st = fsImpl.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw makePolicyError(`拒绝向符号链接目标写入文件: ${filePath}`, "symlink_target_forbidden", 400);
    }
    if (st.isDirectory()) {
      throw makePolicyError(`目标路径是目录而非文件: ${filePath}`, "EISDIR", 400);
    }
  } catch (err) {
    if (err?.code === "symlink_target_forbidden" || err?.code === "EISDIR") throw err;
    if (err?.code !== "ENOENT") throw err;
  }
}

function writeSecretAtomic(filePath, secretHex, { fsImpl = fs } = {}) {
  const resolved = path.resolve(filePath);
  assertSafeLocalFileTarget(resolved, fsImpl);
  fsImpl.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  assertSafeLocalFileTarget(resolved, fsImpl);
  const tmp = `${resolved}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
  let renamed = false;
  try {
    fsImpl.writeFileSync(tmp, `${secretHex}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      try { fsImpl.chmodSync(tmp, 0o600); } catch {}
    }
    assertSafeLocalFileTarget(resolved, fsImpl);
    fsImpl.renameSync(tmp, resolved);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fsImpl.unlinkSync(tmp); } catch {}
    }
  }
}

// 仅保存在本机 0600 文件中的确认签名密钥，永不上报云端。
export function loadOrCreateHostedLocalSecret(configDir, { rotate = false, fsImpl = fs } = {}) {
  const file = hostedLocalSecretPath(configDir);
  if (!rotate && fsImpl.existsSync(file)) {
    assertSafeLocalFileTarget(file, fsImpl);
    const existing = String(fsImpl.readFileSync(file, "utf8") || "").trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return existing;
    }
  }
  const secret = crypto.randomBytes(32).toString("hex");
  writeSecretAtomic(file, secret, { fsImpl });
  return secret;
}

export function readHostedLocalSecret(configDir, { fsImpl = fs } = {}) {
  const file = hostedLocalSecretPath(configDir);
  try {
    if (!fsImpl.existsSync(file)) return "";
    const st = fsImpl.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return "";
    const raw = String(fsImpl.readFileSync(file, "utf8") || "").trim();
    return /^[0-9a-f]{64}$/i.test(raw) ? raw : "";
  } catch {
    return "";
  }
}

export function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "number") {
    return Number.isFinite(value) || t === "boolean" ? JSON.stringify(value) : "null";
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const body = value.map((item) => canonicalJson(item, seen)).join(",");
    seen.delete(value);
    return `[${body}]`;
  }
  if (t === "object") {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const keys = Object.keys(value).sort();
    const entries = [];
    for (const k of keys) {
      const v = value[k];
      if (v === undefined) continue;
      entries.push(`${JSON.stringify(k)}:${canonicalJson(v, seen)}`);
    }
    seen.delete(value);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str ?? "")).digest("hex");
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

function normalizeHostedSpecKey(worker) {
  if (!worker || typeof worker !== "object") return "";
  if (isScriptWorker(worker)) return "";
  const spec = resolveWorkerCliSpec(worker);
  const raw = String(spec?.key || worker.platform || worker.preset || worker.key || "").trim().toLowerCase();
  if (raw === "claude-code" || raw === "claude") return "claude";
  if (raw === "codex") return "codex";
  return raw;
}

function stripBaseExeLower(tok) {
  const base = String(tok || "").split(/[\\/]/).pop() || "";
  const lower = base.replace(/\.(?:exe|cmd|bat|ps1|mjs|cjs|js|ts|mts|cts)$/i, "").toLowerCase();
  return lower === "claude-code" ? "claude" : lower;
}

function makeUniqueSentinel(raw, label) {
  let token = `__AH_HOSTED_${label}__`;
  while (raw.includes(token)) token += "_X";
  return token;
}

export function getHostedSandboxProfile(workerOrSpecKey) {
  const key = typeof workerOrSpecKey === "string"
    ? (workerOrSpecKey.trim().toLowerCase() === "claude-code" ? "claude" : workerOrSpecKey.trim().toLowerCase())
    : normalizeHostedSpecKey(workerOrSpecKey);
  return HOSTED_SANDBOX_PROFILES[key] || null;
}

export function evaluateHostedToolSandboxSupport(worker) {
  if (!worker || typeof worker !== "object") {
    return { eligible: false, specKey: "", reason: "invalid_worker", supportedAccessLevels: [] };
  }
  if (isScriptWorker(worker)) {
    return { eligible: false, specKey: "", reason: "script_worker_forbidden", supportedAccessLevels: [] };
  }
  const specKey = normalizeHostedSpecKey(worker);
  const profile = HOSTED_SANDBOX_PROFILES[specKey] || null;
  if (!profile) {
    return {
      eligible: false,
      specKey,
      reason: "sandbox_not_guaranteed",
      supportedAccessLevels: [],
    };
  }
  return {
    eligible: true,
    specKey,
    profile,
    reason: "",
    supportedAccessLevels: [...profile.supportedAccessLevels],
  };
}

// 严格校验托管模式下实际执行的受限命令模板/渲染命令：
// 拒绝任何全权限标志、壳包装器、壳元字符与不符合沙箱档位的命令。
export function validateHostedCommandTemplate(
  command,
  { specKey = "", accessLevel = "read-only", platform = process.platform, isRendered = false } = {}
) {
  const profile = getHostedSandboxProfile(specKey);
  if (!profile) {
    return { ok: false, code: "sandbox_not_guaranteed", message: "该工具无法验证受限沙箱能力，托管模式下保持关闭" };
  }
  if (!profile.supportedAccessLevels.includes(accessLevel)) {
    return {
      ok: false,
      code: "access_level_unsupported",
      message: `${profile.label} 在托管受限模式下不支持权限级别: ${accessLevel}`,
    };
  }
  const raw = String(command || "").trim();
  if (!raw || /[\r\n\0]/.test(raw)) {
    return { ok: false, code: "empty_or_invalid_command", message: "受限命令为空或包含非法控制字符" };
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
  const exeBase = isBinPlaceholder ? profile.specKey : stripBaseExeLower(exeTok);
  if (FORBIDDEN_WRAPPER_BASES.has(exeBase)) {
    return { ok: false, code: "unsafe_command_forbidden", message: `禁止通过包装器执行受限工具: ${exeBase}` };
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

  const sandboxValues = [];
  let claudeToolsDisabled = false;
  let claudeHasNonEmptyTools = false;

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
      return { ok: false, code: "full_permission_command_forbidden", message: `托管模式禁止全权限参数: ${flag}` };
    }

    if (flagLower === "--allowedtools" || flagLower === "--allowed-tools") {
      return { ok: false, code: "full_permission_command_forbidden", message: `托管模式禁止放宽工具白名单: ${flag}` };
    }

    if (
      flagLower === "--config" ||
      (profile.specKey === "codex" && (flag === "-c" || (flag.startsWith("-c") && !flag.startsWith("--") && flag.length > 2)))
    ) {
      let val;
      if (flag.startsWith("-c") && !flag.startsWith("--") && flag.length > 2) {
        val = tok.slice(2);
      } else if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) {
          return { ok: false, code: "unsafe_command_forbidden", message: "缺少配置参数值" };
        }
        val = String(args[i + 1] ?? "");
        i += 1;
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
        return { ok: false, code: "full_permission_command_forbidden", message: "托管模式禁止 --ask-for-approval never" };
      }
      continue;
    }
    if (flagLower.startsWith("-a") && !flagLower.startsWith("--") && flagLower.length > 2) {
      if (tok.slice(2).trim().toLowerCase() === "never") {
        return { ok: false, code: "full_permission_command_forbidden", message: "托管模式禁止 -a never" };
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
        return { ok: false, code: "full_permission_command_forbidden", message: `托管模式禁止 permission-mode=${val}` };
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
      sandboxValues.push(val.trim().toLowerCase());
      continue;
    }
    if (flagLower.startsWith("-s") && !flagLower.startsWith("--") && flagLower.length > 2) {
      sandboxValues.push(tok.slice(2).trim().toLowerCase());
      continue;
    }

    if (flagLower === "--no-tools") {
      claudeToolsDisabled = true;
      continue;
    }

    if (flagLower === "--tools") {
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) return { ok: false, code: "unsafe_command_forbidden", message: "缺少 --tools 参数值" };
        const nextTok = String(args[i + 1] ?? "");
        if (nextTok.startsWith("-")) {
          return { ok: false, code: "unsafe_command_forbidden", message: "--tools 参数值非法" };
        }
        val = nextTok;
        i += 1;
      }
      if (val.trim() === "") {
        claudeToolsDisabled = true;
      } else {
        claudeHasNonEmptyTools = true;
      }
    }
  }

  if (profile.specKey === "codex") {
    if (sandboxValues.length === 0) {
      return { ok: false, code: "sandbox_flag_missing", message: `Codex 托管模式必须显式声明 --sandbox ${accessLevel}` };
    }
    if (sandboxValues.some((v) => v !== accessLevel)) {
      return { ok: false, code: "sandbox_mismatch", message: `Codex --sandbox 值与已授权级别 ${accessLevel} 不一致` };
    }
    return { ok: true, specKey: "codex", accessLevel };
  }

  if (profile.specKey === "claude") {
    if (accessLevel !== "read-only") {
      return { ok: false, code: "access_level_unsupported", message: "Claude Code 托管模式仅支持只读无工具模式" };
    }
    if (!claudeToolsDisabled || claudeHasNonEmptyTools) {
      return { ok: false, code: "sandbox_flag_missing", message: 'Claude Code 托管模式必须声明 --tools "" 或 --no-tools' };
    }
    return { ok: true, specKey: "claude", accessLevel };
  }

  return { ok: false, code: "sandbox_not_guaranteed", message: "无法验证该工具的沙箱能力" };
}

export function validateHostedWorkerCommand(worker, { accessLevel = "read-only", platform = process.platform } = {}) {
  const support = evaluateHostedToolSandboxSupport(worker);
  if (!support.eligible) {
    return {
      ok: false,
      code: support.reason,
      message: support.reason === "script_worker_forbidden"
        ? "托管受限模式不开放脚本 Worker"
        : "该工具无法保证受限沙箱执行，托管模式下保持关闭",
    };
  }
  const cmdCheck = validateHostedCommandTemplate(worker.command, {
    specKey: support.specKey,
    accessLevel,
    platform,
    isRendered: false,
  });
  if (!cmdCheck.ok) return cmdCheck;

  if (worker.resume_command && String(worker.resume_command).trim()) {
    const resumeCheck = validateHostedCommandTemplate(worker.resume_command, {
      specKey: support.specKey,
      accessLevel,
      platform,
      isRendered: false,
    });
    if (!resumeCheck.ok) {
      return {
        ok: false,
        code: resumeCheck.code,
        message: `续聊命令未通过托管沙箱校验: ${resumeCheck.message}`,
      };
    }
  }
  return { ok: true, specKey: support.specKey, accessLevel };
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
  // 若已为 "node <script>" 组合（且无 shell 元字符），保持原两段 token，避免合并成一个引号参数
  const parsed = parseDirectPosixCommand(s);
  if (parsed && stripBaseExeLower(parsed.file) === "node" && parsed.args.length === 1) {
    const f = /\s/.test(parsed.file) ? `"${parsed.file.replace(/"/g, '\\"')}"` : parsed.file;
    const sc = /\s/.test(parsed.args[0]) ? `"${parsed.args[0].replace(/"/g, '\\"')}"` : parsed.args[0];
    return `${f} ${sc}`;
  }
  return /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export function buildHostedRestrictedCommand(specKey, binToken, { accessLevel = "read-only" } = {}) {
  const profile = getHostedSandboxProfile(specKey);
  if (!profile) return "";
  const tpl = profile.templates[accessLevel];
  if (!tpl) return "";
  const safeBin = formatBinToken(binToken || profile.specKey);
  return tpl.replace(/\{bin\}/g, safeBin);
}

// 把本地发现的 CLI 工具归一化为托管模式下的「全部禁用 + 受限模板」条目，
// 绝不继承全权限标志、绝不自动启用、绝不包含 script。
export function buildHostedDiscoveredWorkers(discovered = []) {
  const list = Array.isArray(discovered) ? discovered : [];
  const workers = [];
  const discoveredTools = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || typeof item !== "object" || !item.key) continue;
    if (isScriptWorker(item)) continue;
    const key = String(item.key).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const support = evaluateHostedToolSandboxSupport(item);
    const binToken = extractLeadingBinToken(item.command) || key;

    if (support.eligible) {
      const restrictedCmd = buildHostedRestrictedCommand(support.specKey, binToken, {
        accessLevel: support.profile.defaultAccessLevel,
      });
      workers.push({
        key,
        name: String(item.name || support.profile.label || key),
        platform: String(item.platform || support.specKey),
        summary: String(item.summary || support.profile.summaryZh),
        tools: Array.isArray(item.tools) ? [...item.tools] : [],
        command: restrictedCmd,
        resume_command: "",
        output_mode: support.profile.outputMode,
        model_flag: String(item.model_flag || (support.specKey === "codex" ? "-m" : "--model")),
        timeout_sec: Number(item.timeout_sec) || 600,
        approval_policy: "always",
        save_transcript_excerpts: false,
        workspace_root: "",
        enabled: false,
        hosted_sandbox_supported: true,
        hosted_access_level: support.profile.defaultAccessLevel,
      });
      discoveredTools.push({
        key,
        name: String(item.name || support.profile.label || key),
        spec_key: support.specKey,
        bin: binToken,
        sandbox_supported: true,
        supported_access_levels: [...support.supportedAccessLevels],
        default_access_level: support.profile.defaultAccessLevel,
        sandbox_reason: "",
        sandbox_summary_zh: support.profile.summaryZh,
        sandbox_summary_en: support.profile.summaryEn,
      });
    } else {
      // 无法保证沙箱的工具：仅保留本地发现记录，命令置空且强制关闭
      workers.push({
        key,
        name: String(item.name || key),
        platform: String(item.platform || key),
        summary: String(item.summary || ""),
        command: "",
        resume_command: "",
        approval_policy: "always",
        save_transcript_excerpts: false,
        workspace_root: "",
        enabled: false,
        hosted_sandbox_supported: false,
        hosted_sandbox_reason: support.reason,
      });
      discoveredTools.push({
        key,
        name: String(item.name || key),
        spec_key: support.specKey || key,
        bin: binToken,
        sandbox_supported: false,
        supported_access_levels: [],
        default_access_level: "",
        sandbox_reason: support.reason,
        sandbox_summary_zh: "无法保证沙箱隔离，托管模式下保持关闭",
        sandbox_summary_en: "Sandbox cannot be guaranteed; kept disabled in hosted mode",
      });
    }
  }

  return { workers, discoveredTools };
}

export function createEmptyHostedPolicy({
  hubUrl = "",
  deviceId = "",
  discoveredTools = [],
  now = Date.now(),
} = {}) {
  return {
    version: HOSTED_POLICY_VERSION,
    hosted: true,
    hub_url: normalizeHostedHubUrl(hubUrl),
    device_id: String(deviceId || "").trim(),
    disabled: false,
    disabled_at: null,
    disabled_reason: "",
    revoked: false,
    revoked_at: null,
    revoked_reason: "",
    revoked_by: "",
    remote_settings_forbidden: true,
    transcript_excerpts_forbidden: true,
    scripts_forbidden: true,
    discovered_tools: Array.isArray(discoveredTools) ? discoveredTools : [],
    allowed_workers: {},
    authorized_workspaces: {},
    pending_confirmations: {},
    local_confirmations: {},
    consumed_rounds: {},
    updated_at: now,
  };
}

function makeFailClosedPolicy(configDir, reason = "policy_corrupted") {
  return {
    ...createEmptyHostedPolicy({}),
    disabled: true,
    disabled_reason: reason,
    corrupted: true,
    config_dir: configDir,
  };
}

export function loadHostedPolicy(configDir, { fsImpl = fs } = {}) {
  const file = hostedPolicyPath(configDir);
  if (!fsImpl.existsSync(file)) {
    // 若 config.json 已标记 hosted=true 但策略文件缺失，fail-closed 拒绝执行。
    const cfg = loadConfigJson(configDir);
    if (cfg && cfg.hosted === true) {
      return makeFailClosedPolicy(configDir, "policy_missing");
    }
    return null;
  }
  try {
    const st = fsImpl.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      return makeFailClosedPolicy(configDir, "policy_symlink_forbidden");
    }
    const raw = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.hosted !== true) {
      return makeFailClosedPolicy(configDir, "policy_invalid_schema");
    }
    return {
      version: HOSTED_POLICY_VERSION,
      hosted: true,
      hub_url: normalizeHostedHubUrl(raw.hub_url || ""),
      device_id: String(raw.device_id || "").trim(),
      disabled: Boolean(raw.disabled),
      disabled_at: raw.disabled_at ?? null,
      disabled_reason: String(raw.disabled_reason || ""),
      revoked: Boolean(raw.revoked),
      revoked_at: raw.revoked_at ?? null,
      revoked_reason: String(raw.revoked_reason || ""),
      revoked_by: String(raw.revoked_by || ""),
      remote_settings_forbidden: true,
      transcript_excerpts_forbidden: true,
      scripts_forbidden: true,
      discovered_tools: Array.isArray(raw.discovered_tools) ? raw.discovered_tools : [],
      allowed_workers: raw.allowed_workers && typeof raw.allowed_workers === "object" && !Array.isArray(raw.allowed_workers)
        ? raw.allowed_workers
        : {},
      authorized_workspaces: raw.authorized_workspaces && typeof raw.authorized_workspaces === "object" && !Array.isArray(raw.authorized_workspaces)
        ? raw.authorized_workspaces
        : {},
      pending_confirmations: raw.pending_confirmations && typeof raw.pending_confirmations === "object" && !Array.isArray(raw.pending_confirmations)
        ? raw.pending_confirmations
        : {},
      local_confirmations: raw.local_confirmations && typeof raw.local_confirmations === "object" && !Array.isArray(raw.local_confirmations)
        ? raw.local_confirmations
        : {},
      consumed_rounds: raw.consumed_rounds && typeof raw.consumed_rounds === "object" && !Array.isArray(raw.consumed_rounds)
        ? raw.consumed_rounds
        : {},
      updated_at: Number(raw.updated_at) || 0,
      corrupted: false,
    };
  } catch {
    return makeFailClosedPolicy(configDir, "policy_parse_failed");
  }
}

function pruneMapByTimestamp(mapObj, maxEntries, tsField) {
  const entries = Object.entries(mapObj || {});
  if (entries.length <= maxEntries) return mapObj || {};
  entries.sort((a, b) => (Number(b[1]?.[tsField]) || 0) - (Number(a[1]?.[tsField]) || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function saveHostedPolicy(configDir, policy, { fsImpl = fs } = {}) {
  const next = {
    version: HOSTED_POLICY_VERSION,
    hosted: true,
    hub_url: normalizeHostedHubUrl(policy?.hub_url || ""),
    device_id: String(policy?.device_id || "").trim(),
    disabled: Boolean(policy?.disabled),
    disabled_at: policy?.disabled_at ?? null,
    disabled_reason: String(policy?.disabled_reason || ""),
    revoked: Boolean(policy?.revoked),
    revoked_at: policy?.revoked_at ?? null,
    revoked_reason: String(policy?.revoked_reason || ""),
    revoked_by: String(policy?.revoked_by || ""),
    remote_settings_forbidden: true,
    transcript_excerpts_forbidden: true,
    scripts_forbidden: true,
    discovered_tools: Array.isArray(policy?.discovered_tools) ? policy.discovered_tools : [],
    allowed_workers: policy?.allowed_workers && typeof policy.allowed_workers === "object" ? policy.allowed_workers : {},
    authorized_workspaces: policy?.authorized_workspaces && typeof policy.authorized_workspaces === "object" ? policy.authorized_workspaces : {},
    pending_confirmations: pruneMapByTimestamp(policy?.pending_confirmations, MAX_PENDING_CONFIRMATIONS, "created_at"),
    local_confirmations: pruneMapByTimestamp(policy?.local_confirmations, MAX_LOCAL_CONFIRMATIONS, "issued_at"),
    consumed_rounds: pruneMapByTimestamp(policy?.consumed_rounds, MAX_CONSUMED_ROUNDS, "consumed_at"),
    updated_at: Date.now(),
  };
  writeJsonAtomic(hostedPolicyPath(configDir), next, 0o600, { fsImpl });
  return next;
}

export function initHostedDevicePolicy(
  configDir,
  {
    hubUrl,
    deviceId,
    discoveredTools = [],
    resetPermissions = true,
    rotateSecret = false,
    fsImpl = fs,
  } = {}
) {
  fsImpl.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  loadOrCreateHostedLocalSecret(configDir, { rotate: rotateSecret, fsImpl });
  const prev = fsImpl.existsSync(hostedPolicyPath(configDir)) ? loadHostedPolicy(configDir, { fsImpl }) : null;
  const normHub = normalizeHostedHubUrl(hubUrl);
  const hubChanged = Boolean(prev && !prev.corrupted && prev.hub_url && prev.hub_url !== normHub);
  if (hubChanged || resetPermissions || !prev || prev.corrupted || prev.revoked) {
    if (hubChanged || prev?.revoked) {
      loadOrCreateHostedLocalSecret(configDir, { rotate: true, fsImpl });
    }
    const fresh = createEmptyHostedPolicy({
      hubUrl: normHub,
      deviceId,
      discoveredTools,
    });
    return saveHostedPolicy(configDir, fresh, { fsImpl });
  }
  const merged = {
    ...prev,
    hub_url: normHub,
    device_id: String(deviceId || prev.device_id || "").trim(),
    disabled: false,
    disabled_at: null,
    disabled_reason: "",
    revoked: false,
    revoked_at: null,
    revoked_reason: "",
    revoked_by: "",
    discovered_tools: discoveredTools,
  };
  return saveHostedPolicy(configDir, merged, { fsImpl });
}

export function clearHostedSessionsDir(configDir, { fsImpl = fs } = {}) {
  const sessDir = path.join(String(configDir || ""), "sessions");
  try {
    if (fsImpl.existsSync(sessDir)) {
      fsImpl.rmSync(sessDir, { recursive: true, force: true });
    }
  } catch {}
}

function isSameOrChildPath(parentReal, candidateReal, pApi = path) {
  const rel = pApi.relative(parentReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !pApi.isAbsolute(rel));
}

function safeRealpathLocal(p, fsImpl = fs) {
  return fsImpl.realpathSync(p);
}

// 严格校验并授权隔离目录：绝对路径/~/、非符号链接、存在且为目录、禁止根目录/主目录/配置目录/敏感目录。
export function validateIsolatedWorkspacePath(
  rawPath,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  const pApi = path;
  const parsed = parseTrustedFolderPath(rawPath, { homeDir, platform, pApi });
  if (!parsed.ok) {
    return { ok: false, code: parsed.code || "invalid_path", message: "目录路径格式不合法（必须是绝对路径或 ~/，且禁止 .. 与环境变量）" };
  }
  const configuredPath = parsed.configuredPath;
  let lst;
  try {
    lst = fsImpl.lstatSync(configuredPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { ok: false, code: "path_not_found", message: `隔离目录不存在: ${configuredPath}` };
    }
    return { ok: false, code: "path_inaccessible", message: `无法访问隔离目录: ${configuredPath}` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, code: "trailing_symlink_forbidden", message: "隔离目录不能是符号链接" };
  }
  if (!lst.isDirectory()) {
    return { ok: false, code: "path_not_directory", message: "目标路径不是目录" };
  }

  let realPath;
  try {
    realPath = safeRealpathLocal(configuredPath, fsImpl);
  } catch {
    return { ok: false, code: "path_realpath_failed", message: "无法解析隔离目录真实路径" };
  }

  const isFsRoot = (p) => pApi.parse(p).root === p;
  if (isFsRoot(configuredPath) || isFsRoot(realPath)) {
    return { ok: false, code: "root_forbidden", message: "不能授权文件系统根目录" };
  }

  let realHome = "";
  if (homeDir) {
    try { realHome = safeRealpathLocal(homeDir, fsImpl); } catch { realHome = pApi.resolve(homeDir); }
    const homes = new Set([pApi.resolve(homeDir), realHome]);
    if (homes.has(configuredPath) || homes.has(realPath)) {
      return { ok: false, code: "home_forbidden", message: "不能授权整个用户主目录，请指定独立的隔离项目子目录" };
    }
    for (const sub of SENSITIVE_HOME_SUBDIRS) {
      const sensitivePath = pApi.join(realHome, sub);
      if (isSameOrChildPath(sensitivePath, realPath, pApi) || isSameOrChildPath(realPath, sensitivePath, pApi)) {
        if (realPath === sensitivePath || isSameOrChildPath(sensitivePath, realPath, pApi)) {
          return { ok: false, code: "sensitive_dir_forbidden", message: `禁止授权敏感凭据目录: ${sub}` };
        }
      }
    }
  }

  if (configDir) {
    let realCfg = "";
    try { realCfg = safeRealpathLocal(configDir, fsImpl); } catch { realCfg = pApi.resolve(configDir); }
    if (isSameOrChildPath(realCfg, realPath, pApi) || isSameOrChildPath(realPath, realCfg, pApi)) {
      return { ok: false, code: "config_dir_overlap_forbidden", message: "隔离目录不能与 a2a-hub 配置目录重叠或包含配置目录" };
    }
  }

  if (platform !== "win32") {
    for (const prefix of SENSITIVE_POSIX_PREFIXES) {
      if (realPath === prefix || realPath.startsWith(`${prefix}/`)) {
        // 允许系统临时目录（如 /var/folders 或 /private/var/folders 在 macOS 上供隔离测试与临时工作区使用）
        if (realPath.startsWith("/var/folders/") || realPath.startsWith("/private/var/folders/")) {
          continue;
        }
        return { ok: false, code: "sensitive_dir_forbidden", message: `禁止授权系统敏感目录: ${prefix}` };
      }
    }
  }

  return { ok: true, configuredPath, realPath };
}

export function authorizeHostedWorkspace(
  configDir,
  { name, path: rawPath, homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  const safeName = validateWorkspaceName(name);
  if (!safeName) {
    throw makePolicyError("工作区别名不能为空", "invalid_workspace", 400);
  }
  const check = validateIsolatedWorkspacePath(rawPath, { configDir, homeDir, platform, fsImpl });
  if (!check.ok) {
    throw makePolicyError(check.message, check.code, 400);
  }
  policy.authorized_workspaces[safeName] = {
    name: safeName,
    path: check.configuredPath,
    real_path: check.realPath,
    authorized_at: Date.now(),
  };
  return saveHostedPolicy(configDir, policy, { fsImpl });
}

export function revokeHostedWorkspace(configDir, workspaceName, { fsImpl = fs } = {}) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  const safeName = validateWorkspaceName(workspaceName);
  if (!safeName || !policy.authorized_workspaces[safeName]) {
    throw makePolicyError(`未找到已授权工作区: ${workspaceName}`, "workspace_not_found", 404);
  }
  delete policy.authorized_workspaces[safeName];
  for (const grant of Object.values(policy.allowed_workers)) {
    if (grant && Array.isArray(grant.workspaces)) {
      grant.workspaces = grant.workspaces.filter((w) => w !== safeName);
    }
  }
  for (const [k, item] of Object.entries(policy.pending_confirmations)) {
    if (item?.workspace === safeName) delete policy.pending_confirmations[k];
  }
  for (const [k, item] of Object.entries(policy.local_confirmations)) {
    if (item?.workspace === safeName && !item.used_at) delete policy.local_confirmations[k];
  }
  return saveHostedPolicy(configDir, policy, { fsImpl });
}

// 执行期实时复核隔离目录：必须显式授权、绑定到该 Worker、非软链、且真实路径未发生调包。
export function resolveHostedWorkspaceDir(
  policy,
  workerKey,
  workspaceName,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  if (!policy || policy.corrupted) {
    return { ok: false, code: "hosted_policy_unavailable", message: "托管策略不可用" };
  }
  const reqName = String(workspaceName || "").trim();
  if (!reqName) {
    return { ok: false, code: "workspace_required", message: "托管受限模式必须显式指定已授权的隔离工作区，禁止使用默认主目录" };
  }
  let safeName;
  try {
    safeName = validateWorkspaceName(reqName);
  } catch (err) {
    return { ok: false, code: "invalid_workspace", message: err?.message || "工作区名称非法" };
  }
  const grant = policy.allowed_workers?.[workerKey];
  if (!grant || grant.enabled !== true) {
    return { ok: false, code: "worker_not_authorized", message: `Worker「${workerKey}」尚未在本机授权启用` };
  }
  const allowedList = Array.isArray(grant.workspaces) ? grant.workspaces : [];
  if (!allowedList.includes(safeName)) {
    return {
      ok: false,
      code: "worker_workspace_not_authorized",
      message: `Worker「${workerKey}」未被授权访问目录「${safeName}」`,
    };
  }
  const wsEntry = policy.authorized_workspaces?.[safeName];
  if (!wsEntry || !wsEntry.path || !wsEntry.real_path) {
    return { ok: false, code: "workspace_not_authorized", message: `工作区「${safeName}」不在本机已授权隔离目录清单中` };
  }
  const live = validateIsolatedWorkspacePath(wsEntry.path, { configDir, homeDir, platform, fsImpl });
  if (!live.ok) {
    return { ok: false, code: live.code, message: `已授权目录校验失败: ${live.message}` };
  }
  if (live.realPath !== wsEntry.real_path) {
    return {
      ok: false,
      code: "workspace_realpath_changed",
      message: `目录「${safeName}」的真实路径已变更，拒绝执行（请在本机重新核对并授权）`,
    };
  }
  return { ok: true, name: safeName, path: wsEntry.path, realPath: live.realPath };
}

export function listHostedWorkspacesForWorker(
  policy,
  workerKey,
  { configDir = "", homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  if (!policy || policy.corrupted || policy.disabled || policy.revoked) return [];
  const grant = policy.allowed_workers?.[workerKey];
  if (!grant || grant.enabled !== true) return [];
  const names = Array.isArray(grant.workspaces) ? grant.workspaces : [];
  const valid = [];
  for (const name of names) {
    const res = resolveHostedWorkspaceDir(policy, workerKey, name, { configDir, homeDir, platform, fsImpl });
    if (res.ok) valid.push(res.name);
  }
  return valid.sort();
}

// 本机显式授权或停用指定 Worker，同步改写 workers.json 为受限沙箱命令模板。
export function setHostedWorkerAuthorization(
  configDir,
  workerKey,
  {
    enabled = false,
    accessLevel = "read-only",
    workspaces = [],
    binOverride = "",
    homeDir = os.homedir(),
    platform = process.platform,
    fsImpl = fs,
  } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  const key = String(workerKey || "").trim();
  if (!key) {
    throw makePolicyError("worker_key 不能为空", "invalid_worker_key", 400);
  }

  const workers = loadWorkersJson(configDir);
  const workerIdx = workers.findIndex((w) => w && w.key === key);
  const discoveredTool = (policy.discovered_tools || []).find((t) => t && t.key === key) || null;
  const workerObj = workerIdx >= 0 ? workers[workerIdx] : discoveredTool;
  if (!workerObj) {
    throw makePolicyError(`本机未发现该工具: ${key}`, "worker_not_found", 404);
  }

  const support = evaluateHostedToolSandboxSupport(workerObj);
  if (!support.eligible) {
    throw makePolicyError(
      support.reason === "script_worker_forbidden"
        ? "托管受限模式禁止启用脚本 Worker"
        : `工具「${key}」无法保证受限沙箱隔离，托管模式下保持关闭`,
      support.reason,
      403
    );
  }

  const normLevel = String(accessLevel || support.profile.defaultAccessLevel).trim().toLowerCase();
  if (!support.supportedAccessLevels.includes(normLevel)) {
    throw makePolicyError(
      `工具「${key}」不支持权限级别 ${normLevel}（仅允许: ${support.supportedAccessLevels.join(", ")}）`,
      "access_level_unsupported",
      400
    );
  }

  const wsInput = Array.isArray(workspaces) ? workspaces : [];
  const cleanWorkspaces = [];
  for (const rawName of wsInput) {
    const safeName = validateWorkspaceName(rawName);
    if (!policy.authorized_workspaces[safeName]) {
      throw makePolicyError(`目录「${safeName}」尚未在本机授权隔离目录清单中`, "workspace_not_authorized", 400);
    }
    const ws = policy.authorized_workspaces[safeName];
    const live = validateIsolatedWorkspacePath(ws.path, { configDir, homeDir, platform, fsImpl });
    if (!live.ok || live.realPath !== ws.real_path) {
      throw makePolicyError(`目录「${safeName}」校验失败，请重新授权`, live.code || "workspace_invalid", 400);
    }
    if (!cleanWorkspaces.includes(safeName)) cleanWorkspaces.push(safeName);
  }

  const enableFlag = Boolean(enabled);
  if (enableFlag && cleanWorkspaces.length === 0) {
    throw makePolicyError("启用托管 Worker 前必须至少绑定一个本机已授权隔离目录", "workspace_required", 400);
  }

  const binToken = String(binOverride || "").trim()
    || String(discoveredTool?.bin || "").trim()
    || extractLeadingBinToken(workerObj.command)
    || support.specKey;
  const restrictedCmd = buildHostedRestrictedCommand(support.specKey, binToken, { accessLevel: normLevel });
  const cmdCheck = validateHostedCommandTemplate(restrictedCmd, {
    specKey: support.specKey,
    accessLevel: normLevel,
    platform,
    isRendered: false,
  });
  if (!cmdCheck.ok) {
    throw makePolicyError(cmdCheck.message, cmdCheck.code, 400);
  }

  const nextWorker = {
    ...(workerIdx >= 0 ? workers[workerIdx] : {}),
    key,
    name: String((workerIdx >= 0 ? workers[workerIdx].name : discoveredTool?.name) || support.profile.label || key),
    platform: support.specKey,
    command: restrictedCmd,
    resume_command: "",
    output_mode: support.profile.outputMode,
    approval_policy: "always",
    save_transcript_excerpts: false,
    workspace_root: "",
    enabled: enableFlag,
    hosted_sandbox_supported: true,
    hosted_access_level: normLevel,
  };
  delete nextWorker.kind;
  delete nextWorker.type;
  delete nextWorker.args_schema;
  delete nextWorker.repair_command;
  delete nextWorker.allow_schema_repair;

  const nextWorkers = [...workers];
  if (workerIdx >= 0) nextWorkers[workerIdx] = nextWorker;
  else nextWorkers.push(nextWorker);
  saveWorkersJson(configDir, nextWorkers);

  if (enableFlag) {
    policy.allowed_workers[key] = {
      key,
      spec_key: support.specKey,
      enabled: true,
      access_level: normLevel,
      workspaces: cleanWorkspaces,
      require_local_confirmation: true,
      authorized_at: Date.now(),
    };
  } else {
    delete policy.allowed_workers[key];
    // 停用 Worker 时立即清理该 Worker 的待确认和未消费确认
    for (const [k, item] of Object.entries(policy.pending_confirmations)) {
      if (item?.worker_key === key) delete policy.pending_confirmations[k];
    }
    for (const [k, item] of Object.entries(policy.local_confirmations)) {
      if (item?.worker_key === key && !item.used_at) delete policy.local_confirmations[k];
    }
  }

  const saved = saveHostedPolicy(configDir, policy, { fsImpl });
  return { policy: saved, worker: nextWorker };
}

export function computeHostedTaskParamsHash(task) {
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  const answers = msgs
    .filter((m) => m && m.kind === "answer")
    .map((m) => ({
      id: String(m.id || ""),
      from_node: String(m.from_node || ""),
      body: String(m.body || ""),
    }));
  const payload = {
    task_id: String(task?.id || ""),
    to_agent_id: String(task?.to_agent_id || ""),
    context_id: String(task?.context_id || ""),
    workspace: String(task?.workspace || ""),
    model: String(task?.model || ""),
    thinking_level: String(task?.thinking_level || ""),
    input_text: String(task?.input_text || ""),
    answers,
    params: task?.params && typeof task.params === "object" && !Array.isArray(task.params) ? task.params : {},
  };
  return sha256Hex(canonicalJson(payload));
}

export function computeHostedCommandHash(worker, accessLevel = "") {
  const payload = {
    key: String(worker?.key || ""),
    platform: String(worker?.platform || ""),
    command: String(worker?.command || ""),
    resume_command: String(worker?.resume_command || ""),
    output_mode: String(worker?.output_mode || ""),
    access_level: String(accessLevel || worker?.hosted_access_level || ""),
  };
  return sha256Hex(canonicalJson(payload));
}

export function hostedRoundKey(taskId, executionRound) {
  return `${String(taskId || "").trim()}::${String(executionRound || "").trim()}`;
}

export function signHostedConfirmationRecord(secretHex, record) {
  const binding = {
    v: HOSTED_POLICY_VERSION,
    confirmation_id: String(record.confirmation_id || ""),
    hub_url: normalizeHostedHubUrl(record.hub_url || ""),
    device_id: String(record.device_id || ""),
    worker_key: String(record.worker_key || ""),
    task_id: String(record.task_id || ""),
    execution_round: String(record.execution_round || ""),
    workspace: String(record.workspace || ""),
    workspace_real_path: String(record.workspace_real_path || ""),
    access_level: String(record.access_level || ""),
    params_hash: String(record.params_hash || ""),
    command_hash: String(record.command_hash || ""),
    auth_request_id: String(record.auth_request_id || ""),
    decision: String(record.decision || ""),
    issued_at: Number(record.issued_at) || 0,
    expires_at: Number(record.expires_at) || 0,
  };
  return crypto.createHmac("sha256", String(secretHex)).update(canonicalJson(binding)).digest("hex");
}

function verifyHmacHexEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!/^[0-9a-f]{64}$/i.test(sa) || !/^[0-9a-f]{64}$/i.test(sb)) return false;
  return crypto.timingSafeEqual(Buffer.from(sa, "hex"), Buffer.from(sb, "hex"));
}

export function upsertHostedPendingConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    accessLevel,
    paramsHash,
    commandHash,
    authRequestId = "",
    title = "",
    inputPreview = "",
    ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
    fsImpl = fs,
  } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted || policy.disabled || policy.revoked) return null;
  const key = hostedRoundKey(taskId, executionRound);
  const now = Date.now();
  const safeTtl = Math.min(Math.max(Number(ttlMs) || DEFAULT_CONFIRMATION_TTL_MS, 5_000), MAX_CONFIRMATION_TTL_MS);
  const entry = {
    confirmation_key: key,
    hub_url: normalizeHostedHubUrl(hubUrl),
    device_id: String(deviceId || ""),
    worker_key: String(workerKey || ""),
    task_id: String(taskId || ""),
    execution_round: String(executionRound || ""),
    workspace: String(workspace || ""),
    workspace_real_path: String(workspaceRealPath || ""),
    access_level: String(accessLevel || "read-only"),
    params_hash: String(paramsHash || ""),
    command_hash: String(commandHash || ""),
    auth_request_id: String(authRequestId || ""),
    title: redactSensitiveText(String(title || "")).slice(0, 160),
    input_preview: redactSensitiveText(String(inputPreview || "")).slice(0, 400),
    created_at: now,
    expires_at: now + safeTtl,
  };
  policy.pending_confirmations[key] = entry;
  saveHostedPolicy(configDir, policy, { fsImpl });
  return entry;
}

export function removeHostedPendingConfirmation(configDir, taskId, executionRound, { fsImpl = fs } = {}) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) return false;
  const key = hostedRoundKey(taskId, executionRound);
  if (!policy.pending_confirmations[key]) return false;
  delete policy.pending_confirmations[key];
  saveHostedPolicy(configDir, policy, { fsImpl });
  return true;
}

// 仅可由本机回环控制面或本机 CLI 调用，用本机私有 hosted-local.secret 签发不可被云端冒充的执行确认。
export function issueHostedLocalConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    accessLevel = "read-only",
    paramsHash,
    commandHash,
    authRequestId = "",
    decision = "approved",
    ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
    now = Date.now(),
    fsImpl = fs,
  } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  if (policy.revoked) {
    throw makePolicyError("设备已被撤权，禁止签发本机确认", "hosted_device_revoked", 409);
  }
  if (policy.disabled) {
    throw makePolicyError("设备已在本机停用，禁止签发本机确认", "hosted_device_disabled", 409);
  }
  const normDecision = decision === "rejected" ? "rejected" : "approved";
  const secret = readHostedLocalSecret(configDir, { fsImpl });
  if (!secret) {
    throw makePolicyError("缺少本机签名密钥 hosted-local.secret", "local_secret_missing", 500);
  }
  const safeTtl = Math.min(Math.max(Number(ttlMs) || DEFAULT_CONFIRMATION_TTL_MS, 1000), MAX_CONFIRMATION_TTL_MS);
  const key = hostedRoundKey(taskId, executionRound);
  const record = {
    confirmation_id: `lconf_${crypto.randomBytes(12).toString("hex")}`,
    confirmation_key: key,
    hub_url: normalizeHostedHubUrl(hubUrl || policy.hub_url),
    device_id: String(deviceId || policy.device_id || ""),
    worker_key: String(workerKey || ""),
    task_id: String(taskId || ""),
    execution_round: String(executionRound || ""),
    workspace: String(workspace || ""),
    workspace_real_path: String(workspaceRealPath || ""),
    access_level: String(accessLevel || "read-only"),
    params_hash: String(paramsHash || ""),
    command_hash: String(commandHash || ""),
    auth_request_id: String(authRequestId || ""),
    decision: normDecision,
    issued_at: now,
    expires_at: now + safeTtl,
    used_at: null,
  };
  record.signature = signHostedConfirmationRecord(secret, record);
  policy.local_confirmations[key] = record;
  delete policy.pending_confirmations[key];
  saveHostedPolicy(configDir, policy, { fsImpl });
  return record;
}

export function decideHostedPendingConfirmation(
  configDir,
  confirmationKey,
  { decision = "approved", ttlMs = DEFAULT_CONFIRMATION_TTL_MS, now = Date.now(), fsImpl = fs } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  const pending = policy.pending_confirmations?.[confirmationKey];
  if (!pending) {
    throw makePolicyError("未找到待确认的任务轮次（可能已过期、取消或已处理）", "pending_confirmation_not_found", 404);
  }
  if (now >= Number(pending.expires_at || 0)) {
    delete policy.pending_confirmations[confirmationKey];
    saveHostedPolicy(configDir, policy, { fsImpl });
    throw makePolicyError("该待确认请求已过期，请重新发起任务", "pending_confirmation_expired", 410);
  }
  return issueHostedLocalConfirmation(configDir, {
    hubUrl: pending.hub_url,
    deviceId: pending.device_id,
    workerKey: pending.worker_key,
    taskId: pending.task_id,
    executionRound: pending.execution_round,
    workspace: pending.workspace,
    workspaceRealPath: pending.workspace_real_path,
    accessLevel: pending.access_level,
    paramsHash: pending.params_hash,
    commandHash: pending.command_hash,
    authRequestId: pending.auth_request_id,
    decision,
    ttlMs,
    now,
    fsImpl,
  });
}

// 校验并单次消费本机确认：任何字段不匹配、签名无效、过期、已消费或已拒绝均严格拦阻。
export function verifyHostedLocalConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    accessLevel = "read-only",
    paramsHash,
    commandHash,
    authRequestId = "",
    consume = false,
    now = Date.now(),
    fsImpl = fs,
  } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    return { status: "invalid", ok: false, code: "hosted_policy_unavailable", message: "托管策略未初始化或已损坏" };
  }
  if (policy.revoked) {
    return { status: "invalid", ok: false, code: "hosted_device_revoked", message: "设备已被撤权，禁止执行" };
  }
  if (policy.disabled) {
    return { status: "invalid", ok: false, code: "hosted_device_disabled", message: "设备已在本机停用，禁止执行" };
  }

  const secret = readHostedLocalSecret(configDir, { fsImpl });
  if (!secret) {
    return { status: "invalid", ok: false, code: "local_secret_missing", message: "缺少本机确认签名密钥，拒绝放行" };
  }

  const key = hostedRoundKey(taskId, executionRound);
  if (policy.consumed_rounds?.[key]) {
    return {
      status: "already_consumed",
      ok: false,
      code: "execution_round_already_consumed",
      message: "该任务执行轮次已消费，禁止重试重复执行",
    };
  }

  const record = policy.local_confirmations?.[key];
  if (!record) {
    return { status: "missing", ok: false, code: "local_confirmation_required", message: "等待本机显式确认该任务执行轮次" };
  }

  const expectedSig = signHostedConfirmationRecord(secret, record);
  if (!verifyHmacHexEqual(record.signature, expectedSig)) {
    return {
      status: "invalid",
      ok: false,
      code: "local_confirmation_signature_invalid",
      message: "本机确认签名校验失败（疑似被篡改或伪造），已拒绝执行",
    };
  }

  if (record.decision === "rejected") {
    return { status: "rejected", ok: false, code: "local_confirmation_rejected", message: "本机已拒绝执行该任务" };
  }
  if (record.decision !== "approved") {
    return { status: "invalid", ok: false, code: "local_confirmation_invalid", message: "本机确认决定无效" };
  }
  if (record.used_at !== null && record.used_at !== undefined) {
    return { status: "already_used", ok: false, code: "local_confirmation_already_used", message: "该本机确认已单次消费，禁止重复执行" };
  }
  if (now >= Number(record.expires_at || 0)) {
    return { status: "expired", ok: false, code: "local_confirmation_expired", message: "本机确认已过期，拒绝执行" };
  }

  const normHub = normalizeHostedHubUrl(hubUrl);
  const checks = [
    [record.hub_url === normHub, "local_confirmation_hub_mismatch", "本机确认绑定的中台地址不匹配"],
    [record.device_id === String(deviceId || ""), "local_confirmation_device_mismatch", "本机确认绑定的设备 ID 不匹配"],
    [record.worker_key === String(workerKey || ""), "local_confirmation_worker_mismatch", "本机确认绑定的 Worker 不匹配"],
    [record.task_id === String(taskId || ""), "local_confirmation_task_mismatch", "本机确认绑定的任务 ID 不匹配"],
    [record.execution_round === String(executionRound || ""), "local_confirmation_round_mismatch", "本机确认绑定的执行轮次不匹配"],
    [record.workspace === String(workspace || ""), "local_confirmation_workspace_mismatch", "本机确认绑定的工作区名称不匹配"],
    [record.workspace_real_path === String(workspaceRealPath || ""), "local_confirmation_workspace_mismatch", "本机确认绑定的工作区真实路径不匹配"],
    [record.access_level === String(accessLevel || ""), "local_confirmation_access_mismatch", "本机确认绑定的权限级别不匹配"],
    [record.params_hash === String(paramsHash || ""), "local_confirmation_params_mismatch", "任务内容或参数已变更，原确认已失效"],
    [record.command_hash === String(commandHash || ""), "local_confirmation_command_mismatch", "本地执行命令已变更，原确认已失效"],
    [record.auth_request_id === String(authRequestId || ""), "local_confirmation_auth_request_mismatch", "机主审批请求 ID 不匹配，原确认已失效"],
  ];
  for (const [passed, code, message] of checks) {
    if (!passed) {
      return { status: "mismatch", ok: false, code, message };
    }
  }

  if (consume) {
    record.used_at = now;
    policy.local_confirmations[key] = record;
    policy.consumed_rounds[key] = {
      task_id: String(taskId || ""),
      execution_round: String(executionRound || ""),
      worker_key: String(workerKey || ""),
      params_hash: String(paramsHash || ""),
      confirmation_id: record.confirmation_id,
      consumed_at: now,
    };
    delete policy.pending_confirmations[key];
    saveHostedPolicy(configDir, policy, { fsImpl });
  }

  return {
    status: "approved",
    ok: true,
    code: "",
    confirmation_id: record.confirmation_id,
  };
}

export function findForbiddenHostedCloudParamKeys(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return [];
  const found = [];
  for (const key of Object.keys(params)) {
    if (HOSTED_FORBIDDEN_CLOUD_PARAM_KEYS.includes(key)) {
      found.push(key);
    }
  }
  return found;
}

// 本机离线停用：无需联网即可立即阻止新任务与清理待确认。
export function disableHostedDeviceOffline(configDir, { reason = "disabled_by_user", fsImpl = fs } = {}) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  policy.disabled = true;
  policy.disabled_at = Date.now();
  policy.disabled_reason = String(reason || "disabled_by_user").slice(0, 120);
  policy.pending_confirmations = {};
  for (const [k, rec] of Object.entries(policy.local_confirmations)) {
    if (!rec?.used_at) delete policy.local_confirmations[k];
  }
  return saveHostedPolicy(configDir, policy, { fsImpl });
}

export function enableHostedDeviceLocal(configDir, { fsImpl = fs } = {}) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  if (policy.revoked) {
    throw makePolicyError("该设备已被撤权，无法直接重新启用，请先通过新配对码重新配对", "device_revoked_repair_required", 409);
  }
  policy.disabled = false;
  policy.disabled_at = null;
  policy.disabled_reason = "";
  return saveHostedPolicy(configDir, policy, { fsImpl });
}

function wipeDeviceCredentials(configDir, { fsImpl = fs } = {}) {
  try {
    writeLockedAppEnvVars(configDir, { AH_API_TOKEN: null }, { fsImpl });
  } catch {}
  try {
    const cfg = loadConfigJson(configDir);
    if (cfg && typeof cfg === "object" && Object.prototype.hasOwnProperty.call(cfg, "deviceToken")) {
      delete cfg.deviceToken;
      saveConfigJson(configDir, cfg);
    }
  } catch {}
  invalidateConfigCache(configDir);
}

// 服务端撤权落盘（收到 401/403 或明确撤权码时触发）：立即标记撤权、清凭据、停用本地未消费确认。
export function markHostedDeviceRevokedByHub(
  configDir,
  { reason = "revoked_by_hub", wipeToken = true, fsImpl = fs } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) return null;
  policy.revoked = true;
  policy.revoked_at = Date.now();
  policy.revoked_by = "hub";
  policy.revoked_reason = String(reason || "revoked_by_hub").slice(0, 120);
  policy.disabled = true;
  policy.disabled_at = policy.disabled_at || policy.revoked_at;
  policy.disabled_reason = policy.revoked_reason;
  policy.pending_confirmations = {};
  for (const [k, rec] of Object.entries(policy.local_confirmations)) {
    if (!rec?.used_at) delete policy.local_confirmations[k];
  }
  const saved = saveHostedPolicy(configDir, policy, { fsImpl });
  if (wipeToken) {
    wipeDeviceCredentials(configDir, { fsImpl });
  }
  return saved;
}

// 本机离线撤权并清除凭据：断网状态下仍可独立完成撤权、清空所有授权与会话、轮换签名密钥。
export function revokeHostedDeviceLocal(
  configDir,
  { reason = "revoked_locally", wipeCredentials = true, clearSessions = true, fsImpl = fs } = {}
) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy || policy.corrupted) {
    throw makePolicyError("托管策略未初始化或已损坏", "hosted_policy_unavailable", 400);
  }
  const now = Date.now();
  policy.revoked = true;
  policy.revoked_at = now;
  policy.revoked_by = "local";
  policy.revoked_reason = String(reason || "revoked_locally").slice(0, 120);
  policy.disabled = true;
  policy.disabled_at = now;
  policy.disabled_reason = policy.revoked_reason;
  policy.allowed_workers = {};
  policy.authorized_workspaces = {};
  policy.pending_confirmations = {};
  policy.local_confirmations = {};
  const saved = saveHostedPolicy(configDir, policy, { fsImpl });

  // 把 workers.json 中所有条目强制回置为禁用
  try {
    const workers = loadWorkersJson(configDir);
    if (Array.isArray(workers) && workers.length > 0) {
      saveWorkersJson(
        configDir,
        workers.map((w) => (w && typeof w === "object" ? { ...w, enabled: false } : w))
      );
    }
  } catch {}

  if (wipeCredentials) {
    wipeDeviceCredentials(configDir, { fsImpl });
  }
  if (clearSessions) {
    clearHostedSessionsDir(configDir, { fsImpl });
  }
  // 轮换本机签名密钥，令所有历史确认密码学失效
  try {
    loadOrCreateHostedLocalSecret(configDir, { rotate: true, fsImpl });
  } catch {}

  return {
    policy: saved,
    credentials_wiped: Boolean(wipeCredentials),
    sessions_cleared: Boolean(clearSessions),
    cancellation_notice: HOSTED_CANCELLATION_NOTICE,
  };
}

// 供 local-node API 与 UI 展示的脱敏策略视图（严禁包含任何密钥、HMAC 签名或令牌）。
export function buildSanitizedHostedPolicyView(configDir, { now = Date.now(), fsImpl = fs } = {}) {
  const policy = loadHostedPolicy(configDir, { fsImpl });
  if (!policy) return null;
  const pendingList = Object.values(policy.pending_confirmations || {})
    .filter((p) => p && Number(p.expires_at || 0) > now)
    .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0))
    .map((p) => ({
      confirmation_key: p.confirmation_key,
      hub_url: p.hub_url,
      device_id: p.device_id,
      worker_key: p.worker_key,
      task_id: p.task_id,
      execution_round: p.execution_round,
      workspace: p.workspace,
      workspace_real_path: p.workspace_real_path,
      access_level: p.access_level,
      params_hash: p.params_hash,
      auth_request_id: p.auth_request_id,
      title: p.title,
      input_preview: p.input_preview,
      created_at: p.created_at,
      expires_at: p.expires_at,
    }));

  const recentConfirmations = Object.values(policy.local_confirmations || {})
    .sort((a, b) => (Number(b.issued_at) || 0) - (Number(a.issued_at) || 0))
    .slice(0, 20)
    .map((r) => ({
      confirmation_id: r.confirmation_id,
      worker_key: r.worker_key,
      task_id: r.task_id,
      execution_round: r.execution_round,
      workspace: r.workspace,
      access_level: r.access_level,
      decision: r.decision,
      issued_at: r.issued_at,
      expires_at: r.expires_at,
      used_at: r.used_at ?? null,
    }));

  return {
    version: policy.version,
    hosted: true,
    corrupted: Boolean(policy.corrupted),
    hub_url: policy.hub_url,
    device_id: policy.device_id,
    disabled: Boolean(policy.disabled),
    disabled_at: policy.disabled_at ?? null,
    disabled_reason: policy.disabled_reason || "",
    revoked: Boolean(policy.revoked),
    revoked_at: policy.revoked_at ?? null,
    revoked_by: policy.revoked_by || "",
    revoked_reason: policy.revoked_reason || "",
    remote_settings_forbidden: true,
    transcript_excerpts_forbidden: true,
    scripts_forbidden: true,
    discovered_tools: Array.isArray(policy.discovered_tools) ? policy.discovered_tools : [],
    allowed_workers: policy.allowed_workers || {},
    authorized_workspaces: policy.authorized_workspaces || {},
    pending_confirmations: pendingList,
    recent_confirmations: recentConfirmations,
    updated_at: policy.updated_at || 0,
    cancellation_notice: HOSTED_CANCELLATION_NOTICE,
  };
}
