import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { buildHubBrief, HubHealthMonitor } from "../src/core/hub-health.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { hashToken } from "../src/store/db.mjs";

test("HubHealth & Brief: /api/v1/status/brief、MCP a2a_hub_status、派单离线 warnings、名片 queue_depth 与过滤", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-health-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "health_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const { generateToken, hashToken } = await import("../src/store/db.mjs");
    const owner = new GatewayClient(rt.url, { token: "health_owner_tok" });
    const leaderRes = await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse",
      role: "leader",
      platform: "muse",
      summary: "主调度",
    });
    const offlineW = await owner.post("/api/v1/agents", {
      id: "off-w",
      name: "Offline Worker",
      role: "worker",
      platform: "generic-http",
    });
    const pausedW = await owner.post("/api/v1/agents", {
      id: "paused-w",
      name: "Paused Worker",
      role: "worker",
      platform: "generic-http",
      enabled: false,
    });
    assert.ok(offlineW.token && pausedW.token);

    const oaClient = rt.store.createOAuthClient({ clientName: "Health MCP", redirectUris: ["http://127.0.0.1:9999/cb"] });
    const leaderOaTok = generateToken("ah_oa_");
    const now = Date.now();
    rt.store.createOAuthGrant({
      clientId: oaClient.client_id,
      clientName: "Health MCP",
      actorId: "muse",
      accessTokenHash: hashToken(leaderOaTok),
      accessTokenExpiresAt: now + 3600_000,
      refreshTokenHash: hashToken(generateToken("ah_or_")),
      refreshTokenExpiresAt: now + 86400_000,
      now,
    });

    const leader = new GatewayClient(rt.url, { token: leaderRes.token });
    const leaderMcp = new GatewayClient(rt.url, { token: leaderOaTok });

    // 1) 派单给离线节点：原子成功，同时附带离线 warnings
    const disp = await leader.post("/api/v1/tasks", {
      to: ["off-w"],
      title: "离线派单测试",
      input_text: "请检查状态",
    });
    assert.equal(disp.tasks.length, 1);
    assert.ok(Array.isArray(disp.warnings) && disp.warnings.length === 1);
    assert.ok(disp.warnings[0].includes("off-w"));

    // 2) GET /api/v1/agents?enabled=1 与 queue_depth
    const enabledAgents = await leader.get("/api/v1/agents?enabled=1");
    assert.equal(enabledAgents.agents.some((a) => a.id === "paused-w"), false);
    const offInfo = enabledAgents.agents.find((a) => a.id === "off-w");
    assert.equal(offInfo.queue_depth, 1);

    const onlineOnly = await leader.get("/api/v1/agents?enabled=1&online=1");
    assert.equal(onlineOnly.agents.some((a) => a.id === "off-w"), false);

    // 3) GET /api/v1/status/brief 与 MCP a2a_hub_status
    const briefHttp = await leader.get("/api/v1/status/brief");
    assert.equal(briefHttp.ok, true);
    assert.equal(briefHttp.counts.submitted, 1);
    assert.equal(typeof briefHttp.summary, "string");

    const briefMcp = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "overview" } },
    });
    assert.equal(briefMcp.result.isError, false);
    assert.equal(briefMcp.result.structuredContent.counts.submitted, 1);

    // Worker 无权访问 status/brief
    const workerClient = new GatewayClient(rt.url, { token: offlineW.token });
    await assert.rejects(() => workerClient.get("/api/v1/status/brief"), (err) => err?.status === 403);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubHealthMonitor & ExternalNotifier: 孤儿 submitted 积压、设备离线与 Leader 失联单次告警且恢复后重置", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mon-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mon_tok" },
    withDeviceDaemon: false,
  });

  try {
    const baseNow = Date.now();
    const { store, broker, taskService } = rt;

    store.upsertDevice({ id: "mac-mini", name: "Mac mini", poll_interval_min: 5, issueToken: false });
    store.touchDeviceSeen("mac-mini", baseNow, 0);
    store.createAgent({ id: "muse", name: "Muse", role: "leader", kind: "cloud", transport: "longpoll", poll_interval_min: 2 });
    store.touchAgentSeen("muse", baseNow, 0);
    store.createAgent({ id: "site-lead", name: "现场总管", role: "leader", kind: "cloud", device_id: "mac-mini", transport: "longpoll", poll_interval_min: 2 });
    store.touchAgentSeen("site-lead", baseNow, 0);
    store.createAgent({ id: "w1", name: "W1", role: "worker" });

    taskService.dispatchTasks({ fromNode: "muse", to: "w1", title: "积压任务", inputText: "等待认领" });

    const alerts = [];
    const notifier = new ExternalNotifier(
      { AH_NOTIFY_WEBHOOK: "https://alert.example.com/hook" },
      {
        fetchFn: async (_url, opts) => {
          alerts.push(JSON.parse(opts.body));
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => "https://hub.example.com",
      }
    );

    const mon = new HubHealthMonitor({
      store,
      broker,
      envResolver: () => ({ AH_ORPHAN_TASK_MIN: "30", AH_OFFLINE_ALERT_MIN: "15" }),
    });

    // 10 分钟后尚在宽限内，不应触发告警
    assert.equal(mon.tick(baseNow + 10 * 60_000).length, 0);

    // 45 分钟后：孤儿任务 + 设备离线 + Muse 与现场总管失联。
    const evs1 = mon.tick(baseNow + 45 * 60_000);
    const types1 = evs1.map((e) => e.type).sort();
    assert.deepEqual(types1, ["agent.offline", "agent.offline", "device.offline", "task.orphan_submitted"]);
    const offlineLeaders = evs1.filter((e) => e.type === "agent.offline").map((e) => e.agentId).sort();
    assert.deepEqual(offlineLeaders, ["muse", "site-lead"]);

    for (const ev of evs1) notifier.handleEvent(ev);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(alerts.length, 4);

    // 再次 tick 不得重复刷屏
    assert.equal(mon.tick(baseNow + 46 * 60_000).length, 0);

    // 设备重新上线后重置，再次长时间失联可重新告警
    const recoveryNow = baseNow + 50 * 60_000;
    store.touchDeviceSeen("mac-mini", recoveryNow, 0);
    assert.equal(mon.tick(recoveryNow).length, 0);
    const evs2 = mon.tick(recoveryNow + 45 * 60_000);
    assert.deepEqual(evs2.map((e) => e.type), ["device.offline"]);

    // buildHubBrief 反映离线设备
    const brief = buildHubBrief({ store, broker, now: recoveryNow + 45 * 60_000 });
    assert.equal(brief.healthy, false);
    assert.ok(brief.summary.includes("Mac mini"));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubHealthMonitor & buildHubBrief 边界回归: >300任务全量统计、nextSeq 唤醒长轮询、孤儿按节点聚合与离线/长周期避让", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mon-edge-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mon_edge_tok" },
    withDeviceDaemon: false,
  });

  try {
    const baseNow = Date.now();
    const { store, broker, taskService } = rt;

    store.createAgent({ id: "leader", name: "Muse", role: "leader" });
    store.createAgent({ id: "strict-w", name: "Strict", role: "worker", approval_policy: "always" });
    store.createAgent({ id: "normal-w", name: "Normal", role: "worker", transport: "longpoll" });
    store.createAgent({ id: "slow-poll-w", name: "Doubao", role: "worker", transport: "poll", poll_interval_min: 60 });
    store.createAgent({ id: "paused-w", name: "Paused", role: "worker", enabled: false });

    // 1) 创建 1 条很早的 auth-required，再用 305 条新 completed 任务把它挤出最新 300 条窗口
    const authRes = taskService.dispatchTasks({ fromNode: "leader", to: "strict-w", title: "早期待审批", inputText: "approve me" });
    const oldAuthId = authRes.tasks[0].id;
    store.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(baseNow - 3_600_000, oldAuthId);

    const insertStmt = store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, parent_task_id, from_node, to_agent_id, title, input_text,
        params_json, attachments_json, model, state, priority, source, schedule_id,
        progress_json, receipt_json, error_message, retry_count, max_retries, timeout_sec,
        claimed_by, claimed_at, lease_until,
        created_at, updated_at, completed_at, resolved_at, changed_seq
      ) VALUES (?, ?, NULL, 'leader', 'normal-w', 'cron', 'ok', '{}', '[]', '', 'completed', 5, 'direct', NULL, '{}', '{"summary":"ok"}', NULL, 0, 0, 600, 'normal-w', ?, NULL, ?, ?, ?, NULL, ?)
    `);
    for (let i = 0; i < 305; i++) {
      const ts = baseNow + i;
      insertStmt.run(`tsk_fill_${i}`, `ctx_fill_${i}`, ts, ts, ts, ts, store.nextSeq());
    }

    const brief = buildHubBrief({ store, broker, now: baseNow + 1000 });
    assert.equal(brief.healthy, false, "超过 300 条任务时老待审批不得被窗口截断漏掉");
    assert.equal(brief.counts.pending_approvals, 1);
    assert.ok(brief.attention_items.some((it) => it.task_id === oldAuthId));

    // 2) 同节点积压 3 条超时任务 -> 聚合成 1 条告警；60 分钟 poll 节点在 45 分钟不误报；retry 任务看 updated_at 不误报
    for (let i = 0; i < 3; i++) {
      taskService.dispatchTasks({ fromNode: "leader", to: "normal-w", title: `积压-${i}`, inputText: "work" });
    }
    taskService.dispatchTasks({ fromNode: "leader", to: "slow-poll-w", title: "慢轮询任务", inputText: "wait" });
    const retryDisp = taskService.dispatchTasks({ fromNode: "leader", to: "normal-w", title: "刚重试", inputText: "retry" });
    // 把刚重试任务的 created_at 改早 2 小时，但 updated_at 设为当前，验证不会按 created_at 误报
    store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ?, retry_count = 1 WHERE id = ?")
      .run(baseNow - 2 * 3_600_000, baseNow + 44 * 60_000, retryDisp.tasks[0].id);

    const mon = new HubHealthMonitor({
      store,
      broker,
      envResolver: () => ({ AH_ORPHAN_TASK_MIN: "30", AH_OFFLINE_ALERT_MIN: "0" }),
    });

    // 验证 tick 发出事件使用 nextSeq() 且能够唤醒挂起中的 LongPollBroker
    const seqBefore = broker.currentSeq();
    const waitPromise = broker.waitForChange({ scope: "all", sinceSeq: seqBefore, timeoutSec: 2 });
    const evs = mon.tick(baseNow + 45 * 60_000);
    const waitRes = await waitPromise;
    assert.equal(evs.length, 1, "同节点 3 条超时积压应聚合成 1 条告警，且不误报 60 分钟 poll 节点");
    assert.equal(evs[0].type, "task.orphan_submitted");
    assert.equal(evs[0].count, 3);
    assert.ok(evs[0].seq > seqBefore, "健康告警事件必须推进 seq，否则长轮询无法唤醒");
    assert.equal(waitRes.woke, true, "健康告警必须能够唤醒 LongPollBroker");

    // 3) 回归：已启用但从未上报过心跳的电脑名下有超时排队任务时，应兜底发孤儿告警提示电脑尚未上线
    store.upsertDevice({ id: "never-seen-pc", name: "新装电脑", issueToken: false });
    store.syncDeviceWorkers("never-seen-pc", [{ key: "cli", name: "CLI", enabled: true }]);
    // 清除 syncDeviceWorkers 顺手写入的 last_seen_at，模拟刚在控制台登记但从未连上的设备
    store.db.prepare("UPDATE devices SET last_seen_at = NULL WHERE id = ?").run("never-seen-pc");
    const nsDisp = taskService.dispatchTasks({ fromNode: "leader", to: "never-seen-pc--cli", title: "首单", inputText: "ping" });
    store.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(baseNow - 40 * 60_000, nsDisp.tasks[0].id);

    const evsNever = mon.tick(baseNow + 45 * 60_000);
    assert.equal(evsNever.length, 1);
    assert.equal(evsNever[0].agentId, "never-seen-pc--cli");
    assert.ok(evsNever[0].reason.includes("尚未上线连接"));

    // 4) 回归：ExternalNotifier 全通道失败与非法 URL 均记录 warn 日志，不再静默吞没
    const warns = [];
    const failNotifier = new ExternalNotifier(
      {
        AH_NOTIFY_WEBHOOK: "https://alert.example.com/down",
        AH_BARK_URL: "ftp://invalid-scheme.example.com/hook",
      },
      {
        fetchFn: async () => ({ ok: false, status: 503 }),
        logger: { warn: (msg) => warns.push(String(msg)) },
        retryDelaysMs: [1, 1],
      }
    );
    failNotifier.handleEvent({
      type: "device.offline",
      deviceId: "d-down",
      deviceName: "Down PC",
      reason: "失联",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(warns.some((w) => w.includes("非法 AH_BARK_URL")), "非法 URL 应输出 warn");
    assert.ok(warns.some((w) => w.includes("全部通道失败")), "全部通道失败应输出 warn");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OAuth 控制端隔离: 不进入 listAgents / /api/v1/state.agents / hub-health，绝不触发离线告警，设置页可查看与撤销", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-ctl-iso-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ctl_iso_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ctl_iso_tok" });
    const baseNow = Date.now();
    rt.store.createAgent({ id: "w-real", name: "Real Worker", role: "worker" });

    const { controller } = rt.store.createController({ name: "Claude Desktop" });
    const oaClient = rt.store.createOAuthClient({
      clientName: "Claude Desktop",
      redirectUris: ["http://127.0.0.1:41999/callback"],
    });
    const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
    const refreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
    rt.store.createOAuthGrant({
      clientId: oaClient.client_id,
      clientName: "Claude Desktop",
      actorId: controller.id,
      accessTokenHash: hashToken(accessToken),
      accessTokenExpiresAt: baseNow + 3600_000,
      refreshTokenHash: hashToken(refreshToken),
      refreshTokenExpiresAt: baseNow + 30 * 86400_000,
      now: baseNow,
    });

    // touchAgentSeen 对控制端必须空操作
    rt.store.touchAgentSeen(controller.id, baseNow, 0);
    assert.equal(rt.store.getAgent(controller.id)?.last_seen_at, null);

    assert.equal(rt.store.listAgents().some((a) => a.id === controller.id), false);
    const stateSnap = await owner.get("/api/v1/state");
    assert.equal(stateSnap.agents.some((a) => a.id === controller.id), false);
    assert.ok(stateSnap.controllers.some((c) => c.id === controller.id && c.revoked === false));

    const brief = buildHubBrief({ store: rt.store, broker: rt.broker, now: baseNow });
    assert.equal(brief.counts.agents_total, 1);

    const mon = new HubHealthMonitor({
      store: rt.store,
      broker: rt.broker,
      envResolver: () => ({ AH_ORPHAN_TASK_MIN: "0", AH_OFFLINE_ALERT_MIN: "15" }),
    });
    const evs = mon.tick(baseNow + 180 * 60_000);
    assert.equal(evs.some((e) => e.agentId === controller.id), false, "控制端绝不触发离线告警");

    const listed = await owner.get("/api/v1/admin/controllers");
    assert.ok(listed.credentials.some((c) => c.id === controller.id && c.revoked === false));

    const revoked = await owner.post(`/api/v1/admin/controllers/${encodeURIComponent(controller.id)}/revoke`, {});
    assert.equal(revoked.controller.revoked, true);
    assert.equal(rt.store.authenticateOAuthAccessToken(accessToken).ok, false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
