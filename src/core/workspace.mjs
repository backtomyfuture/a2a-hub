// 任务级工作区根目录解析、白名单扫描与防逃逸路径校验。
// 根目录仅从本地 workers.json 的 workspace_root 或系统「文稿」目录解析，绝不接受远端任务传入路径。

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeHttpError } from "./errors.mjs";

export const MAX_WORKSPACES = 200;
export const MAX_WORKSPACE_NAME_LEN = 128;

// 仅在进程内缓存默认文稿目录（按调用方注入的 execFileSyncFn 与 fsImpl 隔离），避免每次任务重复拉起系统命令。
const defaultDocumentsCache = new WeakMap();

function getCacheBucket(execFn, fsImpl) {
  let byFs = defaultDocumentsCache.get(execFn);
  if (!byFs) {
    byFs = new WeakMap();
    defaultDocumentsCache.set(execFn, byFs);
  }
  let map = byFs.get(fsImpl);
  if (!map) {
    map = new Map();
    byFs.set(fsImpl, map);
  }
  return map;
}

export function validateWorkspaceName(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") {
    throw makeHttpError("workspace 必须是字符串", 400, "invalid_workspace");
  }
  if (raw !== raw.trim() || raw.trim() === "" || /[\x00-\x1f\x7f\u00a0\u200b-\u200d\ufeff]/.test(raw)) {
    throw makeHttpError("非法工作区名称：不能包含首尾空白、纯空白或控制字符", 400, "invalid_workspace");
  }
  if (raw.length > MAX_WORKSPACE_NAME_LEN) {
    throw makeHttpError(`工作区名称过长（最多 ${MAX_WORKSPACE_NAME_LEN} 个字符）`, 400, "invalid_workspace");
  }
  if (raw === "." || raw === ".." || raw.includes("..") || raw.startsWith(".")) {
    throw makeHttpError("非法工作区名称：不能以 \".\" 开头或包含 \"..\"", 400, "invalid_workspace");
  }
  if (
    raw.includes("/") ||
    raw.includes("\\") ||
    path.isAbsolute(raw) ||
    path.posix.isAbsolute(raw) ||
    path.win32.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw)
  ) {
    throw makeHttpError("非法工作区名称：只允许根目录下一级子目录名，禁止绝对路径或路径分隔符", 400, "invalid_workspace");
  }
  return raw;
}

export function isSafeWorkspaceName(raw) {
  if (typeof raw !== "string" || !raw) return false;
  try {
    return validateWorkspaceName(raw) !== "";
  } catch {
    return false;
  }
}

export function normalizeWorkspacesList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!isSafeWorkspaceName(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  out.sort();
  return out.slice(0, MAX_WORKSPACES);
}

function findEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return String(env[key]);
  }
  const upper = String(key || "").toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return String(v);
  }
  return undefined;
}

function expandWindowsEnvVars(rawValue, env, homeDir) {
  return String(rawValue || "").replace(/%([^%]+)%/g, (full, varName) => {
    const hit = findEnvCaseInsensitive(env, varName);
    if (hit !== undefined && hit !== "") return hit;
    if (String(varName).toUpperCase() === "USERPROFILE" && homeDir) return homeDir;
    return full;
  });
}

function parseWindowsRegistryPersonal(stdout, env, homeDir) {
  const lines = String(stdout || "").split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    if (!raw) continue;
    const expanded = expandWindowsEnvVars(raw, env, homeDir).trim();
    if (!expanded || /%[^%]+%/.test(expanded)) continue;
    return expanded;
  }
  return "";
}

function parseXdgDocumentsDir(content, homeDir) {
  let result = "";
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^XDG_DOCUMENTS_DIR\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    let val = m[1].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\(["\\$])/g, "$1");
      }
    }
    if (homeDir) {
      val = val.replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
    }
    val = val.trim();
    if (!val) continue;
    const normHome = homeDir ? path.posix.resolve(homeDir) : "";
    const resolved = homeDir && !path.posix.isAbsolute(val) ? path.posix.resolve(homeDir, val) : val;
    const normResolved = path.posix.resolve(resolved);
    // xdg-user-dirs 以 "$HOME/" 表示该特殊目录已禁用，此时回退 ~/Documents
    if (normHome && normResolved === normHome) continue;
    result = normResolved;
  }
  return result;
}

