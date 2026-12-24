// 控制台精简（#222）对抗性回归：只经由真实 Hub / 视图模块验证可观察行为，全部使用临时隔离数据。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { resolveAgentAvailability } from "../src/web/agent-view-model.js";
import { buildHubSchedulePayload, createHubFormDraft } from "../src/web/components/schedule-form.js";
import { cronToHumanState } from "../src/web/cron-human.js";
import { setState, store as webStore } from "../src/web/state.js";
import { buildHomeViewModel } from "../src/web/home-view-model.js";
import { buildThreadViewModel } from "../src/web/thread-view-model.js";
import * as homeView from "../src/web/views/home.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";

const TOKEN = "tok_console_adversarial";
const HOUR = 3_600_000;

const prevGlobals = { document: globalThis.document, CSS: globalThis.CSS };
globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };
globalThis.CSS = { escape: (s) => String(s) };
test.after(() => {
  globalThis.document = prevGlobals.document;
  globalThis.CSS = prevGlobals.CSS;
});

async function withHub(fn) {
  homeView.clearHomeTransientState?.();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-console-adv-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: TOKEN },
    withDeviceDaemon: false,
  });
  const api = async (method, pathname, body) => {
    const res = await fetch(`${rt.url}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const state = async () => {
    const res = await api("GET", "/api/v1/state");
    assert.equal(res.status, 200);
    return res.body;
  };
  try {
    return await fn({ rt, api, state });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function agent(rt, id, extra = {}) {
  rt.store.createAgent({ id, name: extra.name || `助手 ${id}`, role: "worker", platform: "generic-http", ...extra });
}

function dispatch(rt, to, title, extra = {}) {
  return rt.taskService.dispatchTasks({ fromNode: "owner", to, title, inputText: `${title} 的要求`, ...extra }).tasks[0];
}

function claim(rt, task) {
  return rt.taskService.claimTaskById(task.id, { claimant: task.to_agent_id });
}

function complete(rt, task, extra = {}) {
  const c = claim(rt, task);
  rt.taskService.complete(task.id, {
    actorId: task.to_agent_id,
    claimToken: c.claim_token,
    summary: `${task.title} 已完成`,
    text: `${task.title} 结果`,
    ...extra,
  });
}

function needsApproval(rt, task, reason = "需要执行高危操作") {
  const c = claim(rt, task);
  rt.taskService.requestAuth(task.id, { actorId: task.to_agent_id, claimToken: c.claim_token, reason });
}

function needsInput(rt, task, prompt = "请确认目标环境") {
  const c = claim(rt, task);
  rt.taskService.ask(task.id, { actorId: task.to_agent_id, claimToken: c.claim_token, prompt });
}

function setColumns(rt, table, id, columns) {
  const keys = Object.keys(columns);
  rt.store.db
    .prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
    .run(...keys.map((k) => columns[k]), id);
}

function mockEl(queries = {}) {
  return {
    innerHTML: "",
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: (sel) => queries[sel] || [],
    addEventListener: () => {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
  };
}

function renderHome(st, patch = {}, el = mockEl()) {
  setState({ state: st, pollConnected: true, homeTaskFilter: "all", ...patch });
  homeView.renderHomeView(el, async () => {});
  return el.innerHTML;
}

const textOf = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const referenced = (html, ctxIds) => ctxIds.filter((c) => html.includes(`data-view-thread="${c}"`));
const occurrences = (html, needle) => html.split(needle).length - 1;

/* ---------------- 首页待办完整性 ---------------- */

test("A1 超出 300 条任务窗口的旧审批与旧追问仍在首页可操作，附件不丢，过期审批不能再次提交", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    const uploaded = await fetch(`${rt.url}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("old-evidence.txt"),
        "X-File-Mime": "text/plain",
      },
      body: "evidence",
    }).then((r) => r.json());
    assert.ok(uploaded.file?.id, JSON.stringify(uploaded));

    const approval = dispatch(rt, "w1", "一周前的审批", {
      attachments: [{ id: uploaded.file.id, uri: uploaded.file.uri, name: uploaded.file.name }],
    });
    needsApproval(rt, approval);
    const question = dispatch(rt, "w1", "一周前的追问");
    needsInput(rt, question);
    const weekAgo = Date.now() - 7 * 24 * HOUR;
    setColumns(rt, "tasks", approval.id, { updated_at: weekAgo, created_at: weekAgo });
    setColumns(rt, "tasks", question.id, { updated_at: weekAgo, created_at: weekAgo });

    rt.store.transaction(() => {
      for (let i = 0; i < 350; i += 1) complete(rt, dispatch(rt, "w1", `噪声任务 ${i}`));
    });

    const st = await state();
    const ids = st.pending_actions.map((t) => t.id);
    assert.ok(ids.includes(approval.id), "旧审批必须仍在待办中");
    assert.ok(ids.includes(question.id), "旧追问必须仍在待办中");
    const html = renderHome(st);
    assert.ok(html.includes(`data-decide-approve="${approval.id}"`), "首页可直接批准旧审批");
    assert.ok(html.includes(`data-reply-form="${question.id}"`), "首页可直接回复旧追问");
    assert.ok(textOf(html).includes("old-evidence.txt"), "旧审批附件可见");

    const first = await api("POST", `/api/v1/approvals/${approval.id}/decide`, { decision: "approve", note: "" });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await api("POST", `/api/v1/approvals/${approval.id}/decide`, { decision: "approve", note: "" });
    assert.ok(second.status >= 400, `过期审批二次提交应被拒绝，实际 ${second.status}`);
  });
});

