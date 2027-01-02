import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { getAgentQueueDepthMap } from "../src/core/hub-health.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { McpEventService } from "../src/core/mcp-events.mjs";
import { WakeChannelScheduler } from "../src/core/wake-channels.mjs";
import { api } from "../src/web/api.js";
import { renderThreadListSidebar } from "../src/web/components/thread-list.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { store } from "../src/web/state.js";
import { buildThreadListModel, buildThreadViewModel } from "../src/web/thread-view-model.js";
import { clearHomeTransientState, renderHomeView } from "../src/web/views/home.js";
import { renderThreadsView, resetThreadsViewState } from "../src/web/views/threads.js";

function createMockElement(tag = "div", { attrs = {}, text = "" } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  return {
    tagName: tag.toUpperCase(),
    disabled: false,
    isConnected: true,
    value: "",
    textContent: text,
    innerHTML: "",
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; },
    },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    setAttribute(k, v) { attrMap.set(k, String(v)); },
    removeAttribute(k) { attrMap.delete(k); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    async dispatch(ev, extra = {}) {
      const event = {
        preventDefault() {},
        stopPropagation() {},
        target: this,
        currentTarget: this,
        ...extra,
      };
      for (const fn of listeners.get(ev) || []) {
        await fn(event);
      }
    },
    closest() { return null; },
    matches() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function createHtmlContainer() {
  let html = "";
  let listCancelBtns = [];
  let detailCancelTaskBtns = [];
  let detailCancelThreadBtns = [];
  let homeCancelThreadBtns = [];
  let homeCancelTaskBtns = [];

  function parseAttrs(tagStr) {
    const out = {};
    for (const m of tagStr.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
      out[m[1]] = m[2];
    }
    return out;
  }

  function rebuild() {
    listCancelBtns = [...html.matchAll(/<button\b[^>]*data-list-cancel-thread="[^"]+"[^>]*>/g)].map((m) =>
      createMockElement("button", { attrs: parseAttrs(m[0]) })
    );
    detailCancelTaskBtns = [...html.matchAll(/<button\b[^>]*data-cancel-task="[^"]+"[^>]*>/g)].map((m) =>
      createMockElement("button", { attrs: parseAttrs(m[0]) })
    );
    detailCancelThreadBtns = [...html.matchAll(/<button\b[^>]*data-cancel-thread="[^"]+"[^>]*>/g)].map((m) =>
      createMockElement("button", { attrs: parseAttrs(m[0]) })
    );
    homeCancelThreadBtns = [...html.matchAll(/<button\b[^>]*data-home-cancel-thread="[^"]+"[^>]*>/g)].map((m) =>
      createMockElement("button", { attrs: parseAttrs(m[0]) })
    );
    homeCancelTaskBtns = detailCancelTaskBtns;
  }

  const scrollEl = {
    scrollTop: 0,
    _html: "",
    set innerHTML(v) {
      this._html = String(v || "");
      listCancelBtns = [...this._html.matchAll(/<button\b[^>]*data-list-cancel-thread="[^"]+"[^>]*>/g)].map((m) =>
        createMockElement("button", { attrs: parseAttrs(m[0]) })
      );
    },
    get innerHTML() { return this._html || html; },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === "[data-list-cancel-thread]") return listCancelBtns;
      return [];
    },
  };

  return {
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = String(v || "");
      rebuild();
    },
    get listCancelBtns() { return listCancelBtns; },
    get detailCancelTaskBtns() { return detailCancelTaskBtns; },
    get detailCancelThreadBtns() { return detailCancelThreadBtns; },
    get homeCancelThreadBtns() { return homeCancelThreadBtns; },
    get homeCancelTaskBtns() { return homeCancelTaskBtns; },
    contains() { return false; },
    addEventListener() {},
    querySelector(sel) {
      if (sel === "[data-thread-list-scroll]") return scrollEl;
      if (sel === "[data-thread-detail]") return this;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-list-cancel-thread]") return listCancelBtns;
      if (sel === "[data-cancel-task]") return detailCancelTaskBtns;
      if (sel === "[data-cancel-thread]") return detailCancelThreadBtns;
      if (sel === "[data-home-cancel-thread]") return homeCancelThreadBtns;
      return [];
    },
  };
}

