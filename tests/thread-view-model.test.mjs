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
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import {
  buildThreadListModel,
  buildThreadViewModel,
  isZeroActionProactiveTurn,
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

test("thread-list-model: 常规已完成定时记录默认折叠，异常/进行中定时记录与人工记录留在主列表", () => {
  const now = Date.now();
  const threads = [
    { context_id: "c_human_ok", title: "人工协作", updated_at: now, is_scheduled: false, states: { completed: 1 }, agents: ["w-1"] },
    { context_id: "c_sched_ok", title: "定时巡检正常", updated_at: now - 1000, is_scheduled: true, states: { completed: 1 }, agents: ["w-1"] },
    {
      context_id: "c_sched_fail",
      title: "定时巡检异常",
      updated_at: now - 2000,
      is_scheduled: true,
      states: { failed: 1 },
      unresolved_failed_count: 1,
      needs_attention_fail_count: 1,
      agents: ["w-1"],
    },
    {
      context_id: "c_sched_run",
      title: "定时巡检进行中",
      updated_at: now - 500,
      is_scheduled: true,
      states: { working: 1 },
      agents: ["w-1"],
    },
  ];

  const mAll = buildThreadListModel(threads, {
    filter: "all",
    scheduledSummary: { today_ok_count: 12, abnormal_count: 1 },
  });
  assert.deepEqual(
    mAll.visibleItems.map((x) => x.context_id),
    ["c_human_ok", "c_sched_fail", "c_sched_run"]
  );
  assert.deepEqual(
    mAll.routineScheduled.map((x) => x.context_id),
    ["c_sched_ok"]
  );
  assert.equal(mAll.scheduledBar.show, true);
  assert.equal(mAll.scheduledBar.todayOkCount, 12);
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