test("A2 超过 60 个待确认流程：全部可继续查看，或首页给出准确总量", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    for (let i = 0; i < 65; i += 1) {
      rt.store.createWorkflowRun({
        context_id: `ctx_confirm_${i}`,
        title: `待确认流程 ${i}`,
        status: "waiting_confirm",
        steps: [{ key: "s1", name: "审稿", agents: ["w1"] }],
        step_states: [{ index: 0, key: "s1", name: "审稿", status: "waiting_confirm", task_ids: [] }],
      });
    }
    const st = await state();
    const html = renderHome(st);
    const allListed = Array.from({ length: 65 }, (_, i) => i).every((i) => html.includes(`ctx_confirm_${i}"`));
    assert.ok(
      allListed || /65\s*(件|项|个)/.test(textOf(html)),
      `只返回 ${st.pending_confirms.length}/65 条待确认，且首页没有给出总量 65`
    );
  });
});

test("A3 超过 300 条进行中时不把局部计数写成全局总数", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    rt.store.touchAgentSeen("w1", Date.now());
    rt.store.transaction(() => {
      for (let i = 0; i < 320; i += 1) dispatch(rt, "w1", `排队任务 ${i}`);
    });
    const text = textOf(renderHome(await state()));
    // 带「至少」的下限表述是诚实的，只拦截把窗口大小写成确定总数
    assert.doesNotMatch(text, /进行中\s*(200|300)(?!\d)|(?<!\d|至少\s?)(200|300)\s*(件事?|项|个|条)\s*(正在)?进行/);
  });
});

test("A4 读取首页状态不推进水位，也不回传前置检查密钥明文", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    const created = await api("POST", "/api/v1/schedules", {
      id: "secret-check",
      name: "带密钥检查",
      driver: "hub",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [{ agents: ["w1"] }],
        input_text: "处理新条目",
        check: {
          type: "http",
          url: "https://example.com/items",
          headers: { Authorization: "Bearer {secret:params.tok}" },
          pick: "$.items",
          dedup_key: "$.id",
        },
        params: { tok: "PLAINTEXT-SECRET-VALUE" },
      },
    });
    assert.ok(created.status < 300, JSON.stringify(created.body));
    complete(rt, dispatch(rt, "w1", "一条任务"));
    const before = JSON.stringify(rt.store.db.prepare("SELECT * FROM watermarks").all());
    const st = await state();
    renderHome(st);
    assert.equal(JSON.stringify(rt.store.db.prepare("SELECT * FROM watermarks").all()), before);
    assert.ok(!JSON.stringify(st).includes("PLAINTEXT-SECRET-VALUE"));
  });
});

/* ---------------- 按委托聚合与去重 ---------------- */

test("B1 同一协作两项审批：首页合为一件事并保留两个独立按钮，解决一项另一项仍在", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    agent(rt, "w2");
    const a = dispatch(rt, "w1", "发布审批 A", { contextId: "ctx_two_approvals" });
    const b = dispatch(rt, "w2", "发布审批 B", { contextId: "ctx_two_approvals" });
    needsApproval(rt, a);
    needsApproval(rt, b);

    const html = renderHome(await state());
    assert.ok(html.includes(`data-decide-approve="${a.id}"`));
    assert.ok(html.includes(`data-decide-approve="${b.id}"`));
    assert.match(textOf(html), /1\s*件事/, "首页按事项组计数");
    assert.match(textOf(html), /2\s*项审批/);

    const res = await api("POST", `/api/v1/approvals/${a.id}/decide`, { decision: "deny", note: "不做" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = renderHome(await state());
    assert.ok(!after.includes(`data-decide-approve="${a.id}"`));
    assert.ok(after.includes(`data-decide-approve="${b.id}"`), "解决一项后另一项仍可操作");
  });
});

test("B2 一次委托产生十个子任务，首页动态只出现一条", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    for (let i = 0; i < 10; i += 1) complete(rt, dispatch(rt, "w1", `子任务 ${i}`, { contextId: "ctx_ten" }));
    const html = renderHome(await state());
    const n = occurrences(html, 'data-view-thread="ctx_ten"');
    assert.equal(n, 1, `同一委托出现 ${n} 条`);
  });
});

test("B3 首屏最多 3 件进行中、5 件最近完成", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    const done = [];
    for (let i = 0; i < 8; i += 1) {
      const t = dispatch(rt, "w1", `完成事项 ${i}`);
      complete(rt, t);
      done.push(t.context_id);
    }
    const running = [];
    for (let i = 0; i < 6; i += 1) running.push(dispatch(rt, "w1", `进行事项 ${i}`).context_id);
    const html = renderHome(await state());
    assert.ok(referenced(html, running).length >= 1 && referenced(html, running).length <= 3, `进行中展示 ${referenced(html, running).length} 件`);
    assert.ok(referenced(html, done).length >= 1 && referenced(html, done).length <= 5, `最近完成展示 ${referenced(html, done).length} 件`);
  });
});

test("B4 正常完成的自动化不刷屏，也不把手动委托的结果挤出首页", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    const manual = dispatch(rt, "w1", "我手动交代的事");
    complete(rt, manual);
    setColumns(rt, "tasks", manual.id, { completed_at: Date.now() - HOUR, updated_at: Date.now() - HOUR });
    const scheduled = [];
    for (let i = 0; i < 12; i += 1) {
      const res = rt.schedules.recordEdgeRun("w1", `routine-${i}`, { name: `例行 ${i}`, every: "1d", outcome: "completed", record_task: true });
      scheduled.push(res.task.context_id);
    }
    const html = renderHome(await state());
    assert.ok(referenced(html, [manual.context_id]).length === 1, "手动委托结果被自动化挤出首页");
    assert.ok(referenced(html, scheduled).length <= 1, `首页列出了 ${referenced(html, scheduled).length} 条例行自动化完成`);
  });
});

