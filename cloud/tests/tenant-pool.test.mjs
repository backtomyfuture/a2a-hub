import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { startHubRuntime } from "../../src/core/hub-runtime.mjs";
import { PoolRateLimiter } from "../rate-limit.mjs";
import { TenantPool } from "../tenant-pool.mjs";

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

function insertTenant(db, { id, slug = id, owner_user_id = `user-${id}`, state = "active", session_epoch = 1 }) {
  db.prepare(
    "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)"
  ).run(id, slug, owner_user_id, state, session_epoch);
  return { id, slug, owner_user_id, state, session_epoch };
}

function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cloud-pool-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function makeMockRuntime({
  idle = true,
  wakeAt = null,
  reason = "",
  maintenanceAt = null,
  drainDelayMs = 0,
  stopDelayMs = 0,
  drainError = null,
  stopError = null,
  mcpEvents = null,
  wakeChannels = null,
  schedules = null,
} = {}) {
  const state = {
    idle,
    wakeAt,
    reason,
    maintenanceAt,
    drained: 0,
    stopped: 0,
    flushed: 0,
  };
  return {
    _state: state,
    store: {
      flushPresence() {
        state.flushed += 1;
      },
    },
    ...(mcpEvents ? { mcpEvents } : {}),
    ...(wakeChannels ? { wakeChannels } : {}),
    ...(schedules ? { schedules } : {}),
    isIdle() {
      return typeof state.idle === "function" ? state.idle() : state.idle;
    },
    getNextWakeAt() {
      return {
        wakeAt: state.wakeAt,
        reason: state.reason,
        maintenanceAt: state.maintenanceAt,
      };
    },
    async drain() {
      if (drainDelayMs > 0) await new Promise((r) => setTimeout(r, drainDelayMs));
      if (drainError) throw drainError;
      state.drained += 1;
    },
    async stop() {
      if (stopDelayMs > 0) await new Promise((r) => setTimeout(r, stopDelayMs));
      if (stopError) throw stopError;
      state.stopped += 1;
    },
  };
}

test("100 concurrent first acquires open DB exactly once and release cleanly without leaking refs", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const tenantA = insertTenant(db, { id: "t-a", slug: "alpha" });
  const tenantDir = path.join(dir, "tenants", tenantA.id);
  fs.mkdirSync(tenantDir, { recursive: true });

  let loadCalls = 0;
  let clock = 1_000_000;
  const runtime = makeMockRuntime({ idle: true });

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 60_000,
    autoUnload: true,
    now: () => clock,
    async load(ten) {
      loadCalls += 1;
      assert.equal(ten.id, tenantA.id);
      // 模拟异步开库延迟，确保 100 个并发请求全部命中 loading 单飞状态
      await new Promise((r) => setTimeout(r, 25));
      return runtime;
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  const handles = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      pool.acquire(tenantA, { reason: i % 2 === 0 ? "http" : "sse" })
    )
  );

  assert.equal(loadCalls, 1, "100 并发首次请求只能打开一次库");
  for (const h of handles) {
    assert.equal(h.runtime, runtime);
    assert.equal(h.generation, 1);
  }
  assert.equal(pool.getTenantStatus(tenantA.id).refs, 100);
  assert.deepEqual(pool.getTenantStatus(tenantA.id).reasonCounts, { http: 50, sse: 50 });

  // 多次调用同一 release（模拟 finish + close + abort 同时触发）只能扣减一次引用
  for (const h of handles) {
    h.release();
    h.release();
    h.release();
  }
  assert.equal(pool.getTenantStatus(tenantA.id).refs, 0);

  // dirty 标记在加载前已提交为 1，卸载后清零
  assert.equal(pool.wakeIndex.getRow(tenantA.id).dirty, 1);
  clock += 60_000;
  const evicted = await pool.evictIdle(clock);
  assert.deepEqual(evicted, [tenantA.id]);
  assert.equal(pool.getTenantStatus(tenantA.id).state, "cold");
  assert.equal(pool.wakeIndex.getRow(tenantA.id).dirty, 0);
  assert.equal(runtime._state.drained, 1);
  assert.equal(runtime._state.stopped, 1);
});

