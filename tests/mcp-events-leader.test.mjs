import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { LongPollBroker } from "../src/core/broker.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  MCP_SUB_META_PREFIX,
  McpEventService,
  computeStandardWebhookSignatureHeader,
  parseStandardWebhookSecret,
} from "../src/core/mcp-events.mjs";
import {
  MCP_EVENT_INBOX_TASK_READY,
  MCP_EVENT_LEADER_UPDATES_READY,
  actorCanSubscribeEvent,
  actorCanSubscribeInboxEvent,
  actorCanSubscribeLeaderUpdatesEvent,
  handleMcpRpcMessage,
} from "../src/core/mcp-server.mjs";
import { buildMcpProbeEntry, describeRedactedShape } from "../src/core/mcp/events.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";
import { buildAgentOnboardingPrompt } from "../src/templates/index.mjs";
import { renderMcpEventsStatusCard } from "../src/web/components/agent-drawer.js";

function makeWhsec(bytes = 32) {
  return `whsec_${crypto.randomBytes(bytes).toString("base64")}`;
}

function verifyStandardSig(secretRaw, headers, rawBody) {
  const parsed = parseStandardWebhookSecret(secretRaw);
  assert.ok(parsed.ok);
  const expected = computeStandardWebhookSignatureHeader(
    [parsed.keyBytes],
    headers["webhook-id"],
    headers["webhook-timestamp"],
    rawBody
  );
  return String(headers["webhook-signature"] || "")
    .split(/\s+/)
    .filter(Boolean)
    .includes(expected);
}

function issueGrant(store, actorId, { now = Date.now(), clientName = "ChatGPT Dot" } = {}) {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  });
  const accessToken = `ah_oa_${crypto.randomBytes(20).toString("base64url")}`;
  const refreshToken = `ah_or_${crypto.randomBytes(20).toString("base64url")}`;
  const grant = store.createOAuthGrant({
    clientId: client.client_id,
    clientName,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: now + 30 * 86400_000,
    now,
  });
  return { client, grant, accessToken, refreshToken };
}

