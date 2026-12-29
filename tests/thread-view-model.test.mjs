// Issue #196 单元测试：覆盖任务记录页纯函数投影、唯一表单不变量、后端派生字段与分池配额。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  annotateAttachmentsWithRole,
  classifyAttachmentRole,
  evaluateReceiptQuality,
  isReceiptJsonEcho as isReceiptJsonEchoBackend,
  projectTaskReadableText,
  selectReadableReceiptSummary,
} from "../src/core/task-present.mjs";
import { resolveWorkflowFinalStepIndices, resolveWorkflowFinalTaskIds } from "../src/core/workflow-review.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { EFFECTIVE_RECEIPT_SQL, enrichStateSnapshot } from "../src/server/state-views.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderThreadListBody } from "../src/web/components/thread-list.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { renderWorkflowActionControls } from "../src/web/components/workflow-actions.js";
import { setLocale } from "../src/web/i18n.js";
import { setState } from "../src/web/state.js";
import {
  buildThreadListItem,
  buildThreadListModel,
  buildThreadViewModel,
  evaluateReceiptQualityVM,
  explainFailureVM,
  extractStructuredReceiptVM,
  hasMeaningfulTransfer,
  isReceiptJsonEcho,
  isZeroActionProactiveTurn,
  projectReceiptReading,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
  selectReadableSummary,
  splitAttachmentsByRole,
  stripProtocolNoise,
} from "../src/web/thread-view-model.js";

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("task-present: attachment_role 严格基于 owner_node==='hub' 判定内部交接，不误折用户同名 .md", () => {
  // 1) Hub 自动生成的交接文件 -> internal_handoff
  assert.equal(
    classifyAttachmentRole(
      { file_id: "f1", name: "step_1_handoff.md" },
      { ownerNode: "hub", source: "workflow" }
    ),
    "internal_handoff"
  );
  assert.equal(
    classifyAttachmentRole(
      { file_id: "f2", name: "coord_round_2_findings.md" },
      { ownerNode: "hub", source: "coordinator_wakeup" }
    ),
    "internal_handoff"
  );

  // 2) 用户上传的同名 .md（ownerNode !== 'hub'）绝不能被折进 internal_handoff
  assert.equal(
    classifyAttachmentRole(
      { file_id: "f3", name: "step_1_handoff.md" },
      { ownerNode: "owner", source: "direct" }
    ),
    "user_input"
  );
  assert.equal(
    classifyAttachmentRole(
      { file_id: "f4", name: "coord_goal.md" },
      { ownerNode: "worker-1", source: "receipt" }
    ),
    "worker_artifact"
  );

  // 3) 终态交付任务下的非 hub 附件 -> deliverable
  const list = annotateAttachmentsWithRole(
    [
      { file_id: "f_hub", name: "handoff_round_1.md" },
      { file_id: "f_out", name: "final_report.pdf" },
    ],
    {
      ownerByFileId: new Map([
        ["f_hub", "hub"],
        ["f_out", "leader-1"],
      ]),
      source: "receipt",
      isFinalDeliverableTask: true,
    }
  );
  assert.equal(list[0].attachment_role, "internal_handoff");
  assert.equal(list[1].attachment_role, "deliverable");

  // 4) 前端 splitAttachmentsByRole 正确隔离内部交接
  const split = splitAttachmentsByRole(list);
  assert.equal(split.internalHandoffs.length, 1);
  assert.equal(split.internalHandoffs[0].file_id, "f_hub");
  assert.equal(split.deliverables.length, 1);
  assert.equal(split.deliverables[0].file_id, "f_out");
});

test("thread-view-model: 4 种线程模式、零动作 proactive 折叠、因果追问嵌套与责任分级异常", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }],
    ["w-2", { id: "w-2", name: "审查手", role: "worker", online: true }],
  ]);

  // 场景 A：Coordinator 模式下，子任务失败已被已完成的负责人吸收 -> 不产生顶部异常 actionItem；
  // 同时验证零动作 proactive 轮次被隐藏、triggered_by_activity_id 追问嵌套在父节点下。
  const coordDetail = {
    context_id: "ctx_coord_1",
    title: "重构登录模块",
    from_node: "owner",
    origin: {
      task_id: "t_root",
      title: "重构登录模块",
      input_text: "请重构登录模块并补齐测试\n\n---\n【负责人异步协作指引】\n忽略这段协议",
      from_node: "owner",
      created_at: 1000,
      attachments: [{ file_id: "f_req", name: "spec.md", attachment_role: "user_input" }],
    },
    coordinator: {
      root_task_id: "t_root",
      agent_id: "leader-1",
      status: "completed",
      current_round: 3,
      max_rounds: 8,
      total_subtasks: 2,
      max_subtasks: 12,
      final_task_id: "t_round3",
      rounds: [
        { round: 1, task_id: "t_root", subtask_ids: ["t_sub1", "t_sub_fail"] },
        { round: 2, task_id: "t_proactive_noop", subtask_ids: [] },
        { round: 3, task_id: "t_round3", subtask_ids: [] },
      ],
    },
    coordinators: [],
    tasks: [
      {
        id: "t_root",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator",
        created_at: 1000,
        completed_at: 2000,
        input_text: "请重构登录模块并补齐测试",
        params: { coordinator: { enabled: true, _origin: "hub:coordinator:v1", root_task_id: "t_root", round: 1 } },
        receipt: { summary: "已拆解并派发 2 个子任务" },
      },
      {
        id: "t_sub1",
        to_agent_id: "w-1",
        state: "completed",
        source: "coordinator_subtask",
        created_at: 2100,
        completed_at: 4000,
        params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "t_root", round: 1 } },
        receipt: { summary: "完成登录重构", text: "已修改 auth.mjs" },
      },
      {
        id: "t_sub_followup",
        to_agent_id: "w-2",
        state: "completed",
        source: "coordinator_subtask",
        created_at: 4100,
        completed_at: 5000,
        params: {
          _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "t_root", round: 1 },
          triggered_by_activity_id: 901,
        },
        receipt: { summary: "复核发现项通过" },
      },
      {
        id: "t_sub_fail",
        to_agent_id: "w-2",
        state: "failed",
        error_message: "临时网络超时",
        source: "coordinator_subtask",
        created_at: 2200,
        completed_at: 3000,
        params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "t_root", round: 1 } },
      },
      {
        id: "t_proactive_noop",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 5500,
        completed_at: 5600,
        params: {
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: "t_root",
            round: 2,
            wake_reason: "proactive",
          },
        },
        receipt: { summary: "子任务仍在执行，暂无动作" },
      },
      {
        id: "t_round3",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 6000,
        completed_at: 7000,
        params: { coordinator: { enabled: true, _origin: "hub:coordinator:v1", root_task_id: "t_root", round: 3 } },
        receipt: { summary: "全部重构完成", text: "## 最终交付\n登录模块已重构完成并通过全部测试。" },
      },
    ],
  };

  assert.equal(isZeroActionProactiveTurn(coordDetail.tasks[4], { directSubtaskCount: 0 }), true);

  const vmCoord = buildThreadViewModel(coordDetail, {
    agentMap,
    activities: [
      { id: 901, task_id: "t_sub1", actor_id: "w-1", kind: "finding", body: "发现旧 token 校验竞态", created_at: 3500 },
    ],
  });

  assert.equal(vmCoord.header.threadMode, "coordinator");
  // 子任务失败被已完成的总管吸收，不弹顶部异常告警
  assert.equal(vmCoord.actionItems.length, 0);
  // 零动作 proactive 唤醒轮次被隐藏计数
  assert.equal(vmCoord.processModel.hiddenProactiveCount, 1);
  // 结果区为 orchestrated_final，且保留部分子任务失败的透明提示
  assert.equal(vmCoord.resultSection.mode, "orchestrated_final");
  assert.match(vmCoord.resultSection.fullText, /最终交付/);
  assert.ok(vmCoord.resultSection.limitationNotice.includes("1"));
  // 因果追问任务 t_sub_followup 挂在 t_sub1.followUps 下
  const stage1 = vmCoord.processModel.chains[0].stages[0];
  const sub1Node = stage1.workerNodes.find((n) => n.taskId === "t_sub1");
  assert.ok(sub1Node);
  assert.equal(sub1Node.followUps.length, 1);
  assert.equal(sub1Node.followUps[0].taskId, "t_sub_followup");
  assert.equal(sub1Node.followUps[0].triggerActivity?.id, 901);

  // 场景 B：Fanout 并发多意见模式
  const fanoutDetail = {
    context_id: "ctx_fanout_1",
    title: "方案评审",
    from_node: "owner",
    tasks: [
      { id: "f1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "意见 A" } },
      { id: "f2", to_agent_id: "w-2", state: "completed", created_at: 1200, completed_at: 2500, receipt: { text: "意见 B" } },
    ],
  };
  const vmFanout = buildThreadViewModel(fanoutDetail, { agentMap });
  assert.equal(vmFanout.header.threadMode, "fanout");
  assert.equal(vmFanout.resultSection.mode, "fanout_opinions");
  assert.equal(vmFanout.resultSection.opinions.length, 2);
  assert.equal(vmFanout.resultSection.canSummarize, true);

  // 场景 C：Direct 单节点模式
  const directDetail = {
    context_id: "ctx_direct_1",
    title: "查一下配置",
    from_node: "owner",
    tasks: [
      { id: "d1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 1500, receipt: { text: "配置正常" } },
    ],
  };
  const vmDirect = buildThreadViewModel(directDetail, { agentMap });
  assert.equal(vmDirect.header.threadMode, "direct");
  assert.equal(vmDirect.resultSection.mode, "direct_reply");
  assert.equal(vmDirect.resultSection.fullText, "配置正常");
});

test("thread-process: 唯一交互表单不变量（auth-required 与 input-required 在整页只渲染 1 份 DOM）", () => {
  const agentMap = new Map([["w-1", { id: "w-1", name: "执行者", role: "worker", online: true }]]);
  const detail = {
    context_id: "ctx_unique_dom",
    title: "审批与追问测试",
    from_node: "owner",
    tasks: [
      {
        id: "t_auth",
        to_agent_id: "w-1",
        state: "auth-required",
        created_at: 1000,
        messages: [{ kind: "auth_request", body: "需要执行 rm", data: { reason: "清理缓存" } }],
      },
      {
        id: "t_input",
        to_agent_id: "w-1",
        state: "input-required",
        created_at: 2000,
        messages: [{ kind: "question", body: "请确认目标环境" }],
      },
    ],
  };
  const vm = buildThreadViewModel(detail, { agentMap });

  // Depth 1 + Depth 2 全部展开：每个表单只出现 1 次
  const htmlDepth12 = renderThreadDetailView(vm, {
    rawLogMode: false,
    expandedNodeIds: new Set(["t_auth", "t_input"]),
    expandedChainIds: new Set(),
    agentMap,
  });
  assert.equal((htmlDepth12.match(/data-decide-approve="t_auth"/g) || []).length, 1);
  assert.equal((htmlDepth12.match(/data-reply-form="t_input"/g) || []).length, 1);

  // Depth 3 原始执行日志模式：顶部待处理有 1 份，日志区内仅文字指引，绝不重复挂载第二份表单
  const htmlDepth3 = renderThreadDetailView(vm, {
    rawLogMode: true,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    agentMap,
  });
  assert.equal((htmlDepth3.match(/data-decide-approve="t_auth"/g) || []).length, 1);
  assert.equal((htmlDepth3.match(/data-reply-form="t_input"/g) || []).length, 1);
  assert.ok(htmlDepth3.includes("请在页面顶部「待你处理」卡片中完成操作"));
});

test("thread-list-model: 「全部」混排手动与自动化（不再折叠），但保留 isRoutineScheduled 供首页过滤，且仅按可信元数据标「定时/事件」", () => {
  const now = Date.now();
  const threads = [
    { context_id: "c_human_ok", title: "[定时] 假装定时的手动任务", updated_at: now, is_scheduled: false, is_cron: false, is_event: false, states: { completed: 1 }, agents: ["w-1"] },
    { context_id: "c_sched_ok", title: "定时巡检正常", updated_at: now - 1000, is_scheduled: true, is_cron: true, states: { completed: 1 }, agents: ["w-1"] },
    {
      context_id: "c_sched_fail",
      title: "定时巡检异常",
      updated_at: now - 2000,
      is_scheduled: true,
      is_cron: true,
      states: { failed: 1 },
      unresolved_failed_count: 1,
      needs_attention_fail_count: 1,
      agents: ["w-1"],
    },
    {
      context_id: "c_event_ok",
      title: "事件检查正常",
      updated_at: now - 1500,
      is_scheduled: true,
      is_event: true,
      states: { completed: 1 },
      agents: ["w-1"],
    },
    {
      context_id: "c_sched_run",
      title: "定时巡检进行中",
      updated_at: now - 500,
      is_scheduled: true,
      is_cron: true,
      states: { working: 1 },
      agents: ["w-1"],
    },
  ];

  const mAll = buildThreadListModel(threads, { filter: "all" });
  assert.deepEqual(
    mAll.visibleItems.map((x) => x.context_id),
    ["c_human_ok", "c_sched_ok", "c_sched_fail", "c_event_ok", "c_sched_run"]
  );
  assert.deepEqual(mAll.visibleItems[0].originBadges, [], "手动任务不得因标题前缀出现定时/事件标识");
  assert.deepEqual(mAll.visibleItems[1].originBadges, ["定时"]);
  assert.equal(mAll.visibleItems[1].isRoutineScheduled, true, "首页仍需 isRoutineScheduled 过滤例行完成记录");
  assert.deepEqual(mAll.visibleItems[3].originBadges, ["事件"]);
  assert.equal(mAll.visibleItems[3].isRoutineScheduled, true);
  assert.equal(mAll.counts.all, 5);
  assert.equal(mAll.counts.active, 1);
  assert.equal(mAll.counts.abnormal, 1);
});

