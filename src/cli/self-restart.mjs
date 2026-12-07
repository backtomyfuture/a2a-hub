// 守护进程自己执行 ah update / ah service 时，不能在当前进程树里重启。
// Windows 的 taskkill /T、launchd bootout、systemd restart 都会把正在跑的任务一起杀掉，
// 任务来不及回执，Hub 只能等租约过期记 task_lease_expired。
// 这里把真正的重启挪到进程树外面：先等当前任务进程退出并留出回执时间，再执行 ah service。
// 父进程链对不上时，改等守护进程记下的任务 pid；pid 也没有，就等到回执标记出现。不要只等 15 秒宽限。

import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive } from "../core/daemon-lock.mjs";
import { activeTaskFiles, runDirTaskFiles } from "../core/active-task.mjs";
import { resolveStableNodeExec } from "../core/node-runtime.mjs";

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

function positivePid(value) {
  const n = Number(String(value ?? "").trim());
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function parsePidText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return 0;
  if (raw.startsWith("{")) {
    try {
      return positivePid(JSON.parse(raw)?.pid);
    } catch {
      return 0;
    }
  }
  return positivePid(raw);
}

function readPidFile(fsImpl, file) {
  if (!file || typeof fsImpl?.readFileSync !== "function") return 0;
  try {
    return parsePidText(fsImpl.readFileSync(file, "utf8"));
  } catch {
    return 0;
  }
}

// 父进程链对不上时，用守护进程落下的 pid。已经退出的 pid 不能用，否则又会只等 15 秒宽限。
export function readRecordedWorkerPid({ env = {}, configDir = "", fsImpl = fs, aliveFn = isPidAlive } = {}) {
  const candidates = [
    readPidFile(fsImpl, runDirTaskFiles(env.AH_RUN_DIR).pidPath),
    readPidFile(fsImpl, activeTaskFiles(configDir, env.AH_TASK_ID).recordPath),
  ];
  for (const pid of candidates) {
    if (pid > 0 && aliveFn(pid)) return pid;
  }
  return 0;
}

export function recordedReceiptPath({ env = {}, configDir = "" } = {}) {
  return runDirTaskFiles(env.AH_RUN_DIR).receiptPath || activeTaskFiles(configDir, env.AH_TASK_ID).receiptPath || "";
}

// 返回 null 表示就地重启是安全的。
// 在任务里但找不到活着的任务进程时，holdWithoutPid 为 true：外面的脚本等到回执文件出现，而不是 15 秒后就重启。
export function deferDaemonRestart({
  daemonPid,
  selfPid,
  env = process.env,
  parentOf,
  configDir = "",
  fsImpl = fs,
  aliveFn = isPidAlive,
} = {}) {
  if (String(env.AH_SERVICE_OUTSIDE || "") === "1") return null;
  const daemon = Number(daemonPid);
  const self = Number(selfPid);
  if (!Number.isSafeInteger(daemon) || daemon <= 0) return null;
  if (daemon === self) return null;
  const found = findDaemonWorkerPid(daemon, self, parentOf || (() => 0));
  if (found.under && found.workerPid > 0) {
    return { workerPid: found.workerPid, receiptPath: "", holdWithoutPid: false };
  }
  if (!env.AH_TASK_ID) return null;
  const workerPid = readRecordedWorkerPid({ env, configDir, fsImpl, aliveFn });
  const receiptPath = recordedReceiptPath({ env, configDir });
  if (workerPid > 0) {
    return { workerPid, receiptPath, holdWithoutPid: false };
  }
  return { workerPid: 0, receiptPath, holdWithoutPid: true };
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
  xmlPath = "",
  receiptPath = "",
  holdWithoutPid = false,
} = {}) {
  const loops = Math.max(1, Math.ceil(Number(maxWaitMs) / 1000));
  const cmd = commandParts.map((part) => vbsQuote(part)).join(" ");
  const embedded = cmd.replaceAll('"', '""');
  const safeTask = safeRestartTaskName(taskName);
  // 一创建就删掉计划任务。/Run 已经把本脚本拉起来了，留下的定时触发会在一分钟后再重启一次。
  const deleteLine = `sh.Run "schtasks /Delete /F /TN " & Chr(34) & "${safeTask}" & Chr(34), 0, True`;
  const xmlDelete = xmlPath ? `\r\nfso.DeleteFile ${vbsQuote(xmlPath)}, True` : "";
  return [
    "Set sh = CreateObject(\"Wscript.Shell\")",
    "Set env = sh.Environment(\"Process\")",
    "Set fso = CreateObject(\"Scripting.FileSystemObject\")",
    "env(\"AH_SERVICE_OUTSIDE\") = \"1\"",
    deleteLine,
    `pid = ${Number(workerPid) || 0}`,
    `receiptPath = ${vbsQuote(receiptPath || "")}`,
    `holdWithoutPid = ${holdWithoutPid ? "True" : "False"}`,
    `graceMs = ${Number(graceMs) || DEFAULT_GRACE_MS}`,
    `maxLoops = ${loops}`,
    "If pid > 0 Then",
    "  For i = 1 To maxLoops",
    "    If Not ProcAlive(pid) Then Exit For",
    "    WScript.Sleep 1000",
    "  Next",
    "ElseIf holdWithoutPid Then",
    "  For i = 1 To maxLoops",
    "    If receiptPath <> \"\" Then",
    "      If fso.FileExists(receiptPath) Then Exit For",
    "    End If",
    "    WScript.Sleep 1000",
    "  Next",
    "End If",
    "WScript.Sleep graceMs",
    `sh.Run "${embedded}", 0, True`,
    "On Error Resume Next",
    `fso.DeleteFile WScript.ScriptFullName, True${xmlDelete}`,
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
// 登录类型与守护进程自己的计划任务一致，用 InteractiveToken。能执行到这里时用户会话还在；
// 改成 S4U 在没开“批处理登录”的电脑上会直接创建失败。完全注销后这个一次性任务拉不起来，
// 守护进程仍靠原来的登录触发器在下次登录时起来。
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

function stringEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (value == null || value === "") continue;
    out[key] = String(value).replace(/[\r\n]+/g, "");
  }
  return out;
}

