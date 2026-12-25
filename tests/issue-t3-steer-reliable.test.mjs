import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { STEER_RESULT_DEDUPE_PREFIX, STEER_TERMINAL_UNCONFIRMED_BODY } from "../src/core/receipt.mjs";
import { writeT3McpCredential } from "../src/core/t3-mcp-auth.mjs";
import { T3McpTransport } from "../src/core/t3-mcp-transport.mjs";

const OWNER_TOKEN = "steer_rel_owner";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function mkTransport(handlers = {}) {
  const calls = [];
  const client = {
    calls,
    async callTool(name, args = {}, opts = {}) {
      calls.push({ name, args, opts });
      if (handlers[name]) return await handlers[name](args, opts, calls);
      if (name === "t3_project_list") return { projects: [{ id: "p1", workspaceRoot: "/tmp/ws" }], nextCursor: null };
      if (name === "t3_thread_launch") return { threadId: "thr_1", runId: "run_1", projectId: args.projectId };
      if (name === "t3_thread_wait") return { threadId: args.threadId, runId: args.runId || "run_1", status: "completed", timedOut: false };
      if (name === "t3_thread_read") return { thread: { threadId: "thr_1", status: "completed" }, items: [] };
      if (name === "t3_thread_interrupt") return { ok: true };
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  return { client, calls, transport: new T3McpTransport({ client }) };
}

function mkMsg(text, runId) {
  return { type: "assistant_message", role: "assistant", text, runId };
}

async function bootHub({ withDevice = false } = {}) {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-steer-hub-"));
  const rt = await startHubRuntime({
    configDir: cfgDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN },
    withDeviceDaemon: withDevice,
    logger: { log() {}, warn() {}, error() {}, info() {} },
  });
  const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });
  return {
    cfgDir,
    rt,
    owner,
    async done() {
      await rt.stop().catch(() => {});
      fs.rmSync(cfgDir, { recursive: true, force: true });
    },
  };
}

// ===========================================================================
// A & B: T3McpTransport auto 投递、回退策略、在途屏障、终态关闭与 sliceAbort
// ===========================================================================

test("PR1-A/B: settling 期间 auto 返回 started → 跟踪新 run、只 launch 一次、切片被快速打断且不触发整单取消", async () => {
  const settleEntered = deferred();
  const waitLog = [];
  let launchCount = 0;
  let oldSliceAborted = false;
  let newRunSignalAborted = false;
  const { calls, transport } = mkTransport({
    t3_thread_launch: async (args) => {
      launchCount += 1;
      return { threadId: "thr_s", runId: "run_1", projectId: args.projectId };
    },
    t3_thread_send: async (args) => {
      assert.equal(args.mode, "auto");
      return { threadId: args.threadId, runId: "run_2", delivery: "started" };
    },
    t3_thread_wait: async (args, opts) => {
      waitLog.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
      if (args.runId === "run_1" && args.untilDelegatedWorkSettled) {
        settleEntered.resolve();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 4000);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            oldSliceAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
        return { threadId: args.threadId, status: "completed", resultRun: { runId: "run_1", status: "completed", output: "old" } };
      }
      if (args.runId === "run_2") {
        newRunSignalAborted = Boolean(opts.signal?.aborted);
        return {
          threadId: args.threadId,
          runId: "run_2",
          status: "completed",
          ...(args.untilDelegatedWorkSettled ? { resultRun: { runId: "run_2", status: "completed", output: { ok: true, v: 2 } } } : {}),
        };
      }
      return { threadId: args.threadId, runId: args.runId, status: "completed" };
    },
    t3_thread_read: async () => ({
      thread: { threadId: "thr_s", status: "completed" },
      items: [mkMsg("旧结果", "run_1"), mkMsg("已按纠偏唤醒执行", "run_2")],
    }),
  });

  const startedAt = Date.now();
  const runP = transport.executeTask({ task: { id: "tsk_auto_started" }, promptText: "p", workspaceDir: "/tmp/ws", timeoutSec: 5 });
  await settleEntered.promise;
  const steerRes = await transport.steer("停掉旧方案换新方案", { steerId: "st_1" });
  const res = await runP;
  const elapsed = Date.now() - startedAt;

  assert.equal(launchCount, 1);
  assert.equal(steerRes.delivered, true);
  assert.equal(steerRes.status, "started");
  assert.equal(steerRes.via, "started");
  assert.equal(oldSliceAborted, true, "sliceAbort 应立即打断旧 15s wait 切片");
  assert.equal(newRunSignalAborted, false, "sliceAbort 不得触发整单取消");
  assert.equal(transport.interruptReason, "");
  assert.ok(elapsed < 1500, `切换 run 后应立刻跟进，实际耗时 ${elapsed}ms`);
  assert.equal(res.code, 0);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.runId, "run_2");
  assert.equal(payload.reply, "已按纠偏唤醒执行");
  assert.deepEqual(payload.output, { ok: true, v: 2 });
  assert.equal(calls.filter((c) => c.name === "t3_thread_send").length, 1);
  assert.deepEqual(waitLog, ["wait(run_1)", "settle(run_1)", "wait(run_2)", "settle(run_2)"]);
});

