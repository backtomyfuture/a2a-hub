// T3 可信工作区的「控制台勾选 → 设备本机落盘」：候选目录、状态快照与原子写入。
// 安全边界：完整路径永远只存在于设备本机；Hub 与控制台只交换目录 name（候选来自本机 workspace_root 下的一级真实子目录）。
// 文件仍是唯一真相源：写入前按 D1–D9 同一套规则校验，保留文件中未知字段与本机已有条目，逐条报错且全有或全无。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_WORKSPACES,
  T3_TRUSTED_FOLDERS_VERSION,
  isSafeWorkspaceName,
  isT3Worker,
  loadT3TrustedFolders,
  resolveWorkerWorkspaceRoot,
  validateWorkspaceName,
  verifyTrustedFolderDir,
} from "./workspace.mjs";

const MAX_NAME_LEN = 128;
const MAX_REPORTED_SKIPPED = 50;

export const WORKSPACE_EDIT_ERROR_MESSAGES = {
  invalid_request: "请求格式不正确",
  invalid_name: "目录名称不合法",
  duplicate_name: "名称重复（不区分大小写）",
  name_conflict: "本机清单里已有同名（不区分大小写）的条目，请先在该电脑上处理",
  no_workspace_root: "该电脑未开启或找不到工作区根目录，无法从控制台新增目录",
  path_not_found: "目录不存在",
  path_not_directory: "不是目录",
  path_inaccessible: "目录不可访问",
  path_realpath_failed: "无法解析目录真实路径",
  trailing_symlink_forbidden: "目录是符号链接，已拒绝",
  too_many: `可信工作区最多 ${MAX_WORKSPACES} 个`,
  trusted_file_unusable: "本机可信清单文件不可用（损坏或不可读），请先在该电脑运行 ah doctor 修复",
  trusted_file_symlink: "本机可信清单文件是符号链接，已拒绝改写",
  write_failed: "写入本机可信清单失败",
  not_t3_worker: "只有 T3 Worker 支持可信工作区",
  remote_edit_disabled: "该电脑未开启远程修改可信工作区",
  worker_not_found: "该电脑上找不到这个 Worker",
};

function message(code) {
  return WORKSPACE_EDIT_ERROR_MESSAGES[code] || code;
}

// 远程修改开关：环境变量 AH_REMOTE_WORKSPACE_EDIT 显式开/关，否则取 defaultValue（本机 Hub 设备传 true，远端设备默认 false）。
export function resolveRemoteWorkspaceEdit(env = process.env, defaultValue = false) {
  const v = String(env?.AH_REMOTE_WORKSPACE_EDIT ?? "").trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(v)) return true;
  if (["0", "false", "off", "no"].includes(v)) return false;
  return Boolean(defaultValue);
}

// 候选 = workspace_root 下一级真实目录（不含符号链接，与可信清单 D5 一致），只返回 name。
export function listT3WorkspaceCandidates(worker, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, fsImpl });
  if (!rootDir) return [];
  let entries;
  try {
    entries = fsImpl.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const ent of entries) {
    const name = String(ent?.name || "");
    if (name && ent.isDirectory?.() && isSafeWorkspaceName(name)) names.push(name);
  }
  names.sort();
  return names.slice(0, MAX_WORKSPACES);
}

const MODE_BY_STATUS = {
  absent: "scan",
  ok: "list",
  empty_explicit: "empty",
  all_filtered_empty: "fail_closed",
  error: "fail_closed",
};

// 上报给控制台的状态快照：只含 name 与原因码，不含路径与可能带路径的原因文案。
export function buildT3WorkspaceState(worker, { trustedFoldersResult = null, ...opts } = {}) {
  const trusted = trustedFoldersResult || loadT3TrustedFolders(opts);
  const skipped = (trusted.warnings || [])
    .filter((w) => w && w.code !== "workspaces_truncated")
    .slice(0, MAX_REPORTED_SKIPPED)
    .map((w) => ({
      name: typeof w.name === "string" ? w.name.slice(0, MAX_NAME_LEN) : "",
      code: String(w.code || ""),
      ...(Number.isInteger(w.index) ? { index: w.index } : {}),
    }));
  return {
    mode: MODE_BY_STATUS[trusted.status] || "fail_closed",
    candidates: listT3WorkspaceCandidates(worker, opts),
    skipped,
    ...(trusted.status === "error" ? { file_error: true } : {}),
  };
}

function cleanNames(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((n) => typeof n === "string" && n && n.length <= MAX_NAME_LEN)
    .slice(0, MAX_WORKSPACES);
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
      added: cleanNames(a.added),
      removed: cleanNames(a.removed),
      errors: (Array.isArray(a.errors) ? a.errors : []).slice(0, MAX_WORKSPACES).map((e) => ({
        name: typeof e?.name === "string" ? e.name.slice(0, MAX_NAME_LEN) : "",
        code: String(e?.code || "").slice(0, 40),
      })),
    };
  }
  return out;
}

