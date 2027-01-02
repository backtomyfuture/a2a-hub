import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { runInboxCommand } from "../src/client/inbox.mjs";
import { MAX_TASK_LEASE_SEC, MIN_TASK_LEASE_SEC, TASK_LEASE_GRACE_SEC } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { generateToken, hashToken, HubStore } from "../src/store/db.mjs";
import { buildAgentOnboardingPrompt } from "../src/templates/index.mjs";

const execFileAsync = promisify(execFile);
const AH_BIN = path.resolve("bin/ah.mjs");
const silentIo = { log() {}, error() {}, warn() {} };

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({ clientName: `Test-${actorId}`, redirectUris: ["http://127.0.0.1:9999/cb"] });
  const accessToken = generateToken("ah_oa_");
  const now = Date.now();
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `Test-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(generateToken("ah_or_")),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
}

async function callMcpTool(client, rpcId, name, args = {}) {
  const res = await client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id: rpcId,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(!res.error, `MCP 错误: ${JSON.stringify(res.error)}`);
  assert.equal(res.result.isError, false, `MCP 工具返回错误: ${JSON.stringify(res.result)}`);
  return JSON.parse(res.result.content[0].text);
}

test("1. 默认租约对齐任务超时：TaskService / HTTP / GatewayClient / MCP 均取 max(300, timeout_sec + 60) 且不提前误回收", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-lease-align-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    assert.equal(TASK_LEASE_GRACE_SEC, 60);
    assert.equal(MIN_TASK_LEASE_SEC, 30);
    assert.equal(MAX_TASK_LEASE_SEC, 3660);

    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const workerRes = await owner.post("/api/v1/agents", {
      id: "long-worker",
      name: "Long Worker",
      role: "worker",
      platform: "generic-http",
    });
    const worker = new GatewayClient(rt.url, { token: workerRes.token });
    const workerMcp = new GatewayClient(rt.url, { token: mintOAuthToken(rt.store, "long-worker") });

    const d1 = rt.taskService.dispatchTasks({ to: "long-worker", title: "T1", inputText: "x", timeoutSec: 600 });
    const d2 = rt.taskService.dispatchTasks({ to: "long-worker", title: "T2", inputText: "x", timeoutSec: 600 });
    const d3 = rt.taskService.dispatchTasks({ to: "long-worker", title: "T3", inputText: "x", timeoutSec: 600 });
    const d4 = rt.taskService.dispatchTasks({ to: "long-worker", title: "T4", inputText: "x", timeoutSec: 600 });

    const c1 = rt.taskService.claimTaskById(d1.tasks[0].id, { claimant: "long-worker" });
    assert.equal(c1.lease_until - c1.claimed_at, 660_000);

    const resp2 = await fetch(`${rt.url}/api/v1/tasks/${d2.tasks[0].id}/claim`, {
      method: "POST",
      headers: { Authorization: `Bearer ${workerRes.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(resp2.status, 200);
    const json2 = await resp2.json();
    assert.equal(json2.task.lease_until - json2.task.claimed_at, 660_000);

    const json3 = await worker.claimTask(d3.tasks[0].id);
    assert.equal(json3.task.lease_until - json3.task.claimed_at, 660_000);

    const mcpRes = await callMcpTool(workerMcp, 1, "a2a_poll_inbox", { auto_claim: true });
    const c4 = mcpRes.claimed_task;
    assert.equal(c4.id, d4.tasks[0].id);
    assert.equal(c4.lease_until - c4.claimed_at, 660_000);

    const baseAt = Math.max(c1.claimed_at, json2.task.claimed_at, json3.task.claimed_at, c4.claimed_at);
    const keep = rt.taskService.reclaimStale(baseAt + 540_000);
    assert.equal(keep.length, 0);

    const hbDefaultRes = await worker.heartbeat(json3.task.id, { progress: { text: "phase 1.5" } });
    assert.ok(hbDefaultRes.task.lease_until >= Date.now() + 650_000);
    const hbLongRes = await worker.heartbeat(json3.task.id, { progress: { text: "phase 2" }, leaseSec: 1200 });
    assert.ok(hbLongRes.task.lease_until >= Date.now() + 1_190_000);

    const expired = rt.taskService.reclaimStale(baseAt + 670_000);
    assert.deepEqual(expired.map((t) => t.id).sort(), [c1.id, json2.task.id, c4.id].sort());
    assert.equal(rt.store.getTask(json3.task.id).state, "working");

    const maxDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "Max", inputText: "x", timeoutSec: 3600 });
    const maxClaim = rt.taskService.claimTaskById(maxDisp.tasks[0].id, { claimant: "long-worker" });
    assert.equal(maxClaim.lease_until - maxClaim.claimed_at, 3660_000);

    const shortDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "Short", inputText: "x", timeoutSec: 1200 });
    const shortClaim = rt.taskService.claimTaskById(shortDisp.tasks[0].id, { claimant: "long-worker", leaseSec: 180 });
    assert.equal(shortClaim.lease_until - shortClaim.claimed_at, 180_000);

    // 边界与非法值校验：timeout_sec=120 时下限为 300s；显式 lease_sec 截断小数并夹在 [30, 3660]；0/负数/非数字报 400
    const floorDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "Floor", inputText: "x", timeoutSec: 120 });
    const floorClaim = rt.taskService.claimTaskById(floorDisp.tasks[0].id, { claimant: "long-worker" });
    assert.equal(floorClaim.lease_until - floorClaim.claimed_at, 300_000);

    const clampMinDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "ClampMin", inputText: "x" });
    const clampMinClaim = rt.taskService.claimTaskById(clampMinDisp.tasks[0].id, { claimant: "long-worker", leaseSec: 10 });
    assert.equal(clampMinClaim.lease_until - clampMinClaim.claimed_at, 30_000);

    const clampMaxDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "ClampMax", inputText: "x" });
    const clampMaxClaim = rt.taskService.claimTaskById(clampMaxDisp.tasks[0].id, { claimant: "long-worker", leaseSec: 9999 });
    assert.equal(clampMaxClaim.lease_until - clampMaxClaim.claimed_at, 3660_000);

    const fracDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "Frac", inputText: "x" });
    const fracClaim = rt.taskService.claimTaskById(fracDisp.tasks[0].id, { claimant: "long-worker", leaseSec: 180.9 });
    assert.equal(fracClaim.lease_until - fracClaim.claimed_at, 180_000);

    const badDisp = rt.taskService.dispatchTasks({ to: "long-worker", title: "BadLease", inputText: "x" });
    for (const badVal of [0, -5, "abc"]) {
      const badResp = await fetch(`${rt.url}/api/v1/tasks/${badDisp.tasks[0].id}/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${workerRes.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ lease_sec: badVal }),
      });
      assert.equal(badResp.status, 400);
      const badJson = await badResp.json();
      assert.equal(badJson.error, "invalid_lease_sec");
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("2. 守护进程 120s 存活租约保持不变：timeout_sec=900 时 DeviceDaemon 与 AgentDaemon 真实认领心跳均为 120s 并 2 分钟内回收", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-daemon-liveness-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });

    // A) DeviceDaemon：通过真实 drainPendingTasks + executeTask 校验内部 taskLivenessLeaseSec()=120s
    const devDir = path.join(dir, "dev");
    fs.mkdirSync(devDir, { recursive: true });
    const devCreated = await pairTestDevice(owner, { id: "mac-a", name: "Mac A" });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });
    await devClient.syncDevice("mac-a", [{ key: "cli", name: "CLI", command: "echo ok", timeout_sec: 900 }]);

    const ddClaimLeases = [];
    const ddHbLeases = [];
    const dd = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-a",
      hubUrl: rt.url,
      token: devCreated.token,
      heartbeatIntervalMs: 25,
      logger: silentIo,
      runner: async () => {
        await new Promise((r) => setTimeout(r, 45));
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    dd.workers = [{ key: "cli", name: "CLI", command: "echo ok", timeout_sec: 900, approval_policy: "never", enabled: true }];
    const origDdClaim = dd.client.claimTask.bind(dd.client);
    dd.client.claimTask = async (id, opts) => {
      ddClaimLeases.push(opts?.leaseSec);
      return origDdClaim(id, opts);
    };
    const origDdHb = dd.client.heartbeat.bind(dd.client);
    dd.client.heartbeat = async (id, opts) => {
      ddHbLeases.push(opts?.leaseSec);
      return origDdHb(id, opts);
    };

    const ddTask = rt.taskService.dispatchTasks({ to: "mac-a--cli", title: "DD", inputText: "go", timeoutSec: 900 }).tasks[0];
    const pollDd = await devClient.pollDevice("mac-a", { since: 0, timeout: 0 });
    await dd.drainPendingTasks(pollDd.tasks);
    await Promise.allSettled([...dd._activeTasks.values()]);
    assert.equal(ddClaimLeases[0], 120);
    assert.equal(ddHbLeases[0], 120);
    assert.equal(rt.store.getTask(ddTask.id).state, "completed");

    // 模拟 DeviceDaemon 认领后崩溃（仅认领不完单），+130s 即被回收重派
    const ddCrashTask = rt.taskService.dispatchTasks({ to: "mac-a--cli", title: "DDCrash", inputText: "go", timeoutSec: 900 }).tasks[0];
    const origDdExec = dd._enqueueExecution.bind(dd);
    let ddCrashClaimedAt = 0;
    dd._enqueueExecution = (task) => {
      ddCrashClaimedAt = task.claimed_at;
    };
    await dd.drainPendingTasks([{ id: ddCrashTask.id }]);
    dd._enqueueExecution = origDdExec;
    assert.equal(rt.store.getTask(ddCrashTask.id).lease_until - ddCrashClaimedAt, 120_000);
    const ddReclaimed = rt.taskService.reclaimStale(ddCrashClaimedAt + 130_000);
    assert.equal(ddReclaimed.length, 1);
    assert.equal(ddReclaimed[0].state, "submitted");

    // B) AgentDaemon：通过真实 runOnce 校验内部 claim 与 heartbeat 均使用 120s
    const agDir = path.join(dir, "ag");
    fs.mkdirSync(agDir, { recursive: true });
    const agCreated = await owner.post("/api/v1/agents", { id: "solo-ag", name: "Solo", role: "worker", platform: "generic-http" });
    const ad = new AgentDaemon({
      configDir: agDir,
      agentId: "solo-ag",
      hubUrl: rt.url,
      token: agCreated.token,
      command: "echo hi",
      pollTimeoutSec: 0,
      heartbeatIntervalMs: 25,
      logger: silentIo,
      runner: async () => {
        await new Promise((r) => setTimeout(r, 45));
        return { code: 0, stdout: "agent ok", stderr: "" };
      },
    });
    const adClaimLeases = [];
    const adHbLeases = [];
    const origAdClaim = ad.client.claimTask.bind(ad.client);
    ad.client.claimTask = async (id, opts) => {
      adClaimLeases.push(opts?.leaseSec);
      return origAdClaim(id, opts);
    };
    const origAdHb = ad.client.heartbeat.bind(ad.client);
    ad.client.heartbeat = async (id, opts) => {
      adHbLeases.push(opts?.leaseSec);
      return origAdHb(id, opts);
    };

    const agTask = rt.taskService.dispatchTasks({ to: "solo-ag", title: "AD", inputText: "go", timeoutSec: 900 }).tasks[0];
    const ran = await ad.runOnce();
    assert.equal(ran, 1);
    assert.equal(adClaimLeases[0], 120);
    assert.equal(adHbLeases[0], 120);
    assert.equal(rt.store.getTask(agTask.id).state, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. reclaimStale 事务内二次核对防并发误杀：扫描后刚续租或被重认领均不得误回收", () => {
  const store = new HubStore(":memory:");
  try {
    store.createAgent({ id: "w1", name: "W1", role: "worker" });
    const ts = new TaskService(store);

    const tA = ts.dispatchTasks({ to: "w1", title: "CAS-HB", inputText: "x" }).tasks[0];
    const tB = ts.dispatchTasks({ to: "w1", title: "CAS-RECLAIM", inputText: "y" }).tasks[0];

    const cA = ts.claimTaskById(tA.id, { claimant: "w1", leaseSec: 30 });
    const cB = ts.claimTaskById(tB.id, { claimant: "w1", leaseSec: 30 });
    const expireNow = Math.max(cA.lease_until, cB.lease_until) + 1000;

    const origGetTask = store.getTask.bind(store);
    let injectedA = false;
    let injectedB = false;
    store.getTask = (id) => {
      if (id === tA.id && !injectedA) {
        injectedA = true;
        store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(expireNow + 300_000, tA.id);
      }
      if (id === tB.id && !injectedB) {
        injectedB = true;
        store.db.prepare("UPDATE tasks SET claimed_at = ? WHERE id = ?").run(expireNow + 10, tB.id);
      }
      return origGetTask(id);
    };

    const reclaimed = ts.reclaimStale(expireNow);
    assert.equal(reclaimed.length, 0);
    assert.equal(origGetTask(tA.id).state, "working");
    assert.equal(origGetTask(tB.id).state, "working");
  } finally {
    store.close();
  }
});

test("4. ah inbox claim --lease 与 heartbeat 子命令正常工作", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-inbox-lease-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const agRes = await owner.post("/api/v1/agents", { id: "inbox-bot", name: "Inbox Bot", role: "worker", platform: "generic-http" });
    const cliDir = path.join(dir, "cli-home");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, "config.json"),
      JSON.stringify({ mode: "agent", agentId: "inbox-bot", hubUrl: rt.url, agentToken: agRes.token })
    );

    const d = rt.taskService.dispatchTasks({ to: "inbox-bot", title: "ClaimLease", inputText: "work" });
    const tId = d.tasks[0].id;
    const out = [];
    await runInboxCommand(["claim", tId, "--lease", "180"], {
      configDir: cliDir,
      io: { log: (s) => out.push(s), error() {}, warn() {} },
    });
    const claimed = JSON.parse(out.join("\n"));
    assert.equal(claimed.lease_until - claimed.claimed_at, 180_000);

    await runInboxCommand(["heartbeat", tId, "--text", "phase 2"], { configDir: cliDir, io: silentIo });
    assert.equal(rt.store.getTask(tId).progress.text, "phase 2");

    await runInboxCommand(["done", tId, "--summary", "ok"], { configDir: cliDir, io: silentIo });
    assert.equal(rt.store.getTask(tId).state, "completed");

    await assert.rejects(
      () => runInboxCommand(["claim", tId, "--lease", "0"], { configDir: cliDir, io: silentIo }),
      /--lease 必须是大于 0 的数字/
    );
    await assert.rejects(
      () => runInboxCommand(["pop", "--lease"], { configDir: cliDir, io: silentIo }),
      /--lease 必须是大于 0 的数字/
    );
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5. max_retries: 0 与 timeout_sec 全链路透传（CLI / MCP / HTTP / Workflow / Relay / Schedule）及超期直接进入 failed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-retries-timeout-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const leaderRes = await owner.post("/api/v1/agents", { id: "lead", name: "Lead", role: "leader", platform: "muse" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w1", name: "W1", role: "worker", platform: "generic-http" });
    await owner.post("/api/v1/agents", { id: "w2", name: "W2", role: "worker", platform: "generic-http" });
    const leader = new GatewayClient(rt.url, { token: leaderRes.token });
    const leaderMcp = new GatewayClient(rt.url, { token: mintOAuthToken(rt.store, "lead") });
    const worker1 = new GatewayClient(rt.url, { token: w1Res.token });

    // 1) CLI: ah task create / relay / workflow start
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        AH_BIN,
        "task",
        "create",
        "--config",
        dir,
        "--hub",
        rt.url,
        "--token",
        "owner_tok",
        "--to",
        "w1",
        "--title",
        "CLI Task",
        "--text",
        "no retry",
        "--timeout",
        "1200",
        "--max-retries",
        "0",
      ],
      { encoding: "utf8" }
    );
    const cliTask = JSON.parse(stdout).tasks[0];
    assert.equal(cliTask.max_retries, 0);
    assert.equal(cliTask.timeout_sec, 1200);

    const cliClaimed = rt.taskService.claimTaskById(cliTask.id, { claimant: "w1" });
    assert.equal(cliClaimed.lease_until - cliClaimed.claimed_at, 1260_000);
    const cliReclaimed = rt.taskService.reclaimStale(cliClaimed.lease_until + 1000);
    assert.equal(cliReclaimed[0].state, "failed");

    const { stdout: wfCliOut } = await execFileAsync(
      process.execPath,
      [
        AH_BIN,
        "workflow",
        "start",
        "--config",
        dir,
        "--hub",
        rt.url,
        "--token",
        "owner_tok",
        "--goal",
        "cli workflow",
        "--steps",
        JSON.stringify([{ name: "gather", agents: ["w1"] }, { name: "synthesize", agents: ["lead"] }]),
        "--timeout",
        "1100",
        "--max-retries",
        "0",
      ],
      { encoding: "utf8" }
    );
    const wfCli = JSON.parse(wfCliOut);
    assert.equal(wfCli.tasks[0].timeout_sec, 1100);
    assert.equal(wfCli.tasks[0].max_retries, 0);

    // 2) MCP: a2a_dispatch_task（单、并行汇总与接力）、a2a_start_workflow
    const mcpSingle = await callMcpTool(leaderMcp, 1, "a2a_dispatch_task", {
      to: "w1",
      title: "MCP Single",
      input_text: "long run",
      timeout_sec: 1200,
      max_retries: 0,
    });
    assert.equal(mcpSingle.tasks[0].max_retries, 0);
    assert.equal(mcpSingle.tasks[0].timeout_sec, 1200);

    await worker1.claimTask(mcpSingle.tasks[0].id);
    await worker1.complete(mcpSingle.tasks[0].id, { summary: "done", text: "ok" });

    const mcpRelay = await callMcpTool(leaderMcp, 2, "a2a_dispatch_task", {
      relay_from_task_id: mcpSingle.tasks[0].id,
      to: "w2",
      instruction: "next step",
      timeout_sec: 1300,
      max_retries: 0,
    });
    assert.equal(mcpRelay.tasks[0].timeout_sec, 1300);
    assert.equal(mcpRelay.tasks[0].max_retries, 0);

    const { stdout: relayCliOut } = await execFileAsync(
      process.execPath,
      [
        AH_BIN,
        "task",
        "relay",
        mcpSingle.tasks[0].id,
        "--config",
        dir,
        "--hub",
        rt.url,
        "--token",
        "owner_tok",
        "--to",
        "w2",
        "--text",
        "cli relay",
        "--timeout",
        "1000",
        "--max-retries",
        "0",
      ],
      { encoding: "utf8" }
    );
    const relayCli = JSON.parse(relayCliOut);
    assert.equal(relayCli.tasks[0].timeout_sec, 1000);
    assert.equal(relayCli.tasks[0].max_retries, 0);

    const mcpParallel = await callMcpTool(leaderMcp, 3, "a2a_dispatch_task", {
      to: ["w1", "w2"],
      summarize_by: "lead",
      title: "MCP Summarize",
      input_text: "parallel run",
      timeout_sec: 1500,
      max_retries: 0,
    });
    for (const pt of mcpParallel.tasks) {
      assert.equal(pt.max_retries, 0);
      assert.equal(pt.timeout_sec, 1500);
    }

    const mcpWf = await callMcpTool(leaderMcp, 4, "a2a_start_workflow", {
      goal_text: "mcp workflow",
      steps: [{ name: "gather", agents: ["w1"] }, { name: "synthesize", agents: ["lead"] }],
      timeout_sec: 1400,
      max_retries: 0,
    });
    assert.equal(mcpWf.tasks[0].timeout_sec, 1400);
    assert.equal(mcpWf.tasks[0].max_retries, 0);

    // 3) HTTP summarize_by
    const httpParallel = await leader.dispatchTask({
      to: ["w1", "w2"],
      summarize_by: "lead",
      title: "HTTP Summarize",
      input_text: "http parallel",
      timeout_sec: 900,
      max_retries: 0,
    });
    for (const ht of httpParallel.tasks) {
      assert.equal(ht.max_retries, 0);
      assert.equal(ht.timeout_sec, 900);
    }

    // 4) WorkflowService 自定义步骤级 timeout_sec 与 max_retries: 0
    const wfSvc = new WorkflowService(rt.store, rt.taskService, { fileStore: rt.fileStore });
    const wfRun = wfSvc.startRun({
      fromNode: "owner",
      title: "Custom WF",
      goalText: "check step params",
      steps: [{ name: "step-1", agents: ["w1"], instruction: "do step 1", timeout_sec: 1100, max_retries: 0 }],
    });
    assert.equal(wfRun.tasks[0].timeout_sec, 1100);
    assert.equal(wfRun.tasks[0].max_retries, 0);

    // 5) ScheduleService 定时模板同时透传 timeout_sec 与 max_retries: 0，且继续拦截 params/command 等控制字段
    const schSvc = new ScheduleService(rt.store, rt.taskService, { workflowService: rt.workflowService });
    assert.throws(
      () =>
        schSvc.upsertForAgent("w1", "bad-param-timeout", {
          driver: "hub",
          cron_expr: "0 9 * * *",
          task_template: { params: { timeout_sec: 1800 } },
        }),
      (err) => err.statusCode === 400 && err.code === "exec_control_key_forbidden"
    );
    assert.throws(
      () =>
        schSvc.upsertForAgent("w1", "bad-top-cmd", {
          driver: "hub",
          cron_expr: "0 9 * * *",
          task_template: { command: "rm -rf /" },
        }),
      (err) => err.statusCode === 400 && err.code === "exec_control_key_forbidden"
    );
    assert.throws(
      () =>
        schSvc.upsertForAgent("w1", "bad-obj-timeout", {
          driver: "hub",
          cron_expr: "0 9 * * *",
          task_template: { timeout_sec: { command: "rm -rf /" } },
        }),
      (err) => err.statusCode === 400 && err.code === "invalid_timeout_sec"
    );

    const savedSch = schSvc.upsertForAgent("w1", "no-retry-cron", {
      driver: "hub",
      name: "长推理无重试定时任务",
      cron_expr: "0 9 * * *",
      task_template: { title: "定时执行", input_text: "send report", timeout_sec: 1800, max_retries: 0 },
    });
    assert.equal(savedSch.schedule.task_template.timeout_sec, 1800);
    const triggered = schSvc.triggerNow("w1", "no-retry-cron");
    assert.equal(triggered.task.timeout_sec, 1800);
    assert.equal(triggered.task.max_retries, 0);
    const schClaimed = rt.taskService.claimTaskById(triggered.task.id, { claimant: "w1" });
    assert.equal(schClaimed.lease_until - schClaimed.claimed_at, 1860_000);
    const schReclaimed = rt.taskService.reclaimStale(schClaimed.lease_until + 1000);
    assert.equal(schReclaimed[0].state, "failed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6. 接入模板已移除 lease_sec:300 并修复 grok-bot 409 强跑缺陷", () => {
  const grokPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "grok-bot", name: "Grok Bot", role: "worker", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
    token: "tok",
  });
  assert.equal(grokPrompt.includes('"lease_sec":300'), false);
  assert.equal(grokPrompt.includes("不要重复认领"), false);
  assert.ok(grokPrompt.includes("返回 409"));

  const todayPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "today", name: "Today", role: "worker", platform: "today", transport: "poll", poll_interval_min: 15 },
    token: "tok",
  });
  assert.equal(todayPrompt.includes('"lease_sec":300'), false);

  const genericPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "gen", name: "Gen", role: "worker", platform: "generic", transport: "poll", poll_interval_min: 5 },
    token: "tok",
  });
  assert.equal(genericPrompt.includes('"lease_sec":300'), false);
});

test("7. ah inbox list --agent 返回全状态收件箱任务（含 working/input-required/auth-required）并支持 --state 过滤", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-inbox-list-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const botRes = await owner.post("/api/v1/agents", { id: "inbox-list-bot", name: "Inbox List Bot", role: "worker", platform: "generic-http" });
    await owner.post("/api/v1/agents", { id: "other-bot", name: "Other Bot", role: "worker", platform: "generic-http" });

    const cliDir = path.join(dir, "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, "config.json"),
      JSON.stringify({ mode: "agent", agentId: "inbox-list-bot", hubUrl: rt.url, agentToken: botRes.token })
    );

    const tSub = rt.taskService.dispatchTasks({ to: "inbox-list-bot", title: "Sub", inputText: "1" }).tasks[0];
    const tWork = rt.taskService.dispatchTasks({ to: "inbox-list-bot", title: "Work", inputText: "2" }).tasks[0];
    rt.taskService.claimTaskById(tWork.id, { claimant: "inbox-list-bot" });

    const tAsk = rt.taskService.dispatchTasks({ to: "inbox-list-bot", title: "Ask", inputText: "3" }).tasks[0];
    rt.taskService.claimTaskById(tAsk.id, { claimant: "inbox-list-bot" });
    rt.taskService.ask(tAsk.id, { actorId: "inbox-list-bot", prompt: "need details" });

    const tAuth = rt.taskService.dispatchTasks({ to: "inbox-list-bot", title: "Auth", inputText: "4" }).tasks[0];
    rt.taskService.claimTaskById(tAuth.id, { claimant: "inbox-list-bot" });
    rt.taskService.requestAuth(tAuth.id, { actorId: "inbox-list-bot", reason: "need owner ok" });

    // 另一位 Agent 的任务不应出现在 inbox-list-bot 的收件箱中
    rt.taskService.dispatchTasks({ to: "other-bot", title: "Other", inputText: "5" });

    const outAll = [];
    await runInboxCommand(["list", "--agent", "inbox-list-bot"], {
      configDir: cliDir,
      io: { log: (s) => outAll.push(s), error() {}, warn() {} },
    });
    const listAll = JSON.parse(outAll.join("\n"));
    const ids = new Set(listAll.map((t) => t.id));
    assert.equal(ids.size, 4, "ah inbox list --agent 应列出全部 4 种状态任务，而非仅 submitted");
    for (const id of [tSub.id, tWork.id, tAsk.id, tAuth.id]) {
      assert.equal(ids.has(id), true, `应包含任务 ${id}`);
    }

    const outFiltered = [];
    await runInboxCommand(["list", "--agent", "inbox-list-bot", "--state", "input-required"], {
      configDir: cliDir,
      io: { log: (s) => outFiltered.push(s), error() {}, warn() {} },
    });
    const listFiltered = JSON.parse(outFiltered.join("\n"));
    assert.deepEqual(listFiltered.map((t) => t.id), [tAsk.id]);

    // Worker 查他人 --agent 不应泄漏无关任务
    const outOther = [];
    await runInboxCommand(["list", "--agent", "other-bot"], {
      configDir: cliDir,
      io: { log: (s) => outOther.push(s), error() {}, warn() {} },
    });
    assert.deepEqual(JSON.parse(outOther.join("\n")), []);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
