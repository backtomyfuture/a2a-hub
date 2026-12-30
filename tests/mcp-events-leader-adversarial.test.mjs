// leader.updates_ready 对抗性测试：覆盖权限边界、水位防毒化、分页续推、并发竞态、触发克制与 UI/探针安全。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LongPollBroker } from "../src/core/broker.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { McpEventService } from "../src/core/mcp-events.mjs";
import {
  MCP_EVENT_INBOX_TASK_READY as INBOX,
  MCP_EVENT_LEADER_UPDATES_READY as LEADER,
  handleMcpRpcMessage,
} from "../src/core/mcp-server.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";
import { resolveAgentAvailability } from "../src/web/agent-view-model.js";
import { renderMcpEventsStatusCard } from "../src/web/components/agent-drawer.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(60);
const whsec = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;
const URL_A = "https://chatgpt.com/hooks/SECRET_PATH_A";
const URL_B = "https://chatgpt.com/hooks/SECRET_PATH_B";

function harness({ retryDelaysMs = [20, 40], probe = false } = {}) {
  const store = new HubStore(":memory:");
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store);
  const state = { deliveries: [], challenges: [], logs: [], onDelivery: null, onChallenge: null };
  const mcpEvents = new McpEventService({
    store,
    serverSecret: "leader-events-adversarial-secret-32b",
    hubUrlResolver: () => "https://ahub.up.railway.app",
    envResolver: () => (probe ? { AH_MCP_EVENTS_PROBE: "1" } : {}),
    coalesceMs: 10,
    postReceiptRecheckMs: 20,
    retryDelaysMs,
    logger: { info: (l) => state.logs.push(String(l)), warn: () => {}, error: () => {} },
    httpSender: async (opts) => {
      const parsed = JSON.parse(opts.body);
      const ok = { status: 200, text: JSON.stringify({ challenge: parsed.challenge }) };
      if (parsed.type === "verification") {
        state.challenges.push(opts);
        if (state.onChallenge) await state.onChallenge(opts);
        return ok;
      }
      state.deliveries.push({ ...opts, parsed });
      return state.onDelivery ? await state.onDelivery(opts, state.deliveries.length) : ok;
    },
  });
  broker.registerReachabilityProvider((agent, _dm, ts) => mcpEvents.isAgentEventReachable(agent, ts));
  store.setChangeHook((ev) => {
    broker.publish(ev);
    mcpEvents.handleEvent(ev);
  });
  const agent = (id, role = "worker") =>
    store.createAgent({ id, kind: "cloud", name: id, role, platform: "chatgpt-dot", issueToken: false });
  const grant = (actorId) => {
    const client = store.createOAuthClient({ clientName: "Dot", redirectUris: ["https://chatgpt.com/cb"] });
    return store.createOAuthGrant({
      clientId: client.client_id,
      clientName: "Dot",
      actorId,
      accessTokenHash: hashToken(crypto.randomBytes(20).toString("hex")),
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenHash: hashToken(crypto.randomBytes(20).toString("hex")),
      refreshTokenExpiresAt: Date.now() + 86400_000,
      now: Date.now(),
    });
  };
  const ctx = (id, g) => {
    const a = store.getAgent(id);
    return {
      actorKind: "agent",
      agentId: id,
      role: a.role,
      agent: a,
      rawActor: { kind: "agent", id, role: a.role, viaOAuth: true, oauthGrantId: g?.id, oauthClientId: g?.client_id },
      store,
      taskService,
      broker,
      mcpEvents,
    };
  };
  const rpc = (c, method, params) => handleMcpRpcMessage({ jsonrpc: "2.0", id: 1, method, params }, c);
  const sub = async (c, name = LEADER, url = URL_A, secret = whsec(), extra = {}) =>
    rpc(c, "events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret }, ...extra });
  const check = async (c, args = {}) => {
    const res = await rpc(c, "tools/call", { name: "a2a_check_updates", arguments: args });
    assert.ok(res.result && !res.result.isError, JSON.stringify(res));
    return JSON.parse(res.result.content[0].text);
  };
  const dispatch = (from, to, title = "t") =>
    taskService.dispatchTasks({ fromNode: from, to: [to], title, inputText: "BODY_SECRET" }).tasks[0];
  const claim = (task, who) => taskService.claimTaskById(task.id, { claimant: who, allowedAgentIds: [who] });
  const finish = (from, to, title = "t") => {
    const task = dispatch(from, to, title);
    const c = claim(task, to);
    taskService.complete(task.id, { actorId: to, claimToken: c.claim_token, summary: "SUMMARY_SECRET", text: "TEXT_SECRET" });
    return task;
  };
  const close = () => {
    mcpEvents.stop();
    store.close();
  };
  return { store, broker, taskService, mcpEvents, state, agent, grant, ctx, rpc, sub, check, dispatch, claim, finish, close };
}

