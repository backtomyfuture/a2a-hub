// 守护进程记下正在跑的任务进程，供 ah update 在父进程链对不上时等待。
// Mac 上 Grok 拉起的 ah 往往不在守护进程的 ppid 链里，只靠 AH_TASK_ID 会把等待变成 15 秒宽限。

import fs from "node:fs";
import path from "node:path";

export function safeTaskSlug(taskId) {
  return String(taskId || "").replace(/[^A-Za-z0-9._-]/g, "");
}

export function activeTaskFiles(configDir, taskId) {
  const safe = safeTaskSlug(taskId);
  if (!configDir || !safe) return { recordPath: "", receiptPath: "" };
  const dir = path.join(configDir, "active-tasks");
  return {
    recordPath: path.join(dir, `${safe}.json`),
    receiptPath: path.join(dir, `${safe}.receipt`),
  };
}

export function runDirTaskFiles(runDir) {
  if (!runDir || typeof runDir !== "string") return { pidPath: "", receiptPath: "" };
  return {
    pidPath: path.join(runDir, "worker.pid"),
    receiptPath: path.join(runDir, "hub-receipt.ok"),
  };
}

function writeFile(fsImpl, file, text) {
  if (!file) return false;
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  fsImpl.writeFileSync(file, text);
  return true;
}

export function recordActiveWorker({ configDir, taskId, runDir, pid, fsImpl = fs } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  let wrote = false;
  const pidPath = runDirTaskFiles(runDir).pidPath;
  const recordPath = activeTaskFiles(configDir, taskId).recordPath;
  try {
    if (writeFile(fsImpl, pidPath, `${n}\n`)) wrote = true;
  } catch { /* 运行目录写失败时仍尝试配置目录 */ }
  try {
    if (writeFile(fsImpl, recordPath, JSON.stringify({ pid: n, runDir: runDir || "", taskId: taskId || "" }))) {
      wrote = true;
    }
  } catch { /* 记不住 pid 时，重启方改为等回执文件 */ }
  return wrote;
}

export function markHubReceipt({ configDir, taskId, runDir, fsImpl = fs } = {}) {
  const files = [runDirTaskFiles(runDir).receiptPath, activeTaskFiles(configDir, taskId).receiptPath];
  let wrote = false;
  for (const file of files) {
    try {
      if (writeFile(fsImpl, file, "")) wrote = true;
    } catch { /* 另一处标记仍可能成功 */ }
  }
  return wrote;
}
