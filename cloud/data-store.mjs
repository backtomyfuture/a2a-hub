// 平台级数据生命周期表结构（导出作业、删除作业、防复活墓碑与审计日志）
// 及独立于平台库/备份之外的追加式墓碑账本（JSONL），确保灾备恢复在接流量前先应用撤销与删除。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_TOMBSTONE_FILENAME = "tombstones.jsonl";

const DATA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS export_jobs (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  owner_user_id   TEXT NOT NULL DEFAULT '',
  slug            TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  status          TEXT NOT NULL,
  format          TEXT NOT NULL DEFAULT 'a2a-hub-export-v1.tar.gz',
  cutoff_at       INTEGER,
  size_bytes      INTEGER,
  sha256          TEXT,
  file_count      INTEGER,
  blob_count      INTEGER,
  artifact_path   TEXT,
  staging_dir     TEXT,
  error_code      TEXT,
  error_message   TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  downloaded_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_export_jobs_tenant_status
  ON export_jobs(tenant_id, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_export_jobs_tenant_idem
  ON export_jobs(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key != '';

CREATE INDEX IF NOT EXISTS idx_export_jobs_expires
  ON export_jobs(status, expires_at);

CREATE TABLE IF NOT EXISTS deletion_jobs (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL UNIQUE,
  owner_user_id            TEXT NOT NULL DEFAULT '',
  slug                     TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL,
  primary_storage_purged   INTEGER NOT NULL DEFAULT 0,
  backup_purge_deadline_at INTEGER NOT NULL,
  error_code               TEXT,
  error_message            TEXT,
  requested_at             INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  completed_at             INTEGER
);

CREATE TABLE IF NOT EXISTS deletion_tombstones (
  tenant_id      TEXT PRIMARY KEY,
  slug           TEXT NOT NULL UNIQUE,
  owner_user_id  TEXT NOT NULL DEFAULT '',
  session_epoch  INTEGER NOT NULL DEFAULT 1,
  reason         TEXT NOT NULL DEFAULT 'user_requested',
  deleted_at     INTEGER NOT NULL,
  revoked_before INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS data_audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  actor_id   TEXT NOT NULL DEFAULT '',
  action     TEXT NOT NULL,
  outcome    TEXT NOT NULL DEFAULT 'ok',
  detail     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_data_audit_tenant
  ON data_audit_log(tenant_id, created_at DESC);
`;

export function ensureDataTables(db) {
  if (!db || typeof db.exec !== "function") {
    throw new Error("缺少有效的平台 SQLite DatabaseSync 实例");
  }
  db.exec(DATA_SCHEMA_SQL);
}

export function tableExists(db, tableName) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(String(tableName));
  return Boolean(row);
}

export function tableColumnInfo(db, tableName) {
  const safeName = String(tableName).replace(/[^A-Za-z0-9_]/g, "");
  if (!safeName || !tableExists(db, safeName)) return new Map();
  const rows = db.prepare(`PRAGMA table_info(${safeName})`).all();
  const map = new Map();
  for (const r of rows) {
    map.set(String(r.name), {
      name: String(r.name),
      type: String(r.type || ""),
      notnull: Number(r.notnull || 0) === 1,
      dflt: r.dflt_value,
      pk: Number(r.pk || 0),
    });
  }
  return map;
}

export function recordDataAudit(db, { tenantId, actorId = "", action, outcome = "ok", detail = "", now = Date.now() }) {
  ensureDataTables(db);
  db.prepare(`
    INSERT INTO data_audit_log (tenant_id, actor_id, action, outcome, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    String(tenantId || ""),
    String(actorId || ""),
    String(action || ""),
    String(outcome || "ok"),
    String(detail || "").slice(0, 500),
    Math.trunc(Number(now) || Date.now())
  );
}

export function runPlatformTx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export function resolveTombstoneLedgerPath(tombstonePathOrDir) {
  if (!tombstonePathOrDir) return "";
  const resolved = path.resolve(String(tombstonePathOrDir));
  if (resolved.endsWith(".jsonl")) return resolved;
  return path.join(resolved, DEFAULT_TOMBSTONE_FILENAME);
}

// 将删除或撤权记录以追加方式写入独立账本并 fsync，确保即使主库丢失且需从旧灾备还原时，已删租户也绝不复活。
export function appendTombstoneRecord(tombstonePathOrDir, record) {
  const ledgerPath = resolveTombstoneLedgerPath(tombstonePathOrDir);
  if (!ledgerPath) {
    throw new Error("缺少独立墓碑账本路径");
  }
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const entry = {
    v: 1,
    id: record.id || `tmb_${crypto.randomBytes(12).toString("hex")}`,
    type: String(record.type || "tenant_deleted"),
    tenant_id: String(record.tenant_id || ""),
    slug: String(record.slug || ""),
    owner_user_id: String(record.owner_user_id || ""),
    session_epoch: Math.max(1, Math.trunc(Number(record.session_epoch) || 1)),
    revoked_before: Math.trunc(Number(record.revoked_before) || Date.now()),
    deleted_at: record.deleted_at != null ? Math.trunc(Number(record.deleted_at)) : null,
    revoke_oauth: Boolean(record.revoke_oauth),
    reason: String(record.reason || "user_requested"),
    recorded_at: Math.trunc(Number(record.recorded_at) || Date.now()),
  };
  if (!entry.tenant_id) {
    throw new Error("墓碑记录缺少 tenant_id");
  }
  const line = `${JSON.stringify(entry)}\n`;
  const fd = fs.openSync(ledgerPath, "a", 0o600);
  try {
    fs.writeSync(fd, line, null, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(ledgerPath, 0o600);
  } catch {}
  return { ledgerPath, entry };
}

export function readTombstoneLedger(tombstonePathOrDir, { required = false } = {}) {
  const ledgerPath = resolveTombstoneLedgerPath(tombstonePathOrDir);
  if (!ledgerPath || !fs.existsSync(ledgerPath)) {
    if (required) {
      const err = new Error(`独立删除与撤权账本不存在: ${ledgerPath || "(未指定)"}`);
      err.code = "tombstone_ledger_missing";
      throw err;
    }
    return [];
  }
  const lst = fs.lstatSync(ledgerPath);
  if (!lst.isFile() || lst.isSymbolicLink()) {
    const err = new Error(`独立墓碑账本不是合法常规文件: ${ledgerPath}`);
    err.code = "tombstone_ledger_invalid";
    throw err;
  }
  const raw = fs.readFileSync(ledgerPath, "utf8");
  const records = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      const err = new Error(`独立墓碑账本第 ${i + 1} 行 JSON 损坏，已中止恢复以防复活已删用户`);
      err.code = "tombstone_ledger_corrupted";
      throw err;
    }
    if (!parsed || typeof parsed !== "object" || !parsed.tenant_id || !parsed.type) {
      const err = new Error(`独立墓碑账本第 ${i + 1} 行缺少必填字段`);
      err.code = "tombstone_ledger_corrupted";
      throw err;
    }
    records.push(parsed);
  }
  return records;
}

// 将删除或冻结态同步回平台 tenants 与 tenant_wake_index 表（若存在），动态适配 owner_user_id 可空性。
export function applyTenantStateToPlatformDb(db, { tenantId, slug = "", state, sessionEpoch, clearOwner = false, now = Date.now() }) {
  if (!tableExists(db, "tenants")) return false;
  const cols = tableColumnInfo(db, "tenants");
  const existing = db.prepare("SELECT * FROM tenants WHERE id = ?").get(String(tenantId));
  const ts = Math.trunc(Number(now) || Date.now());
  const nextEpoch = Math.max(
    1,
    Math.trunc(Number(sessionEpoch) || 1),
    existing && cols.has("session_epoch") ? Math.trunc(Number(existing.session_epoch) || 0) : 0
  );

  if (existing) {
    const sets = [];
    const args = [];
    if (cols.has("state")) {
      sets.push("state = ?");
      args.push(String(state));
    }
    if (cols.has("session_epoch")) {
      sets.push("session_epoch = ?");
      args.push(nextEpoch);
    }
    if (clearOwner && cols.has("owner_user_id")) {
      const colMeta = cols.get("owner_user_id");
      sets.push("owner_user_id = ?");
      // 保留不可复用 slug 标记的同时清除身份关联；若原表声明 NOT NULL 则写入不可登录的墓碑占位符
      args.push(colMeta?.notnull ? `deleted:${String(tenantId)}` : null);
    }
    if (state === "deleted" && cols.has("deleted_at")) {
      sets.push("deleted_at = COALESCE(deleted_at, ?)");
      args.push(ts);
    }
    if (cols.has("updated_at")) {
      sets.push("updated_at = ?");
      args.push(ts);
    }
    if (sets.length > 0) {
      args.push(String(tenantId));
      db.prepare(`UPDATE tenants SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    }
  } else if (state === "deleted" && slug && cols.has("id") && cols.has("slug") && cols.has("state")) {
    // 若灾备早于某租户开户+删除，补写已删除占位行以确保 slug 永久不可复用
    const insertCols = ["id", "slug", "state"];
    const insertVals = [String(tenantId), String(slug), "deleted"];
    if (cols.has("owner_user_id")) {
      const colMeta = cols.get("owner_user_id");
      insertCols.push("owner_user_id");
      insertVals.push(colMeta?.notnull ? `deleted:${String(tenantId)}` : null);
    }
    if (cols.has("session_epoch")) {
      insertCols.push("session_epoch");
      insertVals.push(nextEpoch);
    }
    if (cols.has("created_at")) {
      insertCols.push("created_at");
      insertVals.push(ts);
    }
    if (cols.has("updated_at")) {
      insertCols.push("updated_at");
      insertVals.push(ts);
    }
    if (cols.has("deleted_at")) {
      insertCols.push("deleted_at");
      insertVals.push(ts);
    }
    const placeholders = insertCols.map(() => "?").join(", ");
    db.prepare(`INSERT OR IGNORE INTO tenants (${insertCols.join(", ")}) VALUES (${placeholders})`).run(...insertVals);
  }

  if (state === "deleting" || state === "deleted") {
    if (tableExists(db, "tenant_wake_index")) {
      db.prepare("DELETE FROM tenant_wake_index WHERE tenant_id = ?").run(String(tenantId));
    }
    if (tableExists(db, "tenant_sessions")) {
      db.prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ? AND revoked_at IS NULL").run(
        ts,
        String(tenantId)
      );
    }
    if (tableExists(db, "cloud_sso_tickets")) {
      db.prepare("DELETE FROM cloud_sso_tickets WHERE tenant_id = ?").run(String(tenantId));
    }
    if (tableExists(db, "cloud_continuations")) {
      db.prepare("DELETE FROM cloud_continuations WHERE tenant_id = ?").run(String(tenantId));
    }
  }
  return true;
}
