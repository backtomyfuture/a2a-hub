// 任务级工作区根目录解析、白名单扫描与防逃逸路径校验。
// 根目录仅从本地 workers.json 的 workspace_root 或系统「文稿」目录解析，绝不接受远端任务传入路径。

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeHttpError } from "./errors.mjs";

export const MAX_WORKSPACES = 200;
export const MAX_WORKSPACE_NAME_LEN = 128;
export const DEFAULT_WORKSPACE_DIR_NAME = "a2a-workspace";
export const T3_TRUSTED_FOLDERS_VERSION = 1;
export const T3_TRUSTED_FOLDERS_FILENAME = "trusted-folders.json";
export const MAX_TRUSTED_FOLDERS_FILE_BYTES = 1024 * 1024;

export const VALID_WORKSPACE_ISOLATIONS = new Set(["shared", "worktree"]);

export function validateWorkspaceIsolation(raw) {
  if (raw === undefined || raw === null || raw === "") return "shared";
  if (typeof raw !== "string") {
    throw makeHttpError("isolation 必须是字符串 (shared 或 worktree)", 400, "invalid_isolation");
  }
  const v = raw.trim().toLowerCase();
  if (!v) return "shared";
  if (!VALID_WORKSPACE_ISOLATIONS.has(v)) {
    throw makeHttpError(`非法工作区隔离策略: ${String(raw).slice(0, 40)}（仅允许 shared 或 worktree）`, 400, "invalid_isolation");
  }
  return v;
}

export function validateGitBaseRef(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") {
    throw makeHttpError("非法的 git base_ref", 400, "invalid_git_ref");
  }
  const v = raw.trim();
  if (!v) return "";
  if (
    v.startsWith("-") ||
    v.length > 200 ||
    /[\s\x00-\x1f\x7f~^:?*\[\\]/.test(v) ||
    v.includes("..") ||
    v.includes("@{ ".trim()) ||
    v.endsWith(".") ||
    v.endsWith("/") ||
    v.endsWith(".lock")
  ) {
    throw makeHttpError("非法的 git base_ref", 400, "invalid_git_ref");
  }
  return v;
}

const T3_ENV_VAR_RE = /(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)/;

// 仅在进程内缓存默认文稿目录与列表扫描结果（按注入的 fsImpl 隔离），避免热路径反复扫盘。
const defaultDocumentsCache = new WeakMap();
const trustedFoldersListCache = new WeakMap();
const TRUSTED_FOLDERS_LIST_CACHE_TTL_MS = 5000;

function getTrustedListCacheBucket(fsImpl) {
  let map = trustedFoldersListCache.get(fsImpl);
  if (!map) {
    map = new Map();
    trustedFoldersListCache.set(fsImpl, map);
  }
  return map;
}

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

export function resolveDefaultWorkspaceRoot({
  platform = process.platform,
  homeDir = undefined,
  env = process.env,
} = {}) {
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const effHome = String(homeDir ?? (env?.HOME || env?.USERPROFILE || os.homedir())).trim();
  return effHome ? pApi.join(effHome, DEFAULT_WORKSPACE_DIR_NAME) : "";
}

export function ensureDefaultWorkspaceRoot({
  platform = process.platform,
  homeDir = undefined,
  env = process.env,
  fsImpl = fs,
} = {}) {
  const dir = resolveDefaultWorkspaceRoot({ platform, homeDir, env });
  if (!dir) return "";
  try {
    const st = fsImpl.lstatSync?.(dir);
    if (st) {
      if (st.isSymbolicLink?.() || !st.isDirectory?.()) return "";
      return dir;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") return "";
  }
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return "";
  }
}