function setup(opts) {
  const h = harness(opts);
  h.agent("leader-a", "leader");
  h.agent("w1");
  const g = h.grant("leader-a");
  return { ...h, g, ctxA: h.ctx("leader-a", g) };
}

// ---- 1. 权限与身份 ----

test("权限: 非 Leader / 匿名 / 变形事件名 / 非法参数均拒绝（挂载与未挂载）", async () => {
  const h = setup();
  try {
    const gw = h.grant("w1");
    const { controller } = h.store.createController({ name: "C" });
    h.store.upsertDevice({ id: "mac1", name: "Mac" });
    const dev = h.store.createAgent({ id: "dev-l", kind: "device-worker", name: "D", role: "leader", device_id: "mac1", worker_key: "codex", issueToken: false }).agent;
    const gc = h.grant(controller.id);
    const bad = [
      h.ctx("w1", gw),
      { ...h.ctx(controller.id, gc), actorKind: "controller", role: "controller" },
      h.ctx(dev.id, { id: "forged-grant", client_id: "forged" }),
      { actorKind: "anonymous", store: h.store, mcpEvents: h.mcpEvents },
    ];
    for (const c of bad) {
      for (const mounted of [true, false]) {
        const res = await h.sub({ ...c, mcpEvents: mounted ? h.mcpEvents : null }, ` ${LEADER} `);
        assert.ok(res.error, `${c.actorKind}/${c.role} mounted=${mounted} 必须报错`);
      }
      const list = await h.rpc(c, "events/list", {});
      assert.ok(!(list.result?.events || []).some((e) => e.name === LEADER));
    }
    assert.equal((await h.sub(h.ctxA, "Leader.Updates_Ready")).error.code, -32602);
    for (const args of [{ x: 1 }, [], "a"]) {
      const res = await h.rpc(h.ctxA, "events/subscribe", { name: LEADER, arguments: args, delivery: { mode: "webhook", url: URL_A, secret: whsec() } });
      assert.equal(res.error.code, -32602);
    }
    for (const ttlMs of [-1, 0, "abc", {}]) {
      assert.equal((await h.sub(h.ctxA, LEADER, URL_A, whsec(), { ttlMs })).error?.code, -32602, `ttlMs=${JSON.stringify(ttlMs)}`);
    }
    assert.equal(h.state.challenges.length, 0, "被拒请求不得发出 Challenge");
  } finally {
    h.close();
  }
});

test("隔离: 他人 / 他 Grant / worker 退订不影响 Leader A 订阅", async () => {
  const h = setup();
  try {
    h.agent("leader-b", "leader");
    assert.ok((await h.sub(h.ctxA)).result);
    for (const c of [h.ctx("leader-b", h.grant("leader-b")), h.ctx("leader-a", h.grant("leader-a")), h.ctx("w1", h.grant("w1"))]) {
      await h.rpc(c, "events/unsubscribe", { name: LEADER, delivery: { mode: "webhook", url: URL_A } });
    }
    h.finish("leader-a", "w1");
    await settle();
    assert.equal(h.state.deliveries.length, 1);
  } finally {
    h.close();
  }
});

test("角色竞态: Challenge 挂起期间 leader->worker->leader 往返必须作废订阅", async () => {
  const h = setup();
  try {
    let release;
    h.state.onChallenge = () => new Promise((r) => (release = r));
    const pending = h.sub(h.ctxA);
    await sleep(10);
    h.store.updateAgent("leader-a", { role: "worker" });
    h.store.updateAgent("leader-a", { role: "leader" });
    release();
    const res = await pending;
    assert.ok(res.error, JSON.stringify(res));
    h.finish("leader-a", "w1");
    await settle();
    assert.equal(h.state.deliveries.length, 0);
  } finally {
    h.close();
  }
});

