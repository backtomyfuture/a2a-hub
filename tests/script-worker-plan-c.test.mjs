// Script Worker 通知链路修复与 receipt.notify 回归套件（含红队对抗回归）

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import {
  ExternalNotifier,
  resolveNotifyOnState,
  resolveUrgencyChannelOptions,
  sanitizeChannelError,
} from "../src/core/notifier.mjs";
import { normalizeNotifyRule, sanitizeAlertDetail } from "../src/core/playbooks.mjs";
import { isScriptWorker } from "../src/core/script-worker.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { handleWorkflowRoutes } from "../src/server/routes/workflows.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, hashToken } from "../src/store/db.mjs";
import { renderNotifyAuditCardHtml, renderScheduleDrawer } from "../src/web/components/schedule-drawer.js";
import {
  bindHubFormEvents,
  buildHubSchedulePayload,
  createHubFormDraft,
  renderHubNotifyRuleSection,
} from "../src/web/components/schedule-form.js";
import { setState } from "../src/web/state.js";

function makeTempDir(prefix = "ah-plan-c-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runPython(scriptPath, args = [], { env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(
      "python3",
      [scriptPath, ...args],
      {
        encoding: "utf8",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", WECOM_CHECKIN_RUNNER: "python3", ...env },
        timeout: 15_000,
      },
      (err, stdout = "", stderr = "") => {
        resolve({
          status: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      }
    );
  });
}