function resolveWindowsDocumentsDir({ homeDir, env, execFileSyncFn }) {
  try {
    const regOut = execFileSyncFn(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
        "/v",
        "Personal",
      ],
      { encoding: "utf8", timeout: 2000, windowsHide: true, env }
    );
    const parsed = parseWindowsRegistryPersonal(regOut, env, homeDir);
    if (parsed) return parsed;
  } catch {}

  try {
    const psOut = execFileSyncFn(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('MyDocuments')"],
      { encoding: "utf8", timeout: 3000, windowsHide: true, env }
    );
    const trimmed = String(psOut || "").trim();
    if (trimmed) return trimmed;
  } catch {}

  return "";
}

function resolveLinuxDocumentsDir({ homeDir, env, fsImpl, execFileSyncFn }) {
  const xdgConfigHome = String(env?.XDG_CONFIG_HOME || "").trim() || (homeDir ? path.posix.join(homeDir, ".config") : "");
  if (xdgConfigHome) {
    const userDirsPath = path.posix.join(xdgConfigHome, "user-dirs.dirs");
    try {
      const content = fsImpl.readFileSync(userDirsPath, "utf8");
      const parsed = parseXdgDocumentsDir(content, homeDir);
      if (parsed) return parsed;
    } catch {}
  }

  try {
    const out = execFileSyncFn("xdg-user-dir", ["DOCUMENTS"], {
      encoding: "utf8",
      timeout: 2000,
      env,
    });
    const trimmed = String(out || "").trim();
    if (trimmed) {
      const normHome = homeDir ? path.posix.resolve(homeDir) : "";
      const normOut = path.posix.resolve(trimmed);
      if (!normHome || normOut !== normHome) return normOut;
    }
  } catch {}

  return homeDir ? path.posix.join(homeDir, "Documents") : "";
}

export function resolveDefaultDocumentsDir({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  fsImpl = fs,
  execFileSyncFn = execFileSync,
  useCache = true,
} = {}) {
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  const cacheKey = [
    platform,
    effHome,
    String(env?.XDG_CONFIG_HOME || ""),
    String(env?.XDG_DOCUMENTS_DIR || ""),
    String(env?.USERPROFILE || ""),
    String(env?.OneDrive || ""),
    String(env?.OneDriveCommercial || ""),
  ].join("\0");

  const bucket = useCache ? getCacheBucket(execFileSyncFn, fsImpl) : null;
  if (bucket && bucket.has(cacheKey)) {
    return bucket.get(cacheKey);
  }

  let resolved = "";
  if (platform === "darwin") {
    resolved = effHome ? path.posix.join(effHome, "Documents") : "";
  } else if (platform === "win32") {
    resolved = resolveWindowsDocumentsDir({ homeDir: effHome, env, execFileSyncFn });
  } else {
    resolved = resolveLinuxDocumentsDir({ homeDir: effHome, env, fsImpl, execFileSyncFn });
  }

  if (bucket) {
    bucket.set(cacheKey, resolved);
  }
  return resolved;
}

function expandRootHomePath(rawPath, homeDir, isWin) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const pApi = isWin ? path.win32 : path.posix;
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || (isWin && s.startsWith("~\\"))) {
    return pApi.join(homeDir, s.slice(2));
  }
  return s;
}

