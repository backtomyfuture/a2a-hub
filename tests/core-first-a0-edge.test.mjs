import { pairTestDevice } from "./join-fixture.mjs";
// #75 A0 基线：审批、取消、重启续接与旧配置的异常场景。全部走临时目录、本地回环 Hub 和替身 runner。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER_TOKEN = "a0_owner_tok";
const DEVICE_ID = "a0-box";
const silent = { log() {}, info() {}, warn() {}, error() {} };

const WORKERS = [
  {
    key: "claude",
    name: "Claude",
    command: "mock-claude {prompt}",
    resume_command: "mock-claude --resume {session} {prompt}",
    approval_policy: "never",
  },
  { key: "gated", name: "Gated", command: "mock-gated {prompt}", approval_policy: "always" },
];

const okResult = (sessionId = "sess_a0") => ({
  code: 0,
  stdout: JSON.stringify({ result: "OK", session_id: sessionId }),
  stderr: "",
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Worker 未启动时给出明确失败，避免阻塞整套回归。
async function waitForStart(started) {
  let timer;
  try {
    await Promise.race([
      started.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("等待替身 Worker 启动超时")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function setup(t, { workersText = JSON.stringify(WORKERS), files = {} } = {}) {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a0-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a0-dev-"));
  fs.writeFileSync(path.join(devDir, "workers.json"), workersText, { mode: 0o600 });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(devDir, name), text, { mode: 0o600 });
  }

  const env = { AH_API_TOKEN: OWNER_TOKEN };
  const startHub = (listen) =>
    startHubRuntime({ configDir: hubDir, listen, env, withDeviceDaemon: false, logger: silent });
  const ctx = { hubDir, devDir, calls: [], daemons: [] };
  ctx.rt = await startHub("127.0.0.1:0");
  ctx.owner = new GatewayClient(ctx.rt.url, { token: OWNER_TOKEN });
  const listen = new URL(ctx.rt.url).host;
  const reg = await pairTestDevice(ctx.owner, { id: DEVICE_ID, name: "A0", max_concurrent: 2 });
  ctx.deviceToken = reg.token;

  ctx.stopHub = async () => {
    await ctx.rt.stop();
    ctx.rt = null;
  };
  ctx.restartHub = async () => {
    ctx.rt = await startHub(listen);
  };

  // 每次调用都是一个“新进程”：只共享磁盘上的配置目录。
  ctx.newDaemon = async (behavior = () => okResult()) => {
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: DEVICE_ID,
      hubUrl: ctx.rt.url,
      token: ctx.deviceToken,
      runner: async (command, _stdin, _timeout, _cwd, _env, opts) => {
        const call = { command, signal: opts?.signal };
        ctx.calls.push(call);
        return behavior(call);
      },
      pollTimeoutSec: 1,
      heartbeatIntervalMs: 25,
      configWatchIntervalMs: 0,
      modelProbeIntervalMs: 0,
      manageLocalRetention: false,
      logger: silent,
    });
    ctx.daemons.push(daemon);
    await daemon.syncNow();
    return daemon;
  };

  ctx.drain = async (daemon) => {
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
  };
  ctx.dispatch = async (workerKey, extra = {}) => {
    const res = await ctx.owner.dispatchTask({
      to: `${DEVICE_ID}--${workerKey}`,
      title: "a0",
      input_text: "hello",
      ...extra,
    });
    return { ...res.tasks[0], context_id: res.context_id };
  };
  ctx.task = async (id) => (await ctx.owner.getTask(id)).task;

  t.after(async () => {
    for (const daemon of ctx.daemons) await daemon.stop({ graceMs: 0 });
    if (ctx.rt) await ctx.rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  });
  return ctx;
}

test("审批等待：重启和反复轮询都不执行，非机主不能放行，批准后只执行一次", async (t) => {
  const ctx = await setup(t);
  const first = await ctx.newDaemon();
  const task = await ctx.dispatch("gated");
  assert.equal(task.state, "auth-required");
  await ctx.drain(first);
  await first.stop();

  await ctx.stopHub();
  await ctx.restartHub();
  const second = await ctx.newDaemon();
  await ctx.drain(second);
  await ctx.drain(second);
  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(task.id)).state, "auth-required");

  const device = new GatewayClient(ctx.rt.url, { token: ctx.deviceToken });
  await assert.rejects(device.decideApproval(task.id, { decision: "approve" }), (e) => e.status === 403);
  await assert.rejects(
    ctx.owner.decideApproval(task.id, { decision: "approve", requestId: "stale-request" }),
    (e) => e.status === 409
  );
  await ctx.drain(second);
  assert.equal(ctx.calls.length, 0);

  await ctx.owner.decideApproval(task.id, { decision: "approve" });
  await ctx.drain(second);
  await ctx.drain(second);
  await second.stop();
  const third = await ctx.newDaemon();
  await ctx.drain(third);

  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(task.id)).state, "completed");
  await assert.rejects(ctx.owner.decideApproval(task.id, { decision: "approve" }), (e) => e.status === 409);
});

