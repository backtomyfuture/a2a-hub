import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { service } from "../src/cli/service.mjs";
import {
  RESTART_DEFERRED_EXIT,
  buildPosixRestartSource,
  deferDaemonRestart,
  findDaemonWorkerPid,
  readRecordedWorkerPid,
  renderWindowsRestartTaskXml,
  linuxSystemdRunArgs,
  renderWindowsRestartVbs,
  scheduleDaemonRestartOutside,
} from "../src/cli/self-restart.mjs";
import { update } from "../src/cli/update.mjs";

test("self-restart: 只在守护进程的任务树里推迟重启", () => {
  const parents = new Map([
    [100, 50],
    [50, 4242],
    [4242, 1],
  ]);
  const parentOf = (pid) => parents.get(pid) || 0;
  assert.deepEqual(findDaemonWorkerPid(4242, 100, parentOf), { under: true, workerPid: 50 });
  assert.deepEqual(findDaemonWorkerPid(4242, 4242, parentOf), { under: true, workerPid: 0 });
  assert.deepEqual(findDaemonWorkerPid(7, 100, parentOf), { under: false, workerPid: 0 });

  assert.deepEqual(
    deferDaemonRestart({ daemonPid: 4242, selfPid: 100, env: {}, parentOf }),
    { workerPid: 50, receiptPath: "", holdWithoutPid: false },
  );
  assert.equal(
    deferDaemonRestart({ daemonPid: 4242, selfPid: 100, env: { AH_SERVICE_OUTSIDE: "1" }, parentOf }),
    null,
  );
  assert.equal(
    deferDaemonRestart({ daemonPid: 100, selfPid: 100, env: { AH_TASK_ID: "tsk_1" }, parentOf }),
    null,
    "锁文件 pid 就是当前进程时仍走原来的安装路径",
  );
  assert.equal(
    deferDaemonRestart({ daemonPid: 4242, selfPid: 100, env: {}, parentOf: () => 0 }),
    null,
  );
  assert.deepEqual(
    deferDaemonRestart({ daemonPid: 4242, selfPid: 100, env: { AH_TASK_ID: "tsk_1" }, parentOf: () => 0 }),
    { workerPid: 0, receiptPath: "", holdWithoutPid: true },
    "读不到父进程、也没有记下的 pid 时，不能只等 15 秒宽限",
  );
});

test("self-restart: 父进程链对不上时改等守护进程记下的任务 pid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-restart-pid-"));
  try {
    const record = path.join(dir, "active-tasks", "tsk_mac.json");
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, JSON.stringify({ pid: 4321, taskId: "tsk_mac" }));
    const runDir = path.join(dir, "runs", "tsk_mac");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "worker.pid"), "4321\n");
    const deferred = deferDaemonRestart({
      daemonPid: 4242,
      selfPid: 100,
      env: { AH_TASK_ID: "tsk_mac", AH_RUN_DIR: runDir },
      parentOf: () => 0,
      configDir: dir,
      aliveFn: (pid) => pid === 4321,
    });
    assert.equal(deferred.workerPid, 4321);
    assert.equal(deferred.holdWithoutPid, false);
    assert.equal(deferred.receiptPath, path.join(runDir, "hub-receipt.ok"));

    fs.writeFileSync(path.join(runDir, "worker.pid"), "99\n");
    const dead = deferDaemonRestart({
      daemonPid: 4242,
      selfPid: 100,
      env: { AH_TASK_ID: "tsk_mac", AH_RUN_DIR: runDir },
      parentOf: () => 0,
      configDir: dir,
      aliveFn: () => false,
    });
    assert.equal(dead.workerPid, 0);
    assert.equal(dead.holdWithoutPid, true);
    assert.equal(dead.receiptPath, path.join(runDir, "hub-receipt.ok"));
    assert.equal(readRecordedWorkerPid({
      env: { AH_TASK_ID: "tsk_mac" },
      configDir: dir,
      aliveFn: (pid) => pid === 4321,
    }), 4321);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("self-restart: Windows 脚本等到任务退出再重启，并立刻删掉一次性计划任务", () => {
  const vbs = renderWindowsRestartVbs({
    workerPid: 50,
    graceMs: 15000,
    commandParts: ["C:\\Program Files\\nodejs\\node.exe", "C:\\ah\\bin\\ah.mjs", "service"],
    taskName: "ah-update-restart-100",
    xmlPath: "C:\\Temp\\ah-update-restart-100.xml",
  });
  assert.match(vbs, /AH_SERVICE_OUTSIDE/);
  assert.match(vbs, /schtasks \/Delete \/F \/TN/);
  assert.match(vbs, /ah-update-restart-100/);
  assert.match(vbs, /ProcAlive/);
  assert.match(vbs, /holdWithoutPid = False/);
  assert.match(vbs, /ElseIf holdWithoutPid Then/);
  assert.match(vbs, /WScript\.Sleep graceMs/);
  assert.match(vbs, /Program Files/);
  assert.match(vbs, /WScript\.ScriptFullName/);
  assert.match(vbs, /restart-100\.xml/);

  const xml = renderWindowsRestartTaskXml({
    vbsPath: "C:\\Temp\\ah-update-restart-100.vbs",
    startBoundary: "2026-11-30T12:00:00",
  });
  assert.match(xml, /LeastPrivilege/);
  assert.match(xml, /AllowStartOnDemand/);
  assert.match(xml, /2026-11-30T12:00:00/);
  assert.match(xml, /ah-update-restart-100\.vbs/);
});

