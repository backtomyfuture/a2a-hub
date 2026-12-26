// T3 Code 中间协作过程显示优化回归测试：
// 1. ISO 时间戳格式化、实时进度条最新活动排序与 bare stage 占位词过滤（消灭 NaN天前与进度卡死）；
// 2. 单节点直派（如 Muse -> T3 Code 整包编排）默认直接在「协作过程」呈现子任务与阶段进展时间线、长答复折叠与过程条数徽章；
// 3. 多节点协作折叠态摘要、Depth 2 过程置顶与重复需求/答复折叠、里程碑标签区分与跨批顺序号去重；
// 4. SSE task.activities_updated 对运行中节点与单节点终态晚到摘录实时刷新，同时保持多节点未展开旧节点零多余请求；
// 5. 英文（en）界面下 T3 过程预览、里程碑与时间线零中文泄漏。

import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/web/api.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { initLocale, setLocale } from "../src/web/i18n.js";
import { store } from "../src/web/state.js";
import { buildThreadViewModel, classifyProcessActivity } from "../src/web/thread-view-model.js";
import { formatClockTime, formatDateTime, formatRelativeTime } from "../src/web/utils.js";
import {
  invalidateTaskActivitiesCache,
  renderActivityItem,
  renderThreadsView,
  resetThreadsViewState,
} from "../src/web/views/threads.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 2000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeMiniEl() {
  return {
    innerHTML: "",
    textContent: "",
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    scrollTop: 0,
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getAttribute() { return null; },
  };
}

