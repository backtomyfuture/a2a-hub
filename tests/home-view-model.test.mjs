import assert from "node:assert/strict";
import test from "node:test";

import { buildHomeViewModel, computeHomeBadgeInfo } from "../src/web/home-view-model.js";
import { classifySseRefresh } from "../src/web/live-sync.js";

const NOW = new Date("2026-12-23T10:00:00+08:00").getTime();

function baseCompleteness(overrides = {}) {
  return {
    tasks_window_limit: 300,
    tasks_returned: 0,
    tasks_total: 0,
    tasks_truncated: false,
    threads_window_limit: 200,
    threads_returned: 0,
    threads_total: 0,
    threads_truncated: false,
    scheduled_attention_truncated: false,
    pending_actions: {
      auth_total: 0,
      auth_returned: 0,
      auth_truncated: false,
      auth_next_cursor: null,
      input_total: 0,
      input_returned: 0,
      input_truncated: false,
      input_next_cursor: null,
      total: 0,
      returned: 0,
      truncated: false,
      per_state_limit: 100,
    },
    pending_confirms: {
      waiting_confirm_total: 0,
      waiting_confirm_returned: 0,
      waiting_confirm_truncated: false,
      waiting_confirm_next_cursor: null,
      paused_error_total: 0,
      paused_error_returned: 0,
      paused_error_truncated: false,
      paused_error_next_cursor: null,
      total: 0,
      returned: 0,
      truncated: false,
      per_state_limit: 60,
    },
    active_tasks: { total: 0, returned: 0, truncated: false, limit: 100 },
    attention_failed: { total: 0, returned: 0, truncated: false, next_cursor: null, limit: 50 },
    pending_context_total: 0,
    has_history: true,
    has_effective_completion: true,
    has_workflow_history: false,
    has_existing_usage: true,
    schedules_total: 0,
    ...overrides,
  };
}

test("同一协作多项审批按 1 件事计数，但保留各自独立审批项，且不与进行中重复", () => {
  const state = {
    agents: [
      { id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: true },
      { id: "w2", name: "助手乙", kind: "cloud", enabled: true, online: true },
    ],
    devices: [],
    tasks: [],
    active_tasks: [
      { id: "t_run", context_id: "ctx_multi", to_agent_id: "w1", state: "working", title: "并行子任务", updated_at: NOW },
    ],
    pending_actions: [
      { id: "t_a1", context_id: "ctx_multi", to_agent_id: "w1", state: "auth-required", title: "删除旧文件", updated_at: NOW - 5000, created_at: NOW - 5000, messages: [{ kind: "auth_request", body: "确认删除 A", data: { request_id: "req1" } }] },
      { id: "t_a2", context_id: "ctx_multi", to_agent_id: "w2", state: "auth-required", title: "发送邮件", updated_at: NOW - 3000, created_at: NOW - 3000, messages: [{ kind: "auth_request", body: "确认发邮件", data: { request_id: "req2" } }] },
      { id: "t_q1", context_id: "ctx_multi", to_agent_id: "w1", state: "input-required", title: "补充标题", updated_at: NOW - 1000, created_at: NOW - 1000, messages: [{ kind: "question", body: "标题用哪个？", data: { request_id: "reqQ" } }] },
    ],
    pending_confirms: [],
    attention_failed_tasks: [],
    threads: [
      {
        context_id: "ctx_multi",
        title: "发布准备协作",
        from_node: "owner",
        agents: ["w1", "w2"],
        states: { "auth-required": 2, "input-required": 1, working: 1 },
        pending_action_count: 3,
        updated_at: NOW,
      },
    ],
    schedules: [],
    state_completeness: baseCompleteness({
      pending_actions: {
        auth_total: 2, auth_returned: 2, auth_truncated: false, auth_next_cursor: null,
        input_total: 1, input_returned: 1, input_truncated: false, input_next_cursor: null,
        total: 3, returned: 3, truncated: false, per_state_limit: 100,
      },
      active_tasks: { total: 1, returned: 1, truncated: false, limit: 100 },
      pending_context_total: 1,
    }),
  };

  const vm = buildHomeViewModel(state, { now: NOW });
  assert.equal(vm.todoGroups.length, 1);
  assert.equal(vm.todoGroups[0].authTasks.length, 2, "两项审批必须独立保留");
  assert.equal(vm.todoGroups[0].inputTasks.length, 1, "回复项不得被合并掉");
  assert.equal(vm.todoGroups[0].activeSubtaskCount, 1);
  assert.equal(vm.todoGroups[0].isMultiDecision, true);
  assert.equal(vm.todoGroups[0].metaLabel, "2 项审批、1 项回复");
  assert.equal(vm.inProgress.items.length, 0, "同一协作已在待办组中，不应在正在进行重复展示");
  const badge = computeHomeBadgeInfo(state, { now: NOW });
  assert.equal(badge.count, 1);
  assert.equal(badge.text, "1");
  assert.ok(vm.headline.text.includes("有 1 件事需要你处理"));
});

