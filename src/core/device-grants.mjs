// 本机设备授权、三档执行策略（strict / restricted / trusted）、单次本机确认、离线暂停与永久撤权内核（Issue #75 A2 / A3）。
// 仅在短码配对受控目录（config.json 含 paired=true / hosted=true 或存在 device-grants.json）生效；
// 传统自部署配置目录保持原有行为完全不变。
// 核心安全边界：
// 1. 零工具起步：新配对设备初始无任何授权工具或目录，执行端未授权前一律拒绝（零进程启动）。
// 2. 隔离目录白名单：仅允许本机显式授权的非符号链接目录，执行前实时 lstat + realpath 复核，目录失效或真实路径漂移即拒绝。
// 3. 三档执行预设：
//    - strict（严格）：每轮必须经本机单次 HMAC 确认（0600 device-local.secret 绑定中台/设备/工具/任务/轮次/目录/参数/命令/审批），写入或高危另加机主审批。
//    - restricted（受限）：仅对具备可验证受限沙箱能力的 CLI 开放（Codex read-only/workspace-write，Claude read-only 无工具），普通只读自动执行，写入或高危须机主审批，超范围或不可验证工具明确拒绝。
//    - trusted（信任）：须本机显式选择，沿用本地 Worker 模板与原审批/脚本规则（仍受已授权隔离目录与暂停/撤权约束，不由远程设置开启）。
// 4. 授权变更即时失效：每工具绑定 grant_id + grant_generation，变更档位或撤销重授后旧会话与热池立即失效，单工具撤权仅中止该工具在途执行不影响其他工具。
// 5. 离线可用与永久撤权：离线可随时暂停/恢复；永久撤权立即清空授权、强制禁用 workers.json、清除凭据与会话目录、轮换本机确认密钥，重连须重新配对并重新授权。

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
import { redactSensitiveText } from "./receipt.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import { isT3Worker, parseTrustedFolderPath, validateWorkspaceName } from "./workspace.mjs";

export const DEVICE_GRANTS_VERSION = 1;
export const DEVICE_GRANTS_FILE = "device-grants.json";
export const DEVICE_LOCAL_SECRET_FILE = "device-local.secret";

export const GRANT_MODES = Object.freeze(["strict", "restricted", "trusted"]);
export const GRANT_ACCESS_LEVELS = Object.freeze(["read-only", "workspace-write"]);
export const DEFAULT_GRANT_MODE = "restricted";
export const DEFAULT_GRANT_ACCESS_LEVEL = "read-only";

export const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;
export const MAX_CONFIRMATION_TTL_MS = 60 * 60 * 1000;
export const MAX_CONSUMED_ROUNDS = 500;
export const MAX_LOCAL_CONFIRMATIONS = 200;
export const MAX_PENDING_CONFIRMATIONS = 100;

export const WORKER_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export const FORBIDDEN_GRANT_PARAM_KEYS = Object.freeze([
  "local_confirmation",
  "localConfirmation",
  "local_confirmed",
  "localConfirmed",
  "hosted_policy",
  "hostedPolicy",
  "device_grants",
  "deviceGrants",
  "grant_mode",
  "grantMode",
  "access_level",
  "accessLevel",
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

export const TRUSTED_MODE_NOTICE = Object.freeze({
  zh: "信任模式会沿用本机 Worker 原始模板与既有审批规则（不附加 CLI 沙箱约束，也不强制每轮本机确认），仅在完全信任当前连接的中台时由本机显式开启，绝不由远程设置启用。",
  en: "Trusted mode keeps the local worker's original command template and approval policy (no extra CLI sandbox or per-round local confirmation). Only enable it explicitly on this machine when you fully trust the connected Hub; it can never be enabled remotely.",
});

// 按工具能力定义可验证的受限沙箱命令模板（提取自 #287 hosted-device-policy.mjs）。
// 仅具备确定性沙箱参数的 CLI 才纳入此表；无法验证沙箱隔离的 CLI（如 T3、未知/自定义命令）不标注为受限可用，也不全局禁用。
export const GRANT_SANDBOX_PROFILES = Object.freeze({
  codex: Object.freeze({
    specKey: "codex",
    label: "Codex CLI",
    supportedAccessLevels: Object.freeze(["read-only", "workspace-write"]),
    defaultAccessLevel: "read-only",
    outputMode: "jsonl",
    modelFlag: "-m",
    templates: Object.freeze({
      "read-only": "{bin} exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      "workspace-write": "{bin} exec --sandbox workspace-write --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    }),
    // Codex exec resume 在部分版本不接受独立 --sandbox 旗标；受限/严格模式禁用续聊命令以防绕过沙箱。
    resumeTemplates: Object.freeze({
      "read-only": "",
      "workspace-write": "",
    }),
    summaryZh: "Codex CLI 受限沙箱（read-only / workspace-write），仅限已授权隔离目录，禁全权限标志",
    summaryEn: "Codex CLI sandboxed mode (read-only / workspace-write), authorized directory only, no full-permission flags",
  }),
  claude: Object.freeze({
    specKey: "claude",
    label: "Claude Code",
    supportedAccessLevels: Object.freeze(["read-only"]),
    defaultAccessLevel: "read-only",
    outputMode: "jsonl",
    modelFlag: "--model",
    templates: Object.freeze({
      "read-only": '{bin} -p --output-format stream-json --verbose --permission-mode plan --tools "" {model_args} {thinking_args} {schema_args}',
    }),
    resumeTemplates: Object.freeze({
      "read-only": '{bin} --resume {session} -p --output-format stream-json --verbose --permission-mode plan --tools "" {model_args} {thinking_args} {schema_args}',
    }),
    summaryZh: 'Claude Code 严格只读无工具模式（--permission-mode plan --tools ""），仅开放只读分析（不等同于代码审查工具）',
    summaryEn: 'Claude Code strict read-only no-tools mode (--permission-mode plan --tools ""), read-only only',
  }),
});

// 兼容 A2 既有导出：默认只读模板视图。
export const CONTROLLED_CLI_TEMPLATES = Object.freeze({
  codex: Object.freeze({
    specKey: "codex",
    label: GRANT_SANDBOX_PROFILES.codex.label,
    outputMode: GRANT_SANDBOX_PROFILES.codex.outputMode,
    modelFlag: GRANT_SANDBOX_PROFILES.codex.modelFlag,
    command: GRANT_SANDBOX_PROFILES.codex.templates["read-only"],
    summaryZh: GRANT_SANDBOX_PROFILES.codex.summaryZh,
    summaryEn: GRANT_SANDBOX_PROFILES.codex.summaryEn,
  }),
  claude: Object.freeze({
    specKey: "claude",
    label: GRANT_SANDBOX_PROFILES.claude.label,
    outputMode: GRANT_SANDBOX_PROFILES.claude.outputMode,
    modelFlag: GRANT_SANDBOX_PROFILES.claude.modelFlag,
    command: GRANT_SANDBOX_PROFILES.claude.templates["read-only"],
    summaryZh: GRANT_SANDBOX_PROFILES.claude.summaryZh,
    summaryEn: GRANT_SANDBOX_PROFILES.claude.summaryEn,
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

// 进程内按规范化 configDir 隔离的变更监听器，让同进程 DeviceDaemon 瞬间感知暂停、恢复、撤权与确认决定。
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

export function buildGrantFingerprint(grant) {
  if (!grant || typeof grant !== "object") return "";
  const id = String(grant.grant_id || "");
  const gen = Number(grant.grant_generation) || 1;
  const mode = String(grant.mode || DEFAULT_GRANT_MODE);
  const level = String(grant.access_level || DEFAULT_GRANT_ACCESS_LEVEL);
  const wsEntries = Object.entries(grant.workspaces || {})
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, ws]) => `${name}=${String(ws?.real_path || "")}`);
  return `${id}:g${gen}:${mode}:${level}:${wsEntries.join(",")}`;
}

export function buildGrantSessionContextKey(hubUrl, deviceId, contextId, grantOpts = null) {
  const ctx = String(contextId || "").trim();
  if (!ctx) return "";
  const devSlug = sanitizeSlug(deviceId || "device", "device");
  const base = `grant:${grantHubFingerprint(hubUrl)}:${devSlug}`;
  if (grantOpts && typeof grantOpts === "object") {
    const gid = String(grantOpts.grantId ?? grantOpts.grant_id ?? "").trim();
    const ggen = Number(grantOpts.grantGeneration ?? grantOpts.grant_generation ?? 0);
    const mode = String(grantOpts.mode || "").trim();
    const level = String(grantOpts.accessLevel ?? grantOpts.access_level ?? "").trim();
    if (gid || ggen > 0 || mode || level) {
      return `${base}:${gid || "nogid"}:g${ggen || 1}:${mode || "def"}:${level || "def"}:${ctx}`;
    }
  }
  return `${base}:${ctx}`;
}

export function deviceGrantsPath(configDir) {
  return path.join(String(configDir || ""), DEVICE_GRANTS_FILE);
}

export function deviceLocalSecretPath(configDir) {
  return path.join(String(configDir || ""), DEVICE_LOCAL_SECRET_FILE);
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
      return true;
    }
  } catch {}
  return false;
}

// 区分「本机 Hub 自带授权执行池」与「远程短码配对电脑」：
// 仅 config.json 显式 mode="hub"（或调用方传入 mode="hub"）且未标记 paired/hosted 视为本机中台电脑；
// paired=true / hosted=true 始终视为远端配对设备。
export function isLocalHubGrantDevice(configDir, { cfg = null, mode = "", fsImpl = fs } = {}) {
  const loaded = cfg && typeof cfg === "object"
    ? cfg
    : (configDir && fsImpl ? (() => { try { return loadConfigJson(configDir); } catch { return null; } })() : null);
  if (loaded?.paired === true || loaded?.hosted === true) return false;
  return mode === "hub" || loaded?.mode === "hub";
}

export function isRemotePairedDevice(configDir, { cfg = null, mode = "", fsImpl = fs } = {}) {
  if (!isPairedGrantDevice(configDir, { cfg, fsImpl })) return false;
  return !isLocalHubGrantDevice(configDir, { cfg, mode, fsImpl });
}

export function findForbiddenGrantParamKeys(params) {
  if (!params || typeof params !== "object") return [];
  const found = [];
  const seen = new WeakSet();
  const stack = [{ node: params, prefix: "" }];
  while (stack.length > 0) {
    const { node, prefix } = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        const item = node[i];
        if (item && typeof item === "object") {
          stack.push({ node: item, prefix: `${prefix}[${i}]` });
        }
      }
      continue;
    }
    for (const [key, val] of Object.entries(node)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (FORBIDDEN_GRANT_PARAM_KEYS.includes(key)) {
        found.push(fullKey);
      } else if (
        key === "mode" &&
        typeof val === "string" &&
        GRANT_MODES.includes(val.trim().toLowerCase())
      ) {
        found.push(fullKey);
      }
      if (val && typeof val === "object") {
        stack.push({ node: val, prefix: fullKey });
      }
    }
  }
  return found;
}

