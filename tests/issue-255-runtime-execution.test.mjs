import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { controlKeysIn, EXEC_CONTROL_KEYS, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  NODE_ENV_FIELD_SPECS,
  patchNodeAppEnv,
  REMOTE_EDITABLE_ENV_KEYS,
  resolveNativeClaudeEnabled,
  resolveNativeCodexEnabled,
} from "../src/core/node-config.mjs";
import { buildSpawnSpec, runDetachedCommand } from "../src/core/proc.mjs";
import { normalizeSteerResultEntry, normalizeSteerResultReason, sanitizeStrictProgress } from "../src/core/receipt.mjs";
import {
  ACTUAL_EXECUTION_MODES,
  ACTUAL_STEER_MODES,
  createOneShotCliAdapter,
  createT3McpAdapter,
  createWarmPoolAdapter,
  EXECUTION_PHASES,
  normalizeActualExecutionMode,
  normalizeActualSteerMode,
  startExecution,
} from "../src/core/runtime-execution.mjs";
import { killEntryProcess } from "../src/core/worker-transport.mjs";

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mkTmp(prefix = "ah-255-pr6a-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDirs(dirs) {
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function createFakeChild({ pid = 99999, exitCode = null, signalCode = null } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = exitCode;
  child.signalCode = signalCode;
  child.killed = false;
  child.killCalls = [];
  child.kill = (sig) => {
    child.killed = true;
    child.killCalls.push(sig);
    return true;
  };
  return child;
}

test("PR6-A 1: 执行阶段常量与白名单归一化严格收口", () => {
  assert.deepEqual(EXECUTION_PHASES, {
    STARTING: "starting",
    RUNNING: "running",
    SETTLING: "settling",
    ENDED: "ended",
  });
  assert.deepEqual(
    [...ACTUAL_EXECUTION_MODES],
    ["cold_cli", "warm_pool", "t3_mcp", "codex_app_server", "claude_stream"]
  );
  assert.deepEqual([...ACTUAL_STEER_MODES], ["none", "restart", "native"]);

  assert.equal(normalizeActualExecutionMode("T3_MCP"), "t3_mcp");
  assert.equal(normalizeActualExecutionMode("codex_app_server"), "codex_app_server");
  assert.equal(normalizeActualExecutionMode("claude_stream"), "claude_stream");
  assert.equal(normalizeActualExecutionMode("warm_pool"), "warm_pool");
  assert.equal(normalizeActualExecutionMode("/usr/bin/node --secret=1"), "cold_cli");
  assert.equal(normalizeActualExecutionMode({ toString: () => "t3_mcp" }), "cold_cli");
  assert.equal(normalizeActualExecutionMode("unknown_mode", "warm_pool"), "warm_pool");
  assert.equal(normalizeActualExecutionMode("unknown_mode", "invalid_fallback"), "cold_cli");

  assert.equal(normalizeActualSteerMode("NATIVE"), "native");
  assert.equal(normalizeActualSteerMode("restart"), "restart");
  assert.equal(normalizeActualSteerMode("raw_pipe_ok"), "none");
  assert.equal(normalizeActualSteerMode(null, "restart"), "restart");
  assert.equal(normalizeActualSteerMode("bad", "bad_fb"), "none");

  assert.equal(normalizeSteerResultReason("fallback_to_cold"), "fallback_to_cold");
  assert.deepEqual(
    normalizeSteerResultEntry({ steer_id: "s_fb", status: "failed", reason: "fallback_to_cold" }),
    { steer_id: "s_fb", status: "failed", reason: "fallback_to_cold" }
  );
});

test("PR6-A 2: 双纠偏（同 steer_id 去重仅执行 1 次 + 不同 steer_id 串行 FIFO）、禁写管道冒充 steered 与脱敏", async () => {
  const doneGate = deferred();
  const events = [];
  const firstSteerGate = deferred();
  const secondSteerGate = deferred();
  let steerCallCount = 0;

  const exec = startExecution({
    taskId: "tsk_dual_steer",
    mode: "t3_mcp",
    steerMode: "native",
    adapter: {
      start(ctrl) {
        ctrl.markBusinessSendAttempted();
        return doneGate.promise;
      },
      async steer(text, { steerId }) {
        steerCallCount += 1;
        events.push(`start:${steerId}:${text}`);
        if (steerId === "s1") {
          await firstSteerGate.promise;
          events.push(`end:${steerId}`);
          return { delivered: true, status: "steered", via: "native", rawRpc: { secret: "sk-proj-secret" } };
        }
        if (steerId === "s2") {
          await secondSteerGate.promise;
          events.push(`end:${steerId}`);
          return { delivered: true, status: "queued", via: "queued", runId: "run_2" };
        }
        if (steerId === "s_pipe_only") {
          // 模拟只写完 stdin 管道但无底层确认状态：严禁上报 steered
          return { delivered: true, protocol: "ndjson-stdio" };
        }
        if (steerId === "s_throw_secret") {
          const err = new Error("RPC failed at /Users/alice/.secret token=ah_123456 HOME=/Users/alice");
          err.code = "RAW_RPC_PATH_LEAK";
          throw err;
        }
        return { delivered: false, status: "failed", reason: "/Users/alice/private.env sk-abc123" };
      },
    },
  });

  assert.equal(exec.getPhase(), "running");
  assert.equal(exec.hasAttemptedBusinessSend(), true);

  // 同 steer_id 并发双发 -> 仅执行 1 次并复用同一结果
  const p1a = exec.steer("first instruction", { steerId: "s1" });
  const p1b = exec.steer("first instruction duplicate", { steerId: "s1" });
  // 不同 steer_id -> 严格串行 FIFO（s1 未完成前 s2 不进入 adapter.steer）
  const p2 = exec.steer("second instruction", { steerId: "s2" });

  await Promise.resolve();
  assert.deepEqual(events, ["start:s1:first instruction"]);
  assert.equal(steerCallCount, 1);

  firstSteerGate.resolve();
  const [r1a, r1b] = await Promise.all([p1a, p1b]);
  assert.deepEqual(r1a, { delivered: true, status: "steered", via: "native" });
  assert.deepEqual(r1b, r1a);

  await waitFor(() => events.includes("start:s2:second instruction"), { label: "s2 start" });
  assert.deepEqual(events, ["start:s1:first instruction", "end:s1", "start:s2:second instruction"]);

  secondSteerGate.resolve();
  const r2 = await p2;
  assert.deepEqual(r2, { delivered: true, status: "queued", via: "queued", runId: "run_2" });
  assert.equal(steerCallCount, 2);

  // 裸写管道成功不得上报 steered
  const rPipe = await exec.steer("pipe write", { steerId: "s_pipe_only" });
  assert.deepEqual(rPipe, { delivered: false, status: "unknown", reason: "steer_unconfirmed" });

  // 拒绝文案绝不携带原始 RPC、本机路径、凭据或环境变量
  const rSecret = await exec.steer("bad err", { steerId: "s_throw_secret" });
  assert.equal(rSecret.delivered, false);
  assert.equal(rSecret.status, "unknown");
  assert.equal(rSecret.reason, "unknown");
  assert.equal(JSON.stringify(rSecret).includes("/Users/"), false);
  assert.equal(JSON.stringify(rSecret).includes("ah_"), false);
  assert.equal(JSON.stringify(rSecret).includes("HOME"), false);

  const rBadReason = await exec.steer("bad reason", { steerId: "s_bad_reason" });
  assert.deepEqual(rBadReason, { delivered: false, status: "failed", reason: "steer_failed" });

  doneGate.resolve({ code: 0, stdout: "ok", stderr: "", sessionId: "sess_1", runId: "run_1", actualModel: "m1", timedOut: false });
  const finalRes = await exec.result;
  assert.equal(finalRes.code, 0);
  assert.equal(exec.getPhase(), "ended");
});

test("PR6-A 3: 早到取消阻止业务进程启动（spawn=0）且 interrupt 严格幂等", async () => {
  const guardGate = deferred();
  let spawnCount = 0;
  let interruptCalls = 0;

  const exec = startExecution({
    taskId: "tsk_early_cancel",
    mode: "cold_cli",
    steerMode: "none",
    adapter: createOneShotCliAdapter({
      command: "echo should_not_run",
      confirmReplayGuard: async () => {
        await guardGate.promise;
      },
      runner: async () => {
        spawnCount += 1;
        return { code: 0, stdout: "ran", stderr: "" };
      },
      interrupt: undefined,
    }),
  });

  // 仍在 starting 且未发送业务
  assert.equal(exec.getPhase(), "starting");
  assert.equal(exec.hasAttemptedBusinessSend(), false);

  // 并发调用 interrupt 严格复用同一 Promise
  const i1 = exec.interrupt("canceled");
  const i2 = exec.interrupt("canceled_again");
  assert.equal(i1, i2);
  assert.equal(exec.isInterrupted(), true);

  guardGate.resolve();
  const [ir1, res] = await Promise.all([i1, exec.result]);
  assert.equal(ir1.interrupted, true);
  assert.equal(ir1.earlyCanceled, true);
  assert.equal(res.code, null);
  assert.equal(spawnCount, 0, "早到取消必须阻止业务进程启动");
  assert.equal(exec.hasAttemptedBusinessSend(), false);
  assert.equal(exec.getPhase(), "ended");

  // 外部 signal 预先中止：同步启动也不得拉起进程
  const preAbort = new AbortController();
  preAbort.abort(new Error("canceled"));
  let preSpawn = 0;
  const execPre = startExecution({
    taskId: "tsk_pre_abort",
    mode: "cold_cli",
    signal: preAbort.signal,
    adapter: createOneShotCliAdapter({
      command: "echo never",
      runner: async () => {
        preSpawn += 1;
        return { code: 0, stdout: "bad", stderr: "" };
      },
    }),
  });
  const preRes = await execPre.result;
  assert.equal(preRes.code, null);
  assert.equal(preSpawn, 0);

  // 验证自定义适配器早到取消标记 early=true
  let adapterEarlyFlag = null;
  const execCustom = startExecution({
    taskId: "tsk_custom_early",
    mode: "t3_mcp",
    steerMode: "native",
    adapter: {
      start() {
        return deferred().promise;
      },
      interrupt(_r, meta) {
        interruptCalls += 1;
        adapterEarlyFlag = meta?.early;
      },
    },
  });
  const [ci1, ci2] = await Promise.all([execCustom.interrupt("canceled"), execCustom.interrupt("canceled")]);
  assert.equal(ci1, ci2);
  assert.equal(interruptCalls, 1);
  assert.equal(adapterEarlyFlag, true);
});

test("PR6-A 4: settling 关门与在途 steer 屏障竞态、迟到 steer 返回 too_late、发送后禁止切换模式", async () => {
  const inflightGate = deferred();
  const runGate = deferred();
  let adapterSteerCalls = 0;

  const exec = startExecution({
    taskId: "tsk_settling_race",
    mode: "t3_mcp",
    steerMode: "native",
    steerGraceMs: 500,
    adapter: {
      start(ctrl) {
        ctrl.markBusinessSendAttempted();
        return runGate.promise;
      },
      async steer(_text, { steerId }) {
        adapterSteerCalls += 1;
        if (steerId === "s_inflight") {
          await inflightGate.promise;
          return { delivered: true, status: "steered", via: "native" };
        }
        return { delivered: true, status: "steered", via: "native" };
      },
    },
  });

  // 业务已尝试发送 -> 严禁切换模式
  assert.throws(
    () => exec.transitionModeBeforeSend("cold_cli", "none", "fallback_to_cold"),
    (err) => err?.code === "mode_transition_forbidden"
  );

  // 发起在途纠偏
  const inflightSteerPromise = exec.steer("in flight", { steerId: "s_inflight" });
  assert.equal(adapterSteerCalls, 1);

  // 同步关门并开始等待在途纠偏
  const closePromise = exec.closeSteerWindow({ graceMs: 500 });
  assert.equal(exec.getPhase(), "settling");

  // 关门后迟到纠偏必须立刻返回 too_late，绝不发底层 RPC
  const lateSteerRes = await exec.steer("too late", { steerId: "s_late" });
  assert.deepEqual(lateSteerRes, { delivered: false, status: "too_late", reason: "too_late" });
  assert.equal(adapterSteerCalls, 1);

  // settling 阶段同样禁止切换模式
  assert.throws(
    () => exec.transitionModeBeforeSend("cold_cli", "none", "fallback_to_cold"),
    (err) => err?.code === "mode_transition_forbidden"
  );

  // 放行在途纠偏 -> closeSteerWindow 完成
  inflightGate.resolve();
  const [inflightRes, closeRes] = await Promise.all([inflightSteerPromise, closePromise]);
  assert.deepEqual(inflightRes, { delivered: true, status: "steered", via: "native" });
  assert.deepEqual(closeRes, { closed: true, timedOut: false, inFlightRemaining: 0 });

  runGate.resolve({ code: 0, stdout: "done", stderr: "" });
  await exec.result;
  assert.equal(exec.getPhase(), "ended");
  assert.equal(adapterSteerCalls, 1);
});

test("PR6-A 5: 启动前降级逐条确定性结算排队纠偏（warm_pool 跳过 & t3_mcp 401 未启动），绝不挂死或误转重启", async () => {
  // 5a: startExecution 直接测试 starting 阶段排队 + transitionModeBeforeSend
  const modeChanges = [];
  const startGate = deferred();
  const execDirect = startExecution({
    taskId: "tsk_pre_downgrade",
    mode: "codex_app_server",
    steerMode: "native",
    onModeChange: (ev) => modeChanges.push(ev),
    adapter: {
      start() {
        return startGate.promise;
      },
      steer() {
        throw new Error("should never call old native handle after fallback");
      },
    },
  });

  const q1 = execDirect.steer("queued 1", { steerId: "sq1" });
  const q2 = execDirect.steer("queued 2", { steerId: "sq2" });
  const q1Dup = execDirect.steer("queued 1 dup", { steerId: "sq1" });
  assert.equal(q1, q1Dup);

  const tr = execDirect.transitionModeBeforeSend("cold_cli", "none", "fallback_to_cold");
  assert.equal(tr.executionMode, "cold_cli");
  assert.equal(tr.actualSteerMode, "none");
  assert.equal(tr.settledSteers, 2);

  const [res1, res2, res1Dup] = await Promise.all([q1, q2, q1Dup]);
  assert.deepEqual(res1, { delivered: false, status: "failed", reason: "fallback_to_cold" });
  assert.deepEqual(res2, { delivered: false, status: "failed", reason: "fallback_to_cold" });
  assert.deepEqual(res1Dup, res1);
  assert.equal(modeChanges.length, 1);
  assert.equal(modeChanges[0].executionMode, "cold_cli");
  assert.equal(modeChanges[0].actualSteerMode, "none");

  startGate.resolve({ code: 0, stdout: "", stderr: "" });
  await execDirect.result;

  // 5b: createWarmPoolAdapter 启动前跳过降级 -> 排队纠偏确定性结算
  const warmGate = deferred();
  const warmExec = startExecution({
    taskId: "tsk_warm_skip",
    mode: "warm_pool",
    steerMode: "native",
    adapter: createWarmPoolAdapter({
      taskId: "tsk_warm_skip",
      coldSteerMode: "restart",
      warmPool: {
        execute: async () => {
          await warmGate.promise;
          return { fallbackToCold: true, reason: "warm_pool_saturated" };
        },
        steerActiveTask: () => {
          throw new Error("should not steer destroyed warm entry");
        },
      },
    }),
  });
  const wq = warmExec.steer("warm queued", { steerId: "wq1" });
  warmGate.resolve();
  const [wqRes, warmRes] = await Promise.all([wq, warmExec.result]);
  assert.deepEqual(wqRes, { delivered: false, status: "failed", reason: "fallback_to_cold" });
  assert.equal(warmRes.fallbackToCold, true);
  assert.equal(warmExec.getActualMode(), "cold_cli");
  assert.equal(warmExec.getActualSteerMode(), "restart");

  // 5c: createT3McpAdapter 在未 launched 时返回 401 -> 排队纠偏结算为 fallback_to_cold
  const t3Gate = deferred();
  const t3Transport = {
    activeThreadId: "",
    launched: false,
    async executeTask({ onSessionId }) {
      // 模拟 resume 场景先设置 activeThreadId，但尚未 launched 就收到 401
      this.activeThreadId = "thr_old";
      onSessionId?.("thr_old");
      await t3Gate.promise;
      const err = new Error("unauthorized");
      err.code = "t3_mcp_unauthorized";
      throw err;
    },
    async steer() {
      throw new Error("should not send steer before t3 launched");
    },
    async interrupt() {},
  };
  const t3Exec = startExecution({
    taskId: "tsk_t3_401",
    mode: "t3_mcp",
    steerMode: "native",
    adapter: createT3McpAdapter({ transport: t3Transport, steerMode: "native" }),
  });
  const tq = t3Exec.steer("t3 queued", { steerId: "tq1" });
  t3Gate.resolve();
  const tqRes = await tq;
  assert.deepEqual(tqRes, { delivered: false, status: "failed", reason: "fallback_to_cold" });
  await assert.rejects(() => t3Exec.result, (err) => err?.code === "t3_mcp_unauthorized");
  assert.equal(t3Exec.getActualMode(), "cold_cli");
  assert.equal(t3Exec.getActualSteerMode(), "none");
});

test("PR6-A 6: 进程树清理（SIGTERM 升级 SIGKILL）、清理失败不谎称已停、Windows shim 与已退出 PID 防误杀", async (t) => {
  const dirs = [];
  t.after(() => cleanupDirs(dirs));

  // 6a: Windows 已退出 PID 绝不调 taskkill 或 child.kill
  const exitedWinChild = createFakeChild({ pid: 42424, exitCode: 0 });
  let taskkillCalls = 0;
  const mockExecFile = () => {
    taskkillCalls += 1;
  };
  assert.equal(
    killEntryProcess(exitedWinChild, "SIGKILL", { exited: false, platform: "win32", execFileFn: mockExecFile }),
    false
  );
  assert.equal(taskkillCalls, 0);
  assert.deepEqual(exitedWinChild.killCalls, []);

  // Windows 存活 PID 走 taskkill /T /F；startExecution 中已退出 PID 不误杀
  const winExec = startExecution({
    taskId: "tsk_win_exited",
    mode: "cold_cli",
    platform: "win32",
    execFileFn: mockExecFile,
    interruptGraceMs: 30,
    killConfirmMs: 50,
    adapter: {
      start(ctrl) {
        ctrl.markBusinessSendAttempted();
        ctrl.attachChild(exitedWinChild, { owned: true });
        return deferred().promise;
      },
      interrupt() {},
    },
  });
  await winExec.interrupt("canceled");
  assert.equal(taskkillCalls, 0);
  assert.deepEqual(exitedWinChild.killCalls, []);

  // 6b: 验证 buildSpawnSpec 对 Windows Node .cmd shim 的安全解包（shell: false）
  const shimDir = mkTmp("ah-win-shim-");
  dirs.push(shimDir);
  const entryPath = path.join(shimDir, "cli-entry.js");
  fs.writeFileSync(entryPath, "console.log('ok');\n", "utf8");
  const cmdShimPath = path.join(shimDir, "fake-cli.cmd");
  fs.writeFileSync(
    cmdShimPath,
    [
      "@echo off",
      'SET "node=node"',
      '"%node%" "%~dp0cli-entry.js" %*',
      "EXIT /B %ERRORLEVEL%",
      "",
    ].join("\r\n"),
    "utf8"
  );
  const winSpec = buildSpawnSpec(`"${cmdShimPath}" --flag "hello world"`, {
    cwd: shimDir,
    platform: "win32",
    env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    fsImpl: fs,
  });
  assert.equal(winSpec.options.shell, false, "Node .cmd shim 必须绕过 cmd.exe 直跑");
  assert.deepEqual(winSpec.args, [entryPath, "--flag", "hello world"]);

  // 6c: 远端中止抛出带路径/凭据的错误时，cleanupFailed=true 且日志绝不泄露敏感信息或谎称已停止
  const warns = [];
  const failExec = startExecution({
    taskId: "tsk_cleanup_fail",
    mode: "t3_mcp",
    steerMode: "native",
    logger: { warn: (msg) => warns.push(String(msg)) },
    interruptGraceMs: 40,
    adapter: {
      start(ctrl) {
        ctrl.markBusinessSendAttempted();
        return deferred().promise;
      },
      async interrupt() {
        const err = new Error("DELETE /Users/alice/secret token=sk-secret-123");
        err.code = "t3_mcp_server_offline";
        throw err;
      },
    },
  });
  const failInterrupt = await failExec.interrupt("canceled");
  assert.equal(failInterrupt.cleanupFailed, true);
  assert.ok(warns.length >= 1);
  const joinedWarns = warns.join("\n");
  assert.doesNotMatch(joinedWarns, /\/Users\/alice|sk-secret-123|已停止/);

  // 6d: POSIX 真子进程忽略 SIGTERM -> 升级 SIGKILL 清理整组并确认进程关闭后才 resolve
  if (process.platform !== "win32") {
    const tmpDir = mkTmp("ah-proc-tree-");
    dirs.push(tmpDir);
    const pidFile = path.join(tmpDir, "grandchild.pid");
    const killerScript = path.join(tmpDir, "stubborn.mjs");
    fs.writeFileSync(
      killerScript,
      [
        `import { spawn } from "node:child_process";`,
        `import fs from "node:fs";`,
        `process.on("SIGTERM", () => {});`,
        `const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
        `console.log(JSON.stringify({ type: "ready", pid: gc.pid }));`,
        `setInterval(() => {}, 1000);`,
        "",
      ].join("\n"),
      "utf8"
    );

    let childRef = null;
    let exitedBeforeInterruptResolved = false;
    const treeExec = startExecution({
      taskId: "tsk_proc_tree",
      mode: "cold_cli",
      interruptGraceMs: 120,
      killConfirmMs: 600,
      adapter: createOneShotCliAdapter({
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(killerScript)}`,
        cwd: tmpDir,
        timeoutSec: 30,
        runner: runDetachedCommand,
        onSpawn: (c) => {
          childRef = c;
          c.once("close", () => {
            exitedBeforeInterruptResolved = true;
          });
        },
      }),
    });
    await waitFor(() => fs.existsSync(pidFile), { label: "grandchild pid file" });
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(grandchildPid > 0);

    const ir = await treeExec.interrupt("canceled");
    const trRes = await treeExec.result;
    assert.equal(ir.interrupted, true);
    assert.equal(ir.cleanupFailed, false);
    assert.equal(exitedBeforeInterruptResolved, true, "interrupt 必须在子进程关闭后才 resolve");
    assert.ok(childRef?.exitCode !== null || childRef?.signalCode !== null);
    assert.equal(trRes.code, null);
    // 确认孙进程也已被同组清理
    await waitFor(
      () => {
        try {
          process.kill(grandchildPid, 0);
          return false;
        } catch (err) {
          return err?.code === "ESRCH";
        }
      },
      { label: "grandchild exited" }
    );
  }
});

