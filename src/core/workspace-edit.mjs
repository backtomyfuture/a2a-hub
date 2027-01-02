// 控制台设置「工作区根目录」：设备级与 Worker 级状态快照（上报）及设备本机落盘。
// 安全边界：改动只在设备本机执行，远程设置通道始终启用且严格校验路径（绝对路径或 ~/、禁止 ..、环境变量与符号链接，拒绝根目录与用户主目录本身）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigJson, saveConfigJson } from "./config.mjs";
import { mutateWorkersJson } from "./node-config.mjs";
import {
  DEFAULT_WORKSPACE_DIR_NAME,
  ensureDefaultWorkspaceRoot,
  isT3Worker,
  loadT3TrustedFolders,
  parseTrustedFolderPath,
  resolveDefaultWorkspaceRoot,
  resolveWorkerWorkspaceRoot,
  verifyTrustedFolderDir,
} from "./workspace.mjs";

export const WORKSPACE_ROOT_MODES = ["default", "custom", "disabled"];
export const DEVICE_WORKSPACE_ROOT_MODES = ["default", "custom", "disabled"];
export const WORKER_WORKSPACE_ROOT_MODES = ["inherit", "default", "custom", "disabled"];
export const MAX_ROOT_PATH_LEN = 1024;

const MAX_REPORTED_SUGGESTIONS = 8;
// 常见的「放项目的目录」，存在才会出现在控制台的下拉建议里。
const SUGGESTED_ROOT_DIRS = [
  DEFAULT_WORKSPACE_DIR_NAME,
  "Documents",
  "Desktop",
  "Developer",
  "Projects",
  "code",
  "src",
  "workspace",
];

export const WORKSPACE_EDIT_ERROR_MESSAGES = {
  invalid_request: "请求格式不正确",
  invalid_path: "路径格式不合法",
  missing_path: "请填写目录路径",
  env_var_forbidden: "路径不能含环境变量",
  relative_path_forbidden: "路径必须是绝对路径或以 ~/ 开头，且不能含 ..",
  path_not_found: "目录不存在",
  path_not_directory: "不是目录",
  path_inaccessible: "目录不可访问",
  path_realpath_failed: "无法解析目录真实路径",
  trailing_symlink_forbidden: "目录是符号链接，已拒绝",
  root_forbidden: "不能把文件系统根目录设为工作区根目录",
  home_forbidden: "不能把用户主目录本身设为工作区根目录，请选其下的子目录",
  t3_trusted_override: "该电脑存在 T3 可信清单，它优先于根目录；请先在该电脑处理清单文件",
  write_failed: "写入本机配置文件失败",
  worker_not_found: "该电脑上找不到这个 Worker",
};

function message(code) {
  return WORKSPACE_EDIT_ERROR_MESSAGES[code] || code;
}

function hasOwnRoot(worker) {
  return Boolean(worker) && Object.prototype.hasOwnProperty.call(worker, "workspace_root") && worker.workspace_root != null;
}