function makeRpcCtx({ store, taskService, broker, mcpEvents, agentId, role, grant, client }) {
  const agent = store.getAgent(agentId);
  return {
    actorKind: agent?.kind === "controller" ? "controller" : "agent",
    agentId,
    role,
    agent,
    rawActor: {
      kind: agent?.kind === "controller" ? "controller" : "agent",
      id: agentId,
      role,
      viaOAuth: true,
      oauthGrantId: grant.id,
      oauthClientId: client.client_id,
    },
    store,
    taskService,
    broker,
    mcpEvents,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHarness({
  store = new HubStore(":memory:"),
  serverSecret = "leader-events-test-secret-32bytes!",
  coalesceMs = 25,
  postReceiptRecheckMs = 50,
  retryDelaysMs = [20, 40],
  awaitingResponseGraceMs = 600_000,
  realtimeAttributionWindowMs = 180_000,
  envResolver = () => ({}),
} = {}) {
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store);
  const state = {
    fakeNow: Date.now(),
    deliveries: [],
    challenges: [],
    probeLines: [],
    customHandler: null,
  };
  const logger = {
    info: (line) => state.probeLines.push(String(line)),
    warn: () => {},
    error: () => {},
  };
  const httpSender = async (opts) => {
    if (state.customHandler) return await state.customHandler(opts);
    const parsed = JSON.parse(opts.body);
    if (parsed.type === "verification") {
      state.challenges.push({ ...opts, parsed });
      return { status: 200, text: JSON.stringify({ challenge: parsed.challenge }) };
    }
    state.deliveries.push({ ...opts, parsed });
    return { status: 200, text: JSON.stringify({ ok: true }) };
  };
  const mcpEvents = new McpEventService({
    store,
    serverSecret,
    hubUrlResolver: () => "https://ahub.up.railway.app",
    envResolver,
    httpSender,
    now: () => state.fakeNow,
    coalesceMs,
    postReceiptRecheckMs,
    retryDelaysMs,
    awaitingResponseGraceMs,
    realtimeAttributionWindowMs,
    logger,
  });
  broker.registerReachabilityProvider((agent, _dm, ts) => mcpEvents.isAgentEventReachable(agent, ts));
  store.setChangeHook((ev) => {
    broker.publish(ev);
    mcpEvents.handleEvent(ev);
  });
  return { store, broker, taskService, mcpEvents, state, logger };
}

test("协议目录、权限边界、未挂载回退与探针脱敏（leader.updates_ready）", async () => {
  const h = createHarness({ envResolver: () => ({ AH_MCP_EVENTS_PROBE: "1" }) });
  try {
    h.store.createAgent({ id: "leader-a", kind: "cloud", name: "Leader A", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h.store.createAgent({ id: "worker-a", kind: "cloud", name: "Worker A", role: "worker", platform: "chatgpt-dot", issueToken: false });
    const { controller } = h.store.createController({ name: "Ctrl" });
    h.store.upsertDevice({ id: "mac1", name: "Mac 1" });
    const devAgent = h.store.createAgent({ id: "dev-leader", kind: "device-worker", name: "Dev Leader", role: "leader", device_id: "mac1", worker_key: "codex", issueToken: false }).agent;

    const gLeader = issueGrant(h.store, "leader-a");
    const gWorker = issueGrant(h.store, "worker-a");
    const gCtrl = issueGrant(h.store, controller.id);

    const leaderCtx = makeRpcCtx({ ...h, agentId: "leader-a", role: "leader", ...gLeader });
    const workerCtx = makeRpcCtx({ ...h, agentId: "worker-a", role: "worker", ...gWorker });
    const ctrlCtx = makeRpcCtx({ ...h, agentId: controller.id, role: "controller", ...gCtrl });
    const devCtx = { actorKind: "agent", agentId: devAgent.id, role: "leader", agent: devAgent };

    assert.equal(actorCanSubscribeLeaderUpdatesEvent(leaderCtx), true);
    assert.equal(actorCanSubscribeLeaderUpdatesEvent(workerCtx), false);
    assert.equal(actorCanSubscribeLeaderUpdatesEvent(ctrlCtx), false);
    assert.equal(actorCanSubscribeLeaderUpdatesEvent(devCtx), false);
    assert.equal(actorCanSubscribeInboxEvent(workerCtx), true);
    assert.equal(actorCanSubscribeEvent(leaderCtx, MCP_EVENT_LEADER_UPDATES_READY), true);
    assert.equal(actorCanSubscribeEvent(workerCtx, MCP_EVENT_LEADER_UPDATES_READY), false);
    assert.equal(actorCanSubscribeEvent(leaderCtx, "unknown.event"), false);

    // events/list 按角色过滤且不刷新 last_seen_at
    h.store.db.prepare("UPDATE agents SET last_seen_at = NULL WHERE id = ?").run("leader-a");
    h.store._dirtyAgents.delete("leader-a");
    h.store._seenAgentCache.delete("leader-a");
    const lList = await handleMcpRpcMessage({ jsonrpc: "2.0", id: 1, method: "events/list", params: {} }, leaderCtx);
    assert.deepEqual(lList.result.events.map((e) => e.name), [MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY]);
    assert.equal(h.store.getAgent("leader-a").last_seen_at, null);

    const wList = await handleMcpRpcMessage({ jsonrpc: "2.0", id: 2, method: "events/list", params: {} }, workerCtx);
    assert.deepEqual(wList.result.events.map((e) => e.name), [MCP_EVENT_INBOX_TASK_READY]);

    const cList = await handleMcpRpcMessage({ jsonrpc: "2.0", id: 3, method: "events/list", params: {} }, ctrlCtx);
    assert.deepEqual(cList.result.events, []);

    // worker 订阅 leader.updates_ready 返回 -32024 leader_required（已挂载和未挂载 mcpEvents 都一致）
    const secret = makeWhsec(32);
    const cbUrl = "https://chatgpt.com/hooks/leader-secret-path-001";
    const wSub = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: cbUrl, secret } },
      },
      workerCtx
    );
    assert.equal(wSub.error?.code, -32024);
    assert.equal(wSub.error?.data?.error, "leader_required");

    const wSubNoEngine = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY },
      },
      { ...workerCtx, mcpEvents: null }
    );
    assert.equal(wSubNoEngine.error?.code, -32024);
    assert.equal(wSubNoEngine.error?.data?.error, "leader_required");

    // 探针白名单放行 leader.updates_ready，不泄露 URL/密钥/未知字段
    const shape = describeRedactedShape(
      { name: MCP_EVENT_LEADER_UPDATES_READY, delivery: { mode: "webhook", url: cbUrl, secret } },
      "params"
    );
    assert.equal(shape.name, "string(leader.updates_ready)");
    assert.ok(!JSON.stringify(shape).includes("leader-secret-path-001"));
    assert.ok(!JSON.stringify(shape).includes(secret));

    const entry = buildMcpProbeEntry({
      req: {
        method: "POST",
        headers: { "mcp-name": MCP_EVENT_LEADER_UPDATES_READY, "mcp-method": "events/subscribe" },
      },
      rpcPayload: {
        jsonrpc: "2.0",
        id: 6,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY, delivery: { mode: "webhook", url: cbUrl, secret } },
      },
      rpcRes: { jsonrpc: "2.0", id: 6, result: { id: "sub_x" } },
      mcpCtx: leaderCtx,
    });
    assert.equal(entry.headers["mcp-name"], MCP_EVENT_LEADER_UPDATES_READY);
    assert.equal(entry.params_shape.name, "string(leader.updates_ready)");

    // leader 订阅携带非空 arguments 拒绝 -32602
    const badFilter = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: { task_id: "t1" }, delivery: { mode: "webhook", url: cbUrl, secret } },
      },
      leaderCtx
    );
    assert.equal(badFilter.error?.code, -32602);
  } finally {
    h.mcpEvents.stop();
    h.store.close();
  }
});