test("aborted wait during loading or draining never leaks references and draining queues without double-open", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const tenant = insertTenant(db, { id: "t-race" });
  fs.mkdirSync(path.join(dir, "tenants", tenant.id), { recursive: true });

  let loadCount = 0;
  let releaseLoad = null;
  let releaseDrain = null;
  let clock = 2_000_000;

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 1_000,
    autoUnload: true,
    now: () => clock,
    async load() {
      loadCount += 1;
      const idx = loadCount;
      if (idx === 1) {
        await new Promise((r) => {
          releaseLoad = r;
        });
      }
      return {
        id: idx,
        isIdle: () => true,
        async drain() {
          if (idx === 1) {
            await new Promise((r) => {
              releaseDrain = r;
            });
          }
        },
        async stop() {},
      };
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 1) 请求 A 触发加载，请求 B 在 loading 期间因连接中断 abort
  const ac = new AbortController();
  const pA = pool.acquire(tenant);
  const pB = pool.acquire(tenant, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await assert.rejects(pB, (err) => err.name === "AbortError" || err.code === "ABORT_ERR");

  releaseLoad();
  const hA = await pA;
  assert.equal(loadCount, 1);
  assert.equal(pool.getTenantStatus(tenant.id).refs, 1, "已取消的等待者绝不泄漏引用");
  hA.release();
  assert.equal(pool.getTenantStatus(tenant.id).refs, 0);

  // 2) 进入 draining 期间收到新请求 C：必须排队等待旧实例完全关闭后再新建二代实例，禁止双开
  clock += 2_000;
  const evictPromise = pool.evictIdle(clock);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pool.getTenantStatus(tenant.id).state, "draining");

  const pC = pool.acquire(tenant);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(loadCount, 1, "draining 期间不得并发重开第二份库");

  releaseDrain();
  await evictPromise;
  const hC = await pC;
  assert.equal(loadCount, 2);
  assert.equal(hC.generation, 2);
  assert.equal(hC.runtime.id, 2);
  hC.release();
});

