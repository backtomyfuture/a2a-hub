// HubStore：唯一持久化门面。schema 与序列化已拆到同目录模块。
// 对外方法签名、BEGIN IMMEDIATE / 嵌套 SAVEPOINT 与 afterCommit 语义保持不变。

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RESERVED_AGENT_IDS, isValidAgentId } from "../core/access.mjs";
import { sanitizeCommandError } from "../core/config.mjs";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import {
  capabilityFieldsFromSync,
  mergeAgentModelCapabilities,
  normalizeAgentConstraints,
  normalizeRuntimeModes,
} from "../core/capabilities.mjs";
import { normalizeThinkingLevel, normalizeThinkingLevelsList } from "../core/thinking.mjs";
import { isScriptWorker, normalizeScriptApprovalPolicy } from "../core/script-worker.mjs";
import { normalizeWorkspacesList } from "../core/workspace.mjs";
import { FILE_ID_RE, extractHubFileId } from "./files.mjs";
import {
  applyAgentMigrations,
  applyScheduleMigrations,
  applyTaskMigrations,
  applyV2ControllerMergeMigration,
  applyV3DropInternalColumnsMigration,
  applyV6PerfIndexesAndFtsMigration,
  applyWorkflowRunMigrations,
  CURRENT_SCHEMA_VERSION,
  ensurePhase7Indexes,
  SCHEMA_SQL,
} from "./schema.mjs";
import {
  deepValuesEqual,
  generateToken,
  hashToken,
  parseJson,
  randomId,
  serializeAgent,
  serializeController,
  serializeDevice,
  serializeMessage,
  serializeOAuthClient,
  serializeOAuthGrant,
  serializeSchedule,
  serializeTask,
  serializeTaskActivity,
  serializeTaskSummary,
  TASK_SUMMARY_SELECT_COLS,
  serializeWorkflowRun,
  sqlBool,
  sqlInt,
  sqlStr,
  tokenPrefix,
} from "./serialize.mjs";