test("单步完成唤醒、零正文签名校验、并行合并、ack_seq 防循环不吞新单与超大 since_seq 防毒化", async () => {
  const h = createHarness({ coalesceMs: 30, envResolver: () => ({ AH_MCP_EVENTS_PROBE: "1" }) });
  try {
    h.store.createAgent({ id: "leader-a", kind: "cloud", name: "Leader A", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h.store.createAgent({ id: "w1", kind: "cloud", name: "W1", role: "worker", platform: "generic", issueToken: false });
    h.store.createAgent({ id: "w2", kind: "cloud", name: "W2", role: "worker", platform: "generic", issueToken: false });
    const gLeader = issueGrant(h.store, "leader-a");
    const leaderCtx = makeRpcCtx({ ...h, agentId: "leader-a", role: "leader", ...gLeader });

    const cbUrl = "https://chatgpt.com/hooks/leader-cb";
    const secret = makeWhsec(32);
    const subRes = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: cbUrl, secret } },
      },
      leaderCtx
    );
    assert.ok(subRes.result?.id?.startsWith("sub_"));
    // 无待确认更新时不发空门铃
    await sleep(60);
    assert.equal(h.state.deliveries.length, 0);

    // 探针日志记录 challenge event_name
    assert.ok(h.state.probeLines.some((l) => l.includes('"phase":"challenge"') && l.includes('"event_name":"leader.updates_ready"')));

    // 1) 并行派发 T1、T2；两个 worker 同时完成 -> 合并窗内仅发 1 次门铃
    const d = h.taskService.dispatchTasks({
      fromNode: "leader-a",
      to: ["w1", "w2"],
      title: "并行调研",
      inputText: "绝对机密业务正文_DO_NOT_LEAK",
    });
    const t1 = d.tasks.find((t) => t.to_agent_id === "w1");
    const t2 = d.tasks.find((t) => t.to_agent_id === "w2");
    const c1 = h.taskService.claimTaskById(t1.id, { claimant: "w1", allowedAgentIds: ["w1"] });
    const c2 = h.taskService.claimTaskById(t2.id, { claimant: "w2", allowedAgentIds: ["w2"] });
    await sleep(50);
    assert.equal(h.state.deliveries.length, 0, "working 不得唤醒 leader.updates_ready");

    h.taskService.complete(t1.id, { actorId: "w1", claimToken: c1.claim_token, summary: "W1_DONE_SECRET", text: "W1_FULL_SECRET" });
    h.taskService.complete(t2.id, { actorId: "w2", claimToken: c2.claim_token, summary: "W2_DONE_SECRET", text: "W2_FULL_SECRET" });
    await sleep(90);
    assert.equal(h.state.deliveries.length, 1, "并行同时完成应合并为 1 次门铃");
    const deliv1 = h.state.deliveries[0];
    assert.equal(deliv1.parsed.name, MCP_EVENT_LEADER_UPDATES_READY);
    assert.deepEqual(deliv1.parsed.data, { reason: "pending" });
    assert.equal(verifyStandardSig(secret, deliv1.headers, deliv1.body), true);
    assert.ok(!deliv1.body.includes("绝对机密业务正文_DO_NOT_LEAK"));
    assert.ok(!deliv1.body.includes("W1_DONE_SECRET") && !deliv1.body.includes("W2_FULL_SECRET"));
    assert.ok(h.state.probeLines.some((l) => l.includes('"phase":"delivery"') && l.includes('"event_name":"leader.updates_ready"')));

    // 2) 使用 ack_seq（advance: false）拉取 T1/T2 后未二次确认 -> seenSeq 已记下，不循环重推
    const check1 = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "a2a_check_updates", arguments: { ack_seq: 0 } },
      },
      leaderCtx
    );
    const upd1 = JSON.parse(check1.result.content[0].text);
    assert.equal(upd1.updates.length, 2);
    assert.equal(upd1.watermark, 0);
    assert.ok(upd1.next_seq > 0);
    assert.equal(h.mcpEvents.getAgentEventsHealth("leader-a", h.state.fakeNow).by_event[MCP_EVENT_LEADER_UPDATES_READY].status, "healthy");

    // 人工触发一次投递重检，确认 already_seen 拦截不循环重推
    const skipRes = await h.mcpEvents._deliverForSubscription(subRes.result.id);
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.reason, "already_seen");

    // 3) 即使 T1/T2 仍未 ack，新任务 T3 完成仍立即触发新门铃（绝不吞新更新）
    const d3 = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "T3", inputText: "T3" });
    const c3 = h.taskService.claimTaskById(d3.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.complete(d3.tasks[0].id, { actorId: "w1", claimToken: c3.claim_token, summary: "T3 ok", text: "T3 ok" });
    await sleep(90);
    assert.equal(h.state.deliveries.length, 2, "T3 完成必须立刻触发新门铃");

    // 4) 恶意超大 since_seq（无论是否传 advance: false）均不得毒化水位或内存 seenSeq 游标
    const poisonedNoAdv = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "a2a_check_updates", arguments: { since_seq: 999999999, advance: false } },
      },
      leaderCtx
    );
    assert.equal(JSON.parse(poisonedNoAdv.result.content[0].text).updates.length, 0);
    const poisonedCall = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "a2a_check_updates", arguments: { since_seq: 999999999 } },
      },
      leaderCtx
    );
    assert.equal(JSON.parse(poisonedCall.result.content[0].text).updates.length, 0);
    assert.ok(h.store.getWatermark("leader-a") <= h.store.currentSeq(), "超大 since_seq 不得毒化 SQLite watermark");
    const d4 = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "T4", inputText: "T4" });
    const c4 = h.taskService.claimTaskById(d4.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.complete(d4.tasks[0].id, { actorId: "w1", claimToken: c4.claim_token, summary: "T4 ok", text: "T4 ok" });
    await sleep(90);
    assert.equal(h.state.deliveries.length, 3, "超大 since_seq 不得毒化游标屏蔽 T4");

    // 5) 正常 ack_seq 确认后再次无更新 -> updates_empty，不发空门铃
    const ackAll = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "a2a_check_updates", arguments: { ack_seq: h.store.currentSeq() } },
      },
      leaderCtx
    );
    const ackParsed = JSON.parse(ackAll.result.content[0].text);
    assert.equal(ackParsed.watermark, h.store.currentSeq());
    const skipEmpty = await h.mcpEvents._deliverForSubscription(subRes.result.id);
    assert.equal(skipEmpty.skipped, true);
    assert.equal(skipEmpty.reason, "updates_empty");
  } finally {
    h.mcpEvents.stop();
    h.store.close();
  }
});