test("PR1-A/B: settling 期间 auto 返回 queued → 不漏等、重复 runId 去重、已 settled run 跳过", async () => {
  const settleEntered = deferred();
  const releaseSettle = deferred();
  const waitLog = [];
  const { transport } = mkTransport({
    t3_thread_send: async (args) => {
      assert.equal(args.mode, "auto");
      if (args.clientRequestId === "ah-steer-q_dup1" || args.clientRequestId === "ah-steer-q_dup2") {
        return { threadId: args.threadId, runId: "run_q", delivery: "queued" };
      }
      return { threadId: args.threadId, runId: "run_1", delivery: "queued" };
    },
    t3_thread_wait: async (args) => {
      waitLog.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
      if (args.runId === "run_1" && args.untilDelegatedWorkSettled) {
        settleEntered.resolve();
        await releaseSettle.promise;
        return { threadId: args.threadId, status: "completed", resultRun: { runId: "run_1", status: "completed", output: "old" } };
      }
      return {
        threadId: args.threadId,
        runId: args.runId,
        status: "completed",
        ...(args.untilDelegatedWorkSettled ? { resultRun: { runId: "run_q", status: "completed", output: { from: "q" } } } : {}),
      };
    },
    t3_thread_read: async () => ({
      thread: { threadId: "thr_1", status: "completed" },
      items: [mkMsg("old", "run_1"), mkMsg("queued ok", "run_q")],
    }),
  });

  const runP = transport.executeTask({ task: { id: "tsk_auto_q" }, promptText: "p", workspaceDir: "/tmp/ws", timeoutSec: 5 });
  await settleEntered.promise;
  const s1 = await transport.steer("q1", { steerId: "q_dup1" });
  const s2 = await transport.steer("q2", { steerId: "q_dup2" });
  const s3 = await transport.steer("old", { steerId: "q_old" });
  assert.equal(s1.status, "queued");
  assert.equal(s2.status, "queued");
  assert.equal(s3.status, "queued");
  releaseSettle.resolve();
  const payload = JSON.parse((await runP).stdout);
  assert.deepEqual(waitLog, ["wait(run_1)", "settle(run_1)", "wait(run_q)", "settle(run_q)"]);
  assert.equal(payload.runId, "run_q");
  assert.equal(payload.reply, "queued ok");
});