test("full capacity never evicts active or within-TTL tenant; longpoll cannot exhaust wakeReservedSlots; overload sheds heavy work while protecting critical ops", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const t1 = insertTenant(db, { id: "t-1" });
  const t2 = insertTenant(db, { id: "t-2" });
  const t3 = insertTenant(db, { id: "t-3" });
  const tWake = insertTenant(db, { id: "t-wake" });
  for (const ten of [t1, t2, t3, tWake]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let clock = 5_000_000;
  const runtimes = new Map();
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 3,
    wakeReservedSlots: 1, // 2 个交互/长轮询槽 + 1 个到期保留槽
    idleTtlMs: 600_000,
    now: () => clock,
    async load(ten) {
      const rt = makeMockRuntime({ idle: true });
      runtimes.set(ten.id, rt);
      return rt;
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 占满 2 个交互槽（t1 保持活跃长连接，t2 已释放但仍在 idleTtlMs 内）
  const h1 = await pool.acquire(t1, { purpose: "longpoll", reason: "device_longpoll" });
  const h2 = await pool.acquire(t2, { purpose: "interactive", reason: "http" });
  h2.release();

  // 第 3 户交互请求无权挤走 t1 或尚在 TTL 内的 t2 -> 503 + Retry-After
  await assert.rejects(
    () => pool.acquire(t3, { purpose: "interactive" }),
    (err) => err.status === 503 && err.code === "pool_at_capacity" && err.retryAfterSec >= 1
  );
  assert.equal(pool.getTenantStatus(t1.id).state, "hot");
  assert.equal(pool.getTenantStatus(t2.id).state, "hot");

  // 到期保留槽不受长轮询耗尽影响，tWake 仍能成功唤醒进入第 3 槽！
  const hWake = await pool.acquire(tWake, { purpose: "wake", reason: "due_wake", touchActivity: false });
  assert.equal(pool.getStats().occupied, 3);
  assert.equal(pool.isOverloaded(), true);

  // 满载卸载保护：高成本操作（signup / export / fts / download）返回 503；已热户关键动作（heartbeat / approval / receipt / cancel）仍受保护
  assert.equal(pool.checkAdmission({ kind: "signup", ip: "1.2.3.4" }).status, 503);
  assert.equal(pool.checkAdmission({ kind: "export", tenantId: t1.id }).status, 503);
  assert.equal(pool.checkAdmission({ kind: "fts", tenantId: t1.id }).status, 503);
  await assert.rejects(
    () => pool.acquire(t1, { cost: "heavy", reason: "export" }),
    (err) => err.status === 503 && err.code === "pool_overloaded_shed"
  );

  for (const criticalKind of ["heartbeat", "approval", "receipt", "cancel"]) {
    assert.equal(pool.checkAdmission({ kind: criticalKind, tenantId: t1.id }).allowed, true);
    const hc = await pool.acquire(t1, { cost: "critical", reason: criticalKind });
    hc.release();
  }

  hWake.release();
  h1.release();
});

test("pre-DB-open rate limits (IP / tenant / global) and internal budgets return 429 before calling load()", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const t1 = insertTenant(db, { id: "t-rl-1" });
  const t2 = insertTenant(db, { id: "t-rl-2" });
  fs.mkdirSync(path.join(dir, "tenants", t1.id), { recursive: true });
  fs.mkdirSync(path.join(dir, "tenants", t2.id), { recursive: true });

  let clock = 10_000_000;
  let loadCalls = 0;
  const rateLimiter = new PoolRateLimiter({
    enabled: true,
    perIp: { capacity: 2, refillPerSec: 0.1 },
    perTenant: { capacity: 10, refillPerSec: 1 },
    global: { capacity: 20, refillPerSec: 1 },
    budgets: {
      dispatch: { capacity: 2, refillPerSec: 0.1 },
      fanout: { capacity: 1, refillPerSec: 0.1 },
    },
  });

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 60_000,
    rateLimiter,
    now: () => clock,
    async load() {
      loadCalls += 1;
      return makeMockRuntime();
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  const h1 = await pool.acquire(t1, { ip: "10.0.0.1" });
  h1.release();
  const h2 = await pool.acquire(t1, { ip: "10.0.0.1" });
  h2.release();
  assert.equal(loadCalls, 1);

  // 同 IP 第 3 次请求访问冷户 t2：开库前即返回 429，不调用 load()
  await assert.rejects(
    () => pool.acquire(t2, { ip: "10.0.0.1" }),
    (err) => err.status === 429 && err.code === "rate_limited_ip" && err.retryAfterSec >= 1
  );
  assert.equal(loadCalls, 1, "限频拦截发生在开库前，t2 不得被打开");

  // 内部预算（dispatch / fanout）
  assert.equal(pool.consumeBudget("fanout", { tenantId: t1.id, now: clock }).allowed, true);
  const denied = pool.consumeBudget("fanout", { tenantId: t1.id, now: clock });
  assert.equal(denied.allowed, false);
  assert.equal(denied.status, 429);
  assert.ok(denied.retryAfterSec >= 1);
});

test("non-user traffic does not extend idle TTL; unknown isIdle and dual-event in-flight timers block eviction safely", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const t1 = insertTenant(db, { id: "t-idle-1" });
  const t2 = insertTenant(db, { id: "t-idle-2" });
  fs.mkdirSync(path.join(dir, "tenants", t1.id), { recursive: true });
  fs.mkdirSync(path.join(dir, "tenants", t2.id), { recursive: true });

  let clock = 20_000_000;
  // 模拟 McpEventService 双事件（inbox.task_ready / leader.updates_ready）在途计时器与投递集合
  const mcpEvents = {
    _coalesceTimers: new Map([["sub-inbox", {}]]),
    _recheckTimers: new Map(),
    _retryTimers: new Map(),
    _inFlightControllers: new Map(),
    _inFlightDeliveryInstances: new Set(),
    _dirtyDeliveryInstances: new Set(),
    _inFlightChallenges: new Map(),
    _inFlightChallengesGlobal: 0,
    _activeOpsBySubId: new Map(),
  };

  const rt1 = makeMockRuntime({ idle: true, mcpEvents });
  const rt2 = makeMockRuntime({
    idle: () => {
      throw new Error("boom");
    },
  });

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 600_000, // 10 分钟
    autoUnload: true,
    now: () => clock,
    async load(ten) {
      return ten.id === t1.id ? rt1 : rt2;
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  const h1 = await pool.acquire(t1, { reason: "http" });
  h1.release();

  // 8 分钟后发生健康探针/静态/后台维护访问（touchActivity: false），不得刷新用户活跃时间
  clock += 480_000;
  const probe = await pool.acquire(t1, { reason: "probe", touchActivity: false });
  probe.release();
  assert.equal(pool.getTenantStatus(t1.id).lastUserActivityAt, 20_000_000);

  // 第 10 分钟到期，但 mcpEvents 仍有 inbox.task_ready 合并计时器在途 -> 默认安全阻止卸载！
  clock += 120_000;
  assert.deepEqual(await pool.evictIdle(clock), []);
  assert.ok(pool.getTenantStatus(t1.id).residencyReasons.includes("mcp_events_in_flight"));

  // 清除 inbox 计时器但挂上 leader.updates_ready 在途重试/脏重投 -> 仍阻止卸载！
  mcpEvents._coalesceTimers.clear();
  mcpEvents._retryTimers.set("sub-leader", {});
  assert.deepEqual(await pool.evictIdle(clock), []);

  mcpEvents._retryTimers.clear();
  mcpEvents._dirtyDeliveryInstances.add("inst-leader-1");
  assert.deepEqual(await pool.evictIdle(clock), []);

  // 双事件全部清空后立即按原 10 分钟空闲基线安全卸载（未被 8 分钟处的探针延长！）
  mcpEvents._dirtyDeliveryInstances.clear();
  assert.deepEqual(await pool.evictIdle(clock), [t1.id]);
  assert.equal(pool.getTenantStatus(t1.id).state, "cold");

  // rt2.isIdle() 抛异常 -> 默认安全保持常驻，绝不盲目卸载
  const h2 = await pool.acquire(t2);
  h2.release();
  clock += 1_000_000;
  assert.deepEqual(await pool.evictIdle(clock), []);
  assert.ok(pool.getTenantStatus(t2.id).residencyReasons.includes("runtime_idle_error"));
});

test("suspend isolates per-tenant state/guards, load failure backs off, drain/stop failure keeps dirty=1 and forbids reopen", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const tA = insertTenant(db, { id: "t-iso-a", slug: "alice" });
  const tB = insertTenant(db, { id: "t-iso-b", slug: "bob" });
  const tFail = insertTenant(db, { id: "t-fail" });
  const tStopErr = insertTenant(db, { id: "t-stop-err" });
  for (const ten of [tA, tB, tFail, tStopErr]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let clock = 30_000_000;
  let failAttempts = 0;

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 6,
    idleTtlMs: 1_000,
    autoUnload: true,
    loadBackoffBaseMs: 5_000,
    now: () => clock,
    async load(ten) {
      if (ten.id === tFail.id) {
        failAttempts += 1;
        if (failAttempts === 1) throw new Error("disk_busy");
      }
      if (ten.id === tStopErr.id) {
        return makeMockRuntime({ stopError: new Error("close_hung") });
      }
      return makeMockRuntime();
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 1) 同名防重放键在 A/B 两户严格隔离；撤销/冻结 A 不影响 B
  assert.equal(pool.replayStore.consumeOnce(tA.id, "oauth_code", "same-code", { now: clock }), true);
  assert.equal(pool.replayStore.consumeOnce(tB.id, "oauth_code", "same-code", { now: clock }), true);
  assert.equal(pool.replayStore.consumeOnce(tB.id, "oauth_code", "same-code", { now: clock }), false);

  const hA = await pool.acquire(tA);
  const hB = await pool.acquire(tB);
  hA.release();
  hB.release();

  await pool.suspend(tA.id);
  assert.equal(db.prepare("SELECT state FROM tenants WHERE id = ?").get(tA.id).state, "suspended");
  assert.equal(pool.getTenantStatus(tA.id).state, "cold");
  assert.equal(pool.getTenantStatus(tB.id).state, "hot");
  assert.equal(pool.replayStore.has(tB.id, "oauth_code", "same-code", clock), true, "冻结 A 不得清除 B 的防重放状态");
  await assert.rejects(() => pool.acquire(tA), (err) => err.status === 403 && err.code === "tenant_suspended");

  // 2) 加载失败进入指数退避，冷却期后自动可重试
  await assert.rejects(() => pool.acquire(tFail), /disk_busy/);
  assert.equal(pool.wakeIndex.getRow(tFail.id).dirty, 1);
  await assert.rejects(
    () => pool.acquire(tFail),
    (err) => err.status === 503 && err.code === "tenant_load_backoff" && err.retryAfterSec >= 1
  );
  clock += 5_001;
  const hRecovered = await pool.acquire(tFail);
  hRecovered.release();
  assert.equal(failAttempts, 2);

  // 3) stop() 失败保留 dirty=1 且禁止并发重开
  const hStop = await pool.acquire(tStopErr);
  hStop.release();
  clock += 2_000;
  await pool.evictIdle(clock);
  assert.equal(pool.wakeIndex.getRow(tStopErr.id).dirty, 1, "停机失败绝不能清 dirty");
  await assert.rejects(
    () => pool.acquire(tStopErr),
    (err) => err.status === 503 && err.code === "tenant_unload_failed"
  );
  assert.equal(pool.clearUnloadFault(tStopErr.id), true);
});

test("rejects relative, traversal, and symlink configDirFor paths before opening tenant DB", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);
  t.after(() => db.close());

  const t1 = insertTenant(db, { id: "t-sec-1" });
  const realTarget = path.join(dir, "real-target");
  const linkPath = path.join(dir, "link-tenant");
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, linkPath);

  for (const badDir of ["relative/path", `${dir}/../escape`, "/", linkPath]) {
    let loaded = false;
    const pool = new TenantPool({
      db,
      configDirFor: () => badDir,
      async load() {
        loaded = true;
        return makeMockRuntime();
      },
    });
    await assert.rejects(() => pool.acquire(t1));
    assert.equal(loaded, false, `非法目录 ${badDir} 不得进入 load()`);
  }
});

