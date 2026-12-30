// 租户登记、幂等与崩溃可恢复开户、隔离磁盘目录与生命周期管理（PR 05）。
// 约束：
// 1. 稳定随机 slug（3-30 位小写字母数字与内部连字符），保留平台名称，删除后永不复用。
// 2. 用不可变随机 tenant.id 定位磁盘 <tenantsDir>/<id>/，拒绝软链与越界路径，目录 0700、秘密 0600。
// 3. 同一已验证用户 ID 并发开户幂等，仅产生一户；同盘临时目录建库、写独立密钥、校验后原子 rename 再标 active。
// 4. 已有 active 户缺失目录、hub.db 或 server.secret 时严禁自动重建空库。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadOrCreateServerSecret, SERVER_SECRET_FILE } from "../src/core/server-secret.mjs";
import { HubStore } from "../src/store/db.mjs";
import { ensureSecureDir, recordAuditLog, withImmediateTransaction } from "./db.mjs";
import {
  assertSafeChildPath,
  isReservedSlug,
  isValidTenantSlug,
  normalizeHostValue,
} from "./security.mjs";

const TENANT_ID_RE = /^tn_[a-f0-9]{24}$/;
const SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function isValidTenantId(id) {
  return typeof id === "string" && TENANT_ID_RE.test(id);
}

export function generateTenantId() {
  return `tn_${crypto.randomBytes(12).toString("hex")}`;
}

export function generateCandidateSlug() {
  const bytes = crypto.randomBytes(10);
  let tail = "";
  for (let i = 0; i < 10; i++) {
    tail += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  }
  return `u-${tail}`;
}

function parseTenantRow(row) {
  if (!row) return null;
  let policy = {};
  try {
    policy = JSON.parse(row.policy_json || "{}");
  } catch {
    policy = {};
  }
  return {
    id: row.id,
    slug: row.slug,
    owner_user_id: row.owner_user_id ?? null,
    state: row.state,
    session_epoch: Number(row.session_epoch || 1),
    policy,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    deleted_at: row.deleted_at !== null && row.deleted_at !== undefined ? Number(row.deleted_at) : null,
  };
}

function assertFileNoSymlinkAndNonEmpty(filePath) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
    return false;
  }
  return true;
}

export class TenantRegistry {
  constructor({
    db,
    tenantsDir,
    tenantBaseDomain,
    protocol = "https",
    maxTenants = 50,
    signupEnabled = true,
    capacityRetryAfterSec = 300,
    now = () => Date.now(),
    onProvisionStage = null,
    logger = console,
  } = {}) {
    if (!db) throw new Error("TenantRegistry requires db");
    if (!tenantsDir) throw new Error("TenantRegistry requires tenantsDir");
    this.db = db;
    this.tenantsDir = ensureSecureDir(path.resolve(tenantsDir));
    const parsedBase = normalizeHostValue(tenantBaseDomain || "hub.localhost");
    if (!parsedBase) throw new Error(`Invalid tenantBaseDomain: ${tenantBaseDomain}`);
    this.tenantBaseDomain = parsedBase.host;
    this.protocol = protocol === "http" ? "http" : "https";
    this.maxTenants = Math.max(0, Math.trunc(Number(maxTenants ?? 50)));
    this.signupEnabled = signupEnabled !== false;
    this.capacityRetryAfterSec = Math.max(5, Math.trunc(Number(capacityRetryAfterSec ?? 300)));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.onProvisionStage = typeof onProvisionStage === "function" ? onProvisionStage : null;
    this.logger = logger;
    this._inflightByUser = new Map();
  }

  tenantHostFor(tenant) {
    const slug = typeof tenant === "string" ? tenant : tenant?.slug;
    if (!isValidTenantSlug(slug) || isReservedSlug(slug)) {
      const err = new Error("Invalid tenant slug");
      err.code = "invalid_tenant_slug";
      throw err;
    }
    return `${slug}.${this.tenantBaseDomain}`;
  }

  tenantOriginFor(tenant) {
    return `${this.protocol}://${this.tenantHostFor(tenant)}`;
  }

  configDirFor(tenant) {
    const id = typeof tenant === "string" ? tenant : tenant?.id;
    if (!isValidTenantId(id)) {
      const err = new Error("Invalid tenant id");
      err.code = "invalid_tenant_id";
      throw err;
    }
    return assertSafeChildPath(this.tenantsDir, id);
  }

  getTenantById(id) {
    if (!isValidTenantId(id)) return null;
    const row = this.db.prepare("SELECT * FROM tenants WHERE id = ?").get(id);
    return parseTenantRow(row);
  }