function asCoordinatorChain(rt, root, subtasks, status = "completed") {
  setColumns(rt, "tasks", root.id, {
    source: "coordinator",
    params_json: JSON.stringify({
      coordinator: { enabled: true, _origin: "hub:coordinator:v1", round: 1, status, total_subtasks: subtasks.length },
    }),
  });
  for (const sub of subtasks) {
    setColumns(rt, "tasks", sub.id, {
      source: "coordinator_subtask",
      params_json: JSON.stringify({ _coord_subtask: { root_task_id: root.id } }),
    });
  }
}

test("B5 总管已吸收的子任务失败不生成首页待办；同一协作里的独立审批与独立失败不被合并吞掉", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "lead", { role: "leader" });
    agent(rt, "w1");
    const root = dispatch(rt, "lead", "总管交付", { contextId: "ctx_chain" });
    const sub = dispatch(rt, "w1", "失败后已补齐的子任务", { contextId: "ctx_chain" });
    const c = claim(rt, sub);
    rt.taskService.fail(sub.id, { actorId: "w1", claimToken: c.claim_token, error: "boom", retryable: false });
    complete(rt, root);
    asCoordinatorChain(rt, root, [sub]);

    let st = await state();
    let th = st.threads.find((t) => t.context_id === "ctx_chain");
    assert.equal(th.needs_attention_fail_count, 0);
    assert.ok(!renderHome(st).includes(`data-retry-task="${sub.id}"`), "已吸收的子任务失败仍在首页要求处理");

    const independent = dispatch(rt, "w1", "同一上下文的独立操作", { contextId: "ctx_chain" });
    const ci = claim(rt, independent);
    rt.taskService.fail(independent.id, { actorId: "w1", claimToken: ci.claim_token, error: "disk full", retryable: false });
    const approval = dispatch(rt, "w1", "同一上下文的独立审批", { contextId: "ctx_chain" });
    needsApproval(rt, approval);

    st = await state();
    th = st.threads.find((t) => t.context_id === "ctx_chain");
    assert.equal(th.needs_attention_fail_count, 1, "独立失败必须计入");
    const html = renderHome(st);
    assert.ok(html.includes(`data-decide-approve="${approval.id}"`), "独立审批必须保留");
    assert.ok(html.includes(`data-retry-task="${independent.id}"`), "同一协作里的独立失败必须可处理");
  });
});

/* ---------------- 漏报、设备与连接 ---------------- */

test("C1 从未生成任务的漏报独立出现在首页，并能直达该自动化", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    complete(rt, dispatch(rt, "w1", "历史任务"));
    rt.schedules.recordEdgeRun("w1", "nightly-crawl", { name: "晚间采集", every: "30m", outcome: "completed" }, { now: Date.now() - 3 * HOUR });
    const st = await state();
    assert.equal(st.schedules.find((s) => s.id === "nightly-crawl").health, "missed");
    const html = renderHome(st);
    assert.ok(textOf(html).includes("晚间采集"));
    assert.match(html, /data-[a-z-]+="[^"]*nightly-crawl[^"]*"/, "漏报入口没有指向具体自动化");
  });
});

test("C2 滚动上下文上次成功后本轮漏报：仍作为漏报指向自动化，而非只链接旧的成功记录", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    const ok = rt.schedules.recordEdgeRun(
      "w1",
      "rolling-report",
      { name: "滚动日报", every: "30m", outcome: "completed", record_task: true },
      { now: Date.now() - 3 * HOUR }
    );
    assert.ok(ok.task?.context_id);
    const st = await state();
    assert.equal(st.schedules.find((s) => s.id === "rolling-report").health, "missed");
    const html = renderHome(st);
    assert.match(html, /data-[a-z-]+="[^"]*rolling-report[^"]*"/, "漏报被关联到上次成功记录或缺少直达入口");
  });
});

test("D1 合盖电脑没有受阻任务时首页不报警", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "cloud");
    rt.store.upsertDevice({ id: "lid", name: "合盖笔记本" });
    setColumns(rt, "devices", "lid", { last_seen_at: Date.now() - 24 * HOUR });
    complete(rt, dispatch(rt, "cloud", "别的助手照常工作"));
    const st = await state();
    assert.equal(st.devices.find((d) => d.id === "lid").online, false);
    assert.ok(!textOf(renderHome(st)).includes("合盖笔记本"));
  });
});

test("D2 整机暂停但仍有在途任务时，任务仍可从首页找到", async () => {
  await withHub(async ({ rt, state }) => {
    rt.store.upsertDevice({ id: "dev-p", name: "暂停的电脑" });
    agent(rt, "dw", { kind: "device-worker", device_id: "dev-p", worker_key: "dw" });
    const t = dispatch(rt, "dw", "暂停前已开工的任务");
    claim(rt, t);
    setColumns(rt, "devices", "dev-p", { enabled: 0 });
    const html = renderHome(await state());
    assert.equal(referenced(html, [t.context_id]).length, 1);
  });
});

