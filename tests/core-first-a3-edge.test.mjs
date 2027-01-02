// #75 A0/A3 执行前保护回归：取消、认领轮次、会话续接与只读核验 fail-closed。
// （本机三档授权层已按 Issue #310 Phase 1 移除，本文件仅保留仍然必须坚守的确定性执行护栏测试。）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDevicePairJoin } from "../src/cli/pair.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { readEnvFile, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER_TOKEN = "a3_owner_tok";
const DEVICE_ID = "a3-box";
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const LIMIT = { timeout: 30_000 };

const CODEX = {
  key: "codex",
  name: "Codex",
  command: "codex exec --sandbox read-only --json --skip-git-repo-check -",
  approval_policy: "never",
};
const PLAIN = {
  key: "claude",
  name: "Claude",
  command: "mock-claude {prompt}",
  resume_command: "mock-claude --resume {session} {prompt}",
  approval_policy: "never",
};
const GATED = { key: "gated", name: "Gated", command: "mock-gated {prompt}", approval_policy: "always" };

const okResult = (sessionId = "sess_a3") => ({
  code: 0,
  stdout: JSON.stringify({ result: "OK", session_id: sessionId }),
  stderr: "",
});

const codexResult = () => ({
  code: 0,
  stdout: [
    { type: "thread.started", thread_id: "sess_a3" },
    { type: "item.completed", item: { type: "agent_message", text: "OK" } },
    { type: "turn.completed" },
  ].map((frame) => JSON.stringify(frame)).join("\n"),
  stderr: "",
});

async function within(promise, label, ms = 8_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超时: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a3-"));
  const hubDir = path.join(root, "hub");
  const devDir = path.join(root, "dev");

  const ctx = { devDir, calls: [], daemons: [] };
  ctx.rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: silent,
  });
  t.after(async () => {
    for (const daemon of ctx.daemons) await daemon.stop({ graceMs: 0 });
    await ctx.rt.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  ctx.owner = new GatewayClient(ctx.rt.url, { token: OWNER_TOKEN });

  await runDevicePairJoin({
    configDir: devDir,
    explicitConfigDir: true,
    joinUrl: ctx.rt.url,
    deviceId: DEVICE_ID,
    name: "A3",
    skipSkill: true,
    pollIntervalMs: 25,
    io: silent,
    onPending: async ({ userCode }) => {
      const resp = await fetch(`${ctx.rt.url}/api/v1/pair/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ user_code: userCode }),
      });
      assert.equal(resp.status, 200);
    },
  });
  const token = readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN;
  saveWorkersJson(devDir, [CODEX, PLAIN, GATED]);

  ctx.newDaemon = async (behavior = (call) => (call.command.startsWith("codex ") ? codexResult() : okResult())) => {
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: DEVICE_ID,
      hubUrl: ctx.rt.url,
      token,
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
    await within(daemon.runOnce(), "runOnce");
    await within(Promise.all([...daemon._activeTasks.values()]), "任务执行");
  };
  ctx.dispatch = async (workerKey, extra = {}) => {
    const res = await ctx.owner.dispatchTask({
      to: `${DEVICE_ID}--${workerKey}`,
      title: "a3",
      input_text: "hello",
      ...extra,
    });
    return { ...res.tasks[0], context_id: res.context_id };
  };
  ctx.task = async (id) => (await ctx.owner.getTask(id)).task;
  return ctx;
}

test("认领后取消：启动次数为 0，任务保持 canceled", LIMIT, async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("codex");
  const claimed = (await daemon.client.claimTask(task.id)).task;
  await ctx.owner.cancelTask(task.id, "撤回");
  await within(daemon.executeTask(claimed), "executeTask");

  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(task.id)).state, "canceled");
});

test("轮询路径：认领响应返回前已取消，启动次数为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("claude");
  const claim = daemon.client.claimTask.bind(daemon.client);
  let claims = 0;
  daemon.client.claimTask = async (...args) => {
    const res = await claim(...args);
    claims += 1;
    await ctx.owner.cancelTask(task.id, "撤回");
    return res;
  };
  await ctx.drain(daemon);

  assert.equal(claims, 1, "必须经过轮询认领，否则本用例无效");
  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(task.id)).state, "canceled");
});

test("续接会话路径：第二轮认领后取消，不得再启动", LIMIT, async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const first = await ctx.dispatch("claude");
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1);

  const second = await ctx.dispatch("claude", { context_id: first.context_id });
  const claimed = (await daemon.client.claimTask(second.id)).task;
  await ctx.owner.cancelTask(second.id, "撤回");
  await within(daemon.executeTask(claimed), "executeTask");

  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(second.id)).state, "canceled");
});

test("过期认领轮次的任务快照不得启动，当前轮次只启动一次", LIMIT, async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("claude", { max_retries: 1 });
  const stale = (await daemon.client.claimTask(task.id)).task;
  ctx.rt.taskService.reclaimStale(Date.now() + 60 * 60_000);
  const fresh = (await daemon.client.claimTask(task.id)).task;
  assert.notEqual(fresh.claim_token, stale.claim_token);

  await within(daemon.executeTask(stale), "executeTask(stale)");
  assert.equal(ctx.calls.length, 0, "旧认领轮次不得启动");
  await within(daemon.executeTask(fresh), "executeTask(fresh)");
  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(task.id)).state, "completed");
});

test("本地审批 strategy=always：等待不执行，机主批准后只执行一次，取消后为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  const daemon = await ctx.newDaemon();
  const gated = await ctx.dispatch("gated");
  assert.equal(gated.state, "auth-required");
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 0);

  await ctx.owner.decideApproval(gated.id, { decision: "approve" });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(gated.id)).state, "completed");

  const canceled = await ctx.dispatch("gated");
  await ctx.owner.cancelTask(canceled.id, "撤回");
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1);
});

test("启动前核验必须证明只读核验、任务、状态和有效租约", async () => {
  const task = { id: "task-test" };
  const serverNow = Date.now();
  const valid = {
    ok: true,
    verify_only: true,
    server_now: serverNow,
    task: { id: task.id, state: "working", lease_until: serverNow + 60_000 },
  };
  for (const [reply, expected] of [
    [{ ok: true, task: valid.task }, "upgrade_required"],
    [{ ...valid, task: { ...valid.task, id: "other" } }, "verify_task_mismatch"],
    [{ ...valid, task: { ...valid.task, state: "submitted" } }, "verify_task_not_working"],
    [{ ...valid, task: { ...valid.task, lease_until: 0 } }, "verify_lease_invalid"],
    [valid, undefined],
  ]) {
    const daemon = { client: { heartbeat: async () => reply }, prelaunchVerifyTimeoutMs: 1000 };
    const result = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, task, { claimToken: "claim" });
    assert.equal(result.ok, !expected);
    if (expected) assert.equal(result.reason, expected);
  }
  const noClaim = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call({ client: {} }, task);
  assert.equal(noClaim.reason, "upgrade_required");
});