test("self-restart: 外部重启在 Windows 走计划任务，在 POSIX 脱离当前进程组", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-restart-"));
  const writes = [];
  const calls = [];
  try {
    const win = scheduleDaemonRestartOutside({
      execPath: "C:\\node.exe",
      commandParts: ["C:\\ah\\bin\\ah.mjs", "service", "--config", "C:\\cfg"],
      workerPid: 50,
      platform: "win32",
      taskName: "ah-update-restart-100",
      now: Date.parse("2026-11-30T03:00:00Z"),
      execFileSyncFn: (cmd, args) => {
        calls.push([cmd, args]);
        return "";
      },
      fsImpl: {
        writeFileSync(file, data, encoding) {
          writes.push({ file, encoding, text: String(data) });
        },
      },
    });
    assert.equal(win.ok, true);
    assert.equal(win.via, "schtasks");
    assert.equal(writes.length, 2);
    assert.match(writes[0].text, /^\ufeff/);
    assert.equal(writes[0].encoding, "utf16le");
    assert.ok(calls[0][1].includes("/XML"));
    assert.ok(calls[1][1].includes("/Run"));
    assert.equal(calls.some((c) => c[1].includes("/TR")), false);
    assert.match(writes[0].text, /ScriptFullName/);
    assert.match(writes[0].text, /\.xml/);

    const removed = [];
    const failedCalls = [];
    const failed = scheduleDaemonRestartOutside({
      execPath: "C:\\node.exe",
      commandParts: ["C:\\ah\\bin\\ah.mjs", "service"],
      platform: "win32",
      taskName: "ah-update-restart-100",
      execFileSyncFn: (_cmd, args) => {
        failedCalls.push(args);
        if (args.includes("/Run")) throw new Error("user is not logged on");
        return "";
      },
      fsImpl: {
        writeFileSync() {},
        unlinkSync(file) { removed.push(file); },
      },
    });
    assert.equal(failed.ok, false);
    assert.ok(failedCalls.some((args) => args.includes("/Delete")));
    assert.equal(removed.length, 2, "创建或拉起失败时删掉临时 vbs 和 xml");

    let spawned = null;
    const posix = scheduleDaemonRestartOutside({
      execPath: "/usr/bin/node",
      commandParts: ["/opt/ah/bin/ah.mjs", "service"],
      workerPid: 50,
      platform: "darwin",
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts };
        return { pid: 77, unref() {}, on() {} };
      },
    });
    assert.equal(posix.ok, true);
    assert.equal(posix.pid, 77);
    assert.equal(spawned.opts.detached, true);
    assert.equal(spawned.opts.stdio, "ignore");
    assert.match(spawned.args[2], /AH_SERVICE_OUTSIDE/);
    assert.match(spawned.args[2], /waitPid = 50/);
    const source = buildPosixRestartSource({
      workerPid: 50,
      execPath: "/usr/bin/node",
      commandParts: ["/opt/ah/bin/ah.mjs", "service"],
    });
    assert.match(source, /graceMs = 15000/);
    assert.match(source, /const baseEnv = process\.env/);

    const linuxCalls = [];
    const linuxWrites = [];
    const linux = scheduleDaemonRestartOutside({
      execPath: "/usr/bin/node",
      commandParts: ["/opt/ah/bin/ah.mjs", "service", "--config", "/opt/ah-cfg"],
      workerPid: 50,
      platform: "linux",
      serviceScope: "user",
      taskName: "ah-update-restart-100",
      env: { PATH: "/usr/bin", AH_TASK_ID: "tsk_1", "BAD-KEY": "no", EMPTY: "" },
      execFileSyncFn: (cmd, args) => {
        linuxCalls.push({ cmd, args });
        if (args[0] !== "--user") throw new Error("system bus denied");
        return "";
      },
      fsImpl: {
        writeFileSync(file, data) { linuxWrites.push({ file, text: String(data) }); },
        chmodSync() {},
      },
    });
    assert.equal(linux.ok, true);
    assert.equal(linux.via, "systemd-run-user");
    assert.equal(linux.escaped, true);
    assert.equal(linuxCalls.length, 1);
    assert.equal(linuxCalls[0].cmd, "systemd-run");
    assert.ok(linuxCalls[0].args.includes("--collect"));
    assert.equal(linuxCalls[0].args.includes("--scope"), false, "scope 会堵住更新进程，不能用");
    const envWrite = linuxWrites.find((item) => item.file.endsWith(".env.json"));
    const scriptWrite = linuxWrites.find((item) => item.file.endsWith(".mjs"));
    assert.deepEqual(JSON.parse(envWrite.text), { PATH: "/usr/bin", AH_TASK_ID: "tsk_1" });
    assert.match(scriptWrite.text, /unlinkSync/);
    assert.match(scriptWrite.text, /AH_SERVICE_OUTSIDE/);
    fs.writeFileSync(path.join(dir, "waiter.mjs"), scriptWrite.text);
    execFileSync(process.execPath, ["--check", path.join(dir, "waiter.mjs")]);

    const systemArgs = linuxSystemdRunArgs({
      serviceScope: "system",
      unitName: "ah-update-restart-7",
      execPath: "/usr/bin/node",
      scriptPath: "/tmp/ah-update-restart-7.mjs",
    });
    assert.equal(systemArgs[0].includes("--user"), false);
    assert.equal(systemArgs[1][0], "--user");

    let fellBack = null;
    const removedLinux = [];
    const fallback = scheduleDaemonRestartOutside({
      execPath: "/usr/bin/node",
      commandParts: ["/opt/ah/bin/ah.mjs", "service"],
      platform: "linux",
      taskName: "ah-update-restart-100",
      execFileSyncFn: () => { throw new Error("no systemd"); },
      fsImpl: {
        writeFileSync() {},
        unlinkSync(file) { removedLinux.push(file); },
        chmodSync() {},
      },
      spawnFn: (cmd, args, opts) => {
        fellBack = { cmd, args, opts };
        return { pid: 88, unref() {}, on() {} };
      },
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.via, "spawn");
    assert.equal(fallback.escaped, false);
    assert.equal(fellBack.opts.detached, true);
    assert.equal(removedLinux.length, 2, "systemd-run 失败后不能把环境和脚本留在临时目录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ah service: 跑在守护进程任务里时推迟重启，不 taskkill / bootout", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-svc-defer-"));
  const home = path.join(dir, "home");
  const cfg = path.join(home, ".a2a-hub");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "nuc" }));
  fs.writeFileSync(path.join(cfg, "daemon.lock"), "4242", "utf8");
  const parents = new Map([[100, 50], [50, 4242]]);
  const scheduled = [];
  const execCalls = [];
  const base = {
    platform: "darwin",
    homedir: () => home,
    getuid: () => 501,
    selfPid: 100,
    isPidAlive: (pid) => pid === 4242 || pid === 100,
    readProcessCmdline: (pid) => (pid === 4242 ? "node /opt/ah/bin/ah.mjs daemon" : ""),
    parentOf: (pid) => parents.get(pid) || 0,
    execFileSync: (cmd, args) => {
      execCalls.push([cmd, args]);
      return "";
    },
    scheduleRestart: (spec) => {
      scheduled.push(spec);
      return { ok: true, via: "test" };
    },
  };

  try {
    const deferred = await service(cfg, { remove: true }, dir, { ...base, env: { AH_TASK_ID: "tsk_1" } });
    assert.equal(deferred, RESTART_DEFERRED_EXIT);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].workerPid, 50);
    assert.equal(scheduled[0].serviceScope, "auto");
    assert.deepEqual(scheduled[0].commandParts.slice(1, 3), ["service", "--config"]);
    assert.ok(scheduled[0].commandParts.includes("--remove"));
    assert.equal(execCalls.length, 0, "推迟时不能 bootout 或 taskkill");

    scheduled.length = 0;
    const outside = await service(cfg, { remove: true }, dir, {
      ...base,
      env: { AH_TASK_ID: "tsk_1", AH_SERVICE_OUTSIDE: "1" },
    });
    assert.equal(outside, 0);
    assert.equal(scheduled.length, 0);
    assert.ok(execCalls.some((c) => c[0] === "launchctl" && c[1][0] === "bootout"));

    execCalls.length = 0;
    fs.writeFileSync(path.join(cfg, "daemon.lock"), "100", "utf8");
    const selfLock = await service(cfg, { remove: true }, dir, {
      ...base,
      env: { AH_TASK_ID: "tsk_1" },
      readProcessCmdline: () => "node /opt/ah/bin/ah.mjs daemon",
    });
    assert.equal(selfLock, 0, "锁 pid 等于自己时仍立即执行 ah service");
    assert.equal(scheduled.length, 0);

    execCalls.length = 0;
    fs.writeFileSync(path.join(cfg, "daemon.lock"), "4242", "utf8");
    const wrongCmd = await service(cfg, { remove: true }, dir, {
      ...base,
      env: { AH_TASK_ID: "tsk_1" },
      readProcessCmdline: () => "node /usr/bin/unrelated",
    });
    assert.equal(wrongCmd, 0, "锁被无关进程占用时不推迟");
    assert.equal(scheduled.length, 0);

    execCalls.length = 0;
    const failed = await service(cfg, { remove: true }, dir, {
      ...base,
      env: { AH_TASK_ID: "tsk_1" },
      scheduleRestart: () => ({ ok: false, error: "schtasks 不可用" }),
    });
    assert.equal(failed, 1);
    assert.equal(execCalls.length, 0, "安排失败时不能退回去杀掉自己");

    scheduled.length = 0;
    execCalls.length = 0;
    const recordDir = path.join(cfg, "active-tasks");
    fs.mkdirSync(recordDir, { recursive: true });
    fs.writeFileSync(path.join(recordDir, "tsk_mac.json"), JSON.stringify({ pid: 4321 }));
    const fromFile = await service(cfg, { remove: true }, dir, {
      ...base,
      selfPid: 999,
      env: { AH_TASK_ID: "tsk_mac" },
      parentOf: () => 0,
      isPidAlive: (pid) => pid === 4242 || pid === 4321,
    });
    assert.equal(fromFile, RESTART_DEFERRED_EXIT);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].workerPid, 4321);
    assert.equal(scheduled[0].holdWithoutPid, false);
    assert.equal(execCalls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ah update: 守护进程推迟重启时按成功返回，不宣称已经重启", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-update-defer-"));
  const app = path.join(dir, "app");
  fs.mkdirSync(path.join(app, ".git"), { recursive: true });
  fs.mkdirSync(path.join(app, "bin"), { recursive: true });
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "a2a-hub", version: "2.0.0", dependencies: {} }));
  fs.writeFileSync(path.join(app, "bin", "ah.mjs"), "#!/usr/bin/env node\n", "utf8");
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const rc = await update(app, { skipSkill: true, configDir: path.join(dir, "cfg"), postPull: true, fromVersion: "2.0.0" }, {
      isDaemonRunningFn: () => true,
      hasInstalledServiceFn: () => true,
      runServiceFn: async () => RESTART_DEFERRED_EXIT,
    });
    assert.equal(rc, 0);
    assert.ok(logs.some((line) => line.includes("任务回执之后")));
    assert.equal(logs.some((line) => line.includes("守护进程已重启")), false);

    logs.length = 0;
    const rcSame = await update(app, { skipSkill: true, configDir: path.join(dir, "cfg") }, {
      captureFn: (_cmd, args) => (args[0] === "rev-parse" ? "main" : "0"),
      runFn: () => {},
      isDaemonRunningFn: () => false,
      hasInstalledServiceFn: () => true,
      runServiceFn: async () => RESTART_DEFERRED_EXIT,
    });
    assert.equal(rcSame, 0);
    assert.ok(logs.some((line) => line.includes("当前任务回执之后")));
    assert.equal(logs.some((line) => line.includes("守护进程已拉起")), false);
  } finally {
    console.log = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("service --uninstall: darwin / linux / win32 与 --remove 语义一致，不误触发安装", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-svc-uninstall-"));
  const cfg = path.join(dir, "cfg");
  const home = path.join(dir, "home");
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "mini" }));

  try {
    // 1) darwin: 应 bootout 并删除 plist，绝不 bootstrap
    const darwinCalls = [];
    const plistPath = path.join(home, "Library", "LaunchAgents", "ah-node.mini.plist");
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, "<plist/>", "utf8");
    const rcDarwin = await service(cfg, { uninstall: true, name: "ah-node.mini" }, dir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execFileSync: (cmd, args) => {
        darwinCalls.push([cmd, ...args]);
        return "";
      },
      sleep: async () => {},
    });
    assert.equal(rcDarwin, 0);
    assert.equal(fs.existsSync(plistPath), false);
    assert.ok(darwinCalls.some((c) => c[0] === "launchctl" && c[1] === "bootout"));
    assert.equal(darwinCalls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap"), false);

    // 2) linux: 应 disable --now 并删除 unit，绝不 enable/restart
    const linuxCalls = [];
    const unitPath = path.join(home, ".config", "systemd", "user", "ah-mini.service");
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, "[Unit]\n", "utf8");
    const rcLinux = await service(cfg, { uninstall: true, scope: "user" }, dir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execFileSync: (cmd, args) => {
        linuxCalls.push([cmd, ...args]);
        return "";
      },
      sleep: async () => {},
    });
    assert.equal(rcLinux, 0);
    assert.equal(fs.existsSync(unitPath), false);
    assert.ok(linuxCalls.some((c) => c[0] === "systemctl" && c.includes("disable")));
    assert.equal(linuxCalls.some((c) => c[0] === "systemctl" && (c.includes("enable") || c.includes("restart"))), false);

    // 3) win32: 应删除计划任务，绝不 /Create
    const winCalls = [];
    const rcWin = await service(cfg, { uninstall: true }, dir, {
      platform: "win32",
      homedir: () => home,
      execFileSync: (cmd, args) => {
        winCalls.push([path.basename(String(cmd)).toLowerCase(), ...args]);
        return "";
      },
      sleep: async () => {},
    });
    assert.equal(rcWin, 0);
    assert.ok(winCalls.some((c) => c[0] === "schtasks" && c.includes("/Delete")));
    assert.equal(winCalls.some((c) => c[0] === "schtasks" && c.includes("/Create")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