test("D3 仅配置周期不算可用；离线可排队与现在能开始要区分", () => {
  const now = Date.now();
  const never = resolveAgentAvailability(
    { id: "a", enabled: true, transport: "poll", poll_interval_min: 5, online: false, reachable: false },
    { now }
  );
  assert.equal(never.isAvailable, false);
  assert.equal(never.canStartNow, false);
  assert.notEqual(never.tone, "danger", "未接入不标红");

  const overdue = resolveAgentAvailability(
    { id: "b", enabled: true, transport: "poll", poll_interval_min: 5, online: false, reachable: false, last_seen_at: now - 2 * HOUR },
    { now }
  );
  assert.equal(overdue.isAvailable, false);
  assert.equal(overdue.canDispatch, true);
  assert.ok(overdue.waitReason);

  const staleWorkerFlag = resolveAgentAvailability(
    { id: "c", kind: "device-worker", device_id: "d", enabled: true, online: true },
    { device: { id: "d", enabled: true, online: false, connected: false, last_seen_at: now - HOUR }, now }
  );
  assert.equal(staleWorkerFlag.canStartNow, false, "电脑离线时工具不得显示可立即开始");

  const paused = resolveAgentAvailability(
    { id: "e", kind: "device-worker", device_id: "d", enabled: true, online: true, active_task_id: "t1" },
    { device: { id: "d", enabled: false, online: true }, tasks: [{ id: "t1", to_agent_id: "e", state: "working", title: "在途" }], now }
  );
  assert.equal(paused.canDispatch, false);
  assert.equal(paused.hasLive, true, "整机暂停仍能从进行中找到");
});

test("首页待办沿用任务记录的失败分类，受限时可知晓但不直接重试", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    for (const [errorClass, expected] of [
      ["quota_exhausted", /额度/], ["rate_limited", /限流/], ["auth_expired", /登录/],
    ]) {
      const task = dispatch(rt, "w1", "待确认的失败");
      const c = claim(rt, task);
      rt.taskService.fail(task.id, { actorId: "w1", claimToken: c.claim_token, error: "provider-raw-error", retryable: false });
      setColumns(rt, "tasks", task.id, { receipt_json: JSON.stringify({ meta: { error_class: errorClass } }) });
      const st = await state();
      const item = st.attention_failed_tasks.find(t => t.id === task.id);
      assert.equal(item?.receipt?.meta?.error_class, errorClass);
      const html = renderHome(st);
      assert.match(html, expected);
      assert.ok(html.includes(`data-resolve-task="${task.id}"`));
      assert.ok(!html.includes(`data-retry-task="${task.id}"`));
      assert.ok(!html.includes("provider-raw-error"));
    }
  });
});

test("协作摘要区分串行和依赖图，受限步骤跨快照与分页保留分类和放行语义", async () => {
  await withHub(async ({ rt, state, api }) => {
    agent(rt, "w1");
    for (const dag of [true, false]) {
      const id = dag ? "wf_parallel" : "wf_serial";
      const task = dispatch(rt, "w1", id);
      const c = claim(rt, task);
      rt.taskService.fail(task.id, { actorId: "w1", claimToken: c.claim_token, error: "failure", retryable: false });
      rt.store.createWorkflowRun({
        id, context_id: task.context_id, title: id, goal_text: "检查", status: "paused_error",
        steps: [
          { key: "a", name: id, agents: ["w1"], ...(dag ? { depends_on: [] } : {}) },
          { key: "b", name: "下步", agents: ["w1"], ...(dag ? { depends_on: [] } : {}) },
        ],
        step_states: [{ index: 0, status: "failed", gate_blocked: !dag, task_ids: [task.id] }],
        now: Date.now(),
      });
      setColumns(rt, "tasks", task.id, {
        run_id: id,
        receipt_json: JSON.stringify({ meta: { error_class: "auth_expired", session_id: "private-session" } }),
      });
    }
    const st = await state();
    const page = await api("GET", "/api/v1/state/pending?kind=confirms&state=paused_error");
    assert.equal(page.status, 200);
    assert.equal(page.body.items.length, 2);
    for (const run of [...st.pending_confirms, ...page.body.items]) {
      const dag = run.id === "wf_parallel";
      assert.equal(run.is_dag, dag);
      assert.equal(st.threads.find(t => t.context_id === run.context_id)?.workflow?.is_dag, dag);
      assert.equal(run.step_tasks[0].receipt.meta.error_class, "auth_expired");
      assert.ok(!JSON.stringify(run).includes("private-session"));
      assert.equal(run.step_states[0].gate_blocked, !dag);
    }
    const html = renderHome(st);
    assert.doesNotMatch(html, /第 1\/2 步「wf_parallel」|data-wf-retry="wf_parallel"/);
    assert.match(html, /第 1\/2 步「wf_serial」/);
    assert.match(html, /手动放行继续/);
  });
});

test("D4 多个总管未指定默认时不代选；总管离线不静默改派", () => {
  const lead = (id, extra = {}) => ({ id, name: id, role: "leader", enabled: true, online: true, connected: true, ...extra });
  const assertNoSelection = (agents) => {
    resetDispatchModalState();
    setState({ state: { agents, tasks: [], devices: [], playbooks: [] }, showDispatchModal: true,
      dispatchMode: "quick", dispatchPreselect: [], dispatchContextId: "" });
    const el = mockEl();
    renderDispatchModal(el, async () => {});
    assert.match(el.innerHTML, /name="targets"/);
    assert.doesNotMatch(el.innerHTML, /<input(?=[^>]*name="targets")[^>]*\bchecked\b/);
  };
  assertNoSelection([lead("l1"), lead("l2")]);
  assertNoSelection([
    lead("l1", { online: false, connected: false, reachable: false, last_seen_at: Date.now() - 24 * HOUR, transport: "poll" }),
    { id: "w", role: "worker", enabled: true, online: true, connected: true },
  ]);
  setState({ showDispatchModal: false });
});