function makeIssue75Fixture() {
  const agentMap = new Map([
    ["mac-mini--t3", { id: "mac-mini--t3", name: "T3 Code", kind: "device-worker", device_id: "mac-mini", device_name: "mac-mini", platform: "t3", worker_key: "t3", online: true }],
    ["muse", { id: "muse", name: "Muse", role: "leader", online: true }],
  ]);
  const longReport = [
    "# Issue #75 多租户托管云服务实施方案",
    "",
    "**结论：建议推进托管云服务，保留现有个人版架构，通过同仓独立托管层实现多租户。**",
    "",
    ...Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 段详细架构设计与压测分析内容，说明每个模块的边界与验收指标。`),
  ].join("\n");
  const task = {
    id: "tsk_issue75",
    root_task_id: "tsk_issue75",
    context_id: "ctx_issue75",
    from_node: "muse",
    to_agent_id: "mac-mini--t3",
    title: "Issue #75 多租户托管云服务：实施方案调研",
    input_text: "请针对 Issue #75 给出详细实施方案",
    state: "completed",
    source: "direct",
    created_at: Date.parse("2026-12-26T12:29:44.086Z"),
    claimed_at: Date.parse("2026-12-26T12:29:44.474Z"),
    completed_at: Date.parse("2026-12-26T12:43:00.631Z"),
    progress: { stage: "running" },
    receipt: {
      summary: longReport.slice(0, 240),
      text: longReport,
      data: {
        worker_key: "t3",
        thread_link: "https://app.t3.codes/threads/env-1/thr-1",
        thread_status: "completed",
      },
    },
    messages: [],
  };
  const activities = [
    {
      id: 1, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 0, time_source: "message", kind: "milestone" },
      body: "子任务启动：/root/isolation",
      created_at: "2026-12-26T12:30:29.930Z",
    },
    {
      id: 2, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 1, time_source: "message", kind: "milestone" },
      body: "子任务启动：/root/onboarding",
      created_at: "2026-12-26T12:30:29.778Z",
    },
    {
      id: 3, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 2, time_source: "message", kind: "milestone" },
      body: "子任务启动：/root/storage",
      created_at: "2026-12-26T12:30:55.843Z",
    },
    {
      id: 4, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 3, time_source: "message", kind: "milestone" },
      body: "子任务完成：/root/onboarding",
      created_at: "2026-12-26T12:32:26.619Z",
    },
    {
      id: 5, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 4, time_source: "message", kind: "milestone" },
      body: "子任务完成：/root/storage",
      created_at: "2026-12-26T12:32:43.205Z",
    },
    {
      id: 6, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 5, time_source: "message", kind: "milestone" },
      body: "子任务完成：/root/isolation",
      created_at: "2026-12-26T12:33:10.550Z",
    },
    {
      id: 7, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 0, time_source: "message" },
      body: "我会先核对 #75、相关 Issue 和 PR，并让本地子代理分别审查。",
      created_at: "2026-12-26T12:30:05.021Z",
    },
    {
      id: 8, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 1, time_source: "message" },
      body: "#75 已经定下同仓 cloud/、每户独立 SQLite 和泛域名。",
      created_at: "2026-12-26T12:32:17.699Z",
    },
    {
      id: 9, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 2, time_source: "message" },
      body: "Muse 使用持续长轮询，用户即使关掉控制台也可能一直占用热池。",
      created_at: "2026-12-26T12:34:38.731Z",
    },
  ];
  return {
    agentMap,
    detail: {
      context_id: task.context_id,
      title: task.title,
      from_node: task.from_node,
      origin: { task_id: task.id, from_node: task.from_node, input_text: task.input_text, created_at: task.created_at, attachments: [] },
      tasks: [task],
    },
    activities,
  };
}

test("ISO 时间戳安全格式化与运行中 liveProgress 排序/占位 stage 过滤（消灭 NaN天前与进度卡死）", () => {
  const isoRecent = new Date(Date.now() - 45_000).toISOString();
  const rel = formatRelativeTime(isoRecent);
  assert.ok(!rel.includes("NaN"), `formatRelativeTime 不得返回 NaN: ${rel}`);
  assert.ok(rel.includes("秒前") || rel === "刚刚", `应返回可读相对时间: ${rel}`);
  assert.equal(formatRelativeTime("not-a-timestamp"), "从未活跃");
  assert.equal(formatDateTime("not-a-timestamp"), "-");
  assert.ok(!formatDateTime(isoRecent).includes("Invalid"));
  assert.match(formatClockTime(isoRecent), /^\d{2}:\d{2}:\d{2}$/);

  const agentMap = new Map([["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", online: true }]]);
  const workingTask = {
    id: "tsk_run",
    context_id: "ctx_run",
    to_agent_id: "mac--t3",
    state: "working",
    created_at: Date.parse("2026-12-26T12:30:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:30:01.000Z"),
    progress: { stage: "running" },
    messages: [],
  };
  const acts = [
    {
      id: 1, task_id: "tsk_run", actor_id: "mac--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 0, time_source: "message", kind: "milestone" },
      body: "子任务启动：/root/isolation",
      created_at: "2026-12-26T12:30:29.930Z",
    },
    {
      id: 2, task_id: "tsk_run", actor_id: "mac--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 1, time_source: "message", kind: "milestone" },
      body: "子任务完成：/root/isolation",
      created_at: "2026-12-26T12:33:10.550Z",
    },
  ];
  const vm = buildThreadViewModel(
    { context_id: "ctx_run", title: "调研中", tasks: [workingTask] },
    { agentMap, activitiesByTask: new Map([["tsk_run", acts]]), now: Date.parse("2026-12-26T12:34:00.000Z") }
  );
  assert.equal(vm.liveProgress.detailLine, "子任务完成：/root/isolation", "顶部实时进度条必须按真实 ISO 时间取最新一条");
  assert.equal(vm.liveProgress.latestActivityAt, Date.parse("2026-12-26T12:33:10.550Z"));
  const node = vm.processModel.chains[0].stages[0].workerNodes[0];
  assert.equal(node.progressText, "", "裸 stage=running 占位词应过滤");
  assert.equal(node.shortResult, "子任务完成：/root/isolation", "运行中节点摘要应优先显示最新真实活动而非 running");

  const html = renderThreadDetailView(vm, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(!html.includes("NaN天前") && !html.includes("NaNd"), "渲染结果绝不得出现 NaN 相对时间");
  assert.ok(html.includes("✓ 子任务完成") && html.includes("/root/isolation"));
});

test("单节点直派 T3（Issue #75 场景）默认直接展示中间协作时间线、长答复折叠与 Depth 2 去重", () => {
  const { agentMap, detail, activities } = makeIssue75Fixture();
  const vm = buildThreadViewModel(detail, {
    agentMap,
    activitiesByTask: new Map([["tsk_issue75", activities]]),
  });

  // 1) 长答复默认折叠，确保「协作过程」同屏可见
  assert.equal(vm.resultSection.mode, "direct_reply");
  assert.equal(vm.resultSection.isLong, true);
  const node = vm.processModel.chains[0].stages[0].workerNodes[0];
  assert.equal(node.processSummary.subagentCount, 3);
  assert.equal(node.processSummary.excerptCount, 3);
  assert.equal(node.processSummary.summaryText, "3 个子任务 · 3 条阶段进展");

  // 2) 默认折叠态（无需点击查看过程）即直接呈现完整时间线与过程条数徽章，且保持 Depth 1 无删除按钮不变量
  const defaultHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
  });
  assert.ok(defaultHtml.includes("查看完整答复") && defaultHtml.includes("展开完整答复"), "长直派答复应提供展开全文入口");
  assert.ok(defaultHtml.includes("查看过程 (9)"), "节点按钮应明确标注过程记录条数");
  assert.ok(defaultHtml.includes('data-node-process-preview="tsk_issue75"'), "单节点直派应默认直接渲染过程时间线预览");
  assert.ok(defaultHtml.includes("▶ 子任务启动") && defaultHtml.includes("✓ 子任务完成"), "子任务里程碑应具备清晰状态标识");
  assert.ok(defaultHtml.includes("/root/isolation") && defaultHtml.includes("/root/onboarding") && defaultHtml.includes("/root/storage"));
  assert.ok(defaultHtml.includes("我会先核对 #75") && defaultHtml.includes("Muse 使用持续长轮询"));
  assert.ok(!defaultHtml.includes('data-delete-task="tsk_issue75"'), "未展开 Depth 1 仍不得暴露单任务删除按钮");

  // 3) 展开 Depth 2：执行过程置顶、重复需求与 5600 字全文收进折叠区、无跨批撞号「顺序 #1/#2」
  const expandedHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(["tsk_issue75"]),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
    getNodeActivityStateFn: () => ({ loaded: true, items: activities, hasMore: false }),
  });
  assert.ok(expandedHtml.includes("收起过程 (9)"));
  const timelineIdx = expandedHtml.indexOf('data-node-timeline="tsk_issue75"');
  const foldedReplyIdx = expandedHtml.indexOf("原始任务与完整回执");
  assert.ok(timelineIdx > 0 && foldedReplyIdx > timelineIdx, "Depth 2 应先呈现执行过程，再将重复的原任务/完整回执收进次级折叠");
  assert.ok(expandedHtml.includes("pill-milestone") && expandedHtml.includes("pill-milestone-done"), "Depth 2 应区分里程碑与普通摘录标签");
  assert.ok(!expandedHtml.includes("顺序 #1"), "有准确消息时间戳时不应展示跨批撞号的顺序号");

  // 4) captured（无原时间戳）仍严格保留「顺序 #N · 采集于」契约
  const capturedHtml = renderActivityItem({
    id: 99,
    task_id: "tsk_cap",
    actor_id: "mac-mini--t3",
    kind: "system",
    source_type: "runtime_transcript",
    transcript_meta: { seq: 0, time_source: "captured" },
    body: "无时间戳阶段进展",
    created_at: "2026-12-26T12:35:00.000Z",
  }, agentMap);
  assert.ok(capturedHtml.includes("顺序 #1") && capturedHtml.includes("采集于"));
  assert.ok(capturedHtml.includes("助手执行过程摘录"));
});

test("多节点协作折叠态展示紧凑过程摘要，且 SSE 晚到刷新兼顾单节点/运行中与多节点零浪费", async () => {
  const { agentMap, activities } = makeIssue75Fixture();
  const multiDetail = {
    context_id: "ctx_multi",
    title: "多节点协作",
    tasks: [
      { id: "t_a", root_task_id: "t_a", context_id: "ctx_multi", to_agent_id: "mac-mini--t3", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "A 完成" } },
      { id: "t_b", root_task_id: "t_b", context_id: "ctx_multi", to_agent_id: "muse", state: "completed", created_at: 1500, completed_at: 2500, receipt: { text: "B 完成" } },
    ],
  };
  const actsForA = activities.map((a) => ({ ...a, task_id: "t_a" }));
  const vmMulti = buildThreadViewModel(multiDetail, {
    agentMap,
    activitiesByTask: new Map([["t_a", actsForA]]),
  });
  const htmlMulti = renderThreadDetailView(vmMulti, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(htmlMulti.includes("tr-node-proc-preview is-compact"), "多节点折叠态应使用紧凑预览模式");
  assert.ok(htmlMulti.includes("3 个子任务 · 3 条阶段进展") && htmlMulti.includes("查看过程 (9)"));
  assert.ok(htmlMulti.includes("展开全部（9）→"));

  // SSE invalidateTaskActivitiesCache 实时刷新回归：
  const origGetTaskActivities = api.getTaskActivities;
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadExpandedNodes: store.threadExpandedNodes,
  };
  const fetched = [];
  let serverActs = activities.slice(0, 3);
  try {
    resetThreadsViewState();
    const singleTask = {
      id: "tsk_single_sse",
      root_task_id: "tsk_single_sse",
      context_id: "ctx_single_sse",
      title: "单任务晚到摘录",
      to_agent_id: "mac-mini--t3",
      state: "completed",
      created_at: 1700000000000,
      completed_at: 1700000010000,
      receipt: { text: "完成答复" },
      messages: [],
    };
    Object.assign(store, {
      state: { agents: [...agentMap.values()], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: "ctx_single_sse",
      selectedThreadDetail: { context_id: "ctx_single_sse", title: singleTask.title, tasks: [singleTask] },
      threadExpandedNodes: {},
    });
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: store.selectedThreadDetail });
    api.getTaskActivities = async (tid, opts = {}) => {
      fetched.push({ tid, scope: opts.scope });
      return { activities: serverActs.map((a) => ({ ...a, task_id: tid })), next_after_id: serverActs.length };
    };

    const el = makeMiniEl();
    renderThreadsView(el);
    await waitFor(() => fetched.length >= 1, { label: "initial prefetch" });
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("查看过程 (3)"));

    // 模拟任务刚完成 1 秒后终态摘录异步落库，推送 task.activities_updated（此时节点未展开）
    serverActs = activities;
    fetched.length = 0;
    invalidateTaskActivitiesCache({ taskId: "tsk_single_sse", contextId: "ctx_single_sse" });
    await waitFor(() => fetched.some((c) => c.tid === "tsk_single_sse" && c.scope === "chain"), {
      label: "single-node late transcript auto refresh",
    });
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("查看过程 (9)"), "单节点未展开时收到晚到摘录 SSE 应自动刷新可见时间线");
    assert.ok(el.innerHTML.includes("Muse 使用持续长轮询"));
  } finally {
    api.getTaskActivities = origGetTaskActivities;
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
});

test("英文模式（en）下 T3 过程预览、里程碑本地化与时间线零中文泄漏", () => {
  initLocale({ hubDefaultLocale: "en" });
  setLocale("en");
  try {
    const { agentMap } = makeIssue75Fixture();
    const enTask = {
      id: "tsk_en_1",
      root_task_id: "tsk_en_1",
      context_id: "ctx_en_1",
      from_node: "muse",
      to_agent_id: "mac-mini--t3",
      title: "Multi-tenant architecture research",
      input_text: "Investigate Issue #75 and propose a rollout plan.",
      state: "completed",
      source: "direct",
      created_at: Date.parse("2026-12-26T12:29:44.086Z"),
      completed_at: Date.parse("2026-12-26T12:43:00.631Z"),
      receipt: { text: Array.from({ length: 18 }, (_, i) => `Section ${i + 1}: Architecture detail paragraph.`).join("\n") },
      messages: [],
    };
    const enActs = [
      {
        id: 1, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system",
        source_type: "runtime_transcript",
        transcript_meta: { seq: 0, time_source: "message", kind: "milestone" },
        body: "子任务启动：/root/isolation",
        created_at: "2026-12-26T12:30:29.930Z",
      },
      {
        id: 2, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system",
        source_type: "runtime_transcript",
        transcript_meta: { seq: 1, time_source: "message", kind: "milestone" },
        body: "子任务完成：/root/isolation",
        created_at: "2026-12-26T12:33:10.550Z",
      },
      {
        id: 3, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system",
        source_type: "runtime_transcript",
        transcript_meta: { seq: 2, time_source: "message", kind: "milestone" },
        body: "计划进度（2/4）：进行中「Verify isolation」",
        created_at: "2026-12-26T12:34:00.000Z",
      },
      {
        id: 4, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system",
        source_type: "runtime_transcript",
        transcript_meta: { seq: 0, time_source: "message" },
        body: "Reviewed Issue #75 and verified 1,103 tests passing.",
        created_at: "2026-12-26T12:36:41.697Z",
      },
    ];
    assert.equal(classifyProcessActivity(enActs[0]).milestoneKind, "subagent");
    assert.equal(classifyProcessActivity(enActs[2]).milestoneKind, "todo");

    const vm = buildThreadViewModel(
      { context_id: enTask.context_id, title: enTask.title, from_node: "muse", tasks: [enTask] },
      { agentMap, activitiesByTask: new Map([[enTask.id, enActs]]) }
    );
    const htmlCollapsed = renderThreadDetailView(vm, {
      agentMap,
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
      renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
    });
    const htmlExpanded = renderThreadDetailView(vm, {
      agentMap,
      expandedNodeIds: new Set([enTask.id]),
      expandedChainIds: new Set(),
      renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
      getNodeActivityStateFn: () => ({ loaded: true, items: enActs, hasMore: false }),
    });
    const hanRe = /[\u3400-\u9fff]/;
    assert.equal(hanRe.test(htmlCollapsed), false, `EN collapsed HTML must contain no Chinese: ${htmlCollapsed.match(/[\u3400-\u9fff]+/g)}`);
    assert.equal(hanRe.test(htmlExpanded), false, `EN expanded HTML must contain no Chinese: ${htmlExpanded.match(/[\u3400-\u9fff]+/g)}`);
    assert.ok(htmlCollapsed.includes("View log (4)") && htmlCollapsed.includes("1 subagent"));
    assert.ok(htmlExpanded.includes("Subagent started: /root/isolation"));
  } finally {
    setLocale("zh-CN");
  }
});
