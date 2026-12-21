// 控制台设置「工作区根目录」：状态快照（上报）与设备本机落盘（改写 workers.json 的 workspace_root）。
// 安全边界：改动只在设备本机执行，开关 AH_REMOTE_DEVICE_SETTINGS（兼容旧键 AH_REMOTE_WORKSPACE_EDIT）由设备本机决定；
// 路径沿用可信清单的同一套校验（绝对路径或 ~/、禁止 ..、环境变量与符号链接），并额外拒绝文件系统根与用户主目录本身。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mutateWorkersJson, resolveRemoteDeviceSettings } from "./node-config.mjs";
import {
  isT3Worker,
  loadT3TrustedFolders,
  parseTrustedFolderPath,
  resolveWorkerWorkspaceRoot,
  verifyTrustedFolderDir,
} from "./workspace.mjs";

export const WORKSPACE_ROOT_MODES = ["default", "custom", "disabled"];
export const MAX_ROOT_PATH_LEN = 1024;

const MAX_REPORTED_SUGGESTIONS = 8;
// 常见的「放项目的目录」，存在才会出现在控制台的下拉建议里。
const SUGGESTED_ROOT_DIRS = ["Documents", "Desktop", "Downloads", "Developer", "Projects", "code", "src", "workspace"];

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
  write_failed: "写入本机 workers.json 失败",
  remote_edit_disabled: "该电脑未开启远程修改工作区根目录",
  worker_not_found: "该电脑上找不到这个 Worker",
};

function message(code) {
  return WORKSPACE_EDIT_ERROR_MESSAGES[code] || code;
}

// 远程修改开关：统一走 node-config.mjs 解析（AH_REMOTE_DEVICE_SETTINGS 优先于旧键 AH_REMOTE_WORKSPACE_EDIT），否则取 defaultValue。
export function resolveRemoteWorkspaceEdit(env = process.env, defaultValue = false) {
  return resolveRemoteDeviceSettings(env, defaultValue);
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

const MODE_BY_STATUS = { ok: "list", empty_explicit: "empty", all_filtered_empty: "fail_closed", error: "fail_closed" };

// 上报给控制台的状态快照：当前根目录模式与解析后的路径、下拉建议，以及 T3 可信清单是否在覆盖根目录。
export function buildWorkspaceState(worker, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const homeDir = String(opts.homeDir || os.homedir() || "");
  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, fsImpl });

  let rootMode = "default";
  let configured = "";
  if (hasOwnRoot(worker)) {
    configured = String(worker.workspace_root).trim();
    rootMode = configured ? "custom" : "disabled";
  }

  const suggestions = [];
  if (homeDir) {
    for (const name of SUGGESTED_ROOT_DIRS) {
      const p = path.join(homeDir, name);
      if (p !== rootDir && isDir(fsImpl, p)) suggestions.push(p);
    }
  }

  const state = {
    root_mode: rootMode,
    root_path: rootDir,
    ...(rootMode === "custom" ? { configured_path: configured } : {}),
    suggestions: suggestions.slice(0, MAX_REPORTED_SUGGESTIONS),
  };
  if (isT3Worker(worker)) {
    const trusted = opts.trustedFoldersResult || loadT3TrustedFolders({ ...opts, fsImpl });
    if (trusted.active) state.trusted_override = MODE_BY_STATUS[trusted.status] || "fail_closed";
  }
  return state;
}

// 设备上报的「远程修改开关 + 最近一次修改结果」；Hub 与控制台只当展示数据，真正的授权在设备本机。
export function sanitizeWorkspaceEditMeta(raw) {
  const out = { remote_edit: raw?.remote_edit === true };
  const a = raw?.applied;
  if (a && typeof a === "object") {
    out.applied = {
      request_id: String(a.request_id || "").slice(0, 64),
      at: Number(a.at) || 0,
      ok: a.ok === true,
      code: String(a.code || "").slice(0, 40),
      operator: String(a.operator || "").slice(0, 40),
      mode: WORKSPACE_ROOT_MODES.includes(a.mode) ? a.mode : "",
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
  const pApi = path;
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
    const homes = new Set([pApi.resolve(homeDir), realOf(homeDir)]);
    if (homes.has(configuredPath) || homes.has(dir.realPath)) return fail("home_forbidden");
  }
  return { ok: true, configuredPath };
}

// 把请求写进 workers.json 里指定 Worker 的 workspace_root：default 删除字段，disabled 写 ""，custom 写校验后的绝对路径。
// 读-改-写统一经由 mutateWorkersJson 原子执行，校验失败返回 { abort: true } 零写盘（全有或全无）。
export function applyWorkspaceRoot(configDir, workerKey, req, opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const mode = req?.mode;
  if (!WORKSPACE_ROOT_MODES.includes(mode)) return fail("invalid_request");

  let outcome = null;
  try {
    mutateWorkersJson(
      configDir,
      (workers) => {
        const worker = workers.find((w) => w && w.key === workerKey && w.enabled !== false);
        if (!worker) {
          outcome = fail("worker_not_found");
          return { abort: true };
        }
        if (isT3Worker(worker) && loadT3TrustedFolders({ homeDir, env: opts.env, platform, fsImpl }).active) {
          outcome = fail("t3_trusted_override");
          return { abort: true };
        }

        let next;
        if (mode === "custom") {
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
        if (mode === "default" ? before === undefined : before === next) {
          outcome = { ok: true, changed: false, mode, path: next ?? "" };
          return { abort: true };
        }
        if (mode === "default") delete worker.workspace_root;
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