test("E0 断线时保留内容、标明重连，且不显示全局正常结论", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    complete(rt, dispatch(rt, "w1", "断线前的任务"));
    const text = textOf(renderHome(await state(), { pollConnected: false }));
    assert.match(text, /重新连接|部分状态|无法确认/);
    assert.doesNotMatch(text, /目前都很顺畅|暂无需要你处理|一切顺畅|全部正常/);
    assert.ok(text.includes("断线前的任务"));
    webStore.pollConnected = true;
  });
});

/* ---------------- 自动化：配置无损与提醒开关 ---------------- */

const OBJ_SCHEMA = { type: "object", required: ["count"], properties: { count: { type: "integer" } } };

async function createSchedule(api, body) {
  const res = await api("POST", "/api/v1/schedules", { driver: "hub", ...body });
  assert.ok(res.status < 300, JSON.stringify(res.body));
}

// 与控制台同一路径：状态快照 -> 表单草稿 -> 组装 payload -> PUT
async function editThroughForm({ api, state }, id, mutate) {
  const st = await state();
  setState({ state: st });
  const existing = st.schedules.find((s) => s.id === id);
  const draft = createHubFormDraft({ existing });
  mutate(draft);
  const res = await api("PUT", `/api/v1/schedules/${id}`, buildHubSchedulePayload(draft, { isCreate: false }));
  assert.ok(res.status < 300, JSON.stringify(res.body));
}

const snapshot = (rt, id) => {
  const s = rt.store.getSchedule("__hub__", id);
  const { title, ...template } = s.task_template;
  return { template, cron: s.cron_expr, tz: s.timezone, interval: s.interval_min, enabled: s.enabled };
};

test("F1 复杂多步自动化仅改名后执行语义不变，仅改时间后其余配置不变", async () => {
  await withHub(async (hub) => {
    const { rt, api } = hub;
    agent(rt, "a1", {
      platform: "claude-code",
      model_catalog: ["m-x", "m-y"].map((id) => ({ id, thinking_values: ["low", "medium", "high"] })),
    });
    for (const id of ["a2", "a3"]) agent(rt, id);
    await createSchedule(api, {
      id: "complex",
      name: "复杂链路",
      cron_expr: "15 9 * * 1-5",
      timezone: "Asia/Tokyo",
      task_template: {
        steps: [
          { name: "采集", agents: ["a1"], instruction: "收集", model: "m-x", thinking_level: "high", receipt_schema: OBJ_SCHEMA, gate_rule: { source: "data", field: "count", op: "gt", value: 0 }, gate: true },
          { name: "并行复核", agents: ["a2", "a3"], instruction: "复核" },
        ],
        summarize_by: "a1",
        summarize_prompt: "汇总要点",
        summarize_model: "m-y",
        summarize_receipt_schema: OBJ_SCHEMA,
        notify_mode: "rule",
        notify_rule: { source: "data", field: "count", op: "gt", value: 3, bark: { level: "timeSensitive", group: "ops" } },
        input_text: "按流程执行",
        params: { team: "alpha" },
        priority: 7,
        max_retries: 2,
        timeout_sec: 900,
      },
    });
    const before = snapshot(rt, "complex");
    await editThroughForm(hub, "complex", (d) => {
      d.name = "改过名的链路";
    });
    assert.deepEqual(snapshot(rt, "complex"), before);
    assert.equal(rt.store.getSchedule("__hub__", "complex").name, "改过名的链路");

    await editThroughForm(hub, "complex", (d) => {
      d.human = cronToHumanState("30 7 * * *", 1440);
    });
    const after = snapshot(rt, "complex");
    assert.equal(after.cron, "30 7 * * *");
    assert.equal(after.tz, "Asia/Tokyo");
    assert.deepEqual(after.template, before.template);
  });
});

test("F3 经 API 配置的步级思考等级，即使界面不提供该控件，改名后也不丢失", async () => {
  await withHub(async (hub) => {
    const { rt, api } = hub;
    agent(rt, "a1");
    await createSchedule(api, {
      id: "api-thinking",
      name: "API 配置",
      cron_expr: "0 9 * * *",
      task_template: { steps: [{ agents: ["a1"], thinking_level: "high" }], input_text: "处理" },
    });
    assert.equal(rt.store.getSchedule("__hub__", "api-thinking").task_template.steps[0].thinking_level, "high");
    await editThroughForm(hub, "api-thinking", (d) => {
      d.name = "只改名";
    });
    assert.equal(rt.store.getSchedule("__hub__", "api-thinking").task_template.steps[0].thinking_level, "high");
  });
});

test("F2 事件触发与带密钥检查的负责人协作，改名后触发器、密钥与护栏不变", async () => {
  await withHub(async (hub) => {
    const { rt, api } = hub;
    agent(rt, "lead", { role: "leader" });
    agent(rt, "w1");
    await createSchedule(api, {
      id: "evt",
      name: "事件任务",
      task_template: {
        steps: [{ agents: ["w1"] }],
        input_text: "处理事件",
        trigger: { type: "event", debounce_sec: 30, debounce_mode: "sliding", dedup_window_sec: 600, max_wait_sec: 1200, allowed_actions: ["fire"] },
        notify_mode: "receipt",
      },
    });
    await createSchedule(api, {
      id: "coord",
      name: "协作检查",
      every: "2h",
      task_template: {
        steps: [{ agents: ["lead"] }],
        input_text: "处理新条目",
        coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4, allowed_agents: ["w1"], deadline_sec: 5400 },
        check: {
          type: "http",
          url: "https://example.com/items?q={params.q}",
          headers: { Authorization: "Bearer {secret:params.tok}" },
          pick: "$.items",
          dedup_key: "$.id",
          inject_fields: ["id", "title"],
        },
        params: { q: "bug", tok: "KEEP-THIS-SECRET", note: "api-only" },
      },
    });
    for (const id of ["evt", "coord"]) {
      const before = snapshot(rt, id);
      await editThroughForm(hub, id, (d) => {
        d.name = `${d.name}-renamed`;
      });
      assert.deepEqual(snapshot(rt, id), before, `${id} 改名后配置变化`);
    }
    assert.equal(rt.store.getSchedule("__hub__", "coord").task_template.params.tok, "KEEP-THIS-SECRET");
  });
});