test("触发范围克制、多 Leader 隔离、Coordinator 子任务与自打卡边界", async () => {
  const h = createHarness({ coalesceMs: 25 });
  try {
    h.store.createAgent({ id: "leader-a", kind: "cloud", name: "Leader A", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h.store.createAgent({ id: "leader-b", kind: "cloud", name: "Leader B", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h.store.createAgent({ id: "w1", kind: "cloud", name: "W1", role: "worker", platform: "generic", issueToken: false });
    const gA = issueGrant(h.store, "leader-a");
    const gB = issueGrant(h.store, "leader-b");
    const ctxA = makeRpcCtx({ ...h, agentId: "leader-a", role: "leader", ...gA });
    const ctxB = makeRpcCtx({ ...h, agentId: "leader-b", role: "leader", ...gB });

    const subA = (await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "events/subscribe", params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: "https://chatgpt.com/hooks/a", secret: makeWhsec(32) } } },
      ctxA
    )).result.id;
    const subB = (await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "events/subscribe", params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: "https://chatgpt.com/hooks/b", secret: makeWhsec(32) } } },
      ctxB
    )).result.id;

    const deliveredTo = (subId) => h.state.deliveries.filter((d) => d.headers["X-MCP-Subscription-Id"] === subId).length;
    const ackA = () => h.store.setWatermark("leader-a", h.store.currentSeq());

    // 1) Leader A 自己的 edge_cron 自打卡、自派自完、working、heartbeat、progress、自己 cancel 均不触发
    h.taskService.ingestScheduleTask({ agentId: "leader-a", scheduleId: "job1", summary: "ok" });
    const selfD = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["leader-a"], title: "Self", inputText: "x" });
    const selfC = h.taskService.claimTaskById(selfD.tasks[0].id, { claimant: "leader-a", allowedAgentIds: ["leader-a"] });
    h.taskService.heartbeat(selfD.tasks[0].id, { actorId: "leader-a", claimToken: selfC.claim_token, progress: { text: "hb" } });
    h.taskService.reportActivity(selfD.tasks[0].id, { actorId: "leader-a", claimToken: selfC.claim_token, kind: "progress", text: "p" });
    h.taskService.complete(selfD.tasks[0].id, { actorId: "leader-a", claimToken: selfC.claim_token, summary: "self done", text: "done" });
    const ownCancelD = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "OwnCancel", inputText: "x" });
    h.taskService.cancel(ownCancelD.tasks[0].id, { fromNode: "leader-a", reason: "leader canceled" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 0, "自打卡/自派自完/working/heartbeat/progress/自取消不得唤醒");
    assert.equal(deliveredTo(subB), 0);
    ackA();

    // 2) failed（不可重试）唤醒 Leader A，不影响 Leader B；retryable=true（requeued -> submitted）不唤醒
    const dFail = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "Retry", inputText: "x", maxRetries: 2 });
    const cFail1 = h.taskService.claimTaskById(dFail.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.fail(dFail.tasks[0].id, { actorId: "w1", claimToken: cFail1.claim_token, error: "temp", retryable: true });
    await sleep(80);
    assert.equal(deliveredTo(subA), 0, "可重试 requeued 不得唤醒 leader.updates_ready");
    const cFail2 = h.taskService.claimTaskById(dFail.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.fail(dFail.tasks[0].id, { actorId: "w1", claimToken: cFail2.claim_token, error: "fatal", retryable: false });
    await sleep(80);
    assert.equal(deliveredTo(subA), 1);
    assert.equal(deliveredTo(subB), 0, "多 Leader 必须严格隔离");
    ackA();

    // 3) 机主 cancel 唤醒 Leader A
    const dOwnerCancel = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "OwnerCancel", inputText: "x" });
    h.taskService.cancel(dOwnerCancel.tasks[0].id, { fromNode: "owner", reason: "owner canceled" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 2);
    ackA();

    // 4) input-required 与 auth-required 及其 rejected 均唤醒
    const dAsk = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "Ask", inputText: "x" });
    const cAsk = h.taskService.claimTaskById(dAsk.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.ask(dAsk.tasks[0].id, { actorId: "w1", claimToken: cAsk.claim_token, prompt: "which?" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 3);
    ackA();

    const dAuth = h.taskService.dispatchTasks({ fromNode: "leader-a", to: ["w1"], title: "Auth", inputText: "x" });
    const cAuth = h.taskService.claimTaskById(dAuth.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.requestAuth(dAuth.tasks[0].id, { actorId: "w1", claimToken: cAuth.claim_token, reason: "danger" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 4);
    ackA();

    h.taskService.decideApproval(dAuth.tasks[0].id, { decision: "rejected", note: "no" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 5);
    ackA();

    // 5) Coordinator 子任务正常终态不唤醒；阻塞态（input-required / auth-required）唤醒
    const coordSub = h.taskService.dispatchTasks({
      fromNode: "leader-a",
      to: ["w1"],
      title: "CoordSub",
      inputText: "x",
      params: { _coord_subtask: { root_task_id: "tsk_root_mock", round: 1 } },
      source: "coordinator_subtask",
    });
    const cSub = h.taskService.claimTaskById(coordSub.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.complete(coordSub.tasks[0].id, { actorId: "w1", claimToken: cSub.claim_token, summary: "sub ok", text: "sub ok" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 5, "Coordinator 子任务正常终态不得唤醒 leader.updates_ready");
    ackA();

    const coordAsk = h.taskService.dispatchTasks({
      fromNode: "leader-a",
      to: ["w1"],
      title: "CoordSubAsk",
      inputText: "x",
      params: { _coord_subtask: { root_task_id: "tsk_root_mock", round: 1 } },
      source: "coordinator_subtask",
    });
    const cSubAsk = h.taskService.claimTaskById(coordAsk.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.ask(coordAsk.tasks[0].id, { actorId: "w1", claimToken: cSubAsk.claim_token, prompt: "need input" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 6, "Coordinator 子任务 input-required 必须唤醒");
    ackA();

    // Coordinator 子任务 auth-required 必须唤醒
    const coordAuth = h.taskService.dispatchTasks({
      fromNode: "leader-a",
      to: ["w1"],
      title: "CoordSubAuth",
      inputText: "x",
      params: { _coord_subtask: { root_task_id: "tsk_root_mock", round: 1 } },
      source: "coordinator_subtask",
    });
    const cSubAuth = h.taskService.claimTaskById(coordAuth.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.requestAuth(coordAuth.tasks[0].id, { actorId: "w1", claimToken: cSubAuth.claim_token, reason: "approve sub" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 7, "Coordinator 子任务 auth-required 必须唤醒");
    ackA();

    // Coordinator 子任务 cancel 不唤醒
    const coordCancel = h.taskService.dispatchTasks({
      fromNode: "leader-a",
      to: ["w1"],
      title: "CoordSubCancel",
      inputText: "x",
      params: { _coord_subtask: { root_task_id: "tsk_root_mock", round: 1 } },
      source: "coordinator_subtask",
    });
    h.taskService.cancel(coordCancel.tasks[0].id, { fromNode: "owner", reason: "stop" });
    await sleep(80);
    assert.equal(deliveredTo(subA), 7, "Coordinator 子任务 canceled 不得唤醒");

    assert.equal(deliveredTo(subB), 0);
  } finally {
    h.mcpEvents.stop();
    h.store.close();
  }
});

test("双事件独立 Challenge、消费归因隔离、可达性判定、单边 degraded 不被掩盖与角色升降级", async () => {
  const h = createHarness({ coalesceMs: 25, postReceiptRecheckMs: 500 });
  try {
    h.store.createAgent({ id: "leader-dual", kind: "cloud", name: "Dual Leader", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h.store.createAgent({ id: "w1", kind: "cloud", name: "W1", role: "worker", platform: "generic", issueToken: false });
    const gL = issueGrant(h.store, "leader-dual");
    const lCtx = makeRpcCtx({ ...h, agentId: "leader-dual", role: "leader", ...gL });

    const sharedUrl = "https://chatgpt.com/hooks/shared-dual";
    const sharedSecret = makeWhsec(32);

    // 1) 先只订 leader.updates_ready -> isAgentEventReachable 必须为 false
    const subUpdates = (await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "events/subscribe", params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: sharedUrl, secret: sharedSecret } } },
      lCtx
    )).result.id;
    assert.equal(h.state.challenges.length, 1);
    assert.equal(h.mcpEvents.isAgentEventReachable("leader-dual", h.state.fakeNow), false);
    assert.equal(h.mcpEvents.getAgentEventsHealth("leader-dual", h.state.fakeNow).reachable, false);

    // 2) 同 URL + 同密钥再订 inbox.task_ready -> 必须重新发起 Challenge 且 X-MCP-Subscription-Id 不同
    const subInbox = (await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "events/subscribe", params: { name: MCP_EVENT_INBOX_TASK_READY, arguments: {}, delivery: { mode: "webhook", url: sharedUrl, secret: sharedSecret } } },
      lCtx
    )).result.id;
    assert.notEqual(subInbox, subUpdates);
    assert.equal(h.state.challenges.length, 2, "不同事件同 URL/密钥必须分别做 Challenge 验活");
    assert.equal(h.state.challenges[0].headers["X-MCP-Subscription-Id"], subUpdates);
    assert.equal(h.state.challenges[1].headers["X-MCP-Subscription-Id"], subInbox);
    assert.equal(h.mcpEvents.isAgentEventReachable("leader-dual", h.state.fakeNow), true);

    // 3) 触发双方投递后验证消费归因隔离
    h.taskService.dispatchTasks({ fromNode: "owner", to: ["leader-dual"], title: "Direct", inputText: "direct" });
    const dSub = h.taskService.dispatchTasks({ fromNode: "leader-dual", to: ["w1"], title: "Sub", inputText: "sub" });
    const cSub = h.taskService.claimTaskById(dSub.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h.taskService.complete(dSub.tasks[0].id, { actorId: "w1", claimToken: cSub.claim_token, summary: "ok", text: "ok" });
    await sleep(90);
    assert.equal(h.mcpEvents._recheckTimers.has(subUpdates), false, "leader.updates_ready 绝不可挂 15 秒复查定时器");

    // 调 a2a_poll_inbox 仅升 inbox.task_ready 为 healthy，不升 leader.updates_ready
    await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "a2a_poll_inbox", arguments: {} } },
      lCtx
    );
    const hAfterPoll = h.mcpEvents.getAgentEventsHealth("leader-dual", h.state.fakeNow);
    assert.deepEqual(hAfterPoll.events, [MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY]);
    assert.equal(hAfterPoll.by_event[MCP_EVENT_INBOX_TASK_READY].status, "healthy");
    assert.equal(hAfterPoll.by_event[MCP_EVENT_LEADER_UPDATES_READY].status, "awaiting_response");

    // 4) 让 leader.updates_ready 连续失败进入 degraded -> 顶层 status 必须体现 degraded 且不被 inbox healthy 掩盖
    h.mcpEvents._recordDeliveryFailure(
      subUpdates,
      h.mcpEvents._subsById.get(subUpdates).instance_id,
      { code: "http_500", message: "updates 回调 500", now: h.state.fakeNow }
    );
    h.mcpEvents._recordDeliveryFailure(
      subUpdates,
      h.mcpEvents._subsById.get(subUpdates).instance_id,
      { code: "http_500", message: "updates 回调 500", now: h.state.fakeNow }
    );
    h.mcpEvents._recordDeliveryFailure(
      subUpdates,
      h.mcpEvents._subsById.get(subUpdates).instance_id,
      { code: "http_500", message: "updates 回调 500", now: h.state.fakeNow }
    );
    const hMixed = h.mcpEvents.getAgentEventsHealth("leader-dual", h.state.fakeNow);
    assert.equal(hMixed.status, "degraded", "单边 degraded 不得被另一边 healthy 掩盖");
    assert.equal(hMixed.last_error, "updates 回调 500");
    assert.equal(hMixed.by_event[MCP_EVENT_INBOX_TASK_READY].status, "healthy");
    assert.equal(hMixed.by_event[MCP_EVENT_LEADER_UPDATES_READY].status, "degraded");

    // 5) 验证 a2a_check_updates 仅更新 leader.updates_ready，不影响 inbox.task_ready 健康度
    const subInboxRec = h.mcpEvents._subsById.get(subInbox);
    h.mcpEvents._updateSubHealth(subInbox, subInboxRec.instance_id, (prev) => ({ ...prev, status: "awaiting_response", awaiting_since: h.state.fakeNow, unacked_deliveries: 1 }));
    await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "a2a_check_updates", arguments: {} } },
      lCtx
    );
    const hAfterUpdates = h.mcpEvents.getAgentEventsHealth("leader-dual", h.state.fakeNow);
    assert.equal(hAfterUpdates.by_event[MCP_EVENT_INBOX_TASK_READY].status, "awaiting_response", "a2a_check_updates 不得升级 inbox.task_ready");

    // 6) 角色降级 leader -> worker 自动撤销 leader.updates_ready 并拦截在途 Challenge
    let releaseRace;
    const raceStarted = new Promise((res) => {
      h.state.customHandler = async ({ body, url }) => {
        const p = JSON.parse(body);
        if (url.includes("race-leader") && p.type === "verification") {
          res();
          await new Promise((r) => { releaseRace = r; });
          return { status: 200, text: JSON.stringify({ challenge: p.challenge }) };
        }
        if (p.type === "verification") return { status: 200, text: JSON.stringify({ challenge: p.challenge }) };
        return { status: 200, text: "{}" };
      };
    });
    const racePromise = handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "events/subscribe",
        params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: "https://chatgpt.com/hooks/race-leader", secret: makeWhsec(32) } },
      },
      lCtx
    );
    await raceStarted;
    h.store.updateAgent("leader-dual", { role: "worker" });
    releaseRace();
    const raceRes = await racePromise;
    assert.equal(raceRes.error?.code, -32015, "角色降级期间在途 Challenge 必须拒绝落库");
    assert.equal(h.store.listMetaByPrefix(MCP_SUB_META_PREFIX).length, 0);

    // 7) worker -> leader 升级后刷新 events/list 即可重新订阅
    h.state.customHandler = null;
    h.store.updateAgent("leader-dual", { role: "leader" });
    const upgradedCtx = makeRpcCtx({ ...h, agentId: "leader-dual", role: "leader", ...gL });
    const upgradedList = await handleMcpRpcMessage({ jsonrpc: "2.0", id: 6, method: "events/list", params: {} }, upgradedCtx);
    assert.deepEqual(upgradedList.result.events.map((e) => e.name), [MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY]);
    const resub = await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 7, method: "events/subscribe", params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: sharedUrl, secret: sharedSecret } } },
      upgradedCtx
    );
    assert.ok(resub.result?.id?.startsWith("sub_"));
  } finally {
    h.mcpEvents.stop();
    h.store.close();
  }
});

