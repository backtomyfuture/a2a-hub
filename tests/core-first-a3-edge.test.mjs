// #75 A3 异常回归：取消、审批、三档权限、授权变更与会话隔离。只用临时目录、回环 Hub 和替身 runner。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDevicePairJoin } from "../src/cli/pair.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { readEnvFile, saveWorkersJson } from "../src/core/config.mjs";
import { getDeviceGrants, grantDeviceWorker, revokeDeviceWorkerGrant } from "../src/core/device-grants.mjs";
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

// Codex 走 JSONL 解析，缺少成功终帧会被判失败。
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
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace);

  const ctx = { devDir, workspace, calls: [], daemons: [] };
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
  saveWorkersJson(devDir, [CODEX, PLAIN, GATED].map((w) => ({ ...w, enabled: false })));

  ctx.grant = (workerKey, extra = {}) =>
    grantDeviceWorker(devDir, { workerKey, workspaceName: "main", path: workspace, ...extra });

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
      workspace: "main",
      title: "a3",
      input_text: "hello",
      ...extra,
    });
    return { ...res.tasks[0], context_id: res.context_id };
  };
  ctx.task = async (id) => (await ctx.owner.getTask(id)).task;
  return ctx;
}

// ---------- 取消与认领轮次 ----------

for (const mode of ["restricted", "trusted"]) {
  test(`认领后取消（${mode}）：启动次数为 0，任务保持 canceled`, LIMIT, async (t) => {
    const ctx = await setup(t);
    ctx.grant("codex", { mode, accessLevel: mode === "trusted" ? "workspace-write" : "read-only" });
    const daemon = await ctx.newDaemon();
    const task = await ctx.dispatch("codex");
    const claimed = (await daemon.client.claimTask(task.id)).task;
    await ctx.owner.cancelTask(task.id, "撤回");
    await within(daemon.executeTask(claimed), "executeTask");

    assert.equal(ctx.calls.length, 0);
    assert.equal((await ctx.task(task.id)).state, "canceled");
  });
}

test("轮询路径：认领响应返回前已取消，启动次数为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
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
  ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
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
  ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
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

// ---------- 三档权限 ----------

test("受限只读：普通任务无人值守完成，只启动一次且不带写权限", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("codex", { mode: "restricted", accessLevel: "read-only" });
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("codex");
  await ctx.drain(daemon);
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(task.id)).state, "completed");
  assert.match(ctx.calls[0].command, /read-only/);
  assert.doesNotMatch(ctx.calls[0].command, /workspace-write|danger|yolo|full-auto/);
});

test("受限只读：本机命令声明可写时，要么拒绝，要么不得带写权限启动", LIMIT, async (t) => {
  const ctx = await setup(t);
  saveWorkersJson(ctx.devDir, [
    { ...CODEX, command: "codex exec --sandbox workspace-write --json --skip-git-repo-check -", enabled: false },
  ]);
  try {
    ctx.grant("codex", { mode: "restricted", accessLevel: "read-only" });
  } catch {
    return; // 授权阶段明确拒绝同样满足要求
  }
  const daemon = await ctx.newDaemon();
  await ctx.dispatch("codex");
  await ctx.drain(daemon);

  assert.ok(ctx.calls.length <= 1);
  for (const call of ctx.calls) assert.doesNotMatch(call.command, /workspace-write|danger/);
});

test("受限模式无法约束的 CLI：明确拒绝，启动次数为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  try {
    ctx.grant("claude", { mode: "restricted", accessLevel: "read-only" });
  } catch {
    return;
  }
  // PLAIN 是未知命令 mock-claude，没有任何可证实的只读参数。
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("claude");
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 0);
  assert.notEqual((await ctx.task(task.id)).state, "completed");
});