function fail(code, errors = [], extra = {}) {
  return { ok: false, code, message: message(code), added: [], removed: [], errors, ...extra };
}

function rejection(errors) {
  return fail(
    "invalid_request",
    errors.map((e) => ({ name: e.name, code: e.code, message: message(e.code) })),
    { message: "部分目录无法加入，未做任何修改" }
  );
}

// 把可信清单改写为「勾选的 name 集合」。只增删有效条目：无效/被跳过的条目原样保留，未知字段原样保留。
export function applyT3TrustedWorkspaces(worker, desiredRaw, opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const fsImpl = opts.fsImpl || fs;
  const loadOpts = { homeDir, env: opts.env, platform: opts.platform, fsImpl };

  if (!isT3Worker(worker)) return fail("not_t3_worker");
  if (!Array.isArray(desiredRaw) || desiredRaw.length > MAX_WORKSPACES) return fail("invalid_request");

  const errors = [];
  const desired = [];
  const seenFold = new Set();
  for (const raw of desiredRaw) {
    let name = "";
    try {
      name = validateWorkspaceName(raw);
    } catch {
      /* 落入下方 invalid_name */
    }
    if (!name) {
      errors.push({ name: typeof raw === "string" ? raw.slice(0, MAX_NAME_LEN) : "", code: "invalid_name" });
      continue;
    }
    const fold = name.toLowerCase();
    if (seenFold.has(fold)) {
      errors.push({ name, code: "duplicate_name" });
      continue;
    }
    seenFold.add(fold);
    desired.push(name);
  }

  const loaded = loadT3TrustedFolders(loadOpts);
  const filePath = loaded.filePath;
  if (!filePath || loaded.status === "error") return fail("trusted_file_unusable");

  let raw = { version: T3_TRUSTED_FOLDERS_VERSION, folders: [] };
  let existingMode = null;
  if (loaded.status !== "absent") {
    try {
      if (fsImpl.lstatSync(filePath).isSymbolicLink()) return fail("trusted_file_symlink");
      existingMode = fsImpl.statSync(filePath).mode & 0o777;
      raw = JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
    } catch {
      return fail("trusted_file_unusable");
    }
  }

  const folders = raw.folders;
  const desiredSet = new Set(desired);
  const validNames = new Set();
  const removeIdx = new Set();
  const removed = [];
  folders.forEach((item, i) => {
    if (loaded.entries.get(item?.name)?.index !== i + 1) return;
    validNames.add(item.name);
    if (!desiredSet.has(item.name)) {
      removeIdx.add(i);
      removed.push(item.name);
    }
  });
  const fileFolds = new Set(folders.map((f) => (typeof f?.name === "string" ? f.name.toLowerCase() : "")).filter(Boolean));

  const rootDir = resolveWorkerWorkspaceRoot(worker, { ...opts, fsImpl });
  // 新增项只能来自候选（一级真实目录，名称大小写与磁盘一致），避免大小写不敏感文件系统上同目录以别名重复登记。
  const candidates = new Set(listT3WorkspaceCandidates(worker, { ...opts, fsImpl }));
  const adds = [];
  for (const name of desired) {
    if (validNames.has(name)) continue;
    if (fileFolds.has(name.toLowerCase())) {
      errors.push({ name, code: "name_conflict" });
      continue;
    }
    if (!rootDir) {
      errors.push({ name, code: "no_workspace_root" });
      continue;
    }
    const configuredPath = path.resolve(path.join(rootDir, name));
    const dirRes = verifyTrustedFolderDir(configuredPath, { fsImpl, pApi: path });
    if (!dirRes.ok) {
      errors.push({ name, code: dirRes.code });
      continue;
    }
    if (!candidates.has(name)) {
      errors.push({ name, code: "path_not_found" });
      continue;
    }
    adds.push({ name, path: configuredPath });
  }
  if (validNames.size - removed.length + adds.length > MAX_WORKSPACES) {
    errors.push({ name: "", code: "too_many" });
  }
  if (errors.length) return rejection(errors);

  const added = adds.map((a) => a.name).sort();
  removed.sort();
  if (loaded.status !== "absent" && !added.length && !removed.length) {
    return { ok: true, changed: false, added, removed, errors: [] };
  }

  adds.sort((a, b) => (a.name < b.name ? -1 : 1));
  const next = { ...raw, folders: [...folders.filter((_, i) => !removeIdx.has(i)), ...adds] };
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: existingMode ?? 0o600, flag: "wx" });
    fsImpl.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fsImpl.unlinkSync(tmp);
    } catch {
      /* 临时文件可能尚未创建 */
    }
    return fail("write_failed", [], { detail: String(err?.code || err?.message || err) });
  }
  return { ok: true, changed: true, added, removed, errors: [] };
}
