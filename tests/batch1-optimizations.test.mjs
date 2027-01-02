// 第一批（止血与快赢）优化项专项单测与回归测试。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { LongPollBroker } from "../src/core/broker.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { pruneLocalArtifacts } from "../src/core/retention.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { startHubHttpServer } from "../src/server/http-server.mjs";
import { HubStore } from "../src/store/db.mjs";
import { applyInlineTaskProgressEvents } from "../src/web/live-sync.js";
import { patchHomeTaskProgressDom } from "../src/web/views/home.js";

function makeTempDir(prefix = "ah-batch1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeQuietLogger(records) {
  return {
    info: (...args) => records.push({ level: "info", msg: args.join(" ") }),
    log: (...args) => records.push({ level: "info", msg: args.join(" ") }),
    warn: (...args) => records.push({ level: "warn", msg: args.join(" ") }),
    error: (...args) => records.push({ level: "error", msg: args.join(" ") }),
  };
}

test("1. DeviceDaemon 本地配置同步单飞、指数退避、同错合并与在途变更补发", async () => {
  const dir = makeTempDir("ah-b1-sync-");
  const logs = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let callCount = 0;
  let mode = "timeout";
  let releaseFirst = null;
  let firstEntered = null;
  const firstEnteredPromise = new Promise((r) => { firstEntered = r; });

  const daemon = new DeviceDaemon({
    configDir: dir,
    deviceId: "dev-b1",
    hubUrl: "http://127.0.0.1:1",
    token: "tok_b1",
    client: {
      async syncDevice() {
        callCount += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          if (mode === "hold") {
            if (callCount === 1) {
              firstEntered();
              await new Promise((r) => { releaseFirst = r; });
            }
            return { ok: true, hub_capabilities: { catalog_mode: true, replay_guard: true } };
          }
          if (mode === "timeout") {
            await new Promise((r) => setTimeout(r, 25));
            throw new Error("This operation was aborted");
          }
          if (mode === "other_err") {
            throw new Error("HTTP 502 Bad Gateway");
          }
          return { ok: true, hub_capabilities: { catalog_mode: true, replay_guard: true } };
        } finally {
          inFlight -= 1;
        }
      },
    },
    logger: makeQuietLogger(logs),
  });

  try {
    // 默认退避序列校验
    assert.deepEqual(daemon._configSyncBackoffMs, [5_000, 15_000, 30_000, 60_000, 300_000]);
    // 单次 syncNow() 仅调用一次 _refreshAppEnvState()
    let refreshCalls = 0;
    const origRefresh = daemon._refreshAppEnvState.bind(daemon);
    daemon._refreshAppEnvState = () => {
      refreshCalls += 1;
      return origRefresh();
    };
    mode = "ok";
    await daemon.syncNow();
    assert.equal(refreshCalls, 1, "syncNow() 不应重复调用 _refreshAppEnvState()");
    daemon._refreshAppEnvState = origRefresh;

    // 缩短测试退避用于验证多轮退避与日志合并
    daemon._configSyncBackoffMs = [20, 40, 80];
    mode = "timeout";
    daemon._markConfigSyncDirty({ force: true });

    // 并发触发 5 次：在途并发数恒为 1，失败不丢脏标记
    const results = await Promise.allSettled([
      daemon._flushLocalConfigChanges(),
      daemon._flushLocalConfigChanges(),
      daemon._flushLocalConfigChanges(),
      daemon._flushLocalConfigChanges(),
      daemon._flushLocalConfigChanges(),
    ]);
    assert.equal(results.every((r) => r.status === "rejected"), true);
    assert.equal(maxInFlight, 1, "并发触发配置同步时在途请求数必须恒为 1");
    assert.equal(daemon._pendingConfigSync, true, "失败后不得清除 _pendingConfigSync");
    assert.equal(daemon._pendingConfigForceSync, true, "失败后不得清除 _pendingConfigForceSync");
    assert.equal(daemon._configSyncFailCount, 1);

    // 退避期内再次触发应静默跳过
    const callsBeforeBackoff = callCount;
    const skipped = await daemon._flushLocalConfigChanges();
    assert.equal(skipped, false);
    assert.equal(callCount, callsBeforeBackoff);

    // 退避到期再次同错：日志被合并抑制
    daemon._configSyncNextAllowedAt = Date.now() - 1;
    await assert.rejects(() => daemon._flushLocalConfigChanges());
    daemon._configSyncNextAllowedAt = Date.now() - 1;
    await assert.rejects(() => daemon._flushLocalConfigChanges());
    const warnLogsAfterDup = logs.filter((l) => l.level === "warn");
    assert.equal(warnLogsAfterDup.length, 1, "连续相同错误只应记录一次告警日志");

    // 错误文案变化时记录新告警并附带上一错误抑制次数
    mode = "other_err";
    daemon._configSyncNextAllowedAt = Date.now() - 1;
    await assert.rejects(() => daemon._flushLocalConfigChanges());
    const warnLogsAfterDiff = logs.filter((l) => l.level === "warn");
    assert.equal(warnLogsAfterDiff.length, 2);
    assert.match(warnLogsAfterDiff[1].msg, /2 次/);

    // 恢复成功：退避清零、挂起变更送达、输出恢复摘要日志
    mode = "ok";
    daemon._configSyncNextAllowedAt = Date.now() - 1;
    const flushed = await daemon._flushLocalConfigChanges();
    assert.equal(flushed, true);
    assert.equal(daemon._pendingConfigSync, false);
    assert.equal(daemon._pendingConfigForceSync, false);
    assert.equal(daemon._configSyncFailCount, 0);
    assert.equal(daemon._configSyncNextAllowedAt, 0);
    assert.ok(logs.some((l) => l.level === "info" && l.msg.includes("本地配置同步已恢复")));

    // awaitSync: false 在途单飞且期间新变更串行补发不丢
    callCount = 0;
    maxInFlight = 0;
    mode = "hold";
    daemon._markConfigSyncDirty({ force: true });
    const started = await daemon._flushLocalConfigChanges({ awaitSync: false });
    assert.equal(started, true);
    await firstEnteredPromise;
    assert.equal(daemon._pendingConfigSync, true, "awaitSync: false 在途期间不得提前清脏标记");

    // 同步在途时再产生新脏变更
    daemon._markConfigSyncDirty({ force: true });
    const secondWhileInFlight = await daemon._flushLocalConfigChanges({ awaitSync: false });
    assert.equal(secondWhileInFlight, false, "已有在途同步时不得并行起第二路");

    releaseFirst();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(maxInFlight, 1, "在途补发期间并发数依然恒为 1");
    assert.equal(callCount, 2, "同步在途时新变更必须在首轮完成后串行补发一次");
    assert.equal(daemon._pendingConfigSync, false);
  } finally {
    daemon._pollAbort?.abort();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("2. /api/v1/state SQL 下推等价性（scheduledTodayOkCount / *_attention）与短 TTL 写后即失效缓存", async () => {
  const dir = makeTempDir("ah-b1-state-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_b1_state" },
    withDeviceDaemon: false,
  });
  try {
    rt.store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    rt.store.createAgent({ id: "ldr", kind: "cloud", name: "Leader", role: "leader" });
    const now = Date.now();
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const yesterdayMs = todayStartMs - 60_000;

    const insTask = rt.store.db.prepare(`
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, params_json, attachments_json, model, thinking_level, workspace, state, priority, source, schedule_id, progress_json, receipt_json, error_message, retry_count, max_retries, timeout_sec, created_at, updated_at, completed_at, resolved_at, changed_seq)
      VALUES (?, ?, ?, 'w1', ?, 'body', ?, '[]', '', '', '', ?, 5, ?, ?, '{}', ?, ?, 0, 2, 600, ?, ?, ?, ?, ?)
    `);
    const insWf = rt.store.db.prepare(`
      INSERT INTO workflow_runs (id, context_id, from_node, title, goal_text, status, current_step_index, steps_json, step_states_json, created_at, updated_at)
      VALUES (?, ?, 'owner', 'wf', 'g', ?, 0, '[]', '[]', ?, ?)
    `);

    let seq = 1;
    // 1) 手动完成（不在 attention）
    insTask.run("t_m_ok", "ctx_m_ok", "owner", "m ok", "{}", "completed", "direct", null, "{}", null, now, now, now, null, seq++);
    // 2) 手动未解决失败（在 manual_attention）
    insTask.run("t_m_fail", "ctx_m_fail", "owner", "m fail", "{}", "failed", "direct", null, null, "err", yesterdayMs, yesterdayMs, null, null, seq++);
    // 3) 手动已解决失败（不在 attention）
    insTask.run("t_m_res", "ctx_m_res", "owner", "m res", "{}", "failed", "direct", null, null, "err", now, now, null, now, seq++);
    // 4) 手动有活跃 workflow（在 manual_attention）
    insTask.run("t_m_wf", "ctx_m_wf", "owner", "m wf", "{}", "completed", "direct", null, "{}", null, yesterdayMs, yesterdayMs, yesterdayMs, null, seq++);
    insWf.run("wf_m_active", "ctx_m_wf", "waiting_confirm", now, now);
    // 5) 定时今日完成（计入 today_ok，不在 attention）
    insTask.run("t_s_ok_today", "ctx_s_ok_today", "hub", "s ok", "{}", "completed", "hub_cron", "sch_1", "{}", null, todayStartMs + 1000, todayStartMs + 1000, todayStartMs + 1000, null, seq++);
    // 6) 定时昨日完成（不计入 today_ok）
    insTask.run("t_s_ok_old", "ctx_s_ok_old", "hub", "s old", "{}", "completed", "hub_cron", "sch_1", "{}", null, yesterdayMs, yesterdayMs, yesterdayMs, null, seq++);
    // 7) 定时跨午夜：昨日开始、今日完成（计入 today_ok）
    insTask.run("t_s_cross_1", "ctx_s_cross", "hub", "s c1", "{}", "completed", "hub_cron", "sch_1", "{}", null, yesterdayMs, yesterdayMs, yesterdayMs, null, seq++);
    insTask.run("t_s_cross_2", "ctx_s_cross", "hub", "s c2", "{}", "completed", "hub_cron", "sch_1", "{}", null, todayStartMs + 5000, todayStartMs + 5000, todayStartMs + 5000, null, seq++);
    // 8) 定时协调器已完成并吸收子任务失败（计入 today_ok，不在 attention）
    const coordDone = JSON.stringify({ coordinator: { enabled: true, round: 1, status: "completed" } });
    insTask.run("t_s_coord_root", "ctx_s_coord_abs", "hub", "coord root", coordDone, "completed", "coordinator", "sch_2", "{}", null, now, now, now, null, seq++);
    insTask.run("t_s_coord_sub", "ctx_s_coord_abs", "ldr", "coord sub fail", "{}", "failed", "coordinator_subtask", "sch_2", null, "sub err", now, now, null, null, seq++);
    // 9) 定时协调器失败（不计入 today_ok，在 scheduled_attention）
    const coordFail = JSON.stringify({ coordinator: { enabled: true, round: 1, status: "failed" } });
    insTask.run("t_s_coord_f", "ctx_s_coord_fail", "hub", "coord fail", coordFail, "completed", "coordinator", "sch_3", "{}", null, now, now, now, null, seq++);
    // 10) 定时 paused_error workflow（不计入 today_ok，在 scheduled_attention）
    insTask.run("t_s_wf", "ctx_s_wf", "hub", "s wf", "{}", "completed", "hub_cron", "sch_4", "{}", null, now, now, now, null, seq++);
    insWf.run("wf_s_err", "ctx_s_wf", "paused_error", now, now);

    // 用原版 SQL 口径做逐字段核对
    const safeJE = (col, p) =>
      `(CASE WHEN ${col} IS NOT NULL THEN CASE WHEN json_valid(${col}) = 1 THEN CASE WHEN json_type(${col}) = 'object' THEN json_extract(${col}, '${p}') ELSE NULL END ELSE NULL END ELSE NULL END)`;
    const refTodayOk = Number(rt.store.db.prepare(`
      SELECT COUNT(*) AS cnt FROM (
        SELECT t.context_id, MAX(t.updated_at) AS max_u
        FROM tasks t
        WHERE EXISTS (
          SELECT 1 FROM tasks t_s WHERE t_s.context_id = t.context_id
            AND ((t_s.schedule_id IS NOT NULL AND t_s.schedule_id != '') OR t_s.source IN ('hub_cron', 'edge_cron'))
        )
          AND NOT EXISTS (
            SELECT 1 FROM tasks t_a WHERE t_a.context_id = t.context_id
              AND (t_a.state IN ('submitted', 'working', 'input-required', 'auth-required')
                OR (t_a.state IN ('failed', 'rejected') AND t_a.resolved_at IS NULL
                  AND NOT (t_a.source = 'coordinator_subtask' AND EXISTS (
                    SELECT 1 FROM tasks t_ca WHERE t_ca.context_id = t_a.context_id AND t_ca.source = 'coordinator'
                      AND ${safeJE("t_ca.params_json", "$.coordinator.enabled")} = 1
                      AND ${safeJE("t_ca.params_json", "$.coordinator.round")} = 1
                      AND ${safeJE("t_ca.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'completed')
                  ))))
          )
          AND NOT EXISTS (SELECT 1 FROM workflow_runs wr WHERE wr.context_id = t.context_id AND wr.status IN ('running', 'waiting_confirm', 'paused_error'))
          AND NOT EXISTS (
            SELECT 1 FROM tasks t_c WHERE t_c.context_id = t.context_id AND t_c.source = 'coordinator'
              AND ${safeJE("t_c.params_json", "$.coordinator.round")} = 1
              AND ${safeJE("t_c.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'failed')
          )
        GROUP BY t.context_id
        HAVING max_u >= ?
      )
    `).get(todayStartMs).cnt);

    const headers = { Authorization: "Bearer tok_b1_state" };
    const r1 = await fetch(`${rt.url}/api/v1/state`, { headers });
    assert.equal(r1.status, 200);
    const etag1 = r1.headers.get("etag");
    assert.ok(etag1?.startsWith('W/"state-'));
    const body1 = await r1.json();
    assert.equal(body1.scheduled_summary.today_ok_count, refTodayOk);
    assert.equal(body1.scheduled_summary.today_ok_count, 3, "今日完成应精确包含 ctx_s_ok_today / ctx_s_cross / ctx_s_coord_abs");

    // 弱 ETag 304 正常命中
    const r304 = await fetch(`${rt.url}/api/v1/state`, { headers: { ...headers, "If-None-Match": etag1 } });
    assert.equal(r304.status, 304);

    // 并发多个 /state 请求返回一致结果且不报错
    const conc = await Promise.all([
      fetch(`${rt.url}/api/v1/state`, { headers }).then((r) => r.json()),
      fetch(`${rt.url}/api/v1/state`, { headers }).then((r) => r.json()),
      fetch(`${rt.url}/api/v1/state`, { headers }).then((r) => r.json()),
    ]);
    assert.equal(conc.every((x) => x.scheduled_summary.today_ok_count === 3), true);

    // attention 分池下推结果精准一致
    const manualAtt = rt.taskService.listThreadsPage({ limit: 50, includeTasks: false, scheduledFilter: "manual_attention" }).threads.map((t) => t.context_id).sort();
    const schedAtt = rt.taskService.listThreadsPage({ limit: 50, includeTasks: false, scheduledFilter: "scheduled_attention" }).threads.map((t) => t.context_id).sort();
    const allAtt = rt.taskService.listThreadsPage({ limit: 50, includeTasks: false, scheduledFilter: "attention" }).threads.map((t) => t.context_id).sort();
    assert.deepEqual(manualAtt, ["ctx_m_fail", "ctx_m_wf"]);
    assert.deepEqual(schedAtt, ["ctx_s_coord_fail", "ctx_s_wf"]);
    assert.deepEqual(allAtt, ["ctx_m_fail", "ctx_m_wf", "ctx_s_coord_fail", "ctx_s_wf"]);

    // 写后立即读必须绕过短 TTL 缓存看到最新数据
    const dispRes = await fetch(`${rt.url}/api/v1/tasks`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "w1", title: "写后立读测试", input_text: "fresh" }),
    });
    assert.equal(dispRes.status, 201);
    const body2 = await fetch(`${rt.url}/api/v1/state`, { headers }).then((r) => r.json());
    assert.equal(body2.task_stats.active_count, body1.task_stats.active_count + 1);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3. listMetaByPrefix 精确大小写/特殊字符/索引、stmtForIn 防污染、_listChainSubtasks 与 _aggregateHubRounds", () => {
  const dir = makeTempDir("ah-b1-sql-");
  const store = new HubStore(path.join(dir, "hub.db"));
  try {
    store.setMeta("foo:a", "1");
    store.setMeta("foo:b", "2");
    store.setMeta("FOO:c", "3");
    store.setMeta("foo_x:d", "4");
    store.setMeta("foo%:e", "5");
    store.setMeta("foo\\:f", "6");
    store.setMeta("中文:1", "zh");
    store.setMeta("🚀:1", "emoji");

    assert.deepEqual(
      store.listMetaByPrefix("foo:").map((r) => r.key).sort(),
      ["foo:a", "foo:b"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("FOO:").map((r) => r.key).sort(),
      ["FOO:c"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("foo_").map((r) => r.key).sort(),
      ["foo_x:d"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("foo%").map((r) => r.key).sort(),
      ["foo%:e"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("foo\\").map((r) => r.key).sort(),
      ["foo\\:f"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("中文:").map((r) => r.key),
      ["中文:1"]
    );
    assert.deepEqual(
      store.listMetaByPrefix("🚀:").map((r) => r.key),
      ["🚀:1"]
    );
    assert.ok(store.listMetaByPrefix("").length >= 8);

    // 验证 > 16 占位符动态 IN 不会污染 stmtCache
    const cacheBefore = store._stmtCache.size;
    const bigIds = Array.from({ length: 25 }, (_, i) => `id_${i}`);
    store.listRecentTasksByScheduleIds(bigIds, 5);
    store.listWorkflowRunsForContexts(bigIds);
    store.listRecentScheduleWorkflowRuns(bigIds, 5);
    store.listWorkflowRuns({ states: bigIds });
    assert.equal(store._stmtCache.size, cacheBefore, "超长动态 IN 查询不应进入 _stmtCache");

    // 验证 _aggregateHubRounds 分桶聚合准确
    const taskService = new TaskService(store);
    const schedules = new ScheduleService(store, taskService, {});
    const now = Date.now();
    const rawTasks = [
      {
        id: "r1",
        context_id: "ctx1",
        run_id: null,
        parent_task_id: null,
        to_agent_id: "ldr",
        source: "coordinator",
        state: "completed",
        title: "链1",
        coordinator_json: JSON.stringify({ enabled: true, _origin: "hub:coordinator:v1", round: 1, root_task_id: "r1", status: "completed", current_round: 1, max_rounds: 4, total_subtasks: 1, finished_at: now }),
        coord_subtask_json: null,
        created_at: now - 5000,
        completed_at: now,
      },
      {
        id: "sub1",
        context_id: "ctx1",
        run_id: null,
        parent_task_id: "r1",
        to_agent_id: "w1",
        source: "coordinator_subtask",
        state: "completed",
        title: "子1",
        coordinator_json: null,
        coord_subtask_json: JSON.stringify({ _origin: "hub:coordinator:v1", root_task_id: "r1" }),
        created_at: now - 4000,
        completed_at: now - 1000,
      },
      {
        id: "r2",
        context_id: "ctx2",
        run_id: null,
        parent_task_id: null,
        to_agent_id: "ldr",
        source: "coordinator",
        state: "working",
        title: "链2",
        coordinator_json: JSON.stringify({ enabled: true, _origin: "hub:coordinator:v1", round: 1, root_task_id: "r2", status: "running", current_round: 1, max_rounds: 4, total_subtasks: 1 }),
        coord_subtask_json: null,
        created_at: now - 2000,
        completed_at: null,
      },
      {
        id: "sub2",
        context_id: "ctx2",
        run_id: null,
        parent_task_id: "r2",
        to_agent_id: "w2",
        source: "coordinator_subtask",
        state: "working",
        title: "子2",
        coordinator_json: null,
        coord_subtask_json: JSON.stringify({ _origin: "hub:coordinator:v1", root_task_id: "r2" }),
        created_at: now - 1500,
        completed_at: null,
      },
    ];
    const rounds = schedules._aggregateHubRounds({ name: "S", updated_at: now }, rawTasks, [], new Map(), now);
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].id, "r2");
    assert.equal(rounds[0].targets_summary.length, 2);
    assert.equal(rounds[1].id, "r1");
    assert.equal(rounds[1].targets_summary.length, 2);

    // 验证 setWorkflowHook 已移除
    assert.equal(taskService.setWorkflowHook, undefined);
    assert.equal(taskService.workflowHook, undefined);

    // 验证 _listChainSubtasks 带 contextId 命中索引且结果等价
    const ins = store.db.prepare(`
      INSERT INTO tasks (id, context_id, parent_task_id, from_node, to_agent_id, title, input_text, params_json, state, source, created_at, updated_at)
      VALUES (?, ?, 'root_c', 'ldr', 'w1', 's', 'b', ?, 'completed', 'coordinator_subtask', ?, ?)
    `);
    const subParams = JSON.stringify({ _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "root_c", enabled: true } });
    ins.run("cs1", "ctx_coord_idx", subParams, now - 100, now - 100);
    ins.run("cs2", "ctx_coord_idx", subParams, now - 50, now - 50);
    const withCtx = taskService.coordinatorService._listChainSubtasks("root_c", "ctx_coord_idx").map((t) => t.id);
    const withoutCtx = taskService.coordinatorService._listChainSubtasks("root_c").map((t) => t.id);
    assert.deepEqual(withCtx, ["cs1", "cs2"]);
    assert.deepEqual(withoutCtx, ["cs1", "cs2"]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. broker 删除设备/Agent 清理关联内存 Map 与 active-tasks .receipt 宽限期回收", async () => {
  const dir = makeTempDir("ah-b1-broker-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_b1_broker" },
    withDeviceDaemon: false,
  });
  try {
    const devId = "dev-clean";
    rt.store.upsertDevice({ id: devId, name: "Clean Dev" });
    rt.store.syncDeviceWorkers(devId, [{ key: "wk1", name: "WK1" }]);
    const wkId = `${devId}--wk1`;
    const standalone = rt.store.createAgent({ id: "solo-clean", kind: "cloud", name: "Solo" }).agent;

    rt.broker.setDeviceCapabilities(devId, { imessage_wake_enabled: false });
    rt.broker._deviceSeq.set(devId, 99);
    rt.broker._deviceControlSeq.set(devId, 98);
    rt.broker._pendingDeviceRefresh.set(devId, { requested_at: Date.now(), worker_key: "" });
    rt.broker._pendingWorkspaceApply.set(`${devId}\u0000wk1`, { requested_at: Date.now() });
    rt.broker._agentDeviceWakeSeq.set(wkId, 77);
    rt.broker._agentControlSeq.set(wkId, 76);
    rt.broker._agentSeq.set(wkId, 75);
    rt.broker._agentSeq.set(standalone.id, 66);

    const headers = { Authorization: "Bearer tok_b1_broker" };
    assert.equal((await fetch(`${rt.url}/api/v1/devices/${devId}`, { method: "DELETE", headers })).status, 200);
    assert.equal(rt.broker._deviceSeq.has(devId), false);
    assert.equal(rt.broker._deviceControlSeq.has(devId), false);
    assert.equal(rt.broker._pendingDeviceRefresh.has(devId), false);
    assert.equal(rt.broker._pendingWorkspaceApply.size, 0);
    assert.equal(rt.broker._agentSeq.has(wkId), false);
    assert.equal(rt.broker._agentControlSeq.has(wkId), false);
    assert.equal(rt.broker._agentDeviceWakeSeq.has(wkId), false);

    assert.equal((await fetch(`${rt.url}/api/v1/agents/${standalone.id}`, { method: "DELETE", headers })).status, 200);
    assert.equal(rt.broker._agentSeq.has(standalone.id), false);

    // active-tasks 清理测试
    const atDir = path.join(dir, "active-tasks");
    fs.mkdirSync(atDir, { recursive: true });
    const nowMs = Date.now();
    const writePair = (stem, pid, ageMs, { withReceipt = true } = {}) => {
      const jsonPath = path.join(atDir, `${stem}.json`);
      const recPath = path.join(atDir, `${stem}.receipt`);
      const mtime = new Date(nowMs - ageMs);
      fs.writeFileSync(jsonPath, JSON.stringify({ taskId: stem, pid }));
      fs.utimesSync(jsonPath, mtime, mtime);
      if (withReceipt) {
        fs.writeFileSync(recPath, JSON.stringify({ ok: true }));
        fs.utimesSync(recPath, mtime, mtime);
      }
    };

    writePair("fresh_receipt", 999999, 60_000, { withReceipt: true }); // <5m 保护
    writePair("stale_receipt_dead", 999999, 10 * 60_000, { withReceipt: true }); // >5m 死 PID 回收
    writePair("stale_receipt_pid_reuse", process.pid, 10 * 60_000, { withReceipt: true }); // >5m PID 复用仍回收
    writePair("stale_receipt_active", process.pid, 10 * 60_000, { withReceipt: true }); // 活跃集保护
    writePair("no_receipt_alive", process.pid, 48 * 3600_000, { withReceipt: false }); // 无 receipt 且存活保护
    writePair("no_receipt_dead", 999999, 48 * 3600_000, { withReceipt: false }); // 无 receipt 且死 PID 超 24h 回收

    pruneLocalArtifacts(dir, {
      activeTaskIds: new Set(["stale_receipt_active"]),
      nowMs,
    });

    assert.equal(fs.existsSync(path.join(atDir, "fresh_receipt.json")), true);
    assert.equal(fs.existsSync(path.join(atDir, "fresh_receipt.receipt")), true);
    assert.equal(fs.existsSync(path.join(atDir, "stale_receipt_dead.json")), false);
    assert.equal(fs.existsSync(path.join(atDir, "stale_receipt_dead.receipt")), false);
    assert.equal(fs.existsSync(path.join(atDir, "stale_receipt_pid_reuse.json")), false);
    assert.equal(fs.existsSync(path.join(atDir, "stale_receipt_pid_reuse.receipt")), false);
    assert.equal(fs.existsSync(path.join(atDir, "stale_receipt_active.json")), true);
    assert.equal(fs.existsSync(path.join(atDir, "no_receipt_alive.json")), true);
    assert.equal(fs.existsSync(path.join(atDir, "no_receipt_dead.json")), false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5. 节流 task.progress SSE（不推 seq、脱敏、不唤醒长轮询）与前端原地局部更新", async () => {
  const dir = makeTempDir("ah-b1-prog-");
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store, { broker });
  try {
    store.createAgent({ id: "pw", kind: "cloud", name: "PW" });
    const t = taskService.dispatchTasks({ fromNode: "owner", to: "pw", title: "Progress Task", inputText: "go" }).tasks[0];
    const claimed = taskService.claimTaskById(t.id, { claimant: "pw" });

    const sseEvents = [];
    broker.subscribe((ev) => sseEvents.push(ev));
    const seqBefore = broker.currentSeq();
    let waiterWoke = false;
    const waitP = broker.waitForChange({ scope: "device", deviceId: "d1", agentIds: ["pw"], sinceSeq: seqBefore, timeoutSec: 1 }).then((r) => {
      waiterWoke = Boolean(r?.woke);
    });

    // 首次上报进度（含敏感 token 应脱敏）
    taskService.heartbeat(t.id, {
      actorId: "pw",
      claimToken: claimed.claim_token,
      progress: { stage: "分析", detail: "Bearer sk-1234567890abcdef", pct: 20 },
    });
    assert.equal(sseEvents.length, 1);
    assert.equal(sseEvents[0].type, "task.progress");
    assert.equal(sseEvents[0].seq, undefined);
    assert.equal(broker.currentSeq(), seqBefore, "task.progress 不得推进 seq");
    assert.ok(!JSON.stringify(sseEvents[0].progress).includes("sk-1234567890abcdef"), "progress 必须脱敏");

    // 同一阶段同内容纯续租不重发
    taskService.heartbeat(t.id, {
      actorId: "pw",
      claimToken: claimed.claim_token,
      progress: { stage: "分析", detail: "Bearer sk-1234567890abcdef", pct: 20 },
    });
    assert.equal(sseEvents.length, 1, "纯续租/相同进度不应重复发 SSE");

    // 同阶段 1s 内节流
    taskService.heartbeat(t.id, {
      actorId: "pw",
      claimToken: claimed.claim_token,
      progress: { stage: "分析", detail: "步骤 2", pct: 40 },
    });
    assert.equal(sseEvents.length, 1, "同阶段 1000ms 内变更应被节流");

    // 切换 stage 立即推送
    taskService.heartbeat(t.id, {
      actorId: "pw",
      claimToken: claimed.claim_token,
      progress: { stage: "测试", detail: "运行单测", pct: 70 },
    });
    assert.equal(sseEvents.length, 2, "阶段变化应立即推送");
    assert.equal(sseEvents[1].progress.stage, "测试");
    assert.equal(sseEvents[1].progress.pct, 70);

    await waitP;
    assert.equal(waiterWoke, false, "task.progress 不得唤醒设备长轮询");

    // 前端纯逻辑：有内联 progress 原地合并，无内联 progress 降级
    const mockState = {
      tasks: [{ id: t.id, context_id: t.context_id, state: "working", progress: { stage: "旧" }, updated_at: 100 }],
      active_tasks: [{ id: t.id, context_id: t.context_id, state: "working", progress: { stage: "旧" }, updated_at: 100 }],
      threads: [{ context_id: t.context_id, updated_at: 100 }],
    };
    const fallback = applyInlineTaskProgressEvents(mockState, [{ type: "task.progress", taskId: t.id }]);
    assert.equal(fallback.handledAll, false);

    const inline = applyInlineTaskProgressEvents(mockState, [sseEvents[1]]);
    assert.equal(inline.handledAll, true);
    assert.equal(inline.patched, true);
    assert.equal(mockState.tasks[0].progress.stage, "测试");
    assert.equal(mockState.active_tasks[0].progress.pct, 70);

    // 局部 DOM patch 验证
    const subEl = {
      textContent: "旧 · W1",
      getAttribute: (k) => (k === "data-progress-ctx" ? t.context_id : k === "data-progress-tail" ? "W1" : ""),
    };
    const timeEl = {
      textContent: "1 分钟前",
      getAttribute: (k) => (k === "data-progress-time-ctx" ? t.context_id : ""),
    };
    patchHomeTaskProgressDom(
      {
        querySelectorAll: (sel) => (sel === "[data-progress-ctx]" ? [subEl] : sel === "[data-progress-time-ctx]" ? [timeEl] : []),
      },
      inline.updates
    );
    assert.match(subEl.textContent, /测试（70%）/);
    assert.match(subEl.textContent, /W1/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Web 首屏静态模块图守门（≤ 15 模块，gzip JS ≤ 160 KB，切断重型依赖静态导入）", () => {
  const webRoot = path.resolve("src/web");
  const collectStaticGraph = (entry) => {
    const seen = new Set();
    const walk = (file) => {
      const abs = path.resolve(file);
      if (seen.has(abs) || !fs.existsSync(abs)) return;
      seen.add(abs);
      const src = fs.readFileSync(abs, "utf8");
      const re = /^\s*(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.[^"']+)["']/gm;
      let m;
      while ((m = re.exec(src))) {
        walk(path.resolve(path.dirname(abs), m[1]));
      }
    };
    walk(entry);
    return seen;
  };

  const graph = collectStaticGraph(path.join(webRoot, "app.js"));
  const rels = [...graph].map((f) => path.relative(webRoot, f)).sort();
  let gzBytes = 0;
  for (const f of graph) {
    gzBytes += zlib.gzipSync(fs.readFileSync(f)).length;
  }
  assert.ok(graph.size <= 15, `首屏静态模块数超限：${graph.size} > 15 (${rels.join(", ")})`);
  assert.ok(gzBytes <= 160 * 1024, `首屏 gzip JS 超限：${gzBytes} > ${160 * 1024}`);

  const forbiddenStatic = [
    "views/schedules.js",
    "views/agents.js",
    "views/threads.js",
    "components/add-modal.js",
    "components/add-worker-modal.js",
    "components/agent-drawer.js",
    "components/device-drawer.js",
    "components/dispatch-modal.js",
    "components/schedule-drawer.js",
    "components/schedule-modal.js",
    "components/settings-drawer.js",
    "components/local-node-panel.js",
    "components/script-inputs.js",
    "components/task-action-events.js",
    "components/workflow-actions.js",
  ];
  for (const f of forbiddenStatic) {
    assert.equal(rels.includes(f), false, `app.js 静态首屏不得拖入 ${f}`);
  }
  const homeGraph = [...collectStaticGraph(path.join(webRoot, "views/home.js"))].map((f) => path.relative(webRoot, f));
  for (const f of forbiddenStatic) {
    assert.equal(homeGraph.includes(f), false, `views/home.js 不得静态导入 ${f}`);
  }
});

test("7. P0-1 & P1-1: 全入口 syncNow 严格串行防乱序覆盖、sync_requested 失败不误清脏标记、新配置变更不被 300s 退避锁死", async () => {
  const dir = makeTempDir("ah-b1-p01-");
  const workersPath = path.join(dir, "workers.json");
  fs.writeFileSync(workersPath, JSON.stringify([{ key: "wk", name: "base", command: "echo hi", platform: "cli" }]));
  const logs = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const received = [];
  let releaseFirst = null;
  let firstStartedResolve = null;
  const firstStarted = new Promise((r) => { firstStartedResolve = r; });
  let shouldFail = false;

  const daemon = new DeviceDaemon({
    configDir: dir,
    deviceId: "dev-p01",
    hubUrl: "http://127.0.0.1:1",
    token: "tok_p01",
    client: {
      async syncDevice(_devId, payload, meta) {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        const snap = {
          name: payload[0]?.name || "",
          settings_apply: meta?.capabilities?.settings_apply || null,
        };
        received.push(snap);
        try {
          if (shouldFail) throw new Error("Hub down");
          if (received.length === 1) {
            firstStartedResolve();
            await new Promise((r) => { releaseFirst = r; });
          }
          return { ok: true, hub_capabilities: { catalog_mode: true, replay_guard: true } };
        } finally {
          inFlight -= 1;
        }
      },
    },
    logger: makeQuietLogger(logs),
  });

  try {
    // 1) 慢的旧 syncNow(base) 在途时，远端改写磁盘为 new 并附带 settings_apply 回执发起第二路 syncNow()
    const pOld = daemon.syncNow({ onlyIfChanged: true });
    await firstStarted;
    fs.writeFileSync(workersPath, JSON.stringify([{ key: "wk", name: "new", command: "echo hi", platform: "cli" }]));
    const futureT = new Date(Date.now() + 3000);
    fs.utimesSync(workersPath, futureT, futureT);
    daemon._workersMtime = null;
    daemon._lastSettingsApply = { request_id: "req_1", ok: true, code: "applied" };
    const pNew = daemon.syncNow({ onlyIfChanged: false });
    // 同时模拟 sync_requested 失败路径标记脏（必须递增 generation，不得被在途旧成功清掉）
    daemon._markConfigSyncDirty({ force: true });

    releaseFirst();
    await Promise.all([pOld, pNew]);

    assert.equal(maxInFlight, 1, "全入口并发 syncNow() 在途请求数必须恒为 1");
    assert.equal(received.length, 2, "第二路请求不得吞并或复用旧快照结果");
    assert.equal(received[0].name, "base");
    assert.equal(received[1].name, "new", "Hub 最终必须收到最新配置 new，严禁被旧请求覆盖");
    assert.equal(received[1].settings_apply?.request_id, "req_1", "远端回执不得被旧请求覆盖丢失");
    assert.equal(daemon._pendingConfigSync, false);

    // 2) 在途旧请求完成前出现新脏标记时，旧请求不得误清脏标记
    let releaseHold = null;
    let holdStartedResolve = null;
    const holdStarted = new Promise((r) => { holdStartedResolve = r; });
    const origSync = daemon.client.syncDevice;
    let holdOnce = true;
    daemon.client.syncDevice = async (devId, payload, meta, opts) => {
      if (holdOnce) {
        holdOnce = false;
        holdStartedResolve();
        await new Promise((r) => { releaseHold = r; });
      }
      return origSync(devId, payload, meta, opts);
    };
    const pHold = daemon.syncNow({ onlyIfChanged: false });
    await holdStarted;
    daemon._markConfigSyncDirty({ force: true });
    releaseHold();
    await pHold;
    assert.equal(daemon._pendingConfigSync, true, "在途旧 syncNow 完成后若期间有新脏 generation，必须保留 _pendingConfigSync");
    daemon.client.syncDevice = origSync;
    await daemon.syncNow({ onlyIfChanged: false });
    assert.equal(daemon._pendingConfigSync, false);

    // 2.5) 强制补同步失败后，内容未变的 onlyIfChanged 周期探测零上传不得清除待同步标记
    const uploadsBeforeForceFail = received.length;
    shouldFail = true;
    daemon._markConfigSyncDirty({ force: true });
    await assert.rejects(() => daemon.syncNow({ onlyIfChanged: false }));
    shouldFail = false;
    const uploadsAfterForceFail = received.length;
    assert.equal(daemon._pendingConfigSync, true);
    assert.equal(daemon._pendingConfigForceSync, true);
    const skippedRes = await daemon.syncNow({ onlyIfChanged: true });
    assert.equal(skippedRes, null, "内容未变的 onlyIfChanged 探测应零上传");
    assert.equal(received.length, uploadsAfterForceFail, "零上传不应发起网络同步");
    assert.equal(daemon._pendingConfigSync, true, "零上传绝不得清除挂起的待同步标记");
    assert.equal(daemon._pendingConfigForceSync, true, "零上传绝不得清除挂起的强制补同步标记");
    await daemon.syncNow({ onlyIfChanged: false });
    assert.equal(received.length, uploadsAfterForceFail + 1);
    assert.equal(daemon._pendingConfigSync, false);
    assert.equal(daemon._pendingConfigForceSync, false);
    assert.ok(received.length > uploadsBeforeForceFail);

    // 3) P1-1: 5 次失败进入 300s 退避后，Hub 恢复 + 本地出现新配置变更，经 400ms 合并窗口后立即补发
    shouldFail = true;
    const origNow = Date.now;
    let fakeNow = origNow();
    try {
      Date.now = () => fakeNow;
      for (let i = 0; i < 5; i++) {
        daemon._markConfigSyncDirty({ force: true });
        if (i > 0) fakeNow += 300_000;
        await assert.rejects(() => daemon._flushLocalConfigChanges());
      }
      assert.equal(daemon._configSyncFailCount, 5);
      assert.ok(daemon._configSyncNextAllowedAt - fakeNow >= 299_000, "应进入 300s 退避");

      // Hub 恢复，且未超过 300s 退避：
      shouldFail = false;
      const attemptsAtBackoff = received.length;
      // 同版本在退避期内仍被跳过
      fakeNow += 2_000;
      assert.equal(await daemon._flushLocalConfigChanges(), false);
      assert.equal(received.length, attemptsAtBackoff);

      // 新配置变更到达 + 刚写入 < 400ms 仍在合并窗口内
      fs.writeFileSync(workersPath, JSON.stringify([{ key: "wk", name: "after-backoff", command: "echo hi", platform: "cli" }]));
      const tEdit = new Date(fakeNow + 5000);
      fs.utimesSync(workersPath, tEdit, tEdit);
      daemon._configSyncLastAttemptAt = fakeNow;
      assert.equal(await daemon._flushLocalConfigChanges(), false, "400ms 短合并窗口内暂不连发");

      // 推进 500ms（仍远小于 300s 退避），新版本必须立即成功同步！
      fakeNow += 500;
      assert.equal(await daemon._flushLocalConfigChanges(), true);
      assert.equal(received[received.length - 1].name, "after-backoff");
      assert.equal(daemon._configSyncFailCount, 0);
    } finally {
      Date.now = origNow;
    }
  } finally {
    daemon._pollAbort?.abort();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("8. P1-2 & P2-1 & P2-4: /state 感知 workers.json 与 broker setter 失效、不可变预序列化缓存、删设备结束长轮询 waiter", async () => {
  const dir = makeTempDir("ah-b1-p12-");
  const workersPath = path.join(dir, "workers.json");
  fs.writeFileSync(workersPath, JSON.stringify([{ key: "alpha", name: "Alpha", command: "echo ok", platform: "cli" }]));
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store, { broker });
  const { server } = startHubHttpServer({
    configDir: dir,
    hubDeviceId: "dev-p12",
    store,
    taskService,
    broker,
    ownerToken: "tok_b1_p12",
    serverSecret: "sec_b1_p12",
    listen: "127.0.0.1:0",
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = { Authorization: "Bearer tok_b1_p12" };
    store.upsertDevice({ id: "dev-p12", name: "Dev P12" });
    store.syncDeviceWorkers("dev-p12", [{ key: "alpha", name: "Alpha" }]);

    // 建缓存
    const r1 = await fetch(`${baseUrl}/api/v1/state`, { headers });
    const etag1 = r1.headers.get("etag");
    const s1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(s1.agents[0].worker_config.command, "echo ok");
    assert.equal(s1.devices[0].capabilities, undefined);

    // 1) 直接修改磁盘 workers.json（在 500ms TTL 内、无 DB 写与 broker 事件），带旧 ETag 必须返回 200 且看到新 command
    const origMtime = fs.statSync(workersPath).mtimeMs;
    fs.writeFileSync(
      workersPath,
      JSON.stringify([{ key: "alpha", name: "Alpha", command: "echo v2", platform: "cli" }])
    );
    const nextTime = new Date(Math.max(Date.now() + 2000, origMtime + 2000));
    fs.utimesSync(workersPath, nextTime, nextTime);
    const rAfterDisk = await fetch(`${baseUrl}/api/v1/state`, { headers: { ...headers, "If-None-Match": etag1 } });
    assert.equal(rAfterDisk.status, 200, "workers.json 变动必须立即失效 /api/v1/state 缓存");
    const sAfterDisk = await rAfterDisk.json();
    assert.equal(sAfterDisk.agents[0].worker_config.command, "echo v2");
    const etagAfterDisk = rAfterDisk.headers.get("etag");
    assert.notEqual(etagAfterDisk, etag1);

    // 2) broker setter（setDeviceCapabilities / setDeviceSettingsResult / setDeviceDoctorReport）立即失效缓存
    broker.setDeviceCapabilities("dev-p12", { remote_settings_enabled: true });
    const rCap = await fetch(`${baseUrl}/api/v1/state`, { headers: { ...headers, "If-None-Match": etagAfterDisk } });
    assert.equal(rCap.status, 200);
    const sCap = await rCap.json();
    assert.equal(sCap.devices[0].capabilities.remote_settings_enabled, true);
    const etagCap = rCap.headers.get("etag");

    broker.setDeviceSettingsResult("dev-p12", { request_id: "sr1", ok: true, code: "ok" });
    const rSet = await fetch(`${baseUrl}/api/v1/state`, { headers: { ...headers, "If-None-Match": etagCap } });
    assert.equal(rSet.status, 200);
    const etagSet = rSet.headers.get("etag");

    broker.setDeviceDoctorReport("dev-p12", { request_id: "dr1", summary: { ok: 1, warn: 0, fail: 0 }, checks: [] });
    const rDoc = await fetch(`${baseUrl}/api/v1/state`, { headers: { ...headers, "If-None-Match": etagSet } });
    assert.equal(rDoc.status, 200);
    const sDoc = await rDoc.json();
    assert.equal(sDoc.devices[0].doctor.request_id, "dr1");

    // 3) P2-1: 预序列化 JSON 不受内部对象引用事后篡改影响
    const rBeforeMut = await fetch(`${baseUrl}/api/v1/state`, { headers });
    const etagMut = rBeforeMut.headers.get("etag");
    const capsRef = broker.getDeviceCapabilities("dev-p12");
    capsRef.imessage_config = { supported: true, enabled: true, ready: true, targets: ["mutated@example.com"] };
    const rCached = await fetch(`${baseUrl}/api/v1/state`, { headers });
    const sCached = await rCached.json();
    assert.equal(rCached.headers.get("etag"), etagMut);
    assert.equal(JSON.stringify(sCached).includes("mutated@example.com"), false, "已缓存预序列化 JSON 不得被内部引用污染");

    // 4) P2-4: 删除设备主动结束归属 HTTP 长轮询连接（立刻返 404，不挂死到超时）并清零 _liveDevices / _liveAgents
    const curSeq = broker.currentSeq();
    const httpDevPoll = fetch(`${baseUrl}/api/v1/devices/dev-p12/poll?since=${curSeq}&timeout=30`, { headers });
    const httpAgPoll = fetch(`${baseUrl}/api/v1/agents/dev-p12--alpha/poll?since=${curSeq}&timeout=30`, { headers });
    const waitDeadline = Date.now() + 2000;
    while (Date.now() < waitDeadline && ((broker._liveDevices.get("dev-p12") || 0) < 1 || (broker._liveAgents.get("dev-p12--alpha") || 0) < 1)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(broker._liveDevices.get("dev-p12"), 1);
    assert.equal(broker._liveAgents.get("dev-p12--alpha"), 1);
    const tDel0 = Date.now();
    assert.equal((await fetch(`${baseUrl}/api/v1/devices/dev-p12`, { method: "DELETE", headers })).status, 200);
    const [devPollRes, agPollRes] = await Promise.all([httpDevPoll, httpAgPoll]);
    const delElapsedMs = Date.now() - tDel0;
    assert.equal(devPollRes.status, 404, "删设备后在途设备长轮询必须立刻返回 404 而非挂死超时");
    assert.equal(agPollRes.status, 404, "删设备后在途子 Agent 长轮询必须立刻返回 404 而非挂死超时");
    assert.ok(delElapsedMs < 2000, `删设备后长轮询返回过慢: ${delElapsedMs}ms`);
    assert.equal(broker._liveDevices.get("dev-p12") || 0, 0);
    assert.equal(broker._liveAgents.get("dev-p12--alpha") || 0, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    taskService.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("9. P1-3 & P2-3: SSE task.progress 尾部补发不吞同阶段最后进度、终态取消补发且严格上限", async () => {
  const dir = makeTempDir("ah-b1-p13-");
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store, { broker });
  try {
    store.createAgent({ id: "pw3", kind: "cloud", name: "PW3" });
    const sseEvents = [];
    broker.subscribe((ev) => sseEvents.push(ev));

    // A) 10% -> 100ms 后 90%（节流）-> 等待尾部定时器自动补发 90%
    const tA = taskService.dispatchTasks({ fromNode: "owner", to: "pw3", title: "Trailing A", inputText: "go" }).tasks[0];
    const cA = taskService.claimTaskById(tA.id, { claimant: "pw3" });
    taskService.heartbeat(tA.id, { actorId: "pw3", claimToken: cA.claim_token, progress: { stage: "跑测", pct: 10 } });
    taskService.heartbeat(tA.id, { actorId: "pw3", claimToken: cA.claim_token, progress: { stage: "跑测", pct: 90 } });
    assert.equal(sseEvents.length, 1);
    assert.equal(sseEvents[0].progress.pct, 10);
    await new Promise((r) => setTimeout(r, 1150));
    assert.equal(sseEvents.length, 2, "同阶段被节流的最后一次进度 90% 必须由尾部补发定时器送达");
    assert.equal(sseEvents[1].progress.pct, 90);

    // B) 节流挂起后任务进入终态，必须取消定时器并清理 Map，终态后不再补发旧进度
    sseEvents.length = 0;
    const tB = taskService.dispatchTasks({ fromNode: "owner", to: "pw3", title: "Cancel B", inputText: "go" }).tasks[0];
    const cB = taskService.claimTaskById(tB.id, { claimant: "pw3" });
    taskService.heartbeat(tB.id, { actorId: "pw3", claimToken: cB.claim_token, progress: { stage: "执行", pct: 20 } });
    taskService.heartbeat(tB.id, { actorId: "pw3", claimToken: cB.claim_token, progress: { stage: "执行", pct: 80 } });
    assert.equal(sseEvents.length, 1);
    assert.equal(taskService._progressPublishState.has(tB.id), true);
    taskService.complete(tB.id, { actorId: "pw3", claimToken: cB.claim_token, summary: "done", text: "ok" });
    assert.equal(taskService._progressPublishState.has(tB.id), false, "终态必须立即释放节流状态并取消待发定时器");
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(sseEvents.length, 1, "终态后严禁再发出迟到进度 80%");

    // C) P2-3: 节流 Map 严格 <= 1000 上限
    for (let i = 0; i < 1050; i++) {
      taskService._emitProgressIfChanged(
        { id: `cap_${i}`, context_id: `ctx_${i}`, to_agent_id: "pw3", state: "working" },
        {},
        { stage: "run", pct: 50 },
        Date.now()
      );
    }
    assert.ok(taskService._progressPublishState.size <= 1000, `节流 Map 大小超出上限: ${taskService._progressPublishState.size}`);
  } finally {
    taskService.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("10. P1-4 / P1-5 / P1-6 / P2-2: 前端迟到/终态进度防护、threads 自动选中转发、懒加载失败重试与安全清理", async () => {
  // P1-4: 终态任务与迟到时间戳均不得覆盖
  const st = {
    tasks: [
      { id: "t_work", context_id: "c_work", state: "working", progress: { stage: "收尾", pct: 100 }, updated_at: 300 },
      { id: "t_done", context_id: "c_done", state: "completed", progress: { stage: "完成", pct: 100 }, updated_at: 300 },
    ],
    active_tasks: [
      { id: "t_work", context_id: "c_work", state: "working", progress: { stage: "收尾", pct: 100 }, updated_at: 300 },
    ],
    threads: [{ context_id: "c_work", updated_at: 300 }],
  };
  const resStale = applyInlineTaskProgressEvents(st, [
    { type: "task.progress", taskId: "t_work", contextId: "c_work", state: "working", progress: { stage: "旧", pct: 7 }, updatedAt: 50 },
    { type: "task.progress", taskId: "t_done", contextId: "c_done", state: "working", progress: { stage: "倒退", pct: 5 }, updatedAt: 400 },
  ]);
  assert.equal(resStale.handledAll, true);
  assert.equal(resStale.patched, false);
  assert.equal(resStale.updates.length, 0);
  assert.equal(st.tasks[0].progress.pct, 100);
  assert.equal(st.tasks[1].progress.pct, 100);

  // 同批多条更新按最新时间戳选取；DOM 节点已有更大 data-progress-ts 时拒绝倒退
  const attrs = new Map([["data-progress-ctx", "c_dom"], ["data-progress-tail", "W1"], ["data-progress-ts", "200"]]);
  const elSub = {
    textContent: "当前（80%） · W1",
    getAttribute: (k) => attrs.get(k) || "",
    setAttribute: (k, v) => attrs.set(k, v),
  };
  patchHomeTaskProgressDom(
    { querySelectorAll: (sel) => (sel === "[data-progress-ctx]" ? [elSub] : []) },
    [
      { contextId: "c_dom", progress: { stage: "新", pct: 95 }, updatedAt: 250 },
      { contextId: "c_dom", progress: { stage: "旧", pct: 10 }, updatedAt: 150 },
    ]
  );
  assert.match(elSub.textContent, /新（95%）/);
  patchHomeTaskProgressDom(
    { querySelectorAll: (sel) => (sel === "[data-progress-ctx]" ? [elSub] : []) },
    [{ contextId: "c_dom", progress: { stage: "迟到", pct: 1 }, updatedAt: 100 }]
  );
  assert.match(elSub.textContent, /新（95%）/, "DOM 已有更大时间戳时不得被迟到事件倒退");

  // P1-5 / P1-6 / P2-2 关键守门静态契约校验（不依赖真实浏览器 DOM）
  const appSrc = fs.readFileSync(path.resolve("src/web/app.js"), "utf8");
  assert.ok(!appSrc.includes('store.activeTab === "threads" && store.selectedThreadId'), "P1-5: threads 分支不得提前用 selectedThreadId 过滤掉自动选中加载期的进度");
  assert.ok(appSrc.includes("lastRenderedDrawerKey = \"\""), "P1-6: 抽屉加载失败必须重置渲染 key 支持重试");
  assert.ok(appSrc.includes("lastRenderedModalKey = \"\""), "P1-6: 弹窗加载失败必须重置渲染 key 支持重试");
  assert.ok(appSrc.includes("data-retry-lazy-view"), "P1-6: 视图加载失败应提供重试按钮");
  assert.ok(appSrc.includes("resetSessionUiState()"), "P2-2: 登出/401 必须统一执行完整会话重置");
  assert.ok(appSrc.includes("clearPendingModalResets()"), "P2-2: 登出/401 必须清空未消费的弹窗重置队列");

  const homeSrc = fs.readFileSync(path.resolve("src/web/views/home.js"), "utf8");
  assert.ok(homeSrc.includes("pendingWorkflowDeferredRefresh"), "P1-6: 聚焦输入框跳过重绘后必须在失焦时补绘");
  assert.ok(
    homeSrc.includes("!getUiModule(\"workflow-actions\") && !workflowActionsLoadFailed"),
    "P1-6: workflow-actions 加载失败且失焦后也必须触发补绘展示重试按钮"
  );
  assert.ok(homeSrc.includes("data-home-retry-wf"), "P1-6: workflow-actions 加载失败必须展示可重试提示");
});

test("11. P2-5 / P2-6 / P2-7: 旧 .receipt 不误删新 .json、畸形 params_json 不崩 _listChainSubtasks 与 _aggregateHubRounds 边界", () => {
  const dir = makeTempDir("ah-b1-p25-");
  const store = new HubStore(path.join(dir, "hub.db"));
  const taskService = new TaskService(store);
  const schedules = new ScheduleService(store, taskService, {});
  try {
    // P2-5: 同名 stem 的 .receipt 是 10 分钟前的旧轮次，.json 是 10 秒前的新轮次 -> 不得误删
    const atDir = path.join(dir, "active-tasks");
    fs.mkdirSync(atDir, { recursive: true });
    const nowMs = Date.now();
    const jsonPath = path.join(atDir, "reused.json");
    const recPath = path.join(atDir, "reused.receipt");
    fs.writeFileSync(jsonPath, JSON.stringify({ taskId: "reused", pid: process.pid }));
    fs.writeFileSync(recPath, JSON.stringify({ ok: true }));
    fs.utimesSync(recPath, new Date(nowMs - 10 * 60_000), new Date(nowMs - 10 * 60_000));
    fs.utimesSync(jsonPath, new Date(nowMs - 10_000), new Date(nowMs - 10_000));
    pruneLocalArtifacts(dir, { nowMs });
    assert.equal(fs.existsSync(jsonPath), true, "旧 .receipt 不得误删新一轮 .json");
    assert.equal(fs.existsSync(recPath), true);

    // P2-6: 畸形 params_json 不触发 malformed JSON 异常
    store.db.prepare(`
      INSERT INTO tasks (id, context_id, parent_task_id, from_node, to_agent_id, title, input_text, params_json, state, source, created_at, updated_at)
      VALUES ('bad_json_sub', 'ctx_bad_json', 'root_ok', 'ldr', 'w1', 'bad', 'b', '{not-json', 'completed', 'coordinator_subtask', ?, ?)
    `).run(nowMs, nowMs);
    store.db.prepare(`
      INSERT INTO tasks (id, context_id, parent_task_id, from_node, to_agent_id, title, input_text, params_json, state, source, created_at, updated_at)
      VALUES ('good_json_sub', 'ctx_bad_json', 'root_ok', 'ldr', 'w1', 'good', 'b', ?, 'completed', 'coordinator_subtask', ?, ?)
    `).run(JSON.stringify({ _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "root_ok", enabled: true } }), nowMs, nowMs);
    const listWithCtx = taskService.coordinatorService._listChainSubtasks("root_ok", "ctx_bad_json");
    const listNoCtx = taskService.coordinatorService._listChainSubtasks("root_ok");
    assert.deepEqual(listWithCtx.map((t) => t.id), ["good_json_sub"]);
    assert.deepEqual(listNoCtx.map((t) => t.id), ["good_json_sub"]);

    // P2-7: _aggregateHubRounds 面对畸形 JSON、悬空 root_task_id、非对象引用不崩溃且不串链
    const malformedTasks = [
      { id: "bad_c", context_id: "cx", run_id: null, parent_task_id: null, to_agent_id: "ldr", source: "coordinator", state: "completed", title: "坏", coordinator_json: "{oops", coord_subtask_json: null, created_at: nowMs },
      { id: "orphan_round", context_id: "cx", run_id: null, parent_task_id: null, to_agent_id: "ldr", source: "coordinator", state: "working", title: "孤儿轮次", coordinator_json: JSON.stringify({ enabled: true, _origin: "hub:coordinator:v1", round: 2, root_task_id: "missing_root" }), coord_subtask_json: null, created_at: nowMs },
      { id: "orphan_sub", context_id: "cx", run_id: null, parent_task_id: "missing_root", to_agent_id: "w1", source: "coordinator_subtask", state: "completed", title: "孤儿子任务", coordinator_json: null, coord_subtask_json: JSON.stringify({ _origin: "hub:coordinator:v1", root_task_id: "missing_root" }), created_at: nowMs },
      { id: "valid_root", context_id: "cy", run_id: null, parent_task_id: null, to_agent_id: "ldr", source: "coordinator", state: "completed", title: "正常链", coordinator_json: JSON.stringify({ enabled: true, _origin: "hub:coordinator:v1", round: 1, root_task_id: "valid_root", status: "completed", current_round: 1, max_rounds: 3, total_subtasks: 0, finished_at: nowMs }), coord_subtask_json: null, created_at: nowMs, completed_at: nowMs },
    ];
    const agg = schedules._aggregateHubRounds({ name: "Sch", updated_at: nowMs }, malformedTasks, [], new Map(), nowMs);
    assert.equal(agg.length, 1);
    assert.equal(agg[0].id, "valid_root");
    assert.equal(agg[0].targets_summary.length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
