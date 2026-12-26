import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  assertBudgetWithinLimit,
  assertTargetDispatchable,
  cascadeCancelTasks,
  pendingAdvanceKey,
  syncScheduleRunHead,
  validateTargetsBatch,
} from "../src/core/run-runtime.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createBasicRuntime(prefix, ownerToken = "p6_owner_tok") {
  const dir = makeTempDir(prefix);
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  return { dir, rt, owner: new GatewayClient(rt.url, { token: ownerToken }) };
}

test("6.1 RunRuntime 共享原语、command_error 拦截脱敏与 ScheduleService.acknowledge() 去裸 SQL 级联收口", async () => {
  const { dir, rt, owner } = await createBasicRuntime("ah-p6-prim-");
  try {
    const wOk = rt.store.createAgent({ id: "p6-ok", name: "正常节点", role: "worker" });
    const wOk2 = rt.store.createAgent({ id: "p6-ok-2", name: "正常节点2", role: "worker" });
    const wBroken = rt.store.createAgent({
      id: "p6-broken",
      name: "坏配置节点",
      role: "worker",
      metadata: { command_error: "secret-local-path /Users/jarod/bin/broken-cli missing" },
    });
    const leader = rt.store.createAgent({ id: "p6-leader", name: "总管", role: "leader" });
    const leaderActor = { kind: "agent", id: leader.agent.id, role: "leader" };
    const cOk = new GatewayClient(rt.url, { token: wOk.token });
    const cOk2 = new GatewayClient(rt.url, { token: wOk2.token });

    // 1) assertTargetDispatchable & validateTargetsBatch: command_error 拦截且非机主脱敏
    assert.throws(
      () => assertTargetDispatchable(rt.store, "p6-broken", { actor: { kind: "owner", id: "owner" } }),
      (err) => err.statusCode === 400 && err.code === "agent_command_invalid" && err.message.includes("secret-local-path")
    );
    assert.throws(
      () => validateTargetsBatch(rt.store, ["p6-ok", "p6-broken"], { actor: leaderActor, fromNode: leader.agent.id }),
      (err) =>
        err.statusCode === 400 &&
        err.code === "agent_command_invalid" &&
        !err.message.includes("secret-local-path") &&
        err.message.includes("ah doctor")
    );

    // 2) WorkflowService.startRun 与 ScheduleService 对 command_error 的拦截及非机主脱敏
    assert.throws(
      () =>
        rt.workflowService.startRun({
          fromNode: leader.agent.id,
          actor: leaderActor,
          goalText: "test broken worker",
          steps: [{ key: "s1", name: "S1", agents: ["p6-broken"] }],
        }),
      (err) =>
        err.statusCode === 400 &&
        err.code === "agent_command_invalid" &&
        !err.message.includes("secret-local-path") &&
        err.message.includes("ah doctor")
    );

    const schBroken = rt.schedules.upsertHubSchedule("p6-sch-broken", {
      name: "坏配置定时",
      every: "1h",
      task_template: {
        input_text: "run broken",
        steps: [{ name: "S1", agents: ["p6-broken"] }],
      },
    });
    assert.throws(
      () => rt.schedules.triggerHubSchedule(schBroken.schedule.id, { actor: leaderActor, fromNode: leader.agent.id }),
      (err) =>
        err.statusCode === 400 &&
        err.code === "agent_command_invalid" &&
        !err.message.includes("secret-local-path") &&
        err.message.includes("ah doctor")
    );

    // 3) assertBudgetWithinLimit 统一预算护栏
    assert.doesNotThrow(() => assertBudgetWithinLimit({ current: 5, limit: 5, allowEqual: true }));
    assert.throws(
      () => assertBudgetWithinLimit({ current: 5, limit: 5, allowEqual: false, code: "max_rounds_exceeded", message: "hit limit" }),
      (err) => err.statusCode === 409 && err.code === "max_rounds_exceeded"
    );

    // 4) ScheduleService.acknowledge() 通过 cancelPausedScheduleRuns 收口 paused_error DAG 并级联取消并行在途分支
    const schDag = rt.schedules.upsertHubSchedule("p6-sch-dag", {
      name: "DAG 异常收口",
      every: "1h",
      task_template: {
        input_text: "dag schedule ack",
        steps: [{ name: "占位", agents: ["p6-ok"] }],
      },
    });
    const dagRun = rt.workflowService.startRun({
      fromNode: "hub:cron",
      scheduleId: schDag.schedule.id,
      goalText: "并行双根测试",
      steps: [
        { key: "A", name: "分支A", agents: ["p6-ok"], depends_on: [] },
        { key: "B", name: "分支B", agents: ["p6-ok-2"], depends_on: [] },
        { key: "C", name: "汇总C", agents: ["p6-ok"], depends_on: ["A", "B"] },
      ],
    });
    const taskA = dagRun.tasks.find((t) => t.step_index === 0);
    const taskB = dagRun.tasks.find((t) => t.step_index === 1);
    const ca = await cOk.claimTask(taskA.id);
    const cb = await cOk2.claimTask(taskB.id);
    // 分支 A 失败使 run 进入 paused_error，同时分支 B 仍在 working
    await cOk.fail(taskA.id, { error: "branch A boom", retryable: false, claim_token: ca.task.claim_token });
    assert.equal(rt.store.getWorkflowRun(dagRun.workflow_run.id).status, "paused_error");
    assert.equal(rt.store.getTask(taskB.id).state, "working");

    rt.schedules.ackHubSchedule(schDag.schedule.id);

    const runAfterAck = rt.store.getWorkflowRun(dagRun.workflow_run.id);
    const taskBAfterAck = rt.store.getTask(taskB.id);
    assert.equal(runAfterAck.status, "canceled", "acknowledge 应委托 WorkflowService 将 paused_error 流程收口为 canceled");
    assert.equal(taskBAfterAck.state, "canceled", "acknowledge 必须同步级联取消活跃并行分支 B 的在途任务，不留僵尸任务");
    assert.ok(taskBAfterAck.resolved_at, "收口后的任务应标记 resolved_at");

    // 5) cascadeCancelTasks 对已终态/不存在任务安全跳过不抛错，syncScheduleRunHead 忽略旧轮次
    const directRes = cascadeCancelTasks(rt.taskService, [taskA.id, taskB.id, "tsk_missing_xxx"], { fromNode: "owner" });
    assert.equal(directRes.count, 0);
    assert.equal(
      syncScheduleRunHead(rt.store, {
        scheduleId: schDag.schedule.id,
        runId: "wf_stale_old",
        status: "completed",
      }),
      false
    );
    void cb;
    void owner;
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6.2 pending_advance 崩溃恢复与「绝不回滚已完成任务」不变式（Workflow + Coordinator）", async () => {
  const { dir, rt } = await createBasicRuntime("ah-p6-outbox-");
  try {
    const w1 = rt.store.createAgent({ id: "p6-wf-w1", name: "W1", role: "worker" });
    const w2 = rt.store.createAgent({ id: "p6-wf-w2", name: "W2", role: "worker" });
    const leader = rt.store.createAgent({ id: "p6-coord-leader", name: "Leader", role: "leader" });
    const c1 = new GatewayClient(rt.url, { token: w1.token });
    const c2 = new GatewayClient(rt.url, { token: w2.token });
    const cLeader = new GatewayClient(rt.url, { token: leader.token });

    // A) Workflow 崩溃恢复：step 1 complete() 后首次推进抛出异常 -> step 1 结果 100% 保留 + pending_advance 留存 + 对账幂等恢复
    const wf = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "测试崩溃不回滚",
      steps: [
        { key: "s1", name: "第一步", agents: ["p6-wf-w1"] },
        { key: "s2", name: "第二步", agents: ["p6-wf-w2"] },
      ],
    });
    const s1Task = wf.tasks[0];
    const s1Claim = await c1.claimTask(s1Task.id);

    const origHandleTaskHook = rt.workflowService.handleTaskHook.bind(rt.workflowService);
    let wfCrashOnce = true;
    rt.workflowService.handleTaskHook = (ev, payload, opts) => {
      if (wfCrashOnce) {
        wfCrashOnce = false;
        throw new Error("simulated_process_crash_after_s1");
      }
      return origHandleTaskHook(ev, payload, opts);
    };

    await c1.complete(s1Task.id, {
      summary: "step1 summary preserved",
      text: "step1 full text 100% preserved",
      claim_token: s1Claim.task.claim_token,
    });

    const s1Committed = rt.store.getTask(s1Task.id);
    assert.equal(s1Committed.state, "completed", "绝不回滚已完成任务");
    assert.equal(s1Committed.receipt?.text, "step1 full text 100% preserved");
    assert.equal(rt.store.listTasks({ run_id: wf.workflow_run.id, step_index: 1 }).length, 0, "崩溃时尚未派发步2");

    const wfOutboxKey = pendingAdvanceKey("workflow", wf.workflow_run.id);
    const pendingBefore = rt.runRuntime.listPendingAdvances();
    const wfEntry = pendingBefore.find((e) => e.key === wfOutboxKey);
    assert.ok(wfEntry, "meta 表应存在 pending_advance:workflow:<runId>");
    assert.equal(wfEntry.attempts, 1);
    assert.match(wfEntry.last_error, /simulated_process_crash_after_s1/);

    const rec1 = rt.runRuntime.reconcilePendingAdvances();
    assert.ok(rec1.advanced >= 1);
    assert.equal(rt.store.getMeta(wfOutboxKey, null), null, "推进成功后必须删除持久化 Outbox 键");
    const step2Tasks = rt.store.listTasks({ run_id: wf.workflow_run.id, step_index: 1 });
    assert.equal(step2Tasks.length, 1, "reconcilePendingAdvances 应自动推进生成第 2 步任务");

    // 再次对账严格幂等
    const rec2 = rt.runRuntime.reconcilePendingAdvances();
    assert.equal(rec2.advanced, 0);
    assert.equal(rt.store.listTasks({ run_id: wf.workflow_run.id, step_index: 1 }).length, 1, "二次对账不得重复派单");

    // 清理未完成步骤，保持测试整洁
    const s2Claim = await c2.claimTask(step2Tasks[0].id);
    await c2.complete(step2Tasks[0].id, { summary: "s2 ok", text: "s2 ok", claim_token: s2Claim.task.claim_token });
    assert.equal(rt.store.getWorkflowRun(wf.workflow_run.id).status, "completed");

    // B) Coordinator 协作链崩溃恢复：子任务 complete() 后首次唤醒抛非 4xx 异常 -> 子任务保留 + pending_advance 留存 + 对账幂等唤醒第 2 轮
    const owner = new GatewayClient(rt.url, { token: "p6_owner_tok" });
    const coordStart = await owner.dispatchTask({
      to: "p6-coord-leader",
      input_text: "coordinator crash recovery",
      coordinator: { enabled: true, max_rounds: 4, max_subtasks: 6 },
    });
    const r1Task = coordStart.tasks[0];
    const r1Claim = await cLeader.claimTask(r1Task.id);
    const subDispatch = await cLeader.dispatchTask({
      to: "p6-wf-w1",
      input_text: "collect data",
      context_id: coordStart.context_id,
      parent_task_id: r1Task.id,
    });
    const subTask = subDispatch.tasks[0];
    await cLeader.complete(r1Task.id, { summary: "waiting sub", text: "waiting sub", claim_token: r1Claim.task.claim_token });

    const subClaim = await c1.claimTask(subTask.id);
    const origTerm = rt.taskService.coordinatorService.handleTaskTerminalInTx.bind(rt.taskService.coordinatorService);
    let coordCrashOnce = true;
    rt.taskService.coordinatorService.handleTaskTerminalInTx = (taskArg, opts) => {
      if (coordCrashOnce && taskArg?.id === subTask.id) {
        coordCrashOnce = false;
        throw new Error("simulated_coordinator_wakeup_crash");
      }
      return origTerm(taskArg, opts);
    };

    await c1.complete(subTask.id, {
      summary: "sub finished ok",
      text: "sub full receipt preserved",
      claim_token: subClaim.task.claim_token,
    });

    const subCommitted = rt.store.getTask(subTask.id);
    assert.equal(subCommitted.state, "completed", "子任务已完成状态绝不能被回滚");
    assert.equal(subCommitted.receipt?.text, "sub full receipt preserved");

    const coordKey = pendingAdvanceKey("coordinator", r1Task.id);
    const coordEntry = rt.runRuntime.listPendingAdvances().find((e) => e.key === coordKey);
    assert.ok(coordEntry, "meta 表应留存 pending_advance:coordinator:<rootTaskId>");
    assert.equal(coordEntry.attempts, 1);

    const thBeforeWake = (await owner.get(`/api/v1/threads/${coordStart.context_id}`)).thread;
    assert.equal(thBeforeWake.coordinator.rounds.length, 1, "崩溃时尚未生成第 2 轮唤醒任务");

    const coordRec1 = rt.runRuntime.reconcilePendingAdvances();
    assert.ok(coordRec1.advanced >= 1);
    assert.equal(rt.store.getMeta(coordKey, null), null, "唤醒成功后应清除 pending_advance");

    const thAfterWake = (await owner.get(`/api/v1/threads/${coordStart.context_id}`)).thread;
    assert.equal(thAfterWake.coordinator.rounds.length, 2, "reconcilePendingAdvances 应幂等唤醒第 2 轮负责人");
    assert.equal(thAfterWake.coordinator.current_round, 2);

    const coordRec2 = rt.runRuntime.reconcilePendingAdvances();
    assert.equal(coordRec2.advanced, 0);
    const thAfterReplay = (await owner.get(`/api/v1/threads/${coordStart.context_id}`)).thread;
    assert.equal(thAfterReplay.coordinator.rounds.length, 2, "再次调用 reconcilePendingAdvances 严禁产生重复轮次");

    // C) on_blocker input-required 通过 pending_advance 崩溃恢复
    const blockerStart = await owner.dispatchTask({
      to: "p6-coord-leader",
      input_text: "on_blocker crash test",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 4, max_subtasks: 6 },
    });
    const bR1 = blockerStart.tasks[0];
    const bR1Claim = await cLeader.claimTask(bR1.id);
    const bSub = (await cLeader.dispatchTask({
      to: "p6-wf-w1",
      input_text: "ask question",
      context_id: blockerStart.context_id,
      parent_task_id: bR1.id,
    })).tasks[0];
    await cLeader.complete(bR1.id, { summary: "wait blocker", text: "wait blocker", claim_token: bR1Claim.task.claim_token });
    const bSubClaim = await c1.claimTask(bSub.id);

    const origBlocked = rt.taskService.coordinatorService.handleTaskBlockedInTx.bind(rt.taskService.coordinatorService);
    let blockCrashOnce = true;
    rt.taskService.coordinatorService.handleTaskBlockedInTx = (tArg, opts) => {
      if (blockCrashOnce && tArg?.id === bSub.id) {
        blockCrashOnce = false;
        throw new Error("simulated_blocker_wakeup_crash");
      }
      return origBlocked(tArg, opts);
    };
    await c1.ask(bSub.id, { prompt: "need clarification", claim_token: bSubClaim.task.claim_token });
    assert.equal(rt.store.getTask(bSub.id).state, "input-required", "ask 状态绝不回滚");
    const bKey = pendingAdvanceKey("coordinator", bR1.id);
    assert.ok(rt.store.getMeta(bKey, null), "input-required 应持久化 pending_advance");
    const recBlock = rt.runRuntime.reconcilePendingAdvances();
    assert.ok(recBlock.advanced >= 1);
    assert.equal(rt.store.getMeta(bKey, null), null);
    const thBlocker = (await owner.get(`/api/v1/threads/${blockerStart.context_id}`)).thread;
    assert.equal(thBlocker.coordinator.rounds.length, 2, "on_blocker 对账后应唤醒第 2 轮");

    // D) maxAttempts 达到上限后安全降级清理，不无限阻塞；以及 maxPendingKeys 膨胀清理
    const wfDegrade = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "maxAttempts 降级清理",
      steps: [
        { key: "d1", name: "D1", agents: ["p6-wf-w1"] },
        { key: "d2", name: "D2", agents: ["p6-wf-w2"] },
      ],
    });
    const d1Claim = await c1.claimTask(wfDegrade.tasks[0].id);
    rt.workflowService.handleTaskHook = () => {
      throw new Error("persistent_planner_failure");
    };
    await c1.complete(wfDegrade.tasks[0].id, { summary: "d1 ok", text: "d1 ok", claim_token: d1Claim.task.claim_token });
    rt.workflowService.handleTaskHook = origHandleTaskHook;

    // 已有 1 次 attempt，降级上限设为 1 触发安全降级并清理 key
    const degRes = rt.runRuntime.reconcilePendingAdvances({ maxAttempts: 1 });
    assert.equal(degRes.degraded, 1);
    assert.equal(rt.store.getMeta(pendingAdvanceKey("workflow", wfDegrade.workflow_run.id), null), null);
    assert.equal(rt.store.getWorkflowRun(wfDegrade.workflow_run.id).status, "paused_error");

    // 验证 meta 堆积超过 maxPendingKeys 时优先清理已终态/过期记录
    rt.runRuntime.maxPendingKeys = 10;
    for (let i = 0; i < 12; i++) {
      rt.store.setMeta(
        pendingAdvanceKey("workflow", `wf_stale_orphan_${i}`),
        JSON.stringify({ kind: "workflow", entity_id: `wf_stale_orphan_${i}`, event_type: "task.completed", task_id: "tsk_x", created_at: 1000 + i, updated_at: 1000 + i, attempts: 0, last_error: "" })
      );
    }
    rt.runRuntime._pruneOverflowPendingAdvances();
    assert.equal(rt.runRuntime.listPendingAdvances().filter((e) => e.entity_id?.startsWith("wf_stale_orphan_")).length, 0);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6.3 DAG 四类并发/确认/当前步修改缺陷修复与线性统一回归", async () => {
  const { dir, rt, owner } = await createBasicRuntime("ah-p6-dag-");
  try {
    const a1 = rt.store.createAgent({ id: "dag-1", name: "D1", role: "worker" });
    const a2 = rt.store.createAgent({ id: "dag-2", name: "D2", role: "worker" });
    const a3 = rt.store.createAgent({ id: "dag-3", name: "D3", role: "worker" });
    const c1 = new GatewayClient(rt.url, { token: a1.token });
    const c2 = new GatewayClient(rt.url, { token: a2.token });
    const c3 = new GatewayClient(rt.url, { token: a3.token });

    // 1) 双并行 confirm_after: true（A、B 同时进入 waiting_confirm）-> 确认 A 后仍保持 waiting_confirm 并指向 B
    const dualConfirmRun = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "双并行确认",
      steps: [
        { key: "A", name: "分支A", agents: ["dag-1"], confirm_after: true, depends_on: [] },
        { key: "B", name: "分支B", agents: ["dag-2"], confirm_after: true, depends_on: [] },
        { key: "C", name: "汇聚C", agents: ["dag-3"], depends_on: ["A", "B"] },
      ],
    });
    const tA1 = dualConfirmRun.tasks.find((t) => t.step_index === 0);
    const tB1 = dualConfirmRun.tasks.find((t) => t.step_index === 1);
    const ca1 = await c1.claimTask(tA1.id);
    const cb1 = await c2.claimTask(tB1.id);
    await c1.complete(tA1.id, { summary: "A ok", text: "A ok", claim_token: ca1.task.claim_token });
    await c2.complete(tB1.id, { summary: "B ok", text: "B ok", claim_token: cb1.task.claim_token });

    const beforeConfirmA = (await owner.getWorkflow(dualConfirmRun.workflow_run.id)).run;
    assert.equal(beforeConfirmA.status, "waiting_confirm");
    assert.equal(beforeConfirmA.step_states[0].status, "waiting_confirm");
    assert.equal(beforeConfirmA.step_states[1].status, "waiting_confirm");
    const refA = beforeConfirmA.step_states[0].review_ref;
    const refB = beforeConfirmA.step_states[1].review_ref;
    assert.ok(typeof refA === "string" && refA.length > 0);
    assert.ok(typeof refB === "string" && refB.length > 0);

    // 缺少 stepIndex 或 reviewRef 必须 400
    assert.throws(
      () => rt.workflowService.confirmStep(dualConfirmRun.workflow_run.id, { note: "missing stepIndex", reviewRef: refA }),
      (e) => e.statusCode === 400
    );
    assert.throws(
      () => rt.workflowService.confirmStep(dualConfirmRun.workflow_run.id, { stepIndex: 0, note: "missing reviewRef" }),
      (e) => e.statusCode === 400
    );

    const afterConfirmA = rt.workflowService.confirmStep(dualConfirmRun.workflow_run.id, { stepIndex: 0, reviewRef: refA, note: "approve A" });
    assert.equal(afterConfirmA.workflow_run.status, "waiting_confirm", "确认 A 后 B 仍在等待确认，run.status 绝不能被踩成 running");
    assert.equal(afterConfirmA.workflow_run.current_step_index, 1, "确认 A 后 current_step_index 必须指向 B");
    assert.equal(afterConfirmA.workflow_run.step_states[0].status, "completed");
    assert.equal(afterConfirmA.workflow_run.step_states[1].status, "waiting_confirm");
    assert.equal(afterConfirmA.workflow_run.step_states[2].status, "pending");

    // 重复提交 A 的旧确认必须 409，绝不能误放行 B 或派发 C
    assert.throws(
      () => rt.workflowService.confirmStep(dualConfirmRun.workflow_run.id, { stepIndex: 0, reviewRef: refA, note: "duplicate A" }),
      (e) => e.statusCode === 409
    );
    assert.equal(rt.store.getWorkflowRun(dualConfirmRun.workflow_run.id).step_states[1].status, "waiting_confirm");
    assert.equal(rt.store.listTasks({ run_id: dualConfirmRun.workflow_run.id, step_index: 2 }).length, 0);

    const afterConfirmB = rt.workflowService.confirmStep(dualConfirmRun.workflow_run.id, { stepIndex: 1, reviewRef: refB, note: "approve B" });
    assert.equal(afterConfirmB.workflow_run.status, "running");
    assert.equal(afterConfirmB.tasks.length, 1);
    assert.equal(afterConfirmB.tasks[0].step_index, 2);
    const cc1 = await c3.claimTask(afterConfirmB.tasks[0].id);
    await c3.complete(afterConfirmB.tasks[0].id, { summary: "C ok", text: "C ok", claim_token: cc1.task.claim_token });
    assert.equal(rt.store.getWorkflowRun(dualConfirmRun.workflow_run.id).status, "completed");

    // 2) A 在 waiting_confirm、B 在 paused_error 时确认 A（含显式 stepIndex）-> run.status 保持 paused_error 不掩盖异常
    const mixedRun = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "确认与失败并存",
      steps: [
        { key: "A", name: "分支A", agents: ["dag-1"], confirm_after: true, depends_on: [] },
        { key: "B", name: "分支B", agents: ["dag-2"], depends_on: [] },
        { key: "D", name: "仅依赖A", agents: ["dag-3"], depends_on: ["A"] },
      ],
    });
    const mA = mixedRun.tasks.find((t) => t.step_index === 0);
    const mB = mixedRun.tasks.find((t) => t.step_index === 1);
    const mca = await c1.claimTask(mA.id);
    const mcb = await c2.claimTask(mB.id);
    await c1.complete(mA.id, { summary: "mA ok", text: "mA ok", claim_token: mca.task.claim_token });
    await c2.fail(mB.id, { error: "B exploded", retryable: false, claim_token: mcb.task.claim_token });

    const mixedState = (await owner.getWorkflow(mixedRun.workflow_run.id)).run;
    assert.equal(mixedState.status, "paused_error");
    const mixRefA = mixedState.step_states[0].review_ref;
    assert.ok(typeof mixRefA === "string" && mixRefA.length > 0);

    const afterMixedConfirm = rt.workflowService.confirmStep(mixedRun.workflow_run.id, { stepIndex: 0, reviewRef: mixRefA, note: "pass A" });
    assert.equal(afterMixedConfirm.workflow_run.status, "paused_error", "B 处于 paused_error 时确认 A 绝不能掩盖异常");
    assert.ok(afterMixedConfirm.workflow_run.error_message.includes("B exploded"));
    assert.equal(afterMixedConfirm.workflow_run.step_states[0].status, "completed");
    assert.equal(afterMixedConfirm.workflow_run.step_states[2].status, "running", "仅依赖 A 的下游 D 应正常就绪派单");
    rt.workflowService.cancelRun(mixedRun.workflow_run.id, { reason: "cleanup" });

    // 3) DAG 禁止任意跨步打回（sendBackStep 已移除，修改已完成且下游在跑的 A 必须拒绝且不影响 D）；修改当前待确认步 B 严格隔离不干扰 A/D
    const sbDag = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "DAG 禁止跨步退回与分支隔离修改",
      steps: [
        { key: "A", name: "Step A", agents: ["dag-1"], depends_on: [] },
        { key: "B", name: "Step B", agents: ["dag-2"], confirm_after: true, depends_on: [] },
        { key: "D", name: "Step D", agents: ["dag-3"], depends_on: ["A"] },
        { key: "E", name: "Step E", agents: ["dag-3"], depends_on: ["B"] },
      ],
    });
    const sA = sbDag.tasks.find((t) => t.step_index === 0);
    const sB = sbDag.tasks.find((t) => t.step_index === 1);
    const saClaim = await c1.claimTask(sA.id);
    const sbClaim = await c2.claimTask(sB.id);
    await c1.complete(sA.id, { summary: "A1", text: "A1", claim_token: saClaim.task.claim_token });
    const dTaskRound1 = rt.store.listTasks({ run_id: sbDag.workflow_run.id, step_index: 2 })[0];
    assert.ok(dTaskRound1, "A 完成后应已派发下游 D");
    const dClaim = await c3.claimTask(dTaskRound1.id);
    assert.equal(rt.store.getTask(dTaskRound1.id).state, "working");

    // B 完成进入 waiting_confirm
    await c2.complete(sB.id, { summary: "B wait", text: "B wait", claim_token: sbClaim.task.claim_token });
    const sbView = (await owner.getWorkflow(sbDag.workflow_run.id)).run;
    assert.equal(sbView.status, "waiting_confirm");
    const sbRefB = sbView.step_states[1].review_ref;
    assert.ok(typeof sbRefB === "string" && sbRefB.length > 0);
    assert.equal(rt.workflowService.sendBackStep, undefined, "服务层不得再保留任意步 sendBackStep");

    // 尝试修改已完成且下游 D 在途的 A 必须拒绝，且 D 保持 working
    assert.throws(
      () => rt.workflowService.reviseStep(sbDag.workflow_run.id, { stepIndex: 0, reviewRef: sbRefB, feedback: "redo A" }),
      (e) => e.statusCode === 409 || e.statusCode === 400
    );
    assert.equal(rt.store.getTask(dTaskRound1.id).state, "working", "拒绝修改 A 后在途 D 必须保持 working");

    // 修改当前待确认分支 B，不得影响 A、D 或 E
    const revB = rt.workflowService.reviseStep(sbDag.workflow_run.id, {
      stepIndex: 1,
      reviewRef: sbRefB,
      feedback: "refine B only",
    });
    assert.equal(revB.workflow_run.step_states[0].status, "completed");
    assert.equal(revB.workflow_run.step_states[1].round, 2);
    assert.equal(revB.workflow_run.step_states[2].status, "running");
    assert.equal(revB.workflow_run.step_states[3].status, "pending");
    assert.equal(rt.store.getTask(dTaskRound1.id).state, "working", "修改 B 不得取消并行分支 D");

    // 取消整条流程后，迟到的 D 任务回执不得污染状态
    rt.workflowService.cancelRun(sbDag.workflow_run.id, { reason: "cleanup" });
    assert.equal(rt.store.getTask(dTaskRound1.id).state, "canceled", "取消流程后在途 D 任务必须被级联取消");
    await assert.rejects(
      () => c3.complete(dTaskRound1.id, { summary: "late D", text: "late D", claim_token: dClaim.task.claim_token }),
      (e) => e.status === 409
    );

    // 4) 线性流程统一走共享依赖图，steps JSON 不注入 depends_on，confirm/revise/gate/cancel 兼容
    const linRun = rt.workflowService.startRun({
      fromNode: "owner",
      actor: { kind: "owner", id: "owner" },
      goalText: "线性流程兼容性",
      steps: [
        { key: "l1", name: "L1", agents: ["dag-1"], confirm_after: true },
        { key: "l2", name: "L2", agents: ["dag-2"], gate: true },
        { key: "l3", name: "L3", agents: ["dag-3"] },
      ],
    });
    assert.equal(linRun.workflow_run.steps[0].depends_on, undefined, "线性流程持久化 steps 不得注入 depends_on");
    assert.equal(linRun.workflow_run.steps[1].depends_on, undefined);
    const l1Task = linRun.tasks[0];
    const cl1 = await c1.claimTask(l1Task.id);
    await c1.complete(l1Task.id, { summary: "l1", text: "l1", claim_token: cl1.task.claim_token });
    const linView1 = (await owner.getWorkflow(linRun.workflow_run.id)).run;
    assert.equal(linView1.status, "waiting_confirm");
    const refL1 = linView1.step_states[0].review_ref;
    const revLin = rt.workflowService.reviseStep(linRun.workflow_run.id, { stepIndex: 0, reviewRef: refL1, feedback: "fix l1" });
    const cl1b = await c1.claimTask(revLin.tasks[0].id);
    await c1.complete(revLin.tasks[0].id, { summary: "l1 fixed", text: "l1 fixed", claim_token: cl1b.task.claim_token });
    assert.throws(
      () => rt.workflowService.confirmStep(linRun.workflow_run.id, { stepIndex: 0, reviewRef: refL1, note: "stale ref" }),
      (e) => e.statusCode === 409
    );
    const refL1b = (await owner.getWorkflow(linRun.workflow_run.id)).run.step_states[0].review_ref;
    const confLin = rt.workflowService.confirmStep(linRun.workflow_run.id, { stepIndex: 0, reviewRef: refL1b, note: "go l2" });
    const cl2 = await c2.claimTask(confLin.tasks[0].id);
    await c2.complete(confLin.tasks[0].id, { summary: "stop", text: "done", flow_action: "stop", claim_token: cl2.task.claim_token });
    const finishedLin = rt.store.getWorkflowRun(linRun.workflow_run.id);
    assert.equal(finishedLin.status, "completed");
    assert.equal(finishedLin.step_states[2].status, "skipped");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6.4 ScheduleService 统一 tick() / tickAsync() 对齐回归：冷却、重叠、耗尽推进与坏行隔离", async () => {
  const { dir, rt } = await createBasicRuntime("ah-p6-sched-");
  try {
    rt.store.createAgent({ id: "sched-w1", name: "SW1", role: "worker" });
    rt.store.createAgent({ id: "sched-broken", name: "SBroken", role: "worker", metadata: { command_error: "bad cli" } });

    const t0 = 1_700_000_000_000;
    // 1) 同步 hub 定时 + 异步 HTTP check hub 定时 + 坏行（command_error）
    rt.schedules.upsertHubSchedule("sync-good", {
      name: "同步正常",
      every: "1h",
      task_template: { input_text: "sync job", steps: [{ name: "S1", agents: ["sched-w1"] }] },
    }, { now: t0 });
    rt.schedules.upsertHubSchedule("sync-bad", {
      name: "同步坏行",
      every: "1h",
      task_template: { input_text: "bad sync", steps: [{ name: "S1", agents: ["sched-broken"] }] },
    }, { now: t0 });
    rt.schedules.upsertHubSchedule("async-good", {
      name: "异步正常",
      every: "1h",
      task_template: {
        input_text: "async job",
        steps: [{ name: "S1", agents: ["sched-w1"] }],
        check: { type: "http", url: "https://api.example.com/feed", method: "GET", pick: "items[0]", dedup_key: "id", inject_fields: ["title"] },
      },
    }, { now: t0 });
    rt.schedules.upsertHubSchedule("async-bad", {
      name: "异步坏行",
      every: "1h",
      task_template: {
        input_text: "bad async",
        steps: [{ name: "S1", agents: ["sched-broken"] }],
        check: { type: "http", url: "https://api.example.com/feed", method: "GET", pick: "items[0]", dedup_key: "id", inject_fields: ["title"] },
      },
    }, { now: t0 });

    const dueTime = t0 + 3600_000 + 1000;
    const tick1 = rt.schedules.tick(dueTime);
    assert.equal(tick1.dispatched.length, 1, "同步坏行不得阻断同步好行派发");
    assert.equal(tick1.dispatched[0].id, "sync-good");
    assert.equal(tick1.failed.length, 1);
    assert.equal(tick1.failed[0].id, "sync-bad");

    // 60s 内再次 tick：sync-bad 命中 failure_cooldown；把 sync-good 改回到期窗口验证 overlap_skipped
    rt.store.upsertSchedule({ id: "sync-good", agent_id: "__hub__", next_run_at: dueTime }, { eventType: null });
    const tickCooldown = rt.schedules.tick(dueTime + 10_000);
    assert.ok(tickCooldown.skipped.some((s) => s.id === "sync-bad" && s.reason === "failure_cooldown"));
    assert.ok(tickCooldown.skipped.some((s) => s.id === "sync-good" && s.reason === "overlap_skipped"));

    // 验证 tickAsync 与 tick 对齐：冷却、失败耗尽推进 next_run_at、坏行隔离
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      text: async () => JSON.stringify({ items: [{ id: "item-1", title: "News" }] }),
    });
    const mockLookup = async () => [{ address: "93.184.216.34", family: 4 }];

    const async1 = await rt.schedules.tickAsync(dueTime, { fetchFn: mockFetch, lookupFn: mockLookup });
    assert.equal(async1.dispatched.length, 1, "异步坏行不得阻断异步好行派发");
    assert.equal(async1.dispatched[0].id, "async-good");
    assert.equal(async1.failed.length, 1);
    assert.equal(async1.failed[0].id, "async-bad");
    assert.equal(async1.failed[0].attempts, 1);

    // 60s 内再次 tickAsync：async-bad 命中 failure_cooldown
    const asyncCooldown = await rt.schedules.tickAsync(dueTime + 5_000, { fetchFn: mockFetch, lookupFn: mockLookup });
    assert.ok(asyncCooldown.skipped.some((s) => s.id === "async-bad" && s.reason === "failure_cooldown"));

    // 超过冷却期再失败 2 次（共 3 次），sync-bad 与 async-bad 均应 exhausted 并推进 next_run_at
    rt.schedules.tick(dueTime + 65_000);
    const tickExhaust = rt.schedules.tick(dueTime + 130_000);
    assert.equal(tickExhaust.failed.find((f) => f.id === "sync-bad")?.exhausted, true);
    assert.ok(rt.store.getSchedule("__hub__", "sync-bad").next_run_at > dueTime + 130_000);

    await rt.schedules.tickAsync(dueTime + 65_000, { fetchFn: mockFetch, lookupFn: mockLookup });
    const asyncExhaust = await rt.schedules.tickAsync(dueTime + 130_000, { fetchFn: mockFetch, lookupFn: mockLookup });
    assert.equal(asyncExhaust.failed.find((f) => f.id === "async-bad")?.exhausted, true);
    assert.ok(rt.store.getSchedule("__hub__", "async-bad").next_run_at > dueTime + 130_000);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6.5 对抗审查回归（并行 DAG 多事件队列不丢事件、beforeCommit 异常绝不回滚完成任务、hub:cron 脱敏、4xx 即刻暂停与严格 stepIndex/reviewRef 校验）", async () => {
  const { dir, rt, owner } = await createBasicRuntime("ah-p6-reg-");
  try {
    rt.store.createAgent({ id: "reg-a", name: "RegA", role: "worker", platform: "generic" });
    rt.store.createAgent({ id: "reg-b", name: "RegB", role: "worker", platform: "generic" });
    rt.store.createAgent({ id: "reg-c", name: "RegC", role: "worker", platform: "generic" });
    rt.store.createAgent({
      id: "reg-bad",
      name: "RegBad",
      role: "worker",
      platform: "generic",
      metadata: { command_error: "secret /Users/jarod/private/bin missing" },
    });

    // 1) P1-1: 同一 DAG 两条并行步 A/B 连续完成，A 首次推进崩溃后 B 正常完成 -> Outbox 队列必须完整重放 A+B 并立刻派发 C，绝不丢失 A
    const dag1 = rt.workflowService.startRun({
      goalText: "parallel outbox queue",
      steps: [
        { key: "A", name: "A", agents: ["reg-a"], depends_on: [] },
        { key: "B", name: "B", agents: ["reg-b"], depends_on: [] },
        { key: "C", name: "C", agents: ["reg-c"], depends_on: ["A", "B"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tA1 = dag1.tasks.find((t) => t.to_agent_id === "reg-a");
    const tB1 = dag1.tasks.find((t) => t.to_agent_id === "reg-b");
    const origHook = rt.workflowService.handleTaskHook.bind(rt.workflowService);
    let failOnceForA = true;
    rt.workflowService.handleTaskHook = (ev, payload, opts) => {
      if (failOnceForA && payload?.id === tA1.id) {
        failOnceForA = false;
        throw new Error("simulated crash on A");
      }
      return origHook(ev, payload, opts);
    };
    try {
      const cA1 = rt.taskService.claimTaskById(tA1.id, { claimant: "reg-a" });
      rt.taskService.complete(tA1.id, { actorId: "reg-a", claimToken: cA1.claim_token, summary: "a ok", text: "a ok" });
      assert.equal(rt.runRuntime.listPendingAdvances().length, 1, "A 崩溃后 Outbox 应保留 A 事件");

      const cB1 = rt.taskService.claimTaskById(tB1.id, { claimant: "reg-b" });
      rt.taskService.complete(tB1.id, { actorId: "reg-b", claimToken: cB1.claim_token, summary: "b ok", text: "b ok" });
    } finally {
      rt.workflowService.handleTaskHook = origHook;
    }
    const runAfterAB = rt.store.getWorkflowRun(dag1.workflow_run.id);
    assert.equal(runAfterAB.step_states[0].status, "completed", "队列重放不得丢失先完成但首次崩溃的 A");
    assert.equal(runAfterAB.step_states[1].status, "completed");
    assert.equal(runAfterAB.step_states[2].status, "running", "无需等待 60s reconcileRunningRuns，C 必须立刻派发");
    assert.equal(runAfterAB.step_states[2].task_ids.length, 1);
    assert.equal(rt.runRuntime.listPendingAdvances().length, 0);

    // 1b) 两次连续崩溃（A 和 B 均未即时推进），仅靠 runRuntime.reconcilePendingAdvances()（绝不调 reconcileRunningRuns）即完整收敛至派发 C
    const dag2 = rt.workflowService.startRun({
      goalText: "both crash then reconcile only",
      steps: [
        { key: "A", name: "A", agents: ["reg-a"], depends_on: [] },
        { key: "B", name: "B", agents: ["reg-b"], depends_on: [] },
        { key: "C", name: "C", agents: ["reg-c"], depends_on: ["A", "B"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tA2 = dag2.tasks.find((t) => t.to_agent_id === "reg-a");
    const tB2 = dag2.tasks.find((t) => t.to_agent_id === "reg-b");
    rt.workflowService.handleTaskHook = () => {
      throw new Error("simulated double crash");
    };
    try {
      const cA2 = rt.taskService.claimTaskById(tA2.id, { claimant: "reg-a" });
      rt.taskService.complete(tA2.id, { actorId: "reg-a", claimToken: cA2.claim_token, summary: "a2", text: "a2" });
      const cB2 = rt.taskService.claimTaskById(tB2.id, { claimant: "reg-b" });
      rt.taskService.complete(tB2.id, { actorId: "reg-b", claimToken: cB2.claim_token, summary: "b2", text: "b2" });
    } finally {
      rt.workflowService.handleTaskHook = origHook;
    }
    const pending2 = rt.runRuntime.listPendingAdvances().find((e) => e.entity_id === dag2.workflow_run.id);
    assert.equal(pending2?.events?.length, 2, "Outbox 应保存 A 和 B 两条待重放事件");
    const rec2 = rt.runRuntime.reconcilePendingAdvances();
    assert.equal(rec2.advanced, 1);
    const run2After = rt.store.getWorkflowRun(dag2.workflow_run.id);
    assert.equal(run2After.step_states[0].status, "completed");
    assert.equal(run2After.step_states[1].status, "completed");
    assert.equal(run2After.step_states[2].status, "running", "仅凭 reconcilePendingAdvances 即可完整推进 C");

    // 2) P2-1: recordPendingAdvanceInTx 抛异常时，SAVEPOINT 隔离故障，complete() 仍成功提交绝不回滚已完成任务
    const lin = rt.workflowService.startRun({
      goalText: "beforeCommit throw isolation",
      steps: [
        { key: "s1", name: "S1", agents: ["reg-a"] },
        { key: "s2", name: "S2", agents: ["reg-b"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tS1 = lin.tasks[0];
    const origRecord = rt.runRuntime.recordPendingAdvanceInTx.bind(rt.runRuntime);
    rt.runRuntime.recordPendingAdvanceInTx = () => {
      throw new Error("injected beforeCommit boom");
    };
    try {
      const cS1 = rt.taskService.claimTaskById(tS1.id, { claimant: "reg-a" });
      const done = rt.taskService.complete(tS1.id, { actorId: "reg-a", claimToken: cS1.claim_token, summary: "preserved", text: "must not rollback" });
      assert.equal(done.state, "completed", "beforeCommit 异常绝不得回滚已完成的任务");
    } finally {
      rt.runRuntime.recordPendingAdvanceInTx = origRecord;
    }
    assert.equal(rt.store.getTask(tS1.id).state, "completed");
    assert.equal(rt.store.getTask(tS1.id).receipt.text, "must not rollback");
    assert.equal(rt.store.getWorkflowRun(lin.workflow_run.id).step_states[1].status, "running", "降级直推后 S2 仍正常推进");

    // 3) P2-2: hub:cron 无 actor 时 command_error 必须脱敏，不泄露本机敏感路径
    assert.throws(
      () =>
        rt.taskService.dispatchTasks({
          fromNode: "hub:cron",
          to: "reg-bad",
          title: "cron leak test",
          inputText: "hi",
          actor: null,
        }),
      (err) =>
        err?.statusCode === 400 &&
        err?.code === "agent_command_invalid" &&
        !String(err?.message || "").includes("/Users/jarod/private/bin")
    );

    // 4) P2-3: 下游确定性 4xx 错误（如 step 2 目标暂停）必须立刻将 run 置为 paused_error，不得拖延 5 分钟
    const pauseFast = rt.workflowService.startRun({
      goalText: "immediate 4xx pause",
      steps: [
        { key: "s1", name: "S1", agents: ["reg-a"] },
        { key: "s2", name: "S2", agents: ["reg-b"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    rt.store.updateAgent("reg-b", { enabled: false });
    const tPF = pauseFast.tasks[0];
    const cPF = rt.taskService.claimTaskById(tPF.id, { claimant: "reg-a" });
    rt.taskService.complete(tPF.id, { actorId: "reg-a", claimToken: cPF.claim_token, summary: "s1 ok", text: "s1 ok" });
    const pfRun = rt.store.getWorkflowRun(pauseFast.workflow_run.id);
    assert.equal(pfRun.status, "paused_error", "确定性 409 agent_paused 必须立刻置 paused_error，不得滞留 Outbox");
    assert.equal(rt.runRuntime.listPendingAdvances().some((e) => e.entity_id === pauseFast.workflow_run.id), false);
    rt.store.updateAgent("reg-b", { enabled: true });

    // 5) P3-1: confirmStep 严格校验 stepIndex 与 reviewRef，拒绝 true / " " / [] 及缺失或过期 ref
    const cfRun = rt.workflowService.startRun({
      goalText: "strict stepIndex",
      steps: [
        { key: "s1", name: "S1", agents: ["reg-a"], confirm_after: true },
        { key: "s2", name: "S2", agents: ["reg-b"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tCF = cfRun.tasks[0];
    const cCF = rt.taskService.claimTaskById(tCF.id, { claimant: "reg-a" });
    rt.taskService.complete(tCF.id, { actorId: "reg-a", claimToken: cCF.claim_token, summary: "ready", text: "ready" });
    const cfRef = (await owner.getWorkflow(cfRun.workflow_run.id)).run.step_states[0].review_ref;
    assert.ok(typeof cfRef === "string" && cfRef.length > 0);
    for (const badIdx of [true, false, " ", [], {}]) {
      assert.throws(
        () => rt.workflowService.confirmStep(cfRun.workflow_run.id, { stepIndex: badIdx, reviewRef: cfRef }),
        (err) => err?.statusCode === 400 && err?.code === "invalid_step_index",
        `非法 stepIndex (${JSON.stringify(badIdx)}) 必须返回 400 invalid_step_index`
      );
    }
    for (const badRef of [undefined, "", "   ", 123, []]) {
      assert.throws(
        () => rt.workflowService.confirmStep(cfRun.workflow_run.id, { stepIndex: 0, reviewRef: badRef }),
        (err) => err?.statusCode === 400,
        `非法 reviewRef (${JSON.stringify(badRef)}) 必须返回 400`
      );
    }
    assert.throws(
      () => rt.workflowService.confirmStep(cfRun.workflow_run.id, { stepIndex: 0, reviewRef: "stale_wrong_ref" }),
      (err) => err?.statusCode === 409
    );

    // 6) P2-1: drainByKey 同步重入保护（外层未删事件不被内层重复重放，且新事件在外层有界循环内继续排空）
    const seenReentryEvents = [];
    let nestedDrainResult = null;
    const reentryKey = "pending_advance:reentry_test:ent_1";
    rt.runRuntime.registerPlanner("reentry_test", (rec) => {
      seenReentryEvents.push(rec.task_id);
      if (rec.task_id === "ev_1") {
        // 模拟规划器执行期间触发同实体新事件并同步重入 drainByKey
        rt.store.setMeta(
          reentryKey,
          JSON.stringify({
            kind: "reentry_test",
            entity_id: "ent_1",
            event_type: "task.canceled",
            task_id: "ev_2",
            events: [
              { event_type: "task.completed", task_id: "ev_1", created_at: Date.now() },
              { event_type: "task.canceled", task_id: "ev_2", created_at: Date.now() },
            ],
            attempts: 0,
          })
        );
        nestedDrainResult = rt.runRuntime.drainByKey(reentryKey);
      }
    });
    rt.store.setMeta(
      reentryKey,
      JSON.stringify({
        kind: "reentry_test",
        entity_id: "ent_1",
        event_type: "task.completed",
        task_id: "ev_1",
        events: [{ event_type: "task.completed", task_id: "ev_1", created_at: Date.now() }],
        attempts: 0,
      })
    );
    const outerDrainResult = rt.runRuntime.drainByKey(reentryKey);
    assert.equal(nestedDrainResult?.skipped, "reentrant", "同 key 同步重入必须跳过而不重复重放外层事件");
    assert.equal(outerDrainResult.ok, true);
    assert.deepEqual(seenReentryEvents, ["ev_1", "ev_2"], "外层有界循环应紧接着按序排空重入期间产生的新事件且不重复 ev_1");
    assert.equal(rt.store.getMeta(reentryKey, null), null, "排空后 meta 记录应彻底清除");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