export function resolveWorkerWorkspaceRoot(
  worker,
  {
    deviceWorkspaceRoot = undefined,
    platform = process.platform,
    homeDir = os.homedir(),
    env = process.env,
    fsImpl = fs,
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
  } else if (deviceWorkspaceRoot !== undefined && deviceWorkspaceRoot !== null) {
    const raw = String(deviceWorkspaceRoot).trim();
    // 设备级显式设为空字符串即关闭默认工作区（未单独覆盖的 Worker 均关闭）
    if (!raw) return "";
    candidate = expandRootHomePath(raw, effHome, isWin);
  } else {
    candidate = resolveDefaultWorkspaceRoot({
      platform,
      homeDir: effHome,
      env,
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

function safeLstat(targetPath, fsImpl) {
  try {
    const stat = typeof fsImpl?.lstatSync === "function"
      ? fsImpl.lstatSync(targetPath)
      : fsImpl.statSync(targetPath);
    return { ok: true, stat };
  } catch (err) {
    return { ok: false, err };
  }
}

function makeLocalWorkspaceError(message, statusCode, code, localDetail = "") {
  return makeHttpError(message, statusCode, code, localDetail ? { localDetail: String(localDetail) } : null);
}

export function isT3Worker(worker) {
  if (!worker || typeof worker !== "object") return false;
  const platform = String(worker.platform || "").trim().toLowerCase();
  const key = String(worker.key || "").trim().toLowerCase();
  return platform === "t3" || key === "t3";
}

function resolveFsPathPlatform(fsImpl, platform = process.platform) {
  // 真实文件系统（fsImpl === fs）的路径格式必须跟随宿主机；
  // 仅在注入虚拟 fsImpl（如跨平台单测的 makeFakeFs）时才按注入 platform 切换 win32/posix。
  return fsImpl === fs ? process.platform : (platform || process.platform);
}

export function resolveT3TrustedFoldersPath({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const pApi = platform === "win32" ? path.win32 : path.posix;
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  if (t3Home) {
    return pApi.join(t3Home, T3_TRUSTED_FOLDERS_FILENAME);
  }
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  if (!effHome) return "";
  return pApi.join(effHome, ".t3", T3_TRUSTED_FOLDERS_FILENAME);
}

export function isT3TrustedFoldersPresent({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const effFs = fsImpl || fs;
  const pathPlatform = resolveFsPathPlatform(effFs, platform);
  const filePath = resolveT3TrustedFoldersPath({ homeDir, env, platform: pathPlatform });
  if (!filePath) return false;
  const ls = safeLstat(filePath, effFs);
  if (ls.ok) return true;
  const code = ls.err?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return false;
  // 权限不足、ELOOP 等无法证明文件不存在时一律按存在处理，守住 D4 fail-closed。
  return true;
}

export function parseTrustedFolderPath(rawPath, { homeDir, platform, pApi }) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { ok: false, code: "missing_path", message: "缺少有效路径 path" };
  }
  if (rawPath !== rawPath.trim() || rawPath.trim() === "" || /[\x00-\x1f\x7f]/.test(rawPath)) {
    return { ok: false, code: "invalid_path", message: "path 包含首尾空白、纯空白或控制字符" };
  }
  if (T3_ENV_VAR_RE.test(rawPath)) {
    return {
      ok: false,
      code: "env_var_forbidden",
      message: `path 禁止包含环境变量表达式（已拒绝: ${rawPath}）`,
    };
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes("..")) {
    return {
      ok: false,
      code: "relative_path_forbidden",
      message: `path 禁止包含 ".." 相对路径跳转段（已拒绝: ${rawPath}）`,
    };
  }
  const isWin = platform === "win32";
  let expanded = "";
  if (rawPath.startsWith("~/") || (isWin && rawPath.startsWith("~\\"))) {
    if (!homeDir) {
      return { ok: false, code: "invalid_path", message: "无法展开 ~/ 路径（缺少用户主目录）" };
    }
    expanded = pApi.join(homeDir, rawPath.slice(2));
  } else if (rawPath === "~" || rawPath.startsWith("~")) {
    return {
      ok: false,
      code: "relative_path_forbidden",
      message: `path 仅支持绝对路径或 ~/ 展开，禁止裸 ~ 或 ~user 表达（已拒绝: ${rawPath}）`,
    };
  } else {
    const isAbs = isWin ? /^[A-Za-z]:[\\/]/.test(rawPath) : path.posix.isAbsolute(rawPath);
    if (!isAbs) {
      return {
        ok: false,
        code: "relative_path_forbidden",
        message: `path 必须为当前平台绝对路径或 ~/ 开头（已拒绝: ${rawPath}）`,
      };
    }
    expanded = rawPath;
  }
  // 校验前剥离非根路径末尾斜杠，防止 POSIX lstatSync(link + "/") 隐式解引用绕过末端符号链接检测。
  return { ok: true, configuredPath: pApi.resolve(expanded) };
}

export function verifyTrustedFolderDir(configuredPath, { fsImpl, pApi }) {
  const ls = safeLstat(configuredPath, fsImpl);
  if (!ls.ok) {
    const code = ls.err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, code: "path_not_found", message: `目标目录不存在: ${configuredPath}` };
    }
    return {
      ok: false,
      code: "path_inaccessible",
      message: `目标目录不可访问 (${code || ls.err?.message || "unknown"}): ${configuredPath}`,
    };
  }
  if (ls.stat?.isSymbolicLink?.() === true) {
    return {
      ok: false,
      code: "trailing_symlink_forbidden",
      message: `目标路径末端为符号链接，已拒绝: ${configuredPath}`,
    };
  }
  if (!ls.stat?.isDirectory?.()) {
    return {
      ok: false,
      code: "path_not_directory",
      message: `目标路径不是目录: ${configuredPath}`,
    };
  }

  let realPath;
  try {
    realPath = safeRealpath(configuredPath, fsImpl, pApi);
  } catch (err) {
    return {
      ok: false,
      code: "path_realpath_failed",
      message: `无法解析目录真实路径 (${err?.code || err?.message || err}): ${configuredPath}`,
    };
  }

  let st;
  try {
    st = fsImpl.statSync(realPath);
  } catch (err) {
    return {
      ok: false,
      code: "path_inaccessible",
      message: `真实目录不可访问 (${err?.code || err?.message || err}): ${realPath}`,
    };
  }
  if (!st || !st.isDirectory?.()) {
    return { ok: false, code: "path_not_directory", message: `真实路径不是目录: ${realPath}` };
  }
  return { ok: true, realPath };
}

function makeTrustedErrorResult(filePath, errorMessage) {
  return {
    status: "error",
    active: true,
    failClosed: true,
    filePath,
    errorMessage,
    rawCount: 0,
    workspaces: [],
    entries: new Map(),
    skippedByName: new Map(),
    warnings: [],
  };
}

function parseTrustedFoldersManifest({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const effFs = fsImpl || fs;
  const pathPlatform = resolveFsPathPlatform(effFs, platform);
  const pApi = pathPlatform === "win32" ? path.win32 : path.posix;
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  const filePath = resolveT3TrustedFoldersPath({ homeDir: effHome, env, platform: pathPlatform });
  if (!filePath) {
    return {
      done: true,
      result: {
        status: "absent",
        active: false,
        failClosed: false,
        filePath: "",
        errorMessage: "",
        rawCount: 0,
        workspaces: [],
        entries: new Map(),
        skippedByName: new Map(),
        warnings: [],
      },
    };
  }

  const ls = safeLstat(filePath, effFs);
  if (!ls.ok) {
    const code = ls.err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        done: true,
        result: {
          status: "absent",
          active: false,
          failClosed: false,
          filePath,
          errorMessage: "",
          rawCount: 0,
          workspaces: [],
          entries: new Map(),
          skippedByName: new Map(),
          warnings: [],
        },
      };
    }
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `无法读取 T3 可信文件夹清单 ${filePath} (${code || ls.err?.message || "unknown"})`
      ),
    };
  }

  let st;
  try {
    st = effFs.statSync(filePath);
  } catch (err) {
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `无法访问 T3 可信文件夹清单 ${filePath} (${err?.code || err?.message || "unknown"})`
      ),
    };
  }
  if (st?.isDirectory?.() || (typeof st?.isFile === "function" && !st.isFile())) {
    return {
      done: true,
      result: makeTrustedErrorResult(filePath, `T3 可信文件夹清单路径不是常规文件: ${filePath}`),
    };
  }
  if (typeof st?.size === "number" && st.size > MAX_TRUSTED_FOLDERS_FILE_BYTES) {
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `T3 可信文件夹清单超过大小限制 (${st.size} > ${MAX_TRUSTED_FOLDERS_FILE_BYTES} 字节): ${filePath}`
      ),
    };
  }

  let rawText;
  try {
    rawText = effFs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `读取 T3 可信文件夹清单失败 ${filePath} (${err?.code || err?.message || "unknown"})`
      ),
    };
  }
  if (typeof rawText !== "string" || !rawText.trim()) {
    return {
      done: true,
      result: makeTrustedErrorResult(filePath, `T3 可信文件夹清单内容为空: ${filePath}`),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `T3 可信文件夹清单 JSON 解析失败 (${filePath}): ${err?.message || err}`
      ),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      done: true,
      result: makeTrustedErrorResult(filePath, `T3 可信文件夹清单顶层必须是 JSON 对象: ${filePath}`),
    };
  }
  if (parsed.version !== T3_TRUSTED_FOLDERS_VERSION) {
    return {
      done: true,
      result: makeTrustedErrorResult(
        filePath,
        `T3 可信文件夹清单 version 必须为数字 ${T3_TRUSTED_FOLDERS_VERSION}: ${filePath}`
      ),
    };
  }
  if (!Array.isArray(parsed.folders)) {
    return {
      done: true,
      result: makeTrustedErrorResult(filePath, `T3 可信文件夹清单缺少 folders 数组: ${filePath}`),
    };
  }

  const rawCount = parsed.folders.length;
  if (rawCount === 0) {
    return {
      done: true,
      result: {
        status: "empty_explicit",
        active: true,
        failClosed: false,
        filePath,
        errorMessage: "",
        rawCount: 0,
        workspaces: [],
        entries: new Map(),
        skippedByName: new Map(),
        warnings: [],
      },
    };
  }

  // Pass 1：纯内存校验条目结构、name 合法性与大小写不敏感重名（零目录 syscall）
  const groups = new Map();
  const warnings = [];
  const skippedByName = new Map();

  for (let i = 0; i < parsed.folders.length; i++) {
    const item = parsed.folders[i];
    const pos = i + 1;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      warnings.push({ code: "invalid_entry", index: pos, message: `第 ${pos} 项不是有效的 JSON 对象` });
      continue;
    }
    if (typeof item.name !== "string" || item.name.length === 0) {
      warnings.push({ code: "missing_name", index: pos, message: `第 ${pos} 项缺少必填别名 name` });
      continue;
    }
    try {
      validateWorkspaceName(item.name);
    } catch (err) {
      const msg = `第 ${pos} 项别名不合法 (${JSON.stringify(item.name)}): ${err?.message || err}`;
      warnings.push({ code: "invalid_name", name: item.name, index: pos, message: msg });
      skippedByName.set(item.name, { code: "invalid_name", name: item.name, index: pos, message: msg });
      continue;
    }
    const foldKey = item.name.toLowerCase();
    let list = groups.get(foldKey);
    if (!list) {
      list = [];
      groups.set(foldKey, list);
    }
    list.push({ item, name: item.name, index: pos });
  }

  const uniqueCandidates = [];
  for (const list of groups.values()) {
    if (list.length > 1) {
      const positions = list.map((x) => `#${x.index}(${x.name})`).join(", ");
      for (const dup of list) {
        const msg = `第 ${dup.index} 项「${dup.name}」存在大小写不敏感重名冲突（冲突位置: ${positions}），同名项已全部跳过`;
        warnings.push({ code: "duplicate_name", name: dup.name, index: dup.index, message: msg });
        skippedByName.set(dup.name, { code: "duplicate_name", name: dup.name, index: dup.index, message: msg });
      }
      continue;
    }
    uniqueCandidates.push(list[0]);
  }

  // Pass 1.5：纯内存 D9 path 语法校验，仍不触碰磁盘目录
  const pathCandidates = [];
  for (const cand of uniqueCandidates) {
    const pathRes = parseTrustedFolderPath(cand.item.path, { homeDir: effHome, platform: pathPlatform, pApi });
    if (!pathRes.ok) {
      const msg = `第 ${cand.index} 项「${cand.name}」${pathRes.message}`;
      warnings.push({ code: pathRes.code, name: cand.name, index: cand.index, message: msg });
      skippedByName.set(cand.name, { code: pathRes.code, name: cand.name, index: cand.index, message: msg });
      continue;
    }
    pathCandidates.push({
      name: cand.name,
      configuredPath: pathRes.configuredPath,
      index: cand.index,
    });
  }

  return {
    done: false,
    effFs,
    pApi,
    filePath,
    mtimeMs: Number(st?.mtimeMs ?? 0),
    size: Number(st?.size ?? 0),
    rawCount,
    pathCandidates,
    skippedByName,
    warnings,
  };
}