test("漏报自动化始终独立入待办，失败自动化仅凭精确运行 ID 合并，通知失败与执行失败分开", () => {
  const state = {
    agents: [{ id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: true }],
    devices: [],
    tasks: [],
    active_tasks: [],
    pending_actions: [],
    pending_confirms: [
      { id: "wf_fail_1", context_id: "ctx_wf", title: "日报流程", status: "paused_error", updated_at: NOW, created_at: NOW, steps: [{ key: "s1", name: "采集" }], step_states: [{ index: 0, name: "采集", status: "failed", task_ids: ["tsk_step_fail"] }], step_tasks: [] },
    ],
    attention_failed_tasks: [
      { id: "tsk_step_fail", run_id: "wf_fail_1", context_id: "ctx_wf", to_agent_id: "w1", state: "failed", title: "采集失败", error_message: "timeout", updated_at: NOW },
    ],
    threads: [
      { context_id: "ctx_old_ok", title: "每日巡检", agents: ["w1"], states: { completed: 1 }, is_scheduled: true, updated_at: NOW - 86400_000 },
    ],
    schedules: [
      {
        id: "missed_job",
        agent_id: "w1",
        name: "每日巡检",
        driver: "edge",
        health: "missed",
        overdue_ms: 900_000,
        last_context_id: "ctx_old_ok",
        pinned_context_id: "ctx_old_ok",
        enabled: true,
      },
      {
        id: "linked_fail",
        agent_id: "__hub__",
        name: "日报流程",
        driver: "hub",
        health: "failing",
        last_run: { id: "tsk_step_fail", run_id: "wf_fail_1", state: "failed", error_message: "timeout" },
        last_task_id: "tsk_step_fail",
        enabled: true,
      },
      {
        id: "delivery_err",
        agent_id: "__hub__",
        name: "周报推送",
        driver: "hub",
        health: "healthy",
        last_run: { id: "tsk_ok_1", state: "completed", notify_audit: { delivery: { status: "failed" } } },
        enabled: true,
      },
      {
        id: "muted_ok",
        agent_id: "__hub__",
        name: "静音任务",
        driver: "hub",
        health: "healthy",
        last_run: { id: "tsk_ok_2", state: "completed", notify_audit: { delivery: { status: "muted" } } },
        enabled: true,
      },
    ],
    state_completeness: baseCompleteness({
      pending_confirms: {
        waiting_confirm_total: 0, waiting_confirm_returned: 0, waiting_confirm_truncated: false, waiting_confirm_next_cursor: null,
        paused_error_total: 1, paused_error_returned: 1, paused_error_truncated: false, paused_error_next_cursor: null,
        total: 1, returned: 1, truncated: false, per_state_limit: 60,
      },
      attention_failed: { total: 1, returned: 1, truncated: false, next_cursor: null, limit: 50 },
      pending_context_total: 1,
      schedules_total: 4,
    }),
  };

  const vm = buildHomeViewModel(state, { now: NOW });
  // 流程受阻与该步骤失败合并为一个组；漏报即使同名同 context_id 也必须独立成组。
  assert.equal(vm.todoGroups.length, 2);
  const wfGroup = vm.todoGroups.find((g) => g.contextId === "ctx_wf");
  assert.ok(wfGroup);
  assert.equal(wfGroup.pausedErrorRuns.length, 1);
  assert.equal(wfGroup.failedTasks.length, 0, "同 run_id 步骤失败应合并到 paused_error 解释");
  assert.equal(wfGroup.linkedSchedules.length, 1);
  assert.equal(wfGroup.linkedSchedules[0].id, "linked_fail");

  const missedGroup = vm.todoGroups.find((g) => g.kind === "schedule");
  assert.ok(missedGroup);
  assert.equal(missedGroup.schedule.id, "missed_job");
  assert.equal(vm.automationLine.hasDeliveryIssue, true);
  assert.ok(vm.automationLine.text.includes("通知未送达"));
  assert.equal(vm.automationLine.text.includes("静音任务"), false);
});