test("审批拒绝或等待中取消：任务保持终态，迟到批准无效，执行次数为 0", async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const denied = await ctx.dispatch("gated");
  const canceled = await ctx.dispatch("gated");

  await ctx.owner.decideApproval(denied.id, { decision: "deny" });
  await ctx.owner.cancelTask(canceled.id, "不做了");
  for (const id of [denied.id, canceled.id]) {
    await assert.rejects(ctx.owner.decideApproval(id, { decision: "approve" }), (e) => e.status === 409);
  }
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(denied.id)).state, "rejected");
  assert.equal((await ctx.task(canceled.id)).state, "canceled");
});

test("已批准但尚未执行时取消：设备重启后仍不执行", async (t) => {
  const ctx = await setup(t);
  await (await ctx.newDaemon()).stop();
  const task = await ctx.dispatch("gated");
  await ctx.owner.decideApproval(task.id, { decision: "approve" });
  await ctx.owner.cancelTask(task.id, "撤回");

  const daemon = await ctx.newDaemon();
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(task.id)).state, "canceled");
});

test(
  "认领后、进程拉起前取消：替身 Worker 不应启动",
  async (t) => {
    const ctx = await setup(t);
    const daemon = await ctx.newDaemon();
    const task = await ctx.dispatch("claude");
    const claimed = (await daemon.client.claimTask(task.id)).task;
    await ctx.owner.cancelTask(task.id, "撤回");
    await daemon.executeTask(claimed);

    assert.equal((await ctx.task(task.id)).state, "canceled");
    assert.equal(ctx.calls.length, 0);
  }
);

test("执行中取消：中止替身进程，迟到成功结果不覆盖终态，重启和租约回收后不重跑", async (t) => {
  const ctx = await setup(t);
  const started = deferred();
  const daemon = await ctx.newDaemon(
    (call) =>
      new Promise((resolve) => {
        started.resolve();
        // 故意在被中止后仍返回成功，模拟进程收尾晚于取消。
        call.signal.addEventListener("abort", () => resolve(okResult()), { once: true });
      })
  );
  const task = await ctx.dispatch("claude");
  await daemon.runOnce();
  await waitForStart(started);

  await ctx.owner.cancelTask(task.id, "停");
  await Promise.all([...daemon._activeTasks.values()]);
  assert.equal(ctx.calls[0].signal.aborted, true);
  await daemon.stop();

  ctx.rt.taskService.reclaimStale(Date.now() + 60 * 60_000);
  const next = await ctx.newDaemon();
  await ctx.drain(next);

  assert.equal(ctx.calls.length, 1);
  const final = await ctx.task(task.id);
  assert.equal(final.state, "canceled");
  assert.ok(!final.receipt?.text, "取消后的任务不应写入成功回执");
});

test("Hub 断线重启：同一设备进程恢复后只执行一次待办，并续接上一轮会话", async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const first = await ctx.dispatch("claude");
  await ctx.drain(daemon);

  const pending = await ctx.dispatch("claude", { context_id: first.context_id, input_text: "next" });
  await ctx.stopHub();
  await assert.rejects(daemon.runOnce());
  assert.equal(ctx.calls.length, 1);

  await ctx.restartHub();
  await ctx.drain(daemon);
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 2);
  assert.match(ctx.calls[1].command, /--resume\s+(?:'sess_a0'|"sess_a0"|sess_a0)(?=\s|$)/);
  assert.equal((await ctx.task(pending.id)).state, "completed");
});