function throwSkippedWorkspaceError(name, skipped) {
  if (skipped.code === "trailing_symlink_forbidden") {
    throw makeLocalWorkspaceError(
      `工作区「${name}」路径末端为符号链接，已拒绝执行`,
      400,
      "workspace_escape_forbidden",
      skipped.message
    );
  }
  if (skipped.code === "duplicate_name") {
    throw makeLocalWorkspaceError(
      `工作区「${name}」在可信清单中存在重名冲突，已拒绝执行`,
      400,
      "workspace_unavailable",
      skipped.message
    );
  }
  if (
    skipped.code === "path_not_found" ||
    skipped.code === "path_not_directory" ||
    skipped.code === "path_inaccessible" ||
    skipped.code === "path_realpath_failed"
  ) {
    throw makeLocalWorkspaceError(
      `工作区目录不存在或不可访问: ${name}`,
      400,
      "workspace_not_found",
      skipped.message
    );
  }
  if (skipped.code === "workspaces_truncated") {
    throw makeLocalWorkspaceError(
      `工作区「${name}」超出上限被截断，不在可用清单中`,
      400,
      "workspace_not_found",
      skipped.message
    );
  }
  throw makeLocalWorkspaceError(
    `工作区「${name}」路径配置不符合规范，已拒绝执行`,
    400,
    "workspace_unavailable",
    skipped.message
  );
}