  getTenantBySlug(slug) {
    const norm = String(slug || "").trim().toLowerCase();
    if (!isValidTenantSlug(norm) || isReservedSlug(norm)) return null;
    const row = this.db.prepare("SELECT * FROM tenants WHERE slug = ?").get(norm);
    return parseTenantRow(row);
  }

  getTenantByOwner(ownerUserId) {
    const uid = String(ownerUserId || "").trim();
    if (!uid) return null;
    const row = this.db.prepare("SELECT * FROM tenants WHERE owner_user_id = ?").get(uid);
    return parseTenantRow(row);
  }

  countOccupiedTenants() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM tenants WHERE state IN ('provisioning', 'active', 'suspended')")
      .get();
    return Number(row?.cnt || 0);
  }

  verifyTenantStorage(tenant) {
    let dir;
    try {
      dir = this.configDirFor(tenant);
    } catch (err) {
      return { ok: false, reason: err?.code || "invalid_tenant_path" };
    }
    try {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, reason: "tenant_dir_invalid" };
      }
    } catch {
      return { ok: false, reason: "tenant_dir_missing" };
    }

    const secretPath = path.join(dir, SERVER_SECRET_FILE);
    const dbPath = path.join(dir, "hub.db");
    try {
      if (!assertFileNoSymlinkAndNonEmpty(secretPath)) {
        return { ok: false, reason: "server_secret_missing" };
      }
    } catch {
      return { ok: false, reason: "server_secret_missing" };
    }
    try {
      if (!assertFileNoSymlinkAndNonEmpty(dbPath)) {
        return { ok: false, reason: "tenant_db_missing" };
      }
    } catch {
      return { ok: false, reason: "tenant_db_missing" };
    }
    return { ok: true, dir };
  }

  _allocateUniqueSlugInTx() {
    for (let i = 0; i < 64; i++) {
      const slug = generateCandidateSlug();
      if (!isValidTenantSlug(slug) || isReservedSlug(slug)) continue;
      const exists = this.db.prepare("SELECT 1 FROM tenants WHERE slug = ?").get(slug);
      if (!exists) return slug;
    }
    const err = new Error("Failed to allocate unique tenant slug");
    err.status = 500;
    err.code = "slug_allocation_failed";
    throw err;
  }

  _initializeStagingDir(tenant, stagingDir) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    fs.mkdirSync(stagingDir, { mode: 0o700 });
    try {
      fs.chmodSync(stagingDir, 0o700);
    } catch {}
    this.onProvisionStage?.("before_init_db", { tenant, stagingDir });

    loadOrCreateServerSecret(stagingDir);
    this.onProvisionStage?.("after_secret", { tenant, stagingDir });

    const dbPath = path.join(stagingDir, "hub.db");
    const store = new HubStore(dbPath);
    try {
      // 校验核心 schema 已就绪且不自动生成静态机主口令文件 app.env。
      store.stmt("SELECT value FROM meta WHERE key = 'schema_version'").get();
    } finally {
      store.close();
    }
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {}
    this.onProvisionStage?.("after_db", { tenant, stagingDir });

    const secretPath = path.join(stagingDir, SERVER_SECRET_FILE);
    if (!assertFileNoSymlinkAndNonEmpty(secretPath) || !assertFileNoSymlinkAndNonEmpty(dbPath)) {
      const err = new Error("Staged tenant storage verification failed");
      err.status = 500;
      err.code = "staging_verify_failed";
      throw err;
    }
  }

  async provisionForUser(ownerUserId, { policy = {} } = {}) {
    const uid = String(ownerUserId || "").trim();
    if (!uid) {
      const err = new Error("Missing verified user id");
      err.status = 400;
      err.code = "missing_user_id";
      throw err;
    }

    const existingPromise = this._inflightByUser.get(uid);
    if (existingPromise) return existingPromise;

    const task = this._provisionForUserImpl(uid, { policy }).finally(() => {
      if (this._inflightByUser.get(uid) === task) {
        this._inflightByUser.delete(uid);
      }
    });
    this._inflightByUser.set(uid, task);
    return task;
  }

  async _provisionForUserImpl(uid, { policy = {} } = {}) {
    const nowMs = this.now();
    // 第 1 阶段：平台事务查重、容量校验并占位
    const claim = withImmediateTransaction(this.db, () => {
      const existing = this.getTenantByOwner(uid);
      if (existing) {
        return { kind: "existing", tenant: existing };
      }
      if (!this.signupEnabled) {
        return { kind: "signup_disabled" };
      }
      const occupied = this.countOccupiedTenants();
      if (occupied >= this.maxTenants) {
        return { kind: "capacity_full", occupied };
      }
      const id = generateTenantId();
      const slug = this._allocateUniqueSlugInTx();
      this.db
        .prepare(
          `INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, policy_json, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, 'provisioning', 1, ?, ?, ?, NULL)`
        )
        .run(id, slug, uid, JSON.stringify(policy || {}), nowMs, nowMs);
      recordAuditLog(this.db, {
        tenantId: id,
        actorUserId: uid,
        action: "tenant.provision_started",
        outcome: "ok",
        detail: { slug },
        now: nowMs,
      });
      return {
        kind: "created",
        tenant: this.getTenantById(id),
      };
    });

    if (claim.kind === "signup_disabled") {
      recordAuditLog(this.db, {
        actorUserId: uid,
        action: "tenant.provision_rejected",
        outcome: "signup_disabled",
        detail: {},
        now: nowMs,
      });
      return {
        ok: false,
        status: "signup_disabled",
      };
    }

    if (claim.kind === "capacity_full") {
      recordAuditLog(this.db, {
        actorUserId: uid,
        action: "tenant.provision_rejected",
        outcome: "capacity_full",
        detail: { occupied: claim.occupied, maxTenants: this.maxTenants },
        now: nowMs,
      });
      return {
        ok: false,
        status: "capacity_full",
        retryAfterSec: this.capacityRetryAfterSec,
      };
    }

    const tenant = claim.tenant;

    if (tenant.state === "active") {
      // 严禁对已有 active 租户缺失目录/密钥时自动重建空库。
      const check = this.verifyTenantStorage(tenant);
      if (!check.ok) {
        recordAuditLog(this.db, {
          tenantId: tenant.id,
          actorUserId: uid,
          action: "tenant.storage_integrity_failed",
          outcome: "error",
          detail: { reason: check.reason },
          now: this.now(),
        });
        const err = new Error(`Tenant storage missing or corrupted: ${check.reason}`);
        err.status = 503;
        err.code = "tenant_storage_corrupted";
        err.reason = check.reason;
        throw err;
      }
      return {
        ok: true,
        created: false,
        tenant,
        origin: this.tenantOriginFor(tenant),
      };
    }

    if (tenant.state === "suspended") {
      const err = new Error("Tenant is suspended");
      err.status = 403;
      err.code = "tenant_suspended";
      throw err;
    }

    if (tenant.state === "deleting" || tenant.state === "deleted") {
      const err = new Error("Tenant is being deleted");
      err.status = 410;
      err.code = "tenant_deleting";
      throw err;
    }

    // 第 2 阶段：落盘（可中断续做）
    const finalDir = this.configDirFor(tenant);
    const stagingName = `.staging-${tenant.id}`;
    const stagingDir = assertSafeChildPath(this.tenantsDir, stagingName);

    const existingStorage = this.verifyTenantStorage(tenant);
    if (!existingStorage.ok) {
      // 若最终目录已存在但不完整，不可盲目覆盖，需人工核查；若不存在则走临时目录原子改名。
      if (fs.existsSync(finalDir)) {
        const err = new Error(`Incomplete tenant directory exists for provisioning tenant: ${existingStorage.reason}`);
        err.status = 503;
        err.code = "tenant_storage_corrupted";
        throw err;
      }
      try {
        this._initializeStagingDir(tenant, stagingDir);
        this.onProvisionStage?.("before_rename", { tenant, stagingDir, finalDir });
        fs.renameSync(stagingDir, finalDir);
        try {
          fs.chmodSync(finalDir, 0o700);
        } catch {}
        this.onProvisionStage?.("after_rename", { tenant, finalDir });
      } catch (err) {
        // 中断时清理半成品 staging 目录，保留 tenants.state='provisioning' 供下次续做
        if (!err?.keepStagingForTest) {
          try {
            fs.rmSync(stagingDir, { recursive: true, force: true });
          } catch {}
        }
        throw err;
      }
    }

    // 第 3 阶段：校验最终目录后在平台事务内标记 active
    const finalCheck = this.verifyTenantStorage(tenant);
    if (!finalCheck.ok) {
      const err = new Error(`Final tenant storage invalid: ${finalCheck.reason}`);
      err.status = 503;
      err.code = "tenant_storage_corrupted";
      throw err;
    }

    const activeTenant = withImmediateTransaction(this.db, () => {
      const ts = this.now();
      this.db
        .prepare("UPDATE tenants SET state = 'active', updated_at = ? WHERE id = ? AND state = 'provisioning'")
        .run(ts, tenant.id);
      recordAuditLog(this.db, {
        tenantId: tenant.id,
        actorUserId: uid,
        action: "tenant.provisioned",
        outcome: "ok",
        detail: { slug: tenant.slug },
        now: ts,
      });
      return this.getTenantById(tenant.id);
    });

    return {
      ok: true,
      created: claim.kind === "created",
      tenant: activeTenant,
      origin: this.tenantOriginFor(activeTenant),
    };
  }

  bumpSessionEpoch(tenantId, { actorUserId = null, reason = "epoch_bump" } = {}) {
    const ts = this.now();
    return withImmediateTransaction(this.db, () => {
      const res = this.db
        .prepare("UPDATE tenants SET session_epoch = session_epoch + 1, updated_at = ? WHERE id = ?")
        .run(ts, tenantId);
      if (!res.changes) return null;
      this.db
        .prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      this.db
        .prepare("UPDATE cloud_sso_tickets SET consumed_at = COALESCE(consumed_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      recordAuditLog(this.db, {
        tenantId,
        actorUserId,
        action: "tenant.session_epoch_bumped",
        outcome: "ok",
        detail: { reason },
        now: ts,
      });
      return this.getTenantById(tenantId);
    });
  }

  async suspendTenant(tenantId, { actorUserId = null, reason = "suspended", pool = null } = {}) {
    const ts = this.now();
    const updated = withImmediateTransaction(this.db, () => {
      const cur = this.getTenantById(tenantId);
      if (!cur) return null;
      if (cur.state === "deleting" || cur.state === "deleted") {
        const err = new Error("Cannot suspend deleting or deleted tenant");
        err.status = 409;
        err.code = "invalid_tenant_state";
        throw err;
      }
      this.db
        .prepare("UPDATE tenants SET state = 'suspended', session_epoch = session_epoch + 1, updated_at = ? WHERE id = ?")
        .run(ts, tenantId);
      this.db
        .prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      this.db
        .prepare("UPDATE cloud_sso_tickets SET consumed_at = COALESCE(consumed_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      recordAuditLog(this.db, {
        tenantId,
        actorUserId,
        action: "tenant.suspended",
        outcome: "ok",
        detail: { reason },
        now: ts,
      });
      return this.getTenantById(tenantId);
    });
    if (updated && pool && typeof pool.suspend === "function") {
      await pool.suspend(updated.id);
    }
    return updated;
  }

  reactivateTenant(tenantId, { actorUserId = null } = {}) {
    const ts = this.now();
    return withImmediateTransaction(this.db, () => {
      const cur = this.getTenantById(tenantId);
      if (!cur) return null;
      if (cur.state !== "suspended") {
        const err = new Error("Only suspended tenants can be reactivated");
        err.status = 409;
        err.code = "invalid_tenant_state";
        throw err;
      }
      this.db.prepare("UPDATE tenants SET state = 'active', updated_at = ? WHERE id = ? AND state = 'suspended'").run(ts, tenantId);
      recordAuditLog(this.db, {
        tenantId,
        actorUserId,
        action: "tenant.reactivated",
        outcome: "ok",
        detail: {},
        now: ts,
      });
      return this.getTenantById(tenantId);
    });
  }

  async markDeleting(tenantId, { actorUserId = null, pool = null } = {}) {
    const ts = this.now();
    const updated = withImmediateTransaction(this.db, () => {
      const cur = this.getTenantById(tenantId);
      if (!cur) return null;
      if (cur.state === "deleted") return cur;
      this.db
        .prepare("UPDATE tenants SET state = 'deleting', session_epoch = session_epoch + 1, updated_at = ? WHERE id = ?")
        .run(ts, tenantId);
      this.db
        .prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      this.db
        .prepare("UPDATE cloud_sso_tickets SET consumed_at = COALESCE(consumed_at, ?) WHERE tenant_id = ?")
        .run(ts, tenantId);
      recordAuditLog(this.db, {
        tenantId,
        actorUserId,
        action: "tenant.deleting",
        outcome: "ok",
        detail: {},
        now: ts,
      });
      return this.getTenantById(tenantId);
    });
    if (updated && pool && typeof pool.suspend === "function") {
      await pool.suspend(updated.id);
    }
    return updated;
  }

  // 删除完成后解绑 owner_user_id，保留 slug 记录确保删除后永不复用。
  finalizeDeleted(tenantId, { actorUserId = null } = {}) {
    const ts = this.now();
    return withImmediateTransaction(this.db, () => {
      const cur = this.getTenantById(tenantId);
      if (!cur) return null;
      this.db
        .prepare(
          "UPDATE tenants SET state = 'deleted', owner_user_id = NULL, session_epoch = session_epoch + 1, updated_at = ?, deleted_at = ? WHERE id = ?"
        )
        .run(ts, ts, tenantId);
      recordAuditLog(this.db, {
        tenantId,
        actorUserId,
        action: "tenant.deleted",
        outcome: "ok",
        detail: { slug: cur.slug },
        now: ts,
      });
      return this.getTenantById(tenantId);
    });
  }
}
