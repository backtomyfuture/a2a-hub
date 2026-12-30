import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LongPollBroker } from "../../src/core/broker.mjs";
import { RunRuntime } from "../../src/core/run-runtime.mjs";
import { HUB_SCHEDULE_OWNER, ScheduleService } from "../../src/core/schedules.mjs";
import { TaskService } from "../../src/core/task-service.mjs";
import { WorkflowService } from "../../src/core/workflow-service.mjs";
import { HubStore } from "../../src/store/db.mjs";
import { FileStore } from "../../src/store/files.mjs";
import { TenantPool } from "../tenant-pool.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TENANT_POOL_URL = pathToFileURL(path.join(REPO_ROOT, "cloud/tenant-pool.mjs")).href;
const DB_URL = pathToFileURL(path.join(REPO_ROOT, "src/store/db.mjs")).href;
const FILES_URL = pathToFileURL(path.join(REPO_ROOT, "src/store/files.mjs")).href;
const BROKER_URL = pathToFileURL(path.join(REPO_ROOT, "src/core/broker.mjs")).href;
const TASK_URL = pathToFileURL(path.join(REPO_ROOT, "src/core/task-service.mjs")).href;
const WORKFLOW_URL = pathToFileURL(path.join(REPO_ROOT, "src/core/workflow-service.mjs")).href;
const RUN_RUNTIME_URL = pathToFileURL(path.join(REPO_ROOT, "src/core/run-runtime.mjs")).href;
const SCHEDULES_URL = pathToFileURL(path.join(REPO_ROOT, "src/core/schedules.mjs")).href;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cloud-restart-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function initPlatformDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      owner_user_id TEXT UNIQUE NOT NULL,
      state TEXT NOT NULL,
      session_epoch INTEGER NOT NULL DEFAULT 1
    );
  `);
  return db;
}

function loadRealRuntime(configDir, clockFn, eventsOut = null) {
  fs.mkdirSync(configDir, { recursive: true });
  const store = new HubStore(path.join(configDir, "hub.db"));
  const fileStore = new FileStore(store, configDir);
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store);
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
  taskService.setCoordinatorDeps({ fileStore, broker });
  const serverSecret = "restart-secret-0123456789abcdef0123456789abcdef";
  const schedules = new ScheduleService(store, taskService, {
    workflowService,
    envResolver: () => ({ AH_APPROVAL_TIMEOUT_MIN: "60" }),
    serverSecret,
    logger: null,
  });
  store.setChangeHook((ev) => {
    broker.publish(ev);
    schedules.handleRunTerminalEvent(ev);
    if (eventsOut) eventsOut.push(ev);
  });

  runRuntime.reconcilePendingAdvances({ now: clockFn() });
  workflowService.reconcileRunningRuns();
  runRuntime.reconcilePendingAdvances({ now: clockFn() });
  taskService.coordinatorService.reconcilePendingFindings(clockFn());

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
    isIdle: () => true,
    async drain() {
      try {
        store.flushPresence?.();
      } catch {}
    },
    async stop() {
      taskService.stop?.();
      taskService.coordinatorService?.stop?.();
      schedules.abortInFlightChecks();
      store.close();
    },
  };
}

function seedTwoIsolatedTenants(dir, baseClock) {
  const platformDbPath = path.join(dir, "platform.db");
  const db = initPlatformDb(platformDbPath);
  db.prepare(
    "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)"
  ).run("tenant-a", "alice", "user-a", "active", 1);
  db.prepare(
    "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)"
  ).run("tenant-b", "bob", "user-b", "active", 1);

  const dirA = path.join(dir, "tenants", "tenant-a");
  const dirB = path.join(dir, "tenants", "tenant-b");

  // 租户甲（对照组）：独立助手、水位、文件、定时，在租户乙崩溃恢复全程必须保持零变化
  const rtA = loadRealRuntime(dirA, () => baseClock);
  rtA.store.createAgent({ id: "muse", kind: "cloud", name: "muse", role: "leader", enabled: true, issueToken: false });
  rtA.store.createAgent({ id: "writer", kind: "cloud", name: "writer", role: "worker", enabled: true, issueToken: false });
  rtA.store.setWatermark("muse", 7);
  const fileA = rtA.fileStore.put({
    buffer: Buffer.from("alice-private-attachment"),
    name: "alice.txt",
    mime: "text/plain",
    ownerNode: "owner",
    ttlMs: 7 * 86_400_000,
  });
  rtA.stop();

  // 租户乙（崩溃受试户）：每小时 Cron 定时 + 待触发事件，next_run_at = baseClock + 1h
  const rtB = loadRealRuntime(dirB, () => baseClock);
  rtB.store.createAgent({ id: "muse", kind: "cloud", name: "muse", role: "leader", enabled: true, issueToken: false });
  rtB.store.createAgent({ id: "writer", kind: "cloud", name: "writer", role: "worker", enabled: true, issueToken: false });
  rtB.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "bob-hourly",
    {
      driver: "hub",
      name: "乙每小时巡检",
      cron_expr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      task_template: {
        steps: [{ name: "巡检", agents: ["writer"], instruction: "定时任务执行" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseClock }
  );
  const bobHook = rtB.schedules.upsertForAgent(
    HUB_SCHEDULE_OWNER,
    "bob-hook",
    {
      driver: "hub",
      name: "乙事件触发",
      enabled: true,
      task_template: {
        trigger: { type: "event", debounce_sec: 5, max_wait_sec: 3600 },
        steps: [{ name: "处理事件", agents: ["writer"], instruction: "事件到达" }],
      },
    },
    { actor: { kind: "owner", id: "owner", authenticated: true }, now: baseClock }
  );
  const received = rtB.schedules.receiveHookEvent(
    "bob-hook",
    { key: "evt-1", payload: { title: "Alert" } },
    {
      token: bobHook.hook.token,
      now: baseClock + 3_600_000 - 5_000, // 与首个 Cron 同刻到期（baseClock + 1h）
    }
  );
  assert.equal(received.status, "scheduled");
  assert.equal(received.fire_at, baseClock + 3_600_000);
  rtB.stop();

  db.close();
  return { platformDbPath, dirA, dirB, fileAId: fileA.id };
}

function runCrashSubprocess({ platformDbPath, tenantsRoot, crashPoint, clockMs }) {
  const script = `
    import path from "node:path";
    import { DatabaseSync } from "node:sqlite";
    import { TenantPool } from ${JSON.stringify(TENANT_POOL_URL)};
    import { HubStore } from ${JSON.stringify(DB_URL)};
    import { FileStore } from ${JSON.stringify(FILES_URL)};
    import { LongPollBroker } from ${JSON.stringify(BROKER_URL)};
    import { TaskService } from ${JSON.stringify(TASK_URL)};
    import { WorkflowService } from ${JSON.stringify(WORKFLOW_URL)};
    import { RunRuntime } from ${JSON.stringify(RUN_RUNTIME_URL)};
    import { ScheduleService } from ${JSON.stringify(SCHEDULES_URL)};

    const db = new DatabaseSync(process.env.PLATFORM_DB);
    const clock = Number(process.env.CLOCK_MS);
    const crashPoint = process.env.CRASH_POINT;
    const tenantsRoot = process.env.TENANTS_ROOT;

    const load = async (tenant) => {
      const configDir = path.join(tenantsRoot, tenant.id);
      const store = new HubStore(path.join(configDir, "hub.db"));
      const fileStore = new FileStore(store, configDir);
      const broker = new LongPollBroker(store);
      const taskService = new TaskService(store);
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
      taskService.setCoordinatorDeps({ fileStore, broker });
      const schedules = new ScheduleService(store, taskService, {
        workflowService,
        envResolver: () => ({ AH_APPROVAL_TIMEOUT_MIN: "60" }),
        serverSecret: "restart-secret-0123456789abcdef0123456789abcdef",
        logger: null,
      });
      store.setChangeHook((ev) => {
        broker.publish(ev);
        schedules.handleRunTerminalEvent(ev);
      });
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
        isIdle: () => true,
        async drain() { store.flushPresence?.(); },
        async stop() {
          taskService.stop?.();
          taskService.coordinatorService?.stop?.();
          schedules.abortInFlightChecks();
          store.close();
        },
      };
    };

    const pool = new TenantPool({
      db,
      configDirFor: (ten) => path.join(tenantsRoot, ten.id),
      maxHot: 4,
      idleTtlMs: 1,
      autoUnload: true,
      now: () => clock,
      load,
      onLifecycleEvent(phase, detail) {
        if (detail.tenantId !== "tenant-b") return;
        if (crashPoint === "after_mark_dirty" && phase === "after_mark_dirty") {
          process.kill(process.pid, "SIGKILL");
        }
        if (crashPoint === "after_runtime_stop" && phase === "after_runtime_stop") {
          process.kill(process.pid, "SIGKILL");
        }
        if (crashPoint === "after_commit_wake_index" && phase === "after_commit_wake_index") {
          process.kill(process.pid, "SIGKILL");
        }
      },
    });

    const handle = await pool.acquire("tenant-b");
    if (crashPoint === "after_business_commit" || crashPoint === "after_runtime_stop") {
      // 在业务提交点真实派发当前到期任务（模拟子进程刚提交业务事务即遭遇强杀，或关库后未提交索引即遭遇强杀）
      handle.runtime.schedules.tick(clock);
      await handle.runtime.schedules.tickAsync(clock);
      if (crashPoint === "after_business_commit") {
        process.kill(process.pid, "SIGKILL");
      }
    }
    handle.release();
    await pool.evictIdle(clock + 10);
    await pool.stop();
    db.close();
  `;

  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env,
      PLATFORM_DB: platformDbPath,
      TENANTS_ROOT: tenantsRoot,
      CRASH_POINT: crashPoint,
      CLOCK_MS: String(clockMs),
    },
    encoding: "utf8",
  });
}

function assertTenantAUntouched(dirA, fileAId, now) {
  const storeA = new HubStore(path.join(dirA, "hub.db"));
  try {
    assert.equal(storeA.listTasks().length, 0, "租户甲任务列表不得被租户乙恢复污染");
    assert.equal(storeA.getWatermark("muse"), 7, "租户甲水位不得变化");
    assert.ok(storeA.getFileMeta(fileAId, now), "租户甲附件必须完整保留");
    assert.equal(storeA.listAgents().length, 2, "租户甲助手数量不变");
  } finally {
    storeA.close();
  }
}

for (const crashCase of [
  {
    name: "crash point 1: SIGKILL right after writing dirty=1 (before business commit)",
    crashPoint: "after_mark_dirty",
    crashClockOffsetMs: 3_600_000, // 到点时刻加载时在写 dirty 后即被强杀
    restartClockOffsetMs: 3_600_000,
    expectDirtyBeforeRecovery: 1,
  },
  {
    name: "crash point 2: SIGKILL right after tenant business commit (before closing tenant DB)",
    crashPoint: "after_business_commit",
    crashClockOffsetMs: 3_600_000,
    restartClockOffsetMs: 3_600_000,
    expectDirtyBeforeRecovery: 1,
  },
  {
    name: "crash point 3: SIGKILL right after closing tenant DB (before committing wake index)",
    crashPoint: "after_runtime_stop",
    crashClockOffsetMs: 3_600_000,
    restartClockOffsetMs: 3_600_000,
    expectDirtyBeforeRecovery: 1,
  },
  {
    name: "crash point 4: SIGKILL right after committing clean wake index, then restart crosses due time",
    crashPoint: "after_commit_wake_index",
    crashClockOffsetMs: 1_000, // 正常关库提交 wake_at = base + 1h，随后强杀；重启跨过到期时刻！
    restartClockOffsetMs: 3_600_000 + 30_000,
    expectDirtyBeforeRecovery: 0,
  },
]) {
  test(crashCase.name, async (t) => {
    const dir = makeTempDir(t);
    const baseClock = Date.parse("2026-07-01T00:00:00.000Z");
    const { platformDbPath, dirA, fileAId } = seedTwoIsolatedTenants(dir, baseClock);

    // 1) 在独立子进程中于指定落点 SIGKILL 强杀
    const crashRes = runCrashSubprocess({
      platformDbPath,
      tenantsRoot: path.join(dir, "tenants"),
      crashPoint: crashCase.crashPoint,
      clockMs: baseClock + crashCase.crashClockOffsetMs,
    });
    assert.equal(
      crashRes.signal,
      "SIGKILL",
      `子进程应在 ${crashCase.crashPoint} 处收到 SIGKILL（stderr=${crashRes.stderr}）`
    );

    // 2) 新进程重启：核对崩溃后平台索引脏标记，再执行启动恢复 + 到期扫描
    const db = initPlatformDb(platformDbPath);

    let clock = baseClock + crashCase.restartClockOffsetMs;
    const eventsB = [];
    const pool = new TenantPool({
      db,
      configDirFor: (ten) => path.join(dir, "tenants", ten.id),
      maxHot: 4,
      idleTtlMs: 500,
      autoUnload: true,
      prewarmLeadMs: 0,
      now: () => clock,
      load: async (ten) =>
        loadRealRuntime(path.join(dir, "tenants", ten.id), () => clock, ten.id === "tenant-b" ? eventsB : null),
    });
    t.after(async () => {
      await pool.stop();
      db.close();
    });

    const rowBefore = pool.wakeIndex.getRow("tenant-b");
    assert.ok(rowBefore, "tenant-b 唤醒索引行应存在");
    assert.equal(rowBefore.dirty, crashCase.expectDirtyBeforeRecovery);

    await pool.tick(clock);

    // 3) 核对派单数（精确 1 次 Cron + 1 次 Event Hook = 2 单，零丢失零重复！）、索引清零与下次到期时刻
    const rowAfter = pool.wakeIndex.getRow("tenant-b");
    assert.equal(rowAfter.dirty, 0, "恢复完成后 dirty 必须清零");
    assert.equal(
      rowAfter.wake_at,
      Date.parse("2026-07-01T02:00:00.000Z"),
      "下次唤醒时间应准确推进至下一小时"
    );

    const hB = await pool.acquire("tenant-b", { touchActivity: false });
    const tasksB = hB.runtime.store.listTasks();
    const cronTasks = tasksB.filter((x) => x.schedule_id === "bob-hourly");
    const hookTasks = tasksB.filter((x) => x.schedule_id === "bob-hook");
    assert.equal(cronTasks.length, 1, `${crashCase.crashPoint}: Cron 必须恰好派单 1 次，零丢单零重派`);
    assert.equal(hookTasks.length, 1, `${crashCase.crashPoint}: Event Hook 必须恰好派单 1 次，零丢单零重派`);
    const remainingPendingHooks = hB.runtime.store.listMetaByPrefix("pending_hook:");
    assert.equal(remainingPendingHooks.length, 0, "待处理事件应已清空");
    hB.release();

    // 4) 核对租户甲完全不受影响
    assertTenantAUntouched(dirA, fileAId, clock);
  });
}

test("restart recovery skips suspended/deleting tenants, rebuilds missing index rows, and supports autoEvict=false fallback", async (t) => {
  const dir = makeTempDir(t);
  const baseClock = Date.parse("2026-07-02T00:00:00.000Z");
  const { platformDbPath } = seedTwoIsolatedTenants(dir, baseClock);

  const db = initPlatformDb(platformDbPath);

  // 新增一个 suspended 租户和一个 deleting 租户，故意写入 dirty=1 与过期 wake_at，验证重启恢复严禁拉起
  db.prepare("INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)").run(
    "tenant-susp",
    "susp",
    "user-s",
    "suspended",
    1
  );
  db.prepare("INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)").run(
    "tenant-del",
    "del",
    "user-d",
    "deleting",
    1
  );

  const loadedIds = [];
  let clock = baseClock + 3_600_000;
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 100,
    autoUnload: false, // 验证默认/紧急止血开关：关闭自动卸载后，恢复的租户保持常驻不自动卸载
    prewarmLeadMs: 0,
    now: () => clock,
    load: async (ten) => {
      loadedIds.push(ten.id);
      return loadRealRuntime(path.join(dir, "tenants", ten.id), () => clock);
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 写入 suspended / deleting 的脏索引；同时不给 tenant-a / tenant-b 写索引（测试缺索引自动重建）
  db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at) VALUES (?, 1, 1, ?, 'test', ?)"
  ).run("tenant-susp", baseClock, baseClock);
  db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at) VALUES (?, 1, 1, ?, 'test', ?)"
  ).run("tenant-del", baseClock, baseClock);

  const rec = await pool.runRecovery(clock);
  assert.equal(rec.dirty.length, 0, "suspended/deleting 租户不得进入脏恢复");
  assert.deepEqual(
    rec.missing.map((x) => x.tenantId).sort(),
    ["tenant-a", "tenant-b"],
    "缺失索引的活跃租户必须被自动发现并重建"
  );
  assert.ok(!loadedIds.includes("tenant-susp"), "暂停户严禁启动业务");
  assert.ok(!loadedIds.includes("tenant-del"), "删除中户严禁启动业务");

  // autoEvict=false 止血模式：恢复后保持常驻不自动卸载
  assert.equal(pool.getTenantStatus("tenant-b").state, "hot");
  clock += 600_000;
  assert.deepEqual(await pool.evictIdle(clock), []);
  assert.equal(pool.getTenantStatus("tenant-b").state, "hot");

  // 开启 autoUnload 后即可平滑卸载回冷态并清理 dirty=0
  pool.setAutoUnload(true);
  const evicted = await pool.evictIdle(clock);
  assert.deepEqual(evicted.sort(), ["tenant-a", "tenant-b"]);
  assert.equal(pool.wakeIndex.getRow("tenant-b").dirty, 0);
});