test("stale generation cannot overwrite newer generation wake index", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const ten = insertTenant(db, { id: "t-gen" });
  fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });

  const pool = new TenantPool({
    db,
    configDirFor: (item) => path.join(dir, "tenants", item.id),
    async load() {
      return makeMockRuntime();
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  const g1 = pool.wakeIndex.markDirtyForLoad(ten.id, 1000);
  const g2 = pool.wakeIndex.markDirtyForLoad(ten.id, 2000);
  assert.equal(g1.generation, 1);
  assert.equal(g2.generation, 2);

  // 旧代次（gen=1）回调延迟到达时必须被拒绝，不能清除 gen=2 的 dirty=1
  const staleRes = pool.wakeIndex.commitCleanUnload(ten.id, 1, { wakeAt: 9999, reason: "stale", now: 3000 });
  assert.equal(staleRes.updated, false);
  const row = pool.wakeIndex.getRow(ten.id);
  assert.equal(row.generation, 2);
  assert.equal(row.dirty, 1);
  assert.equal(row.wake_at, null);
});

test("autoUnload defaults to false: no idle eviction, yet dirty recovery, explicit suspend, stop, and capacity protection still work", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const t1 = insertTenant(db, { id: "t-def-1" });
  const t2 = insertTenant(db, { id: "t-def-2" });
  const tDirty = insertTenant(db, { id: "t-def-dirty" });
  for (const ten of [t1, t2, tDirty]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let clock = 50_000_000;
  let dirtyLoaded = 0;
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 2,
    idleTtlMs: 1_000,
    // 不传 autoUnload：默认必须关闭自动卸载
    now: () => clock,
    async load(ten) {
      if (ten.id === tDirty.id) dirtyLoaded += 1;
      return makeMockRuntime({ idle: true });
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  assert.equal(pool.autoUnload, false);
  assert.equal(pool.getStats().autoUnload, false);

  // 1) 预设 t1 / t2 已有干净索引、tDirty 为 dirty=1；autoUnload=false 模式下 runRecovery 仍必须恢复脏租户
  db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at) VALUES (?, 1, 0, NULL, '', ?)"
  ).run(t1.id, clock - 5000);
  db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at) VALUES (?, 1, 0, NULL, '', ?)"
  ).run(t2.id, clock - 5000);
  db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at) VALUES (?, 1, 1, NULL, '', ?)"
  ).run(tDirty.id, clock - 5000);
  const rec = await pool.runRecovery(clock);
  assert.equal(rec.dirty.length, 1);
  assert.equal(dirtyLoaded, 1);
  assert.equal(pool.getTenantStatus(tDirty.id).state, "hot", "autoUnload=false 恢复后保持常驻不自动卸载");

  // 2) 再加载 t1 占满 maxHot=2；即便远超 idleTtlMs 也不自动卸载，且 t2 被 503 容量保护拦截
  const h1 = await pool.acquire(t1);
  h1.release();
  clock += 3_600_000;
  assert.deepEqual(await pool.evictIdle(clock), []);
  await assert.rejects(
    () => pool.acquire(t2),
    (err) => err.status === 503 && err.code === "pool_at_capacity"
  );

  // 3) 显式 suspend(tDirty.id) 仍释放槽位并清理 dirty=0，使 t2 可接入
  await pool.suspend(tDirty.id);
  assert.equal(pool.getTenantStatus(tDirty.id).state, "cold");
  assert.equal(pool.wakeIndex.getRow(tDirty.id).dirty, 0);
  const h2 = await pool.acquire(t2);
  h2.release();

  // 4) 显式 pool.stop() 仍优雅排空、关库并清理所有租户的 dirty=0
  await pool.stop();
  assert.equal(pool.wakeIndex.getRow(t1.id).dirty, 0);
  assert.equal(pool.wakeIndex.getRow(t2.id).dirty, 0);
});

