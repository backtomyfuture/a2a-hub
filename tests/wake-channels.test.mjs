import assert from "node:assert/strict";
import { Readable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LongPollBroker } from "../src/core/broker.mjs";
import { CoordinatorService } from "../src/core/coordinator-service.mjs";
import { pollDeviceState } from "../src/core/device-sync.mjs";
import { buildDispatchWarnings, buildHubBrief } from "../src/core/hub-health.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import {
  WakeChannelScheduler,
  buildDoorbellMessage,
  normalizeWakeConfig,
  validateImessageTarget,
} from "../src/core/wake-channels.mjs";
import { DeviceDaemon, resolveImessageWakeEnabled, sendMacImessage } from "../src/client/device-daemon.mjs";
import { handleAgentRoutes } from "../src/server/routes/agents.mjs";
import { handleDeviceRoutes } from "../src/server/routes/devices.mjs";
import { handleTaskRoutes } from "../src/server/routes/tasks.mjs";
import { HubStore } from "../src/store/db.mjs";

function makeTempDir(prefix = "ah-wake-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockReq(method, urlPath, bodyObj = null) {
  const payload = bodyObj !== null ? JSON.stringify(bodyObj) : "";
  const req = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = { "content-type": "application/json" };
  return req;
}

function makeMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: "",
    writableEnded: false,
    destroyed: false,
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      this.headers = { ...this.headers, ...hdrs };
    },
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    end(chunk = "") {
      if (chunk) this.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      this.writableEnded = true;
    },
    json() {
      return this.body ? JSON.parse(this.body) : {};
    },
  };
  return res;
}

function createTestEnv({ postReceiptRecheckMs = 60, retryAfterMin = 5 } = {}) {
  const dir = makeTempDir();
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker();
  const taskService = new TaskService(store);
  const webhookCalls = [];
  const fakeWebhooks = {
    async sendToAgent(agentId, payload) {
      webhookCalls.push({ agentId, event: payload?.event, payload });
      return { ok: true, status: 200, latency_ms: 5 };
    },
    async testAgentWebhook(agentId) {
      webhookCalls.push({ agentId, event: "webhook.test" });
      return { ok: true, status: 200, latency_ms: 5 };
    },
  };
  const wakeChannels = new WakeChannelScheduler({
    store,
    broker,
    webhooks: fakeWebhooks,
    taskService,
    postReceiptRecheckMs,
    logger: { warn() {}, error() {}, log() {} },
  });
  taskService.setCoordinatorDeps({ broker, wakeChannels });
  store.setChangeHook((ev) => {
    broker.publish(ev);
    wakeChannels.handleEvent(ev);
  });

  store.upsertDevice({
    id: "mac-mini",
    name: "Jarod Mac mini",
    platform: "darwin",
    os_info: "Darwin 25.0 (arm64)",
    transport: "longpoll",
    issueToken: false,
  });
  store.touchDeviceSeen("mac-mini", Date.now(), 0);
  broker.setDeviceCapabilities("mac-mini", { imessage_wake_enabled: true });

  const { agent } = store.createAgent({
    id: "cloud-instinct",
    name: "Instinct",
    role: "worker",
    platform: "instinct",
    transport: "poll",
    poll_interval_min: 240,
    metadata: {
      wake: {
        enabled: true,
        type: "imessage",
        via: "device:mac-mini",
        target: "+8613800138000",
        retry_after_min: retryAfterMin,
      },
    },
  });

  const callRoute = async (handler, { method = "GET", pathname = "/", body = null, actor = { kind: "owner", id: "owner" } } = {}) => {
    const req = makeMockReq(method, pathname, body);
    const res = makeMockRes();
    const url = new URL(`http://127.0.0.1:8787${pathname}`);
    await handler({
      req,
      res,
      url,
      method,
      pathname: url.pathname,
      actor,
      store,
      taskService,
      broker,
      webhooks: fakeWebhooks,
      wakeChannels,
      configDir: dir,
      hubDeviceId: "",
      getHubUrl: () => "http://127.0.0.1:8787",
      formatAgentsPublicList: () => [],
      env: {},
    });
    return { status: res.statusCode, body: res.json() };
  };

  return {
    dir,
    store,
    broker,
    taskService,
    wakeChannels,
    webhookCalls,
    agent,
    callRoute,
    cleanup() {
      wakeChannels.stop();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("T1: 1 秒内连发 4 任务只响 1 次；未认领期间静默；poll 后重置并恢复触发", async () => {
  const ctx = createTestEnv();
  try {
    for (let i = 1; i <= 4; i += 1) {
      ctx.taskService.dispatchTasks({
        fromNode: "owner",
        to: ["cloud-instinct"],
        title: `任务 ${i}`,
        inputText: `机密正文内容 SECRET_${i}`,
      });
    }
    const wakes1 = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes1.length, 1, "连续 4 单应合并为 1 次唤醒");
    assert.equal(wakes1[0].channel, "imessage");
    assert.equal(wakes1[0].target, "+8613800138000");

    // 未认领期间继续派单仍被抑制
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "第 5 单",
      inputText: "不应该重复响铃",
    });
    const wakes2 = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes2.length, 0, "未 ack 冷却期内不应重复唤醒");

    // Agent 执行 poll 后清除未响应状态，再次派单应恢复触发
    ctx.store.touchAgentSeen("cloud-instinct", Date.now() + 50, 0);
    ctx.wakeChannels.onAgentSeen("cloud-instinct");
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "第 6 单",
      inputText: "poll 后应恢复唤醒",
    });
    const wakes3 = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes3.length, 1, "poll 清除冷却态后应恢复触发");
  } finally {
    ctx.cleanup();
  }
});