test("503 退避重试、Hub 重启 reconcileOnStartup 恢复与 HTTP /updates 接线", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-leader-events-restart-"));
  const dbPath = path.join(dir, "hub.db");
  const serverSecret = "restart-secret-leader-events-32b";

  let store1 = new HubStore(dbPath);
  const h1 = createHarness({ store: store1, serverSecret, coalesceMs: 20, retryDelaysMs: [25, 50] });
  let attempts = 0;
  try {
    h1.store.createAgent({ id: "leader-r", kind: "cloud", name: "Leader R", role: "leader", platform: "chatgpt-dot", issueToken: false });
    h1.store.createAgent({ id: "w1", kind: "cloud", name: "W1", role: "worker", platform: "generic", issueToken: false });
    const g = issueGrant(h1.store, "leader-r");
    const lCtx = makeRpcCtx({ ...h1, agentId: "leader-r", role: "leader", ...g });

    await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "events/subscribe", params: { name: MCP_EVENT_LEADER_UPDATES_READY, arguments: {}, delivery: { mode: "webhook", url: "https://chatgpt.com/hooks/retry-cb", secret: makeWhsec(32) } } },
      lCtx
    );

    h1.state.customHandler = async ({ body }) => {
      const p = JSON.parse(body);
      if (p.type === "verification") return { status: 200, text: JSON.stringify({ challenge: p.challenge }) };
      attempts += 1;
      if (attempts === 1) return { status: 503, text: "busy" };
      h1.state.deliveries.push({ parsed: p });
      return { status: 200, text: "{}" };
    };

    const d = h1.taskService.dispatchTasks({ fromNode: "leader-r", to: ["w1"], title: "RetryTask", inputText: "x" });
    const c = h1.taskService.claimTaskById(d.tasks[0].id, { claimant: "w1", allowedAgentIds: ["w1"] });
    h1.taskService.complete(d.tasks[0].id, { actorId: "w1", claimToken: c.claim_token, summary: "done", text: "done" });
    await sleep(150);
    assert.equal(attempts, 2, "503 后应退避重试并成功投递");
    assert.equal(h1.state.deliveries.length, 1);

    // 模拟 Hub 重启：watermark 仍为 0，重启后 reconcileOnStartup 必须再次唤醒
    h1.mcpEvents.stop();
    h1.store.close();

    const store2 = new HubStore(dbPath);
    const h2 = createHarness({ store: store2, serverSecret, coalesceMs: 20 });
    try {
      h2.mcpEvents.reconcileOnStartup();
      await sleep(90);
      assert.equal(h2.state.deliveries.length, 1, "重启后未确认增量必须触发恢复唤醒");
      assert.equal(h2.state.deliveries[0].parsed.name, MCP_EVENT_LEADER_UPDATES_READY);
    } finally {
      h2.mcpEvents.stop();
      h2.store.close();
    }
  } finally {
    try { h1.mcpEvents.stop(); } catch {}
    try { h1.store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 验证真实 HTTP 运行时 GET /api/v1/agents/:id/updates 正确接入 mcpEvents.onLeaderUpdatesConsumed
  const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-leader-http-upd-"));
  const rt = await startHubRuntime({
    configDir: rtDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_rt" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_rt" });
    const createdHttpLeader = await owner.post("/api/v1/agents", {
      id: "leader-http",
      platform: "generic-http",
      name: "Leader HTTP",
      role: "leader",
    });
    const httpLeader = new GatewayClient(rt.url, { token: createdHttpLeader.token });
    const consumedCalls = [];
    const origConsumed = rt.mcpEvents.onLeaderUpdatesConsumed.bind(rt.mcpEvents);
    rt.mcpEvents.onLeaderUpdatesConsumed = (agentId, opts) => {
      consumedCalls.push({ agentId, ...opts });
      return origConsumed(agentId, opts);
    };
    const resUpd = await httpLeader.get("/api/v1/agents/leader-http/updates");
    assert.equal(resUpd.ok, true);
    assert.equal(consumedCalls.length, 1, "HTTP /updates 必须调用 mcpEvents.onLeaderUpdatesConsumed");
    assert.equal(consumedCalls[0].agentId, "leader-http");
    assert.equal(consumedCalls[0].grantId, "");
    assert.equal(consumedCalls[0].hasCustomSinceSeq, false);

    const resSince = await httpLeader.get("/api/v1/agents/leader-http/updates?since=999999");
    assert.equal(resSince.ok, true);
    assert.equal(consumedCalls.length, 2);
    assert.equal(consumedCalls[1].hasCustomSinceSeq, true);
  } finally {
    await rt.stop();
    fs.rmSync(rtDir, { recursive: true, force: true });
  }
});