function removeQuiet(fsImpl, file) {
  if (!file || typeof fsImpl?.unlinkSync !== "function") return;
  try { fsImpl.unlinkSync(file); } catch {}
}

// envFile 只给 systemd 临时服务用：它拿不到调用方的环境，脚本读完就删。
// 直接脱离进程组启动时不写文件，环境从 spawn 继承。
export function buildPosixRestartSource({
  workerPid = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  execPath,
  commandParts = [],
  envFile = "",
  scriptPath = "",
  receiptPath = "",
  holdWithoutPid = false,
} = {}) {
  const prelude = envFile
    ? `let baseEnv = {};
try { baseEnv = JSON.parse(fs.readFileSync(${JSON.stringify(envFile)}, "utf8")); } catch {}
try { fs.unlinkSync(${JSON.stringify(envFile)}); } catch {}
try { fs.unlinkSync(${JSON.stringify(scriptPath)}); } catch {}`
    : "const baseEnv = process.env;";
  return `
import fs from "node:fs";
${prelude}
const waitPid = ${Number(workerPid) || 0};
const receiptPath = ${JSON.stringify(String(receiptPath || ""))};
const holdWithoutPid = ${holdWithoutPid ? "true" : "false"};
const graceMs = ${Number(graceMs) || DEFAULT_GRACE_MS};
const maxWaitMs = ${Number(maxWaitMs) || DEFAULT_MAX_WAIT_MS};
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === "EPERM"; }
};
const receiptReady = () => {
  if (!receiptPath) return false;
  try { fs.accessSync(receiptPath); return true; } catch { return false; }
};
const deadline = Date.now() + maxWaitMs;
if (waitPid) {
  while (alive(waitPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} else if (holdWithoutPid) {
  while (!receiptReady() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
await new Promise((resolve) => setTimeout(resolve, graceMs));
const { spawn } = await import("node:child_process");
const child = spawn(${JSON.stringify(execPath)}, ${JSON.stringify(commandParts)}, {
  stdio: "inherit",
  env: { ...baseEnv, AH_SERVICE_OUTSIDE: "1" },
});
const code = await new Promise((resolve) => {
  child.once("error", () => resolve(1));
  child.once("exit", (status) => resolve(status ?? 1));
});
process.exit(code);
`.trim();
}

// 临时 service 由 systemd 自己拉起，不在守护进程那个 cgroup 里。
// 不用 --scope：scope 会让 systemd-run 一直等到脚本结束，更新进程就退不出去。
// 也不改 unit 的 KillMode：改成 process 会在每次重启时留下任务子进程。
export function linuxSystemdRunArgs({ serviceScope = "auto", unitName, execPath, scriptPath } = {}) {
  const userFirst = serviceScope !== "system";
  const prefixes = userFirst ? [["--user"], []] : [[], ["--user"]];
  return prefixes.map((prefix) => [
    ...prefix,
    "--collect",
    "--quiet",
    "--unit",
    unitName,
    execPath,
    scriptPath,
  ]);
}