test("T2: working 租约抑制新唤醒；回执带 pending_inbox_count；回执后延迟复查（已认领取消 / 未认领补响 1 次）", async () => {
  const ctx = createTestEnv({ postReceiptRecheckMs: 50 });
  try {
    const d1 = ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "第一单",
      inputText: "执行中任务",
    });
    const t1 = d1.tasks[0];
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1);

    // 认领第一单进入 working 态
    ctx.store.touchAgentSeen("cloud-instinct", Date.now() + 10, 0);
    ctx.wakeChannels.onAgentSeen("cloud-instinct");
    const claimed1 = ctx.taskService.claimTaskById(t1.id, { claimant: "cloud-instinct", leaseSec: 300 });

    // 执行中又来第二单：因存在未过期 working 租约，不响铃
    const d2 = ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "第二单",
      inputText: "排队等待中",
    });
    const t2 = d2.tasks[0];
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 0, "working 期间不应打扰");

    // 通过 HTTP 路由提交回执 -> 验证返回 pending_inbox_count === 1 且触发延迟复查
    const receiptRes = await ctx.callRoute(handleTaskRoutes, {
      method: "POST",
      pathname: `/api/v1/tasks/${t1.id}/complete`,
      actor: { kind: "agent", id: "cloud-instinct", role: "worker" },
      body: { claim_token: claimed1.claim_token, summary: "第一单完成" },
    });
    assert.equal(receiptRes.status, 200);
    assert.equal(receiptRes.body.pending_inbox_count, 1, "回执必须返回剩余待办数 pending_inbox_count");
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 0, "刚提交回执尚未到复查延迟");

    await new Promise((r) => setTimeout(r, 90));
    const recheckWakes = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(recheckWakes.length, 1, "延迟复查发现收件箱仍有积压且未认领时应补响 1 次");

    // 第二轮验证：认领并在延迟期内主动认领下一单 -> 取消复查不再补响
    ctx.store.touchAgentSeen("cloud-instinct", Date.now() + 20, 0);
    ctx.wakeChannels.onAgentSeen("cloud-instinct");
    const claimed2 = ctx.taskService.claimTaskById(t2.id, { claimant: "cloud-instinct", leaseSec: 300 });
    const d3 = ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "第三单",
      inputText: "将被立刻认领",
    });
    const t3 = d3.tasks[0];
    ctx.taskService.complete(t2.id, {
      actorId: "cloud-instinct",
      claimToken: claimed2.claim_token,
      summary: "第二单完成",
    });
    // 在 50ms 复查窗口内立刻认领第三单
    ctx.wakeChannels.onAgentSeen("cloud-instinct");
    ctx.taskService.claimTaskById(t3.id, { claimant: "cloud-instinct", leaseSec: 300 });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 0, "延迟期内已认领应取消补响");
  } finally {
    ctx.cleanup();
  }
});

