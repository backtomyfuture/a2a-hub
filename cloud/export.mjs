// 云端单户迁出（一致性快照、凭据清理、流式打包、受控单次下载）与租户删除（冻结撤权、防复活墓碑、主存清理）。
// 仅依赖 Node >= 24 内置模块与主仓既有纯核心/存储常量，零外部运行时依赖。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { DAEMON_VERSION } from "../src/core/config.mjs";
import { extractSecretParamKeys } from "../src/core/http-check.mjs";
import { FILE_ID_RE } from "../src/store/files.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/store/schema.mjs";
import {
  appendTombstoneRecord,
  applyTenantStateToPlatformDb,
  ensureDataTables,
  recordDataAudit,
  resolveTombstoneLedgerPath,
  runPlatformTx,
} from "./data-store.mjs";
import { extractTarGzArchive, sha256File, writeTarGzArchive } from "./tar-gz.mjs";

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_FORMAT_NAME = "a2a-hub-export-v1.tar.gz";
export const DEFAULT_EXPORT_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_BACKUP_RETENTION_DAYS = 30;
export const DEFAULT_MIN_FREE_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024); // 1.5 GiB
export const DEFAULT_MAX_CONCURRENT_EXPORTS_PER_TENANT = 1;
export const DEFAULT_MAX_CONCURRENT_EXPORTS_GLOBAL = 2;
export const DEFAULT_MAX_READY_EXPORTS_PER_TENANT = 2;
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024;
export const WORKFLOW_PROTECTED_FILE_GRACE_MS = 30 * 24 * 3600 * 1000;

const ALLOWED_META_KEYS = new Set(["schema_version", "seq"]);
const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|auth|authorization|cookie|credential|cred|private[_-]?key|bearer|webhook[_-]?secret|webhook[_-]?url|bark[_-]?url|bot[_-]?token|token[_-]?salt|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?key|dsn|signature|approval[_-]?link|approval[_-]?token)(?:$|[_-])/i;
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|private-token|x-token|x-secret|x-webhook-secret|x-a2a-signature)$/i;
const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|access_token|refresh_token|api_key|apikey|key|secret|auth|sig|signature|password|passwd|code|session|jwt|bearer)$/i;
const SECRET_PLACEHOLDER_ONLY_RE =
  /^(?:Bearer\s+|Basic\s+|Token\s+|ApiKey\s+)?\{\s*secret:params\.[A-Za-z0-9_.-]+\s*\}$/i;
const LITERAL_SECRET_VALUE_RE =
  /(?:^|\b)(?:ah_(?:oa|hk|tok|dev|ag|ow|own)_[A-Za-z0-9._-]{6,}|whsec_[A-Za-z0-9+/=]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}=*)/i;

const ACTIVE_EXPORT_STATUSES = new Set(["queued", "running"]);
const TERMINAL_TASK_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const ACTIVE_WORKFLOW_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);
const ACTIVE_COORDINATOR_STATUSES = new Set(["running", "waiting_subtasks"]);

// 追踪进程内在途异步导出、下载与删除作业，用于取消、防重复以及测试/停机时确定性排空。
const _inFlightExports = new Map(); // jobId -> { tenantId, controller, promise }
const _inFlightDownloads = new Map(); // jobId -> { tenantId, abort, promise }
const _inFlightDeletions = new Map(); // tenantId -> { jobId, promise }

export async function waitForPendingDataJobs(tenantId = null) {
  const waits = [];
  for (const entry of _inFlightExports.values()) {
    if (!tenantId || entry.tenantId === String(tenantId)) {
      waits.push(entry.promise.catch(() => {}));
    }
  }
  for (const [tid, entry] of _inFlightDeletions.entries()) {
    if (!tenantId || tid === String(tenantId)) {
      waits.push(entry.promise.catch(() => {}));
    }
  }
  if (waits.length > 0) {
    await Promise.all(waits);
  }
}

export function cancelPendingExportJobs(tenantId) {
  const tid = String(tenantId || "");
  let canceled = 0;
  for (const entry of _inFlightExports.values()) {
    if (entry.tenantId === tid) {
      try {
        entry.controller.abort();
      } catch {}
      canceled += 1;
    }
  }
  return canceled;
}

export function cancelPendingDownloadJobs(tenantId) {
  const tid = String(tenantId || "");
  let canceled = 0;
  for (const entry of _inFlightDownloads.values()) {
    if (entry.tenantId === tid) {
      try {
        entry.abort?.();
      } catch {}
      canceled += 1;
    }
  }
  return canceled;
}

function sqlQuoteLiteral(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function safeSlugForFilename(slug) {
  const s = String(slug || "tenant")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || "tenant";
}

function assertSafeTenantDir(configDir) {
  if (!configDir || typeof configDir !== "string") {
    throw new Error("缺少有效的租户目录 configDir");
  }
  const resolved = path.resolve(configDir);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  if (resolved === root || resolved === home) {
    throw new Error(`拒绝操作受保护的系统目录: ${resolved}`);
  }
  if (fs.existsSync(resolved)) {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`租户目录不能是符号链接或非目录: ${resolved}`);
    }
  }
  return resolved;
}

function defaultExportsDir(configDir) {
  const resolved = assertSafeTenantDir(configDir);
  return path.join(path.dirname(resolved), ".exports");
}

function defaultTombstoneDir(configDir) {
  const resolved = assertSafeTenantDir(configDir);
  return path.join(path.dirname(resolved), ".tombstones");
}

function checkAvailableDiskSpace(targetDir, minFreeBytes, getAvailableBytes = null) {
  const threshold = Number(minFreeBytes);
  if (!Number.isFinite(threshold) || threshold <= 0) return { ok: true, availableBytes: null };
  let availableBytes = null;
  if (typeof getAvailableBytes === "function") {
    availableBytes = Number(getAvailableBytes(targetDir));
  } else {
    let probeDir = path.resolve(targetDir);
    while (!fs.existsSync(probeDir)) {
      const parent = path.dirname(probeDir);
      if (parent === probeDir) break;
      probeDir = parent;
    }
    try {
      const st = fs.statfsSync(probeDir);
      availableBytes = Number(st.bavail) * Number(st.bsize);
    } catch {
      return { ok: true, availableBytes: null };
    }
  }
  if (Number.isFinite(availableBytes) && availableBytes < threshold) {
    return { ok: false, availableBytes, requiredBytes: threshold };
  }
  return { ok: true, availableBytes };
}

function removePathSafe(targetPath) {
  if (!targetPath) return;
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {}
}

function pathExistsNoFollow(targetPath) {
  if (!targetPath) return false;
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw err;
  }
}

function deletionQuarantinePrefix(tenantId) {
  const tid = String(tenantId || "").trim();
  if (!tid) throw new Error("缺少有效的 tenantId");
  const hash = crypto.createHash("sha256").update(tid).digest("hex").slice(0, 16);
  return `.deleting-${hash}-`;
}

// 严格删除并校验目标已彻底不存在：禁止吞掉非 ENOENT 错误，避免把未清掉的目录或导出包误报成功。
function removePathVerified(targetPath, { label = "path" } = {}) {
  if (!targetPath) return { removed: false, existed: false };
  const resolved = path.resolve(String(targetPath));
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  if (resolved === root || resolved === home) {
    const err = new Error(`拒绝删除受保护的系统目录: ${resolved}`);
    err.code = "unsafe_delete_path";
    throw err;
  }
  if (!pathExistsNoFollow(resolved)) {
    return { removed: false, existed: false };
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const wrapped = new Error(`清理 ${label} 失败 (${err?.code || "rm_failed"}): ${err?.message || err}`);
      wrapped.code = err?.code || "cleanup_failed";
      wrapped.cause = err;
      throw wrapped;
    }
  }
  if (pathExistsNoFollow(resolved)) {
    const err = new Error(`清理 ${label} 校验失败，目标仍然存在: ${path.basename(resolved)}`);
    err.code = "cleanup_incomplete";
    throw err;
  }
  return { removed: true, existed: true };
}

function closeReadableStream(rs) {
  return new Promise((resolve) => {
    if (!rs || rs.closed) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    rs.on("error", () => {});
    rs.once("close", finish);
    try {
      if (!rs.destroyed) rs.destroy();
    } catch {
      finish();
    }
  });
}

function stripSensitiveFieldsDeep(node, stats, { keepSecretPlaceholders = false } = {}, seen = new WeakSet()) {
  if (node === null || node === undefined) return node;
  if (typeof node === "string") {
    if (keepSecretPlaceholders && SECRET_PLACEHOLDER_ONLY_RE.test(node.trim())) {
      return node;
    }
    if (LITERAL_SECRET_VALUE_RE.test(node)) {
      stats.stripped_literal_secrets += 1;
      return "[REDACTED_ON_EXPORT]";
    }
    return node;
  }
  if (typeof node !== "object") return node;
  if (seen.has(node)) return undefined;
  seen.add(node);

  if (Array.isArray(node)) {
    return node.map((item) => stripSensitiveFieldsDeep(item, stats, { keepSecretPlaceholders }, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      if (keepSecretPlaceholders && typeof val === "string" && SECRET_PLACEHOLDER_ONLY_RE.test(val.trim())) {
        out[key] = val;
      } else {
        stats.stripped_secret_keys += 1;
      }
      continue;
    }
    out[key] = stripSensitiveFieldsDeep(val, stats, { keepSecretPlaceholders }, seen);
  }
  return out;
}

function sanitizeHttpCheckUrl(rawUrl, stats) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      stats.stripped_http_check_credentials += 1;
    }
    let queryMutated = false;
    for (const [k, v] of [...u.searchParams.entries()]) {
      const isPlaceholder = SECRET_PLACEHOLDER_ONLY_RE.test(v.trim());
      if (SENSITIVE_QUERY_PARAM_RE.test(k) && !isPlaceholder) {
        u.searchParams.delete(k);
        queryMutated = true;
        stats.stripped_http_check_credentials += 1;
      } else if (!isPlaceholder && LITERAL_SECRET_VALUE_RE.test(v)) {
        u.searchParams.delete(k);
        queryMutated = true;
        stats.stripped_http_check_credentials += 1;
      }
    }
    return queryMutated || s.includes("@") ? u.toString() : s;
  } catch {
    if (LITERAL_SECRET_VALUE_RE.test(s)) {
      stats.stripped_http_check_credentials += 1;
      return "";
    }
    return s;
  }
}