test("PR6-A 7: AH_NATIVE_CODEX / AH_NATIVE_CLAUDE 热更新仅影响下一轮、remoteEditable=false 远程拒改、EXEC_CONTROL_KEYS 拦截", async (t) => {
  const dirs = [];
  let rt = null;
  let daemon = null;
  t.after(async () => {
    if (daemon) await daemon.stop({ graceMs: 500 }).catch(() => {});
    if (rt) await rt.stop().catch(() => {});
    cleanupDirs(dirs);
  });

  // 7a: node-config 登记与默认值
  assert.deepEqual(NODE_ENV_FIELD_SPECS.AH_NATIVE_CODEX, {
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: [],
  });
  assert.deepEqual(NODE_ENV_FIELD_SPECS.AH_NATIVE_CLAUDE, {
    reload: "hot",
    remoteEditable: false,
    sensitive: false,
    aliases: [],
  });
  assert.equal(REMOTE_EDITABLE_ENV_KEYS.has("AH_NATIVE_CODEX"), false);
  assert.equal(REMOTE_EDITABLE_ENV_KEYS.has("AH_NATIVE_CLAUDE"), false);
  assert.equal(resolveNativeCodexEnabled({}), true);
  assert.equal(resolveNativeClaudeEnabled({}), true);
  assert.equal(resolveNativeCodexEnabled({ AH_NATIVE_CODEX: "0" }), false);
  assert.equal(resolveNativeClaudeEnabled({ AH_NATIVE_CLAUDE: "false" }), false);

  const cfgDir = mkTmp("ah-native-env-");
  dirs.push(cfgDir);

  // 远程修改必须拒绝且零落盘
  assert.throws(
    () => patchNodeAppEnv(cfgDir, { AH_NATIVE_CODEX: "0" }, { source: "remote", processEnv: {} }),
    (err) => err?.code === "remote_env_key_forbidden"
  );
  assert.throws(
    () => patchNodeAppEnv(cfgDir, { AH_NATIVE_CLAUDE: "0" }, { source: "remote", processEnv: {} }),
    (err) => err?.code === "remote_env_key_forbidden"
  );
  assert.equal(fs.existsSync(path.join(cfgDir, "app.env")), false);

  // 非法布尔值零落盘拒绝
  assert.throws(
    () => patchNodeAppEnv(cfgDir, { AH_NATIVE_CODEX: "maybe" }, { source: "local", processEnv: {} }),
    (err) => err?.code === "invalid_env_value"
  );
  assert.equal(fs.existsSync(path.join(cfgDir, "app.env")), false);

  // 本机热更新分类准确（无需重启）
  const localPatch = patchNodeAppEnv(cfgDir, { AH_NATIVE_CODEX: "0" }, { source: "local", processEnv: {} });
  assert.equal(localPatch.ok, true);
  assert.equal(localPatch.restart_required, false);
  assert.equal(localPatch.hot_reloadable, true);
  assert.deepEqual(localPatch.hot_reloaded_keys, ["AH_NATIVE_CODEX"]);

  // 7b: EXEC_CONTROL_KEYS 覆盖全部传输控制键
  for (const key of [
    "native_transport",
    "transport_mode",
    "warm_protocol",
    "warm_command",
    "steer_mode",
    "native_steer",
  ]) {
    assert.equal(EXEC_CONTROL_KEYS.has(key), true, `EXEC_CONTROL_KEYS 缺少 ${key}`);
    assert.deepEqual(controlKeysIn({ nested: { [key]: "override" } }), [`nested.${key}`]);
  }

  // 7c: DeviceDaemon 热刷新 + Hub HTTP 400 拦截 + progress.execution_mode/actual_steer_mode 白名单透出 + 同 context 串行与跨任务并发 + 进程退出后才释放工作区锁
  const hubDir = mkTmp("ah-pr6a-hub-");
  const devDir = mkTmp("ah-pr6a-dev-");
  const wsDir = mkTmp("ah-pr6a-ws-");
  dirs.push(hubDir, devDir, wsDir);
  rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr6a_owner_tok" },
    withDeviceDaemon: false,
    logger: silentLogger,
  });

  const owner = new GatewayClient(rt.url, { token: "pr6a_owner_tok" });
  const devReg = await pairTestDevice(owner, { id: "dev-pr6a", name: "Dev PR6A", max_concurrent: 3 });

  // Hub 拒绝任务参数夹带新增传输控制键
  for (const badKey of ["native_transport", "transport_mode", "warm_protocol", "steer_mode", "warm_command", "native_steer"]) {
    await assert.rejects(
      () =>
        owner.post("/api/v1/tasks", {
          to: "dev-pr6a--coder",
          input_text: "attempt override",
          params: { [badKey]: "evil" },
        }),
      (err) => err?.status === 400
    );
  }

  // 测试 DeviceDaemon 端到端行为
  saveWorkersJson(devDir, [
    {
      key: "coder",
      name: "Coder",
      platform: "cli",
      command: "fake-cli run",
      resume_command: "fake-cli resume {session}",
      cwd: wsDir,
      workspace_root: wsDir,
      approval_policy: "never",
      timeout_sec: 30,
    },
  ]);

  const timeline = [];
  const taskGates = new Map();
  let inFlightNow = 0;
  let maxConcurrentSeen = 0;
  const startedOrder = [];
  const finishedOrder = [];
  const daemonClient = new GatewayClient(rt.url, { token: devReg.token });
  daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-pr6a",
    hubUrl: rt.url,
    token: devReg.token,
    heartbeatIntervalMs: 40,
    pollTimeoutSec: 1,
    maxConcurrent: 3,
    homeDir: devDir,
    env: {},
    logger: silentLogger,
    validateWorker: null,
    runner: async (_cmd, _stdin, _timeoutSec, _cwd, env, opts = {}) => {
      const tid = env?.AH_TASK_ID || "";
      startedOrder.push(tid);
      inFlightNow += 1;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, inFlightNow);
      const fakeChild = createFakeChild({ pid: 70000 + startedOrder.length });
      opts.onSpawn?.(fakeChild);
      let g = taskGates.get(tid);
      if (!g) {
        g = deferred();
        taskGates.set(tid, g);
      }
      const onAbort = () => {
        setTimeout(() => {
          fakeChild.exitCode = null;
          fakeChild.signalCode = "SIGTERM";
          timeline.push(`child_exited:${tid}`);
          fakeChild.emit("close", null, "SIGTERM");
          g.resolve({ code: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "aborted" });
        }, 35);
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const r = await g.promise;
      opts.signal?.removeEventListener("abort", onAbort);
      if (fakeChild.exitCode === null && fakeChild.signalCode === null) {
        fakeChild.exitCode = r.code ?? 0;
        timeline.push(`child_exited:${tid}`);
        fakeChild.emit("close", r.code ?? 0, null);
      }
      inFlightNow -= 1;
      finishedOrder.push(tid);
      return r;
    },
  });

  // 确认默认开启，且热更新仅影响下一次任务启动
  assert.equal(daemon.nativeCodexEnabled, true);
  assert.equal(daemon.nativeClaudeEnabled, true);

  // 包裹 workspaceLocks.acquire 观测解锁必须晚于 child_exited
  const origAcquire = daemon.workspaceLocks.acquire.bind(daemon.workspaceLocks);
  daemon.workspaceLocks.acquire = async (dir, opts) => {
    const release = await origAcquire(dir, opts);
    return () => {
      timeline.push(`lock_released:${path.basename(dir)}`);
      release();
    };
  };

  await daemon.syncNow();
  // 1) 同 context 串行 + 不同任务并发隔离
  const tA1 = (await owner.dispatchTask({ to: "dev-pr6a--coder", context_id: "ctx_ser", input_text: "A1" })).tasks[0];
  const tA2 = (await owner.dispatchTask({ to: "dev-pr6a--coder", context_id: "ctx_ser", input_text: "A2" })).tasks[0];
  const tB1 = (await owner.dispatchTask({ to: "dev-pr6a--coder", context_id: "ctx_par", input_text: "B1" })).tasks[0];
  // 预创建 gate 便于精准放行
  taskGates.set(tA1.id, deferred());
  taskGates.set(tA2.id, deferred());
  taskGates.set(tB1.id, deferred());

  await daemon.runOnce();
  await waitFor(
    () => startedOrder.includes(tA1.id) && startedOrder.includes(tB1.id),
    { label: "A1 and B1 running concurrently" }
  );
  assert.equal(maxConcurrentSeen, 2, "不同 context 任务必须并发执行");
  assert.equal(startedOrder.includes(tA2.id), false, "同 context 任务必须串行等待 A1");

  // 等待至少一次心跳透出 execution_mode / actual_steer_mode 且不含路径/凭据
  await waitFor(() => {
    const p = rt.store.getTask(tA1.id)?.progress || {};
    return Boolean(p.execution_mode && p.actual_steer_mode);
  }, { label: "heartbeat progress execution_mode" });
  const progA1 = rt.store.getTask(tA1.id).progress;
  assert.equal(progA1.execution_mode, "cold_cli");
  assert.equal(progA1.actual_steer_mode, "restart");
  assert.equal(JSON.stringify(progA1).includes(devDir), false);
  assert.equal(JSON.stringify(progA1).includes("pr6a_owner_tok"), false);
  // sanitizeStrictProgress 不受影响
  assert.deepEqual(sanitizeStrictProgress("progress", { stage: "tool_use", detail: "secret" }), {
    stage: "tool_use",
    detail: "tool_use",
  });

  // 运行中热改 app.env：不影响已启动的 A1，但下一次刷新生效为 false
  patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "0", AH_NATIVE_CLAUDE: "0" }, { source: "local", processEnv: {} });
  taskGates.get(tA1.id).resolve({ code: 0, stdout: JSON.stringify({ result: "A1 ok", session_id: "sA" }), stderr: "" });
  await waitFor(() => !daemon._activeTasks.has(tA1.id), { label: "A1 finished" });
  await daemon.runOnce();
  await waitFor(() => startedOrder.includes(tA2.id), { label: "A2 started after A1" });
  assert.equal(daemon.nativeCodexEnabled, false, "A2 启动时应已热加载 AH_NATIVE_CODEX=0");
  assert.equal(daemon.nativeClaudeEnabled, false, "A2 启动时应已热加载 AH_NATIVE_CLAUDE=0");
  assert.ok(finishedOrder.includes(tA1.id));

  taskGates.get(tA2.id).resolve({ code: 0, stdout: JSON.stringify({ result: "A2 ok", session_id: "sA" }), stderr: "" });
  taskGates.get(tB1.id).resolve({ code: 0, stdout: JSON.stringify({ result: "B1 ok", session_id: "sB" }), stderr: "" });
  await Promise.all([...daemon._activeTasks.values()]);

  // 2) 验证取消时必须等子进程确认退出后再释放工作区锁
  timeline.length = 0;
  const subWs = path.join(wsDir, "repo-lock");
  fs.mkdirSync(subWs, { recursive: true });
  await daemon.syncNow();
  const tCancel = (
    await owner.dispatchTask({
      to: "dev-pr6a--coder",
      context_id: "ctx_cancel_lock",
      workspace: "repo-lock",
      input_text: "long running",
    })
  ).tasks[0];
  taskGates.set(tCancel.id, deferred());
  await daemon.runOnce();
  await waitFor(() => startedOrder.includes(tCancel.id), { label: "cancel task started" });
  await owner.post(`/api/v1/tasks/${tCancel.id}/cancel`, { reason: "owner canceled" });
  // 触发心跳立即感知取消（不干等）
  await waitFor(() => rt.store.getTask(tCancel.id)?.state === "canceled", { label: "task canceled on hub" });
  await Promise.all([...daemon._activeTasks.values()]);
  const exitIdx = timeline.indexOf(`child_exited:${tCancel.id}`);
  const unlockIdx = timeline.indexOf("lock_released:repo-lock");
  assert.ok(exitIdx >= 0, "必须记录子进程退出");
  assert.ok(unlockIdx > exitIdx, `必须等子进程退出后再释放工作区锁: ${JSON.stringify(timeline)}`);

  // 清理避免句柄残留
  await daemonClient.get("/api/v1/health").catch(() => {});
});
