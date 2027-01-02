import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { sleepAbortable } from "../src/client/task-runner.mjs";
import { LongPollBroker, collectDeviceControlSignals, normalizePollIdList } from "../src/core/broker.mjs";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await pred());
}

function wrapCountingClient(client) {
  const polls = [];
  const heartbeats = [];
  const wrapped = new Proxy(client, {
    get(target, prop) {
      if (prop === "pollDevice") {
        return async (devId, opts = {}) => {
          polls.push({
            at: Date.now(),
            mode: opts.mode || "full",
            activeTaskIds: [...(opts.activeTaskIds || [])],
            seenSteerIds: [...(opts.seenSteerIds || [])],
          });
          return await target.pollDevice(devId, opts);
        };
      }
      if (prop === "heartbeat") {
        return async (taskId, opts = {}) => {
          const res = await target.heartbeat(taskId, opts);
          heartbeats.push({ at: Date.now(), taskId, opts, res });
          return res;
        };
      }
      const val = target[prop];
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return { client: wrapped, polls, heartbeats };
}

test("1. 满载并发下毫秒级 cancel 触达（0 漏取消、不因排队 submitted 空转、槽位释放即切回 full）", async () => {
  const hubDir = mkTmp("ah-p3-cancel-hub-");
  const devDir = mkTmp("ah-p3-cancel-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_cancel" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_cancel" });
    const reg = await pairTestDevice(owner, { id: "box-cancel", name: "Box Cancel", max_concurrent: 2 });
    const rawDevClient = new GatewayClient(rt.url, { token: reg.token });
    const { client: countingClient, polls } = wrapCountingClient(rawDevClient);

    saveWorkersJson(devDir, [
      { key: "w1", name: "W1", platform: "generic", command: "mock-w1 {prompt}", approval_policy: "never", enabled: true },
      { key: "w2", name: "W2", platform: "generic", command: "mock-w2 {prompt}", approval_policy: "never", enabled: true },
      { key: "w3", name: "W3", platform: "generic", command: "mock-w3 {prompt}", approval_policy: "never", enabled: true },
      { key: "w4", name: "W4", platform: "generic", command: "mock-w4 {prompt}", approval_policy: "never", enabled: true },
    ]);

    const startedTasks = new Set();
    const abortedTasks = new Map();
    const completedTasks = [];
    const gates = new Map();

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-cancel",
      hubUrl: rt.url,
      token: reg.token,
      client: countingClient,
      maxConcurrent: 2,
      pollTimeoutSec: 20,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      runner: async (_cmd, stdinText, _timeout, _cwd, taskEnv, opts = {}) => {
        const tid = taskEnv.AH_TASK_ID;
        startedTasks.add(tid);
        if (tid === t1 || tid === t2) {
          await new Promise((resolve) => {
            gates.set(tid, resolve);
            if (opts.signal?.aborted) {
              abortedTasks.set(tid, Date.now());
              resolve();
              return;
            }
            opts.signal?.addEventListener(
              "abort",
              () => {
                abortedTasks.set(tid, Date.now());
                resolve();
              },
              { once: true }
            );
          });
          if (opts.signal?.aborted) {
            return { code: null, signal: "SIGTERM", stdout: "", stderr: "canceled", timedOut: false };
          }
          completedTasks.push(tid);
          return { code: 0, stdout: JSON.stringify({ result: `done:${tid}` }), stderr: "" };
        }
        completedTasks.push(tid);
        return { code: 0, stdout: JSON.stringify({ result: `queued-done:${tid}` }), stderr: "" };
      },
    });

    // 先完成首次 syncNow 注册 Agent，再派发 2 个长任务填满 maxConcurrent=2 并排队 2 个 submitted 任务
    await daemon.syncNow();
    const d1 = await owner.dispatchTask({ to: "box-cancel--w1", title: "T1", input_text: "run t1" });
    const d2 = await owner.dispatchTask({ to: "box-cancel--w2", title: "T2", input_text: "run t2" });
    const d3 = await owner.dispatchTask({ to: "box-cancel--w3", title: "T3", input_text: "run t3" });
    const d4 = await owner.dispatchTask({ to: "box-cancel--w4", title: "T4", input_text: "run t4" });
    const t1 = d1.tasks[0].id;
    const t2 = d2.tasks[0].id;
    const t3 = d3.tasks[0].id;
    const t4 = d4.tasks[0].id;

    const loopP = daemon.start();
    try {
      const bothRunning = await waitUntil(() => startedTasks.has(t1) && startedTasks.has(t2), 3000, 10);
      assert.equal(bothRunning, true, "t1 与 t2 应同时占满 2 个并发槽位");

      // 等待 daemon 进入 control_only 挂起，并额外排队第 5 个任务验证不会触发 0ms 空转
      await waitUntil(() => polls.some((p) => p.mode === "control_only"), 2000, 10);
      await owner.dispatchTask({ to: "box-cancel--w3", title: "T5", input_text: "run t5" });
      await sleepAbortable(220);

      const pollsDuringFull = polls.filter((p) => p.mode === "control_only").length;
      assert.ok(pollsDuringFull >= 1 && pollsDuringFull <= 2, `满载有排队 submitted 任务时 control_only 不得空转，实测 ${pollsDuringFull}`);
      assert.equal(rt.broker.isDeviceConnected("box-cancel"), true, "满载挂起 control_only 期间设备必须保持 connected=true");
      assert.equal(rt.broker.isDeviceOnline(rt.store.getDevice("box-cancel")), true, "满载挂起期间设备必须保持 online=true");

      // 在 60s 心跳盲区发起 cancel，验证 <500ms 触达中止 t1 并立即切回 full 领走排队任务
      const cancelAt = Date.now();
      await owner.cancelTask(t1, "owner_abort_now");
      const t1Aborted = await waitUntil(() => abortedTasks.has(t1), 1500, 10);
      assert.equal(t1Aborted, true, "运行中的 t1 必须收到 abort 信号退出");
      const latencyMs = abortedTasks.get(t1) - cancelAt;
      assert.ok(latencyMs < 500, `满载 cancel 触达延迟应 < 500ms，实测 ${latencyMs}ms`);

      const queuedClaimed = await waitUntil(
        () => completedTasks.includes(t3) || completedTasks.includes(t4),
        2000,
        10
      );
      assert.equal(queuedClaimed, true, "t1 槽位释放后应立即中止 control_only 并切回 full 认领排队任务");

      // 放行 t2 并等待全部排队任务完成
      gates.get(t2)?.();
      const allQueuedDone = await waitUntil(
        () => completedTasks.includes(t2) && completedTasks.includes(t3) && completedTasks.includes(t4),
        3000,
        15
      );
      assert.equal(allQueuedDone, true, "放行 t2 后全部排队任务应顺利完成");
      assert.equal((await owner.getTask(t1)).task.state, "canceled");
    } finally {
      for (const rel of gates.values()) rel();
      await daemon.stop({ graceMs: 300 });
      await loopP.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("2. 满载并发下毫秒级 steer 触达（restart 分档 + 幂等去重 + 立即 ack 清空）", async () => {
  const hubDir = mkTmp("ah-p3-steer-hub-");
  const devDir = mkTmp("ah-p3-steer-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_steer" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_steer" });
    const reg = await pairTestDevice(owner, { id: "box-steer", name: "Box Steer", max_concurrent: 2 });
    const rawDevClient = new GatewayClient(rt.url, { token: reg.token });
    const { client: countingClient, polls, heartbeats } = wrapCountingClient(rawDevClient);

    saveWorkersJson(devDir, [
      {
        key: "coder",
        name: "Coder",
        platform: "generic",
        command: "mock-coder run --prompt-file {prompt_file}",
        resume_command: "mock-coder resume {session} --prompt-file {prompt_file}",
        approval_policy: "never",
        enabled: true,
      },
      {
        key: "blocker",
        name: "Blocker",
        platform: "generic",
        command: "mock-blocker {prompt}",
        approval_policy: "never",
        enabled: true,
      },
    ]);

    let releaseBlocker = null;
    const blockerGate = new Promise((r) => { releaseBlocker = r; });
    const started = new Set();
    let coderAttempts = 0;
    let firstAttemptAbortedAt = 0;
    const coderPrompts = [];
    const coderCmds = [];
    let coderTaskId = "";
    let blockerTaskId = "";

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-steer",
      hubUrl: rt.url,
      token: reg.token,
      client: countingClient,
      maxConcurrent: 2,
      pollTimeoutSec: 20,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      runner: async (cmd, _stdin, _timeout, _cwd, taskEnv, opts = {}) => {
        const tid = taskEnv.AH_TASK_ID;
        started.add(tid);
        if (tid === blockerTaskId) {
          await new Promise((resolve) => {
            blockerGate.then(resolve);
            opts.signal?.addEventListener("abort", resolve, { once: true });
          });
          return { code: 0, stdout: JSON.stringify({ result: "blocker_done" }), stderr: "" };
        }
        coderAttempts += 1;
        coderCmds.push(cmd);
        const promptFile = path.join(devDir, "runs", tid, "prompt.txt");
        coderPrompts.push(fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "");
        if (coderAttempts === 1) {
          opts.onStdoutLine?.(JSON.stringify({ session_id: "sess_steer_p3" }));
          await new Promise((resolve) => {
            if (opts.signal?.aborted) {
              firstAttemptAbortedAt = Date.now();
              resolve();
              return;
            }
            opts.signal?.addEventListener(
              "abort",
              () => {
                firstAttemptAbortedAt = Date.now();
                resolve();
              },
              { once: true }
            );
          });
          return { code: null, signal: "SIGTERM", stdout: "", stderr: "steer_restart", timedOut: false };
        }
        // 第二次尝试稍微停留一小段，验证期间不会重复执行同一 steer_id 且 ack 已立刻清空服务端 pending_steers
        await sleepAbortable(120, opts.signal);
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess_steer_p3", result: "已改用方案C" }),
          stderr: "",
        };
      },
    });

    await daemon.syncNow();
    const dCoder = await owner.dispatchTask({ to: "box-steer--coder", title: "Coder Task", input_text: "初始实现" });
    const dBlock = await owner.dispatchTask({ to: "box-steer--blocker", title: "Blocker Task", input_text: "占满槽位" });
    coderTaskId = dCoder.tasks[0].id;
    blockerTaskId = dBlock.tasks[0].id;

    const loopP = daemon.start();
    try {
      const bothStarted = await waitUntil(() => started.has(coderTaskId) && started.has(blockerTaskId), 3000, 10);
      assert.equal(bothStarted, true, "两个并发任务应同时跑满 maxConcurrent=2");
      await waitUntil(() => polls.some((p) => p.mode === "control_only"), 2000, 10);

      const steerSentAt = Date.now();
      const steerRes = await owner.steerTask(coderTaskId, { text: "改用方案C" });
      assert.equal(steerRes.steer_mode, "restart");

      const restarted = await waitUntil(() => coderAttempts >= 2, 1500, 10);
      assert.equal(restarted, true, "应中断首次 attempt 并立刻以 restart 续跑");
      const latencyMs = firstAttemptAbortedAt - steerSentAt;
      assert.ok(latencyMs < 500, `满载 steer 触达延迟应 < 500ms，实测 ${latencyMs}ms`);

      const acked = await waitUntil(
        () => rt.store.getTask(coderTaskId)?.progress?.pending_steers === undefined,
        1500,
        10
      );
      assert.equal(acked, true, "restart 续跑后应立即触发 flush 心跳清空服务端 pending_steers");

      const done = await waitUntil(
        () => rt.store.getTask(coderTaskId)?.state === "completed",
        3000,
        15
      );
      assert.equal(done, true);
      const finalTask = (await owner.getTask(coderTaskId)).task;
      assert.equal(coderAttempts, 2, "同一 steer_id 绝不能重复执行");
      assert.equal(finalTask.receipt.data.steered_via, "restart");
      assert.ok(coderCmds[1].includes("sess_steer_p3"), "二次续跑应复用 session_id");
      assert.ok(coderPrompts[1].includes("改用方案C"), "二次续跑 prompt 应包含纠偏文本");
      assert.equal(finalTask.progress?.pending_steers, undefined);
      assert.ok(heartbeats.some((h) => (h.opts.ackSteerIds || []).includes(steerRes.steer.steer_id)));
    } finally {
      releaseBlocker?.();
      await daemon.stop({ graceMs: 300 });
      await loopP.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("3. 满载期间 refresh_capabilities(带 refresh_worker_key + forceSync) 与 workspace_apply 实时生效", async () => {
  const hubDir = mkTmp("ah-p3-ctrl-hub-");
  const devDir = mkTmp("ah-p3-ctrl-dev-");
  const homeDir = mkTmp("ah-p3-ctrl-home-");
  const customRoot = path.join(homeDir, "projects");
  fs.mkdirSync(path.join(customRoot, "repo-alpha"), { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_ctrl" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_ctrl" });
    const reg = await pairTestDevice(owner, { id: "box-ctrl", name: "Box Ctrl", max_concurrent: 1 });
    const rawDevClient = new GatewayClient(rt.url, { token: reg.token });
    const { client: countingClient, polls } = wrapCountingClient(rawDevClient);

    saveWorkersJson(devDir, [
      {
        key: "opencode",
        name: "OpenCode",
        platform: "opencode",
        command: "mock-opencode {prompt}",
        approval_policy: "never",
        enabled: true,
      },
      {
        key: "claude",
        name: "Claude",
        platform: "claude",
        command: "mock-claude {prompt}",
        approval_policy: "never",
        enabled: true,
      },
    ]);

    const probeCalls = [];
    let releaseBusy = null;
    const busyGate = new Promise((r) => { releaseBusy = r; });
    let busyStarted = false;

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-ctrl",
      hubUrl: rt.url,
      token: reg.token,
      client: countingClient,
      homeDir,
      maxConcurrent: 1,
      pollTimeoutSec: 20,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      allowRemoteWorkspaceEdit: true,
      validateWorker: null,
      probeModelsFn: async (spec, _bin, { reason }) => {
        probeCalls.push({ key: spec.key, reason });
        if (spec.key === "opencode") {
          const model = reason === "remote" ? "openai/gpt-5.4-pro" : "openai/gpt-5.3";
          return {
            authoritative: true,
            detected_model: model,
            models: [model, "anthropic/claude-sonnet-4-6"],
          };
        }
        return {
          authoritative: true,
          detected_model: "claude-sonnet-4-6",
          models: ["claude-sonnet-4-6"],
        };
      },
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        busyStarted = true;
        await new Promise((resolve) => {
          busyGate.then(resolve);
          opts.signal?.addEventListener("abort", resolve, { once: true });
        });
        return { code: 0, stdout: JSON.stringify({ result: "busy_ok" }), stderr: "" };
      },
    });

    await daemon.syncNow();
    await owner.dispatchTask({ to: "box-ctrl--claude", title: "Busy", input_text: "hold slot" });
    const loopP = daemon.start();
    try {
      assert.equal(await waitUntil(() => busyStarted, 3000, 10), true);
      await waitUntil(() => polls.some((p) => p.mode === "control_only"), 2000, 10);
      // 等待 startup 探测结束后再统计远端局部刷新调用
      await waitUntil(() => rt.store.getAgent("box-ctrl--opencode")?.detected_model === "openai/gpt-5.3", 2000, 10);
      probeCalls.length = 0;

      // 3a) 满载触发单 Worker refresh-capabilities，验证正确读取 refresh_worker_key 并 forceSync
      const refRes = await owner.post("/api/v1/devices/box-ctrl/refresh-capabilities", { worker_key: "opencode" });
      assert.equal(refRes.queued, true);
      assert.equal(refRes.worker_key, "opencode");

      const refreshed = await waitUntil(
        () => rt.store.getAgent("box-ctrl--opencode")?.detected_model === "openai/gpt-5.4-pro",
        2000,
        15
      );
      assert.equal(refreshed, true, "满载下经 control_only 应触发并同步单 Worker 能力刷新");
      assert.deepEqual(
        probeCalls.filter((c) => c.reason === "remote").map((c) => c.key),
        ["opencode"],
        "应精确只探测 refresh_worker_key 指定的 opencode"
      );

      // 3b) 满载下通过统一 /settings 修改单工具工作区根目录，验证 control_only 正确执行
      const wsRes = await owner.post("/api/v1/devices/box-ctrl/settings", {
        worker_workspace_root: {
          worker_key: "claude",
          mode: "custom",
          path: customRoot,
        },
      });
      assert.equal(wsRes.pending, true);

      const applied = await waitUntil(() => {
        const w = loadWorkersJson(devDir).find((item) => item.key === "claude");
        const ag = rt.store.getAgent("box-ctrl--claude");
        return w?.workspace_root === customRoot && Array.isArray(ag?.workspaces) && ag.workspaces.includes("repo-alpha");
      }, 2000, 15);
      assert.equal(applied, true, "满载下经 control_only 应立即将 worker_workspace_root 落盘并同步 repo-alpha 到中台");
    } finally {
      releaseBusy?.();
      await daemon.stop({ graceMs: 300 });
      await loopP.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("4. 越权与防空转边界：跨设备任务不泄露、InProcess control_only 与心跳响应瘦身、Broker since=0 不假唤醒", async () => {
  const hubDir = mkTmp("ah-p3-sec-hub-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_sec" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_sec" });
    const regA = await pairTestDevice(owner, { id: "dev-a", name: "Dev A" });
    const regB = await pairTestDevice(owner, { id: "dev-b", name: "Dev B" });
    const devA = new GatewayClient(rt.url, { token: regA.token });
    const devB = new GatewayClient(rt.url, { token: regB.token });

    await devA.syncDevice("dev-a", [
      { key: "w", name: "WA", command: "mock {prompt}", resume_command: "mock-res {session}", metadata: { steer_mode: "restart" }, enabled: true },
    ]);
    await devB.syncDevice("dev-b", [
      { key: "w", name: "WB", command: "mock {prompt}", resume_command: "mock-res {session}", metadata: { steer_mode: "restart" }, enabled: true },
    ]);

    const hugeInput = "BIG_INPUT_TEXT_".repeat(400);
    const tA = (await owner.dispatchTask({
      to: "dev-a--w",
      title: "Task A",
      input_text: hugeInput,
      params: { extra_blob: "X".repeat(1000) },
      attachments: ["hub://files/fil_dummy"],
    })).tasks[0];
    const tB = (await owner.dispatchTask({
      to: "dev-b--w",
      title: "Task B",
      input_text: "secret B",
    })).tasks[0];

    const claimA = await devA.claimTask(tA.id);
    const claimB = await devB.claimTask(tB.id);
    await owner.cancelTask(tB.id, "canceled_b");
    await owner.steerTask(tA.id, { text: "steer_a_1" });

    // 4a) 设备 A 传入设备 B 的 active_task_ids，绝不泄露设备 B 的 canceled 状态
    const pollA = await devA.pollDevice("dev-a", {
      since: 0,
      timeout: 0,
      mode: "control_only",
      activeTaskIds: [tA.id, tB.id, "tsk_nonexistent"],
    });
    assert.equal(pollA.mode, "control_only");
    assert.equal(pollA.pending_count, 0);
    assert.deepEqual(pollA.tasks, []);
    assert.equal(pollA.canceled_task_ids, undefined, "设备 A 不得收到设备 B 的取消任务 ID");
    assert.equal(pollA.pending_steers?.length, 1);
    assert.equal(pollA.pending_steers[0].task_id, tA.id);
    const steerIdA = pollA.pending_steers[0].steers[0].steer_id;

    // 已见过该 steer_id 后再轮询 control_only，不应重复返回
    const pollA2 = await devA.pollDevice("dev-a", {
      since: pollA.seq,
      timeout: 0,
      mode: "control_only",
      activeTaskIds: [tA.id, tB.id],
      seenSteerIds: [steerIdA],
    });
    assert.equal(pollA2.pending_steers, undefined);

    // 4b) HTTP 心跳响应瘦身校验
    const hbHttp = await devA.heartbeat(tA.id, {
      claimToken: claimA.task.claim_token,
      progress: { stage: "running", step: 2 },
    });
    assert.equal(hbHttp.ok, true);
    assert.equal(hbHttp.task.id, tA.id);
    assert.equal(hbHttp.task.state, "working");
    assert.ok(Number(hbHttp.task.lease_until) > Date.now());
    assert.ok(Number(hbHttp.task.updated_at) > 0);
    assert.equal(hbHttp.task.progress.step, 2);
    assert.equal(hbHttp.task.input_text, undefined, "HTTP heartbeat 不应重复回传大段 input_text");
    assert.equal(hbHttp.task.params, undefined, "HTTP heartbeat 不应重复回传 params");
    assert.equal(hbHttp.task.attachments, undefined, "HTTP heartbeat 不应重复回传 attachments");
    assert.equal(hbHttp.pending_steers.length, 1);

    // 4c) InProcessDeviceClient control_only 与心跳瘦身校验
    const inProc = createInProcessDeviceClient({
      store: rt.store,
      taskService: rt.taskService,
      broker: rt.broker,
      configDir: hubDir,
      deviceId: "dev-a",
    });
    // 为 dev-a 再派一条 queued 任务，验证 control_only 绝不查询/返回 submitted 任务
    await owner.dispatchTask({ to: "dev-a--w", title: "Queued A", input_text: "wait" });
    const inPoll = await inProc.pollDevice("dev-a", {
      since: 0,
      timeout: 0,
      mode: "control_only",
      activeTaskIds: [tA.id, tB.id],
    });
    assert.equal(inPoll.mode, "control_only");
    assert.equal(inPoll.pending_count, 0);
    assert.deepEqual(inPoll.tasks, []);
    assert.equal(inPoll.canceled_task_ids, undefined);
    assert.equal(inPoll.pending_steers?.[0]?.task_id, tA.id);

    const inHb = await inProc.heartbeat(tA.id, {
      claimToken: claimA.task.claim_token,
      ackSteerIds: [steerIdA],
    });
    assert.equal(inHb.ok, true);
    assert.equal(inHb.task.state, "working");
    assert.ok(Number(inHb.task.lease_until) > Date.now());
    assert.equal(inHb.task.input_text, undefined, "InProcess heartbeat 不应回传 input_text");
    assert.equal(inHb.pending_steers.length, 0);

    // 4d) LongPollBroker: scope="device_control" 在 since=0 且 curSeq>0 时不假唤醒，且 task.created 不唤醒
    const freshBroker = new LongPollBroker(rt.store);
    freshBroker.publish({ type: "task.steered", seq: rt.store.nextSeq(), deviceId: "dev-a", agentId: "dev-a--w" });
    let wokeEarly = false;
    const waitP = freshBroker.waitForChange({
      scope: "device_control",
      sinceSeq: 0,
      timeoutSec: 2,
      deviceId: "dev-a",
      agentIds: ["dev-a--w"],
    }).then((res) => {
      wokeEarly = Boolean(res.woke && res.immediate);
      return res;
    });
    await sleepAbortable(40);
    assert.equal(wokeEarly, false, "device_control 在 since=0 时绝不得因历史 curSeq>0 假唤醒");
    freshBroker.publish({ type: "task.created", seq: rt.store.nextSeq(), deviceId: "dev-a", agentId: "dev-a--w" });
    let wokeOnCreated = false;
    void waitP.then((r) => { wokeOnCreated = r.woke; });
    await sleepAbortable(40);
    assert.equal(wokeOnCreated, false, "task.created 绝不得唤醒 device_control");
    freshBroker.publish({ type: "task.canceled", seq: rt.store.nextSeq(), deviceId: "dev-a", agentId: "dev-a--w" });
    const finalWait = await waitP;
    assert.equal(finalWait.woke, true);
    assert.equal(finalWait.event.type, "task.canceled");

    // 4e) collectDeviceControlSignals 单测验证 claimB 后被租约回收重回 submitted 也可被感知
    assert.equal(claimB.task.state, "working");
    const sigCheck = collectDeviceControlSignals({
      store: rt.store,
      deviceId: "dev-b",
      agentIds: ["dev-b--w"],
      activeTaskIds: [tB.id],
    });
    assert.deepEqual(sigCheck.canceled_task_ids, [tB.id]);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  }
});

test("5. Stale-session 重建支持 cancel/steer + 晚到 steer 持久化新 session_id", async () => {
  const hubDir = mkTmp("ah-p3-edge-hub-");
  const devDir = mkTmp("ah-p3-edge-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_edge" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_edge" });
    const reg = await pairTestDevice(owner, { id: "box-edge", name: "Box Edge", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: reg.token });

    saveWorkersJson(devDir, [
      {
        key: "cli",
        name: "CLI",
        platform: "claude",
        command: "mock-cli -p {prompt_file}",
        resume_command: "mock-cli -r {session} -p {prompt_file}",
        approval_policy: "never",
        enabled: true,
      },
    ]);

    // 5a) 预置过期会话，触发 stale-session 重建，在重建进程运行期间经 control_only 发起 cancel -> 重建子进程必须被 signal 立即中止
    let phase = "stale_cancel";
    let rebuildStarted = false;
    let rebuildAborted = false;
    let rebuildHadSignal = false;
    let attemptIndex = 0;

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-edge",
      hubUrl: rt.url,
      token: reg.token,
      client: devClient,
      maxConcurrent: 1,
      pollTimeoutSec: 20,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      validateWorker: null,
      runner: async (cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        attemptIndex += 1;
        if (phase === "stale_cancel") {
          if (attemptIndex === 1) {
            // 第一轮模拟过期 session 报错，触发 stale-session 重建
            return {
              code: 1,
              stdout: "",
              stderr: "No conversation found with session id old_expired_sess",
              timedOut: false,
            };
          }
          // 重建轮次：验证收到了非空 AbortSignal，并在挂起期间能被 cancel 中止
          rebuildHadSignal = Boolean(opts.signal);
          rebuildStarted = true;
          await new Promise((resolve) => {
            if (opts.signal?.aborted) {
              rebuildAborted = true;
              resolve();
              return;
            }
            opts.signal?.addEventListener(
              "abort",
              () => {
                rebuildAborted = true;
                resolve();
              },
              { once: true }
            );
          });
          return { code: null, signal: "SIGTERM", stdout: "", stderr: "aborted", timedOut: false };
        }

        // 5b) 晚到 steer 产出新 session_id 持久化验证
        if (attemptIndex === 1) {
          // 模拟主运行刚结束瞬间通过钩子送入晚到 steer（在 drainPendingRestartSteers 之前到达）
          const hook = daemon._taskControlHooks.get(lateTaskId);
          hook?.deliverSteers([
            { steer_id: "str_late_sess_1", text: "晚到纠偏生成新会话" },
          ]);
          return {
            code: 0,
            stdout: JSON.stringify({ session_id: "sess_main_v1", result: "主运行初版" }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess_late_v2", result: "晚到纠偏完成" }),
          stderr: "",
        };
      },
    });

    await daemon.syncNow();
    const ctxStale = "ctx-stale-cancel";
    daemon.sessionStore.save(ctxStale, "cli", {
      sessionId: "old_expired_sess",
      taskId: "tsk_prev",
    });

    const dStale = await owner.dispatchTask({
      to: "box-edge--cli",
      context_id: ctxStale,
      title: "Stale Rebuild Cancel",
      input_text: "test stale rebuild",
    });
    const staleTaskId = dStale.tasks[0].id;
    let lateTaskId = "";

    const loopP = daemon.start();
    try {
      assert.equal(await waitUntil(() => rebuildStarted, 3000, 10), true, "应触发 stale-session 重建");
      assert.equal(rebuildHadSignal, true, "stale-session 重建必须传入 AbortSignal");

      const cancelAt = Date.now();
      await owner.cancelTask(staleTaskId, "abort_rebuilt_proc");
      // Windows CI 调度延迟较高，仍要求在有限时间内传递中止信号。
      const cancelDeadlineMs = process.platform === "win32" ? 3000 : 500;
      assert.equal(await waitUntil(() => rebuildAborted, cancelDeadlineMs, 10), true, "重建子进程必须被 cancel 中止");
      assert.ok(Date.now() - cancelAt < cancelDeadlineMs, `重建子进程中止延迟应 < ${cancelDeadlineMs}ms`);
      assert.equal(daemon.sessionStore.get(ctxStale, "cli"), null, "旧失效会话应已被清除");

      // 等待上一任务完全退出后运行 5b
      await waitUntil(() => daemon._activeTasks.size === 0, 2000, 10);

      phase = "late_steer";
      attemptIndex = 0;
      const ctxLate = "ctx-late-steer-sess";
      const dLate = await owner.dispatchTask({
        to: "box-edge--cli",
        context_id: ctxLate,
        title: "Late Steer Session",
        input_text: "test late steer session save",
      });
      lateTaskId = dLate.tasks[0].id;

      const lateDone = await waitUntil(
        () => rt.store.getTask(lateTaskId)?.state === "completed",
        3000,
        15
      );
      assert.equal(lateDone, true);
      const savedLateSess = daemon.sessionStore.get(ctxLate, "cli");
      assert.equal(
        savedLateSess?.session_id,
        "sess_late_v2",
        "晚到 steer 续跑产出的新 session_id 必须持久化到 sessionStore，不得被旧会话覆盖丢失"
      );
    } finally {
      await daemon.stop({ graceMs: 300 });
      await loopP.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("6. 部分占用（同上下文串行锁退避窗口）与非满载 mode=full 仍毫秒级触达 steer/cancel", async () => {
  const hubDir = mkTmp("ah-p3-partial-hub-");
  const devDir = mkTmp("ah-p3-partial-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_partial" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_partial" });
    const reg = await pairTestDevice(owner, { id: "box-partial", name: "Box Partial", max_concurrent: 2 });
    const rawDevClient = new GatewayClient(rt.url, { token: reg.token });
    const { client: countingClient, polls } = wrapCountingClient(rawDevClient);

    saveWorkersJson(devDir, [
      {
        key: "w1",
        name: "W1",
        platform: "generic",
        command: "mock-w1 {prompt}",
        resume_command: "mock-w1-res {session} {prompt}",
        approval_policy: "never",
        enabled: true,
      },
    ]);

    const started = new Set();
    let abortedFirst = false;
    let firstAbortedAt = 0;
    const completed = [];

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-partial",
      hubUrl: rt.url,
      token: reg.token,
      client: countingClient,
      maxConcurrent: 2,
      pollTimeoutSec: 20,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      validateWorker: null,
      runner: async (_cmd, _stdin, _timeout, _cwd, taskEnv, opts = {}) => {
        const tid = taskEnv.AH_TASK_ID;
        started.add(tid);
        if (tid === t1) {
          await new Promise((resolve) => {
            if (opts.signal?.aborted) {
              abortedFirst = true;
              firstAbortedAt = Date.now();
              resolve();
              return;
            }
            opts.signal?.addEventListener(
              "abort",
              () => {
                abortedFirst = true;
                firstAbortedAt = Date.now();
                resolve();
              },
              { once: true }
            );
          });
          return { code: null, signal: "SIGTERM", stdout: "", stderr: "canceled", timedOut: false };
        }
        completed.push(tid);
        return { code: 0, stdout: JSON.stringify({ result: "t2_done" }), stderr: "" };
      },
    });

    await daemon.syncNow();
    const ctxSame = "ctx-serial-lock";
    const d1 = await owner.dispatchTask({ to: "box-partial--w1", context_id: ctxSame, title: "S1", input_text: "first" });
    const d2 = await owner.dispatchTask({ to: "box-partial--w1", context_id: ctxSame, title: "S2", input_text: "second" });
    const t1 = d1.tasks[0].id;
    const t2 = d2.tasks[0].id;

    const loopP = daemon.start();
    try {
      assert.equal(await waitUntil(() => started.has(t1), 3000, 10), true);
      // 进入 partial-occupancy control_only 退避窗口后发起 cancel，验证 <500ms 触达且随即释放上下文锁完成 t2
      await waitUntil(() => polls.some((p) => p.mode === "control_only"), 2000, 10);
      const cancelAt = Date.now();
      await owner.cancelTask(t1, "cancel_under_serial_lock");
      assert.equal(await waitUntil(() => abortedFirst, 1500, 10), true);
      assert.ok(firstAbortedAt - cancelAt < 500, `部分占用退避期 cancel 延迟应 < 500ms，实测 ${firstAbortedAt - cancelAt}ms`);
      assert.equal(await waitUntil(() => completed.includes(t2), 2000, 10), true);
    } finally {
      await daemon.stop({ graceMs: 300 });
      await loopP.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("7. 防空转对抗回归：孤儿 working+steer、第 6 条超限 steer、暂停设备、老 Hub 回退与超长 ID 过滤", async () => {
  // 7a) P2-2: normalizePollIdList 过滤超长 ID (>128 字符)
  assert.deepEqual(normalizePollIdList(["tsk_ok", "x".repeat(200), "tsk_ok2"], 64), ["tsk_ok", "tsk_ok2"]);

  const hubDir = mkTmp("ah-p3-spin-hub-");
  const devDirFull = mkTmp("ah-p3-spin-full-");
  const devDirCtrl = mkTmp("ah-p3-spin-ctrl-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p3_owner_spin" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p3_owner_spin" });
    const reg = await pairTestDevice(owner, { id: "box-spin", name: "Box Spin", max_concurrent: 3 });
    const rawDevClient = new GatewayClient(rt.url, { token: reg.token });

    const workersCfg = [
      {
        key: "w1",
        name: "W1",
        platform: "claude",
        command: "mock-cli -p {prompt_file}",
        resume_command: "mock-cli -r {session} -p {prompt_file}",
        approval_policy: "never",
        enabled: true,
      },
    ];
    saveWorkersJson(devDirFull, workersCfg);
    saveWorkersJson(devDirCtrl, workersCfg);

    // 7b) P0-1 复现场景（未满载 full 模式）：500ms 内绝不得发生 0ms 空转（原缺陷 ~2800 次/500ms）
    let fullPolls = 0;
    const fullCountingClient = new Proxy(rawDevClient, {
      get(target, prop) {
        if (prop === "pollDevice") {
          return (...args) => {
            fullPolls += 1;
            return target.pollDevice(...args);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const daemonFull = new DeviceDaemon({
      configDir: devDirFull,
      deviceId: "box-spin",
      hubUrl: rt.url,
      token: reg.token,
      client: fullCountingClient,
      maxConcurrent: 3,
      pollTimeoutSec: 5,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      validateWorker: null,
      runner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
    });
    await daemonFull.syncNow();
    // 手工制造一个"孤儿 working 任务"（模拟上次守护进程崩溃遗留）并对其下发 steer
    const orphanDisp = await owner.dispatchTask({ to: "box-spin--w1", title: "Orphan", input_text: "orphan" });
    const orphanId = orphanDisp.tasks[0].id;
    await rawDevClient.claimTask(orphanId, { leaseSec: 120 });
    await owner.steerTask(orphanId, { text: "steer on orphan task" });
    const fullLoop = daemonFull.start();
    try {
      await sleepAbortable(500);
      assert.ok(fullPolls < 5, `P0-1 full 模式遇孤儿 steer 不得空转，500ms 内实际 poll ${fullPolls} 次`);
    } finally {
      await daemonFull.stop({ graceMs: 200 });
      await fullLoop.catch(() => {});
    }

    // 7c) P0-1 复现场景（满载 control_only + 第 6 条超限 steer + 暂停设备）：绝不空转
    let ctrlPolls = 0;
    const ctrlCountingClient = new Proxy(rawDevClient, {
      get(target, prop) {
        if (prop === "pollDevice") {
          return (...args) => {
            ctrlPolls += 1;
            return target.pollDevice(...args);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let attempts = 0;
    let releaseTask = null;
    const daemonCtrl = new DeviceDaemon({
      configDir: devDirCtrl,
      deviceId: "box-spin",
      hubUrl: rt.url,
      token: reg.token,
      client: ctrlCountingClient,
      maxConcurrent: 1,
      pollTimeoutSec: 5,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      validateWorker: null,
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        attempts += 1;
        await new Promise((resolve) => {
          releaseTask = resolve;
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (opts.signal?.aborted) {
          return { code: null, signal: "SIGTERM", stdout: "", stderr: "steer_restart", timedOut: false };
        }
        return { code: 0, stdout: JSON.stringify({ result: "done" }), stderr: "" };
      },
    });
    const activeDisp = await owner.dispatchTask({ to: "box-spin--w1", title: "Active 6-Steer", input_text: "work" });
    const activeId = activeDisp.tasks[0].id;
    const ctrlLoop = daemonCtrl.start();
    try {
      assert.equal(await waitUntil(() => attempts === 1, 3000, 10), true);
      // 连续发 5 条 steer（每次重启 1 次，达到 steerRestartCount === 5 上限）
      for (let i = 1; i <= 5; i++) {
        await owner.steerTask(activeId, { text: `steer #${i}` });
        assert.equal(await waitUntil(() => attempts >= i + 1, 2000, 10), true);
      }
      // 注入第 6 条超限 steer（模拟绕过/降级场景，使本地命中 steerRestartCount >= 5 上限）：
      // 本地无法再重启，登记 suppressedSteerIds 随 seen_steer_ids 上报，450ms 内不得空转
      const pollsBefore6th = ctrlPolls;
      const curRow = rt.store.getTask(activeId);
      const nextProg = {
        ...(curRow.progress || {}),
        pending_steers: [
          ...(Array.isArray(curRow.progress?.pending_steers) ? curRow.progress.pending_steers : []),
          { steer_id: "st_over_cap_6", text: "steer #6 over cap", created_at: Date.now() },
        ],
      };
      const seq6 = rt.store.nextSeq();
      rt.store.db.prepare("UPDATE tasks SET progress_json = ?, changed_seq = ? WHERE id = ?")
        .run(JSON.stringify(nextProg), seq6, activeId);
      rt.broker.publish({ type: "task.steered", seq: seq6, taskId: activeId, deviceId: "box-spin", agentId: "box-spin--w1" });
      await sleepAbortable(450);
      const deltaAfter6th = ctrlPolls - pollsBefore6th;
      assert.ok(deltaAfter6th < 5, `第 6 条超限 steer 不得引发 0ms 空转，450ms 内实际增量 poll ${deltaAfter6th} 次`);

      // 暂停设备后在满载 control_only 下也不得空转（P1-1）
      await owner.patch("/api/v1/devices/box-spin", { enabled: false });
      const pollsBeforePause = ctrlPolls;
      await sleepAbortable(450);
      const deltaPaused = ctrlPolls - pollsBeforePause;
      assert.ok(deltaPaused < 5, `P1-1: 暂停设备在满载 control_only 下不得空转，450ms 内实际增量 poll ${deltaPaused} 次`);
    } finally {
      releaseTask?.();
      await daemonCtrl.stop({ graceMs: 200 });
      await ctrlLoop.catch(() => {});
    }

    // 7d) P2-4: 老版 Hub 忽略 mode="control_only" 立即返回时客户端自动退避防空转
    let legacyPolls = 0;
    const legacyClient = {
      async syncDevice() { return { ok: true, agents: [] }; },
      async pollDevice() {
        legacyPolls += 1;
        return { ok: true, seq: 1, tasks: [] };
      },
    };
    const daemonLegacy = new DeviceDaemon({
      configDir: devDirCtrl,
      deviceId: "box-legacy",
      hubUrl: rt.url,
      token: "tok",
      client: legacyClient,
      maxConcurrent: 1,
      pollTimeoutSec: 5,
      heartbeatIntervalMs: 60_000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      validateWorker: null,
    });
    // 人工填满 1/1 槽位模拟满载对接老版 Hub
    daemonLegacy._activeTasks.set("tsk_fake_busy", new Promise(() => {}));
    const legacyLoop = daemonLegacy.start();
    try {
      await sleepAbortable(450);
      assert.ok(legacyPolls < 4, `老版 Hub 忽略 control_only 瞬间返回时应退避防空转，450ms 内实际 poll ${legacyPolls} 次`);
    } finally {
      await daemonLegacy.stop({ graceMs: 100 });
      await legacyLoop.catch(() => {});
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDirFull, { recursive: true, force: true });
    fs.rmSync(devDirCtrl, { recursive: true, force: true });
  }
});