function sanitizeScheduleTemplate(tpl, stats) {
  if (!isPlainObject(tpl)) return {};
  const clone = JSON.parse(JSON.stringify(tpl));

  // 1) 清理前置 HTTP 检查凭据与 params 秘密字段
  const secretKeys = clone.check ? extractSecretParamKeys(clone.check) : new Set();
  if (isPlainObject(clone.params)) {
    const nextParams = {};
    for (const [k, v] of Object.entries(clone.params)) {
      if (k === "_seen_ids") {
        stats.stripped_schedule_state += 1;
        continue;
      }
      if (secretKeys.has(k) || SENSITIVE_KEY_RE.test(k)) {
        stats.stripped_http_check_credentials += 1;
        continue;
      }
      nextParams[k] = stripSensitiveFieldsDeep(v, stats);
    }
    clone.params = nextParams;
  }

  if (isPlainObject(clone.check)) {
    if (typeof clone.check.url === "string") {
      clone.check.url = sanitizeHttpCheckUrl(clone.check.url, stats);
    }
    if (isPlainObject(clone.check.headers)) {
      const nextHeaders = {};
      for (const [hk, hv] of Object.entries(clone.check.headers)) {
        const val = String(hv ?? "");
        const isPureSecretPlaceholder = SECRET_PLACEHOLDER_ONLY_RE.test(val.trim());
        if (SENSITIVE_HEADER_RE.test(hk.trim())) {
          // 仅保留不含真实值的 {secret:params.*} 占位模板，真实值已在 params 中彻底清除；硬编码凭据整条删除
          if (isPureSecretPlaceholder) {
            nextHeaders[hk] = val;
          } else {
            stats.stripped_http_check_credentials += 1;
          }
          continue;
        }
        if (LITERAL_SECRET_VALUE_RE.test(val)) {
          stats.stripped_http_check_credentials += 1;
          continue;
        }
        nextHeaders[hk] = val;
      }
      clone.check.headers = nextHeaders;
    }
    if (clone.check.body !== undefined) {
      clone.check.body = stripSensitiveFieldsDeep(clone.check.body, stats, { keepSecretPlaceholders: true });
    }
  }

  // 2) 清理事件触发器的 token_salt（并重置 key_version），确保旧 ah_hk_ 令牌绝不可复用
  if (isPlainObject(clone.trigger)) {
    if ("token_salt" in clone.trigger) {
      delete clone.trigger.token_salt;
      stats.stripped_event_hook_salts += 1;
    }
    if ("key_version" in clone.trigger) {
      clone.trigger.key_version = 1;
    }
  }

  // 3) 清理步骤或通知配置里可能夹带的秘密字段
  if (Array.isArray(clone.steps)) {
    clone.steps = clone.steps.map((step) => stripSensitiveFieldsDeep(step, stats));
  }
  if (clone.notify !== undefined) {
    clone.notify = stripSensitiveFieldsDeep(clone.notify, stats);
  }
  if (clone.webhook !== undefined) {
    delete clone.webhook;
    stats.stripped_secret_keys += 1;
  }

  return clone;
}

function sanitizeAgentMetadata(metaObj, stats) {
  if (!isPlainObject(metaObj)) return {};
  const clone = JSON.parse(JSON.stringify(metaObj));
  for (const forbidden of ["wake", "wake_channel", "imessage", "webhook", "oauth", "mcp_events", "approval", "t3_auth"]) {
    if (forbidden in clone) {
      delete clone[forbidden];
      stats.stripped_agent_metadata_keys += 1;
    }
  }
  return stripSensitiveFieldsDeep(clone, stats);
}

// 对快照副本执行全表凭据清理、关闭自动执行、暂停恢复态、重建 FTS5 并 VACUUM INTO 洁净单文件库。
export function sanitizeExportDatabase(rawSnapshotPath, cleanOutputPath, { cutoffAt = Date.now(), validBlobIds = new Set() } = {}) {
  const ts = Math.trunc(Number(cutoffAt) || Date.now());
  const cutoffIso = new Date(ts).toISOString();
  const stats = {
    cleared_meta_keys: 0,
    cleared_mcp_subscriptions: 0,
    cleared_pending_advances: 0,
    cleared_pending_hooks: 0,
    cleared_oauth_grants: 0,
    cleared_oauth_clients: 0,
    cleared_idempotency: 0,
    disabled_devices: 0,
    cleared_device_tokens: 0,
    disabled_agents: 0,
    cleared_agent_tokens: 0,
    cleared_agent_webhooks: 0,
    stripped_agent_metadata_keys: 0,
    disabled_schedules: 0,
    stripped_http_check_credentials: 0,
    stripped_event_hook_salts: 0,
    stripped_schedule_state: 0,
    stripped_secret_keys: 0,
    stripped_literal_secrets: 0,
    paused_workflow_runs: 0,
    paused_tasks: 0,
    stopped_coordinators: 0,
    consumed_pending_findings: 0,
    pruned_invalid_files: 0,
    extended_protected_files: 0,
  };

  const db = new DatabaseSync(rawSnapshotPath);
  try {
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE");
    try {
      // 1. meta 白名单清理：只保留 schema_version 与 seq，彻底清除 mcp_sub:*、pending_advance:*、pending_hook:* 等
      const metaRows = db.prepare("SELECT key FROM meta").all();
      const delMetaStmt = db.prepare("DELETE FROM meta WHERE key = ?");
      for (const r of metaRows) {
        const k = String(r.key || "");
        if (ALLOWED_META_KEYS.has(k)) continue;
        delMetaStmt.run(k);
        stats.cleared_meta_keys += 1;
        if (k.startsWith("mcp_sub:")) stats.cleared_mcp_subscriptions += 1;
        else if (k.startsWith("pending_advance:")) stats.cleared_pending_advances += 1;
        else if (k.startsWith("pending_hook:") || k.startsWith("hook_dedup:")) stats.cleared_pending_hooks += 1;
      }

      // 2. 清除全部 OAuth 授权与动态客户端登记
      stats.cleared_oauth_grants = Number(db.prepare("DELETE FROM oauth_grants").run().changes || 0);
      stats.cleared_oauth_clients = Number(db.prepare("DELETE FROM oauth_clients").run().changes || 0);

      // 3. 清除全部幂等/一次性审批链接/配对消费记录
      stats.cleared_idempotency = Number(db.prepare("DELETE FROM idempotency").run().changes || 0);

      // 4. 清除设备令牌并停用设备
      stats.cleared_device_tokens = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM devices WHERE token_hash IS NOT NULL AND token_hash != ''").get()?.cnt || 0
      );
      stats.disabled_devices = Number(
        db.prepare("UPDATE devices SET token_hash = NULL, token_prefix = '', enabled = 0").run().changes || 0
      );

      // 5. 清除 Agent 令牌、Webhook 门铃地址与密钥、metadata.wake 等配置并停用
      const agentRows = db.prepare("SELECT id, token_hash, webhook_url, webhook_secret, transport, metadata_json FROM agents").all();
      const updAgentStmt = db.prepare(`
        UPDATE agents
        SET token_hash = NULL,
            token_prefix = '',
            webhook_url = '',
            webhook_secret = '',
            webhook_header = 'X-A2A-Signature',
            transport = ?,
            metadata_json = ?,
            enabled = 0
        WHERE id = ?
      `);
      for (const ag of agentRows) {
        if (ag.token_hash) stats.cleared_agent_tokens += 1;
        if (ag.webhook_url || ag.webhook_secret) stats.cleared_agent_webhooks += 1;
        const cleanMeta = sanitizeAgentMetadata(safeParseJson(ag.metadata_json, {}), stats);
        const nextTransport = ag.transport === "webhook" ? "poll" : String(ag.transport || "poll");
        updAgentStmt.run(nextTransport, JSON.stringify(cleanMeta), ag.id);
        stats.disabled_agents += 1;
      }

      // 6. 停用全部定时与事件触发，剥离 HTTP 检查凭据、事件盐值与内部去重状态
      const schRows = db.prepare("SELECT agent_id, id, task_template_json FROM schedules").all();
      const updSchStmt = db.prepare(`
        UPDATE schedules
        SET enabled = 0,
            triggerable = 0,
            next_run_at = NULL,
            alerted_missed_at = NULL,
            task_template_json = ?
        WHERE agent_id = ? AND id = ?
      `);
      for (const sch of schRows) {
        const cleanTpl = sanitizeScheduleTemplate(safeParseJson(sch.task_template_json, {}), stats);
        updSchStmt.run(JSON.stringify(cleanTpl), sch.agent_id, sch.id);
        stats.disabled_schedules += 1;
      }

      // 7. 暂停活跃多步协作流，防止离线打开后 reconcileRunningRuns 自动推进派单
      const runRows = db.prepare("SELECT id, status, steps_json, step_states_json, error_message, completed_at FROM workflow_runs").all();
      const updRunStmt = db.prepare(`
        UPDATE workflow_runs
        SET status = ?,
            steps_json = ?,
            step_states_json = ?,
            error_message = ?,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `);
      for (const run of runRows) {
        const isActive = ACTIVE_WORKFLOW_STATUSES.has(String(run.status || ""));
        const steps = safeParseJson(run.steps_json, []);
        const cleanSteps = Array.isArray(steps) ? steps.map((s) => stripSensitiveFieldsDeep(s, stats)) : [];
        let stepStates = safeParseJson(run.step_states_json, []);
        if (isActive && Array.isArray(stepStates)) {
          stepStates = stepStates.map((st) => {
            if (!isPlainObject(st)) return st;
            if (st.status === "running" || st.status === "waiting_confirm" || st.status === "paused_error") {
              return { ...st, status: "canceled" };
            }
            return st;
          });
        }
        const nextStatus = isActive ? "canceled" : String(run.status);
        const nextError = isActive
          ? (run.error_message ? String(run.error_message) : "Paused on export snapshot; re-run manually after migration")
          : run.error_message;
        const nextCompletedAt = isActive ? (run.completed_at ?? ts) : run.completed_at;
        if (isActive) stats.paused_workflow_runs += 1;
        updRunStmt.run(
          nextStatus,
          JSON.stringify(cleanSteps),
          JSON.stringify(Array.isArray(stepStates) ? stepStates : []),
          nextError,
          nextCompletedAt,
          isActive ? ts : Number(run.completed_at || ts),
          run.id
        );
      }

      // 8. 暂停非终态任务并停止所有负责人协作链，确保 reclaimStale / expireApprovals / reconcilePendingFindings 零动作
      const taskRows = db
        .prepare("SELECT id, state, params_json, error_message, completed_at, resolved_at FROM tasks")
        .all();
      const updTaskStmt = db.prepare(`
        UPDATE tasks
        SET state = ?,
            params_json = ?,
            error_message = ?,
            claimed_by = NULL,
            claimed_at = NULL,
            lease_until = NULL,
            claim_token = NULL,
            completed_at = ?,
            resolved_at = ?
        WHERE id = ?
      `);
      const updTaskParamsOnlyStmt = db.prepare("UPDATE tasks SET params_json = ? WHERE id = ?");

      for (const t of taskRows) {
        const isTerminal = TERMINAL_TASK_STATES.has(String(t.state || ""));
        const parsedParams = safeParseJson(t.params_json, {});
        let paramsChanged = false;
        let nextParams = isPlainObject(parsedParams) ? parsedParams : {};

        if (isPlainObject(nextParams.coordinator)) {
          const c = nextParams.coordinator;
          if (c.stopped !== true || ACTIVE_COORDINATOR_STATUSES.has(String(c.status || ""))) {
            nextParams = {
              ...nextParams,
              coordinator: {
                ...c,
                stopped: true,
                status: ACTIVE_COORDINATOR_STATUSES.has(String(c.status || "")) ? "stopped" : c.status,
              },
            };
            paramsChanged = true;
            stats.stopped_coordinators += 1;
          }
        }
        for (const k of Object.keys(nextParams)) {
          if (SENSITIVE_KEY_RE.test(k)) {
            if (!paramsChanged) nextParams = { ...nextParams };
            delete nextParams[k];
            paramsChanged = true;
            stats.stripped_secret_keys += 1;
          }
        }

        if (!isTerminal) {
          stats.paused_tasks += 1;
          updTaskStmt.run(
            "canceled",
            JSON.stringify(nextParams),
            t.error_message ? String(t.error_message) : "Paused on export snapshot; re-run manually after migration",
            t.completed_at ?? ts,
            t.resolved_at ?? ts,
            t.id
          );
        } else if (paramsChanged) {
          updTaskParamsOnlyStmt.run(JSON.stringify(nextParams), t.id);
        }
      }

      // 9. 标记未消费的负责人发现记录，避免离线打开后 reconcilePendingFindings 触发唤醒
      stats.consumed_pending_findings = Number(
        db
          .prepare(`
            UPDATE task_activities
            SET consumed_by_turn_id = 'export_snapshot',
                consumed_at = ?
            WHERE kind = 'finding' AND consumed_by_turn_id IS NULL
          `)
          .run(cutoffIso).changes || 0
      );

      // 10. 仅保留已固定有效 Blob 对应的 files / file_links 记录，并延长因活跃流程受保护的附件有效期以便离线可读
      const fileRows = db.prepare("SELECT id, expires_at FROM files").all();
      const delFileStmt = db.prepare("DELETE FROM files WHERE id = ?");
      const delFileLinksStmt = db.prepare("DELETE FROM file_links WHERE file_id = ?");
      const extFileStmt = db.prepare("UPDATE files SET expires_at = ? WHERE id = ?");
      for (const f of fileRows) {
        if (!validBlobIds.has(String(f.id))) {
          delFileLinksStmt.run(f.id);
          delFileStmt.run(f.id);
          stats.pruned_invalid_files += 1;
        } else if (Number(f.expires_at) <= ts) {
          extFileStmt.run(ts + WORKFLOW_PROTECTED_FILE_GRACE_MS, f.id);
          stats.extended_protected_files += 1;
        }
      }
      db.exec("DELETE FROM file_links WHERE file_id NOT IN (SELECT id FROM files)");

      // 11. 洁净重建 FTS5 全文检索索引
      db.exec(`
        DELETE FROM tasks_fts;
        INSERT INTO tasks_fts (rowid, task_id, context_id, title, input_text, receipt_text, error_message)
        SELECT
          rowid,
          id,
          context_id,
          COALESCE(title, ''),
          COALESCE(input_text, ''),
          CASE
            WHEN json_valid(receipt_json) THEN
              TRIM(
                COALESCE(json_extract(receipt_json, '$.text'), '') ||
                CASE
                  WHEN COALESCE(json_extract(receipt_json, '$.summary'), '') != ''
                    AND COALESCE(json_extract(receipt_json, '$.summary'), '') != COALESCE(json_extract(receipt_json, '$.text'), '')
                  THEN ' ' || json_extract(receipt_json, '$.summary')
                  ELSE ''
                END
              )
            ELSE ''
          END,
          COALESCE(error_message, '')
        FROM tasks;

        DELETE FROM messages_fts;
        INSERT INTO messages_fts (rowid, msg_id, context_id, body)
        SELECT id, CAST(id AS TEXT), context_id, COALESCE(body, '')
        FROM messages;
      `);

      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    db.exec("PRAGMA foreign_keys = ON;");
    const check = db.prepare("PRAGMA integrity_check").get();
    if (String(check?.integrity_check || "").toLowerCase() !== "ok") {
      throw new Error(`清理后数据库完整性检查失败: ${JSON.stringify(check)}`);
    }

    // 用 VACUUM INTO 重建全新紧凑单文件 SQLite，彻底清除旧数据页与 freelist 中可能残留的秘密字节
    removePathSafe(cleanOutputPath);
    fs.mkdirSync(path.dirname(cleanOutputPath), { recursive: true, mode: 0o700 });
    db.exec(`VACUUM INTO ${sqlQuoteLiteral(cleanOutputPath)}`);
  } finally {
    try {
      db.close();
    } catch {}
  }

  // 确保产物库为单文件 DELETE 日志模式并通过完整性校验
  const cleanDb = new DatabaseSync(cleanOutputPath);
  try {
    cleanDb.exec("PRAGMA journal_mode = DELETE;");
    cleanDb.exec("ANALYZE;");
    const verify = cleanDb.prepare("PRAGMA integrity_check").get();
    if (String(verify?.integrity_check || "").toLowerCase() !== "ok") {
      throw new Error(`导出库最终完整性检查失败: ${JSON.stringify(verify)}`);
    }
  } finally {
    try {
      cleanDb.close();
    } catch {}
  }
  try {
    fs.chmodSync(cleanOutputPath, 0o600);
  } catch {}
  return stats;
}

