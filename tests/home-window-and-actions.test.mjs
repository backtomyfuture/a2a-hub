import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { setState, store as webStore } from "../src/web/state.js";
import { clearHomeTransientState, renderHomeView, resetHomePagingCache } from "../src/web/views/home.js";

function makeTempDir(prefix = "ah-home-win-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockContainer() {
  const listeners = new Map();
  const el = {
    innerHTML: "",
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
  };
  return el;
}

test("PR 3 窗口完整性：350 条完成任务不挤掉旧审批/回复，65 个待确认可分页续拉，205 个历史上下文不冲掉待办线程，且不改水位", async () => {
  const dir = makeTempDir();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_home_owner" },
    withDeviceDaemon: false,
  });
  try {
    const leader = rt.store.createAgent({ id: "leader-1", kind: "cloud", role: "leader", name: "Leader 1" });
    const worker = rt.store.createAgent({ id: "worker-1", kind: "cloud", name: "Worker 1" });
    const ownerHeaders = { Authorization: "Bearer tok_home_owner" };
    const leaderHeaders = { Authorization: `Bearer ${leader.token}` };

    // 记录初始水位
    rt.store.setWatermark("leader-1", 42);

    // 1. 旧审批与旧回复（置于 350 条已完成任务与 205 个手动上下文之前）
    const oldAuth = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "worker-1",
      contextId: "ctx_old_auth",
      title: "陈年高危审批",
      inputText: "旧审批完整正文",
    }).tasks[0];
    const cAuth = rt.taskService.claimTaskById(oldAuth.id, { claimant: "worker-1" });
    rt.taskService.requestAuth(oldAuth.id, {
      actorId: "worker-1",
      claimToken: cAuth.claim_token,
      reason: "申请删除临时目录",
    });

    const oldAsk = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "worker-1",
      contextId: "ctx_old_ask",
      title: "陈年待回复",
      inputText: "旧追问完整正文",
    }).tasks[0];
    const cAsk = rt.taskService.claimTaskById(oldAsk.id, { claimant: "worker-1" });
    rt.taskService.ask(oldAsk.id, {
      actorId: "worker-1",
      claimToken: cAsk.claim_token,
      prompt: "请问输出路径是什么？",
    });

    const oldActive = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "worker-1",
      contextId: "ctx_old_active",
      title: "陈年执行中",
      inputText: "仍在运行",
    }).tasks[0];
    rt.taskService.claimTaskById(oldActive.id, { claimant: "worker-1" });

    // 1 条未解决旧失败（非协调链吸收）
    const oldFail = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "worker-1",
      contextId: "ctx_old_fail",
      title: "陈年失败任务",
      inputText: "fail me",
    }).tasks[0];
    const cFail = rt.taskService.claimTaskById(oldFail.id, { claimant: "worker-1" });
    rt.taskService.fail(oldFail.id, { actorId: "worker-1", claimToken: cFail.claim_token, error: "disk full", retryable: false });

    const oldTs = Date.now() - 86_400_000 * 3;
    rt.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id IN (?, ?, ?, ?)").run(
      oldTs, oldTs, oldAuth.id, oldAsk.id, oldActive.id, oldFail.id
    );

    // 1 条已被运行中协调链吸收的子任务失败（不应混入 attention_failed_tasks）
    const coordRoot = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "leader-1",
      contextId: "ctx_coord_absorb",
      title: "协调吸收链",
      inputText: "协调",
      coordinator: { enabled: true },
    }).tasks[0];
    rt.taskService.claimTaskById(coordRoot.id, { claimant: "leader-1" });
    const absorbedSub = rt.taskService.dispatchTasks({
      fromNode: "leader-1",
      to: "worker-1",
      contextId: "ctx_coord_absorb",
      parentTaskId: coordRoot.id,
      title: "被吸收失败子任务",
      inputText: "sub",
    }).tasks[0];
    const cSub = rt.taskService.claimTaskById(absorbedSub.id, { claimant: "worker-1" });
    rt.taskService.fail(absorbedSub.id, { actorId: "worker-1", claimToken: cSub.claim_token, error: "transient", retryable: false });

    // 插入 350 条较新的已完成任务（跨 205+ 个手动上下文）
    const now = Date.now();
    rt.store.transaction(() => {
      const ins = rt.store.stmt(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text, state, priority, source,
          receipt_json, created_at, updated_at, completed_at, changed_seq
        ) VALUES (?, ?, 'owner', 'worker-1', ?, 'done', 'completed', 5, 'direct', ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < 350; i++) {
        const ctxIdx = i % 205;
        ins.run(
          `tsk_flood_${i}`,
          `ctx_flood_${ctxIdx}`,
          `Completed ${i}`,
          JSON.stringify({ summary: "ok", text: "done" }),
          now - 5000 + i,
          now - 5000 + i,
          now - 5000 + i,
          1000 + i
        );
      }
      rt.store.setMeta("seq", "2000");
    });

    // 插入 65 条 waiting_confirm 与 5 条 paused_error 流程（超过 60 条窗口）
    rt.store.transaction(() => {
      for (let i = 0; i < 65; i++) {
        rt.store.createWorkflowRun({
          id: `wf_confirm_${String(i).padStart(3, "0")}`,
          context_id: `ctx_wfc_${i}`,
          title: `待确认 ${i}`,
          goal_text: "g",
          status: "waiting_confirm",
          steps: [{ key: "s1", name: "确认步", agents: ["worker-1"] }],
          step_states: [{ index: 0, key: "s1", name: "确认步", status: "waiting_confirm", task_ids: [] }],
          now: now - 10_000 + i,
        });
      }
      for (let i = 0; i < 5; i++) {
        rt.store.createWorkflowRun({
          id: `wf_pe_${i}`,
          context_id: `ctx_wfpe_${i}`,
          title: `受阻流程 ${i}`,
          goal_text: "g",
          status: "paused_error",
          steps: [{ key: "s1", name: "执行步", agents: ["worker-1"] }],
          step_states: [{ index: 0, key: "s1", name: "执行步", status: "failed", task_ids: [] }],
          error_message: `err ${i}`,
          now: now - 20_000 + i,
        });
      }
    });

    // 同一毫秒更新，创建顺序和 ID 相反。游标与 ORDER BY 必须使用相同的排序键。
    rt.store.db.prepare("UPDATE workflow_runs SET updated_at = ?, created_at = ? - rowid WHERE status = 'waiting_confirm'").run(now, now - 1);

    const stateRes = await fetch(`${rt.url}/api/v1/state`, { headers: ownerHeaders });
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();

    assert.equal(snap.tasks.length, 300, "原 tasks 展示窗口保持兼容 300");
    assert.ok(snap.pending_actions.some((t) => t.id === oldAuth.id), "350 条完成任务不得挤掉旧审批");
    assert.ok(snap.pending_actions.some((t) => t.id === oldAsk.id), "350 条完成任务不得挤掉旧回复");
    const hydratedOldAuth = snap.pending_actions.find((t) => t.id === oldAuth.id);
    assert.equal(
      hydratedOldAuth.messages.find((m) => m.kind === "dispatch")?.body,
      "旧审批完整正文",
      "独立读取的 pending_actions 必须水合 dispatch 正文"
    );
    assert.equal("_body_ref" in (hydratedOldAuth.messages.find((m) => m.kind === "dispatch")?.data || {}), false);

    assert.ok(snap.active_tasks.some((t) => t.id === oldActive.id), "独立 active_tasks 必须保留陈年执行中任务");
    assert.ok(snap.attention_failed_tasks.some((t) => t.id === oldFail.id), "独立 attention_failed_tasks 必须保留旧失败");
    assert.equal(
      snap.attention_failed_tasks.some((t) => t.id === absorbedSub.id),
      false,
      "已被协调链吸收的子任务失败不应进入 attention_failed_tasks"
    );

    assert.ok(snap.threads.some((th) => th.context_id === "ctx_old_auth"), "205+ 手动上下文不得把待审批线程冲出快照");
    assert.ok(snap.threads.some((th) => th.context_id === "ctx_old_active"), "205+ 手动上下文不得把进行中线程冲出快照");

    const comp = snap.state_completeness;
    assert.equal(comp.threads_truncated, true);
    assert.ok(comp.threads_total > 200);
    assert.equal(comp.pending_confirms.waiting_confirm_total, 65);
    assert.equal(comp.pending_confirms.waiting_confirm_returned, 60);
    assert.equal(comp.pending_confirms.waiting_confirm_truncated, true);
    assert.equal(comp.pending_confirms.paused_error_total, 5);
    assert.equal(comp.pending_confirms.paused_error_returned, 5, "paused_error 分池查询不得被 waiting_confirm 挤占");
    assert.equal(comp.has_effective_completion, true);
    assert.ok(comp.pending_confirms.waiting_confirm_next_cursor);

    // 续拉剩余 5 条 waiting_confirm，验证游标无重复、无遗漏
    const page2Res = await fetch(
      `${rt.url}/api/v1/state/pending?kind=confirms&state=waiting_confirm&limit=50&cursor=${encodeURIComponent(comp.pending_confirms.waiting_confirm_next_cursor)}`,
      { headers: ownerHeaders }
    );
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.equal(page2.items.length, 5);
    assert.equal(page2.has_more, false);
    const allConfirmIds = new Set([
      ...snap.pending_confirms.filter((r) => r.status === "waiting_confirm").map((r) => r.id),
      ...page2.items.map((r) => r.id),
    ]);
    assert.equal(allConfirmIds.size, 65);

    // 权限检查：非机主访问 /api/v1/state/pending 返回 403，非法 kind 返回 400
    const forbidRes = await fetch(`${rt.url}/api/v1/state/pending?kind=actions&state=auth-required`, {
      headers: leaderHeaders,
    });
    assert.equal(forbidRes.status, 403);
    const badKindRes = await fetch(`${rt.url}/api/v1/state/pending?kind=unknown`, {
      headers: ownerHeaders,
    });
    assert.equal(badKindRes.status, 400);
    const badLimit = await fetch(`${rt.url}/api/v1/state/pending?kind=confirms&limit=oops`, { headers: ownerHeaders });
    assert.equal(badLimit.status, 400);

    // 读接口不得修改水位
    assert.equal(rt.store.getWatermark("leader-1"), 42);
    assert.ok(worker.agent.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR 4/7 首页渲染：单列去四格/去右栏/去快捷条，保留独立审批与附件，断线禁用提交，多总管不自动预选", () => {
  const prev = {
    state: webStore.state,
    pollConnected: webStore.pollConnected,
    hasSyncedOnce: webStore.hasSyncedOnce,
    lastSyncedAt: webStore.lastSyncedAt,
  };
  try {
    clearHomeTransientState();
    const now = Date.now();
    setState({
      pollConnected: false,
      hasSyncedOnce: true,
      lastSyncedAt: now - 60_000,
      state: {
        agents: [
          { id: "w1", name: "甲", kind: "cloud", enabled: true, online: true },
          { id: "w2", name: "乙", kind: "cloud", enabled: true, online: true },
        ],
        devices: [],
        tasks: [],
        active_tasks: [],
        attention_failed_tasks: [],
        pending_actions: [
          {
            id: "a1",
            context_id: "ctx_dup",
            to_agent_id: "w1",
            state: "auth-required",
            title: "操作一",
            updated_at: now - 10_000,
            attachments: [{ id: "aaaaaaaaaaaaaaaa", name: "plan.md", mime: "text/markdown", size: 12 }],
            messages: [{ kind: "auth_request", body: "请求批准 A", data: { request_id: "req-a1" } }],
          },
          {
            id: "a2",
            context_id: "ctx_dup",
            to_agent_id: "w2",
            state: "auth-required",
            title: "操作二",
            updated_at: now - 5_000,
            messages: [{ kind: "auth_request", body: "请求批准 B", data: { request_id: "req-a2" } }],
          },
        ],
        pending_confirms: [],
        threads: [
          {
            context_id: "ctx_dup",
            title: "双审批协作",
            agents: ["w1", "w2"],
            states: { "auth-required": 2 },
            pending_action_count: 2,
            updated_at: now,
          },
        ],
        schedules: [
          {
            id: "miss_1",
            agent_id: "w1",
            name: "漏报任务",
            driver: "edge",
            health: "missed",
            overdue_ms: 1_200_000,
            enabled: true,
          },
        ],
        playbooks: [{ id: "pb1", name: "调研", icon: "🔍" }],
        state_completeness: {
          tasks_window_limit: 300, tasks_returned: 0, tasks_total: 0, tasks_truncated: false,
          threads_window_limit: 200, threads_returned: 1, threads_total: 1, threads_truncated: false,
          scheduled_attention_truncated: false,
          pending_actions: {
            auth_total: 2, auth_returned: 2, auth_truncated: false, auth_next_cursor: null,
            input_total: 0, input_returned: 0, input_truncated: false, input_next_cursor: null,
            total: 2, returned: 2, truncated: false, per_state_limit: 100,
          },
          pending_confirms: {
            waiting_confirm_total: 0, waiting_confirm_returned: 0, waiting_confirm_truncated: false, waiting_confirm_next_cursor: null,
            paused_error_total: 0, paused_error_returned: 0, paused_error_truncated: false, paused_error_next_cursor: null,
            total: 0, returned: 0, truncated: false, per_state_limit: 60,
          },
          active_tasks: { total: 0, returned: 0, truncated: false, limit: 100 },
          attention_failed: { total: 0, returned: 0, truncated: false, next_cursor: null, limit: 50 },
          pending_context_total: 1,
          has_history: true, has_effective_completion: true, has_workflow_history: false, has_existing_usage: true,
          schedules_total: 1,
        },
      },
    });
    const el = makeMockContainer();
    renderHomeView(el, async () => {});
    const html = el.innerHTML;
    assert.equal(html.includes("kpi-strip"), false);
    assert.equal(html.includes("dashboard-side"), false);
    assert.equal(html.includes("playbook-quick-bar"), false);
    assert.equal(html.includes("home-anomaly-strip"), false);
    assert.ok(html.includes("1 件事 · 2 项审批"));
    assert.ok(html.includes('data-auth-request-id="req-a1"'));
    assert.ok(html.includes('data-auth-request-id="req-a2"'));
    assert.ok(html.includes("plan.md"), "待审批附件应保留渲染");
    assert.ok(html.includes('data-open-schedule="w1:::miss_1"'), "漏报应直达对应自动化详情");
    assert.ok(html.includes("连接已中断，正在重新连接"));

    // 验证多总管首次引导不自动预选
    clearHomeTransientState();
    setState({
      pollConnected: true,
      hasSyncedOnce: true,
      lastSyncedAt: now,
      state: {
        agents: [
          { id: "l1", name: "总管 A", role: "leader", kind: "cloud", enabled: true, online: true },
          { id: "l2", name: "总管 B", role: "leader", kind: "cloud", enabled: true, online: true },
        ],
        devices: [],
        tasks: [],
        threads: [],
        pending_actions: [],
        pending_confirms: [],
        schedules: [],
        state_completeness: {
          tasks_window_limit: 300, tasks_returned: 0, tasks_total: 0, tasks_truncated: false,
          threads_window_limit: 200, threads_returned: 0, threads_total: 0, threads_truncated: false,
          scheduled_attention_truncated: false,
          pending_actions: { auth_total: 0, auth_returned: 0, auth_truncated: false, input_total: 0, input_returned: 0, input_truncated: false, total: 0, returned: 0, truncated: false, per_state_limit: 100 },
          pending_confirms: { waiting_confirm_total: 0, waiting_confirm_returned: 0, waiting_confirm_truncated: false, paused_error_total: 0, paused_error_returned: 0, paused_error_truncated: false, total: 0, returned: 0, truncated: false, per_state_limit: 60 },
          active_tasks: { total: 0, returned: 0, truncated: false, limit: 100 },
          attention_failed: { total: 0, returned: 0, truncated: false, limit: 50 },
          pending_context_total: 0,
          has_history: false, has_effective_completion: false, has_workflow_history: false, has_existing_usage: false,
          schedules_total: 0,
        },
      },
    });
    const onboardEl = makeMockContainer();
    renderHomeView(onboardEl, async () => {});
    assert.ok(onboardEl.innerHTML.includes('data-onboarding-phase="send_test"'));
    assert.ok(onboardEl.innerHTML.includes("请选择一位助手"));
    assert.equal(onboardEl.innerHTML.includes('value="l1" selected'), false);
    assert.equal(onboardEl.innerHTML.includes('value="l2" selected'), false);
    assert.ok(onboardEl.innerHTML.includes("不会开启自主分派"));
    assert.equal(onboardEl.innerHTML.includes("home-actions-section"), false, "零待办不得留空框");
    assert.equal(onboardEl.innerHTML.includes("home-progress-section"), false, "零进行中应隐藏");
    assert.equal(onboardEl.innerHTML.includes("home-automation-line"), false, "未配置自动化应隐藏");
  } finally {
    clearHomeTransientState();
    setState(prev);
  }
});

