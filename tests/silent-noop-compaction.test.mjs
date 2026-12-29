// 定时任务静默空跑折叠/回收（silent noop compaction）测试集

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

function makeTempDir(prefix = "a2a-noop-compact-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function dbCounts(store) {
  return {
    tasks: Number(store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get().c),
    workflow_runs: Number(store.db.prepare("SELECT COUNT(*) AS c FROM workflow_runs").get().c),
    messages: Number(store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c),
    tasks_fts: Number(store.db.prepare("SELECT COUNT(*) AS c FROM tasks_fts").get().c),
    messages_fts: Number(store.db.prepare("SELECT COUNT(*) AS c FROM messages_fts").get().c),
  };
}

function registerScriptWorker(store, { deviceId = "mba", workerKey = "wechat-watch", name = "微信监控" } = {}) {
  const devReg = store.upsertDevice({ id: deviceId, name: "MacBook Air", platform: "darwin", issueToken: true });
  const agReg = store.createAgent({
    id: `${deviceId}--${workerKey}`,
    kind: "device-worker",
    device_id: deviceId,
    worker_key: workerKey,
    name,
    role: "worker",
    platform: "script",
    metadata: { worker_kind: "script", output_mode: "json" },
    enabled: true,
    issueToken: false,
  });
  return { ...agReg, device: devReg.device, token: devReg.token };
}

async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return fn();
}

