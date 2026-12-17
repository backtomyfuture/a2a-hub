// 统一配置加载与本地 Agent CLI 发现（v2.0）。
// 仅保留三种极简文件：config.json（身份与连接）、workers.json（本机 CLI 能力）、app.env（机主密钥与通知）。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DAEMON_VERSION = "2.0.0";
export const STALE_MIN = 20;
export const MAX_RETRIES = 2;
export const DEFAULT_TIMEOUT_SEC = 600;
export const MAX_TIMEOUT_SEC = 3600;
// 任务租约有两套互补语义，数字刻意保持不变，以免破坏既有测试与客户端约定：
//
// 1) 守护进程存活租约：心跳 TASK_HEARTBEAT_SEC（30s）× TASK_LEASE_HEARTBEATS（4）= 120s。
//    DeviceDaemon / AgentDaemon 认领与心跳使用 taskLivenessLeaseSec()。
//    进程被 ah update 拆掉后，Hub 大约 2 分钟内可以重派，不用干等整段任务超时。
//
// 2) 回合型接口默认租约：未显式传 lease_sec 时，按 max(DEFAULT_TASK_LEASE_SEC, timeout_sec + TASK_LEASE_GRACE_SEC)
//    自动对齐任务超时（再夹在 [MIN_TASK_LEASE_SEC, MAX_TASK_LEASE_SEC]），为单轮长推理与收尾缓冲 60s。
//
// 3) 无租约兜底：只有 lease_until 为空的 working 任务，才用 STALE_MIN（20 分钟）
//    按 updated_at 判定过期回收。已签发租约的任务一律按 lease_until 到期回收。
//
// 单次租约被夹在 [MIN_TASK_LEASE_SEC, MAX_TASK_LEASE_SEC] 之间。
export const TASK_HEARTBEAT_SEC = 30;
export const TASK_LEASE_HEARTBEATS = 4;
export const DEFAULT_TASK_LEASE_SEC = 300;
export const TASK_LEASE_GRACE_SEC = 60;
export const MIN_TASK_LEASE_SEC = 30;
export const MAX_TASK_LEASE_SEC = MAX_TIMEOUT_SEC + TASK_LEASE_GRACE_SEC;

export function taskHeartbeatIntervalMs(sec = TASK_HEARTBEAT_SEC) {
  const n = Number(sec);
  const safe = Number.isFinite(n) && n > 0 ? n : TASK_HEARTBEAT_SEC;
  return Math.min(Math.max(Math.round(safe * 1000), 10_000), 120_000);
}

export function taskLivenessLeaseSec(sec = TASK_HEARTBEAT_SEC) {
  return Math.round(taskHeartbeatIntervalMs(sec) / 1000) * TASK_LEASE_HEARTBEATS;
}

export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// 指令与数据分离红线：任务参数中严禁夹带任何可执行覆盖字段。
export const EXEC_CONTROL_KEYS = new Set([
  "command",
  "cmd",
  "argv",
  "args",
  "cwd",
  "workdir",
  "shell",
  "env",
  "timeout",
  "timeout_sec",
  "resume_command",
  "repair_command",
  "allow_schema_repair",
  "approval_policy",
  "verify",
  "model_flag",
  "thinking",
  "thinking_flag",
  "thinking_template",
  "thinking_config",
  "output_mode",
  "worker_kind",
  "command_kind",
  "args_schema",
]);

// 使用显式栈迭代扫描整棵参数树，避免深层嵌套或循环引用绕过控制字段校验。
export function controlKeysIn(obj) {
  if (!obj || typeof obj !== "object") return [];
  const found = [];
  const seen = new WeakSet();
  const stack = [{ node: obj, prefix: "" }];
  while (stack.length > 0) {
    const { node, prefix } = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (item && typeof item === "object") {
          stack.push({ node: item, prefix: `${prefix}[${i}]` });
        }
      }
      continue;
    }
    const keys = Object.keys(node);
    const children = [];
    for (const k of keys) {
      const keyPath = prefix ? `${prefix}.${k}` : k;
      if (EXEC_CONTROL_KEYS.has(String(k).toLowerCase())) {
        found.push(keyPath);
      }
      const val = node[k];
      if (val && typeof val === "object") {
        children.push({ node: val, prefix: keyPath });
      }
    }
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
  return found;
}

export function clampTimeoutSec(raw, maxSec = MAX_TIMEOUT_SEC) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_SEC;
  return Math.min(Math.max(Math.trunc(n), 10), maxSec);
}

export function parseBoolSetting(raw) {
  if (typeof raw === "boolean") return raw;
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return null;
}