test("T3: 未响应超时重试上限 <= 1，超限后保持静默并标记黄灯", () => {
  const ctx = createTestEnv({ retryAfterMin: 5 });
  try {
    const baseNow = Date.now();
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "无人认领任务",
      inputText: "测试超时重试",
    });
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1);

    // 6 分钟后首次 tick -> 允许补响 1 次
    const t1 = baseNow + 6 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t1, 0);
    ctx.wakeChannels.tick(t1);
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1, "首次超时应重试 1 次");

    // 再过 10 分钟再次 tick -> 已达重试上限，不再补响且标记黄灯
    const t2 = t1 + 10 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t2, 0);
    ctx.wakeChannels.tick(t2);
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 0, "重试次数上限为 1，超限后必须静默");

    const health = ctx.wakeChannels.getAgentWakeHealth(ctx.store.getAgent("cloud-instinct"), t2);
    assert.equal(health.status, "degraded");
    assert.equal(health.unacked_retry_count, 1);

    const brief = buildHubBrief({
      store: ctx.store,
      broker: ctx.broker,
      wakeChannels: ctx.wakeChannels,
      now: t2,
    });
    assert.equal(brief.counts.wake_degraded, 1);
    assert.ok(brief.attention_items.some((it) => it.kind === "wake.degraded" && it.agent_id === "cloud-instinct"));
  } finally {
    ctx.cleanup();
  }
});

test("T4: 可达性与在线态解耦：长周期轮询但门铃健康时 reachable=true 且 last_seen_at 保持真实", () => {
  const ctx = createTestEnv();
  try {
    const now = Date.now();
    const tenHoursAgo = now - 10 * 3600_000;
    ctx.store.touchAgentSeen("cloud-instinct", tenHoursAgo, 0);
    const ag = ctx.store.getAgent("cloud-instinct");
    assert.equal(ag.last_seen_at, tenHoursAgo, "last_seen_at 必须如实记录");

    const devMap = new Map(ctx.store.listDevices().map((d) => [d.id, d]));
    assert.equal(ctx.broker.isAgentOnline(ag, devMap, now), false, "超出在线窗口应为 online=false");
    assert.equal(ctx.broker.isAgentReachable(ag, devMap, now, ctx.wakeChannels), true, "门铃健康应为 reachable=true");

    const coord = new CoordinatorService(ctx.store, ctx.taskService, {
      broker: ctx.broker,
      wakeChannels: ctx.wakeChannels,
    });
    const list = coord._listAvailableSubAgents({ coordinatorAgentId: "leader-1", now });
    const entry = list.find((x) => x.id === "cloud-instinct");
    assert.ok(entry);
    assert.equal(entry.online, false);
    assert.equal(entry.reachable, true);

    const warnings = buildDispatchWarnings({
      tasks: [{ to_agent_id: "cloud-instinct", input_text: "hello" }],
      store: ctx.store,
      broker: ctx.broker,
      wakeChannels: ctx.wakeChannels,
      now,
    });
    assert.equal(warnings.length, 0, "可达节点派单不应误报离线告警");
  } finally {
    ctx.cleanup();
  }
});

test("T5: 双向唤醒 Leader：子任务回执事件复用同一调度器与防打扰状态机唤醒 Leader", () => {
  const ctx = createTestEnv();
  try {
    ctx.store.createAgent({
      id: "cloud-leader",
      name: "Cloud Leader",
      role: "leader",
      platform: "instinct",
      transport: "poll",
      poll_interval_min: 240,
      metadata: {
        wake: {
          enabled: true,
          type: "imessage",
          via: "device:mac-mini",
          target: "leader@icloud.com",
        },
      },
    });
    ctx.store.createAgent({
      id: "local-worker",
      name: "Local Worker",
      role: "worker",
      platform: "generic",
      transport: "poll",
    });

    const d1 = ctx.taskService.dispatchTasks({
      fromNode: "cloud-leader",
      to: ["local-worker"],
      title: "子任务 1",
      inputText: "执行分析 1",
    });
    const d2 = ctx.taskService.dispatchTasks({
      fromNode: "cloud-leader",
      to: ["local-worker"],
      title: "子任务 2",
      inputText: "执行分析 2",
    });
    const c1 = ctx.taskService.claimTaskById(d1.tasks[0].id, { claimant: "local-worker" });
    const c2 = ctx.taskService.claimTaskById(d2.tasks[0].id, { claimant: "local-worker" });

    // 连续两条子任务回执应合并为 1 次 Leader 唤醒
    ctx.taskService.complete(d1.tasks[0].id, {
      actorId: "local-worker",
      claimToken: c1.claim_token,
      summary: "子任务 1 秘密结论 TOP_SECRET_RESULT",
    });
    ctx.taskService.complete(d2.tasks[0].id, {
      actorId: "local-worker",
      claimToken: c2.claim_token,
      summary: "子任务 2 完成",
    });

    const wakes = ctx.broker.consumeDeviceWakes("mac-mini").filter((w) => w.agent_id === "cloud-leader");
    assert.equal(wakes.length, 1, "连续子任务回执应防打扰合并为 1 次 Leader 唤醒");
    assert.equal(wakes[0].target, "leader@icloud.com");
    assert.ok(wakes[0].message.includes("[A2A-WAKE]"));
    assert.ok(!wakes[0].message.includes("TOP_SECRET_RESULT"), "唤醒消息不得泄露回执正文");
  } finally {
    ctx.cleanup();
  }
});