async function sanitizeExportInWorker(rawSnapshotPath, cleanDbPath, { cutoffAt, validBlobIds, signal }) {
  if (signal?.aborted) {
    const err = new Error("导出作业已取消");
    err.code = "ABORT_ERR";
    throw err;
  }
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: { action: "sanitize", rawSnapshotPath, cleanDbPath, cutoffAt, validBlobIds: [...validBlobIds] },
  });
  return new Promise((resolve, reject) => {
    let done = false;
    let aborted = false;
    const finish = (err, stats) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(stats);
    };
    const onAbort = () => {
      aborted = true;
      void worker.terminate().catch(() => {});
    };
    worker.on("message", (reply) => {
      if (aborted) return;
      if (reply?.error) {
        const err = new Error(reply.error.message);
        err.code = reply.error.code;
        finish(err);
      } else {
        finish(null, reply.stats);
      }
    });
    worker.on("error", (err) => { if (!aborted) finish(err); });
    worker.on("exit", (code) => {
      if (aborted) {
        const err = new Error("导出作业已取消");
        err.code = "ABORT_ERR";
        finish(err);
      } else if (code !== 0) finish(new Error(`导出副本处理线程异常退出 (${code})`));
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildEmbeddedRestoreReadme({ tenant, cutoffIso, exportedIso, blobCount }) {
  return [
    "# a2a-hub 数据迁出与独立离线恢复说明 / Export & Offline Restore Guide",
    "",
    `- 租户标识 (Tenant ID): \`${tenant?.id || "unknown"}\``,
    `- 租户别名 (Slug): \`${tenant?.slug || "unknown"}\``,
    `- 数据一致性截止时间 (Cutoff): \`${cutoffIso}\``,
    `- 导出完成时间 (Exported): \`${exportedIso}\``,
    `- 有效附件数量 (Valid Blobs): ${blobCount}`,
    "",
    "## 安全提醒（必读）",
    "",
    "1. 本导出包已自动清理全部平台/机主口令、Agent/设备 Token、OAuth 授权、Webhook 门铃地址与密钥、MCP Events 订阅、HTTP 前置检查密钥参数、事件触发器盐值与自动恢复队列，并已暂停全部定时任务、设备与助手。",
    "2. **任务正文、消息与附件内容由您自行输入或产出，仍可能包含您粘贴过的敏感信息**，请将本压缩包存放在受保护的私有介质中。",
    "3. 离线打开本副本时不会自动派单、发送外部通知或恢复旧任务。",
    "",
    "## 1. 离线校验完整性",
    "",
    "```sh",
    "mkdir -p ./a2a-hub-restore && tar -xzf a2a-hub-export-*.tar.gz -C ./a2a-hub-restore",
    "cd ./a2a-hub-restore",
    "sha256sum -c SHA256SUMS   # macOS 可用 shasum -a 256 -c SHA256SUMS",
    "```",
    "",
    "## 2. 在隔离目录用自托管版只读查验",
    "",
    "```sh",
    "AH_HOME=\"$(pwd)\" AH_NOTIFY_ON=off AH_NO_DEVICE=1 ah up --listen 127.0.0.1:18888",
    "```",
    "",
    "- 首次启动会自动生成全新的本机 `server.secret` 与机主登录口令（旧云端凭据全部无效）。",
    "- 打开 `http://127.0.0.1:18888` 核对历史线程、任务回执、附件下载与检索。",
    "",
    "## 3. 正式切换与防双跑规则",
    "",
    "1. **先在云端源站停用相关定时任务并确认无未决动作**，禁止云端与自托管两端同时运行同一排期。",
    "2. 在自托管控制台逐个重新授权 Agent、设备与 OAuth 客户端，补齐前置 HTTP 检查所需密钥，再逐项启用定时任务。",
    "3. 如需切回云端，请先停止自托管进程与定时，再重新启用云端。",
    "",
  ].join("\n");
}

function pinBlobFile(srcPath, destPath) {
  const lst = fs.lstatSync(srcPath);
  if (!lst.isFile() || lst.isSymbolicLink()) {
    return null;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  try {
    fs.linkSync(srcPath, destPath);
  } catch (err) {
    // 跨文件系统或硬链受限时退回到屏障内复制，确保放开写锁前完成一致性固定
    if (err?.code === "EXDEV" || err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EMLINK") {
      fs.copyFileSync(srcPath, destPath);
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {}
    } else {
      throw err;
    }
  }
  return lst.size;
}

// 在短暂写屏障内刷盘、取 SQLite 一致性在线快照并硬链固定在用附件；随后释放写锁，再执行脱敏清理与流式打包。
export async function createTenantExportSnapshot({
  tenant,
  pool = null,
  runtime: injectedRuntime = null,
  configDir,
  outputPath,
  stagingRoot = null,
  now = () => Date.now(),
  signal = null,
} = {}) {
  const resolvedConfigDir = assertSafeTenantDir(configDir);
  const baseStaging = stagingRoot
    ? path.resolve(stagingRoot)
    : path.join(path.dirname(path.resolve(outputPath)), ".staging");
  fs.mkdirSync(baseStaging, { recursive: true, mode: 0o700 });
  const stagingDir = fs.mkdtempSync(path.join(baseStaging, `exp-${safeSlugForFilename(tenant?.id)}-`));
  const rawSnapshotPath = path.join(stagingDir, "raw-snapshot.db");
  const cleanDbPath = path.join(stagingDir, "hub.db");
  const pinnedBlobsRoot = path.join(stagingDir, "blobs");

  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error("导出作业已取消");
      err.code = "ABORT_ERR";
      throw err;
    }
  };

  let cutoffAt = 0;
  const pinnedBlobs = [];
  const validBlobIds = new Set();

  try {
    checkAbort();
    let lease = null;
    let activeRuntime = injectedRuntime;
    let directDb = null;

    if (!activeRuntime && pool && typeof pool.acquire === "function") {
      lease = await pool.acquire(tenant);
      activeRuntime = lease?.runtime || null;
    }

    // --- 短暂写入屏障：刷盘 + SQLite 在线一致性快照 + 固定有效附件 ---
    try {
      checkAbort();
      const sourceDb = activeRuntime?.store?.db || null;
      if (sourceDb) {
        try {
          activeRuntime.store?.flushPresence?.();
        } catch {}
        cutoffAt = Math.trunc(Number(now()) || Date.now());
        await sqliteBackup(sourceDb, rawSnapshotPath);
      } else {
        // 无 pool/runtime 时直接从冷库文件建立一致性在线快照
        const sourceDbPath = path.join(resolvedConfigDir, "hub.db");
        if (!fs.existsSync(sourceDbPath)) {
          const err = new Error("租户数据库不存在");
          err.code = "tenant_db_missing";
          throw err;
        }
        cutoffAt = Math.trunc(Number(now()) || Date.now());
        directDb = new DatabaseSync(sourceDbPath);
        await sqliteBackup(directDb, rawSnapshotPath);
      }

      // 读取快照中的有效附件清单并立刻在屏障内固定 inode，放开写入后即使源端过期清理也不影响本快照
      const snapDb = new DatabaseSync(rawSnapshotPath, { readOnly: true });
      try {
        const candidateFiles = snapDb
          .prepare(`
            SELECT f.id, f.name, f.mime, f.size, f.sha256, f.owner_node, f.created_at, f.expires_at
            FROM files f
            WHERE f.sha256 != 'pending'
              AND (
                f.expires_at > ?
                OR EXISTS (
                  SELECT 1 FROM workflow_runs w
                  JOIN tasks t ON t.run_id = w.id
                  JOIN file_links fl ON fl.task_id = t.id
                  WHERE w.status IN ('running', 'waiting_confirm', 'paused_error')
                    AND fl.file_id = f.id
                )
              )
            ORDER BY f.created_at ASC, f.id ASC
          `)
          .all(cutoffAt);

        const srcBlobsDir = path.join(resolvedConfigDir, "files", "blobs");
        for (const f of candidateFiles) {
          const fid = String(f.id || "");
          if (!FILE_ID_RE.test(fid)) continue;
          const relBlob = path.posix.join("files", "blobs", fid.slice(0, 2), fid);
          const srcBlobPath = path.join(srcBlobsDir, fid.slice(0, 2), fid);
          if (!fs.existsSync(srcBlobPath)) continue;
          const destBlobPath = path.join(pinnedBlobsRoot, fid.slice(0, 2), fid);
          const pinnedSize = pinBlobFile(srcBlobPath, destBlobPath);
          if (pinnedSize === null) continue;
          validBlobIds.add(fid);
          pinnedBlobs.push({
            id: fid,
            relPath: relBlob,
            stagedPath: destBlobPath,
            name: String(f.name || "file.bin"),
            mime: String(f.mime || "application/octet-stream"),
            declared_size: Number(f.size || 0),
            declared_sha256: String(f.sha256 || ""),
            created_at: Number(f.created_at || 0),
            expires_at: Number(f.expires_at || 0) <= cutoffAt
              ? cutoffAt + WORKFLOW_PROTECTED_FILE_GRACE_MS
              : Number(f.expires_at || 0),
          });
        }
      } finally {
        try {
          snapDb.close();
        } catch {}
      }
    } finally {
      if (directDb) {
        try {
          directDb.close();
        } catch {}
      }
      if (lease && typeof lease.release === "function") {
        await lease.release();
      }
    }
    // --- 写入屏障已释放，以下全程离线处理副本，不阻塞源端服务 ---

    checkAbort();
    const sanitizationStats = await sanitizeExportInWorker(rawSnapshotPath, cleanDbPath, {
      cutoffAt,
      validBlobIds,
      signal,
    });
    // 立即删除含原始秘密字节的未脱敏快照
    removePathSafe(rawSnapshotPath);

    checkAbort();
    const exportedAt = Math.trunc(Number(now()) || Date.now());
    const cutoffIso = new Date(cutoffAt).toISOString();
    const exportedIso = new Date(exportedAt).toISOString();

    const dbHashInfo = await sha256File(cleanDbPath);
    const blobManifestItems = [];
    const fileManifestItems = [
      {
        path: "hub.db",
        size_bytes: dbHashInfo.size_bytes,
        sha256: dbHashInfo.sha256,
      },
    ];

    for (const b of pinnedBlobs) {
      checkAbort();
      const info = await sha256File(b.stagedPath);
      blobManifestItems.push({
        id: b.id,
        path: b.relPath,
        name: b.name,
        mime: b.mime,
        size_bytes: info.size_bytes,
        sha256: info.sha256,
        created_at: b.created_at,
        expires_at: b.expires_at,
      });
      fileManifestItems.push({
        path: b.relPath,
        size_bytes: info.size_bytes,
        sha256: info.sha256,
      });
    }

    const readmeText = buildEmbeddedRestoreReadme({
      tenant,
      cutoffIso,
      exportedIso,
      blobCount: blobManifestItems.length,
    });
    const readmeBuf = Buffer.from(readmeText, "utf8");
    const readmeSha = crypto.createHash("sha256").update(readmeBuf).digest("hex");
    fileManifestItems.push({
      path: "README-RESTORE.md",
      size_bytes: readmeBuf.byteLength,
      sha256: readmeSha,
    });
    fileManifestItems.sort((a, b) => a.path.localeCompare(b.path));

    const manifest = {
      format: "a2a-hub-export-v1",
      format_version: EXPORT_FORMAT_VERSION,
      app_version: DAEMON_VERSION,
      schema_version: CURRENT_SCHEMA_VERSION,
      tenant: {
        id: String(tenant?.id || ""),
        slug: String(tenant?.slug || ""),
      },
      cutoff_at: cutoffAt,
      cutoff_at_iso: cutoffIso,
      exported_at: exportedAt,
      exported_at_iso: exportedIso,
      database: {
        path: "hub.db",
        size_bytes: dbHashInfo.size_bytes,
        sha256: dbHashInfo.sha256,
      },
      blobs: blobManifestItems,
      sanitization: sanitizationStats,
      security_notice: {
        zh: "已清理所有平台与中台运行凭据并暂停自动执行；任务正文、消息与附件由用户自行写入，仍可能包含您粘贴过的敏感信息，请妥善保管并离线核验后再重新授权。",
        en: "All runtime credentials, tokens, OAuth grants, webhooks, MCP subscriptions, and schedules have been stripped or disabled. User-authored task bodies and attachments may still contain secrets you entered; store securely and verify offline before re-authorizing.",
      },
      files: fileManifestItems,
    };

    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const manifestSha = crypto.createHash("sha256").update(manifestBuf).digest("hex");
    const shaLines = [
      ...fileManifestItems.map((f) => `${f.sha256}  ${f.path}`),
      `${manifestSha}  manifest.json`,
    ];
    shaLines.sort();
    const sha256SumsBuf = Buffer.from(`${shaLines.join("\n")}\n`, "utf8");

    const entries = [
      { name: "manifest.json", buffer: manifestBuf, mtimeMs: exportedAt },
      { name: "SHA256SUMS", buffer: sha256SumsBuf, mtimeMs: exportedAt },
      { name: "README-RESTORE.md", buffer: readmeBuf, mtimeMs: exportedAt },
      { name: "hub.db", filePath: cleanDbPath, mtimeMs: cutoffAt },
      ...pinnedBlobs.map((b) => ({
        name: b.relPath,
        filePath: b.stagedPath,
        mtimeMs: b.created_at || cutoffAt,
      })),
    ];

    checkAbort();
    const archive = await writeTarGzArchive(outputPath, entries, { signal });
    return {
      archivePath: archive.path,
      size_bytes: archive.size_bytes,
      sha256: archive.sha256,
      cutoff_at: cutoffAt,
      exported_at: exportedAt,
      file_count: entries.length,
      blob_count: blobManifestItems.length,
      manifest,
    };
  } finally {
    removePathSafe(stagingDir);
  }
}

// 离线校验导出归档（不覆盖任何目录），验证 SHA256SUMS、manifest 哈希清单与 SQLite 完整性。
export async function verifyExportArchive(archivePath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-export-verify-"));
  try {
    return await restoreExportArchiveToDir(archivePath, tmpDir);
  } finally {
    removePathSafe(tmpDir);
  }
}

// 将用户迁出包安全解包到空目标目录，校验清单与数据库完整性（拒绝覆盖非空目录）。
export async function restoreExportArchiveToDir(archivePath, targetDir) {
  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(resolvedTarget)) {
    const entries = fs.readdirSync(resolvedTarget);
    if (entries.length > 0) {
      const err = new Error(`目标恢复目录非空，拒绝自动覆盖: ${resolvedTarget}`);
      err.code = "target_not_empty";
      throw err;
    }
  }

  const extracted = await extractTarGzArchive(archivePath, resolvedTarget);
  const byName = new Map(extracted.entries.map((e) => [e.name, e]));

  const manifestPath = path.join(resolvedTarget, "manifest.json");
  const sumsPath = path.join(resolvedTarget, "SHA256SUMS");
  const dbPath = path.join(resolvedTarget, "hub.db");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(sumsPath) || !fs.existsSync(dbPath)) {
    const err = new Error("导出包缺少必需文件 (manifest.json / SHA256SUMS / hub.db)");
    err.code = "export_incomplete";
    throw err;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.format !== "a2a-hub-export-v1" || Number(manifest.format_version) !== EXPORT_FORMAT_VERSION) {
    const err = new Error(`不支持的导出包版本: ${manifest.format} v${manifest.format_version}`);
    err.code = "export_unsupported_version";
    throw err;
  }

  // 校验 manifest.files 中的每一项哈希与大小
  for (const item of manifest.files || []) {
    const actual = byName.get(item.path);
    if (!actual) {
      const err = new Error(`导出包缺失清单文件: ${item.path}`);
      err.code = "export_file_missing";
      throw err;
    }
    if (actual.sha256 !== item.sha256 || actual.size !== item.size_bytes) {
      const err = new Error(`导出包文件校验失败: ${item.path}`);
      err.code = "export_checksum_mismatch";
      throw err;
    }
  }

  // 校验 SHA256SUMS 每一行
  const sumLines = fs
    .readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of sumLines) {
    const m = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line);
    if (!m) {
      const err = new Error(`SHA256SUMS 格式非法: ${line}`);
      err.code = "export_checksum_mismatch";
      throw err;
    }
    const actual = byName.get(m[2]);
    if (!actual || actual.sha256 !== m[1]) {
      const err = new Error(`SHA256SUMS 校验不匹配: ${m[2]}`);
      err.code = "export_checksum_mismatch";
      throw err;
    }
  }

  // 校验 SQLite 完整性
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrity = checkDb.prepare("PRAGMA integrity_check").get();
    if (String(integrity?.integrity_check || "").toLowerCase() !== "ok") {
      const err = new Error(`恢复库 SQLite 完整性校验失败: ${JSON.stringify(integrity)}`);
      err.code = "export_db_corrupt";
      throw err;
    }
  } finally {
    try {
      checkDb.close();
    } catch {}
  }

  return {
    ok: true,
    targetDir: resolvedTarget,
    dbPath,
    manifest,
    entryCount: extracted.entries.length,
  };
}

