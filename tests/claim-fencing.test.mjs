import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { runInboxCommand } from "../src/client/inbox.mjs";
import { isClaimConflictError } from "../src/client/task-runner.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { MCP_OUTPUT_SCHEMAS } from "../src/core/mcp/output-schemas.mjs";
import { validateJsonSchema } from "../src/core/mcp/json-schema.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";

const mkTmp = (p = "ah-fence-") => fs.mkdtempSync(path.join(os.tmpdir(), p));

function makeSvc() {
  const dir = mkTmp();
  const store = new HubStore(path.join(dir, "hub.db"));
  store.createAgent({ id: "leader", name: "Leader", role: "leader" });
  store.createAgent({ id: "w1", name: "Worker 1", role: "worker" });
  return {
    store,
    svc: new TaskService(store),
    dbClaimToken: (id) => store.db.prepare("SELECT claim_token FROM tasks WHERE id = ?").get(id)?.claim_token ?? null,
    cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function issueOAuthToken(store, actorId) {
  const client = store.createOAuthClient({ clientName: "Fence", redirectUris: ["http://127.0.0.1:41999/cb"] });
  const now = Date.now(), tok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id, clientName: "Fence", actorId,
    accessTokenHash: hashToken(tok), accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`), refreshTokenExpiresAt: now + 86400_000, now,
  });
  return tok;
}

const callMcp = (c, id, name, args = {}) => c.post("/api/v1/mcp", { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const parseMcp = (r) => r?.result?.structuredContent ?? JSON.parse(r?.result?.content?.[0]?.text || "{}");

async function assert409(fns, code, isAsync = false) {
  for (const fn of fns) {
    if (isAsync) await assert.rejects(fn, (e) => e?.status === 409 && e?.code === code);
    else assert.throws(fn, (e) => e?.statusCode === 409 && e?.code === code);
  }
}

function makeAbortRunner(out = { code: 1, stdout: "", stderr: "aborted" }) {
  const state = { aborted: false, started: null };
  state.startedP = new Promise((r) => { state.started = r; });
  state.runner = (_c, _i, _t, _d, _e, { signal }) => new Promise((res) => {
    state.started();
    signal.addEventListener("abort", () => { state.aborted = true; res(out); }, { once: true });
  });
  return state;
}

// 注：此处 sess-1/sess-2 模拟服务层不同认领者；HTTP/MCP 下同 Agent 两个会话通过 claim_token 区分（见下一用例）。
test("#99 场景 2b: 租约过期回收重领后，旧会话 sess-1 写操作全 409 claim_ownership_mismatch", async () => {
  const { svc, dbClaimToken, cleanup } = makeSvc();
  try {
    const tid = svc.dispatchTasks({ fromNode: "leader", to: "w1", title: "2b", inputText: "run", maxRetries: 2 }).tasks[0].id;
    const c1 = svc.claimTaskById(tid, { claimant: "sess-1", leaseSec: 30 });
    assert.ok(c1.claim_token?.startsWith("clm_"));
    assert.equal(dbClaimToken(tid), c1.claim_token);
    const reclaimed = svc.reclaimStale(c1.lease_until + 1000);
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].state, "submitted");
    assert.equal(reclaimed[0].claimed_by, null);
    assert.equal(dbClaimToken(tid), null);

    const c2 = svc.claimTaskById(tid, { claimant: "sess-2", leaseSec: 30 });
    assert.equal(c2.claimed_by, "sess-2");
    assert.notEqual(c2.claim_token, c1.claim_token);

    await assert409([
      () => svc.complete(tid, { actorId: "sess-1", summary: "s", text: "s" }),
      () => svc.heartbeat(tid, { actorId: "sess-1", progress: { pct: 90 } }),
      () => svc.fail(tid, { actorId: "sess-1", error: "s" }),
      () => svc.ask(tid, { actorId: "sess-1", prompt: "s" }),
      () => svc.requestAuth(tid, { actorId: "sess-1", reason: "s" }),
      () => svc.addDeliverables(tid, { actorId: "sess-1", deliverables: ["https://example.com/pr/1"] }),
    ], "claim_ownership_mismatch");

    svc.heartbeat(tid, { actorId: "sess-2", claimToken: c2.claim_token, progress: { step: 2 } });
    assert.equal(dbClaimToken(tid), c2.claim_token);
    const done2 = svc.complete(tid, { actorId: "sess-2", claimToken: c2.claim_token, summary: "ok", text: "sess-2 result" });
    assert.equal(done2.state, "completed");
    assert.equal(dbClaimToken(tid), null);
    assert.equal(done2.receipt?.completed_by, "sess-2");
    assert.equal(done2.receipt?.text, "sess-2 result");
  } finally { cleanup(); }
});

test("#99 同 Agent 多轮 Fencing Token 校验、v3 升级窗口兼容与无 claimToken 向后兼容", async () => {
  const { store, svc, dbClaimToken, cleanup } = makeSvc();
  try {
    const tid = svc.dispatchTasks({ fromNode: "leader", to: "w1", title: "multi", inputText: "run", maxRetries: 3 }).tasks[0].id;
    const c1 = svc.claimTaskById(tid, { claimant: "w1", leaseSec: 30 });
    const tok1 = c1.claim_token;
    assert.equal(svc.reclaimStale(c1.lease_until + 1000).length, 1);
    assert.equal(dbClaimToken(tid), null);
    const c2 = svc.claimTaskById(tid, { claimant: "w1", leaseSec: 30 });
    const tok2 = c2.claim_token;
    assert.notEqual(tok2, tok1);

    await assert409([
      () => svc.complete(tid, { actorId: "w1", claimToken: tok1, summary: "o", text: "o" }),
      () => svc.heartbeat(tid, { actorId: "w1", claimToken: tok1, progress: { p: 1 } }),
      () => svc.fail(tid, { actorId: "w1", claimToken: tok1, error: "o" }),
      () => svc.ask(tid, { actorId: "w1", claimToken: tok1, prompt: "o" }),
      () => svc.requestAuth(tid, { actorId: "w1", claimToken: tok1, reason: "o" }),
    ], "stale_claim");

    svc.heartbeat(tid, { actorId: "w1", claimToken: tok2, progress: { ok: true } });
    assert.equal(dbClaimToken(tid), tok2);
    const asked = svc.ask(tid, { actorId: "w1", claimToken: tok2, prompt: "参数?" });
    assert.equal(asked.state, "input-required");
    assert.equal(dbClaimToken(tid), null);

    svc.reply(tid, { fromNode: "leader", body: "prod" });
    const c3 = svc.claimTaskById(tid, { claimant: "w1", leaseSec: 30 });
    const authed = svc.requestAuth(tid, { actorId: "w1", claimToken: c3.claim_token, reason: "confirm" });
    assert.equal(authed.state, "auth-required");
    assert.equal(dbClaimToken(tid), null);

    svc.decideApproval(tid, { decision: "approve", note: "ok" });
    svc.claimTaskById(tid, { claimant: "w1", leaseSec: 30 });
    const doneCompat = svc.complete(tid, { actorId: "w1", summary: "compat", text: "ok without token" });
    assert.equal(doneCompat.state, "completed");
    assert.equal(dbClaimToken(tid), null);

    // 模拟 v3 -> v4 升级窗口中已处于 working 且 claim_token=NULL、claimed_by 为旧设备 ID 的存量任务，应可平滑续租与完单
    const legacyTid = svc.dispatchTasks({ fromNode: "leader", to: "w1", title: "v3-inflight", inputText: "go" }).tasks[0].id;
    svc.claimTaskById(legacyTid, { claimant: "old-device-id", leaseSec: 30 });
    store.db.prepare("UPDATE tasks SET claim_token = NULL WHERE id = ?").run(legacyTid);
    assert.equal(svc.heartbeat(legacyTid, { actorId: "w1", progress: { ok: true } }).state, "working");
    assert.equal(svc.complete(legacyTid, { actorId: "w1", summary: "v3 ok", text: "v3 ok" }).state, "completed");
  } finally { cleanup(); }
});

test("#99 防伪造 hub-stale-reaper、同毫秒 CAS 与 isClaimConflictError 精确判定", () => {
  const { store, svc, dbClaimToken, cleanup } = makeSvc();
  try {
    assert.equal(isClaimConflictError({ status: 409, code: "stale_claim" }), true);
    assert.equal(isClaimConflictError({ status: 409, code: "agent_paused" }), false, "非认领类 409 不得被误吞");
    assert.equal(isClaimConflictError({ status: 500, code: "http_500" }), false);

    const tid = svc.dispatchTasks({ fromNode: "leader", to: "w1", title: "cas", inputText: "go", maxRetries: 1 }).tasks[0].id;
    const claimed = svc.claimTaskById(tid, { claimant: "w1", leaseSec: 30 });
    assert.throws(() => svc.fail(tid, { actorId: "hub-stale-reaper", error: "forged" }), (e) => e?.statusCode === 409 && e?.code === "claim_ownership_mismatch");

    const origTx = store.transaction.bind(store);
    let injected = false;
    store.transaction = (fn) => {
      if (!injected) { injected = true; store.db.prepare("UPDATE tasks SET claim_token = ? WHERE id = ?").run("clm_same_ms_new", tid); }
      return origTx(fn);
    };
    const reclaimed = svc.reclaimStale(claimed.lease_until + 1000);
    store.transaction = origTx;
    assert.equal(injected, true);
    assert.equal(reclaimed.length, 0);
    assert.equal(dbClaimToken(tid), "clm_same_ms_new");
  } finally { cleanup(); }
});

test("#99 HTTP / MCP 与 DeviceDaemon / AgentDaemon Fencing 集成", async () => {
  const hubDir = mkTmp("ah-fh-"), devDir = mkTmp("ah-fd-"), agDir = mkTmp("ah-fa-");
  const rt = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "owner_99" }, withDeviceDaemon: false });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_99" });
    const wHttpReg = await owner.post("/api/v1/agents", { id: "w-http", name: "WH", role: "worker", platform: "muse" });
    await owner.post("/api/v1/agents", { id: "w-mcp", name: "WM", role: "worker", platform: "gemini" });
    const wAgReg = await owner.post("/api/v1/agents", { id: "w-ag", name: "WA", role: "worker", platform: "muse" });
    const devReg = await pairTestDevice(owner, { id: "dev-f", name: "DevF", max_concurrent: 2 });

    // A. HTTP 全动作校验
    const wHttp = new GatewayClient(rt.url, { token: wHttpReg.token });
    const httpTid = (await owner.dispatchTask({ to: "w-http", title: "H", input_text: "go", max_retries: 2 })).tasks[0].id;
    const hc1 = await wHttp.claimTask(httpTid, { leaseSec: 30 });
    assert.equal(rt.taskService.reclaimStale(hc1.task.lease_until + 1000).length, 1);
    const hc2 = await wHttp.claimTask(httpTid, { leaseSec: 30 });
    const oldTok = hc1.task.claim_token, curTok = hc2.task.claim_token;
    assert.notEqual(curTok, oldTok);
    // 公开读接口（任务详情与线程）绝不泄露当前 claim_token，防止旧会话读一次任务拿到新令牌
    assert.equal((await owner.getTask(httpTid)).task.claim_token, undefined);
    assert.equal((await owner.get(`/api/v1/threads/${hc2.task.context_id}`)).thread.tasks[0].claim_token, undefined);

    await assert409([
      () => wHttp.heartbeat(httpTid, { claimToken: oldTok, progress: { p: 1 } }),
      () => wHttp.complete(httpTid, { claimToken: oldTok, summary: "o", text: "o" }),
      () => wHttp.fail(httpTid, { claimToken: oldTok, error: "o" }),
      () => wHttp.ask(httpTid, { claimToken: oldTok, prompt: "o" }),
      () => wHttp.requestAuth(httpTid, { claimToken: oldTok, reason: "o" }),
    ], "stale_claim", true);

    assert.equal((await wHttp.heartbeat(httpTid, { claimToken: curTok, progress: { s: 1 } })).task.state, "working");
    assert.equal((await wHttp.ask(httpTid, { claimToken: curTok, prompt: "q?" })).task.state, "input-required");
    await owner.replyTask(httpTid, { body: "ans" });
    const hc3 = await wHttp.claimTask(httpTid, { leaseSec: 30 });
    assert.equal((await wHttp.requestAuth(httpTid, { claimToken: hc3.task.claim_token, reason: "auth" })).task.state, "auth-required");
    await owner.decideApproval(httpTid, { decision: "approve" });
    const hc4 = await wHttp.claimTask(httpTid, { leaseSec: 30 });
    assert.equal((await wHttp.fail(httpTid, { claimToken: hc4.task.claim_token, error: "retry", retryable: true })).task.state, "submitted");
    const hc5 = await wHttp.claimTask(httpTid, { leaseSec: 30 });
    const silent = { log() {}, error() {} };
    await assert.rejects(() => runInboxCommand(["done", httpTid, "--summary", "x", "--claim-token", oldTok, "--hub", rt.url, "--token", wHttpReg.token], { configDir: hubDir, io: silent }), (e) => e?.status === 409 && e?.code === "stale_claim");
    process.env.AH_CLAIM_TOKEN = hc5.task.claim_token;
    try {
      assert.equal(await runInboxCommand(["done", httpTid, "--summary", "done", "--text", "http ok", "--hub", rt.url, "--token", wHttpReg.token], { configDir: hubDir, io: silent }), 0);
    } finally { delete process.env.AH_CLAIM_TOKEN; }
    assert.equal((await owner.getTask(httpTid)).task.state, "completed");

    // B. MCP a2a_submit_receipt + outputSchema 校验
    const wMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w-mcp") });
    const mcpTid = (await owner.dispatchTask({ to: "w-mcp", title: "M", input_text: "go", max_retries: 2 })).tasks[0].id;
    const mc1 = parseMcp(await callMcp(wMcp, 1, "a2a_claim_task", { task_id: mcpTid, lease_sec: 30 }));
    assert.equal(rt.taskService.reclaimStale(mc1.task.lease_until + 1000).length, 1);
    const mc2 = parseMcp(await callMcp(wMcp, 2, "a2a_claim_task", { task_id: mcpTid, lease_sec: 30 }));
    const staleMcp = await callMcp(wMcp, 3, "a2a_submit_receipt", { task_id: mcpTid, claim_token: mc1.task.claim_token, status: "completed", summary: "x", text: "x" });
    assert.equal(staleMcp.result?.isError, true);
    assert.match(staleMcp.result?.content?.[0]?.text || "", /stale_claim|已失效/);

    for (const [id, args] of [
      [4, { task_id: mcpTid, claim_token: mc2.task.claim_token, status: "heartbeat", progress: { s: "w" } }],
      [5, { task_id: mcpTid, claim_token: mc2.task.claim_token, status: "completed", summary: "ok", text: "mcp ok" }],
    ]) {
      const r = await callMcp(wMcp, id, "a2a_submit_receipt", args);
      assert.equal(r.result?.isError, false);
      assert.deepEqual(validateJsonSchema(MCP_OUTPUT_SCHEMAS.a2a_submit_receipt, r.result.structuredContent), []);
    }

    // C. DeviceDaemon (claimNext 领单 + 心跳 409 中止)
    saveWorkersJson(devDir, [{ key: "cli", name: "CLI", command: "mock {prompt}" }]);
    const devC = new GatewayClient(rt.url, { token: devReg.token });
    const devOk = new DeviceDaemon({ configDir: devDir, deviceId: "dev-f", hubUrl: rt.url, token: devReg.token, pollTimeoutSec: 1, heartbeatIntervalMs: 30, runner: async () => ({ code: 0, stdout: "dev ok", stderr: "" }) });
    await devOk.syncNow();
    const d1 = (await owner.dispatchTask({ to: "dev-f--cli", title: "D1", input_text: "go" })).tasks[0].id;
    assert.equal(await devOk.drainPendingTasks(Array.from({ length: 50 }, () => ({}))), 1);
    await Promise.all([...devOk._activeTasks.values()]);
    assert.equal((await owner.getTask(d1)).task.claimed_by, "dev-f--cli");
    assert.equal((await owner.getTask(d1)).task.state, "completed");

    const devR = makeAbortRunner();
    const devAbort = new DeviceDaemon({ configDir: devDir, deviceId: "dev-f", hubUrl: rt.url, token: devReg.token, pollTimeoutSec: 1, heartbeatIntervalMs: 30, runner: devR.runner });
    await devAbort.syncNow();
    const d2 = (await owner.dispatchTask({ to: "dev-f--cli", title: "D2", input_text: "slow", max_retries: 2 })).tasks[0].id;
    const oldDevC = await devC.claimTask(d2, { leaseSec: 30 });
    const devExecP = devAbort.executeTask(oldDevC.task);
    await devR.startedP;
    assert.equal(rt.taskService.reclaimStale(oldDevC.task.lease_until + 1000).length, 1);
    const newDevC = await devC.claimTask(d2, { leaseSec: 60 });
    await devExecP;
    assert.equal(devR.aborted, true);
    await devC.complete(d2, { claimToken: newDevC.task.claim_token, summary: "fresh", text: "fresh" });
    assert.equal((await owner.getTask(d2)).task.receipt?.text, "fresh");
    await Promise.all([devOk.stop({ graceMs: 100 }), devAbort.stop({ graceMs: 100 })]);

    // D. AgentDaemon (透传 claim_token + 心跳 409 中止不交僵尸回执)
    const hbToks = [], cmpToks = [];
    const realAg = new GatewayClient(rt.url, { token: wAgReg.token });
    const proxyAg = new Proxy(realAg, {
      get: (t, p) => p === "heartbeat" ? (id, o) => { hbToks.push(o?.claimToken); return t.heartbeat(id, o); }
        : p === "complete" ? (id, o) => { cmpToks.push(o?.claimToken ?? o?.claim_token); return t.complete(id, o); }
        : typeof t[p] === "function" ? t[p].bind(t) : t[p],
    });
    const agOk = new AgentDaemon({ configDir: agDir, agentId: "w-ag", hubUrl: rt.url, token: wAgReg.token, command: "mock {prompt}", client: proxyAg, pollTimeoutSec: 1, heartbeatIntervalMs: 25, runner: async () => { await new Promise((r) => setTimeout(r, 45)); return { code: 0, stdout: "ag ok", stderr: "" }; } });
    const a1 = (await owner.dispatchTask({ to: "w-ag", title: "A1", input_text: "hi" })).tasks[0].id;
    await agOk.runOnce();
    assert.ok(hbToks[0]?.startsWith("clm_") && cmpToks[0] === hbToks[0]);
    assert.equal((await owner.getTask(a1)).task.state, "completed");

    const agR = makeAbortRunner({ code: 0, stdout: "zombie", stderr: "" });
    const agAbort = new AgentDaemon({ configDir: agDir, agentId: "w-ag", hubUrl: rt.url, token: wAgReg.token, command: "mock {prompt}", pollTimeoutSec: 1, heartbeatIntervalMs: 30, runner: agR.runner });
    const a2 = (await owner.dispatchTask({ to: "w-ag", title: "A2", input_text: "slow", max_retries: 2 })).tasks[0].id;
    const agRunP = agAbort.runOnce();
    await agR.startedP;
    assert.equal(rt.taskService.reclaimStale(rt.store.getTask(a2).lease_until + 1000).length, 1);
    const newAgC = await realAg.claimTask(a2, { leaseSec: 60 });
    await agRunP;
    assert.equal(agR.aborted, true);
    assert.equal(rt.store.getTask(a2).state, "working");
    await realAg.complete(a2, { claimToken: newAgC.task.claim_token, summary: "ok", text: "second" });
    assert.equal((await owner.getTask(a2)).task.receipt?.text, "second");
    await Promise.all([agOk.stop({ graceMs: 100 }), agAbort.stop({ graceMs: 100 })]);
  } finally {
    await rt.stop();
    for (const d of [hubDir, devDir, agDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("#100 上层身份绑定集成测试（HTTP + MCP）: 禁止自报 agent_ids 或 claimant 跨节点领单", async () => {
  const dir = mkTmp("ah-100-");
  const rt = await startHubRuntime({ configDir: dir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "owner_100" }, withDeviceDaemon: false });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_100" });
    const agAReg = await owner.post("/api/v1/agents", { id: "agent-a", name: "Agent A", role: "worker", platform: "muse" });
    await owner.post("/api/v1/agents", { id: "agent-b", name: "Agent B", role: "worker" });
    await owner.post("/api/v1/agents", { id: "cloud-w", name: "Cloud", role: "worker" });
    const devAReg = await pairTestDevice(owner, { id: "dev-a", name: "Dev A", max_concurrent: 2 });
    const devBReg = await pairTestDevice(owner, { id: "dev-b", name: "Dev B", max_concurrent: 2 });
    const devAC = new GatewayClient(rt.url, { token: devAReg.token });
    await devAC.syncDevice("dev-a", [{ key: "cli", name: "A" }]);
    await new GatewayClient(rt.url, { token: devBReg.token }).syncDevice("dev-b", [{ key: "cli", name: "B" }]);
    const agAC = new GatewayClient(rt.url, { token: agAReg.token });
    const ctlC = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, rt.store.createController({ name: "Ctl" }).controller.id) });

    // 1) Agent 越权（队列 claimNext 与定向 /tasks/:id/claim）与 claimant 绑定
    const dB = (await owner.dispatchTask({ to: "agent-b", title: "B", input_text: "x" })).tasks[0].id;
    assert.equal((await agAC.post("/api/v1/tasks/claim", { agent_ids: ["agent-b"], claimant: "spoof" })).task, null);
    await assert.rejects(() => agAC.claimTask(dB), (e) => e?.status === 403);
    assert.equal((await owner.getTask(dB)).task.state, "submitted");
    const dA = (await owner.dispatchTask({ to: "agent-a", title: "A", input_text: "x" })).tasks[0].id;
    const ownA = await agAC.post("/api/v1/tasks/claim", { agent_ids: ["agent-b", "agent-a"], claimant: "spoof" });
    assert.equal(ownA.task.id, dA);
    assert.equal(ownA.task.claimed_by, "agent-a");

    // 2) Device 跨设备/跨云越权（队列与定向）与自身领单
    const dDevB = (await owner.dispatchTask({ to: "dev-b--cli", title: "DB", input_text: "x" })).tasks[0].id;
    await owner.dispatchTask({ to: "cloud-w", title: "CW", input_text: "x" });
    assert.equal((await devAC.post("/api/v1/tasks/claim", { agent_ids: ["dev-b--cli", "cloud-w"], claimant: "spoof" })).task, null);
    await assert.rejects(() => devAC.claimTask(dDevB), (e) => e?.status === 403);
    const dDevA = (await owner.dispatchTask({ to: "dev-a--cli", title: "DA", input_text: "x" })).tasks[0].id;
    const ownDevA = await devAC.post("/api/v1/tasks/claim", { agent_ids: ["dev-b--cli", "dev-a--cli"], claimant: "spoof" });
    assert.equal(ownDevA.task.id, dDevA);
    assert.equal(ownDevA.task.claimed_by, "dev-a--cli");
    assert.equal((await devAC.heartbeat(dDevA, { claimToken: ownDevA.task.claim_token, progress: { p: 1 } })).task.state, "working");
    assert.equal((await devAC.complete(dDevA, { claimToken: ownDevA.task.claim_token, summary: "ok", text: "ok" })).task.state, "completed");

    // 3) Controller 403 & 4) MCP 越权
    await assert.rejects(() => ctlC.post("/api/v1/tasks/claim", {}), (e) => e?.status === 403);
    const agAMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "agent-a") });
    const crossId = await callMcp(agAMcp, 1, "a2a_claim_task", { task_id: dB });
    assert.equal(crossId.result?.isError, true);
    assert.match(crossId.result?.content?.[0]?.text || "", /403|forbidden|无权/);
    assert.equal(parseMcp(await callMcp(agAMcp, 2, "a2a_claim_task", {})).task, null);
    const dA2 = (await owner.dispatchTask({ to: "agent-a", title: "A2", input_text: "x" })).tasks[0].id;
    const mcpOwn = parseMcp(await callMcp(agAMcp, 3, "a2a_claim_task", {}));
    assert.equal(mcpOwn.task.id, dA2);
    assert.equal(mcpOwn.task.claimed_by, "agent-a");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