test("PR1-B: 纠偏 RPC 在途时旧 run 已 completed → 在途屏障阻止提前结案并继续跟踪新 run", async () => {
  const sendEntered = deferred();
  const releaseSend = deferred();
  const waitLog = [];
  const { transport } = mkTransport({
    t3_thread_send: async (args) => {
      sendEntered.resolve();
      await releaseSend.promise;
      return { threadId: args.threadId, runId: "run_b", delivery: "started" };
    },
    t3_thread_wait: async (args) => {
      waitLog.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
      if (args.runId === "run_1" && args.untilDelegatedWorkSettled) {
        // 等 steer RPC 进入在途后再立即返回 A completed
        await sendEntered.promise;
        return { threadId: args.threadId, status: "completed", resultRun: { runId: "run_1", status: "completed", output: "stale-A" } };
      }
      return {
        threadId: args.threadId,
        runId: args.runId,
        status: "completed",
        ...(args.untilDelegatedWorkSettled ? { resultRun: { runId: "run_b", status: "completed", output: "fresh-B" } } : {}),
      };
    },
    t3_thread_read: async () => ({
      thread: { threadId: "thr_1", status: "completed" },
      items: [mkMsg("A", "run_1"), mkMsg("B", "run_b")],
    }),
  });

  const runP = transport.executeTask({ task: { id: "tsk_barrier" }, promptText: "p", workspaceDir: "/tmp/ws", timeoutSec: 5 });
  await sleep(20);
  const steerP = transport.steer("追发纠偏", { steerId: "st_inflight" });
  await sendEntered.promise;
  // 给 waitForRun 充分时间拿到 A completed；由于 _steerInFlight > 0，它必须等待而不能提前返回
  await sleep(60);
  assert.equal(transport.finished, false);
  assert.equal(transport._steerClosed, false);
  releaseSend.resolve();

  const [steerRes, execRes] = await Promise.all([steerP, runP]);
  assert.equal(steerRes.status, "started");
  const payload = JSON.parse(execRes.stdout);
  assert.equal(payload.runId, "run_b");
  assert.equal(payload.reply, "B");
  assert.equal(payload.output, "fresh-B");
  assert.deepEqual(waitLog, ["wait(run_1)", "settle(run_1)", "wait(run_b)", "settle(run_b)"]);
});

test("PR1-B: 旧子任务完成唤醒与人工纠偏并发交错 → 不回退旧结果、不丢新 run", async () => {
  const sendEntered = deferred();
  const releaseSend = deferred();
  const { transport } = mkTransport({
    t3_thread_send: async (args) => {
      sendEntered.resolve();
      await releaseSend.promise;
      return { threadId: args.threadId, runId: "run_human_steer", delivery: "started" };
    },
    t3_thread_wait: async (args) => {
      if (args.runId === "run_1" && args.untilDelegatedWorkSettled) {
        await sendEntered.promise;
        return {
          threadId: args.threadId,
          status: "completed",
          resultRun: { runId: "run_old_child_wake", status: "completed", output: "旧子任务结果" },
        };
      }
      if (args.runId === "run_human_steer") {
        return {
          threadId: args.threadId,
          runId: "run_human_steer",
          status: "completed",
          ...(args.untilDelegatedWorkSettled
            ? { resultRun: { runId: "run_human_steer", status: "completed", output: "纠偏新结果" } }
            : {}),
        };
      }
      return { threadId: args.threadId, runId: args.runId, status: "completed" };
    },
    t3_thread_read: async () => ({
      thread: { threadId: "thr_1", status: "completed" },
      items: [mkMsg("旧子任务结果", "run_old_child_wake"), mkMsg("纠偏新结果", "run_human_steer")],
    }),
  });

  const runP = transport.executeTask({ task: { id: "tsk_interleave" }, promptText: "p", workspaceDir: "/tmp/ws", timeoutSec: 5 });
  await sleep(15);
  const steerP = transport.steer("人工改道", { steerId: "st_human" });
  await sendEntered.promise;
  await sleep(40);
  releaseSend.resolve();

  const [, execRes] = await Promise.all([steerP, runP]);
  const payload = JSON.parse(execRes.stdout);
  assert.equal(payload.runId, "run_human_steer");
  assert.equal(payload.reply, "纠偏新结果");
  assert.equal(payload.output, "纠偏新结果");
});

test("PR1-B: waitForRun 决定终态进入最终 t3_thread_read 后迟到的 steer → 返回 too_late 且不向 T3 发送", async () => {
  const readEntered = deferred();
  const releaseRead = deferred();
  const { calls, transport } = mkTransport({
    t3_thread_send: async () => {
      throw new Error("should never call t3_thread_send after terminal commit");
    },
    t3_thread_read: async () => {
      readEntered.resolve();
      await releaseRead.promise;
      return { thread: { threadId: "thr_1", status: "completed" }, items: [mkMsg("done", "run_1")] };
    },
  });

  const runP = transport.executeTask({ task: { id: "tsk_closed" }, promptText: "p", workspaceDir: "/tmp/ws", timeoutSec: 5 });
  await readEntered.promise;
  assert.equal(transport.finished, false, "此时仍在 executeTask 的 t3_thread_read 窗口内");
  assert.equal(transport._steerClosed, true, "waitForRun 返回前必须同步置位 _steerClosed");
  const late = await transport.steer("迟到的纠偏", { steerId: "st_late" });
  releaseRead.resolve();
  await runP;

  assert.equal(late.delivered, false);
  assert.equal(late.status, "too_late");
  assert.equal(late.reason, "too_late");
  assert.equal(calls.filter((c) => c.name === "t3_thread_send").length, 0);
});

