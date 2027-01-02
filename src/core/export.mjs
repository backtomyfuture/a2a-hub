// 个人自部署单户数据迁移内核（Issue #75 A5）：停写一致快照、凭据清理、清单哈希、附件校验与空目录原子恢复。
// 仅使用 Node >= 24 内置模块与主仓既有核心常量，零外部运行时依赖。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { DAEMON_VERSION } from "./config.mjs";
import { acquireDaemonLock, readDaemonLockState } from "./daemon-lock.mjs";
import { extractSecretParamKeys } from "./http-check.mjs";
import { isEnLocale } from "./i18n.mjs";
import { extractTarGzArchive, sha256File, writeTarGzArchive } from "./tar-gz.mjs";
import { FILE_ID_RE } from "../store/files.mjs";
import { CURRENT_SCHEMA_VERSION } from "../store/schema.mjs";

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_FORMAT_NAME = "a2a-hub-export-v1.tar.gz";
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const WORKFLOW_PROTECTED_FILE_GRACE_MS = 30 * 24 * 3600 * 1000;

const ALLOWED_META_KEYS = new Set(["schema_version", "seq"]);
const FORBIDDEN_META_PREFIXES = [
  "mcp_sub:",
  "pair:session:",
  "join:code:",
  "pending_advance:",
  "pending_hook:",
  "hook_dedup:",
];
const FORBIDDEN_ARCHIVE_EXACT_NAMES = new Set([
  "server.secret",
  "approval_key.pem",
  "app.env",
  "config.json",
  "workers.json",
  "t3-mcp-auth.json",
  "daemon.lock",
  "daemon.log",
  "hub_runtime.json",
  "hub.db-wal",
  "hub.db-shm",
]);
const FORBIDDEN_ARCHIVE_PREFIXES = ["runs/", "sessions/"];
const REQUIRED_CORE_TABLES = [
  "meta",
  "devices",
  "agents",
  "tasks",
  "workflow_runs",
  "messages",
  "schedules",
  "files",
  "file_links",
  "oauth_clients",
  "oauth_grants",
  "idempotency",
  "tasks_fts",
  "messages_fts",
];

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|auth|authorization|cookie|credential|cred|private[_-]?key|bearer|webhook[_-]?secret|webhook[_-]?url|bark[_-]?url|bot[_-]?token|token[_-]?salt|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?key|dsn|signature|approval[_-]?link|approval[_-]?token)(?:$|[_-])/i;
const SENSITIVE_HEADER_RE =
  /(?:^|[-_])(?:auth(?:orization)?|cookie|set-cookie|token|secret|api[-_]?key|apikey|key|passwd|password|credential|cred|signature|session)(?:$|[-_])/i;
const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(?:token|api[_-]?key|apikey|key|secret|auth|sig|signature|password|passwd|pwd|code|session|jwt|bearer|credential|cred)(?:$|[_-])/i;
const SECRET_PLACEHOLDER_ONLY_RE =
  /^(?:Bearer\s+|Basic\s+|Token\s+|ApiKey\s+)?\{\s*secret:params\.[A-Za-z0-9_.-]+\s*\}$/i;
const LITERAL_SECRET_VALUE_RE =
  /(?:^|\b)(?:ah_(?:oa|or|hk|tok|dev|ag|ow|own|owner|join)_[A-Za-z0-9._-]{6,}|whsec_[A-Za-z0-9+/=]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}=*)/i;

const TERMINAL_TASK_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const ACTIVE_WORKFLOW_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);
const ACTIVE_COORDINATOR_STATUSES = new Set(["running", "waiting_subtasks"]);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function msg(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

function makeCodedError(code, message, cause = null) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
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

const WIN_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WIN_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 600, 1000];

async function renameWithWinRetry(src, dest, { beforeRetry = null } = {}) {
  const retryable = process.platform === "win32";
  const maxAttempts = retryable ? WIN_RENAME_RETRY_DELAYS_MS.length + 1 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if (!retryable || !WIN_TRANSIENT_RENAME_CODES.has(err?.code) || attempt >= WIN_RENAME_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, WIN_RENAME_RETRY_DELAYS_MS[attempt]));
      if (typeof beforeRetry === "function") beforeRetry();
    }
  }
}