function isDir(fsImpl, p) {
  try {
    return fsImpl.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function collectSuggestions(homeDir, rootDir, fsImpl, platform = process.platform) {
  const pApi = platform === "win32" ? path.win32 : path.posix;
  const suggestions = [];
  if (homeDir) {
    for (const name of SUGGESTED_ROOT_DIRS) {
      const p = pApi.join(homeDir, name);
      if (p !== rootDir && isDir(fsImpl, p)) suggestions.push(p);
    }
  }
  return suggestions.slice(0, MAX_REPORTED_SUGGESTIONS);
}

const MODE_BY_STATUS = { ok: "list", empty_explicit: "empty", all_filtered_empty: "fail_closed", error: "fail_closed" };

// 设备级工作区根目录快照：存储在 config.json 的 workspaceRoot（缺省=~/a2a-workspace，""=关闭，路径=自定义）。
export function buildDeviceWorkspaceState({
  deviceWorkspaceRoot = undefined,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  const rootDir = resolveWorkerWorkspaceRoot({}, { deviceWorkspaceRoot, homeDir: effHome, env, platform, fsImpl });
  let rootMode = "default";
  let configured = "";
  if (deviceWorkspaceRoot !== undefined && deviceWorkspaceRoot !== null) {
    configured = String(deviceWorkspaceRoot).trim();
    rootMode = configured ? "custom" : "disabled";
  }
  const suggestions = collectSuggestions(effHome, rootDir, fsImpl, platform);
  return {
    root_mode: rootMode,
    root_path: rootDir,
    ...(rootMode === "custom" ? { configured_path: configured } : {}),
    suggestions,
  };
}

// Worker 级工作区根目录快照：未配置 workspace_root 时继承设备级根目录（inherited: true）。
export function buildWorkspaceState(worker, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const homeDir = String(opts.homeDir || os.homedir() || "");
  const deviceWorkspaceRoot = opts.deviceWorkspaceRoot;
  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, deviceWorkspaceRoot, fsImpl });

  const inherited = !hasOwnRoot(worker);
  let rootMode = "inherit";
  let configured = "";
  if (!inherited) {
    configured = String(worker.workspace_root).trim();
    rootMode = configured ? "custom" : "disabled";
  }

  const state = {
    root_mode: rootMode,
    inherited,
    root_path: rootDir,
    ...(rootMode === "custom" ? { configured_path: configured } : {}),
    suggestions: collectSuggestions(homeDir, rootDir, fsImpl, platform),
  };
  if (isT3Worker(worker)) {
    const trusted = opts.trustedFoldersResult || loadT3TrustedFolders({ ...opts, fsImpl });
    if (trusted.active) state.trusted_override = MODE_BY_STATUS[trusted.status] || "fail_closed";
  }
  return state;
}

// 兼容保留：记录最近一次远程设置修改结果。
export function sanitizeWorkspaceEditMeta(raw) {
  const out = { remote_edit: true };
  const a = raw?.applied;
  if (a && typeof a === "object") {
    out.applied = {
      request_id: String(a.request_id || "").slice(0, 64),
      at: Number(a.at) || 0,
      ok: a.ok === true,
      code: String(a.code || "").slice(0, 40),
      operator: String(a.operator || "").slice(0, 40),
      mode: WORKER_WORKSPACE_ROOT_MODES.includes(a.mode) ? a.mode : "",
      path: String(a.path || "").slice(0, MAX_ROOT_PATH_LEN),
    };
  }
  return out;
}

function fail(code, detail) {
  return { ok: false, code, message: message(code), ...(detail ? { detail } : {}) };
}

// 校验自定义根目录：返回 { ok, configuredPath } 或 { ok:false, code }。
function validateCustomRoot(rawPath, { homeDir, platform, fsImpl }) {
  const pApi = platform === "win32" && fsImpl !== fs ? path.win32 : path;
  const parsed = parseTrustedFolderPath(rawPath, { homeDir, platform, pApi });
  if (!parsed.ok) return fail(parsed.code);
  const configuredPath = parsed.configuredPath;
  const dir = verifyTrustedFolderDir(configuredPath, { fsImpl, pApi });
  if (!dir.ok) return fail(dir.code);
  const realOf = (p) => {
    try {
      return fsImpl.realpathSync(p);
    } catch {
      return p;
    }
  };
  const isFsRoot = (p) => pApi.parse(p).root === p;
  if (isFsRoot(configuredPath) || isFsRoot(dir.realPath)) return fail("root_forbidden");
  if (homeDir) {
    const resolvedHome = pApi.resolve(homeDir);
    const realHome = realOf(homeDir);
    const homes = new Set([resolvedHome, realHome]);
    if (homes.has(configuredPath) || homes.has(dir.realPath)) return fail("home_forbidden");
    // 大小写不敏感文件系统（macOS / Windows）按小写路径兜底，并补充 dev/ino 校验。
    if (platform === "darwin" || platform === "win32") {
      const lowerHomes = new Set([resolvedHome.toLowerCase(), realHome.toLowerCase()]);
      if (lowerHomes.has(configuredPath.toLowerCase()) || lowerHomes.has(dir.realPath.toLowerCase())) {
        return fail("home_forbidden");
      }
    }
    const statOf = (p) => {
      try {
        return fsImpl.statSync(p);
      } catch {
        return null;
      }
    };
    const homeStat = statOf(realHome) || statOf(resolvedHome);
    const dirStat = statOf(dir.realPath);
    if (
      homeStat &&
      dirStat &&
      Number.isFinite(homeStat.dev) &&
      Number.isFinite(homeStat.ino) &&
      homeStat.ino !== 0 &&
      homeStat.dev === dirStat.dev &&
      homeStat.ino === dirStat.ino
    ) {
      return fail("home_forbidden");
    }
  }
  return { ok: true, configuredPath };
}

// 写入设备级工作区根目录到 config.json 的 workspaceRoot：
// - default：删除 workspaceRoot 并自动创建 ~/a2a-workspace
// - disabled：写 workspaceRoot = ""
// - custom：校验后写入绝对路径
export function applyDeviceWorkspaceRoot(configDir, req, opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const mode = req?.mode;
  if (!DEVICE_WORKSPACE_ROOT_MODES.includes(mode)) return fail("invalid_request");

  let next;
  if (mode === "custom") {
    const rawPath = typeof req.path === "string" ? req.path : "";
    if (!rawPath.trim()) return fail("missing_path");
    if (rawPath.length > MAX_ROOT_PATH_LEN) return fail("invalid_path");
    const v = validateCustomRoot(rawPath.trim(), { homeDir, platform, fsImpl });
    if (!v.ok) return v;
    next = v.configuredPath;
  } else if (mode === "disabled") {
    next = "";
  } else {
    ensureDefaultWorkspaceRoot({ homeDir, env: opts.env, platform, fsImpl });
  }

  try {
    const cfg = loadConfigJson(configDir);
    const hasOwn = Object.prototype.hasOwnProperty.call(cfg, "workspaceRoot") && cfg.workspaceRoot != null;
    const before = hasOwn ? String(cfg.workspaceRoot) : undefined;
    if (mode === "default" ? before === undefined : before === next) {
      return { ok: true, changed: false, mode, path: next ?? "" };
    }
    const nextCfg = { ...cfg };
    if (mode === "default") delete nextCfg.workspaceRoot;
    else nextCfg.workspaceRoot = next;
    saveConfigJson(configDir, nextCfg);
    return { ok: true, changed: true, mode, path: next ?? "" };
  } catch (err) {
    return fail("write_failed", String(err?.code || err?.message || err));
  }
}

// 把请求写进 workers.json 里指定 Worker 的 workspace_root：
// - inherit：删除字段（继承设备级 workspaceRoot）
// - default：当设备级为默认时删除字段；当设备级已自定义/关闭时显式指向 ~/a2a-workspace
// - disabled：写 ""
// - custom：写校验后的绝对路径
export function applyWorkspaceRoot(configDir, workerKey, req, opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const mode = req?.mode;
  if (!WORKER_WORKSPACE_ROOT_MODES.includes(mode)) return fail("invalid_request");

  let outcome = null;
  try {
    mutateWorkersJson(
      configDir,
      (workers) => {
        const worker = workers.find((w) => w && w.key === workerKey);
        if (!worker) {
          outcome = fail("worker_not_found");
          return { abort: true };
        }
        if (isT3Worker(worker) && loadT3TrustedFolders({ homeDir, env: opts.env, platform, fsImpl }).active) {
          outcome = fail("t3_trusted_override");
          return { abort: true };
        }

        const cfg = opts.deviceWorkspaceRoot !== undefined
          ? { workspaceRoot: opts.deviceWorkspaceRoot }
          : loadConfigJson(configDir);
        const deviceHasCustomOrDisabled =
          Object.prototype.hasOwnProperty.call(cfg, "workspaceRoot") && cfg.workspaceRoot != null;

        let next;
        let shouldDelete = false;
        if (mode === "inherit") {
          shouldDelete = true;
        } else if (mode === "default") {
          const defDir = ensureDefaultWorkspaceRoot({ homeDir, env: opts.env, platform, fsImpl })
            || resolveDefaultWorkspaceRoot({ homeDir, env: opts.env, platform });
          if (deviceHasCustomOrDisabled && defDir) {
            next = defDir;
          } else {
            shouldDelete = true;
          }
        } else if (mode === "custom") {
          const rawPath = typeof req.path === "string" ? req.path : "";
          if (!rawPath.trim()) {
            outcome = fail("missing_path");
            return { abort: true };
          }
          if (rawPath.length > MAX_ROOT_PATH_LEN) {
            outcome = fail("invalid_path");
            return { abort: true };
          }
          const v = validateCustomRoot(rawPath.trim(), { homeDir, platform, fsImpl });
          if (!v.ok) {
            outcome = v;
            return { abort: true };
          }
          next = v.configuredPath;
        } else if (mode === "disabled") {
          next = "";
        }

        const before = hasOwnRoot(worker) ? String(worker.workspace_root) : undefined;
        if (shouldDelete ? before === undefined : before === next) {
          outcome = { ok: true, changed: false, mode, path: next ?? "" };
          return { abort: true };
        }
        if (shouldDelete) delete worker.workspace_root;
        else worker.workspace_root = next;
        outcome = { ok: true, changed: true, mode, path: next ?? "" };
        return workers;
      },
      { fsImpl }
    );
  } catch (err) {
    return fail("write_failed", String(err?.code || err?.message || err));
  }
  return outcome || fail("write_failed");
}
