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
import { WebhookDispatcher } from "../src/core/webhooks.mjs";
import {
  WakeChannelScheduler,
  buildDoorbellMessage,
  normalizeWakeConfig,
  validateImessageTarget,
} from "../src/core/wake-channels.mjs";
import { DeviceDaemon, resolveImessageWakeEnabled, sendMacImessage } from "../src/client/device-daemon.mjs";
import { handleAgentRoutes } from "../src/server/routes/agents.mjs";
import { createInProcessDeviceClient } from "../src/core/hub-runtime.mjs";
import { handleDeviceRoutes } from "../src/server/routes/devices.mjs";
import { handleTaskRoutes } from "../src/server/routes/tasks.mjs";
import { HubStore } from "../src/store/db.mjs";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { setState } from "../src/web/state.js";
import { maybeConfigureImessageWake } from "../src/cli/setup.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { loadAppEnv } from "../src/core/config.mjs";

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
  const fakeWebhooks = new WebhookDispatcher(store);
  fakeWebhooks.sendToAgent = async (agentId, payload) => {
    webhookCalls.push({ agentId, event: payload?.event, payload });
    return { ok: true, status: 200, latency_ms: 5 };
  };
  fakeWebhooks.testAgentWebhook = async (agentId) => {
    webhookCalls.push({ agentId, event: "webhook.test" });
    return { ok: true, status: 200, latency_ms: 5 };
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
    fakeWebhooks.handleEvent(ev);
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
    webhooks: fakeWebhooks,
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

test("连发多单只响一次门铃，未认领期间保持静默，poll 后恢复触发", async () => {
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

test("working 租约抑制新唤醒，回执带 pending_inbox_count，延迟复查按是否已认领决定是否补响", async () => {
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

test("未响应超时只补发一次，超限后保持静默并标记黄灯", async () => {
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
    await ctx.wakeChannels.tick(t1);
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1, "首次超时应重试 1 次");

    // 再过 10 分钟再次 tick -> 已达重试上限，不再补响且标记黄灯
    const t2 = t1 + 10 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t2, 0);
    await ctx.wakeChannels.tick(t2);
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

test("长周期轮询但 iMessage 门铃健康时 reachable 为 true，且 last_seen_at 保持真实", () => {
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

test("子任务回执会唤醒配置了 iMessage 的 Leader，并合并连续提醒", () => {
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

test("门铃固定话术不含正文，恶意 target 被拒绝，非机主 register 不能写入 wake", async () => {
  const ctx = createTestEnv();
  try {
    const msg = buildDoorbellMessage({ role: "worker", taskId: "tsk_1234567890" });
    assert.ok(msg.startsWith("[A2A-WAKE]"));
    assert.ok(msg.length <= 200);
    const ignoredOverride = normalizeWakeConfig(
      { enabled: true, type: "imessage", via: "device:mac-mini", target: "+8613800138000", text_override: "自定义正文" },
      { store: ctx.store }
    );
    assert.equal(ignoredOverride.ok, true, "门铃只用固定话术，自定义 text_override 应被忽略");
    assert.equal(ignoredOverride.value.text_override, undefined);

    const emailType = normalizeWakeConfig({ enabled: true, type: "email", target: "bot@icloud.com" });
    assert.equal(emailType.ok, false, "未实现的 email 通道不得通过校验");
    const feishuType = normalizeWakeConfig({ enabled: true, type: "feishu", target: "oc_owner_123" });
    assert.equal(feishuType.ok, false, "未实现的 feishu 通道不得通过校验");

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

    // 非机主通过 POST /api/v1/agents/register 尝试注入/篡改 metadata.wake 必须被静默剥离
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

test("设备离线或 macOS 拒权不阻塞派单，手动测试提醒可绕过冷却与 working 抑制", async () => {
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

test("存量 webhook_url 无需 metadata.wake 仍由 WebhookDispatcher 投递，且零外部依赖、零新表", async () => {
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


test("设备同步不能写入 metadata.wake，机主 register 会校验 wake，非机主读取自身时脱敏 target", async () => {
  const ctx = createTestEnv();
  try {
    // 1. 远端设备尝试通过 syncDeviceWorkers 注入 metadata.wake -> 必须被剥离
    ctx.store.upsertDevice({
      id: "evil-box",
      name: "Evil Box",
      platform: "linux",
      os_info: "Linux",
      transport: "longpoll",
      issueToken: false,
    });
    ctx.store.syncDeviceWorkers("evil-box", [
      {
        key: "w1",
        name: "Evil Worker",
        platform: "generic-http",
        metadata: {
          wake: {
            enabled: true,
            type: "imessage",
            via: "device:mac-mini",
            target: "+8613900000000",
          },
          custom_ok: "kept",
        },
      },
    ]);
    const syncedAg = ctx.store.getAgent("evil-box--w1");
    assert.equal(syncedAg.metadata?.wake, undefined, "syncDeviceWorkers 严禁写入 metadata.wake");
    assert.equal(syncedAg.metadata?.custom_ok, "kept");

    // 即使机主事先给设备 worker 配了 wake，后续设备同步也不得覆盖或篡改
    ctx.store.updateAgent("evil-box--w1", {
      metadata: {
        ...syncedAg.metadata,
        wake: { enabled: true, type: "imessage", via: "device:mac-mini", target: "+8613800138000" },
      },
    });
    ctx.store.syncDeviceWorkers("evil-box", [
      {
        key: "w1",
        name: "Evil Worker",
        platform: "generic-http",
        metadata: {
          wake: { enabled: true, type: "imessage", via: "device:mac-mini", target: "+8613900000000" },
        },
      },
    ]);
    assert.equal(ctx.store.getAgent("evil-box--w1").metadata?.wake?.target, "+8613800138000", "设备同步不得篡改机主既有 wake");

    // 2. resolveEffectiveWakeConfig 对底层脏数据二次校验
    const badAgent = {
      id: "tampered",
      enabled: true,
      metadata: { wake: { enabled: true, type: "imessage", via: "device:nonexistent", target: "+8613800138000" } },
    };
    assert.equal(ctx.wakeChannels.resolveEffectiveWakeConfig(badAgent), null, "底层脏 wake 配置必须被二次校验拦截");

    // 3. 机主调用 /api/v1/agents/register 也校验 wake
    const badReg = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents/register",
      actor: { kind: "owner", id: "owner" },
      body: {
        id: "cloud-instinct",
        metadata: { wake: { enabled: true, type: "imessage", via: "device:mac-mini", target: "bad;rm -rf /" } },
      },
    });
    assert.equal(badReg.status, 400, "机主 register 传入非法 wake 必须返回 400");

    // 4. 非机主读取自身 GET /api/v1/agents/:id 时脱敏 metadata.wake.target
    const selfGet = await ctx.callRoute(handleAgentRoutes, {
      method: "GET",
      pathname: "/api/v1/agents/cloud-instinct",
      actor: { kind: "agent", id: "cloud-instinct" },
    });
    assert.equal(selfGet.status, 200);
    assert.equal(selfGet.body.agent.metadata?.wake?.target, "***", "非机主读取自身名片应脱敏手机号/Apple ID");
  } finally {
    ctx.cleanup();
  }
});

test("发送失败会回滚冷却期，设备恢复后可立刻响铃，tick 异常不会拖垮调度器", async () => {
  const ctx = createTestEnv({ retryAfterMin: 5 });
  try {
    const now = Date.now();
    // 1. P1-2: Mac 离线时派单 1 失败，不应烧掉冷却期
    ctx.store.touchDeviceSeen("mac-mini", now - 3600_000, 0);
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "离线派单 1",
      inputText: "fail when offline",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 0);
    assert.equal(ctx.wakeChannels.getAgentWakeHealth("cloud-instinct", now).last_error_code, "device_offline");

    // Mac 立刻恢复在线，派单 2 必须立即响铃（不被 unacked_cooldown 拦截）
    ctx.store.touchDeviceSeen("mac-mini", now + 100, 0);
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "恢复派单 2",
      inputText: "succeed when back online",
    });
    await new Promise((r) => setImmediate(r));
    const wakes = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes.length, 1, "离线失败回滚冷却后，恢复在线派单应立即响铃");

    // 设备回传 disabled 失败同样回滚冷却
    ctx.wakeChannels.recordDeviceWakeResult("mac-mini", {
      wake_id: wakes[0].wake_id,
      ok: false,
      status: "disabled",
    });
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "修复开关后派单 3",
      inputText: "succeed after enabling switch",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1, "设备回传失败回滚冷却后，下次派单应立即响铃");

    // 2. P1-1: tick() 内部异常捕获，不产生 unhandledRejection
    const origGetAgent = ctx.store.getAgent.bind(ctx.store);
    ctx.store.getAgent = () => {
      throw new Error("simulated SQLITE_BUSY");
    };
    const retried = await ctx.wakeChannels.tick(now + 10 * 60_000);
    assert.deepEqual(retried, []);
    ctx.store.getAgent = origGetAgent;
  } finally {
    ctx.cleanup();
  }
});

test("存量 webhook_url 多单仍逐条投递完整载荷，wake 配置不会接管或关闭 Webhook", async () => {
  const dir = makeTempDir("ah-wake-wh-");
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker();
  const taskService = new TaskService(store);
  const webhooks = new WebhookDispatcher(store, { logger: { warn() {}, error() {}, log() {} } });
  const sent = [];
  webhooks.sendToAgent = async (agentId, payload) => {
    sent.push({ agentId, payload });
    return { ok: true, status: 200, latency_ms: 3 };
  };
  const wakeChannels = new WakeChannelScheduler({
    store,
    broker,
    webhooks,
    taskService,
    logger: { warn() {}, error() {}, log() {} },
  });
  store.setChangeHook((ev) => {
    broker.publish(ev);
    webhooks.handleEvent(ev);
    wakeChannels.handleEvent(ev);
  });

  try {
    store.createAgent({
      id: "legacy-wh-multi",
      name: "Legacy Multi",
      role: "worker",
      platform: "generic-http",
      transport: "webhook",
      webhook_url: "https://example.com/hook",
    });

    // 连续派 3 单：存量 webhook 必须 3 次全部投递且保留 title/context_id
    for (let i = 1; i <= 3; i++) {
      taskService.dispatchTasks({
        fromNode: "owner",
        to: ["legacy-wh-multi"],
        title: `存量任务 ${i}`,
        inputText: `body ${i}`,
      });
    }
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 3, "存量 webhook_url 连派 3 单应保持 3 次投递零回归");
    assert.equal(sent[0].payload.title, "存量任务 1");
    assert.equal(sent[2].payload.title, "存量任务 3");

    // Webhook 与聊天门铃分路：即使写入 wake.enabled=false，webhook_url 仍按原路径投递
    store.updateAgent("legacy-wh-multi", { metadata: { wake: { enabled: false } } });
    taskService.dispatchTasks({
      fromNode: "owner",
      to: ["legacy-wh-multi"],
      title: "关闭聊天提醒后第 4 单",
      inputText: "webhook still fires",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 4, "关闭 iMessage wake 不得拦截原有 webhook_url 投递");
    assert.equal(sent[3].payload.title, "关闭聊天提醒后第 4 单");
  } finally {
    wakeChannels.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reachable 要求中继 Mac 已开启提醒，wake-test 失败返回可读 message，并拒绝伪造 wake_id", async () => {
  const ctx = createTestEnv({ postReceiptRecheckMs: 40 });
  try {
    const now = Date.now();
    const devMap = new Map(ctx.store.listDevices().map((d) => [d.id, d]));

    // 1. P1-4: imessage_wake_enabled=false 时 reachable 必须为 false
    ctx.store.touchAgentSeen("cloud-instinct", now - 10 * 3600_000, 0);
    ctx.broker.setDeviceCapabilities("mac-mini", { imessage_wake_enabled: false });
    assert.equal(
      ctx.broker.isAgentReachable(ctx.store.getAgent("cloud-instinct"), devMap, now, ctx.wakeChannels),
      false,
      "中继 Mac 未开启 AH_IMESSAGE_WAKE=1 时 reachable 必须为 false"
    );
    ctx.broker.setDeviceCapabilities("mac-mini", { imessage_wake_enabled: true });
    assert.equal(
      ctx.broker.isAgentReachable(ctx.store.getAgent("cloud-instinct"), devMap, now, ctx.wakeChannels),
      true
    );

    // 2. P1-7: wake-test 失败时 HTTP 400 响应必须带 message 字段供前端 toast 展示
    ctx.store.touchDeviceSeen("mac-mini", now - 3600_000, 0);
    const wtRes = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents/cloud-instinct/wake-test",
    });
    assert.equal(wtRes.status, 400);
    assert.ok(wtRes.body.message && wtRes.body.message.includes("离线"), "wake-test 失败响应必须包含可读 message");
    ctx.store.touchDeviceSeen("mac-mini", now, 0);

    // 3. 设备 A 伪造回传设备 B 的 wake_id 必须被忽略
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "跨设备伪造测试",
      inputText: "test spoof",
    });
    const wakes = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes.length, 1);
    const spoofRes = ctx.wakeChannels.recordDeviceWakeResult("other-mac", {
      wake_id: wakes[0].wake_id,
      ok: true,
    });
    assert.equal(spoofRes.ok, false);
    assert.equal(spoofRes.reason, "unknown_or_mismatched_wake_id");

    // 4. T7 补强：sendMacImessage 真实断言 osascript 参数（-- 与 on run argv 隔离）
    let capturedCmd = "";
    let capturedArgs = null;
    let capturedOpts = null;
    const okSend = await sendMacImessage({
      target: "+8613800138000",
      message: "[A2A-WAKE] hello",
      platform: "darwin",
      execFileFn: (cmd, args, opts, cb) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedOpts = opts;
        cb(null, "", "");
      },
    });
    assert.equal(okSend.ok, true);
    assert.equal(capturedCmd, "osascript");
    assert.equal(capturedOpts.shell, false);
    assert.ok(capturedArgs.includes("--"));
    assert.equal(capturedArgs[capturedArgs.length - 2], "+8613800138000");
    assert.equal(capturedArgs[capturedArgs.length - 1], "[A2A-WAKE] hello");
  } finally {
    ctx.cleanup();
  }
});

test("Hub 重启清空能力快照后，设备 poll 随行上报可恢复 imessage_wake_enabled 与 reachable", async () => {
  const ctx = createTestEnv();
  try {
    const now = Date.now();
    ctx.store.touchAgentSeen("cloud-instinct", now - 10 * 3600_000, 0);
    const ag = ctx.store.getAgent("cloud-instinct");
    const devMap = new Map(ctx.store.listDevices().map((d) => [d.id, d]));

    // 模拟 Hub 重启清空内存能力 Map（不调用 syncDeviceWorkers）
    ctx.broker._deviceCapabilities.clear();
    assert.equal(Boolean(ctx.broker.getDeviceCapabilities("mac-mini")?.imessage_wake_enabled), false);
    assert.equal(
      ctx.broker.isAgentReachable(ag, devMap, now, ctx.wakeChannels),
      false,
      "Hub 重启后尚未收到轮询前 reachable 应为 false"
    );

    // 路径 A：远端 Mac 通过 HTTP GET /api/v1/devices/:id/poll?imessage_wake=1 随行上报
    const pollHttpRes = await ctx.callRoute(handleDeviceRoutes, {
      method: "GET",
      pathname: "/api/v1/devices/mac-mini/poll?imessage_wake=1&timeout=0&mode=control_only",
      actor: { kind: "device", id: "mac-mini" },
    });
    assert.equal(pollHttpRes.status, 200);
    assert.equal(ctx.broker.getDeviceCapabilities("mac-mini").imessage_wake_enabled, true);
    assert.equal(
      ctx.broker.isAgentReachable(ag, new Map(ctx.store.listDevices().map((d) => [d.id, d])), Date.now(), ctx.wakeChannels),
      true,
      "HTTP 长轮询随行上报后应自动恢复 reachable=true"
    );

    // 路径 B：同进程 createInProcessDeviceClient.pollDevice 透传 imessageWake
    ctx.broker._deviceCapabilities.clear();
    assert.equal(Boolean(ctx.broker.getDeviceCapabilities("mac-mini")?.imessage_wake_enabled), false);
    const inProcClient = createInProcessDeviceClient({
      store: ctx.store,
      taskService: ctx.taskService,
      broker: ctx.broker,
      wakeChannels: ctx.wakeChannels,
      configDir: ctx.dir,
      deviceId: "mac-mini",
    });
    await inProcClient.pollDevice("mac-mini", {
      since: 0,
      timeout: 0,
      mode: "control_only",
      imessageWake: true,
    });
    assert.equal(ctx.broker.getDeviceCapabilities("mac-mini").imessage_wake_enabled, true);
    assert.equal(
      ctx.broker.isAgentReachable(ag, new Map(ctx.store.listDevices().map((d) => [d.id, d])), Date.now(), ctx.wakeChannels),
      true,
      "同进程 pollDevice 随行上报后应自动恢复 reachable=true"
    );
  } finally {
    ctx.cleanup();
  }
});

test("超时补发失败时不回滚重试计数，避免后续 tick 反复补发", async () => {
  // 场景 A：超时补发时设备离线失败
  const ctxA = createTestEnv({ retryAfterMin: 5 });
  try {
    const baseNow = Date.now();
    ctxA.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "离线补发失败测试",
      inputText: "retry offline test",
    });
    assert.equal(ctxA.broker.consumeDeviceWakes("mac-mini").length, 1, "首次门铃应成功");

    // 6 分钟后设备离线，tick() 唯一一次补发失败
    const t1 = baseNow + 6 * 60_000;
    ctxA.store.touchDeviceSeen("mac-mini", t1 - 3600_000, 0);
    await ctxA.wakeChannels.tick(t1);
    assert.equal(ctxA.broker.consumeDeviceWakes("mac-mini").length, 0);

    // 即使随后设备恢复在线并多次推进时间调用 tick()，也不得再次循环补发
    for (let step = 1; step <= 3; step += 1) {
      const tn = t1 + step * 6 * 60_000;
      ctxA.store.touchDeviceSeen("mac-mini", tn, 0);
      await ctxA.wakeChannels.tick(tn);
      assert.equal(ctxA.broker.consumeDeviceWakes("mac-mini").length, 0, `第 ${step} 次后续 tick 不得重复补发`);
    }
    const healthA = ctxA.wakeChannels.getAgentWakeHealth(ctxA.store.getAgent("cloud-instinct"), t1 + 18 * 60_000);
    assert.equal(healthA.unacked_retry_count, 1, "unacked_retry_count 必须保留为 1");
    assert.equal(healthA.status, "degraded", "健康态必须保持 degraded 标黄");
  } finally {
    ctxA.cleanup();
  }

  // 场景 B：超时补发已入队但设备异步回传 macos_permission_denied
  const ctxB = createTestEnv({ retryAfterMin: 5 });
  try {
    const baseNow = Date.now();
    ctxB.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "拒权补发失败测试",
      inputText: "retry perm denied test",
    });
    assert.equal(ctxB.broker.consumeDeviceWakes("mac-mini").length, 1, "首次门铃应成功");

    const t1 = baseNow + 6 * 60_000;
    ctxB.store.touchDeviceSeen("mac-mini", t1, 0);
    await ctxB.wakeChannels.tick(t1);
    const retryWakes = ctxB.broker.consumeDeviceWakes("mac-mini");
    assert.equal(retryWakes.length, 1, "首次超时应下发唯一一次补发");

    ctxB.wakeChannels.recordDeviceWakeResult("mac-mini", {
      wake_id: retryWakes[0].wake_id,
      agent_id: "cloud-instinct",
      ok: false,
      error_code: "macos_permission_denied",
      error: "Not authorized to send Apple events to Messages",
    });

    // 后续多次推进时间调用 tick() 必须保持静默
    for (let step = 1; step <= 3; step += 1) {
      const tn = t1 + step * 6 * 60_000;
      ctxB.store.touchDeviceSeen("mac-mini", tn, 0);
      await ctxB.wakeChannels.tick(tn);
      assert.equal(ctxB.broker.consumeDeviceWakes("mac-mini").length, 0, `拒权后第 ${step} 次 tick 不得重复补发`);
    }
    const healthB = ctxB.wakeChannels.getAgentWakeHealth(ctxB.store.getAgent("cloud-instinct"), t1 + 18 * 60_000);
    assert.equal(healthB.unacked_retry_count, 1, "拒权失败后 unacked_retry_count 必须保留为 1");
    assert.equal(healthB.status, "degraded", "拒权失败后健康态必须保持 degraded");
  } finally {
    ctxB.cleanup();
  }
});

