// HubStore：唯一持久化门面。schema 与序列化已拆到同目录模块。
// 对外方法签名、BEGIN IMMEDIATE / 嵌套 SAVEPOINT 与 afterCommit 语义保持不变。

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import {
  mergeAgentModelCapabilities,
  normalizeAgentConstraints,
  normalizeRuntimeModes,
} from "../core/capabilities.mjs";
import { normalizeThinkingLevel, normalizeThinkingLevelsList } from "../core/thinking.mjs";
import { FILE_ID_RE, PENDING_FILE_SHA256, extractHubFileId } from "./files.mjs";
import {
  applyAgentMigrations,
  applyScheduleMigrations,
  applyTaskMigrations,
  applyWorkflowRunMigrations,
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
  serializePlaybook,
  serializeSchedule,
  serializeTask,
  serializeTaskSummary,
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
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_size_limit = 16777216;");
    this.db.exec(SCHEMA_SQL);
    this.migrateAgentsSchema();
    this.migrateTasksSchema();
    this.migrateWorkflowRunsSchema();
    this.migrateSchedulesSchema();
    this.backfillFileLinks();
    if (dbPath !== ":memory:") {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {}
    }
  }

  migrateAgentsSchema() {
    applyAgentMigrations(this.db);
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

  checkpointWal(mode = "PASSIVE") {
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(String(mode || "").toUpperCase())
      ? String(mode).toUpperCase()
      : "PASSIVE";
    this.db.exec(`PRAGMA wal_checkpoint(${safeMode});`);
  }

  pruneIdempotency(maxAgeMs = 7 * 24 * 3600 * 1000, now = Date.now()) {
    const cutoff = now - Math.max(Number(maxAgeMs || 0), 60_000);
    const res = this.db.prepare("DELETE FROM idempotency WHERE created_at < ?").run(cutoff);
    return res.changes;
  }

  close() {
    try {
      this.checkpointWal("TRUNCATE");
    } catch {}
    this.db.close();
  }

  setChangeHook(hook) {
    this.changeHook = hook;
  }

  // 所有核心写操作共用唯一串行事务封装；嵌套调用使用 SQLite SAVEPOINT 实现局部回滚，变更事件与后置钩子仅在顶层 COMMIT 成功后触发。
  transaction(fn) {
    if (this._txDepth > 0) {
      const sp = `sp_${++this._spSeq}`;
      const notifyMark = this._pendingNotifies.length;
      const hookMark = this._pendingAfterCommit.length;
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
        this._txDepth -= 1;
        this._inTx = this._txDepth > 0;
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
      this._txDepth = 0;
      this._inTx = false;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      this._pendingNotifies.length = 0;
      this._pendingAfterCommit.length = 0;
      this._txDepth = 0;
      this._inTx = false;
      throw err;
    }
    this._runNotifies(events);
    this._runAfterCommit(hooks);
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

  _runAfterCommit(hooks) {
    if (!hooks?.length) return;
    for (const hook of hooks) {
      try {
        hook();
      } catch {}
    }
  }

  _flushAfterCommit() {
    if (!this._pendingAfterCommit.length) return;
    this._runAfterCommit(this._pendingAfterCommit.splice(0, this._pendingAfterCommit.length));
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

  _flushNotifies() {
    if (!this._pendingNotifies.length) return;
    this._runNotifies(this._pendingNotifies.splice(0, this._pendingNotifies.length));
  }

  // ---- Meta & 单调序号 ----

  getMeta(key, defaultValue = null) {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(String(key));
    return row ? row.value : defaultValue;
  }

  setMeta(key, value) {
    this.db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(key), String(value));
  }

  currentSeq() {
    const raw = this.getMeta("seq", "0");
    return Number(raw) || 0;
  }

  nextSeq() {
    const row = this.db.prepare(`
      INSERT INTO meta (key, value) VALUES ('seq', '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
      RETURNING CAST(value AS INTEGER) AS seq
    `).get();
    return Number(row.seq);
  }

  // ---- Auth Lookup & Touch ----

  authenticateOAuthAccessToken(rawToken, now = Date.now()) {
    const token = String(rawToken || "").trim();
    if (!token || !token.startsWith("ah_oa_")) {
      return { ok: false, error: "invalid_token" };
    }
    const digest = hashToken(token);
    const row = this.db.prepare("SELECT * FROM oauth_grants WHERE access_token_hash = ? LIMIT 1").get(digest);
    if (!row || row.revoked_at !== null) {
      return { ok: false, error: "invalid_token" };
    }
    if (row.access_token_expires_at === null || Number(row.access_token_expires_at) <= now) {
      return { ok: false, error: "invalid_token" };
    }
    if (row.actor_kind === "agent") {
      const agent = this.getAgent(row.actor_id);
      if (!agent || agent.kind === "device-worker") {
        return { ok: false, error: "invalid_token" };
      }
      this.touchOAuthGrantUsed(row.id, now, 60_000);
      this.touchOAuthClientUsed(row.client_id, now, 60_000);
      return {
        ok: true,
        actorType: "agent",
        agent,
        viaOAuth: true,
        oauthGrantId: row.id,
        oauthClientId: row.client_id,
      };
    }
    if (row.actor_kind === "controller") {
      const controller = this.getController(row.actor_id);
      if (!controller || controller.revoked) {
        return { ok: false, error: "invalid_token" };
      }
      this.touchOAuthGrantUsed(row.id, now, 60_000);
      this.touchOAuthClientUsed(row.client_id, now, 60_000);
      return {
        ok: true,
        actorType: "controller",
        controller,
        viaOAuth: true,
        oauthGrantId: row.id,
        oauthClientId: row.client_id,
      };
    }
    return { ok: false, error: "invalid_token" };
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
    const dev = this.db.prepare("SELECT * FROM devices WHERE token_hash = ? LIMIT 1").get(digest);
    if (dev) {
      return { actorType: "device", device: serializeDevice(dev) };
    }
    const ag = this.db.prepare("SELECT * FROM agents WHERE token_hash = ? LIMIT 1").get(digest);
    if (ag) {
      return { actorType: "agent", agent: serializeAgent(ag) };
    }
    const ctl = this.db.prepare(
      "SELECT * FROM controllers WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1"
    ).get(digest);
    if (ctl) {
      return { actorType: "controller", controller: serializeController(ctl) };
    }
    return null;
  }

  touchDeviceSeen(deviceId, ts = Date.now(), minIntervalMs = 10_000) {
    const row = this.db.prepare("SELECT last_seen_at FROM devices WHERE id = ?").get(String(deviceId));
    if (!row) return;
    if (row.last_seen_at && ts - Number(row.last_seen_at) < minIntervalMs) return;
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(sqlInt(ts), String(deviceId));
  }

  touchAgentSeen(agentId, ts = Date.now(), minIntervalMs = 10_000) {
    const row = this.db.prepare("SELECT last_seen_at FROM agents WHERE id = ?").get(String(agentId));
    if (!row) return;
    if (row.last_seen_at && ts - Number(row.last_seen_at) < minIntervalMs) return;
    this.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(sqlInt(ts), String(agentId));
  }

  // ---- Controllers（控制出口凭证，独立于 agents 表） ----

  getController(id) {
    if (!id) return null;
    const row = this.db.prepare("SELECT * FROM controllers WHERE id = ?").get(String(id));
    return serializeController(row);
  }

  listControllers() {
    return this.db.prepare("SELECT * FROM controllers ORDER BY created_at DESC").all().map((row) => serializeController(row));
  }

  createController({ name, id, issueToken = true } = {}) {
    return this.transaction(() => {
      const trimmed = String(name || "").trim() || "控制端 · 刚刚创建";
      const safeName = trimmed.slice(0, 80);
      const controllerId = String(id || "").trim() || randomId("ctl");
      if (controllerId === "owner" || !/^[A-Za-z0-9_-]{1,64}$/.test(controllerId)) {
        const err = new Error("控制端凭证 id 不合法");
        err.statusCode = 400;
        err.code = "invalid_id";
        throw err;
      }
      if (this.getController(controllerId)) {
        const err = new Error("控制端凭证 id 已存在");
        err.statusCode = 409;
        err.code = "already_exists";
        throw err;
      }
      if (this.getAgent(controllerId) || this.getDevice(controllerId)) {
        const err = new Error("控制端凭证 id 与已有助手或电脑冲突");
        err.statusCode = 409;
        err.code = "id_conflict";
        throw err;
      }
      const now = Date.now();
      if (issueToken === false) {
        this.db.prepare(`
          INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at)
          VALUES (?, ?, NULL, '', NULL, ?, ?)
        `).run(controllerId, safeName, sqlInt(now), sqlInt(now));
        return { controller: this.getController(controllerId) };
      }
      const plainToken = generateToken("ah_ctl_");
      this.db.prepare(`
        INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?)
      `).run(controllerId, safeName, hashToken(plainToken), tokenPrefix(plainToken), sqlInt(now), sqlInt(now));
      return { controller: this.getController(controllerId), token: plainToken };
    });
  }

  rotateControllerToken(id) {
    return this.transaction(() => {
      const existing = this.getController(id);
      if (!existing) return null;
      if (existing.revoked) {
        const err = new Error("已撤销的凭证不能轮换，请签发一张新的");
        err.statusCode = 409;
        err.code = "controller_revoked";
        throw err;
      }
      if (!existing.has_token) {
        const err = new Error("OAuth 连接的控制端不支持轮换手动 Token，如需断开请直接撤销");
        err.statusCode = 409;
        err.code = "oauth_controller_no_rotate";
        throw err;
      }
      const now = Date.now();
      const plainToken = generateToken("ah_ctl_");
      this.db.prepare(
        "UPDATE controllers SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?"
      ).run(hashToken(plainToken), tokenPrefix(plainToken), sqlInt(now), existing.id);
      this.revokeOAuthGrantsByActor("controller", existing.id, now);
      return { controller: this.getController(existing.id), token: plainToken };
    });
  }

  revokeController(id) {
    return this.transaction(() => {
      const existing = this.getController(id);
      if (!existing) return null;
      if (existing.revoked) return existing;
      const now = Date.now();
      this.db.prepare(
        "UPDATE controllers SET token_hash = NULL, revoked_at = ?, updated_at = ? WHERE id = ?"
      ).run(sqlInt(now), sqlInt(now), existing.id);
      this.revokeOAuthGrantsByActor("controller", existing.id, now);
      this.db.prepare("DELETE FROM schedules WHERE agent_id = ?").run(existing.id);
      const seq = this.nextSeq();
      this.emitChange({ type: "schedule.deleted", seq, agentId: existing.id });
      return this.getController(existing.id);
    });
  }

  // 查找同一 OAuth client_id 下仍活跃的 OAuth-only 控制端，避免重复授权刷出多余控制端行。
  findActiveOAuthControllerByClientId(clientId) {
    const cid = String(clientId || "").trim();
    if (!cid) return null;
    const row = this.db.prepare(`
      SELECT c.*
      FROM controllers c
      INNER JOIN oauth_grants g
        ON g.actor_kind = 'controller' AND g.actor_id = c.id
      WHERE g.client_id = ?
        AND c.revoked_at IS NULL
        AND c.token_hash IS NULL
      ORDER BY c.updated_at DESC, c.created_at DESC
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
      this.db.prepare(
        "UPDATE controllers SET name = ?, updated_at = ? WHERE id = ?"
      ).run(trimmed, sqlInt(now), existing.id);
      return this.getController(existing.id);
    });
  }

  // 将历史独立 Leader Agent 无损升级为控制出口凭证：保留原 id 以延续 tasks.from_node 与 watermarks(actor_id)，并迁移活跃 OAuth 授权。
  convertLeaderAgentToController(agentId) {
    return this.transaction(() => {
      const id = String(agentId || "").trim();
      if (!id) {
        const err = new Error("缺少 Agent ID");
        err.statusCode = 400;
        err.code = "missing_id";
        throw err;
      }
      const existing = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
      if (!existing) {
        const err = new Error(`Agent (${id}) 不存在`);
        err.statusCode = 404;
        err.code = "not_found";
        throw err;
      }
      if (existing.kind === "device-worker" || existing.role !== "leader") {
        const err = new Error("仅支持将独立的总管（Leader）Agent 转为控制出口凭证");
        err.statusCode = 400;
        err.code = "invalid_agent_role";
        throw err;
      }
      if (this.getController(id)) {
        const err = new Error(`控制端凭证 id 已存在: ${id}`);
        err.statusCode = 409;
        err.code = "id_conflict";
        throw err;
      }
      // 若该旧 Leader 当前仍有分配给它执行的未终结任务，转为控制端后将无人可认领，先拦截请机主处理。
      const activeInboxRow = this.db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM tasks
        WHERE to_agent_id = ? AND state IN ('submitted', 'working', 'input-required', 'auth-required')
      `).get(id);
      const activeInboxCount = Number(activeInboxRow?.cnt || 0);
      if (activeInboxCount > 0) {
        const err = new Error(`该总管尚有 ${activeInboxCount} 条待执行的接收任务，转为控制端后将无法认领执行，请先完成或取消后再迁移`);
        err.statusCode = 409;
        err.code = "active_tasks_exist";
        err.active_task_count = activeInboxCount;
        throw err;
      }
      const now = Date.now();
      const plainToken = generateToken("ah_ctl_");
      const safeName = String(existing.name || id).trim().slice(0, 80) || id;
      this.db.prepare(`
        INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?)
      `).run(id, safeName, hashToken(plainToken), tokenPrefix(plainToken), sqlInt(now), sqlInt(now));

      // 将该 Leader 名下全部 OAuth 授权无缝迁移为 controller 类型，不留孤儿记录。
      this.db.prepare(`
        UPDATE oauth_grants
        SET actor_kind = 'controller', updated_at = ?
        WHERE actor_kind = 'agent' AND actor_id = ?
      `).run(sqlInt(now), id);

      // 仅移除 agents 行，保留该 id 下的定时任务与任务历史归属。
      this.db.prepare("DELETE FROM agents WHERE id = ?").run(id);

      const seq = this.nextSeq();
      this.emitChange({ type: "agent.converted", seq, agentId: id, controllerId: id });
      return {
        controller: this.getController(id),
        token: plainToken,
      };
    });
  }

  resolveActorName(actorId) {
    const id = String(actorId || "").trim();
    if (!id || id === "owner") return "机主";
    const agent = this.getAgent(id);
    if (agent) return agent.name;
    const controller = this.getController(id);
    if (controller) return controller.name;
    return id;
  }


  // ---- Devices ----

  upsertDevice(input) {
    return this.transaction(() => {
      const now = Date.now();
      const id = String(input.id).trim();
      const existing = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(id);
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
        this.db.prepare(`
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
        this.db.prepare(`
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
      const seq = this.nextSeq();
      const device = this.getDevice(id);
      this.emitChange({ type: "device.updated", seq, deviceId: id });
      return { device, ...(plainToken ? { token: plainToken } : {}) };
    });
  }

  getDevice(id) {
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(String(id));
    return serializeDevice(row);
  }

  listDevices() {
    const rows = this.db.prepare("SELECT * FROM devices ORDER BY created_at ASC").all();
    return rows.map((r) => serializeDevice(r));
  }

  updateDevice(id, patch) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(String(id));
      if (!existing) return null;
      const now = Date.now();
      this.db.prepare(`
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
      const seq = this.nextSeq();
      this.emitChange({ type: "device.updated", seq, deviceId: String(id) });
      return this.getDevice(id);
    });
  }

  rotateDeviceToken(id) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(String(id));
      if (!existing) return null;
      const plainToken = generateToken("ah_dev_");
      const now = Date.now();
      this.db.prepare("UPDATE devices SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?")
        .run(hashToken(plainToken), tokenPrefix(plainToken), now, String(id));
      return { device: this.getDevice(id), token: plainToken };
    });
  }

  deleteDevice(id) {
    return this.transaction(() => {
      // 设备移除时只清理其下工具的外部自管打卡监控，绝不误删中台派发的 driver='hub' 定时
      const deviceId = String(id);
      this.db.prepare(
        "DELETE FROM schedules WHERE driver = 'edge' AND agent_id IN (SELECT id FROM agents WHERE device_id = ?)"
      ).run(deviceId);
      const res = this.db.prepare("DELETE FROM devices WHERE id = ?").run(deviceId);
      if (res.changes > 0) {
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
      const id = String(input.id).trim();
      if (id === "__hub__") {
        const err = new Error("Agent ID 不能使用系统保留标识 __hub__");
        err.statusCode = 400;
        err.code = "reserved_agent_id";
        throw err;
      }
      const existing = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
      if (existing) {
        const err = new Error(`Agent 已存在: ${id}`);
        err.statusCode = 409;
        throw err;
      }
      if (this.getController(id)) {
        const err = new Error(`助手 id 与已有控制端冲突: ${id}`);
        err.statusCode = 409;
        err.code = "id_conflict";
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
      this.db.prepare(`
        INSERT INTO agents (
          id, kind, device_id, worker_key, name, role, platform, summary, note,
          skills_json, tools_json, models_json, capabilities_reported, model_catalog_json,
          runtime_modes_json, constraints_json, default_model, detected_model,
          default_thinking, thinking_levels_json, approval_policy,
          transport, poll_interval_min, webhook_url, webhook_secret, webhook_header,
          token_hash, token_prefix, scopes_json, metadata_json, enabled,
          last_seen_at, active_task_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        JSON.stringify(Array.isArray(input.skills) ? input.skills : []),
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
        sqlStr(input.approval_policy || "never"),
        sqlStr(input.transport || "poll"),
        sqlInt(input.poll_interval_min, 5),
        sqlStr(input.webhook_url || ""),
        sqlStr(input.webhook_secret || ""),
        sqlStr(input.webhook_header || "X-A2A-Signature"),
        sqlStr(tokenHash),
        sqlStr(tPrefix),
        JSON.stringify(Array.isArray(input.scopes) ? input.scopes : []),
        JSON.stringify(input.metadata && typeof input.metadata === "object" ? input.metadata : {}),
        sqlBool(input.enabled !== undefined ? input.enabled : true),
        null,
        null,
        now,
        now
      );
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.updated", seq, agentId: id, deviceId: input.device_id ?? null });
      return { agent: this.getAgent(id), ...(plainToken ? { token: plainToken } : {}) };
    });
  }

  getAgent(id) {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(String(id));
    return serializeAgent(row);
  }

  getAgentWebhookSecret(id) {
    const row = this.db.prepare("SELECT webhook_url, webhook_secret, webhook_header FROM agents WHERE id = ?").get(String(id));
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
    }
    if (filter.device_id) {
      clauses.push("device_id = ?");
      args.push(String(filter.device_id));
    }
    if (filter.role) {
      clauses.push("role = ?");
      args.push(String(filter.role));
    }
    if (filter.enabled !== undefined) {
      clauses.push("enabled = ?");
      args.push(sqlBool(filter.enabled));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM agents ${where} ORDER BY created_at ASC`).all(...args);
    return rows.map((r) => serializeAgent(r));
  }

  updateAgent(id, patch) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(String(id));
      if (!existing) return null;

      const nextName = sqlStr(patch.name !== undefined ? patch.name : existing.name);
      const nextRole = sqlStr(patch.role !== undefined ? patch.role : existing.role);
      const nextPlatform = sqlStr(patch.platform !== undefined ? patch.platform : existing.platform);
      const nextSummary = sqlStr(patch.summary !== undefined ? patch.summary : existing.summary);
      const nextNote = sqlStr(patch.note !== undefined ? patch.note : existing.note);
      const nextSkillsVal = patch.skills !== undefined ? patch.skills : parseJson(existing.skills_json, []);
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
      const nextApprovalPolicy = sqlStr(patch.approval_policy !== undefined ? patch.approval_policy : existing.approval_policy);
      const nextTransport = sqlStr(patch.transport !== undefined ? patch.transport : existing.transport);
      const nextPollInterval = sqlInt(patch.poll_interval_min !== undefined ? patch.poll_interval_min : existing.poll_interval_min, 5);
      const nextWebhookUrl = sqlStr(patch.webhook_url !== undefined ? patch.webhook_url : existing.webhook_url);
      const nextWebhookSecret = sqlStr(patch.webhook_secret !== undefined ? patch.webhook_secret : existing.webhook_secret);
      const nextWebhookHeader = sqlStr(patch.webhook_header !== undefined ? patch.webhook_header : existing.webhook_header);
      const nextScopesVal = patch.scopes !== undefined ? patch.scopes : parseJson(existing.scopes_json, []);
      const nextMetadataVal = patch.metadata !== undefined ? patch.metadata : parseJson(existing.metadata_json, {});
      const nextEnabled = sqlBool(patch.enabled !== undefined ? patch.enabled : existing.enabled);
      const nextActiveTaskId = patch.active_task_id !== undefined ? sqlStr(patch.active_task_id) : existing.active_task_id;

      // 名片字段完全未变化时不自增 seq，防止 Agent 重连或定时 register 唤醒全部前端拉取 /state。
      const changed =
        nextName !== existing.name ||
        nextRole !== existing.role ||
        nextPlatform !== existing.platform ||
        nextSummary !== existing.summary ||
        nextNote !== existing.note ||
        !deepValuesEqual(nextSkillsVal, parseJson(existing.skills_json, [])) ||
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
        nextApprovalPolicy !== existing.approval_policy ||
        nextTransport !== existing.transport ||
        nextPollInterval !== Number(existing.poll_interval_min ?? 5) ||
        nextWebhookUrl !== existing.webhook_url ||
        nextWebhookSecret !== existing.webhook_secret ||
        nextWebhookHeader !== existing.webhook_header ||
        !deepValuesEqual(nextScopesVal, parseJson(existing.scopes_json, [])) ||
        !deepValuesEqual(nextMetadataVal, parseJson(existing.metadata_json, {})) ||
        nextEnabled !== Number(existing.enabled) ||
        nextActiveTaskId !== (existing.active_task_id ?? null);

      if (!changed) {
        return serializeAgent(existing);
      }

      const now = Date.now();
      this.db.prepare(`
        UPDATE agents SET
          name = ?, role = ?, platform = ?, summary = ?, note = ?,
          skills_json = ?, tools_json = ?, models_json = ?, capabilities_reported = ?,
          model_catalog_json = ?, runtime_modes_json = ?, constraints_json = ?, default_model = ?,
          detected_model = ?, default_thinking = ?, thinking_levels_json = ?,
          approval_policy = ?, transport = ?, poll_interval_min = ?,
          webhook_url = ?, webhook_secret = ?, webhook_header = ?,
          scopes_json = ?, metadata_json = ?, enabled = ?,
          active_task_id = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextName,
        nextRole,
        nextPlatform,
        nextSummary,
        nextNote,
        JSON.stringify(nextSkillsVal),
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
        nextApprovalPolicy,
        nextTransport,
        nextPollInterval,
        nextWebhookUrl,
        nextWebhookSecret,
        nextWebhookHeader,
        JSON.stringify(nextScopesVal),
        JSON.stringify(nextMetadataVal),
        nextEnabled,
        nextActiveTaskId,
        now,
        String(id)
      );
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.updated", seq, agentId: String(id), deviceId: existing.device_id });
      return this.getAgent(id);
    });
  }

  rotateAgentToken(id) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(String(id));
      if (!existing) return null;
      const plainToken = generateToken("ah_ag_");
      const now = Date.now();
      this.db.prepare("UPDATE agents SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE id = ?")
        .run(hashToken(plainToken), tokenPrefix(plainToken), now, String(id));
      // 轮换 Agent 密钥时同步吊销该 Agent 下所有 OAuth 授权，避免旧客户端继续潜行调用。
      this.revokeOAuthGrantsByActor("agent", String(id), now);
      return { agent: this.getAgent(id), token: plainToken };
    });
  }

  deleteAgent(id) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT device_id FROM agents WHERE id = ?").get(String(id));
      if (!existing) return false;
      this.revokeOAuthGrantsByActor("agent", String(id));
      // 显式清理外部自管定时监控，绝不级联删除 driver='hub' 的定时编排
      this.db.prepare("DELETE FROM schedules WHERE agent_id = ? AND driver = 'edge'").run(String(id));
      this.db.prepare("DELETE FROM agents WHERE id = ?").run(String(id));
      const seq = this.nextSeq();
      this.emitChange({ type: "agent.deleted", seq, agentId: String(id), deviceId: existing.device_id });
      return true;
    });
  }

  // 设备上线/心跳时同步本地 workers.json；保留机主在面板自定义的 note 与启停状态。
  syncDeviceWorkers(deviceId, workers = [], deviceMeta = {}) {
    return this.transaction(() => {
      const dev = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(String(deviceId));
      if (!dev) return null;
      const now = Date.now();
      const wasOffline = !dev.last_seen_at || now - Number(dev.last_seen_at) > 5 * 60_000;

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
        this.db.prepare(`
          UPDATE devices SET
            platform = ?, os_info = ?, transport = ?, max_concurrent = ?, last_seen_at = ?, updated_at = ?
          WHERE id = ?
        `).run(nextPlatform, nextOsInfo, nextTransport, nextMaxConcurrent, now, now, String(deviceId));
      } else if (!dev.last_seen_at || now - Number(dev.last_seen_at) >= 10_000) {
        this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, String(deviceId));
      }

      const existingRows = this.db.prepare("SELECT * FROM agents WHERE device_id = ? AND kind = 'device-worker'").all(String(deviceId));
      const byWorkerKey = new Map(existingRows.map((r) => [r.worker_key, r]));
      const keepIds = new Set();
      let workersChanged = false;

      for (const w of workers) {
        const key = String(w.key || "").trim();
        if (!key) continue;
        const agentId = `${deviceId}--${key}`;
        keepIds.add(agentId);
        const prev = byWorkerKey.get(key) || this.db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
        const skills = Array.isArray(w.skills) ? w.skills : [];
        const tools = Array.isArray(w.tools) ? w.tools : [];
        const meta = w.metadata && typeof w.metadata === "object" ? w.metadata : {};
        if (prev) {
          const prevCaps = {
            capabilities_reported: Boolean(prev.capabilities_reported),
            models: parseJson(prev.models_json, []),
            model_catalog: parseJson(prev.model_catalog_json, []),
          };
          const mergedCaps = mergeAgentModelCapabilities(
            {
              ...(w.models !== undefined ? { models: w.models } : {}),
              ...(w.model_catalog !== undefined ? { model_catalog: w.model_catalog } : {}),
              ...(w.capabilities_reported !== undefined ? { capabilities_reported: w.capabilities_reported } : {}),
            },
            prevCaps
          );
          const models = mergedCaps.models;
          const wCapabilitiesReported = sqlBool(mergedCaps.capabilities_reported);
          const wModelCatalog = mergedCaps.model_catalog;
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
          const incomingDefaultModel = sqlStr(w.default_model ?? "").trim();
          // 远端设备同步传空串表示“本地未覆盖”，保留机主在中台控制台选好的默认模型与思考等级。
          const wDefaultModel = incomingDefaultModel || prev.default_model || "";
          const wDetectedModel = sqlStr(w.detected_model ?? prev.detected_model ?? "");
          const incomingDefaultThinking =
            w.default_thinking !== undefined ? normalizeThinkingLevel(w.default_thinking) : "";
          const wDefaultThinking = incomingDefaultThinking || prev.default_thinking || "";
          const rawThinkingLevels =
            w.thinking_levels !== undefined
              ? w.thinking_levels
              : (w.thinking && Array.isArray(w.thinking.levels) ? w.thinking.levels : undefined);
          const wThinkingLevels =
            rawThinkingLevels !== undefined
              ? normalizeThinkingLevelsList(rawThinkingLevels)
              : parseJson(prev.thinking_levels_json, []);
          const wApproval = sqlStr(w.approval_policy || prev.approval_policy || "never");
          const rowChanged =
            wName !== prev.name ||
            wRole !== prev.role ||
            wPlatform !== prev.platform ||
            wSummary !== prev.summary ||
            !deepValuesEqual(skills, parseJson(prev.skills_json, [])) ||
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
            wApproval !== prev.approval_policy ||
            nextTransport !== prev.transport ||
            !deepValuesEqual(meta, parseJson(prev.metadata_json, {}));

          if (rowChanged) {
            workersChanged = true;
            this.db.prepare(`
              UPDATE agents SET
                name = ?, role = ?, platform = ?, summary = ?,
                skills_json = ?, tools_json = ?, models_json = ?, capabilities_reported = ?,
                model_catalog_json = ?, runtime_modes_json = ?, constraints_json = ?, default_model = ?,
                detected_model = ?, default_thinking = ?, thinking_levels_json = ?,
                approval_policy = ?, transport = ?, metadata_json = ?, last_seen_at = ?, updated_at = ?
              WHERE id = ?
            `).run(
              wName,
              wRole,
              wPlatform,
              wSummary,
              JSON.stringify(skills),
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
              wApproval,
              nextTransport,
              JSON.stringify(meta),
              now,
              now,
              prev.id
            );
          } else if (!prev.last_seen_at || now - Number(prev.last_seen_at) >= 10_000) {
            this.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now, prev.id);
          }
        } else {
          workersChanged = true;
          const insCaps = mergeAgentModelCapabilities({
            models: Array.isArray(w.models) ? w.models : [],
            ...(w.model_catalog !== undefined ? { model_catalog: w.model_catalog } : {}),
            ...(w.capabilities_reported !== undefined ? { capabilities_reported: w.capabilities_reported } : {}),
          });
          const insRuntimeModes = normalizeRuntimeModes(w.runtime_modes);
          const insConstraints = normalizeAgentConstraints(w.constraints);
          const insThinkingLevels = normalizeThinkingLevelsList(
            w.thinking_levels !== undefined
              ? w.thinking_levels
              : (w.thinking && Array.isArray(w.thinking.levels) ? w.thinking.levels : [])
          );
          this.db.prepare(`
            INSERT INTO agents (
              id, kind, device_id, worker_key, name, role, platform, summary, note,
              skills_json, tools_json, models_json, capabilities_reported, model_catalog_json,
              runtime_modes_json, constraints_json, default_model, detected_model,
              default_thinking, thinking_levels_json, approval_policy,
              transport, poll_interval_min, webhook_url, webhook_secret, webhook_header,
              token_hash, token_prefix, scopes_json, metadata_json, enabled,
              last_seen_at, active_task_id, created_at, updated_at
            ) VALUES (?, 'device-worker', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 'X-A2A-Signature', NULL, '', '[]', ?, ?, ?, NULL, ?, ?)
          `).run(
            agentId,
            String(deviceId),
            key,
            sqlStr(w.name || key),
            sqlStr(w.role || "worker"),
            sqlStr(w.platform || "cli"),
            sqlStr(w.summary || ""),
            JSON.stringify(skills),
            JSON.stringify(tools),
            JSON.stringify(insCaps.models),
            sqlBool(insCaps.capabilities_reported),
            JSON.stringify(insCaps.model_catalog),
            JSON.stringify(insRuntimeModes),
            JSON.stringify(insConstraints),
            sqlStr(w.default_model || ""),
            sqlStr(w.detected_model || ""),
            normalizeThinkingLevel(w.default_thinking || ""),
            JSON.stringify(insThinkingLevels),
            sqlStr(w.approval_policy || "never"),
            nextTransport,
            sqlInt(dev.poll_interval_min, 5),
            JSON.stringify(meta),
            sqlBool(w.enabled !== false),
            now,
            now,
            now
          );
        }
      }

      for (const prev of existingRows) {
        if (!keepIds.has(prev.id)) {
          workersChanged = true;
          this.db.prepare("DELETE FROM schedules WHERE agent_id = ? AND driver = 'edge'").run(prev.id);
          this.db.prepare("DELETE FROM agents WHERE id = ?").run(prev.id);
        }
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

  getTask(id) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(String(id));
    return serializeTask(row);
  }

  listTasks(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.to_agent_id) {
      clauses.push("to_agent_id = ?");
      args.push(String(filter.to_agent_id));
    }
    if (Array.isArray(filter.to_agent_ids) && filter.to_agent_ids.length) {
      clauses.push(`to_agent_id IN (${filter.to_agent_ids.map(() => "?").join(",")})`);
      args.push(...filter.to_agent_ids.map(String));
    }
    if (filter.from_node) {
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
      clauses.push(`state IN (${filter.states.map(() => "?").join(",")})`);
      args.push(...filter.states.map(String));
    }
    if (filter.schedule_id) {
      clauses.push("schedule_id = ?");
      args.push(String(filter.schedule_id));
    }
    if (filter.parent_task_id) {
      clauses.push("parent_task_id = ?");
      args.push(String(filter.parent_task_id));
    }
    if (filter.visible_to) {
      clauses.push("(to_agent_id = ? OR from_node = ?)");
      args.push(String(filter.visible_to), String(filter.visible_to));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Number(filter.limit || 200), 1), 1000);
    const order = filter.order === "asc"
      ? "ORDER BY created_at ASC"
      : "ORDER BY updated_at DESC, created_at DESC";
    const cols = filter.summaryOnly
      ? `id, context_id, parent_task_id, run_id, step_index, from_node, to_agent_id, title, model, thinking_level, state, priority, source, schedule_id,
         CASE WHEN attachments_json IS NOT NULL AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_array_length(attachments_json) ELSE 0 END AS input_attachment_count,
         CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) AND json_type(json_extract(receipt_json, '$.attachments')) = 'array' THEN json_array_length(json_extract(receipt_json, '$.attachments')) ELSE 0 END AS receipt_attachment_count,
         (receipt_json IS NOT NULL) AS has_receipt,
         CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
         error_message, retry_count, max_retries, timeout_sec, claimed_by, claimed_at, lease_until, leader_notified,
         created_at, updated_at, completed_at, resolved_at, changed_seq`
      : "*";
    const rows = this.db.prepare(`SELECT ${cols} FROM tasks ${where} ${order} LIMIT ?`).all(...args, limit);
    return rows.map((r) => (filter.summaryOnly ? serializeTaskSummary(r) : serializeTask(r)));
  }

  listMessages(taskId) {
    const rows = this.db.prepare("SELECT * FROM messages WHERE task_id = ? ORDER BY id ASC").all(String(taskId));
    return rows.map((r) => serializeMessage(r));
  }

  listContextMessages(contextId, excludeTaskId = null) {
    const rows = excludeTaskId
      ? this.db.prepare("SELECT * FROM messages WHERE context_id = ? AND task_id != ? ORDER BY id ASC").all(String(contextId), String(excludeTaskId))
      : this.db.prepare("SELECT * FROM messages WHERE context_id = ? ORDER BY id ASC").all(String(contextId));
    return rows.map((r) => serializeMessage(r));
  }

  appendMessage({ task_id, context_id, from_node, kind, body = "", data = {}, attachments = [], signature = null, created_at = Date.now() }) {
    const res = this.db.prepare(`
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

  // ---- Files & 多对多任务关联 ----

  getFileMeta(id, now = Date.now()) {
    const fid = String(id || "").trim();
    if (!FILE_ID_RE.test(fid)) return null;
    const row = this.db.prepare("SELECT * FROM files WHERE id = ?").get(fid);
    if (!row) return null;
    if (Number(row.expires_at) <= now && !this.hasActiveWorkflowForFile(row.id)) return null;
    const pending = String(row.sha256 || "") === PENDING_FILE_SHA256;
    return {
      id: row.id,
      uri: `hub://files/${row.id}`,
      name: row.name,
      mime: row.mime,
      size: Number(row.size),
      sha256: row.sha256,
      owner_node: row.owner_node,
      task_id: row.task_id ?? null,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
      ...(pending ? { pending: true } : {}),
    };
  }

  linkFileToTask({ fileId, taskId, contextId = "", messageId = null, createdAt = Date.now() }) {
    const fid = String(fileId || "").trim();
    const tid = String(taskId || "").trim();
    if (!FILE_ID_RE.test(fid) || !tid) return false;
    const fileRow = this.db.prepare("SELECT 1 FROM files WHERE id = ?").get(fid);
    if (!fileRow) return false;
    const taskRow = this.db.prepare("SELECT context_id FROM tasks WHERE id = ?").get(tid);
    if (!taskRow) return false;
    const cid = String(contextId || taskRow.context_id || "");
    const res = this.db.prepare(`
      INSERT OR IGNORE INTO file_links (file_id, task_id, context_id, message_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(fid, tid, cid, messageId !== null && messageId !== undefined ? sqlInt(messageId) : null, sqlInt(createdAt, Date.now()));
    return res.changes > 0;
  }

  listFileLinkedTasks(fileId) {
    const fid = String(fileId || "").trim();
    if (!FILE_ID_RE.test(fid)) return [];
    const rows = this.db.prepare(`
      SELECT t.* FROM file_links fl
      JOIN tasks t ON t.id = fl.task_id
      WHERE fl.file_id = ?
      ORDER BY fl.created_at ASC
    `).all(fid);
    return rows.map((r) => serializeTask(r));
  }

  // 检查附件是否仍被未终局（running / waiting_confirm / paused_error）的协作流程关联，用于在确认长期停留时豁免过期清理。
  hasActiveWorkflowForFile(fileId) {
    const fid = String(fileId || "").trim();
    if (!FILE_ID_RE.test(fid)) return false;
    const row = this.db.prepare(`
      SELECT 1 FROM workflow_runs w
      JOIN tasks t ON t.run_id = w.id
      WHERE w.status IN ('running', 'waiting_confirm', 'paused_error')
        AND (
          EXISTS (
            SELECT 1 FROM file_links fl
            JOIN files ff ON ff.id = fl.file_id
            WHERE fl.file_id = ? AND fl.task_id = t.id AND ff.sha256 != 'pending'
          )
          OR EXISTS (SELECT 1 FROM files f WHERE f.id = ? AND f.task_id = t.id AND f.sha256 != 'pending')
        )
      LIMIT 1
    `).get(fid, fid);
    return Boolean(row);
  }

  // 为升级前的历史任务/消息附件回填多对多绑定，确保老库中的扇出附件同样可授权下载。
  backfillFileLinks() {
    const fileCount = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM files").get()?.cnt || 0);
    if (fileCount === 0) return 0;

    return this.transaction(() => {
      let inserted = 0;
      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO file_links (file_id, task_id, context_id, message_id, created_at)
        SELECT ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM files WHERE id = ? AND sha256 != 'pending')
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ?)
      `);

      const linkIfPresent = (fid, tid, cid, mid, ts) => {
        if (!FILE_ID_RE.test(String(fid || "")) || !tid) return;
        const r = insertStmt.run(fid, String(tid), String(cid || ""), mid, sqlInt(ts, Date.now()), fid, String(tid));
        inserted += Number(r.changes || 0);
      };

      const fileRows = this.db.prepare("SELECT id, task_id, created_at FROM files WHERE task_id IS NOT NULL AND task_id != '' AND sha256 != 'pending'").all();
      for (const f of fileRows) {
        const t = this.db.prepare("SELECT context_id FROM tasks WHERE id = ?").get(f.task_id);
        if (t) linkIfPresent(f.id, f.task_id, t.context_id, null, f.created_at);
      }

      const taskRows = this.db.prepare(
        "SELECT id, context_id, attachments_json, receipt_json, created_at FROM tasks WHERE attachments_json != '[]' OR receipt_json IS NOT NULL"
      ).all();
      for (const t of taskRows) {
        for (const att of parseJson(t.attachments_json, [])) {
          const fid = extractHubFileId(att);
          if (fid) linkIfPresent(fid, t.id, t.context_id, null, t.created_at);
        }
        const receipt = parseJson(t.receipt_json, null);
        if (Array.isArray(receipt?.attachments)) {
          for (const att of receipt.attachments) {
            const fid = extractHubFileId(att);
            if (fid) linkIfPresent(fid, t.id, t.context_id, null, t.created_at);
          }
        }
      }

      const msgRows = this.db.prepare("SELECT id, task_id, context_id, attachments_json, created_at FROM messages WHERE attachments_json != '[]'").all();
      for (const m of msgRows) {
        for (const att of parseJson(m.attachments_json, [])) {
          const fid = extractHubFileId(att);
          if (fid) linkIfPresent(fid, m.task_id, m.context_id, m.id, m.created_at);
        }
      }

      return inserted;
    });
  }

  // ---- Idempotency & Watermarks ----

  getIdempotency(scope, tokenKey) {
    if (!tokenKey) return null;
    const row = this.db.prepare("SELECT result_json FROM idempotency WHERE scope = ? AND token_key = ?")
      .get(String(scope), String(tokenKey));
    return row ? parseJson(row.result_json, null) : null;
  }

  saveIdempotency(scope, tokenKey, result) {
    if (!tokenKey) return;
    this.db.prepare(`
      INSERT INTO idempotency (scope, token_key, result_json, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, token_key) DO UPDATE SET result_json = excluded.result_json
    `).run(String(scope), String(tokenKey), JSON.stringify(result), Date.now());
  }

  getWatermark(actorId) {
    const row = this.db.prepare("SELECT last_seq FROM watermarks WHERE actor_id = ?").get(String(actorId));
    return row ? Number(row.last_seq) : 0;
  }

  setWatermark(actorId, seq) {
    this.db.prepare(`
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
      const existing = this.db.prepare("SELECT * FROM schedules WHERE agent_id = ? AND id = ?").get(agentId, id);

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
      this.db.prepare(`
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
    const row = this.db.prepare("SELECT * FROM schedules WHERE agent_id = ? AND id = ?").get(String(agentId), String(id));
    return serializeSchedule(row);
  }

  listSchedules(agentId = null) {
    const rows = agentId
      ? this.db.prepare("SELECT * FROM schedules WHERE agent_id = ? ORDER BY id ASC").all(String(agentId))
      : this.db.prepare("SELECT * FROM schedules ORDER BY agent_id ASC, id ASC").all();
    return rows.map((r) => serializeSchedule(r));
  }

  listMutedScheduleIds(agentId) {
    // 仅返回该 Agent 自身的外部自管（driver='edge'）静默条目，避免混入 Hub 定时 ID 干扰外部 Bot 判断。
    const rows = this.db
      .prepare("SELECT id FROM schedules WHERE agent_id = ? AND driver = 'edge' AND enabled = 0 ORDER BY id ASC")
      .all(String(agentId));
    return rows.map((r) => String(r.id));
  }

  listRecentScheduleTasks(agentId = null, perScheduleLimit = 15) {
    const safeLimit = Math.min(Math.max(sqlInt(perScheduleLimit, 15), 1), 100);
    const taskCols = `id, context_id, from_node, to_agent_id, source, schedule_id, state, title,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN substr(json_extract(receipt_json, '$.text'), 1, 300) ELSE NULL END AS receipt_text_head,
      error_message, created_at, completed_at, resolved_at`;
    const where = agentId
      ? "WHERE schedule_id IS NOT NULL AND to_agent_id = ?"
      : "WHERE schedule_id IS NOT NULL";
    const sql = `
      SELECT id, context_id, from_node, to_agent_id, source, schedule_id, state, title,
             receipt_summary, receipt_text_head, error_message, created_at, completed_at, resolved_at
      FROM (
        SELECT ${taskCols},
               ROW_NUMBER() OVER (PARTITION BY to_agent_id, schedule_id ORDER BY created_at DESC) AS rn
        FROM tasks
        ${where}
      )
      WHERE rn <= ?
      ORDER BY created_at DESC
    `;
    return agentId
      ? this.db.prepare(sql).all(String(agentId), safeLimit)
      : this.db.prepare(sql).all(safeLimit);
  }

  // 按 schedule_id 聚合查回全部参与 Agent 的子任务（含 run_id 与 step_index），防止多目标 Hub 定时漏掉同伴状态
  listRecentTasksByScheduleIds(scheduleIds = [], perScheduleLimit = 45) {
    const ids = [...new Set((Array.isArray(scheduleIds) ? scheduleIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) return [];
    const safeLimit = Math.min(Math.max(sqlInt(perScheduleLimit, 45), 1), 200);
    const placeholders = ids.map(() => "?").join(",");
    const taskCols = `id, context_id, run_id, step_index, parent_task_id, from_node, to_agent_id, source, schedule_id, state, title,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN substr(json_extract(receipt_json, '$.text'), 1, 300) ELSE NULL END AS receipt_text_head,
      error_message, created_at, completed_at, resolved_at`;
    const sql = `
      SELECT id, context_id, run_id, step_index, parent_task_id, from_node, to_agent_id, source, schedule_id, state, title,
             receipt_summary, receipt_text_head, error_message, created_at, completed_at, resolved_at
      FROM (
        SELECT ${taskCols},
               ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, id DESC) AS rn
        FROM tasks
        WHERE schedule_id IN (${placeholders})
      )
      WHERE rn <= ?
      ORDER BY created_at DESC, id DESC
    `;
    return this.db.prepare(sql).all(...ids, safeLimit);
  }

  hasActiveScheduleSiblingTask(scheduleId, contextId) {
    const row = this.db.prepare(`
      SELECT id, state FROM tasks
      WHERE schedule_id = ? AND context_id = ? AND source IN ('hub_cron', 'workflow')
        AND state IN ('submitted', 'working', 'input-required', 'auth-required')
      LIMIT 1
    `).get(String(scheduleId), String(contextId));
    return row || null;
  }

  hasActiveScheduleWorkflowRun(scheduleId, contextId = null) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return null;
    if (contextId) {
      return this.db.prepare(`
        SELECT id, status, context_id FROM workflow_runs
        WHERE schedule_id = ? AND context_id = ? AND status IN ('running', 'waiting_confirm')
        LIMIT 1
      `).get(sid, String(contextId)) || null;
    }
    return this.db.prepare(`
      SELECT id, status, context_id FROM workflow_runs
      WHERE schedule_id = ? AND status IN ('running', 'waiting_confirm')
      LIMIT 1
    `).get(sid) || null;
  }

  hasFailedScheduleSiblingTask(scheduleId, contextId) {
    const row = this.db.prepare(`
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
    { taskId = null, outcome = undefined, durationMs = undefined, touchRunAt = false, clearAlert = false, contextId = null, now = Date.now() } = {}
  ) {
    const sid = String(scheduleId);
    const targetAid = String(agentId);
    let ownerAgentId = null;

    if (targetAid === "__hub__") {
      // 优先命中 __hub__ 虚拟归属；若仅存在存量按具体 agent_id 归属的 Hub 定时行也能精准回写。
      const hubRows = this.db
        .prepare("SELECT agent_id FROM schedules WHERE id = ? AND driver = 'hub' ORDER BY CASE WHEN agent_id = '__hub__' THEN 0 ELSE 1 END, updated_at DESC")
        .all(sid);
      if (hubRows.length === 1 || hubRows[0]?.agent_id === "__hub__") {
        ownerAgentId = hubRows[0].agent_id;
      } else if (hubRows.length > 1 && contextId) {
        const siblingRow = this.db.prepare(`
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
    }

    if (!ownerAgentId) {
      const directRow = this.db
        .prepare("SELECT agent_id FROM schedules WHERE agent_id = ? AND id = ?")
        .get(targetAid, sid);
      if (directRow) {
        ownerAgentId = directRow.agent_id;
      } else {
        const virtualHubRow = this.db
          .prepare("SELECT agent_id FROM schedules WHERE agent_id = '__hub__' AND id = ? AND driver = 'hub'")
          .get(sid);
        if (virtualHubRow) {
          ownerAgentId = virtualHubRow.agent_id;
        }
      }
    }
    if (!ownerAgentId && contextId) {
      const siblingRow = this.db.prepare(`
        SELECT s.agent_id
        FROM schedules s
        JOIN tasks t ON t.id = s.last_task_id
        WHERE s.id = ? AND t.context_id = ?
        LIMIT 1
      `).get(sid, String(contextId));
      if (siblingRow) ownerAgentId = siblingRow.agent_id;
    }

    if (!ownerAgentId) {
      const hubRows = this.db
        .prepare("SELECT agent_id, task_template_json FROM schedules WHERE id = ? AND driver = 'hub'")
        .all(sid);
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
    this.db
      .prepare(`UPDATE schedules SET ${sets.join(", ")} WHERE agent_id = ? AND id = ?`)
      .run(...vals);
  }

  deleteSchedule(agentId, id) {
    return this.transaction(() => {
      const res = this.db.prepare("DELETE FROM schedules WHERE agent_id = ? AND id = ?").run(String(agentId), String(id));
      if (res.changes > 0) {
        const seq = this.nextSeq();
        this.emitChange({ type: "schedule.deleted", seq, agentId: String(agentId), scheduleId: String(id) });
        return true;
      }
      return false;
    });
  }

  // ---- Playbooks（场景协作模板） ----

  listPlaybooks() {
    const rows = this.db.prepare("SELECT * FROM playbooks ORDER BY builtin DESC, created_at ASC, id ASC").all();
    return rows.map((r) => serializePlaybook(r));
  }

  getPlaybook(id) {
    const row = this.db.prepare("SELECT * FROM playbooks WHERE id = ?").get(String(id));
    return serializePlaybook(row);
  }

  upsertPlaybook(input, { silent = false } = {}) {
    return this.transaction(() => {
      const id = String(input.id).trim();
      const now = sqlInt(input.now, Date.now());
      const existing = this.db.prepare("SELECT * FROM playbooks WHERE id = ?").get(id);
      const nextName = sqlStr(input.name !== undefined ? input.name : (existing?.name || id)) || id;
      const nextIcon = sqlStr(input.icon !== undefined ? input.icon : (existing?.icon || "")) || "";
      const nextCategory = sqlStr(input.category !== undefined ? input.category : (existing?.category || "general")) || "general";
      const nextDescription = sqlStr(input.description !== undefined ? input.description : (existing?.description || "")) || "";
      const nextBuiltin = existing ? sqlBool(existing.builtin) : sqlBool(input.builtin);
      const nextSteps = Array.isArray(input.steps) ? input.steps : parseJson(existing?.steps_json, []);
      const createdAt = existing?.created_at ?? now;

      this.db.prepare(`
        INSERT INTO playbooks (id, name, icon, category, description, builtin, steps_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          icon = excluded.icon,
          category = excluded.category,
          description = excluded.description,
          steps_json = excluded.steps_json,
          updated_at = excluded.updated_at
      `).run(
        id,
        nextName,
        nextIcon,
        nextCategory,
        nextDescription,
        nextBuiltin,
        JSON.stringify(nextSteps),
        createdAt,
        now
      );

      if (!silent) {
        const seq = this.nextSeq();
        this.emitChange({ type: "playbook.updated", seq, playbookId: id });
      }
      return this.getPlaybook(id);
    });
  }

  deletePlaybook(id) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT builtin FROM playbooks WHERE id = ?").get(String(id));
      if (!existing) return false;
      if (existing.builtin) {
        const err = new Error("内置场景模板不可删除，如需恢复默认请点击恢复默认");
        err.statusCode = 400;
        err.code = "builtin_protected";
        throw err;
      }
      const res = this.db.prepare("DELETE FROM playbooks WHERE id = ?").run(String(id));
      if (res.changes > 0) {
        const seq = this.nextSeq();
        this.emitChange({ type: "playbook.deleted", seq, playbookId: String(id) });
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
      this.db.prepare(`
        INSERT INTO workflow_runs (
          id, context_id, schedule_id, playbook_id, playbook_name, from_node, title, goal_text,
          attachments_json, status, current_step_index, steps_json, step_states_json,
          final_summary, error_message, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        now,
        now,
        input.completed_at !== undefined && input.completed_at !== null ? sqlInt(input.completed_at) : null
      );
      return this.getWorkflowRun(id);
    });
  }

  getWorkflowRun(id) {
    const row = this.db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(String(id));
    return serializeWorkflowRun(row);
  }

  getLatestWorkflowRunByContext(contextId) {
    const row = this.db.prepare(`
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
    const rows = this.db.prepare(`
      SELECT id, context_id, schedule_id, playbook_id, playbook_name, status, current_step_index, steps_json, created_at, updated_at
      FROM workflow_runs
      WHERE context_id IN (${placeholders})
      ORDER BY CASE WHEN status IN ('running', 'waiting_confirm', 'paused_error') THEN 0 ELSE 1 END ASC,
               updated_at DESC,
               created_at DESC
    `).all(...ids);
    return rows.map((row) => {
      const steps = parseJson(row.steps_json, []);
      const curIdx = Number(row.current_step_index ?? 0);
      return {
        id: row.id,
        context_id: row.context_id,
        schedule_id: row.schedule_id ?? null,
        playbook_id: row.playbook_id ?? null,
        playbook_name: row.playbook_name || "",
        status: row.status,
        current_step_index: curIdx,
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
      const rows = this.db.prepare(`
        SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, rowid DESC) AS rn
          FROM workflow_runs
          WHERE schedule_id IN (${placeholders})
        )
        WHERE rn <= ?
        ORDER BY created_at DESC, rn ASC
      `).all(...ids, safePer);
      return rows.map((r) => serializeWorkflowRun(r));
    }
    const safeLimit = Math.min(Math.max(sqlInt(limitOrScheduleIds, 60), 1), 500);
    const rows = this.db.prepare(`
      SELECT * FROM workflow_runs
      WHERE schedule_id IS NOT NULL
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(safeLimit);
    return rows.map((r) => serializeWorkflowRun(r));
  }

  listWorkflowRunsByContext(contextId) {
    const rows = this.db.prepare(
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
    if (filter.from_node) {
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
    const rows = this.db.prepare(
      `SELECT * FROM workflow_runs ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`
    ).all(...args, limit);
    return rows.map((r) => serializeWorkflowRun(r));
  }

  updateWorkflowRun(id, patch) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(String(id));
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
      const nextCompletedAt = patch.completed_at !== undefined
        ? (patch.completed_at === null ? null : sqlInt(patch.completed_at))
        : existing.completed_at;

      this.db.prepare(`
        UPDATE workflow_runs SET
          status = ?, current_step_index = ?, steps_json = ?, step_states_json = ?,
          final_summary = ?, error_message = ?, updated_at = ?, completed_at = ?
        WHERE id = ?
      `).run(
        nextStatus,
        nextStepIdx,
        JSON.stringify(nextSteps),
        JSON.stringify(nextStepStates),
        nextFinalSummary,
        nextError,
        now,
        nextCompletedAt,
        String(id)
      );
      return this.getWorkflowRun(id);
    });
  }

  deleteWorkflowRunsByContext(contextId) {
    const res = this.db.prepare("DELETE FROM workflow_runs WHERE context_id = ?").run(String(contextId));
    return Number(res.changes || 0);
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
      this.db.prepare(`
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
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(String(clientId));
    return serializeOAuthClient(row);
  }

  countOAuthClients() {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM oauth_clients").get();
    return Number(row?.cnt || 0);
  }

  touchOAuthClientUsed(clientId, ts = Date.now(), minIntervalMs = 60_000) {
    const id = String(clientId || "").trim();
    if (!id) return;
    const row = this.db.prepare("SELECT last_used_at FROM oauth_clients WHERE client_id = ?").get(id);
    if (!row) return;
    if (row.last_used_at && ts - Number(row.last_used_at) < minIntervalMs) return;
    this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(sqlInt(ts), id);
  }

  pruneUnusedOAuthClients(maxAgeMs = 24 * 3600 * 1000, now = Date.now()) {
    const ts = sqlInt(now, Date.now());
    const cutoff = ts - Math.max(Number(maxAgeMs || 0), 1000);
    // 仅当客户端不再关联任何未撤销且未过期的活跃授权时才回收，防止历史撤销记录永久占用 200 名额。
    const res = this.db.prepare(`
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
    actorKind,
    actorId,
    scope = "mcp",
    accessTokenHash,
    accessTokenExpiresAt,
    refreshTokenHash,
    refreshTokenExpiresAt,
    now = Date.now(),
  } = {}) {
    if (actorKind !== "agent" && actorKind !== "controller") {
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
      if (actorKind === "agent") {
        const ag = this.getAgent(aid);
        if (!ag || ag.kind === "device-worker") {
          const err = new Error("目标 Agent 不存在或不允许 OAuth 绑定");
          err.statusCode = 403;
          err.code = "forbidden_actor";
          throw err;
        }
      } else {
        const ctl = this.getController(aid);
        if (!ctl || ctl.revoked) {
          const err = new Error("目标控制端不存在或已撤销");
          err.statusCode = 403;
          err.code = "forbidden_actor";
          throw err;
        }
      }
      const ts = sqlInt(now, Date.now());
      const grantId = String(id || "").trim() || randomId("oag");
      this.db.prepare(`
        INSERT INTO oauth_grants (
          id, client_id, client_name, actor_kind, actor_id, scope,
          access_token_hash, access_token_expires_at,
          refresh_token_hash, refresh_token_expires_at,
          prev_refresh_token_hash, prev_grace_until, revoked_at,
          created_at, updated_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
      `).run(
        grantId,
        cid,
        sqlStr(String(clientName || client.client_name || "").trim().slice(0, 120)),
        actorKind,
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
      this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(ts, cid);
      return this.getOAuthGrant(grantId);
    });
  }

  getOAuthGrant(grantId) {
    if (!grantId) return null;
    const row = this.db.prepare("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
    return serializeOAuthGrant(row);
  }

  listOAuthGrants({ actorKind = "", actorId = "", includeRevoked = false } = {}) {
    const clauses = [];
    const args = [];
    if (actorKind) {
      clauses.push("actor_kind = ?");
      args.push(String(actorKind));
    }
    if (actorId) {
      clauses.push("actor_id = ?");
      args.push(String(actorId));
    }
    if (!includeRevoked) {
      clauses.push("revoked_at IS NULL");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM oauth_grants ${where} ORDER BY created_at DESC`).all(...args);
    return rows.map((row) => serializeOAuthGrant(row));
  }

  findOAuthGrantByAccessTokenHash(digest) {
    if (!digest) return null;
    const row = this.db.prepare("SELECT * FROM oauth_grants WHERE access_token_hash = ? LIMIT 1").get(String(digest));
    return this._formatOAuthGrantInternal(row);
  }

  findOAuthGrantByRefreshTokenHash(digest) {
    if (!digest) return null;
    const row = this.db.prepare("SELECT * FROM oauth_grants WHERE refresh_token_hash = ? LIMIT 1").get(String(digest));
    return this._formatOAuthGrantInternal(row);
  }

  findOAuthGrantByPrevRefreshTokenHash(digest) {
    if (!digest) return null;
    const row = this.db.prepare("SELECT * FROM oauth_grants WHERE prev_refresh_token_hash = ? LIMIT 1").get(String(digest));
    return this._formatOAuthGrantInternal(row);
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
      const existing = this.db.prepare("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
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
      const res = this.db.prepare(sql).run(...params);
      if (Number(res?.changes || 0) !== 1) return null;
      this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(ts, existing.client_id);
      return this.getOAuthGrant(existing.id);
    });
  }

  touchOAuthGrantUsed(grantId, ts = Date.now(), minIntervalMs = 60_000) {
    const id = String(grantId || "").trim();
    if (!id) return;
    const row = this.db.prepare("SELECT last_used_at FROM oauth_grants WHERE id = ?").get(id);
    if (!row) return;
    if (row.last_used_at && ts - Number(row.last_used_at) < minIntervalMs) return;
    this.db.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").run(sqlInt(ts), id);
  }

  revokeOAuthGrant(grantId, now = Date.now()) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM oauth_grants WHERE id = ?").get(String(grantId));
      if (!existing) return null;
      const ts = sqlInt(now, Date.now());
      this.db.prepare(`
        UPDATE oauth_grants SET
          revoked_at = COALESCE(revoked_at, ?),
          updated_at = ?,
          access_token_hash = NULL,
          refresh_token_hash = NULL,
          prev_refresh_token_hash = NULL,
          prev_grace_until = NULL
        WHERE id = ?
      `).run(ts, ts, existing.id);
      return this.getOAuthGrant(existing.id);
    });
  }

  revokeOAuthGrantsByActor(actorKind, actorId, now = Date.now()) {
    const ts = sqlInt(now, Date.now());
    const res = this.db.prepare(`
      UPDATE oauth_grants SET
        revoked_at = COALESCE(revoked_at, ?),
        updated_at = ?,
        access_token_hash = NULL,
        refresh_token_hash = NULL,
        prev_refresh_token_hash = NULL,
        prev_grace_until = NULL
      WHERE actor_kind = ? AND actor_id = ? AND revoked_at IS NULL
    `).run(ts, ts, String(actorKind), String(actorId));
    return Number(res.changes || 0);
  }
}
