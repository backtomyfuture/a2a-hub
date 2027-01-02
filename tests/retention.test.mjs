import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { pruneLocalArtifacts } from "../src/core/retention.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function setMtimeDaysAgo(targetPath, daysAgo, nowMs) {
  const ts = new Date(nowMs - daysAgo * DAY_MS);
  fs.utimesSync(targetPath, ts, ts);
}

test("pruneLocalArtifacts: 清理过期 runs/sessions（保护活跃任务）并安全轮转 daemon.log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-retention-"));
  const nowMs = Date.now();
  try {
    const expiredRun = path.join(dir, "runs", "tsk_expired");
    const activeOldRun = path.join(dir, "runs", "tsk_active_long");
    const freshRun = path.join(dir, "runs", "tsk_fresh");
    fs.mkdirSync(expiredRun, { recursive: true });
    fs.mkdirSync(activeOldRun, { recursive: true });
    fs.mkdirSync(freshRun, { recursive: true });
    fs.writeFileSync(path.join(expiredRun, "prompt.txt"), "old");
    fs.writeFileSync(path.join(activeOldRun, "prompt.txt"), "running");
    fs.writeFileSync(path.join(freshRun, "prompt.txt"), "fresh");
    setMtimeDaysAgo(expiredRun, 10, nowMs);
    setMtimeDaysAgo(activeOldRun, 15, nowMs);
    setMtimeDaysAgo(freshRun, 2, nowMs);

    const sessionsDir = path.join(dir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const oldSess = path.join(sessionsDir, "ctx_old__claude.json");
    const freshSess = path.join(sessionsDir, "ctx_fresh__claude.json");
    fs.writeFileSync(oldSess, "{}");
    fs.writeFileSync(freshSess, "{}");
    setMtimeDaysAgo(oldSess, 35, nowMs);
    setMtimeDaysAgo(freshSess, 5, nowMs);

    const logPath = path.join(dir, "daemon.log");
    const backupLog = path.join(dir, "daemon.log.1");
    fs.writeFileSync(backupLog, "previous-backup");
    fs.writeFileSync(logPath, "x".repeat(2048));

    const res = pruneLocalArtifacts(dir, {
      runsMaxAgeDays: 7,
      sessionsMaxAgeDays: 30,
      activeTaskIds: new Set(["tsk_active_long"]),
      logMaxBytes: 1024,
      nowMs,
    });

    assert.equal(res.removedRuns, 1);
    assert.equal(res.removedSessions, 1);
    assert.equal(res.rotatedLog, true);

    assert.equal(fs.existsSync(expiredRun), false, "过期历史 runs 目录应被删除");
    assert.equal(fs.existsSync(activeOldRun), true, "活跃任务即使 mtime 较老也不得误删");
    assert.equal(fs.existsSync(freshRun), true, "未过期 runs 目录应保留");
    assert.equal(fs.existsSync(oldSess), false, "过期 session 缓存应被删除");
    assert.equal(fs.existsSync(freshSess), true, "未过期 session 缓存应保留");

    assert.equal(fs.readFileSync(backupLog, "utf8"), "x".repeat(2048), "daemon.log.1 应覆盖为刚轮转的日志内容");
    assert.equal(fs.statSync(logPath).size, 0, "当前 daemon.log 应被原地截断为 0 字节");

    // 小于阈值的日志不再重复轮转
    fs.writeFileSync(logPath, "small");
    const res2 = pruneLocalArtifacts(dir, { logMaxBytes: 1024, nowMs });
    assert.equal(res2.rotatedLog, false);
    assert.equal(fs.readFileSync(logPath, "utf8"), "small");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 启动时自动执行本地过期 runs 清理", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-prune-"));
  const nowMs = Date.now();
  try {
    const expiredRun = path.join(dir, "runs", "tsk_old_dd");
    fs.mkdirSync(expiredRun, { recursive: true });
    setMtimeDaysAgo(expiredRun, 10, nowMs);

    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "prune-box",
      hubUrl: "http://127.0.0.1:9",
      logger: { log() {}, warn() {}, error() {} },
      client: {
        async syncDevice() {
          return { ok: true };
        },
        async pollDevice(_id, { signal } = {}) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
    });

    const loop = daemon.start();
    await new Promise((r) => setTimeout(r, 40));
    await daemon.stop({ graceMs: 100 });
    await loop;

    assert.equal(fs.existsSync(expiredRun), false, "DeviceDaemon 启动时应自动清理过期 runs 目录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneLocalArtifacts & HubRuntime: 保护非终态任务（submitted/input-required/auth-required）及活跃线程 session，且内嵌 DeviceDaemon 不重复清理", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-rt-retention-"));
  const nowMs = Date.now();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ret_owner_tok" },
    withDeviceDaemon: true,
  });

  try {
    assert.equal(rt.deviceDaemon.manageLocalRetention, false, "内嵌 DeviceDaemon 应关闭独立清理定时器，避免与 HubRuntime 重复清理");
    assert.deepEqual(rt.deviceDaemon.getActiveTaskIds(), []);

    rt.store.createAgent({ id: "ret-w", kind: "cloud", name: "Retention Worker", role: "worker" });

    // 创建 4 种非终态任务与 1 条已完成任务
    const tSub = rt.taskService.dispatchTasks({ fromNode: "owner", to: "ret-w", title: "sub", inputText: "x", contextId: "ctx_sub" }).tasks[0];
    const tWork = rt.taskService.dispatchTasks({ fromNode: "owner", to: "ret-w", title: "work", inputText: "x", contextId: "ctx_work" }).tasks[0];
    rt.taskService.claimTaskById(tWork.id, { claimant: "ret-w" });

    const tAsk = rt.taskService.dispatchTasks({ fromNode: "owner", to: "ret-w", title: "ask", inputText: "x", contextId: "ctx_ask" }).tasks[0];
    rt.taskService.claimTaskById(tAsk.id, { claimant: "ret-w" });
    rt.taskService.ask(tAsk.id, { actorId: "ret-w", prompt: "need info" });

    const tAuth = rt.taskService.dispatchTasks({ fromNode: "owner", to: "ret-w", title: "auth", inputText: "x", contextId: "ctx_auth" }).tasks[0];
    rt.taskService.claimTaskById(tAuth.id, { claimant: "ret-w" });
    rt.taskService.requestAuth(tAuth.id, { actorId: "ret-w", reason: "need ok" });

    const tDone = rt.taskService.dispatchTasks({ fromNode: "owner", to: "ret-w", title: "done", inputText: "x", contextId: "ctx_done" }).tasks[0];
    rt.taskService.claimTaskById(tDone.id, { claimant: "ret-w" });
    rt.taskService.complete(tDone.id, { actorId: "ret-w", summary: "ok", text: "done" });

    for (const id of [tSub.id, tWork.id, tAsk.id, tAuth.id, tDone.id]) {
      const rDir = path.join(dir, "runs", id);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, "prompt.txt"), "p");
      setMtimeDaysAgo(rDir, 15, nowMs);
    }

    const sessionsDir = path.join(dir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    for (const ctx of ["ctx_sub", "ctx_work", "ctx_ask", "ctx_auth", "ctx_done"]) {
      const sPath = path.join(sessionsDir, `${ctx}__claude.json`);
      fs.writeFileSync(sPath, JSON.stringify({ context_id: ctx, session_id: `sess_${ctx}` }));
      setMtimeDaysAgo(sPath, 45, nowMs);
    }

    const summary = rt.pruneLocalArtifactsNow({ nowMs });
    assert.equal(summary.removedRuns, 1, "仅已终态且过期的 runs 目录应被清理");
    assert.equal(summary.removedSessions, 1, "仅无活跃任务归属的过期 session 应被清理");

    for (const id of [tSub.id, tWork.id, tAsk.id, tAuth.id]) {
      assert.equal(fs.existsSync(path.join(dir, "runs", id)), true, `非终态任务 ${id} 的 runs 目录应受保护`);
    }
    assert.equal(fs.existsSync(path.join(dir, "runs", tDone.id)), false, "已完成过期任务 runs 目录应被清理");

    for (const ctx of ["ctx_sub", "ctx_work", "ctx_ask", "ctx_auth"]) {
      assert.equal(fs.existsSync(path.join(sessionsDir, `${ctx}__claude.json`)), true, `活跃线程 ${ctx} 的 session 应受保护`);
    }
    assert.equal(fs.existsSync(path.join(sessionsDir, "ctx_done__claude.json")), false, "终态线程的过期 session 应被清理");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon (独立 Edge): 通过 Hub 保护远端非终态任务与会话，Hub 不可达时仅轮转日志不盲删目录", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-edge-hub-"));
  const edgeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-edge-ret-"));
  const nowMs = Date.now();
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "edge_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "edge_owner_tok" });
    const devRes = await pairTestDevice(owner, { id: "remote-mac", name: "Remote Mac" });
    const devClient = new GatewayClient(rt.url, { token: devRes.token });
    await devClient.syncDevice("remote-mac", [
      { key: "claude", name: "Claude CLI", platform: "claude-code", role: "worker", enabled: true },
    ]);
    const workerId = "remote-mac--claude";

    const tSub = rt.taskService.dispatchTasks({ fromNode: "owner", to: workerId, title: "sub", inputText: "x", contextId: "edge_ctx_sub" }).tasks[0];
    const tAsk = rt.taskService.dispatchTasks({ fromNode: "owner", to: workerId, title: "ask", inputText: "x", contextId: "edge_ctx_ask" }).tasks[0];
    rt.taskService.claimTaskById(tAsk.id, { claimant: workerId });
    rt.taskService.ask(tAsk.id, { actorId: workerId, prompt: "need info" });

    const tAuth = rt.taskService.dispatchTasks({ fromNode: "owner", to: workerId, title: "auth", inputText: "x", contextId: "edge_ctx_auth" }).tasks[0];
    rt.taskService.claimTaskById(tAuth.id, { claimant: workerId });
    rt.taskService.requestAuth(tAuth.id, { actorId: workerId, reason: "need approval" });

    const tDone = rt.taskService.dispatchTasks({ fromNode: "owner", to: workerId, title: "done", inputText: "x", contextId: "edge_ctx_done" }).tasks[0];
    rt.taskService.claimTaskById(tDone.id, { claimant: workerId });
    rt.taskService.complete(tDone.id, { actorId: workerId, summary: "ok", text: "done" });

    for (const id of [tSub.id, tAsk.id, tAuth.id, tDone.id]) {
      const rDir = path.join(edgeDir, "runs", id);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, "prompt.txt"), "p");
      setMtimeDaysAgo(rDir, 15, nowMs);
    }
    const sessionsDir = path.join(edgeDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    for (const ctx of ["edge_ctx_sub", "edge_ctx_ask", "edge_ctx_auth", "edge_ctx_done"]) {
      const sPath = path.join(sessionsDir, `${ctx}__claude.json`);
      fs.writeFileSync(sPath, JSON.stringify({ context_id: ctx, session_id: `sess_${ctx}` }));
      setMtimeDaysAgo(sPath, 45, nowMs);
    }

    const edgeDaemon = new DeviceDaemon({
      configDir: edgeDir,
      deviceId: "remote-mac",
      hubUrl: rt.url,
      client: devClient,
      logger: { log() {}, warn() {}, error() {} },
    });
    const res = await edgeDaemon._pruneArtifacts({ nowMs });
    assert.equal(res.removedRuns, 1, "独立 Edge 仅应清理已完成且过期的任务目录");
    assert.equal(res.removedSessions, 1, "独立 Edge 仅应清理已完成线程的过期 session");
    for (const id of [tSub.id, tAsk.id, tAuth.id]) {
      assert.equal(fs.existsSync(path.join(edgeDir, "runs", id)), true, `独立 Edge 挂起/待办任务 ${id} 应受保护`);
    }
    assert.equal(fs.existsSync(path.join(edgeDir, "runs", tDone.id)), false);
    for (const ctx of ["edge_ctx_sub", "edge_ctx_ask", "edge_ctx_auth"]) {
      assert.equal(fs.existsSync(path.join(sessionsDir, `${ctx}__claude.json`)), true, `独立 Edge 活跃线程 ${ctx} session 应受保护`);
    }
    assert.equal(fs.existsSync(path.join(sessionsDir, "edge_ctx_done__claude.json")), false);

    // Hub 不可达时应 fail-safe：跳过 runs/ 与 sessions/ 删除，但仍允许大日志轮转
    const offlineRun = path.join(edgeDir, "runs", "tsk_offline_old");
    fs.mkdirSync(offlineRun, { recursive: true });
    setMtimeDaysAgo(offlineRun, 20, nowMs);
    fs.writeFileSync(path.join(edgeDir, "daemon.log"), "z".repeat(11 * 1024 * 1024));

    const offlineDaemon = new DeviceDaemon({
      configDir: edgeDir,
      deviceId: "remote-mac",
      hubUrl: "http://127.0.0.1:9",
      client: {
        async listTasks() {
          throw new Error("ECONNREFUSED");
        },
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    const offlineRes = await offlineDaemon._pruneArtifacts({ nowMs });
    assert.equal(offlineRes.removedRuns, 0);
    assert.equal(offlineRes.removedSessions, 0);
    assert.equal(offlineRes.rotatedLog, true);
    assert.equal(fs.existsSync(offlineRun), true, "Hub 不可达时不得盲删任何本地 runs 目录");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(edgeDir, { recursive: true, force: true });
  }
});