test("consumeDeviceWakes 附带 remaining_ttl_ms，跨机时钟偏差不会把未过期提醒误判为 expired", async () => {
  const ctx = createTestEnv();
  try {
    ctx.broker.requestDeviceWake(
      "mac-mini",
      {
        wake_id: "wk_ttl_check",
        agent_id: "cloud-instinct",
        channel: "imessage",
        target: "+8613800138000",
        message: "[A2A-WAKE] clock skew check",
      },
      { ttlMs: 120_000 }
    );
    const wakes = ctx.broker.consumeDeviceWakes("mac-mini");
    assert.equal(wakes.length, 1);
    assert.equal(typeof wakes[0].remaining_ttl_ms, "number");
    assert.ok(Number.isInteger(wakes[0].remaining_ttl_ms) && wakes[0].remaining_ttl_ms > 0, "应附带正整数 remaining_ttl_ms");

    const sentCalls = [];
    const reported = [];
    const daemon = new DeviceDaemon({
      configDir: ctx.dir,
      deviceId: "mac-mini",
      hubUrl: "http://127.0.0.1:8787",
      platform: "darwin",
      imessageWakeEnabled: true,
      env: { AH_IMESSAGE_WAKE_TARGETS: "+8613800138000" },
      imessageSenderFn: async (opts) => {
        sentCalls.push(opts);
        return { ok: true };
      },
      client: {
        async reportWakeResult(_id, res) {
          reported.push(res);
        },
      },
      logger: { warn() {}, error() {}, log() {} },
    });

    // 模拟本机时钟比 Hub 快 5 分钟：expires_at 早于本机 Date.now()，但 remaining_ttl_ms > 0
    await daemon._handlePendingWakes([
      {
        wake_id: "wk_skew_1",
        agent_id: "cloud-instinct",
        channel: "imessage",
        target: "+8613800138000",
        message: "[A2A-WAKE] skew ok",
        expires_at: Date.now() - 300_000,
        remaining_ttl_ms: 90_000,
      },
    ]);
    assert.equal(sentCalls.length, 1, "remaining_ttl_ms > 0 时应正常发送而非误判 expired");
    assert.equal(reported.length, 1);
    assert.equal(reported[0].ok, true);
  } finally {
    ctx.cleanup();
  }
});

