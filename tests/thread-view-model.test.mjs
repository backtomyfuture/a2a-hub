// Issue #196 单元测试：覆盖任务记录页纯函数投影、唯一表单不变量、后端派生字段与分池配额。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { annotateAttachmentsWithRole, classifyAttachmentRole } from "../src/core/task-present.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { enrichStateSnapshot } from "../src/server/state-views.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderThreadListBody } from "../src/web/components/thread-list.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { renderWorkflowActionControls } from "../src/web/components/workflow-actions.js";
import { setState } from "../src/web/state.js";
import {
  buildThreadListItem,
  buildThreadListModel,
  buildThreadViewModel,
  explainFailureVM,
  extractStructuredReceiptVM,
  isZeroActionProactiveTurn,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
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
  assert.ok(attHtml.includes("未附带正文，已返回交付附件或结构化结果。"));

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