test("integrates with real startHubRuntime({ hosted: true }) and enforces drain timeout safety", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const tReal = insertTenant(db, { id: "t-hosted-real", slug: "realhost" });
  const tDrainTimeout = insertTenant(db, { id: "t-drain-timeout", slug: "draintimeout" });
  fs.mkdirSync(path.join(dir, "tenants", tReal.id), { recursive: true });
  fs.mkdirSync(path.join(dir, "tenants", tDrainTimeout.id), { recursive: true });

  let clock = 60_000_000;
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    idleTtlMs: 500,
    autoUnload: true,
    now: () => clock,
    async load(ten, { configDir }) {
      if (ten.id === tDrainTimeout.id) {
        return {
          isIdle: () => true,
          async drain() {
            return { ok: false, timedOut: true, remainingHttp: 1, remainingAsync: 0 };
          },
          async stop() {},
        };
      }
      return startHubRuntime({
        configDir,
        hosted: true,
        publicUrl: `https://${ten.slug}.example.test`,
        env: {},
        withDeviceDaemon: false,
        hostedPolicy: {
          resolveOwner: async () => null,
          beginLogin: async () => {},
          logout: async () => ({ clearCookies: [] }),
        },
        logger: { info() {}, warn() {}, error() {} },
      });
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 真实 hosted hub-runtime 挂载、健康状态检查、空闲卸载与重新加载
  const h = await pool.acquire(tReal);
  assert.equal(h.runtime.hosted, true);
  assert.equal(typeof h.runtime.handleHttpRequest, "function");
  assert.equal(typeof h.runtime.isIdle, "function");
  assert.equal(typeof h.runtime.getIdleStatus, "function");
  assert.equal(h.runtime.isIdle(clock), true);
  h.release();

  clock += 1_000;
  const evicted = await pool.evictIdle(clock);
  assert.deepEqual(evicted, [tReal.id]);
  assert.equal(pool.getTenantStatus(tReal.id).state, "cold");
  assert.equal(pool.wakeIndex.getRow(tReal.id).dirty, 0);

  // drain 返回 { ok: false, timedOut: true } 时必须视为卸载异常，保留 dirty=1 并禁止并发重开
  const hTimeout = await pool.acquire(tDrainTimeout);
  hTimeout.release();
  clock += 1_000;
  await pool.evictIdle(clock);
  assert.equal(pool.wakeIndex.getRow(tDrainTimeout.id).dirty, 1);
  await assert.rejects(
    () => pool.acquire(tDrainTimeout),
    (err) => err.status === 503 && err.code === "tenant_unload_failed"
  );
  pool.clearUnloadFault(tDrainTimeout.id);
});
