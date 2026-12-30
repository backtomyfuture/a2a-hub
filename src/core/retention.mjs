// 本地运行产物周期性清理与守护进程日志轮转。
// 防止长期运行后 runs/<task_id>/、sessions/*.json 与 daemon.log 无限膨胀占满磁盘。

import fs from "node:fs";
import path from "node:path";
import { safeTaskSlug } from "./active-task.mjs";
import { sanitizeSlug } from "./config.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizeActiveIds(activeTaskIds) {
  const out = new Set();
  if (!activeTaskIds) return out;
  for (const id of activeTaskIds) {
    const raw = String(id || "").trim();
    if (!raw) continue;
    out.add(raw);
    const slug = sanitizeSlug(raw, "");
    if (slug) out.add(slug);
    const taskSlug = safeTaskSlug(raw);
    if (taskSlug) out.add(taskSlug);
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
    activeTasksMaxAgeDays = 1,
    activeTasksReceiptGraceMs = 5 * 60 * 1000,
    activeTaskIds = new Set(),
    activeContextIds = new Set(),
    logMaxBytes = 10 * 1024 * 1024,
    nowMs = Date.now(),
  } = {}
) {
  const result = {
    removedRuns: 0,
    removedSessions: 0,
    removedActiveTasks: 0,
    rotatedLog: false,
  };
  if (!configDir) return result;

  const activeSet = normalizeActiveIds(activeTaskIds);
  const activeContextSet = normalizeActiveIds(activeContextIds);
  const runsCutoffMs = Math.max(0, Number(runsMaxAgeDays) || 0) * DAY_MS;
  const sessionsCutoffMs = Math.max(0, Number(sessionsMaxAgeDays) || 0) * DAY_MS;
  const activeTasksCutoffMs = Math.max(0, Number(activeTasksMaxAgeDays) || 0) * DAY_MS;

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

  // 3) 清理过期的 active-tasks/*.json 与 *.receipt：
  //    - 已落 .receipt 且超过宽限期（默认 5m，保护 ah update 重启窗口）的条目直接回收，不被 OS PID 复用永久阻挡；
  //    - 未落 .receipt 的条目仍按 24h TTL 与存活 PID 保护；
  //    - 仍在 activeTaskIds 中的活跃任务始终受保护。
  const activeTasksDir = path.join(configDir, "active-tasks");
  const receiptGraceMs = Math.max(0, Number(activeTasksReceiptGraceMs));
  if (activeTasksCutoffMs > 0 && fs.existsSync(activeTasksDir)) {
    try {
      const entries = fs.readdirSync(activeTasksDir, { withFileTypes: true });
      const protectedStems = new Set();
      const reclaimableReceiptStems = new Set();
      const receiptMtimeByStem = new Map();
      const jsonInfoByStem = new Map();
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        if (!ent.name.endsWith(".json") && !ent.name.endsWith(".receipt")) continue;
        const stem = ent.name.replace(/\.(?:json|receipt)$/i, "");
        if (activeSet.has(stem)) {
          protectedStems.add(stem);
          continue;
        }
        const fullPath = path.join(activeTasksDir, ent.name);
        if (ent.name.endsWith(".receipt")) {
          try {
            const st = fs.statSync(fullPath);
            receiptMtimeByStem.set(stem, st.mtimeMs);
          } catch {}
        } else {
          try {
            const st = fs.statSync(fullPath);
            const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
            const tid = String(parsed?.taskId || "").trim();
            jsonInfoByStem.set(stem, { tid, pidAlive: isPidAlive(parsed?.pid), mtimeMs: st.mtimeMs });
            if (tid && activeSet.has(tid)) {
              protectedStems.add(stem);
            }
          } catch {}
        }
      }
      for (const [stem, receiptMtime] of receiptMtimeByStem.entries()) {
        if (protectedStems.has(stem)) continue;
        const jsonInfo = jsonInfoByStem.get(stem);
        // 若 .json 比旧 .receipt 更新，说明已有新一轮执行复用同名文件，严禁按旧回执提前误删。
        if (jsonInfo && jsonInfo.mtimeMs > receiptMtime) {
          continue;
        }
        const effectiveMtime = jsonInfo ? Math.max(receiptMtime, jsonInfo.mtimeMs) : receiptMtime;
        if (Number.isFinite(receiptGraceMs) && nowMs - effectiveMtime > receiptGraceMs) {
          reclaimableReceiptStems.add(stem);
        } else {
          // 刚落盘 .receipt 仍在宽限期内，保护 ah update 重启等待窗口不被提前删除。
          protectedStems.add(stem);
        }
      }
      for (const [stem, info] of jsonInfoByStem.entries()) {
        if (protectedStems.has(stem) || reclaimableReceiptStems.has(stem)) continue;
        if (info.pidAlive) {
          protectedStems.add(stem);
        }
      }
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        if (!ent.name.endsWith(".json") && !ent.name.endsWith(".receipt")) continue;
        const stem = ent.name.replace(/\.(?:json|receipt)$/i, "");
        if (protectedStems.has(stem)) continue;
        const entryPath = path.join(activeTasksDir, ent.name);
        try {
          if (reclaimableReceiptStems.has(stem)) {
            fs.unlinkSync(entryPath);
            result.removedActiveTasks += 1;
            continue;
          }
          const st = fs.statSync(entryPath);
          if (nowMs - st.mtimeMs > activeTasksCutoffMs) {
            fs.unlinkSync(entryPath);
            result.removedActiveTasks += 1;
          }
        } catch {}
      }
    } catch {}
  }

  // 4) 轮转超限的 daemon.log -> daemon.log.1（采用复制+原地截断以保留守护进程已打开的追加句柄）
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