test("一次委托 10 个子任务只出现 1 条动态；闲置离线电脑不刷屏，阻塞任务的故障节点才提醒", () => {
  const state = {
    agents: [
      { id: "leader", name: "总管", role: "leader", kind: "cloud", enabled: true, online: true },
      { id: "idle-mac", name: "休眠电脑工具", kind: "device-worker", device_id: "mac_sleep", enabled: true, online: false, reachable: false },
      { id: "broken", name: "故障助手", kind: "cloud", enabled: true, online: false, reachable: false, command_error: "command not found" },
    ],
    devices: [
      { id: "mac_sleep", name: "休眠笔记本", enabled: true, online: false, last_seen_at: NOW - 3600_000 },
    ],
    tasks: [],
    active_tasks: Array.from({ length: 10 }, (_, i) => ({
      id: `sub_${i}`,
      context_id: "ctx_big",
      to_agent_id: "leader",
      state: "working",
      title: `子任务 ${i}`,
      updated_at: NOW - i * 100,
    })).concat([
      { id: "t_blocked", context_id: "ctx_blocked", to_agent_id: "broken", state: "submitted", title: "卡住的任务", updated_at: NOW },
    ]),
    pending_actions: [],
    pending_confirms: [],
    attention_failed_tasks: [],
    threads: [
      {
        context_id: "ctx_big",
        title: "十子任务大协作",
        agents: ["leader"],
        states: { working: 10 },
        coordinator: { status: "waiting_subtasks", total_subtasks: 10 },
        updated_at: NOW,
      },
      {
        context_id: "ctx_done_1",
        title: "已完成常规协作",
        agents: ["leader"],
        states: { completed: 1 },
        updated_at: NOW - 10_000,
      },
      {
        context_id: "ctx_sched_ok",
        title: "正常完成自动化",
        agents: ["leader"],
        states: { completed: 1 },
        is_scheduled: true,
        updated_at: NOW - 5_000,
      },
    ],
    schedules: [
      {
        id: "edge_only",
        agent_id: "leader",
        name: "自管巡检",
        driver: "edge",
        health: "healthy",
        next_expected_at: NOW + 3600_000,
        enabled: true,
      },
    ],
    state_completeness: baseCompleteness({
      active_tasks: { total: 11, returned: 11, truncated: false, limit: 100 },
      schedules_total: 1,
    }),
  };

  const vm = buildHomeViewModel(state, { now: NOW });
  // 只有真正阻塞任务的 broken 节点进入待办，休眠且无任务的 mac_sleep 绝不上首页。
  assert.equal(vm.todoGroups.length, 1);
  assert.equal(vm.todoGroups[0].contextId, "ctx_blocked");
  assert.equal(vm.todoGroups[0].blockingTasks.length, 1);
  assert.ok(vm.todoGroups[0].blockingTasks[0]._blocking_reason.includes("本地启动配置异常"));
  assert.equal(vm.inProgress.items.length, 1, "10 个子任务只应聚合为 1 件事");
  assert.equal(vm.recentDone.items.length, 1, "正常完成的自动化不得进入最近完成刷屏");
  assert.equal(vm.automationLine.text.includes("下次运行"), false, "助手自管项不得把预期上报时间写成确定下次启动");
  assert.ok(vm.automationLine.text.includes("助手自管"));
});