export function loadT3TrustedFolders({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  useCache = false,
} = {}) {
  const effFs = fsImpl || fs;
  const pathPlatform = resolveFsPathPlatform(effFs, platform);
  const effHome = String(homeDir || env?.HOME || env?.USERPROFILE || "").trim();
  const cacheFilePath = resolveT3TrustedFoldersPath({ homeDir: effHome, env, platform: pathPlatform });
  const cacheBucket = useCache && cacheFilePath ? getTrustedListCacheBucket(effFs) : null;
  const cacheKey = cacheBucket ? `${pathPlatform}\0${effHome}\0${cacheFilePath}` : "";
  if (cacheBucket && cacheBucket.has(cacheKey)) {
    const cached = cacheBucket.get(cacheKey);
    if (Date.now() - cached.cachedAt < TRUSTED_FOLDERS_LIST_CACHE_TTL_MS) {
      try {
        const st = effFs.statSync(cacheFilePath);
        if (st && Number(st.mtimeMs ?? 0) === cached.mtimeMs && Number(st.size ?? 0) === cached.size) {
          return cached.result;
        }
      } catch {
        cacheBucket.delete(cacheKey);
      }
    }
  }

  const parsed = parseTrustedFoldersManifest({ homeDir: effHome, env, platform: pathPlatform, fsImpl: effFs });
  if (parsed.done) {
    if (cacheBucket) cacheBucket.delete(cacheKey);
    return parsed.result;
  }

  const { pApi, filePath, mtimeMs, size, rawCount, pathCandidates, skippedByName, warnings } = parsed;
  const validList = [];
  for (const cand of pathCandidates) {
    const dirRes = verifyTrustedFolderDir(cand.configuredPath, { fsImpl: effFs, pApi });
    if (!dirRes.ok) {
      const msg = `第 ${cand.index} 项「${cand.name}」${dirRes.message}`;
      warnings.push({ code: dirRes.code, name: cand.name, index: cand.index, message: msg });
      skippedByName.set(cand.name, { code: dirRes.code, name: cand.name, index: cand.index, message: msg });
      continue;
    }
    validList.push({
      name: cand.name,
      configuredPath: cand.configuredPath,
      realPath: dirRes.realPath,
      index: cand.index,
    });
  }

  if (validList.length === 0) {
    const res = {
      status: "all_filtered_empty",
      active: true,
      failClosed: true,
      filePath,
      errorMessage: "",
      rawCount,
      workspaces: [],
      entries: new Map(),
      skippedByName,
      warnings,
    };
    if (cacheBucket) cacheBucket.set(cacheKey, { mtimeMs, size, cachedAt: Date.now(), result: res });
    return res;
  }

  validList.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let kept = validList;
  if (validList.length > MAX_WORKSPACES) {
    kept = validList.slice(0, MAX_WORKSPACES);
    const dropped = validList.slice(MAX_WORKSPACES);
    const preview = dropped.slice(0, 5).map((d) => d.name).join(", ");
    const summaryMsg = `有效工作区共 ${validList.length} 个，已按名称排序保留前 ${MAX_WORKSPACES} 个，截断 ${dropped.length} 个（${preview}${dropped.length > 5 ? " 等" : ""}）`;
    warnings.push({ code: "workspaces_truncated", message: summaryMsg });
    for (const d of dropped) {
      skippedByName.set(d.name, {
        code: "workspaces_truncated",
        name: d.name,
        index: d.index,
        message: `工作区「${d.name}」超出上限 ${MAX_WORKSPACES} 个，已被截断忽略`,
      });
    }
  }

  const entries = new Map(kept.map((e) => [e.name, e]));
  const workspaces = kept.map((e) => e.name);
  const res = {
    status: "ok",
    active: true,
    failClosed: false,
    filePath,
    errorMessage: "",
    rawCount,
    workspaces,
    entries,
    skippedByName,
    warnings,
  };
  if (cacheBucket) cacheBucket.set(cacheKey, { mtimeMs, size, cachedAt: Date.now(), result: res });
  return res;
}