test("角色竞态: 投递在途降级立即中止；绕过事件直改 DB 角色也在投递时拦截", async () => {
  const h = setup();
  try {
    assert.ok((await h.sub(h.ctxA)).result);
    let signal, release;
    h.state.onDelivery = (opts) => {
      signal = opts.signal;
      return new Promise((r) => (release = () => r({ status: 500, text: "" })));
    };
    h.finish("leader-a", "w1");
    await settle();
    h.store.updateAgent("leader-a", { role: "worker" });
    assert.equal(signal.aborted, true);
    release();
    await settle();
    assert.equal(h.state.deliveries.length, 1, "降级后不得重试");
    assert.equal(h.mcpEvents.getAgentEventsHealth("leader-a").active_count, 0);

    h.state.onDelivery = null;
    h.store.updateAgent("leader-a", { role: "leader" });
    assert.ok((await h.sub(h.ctx("leader-a", h.g), LEADER, URL_B)).result);
    await settle();
    h.state.deliveries.length = 0;
    h.store.db.prepare("UPDATE agents SET role = 'worker' WHERE id = 'leader-a'").run();
    h.finish("leader-a", "w1");
    await settle();
    assert.equal(h.state.deliveries.length, 0);
  } finally {
    h.close();
  }
});

test("脱敏视图: 非机主看不到 mcp_events_health", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    const list = formatAgentsPublicList(
      { store: h.store, broker: h.broker, mcpEvents: h.mcpEvents, configDir: null },
      { kind: "agent", id: "w1", role: "worker" }
    );
    assert.ok(list.length > 0);
    assert.ok(list.every((a) => !("mcp_events_health" in a)));
  } finally {
    h.close();
  }
});

// ---- 2. 水位、吞单与循环唤醒 ----

test("游标: 负数 / 非数字 / 超大 ack_seq 与 since_seq 不使水位越界且后续仍唤醒", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    for (const args of [{ ack_seq: -5 }, { ack_seq: 0.5 }, { since_seq: -1, advance: false }, { ack_seq: 1e15 }, { since_seq: 1e15 }]) {
      await h.check(h.ctxA, args);
      assert.ok(h.store.getWatermark("leader-a") <= h.store.currentSeq(), JSON.stringify(args));
      const before = h.state.deliveries.length;
      h.finish("leader-a", "w1");
      await settle();
      assert.equal(h.state.deliveries.length, before + 1, JSON.stringify(args));
    }
  } finally {
    h.close();
  }
});

test("水位防毒化: 超大 since_seq（默认 advance）返回 0 条且不把未读回执标记已读", async () => {
  const h = setup();
  try {
    h.finish("leader-a", "w1", "unread");
    const poisoned = await h.check(h.ctxA, { since_seq: 999999999 });
    assert.equal(poisoned.updates.length, 0);
    const after = await h.check(h.ctxA, {});
    assert.equal(after.updates.length, 1, `未读回执丢失，watermark=${after.watermark}`);
  } finally {
    h.close();
  }
});

test("分页续推: 超过 200 条分页截断后剩余更新继续触发后续门铃", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    for (let i = 0; i < 205; i += 1) h.finish("leader-a", "w1", `n${i}`);
    await sleep(100);
    const rang = h.state.deliveries.length;
    assert.ok(rang >= 1);
    const page = await h.check(h.ctxA, {});
    assert.equal(page.updates.length, 200);
    await sleep(100);
    assert.ok(h.state.deliveries.length > rang, `剩余 5 条未再敲门铃 (has_more=${page.has_more})`);
  } finally {
    h.close();
  }
});

test("水位: 分页截断后读过的部分不使剩余更新在续订时被判 already_seen", async () => {
  const h = setup();
  try {
    const secret = whsec();
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    for (let i = 0; i < 205; i += 1) h.finish("leader-a", "w1", `n${i}`);
    await sleep(100);
    await h.check(h.ctxA, { ack_seq: 0 });
    const before = h.state.deliveries.length;
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    await settle();
    assert.equal(h.state.deliveries.length, before + 1);
  } finally {
    h.close();
  }
});