test("端到端: 豆包(poll 云端节点)排队中任务取消后进入 canceled、不可再被认领、队列释放且记录可删除", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cancel-queued-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_cancel" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_cancel" });
    const doubaoCreated = await owner.post("/api/v1/agents", {
      id: "doubao",
      platform: "workbuddy",
      name: "豆包",
      role: "worker",
    });
    const doubao = new GatewayClient(rt.url, { token: doubaoCreated.token });

    const museCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const muse = new GatewayClient(rt.url, { token: museCreated.token });

    const otherLeaderCreated = await owner.post("/api/v1/agents", {
      id: "other-leader",
      platform: "muse",
      name: "其他总管",
      role: "leader",
    });
    const otherLeader = new GatewayClient(rt.url, { token: otherLeaderCreated.token });

    // 1) 机主派单给豆包，处于 submitted 排队状态
    const d1 = await owner.dispatchTask({
      to: "doubao",
      title: "汇报你的环境",
      input_text: "请汇报你的运行环境",
    });
    const t1 = d1.tasks[0];
    assert.equal(t1.state, "submitted");
    assert.equal(getAgentQueueDepthMap(rt.store).get("doubao"), 1);

    const checkBefore = await doubao.get("/api/v1/agents/doubao/check");
    assert.equal(checkBefore.pending_count, 1);
    assert.equal(checkBefore.tasks[0].id, t1.id);

    const pollBefore = await doubao.get("/api/v1/agents/doubao/poll?timeout=0");
    assert.equal(pollBefore.tasks.length, 1);

    // 活跃排队任务时删除记录必须被拦截（删除不能冒充取消）
    await assert.rejects(
      () => owner.deleteThread(d1.context_id),
      (err) => err.status === 409 && err.code === "active_thread_forbidden"
    );

    // 豆包本人与无关 Leader 无权取消机主派发的任务
    await assert.rejects(
      () => doubao.cancelTask(t1.id, "worker try cancel"),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => otherLeader.cancelTask(t1.id, "other leader try cancel"),
      (err) => err.status === 403
    );

    // 机主取消排队中的任务
    const canceledRes = await owner.cancelTask(t1.id, "排队太久取消");
    assert.equal(canceledRes.task.state, "canceled");
    assert.ok(canceledRes.task.completed_at > 0);
    assert.equal(getAgentQueueDepthMap(rt.store).get("doubao") || 0, 0, "取消后队列深度必须归零");

    // 豆包再轮询/检查收件箱不会拿到已取消任务，竞态 claimTaskById 与 claimNext 均被拒绝/返回 null
    const checkAfter = await doubao.get("/api/v1/agents/doubao/check");
    assert.equal(checkAfter.pending_count, 0);
    assert.deepEqual(checkAfter.tasks, []);

    const pollAfter = await doubao.get("/api/v1/agents/doubao/poll?timeout=0");
    assert.deepEqual(pollAfter.tasks, []);

    await assert.rejects(
      () => doubao.claimTask(t1.id),
      (err) => err.status === 409 && err.code === "invalid_state"
    );
    const claimNextRes = await doubao.post("/api/v1/tasks/claim", {});
    assert.equal(claimNextRes.task, null);

    // 取消进入终态后，删除整条历史记录才被允许
    const delRes = await owner.deleteThread(d1.context_id);
    assert.equal(delRes.deleted, true);

    // 2) 发起方 Leader 派单给豆包 -> 发起方自己可以取消，非发起方不可取消
    const d2 = await muse.dispatchTask({
      to: "doubao",
      title: "由总管派发的排队任务",
      input_text: "test",
    });
    const t2 = d2.tasks[0];
    await assert.rejects(
      () => otherLeader.cancelTask(t2.id, "forbidden"),
      (err) => err.status === 403
    );
    const leaderCancel = await muse.cancelTask(t2.id, "总管取消");
    assert.equal(leaderCancel.task.state, "canceled");
    assert.equal(getAgentQueueDepthMap(rt.store).get("doubao") || 0, 0);

    // 3) 运行中本地设备任务取消仍完整走原有链路（canceled_task_ids 控制信号 + 拒绝迟到心跳与回执）
    const devCreated = await pairTestDevice(owner, { id: "mba-test", name: "MBA", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });
    await devClient.syncDevice("mba-test", [{ key: "codex", name: "Codex", summary: "本地执行" }]);
    const d3 = await owner.dispatchTask({
      to: "mba-test--codex",
      title: "运行中任务取消回归",
      input_text: "work",
    });
    const t3 = d3.tasks[0];
    const claimed3 = await devClient.claimTask(t3.id);
    assert.equal(claimed3.task.state, "working");
    await owner.cancelTask(t3.id, "取消运行中任务");
    const ctrlPoll = await devClient.pollDevice("mba-test", {
      timeout: 0,
      mode: "control_only",
      activeTaskIds: [t3.id],
    });
    assert.ok(Array.isArray(ctrlPoll.canceled_task_ids) && ctrlPoll.canceled_task_ids.includes(t3.id), "运行中任务取消必须通过 canceled_task_ids 通知设备");
    await assert.rejects(
      () => devClient.heartbeat(t3.id, { claimToken: claimed3.task.claim_token }),
      (err) => err.status === 409 && err.code === "invalid_state"
    );
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端: POST /api/v1/threads/:contextId/cancel 原子取消扇出/协作流/协作链并严格防越权", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cancel-thread-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_thread" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_thread" });
    const a1 = await owner.post("/api/v1/agents", { id: "doubao", platform: "workbuddy", name: "豆包", role: "worker" });
    const a2 = await owner.post("/api/v1/agents", { id: "qwen", platform: "qwen", name: "千问", role: "worker" });
    const l1 = await owner.post("/api/v1/agents", { id: "leader-a", platform: "muse", name: "总管A", role: "leader" });
    const l2 = await owner.post("/api/v1/agents", { id: "leader-b", platform: "muse", name: "总管B", role: "leader" });
    const devCreated = await pairTestDevice(owner, { id: "mac-1", name: "Mac", max_concurrent: 2 });

    const leaderA = new GatewayClient(rt.url, { token: l1.token });
    const leaderB = new GatewayClient(rt.url, { token: l2.token });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });
    const workerDoubao = new GatewayClient(rt.url, { token: a1.token });
    const workerQwen = new GatewayClient(rt.url, { token: a2.token });

    // 1) 并行扇出多任务（一个 submitted、一个 working）一键线程取消
    const fanout = await leaderA.dispatchTask({
      to: ["doubao", "qwen"],
      title: "并行扇出测试",
      input_text: "请并行回答",
    });
    assert.equal(fanout.tasks.length, 2);
    const doubaoTask = fanout.tasks.find((t) => t.to_agent_id === "doubao");
    const qwenTask = fanout.tasks.find((t) => t.to_agent_id === "qwen");
    // qwen 先认领进入 working，doubao 仍在 submitted
    const claimedQwen = await workerQwen.claimTask(qwenTask.id);
    assert.equal(claimedQwen.task.state, "working");

    // 非发起方 Leader B 和设备凭证无权取消
    await assert.rejects(
      () => leaderB.post(`/api/v1/threads/${encodeURIComponent(fanout.context_id)}/cancel`, { reason: "nope" }),
      (err) => err.status === 403
    );
    await assert.rejects(
      () => devClient.post(`/api/v1/threads/${encodeURIComponent(fanout.context_id)}/cancel`, { reason: "nope" }),
      (err) => err.status === 403
    );

    // 发起方 Leader A 一键取消整个并行线程
    const fanCancel = await leaderA.post(`/api/v1/threads/${encodeURIComponent(fanout.context_id)}/cancel`, {
      reason: "批量取消测试",
    });
    assert.equal(fanCancel.ok, true);
    assert.equal(fanCancel.canceled_count, 2);
    assert.equal(rt.store.getTask(doubaoTask.id).state, "canceled");
    assert.equal(rt.store.getTask(qwenTask.id).state, "canceled");
    assert.equal(getAgentQueueDepthMap(rt.store).get("doubao") || 0, 0);

    // 运行中已被取消的任务后续提交回执必须 409 拒绝
    await assert.rejects(
      () => workerQwen.complete(qwenTask.id, { summary: "late", text: "late", claimToken: claimedQwen.task.claim_token }),
      (err) => err.status === 409
    );
    // 已终态线程再次取消返回 409 terminal_thread
    await assert.rejects(
      () => owner.post(`/api/v1/threads/${encodeURIComponent(fanout.context_id)}/cancel`, {}),
      (err) => err.status === 409 && err.code === "terminal_thread"
    );

    // 2) 多步协作流（workflow_run）通过 cancelThread 终止，绝不误标 paused_error
    const wfStart = await owner.post("/api/v1/workflows/runs", {
      title: "两步流程测试",
      goal_text: "先起草再汇总",
      steps: [
        { key: "draft", name: "起草", agents: ["doubao"], instruction: "写初稿" },
        { key: "review", name: "复核", agents: ["qwen"], instruction: "复核" },
      ],
    });
    const wfCancel = await owner.post(`/api/v1/threads/${encodeURIComponent(wfStart.context_id)}/cancel`, {
      reason: "列表一键终止流程",
    });
    assert.equal(wfCancel.ok, true);
    assert.deepEqual(wfCancel.canceled_workflow_ids, [wfStart.workflow_run.id]);
    assert.equal(rt.store.getWorkflowRun(wfStart.workflow_run.id).status, "canceled");
    assert.equal(rt.store.getTask(wfStart.tasks[0].id).state, "canceled");

    // 3) 负责人异步协作链通过 cancelThread 停止并级联取消轮次任务
    const coordStart = await owner.dispatchTask({
      to: ["leader-a"],
      title: "负责人协作测试",
      input_text: "请拆解任务",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4 },
    });
    const coordCancel = await owner.post(`/api/v1/threads/${encodeURIComponent(coordStart.context_id)}/cancel`, {
      reason: "列表一键停止协作",
    });
    assert.equal(coordCancel.ok, true);
    assert.deepEqual(coordCancel.stopped_coordinator_ids, [coordStart.tasks[0].id]);
    assert.equal(rt.store.getTask(coordStart.tasks[0].id).state, "canceled");

    // 4) 混合权限线程：Leader A 发起 1 条、机主同线程追加 1 条，Leader A 调 cancelThread 必须整体 403 且绝不部分取消
    const mixed1 = await leaderA.dispatchTask({
      to: "doubao",
      title: "混合权限测试",
      input_text: "leaderA task",
    });
    const mixed2 = await owner.dispatchTask({
      to: "qwen",
      context_id: mixed1.context_id,
      title: "机主追加",
      input_text: "owner task",
    });
    await assert.rejects(
      () => leaderA.post(`/api/v1/threads/${encodeURIComponent(mixed1.context_id)}/cancel`, {}),
      (err) => err.status === 403
    );
    assert.equal(rt.store.getTask(mixed1.tasks[0].id).state, "submitted", "403 后绝不可部分取消");
    assert.equal(rt.store.getTask(mixed2.tasks[0].id).state, "submitted");

    // 机主可以完整取消混合线程
    const mixedCancel = await owner.post(`/api/v1/threads/${encodeURIComponent(mixed1.context_id)}/cancel`, {});
    assert.equal(mixedCancel.canceled_count, 2);
    assert.equal((await workerDoubao.get("/api/v1/agents/doubao/check")).pending_count, 0);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("后端清理: 唯一排队任务被取消后，MCP Events 与 WakeChannels 立即清理残留定时器", () => {
  // 1) McpEventService: task.canceled 清理收件箱变空后的 coalesce / recheck / retry 定时器
  let hasClaimable = false;
  const fakeStore = {
    getAgent: () => ({ id: "cloud-1", enabled: true, role: "worker" }),
    listTasks: () => (hasClaimable ? [{ id: "t1", state: "submitted" }] : []),
  };
  const mcpEvents = new McpEventService({
    store: fakeStore,
    serverSecret: Buffer.from("0123456789abcdef0123456789abcdef"),
  });
  mcpEvents._subIdsByActor.set("cloud-1", new Set(["sub_1"]));
  mcpEvents._coalesceTimers.set("sub_1", setTimeout(() => {}, 60_000));
  mcpEvents._recheckTimers.set("sub_1", setTimeout(() => {}, 60_000));
  mcpEvents._retryTimers.set("sub_1", setTimeout(() => {}, 60_000));

  mcpEvents.handleEvent({ type: "task.canceled", taskId: "tsk_1", agentId: "cloud-1" });
  assert.equal(mcpEvents._coalesceTimers.size, 0, "收件箱变空后必须清理合并窗定时器");
  assert.equal(mcpEvents._recheckTimers.size, 0, "收件箱变空后必须清理复查定时器");
  assert.equal(mcpEvents._retryTimers.size, 0, "收件箱变空后必须清理重试定时器");
  mcpEvents.stop();

  // 2) WakeChannelScheduler: task.canceled 且无待办时取消 post-receipt recheck 定时器
  const wake = new WakeChannelScheduler({
    store: fakeStore,
    taskService: { checkAgentInbox: () => ({ pending_count: 0, leader_updates_count: 0 }) },
  });
  wake._recheckTimers.set("cloud-1", setTimeout(() => {}, 60_000));
  wake.handleEvent({ type: "task.canceled", taskId: "tsk_1", agentId: "cloud-1" });
  assert.equal(wake._recheckTimers.size, 0, "取消任务清空收件箱后必须清理 15s 复查定时器");
  wake.stop();
});