test("T6: 安全边界 I1/I4/I5（无正文泄露、恶意 target 拦截、非机主 register 剥离 wake、飞书白名单）", async () => {
  const ctx = createTestEnv();
  try {
    // 1. I1: buildDoorbellMessage 绝不含敏感任务正文
    const msg = buildDoorbellMessage({ taskId: "tsk_1234567890", isLeaderUpdate: false });
    assert.ok(msg.startsWith("[A2A-WAKE]"));
    assert.ok(msg.length <= 200);

    // 2. I4: 恶意注入 target 在 Hub 校验与 DeviceDaemon 双重拒绝
    const badTargets = [
      '"+86138" && rm -rf /',
      "a@b.com\ntell application \"Terminal\"",
      "user@icloud.com;id",
      "$(whoami)",
    ];
    for (const bad of badTargets) {
      assert.equal(validateImessageTarget(bad).ok, false, `Hub 应拒绝恶意 target: ${bad}`);
      let execCalled = false;
      const sendRes = await sendMacImessage({
        target: bad,
        message: "[A2A-WAKE] test",
        platform: "darwin",
        execFileFn: () => {
          execCalled = true;
        },
      });
      assert.equal(sendRes.ok, false);
      assert.equal(sendRes.error_code, "invalid_target");
      assert.equal(execCalled, false, "非法 target 绝不能触发 osascript");
    }

    // 3. I5: 飞书未登记 target 被拒绝，已登记 target 放行
    const feishuReject = normalizeWakeConfig(
      { enabled: true, type: "feishu", target: "oc_stranger_999" },
      { allowedFeishuTargets: new Set(["oc_owner_123"]) }
    );
    assert.equal(feishuReject.ok, false);
    assert.equal(feishuReject.code, "wake_target_not_whitelisted");

    const feishuAllow = normalizeWakeConfig(
      { enabled: true, type: "feishu", target: "oc_owner_123" },
      { allowedFeishuTargets: new Set(["oc_owner_123"]) }
    );
    assert.equal(feishuAllow.ok, true);

    // 4. I4: 非机主通过 POST /api/v1/agents/register 尝试注入/篡改 metadata.wake 必须被静默剥离
    const createRes = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents",
      body: { id: "sec-agent", name: "Sec Agent", platform: "generic-http" },
    });
    assert.equal(createRes.status, 201);

    const regRes = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents/register",
      actor: { kind: "agent", id: "sec-agent", role: "worker" },
      body: {
        summary: "updated by agent",
        metadata: {
          wake: {
            enabled: true,
            type: "imessage",
            via: "device:mac-mini",
            target: "+8613800138000",
          },
          custom_note: "safe",
        },
      },
    });
    assert.equal(regRes.status, 200);
    const agAfter = ctx.store.getAgent("sec-agent");
    assert.equal(agAfter.metadata?.wake, undefined, "非机主 register 绝不能写入 metadata.wake");
    assert.equal(agAfter.metadata?.custom_note, "safe");
  } finally {
    ctx.cleanup();
  }
});

