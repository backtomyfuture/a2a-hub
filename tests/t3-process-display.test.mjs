// T3 Code 中间协作过程与长回复展示优化回归测试：
// 1. ISO 时间戳格式化、实时进度条最新活动排序、bare stage 占位词过滤与默认隐藏技术路径；
// 2. 单节点直派（Muse -> T3 Code #75 场景）：长 Markdown 安全预览 + 单一展开入口 + >3 链接折叠 + 附件直达 + 正常子任务启停汇为一行 + 完整时间线保留原名与时间；
// 3. 统一纯展示分类：无标题/同名不猜比例、计划进度只保留最新、失败中断/发现/审批/追问/纠偏不受普通条数裁切、异常不露技术路径、运行最近 3 / 完成最近 6；
// 4. 按来源逐项去重（零重复折叠全文）、独立 workflow.final_summary / 不同任务 / 空回执 / 部分失败 / 活跃态不可吞、同助手多轮不误标多人并行；
// 5. SSE 重绘保展开/草稿/滚动、链预取 100 不作精确总数、区分加载不全与采集不全且无写死 10 条提示、单根晚到精准刷新与英文零中文泄漏。

import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/web/api.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { initLocale, localizeHubSystemText, setLocale } from "../src/web/i18n.js";
import { store } from "../src/web/state.js";
import {
  buildMarkdownPreview,
  buildNodeProcessDisplayModel,
  buildThreadViewModel,
  classifyProcessActivity,
  hideTechnicalPaths,
} from "../src/web/thread-view-model.js";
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
  const longLines = [
    "# Issue #75 多租户托管云服务实施方案",
    "",
    "**结论：建议推进托管云服务，保留现有个人版架构，通过同仓独立托管层实现多租户。**",
    "",
  ];
  for (let i = 1; i <= 287; i += 1) {
    longLines.push(`- 第 ${i} 行设计细节与验收指标核对。`);
  }
  const longReport = longLines.join("\n");
  const githubLinks = Array.from({ length: 5 }, (_, i) => ({
    title: `Ref PR #${240 + i}`,
    url: `https://github.com/example/a2a-hub/pull/${240 + i}`,
    type: "pr",
    number: 240 + i,
  }));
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
    deliverables: [
      ...githubLinks,
      { title: "架构图.md", uri: "hub://files/0123456789abcdef" },
    ],
    receipt: {
      summary: longReport.slice(0, 240),
      text: longReport,
      attachments: [
        { id: "abcdef0123456789", uri: "hub://files/abcdef0123456789", name: "rollout-plan.pdf", mime: "application/pdf", attachment_role: "deliverable" },
      ],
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
    {
      id: 10, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 3, time_source: "message" },
      body: "已核对 src/web/views/threads.js:42 与边界文档，确认零构建约束。",
      created_at: "2026-12-26T12:36:12.000Z",
    },
    {
      id: 11, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 4, time_source: "message" },
      body: "测试矩阵已覆盖租户隔离、登录流转和回滚路径。",
      created_at: "2026-12-26T12:39:05.000Z",
    },
    {
      id: 12, task_id: task.id, actor_id: "mac-mini--t3", kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 5, time_source: "message" },
      body: "完成最终方案与风险清单整理。",
      created_at: "2026-12-26T12:41:10.000Z",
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

