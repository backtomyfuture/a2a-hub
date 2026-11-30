// 统一守护进程锁（daemon.lock）与 PID 存活检查工具。
// 供 bin/ah.mjs、src/cli/doctor.mjs、src/cli/update.mjs 与 src/cli/service.mjs 共享，消除 4 处重复实现。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function readDaemonLockState(configDir, { fsImpl = fs } = {}) {
  const lockPath = path.join(configDir, "daemon.lock");
  let raw = "";
  let mtimeMs = 0;
  try {
    const st = fsImpl.statSync(lockPath);
    mtimeMs = st.mtimeMs;
    raw = fsImpl.readFileSync(lockPath, "utf8").trim();
  } catch {
    return { lockPath, exists: false, pid: null, mtimeMs: 0, staleByBoot: false, status: "missing" };
  }
  const pid = Number(raw);
  const validPid = Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  const bootTimeMs = Date.now() - os.uptime() * 1000;
  // 锁文件早于本次系统开机时间：说明是上次开机/断电遗留的陈旧锁，即使 PID 被复用也不能判为存活。
  const staleByBoot = mtimeMs > 0 && mtimeMs < bootTimeMs - 5000;
  const running = Boolean(validPid && !staleByBoot && isPidAlive(validPid));
  return {
    lockPath,
    exists: true,
    pid: validPid,
    mtimeMs,
    staleByBoot,
    status: running ? "running" : "stale",
  };
}

export function isDaemonRunning(configDir, opts = {}) {
  return readDaemonLockState(configDir, opts).status === "running";
}

export function acquireDaemonLock(configDir) {
  fs.mkdirSync(configDir, { recursive: true });
  const lockPath = path.join(configDir, "daemon.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { mode: 0o600, flag: "wx" });
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const state = readDaemonLockState(configDir);
      if (state.exists && state.pid && state.pid !== process.pid && !state.staleByBoot && isPidAlive(state.pid)) {
        throw new Error(`守护进程已在运行中 (pid=${state.pid}, lock=${lockPath})`);
      }
      try { fs.unlinkSync(lockPath); } catch {}
      if (attempt === 1) {
        fs.writeFileSync(lockPath, String(process.pid), { mode: 0o600 });
      }
    }
  }
  // 每 60s 轻触刷新 daemon.lock mtime，供 Windows 周期保活巡检 0 子进程确认守护进程健康存活。
  const heartbeatTimer = setInterval(() => {
    try {
      if (Number(fs.readFileSync(lockPath, "utf8").trim()) === process.pid) {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
      }
    } catch {}
  }, 60_000);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  return () => {
    clearInterval(heartbeatTimer);
    try {
      if (Number(fs.readFileSync(lockPath, "utf8").trim()) === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  };
}