export function resolveWorkerWorkspaceRoot(
  worker,
  {
    platform = process.platform,
    homeDir = os.homedir(),
    env = process.env,
    fsImpl = fs,
    execFileSyncFn = execFileSync,
    useCache = true,
  } = {}
) {
  const isWin = platform === "win32";
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  let candidate = "";

  if (
    worker &&
    typeof worker === "object" &&
    Object.prototype.hasOwnProperty.call(worker, "workspace_root") &&
    worker.workspace_root !== undefined &&
    worker.workspace_root !== null
  ) {
    const raw = String(worker.workspace_root).trim();
    // 显式设为空字符串即关闭该 Worker 的任务级工作区能力
    if (!raw) return "";
    candidate = expandRootHomePath(raw, effHome, isWin);
  } else {
    candidate = resolveDefaultDocumentsDir({
      platform,
      homeDir: effHome,
      env,
      fsImpl,
      execFileSyncFn,
      useCache,
    });
  }

  if (!candidate) return "";
  try {
    const st = fsImpl.statSync(candidate);
    if (!st || !st.isDirectory()) return "";
    return candidate;
  } catch {
    return "";
  }
}

export function isPathInsideRoot(rootReal, targetReal, pApi = path) {
  if (!rootReal || !targetReal) return false;
  const rel = pApi.relative(rootReal, targetReal);
  if (!rel || rel === "." || rel === "..") return false;
  if (rel.startsWith(`..${pApi.sep}`)) return false;
  if (pApi.isAbsolute(rel)) return false;
  return true;
}

function safeRealpath(targetPath, fsImpl, pApi) {
  if (typeof fsImpl.realpathSync === "function") {
    return fsImpl.realpathSync(targetPath);
  }
  return pApi.resolve(targetPath);
}

export function listWorkspacesForWorker(worker, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const fsImpl = opts.fsImpl || fs;

  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, platform, fsImpl });
  if (!rootDir) return [];

  let rootReal;
  let entries;
  try {
    rootReal = safeRealpath(rootDir, fsImpl, pApi);
    entries = fsImpl.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const names = [];
  const seen = new Set();
  for (const ent of entries) {
    const name = String(ent?.name || "");
    if (!name || name.startsWith(".") || seen.has(name) || !isSafeWorkspaceName(name)) continue;

    if (ent.isDirectory?.()) {
      seen.add(name);
      names.push(name);
      continue;
    }

    if (ent.isSymbolicLink?.()) {
      const full = pApi.join(rootDir, name);
      try {
        const st = fsImpl.statSync(full);
        if (!st || !st.isDirectory()) continue;
        const targetReal = safeRealpath(full, fsImpl, pApi);
        if (!isPathInsideRoot(rootReal, targetReal, pApi)) continue;
        seen.add(name);
        names.push(name);
      } catch {
        continue;
      }
    }
  }

  names.sort();
  return names.slice(0, MAX_WORKSPACES);
}

export function resolveWorkspaceDir(worker, workspaceName, opts = {}) {
  const name = validateWorkspaceName(workspaceName);
  if (!name) return "";

  const platform = opts.platform || process.platform;
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const fsImpl = opts.fsImpl || fs;

  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, platform, fsImpl });
  if (!rootDir) {
    throw makeHttpError(
      `工作区功能未开启或根目录不存在，无法使用工作区「${name}」`,
      400,
      "workspace_unavailable"
    );
  }

  let rootReal;
  try {
    rootReal = safeRealpath(rootDir, fsImpl, pApi);
  } catch {
    throw makeHttpError(`工作区根目录不可访问: ${rootDir}`, 400, "workspace_unavailable");
  }

  const candidate = pApi.join(rootDir, name);
  let st;
  try {
    st = fsImpl.statSync(candidate);
  } catch {
    st = null;
  }
  if (!st || !st.isDirectory()) {
    throw makeHttpError(`工作区目录不存在: ${name}`, 400, "workspace_not_found");
  }

  let targetReal;
  try {
    targetReal = safeRealpath(candidate, fsImpl, pApi);
  } catch {
    throw makeHttpError(`无法解析工作区路径: ${name}`, 400, "workspace_not_found");
  }

  if (!isPathInsideRoot(rootReal, targetReal, pApi)) {
    throw makeHttpError(
      `工作区「${name}」指向根目录之外（符号链接逃逸），已拒绝执行`,
      400,
      "workspace_escape_forbidden"
    );
  }

  return targetReal;
}