function assertSafeLocalFileTarget(filePath, fsImpl = fs) {
  const parent = path.dirname(filePath);
  try {
    if (fsImpl.lstatSync(parent).isSymbolicLink()) {
      throw makeGrantError(`拒绝通过符号链接目录写入文件: ${parent}`, "symlink_target_forbidden", 400);
    }
  } catch (err) {
    if (err?.code === "symlink_target_forbidden") throw err;
    if (err?.code !== "ENOENT") throw err;
  }
  try {
    const st = fsImpl.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw makeGrantError(`拒绝向符号链接目标写入文件: ${filePath}`, "symlink_target_forbidden", 400);
    }
    if (st.isDirectory()) {
      throw makeGrantError(`目标路径是目录而非文件: ${filePath}`, "EISDIR", 400);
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

// 仅保存在本机 0600 文件中的确认签名密钥，永不上报中台。
export function loadOrCreateDeviceLocalSecret(configDir, { rotate = false, fsImpl = fs } = {}) {
  const file = deviceLocalSecretPath(configDir);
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

export function readDeviceLocalSecret(configDir, { fsImpl = fs } = {}) {
  const file = deviceLocalSecretPath(configDir);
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

export function parseStrictWindowsCommand(command) {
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

function looksLikeWindowsDriveCommand(raw) {
  return /^['"]?[A-Za-z]:[\\/]/.test(String(raw || "").trim());
}

function parseGrantCommand(rawCommand, { platform = process.platform, allowDriveHeuristic = false } = {}) {
  const raw = String(rawCommand || "").trim();
  if (!raw) return null;
  const useWin = platform === "win32" || (allowDriveHeuristic && looksLikeWindowsDriveCommand(raw));
  return useWin ? parseStrictWindowsCommand(raw) : parseDirectPosixCommand(raw);
}

// 统一查找 node 命令行里的目标脚本下标：仅允许 NODE_SAFE_FLAGS，拒绝任意其他 -flag 以防参数混淆。
function findNodeScriptArgIndex(args = []) {
  for (let j = 0; j < args.length; j += 1) {
    const a = String(args[j] ?? "");
    if (a.startsWith("-")) {
      if (!NODE_SAFE_FLAGS.has(a)) {
        return { scriptIdx: -1, invalidFlag: a };
      }
      continue;
    }
    return { scriptIdx: j, invalidFlag: "" };
  }
  return { scriptIdx: -1, invalidFlag: "" };
}

function quoteGrantCommandToken(tok, { platform = process.platform } = {}) {
  const s = String(tok || "");
  if (!s) return "";
  const isWin = platform === "win32" || /^[A-Za-z]:[\\/]/.test(s);
  // Windows 短路径（如 RUNNER~1）和括号即使不含空格，也需要引号才能通过受限命令复核。
  if (!/\s/.test(s) && !(isWin && WIN_UNQUOTED_META_RE.test(s))) return s;
  if (isWin) {
    if (s.includes('"') || s.endsWith("\\") || WIN_DQUOTE_META_RE.test(s)) return "";
    return `"${s}"`;
  }
  if (!/[$`\\"]/.test(s)) return `"${s}"`;
  if (!s.includes("'")) return `'${s}'`;
  return "";
}

function isScriptLikeWorker(worker) {
  if (!worker || typeof worker !== "object") return false;
  if (isScriptWorker(worker)) return true;
  return String(worker.type || "").trim().toLowerCase() === "script";
}

function parseGrantTemplateCommand(
  rawCommand,
  { platform = process.platform, allowDriveHeuristic = false, isRendered = false } = {}
) {
  const raw = String(rawCommand || "").trim();
  if (!raw) return null;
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
  const parsed = parseGrantCommand(parseInput, { platform, allowDriveHeuristic });
  if (!parsed) return null;
  return { parsed, binSentinel, argSentinel };
}

function extractLeadingBinToken(rawCommand, { platform = process.platform } = {}) {
  const trimmed = String(rawCommand || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{bin}") && (trimmed.length === 5 || /\s/.test(trimmed[5]))) {
    return "{bin}";
  }
  const tpl = parseGrantTemplateCommand(trimmed, { platform, allowDriveHeuristic: true, isRendered: false });
  if (!tpl?.parsed?.file) return "";
  const { parsed, binSentinel, argSentinel } = tpl;
  if (argSentinel && parsed.file === argSentinel) return "";
  if (binSentinel && parsed.file === binSentinel) return "{bin}";
  const exeBase = stripBaseExeLower(parsed.file);
  if (exeBase === "node") {
    const { scriptIdx } = findNodeScriptArgIndex(parsed.args);
    if (scriptIdx < 0) return "";
    const scriptTok = String(parsed.args[scriptIdx] ?? "");
    if (!scriptTok || ENV_ASSIGN_RE.test(scriptTok) || (argSentinel && scriptTok === argSentinel)) return "";
    const f = quoteGrantCommandToken(parsed.file, { platform });
    const s = quoteGrantCommandToken(scriptTok, { platform });
    if (!f || !s) return "";
    const safeFlags = parsed.args.slice(0, scriptIdx).map((fl) => String(fl));
    return [f, ...safeFlags, s].join(" ");
  }
  return quoteGrantCommandToken(parsed.file, { platform });
}

function extractEffectiveBinaryBase(rawCommand, { platform = process.platform } = {}) {
  const trimmed = String(rawCommand || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{bin}") && (trimmed.length === 5 || /\s/.test(trimmed[5]))) {
    return "{bin}";
  }
  const tpl = parseGrantTemplateCommand(trimmed, { platform, allowDriveHeuristic: true, isRendered: false });
  if (!tpl?.parsed?.file) return "";
  const { parsed, binSentinel, argSentinel } = tpl;
  if (argSentinel && parsed.file === argSentinel) return "";
  if (binSentinel && parsed.file === binSentinel) return "{bin}";
  const exeBase = stripBaseExeLower(parsed.file);
  if (exeBase === "node") {
    const { scriptIdx } = findNodeScriptArgIndex(parsed.args);
    if (scriptIdx < 0) return "";
    const scriptTok = String(parsed.args[scriptIdx] ?? "");
    if (!scriptTok || ENV_ASSIGN_RE.test(scriptTok) || (argSentinel && scriptTok === argSentinel)) return "";
    return stripBaseExeLower(scriptTok);
  }
  return exeBase;
}

function formatBinToken(binToken, { platform = process.platform } = {}) {
  const s = String(binToken || "").trim();
  if (!s) return "";
  if (s === "{bin}") return "{bin}";
  const parsed = parseGrantCommand(s, { platform, allowDriveHeuristic: true });
  if (!parsed?.file) return "";
  const exeBase = stripBaseExeLower(parsed.file);
  if (exeBase === "node") {
    const { scriptIdx } = findNodeScriptArgIndex(parsed.args);
    if (scriptIdx < 0 || scriptIdx !== parsed.args.length - 1) return "";
    const scriptTok = String(parsed.args[scriptIdx] ?? "");
    if (!scriptTok || ENV_ASSIGN_RE.test(scriptTok)) return "";
    const f = quoteGrantCommandToken(parsed.file, { platform });
    const sc = quoteGrantCommandToken(scriptTok, { platform });
    if (!f || !sc) return "";
    const safeFlags = parsed.args.slice(0, scriptIdx).map((fl) => String(fl));
    return [f, ...safeFlags, sc].join(" ");
  }
  if (parsed.args.length !== 0) return "";
  return quoteGrantCommandToken(parsed.file, { platform });
}

function normalizeCliSpecKey(worker) {
  if (!worker || typeof worker !== "object") return "";
  if (isScriptLikeWorker(worker)) return "";
  const spec = resolveWorkerCliSpec(worker);
  const raw = String(spec?.key || worker.platform || worker.preset || worker.key || "").trim().toLowerCase();
  if (raw === "claude-code" || raw === "claude") return "claude";
  if (raw === "codex") return "codex";
  if (raw === "t3") return "t3";
  return raw;
}

// 评估单个 Worker 在本机授权下的真实沙箱与严格模式能力：
// 1. 核对实际可执行程序 basename 与内置 CLI 能力一致，避免把未知命令误判为可沙箱化 CLI。
// 2. 非沙箱化工具同步复用 validateGrantCommandForMode(strict) 校验，保证 UI/能力接口的 strict 选项与实际提交 100% 一致。
export function evaluateToolGrantCapabilities(worker, { platform = process.platform } = {}) {
  if (!worker || typeof worker !== "object") {
    return {
      specKey: "",
      isScript: false,
      isT3: false,
      sandboxSupported: false,
      strictSupported: false,
      profile: null,
      supportedAccessLevels: [],
      supportedModes: [],
      defaultAccessLevel: "",
      reason: "invalid_worker",
      strictBlockedReason: "invalid_worker",
      summaryZh: "Worker 配置无效",
      summaryEn: "Invalid worker configuration",
    };
  }
  if (isScriptLikeWorker(worker)) {
    return {
      specKey: "script",
      isScript: true,
      isT3: false,
      sandboxSupported: false,
      strictSupported: false,
      profile: null,
      supportedAccessLevels: [],
      supportedModes: ["trusted"],
      defaultAccessLevel: "workspace-write",
      reason: "script_worker_trusted_only",
      strictBlockedReason: "script_worker_trusted_only",
      summaryZh: "快捷脚本无受限沙箱模板，仅可在显式选择「信任模式」时沿用原审批与脚本规则运行",
      summaryEn: "Script workers have no sandbox template and only run under explicit Trusted mode with original approval rules",
    };
  }
  const t3Flag = isT3Worker(worker);
  const specKey = t3Flag ? "t3" : normalizeCliSpecKey(worker);
  const profile = t3Flag ? null : (GRANT_SANDBOX_PROFILES[specKey] || null);
  const cmdToCheck = String(worker.command || "").trim();
  const effectiveCmdToCheck = cmdToCheck || String(worker.local_command || "").trim();
  const binBase = extractEffectiveBinaryBase(effectiveCmdToCheck, { platform });
  const binMatchesProfile = Boolean(
    profile &&
      (binBase === profile.specKey || (binBase === "{bin}" && specKey === profile.specKey))
  );

  if (profile && binMatchesProfile) {
    return {
      specKey: profile.specKey,
      isScript: false,
      isT3: false,
      sandboxSupported: true,
      strictSupported: true,
      profile,
      supportedAccessLevels: [...profile.supportedAccessLevels],
      supportedModes: ["strict", "restricted", "trusted"],
      defaultAccessLevel: profile.defaultAccessLevel,
      reason: "",
      strictBlockedReason: "",
      summaryZh: profile.summaryZh,
      summaryEn: profile.summaryEn,
    };
  }

  const strictCheck = (() => {
    if (!cmdToCheck) {
      return {
        ok: false,
        code: String(worker.grant_command_blocked_reason || "empty_or_invalid_command"),
        message: "当前没有可用于严格模式的受控命令",
      };
    }
    const usePlatform = platform === "win32" || looksLikeWindowsDriveCommand(cmdToCheck) ? "win32" : platform;
    const cmdRes = validateGrantCommandForMode(cmdToCheck, {
      mode: "strict",
      accessLevel: "workspace-write",
      specKey,
      sandboxRequired: false,
      platform: usePlatform,
      isRendered: false,
    });
    if (!cmdRes.ok) return cmdRes;
    const resumeCmd = String(worker.resume_command || "").trim();
    if (resumeCmd) {
      const resPlatform = platform === "win32" || looksLikeWindowsDriveCommand(resumeCmd) ? "win32" : platform;
      const resCheck = validateGrantCommandForMode(resumeCmd, {
        mode: "strict",
        accessLevel: "workspace-write",
        specKey,
        sandboxRequired: false,
        platform: resPlatform,
        isRendered: false,
      });
      if (!resCheck.ok) return resCheck;
    }
    return { ok: true };
  })();

  if (!strictCheck.ok) {
    const blockedCode = String(worker.grant_command_blocked_reason || strictCheck.code || "strict_command_unavailable");
    const reasonDetailZh = blockedCode === "full_permission_command_forbidden"
      ? "默认命令包含全权限参数，且暂无已验证的严格模板"
      : blockedCode === "unsafe_command_forbidden"
        ? "默认命令无法零壳安全直跑，且暂无已验证的严格模板"
        : `当前命令未通过严格模式校验（${blockedCode}）`;
    const reasonDetailEn = blockedCode === "full_permission_command_forbidden"
      ? "the default command uses full-permission flags and no verified strict template is available"
      : blockedCode === "unsafe_command_forbidden"
        ? "the default command cannot run safely without a shell and no verified strict template is available"
        : `the current command failed strict-mode validation (${blockedCode})`;
    return {
      specKey,
      isScript: false,
      isT3: t3Flag,
      sandboxSupported: false,
      strictSupported: false,
      profile: null,
      supportedAccessLevels: [],
      supportedModes: ["trusted"],
      defaultAccessLevel: "workspace-write",
      reason: blockedCode,
      strictBlockedReason: blockedCode,
      summaryZh: `${t3Flag ? "T3 Code" : "该工具"}无受限沙箱能力；同时${reasonDetailZh}，因此「严格模式」不可用。如需使用请显式选择「信任模式」（不会自动切换）`,
      summaryEn: `${t3Flag ? "T3 Code" : "This tool"} has no verified CLI sandbox, and Strict mode is unavailable because ${reasonDetailEn}. Choose Trusted mode explicitly if you trust this Hub (no automatic fallback).`,
    };
  }

  if (t3Flag) {
    return {
      specKey: "t3",
      isScript: false,
      isT3: true,
      sandboxSupported: false,
      strictSupported: true,
      profile: null,
      supportedAccessLevels: [],
      supportedModes: ["strict", "trusted"],
      defaultAccessLevel: "workspace-write",
      reason: "sandbox_not_guaranteed",
      strictBlockedReason: "",
      summaryZh: "T3 Code 无法提供 CLI 级只读/写入沙箱约束，不支持受限模式；请选择「严格模式」或显式选择「信任模式」",
      summaryEn: "T3 Code cannot enforce CLI-level sandbox isolation and does not support Restricted mode; choose Strict or explicit Trusted mode",
    };
  }

  return {
    specKey,
    isScript: false,
    isT3: false,
    sandboxSupported: false,
    strictSupported: true,
    profile: null,
    supportedAccessLevels: [],
    supportedModes: ["strict", "trusted"],
    defaultAccessLevel: "workspace-write",
    reason: "sandbox_not_guaranteed",
    strictBlockedReason: "",
    summaryZh: "该命令无法证实受限沙箱隔离，不支持受限模式；请选择「严格模式」（每轮本机确认）或显式选择「信任模式」",
    summaryEn: "This command cannot verify sandbox isolation and does not support Restricted mode; choose Strict or explicit Trusted mode",
  };
}

export function buildGrantRestrictedCommand(specKey, binToken, { accessLevel = "read-only", platform = process.platform } = {}) {
  const key = String(specKey || "").trim().toLowerCase() === "claude-code" ? "claude" : String(specKey || "").trim().toLowerCase();
  const profile = GRANT_SANDBOX_PROFILES[key] || null;
  if (!profile) return "";
  const tpl = profile.templates[accessLevel];
  if (!tpl) return "";
  const safeBin = formatBinToken(binToken || profile.specKey, { platform });
  if (!safeBin) return "";
  return tpl.replace(/\{bin\}/g, () => safeBin);
}

export function buildGrantRestrictedResumeCommand(specKey, binToken, { accessLevel = "read-only", platform = process.platform } = {}) {
  const key = String(specKey || "").trim().toLowerCase() === "claude-code" ? "claude" : String(specKey || "").trim().toLowerCase();
  const profile = GRANT_SANDBOX_PROFILES[key] || null;
  if (!profile) return "";
  const tpl = profile.resumeTemplates?.[accessLevel] || "";
  if (!tpl) return "";
  const safeBin = formatBinToken(binToken || profile.specKey, { platform });
  if (!safeBin) return "";
  return tpl.replace(/\{bin\}/g, () => safeBin);
}

// 校验命令的零壳直跑与安全性；根据 mode / accessLevel / specKey 施加对应约束：
// - trusted（显式信任）：仅校验非空、无控制字符、零壳直跑且非壳包装器（允许本地原始全权限参数与续聊）。
// - restricted / strict（有沙箱能力 CLI）：强制要求匹配沙箱标志（Codex --sandbox <level>，Claude --tools ""/--no-tools）并禁止全权限参数。
// - strict（无沙箱能力 CLI）或 A2 默认校验：禁止壳包装器与全权限标志。
export function validateGrantCommandForMode(
  command,
  {
    mode = "restricted",
    accessLevel = "read-only",
    specKey = "",
    sandboxRequired = false,
    platform = process.platform,
    isRendered = false,
  } = {}
) {
  const raw = String(command || "").trim();
  if (!raw || /[\r\n\0]/.test(raw)) {
    return { ok: false, code: "empty_or_invalid_command", message: "执行命令为空或包含非法控制字符" };
  }

  const tpl = parseGrantTemplateCommand(raw, { platform, allowDriveHeuristic: false, isRendered });
  if (!tpl) {
    return { ok: false, code: "unsafe_command_forbidden", message: "命令包含禁止的 Shell 元字符或无法零壳直跑" };
  }
  const { parsed, binSentinel, argSentinel } = tpl;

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
    const { scriptIdx, invalidFlag } = findNodeScriptArgIndex(args);
    if (invalidFlag) {
      return { ok: false, code: "unsafe_command_forbidden", message: `禁止的 Node 运行参数: ${invalidFlag}` };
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

  // 显式信任模式沿用本地 Worker 模板（通过零壳直跑与非壳包装器校验即放行）。
  if (mode === "trusted") {
    return { ok: true };
  }

  const normSpec = String(specKey || "").trim().toLowerCase() === "claude-code"
    ? "claude"
    : String(specKey || "").trim().toLowerCase();
  const profile = GRANT_SANDBOX_PROFILES[normSpec] || null;
  if (sandboxRequired) {
    if (!profile) {
      return { ok: false, code: "sandbox_not_guaranteed", message: "该工具无法验证受限沙箱能力，不支持受限执行" };
    }
    if (!profile.supportedAccessLevels.includes(accessLevel)) {
      return {
        ok: false,
        code: "access_level_unsupported",
        message: `${profile.label} 在受限模式下不支持权限级别: ${accessLevel}`,
      };
    }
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
      const normSandbox = val.trim().toLowerCase();
      if (normSandbox === "danger-full-access") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 --sandbox danger-full-access" };
      }
      sandboxValues.push(normSandbox);
      continue;
    }
    if (flagLower.startsWith("-s") && !flagLower.startsWith("--") && flagLower.length > 2) {
      const normSandbox = tok.slice(2).trim().toLowerCase();
      if (normSandbox === "danger-full-access") {
        return { ok: false, code: "full_permission_command_forbidden", message: "受控模式禁止 -s danger-full-access" };
      }
      sandboxValues.push(normSandbox);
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

  if (sandboxRequired && profile) {
    if (profile.specKey === "codex") {
      if (sandboxValues.length === 0) {
        return { ok: false, code: "sandbox_flag_missing", message: `Codex 受限模式必须显式声明 --sandbox ${accessLevel}` };
      }
      if (sandboxValues.some((v) => v !== accessLevel)) {
        return { ok: false, code: "sandbox_mismatch", message: `Codex --sandbox 值与已授权级别 ${accessLevel} 不一致` };
      }
      return { ok: true, specKey: "codex", accessLevel };
    }
    if (profile.specKey === "claude") {
      if (accessLevel !== "read-only") {
        return { ok: false, code: "access_level_unsupported", message: "Claude Code 受限模式仅支持只读无工具模式" };
      }
      if (!claudeToolsDisabled || claudeHasNonEmptyTools) {
        return { ok: false, code: "sandbox_flag_missing", message: 'Claude Code 受限模式必须声明 --tools "" 或 --no-tools' };
      }
      return { ok: true, specKey: "claude", accessLevel };
    }
  }

  return { ok: true };
}

// 兼容 A2 导出：校验单条受控命令字符串（禁止壳元字符/包装器与全权限标志）。
export function validateGrantCommandString(command, { platform = process.platform, isRendered = false } = {}) {
  return validateGrantCommandForMode(command, {
    mode: "strict",
    sandboxRequired: false,
    platform,
    isRendered,
  });
}

// 兼容 A2 导出并扩展 A3 mode/accessLevel 校验。
export function validateGrantWorkerCommand(
  worker,
  { mode = "", accessLevel = "read-only", sandboxRequired = false, platform = process.platform } = {}
) {
  if (!worker || typeof worker !== "object") {
    return { ok: false, code: "invalid_worker", message: "Worker 配置无效" };
  }
  const normMode = String(mode || "").trim().toLowerCase();
  if (isScriptLikeWorker(worker) && normMode !== "trusted") {
    return { ok: false, code: "script_worker_forbidden", message: "受限/严格模式不开放脚本 Worker（如需运行请在信任模式下显式授权）" };
  }
  const caps = evaluateToolGrantCapabilities(worker);
  const checkOpts = {
    mode: normMode || "restricted",
    accessLevel,
    specKey: caps.specKey,
    sandboxRequired: Boolean(sandboxRequired),
    platform,
    isRendered: false,
  };
  const cmdCheck = validateGrantCommandForMode(worker.command, checkOpts);
  if (!cmdCheck.ok) return cmdCheck;

  if (worker.resume_command && String(worker.resume_command).trim()) {
    const resumeCheck = validateGrantCommandForMode(worker.resume_command, checkOpts);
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

// 统一解析受控设备下最终生效的 Worker 配置，确保冷启动、热复用、恢复、纠偏、格式修复与同步均走同一策略。
export function resolveEffectiveGrantedWorker(worker, grant, { platform = process.platform } = {}) {
  if (!worker || typeof worker !== "object") {
    return { ok: false, code: "invalid_worker", message: "Worker 配置无效" };
  }
  if (!grant || typeof grant !== "object" || grant.enabled === false) {
    return { ok: false, code: "worker_not_authorized", message: `Worker「${worker.key || ""}」尚未在本机显式授权` };
  }
  if (!GRANT_MODES.includes(grant.mode) || grant.legacy_a2_compat) return { ok: false, code: "grant_upgrade_required", message: "旧授权不可用，请重新配对并显式授权" };
  const mode = grant.mode;
  const caps = evaluateToolGrantCapabilities(worker);
  const accessLevel = GRANT_ACCESS_LEVELS.includes(grant.access_level)
    ? grant.access_level
    : (mode === "trusted" ? "workspace-write" : (caps.defaultAccessLevel || DEFAULT_GRANT_ACCESS_LEVEL));

  if (mode === "trusted") {
    if (accessLevel !== "workspace-write") return { ok: false, code: "access_level_unsupported", message: "信任模式无法保证只读" };
    const localCmd = String(worker.local_command || worker.command || "").trim();
    const localResume = worker.local_resume_command !== undefined
      ? String(worker.local_resume_command || "")
      : String(worker.resume_command || "");
    const effective = {
      ...worker,
      command: localCmd,
      resume_command: localResume,
      enabled: true,
    };
    return {
      ok: true,
      mode,
      accessLevel,
      sandboxEnforced: false,
      caps,
      worker: effective,
    };
  }

  // strict 或 restricted：先拦截脚本
  if (caps.isScript) {
    return { ok: false, code: "script_worker_forbidden", message: "受限/严格模式不开放脚本 Worker" };
  }

  if (mode === "restricted" && !caps.sandboxSupported) {
    return {
      ok: false,
      code: "sandbox_not_guaranteed",
      message: `工具「${worker.key}」无法验证受限沙箱能力，不支持受限模式`,
    };
  }

  if (caps.sandboxSupported) {
    if (!caps.supportedAccessLevels.includes(accessLevel)) {
      return {
        ok: false,
        code: "access_level_unsupported",
        message: `${caps.profile.label} 不支持权限级别: ${accessLevel}`,
      };
    }
    // 校验当前磁盘命令是否符合该档位沙箱要求（防磁盘被篡改为全权限标志或错误沙箱档位）
    const currentCheck = validateGrantCommandForMode(worker.command, {
      mode,
      accessLevel,
      specKey: caps.specKey,
      sandboxRequired: true,
      platform,
      isRendered: false,
    });
    if (!currentCheck.ok) {
      return currentCheck;
    }
    const restrictedResume = worker.resume_command && String(worker.resume_command).trim()
      ? String(worker.resume_command).trim()
      : "";
    if (restrictedResume) {
      const resCheck = validateGrantCommandForMode(restrictedResume, {
        mode,
        accessLevel,
        specKey: caps.specKey,
        sandboxRequired: true,
        platform,
        isRendered: false,
      });
      if (!resCheck.ok) {
        return {
          ok: false,
          code: resCheck.code,
          message: `续聊命令未通过受限沙箱校验: ${resCheck.message}`,
        };
      }
    }
    const effective = {
      ...worker,
      command: String(worker.command).trim(),
      resume_command: restrictedResume,
      output_mode: caps.profile.outputMode,
      enabled: true,
      save_transcript_excerpts: false,
      workspace_root: "",
    };
    return {
      ok: true,
      mode,
      accessLevel,
      sandboxEnforced: true,
      caps,
      worker: effective,
    };
  }

  // strict + 非沙箱化工具（如 T3）：仅允许非只读声明或未强求只读隔离，且命令不得含全权限/壳包装器
  if (accessLevel === "read-only") {
    return {
      ok: false,
      code: "access_level_unsupported",
      message: `工具「${worker.key}」无法保证只读沙箱隔离，严格模式不支持只读档位`,
    };
  }
  const strictCheck = validateGrantWorkerCommand(worker, {
    mode: "strict",
    accessLevel,
    sandboxRequired: false,
    platform,
  });
  if (!strictCheck.ok) return strictCheck;
  return {
    ok: true,
    mode,
    accessLevel,
    sandboxEnforced: false,
    caps,
    worker: {
      ...worker,
      enabled: true,
      save_transcript_excerpts: false,
      workspace_root: "",
    },
  };
}

// 扫描本机 CLI 时，为受控目录构造「全部禁用 + 保留本地原模板与安全受限模板」的本地条目，绝不自动启用。
export function buildControlledDiscoveredWorkers(discovered = [], { platform = process.platform } = {}) {
  const list = Array.isArray(discovered) ? discovered : [];
  const workers = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || typeof item !== "object" || !item.key) continue;
    if (isScriptLikeWorker(item)) continue;
    const key = String(item.key).trim();
    if (!key || !WORKER_KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);

    const caps = evaluateToolGrantCapabilities(item, { platform });
    const binToken = extractLeadingBinToken(item.command, { platform });
    const scannedModels = normalizeWorkerModelsList(item.models);
    const modelFields = {
      models: scannedModels,
      discovered_models: [...scannedModels],
      default_model: "",
      detected_model: String(item.detected_model || ""),
      default_thinking: "",
      detected_thinking: String(item.detected_thinking || ""),
      thinking_levels: Array.isArray(item.thinking_levels) ? [...item.thinking_levels] : [],
      ...(item.thinking && typeof item.thinking === "object" ? { thinking: { ...item.thinking } } : {}),
    };

    if (caps.sandboxSupported && caps.profile) {
      const restrictedCmd = buildGrantRestrictedCommand(caps.specKey, binToken || key, {
        accessLevel: caps.profile.defaultAccessLevel,
        platform,
      });
      const restrictedResume = buildGrantRestrictedResumeCommand(caps.specKey, binToken || key, {
        accessLevel: caps.profile.defaultAccessLevel,
        platform,
      });
      workers.push({
        key,
        name: String(item.name || caps.profile.label || key),
        platform: String(item.platform || caps.specKey),
        summary: String(item.summary || caps.profile.summaryZh),
        tools: Array.isArray(item.tools) ? [...item.tools] : [],
        ...modelFields,
        command: restrictedCmd,
        resume_command: restrictedResume,
        local_command: String(item.command || restrictedCmd),
        local_resume_command: String(item.resume_command || ""),
        output_mode: caps.profile.outputMode,
        model_flag: String(item.model_flag || caps.profile.modelFlag),
        timeout_sec: Number(item.timeout_sec) || 600,
        save_transcript_excerpts: false,
        workspace_root: "",
        enabled: false,
        grant_managed: true,
        ...(restrictedCmd ? {} : { grant_command_blocked_reason: "unsafe_command_forbidden" }),
      });
    } else {
      const rawCheck = validateGrantCommandString(item.command, { platform });
      const resumeCheck = item.resume_command
        ? validateGrantCommandString(item.resume_command, { platform })
        : { ok: true };
      workers.push({
        key,
        name: String(item.name || key),
        platform: String(item.platform || key),
        summary: String(item.summary || ""),
        tools: Array.isArray(item.tools) ? [...item.tools] : [],
        ...modelFields,
        command: rawCheck.ok ? String(item.command) : "",
        resume_command: rawCheck.ok && resumeCheck.ok && item.resume_command
          ? String(item.resume_command)
          : "",
        local_command: String(item.command || ""),
        local_resume_command: String(item.resume_command || ""),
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

function normalizeCommandSignatureForMerge(rawCommand, { platform = process.platform } = {}) {
  const raw = String(rawCommand || "").trim();
  if (!raw) return "";
  const placeholderPrefix = makeUniqueSentinel(raw, "PH");
  const placeholderMap = new Map();
  const parseInput = raw.replace(PLACEHOLDER_TOKEN_RE, (_m, prefix, name) => {
    const sentinel = `${placeholderPrefix}_${name.toUpperCase()}_END`;
    placeholderMap.set(sentinel, `{${name}}`);
    return `${prefix}${sentinel}`;
  });
  const parsed = parseGrantCommand(parseInput, { platform, allowDriveHeuristic: true });
  if (!parsed?.file) return raw.replace(/\s+/g, " ");
  const restoreSentinel = (tok) => placeholderMap.get(tok) || tok;
  const isWin = platform === "win32" || looksLikeWindowsDriveCommand(raw);
  const normFile = isWin ? restoreSentinel(parsed.file).toLowerCase() : restoreSentinel(parsed.file);
  const isNode = stripBaseExeLower(parsed.file) === "node";
  const scriptIdx = isNode ? findNodeScriptArgIndex(parsed.args).scriptIdx : -1;
  const normArgs = parsed.args.map((a, idx) => {
    const val = restoreSentinel(a);
    if (isWin && isNode && idx === scriptIdx && looksLikeWindowsDriveCommand(val)) {
      return val.toLowerCase();
    }
    return val;
  });
  return JSON.stringify([normFile, ...normArgs]);
}

function normalizeWorkerModelsList(list) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const m = String(raw || "").trim();
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

// 区分「上轮扫描得到的模型」与「机主手工添加的模型」（最小单字段 discovered_models，不引入逐模型墓碑）：
// - 空探测保留既有清单与快照，防止临时离线误清空；
// - 未记录过 discovered_models 的自定义/历史条目绝不误删；
// - 已记录过 discovered_models 时剔除已下线的扫描模型，避免无限累积，同时保留手工添加项与 default_model。
function reconcileWorkerModels(prev, scannedModelsRaw) {
  const prevModels = normalizeWorkerModelsList(prev?.models);
  const scannedModels = normalizeWorkerModelsList(scannedModelsRaw);
  const hasPrevDiscovered = Array.isArray(prev?.discovered_models);
  const prevDiscovered = hasPrevDiscovered ? normalizeWorkerModelsList(prev.discovered_models) : [];
  const prevDiscoveredSet = new Set(prevDiscovered);

  if (scannedModels.length === 0) {
    return {
      models: prevModels,
      ...(hasPrevDiscovered ? { discovered_models: prevDiscovered } : {}),
      modelsChanged: false,
      discoveredChanged: false,
    };
  }

  const manualModels = hasPrevDiscovered
    ? prevModels.filter((m) => !prevDiscoveredSet.has(m))
    : prevModels;
  const nextModels = normalizeWorkerModelsList([...manualModels, ...scannedModels]);
  const modelsChanged =
    nextModels.length !== prevModels.length ||
    nextModels.some((m, i) => m !== prevModels[i]);
  const discoveredChanged =
    !hasPrevDiscovered ||
    scannedModels.length !== prevDiscovered.length ||
    scannedModels.some((m, i) => m !== prevDiscovered[i]);
  return {
    models: nextModels,
    discovered_models: scannedModels,
    modelsChanged,
    discoveredChanged,
  };
}

// 受控模式重新扫描按稳定 key 增量合并：
// - 保留未出现在扫描结果中的脚本、自定义工具与全部个性化设置（含空扫描）；
// - 对同一程序与命令模板保留写入授权、受限/信任模板、自定义模型与个性化字段；
// - 若程序身份或命令变化，绝不自动覆盖命令或转移既有授权，标记 grant_reconfirm_required 等待本机显式重新确认。
export function mergeControlledScannedWorkers(
  existingWorkers = [],
  discoveredWorkers = [],
  { grants = {}, platform = process.platform } = {}
) {
  const existing = Array.isArray(existingWorkers)
    ? existingWorkers.filter((w) => w && typeof w === "object" && w.key)
    : [];
  const scanned = buildControlledDiscoveredWorkers(discoveredWorkers, { platform });
  const scannedByKey = new Map(scanned.map((sw) => [sw.key, sw]));
  const seenKeys = new Set();
  const workers = [];
  const added = [];
  const updated = [];
  const reconfirmRequired = [];

  for (const prev of existing) {
    const key = String(prev.key).trim();
    seenKeys.add(key);
    const sw = scannedByKey.get(key);
    if (!sw) {
      workers.push({ ...prev });
      continue;
    }
    if (isScriptLikeWorker(prev)) {
      workers.push({ ...prev });
      continue;
    }

    const activeGrant = grants && grants[key] && grants[key].enabled !== false ? grants[key] : null;
    const prevSourceCmd = String(prev.local_command || prev.command || "").trim();
    const swSourceCmd = String(sw.local_command || sw.command || "").trim();
    const prevSourceResume = String(
      prev.local_resume_command !== undefined
        ? prev.local_resume_command
        : (prev.local_command ? "" : (prev.resume_command || ""))
    ).trim();
    const swSourceResume = String(sw.local_resume_command || "").trim();

    const prevBinSig = normalizeCommandSignatureForMerge(
      extractLeadingBinToken(prevSourceCmd, { platform }),
      { platform }
    );
    const swBinSig = normalizeCommandSignatureForMerge(
      extractLeadingBinToken(swSourceCmd, { platform }),
      { platform }
    );
    const prevCmdSig = normalizeCommandSignatureForMerge(prevSourceCmd, { platform });
    const swCmdSig = normalizeCommandSignatureForMerge(swSourceCmd, { platform });
    const prevResumeSig = normalizeCommandSignatureForMerge(prevSourceResume, { platform });
    const swResumeSig = normalizeCommandSignatureForMerge(swSourceResume, { platform });

    const sameExactCommand = Boolean(
      prevSourceCmd &&
      swSourceCmd &&
      prevBinSig &&
      prevBinSig === swBinSig &&
      prevCmdSig === swCmdSig &&
      prevResumeSig === swResumeSig
    );

    // 程序身份或命令变化时不自动转移既有授权，也无需为未发布的旧受控格式保留兼容分支。
    if (sameExactCommand) {
      const modelRecon = reconcileWorkerModels(prev, sw.models);
      const next = {
        ...sw,
        ...prev,
        models: modelRecon.models,
        ...(modelRecon.discovered_models !== undefined ? { discovered_models: modelRecon.discovered_models } : {}),
        detected_model: sw.detected_model || prev.detected_model || "",
        detected_thinking: sw.detected_thinking || prev.detected_thinking || "",
        thinking_levels: Array.isArray(prev.thinking_levels) && prev.thinking_levels.length
          ? [...prev.thinking_levels]
          : (Array.isArray(sw.thinking_levels) ? [...sw.thinking_levels] : []),
        enabled: false,
        workspace_root: "",
        save_transcript_excerpts: false,
        grant_managed: true,
      };
      const hadReconfirm = Boolean(
        next.grant_reconfirm_required ||
        next.grant_pending_command ||
        next.grant_command_changed_reason
      );
      delete next.grant_reconfirm_required;
      delete next.grant_pending_command;
      delete next.grant_pending_resume_command;
      delete next.grant_command_changed_reason;
      workers.push(next);
      if (modelRecon.modelsChanged || modelRecon.discoveredChanged || hadReconfirm) updated.push(key);
      continue;
    }

    if (activeGrant || !prev.grant_managed) {
      const reason = prevBinSig && swBinSig && prevBinSig !== swBinSig
        ? "binary_identity_changed"
        : "command_changed";
      const next = {
        ...prev,
        enabled: false,
        workspace_root: "",
        save_transcript_excerpts: false,
        grant_reconfirm_required: true,
        grant_pending_command: swSourceCmd,
        ...(swSourceResume ? { grant_pending_resume_command: swSourceResume } : {}),
        grant_command_changed_reason: reason,
      };
      if (!swSourceResume) delete next.grant_pending_resume_command;
      workers.push(next);
      reconfirmRequired.push(key);
      continue;
    }

    const modelRecon = reconcileWorkerModels(prev, sw.models);
    const next = {
      ...prev,
      command: sw.command,
      resume_command: sw.resume_command,
      local_command: sw.local_command,
      local_resume_command: sw.local_resume_command,
      models: modelRecon.models,
      ...(modelRecon.discovered_models !== undefined ? { discovered_models: modelRecon.discovered_models } : {}),
      detected_model: sw.detected_model || prev.detected_model || "",
      detected_thinking: sw.detected_thinking || prev.detected_thinking || "",
      thinking_levels: Array.isArray(prev.thinking_levels) && prev.thinking_levels.length
        ? [...prev.thinking_levels]
        : (Array.isArray(sw.thinking_levels) ? [...sw.thinking_levels] : []),
      enabled: false,
      workspace_root: "",
      save_transcript_excerpts: false,
      grant_managed: true,
    };
    if (sw.grant_command_blocked_reason) {
      next.grant_command_blocked_reason = sw.grant_command_blocked_reason;
    } else {
      delete next.grant_command_blocked_reason;
    }
    delete next.grant_reconfirm_required;
    delete next.grant_pending_command;
    delete next.grant_pending_resume_command;
    delete next.grant_command_changed_reason;
    workers.push(next);
    updated.push(key);
  }

  for (const sw of scanned) {
    if (seenKeys.has(sw.key)) continue;
    seenKeys.add(sw.key);
    workers.push({
      ...sw,
      enabled: false,
      workspace_root: "",
      save_transcript_excerpts: false,
      grant_managed: true,
    });
    added.push(sw.key);
  }

  return { workers, added, updated, repaired: [], reconfirm_required: reconfirmRequired };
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
        if (realPath.startsWith("/var/folders/") || realPath.startsWith("/private/var/folders/")) {
          continue;
        }
        return { ok: false, code: "sensitive_dir_forbidden", message: `禁止授权系统敏感目录: ${prefix}` };
      }
    }
  }

  return { ok: true, configuredPath, realPath };
}

function pruneMapByTimestamp(mapObj, maxEntries, tsField) {
  const entries = Object.entries(mapObj || {});
  if (entries.length <= maxEntries) return mapObj || {};
  entries.sort((a, b) => (Number(b[1]?.[tsField]) || 0) - (Number(a[1]?.[tsField]) || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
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
    pending_confirmations: {},
    local_confirmations: {},
    consumed_rounds: {},
    updated_at: now,
  };
}

function makeFailClosedGrants(configDir, reason = "grants_corrupted") {
  const binding = resolveBindingFromConfig(configDir);
  return {
    ...createEmptyDeviceGrants({}),
    grant_controlled: true,
    paired: binding.paired,
    is_local_hub: isLocalHubGrantDevice(configDir),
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

    // 旧授权不再推测模式，必须重新配对授权。
    if (!entry.mode || !entry.access_level || entry.legacy_a2_compat) return null;
    let mode = DEFAULT_GRANT_MODE;
    if (entry.mode !== undefined && entry.mode !== null && String(entry.mode).trim() !== "") {
      const m = String(entry.mode).trim().toLowerCase();
      if (!GRANT_MODES.includes(m)) return null;
      mode = m;
    }
    let accessLevel = mode === "trusted" ? "workspace-write" : DEFAULT_GRANT_ACCESS_LEVEL;
    if (entry.access_level !== undefined && entry.access_level !== null && String(entry.access_level).trim() !== "") {
      const lvl = String(entry.access_level).trim().toLowerCase();
      if (!GRANT_ACCESS_LEVELS.includes(lvl)) return null;
      accessLevel = lvl;
    }
    const grantId = String(entry.grant_id || `grt_legacy_${wk}`).trim();
    const grantGen = Math.max(1, Math.trunc(Number(entry.grant_generation) || 1));

    normalized[wk] = {
      worker_key: wk,
      enabled: entry.enabled !== false,
      mode,
      access_level: accessLevel,
      grant_id: grantId,
      grant_generation: grantGen,
      legacy_a2_compat: Boolean(entry.legacy_a2_compat),
      sandbox_enforced: Boolean(entry.sandbox_enforced),
      workspaces: cleanWs,
      workspace_names: workspaceNames,
      granted_at: Number(entry.granted_at) || 0,
      updated_at: Number(entry.updated_at) || Number(entry.granted_at) || 0,
    };
  }
  return normalized;
}

function normalizePlainMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return { ...raw };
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
      grant_controlled: binding.paired,
      is_local_hub: isLocalHubGrantDevice(configDir, { fsImpl }),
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
      paired: binding.paired,
      grant_controlled: true,
      is_local_hub: isLocalHubGrantDevice(configDir, { fsImpl }),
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
      pending_confirmations: normalizePlainMap(raw.pending_confirmations),
      local_confirmations: normalizePlainMap(raw.local_confirmations),
      consumed_rounds: normalizePlainMap(raw.consumed_rounds),
      updated_at: Number(raw.updated_at) || 0,
    };
  } catch {
    return makeFailClosedGrants(configDir, "grants_parse_failed");
  }
}

export function saveDeviceGrants(
  configDir,
  state,
  { fsImpl = fs, eventType = "updated", eventMeta = null, emitEvent = true } = {}
) {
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
    pending_confirmations: pruneMapByTimestamp(state?.pending_confirmations, MAX_PENDING_CONFIRMATIONS, "created_at"),
    local_confirmations: pruneMapByTimestamp(state?.local_confirmations, MAX_LOCAL_CONFIRMATIONS, "issued_at"),
    consumed_rounds: pruneMapByTimestamp(state?.consumed_rounds, MAX_CONSUMED_ROUNDS, "consumed_at"),
    updated_at: now,
  };
  writeJsonAtomic(deviceGrantsPath(configDir), next, 0o600, { fsImpl });
  if (emitEvent) {
    emitDeviceGrantsChanged(configDir, {
      type: eventType,
      state: next,
      ...(eventMeta && typeof eventMeta === "object" ? eventMeta : {}),
    });
  }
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

// 精准清理单个 Worker（或单个 Worker 下某个工作区）的本地会话文件，不影响同设备其他工具会话。
export function clearWorkerSessionsDir(configDir, workerKey, { workspaceName = "", fsImpl = fs } = {}) {
  const cleanKey = String(workerKey || "").trim();
  const cleanWs = String(workspaceName || "").trim();
  if (!configDir || !cleanKey) return 0;
  const sessDir = path.join(String(configDir), "sessions");
  if (!fsImpl.existsSync(sessDir)) return 0;
  const slug = sanitizeSlug(cleanKey, "worker");
  let removed = 0;
  let entries;
  try {
    entries = fsImpl.readdirSync(sessDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const fullPath = path.join(sessDir, name);
    let shouldDelete = false;
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(fullPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.worker_key === cleanKey) {
        if (!cleanWs || parsed.workspace === cleanWs) {
          shouldDelete = true;
        }
      }
    } catch {
      if (!cleanWs && (name.includes(`__${slug}__`) || name.endsWith(`__${slug}.json`))) {
        shouldDelete = true;
      }
    }
    if (shouldDelete) {
      try {
        fsImpl.rmSync(fullPath, { force: true });
        removed += 1;
      } catch {}
    }
  }
  return removed;
}

function wipeDeviceCredentials(configDir, { fsImpl = fs } = {}) {
  if (loadConfigJson(configDir).mode !== "device") return;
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
// 始终以零授权起步，生成本机 0600 确认密钥；若切换中台或曾撤权，自动清空旧会话并轮换密钥。
export function initDeviceGrants(
  configDir,
  { hubUrl = "", deviceId = "", reset = true, clearSessions = true, rotateSecret = false, fsImpl = fs } = {}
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
  loadOrCreateDeviceLocalSecret(configDir, {
    rotate: Boolean(rotateSecret || bindingChanged || prev?.revoked),
    fsImpl,
  });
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

// 供 local-node API、UI 与测试读取的脱敏视图（严禁暴露密钥或 HMAC 签名）。
export function getDeviceGrants(configDir, { now = Date.now(), fsImpl = fs } = {}) {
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
      mode: entry.mode || DEFAULT_GRANT_MODE,
      access_level: entry.access_level || DEFAULT_GRANT_ACCESS_LEVEL,
      grant_id: entry.grant_id || "",
      grant_generation: Number(entry.grant_generation) || 1,
      sandbox_enforced: Boolean(entry.sandbox_enforced),
      workspaces: wsCopy,
      workspace_names: Object.keys(wsCopy).sort(),
      granted_at: entry.granted_at,
      updated_at: entry.updated_at,
    };
  }
  const pendingList = Object.values(state.pending_confirmations || {})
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
      mode: p.mode || "strict",
      access_level: p.access_level || DEFAULT_GRANT_ACCESS_LEVEL,
      params_hash: p.params_hash,
      auth_request_id: p.auth_request_id || "",
      title: p.title || "",
      input_preview: p.input_preview || "",
      created_at: p.created_at,
      expires_at: p.expires_at,
    }));
  const recentConfirmations = Object.values(state.local_confirmations || {})
    .sort((a, b) => (Number(b.issued_at) || 0) - (Number(a.issued_at) || 0))
    .slice(0, 20)
    .map((r) => ({
      confirmation_id: r.confirmation_id,
      confirmation_key: r.confirmation_key,
      worker_key: r.worker_key,
      task_id: r.task_id,
      execution_round: r.execution_round,
      workspace: r.workspace,
      mode: r.mode || "strict",
      access_level: r.access_level || DEFAULT_GRANT_ACCESS_LEVEL,
      decision: r.decision,
      issued_at: r.issued_at,
      expires_at: r.expires_at,
      used_at: r.used_at ?? null,
    }));

  return {
    version: DEVICE_GRANTS_VERSION,
    paired: Boolean(state.paired),
    grant_controlled: Boolean(state.grant_controlled || state.paired || state.exists),
    is_local_hub: Boolean(state.is_local_hub),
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
    pending_confirmations: pendingList,
    recent_confirmations: recentConfirmations,
    updated_at: state.updated_at || 0,
    trusted_mode_notice: TRUSTED_MODE_NOTICE,
    cancellation_notice: DEVICE_CANCELLATION_NOTICE,
  };
}

function purgeWorkerConfirmations(state, workerKey, { workspaceName = "" } = {}) {
  const cleanKey = String(workerKey || "").trim();
  const cleanWs = String(workspaceName || "").trim();
  for (const [k, item] of Object.entries(state.pending_confirmations || {})) {
    if (item?.worker_key === cleanKey && (!cleanWs || item.workspace === cleanWs)) {
      delete state.pending_confirmations[k];
    }
  }
  for (const [k, item] of Object.entries(state.local_confirmations || {})) {
    if (item?.worker_key === cleanKey && (!cleanWs || item.workspace === cleanWs) && !item.used_at) {
      delete state.local_confirmations[k];
    }
  }
}

// 本机显式授权单个工具访问指定隔离目录，并指定三档模式（strict / restricted / trusted）与权限级别（read-only / workspace-write）。
// 未明确指定模式时，仅沙箱能力已知的工具默认使用受限模式。
export function grantDeviceWorker(
  configDir,
  {
    workerKey,
    workspaceName,
    path: rawPath,
    mode = undefined,
    accessLevel = undefined,
    access_level = undefined,
    confirmCommandChange = false,
  } = {},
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

  const hasExplicitMode = mode !== undefined && mode !== null;
  let explicitMode = "";
  if (hasExplicitMode) {
    if (typeof mode !== "string" || !GRANT_MODES.includes(mode.trim().toLowerCase())) {
      throw makeGrantError(
        `不支持的授权模式「${String(mode)}」（仅支持 strict / restricted / trusted）`,
        "invalid_grant_mode",
        400
      );
    }
    explicitMode = mode.trim().toLowerCase();
  }

  const rawAccessInput = accessLevel !== undefined ? accessLevel : access_level;
  const hasExplicitAccess = rawAccessInput !== undefined && rawAccessInput !== null;
  let explicitAccess = "";
  if (hasExplicitAccess) {
    if (typeof rawAccessInput !== "string" || !GRANT_ACCESS_LEVELS.includes(rawAccessInput.trim().toLowerCase())) {
      throw makeGrantError(
        `不支持的权限级别「${String(rawAccessInput)}」（仅支持 read-only / workspace-write）`,
        "invalid_access_level",
        400
      );
    }
    explicitAccess = rawAccessInput.trim().toLowerCase();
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

  const adoptingPendingCommand = Boolean(
    confirmCommandChange &&
    existingWorker.grant_reconfirm_required &&
    existingWorker.grant_pending_command
  );
  const effectiveWorkerForCaps = adoptingPendingCommand
    ? {
        ...existingWorker,
        command: String(existingWorker.grant_pending_command || ""),
        resume_command: String(existingWorker.grant_pending_resume_command || ""),
        local_command: String(existingWorker.grant_pending_command || ""),
        local_resume_command: String(existingWorker.grant_pending_resume_command || ""),
        grant_command_blocked_reason: "",
      }
    : existingWorker;
  const caps = evaluateToolGrantCapabilities(effectiveWorkerForCaps, { platform });
  const prevGrant = state.grants?.[key] || null;

  let resolvedMode;
  if (hasExplicitMode) {
    resolvedMode = explicitMode;
  } else if (prevGrant) {
    resolvedMode = prevGrant.mode;
  } else if (caps.sandboxSupported) {
    resolvedMode = "restricted";
  } else {
    throw makeGrantError("该工具无法验证受限沙箱，请在本机显式选择严格或信任模式", "grant_mode_required", 400);
  }

  let resolvedAccessLevel;
  if (hasExplicitAccess) {
    resolvedAccessLevel = explicitAccess;
  } else if (prevGrant && prevGrant.mode === resolvedMode && prevGrant.access_level) {
    resolvedAccessLevel = prevGrant.access_level;
  } else if (resolvedMode === "trusted") {
    resolvedAccessLevel = "workspace-write";
  } else if (caps.sandboxSupported) {
    resolvedAccessLevel = caps.defaultAccessLevel || DEFAULT_GRANT_ACCESS_LEVEL;
  } else {
    resolvedAccessLevel = "workspace-write";
  }

  // 按模式与工具能力强校验
  let nextDiskCommand = String(effectiveWorkerForCaps.command || "");
  let nextDiskResume = String(effectiveWorkerForCaps.resume_command || "");
  let nextLocalCommand = effectiveWorkerForCaps.local_command !== undefined
    ? String(effectiveWorkerForCaps.local_command || "")
    : String(effectiveWorkerForCaps.command || "");
  let nextLocalResume = effectiveWorkerForCaps.local_resume_command !== undefined
    ? String(effectiveWorkerForCaps.local_resume_command || "")
    : String(effectiveWorkerForCaps.resume_command || "");
  let sandboxEnforced = false;

  if (resolvedMode === "restricted") {
    if (caps.isScript) {
      throw makeGrantError("受限模式不开放脚本 Worker", "script_worker_forbidden", 403);
    }
    if (!caps.sandboxSupported || !caps.profile) {
      throw makeGrantError(caps.summaryZh || `工具「${key}」无法验证受限沙箱能力，不支持受限模式`, "sandbox_not_guaranteed", 400);
    }
    if (!caps.supportedAccessLevels.includes(resolvedAccessLevel)) {
      throw makeGrantError(
        `${caps.profile.label} 在受限模式下不支持权限级别「${resolvedAccessLevel}」（仅支持: ${caps.supportedAccessLevels.join(", ")}）`,
        "access_level_unsupported",
        400
      );
    }
    const binToken = extractLeadingBinToken(effectiveWorkerForCaps.command || nextLocalCommand, { platform }) || caps.specKey;
    nextDiskCommand = buildGrantRestrictedCommand(caps.specKey, binToken, { accessLevel: resolvedAccessLevel, platform });
    nextDiskResume = nextLocalResume
      ? buildGrantRestrictedResumeCommand(caps.specKey, binToken, { accessLevel: resolvedAccessLevel, platform })
      : "";
    const cmdCheck = validateGrantCommandForMode(nextDiskCommand, {
      mode: "restricted",
      accessLevel: resolvedAccessLevel,
      specKey: caps.specKey,
      sandboxRequired: true,
      platform,
    });
    if (!cmdCheck.ok) {
      throw makeGrantError(cmdCheck.message, cmdCheck.code, 400);
    }
    sandboxEnforced = true;
  } else if (resolvedMode === "strict") {
    if (caps.isScript) {
      throw makeGrantError("严格模式不开放脚本 Worker（脚本需显式选择 trusted 模式）", "script_worker_forbidden", 403);
    }
    if (caps.sandboxSupported && caps.profile) {
      if (!caps.supportedAccessLevels.includes(resolvedAccessLevel)) {
        throw makeGrantError(
          `${caps.profile.label} 在严格模式下不支持权限级别「${resolvedAccessLevel}」（仅支持: ${caps.supportedAccessLevels.join(", ")}）`,
          "access_level_unsupported",
          400
        );
      }
      const binToken = extractLeadingBinToken(effectiveWorkerForCaps.command || nextLocalCommand, { platform }) || caps.specKey;
      nextDiskCommand = buildGrantRestrictedCommand(caps.specKey, binToken, { accessLevel: resolvedAccessLevel, platform });
      nextDiskResume = nextLocalResume
        ? buildGrantRestrictedResumeCommand(caps.specKey, binToken, { accessLevel: resolvedAccessLevel, platform })
        : "";
      const cmdCheck = validateGrantCommandForMode(nextDiskCommand, {
        mode: "strict",
        accessLevel: resolvedAccessLevel,
        specKey: caps.specKey,
        sandboxRequired: true,
        platform,
      });
      if (!cmdCheck.ok) {
        throw makeGrantError(cmdCheck.message, cmdCheck.code, 400);
      }
      sandboxEnforced = true;
    } else {
      if (hasExplicitAccess && resolvedAccessLevel === "read-only") {
        throw makeGrantError(
          `工具「${key}」无法保证只读沙箱隔离，严格模式不支持 read-only 档位`,
          "access_level_unsupported",
          400
        );
      }
      if (!caps.strictSupported) {
        throw makeGrantError(
          caps.summaryZh || `工具「${key}」当前没有可用于严格模式的受控命令`,
          caps.strictBlockedReason || "strict_command_unavailable",
          400
        );
      }
      const cmdCheck = validateGrantWorkerCommand(effectiveWorkerForCaps, {
        mode: "strict",
        accessLevel: resolvedAccessLevel,
        sandboxRequired: false,
        platform,
      });
      if (!cmdCheck.ok) {
        throw makeGrantError(cmdCheck.message, cmdCheck.code, cmdCheck.code === "script_worker_forbidden" ? 403 : 400);
      }
      sandboxEnforced = false;
    }
  } else {
    // trusted 模式
    if (resolvedAccessLevel !== "workspace-write") {
      throw makeGrantError("信任模式沿用原有工具权限，不能承诺只读", "access_level_unsupported", 400);
    }
    const restoreCmd = nextLocalCommand || String(effectiveWorkerForCaps.command || "");
    const restoreResume = nextLocalResume;
    nextDiskCommand = restoreCmd;
    nextDiskResume = restoreResume;
    sandboxEnforced = false;
  }

  // 确保持久化到磁盘的 workers.json 仍带有受限保护标记且不以全权限默认开启，防止旧版程序误当作全权限配置加载。
  mutateWorkersJson(
    configDir,
    (workers) =>
      workers.map((w) => {
        if (!w || w.key !== key) return w;
        const nextEntry = {
          ...w,
          command: nextDiskCommand,
          resume_command: nextDiskResume,
          ...(nextLocalCommand ? { local_command: nextLocalCommand } : {}),
          ...(nextLocalResume !== "" || w.local_resume_command !== undefined
            ? { local_resume_command: nextLocalResume }
            : {}),
          ...(caps.sandboxSupported && caps.profile && (resolvedMode === "restricted" || resolvedMode === "strict")
            ? { output_mode: caps.profile.outputMode }
            : {}),
          enabled: false,
          workspace_root: "",
          save_transcript_excerpts: false,
          grant_managed: true,
          grant_mode: resolvedMode,
          grant_access_level: resolvedAccessLevel,
        };
        if (adoptingPendingCommand) {
          delete nextEntry.grant_reconfirm_required;
          delete nextEntry.grant_pending_command;
          delete nextEntry.grant_pending_resume_command;
          delete nextEntry.grant_command_changed_reason;
          delete nextEntry.grant_command_blocked_reason;
        }
        return nextEntry;
      }),
    { fsImpl }
  );

  // 确保本机签名密钥已初始化（strict 模式单次确认依赖）
  loadOrCreateDeviceLocalSecret(configDir, { rotate: false, fsImpl });

  const now = Date.now();
  const binding = resolveBindingFromConfig(configDir);
  const nextHub = state.hub_url || binding.hubUrl;
  const nextDev = state.device_id || binding.deviceId;
  const prevWs = prevGrant?.workspaces?.[safeWorkspaceName] || null;
  const policyChanged = Boolean(
    prevGrant &&
      (adoptingPendingCommand ||
        prevGrant.mode !== resolvedMode ||
        prevGrant.access_level !== resolvedAccessLevel ||
        (prevWs && prevWs.real_path !== pathCheck.realPath))
  );
  const grantId = prevGrant?.grant_id || `grt_${crypto.randomBytes(8).toString("hex")}`;
  const grantGeneration = prevGrant
    ? (policyChanged ? (Number(prevGrant.grant_generation) || 1) + 1 : (Number(prevGrant.grant_generation) || 1))
    : 1;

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
      mode: resolvedMode,
      access_level: resolvedAccessLevel,
      grant_id: grantId,
      grant_generation: grantGeneration,
      sandbox_enforced: sandboxEnforced,
      workspaces: nextWorkspaces,
      workspace_names: Object.keys(nextWorkspaces).sort(),
      granted_at: prevGrant?.granted_at || now,
      updated_at: now,
    },
  };

  if (policyChanged) {
    clearWorkerSessionsDir(configDir, key, { fsImpl });
    purgeWorkerConfirmations(state, key);
  }

  saveDeviceGrants(
    configDir,
    {
      ...state,
      hub_url: nextHub,
      device_id: nextDev,
      grants: nextGrants,
    },
    {
      fsImpl,
      eventType: policyChanged ? "grant_policy_changed" : "granted",
      eventMeta: {
        workerKey: key,
        workspaceName: safeWorkspaceName,
        mode: resolvedMode,
        accessLevel: resolvedAccessLevel,
        policyChanged,
      },
    }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 撤销单个 Worker 的全部授权，或撤销该 Worker 下的单个目录授权。
// 同步清理该工具对应会话文件与未消费确认，并发送带 workerKey/workspaceName 的事件，仅中止受影响工具的在途执行。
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
  let safeWs = "";
  if (targetWs) {
    safeWs = validateWorkspaceName(targetWs);
    if (!nextGrants[key].workspaces?.[safeWs]) {
      throw makeGrantError(`Worker「${key}」下未找到目录授权「${safeWs}」`, "workspace_grant_not_found", 404);
    }
    delete nextGrants[key].workspaces[safeWs];
    const remaining = Object.keys(nextGrants[key].workspaces).sort();
    if (remaining.length === 0) {
      delete nextGrants[key];
    } else {
      nextGrants[key].workspace_names = remaining;
      nextGrants[key].grant_generation = (Number(nextGrants[key].grant_generation) || 1) + 1;
      nextGrants[key].updated_at = Date.now();
    }
  } else {
    delete nextGrants[key];
  }

  clearWorkerSessionsDir(configDir, key, { workspaceName: safeWs, fsImpl });
  purgeWorkerConfirmations(state, key, { workspaceName: safeWs });

  saveDeviceGrants(
    configDir,
    {
      ...state,
      grants: nextGrants,
    },
    {
      fsImpl,
      eventType: "grant_removed",
      eventMeta: {
        workerKey: key,
        workspaceName: safeWs,
      },
    }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// ---- 本机单次确认（HMAC-SHA256 + 0600 device-local.secret，不可由中台冒充或重试重放） ----

export function computeGrantTaskParamsHash(task) {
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

export function computeGrantCommandHash(worker, { mode = "", accessLevel = "" } = {}) {
  const payload = {
    key: String(worker?.key || ""),
    platform: String(worker?.platform || ""),
    command: String(worker?.command || ""),
    resume_command: String(worker?.resume_command || ""),
    output_mode: String(worker?.output_mode || ""),
    mode: String(mode || ""),
    access_level: String(accessLevel || ""),
  };
  return sha256Hex(canonicalJson(payload));
}

export function grantRoundKey(taskId, executionRound) {
  return `${String(taskId || "").trim()}::${String(executionRound || "").trim()}`;
}

export function signDeviceConfirmationRecord(secretHex, record) {
  const binding = {
    v: DEVICE_GRANTS_VERSION,
    confirmation_id: String(record.confirmation_id || ""),
    hub_url: normalizeGrantHubUrl(record.hub_url || ""),
    device_id: String(record.device_id || ""),
    worker_key: String(record.worker_key || ""),
    task_id: String(record.task_id || ""),
    execution_round: String(record.execution_round || ""),
    workspace: String(record.workspace || ""),
    workspace_real_path: String(record.workspace_real_path || ""),
    mode: String(record.mode || "strict"),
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

export function upsertDevicePendingConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    mode = "strict",
    accessLevel = "read-only",
    paramsHash,
    commandHash,
    authRequestId = "",
    title = "",
    inputPreview = "",
    ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
    fsImpl = fs,
  } = {}
) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (!state || state.corrupted || state.disabled || state.revoked) return null;
  const key = grantRoundKey(taskId, executionRound);
  const now = Date.now();
  const safeTtl = Math.min(Math.max(Number(ttlMs) || DEFAULT_CONFIRMATION_TTL_MS, 5_000), MAX_CONFIRMATION_TTL_MS);
  const entry = {
    confirmation_key: key,
    hub_url: normalizeGrantHubUrl(hubUrl || state.hub_url),
    device_id: String(deviceId || state.device_id || ""),
    worker_key: String(workerKey || ""),
    task_id: String(taskId || ""),
    execution_round: String(executionRound || ""),
    workspace: String(workspace || ""),
    workspace_real_path: String(workspaceRealPath || ""),
    mode: String(mode || "strict"),
    access_level: String(accessLevel || "read-only"),
    params_hash: String(paramsHash || ""),
    command_hash: String(commandHash || ""),
    auth_request_id: String(authRequestId || ""),
    title: redactSensitiveText(String(title || "")).slice(0, 160),
    input_preview: redactSensitiveText(String(inputPreview || "")).slice(0, 400),
    created_at: now,
    expires_at: now + safeTtl,
  };
  state.pending_confirmations[key] = entry;
  saveDeviceGrants(configDir, state, { fsImpl, emitEvent: false });
  return entry;
}

export function removeDevicePendingConfirmation(configDir, taskId, executionRound, { fsImpl = fs } = {}) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (!state || state.corrupted) return false;
  const key = grantRoundKey(taskId, executionRound);
  if (!state.pending_confirmations?.[key]) return false;
  delete state.pending_confirmations[key];
  saveDeviceGrants(configDir, state, { fsImpl, emitEvent: false });
  return true;
}

export function issueDeviceLocalConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    mode = "strict",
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
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (!state || state.corrupted) {
    throw makeGrantError("本机授权配置未初始化或已损坏", "device_grants_unavailable", 400);
  }
  if (state.revoked) {
    throw makeGrantError("设备已被撤权，禁止签发本机确认", "device_revoked", 409);
  }
  if (state.disabled) {
    throw makeGrantError("设备已在本机暂停，禁止签发本机确认", "device_disabled", 409);
  }
  const rawDecision = String(decision || "").trim().toLowerCase();
  const normDecision = rawDecision === "rejected" || rawDecision === "reject" || rawDecision === "deny" || rawDecision === "denied"
    ? "rejected"
    : (rawDecision === "approved" || rawDecision === "approve" ? "approved" : "");
  if (!normDecision) {
    throw makeGrantError("本机确认决定仅支持 approved 或 rejected", "invalid_confirmation_decision", 400);
  }
  const secret = loadOrCreateDeviceLocalSecret(configDir, { rotate: false, fsImpl });
  const safeTtl = Math.min(Math.max(Number(ttlMs) || DEFAULT_CONFIRMATION_TTL_MS, 1000), MAX_CONFIRMATION_TTL_MS);
  const key = grantRoundKey(taskId, executionRound);
  const record = {
    confirmation_id: `lconf_${crypto.randomBytes(12).toString("hex")}`,
    confirmation_key: key,
    hub_url: normalizeGrantHubUrl(hubUrl || state.hub_url),
    device_id: String(deviceId || state.device_id || ""),
    worker_key: String(workerKey || ""),
    task_id: String(taskId || ""),
    execution_round: String(executionRound || ""),
    workspace: String(workspace || ""),
    workspace_real_path: String(workspaceRealPath || ""),
    mode: String(mode || "strict"),
    access_level: String(accessLevel || "read-only"),
    params_hash: String(paramsHash || ""),
    command_hash: String(commandHash || ""),
    auth_request_id: String(authRequestId || ""),
    decision: normDecision,
    issued_at: now,
    expires_at: now + safeTtl,
    used_at: null,
  };
  record.signature = signDeviceConfirmationRecord(secret, record);
  state.local_confirmations[key] = record;
  delete state.pending_confirmations[key];
  saveDeviceGrants(configDir, state, {
    fsImpl,
    eventType: "confirmation_decided",
    eventMeta: {
      confirmationKey: key,
      taskId: record.task_id,
      workerKey: record.worker_key,
      decision: normDecision,
    },
  });
  return record;
}

export function decideDevicePendingConfirmation(
  configDir,
  confirmationKey,
  { decision = "approved", ttlMs = DEFAULT_CONFIRMATION_TTL_MS, now = Date.now(), fsImpl = fs } = {}
) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (!state || state.corrupted) {
    throw makeGrantError("本机授权配置未初始化或已损坏", "device_grants_unavailable", 400);
  }
  const key = String(confirmationKey || "").trim();
  const pending = state.pending_confirmations?.[key];
  if (!pending) {
    throw makeGrantError("未找到待确认的任务轮次（可能已过期、取消或已处理）", "pending_confirmation_not_found", 404);
  }
  if (now >= Number(pending.expires_at || 0)) {
    delete state.pending_confirmations[key];
    saveDeviceGrants(configDir, state, { fsImpl, emitEvent: false });
    throw makeGrantError("该待确认请求已过期，请重新发起任务", "pending_confirmation_expired", 410);
  }
  return issueDeviceLocalConfirmation(configDir, {
    hubUrl: pending.hub_url,
    deviceId: pending.device_id,
    workerKey: pending.worker_key,
    taskId: pending.task_id,
    executionRound: pending.execution_round,
    workspace: pending.workspace,
    workspaceRealPath: pending.workspace_real_path,
    mode: pending.mode || "strict",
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
export function verifyDeviceLocalConfirmation(
  configDir,
  {
    hubUrl,
    deviceId,
    workerKey,
    taskId,
    executionRound,
    workspace,
    workspaceRealPath,
    mode = "strict",
    accessLevel = "read-only",
    paramsHash,
    commandHash,
    authRequestId = "",
    consume = false,
    now = Date.now(),
    fsImpl = fs,
  } = {}
) {
  const state = loadDeviceGrants(configDir, { fsImpl });
  if (!state || state.corrupted) {
    return { status: "invalid", ok: false, code: "device_grants_unavailable", message: "本机授权配置未初始化或已损坏" };
  }
  if (state.revoked) {
    return { status: "invalid", ok: false, code: "device_revoked", message: "设备已被撤权，禁止执行" };
  }
  if (state.disabled) {
    return { status: "invalid", ok: false, code: "device_disabled", message: "设备已在本机暂停，禁止执行" };
  }

  const secret = readDeviceLocalSecret(configDir, { fsImpl });
  if (!secret) {
    return { status: "missing", ok: false, code: "local_confirmation_required", message: "等待本机显式确认该任务执行轮次" };
  }

  const key = grantRoundKey(taskId, executionRound);
  if (state.consumed_rounds?.[key]) {
    return {
      status: "already_consumed",
      ok: false,
      code: "execution_round_already_consumed",
      message: "该任务执行轮次已消费，禁止重试重复执行",
    };
  }

  const record = state.local_confirmations?.[key];
  if (!record) {
    return { status: "missing", ok: false, code: "local_confirmation_required", message: "等待本机显式确认该任务执行轮次" };
  }

  const expectedSig = signDeviceConfirmationRecord(secret, record);
  if (!verifyHmacHexEqual(record.signature, expectedSig)) {
    return {
      status: "invalid",
      ok: false,
      code: "local_confirmation_signature_invalid",
      message: "本机确认签名校验失败（疑似被篡改或伪造），已拒绝执行",
    };
  }

  if (record.decision === "rejected") {
    if (consume) {
      record.used_at = now;
      state.local_confirmations[key] = record;
      state.consumed_rounds[key] = {
        task_id: String(taskId || ""),
        execution_round: String(executionRound || ""),
        worker_key: String(workerKey || ""),
        decision: "rejected",
        confirmation_id: record.confirmation_id,
        consumed_at: now,
      };
      delete state.pending_confirmations[key];
      saveDeviceGrants(configDir, state, { fsImpl, emitEvent: false });
    }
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

  const normHub = normalizeGrantHubUrl(hubUrl);
  const checks = [
    [record.hub_url === normHub, "local_confirmation_hub_mismatch", "本机确认绑定的中台地址不匹配"],
    [record.device_id === String(deviceId || ""), "local_confirmation_device_mismatch", "本机确认绑定的设备 ID 不匹配"],
    [record.worker_key === String(workerKey || ""), "local_confirmation_worker_mismatch", "本机确认绑定的 Worker 不匹配"],
    [record.task_id === String(taskId || ""), "local_confirmation_task_mismatch", "本机确认绑定的任务 ID 不匹配"],
    [record.execution_round === String(executionRound || ""), "local_confirmation_round_mismatch", "本机确认绑定的执行轮次不匹配"],
    [record.workspace === String(workspace || ""), "local_confirmation_workspace_mismatch", "本机确认绑定的工作区名称不匹配"],
    [record.workspace_real_path === String(workspaceRealPath || ""), "local_confirmation_workspace_mismatch", "本机确认绑定的工作区真实路径不匹配"],
    [record.mode === String(mode || "strict"), "local_confirmation_mode_mismatch", "本机确认绑定的授权模式不匹配"],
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
    state.local_confirmations[key] = record;
    state.consumed_rounds[key] = {
      task_id: String(taskId || ""),
      execution_round: String(executionRound || ""),
      worker_key: String(workerKey || ""),
      params_hash: String(paramsHash || ""),
      confirmation_id: record.confirmation_id,
      consumed_at: now,
    };
    delete state.pending_confirmations[key];
    saveDeviceGrants(configDir, state, { fsImpl, emitEvent: false });
  }

  return {
    status: "approved",
    ok: true,
    code: "",
    confirmation_id: record.confirmation_id,
  };
}

// 本机离线暂停（断网可用，保留授权、凭据与会话，清未消费确认，可恢复）。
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
  const nextConfirmations = {};
  for (const [k, rec] of Object.entries(state.local_confirmations || {})) {
    if (rec?.used_at) nextConfirmations[k] = rec;
  }
  saveDeviceGrants(
    configDir,
    {
      ...state,
      hub_url: state.hub_url || binding.hubUrl,
      device_id: state.device_id || binding.deviceId,
      disabled: true,
      disabled_at: Date.now(),
      disabled_reason: String(reason || "disabled_by_user").slice(0, 120),
      pending_confirmations: {},
      local_confirmations: nextConfirmations,
    },
    { fsImpl, eventType: "disabled" }
  );
  return getDeviceGrants(configDir, { fsImpl });
}

// 本机恢复启用（永久撤权后禁止直接恢复，必须重新配对）。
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

// 本机离线永久撤权（清空所有授权、强制禁用 workers.json、清除凭据与会话目录、轮换本机确认密钥，通知在途执行立即中止）。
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
  if (loadConfigJson(configDir).mode === "hub") {
    throw makeGrantError("本机中台可暂停或逐项撤销工具授权，无需解除配对", "embedded_device", 409);
  }
  const cleanReason = String(reason || "revoked_locally").slice(0, 120);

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
      pending_confirmations: {},
      local_confirmations: {},
      consumed_rounds: {},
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
  try {
    loadOrCreateDeviceLocalSecret(configDir, { rotate: true, fsImpl });
  } catch {}

  return {
    ...getDeviceGrants(configDir, { fsImpl }),
    credentials_wiped: Boolean(wipeCredentials),
    sessions_cleared: Boolean(clearSessions),
    cancellation_notice: DEVICE_CANCELLATION_NOTICE,
  };
}

// 服务端撤权（收到 Hub 401/403 或明确撤权错误码时落盘）：标记撤权、清空授权、清凭据与会话、轮换确认密钥。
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
      pending_confirmations: {},
      local_confirmations: {},
      consumed_rounds: {},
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
  try {
    loadOrCreateDeviceLocalSecret(configDir, { rotate: true, fsImpl });
  } catch {}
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