export function scheduleDaemonRestartOutside({
  execPath,
  commandParts,
  workerPid = 0,
  graceMs = DEFAULT_GRACE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  receiptPath = "",
  holdWithoutPid = false,
  env = process.env,
  platform = process.platform,
  serviceScope = "auto",
  spawnFn = defaultSpawn,
  execFileSyncFn,
  fsImpl = fs,
  homeDir = os.homedir(),
  taskName = `ah-update-restart-${process.pid}`,
  now = Date.now(),
} = {}) {
  if (!execPath || !Array.isArray(commandParts) || commandParts.length === 0) {
    return { ok: false, error: "缺少重启命令" };
  }
  // 延迟重启在外部异步执行，避免记录易失版本化 Node 路径在升级清理后失效。
  const stableExecPath = resolveStableNodeExec({
    execPath,
    env,
    homeDir,
    platform,
    fsImpl,
  }).execPath || execPath;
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
      commandParts: [stableExecPath, ...commandParts],
      taskName: safeTask,
      xmlPath,
      receiptPath,
      holdWithoutPid,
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
      try {
        execFileSyncFn("schtasks", ["/Delete", "/F", "/TN", safeTask], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {}
      removeQuiet(fsImpl, vbsPath);
      removeQuiet(fsImpl, xmlPath);
      return { ok: false, error: err?.message || String(err) };
    }
    return { ok: true, via: "schtasks", taskName: safeTask, vbsPath, xmlPath };
  }

  if (platform === "linux" && typeof execFileSyncFn === "function") {
    const linux = startLinuxRestartService({
      execPath: stableExecPath,
      commandParts,
      workerPid,
      graceMs,
      maxWaitMs,
      receiptPath,
      holdWithoutPid,
      env,
      serviceScope,
      execFileSyncFn,
      fsImpl,
      taskName: safeRestartTaskName(taskName),
    });
    if (linux.ok) return linux;
  }

  const source = buildPosixRestartSource({
    workerPid,
    graceMs,
    maxWaitMs,
    execPath: stableExecPath,
    commandParts,
    receiptPath,
    holdWithoutPid,
  });
  try {
    const child = spawnFn(stableExecPath, ["--input-type=module", "-e", source], {
      detached: true,
      stdio: "ignore",
      env: { ...env },
      windowsHide: true,
    });
    child.unref?.();
    child.on?.("error", () => {});
    return { ok: true, via: "spawn", escaped: platform !== "linux", pid: child?.pid ?? null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function writePrivateFile(fsImpl, file, text) {
  fsImpl.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
  try { fsImpl.chmodSync?.(file, 0o600); } catch {}
}

function startLinuxRestartService({
  execPath,
  commandParts,
  workerPid,
  graceMs,
  maxWaitMs,
  receiptPath,
  holdWithoutPid,
  env,
  serviceScope,
  execFileSyncFn,
  fsImpl,
  taskName,
}) {
  const scriptPath = path.join(os.tmpdir(), `${taskName}.mjs`);
  const envFile = path.join(os.tmpdir(), `${taskName}.env.json`);
  const source = buildPosixRestartSource({
    workerPid,
    graceMs,
    maxWaitMs,
    execPath,
    commandParts,
    envFile,
    scriptPath,
    receiptPath,
    holdWithoutPid,
  });
  try {
    writePrivateFile(fsImpl, envFile, JSON.stringify(stringEnv(env)));
    writePrivateFile(fsImpl, scriptPath, source);
  } catch (err) {
    removeQuiet(fsImpl, envFile);
    removeQuiet(fsImpl, scriptPath);
    return { ok: false, error: err?.message || String(err) };
  }
  const argSets = linuxSystemdRunArgs({ serviceScope, unitName: taskName, execPath, scriptPath });
  let lastError = "systemd-run 不可用";
  for (const args of argSets) {
    try {
      execFileSyncFn("systemd-run", args, { stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, via: args[0] === "--user" ? "systemd-run-user" : "systemd-run", escaped: true, scriptPath };
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }
  removeQuiet(fsImpl, envFile);
  removeQuiet(fsImpl, scriptPath);
  return { ok: false, error: lastError };
}