test("I1 翻页缓存边界：新快照、断线重连、在途过期响应丢弃、截断下草稿保留及断线禁拉取", async () => {
  const prev = {
    state: webStore.state,
    pollConnected: webStore.pollConnected,
    hasSyncedOnce: webStore.hasSyncedOnce,
    lastSyncedAt: webStore.lastSyncedAt,
  };
  const realFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };
  globalThis.CSS = { escape: (s) => String(s) };

  const makeComp = (authTotal, authCursor) => ({
    tasks_window_limit: 300, tasks_returned: 0, tasks_total: 0, tasks_truncated: false,
    threads_window_limit: 200, threads_returned: 0, threads_total: 0, threads_truncated: false,
    scheduled_attention_truncated: false,
    pending_actions: {
      auth_total: authTotal, auth_returned: 1, auth_truncated: authTotal > 1, auth_next_cursor: authCursor,
      input_total: 0, input_returned: 0, input_truncated: false, input_next_cursor: null,
      total: authTotal, returned: 1, truncated: authTotal > 1, per_state_limit: 1,
    },
    pending_confirms: {
      waiting_confirm_total: 0, waiting_confirm_returned: 0, waiting_confirm_truncated: false, waiting_confirm_next_cursor: null,
      paused_error_total: 0, paused_error_returned: 0, paused_error_truncated: false, paused_error_next_cursor: null,
      total: 0, returned: 0, truncated: false, per_state_limit: 60,
    },
    active_tasks: { total: 0, returned: 0, truncated: false, limit: 100 },
    attention_failed: { total: 0, returned: 0, truncated: false, next_cursor: null, limit: 50 },
    pending_context_total: authTotal,
    has_history: true, has_effective_completion: true, has_workflow_history: false, has_existing_usage: true,
    schedules_total: 0,
  });

  const makeTask = (id, state = "auth-required") => ({
    id, context_id: `ctx_${id}`, to_agent_id: "w1", state, title: id,
    messages: [], attachments: [], created_at: 1000, updated_at: 1000,
  });

  const makeSnap = (seq, authTotal, authCursor, page1Task = makeTask("t1")) => ({
    seq,
    agents: [],
    devices: [],
    tasks: [],
    active_tasks: [],
    attention_failed_tasks: [],
    pending_actions: [page1Task],
    pending_confirms: [],
    threads: [],
    schedules: [],
    state_completeness: makeComp(authTotal, authCursor),
  });

  try {
    clearHomeTransientState();
    let releasePage2;
    let fetchCount = 0;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith("/api/v1/state/pending")) {
        fetchCount += 1;
        await new Promise((resolve) => { releasePage2 = resolve; });
        return { ok: true, status: 200, json: async () => ({ items: [makeTask("t2")], has_more: false, next_cursor: null }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const moreHandlers = {};
    const moreBtn = {
      disabled: false,
      addEventListener: (ev, fn) => { moreHandlers[ev] = fn; },
    };
    let noteInputs = [];
    let html = "";
    const el = {
      get innerHTML() { return html; },
      set innerHTML(val) {
        html = val;
        // 模拟浏览器重写 innerHTML 后换上全新的空备注输入框
        noteInputs = html.includes('data-auth-note="t2"')
          ? [{ getAttribute: () => "t2", value: "", addEventListener: () => {} }]
          : [];
      },
      contains: () => false,
      querySelector: (sel) => (sel === "#home-load-more-pending" ? moreBtn : null),
      querySelectorAll: (sel) => (sel === "[data-auth-note]" ? noteInputs : []),
      addEventListener: () => {},
      classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    };

    const snap1 = makeSnap(10, 2, "cur_2");
    setState({ state: snap1, pollConnected: true, hasSyncedOnce: true, lastSyncedAt: Date.now() });
    renderHomeView(el, async () => {});

    // 1. 触发分页后、返回前遇到新快照：过期响应必须丢弃
    moreHandlers.click?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 1);
    const snap2 = makeSnap(11, 2, "cur_2_new");
    setState({ state: snap2, pollConnected: true });
    renderHomeView(el, async () => {});
    releasePage2();
    await new Promise((r) => setTimeout(r, 20));
    renderHomeView(el, async () => {});
    assert.equal(el.innerHTML.includes('data-decide-approve="t2"'), false, "过期分页响应不得写回新快照");

    // 2. 正常翻页拿到 t2，并录入 t2 审批备注草稿；断线重连后（即使 seq 未变）缓存必须清空但截断草稿保留
    globalThis.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ items: [makeTask("t2")], has_more: false, next_cursor: null }),
    });
    moreHandlers.click?.();
    await new Promise((r) => setTimeout(r, 20));
    renderHomeView(el, async () => {});
    assert.equal(el.innerHTML.includes('data-decide-approve="t2"'), true);

    noteInputs[0].value = "审批备注草稿";
    renderHomeView(el, async () => {});
    assert.equal(noteInputs[0].value, "审批备注草稿");

    setState({ pollConnected: false });
    renderHomeView(el, async () => {});
    const fetchBeforeOfflineClick = fetchCount;
    globalThis.fetch = async () => { fetchCount += 1; return { ok: true, status: 200, json: async () => ({ items: [] }) }; };
    moreHandlers.click?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, fetchBeforeOfflineClick, "断线时不得发起分页请求");

    // 重连恢复（seq 仍为 11）：翻页缓存必须清空，重新翻页后 t2 草稿仍可恢复
    setState({ pollConnected: true });
    renderHomeView(el, async () => {});
    assert.equal(el.innerHTML.includes('data-decide-approve="t2"'), false, "重连后不得保留断线前翻页缓存");

    resetHomePagingCache();
    globalThis.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ items: [makeTask("t2")], has_more: false, next_cursor: null }),
    });
    renderHomeView(el, async () => {});
    moreHandlers.click?.();
    await new Promise((r) => setTimeout(r, 20));
    renderHomeView(el, async () => {});
    assert.equal(noteInputs[0]?.value, "审批备注草稿", "截断期间清空翻页缓存不应误删未在首屏的草稿");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
    clearHomeTransientState();
    setState(prev);
  }
});

