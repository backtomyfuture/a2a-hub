// Issue #75 托管出站开关（allowOutbound）全链路硬阻断、严格公网 HTTPS 回归与共享 Quota FileStore.close 释放测试。
// 全部使用合成发送器与模拟 DNS，零真实外网请求、零真实凭据。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { sendStrictPublicHttpsRequest } from "../src/core/safe-https.mjs";
import { HUB_SCHEDULE_OWNER, ScheduleService } from "../src/core/schedules.mjs";
import { WebhookDispatcher, signWebhookPayload } from "../src/core/webhooks.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { McpEventService } from "../src/core/mcp-events.mjs";
import { MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY } from "../src/core/mcp/events.mjs";
import { HubStore } from "../src/store/db.mjs";
import { HostedStorageQuotaCoordinator } from "../src/store/hosted-quota.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";

const PUBLIC_IP = "140.82.114.6";
const VALID_WHSEC = `whsec_${crypto.randomBytes(32).toString("base64")}`;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const cleanupStacks = new WeakMap();
function defer(t, fn) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      const errors = [];
      for (const task of stack.reverse()) {
        try {
          await task();
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length) throw new AggregateError(errors, "清理失败");
    });
  }
  stack.push(fn);
}

function makeHostedPolicy({ allowOutbound = undefined, outbound = undefined, quota = undefined } = {}) {
  return {
    ...(allowOutbound !== undefined ? { allowOutbound } : {}),
    ...(outbound !== undefined ? { outbound } : {}),
    ...(quota !== undefined ? { quota } : {}),
    async resolveOwner() {
      return { id: "owner", kind: "owner", authenticated: true, viaCookie: true, csrfToken: "csrf_test" };
    },
    async beginLogin(_req, res) {
      res.writeHead(302, { Location: "https://cloud.example.test/login" });
      res.end();
    },
    async logout(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
    },
  };
}