test("PR1-B: 切换 run 不重置原始总超时截止时间", async () => {
  let switchCount = 0;
  const { transport } = mkTransport({
    t3_thread_send: async (args) => {
      switchCount += 1;
      return { threadId: args.threadId, runId: `run_sw_${switchCount}`, delivery: "started" };
    },
    t3_thread_wait: async (args) => {
      await sleep(80);
      return { threadId: args.threadId, runId: args.runId, status: "running", timedOut: true };
    },
  });
  transport.activeThreadId = "thr_1";
  transport.currentRunId = "run_1";
  const t0 = Date.now();
  const waitP = transport.waitForRun({ threadId: "thr_1", timeoutMs: 220 });
  const timer = setInterval(() => {
    void transport.steer("switch", { steerId: `sw_${switchCount}` });
  }, 60);
  const res = await waitP;
  clearInterval(timer);
  const elapsed = Date.now() - t0;
  assert.equal(res.timedOut, true);
  assert.ok(elapsed < 600, `总超时应沿用初始截止时间而非切换重置，实际 ${elapsed}ms`);
});

test("PR1-A: auto 超时/断网/未知错误返回 unknown 且严禁换 clientRequestId 重发或回退 restart", async () => {
  const cases = [
    Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    Object.assign(new Error("boom unknown upstream"), { code: "upstream_500" }),
  ];
  for (const err of cases) {
    const { calls, transport } = mkTransport({
      t3_thread_send: async () => { throw err; },
    });
    transport.activeThreadId = "thr_1";
    transport.currentRunId = "run_1";
    const res = await transport.steer("don't duplicate", { steerId: "st_unk" });
    assert.equal(res.delivered, false);
    assert.equal(res.status, "unknown");
    assert.equal(calls.filter((c) => c.name === "t3_thread_send").length, 1, `不应重发或回退: ${err.message}`);
  }
});

test("PR1-A: 仅明确不支持 auto 模式时兼容回退（steer→queue、steer→restart→queue）；非 mode 参数错误不误回退", async () => {
  // 1) invalid_mode -> steer -> NoSteerableRun -> queue
  {
    const { calls, transport } = mkTransport({
      t3_thread_send: async (args) => {
        if (args.mode === "auto") throw Object.assign(new Error('Invalid mode "auto"'), { code: "invalid_mode" });
        if (args.mode === "steer") {
          throw Object.assign(new Error('Thread thr_1 has no running turn that can be steered.'), {
            name: "ThreadManagementNoSteerableRunError",
          });
        }
        assert.equal(args.mode, "queue");
        return { threadId: args.threadId, runId: "run_q", delivery: "queued" };
      },
    });
    transport.activeThreadId = "thr_1";
    transport.currentRunId = "run_1";
    const res = await transport.steer("fb1", { steerId: "fb_1" });
    assert.equal(res.delivered, true);
    assert.equal(res.status, "queued");
    assert.deepEqual(calls.map((c) => c.args.mode), ["auto", "steer", "queue"]);
  }

  // 2) -32602 明确指向 mode/enum -> steer(thread_not_sendable) -> restart(NoSteerableRun) -> queue
  {
    const { calls, transport } = mkTransport({
      t3_thread_send: async (args) => {
        if (args.mode === "auto") {
          throw Object.assign(new Error("Invalid enum value for mode"), { rpcError: { code: -32602 } });
        }
        if (args.mode === "steer") throw Object.assign(new Error("busy"), { code: "thread_not_sendable" });
        if (args.mode === "restart") {
          throw Object.assign(new Error("has no running turn that can be restarted"), { code: "no_steerable_run" });
        }
        assert.equal(args.mode, "queue");
        return { threadId: args.threadId, runId: "run_q2", delivery: "queued" };
      },
    });
    transport.activeThreadId = "thr_1";
    transport.currentRunId = "run_1";
    const res = await transport.steer("fb2", { steerId: "fb_2" });
    assert.equal(res.delivered, true);
    assert.equal(res.status, "queued");
    assert.deepEqual(calls.map((c) => c.args.mode), ["auto", "steer", "restart", "queue"]);
  }

  // 3) -32602 指向 threadId（不是 mode）不得误回退
  {
    const { calls, transport } = mkTransport({
      t3_thread_send: async () => {
        throw Object.assign(new Error("Invalid threadId format"), { rpcError: { code: -32602 } });
      },
    });
    transport.activeThreadId = "thr_1";
    transport.currentRunId = "run_1";
    const res = await transport.steer("fb3", { steerId: "fb_3" });
    assert.equal(res.delivered, false);
    assert.equal(res.status, "unknown");
    assert.deepEqual(calls.map((c) => c.args.mode), ["auto"]);
  }
});