test("I7 端到端 /api/v1/state 输出 empty_receipt_count，首页渲染空回执徽标且不把仅含 text 的回执误判为空", async () => {
  const prev = {
    state: webStore.state,
    pollConnected: webStore.pollConnected,
    hasSyncedOnce: webStore.hasSyncedOnce,
    lastSyncedAt: webStore.lastSyncedAt,
  };
  const dir = makeTempDir("ah-home-i7-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_i7_owner" },
    withDeviceDaemon: false,
  });
  try {
    clearHomeTransientState();
    rt.store.createAgent({ id: "w1", kind: "cloud", name: "Worker 1" });
    const done = (title, receipt) => {
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "w1", title, inputText: title }).tasks[0];
      const c = rt.taskService.claimTaskById(t.id, { claimant: "w1" });
      rt.taskService.complete(t.id, { actorId: "w1", claimToken: c.claim_token, ...receipt });
      return t;
    };
    const emptyTask = done("空回执任务", { summary: "", text: "" });
    const textOnlyTask = done("纯正文任务", { summary: "", text: "真实产出正文" });
    const okTask = done("正常任务", { summary: "ok", text: "done" });

    const res = await fetch(`${rt.url}/api/v1/state`, { headers: { Authorization: "Bearer tok_i7_owner" } });
    assert.equal(res.status, 200);
    const snap = await res.json();
    assert.equal(snap.threads.find((th) => th.context_id === emptyTask.context_id)?.empty_receipt_count, 1);
    assert.equal(snap.threads.find((th) => th.context_id === textOnlyTask.context_id)?.empty_receipt_count, 0);
    assert.equal(snap.threads.find((th) => th.context_id === okTask.context_id)?.empty_receipt_count, 0);

    setState({ state: snap, pollConnected: true, hasSyncedOnce: true, lastSyncedAt: Date.now() });
    const el = makeMockContainer();
    renderHomeView(el, async () => {});
    assert.ok(el.innerHTML.includes("空回执 · 未收到有效交付"));
    assert.ok(el.innerHTML.includes("pill pill-warning\">空回执</span>"));
    assert.ok(el.innerHTML.includes("status-dot is-warn"));
    const textOnlyIdx = el.innerHTML.indexOf(`data-view-thread="${textOnlyTask.context_id}"`);
    const nextRowIdx = el.innerHTML.indexOf("data-view-thread=", textOnlyIdx + 20);
    const textOnlyRow = el.innerHTML.slice(textOnlyIdx, nextRowIdx > 0 ? nextRowIdx : textOnlyIdx + 900);
    assert.equal(textOnlyRow.includes("空回执"), false, "仅 summary 为空但有 text 的任务不得误判为空回执");
    assert.ok(textOnlyRow.includes("status-dot is-ok"));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    clearHomeTransientState();
    setState(prev);
  }
});