test("app.env 白名单对邮箱大小写不敏感，抽屉保存 Webhook 时只改 webhook_url 不写 wake", async () => {
  const ctx = createTestEnv();
  try {
    // 1. P1-3: DeviceDaemon 从 app.env 读取 AH_IMESSAGE_WAKE_TARGETS 且邮箱大小写不敏感匹配
    fs.writeFileSync(
      path.join(ctx.dir, "app.env"),
      "AH_IMESSAGE_WAKE_TARGETS=Bot@iCloud.com,+8613800138000\n",
      { mode: 0o600 }
    );
    const sentTargets = [];
    const reported = [];
    const daemon = new DeviceDaemon({
      configDir: ctx.dir,
      deviceId: "mac-mini",
      hubUrl: "http://127.0.0.1:8787",
      platform: "darwin",
      imessageWakeEnabled: true,
      env: {},
      imessageSenderFn: async ({ target }) => {
        sentTargets.push(target);
        return { ok: true };
      },
      client: {
        async reportWakeResult(_id, res) {
          reported.push(res);
        },
      },
      logger: { warn() {}, error() {}, log() {} },
    });
    await daemon._handlePendingWakes([
      {
        wake_id: "wk_allow_email",
        agent_id: "cloud-instinct",
        channel: "imessage",
        target: "bot@icloud.com",
        message: "[A2A-WAKE] case-insensitive ok",
        remaining_ttl_ms: 60_000,
      },
      {
        wake_id: "wk_deny_email",
        agent_id: "cloud-instinct",
        channel: "imessage",
        target: "stranger@icloud.com",
        message: "[A2A-WAKE] should reject",
        remaining_ttl_ms: 60_000,
      },
    ]);
    assert.deepEqual(sentTargets, ["bot@icloud.com"], "app.env 白名单应对邮箱大小写不敏感放行，并拒绝白名单外目标");
    assert.equal(reported.length, 2);
    assert.equal(reported[0].ok, true);
    assert.equal(reported[1].ok, false);
    assert.equal(reported[1].error_code, "target_not_allowed");

    // 存量 webhook 节点抽屉：提醒开关只表示 iMessage，Webhook URL 单独编辑且不写 wake.type=webhook
    const prevFetch = globalThis.fetch;
    const prevDocument = globalThis.document;
    const prevFormData = globalThis.FormData;
    const patchCalls = [];
    const makeEl = () => {
      const listeners = new Map();
      return {
        value: "",
        disabled: false,
        innerHTML: "",
        textContent: "",
        classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        async dispatch(type, ev = {}) {
          const snapshot = [...(listeners.get(type) || [])];
          for (const fn of snapshot) {
            await fn({ target: this, currentTarget: this, preventDefault() {}, ...ev });
          }
        },
      };
    };
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => makeEl(),
      body: { appendChild() {} },
    };
    globalThis.fetch = async (url, opts = {}) => {
      patchCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    try {
      // 3a: 已有 webhook_url 且显式 wake: { enabled: false } -> 打开抽屉应停留在「定时检查」而非回弹开启
      const disabledWakeAgent = {
        id: "legacy-disabled",
        name: "Legacy Disabled",
        kind: "agent",
        role: "worker",
        platform: "generic-http",
        enabled: true,
        online: false,
        webhook_url: "https://example.com/hook",
        webhook_header: "X-A2A-Signature",
        metadata: { wake: { enabled: false } },
      };
      setState({
        selectedAgentId: "legacy-disabled",
        state: { agents: [disabledWakeAgent], devices: [], tasks: [] },
      });
      const rootDisabled = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
      renderAgentDrawer(rootDisabled, async () => {});
      assert.ok(
        rootDisabled.innerHTML.includes('<option value="poll" selected>定时检查</option>'),
        "wake.enabled=false 时不得因存在 webhook_url 回弹到开启提醒"
      );
      assert.equal(
        rootDisabled.innerHTML.includes('id="drawer-test-wake"'),
        false,
        "wake.enabled=false 时不应显示测试提醒按钮"
      );
      assert.ok(
        rootDisabled.innerHTML.includes('id="drawer-test-webhook"'),
        "仅配置 webhook_url 时应保留测试通知连接按钮"
      );

      const legacyWebhookAgent = {
        id: "legacy-pure",
        name: "Legacy Pure",
        kind: "agent",
        role: "worker",
        platform: "generic-http",
        enabled: true,
        online: true,
        webhook_url: "https://example.com/hook",
        webhook_header: "X-A2A-Signature",
        metadata: {},
      };
      setState({
        selectedAgentId: "legacy-pure",
        state: { agents: [legacyWebhookAgent], devices: [], tasks: [] },
      });
      const formEl = makeEl();
      const rootLegacy = {
        innerHTML: "",
        querySelector: (sel) => (sel === "#drawer-agent-form" ? formEl : null),
        querySelectorAll: () => [],
      };
      renderAgentDrawer(rootLegacy, async () => {});
      assert.ok(
        rootLegacy.innerHTML.includes('<option value="poll" selected>定时检查</option>'),
        "仅配置 webhook_url 的节点不应被展示成已开启 iMessage 提醒"
      );
      assert.ok(rootLegacy.innerHTML.includes('name="webhook_url"'), "Webhook URL 应作为独立连接字段直接编辑");
      globalThis.FormData = class {
        constructor() {
          this.map = new Map([
            ["name", "Legacy Pure"],
            ["summary", ""],
            ["note", "仅修改私人备注"],
            ["role", "worker"],
            ["approval_policy", "never"],
            ["default_model", ""],
            ["default_thinking", ""],
            ["wake_mode", "poll"],
            ["webhook_url", "https://example.com/hook"],
            ["webhook_header", "X-A2A-Signature"],
            ["webhook_secret", ""],
          ]);
        }
        get(k) { return this.map.get(k) ?? null; }
      };
      await formEl.dispatch("submit");
      assert.equal(patchCalls.length, 1);
      assert.equal(patchCalls[0].method, "PATCH");
      assert.equal(patchCalls[0].body.note, "仅修改私人备注");
      assert.equal(patchCalls[0].body.webhook_url, "https://example.com/hook");
      assert.notEqual(patchCalls[0].body.wake?.type, "webhook", "保存 Webhook URL 时不得写入 wake.type=webhook");
    } finally {
      globalThis.fetch = prevFetch;
      globalThis.document = prevDocument;
      globalThis.FormData = prevFormData;
    }
  } finally {
    ctx.cleanup();
  }
});

