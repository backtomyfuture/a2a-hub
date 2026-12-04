// 本地运行产物周期性清理与守护进程日志轮转。
// 防止长期运行后 runs/<task_id>/、sessions/*.json 与 daemon.log 无限膨胀占满磁盘。

import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug } from "./config.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeActiveIds(activeTaskIds) {
  const out = new Set();
  if (!activeTaskIds) return out;
  for (const id of activeTaskIds) {
    const raw = String(id || "").trim();
    if (!raw) continue;
    out.add(raw);
    const slug = sanitizeSlug(raw, "");
    if (slug) out.add(slug);
  }
  return out;
}

function isSessionProtected(fileName, filePath, activeContextSet) {
  if (!activeContextSet || activeContextSet.size === 0) return false;
  const stem = fileName.replace(/\.json$/i, "");
  const sepIdx = stem.lastIndexOf("__");
  if (sepIdx > 0 && activeContextSet.has(stem.slice(0, sepIdx))) {
    return true;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const ctxId = String(parsed?.context_id || "").trim();
    if (ctxId && (activeContextSet.has(ctxId) || activeContextSet.has(sanitizeSlug(ctxId, "")))) {
      return true;
    }
  } catch {}
  return false;
}

export function pruneLocalArtifacts(
  configDir,
  {
    runsMaxAgeDays = 7,
    sessionsMaxAgeDays = 30,
    activeTaskIds = new Set(),
    activeContextIds = new Set(),
    logMaxBytes = 10 * 1024 * 1024,
    nowMs = Date.now(),
  } = {}
) {
  const result = {
    removedRuns: 0,
    removedSessions: 0,
    rotatedLog: false,
  };
  if (!configDir) return result;

  const activeSet = normalizeActiveIds(activeTaskIds);
  const activeContextSet = normalizeActiveIds(activeContextIds);
  const runsCutoffMs = Math.max(0, Number(runsMaxAgeDays) || 0) * DAY_MS;
  const sessionsCutoffMs = Math.max(0, Number(sessionsMaxAgeDays) || 0) * DAY_MS;

  // 1) 清理超过保留期的 runs/<task_id>/（跳过仍在执行中或等待追问/审批的活跃任务目录）
  const runsDir = path.join(configDir, "runs");
  if (runsCutoffMs > 0 && fs.existsSync(runsDir)) {
    try {
      for (const ent of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (activeSet.has(ent.name)) continue;
        const entryPath = path.join(runsDir, ent.name);
        try {
          const st = fs.statSync(entryPath);
          if (nowMs - st.mtimeMs > runsCutoffMs) {
            fs.rmSync(entryPath, { recursive: true, force: true });
            result.removedRuns += 1;
          }
        } catch {}
      }
    } catch {}
  }

  // 2) 清理过期的 sessions/*.json 会话缓存（跳过仍归属活跃线程的会话文件）
  const sessionsDir = path.join(configDir, "sessions");
  if (sessionsCutoffMs > 0 && fs.existsSync(sessionsDir)) {
    try {
      for (const ent of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
        const entryPath = path.join(sessionsDir, ent.name);
        try {
          const st = fs.statSync(entryPath);
          if (nowMs - st.mtimeMs > sessionsCutoffMs) {
            if (isSessionProtected(ent.name, entryPath, activeContextSet)) continue;
            fs.unlinkSync(entryPath);
            result.removedSessions += 1;
          }
        } catch {}
      }
    } catch {}
  }

  // 3) 轮转超限的 daemon.log -> daemon.log.1（采用复制+原地截断以保留守护进程已打开的追加句柄）
  const maxBytes = Number(logMaxBytes);
  const logPath = path.join(configDir, "daemon.log");
  if (Number.isFinite(maxBytes) && maxBytes > 0 && fs.existsSync(logPath)) {
    try {
      const st = fs.statSync(logPath);
      if (st.isFile() && st.size > maxBytes) {
        const backupPath = `${logPath}.1`;
        fs.copyFileSync(logPath, backupPath);
        fs.truncateSync(logPath, 0);
        result.rotatedLog = true;
      }
    } catch {}
  }

  return result;
}