export function listWorkspacesForWorker(worker, opts = {}) {
  const platform = opts.platform || process.platform;
  // 目录读写走真实文件系统，路径格式必须跟随本机；platform 只影响默认文稿目录解析。
  const pApi = path;
  const fsImpl = opts.fsImpl || fs;

  if (isT3Worker(worker)) {
    const trusted = opts.trustedFoldersResult || loadT3TrustedFolders({
      homeDir: opts.homeDir,
      env: opts.env,
      platform,
      fsImpl,
      useCache: true,
    });
    if (trusted.active) {
      return [...trusted.workspaces];
    }
  }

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
  const pApi = path;
  const fsImpl = opts.fsImpl || fs;

  if (isT3Worker(worker)) {
    // 执行期强制实时无缓存重读清单，并仅对目标工作区运行末端软链与 realpath 校验（D5），杜绝全表扫盘与调包。
    const parsed = parseTrustedFoldersManifest({
      homeDir: opts.homeDir,
      env: opts.env,
      platform,
      fsImpl,
    });
    if (parsed.done) {
      const trusted = parsed.result;
      if (trusted.active) {
        if (trusted.status === "error") {
          throw makeLocalWorkspaceError(
            `T3 可信文件夹清单不可用或无有效项（fail-closed），无法使用工作区「${name}」，请机主在所属设备运行 ah doctor 检查`,
            400,
            "workspace_unavailable",
            trusted.errorMessage || `status=${trusted.status}, file=${trusted.filePath}`
          );
        }
        if (trusted.status === "empty_explicit") {
          throw makeLocalWorkspaceError(
            `T3 可信文件夹清单已显式配置为空，工作区暴露已关闭，无法使用工作区「${name}」`,
            400,
            "workspace_unavailable",
            `file=${trusted.filePath}`
          );
        }
      }
    } else {
      const { effFs, pApi: t3PApi, filePath, pathCandidates, skippedByName } = parsed;
      const skipped = skippedByName.get(name);
      if (skipped) {
        throwSkippedWorkspaceError(name, skipped);
      }
      const targetCand = pathCandidates.find((c) => c.name === name);
      if (!targetCand) {
        if (pathCandidates.length === 0) {
          throw makeLocalWorkspaceError(
            `T3 可信文件夹清单不可用或无有效项（fail-closed），无法使用工作区「${name}」，请机主在所属设备运行 ah doctor 检查`,
            400,
            "workspace_unavailable",
            `status=all_filtered_empty, file=${filePath}`
          );
        }
        throw makeLocalWorkspaceError(
          `工作区「${name}」不在 T3 可信文件夹清单中`,
          400,
          "workspace_not_found",
          `file=${filePath}`
        );
      }
      // 仅当总候选数超过 MAX_WORKSPACES 且目标项排在 200 之后时，才按顺序验证前置条目判定是否被截断
      if (pathCandidates.length > MAX_WORKSPACES) {
        const sorted = [...pathCandidates].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const targetIdx = sorted.findIndex((c) => c.name === name);
        if (targetIdx >= MAX_WORKSPACES) {
          let validBefore = 0;
          for (let i = 0; i < targetIdx; i++) {
            const chk = verifyTrustedFolderDir(sorted[i].configuredPath, { fsImpl: effFs, pApi: t3PApi });
            if (chk.ok) {
              validBefore += 1;
              if (validBefore >= MAX_WORKSPACES) {
                throw makeLocalWorkspaceError(
                  `工作区「${name}」超出上限被截断，不在可用清单中`,
                  400,
                  "workspace_not_found",
                  `工作区「${name}」超出上限 ${MAX_WORKSPACES} 个，已被截断忽略`
                );
              }
            }
          }
        }
      }
      const dirRes = verifyTrustedFolderDir(targetCand.configuredPath, { fsImpl: effFs, pApi: t3PApi });
      if (!dirRes.ok) {
        const msg = `第 ${targetCand.index} 项「${targetCand.name}」${dirRes.message}`;
        throwSkippedWorkspaceError(name, { code: dirRes.code, name: targetCand.name, index: targetCand.index, message: msg });
      }
      return dirRes.realPath;
    }
  }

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

// ---- 任务级工作区读写并发锁 & 可选 Git Worktree 隔离 ----

function makeLockAbortError(reason = "工作区锁等待已中止") {
  const err = new Error(reason);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function canonicalWorkspaceLockKey(dirPath, fsImpl = fs, pApi = path) {
  const raw = String(dirPath || "").trim();
  if (!raw) return "";
  try {
    return typeof fsImpl.realpathSync === "function" ? fsImpl.realpathSync(raw) : pApi.resolve(raw);
  } catch {
    return pApi.resolve(raw);
  }
}

// 基于规范化 realPath 的进程内读写锁（FIFO 公平排队，防写锁饥饿）：
// - 同一目录多个 readonly 任务可真并发；
// - 任意 write 任务与读/写任务互斥串行，防止并发写破坏 .git/index.lock 或互相覆盖文件。
export class WorkspaceLockManager {
  constructor({ fsImpl = fs } = {}) {
    this.fsImpl = fsImpl;
    this._locks = new Map(); // canonicalPath -> { activeReaders, activeWriter, queue }
  }

  _getState(key) {
    let st = this._locks.get(key);
    if (!st) {
      st = { activeReaders: 0, activeWriter: false, queue: [] };
      this._locks.set(key, st);
    }
    return st;
  }

  _cleanupIfIdle(key, st) {
    if (!st.activeWriter && st.activeReaders === 0 && st.queue.length === 0) {
      this._locks.delete(key);
    }
  }

  _makeRelease(key, st, mode) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "read") {
        st.activeReaders = Math.max(0, st.activeReaders - 1);
      } else {
        st.activeWriter = false;
      }
      this._drain(key, st);
      this._cleanupIfIdle(key, st);
    };
  }

  _drain(key, st) {
    while (st.queue.length > 0) {
      const head = st.queue[0];
      if (head.settled) {
        st.queue.shift();
        continue;
      }
      if (head.mode === "read") {
        if (st.activeWriter) break;
        st.queue.shift();
        head.settled = true;
        head.cleanup?.();
        st.activeReaders += 1;
        head.resolve(this._makeRelease(key, st, "read"));
        continue;
      }
      // write 模式：必须等所有在途读/写全部释放，且排在队列首部挡住后续读请求防饥饿
      if (st.activeWriter || st.activeReaders > 0) break;
      st.queue.shift();
      head.settled = true;
      head.cleanup?.();
      st.activeWriter = true;
      head.resolve(this._makeRelease(key, st, "write"));
      break;
    }
  }

  acquire(dirPath, { mode = "write", signal = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(makeLockAbortError());
    }
    const normMode = mode === "read" ? "read" : "write";
    const key = canonicalWorkspaceLockKey(dirPath, this.fsImpl);
    if (!key) {
      return Promise.resolve(() => {});
    }

    const st = this._getState(key);
    const hasWaiting = st.queue.length > 0;
    if (!hasWaiting) {
      if (normMode === "read" && !st.activeWriter) {
        st.activeReaders += 1;
        return Promise.resolve(this._makeRelease(key, st, "read"));
      }
      if (normMode === "write" && !st.activeWriter && st.activeReaders === 0) {
        st.activeWriter = true;
        return Promise.resolve(this._makeRelease(key, st, "write"));
      }
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        mode: normMode,
        settled: false,
        resolve,
        reject,
        cleanup: null,
      };
      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = st.queue.indexOf(waiter);
          if (idx >= 0) st.queue.splice(idx, 1);
          waiter.cleanup = null;
          // 排队的写锁取消后必须立刻唤醒其后阻塞的读锁
          this._drain(key, st);
          this._cleanupIfIdle(key, st);
          reject(makeLockAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      st.queue.push(waiter);
    });
  }

  getLockStats(dirPath) {
    const key = canonicalWorkspaceLockKey(dirPath, this.fsImpl);
    const st = this._locks.get(key);
    if (!st) return { activeReaders: 0, activeWriter: false, queued: 0 };
    return { activeReaders: st.activeReaders, activeWriter: st.activeWriter, queued: st.queue.length };
  }
}