test("T7: 故障隔离（设备离线 / macOS 拒权不阻塞派单）与手动 wake-test 绕过冷却与 working 抑制", async () => {
  const ctx = createTestEnv();
  try {
    ctx.store.upsertDevice({
      id: "mac-offline",
      name: "Mac Offline",
      platform: "darwin",
      transport: "longpoll",
      issueToken: false,
    });
    // 设备未上线（离线）状态下派单 -> 绝不阻塞派单，且标记黄灯
    const createRes = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents",
      body: {
        id: "wake-worker",
        name: "Wake Worker",
        platform: "instinct",
        poll_interval_min: 240,
        wake: {
          enabled: true,
          type: "imessage",
          via: "device:mac-offline",
          target: "+8613800138000",
        },
      },
    });
    assert.equal(createRes.status, 201);

    const dispRes = await ctx.callRoute(handleTaskRoutes, {
      method: "POST",
      pathname: "/api/v1/tasks",
      body: {
        to: ["wake-worker"],
        title: "离线设备下的任务",
        input_text: "必须正常入队",
      },
    });
    assert.equal(dispRes.status, 201, "设备离线绝不能阻塞派单");
    const taskId = dispRes.body.tasks[0].id;
    assert.equal(ctx.wakeChannels.getAgentWakeHealth(ctx.store.getAgent("wake-worker")).status, "degraded");

    // 模拟 DeviceDaemon 收到唤醒并遭遇 macOS Automation -1743 拒权
    const permRes = await sendMacImessage({
      target: "+8613800138000",
      message: "[A2A-WAKE] test",
      platform: "darwin",
      execFileFn: (_bin, _args, _opts, cb) => {
        cb(new Error("execution error: Not authorized to send Apple events to Messages. (-1743)"), "", "(-1743)");
      },
    });
    assert.equal(permRes.ok, false);
    assert.equal(permRes.error_code, "macos_permission_denied");

    // 上线设备并模拟正在执行 working 任务 + 处于冷却态
    ctx.store.touchDeviceSeen("mac-offline", Date.now(), 0);
    ctx.broker.setDeviceCapabilities("mac-offline", { imessage_wake_enabled: true });
    ctx.taskService.claimTaskById(taskId, { claimant: "wake-worker", leaseSec: 300 });

    // 手动 wake-test 必须绕过 working 抑制并通过设备长轮询 + /wake-results 闭环返回成功
    const testPromise = ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents/wake-worker/wake-test",
      body: {},
    });

    const pollRes = await pollDeviceState({
      store: ctx.store,
      broker: ctx.broker,
      deviceId: "mac-offline",
      timeout: 3,
      mode: "control_only",
    });
    assert.equal(pollRes.status, "ok");
    assert.equal(pollRes.payload.pending_wakes?.length, 1, "手动 wake-test 必须绕过 working 抑制下发唤醒");

    const wakeItem = pollRes.payload.pending_wakes[0];
    const ackRes = await ctx.callRoute(handleDeviceRoutes, {
      method: "POST",
      pathname: "/api/v1/devices/mac-offline/wake-results",
      actor: { kind: "device", id: "mac-offline" },
      body: {
        wake_id: wakeItem.wake_id,
        agent_id: wakeItem.agent_id,
        ok: true,
      },
    });
    assert.equal(ackRes.status, 200);

    const testHttpRes = await testPromise;
    assert.equal(testHttpRes.status, 200);
    assert.equal(testHttpRes.body.ok, true);
    assert.equal(testHttpRes.body.result.channel, "imessage");

    // 验证 DeviceDaemon 默认关闭 AH_IMESSAGE_WAKE，显式开启才执行
    assert.equal(resolveImessageWakeEnabled({}, false), false);
    assert.equal(resolveImessageWakeEnabled({ AH_IMESSAGE_WAKE: "1" }, false), true);
    const reported = [];
    const daemon = new DeviceDaemon({
      configDir: ctx.dir,
      deviceId: "mac-offline",
      hubUrl: "http://127.0.0.1:8787",
      platform: "darwin",
      imessageWakeEnabled: false,
      client: {
        async reportWakeResult(_id, res) {
          reported.push(res);
        },
      },
      logger: { warn() {}, error() {}, log() {} },
    });
    await daemon._handlePendingWakes([wakeItem]);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].ok, false);
    assert.equal(reported[0].error_code, "disabled");
  } finally {
    ctx.cleanup();
  }
});

test("T8: 零回归兼容（存量 webhook_url 无需 metadata.wake 照常触发）、零外部依赖与零新 SQLite 表", async () => {
  // 1. 零外部 npm 依赖检查
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies || {}, {}, "package.json dependencies 必须保持为空");

  // 2. 存量 webhook_url（无 metadata.wake）兼容触发 + 零新增表
  const ctx = createTestEnv();
  try {
    const tables = ctx.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    assert.ok(!tables.some((t) => /wake|doorbell/i.test(t)), "严禁新增 wake/doorbell SQLite 表");

    ctx.store.createAgent({
      id: "legacy-wh",
      name: "Legacy Webhook",
      role: "worker",
      platform: "generic-http",
      transport: "webhook",
      webhook_url: "https://example.com/hook",
    });
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["legacy-wh"],
      title: "存量 webhook 任务",
      inputText: "hello",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(ctx.webhookCalls.length, 1, "存量 webhook_url 应无缝兼容触发");
    assert.equal(ctx.webhookCalls[0].agentId, "legacy-wh");
  } finally {
    ctx.cleanup();
  }
});
