import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { decorateWorkflowRunForOwnerReview } from "../src/core/workflow-review.mjs";
import { queryStatePendingPage } from "../src/server/state-views.mjs";

async function makeHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i244-"));
  const ownerToken = "i244-owner-secret";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  t.after(async () => {
    try { await rt.stop(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const owner = () => new GatewayClient(rt.url, { token: ownerToken });
  const completeTask = (task, { text = "deliverable", summary = "ok" } = {}) => {
    const claim = rt.taskService.claimTaskById(task.id);
    return rt.taskService.complete(task.id, {
      actorId: task.to_agent_id,
      claimToken: claim.claim_token,
      text,
      summary,
    });
  };
  const countBlobs = () => {
    const blobsDir = path.join(dir, "files", "blobs");
    return fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  };
  return { dir, rt, owner, completeTask, countBlobs };
}

function spyStoreSingleLookups(store) {
  const counts = {
    getTask: 0,
    hasTaskApprovalHistory: 0,
    getAgent: 0,
    getDevice: 0,
    listTaskReviewMetaByIds: 0,
    listApprovalHistoryTaskIds: 0,
  };
  const restores = [];
  for (const fn of Object.keys(counts)) {
    const orig = store[fn].bind(store);
    store[fn] = (...args) => {
      counts[fn] += 1;
      return orig(...args);
    };
    restores.push(() => { store[fn] = orig; });
  }
  return {
    counts,
    restore: () => { for (const r of restores) r(); },
    reset: () => { for (const k of Object.keys(counts)) counts[k] = 0; },
  };
}

function spySqlQueries(store) {
  const log = [];
  const origCache = store._stmtCache;
  const origPrepare = store.db.prepare.bind(store.db);

  // 临时隔离语句缓存并仅包裹 db.prepare，确保每条实际执行 SQL 精确计 1 次、零重复计数。
  store._stmtCache = new Map();
  store.db.prepare = (sql) => {
    const compact = String(sql).replace(/\s+/g, " ").trim();
    const statement = origPrepare(sql);
    return new Proxy(statement, {
      get(target, prop) {
        if (prop === "all" || prop === "get" || prop === "run") {
          return (...args) => {
            log.push(compact);
            return target[prop](...args);
          };
        }
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  };

  return {
    log,
    reset: () => { log.length = 0; },
    restore: () => {
      store.db.prepare = origPrepare;
      store._stmtCache = origCache;
    },
  };
}

test("P1-1: 原助手工作区/模型/思考/blocking 漂移时 can_revise 与 /revise 一致且零副作用、仍可确认", async (t) => {
  const h = await makeHub(t);
  const { rt, owner, completeTask, countBlobs } = h;
  rt.store.upsertDevice({ id: "dev-c", name: "DevMac", platform: "darwin" });
  const leader = rt.store.createAgent({ id: "lead-1", name: "Lead", role: "leader" });
  const leadClient = new GatewayClient(rt.url, { token: leader.token });

  // 云端助手：覆盖 workspace / model / default_model / warning vs blocking constraints
  rt.store.createAgent({
    id: "cloud-w",
    name: "CloudW",
    role: "worker",
    workspaces: ["proj-a"],
    model_catalog: [{ id: "m-good", label: "Good" }],
    default_model: "m-good",
  });
  rt.store.createAgent({ id: "editor", name: "Editor", role: "worker" });

  // 1) 长文 + 工作区漂移 -> invalid_workspace，且无孤儿 blob，非机主不泄露 review_ref / revise_block_*
  const sWs = await owner().startWorkflow({
    goal_text: "workspace drift",
    steps: [
      { key: "draft", name: "Draft", agents: ["cloud-w"], model: "m-good", workspace: "proj-a", confirm_after: true },
      { key: "edit", name: "Edit", agents: ["editor"] },
    ],
  });
  completeTask(sWs.tasks[0], { text: "LONG-DRAFT-".repeat(800) });

  // 变更前读面可修改
  const beforeRun = (await owner().getWorkflow(sWs.workflow_run.id)).run;
  assert.equal(beforeRun.step_states[0].can_revise, true);
  const refWs = beforeRun.step_states[0].review_ref;

  // warning 约束不阻断
  rt.store.updateAgent("cloud-w", {
    constraints: [{ code: "slow_hint", severity: "warning", message: "slightly slow" }],
  });
  const warnRun = (await owner().getWorkflow(sWs.workflow_run.id)).run;
  assert.equal(warnRun.step_states[0].can_revise, true);

  // 移除 proj-a 工作区
  rt.store.updateAgent("cloud-w", { workspaces: ["proj-b"] });
  const blobsBefore = countBlobs();
  const stateWs = await owner().get("/api/v1/state");
  const pcWs = stateWs.pending_confirms.find((r) => r.id === sWs.workflow_run.id);
  const runWs = (await owner().getWorkflow(sWs.workflow_run.id)).run;
  const threadWs = (await owner().get(`/api/v1/threads/${sWs.workflow_run.context_id}`)).thread;

  for (const view of [pcWs, runWs, threadWs.workflow_run]) {
    const ss = view.step_states[0];
    assert.equal(ss.review_ref, refWs);
    assert.equal(ss.can_revise, false);
    assert.equal(ss.revise_block_code, "invalid_workspace");
    assert.match(ss.revise_block_reason, /proj-a/);
    assert.match(ss.revise_block_reason, /proj-b/);
  }
  const sLead = await leadClient.startWorkflow({
    goal_text: "leader visibility isolation",
    steps: [{ key: "d", name: "Draft", agents: ["cloud-w"], model: "m-good", workspace: "proj-b", confirm_after: true }],
  });
  completeTask(sLead.tasks[0], { text: "v1" });
  const leadView = (await leadClient.getWorkflow(sLead.workflow_run.id)).run.step_states[0];
  assert.equal(leadView.review_ref, undefined);
  assert.equal(leadView.can_revise, undefined);
  assert.equal(leadView.revise_block_code, undefined);
  assert.equal(leadView.revise_block_reason, undefined);

  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sWs.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refWs,
      feedback: "fix typo",
    }),
    (e) => e.status === 400 && e.code === "invalid_workspace"
  );
  assert.equal(countBlobs(), blobsBefore, "no orphan handoff blob on rejected revise");
  assert.equal(rt.store.listTasks({ run_id: sWs.workflow_run.id }).length, 1, "no extra task dispatched");

  // 仍可确认推进下游
  const confWs = await owner().post(`/api/v1/workflows/runs/${sWs.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: refWs,
  });
  assert.equal(confWs.tasks.length, 1);
  assert.equal(confWs.tasks[0].to_agent_id, "editor");

  // 2) blocking 约束 -> agent_constrained，解除后恢复（同时验证无跨请求缓存）
  rt.store.updateAgent("cloud-w", { workspaces: ["proj-a"], constraints: [] });
  const sBlk = await owner().startWorkflow({
    goal_text: "blocking drift",
    steps: [{ key: "d", name: "Draft", agents: ["cloud-w"], model: "m-good", workspace: "proj-a", confirm_after: true }],
  });
  completeTask(sBlk.tasks[0], { text: "v1" });
  const refBlk = (await owner().getWorkflow(sBlk.workflow_run.id)).run.step_states[0].review_ref;

  rt.store.updateAgent("cloud-w", {
    constraints: [{ code: "quota_blocked", severity: "blocking", message: "quota hit" }],
  });
  const pcBlk = (await owner().get("/api/v1/state")).pending_confirms.find((r) => r.id === sBlk.workflow_run.id);
  assert.equal(pcBlk.step_states[0].can_revise, false);
  assert.equal(pcBlk.step_states[0].revise_block_code, "agent_constrained");
  assert.match(pcBlk.step_states[0].revise_block_reason, /quota_blocked/);
  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sBlk.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refBlk,
      feedback: "retry",
    }),
    (e) => e.status === 400 && e.code === "agent_constrained"
  );
  // 解除约束后立即可改（不滞留旧状态）
  rt.store.updateAgent("cloud-w", { constraints: [] });
  const pcUnblk = (await owner().get("/api/v1/state")).pending_confirms.find((r) => r.id === sBlk.workflow_run.id);
  assert.equal(pcUnblk.step_states[0].can_revise, true);

  // 3) 模型下线（步骤无显式 model，继承 agent.default_model）-> model_not_supported
  const sMod = await owner().startWorkflow({
    goal_text: "model drift",
    steps: [{ key: "d", name: "Draft", agents: ["cloud-w"], confirm_after: true }],
  });
  completeTask(sMod.tasks[0], { text: "v1" });
  const refMod = (await owner().getWorkflow(sMod.workflow_run.id)).run.step_states[0].review_ref;
  rt.store.updateAgent("cloud-w", {
    model_catalog: [{ id: "m-new", label: "New" }],
  });
  const runMod = (await owner().getWorkflow(sMod.workflow_run.id)).run;
  assert.equal(runMod.step_states[0].can_revise, false);
  assert.equal(runMod.step_states[0].revise_block_code, "model_not_supported");
  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sMod.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refMod,
      feedback: "polish",
    }),
    (e) => e.status === 400 && e.code === "model_not_supported"
  );
  const doneMod = await owner().post(`/api/v1/workflows/runs/${sMod.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: refMod,
  });
  assert.equal(doneMod.workflow_run.status, "completed");

  // 4) device-worker 思考等级漂移 -> thinking_not_supported；T3 去掉默认模型 -> thinking_requires_model
  rt.store.createAgent({
    id: "dw-think",
    kind: "device-worker",
    device_id: "dev-c",
    worker_key: "codex",
    platform: "codex",
    name: "CodexW",
    role: "worker",
    capabilities_reported: true,
    model_catalog: [{ id: "o4-mini", thinking_values: [{ id: "low" }, { id: "high" }] }],
    default_model: "o4-mini",
  });
  const sThink = await owner().startWorkflow({
    goal_text: "thinking drift",
    steps: [{ key: "d", name: "Draft", agents: ["dw-think"], model: "o4-mini", thinking_level: "high", confirm_after: true }],
  });
  completeTask(sThink.tasks[0], { text: "v1" });
  const refThink = (await owner().getWorkflow(sThink.workflow_run.id)).run.step_states[0].review_ref;

  rt.store.updateAgent("dw-think", {
    model_catalog: [{ id: "o4-mini", thinking_values: [{ id: "low" }] }],
  });
  const runThink = (await owner().getWorkflow(sThink.workflow_run.id)).run;
  assert.equal(runThink.step_states[0].can_revise, false);
  assert.equal(runThink.step_states[0].revise_block_code, "thinking_not_supported");
  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sThink.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refThink,
      feedback: "deeper",
    }),
    (e) => e.status === 400 && e.code === "thinking_not_supported"
  );
  const doneThink = await owner().post(`/api/v1/workflows/runs/${sThink.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: refThink,
  });
  assert.equal(doneThink.workflow_run.status, "completed");

  rt.store.createAgent({
    id: "dw-t3",
    kind: "device-worker",
    device_id: "dev-c",
    worker_key: "t3",
    platform: "t3",
    name: "T3W",
    role: "worker",
    capabilities_reported: true,
    model_catalog: [{ id: "openai/gpt-5", thinking_values: [{ id: "high" }] }],
    default_model: "openai/gpt-5",
  });
  const sT3 = await owner().startWorkflow({
    goal_text: "t3 thinking requires model",
    steps: [{ key: "d", name: "Draft", agents: ["dw-t3"], thinking_level: "high", confirm_after: true }],
  });
  completeTask(sT3.tasks[0], { text: "v1" });
  const refT3 = (await owner().getWorkflow(sT3.workflow_run.id)).run.step_states[0].review_ref;
  rt.store.updateAgent("dw-t3", { default_model: "" });
  const runT3 = (await owner().getWorkflow(sT3.workflow_run.id)).run;
  assert.equal(runT3.step_states[0].can_revise, false);
  assert.equal(runT3.step_states[0].revise_block_code, "thinking_requires_model");
  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sT3.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refT3,
      feedback: "more detail",
    }),
    (e) => e.status === 400 && e.code === "thinking_requires_model"
  );
  const doneT3 = await owner().post(`/api/v1/workflows/runs/${sT3.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: refT3,
  });
  assert.equal(doneT3.workflow_run.status, "completed");

  // 5) 保留原有暂停/停用设备返回 409 revise_agent_unavailable
  rt.store.updateAgent("cloud-w", { enabled: false });
  const sDis = await owner().startWorkflow({
    goal_text: "disabled check",
    steps: [{ key: "d", name: "Draft", agents: ["editor"], confirm_after: true }],
  });
  completeTask(sDis.tasks[0], { text: "v1" });
  const refDis = (await owner().getWorkflow(sDis.workflow_run.id)).run.step_states[0].review_ref;
  rt.store.updateAgent("editor", { enabled: false });
  const runDis = (await owner().getWorkflow(sDis.workflow_run.id)).run;
  assert.equal(runDis.step_states[0].can_revise, false);
  assert.equal(runDis.step_states[0].revise_block_code, "revise_agent_unavailable");
  await assert.rejects(
    owner().post(`/api/v1/workflows/runs/${sDis.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: refDis,
      feedback: "x",
    }),
    (e) => e.status === 409 && e.code === "revise_agent_unavailable"
  );
});

test("P1-3: 首页 pending_confirms 批量预取消除 N+1、查询数不随卡片逐条增长、不漏审批历史且不泄露敏感字段", async (t) => {
  const h = await makeHub(t);
  const { rt, owner, completeTask } = h;
  rt.store.upsertDevice({ id: "dev-p", name: "PerfMac", platform: "darwin" });
  rt.store.createAgent({ id: "wp", name: "PerfW", role: "worker", device_id: "dev-p" });

  const createThreeRoundRun = async (idx, { secretNote = "", injectRound1AuthMsg = false, injectRound1RequireApproval = false } = {}) => {
    const s = await owner().startWorkflow({
      goal_text: `perf-${idx}`,
      steps: [{
        key: "s0",
        name: "Draft",
        agents: ["wp"],
        confirm_after: true,
        ...(secretNote ? { params: { secret_note: secretNote } } : {}),
      }],
    });
    if (secretNote) {
      rt.store.db.prepare("UPDATE tasks SET input_text = ? WHERE id = ?").run(secretNote, s.tasks[0].id);
    }
    const round1TaskId = s.tasks[0].id;
    completeTask(s.tasks[0], { text: `r1-${idx}` });
    for (let r = 2; r <= 3; r++) {
      const ref = (await owner().getWorkflow(s.workflow_run.id)).run.step_states[0].review_ref;
      const rev = await owner().post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
        step_index: 0,
        review_ref: ref,
        feedback: `fb-${r}`,
      });
      completeTask(rev.tasks[0], { text: `r${r}-${idx}` });
    }
    // 轮次建完后再把第 1 轮标记为历史审批，确保第 3 轮本身无标记时批量校验仍能命中第 1 轮。
    if (injectRound1AuthMsg) {
      rt.store.appendMessage({
        task_id: round1TaskId,
        context_id: s.workflow_run.context_id,
        from_node: "wp",
        kind: "auth_request",
        body: "need approval",
      });
    }
    if (injectRound1RequireApproval) {
      rt.store.db.prepare(
        "UPDATE tasks SET params_json = json_set(COALESCE(params_json, '{}'), '$.require_approval', json('true')) WHERE id = ?"
      ).run(round1TaskId);
    }
    return s.workflow_run.id;
  };

  // 先构造 5 条 3 轮待确认（其中 1 条第 1 轮有审批消息、1 条第 1 轮有 require_approval、1 条带敏感标记）
  const secretMarker = "TOP_SECRET_MARKER_DO_NOT_LEAK_244";
  const authMsgRunId = await createThreeRoundRun(0, { injectRound1AuthMsg: true });
  const reqAppRunId = await createThreeRoundRun(1, { injectRound1RequireApproval: true });
  const secretRunId = await createThreeRoundRun(2, { secretNote: secretMarker });
  await createThreeRoundRun(3);
  await createThreeRoundRun(4);

  const measureState = async (expectedCount) => {
    const fnSpy = spyStoreSingleLookups(rt.store);
    const sqlSpy = spySqlQueries(rt.store);
    let state;
    try {
      state = await owner().get("/api/v1/state");
    } finally {
      sqlSpy.restore();
      fnSpy.restore();
    }
    assert.equal(state.pending_confirms.length, expectedCount);
    const reviewMetaBatchQueries = sqlSpy.log.filter((q) => q.includes("AS require_approval")).length;
    const approvalBatchQueries = sqlSpy.log.filter((q) => q.includes("SELECT DISTINCT task_id FROM messages")).length;
    const previewBatchQueries = sqlSpy.log.filter((q) => q.includes("receipt_json, error_message, attachments_json FROM tasks WHERE id IN")).length;
    return {
      state,
      fnCounts: fnSpy.counts,
      reviewMetaBatchQueries,
      approvalBatchQueries,
      previewBatchQueries,
      totalSql: sqlSpy.log.length,
    };
  };

  const m5 = await measureState(5);
  assert.deepEqual(
    {
      getTask: m5.fnCounts.getTask,
      hasTaskApprovalHistory: m5.fnCounts.hasTaskApprovalHistory,
      getAgent: m5.fnCounts.getAgent,
      getDevice: m5.fnCounts.getDevice,
    },
    { getTask: 0, hasTaskApprovalHistory: 0, getAgent: 0, getDevice: 0 }
  );
  assert.equal(m5.previewBatchQueries, 1);
  assert.equal(m5.reviewMetaBatchQueries, 1);
  assert.equal(m5.approvalBatchQueries, 1);

  // 校验第 1 轮历史审批拦截精准生效，且无敏感字段泄露
  const authMsgPc = m5.state.pending_confirms.find((r) => r.id === authMsgRunId);
  const reqAppPc = m5.state.pending_confirms.find((r) => r.id === reqAppRunId);
  const secretPc = m5.state.pending_confirms.find((r) => r.id === secretRunId);
  assert.equal(authMsgPc.step_states[0].can_revise, false);
  assert.equal(authMsgPc.step_states[0].revise_block_code, "revise_not_supported_approval");
  assert.equal(reqAppPc.step_states[0].can_revise, false);
  assert.equal(reqAppPc.step_states[0].revise_block_code, "revise_not_supported_approval");
  assert.equal(secretPc.step_states[0].can_revise, true);
  assert.ok(!JSON.stringify(m5.state.pending_confirms).includes(secretMarker), "secret input/params must not leak into pending_confirms");
  assert.equal(secretPc.step_tasks[0].params, undefined);
  assert.equal(secretPc.step_tasks[0].input_text, undefined);

  // 扩充到 15 条 3 轮（45 个任务）
  for (let i = 5; i < 15; i++) await createThreeRoundRun(i);
  const m15 = await measureState(15);
  assert.equal(m15.fnCounts.getTask, 0);
  assert.equal(m15.fnCounts.hasTaskApprovalHistory, 0);
  assert.equal(m15.fnCounts.getAgent, 0);
  assert.equal(m15.fnCounts.getDevice, 0);
  assert.equal(m15.previewBatchQueries, 1);
  assert.equal(m15.reviewMetaBatchQueries, 1);
  assert.equal(m15.approvalBatchQueries, 1);

  // 再扩充到 30 条 3 轮（90 个任务，仍在单批 200 内）-> 批量查询数与单查数保持常量
  for (let i = 15; i < 30; i++) await createThreeRoundRun(i);
  const m30 = await measureState(30);
  assert.equal(m30.fnCounts.getTask, 0);
  assert.equal(m30.fnCounts.hasTaskApprovalHistory, 0);
  assert.equal(m30.fnCounts.getAgent, 0);
  assert.equal(m30.fnCounts.getDevice, 0);
  assert.equal(m30.previewBatchQueries, 1);
  assert.equal(m30.reviewMetaBatchQueries, 1);
  assert.equal(m30.approvalBatchQueries, 1);
  assert.equal(m30.totalSql, m5.totalSql, "GET /api/v1/state SQL count must stay constant as waiting_confirm cards grow");

  // 验证分页接口 queryStatePendingPage 也不触发逐条单查
  const pageSpy = spyStoreSingleLookups(rt.store);
  try {
    const page = queryStatePendingPage(rt.store, { kind: "confirms", state: "waiting_confirm", limit: 30 });
    assert.equal(page.items.length, 30);
  } finally {
    pageSpy.restore();
  }
  assert.equal(pageSpy.counts.getTask, 0);
  assert.equal(pageSpy.counts.hasTaskApprovalHistory, 0);
  assert.equal(pageSpy.counts.getAgent, 0);
  assert.equal(pageSpy.counts.getDevice, 0);

  // 验证单流程装饰 decorateWorkflowRunForOwnerReview 同样走批量且不重复查单任务
  const singleRun = rt.store.getWorkflowRun(secretRunId);
  const singleSpy = spyStoreSingleLookups(rt.store);
  try {
    const dec = decorateWorkflowRunForOwnerReview(singleRun, rt.store);
    assert.equal(dec.step_states[0].can_revise, true);
    assert.ok(dec.step_states[0].review_ref);
  } finally {
    singleSpy.restore();
  }
  assert.equal(singleSpy.counts.getTask, 0);
  assert.equal(singleSpy.counts.hasTaskApprovalHistory, 0);
  assert.equal(singleSpy.counts.listTaskReviewMetaByIds, 1);
  assert.equal(singleSpy.counts.listApprovalHistoryTaskIds, 1);
  assert.equal(singleSpy.counts.getAgent, 1);
  assert.equal(singleSpy.counts.getDevice, 1);
});

test("listTaskReviewMetaByIds 精确还原 require_approval 真假值与损坏 JSON", async (t) => {
  const h = await makeHub(t);
  const { rt } = h;
  rt.store.createAgent({ id: "w", name: "W", role: "worker" });
  const cases = [
    ["t_true", '{"require_approval":true,"worker_kind":"script"}', true, "script"],
    ["t_false", '{"require_approval":false}', false, undefined],
    ["t_zero", '{"require_approval":0}', false, undefined],
    ["t_empty", '{"require_approval":""}', false, undefined],
    ["t_str0", '{"require_approval":"0"}', true, undefined],
    ["t_null", '{"require_approval":null}', false, undefined],
    ["t_bad", "{not-json", false, undefined],
  ];
  const now = Date.now();
  const ins = rt.store.db.prepare(`
    INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, params_json, state, created_at, updated_at)
    VALUES (?, 'ctx-meta', 'owner', 'w', 't', '', ?, 'completed', ?, ?)
  `);
  for (const [id, paramsJson] of cases) ins.run(id, paramsJson, now, now);

  const meta = rt.store.listTaskReviewMetaByIds(cases.map((c) => c[0]), { chunkSize: 3 });
  assert.equal(meta.size, cases.length);
  for (const [id, _raw, expectedApproval, expectedKind] of cases) {
    assert.equal(meta.get(id).params.require_approval, expectedApproval, id);
    assert.equal(meta.get(id).params.worker_kind, expectedKind, id);
  }
});