test("G1 静默自管自动化只停超时提醒：打卡与失败归档照常，失败推送行为不变", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    const alerts = [];
    rt.notifier._dispatchAlert = (a) => alerts.push(a.event.type);
    rt.schedules.recordEdgeRun("w1", "self", { name: "自管巡检", every: "30m", outcome: "completed" }, { now: Date.now() - 3 * HOUR });
    const res = await api("PUT", "/api/v1/schedules/self", { enabled: false, agent_id: "w1" });
    assert.ok(res.status < 300, JSON.stringify(res.body));

    rt.schedules.tick(Date.now());
    assert.ok(!alerts.includes("schedule.missed"));
    assert.equal((await state()).schedules.find((s) => s.id === "self").health, "paused");

    const run = rt.schedules.recordEdgeRun("w1", "self", { outcome: "failed", error: "still runs" });
    assert.equal(run.muted, true);
    assert.equal(run.task?.state, "failed", "静默不等于停止执行或丢弃结果");
    assert.ok(alerts.includes("task.failed"), "静默开关不应改变任务失败推送（界面文案需如实说明）");
  });
});

function renderSchedules(st, patch = {}) {
  setState({ state: st, scheduleFilter: "all", scheduleSearch: "", scheduleGroupMode: "source", collapsedScheduleDeviceIds: [], ...patch });
  const el = mockEl();
  renderSchedulesView(el, async () => {});
  return el.innerHTML;
}

test("G2 自管项是提醒开关、中台项是暂停开关，文字可见且暂停的事件不显示等待中", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    rt.schedules.recordEdgeRun("w1", "self", { name: "自管巡检", every: "1d", outcome: "completed" });
    await createSchedule(api, { id: "hubjob", name: "中台日报", cron_expr: "0 9 * * *", task_template: { steps: [{ agents: ["w1"] }], input_text: "写日报" } });
    await createSchedule(api, { id: "evt", name: "事件任务", task_template: { steps: [{ agents: ["w1"] }], input_text: "处理事件", trigger: { type: "event" } } });
    await api("PUT", "/api/v1/schedules/evt", { enabled: false });
    const st = await state();

    const only = (id) => textOf(renderSchedules({ ...st, schedules: st.schedules.filter((s) => s.id === id) }));
    assert.match(only("self"), /关闭逾期提醒/);
    assert.doesNotMatch(only("self"), /暂停运行/);
    assert.match(only("hubjob"), /暂停运行/);
    assert.doesNotMatch(only("evt"), /等待事件推送|等待触发/);
  });
});

test("G3 按电脑名搜索能找到它参与的多步自动化", async () => {
  await withHub(async ({ rt, api, state }) => {
    rt.store.upsertDevice({ id: "study", name: "书房迷你主机" });
    agent(rt, "cloud");
    agent(rt, "dw", { kind: "device-worker", device_id: "study", worker_key: "dw", name: "编码工具" });
    await createSchedule(api, {
      id: "multi",
      name: "周报链路",
      cron_expr: "0 9 * * 1",
      task_template: { steps: [{ agents: ["cloud"] }, { agents: ["dw"] }], input_text: "写周报" },
    });
    const html = renderSchedules(await state(), { scheduleSearch: "书房" });
    assert.ok(html.includes("__hub__:::multi"), "按电脑名搜索漏掉了多步自动化");
  });
});

/* ---------------- 附件与重复提交 ---------------- */