// ===========================================================================
// C: Hub 事务、保留前缀、终态清理、SSE 失效信号、双路径与新旧混跑兼容
// ===========================================================================

test("PR1-C: Hub steer_results 事务校验（枚举/陌生ID/幂等/旧claim拒绝/保留前缀/delivery_hint/SSE/双路径）", async () => {
  const env = await bootHub({ withDevice: false });
  const devReg = await env.owner.post("/api/v1/devices", { id: "dev-sr", name: "Dev SR", max_concurrent: 2 });
  const devClient = new GatewayClient(env.rt.url, { token: devReg.token });
  const sseEvents = [];
  const prevPublish = env.rt.broker.publish.bind(env.rt.broker);
  env.rt.broker.publish = (ev) => {
    sseEvents.push(ev);
    return prevPublish(ev);
  };
  try {
    await devClient.syncDevice(
      "dev-sr",
      [{ key: "w1", name: "W1", platform: "t3", metadata: { steer_mode: "native" }, command: "mock" }],
      { name: "Dev SR" }
    );
    const task = (await env.owner.dispatchTask({ to: "dev-sr--w1", input_text: "work" })).tasks[0];
    const claimed = await devClient.claimTask(task.id);
    const claimToken = claimed.task.claim_token;

    // 保留前缀 sys:steer_result: 与 sys:runtime_transcript: 均禁止 reportActivity 占用
    for (const key of ["sys:steer_result:str_fake", "sys:runtime_transcript:01234567:00:c:0123456789abcdef"]) {
      await assert.rejects(
        () => devClient.reportActivity(task.id, { claimToken, kind: "progress", body: "spoof", dedupe_key: key }),
        (e) => e.status === 400 && e.code === "reserved_dedupe_key"
      );
    }

    const s1 = (await env.owner.steerTask(task.id, { text: "SECRET_STEER_BODY_SHOULD_NOT_LEAK_1" })).steer.steer_id;
    const s2 = (await env.owner.steerTask(task.id, { text: "SECRET_STEER_BODY_SHOULD_NOT_LEAK_2" })).steer.steer_id;
    const s3 = (await env.owner.steerTask(task.id, { text: "unconfirmed steer 3" })).steer.steer_id;

    // 旧/错误 claim_token 上报 steer_results 必须被拒
    await assert.rejects(
      () => devClient.heartbeat(task.id, {
        claimToken: "bad_token",
        steerResults: [{ steer_id: s1, status: "steered", via: "native" }],
      }),
      (e) => e.status === 409 && e.code === "stale_claim"
    );

    const seqBefore = env.rt.store.currentSeq();
    // 混合合法/非法枚举/陌生 id/批内重复
    const hbRes = await devClient.heartbeat(task.id, {
      claimToken,
      steerResults: [
        { steer_id: s1, status: "steered", via: "native" },
        { steer_id: s1, status: "failed", via: "bad_via", reason: "evil" }, // 批内重复，应忽略
        { steer_id: s2, status: "unknown", reason: "timeout" },
        { steer_id: "str_not_pending", status: "steered" }, // 陌生 ID，静默丢弃
        { steer_id: s3, status: "NOT_IN_ENUM" }, // 非法枚举，静默丢弃，不报 500
      ],
    });
    assert.equal(hbRes.ok, true);
    assert.deepEqual(hbRes.pending_steers.map((x) => x.steer_id), [s3], "仅 s3 仍应留在 pending_steers");
    assert.equal(env.rt.store.currentSeq(), seqBefore, "写入 steer_result 系统活动不得推进 changed_seq");

    // 重复提交幂等
    const hbDup = await devClient.heartbeat(task.id, {
      claimToken,
      steerResults: [{ steer_id: s1, status: "steered", via: "native" }],
    });
    assert.equal(hbDup.ok, true);

    // 验证 task.activities_updated 无序号 SSE 信号
    const actEvents = sseEvents.filter((e) => e.type === "task.activities_updated" && e.taskId === task.id);
    assert.ok(actEvents.length >= 1, "应发出无序号 SSE task.activities_updated 信号");
    assert.equal("seq" in actEvents[0], false);

    // delivery_hint 不得被 sys:steer_result: 系统活动污染（仅 progress/finding 自报才能消除）
    const ins = await env.owner.sendTaskInstruction(task.id, { text: "ping" });
    // native 通道直接走 steer；切一个 restart 节点验证 delivery_hint
    await devClient.syncDevice(
      "dev-sr",
      [
        { key: "w1", name: "W1", platform: "t3", metadata: { steer_mode: "native" }, command: "mock" },
        { key: "w2", name: "W2", platform: "cli", metadata: { steer_mode: "restart" }, command: "mock" },
      ],
      { name: "Dev SR" }
    );
    const t2 = (await env.owner.dispatchTask({ to: "dev-sr--w2", input_text: "w2" })).tasks[0];
    const c2 = await devClient.claimTask(t2.id);
    const sR = (await env.owner.steerTask(t2.id, { text: "r1" })).steer.steer_id;
    await devClient.heartbeat(t2.id, {
      claimToken: c2.task.claim_token,
      steerResults: [{ steer_id: sR, status: "started", via: "restart" }],
    });
    const ins2 = await env.owner.sendTaskInstruction(t2.id, { text: "note" });
    assert.ok(ins2.delivery_hint, "sys:steer_result 系统活动不得消除 delivery_hint");
    assert.equal(ins.channel, "native_steer");

    // 终态清理：未确认的 s3 必须补记固定中文文案「任务已结束，纠偏未送达执行」
    await devClient.complete(task.id, { claimToken, summary: "ok", text: "done" });
    const acts = (await env.owner.listTaskActivities(task.id, { scope: "task" })).activities;
    const byKey = new Map(acts.map((a) => [a.dedupe_key, a]));
    assert.equal(byKey.get(`${STEER_RESULT_DEDUPE_PREFIX}${s1}`)?.kind, "system");
    assert.equal(byKey.get(`${STEER_RESULT_DEDUPE_PREFIX}${s1}`)?.source_type, "system");
    assert.match(byKey.get(`${STEER_RESULT_DEDUPE_PREFIX}${s1}`)?.body || "", /已送入当前运行/);
    assert.match(byKey.get(`${STEER_RESULT_DEDUPE_PREFIX}${s2}`)?.body || "", /未确认/);
    assert.equal(byKey.get(`${STEER_RESULT_DEDUPE_PREFIX}${s3}`)?.body, STEER_TERMINAL_UNCONFIRMED_BODY);
    assert.equal(JSON.stringify(acts).includes("SECRET_STEER_BODY_SHOULD_NOT_LEAK"), false, "活动文案不得回显纠偏正文");

    // 3) 兼容校验：withDevice=false 时无内嵌客户端
    assert.equal(env.rt.deviceDaemon, null);
  } finally {
    await env.done();
  }
});