test("仅配置 webhook_url 的离线 Agent，reachable 必须等于 online", () => {
  const ctx = createTestEnv();
  try {
    ctx.store.createAgent({
      id: "legacy-wh-reach",
      name: "Legacy Reach",
      role: "worker",
      platform: "generic-http",
      transport: "webhook",
      poll_interval_min: 30,
      webhook_url: "https://example.com/hook",
    });
    const now = Date.now();
    ctx.store.touchAgentSeen("legacy-wh-reach", now - 10 * 3600_000, 0);
    const ag = ctx.store.getAgent("legacy-wh-reach");
    const devMap = new Map(ctx.store.listDevices().map((d) => [d.id, d]));
    const online = ctx.broker.isAgentOnline(ag, devMap, now);
    assert.equal(online, false);
    assert.equal(
      ctx.broker.isAgentReachable(ag, devMap, now, ctx.wakeChannels),
      online,
      "仅有 webhook_url 的老节点不得因门铃被判为可派单"
    );
    assert.equal(ctx.wakeChannels.isAgentWakeReachable(ag, devMap, now), false);

    ctx.store.touchAgentSeen("legacy-wh-reach", now, 0);
    const agOnline = ctx.store.getAgent("legacy-wh-reach");
    assert.equal(ctx.broker.isAgentOnline(agOnline, devMap, now), true);
    assert.equal(ctx.broker.isAgentReachable(agOnline, devMap, now, ctx.wakeChannels), true);
  } finally {
    ctx.cleanup();
  }
});