test("断线、旧服务缺完整性字段、窗口截断时绝不报全局平安，且正常 hub cron 显示明天时间", () => {
  const emptyComplete = {
    agents: [],
    devices: [],
    tasks: [],
    threads: [],
    pending_actions: [],
    pending_confirms: [],
    schedules: [
      {
        id: "morning_brief",
        agent_id: "__hub__",
        name: "早间简报",
        driver: "hub",
        health: "healthy",
        timezone: "Asia/Shanghai",
        next_expected_at: new Date("2026-12-24T08:00:00+08:00").getTime(),
        enabled: true,
      },
    ],
    hub_timezone: "Asia/Shanghai",
    state_completeness: baseCompleteness({ schedules_total: 1 }),
  };

  const normalVm = buildHomeViewModel(emptyComplete, { now: NOW, pollConnected: true });
  assert.equal(normalVm.automationLine.text, "自动化运行正常 · 下次运行在明天 08:00");
  assert.equal(normalVm.todoGroups.length, 0);
  assert.equal(normalVm.inProgress.visibleItems.length, 0);

  const offlineVm = buildHomeViewModel(emptyComplete, {
    now: NOW,
    pollConnected: false,
    lastSyncedAt: new Date("2026-12-23T09:45:00+08:00").getTime(),
  });
  assert.equal(offlineVm.syncStatus.showSyncWarning, true);
  assert.ok(offlineVm.syncStatus.syncText.includes("09:45"));
  assert.equal(offlineVm.headline.text.includes("暂无需要你处理的事项"), false);

  const legacyNoComp = { ...emptyComplete };
  delete legacyNoComp.state_completeness;
  const legacyVm = buildHomeViewModel(legacyNoComp, { now: NOW, pollConnected: true });
  assert.equal(legacyVm.syncStatus.partialReason, "missing_completeness");
  assert.equal(legacyVm.headline.text.includes("部分全局状态暂时无法确认"), true);
  assert.notEqual(legacyVm.headline.text, "暂无需要你处理的事项");

  const truncatedVm = buildHomeViewModel(
    {
      ...emptyComplete,
      state_completeness: baseCompleteness({
        pending_actions: {
          auth_total: 120, auth_returned: 100, auth_truncated: true, auth_next_cursor: "cur1",
          input_total: 0, input_returned: 0, input_truncated: false, input_next_cursor: null,
          total: 120, returned: 100, truncated: true, per_state_limit: 100,
        },
        pending_context_total: 105,
      }),
    },
    { now: NOW }
  );
  assert.equal(truncatedVm.todoSummary.totalIsExact, false);
  assert.equal(truncatedVm.todoSummary.badgeText, "105+");
  assert.ok(truncatedVm.headline.text.includes("至少有 105 件事"));
});