function createOAuthAgentWithGrant(store, { id, role = "worker", webhookUrl = "", webhookSecret = "" }) {
  store.createAgent({
    id,
    kind: "cloud",
    name: id,
    role,
    platform: "generic",
    transport: webhookUrl ? "webhook" : "mcp",
    ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
    ...(webhookSecret ? { webhook_secret: webhookSecret } : {}),
  });
  const now = Date.now();
  const client = store.createOAuthClient({
    client_id: `cli_${id}_${crypto.randomBytes(4).toString("hex")}`,
    client_name: `Client ${id}`,
    redirect_uris: ["https://client.example.test/cb"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const grantId = `gr_${id}_${crypto.randomBytes(6).toString("hex")}`;
  store.createOAuthGrant({
    id: grantId,
    clientId: client.client_id,
    clientName: client.client_name,
    actorKind: "agent",
    actorId: id,
    scope: "mcp",
    accessTokenHash: crypto.createHash("sha256").update(`at_${grantId}`).digest("hex"),
    refreshTokenHash: crypto.createHash("sha256").update(`rt_${grantId}`).digest("hex"),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenExpiresAt: now + 7 * 24 * 3600_000,
  });
  const agent = store.getAgent(id);
  const mcpCtx = {
    actorKind: "agent",
    agentId: id,
    role,
    agent,
    rawActor: {
      kind: "agent",
      id,
      oauthGrantId: grantId,
      oauthClientId: client.client_id,
    },
  };
  return { agent, grantId, clientId: client.client_id, mcpCtx };
}

test("allowOutbound=false: 通知/Webhook/MCP Events 两事件挑战与投递/定时 HTTP 检查全部硬阻断，零 DNS/网络/桩调用且无假成功", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-out-off-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) 先以 allowOutbound=true 预置两条持久化 MCP Events 订阅（inbox.task_ready & leader.updates_ready）与一条定时 HTTP 检查
  let seedRequestCalls = 0;
  const seedRt = await startHubRuntime({
    configDir: dir,
    hosted: true,
    publicUrl: "https://tenant.hub.test",
    env: {},
    hostedPolicy: makeHostedPolicy({
      allowOutbound: true,
      outbound: {
        lookupFn: async () => [{ address: PUBLIC_IP, family: 4 }],
        requestFn: async (opts) => {
          seedRequestCalls += 1;
          const parsed = JSON.parse(opts.body || "{}");
          return {
            status: 200,
            text: JSON.stringify(parsed.type === "verification" ? { challenge: parsed.challenge } : { ok: true }),
            headers: {},
          };
        },
      },
    }),
    withDeviceDaemon: false,
  });
  defer(t, () => seedRt.stop());

  const worker = createOAuthAgentWithGrant(seedRt.store, {
    id: "worker-a",
    role: "worker",
    webhookUrl: "https://hook.example.com/worker",
    webhookSecret: "wh_secret_123",
  });
  const leader = createOAuthAgentWithGrant(seedRt.store, {
    id: "leader-a",
    role: "leader",
    webhookUrl: "https://hook.example.com/leader",
    webhookSecret: "wh_secret_456",
  });

  const subInboxSeed = await seedRt.mcpEvents.subscribe(
    {
      id: "seed-1",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/inbox", secret: VALID_WHSEC },
      },
    },
    worker.mcpCtx
  );
  assert.ok(subInboxSeed.result?.id, "预置 inbox.task_ready 订阅应成功");

  const subLeaderSeed = await seedRt.mcpEvents.subscribe(
    {
      id: "seed-2",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/leader", secret: VALID_WHSEC },
      },
    },
    leader.mcpCtx
  );
  assert.ok(subLeaderSeed.result?.id, "预置 leader.updates_ready 订阅应成功");
  assert.equal(seedRequestCalls, 2);

  // 写入一条待认领任务（用于测试重启 reconcileOnStartup）和一条 leader 终态更新
  const dispatched = seedRt.taskService.dispatchTasks({
    fromNode: leader.agent.id,
    to: [worker.agent.id],
    title: "Pending task",
    inputText: "do work",
  });
  const leaderDoneTask = seedRt.taskService.dispatchTasks({
    fromNode: leader.agent.id,
    to: [worker.agent.id],
    title: "Done task",
    inputText: "finish work",
  }).tasks[0];
  const claimed = seedRt.taskService.claimTaskById(leaderDoneTask.id, { claimant: worker.agent.id, leaseSec: 60 });
  seedRt.taskService.complete(leaderDoneTask.id, {
    actorId: worker.agent.id,
    claimToken: claimed.claim_token,
    summary: "done",
    text: "ok",
  });
  assert.ok(dispatched.tasks[0].id);

  // 创建一条带 HTTP 前置检查的定时任务
  const baseNow = Date.parse("2026-06-01T00:00:00.000Z");
  seedRt.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "check-job",
    {
      driver: "hub",
      name: "HTTP 检查",
      cron_expr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      task_template: {
        check: {
          type: "http",
          url: "https://api.example.com/feed.json",
          pick: "$.items",
          dedup_key: "$.id",
          inject_fields: ["title"],
        },
        steps: [{ name: "整理", agents: [worker.agent.id], instruction: "整理变更" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseNow }
  );

  await seedRt.stop();

  // 2) 以 allowOutbound=false（同时故意传入 outbound 桩）重开同一租户目录，验证启动对账与所有出站路径零触发
  let spyCalls = 0;
  let dnsCalls = 0;
  const spySender = async () => {
    spyCalls += 1;
    return { status: 200, text: '{"ok":true}', headers: {} };
  };
  const spyFetch = async () => {
    spyCalls += 1;
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };
  const spyLookup = async () => {
    dnsCalls += 1;
    return [{ address: PUBLIC_IP, family: 4 }];
  };

  const rt = await startHubRuntime({
    configDir: dir,
    hosted: true,
    publicUrl: "https://tenant.hub.test",
    env: {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/k1",
      AH_BARK_URL: "https://api.day.app/barkkey123",
      AH_TELEGRAM_BOT_TOKEN: "123456:fakeTokenForTest",
      AH_TELEGRAM_CHAT_ID: "999",
      AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook",
    },
    hostedPolicy: makeHostedPolicy({
      allowOutbound: false,
      outbound: {
        fetchFn: spyFetch,
        httpSender: spySender,
        requestFn: spySender,
        lookupFn: spyLookup,
      },
    }),
    withDeviceDaemon: false,
  });
  defer(t, () => rt.stop());

  // 即使被内存桩直接覆盖内部 _httpSender / fetchFn / lookupFn，仍必须硬阻断（复现验收记录中的问题）
  rt.notifier._httpSender = spySender;
  rt.notifier.fetchFn = spyFetch;
  rt.notifier._lookupFn = spyLookup;
  rt.notifier.setChannelEnabled("webhook", true);
  rt.notifier.setChannelEnabled("feishu", true);

  rt.webhooks._httpSender = spySender;
  rt.webhooks.fetchFn = spyFetch;
  rt.webhooks._lookupFn = spyLookup;
  rt.webhooks.setEnabled(true);

  rt.mcpEvents._httpSender = spySender;
  rt.mcpEvents._lookupFn = spyLookup;
  rt.mcpEvents._requestFn = spySender;

  rt.schedules._httpSender = spySender;
  rt.schedules.fetchFn = spyFetch;
  rt.schedules.lookupFn = spyLookup;

  // 2a) 通知器：配置渠道与无配置渠道都必须明确阻断且无假成功
  const alertRes = await rt.notifier.sendAlert({ title: "t", body: "b" });
  assert.equal(alertRes.ok, false);
  assert.equal(alertRes.disabled, true);
  assert.equal(alertRes.code, "hosted_outbound_disabled");
  assert.equal(alertRes.sent, 0);
  assert.equal(alertRes.total, 4);
  assert.ok(alertRes.channels.every((c) => c.ok === false && c.disabled === true && c.code === "hosted_outbound_disabled" && c.attempts === 0));

  const postDirect = await rt.notifier._postJson("https://notify.example.com/hook", { x: 1 }, { channel: "webhook" });
  assert.equal(postDirect.ok, false);
  assert.equal(postDirect.code, "hosted_outbound_disabled");
  assert.equal(postDirect.attempts, 0);

  // 空配置也不得返回假成功 ok: true
  const emptyNotifier = new ExternalNotifier({}, { hosted: true, outboundEnabled: false, httpSender: spySender });
  const emptyRes = await emptyNotifier.sendAlert({ title: "empty", body: "none" });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, "hosted_outbound_disabled");
  assert.equal(emptyRes.sent, 0);

  // 直接触发 handleEvent 也不得出站
  rt.notifier.handleEvent({ type: "task.failed", taskId: "t_x", agentId: "worker-a", error: "boom", seq: 99 });

  // 2b) WebhookDispatcher：sendToAgent / testAgentWebhook / _sendStrictHosted / handleEvent 全阻断
  assert.equal(rt.webhooks.isEnabled(), false);
  const whSend = await rt.webhooks.sendToAgent(worker.agent.id, { event: "task.submitted" });
  assert.equal(whSend.ok, false);
  assert.equal(whSend.disabled, true);
  assert.equal(whSend.code, "hosted_outbound_disabled");
  assert.equal(whSend.attempts, 0);

  const whTest = await rt.webhooks.testAgentWebhook(worker.agent.id);
  assert.equal(whTest.ok, false);
  assert.equal(whTest.disabled, true);
  assert.equal(whTest.code, "hosted_outbound_disabled");

  const whStrict = await rt.webhooks._sendStrictHosted("https://hook.example.com/worker", {}, "{}", Date.now());
  assert.equal(whStrict.ok, false);
  assert.equal(whStrict.code, "hosted_outbound_disabled");

  rt.webhooks.handleEvent({
    type: "task.created",
    state: "submitted",
    taskId: "t_wh",
    agentId: worker.agent.id,
    seq: 100,
  });

  // 2c) MCP Events 两事件（inbox.task_ready & leader.updates_ready）的挑战与投递全部阻断
  assert.equal(rt.mcpEvents.isAgentEventReachable(worker.agent.id), false);
  assert.equal(rt.mcpEvents._coalesceTimers.size, 0, "启动对账不得在出站关闭时调度合并计时器");
  assert.equal(rt.mcpEvents._retryTimers.size, 0);
  assert.equal(rt.mcpEvents._recheckTimers.size, 0);

  const subInboxBlocked = await rt.mcpEvents.subscribe(
    {
      id: "sub-in-off",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/new-inbox", secret: VALID_WHSEC },
      },
    },
    worker.mcpCtx
  );
  assert.equal(subInboxBlocked.result, undefined);
  assert.equal(subInboxBlocked.error?.code, -32015);
  assert.equal(subInboxBlocked.error?.data?.reason, "hosted_outbound_disabled");

  const subLeaderBlocked = await rt.mcpEvents.subscribe(
    {
      id: "sub-ld-off",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/new-leader", secret: VALID_WHSEC },
      },
    },
    leader.mcpCtx
  );
  assert.equal(subLeaderBlocked.result, undefined);
  assert.equal(subLeaderBlocked.error?.code, -32015);
  assert.equal(subLeaderBlocked.error?.data?.reason, "hosted_outbound_disabled");

  // 直接调用挑战与投递（包含两个已持久化订阅）均不得出站
  const directChallenge = await rt.mcpEvents._performChallengeVerification({
    subId: subInboxSeed.result.id,
    eventName: MCP_EVENT_INBOX_TASK_READY,
    url: "https://cb.example.com/inbox",
    secretBytes: Buffer.alloc(32, 1),
    grantId: worker.grantId,
    actorId: worker.agent.id,
    secretRaw: VALID_WHSEC,
  });
  assert.equal(directChallenge.ok, false);
  assert.equal(directChallenge.reason, "hosted_outbound_disabled");

  const deliverInbox = await rt.mcpEvents._deliverForSubscription(subInboxSeed.result.id);
  assert.equal(deliverInbox.ok, false);
  assert.equal(deliverInbox.disabled, true);
  assert.equal(deliverInbox.reason, "hosted_outbound_disabled");

  const deliverLeader = await rt.mcpEvents._deliverForSubscription(subLeaderSeed.result.id);
  assert.equal(deliverLeader.ok, false);
  assert.equal(deliverLeader.disabled, true);
  assert.equal(deliverLeader.reason, "hosted_outbound_disabled");

  // 2d) 定时 HTTP 检查：triggerHubScheduleAsync 与 tickAsync 均硬阻断且无假成功
  await assert.rejects(
    () =>
      rt.schedules.triggerHubScheduleAsync("check-job", {
        actor: { kind: "owner", id: "owner", authenticated: true },
        fetchFn: spyFetch,
        lookupFn: spyLookup,
        requestFn: spySender,
        httpSender: spySender,
      }),
    (err) => err?.statusCode === 403 && err?.code === "hosted_outbound_disabled"
  );

  const dueNow = Date.parse("2026-06-01T01:00:00.000Z");
  const tickRes = await rt.schedules.tickAsync(dueNow, {
    fetchFn: spyFetch,
    lookupFn: spyLookup,
    requestFn: spySender,
    httpSender: spySender,
  });
  assert.equal(tickRes.dispatched.length, 0);
  assert.equal(tickRes.noop.length, 0, "关闭出站时不得记为 noop 假成功");
  assert.equal(tickRes.failed.length, 1);
  assert.equal(tickRes.failed[0].code, "hosted_outbound_disabled");
  const schRow = rt.store.getSchedule(HUB_SCHEDULE_OWNER, "check-job");
  assert.equal(schRow.last_outcome, "failed");

  // 2e) 默认省略 allowOutbound 时等价于 allowOutbound=false，不得放行任何出站
  const dirDefault = makeTempDir("ah-hosted-out-default-");
  defer(t, () => fs.rmSync(dirDefault, { recursive: true, force: true }));
  const rtDefault = await startHubRuntime({
    configDir: dirDefault,
    hosted: true,
    publicUrl: "https://default-off.hub.test",
    env: { AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook" },
    hostedPolicy: makeHostedPolicy({
      outbound: { httpSender: spySender, requestFn: spySender, lookupFn: spyLookup, fetchFn: spyFetch },
    }),
    withDeviceDaemon: false,
  });
  defer(t, () => rtDefault.stop());
  rtDefault.notifier._httpSender = spySender;
  const defAlert = await rtDefault.notifier.sendAlert({ title: "default", body: "off" });
  assert.equal(defAlert.ok, false);
  assert.equal(defAlert.code, "hosted_outbound_disabled");

  // 2f) safe-https 底层兜底：outboundEnabled=false 立即拦截，零 DNS、零请求
  await assert.rejects(
    () =>
      sendStrictPublicHttpsRequest({
        url: "https://api.example.com/hook",
        hosted: true,
        outboundEnabled: false,
        lookupFn: spyLookup,
        requestFn: spySender,
      }),
    (err) => err?.statusCode === 403 && err?.code === "hosted_outbound_disabled"
  );

  // 稍微等待微任务/短周期确认没有任何延迟定时器发起调用
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spyCalls, 0, "allowOutbound=false 全链路不得触发任何网络或内存发送桩");
  assert.equal(dnsCalls, 0, "allowOutbound=false 全链路不得触发任何 DNS 解析");
});

