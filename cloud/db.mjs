// 云端平台 SQLite 存储与版本化迁移（Node 内置 node:sqlite DatabaseSync）。
// 仅保存 Better Auth 账号/会话表与最小平台控制面表，不汇集租户任务正文或附件内容。
// 注意：tenant_wake_index 由 cloud/tenant-pool.mjs 管理，本模块不重复定义或篡改。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PLATFORM_SCHEMA_VERSION = 1;
export const PLATFORM_SECRET_FILE = "platform.secret";

const PLATFORM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  owner_user_id TEXT UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('provisioning', 'active', 'suspended', 'deleting', 'deleted')),
  session_epoch INTEGER NOT NULL DEFAULT 1,
  policy_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tenants_state ON tenants(state);

CREATE TABLE IF NOT EXISTS tenant_sessions (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  session_epoch INTEGER NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tenant_sessions_tenant ON tenant_sessions(tenant_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_tenant_sessions_expires ON tenant_sessions(expires_at);

CREATE TABLE IF NOT EXISTS cloud_sso_tickets (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  portal_origin TEXT NOT NULL,
  tenant_origin TEXT NOT NULL,
  nonce_hash TEXT NOT NULL,
  session_epoch INTEGER NOT NULL,
  continuation_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sso_tickets_expires ON cloud_sso_tickets(expires_at);
CREATE INDEX IF NOT EXISTS idx_sso_tickets_tenant ON cloud_sso_tickets(tenant_id);

CREATE TABLE IF NOT EXISTS cloud_continuations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  nonce_hash TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('home', 'oauth_authorize', 'pair')),
  target_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_continuations_expires ON cloud_continuations(expires_at);

CREATE TABLE IF NOT EXISTS cloud_portal_reauth (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  reauth_at INTEGER NOT NULL,
  method TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_email_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  day_key TEXT NOT NULL,
  is_existing_user INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_sends_day ON cloud_email_sends(day_key, is_existing_user);
CREATE INDEX IF NOT EXISTS idx_email_sends_email ON cloud_email_sends(email_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_ip ON cloud_email_sends(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS cloud_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant ON cloud_audit_logs(tenant_id, created_at);
`;

function assertNoSymlinkPath(targetPath) {
  if (!targetPath || targetPath === ":memory:") return;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      const err = new Error(`Refusing symlink path: ${targetPath}`);
      err.code = "symlink_forbidden";
      throw err;
    }
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

export function ensureSecureDir(dirPath) {
  assertNoSymlinkPath(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  assertNoSymlinkPath(dirPath);
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {}
  return dirPath;
}

export function loadOrCreatePlatformSecret(dataDir) {
  ensureSecureDir(dataDir);
  const filePath = path.join(dataDir, PLATFORM_SECRET_FILE);
  assertNoSymlinkPath(filePath);
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw.length >= 32) {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {}
      return raw;
    }
  }
  const secret = crypto.randomBytes(32).toString("hex");
  const tmpPath = path.join(dataDir, `.${PLATFORM_SECRET_FILE}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmpPath, `${secret}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
  return secret;
}

export function withImmediateTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export function applyPlatformMigrations(db) {
  withImmediateTransaction(db, () => {
    db.exec(PLATFORM_SCHEMA_SQL);
    const row = db.prepare("SELECT value FROM cloud_meta WHERE key = 'platform_schema_version'").get();
    const cur = row ? Number(row.value) : 0;
    if (cur < PLATFORM_SCHEMA_VERSION) {
      db.prepare(
        "INSERT INTO cloud_meta (key, value) VALUES ('platform_schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(String(PLATFORM_SCHEMA_VERSION));
    }
  });
}

export function openPlatformDb(dbPath) {
  const isMemory = !dbPath || dbPath === ":memory:";
  if (!isMemory) {
    ensureSecureDir(path.dirname(dbPath));
    assertNoSymlinkPath(dbPath);
  }
  const db = new DatabaseSync(isMemory ? ":memory:" : dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  applyPlatformMigrations(db);
  if (!isMemory) {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {}
  }
  return db;
}

export function recordAuditLog(db, { tenantId = null, actorUserId = null, action, outcome = "ok", detail = {}, now = Date.now() }) {
  if (!db || !action) return;
  try {
    db.prepare(
      "INSERT INTO cloud_audit_logs (tenant_id, actor_user_id, action, outcome, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      tenantId ? String(tenantId) : null,
      actorUserId ? String(actorUserId) : null,
      String(action),
      String(outcome),
      JSON.stringify(detail || {}),
      Math.trunc(now)
    );
  } catch {}
}