test("自动 hub_cron 单步 Script Worker + notify_mode=receipt：urgency=none 折叠为空跑且无 FTS 残留，urgency=high 保留并推送且后续空跑恢复 last_task_id", async () => {
  const dir = makeTempDir();
  const ownerToken = "ah_noop_owner_1";
  const sentAlerts = [];
  const emittedEvents = [];

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_NOTIFY_ON: "action",
      AH_BARK_URL: "https://bark.example.test/push",
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    sentAlerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };
  const origEmit = rt.store.emitChange.bind(rt.store);
  rt.store.emitChange = (ev) => {
    emittedEvents.push(ev);
    return origEmit(ev);
  };

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerReg = registerScriptWorker(rt.store);
    const worker = new GatewayClient(rt.url, { token: workerReg.token });
    const agentId = workerReg.agent.id;

    await owner.post("/api/v1/schedules", {
      id: "wx-checkin",
      name: "群签到监控",
      driver: "hub",
      every: "2m",
      task_template: {
        to: agentId,
        input_text: "检查群消息是否包含签到",
        notify_mode: "receipt",
      },
    });

    // 1) 首次自动 cron 空跑 -> 折叠为 noop tick，0 条 tasks/workflow_runs/messages/FTS 残留
    const t0 = Date.now() + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "wx-checkin", agent_id: "__hub__", next_run_at: t0 - 1000, now: t0 - 2000 },
      { eventType: null }
    );
    const tick1 = rt.schedules.tick(t0);
    assert.equal(tick1.dispatched.length, 1);
    const noopTaskId1 = tick1.dispatched[0].task_ids[0];
    const noopRunId1 = rt.store.getTask(noopTaskId1).run_id;

    await worker.claimTask(noopTaskId1);
    await worker.complete(noopTaskId1, {
      summary: JSON.stringify({ matched: false, reason: "no_match", notify: { urgency: "none" } }),
      data: { matched: false, reason: "no_match", notify: { urgency: "none" } },
    });

    assert.deepEqual(dbCounts(rt.store), {
      tasks: 0,
      workflow_runs: 0,
      messages: 0,
      tasks_fts: 0,
      messages_fts: 0,
    });
    assert.equal(sentAlerts.length, 0);
    assert.equal(
      emittedEvents.some((e) => e.type === "workflow.completed" && e.runId === noopRunId1),
      false,
      "折叠后的空跑不得广播已删除 runId 的 workflow.completed"
    );
    const compactEvt = emittedEvents.find(
      (e) => e.type === "schedule.ticked" && e.scheduleId === "wx-checkin" && e.compacted === true
    );
    assert.ok(compactEvt, "折叠后应广播 schedule.ticked (compacted: true)");
    assert.equal(compactEvt.outcome, "noop");

    const listed1 = rt.schedules.listWithStatus(null, t0 + 1000).find((s) => s.id === "wx-checkin");
    assert.equal(listed1.health, "healthy");
    assert.equal(listed1.missed, false);
    assert.equal(listed1.last_task_id, null);
    assert.equal(listed1.last_run_at, null);
    assert.equal(listed1.last_outcome, "noop");
    assert.ok(listed1.last_tick_at > 0);
    assert.equal(listed1.recent_runs.length, 1);
    assert.equal(listed1.recent_runs[0].state, "noop");
    assert.equal(listed1.recent_runs[0].summary, "no_match");
    assert.equal(typeof listed1.recent_runs[0].duration_ms, "number");

    // 2) 命中 high -> 正常保留并推送外部通知
    const t1 = t0 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "wx-checkin", agent_id: "__hub__", next_run_at: t1 - 1000, now: t1 - 2000 },
      { eventType: null }
    );
    const tick2 = rt.schedules.tick(t1);
    assert.equal(tick2.dispatched.length, 1);
    const highTaskId = tick2.dispatched[0].task_ids[0];
    const highRunId = rt.store.getTask(highTaskId).run_id;

    await worker.claimTask(highTaskId);
    await worker.complete(highTaskId, {
      summary: "群里发了签到",
      data: {
        matched: true,
        notify: { urgency: "high", title: "签到提醒", body: "班长：请大家立即签到" },
      },
    });
    await waitFor(() => sentAlerts.length === 1);
    assert.equal(sentAlerts.length, 1);
    assert.equal(sentAlerts[0].title, "签到提醒");
    assert.ok(rt.store.getTask(highTaskId));
    assert.ok(rt.store.getWorkflowRun(highRunId));
    const countsAfterHigh = dbCounts(rt.store);
    assert.equal(countsAfterHigh.tasks, 1);
    assert.equal(countsAfterHigh.workflow_runs, 1);

    // 3) 连续再空跑 25 次 -> DB 行数不膨胀，recent_ticks 最多 20 条，last_task_id 始终指向 highTaskId 无悬空
    for (let i = 1; i <= 25; i += 1) {
      const ti = t1 + i * 3 * 60_000;
      rt.store.upsertSchedule(
        { id: "wx-checkin", agent_id: "__hub__", next_run_at: ti - 1000, now: ti - 2000 },
        { eventType: null }
      );
      const tk = rt.schedules.tick(ti);
      assert.equal(tk.dispatched.length, 1);
      const tid = tk.dispatched[0].task_ids[0];
      await worker.claimTask(tid);
      await worker.complete(tid, {
        summary: "无新签到",
        data: { matched: false, reason: `check_${i}`, notify: { urgency: "none" } },
      });
    }

    assert.deepEqual(dbCounts(rt.store), countsAfterHigh, "25 次空跑后数据库与 FTS 行数不得增长");
    const rawSch = rt.store.getSchedule("__hub__", "wx-checkin");
    assert.equal(rawSch.recent_ticks.length, 20, "recent_ticks 应上限保留最近 20 条");
    assert.equal(rawSch.last_task_id, highTaskId, "last_task_id 应恢复指向最后一次实质任务，不得悬空");
    const highRun = rt.store.getWorkflowRun(highRunId);
    const highTask = rt.store.getTask(highTaskId);
    assert.ok(
      rawSch.last_run_at === highRun.created_at || rawSch.last_run_at === highTask.created_at,
      `last_run_at 应恢复指向最后一次实质运行 (got ${rawSch.last_run_at}, run=${highRun.created_at}, task=${highTask.created_at})`
    );
    assert.equal(rawSch.last_outcome, "noop");

    const listedAfter = rt.schedules.listWithStatus(null, t1 + 25 * 3 * 60_000 + 1000).find((s) => s.id === "wx-checkin");
    assert.equal(listedAfter.health, "healthy");
    assert.equal(listedAfter.missed, false);
    assert.equal(listedAfter.last_run?.run_id || listedAfter.last_run?.id, highRunId);
    assert.equal(listedAfter.last_run?.state, "completed", "连续 25 次空跑后 last_run 仍须保留上次实质命中");
    assert.equal(listedAfter.recent_runs.length, 10);
    assert.ok(
      listedAfter.recent_runs.some((r) => (r.run_id || r.id) === highRunId && r.state === "completed"),
      "recent_runs 应为最近实质运行保留名额，不被连续空跑挤出"
    );
    assert.equal(listedAfter.recent_runs.filter((r) => r.state === "noop").length, 9);
    assert.equal(sentAlerts.length, 1);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("自动 hub_cron 2 步 gate_rule (on_false=stop)：未通过折叠且不派发 Step 2，通过则流转 Step 2 并保留", async () => {
  const dir = makeTempDir();
  const ownerToken = "ah_noop_owner_2";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerReg = registerScriptWorker(rt.store);
    const worker = new GatewayClient(rt.url, { token: workerReg.token });
    const aiReg = await owner.post("/api/v1/agents", { id: "ai-analyst", name: "AI研判", role: "worker", platform: "generic-http" });
    const ai = new GatewayClient(rt.url, { token: aiReg.token });

    await owner.post("/api/v1/schedules", {
      id: "two-step-gate",
      name: "两步门控轮询",
      driver: "hub",
      every: "2m",
      task_template: {
        input_text: "先检查再研判",
        notify_mode: "receipt",
        steps: [
          {
            name: "快速检查",
            agents: [workerReg.agent.id],
            gate_rule: { source: "data", field: "matched", op: "eq", value: true, on_false: "stop" },
          },
          {
            name: "AI深度研判",
            agents: ["ai-analyst"],
            instruction: "分析命中内容",
          },
        ],
      },
    });

    // 1) Step 1 未通过 -> 早停折叠，不派发 Step 2，无 DB/FTS 残留
    const t0 = Date.now() + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "two-step-gate", agent_id: "__hub__", next_run_at: t0 - 1000, now: t0 - 2000 },
      { eventType: null }
    );
    const tk1 = rt.schedules.tick(t0);
    const s1TaskId = tk1.dispatched[0].task_ids[0];
    await worker.claimTask(s1TaskId);
    await worker.complete(s1TaskId, { summary: "无新消息", data: { matched: false } });

    assert.deepEqual(dbCounts(rt.store), {
      tasks: 0,
      workflow_runs: 0,
      messages: 0,
      tasks_fts: 0,
      messages_fts: 0,
    });
    assert.equal((await ai.inboxAgent("ai-analyst", { state: "submitted" })).tasks.length, 0);
    const sch1 = rt.schedules.listWithStatus(null, t0 + 1000).find((s) => s.id === "two-step-gate");
    assert.equal(sch1.health, "healthy");
    assert.equal(sch1.recent_runs[0].state, "noop");
    assert.match(sch1.recent_runs[0].summary, /确定性门控未触发后续步骤/);

    // 2) Step 1 通过 -> 正常流转 Step 2，即使 Step 2 返回 urgency=none 也因产生后续实质处理而不折叠
    const t1 = t0 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "two-step-gate", agent_id: "__hub__", next_run_at: t1 - 1000, now: t1 - 2000 },
      { eventType: null }
    );
    const tk2 = rt.schedules.tick(t1);
    const s1TaskId2 = tk2.dispatched[0].task_ids[0];
    const runId2 = rt.store.getTask(s1TaskId2).run_id;
    await worker.claimTask(s1TaskId2);
    await worker.complete(s1TaskId2, { summary: "发现疑似签到", data: { matched: true } });

    const aiInbox = (await ai.inboxAgent("ai-analyst", { state: "submitted" })).tasks;
    assert.equal(aiInbox.length, 1);
    await ai.claimTask(aiInbox[0].id);
    await ai.complete(aiInbox[0].id, {
      summary: "确认只是闲聊，无需推送",
      data: { notify: { urgency: "none" } },
    });

    assert.ok(rt.store.getWorkflowRun(runId2), "进入 Step 2 实质处理后的运行不得折叠删除");
    assert.equal(dbCounts(rt.store).tasks, 2);
    assert.equal(dbCounts(rt.store).workflow_runs, 1);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("自动 hub_cron notify_mode=rule 未命中折叠、缺少 notify 的 receipt 不误删、hub_event 空跑折叠并立即接力排队事件", async () => {
  const dir = makeTempDir();
  const ownerToken = "ah_noop_owner_3";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerReg = registerScriptWorker(rt.store);
    const worker = new GatewayClient(rt.url, { token: workerReg.token });
    const agentId = workerReg.agent.id;

    // A) notify_mode=rule 未命中 -> 折叠
    await owner.post("/api/v1/schedules", {
      id: "rule-watch",
      name: "规则轮询",
      driver: "hub",
      every: "2m",
      task_template: {
        to: agentId,
        input_text: "规则检查",
        notify_mode: "rule",
        notify_rule: { source: "data", field: "matched", op: "eq", value: true },
      },
    });
    const t0 = Date.now() + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "rule-watch", agent_id: "__hub__", next_run_at: t0 - 1000, now: t0 - 2000 },
      { eventType: null }
    );
    const ruleTick = rt.schedules.tick(t0);
    const ruleTaskId = ruleTick.dispatched[0].task_ids[0];
    await worker.claimTask(ruleTaskId);
    await worker.complete(ruleTaskId, { summary: "未命中关键词", data: { matched: false } });
    assert.deepEqual(dbCounts(rt.store), {
      tasks: 0,
      workflow_runs: 0,
      messages: 0,
      tasks_fts: 0,
      messages_fts: 0,
    });

    // B) notify_mode=receipt 但完全未返回 notify 字段（no_receipt_notify）-> 宁漏勿误，保留
    await owner.post("/api/v1/schedules", {
      id: "receipt-missing-notify",
      name: "缺少notify字段",
      driver: "hub",
      every: "2m",
      task_template: {
        to: agentId,
        input_text: "检查",
        notify_mode: "receipt",
      },
    });
    const t1 = t0 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "receipt-missing-notify", agent_id: "__hub__", next_run_at: t1 - 1000, now: t1 - 2000 },
      { eventType: null }
    );
    const missTick = rt.schedules.tick(t1);
    const missTaskId = missTick.dispatched[0].task_ids[0];
    await worker.claimTask(missTaskId);
    await worker.complete(missTaskId, { summary: "输出缺少notify字段", data: { foo: "bar" } });
    assert.ok(rt.store.getTask(missTaskId), "缺少 notify 字段的回执不得被误判为空跑删除");

    // C) hub_event 空跑折叠，且立即接力 pending_hooks 中排队的下一条事件
    const evSch = await owner.post("/api/v1/schedules", {
      id: "evt-quiet",
      name: "事件静默检查",
      task_template: {
        trigger: { type: "event", debounce_sec: 0 },
        to: agentId,
        input_text: "处理事件",
        notify_mode: "receipt",
      },
    });
    const hookTok = evSch.hook.token;
    const f1 = await owner.fireEventHook("evt-quiet", hookTok, { key: "k1", payload: { n: 1 } });
    const f2 = await owner.fireEventHook("evt-quiet", hookTok, { key: "k2", payload: { n: 2 } });
    assert.equal(f1.status, "fired");
    assert.equal(f2.status, "queued_overlap");
    const evTask1 = f1.task_ids[0];
    await worker.claimTask(evTask1);
    await worker.complete(evTask1, { summary: "无需通知", data: { notify: { urgency: "none" } } });

    assert.equal(rt.store.getTask(evTask1), null, "hub_event 静默空跑应折叠回收");
    const drained = await waitFor(() =>
      rt.store.listTasks({ to_agent_id: agentId, state: "submitted" }).some((t) => t.schedule_id === "evt-quiet")
    );
    assert.equal(drained, true, "hub_event 空跑折叠后应仍通过 schedule.ticked(compacted) 立即接力排队事件");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("手动 runScheduleNow 及带附件/交付物/人工消息/活动/跳过失败节点的运行绝不折叠误删", async () => {
  const dir = makeTempDir();
  const ownerToken = "ah_noop_owner_4";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerReg = registerScriptWorker(rt.store);
    const worker = new GatewayClient(rt.url, { token: workerReg.token });
    const agentId = workerReg.agent.id;

    await owner.post("/api/v1/schedules", {
      id: "guard-sch",
      name: "防误删测试",
      driver: "hub",
      every: "2m",
      task_template: {
        to: agentId,
        input_text: "监控",
        notify_mode: "receipt",
      },
    });

    // 1) 手动触发 returning urgency=none -> 保留便于排查
    const manualRes = await owner.post("/api/v1/schedules/guard-sch/trigger", {});
    const manualTaskId = manualRes.tasks[0].id;
    const manualRunId = manualRes.workflow_run.id;
    await worker.claimTask(manualTaskId);
    await worker.complete(manualTaskId, { summary: "手动测试空跑", data: { notify: { urgency: "none" } } });
    assert.ok(rt.store.getTask(manualTaskId), "手动触发返回 urgency=none 必须保留任务");
    assert.ok(rt.store.getWorkflowRun(manualRunId), "手动触发返回 urgency=none 必须保留 workflow_run");

    // 2) 自动定时但回执带 deliverables -> 绝不误删
    const t0 = Date.now() + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "guard-sch", agent_id: "__hub__", next_run_at: t0 - 1000, now: t0 - 2000 },
      { eventType: null }
    );
    const delivTick = rt.schedules.tick(t0);
    const delivTaskId = delivTick.dispatched[0].task_ids[0];
    await worker.claimTask(delivTaskId);
    await worker.complete(delivTaskId, {
      summary: "产出报告",
      deliverables: [{ type: "doc", title: "日志", url: "https://example.com/log" }],
      data: { notify: { urgency: "none" } },
    });
    assert.ok(rt.store.getTask(delivTaskId), "带交付物的自动运行绝不得被误删");

    // 3) 自动定时但带 attachments -> 绝不误删
    const t1 = t0 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "guard-sch", agent_id: "__hub__", next_run_at: t1 - 1000, now: t1 - 2000 },
      { eventType: null }
    );
    const attTick = rt.schedules.tick(t1);
    const attTaskId = attTick.dispatched[0].task_ids[0];
    await worker.claimTask(attTaskId);
    await worker.complete(attTaskId, {
      summary: "附带文件",
      attachments: [{ name: "report.txt", uri: "https://example.com/report.txt" }],
      data: { notify: { urgency: "none" } },
    });
    assert.ok(rt.store.getTask(attTaskId), "带附件的自动运行绝不得被误删");

    // 4) 自动定时但存在人工追问/额外消息（instruction）-> 绝不误删
    const t2 = t1 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "guard-sch", agent_id: "__hub__", next_run_at: t2 - 1000, now: t2 - 2000 },
      { eventType: null }
    );
    const msgTick = rt.schedules.tick(t2);
    const msgTaskId = msgTick.dispatched[0].task_ids[0];
    const msgTask = rt.store.getTask(msgTaskId);
    await worker.claimTask(msgTaskId);
    rt.store.appendMessage({
      task_id: msgTaskId,
      context_id: msgTask.context_id,
      from_node: "owner",
      kind: "instruction",
      body: "人工补充确认",
      created_at: Date.now(),
    });
    await worker.complete(msgTaskId, { summary: "空跑", data: { notify: { urgency: "none" } } });
    assert.ok(rt.store.getTask(msgTaskId), "存在人工消息的自动运行绝不得被误删");

    // 5) 自动定时但存在 task_activities 记录 -> 绝不误删
    const t3 = t2 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "guard-sch", agent_id: "__hub__", next_run_at: t3 - 1000, now: t3 - 2000 },
      { eventType: null }
    );
    const actTick = rt.schedules.tick(t3);
    const actTaskId = actTick.dispatched[0].task_ids[0];
    const actTask = rt.store.getTask(actTaskId);
    await worker.claimTask(actTaskId);
    rt.store.appendTaskActivity({
      task_id: actTaskId,
      root_task_id: actTaskId,
      context_id: actTask.context_id,
      actor_id: agentId,
      kind: "finding",
      body: "发现异常波动",
      evidence: [],
      created_at: new Date().toISOString(),
    });
    await worker.complete(actTaskId, { summary: "空跑", data: { notify: { urgency: "none" } } });
    assert.ok(rt.store.getTask(actTaskId), "存在 task_activities 的自动运行绝不得被误删");

    // 6) 自动定时 2 步门控但人工触发 -> 保留便于排查
    await owner.post("/api/v1/schedules", {
      id: "guard-gate-manual",
      name: "手动门控测试",
      driver: "hub",
      every: "2m",
      task_template: {
        input_text: "检查",
        notify_mode: "receipt",
        steps: [
          {
            name: "检查",
            agents: [agentId],
            gate_rule: { source: "data", field: "matched", op: "eq", value: true, on_false: "stop" },
          },
          {
            name: "通知",
            agents: [agentId],
            instruction: "后续处理",
          },
        ],
      },
    });
    const manualGate = await owner.post("/api/v1/schedules/guard-gate-manual/trigger", {});
    await worker.claimTask(manualGate.tasks[0].id);
    await worker.complete(manualGate.tasks[0].id, { summary: "未通过", data: { matched: false } });
    assert.ok(rt.store.getWorkflowRun(manualGate.workflow_run.id), "手动触发门控早停必须保留记录便于调试");

    // 7) 自动定时失败重试后人工跳过（skipped_failed）-> 绝不误删
    const t4 = t3 + 3 * 60_000;
    rt.store.upsertSchedule(
      { id: "guard-gate-manual", agent_id: "__hub__", next_run_at: t4 - 1000, now: t4 - 2000 },
      { eventType: null }
    );
    const skipTick = rt.schedules.tick(t4);
    const skipTaskId = skipTick.dispatched[0].task_ids[0];
    const skipRunId = rt.store.getTask(skipTaskId).run_id;
    await worker.claimTask(skipTaskId);
    await worker.fail(skipTaskId, { error: "读库超时", retryable: false });
    assert.equal(rt.store.getWorkflowRun(skipRunId).status, "paused_error");
    await owner.post(`/api/v1/workflows/runs/${skipRunId}/skip`, { force: true, note: "人工跳过" });
    assert.ok(rt.store.getWorkflowRun(skipRunId), "人工跳过失败节点后的运行绝不得被误删");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("验收回归：失败后空跑恢复健康与成功率、多步早停不删首步结果、非 script LLM Agent 永不折叠", async () => {
  const dir = makeTempDir();
  const ownerToken = "ah_noop_owner_5";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerReg = registerScriptWorker(rt.store);
    const worker = new GatewayClient(rt.url, { token: workerReg.token });
    const llmReg = await owner.post("/api/v1/agents", {
      id: "llm-analyst",
      name: "LLM分析助手",
      role: "worker",
      platform: "generic-http",
    });
    const llm = new GatewayClient(rt.url, { token: llmReg.token });

    // P1-1: 失败 1 次后，再成功空跑 3 次 -> health 恢复 healthy，success_rate > 0
    await owner.post("/api/v1/schedules", {
      id: "recover-after-fail",
      name: "失败恢复测试",
      driver: "hub",
      every: "2m",
      task_template: {
        input_text: "巡检",
        notify_mode: "receipt",
        steps: [{ name: "巡检", agents: [workerReg.agent.id] }],
      },
    });
    const baseNow = Date.now() + 20_000;
    rt.store.upsertSchedule(
      { id: "recover-after-fail", agent_id: "__hub__", next_run_at: baseNow - 1000, now: baseNow - 2000 },
      { eventType: null }
    );
    const failTick = rt.schedules.tick(baseNow);
    const failTaskId = failTick.dispatched[0].task_ids[0];
    await worker.claimTask(failTaskId);
    await worker.fail(failTaskId, { error: "偶发错误", retryable: false });
    const failingView = rt.schedules.listWithStatus(null, baseNow + 1000).find((s) => s.id === "recover-after-fail");
    assert.equal(failingView.health, "failing");
    assert.equal(failingView.success_rate, 0);

    for (let i = 1; i <= 3; i++) {
      const ti = baseNow + i * 3 * 60_000;
      rt.store.upsertSchedule(
        { id: "recover-after-fail", agent_id: "__hub__", next_run_at: ti - 1000, now: ti - 2000 },
        { eventType: null }
      );
      const tk = rt.schedules.tick(ti);
      const tid = tk.dispatched[0].task_ids[0];
      await worker.claimTask(tid);
      await worker.complete(tid, { summary: "无新消息", data: { matched: false, notify: { urgency: "none" } } });
    }
    const recoveredView = rt.schedules
      .listWithStatus(null, baseNow + 3 * 3 * 60_000 + 1000)
      .find((s) => s.id === "recover-after-fail");
    assert.equal(recoveredView.health, "healthy", "失败后出现新的折叠成功空跑，健康度必须恢复为 healthy");
    assert.equal(recoveredView.success_rate, 75, "1 失败 + 3 次折叠成功空跑，成功率应为 75%");

    // P1-2a: 3 步流程第 1 步实质执行、第 2 步 flow_action=stop 早停 -> 绝不删除第 1 步结果
    await owner.post("/api/v1/schedules", {
      id: "multi-step-early-stop",
      name: "多步早停保护",
      driver: "hub",
      every: "2m",
      task_template: {
        input_text: "多步执行",
        notify_mode: "errors_only",
        steps: [
          { name: "发送邮件", agents: [workerReg.agent.id], instruction: "发邮件" },
          { name: "二次复核", agents: [workerReg.agent.id], instruction: "复核", gate: true },
          { name: "归档", agents: [workerReg.agent.id], instruction: "归档" },
        ],
      },
    });
    const tMulti = baseNow + 20 * 60_000;
    rt.store.upsertSchedule(
      { id: "multi-step-early-stop", agent_id: "__hub__", next_run_at: tMulti - 1000, now: tMulti - 2000 },
      { eventType: null }
    );
    const mTick = rt.schedules.tick(tMulti);
    const mStep1Id = mTick.dispatched[0].task_ids[0];
    const mRunId = rt.store.getTask(mStep1Id).run_id;
    await worker.claimTask(mStep1Id);
    await worker.complete(mStep1Id, { summary: "已发送 12 封邮件", data: { sent: 12 } });

    const mRunMid = rt.store.getWorkflowRun(mRunId);
    const mStep2Id = mRunMid.step_states[1].task_ids[0];
    await worker.claimTask(mStep2Id);
    await worker.complete(mStep2Id, { summary: "[A2A_FLOW: STOP] 无需归档", data: { ok: true } });

    assert.ok(rt.store.getWorkflowRun(mRunId), "多步流程第 2 步早停时必须保留整条协作流与第 1 步结果");
    assert.ok(rt.store.getTask(mStep1Id), "第 1 步实质任务绝不得被删除");

    // P1-2b: 单步非 script LLM Agent 返回 urgency=none -> 绝不折叠删除 LLM 报告
    await owner.post("/api/v1/schedules", {
      id: "llm-non-script",
      name: "LLM 报告不折叠",
      driver: "hub",
      every: "30m",
      task_template: {
        input_text: "生成每日巡检报告",
        notify_mode: "receipt",
        steps: [{ name: "AI 报告", agents: ["llm-analyst"] }],
      },
    });
    const tLlm = tMulti + 5 * 60_000;
    rt.store.upsertSchedule(
      { id: "llm-non-script", agent_id: "__hub__", next_run_at: tLlm - 1000, now: tLlm - 2000 },
      { eventType: null }
    );
    const llmTick = rt.schedules.tick(tLlm);
    const llmTaskId = llmTick.dispatched[0].task_ids[0];
    const llmRunId = rt.store.getTask(llmTaskId).run_id;
    await llm.claimTask(llmTaskId);
    await llm.complete(llmTaskId, {
      summary: "今天系统运行平稳，附 2000 字巡检摘要...",
      data: { notify: { urgency: "none" } },
    });
    assert.ok(rt.store.getWorkflowRun(llmRunId), "非 script LLM Agent 的报告绝不得被静默折叠删除");
    assert.ok(rt.store.getTask(llmTaskId), "非 script LLM Agent 的任务记录必须保留");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
