// 跨任务 CLI 会话持久化（按 context_id + worker_key 存储）。
// 同一个 Thread（context_id）下连续多轮派给同一本地 CLI 时，自动续接上次的 CLI Session ID。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug, writeJsonAtomic, readJsonIfExists } from "./config.mjs";

export class SessionStore {
  constructor(configDir) {
    this.sessionsDir = path.join(configDir, "sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
  }

  _legacyPath(contextId, workerKey) {
    const c = sanitizeSlug(contextId, "default");
    const w = sanitizeSlug(workerKey, "worker");
    return path.join(this.sessionsDir, `${c}__${w}.json`);
  }

  _path(contextId, workerKey) {
    const c = sanitizeSlug(contextId, "default");
    const w = sanitizeSlug(workerKey, "worker");
    // 附加原文 sha256 短哈希防止不同符号经 sanitizeSlug 折叠为同一文件名造成串台
    const h = crypto
      .createHash("sha256")
      .update(`${String(contextId)}\0${String(workerKey)}`)
      .digest("hex")
      .slice(0, 8);
    return path.join(this.sessionsDir, `${c}__${w}__${h}.json`);
  }

  get(contextId, workerKey) {
    if (!contextId || !workerKey) return null;
    const direct = readJsonIfExists(this._path(contextId, workerKey), null);
    if (direct && direct.context_id === String(contextId) && direct.worker_key === String(workerKey)) {
      return direct;
    }
    const legacy = readJsonIfExists(this._legacyPath(contextId, workerKey), null);
    if (legacy && legacy.context_id === String(contextId) && legacy.worker_key === String(workerKey)) {
      return legacy;
    }
    return null;
  }

  save(
    contextId,
    workerKey,
    { sessionId, taskId, model, workspace, workspaceDir, lastSeenSeq, seenTaskIds } = {}
  ) {
    if (!contextId || !workerKey || !sessionId) return null;
    const prev = this.get(contextId, workerKey);
    const nextSid = String(sessionId);
    const sameSid = prev?.session_id === nextSid;
    // 仅当调用方未传 model/workspace/workspaceDir 且沿用同一 session_id 时才继承旧值；切换新会话或显式传空时按新请求更新
    const nextModel =
      model !== undefined
        ? String(model || "")
        : (sameSid ? String(prev?.model || "") : "");
    const nextWorkspace =
      workspace !== undefined
        ? String(workspace || "")
        : (sameSid ? String(prev?.workspace || "") : "");
    const nextWorkspaceDir =
      workspaceDir !== undefined
        ? String(workspaceDir || "")
        : (sameSid ? String(prev?.workspace_dir || "") : "");
    const rawSeq = Number(lastSeenSeq);
    const prevSeq = sameSid ? Number(prev?.last_seen_seq || 0) : 0;
    const nextSeq =
      Number.isFinite(rawSeq) && rawSeq > 0
        ? Math.max(Math.trunc(rawSeq), Number.isFinite(prevSeq) ? prevSeq : 0)
        : (Number.isFinite(prevSeq) ? prevSeq : 0);
    const mergedSeenIds = [];
    const seenSet = new Set();
    for (const id of [
      ...(sameSid && Array.isArray(prev?.seen_task_ids) ? prev.seen_task_ids : []),
      ...(Array.isArray(seenTaskIds) ? seenTaskIds : []),
      ...(taskId ? [taskId] : []),
    ]) {
      const s = String(id || "").trim();
      if (!s || seenSet.has(s)) continue;
      seenSet.add(s);
      mergedSeenIds.push(s);
    }
    const record = {
      context_id: String(contextId),
      worker_key: String(workerKey),
      session_id: nextSid,
      model: nextModel,
      workspace: nextWorkspace,
      workspace_dir: nextWorkspaceDir,
      last_task_id: String(taskId || ""),
      last_seen_seq: nextSeq,
      seen_task_ids: mergedSeenIds.slice(-100),
      task_count: (prev?.task_count || 0) + 1,
      updated_at: Date.now(),
    };
    writeJsonAtomic(this._path(contextId, workerKey), record, 0o600);
    return record;
  }

  delete(contextId, workerKey) {
    if (!contextId || !workerKey) return false;
    let deleted = false;
    const p = this._path(contextId, workerKey);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
      deleted = true;
    }
    const lp = this._legacyPath(contextId, workerKey);
    if (fs.existsSync(lp)) {
      const legacy = readJsonIfExists(lp, null);
      if (!legacy || (legacy.context_id === String(contextId) && legacy.worker_key === String(workerKey))) {
        fs.rmSync(lp, { force: true });
        deleted = true;
      }
    }
    return deleted;
  }
}