test("设备执行中被强停：租约有效期内不重领；过期后按现有至少一次语义重排，重试有上限", async (t) => {
  const ctx = await setup(t);
  const hang = (started) => (call) =>
    new Promise((resolve) => {
      started.resolve();
      call.signal.addEventListener("abort", () => resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "" }), {
        once: true,
      });
    });

  await (await ctx.newDaemon()).stop();
  const task = await ctx.dispatch("claude", { max_retries: 1 });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = deferred();
    const daemon = await ctx.newDaemon(hang(started));
    await daemon.runOnce();
    await waitForStart(started);
    await daemon.stop({ graceMs: 0 });
    assert.equal((await ctx.task(task.id)).state, "working");

    const replacement = await ctx.newDaemon();
    await ctx.drain(replacement);
    assert.equal(ctx.calls.length, attempt, "租约未过期时不应重领");
    await replacement.stop();

    ctx.rt.taskService.reclaimStale(Date.now() + 60 * 60_000);
  }

  const last = await ctx.newDaemon();
  await ctx.drain(last);
  assert.equal(ctx.calls.length, 2);
  assert.equal((await ctx.task(task.id)).state, "failed");
});

test("强停后租约过期且 max_retries=0：直接失败，不重复执行", async (t) => {
  const ctx = await setup(t);
  const started = deferred();
  const daemon = await ctx.newDaemon(
    (call) =>
      new Promise((resolve) => {
        started.resolve();
        call.signal.addEventListener("abort", () => resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "" }));
      })
  );
  const task = await ctx.dispatch("claude", { max_retries: 0 });
  await daemon.runOnce();
  await waitForStart(started);
  await daemon.stop({ graceMs: 0 });

  ctx.rt.taskService.reclaimStale(Date.now() + 60 * 60_000);
  await ctx.drain(await ctx.newDaemon());

  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(task.id)).state, "failed");
});

test("旧配置：启动、同步、执行后文件逐字节不变，legacy risk 策略按 always 严格收紧", async (t) => {
  const workersText = `[
    {"key":"claude","name":"Claude","command":"mock-claude {prompt}",
     "resume_command":"mock-claude --resume {session} {prompt}",
     "approval_policy":"risk","x_legacy_field":{"keep":true}}
  ]\n`;
  const configText = `{ "deviceId": "${DEVICE_ID}", "maxConcurrent": 1, "x_old": "keep" }\n`;
  const appEnvText = "# 旧版注释\nAH_REMOTE_WORKSPACE_EDIT=0\n\nOLD_UNKNOWN_KEY=keep\n";
  const files = { "config.json": configText, "app.env": appEnvText };
  const ctx = await setup(t, { workersText, files });
  const daemon = await ctx.newDaemon();

  const contextId = "ctx-legacy";
  const legacyPath = path.join(ctx.devDir, "sessions", `${contextId}__claude.json`);
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({ context_id: contextId, worker_key: "claude", session_id: "legacy_sess" })
  );

  // Issue #310 Phase 1：取消自然语言正则扫描，本地遗留 approval_policy="risk" 严格按 "always" 强制确认。
  const normal = await ctx.dispatch("claude", { context_id: contextId });
  assert.equal((await ctx.task(normal.id)).state, "auth-required");
  assert.equal(ctx.calls.length, 0);

  await ctx.owner.decideApproval(normal.id, { decision: "approve", note: "放行" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(normal.id)).state, "completed");
  assert.match(ctx.calls[0].command, /--resume\s+(?:'legacy_sess'|"legacy_sess"|legacy_sess)(?=\s|$)/);

  const second = await ctx.dispatch("claude", { input_text: "rm -rf /tmp/a0-never-run" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(second.id)).state, "auth-required");
  assert.equal(ctx.calls.length, 1);

  assert.equal(fs.readFileSync(path.join(ctx.devDir, "workers.json"), "utf8"), workersText);
  assert.equal(fs.readFileSync(path.join(ctx.devDir, "config.json"), "utf8"), configText);
  assert.equal(fs.readFileSync(path.join(ctx.devDir, "app.env"), "utf8"), appEnvText);
});