test("后端派生字段: getThread.origin 在分页切片下稳定、listThreadsPage.needs_attention_fail_count 与分池 200 配额", async () => {
  const dir = makeTmpDir("ah-issue196-backend-");
  const dbPath = path.join(dir, "hub.db");
  const store = new HubStore(dbPath);
  const fileStore = new FileStore(store, dir);
  const taskSvc = new TaskService(store, { fileStore });

  try {
    store.createAgent({ id: "leader-1", name: "Leader", role: "leader" });
    store.createAgent({ id: "worker-1", name: "Worker", role: "worker" });

    // 1) 上传两个文件：一个 owner 上传同名 handoff，一个 hub 上传真实 handoff
    const ownerFile = fileStore.put({
      buffer: Buffer.from("user spec"),
      name: "step_1_handoff.md",
      mime: "text/markdown",
      ownerNode: "owner",
    });
    const hubFile = fileStore.put({
      buffer: Buffer.from("hub handoff"),
      name: "step_1_handoff.md",
      mime: "text/markdown",
      ownerNode: "hub",
    });

    // 2) 在同一 context_id 下创建 3 个任务，测试 limit=1 分页时 origin 依然指向第 1 个任务
    const t1 = taskSvc.dispatchTasks({
      fromNode: "owner",
      to: ["leader-1"],
      contextId: "ctx_paginated",
      title: "最早原始需求",
      inputText: "这是最初发起的需求正文",
      attachments: [{ file_id: ownerFile.id }],
    }).tasks[0];
    const t2 = taskSvc.dispatchTasks({
      fromNode: "hub",
      to: ["worker-1"],
      contextId: "ctx_paginated",
      title: "中间任务",
      inputText: "中间执行",
      attachments: [{ file_id: hubFile.id }],
    }).tasks[0];
    taskSvc.dispatchTasks({
      fromNode: "leader-1",
      to: ["worker-1"],
      contextId: "ctx_paginated",
      title: "最新任务",
      inputText: "最新执行",
    });

    const sliced = taskSvc.getThread("ctx_paginated", { limit: 1 });
    assert.equal(sliced.tasks.length, 1);
    assert.equal(sliced.pagination.has_more, true);
    assert.equal(sliced.origin.task_id, t1.id);
    assert.equal(sliced.origin.input_text, "这是最初发起的需求正文");
    assert.equal(sliced.origin.attachments[0].attachment_role, "user_input");

    const full = taskSvc.getThread("ctx_paginated", { limit: 10 });
    const fullT2 = full.tasks.find((x) => x.id === t2.id);
    assert.equal(fullT2.attachments[0].attachment_role, "internal_handoff");

    // 3) Coordinator 子任务失败被已完成总管吸收 -> needs_attention_fail_count 为 0，unresolved_failed_count 仍为 1
    const cRoot = taskSvc.dispatchTasks({
      fromNode: "owner",
      to: ["leader-1"],
      contextId: "ctx_coord_absorbed",
      title: "总管吸收失败子任务",
      inputText: "执行协作",
      source: "coordinator",
      params: {
        coordinator: {
          enabled: true,
          _origin: "hub:coordinator:v1",
          root_task_id: "placeholder",
          round: 1,
          status: "completed",
        },
      },
    }).tasks[0];
    // 更新 root_task_id 为自身并置为 completed
    const rootParams = {
      coordinator: {
        enabled: true,
        _origin: "hub:coordinator:v1",
        root_task_id: cRoot.id,
        round: 1,
        status: "completed",
      },
    };
    store.db
      .prepare("UPDATE tasks SET state = 'completed', completed_at = ?, params_json = ? WHERE id = ?")
      .run(Date.now(), JSON.stringify(rootParams), cRoot.id);

    const cSub = taskSvc.dispatchTasks({
      fromNode: "leader-1",
      to: ["worker-1"],
      contextId: "ctx_coord_absorbed",
      title: "失败子任务",
      inputText: "子任务",
      source: "coordinator_subtask",
      params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: cRoot.id, round: 1 } },
    }).tasks[0];
    store.db.prepare("UPDATE tasks SET state = 'failed', completed_at = ? WHERE id = ?").run(Date.now(), cSub.id);

    // 4) 创建 1 条定时已完成记录，验证 is_scheduled 与 scheduled_summary
    const schedTask = taskSvc.dispatchTasks({
      fromNode: "hub",
      to: ["worker-1"],
      contextId: "ctx_sched_today",
      title: "今日定时巡检",
      inputText: "巡检",
      source: "hub_cron",
    }).tasks[0];
    store.db.prepare("UPDATE tasks SET state = 'completed', completed_at = ? WHERE id = ?").run(Date.now(), schedTask.id);

    const page = taskSvc.listThreadsPage({ limit: 50 });
    const absorbedRow = page.threads.find((x) => x.context_id === "ctx_coord_absorbed");
    assert.ok(absorbedRow);
    assert.equal(absorbedRow.unresolved_failed_count, 1);
    assert.equal(absorbedRow.needs_attention_fail_count, 0);
    assert.equal(absorbedRow.is_scheduled, false);

    const schedRow = page.threads.find((x) => x.context_id === "ctx_sched_today");
    assert.ok(schedRow);
    assert.equal(schedRow.is_scheduled, true);

    // 5) enrichStateSnapshot 含 scheduled_summary，且高频定时记录不会挤掉人工记录
    const mockBroker = {
      currentSeq: () => 1,
      isDeviceOnline: () => true,
      isDeviceConnected: () => true,
      isAgentOnline: () => true,
      isAgentConnected: () => true,
    };
    const snapshot = enrichStateSnapshot({
      store,
      broker: mockBroker,
      configDir: dir,
      hubDeviceId: "",
      taskService: taskSvc,
      schedules: null,
      getHubUrl: () => "",
      getOwnerToken: () => "",
      notifier: null,
    });
    assert.ok(snapshot.scheduled_summary);
    assert.equal(snapshot.scheduled_summary.today_ok_count >= 1, true);
    assert.ok(snapshot.threads.some((x) => x.context_id === "ctx_paginated"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("查询层分池抗刷屏: 1 条人工线程 + 350 条更新的定时线程超出 300 窗口时，人工线程不丢失且今日定时统计精确", () => {
  const dir = makeTmpDir("ah-issue196-pool350-");
  const dbPath = path.join(dir, "hub.db");
  const store = new HubStore(dbPath);
  const fileStore = new FileStore(store, dir);
  const taskSvc = new TaskService(store, { fileStore });

  try {
    store.createAgent({ id: "worker-1", name: "Worker", role: "worker" });
    const baseTs = Date.now() - 10_000;

    // 1 条较早的人工线程
    const manual = taskSvc.dispatchTasks({
      fromNode: "owner",
      to: ["worker-1"],
      contextId: "ctx_manual_anchor",
      title: "核心人工任务",
      inputText: "不要被定时刷屏挤出",
    }).tasks[0];
    store.db
      .prepare("UPDATE tasks SET state = 'completed', created_at = ?, updated_at = ?, completed_at = ? WHERE id = ?")
      .run(baseTs - 60_000, baseTs - 60_000, baseTs - 60_000, manual.id);

    // 批量写入 350 条更新的今日已完成定时线程（远超旧版 300 窗口）
    const insertStmt = store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, from_node, to_agent_id, title, input_text, state,
        source, created_at, updated_at, completed_at
      ) VALUES (?, ?, 'hub', 'worker-1', ?, '巡检', 'completed', 'hub_cron', ?, ?, ?)
    `);
    store.db.exec("BEGIN");
    for (let i = 0; i < 350; i += 1) {
      const ts = baseTs + i;
      insertStmt.run(`t_sched_${i}`, `ctx_sched_${i}`, `定时巡检 #${i}`, ts, ts, ts);
    }
    store.db.exec("COMMIT");

    const mockBroker = {
      currentSeq: () => 1,
      isDeviceOnline: () => true,
      isDeviceConnected: () => true,
      isAgentOnline: () => true,
      isAgentConnected: () => true,
    };
    const snapshot = enrichStateSnapshot({
      store,
      broker: mockBroker,
      configDir: dir,
      hubDeviceId: "",
      taskService: taskSvc,
      schedules: null,
      getHubUrl: () => "",
      getOwnerToken: () => "",
      notifier: null,
    });

    assert.equal(snapshot.threads.length, 200);
    assert.ok(
      snapshot.threads.some((x) => x.context_id === "ctx_manual_anchor"),
      "350 条定时线程刷屏后，快照仍须保底返回人工线程"
    );
    assert.equal(snapshot.scheduled_summary.today_ok_count, 350);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("回归校验: paused_error/waiting_confirm 诚实状态、stripProtocolNoise 不误删正文、hub://files 链接、继续推进表单与扇出部分失败", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "甲", role: "worker", online: true }],
    ["w-2", { id: "w-2", name: "乙", role: "worker", online: true }],
    ["w-3", { id: "w-3", name: "丙", role: "worker", online: true }],
  ]);

  // 1) paused_error 与 waiting_confirm 不算活跃，整体状态为待你处理，liveProgress 为 null，且禁删
  for (const wfStatus of ["paused_error", "waiting_confirm"]) {
    const vm = buildThreadViewModel(
      {
        context_id: `ctx_wf_${wfStatus}`,
        title: "流程测试",
        workflow_run: {
          id: `wf_${wfStatus}`,
          playbook_name: "发布流程",
          status: wfStatus,
          current_step_index: 0,
          steps: [{ name: "步骤1" }],
          step_states: [{ status: "failed", task_ids: [] }],
          error_message: "步骤失败",
        },
        tasks: [{ id: "t1", to_agent_id: "w-1", state: "failed", created_at: 1000, run_id: `wf_${wfStatus}` }],
      },
      { agentMap }
    );
    assert.equal(vm.header.overallStatus, "pending");
    assert.equal(vm.liveProgress, null);
    assert.equal(vm.header.canDelete, false);
  }

  // 2) stripProtocolNoise 仅剥壳保留业务正文，清理转义 system-reminder，且不误吞指引后分隔线正文
  assert.equal(
    stripProtocolNoise("请分析 <a2a-note>业务数据 A</a2a-note> 与 <coordinator-meta>保留内容</coordinator-meta> 并给结论"),
    "请分析 业务数据 A 与 保留内容 并给结论"
  );
  assert.equal(
    stripProtocolNoise("正文开始 &lt;system-reminder&gt;内部提示&lt;/system-reminder&gt; 正文结束"),
    "正文开始  正文结束"
  );
  assert.equal(
    stripProtocolNoise("原始需求\n---\n【负责人异步协作指引】\n系统指引\n---\n用户后续正文"),
    "原始需求\n---\n用户后续正文"
  );

  // 3) hub://files/<id> 交付物渲染为可点击下载链接
  const vmDeliv = buildThreadViewModel(
    {
      context_id: "ctx_deliv",
      title: "交付物下载",
      tasks: [
        {
          id: "td1",
          to_agent_id: "w-1",
          state: "completed",
          created_at: 1000,
          completed_at: 2000,
          receipt: { text: "已生成报告" },
          deliverables: [{ title: "周报.pdf", uri: "hub://files/0123456789abcdef" }],
        },
      ],
    },
    { agentMap }
  );
  const delivHtml = renderThreadDetailView(vmDeliv, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(delivHtml.includes('href="/api/v1/files/0123456789abcdef"'));

  // 4) 已完成协作链 + 在途直派任务同时存在时，点击继续推进可正常渲染表单
  const vmMixed = buildThreadViewModel(
    {
      context_id: "ctx_mixed",
      title: "混合任务",
      coordinator: { root_task_id: "c_root", agent_id: "leader-1", status: "completed", final_task_id: "c_root" },
      tasks: [
        {
          id: "c_root",
          to_agent_id: "leader-1",
          state: "completed",
          created_at: 1000,
          completed_at: 2000,
          params: { coordinator: { enabled: true, root_task_id: "c_root", round: 1 } },
          receipt: { text: "第一阶段完成" },
        },
        { id: "t_direct_run", to_agent_id: "w-1", state: "working", created_at: 3000 },
      ],
    },
    { agentMap }
  );
  const mixedHtml = renderThreadDetailView(vmMixed, {
    agentMap,
    continueOpen: true,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(mixedHtml.includes('data-coord-continue-form="c_root"'));

  // 5) 扇出 3 位成员中 2 位成功 1 位失败时，仍保留完整 fanout_opinions 与综合按钮
  const vmFanoutPartial = buildThreadViewModel(
    {
      context_id: "ctx_fanout_partial",
      title: "多方评审",
      tasks: [
        { id: "fp1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "完整意见 A".repeat(40) } },
        { id: "fp2", to_agent_id: "w-2", state: "completed", created_at: 1100, completed_at: 2100, receipt: { text: "完整意见 B".repeat(40) } },
        { id: "fp3", to_agent_id: "w-3", state: "failed", created_at: 1200, completed_at: 1500, error_message: "超时" },
      ],
    },
    { agentMap }
  );
  assert.equal(vmFanoutPartial.resultSection.mode, "fanout_opinions");
  assert.equal(vmFanoutPartial.resultSection.canSummarize, true);
  assert.equal(vmFanoutPartial.resultSection.opinions.length, 3);
});

test("PR #200 回归: 终态 T3 链接读取真实字段与非本机回环安全降级", () => {
  const HTTP = "http:" + "//";
  const HTTPS = "https:" + "//";
  const agentMap = new Map([["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }]]);

  const loopbackUrls = [
    `${HTTP}127.0.0.2:3773/t3_1`,
    `${HTTP}0.0.0.0:3773/t3_2`,
    `${HTTP}[::ffff:127.0.0.1]:3773/t3_3`,
    `${HTTP}localhost.:3773/t3_4`,
    `${HTTP}user:pass@127.0.0.1:3773/t3_5`,
  ];
  const remoteUrl = `${HTTPS}t3.example.invalid/sessions/s_remote`;

  const detail = {
    context_id: "ctx_t3_links",
    title: "T3 终态链接测试",
    tasks: [
      ...loopbackUrls.map((url, idx) => ({
        id: `t_lb_${idx}`,
        to_agent_id: "w-1",
        state: "completed",
        created_at: 1000 + idx * 100,
        completed_at: 1050 + idx * 100,
        progress: { t3_pulse: { thread_id: `t3_${idx + 1}`, thread_link: url } },
        receipt: { summary: `完成 ${idx}` },
      })),
      {
        id: "t_remote",
        to_agent_id: "w-1",
        state: "completed",
        created_at: 3000,
        completed_at: 3500,
        receipt: { summary: "远程完成", meta: { thread_link: remoteUrl, session_id: "s_remote" } },
      },
    ],
  };

  const vm = buildThreadViewModel(detail, { agentMap });
  const nodes = vm.processModel.chains[0].stages[0].workerNodes;
  assert.equal(nodes[0].t3Info?.thread_link, loopbackUrls[0]);
  assert.equal(nodes[0].t3Info?.thread_id, "t3_1");
  const remoteNode = nodes.find((n) => n.taskId === "t_remote");
  assert.equal(remoteNode?.t3Info?.thread_link, remoteUrl);
  assert.equal(remoteNode?.t3Info?.thread_id, "s_remote");

  const agentMapLocal = new Map([["w-1", { id: "w-1", name: "代码手", role: "worker", online: true, is_local: true }]]);
  // 远端浏览器访问时：所有回环地址均安全降级隐藏，仅非回环远程地址保留 <a>
  const htmlRemote = renderThreadDetailView(vm, {
    agentMap: agentMapLocal,
    pageHostname: "hub.example.invalid",
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  for (const lbUrl of loopbackUrls) {
    assert.ok(!htmlRemote.includes(`href="${lbUrl}"`), `远端访问不应渲染回环链接: ${lbUrl}`);
  }
  assert.ok(htmlRemote.includes(`href="${remoteUrl}"`), "非回环远程 T3 链接应保留可点击跳转");

  // 本机浏览器访问时：标准回环地址可正常点击，但含 userinfo 的 URL 仍被 parseSafeHttpUrl 拦截
  const htmlLocal = renderThreadDetailView(vm, {
    agentMap: agentMapLocal,
    pageHostname: "localhost",
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(htmlLocal.includes(`href="${loopbackUrls[0]}"`), "本机访问应保留回环 T3 直达链接");
  assert.ok(!htmlLocal.includes("user:pass@"), "含 userinfo 的回环 URL 即使本机访问也必须拦截");
});

test("PR #200 回归: M2 proactive 追派（含 triggered_by_activity_id）、failed 崩溃与发过 instruction 均不被误隐藏", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }],
    ["w-2", { id: "w-2", name: "审查手", role: "worker", online: true }],
  ]);

  const detail = {
    context_id: "ctx_m2_proactive",
    title: "M2 中途研判回归",
    coordinator: {
      root_task_id: "t_r1",
      agent_id: "leader-1",
      status: "completed",
      current_round: 6,
      business_round: 2,
      max_rounds: 6,
      final_task_id: "t_r6",
      rounds: [
        { round: 1, task_id: "t_r1", subtask_ids: ["t_s1"] },
        { round: 2, task_id: "t_r2_dispatch", subtask_ids: ["t_s_nested"] },
        { round: 3, task_id: "t_r3_failed", subtask_ids: [] },
        { round: 4, task_id: "t_r4_instruct", subtask_ids: [] },
        { round: 5, task_id: "t_r5_true_noop", subtask_ids: [] },
        { round: 6, task_id: "t_r6", subtask_ids: [] },
      ],
    },
    tasks: [
      {
        id: "t_r1",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator",
        created_at: 1000,
        completed_at: 1500,
        params: { coordinator: { enabled: true, _origin: "hub:coordinator:v1", root_task_id: "t_r1", round: 1 } },
        receipt: { summary: "派发初始任务" },
      },
      {
        id: "t_s1",
        parent_task_id: "t_r1",
        to_agent_id: "w-1",
        state: "completed",
        source: "coordinator_subtask",
        created_at: 1600,
        completed_at: 9000,
        params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "t_r1", round: 1 } },
        messages: [
          {
            kind: "instruction",
            from_node: "leader-1",
            body: "请补充边界测试",
            created_at: 5200,
          },
        ],
        receipt: { summary: "主任务完成" },
      },
      {
        id: "t_r2_dispatch",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 2000,
        completed_at: 2500,
        params: {
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: "t_r1",
            round: 2,
            wake_reason: "proactive",
          },
        },
        receipt: { summary: "根据发现追派复核子任务" },
      },
      {
        id: "t_s_nested",
        parent_task_id: "t_r2_dispatch",
        to_agent_id: "w-2",
        state: "completed",
        source: "coordinator_subtask",
        created_at: 2600,
        completed_at: 3000,
        params: {
          _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "t_r1", round: 2 },
          triggered_by_activity_id: 501,
        },
        receipt: { summary: "复核完成" },
      },
      {
        id: "t_r3_failed",
        to_agent_id: "leader-1",
        state: "failed",
        error_message: "LLM 超时",
        source: "coordinator_wakeup",
        created_at: 3500,
        completed_at: 3900,
        params: {
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: "t_r1",
            round: 3,
            wake_reason: "proactive",
          },
        },
      },
      {
        id: "t_r4_instruct",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 5000,
        completed_at: 5500,
        params: {
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: "t_r1",
            round: 4,
            wake_reason: "proactive",
          },
        },
        receipt: { summary: "已向代码手下发补充指示" },
      },
      {
        id: "t_r5_true_noop",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 6000,
        completed_at: 6100,
        params: {
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: "t_r1",
            round: 5,
            wake_reason: "proactive",
          },
        },
        receipt: { summary: "无新动作" },
      },
      {
        id: "t_r6",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator_wakeup",
        created_at: 9100,
        completed_at: 9500,
        params: { coordinator: { enabled: true, _origin: "hub:coordinator:v1", root_task_id: "t_r1", round: 6 } },
        receipt: { summary: "全部完成", text: "最终交付结论" },
      },
    ],
  };

  assert.equal(isZeroActionProactiveTurn(detail.tasks[4], { directSubtaskCount: 0 }), false, "failed 状态 proactive 不得隐藏");
  assert.equal(isZeroActionProactiveTurn(detail.tasks[5], { directSubtaskCount: 0, sentInstructionCount: 1 }), false, "发过 instruction 的 proactive 不得隐藏");

  const vm = buildThreadViewModel(detail, {
    agentMap,
    activities: [
      { id: 501, task_id: "t_s1", actor_id: "w-1", kind: "finding", body: "发现竞态问题", created_at: 1900 },
    ],
  });

  // 仅有 t_r5_true_noop 这一轮真正零动作被隐藏
  assert.equal(vm.processModel.hiddenProactiveCount, 1);
  const stageLeaderIds = vm.processModel.chains[0].stages.map((s) => s.leaderNode?.taskId).filter(Boolean);
  assert.ok(stageLeaderIds.includes("t_r2_dispatch"), "追派带 triggered_by_activity_id 子任务的 proactive 必须保留");
  assert.ok(stageLeaderIds.includes("t_r3_failed"), "failed 的 proactive 必须保留");
  assert.ok(stageLeaderIds.includes("t_r4_instruct"), "发送过 instruction 的 proactive 必须保留");
  assert.ok(!stageLeaderIds.includes("t_r5_true_noop"), "真正零动作的 completed proactive 应隐藏");
});

