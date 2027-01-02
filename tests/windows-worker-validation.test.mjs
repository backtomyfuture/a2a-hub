import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../src/cli/doctor.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  buildValidatedWorkerSyncEntry,
  discoverLocalWorkers,
  mergeDiscoveredWorkers,
  saveConfigJson,
  saveWorkersJson,
  validateWorkerCommand,
  whichBinary,
} from "../src/core/config.mjs";
import { buildHubBrief } from "../src/core/hub-health.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

function makeVirtualWinFs(filesSet) {
  const norm = (p) => String(p || "").replaceAll("/", "\\").toLowerCase();
  const normalized = new Set([...filesSet].map(norm));
  return {
    statSync(p) {
      if (normalized.has(norm(p))) {
        return { isFile: () => true, size: 128 };
      }
      const err = new Error(`ENOENT: ${p}`);
      err.code = "ENOENT";
      throw err;
    },
    existsSync(p) {
      return normalized.has(norm(p));
    },
    accessSync() {},
  };
}

test("whichBinary (win32): 永不命中无扩展名 sh 脚本，严格按白名单 PATHEXT 解析 .exe / .cmd", () => {
  const piBinDir = "C:\\Users\\f1480\\.pi\\agent\\bin";
  const winFs = makeVirtualWinFs([
    `${piBinDir}\\pi`,
    `${piBinDir}\\pi.cmd`,
    `${piBinDir}\\pi.ps1`,
    `${piBinDir}\\pi-launcher.js`,
    "C:\\tools\\onlysh",
    "C:\\tools\\dual",
    "C:\\tools\\dual.cmd",
    "C:\\tools\\dual.exe",
  ]);
  const env = { Path: `${piBinDir};C:\\tools`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  assert.equal(
    whichBinary("pi", { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
    `${piBinDir}\\pi.cmd`,
    "存在无扩展名 pi 与 pi.cmd 时必须解析为 pi.cmd"
  );
  assert.equal(
    whichBinary("onlysh", { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
    null,
    "仅存在无扩展名 sh 脚本时不得判定为 Windows 可执行"
  );
  assert.equal(
    whichBinary("dual", { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
    "C:\\tools\\dual.exe",
    "同时存在 .exe 与 .cmd 时应按 PATHEXT 优先选择 .exe"
  );
  assert.equal(
    whichBinary(`${piBinDir}\\pi.ps1`, { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
    null,
    "非 PATHEXT 的 .ps1 不得被当成可直接 spawn 的可执行文件"
  );
});

test("validateWorkerCommand & mergeDiscoveredWorkers: 拦截 Windows 无扩展名坏配置并自动修复", () => {
  const piBinDir = "C:\\Users\\f1480\\.pi\\agent\\bin";
  const winFs = makeVirtualWinFs([
    `${piBinDir}\\pi`,
    `${piBinDir}\\pi.cmd`,
    `${piBinDir}\\pi-launcher.js`,
    "C:\\Program Files\\nodejs\\node.exe",
  ]);
  const env = { Path: `${piBinDir};C:\\Program Files\\nodejs`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  const brokenPi = {
    key: "pi",
    name: "My Pi",
    platform: "pi",
    command: `${piBinDir}\\pi -p --mode json {model_args} {thinking_args} {prompt}`,
    cwd: "D:\\Projects\\app",
    default_model: "claude-sonnet-4",
    default_thinking: "high",
    enabled: true,
  };

  const checkBroken = validateWorkerCommand(brokenPi, {
    platform: "win32",
    env,
    homeDir: "C:\\Users\\f1480",
    fsImpl: winFs,
  });
  assert.equal(checkBroken.ok, false);
  assert.equal(checkBroken.blocking, true);
  assert.equal(checkBroken.code, "win32_non_executable_extension");
  assert.equal(checkBroken.suggestedBin, `${piBinDir}\\pi.cmd`);
  assert.ok(checkBroken.reason.includes("不是 Windows 可执行形式"));
  assert.ok(checkBroken.reason.includes("pi.cmd"));

  // node.exe 指向不存在的脚本也应被提前拦截
  const brokenNodeScript = validateWorkerCommand(
    {
      key: "custom",
      command: `"C:\\Program Files\\nodejs\\node.exe" C:\\missing\\launcher.js -p {prompt}`,
    },
    { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }
  );
  assert.equal(brokenNodeScript.ok, false);
  assert.equal(brokenNodeScript.code, "script_not_found");

  // discoverLocalWorkers + mergeDiscoveredWorkers(repairBroken: true) 自动修复坏 command 且保留用户自定义项
  const discovered = discoverLocalWorkers({
    whichFn: (bin) => whichBinary(bin, { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
    homeDir: os.tmpdir(),
    defaultCwd: "C:\\Users\\f1480",
  });
  const piDiscovered = discovered.find((w) => w.key === "pi");
  assert.ok(piDiscovered);
  assert.ok(piDiscovered.command.startsWith(`${piBinDir}\\pi.cmd `));

  const merged = mergeDiscoveredWorkers([brokenPi], discovered, {
    force: false,
    repairBroken: true,
    validateFn: (w) => validateWorkerCommand(w, { platform: "win32", env, homeDir: "C:\\Users\\f1480", fsImpl: winFs }),
  });
  assert.equal(merged.repaired.length, 1);
  assert.equal(merged.repaired[0].key, "pi");
  const repairedPi = merged.workers.find((w) => w.key === "pi");
  assert.ok(repairedPi.command.startsWith(`${piBinDir}\\pi.cmd `), "应将 command 修复为 pi.cmd");
  assert.equal(repairedPi.cwd, "D:\\Projects\\app", "自动修复必须保留用户自定义的 cwd");
  assert.equal(repairedPi.default_model, "claude-sonnet-4", "自动修复必须保留用户自定义的默认模型");
  assert.equal(repairedPi.default_thinking, "high", "自动修复必须保留用户自定义的默认思考等级");

  const checkFixed = validateWorkerCommand(repairedPi, {
    platform: "win32",
    env,
    homeDir: "C:\\Users\\f1480",
    fsImpl: winFs,
  });
  assert.equal(checkFixed.ok, true);
  assert.equal(checkFixed.resolved, `${piBinDir}\\pi.cmd`);
});

test("runDoctor (win32): 提前报出指向无扩展名脚本的 Worker 不可执行", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-doc-win-"));
  try {
    saveConfigJson(tmpDir, { mode: "device", deviceId: "nuc" });
    const piBinDir = "C:\\Users\\f1480\\.pi\\agent\\bin";
    saveWorkersJson(tmpDir, [
      {
        key: "pi",
        name: "Pi Coding Agent",
        platform: "pi",
        command: `${piBinDir}\\pi -p --mode json {prompt}`,
        enabled: true,
      },
    ]);
    const winFs = makeVirtualWinFs([`${piBinDir}\\pi`, `${piBinDir}\\pi.cmd`]);
    const logs = [];
    await runDoctor({
      configDir: tmpDir,
      platform: "win32",
      env: { Path: piBinDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      homeDir: "C:\\Users\\f1480",
      fsImpl: winFs,
      io: { log: (m) => logs.push(m) },
    });
    assert.ok(
      logs.some((l) => l.includes("[WARN]") && l.includes("Worker pi") && l.includes("不是 Windows 可执行形式")),
      `doctor 应提前警告无扩展名脚本不可执行，实际输出:\n${logs.join("\n")}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon -> Hub: 命令不可执行时名录标异常、派单拦截、外部修复自动清除且对非 owner 脱敏 (B2/B3/R5)", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-cmderr-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-cmderr-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "cmderr_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "cmderr_owner_tok" });
    const devReg = await pairTestDevice(owner, { id: "nuc", name: "NUC" });
    saveWorkersJson(devDir, [
      {
        key: "pi",
        name: "Pi Coding Agent",
        platform: "pi",
        command: "C:\\Users\\f1480\\.pi\\agent\\bin\\pi -p --mode json {prompt}",
        enabled: true,
      },
    ]);

    let isBroken = true;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "nuc",
      hubUrl: rt.url,
      token: devReg.token,
      pollTimeoutSec: 1,
      runner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      validateWorker: () =>
        isBroken
          ? { ok: false, blocking: true, reason: "\x1b[31m目标文件存在但不是 Windows 可执行形式（C:\\Users\\f1480\\.pi\\agent\\bin\\pi）\n请运行 ah workers scan 修复\x1b[0m" }
          : { ok: true, blocking: false, resolved: "C:\\Users\\f1480\\.pi\\agent\\bin\\pi.cmd" },
      logger: { log() {}, warn() {}, error() {} },
    });

    await daemon.syncNow();

    // 1) 名录列表：online=false 且暴露已清洗 ANSI/控制字符的 command_error
    const listRes = await owner.listAgents();
    const piAgent = listRes.agents.find((a) => a.id === "nuc--pi");
    assert.ok(piAgent);
    assert.equal(piAgent.online, false, "命令不可执行的 Worker 不得显示为 ONLINE");
    assert.ok(piAgent.command_error.includes("不是 Windows 可执行形式"));
    assert.equal(piAgent.command_error.includes("\x1b"), false, "command_error 不得残留终端转义序列");

    // 2) 全局健康简报：标为不健康并记录 attention_items
    const brief = buildHubBrief({ store: rt.store, broker: rt.broker });
    assert.equal(brief.healthy, false);
    assert.ok(brief.attention_items.some((it) => it.kind === "agent.command_error" && it.agent_id === "nuc--pi"));

    // 3) 派单前直接拦截（HTTP 400 agent_command_invalid），不白等超时
    await assert.rejects(
      () => owner.dispatchTask({ to: "nuc--pi", title: "测试任务", input_text: "hello" }),
      (err) => err?.status === 400 && err?.code === "agent_command_invalid"
    );

    // 4) 外部修好环境（不改 workers.json）后，下次 runOnce 自动复检并清除 command_error、恢复 ONLINE（B3 回归）
    isBroken = false;
    await daemon.runOnce();
    const listAfter = await owner.listAgents();
    const piAfter = listAfter.agents.find((a) => a.id === "nuc--pi");
    assert.equal(piAfter.online, true);
    assert.equal(piAfter.command_error, undefined);

    const dispatched = await owner.dispatchTask({ to: "nuc--pi", title: "修复后派单", input_text: "hello" });
    assert.equal(dispatched.tasks.length, 1);
    assert.equal(dispatched.tasks[0].state, "submitted");

    // 5) 非 owner 角色（如云端 Leader）只能拿到脱敏后的提示，看不到本机路径（R5 回归）
    isBroken = true;
    await daemon.syncNow();
    const leaderReg = await owner.post("/api/v1/agents", { id: "cloud-leader", platform: "muse", name: "Leader", role: "leader" });
    const leader = new GatewayClient(rt.url, { token: leaderReg.token });
    const leaderList = await leader.listAgents();
    const piForLeader = leaderList.agents.find((a) => a.id === "nuc--pi");
    assert.equal(piForLeader.online, false);
    assert.ok(piForLeader.command_error && !piForLeader.command_error.includes("f1480"));
    await assert.rejects(
      () => leader.dispatchTask({ to: "nuc--pi", title: "Leader 派单", input_text: "hi" }),
      (err) => err?.status === 400 && err?.code === "agent_command_invalid" && !String(err.message).includes("f1480")
    );

    // 6) buildValidatedWorkerSyncEntry（B2 共用入口）：未修复坏配置在同步构造时仍保留 command_error
    const piBinDir = "C:\\Users\\f1480\\.pi\\agent\\bin";
    const winFs = makeVirtualWinFs([`${piBinDir}\\pi`, `${piBinDir}\\pi.cmd`]);
    const validatedEntry = buildValidatedWorkerSyncEntry(
      { key: "pi", command: `${piBinDir}\\pi -p {prompt}`, enabled: true },
      { platform: "win32", env: { Path: piBinDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, homeDir: "C:\\Users\\f1480", fsImpl: winFs }
    );
    assert.ok(validatedEntry.metadata?.command_error?.includes("不是 Windows 可执行形式"));
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

function makeVirtualPosixFs(filesSet) {
  const normalized = new Set([...filesSet].map((p) => String(p || "")));
  return {
    statSync(p) {
      if (normalized.has(String(p || ""))) {
        return { isFile: () => true, size: 128 };
      }
      const err = new Error(`ENOENT: ${p}`);
      err.code = "ENOENT";
      throw err;
    },
    existsSync(p) {
      return normalized.has(String(p || ""));
    },
    accessSync() {},
  };
}

test("POSIX 回归 (B1) 与 Windows 边界 (R3/R4/R6): 环境变量前缀、相对 cwd、~、./run.sh 与带点命令名/非白名单后缀", () => {
  // 1) POSIX 手写命令全部正常通过，不误判、不阻断、不被 repairBroken 覆盖（使用纯 POSIX 虚拟文件系统，避免 Windows 盘符冒号切裂 PATH）
  const tmpDir = "/tmp/ah-test-posix-b1";
  const workDir = `${tmpDir}/work`;
  const binDir = `${tmpDir}/bin`;
  const mockClaude = `${binDir}/claude`;
  const mockNode = "/usr/local/bin/node";
  const posixFs = makeVirtualPosixFs([
    mockClaude,
    mockNode,
    `${workDir}/run.sh`,
    `${workDir}/agent.js`,
    `${tmpDir}/home-agent.js`,
  ]);
  const env = { PATH: `${binDir}:/usr/local/bin` };
  const cases = [
    { key: "c1", command: "FOO=1 BAR=2 claude -p {prompt}", cwd: workDir },
    { key: "c2", command: `"${mockNode}" agent.js {prompt}`, cwd: workDir },
    { key: "c3", command: `"${mockNode}" ./agent.js {prompt}`, cwd: workDir },
    { key: "c4", command: `"${mockNode}" ~/home-agent.js {prompt}`, cwd: workDir },
    { key: "c5", command: "./run.sh {prompt}", cwd: workDir },
  ];
  for (const w of cases) {
    const res = validateWorkerCommand(w, { platform: "darwin", env, homeDir: tmpDir, fsImpl: posixFs });
    assert.equal(res.ok, true, `POSIX 合法命令 ${w.command} 不得误判失败，实际: ${JSON.stringify(res)}`);
    assert.equal(res.blocking, false);
  }

  // POSIX 下即使某条自定义命令 not_found，也不得设 blocking=true 或被 repairBroken 覆盖
  const customMissing = { key: "claude", command: "my-shell-fn -p {prompt}", cwd: workDir, enabled: true };
  const checkPosixMissing = validateWorkerCommand(customMissing, { platform: "darwin", env, homeDir: tmpDir, fsImpl: posixFs });
  assert.equal(checkPosixMissing.ok, false);
  assert.equal(checkPosixMissing.blocking, false, "POSIX not_found 不得阻断或覆盖手写命令");
  const mergedPosix = mergeDiscoveredWorkers(
    [customMissing],
    [{ key: "claude", command: `${mockClaude} -p {prompt}` }],
    {
      repairBroken: true,
      validateFn: (w) => validateWorkerCommand(w, { platform: "darwin", env, homeDir: tmpDir, fsImpl: posixFs }),
    }
  );
  assert.equal(mergedPosix.repaired.length, 0);
  assert.equal(mergedPosix.workers[0].command, "my-shell-fn -p {prompt}");

  // 2) Windows 带点命令名（python3.11）、非白名单 PATHEXT（.VBS/.JS）与带空格路径（R3/R4）
  const winFs = makeVirtualWinFs([
    "C:\\Program Files\\Python\\python3.11.exe",
    "C:\\tools\\scriptonly.js",
    "C:\\tools\\scriptonly.vbs",
    "C:\\My Tools\\pi.cmd",
  ]);
  const winEnv = {
    Path: "C:\\Program Files\\Python;C:\\tools;C:\\My Tools",
    PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSH",
  };
  assert.equal(
    whichBinary("python3.11", { platform: "win32", env: winEnv, homeDir: "C:\\Users\\u", fsImpl: winFs }),
    "C:\\Program Files\\Python\\python3.11.exe",
    "含点命令名 python3.11 应继续追加 .exe 命中"
  );
  assert.equal(
    whichBinary("scriptonly", { platform: "win32", env: winEnv, homeDir: "C:\\Users\\u", fsImpl: winFs }),
    null,
    "仅存在 .js / .vbs 时不得判为可直接 spawn"
  );
  assert.equal(
    whichBinary("pi", { platform: "win32", env: winEnv, homeDir: "C:\\Users\\u", fsImpl: winFs }),
    "C:\\My Tools\\pi.cmd",
    "带空格目录中的 .cmd 应正常命中"
  );

  // 3) R6：repairBroken 修复 command 时应同步清理残留的旧 resume_command
  const brokenWithResume = {
    key: "pi",
    command: "C:\\My Tools\\pi -p {prompt}",
    resume_command: "C:\\My Tools\\pi --resume {session} {prompt}",
    enabled: true,
  };
  const repairedRes = mergeDiscoveredWorkers(
    [brokenWithResume],
    [{ key: "pi", command: '"C:\\My Tools\\pi.cmd" -p {prompt}', resume_command: "" }],
    {
      repairBroken: true,
      validateFn: () => ({ ok: false, blocking: true, code: "win32_non_executable_extension" }),
    }
  );
  assert.equal(repairedRes.repaired.length, 1);
  assert.equal(repairedRes.workers[0].resume_command, "", "修复后应清理无新模板的旧 resume_command");
});
