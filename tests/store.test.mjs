import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_VERSION, HubStore, serializeAgent } from "../src/store/db.mjs";
import { enrichWorkerSyncEntry, mergeDiscoveredWorkers } from "../src/core/cli-catalog.mjs";
import { FileStore, extractHubFileId, guessMimeByFilename, parseHubFileUri } from "../src/store/files.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-store-"));
}

test("HubStore: SQLite WAL 持久化、事务回滚不触发事件与 0600 权限", () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, "hub.db");
    const events = [];
    const store = new HubStore(dbPath, { changeHook: (ev) => events.push(ev) });

    if (process.platform !== "win32") {
      const mode = fs.statSync(dbPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.throws(() => {
      store.transaction(() => {
        store.upsertDevice({ id: "dev-rollback", name: "Rollback" });
        throw new Error("boom");
      });
    }, /boom/);

    assert.equal(store.getDevice("dev-rollback"), null);
    assert.equal(events.length, 0, "回滚事务不得对外发送变更事件");

    const { device, token } = store.upsertDevice({
      id: "mac-mini",
      name: "Mac mini",
      max_concurrent: 4,
      issueToken: true,
    });
    assert.equal(device.id, "mac-mini");
    assert.ok(token.startsWith("ah_dev_"));
    assert.equal(events.length, 1);

    const auth = store.authenticateToken(token);
    assert.equal(auth.actorType, "device");
    assert.equal(auth.device.id, "mac-mini");

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: syncDeviceWorkers 保留机主备注与暂停状态并暂停缺席的 Worker", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    store.upsertDevice({ id: "mbp", name: "MacBook Pro" });

    store.syncDeviceWorkers("mbp", [
      { key: "claude", name: "Claude Code", summary: "代码专家", skills: ["coding"] },
      { key: "codex", name: "Codex", summary: "测试专家", skills: ["test"] },
    ]);

    const c = store.getAgent("mbp--claude");
    assert.equal(c.kind, "device-worker");
    assert.equal(c.enabled, true);

    store.updateAgent("mbp--claude", { note: "机主自定义备注", enabled: false });

    // 重新同步时仅传 claude：应保留 note 与 enabled=false，并暂停缺席的 codex
    store.syncDeviceWorkers("mbp", [
      { key: "claude", name: "Claude Code Pro", summary: "升级描述", skills: ["coding", "git"] },
    ]);

    const after = store.getAgent("mbp--claude");
    assert.equal(after.name, "Claude Code Pro");
    assert.equal(after.summary, "升级描述");
    assert.equal(after.note, "机主自定义备注");
    assert.equal(after.enabled, false);
    assert.equal(store.getAgent("mbp--codex").enabled, true, "Hub SSOT 下缺失工具不覆写 enabled");
    assert.equal(store.getAgent("mbp--codex").metadata.local_missing, true);

    // 再次用完全相同配置同步（设备仍在在线窗口内）：不应自增 seq 或广播 device.synced
    const events = [];
    store.setChangeHook((ev) => events.push(ev));
    const seqBefore = store.currentSeq();
    store.syncDeviceWorkers("mbp", [
      { key: "claude", name: "Claude Code Pro", summary: "升级描述", skills: ["coding", "git"] },
    ]);
    assert.equal(store.currentSeq(), seqBefore, "幂等同步设备不应自增 seq");
    assert.equal(events.length, 0, "幂等同步设备不应触发 device.synced 事件");

    // updateAgent 传入未变化的字段时也不应自增 seq
    store.updateAgent("mbp--claude", { summary: "升级描述", skills: ["coding", "git"] });
    assert.equal(store.currentSeq(), seqBefore, "无字段变更的 updateAgent 不应自增 seq");
    assert.equal(events.length, 0);

    // 幂等键清理与 WAL checkpoint
    store.saveIdempotency("dispatch:owner", "old-k", { ok: true });
    store.db.prepare("UPDATE idempotency SET created_at = ? WHERE token_key = ?").run(Date.now() - 10 * 86400_000, "old-k");
    store.saveIdempotency("dispatch:owner", "fresh-k", { ok: true });
    const pruned = store.pruneIdempotency(7 * 86400_000);
    assert.equal(pruned, 1);
    assert.equal(store.getIdempotency("dispatch:owner", "old-k"), null);
    assert.deepEqual(store.getIdempotency("dispatch:owner", "fresh-k"), { ok: true });
    store.checkpointWal("TRUNCATE");

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FileStore: 文件上传、SHA256 校验与过期自动清理", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const files = new FileStore(store, dir, { defaultTtlMs: 60_000 });

    const put = files.put({
      buffer: Buffer.from("hello a2a-hub v2", "utf8"),
      name: "report.txt",
      mime: "text/plain",
      ownerNode: "owner",
    });
    assert.equal(parseHubFileUri(put.uri), put.id);

    const read = files.readBuffer(put.id);
    assert.equal(read.buffer.toString("utf8"), "hello a2a-hub v2");
    assert.equal(read.meta.name, "report.txt");

    const expired = files.put({
      buffer: Buffer.from("old", "utf8"),
      name: "old.txt",
      ttlMs: 1,
    });
    const removed = files.sweepExpired(Date.now() + 5000);
    assert.equal(removed, 1);
    assert.equal(store.getFileMeta(expired.id), null);
    assert.ok(store.getFileMeta(put.id));

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FileLinks & Backfill: 多任务绑定、幂等关联与历史库自动回填", () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, "hub.db");
    const store = new HubStore(dbPath);
    const files = new FileStore(store, dir);

    assert.equal(guessMimeByFilename("probe.txt"), "text/plain; charset=utf-8");
    assert.equal(guessMimeByFilename("report.json"), "application/json; charset=utf-8");
    assert.equal(guessMimeByFilename("photo.png"), "image/png");

    const f1 = files.put({
      buffer: Buffer.from("MANGO-4729", "utf8"),
      name: "hub-probe.txt",
      mime: "text/plain",
      ownerNode: "muse",
      taskId: null,
    });
    assert.equal(extractHubFileId(f1.uri), f1.id);
    assert.equal(extractHubFileId(`/api/v1/files/${f1.id}`), f1.id);
    assert.equal(extractHubFileId(`https://hub.example.com/api/v1/files/${f1.id}`), f1.id);

    // 模拟升级前的历史任务（仅写入 tasks.attachments_json 与 messages.attachments_json，未写 file_links）
    const now = Date.now();
    for (const [tid, ag] of [["tsk_old_1", "w1"], ["tsk_old_2", "w2"]]) {
      store.db.prepare(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text,
          params_json, attachments_json, model, state, priority, source,
          progress_json, created_at, updated_at, changed_seq
        ) VALUES (?, 'ctx_old', 'muse', ?, '老任务', 'read', '{}', ?, '', 'submitted', 5, 'direct', '{}', ?, ?, 1)
      `).run(tid, ag, JSON.stringify([{ uri: f1.uri, name: f1.name }]), now, now);
    }

    const backfilled = store.backfillFileLinks();
    assert.equal(backfilled, 2, "应自动为 2 个历史扇出任务回填 file_links");
    assert.equal(store.backfillFileLinks(), 0, "重复回填必须幂等");

    const linked = store.listFileLinkedTasks(f1.id);
    assert.deepEqual(linked.map((t) => t.id).sort(), ["tsk_old_1", "tsk_old_2"]);

    // 级联删除单条任务不应影响文件本身与另一条任务的关联
    store.db.prepare("DELETE FROM tasks WHERE id = 'tsk_old_1'").run();
    assert.deepEqual(store.listFileLinkedTasks(f1.id).map((t) => t.id), ["tsk_old_2"]);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: afterCommit 仅在顶层事务成功提交后触发，失败与内层 SAVEPOINT 回滚不得误触发", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const hooks = [];

    assert.throws(() => {
      store.transaction(() => {
        store.afterCommit(() => hooks.push("outer-fail"));
        store.upsertDevice({ id: "dev-fail", name: "Fail" });
        store.transaction(() => {
          store.afterCommit(() => hooks.push("inner-ok"));
          store.upsertDevice({ id: "dev-inner", name: "Inner" });
        });
        throw new Error("boom-outer");
      });
    }, /boom-outer/);
    assert.deepEqual(hooks, [], "失败的顶层事务不得触发 afterCommit");
    assert.equal(store.getDevice("dev-fail"), null);
    assert.equal(store.getDevice("dev-inner"), null);

    assert.throws(() => {
      store.transaction(() => {
        store.afterCommit(() => hooks.push("outer-kept"));
        store.upsertDevice({ id: "dev-keep", name: "Keep" });
        store.transaction(() => {
          store.afterCommit(() => hooks.push("inner-rolled"));
          store.upsertDevice({ id: "dev-rolled", name: "Rolled" });
          throw new Error("boom-inner");
        });
      });
    }, /boom-inner/);
    assert.deepEqual(hooks, [], "内层 SAVEPOINT 失败导致顶层回滚时，已登记的 afterCommit 也不得触发");
    assert.equal(store.getDevice("dev-keep"), null);
    assert.equal(store.getDevice("dev-rolled"), null);

    store.transaction(() => {
      store.afterCommit(() => hooks.push("outer-ok"));
      store.upsertDevice({ id: "dev-ok", name: "Ok" });
      try {
        store.transaction(() => {
          store.afterCommit(() => hooks.push("inner-should-drop"));
          store.upsertDevice({ id: "dev-rolled-by-sp", name: "RolledBySp" });
          throw new Error("boom-savepoint");
        });
      } catch (err) {
        if (!/boom-savepoint/.test(err.message)) throw err;
      }
      store.afterCommit(() => hooks.push("outer-after-inner-rollback"));
    });
    assert.deepEqual(hooks, ["outer-ok", "outer-after-inner-rollback"]);
    assert.ok(store.getDevice("dev-ok"));
    assert.equal(store.getDevice("dev-rolled-by-sp"), null, "内层 SAVEPOINT 写入应被回滚");

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: saveIdempotency 冲突更新时刷新 created_at，避免长期活跃映射被 7 天误删", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const day = 86400_000;
    const t0 = 1_700_000_000_000;

    store.saveIdempotency("feishu_card", "tsk_1", { message_id: "om_1" }, t0);
    // 6 天后刷新同一条卡片映射
    store.saveIdempotency("feishu_card", "tsk_1", { message_id: "om_1", state: "updated" }, t0 + 6 * day);
    // 第 8 天按 7 天窗口清理：距初次创建已超 7 天，但距上次刷新仅 2 天，不应被删
    const pruned = store.pruneIdempotency(7 * day, t0 + 8 * day);
    assert.equal(pruned, 0);
    assert.deepEqual(store.getIdempotency("feishu_card", "tsk_1"), { message_id: "om_1", state: "updated" });

    // 超过上次刷新 7 天后才清理
    const prunedLater = store.pruneIdempotency(7 * day, t0 + 14 * day);
    assert.equal(prunedLater, 1);
    assert.equal(store.getIdempotency("feishu_card", "tsk_1"), null);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: meta.schema_version 门控，老库自动升级并写入版本号，再次打开跳过迁移与全库回填", () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "legacy.db");
  try {
    // 构造不含 schema_version 的老库（缺 resolved_at/thinking_level 等新列）
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, leader_notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO agents (id, kind, name, created_at, updated_at) VALUES ('ag1', 'cloud', 'Agent 1', 1000, 1000);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, state, created_at, updated_at) VALUES ('tsk1', 'ctx1', 'owner', 'ag1', 'Old Task', 'completed', 1000, 1000);
    `);
    raw.close();

    // 首次打开：触发迁移并写入 schema_version
    const s1 = new HubStore(dbPath);
    assert.equal(s1.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(s1.getTask("tsk1").thinking_level, "");
    s1.close();

    // 第二次打开：已达最新版本，跳过所有迁移与 backfillFileLinks
    let migrateCalls = 0;
    let backfillCalls = 0;
    const origMigA = HubStore.prototype.migrateAgentsSchema;
    const origMigT = HubStore.prototype.migrateTasksSchema;
    const origMigW = HubStore.prototype.migrateWorkflowRunsSchema;
    const origMigS = HubStore.prototype.migrateSchedulesSchema;
    const origBackfill = HubStore.prototype.backfillFileLinks;
    HubStore.prototype.migrateAgentsSchema = function (...args) { migrateCalls++; return origMigA.apply(this, args); };
    HubStore.prototype.migrateTasksSchema = function (...args) { migrateCalls++; return origMigT.apply(this, args); };
    HubStore.prototype.migrateWorkflowRunsSchema = function (...args) { migrateCalls++; return origMigW.apply(this, args); };
    HubStore.prototype.migrateSchedulesSchema = function (...args) { migrateCalls++; return origMigS.apply(this, args); };
    HubStore.prototype.backfillFileLinks = function (...args) { backfillCalls++; return origBackfill.apply(this, args); };
    try {
      const s2 = new HubStore(dbPath);
      assert.equal(migrateCalls, 0, "已升级数据库再次启动应跳过全部 PRAGMA 迁移");
      assert.equal(backfillCalls, 0, "已升级数据库再次启动应跳过全库 backfillFileLinks 扫描");
      assert.equal(s2.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
      s2.close();
    } finally {
      HubStore.prototype.migrateAgentsSchema = origMigA;
      HubStore.prototype.migrateTasksSchema = origMigT;
      HubStore.prototype.migrateWorkflowRunsSchema = origMigW;
      HubStore.prototype.migrateSchedulesSchema = origMigS;
      HubStore.prototype.backfillFileLinks = origBackfill;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: v1 -> v2 无损迁移（controllers 并入 agents、oauth_grants 移除 actor_kind），新建库无 controllers 表", () => {
  const dir = makeTempDir();
  const freshPath = path.join(dir, "fresh.db");
  const v1Path = path.join(dir, "v1.db");
  try {
    // 1) 新建库结构校验：无 controllers 表，oauth_grants 无 actor_kind
    const fresh = new HubStore(freshPath);
    assert.equal(fresh.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(
      fresh.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'controllers'").get(),
      undefined
    );
    const freshGrantCols = fresh.db.prepare("PRAGMA table_info(oauth_grants)").all().map((c) => c.name);
    assert.equal(freshGrantCols.includes("actor_kind"), false);
    fresh.close();

    // 2) 构造包含 v1 controllers 表与 oauth_grants.actor_kind 的旧库
    const raw = new DatabaseSync(v1Path);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE controllers (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', revoked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '', redirect_uris_json TEXT NOT NULL DEFAULT '[]', grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]', token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none', created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE oauth_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, client_name TEXT NOT NULL DEFAULT '', actor_kind TEXT NOT NULL CHECK (actor_kind IN ('agent', 'controller')), actor_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'mcp', access_token_hash TEXT, access_token_expires_at INTEGER, refresh_token_hash TEXT, refresh_token_expires_at INTEGER, prev_refresh_token_hash TEXT, prev_grace_until INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER);

      INSERT INTO agents (id, kind, name, role, created_at, updated_at) VALUES ('w-v1', 'cloud', 'V1 Worker', 'worker', 1000, 1000);
      INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at) VALUES ('ctl_active', 'Cursor Desktop', NULL, '', NULL, 2000, 2000);
      INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at) VALUES ('ctl_revoked', 'Old Ctl', 'h_old', 'ah_ctl_old...', 2500, 1500, 2500);
      INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES ('cli_1', 'Cursor', '["http://127.0.0.1/cb"]', 2000);
      INSERT INTO oauth_grants (id, client_id, client_name, actor_kind, actor_id, access_token_hash, access_token_expires_at, refresh_token_hash, refresh_token_expires_at, created_at, updated_at)
        VALUES ('oag_ctl', 'cli_1', 'Cursor', 'controller', 'ctl_active', 'acc_ctl', 9999999999999, 'ref_ctl', 9999999999999, 2000, 2000);
      INSERT INTO oauth_grants (id, client_id, client_name, actor_kind, actor_id, access_token_hash, access_token_expires_at, refresh_token_hash, refresh_token_expires_at, created_at, updated_at)
        VALUES ('oag_ag', 'cli_1', 'Cursor', 'agent', 'w-v1', 'acc_ag', 9999999999999, 'ref_ag', 9999999999999, 2100, 2100);
    `);
    raw.close();

    const migrated = new HubStore(v1Path);
    assert.equal(migrated.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(
      migrated.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'controllers'").get(),
      undefined,
      "v2 迁移后应移除 controllers 表"
    );
    const v2GrantCols = migrated.db.prepare("PRAGMA table_info(oauth_grants)").all().map((c) => c.name);
    assert.equal(v2GrantCols.includes("actor_kind"), false, "oauth_grants 应移除 actor_kind 列");

    const activeRow = migrated.getAgent("ctl_active");
    assert.equal(activeRow.kind, "controller");
    assert.equal(activeRow.role, "leader");
    assert.equal(activeRow.enabled, true);
    const revokedRow = migrated.getAgent("ctl_revoked");
    assert.equal(revokedRow.kind, "controller");
    assert.equal(revokedRow.enabled, false);
    assert.equal(revokedRow.metadata.revoked_at, 2500);

    // listAgents() 默认排除控制端，listControllers() 正常列出且保留 revoked 状态
    assert.deepEqual(migrated.listAgents().map((a) => a.id), ["w-v1"]);
    const ctls = migrated.listControllers();
    assert.equal(ctls.length, 2);
    assert.equal(ctls.find((c) => c.id === "ctl_active")?.revoked, false);
    assert.equal(ctls.find((c) => c.id === "ctl_revoked")?.revoked, true);
    assert.equal(ctls.find((c) => c.id === "ctl_revoked")?.revoked_at, 2500);

    // OAuth grants 无损保留且可通过 actorKind 过滤
    assert.equal(migrated.listOAuthGrants({ actorKind: "controller" }).map((g) => g.id).join(","), "oag_ctl");
    assert.equal(migrated.listOAuthGrants({ actorKind: "agent" }).map((g) => g.id).join(","), "oag_ag");
    migrated.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: v2 -> v3 无损迁移（回填 files.task_id -> file_links，删除 5 个内部死列与 idx_files_task）", () => {
  const dir = makeTempDir();
  const v2Path = path.join(dir, "v2.db");
  try {
    const raw = new DatabaseSync(v2Path);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', thinking_level TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, leader_notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE files (id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, owner_node TEXT NOT NULL DEFAULT '', task_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX idx_files_task ON files(task_id);
      CREATE TABLE file_links (file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, context_id TEXT NOT NULL DEFAULT '', message_id INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (file_id, task_id));
      CREATE TABLE playbooks (id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'general', description TEXT NOT NULL DEFAULT '', builtin INTEGER NOT NULL DEFAULT 0, steps_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, schedule_id TEXT, playbook_id TEXT, playbook_name TEXT NOT NULL DEFAULT '', from_node TEXT NOT NULL DEFAULT 'owner', title TEXT NOT NULL DEFAULT '', goal_text TEXT NOT NULL DEFAULT '', attachments_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'running', current_step_index INTEGER NOT NULL DEFAULT 0, steps_json TEXT NOT NULL DEFAULT '[]', step_states_json TEXT NOT NULL DEFAULT '[]', final_summary TEXT NOT NULL DEFAULT '', error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, context_id TEXT NOT NULL, from_node TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', signature TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE schedules (id TEXT NOT NULL, agent_id TEXT NOT NULL, name TEXT NOT NULL, driver TEXT NOT NULL DEFAULT 'edge', cron_expr TEXT NOT NULL DEFAULT '', interval_min INTEGER NOT NULL DEFAULT 60, timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', grace_sec INTEGER, summary TEXT NOT NULL DEFAULT '', task_template_json TEXT NOT NULL DEFAULT '{}', context_mode TEXT NOT NULL DEFAULT 'per_run', pinned_context_id TEXT, overlap_policy TEXT NOT NULL DEFAULT 'skip', misfire_policy TEXT NOT NULL DEFAULT 'fire_once', triggerable INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, last_tick_at INTEGER, last_run_at INTEGER, last_duration_ms INTEGER, last_outcome TEXT, last_task_id TEXT, alerted_missed_at INTEGER, recent_ticks_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL DEFAULT 'owner', updated_by TEXT NOT NULL DEFAULT 'owner', created_at INTEGER, updated_at INTEGER, PRIMARY KEY (agent_id, id));
      CREATE TABLE idempotency (scope TEXT NOT NULL, token_key TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (scope, token_key));
      CREATE TABLE watermarks (actor_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '', redirect_uris_json TEXT NOT NULL DEFAULT '[]', grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]', token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none', created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE oauth_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, client_name TEXT NOT NULL DEFAULT '', actor_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'mcp', access_token_hash TEXT, access_token_expires_at INTEGER, refresh_token_hash TEXT, refresh_token_expires_at INTEGER, prev_refresh_token_hash TEXT, prev_grace_until INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER);

      INSERT INTO agents (id, kind, name, role, scopes_json, active_task_id, created_at, updated_at)
        VALUES ('w-v2', 'cloud', 'V2 Worker', 'worker', '["tasks:read"]', 'tsk_v2', 1000, 1000);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, leader_notified, created_at, updated_at, changed_seq)
        VALUES ('tsk_v2', 'ctx_v2', 'owner', 'w-v2', 'V2 任务', 'hi', 'working', 1, 1000, 1000, 1);
      INSERT INTO files (id, name, mime, size, sha256, owner_node, task_id, created_at, expires_at)
        VALUES ('a0000000000000000000000000000001', 'done.txt', 'text/plain', 2, 'abc', 'owner', 'tsk_v2', 1000, 9999999999999);
      INSERT INTO files (id, name, mime, size, sha256, owner_node, task_id, created_at, expires_at)
        VALUES ('a0000000000000000000000000000002', 'pending.bin', 'application/octet-stream', 10, 'pending', 'owner', 'tsk_v2', 1000, 9999999999999);
    `);
    raw.close();

    const migrated = new HubStore(v2Path);
    assert.equal(migrated.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(CURRENT_SCHEMA_VERSION, 8);

    // 5 个内部死列与 idx_files_task 均已删除
    const cols = (table) => migrated.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    assert.equal(cols("tasks").includes("leader_notified"), false);
    assert.equal(cols("agents").includes("scopes_json"), false);
    assert.equal(cols("agents").includes("active_task_id"), false);
    assert.equal(cols("files").includes("task_id"), false);
    assert.equal(cols("file_links").includes("message_id"), false);
    assert.equal(
      migrated.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_files_task'").get(),
      undefined
    );

    // 历史 files.task_id 无损回填进 file_links，且残留 pending 占位不会误写入 file_links
    assert.deepEqual(migrated.listFileLinkedTasks("a0000000000000000000000000000001").map((t) => t.id), ["tsk_v2"]);
    assert.deepEqual(migrated.listFileLinkedTasks("a0000000000000000000000000000002"), []);

    // 动态活跃任务表由 tasks 表状态推导
    assert.equal(migrated.listActiveTaskIdsByAgent().get("w-v2"), "tsk_v2");
    migrated.close();

    // 再次打开幂等
    const reopened = new HubStore(v2Path);
    assert.equal(reopened.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.deepEqual(reopened.listFileLinkedTasks("a0000000000000000000000000000001").map((t) => t.id), ["tsk_v2"]);
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: v3 -> v4 老库平滑迁移（自动补出 tasks.claim_token 列且幂等）", () => {
  const dir = makeTempDir();
  const v3Path = path.join(dir, "v3.db");
  try {
    const raw = new DatabaseSync(v3Path);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '3');
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', thinking_level TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, claimed_by, claimed_at, created_at, updated_at, changed_seq)
        VALUES ('tsk_v3', 'ctx_v3', 'owner', 'w-v3', 'V3 任务', 'hi', 'working', 'w-v3', 1000, 1000, 1000, 1);
    `);
    raw.close();

    for (let i = 0; i < 2; i++) {
      const store = new HubStore(v3Path);
      assert.equal(store.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
      assert.equal(store.db.prepare("PRAGMA table_info(tasks)").all().some((c) => c.name === "claim_token"), true);
      assert.equal(store.db.prepare("SELECT claim_token FROM tasks WHERE id = ?").get("tsk_v3").claim_token, null);
      assert.equal(store.getTask("tsk_v3").claim_token, undefined);
      assert.equal(store.getTask("tsk_v3").claimed_by, "w-v3");
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: 真实文件老库升级前自动生成 hub.db.bak-v* (0600) 备份，且全新库不生成冗余备份", () => {
  const dir = makeTempDir();
  const freshDb = path.join(dir, "fresh.db");
  const legacyDb = path.join(dir, "hub.db");
  try {
    // 全新空库首次初始化不应产生备份文件
    const sFresh = new HubStore(freshDb);
    sFresh.close();
    assert.equal(
      fs.readdirSync(dir).some((f) => f.startsWith("fresh.db.bak-")),
      false,
      "全新空库首次初始化不应生成 .bak 备份"
    );

    // 模拟已存数据表的 v2 老库
    const raw = new DatabaseSync(legacyDb);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO agents (id, kind, name, role, created_at, updated_at) VALUES ('keep-agent', 'cloud', 'Keep', 'worker', 1000, 1000);
    `);
    raw.close();

    const upgraded = new HubStore(legacyDb);
    assert.equal(upgraded.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    upgraded.close();

    const backups = fs.readdirSync(dir).filter((f) => /^hub\.db\.bak-v2-\d+$/.test(f));
    assert.equal(backups.length, 1, "老库升级前必须生成 1 份 hub.db.bak-v2-<timestamp> 备份");
    const bakPath = path.join(dir, backups[0]);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600, "备份文件权限必须为 0600");
    }
    const bakDb = new DatabaseSync(bakPath);
    const bakAgentCols = bakDb.prepare("PRAGMA table_info(agents)").all().map((c) => c.name);
    assert.equal(bakAgentCols.includes("scopes_json"), true, "备份文件应保留迁移前原始结构");
    bakDb.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HubStore: v2 迁移检测到 controllers 与 agents 主键 ID 冲突时中止迁移并保留原表", () => {
  const dir = makeTempDir();
  const conflictPath = path.join(dir, "conflict.db");
  try {
    const raw = new DatabaseSync(conflictPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE controllers (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', revoked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL DEFAULT '', redirect_uris_json TEXT NOT NULL DEFAULT '[]', grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]', token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none', created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE oauth_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, client_name TEXT NOT NULL DEFAULT '', actor_kind TEXT NOT NULL CHECK (actor_kind IN ('agent', 'controller')), actor_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'mcp', access_token_hash TEXT, access_token_expires_at INTEGER, refresh_token_hash TEXT, refresh_token_expires_at INTEGER, prev_refresh_token_hash TEXT, prev_grace_until INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER);

      INSERT INTO agents (id, kind, name, role, created_at, updated_at) VALUES ('dup-id', 'cloud', 'Existing Agent', 'worker', 1000, 1000);
      INSERT INTO controllers (id, name, token_hash, token_prefix, revoked_at, created_at, updated_at) VALUES ('dup-id', 'Conflicting Controller', NULL, '', NULL, 2000, 2000);
    `);
    raw.close();

    assert.throws(
      () => new HubStore(conflictPath),
      (err) => /dup-id/.test(err.message) && /冲突/.test(err.message)
    );

    const checkDb = new DatabaseSync(conflictPath);
    const hasControllers = Boolean(
      checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'controllers'").get()
    );
    assert.equal(hasControllers, true, "冲突中止后 controllers 表必须原样保留");
    assert.equal(checkDb.prepare("SELECT name FROM controllers WHERE id = 'dup-id'").get()?.name, "Conflicting Controller");
    assert.equal(checkDb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, "1");
    checkDb.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #117 Store 回归: 旧 workers.json 无损同步、忽略 skills、保留 skills_json 列且 serializeAgent 固定输出空数组", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const cols = store.db.prepare("PRAGMA table_info(agents)").all().map((c) => c.name);
    assert.equal(cols.includes("skills_json"), true, "不做表迁移，保留 agents.skills_json 列");

    store.upsertDevice({ id: "mac-old", name: "Old Mac" });

    // 旧版 workers.json 含 skills 与自定义 name/summary/role/approval_policy/tools
    const legacyWorkers = [
      {
        key: "claude",
        name: "My Custom Claude",
        role: "worker",
        platform: "claude-code",
        summary: "专门处理前端构建",
        skills: ["coding", "git"],
        tools: ["bash", "files"],
        approval_policy: "risk",
        command: "/mock/claude -p {prompt}",
      },
    ];
    const discovered = [
      {
        key: "claude",
        name: "Claude Code",
        role: "worker",
        platform: "claude-code",
        summary: "默认说明",
        tools: ["bash", "files", "git", "web"],
        approval_policy: "never",
        command: "/mock/claude -p {prompt}",
      },
    ];
    const merged = mergeDiscoveredWorkers(legacyWorkers, discovered, { force: false });
    assert.equal(merged.workers[0].name, "My Custom Claude");
    assert.equal(merged.workers[0].summary, "专门处理前端构建");
    assert.equal(merged.workers[0].approval_policy, "risk");
    assert.deepEqual(merged.workers[0].tools, ["bash", "files"]);

    const enriched = enrichWorkerSyncEntry(merged.workers[0], { commandError: "" });
    assert.equal(Object.prototype.hasOwnProperty.call(enriched, "skills"), false, "enrichWorkerSyncEntry 不应输出 skills");
    assert.deepEqual(enriched.tools, ["bash", "files"]);

    store.syncDeviceWorkers("mac-old", [enriched]);
    store.updateAgent("mac-old--claude", { note: "保留备注", default_model: "sonnet", enabled: false });

    // 模拟未升级的旧 Daemon 上报含 skills 的条目，断言不触发无效写库/seq 且所有有效字段不变
    const events = [];
    store.setChangeHook((ev) => events.push(ev));
    const seqBefore = store.currentSeq();
    store.syncDeviceWorkers("mac-old", [
      {
        ...enriched,
        skills: ["old-daemon-skill-1", "old-daemon-skill-2"],
      },
    ]);
    assert.equal(store.currentSeq(), seqBefore, "仅上报 skills 变化不应自增 seq");
    assert.equal(events.length, 0, "仅上报 skills 变化不应广播 device.synced");

    const loaded = store.getAgent("mac-old--claude");
    assert.equal(loaded.name, "My Custom Claude");
    assert.equal(loaded.summary, "专门处理前端构建");
    assert.equal(loaded.role, "worker");
    assert.equal(loaded.approval_policy, "never");
    assert.equal(loaded.metadata?.local_approval_policy, "always");
    assert.deepEqual(loaded.tools, ["bash", "files"]);
    assert.equal(loaded.note, "保留备注");
    assert.equal(loaded.default_model, "sonnet");
    assert.equal(loaded.enabled, false);
    assert.deepEqual(loaded.skills, []);

    // 老库已有 skills_json = '["legacy"]' 时，serializeAgent 对外仍固定返回 []
    store.db.prepare("UPDATE agents SET skills_json = ? WHERE id = ?").run('["legacy"]', "mac-old--claude");
    const rawRow = store.db.prepare("SELECT * FROM agents WHERE id = ?").get("mac-old--claude");
    assert.deepEqual(serializeAgent(rawRow).skills, []);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