function execGitAsync(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || stdout || err.message || "git command failed").trim();
          const wrapped = new Error(`git ${args[0]} 失败: ${msg}`);
          wrapped.cause = err;
          reject(wrapped);
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}

function sanitizeWorktreeTaskSlug(rawTaskId) {
  const cleaned = String(rawTaskId || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `wt-${crypto.randomBytes(4).toString("hex")}`;
  }
  return cleaned;
}

const _gitWorktreeOpLocks = new Map();

// git worktree add/remove/prune 会并发扫描并改写共享的 .git/worktrees/* 元数据，
// 按仓库根路径串行化 worktree 元数据操作，避免并发创建时出现 failed to read .git/worktrees/*/commondir 竞态。
function withGitWorktreeOpLock(repoRoot, fn) {
  const key = canonicalWorkspaceLockKey(repoRoot);
  const prev = _gitWorktreeOpLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  _gitWorktreeOpLocks.set(key, chained);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (_gitWorktreeOpLocks.get(key) === chained) {
        _gitWorktreeOpLocks.delete(key);
      }
    }
  });
}

// 为同仓库并发写任务创建隔离的临时 detached git worktree，避免互相破坏工作树或 .git/index.lock。
export async function acquireGitWorktree(repoDir, { taskId = "", baseRef = "HEAD", worktreeRoot = "" } = {}) {
  const targetDir = String(repoDir || "").trim();
  if (!targetDir) {
    throw makeHttpError("缺少 git 仓库目录", 400, "invalid_workspace");
  }
  const ref = validateGitBaseRef(baseRef || "HEAD") || "HEAD";
  let topRes;
  try {
    topRes = await execGitAsync(["rev-parse", "--show-toplevel"], targetDir);
  } catch {
    throw makeHttpError(`目录不是有效的 git 仓库: ${targetDir}`, 400, "not_git_repo");
  }
  const repoRoot = topRes.stdout.trim();
  if (!repoRoot) {
    throw makeHttpError(`目录不是有效的 git 仓库: ${targetDir}`, 400, "not_git_repo");
  }

  const slug = sanitizeWorktreeTaskSlug(taskId);
  let wtPath;
  if (worktreeRoot && String(worktreeRoot).trim()) {
    const absRoot = path.resolve(String(worktreeRoot).trim());
    await fs.promises.mkdir(absRoot, { recursive: true });
    wtPath = path.join(absRoot, slug);
  } else {
    const tmpBase = path.join(os.tmpdir(), "ah-worktrees");
    await fs.promises.mkdir(tmpBase, { recursive: true });
    const repoSlug = sanitizeWorktreeTaskSlug(path.basename(repoRoot));
    wtPath = path.join(tmpBase, `${repoSlug}-${slug}-${crypto.randomBytes(3).toString("hex")}`);
  }

  return withGitWorktreeOpLock(repoRoot, async () => {
    await execGitAsync(["worktree", "add", "--detach", wtPath, ref], repoRoot);
    const realWt = fs.realpathSync(wtPath);
    let baseCommit = "";
    try {
      baseCommit = (await execGitAsync(["rev-parse", "HEAD"], realWt)).stdout.trim();
      const wtGitDir = (await execGitAsync(["rev-parse", "--git-dir"], realWt)).stdout.trim();
      if (baseCommit && wtGitDir) {
        const absGitDir = path.isAbsolute(wtGitDir) ? wtGitDir : path.resolve(realWt, wtGitDir);
        fs.writeFileSync(path.join(absGitDir, "ah_base_commit"), `${baseCommit}\n`, "utf8");
      }
    } catch {}
    return { repoRoot, worktreePath: realWt, baseRef: ref, baseCommit };
  });
}

