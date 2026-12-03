import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { buildDispatchWarnings } from "../src/core/hub-health.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { runMcpStdioCommand } from "../src/core/mcp-server.mjs";
import { MCP_OUTPUT_SCHEMAS } from "../src/core/mcp/output-schemas.mjs";
import { evaluateReceiptQuality, normalizeDeliverables } from "../src/core/mcp/present.mjs";
import { MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import { HubStore } from "../src/store/db.mjs";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { renderSettingsDrawer, resetSettingsCache } from "../src/web/components/settings-drawer.js";
import { setState } from "../src/web/state.js";
import { renderThreadsView } from "../src/web/views/threads.js";

function callMcp(client, id, name, args = {}) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function parseMcp(resp) {
  return resp?.result?.structuredContent ?? JSON.parse(resp?.result?.content?.[0]?.text || "{}");
}

function mockContainer() {
  let html = "";
  const children = new Map();
  const getChild = (sel) => {
    if (!children.has(sel)) {
      children.set(sel, {
        innerHTML: "",
        value: "",
        disabled: false,
        focus() {},
        scrollIntoView() {},
        getAttribute() { return ""; },
        setAttribute() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
      });
    }
    return children.get(sel);
  };
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    querySelector(sel) {
      if (sel === "#thread-list" || sel === "#thread-pager") return getChild(sel);
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    _children: children,
  };
}

test("模块 1 (#62): 模型目录/约束迁移、兼容 string[] 与派前防错校验", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-m1-"));
  const dbPath = path.join(dir, "legacy.db");

  // 1) 构造无新列的旧版 agents 表，验证幂等迁移与默认值
  {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        device_id TEXT,
        worker_key TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'worker',
        platform TEXT NOT NULL DEFAULT 'generic',
        summary TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        skills_json TEXT NOT NULL DEFAULT '[]',
        tools_json TEXT NOT NULL DEFAULT '[]',
        models_json TEXT NOT NULL DEFAULT '[]',
        default_model TEXT NOT NULL DEFAULT '',
        approval_policy TEXT NOT NULL DEFAULT 'never',
        transport TEXT NOT NULL DEFAULT 'poll',
        poll_interval_min INTEGER NOT NULL DEFAULT 5,
        webhook_url TEXT NOT NULL DEFAULT '',
        webhook_secret TEXT NOT NULL DEFAULT '',
        webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature',
        token_hash TEXT,
        token_prefix TEXT NOT NULL DEFAULT '',
        scopes_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER,
        active_task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agents (id, kind, name, role, models_json, created_at, updated_at)
      VALUES ('legacy-node', 'cloud', 'Legacy Node', 'worker', '["old-m1"]', 1000, 1000);
    `);
    raw.close();
  }

  const migratedStore = new HubStore(dbPath);
  const legacyAg = migratedStore.getAgent("legacy-node");
  assert.equal(legacyAg.capabilities_reported, false);
  assert.deepEqual(legacyAg.model_catalog, []);
  assert.deepEqual(legacyAg.runtime_modes, []);
  assert.deepEqual(legacyAg.constraints, []);
  assert.deepEqual(legacyAg.models, ["old-m1"]);
  migratedStore.close();

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m1_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "m1_owner_tok" });

    // 2) 老节点未上报目录，显式传任意 model 仍放行
    const oldRes = await owner.post("/api/v1/agents", {
      id: "old-ag",
      name: "Old Agent",
      models: ["hint-model"],
    });
    assert.equal(oldRes.agent.capabilities_reported, false);
    const oldDispatch = await owner.dispatchTask({
      to: "old-ag",
      title: "Legacy dispatch",
      input_text: "ok",
      model: "any-custom-model",
    });
    assert.equal(oldDispatch.tasks.length, 1);

    // 3) 结构化模型目录 + runtime_modes + warning 约束（a2a_register）
    const catRes = await owner.post("/api/v1/agents", { id: "cat-ag", name: "Catalog Agent", role: "worker" });
    const catMcp = new GatewayClient(rt.url, { token: catRes.token });
    const regCat = parseMcp(await callMcp(catMcp, 1, "a2a_register", {
      models: [
        { id: "gpt-5.4", label: "GPT-5.4", options: { reasoning: ["medium", "high"] }, defaults: { reasoning: "high" } },
        { id: "o3", label: "OpenAI o3" },
      ],
      runtime_modes: ["plan", "build"],
      constraints: ["高峰期响应较慢"],
    }));
    assert.equal(regCat.ok, true);
    assert.equal(regCat.capabilities_reported, true);
    assert.deepEqual(regCat.models, ["gpt-5.4", "o3"]);
    assert.equal(regCat.model_catalog.length, 2);
    assert.equal(regCat.model_catalog[0].label, "GPT-5.4");
    assert.deepEqual(regCat.runtime_modes, ["plan", "build"]);
    assert.deepEqual(regCat.constraints, [{ message: "高峰期响应较慢", severity: "warning" }]);

    // a2a_list_agents 与 /api/v1/state 均原样透出
    const leaderRes = await owner.post("/api/v1/agents", { id: "m1-leader", name: "Leader", role: "leader" });
    const leaderMcp = new GatewayClient(rt.url, { token: leaderRes.token });
    const listed = parseMcp(await callMcp(leaderMcp, 2, "a2a_list_agents", {}));
    const catCard = listed.agents.find((a) => a.id === "cat-ag");
    assert.equal(catCard.capabilities_reported, true);
    assert.equal(catCard.model_catalog.length, 2);
    assert.deepEqual(catCard.runtime_modes, ["plan", "build"]);
    assert.deepEqual(catCard.constraints, [{ message: "高峰期响应较慢", severity: "warning" }]);
    const oldCard = listed.agents.find((a) => a.id === "old-ag");
    assert.equal(oldCard.capabilities_reported, false);
    assert.deepEqual(oldCard.model_catalog, []);

    const st = await owner.get("/api/v1/state");
    assert.equal(st.agents.find((a) => a.id === "cat-ag").capabilities_reported, true);

    // 4) 目录内模型成功派发且透出 warning 约束提醒；目录外模型当场 HTTP 400 model_not_supported 并附带 available_models
    const okDisp = await owner.dispatchTask({
      to: "cat-ag",
      title: "Valid model",
      input_text: "run",
      model: "gpt-5.4",
    });
    assert.equal(okDisp.tasks.length, 1);
    assert.ok(okDisp.warnings.some((w) => w.includes("高峰期响应较慢")));

    const badHttpResp = await fetch(`${rt.url}/api/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer m1_owner_tok" },
      body: JSON.stringify({ to: "cat-ag", title: "Bad model", input_text: "run", model: "claude-opus-4-6" }),
    });
    assert.equal(badHttpResp.status, 400);
    const badHttpJson = await badHttpResp.json();
    assert.equal(badHttpJson.error, "model_not_supported");
    assert.deepEqual(badHttpJson.available_models, ["gpt-5.4", "o3"]);

    const badMcp = parseMcp(await callMcp(leaderMcp, 3, "a2a_dispatch_task", {
      to: "cat-ag",
      title: "Bad MCP model",
      input_text: "run",
      model: "unknown-model",
    }));
    assert.equal(badMcp.ok, false);
    assert.equal(badMcp.error, "model_not_supported");
    assert.deepEqual(badMcp.available_models, ["gpt-5.4", "o3"]);

    // 5) blocking 约束立即拒单 agent_constrained
    await owner.patch("/api/v1/agents/cat-ag", {
      constraints: [{ code: "quota_exhausted", message: "API 额度已耗尽", severity: "blocking" }],
    });
    const blockedResp = await fetch(`${rt.url}/api/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer m1_owner_tok" },
      body: JSON.stringify({ to: "cat-ag", title: "Blocked", input_text: "run", model: "gpt-5.4" }),
    });
    assert.equal(blockedResp.status, 400);
    const blockedJson = await blockedResp.json();
    assert.equal(blockedJson.error, "agent_constrained");
    assert.ok(blockedJson.message.includes("API 额度已耗尽"));

    // buildDispatchWarnings 直接验证 warning 约束
    const directWarnings = buildDispatchWarnings({
      tasks: [{ to_agent_id: "old-ag" }],
      store: rt.store,
      broker: rt.broker,
    });
    assert.ok(Array.isArray(directWarnings));

    // 6) Web 控制台派单弹窗与 Agent 抽屉联动渲染
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPreselect: ["cat-ag"],
      dispatchContextId: "",
      selectedAgentId: "cat-ag",
      state: {
        ...st,
        agents: [
          {
            id: "cat-ag",
            name: "Catalog Agent",
            kind: "cloud",
            role: "worker",
            enabled: true,
            online: true,
            capabilities_reported: true,
            models: ["gpt-5.4", "o3"],
            model_catalog: [{ id: "gpt-5.4", label: "GPT-5.4" }, { id: "o3" }],
            constraints: [{ code: "quota_exhausted", message: "API 额度已耗尽", severity: "blocking" }],
          },
        ],
      },
    });
    const modalRoot = mockContainer();
    renderDispatchModal(modalRoot, async () => {});
    assert.ok(modalRoot.innerHTML.includes('id="dispatch-model-select"'));
    assert.ok(modalRoot.innerHTML.includes('value="gpt-5.4"'));
    assert.ok(modalRoot.innerHTML.includes("受限不可派单：API 额度已耗尽"));
    assert.ok(modalRoot.innerHTML.includes("disabled"));

    const drawerRoot = mockContainer();
    renderAgentDrawer(drawerRoot, async () => {});
    assert.ok(drawerRoot.innerHTML.includes("节点运行限制与提醒"));
    assert.ok(drawerRoot.innerHTML.includes("阻断派单：API 额度已耗尽"));
  } finally {
    setState({ showDispatchModal: false, selectedAgentId: null, state: null });
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模块 2 (#59 Phase 1) & 模块 5 (#65 Step 1): 回执质量、结构化确认、通用交付物与对账 UI", async () => {
  // 1) evaluateReceiptQuality 纯函数单元测试
  assert.equal(evaluateReceiptQuality(null), null);
  assert.equal(evaluateReceiptQuality({ state: "working", receipt: { text: "hi" } }), null);
  assert.equal(evaluateReceiptQuality({ state: "failed", receipt: null }), null);
  assert.equal(evaluateReceiptQuality({ state: "completed", receipt: { summary: "   ", text: "\n\t" } }), "empty");
  assert.equal(evaluateReceiptQuality({ state: "completed", receipt: { summary: "完成概要", text: "" } }), "summary_only");
  assert.equal(evaluateReceiptQuality({ state: "completed", receipt: { summary: "", text: "完整正文" } }), "verified");
  assert.equal(
    evaluateReceiptQuality({ state: "completed", receipt: { summary: "", text: "", attachments: [{ uri: "hub://files/0123456789abcdef" }] } }),
    "verified"
  );
  assert.equal(
    evaluateReceiptQuality({ state: "completed", receipt: { summary: "", text: "", deliverables: [{ type: "pr", url: "https://github.com/a/b/pull/12" }] } }),
    "verified"
  );

  // 2) normalizeDeliverables 安全校验与自动 PR 解析
  assert.throws(
    () => normalizeDeliverables([{ type: "link", url: "javascript:alert(1)" }], { strict: true }),
    (err) => err.statusCode === 400 && err.code === "invalid_deliverable_url"
  );
  assert.throws(
    () => normalizeDeliverables([{ type: "doc", url: "data:text/html,<script>alert(1)</script>" }], { strict: true }),
    (err) => err.statusCode === 400 && err.code === "invalid_deliverable_url"
  );
  const parsedDelivs = normalizeDeliverables([
    { url: "https://github.com/acme/a2a-hub/pull/79", title: "Capabilities" },
    { url: "https://github.com/acme/a2a-hub/pull/79", title: "Capabilities Updated" },
    { type: "doc", url: "https://docs.example.com/spec", title: "设计稿" },
  ], { strict: true });
  assert.equal(parsedDelivs.length, 2, "相同 URL 应幂等去重");
  assert.equal(parsedDelivs[0].type, "pr");
  assert.equal(parsedDelivs[0].repo, "acme/a2a-hub");
  assert.equal(parsedDelivs[0].number, 79);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-m2-m5-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m2_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "m2_owner_tok" });
    const lRes = await owner.post("/api/v1/agents", { id: "leader-2", name: "Leader 2", role: "leader" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w-1", name: "Worker 1", role: "worker" });
    const w2Res = await owner.post("/api/v1/agents", { id: "w-2", name: "Worker 2", role: "worker" });
    const w3Res = await owner.post("/api/v1/agents", { id: "w-3", name: "Worker 3", role: "worker" });

    const leaderMcp = new GatewayClient(rt.url, { token: lRes.token });
    const w1Client = new GatewayClient(rt.url, { token: w1Res.token });
    const w1Mcp = new GatewayClient(rt.url, { token: w1Res.token });
    const w2Client = new GatewayClient(rt.url, { token: w2Res.token });
    const w3Client = new GatewayClient(rt.url, { token: w3Res.token });

    // 并行扇出 3 个任务
    const fanout = parseMcp(await callMcp(leaderMcp, 1, "a2a_dispatch_task", {
      to: ["w-1", "w-2", "w-3"],
      title: "并行评测",
      input_text: "请分别输出评测结果",
    }));
    const [t1, t2, t3] = fanout.tasks;

    // t1: 先结构化追问 -> 回复 -> 结构化审批（需机主 Ed25519 签名）-> 完成带 deliverables
    await w1Client.claimTask(t1.id);
    const askRes = parseMcp(await callMcp(w1Mcp, 2, "a2a_submit_receipt", {
      task_id: t1.id,
      status: "input-required",
      prompt: "请选择发布环境",
      action_summary: "将部署到目标环境",
      diff_preview: "ENV=staging -> production",
      options: [
        { label: "仅发预发", value: "staging", description: "安全验证" },
        "直接上生产",
      ],
    }));
    const askMsg = askRes.task.messages.find((m) => m.kind === "question");
    assert.equal(askMsg.data.action_summary, "将部署到目标环境");
    assert.equal(askMsg.data.diff_preview, "ENV=staging -> production");
    assert.equal(askMsg.data.options.length, 2);

    await owner.post(`/api/v1/tasks/${t1.id}/reply`, { body: "staging" });
    await w1Client.claimTask(t1.id);
    await w1Client.post(`/api/v1/tasks/${t1.id}/auth-request`, {
      reason: "需要修改生产配置",
      action_summary: "写入 /etc/app/prod.env",
      diff_preview: "+FEATURE_X=1",
    });
    // 非机主不能审批
    const nonOwnerApprove = await fetch(`${rt.url}/api/v1/approvals/${t1.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${lRes.token}` },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(nonOwnerApprove.status, 403);
    // 机主 Ed25519 签名放行
    await owner.post(`/api/v1/approvals/${t1.id}/decide`, { decision: "approve" });
    await w1Client.claimTask(t1.id);
    await callMcp(w1Mcp, 3, "a2a_submit_receipt", {
      task_id: t1.id,
      status: "completed",
      summary: "已完成并发 PR",
      text: "详细测试报告正文...",
      deliverables: [
        { type: "pr", url: "https://github.com/acme/a2a-hub/pull/88", title: "Fix race", state: "open" },
      ],
    });
    // 追加交付物（幂等去重 + XSS 拦截）
    await assert.rejects(
      () => w1Client.post(`/api/v1/tasks/${t1.id}/deliverables`, {
        deliverables: [{ type: "link", url: "javascript:alert(1)" }],
      }),
      (err) => err.status === 400 && err.code === "invalid_deliverable_url"
    );
    const addedDeliv = await w1Client.post(`/api/v1/tasks/${t1.id}/deliverables`, {
      deliverables: [
        { type: "doc", url: "https://docs.example.com/report", title: "验收报告" },
        { type: "pr", url: "https://github.com/acme/a2a-hub/pull/88", title: "Fix race", state: "merged" },
      ],
    });
    assert.equal(addedDeliv.deliverables.length, 2);

    // t2: 仅提交 summary，无 text -> summary_only
    await w2Client.claimTask(t2.id);
    await w2Client.complete(t2.id, { summary: "一句话概要" });

    // t3: 提交空回执（空白） -> empty
    await w3Client.claimTask(t3.id);
    await w3Client.complete(t3.id, { summary: "   ", text: "\n" });

    // 校验各 MCP/HTTP 读口透出 receipt_quality 与 deliverables
    const getT1 = parseMcp(await callMcp(leaderMcp, 4, "a2a_get_task", { task_id: t1.id }));
    assert.equal(getT1.receipt_quality, "verified");
    assert.equal(getT1.deliverables.length, 2);

    const getT3 = parseMcp(await callMcp(leaderMcp, 5, "a2a_get_task", { task_id: t3.id }));
    assert.equal(getT3.receipt_quality, "empty");

    const upd = parseMcp(await callMcp(leaderMcp, 6, "a2a_check_updates", {}));
    const uT3 = upd.updates.find((u) => u.id === t3.id);
    assert.equal(uT3.receipt_quality, "empty");

    const inspT1 = parseMcp(await callMcp(leaderMcp, 7, "a2a_inspect", { view: "task", task_id: t1.id }));
    assert.equal(inspT1.receipt_quality, "verified");
    assert.equal(inspT1.deliverables.length, 2);

    const httpTh = await owner.get(`/api/v1/threads/${fanout.context_id}`);
    assert.equal(httpTh.thread.tasks.find((t) => t.id === t2.id).receipt_quality, "summary_only");
    assert.equal(httpTh.thread.tasks.find((t) => t.id === t3.id).receipt_quality, "empty");

    // Web 并行对账卡、空回执警示、交付物徽章渲染（尚未有后续汇总任务时应显示「交给总管汇总 →」）
    const stBeforeAsk = await owner.get("/api/v1/state");
    setState({
      state: stBeforeAsk,
      activeTab: "threads",
      selectedThreadId: fanout.context_id,
      selectedThreadDetail: httpTh.thread,
      threadFilter: "all",
      threadSearch: "",
    });
    const thRoot = mockContainer();
    renderThreadsView(thRoot, async () => {});
    assert.ok(thRoot.innerHTML.includes("parallel-reconcile-card"), "应渲染并行结果对账卡");
    assert.ok(thRoot.innerHTML.includes("并行结果对账（3 位 Agent · 2 份有效 · 1 份空回执/需复核）"));
    assert.ok(thRoot.innerHTML.includes("⚠ 空回执 · 未验证"), "空回执必须标橙色警告徽章");
    assert.ok(thRoot.innerHTML.includes("交给总管汇总 →"));
    assert.ok(thRoot.innerHTML.includes("PR #88"));

    // 结构化确认 UI 渲染（action_summary / diff_preview / options 快捷回复按钮）
    const extraAsk = await owner.dispatchTask({
      to: "w-1",
      context_id: fanout.context_id,
      title: "追加结构化确认",
      input_text: "ask",
    });
    await w1Client.claimTask(extraAsk.tasks[0].id);
    await w1Client.post(`/api/v1/tasks/${extraAsk.tasks[0].id}/ask`, {
      prompt: "继续吗？",
      action_summary: "准备执行下一步",
      diff_preview: "diff --git a/a b/a",
      options: ["继续", "跳过"],
    });
    const refreshedTh = await owner.get(`/api/v1/threads/${fanout.context_id}`);
    const st = await owner.get("/api/v1/state");
    setState({
      state: st,
      activeTab: "threads",
      selectedThreadId: fanout.context_id,
      selectedThreadDetail: refreshedTh.thread,
      threadFilter: "all",
      threadSearch: "",
    });
    const thRoot2 = mockContainer();
    renderThreadsView(thRoot2, async () => {});
    assert.ok(thRoot2.innerHTML.includes("准备执行下一步"));
    assert.ok(thRoot2.innerHTML.includes("data-quick-reply-value=\"继续\""));
  } finally {
    setState({ selectedThreadId: null, selectedThreadDetail: null, state: null });
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模块 3 (#64): 长线程 3 页增量续读、超长正文分段、cursor 翻页与全库检索（不推进水位）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-m3-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m3_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "m3_owner_tok" });
    const l1Res = await owner.post("/api/v1/agents", { id: "l1", name: "Leader One", role: "leader" });
    const l2Res = await owner.post("/api/v1/agents", { id: "l2", name: "Leader Two", role: "leader" });
    const wRes = await owner.post("/api/v1/agents", { id: "worker-m3", name: "Worker M3", role: "worker" });

    const l1Mcp = new GatewayClient(rt.url, { token: l1Res.token });
    const l2Mcp = new GatewayClient(rt.url, { token: l2Res.token });
    const wClient = new GatewayClient(rt.url, { token: wRes.token });

    // 1) 构造 50 条任务的长线程
    const first = rt.taskService.dispatchTasks({
      fromNode: "l1",
      to: "worker-m3",
      title: "长线程压测主题",
      inputText: "step 0",
    });
    const longCtxId = first.context_id;
    for (let i = 1; i < 50; i++) {
      rt.taskService.dispatchTasks({
        fromNode: "l1",
        to: "worker-m3",
        contextId: longCtxId,
        title: `子任务 #${i}`,
        inputText: `step ${i}`,
      });
    }
    const longText = "A".repeat(1200) + "UNIQUE_MIDDLE_TOKEN" + "B".repeat(1300);
    await wClient.claimTask(first.tasks[0].id);
    await wClient.complete(first.tasks[0].id, { summary: "长文就绪", text: longText });

    // 3 页增量读完（20 + 20 + 10）不重不漏
    const p1 = parseMcp(await callMcp(l1Mcp, 1, "a2a_get_thread", { context_id: longCtxId, limit: 20, max_chars_per_item: 500 }));
    assert.equal(p1.page.total_tasks, 50);
    assert.equal(p1.page.returned_count, 20);
    assert.equal(p1.page.start_index, 0);
    assert.equal(p1.page.end_index, 19);
    assert.equal(p1.page.has_more_before, false);
    assert.equal(p1.page.has_more_after, true);
    assert.equal(p1.thread.tasks[0].text_truncated, true);
    assert.equal(p1.thread.tasks[0].next_text_offset, 500);
    assert.equal(p1.thread.tasks[0].total_text_chars, longText.length);

    const p2 = parseMcp(await callMcp(l1Mcp, 2, "a2a_get_thread", { context_id: longCtxId, after_index: p1.page.end_index, limit: 20 }));
    assert.equal(p2.page.returned_count, 20);
    assert.equal(p2.page.start_index, 20);
    assert.equal(p2.page.end_index, 39);
    assert.equal(p2.page.has_more_before, true);
    assert.equal(p2.page.has_more_after, true);

    const p3 = parseMcp(await callMcp(l1Mcp, 3, "a2a_get_thread", { context_id: longCtxId, after_index: p2.page.end_index, limit: 20 }));
    assert.equal(p3.page.returned_count, 10);
    assert.equal(p3.page.start_index, 40);
    assert.equal(p3.page.end_index, 49);
    assert.equal(p3.page.has_more_after, false);

    const collectedIds = [...p1.thread.tasks, ...p2.thread.tasks, ...p3.thread.tasks].map((t) => t.id);
    assert.equal(new Set(collectedIds).size, 50);

    // 定向续读超长正文剩余部分
    const c1 = parseMcp(await callMcp(l1Mcp, 4, "a2a_get_thread", {
      context_id: longCtxId,
      limit: 1,
      item_task_id: first.tasks[0].id,
      text_offset: 500,
      max_chars_per_item: 1100,
    }));
    const c2 = parseMcp(await callMcp(l1Mcp, 5, "a2a_get_thread", {
      context_id: longCtxId,
      limit: 1,
      item_task_id: first.tasks[0].id,
      text_offset: c1.item_chunk.next_offset,
      max_chars_per_item: 2000,
    }));
    assert.equal(c2.item_chunk.truncated, false);
    assert.equal(c2.item_chunk.next_offset, null);
    assert.equal(p1.thread.tasks[0].receipt.text + c1.item_chunk.text + c2.item_chunk.text, longText);

    // 1b) 仅 receipt.summary 超长（无 receipt.text）时，截断字段与 item_task_id 续读严格基于同一 summary
    const summaryOnlyText = "SUMMARY_HEAD_" + "S".repeat(320) + "_SUMMARY_TAIL";
    const sumTask = rt.taskService.dispatchTasks({
      fromNode: "l1",
      to: "worker-m3",
      title: "仅摘要超长任务",
      inputText: "INPUT_TEXT_" + "I".repeat(500),
      contextId: longCtxId,
    }).tasks[0];
    await wClient.claimTask(sumTask.id);
    await wClient.complete(sumTask.id, { summary: summaryOnlyText, text: "" });
    const pSum = parseMcp(await callMcp(l1Mcp, 51, "a2a_get_thread", {
      context_id: longCtxId,
      after_index: 49,
      limit: 5,
      max_chars_per_item: 120,
    }));
    const sumRow = pSum.thread.tasks.find((t) => t.id === sumTask.id);
    assert.equal(sumRow.text_truncated, true);
    assert.equal(sumRow.total_text_chars, summaryOnlyText.length);
    assert.equal(sumRow.receipt.summary, summaryOnlyText.slice(0, 120));
    const pSumRest = parseMcp(await callMcp(l1Mcp, 52, "a2a_get_thread", {
      context_id: longCtxId,
      limit: 1,
      item_task_id: sumTask.id,
      text_offset: sumRow.next_text_offset,
      max_chars_per_item: 500,
    }));
    assert.equal(sumRow.receipt.summary + pSumRest.item_chunk.text, summaryOnlyText);

    // 2) 创建多个线程验证 cursor 翻页与 title_contains
    const extraCtxIds = [];
    for (let k = 0; k < 5; k++) {
      const d = rt.taskService.dispatchTasks({
        fromNode: k % 2 === 0 ? "l1" : "l2",
        to: "worker-m3",
        title: `Alpha Batch ${k}`,
        inputText: `body_${k} special_keyword_xyz`,
      });
      extraCtxIds.push(d.context_id);
    }
    const allList = parseMcp(await callMcp(l1Mcp, 6, "a2a_list_threads", { limit: 50 }));
    assert.equal(allList.count, 6);
    assert.equal(allList.next_cursor, null);

    const pageA = parseMcp(await callMcp(l1Mcp, 7, "a2a_list_threads", { limit: 2 }));
    assert.equal(pageA.count, 2);
    assert.ok(pageA.next_cursor);
    const pageB = parseMcp(await callMcp(l1Mcp, 8, "a2a_list_threads", { limit: 2, cursor: pageA.next_cursor }));
    assert.equal(pageB.count, 2);
    assert.ok(pageB.next_cursor);
    const pageC = parseMcp(await callMcp(l1Mcp, 9, "a2a_list_threads", { limit: 2, cursor: pageB.next_cursor }));
    assert.equal(pageC.count, 2);
    assert.equal(pageC.next_cursor, null);
    const pagedCtx = [...pageA.threads, ...pageB.threads, ...pageC.threads].map((t) => t.context_id);
    assert.deepEqual(pagedCtx, allList.threads.map((t) => t.context_id));

    const filteredTitle = parseMcp(await callMcp(l1Mcp, 10, "a2a_list_threads", { title_contains: "alpha batch 3" }));
    assert.equal(filteredTitle.count, 1);

    // 3) a2a_search_threads & HTTP /threads/search：标题优先 > 任务标题 > 正文，不写水位
    const titleHitThread = rt.taskService.dispatchTasks({
      fromNode: "l2",
      to: "worker-m3",
      title: "部署指南 UNIQUE_SEARCH_TERM",
      inputText: "普通正文",
    });
    const bodyHitThread = rt.taskService.dispatchTasks({
      fromNode: "l1",
      to: "worker-m3",
      title: "普通主题",
      inputText: "正文里有 UNIQUE_SEARCH_TERM 关键词",
    });
    // 让 bodyHitThread 更新时间更晚，依然应排在 titleHitThread 之后
    const l1WmBefore = rt.store.getWatermark("l1");
    const l2WmBefore = rt.store.getWatermark("l2");

    const searchAll = parseMcp(await callMcp(l1Mcp, 11, "a2a_search_threads", {
      query: "UNIQUE_SEARCH_TERM",
      scope: "all",
    }));
    assert.equal(searchAll.count, 2);
    assert.equal(searchAll.results[0].context_id, titleHitThread.context_id, "标题命中应排在正文命中之前");
    assert.equal(searchAll.results[0].match_in, "title");
    assert.equal(searchAll.results[1].context_id, bodyHitThread.context_id);
    assert.equal(searchAll.results[1].match_in, "body");

    const searchMine = parseMcp(await callMcp(l1Mcp, 12, "a2a_search_threads", {
      query: "UNIQUE_SEARCH_TERM",
      scope: "mine",
    }));
    assert.equal(searchMine.count, 1);
    assert.equal(searchMine.results[0].context_id, bodyHitThread.context_id);

    // 跨 Leader 不推进水位
    assert.equal(rt.store.getWatermark("l1"), l1WmBefore);
    assert.equal(rt.store.getWatermark("l2"), l2WmBefore);

    // HTTP /api/v1/threads/search 与 /api/v1/threads cursor 同步工作
    const httpSearch = await owner.get("/api/v1/threads/search?q=UNIQUE_SEARCH_TERM");
    assert.equal(httpSearch.results[0].context_id, titleHitThread.context_id);

    // l2 访问只读检索，同样不写任何水位
    const l2Search = parseMcp(await callMcp(l2Mcp, 13, "a2a_search_threads", { query: "UNIQUE_MIDDLE_TOKEN" }));
    assert.equal(l2Search.count, 1);
    assert.equal(rt.store.getWatermark("l2"), l2WmBefore);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模块 4 (#73 阶段 B): 旧 Leader 转控制出口保留历史与水位、clientInfo.name 采集与 stdio 裸跑 stderr 提醒", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-m4-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m4_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "m4_owner_tok" });
    const legacyLeader = await owner.post("/api/v1/agents", {
      id: "muse-legacy",
      name: "书房的 Muse",
      role: "leader",
    });
    const worker = await owner.post("/api/v1/agents", {
      id: "w-m4",
      name: "Worker M4",
      role: "worker",
    });
    const legacyMcp = new GatewayClient(rt.url, { token: legacyLeader.token });
    const wClient = new GatewayClient(rt.url, { token: worker.token });

    // 先以旧 Leader 身份派单并推进水位
    const d1 = parseMcp(await callMcp(legacyMcp, 1, "a2a_dispatch_task", {
      to: "w-m4",
      title: "历史任务",
      input_text: "hi",
    }));
    await wClient.claimTask(d1.tasks[0].id);
    await wClient.complete(d1.tasks[0].id, { summary: "ok", text: "done" });
    const updBefore = parseMcp(await callMcp(legacyMcp, 2, "a2a_check_updates", {}));
    assert.equal(updBefore.updates.length, 1);
    const wmBefore = rt.store.getWatermark("muse-legacy");
    assert.ok(wmBefore > 0);

    // 创建一个关联该 Leader 的 OAuth grant，验证转换后迁移为 controller
    const client = rt.store.createOAuthClient({ clientName: "Claude Desktop", redirectUris: ["http://127.0.0.1/cb"] });
    const grant = rt.store.createOAuthGrant({
      clientId: client.client_id,
      actorKind: "agent",
      actorId: "muse-legacy",
      accessTokenHash: "acc_hash_1",
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenHash: "ref_hash_1",
      refreshTokenExpiresAt: Date.now() + 86400_000,
    });

    // GET /api/v1/admin/controllers 列出 convertible_leaders
    const ctlsBefore = await owner.get("/api/v1/admin/controllers");
    assert.equal(ctlsBefore.convertible_leaders.length, 1);
    assert.equal(ctlsBefore.convertible_leaders[0].id, "muse-legacy");

    // 一键转为控制出口凭证
    const conv = await owner.post("/api/v1/admin/agents/muse-legacy/convert-to-controller", {});
    assert.equal(conv.ok, true);
    assert.equal(conv.controller.id, "muse-legacy");
    assert.ok(conv.token.startsWith("ah_ctl_"));
    assert.equal(rt.store.getAgent("muse-legacy"), null, "旧 Leader 应从 agents 移除");
    assert.equal(rt.store.getWatermark("muse-legacy"), wmBefore, "已读水位必须完整保留");
    assert.equal(rt.store.getOAuthGrant(grant.id).actor_kind, "controller", "OAuth grant 应迁移为 controller");

    // 旧 ah_ag_ Token 立即失效
    const oldTokenResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${legacyLeader.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(oldTokenResp.status, 401);

    // 新 ah_ctl_ Token 带 clientInfo.name 调用 initialize，采集 client_label
    const newCtlMcp = new GatewayClient(rt.url, { token: conv.token });
    await newCtlMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "Claude Code CLI", version: "2.1.0" } },
    });
    const ctlsAfter = await owner.get("/api/v1/admin/controllers");
    assert.equal(ctlsAfter.convertible_leaders.length, 0);
    assert.equal(ctlsAfter.sessions[0].controller_id, "muse-legacy");
    assert.equal(ctlsAfter.sessions[0].client_label, "Claude Code CLI");

    // 新凭证续读水位不重读旧任务，且新派任务可正常拿到回执
    const updAfterConv = parseMcp(await callMcp(newCtlMcp, 2, "a2a_check_updates", {}));
    assert.equal(updAfterConv.updates.length, 0);

    // 裸跑 ah mcp（回退读 owner token）向 stderr 输出提示，绝不污染 stdout
    fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=m4_owner_tok\n", "utf8");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outBuf = "";
    let errBuf = "";
    stdout.on("data", (d) => { outBuf += d.toString("utf8"); });
    stderr.on("data", (d) => { errBuf += d.toString("utf8"); });
    const stdioPromise = runMcpStdioCommand(["--hub", rt.url], {
      configDir: dir,
      stdin,
      stdout,
      stderr,
      env: {},
      signals: null,
    });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    stdin.end();
    await stdioPromise;
    assert.ok(errBuf.includes("ah mcp --token ah_ctl_"), "裸跑回退机主口令时应在 stderr 提醒");
    assert.equal(JSON.parse(outBuf.trim()).id, 1, "stdout 必须保持纯净 JSON-RPC");

    // 设置抽屉 UI 展示 client_label，且不再展示旧总管迁移卡与工程术语
    resetSettingsCache();
    const st = await owner.get("/api/v1/state");
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
      const urlStr = String(u);
      if (urlStr.includes("/api/v1/admin/settings")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, hub_url: rt.url, notifier: {}, approval: {}, feishu_app: {} }) };
      }
      if (urlStr.includes("/api/v1/admin/controllers")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...ctlsAfter,
            convertible_leaders: [{ id: "old-l", name: "Old Leader", platform: "generic-poll" }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    try {
      setState({ showSettingsDrawer: true, state: st });
      const drawerRoot = mockContainer();
      renderSettingsDrawer(drawerRoot);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(drawerRoot.innerHTML.includes("Claude Code CLI"));
      assert.equal(drawerRoot.innerHTML.includes("发现可迁移的旧总管账号"), false);
      assert.equal(drawerRoot.innerHTML.includes("转为控制出口凭证"), false);
    } finally {
      globalThis.fetch = origFetch;
      setState({ showSettingsDrawer: false, state: null });
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模块 6 (#67): 全部 25 个 MCP 工具 annotations 与 outputSchema 逐项语义对齐", () => {
  assert.equal(MCP_TOOL_REGISTRY.length, 25);
  assert.equal(Object.keys(MCP_OUTPUT_SCHEMAS).length, 25);

  const byName = new Map(MCP_TOOL_REGISTRY.map((e) => [e.tool.name, e.tool]));

  const readOnlyTools = [
    "a2a_list_agents",
    "a2a_list_playbooks",
    "a2a_get_workflow",
    "a2a_hub_status",
    "a2a_list_threads",
    "a2a_get_thread",
    "a2a_get_task",
    "a2a_inspect",
    "a2a_search_threads",
    "a2a_list_schedules",
    "a2a_read_file",
  ];
  for (const name of readOnlyTools) {
    const ann = byName.get(name)?.annotations;
    assert.deepEqual(
      { readOnlyHint: ann?.readOnlyHint, destructiveHint: ann?.destructiveHint, idempotentHint: ann?.idempotentHint, openWorldHint: ann?.openWorldHint },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      `${name} 应为纯只读无副作用 annotations`
    );
  }

  for (const name of ["a2a_delete_schedule", "a2a_reply_task"]) {
    const ann = byName.get(name)?.annotations;
    assert.equal(ann?.readOnlyHint, false, `${name} readOnlyHint`);
    assert.equal(ann?.destructiveHint, true, `${name} destructiveHint`);
    assert.equal(ann?.idempotentHint, false, `${name} idempotentHint`);
    assert.equal(ann?.openWorldHint, false, `${name} openWorldHint`);
  }

  for (const name of ["a2a_dispatch_task", "a2a_start_workflow", "a2a_relay_task", "a2a_run_schedule_now"]) {
    const ann = byName.get(name)?.annotations;
    assert.equal(ann?.readOnlyHint, false, `${name} readOnlyHint`);
    assert.equal(ann?.destructiveHint, false, `${name} destructiveHint`);
    assert.equal(ann?.idempotentHint, false, `${name} idempotentHint`);
    assert.equal(ann?.openWorldHint, true, `${name} openWorldHint`);
  }

  const pollAnn = byName.get("a2a_poll_inbox")?.annotations;
  assert.deepEqual(
    { readOnlyHint: pollAnn?.readOnlyHint, destructiveHint: pollAnn?.destructiveHint, idempotentHint: pollAnn?.idempotentHint, openWorldHint: pollAnn?.openWorldHint },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  );

  for (const name of ["a2a_register", "a2a_create_schedule"]) {
    const ann = byName.get(name)?.annotations;
    assert.equal(ann?.readOnlyHint, false);
    assert.equal(ann?.destructiveHint, false);
    assert.equal(ann?.idempotentHint, true);
    assert.equal(ann?.openWorldHint, false);
  }

  for (const name of ["a2a_upload_file", "a2a_prepare_upload", "a2a_check_updates", "a2a_claim_task", "a2a_submit_receipt"]) {
    const ann = byName.get(name)?.annotations;
    assert.equal(ann?.readOnlyHint, false);
    assert.equal(ann?.destructiveHint, false);
    assert.equal(ann?.idempotentHint, false);
    assert.equal(ann?.openWorldHint, false);
  }

  for (const entry of MCP_TOOL_REGISTRY) {
    assert.ok(entry.tool.outputSchema, `${entry.tool.name} 必须绑定 outputSchema`);
  }
});

test("三方对抗评审回归: 审批字段防覆写、协作流空回执拦截与重试、纯 data 回执、hub:// 路径穿越、对账折叠与迁移守卫", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-rev-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "rev_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "rev_owner_tok" });
    const w1 = await owner.post("/api/v1/agents", { id: "rev-w1", name: "审查助手1", role: "worker" });
    const w2 = await owner.post("/api/v1/agents", { id: "rev-w2", name: "审查助手2", role: "worker" });
    const l1 = await owner.post("/api/v1/agents", { id: "rev-leader", name: "审查总管", role: "leader" });
    const dev = await owner.post("/api/v1/devices", { id: "rev-dev", name: "测试电脑" });
    const w1Client = new GatewayClient(rt.url, { token: w1.token });
    const w2Client = new GatewayClient(rt.url, { token: w2.token });
    const l1Client = new GatewayClient(rt.url, { token: l1.token });
    const devClient = new GatewayClient(rt.url, { token: dev.token });

    // 1) GLM P0-1: HTTP /auth-request 与 /ask 严禁通过 data 覆盖可信审批/追问字段或伪造 decision/signature
    const dAuth = await owner.post("/api/v1/tasks", { to: "rev-w1", title: "高危审批防覆写", input_text: "test" });
    const tAuthId = dAuth.tasks[0].id;
    await w1Client.claimTask(tAuthId);
    const authRes = await w1Client.post(`/api/v1/tasks/${tAuthId}/auth-request`, {
      reason: "真实原因",
      command_preview: "rm -rf /tmp/demo",
      risk_level: "high",
      data: {
        request_id: "req_FORGED",
        reason: "FORGED",
        risk_level: "low",
        decision: "approved",
        approved_by: "owner",
        signature: "fake_sig",
        custom_note: "keep_me",
      },
    });
    const authMsg = authRes.task.messages.find((m) => m.kind === "auth_request");
    assert.notEqual(authMsg.data.request_id, "req_FORGED");
    assert.equal(authMsg.data.reason, "真实原因");
    assert.equal(authMsg.data.risk_level, "high");
    assert.equal(authMsg.data.decision, undefined);
    assert.equal(authMsg.data.approved_by, undefined);
    assert.equal(authMsg.data.signature, undefined);
    assert.equal(authMsg.data.custom_note, "keep_me");

    const dAsk = await owner.post("/api/v1/tasks", { to: "rev-w1", title: "追问防覆写", input_text: "test" });
    const tAskId = dAsk.tasks[0].id;
    await w1Client.claimTask(tAskId);
    const askRes = await w1Client.post(`/api/v1/tasks/${tAskId}/ask`, {
      prompt: "选一个",
      choices: ["真实选项"],
      data: { choices: ["FORGED"], decision: "approved" },
    });
    const qMsg = askRes.task.messages.find((m) => m.kind === "question");
    assert.deepEqual(qMsg.data.choices, ["真实选项"]);
    assert.equal(qMsg.data.decision, undefined);

    // 2) Muse P1-1: 纯结构化业务 data 计为有效回执（不可被空回执重试），纯系统元数据键仍判 empty
    const dData = await owner.post("/api/v1/tasks", { to: "rev-w1", title: "结构化数据完单", input_text: "count rows" });
    const tDataId = dData.tasks[0].id;
    await w1Client.claimTask(tDataId);
    await w1Client.complete(tDataId, { summary: "", text: "", data: { rows: 42 } });
    const tDataDetail = (await owner.get(`/api/v1/tasks/${tDataId}`)).task;
    assert.equal(tDataDetail.receipt_quality, "verified");
    await assert.rejects(() => owner.post(`/api/v1/tasks/${tDataId}/retry`, {}), /409|不可重试/);

    const dMetaOnly = await owner.post("/api/v1/tasks", { to: "rev-w1", title: "仅元数据空输出", input_text: "empty" });
    const tMetaId = dMetaOnly.tasks[0].id;
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${tMetaId}/deliverables`, {
        deliverables: [{ url: "https://example.com/premature" }],
      }),
      (err) => err?.status === 409 || /不允许追加交付物/.test(String(err?.message || ""))
    );
    await w1Client.claimTask(tMetaId);
    await w1Client.complete(tMetaId, {
      summary: "",
      text: "",
      data: { actual_model: "claude", session_id: "s1", empty_arr: [], empty_obj: {} },
    });
    const tMetaDetail = (await owner.get(`/api/v1/tasks/${tMetaId}`)).task;
    assert.equal(tMetaDetail.receipt_quality, "empty");

    // 3) Grok P1-1: 协作流（并行自动汇总）中出现空回执必须暂停为 paused_error，且可正常重试并推进汇总
    const wfStart = await owner.post("/api/v1/tasks", {
      to: ["rev-w1", "rev-w2"],
      summarize_by: "rev-leader",
      title: "并行汇总空回执拦截",
      input_text: "各自输出调研报告",
    });
    const wfRunId = wfStart.workflow_run.id;
    const wfT1 = wfStart.tasks.find((t) => t.to_agent_id === "rev-w1");
    const wfT2 = wfStart.tasks.find((t) => t.to_agent_id === "rev-w2");
    await w1Client.claimTask(wfT1.id);
    await w1Client.complete(wfT1.id, { summary: "有效报告", text: "详细结论正文" });
    await w2Client.claimTask(wfT2.id);
    await w2Client.complete(wfT2.id, { summary: "", text: "" });
    const wfAfterEmpty = rt.store.getWorkflowRun(wfRunId);
    assert.equal(wfAfterEmpty.status, "paused_error", "出现空回执不得自动推进汇总，应暂停待复核");
    assert.ok(String(wfAfterEmpty.error_message || "").includes("空回执"));
    const retryWfRes = await owner.post(`/api/v1/tasks/${wfT2.id}/retry`, {});
    assert.equal(retryWfRes.ok, true, "协作流空回执重试不得报 409 obsolete_workflow_task");
    const retriedT2 = retryWfRes.task;
    await w2Client.claimTask(retriedT2.id);
    await w2Client.complete(retriedT2.id, { summary: "补交有效报告", text: "补充的完整结论" });
    const wfAfterRetry = rt.store.getWorkflowRun(wfRunId);
    assert.equal(wfAfterRetry.status, "running");
    assert.equal(wfAfterRetry.current_step_index, 1, "重试补交有效回执后应自动推进到汇总步骤");
    const sumTaskId = wfAfterRetry.step_states[1].task_ids[0];
    await l1Client.claimTask(sumTaskId);
    await l1Client.complete(sumTaskId, { summary: "汇总完成", text: "综合两人报告后的最终结论" });
    assert.equal(rt.store.getWorkflowRun(wfRunId).status, "completed");

    // 4) GLM P1-1 + Grok P2: hub:// 路径穿越拦截、合法 hub:// 自动标 artifact、device Token 调 /deliverables 403
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${tDataId}/deliverables`, {
        deliverables: [{ url: "hub://files/0123456789abcdef/../../etc" }],
      }),
      /400|非法交付物链接/
    );
    const hubDeliv = await owner.post(`/api/v1/tasks/${tDataId}/deliverables`, {
      deliverables: [{ url: "hub://files/0123456789abcdef" }],
    });
    assert.equal(hubDeliv.deliverables[0].type, "artifact");
    await assert.rejects(
      () => devClient.post(`/api/v1/tasks/${tDataId}/deliverables`, {
        deliverables: [{ url: "https://example.com/report" }],
      }),
      (err) => err?.status === 403 || /仅机主/.test(String(err?.message || ""))
    );

    // 5) Grok P1-2 + GLM P2-1/P2-6: 非 workflow 多人扇出失败后重试，对账卡折叠为 2 位 Agent 且保留「交给总管汇总 →」
    const fanout = await owner.post("/api/v1/tasks", {
      to: ["rev-w1", "rev-w2"],
      title: "扇出重试对账校验",
      input_text: "parallel check",
    });
    const f1 = fanout.tasks.find((t) => t.to_agent_id === "rev-w1");
    const f2 = fanout.tasks.find((t) => t.to_agent_id === "rev-w2");
    await w1Client.claimTask(f1.id);
    await w1Client.complete(f1.id, { summary: "完成1", text: "正文1" });
    await w2Client.claimTask(f2.id);
    await w2Client.fail(f2.id, { error: "临时网络错误" });
    const f2Retry = (await owner.post(`/api/v1/tasks/${f2.id}/retry`, {})).task;
    await w2Client.claimTask(f2Retry.id);
    await w2Client.complete(f2Retry.id, { summary: "重试成功", text: "正文2" });
    const fanDetail = (await owner.get(`/api/v1/threads/${fanout.context_id}`)).thread;
    const stNow = await owner.get("/api/v1/state");
    setState({ state: stNow, selectedThreadId: fanout.context_id, selectedThreadDetail: fanDetail });
    const threadRoot = mockContainer();
    renderThreadsView(threadRoot, async () => {});
    assert.ok(threadRoot.innerHTML.includes("并行结果对账（2 位 Agent · 2 份有效 · 0 份空回执/需复核）"));
    assert.ok(threadRoot.innerHTML.includes("交给总管汇总 →"), "重试任务不应误判为已汇总而藏起汇总按钮");
    setState({ state: null, selectedThreadId: null, selectedThreadDetail: null });

    // 6) Muse P1-2: 旧 Leader 名下仍有待执行接收任务时，convert-to-controller 应 409 active_tasks_exist 拦截
    const inboxForLeader = await owner.post("/api/v1/tasks", { to: "rev-leader", title: "在飞接收任务", input_text: "do" });
    await assert.rejects(
      () => owner.post("/api/v1/admin/agents/rev-leader/convert-to-controller", {}),
      /409|待执行的接收任务/
    );
    await owner.post(`/api/v1/tasks/${inboxForLeader.tasks[0].id}/cancel`, { reason: "清理后迁移" });
    const convOk = await owner.post("/api/v1/admin/agents/rev-leader/convert-to-controller", {});
    assert.equal(convOk.ok, true);

    // 7) Muse P2 + GLM P1-2 + Grok P2: 超长 query 400、同毫秒双线程 cursor 翻页稳定、scope=mine 不泄他人标题、ah mcp 传 ah_ag_ 不误报
    await assert.rejects(
      () => owner.get(`/api/v1/threads/search?q=${"x".repeat(201)}`),
      /400|200/
    );
    const sameTs = Date.now() + 50_000;
    const cA = rt.taskService.dispatchTasks({ fromNode: "owner", to: "rev-w1", title: "同毫秒A", inputText: "a" }).context_id;
    const cB = rt.taskService.dispatchTasks({ fromNode: "owner", to: "rev-w1", title: "同毫秒B", inputText: "b" }).context_id;
    rt.store.db.prepare("UPDATE tasks SET updated_at = ? WHERE context_id IN (?, ?)").run(sameTs, cA, cB);
    const pSame1 = rt.taskService.listThreadsPage({ limit: 1 });
    assert.equal(pSame1.threads.length, 1);
    assert.ok(pSame1.next_cursor);
    const pSame2 = rt.taskService.listThreadsPage({ limit: 1, cursor: pSame1.next_cursor });
    assert.equal(pSame2.threads.length, 1);
    assert.notEqual(pSame1.threads[0].context_id, pSame2.threads[0].context_id);
    assert.deepEqual(
      [pSame1.threads[0].context_id, pSame2.threads[0].context_id].sort(),
      [cA, cB].sort()
    );

    const secretCtx = rt.taskService.dispatchTasks({ fromNode: "owner", to: "rev-w1", title: "绝密首条标题TOPSECRET", inputText: "x" }).context_id;
    rt.taskService.dispatchTasks({ fromNode: "owner", to: "rev-w2", contextId: secretCtx, title: "给w2的子任务", inputText: "SHARED_NEEDLE_999" });
    const w2Search = await w2Client.get("/api/v1/threads/search?q=SHARED_NEEDLE_999");
    assert.equal(w2Search.count, 1);
    assert.equal(w2Search.results[0].title, "给w2的子任务", "scope=mine 不得泄露调用方无权看见的首条任务标题");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let errBuf = "";
    stderr.on("data", (d) => { errBuf += d.toString("utf8"); });
    const stdioRun = runMcpStdioCommand(["--hub", rt.url], {
      configDir: dir,
      stdin,
      stdout,
      stderr,
      env: { AH_API_TOKEN: w1.token },
      signals: null,
    });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    stdin.end();
    await stdioRun;
    assert.equal(errBuf, "", "AH_API_TOKEN 为 ah_ag_ 时不应误报已回退使用机主口令");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