test("context_id 不存在时不推进水位", async () => {
  const h = setup();
  try {
    h.finish("leader-a", "w1");
    const res = await h.check(h.ctxA, { context_id: "ctx_nope", ack_seq: h.store.currentSeq() });
    assert.equal(res.thread, null);
    assert.equal(h.store.getWatermark("leader-a"), 0);
  } finally {
    h.close();
  }
});

test("双 Grant: A 只读不影响 B；A 推进水位后 B 不空响", async () => {
  const h = setup();
  try {
    const ctxA2 = h.ctx("leader-a", h.grant("leader-a"));
    const s1 = (await h.sub(h.ctxA, LEADER, URL_A)).result.id;
    const s2 = (await h.sub(ctxA2, LEADER, URL_B)).result.id;
    h.finish("leader-a", "w1");
    await h.check(h.ctxA, { advance: false });
    await settle();
    const count = (id) => h.state.deliveries.filter((d) => d.headers["X-MCP-Subscription-Id"] === id).length;
    assert.equal(count(s1), 0, "A 已读不应再敲 A");
    assert.equal(count(s2), 1, "A 只读不得吞掉 B 的门铃");
    h.finish("leader-a", "w1");
    await h.check(h.ctxA, {});
    await settle();
    assert.equal(count(s1), 0);
    assert.equal(count(s2), 1, "水位已推进，B 不得空响");
  } finally {
    h.close();
  }
});

test("长轮询: wait_sec 唤醒分支消费后不再敲门铃", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    const waiting = h.check(h.ctxA, { wait_sec: 3 });
    await sleep(20);
    h.finish("leader-a", "w1");
    const res = await waiting;
    assert.equal(res.updates.length, 1);
    await settle();
    assert.equal(h.state.deliveries.length, 0);
  } finally {
    h.close();
  }
});

// ---- 3. 并发与单飞投递 ----

test("单飞: 在途期间新任务完成且同时消费 -> 不空响也不丢单", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    let release;
    h.state.onDelivery = (_o, n) =>
      n === 1 ? new Promise((r) => (release = () => r({ status: 200, text: "" }))) : { status: 200, text: "" };
    h.finish("leader-a", "w1");
    await settle();
    h.finish("leader-a", "w1");
    await h.check(h.ctxA, {});
    release();
    await settle();
    assert.equal(h.state.deliveries.length, 1, "已全部消费，不得补发空门铃");

    h.state.onDelivery = (_o, n) =>
      n === 2 ? new Promise((r) => (release = () => r({ status: 200, text: "" }))) : { status: 200, text: "" };
    h.finish("leader-a", "w1");
    await settle();
    await h.check(h.ctxA, {});
    h.finish("leader-a", "w1");
    release();
    await settle();
    assert.equal(h.state.deliveries.length, 3, "消费后到达的新单必须补发");
  } finally {
    h.close();
  }
});

test("退订重订: 旧在途投递迟到 500 不污染新实例、不重试", async () => {
  const h = setup();
  try {
    const secret = whsec();
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    let release;
    h.state.onDelivery = (_o, n) =>
      n === 1 ? new Promise((r) => (release = () => r({ status: 500, text: "" }))) : { status: 200, text: "" };
    h.finish("leader-a", "w1");
    await settle();
    await h.rpc(h.ctxA, "events/unsubscribe", { name: LEADER, delivery: { mode: "webhook", url: URL_A } });
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    await settle();
    release();
    await sleep(120);
    assert.equal(h.state.deliveries.length, 2);
    const ev = h.mcpEvents.getAgentEventsHealth("leader-a").by_event[LEADER];
    assert.equal(ev.last_delivery_status, "ok");
    assert.equal(ev.last_error, "");
  } finally {
    h.close();
  }
});