// 安全释放临时 worktree：仅当工作区干净且无未合并新提交（或显式传入 force=true）时移除，否则保留目录并汇报变更摘要防丢工。
export async function releaseGitWorktree(repoDir, worktreePath, { force = false, baseCommit = "" } = {}) {
  const wt = String(worktreePath || "").trim();
  if (!wt || !fs.existsSync(wt)) {
    return { removed: false, dirty: false, worktreePath: wt, reason: "missing" };
  }

  let changedFiles = [];
  let dirty = false;
  let newCommitCount = 0;
  let cleanBaseCommit = String(baseCommit || "").trim();
  if (!cleanBaseCommit) {
    try {
      const wtGitDir = (await execGitAsync(["rev-parse", "--git-dir"], wt)).stdout.trim();
      if (wtGitDir) {
        const absGitDir = path.isAbsolute(wtGitDir) ? wtGitDir : path.resolve(wt, wtGitDir);
        const markerPath = path.join(absGitDir, "ah_base_commit");
        if (fs.existsSync(markerPath)) {
          cleanBaseCommit = fs.readFileSync(markerPath, "utf8").trim();
        }
      }
    } catch {}
  }
  const hasValidBaseCommit = /^[0-9a-f]{7,40}$/i.test(cleanBaseCommit);
  try {
    const statusRes = await execGitAsync(["status", "--porcelain"], wt);
    changedFiles = statusRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    dirty = changedFiles.length > 0;
    if (!force && !hasValidBaseCommit) {
      // 缺少有效基准提交时无法判断是否产生新 commit，默认保留防丢工
      return {
        removed: false,
        dirty: true,
        reason: "missing_base_commit",
        worktreePath: wt,
        changedFiles,
        summary: "缺少基准提交 baseCommit，已保留 worktree 防丢工",
      };
    }
    if (!force && hasValidBaseCommit) {
      const cntRes = await execGitAsync(["rev-list", "--count", `${cleanBaseCommit}..HEAD`], wt);
      newCommitCount = Math.max(0, Number(cntRes.stdout.trim()) || 0);
    }
  } catch (err) {
    if (!force) {
      return {
        removed: false,
        dirty: true,
        worktreePath: wt,
        changedFiles: [],
        summary: err?.message || "无法检查 worktree 状态",
      };
    }
  }

  if ((dirty || newCommitCount > 0) && !force) {
    let diffSummary = "";
    try {
      const diffRes = dirty
        ? await execGitAsync(["diff", "--stat"], wt)
        : await execGitAsync(["log", "--oneline", `${cleanBaseCommit}..HEAD`], wt);
      diffSummary = diffRes.stdout.trim();
    } catch {}
    return {
      removed: false,
      dirty: true,
      hasCommits: newCommitCount > 0,
      worktreePath: wt,
      changedFiles,
      summary: diffSummary || changedFiles.slice(0, 15).join("\n"),
    };
  }

  let repoRoot = String(repoDir || "").trim() || wt;
  try {
    const topRes = await execGitAsync(["rev-parse", "--show-toplevel"], repoRoot);
    if (topRes.stdout.trim()) repoRoot = topRes.stdout.trim();
  } catch {}

  await withGitWorktreeOpLock(repoRoot, async () => {
    await execGitAsync(["worktree", "remove", "--force", wt], repoRoot);
    try {
      await execGitAsync(["worktree", "prune"], repoRoot);
    } catch {}
  });
  return { removed: true, dirty, worktreePath: wt, changedFiles };
}