test("ISO 时间戳安全格式化、运行中 liveProgress 隐藏路径与 bare stage 占位词过滤", () => {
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
  assert.equal(vm.liveProgress.detailLine, "1 个内部子任务已完成", "顶部实时进度条应汇合子任务启停且隐藏技术路径");
  assert.equal(vm.liveProgress.latestActivityAt, Date.parse("2026-12-26T12:33:10.550Z"));
  const node = vm.processModel.chains[0].stages[0].workerNodes[0];
  assert.equal(node.progressText, "", "裸 stage=running 占位词应过滤");
  assert.equal(node.shortResult, "1 个内部子任务已完成", "运行中节点摘要应避免路径刷屏");

  const collapsedHtml = renderThreadDetailView(vm, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(!collapsedHtml.includes("NaN天前") && !collapsedHtml.includes("NaNd"), "渲染结果绝不得出现 NaN 相对时间");
  assert.ok(!collapsedHtml.includes("/root/isolation"), "默认运行视图不得暴露 /root/isolation 路径");
  assert.ok(collapsedHtml.includes("1 个内部子任务已完成"));

  // 运行态展开完整时间线：不得同时渲染预览和完整时间线
  const expandedRunningHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(["tsk_run"]),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
    getNodeActivityStateFn: () => ({ loaded: true, items: acts, hasMore: false }),
  });
  assert.ok(!expandedRunningHtml.includes('data-node-process-preview="tsk_run"'), "展开完整时间线后不得保留预览");
  assert.ok(expandedRunningHtml.includes('data-node-timeline="tsk_run"') && expandedRunningHtml.includes("/root/isolation"));
});

test("Issue #75 单节点直派：长文安全折叠+单一入口、>3 链接折叠+附件直达、路径隐藏、完整时间线原名保留与零重复折叠全文", () => {
  const { agentMap, detail, activities } = makeIssue75Fixture();
  const vm = buildThreadViewModel(detail, {
    agentMap,
    activitiesByTask: new Map([["tsk_issue75", activities]]),
  });

  // 1) 原始 timeline 绝不被修改
  const node = vm.processModel.chains[0].stages[0].workerNodes[0];
  assert.equal(node.timeline.length, 12);
  assert.ok(node.timeline.some((ev) => ev.body === "子任务启动：/root/isolation"));

  // 2) 长答复默认折叠，且汇总无路径
  assert.equal(vm.resultSection.mode, "direct_reply");
  assert.equal(vm.resultSection.isLong, true);
  assert.equal(node.processSummary.subagentCount, 3);
  assert.equal(node.processSummary.excerptCount, 6);
  assert.equal(node.processSummary.summaryText, "3 个内部子任务已完成 · 6 条阶段进展");

  // 3) 默认折叠态
  const defaultHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
  });
  assert.equal((defaultHtml.match(/data-toggle-full-reply=/g) || []).length, 1, "长直派答复必须只有单一展开入口");
  assert.equal((defaultHtml.match(/data-open-process="tsk_issue75"/g) || []).length, 1, "单节点只能有一个完整时间线开关");
  assert.ok(defaultHtml.includes("查看完整时间线 (12)"));
  assert.equal(defaultHtml.split("3 个内部子任务已完成").length - 1, 1, "3 组正常 /root/* 子任务启停应汇为 1 行");
  assert.ok(!defaultHtml.includes("/root/isolation") && !defaultHtml.includes("/root/onboarding") && !defaultHtml.includes("/root/storage"), "默认视图必须隐藏 /root/* 路径");
  assert.ok(!defaultHtml.includes("src/web/views/threads.js:42"), "阶段进展中的技术路径应默认隐藏");
  assert.ok(defaultHtml.includes("同仓 cloud/") && defaultHtml.includes("确认零构建约束"), "隐藏路径时必须保留有效进展");
  assert.ok(defaultHtml.includes("Muse 使用持续长轮询") && defaultHtml.includes("完成最终方案与风险清单整理"));

  // >3 链接展示 2 条 + 展开其余 3 条链接；真实附件（hub://files 与 deliverable attachment）始终直达
  assert.ok(defaultHtml.includes("Ref PR #240") && defaultHtml.includes("Ref PR #241"));
  assert.ok(!defaultHtml.includes("Ref PR #242") && !defaultHtml.includes("Ref PR #244"));
  assert.ok(defaultHtml.includes("展开其余 3 条链接"));
  assert.ok(defaultHtml.includes("/api/v1/files/0123456789abcdef") && defaultHtml.includes("rollout-plan.pdf"), "真实附件必须直达");
  assert.ok(!defaultHtml.includes('data-delete-task="tsk_issue75"'), "未展开 Depth 1 不得暴露单任务删除按钮");

  // 展开 >3 链接后 5 条全部可见
  const linksOpenHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    isLinksExpandedFn: (k) => k === "links:result:tsk_issue75",
  });
  assert.ok(linksOpenHtml.includes("Ref PR #244") && linksOpenHtml.includes("收起链接"));

  // 4) 展开 Depth 2：不保留预览、不重复生成「原始任务与完整回执」、不重复链接/附件/结构化结果、保留运行信息与原始事件/原名/时间
  const expandedHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(["tsk_issue75"]),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
    getNodeActivityStateFn: () => ({ loaded: true, items: activities, hasMore: false }),
  });
  assert.ok(!expandedHtml.includes('data-node-process-preview="tsk_issue75"'), "展开后不应同时渲染预览和完整时间线");
  assert.ok(expandedHtml.includes("收起完整时间线 (12)"));
  assert.ok(expandedHtml.includes('data-node-timeline="tsk_issue75"'));
  assert.ok(!expandedHtml.includes("原始任务与完整回执"), "不得生成重复折叠全文");
  assert.equal((expandedHtml.match(/data-attachment-chip/g) || []).length, 1, "顶部附件芯片只渲染 1 次，不在节点详情重复渲染");
  assert.equal((expandedHtml.match(/href="\/api\/v1\/files\/0123456789abcdef"/g) || []).length, 1, "hub://files 链接只渲染 1 次，不在节点详情重复渲染");
  assert.ok(expandedHtml.includes("运行信息"), "必须保留运行信息折叠区");
  assert.ok(expandedHtml.includes("/root/isolation") && expandedHtml.includes("/root/onboarding") && expandedHtml.includes("/root/storage"), "完整时间线仍须保留原名");
  assert.ok(expandedHtml.includes("pill-milestone") && expandedHtml.includes("pill-milestone-done"));
  assert.ok(!expandedHtml.includes("顺序 #1"), "有准确消息时间戳时不应展示跨批撞号的顺序号");

  // 5) captured（无原时间戳）仍严格保留「顺序 #N · 采集于」契约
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