test("模板与 UI 渲染校验（Leader 三条自动化文案、events 标签与 XSS 转义）", () => {
  const leaderPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://ahub.up.railway.app",
    agent: { id: "dot-l", name: "Dot Leader", role: "leader", platform: "chatgpt-dot", poll_interval_min: 60 },
    token: "ah_ag_secret",
  });
  assert.ok(leaderPrompt.includes("三条自动化"));
  assert.ok(leaderPrompt.includes("任务 A1") && leaderPrompt.includes("inbox.task_ready"));
  assert.ok(leaderPrompt.includes("任务 A2") && leaderPrompt.includes("leader.updates_ready"));
  assert.ok(leaderPrompt.includes("避免高频轮询等回执"));

  const genericLeaderPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://ahub.up.railway.app",
    agent: { id: "gen-l", name: "Gen Leader", role: "leader", platform: "generic", poll_interval_min: 5 },
    token: "ah_ag_secret",
  });
  assert.ok(genericLeaderPrompt.includes("leader.updates_ready"));
  assert.ok(genericLeaderPrompt.includes("inbox.task_ready"));

  const workerPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://ahub.up.railway.app",
    agent: { id: "dot-w", name: "Dot Worker", role: "worker", platform: "chatgpt-dot", poll_interval_min: 60 },
    token: "ah_ag_secret",
  });
  assert.ok(workerPrompt.includes("两条自动化"));
  assert.equal(workerPrompt.includes("任务 A1"), false);
  assert.equal(workerPrompt.includes("任务 A2"), false);

  const cardHtml = renderMcpEventsStatusCard({
    id: "dot-l",
    kind: "cloud",
    mcp_events_health: {
      status: "degraded",
      enabled: true,
      active_count: 2,
      events: ["inbox.task_ready", "leader.updates_ready", "<img src=x onerror=alert(1)>"],
      last_error: "updates failed",
    },
  });
  assert.ok(cardHtml.includes('data-mcp-events-status="degraded"'));
  assert.ok(cardHtml.includes("inbox.task_ready"));
  assert.ok(cardHtml.includes("leader.updates_ready"));
  assert.equal(cardHtml.includes("<img"), false, "events 标签必须 escapeHtml 防 XSS");
  assert.ok(cardHtml.includes("&lt;img"));
});