// 清理到期或中断遗留的导出临时文件与目录（可供启动对账或周期调用）。
export function purgeExpiredExports({ db, exportsDir = null, tenantId = null, now = Date.now() } = {}) {
  ensureDataTables(db);
  const ts = Math.trunc(Number(now) || Date.now());
  const rows = tenantId
    ? db
        .prepare("SELECT * FROM export_jobs WHERE tenant_id = ? AND status = 'ready' AND expires_at <= ?")
        .all(String(tenantId), ts)
    : db.prepare("SELECT * FROM export_jobs WHERE status = 'ready' AND expires_at <= ?").all(ts);

  let expiredCount = 0;
  let failedCleanupCount = 0;
  for (const row of rows) {
    try {
      removePathVerified(row.artifact_path, { label: "export_artifact" });
      removePathVerified(row.staging_dir, { label: "export_staging" });
      db.prepare(`
        UPDATE export_jobs
        SET status = 'expired', artifact_path = NULL, staging_dir = NULL, updated_at = ?
        WHERE id = ? AND status = 'ready'
      `).run(ts, row.id);
      expiredCount += 1;
    } catch (err) {
      failedCleanupCount += 1;
      const msg = String(err?.message || err || "export_cleanup_failed").slice(0, 240);
      db.prepare(`
        UPDATE export_jobs
        SET status = 'cleanup_failed', error_code = 'export_cleanup_failed', error_message = ?, updated_at = ?
        WHERE id = ? AND status = 'ready'
      `).run(msg, ts, row.id);
    }
  }

  // 可恢复失败收尾：重试之前清理失败但仍保留路径的导出作业
  const failedCleanupRows = tenantId
    ? db.prepare("SELECT * FROM export_jobs WHERE tenant_id = ? AND status = 'cleanup_failed'").all(String(tenantId))
    : db.prepare("SELECT * FROM export_jobs WHERE status = 'cleanup_failed'").all();
  let reconciledCount = 0;
  for (const row of failedCleanupRows) {
    if (_inFlightExports.has(row.id) || _inFlightDownloads.has(row.id)) continue;
    try {
      removePathVerified(row.artifact_path, { label: "export_artifact" });
      removePathVerified(row.staging_dir, { label: "export_staging" });
      db.prepare(`
        UPDATE export_jobs
        SET status = 'expired', artifact_path = NULL, staging_dir = NULL, updated_at = ?
        WHERE id = ? AND status = 'cleanup_failed'
      `).run(ts, row.id);
      reconciledCount += 1;
    } catch (err) {
      failedCleanupCount += 1;
      const msg = String(err?.message || err || "export_cleanup_failed").slice(0, 240);
      db.prepare(`
        UPDATE export_jobs
        SET error_code = 'export_cleanup_failed', error_message = ?, updated_at = ?
        WHERE id = ? AND status = 'cleanup_failed'
      `).run(msg, ts, row.id);
    }
  }

  // 重启对账：若上次进程在 queued/running/downloading 期间意外崩溃，将其收敛并清理残留文件
  const staleActive = tenantId
    ? db
        .prepare("SELECT * FROM export_jobs WHERE tenant_id = ? AND status IN ('queued', 'running', 'downloading')")
        .all(String(tenantId))
    : db.prepare("SELECT * FROM export_jobs WHERE status IN ('queued', 'running', 'downloading')").all();
  for (const row of staleActive) {
    if (_inFlightExports.has(row.id) || _inFlightDownloads.has(row.id)) continue;
    if (row.status === "downloading" && Number(row.expires_at) > ts) continue;
    try {
      removePathVerified(row.artifact_path, { label: "export_artifact" });
      removePathVerified(row.staging_dir, { label: "export_staging" });
      db.prepare(`
        UPDATE export_jobs
        SET status = ?, error_code = COALESCE(error_code, 'interrupted'), artifact_path = NULL, staging_dir = NULL, updated_at = ?
        WHERE id = ? AND status = ?
      `).run(row.status === "downloading" ? "expired" : "failed", ts, row.id, row.status);
      reconciledCount += 1;
    } catch (err) {
      failedCleanupCount += 1;
      const msg = String(err?.message || err || "export_cleanup_failed").slice(0, 240);
      db.prepare(`
        UPDATE export_jobs
        SET status = 'cleanup_failed', error_code = 'export_cleanup_failed', error_message = ?, updated_at = ?
        WHERE id = ? AND status = ?
      `).run(msg, ts, row.id, row.status);
    }
  }

  // 仅全局巡检（未限定 tenantId）时扫描共享导出目录的孤儿文件，避免单户请求误触其他租户的在途产物
  if (!tenantId && exportsDir && fs.existsSync(exportsDir)) {
    const activeFiles = new Set(
      db
        .prepare(`
          SELECT artifact_path
          FROM export_jobs
          WHERE status IN ('queued', 'running', 'ready', 'downloading', 'cleanup_failed')
            AND artifact_path IS NOT NULL
        `)
        .all()
        .map((r) => path.resolve(String(r.artifact_path)))
    );
    try {
      for (const ent of fs.readdirSync(exportsDir, { withFileTypes: true })) {
        const full = path.resolve(exportsDir, ent.name);
        if (ent.name === ".staging") {
          if (_inFlightExports.size === 0) {
            removePathSafe(full);
          }
          continue;
        }
        if (ent.isFile() && ent.name.endsWith(".tar.gz") && !activeFiles.has(full)) {
          removePathSafe(full);
        }
      }
    } catch {}
  }

  return { expiredCount, reconciledCount, failedCleanupCount };
}