test("PR #200 回归: M2 双账本 business_round < max_rounds <= current_round 时仍允许补充要求", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }],
  ]);

  const makeDetail = (businessRound, currentRound, maxRounds) => ({
    context_id: "ctx_dual_ledger",
    title: "双账本测试",
    coordinator: {
      root_task_id: "t_root",
      agent_id: "leader-1",
      status: "waiting_subtasks",
      business_round: businessRound,
      current_round: currentRound,
      max_rounds: maxRounds,
    },
    tasks: [
      {
        id: "t_root",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator",
        created_at: 1000,
        completed_at: 1500,
        params: { coordinator: { enabled: true, root_task_id: "t_root", round: 1 } },
      },
      {
        id: "t_sub",
        parent_task_id: "t_root",
        to_agent_id: "w-1",
        state: "working",
        source: "coordinator_subtask",
        created_at: 1600,
        params: { _coord_subtask: { root_task_id: "t_root", round: 1 } },
      },
    ],
  });

  // 提前唤醒把 current_round 推到了 max_rounds(5)，但 business_round 仅为 2 -> 仍可补充要求
  const vmCanSteer = buildThreadViewModel(makeDetail(2, 5, 5), { agentMap });
  assert.equal(vmCanSteer.liveProgress?.isFinalRound, false);
  const htmlCanSteer = renderThreadDetailView(vmCanSteer, {
    agentMap,
    steerOpen: true,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(htmlCanSteer.includes('data-coord-steer-form="ctx_dual_ledger"') && htmlCanSteer.includes('data-coord-root="t_root"'), "business_round 未达上限时应允许补充要求");

  // business_round 真正达到 max_rounds -> 锁定补充要求
  const vmFinal = buildThreadViewModel(makeDetail(5, 5, 5), { agentMap });
  assert.equal(vmFinal.liveProgress?.isFinalRound, true);
});

test("PR #200 回归: 定时协作吸收子任务失败后正确计入 scheduled_summary.today_ok_count 且不落入 scheduled_attention", () => {
  const dir = makeTmpDir("ah-issue196-sched-absorb-");
  const dbPath = path.join(dir, "hub.db");
  const store = new HubStore(dbPath);
  const fileStore = new FileStore(store, dir);
  const taskSvc = new TaskService(store, { fileStore });

  try {
    store.createAgent({ id: "leader-1", name: "Leader", role: "leader" });
    store.createAgent({ id: "worker-1", name: "Worker", role: "worker" });
    const now = Date.now();

    const schedRoot = taskSvc.dispatchTasks({
      fromNode: "hub",
      to: ["leader-1"],
      contextId: "ctx_sched_coord_ok",
      title: "定时协作巡检",
      inputText: "巡检",
      source: "coordinator",
      scheduleId: "sch_daily_1",
      params: {
        coordinator: {
          enabled: true,
          _origin: "hub:coordinator:v1",
          root_task_id: "placeholder",
          round: 1,
          status: "completed",
        },
      },
    }).tasks[0];
    store.db
      .prepare("UPDATE tasks SET state = 'completed', completed_at = ?, updated_at = ?, params_json = ? WHERE id = ?")
      .run(
        now,
        now,
        JSON.stringify({
          coordinator: {
            enabled: true,
            _origin: "hub:coordinator:v1",
            root_task_id: schedRoot.id,
            round: 1,
            status: "completed",
          },
        }),
        schedRoot.id
      );

    const schedSubFail = taskSvc.dispatchTasks({
      fromNode: "leader-1",
      to: ["worker-1"],
      contextId: "ctx_sched_coord_ok",
      title: "子任务临时失败",
      inputText: "子检查",
      source: "coordinator_subtask",
      params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: schedRoot.id, round: 1 } },
    }).tasks[0];
    store.db
      .prepare("UPDATE tasks SET state = 'failed', completed_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, schedSubFail.id);

    // 1) scheduled_attention 队列不应包含已被总管吸收的定时协作
    const attnPage = taskSvc.listThreadsPage({ scheduledFilter: "scheduled_attention", limit: 50 });
    assert.equal(attnPage.threads.some((t) => t.context_id === "ctx_sched_coord_ok"), false);

    // 2) listThreadsPage 的 needs_attention_fail_count 为 0
    const allPage = taskSvc.listThreadsPage({ limit: 50 });
    const row = allPage.threads.find((t) => t.context_id === "ctx_sched_coord_ok");
    assert.ok(row);
    assert.equal(row.needs_attention_fail_count, 0);

    // 3) enrichStateSnapshot.scheduled_summary.today_ok_count 正确计入 +1
    const snapshot = enrichStateSnapshot({
      store,
      broker: {
        currentSeq: () => 1,
        isDeviceOnline: () => true,
        isDeviceConnected: () => true,
        isAgentOnline: () => true,
        isAgentConnected: () => true,
      },
      configDir: dir,
      hubDeviceId: "",
      taskService: taskSvc,
      schedules: null,
      getHubUrl: () => "",
      getOwnerToken: () => "",
      notifier: null,
    });
    assert.equal(snapshot.scheduled_summary.today_ok_count, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR #200 回归: receipt.meta.actual_model / progress.receipt_schema_validation / progress.message / progress.percent 兼容与 clamp", () => {
  const agentMap = new Map([["w-1", { id: "w-1", name: "执行者", role: "worker", online: true }]]);
  const detail = {
    context_id: "ctx_meta_compat",
    title: "元数据兼容测试",
    tasks: [
      {
        id: "t_meta_1",
        to_agent_id: "w-1",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        receipt: { summary: "完成", meta: { actual_model: "claude-opus-4-6" } },
        progress: { receipt_schema_validation: { valid: true } },
      },
      {
        id: "t_prog_hi",
        to_agent_id: "w-1",
        state: "working",
        created_at: 2100,
        progress: { message: "正在构建镜像", percent: 150 },
      },
      {
        id: "t_prog_lo",
        to_agent_id: "w-1",
        state: "working",
        created_at: 2200,
        progress: { message: "初始化环境", percent: -15 },
      },
    ],
  };

  const vm = buildThreadViewModel(detail, { agentMap });
  const nodes = vm.processModel.chains[0].stages[0].workerNodes;
  const nMeta = nodes.find((n) => n.taskId === "t_meta_1");
  const nHi = nodes.find((n) => n.taskId === "t_prog_hi");
  const nLo = nodes.find((n) => n.taskId === "t_prog_lo");

  assert.equal(nMeta?.actualModel, "claude-opus-4-6");
  assert.equal(nMeta?.schemaValidation?.valid, true);
  assert.ok(nHi?.progressText?.includes("正在构建镜像") && nHi?.progressText?.includes("100%"), `percent>100 应 clamp 为 100%: ${nHi?.progressText}`);
  assert.ok(nLo?.progressText?.includes("初始化环境") && nLo?.progressText?.includes("0%"), `percent<0 应 clamp 为 0%: ${nLo?.progressText}`);
});

test("PR6: 固定串行/并行分支/动态协作进度诚实呈现（不伪造分母或未来步骤）", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "甲", role: "worker", online: true }],
    ["w-2", { id: "w-2", name: "乙", role: "worker", online: true }],
    ["w-3", { id: "w-3", name: "丙", role: "worker", online: true }],
  ]);

  // 1) 固定串行流程：有可靠总步数时在列表、进度条与过程骨架均显示「第 2/4 步」
  const listSerial = buildThreadListItem(
    {
      context_id: "ctx_wf_serial",
      title: "固定发布流程",
      states: { working: 1 },
      workflow: {
        id: "wf_s1",
        status: "running",
        is_dag: false,
        current_step_index: 1,
        total_steps: 4,
        current_step_name: "审稿",
      },
      agents: ["w-1", "w-1"],
    },
    { agentMap }
  );
  assert.equal(listSerial.subtitle, "第 2/4 步 · 审稿");
  assert.deepEqual(listSerial.agents, ["w-1"], "列表 agents 应去重");

  const serialDetail = {
    context_id: "ctx_wf_serial",
    title: "固定发布流程",
    workflow_run: {
      id: "wf_s1",
      playbook_name: "内容发布",
      status: "running",
      current_step_index: 1,
      steps: [{ name: "采集" }, { name: "审稿" }, { name: "排版" }, { name: "归档" }],
      step_states: [
        { status: "completed", task_ids: ["t_s1"] },
        { status: "running", task_ids: ["t_s2", "t_s2"] }, // 故意重复验证去重
        { status: "pending", task_ids: [] },
        { status: "pending", task_ids: [] },
      ],
    },
    tasks: [
      { id: "t_s1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { summary: "已采集 10 条" } },
      { id: "t_s2", to_agent_id: "w-2", state: "working", created_at: 2500, claimed_at: 3000 },
    ],
  };
  const vmSerial = buildThreadViewModel(serialDetail, { agentMap, now: 8000 });
  assert.equal(vmSerial.liveProgress?.progressMeta?.mode, "workflow_serial");
  assert.equal(vmSerial.liveProgress?.progressMeta?.stepIndex, 2);
  assert.equal(vmSerial.liveProgress?.progressMeta?.stepTotal, 4);
  assert.equal(vmSerial.liveProgress?.progressMeta?.queueWaitMs, 500);
  assert.equal(vmSerial.liveProgress?.progressMeta?.execDurationMs, 5000);
  assert.equal(vmSerial.processModel.chains[0].stages[1].workerNodes.length, 1, "重复 task_ids 应去重");
  const serialHtml = renderThreadDetailView(vmSerial, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(serialHtml.includes("第 2/4 步"));
  assert.ok(serialHtml.includes("正在处理，暂未收到阶段进展"));
  assert.ok(serialHtml.includes("排队等待 500ms") && serialHtml.includes("已执行 5s"));

  // 2) 并行 DAG 分支：不伪造串行「第 X/Y 步」分母，展示真实正在执行项与已完成项
  const parallelDetail = {
    context_id: "ctx_wf_dag",
    title: "并行调研流程",
    workflow_run: {
      id: "wf_dag1",
      playbook_name: "并行分析",
      status: "running",
      current_step_index: 1,
      steps: [
        { name: "背景收集" },
        { name: "竞品对比", depends_on: [0] },
        { name: "风险评估", depends_on: [0] },
      ],
      step_states: [
        { status: "completed", task_ids: ["td_1"] },
        { status: "running", task_ids: ["td_2"] },
        { status: "running", task_ids: ["td_3"] },
      ],
    },
    tasks: [
      { id: "td_1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { summary: "背景完成" } },
      { id: "td_2", to_agent_id: "w-2", title: "竞品对比", state: "working", created_at: 2100 },
      { id: "td_3", to_agent_id: "w-3", title: "风险评估", state: "submitted", created_at: 2200 },
    ],
  };
  const vmParallel = buildThreadViewModel(parallelDetail, { agentMap, now: 5200 });
  assert.equal(vmParallel.liveProgress?.progressMeta?.mode, "workflow_parallel");
  assert.equal(vmParallel.liveProgress?.progressMeta?.stepTotal, null);
  const parallelHtml = renderThreadDetailView(vmParallel, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(!parallelHtml.includes("第 2/3 步"), "并行/DAG 流程不应伪造串行第 X/Y 步");
  assert.ok(parallelHtml.includes("当前：") && parallelHtml.includes("已完成 1 项"));
  assert.ok(parallelHtml.includes("排队等待开始"), "submitted 子节点应明确显示排队等待开始");

  // 3) 动态总管协作：只显示已知负责人、当前工作、已完成项与耗时，绝不绘制 /max_rounds 或 /max_subtasks
  const coordActive = {
    context_id: "ctx_coord_dyn",
    title: "动态排障",
    coordinator: {
      root_task_id: "cr_1",
      agent_id: "leader-1",
      status: "waiting_subtasks",
      current_round: 2,
      business_round: 2,
      max_rounds: 8,
      total_subtasks: 2,
      max_subtasks: 12,
    },
    tasks: [
      {
        id: "cr_1",
        to_agent_id: "leader-1",
        state: "completed",
        source: "coordinator",
        created_at: 1000,
        completed_at: 1500,
        params: { coordinator: { enabled: true, root_task_id: "cr_1", round: 1 } },
        receipt: { summary: "已拆解首批排查" },
      },
      {
        id: "cs_done",
        parent_task_id: "cr_1",
        to_agent_id: "w-1",
        title: "查日志",
        state: "completed",
        source: "coordinator_subtask",
        created_at: 1600,
        completed_at: 3600,
        params: { _coord_subtask: { root_task_id: "cr_1", round: 1 } },
        receipt: { summary: "日志异常定位完毕" },
      },
      {
        id: "cs_run",
        parent_task_id: "cr_1",
        to_agent_id: "w-2",
        title: "核对配置",
        state: "working",
        source: "coordinator_subtask",
        created_at: 2000,
        claimed_at: 2500,
        params: { _coord_subtask: { root_task_id: "cr_1", round: 1 } },
      },
    ],
  };
  const vmDyn = buildThreadViewModel(coordActive, { agentMap, now: 7500 });
  assert.equal(vmDyn.liveProgress?.progressMeta?.mode, "coordinator");
  assert.equal(vmDyn.liveProgress?.progressMeta?.stepTotal, null);
  assert.equal(vmDyn.liveProgress?.progressMeta?.leaderName, "总管");
  assert.equal(vmDyn.liveProgress?.progressMeta?.completedItems.length, 1);
  assert.equal(vmDyn.liveProgress?.progressMeta?.currentItems.length, 1);
  const dynHtml = renderThreadDetailView(vmDyn, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(dynHtml.includes("总管 正在协调") && dynHtml.includes("已完成 1 项"));
  assert.ok(!dynHtml.includes("/8") && !dynHtml.includes("/12"), "动态协作不得绘制 max_rounds/max_subtasks 分母");
  assert.ok(dynHtml.includes("正在处理，暂未收到阶段进展"), "无阶段消息应诚实展示固定文案");
});

test("PR6: 节点去重（含循环 triggered_by_activity_id 防死循环）与无阶段/仅存活信号诚实提示", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "甲", role: "worker", online: true }],
    ["w-2", { id: "w-2", name: "乙", role: "worker", online: true }],
  ]);

  // 循环活动引用 + 重复任务对象
  const subA = {
    id: "sub_a",
    parent_task_id: "root_1",
    to_agent_id: "w-1",
    state: "completed",
    source: "coordinator_subtask",
    created_at: 2000,
    completed_at: 3000,
    params: { _coord_subtask: { root_task_id: "root_1", round: 1, triggered_by_activity_id: 2 } },
    receipt: { summary: "A 完成" },
  };
  const subB = {
    id: "sub_b",
    parent_task_id: "root_1",
    to_agent_id: "w-2",
    state: "completed",
    source: "coordinator_subtask",
    created_at: 2100,
    completed_at: 3100,
    params: { _coord_subtask: { root_task_id: "root_1", round: 1, triggered_by_activity_id: 1 } },
    receipt: { summary: "B 完成" },
  };
  const vmCycle = buildThreadViewModel(
    {
      context_id: "ctx_cycle",
      title: "循环去重测试",
      coordinator: { root_task_id: "root_1", agent_id: "leader-1", status: "completed", final_task_id: "root_1" },
      tasks: [
        {
          id: "root_1",
          to_agent_id: "leader-1",
          state: "completed",
          source: "coordinator",
          created_at: 1000,
          completed_at: 4000,
          params: { coordinator: { enabled: true, root_task_id: "root_1", round: 1 } },
          receipt: { text: "总管已完成" },
        },
        subA,
        subA,
        subB,
      ],
    },
    {
      agentMap,
      activities: [
        { id: 1, task_id: "sub_a", body: "a" },
        { id: 2, task_id: "sub_b", body: "b" },
      ],
    }
  );
  assert.equal(vmCycle.rawTasks.length, 3, "rawTasks 应按 task.id 去重");
  const allRenderedTaskIds = [];
  const collect = (node) => {
    if (!node) return;
    allRenderedTaskIds.push(node.taskId);
    for (const c of node.followUps || []) collect(c);
  };
  for (const st of vmCycle.processModel.chains[0].stages) {
    collect(st.leaderNode);
    for (const wn of st.workerNodes) collect(wn);
  }
  assert.equal(new Set(allRenderedTaskIds).size, allRenderedTaskIds.length, "过程树节点不得重复");
  assert.ok(allRenderedTaskIds.includes("sub_a") && allRenderedTaskIds.includes("sub_b"), "环引用断环后节点不可丢失");

  // 单任务无阶段进展但在线：不推测具体动作
  const vmSilent = buildThreadViewModel(
    {
      context_id: "ctx_silent",
      title: "静默执行中",
      tasks: [{ id: "ts_1", to_agent_id: "w-1", state: "working", created_at: 1000 }],
    },
    { agentMap, now: 6000 }
  );
  assert.equal(vmSilent.liveProgress?.headline, "甲 正在处理，暂未收到阶段进展");
  assert.equal(vmSilent.liveProgress?.detailLine, "仅收到在线存活信号，暂不推测具体动作");
});