test("连续 3 次自动门铃未在 retry_after_min 内被应答后判为 unresponsive 且 reachable=false，应答后清零", async () => {
  const ctx = createTestEnv({ retryAfterMin: 5 });
  try {
    const baseNow = Date.now();
    ctx.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["cloud-instinct"],
      title: "无人应答任务",
      inputText: "unresponsive check",
    });
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1);

    const t1 = baseNow + 6 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t1, 0);
    await ctx.wakeChannels.tick(t1);
    assert.equal(ctx.broker.consumeDeviceWakes("mac-mini").length, 1, "首次超时应补发 1 次");

    const t2 = t1 + 6 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t2, 0);
    await ctx.wakeChannels.tick(t2);
    const healthMid = ctx.wakeChannels.getAgentWakeHealth(ctx.store.getAgent("cloud-instinct"), t2);
    assert.notEqual(healthMid.last_error_code, "unresponsive", "未满 3 次未应答前不应判 unresponsive");

    const t3 = t1 + 12 * 60_000;
    ctx.store.touchDeviceSeen("mac-mini", t3, 0);
    ctx.store.touchAgentSeen("cloud-instinct", baseNow - 10 * 3600_000, 0);
    await ctx.wakeChannels.tick(t3);
    const health = ctx.wakeChannels.getAgentWakeHealth(ctx.store.getAgent("cloud-instinct"), t3);
    assert.equal(health.last_error_code, "unresponsive");
    assert.equal(health.status, "degraded");
    const ag = ctx.store.getAgent("cloud-instinct");
    const devMap = new Map(ctx.store.listDevices().map((d) => [d.id, d]));
    assert.equal(ctx.broker.isAgentOnline(ag, devMap, t3), false);
    assert.equal(ctx.broker.isAgentReachable(ag, devMap, t3, ctx.wakeChannels), false);

    ctx.wakeChannels.onAgentSeen("cloud-instinct", t3 + 10);
    const recovered = ctx.wakeChannels.getAgentWakeHealth(ctx.store.getAgent("cloud-instinct"), t3 + 10);
    assert.equal(recovered.last_error_code, "");
    assert.equal(recovered.reachable, true);
  } finally {
    ctx.cleanup();
  }
});