test("PR1-C: 同进程内嵌客户端、旧 Device 混跑与新 Device + 旧 Hub 混跑兼容", async () => {
  // 1) 同进程内嵌客户端（createInProcessDeviceClient）支持 steer_results
  const env = await bootHub({ withDevice: true });
  try {
    const devId = env.rt.deviceDaemon.deviceId;
    const agents = env.rt.store.listAgents({ device_id: devId });
    let agentId = agents[0]?.id;
    if (!agentId) {
      env.rt.store.createAgent({
        id: `${devId}--t3p`,
        name: "T3 InProc",
        kind: "device-worker",
        device_id: devId,
        enabled: true,
        metadata: { worker_key: "t3p", steer_mode: "native" },
      });
      agentId = `${devId}--t3p`;
    } else {
      env.rt.store.updateAgent(agentId, { metadata: { ...(agents[0].metadata || {}), steer_mode: "native" } });
    }
    const task = (await env.owner.dispatchTask({ to: agentId, input_text: "inproc" })).tasks[0];
    const inProc = env.rt.store;
    assert.ok(inProc);
    const ts = env.rt.taskService;
    const claimed = ts.claimTaskById(task.id, { claimant: agentId, allowedAgentIds: [agentId] });
    const sId = (await env.owner.steerTask(task.id, { text: "inproc steer" })).steer.steer_id;
    // 借用内嵌 device daemon 的 client 走 createInProcessDeviceClient
    const hb = await env.rt.deviceDaemon.client.heartbeat(task.id, {
      claimToken: claimed.claim_token,
      steerResults: [{ steer_id: sId, status: "queued", via: "queued" }],
    });
    assert.equal(hb.ok, true);
    assert.equal(hb.pending_steers.length, 0);
    const acts = ts.listTaskActivities(task.id, { scope: "task" }).activities;
    assert.equal(acts.find((a) => a.dedupe_key === `${STEER_RESULT_DEDUPE_PREFIX}${sId}`)?.kind, "system");

    // 2) 旧 Device（不传 steer_results）+ 新 Hub 兼容
    const tOldDev = (await env.owner.dispatchTask({ to: agentId, input_text: "olddev" })).tasks[0];
    const cOldDev = ts.claimTaskById(tOldDev.id, { claimant: agentId, allowedAgentIds: [agentId] });
    const sOldDev = (await env.owner.steerTask(tOldDev.id, { text: "old" })).steer.steer_id;
    const hbOld = await env.rt.deviceDaemon.client.heartbeat(tOldDev.id, {
      claimToken: cOldDev.claim_token,
      ackSteerIds: [sOldDev],
    });
    assert.equal(hbOld.ok, true);
    assert.equal(hbOld.pending_steers.length, 0);

    // 3) 终态 fail / cancel 清理未确认 pending_steers
    const tFail = (await env.owner.dispatchTask({ to: agentId, input_text: "fail" })).tasks[0];
    const cFail = ts.claimTaskById(tFail.id, { claimant: agentId, allowedAgentIds: [agentId] });
    const sFail = (await env.owner.steerTask(tFail.id, { text: "f" })).steer.steer_id;
    ts.fail(tFail.id, { actorId: agentId, claimToken: cFail.claim_token, error: "boom", retryable: false });
    const failActs = ts.listTaskActivities(tFail.id, { scope: "task" }).activities;
    assert.equal(failActs.find((a) => a.dedupe_key === `${STEER_RESULT_DEDUPE_PREFIX}${sFail}`)?.body, STEER_TERMINAL_UNCONFIRMED_BODY);

    const tCancel = (await env.owner.dispatchTask({ to: agentId, input_text: "cancel" })).tasks[0];
    ts.claimTaskById(tCancel.id, { claimant: agentId, allowedAgentIds: [agentId] });
    const sCancel = (await env.owner.steerTask(tCancel.id, { text: "c" })).steer.steer_id;
    ts.cancel(tCancel.id, { fromNode: "owner", reason: "stop" });
    const cancelActs = ts.listTaskActivities(tCancel.id, { scope: "task" }).activities;
    assert.equal(cancelActs.find((a) => a.dedupe_key === `${STEER_RESULT_DEDUPE_PREFIX}${sCancel}`)?.body, STEER_TERMINAL_UNCONFIRMED_BODY);
  } finally {
    await env.done();
  }

  // 4) 新 Device（发 steer_results）+ 旧 Hub（忽略未知字段）兼容
  const receivedBodies = [];
  const legacyHub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, task: { id: "t1", state: "working" }, pending_steers: [] }));
  });
  await new Promise((r) => legacyHub.listen(0, "127.0.0.1", r));
  try {
    const port = legacyHub.address().port;
    const gc = new GatewayClient(`http://127.0.0.1:${port}`, { token: "dev_tok" });
    const res = await gc.heartbeat("t1", {
      claimToken: "ct_1",
      ackSteerIds: ["str_1"],
      steerResults: [{ steer_id: "str_1", status: "steered", via: "native" }],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(receivedBodies[0].steer_results, [{ steer_id: "str_1", status: "steered", via: "native" }]);
  } finally {
    await new Promise((r) => legacyHub.close(r));
  }
});

