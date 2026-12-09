// 跨任务 CLI 会话持久化（按 context_id + worker_key 存储）。
// 同一个 Thread（context_id）下连续多轮派给同一本地 CLI 时，自动续接上次的 CLI Session ID。

import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug, writeJsonAtomic, readJsonIfExists } from "./config.mjs";

export class SessionStore {
  constructor(configDir) {
    this.sessionsDir = path.join(configDir, "sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
  }

  _path(contextId, workerKey) {
    const c = sanitizeSlug(contextId, "default");
    const w = sanitizeSlug(workerKey, "worker");
    return path.join(this.sessionsDir, `${c}__${w}.json`);
  }

  get(contextId, workerKey) {
    if (!contextId || !workerKey) return null;
    return readJsonIfExists(this._path(contextId, workerKey), null);
  }

  save(contextId, workerKey, { sessionId, taskId, model, workspace, workspaceDir } = {}) {
    if (!contextId || !workerKey || !sessionId) return null;
    const prev = this.get(contextId, workerKey);
    const nextSid = String(sessionId);
    // 仅当调用方未传 model/workspace/workspaceDir 且沿用同一 session_id 时才继承旧值；切换新会话或显式传空时按新请求更新
    const nextModel =
      model !== undefined
        ? String(model || "")
        : (prev?.session_id === nextSid ? String(prev?.model || "") : "");
    const nextWorkspace =
      workspace !== undefined
        ? String(workspace || "")
        : (prev?.session_id === nextSid ? String(prev?.workspace || "") : "");
    const nextWorkspaceDir =
      workspaceDir !== undefined
        ? String(workspaceDir || "")
        : (prev?.session_id === nextSid ? String(prev?.workspace_dir || "") : "");
    const record = {
      context_id: String(contextId),
      worker_key: String(workerKey),
      session_id: nextSid,
      model: nextModel,
      workspace: nextWorkspace,
      workspace_dir: nextWorkspaceDir,
      last_task_id: String(taskId || ""),
      task_count: (prev?.task_count || 0) + 1,
      updated_at: Date.now(),
    };
    writeJsonAtomic(this._path(contextId, workerKey), record, 0o600);
    return record;
  }

  delete(contextId, workerKey) {
    if (!contextId || !workerKey) return false;
    const p = this._path(contextId, workerKey);
    if (!fs.existsSync(p)) return false;
    fs.rmSync(p, { force: true });
    return true;
  }
}