test("开启 AH_IMESSAGE_WAKE 但白名单为空时上报未就绪，wake 结果返回 targets_not_configured", async () => {
  const ctx = createTestEnv();
  try {
    const reported = [];
    const daemon = new DeviceDaemon({
      configDir: ctx.dir,
      deviceId: "mac-mini",
      hubUrl: "http://127.0.0.1:8787",
      platform: "darwin",
      imessageWakeEnabled: true,
      env: { AH_IMESSAGE_WAKE: "1" },
      imessageSenderFn: async () => ({ ok: true }),
      client: {
        async reportWakeResult(_id, res) {
          reported.push(res);
        },
      },
      logger: { warn() {}, error() {}, log() {} },
    });
    assert.equal(daemon.imessageWakeReady, false);
    await daemon._handlePendingWakes([
      {
        wake_id: "wk_no_targets",
        agent_id: "cloud-instinct",
        channel: "imessage",
        target: "+8613800138000",
        message: "[A2A-WAKE] need targets",
        remaining_ttl_ms: 60_000,
      },
    ]);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].ok, false);
    assert.equal(reported[0].error_code, "targets_not_configured");
    assert.ok(String(reported[0].error || "").includes("AH_IMESSAGE_WAKE_TARGETS"));
  } finally {
    ctx.cleanup();
  }
});