test("Challenge 缓存按事件订阅隔离", async () => {
  const h = setup();
  try {
    const secret = whsec();
    const a = (await h.sub(h.ctxA, INBOX, URL_A, secret)).result.id;
    const b = (await h.sub(h.ctxA, LEADER, URL_A, secret)).result.id;
    assert.deepEqual(h.state.challenges.map((c) => c.headers["X-MCP-Subscription-Id"]), [a, b]);
  } finally {
    h.close();
  }
});

test("410 硬停后兜底拉取不升 healthy；退避期间新单不重置重试预算", async () => {
  const h = setup({ retryDelaysMs: [60, 60] });
  try {
    await h.sub(h.ctxA);
    h.state.onDelivery = () => ({ status: 503, text: "" });
    h.finish("leader-a", "w1");
    await sleep(30);
    h.finish("leader-a", "w1");
    await sleep(250);
    assert.equal(h.state.deliveries.length, 3, "1 次 + 2 次重试");
    await h.check(h.ctxA, {});
    h.state.onDelivery = () => ({ status: 410, text: "" });
    h.finish("leader-a", "w1");
    await settle();
    await h.check(h.ctxA, {});
    assert.notEqual(h.mcpEvents.getAgentEventsHealth("leader-a").by_event[LEADER].status, "healthy");
  } finally {
    h.close();
  }
});

// ---- 4. 触发范围 ----

test("触发: 机主拒审 / 租约回收失败唤醒；finding 与 working 不唤醒", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    const t = h.dispatch("leader-a", "w1");
    const c = h.claim(t, "w1");
    h.taskService.reportActivity(t.id, { actorId: "w1", claimToken: c.claim_token, kind: "finding", text: "f" });
    await settle();
    assert.equal(h.state.deliveries.length, 0);
    h.taskService.requestAuth(t.id, { actorId: "w1", claimToken: c.claim_token, reason: "r" });
    await settle();
    await h.check(h.ctxA, {});
    h.taskService.decideApproval(t.id, { fromNode: "owner", decision: "deny" });
    await settle();
    assert.equal(h.state.deliveries.length, 2);
  } finally {
    h.close();
  }
});

for (const [label, trigger] of [
  ["续订", async (h, secret) => h.sub(h.ctxA, LEADER, URL_A, secret)],
  ["Hub 启动对账", async (h) => h.mcpEvents.reconcileOnStartup()],
  ["暂停后恢复", async (h) => {
    h.store.updateAgent("leader-a", { enabled: false });
    h.store.updateAgent("leader-a", { enabled: true });
  }],
]) {
  test(`自取消一致: Leader 自己 cancel 的任务在${label}时均不敲门铃`, async () => {
    const h = setup();
    try {
      const secret = whsec();
      await h.sub(h.ctxA, LEADER, URL_A, secret);
      const t = h.dispatch("leader-a", "w1");
      h.taskService.cancel(t.id, { fromNode: "leader-a" });
      await settle();
      assert.equal(h.state.deliveries.length, 0);
      await trigger(h, secret);
      await settle();
      assert.equal(h.state.deliveries.length, 0, "自取消不应触发门铃");
    } finally {
      h.close();
    }
  });
}

test("自派自完一致: 自派自完在续订时不敲 leader.updates_ready", async () => {
  const h = setup();
  try {
    const secret = whsec();
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    h.finish("leader-a", "leader-a");
    await settle();
    assert.equal(h.state.deliveries.length, 0);
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    await settle();
    assert.equal(h.state.deliveries.length, 0);
  } finally {
    h.close();
  }
});

// ---- 5. 健康度、零正文、UI ----

test("可达性: 仅订阅 leader.updates_ready 不可达", async () => {
  const h = setup();
  try {
    await h.sub(h.ctxA);
    assert.equal(h.mcpEvents.isAgentEventReachable("leader-a"), false);
    assert.equal(h.mcpEvents.getAgentEventsHealth("leader-a").reachable, false);
  } finally {
    h.close();
  }
});