test("allowOutbound=true: 通知/Webhook/MCP Events 两事件/定时 HTTP 检查走严格公网 HTTPS 内核（正例 + 反例）", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-out-on-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));

  const dnsQueries = [];
  const requests = [];
  let rogueFetchCalls = 0;

  const mockLookup = async (host) => {
    dnsQueries.push(host);
    if (host === "mixed.example.com") {
      return [
        { address: PUBLIC_IP, family: 4 },
        { address: "10.0.0.8", family: 4 },
      ];
    }
    if (host === "fakeip.example.com") {
      return [{ address: "198.18.0.42", family: 4 }];
    }
    return [{ address: PUBLIC_IP, family: 4 }];
  };

  const mockRequest = async (opts) => {
    requests.push({
      host: opts.host,
      port: opts.port,
      address: opts.address,
      method: opts.method,
      url: opts.url,
      headers: opts.headers,
      body: opts.body,
    });
    if (opts.host === "redir.example.com") {
      return { status: 302, text: "", headers: { location: "https://127.0.0.1/secret" } };
    }
    if (opts.host === "huge.example.com") {
      return { status: 200, text: "x".repeat(70 * 1024), headers: {} };
    }
    if (opts.host === "open.feishu.cn") {
      return { status: 200, text: JSON.stringify({ code: 0, msg: "ok" }), headers: {} };
    }
    if (opts.host === "api.day.app") {
      return { status: 200, text: JSON.stringify({ code: 200, message: "success" }), headers: {} };
    }
    if (opts.host === "api.telegram.org") {
      return { status: 200, text: JSON.stringify({ ok: true }), headers: {} };
    }
    if (opts.host === "cb.example.com") {
      const parsed = JSON.parse(opts.body || "{}");
      if (parsed.type === "verification") {
        return { status: 200, text: JSON.stringify({ challenge: parsed.challenge }), headers: {} };
      }
      return { status: 200, text: '{"ok":true}', headers: {} };
    }
    if (opts.host === "feed.example.com") {
      return {
        status: 200,
        text: JSON.stringify({ items: [{ id: "item-1", title: "New Issue 1" }] }),
        headers: { "content-type": "application/json" },
      };
    }
    return { status: 200, text: '{"ok":true}', headers: {} };
  };

  const rt = await startHubRuntime({
    configDir: dir,
    hosted: true,
    publicUrl: "https://tenant-on.hub.test",
    env: {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/k1",
      AH_BARK_URL: "https://api.day.app/barkkey_on",
      AH_TELEGRAM_BOT_TOKEN: "123456:fakeTokenOn",
      AH_TELEGRAM_CHAT_ID: "999",
      AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook",
      // 托管模式必须忽略任何代理或 fake-IP 环境变量放宽
      HTTPS_PROXY: "http://127.0.0.1:7890",
      AH_HTTP_CHECK_ALLOW_FAKE_IP: "1",
      AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY: "1",
    },
    hostedPolicy: makeHostedPolicy({
      allowOutbound: true,
      outbound: {
        lookupFn: mockLookup,
        requestFn: mockRequest,
        fetchFn: async () => {
          rogueFetchCalls += 1;
          return { ok: true, status: 200, text: async () => "{}" };
        },
        retryDelaysMs: [5],
      },
    }),
    withDeviceDaemon: false,
  });
  defer(t, () => rt.stop());

  // 1) Notifier 正例（四渠道走严格公网 HTTPS 443，不回退 fetchFn）
  const notifyOk = await rt.notifier.sendAlert({ title: "Alert", body: "Hello" });
  assert.equal(notifyOk.ok, true);
  assert.equal(notifyOk.sent, 4);
  assert.equal(rogueFetchCalls, 0);
  assert.ok(requests.slice(-4).every((r) => r.address === PUBLIC_IP && r.port === 443));

  // Notifier 反例：混合 DNS / 302 重定向
  const badCountBefore = requests.length;
  rt.notifier.updateEnv({
    AH_FEISHU_WEBHOOK: "",
    AH_BARK_URL: "",
    AH_TELEGRAM_BOT_TOKEN: "",
    AH_NOTIFY_WEBHOOK: "https://mixed.example.com/hook",
  });
  const notifyMixed = await rt.notifier.sendAlert({ title: "Bad", body: "Mixed" });
  assert.equal(notifyMixed.ok, false);
  assert.equal(notifyMixed.channels[0].code, "ssrf_blocked");
  assert.equal(requests.length, badCountBefore, "混合 DNS 拦截不得发起连接");

  rt.notifier.updateEnv({ AH_NOTIFY_WEBHOOK: "https://redir.example.com/hook" });
  const notifyRedir = await rt.notifier.sendAlert({ title: "Redir", body: "302" });
  assert.equal(notifyRedir.ok, false);
  assert.equal(notifyRedir.channels[0].code, "redirect_blocked");

  // 2) Webhook 正反例
  const worker = createOAuthAgentWithGrant(rt.store, {
    id: "wh-worker",
    role: "worker",
    webhookUrl: "https://hook.example.com/w",
    webhookSecret: "wh_sec_on",
  });
  const leader = createOAuthAgentWithGrant(rt.store, {
    id: "wh-leader",
    role: "leader",
    webhookUrl: "https://fakeip.example.com/l",
    webhookSecret: "wh_sec_fake",
  });

  const whOk = await rt.webhooks.testAgentWebhook(worker.agent.id);
  assert.equal(whOk.ok, true);
  const lastWh = requests[requests.length - 1];
  assert.equal(lastWh.address, PUBLIC_IP);
  assert.equal(lastWh.headers["X-A2A-Signature"], signWebhookPayload("wh_sec_on", lastWh.body));

  const reqBeforeFake = requests.length;
  const whFake = await rt.webhooks.testAgentWebhook(leader.agent.id);
  assert.equal(whFake.ok, false);
  assert.equal(whFake.code, "ssrf_fake_ip_blocked");
  assert.equal(requests.length, reqBeforeFake, "fake-IP 拦截不得触发实际发送");

  // 3) MCP Events 两事件（inbox.task_ready & leader.updates_ready）正反例
  // 反例：非 443 / 混合 DNS / fake-IP / 302 挑战全部拦截
  const mcpPortDeny = await rt.mcpEvents.subscribe(
    {
      id: "m-port",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com:8443/in", secret: VALID_WHSEC },
      },
    },
    worker.mcpCtx
  );
  assert.equal(mcpPortDeny.error?.data?.reason, "ssrf_blocked");

  const reqBeforeMcpMixed = requests.length;
  const mcpMixedDeny = await rt.mcpEvents.subscribe(
    {
      id: "m-mixed",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        delivery: { mode: "webhook", url: "https://mixed.example.com/ld", secret: VALID_WHSEC },
      },
    },
    leader.mcpCtx
  );
  assert.equal(mcpMixedDeny.error?.data?.reason, "ssrf_blocked");
  assert.equal(requests.length, reqBeforeMcpMixed);

  const mcpFakeDeny = await rt.mcpEvents.subscribe(
    {
      id: "m-fake",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://fakeip.example.com/in", secret: VALID_WHSEC },
      },
    },
    worker.mcpCtx
  );
  assert.equal(mcpFakeDeny.error?.data?.reason, "ssrf_fake_ip_blocked");

  const mcpRedirDeny = await rt.mcpEvents.subscribe(
    {
      id: "m-redir",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        delivery: { mode: "webhook", url: "https://redir.example.com/ld", secret: VALID_WHSEC },
      },
    },
    leader.mcpCtx
  );
  assert.equal(mcpRedirDeny.error?.data?.reason, "redirect_blocked");

  // 正例：两事件挑战成功 + 各自实际投递成功（零正文载荷 + 绑定公网 IP）
  const subInOk = await rt.mcpEvents.subscribe(
    {
      id: "m-in-ok",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/inbox", secret: VALID_WHSEC },
      },
    },
    worker.mcpCtx
  );
  assert.ok(subInOk.result?.id);

  const subLdOk = await rt.mcpEvents.subscribe(
    {
      id: "m-ld-ok",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        delivery: { mode: "webhook", url: "https://cb.example.com/leader", secret: VALID_WHSEC },
      },
    },
    leader.mcpCtx
  );
  assert.ok(subLdOk.result?.id);

  const tPending = rt.taskService.dispatchTasks({
    fromNode: leader.agent.id,
    to: [worker.agent.id],
    title: "Inbox task",
    inputText: "work",
  }).tasks[0];
  const delInRes = await rt.mcpEvents._deliverForSubscription(subInOk.result.id);
  assert.equal(delInRes.ok, true);
  assert.equal(requests[requests.length - 1].address, PUBLIC_IP);
  assert.equal(JSON.parse(requests[requests.length - 1].body).name, MCP_EVENT_INBOX_TASK_READY);

  const tClaim = rt.taskService.claimTaskById(tPending.id, { claimant: worker.agent.id, leaseSec: 60 });
  rt.taskService.complete(tPending.id, {
    actorId: worker.agent.id,
    claimToken: tClaim.claim_token,
    summary: "done",
    text: "ok",
  });
  const delLdRes = await rt.mcpEvents._deliverForSubscription(subLdOk.result.id);
  assert.equal(delLdRes.ok, true);
  assert.equal(requests[requests.length - 1].address, PUBLIC_IP);
  assert.equal(JSON.parse(requests[requests.length - 1].body).name, MCP_EVENT_LEADER_UPDATES_READY);

  // 4) Schedules HTTP 检查：正例（单次 DNS + 严格 443 + 建单）与反例（:8443 / 混合 DNS / fake-IP / 302 / 超大响应体）
  const baseNow = Date.parse("2026-06-01T00:00:00.000Z");
  // 保存阶段即拦截非 443 托管定时检查
  assert.throws(
    () =>
      rt.schedules.upsertForAgent(
        HUB_SCHEDULE_OWNER,
        "bad-port-sch",
        {
          driver: "hub",
          name: "Bad Port",
          cron_expr: "0 * * * *",
          timezone: "UTC",
          enabled: true,
          task_template: {
            check: { type: "http", url: "https://feed.example.com:8443/feed.json", pick: "$.items" },
            steps: [{ name: "s1", agents: [worker.agent.id], instruction: "do" }],
          },
        },
        { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseNow }
      ),
    (err) => err?.code === "ssrf_blocked"
  );

  // 直接写库模拟存量非 443 记录，验证运行期同样零 DNS 拦截
  rt.store.upsertSchedule({
    id: "legacy-port-sch",
    agent_id: HUB_SCHEDULE_OWNER,
    driver: "hub",
    name: "Legacy Port",
    cron_expr: "0 * * * *",
    timezone: "UTC",
    enabled: true,
    next_run_at: baseNow,
    task_template: {
      check: { type: "http", url: "https://legacy-port.example.com:8443/feed.json", pick: "$.items" },
      steps: [{ name: "s1", agents: [worker.agent.id], instruction: "do" }],
    },
    now: baseNow,
  });
  const dnsBeforeLegacy = dnsQueries.length;
  const reqBeforeLegacy = requests.length;
  await assert.rejects(
    () =>
      rt.schedules.triggerHubScheduleAsync("legacy-port-sch", {
        actor: { kind: "owner", id: "owner", authenticated: true },
      }),
    (err) => err?.code === "http_check_failed" && /非常规端口/.test(err.message)
  );
  assert.equal(dnsQueries.length, dnsBeforeLegacy, "非 443 静态拦截不得触发 DNS");
  assert.equal(requests.length, reqBeforeLegacy, "非 443 静态拦截不得发起网络请求");

  // 混合 DNS / fake-IP / 302 / 超限响应体反例
  for (const [id, host, pattern] of [
    ["mixed-sch", "mixed.example.com", /非公网地址/],
    ["fakeip-sch", "fakeip.example.com", /198\.18|非公网/],
    ["redir-sch", "redir.example.com", /重定向/],
    ["huge-sch", "huge.example.com", /超过上限/],
  ]) {
    rt.schedules.upsertForAgent(
      HUB_SCHEDULE_OWNER,
      id,
      {
        driver: "hub",
        name: id,
        cron_expr: "0 * * * *",
        timezone: "UTC",
        enabled: true,
        task_template: {
          check: { type: "http", url: `https://${host}/feed.json`, pick: "$.items" },
          steps: [{ name: "s1", agents: [worker.agent.id], instruction: "do" }],
        },
      },
      { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseNow }
    );
    await assert.rejects(
      () =>
        rt.schedules.triggerHubScheduleAsync(id, {
          actor: { kind: "owner", id: "owner", authenticated: true },
        }),
      (err) => err?.code === "http_check_failed" && pattern.test(err.message),
      `托管定时 HTTP 检查应拦截 ${host}`
    );
  }

  // 正例：合法公网 HTTPS 443 仅触发 1 次 DNS 并绑定公网 IP，成功建单
  rt.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "good-feed-sch",
    {
      driver: "hub",
      name: "Good Feed",
      cron_expr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      task_template: {
        check: {
          type: "http",
          url: "https://feed.example.com/feed.json",
          pick: "$.items",
          dedup_key: "$.id",
          inject_fields: ["title"],
        },
        steps: [{ name: "s1", agents: [worker.agent.id], instruction: "处理变更" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseNow }
  );
  const dnsBeforeGood = dnsQueries.filter((h) => h === "feed.example.com").length;
  const trigGood = await rt.schedules.triggerHubScheduleAsync("good-feed-sch", {
    actor: { kind: "owner", id: "owner", authenticated: true },
    now: baseNow + 1000,
  });
  assert.equal(trigGood.tasks.length, 1);
  assert.equal(dnsQueries.filter((h) => h === "feed.example.com").length, dnsBeforeGood + 1, "单次定时检查仅应触发 1 次 DNS");
  assert.equal(requests[requests.length - 1].host, "feed.example.com");
  assert.equal(requests[requests.length - 1].address, PUBLIC_IP);
  assert.equal(requests[requests.length - 1].port, 443);

  // tickAsync 巡检路径（允许出站）：合法公网 HTTPS 命中建单（新 item-2），混合 DNS 拦截记录 failed
  const tickNow = Date.parse("2026-06-01T02:00:00.000Z");
  rt.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "tick-good-sch",
    {
      driver: "hub",
      name: "Tick Good",
      cron_expr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      task_template: {
        check: { type: "http", url: "https://feed.example.com/feed.json", pick: "$.items", dedup_key: "$.id" },
        steps: [{ name: "s1", agents: [worker.agent.id], instruction: "tick ok" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseNow }
  );
  const tickResOn = await rt.schedules.tickAsync(tickNow);
  assert.ok(tickResOn.dispatched.some((d) => d.id === "tick-good-sch"), "allowOutbound=true 时 tickAsync 合法检查应成功建单");
  assert.ok(tickResOn.failed.some((f) => f.id === "mixed-sch"), "allowOutbound=true 时 tickAsync 混合 DNS 应失败拦截");
  assert.equal(rogueFetchCalls, 0, "托管模式全链路绝不回退 fetchFn");
});

test("自托管运行时无 Webhook 时不解析公网地址或写入投递去重", async (t) => {
  const dir = makeTempDir("ah-self-no-wh-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_self_no_wh", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });
  defer(t, () => rt.stop());
  rt.store.createAgent({ id: "no-wh", name: "No Webhook", role: "worker", transport: "poll" });
  let urlLookups = 0;
  rt.webhooks._hubBaseUrl = () => { urlLookups += 1; return "http://localhost"; };
  rt.webhooks.handleEvent({ type: "task.created", state: "submitted", taskId: "test-task", agentId: "no-wh", seq: 1 });
  rt.webhooks.handleEvent({ type: "workflow.completed", runId: "test-run", fromNode: "no-wh", seq: 2 });
  assert.equal(urlLookups, 0);
  assert.equal(rt.webhooks._dedupe.size, 0);
});

test("保留自托管契约: 非托管模式沿用 fetchFn / 本地 http / 非 443 / loopback 兼容", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-self-hosted-contract-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new HubStore(path.join(dir, "hub.db"));
  defer(t, () => store.close());

  store.createAgent({
    id: "local-wh",
    name: "Local WH",
    role: "worker",
    transport: "webhook",
    webhook_url: "http://127.0.0.1:9999/hook",
  });

  // 1) 自托管 WebhookDispatcher 允许 http://127.0.0.1 + fetchFn
  let whCalls = 0;
  const wh = new WebhookDispatcher(store, {
    fetchFn: async () => {
      whCalls += 1;
      return { ok: true, status: 200 };
    },
  });
  const whRes = await wh.testAgentWebhook("local-wh");
  assert.equal(whRes.ok, true);
  assert.equal(whCalls, 1);

  // 2) 自托管 ExternalNotifier 走 fetchFn
  let nCalls = 0;
  const notifier = new ExternalNotifier(
    { AH_NOTIFY_WEBHOOK: "http://127.0.0.1:9999/notify" },
    {
      fetchFn: async () => {
        nCalls += 1;
        return { ok: true, status: 200, text: async () => "{}" };
      },
    }
  );
  const nRes = await notifier.sendAlert({ title: "self", body: "ok" });
  assert.equal(nRes.ok, true);
  assert.equal(nCalls, 1);

  // 3) 自托管 ScheduleService 允许非 443 HTTPS + fetchFn
  const taskService = new TaskService(store);
  const workflowService = new WorkflowService(store, taskService);
  let schFetchCalls = 0;
  const schedules = new ScheduleService(store, taskService, {
    workflowService,
    fetchFn: async () => {
      schFetchCalls += 1;
      return {
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ items: [{ id: "1", title: "Self" }] }),
      };
    },
    lookupFn: async () => [{ address: PUBLIC_IP, family: 4 }],
  });
  schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "self-check",
    {
      driver: "hub",
      name: "Self Check",
      cron_expr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      task_template: {
        check: { type: "http", url: "https://self.example.com:8443/feed.json", pick: "$.items", dedup_key: "$.id" },
        steps: [{ name: "s1", agents: ["local-wh"], instruction: "go" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true } }
  );
  const trig = await schedules.triggerHubScheduleAsync("self-check", {
    actor: { kind: "owner", id: "owner", authenticated: true },
  });
  assert.equal(trig.tasks.length, 1);
  assert.equal(schFetchCalls, 1);

  // 4) 自托管 McpEventService 保留 allowLoopback 与自定义 httpSender
  const agentInfo = createOAuthAgentWithGrant(store, { id: "self-mcp", role: "worker" });
  let mcpCalls = 0;
  const mcpEvents = new McpEventService({
    store,
    serverSecret: "self-secret-0123456789abcdef0123456789",
    hubUrlResolver: () => "https://self.hub.test",
    allowLoopback: true,
    httpSender: async (opts) => {
      mcpCalls += 1;
      const parsed = JSON.parse(opts.body);
      return { status: 200, text: JSON.stringify({ challenge: parsed.challenge }), headers: {} };
    },
  });
  defer(t, () => mcpEvents.stop());
  const subSelf = await mcpEvents.subscribe(
    {
      id: "self-sub",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        delivery: { mode: "webhook", url: "https://127.0.0.1:8443/cb", secret: VALID_WHSEC },
      },
    },
    agentInfo.mcpCtx
  );
  assert.ok(subSelf.result?.id);
  assert.equal(mcpCalls, 1);
});