export function serializeExportJob(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    status: String(row.status),
    format: String(row.format || EXPORT_FORMAT_NAME),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    cutoff_at: row.cutoff_at != null ? Number(row.cutoff_at) : null,
    expires_at: Number(row.expires_at),
    size_bytes: row.size_bytes != null ? Number(row.size_bytes) : null,
    sha256: row.sha256 || null,
    file_count: row.file_count != null ? Number(row.file_count) : null,
    blob_count: row.blob_count != null ? Number(row.blob_count) : null,
    downloaded_at: row.downloaded_at != null ? Number(row.downloaded_at) : null,
    error_code: row.error_code || null,
    error_message: row.error_message || null,
  };
}

export function serializeDeletionJob(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    slug: String(row.slug || ""),
    status: String(row.status),
    requested_at: Number(row.requested_at),
    updated_at: Number(row.updated_at),
    completed_at: row.completed_at != null ? Number(row.completed_at) : null,
    primary_storage_purged: Boolean(row.primary_storage_purged),
    backup_purge_deadline_at: Number(row.backup_purge_deadline_at),
    error_code: row.error_code || null,
    error_message: row.error_message || null,
  };
}

// 租户删除主流程：冻结 -> 撤权/升 session_epoch -> 落盘独立防复活墓碑 -> 取消导出 -> 停止连接池 -> 清除主存。
export function startTenantDeletion({
  db,
  tenant,
  pool,
  configDir,
  exportsDir = null,
  tombstoneDir = null,
  backupRetentionDays = DEFAULT_BACKUP_RETENTION_DAYS,
  reason = "user_requested",
  now = () => Date.now(),
} = {}) {
  ensureDataTables(db);
  const resolvedConfigDir = assertSafeTenantDir(configDir);
  const resolvedExportsDir = exportsDir ? path.resolve(exportsDir) : defaultExportsDir(resolvedConfigDir);
  const resolvedTombstonePath = resolveTombstoneLedgerPath(tombstoneDir || defaultTombstoneDir(resolvedConfigDir));
  const ts = Math.trunc(Number(now()) || Date.now());
  const tenantId = String(tenant.id);
  const slug = String(tenant.slug || "");
  const ownerUserId = String(tenant.owner_user_id || "");
  const nextEpoch = Math.max(1, Math.trunc(Number(tenant.session_epoch || 0))) + 1;
  const backupPurgeDeadlineAt = ts + Math.max(1, Number(backupRetentionDays) || DEFAULT_BACKUP_RETENTION_DAYS) * 86400 * 1000;

  let existingJob = null;
  let createdJob = null;
  let resumedFromFailed = false;

  runPlatformTx(db, () => {
    const prev = db.prepare("SELECT * FROM deletion_jobs WHERE tenant_id = ?").get(tenantId);
    if (prev) {
      if (prev.status !== "failed" || _inFlightDeletions.has(tenantId)) {
        existingJob = prev;
        return;
      }
      // 失败态可恢复重试：保持租户冻结（deleting）并沿用原删除作业 ID 重新执行清理校验
      applyTenantStateToPlatformDb(db, {
        tenantId,
        slug,
        state: "deleting",
        sessionEpoch: nextEpoch,
        clearOwner: false,
        now: ts,
      });
      db.prepare(`
        UPDATE export_jobs
        SET status = 'canceled', error_code = 'tenant_deleting', error_message = '租户已进入删除流程',
            updated_at = ?
        WHERE tenant_id = ? AND status IN ('queued', 'running', 'ready', 'downloading')
      `).run(ts, tenantId);
      db.prepare(`
        UPDATE deletion_jobs
        SET status = 'running', primary_storage_purged = 0, error_code = NULL, error_message = NULL, updated_at = ?
        WHERE id = ? AND status = 'failed'
      `).run(ts, prev.id);
      recordDataAudit(db, {
        tenantId,
        actorId: ownerUserId,
        action: "tenant_delete_retried",
        outcome: "accepted",
        detail: `job_id=${prev.id}; slug=${slug}`,
        now: ts,
      });
      createdJob = db.prepare("SELECT * FROM deletion_jobs WHERE id = ?").get(prev.id);
      resumedFromFailed = true;
      return;
    }

    // 1) 冻结租户、升级 session_epoch 使所有会话立刻失效，并清除唤醒索引
    applyTenantStateToPlatformDb(db, {
      tenantId,
      slug,
      state: "deleting",
      sessionEpoch: nextEpoch,
      clearOwner: false,
      now: ts,
    });

    // 2) 写入平台防复活墓碑，永久保留 slug 不可复用标记
    db.prepare(`
      INSERT INTO deletion_tombstones (tenant_id, slug, owner_user_id, session_epoch, reason, deleted_at, revoked_before)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id) DO UPDATE SET
        session_epoch = MAX(deletion_tombstones.session_epoch, excluded.session_epoch),
        deleted_at = MIN(deletion_tombstones.deleted_at, excluded.deleted_at),
        revoked_before = MAX(deletion_tombstones.revoked_before, excluded.revoked_before)
    `).run(tenantId, slug, ownerUserId, nextEpoch, String(reason || "user_requested"), ts, ts);

    // 3) 取消所有在途与就绪导出作业（保留 artifact_path / staging_dir 直至实际删除校验通过，便于失败恢复）
    db.prepare(`
      UPDATE export_jobs
      SET status = 'canceled', error_code = 'tenant_deleting', error_message = '租户已进入删除流程',
          updated_at = ?
      WHERE tenant_id = ? AND status IN ('queued', 'running', 'ready', 'downloading')
    `).run(ts, tenantId);

    // 4) 登记删除作业与审计日志
    const jobId = `del_${crypto.randomBytes(12).toString("hex")}`;
    db.prepare(`
      INSERT INTO deletion_jobs (
        id, tenant_id, owner_user_id, slug, status, primary_storage_purged,
        backup_purge_deadline_at, requested_at, updated_at
      ) VALUES (?, ?, ?, ?, 'running', 0, ?, ?, ?)
    `).run(jobId, tenantId, ownerUserId, slug, backupPurgeDeadlineAt, ts, ts);

    recordDataAudit(db, {
      tenantId,
      actorId: ownerUserId,
      action: "tenant_delete_requested",
      outcome: "accepted",
      detail: `slug=${slug}; session_epoch=${nextEpoch}`,
      now: ts,
    });

    createdJob = db.prepare("SELECT * FROM deletion_jobs WHERE id = ?").get(jobId);
  });

  if (existingJob) {
    return { idempotent: true, job: serializeDeletionJob(existingJob) };
  }

  // 同步落盘独立追加式墓碑账本（fsync），确保即便下一步停电或从旧灾备恢复也绝不复活该用户
  if (!resumedFromFailed) {
    appendTombstoneRecord(resolvedTombstonePath, {
      type: "tenant_deleted",
      tenant_id: tenantId,
      slug,
      owner_user_id: ownerUserId,
      session_epoch: nextEpoch,
      deleted_at: ts,
      revoked_before: ts,
      revoke_oauth: true,
      reason,
      recorded_at: ts,
    });
  }

  // 立刻向本户在途导出与下载发送中止信号（绝不触碰其它租户）
  cancelPendingExportJobs(tenantId);
  cancelPendingDownloadJobs(tenantId);

  const jobId = createdJob.id;
  const workPromise = (async () => {
    try {
      // 等待本户在途导出与下载退出，确保不会重新往已删除目录读写或竞争删除临时文件
      for (const entry of [..._inFlightExports.values()]) {
        if (entry.tenantId === tenantId) {
          await entry.promise.catch(() => {});
        }
      }
      for (const entry of [..._inFlightDownloads.values()]) {
        if (entry.tenantId === tenantId) {
          await entry.promise.catch(() => {});
        }
      }

      // 严格清理并校验本户所有导出产物与暂存目录，确认不存在后再清空记录路径
      const pendingExportRows = db
        .prepare(`
          SELECT id, artifact_path, staging_dir
          FROM export_jobs
          WHERE tenant_id = ? AND (artifact_path IS NOT NULL OR staging_dir IS NOT NULL)
        `)
        .all(tenantId);
      const clearExpPathsStmt = db.prepare(
        "UPDATE export_jobs SET artifact_path = NULL, staging_dir = NULL, updated_at = ? WHERE id = ?"
      );
      for (const r of pendingExportRows) {
        if (r.artifact_path) {
          removePathVerified(r.artifact_path, { label: "export_artifact" });
        }
        if (r.staging_dir) {
          removePathVerified(r.staging_dir, { label: "export_staging" });
        }
        clearExpPathsStmt.run(Math.trunc(Number(now()) || Date.now()), r.id);
      }

      // 停止本户运行时、断开 SSE/长轮询/设备连接并关库
      if (pool && typeof pool.suspend === "function") {
        await pool.suspend(tenantId);
      }

      // 原子改名隔离后再严格删除并校验本户主存储目录与专属隔离目录（严禁误删其它租户）
      const parentDir = path.dirname(resolvedConfigDir);
      const quarantinePrefix = deletionQuarantinePrefix(tenantId);
      if (pathExistsNoFollow(resolvedConfigDir)) {
        const quarantineDir = path.join(
          parentDir,
          `${quarantinePrefix}${crypto.randomBytes(6).toString("hex")}`
        );
        let targetToPurge = resolvedConfigDir;
        try {
          fs.renameSync(resolvedConfigDir, quarantineDir);
          targetToPurge = quarantineDir;
        } catch (renameErr) {
          if (pathExistsNoFollow(quarantineDir)) {
            targetToPurge = quarantineDir;
          } else if (!pathExistsNoFollow(resolvedConfigDir)) {
            targetToPurge = null;
          } else if (renameErr?.code !== "ENOENT") {
            targetToPurge = resolvedConfigDir;
          }
        }
        if (targetToPurge) {
          removePathVerified(targetToPurge, { label: "tenant_primary_storage" });
        }
      }

      // 清理本租户历史失败遗留的专属隔离目录（跳过符号链接，仅匹配本 tenantId 哈希前缀）
      if (fs.existsSync(parentDir)) {
        for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
          if (!ent.name.startsWith(quarantinePrefix) || ent.isSymbolicLink()) continue;
          removePathVerified(path.join(parentDir, ent.name), { label: "tenant_quarantine_storage" });
        }
      }

      // 最终强校验：确认本户主目录、本户专属隔离目录与本户导出产物均彻底清零，才允许标记 primary_storage_purged=1
      if (pathExistsNoFollow(resolvedConfigDir)) {
        const err = new Error("租户主存储目录清理校验失败，目录仍存在");
        err.code = "primary_storage_purge_failed";
        throw err;
      }
      if (fs.existsSync(parentDir)) {
        for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
          if (ent.name.startsWith(quarantinePrefix) && !ent.isSymbolicLink()) {
            const err = new Error(`租户隔离目录清理校验失败，仍有残留: ${ent.name}`);
            err.code = "primary_storage_purge_failed";
            throw err;
          }
        }
      }
      const leftoverExpCount = Number(
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM export_jobs WHERE tenant_id = ? AND (artifact_path IS NOT NULL OR staging_dir IS NOT NULL)"
          )
          .get(tenantId)?.cnt || 0
      );
      if (leftoverExpCount > 0) {
        const err = new Error(`仍有 ${leftoverExpCount} 条本户导出临时路径未完成清理`);
        err.code = "export_artifact_purge_failed";
        throw err;
      }

      const doneTs = Math.trunc(Number(now()) || Date.now());
      runPlatformTx(db, () => {
        applyTenantStateToPlatformDb(db, {
          tenantId,
          slug,
          state: "deleted",
          sessionEpoch: nextEpoch,
          clearOwner: true,
          now: doneTs,
        });
        db.prepare(`
          UPDATE deletion_jobs
          SET status = 'completed', primary_storage_purged = 1, error_code = NULL, error_message = NULL,
              completed_at = ?, updated_at = ?
          WHERE id = ?
        `).run(doneTs, doneTs, jobId);
        recordDataAudit(db, {
          tenantId,
          actorId: ownerUserId,
          action: "tenant_delete_completed",
          outcome: "ok",
          detail: `primary_storage_purged=1; backup_purge_deadline_at=${backupPurgeDeadlineAt}`,
          now: doneTs,
        });
      });
    } catch (err) {
      const failTs = Math.trunc(Number(now()) || Date.now());
      const msg = String(err?.message || err || "tenant_delete_failed").slice(0, 240);
      try {
        runPlatformTx(db, () => {
          // 清理失败时保持租户处于 deleting 冻结态，严禁误标 primary_storage_purged=1 或 deleted
          applyTenantStateToPlatformDb(db, {
            tenantId,
            slug,
            state: "deleting",
            sessionEpoch: nextEpoch,
            clearOwner: false,
            now: failTs,
          });
          db.prepare(`
            UPDATE deletion_jobs
            SET status = 'failed', primary_storage_purged = 0, error_code = ?, error_message = ?, updated_at = ?
            WHERE id = ?
          `).run(String(err?.code || "primary_storage_purge_failed"), msg, failTs, jobId);
          recordDataAudit(db, {
            tenantId,
            actorId: ownerUserId,
            action: "tenant_delete_failed",
            outcome: "error",
            detail: msg,
            now: failTs,
          });
        });
      } catch {}
    } finally {
      _inFlightDeletions.delete(tenantId);
    }
  })();

  _inFlightDeletions.set(tenantId, { jobId, promise: workPromise });
  return { idempotent: false, resumed: resumedFromFailed, job: serializeDeletionJob(createdJob), promise: workPromise };
}