// 解析是否禁用 Hub 本机 DeviceDaemon（CLI 显式参数 > 环境变量 AH_NO_DEVICE > config.json.noDevice）。
export function resolveNoDeviceSetting({ flags = null, env = process.env, cfg = null } = {}) {
  if (flags && flags["no-device"] !== undefined) {
    const flagVal = parseBoolSetting(flags["no-device"]);
    if (flagVal !== null) return flagVal;
  }
  if (flags?.device || flags?.node) return false;
  const envVal = parseBoolSetting(env?.AH_NO_DEVICE);
  if (envVal !== null) return envVal;
  return Boolean(cfg?.noDevice);
}

export function defaultConfigDir() {
  if (process.env.AH_HOME && process.env.AH_HOME.trim()) {
    return path.resolve(process.env.AH_HOME.trim());
  }
  return path.join(os.homedir(), ".a2a-hub");
}

export function sanitizeSlug(raw, fallback = "default") {
  const s = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || fallback;
}

// 进程内基于 stat (mtime/ctime/size/ino) 校验的配置缓存，热路径免除重复 readFileSync 与 JSON.parse；
// 任意进程内写入立即失效，外部直接改盘也可在下次 stat 时立刻感知。
const MAX_CONFIG_CACHE_ENTRIES = 256;
const _configStatCache = new Map();

function _cacheSet(key, entry) {
  if (_configStatCache.size >= MAX_CONFIG_CACHE_ENTRIES && !_configStatCache.has(key)) {
    const oldest = _configStatCache.keys().next().value;
    if (oldest !== undefined) _configStatCache.delete(oldest);
  }
  _configStatCache.set(key, entry);
}

function _readCachedByStat(cacheKey, filePath, parser, fallback) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    _configStatCache.delete(cacheKey);
    return fallback;
  }
  const hit = _configStatCache.get(cacheKey);
  if (
    hit &&
    hit.mtimeMs === st.mtimeMs &&
    hit.ctimeMs === st.ctimeMs &&
    hit.size === st.size &&
    hit.ino === st.ino
  ) {
    return hit.value;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const value = parser(raw);
    _cacheSet(cacheKey, {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
      value,
    });
    return value;
  } catch {
    _configStatCache.delete(cacheKey);
    return fallback;
  }
}