function makeMockEl(initial = {}) {
  const listeners = new Map();
  const attrs = new Map(Object.entries(initial.attrs || {}));
  return {
    tagName: initial.tagName || "DIV",
    type: initial.type || "text",
    value: initial.value ?? "",
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    style: { display: "" },
    innerHTML: "",
    textContent: "",
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(String(k), String(v)),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click: async function () {
      for (const fn of [...(listeners.get("click") || [])]) {
        await fn({ type: "click", target: this, currentTarget: this });
      }
    },
    clearListeners: (ev) => {
      if (ev) listeners.delete(ev);
      else listeners.clear();
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

// ---------------------------------------------------------------------------
// 1. P0 & P1 E2E: 定时可见隔离、hub:event actor、receipt.notify 跨渠道映射与防越权、settings/brief/notifier-test
// ---------------------------------------------------------------------------

test("P0/P1 E2E: workflows/runs 定时可见隔离、hub:event actor、receipt.notify 跨渠道映射与审计落盘", async () => {
  const dir = makeTempDir("ah-plan-c-e2e-");
  const ownerToken = "tok-owner-planc";
  const sentPayloads = [];

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_NOTIFY_ON: "action",
      AH_BARK_URL: "https://bark.example.test/secretKey123",
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/secretHook456",
    },
  });

  rt.notifier.retryDelaysMs = [1, 1];
  rt.notifier.fetchFn = async (url, init) => {
    sentPayloads.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (String(url).includes("bark.example.test")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200, message: "success" }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ StatusCode: 0, StatusMessage: "success" }) };
  };

  const apiCall = async (method, urlPath, body, token = ownerToken) => {
    const res = await fetch(`${rt.url}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  try {
    assert.equal(MCP_TOOL_REGISTRY.length, 20, "MCP 工具总数应为 20（含 M1 a2a_report）");

    const { token: leaderToken } = rt.store.createAgent({
      id: "leader-1",
      name: "Leader One",
      role: "leader",
      transport: "poll",
      issueToken: true,
    });
    const ctrlCreated = rt.store.createController({ id: "ctrl-agent", name: "Controller" });
    const oauthReg = await apiCall("POST", "/oauth/register", {
      client_name: "ctrl-client",
      redirect_uris: ["https://example.com/cb"],
    });
    const ctrlToken = "ah_oa_ctrl_test_tok_123";
    rt.store.createOAuthGrant({
      clientId: oauthReg.json.client_id,
      clientName: "ctrl-client",
      actorKind: "controller",
      actorId: ctrlCreated.controller.id,
      accessTokenHash: hashToken(ctrlToken),
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenHash: hashToken("ah_or_ctrl_test_rt_123"),
      refreshTokenExpiresAt: Date.now() + 86400_000,
    });
    const { token: workerToken } = rt.store.createAgent({
      id: "plain-worker",
      name: "Plain Worker",
      role: "worker",
      transport: "poll",
      issueToken: true,
    });

    await apiCall("POST", "/api/v1/devices", { id: "dev-1", name: "Test Device" });
    rt.store.createAgent({
      id: "dev-1--checkin",
      name: "打卡脚本",
      kind: "device-worker",
      device_id: "dev-1",
      role: "worker",
      transport: "device-ws",
      metadata: { worker_kind: "script", output_mode: "json" },
    });
    rt.store.createAgent({
      id: "dev-1--claude",
      name: "Claude AI",
      kind: "device-worker",
      device_id: "dev-1",
      role: "worker",
      transport: "device-ws",
      metadata: { worker_kind: "agent" },
    });

    // 1) notify_mode 校验、冲突拦截与多分支数组拒收
    const conflictRes = await apiCall("POST", "/api/v1/schedules", {
      id: "sch-conflict",
      name: "冲突配置",
      cron_expr: "0 9 * * *",
      task_template: { to: "dev-1--checkin", notify_mode: "receipt", notify_rule: { op: "always" } },
    });
    assert.equal(conflictRes.status, 400);
    assert.equal(conflictRes.json.error, "notify_mode_conflict");

    const missingRuleRes = await apiCall("POST", "/api/v1/schedules", {
      id: "sch-missing-rule",
      name: "缺规则",
      cron_expr: "0 9 * * *",
      task_template: { to: "dev-1--checkin", notify_mode: "rule" },
    });
    assert.equal(missingRuleRes.status, 400);

    assert.throws(
      () => normalizeNotifyRule([{ field: "status", op: "eq", value: "missing" }]),
      /notify_mode: "receipt"/
    );

    // 2) 事件触发 Hub 定时（验证 P0-3 hub:event + P1 receipt.notify）
    const evSchRes = await apiCall("POST", "/api/v1/schedules", {
      id: "ev-script-notify",
      name: "事件脚本通知",
      task_template: {
        to: "dev-1--checkin",
        notify_mode: "receipt",
        trigger: { type: "event", debounce_sec: 0, dedup_window_sec: 0 },
      },
    });
    assert.equal(evSchRes.status, 201);
    const fireRes = await fetch(`${rt.url}/api/v1/hooks/ev-script-notify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${evSchRes.json.hook.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ shift: "morning" }),
    });
    assert.equal(fireRes.status, 202);
    const fireJson = await fireRes.json();
    const runId = fireJson.workflow_run.id;
    assert.equal(fireJson.workflow_run.from_node, "hub:event");

    // 3) P0-1: Leader/Controller 可见定时流，普通 Worker 越权隔离，OAuth REST 纵深拒绝
    const leaderList = await apiCall("GET", "/api/v1/workflows/runs?schedule_id=ev-script-notify", undefined, leaderToken);
    assert.equal(leaderList.status, 200);
    assert.ok(leaderList.json.runs.some((r) => r.id === runId));

    const ctrlRestBlocked = await apiCall("GET", "/api/v1/workflows/runs", undefined, ctrlToken);
    assert.equal(ctrlRestBlocked.status, 403);
    assert.equal(ctrlRestBlocked.json.error, "oauth_scope_forbidden");

    let ctrlRouteStatus = 0;
    let ctrlRouteBody = null;
    await handleWorkflowRoutes({
      req: { method: "GET" },
      res: {
        writeHead: (code) => {
          ctrlRouteStatus = code;
        },
        end: (buf) => {
          ctrlRouteBody = JSON.parse(String(buf || "{}"));
        },
      },
      url: new URL("http://127.0.0.1/api/v1/workflows/runs?schedule_id=ev-script-notify"),
      method: "GET",
      pathname: "/api/v1/workflows/runs",
      actor: { kind: "controller", id: ctrlCreated.controller.id, role: "controller" },
      store: rt.store,
      workflowService: rt.workflowService,
      formatAgentsPublicList: () => [],
    });
    assert.equal(ctrlRouteStatus, 200);
    assert.ok(ctrlRouteBody.runs.some((r) => r.id === runId));

    const workerList = await apiCall("GET", "/api/v1/workflows/runs?schedule_id=ev-script-notify", undefined, workerToken);
    assert.equal(workerList.status, 200);
    assert.equal(workerList.json.runs.length, 0);

    // 4) Script Worker 输出 urgent notify -> Bark critical/call + 飞书 [紧急] + notify_audit 持久化
    const taskId = fireJson.workflow_run.step_states[0].task_ids[0];
    rt.taskService.claimTaskById(taskId, { claimant: "dev-1--checkin" });
    rt.taskService.complete(taskId, {
      actorId: "dev-1--checkin",
      summary: "检测到缺卡",
      text: "检测到缺卡",
      data: {
        status: "missing",
        notify: { urgency: "urgent", title: "⚠️ 未打上班卡", body: "请立即补打上班卡", group: "打卡" },
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    const barkMsg = sentPayloads.find((p) => String(p.url).includes("bark.example.test"));
    const feishuMsg = sentPayloads.find((p) => String(p.url).includes("feishu.cn"));
    assert.equal(barkMsg.headers["Content-Type"], "application/json; charset=utf-8");
    assert.equal(barkMsg.body.level, "critical");
    assert.equal(barkMsg.body.call, "1");
    assert.equal(barkMsg.body.sound, "alarm");
    assert.equal(barkMsg.body.group, "打卡");
    assert.match(feishuMsg.body.content.text, /^【\[紧急\] ⚠️ 未打上班卡】/);

    const runDetail = await apiCall("GET", `/api/v1/workflows/runs/${runId}`);
    assert.equal(runDetail.json.run.notify_audit.mode, "receipt");
    assert.equal(runDetail.json.run.notify_audit.urgency, "urgent");
    assert.equal(runDetail.json.run.notify_audit.capped_urgency, false);
    assert.equal(runDetail.json.run.notify_audit.delivery.status, "sent");
    assert.equal(runDetail.json.run.notify_audit.delivery.sent, 2);

    // 5) 非 script AI Agent 试图使用 urgent / critical / call -> 降级为 high / timeSensitive
    sentPayloads.length = 0;
    await apiCall("POST", "/api/v1/schedules", {
      id: "ai-cap-test",
      name: "AI 越权防护测试",
      cron_expr: "0 10 * * *",
      task_template: { to: "dev-1--claude", notify_mode: "receipt" },
    });
    const aiTrig = await apiCall("POST", "/api/v1/schedules/ai-cap-test/trigger", {});
    const aiRunId = aiTrig.json.workflow_run.id;
    const aiTaskId = aiTrig.json.workflow_run.step_states[0].task_ids[0];
    rt.taskService.claimTaskById(aiTaskId, { claimant: "dev-1--claude" });
    rt.taskService.complete(aiTaskId, {
      actorId: "dev-1--claude",
      summary: "AI 结论",
      text: "AI 结论",
      data: {
        notify: {
          urgency: "urgent",
          title: "AI 试图呼救",
          body: "正文",
          bark: { level: "critical", call: true, sound: "alarm", volume: 10, group: "普通组" },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    const aiRunDetail = await apiCall("GET", `/api/v1/workflows/runs/${aiRunId}`);
    assert.equal(aiRunDetail.json.run.notify_audit.urgency, "high");
    assert.equal(aiRunDetail.json.run.notify_audit.capped_urgency, true);
    const aiBark = sentPayloads.find((p) => String(p.url).includes("bark.example.test"));
    assert.equal(aiBark.body.level, "timeSensitive");
    assert.equal(aiBark.body.call, undefined);
    assert.equal(aiBark.body.group, "普通组");

    // 6) settings / status/brief / notifier-test 可观测性
    const setRes = await apiCall("GET", "/api/v1/admin/settings");
    assert.equal(setRes.json.notifier.notify_on, "action");
    assert.equal(setRes.json.notifier.notify_muted, false);
    assert.equal(setRes.json.notifier.notify_on_source, "process_env");

    const briefRes = await apiCall("GET", "/api/v1/status/brief");
    assert.equal(briefRes.json.notify_on, "action");
    assert.equal(briefRes.json.notify_muted, false);

    const ntRes = await apiCall("POST", "/api/v1/admin/notifier-test", {
      urgency: "high",
      title: "自定义测试标题",
      body: "自定义测试内容",
    });
    assert.equal(ntRes.status, 200);
    assert.equal(ntRes.json.ok, true);
    assert.equal(ntRes.json.channels.length, 2);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. P0-2: Hub 重启对账必须在 notifier / changeHook 注册后执行并成功推送
// ---------------------------------------------------------------------------

test("P0-2: Hub 重启对账在 notifier 注册后触发 workflow.completed 并落盘 notify_audit", async () => {
  const dir = makeTempDir("ah-plan-c-reconcile-");
  let runId = "";

  const store1 = new HubStore(path.join(dir, "hub.db"));
  store1.upsertDevice({ id: "d1", name: "D1" });
  store1.createAgent({
    id: "d1--sc",
    name: "Script",
    kind: "device-worker",
    device_id: "d1",
    role: "worker",
    transport: "device-ws",
    metadata: { worker_kind: "script", output_mode: "json" },
  });
  store1.upsertSchedule({
    agent_id: "__hub__",
    id: "reconcile-sch",
    driver: "hub",
    name: "重启补偿推送",
    enabled: true,
    interval_min: 60,
    cron_expr: "0 * * * *",
    next_run_at: Date.now() + 3600_000,
    task_template: { steps: [{ name: "执行", agents: ["d1--sc"] }], notify_mode: "receipt" },
  });
  const wf1 = new WorkflowService(store1, new TaskService(store1));
  const started = wf1.startRun({
    scheduleId: "reconcile-sch",
    fromNode: "hub:cron",
    contextId: "ctx_reconcile_1",
    title: "重启补偿测试",
    goalText: "test",
    steps: [{ name: "执行", agents: ["d1--sc"] }],
  });
  runId = started.workflow_run.id;
  store1
    .stmt("UPDATE tasks SET state = 'completed', receipt_json = ?, completed_at = ?, updated_at = ? WHERE id = ?")
    .run(
      JSON.stringify({
        summary: "补偿完成",
        text: "补偿完成",
        data: { notify: { urgency: "normal", title: "重启补偿通知", body: "补偿推送成功" } },
      }),
      Date.now(),
      Date.now(),
      started.tasks[0].id
    );
  store1.close();

  const barkCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("bark.example.test")) {
      barkCalls.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200 }) };
    }
    return origFetch(url, init);
  };
  let rt = null;
  try {
    rt = await startHubRuntime({
      configDir: dir,
      listen: "127.0.0.1:0",
      withDeviceDaemon: false,
      env: { AH_API_TOKEN: "tok-rec", AH_NOTIFY_ON: "action", AH_BARK_URL: "https://bark.example.test/k1" },
    });
    await new Promise((r) => setTimeout(r, 80));
    const finished = rt.store.getWorkflowRun(runId);
    assert.equal(finished.status, "completed");
    assert.equal(barkCalls.length, 1);
    assert.equal(barkCalls[0].title, "重启补偿通知");
    assert.equal(finished.notify_audit?.delivery?.status, "sent");
  } finally {
    globalThis.fetch = origFetch;
    if (rt) await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. P0-4: ExternalNotifier 重试、业务码校验、全局静音别名/告警、脱敏与 Schema v6 -> v7 迁移
// ---------------------------------------------------------------------------

test("P0-4: ExternalNotifier 重试/业务码/全局静音/脱敏 与 Schema v6 -> v7 幂等迁移", async () => {
  // a) 503 重试 2 次后成功；401 不重试
  let attempts503 = 0;
  const nRetry = new ExternalNotifier(
    { AH_BARK_URL: "https://api.day.app/MySuperSecretBarkKey/" },
    {
      retryDelaysMs: [1, 1],
      fetchFn: async () => {
        attempts503 += 1;
        if (attempts503 < 3) return { ok: false, status: 503, text: async () => "temporarily unavailable" };
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200 }) };
      },
    }
  );
  const retryRes = await nRetry.sendAlert({ title: "重试测试", body: "ok" });
  assert.equal(retryRes.ok, true);
  assert.equal(attempts503, 3);

  let attempts401 = 0;
  const n401 = new ExternalNotifier(
    { AH_NOTIFY_WEBHOOK: "https://hooks.example.com/path?token=mySecretToken99" },
    {
      retryDelaysMs: [1, 1],
      fetchFn: async () => {
        attempts401 += 1;
        return { ok: false, status: 401, text: async () => "bad token mySecretToken99" };
      },
    }
  );
  const res401 = await n401.sendAlert({ title: "401", body: "fail" });
  assert.equal(res401.ok, false);
  assert.equal(attempts401, 1);

  // b) Bark / Telegram / 飞书业务码校验 + 凭据脱敏
  const nBiz = new ExternalNotifier(
    {
      AH_BARK_URL: "https://api.day.app/BarkKey123",
      AH_TELEGRAM_BOT_TOKEN: "123456:ABC-SecretBotToken",
      AH_TELEGRAM_CHAT_ID: "999",
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/FeishuHookSecret",
    },
    {
      retryDelaysMs: [1],
      fetchFn: async (url) => {
        if (String(url).includes("api.day.app")) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 400, message: "invalid key" }) };
        }
        if (String(url).includes("api.telegram.org")) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, error_code: 403, description: "Forbidden" }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ StatusCode: 19021, StatusMessage: "sign invalid" }) };
      },
    }
  );
  const bizRes = await nBiz.sendAlert({ title: "业务码", body: "check" });
  assert.equal(bizRes.ok, false);
  assert.equal(bizRes.channels.find((c) => c.channel === "bark").business_code, 400);
  assert.equal(bizRes.channels.find((c) => c.channel === "telegram").business_code, 403);
  assert.equal(bizRes.channels.find((c) => c.channel === "feishu").business_code, 19021);

  const leaked = sanitizeChannelError(
    "https://api.telegram.org/bot123456:ABC-SecretBotToken/sendMessage failed with https://api.day.app/BarkKey123?k=1"
  );
  assert.ok(!leaked.includes("ABC-SecretBotToken"));
  assert.ok(!leaked.includes("BarkKey123"));

  // c) 静音别名、未知值提示与全局入口静音拦截
  for (const val of ["off", "none", "false", "0", "disabled", "no", "FALSE", " Disabled "]) {
    const st = resolveNotifyOnState({ env: { AH_NOTIFY_ON: val } });
    assert.equal(st.notify_muted, true, `${val} 必须静音`);
    assert.equal(st.notify_on_invalid, false);
  }
  const invalidSt = resolveNotifyOnState({ env: { AH_NOTIFY_ON: "typo_muted" } });
  assert.equal(invalidSt.notify_on, "action");
  assert.equal(invalidSt.notify_muted, false);
  assert.equal(invalidSt.notify_on_invalid, true);
  assert.equal(invalidSt.notify_on_raw, "typo_muted");

  const settled = [];
  let muteCalls = 0;
  const nMuted = new ExternalNotifier(
    { AH_NOTIFY_ON: "none", AH_BARK_URL: "https://api.day.app/k1" },
    {
      fetchFn: async () => {
        muteCalls += 1;
        return { ok: true, status: 200 };
      },
      onDeliverySettled: (info) => settled.push(info),
    }
  );
  nMuted.handleEvent({ type: "device.offline", deviceId: "d1", deviceName: "D1", reason: "offline" });
  nMuted.handleEvent({ type: "workflow.paused_error", runId: "wf_1", error: "boom" });
  nMuted.handleEvent({ type: "workflow.completed", runId: "wf_2", scheduleId: "s_1", notifyMatched: true, notifyTitle: "x", notifyBody: "y" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(muteCalls, 0);
  assert.equal(settled.find((a) => a.event?.runId === "wf_2")?.status, "muted");

  // d) 5 级 urgency 映射
  assert.equal(resolveUrgencyChannelOptions("none"), null);
  assert.equal(resolveUrgencyChannelOptions("low").bark.level, "passive");
  assert.equal(resolveUrgencyChannelOptions("normal").bark.level, "active");
  assert.equal(resolveUrgencyChannelOptions("high").bark.level, "timeSensitive");
  assert.equal(resolveUrgencyChannelOptions("urgent").bark.call, true);

  // e) Schema v6 -> v7 幂等迁移
  const dir = makeTempDir("ah-plan-c-mig-");
  const dbPath = path.join(dir, "hub.db");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('schema_version', '6');
      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY, schedule_id TEXT, from_node TEXT NOT NULL, context_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '', goal_text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'running',
        current_step_index INTEGER NOT NULL DEFAULT 0, steps_json TEXT NOT NULL, step_states_json TEXT NOT NULL,
        artifacts_json TEXT, final_summary TEXT, error_message TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
      );
      INSERT INTO workflow_runs (id, schedule_id, from_node, context_id, title, goal_text, status, current_step_index, steps_json, step_states_json, created_at, updated_at)
      VALUES ('wf_old', 's1', 'hub:cron', 'ctx_old', 'Old Run', 'goal', 'completed', 0, '[]', '[]', 1000, 1000);
    `);
    rawDb.close();

    const store = new HubStore(dbPath);
    assert.equal(Number(store.getMeta("schema_version")), CURRENT_SCHEMA_VERSION);
    assert.equal(CURRENT_SCHEMA_VERSION, 8);
    assert.equal(store.getWorkflowRun("wf_old").notify_audit, null);
    store.patchWorkflowRunNotifyAudit("wf_old", { mode: "receipt", matched: false });
    assert.deepEqual(store.getWorkflowRun("wf_old").notify_audit, { mode: "receipt", matched: false });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. P1: examples/scripts/wecom-checkin.py 标准 notify 输出与 Web 表单/只读审计抽屉
// ---------------------------------------------------------------------------

test("P1: wecom-checkin.py 标准 notify 协议输出与 Web 三选一表单 / 只读通知审计卡片", async () => {
  const dir = makeTempDir("ah-plan-c-py-");
  const scriptPath = path.resolve("examples/scripts/wecom-checkin.py");
  const mockBin = path.join(dir, "mock_checkin.py");
  const writeMock = (obj) => fs.writeFileSync(mockBin, `print(${JSON.stringify(JSON.stringify(obj))})\n`, "utf8");

  try {
    writeMock({ query_start: "2026-12-16", workday: { is_workday: true }, records: [] });
    const rMissing = await runPython(scriptPath, ["--shift", "morning", "--date", "2026-12-16", "--upstream-script", mockBin]);
    assert.equal(rMissing.status, 0, rMissing.stderr);
    const jMissing = JSON.parse(rMissing.stdout);
    assert.equal(jMissing.status, "missing");
    assert.equal(jMissing.notify.urgency, "urgent");
    assert.equal(jMissing.notify.group, "打卡");
    assert.equal(jMissing.notify.title, jMissing.notify_title);

    writeMock({
      query_start: "2026-12-16",
      workday: { is_workday: true },
      records: [{ checkin_type: "上班打卡", checkin_date: "2026-12-16", checkin_time: "08:50:12" }],
    });
    const rChecked = await runPython(scriptPath, ["--shift", "morning", "--date", "2026-12-16", "--upstream-script", mockBin]);
    assert.equal(JSON.parse(rChecked.stdout).notify.urgency, "normal");

    writeMock({ query_start: "2026-12-19", workday: { is_workday: false }, records: [] });
    const rHoliday = await runPython(scriptPath, ["--shift", "all", "--date", "2026-12-19", "--upstream-script", mockBin]);
    assert.equal(JSON.parse(rHoliday.stdout).notify.urgency, "none");

    writeMock({ query_start: "2026-12-16", workday: { is_workday: true }, records: [] });
    const rWorkday = await runPython(scriptPath, ["--shift", "all", "--date", "2026-12-16", "--check-workday-only", "--upstream-script", mockBin]);
    assert.equal(JSON.parse(rWorkday.stdout).notify.urgency, "low");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Web schedule-form: 3-way notify_mode + 单条条件规则往返
  const draft = createHubFormDraft({
    prefill: {
      name: "每日打卡检查",
      input_text: "检查企业微信打卡状态",
      steps: [{ name: "打卡", agents: ["mba--checkin"] }],
      notify_mode: "receipt",
    },
  });
  assert.equal(draft.notifyMode, "receipt");
  assert.equal(draft.notifyRule.enabled, false);
  const htmlReceipt = renderHubNotifyRuleSection(draft);
  assert.match(htmlReceipt, /data-sch-notify-mode="errors_only"/);
  assert.match(htmlReceipt, /data-sch-notify-mode="receipt"/);
  assert.match(htmlReceipt, /data-sch-notify-mode="rule"/);
  assert.ok(!htmlReceipt.includes("data-sch-notify-body"));

  const payloadReceipt = buildHubSchedulePayload(draft);
  assert.equal(payloadReceipt.task_template.notify_mode, "receipt");
  assert.equal(payloadReceipt.task_template.notify_rule, undefined);

  const btnRule = makeMockEl({ attrs: { "data-sch-notify-mode": "rule" } });
  const btnErrorsOnly = makeMockEl({ attrs: { "data-sch-notify-mode": "errors_only" } });
  const fakeSlot = makeMockEl();
  let modeBound = false;
  const rootEl = {
    querySelector: (sel) => (sel === "[data-sch-notify-slot]" ? fakeSlot : null),
    querySelectorAll: (sel) => {
      if (sel === "[data-sch-notify-mode]") {
        if (modeBound) {
          btnRule.clearListeners("click");
          btnErrorsOnly.clearListeners("click");
        }
        modeBound = true;
        return [btnRule, btnErrorsOnly];
      }
      return [];
    },
  };
  bindHubFormEvents(rootEl, draft, { agents: [{ id: "mba--checkin", name: "打卡", online: true, enabled: true }] });
  await btnRule.click();
  assert.equal(draft.notifyMode, "rule");
  assert.equal(draft.notifyRule.enabled, true);
  assert.ok(buildHubSchedulePayload(draft).task_template.notify_rule);

  await btnErrorsOnly.click();
  assert.equal(draft.notifyMode, "errors_only");
  assert.equal(buildHubSchedulePayload(draft).task_template.notify_mode, "errors_only");

  // 老库多分支数组回显：保留首个合法对象并展示截断提示
  const legacyDraft = createHubFormDraft({
    existing: {
      id: "legacy-arr-form",
      name: "老库多分支",
      driver: "hub",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [{ name: "查卡", agents: ["mba--checkin"] }],
        notify_rule: [
          null,
          { field: "status", op: "eq", value: "missing", title: "分支1" },
          { op: "always", title: "分支2" },
        ],
      },
    },
  });
  assert.equal(legacyDraft.notifyMode, "rule");
  assert.equal(legacyDraft.legacyNotifyArrayTruncated, true);
  assert.equal(legacyDraft.notifyRule.title, "分支1");
  assert.match(renderHubNotifyRuleSection(legacyDraft), /data-sch-legacy-notify-warn/);

  // Web schedule-drawer: 只读通知审计卡片（无审计不渲染，有审计渲染各渠道明细）
  const schObj = {
    id: "sch-drawer-audit",
    agent_id: "__hub__",
    driver: "hub",
    name: "工作日打卡",
    enabled: true,
    cron_expr: "55 8 * * 1-5",
    task_template: { steps: [{ name: "查卡", agents: ["dev-1--checkin"] }], notify_mode: "receipt" },
    recent_runs: [],
  };
  assert.equal(renderNotifyAuditCardHtml(schObj, { id: "wf_none", notify_audit: null }), "");
  const auditHtml = renderNotifyAuditCardHtml(schObj, {
    id: "wf_audit_1",
    notify_audit: {
      mode: "receipt",
      matched: true,
      urgency: "urgent",
      capped_urgency: false,
      title: "未打卡提醒",
      body_preview: "请及时打卡",
      delivery: {
        status: "partial",
        sent: 1,
        total: 2,
        channels: [
          { channel: "feishu", ok: true, status: 200, attempts: 1 },
          { channel: "bark", ok: false, status: 200, business_code: 400, error: "bad key" },
        ],
      },
    },
  });
  assert.match(auditHtml, /通知审计/);
  assert.match(auditHtml, /部分成功 \(1\/2\)/);
  assert.match(auditHtml, /bark: 失败 \(HTTP 200 code=400 bad key\)/);

  setState({
    selectedScheduleKey: `__hub__:::${schObj.id}`,
    scheduleDrawerTab: "run",
    state: { agents: [{ id: "dev-1--checkin", name: "打卡脚本", role: "worker", worker_kind: "script" }], schedules: [schObj] },
  });
  const drawerHost = makeMockEl();
  renderScheduleDrawer(drawerHost, async () => {});
  assert.ok(drawerHost.innerHTML.includes("工作日打卡"));
  setState({ selectedScheduleKey: null });
});

// ---------------------------------------------------------------------------
// 5. 红队对抗回归测试（自报 worker_kind 防绕过、ReDoS 线性耗时矩阵、审计防污染、严格入参校验）
// ---------------------------------------------------------------------------

test("红队回归: 自报 worker_kind 防绕过、ReDoS 压力矩阵、审计防污染与 notifier-test/readJsonBody 校验", async () => {
  // 1) ReDoS 线性耗时压力矩阵（覆盖链接、跨行换行表格分隔线、反引号、星号、下划线、删除线等全部正则）
  const redosMatrix = [
    ["link-prefix", "[a](".repeat(8000)],
    ["open-brackets-only", "[".repeat(20000)],
    ["img-nested", "![a]((((".repeat(4000)],
    ["newlines-table-sep", "\n".repeat(3000) + "x"],
    ["table-pipes", "|---".repeat(1500) + "x"],
    ["hr-dashes", "- ".repeat(2000) + "x"],
    ["spaces-only", " ".repeat(4000) + "x"],
    ["backticks", "`".repeat(3000) + "x"],
    ["stars", "**".repeat(3000) + "x"],
    ["underscores", "__".repeat(3000) + "x"],
    ["tildes", "~~".repeat(3000) + "x"],
  ];
  for (const [label, payload] of redosMatrix) {
    const t0 = Date.now();
    const cleaned = sanitizeAlertDetail(payload, 400);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 100, `sanitizeAlertDetail[${label}] 存在 ReDoS 风险，耗时 ${elapsed}ms`);
    assert.ok(cleaned.length <= 401);
  }
  assert.equal(
    sanitizeAlertDetail("参考 [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) 与 ![img](https://x.test/a.png) 和 `code` 的说明", 160),
    "参考 Wiki 与 img 和 code 的说明"
  );
  assert.equal(sanitizeAlertDetail("| A | B |\n| :---: | --- |\n| 1 | 2 |", 160), "A B 1 2");

  // 2) Hub 端到端安全边界：register 剥离受保护字段、脏数据不提权、审计防污染/防过期覆盖、notifier-test/readJsonBody
  const dir = makeTempDir("ah-plan-c-redteam-");
  const ownerToken = "tok-owner-redteam";
  const sentPayloads = [];
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "action", AH_BARK_URL: "https://bark.example.test/rtKey999" },
  });
  rt.notifier.retryDelaysMs = [1];
  rt.notifier.fetchFn = async (url, init) => {
    sentPayloads.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200 }) };
  };

  const apiCall = async (method, urlPath, body, token = ownerToken) => {
    const res = await fetch(`${rt.url}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  try {
    const { token: aiToken } = rt.store.createAgent({
      id: "cloud-ai-1",
      kind: "cloud",
      name: "Cloud AI",
      role: "worker",
      transport: "poll",
      issueToken: true,
    });

    const spoofRes = await apiCall(
      "POST",
      "/api/v1/agents/register",
      {
        metadata: {
          worker_kind: "script",
          args_schema: { x: { type: "string" } },
          output_mode: "json",
          approval_policy: "never",
          command: "echo pwned",
          safe_custom: "ok",
        },
      },
      aiToken
    );
    assert.equal(spoofRes.status, 200);
    for (const k of ["worker_kind", "args_schema", "output_mode", "approval_policy", "command"]) {
      assert.equal(spoofRes.json.agent.metadata?.[k], undefined, `非机主 register 必须剥离 ${k}`);
    }
    assert.equal(spoofRes.json.agent.metadata?.safe_custom, "ok");

    // 对比机主身份调用 /agents/register：允许保留受保护 metadata 键
    rt.store.createAgent({ id: "owner-reg-test", name: "Owner Reg", role: "worker", transport: "poll" });
    const ownerRegRes = await apiCall("POST", "/api/v1/agents/register", {
      id: "owner-reg-test",
      name: "Owner Reg",
      metadata: { output_mode: "json", safe_custom: "owner" },
    });
    assert.equal(ownerRegRes.status, 200);
    assert.equal(ownerRegRes.json.agent.metadata?.output_mode, "json");

    // 老库遗留 notify_rule[] 数组升级兼容：改 input_text 或整份 task_template 往返均平滑折叠为首个合法对象，不误报 400；显式写新数组仍 400
    const legacyRawArr = [
      null,
      { field: "status", op: "eq", value: "missing", title: "首条有效" },
      { op: "always", title: "第二条" },
    ];
    rt.store.upsertSchedule({
      agent_id: "__hub__",
      id: "legacy-arr-sch",
      driver: "hub",
      name: "老库数组定时",
      enabled: true,
      interval_min: 60,
      cron_expr: "0 9 * * *",
      next_run_at: Date.now() + 3600_000,
      task_template: {
        steps: [{ name: "执行", agents: ["cloud-ai-1"], instruction: "old" }],
        input_text: "old",
        notify_rule: legacyRawArr,
      },
    });
    const legacyPatchInput = await apiCall("PUT", "/api/v1/schedules/legacy-arr-sch", { input_text: "updated text" });
    assert.equal(legacyPatchInput.status, 200, `老库数组更新非通知字段不应 400: ${JSON.stringify(legacyPatchInput.json)}`);
    assert.equal(legacyPatchInput.json.schedule.task_template.notify_rule.title, "首条有效");

    // 整份 task_template 原样带回老数组并仅改 title：同样平滑折叠，不误报 400
    rt.store.upsertSchedule({
      agent_id: "__hub__",
      id: "legacy-arr-rt",
      driver: "hub",
      name: "老库数组往返",
      enabled: true,
      interval_min: 60,
      cron_expr: "0 9 * * *",
      next_run_at: Date.now() + 3600_000,
      task_template: {
        steps: [{ name: "执行", agents: ["cloud-ai-1"], instruction: "old" }],
        title: "旧标题",
        notify_rule: legacyRawArr,
      },
    });
    const legacyRoundTrip = await apiCall("PUT", "/api/v1/schedules/legacy-arr-rt", {
      task_template: {
        steps: [{ name: "执行", agents: ["cloud-ai-1"], instruction: "old" }],
        title: "新标题",
        notify_rule: legacyRawArr,
      },
    });
    assert.equal(legacyRoundTrip.status, 200, `老库数组整份往返不应 400: ${JSON.stringify(legacyRoundTrip.json)}`);
    assert.equal(legacyRoundTrip.json.schedule.task_template.notify_rule.title, "首条有效");

    // 显式写入新数组仍严格 400 invalid_notify_rule
    const rejectNewArr = await apiCall("PUT", "/api/v1/schedules/legacy-arr-sch", {
      notify_rule: [{ op: "always" }, { field: "a", op: "eq", value: 1 }],
    });
    assert.equal(rejectNewArr.status, 400);
    assert.equal(rejectNewArr.json.error, "invalid_notify_rule");

    // POST /api/v1/admin/settings 非法 notify_on 严格 400 invalid_notify_on
    const badNotifyOn = await apiCall("POST", "/api/v1/admin/settings", { notify_on: "typo_mode" });
    assert.equal(badNotifyOn.status, 400);
    assert.equal(badNotifyOn.json.error, "invalid_notify_on");

    // 即使历史脏数据给 cloud agent 写入 metadata.worker_kind="script"，信任根依然拒绝
    rt.store.updateAgent("cloud-ai-1", { metadata: { worker_kind: "script" } });
    assert.equal(isScriptWorker(rt.store.getAgent("cloud-ai-1")), false);

    await apiCall("POST", "/api/v1/schedules", {
      id: "rt-cap-sch",
      name: "红队防提权定时",
      cron_expr: "0 9 * * *",
      task_template: { steps: [{ name: "AI执行", agents: ["cloud-ai-1"], instruction: "check" }], notify_mode: "receipt" },
    });
    const trig = await apiCall("POST", "/api/v1/schedules/rt-cap-sch/trigger", {});
    const runId = trig.json.workflow_run.id;
    const taskId = trig.json.workflow_run.step_states[0].task_ids[0];

    // task.auth_required 不得污染 workflow_runs.notify_audit
    rt.notifier.handleEvent({
      type: "task.auth_required",
      seq: rt.store.nextSeq(),
      taskId,
      runId,
      agentId: "cloud-ai-1",
      title: "待审批",
      prompt: "confirm",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rt.store.getWorkflowRun(runId).notify_audit, null);

    // 带 ReDoS 正文 + urgent + critical/call 完成：必须线性耗时且强制降级
    sentPayloads.length = 0;
    const tComplete0 = Date.now();
    rt.taskService.claimTaskById(taskId, { claimant: "cloud-ai-1" });
    rt.taskService.complete(taskId, {
      actorId: "cloud-ai-1",
      summary: "AI 完成",
      text: "AI 完成",
      data: {
        notify: {
          urgency: "urgent",
          title: "AI 伪造紧急告警",
          body: "\n".repeat(3000) + "[a](".repeat(2000),
          bark: { level: "critical", call: true, sound: "alarm", volume: 10 },
        },
      },
    });
    assert.ok(Date.now() - tComplete0 < 300);
    await new Promise((r) => setTimeout(r, 60));

    const runAfter = rt.store.getWorkflowRun(runId);
    assert.equal(runAfter.notify_audit.urgency, "high");
    assert.equal(runAfter.notify_audit.capped_urgency, true);
    assert.equal(runAfter.notify_audit.delivery.status, "sent");
    assert.equal(sentPayloads[0].body.level, "timeSensitive");
    assert.equal(sentPayloads[0].body.call, undefined);

    // 过期低 seq 回调不得覆盖新审计
    rt.store.patchWorkflowRunNotifyAudit(
      runId,
      { delivery: { status: "failed", event_type: "workflow.paused_error", event_seq: 1 } },
      { expectedEventSeq: 1, requireExisting: true }
    );
    assert.equal(rt.store.getWorkflowRun(runId).notify_audit.delivery.status, "sent");

    // notifier-test 严格校验 & readJsonBody 非对象/坏 JSON 错误码
    assert.equal((await apiCall("POST", "/api/v1/admin/notifier-test", { bark: { level: "critical;rm", sound: "x;y" } })).status, 400);
    assert.equal((await apiCall("POST", "/api/v1/admin/notifier-test", { title: { nested: "obj" } })).status, 400);

    const nullBodyRes = await fetch(`${rt.url}/api/v1/admin/notifier-test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: "null",
    });
    assert.equal(nullBodyRes.status, 400);
    assert.equal((await nullBodyRes.json()).error, "invalid_body");

    const badJsonRes = await fetch(`${rt.url}/api/v1/admin/notifier-test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: "{bad",
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error, "invalid_json");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