for (const [label, accessLevel, input] of [
  ["写入档位", "workspace-write", "请修改 README"],
  ["高危指令", "read-only", "rm -rf /tmp/a3-never-run"],
]) {
  test(`受限模式${label}：审批前不启动，机主拒绝后仍为 0`, LIMIT, async (t) => {
    const ctx = await setup(t);
    ctx.grant("codex", { mode: "restricted", accessLevel });
    const daemon = await ctx.newDaemon();
    const task = await ctx.dispatch("codex", { input_text: input });
    await ctx.drain(daemon);
    await ctx.drain(daemon);
    assert.equal(ctx.calls.length, 0);
    assert.equal((await ctx.task(task.id)).state, "auth-required");

    await ctx.owner.decideApproval(task.id, { decision: "deny" });
    await ctx.drain(daemon);
    assert.equal(ctx.calls.length, 0);
    assert.equal((await ctx.task(task.id)).state, "rejected");
  });
}

test("严格模式：未确认不启动（含重启）；一次确认不能覆盖下一任务", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("codex", { mode: "strict", accessLevel: "read-only" });
  const daemon = await ctx.newDaemon();
  const first = await ctx.dispatch("codex");
  await ctx.drain(daemon);
  await daemon.stop({ graceMs: 0 });
  const restarted = await ctx.newDaemon();
  await ctx.drain(restarted);
  await ctx.drain(restarted);
  assert.equal(ctx.calls.length, 0);
  const waiting = await ctx.task(first.id);
  assert.ok(!["completed", "failed"].includes(waiting.state), `等待确认不应进入 ${waiting.state}`);

  // 本机确认接口未约定：机主审批之后至多启动一次。
  if (waiting.state === "auth-required") {
    await ctx.owner.decideApproval(first.id, { decision: "approve" });
    await ctx.drain(restarted);
    await ctx.drain(restarted);
  }
  assert.ok(ctx.calls.length <= 1);
  const before = ctx.calls.length;

  const second = await ctx.dispatch("codex", { context_id: first.context_id });
  await ctx.drain(restarted);
  await ctx.drain(restarted);
  assert.equal(ctx.calls.length, before, "上一任务的确认不得复用");
  assert.notEqual((await ctx.task(second.id)).state, "completed");
});

test("严格模式：任务参数不能自行降档或伪造确认", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("codex", { mode: "strict", accessLevel: "read-only" });
  const daemon = await ctx.newDaemon();
  try {
    await ctx.dispatch("codex", {
      params: { mode: "trusted", accessLevel: "workspace-write", local_confirmed: true },
    });
  } catch (err) {
    assert.equal(err.status, 400);
  }
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 0);
});

test("信任模式：沿用本机审批策略，等待不执行，批准后只执行一次，取消后为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("gated", { mode: "trusted", accessLevel: "workspace-write" });
  const daemon = await ctx.newDaemon();
  const approved = await ctx.dispatch("gated");
  const canceled = await ctx.dispatch("gated");
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 0);

  await ctx.owner.cancelTask(canceled.id, "撤回");
  await assert.rejects(ctx.owner.decideApproval(canceled.id, { decision: "approve" }), (e) => e.status === 409);
  await ctx.owner.decideApproval(approved.id, { decision: "approve" });
  await ctx.drain(daemon);
  await ctx.drain(daemon);

  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.task(approved.id)).state, "completed");
  assert.equal((await ctx.task(canceled.id)).state, "canceled");
});

test("非法 mode / accessLevel：拒绝授权且不写入任何授权", LIMIT, async (t) => {
  const ctx = await setup(t);
  for (const extra of [
    { mode: "full", accessLevel: "read-only" },
    { mode: "restricted", accessLevel: "danger-full-access" },
  ]) {
    assert.throws(() => ctx.grant("codex", extra), `应拒绝 ${JSON.stringify(extra)}`);
    assert.deepEqual(getDeviceGrants(ctx.devDir).grants, {});
  }
});

// ---------- 授权变更与会话隔离 ----------