function removePathSafe(targetPath) {
  if (!targetPath) return;
  try {
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

function isForbiddenArchiveEntry(entryPath) {
  const clean = String(entryPath || "");
  if (FORBIDDEN_ARCHIVE_EXACT_NAMES.has(clean)) return true;
  if (clean.startsWith("hub.db.bak-")) return true;
  return FORBIDDEN_ARCHIVE_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

function assertSafeConfigDir(configDir, { requireExists = true, locale = "zh-CN" } = {}) {
  if (!configDir || typeof configDir !== "string" || !configDir.trim()) {
    throw makeCodedError(
      "invalid_config_dir",
      msg(locale, "缺少有效的配置目录路径", "Missing a valid configuration directory path")
    );
  }
  const resolved = path.resolve(configDir);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  if (resolved === root || resolved === home) {
    throw makeCodedError(
      "unsafe_config_dir",
      msg(locale, `拒绝操作受保护的系统目录: ${resolved}`, `Refusing to operate on protected system directory: ${resolved}`)
    );
  }
  if (pathExistsNoFollow(resolved)) {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw makeCodedError(
        "invalid_config_dir",
        msg(
          locale,
          `配置目录不能是符号链接或非目录: ${resolved}`,
          `Configuration directory must not be a symlink or non-directory: ${resolved}`
        )
      );
    }
  } else if (requireExists) {
    throw makeCodedError(
      "source_dir_missing",
      msg(locale, `源配置目录不存在: ${resolved}`, `Source configuration directory does not exist: ${resolved}`)
    );
  }
  return resolved;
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
      // 去重账本是业务状态，必须原样保留以避免迁移后重复触发。
      if (k === "_seen_ids" && !secretKeys.has(k)) { nextParams[k] = v; continue; }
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
    cleared_pair_sessions: 0,
    cleared_join_codes: 0,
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
    paused_tasks_by_state: {
      submitted: 0,
      working: 0,
      "input-required": 0,
      "auth-required": 0,
    },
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
      // 1. meta 白名单清理：只保留 schema_version 与 seq，彻底清除 mcp_sub:*、pair:session:*、pending_advance:*、pending_hook:* 等
      const metaRows = db.prepare("SELECT key FROM meta").all();
      const delMetaStmt = db.prepare("DELETE FROM meta WHERE key = ?");
      for (const r of metaRows) {
        const k = String(r.key || "");
        if (ALLOWED_META_KEYS.has(k)) continue;
        delMetaStmt.run(k);
        stats.cleared_meta_keys += 1;
        if (k.startsWith("mcp_sub:")) stats.cleared_mcp_subscriptions += 1;
        else if (k.startsWith("pair:session:")) stats.cleared_pair_sessions += 1;
        else if (k.startsWith("join:code:")) stats.cleared_join_codes += 1;
        else if (k.startsWith("pending_advance:")) stats.cleared_pending_advances += 1;
        else if (k.startsWith("pending_hook:") || k.startsWith("hook_dedup:")) stats.cleared_pending_hooks += 1;
      }

      // 2. 清除全部 OAuth 授权与动态客户端登记
      stats.cleared_oauth_grants = Number(db.prepare("DELETE FROM oauth_grants").run().changes || 0);
      stats.cleared_oauth_clients = Number(db.prepare("DELETE FROM oauth_clients").run().changes || 0);

      // 3. 清除全部幂等、一次性审批链接与配对兑换记录
      stats.cleared_idempotency = Number(db.prepare("DELETE FROM idempotency").run().changes || 0);

      // 4. 清除设备令牌并停用设备
      stats.cleared_device_tokens = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM devices WHERE token_hash IS NOT NULL AND token_hash != ''").get()?.cnt || 0
      );
      stats.disabled_devices = Number(
        db.prepare("UPDATE devices SET token_hash = NULL, token_prefix = '', enabled = 0").run().changes || 0
      );

      // 5. 清除 Agent 令牌、Webhook 门铃地址与密钥、metadata.wake 等配置并停用
      const agentRows = db.prepare("SELECT id, kind, token_hash, webhook_url, webhook_secret, transport, metadata_json FROM agents").all();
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
        if (ag.kind !== "device-worker" && ag.kind !== "controller") {
          cleanMeta.migrated_needs_reconnect = true;
        }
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

      // 8. 暂停所有非终态任务（submitted / working / input-required / auth-required）并停止活跃负责人协作链，
      // 确保恢复后既不被设备认领、也不触发 reclaimStale / expireApprovals / reconcilePendingFindings 自动重放。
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
        const prevState = String(t.state || "");
        const isTerminal = TERMINAL_TASK_STATES.has(prevState);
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
          if (Object.prototype.hasOwnProperty.call(stats.paused_tasks_by_state, prevState)) {
            stats.paused_tasks_by_state[prevState] += 1;
          }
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
      // 历史终态及活动行也可能保留认领令牌，不应把执行期凭据带到新实例。
      db.exec("UPDATE tasks SET claim_token = NULL WHERE claim_token IS NOT NULL; UPDATE task_activities SET claim_token = '' WHERE claim_token != '';");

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
      throw makeCodedError("export_db_corrupt", `清理后数据库完整性检查失败: ${JSON.stringify(check)}`);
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
      throw makeCodedError("export_db_corrupt", `导出库最终完整性检查失败: ${JSON.stringify(verify)}`);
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

export function buildEmbeddedRestoreReadme({ cutoffIso, exportedIso, blobCount, sanitization = {} }) {
  const pausedTasks = Number(sanitization.paused_tasks || 0);
  const pausedWorkflows = Number(sanitization.paused_workflow_runs || 0);
  const disabledSchedules = Number(sanitization.disabled_schedules || 0);

  return [
    "# a2a-hub 数据迁移与恢复说明 / Data Export & Restore Guide",
    "",
    `- 数据一致性截止时间 (Cutoff): \`${cutoffIso}\``,
    `- 导出完成时间 (Exported): \`${exportedIso}\``,
    `- 有效附件数量 (Valid Blobs): ${blobCount}`,
    `- 已暂停定时任务 (Paused Schedules): ${disabledSchedules}`,
    `- 已暂停在途任务 (Paused In-Flight Tasks): ${pausedTasks}`,
    `- 已暂停活跃协作流 (Paused Workflows): ${pausedWorkflows}`,
    "",
    "## 安全边界 / Security Notice",
    "",
    "1. 本导出包已排除 `server.secret`、`approval_key.pem`、`app.env`、`config.json`、`workers.json`、`t3-mcp-auth.json`、`runs/` 与 `sessions/`，并清空数据库中的设备/助手 Token、OAuth 客户端与授权、配对会话、一次性审批链接记录、Webhook 门铃、MCP Events 订阅、HTTP 前置检查密钥与事件触发器盐值。",
    "2. **任务正文、消息与附件内容由您自行输入或产出，仍可能包含您粘贴过的敏感信息**，请将导出包妥善存放在受保护的私有介质中。",
    "3. 恢复后全部定时任务、设备与助手默认为停用态，所有非终态任务与活跃协作流均已收敛为 `canceled` 防重放，离线打开副本不会自动派单或外发通知。",
    "",
    "## 1. 在新中台控制台导入 / Import via New Hub Console",
    "",
    "1. 在全新空实例（尚未创建业务任务、定时、协作流、附件、远端电脑或独立助手）上打开 Web 控制台。",
    "2. 进入右上角「设置 → 数据迁移」，选择本 `.tar.gz` 迁移包并确认导入。",
    "3. 控制台会流式解包并在临时目录完成校验（`manifest.json`、`SHA256SUMS`、SQLite 完整性、Schema 版本、附件哈希与脱敏不变量）；校验失败不会改动现有数据。",
    "4. 校验通过后将自动切换数据库与附件并热重载运行时，HTTP 监听端口与当前机主登录会话保持不变。",
    "",
    "## 2. 离线核对 / Verify Data",
    "",
    "- 导入完成后先在控制台核对历史任务、消息、全文检索、附件下载与已暂停的在途任务/协作流。",
    "- 本包不含旧 `server.secret` 与 `app.env`，新中台保留自身的机主口令与加密密钥，旧口令、旧 Cookie、旧设备/助手令牌、旧 OAuth 与旧审批链接均自动失效。",
    "",
    "## 3. 重新连接电脑与助手，再恢复定时 / Re-Connect Devices & Resume Schedules",
    "",
    "1. **先确认旧中台已停止**，禁止源库与新实例同时运行同一条定时任务。",
    "2. 重新连接原电脑：在「助手与电脑」中打开标有「待重新连接」的电脑卡片或详情，点击「重新连接」生成一次性接入命令（10 分钟有效），并在该电脑终端粘贴执行；重连会保留原名称、简介与备注、轮换设备凭据并恢复启用，再按需检查工具与工作区根目录。",
    "3. 独立/云端助手需重新完成 MCP OAuth 授权或重设访问令牌。",
    "4. 按需补回外部通知（`app.env`）、HTTP 前置检查密钥与事件触发器令牌，核对被暂停的在途任务后再在「自动化」页点击「全部恢复」或逐项恢复定时任务。",
    "",
  ].join("\n");
}

function pinBlobFile(srcPath, destPath) {
  const lst = fs.lstatSync(srcPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makeCodedError("unsafe_blob_path", `附件路径不能是符号链接或非常规文件: ${path.basename(srcPath)}`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  try {
    fs.linkSync(srcPath, destPath);
  } catch (err) {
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

function validateExportOutputPath(outputPath, locale = "zh-CN") {
  if (!outputPath || typeof outputPath !== "string" || !outputPath.trim()) {
    throw makeCodedError(
      "invalid_output_path",
      msg(locale, "缺少导出文件路径", "Missing output archive path")
    );
  }
  const resolvedOut = path.resolve(outputPath);
  if (pathExistsNoFollow(resolvedOut)) {
    const lst = fs.lstatSync(resolvedOut);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      throw makeCodedError(
        "unsafe_output_path",
        msg(
          locale,
          `导出目标不能是符号链接或目录: ${resolvedOut}`,
          `Export output path must not be a symlink or directory: ${resolvedOut}`
        )
      );
    }
    throw makeCodedError(
      "output_already_exists",
      msg(
        locale,
        `导出文件已存在，为防误覆盖已拒绝写入: ${resolvedOut}`,
        `Export output file already exists; refusing to overwrite: ${resolvedOut}`
      )
    );
  }
  return resolvedOut;
}

function collectSnapshotMetadataAndPinBlobs({
  snapDb,
  resolvedConfigDir,
  pinnedBlobsRoot,
  cutoffAt,
  locale,
  checkAbort,
}) {
  const integrity = snapDb.prepare("PRAGMA integrity_check").get();
  if (String(integrity?.integrity_check || "").toLowerCase() !== "ok") {
    throw makeCodedError(
      "source_db_corrupt",
      msg(
        locale,
        `源数据库完整性检查失败，无法导出: ${JSON.stringify(integrity)}`,
        `Source database integrity check failed: ${JSON.stringify(integrity)}`
      )
    );
  }

  // 从源库 meta 表核实真实 schema_version，避免盲填 CURRENT_SCHEMA_VERSION 误导恢复校验。
  const rawSchemaRow = snapDb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const parsedSchemaVersion = Number(rawSchemaRow?.value);
  if (!Number.isInteger(parsedSchemaVersion) || parsedSchemaVersion < 1) {
    throw makeCodedError(
      "source_db_schema_invalid",
      msg(
        locale,
        `源数据库缺少有效的 schema_version 元数据: ${rawSchemaRow?.value ?? "missing"}`,
        `Source database is missing a valid schema_version metadata entry: ${rawSchemaRow?.value ?? "missing"}`
      )
    );
  }
  if (parsedSchemaVersion > CURRENT_SCHEMA_VERSION) {
    throw makeCodedError(
      "source_db_unsupported_schema",
      msg(
        locale,
        `源数据库 Schema 版本 (v${parsedSchemaVersion}) 高于当前程序支持上限 (v${CURRENT_SCHEMA_VERSION})，请升级后再导出`,
        `Source database schema version (v${parsedSchemaVersion}) exceeds this build's supported max (v${CURRENT_SCHEMA_VERSION}); upgrade before exporting`
      )
    );
  }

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

  const pinnedBlobs = [];
  const validBlobIds = new Set();
  const srcBlobsDir = path.join(resolvedConfigDir, "files", "blobs");
  for (const f of candidateFiles) {
    checkAbort();
    const fid = String(f.id || "");
    if (!FILE_ID_RE.test(fid)) throw makeCodedError("invalid_blob_id", `Invalid attachment ID: ${fid}`);
    const relBlob = path.posix.join("files", "blobs", fid.slice(0, 2), fid);
    const srcBlobPath = path.join(srcBlobsDir, fid.slice(0, 2), fid);
    if (!pathExistsNoFollow(srcBlobPath)) {
      throw makeCodedError("missing_blob", msg(locale, `源附件缺失: ${fid}`, `Source attachment is missing: ${fid}`));
    }
    const destBlobPath = path.join(pinnedBlobsRoot, fid.slice(0, 2), fid);
    pinBlobFile(srcBlobPath, destBlobPath);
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

  return { sourceSchemaVersion: parsedSchemaVersion, pinnedBlobs, validBlobIds };
}

async function finalizeAndWriteExportArchive({
  rawSnapshotPath,
  cleanDbPath,
  cutoffAt,
  sourceSchemaVersion,
  pinnedBlobs,
  validBlobIds,
  resolvedOut,
  now,
  signal,
  locale,
  sourceLabel,
  checkAbort,
}) {
  checkAbort();
  const sanitizationStats = sanitizeExportDatabase(rawSnapshotPath, cleanDbPath, {
    cutoffAt,
    validBlobIds,
  });
  // 立刻清除含原始凭据字节的未脱敏快照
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
    if (
      !Number.isSafeInteger(b.declared_size) || b.declared_size < 0 || info.size_bytes !== b.declared_size ||
      !SHA256_HEX_RE.test(b.declared_sha256) || info.sha256 !== b.declared_sha256
    ) {
      throw makeCodedError(
        "blob_checksum_mismatch",
        msg(
          locale,
          `源附件内容与数据库哈希不一致，拒绝导出损坏附件: ${b.id}`,
          `Source attachment checksum/size mismatch with hub.db; refusing to export corrupted blob: ${b.id}`
        )
      );
    }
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
    cutoffIso,
    exportedIso,
    blobCount: blobManifestItems.length,
    sanitization: sanitizationStats,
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
    schema_version: sourceSchemaVersion,
    source: {
      mode: "self-hosted",
      ...(sourceLabel ? { label: String(sourceLabel).slice(0, 64) } : {}),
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
      zh: "已清理全部中台与节点凭据、OAuth、配对与审批链接并暂停定时与在途任务；任务正文、消息与附件由用户自行写入，仍可能包含您粘贴过的敏感信息，请妥善保管并核对后再重新授权。",
      en: "All Hub/node credentials, OAuth grants, pairing sessions, approval links, webhooks, and MCP subscriptions have been stripped, and schedules/in-flight tasks have been paused. User-authored task bodies and attachments may still contain secrets you entered; store securely and verify before re-authorizing.",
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
  const archive = await writeTarGzArchive(resolvedOut, entries, { signal, noOverwrite: true });
  return {
    ok: true,
    archivePath: archive.path,
    size_bytes: archive.size_bytes,
    sha256: archive.sha256,
    cutoff_at: cutoffAt,
    exported_at: exportedAt,
    file_count: entries.length,
    blob_count: blobManifestItems.length,
    manifest,
  };
}

// 在线热导出（控制台数据迁移）：无需停机或获取 daemon.lock，仅在 SQLite Backup + 固定附件窗口内持有 FileStore exportHold。
export async function exportLiveHubToArchive({
  store,
  fileStore,
  configDir,
  outputPath,
  stagingRoot = null,
  now = () => Date.now(),
  signal = null,
  locale = "zh-CN",
  sourceLabel = "",
} = {}) {
  if (!store?.db) {
    throw makeCodedError("invalid_store", msg(locale, "缺少可用的数据库实例", "Missing live HubStore database instance"));
  }
  const resolvedConfigDir = assertSafeConfigDir(configDir, { requireExists: true, locale });
  const resolvedOut = validateExportOutputPath(outputPath, locale);
  const checkAbort = () => {
    if (signal?.aborted) {
      throw makeCodedError("ABORT_ERR", msg(locale, "导出已取消", "Export aborted"));
    }
  };

  let stagingDir = "";
  let holdEntered = false;
  let snapDb = null;

  try {
    checkAbort();
    const baseStaging = stagingRoot ? path.resolve(stagingRoot) : os.tmpdir();
    fs.mkdirSync(baseStaging, { recursive: true, mode: 0o700 });
    stagingDir = fs.mkdtempSync(path.join(baseStaging, "ah-export-stage-"));
    const rawSnapshotPath = path.join(stagingDir, "raw-snapshot.db");
    const cleanDbPath = path.join(stagingDir, "hub.db");
    const pinnedBlobsRoot = path.join(stagingDir, "blobs");

    let cutoffAt = 0;
    let sourceSchemaVersion = CURRENT_SCHEMA_VERSION;
    let pinnedBlobs = [];
    let validBlobIds = new Set();

    // 仅在快照与附件固定窗口持有 exportHold；随后立刻释放，脱敏/校验/打包完全在 stagingDir 离线完成。
    if (typeof fileStore?.enterExportHold === "function") {
      fileStore.enterExportHold();
      holdEntered = true;
    }
    try {
      checkAbort();
      cutoffAt = Math.trunc(Number(now()) || Date.now());
      try { store.flushPresence?.(); } catch {}
      await sqliteBackup(store.db, rawSnapshotPath);

      snapDb = new DatabaseSync(rawSnapshotPath, { readOnly: true });
      const collected = collectSnapshotMetadataAndPinBlobs({
        snapDb,
        resolvedConfigDir,
        pinnedBlobsRoot,
        cutoffAt,
        locale,
        checkAbort,
      });
      sourceSchemaVersion = collected.sourceSchemaVersion;
      pinnedBlobs = collected.pinnedBlobs;
      validBlobIds = collected.validBlobIds;
    } finally {
      if (snapDb) {
        try { snapDb.close(); } catch {}
        snapDb = null;
      }
      if (holdEntered) {
        holdEntered = false;
        try { fileStore.leaveExportHold(); } catch {}
      }
    }

    return await finalizeAndWriteExportArchive({
      rawSnapshotPath,
      cleanDbPath,
      cutoffAt,
      sourceSchemaVersion,
      pinnedBlobs,
      validBlobIds,
      resolvedOut,
      now,
      signal,
      locale,
      sourceLabel,
      checkAbort,
    });
  } finally {
    if (holdEntered) {
      try { fileStore.leaveExportHold(); } catch {}
    }
    removePathSafe(stagingDir);
  }
}

// 停写导出：复用 daemon-lock 确保源中台未在运行，随后取 SQLite 一致性快照、固定有效附件、脱敏清理并流式打包。
export async function exportHubToArchive({
  configDir,
  outputPath,
  stagingRoot = null,
  now = () => Date.now(),
  signal = null,
  locale = "zh-CN",
  sourceLabel = "",
} = {}) {
  const resolvedConfigDir = assertSafeConfigDir(configDir, { requireExists: true, locale });
  const resolvedOut = validateExportOutputPath(outputPath, locale);

  const sourceDbPath = path.join(resolvedConfigDir, "hub.db");
  if (!pathExistsNoFollow(sourceDbPath)) {
    throw makeCodedError(
      "source_db_missing",
      msg(locale, `源目录中未找到 hub.db: ${sourceDbPath}`, `hub.db not found in source directory: ${sourceDbPath}`)
    );
  }
  const dbStat = fs.lstatSync(sourceDbPath);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw makeCodedError(
      "source_db_invalid",
      msg(locale, `源 hub.db 不能是符号链接或非常规文件: ${sourceDbPath}`, `Source hub.db must be a regular file: ${sourceDbPath}`)
    );
  }

  // 停写检查：先读锁状态，若已有存活守护进程则直接拒绝导出，避免热库写并发破坏一致性。
  const lockState = readDaemonLockState(resolvedConfigDir);
  if (lockState.status === "running") {
    throw makeCodedError(
      "daemon_running",
      msg(
        locale,
        `检测到该目录守护进程仍在运行 (pid=${lockState.pid})，请先停止服务完成停写后再导出`,
        `A daemon is currently running on this directory (pid=${lockState.pid}); stop it first for a write-stopped export`
      )
    );
  }

  const checkAbort = () => {
    if (signal?.aborted) {
      throw makeCodedError("ABORT_ERR", msg(locale, "导出已取消", "Export aborted"));
    }
  };

  let releaseLock = null;
  let stagingDir = "";

  try {
    checkAbort();
    try {
      releaseLock = acquireDaemonLock(resolvedConfigDir);
    } catch (err) {
      throw makeCodedError(
        "daemon_running",
        msg(
          locale,
          `无法获取停写锁，守护进程可能正在运行: ${err?.message || err}`,
          `Failed to acquire daemon lock (daemon may be running): ${err?.message || err}`
        ),
        err
      );
    }

    const baseStaging = stagingRoot ? path.resolve(stagingRoot) : os.tmpdir();
    fs.mkdirSync(baseStaging, { recursive: true });
    stagingDir = fs.mkdtempSync(path.join(baseStaging, "ah-export-stage-"));
    const rawSnapshotPath = path.join(stagingDir, "raw-snapshot.db");
    const cleanDbPath = path.join(stagingDir, "hub.db");
    const pinnedBlobsRoot = path.join(stagingDir, "blobs");

    let cutoffAt = 0;
    let sourceSchemaVersion = CURRENT_SCHEMA_VERSION;
    let pinnedBlobs = [];
    let validBlobIds = new Set();

    // --- 停写锁保护窗口：SQLite 一致性快照 + 固定有效附件 inode ---
    let directDb = null;
    let snapDb = null;
    try {
      checkAbort();
      cutoffAt = Math.trunc(Number(now()) || Date.now());
      directDb = new DatabaseSync(sourceDbPath);
      await sqliteBackup(directDb, rawSnapshotPath);
      directDb.close();
      directDb = null;

      snapDb = new DatabaseSync(rawSnapshotPath, { readOnly: true });
      const collected = collectSnapshotMetadataAndPinBlobs({
        snapDb,
        resolvedConfigDir,
        pinnedBlobsRoot,
        cutoffAt,
        locale,
        checkAbort,
      });
      sourceSchemaVersion = collected.sourceSchemaVersion;
      pinnedBlobs = collected.pinnedBlobs;
      validBlobIds = collected.validBlobIds;
    } finally {
      if (snapDb) {
        try { snapDb.close(); } catch {}
      }
      if (directDb) {
        try { directDb.close(); } catch {}
      }
      if (releaseLock) {
        const fn = releaseLock;
        releaseLock = null;
        fn();
      }
    }

    // --- 离线处理快照副本（不触碰源目录）---
    return await finalizeAndWriteExportArchive({
      rawSnapshotPath,
      cleanDbPath,
      cutoffAt,
      sourceSchemaVersion,
      pinnedBlobs,
      validBlobIds,
      resolvedOut,
      now,
      signal,
      locale,
      sourceLabel,
      checkAbort,
    });
  } finally {
    if (releaseLock) {
      try { releaseLock(); } catch {}
    }
    removePathSafe(stagingDir);
  }
}

function validateExtractedStagingDir(stagingDir, extracted, { locale = "zh-CN" } = {}) {
  const byName = new Map(extracted.entries.map((e) => [e.name, e]));

  for (const name of byName.keys()) {
    if (isForbiddenArchiveEntry(name)) {
      throw makeCodedError(
        "export_forbidden_file",
        msg(
          locale,
          `导出包包含禁止随迁的敏感或运行期文件: ${name}`,
          `Export archive contains forbidden credential or runtime file: ${name}`
        )
      );
    }
  }

  const manifestPath = path.join(stagingDir, "manifest.json");
  const sumsPath = path.join(stagingDir, "SHA256SUMS");
  const dbPath = path.join(stagingDir, "hub.db");
  if (!byName.has("manifest.json") || !byName.has("SHA256SUMS") || !byName.has("hub.db")) {
    throw makeCodedError(
      "export_incomplete",
      msg(
        locale,
        "导出包缺少必需文件 (manifest.json / SHA256SUMS / hub.db)",
        "Export archive is missing required files (manifest.json / SHA256SUMS / hub.db)"
      )
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw makeCodedError(
      "export_manifest_invalid",
      msg(locale, `manifest.json 解析失败: ${err?.message || err}`, `Failed to parse manifest.json: ${err?.message || err}`),
      err
    );
  }

  if (!isPlainObject(manifest) || manifest.format !== "a2a-hub-export-v1" || Number(manifest.format_version) !== EXPORT_FORMAT_VERSION) {
    throw makeCodedError(
      "export_unsupported_version",
      msg(
        locale,
        `不支持的导出包版本: ${manifest?.format} v${manifest?.format_version}`,
        `Unsupported export archive format/version: ${manifest?.format} v${manifest?.format_version}`
      )
    );
  }

  const schemaVer = Number(manifest.schema_version);
  if (!Number.isInteger(schemaVer) || schemaVer < 1 || schemaVer > CURRENT_SCHEMA_VERSION) {
    throw makeCodedError(
      "export_unsupported_schema",
      msg(
        locale,
        `导出包数据库 Schema 版本 (v${manifest.schema_version}) 超出当前程序支持范围 (v${CURRENT_SCHEMA_VERSION})`,
        `Export archive schema version (v${manifest.schema_version}) is unsupported by this build (max v${CURRENT_SCHEMA_VERSION})`
      )
    );
  }

  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw makeCodedError(
      "export_manifest_invalid",
      msg(locale, "manifest.files 清单缺失或为空", "manifest.files is missing or empty")
    );
  }

  // 1. 校验 manifest.files 与实际解包文件的严格 1:1 映射
  const declaredFiles = new Map();
  for (const item of manifest.files) {
    if (!isPlainObject(item) || typeof item.path !== "string" || !item.path) {
      throw makeCodedError("export_manifest_invalid", msg(locale, "manifest.files 包含非法条目", "manifest.files contains an invalid entry"));
    }
    if (declaredFiles.has(item.path)) {
      throw makeCodedError("export_manifest_invalid", msg(locale, `manifest.files 包含重复路径: ${item.path}`, `Duplicate path in manifest.files: ${item.path}`));
    }
    declaredFiles.set(item.path, item);
    const actual = byName.get(item.path);
    if (!actual) {
      throw makeCodedError(
        "export_file_missing",
        msg(locale, `导出包缺失清单文件: ${item.path}`, `Export archive is missing manifest file: ${item.path}`)
      );
    }
    if (actual.sha256 !== item.sha256 || actual.size !== Number(item.size_bytes)) {
      throw makeCodedError(
        "export_checksum_mismatch",
        msg(locale, `导出包文件哈希或大小不匹配: ${item.path}`, `Checksum or size mismatch for archive file: ${item.path}`)
      );
    }
  }

  for (const name of byName.keys()) {
    if (name === "manifest.json" || name === "SHA256SUMS") continue;
    if (!declaredFiles.has(name)) {
      throw makeCodedError(
        "export_unexpected_file",
        msg(locale, `导出包包含未在 manifest.files 中声明的文件: ${name}`, `Archive contains undeclared file not listed in manifest.files: ${name}`)
      );
    }
  }

  // 校验 manifest.database 与 hub.db 一致
  const dbActual = byName.get("hub.db");
  if (
    !isPlainObject(manifest.database) ||
    manifest.database.path !== "hub.db" ||
    manifest.database.sha256 !== dbActual.sha256 ||
    Number(manifest.database.size_bytes) !== dbActual.size
  ) {
    throw makeCodedError(
      "export_checksum_mismatch",
      msg(locale, "manifest.database 与 hub.db 校验不一致", "manifest.database does not match hub.db")
    );
  }

  // 2. 校验 SHA256SUMS 与包内所有非 SHA256SUMS 文件严格 1:1 匹配
  const sumLines = fs
    .readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const seenSumPaths = new Set();
  for (const line of sumLines) {
    const m = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line);
    if (!m) {
      throw makeCodedError(
        "export_checksum_mismatch",
        msg(locale, `SHA256SUMS 格式非法: ${line}`, `Malformed SHA256SUMS line: ${line}`)
      );
    }
    const [, expectedSha, filePath] = m;
    if (seenSumPaths.has(filePath)) {
      throw makeCodedError(
        "export_checksum_mismatch",
        msg(locale, `SHA256SUMS 包含重复条目: ${filePath}`, `Duplicate entry in SHA256SUMS: ${filePath}`)
      );
    }
    seenSumPaths.add(filePath);
    const actual = byName.get(filePath);
    if (!actual || actual.sha256 !== expectedSha) {
      throw makeCodedError(
        "export_checksum_mismatch",
        msg(locale, `SHA256SUMS 校验不匹配: ${filePath}`, `SHA256SUMS mismatch for: ${filePath}`)
      );
    }
  }
  for (const name of byName.keys()) {
    if (name === "SHA256SUMS") continue;
    if (!seenSumPaths.has(name)) {
      throw makeCodedError(
        "export_checksum_mismatch",
        msg(locale, `SHA256SUMS 缺少文件校验项: ${name}`, `SHA256SUMS is missing checksum entry for: ${name}`)
      );
    }
  }

  // 3. 校验 manifest.blobs 声明
  if (!Array.isArray(manifest.blobs)) {
    throw makeCodedError("export_manifest_invalid", msg(locale, "manifest.blobs 必须是数组", "manifest.blobs must be an array"));
  }
  const manifestBlobById = new Map();
  const manifestBlobPaths = new Set();
  for (const b of manifest.blobs) {
    if (!isPlainObject(b) || !FILE_ID_RE.test(String(b.id || ""))) {
      throw makeCodedError("export_manifest_invalid", msg(locale, "manifest.blobs 包含非法附件 ID", "manifest.blobs contains an invalid blob ID"));
    }
    const expectedRel = path.posix.join("files", "blobs", b.id.slice(0, 2), b.id);
    if (b.path !== expectedRel) {
      throw makeCodedError("export_manifest_invalid", msg(locale, `manifest.blobs 路径不规范: ${b.path}`, `Invalid blob path in manifest.blobs: ${b.path}`));
    }
    if (manifestBlobById.has(b.id)) {
      throw makeCodedError("export_manifest_invalid", msg(locale, `manifest.blobs 包含重复附件 ID: ${b.id}`, `Duplicate blob ID in manifest.blobs: ${b.id}`));
    }
    const actual = byName.get(expectedRel);
    if (!actual) {
      throw makeCodedError("export_file_missing", msg(locale, `导出包缺失附件文件: ${expectedRel}`, `Missing blob file in archive: ${expectedRel}`));
    }
    if (actual.sha256 !== b.sha256 || actual.size !== Number(b.size_bytes)) {
      throw makeCodedError("export_checksum_mismatch", msg(locale, `附件哈希校验失败: ${expectedRel}`, `Blob checksum mismatch: ${expectedRel}`));
    }
    manifestBlobById.set(b.id, b);
    manifestBlobPaths.add(expectedRel);
  }
  for (const name of byName.keys()) {
    if (name.startsWith("files/blobs/") && !manifestBlobPaths.has(name)) {
      throw makeCodedError(
        "export_unexpected_file",
        msg(locale, `导出包包含未登记的附件文件: ${name}`, `Archive contains undeclared blob file: ${name}`)
      );
    }
  }

  // 4. 校验 SQLite 完整性、核心表结构、FTS5、附件双向一致性与脱敏安全不变量
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  let counts;
  try {
    const integrity = checkDb.prepare("PRAGMA integrity_check").get();
    if (String(integrity?.integrity_check || "").toLowerCase() !== "ok") {
      throw makeCodedError(
        "export_db_corrupt",
        msg(
          locale,
          `恢复库 SQLite 完整性校验失败: ${JSON.stringify(integrity)}`,
          `SQLite integrity check failed: ${JSON.stringify(integrity)}`
        )
      );
    }

    const existingTables = new Set(
      checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
        .all()
        .map((r) => String(r.name))
    );
    for (const tbl of REQUIRED_CORE_TABLES) {
      if (!existingTables.has(tbl)) {
        throw makeCodedError(
          "export_db_corrupt",
          msg(locale, `导出库缺少核心数据表: ${tbl}`, `Exported database is missing required table: ${tbl}`)
        );
      }
    }

    const dbSchemaRow = checkDb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    const dbSchemaVer = Number(dbSchemaRow?.value);
    if (!Number.isInteger(dbSchemaVer) || dbSchemaVer !== schemaVer) {
      throw makeCodedError(
        "export_manifest_invalid",
        msg(
          locale,
          `manifest.schema_version (v${schemaVer}) 与 hub.db schema_version (v${dbSchemaRow?.value ?? "missing"}) 不一致`,
          `manifest.schema_version (v${schemaVer}) does not match hub.db schema_version (v${dbSchemaRow?.value ?? "missing"})`
        )
      );
    }

    // 校验 hub.db files 表与包内 blobs 严格一致
    const dbFiles = checkDb.prepare("SELECT id, size, sha256 FROM files").all();
    const seenDbFileIds = new Set();
    for (const row of dbFiles) {
      const fid = String(row.id || "");
      if (!FILE_ID_RE.test(fid)) {
        throw makeCodedError("export_db_corrupt", msg(locale, `数据库 files 表包含非法 file_id: ${fid}`, `Invalid file_id in hub.db files table: ${fid}`));
      }
      if (String(row.sha256 || "") === "pending") {
        throw makeCodedError("export_db_corrupt", msg(locale, `导出库不应包含未完成的 pending 文件记录: ${fid}`, `Exported database contains pending file record: ${fid}`));
      }
      seenDbFileIds.add(fid);
      const blobDecl = manifestBlobById.get(fid);
      const rel = path.posix.join("files", "blobs", fid.slice(0, 2), fid);
      const actual = byName.get(rel);
      if (!blobDecl || !actual) {
        throw makeCodedError(
          "export_file_missing",
          msg(locale, `数据库引用的附件在导出包中缺失: ${fid}`, `Attachment referenced by hub.db is missing from archive: ${fid}`)
        );
      }
      if (actual.size !== Number(row.size) || actual.sha256 !== String(row.sha256)) {
        throw makeCodedError(
          "export_checksum_mismatch",
          msg(locale, `附件与 hub.db files 表记录的哈希或大小不匹配: ${fid}`, `Attachment hash/size does not match hub.db files row: ${fid}`)
        );
      }
    }
    for (const fid of manifestBlobById.keys()) {
      if (!seenDbFileIds.has(fid)) {
        throw makeCodedError(
          "export_manifest_invalid",
          msg(locale, `manifest.blobs 中的附件未出现在 hub.db files 表: ${fid}`, `Blob listed in manifest.blobs is missing from hub.db files table: ${fid}`)
        );
      }
    }

    // 校验脱敏与防重放安全不变量
    const countOf = (sql) => Number(checkDb.prepare(sql).get()?.cnt || 0);
    const unsafeReasons = [];
    if (countOf("SELECT COUNT(*) AS cnt FROM oauth_grants") > 0) unsafeReasons.push("oauth_grants");
    if (countOf("SELECT COUNT(*) AS cnt FROM oauth_clients") > 0) unsafeReasons.push("oauth_clients");
    if (countOf("SELECT COUNT(*) AS cnt FROM idempotency") > 0) unsafeReasons.push("idempotency");
    if (countOf("SELECT COUNT(*) AS cnt FROM devices WHERE token_hash IS NOT NULL AND token_hash != ''") > 0) {
      unsafeReasons.push("devices.token_hash");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM devices WHERE enabled != 0") > 0) {
      unsafeReasons.push("enabled_devices");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM agents WHERE token_hash IS NOT NULL AND token_hash != ''") > 0) {
      unsafeReasons.push("agents.token_hash");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM agents WHERE enabled != 0") > 0) {
      unsafeReasons.push("enabled_agents");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM agents WHERE webhook_secret IS NOT NULL AND webhook_secret != ''") > 0) {
      unsafeReasons.push("agents.webhook_secret");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM agents WHERE webhook_url IS NOT NULL AND webhook_url != ''") > 0) {
      unsafeReasons.push("agents.webhook_url");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM schedules WHERE enabled != 0") > 0) {
      unsafeReasons.push("enabled_schedules");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM tasks WHERE state NOT IN ('completed', 'failed', 'canceled', 'rejected')") > 0) {
      unsafeReasons.push("non_terminal_tasks");
    }
    if (countOf("SELECT COUNT(*) AS cnt FROM workflow_runs WHERE status IN ('running', 'waiting_confirm', 'paused_error')") > 0) {
      unsafeReasons.push("active_workflow_runs");
    }
    const metaKeys = checkDb.prepare("SELECT key FROM meta").all().map((r) => String(r.key || ""));
    for (const k of metaKeys) {
      if (FORBIDDEN_META_PREFIXES.some((p) => k.startsWith(p))) {
        unsafeReasons.push(`meta:${k.split(":")[0]}`);
        break;
      }
    }
    if (unsafeReasons.length > 0) {
      throw makeCodedError(
        "export_unsanitized",
        msg(
          locale,
          `导出包数据库未通过脱敏与防重放安全检查 (${unsafeReasons.join(", ")})`,
          `Exported database failed sanitization / anti-replay safety checks (${unsafeReasons.join(", ")})`
        )
      );
    }

    counts = {
      devices: countOf("SELECT COUNT(*) AS cnt FROM devices"),
      agents: countOf("SELECT COUNT(*) AS cnt FROM agents"),
      tasks: countOf("SELECT COUNT(*) AS cnt FROM tasks"),
      messages: countOf("SELECT COUNT(*) AS cnt FROM messages"),
      workflows: countOf("SELECT COUNT(*) AS cnt FROM workflow_runs"),
      schedules: countOf("SELECT COUNT(*) AS cnt FROM schedules"),
      files: dbFiles.length,
      tasks_fts: countOf("SELECT COUNT(*) AS cnt FROM tasks_fts"),
      messages_fts: countOf("SELECT COUNT(*) AS cnt FROM messages_fts"),
    };
  } finally {
    try {
      checkDb.close();
    } catch {}
  }

  return {
    manifest,
    counts,
    entryCount: extracted.entries.length,
    totalBytes: extracted.total_bytes,
  };
}

// 检查当前中台是否处于可安全在线导入迁移的空状态（仅忽略本机自动生成的 hubDeviceId 与其下 local device-worker）。
export function inspectHubEmptyForImport(store, { hubDeviceId = "" } = {}) {
  const countOf = (sql, ...args) => {
    const stmt = typeof store.stmt === "function" ? store.stmt(sql) : store.db.prepare(sql);
    return Number(stmt.get(...args)?.cnt || 0);
  };
  const tasks = countOf("SELECT COUNT(*) AS cnt FROM tasks");
  const schedules = countOf("SELECT COUNT(*) AS cnt FROM schedules");
  const workflow_runs = countOf("SELECT COUNT(*) AS cnt FROM workflow_runs");
  const files = countOf("SELECT COUNT(*) AS cnt FROM files");
  const cleanHubId = String(hubDeviceId || "").trim();
  const remote_devices = cleanHubId
    ? countOf("SELECT COUNT(*) AS cnt FROM devices WHERE id != ?", cleanHubId)
    : countOf("SELECT COUNT(*) AS cnt FROM devices");
  const standalone_agents = countOf("SELECT COUNT(*) AS cnt FROM agents WHERE kind != 'device-worker'");
  const blockers = {
    tasks,
    schedules,
    workflow_runs,
    files,
    remote_devices,
    standalone_agents,
  };
  const can_import = Object.values(blockers).every((v) => v === 0);
  return { can_import, blockers };
}

// 在线导入预检：在临时目录完成解压、清单/哈希/SQLite/脱敏不变量与云配额校验，保留解包产物供热重载直接原子切换。
export async function validateImportArchiveForLiveHub(
  archivePath,
  {
    stagingDir = null,
    maxTotalBytes = MAX_ARCHIVE_BYTES,
    maxEntries = undefined,
    quotaBytes = null,
    locale = "zh-CN",
  } = {}
) {
  const resolvedArchive = path.resolve(String(archivePath || ""));
  const ownsStagingDir = !stagingDir;
  const targetDir = ownsStagingDir
    ? fs.mkdtempSync(path.join(os.tmpdir(), "ah-import-validate-"))
    : path.resolve(stagingDir);
  if (!ownsStagingDir) {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }
  try {
    const extracted = await extractTarGzArchive(resolvedArchive, targetDir, {
      ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      ...(maxEntries !== undefined ? { maxEntries } : {}),
    });
    const verified = validateExtractedStagingDir(targetDir, extracted, { locale });

    let totalBlobBytes = 0;
    for (const b of verified.manifest.blobs) {
      const sz = Number(b.size_bytes);
      if (!Number.isSafeInteger(sz) || sz < 0) {
        throw makeCodedError(
          "export_manifest_invalid",
          msg(locale, "manifest.blobs 包含非法 size_bytes", "manifest.blobs contains an invalid size_bytes value")
        );
      }
      totalBlobBytes += sz;
    }

    if (quotaBytes !== null && quotaBytes !== undefined) {
      const limit = Number(quotaBytes);
      if (Number.isFinite(limit) && limit >= 0 && totalBlobBytes > limit) {
        const err = makeCodedError(
          "file_quota_exceeded",
          msg(
            locale,
            `迁移包附件总大小 (${totalBlobBytes} bytes) 超出当前实例存储配额 (${limit} bytes)`,
            `Archive attachment size (${totalBlobBytes} bytes) exceeds this instance's storage quota (${limit} bytes)`
          )
        );
        err.statusCode = 413;
        throw err;
      }
    }

    return {
      ok: true,
      manifest: verified.manifest,
      counts: verified.counts,
      entryCount: verified.entryCount,
      totalBytes: verified.totalBytes,
      totalBlobBytes,
      stagedDbPath: path.join(targetDir, "hub.db"),
      stagedBlobsDir: path.join(targetDir, "files", "blobs"),
    };
  } finally {
    if (ownsStagingDir) {
      removePathSafe(targetDir);
    }
  }
}

// 离线校验导出归档（不修改任何业务目录），校验 TAR 安全边界、manifest、SHA256SUMS、附件一致性与 SQLite 完整性。
export async function verifyExportArchive(
  archivePath,
  { maxTotalBytes = undefined, maxEntries = undefined, locale = "zh-CN" } = {}
) {
  const resolvedArchive = path.resolve(String(archivePath || ""));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-export-verify-"));
  try {
    const extracted = await extractTarGzArchive(resolvedArchive, tmpDir, {
      ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      ...(maxEntries !== undefined ? { maxEntries } : {}),
    });
    const verified = validateExtractedStagingDir(tmpDir, extracted, { locale });
    const archiveHash = await sha256File(resolvedArchive);
    return {
      ok: true,
      archivePath: resolvedArchive,
      archive_sha256: archiveHash.sha256,
      archive_size_bytes: archiveHash.size_bytes,
      manifest: verified.manifest,
      counts: verified.counts,
      entryCount: verified.entryCount,
      totalBytes: verified.totalBytes,
    };
  } finally {
    removePathSafe(tmpDir);
  }
}

function ensureParentDirWithTracking(parentDir) {
  const created = [];
  const missing = [];
  let cur = path.resolve(parentDir);
  while (!pathExistsNoFollow(cur)) {
    missing.push(cur);
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    fs.mkdirSync(missing[i], { mode: 0o700 });
    created.push(missing[i]);
  }
  return created;
}

// 将迁出包原子恢复到不存在或严格为空的新目录：先解包到同文件系统临时目录并完成全部校验，通过后原子切换；失败丢弃临时目录不破坏原数据。
export async function restoreExportArchiveToDir(
  archivePath,
  targetDir,
  { maxTotalBytes = undefined, maxEntries = undefined, locale = "zh-CN" } = {}
) {
  const resolvedTarget = assertSafeConfigDir(targetDir, { requireExists: false, locale });

  let targetExistedEmpty = false;
  if (pathExistsNoFollow(resolvedTarget)) {
    const lst = fs.lstatSync(resolvedTarget);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw makeCodedError(
        "invalid_target_dir",
        msg(
          locale,
          `目标恢复路径不能是符号链接或文件: ${resolvedTarget}`,
          `Restore target path must not be a symlink or file: ${resolvedTarget}`
        )
      );
    }
    const lockState = readDaemonLockState(resolvedTarget);
    if (lockState.status === "running") {
      throw makeCodedError(
        "daemon_running",
        msg(
          locale,
          `目标目录存在运行中的守护进程 (pid=${lockState.pid})，拒绝恢复: ${resolvedTarget}`,
          `A daemon is currently running on target directory (pid=${lockState.pid}); refusing restore: ${resolvedTarget}`
        )
      );
    }
    const entries = fs.readdirSync(resolvedTarget);
    if (entries.length > 0) {
      throw makeCodedError(
        "target_not_empty",
        msg(
          locale,
          `目标恢复目录非空，拒绝覆盖已有数据: ${resolvedTarget}`,
          `Restore target directory is not empty; refusing to overwrite existing data: ${resolvedTarget}`
        )
      );
    }
    targetExistedEmpty = true;
  }

  // 在创建任何临时目录前先确认归档文件可读，避免缺失归档时产生多余父目录
  const resolvedArchive = path.resolve(String(archivePath || ""));
  let archiveStat;
  try {
    archiveStat = fs.statSync(resolvedArchive);
  } catch (err) {
    throw makeCodedError(
      "archive_not_found",
      msg(locale, `归档文件不存在或不可读取: ${resolvedArchive}`, `Export archive not found or unreadable: ${resolvedArchive}`),
      err
    );
  }
  if (!archiveStat.isFile()) {
    throw makeCodedError(
      "archive_invalid",
      msg(locale, `归档路径不是常规文件: ${resolvedArchive}`, `Export archive path is not a regular file: ${resolvedArchive}`)
    );
  }

  const parentDir = path.dirname(resolvedTarget);
  const createdAncestors = ensureParentDirWithTracking(parentDir);
  let stagingDir = "";
  let switched = false;

  try {
    stagingDir = fs.mkdtempSync(path.join(parentDir, ".ah-restore-stage-"));
    try {
      fs.chmodSync(stagingDir, 0o700);
    } catch {}

    const extracted = await extractTarGzArchive(resolvedArchive, stagingDir, {
      ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      ...(maxEntries !== undefined ? { maxEntries } : {}),
    });
    const verified = validateExtractedStagingDir(stagingDir, extracted, { locale });

    // 校验全部通过后再做原子切换
    if (!targetExistedEmpty) {
      const assertTargetStillAbsent = () => {
        if (pathExistsNoFollow(resolvedTarget)) {
          throw makeCodedError(
            "target_not_empty",
            msg(locale, `目标恢复目录在校验期间已被创建，拒绝覆盖: ${resolvedTarget}`, `Restore target directory appeared during verification; refusing to overwrite: ${resolvedTarget}`)
          );
        }
      };
      assertTargetStillAbsent();
      await renameWithWinRetry(stagingDir, resolvedTarget, { beforeRetry: assertTargetStillAbsent });
    } else {
      const lst = fs.lstatSync(resolvedTarget);
      if (lst.isSymbolicLink() || !lst.isDirectory() || fs.readdirSync(resolvedTarget).length > 0) {
        throw makeCodedError(
          "target_not_empty",
          msg(locale, `目标恢复目录在校验期间变为非空，拒绝覆盖: ${resolvedTarget}`, `Restore target directory became non-empty during verification; refusing to overwrite: ${resolvedTarget}`)
        );
      }
      try {
        fs.renameSync(stagingDir, resolvedTarget);
      } catch (renameErr) {
        if (
          renameErr?.code === "EEXIST" ||
          renameErr?.code === "EPERM" ||
          renameErr?.code === "ENOTEMPTY" ||
          renameErr?.code === "EISDIR"
        ) {
          // Windows 等平台不支持 rename 覆盖空目录；rmdirSync 仅在严格空目录时成功，绝不删文件。
          if (fs.readdirSync(resolvedTarget).length > 0) {
            throw makeCodedError(
              "target_not_empty",
              msg(locale, `目标恢复目录非空，拒绝覆盖已有数据: ${resolvedTarget}`, `Restore target directory is not empty; refusing to overwrite existing data: ${resolvedTarget}`)
            );
          }
          fs.rmdirSync(resolvedTarget);
          try {
            await renameWithWinRetry(stagingDir, resolvedTarget);
          } catch (retryErr) {
            try {
              fs.mkdirSync(resolvedTarget, { mode: 0o700 });
            } catch {}
            throw retryErr;
          }
        } else {
          throw renameErr;
        }
      }
    }

    switched = true;
    try {
      fs.chmodSync(resolvedTarget, 0o700);
    } catch {}

    return {
      ok: true,
      targetDir: resolvedTarget,
      dbPath: path.join(resolvedTarget, "hub.db"),
      manifest: verified.manifest,
      counts: verified.counts,
      entryCount: verified.entryCount,
      totalBytes: verified.totalBytes,
    };
  } finally {
    if (!switched) {
      removePathSafe(stagingDir);
      for (let i = createdAncestors.length - 1; i >= 0; i--) {
        try {
          fs.rmdirSync(createdAncestors[i]);
        } catch {}
      }
    }
  }
}