test("统一纯展示分类：无标题/同名不猜比例、计划只留最新、关键事件不裁切、异常不露路径、运行3完成6", () => {
  // 1) Markdown 安全预览不硬切代码块/链接/粗体
  const mdCode = [
    "结论说明",
    "```js",
    "const a = 1;",
    "const b = 2;",
    "const c = 3;",
    "const d = 4;",
    "const e = 5;",
    "```",
  ].join("\n");
  const codePrev = buildMarkdownPreview(mdCode, { maxLines: 4, maxChars: 120 });
  assert.equal(codePrev.isLong, true);
  assert.equal((codePrev.preview.match(/```/g) || []).length % 2, 0, "代码块围栏必须成对闭合");

  const mdLink = "首段文字说明 " + "非常长的正文".repeat(30) + " [秘密后置链接](https://example.com/hidden)";
  const linkPrev = buildMarkdownPreview(mdLink, { maxLines: 4, maxChars: 160 });
  assert.equal(linkPrev.isLong, true);
  assert.ok(!linkPrev.preview.includes("https://example.com/hidden"), "超出折叠行数的链接不得留在折叠 DOM 中成为隐藏可聚焦元素");

  // 2) hideTechnicalPaths 保留日期、分数、缩写和 URL
  assert.equal(hideTechnicalPaths("比对 A/B/C，核对 CI/CD/QA 门禁"), "比对 A/B/C，核对 CI/CD/QA 门禁");
  assert.equal(hideTechnicalPaths("2026/12/27 完成 2/4 项，详见 https://github.com/a/b/issues/75"), "2026/12/27 完成 2/4 项，详见 https://github.com/a/b/issues/75");

  // 3) 无标题 / 同名重复子任务绝不猜比例
  const unnamedModel = buildNodeProcessDisplayModel([
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务启动" }, timeMs: 1 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务启动" }, timeMs: 2 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务完成" }, timeMs: 3 },
  ]);
  assert.equal(unnamedModel.subagentSummary.unambiguous, false);
  assert.ok(!unnamedModel.subagentSummary.text.includes("/"), "无标题子任务不得猜测 X/Y 比例");
  assert.equal(unnamedModel.subagentSummary.text, "子任务动态：2 次启动 · 1 次完成");

  const dupModel = buildNodeProcessDisplayModel([
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务启动：worker" }, timeMs: 1 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务启动：worker" }, timeMs: 2 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务完成：worker" }, timeMs: 3 },
  ]);
  assert.equal(dupModel.subagentSummary.unambiguous, false);
  assert.ok(!dupModel.subagentSummary.text.includes("/"), "同名重复子任务不得猜测 X/Y 比例");

  // 4) 合并计划只保留最新；失败中断/发现/审批/追问/纠偏不受普通条数裁切；异常不露技术路径；运行最近 3 / 完成最近 6
  const mixedTimeline = [
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "计划进度（1/4）：进行中「第一步」" }, timeMs: 10 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "计划进度（3/4）：进行中「第三步」" }, timeMs: 20 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务失败：/root/secret-worker" }, timeMs: 25 },
    { source: "activity", raw: { source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务中断：/Users/alice/app/job.mjs" }, timeMs: 26 },
    { source: "activity", raw: { kind: "finding", body: "早先关键发现：并发竞争" }, timeMs: 27 },
    { source: "message", kind: "auth_request", body: "需要审批执行清理", timeMs: 28 },
    { source: "message", kind: "question", body: "请确认目标分支", timeMs: 29 },
    { source: "message", kind: "steer", body: "请先跑边界测试", timeMs: 30 },
    ...Array.from({ length: 8 }, (_, i) => ({
      source: "activity",
      raw: { source_type: "runtime_transcript", body: `普通进展 ${i + 1}` },
      timeMs: 100 + i,
    })),
  ];
  const activeDisp = buildNodeProcessDisplayModel(mixedTimeline, { isActive: true });
  assert.equal(activeDisp.latestTodo.text, "计划进度（3/4）：进行中「第三步」", "计划进度只保留最新");
  assert.equal(activeDisp.ordinaryEvents.length, 3, "运行态普通进展保留最近 3 条");
  assert.equal(activeDisp.hiddenOrdinaryCount, 5);
  assert.deepEqual(activeDisp.ordinaryEvents.map((e) => e.text), ["普通进展 6", "普通进展 7", "普通进展 8"]);
  const activeJoined = activeDisp.displayItems.map((e) => e.text).join("\n");
  assert.ok(!activeJoined.includes("第一步"), "旧计划进度应被合并隐藏");
  assert.ok(!activeJoined.includes("/root/secret-worker") && !activeJoined.includes("/Users/alice/app/job.mjs"), "异常不得露出技术路径");
  for (const mustKeep of ["子任务执行失败", "子任务执行中断", "早先关键发现：并发竞争", "需要审批执行清理", "请确认目标分支", "请先跑边界测试"]) {
    assert.ok(activeJoined.includes(mustKeep), `关键事件不得被普通条数裁切: ${mustKeep}`);
  }

  const doneDisp = buildNodeProcessDisplayModel(mixedTimeline, { isActive: false });
  assert.equal(doneDisp.ordinaryEvents.length, 6, "完成态单节点普通进展保留最近 6 条");
  assert.equal(doneDisp.hiddenOrdinaryCount, 2);
});

test("按来源去重边界：独立 workflow.final_summary、空回执、不同任务、同助手多轮不误标并行、意见独立展开与 100+ 预取提示", () => {
  const agentMap = new Map([
    ["w-1", { id: "w-1", name: "助手甲", online: true }],
    ["w-2", { id: "w-2", name: "助手乙", online: true }],
  ]);

  // 1) 同助手多轮不得误标多人并行
  const sameAgentMulti = buildThreadViewModel({
    context_id: "ctx_same_agent",
    title: "同助手两轮",
    tasks: [
      { id: "r1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "第一轮独立交付" } },
      { id: "r2", to_agent_id: "w-1", state: "completed", created_at: 3000, completed_at: 4000, receipt: { text: "第二轮最终交付" } },
    ],
  }, { agentMap });
  assert.equal(sameAgentMulti.header.threadMode, "direct", "同助手多轮不得误判为 fanout 并行");
  const sameHtml = renderThreadDetailView(sameAgentMulti, { agentMap, expandedNodeIds: new Set(["r1", "r2"]), expandedChainIds: new Set() });
  assert.ok(!sameHtml.includes("独立意见") && !sameHtml.includes("并行成员执行"));
  assert.ok(sameHtml.includes("第一轮独立交付"), "不同任务（旧轮次）内容不可被吞");

  // 2) 独立 workflow.final_summary 不可吞掉原任务回执
  const wfIndependent = buildThreadViewModel({
    context_id: "ctx_wf_ind",
    title: "独立总结流程",
    workflow_run: {
      id: "wf_ind",
      playbook_name: "评审",
      status: "completed",
      final_summary: "独立总览结论：建议合入",
      steps: [{ name: "执行" }],
      step_states: [{ status: "completed", task_ids: ["tw_1"] }],
    },
    tasks: [
      { id: "tw_1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "执行节点详细报告" } },
    ],
  }, { agentMap });
  const wfHtml = renderThreadDetailView(wfIndependent, { agentMap, expandedNodeIds: new Set(["tw_1"]), expandedChainIds: new Set() });
  assert.ok(wfHtml.includes("独立总览结论：建议合入") && wfHtml.includes("执行节点详细报告"), "独立 workflow.final_summary 不可吞原任务回执");

  // 3) 多人独立意见各自独立折叠/展开，互不影响
  const longA = Array.from({ length: 10 }, (_, i) => `甲意见第 ${i + 1} 行`).join("\n");
  const longB = Array.from({ length: 10 }, (_, i) => `乙意见第 ${i + 1} 行`).join("\n");
  const fanoutVm = buildThreadViewModel({
    context_id: "ctx_fanout_ind",
    title: "双人意见",
    tasks: [
      { id: "op_a", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: longA } },
      { id: "op_b", to_agent_id: "w-2", state: "completed", created_at: 1100, completed_at: 2100, receipt: { text: longB } },
    ],
  }, { agentMap });
  const fanoutHtml = renderThreadDetailView(fanoutVm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    isReplyExpandedFn: (key) => key === "opinion:op_a",
  });
  assert.ok(fanoutHtml.includes("甲意见第 10 行"), "展开甲意见应显示甲全文");
  assert.ok(!fanoutHtml.includes("乙意见第 10 行"), "乙意见必须保持独立折叠");

  // 4) 区分加载不全（100+ 预取）与采集不全，且不得出现写死的「10 条上限」
  const partialVm = buildThreadViewModel({
    context_id: "ctx_partial_dist",
    title: "部分加载与采集",
    tasks: [{ id: "tp_1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "完成" } }],
  }, {
    agentMap,
    activitiesByTask: new Map([[
      "tp_1",
      [{
        id: 1, task_id: "tp_1", actor_id: "w-1", kind: "system",
        source_type: "runtime_transcript",
        transcript_meta: { seq: 0, time_source: "message", partial: true },
        body: "阶段一",
        created_at: "2026-12-26T12:00:00.000Z",
      }],
    ]]),
  });
  const partialHtml = renderThreadDetailView(partialVm, {
    agentMap,
    expandedNodeIds: new Set(["tp_1"]),
    expandedChainIds: new Set(),
    renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
    getNodeActivityStateFn: () => ({ loaded: false, loading: false, hasMore: false, partial: false, error: "", prefetchTruncated: true }),
  });
  assert.ok(partialHtml.includes("加载不全") && partialHtml.includes("采集不全"), "必须同时明确区分加载不全与采集不全");
  assert.ok(!partialHtml.includes("10 条上限") && !partialHtml.includes("10-item cap"), "不得再出现写死 10 条上限的错误提示");
});

test("多节点紧凑预览、链预取 100+ 标记、单根晚到精准刷新（不批量重取旧根）与 SSE 重绘保态", async () => {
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
    getNodeActivityStateFn: (tid) => (tid === "t_a" ? { loaded: false, prefetchTruncated: true } : null),
  });
  assert.ok(htmlMulti.includes("tr-node-proc-preview is-compact"), "多节点折叠态应使用紧凑预览模式");
  assert.ok(htmlMulti.includes("3 个内部子任务已完成 · 6 条阶段进展"));
  assert.ok(htmlMulti.includes("查看完整时间线 (12+)"), "链预取达 100 条上限时不得把数量当成精确总数");
  assert.ok(!htmlMulti.includes("/root/isolation"), "多节点紧凑预览同样不得暴露路径");
  assert.equal((htmlMulti.match(/data-open-process="t_a"/g) || []).length, 1, "单节点只应有 1 个完整时间线开关");

  // SSE invalidateTaskActivitiesCache 实时刷新回归 + 100 条链预取不作精确总数：
  const origGetTaskActivities = api.getTaskActivities;
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadExpandedNodes: store.threadExpandedNodes,
    threadExpandedReply: store.threadExpandedReply,
    threadExpandedLinks: store.threadExpandedLinks,
  };
  const fetched = [];
  let serverActs = activities.slice(0, 6);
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
      threadExpandedReply: { ctx_single_sse: ["result:tsk_single_sse"] },
      threadExpandedLinks: { ctx_single_sse: ["links:result:tsk_single_sse"] },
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
    assert.ok(el.innerHTML.includes("查看完整时间线 (6)"));

    // 晚到摘录 SSE 自动刷新并保留独立展开状态
    serverActs = activities;
    fetched.length = 0;
    invalidateTaskActivitiesCache({ taskId: "tsk_single_sse", contextId: "ctx_single_sse" });
    await waitFor(() => fetched.some((c) => c.tid === "tsk_single_sse" && c.scope === "chain"), {
      label: "single-node late transcript auto refresh",
    });
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("查看完整时间线 (12)"), "单节点未展开时收到晚到摘录 SSE 应自动刷新可见时间线");
    assert.ok(el.innerHTML.includes("Muse 使用持续长轮询"));
    assert.deepEqual(store.threadExpandedReply.ctx_single_sse, ["result:tsk_single_sse"]);
    assert.deepEqual(store.threadExpandedLinks.ctx_single_sse, ["links:result:tsk_single_sse"]);

    // 第一次刷新已取旧快照且仍在途，两次通知应只补读一次。
    const normalRead = api.getTaskActivities;
    const blocked = Promise.withResolvers();
    let reads = 0;
    api.getTaskActivities = async (...args) => {
      const snapshot = await normalRead(...args);
      if (++reads === 1) await blocked.promise;
      return snapshot;
    };
    serverActs = activities.slice(0, 6);
    const update = { taskId: singleTask.id, contextId: singleTask.context_id };
    invalidateTaskActivitiesCache(update);
    await waitFor(() => reads === 1);
    serverActs = activities;
    invalidateTaskActivitiesCache(update);
    invalidateTaskActivitiesCache(update);
    blocked.resolve();
    await waitFor(() => reads === 2);
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("查看完整时间线 (12)"));
    assert.equal(reads, 2);
    api.getTaskActivities = normalRead;

    // 链预取返回正好 100 条时必须标 100+ 而非精确总数 100
    resetThreadsViewState();
    serverActs = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      task_id: "tsk_single_sse",
      actor_id: "mac-mini--t3",
      kind: "progress",
      body: `步骤 ${i + 1}`,
      created_at: new Date(1700000000000 + i * 1000).toISOString(),
    }));
    fetched.length = 0;
    renderThreadsView(el);
    await waitFor(() => fetched.length >= 1, { label: "100-item chain prefetch" });
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("查看完整时间线 (100+)"), "链预取 100 条不得视为精确总数");

    // 多根线程：运行中节点收到晚到更新时仅刷新该节点所属 root，绝不批量重取隐藏旧根
    resetThreadsViewState();
    const oldRoot = { id: "tsk_old_done", root_task_id: "tsk_old_done", context_id: "ctx_two_roots", title: "旧完成", to_agent_id: "mac-mini--t3", state: "completed", created_at: 1700000000000, completed_at: 1700000001000, receipt: { text: "ok" }, messages: [] };
    const runRoot = { id: "tsk_live_root", root_task_id: "tsk_live_root", context_id: "ctx_two_roots", title: "运行中", to_agent_id: "mac-mini--t3", state: "working", created_at: 1700000002000, messages: [] };
    store.selectedThreadId = "ctx_two_roots";
    store.selectedThreadDetail = { context_id: "ctx_two_roots", title: "双根", tasks: [oldRoot, runRoot] };
    store.threadExpandedNodes = {};
    serverActs = activities.slice(0, 2);
    fetched.length = 0;
    renderThreadsView(el);
    await waitFor(() => fetched.length >= 2, { label: "initial two-root prefetch" });
    fetched.length = 0;
    invalidateTaskActivitiesCache({ taskId: "tsk_live_root", contextId: "ctx_two_roots" });
    await waitFor(() => fetched.some((c) => c.tid === "tsk_live_root" && c.scope === "chain"), { label: "single root refresh" });
    await sleep(25);
    assert.equal(fetched.some((c) => c.tid === "tsk_old_done"), false, "不得批量重取无关旧根");
  } finally {
    api.getTaskActivities = origGetTaskActivities;
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
});

test("英文模式（en）下 T3 过程预览、链接折叠、里程碑本地化与时间线零中文泄漏", () => {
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
      deliverables: Array.from({ length: 4 }, (_, i) => ({ title: `PR #${i + 1}`, url: `https://github.com/org/repo/pull/${i + 1}`, type: "pr", number: i + 1 })),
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
        transcript_meta: { seq: 0, time_source: "message", partial: true },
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
      getNodeActivityStateFn: () => ({ loaded: false, prefetchTruncated: true }),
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
    assert.ok(htmlCollapsed.includes("Full timeline (4+)") && htmlCollapsed.includes("Subagent events: 1 started · 1 completed") && !htmlCollapsed.includes("1/1 completed") && htmlCollapsed.includes("Show 2 more links"));
    assert.ok(!htmlCollapsed.includes("/root/isolation"));
    assert.ok(htmlExpanded.includes("Subagent started: /root/isolation"));
    assert.ok(!htmlExpanded.includes("10-item cap"));
  } finally {
    setLocale("zh-CN");
  }
});

test("纠偏结果不受普通进展数量限制，不能用最近里程碑的时间冒充进展时间", () => {
  const events = [
    { source: "activity", timeMs: 100, raw: { kind: "system", dedupe_key: "sys:steer_result:123", body: "指示已排队" } },
    ...Array.from({ length: 9 }, (_, i) => ({ source: "activity", timeMs: 200 + i, raw: { kind: "progress", body: "阶段" + i } })),
    { source: "activity", timeMs: 350, raw: { kind: "system", source_type: "runtime_transcript", transcript_meta: { kind: "milestone" }, body: "子任务启动：/root/test" } },
  ];
  const model = buildNodeProcessDisplayModel(events, { isActive: true });
  assert.ok(model.displayItems.some(item => item.text === "指示已排队"));
  assert.equal(model.latestMeaningfulText, "阶段8");
  assert.equal(model.latestMeaningfulAt, 208);
});

test("en 模式下子任务四态里程碑空主体冒号形态本地化且不误伤自由文本", () => {
  initLocale({ hubDefaultLocale: "en" });
  setLocale("en");
  try {
    const cases = [
      ["子任务启动", "Subagent started"],
      ["子任务启动：", "Subagent started"],
      ["子任务启动:", "Subagent started"],
      ["子任务启动：   ", "Subagent started"],
      ["子任务启动： /root/a ", "Subagent started: /root/a"],
      ["子任务完成", "Subagent completed"],
      ["子任务完成：", "Subagent completed"],
      ["子任务完成:", "Subagent completed"],
      ["子任务完成: worker-1", "Subagent completed: worker-1"],
      ["子任务失败", "Subagent failed"],
      ["子任务失败：", "Subagent failed"],
      ["子任务失败:", "Subagent failed"],
      ["子任务中断", "Subagent interrupted"],
      ["子任务中断：", "Subagent interrupted"],
      ["子任务中断:", "Subagent interrupted"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(localizeHubSystemText(input), expected, `localizeHubSystemText(${JSON.stringify(input)})`);
    }

    // 防误伤对照：无冒号的自由文本原样保留；zh-CN 模式原样保留
    for (const freeText of ["子任务启动后进入校验", "子任务完成了全部检查", "子任务失败原因待排查", "子任务中断重跑中"]) {
      assert.equal(localizeHubSystemText(freeText), freeText);
    }

    // 端到端渲染：空主体冒号四形态在 en 完整时间线与折叠态均零中文泄漏
    const { agentMap } = makeIssue75Fixture();
    const enTask = {
      id: "tsk_en_empty_colon",
      root_task_id: "tsk_en_empty_colon",
      context_id: "ctx_en_empty_colon",
      from_node: "muse",
      to_agent_id: "mac-mini--t3",
      title: "Empty-subject milestone check",
      state: "completed",
      source: "direct",
      created_at: Date.parse("2026-12-26T12:29:44.086Z"),
      completed_at: Date.parse("2026-12-26T12:43:00.631Z"),
      receipt: { text: "Done." },
      messages: [],
    };
    const emptyColonActs = [
      { id: 1, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：", created_at: "2026-12-26T12:30:01.000Z" },
      { id: 2, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务完成:", created_at: "2026-12-26T12:30:02.000Z" },
      { id: 3, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务失败：", created_at: "2026-12-26T12:30:03.000Z" },
      { id: 4, task_id: enTask.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 3, time_source: "message", kind: "milestone" }, body: "子任务中断:", created_at: "2026-12-26T12:30:04.000Z" },
    ];
    for (const act of emptyColonActs) {
      const info = classifyProcessActivity(act);
      assert.equal(info.milestoneKind, "subagent");
      assert.equal(info.subject, "");
    }
    const vm = buildThreadViewModel(
      { context_id: enTask.context_id, title: enTask.title, from_node: "muse", tasks: [enTask] },
      { agentMap, activitiesByTask: new Map([[enTask.id, emptyColonActs]]) }
    );
    const htmlExpanded = renderThreadDetailView(vm, {
      agentMap,
      expandedNodeIds: new Set([enTask.id]),
      expandedChainIds: new Set(),
      renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true }),
      getNodeActivityStateFn: () => ({ loaded: true, items: emptyColonActs, hasMore: false }),
    });
    assert.equal(/[\u3400-\u9fff]/.test(htmlExpanded), false, `EN expanded HTML must contain no Chinese: ${htmlExpanded.match(/[\u3400-\u9fff]+/g)}`);
    assert.ok(htmlExpanded.includes("Subagent started"));
    assert.ok(htmlExpanded.includes("Subagent completed"));
    assert.ok(htmlExpanded.includes("Subagent failed"));
    assert.ok(htmlExpanded.includes("Subagent interrupted"));

    setLocale("zh-CN");
    assert.equal(localizeHubSystemText("子任务启动："), "子任务启动：");
  } finally {
    setLocale("zh-CN");
  }
});