function mockControl(attrs, extra = {}) {
  const handlers = {};
  return {
    disabled: false,
    getAttribute: (k) => attrs[k] ?? null,
    setAttribute: () => {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
    fire(type) {
      if (this.disabled) return undefined;
      return handlers[type]?.({ preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this });
    },
    ...extra,
  };
}

async function withStubbedFetch(responder, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push(String(url));
    return responder(String(url), opts);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

const okResponse = () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

function pendingState(task) {
  return { agents: [], devices: [], tasks: [task], threads: [], pending_actions: [task], pending_confirms: [], playbooks: [], schedules: [] };
}

const fakeTask = (id, state) => ({
  id,
  context_id: `ctx_${id}`,
  to_agent_id: "w1",
  title: id,
  state,
  messages: [],
  attachments: [],
  created_at: Date.now(),
  updated_at: Date.now(),
});

test("H1 实时刷新后首页回复里待上传的附件仍在；发送失败不清空", async () => {
  const task = fakeTask("tsk_keepfile", "input-required");
  const st = pendingState(task);
  const input = mockControl({ "data-reply-file-input": task.id }, { files: [{ name: "draft-proof.pdf", size: 10, lastModified: 1 }], value: "" });
  renderHome(st, {}, mockEl({ "[data-reply-file-input]": [input] }));
  input.fire("change");
  assert.ok(renderHome(st).includes("draft-proof.pdf"), "刷新后附件丢失");

  const form = mockControl({ "data-reply-form": task.id });
  const realFormData = globalThis.FormData;
  globalThis.FormData = class {
    get(k) {
      return k === "reply" ? "补充说明" : null;
    }
  };
  try {
    renderHome(st, {}, mockEl({ "[data-reply-form]": [form] }));
    await withStubbedFetch(
      () => ({ ok: false, status: 500, json: async () => ({ ok: false, message: "upload failed" }) }),
      async () => {
        await form.fire("submit");
      }
    );
  } finally {
    globalThis.FormData = realFormData;
  }
  assert.ok(renderHome(st).includes("draft-proof.pdf"), "发送失败后附件被清掉");
});

test("H2 提交中的审批按钮连点两次只发一次请求", async () => {
  const task = fakeTask("tsk_double", "auth-required");
  const btn = mockControl({ "data-decide-approve": task.id });
  renderHome(pendingState(task), {}, mockEl({ "[data-decide-approve]": [btn] }));
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await withStubbedFetch(
    async () => {
      await gate;
      return okResponse();
    },
    async (calls) => {
      const first = btn.fire("click");
      const second = btn.fire("click");
      release();
      await Promise.all([first, second]);
      assert.equal(calls.filter((u) => u.includes("/approvals/")).length, 1);
    }
  );
});

test("H3 提交中的回复表单重复提交只回复一次", async () => {
  const task = fakeTask("tsk_double_reply", "input-required");
  const form = mockControl({ "data-reply-form": task.id });
  const realFormData = globalThis.FormData;
  globalThis.FormData = class {
    get(k) {
      return k === "reply" ? "同一条回复" : null;
    }
  };
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    renderHome(pendingState(task), {}, mockEl({ "[data-reply-form]": [form] }));
    await withStubbedFetch(
      async () => {
        await gate;
        return okResponse();
      },
      async (calls) => {
        const first = form.fire("submit");
        const second = form.fire("submit");
        release();
        await Promise.all([first, second]);
        assert.equal(calls.filter((u) => u.endsWith("/reply")).length, 1);
      }
    );
  } finally {
    globalThis.FormData = realFormData;
  }
});

/* ---------------- 分页、计数与过期操作 ---------------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

// 浏览器里的相对路径请求转发到隔离 Hub，让页面自己的分页与操作代码走真实接口
async function withBrowserFetch(rt, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, opts = {}) => {
    if (!String(url).startsWith("/")) return realFetch(url, opts);
    calls.push(String(url));
    return realFetch(`${rt.url}${url}`, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${TOKEN}` } });
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("I1 超过单页的审批可翻页取全；翻页拿到的项被别处处理后不再残留", async () => {
  await withHub(async ({ rt, api, state }) => {
    rt.store.upsertDevice({ id: "d1", name: "机器" });
    agent(rt, "w1");
    rt.store.touchAgentSeen("w1", Date.now());
    const all = [];
    for (let i = 0; i < 130; i += 1) {
      const t = dispatch(rt, "w1", `批量审批 ${i}`);
      needsApproval(rt, t);
      setColumns(rt, "tasks", t.id, { created_at: Date.now() - (130 - i) * 1000 });
      all.push(t.id);
    }
    const st = await state();
    assert.ok(st.pending_actions.length < 130);
    assert.match(textOf(renderHome(st)), /至少|130/);
    const more = mockControl({});
    const el = mockEl();
    el.querySelector = (sel) => (sel === "#home-load-more-pending" ? more : null);
    const count = (html) => all.filter((id) => html.includes(`data-decide-approve="${id}"`)).length;

    await withBrowserFetch(rt, async (calls) => {
      renderHome(st, {}, el);
      more.fire("click");
      let html = "";
      for (let i = 0; i < 100 && count(html) < 130; i += 1) {
        await tick();
        html = renderHome(st);
      }
      assert.ok(calls.some((u) => u.startsWith("/api/v1/state/pending")), "没有发起分页请求");
      assert.equal(count(html), 130, "翻页后仍有审批不可达");

      const victim = all[all.length - 1];
      const res = await api("POST", `/api/v1/approvals/${victim}/decide`, { decision: "deny", note: "别处处理" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const fresh = renderHome(await state());
      assert.ok(!fresh.includes(`data-decide-approve="${victim}"`), "别处已处理的审批仍可点击");
    });
  });
});

test("I2 同一自动化扇出两个审批只算一件事", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    agent(rt, "w2");
    await createSchedule(api, { id: "fan", name: "扇出发布", cron_expr: "0 9 * * *", task_template: { steps: [{ agents: ["w1", "w2"] }], input_text: "发布" } });
    rt.schedules.triggerHubSchedule("fan");
    const tasks = rt.store.listTasks({ limit: 10 });
    assert.equal(tasks.length, 2);
    for (const t of tasks) needsApproval(rt, t);
    const vm = buildHomeViewModel(await state());
    assert.equal(vm.todoSummary.badgeCount, 1, JSON.stringify(vm.todoGroups.map((g) => g.key)));
    assert.equal(vm.todoGroups.length, 1);
    assert.equal(vm.todoGroups[0].authTasks.length, 2);
  });
});

test("I3 租约有效的执行中任务，仅因超过轮询窗口不应变成需要机主处理", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    const t = dispatch(rt, "w1", "长时间执行", { timeoutSec: 3600 });
    claim(rt, t);
    setColumns(rt, "agents", "w1", { last_seen_at: Date.now() - 10 * 60_000 });
    assert.ok(rt.store.getTask(t.id).lease_until > Date.now());
    const vm = buildHomeViewModel(await state());
    assert.equal(vm.todoSummary.badgeCount, 0, vm.todoGroups.map((g) => g.metaLabel).join(","));
  });
});

test("机主明确拒绝后，首页允许知晓，不再引导立即重试", async () => {
  await withHub(async ({ rt, api, state }) => {
    agent(rt, "w1");
    const task = dispatch(rt, "w1", "审批拒绝");
    needsApproval(rt, task);
    const request_id = rt.taskService.getTaskDetail(task.id).messages.find(m => m.kind === "auth_request").data.request_id;
    const res = await api("POST", `/api/v1/approvals/${task.id}/decide`, { decision: "deny", request_id });
    assert.equal(res.status, 200);
    assert.equal(rt.store.getTask(task.id).state, "rejected");
    const html = renderHome(await state());
    assert.ok(html.includes(`data-resolve-task="${task.id}"`));
    assert.ok(!html.includes(`data-retry-task="${task.id}"`));
  });
});

test("I4 旧页面用过期请求号批准新一轮审批会被拒绝", async () => {
  await withHub(async ({ rt, api }) => {
    agent(rt, "w1");
    const t = dispatch(rt, "w1", "两轮审批");
    needsApproval(rt, t, "第一轮");
    const requestId = () =>
      rt.taskService.getTaskDetail(t.id).messages.filter((m) => m.kind === "auth_request").at(-1)?.data?.request_id;
    const first = requestId();
    assert.ok(first);
    assert.equal((await api("POST", `/api/v1/approvals/${t.id}/decide`, { decision: "approve", request_id: first })).status, 200);
    needsApproval(rt, t, "第二轮：改为删除生产数据");
    const stale = await api("POST", `/api/v1/approvals/${t.id}/decide`, { decision: "approve", request_id: first });
    assert.ok(stale.status >= 400, `过期请求号放行了新操作，HTTP ${stale.status}`);
    assert.equal(rt.store.getTask(t.id).state, "auth-required");
  });
});

test("I5 断线期间首页审批按钮不发请求", async () => {
  homeView.clearHomeTransientState?.();
  const task = fakeTask("tsk_offline", "auth-required");
  const btn = mockControl({ "data-decide-approve": task.id });
  renderHome(pendingState(task), { pollConnected: false }, mockEl({ "[data-decide-approve]": [btn] }));
  await withStubbedFetch(okResponse, async (calls) => {
    await btn.fire("click");
    await tick();
    assert.equal(calls.length, 0);
  });
  webStore.pollConnected = true;
});

test("I6 实时刷新后回复文字与审批备注草稿保留", () => {
  homeView.clearHomeTransientState?.();
  const task = fakeTask("tsk_draft", "input-required");
  const auth = fakeTask("tsk_note", "auth-required");
  const st = { ...pendingState(task), tasks: [task, auth], pending_actions: [task, auth] };
  const makeNodes = () => {
    const field = mockControl({}, { value: "" });
    const form = mockControl({ "data-reply-form": task.id }, { querySelector: () => field });
    const note = mockControl({ "data-auth-note": auth.id }, { value: "" });
    return { field, note, queries: { "[data-reply-form]": [form], "[data-auth-note]": [note] } };
  };
  // 与浏览器一致：同一容器，每次写入 innerHTML 都换一批空白节点
  let nodes = makeNodes();
  let html = "";
  const el = {
    ...mockEl(),
    querySelectorAll: (sel) => nodes.queries[sel] || [],
    get innerHTML() {
      return html;
    },
    set innerHTML(value) {
      html = value;
      nodes = makeNodes();
    },
  };
  renderHome(st, {}, el);
  nodes.field.value = "尚未发送的回复草稿";
  nodes.field.fire("input");
  nodes.note.value = "尚未提交的审批备注";
  nodes.note.fire("input");
  const typed = nodes.field;
  renderHome(st, {}, el);
  assert.notEqual(nodes.field, typed);
  assert.equal(nodes.field.value, "尚未发送的回复草稿");
  assert.equal(nodes.note.value, "尚未提交的审批备注");
});

test("I7 空回执：首页与详情结论一致，不当成普通成功交付", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    complete(rt, dispatch(rt, "w1", "以前的正常任务"));
    const t = dispatch(rt, "w1", "什么都没交付的任务");
    complete(rt, t, { summary: "", text: "" });
    const detail = rt.taskService.getThread(t.context_id);
    const detailText = JSON.stringify(buildThreadViewModel(detail));
    assert.ok(/空回执|未收到有效交付/.test(detailText), "详情页应识别为空回执（前置条件）");
    const html = renderHome(await state());
    const at = html.indexOf(`data-view-thread="${t.context_id}"`);
    if (at >= 0) {
      const row = textOf(html.slice(at, html.indexOf("data-view-thread=", at + 20) > 0 ? html.indexOf("data-view-thread=", at + 20) : at + 900));
      assert.match(row, /空回执|未收到|没有交付|无交付/, `首页将空回执显示为：${row.slice(0, 160)}`);
    }
  });
});

test("I8 只用自动化、没有任务记录的老用户不重走首次引导", async () => {
  await withHub(async ({ rt, state }) => {
    agent(rt, "w1");
    for (let day = 5; day >= 0; day -= 1) {
      rt.schedules.recordEdgeRun(
        "w1",
        "daily",
        { name: "每日巡检", every: "1d", outcome: "completed" },
        { now: Date.now() - day * 24 * HOUR }
      );
    }
    const vm = buildHomeViewModel(await state());
    assert.equal(vm.onboarding.show, false, `已打卡多次仍进入引导阶段 ${vm.onboarding.phase}`);
  });
});