// ---- HTTP 工具函数（零外部依赖）----

function setSecurityHeaders(res, extra = {}) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) res.setHeader(k, String(v));
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  setSecurityHeaders(res, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.byteLength,
    ...extraHeaders,
  });
  res.statusCode = status;
  res.end(body);
  return true;
}

function sendError(res, status, code, zhMessage, enMessage, extra = {}, extraHeaders = {}) {
  return sendJson(
    res,
    status,
    {
      ok: false,
      code,
      error: zhMessage,
      error_en: enMessage,
      ...extra,
    },
    extraHeaders
  );
}

async function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  if (req && req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === "string") return req.body.trim() ? JSON.parse(req.body) : {};
  }
  const chunks = [];
  let total = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.byteLength;
    if (total > maxBytes) {
      const err = new Error("请求体过大");
      err.statusCode = 413;
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    const err = new Error("无效的 JSON 请求体");
    err.statusCode = 400;
    err.code = "invalid_json";
    throw err;
  }
}

function getEffectiveTenantState(db, tenant) {
  const tid = String(tenant?.id || "");
  if (db) {
    const tomb = db.prepare("SELECT 1 FROM deletion_tombstones WHERE tenant_id = ? LIMIT 1").get(tid);
    if (tomb) {
      const job = db.prepare("SELECT status FROM deletion_jobs WHERE tenant_id = ? LIMIT 1").get(tid);
      return job?.status === "completed" ? "deleted" : "deleting";
    }
  }
  return String(tenant?.state || "active").toLowerCase();
}