export class HubStore {
  constructor(dbPath, { changeHook = null } = {}) {
    this.dbPath = dbPath;
    this.changeHook = changeHook;
    this._txDepth = 0;
    this._spSeq = 0;
    this._inTx = false;
    this._pendingNotifies = [];
    this._pendingAfterCommit = [];
    this._pendingAfterRollback = [];
    this._commitListeners = new Set();
    this._stmtCache = new Map();
    this._seq = null;
    this._authCache = new Map();
    this._dirtyDevices = new Map();
    this._dirtyAgents = new Map();
    this._dirtyOAuthGrants = new Map();
    this._dirtyOAuthClients = new Map();
    this._seenDeviceCache = new Map();
    this._seenAgentCache = new Map();
    this._seenGrantCache = new Map();
    this._seenClientCache = new Map();
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_size_limit = 16777216;");
      this.db.exec("PRAGMA cache_size = -65536;");
      this.db.exec("PRAGMA mmap_size = 268435456;");
      this.db.exec("PRAGMA temp_store = MEMORY;");
      this.db.exec("PRAGMA wal_autocheckpoint = 4000;");
      const hadExistingTables = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get()
      );
      this.db.exec(SCHEMA_SQL);
      // 仅当未记录 schema_version 或版本落后时执行增量迁移与附件回填，避免已升级库每次启动重复全表扫描。
      const rawSchemaVersion = Number(this.getMeta("schema_version", "0"));
      const schemaVersion = Number.isFinite(rawSchemaVersion) ? rawSchemaVersion : 0;
      if (schemaVersion < CURRENT_SCHEMA_VERSION) {
        if (dbPath !== ":memory:" && hadExistingTables && fs.existsSync(dbPath)) {
          // 执行不可逆迁移前先截断 WAL 并留一份 0600 备份，避免迁移异常后无回退点。
          this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          const backupPath = `${dbPath}.bak-v${schemaVersion}-${Date.now()}`;
          fs.copyFileSync(dbPath, backupPath);
          try {
            fs.chmodSync(backupPath, 0o600);
          } catch {}
        }
        this.migrateAgentsSchema();
        this.migrateV2ControllersSchema();
        this.migrateTasksSchema();
        this.migrateWorkflowRunsSchema();
        this.migrateSchedulesSchema();
        this.migrateV3InternalColumns();
        this.backfillFileLinks();
        this.migrateV6PerfSchema();
        this.setMeta("schema_version", String(CURRENT_SCHEMA_VERSION));
      }
      ensurePhase7Indexes(this.db);
      this._seq = Number(this.getMeta("seq", "0")) || 0;
      if (dbPath !== ":memory:") {
        try {
          fs.chmodSync(dbPath, 0o600);
        } catch {}
      }
    } catch (err) {
      // 任何建表/PRAGMA/迁移异常（例如损坏的 hub.db）都必须立刻关闭句柄，防止 Windows 回滚或清理目录遭遇 EPERM。
      try {
        this._stmtCache.clear();
        this.db.close();
      } catch {}
      throw err;
    }
  }

  // 缓存 StatementSync（真 LRU，容量 512），避免热点查询重复 SQL 解析与编译；设上限防止动态 IN 占位符无限增长内存。
  stmt(sql) {
    const cached = this._stmtCache.get(sql);
    if (cached) {
      this._stmtCache.delete(sql);
      this._stmtCache.set(sql, cached);
      return cached;
    }
    const prepared = this.db.prepare(sql);
    if (this._stmtCache.size >= 512) {
      const firstKey = this._stmtCache.keys().next().value;
      if (firstKey !== undefined) this._stmtCache.delete(firstKey);
    }
    this._stmtCache.set(sql, prepared);
    return prepared;
  }

  // 对参数个数 <= 16 的短动态 IN (...) 查询复用 LRU 缓存；超长动态 IN 不污染热点语句缓存。
  stmtForIn(sql, argCount = 0) {
    if (Number(argCount) <= 16) return this.stmt(sql);
    return this.db.prepare(sql);
  }

  _invalidateAuthCache() {
    if (this._authCache.size > 0) this._authCache.clear();
  }

  _putAuthCache(digest, entry) {
    if (this._authCache.size >= 512) {
      const firstKey = this._authCache.keys().next().value;
      if (firstKey !== undefined) this._authCache.delete(firstKey);
    }
    this._authCache.set(digest, entry);
  }

  _deviceSeenExtra(row) {
    if (!row || !this._dirtyDevices.size) return undefined;
    const dirtyTs = this._dirtyDevices.get(row.id);
    if (dirtyTs === undefined) return undefined;
    if (row.last_seen_at === null || row.last_seen_at === undefined || dirtyTs > Number(row.last_seen_at)) {
      return { last_seen_at: dirtyTs };
    }
    return undefined;
  }

  _agentSeenExtra(row) {
    if (!row || !this._dirtyAgents.size) return undefined;
    const dirtyTs = this._dirtyAgents.get(row.id);
    if (dirtyTs === undefined) return undefined;
    if (row.last_seen_at === null || row.last_seen_at === undefined || dirtyTs > Number(row.last_seen_at)) {
      return { last_seen_at: dirtyTs };
    }
    return undefined;
  }

  _overlayOAuthGrantSeen(grant) {
    if (!grant || !this._dirtyOAuthGrants.size) return grant;
    const dirtyTs = this._dirtyOAuthGrants.get(grant.id);
    if (dirtyTs === undefined) return grant;
    if (grant.last_used_at === null || grant.last_used_at === undefined || dirtyTs > Number(grant.last_used_at)) {
      grant.last_used_at = dirtyTs;
    }
    return grant;
  }

  _overlayOAuthClientSeen(client) {
    if (!client || !this._dirtyOAuthClients.size) return client;
    const dirtyTs = this._dirtyOAuthClients.get(client.client_id);
    if (dirtyTs === undefined) return client;
    if (client.last_used_at === null || client.last_used_at === undefined || dirtyTs > Number(client.last_used_at)) {
      client.last_used_at = dirtyTs;
    }
    return client;
  }

  migrateAgentsSchema() {
    applyAgentMigrations(this.db);
  }

  migrateV2ControllersSchema() {
    applyV2ControllerMergeMigration(this.db);
  }

  migrateTasksSchema() {
    applyTaskMigrations(this.db);
  }

  migrateWorkflowRunsSchema() {
    applyWorkflowRunMigrations(this.db);
  }

  migrateSchedulesSchema() {
    applyScheduleMigrations(this.db);
  }

  migrateV3InternalColumns() {
    applyV3DropInternalColumnsMigration(this.db);
  }

  migrateV6PerfSchema() {
    applyV6PerfIndexesAndFtsMigration(this.db);
  }

  checkpointWal(mode = "PASSIVE") {
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(String(mode || "").toUpperCase())
      ? String(mode).toUpperCase()
      : "PASSIVE";
    this.db.exec(`PRAGMA wal_checkpoint(${safeMode});`);
    if (safeMode === "PASSIVE") {
      try {
        this.db.exec("PRAGMA optimize;");
      } catch {}
    }
  }

  pruneIdempotency(maxAgeMs = 7 * 24 * 3600 * 1000, now = Date.now()) {
    const cutoff = now - Math.max(Number(maxAgeMs || 0), 60_000);
    const res = this.stmt("DELETE FROM idempotency WHERE created_at < ?").run(cutoff);
    return res.changes;
  }

  close() {
    try {
      this.flushPresence();
    } catch {}
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {}
    try {
      this.checkpointWal("TRUNCATE");
    } catch {}
    this._stmtCache.clear();
    this._authCache.clear();
    this.db.close();
  }

  setChangeHook(hook) {
    this.changeHook = hook;
  }

  addCommitListener(fn) {
    if (typeof fn !== "function") return () => {};
    this._commitListeners.add(fn);
    return () => {
      this._commitListeners.delete(fn);
    };
  }

  _runCommitListeners() {
    if (!this._commitListeners.size) return;
    for (const fn of [...this._commitListeners]) {
      try {
        fn();
      } catch {}
    }
  }

  // 所有核心写操作共用唯一串行事务封装；嵌套调用使用 SQLite SAVEPOINT 实现局部回滚，变更事件与后置钩子仅在顶层 COMMIT 成功后触发。
  transaction(fn) {
    if (this._txDepth > 0) {
      const sp = `sp_${++this._spSeq}`;
      const notifyMark = this._pendingNotifies.length;
      const hookMark = this._pendingAfterCommit.length;
      const rollbackMark = this._pendingAfterRollback.length;
      this.db.exec(`SAVEPOINT ${sp}`);
      this._txDepth += 1;
      this._inTx = true;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        this._txDepth -= 1;
        this._inTx = this._txDepth > 0;
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {}
        this._pendingNotifies.length = notifyMark;
        this._pendingAfterCommit.length = hookMark;
        const rollbackHooks = this._pendingAfterRollback.splice(rollbackMark);
        this._seq = null;
        this._invalidateAuthCache();
        this._txDepth -= 1;
        this._inTx = this._txDepth > 0;
        this._runTransactionHooks(rollbackHooks);
        throw err;
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    this._txDepth = 1;
    this._inTx = true;
    let result;
    let events = [];
    let hooks = [];
    try {
      result = fn();
      this.db.exec("COMMIT");
      // COMMIT 后立刻把事件与后置钩子队列同时快照移出，防止 notify 回调内开启并回滚新事务时误清 pending afterCommit
      events = this._pendingNotifies.splice(0, this._pendingNotifies.length);
      hooks = this._pendingAfterCommit.splice(0, this._pendingAfterCommit.length);
      this._pendingAfterRollback.length = 0;
      this._txDepth = 0;
      this._inTx = false;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      this._pendingNotifies.length = 0;
      this._pendingAfterCommit.length = 0;
      const rollbackHooks = this._pendingAfterRollback.splice(0);
      this._seq = null;
      this._invalidateAuthCache();
      this._txDepth = 0;
      this._inTx = false;
      this._runTransactionHooks(rollbackHooks);
      throw err;
    }
    this._runCommitListeners();
    this._runNotifies(events);
    this._runTransactionHooks(hooks);
    return result;
  }

  afterCommit(fn) {
    if (typeof fn !== "function") return;
    if (this._txDepth > 0) {
      this._pendingAfterCommit.push(fn);
      return;
    }
    try {
      fn();
    } catch {}
  }

  afterRollback(fn) {
    if (typeof fn !== "function") return;
    if (this._txDepth > 0) {
      this._pendingAfterRollback.push(fn);
    }
  }

  _runTransactionHooks(hooks) {
    if (!hooks?.length) return;
    for (const hook of hooks) {
      try {
        hook();
      } catch {}
    }
  }

  emitChange(event) {
    if (!event) return;
    if (this._inTx) {
      this._pendingNotifies.push(event);
      return;
    }
    if (typeof this.changeHook === "function") {
      try {
        this.changeHook(event);
      } catch {}
    }
  }

  _runNotifies(events) {
    if (!events?.length || typeof this.changeHook !== "function") return;
    for (const ev of events) {
      try {
        this.changeHook(ev);
      } catch {}
    }
  }

  // ---- Meta & 单调序号 ----

  getMeta(key, defaultValue = null) {
    const row = this.stmt("SELECT value FROM meta WHERE key = ?").get(String(key));
    return row ? row.value : defaultValue;
  }

  setMeta(key, value) {
    const k = String(key);
    const v = String(value);
    this.stmt(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(k, v);
    if (k === "seq") {
      this._seq = Number(v) || 0;
    }
  }

  deleteMeta(key) {
    const res = this.stmt("DELETE FROM meta WHERE key = ?").run(String(key));
    return Number(res?.changes || 0) > 0;
  }

  listMetaByPrefix(prefix) {
    const p = String(prefix || "");
    if (!p) {
      return this.stmt("SELECT key, value FROM meta").all();
    }
    // 使用 Unicode 标量值计算严格上界，既命中 PRIMARY KEY 范围索引又规避 LIKE 默认大小写不敏感与通配符转义隐患。
    const codePoints = Array.from(p, (ch) => ch.codePointAt(0));
    let upper = null;
    for (let i = codePoints.length - 1; i >= 0; i--) {
      let cp = codePoints[i];
      if (cp >= 0x10ffff) continue;
      cp += 1;
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000;
      upper = codePoints.slice(0, i).map((c) => String.fromCodePoint(c)).join("") + String.fromCodePoint(cp);
      break;
    }
    if (upper === null) {
      return this.stmt("SELECT key, value FROM meta WHERE key >= ?").all(p);
    }
    return this.stmt("SELECT key, value FROM meta WHERE key >= ? AND key < ?").all(p, upper);
  }

  syncSeq() {
    const raw = this.getMeta("seq", "0");
    this._seq = Number(raw) || 0;
    return this._seq;
  }

  currentSeq() {
    if (this._seq !== null) return this._seq;
    return this.syncSeq();
  }

  nextSeq() {
    const row = this.stmt(`
      INSERT INTO meta (key, value) VALUES ('seq', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
      RETURNING CAST(value AS INTEGER) AS seq
    `).get();
    this._seq = Number(row.seq);
    return this._seq;
  }

  // ---- Auth Lookup & Touch ----

  authenticateOAuthAccessToken(rawToken, now = Date.now(), { recordUsage = true } = {}) {
    const result = this._lookupOAuthAccessToken(rawToken, now);
    if (result.ok && recordUsage) this.recordOAuthUsage(result, now);
    return result;
  }

  recordOAuthUsage({ oauthGrantId, oauthClientId }, now) {
    this.touchOAuthGrantUsed(oauthGrantId, now);
    this.touchOAuthClientUsed(oauthClientId, now);
  }

  _lookupOAuthAccessToken(rawToken, now) {
    const token = String(rawToken || "").trim();
    if (!token || !token.startsWith("ah_oa_")) {
      return { ok: false, error: "invalid_token" };
    }
    const digest = hashToken(token);
    const cached = this._authCache.get(digest);
    if (cached && cached.kind === "oauth" && Date.now() - cached.cachedAt < 10_000) {
      if (cached.tokenExpiresAt === null || cached.tokenExpiresAt <= now) {
        this._authCache.delete(digest);
        return { ok: false, error: "invalid_token" };
      }
      if (cached.result.actorType === "agent") {
        const extra = this._agentSeenExtra(cached.result.agent);
        return {
          ...cached.result,
          agent: { ...cached.result.agent, ...(extra || {}) },
        };
      }
      return {
        ...cached.result,
        ...(cached.result.controller ? { controller: { ...cached.result.controller } } : {}),
      };
    }

    const row = this.stmt("SELECT * FROM oauth_grants WHERE access_token_hash = ? LIMIT 1").get(digest);
    if (!row || row.revoked_at !== null) {
      return { ok: false, error: "invalid_token" };
    }
    const tokenExpiresAt = row.access_token_expires_at === null ? null : Number(row.access_token_expires_at);
    if (tokenExpiresAt === null || tokenExpiresAt <= now) {
      return { ok: false, error: "invalid_token" };
    }
    const agentRow = this.stmt("SELECT * FROM agents WHERE id = ?").get(String(row.actor_id));
    if (!agentRow || agentRow.kind === "device-worker") {
      return { ok: false, error: "invalid_token" };
    }
    if (agentRow.kind === "controller") {
      const meta = parseJson(agentRow.metadata_json, {});
      if (!agentRow.enabled || meta?.revoked_at) {
        return { ok: false, error: "invalid_token" };
      }
      // 直接基于已查出的 agentRow 构造控制端投影，消除二次查询与冗余 9 列 JSON 反序列化。
      const result = {
        ok: true,
        actorType: "controller",
        controller: serializeController(agentRow),
        viaOAuth: true,
        oauthGrantId: row.id,
        oauthClientId: row.client_id,
      };
      this._putAuthCache(digest, { kind: "oauth", tokenExpiresAt, cachedAt: Date.now(), result });
      return result;
    }
    const agent = serializeAgent(agentRow, this._agentSeenExtra(agentRow));
    const result = {
      ok: true,
      actorType: "agent",
      agent,
      viaOAuth: true,
      oauthGrantId: row.id,
      oauthClientId: row.client_id,
    };
    this._putAuthCache(digest, { kind: "oauth", tokenExpiresAt, cachedAt: Date.now(), result });
    return result;
  }

  authenticateToken(rawToken, now = Date.now()) {
    const token = String(rawToken || "").trim();
    if (!token) return null;
    if (token.startsWith("ah_oa_")) {
      const oa = this.authenticateOAuthAccessToken(token, now);
      if (!oa.ok) return null;
      const { ok: _ok, ...rest } = oa;
      return rest;
    }
    const digest = hashToken(token);
    const cached = this._authCache.get(digest);
    if (cached && cached.kind === "static" && Date.now() - cached.cachedAt < 10_000) {
      if (cached.result.actorType === "device") {
        const extra = this._deviceSeenExtra(cached.result.device);
        return { actorType: "device", device: { ...cached.result.device, ...(extra || {}) } };
      }
      const extra = this._agentSeenExtra(cached.result.agent);
      return { actorType: "agent", agent: { ...cached.result.agent, ...(extra || {}) } };
    }

    // 按令牌前缀精确路由：ah_ag_ 仅查 agents，ah_dev_ 仅查 devices，消除无效跨表查询。
    if (token.startsWith("ah_ag_")) {
      const ag = this.stmt("SELECT * FROM agents WHERE token_hash = ? AND kind != 'controller' LIMIT 1").get(digest);
      if (!ag) return null;
      const result = { actorType: "agent", agent: serializeAgent(ag, this._agentSeenExtra(ag)) };
      this._putAuthCache(digest, { kind: "static", cachedAt: Date.now(), result });
      return result;
    }
    if (token.startsWith("ah_dev_")) {
      const dev = this.stmt("SELECT * FROM devices WHERE token_hash = ? LIMIT 1").get(digest);
      if (!dev) return null;
      const result = { actorType: "device", device: serializeDevice(dev, this._deviceSeenExtra(dev)) };
      this._putAuthCache(digest, { kind: "static", cachedAt: Date.now(), result });
      return result;
    }

    const dev = this.stmt("SELECT * FROM devices WHERE token_hash = ? LIMIT 1").get(digest);
    if (dev) {
      const result = { actorType: "device", device: serializeDevice(dev, this._deviceSeenExtra(dev)) };
      this._putAuthCache(digest, { kind: "static", cachedAt: Date.now(), result });
      return result;
    }
    const ag = this.stmt("SELECT * FROM agents WHERE token_hash = ? AND kind != 'controller' LIMIT 1").get(digest);
    if (ag) {
      const result = { actorType: "agent", agent: serializeAgent(ag, this._agentSeenExtra(ag)) };
      this._putAuthCache(digest, { kind: "static", cachedAt: Date.now(), result });
      return result;
    }
    return null;
  }

  touchDeviceSeen(deviceId, ts = Date.now(), minIntervalMs = 10_000) {
    const id = String(deviceId || "");
    if (!id) return;
    const nextTs = sqlInt(ts, Date.now());
    if (Number(minIntervalMs) <= 0) {
      const res = this.stmt("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(nextTs, id);
      this._dirtyDevices.delete(id);
      if (res.changes > 0) {
        this._seenDeviceCache.set(id, nextTs);
        this._runCommitListeners();
      }
      return;
    }
    let prev = this._dirtyDevices.get(id) ?? this._seenDeviceCache.get(id);
    if (prev === undefined) {
      const row = this.stmt("SELECT last_seen_at FROM devices WHERE id = ?").get(id);
      if (!row) return;
      prev = row.last_seen_at ?? 0;
      this._seenDeviceCache.set(id, prev);
    }
    if (prev && nextTs - Number(prev) < minIntervalMs) return;
    this._dirtyDevices.set(id, nextTs);
    this._seenDeviceCache.set(id, nextTs);
    this._runCommitListeners();
  }

  touchAgentSeen(agentId, ts = Date.now(), minIntervalMs = 10_000) {
    const id = String(agentId || "");
    if (!id) return;
    const nextTs = sqlInt(ts, Date.now());
    if (Number(minIntervalMs) <= 0) {
      const res = this.stmt("UPDATE agents SET last_seen_at = ? WHERE id = ? AND kind != 'controller'").run(nextTs, id);
      this._dirtyAgents.delete(id);
      if (res.changes > 0) {
        this._seenAgentCache.set(id, { isController: false, ts: nextTs });
        this._runCommitListeners();
      }
      return;
    }
    let cached = this._seenAgentCache.get(id);
    if (!cached) {
      const row = this.stmt("SELECT kind, last_seen_at FROM agents WHERE id = ?").get(id);
      if (!row) return;
      cached = { isController: row.kind === "controller", ts: row.last_seen_at ?? 0 };
      this._seenAgentCache.set(id, cached);
    }
    if (cached.isController) return;
    const prev = this._dirtyAgents.get(id) ?? cached.ts;
    if (prev && nextTs - Number(prev) < minIntervalMs) return;
    this._dirtyAgents.set(id, nextTs);
    cached.ts = nextTs;
    this._runCommitListeners();
  }

  // 将内存缓冲的心跳/使用时间戳合并为单次事务落盘，避免每次长轮询或 OAuth 请求触发独立 WAL 写。
  // 先快照再于事务成功提交后清理对应条目，避免 COMMIT 异常时丢失时间戳或误清提交期间的新写入。
  flushPresence() {
    if (
      this._dirtyDevices.size === 0 &&
      this._dirtyAgents.size === 0 &&
      this._dirtyOAuthGrants.size === 0 &&
      this._dirtyOAuthClients.size === 0
    ) {
      return 0;
    }
    const devBatch = [...this._dirtyDevices.entries()];
    const agBatch = [...this._dirtyAgents.entries()];
    const grantBatch = [...this._dirtyOAuthGrants.entries()];
    const clientBatch = [...this._dirtyOAuthClients.entries()];
    const updated = this.transaction(() => {
      let count = 0;
      if (devBatch.length > 0) {
        const stmt = this.stmt(
          "UPDATE devices SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)"
        );
        for (const [id, ts] of devBatch) {
          count += Number(stmt.run(ts, id, ts).changes || 0);
        }
      }
      if (agBatch.length > 0) {
        const stmt = this.stmt(
          "UPDATE agents SET last_seen_at = ? WHERE id = ? AND kind != 'controller' AND (last_seen_at IS NULL OR last_seen_at <= ?)"
        );
        for (const [id, ts] of agBatch) {
          count += Number(stmt.run(ts, id, ts).changes || 0);
        }
      }
      if (grantBatch.length > 0) {
        const stmt = this.stmt(
          "UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)"
        );
        for (const [id, ts] of grantBatch) {
          count += Number(stmt.run(ts, id, ts).changes || 0);
        }
      }
      if (clientBatch.length > 0) {
        const stmt = this.stmt(
          "UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ? AND (last_used_at IS NULL OR last_used_at <= ?)"
        );
        for (const [id, ts] of clientBatch) {
          count += Number(stmt.run(ts, id, ts).changes || 0);
        }
      }
      return count;
    });
    for (const [id, ts] of devBatch) {
      if (this._dirtyDevices.get(id) === ts) this._dirtyDevices.delete(id);
    }
    for (const [id, ts] of agBatch) {
      if (this._dirtyAgents.get(id) === ts) this._dirtyAgents.delete(id);
    }
    for (const [id, ts] of grantBatch) {
      if (this._dirtyOAuthGrants.get(id) === ts) this._dirtyOAuthGrants.delete(id);
    }
    for (const [id, ts] of clientBatch) {
      if (this._dirtyOAuthClients.get(id) === ts) this._dirtyOAuthClients.delete(id);
    }
    return updated;
  }

  // ---- Controllers（OAuth 控制端，已并入 agents 表 kind='controller'） ----

  getController(id) {
    if (!id) return null;
    const row = this.stmt("SELECT * FROM agents WHERE id = ? AND kind = 'controller'").get(String(id));
    return serializeController(row);
  }

  listControllers() {
    return this.stmt("SELECT * FROM agents WHERE kind = 'controller' ORDER BY created_at DESC")
      .all()
      .map((row) => serializeController(row));
  }

  createController({ name, id } = {}) {
    return this.transaction(() => {
      const trimmed = String(name || "").trim() || "OAuth 控制端";
      const safeName = trimmed.slice(0, 80);
      const controllerId = String(id || "").trim() || randomId("ctl");
      if (controllerId === "owner" || controllerId === "__hub__" || !/^[A-Za-z0-9_-]{1,64}$/.test(controllerId)) {
        const err = new Error("控制端凭证 id 不合法");
        err.statusCode = 400;
        err.code = "invalid_id";
        throw err;
      }
      if (this.getAgent(controllerId) || this.getDevice(controllerId)) {
        const err = new Error("控制端 id 与已有 Agent 或电脑冲突");
        err.statusCode = 409;
        err.code = "id_conflict";
        throw err;
      }
      const now = Date.now();
      this.stmt(`
        INSERT INTO agents (
          id, kind, device_id, worker_key, name, role, platform, summary, note,
          skills_json, tools_json, models_json, capabilities_reported, model_catalog_json,
          runtime_modes_json, constraints_json, default_model, detected_model,
          default_thinking, thinking_levels_json, approval_policy,
          transport, poll_interval_min, webhook_url, webhook_secret, webhook_header,
          token_hash, token_prefix, metadata_json, enabled,
          last_seen_at, created_at, updated_at
        ) VALUES (?, 'controller', NULL, '', ?, 'leader', 'generic', '', '', '[]', '[]', '[]', 0, '[]', '[]', '[]', '', '', '', '[]', 'never', 'poll', 5, '', '', 'X-A2A-Signature', NULL, '', '{}', 1, NULL, ?, ?)
      `).run(controllerId, safeName, sqlInt(now), sqlInt(now));
      this._seenAgentCache.set(controllerId, { isController: true, ts: 0 });
      this._invalidateAuthCache();
      return { controller: this.getController(controllerId) };
    });
  }

  revokeController(id) {
    return this.transaction(() => {
      const existing = this.getController(id);
      if (!existing) return null;
      if (existing.revoked) return existing;
      const now = Date.now();
      this.stmt(`
        UPDATE agents
        SET enabled = 0,
            token_hash = NULL,
            token_prefix = '',
            metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.revoked_at', ?),
            updated_at = ?
        WHERE id = ? AND kind = 'controller'
      `).run(sqlInt(now), sqlInt(now), existing.id);
      this.revokeOAuthGrantsByActor(existing.id, now);
      this.stmt("DELETE FROM schedules WHERE agent_id = ?").run(existing.id);
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      this.emitChange({ type: "schedule.deleted", seq, agentId: existing.id });
      return this.getController(existing.id);
    });
  }

  // 查找同一 OAuth client_id 下仍活跃的控制端，避免重复授权刷出多余控制端行。
  findActiveOAuthControllerByClientId(clientId) {
    const cid = String(clientId || "").trim();
    if (!cid) return null;
    const row = this.stmt(`
      SELECT a.*
      FROM agents a
      INNER JOIN oauth_grants g
        ON g.actor_id = a.id
      WHERE g.client_id = ?
        AND a.kind = 'controller'
        AND a.enabled = 1
        AND a.token_hash IS NULL
      ORDER BY a.updated_at DESC, a.created_at DESC
      LIMIT 1
    `).get(cid);
    return serializeController(row);
  }

  renameController(id, name) {
    return this.transaction(() => {
      const existing = this.getController(id);
      if (!existing || existing.revoked) return null;
      const trimmed = String(name || "").trim().slice(0, 80);
      if (!trimmed || trimmed === existing.name) return existing;
      const now = Date.now();
      this.stmt(
        "UPDATE agents SET name = ?, updated_at = ? WHERE id = ? AND kind = 'controller'"
      ).run(trimmed, sqlInt(now), existing.id);
      this._invalidateAuthCache();
      return this.getController(existing.id);
    });
  }

  resolveActorName(actorId) {
    const id = String(actorId || "").trim();
    if (!id || id === "owner") return "机主";
    const agent = this.getAgent(id);
    if (agent) return agent.name;
    return id;
  }


  // ---- Devices ----

  upsertDevice(input) {
    return this.transaction(() => {
      const now = Date.now();
      const id = String(input.id).trim();
      const existing = this.stmt("SELECT * FROM devices WHERE id = ?").get(id);
      if (!existing && this.getController(id)) {
        const err = new Error(`电脑 id 与已有控制端冲突: ${id}`);
        err.statusCode = 409;
        err.code = "id_conflict";
        throw err;
      }
      let plainToken = null;
      let tokenHash = existing?.token_hash ?? null;
      let tPrefix = existing?.token_prefix ?? "";
      if (input.issueToken || (!existing && input.issueToken !== false && !tokenHash)) {
        plainToken = generateToken("ah_dev_");
        tokenHash = hashToken(plainToken);
        tPrefix = tokenPrefix(plainToken);
      }
      if (existing) {
        this.stmt(`
          UPDATE devices SET
            name = ?, platform = ?, os_info = ?, transport = ?,
            poll_interval_min = ?, max_concurrent = ?, summary = ?, note = ?,
            token_hash = ?, token_prefix = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `).run(
          sqlStr(input.name ?? existing.name),
          sqlStr(input.platform ?? existing.platform),
          sqlStr(input.os_info ?? existing.os_info),
          sqlStr(input.transport ?? existing.transport),
          sqlInt(input.poll_interval_min ?? existing.poll_interval_min, 5),
          sqlInt(input.max_concurrent ?? existing.max_concurrent, 4),
          sqlStr(input.summary ?? existing.summary),
          sqlStr(input.note ?? existing.note),
          sqlStr(tokenHash),
          sqlStr(tPrefix),
          sqlBool(input.enabled !== undefined ? input.enabled : existing.enabled),
          now,
          id
        );
      } else {
        this.stmt(`
          INSERT INTO devices (
            id, name, platform, os_info, transport, poll_interval_min, max_concurrent,
            summary, note, token_hash, token_prefix, enabled, last_seen_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          sqlStr(input.name || id),
          sqlStr(input.platform || ""),
          sqlStr(input.os_info || ""),
          sqlStr(input.transport || "longpoll"),
          sqlInt(input.poll_interval_min, 5),
          sqlInt(input.max_concurrent, 4),
          sqlStr(input.summary || ""),
          sqlStr(input.note || ""),
          sqlStr(tokenHash),
          sqlStr(tPrefix),
          sqlBool(input.enabled !== undefined ? input.enabled : true),
          null,
          now,
          now
        );
      }
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      const device = this.getDevice(id);
      this.emitChange({ type: "device.updated", seq, deviceId: id });
      return { device, ...(plainToken ? { token: plainToken } : {}) };
    });
  }

  getDevice(id) {
    const row = this.stmt("SELECT * FROM devices WHERE id = ?").get(String(id));
    if (!row) return null;
    return serializeDevice(row, this._deviceSeenExtra(row));
  }

  listDevices() {
    const rows = this.stmt("SELECT * FROM devices ORDER BY created_at ASC").all();
    return rows.map((r) => serializeDevice(r, this._deviceSeenExtra(r)));
  }

  updateDevice(id, patch) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM devices WHERE id = ?").get(String(id));
      if (!existing) return null;
      const now = Date.now();
      this.stmt(`
        UPDATE devices SET
          name = ?, platform = ?, os_info = ?, transport = ?,
          poll_interval_min = ?, max_concurrent = ?, summary = ?, note = ?,
          enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        sqlStr(patch.name !== undefined ? patch.name : existing.name),
        sqlStr(patch.platform !== undefined ? patch.platform : existing.platform),
        sqlStr(patch.os_info !== undefined ? patch.os_info : existing.os_info),
        sqlStr(patch.transport !== undefined ? patch.transport : existing.transport),
        sqlInt(patch.poll_interval_min !== undefined ? patch.poll_interval_min : existing.poll_interval_min, 5),
        sqlInt(patch.max_concurrent !== undefined ? patch.max_concurrent : existing.max_concurrent, 4),
        sqlStr(patch.summary !== undefined ? patch.summary : existing.summary),
        sqlStr(patch.note !== undefined ? patch.note : existing.note),
        sqlBool(patch.enabled !== undefined ? patch.enabled : existing.enabled),
        now,
        String(id)
      );
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      this.emitChange({ type: "device.updated", seq, deviceId: String(id) });
      return this.getDevice(id);
    });
  }

  rotateDeviceToken(id) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM devices WHERE id = ?").get(String(id));
      if (!existing) return null;
      const plainToken = generateToken("ah_dev_");
      const now = Date.now();
      this.stmt("UPDATE devices SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?")
        .run(hashToken(plainToken), tokenPrefix(plainToken), now, String(id));
      this._invalidateAuthCache();
      return { device: this.getDevice(id), token: plainToken };
    });
  }

  deleteDevice(id) {
    return this.transaction(() => {
      // 设备移除时只清理其下工具的外部自管打卡监控，绝不误删中台派发的 driver='hub' 定时
      const deviceId = String(id);
      const childIds = this.stmt("SELECT id FROM agents WHERE device_id = ?").all(deviceId).map((r) => String(r.id));
      this.stmt(
        "DELETE FROM schedules WHERE driver = 'edge' AND agent_id IN (SELECT id FROM agents WHERE device_id = ?)"
      ).run(deviceId);
      const res = this.stmt("DELETE FROM devices WHERE id = ?").run(deviceId);
      if (res.changes > 0) {
        this.deleteMeta(`device_paired:${deviceId}`);
        this._dirtyDevices.delete(deviceId);
        this._seenDeviceCache.delete(deviceId);
        for (const aid of childIds) {
          this._dirtyAgents.delete(aid);
          this._seenAgentCache.delete(aid);
        }
        this._invalidateAuthCache();
        const seq = this.nextSeq();
        this.emitChange({ type: "device.deleted", seq, deviceId: String(id) });
        return true;
      }
      return false;
    });
  }

  // ---- Agents ----

  createAgent(input) {
    return this.transaction(() => {
      const now = Date.now();
      const id = typeof input.id === "string" ? input.id.trim() : "";
      if (RESERVED_AGENT_IDS.has(id)) {
        const err = new Error(`Agent ID 不能使用系统保留标识 ${id}`);
        err.statusCode = 400;
        err.code = "reserved_agent_id";
        throw err;
      }
      if (!isValidAgentId(id)) {
        const err = new Error(`Agent ID 格式不合法: ${id}`);
        err.statusCode = 400;
        err.code = "invalid_agent_id";
        throw err;
      }
      const existing = this.stmt("SELECT * FROM agents WHERE id = ?").get(id);
      if (existing) {
        if (existing.kind === "controller") {
          const err = new Error(`助手 id 与已有控制端冲突: ${id}`);
          err.statusCode = 409;
          err.code = "id_conflict";
          throw err;
        }
        const err = new Error(`Agent 已存在: ${id}`);
        err.statusCode = 409;
        throw err;
      }
      let plainToken = null;
      let tokenHash = null;
      let tPrefix = "";
      if (input.issueToken !== false && input.kind !== "device-worker") {
        plainToken = generateToken("ah_ag_");
        tokenHash = hashToken(plainToken);
        tPrefix = tokenPrefix(plainToken);
      }
      const capMerged = mergeAgentModelCapabilities(input);
      const nextRuntimeModes = normalizeRuntimeModes(input.runtime_modes);
      const nextConstraints = normalizeAgentConstraints(input.constraints);
      const nextWorkspaces = normalizeWorkspacesList(input.workspaces);
      this.stmt(`
        INSERT INTO agents (
          id, kind, device_id, worker_key, name, role, platform, summary, note,
          skills_json, tools_json, models_json, capabilities_reported, model_catalog_json,
          runtime_modes_json, constraints_json, default_model, detected_model,
          default_thinking, thinking_levels_json, workspaces_json, approval_policy,
          transport, poll_interval_min, webhook_url, webhook_secret, webhook_header,
          token_hash, token_prefix, metadata_json, enabled,
          last_seen_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        sqlStr(input.kind || "cloud"),
        sqlStr(input.device_id ?? null),
        sqlStr(input.worker_key || ""),
        sqlStr(input.name || id),
        sqlStr(input.role || "worker"),
        sqlStr(input.platform || "generic"),
        sqlStr(input.summary || ""),
        sqlStr(input.note || ""),
        "[]",
        JSON.stringify(Array.isArray(input.tools) ? input.tools : []),
        JSON.stringify(capMerged.models),
        sqlBool(capMerged.capabilities_reported),
        JSON.stringify(capMerged.model_catalog),
        JSON.stringify(nextRuntimeModes),
        JSON.stringify(nextConstraints),
        sqlStr(input.default_model || ""),
        sqlStr(input.detected_model || ""),
        normalizeThinkingLevel(input.default_thinking || ""),
        JSON.stringify(normalizeThinkingLevelsList(input.thinking_levels)),
        JSON.stringify(nextWorkspaces),
        sqlStr(input.approval_policy || "never"),
        sqlStr(input.transport || "poll"),
        sqlInt(input.poll_interval_min, 5),
        sqlStr(input.webhook_url || ""),
        sqlStr(input.webhook_secret || ""),
        sqlStr(input.webhook_header || "X-A2A-Signature"),
        sqlStr(tokenHash),
        sqlStr(tPrefix),
        JSON.stringify(input.metadata && typeof input.metadata === "object" ? input.metadata : {}),
        sqlBool(input.enabled !== undefined ? input.enabled : true),
        null,
        now,
        now
      );
      this._seenAgentCache.set(id, { isController: (input.kind || "cloud") === "controller", ts: 0 });
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.updated", seq, agentId: id, deviceId: input.device_id ?? null });
      return { agent: this.getAgent(id), ...(plainToken ? { token: plainToken } : {}) };
    });
  }

  getAgent(id) {
    const row = this.stmt("SELECT * FROM agents WHERE id = ?").get(String(id));
    if (!row) return null;
    return serializeAgent(row, this._agentSeenExtra(row));
  }

  getAgentWebhookSecret(id) {
    const row = this.stmt("SELECT webhook_url, webhook_secret, webhook_header FROM agents WHERE id = ?").get(String(id));
    if (!row) return null;
    return {
      url: row.webhook_url || "",
      secret: row.webhook_secret || "",
      header: row.webhook_header || "X-A2A-Signature",
    };
  }

  listAgents(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.kind) {
      clauses.push("kind = ?");
      args.push(String(filter.kind));
    } else if (!filter.includeControllers) {
      // 默认自动排除控制端（kind='controller'），防止进入助手名单、健康分母或离线告警。
      clauses.push("kind != 'controller'");
    }
    if (filter.device_id) {
      clauses.push("device_id = ?");
      args.push(String(filter.device_id));
    }
    if (filter.role) {
      clauses.push("role = ?");
      args.push(String(filter.role));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const order = filter.kind === "controller" ? "ORDER BY created_at DESC" : "ORDER BY created_at ASC";
    const rows = this.stmt(`SELECT * FROM agents ${where} ${order}`).all(...args);
    const agents = rows.map((r) => serializeAgent(r, this._agentSeenExtra(r)));
    return filter.enabled === undefined ? agents : agents.filter((a) => a.enabled === Boolean(filter.enabled));
  }

  updateAgent(id, patch) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM agents WHERE id = ?").get(String(id));
      if (!existing) return null;

      const nextName = sqlStr(patch.name !== undefined ? patch.name : existing.name);
      const nextRole = sqlStr(patch.role !== undefined ? patch.role : existing.role);
      const nextPlatform = sqlStr(patch.platform !== undefined ? patch.platform : existing.platform);
      const nextSummary = sqlStr(patch.summary !== undefined ? patch.summary : existing.summary);
      const nextNote = sqlStr(patch.note !== undefined ? patch.note : existing.note);
      const nextToolsVal = patch.tools !== undefined ? patch.tools : parseJson(existing.tools_json, []);
      const existingCaps = {
        capabilities_reported: Boolean(existing.capabilities_reported),
        models: parseJson(existing.models_json, []),
        model_catalog: parseJson(existing.model_catalog_json, []),
      };
      const mergedCaps = mergeAgentModelCapabilities(patch, existingCaps);
      const nextModelsVal = mergedCaps.models;
      const nextCapabilitiesReported = sqlBool(mergedCaps.capabilities_reported);
      const nextModelCatalogVal = mergedCaps.model_catalog;
      const nextRuntimeModesVal =
        patch.runtime_modes !== undefined
          ? normalizeRuntimeModes(patch.runtime_modes)
          : parseJson(existing.runtime_modes_json, []);
      const nextConstraintsVal =
        patch.constraints !== undefined
          ? normalizeAgentConstraints(patch.constraints)
          : parseJson(existing.constraints_json, []);
      const nextDefaultModel = sqlStr(patch.default_model !== undefined ? patch.default_model : existing.default_model);
      const nextDetectedModel = sqlStr(patch.detected_model !== undefined ? patch.detected_model : (existing.detected_model || ""));
      const nextDefaultThinking =
        patch.default_thinking !== undefined
          ? normalizeThinkingLevel(patch.default_thinking)
          : (existing.default_thinking || "");
      const nextThinkingLevelsVal =
        patch.thinking_levels !== undefined
          ? normalizeThinkingLevelsList(patch.thinking_levels)
          : parseJson(existing.thinking_levels_json, []);
      const nextWorkspacesVal =
        patch.workspaces !== undefined
          ? normalizeWorkspacesList(patch.workspaces)
          : parseJson(existing.workspaces_json, []);
      const nextApprovalPolicy = sqlStr(patch.approval_policy !== undefined ? patch.approval_policy : existing.approval_policy);
      const nextTransport = sqlStr(patch.transport !== undefined ? patch.transport : existing.transport);
      const nextPollInterval = sqlInt(patch.poll_interval_min !== undefined ? patch.poll_interval_min : existing.poll_interval_min, 5);
      const nextWebhookUrl = sqlStr(patch.webhook_url !== undefined ? patch.webhook_url : existing.webhook_url);
      const nextWebhookSecret = sqlStr(patch.webhook_secret !== undefined ? patch.webhook_secret : existing.webhook_secret);
      const nextWebhookHeader = sqlStr(patch.webhook_header !== undefined ? patch.webhook_header : existing.webhook_header);
      const nextMetadataVal = patch.metadata !== undefined ? patch.metadata : parseJson(existing.metadata_json, {});
      const nextEnabled = sqlBool(patch.enabled !== undefined ? patch.enabled : existing.enabled);

      // 名片字段完全未变化时不自增 seq，防止 Agent 重连或定时 register 唤醒全部前端拉取 /state。
      const changed =
        nextName !== existing.name ||
        nextRole !== existing.role ||
        nextPlatform !== existing.platform ||
        nextSummary !== existing.summary ||
        nextNote !== existing.note ||
        !deepValuesEqual(nextToolsVal, parseJson(existing.tools_json, [])) ||
        !deepValuesEqual(nextModelsVal, parseJson(existing.models_json, [])) ||
        nextCapabilitiesReported !== Number(existing.capabilities_reported ?? 0) ||
        !deepValuesEqual(nextModelCatalogVal, parseJson(existing.model_catalog_json, [])) ||
        !deepValuesEqual(nextRuntimeModesVal, parseJson(existing.runtime_modes_json, [])) ||
        !deepValuesEqual(nextConstraintsVal, parseJson(existing.constraints_json, [])) ||
        nextDefaultModel !== existing.default_model ||
        nextDetectedModel !== (existing.detected_model || "") ||
        nextDefaultThinking !== (existing.default_thinking || "") ||
        !deepValuesEqual(nextThinkingLevelsVal, parseJson(existing.thinking_levels_json, [])) ||
        !deepValuesEqual(nextWorkspacesVal, parseJson(existing.workspaces_json, [])) ||
        nextApprovalPolicy !== existing.approval_policy ||
        nextTransport !== existing.transport ||
        nextPollInterval !== Number(existing.poll_interval_min ?? 5) ||
        nextWebhookUrl !== existing.webhook_url ||
        nextWebhookSecret !== existing.webhook_secret ||
        nextWebhookHeader !== existing.webhook_header ||
        !deepValuesEqual(nextMetadataVal, parseJson(existing.metadata_json, {})) ||
        nextEnabled !== Number(existing.enabled);

      if (!changed) {
        return serializeAgent(existing, this._agentSeenExtra(existing));
      }

      const now = Date.now();
      this.stmt(`
        UPDATE agents SET
          name = ?, role = ?, platform = ?, summary = ?, note = ?,
          tools_json = ?, models_json = ?, capabilities_reported = ?,
          model_catalog_json = ?, runtime_modes_json = ?, constraints_json = ?, default_model = ?,
          detected_model = ?, default_thinking = ?, thinking_levels_json = ?,
          workspaces_json = ?, approval_policy = ?, transport = ?, poll_interval_min = ?,
          webhook_url = ?, webhook_secret = ?, webhook_header = ?,
          metadata_json = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextName,
        nextRole,
        nextPlatform,
        nextSummary,
        nextNote,
        JSON.stringify(nextToolsVal),
        JSON.stringify(nextModelsVal),
        nextCapabilitiesReported,
        JSON.stringify(nextModelCatalogVal),
        JSON.stringify(nextRuntimeModesVal),
        JSON.stringify(nextConstraintsVal),
        nextDefaultModel,
        nextDetectedModel,
        nextDefaultThinking,
        JSON.stringify(nextThinkingLevelsVal),
        JSON.stringify(nextWorkspacesVal),
        nextApprovalPolicy,
        nextTransport,
        nextPollInterval,
        nextWebhookUrl,
        nextWebhookSecret,
        nextWebhookHeader,
        JSON.stringify(nextMetadataVal),
        nextEnabled,
        now,
        String(id)
      );
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.updated", seq, agentId: String(id), deviceId: existing.device_id });
      return this.getAgent(id);
    });
  }

  rotateAgentToken(id) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM agents WHERE id = ?").get(String(id));
      if (!existing) return null;
      if (existing.kind === "controller") {
        const err = new Error("控制端请使用 OAuth 授权，不支持静态 Token 轮换");
        err.statusCode = 400;
        err.code = "controller_forbidden";
        throw err;
      }
      const plainToken = generateToken("ah_ag_");
      const now = Date.now();
      const meta = parseJson(existing.metadata_json, {});
      if (meta && typeof meta === "object" && "migrated_needs_reconnect" in meta) {
        const nextMeta = { ...meta };
        delete nextMeta.migrated_needs_reconnect;
        this.stmt("UPDATE agents SET token_hash = ?, token_prefix = ?, metadata_json = ?, updated_at = ? WHERE id = ?")
          .run(hashToken(plainToken), tokenPrefix(plainToken), JSON.stringify(nextMeta), now, String(id));
      } else {
        this.stmt("UPDATE agents SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?")
          .run(hashToken(plainToken), tokenPrefix(plainToken), now, String(id));
      }
      // 轮换 Agent 密钥时同步吊销该 Agent 下所有 OAuth 授权，避免旧客户端继续潜行调用。
      this.revokeOAuthGrantsByActor(String(id), now);
      this._invalidateAuthCache();
      return { agent: this.getAgent(id), token: plainToken };
    });
  }

  deleteAgent(id) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT kind, device_id FROM agents WHERE id = ?").get(String(id));
      if (!existing) return false;
      if (existing.kind === "controller") {
        const err = new Error("控制端请通过撤销授权接口管理，不可直接删除");
        err.statusCode = 400;
        err.code = "controller_forbidden";
        throw err;
      }
      this.revokeOAuthGrantsByActor(String(id));
      // 显式清理外部自管定时监控，绝不级联删除 driver='hub' 的定时编排
      this.stmt("DELETE FROM schedules WHERE agent_id = ? AND driver = 'edge'").run(String(id));
      this.stmt("DELETE FROM agents WHERE id = ?").run(String(id));
      this._dirtyAgents.delete(String(id));
      this._seenAgentCache.delete(String(id));
      this._invalidateAuthCache();
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.deleted", seq, agentId: String(id), deviceId: existing.device_id });
      return true;
    });
  }

  // 设备上线/心跳时同步本地 workers.json；保留机主在面板自定义的 note 与启停状态。
  syncDeviceWorkers(deviceId, workers = [], deviceMeta = {}) {
    return this.transaction(() => {
      const dev = this.stmt("SELECT * FROM devices WHERE id = ?").get(String(deviceId));
      if (!dev) return null;
      const now = Date.now();
      const effectiveDevSeen = this._dirtyDevices.get(String(deviceId)) ?? dev.last_seen_at;
      const wasOffline = !effectiveDevSeen || now - Number(effectiveDevSeen) > 5 * 60_000;

      const nextPlatform = sqlStr(deviceMeta.platform ?? dev.platform);
      const nextOsInfo = sqlStr(deviceMeta.os_info ?? dev.os_info);
      const nextTransport = sqlStr(deviceMeta.transport ?? dev.transport ?? "longpoll");
      const nextMaxConcurrent = sqlInt(deviceMeta.max_concurrent ?? dev.max_concurrent, 4);
      const devMetaChanged =
        nextPlatform !== dev.platform ||
        nextOsInfo !== dev.os_info ||
        nextTransport !== dev.transport ||
        nextMaxConcurrent !== Number(dev.max_concurrent ?? 4);

      if (devMetaChanged) {
        this.stmt(`
          UPDATE devices SET
            platform = ?, os_info = ?, transport = ?, max_concurrent = ?, last_seen_at = ?, updated_at = ?
          WHERE id = ?
        `).run(nextPlatform, nextOsInfo, nextTransport, nextMaxConcurrent, now, now, String(deviceId));
        this._dirtyDevices.delete(String(deviceId));
        this._seenDeviceCache.set(String(deviceId), now);
      } else if (!effectiveDevSeen || now - Number(effectiveDevSeen) >= 10_000) {
        this.stmt("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, String(deviceId));
        this._dirtyDevices.delete(String(deviceId));
        this._seenDeviceCache.set(String(deviceId), now);
      }

      const existingRows = this.stmt("SELECT * FROM agents WHERE device_id = ? AND kind = 'device-worker'").all(String(deviceId));
      const byWorkerKey = new Map(existingRows.map((r) => [r.worker_key, r]));
      const keepIds = new Set();
      let workersChanged = false;

      for (const w of workers) {
        const key = String(w.key || "").trim();
        if (!key) continue;
        const agentId = `${deviceId}--${key}`;
        keepIds.add(agentId);
        const prev = byWorkerKey.get(key) || this.stmt("SELECT * FROM agents WHERE id = ?").get(agentId);
        const tools = Array.isArray(w.tools) ? w.tools : [];
        const prevMeta = prev ? parseJson(prev.metadata_json, {}) : {};
        // 始终保留既有 metadata 键再增量合并，避免仅上报 detected_thinking 时把其他字段清空；
        // 但若本次携带了 metadata 快照且未包含 command_error，则同步清除已修复的历史 command_error。
        const hasIncomingMeta = Boolean(w.metadata && typeof w.metadata === "object");
        const incomingMeta = hasIncomingMeta ? { ...w.metadata } : {};
        // I4/I5 安全边界：设备同步载荷严禁写入或篡改仅机主可配的 metadata.wake
        delete incomingMeta.wake;
        const meta = hasIncomingMeta ? { ...prevMeta, ...incomingMeta } : { ...prevMeta };
        // 清理遗留的授权层字段，避免旧库脏标记阻断派单。
        delete meta.grant_unavailable;
        delete meta.grant_controlled;
        delete meta.workspace_required;
        delete meta.grant_mode;
        delete meta.grant_access_level;
        delete meta.sandbox_enforced;
        delete meta.remote_settings_forbidden;
        // 工具重新出现在设备同步清单后清除缺失标记，恢复可派单状态。
        delete meta.local_missing;
        // 规范化本地 approval_policy 并存入 metadata.local_approval_policy（"always" | "never"），绝不覆盖 Hub SSOT agents.approval_policy。
        const rawLocalApproval = w.approval_policy !== undefined
          ? String(w.approval_policy).trim().toLowerCase()
          : (incomingMeta.local_approval_policy !== undefined
              ? String(incomingMeta.local_approval_policy).trim().toLowerCase()
              : String(prevMeta.local_approval_policy || "").trim().toLowerCase());
        meta.local_approval_policy = rawLocalApproval === "always" || rawLocalApproval === "risk" ? "always" : "never";
        if (prevMeta.wake !== undefined) {
          meta.wake = prevMeta.wake;
        } else {
          delete meta.wake;
        }
        if (hasIncomingMeta && !Object.prototype.hasOwnProperty.call(w.metadata, "command_error")) {
          delete meta.command_error;
        }
        // 快照未包含脚本元数据键时同步清除，避免 script <-> agent 切换或删减 args_schema 后永久残留。
        for (const k of ["worker_kind", "args_schema", "output_mode"]) {
          if (hasIncomingMeta && !Object.prototype.hasOwnProperty.call(w.metadata, k)) {
            delete meta[k];
          }
        }
        if (meta.command_error !== undefined) {
          const cleanErr = sanitizeCommandError(meta.command_error);
          if (cleanErr) meta.command_error = cleanErr;
          else delete meta.command_error;
        }
        delete meta.detected_thinking;
        if (prev) {
          const wIsT3 =
            String(w.platform || prev.platform || "").trim().toLowerCase() === "t3" ||
            key.toLowerCase() === "t3";
          const cardFields = capabilityFieldsFromSync(w, {
            defaultModel: prev.default_model || "",
            defaultThinking: prev.default_thinking || "",
            platform: w.platform || prev.platform,
            key,
          });
          // 目录模式与目录快照联动更新：省略卡保留原 mode；显式更新覆盖 mode；旧协议完整卡缺 mode 时清除旧标记恢复严格规则；
          // T3 始终忽略 suggested 标记（即使旧库曾脏落盘）。
          if (cardFields) {
            if (cardFields.catalog_mode && !(wIsT3 && cardFields.catalog_mode === "suggested")) {
              meta.catalog_mode = cardFields.catalog_mode;
            } else {
              delete meta.catalog_mode;
            }
          } else if (prevMeta.catalog_mode !== undefined && !(wIsT3 && prevMeta.catalog_mode === "suggested")) {
            meta.catalog_mode = prevMeta.catalog_mode;
          } else {
            delete meta.catalog_mode;
          }
          const models = cardFields ? cardFields.models : parseJson(prev.models_json, []);
          const wCapabilitiesReported = sqlBool(cardFields ? cardFields.capabilities_reported : prev.capabilities_reported);
          const wModelCatalog = cardFields ? cardFields.model_catalog : parseJson(prev.model_catalog_json, []);
          const wRuntimeModes =
            w.runtime_modes !== undefined
              ? normalizeRuntimeModes(w.runtime_modes)
              : parseJson(prev.runtime_modes_json, []);
          const wConstraints =
            w.constraints !== undefined
              ? normalizeAgentConstraints(w.constraints)
              : parseJson(prev.constraints_json, []);
          const wName = sqlStr(w.name || prev.name || key);
          const wRole = sqlStr(w.role || prev.role || "worker");
          const wPlatform = sqlStr(w.platform || prev.platform || "cli");
          const wSummary = sqlStr(w.summary !== undefined ? w.summary : prev.summary);
          // 设备同步不改机主默认值，除非新到的非空能力卡让原来的选择失效。
          const wDefaultModel = cardFields ? cardFields.default_model : (prev.default_model || "");
          const wDetectedModel = cardFields ? sqlStr(cardFields.detected_model) : (prev.detected_model || "");
          const wDefaultThinking = cardFields ? cardFields.default_thinking : (prev.default_thinking || "");
          if (cardFields?.cleared_defaults?.length) {
            const agentId = prev.id;
            const clearedItems = cardFields.cleared_defaults;
            // 事务提交后再告警，避免事务回滚时产生误报日志
            this.afterCommit(() => {
              for (const item of clearedItems) {
                console.warn(
                  `[a2a-hub] 能力卡更新已清空 Agent「${agentId}」的 ${item.field}（原值: ${item.old_value}）：${item.reason}`
                );
              }
            });
          }
          const wThinkingLevels = cardFields
            ? cardFields.thinking_levels
            : parseJson(prev.thinking_levels_json, []);
          const wWorkspaces = Array.isArray(w.workspaces) ? normalizeWorkspacesList(w.workspaces) : [];
          // Hub SSOT：agents.approval_policy 由中台掌控，设备同步绝不覆盖；本地规则保存在 metadata.local_approval_policy。
          const wApproval = prev.approval_policy === "always" || prev.approval_policy === "risk" ? "always" : "never";
          const rowChanged =
            wName !== prev.name ||
            wRole !== prev.role ||
            wPlatform !== prev.platform ||
            wSummary !== prev.summary ||
            !deepValuesEqual(tools, parseJson(prev.tools_json, [])) ||
            !deepValuesEqual(models, parseJson(prev.models_json, [])) ||
            wCapabilitiesReported !== Number(prev.capabilities_reported ?? 0) ||
            !deepValuesEqual(wModelCatalog, parseJson(prev.model_catalog_json, [])) ||
            !deepValuesEqual(wRuntimeModes, parseJson(prev.runtime_modes_json, [])) ||
            !deepValuesEqual(wConstraints, parseJson(prev.constraints_json, [])) ||
            wDefaultModel !== prev.default_model ||
            wDetectedModel !== (prev.detected_model || "") ||
            wDefaultThinking !== (prev.default_thinking || "") ||
            !deepValuesEqual(wThinkingLevels, parseJson(prev.thinking_levels_json, [])) ||
            !deepValuesEqual(wWorkspaces, parseJson(prev.workspaces_json, [])) ||
            wApproval !== prev.approval_policy ||
            nextTransport !== prev.transport ||
            !deepValuesEqual(meta, parseJson(prev.metadata_json, {}));

          if (rowChanged) {
            workersChanged = true;
            this.stmt(`
              UPDATE agents SET
                name = ?, role = ?, platform = ?, summary = ?,
                tools_json = ?, models_json = ?, capabilities_reported = ?,
                model_catalog_json = ?, runtime_modes_json = ?, constraints_json = ?, default_model = ?,
                detected_model = ?, default_thinking = ?, thinking_levels_json = ?,
                workspaces_json = ?, approval_policy = ?, transport = ?, metadata_json = ?, last_seen_at = ?, updated_at = ?
              WHERE id = ?
            `).run(
              wName,
              wRole,
              wPlatform,
              wSummary,
              JSON.stringify(tools),
              JSON.stringify(models),
              wCapabilitiesReported,
              JSON.stringify(wModelCatalog),
              JSON.stringify(wRuntimeModes),
              JSON.stringify(wConstraints),
              wDefaultModel,
              wDetectedModel,
              wDefaultThinking,
              JSON.stringify(wThinkingLevels),
              JSON.stringify(wWorkspaces),
              wApproval,
              nextTransport,
              JSON.stringify(meta),
              now,
              now,
              prev.id
            );
            this._dirtyAgents.delete(prev.id);
            this._seenAgentCache.set(prev.id, { isController: false, ts: now });
          } else {
            const effectiveAgSeen = this._dirtyAgents.get(prev.id) ?? prev.last_seen_at;
            if (!effectiveAgSeen || now - Number(effectiveAgSeen) >= 10_000) {
              this.stmt("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now, prev.id);
              this._dirtyAgents.delete(prev.id);
              this._seenAgentCache.set(prev.id, { isController: false, ts: now });
            }
          }
        } else {
          workersChanged = true;
          const insIsT3 =
            String(w.platform || "").trim().toLowerCase() === "t3" ||
            key.toLowerCase() === "t3";
          const cardFields = capabilityFieldsFromSync(w, {
            defaultModel: "",
            defaultThinking: "",
            platform: w.platform,
            key,
          });
          if (cardFields?.catalog_mode && !(insIsT3 && cardFields.catalog_mode === "suggested")) {
            meta.catalog_mode = cardFields.catalog_mode;
          } else {
            delete meta.catalog_mode;
          }
          const insCaps = cardFields || {
            models: [],
            capabilities_reported: false,
            model_catalog: [],
          };
          const insRuntimeModes = normalizeRuntimeModes(w.runtime_modes);
          const insConstraints = normalizeAgentConstraints(w.constraints);
          const insThinkingLevels = cardFields ? cardFields.thinking_levels : [];
          const insWorkspaces = normalizeWorkspacesList(w.workspaces);
          const insDetectedModel = cardFields ? cardFields.detected_model : "";
          // Hub SSOT：新发现工具默认 agents.approval_policy = "never"、agents.enabled = true；本地规则保存在 metadata.local_approval_policy。
          const insApproval = "never";
          this.stmt(`
            INSERT INTO agents (
              id, kind, device_id, worker_key, name, role, platform, summary, note,
              skills_json, tools_json, models_json, capabilities_reported, model_catalog_json,
              runtime_modes_json, constraints_json, default_model, detected_model,
              default_thinking, thinking_levels_json, workspaces_json, approval_policy,
              transport, poll_interval_min, webhook_url, webhook_secret, webhook_header,
              token_hash, token_prefix, metadata_json, enabled,
              last_seen_at, created_at, updated_at
            ) VALUES (?, 'device-worker', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 'X-A2A-Signature', NULL, '', ?, ?, ?, ?, ?)
          `).run(
            agentId,
            String(deviceId),
            key,
            sqlStr(w.name || key),
            sqlStr(w.role || "worker"),
            sqlStr(w.platform || "cli"),
            sqlStr(w.summary || ""),
            "[]",
            JSON.stringify(tools),
            JSON.stringify(insCaps.models),
            sqlBool(insCaps.capabilities_reported),
            JSON.stringify(insCaps.model_catalog),
            JSON.stringify(insRuntimeModes),
            JSON.stringify(insConstraints),
            "",
            sqlStr(insDetectedModel),
            "",
            JSON.stringify(insThinkingLevels),
            JSON.stringify(insWorkspaces),
            insApproval,
            nextTransport,
            sqlInt(dev.poll_interval_min, 5),
            JSON.stringify(meta),
            sqlBool(w.enabled !== false),
            now,
            now,
            now
          );
          this._seenAgentCache.set(agentId, { isController: false, ts: now });
        }
      }

      // 设备上报中缺失的工具保留历史记录（不删 Edge 定时/备注），仅标记 local_missing 并清空 workspaces。
      for (const prev of existingRows) {
        if (keepIds.has(prev.id)) continue;
        const meta = parseJson(prev.metadata_json, {});
        if (meta.local_missing === true) continue;
        workersChanged = true;
        meta.local_missing = true;
        delete meta.grant_unavailable;
        this.stmt("UPDATE agents SET metadata_json = ?, workspaces_json = '[]', updated_at = ? WHERE id = ?")
          .run(JSON.stringify(meta), now, prev.id);
      }

      if (devMetaChanged || workersChanged) {
        this._invalidateAuthCache();
      }

      // 仅在配置/设备元信息真变化或设备由离线重连时才递增 seq 广播，避免幂等同步打断长轮询。
      if (devMetaChanged || workersChanged || wasOffline) {
        const seq = this.nextSeq();
        this.emitChange({ type: "device.synced", seq, deviceId: String(deviceId) });
      }
      return {
        device: this.getDevice(deviceId),
        agents: this.listAgents({ device_id: String(deviceId) }),
      };
    });
  }

  // ---- Tasks & Messages ----

  // 直接从 tasks 表聚合每位 Agent 当前活跃（working）的最新任务，替代原 agents.active_task_id 缓存列。
  listActiveTaskIdsByAgent() {
    const rows = this.stmt(`
      SELECT to_agent_id, id
      FROM tasks
      WHERE state = 'working'
      ORDER BY claimed_at DESC, updated_at DESC, rowid DESC
    `).all();
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.to_agent_id)) {
        map.set(row.to_agent_id, row.id);
      }
    }
    return map;
  }

  getTask(id) {
    const row = this.stmt("SELECT * FROM tasks WHERE id = ?").get(String(id));
    return serializeTask(row);
  }

  listTasks(filter = {}) {
    const clauses = [];
    const args = [];
    let maxInCount = 0;
    if (filter.to_agent_id) {
      clauses.push("to_agent_id = ?");
      args.push(String(filter.to_agent_id));
    }
    if (Array.isArray(filter.to_agent_ids) && filter.to_agent_ids.length) {
      maxInCount = Math.max(maxInCount, filter.to_agent_ids.length);
      clauses.push(`to_agent_id IN (${filter.to_agent_ids.map(() => "?").join(",")})`);
      args.push(...filter.to_agent_ids.map(String));
    }
    if (filter.from_node && filter.include_schedule_runs) {
      clauses.push("(from_node = ? OR schedule_id IS NOT NULL)");
      args.push(String(filter.from_node));
    } else if (filter.from_node) {
      clauses.push("from_node = ?");
      args.push(String(filter.from_node));
    }
    if (filter.context_id) {
      clauses.push("context_id = ?");
      args.push(String(filter.context_id));
    }
    if (filter.schedule_id) {
      clauses.push("schedule_id = ?");
      args.push(String(filter.schedule_id));
    }
    if (filter.run_id) {
      clauses.push("run_id = ?");
      args.push(String(filter.run_id));
    }
    if (filter.step_index !== undefined && filter.step_index !== null) {
      clauses.push("step_index = ?");
      args.push(sqlInt(filter.step_index));
    }
    if (filter.state) {
      clauses.push("state = ?");
      args.push(String(filter.state));
    }
    if (Array.isArray(filter.states) && filter.states.length) {
      maxInCount = Math.max(maxInCount, filter.states.length);
      clauses.push(`state IN (${filter.states.map(() => "?").join(",")})`);
      args.push(...filter.states.map(String));
    }
    if (filter.parent_task_id) {
      clauses.push("parent_task_id = ?");
      args.push(String(filter.parent_task_id));
    }
    if (filter.visible_to) {
      clauses.push("(to_agent_id = ? OR from_node = ?)");
      args.push(String(filter.visible_to), String(filter.visible_to));
    }
    if (Array.isArray(filter.visible_to_any) && filter.visible_to_any.length) {
      maxInCount = Math.max(maxInCount, filter.visible_to_any.length);
      const placeholders = filter.visible_to_any.map(() => "?").join(",");
      clauses.push(`(to_agent_id IN (${placeholders}) OR from_node IN (${placeholders}))`);
      const ids = filter.visible_to_any.map(String);
      args.push(...ids, ...ids);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Number(filter.limit || 200), 1), 1000);
    const order = filter.order === "asc"
      ? "ORDER BY created_at ASC"
      : "ORDER BY updated_at DESC, created_at DESC";
    const sql = filter.summaryOnly
      ? `WITH picked AS MATERIALIZED (
           SELECT id, context_id, parent_task_id, run_id, step_index, from_node, to_agent_id, title,
                  model, thinking_level, workspace, state, priority, source, schedule_id,
                  attachments_json, progress_json, receipt_json, error_message, retry_count, max_retries, timeout_sec,
                  claimed_by, claimed_at, lease_until, created_at, updated_at, completed_at, resolved_at, changed_seq
           FROM tasks ${where} ${order} LIMIT ?
         )
         SELECT ${TASK_SUMMARY_SELECT_COLS}
         FROM picked ${order}`
      : `SELECT * FROM tasks ${where} ${order} LIMIT ?`;
    const rows = (maxInCount > 0 ? this.stmtForIn(sql, maxInCount) : this.stmt(sql)).all(...args, limit);
    return rows.map((r) => (filter.summaryOnly ? serializeTaskSummary(r) : serializeTask(r)));
  }

  listNonTerminalTaskRefs() {
    // 仅供清理保护集使用，不设 1000 条截断上限，确保全部非终态任务及其线程会话受保护
    return this.stmt(
      "SELECT id, context_id FROM tasks WHERE state IN ('submitted', 'working', 'input-required', 'auth-required')"
    ).all();
  }

  listMessages(taskId) {
    const rows = this.stmt("SELECT * FROM messages WHERE task_id = ? ORDER BY id ASC").all(String(taskId));
    return rows.map((r) => serializeMessage(r));
  }

  listMessagesByContext(contextId) {
    const rows = this.stmt("SELECT * FROM messages WHERE context_id = ? ORDER BY id ASC").all(String(contextId));
    return rows.map((r) => serializeMessage(r));
  }

  // 首页只需判断是否发生过审批，避免为每张待确认卡加载完整消息正文。
  hasTaskApprovalHistory(taskId) {
    return Boolean(this.stmt("SELECT 1 FROM messages WHERE task_id = ? AND kind IN ('auth_request', 'auth_decision') LIMIT 1").get(taskId));
  }

  // 批量判定哪些任务存在审批历史（仅走 idx_messages_task_kind 覆盖索引，不读正文与 data_json）。
  listApprovalHistoryTaskIds(taskIds = [], { chunkSize = 200 } = {}) {
    const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    const matched = new Set();
    if (!ids.length) return matched;
    const safeChunk = Math.max(1, Math.min(Number(chunkSize || 200), 500));
    for (let i = 0; i < ids.length; i += safeChunk) {
      const slice = ids.slice(i, i + safeChunk);
      const placeholders = slice.map(() => "?").join(",");
      const sql = `SELECT DISTINCT task_id FROM messages WHERE task_id IN (${placeholders}) AND kind IN ('auth_request', 'auth_decision')`;
      const rows = this.stmtForIn(sql, slice.length).all(...slice);
      for (const r of rows) {
        if (r?.task_id) matched.add(String(r.task_id));
      }
    }
    return matched;
  }

  // 批量查询待确认步骤校验所需的最小任务元信息（不含 input_text、receipt_json 与附件）。
  listTaskReviewMetaByIds(taskIds = [], { chunkSize = 200 } = {}) {
    const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    const safeChunk = Math.max(1, Math.min(Number(chunkSize || 200), 500));
    for (let i = 0; i < ids.length; i += safeChunk) {
      const slice = ids.slice(i, i + safeChunk);
      const placeholders = slice.map(() => "?").join(",");
      const sql = `
        SELECT id, run_id, step_index, state, to_agent_id,
               CASE
                 WHEN json_valid(params_json) AND json_type(params_json, '$.require_approval') IN ('true', 'object', 'array') THEN 1
                 WHEN json_valid(params_json) AND json_type(params_json, '$.require_approval') IN ('integer', 'real')
                   AND json_extract(params_json, '$.require_approval') != 0 THEN 1
                 WHEN json_valid(params_json) AND json_type(params_json, '$.require_approval') = 'text'
                   AND json_extract(params_json, '$.require_approval') != '' THEN 1
                 ELSE 0
               END AS require_approval,
               CASE
                 WHEN json_valid(params_json) AND json_type(params_json, '$.worker_kind') = 'text'
                   THEN json_extract(params_json, '$.worker_kind')
                 ELSE ''
               END AS worker_kind
        FROM tasks
        WHERE id IN (${placeholders})
      `;
      const rows = this.stmtForIn(sql, slice.length).all(...slice);
      for (const r of rows) {
        map.set(String(r.id), {
          id: String(r.id),
          run_id: r.run_id ?? null,
          step_index: r.step_index ?? null,
          state: r.state,
          to_agent_id: r.to_agent_id,
          params: {
            require_approval: Boolean(r.require_approval),
            ...(r.worker_kind ? { worker_kind: String(r.worker_kind) } : {}),
          },
        });
      }
    }
    return map;
  }

  // 按给定 taskId 列表分块（每批 200）批量查询消息，避免超长线程全量扫 context_id。
  listMessagesByTaskIds(taskIds = [], { chunkSize = 200 } = {}) {
    const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    const safeChunk = Math.max(1, Math.min(Number(chunkSize || 200), 500));
    const allRows = [];
    for (let i = 0; i < ids.length; i += safeChunk) {
      const slice = ids.slice(i, i + safeChunk);
      const placeholders = slice.map(() => "?").join(",");
      const sql = `SELECT * FROM messages WHERE task_id IN (${placeholders}) ORDER BY id ASC`;
      const rows = this.stmtForIn(sql, slice.length).all(...slice);
      for (const r of rows) allRows.push(r);
    }
    if (ids.length > safeChunk) {
      allRows.sort((a, b) => Number(a.id) - Number(b.id));
    }
    return allRows.map((r) => serializeMessage(r));
  }

  appendMessage({ task_id, context_id, from_node, kind, body = "", data = {}, attachments = [], signature = null, created_at = Date.now() }) {
    const res = this.stmt(`
      INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, attachments_json, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `).get(
      String(task_id),
      String(context_id),
      String(from_node),
      String(kind),
      sqlStr(body || ""),
      JSON.stringify(data && typeof data === "object" ? data : {}),
      JSON.stringify(Array.isArray(attachments) ? attachments : []),
      sqlStr(signature),
      sqlInt(created_at, Date.now())
    );
    return serializeMessage(res);
  }

  // ---- Task Activities（任务离散动态，v8 新增；绝不推高 tasks.changed_seq） ----

  appendTaskActivity({
    task_id,
    root_task_id,
    context_id,
    actor_id,
    claim_token = "",
    kind,
    body,
    evidence = [],
    dedupe_key = "",
    created_at = new Date().toISOString(),
  }) {
    const tid = String(task_id || "").trim();
    const rootId = String(root_task_id || tid).trim();
    const cid = String(context_id || "").trim();
    const actorId = String(actor_id || "").trim();
    const normalizedKind = String(kind || "").trim();
    if (!["progress", "finding", "system"].includes(normalizedKind)) {
      const err = new Error(`不支持的活动类型: ${normalizedKind}`);
      err.statusCode = 400;
      err.code = "invalid_activity_kind";
      throw err;
    }
    const bodyStr = String(body ?? "");
    const evidenceList = Array.isArray(evidence) ? evidence : [];
    const dedupeKey = String(dedupe_key || "").trim();
    const createdAt = typeof created_at === "string" && created_at.trim()
      ? created_at.trim()
      : new Date(Number.isFinite(Number(created_at)) ? Number(created_at) : Date.now()).toISOString();

    return this.transaction(() => {
      if (dedupeKey) {
        const existing = this.stmt(
          "SELECT * FROM task_activities WHERE task_id = ? AND dedupe_key = ?"
        ).get(tid, dedupeKey);
        if (existing) {
          const sameContent =
            existing.kind === normalizedKind &&
            existing.body === bodyStr &&
            deepValuesEqual(parseJson(existing.evidence_json, []), evidenceList);
          if (sameContent) {
            return { activity: serializeTaskActivity(existing), deduplicated: true };
          }
          const err = new Error("dedupe_key 已被同任务的不同内容占用");
          err.statusCode = 409;
          err.code = "dedupe_conflict";
          throw err;
        }
      }
      const row = this.stmt(`
        INSERT INTO task_activities (
          task_id, root_task_id, context_id, actor_id, claim_token,
          kind, body, evidence_json, dedupe_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `).get(
        tid,
        rootId,
        cid,
        actorId,
        String(claim_token || ""),
        normalizedKind,
        bodyStr,
        JSON.stringify(evidenceList),
        dedupeKey,
        createdAt
      );
      return { activity: serializeTaskActivity(row), deduplicated: false };
    });
  }

  listTaskActivities({ rootTaskId = null, taskId = null, afterId = 0, limit = 100 } = {}) {
    const clauses = [];
    const args = [];
    if (rootTaskId) {
      clauses.push("root_task_id = ?");
      args.push(String(rootTaskId).trim());
    }
    if (taskId) {
      clauses.push("task_id = ?");
      args.push(String(taskId).trim());
    }
    const cursor = Math.max(0, sqlInt(afterId, 0));
    if (cursor > 0) {
      clauses.push("id > ?");
      args.push(cursor);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const safeLimit = Math.min(Math.max(sqlInt(limit, 100), 1), 500);
    const rows = this.stmt(
      `SELECT * FROM task_activities ${where} ORDER BY id ASC LIMIT ?`
    ).all(...args, safeLimit);
    return rows.map((r) => serializeTaskActivity(r));
  }

  // 仅查单任务最新 N 条动态并恢复时间升序，同时返回精确总数，供 Leader a2a_inspect(view="task") 轻量读取。
  listRecentTaskActivities(taskId, { limit = 8 } = {}) {
    const tid = String(taskId || "").trim();
    if (!tid) return { items: [], total: 0 };
    const safeLimit = Math.min(Math.max(sqlInt(limit, 8), 1), 50);
    const countRow = this.stmt(
      "SELECT COUNT(*) AS cnt FROM task_activities WHERE task_id = ?"
    ).get(tid);
    const total = Number(countRow?.cnt || 0);
    if (total === 0) return { items: [], total: 0 };
    const rows = this.stmt(
      "SELECT * FROM task_activities WHERE task_id = ? ORDER BY id DESC LIMIT ?"
    ).all(tid, safeLimit);
    rows.reverse();
    return { items: rows.map((r) => serializeTaskActivity(r)), total };
  }

  getTaskActivityById(id) {
    const numId = Math.trunc(Number(id));
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const row = this.stmt("SELECT * FROM task_activities WHERE id = ?").get(numId);
    return row ? serializeTaskActivity(row) : null;
  }

  listUnconsumedFindingActivities(rootTaskId, { limit = 100, upToId = null, subtaskOnly = false } = {}) {
    const rootId = String(rootTaskId || "").trim();
    if (!rootId) return [];
    const args = [rootId];
    const extraClauses = [];
    if (subtaskOnly) {
      extraClauses.push("t.source = 'coordinator_subtask'");
    }
    const maxId = upToId !== null && upToId !== undefined && upToId !== "" ? Math.trunc(Number(upToId)) : 0;
    if (Number.isFinite(maxId) && maxId > 0) {
      extraClauses.push("ta.id <= ?");
      args.push(maxId);
    }
    const extraSql = extraClauses.length ? ` AND ${extraClauses.join(" AND ")}` : "";
    const unbounded = limit === null || limit === 0;
    let limitSql = "";
    if (!unbounded) {
      const safeLimit = Math.min(Math.max(sqlInt(limit, 100), 1), 10000);
      limitSql = " LIMIT ?";
      args.push(safeLimit);
    }
    const rows = this.stmt(`
      SELECT ta.* FROM task_activities ta
      JOIN tasks t ON t.id = ta.task_id
      WHERE ta.root_task_id = ? AND ta.kind = 'finding' AND ta.consumed_by_turn_id IS NULL${extraSql}
      ORDER BY ta.id ASC${limitSql}
    `).all(...args);
    return rows.map((r) => serializeTaskActivity(r));
  }

  listRootsWithUnconsumedFindings({
    limit = 200,
    afterCreatedAt = null,
    afterRootId = null,
    subtaskOnly = true,
  } = {}) {
    const args = [];
    const sourceFilter = subtaskOnly ? "\n        AND t.source = 'coordinator_subtask'" : "";
    const hasCursor =
      typeof afterCreatedAt === "string" &&
      typeof afterRootId === "string" &&
      afterRootId !== "";
    let havingSql = "";
    if (hasCursor) {
      havingSql = "\n      HAVING (MIN(ta.created_at) > ? OR (MIN(ta.created_at) = ? AND ta.root_task_id > ?))";
      args.push(afterCreatedAt, afterCreatedAt, afterRootId);
    }
    const unbounded = limit === null || limit === 0;
    let limitSql = "";
    if (!unbounded) {
      const safeLimit = Math.min(Math.max(sqlInt(limit, 200), 1), 2000);
      limitSql = "\n      LIMIT ?";
      args.push(safeLimit);
    }
    return this.stmt(`
      SELECT ta.root_task_id, MIN(ta.created_at) AS earliest_created_at, COUNT(*) AS pending_count
      FROM task_activities ta
      JOIN tasks t ON t.id = ta.task_id
      JOIN tasks rt ON rt.id = ta.root_task_id
      WHERE ta.kind = 'finding'
        AND ta.consumed_by_turn_id IS NULL${sourceFilter}
        AND rt.source = 'coordinator'
        AND json_extract(rt.params_json, '$.coordinator.enabled') = 1
        AND json_extract(rt.params_json, '$.coordinator._origin') = 'hub:coordinator:v1'
        AND COALESCE(json_extract(rt.params_json, '$.coordinator.stopped'), 0) != 1
        AND json_extract(rt.params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
      GROUP BY ta.root_task_id${havingSql}
      ORDER BY earliest_created_at ASC, ta.root_task_id ASC${limitSql}
    `).all(...args).map((r) => ({
      root_task_id: String(r.root_task_id),
      earliest_created_at: String(r.earliest_created_at || ""),
      pending_count: Number(r.pending_count || 0),
    }));
  }

  markUnconsumedSubtaskFindingsConsumedUpTo({
    rootTaskId,
    upToId,
    turnId,
    consumedAt = new Date().toISOString(),
  } = {}) {
    const rid = String(rootTaskId || "").trim();
    const tid = String(turnId || "").trim();
    const maxId = Math.trunc(Number(upToId));
    if (!rid || !tid || !Number.isFinite(maxId) || maxId <= 0) return 0;
    const ts = typeof consumedAt === "string" && consumedAt.trim()
      ? consumedAt.trim()
      : new Date().toISOString();
    // 仅消费截止点之前的业务子任务 finding，绝不误标 Leader 自身 Turn 或认领后新到的 finding
    const res = this.stmt(`
      UPDATE task_activities
      SET consumed_by_turn_id = ?, consumed_at = ?
      WHERE root_task_id = ?
        AND kind = 'finding'
        AND consumed_by_turn_id IS NULL
        AND id <= ?
        AND EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.id = task_activities.task_id
            AND t.source = 'coordinator_subtask'
        )
    `).run(tid, ts, rid, maxId);
    return Number(res.changes || 0);
  }

  markActivitiesConsumed({ activityIds = [], turnId, consumedAt = new Date().toISOString() } = {}) {
    const tid = String(turnId || "").trim();
    if (!tid) return 0;
    const ids = [
      ...new Set(
        (Array.isArray(activityIds) ? activityIds : [])
          .map((x) => Math.trunc(Number(x)))
          .filter((x) => Number.isFinite(x) && x > 0)
      ),
    ];
    if (!ids.length) return 0;
    const ts = typeof consumedAt === "string" && consumedAt.trim()
      ? consumedAt.trim()
      : new Date().toISOString();
    let total = 0;
    const chunkSize = 200;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const slice = ids.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(",");
      const res = this.stmtForIn(
        `UPDATE task_activities
         SET consumed_by_turn_id = ?, consumed_at = ?
         WHERE consumed_by_turn_id IS NULL AND id IN (${placeholders})`,
        slice.length
      ).run(tid, ts, ...slice);
      total += Number(res.changes || 0);
    }
    return total;
  }

  // ---- Files & 多对多任务关联 ----

  getFileMeta(id, now = Date.now()) {
    const fid = String(id || "").trim();
    if (!FILE_ID_RE.test(fid)) return null;
    const row = this.stmt("SELECT * FROM files WHERE id = ?").get(fid);
    if (!row) return null;
    if (Number(row.expires_at) <= now && !this.hasActiveWorkflowForFile(row.id)) return null;
    return {
      id: row.id,
      uri: `hub://files/${row.id}`,
      name: row.name,
      mime: row.mime,
      size: Number(row.size),
      sha256: row.sha256,
      owner_node: row.owner_node,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
    };
  }

  createFileRecord({
    id,
    name,
    mime,
    size,
    sha256,
    ownerNode = "",
    taskId = null,
    contextId = null,
    createdAt = Date.now(),
    expiresAt,
  }) {
    return this.transaction(() => {
      this.stmt(`
        INSERT INTO files (id, name, mime, size, sha256, owner_node, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(id),
        String(name || "file.bin"),
        String(mime || "application/octet-stream"),
        sqlInt(size, 0),
        String(sha256),
        String(ownerNode || ""),
        sqlInt(createdAt, Date.now()),
        sqlInt(expiresAt, Date.now())
      );

      if (taskId) {
        const linkedTask = this.getTask(String(taskId));
        if (linkedTask) {
          this.linkFileToTask({
            fileId: id,
            taskId: linkedTask.id,
            contextId: contextId || linkedTask.context_id,
            createdAt,
          });
        }
      }

      return {
        id: String(id),
        uri: `hub://files/${id}`,
        name: String(name || "file.bin"),
        mime: String(mime || "application/octet-stream"),
        size: sqlInt(size, 0),
        sha256: String(sha256),
        owner_node: String(ownerNode || ""),
        created_at: sqlInt(createdAt, Date.now()),
        expires_at: sqlInt(expiresAt, Date.now()),
      };
    });
  }

  linkFileToTask({ fileId, taskId, contextId = "", createdAt = Date.now() }) {
    const fid = String(fileId || "").trim();
    const tid = String(taskId || "").trim();
    if (!FILE_ID_RE.test(fid) || !tid) return false;
    const fileRow = this.stmt("SELECT 1 FROM files WHERE id = ?").get(fid);
    if (!fileRow) return false;
    const taskRow = this.stmt("SELECT context_id FROM tasks WHERE id = ?").get(tid);
    if (!taskRow) return false;
    const cid = String(contextId || taskRow.context_id || "");
    const res = this.stmt(`
      INSERT OR IGNORE INTO file_links (file_id, task_id, context_id, created_at)
      VALUES (?, ?, ?, ?)
    `).run(fid, tid, cid, sqlInt(createdAt, Date.now()));
    return res.changes > 0;
  }

  listFileLinkedTasks(fileId) {
    const fid = String(fileId || "").trim();
    if (!FILE_ID_RE.test(fid)) return [];
    const rows = this.stmt(`
      SELECT t.* FROM file_links fl
      JOIN tasks t ON t.id = fl.task_id
      WHERE fl.file_id = ?
      ORDER BY fl.created_at ASC
    `).all(fid);
    return rows.map((r) => serializeTask(r));
  }

  listFileLinkedContexts(fileId) {
    const fid = String(fileId || "").trim();
    if (!FILE_ID_RE.test(fid)) return [];
    return this.stmt("SELECT DISTINCT context_id FROM file_links WHERE file_id = ?")
      .all(fid)
      .map((r) => String(r.context_id || ""))
      .filter(Boolean);
  }

  // 检查附件是否仍被未终局（running / waiting_confirm / paused_error）的协作流程关联，用于在确认长期停留时豁免过期清理。
  hasActiveWorkflowForFile(fileId) {
    const fid = String(fileId || "").trim();
    if (!FILE_ID_RE.test(fid)) return false;
    const row = this.stmt(`
      SELECT 1 FROM workflow_runs w
      JOIN tasks t ON t.run_id = w.id
      JOIN file_links fl ON fl.task_id = t.id
      WHERE w.status IN ('running', 'waiting_confirm', 'paused_error')
        AND fl.file_id = ?
      LIMIT 1
    `).get(fid);
    return Boolean(row);
  }

  // 为升级前的历史任务/消息附件回填多对多绑定，确保老库中的扇出附件同样可授权下载。
  backfillFileLinks() {
    const fileCount = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM files").get()?.cnt || 0);
    if (fileCount === 0) return 0;

    return this.transaction(() => {
      let inserted = 0;
      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO file_links (file_id, task_id, context_id, created_at)
        SELECT ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM files WHERE id = ?)
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ?)
      `);

      const linkIfPresent = (fid, tid, cid, ts) => {
        if (!FILE_ID_RE.test(String(fid || "")) || !tid) return;
        const r = insertStmt.run(fid, String(tid), String(cid || ""), sqlInt(ts, Date.now()), fid, String(tid));
        inserted += Number(r.changes || 0);
      };

      const taskRows = this.db.prepare(
        "SELECT id, context_id, attachments_json, receipt_json, created_at FROM tasks WHERE attachments_json != '[]' OR receipt_json IS NOT NULL"
      ).all();
      for (const t of taskRows) {
        for (const att of parseJson(t.attachments_json, [])) {
          const fid = extractHubFileId(att);
          if (fid) linkIfPresent(fid, t.id, t.context_id, t.created_at);
        }
        const receipt = parseJson(t.receipt_json, null);
        if (Array.isArray(receipt?.attachments)) {
          for (const att of receipt.attachments) {
            const fid = extractHubFileId(att);
            if (fid) linkIfPresent(fid, t.id, t.context_id, t.created_at);
          }
        }
      }

      const msgRows = this.db.prepare("SELECT id, task_id, context_id, attachments_json, created_at FROM messages WHERE attachments_json != '[]'").all();
      for (const m of msgRows) {
        for (const att of parseJson(m.attachments_json, [])) {
          const fid = extractHubFileId(att);
          if (fid) linkIfPresent(fid, m.task_id, m.context_id, m.created_at);
        }
      }

      return inserted;
    });
  }

  // ---- Idempotency & Watermarks ----

  getIdempotency(scope, tokenKey) {
    if (!tokenKey) return null;
    const row = this.stmt("SELECT result_json FROM idempotency WHERE scope = ? AND token_key = ?")
      .get(String(scope), String(tokenKey));
    return row ? parseJson(row.result_json, null) : null;
  }

  saveIdempotency(scope, tokenKey, result, now = Date.now()) {
    if (!tokenKey) return;
    // 更新映射时同步刷新 created_at，避免长期活跃的 feishu_card 等按首次创建时间被 7 天清理误删。
    this.stmt(`
      INSERT INTO idempotency (scope, token_key, result_json, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, token_key) DO UPDATE SET
        result_json = excluded.result_json,
        created_at = excluded.created_at
    `).run(String(scope), String(tokenKey), JSON.stringify(result), sqlInt(now, Date.now()));
  }

  deleteIdempotencyByScope(scope) {
    if (!scope) return 0;
    const res = this.stmt("DELETE FROM idempotency WHERE scope = ?").run(String(scope));
    return Number(res?.changes || 0);
  }

  getWatermark(actorId) {
    const row = this.stmt("SELECT last_seq FROM watermarks WHERE actor_id = ?").get(String(actorId));
    return row ? Number(row.last_seq) : 0;
  }

  setWatermark(actorId, seq) {
    this.stmt(`
      INSERT INTO watermarks (actor_id, last_seq, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET last_seq = MAX(watermarks.last_seq, excluded.last_seq), updated_at = excluded.updated_at
    `).run(String(actorId), sqlInt(seq, 0), Date.now());
  }

  // ---- Schedules ----

  upsertSchedule(input, { eventType = "schedule.updated", includeActorScope = true, silentIfUnchanged = false, eventExtra = {} } = {}) {
    return this.transaction(() => {
      const id = String(input.id).trim();
      const agentId = String(input.agent_id).trim();
      const now = sqlInt(input.now, Date.now());
      const existing = this.stmt("SELECT * FROM schedules WHERE agent_id = ? AND id = ?").get(agentId, id);

      const pickNullableInt = (val, prev) =>
        val === undefined ? (prev ?? null) : val === null ? null : sqlInt(val, null);
      const pickNullableStr = (val, prev) =>
        val === undefined ? (prev ?? null) : val === null || val === "" ? null : String(val);

      const nextName = sqlStr(input.name !== undefined ? input.name : (existing?.name || id)) || id;
      const rawDriver = input.driver !== undefined ? input.driver : (existing?.driver || "edge");
      const nextDriver = rawDriver === "hub" ? "hub" : "edge";
      const nextCronExpr = sqlStr(input.cron_expr !== undefined ? input.cron_expr : (existing?.cron_expr || "")) || "";
      const nextIntervalMin = Math.max(1, sqlInt(input.interval_min !== undefined ? input.interval_min : (existing?.interval_min ?? 60), 60));
      const nextTimezone = sqlStr(input.timezone !== undefined ? input.timezone : (existing?.timezone || DEFAULT_TIMEZONE)) || DEFAULT_TIMEZONE;
      const nextGraceSec = pickNullableInt(input.grace_sec, existing?.grace_sec);
      const nextSummary = sqlStr(input.summary !== undefined ? input.summary : (existing?.summary || "")) || "";
      const nextTemplateVal = input.task_template !== undefined
        ? (input.task_template && typeof input.task_template === "object" ? input.task_template : {})
        : parseJson(existing?.task_template_json, {});
      const rawCtxMode = input.context_mode !== undefined ? input.context_mode : (existing?.context_mode || "per_run");
      const nextContextMode = rawCtxMode === "rolling" ? "rolling" : "per_run";
      const nextPinnedCtx = pickNullableStr(input.pinned_context_id, existing?.pinned_context_id);
      const rawOverlap = input.overlap_policy !== undefined ? input.overlap_policy : (existing?.overlap_policy || "skip");
      const nextOverlap = rawOverlap === "allow" ? "allow" : "skip";
      const rawMisfire = input.misfire_policy !== undefined ? input.misfire_policy : (existing?.misfire_policy || "fire_once");
      const nextMisfire = rawMisfire === "skip" ? "skip" : "fire_once";
      const nextTriggerable = sqlBool(
        input.triggerable !== undefined
          ? input.triggerable
          : existing?.triggerable !== undefined && existing?.triggerable !== null
            ? existing.triggerable
            : nextDriver === "hub"
      );
      const nextRunAt = pickNullableInt(input.next_run_at, existing?.next_run_at);
      const nextLastTickAt = pickNullableInt(input.last_tick_at, existing?.last_tick_at);
      const nextLastRunAt = pickNullableInt(input.last_run_at, existing?.last_run_at);
      const nextLastDurationMs = pickNullableInt(input.last_duration_ms, existing?.last_duration_ms);
      const nextLastOutcome = pickNullableStr(input.last_outcome, existing?.last_outcome);
      const nextLastTaskId = pickNullableStr(input.last_task_id, existing?.last_task_id);
      const nextAlertedMissedAt = pickNullableInt(input.alerted_missed_at, existing?.alerted_missed_at);
      const nextRecentTicksVal = input.recent_ticks !== undefined
        ? (Array.isArray(input.recent_ticks) ? input.recent_ticks : [])
        : parseJson(existing?.recent_ticks_json, []);
      const nextEnabled = sqlBool(input.enabled !== undefined ? input.enabled : (existing ? existing.enabled : true));
      // created_by 仅在首次建档时记录；后续内部打卡/心跳若未显式传入 updated_by，保留最近操作者审计信息。
      const nextCreatedBy = existing
        ? (sqlStr(existing.created_by) || "owner")
        : (sqlStr(input.created_by !== undefined ? input.created_by : input.updated_by) || "owner");
      const nextUpdatedBy = sqlStr(
        input.updated_by !== undefined
          ? input.updated_by
          : (existing ? (existing.updated_by || "owner") : nextCreatedBy)
      ) || "owner";

      if (existing && silentIfUnchanged) {
        const unchanged =
          nextName === existing.name &&
          nextDriver === (existing.driver || "edge") &&
          nextCronExpr === (existing.cron_expr || "") &&
          nextIntervalMin === Number(existing.interval_min ?? 60) &&
          nextTimezone === (existing.timezone || DEFAULT_TIMEZONE) &&
          nextGraceSec === (existing.grace_sec ?? null) &&
          nextSummary === (existing.summary || "") &&
          deepValuesEqual(nextTemplateVal, parseJson(existing.task_template_json, {})) &&
          nextContextMode === (existing.context_mode || "per_run") &&
          nextPinnedCtx === (existing.pinned_context_id ?? null) &&
          nextOverlap === (existing.overlap_policy || "skip") &&
          nextMisfire === (existing.misfire_policy || "fire_once") &&
          nextTriggerable === Number(existing.triggerable ?? (nextDriver === "hub" ? 1 : 0)) &&
          nextEnabled === Number(existing.enabled);
        if (unchanged) {
          return serializeSchedule(existing);
        }
      }

      const createdAt = existing?.created_at ?? now;
      this.stmt(`
        INSERT INTO schedules (
          id, agent_id, name, driver, cron_expr, interval_min, timezone, grace_sec,
          summary, task_template_json, context_mode, pinned_context_id,
          overlap_policy, misfire_policy, triggerable,
          next_run_at, last_tick_at, last_run_at, last_duration_ms, last_outcome, last_task_id,
          alerted_missed_at, recent_ticks_json, enabled, created_by, updated_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, id) DO UPDATE SET
          name = excluded.name,
          driver = excluded.driver,
          cron_expr = excluded.cron_expr,
          interval_min = excluded.interval_min,
          timezone = excluded.timezone,
          grace_sec = excluded.grace_sec,
          summary = excluded.summary,
          task_template_json = excluded.task_template_json,
          context_mode = excluded.context_mode,
          pinned_context_id = excluded.pinned_context_id,
          overlap_policy = excluded.overlap_policy,
          misfire_policy = excluded.misfire_policy,
          triggerable = excluded.triggerable,
          next_run_at = excluded.next_run_at,
          last_tick_at = excluded.last_tick_at,
          last_run_at = excluded.last_run_at,
          last_duration_ms = excluded.last_duration_ms,
          last_outcome = excluded.last_outcome,
          last_task_id = excluded.last_task_id,
          alerted_missed_at = excluded.alerted_missed_at,
          recent_ticks_json = excluded.recent_ticks_json,
          enabled = excluded.enabled,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(
        id,
        agentId,
        nextName,
        nextDriver,
        nextCronExpr,
        nextIntervalMin,
        nextTimezone,
        nextGraceSec,
        nextSummary,
        JSON.stringify(nextTemplateVal),
        nextContextMode,
        nextPinnedCtx,
        nextOverlap,
        nextMisfire,
        nextTriggerable,
        nextRunAt,
        nextLastTickAt,
        nextLastRunAt,
        nextLastDurationMs,
        nextLastOutcome,
        nextLastTaskId,
        nextAlertedMissedAt,
        JSON.stringify(nextRecentTicksVal),
        nextEnabled,
        nextCreatedBy,
        nextUpdatedBy,
        createdAt,
        now
      );

      if (eventType) {
        const seq = this.nextSeq();
        this.emitChange({
          type: eventType,
          seq,
          ...(includeActorScope ? { agentId } : {}),
          scheduleId: id,
          ...eventExtra,
        });
      }
      return this.getSchedule(agentId, id);
    });
  }

  getSchedule(agentId, id) {
    const row = this.stmt("SELECT * FROM schedules WHERE agent_id = ? AND id = ?").get(String(agentId), String(id));
    return serializeSchedule(row);
  }

  listSchedules(agentId = null) {
    const rows = agentId
      ? this.stmt("SELECT * FROM schedules WHERE agent_id = ? ORDER BY id ASC").all(String(agentId))
      : this.stmt("SELECT * FROM schedules ORDER BY agent_id ASC, id ASC").all();
    return rows.map((r) => serializeSchedule(r));
  }

  countEdgeSchedulesForAgent(agentId) {
    const row = this.stmt(
      "SELECT COUNT(*) AS cnt FROM schedules WHERE agent_id = ? AND driver = 'edge'"
    ).get(String(agentId));
    return Number(row?.cnt || 0);
  }

  _hubTaskSqlPredicate(alias = "") {
    const p = alias ? `${alias}.` : "";
    const validParams = `(${p}params_json IS NOT NULL AND json_valid(${p}params_json))`;
    // 优先判断可信 Hub 归属（run_id、Hub 编排 source、可信 coordinator _origin），不被任何业务 params._edge_schedule 劫持。
    return `(
      COALESCE(${p}source, '') != 'edge_cron'
      AND (
        ${p}run_id IS NOT NULL
        OR COALESCE(${p}source, '') IN ('hub_cron', 'hub_event', 'workflow', 'coordinator')
        OR COALESCE(CASE WHEN ${validParams} THEN json_extract(${p}params_json, '$.coordinator._origin') ELSE '' END, '') = 'hub:coordinator:v1'
        OR COALESCE(CASE WHEN ${validParams} THEN json_extract(${p}params_json, '$._coord_subtask._origin') ELSE '' END, '') = 'hub:coordinator:v1'
      )
    )`;
  }

  _edgeTaskSqlPredicate(alias = "") {
    return `(NOT ${this._hubTaskSqlPredicate(alias)})`;
  }

  hasUnresolvedEdgeFailure(agentId, scheduleId, { sinceCreatedAt = null } = {}) {
    const hasSince = sinceCreatedAt !== null && sinceCreatedAt !== undefined && Number.isFinite(Number(sinceCreatedAt));
    // 仅按执行失败态（failed/rejected）做连续失败告警去重，与机主手动取消重试产生的 canceled 解耦；
    // 使用入账/完成时刻 COALESCE(completed_at, created_at) 判定生命周期，避免带 duration_ms 的首次失败漏去重。
    const sql = hasSince
      ? `
        SELECT 1 FROM tasks
        WHERE to_agent_id = ? AND schedule_id = ?
          AND state IN ('failed', 'rejected')
          AND resolved_at IS NULL
          AND COALESCE(completed_at, created_at) >= ?
          AND ${this._edgeTaskSqlPredicate()}
        LIMIT 1
      `
      : `
        SELECT 1 FROM tasks
        WHERE to_agent_id = ? AND schedule_id = ?
          AND state IN ('failed', 'rejected')
          AND resolved_at IS NULL
          AND ${this._edgeTaskSqlPredicate()}
        LIMIT 1
      `;
    const row = hasSince
      ? this.stmt(sql).get(String(agentId), String(scheduleId), Math.trunc(Number(sinceCreatedAt)))
      : this.stmt(sql).get(String(agentId), String(scheduleId));
    return Boolean(row);
  }

  listMutedScheduleIds(agentId) {
    // 仅返回该 Agent 自身的外部自管（driver='edge'）静默条目，避免混入 Hub 定时 ID 干扰外部 Bot 判断。
    const rows = this.stmt(
      "SELECT id FROM schedules WHERE agent_id = ? AND driver = 'edge' AND enabled = 0 ORDER BY id ASC"
    ).all(String(agentId));
    return rows.map((r) => String(r.id));
  }

  listRecentScheduleTasks(agentId = null, perScheduleLimit = 15) {
    const safeLimit = Math.min(Math.max(sqlInt(perScheduleLimit, 15), 1), 100);
    const edgePred = this._edgeTaskSqlPredicate();
    const where = agentId
      ? `WHERE schedule_id IS NOT NULL AND to_agent_id = ? AND ${edgePred}`
      : `WHERE schedule_id IS NOT NULL AND ${edgePred}`;
    // 窗口过滤仅走索引列筛选出 id，仅对命中窗口的少量行回表提取 receipt_json 摘要，避免历史全表 JSON 解析。
    const sql = `
      WITH filtered AS MATERIALIZED (
        SELECT id
        FROM (
          SELECT id,
                 ROW_NUMBER() OVER (PARTITION BY to_agent_id, schedule_id ORDER BY created_at DESC) AS rn
          FROM tasks
          ${where}
        )
        WHERE rn <= ?
      )
      SELECT t.id, t.context_id, t.from_node, t.to_agent_id, t.source, t.schedule_id, t.state, t.title,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) THEN json_extract(t.receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) THEN substr(json_extract(t.receipt_json, '$.text'), 1, 300) ELSE NULL END AS receipt_text_head,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) AND json_type(t.receipt_json, '$.data.notify.title') IN ('text', 'integer', 'real') THEN substr(json_extract(t.receipt_json, '$.data.notify.title'), 1, 160) ELSE NULL END AS receipt_notify_title,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) AND json_type(t.receipt_json, '$.data.notify.body') IN ('text', 'integer', 'real') THEN substr(json_extract(t.receipt_json, '$.data.notify.body'), 1, 300) ELSE NULL END AS receipt_notify_body,
             t.error_message, t.created_at, t.completed_at, t.resolved_at
      FROM filtered f
      JOIN tasks t ON t.id = f.id
      ORDER BY t.created_at DESC
    `;
    return agentId
      ? this.stmt(sql).all(String(agentId), safeLimit)
      : this.stmt(sql).all(safeLimit);
  }

  // 按 schedule_id 聚合查回全部参与 Agent 的子任务（含 run_id 与 step_index），防止多目标 Hub 定时漏掉同伴状态；
  // 严格排除 Edge 归属任务，防止同名 Hub/Edge 历史相互污染。
  listRecentTasksByScheduleIds(scheduleIds = [], perScheduleLimit = 45) {
    const ids = [...new Set((Array.isArray(scheduleIds) ? scheduleIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    const safeLimit = Math.min(Math.max(sqlInt(perScheduleLimit, 45), 1), 200);
    const placeholders = ids.map(() => "?").join(",");
    const hubPred = this._hubTaskSqlPredicate();
    const sql = `
      WITH filtered AS MATERIALIZED (
        SELECT id
        FROM (
          SELECT id,
                 ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, id DESC) AS rn
          FROM tasks
          WHERE schedule_id IN (${placeholders}) AND ${hubPred}
        )
        WHERE rn <= ?
      )
      SELECT t.id, t.context_id, t.run_id, t.step_index, t.parent_task_id, t.from_node, t.to_agent_id, t.source, t.schedule_id, t.state, t.title,
             json_extract(t.params_json, '$.coordinator') AS coordinator_json,
             json_extract(t.params_json, '$._coord_subtask') AS coord_subtask_json,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) THEN json_extract(t.receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) THEN substr(json_extract(t.receipt_json, '$.text'), 1, 300) ELSE NULL END AS receipt_text_head,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) AND json_type(t.receipt_json, '$.data.notify.title') IN ('text', 'integer', 'real') THEN substr(json_extract(t.receipt_json, '$.data.notify.title'), 1, 160) ELSE NULL END AS receipt_notify_title,
             CASE WHEN t.receipt_json IS NOT NULL AND json_valid(t.receipt_json) AND json_type(t.receipt_json, '$.data.notify.body') IN ('text', 'integer', 'real') THEN substr(json_extract(t.receipt_json, '$.data.notify.body'), 1, 300) ELSE NULL END AS receipt_notify_body,
             t.error_message, t.created_at, t.completed_at, t.resolved_at
      FROM filtered f
      JOIN tasks t ON t.id = f.id
      ORDER BY t.created_at DESC, t.id DESC
    `;
    return this.stmtForIn(sql, ids.length).all(...ids, safeLimit);
  }

  hasActiveScheduleWorkflowRun(scheduleId, contextId = null) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return null;
    if (contextId) {
      return this.stmt(`
        SELECT id, status, context_id FROM workflow_runs
        WHERE schedule_id = ? AND context_id = ? AND status IN ('running', 'waiting_confirm')
        LIMIT 1
      `).get(sid, String(contextId)) || null;
    }
    return this.stmt(`
      SELECT id, status, context_id FROM workflow_runs
      WHERE schedule_id = ? AND status IN ('running', 'waiting_confirm')
      LIMIT 1
    `).get(sid) || null;
  }

  hasActiveScheduleCoordinatorRun(scheduleId, contextId = null) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return null;
    const sql = contextId
      ? `SELECT id, context_id, json_extract(params_json, '$.coordinator.status') AS status
         FROM tasks
         WHERE schedule_id = ? AND context_id = ?
           AND source = 'coordinator'
           AND json_extract(params_json, '$.coordinator.enabled') = 1
           AND json_extract(params_json, '$.coordinator._origin') = 'hub:coordinator:v1'
           AND json_extract(params_json, '$.coordinator.round') = 1
           AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      : `SELECT id, context_id, json_extract(params_json, '$.coordinator.status') AS status
         FROM tasks
         WHERE schedule_id = ?
           AND source = 'coordinator'
           AND json_extract(params_json, '$.coordinator.enabled') = 1
           AND json_extract(params_json, '$.coordinator._origin') = 'hub:coordinator:v1'
           AND json_extract(params_json, '$.coordinator.round') = 1
           AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`;
    const row = contextId
      ? this.stmt(sql).get(sid, String(contextId))
      : this.stmt(sql).get(sid);
    return row ? { id: row.id, status: row.status, context_id: row.context_id } : null;
  }

  hasFailedScheduleSiblingTask(scheduleId, contextId, { driver = null, agentId = null } = {}) {
    if (driver === "edge") {
      const sql = agentId
        ? `SELECT id, state FROM tasks
           WHERE schedule_id = ? AND context_id = ? AND to_agent_id = ?
             AND state IN ('failed', 'rejected', 'canceled')
             AND resolved_at IS NULL
             AND ${this._edgeTaskSqlPredicate()}
           LIMIT 1`
        : `SELECT id, state FROM tasks
           WHERE schedule_id = ? AND context_id = ?
             AND state IN ('failed', 'rejected', 'canceled')
             AND resolved_at IS NULL
             AND ${this._edgeTaskSqlPredicate()}
           LIMIT 1`;
      return (agentId
        ? this.stmt(sql).get(String(scheduleId), String(contextId), String(agentId))
        : this.stmt(sql).get(String(scheduleId), String(contextId))) || null;
    }
    if (driver === "hub") {
      const row = this.stmt(`
        SELECT id, state FROM tasks
        WHERE schedule_id = ? AND context_id = ?
          AND state IN ('failed', 'rejected', 'canceled')
          AND resolved_at IS NULL
          AND ${this._hubTaskSqlPredicate()}
        LIMIT 1
      `).get(String(scheduleId), String(contextId));
      return row || null;
    }
    const row = this.stmt(`
      SELECT id, state FROM tasks
      WHERE schedule_id = ? AND context_id = ?
        AND state IN ('failed', 'rejected', 'canceled')
        AND resolved_at IS NULL
      LIMIT 1
    `).get(String(scheduleId), String(contextId));
    return row || null;
  }

  recordScheduleTaskActivity(
    agentId,
    scheduleId,
    { taskId = null, outcome = undefined, durationMs = undefined, touchRunAt = false, clearAlert = false, contextId = null, driver = null, now = Date.now() } = {}
  ) {
    const sid = String(scheduleId);
    const targetAid = String(agentId);
    const explicitDriver = driver === "hub" || driver === "edge" ? driver : null;
    let ownerAgentId = null;

    if (explicitDriver === "edge") {
      const edgeRow = this.stmt(
        "SELECT agent_id FROM schedules WHERE agent_id = ? AND id = ? AND driver = 'edge'"
      ).get(targetAid, sid);
      ownerAgentId = edgeRow ? edgeRow.agent_id : null;
      if (!ownerAgentId) return;
    } else if (explicitDriver === "hub" || targetAid === "__hub__") {
      // 优先命中 __hub__ 虚拟归属；若仅存在存量按具体 agent_id 归属的 Hub 定时行也能精准回写，绝不回写 Edge 行。
      const hubRows = this.stmt(
        "SELECT agent_id FROM schedules WHERE id = ? AND driver = 'hub' ORDER BY CASE WHEN agent_id = '__hub__' THEN 0 ELSE 1 END, updated_at DESC"
      ).all(sid);
      if (hubRows.length === 1 || hubRows[0]?.agent_id === "__hub__") {
        ownerAgentId = hubRows[0].agent_id;
      } else if (hubRows.length > 1 && contextId) {
        const siblingRow = this.stmt(`
          SELECT s.agent_id
          FROM schedules s
          JOIN tasks t ON t.id = s.last_task_id
          WHERE s.id = ? AND s.driver = 'hub' AND t.context_id = ?
          LIMIT 1
        `).get(sid, String(contextId));
        ownerAgentId = siblingRow ? siblingRow.agent_id : hubRows[0].agent_id;
      } else if (hubRows.length > 1) {
        ownerAgentId = hubRows[0].agent_id;
      }
      if (!ownerAgentId) return;
    }

    if (!ownerAgentId) {
      // 未显式指定 driver 时仅匹配归属该 agentId 的直接行，严禁在归属不明时跨驱动回写 __hub__ 行。
      const directRow = this.stmt("SELECT agent_id FROM schedules WHERE agent_id = ? AND id = ?").get(targetAid, sid);
      if (directRow) {
        ownerAgentId = directRow.agent_id;
      }
    }
    if (!ownerAgentId && contextId) {
      const siblingRow = this.stmt(`
        SELECT s.agent_id
        FROM schedules s
        JOIN tasks t ON t.id = s.last_task_id
        WHERE s.id = ? AND t.context_id = ?
        LIMIT 1
      `).get(sid, String(contextId));
      if (siblingRow) ownerAgentId = siblingRow.agent_id;
    }

    if (!ownerAgentId) {
      const hubRows = this.stmt("SELECT agent_id, task_template_json FROM schedules WHERE id = ? AND driver = 'hub'").all(sid);
      const matches = hubRows.filter((r) => {
        const tpl = parseJson(r.task_template_json, {});
        const list = [];
        if (Array.isArray(tpl?.steps)) {
          for (const st of tpl.steps) {
            const arr = Array.isArray(st?.agents) ? st.agents : st?.agents ? [st.agents] : [];
            for (const x of arr) {
              const clean = String(x || "").trim();
              if (clean) list.push(clean);
            }
          }
        }
        const toRaw = tpl?.to;
        for (const x of Array.isArray(toRaw) ? toRaw : toRaw ? [toRaw] : []) {
          const clean = String(x || "").trim();
          if (clean) list.push(clean);
        }
        if (tpl?.summarize_by) list.push(String(tpl.summarize_by).trim());
        return list.includes(targetAid);
      });
      if (matches.length === 1) {
        ownerAgentId = matches[0].agent_id;
      } else if (hubRows.length === 1) {
        ownerAgentId = hubRows[0].agent_id;
      }
    }

    if (!ownerAgentId) return;

    const sets = [];
    const vals = [];
    if (touchRunAt) {
      sets.push("last_tick_at = ?", "last_run_at = ?");
      vals.push(sqlInt(now), sqlInt(now));
    }
    if (taskId !== null && taskId !== undefined) {
      sets.push("last_task_id = ?");
      vals.push(String(taskId));
    }
    if (outcome !== undefined) {
      sets.push("last_outcome = ?");
      vals.push(outcome === null ? null : String(outcome));
    }
    if (durationMs !== undefined && durationMs !== null && Number.isFinite(Number(durationMs))) {
      sets.push("last_duration_ms = ?");
      vals.push(Math.max(0, Math.trunc(Number(durationMs))));
    }
    if (clearAlert) {
      sets.push("alerted_missed_at = NULL");
    }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    vals.push(sqlInt(now), String(ownerAgentId), sid);
    this.stmt(`UPDATE schedules SET ${sets.join(", ")} WHERE agent_id = ? AND id = ?`).run(...vals);
  }

  deleteSchedule(agentId, id) {
    return this.transaction(() => {
      const res = this.stmt("DELETE FROM schedules WHERE agent_id = ? AND id = ?").run(String(agentId), String(id));
      if (res.changes > 0) {
        const seq = this.nextSeq();
        this.emitChange({ type: "schedule.deleted", seq, agentId: String(agentId), scheduleId: String(id) });
        return true;
      }
      return false;
    });
  }

  // ---- WorkflowRuns（步骤协作实例） ----

  createWorkflowRun(input) {
    return this.transaction(() => {
      const now = sqlInt(input.now, Date.now());
      const id = String(input.id || randomId("wf")).trim();
      this.stmt(`
        INSERT INTO workflow_runs (
          id, context_id, schedule_id, playbook_id, playbook_name, from_node, title, goal_text,
          attachments_json, status, current_step_index, steps_json, step_states_json,
          final_summary, error_message, notify_audit_json, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        String(input.context_id),
        input.schedule_id ? String(input.schedule_id) : null,
        input.playbook_id ? String(input.playbook_id) : null,
        sqlStr(input.playbook_name || ""),
        sqlStr(input.from_node || "owner"),
        sqlStr(input.title || ""),
        sqlStr(input.goal_text || ""),
        JSON.stringify(Array.isArray(input.attachments) ? input.attachments : []),
        sqlStr(input.status || "running"),
        sqlInt(input.current_step_index, 0),
        JSON.stringify(Array.isArray(input.steps) ? input.steps : []),
        JSON.stringify(Array.isArray(input.step_states) ? input.step_states : []),
        sqlStr(input.final_summary || ""),
        input.error_message !== undefined && input.error_message !== null ? String(input.error_message) : null,
        input.notify_audit !== undefined && input.notify_audit !== null ? JSON.stringify(input.notify_audit) : null,
        now,
        now,
        input.completed_at !== undefined && input.completed_at !== null ? sqlInt(input.completed_at) : null
      );
      return this.getWorkflowRun(id);
    });
  }

  getWorkflowRun(id) {
    const row = this.stmt("SELECT * FROM workflow_runs WHERE id = ?").get(String(id));
    return serializeWorkflowRun(row);
  }

  getLatestWorkflowRunByContext(contextId) {
    const row = this.stmt(`
      SELECT * FROM workflow_runs
      WHERE context_id = ?
      ORDER BY CASE WHEN status IN ('running', 'waiting_confirm', 'paused_error') THEN 0 ELSE 1 END ASC,
               updated_at DESC,
               created_at DESC
      LIMIT 1
    `).get(String(contextId));
    return serializeWorkflowRun(row);
  }

  listWorkflowRunsForContexts(contextIds = []) {
    const ids = [...new Set((Array.isArray(contextIds) ? contextIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.stmtForIn(`
      SELECT id, context_id, schedule_id, from_node, playbook_id, playbook_name, status, current_step_index, steps_json, created_at, updated_at
      FROM workflow_runs
      WHERE context_id IN (${placeholders})
      ORDER BY CASE WHEN status IN ('running', 'waiting_confirm', 'paused_error') THEN 0 ELSE 1 END ASC,
               updated_at DESC,
               created_at DESC
    `, ids.length).all(...ids);
    return rows.map((row) => {
      const steps = parseJson(row.steps_json, []);
      const curIdx = Number(row.current_step_index ?? 0);
      return {
        id: row.id,
        context_id: row.context_id,
        schedule_id: row.schedule_id ?? null,
        from_node: row.from_node || "",
        playbook_id: row.playbook_id ?? null,
        playbook_name: row.playbook_name || "",
        status: row.status,
        current_step_index: curIdx,
        is_dag: Array.isArray(steps) && steps.some((step) => Array.isArray(step?.depends_on)),
        total_steps: Array.isArray(steps) ? steps.length : 0,
        current_step_name: Array.isArray(steps) ? steps[curIdx]?.name || "" : "",
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
      };
    });
  }

  listRecentScheduleWorkflowRuns(limitOrScheduleIds = 60, perScheduleLimit = 15) {
    if (Array.isArray(limitOrScheduleIds)) {
      const ids = [...new Set(limitOrScheduleIds.map((x) => String(x || "").trim()).filter(Boolean))];
      if (!ids.length) return [];
      const safePer = Math.min(Math.max(sqlInt(perScheduleLimit, 15), 1), 100);
      const placeholders = ids.map(() => "?").join(",");
      const rows = this.stmtForIn(`
        SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, rowid DESC) AS rn
          FROM workflow_runs
          WHERE schedule_id IN (${placeholders})
        )
        WHERE rn <= ?
        ORDER BY created_at DESC, rn ASC
      `, ids.length).all(...ids, safePer);
      return rows.map((r) => serializeWorkflowRun(r));
    }
    const safeLimit = Math.min(Math.max(sqlInt(limitOrScheduleIds, 60), 1), 500);
    const rows = this.stmt(`
      SELECT * FROM workflow_runs
      WHERE schedule_id IS NOT NULL
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(safeLimit);
    return rows.map((r) => serializeWorkflowRun(r));
  }

  listWorkflowRunsByContext(contextId) {
    const rows = this.stmt(
      "SELECT * FROM workflow_runs WHERE context_id = ? ORDER BY created_at ASC"
    ).all(String(contextId));
    return rows.map((r) => serializeWorkflowRun(r));
  }

  listWorkflowRuns(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.status) {
      clauses.push("status = ?");
      args.push(String(filter.status));
    }
    if (Array.isArray(filter.states) && filter.states.length) {
      clauses.push(`status IN (${filter.states.map(() => "?").join(",")})`);
      args.push(...filter.states.map(String));
    }
    if (filter.from_node && filter.include_schedule_runs) {
      clauses.push("(from_node = ? OR schedule_id IS NOT NULL)");
      args.push(String(filter.from_node));
    } else if (filter.from_node) {
      clauses.push("from_node = ?");
      args.push(String(filter.from_node));
    }
    if (filter.context_id) {
      clauses.push("context_id = ?");
      args.push(String(filter.context_id));
    }
    if (filter.schedule_id) {
      clauses.push("schedule_id = ?");
      args.push(String(filter.schedule_id));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Number(filter.limit || 100), 1), 500);
    const inCount = Array.isArray(filter.states) ? filter.states.length : 0;
    const rows = this.stmtForIn(
      `SELECT * FROM workflow_runs ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      inCount
    ).all(...args, limit);
    return rows.map((r) => serializeWorkflowRun(r));
  }

  updateWorkflowRun(id, patch) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM workflow_runs WHERE id = ?").get(String(id));
      if (!existing) return null;
      const now = sqlInt(patch.now, Date.now());
      const nextStatus = patch.status !== undefined ? String(patch.status) : existing.status;
      const nextStepIdx = patch.current_step_index !== undefined ? sqlInt(patch.current_step_index, 0) : Number(existing.current_step_index ?? 0);
      const nextSteps = patch.steps !== undefined ? patch.steps : parseJson(existing.steps_json, []);
      const nextStepStates = patch.step_states !== undefined ? patch.step_states : parseJson(existing.step_states_json, []);
      const nextFinalSummary = patch.final_summary !== undefined ? String(patch.final_summary || "") : (existing.final_summary || "");
      const nextError = patch.error_message !== undefined
        ? (patch.error_message === null ? null : String(patch.error_message))
        : existing.error_message;
      const nextNotifyAuditJson = patch.notify_audit !== undefined
        ? (patch.notify_audit === null ? null : JSON.stringify(patch.notify_audit))
        : existing.notify_audit_json;
      const nextCompletedAt = patch.completed_at !== undefined
        ? (patch.completed_at === null ? null : sqlInt(patch.completed_at))
        : existing.completed_at;

      this.stmt(`
        UPDATE workflow_runs SET
          status = ?, current_step_index = ?, steps_json = ?, step_states_json = ?,
          final_summary = ?, error_message = ?, notify_audit_json = ?, updated_at = ?, completed_at = ?
        WHERE id = ?
      `).run(
        nextStatus,
        nextStepIdx,
        JSON.stringify(nextSteps),
        JSON.stringify(nextStepStates),
        nextFinalSummary,
        nextError,
        nextNotifyAuditJson,
        now,
        nextCompletedAt,
        String(id)
      );
      return this.getWorkflowRun(id);
    });
  }

  patchWorkflowRunNotifyAudit(runId, patch = {}, { expectedEventSeq = null, requireExisting = false } = {}) {
    return this.transaction(() => {
      const row = this.stmt("SELECT notify_audit_json FROM workflow_runs WHERE id = ?").get(String(runId));
      if (!row) return null;
      if (requireExisting && !row.notify_audit_json) return null;
      const cur = row.notify_audit_json ? parseJson(row.notify_audit_json, {}) : {};
      const base = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
      // 防止慢速异步投递回调滞后覆盖后续更新轮次（如重试后重新完成的审计）
      if (
        expectedEventSeq !== null &&
        expectedEventSeq !== undefined &&
        Number.isFinite(Number(base.event_seq)) &&
        Number(base.event_seq) > Number(expectedEventSeq)
      ) {
        return this.getWorkflowRun(runId);
      }
      const next = {
        ...base,
        ...(patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {}),
      };
      this.stmt("UPDATE workflow_runs SET notify_audit_json = ? WHERE id = ?").run(
        JSON.stringify(next),
        String(runId)
      );
      return this.getWorkflowRun(runId);
    });
  }

  deleteWorkflowRunsByContext(contextId) {
    const res = this.stmt("DELETE FROM workflow_runs WHERE context_id = ?").run(String(contextId));
    return Number(res.changes || 0);
  }

  // 原子折叠自动定时运行的纯静默空跑：先显式删除 messages/tasks 以保证 FTS5 触发器生效，再清理 workflow_runs 并回写调度 tick 状态。
  compactSilentScheduleNoop({
    scheduleAgentId,
    scheduleId,
    runId,
    contextId,
    taskIds = [],
    tickEntry = null,
    now = Date.now(),
  } = {}) {
    const cleanAgentId = String(scheduleAgentId || "").trim();
    const cleanScheduleId = String(scheduleId || "").trim();
    const cleanRunId = String(runId || "").trim();
    const cleanContextId = String(contextId || "").trim();
    const cleanTaskIds = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!cleanAgentId || !cleanScheduleId || !cleanRunId || !cleanContextId || !cleanTaskIds.length) {
      return { compacted: false, reason: "invalid_args" };
    }
    const ts = sqlInt(now, Date.now());
    const taskIdSet = new Set(cleanTaskIds);

    return this.transaction(() => {
      const schRow = this.stmt("SELECT * FROM schedules WHERE agent_id = ? AND id = ? AND driver = 'hub'").get(
        cleanAgentId,
        cleanScheduleId
      );
      if (!schRow) return { compacted: false, reason: "schedule_not_found" };
      if (schRow.context_mode === "rolling" || (schRow.pinned_context_id && schRow.pinned_context_id === cleanContextId)) {
        return { compacted: false, reason: "rolling_context" };
      }

      const runRow = this.stmt(
        "SELECT id, schedule_id, context_id FROM workflow_runs WHERE id = ?"
      ).get(cleanRunId);
      if (!runRow || runRow.schedule_id !== cleanScheduleId || runRow.context_id !== cleanContextId) {
        return { compacted: false, reason: "run_mismatch" };
      }

      const extraRun = this.stmt(
        "SELECT 1 FROM workflow_runs WHERE context_id = ? AND id != ? LIMIT 1"
      ).get(cleanContextId, cleanRunId);
      if (extraRun) return { compacted: false, reason: "extra_workflow_runs" };

      const ph = cleanTaskIds.map(() => "?").join(",");
      const relatedTasks = this.stmtForIn(
        `SELECT id FROM tasks WHERE context_id = ? OR run_id = ? OR parent_task_id IN (${ph})`,
        cleanTaskIds.length
      ).all(cleanContextId, cleanRunId, ...cleanTaskIds);
      if (relatedTasks.length !== cleanTaskIds.length || relatedTasks.some((r) => !taskIdSet.has(String(r.id)))) {
        return { compacted: false, reason: "extra_tasks" };
      }

      const hasFileLink = this.stmtForIn(
        `SELECT 1 FROM file_links WHERE context_id = ? OR task_id IN (${ph}) LIMIT 1`,
        cleanTaskIds.length
      ).get(cleanContextId, ...cleanTaskIds);
      if (hasFileLink) return { compacted: false, reason: "has_file_links" };

      const hasActivity = this.stmtForIn(
        `SELECT 1 FROM task_activities WHERE context_id = ? OR task_id IN (${ph}) LIMIT 1`,
        cleanTaskIds.length
      ).get(cleanContextId, ...cleanTaskIds);
      if (hasActivity) return { compacted: false, reason: "has_activities" };

      const badMsg = this.stmtForIn(
        `SELECT 1 FROM messages
         WHERE (context_id = ? OR task_id IN (${ph}))
           AND (kind NOT IN ('dispatch', 'status', 'receipt') OR task_id NOT IN (${ph}))
         LIMIT 1`,
        cleanTaskIds.length * 2
      ).get(cleanContextId, ...cleanTaskIds, ...cleanTaskIds);
      if (badMsg) return { compacted: false, reason: "extra_messages" };

      // 显式先删 messages 再删 tasks，避免 SQLite 默认 recursive_triggers=OFF 下级联删除跳过 trg_messages_fts_ad。
      this.stmtForIn(`DELETE FROM messages WHERE task_id IN (${ph})`, cleanTaskIds.length).run(...cleanTaskIds);
      this.stmtForIn(`DELETE FROM tasks WHERE id IN (${ph})`, cleanTaskIds.length).run(...cleanTaskIds);
      this.stmt("DELETE FROM workflow_runs WHERE id = ?").run(cleanRunId);

      const prevTicks = parseJson(schRow.recent_ticks_json, []);
      const safeTicks = Array.isArray(prevTicks) ? prevTicks : [];
      const nextTick = {
        at: sqlInt(tickEntry?.at, ts),
        outcome: "noop",
        compacted: true,
        duration_ms:
          tickEntry?.duration_ms !== undefined && tickEntry?.duration_ms !== null && Number.isFinite(Number(tickEntry.duration_ms))
            ? Math.max(0, Math.trunc(Number(tickEntry.duration_ms)))
            : null,
        summary: String(tickEntry?.summary || "").slice(0, 300),
      };
      const nextTicks = [...safeTicks, nextTick].slice(-20);

      let nextLastTaskId = schRow.last_task_id ?? null;
      let nextLastRunAt = schRow.last_run_at ?? null;
      let nextLastDurationMs = schRow.last_duration_ms ?? null;

      if (!nextLastTaskId || taskIdSet.has(String(nextLastTaskId))) {
        const prevWf = this.stmt(
          "SELECT id, step_states_json, created_at, completed_at FROM workflow_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
        ).get(cleanScheduleId);
        const hubPred = this._hubTaskSqlPredicate();
        const prevTask = this.stmt(
          `SELECT id, created_at, completed_at FROM tasks WHERE schedule_id = ? AND ${hubPred} ORDER BY created_at DESC, rowid DESC LIMIT 1`
        ).get(cleanScheduleId);

        if (prevWf && (!prevTask || Number(prevWf.created_at || 0) >= Number(prevTask.created_at || 0))) {
          const wfPrimaryTask = this.stmt(
            "SELECT id FROM tasks WHERE run_id = ? ORDER BY step_index ASC, created_at ASC, rowid ASC LIMIT 1"
          ).get(String(prevWf.id));
          let fallbackWfTaskId = null;
          if (!wfPrimaryTask) {
            const wfStates = parseJson(prevWf.step_states_json, []);
            if (Array.isArray(wfStates)) {
              for (const st of wfStates) {
                if (Array.isArray(st?.task_ids) && st.task_ids[0]) {
                  fallbackWfTaskId = String(st.task_ids[0]);
                  break;
                }
              }
            }
          }
          nextLastTaskId = wfPrimaryTask?.id ?? fallbackWfTaskId ?? prevTask?.id ?? null;
          nextLastRunAt = prevWf.created_at !== null && prevWf.created_at !== undefined ? Number(prevWf.created_at) : null;
          nextLastDurationMs =
            prevWf.completed_at !== null && prevWf.completed_at !== undefined && nextLastRunAt !== null
              ? Math.max(0, Number(prevWf.completed_at) - nextLastRunAt)
              : null;
        } else if (prevTask) {
          nextLastTaskId = String(prevTask.id);
          nextLastRunAt = prevTask.created_at !== null && prevTask.created_at !== undefined ? Number(prevTask.created_at) : null;
          nextLastDurationMs =
            prevTask.completed_at !== null && prevTask.completed_at !== undefined && nextLastRunAt !== null
              ? Math.max(0, Number(prevTask.completed_at) - nextLastRunAt)
              : null;
        } else {
          nextLastTaskId = null;
          nextLastRunAt = null;
          nextLastDurationMs = nextTick.duration_ms;
        }
      }

      this.stmt(`
        UPDATE schedules
        SET last_tick_at = ?,
            last_run_at = ?,
            last_duration_ms = ?,
            last_outcome = 'noop',
            last_task_id = ?,
            alerted_missed_at = NULL,
            recent_ticks_json = ?,
            updated_at = ?
        WHERE agent_id = ? AND id = ?
      `).run(
        ts,
        nextLastRunAt,
        nextLastDurationMs,
        nextLastTaskId,
        JSON.stringify(nextTicks),
        ts,
        cleanAgentId,
        cleanScheduleId
      );

      const seq = this.nextSeq();
      this.emitChange({
        type: "schedule.ticked",
        seq,
        scheduleId: cleanScheduleId,
        outcome: "noop",
        compacted: true,
        at: ts,
      });

      return {
        compacted: true,
        deleted_task_ids: cleanTaskIds,
        deleted_run_id: cleanRunId,
        tick: nextTick,
      };
    });
  }

  // ---- OAuth 2.1 客户端与授权连接 ----

  createOAuthClient({
    clientId = randomId("oac"),
    clientName = "",
    redirectUris = [],
    grantTypes = ["authorization_code", "refresh_token"],
    tokenEndpointAuthMethod = "none",
    now = Date.now(),
  } = {}) {
    return this.transaction(() => {
      const id = String(clientId || "").trim() || randomId("oac");
      const ts = sqlInt(now, Date.now());
      this.stmt(`
        INSERT INTO oauth_clients (
          client_id, client_name, redirect_uris_json, grant_types_json,
          token_endpoint_auth_method, created_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(
        id,
        sqlStr(String(clientName || "").trim().slice(0, 120)),
        JSON.stringify(Array.isArray(redirectUris) ? redirectUris : []),
        JSON.stringify(Array.isArray(grantTypes) ? grantTypes : ["authorization_code", "refresh_token"]),
        sqlStr(tokenEndpointAuthMethod || "none"),
        ts
      );
      return this.getOAuthClient(id);
    });
  }

  getOAuthClient(clientId) {
    if (!clientId) return null;
    const row = this.stmt("SELECT * FROM oauth_clients WHERE client_id = ?").get(String(clientId));
    return this._overlayOAuthClientSeen(serializeOAuthClient(row));
  }

  countOAuthClients() {
    const row = this.stmt("SELECT COUNT(*) AS cnt FROM oauth_clients").get();
    return Number(row?.cnt || 0);
  }

  touchOAuthClientUsed(clientId, ts = Date.now(), minIntervalMs = 60_000) {
    const id = String(clientId || "").trim();
    if (!id) return;
    const nextTs = sqlInt(ts, Date.now());
    if (Number(minIntervalMs) <= 0) {
      const res = this.stmt("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(nextTs, id);
      this._dirtyOAuthClients.delete(id);
      if (res.changes > 0) this._seenClientCache.set(id, nextTs);
      return;
    }
    let prev = this._dirtyOAuthClients.get(id) ?? this._seenClientCache.get(id);
    if (prev === undefined) {
      const row = this.stmt("SELECT last_used_at FROM oauth_clients WHERE client_id = ?").get(id);
      if (!row) return;
      prev = row.last_used_at ?? 0;
      this._seenClientCache.set(id, prev);
    }
    if (prev && nextTs - Number(prev) < minIntervalMs) return;
    this._dirtyOAuthClients.set(id, nextTs);
    this._seenClientCache.set(id, nextTs);
  }

  pruneUnusedOAuthClients(maxAgeMs = 24 * 3600 * 1000, now = Date.now()) {
    if (this._dirtyOAuthClients.size > 0) {
      this.flushPresence();
    }
    const ts = sqlInt(now, Date.now());
    const cutoff = ts - Math.max(Number(maxAgeMs || 0), 1000);
    // 仅当客户端不再关联任何未撤销且未过期的活跃授权时才回收，防止历史撤销记录永久占用 200 名额。
    const res = this.stmt(`
      DELETE FROM oauth_clients
      WHERE COALESCE(last_used_at, created_at) < ?
        AND NOT EXISTS (
          SELECT 1 FROM oauth_grants g
          WHERE g.client_id = oauth_clients.client_id
            AND g.revoked_at IS NULL
            AND (g.refresh_token_expires_at IS NULL OR g.refresh_token_expires_at > ?)
        )
    `).run(cutoff, ts);
    return Number(res.changes || 0);
  }

  _formatOAuthGrantInternal(row) {
    if (!row) return null;
    return {
      ...serializeOAuthGrant(row),
      access_token_hash: row.access_token_hash ?? null,
      refresh_token_hash: row.refresh_token_hash ?? null,
      prev_refresh_token_hash: row.prev_refresh_token_hash ?? null,
      prev_grace_until: row.prev_grace_until !== null && row.prev_grace_until !== undefined ? Number(row.prev_grace_until) : null,
    };
  }

  createOAuthGrant({
    id = randomId("oag"),
    clientId,
    clientName = "",
    actorKind = "",
    actorId,
    scope = "mcp",
    accessTokenHash,
    accessTokenExpiresAt,
    refreshTokenHash,
    refreshTokenExpiresAt,
    now = Date.now(),
  } = {}) {
    if (actorKind && actorKind !== "agent" && actorKind !== "controller") {
      const err = new Error(`禁止为 ${actorKind} 签发 OAuth 授权`);
      err.statusCode = 403;
      err.code = "forbidden_actor_kind";
      throw err;
    }
    return this.transaction(() => {
      const cid = String(clientId || "").trim();
      const client = this.getOAuthClient(cid);
      if (!client) {
        const err = new Error("OAuth 客户端不存在");
        err.statusCode = 400;
        err.code = "invalid_client";
        throw err;
      }
      const aid = String(actorId || "").trim();
      const ag = this.getAgent(aid);
      if (!ag || ag.kind === "device-worker") {
        const err = new Error("目标 Agent 不存在或不允许 OAuth 绑定");
        err.statusCode = 403;
        err.code = "forbidden_actor";
        throw err;
      }
      if (ag.kind === "controller" && (!ag.enabled || ag.metadata?.revoked_at)) {
        const err = new Error("目标控制端不存在或已撤销");
        err.statusCode = 403;
        err.code = "forbidden_actor";
        throw err;
      }
      const ts = sqlInt(now, Date.now());
      const grantId = String(id || "").trim() || randomId("oag");
      this.stmt(`
        INSERT INTO oauth_grants (
          id, client_id, client_name, actor_id, scope,
          access_token_hash, access_token_expires_at,
          refresh_token_hash, refresh_token_expires_at,
          prev_refresh_token_hash, prev_grace_until, revoked_at,
          created_at, updated_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
      `).run(
        grantId,
        cid,
        sqlStr(String(clientName || client.client_name || "").trim().slice(0, 120)),
        aid,
        sqlStr(String(scope || "mcp").trim() || "mcp"),
        sqlStr(accessTokenHash),
        sqlInt(accessTokenExpiresAt, ts),
        sqlStr(refreshTokenHash),
        sqlInt(refreshTokenExpiresAt, ts),
        ts,
        ts,
        ts
      );
      this.stmt("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(ts, cid);
      if (ag.kind !== "device-worker" && ag.kind !== "controller" && ag.metadata && "migrated_needs_reconnect" in ag.metadata) {
        const nextMeta = { ...ag.metadata };
        delete nextMeta.migrated_needs_reconnect;
        this.stmt("UPDATE agents SET metadata_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), ts, aid);
      }
      this._dirtyOAuthClients.delete(cid);
      this._seenClientCache.set(cid, ts);
      this._seenGrantCache.set(grantId, ts);
      this._invalidateAuthCache();
      return this.getOAuthGrant(grantId);
    });
  }

  getOAuthGrant(grantId) {
    if (!grantId) return null;
    const row = this.stmt("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
    return this._overlayOAuthGrantSeen(serializeOAuthGrant(row));
  }

  listOAuthGrants({ actorKind = "", actorId = "", includeRevoked = false } = {}) {
    const clauses = [];
    const args = [];
    if (actorKind === "controller") {
      clauses.push("a.kind = 'controller'");
    } else if (actorKind === "agent") {
      clauses.push("a.kind != 'controller'");
    }
    if (actorId) {
      clauses.push("g.actor_id = ?");
      args.push(String(actorId));
    }
    if (!includeRevoked) {
      clauses.push("g.revoked_at IS NULL");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.stmt(`
      SELECT g.*
      FROM oauth_grants g
      LEFT JOIN agents a ON a.id = g.actor_id
      ${where}
      ORDER BY g.created_at DESC
    `).all(...args);
    return rows.map((row) => this._overlayOAuthGrantSeen(serializeOAuthGrant(row)));
  }

  findOAuthGrantByAccessTokenHash(digest) {
    if (!digest) return null;
    const row = this.stmt("SELECT * FROM oauth_grants WHERE access_token_hash = ? LIMIT 1").get(String(digest));
    return this._overlayOAuthGrantSeen(this._formatOAuthGrantInternal(row));
  }

  findOAuthGrantByRefreshTokenHash(digest) {
    if (!digest) return null;
    const row = this.stmt("SELECT * FROM oauth_grants WHERE refresh_token_hash = ? LIMIT 1").get(String(digest));
    return this._overlayOAuthGrantSeen(this._formatOAuthGrantInternal(row));
  }

  findOAuthGrantByPrevRefreshTokenHash(digest) {
    if (!digest) return null;
    const row = this.stmt("SELECT * FROM oauth_grants WHERE prev_refresh_token_hash = ? LIMIT 1").get(String(digest));
    return this._overlayOAuthGrantSeen(this._formatOAuthGrantInternal(row));
  }

  rotateOAuthGrantTokens(
    grantId,
    {
      accessTokenHash,
      accessTokenExpiresAt,
      refreshTokenHash,
      refreshTokenExpiresAt,
      prevRefreshTokenHash,
      prevGraceUntil,
      expectedRefreshTokenHash = undefined,
      now = Date.now(),
    } = {}
  ) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
      if (!existing || existing.revoked_at !== null) return null;
      const ts = sqlInt(now, Date.now());
      const hasExpected = expectedRefreshTokenHash !== undefined && expectedRefreshTokenHash !== null;
      // 传入 expectedRefreshTokenHash 时在事务内执行 CAS，防止并发刷新互相覆盖。
      const sql = hasExpected
        ? `
          UPDATE oauth_grants SET
            access_token_hash = ?,
            access_token_expires_at = ?,
            refresh_token_hash = ?,
            refresh_token_expires_at = ?,
            prev_refresh_token_hash = ?,
            prev_grace_until = ?,
            updated_at = ?,
            last_used_at = ?
          WHERE id = ? AND revoked_at IS NULL AND refresh_token_hash = ?
        `
        : `
          UPDATE oauth_grants SET
            access_token_hash = ?,
            access_token_expires_at = ?,
            refresh_token_hash = ?,
            refresh_token_expires_at = ?,
            prev_refresh_token_hash = ?,
            prev_grace_until = ?,
            updated_at = ?,
            last_used_at = ?
          WHERE id = ? AND revoked_at IS NULL
        `;
      const params = [
        sqlStr(accessTokenHash),
        sqlInt(accessTokenExpiresAt, ts),
        sqlStr(refreshTokenHash),
        sqlInt(refreshTokenExpiresAt, ts),
        sqlStr(prevRefreshTokenHash),
        prevGraceUntil === null || prevGraceUntil === undefined ? null : sqlInt(prevGraceUntil, ts),
        ts,
        ts,
        existing.id,
      ];
      if (hasExpected) params.push(sqlStr(expectedRefreshTokenHash));
      const res = this.stmt(sql).run(...params);
      if (Number(res?.changes || 0) !== 1) return null;
      this.stmt("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(ts, existing.client_id);
      this._dirtyOAuthGrants.delete(existing.id);
      this._dirtyOAuthClients.delete(existing.client_id);
      this._seenGrantCache.set(existing.id, ts);
      this._seenClientCache.set(existing.client_id, ts);
      this._invalidateAuthCache();
      return this.getOAuthGrant(existing.id);
    });
  }

  touchOAuthGrantUsed(grantId, ts = Date.now(), minIntervalMs = 60_000) {
    const id = String(grantId || "").trim();
    if (!id) return;
    const nextTs = sqlInt(ts, Date.now());
    if (Number(minIntervalMs) <= 0) {
      const res = this.stmt("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").run(nextTs, id);
      this._dirtyOAuthGrants.delete(id);
      if (res.changes > 0) this._seenGrantCache.set(id, nextTs);
      return;
    }
    let prev = this._dirtyOAuthGrants.get(id) ?? this._seenGrantCache.get(id);
    if (prev === undefined) {
      const row = this.stmt("SELECT last_used_at FROM oauth_grants WHERE id = ?").get(id);
      if (!row) return;
      prev = row.last_used_at ?? 0;
      this._seenGrantCache.set(id, prev);
    }
    if (prev && nextTs - Number(prev) < minIntervalMs) return;
    this._dirtyOAuthGrants.set(id, nextTs);
    this._seenGrantCache.set(id, nextTs);
  }

  revokeOAuthGrant(grantId, now = Date.now()) {
    return this.transaction(() => {
      const existing = this.stmt("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
      if (!existing) return null;
      const ts = sqlInt(now, Date.now());
      this.stmt(`
        UPDATE oauth_grants SET
          revoked_at = COALESCE(revoked_at, ?),
          updated_at = ?,
          access_token_hash = NULL,
          refresh_token_hash = NULL,
          prev_refresh_token_hash = NULL,
          prev_grace_until = NULL
        WHERE id = ?
      `).run(ts, ts, existing.id);
      this._dirtyOAuthGrants.delete(existing.id);
      this._seenGrantCache.delete(existing.id);
      this._invalidateAuthCache();
      this.emitChange({ type: "oauth.grant_revoked", grantId: existing.id, actorId: existing.actor_id });
      return this.getOAuthGrant(existing.id);
    });
  }

  revokeOAuthGrantsByActor(actorIdOrKind, maybeActorIdOrNow = undefined, maybeNow = undefined) {
    const hasLegacyKind = typeof maybeActorIdOrNow === "string" && maybeActorIdOrNow.length > 0;
    const actorId = hasLegacyKind ? maybeActorIdOrNow : actorIdOrKind;
    const rawNow = hasLegacyKind ? maybeNow : maybeActorIdOrNow;
    const ts = sqlInt(rawNow ?? Date.now(), Date.now());
    const res = this.stmt(`
      UPDATE oauth_grants SET
        revoked_at = COALESCE(revoked_at, ?),
        updated_at = ?,
        access_token_hash = NULL,
        refresh_token_hash = NULL,
        prev_refresh_token_hash = NULL,
        prev_grace_until = NULL
      WHERE actor_id = ? AND revoked_at IS NULL
    `).run(ts, ts, String(actorId));
    if (Number(res.changes || 0) > 0) {
      this._invalidateAuthCache();
      this.emitChange({ type: "oauth.actor_grants_revoked", actorId: String(actorId) });
    }
    return Number(res.changes || 0);
  }
}
