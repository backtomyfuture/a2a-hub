// 守护进程自己执行 ah update / ah service 时，不能在当前进程树里重启。
// Windows 的 taskkill /T、launchd bootout、systemd restart 都会把正在跑的任务一起杀掉，
// 任务来不及回执，Hub 只能等租约过期记 task_lease_expired。
// 这里把真正的重启挪到进程树外面：先等当前任务进程退出并留出回执时间，再执行 ah service。

import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 75 = EX_TEMPFAIL。ah update 把它当成「已安排重启」而不是失败。
export const RESTART_DEFERRED_EXIT = 75;

const DEFAULT_GRACE_MS = 15_000;
const DEFAULT_MAX_WAIT_MS = 600_000;

export function findDaemonWorkerPid(daemonPid, selfPid, parentOf) {
  const daemon = Number(daemonPid);
  const self = Number(selfPid);
  if (!Number.isSafeInteger(daemon) || daemon <= 0) return { under: false, workerPid: 0 };
  if (!Number.isSafeInteger(self) || self <= 0) return { under: false, workerPid: 0 };
  if (self === daemon) return { under: true, workerPid: 0 };
  let current = self;
  for (let guard = 0; guard < 16 && current > 1; guard++) {
    let parent = 0;
    try {
      parent = Number(parentOf(current)) || 0;
    } catch {
      parent = 0;
    }
    if (!Number.isSafeInteger(parent) || parent <= 0 || parent === current) break;
    if (parent === daemon) return { under: true, workerPid: current };
    current = parent;
  }
  return { under: false, workerPid: 0 };
}

// 返回 null 表示就地重启是安全的。否则返回要等它退出的任务进程 pid（0 表示只等宽限）。
export function deferDaemonRestart({ daemonPid, selfPid, env = process.env, parentOf }) {
  if (String(env.AH_SERVICE_OUTSIDE || "") === "1") return null;
  const daemon = Number(daemonPid);
  const self = Number(selfPid);
  if (!Number.isSafeInteger(daemon) || daemon <= 0) return null;
  if (daemon === self) return null;
  const found = findDaemonWorkerPid(daemon, self, parentOf || (() => 0));
  if (!found.under && !env.AH_TASK_ID) return null;
  return { workerPid: found.under ? found.workerPid : 0 };
}