test("前端视图与交互: 排队/运行中/待回复/扇出任务在详情、列表与首页均提供清晰取消入口且不与删除混淆", async () => {
  const agentMap = new Map([
    ["doubao", { id: "doubao", name: "豆包", role: "worker", online: true, enabled: true }],
    ["qwen", { id: "qwen", name: "千问", role: "worker", online: false, enabled: true }],
  ]);

  // 1) 复现截图场景：单条排队中直派任务「汇报你的环境」
  const queuedDetail = {
    context_id: "ctx_doubao_1",
    title: "汇报你的环境",
    updated_at: Date.now(),
    tasks: [
      {
        id: "tsk_doubao_1",
        context_id: "ctx_doubao_1",
        from_node: "owner",
        to_agent_id: "doubao",
        title: "汇报你的环境",
        input_text: "汇报你的环境",
        state: "submitted",
        created_at: Date.now() - 116 * 60_000,
        updated_at: Date.now() - 116 * 60_000,
        messages: [],
      },
    ],
  };

  const vmQueued = buildThreadViewModel(queuedDetail, { agentMap });
  assert.equal(vmQueued.header.isActive, true);
  assert.equal(vmQueued.header.canDelete, false);
  assert.equal(vmQueued.header.canCancelTasks, true);
  assert.equal(vmQueued.header.singleCancelableTask?.id, "tsk_doubao_1");

  const detailHtml = renderThreadDetailView(vmQueued, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  // 头部必须直接展示「取消任务」主按钮（不藏进「···」菜单），节点行也有「取消」
  assert.ok(detailHtml.includes('data-cancel-task="tsk_doubao_1" data-cancel-task-state="submitted">取消任务</button>'));
  assert.ok(detailHtml.includes('class="btn btn-ghost btn-sm tr-node-cancel-btn" data-cancel-task="tsk_doubao_1"'));
  // 删除记录仍禁用且明确提示先点击「取消任务」后再删除，不冒充取消
  assert.ok(detailHtml.includes('data-delete-thread="ctx_doubao_1" disabled'));
  assert.ok(detailHtml.includes("请先点击「取消任务」后再删除"));

  // 取消后重新投影：状态变为「已取消」、删除记录解锁可用、无取消按钮残留
  const canceledDetail = {
    ...queuedDetail,
    tasks: [{ ...queuedDetail.tasks[0], state: "canceled", error_message: "在任务记录页取消任务", completed_at: Date.now() }],
  };
  const vmCanceled = buildThreadViewModel(canceledDetail, { agentMap });
  assert.equal(vmCanceled.header.overallStatusLabel, "已取消");
  assert.equal(vmCanceled.header.canDelete, true);
  assert.equal(vmCanceled.header.canCancelTasks, false);
  assert.equal(vmCanceled.resultSection?.stoppedTitle, "任务已取消");
  const canceledHtml = renderThreadDetailView(vmCanceled, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.equal(canceledHtml.includes('data-cancel-task="tsk_doubao_1"'), false);
  assert.equal(canceledHtml.includes('data-delete-thread="ctx_doubao_1" disabled'), false);

  // 2) 并行扇出多条未结束任务：头部「取消全部任务（2）」，节点行各自独立「取消」
  const fanoutDetail = {
    context_id: "ctx_fanout",
    title: "双成员并行调研",
    updated_at: Date.now(),
    tasks: [
      { id: "tf_1", context_id: "ctx_fanout", to_agent_id: "doubao", state: "submitted", title: "调研A", created_at: 1000, updated_at: 1000 },
      { id: "tf_2", context_id: "ctx_fanout", to_agent_id: "qwen", state: "working", title: "调研B", created_at: 1000, updated_at: 2000 },
    ],
  };
  const vmFanout = buildThreadViewModel(fanoutDetail, { agentMap });
  const fanoutHtml = renderThreadDetailView(vmFanout, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(fanoutHtml.includes('data-cancel-thread="ctx_fanout" data-cancel-thread-count="2">取消全部任务（2）</button>'));
  assert.ok(fanoutHtml.includes('data-cancel-task="tf_1"'));
  assert.ok(fanoutHtml.includes('data-cancel-task="tf_2"'));

  // 3) input-required 在详情页顶部卡片也显示「取消」按钮
  const askDetail = {
    context_id: "ctx_ask",
    title: "待回复任务",
    updated_at: Date.now(),
    tasks: [
      {
        id: "tsk_ask_1",
        context_id: "ctx_ask",
        to_agent_id: "doubao",
        state: "input-required",
        title: "需要补充",
        created_at: 1000,
        updated_at: 2000,
        messages: [{ kind: "question", body: "请选择版本" }],
      },
    ],
  };
  const askHtml = renderThreadDetailView(buildThreadViewModel(askDetail, { agentMap }), {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(askHtml.includes('data-action-zone'));
  const actionZoneSlice = askHtml.slice(askHtml.indexOf("data-action-zone"), askHtml.indexOf("data-process-section"));
  assert.ok(actionZoneSlice.includes('data-cancel-task="tsk_ask_1"'), "详情页待回复卡片应提供取消按钮");

  // 4) 左侧任务列表：排队/协作/流程卡片自带一步取消，已完成卡片无取消按钮，无 button 嵌套
  const listModel = buildThreadListModel(
    [
      { context_id: "ctx_q", title: "汇报你的环境", states: { submitted: 1 }, agents: ["doubao"], updated_at: 3000 },
      { context_id: "ctx_wf", title: "定时周报", states: { submitted: 1 }, agents: ["doubao"], workflow: { id: "wf_1", status: "running" }, updated_at: 2500 },
      { context_id: "ctx_coord", title: "总管调研", states: { working: 1 }, agents: ["doubao"], coordinator: { root_task_id: "tr_1", status: "running" }, updated_at: 2200 },
      { context_id: "ctx_done", title: "已完成记录", states: { completed: 1 }, agents: ["doubao"], updated_at: 1000 },
    ],
    { agentMap }
  );
  const sidebarHtml = renderThreadListSidebar({ listModel, selectedThreadId: "ctx_q", agentMap });
  assert.ok(sidebarHtml.includes('data-list-cancel-thread="ctx_q"'));
  assert.ok(sidebarHtml.includes('data-list-cancel-phase="queued"'));
  assert.ok(sidebarHtml.includes('data-list-cancel-thread="ctx_wf"'));
  assert.ok(sidebarHtml.includes('data-list-cancel-wf="wf_1"'));
  assert.ok(sidebarHtml.includes('data-list-cancel-thread="ctx_coord"'));
  assert.equal(sidebarHtml.includes('data-list-cancel-thread="ctx_done"'), false, "已完成记录不得出现取消按钮");
  // 验证无非法 <button>...<button> 嵌套
  assert.equal(/<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s.test(sidebarHtml), false, "列表卡片不得存在 button 嵌套");

  // 5) 交互闭环：点击列表「取消」和详情「取消任务」以及首页「正在进行/排队受阻」取消按钮
  const origApi = {
    listThreads: api.listThreads,
    getThread: api.getThread,
    getTaskActivities: api.getTaskActivities,
    cancelTask: api.cancelTask,
    cancelThread: api.cancelThread,
  };
  const origConfirm = globalThis.confirm;
  const origDoc = globalThis.document;
  const origState = { ...store };
  const calls = [];
  const confirmMsgs = [];

  try {
    globalThis.document = { getElementById: () => null };
    globalThis.confirm = (msg) => {
      confirmMsgs.push(String(msg || ""));
      return true;
    };
    api.listThreads = async () => ({
      threads: [{ context_id: "ctx_doubao_1", title: "汇报你的环境", states: { submitted: 1 }, agents: ["doubao"], updated_at: Date.now() }],
      next_cursor: null,
      has_more: false,
    });
    api.getThread = async () => ({ thread: queuedDetail });
    api.getTaskActivities = async () => ({ activities: [], next_after_id: 0 });
    api.cancelTask = async (id, reason) => {
      calls.push({ op: "cancelTask", id, reason });
      return { ok: true, task: { id, state: "canceled" } };
    };
    api.cancelThread = async (cid, reason) => {
      calls.push({ op: "cancelThread", cid, reason });
      return { ok: true, context_id: cid, canceled_count: 1 };
    };

    resetThreadsViewState();
    store.activeTab = "threads";
    store.threadFilter = "all";
    store.selectedThreadId = "ctx_doubao_1";
    store.selectedThreadDetail = queuedDetail;
    store.state = {
      agents: [...agentMap.values()],
      devices: [],
      controllers: [],
      threads: [],
      tasks: [],
    };

    const threadsContainer = createHtmlContainer();
    let refreshCount = 0;
    renderThreadsView(threadsContainer, async () => { refreshCount += 1; });
    await new Promise((r) => setTimeout(r, 20));
    renderThreadsView(threadsContainer, async () => { refreshCount += 1; });

    assert.ok(threadsContainer.listCancelBtns.length >= 1, "左侧列表应绑定取消按钮");
    assert.ok(threadsContainer.detailCancelTaskBtns.length >= 1, "右侧详情应绑定取消任务按钮");

    await threadsContainer.listCancelBtns[0].dispatch("click");
    assert.ok(calls.some((c) => c.op === "cancelThread" && c.cid === "ctx_doubao_1"), "列表点击取消应调用 api.cancelThread");
    assert.ok(confirmMsgs.some((m) => m.includes("排队中的任务")), "排队中任务应展示清晰非技术确认文案");

    await threadsContainer.detailCancelTaskBtns[0].dispatch("click");
    assert.ok(calls.some((c) => c.op === "cancelTask" && c.id === "tsk_doubao_1"), "详情头部点击取消应调用 api.cancelTask");
    assert.ok(refreshCount >= 2);

    // 首页「正在进行」列表与「排队受阻」卡片取消按钮闭环
    clearHomeTransientState();
    store.activeTab = "home";
    store.pollConnected = true;
    store.hasSyncedOnce = true;
    store.state = {
      seq: 10,
      agents: [
        { id: "doubao", name: "豆包", role: "worker", online: true, reachable: true, enabled: true },
        { id: "qwen", name: "千问", role: "worker", online: false, reachable: false, enabled: true },
      ],
      devices: [],
      controllers: [],
      threads: [
        { context_id: "ctx_doubao_1", title: "汇报你的环境", states: { submitted: 1 }, agents: ["doubao"], updated_at: Date.now() },
      ],
      active_tasks: [
        { id: "tsk_doubao_1", context_id: "ctx_doubao_1", to_agent_id: "doubao", state: "submitted", title: "汇报你的环境", created_at: Date.now() - 60_000, updated_at: Date.now() },
        { id: "tsk_qwen_blocked", context_id: "ctx_qwen_block", to_agent_id: "qwen", state: "submitted", title: "离线排队任务", created_at: Date.now() - 60_000, updated_at: Date.now() },
      ],
      pending_actions: [],
      pending_confirms: [],
      attention_failed: [],
      schedules: [],
      state_completeness: {
        pending_actions: { auth_total: 0, input_total: 0, auth_truncated: false, input_truncated: false },
        pending_confirms: { waiting_confirm_total: 0, paused_error_total: 0 },
        attention_failed: { total: 0 },
        active_tasks: { total: 2, truncated: false },
      },
    };
    const homeContainer = createHtmlContainer();
    renderHomeView(homeContainer, async () => { refreshCount += 1; });
    assert.equal(/<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s.test(homeContainer.innerHTML), false, "首页行不得存在 button 嵌套");
    assert.ok(homeContainer.homeCancelThreadBtns.length >= 1, "首页「正在进行」应展示取消按钮");
    assert.ok(homeContainer.homeCancelTaskBtns.some((b) => b.getAttribute("data-cancel-task") === "tsk_qwen_blocked"), "首页排队受阻卡片应展示取消任务按钮");

    await homeContainer.homeCancelThreadBtns[0].dispatch("click");
    assert.ok(calls.filter((c) => c.op === "cancelThread" && c.cid === "ctx_doubao_1").length >= 2, "首页点击取消应调用 api.cancelThread");

    const blockedBtn = homeContainer.homeCancelTaskBtns.find((b) => b.getAttribute("data-cancel-task") === "tsk_qwen_blocked");
    await blockedBtn.dispatch("click");
    assert.ok(calls.some((c) => c.op === "cancelTask" && c.id === "tsk_qwen_blocked"), "首页阻塞卡片点击取消应调用 api.cancelTask");
  } finally {
    Object.assign(api, origApi);
    globalThis.confirm = origConfirm;
    globalThis.document = origDoc;
    Object.assign(store, origState);
    resetThreadsViewState();
    clearHomeTransientState();
  }
});