export function invalidateConfigCache(configDir = "") {
  if (!configDir) {
    _configStatCache.clear();
    return;
  }
  const prefix = path.resolve(configDir);
  const prefixWithSep = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`;
  for (const k of [..._configStatCache.keys()]) {
    const sepIdx = k.indexOf("\0");
    const p = sepIdx >= 0 ? k.slice(sepIdx + 1) : k;
    if (p === prefix || p.startsWith(prefixWithSep)) {
      _configStatCache.delete(k);
    }
  }
}

function _parseEnvText(raw) {
  const out = {};
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function readJsonIfExists(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {}
}

export function readEnvFile(envPath) {
  return { ...readEnvFileCached(envPath) };
}

export function readEnvFileCached(envPath) {
  const resolved = path.resolve(envPath);
  const val = _readCachedByStat(`env\0${resolved}`, resolved, _parseEnvText, null);
  return val ? { ...val } : {};
}

function formatEnvValue(val) {
  const s = String(val ?? "");
  if (/^[A-Za-z0-9_./:@-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

export function writeLockedAppEnvVars(configDir, updates = {}) {
  const envPath = path.join(configDir, "app.env");
  fs.mkdirSync(configDir, { recursive: true });
  const cur = readEnvFile(envPath);
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v === null) {
      delete cur[k];
    } else {
      cur[k] = String(v);
    }
  }
  const lines = [
    "# a2a-hub 运行时密钥与通知配置（0600 仅机主可读，勿提交到版本库）",
    ...Object.entries(cur).map(([k, v]) => `${k}=${formatEnvValue(v)}`),
  ];
  const tmp = `${envPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
  fs.renameSync(tmp, envPath);
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {}
  invalidateConfigCache(configDir);
  return envPath;
}

export function mergeAppEnv(configDir, baseEnv = process.env) {
  const out = readEnvFileCached(path.join(configDir, "app.env"));
  if (baseEnv && typeof baseEnv === "object") {
    for (const k of Object.keys(baseEnv)) {
      const v = baseEnv[k];
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

export function loadAppEnv(configDir) {
  return mergeAppEnv(configDir, process.env);
}

export function loadAppEnvCached(configDir, baseEnv = process.env) {
  return mergeAppEnv(configDir, baseEnv);
}

function _loadConfigJsonRawCached(configDir) {
  const resolved = path.resolve(configDir, "config.json");
  return _readCachedByStat(
    `json\0${resolved}`,
    resolved,
    (raw) => {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    },
    {}
  );
}

export function loadConfigJsonCached(configDir) {
  return { ..._loadConfigJsonRawCached(configDir) };
}

export function loadConfigJson(configDir) {
  return loadConfigJsonCached(configDir);
}

export function saveConfigJson(configDir, cfg) {
  writeJsonAtomic(path.join(configDir, "config.json"), cfg, 0o600);
  invalidateConfigCache(configDir);
}

export function loadWorkersJsonCached(configDir) {
  const resolved = path.resolve(configDir, "workers.json");
  const list = _readCachedByStat(
    `workers\0${resolved}`,
    resolved,
    (raw) => {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workers) ? parsed.workers : [];
    },
    []
  );
  return list.map((w) => (w && typeof w === "object" ? { ...w } : w));
}

export function loadWorkersJson(configDir) {
  return loadWorkersJsonCached(configDir);
}

// 解析本机 Worker 的结构化回执格式整理策略（仅认本地 workers.json，严禁任务参数覆写）：
// 1) 优先使用专用的只读/无工具 repair_command（除非显式设置 allow_schema_repair: false）；
// 2) 未配专用 repair_command 时默认关闭（mode="off"），避免重跑全权限 resume_command 导致重复副作用；
// 3) 仅当机主在本地 workers.json 显式开启 allow_schema_repair: true 且非 approval_policy="always" 高危 Worker 时，
//    允许按尽力而为方式用 resume_command 做最多 1 次格式整理。
export function resolveWorkerSchemaRepairConfig(worker, { resumeTemplate = "" } = {}) {
  if (!worker || typeof worker !== "object") {
    return { mode: "off", template: "", requiresSession: false };
  }
  const allowRaw = worker.allow_schema_repair;
  if (allowRaw === false) {
    return { mode: "off", template: "", requiresSession: false };
  }
  const repairCmd = typeof worker.repair_command === "string" ? worker.repair_command.trim() : "";
  if (repairCmd) {
    return {
      mode: "repair_command",
      template: repairCmd,
      requiresSession: repairCmd.includes("{session}"),
    };
  }
  const approvalPolicy = String(worker.approval_policy || "").trim().toLowerCase();
  const explicitOptIn = allowRaw === true && approvalPolicy !== "always";
  const resumeCmd = String(resumeTemplate || worker.resume_command || "").trim();
  if (explicitOptIn && resumeCmd) {
    return {
      mode: "resume_opt_in",
      template: resumeCmd,
      requiresSession: true,
    };
  }
  return { mode: "off", template: "", requiresSession: false };
}

export function saveWorkersJson(configDir, workers) {
  writeJsonAtomic(path.join(configDir, "workers.json"), Array.isArray(workers) ? workers : [], 0o600);
  invalidateConfigCache(configDir);
}

function _readTokenFileCached(configDir, tokenFile) {
  if (!tokenFile) return "";
  const tf = path.isAbsolute(tokenFile) ? tokenFile : path.resolve(configDir, tokenFile);
  return _readCachedByStat(`tok\0${tf}`, tf, (raw) => String(raw || "").trim(), "");
}

// 统一客户端令牌解析：收口各端对显式参数、环境变量、app.env、tokenFile 与 config.json 字段的优先级。
export function resolveClientTokenCached(
  configDir,
  { explicitToken = "", env = process.env, prefer = "auto" } = {}
) {
  const direct = String(explicitToken || "").trim();
  if (direct) return direct;

  // 环境变量优先于一切磁盘配置：命中时零磁盘系统调用直接返回
  const envToken = env?.AH_API_TOKEN && String(env.AH_API_TOKEN).trim();
  if (envToken) return envToken;

  const appEnvPath = path.resolve(configDir, "app.env");
  const appEnv = _readCachedByStat(`env\0${appEnvPath}`, appEnvPath, _parseEnvText, null);
  const appEnvToken = appEnv?.AH_API_TOKEN && String(appEnv.AH_API_TOKEN).trim();
  if (appEnvToken && prefer !== "agent") {
    return appEnvToken;
  }

  const cfg = _loadConfigJsonRawCached(configDir);
  const fileToken = _readTokenFileCached(configDir, cfg.tokenFile);

  const cfgDevice = cfg.deviceToken && String(cfg.deviceToken).trim();
  const cfgAgent = cfg.agentToken && String(cfg.agentToken).trim();
  const cfgApi = cfg.apiToken && String(cfg.apiToken).trim();

  if (prefer === "owner") {
    return appEnvToken || fileToken || cfgApi || "";
  }
  if (prefer === "device") {
    return appEnvToken || cfgDevice || fileToken || cfgApi || "";
  }
  if (prefer === "agent") {
    return fileToken || appEnvToken || cfgAgent || cfgApi || "";
  }
  return appEnvToken || fileToken || cfgAgent || cfgDevice || cfgApi || "";
}

export function resolveClientToken(configDir, opts = {}) {
  return resolveClientTokenCached(configDir, opts);
}

export function loadOwnerToken(configDir, env = process.env) {
  return resolveClientTokenCached(configDir, { env, prefer: "owner" });
}

export function resolveListenAddr(listen = "", env = process.env) {
  const portEnv = Number(env.PORT);
  let raw = String(listen || env.AH_LISTEN || "").trim();
  if (!raw && Number.isFinite(portEnv) && portEnv > 0) {
    raw = `0.0.0.0:${portEnv}`;
  }
  if (!raw) raw = "0.0.0.0:8787";
  if (/^\d+$/.test(raw)) raw = `0.0.0.0:${raw}`;
  const lastColon = raw.lastIndexOf(":");
  const host = lastColon > 0 ? raw.slice(0, lastColon).replace(/^\[|\]$/g, "") : "0.0.0.0";
  const parsedPort = lastColon > 0 ? Number(raw.slice(lastColon + 1)) : NaN;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 8787;
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    listen: `${host}:${port}`,
    host,
    port,
    url: `http://${connectHost}:${port}`,
  };
}

export function inferCloudPublicUrl(env = process.env) {
  if (env.AH_PUBLIC_URL) return String(env.AH_PUBLIC_URL).replace(/\/+$/, "");
  if (env.RENDER_EXTERNAL_URL) return String(env.RENDER_EXTERNAL_URL).replace(/\/+$/, "");
  if (env.RAILWAY_PUBLIC_DOMAIN) return `https://${String(env.RAILWAY_PUBLIC_DOMAIN).replace(/^https?:\/\//, "")}`;
  if (env.FLY_APP_NAME) return `https://${env.FLY_APP_NAME}.fly.dev`;
  if (env.ZEABUR_URL) return String(env.ZEABUR_URL).replace(/\/+$/, "");
  return "";
}

export function readLiveHubUrl(configDir) {
  const appEnv = loadAppEnv(configDir);
  if (appEnv.AH_PUBLIC_URL) return String(appEnv.AH_PUBLIC_URL).replace(/\/+$/, "");
  const rt = readJsonIfExists(path.join(configDir, "hub_runtime.json"), null);
  if (rt?.public_url) return String(rt.public_url).replace(/\/+$/, "");
  if (rt?.url) return String(rt.url).replace(/\/+$/, "");
  const cfg = loadConfigJson(configDir);
  if (cfg.hubUrl) return String(cfg.hubUrl).replace(/\/+$/, "");
  return resolveListenAddr(cfg.listen, appEnv).url;
}

// ---- 本地 CLI 自动发现与模型探测（已独立抽离至 ./cli-catalog.mjs） ----
export {
  KNOWN_CLIS,
  buildValidatedWorkerSyncEntry,
  detectConfiguredModels,
  detectDefaultModel,
  detectDefaultThinking,
  discoverLocalWorkers,
  enrichWorkerSyncEntry,
  expandCliCommandTemplate,
  expandCommandHomeTokens,
  expandWorkerCwdPath,
  findCliSpec,
  getCliConfigPathsForWorker,
  mergeDiscoveredWorkers,
  parseCliModelCatalogStdout,
  probeCliModelCatalog,
  probeCliModels,
  resolveSpecBinary,
  resolveWorkerCliSpec,
  resolveT3SettingsPath,
  resolveWorkerSteerMode,
  sanitizeCommandError,
  validateWorkerCommand,
  whichBinary,
} from "./cli-catalog.mjs";

export {
  MAX_TRUSTED_FOLDERS_FILE_BYTES,
  T3_TRUSTED_FOLDERS_FILENAME,
  T3_TRUSTED_FOLDERS_VERSION,
  isSafeWorkspaceName,
  isT3TrustedFoldersPresent,
  isT3Worker,
  listWorkspacesForWorker,
  loadT3TrustedFolders,
  normalizeWorkspacesList,
  resolveDefaultDocumentsDir,
  resolveT3TrustedFoldersPath,
  resolveWorkerWorkspaceRoot,
  resolveWorkspaceDir,
  validateWorkspaceName,
} from "./workspace.mjs";