test("PR 7 首次使用引导：区分未接入/未连通/多总管不预选/总管离线/仅脚本/已有历史/手动跳过", () => {
  const freshComp = baseCompleteness({ has_history: false, has_effective_completion: false, has_existing_usage: false });

  // 1. 未接入
  const vmFresh = buildHomeViewModel({ agents: [], devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp });
  assert.equal(vmFresh.onboarding.show, true);
  assert.equal(vmFresh.onboarding.phase, "connect_first");

  // 2. 已登记未连通
  const vmOffline = buildHomeViewModel({
    agents: [{ id: "a1", name: "助手", kind: "cloud", enabled: true, online: false, reachable: false }],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmOffline.onboarding.phase, "finish_connect");
  assert.equal(vmOffline.onboarding.reason, "not_connected");

  // 3. 全部暂停
  const vmPaused = buildHomeViewModel({
    agents: [{ id: "a1", name: "助手", kind: "cloud", enabled: false, online: false }],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmPaused.onboarding.phase, "finish_connect");
  assert.equal(vmPaused.onboarding.reason, "all_paused");

  // 4. 配置异常
  const vmBlocked = buildHomeViewModel({
    agents: [{ id: "a1", name: "助手", kind: "cloud", enabled: true, online: true, command_error: "missing bin" }],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmBlocked.onboarding.phase, "finish_connect");
  assert.equal(vmBlocked.onboarding.reason, "config_blocked");

  // 5. 唯一可用 AI 助手才预选
  const vmSingle = buildHomeViewModel({
    agents: [{ id: "solo", name: "Solo", kind: "cloud", enabled: true, online: true }],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmSingle.onboarding.phase, "send_test");
  assert.equal(vmSingle.onboarding.defaultTargetId, "solo");

  // 6. 多个总管无默认 -> 不得擅自预选
  const vmMultiLeader = buildHomeViewModel({
    agents: [
      { id: "l1", name: "总管 A", role: "leader", kind: "cloud", enabled: true, online: true },
      { id: "l2", name: "总管 B", role: "leader", kind: "cloud", enabled: true, online: true },
    ],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmMultiLeader.onboarding.phase, "send_test");
  assert.equal(vmMultiLeader.onboarding.defaultTargetId, "");

  // 7. 总管离线，但有普通助手在线 -> 仍可直发测试任务
  const vmLeaderOffline = buildHomeViewModel({
    agents: [
      { id: "l1", name: "总管", role: "leader", kind: "cloud", enabled: true, online: false, reachable: false },
      { id: "w1", name: "执行助手", role: "worker", kind: "cloud", enabled: true, online: true },
    ],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmLeaderOffline.onboarding.phase, "send_test");
  assert.equal(vmLeaderOffline.onboarding.onlineLeaderCount, 0);
  assert.equal(vmLeaderOffline.onboarding.defaultTargetId, "w1");

  // 8. 仅有固定脚本 -> 标记 scriptOnly，不发自由文本
  const vmScriptOnly = buildHomeViewModel({
    agents: [{ id: "sc1", name: "查日志脚本", kind: "device-worker", worker_kind: "script", enabled: true, online: true }],
    devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmScriptOnly.onboarding.phase, "send_test");
  assert.equal(vmScriptOnly.onboarding.scriptOnly, true);

  // 9. 已发任务等待首条有效回执
  const vmWaiting = buildHomeViewModel({
    agents: [{ id: "solo", name: "Solo", kind: "cloud", enabled: true, online: true }],
    devices: [],
    tasks: [{ id: "t1", context_id: "ctx_1", state: "working", to_agent_id: "solo" }],
    threads: [], schedules: [], state_completeness: freshComp,
  }, { onboardingTestTaskId: "t1" });
  assert.equal(vmWaiting.onboarding.phase, "waiting_result");
  const vmUntracked = buildHomeViewModel({
    agents: [{ id: "solo", kind: "cloud", enabled: true, online: true }],
    devices: [], tasks: [{ id: "t1", context_id: "ctx_1", state: "working", to_agent_id: "solo" }],
    threads: [], schedules: [], state_completeness: freshComp,
  });
  assert.equal(vmUntracked.onboarding.phase, "send_test", "普通任务不能冒充首单测试");

  const vmResumed = buildHomeViewModel({
    agents: [{ id: "solo", kind: "cloud", enabled: true, online: true }],
    devices: [], tasks: [{ id: "t1", context_id: "ctx_1", state: "submitted", to_agent_id: "solo", created_at: NOW - 90_000, updated_at: NOW - 1000 }],
    threads: [], schedules: [], state_completeness: freshComp,
  }, { now: NOW, onboardingTestTaskId: "t1" });
  assert.equal(vmResumed.onboarding.waitingTimedOut, false, "审批/回复后重新排队按最新入队时间计时");

  const dataOnly = { id: "t_data", context_id: "ctx_data", state: "completed", to_agent_id: "solo", receipt: { summary: "" } };
  const vmDataOnly = buildHomeViewModel({
    agents: [{ id: "solo", kind: "cloud", enabled: true, online: true }],
    devices: [], tasks: [dataOnly], threads: [{ context_id: "ctx_data", states: { completed: 1 }, empty_receipt_count: 0 }], schedules: [],
    state_completeness: baseCompleteness({ tasks_total: 1, threads_total: 1, has_effective_completion: true }),
  }, { onboardingTestTaskId: "t_data" });
  assert.equal(vmDataOnly.onboarding.phase, "suggestions", "服务端确认的结构化有效回执不应被摘要丢字段误判为空");

  // 10. 已有历史或主动跳过 -> 结束引导
  const vmExisting = buildHomeViewModel({
    agents: [], devices: [], tasks: [], threads: [], schedules: [],
    state_completeness: baseCompleteness({ has_existing_usage: true }),
  });
  assert.equal(vmExisting.onboarding.show, false);
  const vmSkipped = buildHomeViewModel(
    { agents: [], devices: [], tasks: [], threads: [], schedules: [], state_completeness: freshComp },
    { onboardingSkipped: true }
  );
  assert.equal(vmSkipped.onboarding.show, false);
});

test("live-sync 对漏报/失败/积压事件全局刷新角标，而 schedule.tick 仍在非首页跳过", () => {
  for (const type of ["schedule.missed", "schedule.failed", "schedule.hook_dropped", "task.orphan_submitted"]) {
    const plan = classifySseRefresh({ events: [{ type }], activeTab: "agents" });
    assert.equal(plan.shouldRefreshState, true, `${type} 应触发全局角标刷新`);
  }
  const tickPlan = classifySseRefresh({ events: [{ type: "schedule.tick" }], activeTab: "agents" });
  assert.equal(tickPlan.shouldRefreshState, false);
});

test("I3 租约有效的执行中任务不因离线误判阻塞；无租约/过期/排队/暂停/配置异常仍提示受阻", () => {
  const base = {
    devices: [],
    tasks: [],
    threads: [],
    pending_actions: [],
    pending_confirms: [],
    attention_failed_tasks: [],
    schedules: [],
    state_completeness: baseCompleteness({ active_tasks: { total: 1, returned: 1, truncated: false, limit: 100 } }),
  };
  const offlineAgent = { id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: false, reachable: false };

  const validLeaseVm = buildHomeViewModel(
    {
      ...base,
      agents: [offlineAgent],
      active_tasks: [{ id: "t1", context_id: "c1", to_agent_id: "w1", state: "working", title: "长任务", lease_until: NOW + 60_000, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(validLeaseVm.todoSummary.badgeCount, 0);

  const expiredLeaseVm = buildHomeViewModel(
    {
      ...base,
      agents: [offlineAgent],
      active_tasks: [{ id: "t2", context_id: "c2", to_agent_id: "w1", state: "working", title: "过期租约", lease_until: NOW - 1, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(expiredLeaseVm.todoSummary.badgeCount, 1);

  const missingLeaseVm = buildHomeViewModel(
    {
      ...base,
      agents: [offlineAgent],
      active_tasks: [{ id: "t3", context_id: "c3", to_agent_id: "w1", state: "working", title: "无租约", lease_until: null, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(missingLeaseVm.todoSummary.badgeCount, 1);

  const submittedVm = buildHomeViewModel(
    {
      ...base,
      agents: [offlineAgent],
      active_tasks: [{ id: "t4", context_id: "c4", to_agent_id: "w1", state: "submitted", title: "排队中", lease_until: NOW + 60_000, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(submittedVm.todoSummary.badgeCount, 1);

  const pausedWithLeaseVm = buildHomeViewModel(
    {
      ...base,
      agents: [{ ...offlineAgent, enabled: false }],
      active_tasks: [{ id: "t5", context_id: "c5", to_agent_id: "w1", state: "working", title: "暂停助手", lease_until: NOW + 60_000, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(pausedWithLeaseVm.todoSummary.badgeCount, 1);

  const cmdErrWithLeaseVm = buildHomeViewModel(
    {
      ...base,
      agents: [{ ...offlineAgent, online: true, command_error: "ENOENT" }],
      active_tasks: [{ id: "t6", context_id: "c6", to_agent_id: "w1", state: "working", title: "配置异常", lease_until: NOW + 60_000, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(cmdErrWithLeaseVm.todoSummary.badgeCount, 1);
});

test("I7 空回执在最近完成标示为琥珀色空回执；旧接口缺 empty_receipt_count 与 receipt_quality 时不凭 summary 为空误判", () => {
  const base = {
    agents: [{ id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: true }],
    devices: [],
    pending_actions: [],
    pending_confirms: [],
    active_tasks: [],
    attention_failed_tasks: [],
    schedules: [],
  };

  const withEmptyVm = buildHomeViewModel(
    {
      ...base,
      tasks: [],
      threads: [
        { context_id: "ctx_empty", title: "空交付", agents: ["w1"], states: { completed: 1 }, task_count: 1, empty_receipt_count: 1, updated_at: NOW },
        { context_id: "ctx_multi_empty", title: "多任务部分空交付", agents: ["w1"], states: { completed: 2 }, task_count: 2, empty_receipt_count: 1, updated_at: NOW - 1000 },
        { context_id: "ctx_ok", title: "正常交付", agents: ["w1"], states: { completed: 1 }, task_count: 1, empty_receipt_count: 0, updated_at: NOW - 2000 },
      ],
      state_completeness: baseCompleteness({ threads_returned: 3, threads_total: 3 }),
    },
    { now: NOW }
  );
  const emptyRow = withEmptyVm.recentDone.visibleItems.find((i) => i.context_id === "ctx_empty");
  const multiRow = withEmptyVm.recentDone.visibleItems.find((i) => i.context_id === "ctx_multi_empty");
  const okRow = withEmptyVm.recentDone.visibleItems.find((i) => i.context_id === "ctx_ok");
  assert.equal(emptyRow.hasEmptyReceipt, true);
  assert.equal(emptyRow.statusDotTone, "amber");
  assert.equal(emptyRow.subtitle, "空回执 · 未收到有效交付");
  assert.equal(multiRow.hasEmptyReceipt, true);
  assert.equal(multiRow.subtitle, "1 项空回执 · 未收到有效交付");
  assert.equal(Boolean(okRow.hasEmptyReceipt), false);
  assert.equal(okRow.statusDotTone, "green");

  // 旧接口缺 empty_receipt_count 与 receipt_quality，但 summary 为空（可能仍有 text/data）-> 不误报空回执
  const legacyVm = buildHomeViewModel(
    {
      ...base,
      tasks: [{ id: "t_old", context_id: "ctx_old", state: "completed", receipt: { summary: "" } }],
      threads: [{ context_id: "ctx_old", title: "旧接口任务", agents: ["w1"], states: { completed: 1 }, task_count: 1, updated_at: NOW }],
    },
    { now: NOW }
  );
  const legacyRow = legacyVm.recentDone.visibleItems[0];
  assert.equal(Boolean(legacyRow.hasEmptyReceipt), false);
  assert.equal(legacyVm.syncStatus.partialReason, "missing_completeness");

  // 若旧接口显式带 receipt_quality === "empty"，仍诚实标出
  const explicitVm = buildHomeViewModel(
    {
      ...base,
      tasks: [{ id: "t_exp", context_id: "ctx_exp", state: "completed", receipt_quality: "empty", receipt: { summary: "" } }],
      threads: [{ context_id: "ctx_exp", title: "显式空回执", agents: ["w1"], states: { completed: 1 }, task_count: 1, updated_at: NOW }],
    },
    { now: NOW }
  );
  assert.equal(explicitVm.recentDone.visibleItems[0].hasEmptyReceipt, true);
});

test("I8 已有自动化运行/打卡记录的老用户跳过引导；仅新建从未运行的空排期仍引导", () => {
  const freshComp = baseCompleteness({ has_history: false, has_effective_completion: false, has_existing_usage: false, schedules_total: 1 });
  const base = {
    agents: [{ id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: true }],
    devices: [],
    tasks: [],
    threads: [],
    pending_actions: [],
    pending_confirms: [],
    state_completeness: freshComp,
  };

  const withCheckinsVm = buildHomeViewModel(
    {
      ...base,
      schedules: [{ id: "daily", agent_id: "w1", name: "每日巡检", driver: "edge", last_tick_at: NOW - 3600_000, last_run_at: NOW - 3600_000, last_outcome: "completed", enabled: true }],
    },
    { now: NOW }
  );
  assert.equal(withCheckinsVm.onboarding.show, false);
  assert.equal(withCheckinsVm.onboarding.reason, "existing_usage");

  const neverRunVm = buildHomeViewModel(
    {
      ...base,
      schedules: [{ id: "empty-hub", agent_id: "__hub__", name: "未跑过的排期", driver: "hub", last_tick_at: null, last_run_at: null, last_run: null, recent_runs: [], last_outcome: null, enabled: true }],
    },
    { now: NOW }
  );
  assert.equal(neverRunVm.onboarding.show, true);
  assert.equal(neverRunVm.onboarding.phase, "send_test");
});
