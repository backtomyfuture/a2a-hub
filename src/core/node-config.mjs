// 本机节点配置唯一共享内核（Issue #205 PR 0）。
// 收口 app.env / workers.json 的字段语义、热加载分类、远程编辑硬白名单、脱敏只读视图与原子修改入口，
// 供 DeviceDaemon、workspace-edit 与 CLI（setup / doctor / workers）共用，消除跨层导入与重复解析。

import fs from "node:fs";
import path from "node:path";
import {
  ENV_KEY_RE,
  invalidateConfigCache,
  parseBoolSetting,
  readEnvFileCached,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
import { validateImessageTarget } from "./wake-channels.mjs";

// 环境变量元数据规范表：显式声明热加载属性（hot / restart）、是否允许远端修改、是否敏感及历史别名。
export const NODE_ENV_FIELD_SPECS = Object.freeze({
  AH_IMESSAGE_WAKE: Object.freeze({
    reload: "hot",
    remoteEditable: true,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_IMESSAGE_WAKE_TARGETS: Object.freeze({
    reload: "hot",
    remoteEditable: true,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_REMOTE_DEVICE_SETTINGS: Object.freeze({
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze(["AH_REMOTE_WORKSPACE_EDIT"]),
  }),
  AH_API_TOKEN: Object.freeze({
    reload: "restart",
    remoteEditable: false,
    sensitive: true,
    aliases: Object.freeze([]),
  }),
  AH_PUBLIC_URL: Object.freeze({
    reload: "restart",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_TIMEZONE: Object.freeze({
    reload: "restart",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_LOCALE: Object.freeze({
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_NO_DEVICE: Object.freeze({
    reload: "restart",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_NATIVE_CODEX: Object.freeze({
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
  AH_NATIVE_CLAUDE: Object.freeze({
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: Object.freeze([]),
  }),
});

// 硬锁死远端可写环境变量白名单：禁止远程改写任何凭据或远程编辑总开关本身，防止远端提权扩大编辑面。
export const REMOTE_EDITABLE_ENV_KEYS = new Set([
  "AH_IMESSAGE_WAKE",
  "AH_IMESSAGE_WAKE_TARGETS",
]);

// 硬锁死远端可写 Worker 字段白名单：与 EXEC_CONTROL_KEYS 严格互斥，禁止远程触及命令/cwd/审批边界。
export const REMOTE_EDITABLE_WORKER_FIELDS = new Set([
  "enabled",
  "workspace_root",
  "save_transcript_excerpts",
]);

// 允许从本机 app.env 热加载到 CLI 配置探测、监听与子进程的白名单目录键。
// 显式注入/进程环境始终优先，绝不把 AH_API_TOKEN 等其余 app.env 密钥混入子进程。
export const CLI_DIR_ENV_KEYS = Object.freeze(["CODEX_HOME", "T3CODE_HOME"]);

export function resolveEffectiveCliEnv(configDir, baseEnv = process.env) {
  const rawBase = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  if (!configDir) return rawBase;
  const diskEnv = readEnvFileCached(path.join(configDir, "app.env"));
  let next = null;
  for (const key of CLI_DIR_ENV_KEYS) {
    const hasExternal = Object.prototype.hasOwnProperty.call(rawBase, key) && rawBase[key] !== undefined;
    if (hasExternal) continue;
    const diskVal = diskEnv[key];
    if (diskVal !== undefined && String(diskVal).trim() !== "") {
      if (!next) next = { ...rawBase };
      next[key] = diskVal;
    }
  }
  return next || rawBase;
}

export function pickCliDirEnv(env = {}) {
  const out = {};
  if (!env || typeof env !== "object") return out;
  for (const key of CLI_DIR_ENV_KEYS) {
    const val = env[key];
    if (val !== undefined && String(val).trim() !== "") {
      out[key] = String(val);
    }
  }
  return out;
}

const ALIAS_TO_CANONICAL_KEY = new Map();
const KNOWN_NODE_ENV_KEYS = new Set();
for (const [key, spec] of Object.entries(NODE_ENV_FIELD_SPECS)) {
  KNOWN_NODE_ENV_KEYS.add(key);
  for (const alias of spec.aliases || []) {
    ALIAS_TO_CANONICAL_KEY.set(alias, key);
    KNOWN_NODE_ENV_KEYS.add(alias);
  }
}

// 兜底敏感键识别：除显式登记的 sensitive 字段外，同时按环境变量下划线词段（含复数形态）与兼容旧版紧贴后缀覆盖含密钥键名，
// 确保保护面严格单调扩大且不误伤 AH_TOKENIZER 等非下划线派生词。
const SENSITIVE_KEY_WORDS =
  "(?:TOKENS?|SECRETS?|PASSWORDS?|PASSWD|PRIVATE_KEYS?|WEBHOOKS?|BARK_URLS?|API_KEYS?|COOKIES?)";
const SENSITIVE_KEY_FALLBACK_RE = new RegExp(
  `(?:^|_)${SENSITIVE_KEY_WORDS}(?:$|_)|${SENSITIVE_KEY_WORDS}$`,
  "i",
);

// 非 app.env 配置类的进程运行控制变量（如配置目录选择器与安装器开关），不应误报为“覆写 app.env”。
const NON_APP_ENV_KEYS = new Set(["AH_HOME", "AH_INSTALL_SKIP_FETCH"]);

function makeNodeConfigError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function getEnvFieldSpec(key) {
  if (Object.prototype.hasOwnProperty.call(NODE_ENV_FIELD_SPECS, key)) {
    return NODE_ENV_FIELD_SPECS[key];
  }
  const canonical = ALIAS_TO_CANONICAL_KEY.get(key);
  if (canonical && Object.prototype.hasOwnProperty.call(NODE_ENV_FIELD_SPECS, canonical)) {
    return NODE_ENV_FIELD_SPECS[canonical];
  }
  return null;
}

function isSensitiveEnvKey(key) {
  const spec = getEnvFieldSpec(key);
  if (spec) return Boolean(spec.sensitive);
  return SENSITIVE_KEY_FALLBACK_RE.test(String(key || ""));
}

function isHotReloadEnvKey(key) {
  const spec = getEnvFieldSpec(key);
  return spec?.reload === "hot";
}

export function parseBoolEnv(raw, defaultValue = false) {
  const parsed = parseBoolSetting(raw);
  return parsed === null ? Boolean(defaultValue) : parsed;
}

// 本机 Mac iMessage 提醒必须显式开启（默认关闭），防止未授权设备被远程触发系统自动化。
export function resolveImessageWakeEnabled(env = {}, defaultValue = false) {
  return parseBoolEnv(env?.AH_IMESSAGE_WAKE, defaultValue);
}

// 本机 Codex 原生执行路径紧急开关（默认开启，仅本机可控热更新，不影响已运行任务）。
export function resolveNativeCodexEnabled(env = {}, defaultValue = true) {
  return parseBoolEnv(env?.AH_NATIVE_CODEX, defaultValue);
}

// 本机 Claude 原生双向流执行路径紧急开关（默认开启，仅本机可控热更新，不影响已运行任务）。
export function resolveNativeClaudeEnabled(env = {}, defaultValue = true) {
  return parseBoolEnv(env?.AH_NATIVE_CLAUDE, defaultValue);
}

// 远程设备设置开关解析：新键 AH_REMOTE_DEVICE_SETTINGS 优先于旧键 AH_REMOTE_WORKSPACE_EDIT，均未设则回退 defaultValue。
export function resolveRemoteDeviceSettingsWithSource(env = {}, defaultValue = false) {
  const primary = parseBoolSetting(env?.AH_REMOTE_DEVICE_SETTINGS);
  if (primary !== null) {
    return {
      enabled: primary,
      source: "AH_REMOTE_DEVICE_SETTINGS",
      key: "AH_REMOTE_DEVICE_SETTINGS",
    };
  }
  const legacy = parseBoolSetting(env?.AH_REMOTE_WORKSPACE_EDIT);
  if (legacy !== null) {
    return {
      enabled: legacy,
      source: "AH_REMOTE_WORKSPACE_EDIT",
      key: "AH_REMOTE_WORKSPACE_EDIT",
    };
  }
  return {
    enabled: Boolean(defaultValue),
    source: "default",
    key: "",
  };
}

export function resolveRemoteDeviceSettings(env = {}, defaultValue = false) {
  return resolveRemoteDeviceSettingsWithSource(env, defaultValue).enabled;
}

// 校验并归一化 iMessage 允许接收人列表：复用 validateImessageTarget，去重且邮箱按小写归一。
export function normalizeImessageWakeTargetsInput(raw) {
  const rawParts = Array.isArray(raw)
    ? raw.flatMap((item) => String(item ?? "").split(/[\s,;]+/))
    : String(raw ?? "").split(/[\s,;]+/);
  const parts = rawParts.map((x) => x.trim()).filter(Boolean);
  const invalid = [];
  const targets = [];
  const seen = new Set();
  for (const part of parts) {
    const chk = validateImessageTarget(part);
    if (!chk.ok) {
      invalid.push(part);
      continue;
    }
    const normalized = chk.target.includes("@") ? chk.target.toLowerCase() : chk.target;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      targets.push(normalized);
    }
  }
  if (invalid.length > 0) {
    return {
      ok: false,
      code: "invalid_wake_target",
      error: `iMessage 联系人格式不正确: ${invalid.join(", ")}`,
      invalid,
      targets: [],
      value: "",
    };
  }
  return {
    ok: true,
    targets,
    invalid: [],
    value: targets.join(","),
  };
}

// 读取磁盘 app.env 与进程外部 env 的分层快照，并返回被进程级环境变量覆写的键名列表（仅含键名，不携带任何明文值）。
export function readNodeAppEnvState(configDir, { processEnv = process.env } = {}) {
  const diskEnv = configDir ? readEnvFileCached(path.join(configDir, "app.env")) : {};
  const mergedEnv = { ...diskEnv };
  const overrideSet = new Set();
  if (processEnv && typeof processEnv === "object") {
    for (const k of Object.keys(processEnv)) {
      const v = processEnv[k];
      if (v === undefined) continue;
      mergedEnv[k] = v;
      if (
        !NON_APP_ENV_KEYS.has(k) &&
        (Object.prototype.hasOwnProperty.call(diskEnv, k) ||
          KNOWN_NODE_ENV_KEYS.has(k) ||
          k.startsWith("AH_"))
      ) {
        overrideSet.add(k);
      }
    }
  }
  return {
    diskEnv,
    mergedEnv,
    overrides: [...overrideSet].sort(),
  };
}

// 脱敏只读视图：向 CLI / 控制面描述指定配置键的生效状态；sensitive 键的 value 恒为 null，序列化绝不泄露密钥。
export function describeNodeEnvKeys(
  configDir,
  keys = Object.keys(NODE_ENV_FIELD_SPECS),
  { processEnv = process.env } = {}
) {
  const keyList = Array.isArray(keys) && keys.length > 0 ? keys : Object.keys(NODE_ENV_FIELD_SPECS);
  const { diskEnv, mergedEnv, overrides } = readNodeAppEnvState(configDir, { processEnv });
  const overrideSet = new Set(overrides);
  const out = {};

  for (const key of keyList) {
    const spec = getEnvFieldSpec(key);
    const sensitive = isSensitiveEnvKey(key);
    const reload = spec?.reload || "restart";
    const aliases = Array.isArray(spec?.aliases) ? [...spec.aliases] : [];

    let effectiveKey = key;
    if (
      (mergedEnv[key] === undefined || String(mergedEnv[key]) === "") &&
      aliases.length > 0
    ) {
      const hitAlias = aliases.find((a) => mergedEnv[a] !== undefined && String(mergedEnv[a]) !== "");
      if (hitAlias) effectiveKey = hitAlias;
    }

    const rawEffective = mergedEnv[effectiveKey];
    const configured = rawEffective !== undefined && String(rawEffective) !== "";
    const inEnv = overrideSet.has(effectiveKey);
    const inDisk =
      Object.prototype.hasOwnProperty.call(diskEnv, effectiveKey) &&
      String(diskEnv[effectiveKey] ?? "") !== "";
    const overriddenByEnv =
      overrideSet.has(key) || (effectiveKey !== key && overrideSet.has(effectiveKey));

    out[key] = {
      key,
      effective_key: effectiveKey,
      configured,
      value: sensitive ? null : configured ? String(rawEffective) : null,
      source: inEnv ? "env" : inDisk ? "app.env" : "unset",
      overridden_by_env: overriddenByEnv,
      reload,
      hot_reloadable: reload === "hot",
      remote_editable: REMOTE_EDITABLE_ENV_KEYS.has(key),
      sensitive,
    };
  }

  return out;
}

// 校验并原子更新 app.env：
// - source="remote" 硬拦截任何不在 REMOTE_EDITABLE_ENV_KEYS 中的键，直接抛 remote_env_key_forbidden 且零落盘；
// - 先完整校验所有键名、禁止控制字符及领域合法性，任何一项失败均零落盘；
// - 返回热加载/需重启分类及被进程环境变量覆写的键列表。
export function patchNodeAppEnv(
  configDir,
  updates = {},
  { source = "local", processEnv = process.env, fsImpl = fs } = {}
) {
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    throw makeNodeConfigError("updates 必须是键值对象", "invalid_updates");
  }
  const normalizedSource = source === "local" ? "local" : "remote";
  const entries = Object.entries(updates);
  const normalizedUpdates = {};

  for (const [key, rawVal] of entries) {
    if (!ENV_KEY_RE.test(key)) {
      throw makeNodeConfigError(`非法的环境变量键名: ${key}`, "invalid_env_key");
    }
    if (normalizedSource === "remote" && !REMOTE_EDITABLE_ENV_KEYS.has(key)) {
      throw makeNodeConfigError(
        `远程配置禁止修改环境变量: ${key}`,
        "remote_env_key_forbidden"
      );
    }

    if (rawVal === undefined || rawVal === null) {
      normalizedUpdates[key] = null;
      continue;
    }
    if (typeof rawVal === "object") {
      throw makeNodeConfigError(`环境变量 ${key} 的值必须是标量`, "invalid_env_value");
    }
    const strVal = typeof rawVal === "boolean" ? (rawVal ? "1" : "0") : String(rawVal);
    if (/[\r\n\0]/.test(strVal)) {
      throw makeNodeConfigError(`环境变量 ${key} 的值不能包含换行符或空字符`, "invalid_env_value");
    }

    if (key === "AH_IMESSAGE_WAKE") {
      const boolVal = parseBoolSetting(strVal);
      if (boolVal === null) {
        throw makeNodeConfigError(
          `AH_IMESSAGE_WAKE 仅支持布尔开关（1/0/true/false/yes/no/on/off），收到: ${strVal}`,
          "invalid_env_value"
        );
      }
      normalizedUpdates[key] = boolVal ? "1" : "0";
      continue;
    }

    if (key === "AH_IMESSAGE_WAKE_TARGETS") {
      const trimmed = strVal.trim();
      if (!trimmed) {
        normalizedUpdates[key] = "";
      } else {
        const norm = normalizeImessageWakeTargetsInput(trimmed);
        if (!norm.ok) {
          throw makeNodeConfigError(norm.error, norm.code || "invalid_wake_target");
        }
        normalizedUpdates[key] = norm.value;
      }
      continue;
    }

    if (
      key === "AH_REMOTE_DEVICE_SETTINGS" ||
      key === "AH_REMOTE_WORKSPACE_EDIT" ||
      key === "AH_NATIVE_CODEX" ||
      key === "AH_NATIVE_CLAUDE"
    ) {
      const trimmed = strVal.trim();
      if (!trimmed) {
        normalizedUpdates[key] = null;
      } else {
        const boolVal = parseBoolSetting(trimmed);
        if (boolVal === null) {
          throw makeNodeConfigError(
            `${key} 仅支持布尔开关（1/0/true/false/yes/no/on/off），收到: ${strVal}`,
            "invalid_env_value"
          );
        }
        normalizedUpdates[key] = boolVal ? "1" : "0";
      }
      continue;
    }

    normalizedUpdates[key] = strVal;
  }

  const { diskEnv, overrides } = readNodeAppEnvState(configDir, { processEnv });
  const overrideSet = new Set(overrides);

  const changedKeys = [];
  for (const [k, nextVal] of Object.entries(normalizedUpdates)) {
    const hadPrev = Object.prototype.hasOwnProperty.call(diskEnv, k);
    const prevVal = diskEnv[k];
    if (nextVal === null) {
      if (hadPrev) changedKeys.push(k);
    } else if (!hadPrev || prevVal !== nextVal) {
      changedKeys.push(k);
    }
  }

  if (Object.keys(normalizedUpdates).length > 0 && changedKeys.length > 0) {
    writeLockedAppEnvVars(configDir, normalizedUpdates, { fsImpl });
  } else if (Object.keys(normalizedUpdates).length > 0) {
    // 即使值未变，也对既有符号链接目标执行安全校验，避免软链目标静默通过。
    const envPath = path.resolve(configDir, "app.env");
    try {
      const st = fsImpl.lstatSync(envPath);
      if (st.isSymbolicLink()) {
        throw makeNodeConfigError(`拒绝向符号链接目标写入配置文件: ${envPath}`, "symlink_target_forbidden");
      }
    } catch (err) {
      if (err?.code === "symlink_target_forbidden") throw err;
    }
  }

  const hotReloadedKeys = [];
  const restartKeys = [];
  for (const k of changedKeys) {
    if (isHotReloadEnvKey(k)) hotReloadedKeys.push(k);
    else restartKeys.push(k);
  }
  const requestedKeys = Object.keys(normalizedUpdates);
  // 若修改的是历史别名键（如 AH_REMOTE_WORKSPACE_EDIT），进程级规范键（AH_REMOTE_DEVICE_SETTINGS）同样会优先生效，需一并提示覆写。
  const overriddenByEnv = requestedKeys.filter((k) => {
    if (overrideSet.has(k)) return true;
    const canonical = ALIAS_TO_CANONICAL_KEY.get(k);
    return Boolean(canonical && overrideSet.has(canonical));
  });
  const restartRequired = restartKeys.length > 0;
  const hotReloadable =
    changedKeys.length > 0
      ? restartKeys.length === 0
      : requestedKeys.every(isHotReloadEnvKey);

  return {
    ok: true,
    changed_keys: changedKeys,
    hot_reloaded_keys: hotReloadedKeys,
    restart_required: restartRequired,
    requires_restart: restartRequired,
    hot_reloadable: hotReloadable,
    restart_keys: restartKeys,
    overridden_by_env: overriddenByEnv,
  };
}

function readWorkersListFromFs(workersPath, fsImpl) {
  let exists = false;
  let raw = "";
  try {
    raw = fsImpl.readFileSync(workersPath, "utf8");
    exists = true;
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, workers: [] };
    throw err;
  }
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workers) ? parsed.workers : [];
  return { exists, workers: list };
}

function validateWorkersList(list) {
  if (!Array.isArray(list)) {
    throw makeNodeConfigError("workers.json 内容必须是数组", "invalid_workers_list");
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw makeNodeConfigError(`workers.json 第 ${i} 项必须是对象`, "invalid_worker_entry");
    }
    if (typeof item.key !== "string" || !item.key.trim()) {
      throw makeNodeConfigError(`workers.json 第 ${i} 项缺少非空字符串 key`, "invalid_worker_entry");
    }
  }
}

// 统一 workers.json 读-改-校验-原子写入口：
// 1) 在深拷贝副本上执行 mutatorFn，抛错或返回 { abort: true } 时零写盘且不污染缓存；
// 2) 写前校验列表结构并经由 writeJsonAtomic 防软链、原子替换、0600 权限与缓存失效。
export function mutateWorkersJson(configDir, mutatorFn, { fsImpl = fs } = {}) {
  if (typeof mutatorFn !== "function") {
    throw makeNodeConfigError("mutatorFn 必须是函数", "invalid_mutator");
  }
  const workersPath = path.resolve(configDir, "workers.json");
  const { exists, workers: beforeWorkers } = readWorkersListFromFs(workersPath, fsImpl);
  const draft = structuredClone(beforeWorkers);
  const outcome = mutatorFn(draft);

  if (outcome && typeof outcome === "object" && !Array.isArray(outcome) && outcome.abort === true) {
    return {
      ok: true,
      aborted: true,
      changed: false,
      workers: beforeWorkers,
      result: outcome,
    };
  }

  let nextWorkers;
  let forceWrite = false;
  let extraResult = outcome;
  if (outcome === undefined) {
    nextWorkers = draft;
    extraResult = undefined;
  } else if (Array.isArray(outcome)) {
    nextWorkers = outcome;
    extraResult = undefined;
  } else if (outcome && typeof outcome === "object" && Array.isArray(outcome.workers)) {
    nextWorkers = outcome.workers;
    forceWrite = Boolean(outcome.forceWrite);
    extraResult = outcome.result !== undefined ? outcome.result : outcome;
  } else {
    throw makeNodeConfigError("mutatorFn 必须返回 Worker 数组、{ workers }、{ abort: true } 或 undefined", "invalid_workers_list");
  }

  validateWorkersList(nextWorkers);

  const changed = JSON.stringify(beforeWorkers) !== JSON.stringify(nextWorkers);
  if (!changed && !(forceWrite && !exists)) {
    return {
      ok: true,
      aborted: false,
      changed: false,
      workers: beforeWorkers,
      result: extraResult,
    };
  }

  writeJsonAtomic(workersPath, nextWorkers, 0o600, { fsImpl });
  invalidateConfigCache(configDir);
  return {
    ok: true,
    aborted: false,
    changed: true,
    workers: nextWorkers,
    result: extraResult,
  };
}