function vbsQuote(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 计划任务名只留安全字符，避免拼进 VBS / schtasks 时被截断或注入。
export function safeRestartTaskName(name) {
  const cleaned = String(name || "").replace(/[^\w.-]/g, "");
  return cleaned || "ah-update-restart";
}

export function renderWindowsRestartVbs({
  workerPid = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  commandParts = [],
  taskName = "",
} = {}) {
  const loops = Math.max(1, Math.ceil(Number(maxWaitMs) / 1000));
  const cmd = commandParts.map((part) => vbsQuote(part)).join(" ");
  const embedded = cmd.replaceAll('"', '""');
  const safeTask = safeRestartTaskName(taskName);
  // 一创建就删掉计划任务。/Run 已经把本脚本拉起来了，留下的定时触发会在一分钟后再重启一次。
  const deleteLine = `sh.Run "schtasks /Delete /F /TN " & Chr(34) & "${safeTask}" & Chr(34), 0, True`;
  return [
    "Set sh = CreateObject(\"Wscript.Shell\")",
    "Set env = sh.Environment(\"Process\")",
    "env(\"AH_SERVICE_OUTSIDE\") = \"1\"",
    deleteLine,
    `pid = ${Number(workerPid) || 0}`,
    `graceMs = ${Number(graceMs) || DEFAULT_GRACE_MS}`,
    `maxLoops = ${loops}`,
    "If pid > 0 Then",
    "  For i = 1 To maxLoops",
    "    If Not ProcAlive(pid) Then Exit For",
    "    WScript.Sleep 1000",
    "  Next",
    "End If",
    "WScript.Sleep graceMs",
    `sh.Run "${embedded}", 0, True`,
    "",
    "Function ProcAlive(target)",
    "  On Error Resume Next",
    "  ProcAlive = False",
    "  Set svc = GetObject(\"winmgmts:\\\\.\\root\\cimv2\")",
    "  If Err.Number <> 0 Then Exit Function",
    "  Set procs = svc.ExecQuery(\"SELECT ProcessId FROM Win32_Process WHERE ProcessId=\" & CLng(target))",
    "  If Err.Number <> 0 Then Exit Function",
    "  ProcAlive = (procs.Count > 0)",
    "End Function",
    "",
  ].join("\r\n");
}

// 用任务计划 XML 启动，避开 schtasks /TR 的 261 字符上限和引号转义。
// 触发时间放在至少一分钟后，仅作 /Run 失败时的兜底；脚本起来后会立刻删掉这个任务。
export function renderWindowsRestartTaskXml({ vbsPath, startBoundary, wscriptPath }) {
  const wscript = wscriptPath || path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
  const args = `//B //Nologo "${vbsPath}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${xmlEscape(startBoundary)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT12M</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(wscript)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function windowsStartBoundary(delayMs, now = Date.now()) {
  const when = new Date(now + Math.max(60_000, Number(delayMs) || 60_000));
  const pad = (n) => String(n).padStart(2, "0");
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}T${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`;
}

export function buildPosixRestartSource({
  workerPid = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  execPath,
  commandParts = [],
} = {}) {
  return `
const waitPid = ${Number(workerPid) || 0};
const graceMs = ${Number(graceMs) || DEFAULT_GRACE_MS};
const maxWaitMs = ${Number(maxWaitMs) || DEFAULT_MAX_WAIT_MS};
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === "EPERM"; }
};
const deadline = Date.now() + maxWaitMs;
while (waitPid && alive(waitPid) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
await new Promise((resolve) => setTimeout(resolve, graceMs));
const { spawn } = await import("node:child_process");
const child = spawn(${JSON.stringify(execPath)}, ${JSON.stringify(commandParts)}, {
  stdio: "inherit",
  env: { ...process.env, AH_SERVICE_OUTSIDE: "1" },
});
const code = await new Promise((resolve) => {
  child.once("error", () => resolve(1));
  child.once("exit", (status) => resolve(status ?? 1));
});
process.exit(code);
`.trim();
}

export function scheduleDaemonRestartOutside({
  execPath,
  commandParts,
  workerPid = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  env = process.env,
  platform = process.platform,
  spawnFn = defaultSpawn,
  execFileSyncFn,
  fsImpl = fs,
  taskName = `ah-update-restart-${process.pid}`,
  now = Date.now(),
} = {}) {
  if (!execPath || !Array.isArray(commandParts) || commandParts.length === 0) {
    return { ok: false, error: "缺少重启命令" };
  }
  if (platform === "win32") {
    if (typeof execFileSyncFn !== "function") {
      return { ok: false, error: "Windows 重启需要 schtasks" };
    }
    const safeTask = safeRestartTaskName(taskName);
    const vbsPath = path.join(os.tmpdir(), `${safeTask}.vbs`);
    const xmlPath = path.join(os.tmpdir(), `${safeTask}.xml`);
    const vbs = renderWindowsRestartVbs({
      workerPid,
      graceMs,
      maxWaitMs,
      commandParts: [execPath, ...commandParts],
      taskName: safeTask,
    });
    const xml = renderWindowsRestartTaskXml({
      vbsPath,
      startBoundary: windowsStartBoundary(graceMs, now),
    });
    try {
      fsImpl.writeFileSync(vbsPath, `\ufeff${vbs}`, "utf16le");
      fsImpl.writeFileSync(xmlPath, `\ufeff${xml}`, "utf16le");
      execFileSyncFn("schtasks", ["/Create", "/F", "/TN", safeTask, "/XML", xmlPath], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      execFileSyncFn("schtasks", ["/Run", "/TN", safeTask], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    return { ok: true, via: "schtasks", taskName: safeTask, vbsPath, xmlPath };
  }

  const source = buildPosixRestartSource({
    workerPid,
    graceMs,
    maxWaitMs,
    execPath,
    commandParts,
  });
  try {
    const child = spawnFn(execPath, ["--input-type=module", "-e", source], {
      detached: true,
      stdio: "ignore",
      env: { ...env },
      windowsHide: true,
    });
    child.unref?.();
    child.on?.("error", () => {});
    return { ok: true, via: "spawn", pid: child?.pid ?? null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
