import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ApprovalLinkService } from "../../src/core/approval-links.mjs";
import { LongPollBroker } from "../../src/core/broker.mjs";
import { HubHealthMonitor } from "../../src/core/hub-health.mjs";
import { McpEventService } from "../../src/core/mcp-events.mjs";
import { RunRuntime } from "../../src/core/run-runtime.mjs";
import { HUB_SCHEDULE_OWNER, ScheduleService } from "../../src/core/schedules.mjs";
import { REPLAY_GUARD_LEASE_EXPIRED_ERROR, TaskService } from "../../src/core/task-service.mjs";
import { WorkflowService } from "../../src/core/workflow-service.mjs";
import { HubStore } from "../../src/store/db.mjs";
import { FileStore } from "../../src/store/files.mjs";
import { TenantPool } from "../tenant-pool.mjs";
import {
  collectRuntimeActiveReasons,
  computeTenantWakeSchedule,
  executeTenantDueWork,
} from "../wake-index.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cloud-wake-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function createPlatformDb(dir) {
  const db = new DatabaseSync(path.join(dir, "platform.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tenants (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      owner_user_id TEXT UNIQUE NOT NULL,
      state TEXT NOT NULL,
      session_epoch INTEGER NOT NULL DEFAULT 1
    );
  `);
  return db;
}

function insertTenant(db, id, slug = id) {
  const row = { id, slug, owner_user_id: `u-${id}`, state: "active", session_epoch: 1 };
  db.prepare(
    "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)"
  ).run(row.id, row.slug, row.owner_user_id, row.state, row.session_epoch);
  return row;
}

// 装配真实的主仓服务集合作为单户运行时（不启动 HTTP 监听或全局 setInterval，由假时钟精确驱动）。
function loadRealTenantRuntime(
  configDir,
  {
    clock = () => Date.now(),
    fetchFn = null,
    lookupFn = null,
    approvalTimeoutMin = 60,
    findingCoalesceMs = 4000,
    eventsOut = null,
    withMcpEvents = false,
    mcpHttpSender = null,
  } = {}
) {
  fs.mkdirSync(configDir, { recursive: true });
  const store = new HubStore(path.join(configDir, "hub.db"));
  const fileStore = new FileStore(store, configDir);
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store, { findingCoalesceMs });
  const workflowService = new WorkflowService(store, taskService, { fileStore });
  const runRuntime = new RunRuntime({
    store,
    taskService,
    workflowService,
    coordinatorService: taskService.coordinatorService,
    logger: null,
  });
  taskService.setBeforeCommitTransitionHook((ev, payload, ctx) =>
    runRuntime.recordPendingAdvanceInTx(ev, payload, ctx)
  );
  taskService.addTransitionListener((ev, payload, ctx) =>
    runRuntime.handleTransitionAfterCommit(ev, payload, ctx)
  );
  taskService.setCoordinatorDeps({ fileStore, broker, findingCoalesceMs });

  const envResolver = () => ({
    AH_APPROVAL_TIMEOUT_MIN: String(approvalTimeoutMin),
    AH_ORPHAN_TASK_MIN: "0",
    AH_OFFLINE_ALERT_MIN: "0",
  });
  const serverSecret = "test-secret-0123456789abcdef0123456789abcdef";
  const approvalLinks = new ApprovalLinkService({ store, serverSecret, envResolver });
  const schedules = new ScheduleService(store, taskService, {
    workflowService,
    envResolver,
    fetchFn,
    lookupFn,
    serverSecret,
    logger: null,
  });
  const healthMonitor = new HubHealthMonitor({ store, broker, envResolver });
  const mcpEvents = withMcpEvents
    ? new McpEventService({
        store,
        serverSecret,
        hubUrlResolver: () => "https://tenant.example.test",
        envResolver,
        httpSender: mcpHttpSender,
        now: clock,
        coalesceMs: 100,
        postReceiptRecheckMs: 200,
        retryDelaysMs: [100, 200],
        logger: null,
      })
    : null;

  store.setChangeHook((ev) => {
    broker.publish(ev);
    schedules.handleRunTerminalEvent(ev);
    mcpEvents?.handleEvent(ev);
    if (eventsOut) eventsOut.push(ev);
  });

  // 模拟 hosted 启动补偿
  runRuntime.reconcilePendingAdvances({ now: clock() });
  workflowService.reconcileRunningRuns();
  runRuntime.reconcilePendingAdvances({ now: clock() });
  taskService.coordinatorService.reconcilePendingFindings(clock());
  mcpEvents?.reconcileOnStartup();

  return {
    configDir,
    store,
    fileStore,
    broker,
    taskService,
    workflowService,
    coordinatorService: taskService.coordinatorService,
    runRuntime,
    schedules,
    approvalLinks,
    healthMonitor,
    mcpEvents,
    envResolver,
    isIdle() {
      return true;
    },
    async drain() {
      try {
        store.flushPresence?.();
      } catch {}
    },
    async stop() {
      taskService.stop?.();
      taskService.coordinatorService?.stop?.();
      mcpEvents?.stop?.();
      schedules.abortInFlightChecks();
      store.close();
    },
  };
}

function seedWorkerAgent(store, id = "writer") {
  store.createAgent({
    id,
    kind: "cloud",
    name: id,
    role: "worker",
    platform: "generic",
    enabled: true,
    issueToken: false,
  });
}

function seedLeaderAgent(store, id = "muse") {
  store.createAgent({
    id,
    kind: "cloud",
    name: id,
    role: "leader",
    platform: "generic",
    enabled: true,
    issueToken: false,
  });
}

test("resident vs hibernated parity: hub cron, multi-period skip, overlap skip, failure cooldown, and HTTP pre-check", async (t) => {
  const dir = makeTempDir(t);
  fs.mkdirSync(path.join(dir, "res"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hib"), { recursive: true });
  const dbRes = createPlatformDb(path.join(dir, "res"));
  const dbHib = createPlatformDb(path.join(dir, "hib"));

  // 2026-06-01T08:00:00+08:00 (2026-06-01T00:00:00.000Z)
  let clock = Date.parse("2026-06-01T00:00:00.000Z");

  const tRes = insertTenant(dbRes, "ten-res");
  const tHib = insertTenant(dbHib, "ten-hib");
  const dirRes = path.join(dir, "res-data");
  const dirHib = path.join(dir, "hib-data");

  let checkCallRes = 0;
  let checkCallHib = 0;
  const makeFetch = (counter) => async () => {
    const n = counter();
    // 第 1 次匹配，第 2 次空转（无新内容），第 3 次返回 500 触发失败冷却
    if (n === 1) {
      return new Response(JSON.stringify({ items: [{ id: "it-1", title: "Alpha" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (n === 2) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("upstream error", { status: 500 });
  };

  const poolRes = new TenantPool({
    db: dbRes,
    configDirFor: () => dirRes,
    maxHot: 2,
    idleTtlMs: 60_000,
    autoUnload: false, // 常驻对照组
    driveHotDueWork: true,
    now: () => clock,
    load: async () =>
      loadRealTenantRuntime(dirRes, {
        clock: () => clock,
        fetchFn: makeFetch(() => ++checkCallRes),
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
  });
  const poolHib = new TenantPool({
    db: dbHib,
    configDirFor: () => dirHib,
    maxHot: 2,
    idleTtlMs: 1_000, // 休眠实验组：1 秒即卸载
    autoUnload: true,
    prewarmLeadMs: 5_000,
    now: () => clock,
    load: async () =>
      loadRealTenantRuntime(dirHib, {
        clock: () => clock,
        fetchFn: makeFetch(() => ++checkCallHib),
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
  });
  t.after(async () => {
    await poolRes.stop();
    await poolHib.stop();
    dbRes.close();
    dbHib.close();
  });

  // 初始化相同的 Agent、Cron 定时与 HTTP 前置检查定时
  for (const [pool, ten] of [
    [poolRes, tRes],
    [poolHib, tHib],
  ]) {
    const h = await pool.acquire(ten);
    seedWorkerAgent(h.runtime.store, "writer");
    h.runtime.schedules.upsertForAgent(
      HUB_SCHEDULE_OWNER,
      "cron-daily",
      {
        driver: "hub",
        name: "每小时巡检",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        enabled: true,
        task_template: {
          steps: [{ name: "执行", agents: ["writer"], instruction: "跑巡检" }],
        },
      },
      { actor: { kind: "owner", id: "owner", authenticated: true }, now: clock }
    );
    h.runtime.schedules.upsertForAgent(
      HUB_SCHEDULE_OWNER,
      "http-check-job",
      {
        driver: "hub",
        name: "HTTP 前置检查",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        enabled: true,
        task_template: {
          check: {
            type: "http",
            url: "https://example.com/feed.json",
            pick: "$.items",
            dedup_key: "$.id",
            inject_fields: ["title"],
          },
          steps: [{ name: "整理", agents: ["writer"], instruction: "汇总变更" }],
        },
      },
      { actor: { kind: "owner", id: "owner", authenticated: true }, now: clock }
    );
    // 故意把 cron-daily 设一条 Leader 水位，验证只读计算不推进水位
    h.runtime.store.setWatermark("muse", 0);
    h.release();
  }

  // 休眠组卸载回冷态，验证 wake_at 精确指向 01:00:00Z 且水位未被推进
  clock += 2_000;
  await poolHib.tick(clock);
  assert.equal(poolHib.getTenantStatus(tHib.id).state, "cold");
  const expectedFirstRun = Date.parse("2026-06-01T01:00:00.000Z");
  assert.equal(poolHib.wakeIndex.getRow(tHib.id).wake_at, expectedFirstRun);

  // 提前 5 秒预热：00:59:55Z 仅加载进热态，严禁提前派单！
  clock = expectedFirstRun - 5_000;
  await poolHib.tick(clock);
  assert.equal(poolHib.getTenantStatus(tHib.id).state, "hot");
  {
    const hCheck = await poolHib.acquire(tHib, { touchActivity: false });
    assert.equal(hCheck.runtime.store.listTasks().length, 0, "预热 5 秒时禁止提前派单");
    assert.equal(hCheck.runtime.store.getWatermark("muse"), 0, "唤醒计算不得推进水位");
    hCheck.release();
  }

  // 1) 准点 01:00:00Z：两组均派发 cron-daily + http-check-job (matched)
  clock = expectedFirstRun;
  await poolRes.tick(clock);
  await poolHib.tick(clock);
  assert.equal(poolHib.getTenantStatus(tHib.id).state, "cold", "到期执行后休眠组应立即落盘索引并卸载");

  // 只收尾 HTTP 检查派出的那一轮（两组一致），否则后续周期一直重叠跳过、走不到空转与失败分支；cron-daily 保持 running
  for (const [pool, ten] of [
    [poolRes, tRes],
    [poolHib, tHib],
  ]) {
    const h = await pool.acquire(ten, { touchActivity: false });
    const pending = h.runtime.store.listTasks().filter((x) => x.schedule_id === "http-check-job");
    assert.equal(pending.length, 1, "首个周期 HTTP 检查命中应派单 1 次");
    const claim = h.runtime.taskService.claimTaskById(pending[0].id, { claimant: "writer", leaseSec: 60 });
    h.runtime.taskService.complete(pending[0].id, {
      actorId: "writer",
      claimToken: claim.claim_token,
      summary: "ok",
      text: "done",
    });
    h.release();
  }
  clock += 2_000;
  await poolHib.evictIdle(clock);
  assert.equal(poolHib.getTenantStatus(tHib.id).state, "cold");

  // 2) 跨越 3 小时（04:00:00Z），模拟停机/休眠跨过多个周期，同时 cron-daily 上轮仍在 running（测试 overlap_skipped + fire_once）
  clock = Date.parse("2026-06-01T04:00:00.000Z");
  await poolRes.tick(clock);
  await poolHib.tick(clock);

  // 3) 再到 05:00:00Z：http-check-job 返回 500 失败进入 60s 冷却期；验证冷却期内休眠组 wake_at 推后 60s，不空转
  clock = Date.parse("2026-06-01T05:00:00.000Z");
  await poolRes.tick(clock);
  await poolHib.tick(clock);
  assert.equal(poolHib.getTenantStatus(tHib.id).state, "cold");
  const hibRowAfterFail = poolHib.wakeIndex.getRow(tHib.id);
  assert.equal(hibRowAfterFail.wake_at, clock + 60_000, "失败冷却期应设置 60s 后重试，避免空转唤醒");
  assert.equal(hibRowAfterFail.reason, "schedule.cooldown");

  // 对比常驻组与休眠组最终状态完全一致
  const readSnapshot = async (pool, ten) => {
    const h = await pool.acquire(ten, { touchActivity: false });
    try {
      const tasks = h.runtime.store.listTasks().map((x) => ({
        schedule_id: x.schedule_id,
        state: x.state,
        source: x.source,
      }));
      const cronSch = h.runtime.store.getSchedule(HUB_SCHEDULE_OWNER, "cron-daily");
      const httpSch = h.runtime.store.getSchedule(HUB_SCHEDULE_OWNER, "http-check-job");
      return {
        tasks,
        cronNext: cronSch.next_run_at,
        cronTicks: cronSch.recent_ticks.map((tk) => tk.outcome),
        httpNext: httpSch.next_run_at,
        httpTicks: httpSch.recent_ticks.map((tk) => tk.outcome),
      };
    } finally {
      h.release();
    }
  };

  const snapRes = await readSnapshot(poolRes, tRes);
  const snapHib = await readSnapshot(poolHib, tHib);
  assert.deepEqual(snapHib, snapRes, "休眠与常驻在 Cron / 跨周期 / 重叠跳过 / HTTP 前置检查 / 冷却期上结果必须完全一致");
  assert.ok(snapHib.cronTicks.includes("skipped_overlap"));
  assert.ok(snapHib.httpTicks.includes("noop"));
  assert.ok(snapHib.httpTicks.includes("failed"));
  assert.equal(checkCallRes, 3, "常驻组应恰好执行 3 次 HTTP 检查（命中 / 空转 / 失败）");
  assert.equal(checkCallHib, 3, "休眠组检查次数须与常驻组一致");
  assert.equal(
    snapHib.tasks.filter((x) => x.schedule_id === "http-check-job").length,
    1,
    "仅命中那一次派单，空转与失败不得派单"
  );
});

test("event hooks (zero-cron silence, debounce, FIFO, overlap drop) and edge watchdog (_edge_unscheduled silence vs missed alert)", async (t) => {
  const dir = makeTempDir(t);
  const db = createPlatformDb(dir);

  let clock = Date.parse("2026-06-02T00:00:00.000Z");
  const tenant = insertTenant(db, "ten-hooks");
  const tenantDir = path.join(dir, "ten-hooks");
  const events = [];

  const pool = new TenantPool({
    db,
    configDirFor: () => tenantDir,
    maxHot: 2,
    idleTtlMs: 1_000,
    autoUnload: true,
    prewarmLeadMs: 0,
    now: () => clock,
    load: async () => loadRealTenantRuntime(tenantDir, { clock: () => clock, eventsOut: events }),
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 1) 创建无 Cron 事件触发器 + _edge_unscheduled 占位 Edge 定时 + 正常 Edge 定时
  let handle = await pool.acquire(tenant);
  seedWorkerAgent(handle.runtime.store, "writer");
  handle.runtime.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "ev-hook-1",
    {
      driver: "hub",
      name: "Webhook 触发器",
      enabled: true,
      task_template: {
        trigger: { type: "event", debounce_sec: 10, max_wait_sec: 60 },
        steps: [{ name: "处理事件", agents: ["writer"], instruction: "处理推送" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: clock }
  );

  // 最新基线回归：_edge_unscheduled 占位登记（含 enabled:false 与边界脏数据）绝不能触发立即或重复唤醒！
  handle.runtime.schedules.upsertForAgent(
    "writer",
    "edge-placeholder",
    {
      driver: "edge",
      name: "无频率占位打卡",
      enabled: false,
    },
    { actor: { kind: "agent", id: "writer", role: "worker", authenticated: true }, now: clock, requireCadenceOnNew: true }
  );
  // 额外模拟边界脏态：即使库里 _edge_unscheduled 行被误置 enabled=1 且带 last_tick_at，计算层也必须返回 null
  handle.runtime.store
    .stmt("UPDATE schedules SET enabled = 1, last_tick_at = ?, next_run_at = ? WHERE agent_id = 'writer' AND id = 'edge-placeholder'")
    .run(clock - 3_600_000, clock - 60_000);

  const schedQuiet = computeTenantWakeSchedule(handle.runtime, clock);
  assert.equal(schedQuiet.wakeAt, null, "无待触发事件的 event hook 与 _edge_unscheduled 占位登记不得产生唤醒时间");
  handle.release();

  clock += 2_000;
  await pool.evictIdle(clock);
  assert.equal(pool.getTenantStatus(tenant.id).state, "cold");
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, null);

  // 2) 推入两条带防抖的待触发事件（FIFO）与一条正常 Edge 定时（interval=10m, last_duration_ms=2m, grace_sec=30）
  handle = await pool.acquire(tenant);
  const { token } = handle.runtime.schedules.getHookAccessInfo("ev-hook-1", {
    actor: { kind: "owner", id: "owner", authenticated: true },
  });
  for (const [key, title, at] of [
    ["k-first", "First", clock],
    ["k-second", "Second", clock + 2_000],
  ]) {
    const res = handle.runtime.schedules.receiveHookEvent(
      "ev-hook-1",
      { key, payload: { title } },
      { token, now: at }
    );
    assert.equal(res.status, "scheduled");
    assert.equal(res.fire_at, at + 10_000);
  }
  handle.runtime.schedules.upsertForAgent(
    "writer",
    "edge-watch",
    {
      driver: "edge",
      name: "每 10 分钟外部打卡",
      interval_min: 10,
      grace_sec: 30,
      enabled: true,
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: clock }
  );
  // 上次打卡耗时 120s，预期下次 = clock + 10m，预期完成 = clock + 12m，宽限 30s -> missedAt = clock + 12m30s + 1
  handle.runtime.store.upsertSchedule(
    {
      id: "edge-watch",
      agent_id: "writer",
      last_tick_at: clock,
      next_run_at: clock + 600_000,
      last_duration_ms: 120_000,
      now: clock,
    },
    { eventType: null }
  );
  handle.release();

  const hookFire1 = clock + 10_000;
  const hookExpire2 = clock + 2_000 + 10_000 + 60_000;
  const edgeMissedAt = clock + 600_000 + 120_000 + 30_000 + 1;

  clock += 2_000;
  await pool.evictIdle(clock);
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, hookFire1);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "event_hook.fire");

  // 到 hookFire1：第一条 FIFO 出队派发，第二条在 +2s 后因上轮 running 延期至 expires_at+1
  clock = hookFire1;
  await pool.tick(clock);
  assert.equal(pool.getTenantStatus(tenant.id).state, "cold");
  const hookTaskCount = async () => {
    const probe = await pool.acquire(tenant, { touchActivity: false });
    try {
      return probe.runtime.store.listTasks().filter((x) => x.schedule_id === "ev-hook-1").length;
    } finally {
      probe.release();
      // 本池不代驱热租户的到期工作，探查后须卸回冷态，否则会干扰后续唤醒断言
      await pool.evictIdle((clock += 1_000));
    }
  };
  assert.equal(await hookTaskCount(), 1, "FIFO 首条到点恰好派单 1 次");

  clock = hookFire1 + 2_000;
  await pool.tick(clock);
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, hookExpire2 + 1);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "event_hook.expire");

  // 超过 max_wait_sec：第二条按原规则 dropped_overlap 并触发 schedule.hook_dropped
  clock = hookExpire2 + 1;
  await pool.tick(clock);
  assert.ok(events.some((e) => e.type === "schedule.hook_dropped"));
  assert.equal(await hookTaskCount(), 1, "超时丢弃的第二条事件不得派单");

  // 下次唤醒切换为 edge-watch 漏报监控时间（考虑了 last_duration_ms + grace_sec）
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, edgeMissedAt);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "schedule.edge_missed");

  clock = edgeMissedAt;
  await pool.tick(clock);
  const missedEvents = events.filter((e) => e.type === "schedule.missed");
  assert.equal(missedEvents.length, 1, "Edge 漏报必须准时且仅告警一次");
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, null, "告警并清理后不应残留多余唤醒");
});

test("replay_guard lease expiry reuses TaskService without re-execution; normal lease, approval timeout, coordinator deadline and pending_advance wake on time", async (t) => {
  const dir = makeTempDir(t);
  const db = createPlatformDb(dir);

  let clock = Date.parse("2026-06-03T00:00:00.000Z");
  const tenant = insertTenant(db, "ten-tasks");
  const tenantDir = path.join(dir, "ten-tasks");

  const pool = new TenantPool({
    db,
    configDirFor: () => tenantDir,
    maxHot: 2,
    idleTtlMs: 500,
    autoUnload: true,
    prewarmLeadMs: 0,
    approvalTimeoutMin: 30,
    now: () => clock,
    load: async () => loadRealTenantRuntime(tenantDir, { clock: () => clock, approvalTimeoutMin: 30 }),
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  let h = await pool.acquire(tenant);
  seedWorkerAgent(h.runtime.store, "writer");
  seedLeaderAgent(h.runtime.store, "muse");

  // 1) 带 replay_guard 的任务（即使 max_retries = 2，租约过期也必须直接 failed 且不可重试，严禁自动二次执行！）
  const guardedDispatch = h.runtime.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["writer"],
    title: "高危外部写操作",
    inputText: "执行写操作",
    maxRetries: 2,
  });
  const guardedId = guardedDispatch.tasks[0].id;
  const claimed = h.runtime.taskService.claimTaskById(guardedId, {
    claimant: "writer",
    leaseSec: 60,
  });
  h.runtime.taskService.heartbeat(guardedId, {
    actorId: "writer",
    claimToken: claimed.claim_token,
    leaseSec: 60,
    replayGuardArm: true,
  });
  // 将租约与更新时间对齐到假时钟以便确定性断言
  const guardedLeaseUntil = clock + 60_000;
  h.runtime.store.stmt("UPDATE tasks SET lease_until = ?, updated_at = ? WHERE id = ?").run(guardedLeaseUntil, clock, guardedId);

  // 对照：同样的租约与重试上限但未武装 replay_guard，过期后应重排重试
  const plainId = h.runtime.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["writer"],
    title: "普通可重试任务",
    inputText: "只读操作",
    maxRetries: 2,
  }).tasks[0].id;
  h.runtime.taskService.claimTaskById(plainId, { claimant: "writer", leaseSec: 60 });
  h.runtime.store
    .stmt("UPDATE tasks SET lease_until = ?, updated_at = ? WHERE id = ?")
    .run(guardedLeaseUntil, clock, plainId);

  // 2) 待审批任务（30 分钟后超时自动拒绝）
  const authDispatch = h.runtime.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["writer"],
    title: "待审批任务",
    inputText: "需要审批",
  });
  const authId = authDispatch.tasks[0].id;
  const authClaimed = h.runtime.taskService.claimTaskById(authId, { claimant: "writer", leaseSec: 120 });
  h.runtime.taskService.requestAuth(authId, {
    actorId: "writer",
    claimToken: authClaimed.claim_token,
    reason: "敏感命令",
  });
  h.runtime.store.stmt("UPDATE tasks SET updated_at = ? WHERE id = ?").run(clock, authId);

  // 3) 负责人协作链（20 分钟总时限）
  const coordDeadlineAt = clock + 20 * 60_000;
  const coordDispatch = h.runtime.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["muse"],
    title: "负责人协作链",
    inputText: "组织分工",
    coordinator: {
      enabled: true,
      deadline_sec: 1200,
    },
  });
  const coordRootId = coordDispatch.tasks[0].id;
  const rawCoord = h.runtime.store.getTask(coordRootId);
  const patchedParams = {
    ...rawCoord.params,
    coordinator: {
      ...rawCoord.params.coordinator,
      status: "waiting_subtasks",
      deadline_at: coordDeadlineAt,
    },
  };
  h.runtime.store
    .stmt("UPDATE tasks SET params_json = ?, state = 'completed', updated_at = ? WHERE id = ?")
    .run(JSON.stringify(patchedParams), clock, coordRootId);

  h.release();

  // 休眠：最早唤醒时间应为 guardedLeaseUntil + 1
  clock += 1_000;
  await pool.evictIdle(clock);
  assert.equal(pool.getTenantStatus(tenant.id).state, "cold");
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, guardedLeaseUntil + 1);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "task.lease_expire");

  // 推进至租约过期点：replay_guard 任务复用 TaskService.reclaimStale 转 failed(retryable=false)，绝不重入队！
  clock = guardedLeaseUntil + 1;
  await pool.tick(clock);
  {
    const checkH = await pool.acquire(tenant, { touchActivity: false });
    const tAfter = checkH.runtime.store.getTask(guardedId);
    assert.equal(tAfter.state, "failed", "带 replay_guard 的任务租约过期必须转 failed 禁止自动重跑");
    assert.equal(tAfter.retry_count, 0, "不得增加重试次数或重入 submitted 队列");
    assert.equal(tAfter.error_message, REPLAY_GUARD_LEASE_EXPIRED_ERROR);
    assert.equal(tAfter.receipt?.meta?.replay_guarded, true);
    assert.equal(tAfter.receipt?.meta?.may_have_executed, true);
    const plainAfter = checkH.runtime.store.getTask(plainId);
    assert.equal(plainAfter.state, "submitted", "无防重放保护的对照任务应重排");
    assert.equal(plainAfter.retry_count, 1);
    assert.notEqual(plainAfter.receipt?.meta?.replay_guarded, true);
    // 对照任务完成使命后移出队列，避免干扰后续唤醒时刻断言
    checkH.runtime.taskService.cancel(plainId, { actorId: "owner" });
    checkH.release();
  }

  // 再次休眠：下次唤醒时间应为 coordinator deadline_at (20m)
  await pool.evictIdle(clock);
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, coordDeadlineAt);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "coordinator.deadline");

  // 推进至 coordinator deadline_at -> 协作链自动超时收敛为 failed
  clock = coordDeadlineAt;
  await pool.tick(clock);
  {
    const checkH = await pool.acquire(tenant, { touchActivity: false });
    const rootAfter = checkH.runtime.store.getTask(coordRootId);
    assert.equal(rootAfter.params.coordinator.status, "failed");
    checkH.release();
  }

  // 再次休眠：下次唤醒时间应为审批超时 (30m + 1ms)
  await pool.evictIdle(clock);
  const approvalDue = Date.parse("2026-06-03T00:00:00.000Z") + 30 * 60_000 + 1;
  assert.equal(pool.wakeIndex.getRow(tenant.id).wake_at, approvalDue);
  assert.equal(pool.wakeIndex.getRow(tenant.id).reason, "task.approval_timeout");

  // 推进至审批超时 -> 任务自动拒绝
  clock = approvalDue;
  await pool.tick(clock);
  {
    const checkH = await pool.acquire(tenant, { touchActivity: false });
    const authAfter = checkH.runtime.store.getTask(authId);
    assert.equal(authAfter.state, "rejected");
    checkH.release();
  }
});

test("cold tenant maintenance sweeps expired files/idempotency/oauth/hook_dedup while protecting active workflow files and releasing immediately", async (t) => {
  const dir = makeTempDir(t);
  const db = createPlatformDb(dir);

  let clock = Date.parse("2026-06-04T00:00:00.000Z");
  const tenant = insertTenant(db, "ten-maint");
  const tenantDir = path.join(dir, "ten-maint");

  const pool = new TenantPool({
    db,
    configDirFor: () => tenantDir,
    maxHot: 2,
    idleTtlMs: 600_000, // 10 分钟用户空闲时间
    autoUnload: true,
    idempotencyMaxAgeMs: 60_000,
    oauthClientMaxAgeMs: 60_000,
    now: () => clock,
    load: async () => loadRealTenantRuntime(tenantDir, { clock: () => clock }),
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 准备：1 个 5 分钟过期的普通文件 + 1 个 1 分钟过期但被 running workflow 及其任务关联保护的文件 + 幂等记录 + 未用 OAuth 客户端 + hook_dedup
  const h = await pool.acquire(tenant);
  seedWorkerAgent(h.runtime.store, "writer");
  const normalFile = h.runtime.fileStore.put({
    buffer: Buffer.from("temp-report"),
    name: "report.txt",
    mime: "text/plain",
    ownerNode: "owner",
    ttlMs: 300_000,
  });
  const wfDispatched = h.runtime.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["writer"],
    title: "步骤任务",
    inputText: "处理附件",
  });
  const wfTask = wfDispatched.tasks[0];
  const wfRun = h.runtime.store.createWorkflowRun({
    id: "wf-protect-1",
    context_id: wfTask.context_id,
    title: "保护测试",
    goal_text: "保活附件",
    attachments: [],
    status: "running",
    steps: [{ name: "s1", to: ["writer"] }],
    step_states: [{ index: 0, status: "running", task_ids: [wfTask.id] }],
    now: clock,
  });
  h.runtime.store
    .stmt("UPDATE tasks SET run_id = ?, step_index = 0, state = 'working', lease_until = ? WHERE id = ?")
    .run(wfRun.id, clock + 3_600_000, wfTask.id);
  const protectedFile = h.runtime.fileStore.put({
    buffer: Buffer.from("handoff-active"),
    name: "handoff.md",
    mime: "text/markdown",
    ownerNode: "owner",
    taskId: wfTask.id,
    contextId: wfRun.context_id,
    ttlMs: 60_000,
  });
  // 将两份文件过期时间精准对齐到假时钟
  const normalExp = clock + 300_000;
  const protectedExp = clock + 60_000;
  h.runtime.store.stmt("UPDATE files SET expires_at = ? WHERE id = ?").run(normalExp, normalFile.id);
  h.runtime.store.stmt("UPDATE files SET expires_at = ? WHERE id = ?").run(protectedExp, protectedFile.id);

  // 写入幂等记录、未用 OAuth 客户端、hook_dedup
  h.runtime.store
    .stmt("INSERT INTO idempotency (scope, token_key, result_json, created_at) VALUES (?, ?, ?, ?)")
    .run("test", "k1", "{}", clock);
  h.runtime.store
    .stmt("INSERT INTO oauth_clients (client_id, client_name, created_at) VALUES (?, ?, ?)")
    .run("cli-unused", "Unused", clock);
  h.runtime.store.setMeta("hook_dedup:s1:k1", JSON.stringify({ expires_at: clock + 120_000 }));
  h.release();

  // 超过 10 分钟空闲后卸载进冷态：maintenance_at 应跳过受保护的 protectedFile，指向最早可清理项（60s+1）
  clock += 600_000;
  await pool.evictIdle(clock);
  assert.equal(pool.getTenantStatus(tenant.id).state, "cold");
  const wakeRow = pool.wakeIndex.getRow(tenant.id);
  assert.ok(wakeRow.wake_at > clock, "保护任务的租约仍在未来，不会阻塞当前维护");
  assert.ok(wakeRow.maintenance_at !== null && wakeRow.maintenance_at <= clock);

  // 执行冷库维护：清理过期普通文件、幂等、未用客户端、hook_dedup；保留受活跃工作流保护的文件；完成后立即释放回冷态！
  const maintRes = await pool.runMaintenance(clock);
  assert.equal(maintRes.length, 1);
  assert.equal(maintRes[0].status, "ok");
  assert.equal(maintRes[0].maintenance.filesRemoved, 1);
  assert.equal(maintRes[0].maintenance.idempotencyPruned, 1);
  assert.equal(maintRes[0].maintenance.oauthClientsPruned, 1);
  assert.equal(maintRes[0].maintenance.hookDedupPruned, 1);
  assert.equal(pool.getTenantStatus(tenant.id).state, "cold", "冷户维护完成后必须立即释放回冷态");
  assert.equal(pool.wakeIndex.getRow(tenant.id).maintenance_at, null, "受保护文件不得导致无限重复维护唤醒");

  // 复核磁盘和表：普通文件已删，受保护文件完好
  const verify = await pool.acquire(tenant, { touchActivity: false });
  assert.equal(verify.runtime.store.getFileMeta(normalFile.id, clock), null);
  assert.ok(verify.runtime.store.getFileMeta(protectedFile.id, clock), "活跃流程保护的文件必须留存");
  verify.release();
});

test("dual-event McpEventService delivery protects both inbox.task_ready and leader.updates_ready in-flight timers", async (t) => {
  const dir = makeTempDir(t);
  let clock = Date.parse("2026-06-05T00:00:00.000Z");
  const tenantDir = path.join(dir, "ten-mcp");

  // 构造真实的 McpEventService，挂起出站发送验证双事件在途计时器均受保护
  const rt = loadRealTenantRuntime(tenantDir, {
    clock: () => clock,
    withMcpEvents: true,
    mcpHttpSender: async () => ({ ok: true, status: 200, bodyText: "" }),
  });
  t.after(() => rt.stop());

  assert.deepEqual(collectRuntimeActiveReasons(rt, clock), []);

  // 模拟 inbox.task_ready 防抖计时器与 leader.updates_ready 复查/重试计时器
  rt.mcpEvents._coalesceTimers.set("sub-inbox-1", setTimeout(() => {}, 10_000));
  assert.ok(collectRuntimeActiveReasons(rt, clock).includes("mcp_events_in_flight"));
  clearTimeout(rt.mcpEvents._coalesceTimers.get("sub-inbox-1"));
  rt.mcpEvents._coalesceTimers.clear();

  rt.mcpEvents._recheckTimers.set("sub-leader-1", setTimeout(() => {}, 10_000));
  assert.ok(collectRuntimeActiveReasons(rt, clock).includes("mcp_events_in_flight"));
  clearTimeout(rt.mcpEvents._recheckTimers.get("sub-leader-1"));
  rt.mcpEvents._recheckTimers.clear();

  rt.mcpEvents._inFlightDeliveryInstances.add("inst-leader-updates");
  assert.ok(collectRuntimeActiveReasons(rt, clock).includes("mcp_events_in_flight"));
  rt.mcpEvents._inFlightDeliveryInstances.clear();

  assert.deepEqual(collectRuntimeActiveReasons(rt, clock), []);
});