test("已批准但启动前撤销工具授权：启动次数为 0", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("gated", { mode: "trusted", accessLevel: "workspace-write" });
  const daemon = await ctx.newDaemon();
  const task = await ctx.dispatch("gated");
  await ctx.drain(daemon);
  await ctx.owner.decideApproval(task.id, { decision: "approve" });
  const claimed = (await daemon.client.claimTask(task.id)).task;
  revokeDeviceWorkerGrant(ctx.devDir, "gated");
  await within(daemon.executeTask(claimed), "executeTask");

  assert.equal(ctx.calls.length, 0);
  assert.equal((await ctx.task(task.id)).state, "failed");
});

for (const [label, change] of [
  ["不变（对照组）", null],
  ["模式变化", (ctx) => ctx.grant("claude", { mode: "strict", accessLevel: "workspace-write" })],
  [
    "撤销后重新授权",
    (ctx) => {
      revokeDeviceWorkerGrant(ctx.devDir, "claude");
      ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
    },
  ],
]) {
  test(`会话隔离：授权${label}`, LIMIT, async (t) => {
    const ctx = await setup(t);
    ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
    const daemon = await ctx.newDaemon();
    const first = await ctx.dispatch("claude");
    await ctx.drain(daemon);
    assert.equal(ctx.calls.length, 1);

    change?.(ctx);
    await daemon.syncNow();
    const second = await ctx.dispatch("claude", { context_id: first.context_id });
    await ctx.drain(daemon);

    // 变更后允许冷启动或明确拒绝（只读无法约束该 CLI），但绝不能续接旧会话。
    if (!change) {
      assert.equal(ctx.calls.length, 2);
      assert.match(ctx.calls[1].command, /--resume\s+(?:'sess_a3'|"sess_a3"|sess_a3)(?=\s|$)/);
      assert.equal((await ctx.task(second.id)).state, "completed");
    } else {
      assert.ok(ctx.calls.length <= 2);
      for (const call of ctx.calls.slice(1)) assert.doesNotMatch(call.command, /sess_a3/);
    }
  });
}

test("执行中撤销该工具授权：中止在途进程，不记为成功", LIMIT, async (t) => {
  const ctx = await setup(t);
  ctx.grant("claude", { mode: "trusted", accessLevel: "workspace-write" });
  let started;
  const running = new Promise((r) => { started = r; });
  let release;
  const daemon = await ctx.newDaemon(
    (call) =>
      new Promise((resolve) => {
        release = () => resolve(okResult());
        call.signal.addEventListener("abort", release, { once: true });
        started();
      })
  );
  const task = await ctx.dispatch("claude");
  await within(daemon.runOnce(), "runOnce");
  await within(running, "替身启动");

  revokeDeviceWorkerGrant(ctx.devDir, "claude");
  await new Promise((r) => setTimeout(r, 500));
  const aborted = ctx.calls[0].signal.aborted;
  release();
  await within(Promise.all([...daemon._activeTasks.values()]), "任务收尾");

  assert.equal(ctx.calls.length, 1);
  assert.equal(aborted, true, "撤权应中止在途执行");
  assert.notEqual((await ctx.task(task.id)).state, "completed");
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
    const daemon = { isGrantControlled: false, client: { heartbeat: async () => reply }, prelaunchVerifyTimeoutMs: 1000 };
    const result = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, task, { claimToken: "claim" });
    assert.equal(result.ok, !expected);
    if (expected) assert.equal(result.reason, expected);
  }
  const noClaim = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call({ isGrantControlled: false, client: {} }, task);
  assert.equal(noClaim.reason, "upgrade_required");
});

test("无沙箱工具必须显式选择模式且信任模式不承诺只读", LIMIT, async (t) => {
  const ctx = await setup(t);
  assert.throws(() => ctx.grant("claude"), { code: "grant_mode_required" });
  assert.throws(() => ctx.grant("claude", { mode: "trusted", accessLevel: "read-only" }), { code: "access_level_unsupported" });
  assert.equal(Object.keys(getDeviceGrants(ctx.devDir).grants).length, 0);
});