test("PR6: 无正文但有附件/结构化结果不被抹掉，真正空回执不冒充成功交付", () => {
  const agentMap = new Map([["w-1", { id: "w-1", name: "报告助手", role: "worker", online: true }]]);

  // 1) 无正文但有 worker_artifact 附件 -> verified，结果区保留下载附件
  const vmAttOnly = buildThreadViewModel(
    {
      context_id: "ctx_att_only",
      title: "生成周报文件",
      tasks: [
        {
          id: "ta_1",
          to_agent_id: "w-1",
          state: "completed",
          created_at: 1000,
          completed_at: 2000,
          receipt: {
            attachments: [{ file_id: "a1b2c3d4e5f60718", name: "weekly.pdf", attachment_role: "worker_artifact" }],
          },
        },
      ],
    },
    { agentMap }
  );
  assert.equal(vmAttOnly.header.overallStatus, "completed");
  assert.equal(vmAttOnly.actionItems.length, 0);
  assert.equal(vmAttOnly.resultSection?.mode, "direct_reply");
  const attHtml = renderThreadDetailView(vmAttOnly, { agentMap, expandedNodeIds: new Set(["ta_1"]), expandedChainIds: new Set() });
  assert.ok(attHtml.includes("weekly.pdf"), "无正文但有附件时结果区与详情均应保留附件");
  assert.ok(attHtml.includes("未附带正文，已返回交付附件。"));

  // 2) 无正文但有业务 receipt.data（剔除纯 meta 键）-> verified，直接展示结构化结果
  const structuredTask = {
    id: "td_1",
    to_agent_id: "w-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: {
      data: {
        session_id: "sess_hidden",
        actual_model: "gpt-test",
        matched_count: 7,
        items: ["alpha", "beta"],
      },
    },
  };
  const extracted = extractStructuredReceiptVM(structuredTask);
  assert.deepEqual(extracted?.data, { matched_count: 7, items: ["alpha", "beta"] });
  const vmDataOnly = buildThreadViewModel(
    { context_id: "ctx_data_only", title: "结构化查询", tasks: [structuredTask] },
    { agentMap }
  );
  assert.equal(vmDataOnly.header.overallStatus, "completed");
  const dataHtml = renderThreadDetailView(vmDataOnly, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(dataHtml.includes("matched_count") && !dataHtml.includes("sess_hidden"), "结果区应展示业务结构化字段并剔除运行元数据");

  // 3) 真正空回执 -> 绝不渲染绿色「已完成」或虚假交付结果
  const vmEmpty = buildThreadViewModel(
    {
      context_id: "ctx_empty",
      title: "空返回",
      tasks: [{ id: "te_1", to_agent_id: "w-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: {} }],
    },
    { agentMap }
  );
  assert.equal(vmEmpty.header.overallStatus, "needs_review");
  assert.equal(vmEmpty.header.overallStatusLabel, "空回执 · 待核实");
  assert.equal(vmEmpty.resultSection?.mode, "empty_receipt");
  const emptyHtml = renderThreadDetailView(vmEmpty, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(emptyHtml.includes("未收到有效交付内容（空回执）"));
  assert.ok(emptyHtml.includes("空回执 · 待核实"));
});

test("PR6: 已知错误码人话与建议、未知错误诚实提示（严守 #218 零猜测）与技术区全面脱敏", () => {
  const agentMap = new Map([
    ["leader-1", { id: "leader-1", name: "总管", role: "leader", online: true }],
    ["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }],
  ]);
  const SECRET_OWNER = "ah_owner_supersecret12345";
  const SECRET_SK = "sk-proj-abcdefghijklmnopqrstuvwxyz";
  const SECRET_GHP = "ghp_0123456789abcdefghij1234";
  const SECRET_DB = "postgres://admin:TopSecretPW@db.example.invalid/app";

  // 1) 已知旧错误码
  assert.equal(explainFailureVM("task_lease_expired").code, "task_lease_expired");
  assert.ok(explainFailureVM("task_lease_expired").summary.includes("执行超时"));
  assert.equal(explainFailureVM("receipt_schema_violation: missing title").code, "receipt_schema_violation");
  assert.equal(explainFailureVM("receipt_schema_violation_lease_expired: bad").code, "receipt_schema_violation_lease_expired");
  assert.equal(explainFailureVM("coordinator_deadline_exceeded").code, "deadline_exceeded");
  assert.equal(explainFailureVM("coordinator_max_rounds_reached").code, "max_rounds_reached");
  assert.equal(explainFailureVM("coordinator_max_subtasks_reached").code, "max_subtasks_reached");
  assert.equal(explainFailureVM("unanswered_question_timeout").code, "unanswered_question_timeout");
  assert.equal(explainFailureVM("", { state: "rejected" }).code, "rejected");

  // 2) #218 未就绪：未知报错含 429/quota/401/reset at 时绝不猜测类型或编造恢复时间
  const unknownQuota = explainFailureVM(`429 quota exceeded usage limit reached reset at 18:00 token=${SECRET_SK}`);
  assert.equal(unknownQuota.known, false);
  assert.equal(unknownQuota.summary, "未收到明确失败原因");
  assert.ok(!unknownQuota.summary.includes("额度") && !unknownQuota.summary.includes("限流") && !unknownQuota.summary.includes("18:00"));
  assert.ok(!unknownQuota.rawEvidence.includes(SECRET_SK), "失败证据必须脱敏");
  assert.ok(unknownQuota.rawEvidence.includes("[REDACTED]"));

  const unknownEmpty = explainFailureVM("");
  assert.equal(unknownEmpty.known, false);
  assert.equal(unknownEmpty.summary, "未收到明确失败原因");
  assert.equal(unknownEmpty.rawEvidence, "");

  // 3) 脱敏函数保留 hub://files/<hex> 引用，清理多种常见凭据
  const sampleText = `hub://files/0123456789abcdef ${SECRET_OWNER} ${SECRET_SK} ${SECRET_GHP} ${SECRET_DB} 密码："MyPass1234" Authorization: Bearer abcdef1234567890`;
  const redacted = redactSensitiveDisplayText(sampleText);
  assert.ok(redacted.includes("hub://files/0123456789abcdef"), "hub://files 引用必须保留");
  assert.ok(!redacted.includes(SECRET_OWNER));
  assert.ok(!redacted.includes(SECRET_SK));
  assert.ok(!redacted.includes(SECRET_GHP));
  assert.ok(!redacted.includes("TopSecretPW"));
  assert.ok(!redacted.includes("MyPass1234"));
  assert.ok(!redacted.includes("abcdef1234567890"));

  // 4) 负责人接手失败 + Depth 3 脱敏技术区验证
  const coordFailDetail = {
    context_id: "ctx_coord_fail",
    title: "负责人失败案例",
    coordinator: {
      root_task_id: "cf_1",
      agent_id: "leader-1",
      status: "failed",
      error_message: `coordinator_deadline_exceeded api_key="${SECRET_SK}"`,
    },
    tasks: [
      {
        id: "cf_1",
        to_agent_id: "leader-1",
        state: "failed",
        source: "coordinator",
        created_at: 1000,
        completed_at: 5000,
        input_text: `连接 ${SECRET_DB} 执行`,
        error_message: `boom token=${SECRET_OWNER}`,
        workspace: `/tmp/work?token=${SECRET_OWNER}`,
        params: { coordinator: { enabled: true, root_task_id: "cf_1", round: 1 } },
        receipt: { text: `debug ${SECRET_GHP}`, data: { key: SECRET_SK } },
        messages: [{ kind: "error", from_node: "leader-1", body: `failed with ${SECRET_OWNER}`, created_at: 4000 }],
      },
    ],
  };
  const vmFail = buildThreadViewModel(coordFailDetail, { agentMap });
  const rawHtml = renderThreadDetailView(vmFail, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(rawHtml.includes("已超过本次协作的总时限"));
  assert.ok(rawHtml.includes("已自动对常见令牌、密钥、口令与带凭据链接做脱敏显示"));
  for (const secret of [SECRET_OWNER, SECRET_SK, SECRET_GHP, "TopSecretPW"]) {
    assert.ok(!rawHtml.includes(secret), `Depth 3 原始日志不得泄露敏感串: ${secret}`);
  }
});

test("PR6: 列表与详情对 paused_error 判定一致，且关注候选未读完时不显示虚假空状态", () => {
  const th = {
    context_id: "ctx_wf_paused",
    title: "暂停流程",
    states: { failed: 1 },
    workflow: { id: "wf_p1", status: "paused_error" },
    is_scheduled: false,
    agents: ["w-1"],
  };
  const item = buildThreadListItem(th);
  assert.equal(item.overallStatus, "pending", "paused_error 在列表侧应与详情一致归类为 pending");
  assert.equal(item.statusDotTone, "amber");

  const listModelMore = buildThreadListModel(
    [{ context_id: "c_cap_1", title: "额度阻塞", states: { failed: 1 }, unresolved_failed_count: 1, capacity_blocked_count: 1, needs_attention_fail_count: 0, agents: ["w-1"], updated_at: 1000 }],
    { filter: "pending", attentionHasMore: true }
  );
  const bodyHtml = renderThreadListBody({
    listModel: listModelMore,
    hasMore: true,
    loadedCount: 1,
    isAttentionView: true,
  });
  assert.ok(bodyHtml.includes("还有更多记录"), "未读完关注候选时必须提示还有更多记录");
  assert.ok(!bodyHtml.includes("当前没有待你处理的事项"), "未读完关注候选时不得显示虚假空状态");
  assert.ok(bodyHtml.includes("继续加载更多"));
});

test("PR6B + 合并回归: 结构化失败分类、无/估算 reset_at 不承诺恢复、受限不直接重试、零重复块", () => {
  const SECRET_KEY = "sk-proj-pr6bsecret1234567890abcd";
  const agentMap = new Map([
    ["w-1", { id: "w-1", name: "代码手", role: "worker", online: true }],
  ]);

  // 1) quota_exhausted 带显式 reset_at -> 展示预计恢复时间，不渲染立即重试按钮，单块无重复
  const explicitResetIso = "2026-12-24T00:00:00.000Z";
  const vmQuotaExplicit = buildThreadViewModel(
    {
      context_id: "ctx_pr6b_q1",
      title: "额度明确恢复时间",
      tasks: [
        {
          id: "tq_1",
          to_agent_id: "w-1",
          state: "failed",
          created_at: 1000,
          completed_at: 2000,
          error_message: `You hit usage limit api_key=${SECRET_KEY}`,
          failure: {
            error_class: "quota_exhausted",
            error_provider: "codex",
            reset_at: explicitResetIso,
            estimated: false,
            error_text: `usage limit reached token=${SECRET_KEY}`,
            label: "额度阻塞",
            summary: "额度阻塞（codex），预计 2026-12-24 08:00 恢复",
          },
        },
      ],
    },
    { agentMap }
  );
  assert.equal(vmQuotaExplicit.header.overallStatus, "capacity_blocked");
  assert.equal(vmQuotaExplicit.header.overallStatusLabel, "额度阻塞");
  const q1DetailHtml = renderThreadDetailView(vmQuotaExplicit, {
    agentMap,
    expandedNodeIds: new Set(["tq_1"]),
    expandedChainIds: new Set(),
  });
  assert.ok(q1DetailHtml.includes("额度阻塞（codex），预计 2026-12-24 08:00 恢复"));
  assert.equal(q1DetailHtml.includes('data-retry-task="tq_1"'), false, "额度耗尽不得显示立即重试");
  assert.ok(q1DetailHtml.includes('data-resolve-task="tq_1"'));
  assert.equal(q1DetailHtml.includes(SECRET_KEY), false, "报错证据必须脱敏");
  // Node Detail 合并为单一失败块（无重复「失败说明」+「阻塞原因」）
  const nodeDetailStart = q1DetailHtml.indexOf('data-node-detail="tq_1"');
  const nodeDetailSlice = q1DetailHtml.slice(nodeDetailStart);
  assert.equal((nodeDetailSlice.match(/class="tr-failure-box/g) || []).length, 1, "Node Detail 不得重复渲染两个失败块");

  // Depth 3 原始日志区内部只有 1 个错误块且已脱敏（顶部待处理区保留唯一操作卡）
  const q1RawHtml = renderThreadDetailView(vmQuotaExplicit, {
    rawLogMode: true,
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  const rawLogStart = q1RawHtml.indexOf("data-raw-log-view");
  assert.ok(rawLogStart > 0);
  const rawLogSlice = q1RawHtml.slice(rawLogStart);
  assert.equal((rawLogSlice.match(/class="tr-failure-box|class="tr-raw-err"/g) || []).length, 1, "Depth 3 原始日志卡片内不得重复渲染两个错误块");
  assert.equal(q1RawHtml.includes(SECRET_KEY), false);

  // 2) quota_exhausted 无 reset_at 或 estimated=true（中台内部暂缓重试）-> 绝不承诺恢复时间
  const noResetInfo = resolveTaskFailureInfo({
    state: "failed",
    failure: {
      error_class: "quota_exhausted",
      error_provider: "openai",
      reset_at: null,
      label: "额度阻塞",
      summary: "额度阻塞（openai），预计 2026-12-23 20:00 恢复",
    },
  });
  assert.equal(noResetInfo.canDirectRetry, false);
  assert.equal(noResetInfo.summary.includes("预计"), false, "无 reset_at 不得承诺恢复时间");
  assert.ok(noResetInfo.summary.includes("暂无法确认恢复时间"));

  const estimatedInfo = resolveTaskFailureInfo({
    state: "failed",
    failure: {
      error_class: "rate_limited",
      error_provider: "anthropic",
      reset_at: "2026-12-23T19:30:00.000Z",
      estimated: true,
      summary: "暂时限流（anthropic），预计 2026-12-23 19:30 恢复",
    },
  });
  assert.equal(estimatedInfo.canDirectRetry, false);
  assert.equal(estimatedInfo.reset_at, null, "estimated 内部退避不得作为服务方 reset_at");
  assert.equal(estimatedInfo.summary.includes("预计"), false, "estimated 退避时间不得写成恢复承诺");
  assert.equal(estimatedInfo.summary.includes("19:30"), false);

  // 3) auth_expired -> 红牌「需重新登录」、不渲染立即重试按钮、引导重新登录
  const vmAuth = buildThreadViewModel(
    {
      context_id: "ctx_pr6b_auth",
      title: "登录过期",
      tasks: [
        {
          id: "ta_auth",
          to_agent_id: "w-1",
          state: "failed",
          created_at: 1000,
          completed_at: 2000,
          failure: {
            error_class: "auth_expired",
            error_provider: "anthropic",
            label: "需重新登录",
            summary: "登录已过期（anthropic），请在本机重新登录或授权",
          },
        },
      ],
    },
    { agentMap }
  );
  const authHtml = renderThreadDetailView(vmAuth, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(authHtml.includes("需重新登录"));
  assert.equal(authHtml.includes('data-retry-task="ta_auth"'), false, "登录过期不得提供立即重试");
  assert.ok(authHtml.includes("直接重试无法恢复"));

  // 4) 普通 unknown/task_error 仍保留重试按钮且不误猜额度
  const vmUnknown = buildThreadViewModel(
    {
      context_id: "ctx_pr6b_unknown",
      title: "普通未知失败",
      tasks: [
        {
          id: "tu_1",
          to_agent_id: "w-1",
          state: "failed",
          created_at: 1000,
          completed_at: 2000,
          error_message: `429 quota reset at 18:00 token=${SECRET_KEY}`,
        },
      ],
    },
    { agentMap }
  );
  const unkHtml = renderThreadDetailView(vmUnknown, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(unkHtml.includes("未收到明确失败原因"));
  assert.ok(unkHtml.includes('data-retry-task="tu_1"'), "未结构化分类的普通失败仍保留重试按钮");
  assert.equal(unkHtml.includes(SECRET_KEY), false);

  // 5) workflow-actions: 禁止原始错误直出、去重 showErrorSummary=false、受限隐藏立即重试
  const wfLeakRaw = `raw boom api_key="${SECRET_KEY}"`;
  const wfStandaloneHtml = renderWorkflowActionControls({
    id: "wf_raw_1",
    playbook_name: "发布流",
    status: "paused_error",
    current_step_index: 0,
    error_message: wfLeakRaw,
    steps: [{ name: "构建" }],
    step_states: [{ index: 0, status: "paused_error" }],
  });
  assert.equal(wfStandaloneHtml.includes(SECRET_KEY), false, "workflow-actions 绝不可直出敏感原文");
  assert.equal(wfStandaloneHtml.includes("raw boom"), wfStandaloneHtml.includes("技术细节（已脱敏）"), "原始错误只允许收进脱敏折叠区");
  assert.ok(wfStandaloneHtml.includes("未收到明确失败原因"));

  const wfNoDupHtml = renderWorkflowActionControls(
    {
      id: "wf_nodup",
      status: "paused_error",
      current_step_index: 0,
      error_message: wfLeakRaw,
      steps: [{ name: "构建" }],
      step_states: [{ index: 0, status: "paused_error" }],
    },
    { showErrorSummary: false }
  );
  assert.equal(wfNoDupHtml.includes("tr-failure-box"), false, "thread-process 已有失败块时不重复渲染");

  const wfRestrictedHtml = renderWorkflowActionControls({
    id: "wf_quota_1",
    status: "paused_error",
    current_step_index: 0,
    error_message: "quota exceeded",
    steps: [{ name: "分析" }],
    step_states: [{ index: 0, status: "paused_error", task_ids: ["tw_1"] }],
    step_tasks: [
      {
        id: "tw_1",
        state: "failed",
        failure: { error_class: "quota_exhausted", error_provider: "codex", reset_at: null, label: "额度阻塞" },
      },
    ],
  });
  assert.equal(wfRestrictedHtml.includes('data-wf-retry="wf_quota_1"'), false, "受限工作流步骤不直接重试");
  assert.ok(wfRestrictedHtml.includes('data-wf-skip="wf_quota_1"'));
  assert.ok(wfRestrictedHtml.includes("暂无法确认恢复时间"));

  // thread-process 渲染 workflow_error 不重复输出第二份失败说明或原始错误
  const vmWfErr = buildThreadViewModel(
    {
      context_id: "ctx_wf_err_dedup",
      title: "流程受阻去重",
      workflow_run: {
        id: "wf_err_1",
        playbook_name: "巡检流",
        status: "paused_error",
        current_step_index: 0,
        error_message: wfLeakRaw,
        steps: [{ name: "采集" }],
        step_states: [{ index: 0, status: "paused_error", task_ids: ["tw_err"] }],
      },
      tasks: [{ id: "tw_err", run_id: "wf_err_1", to_agent_id: "w-1", state: "failed", created_at: 1000, error_message: wfLeakRaw }],
    },
    { agentMap }
  );
  const wfErrHtml = renderThreadDetailView(vmWfErr, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.equal((wfErrHtml.match(/class="tr-failure-box/g) || []).length, 1, "workflow_error 顶部卡片不得重复两个失败块");
  assert.equal(wfErrHtml.includes(SECRET_KEY), false);

  // 6) agent-card 精简布局 + provider_cooldowns（estimated 不承诺恢复时间、多渠道不标整体不可用）与 agent-drawer 脱敏
  const multiModelAgent = {
    id: "mac--t3",
    name: "T3 助手",
    role: "worker",
    kind: "device-worker",
    device_id: "mac",
    enabled: true,
    online: true,
    default_model: "codex/gpt-5",
    default_thinking: "high",
    last_seen_at: Date.now() - 1000,
    telemetry: { sample_count: 8, verified_rate: 0.9, exec_p50_ms: 3000, health_status: "healthy" },
    provider_cooldowns: [
      {
        provider: "codex",
        error_class: "quota_exhausted",
        reset_at: "2026-12-23T19:30:00.000Z",
        estimated: true,
        reason: `codex 额度冷却至 12-23 19:30 token=${SECRET_KEY}`,
      },
      {
        provider: "anthropic",
        error_class: "auth_expired",
        reset_at: null,
        reason: `anthropic expired ${SECRET_KEY}`,
      },
    ],
  };
  const cardHtml = renderAgentCard(multiModelAgent, [], {
    device: { id: "mac", name: "Mac", enabled: true, online: true, last_seen_at: Date.now() - 1000 },
  });
  assert.ok(cardHtml.includes('data-agent-cooldowns="2"'));
  assert.ok(cardHtml.includes("codex 额度冷却中"));
  assert.ok(cardHtml.includes("anthropic 登录已过期"));
  assert.equal(cardHtml.includes("19:30"), false, "卡片上 estimated 冷却不得显示为恢复时间承诺");
  assert.equal(cardHtml.includes(SECRET_KEY), false);
  assert.equal(cardHtml.includes("chip-thinking"), false, "卡片仍保持 #222 精简，不恢复技术芯片");
  assert.equal(cardHtml.includes("通过率 90%"), false);
  assert.ok(cardHtml.includes("在线") && !cardHtml.includes('disabled'), "局部渠道受限不应把多模型助手标为整体不可用");

  setState({
    selectedAgentId: multiModelAgent.id,
    state: {
      agents: [multiModelAgent],
      devices: [{ id: "mac", name: "Mac", enabled: true, online: true, last_seen_at: Date.now() - 1000 }],
      tasks: [
        {
          id: "t_hist_q",
          context_id: "ctx_h1",
          to_agent_id: multiModelAgent.id,
          title: "历史额度阻塞",
          state: "failed",
          updated_at: Date.now(),
          failure: { error_class: "quota_exhausted", error_provider: "codex", reset_at: null, label: "额度阻塞" },
        },
      ],
    },
    templates: [],
  });
  const drawerEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} };
  renderAgentDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes("data-agent-cooldown-panel"));
  assert.ok(drawerEl.innerHTML.includes("codex 额度冷却中"));
  assert.equal(drawerEl.innerHTML.includes("19:30"), false, "抽屉上 estimated 冷却不得显示为恢复时间承诺");
  assert.equal(drawerEl.innerHTML.includes(SECRET_KEY), false);
  assert.ok(drawerEl.innerHTML.includes("额度阻塞"), "抽屉最近任务应如实显示受限类别");

  // 7) 列表摘要无可靠分母时绝不伪造 DAG 步数；搜索命中同时兼容 #222 wfPending 与 #223 capacityBlocked/authBlocked
  const bareListItem = buildThreadListItem({
    context_id: "ctx_bare_wf",
    title: "无结构信息流程",
    states: { working: 1 },
    workflow: { id: "wf_bare", status: "running", current_step_index: 1, total_steps: 4, current_step_name: "并行评审" },
    agents: ["w-1"],
  });
  assert.equal(bareListItem.subtitle, "进行中 · 并行评审", "无 is_dag/steps 证据时不伪造第 2/4 步");
  assert.equal(bareListItem.subtitle.includes("2/4"), false);

  const dagExplicitItem = buildThreadListItem({
    context_id: "ctx_dag_wf",
    title: "明确 DAG 流程",
    states: { working: 1 },
    workflow: { id: "wf_dag", status: "running", is_dag: true, current_step_index: 1, total_steps: 4, current_step_name: "评审" },
    agents: ["w-1"],
  });
  assert.equal(dagExplicitItem.subtitle, "进行中 · 评审");

  const searchListHtml = renderThreadListBody({
    listModel: buildThreadListModel([], { filter: "all" }),
    searchQuery: "测试",
    searchState: {
      query: "测试",
      loading: false,
      results: [
        { context_id: "s_cap", title: "测试额度", match_in: "title", capacity_blocked_count: 1, needs_attention_fail_count: 0, pending_action_count: 0, agents: ["w-1"] },
        { context_id: "s_wf", title: "测试流程", match_in: "title", capacity_blocked_count: 1, needs_attention_fail_count: 0, pending_action_count: 0, workflow: { status: "waiting_confirm" }, agents: ["w-1"] },
        { context_id: "s_auth", title: "测试登录", match_in: "title", capacity_blocked_count: 0, auth_blocked_count: 1, needs_attention_fail_count: 1, pending_action_count: 0, agents: ["w-1"] },
      ],
    },
  });
  assert.equal((searchListHtml.match(/额度阻塞/g) || []).length, 1, "waiting_confirm 优先于额度阻塞徽章，仅纯额度阻塞显示徽章");
  assert.ok(searchListHtml.includes("需重新登录"), "搜索命中纯 auth_expired 应显示需重新登录徽章");
});

test("Issue #261 阶段 1: 任务记录阅读闭环（回声识别、notify/summary 优先级、Schema 标量保真、transfer 与三层契约）", () => {
  const agentMap = new Map([
    ["script-1", { id: "script-1", name: "打卡脚本", role: "worker", online: true }],
    ["ai-1", { id: "ai-1", name: "分析助手", role: "worker", online: true }],
    ["ai-2", { id: "ai-2", name: "核验助手", role: "worker", online: true }],
  ]);

  // 1) isReceiptJsonEcho 边界
  const sampleData = { status: "ok", count: 3, worker_key: "checkin", worker_kind: "script" };
  assert.equal(isReceiptJsonEcho('{"status":"ok","count":3}', sampleData), true, "忽略仅存在于 data 的元键");
  assert.equal(isReceiptJsonEcho('{\n  "count": 3,\n  "status": "ok"\n}', sampleData), true, "忽略键顺序与格式化空白");
  assert.equal(isReceiptJsonEcho('```json\n{"status":"ok","count":3}\n```', sampleData), false, "代码块围栏不视为裸回声");
  assert.equal(isReceiptJsonEcho('结果如下：{"status":"ok","count":3}', sampleData), false, "夹杂文章正文不视为回声");
  assert.equal(isReceiptJsonEcho('{"status":"ok","count":3}', undefined), false, "无同源 receipt.data 不视为回声");
  assert.equal(isReceiptJsonEcho('{"worker_key":"t3","actual_model":"m"}', { worker_key: "t3", actual_model: "m" }), false, "仅含元键的空壳对象不视为回声");
  assert.equal(isReceiptJsonEcho('{"status":"ok","count":3,"extra":1}', sampleData), false, "text 多出业务键不视为回声");
  assert.equal(isReceiptJsonEcho("[2,1]", [1, 2]), false, "数组顺序不同不视为回声");
  assert.equal(isReceiptJsonEcho("[ 1, 2 ]", [1, 2]), true, "同序数组允许空白差异");
  assert.equal(isReceiptJsonEcho('{"b":2, "a":1}', { a: 1, b: 2 }, { maxChars: 3 }), false, "超过 maxChars 且非精确匹配保守返回 false");
  const bigObj = { content: "x".repeat(200), flag: true };
  const bigPrettyTrunc = `${JSON.stringify(bigObj, null, 2).slice(0, 80)}\n...(内容较长已节选)`;
  assert.equal(isReceiptJsonEcho(bigPrettyTrunc, bigObj), true, "超长节选精确前缀 >=64 应识别为回声");
  assert.equal(isReceiptJsonEcho(`${JSON.stringify(bigObj).slice(0, 40)}\n...(内容较长已节选)`, bigObj), false, "前缀过短 <64 不误判");

  // 2) selectReadableSummary 边界
  assert.deepEqual(
    selectReadableSummary({ data: { notify: { urgency: "none", title: "非工作日", body: "今日无需打卡" } }, summary: '{"a":1}' }),
    { text: "非工作日\n今日无需打卡", source: "notify" },
    "urgency: none 也必须提取 notify"
  );
  assert.deepEqual(
    selectReadableSummary({ data: { notify: { title: "今日打卡", body: "今日打卡：已完成" } } }),
    { text: "今日打卡：已完成", source: "notify" },
    "body 以 title 开头时去重只返回 body"
  );
  assert.deepEqual(
    selectReadableSummary({ data: { notify: { title: "状态码", body: "状态码" } } }),
    { text: "状态码", source: "notify" },
    "body === title 时去重只返回 body"
  );
  assert.deepEqual(
    selectReadableSummary({ data: { notify: { title: 200 } } }),
    { text: "200", source: "notify" },
    "支持有限数字 title"
  );
  assert.deepEqual(selectReadableSummary({ summary: "(执行完成)" }), { text: "", source: "none" });
  assert.deepEqual(selectReadableSummary({ summary: "(执行完成，无输出文本)" }), { text: "", source: "none" });
  assert.deepEqual(
    selectReadableSummary({ summary: '{"title":"日报","detail":"' + "a".repeat(220) }, { data: { title: "日报", detail: "a".repeat(300) } }),
    { text: "", source: "none" },
    "240 字半截 JSON summary 必须过滤"
  );
  assert.deepEqual(
    selectReadableSummary({ summary: '[{"id":1,"name":"foo' }),
    { text: "", source: "none" },
    "数组对象形态截断 JSON 必须过滤"
  );
  assert.deepEqual(
    selectReadableSummary({ summary: "[已完成] 全部检查通过" }),
    { text: "[已完成] 全部检查通过", source: "summary" },
    "绝不误伤 [已完成] 中文文本"
  );
  assert.deepEqual(
    selectReadableSummary({ summary: "[报告链接](https://example.com/r)" }),
    { text: "[报告链接](https://example.com/r)", source: "summary" },
    "绝不误伤 Markdown 链接文本"
  );

  // 3) JSON 模式 Script Worker + notify（urgency: none）-> Depth 1 仅人话无 JSON；Depth 2 不重复正文且 .tr-detail-subfolds 有折叠「原始数据」
  const scriptNotifyData = {
    worker_key: "checkin",
    worker_kind: "script",
    is_workday: false,
    notify: { urgency: "none", title: "非工作日", body: "今天休息，跳过打卡检查。" },
  };
  const scriptNotifyTask = {
    id: "t_script_notify",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: {
      text: JSON.stringify(scriptNotifyData, null, 2),
      summary: JSON.stringify(scriptNotifyData).slice(0, 120),
      data: scriptNotifyData,
    },
  };
  const vmScriptNotify = buildThreadViewModel(
    { context_id: "ctx_sn", title: "打卡检查", tasks: [scriptNotifyTask] },
    { agentMap }
  );
  const snNode = vmScriptNotify.processModel.chains[0].stages[0].workerNodes[0];
  assert.equal(snNode.isReceiptJsonEcho, true);
  assert.equal(snNode.receiptBodySource, "notify");
  assert.equal(snNode.shortResult, "非工作日");
  assert.equal(vmScriptNotify.topPresented.structuredTaskIds.has(scriptNotifyTask.id), false, "Depth 1 未渲染返回数据 block 时不得登记");
  const snHtml = renderThreadDetailView(vmScriptNotify, {
    agentMap,
    expandedNodeIds: new Set([scriptNotifyTask.id]),
    expandedChainIds: new Set(),
  });
  const snDepth1 = snHtml.slice(snHtml.indexOf("data-result-section"), snHtml.indexOf("data-process-section"));
  assert.ok(snDepth1.includes("非工作日") && snDepth1.includes("今天休息，跳过打卡检查。"));
  assert.ok(!snDepth1.includes("is_workday") && !snDepth1.includes("tr-structured"), "Depth 1 不应渲染 JSON 数据块");
  const snDepth2 = snHtml.slice(snHtml.indexOf(`data-node-detail="${scriptNotifyTask.id}"`));
  const snDepth2Body = snDepth2.slice(0, snDepth2.indexOf("tr-detail-subfolds"));
  assert.ok(!snDepth2Body.includes("今天休息，跳过打卡检查。"), "Depth 2 正文区不应重复展示已在顶部展示的人话正文");
  const snSubfolds = snDepth2.slice(snDepth2.indexOf("tr-detail-subfolds"));
  assert.ok(snSubfolds.includes('<details class="tr-subfold tr-structured-fold"') && !snSubfolds.includes(" open>"));
  assert.ok(snSubfolds.includes("原始数据") && snSubfolds.includes("is_workday") && !snSubfolds.includes("worker_kind"));

  // 4) JSON 模式 Script Worker + summary（无 notify）-> Depth 1 展示人话
  const scriptSumTask = {
    id: "t_script_sum",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: {
      text: JSON.stringify({ ok: true, checked: 5 }),
      summary: "已核验 5 个接口，全部正常。",
      data: { ok: true, checked: 5, worker_kind: "script" },
    },
  };
  const vmScriptSum = buildThreadViewModel({ context_id: "ctx_ss", title: "接口巡检", tasks: [scriptSumTask] }, { agentMap });
  assert.equal(vmScriptSum.resultSection.fullText, "已核验 5 个接口，全部正常。");
  assert.equal(vmScriptSum.topPresented.structuredTaskIds.has(scriptSumTask.id), false);

  // 5) 纯 JSON Script Worker（无 notify，240 字半截 JSON summary）-> Depth 1 正文为空，仅展示 1 份展开的「返回数据」，Depth 2 不重复
  const pureJsonData = { rows: Array.from({ length: 10 }, (_, i) => ({ id: i, desc: `item-${i}-detail-value` })) };
  const pureJsonTask = {
    id: "t_pure_json",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: {
      text: JSON.stringify(pureJsonData, null, 2),
      summary: JSON.stringify(pureJsonData).slice(0, 240),
      data: pureJsonData,
    },
  };
  const vmPureJson = buildThreadViewModel({ context_id: "ctx_pj", title: "纯数据脚本", tasks: [pureJsonTask] }, { agentMap });
  assert.equal(vmPureJson.resultSection.fullText, "");
  assert.equal(vmPureJson.topPresented.structuredTaskIds.has(pureJsonTask.id), true);
  assert.equal(vmPureJson.processModel.chains[0].stages[0].workerNodes[0].shortResult, "已返回数据（无正文）");
  const pjHtml = renderThreadDetailView(vmPureJson, {
    agentMap,
    expandedNodeIds: new Set([pureJsonTask.id]),
    expandedChainIds: new Set(),
  });
  assert.equal((pjHtml.match(/class="tr-structured-box"/g) || []).length, 1, "仅 Depth 1 展示唯一 1 份返回数据");
  assert.ok(pjHtml.includes("返回数据") && !pjHtml.includes("未附带正文，已返回交付附件或返回数据"));
  assert.ok(!pjHtml.includes("未附带正文，已返回交付附件。"));

  // 6) 普通 AI 故意回复 JSON 示例（无同源 receipt.data）不被误吞
  const aiJsonReply = '{"example": true, "message": "这是给你的配置样例"}';
  const aiJsonTask = {
    id: "t_ai_json",
    to_agent_id: "ai-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: { text: aiJsonReply },
  };
  const vmAiJson = buildThreadViewModel({ context_id: "ctx_aj", title: "配置样例", tasks: [aiJsonTask] }, { agentMap });
  assert.equal(vmAiJson.resultSection.fullText, aiJsonReply);

  // 7) 普通 AI 正文 + receipt.data -> Depth 1 无数据块，Depth 2 折叠「原始数据」，Depth 3 超过 4000 字不截断
  const longValue = "Z".repeat(4500);
  const aiWithDataTask = {
    id: "t_ai_data",
    to_agent_id: "ai-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: {
      text: "已完成深入分析，请参考摘要结论。",
      data: { metric: 99, blob: longValue },
      transfer: { decisions: ["采用 WAL"], files: ["src/web/thread-view-model.js"], commands: ["node --test"], conclusions: ["闭环通过"] },
    },
  };
  const vmAiData = buildThreadViewModel({ context_id: "ctx_ad", title: "分析带数据", tasks: [aiWithDataTask] }, { agentMap });
  const adHtml = renderThreadDetailView(vmAiData, { agentMap, expandedNodeIds: new Set([aiWithDataTask.id]), expandedChainIds: new Set() });
  const adDepth1 = adHtml.slice(adHtml.indexOf("data-result-section"), adHtml.indexOf("data-process-section"));
  assert.ok(adDepth1.includes("已完成深入分析") && !adDepth1.includes("tr-structured") && !adDepth1.includes("metric"));
  const adDepth2 = adHtml.slice(adHtml.indexOf(`data-node-detail="${aiWithDataTask.id}"`));
  assert.ok(adDepth2.slice(adDepth2.indexOf("tr-detail-subfolds")).includes("原始数据"));
  const adRaw = renderThreadDetailView(vmAiData, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(adRaw.includes("原始返回数据（已脱敏）") && adRaw.includes(longValue), "Depth 3 超过 4000 字 JSON 不得截断");
  assert.ok(!adRaw.includes("完整内容请查看原始执行日志"), "Depth 3 不得出现套娃截断提示");
  assert.ok(adRaw.includes("交接摘要数据（已脱敏）") && adRaw.includes("采用 WAL"));

  // 8) text 模式 Script Worker（仅 worker_key + worker_kind: "script"）-> 判空且不泄漏 worker_kind；notify/flow_action 不被拉黑
  const textModeMetaOnly = {
    id: "t_script_meta",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: { data: { worker_key: "foo", worker_kind: "script", workspace: "/tmp" } },
  };
  assert.equal(extractStructuredReceiptVM(textModeMetaOnly), null);
  assert.equal(evaluateReceiptQualityVM(textModeMetaOnly), "empty");
  const keepNotifyFlow = extractStructuredReceiptVM({
    id: "t_keep",
    state: "completed",
    receipt: { data: { worker_kind: "script", notify: { title: "hi" }, flow_action: "stop" } },
  });
  assert.deepEqual(keepNotifyFlow?.data, { notify: { title: "hi" }, flow_action: "stop" }, "禁止把 notify / flow_action 加入黑名单");

  // 9) receipt_schema 标量根（null / "" / 0 / false / "null"）与同名业务键（{ worker_key: "biz" }）完整保真；{} / [] 保持空
  const schemaDef = { type: ["object", "array", "string", "number", "boolean", "null"] };
  for (const [val, expectedRendered] of [
    [null, "null"],
    ["", "&quot;&quot;"],
    [0, "0"],
    [false, "false"],
    ["null", "&quot;null&quot;"],
  ]) {
    const t = {
      id: `t_sc_${String(val)}`,
      to_agent_id: "ai-1",
      state: "completed",
      params: { receipt_schema: schemaDef },
      receipt: { data: val },
    };
    const ext = extractStructuredReceiptVM(t);
    assert.equal(ext?.hasData, true, `Schema 标量根 ${JSON.stringify(val)} 不得判空`);
    assert.equal(ext?.data, val);
    assert.equal(evaluateReceiptQualityVM(t), "verified");
    const vm = buildThreadViewModel({ context_id: `ctx_${t.id}`, title: "标量根", tasks: [t] }, { agentMap });
    const html = renderThreadDetailView(vm, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
    assert.ok(html.includes(`<pre class="code-box tr-structured-pre">${expectedRendered}</pre>`), `Schema 根 ${JSON.stringify(val)} 渲染异常`);
    const rawHtml = renderThreadDetailView(vm, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
    assert.ok(rawHtml.includes("原始返回数据（已脱敏）") && rawHtml.includes(`<pre class="code-box tr-raw-pre">${expectedRendered}</pre>`));
  }
  const sameNameKeyTask = {
    id: "t_sc_same_key",
    to_agent_id: "ai-1",
    state: "completed",
    params: { receipt_schema: { type: "object", properties: { worker_key: { type: "string" } } } },
    receipt: { data: { worker_key: "biz" } },
  };
  assert.deepEqual(extractStructuredReceiptVM(sameNameKeyTask), { hasData: true, data: { worker_key: "biz" } });
  assert.equal(extractStructuredReceiptVM({ id: "t_sc_eobj", state: "completed", params: { receipt_schema: schemaDef }, receipt: { data: {} } }), null);
  assert.equal(extractStructuredReceiptVM({ id: "t_sc_earr", state: "completed", params: { receipt_schema: schemaDef }, receipt: { data: [] } }), null);

  // 10) 仅合法 transfer（decisions/files/commands/conclusions）-> 不误判空回执，Depth 1 直出「返回数据」，Depth 3 完整展示
  for (const field of ["decisions", "files", "commands", "conclusions"]) {
    assert.equal(hasMeaningfulTransfer({ [field]: ["entry"] }), true);
    assert.equal(hasMeaningfulTransfer({ [field]: ["   "] }), false);
  }
  const transferOnlyTask = {
    id: "t_transfer_only",
    to_agent_id: "ai-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: { transfer: { decisions: ["保留零依赖架构"], files: ["src/web/thread-view-model.js"] } },
  };
  assert.equal(evaluateReceiptQualityVM(transferOnlyTask), "verified");
  const vmTr = buildThreadViewModel({ context_id: "ctx_tr", title: "仅交接摘要", tasks: [transferOnlyTask] }, { agentMap });
  assert.equal(vmTr.resultSection.mode, "direct_reply");
  const trHtml = renderThreadDetailView(vmTr, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(trHtml.includes("返回数据") && trHtml.includes("保留零依赖架构"));
  const trRawHtml = renderThreadDetailView(vmTr, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(trRawHtml.includes("交接摘要数据（已脱敏）") && trRawHtml.includes("保留零依赖架构"));

  // 11) fanout_opinions 失败成员不渲染 structuredResult，纯数据成员独立直出「返回数据」
  const fanoutFail = {
    id: "t_fo_fail",
    to_agent_id: "ai-1",
    state: "failed",
    created_at: 1000,
    completed_at: 2000,
    error_message: "boom",
    receipt: { data: { leak_should_hide: "SECRET_FAILED_VAL" } },
  };
  const fanoutData = {
    id: "t_fo_data",
    to_agent_id: "ai-2",
    state: "completed",
    created_at: 1000,
    completed_at: 2100,
    receipt: { data: { score: 88, ok: true } },
  };
  assert.equal(projectReceiptReading(fanoutFail).structuredResult, null, "失败态阅读投影必须置空 structuredResult");
  const vmFan = buildThreadViewModel({ context_id: "ctx_fo", title: "并行对照", tasks: [fanoutFail, fanoutData] }, { agentMap });
  assert.equal(vmFan.resultSection.mode, "fanout_opinions");
  const foHtml = renderThreadDetailView(vmFan, { agentMap, expandedNodeIds: new Set(["t_fo_fail", "t_fo_data"]), expandedChainIds: new Set() });
  assert.ok(!foHtml.includes("SECRET_FAILED_VAL"), "失败成员严禁在正面视图渲染 structuredResult");
  assert.ok(foHtml.includes("返回数据") && foHtml.includes("88"));

  // 12) 历史简单 JSON workflowRun.final_summary 兼容
  const wfEchoData = { result: "done", notify: { title: "周报完成", body: "已生成本周摘要" } };
  const wfEchoTask = {
    id: "t_wf_echo",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 2000,
    receipt: { text: JSON.stringify(wfEchoData, null, 2), data: wfEchoData },
  };
  const vmWfEcho = buildThreadViewModel({
    context_id: "ctx_wf_echo",
    title: "历史流程回声",
    workflow_run: {
      id: "wf_echo_1",
      playbook_name: "周报",
      status: "completed",
      final_summary: JSON.stringify(wfEchoData, null, 2),
      steps: [{ name: "生成" }],
      step_states: [{ status: "completed", task_ids: ["t_wf_echo"] }],
    },
    tasks: [wfEchoTask],
  }, { agentMap });
  assert.equal(vmWfEcho.resultSection.fullText, "周报完成\n已生成本周摘要");
  assert.equal(vmWfEcho.resultSection.fullTextSourceTaskId, "t_wf_echo");

  // 13) 非末步纯数据节点 -> Depth 2 正文区直接展开「返回数据」
  const vmMidPure = buildThreadViewModel({
    context_id: "ctx_mid_pure",
    title: "多步中间纯数据",
    workflow_run: {
      id: "wf_mid_1",
      playbook_name: "多步流",
      status: "completed",
      steps: [{ name: "拉数" }, { name: "总结" }],
      step_states: [
        { status: "completed", task_ids: ["tm_1"] },
        { status: "completed", task_ids: ["tm_2"] },
      ],
    },
    tasks: [
      { id: "tm_1", to_agent_id: "script-1", state: "completed", created_at: 1000, completed_at: 1500, receipt: { data: { fetched: 123 } } },
      { id: "tm_2", to_agent_id: "ai-1", state: "completed", created_at: 1600, completed_at: 2000, receipt: { text: "总结完成。" } },
    ],
  }, { agentMap });
  const midHtml = renderThreadDetailView(vmMidPure, { agentMap, expandedNodeIds: new Set(["tm_1"]), expandedChainIds: new Set() });
  const midDetail = midHtml.slice(midHtml.indexOf('data-node-detail="tm_1"'));
  assert.ok(midDetail.includes('class="tr-structured-box"') && midDetail.includes("返回数据") && midDetail.includes("123"));

  // 14) 英文模式（en）零中文泄漏
  setLocale("en");
  try {
    const hanRe = /[\u3400-\u9fff]/;
    const enAgentMap = new Map([["s1", { id: "s1", name: "Script", role: "worker", online: true }]]);
    const enVmPure = buildThreadViewModel({
      context_id: "ctx_en_p1",
      title: "Pure JSON Run",
      tasks: [{
        id: "ten_1",
        to_agent_id: "s1",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        receipt: { data: { ok: true, count: 4 }, transfer: { decisions: ["keep zero deps"] } },
      }],
    }, { agentMap: enAgentMap });
    const enHtml = renderThreadDetailView(enVmPure, { agentMap: enAgentMap, expandedNodeIds: new Set(["ten_1"]), expandedChainIds: new Set() });
    const enRaw = renderThreadDetailView(enVmPure, { rawLogMode: true, agentMap: enAgentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
    const enVmMixed = buildThreadViewModel({
      context_id: "ctx_en_p2",
      title: "Mixed Run",
      tasks: [{
        id: "ten_2",
        to_agent_id: "s1",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        receipt: { text: "All checks passed.", data: { ok: true } },
      }],
    }, { agentMap: enAgentMap });
    const enMixedHtml = renderThreadDetailView(enVmMixed, { agentMap: enAgentMap, expandedNodeIds: new Set(["ten_2"]), expandedChainIds: new Set() });
    for (const [label, html] of [["enPure", enHtml], ["enRaw", enRaw], ["enMixed", enMixedHtml]]) {
      assert.equal(hanRe.test(html), false, `${label} must not leak Chinese: ${JSON.stringify(html.match(/[\u3400-\u9fff]+/g))}`);
    }
    assert.ok(enHtml.includes("Returned Data"));
    assert.ok(enMixedHtml.includes("Raw Data"));
    assert.ok(enRaw.includes("Raw receipt data (redacted)") && enRaw.includes("Transfer data (redacted)"));
  } finally {
    setLocale("zh-CN");
  }
});

test("Issue #261 阶段 2: 前后端防漂移对照、Schema 同名键、权威末端、历史复合 final_summary 同源重构与多成员纯数据兜底", () => {
  const agentMap = new Map([
    ["script-1", { id: "script-1", name: "打卡脚本", role: "worker", online: true }],
    ["script-2", { id: "script-2", name: "告警脚本", role: "worker", online: true }],
    ["ai-1", { id: "ai-1", name: "分析助手", role: "worker", online: true }],
    ["ai-2", { id: "ai-2", name: "汇总助手", role: "worker", online: true }],
  ]);

  // 1) 前后端防漂移对照矩阵：projectTaskReadableText vs projectReceiptReading 完全一致
  const bigObj = { content: "x".repeat(650), flag: true };
  const bigTrunc240 = JSON.stringify(bigObj).slice(0, 240);
  const bigTrunc600 = JSON.stringify(bigObj).slice(0, 600);
  const matrix = [
    {
      name: "紧凑 JSON + urgency:none notify",
      task: {
        id: "m1", state: "completed",
        receipt: {
          text: '{"status":"ok","count":2}',
          summary: '{"status":"ok"}',
          data: { status: "ok", count: 2, worker_key: "checkin", worker_kind: "script", notify: { urgency: "none", title: "非工作日", body: "今日无需打卡" } },
        },
      },
    },
    {
      name: "pretty JSON + 键序不同 + 可读 summary",
      task: {
        id: "m2", state: "completed",
        receipt: {
          text: '{\n  "b": 2,\n  "a": 1\n}',
          summary: "[已完成] 巡检无异常",
          data: { a: 1, b: 2 },
        },
      },
    },
    {
      name: "240 字截断 JSON summary",
      task: {
        id: "m3", state: "completed",
        receipt: {
          text: JSON.stringify(bigObj),
          summary: bigTrunc240,
          data: bigObj,
        },
      },
    },
    {
      name: "600 字截断 JSON summary",
      task: {
        id: "m4", state: "completed",
        receipt: {
          text: JSON.stringify(bigObj),
          summary: bigTrunc600,
          data: bigObj,
        },
      },
    },
    {
      name: "notify 仅 title",
      task: {
        id: "m5", state: "completed",
        receipt: {
          text: '{"ok":true}',
          data: { ok: true, notify: { title: "仅标题" } },
        },
      },
    },
    {
      name: "notify 仅 body",
      task: {
        id: "m6", state: "completed",
        receipt: {
          text: '{"ok":true}',
          data: { ok: true, notify: { body: "仅正文" } },
        },
      },
    },
    {
      name: "notify 重复 title/body",
      task: {
        id: "m7", state: "completed",
        receipt: {
          text: '{"ok":true}',
          data: { ok: true, notify: { title: "日报", body: "日报：今日完成" } },
        },
      },
    },
    {
      name: "普通 markdown 链接 summary 不误判为 JSON",
      task: {
        id: "m8", state: "completed",
        receipt: {
          text: '{"ok":true}',
          summary: "[查看报告](https://example.com/report)",
          data: { ok: true },
        },
      },
    },
    {
      name: "占位符 summary 过滤",
      task: {
        id: "m9", state: "completed",
        receipt: {
          text: '{"ok":true}',
          summary: "(执行完成，无输出文本)",
          data: { ok: true },
        },
      },
    },
    {
      name: "普通 AI 回复含 JSON 代码块不是回声",
      task: {
        id: "m10", state: "completed",
        receipt: {
          text: '```json\n{"ok":true}\n```',
          data: { ok: true },
        },
      },
    },
    {
      name: "Schema 标量根",
      task: {
        id: "m11", state: "completed",
        params: { receipt_schema: { type: "number" } },
        receipt: { text: "42", data: 42 },
      },
    },
    {
      name: "Schema 同名键 worker_key（正方向：精确回声）",
      task: {
        id: "m12", state: "completed",
        params: { receipt_schema: { type: "object", properties: { worker_key: { type: "string" } } } },
        receipt: { text: '{"worker_key":"biz"}', data: { worker_key: "biz" } },
      },
    },
    {
      name: "Schema 同名键 worker_key（反方向：text 缺同名业务键不得误判回声）",
      task: {
        id: "m12b", state: "completed",
        params: { receipt_schema: { type: "object", properties: { worker_key: { type: "string" }, notify: { type: "object" } } } },
        receipt: { text: '{"notify":{"title":"OK"}}', data: { worker_key: "biz", notify: { title: "OK" } } },
      },
    },
    {
      name: "仅有 data.notify 且无 receipt.text",
      task: {
        id: "m14", state: "completed",
        receipt: { text: "", data: { notify: { title: "完成", body: "无 text 也有正文" } } },
      },
    },
    {
      name: "__proto__ 自有业务键保真与回声判定",
      task: {
        id: "m15", state: "completed",
        receipt: { text: '{"__proto__":42}', data: JSON.parse('{"__proto__":42}') },
      },
    },
    {
      name: "失败任务统一空投影",
      task: {
        id: "m13", state: "failed",
        receipt: { text: "忽略", data: { a: 1 } },
      },
    },
  ];
  for (const item of matrix) {
    const be = projectTaskReadableText(item.task);
    const fe = projectReceiptReading(item.task);
    assert.equal(be.text, fe.body, `drift text on [${item.name}]`);
    assert.equal(be.source, fe.bodySource, `drift source on [${item.name}]`);
    assert.equal(be.isJsonEcho, fe.isJsonEcho, `drift isJsonEcho on [${item.name}]`);
  }
  assert.equal(isReceiptJsonEchoBackend('{"ok":true}', { ok: true }), isReceiptJsonEcho('{"ok":true}', { ok: true }));
  assert.deepEqual(
    selectReadableReceiptSummary({ data: { notify: { urgency: "none", title: "T", body: "B" } } }),
    selectReadableSummary({ data: { notify: { urgency: "none", title: "T", body: "B" } } })
  );

  // 2) Schema 同名键 { worker_key: "biz" } 在后端 evaluateReceiptQuality 不被误判 empty
  assert.equal(
    evaluateReceiptQuality({
      state: "completed",
      params: { receipt_schema: { type: "object", properties: { worker_key: { type: "string" } } } },
      receipt: { data: { worker_key: "biz" } },
    }),
    "verified"
  );
  // 无 Schema 时仍视作纯运行元键 -> empty（保证原有质检口径稳定）
  assert.equal(
    evaluateReceiptQuality({
      state: "completed",
      receipt: { data: { worker_key: "t3", actual_model: "m" } },
    }),
    "empty"
  );

  // 3) 权威末端步骤与 task_ids（早退跳过 / 多末端 DAG / 缺 key 线性）
  const earlyStopRun = {
    steps: [{ key: "s1", name: "检查" }, { key: "s2", name: "续签" }],
    step_states: [
      { status: "completed", task_ids: ["t_s1"] },
      { status: "skipped", task_ids: [] },
    ],
  };
  assert.deepEqual(resolveWorkflowFinalStepIndices(earlyStopRun), [0]);
  assert.deepEqual(resolveWorkflowFinalTaskIds(earlyStopRun), ["t_s1"]);

  const multiSinkDag = {
    steps: [
      { key: "root", name: "拉数", depends_on: [] },
      { key: "b1", name: "分支A", depends_on: ["root"] },
      { key: "b2", name: "分支B", depends_on: ["root"] },
    ],
    step_states: [
      { status: "completed", task_ids: ["t_root"] },
      { status: "completed", task_ids: ["t_b1", "t_b1"] },
      { status: "completed", task_ids: ["t_b2"] },
    ],
  };
  assert.deepEqual(resolveWorkflowFinalStepIndices(multiSinkDag), [1, 2]);
  assert.deepEqual(resolveWorkflowFinalTaskIds(multiSinkDag), ["t_b1", "t_b2"]);

  // 4) 历史复合 final_summary 同源重构 + 跳过注记保留 + 多末端 DAG + 独立 final_summary 不吞末步
  const echoDataA = { ok: true, msg: "done", notify: { urgency: "none", title: "打卡", body: "今日已打卡" } };
  const echoTextA = JSON.stringify(echoDataA, null, 2);
  const echoTaskA = {
    id: "ta_echo",
    run_id: "wf_hist",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 1500,
    receipt: {
      text: echoTextA,
      data: echoDataA,
    },
  };
  const proseTaskB = {
    id: "tb_prose",
    run_id: "wf_hist",
    to_agent_id: "ai-1",
    state: "completed",
    created_at: 1100,
    completed_at: 1600,
    receipt: { text: "风险评估：一切正常。" },
  };
  const histCompositeSummary =
    `### 来自「旧名脚本」(script-1) 的结果\n${echoTextA}\n\n` +
    '### 来自「分析助手」(ai-1) 的结果\n风险评估：一切正常。\n\n' +
    "> 注：本步存在跳过未完成的节点（告警脚本 (script-2)）。";
  const vmHist = buildThreadViewModel({
    context_id: "ctx_hist_comp",
    title: "历史复合",
    workflow_run: {
      id: "wf_hist",
      playbook_name: "早间巡检",
      status: "completed",
      final_summary: histCompositeSummary,
      steps: [{ key: "s1", name: "并行检查" }],
      step_states: [
        {
          status: "completed",
          task_ids: ["ta_echo", "tb_prose"],
          skipped_failed: [{ agent_id: "script-2", name: "告警脚本" }],
        },
      ],
    },
    tasks: [echoTaskA, proseTaskB],
  }, { agentMap });
  assert.ok(vmHist.resultSection.fullText.includes("打卡\n今日已打卡"), "应将同源 JSON 回声重构为 notify 人话");
  assert.ok(vmHist.resultSection.fullText.includes("风险评估：一切正常。"), "应保留同伴正常正文");
  assert.ok(vmHist.resultSection.fullText.includes("告警脚本 (script-2)"), "应原样保留跳过节点注记");
  assert.ok(!vmHist.resultSection.fullText.includes('"msg": "done"'), "不得继续泄露裸 JSON 回声");
  assert.equal(vmHist.resultSection.fullTextSourceTaskId, "");

  // 4B) 多末端 DAG 历史复合 final_summary（### 步骤名）同源重构
  const multiSinkHistSummary = `### 分支A\n${echoTextA}\n\n### 分支B\n风险评估：一切正常。`;
  const vmMultiSinkHist = buildThreadViewModel({
    context_id: "ctx_hist_dag",
    title: "多末端历史复合",
    workflow_run: {
      id: "wf_hist_dag",
      playbook_name: "DAG 巡检",
      status: "completed",
      final_summary: multiSinkHistSummary,
      steps: [
        { key: "root", name: "拉数", depends_on: [] },
        { key: "b1", name: "分支A", depends_on: ["root"] },
        { key: "b2", name: "分支B", depends_on: ["root"] },
      ],
      step_states: [
        { status: "completed", task_ids: ["t_root"] },
        { status: "completed", task_ids: ["ta_echo"] },
        { status: "completed", task_ids: ["tb_prose"] },
      ],
    },
    tasks: [
      { id: "t_root", run_id: "wf_hist_dag", to_agent_id: "ai-2", state: "completed", created_at: 900, completed_at: 950, receipt: { text: "根完成" } },
      echoTaskA,
      proseTaskB,
    ],
  }, { agentMap });
  assert.equal(vmMultiSinkHist.resultSection.fullText, "### 分支A\n打卡\n今日已打卡\n\n### 分支B\n风险评估：一切正常。");
  assert.equal(vmMultiSinkHist.resultSection.fullTextSourceTaskId, "");

  // 独立 final_summary 即使末步是 JSON 回声也绝不可被改写或吞掉末步
  const vmIndep = buildThreadViewModel({
    context_id: "ctx_indep_echo",
    title: "独立汇总",
    workflow_run: {
      id: "wf_indep",
      playbook_name: "报告流",
      status: "completed",
      final_summary: "INDEPENDENT_HANDWRITTEN_SUMMARY",
      steps: [{ key: "s1", name: "检查" }],
      step_states: [{ status: "completed", task_ids: ["ta_echo"] }],
    },
    tasks: [echoTaskA],
  }, { agentMap });
  assert.equal(vmIndep.resultSection.fullText, "INDEPENDENT_HANDWRITTEN_SUMMARY");
  assert.equal(vmIndep.resultSection.fullTextSourceTaskId, "");

  // 5) 多末端 / 末步多成员纯数据兜底 + topPresented.structuredTaskIds 精确按 taskId 对应
  const pureA = {
    id: "tp_a",
    run_id: "wf_pure",
    to_agent_id: "script-1",
    state: "completed",
    created_at: 1000,
    completed_at: 1500,
    receipt: { data: { metricA: 101 } },
  };
  const pureB = {
    id: "tp_b",
    run_id: "wf_pure",
    to_agent_id: "script-2",
    state: "completed",
    created_at: 1100,
    completed_at: 1600,
    receipt: { data: { metricB: 202 } },
  };
  const vmAllPure = buildThreadViewModel({
    context_id: "ctx_all_pure",
    title: "全部纯数据",
    workflow_run: {
      id: "wf_pure",
      playbook_name: "采集流",
      status: "completed",
      final_task_ids: ["tp_a", "tp_b"],
      steps: [{ key: "s1", name: "采集" }],
      step_states: [{ status: "completed", task_ids: ["tp_a", "tp_b"] }],
    },
    tasks: [pureA, pureB],
  }, { agentMap });
  assert.equal(vmAllPure.resultSection.mode, "orchestrated_final");
  assert.ok(vmAllPure.topPresented.structuredTaskIds.has("tp_a"));
  assert.ok(vmAllPure.topPresented.structuredTaskIds.has("tp_b"));
  const allPureHtml = renderThreadDetailView(vmAllPure, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(allPureHtml.includes("101") && allPureHtml.includes("202"), "顶部结果区必须同时展示两个末端纯数据回执");

  const vmMixedSink = buildThreadViewModel({
    context_id: "ctx_mixed_sink",
    title: "混杂纯数据与正文",
    workflow_run: {
      id: "wf_mix",
      playbook_name: "混合流",
      status: "completed",
      final_task_ids: ["tp_a", "tb_prose"],
      steps: [{ key: "s1", name: "执行" }],
      step_states: [{ status: "completed", task_ids: ["tp_a", "tb_prose"] }],
    },
    tasks: [pureA, proseTaskB],
  }, { agentMap });
  assert.equal(vmMixedSink.topPresented.structuredTaskIds.has("tp_a"), true);
  assert.equal(vmMixedSink.topPresented.structuredTaskIds.has("tb_prose"), false);
  const mixedSinkHtml = renderThreadDetailView(vmMixedSink, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(mixedSinkHtml.includes("风险评估：一切正常。") && mixedSinkHtml.includes("101"));

  // 6) 分页切片尚未加载末端任务时保守保留 final_summary，且不误报空回执，不跨 workflow 错选
  const vmUnloaded = buildThreadViewModel({
    context_id: "ctx_unloaded",
    title: "分页未加载",
    workflow_run: {
      id: "wf_unloaded",
      playbook_name: "长流",
      status: "completed",
      final_task_ids: ["missing_final"],
      final_summary: "已加载摘要保留",
      steps: [{ key: "s1", name: "第1步" }, { key: "s2", name: "第2步" }],
      step_states: [
        { status: "completed", task_ids: ["other_wf_task"] },
        { status: "completed", task_ids: ["missing_final"] },
      ],
    },
    tasks: [
      { id: "other_wf_task", run_id: "wf_other", to_agent_id: "ai-1", state: "completed", created_at: 1000, completed_at: 2000, receipt: { text: "不应错选的任务" } },
    ],
  }, { agentMap });
  assert.equal(vmUnloaded.resultSection.mode, "orchestrated_final");
  assert.equal(vmUnloaded.resultSection.fullText, "已加载摘要保留");
  assert.ok(!vmUnloaded.resultSection.fullText.includes("不应错选的任务"));

  const vmUnloadedNoSum = buildThreadViewModel({
    context_id: "ctx_unloaded_empty",
    title: "分页未加载无摘要",
    workflow_run: {
      id: "wf_unloaded_2",
      playbook_name: "长流",
      status: "completed",
      final_task_ids: ["missing_final_2"],
      final_summary: "",
      steps: [{ key: "s1", name: "第1步" }],
      step_states: [{ status: "completed", task_ids: ["missing_final_2"] }],
    },
    tasks: [],
  }, { agentMap });
  assert.notEqual(vmUnloadedNoSum.resultSection.mode, "empty_receipt", "未加载末端任务不得误报空回执");
});

test("Issue #261 红队对抗回归：混合末端去重、三方 SQL 一致性、Schema 同名键、__proto__ 与长 4 空格 JSON/含」成员名", () => {
  // === P1-3：Schema 同名业务字段正反方向 ===
  const schemaWithMeta = { type: "object", properties: { worker_key: { type: "string" }, notify: { type: "object" } } };
  assert.equal(
    isReceiptJsonEchoBackend('{"notify":{"title":"OK"}}', { worker_key: "biz", notify: { title: "OK" } }, { hasDeclaredSchema: true }),
    false,
    "声明 Schema 时不得剥离 worker_key 后误判回声"
  );
  assert.equal(
    isReceiptJsonEcho('{"notify":{"title":"OK"}}', { worker_key: "biz", notify: { title: "OK" } }, { hasDeclaredSchema: true }),
    false
  );
  assert.equal(
    isReceiptJsonEchoBackend('{"worker_key":"biz"}', { worker_key: "biz" }, { hasDeclaredSchema: true }),
    true,
    "声明 Schema 时仅含 worker_key 的同源 JSON 应判为回声"
  );
  assert.equal(
    isReceiptJsonEcho('{"worker_key":"biz"}', { worker_key: "biz" }, { hasDeclaredSchema: true }),
    true
  );
  const reverseTask = {
    id: "t_rev_schema",
    state: "completed",
    params: { receipt_schema: schemaWithMeta },
    receipt: { text: '{"notify":{"title":"OK"}}', data: { worker_key: "biz", notify: { title: "OK" } } },
  };
  assert.equal(projectTaskReadableText(reverseTask).isJsonEcho, false);
  assert.equal(projectReceiptReading(reverseTask).isJsonEcho, false);

  // === P2-5：__proto__ 自有业务键保真 ===
  const protoData = JSON.parse('{"__proto__":42}');
  const protoTask = {
    id: "t_proto",
    state: "completed",
    receipt: { text: '{"__proto__":42}', data: protoData },
  };
  const extractedProto = extractStructuredReceiptVM(protoTask);
  assert.equal(JSON.stringify(extractedProto), '{"hasData":true,"data":{"__proto__":42}}');
  assert.equal(projectTaskReadableText(protoTask).isJsonEcho, true);
  assert.equal(projectReceiptReading(protoTask).isJsonEcho, true);

  // === P1-1 & P2-6 & P2-7：真实 WorkflowService._formatFinalTasksOutput -> buildThreadViewModel -> renderThreadDetailView ===
  const agentMap = new Map([
    ["ag_notify", { id: "ag_notify", name: "名字」尾巴", kind: "agent" }],
    ["ag_json", { id: "ag_json", name: "纯数据脚本", kind: "agent" }],
    ["ag_only_notify", { id: "ag_only_notify", name: "无正文通知", kind: "agent" }],
  ]);
  const wfSvc = new WorkflowService({ getAgent: (id) => agentMap.get(id) || null }, null);

  const notifyData = { notify: { title: "通知已完成", body: "检查全部通过" }, count: 3 };
  const taskA = {
    id: "t_mix_a",
    run_id: "wf_mix_ab",
    to_agent_id: "ag_notify",
    state: "completed",
    created_at: 1000,
    completed_at: 1200,
    receipt: { text: JSON.stringify(notifyData), data: notifyData },
  };
  const taskB = {
    id: "t_mix_b",
    run_id: "wf_mix_ab",
    to_agent_id: "ag_json",
    state: "completed",
    created_at: 1100,
    completed_at: 1300,
    receipt: { text: JSON.stringify({ marker: "ONLY_42" }), data: { marker: "ONLY_42" } },
  };

  // A+B 顺序（含显示名中带 `」`）
  const summaryAB = wfSvc._formatFinalTasksOutput([taskA, taskB], { maxPerTask: 16000 });
  assert.ok(summaryAB.includes("来自「名字」尾巴」(ag_notify) 的结果"));
  const vmAB = buildThreadViewModel({
    context_id: "ctx_ab",
    title: "混合 A+B",
    workflow_run: {
      id: "wf_mix_ab",
      playbook_name: "混合流",
      status: "completed",
      final_summary: summaryAB,
      steps: [{ key: "s1", name: "末步" }],
      step_states: [{ status: "completed", task_ids: ["t_mix_a", "t_mix_b"] }],
    },
    tasks: [taskA, taskB],
  }, { agentMap });
  assert.ok(vmAB.resultSection.fullText.includes("通知已完成"), "应保留已投影的人话段");
  assert.equal(vmAB.resultSection.fullText.includes("ONLY_42"), false, "混合重构应剥离纯 JSON 段");
  assert.equal(vmAB.topPresented.structuredTaskIds.has("t_mix_b"), true, "Depth 2 应跳过已展示结构化数据的 B");
  const htmlAB = renderThreadDetailView(vmAB, { agentMap, expandedNodeIds: new Set(["t_mix_b"]), expandedChainIds: new Set() });
  const depth1AB = htmlAB.slice(0, htmlAB.indexOf('data-node-detail="t_mix_b"') > -1 ? htmlAB.indexOf('data-node-detail="t_mix_b"') : htmlAB.length);
  assert.equal((depth1AB.match(/ONLY_42/g) || []).length, 1, "A+B: ONLY_42 在 Depth 1 必须恰好出现 1 次");
  assert.equal((htmlAB.match(/ONLY_42/g) || []).length, 1, "A+B: Depth 2 展开 B 后 ONLY_42 仍只出现 1 次");

  // B+A 顺序互换
  const summaryBA = wfSvc._formatFinalTasksOutput([taskB, taskA], { maxPerTask: 16000 });
  const vmBA = buildThreadViewModel({
    context_id: "ctx_ba",
    title: "混合 B+A",
    workflow_run: {
      id: "wf_mix_ba",
      playbook_name: "混合流",
      status: "completed",
      final_summary: summaryBA,
      steps: [{ key: "s1", name: "末步" }],
      step_states: [{ status: "completed", task_ids: ["t_mix_b", "t_mix_a"] }],
    },
    tasks: [taskB, taskA],
  }, { agentMap });
  assert.ok(vmBA.resultSection.fullText.includes("通知已完成"));
  assert.equal(vmBA.resultSection.fullText.includes("ONLY_42"), false);
  const htmlBA = renderThreadDetailView(vmBA, { agentMap, expandedNodeIds: new Set(["t_mix_b"]), expandedChainIds: new Set() });
  assert.equal((htmlBA.match(/ONLY_42/g) || []).length, 1, "B+A: ONLY_42 必须恰好出现 1 次");

  // 多末端 DAG（Step1=A，Step2=B，以及 B 带交付物）
  const dagSummary = `### 分支通知\n${wfSvc._formatFinalTasksOutput([taskA])}\n\n### 分支数据\n${wfSvc._formatFinalTasksOutput([taskB])}`;
  const vmDag = buildThreadViewModel({
    context_id: "ctx_dag_mix",
    title: "混合 DAG",
    workflow_run: {
      id: "wf_dag_mix",
      playbook_name: "DAG 流",
      status: "completed",
      final_summary: dagSummary,
      steps: [
        { key: "root", name: "根", depends_on: [] },
        { key: "s1", name: "分支通知", depends_on: ["root"] },
        { key: "s2", name: "分支数据", depends_on: ["root"] },
      ],
      step_states: [
        { status: "completed", task_ids: ["t_root"] },
        { status: "completed", task_ids: ["t_mix_a"] },
        { status: "completed", task_ids: ["t_mix_b"] },
      ],
    },
    tasks: [
      { id: "t_root", run_id: "wf_dag_mix", to_agent_id: "ag_notify", state: "completed", created_at: 900, completed_at: 950, receipt: { text: "OK" } },
      taskA,
      taskB,
    ],
  }, { agentMap });
  assert.ok(vmDag.resultSection.fullText.includes("通知已完成"));
  assert.equal(vmDag.resultSection.fullText.includes("ONLY_42"), false);
  const htmlDag = renderThreadDetailView(vmDag, { agentMap, expandedNodeIds: new Set(["t_mix_b"]), expandedChainIds: new Set() });
  assert.equal((htmlDag.match(/ONLY_42/g) || []).length, 1, "多末端 DAG: ONLY_42 必须恰好出现 1 次");

  // P2-6：4 空格缩进 18000 字长 JSON 历史截断重构（旧版 _formatTasksOutput 直接截断原 JSON 文本）
  const long4Data = { marker: "LONG4_OK", items: Array.from({ length: 180 }, (_, i) => ({ idx: i, pad: "v".repeat(60) })) };
  const long4Text = JSON.stringify(long4Data, null, 4);
  assert.ok(long4Text.length > 18000, `expected >18000 chars, got ${long4Text.length}`);
  const taskLong4 = {
    id: "t_long4",
    run_id: "wf_long4",
    to_agent_id: "ag_json",
    state: "completed",
    created_at: 1000,
    completed_at: 1500,
    receipt: { text: long4Text, summary: "4空格长报告摘要", data: long4Data },
  };
  const long4WfSummary = `${long4Text.slice(0, 16000)}\n...(内容较长已节选)`;
  assert.ok(long4WfSummary.endsWith("\n...(内容较长已节选)"));
  const vmLong4 = buildThreadViewModel({
    context_id: "ctx_long4",
    title: "4空格长JSON",
    workflow_run: {
      id: "wf_long4",
      playbook_name: "长报告流",
      status: "completed",
      final_summary: long4WfSummary,
      steps: [{ key: "s1", name: "生成" }],
      step_states: [{ status: "completed", task_ids: ["t_long4"] }],
    },
    tasks: [taskLong4],
  }, { agentMap });
  assert.equal(vmLong4.resultSection.fullText, "4空格长报告摘要");
  assert.equal(vmLong4.resultSection.fullTextSourceTaskId, "t_long4");

  // P2-7：WorkflowService._formatFinalTaskOutput 覆盖无 receipt.text 仅有 data.notify
  const onlyNotifyTask = {
    id: "t_only_notify",
    to_agent_id: "ag_only_notify",
    state: "completed",
    receipt: { text: "", data: { notify: { title: "无正文标题", body: "无正文详情" } } },
  };
  assert.equal(wfSvc._formatFinalTaskOutput(onlyNotifyTask), "无正文标题\n无正文详情");

  // === P1-2：真实 SQLite EFFECTIVE_RECEIPT_SQL vs 后端 evaluateReceiptQuality vs 前端 evaluateReceiptQualityVM 三方一致性 ===
  const tmpDir = makeTmpDir("ah-sql-eq-");
  const store = new HubStore(path.join(tmpDir, "hub.db"));
  try {
    const schemaObj = { type: "object", properties: { worker_key: { type: "string" } } };
    const cases = [
      { name: "transfer.decisions", params: null, receipt: { transfer: { decisions: ["采用方案A"] } }, expected: true },
      { name: "transfer.files", params: null, receipt: { transfer: { files: ["src/a.mjs"] } }, expected: true },
      { name: "transfer.commands", params: null, receipt: { transfer: { commands: ["npm test"] } }, expected: true },
      { name: "transfer.conclusions", params: null, receipt: { transfer: { conclusions: ["测试全绿"] } }, expected: true },
      { name: "schema scalar false", params: { receipt_schema: { type: "boolean" } }, receipt: { data: false }, expected: true },
      { name: "schema scalar 0", params: { receipt_schema: { type: "number" } }, receipt: { data: 0 }, expected: true },
      { name: "schema scalar null", params: { receipt_schema: { type: "null" } }, receipt: { data: null }, expected: true },
      { name: "schema scalar empty string", params: { receipt_schema: { type: "string" } }, receipt: { data: "" }, expected: true },
      { name: "schema { worker_key: 'biz' }", params: { receipt_schema: schemaObj }, receipt: { data: { worker_key: "biz" } }, expected: true },
      { name: "schema scalar normal string", params: { receipt_schema: { type: "string" } }, receipt: { data: "正常" }, expected: true },
      { name: "schema empty object", params: { receipt_schema: schemaObj }, receipt: { data: {} }, expected: false },
      { name: "schema empty array", params: { receipt_schema: { type: "array" } }, receipt: { data: [] }, expected: false },
      { name: "no schema meta only", params: null, receipt: { data: { worker_key: "t3", actual_model: "m" } }, expected: false },
      { name: "transfer.commands blank string", params: null, receipt: { transfer: { commands: [""] } }, expected: false },
      { name: "transfer.decisions whitespace only", params: null, receipt: { transfer: { decisions: [" \t\r\n "] } }, expected: false },
      { name: "transfer.files blank string", params: null, receipt: { transfer: { files: [""] } }, expected: false },
      { name: "transfer.conclusions whitespace only", params: null, receipt: { transfer: { conclusions: ["\n\t"] } }, expected: false },
      { name: "text whitespace only", params: null, receipt: { text: "\n\t\r\n" }, expected: false },
      { name: "summary whitespace only", params: null, receipt: { summary: " \t\r\n " }, expected: false },
      { name: "text fullwidth space only", params: null, receipt: { text: "\u3000" }, expected: false },
      { name: "summary nbsp only", params: null, receipt: { summary: "\u00a0" }, expected: false },
      { name: "transfer.commands fullwidth space", params: null, receipt: { transfer: { commands: ["\u3000"] } }, expected: false },
      { name: "text bom and vertical tab", params: null, receipt: { text: "\ufeff\u000b\u000c\u2028\u2029\u1680\u2000\u200a\u202f\u205f" }, expected: false },
      { name: "transfer.decisions nbsp and bom", params: null, receipt: { transfer: { decisions: ["\u00a0\ufeff"] } }, expected: false },
      { name: "data object field fullwidth space", params: null, receipt: { data: { note: "\u3000" } }, expected: false },
    ];
    const checkSql = store.db.prepare(
      `SELECT CASE WHEN (${EFFECTIVE_RECEIPT_SQL}) THEN 1 ELSE 0 END AS ok FROM tasks WHERE id = ?`
    );
    const now = Date.now();
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const id = `t_eq_${i}`;
      store.db.prepare(
        "INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, params_json, receipt_json, created_at, updated_at) VALUES (?, ?, 'owner', 'a1', ?, '', 'completed', ?, ?, ?, ?)"
      ).run(id, `ctx_eq_${i}`, c.name, JSON.stringify(c.params || {}), JSON.stringify(c.receipt), now, now);
      const sqlOk = Boolean(checkSql.get(id)?.ok);
      const taskObj = { id, state: "completed", ...(c.params ? { params: c.params } : {}), receipt: c.receipt };
      const beOk = evaluateReceiptQuality(taskObj) !== "empty";
      const feOk = evaluateReceiptQualityVM(taskObj) !== "empty";
      assert.equal(sqlOk, c.expected, `SQL mismatch on [${c.name}]`);
      assert.equal(beOk, c.expected, `Backend mismatch on [${c.name}]`);
      assert.equal(feOk, c.expected, `Frontend mismatch on [${c.name}]`);
    }
    // 畸形 JSON / 非对象根不抛 malformed JSON，且正常计空
    const malformedCases = [
      { id: "t_mal_1", params: "{", receipt: "{}" },
      { id: "t_mal_2", params: "{", receipt: '{"data":{"worker_key":"biz"}}' },
      { id: "t_mal_3", params: "[]", receipt: "[]" },
      { id: "t_mal_4", params: "{}", receipt: "{" },
    ];
    for (const c of malformedCases) {
      store.db.prepare(
        "INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, params_json, receipt_json, created_at, updated_at) VALUES (?, ?, 'owner', 'a1', ?, '', 'completed', ?, ?, ?, ?)"
      ).run(c.id, `ctx_${c.id}`, c.id, c.params, c.receipt, now, now);
      assert.equal(Boolean(checkSql.get(c.id)?.ok), false, `Malformed/non-object case [${c.id}] should count as empty`);
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