test("PR1-C: DeviceDaemon.drainNativeSteers 日志脱敏且终态前尽力 flush steer_results", async () => {
  const env = await bootHub({ withDevice: false });
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-steer-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-steer-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-steer-ws-"));
  const logs = [];
  const logger = {
    info: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
    log: (m) => logs.push(String(m)),
  };
  try {
    const t3Dir = path.join(homeDir, ".t3", "userdata");
    fs.mkdirSync(t3Dir, { recursive: true });
    fs.writeFileSync(path.join(t3Dir, "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:41234", port: 41234, pid: process.pid }));
    writeT3McpCredential(devDir, {
      base_dir: path.join(homeDir, ".t3"),
      access_token: "tok_dummy_12345678",
      scope: "orchestration:operate",
      client_id: "c1",
      issued_at: Date.now(),
      expires_at: Date.now() + 86400_000,
    });
    const devReg = await env.owner.post("/api/v1/devices", { id: "dev-dd", name: "Dev DD", max_concurrent: 2 });
    const fakeTransport = () => {
      const waitGate = deferred();
      return {
        activeThreadId: "",
        launched: false,
        getObservedRunIds: () => ["run_1"],
        readPulse: async () => null,
        interrupt: async () => {},
        async executeTask({ onSessionId }) {
          this.activeThreadId = "thr_dd";
          this.launched = true;
          onSessionId?.("thr_dd");
          await waitGate.promise;
          return { code: 0, stdout: JSON.stringify({ threadId: "thr_dd", runId: "run_1", status: "completed", reply: "ok" }), stderr: "", sessionId: "thr_dd", launched: true };
        },
        async steer() {
          // 模拟超时返回 unknown，紧接着允许任务收尾以验证终态前 flush
          setTimeout(() => waitGate.resolve(), 10);
          return { delivered: false, status: "unknown", reason: "timeout" };
        },
      };
    };
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-dd",
      hubUrl: env.rt.url,
      token: devReg.token,
      heartbeatIntervalMs: 10_000, // 刻意拉长，确保靠立即/终态 flush 送达
      pollTimeoutSec: 1,
      homeDir,
      env: {},
      logger,
      t3McpTransportFactory: fakeTransport,
      inspectT3ThreadFn: async () => null,
    });
    saveWorkersJson(devDir, [{
      key: "t3",
      name: "T3",
      platform: "t3",
      command: "mock-t3 -",
      resume_command: "mock-t3 -",
      cwd: workspace,
      approval_policy: "never",
    }]);
    await daemon.syncNow();
    const task = (await env.owner.dispatchTask({ to: "dev-dd--t3", input_text: "go" })).tasks[0];
    await daemon.runOnce();
    await waitFor(() => env.rt.store.getTask(task.id)?.state === "working", { label: "working" });
    await sleep(30);
    const steerId = (await env.owner.steerTask(task.id, { text: "TOP_SECRET_CORRECTION_XYZ" })).steer.steer_id;
    // runOnce() 未启长轮询，手动模拟 poll 收到 control 纠偏信号并走 deliverSteers -> drainNativeSteers
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    const finalTask = env.rt.store.getTask(task.id);
    assert.equal(finalTask.state, "completed");
    const acts = (await env.owner.listTaskActivities(task.id, { scope: "task" })).activities;
    const srAct = acts.find((a) => a.dedupe_key === `${STEER_RESULT_DEDUPE_PREFIX}${steerId}`);
    assert.ok(srAct, "失败/unknown 纠偏也必须在 Hub 留下 system 活动");
    assert.equal(srAct.kind, "system");
    assert.match(srAct.body, /未确认/);
    assert.ok(logs.some((l) => l.includes(steerId) && l.includes("status=unknown") && l.includes("reason=timeout")), "daemon 日志应记录结构化纠偏结果");
    assert.equal(logs.some((l) => l.includes("TOP_SECRET_CORRECTION_XYZ")), false, "daemon 日志严禁包含纠偏正文");
    await daemon.stop().catch(() => {});
  } finally {
    await env.done();
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