test("共享 quota 的 FileStore.close 在部分启动失败、正常 stop 与异常 stop 均释放租户注册", { timeout: 30_000 }, async (t) => {
  const coordinator = new HostedStorageQuotaCoordinator({
    maxSiteBytes: 1024 * 1024,
    diskFreeBytesFn: () => 20 * 1024 * 1024 * 1024,
  });

  // 1) 部分启动失败：new FileStore 完成租户注册后，在后续出站配置读取阶段抛错 -> 必须逆序调用 fileStore.close() 释放
  const dirFail = makeTempDir("ah-hosted-partial-fail-");
  defer(t, () => fs.rmSync(dirFail, { recursive: true, force: true }));
  const poisonOutbound = {};
  Object.defineProperty(poisonOutbound, "limiter", {
    enumerable: true,
    get() {
      throw new Error("simulated_partial_startup_failure");
    },
  });

  await assert.rejects(
    () =>
      startHubRuntime({
        configDir: dirFail,
        hosted: true,
        publicUrl: "https://partial.hub.test",
        env: {},
        hostedPolicy: makeHostedPolicy({
          allowOutbound: true,
          outbound: poisonOutbound,
          quota: { coordinator, tenantId: "tenant_partial_fail" },
        }),
        withDeviceDaemon: false,
      }),
    /simulated_partial_startup_failure/
  );
  assert.equal(coordinator._tenants.has("tenant_partial_fail"), false, "部分启动失败必须调用 fileStore.close() 从共享配额注销");

  // 2) 正常启动 -> 写入文件 -> stop() 正常释放
  const dirOk = makeTempDir("ah-hosted-stop-ok-");
  defer(t, () => fs.rmSync(dirOk, { recursive: true, force: true }));
  const rtOk = await startHubRuntime({
    configDir: dirOk,
    hosted: true,
    publicUrl: "https://stop-ok.hub.test",
    env: {},
    hostedPolicy: makeHostedPolicy({
      allowOutbound: false,
      quota: { coordinator, tenantId: "tenant_stop_ok" },
    }),
    withDeviceDaemon: false,
  });
  assert.equal(coordinator._tenants.has("tenant_stop_ok"), true);
  rtOk.fileStore.put({ buffer: Buffer.alloc(256, 1), name: "a.bin" });
  assert.equal(coordinator.getStatus("tenant_stop_ok").tenant.usedBytes, 256);
  await rtOk.stop();
  assert.equal(coordinator._tenants.has("tenant_stop_ok"), false, "正常 stop() 必须注销共享配额租户");

  // 3) 即使 stop() 中间某个清理步骤抛错，仍必须执行 fileStore.close() 并释放共享配额
  const dirErrStop = makeTempDir("ah-hosted-stop-err-");
  defer(t, () => fs.rmSync(dirErrStop, { recursive: true, force: true }));
  const rtErrStop = await startHubRuntime({
    configDir: dirErrStop,
    hosted: true,
    publicUrl: "https://stop-err.hub.test",
    env: {},
    hostedPolicy: makeHostedPolicy({
      allowOutbound: false,
      quota: { coordinator, tenantId: "tenant_stop_err" },
    }),
    withDeviceDaemon: false,
  });
  assert.equal(coordinator._tenants.has("tenant_stop_err"), true);
  rtErrStop.oauthService.clearTransientState = () => {
    throw new Error("simulated_stop_step_error");
  };
  await assert.rejects(() => rtErrStop.stop(), /simulated_stop_step_error/);
  assert.equal(coordinator._tenants.has("tenant_stop_err"), false, "stop() 前置清理抛错时仍必须释放共享配额");
});