for (const [label, online] of [
  ["离线待唤醒", false],
  ["刚轮询过(online)", true],
]) {
  test(`仅 Leader 门铃异常时接单可用性保持可立即开始: ${label}`, async () => {
    const h = setup();
    try {
      await h.sub(h.ctxA, INBOX, URL_A);
      await h.sub(h.ctxA, LEADER, URL_B);
      const view = () => ({
        ...h.store.getAgent("leader-a"),
        online,
        last_seen_at: Date.now() - (online ? 60_000 : 6 * 3600_000),
        reachable: true,
        mcp_events_health: h.mcpEvents.getAgentEventsHealth("leader-a"),
      });
      assert.equal(resolveAgentAvailability(view()).canStartNow, true, "前置条件");
      h.state.onDelivery = () => ({ status: 410, text: "" });
      for (let i = 0; i < 4; i += 1) {
        h.finish("leader-a", "w1");
        await settle();
      }
      const after = view();
      assert.equal(after.mcp_events_health.by_event[LEADER].status, "degraded");
      assert.equal(after.mcp_events_health.by_event[INBOX].status, "verified");
      assert.equal(after.mcp_events_health.reachable, true);
      const got = resolveAgentAvailability(after);
      assert.equal(got.canStartNow, true, `变成 ${got.label} / canStartNow=${got.canStartNow}`);
    } finally {
      h.close();
    }
  });
}

test("REST /updates: 机主与静态 Token 不做 Grant 归因；OAuth Bearer 只归因自身 Grant", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-leader-adv-"));
  const rt = await startHubRuntime({ configDir: dir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "owner_tok_adv" }, withDeviceDaemon: false });
  try {
    const get = async (url, token) => {
      const res = await fetch(`${rt.url}${url}`, { headers: { Authorization: `Bearer ${token}` } });
      return { status: res.status, body: await res.json() };
    };
    const created = await (await fetch(`${rt.url}/api/v1/agents`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok_adv", "Content-Type": "application/json" },
      body: JSON.stringify({ id: "leader-h", platform: "generic-http", name: "L", role: "leader" }),
    })).json();
    const client = rt.store.createOAuthClient({ clientName: "Dot", redirectUris: ["https://chatgpt.com/cb"] });
    const access = `ah_oa_${crypto.randomBytes(20).toString("base64url")}`;
    const grant = rt.store.createOAuthGrant({
      clientId: client.client_id, clientName: "Dot", actorId: "leader-h",
      accessTokenHash: hashToken(access), accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenHash: hashToken(crypto.randomBytes(20).toString("hex")), refreshTokenExpiresAt: Date.now() + 86400_000, now: Date.now(),
    });
    const calls = [];
    rt.mcpEvents.onLeaderUpdatesConsumed = (agentId, opts) => calls.push({ agentId, ...opts });
    const base = "/api/v1/agents/leader-h/updates";
    assert.equal((await get(`${base}?ack=0`, "owner_tok_adv")).status, 200);
    assert.equal((await get(`${base}?new=1`, created.token)).status, 200);
    const oa = await get(base, access);
    const expectGrants = oa.status === 200 ? ["", "", grant.id] : ["", ""];
    assert.deepEqual(calls.map((c) => c.grantId), expectGrants, `OAuth status=${oa.status}`);
    assert.equal((await get("/api/v1/agents/other/updates", created.token)).status, 403);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("零正文与探针脱敏: 请求体、请求头、日志均不含业务内容 / URL / 密钥", async () => {
  const h = setup({ probe: true });
  try {
    const secret = whsec();
    await h.sub(h.ctxA, LEADER, URL_A, secret);
    h.finish("leader-a", "w1", "TITLE_SECRET");
    await settle();
    const d = h.state.deliveries[0];
    assert.deepEqual(Object.keys(d.parsed).sort(), ["cursor", "data", "eventId", "name", "timestamp"]);
    assert.doesNotMatch(d.body + JSON.stringify(d.headers), /_SECRET|leader-a|w1\b|ctx_|task_/);
    const logs = h.state.logs.join("\n");
    assert.ok(logs.includes(LEADER));
    assert.ok(!logs.includes(secret) && !logs.includes("SECRET_PATH") && !logs.includes("_SECRET"));
  } finally {
    h.close();
  }
});

test("UI: events 名称被转义", () => {
  const html = renderMcpEventsStatusCard({
    kind: "cloud",
    mcp_events_health: { status: "healthy", events: ['"><img src=x onerror=alert(1)>'] },
  });
  assert.ok(!html.includes("<img"));
});