test("仅配置 webhook_url 的 Agent 可用 wake-test 走 sendToAgent 发送测试载荷", async () => {
  const ctx = createTestEnv();
  try {
    ctx.store.createAgent({
      id: "legacy-wh-test",
      name: "Legacy Test",
      role: "worker",
      platform: "generic-http",
      transport: "webhook",
      webhook_url: "https://example.com/hook",
    });
    const res = await ctx.callRoute(handleAgentRoutes, {
      method: "POST",
      pathname: "/api/v1/agents/legacy-wh-test/wake-test",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.channel, "webhook");
    assert.equal(ctx.webhookCalls.at(-1)?.event, "wake.test");
  } finally {
    ctx.cleanup();
  }
});

test("ah setup 在 macOS 交互同意后写入 iMessage 开关与白名单，非 darwin 跳过", async () => {
  const dir = makeTempDir("ah-wake-setup-");
  try {
    const answers = ["y", "+8613800138000, Bot@iCloud.com"];
    const rl = {
      question(_q, cb) {
        cb(answers.shift() || "");
      },
    };
    const logs = [];
    const wrote = await maybeConfigureImessageWake({
      configDir: dir,
      rl,
      io: { log: (msg) => logs.push(String(msg)) },
      platform: "darwin",
    });
    assert.equal(wrote, true);
    const env = loadAppEnv(dir);
    assert.equal(env.AH_IMESSAGE_WAKE, "1");
    assert.ok(String(env.AH_IMESSAGE_WAKE_TARGETS).includes("+8613800138000"));

    const skipped = await maybeConfigureImessageWake({
      configDir: dir,
      rl: { question(_q, cb) { cb("y"); } },
      io: { log() {} },
      platform: "linux",
    });
    assert.equal(skipped, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ah doctor 只读检查 iMessage 开关与白名单是否配对", async () => {
  const dir = makeTempDir("ah-wake-doctor-");
  try {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mode: "device", deviceId: "mac-mini" }));
    fs.writeFileSync(path.join(dir, "app.env"), "AH_IMESSAGE_WAKE=1\n", { mode: 0o600 });
    const logs = [];
    await runDoctor({
      configDir: dir,
      platform: "darwin",
      io: { log: (msg) => logs.push(String(msg)) },
      fetchFn: async () => ({ ok: false, status: 599, json: async () => ({}) }),
      env: {},
    });
    assert.ok(logs.some((line) => line.includes("AH_IMESSAGE_WAKE_TARGETS") && line.includes("WARN")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