// 门户数据路由主入口：只处理 /api/cloud/exports* 与 /api/cloud/delete。
// 门户已验证平台本人身份与 CSRF；本入口强制校验 reauthenticated === true 与跨户隔离。
export async function handleData({
  req,
  res,
  db,
  tenant,
  pool,
  configDir,
  reauthenticated,
  exportsDir = null,
  tombstoneDir = null,
  exportTtlMs = DEFAULT_EXPORT_TTL_MS,
  backupRetentionDays = DEFAULT_BACKUP_RETENTION_DAYS,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  maxConcurrentPerTenant = DEFAULT_MAX_CONCURRENT_EXPORTS_PER_TENANT,
  maxConcurrentGlobal = DEFAULT_MAX_CONCURRENT_EXPORTS_GLOBAL,
  maxReadyPerTenant = DEFAULT_MAX_READY_EXPORTS_PER_TENANT,
  getAvailableBytes = null,
  now = () => Date.now(),
} = {}) {
  const url = new URL(String(req?.url || "/"), "http://cloud.local");
  const pathname = url.pathname;
  const method = String(req?.method || "GET").toUpperCase();

  const isExportsRoot = pathname === "/api/cloud/exports";
  const exportDetailMatch = /^\/api\/cloud\/exports\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
  const exportDownloadMatch = /^\/api\/cloud\/exports\/([A-Za-z0-9_-]{8,64})\/download$/.exec(pathname);
  const isDeleteRoute = pathname === "/api/cloud/delete";

  if (!isExportsRoot && !exportDetailMatch && !exportDownloadMatch && !isDeleteRoute) {
    // 若属于 /api/cloud/exports/* 但格式非法，返回 404；非本入口路径返回 false 交由门户其他路由处理
    if (pathname.startsWith("/api/cloud/exports/")) {
      return sendError(res, 404, "export_not_found", "导出作业不存在", "Export job not found.");
    }
    return false;
  }

  if (!tenant || !tenant.id) {
    return sendError(res, 401, "unauthenticated", "未登录或缺少租户上下文", "Authentication and tenant context required.");
  }

  // 所有导出、查询、下载与删除端点均强制近期重新验证身份
  if (reauthenticated !== true) {
    return sendError(
      res,
      403,
      "reauthentication_required",
      "此敏感操作需要近期重新验证本人身份",
      "Recent re-authentication is required for this sensitive operation."
    );
  }

  ensureDataTables(db);
  const tenantId = String(tenant.id);
  const resolvedConfigDir = assertSafeTenantDir(configDir);
  const resolvedExportsDir = exportsDir ? path.resolve(exportsDir) : defaultExportsDir(resolvedConfigDir);
  const resolvedTombstoneDir = tombstoneDir ? path.resolve(tombstoneDir) : defaultTombstoneDir(resolvedConfigDir);
  const currentNow = () => Math.trunc(Number(now()) || Date.now());

  // 每次进入前顺手清理本户已过期的临时导出产物
  purgeExpiredExports({ db, exportsDir: resolvedExportsDir, tenantId, now: currentNow() });

  // ---- 1. /api/cloud/exports ----
  if (isExportsRoot) {
    if (method === "GET") {
      const rows = db
        .prepare("SELECT * FROM export_jobs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 20")
        .all(tenantId);
      return sendJson(res, 200, {
        ok: true,
        exports: rows.map(serializeExportJob),
      });
    }

    if (method !== "POST") {
      return sendError(res, 405, "method_not_allowed", "不支持的请求方法", "Method not allowed.", {}, { Allow: "GET, POST" });
    }

    const effectiveState = getEffectiveTenantState(db, tenant);
    if (effectiveState === "deleting" || effectiveState === "deleted") {
      return sendError(
        res,
        effectiveState === "deleted" ? 410 : 409,
        effectiveState === "deleted" ? "tenant_deleted" : "tenant_deleting",
        "当前中台已进入删除流程，无法创建导出",
        "Cannot create an export because this hub is being deleted or has been deleted."
      );
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendError(
        res,
        err.statusCode || 400,
        err.code || "invalid_json",
        err.message || "请求体无效",
        "Invalid JSON request body."
      );
    }

    const rawIdemKey = String(req.headers?.["idempotency-key"] || body.idempotency_key || "").trim();
    if (rawIdemKey.length > 128) {
      return sendError(res, 400, "invalid_idempotency_key", "幂等键过长", "Idempotency key is too long.");
    }

    const ts = currentNow();

    // 幂等检查：相同 (tenant_id, idempotency_key) 且未失效时直接返回既有作业
    if (rawIdemKey) {
      const existing = db
        .prepare("SELECT * FROM export_jobs WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1")
        .get(tenantId, rawIdemKey);
      if (existing) {
        return sendJson(res, 202, {
          ok: true,
          idempotent: true,
          export: serializeExportJob(existing),
        });
      }
    }

    // 磁盘余量检查（低于 1.5 GiB 返回 507）
    const disk = checkAvailableDiskSpace(resolvedExportsDir, minFreeBytes, getAvailableBytes);
    if (!disk.ok) {
      return sendError(
        res,
        507,
        "insufficient_storage",
        "主机临时导出空间不足，请稍后重试",
        "Insufficient temporary storage space for export; please retry later."
      );
    }

    let createdRow = null;
    let rejection = null;
    const ttlMs = Math.max(60_000, Math.trunc(Number(exportTtlMs) || DEFAULT_EXPORT_TTL_MS));
    const jobId = `exp_${crypto.randomBytes(12).toString("hex")}`;
    const artifactPath = path.join(resolvedExportsDir, `${jobId}.tar.gz`);

    runPlatformTx(db, () => {
      if (rawIdemKey) {
        const dup = db
          .prepare("SELECT * FROM export_jobs WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1")
          .get(tenantId, rawIdemKey);
        if (dup) {
          createdRow = dup;
          rejection = { idempotent: true };
          return;
        }
      }

      const tenantActive = Number(
        db
          .prepare("SELECT COUNT(*) AS cnt FROM export_jobs WHERE tenant_id = ? AND status IN ('queued', 'running')")
          .get(tenantId)?.cnt || 0
      );
      if (tenantActive >= maxConcurrentPerTenant) {
        rejection = {
          status: 429,
          code: "export_in_progress",
          zh: "已有导出作业正在生成，请等待当前作业完成",
          en: "An export job is already in progress for this hub.",
          retryAfter: 10,
        };
        return;
      }

      const tenantReady = Number(
        db
          .prepare("SELECT COUNT(*) AS cnt FROM export_jobs WHERE tenant_id = ? AND status = 'ready' AND expires_at > ?")
          .get(tenantId, ts)?.cnt || 0
      );
      if (tenantReady >= maxReadyPerTenant) {
        rejection = {
          status: 429,
          code: "export_quota_reached",
          zh: "未下载的导出包数量已达上限，请先下载或等待过期后再申请",
          en: "Too many unconsumed export bundles exist; download one or wait for expiry.",
          retryAfter: 30,
        };
        return;
      }

      const globalActive = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM export_jobs WHERE status IN ('queued', 'running')").get()?.cnt || 0
      );
      if (globalActive >= maxConcurrentGlobal) {
        rejection = {
          status: 503,
          code: "export_busy",
          zh: "导出队列正忙，请稍后重试",
          en: "Export queue is busy; please retry shortly.",
          retryAfter: 15,
        };
        return;
      }

      db.prepare(`
        INSERT INTO export_jobs (
          id, tenant_id, owner_user_id, slug, idempotency_key,
          status, format, artifact_path, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `).run(
        jobId,
        tenantId,
        String(tenant.owner_user_id || ""),
        String(tenant.slug || ""),
        rawIdemKey || null,
        EXPORT_FORMAT_NAME,
        artifactPath,
        ts,
        ts,
        ts + ttlMs
      );
      recordDataAudit(db, {
        tenantId,
        actorId: String(tenant.owner_user_id || ""),
        action: "export_requested",
        outcome: "accepted",
        detail: `job_id=${jobId}`,
        now: ts,
      });
      createdRow = db.prepare("SELECT * FROM export_jobs WHERE id = ?").get(jobId);
    });

    if (rejection?.idempotent) {
      return sendJson(res, 202, {
        ok: true,
        idempotent: true,
        export: serializeExportJob(createdRow),
      });
    }
    if (rejection) {
      return sendError(
        res,
        rejection.status,
        rejection.code,
        rejection.zh,
        rejection.en,
        {},
        rejection.retryAfter ? { "Retry-After": String(rejection.retryAfter) } : {}
      );
    }

    // 异步执行快照、脱敏与流式打包，调用方立刻拿到 202 作业句柄
    const controller = new AbortController();
    const runPromise = (async () => {
      try {
        const startTs = currentNow();
        const started = db
          .prepare("UPDATE export_jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'")
          .run(startTs, jobId);
        if (Number(started.changes || 0) === 0 || controller.signal.aborted) {
          return;
        }

        const result = await createTenantExportSnapshot({
          tenant,
          pool,
          configDir: resolvedConfigDir,
          outputPath: artifactPath,
          stagingRoot: path.join(resolvedExportsDir, ".staging"),
          now: currentNow,
          signal: controller.signal,
        });

        const finishTs = currentNow();
        const updated = db
          .prepare(`
            UPDATE export_jobs
            SET status = 'ready',
                cutoff_at = ?,
                size_bytes = ?,
                sha256 = ?,
                file_count = ?,
                blob_count = ?,
                artifact_path = ?,
                expires_at = ?,
                updated_at = ?
            WHERE id = ? AND status = 'running'
          `)
          .run(
            result.cutoff_at,
            result.size_bytes,
            result.sha256,
            result.file_count,
            result.blob_count,
            result.archivePath,
            finishTs + ttlMs,
            finishTs,
            jobId
          );

        if (Number(updated.changes || 0) === 0) {
          // 若打包期间租户进入删除流程被取消，立刻校验删除刚生成的产物；若清理失败保留 artifact_path 交由删除恢复收尾
          try {
            removePathVerified(result.archivePath, { label: "export_artifact" });
            db.prepare("UPDATE export_jobs SET artifact_path = NULL, updated_at = ? WHERE id = ?")
              .run(finishTs, jobId);
          } catch {}
          return;
        }

        recordDataAudit(db, {
          tenantId,
          actorId: String(tenant.owner_user_id || ""),
          action: "export_ready",
          outcome: "ok",
          detail: `job_id=${jobId}; bytes=${result.size_bytes}; blobs=${result.blob_count}`,
          now: finishTs,
        });
      } catch (err) {
        let artifactCleaned = true;
        try {
          removePathVerified(artifactPath, { label: "export_artifact" });
        } catch {
          artifactCleaned = false;
        }
        const failTs = currentNow();
        const isAborted = err?.code === "ABORT_ERR" || controller.signal.aborted;
        const safeCode = isAborted ? "export_canceled" : String(err?.code || "export_failed");
        const safeMsg = isAborted ? "导出作业已取消" : String(err?.message || "导出失败").slice(0, 200);
        try {
          db.prepare(`
            UPDATE export_jobs
            SET status = ?, error_code = ?, error_message = ?,
                artifact_path = CASE WHEN ? = 1 THEN NULL ELSE artifact_path END,
                staging_dir = NULL, updated_at = ?
            WHERE id = ? AND status IN ('queued', 'running')
          `).run(isAborted ? "canceled" : "failed", safeCode, safeMsg, artifactCleaned ? 1 : 0, failTs, jobId);
          recordDataAudit(db, {
            tenantId,
            actorId: String(tenant.owner_user_id || ""),
            action: isAborted ? "export_canceled" : "export_failed",
            outcome: isAborted ? "canceled" : "error",
            detail: `job_id=${jobId}; code=${safeCode}`,
            now: failTs,
          });
        } catch {}
      } finally {
        _inFlightExports.delete(jobId);
      }
    })();

    _inFlightExports.set(jobId, { tenantId, controller, promise: runPromise });
    return sendJson(res, 202, {
      ok: true,
      export: serializeExportJob(createdRow),
    });
  }

  // ---- 2. GET /api/cloud/exports/:id ----
  if (exportDetailMatch) {
    if (method !== "GET") {
      return sendError(res, 405, "method_not_allowed", "不支持的请求方法", "Method not allowed.", {}, { Allow: "GET" });
    }
    const jobId = exportDetailMatch[1];
    // 严格按 tenant_id 隔离，跨户一律返回 404 防探测
    const row = db
      .prepare("SELECT * FROM export_jobs WHERE id = ? AND tenant_id = ? LIMIT 1")
      .get(jobId, tenantId);
    if (!row) {
      return sendError(res, 404, "export_not_found", "导出作业不存在", "Export job not found.");
    }
    return sendJson(res, 200, {
      ok: true,
      export: serializeExportJob(row),
    });
  }

  // ---- 3. POST /api/cloud/exports/:id/download ----
  if (exportDownloadMatch) {
    // 禁止 GET 永久公网下载链接，强制 POST + 单次消费
    if (method !== "POST") {
      return sendError(
        res,
        405,
        "method_not_allowed",
        "导出包仅允许通过 POST 单次受控下载",
        "Export downloads must use POST for single-use controlled delivery.",
        {},
        { Allow: "POST" }
      );
    }

    const jobId = exportDownloadMatch[1];
    const effectiveState = getEffectiveTenantState(db, tenant);
    if (effectiveState === "deleting" || effectiveState === "deleted") {
      return sendError(
        res,
        410,
        "tenant_deleted",
        "该中台已进入删除或已删除，导出包不可下载",
        "This hub is deleted or being deleted; export download is no longer available."
      );
    }

    const ts = currentNow();
    let claimResult = null;
    runPlatformTx(db, () => {
      const row = db
        .prepare("SELECT * FROM export_jobs WHERE id = ? AND tenant_id = ? LIMIT 1")
        .get(jobId, tenantId);
      if (!row) {
        claimResult = { error: [404, "export_not_found", "导出作业不存在", "Export job not found."] };
        return;
      }
      if (ACTIVE_EXPORT_STATUSES.has(row.status)) {
        claimResult = { error: [409, "export_not_ready", "导出包尚未生成完成", "Export bundle is still being prepared."] };
        return;
      }
      if (row.status === "downloaded" || row.status === "downloading" || row.status === "cleanup_failed") {
        claimResult = {
          error: [410, "export_already_downloaded", "导出包已被下载（单次有效），如需再次下载请重新申请导出", "Export bundle was already downloaded (single-use); please request a new export."],
        };
        return;
      }
      if (row.status === "expired" || row.status === "failed" || row.status === "canceled" || Number(row.expires_at) <= ts) {
        const stalePath = row.artifact_path;
        let cleanupErr = null;
        if (stalePath) {
          try {
            removePathVerified(stalePath, { label: "export_artifact" });
          } catch (err) {
            cleanupErr = err;
          }
        }
        if (cleanupErr) {
          db.prepare(
            "UPDATE export_jobs SET status = 'cleanup_failed', error_code = 'export_cleanup_failed', error_message = ?, updated_at = ? WHERE id = ?"
          ).run(String(cleanupErr?.message || cleanupErr).slice(0, 240), ts, jobId);
        } else {
          db.prepare("UPDATE export_jobs SET status = ?, artifact_path = NULL, updated_at = ? WHERE id = ?")
            .run(row.status === "ready" ? "expired" : row.status, ts, jobId);
        }
        claimResult = {
          error: [410, "export_expired", "导出包已过期或失效，请重新申请导出", "Export bundle has expired or is unavailable; please request a new export."],
        };
        return;
      }

      const upd = db
        .prepare(`
          UPDATE export_jobs
          SET status = 'downloading', downloaded_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'ready' AND expires_at > ?
        `)
        .run(ts, ts, jobId, tenantId, ts);
      if (Number(upd.changes || 0) === 0) {
        claimResult = {
          error: [410, "export_already_downloaded", "导出包已被消费，请重新申请导出", "Export bundle has already been consumed; please request a new export."],
        };
        return;
      }
      claimResult = { row };
    });

    if (claimResult.error) {
      return sendError(res, ...claimResult.error);
    }

    const row = claimResult.row;
    const artifactPath = String(row.artifact_path || "");
    if (!artifactPath || !fs.existsSync(artifactPath)) {
      db.prepare("UPDATE export_jobs SET status = 'expired', artifact_path = NULL, updated_at = ? WHERE id = ?")
        .run(currentNow(), jobId);
      return sendError(
        res,
        410,
        "export_expired",
        "导出临时文件已清理，请重新申请导出",
        "Export artifact is no longer available; please request a new export."
      );
    }

    const stat = fs.statSync(artifactPath);
    const filename = `a2a-hub-export-${safeSlugForFilename(tenant.slug)}-${jobId.slice(-8)}.tar.gz`;
    setSecurityHeaders(res, {
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": stat.size,
      ...(row.sha256 ? { "X-Export-SHA256": row.sha256 } : {}),
    });
    res.statusCode = 200;

    // 受控单次流式下发（1 字节尾缓冲）：
    // - 保持恒定内存流式传输与背压，在发出最后 1 字节满足 Content-Length 前先关闭读流、校验删除临时文件并更新库态；
    // - 客户端收齐 Content-Length 时文件清理与状态落库均已确定完成，彻底消除竞态；
    // - 若清理失败则保留 artifact_path 记录可恢复的 cleanup_failed 状态并中断响应，绝不误报成功；
    // - 客户端断流或租户删除中止时同样关闭读流并校验清理。
    const rs = fs.createReadStream(artifactPath);
    let aborted = false;
    let finalizePromise = null;
    const finalizeDownload = (completed) => {
      if (finalizePromise) return finalizePromise;
      finalizePromise = (async () => {
        await closeReadableStream(rs);
        const effectiveCompleted = Boolean(completed) && !aborted && !res.destroyed && !req.aborted && res.writable;
        const doneTs = currentNow();
        let cleanupErr = null;
        try {
          removePathVerified(artifactPath, { label: "export_artifact" });
        } catch (err) {
          cleanupErr = err;
        }
        if (cleanupErr) {
          const msg = String(cleanupErr?.message || cleanupErr || "export_cleanup_failed").slice(0, 240);
          try {
            db.prepare(`
              UPDATE export_jobs
              SET status = 'cleanup_failed',
                  error_code = 'export_cleanup_failed',
                  error_message = ?,
                  updated_at = ?
              WHERE id = ?
            `).run(msg, doneTs, jobId);
            recordDataAudit(db, {
              tenantId,
              actorId: String(tenant.owner_user_id || ""),
              action: "export_cleanup_failed",
              outcome: "error",
              detail: `job_id=${jobId}; ${msg}`,
              now: doneTs,
            });
          } catch {}
          return { ok: false, error: cleanupErr };
        }
        try {
          if (effectiveCompleted) {
            db.prepare(`
              UPDATE export_jobs
              SET status = 'downloaded', artifact_path = NULL, error_code = NULL, error_message = NULL, updated_at = ?
              WHERE id = ?
            `).run(doneTs, jobId);
            recordDataAudit(db, {
              tenantId,
              actorId: String(tenant.owner_user_id || ""),
              action: "export_downloaded",
              outcome: "ok",
              detail: `job_id=${jobId}`,
              now: doneTs,
            });
          } else {
            db.prepare(`
              UPDATE export_jobs
              SET status = 'expired', error_code = 'download_interrupted', error_message = '下载连接中断，临时文件已清理，请重新申请导出',
                  artifact_path = NULL, updated_at = ?
              WHERE id = ?
            `).run(doneTs, jobId);
            recordDataAudit(db, {
              tenantId,
              actorId: String(tenant.owner_user_id || ""),
              action: "export_download_aborted",
              outcome: "aborted",
              detail: `job_id=${jobId}`,
              now: doneTs,
            });
          }
        } catch (dbErr) {
          return { ok: false, error: dbErr };
        }
        return { ok: true, completed: effectiveCompleted };
      })();
      return finalizePromise;
    };

    let triggerAbort = () => {
      aborted = true;
    };

    const downloadPromise = new Promise((resolve) => {
      let settled = false;
      let pendingTail = null;
      let ending = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        rs.off("data", onData);
        rs.off("end", onEnd);
        rs.off("error", onStreamErr);
        res.off("drain", onDrain);
        res.off("close", onResClose);
        res.off("error", onResErr);
        res.off("finish", onResFinish);
        resolve();
      };

      const handleAbort = () => {
        aborted = true;
        rs.off("data", onData);
        rs.off("end", onEnd);
        rs.pause();
        finalizeDownload(false).finally(finish);
      };

      triggerAbort = () => {
        aborted = true;
        try {
          if (!res.writableEnded && !res.destroyed) res.destroy();
        } catch {}
        handleAbort();
      };

      const onDrain = () => {
        if (!aborted && !ending) rs.resume();
      };

      const onData = (rawChunk) => {
        if (aborted || ending) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.byteLength === 0) return;
        let ok = true;
        if (pendingTail) {
          ok = res.write(pendingTail) && ok;
        }
        if (chunk.byteLength > 1) {
          ok = res.write(chunk.subarray(0, chunk.byteLength - 1)) && ok;
        }
        pendingTail = Buffer.from([chunk[chunk.byteLength - 1]]);
        if (!ok) {
          rs.pause();
        }
      };

      const onEnd = () => {
        if (aborted || ending) return;
        ending = true;
        if (res.destroyed || req.aborted || !res.writable) {
          handleAbort();
          return;
        }
        finalizeDownload(true).then((result) => {
          if (aborted || res.destroyed || req.aborted) {
            finish();
            return;
          }
          if (!result?.ok) {
            // 清理校验失败时不发出最后 1 字节，避免客户端误认为下载与清理均已成功
            if (!res.headersSent) {
              sendError(
                res,
                500,
                "export_cleanup_failed",
                "导出临时文件清理校验失败，已记录可恢复状态",
                "Failed to verify cleanup of temporary export artifact; recovery state recorded."
              );
              finish();
              return;
            }
            try {
              res.destroy();
            } catch {}
            finish();
            return;
          }
          if (!result.completed) {
            try {
              if (!res.writableEnded && !res.destroyed) res.destroy();
            } catch {}
            finish();
            return;
          }
          if (!res.writableEnded) {
            if (pendingTail && pendingTail.byteLength > 0) {
              res.end(pendingTail);
            } else {
              res.end();
            }
          } else {
            finish();
          }
        });
      };

      const onResFinish = () => {
        if (finalizePromise) {
          finalizePromise.finally(finish);
        } else {
          finalizeDownload(true).finally(finish);
        }
      };

      const onResClose = () => {
        if (!res.writableEnded || !ending) {
          handleAbort();
        } else if (finalizePromise) {
          finalizePromise.finally(finish);
        } else {
          finish();
        }
      };

      const onResErr = () => handleAbort();
      const onStreamErr = () => {
        try {
          if (!res.writableEnded && !res.destroyed) res.destroy();
        } catch {}
        handleAbort();
      };

      res.on("drain", onDrain);
      res.once("finish", onResFinish);
      res.once("close", onResClose);
      res.once("error", onResErr);
      rs.on("data", onData);
      rs.once("end", onEnd);
      rs.once("error", onStreamErr);
    });

    _inFlightDownloads.set(jobId, { tenantId, abort: () => triggerAbort(), promise: downloadPromise });
    try {
      await downloadPromise;
    } finally {
      _inFlightDownloads.delete(jobId);
    }
    return true;
  }

  // ---- 4. /api/cloud/delete ----
  if (isDeleteRoute) {
    if (method === "GET") {
      const row = db.prepare("SELECT * FROM deletion_jobs WHERE tenant_id = ? LIMIT 1").get(tenantId);
      return sendJson(res, 200, {
        ok: true,
        deletion: serializeDeletionJob(row),
      });
    }

    if (method !== "POST") {
      return sendError(res, 405, "method_not_allowed", "不支持的请求方法", "Method not allowed.", {}, { Allow: "GET, POST" });
    }

    // 重复删除请求直接返回已有删除作业；若此前因清理失败停留在 failed，则允许经确认后重新触发恢复清理
    const existingDel = db.prepare("SELECT * FROM deletion_jobs WHERE tenant_id = ? LIMIT 1").get(tenantId);
    if (existingDel && existingDel.status !== "failed") {
      return sendJson(res, 202, {
        ok: true,
        idempotent: true,
        deletion: serializeDeletionJob(existingDel),
      });
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendError(
        res,
        err.statusCode || 400,
        err.code || "invalid_json",
        err.message || "请求体无效",
        "Invalid JSON request body."
      );
    }

    // 显式二次确认：必须 confirm === true 且 confirm_slug 精确匹配本户 slug
    const confirmed = body.confirm === true && String(body.confirm_slug || "").trim() === String(tenant.slug || "");
    if (!confirmed) {
      return sendError(
        res,
        400,
        "delete_confirmation_required",
        "请明确确认删除并核对当前中台标识（需传入 confirm: true 与匹配的 confirm_slug）",
        "Explicit confirmation is required: pass confirm: true and matching confirm_slug."
      );
    }

    const started = startTenantDeletion({
      db,
      tenant,
      pool,
      configDir: resolvedConfigDir,
      exportsDir: resolvedExportsDir,
      tombstoneDir: resolvedTombstoneDir,
      backupRetentionDays,
      reason: String(body.reason || "user_requested").slice(0, 120),
      now: currentNow,
    });

    return sendJson(res, 202, {
      ok: true,
      ...(started.idempotent ? { idempotent: true } : {}),
      deletion: started.job,
    });
  }

  return false;
}

if (!isMainThread && workerData?.action === "sanitize") {
  try {
    const stats = sanitizeExportDatabase(workerData.rawSnapshotPath, workerData.cleanDbPath, {
      cutoffAt: workerData.cutoffAt,
      validBlobIds: new Set(workerData.validBlobIds),
    });
    parentPort.postMessage({ stats });
  } catch (err) {
    parentPort.postMessage({ error: { message: err?.message || String(err), code: err?.code || "export_sanitization_failed" } });
  }
}
