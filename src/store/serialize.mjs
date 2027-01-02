// 12 种实体行的序列化 / 反序列化，以及 Token 与 SQL 取值辅助。
// 纯函数，不持有数据库连接。

import crypto from "node:crypto";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";

export function hashToken(raw) {
  return crypto.createHash("sha256").update(String(raw ?? ""), "utf8").digest("hex");
}

export function tokenPrefix(raw) {
  const s = String(raw ?? "");
  if (!s) return "";
  return s.length <= 12 ? s : `${s.slice(0, 12)}...`;
}

export function generateToken(prefix = "ah_tok_") {
  return `${prefix}${crypto.randomBytes(24).toString("base64url")}`;
}

export function randomId(prefix = "") {
  const hex = crypto.randomBytes(12).toString("hex");
  return prefix ? `${prefix}_${hex}` : hex;
}

export function sqlBool(v) {
  return v ? 1 : 0;
}

export function sqlStr(v) {
  return v === undefined || v === null ? null : String(v);
}

export function sqlInt(v, fallback = 0) {
  if (v === undefined || v === null || v === "") return fallback;
  const num = Number(v);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

export function parseJson(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  // 高频空容器快速路径，跳过 JSON.parse 调用但仍返回独立新引用防止调用方原地修改污染。
  if (raw === "[]" && Array.isArray(fallback)) return [];
  if (raw === "{}" && fallback && typeof fallback === "object" && !Array.isArray(fallback)) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function deepValuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepValuesEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function maskSecret(raw) {
  const s = String(raw ?? "");
  if (!s) return "";
  if (s.length <= 6) return "******";
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

export function serializeDevice(row, extra = {}) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    os_info: row.os_info,
    transport: row.transport,
    poll_interval_min: Number(row.poll_interval_min ?? 5),
    max_concurrent: Number(row.max_concurrent ?? 4),
    summary: row.summary,
    note: row.note,
    has_token: Boolean(row.token_hash),
    token_prefix: row.token_prefix || "",
    enabled: Boolean(row.enabled),
    last_seen_at: row.last_seen_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extra,
  };
}

export function serializeAgent(row, extra = {}) {
  if (!row) return null;
  const metadata = parseJson(row.metadata_json, {});
  const manuallyEnabled = Boolean(row.enabled);
  const grantUnavailable = metadata?.grant_unavailable === true;
  return {
    id: row.id,
    kind: row.kind,
    device_id: row.device_id ?? null,
    worker_key: row.worker_key || "",
    name: row.name,
    role: row.role,
    platform: row.platform,
    summary: row.summary,
    note: row.note,
    // 为兼容老客户端保留空数组字段；skills_json 历史列保留但产品路径不再读取。
    skills: [],
    tools: parseJson(row.tools_json, []),
    models: parseJson(row.models_json, []),
    capabilities_reported: Boolean(row.capabilities_reported),
    model_catalog: parseJson(row.model_catalog_json, []),
    runtime_modes: parseJson(row.runtime_modes_json, []),
    constraints: parseJson(row.constraints_json, []),
    default_model: row.default_model || "",
    detected_model: row.detected_model || "",
    default_thinking: row.default_thinking || "",
    thinking_levels: parseJson(row.thinking_levels_json, []),
    workspaces: parseJson(row.workspaces_json, []),
    approval_policy: row.approval_policy || "never",
    transport: row.transport || "poll",
    poll_interval_min: Number(row.poll_interval_min ?? 5),
    webhook_url: row.webhook_url || "",
    webhook_header: row.webhook_header || "X-A2A-Signature",
    webhook_has_secret: Boolean(row.webhook_secret),
    webhook_secret_masked: row.webhook_secret ? maskSecret(row.webhook_secret) : "",
    has_token: Boolean(row.token_hash),
    token_prefix: row.token_prefix || "",
    metadata,
    // enabled 保持 fail-closed（授权不可用不可派单/不可认领）；同时单独暴露真实暂停态与缺授权态供 UI 区分。
    enabled: manuallyEnabled && !grantUnavailable,
    manually_paused: !manuallyEnabled,
    grant_unavailable: grantUnavailable,
    last_seen_at: row.last_seen_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extra,
  };
}

export function serializeController(row, extra = {}) {
  if (!row) return null;
  const meta = parseJson(row.metadata_json, {});
  const revokedAt = row.revoked_at ?? meta?.revoked_at ?? (row.enabled === 0 ? row.updated_at ?? null : null);
  const revoked = Boolean(revokedAt) || row.enabled === 0 || row.enabled === false;
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix || "",
    has_token: Boolean(row.token_hash),
    revoked,
    revoked_at: revoked ? revokedAt : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extra,
  };
}

export const REPLAY_GUARD_PROGRESS_KEY = "_replay_guard";
export const PROGRESS_WAKE_HB_KEY = "_progress_wake_hb";

// 剥离仅限服务端内部持久化使用的 progress_json 私有字段，防止任何读接口或心跳响应泄露。
export function stripPrivateProgressKeys(progress) {
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) return progress;
  const hasReplay = Object.prototype.hasOwnProperty.call(progress, REPLAY_GUARD_PROGRESS_KEY);
  const hasHb = Object.prototype.hasOwnProperty.call(progress, PROGRESS_WAKE_HB_KEY);
  if (!hasReplay && !hasHb) return progress;
  const copy = { ...progress };
  if (hasReplay) delete copy[REPLAY_GUARD_PROGRESS_KEY];
  if (hasHb) delete copy[PROGRESS_WAKE_HB_KEY];
  return copy;
}

export function serializeTask(row) {
  if (!row) return null;
  const progress = stripPrivateProgressKeys(parseJson(row.progress_json, {}));
  const receipt = row.receipt_json ? parseJson(row.receipt_json, null) : null;
  const schemaValidation =
    (receipt?.schema_validation && typeof receipt.schema_validation === "object" ? receipt.schema_validation : null) ||
    (progress?.receipt_schema_validation && typeof progress.receipt_schema_validation === "object"
      ? progress.receipt_schema_validation
      : null) ||
    null;
  return {
    id: row.id,
    context_id: row.context_id,
    parent_task_id: row.parent_task_id ?? null,
    run_id: row.run_id ?? null,
    step_index: row.step_index === null || row.step_index === undefined ? null : Number(row.step_index),
    from_node: row.from_node,
    to_agent_id: row.to_agent_id,
    title: row.title || "",
    input_text: row.input_text || "",
    params: parseJson(row.params_json, {}),
    attachments: parseJson(row.attachments_json, []),
    model: row.model || "",
    thinking_level: row.thinking_level || "",
    workspace: row.workspace || "",
    state: row.state,
    priority: Number(row.priority ?? 5),
    source: row.source || "direct",
    schedule_id: row.schedule_id ?? null,
    progress,
    receipt,
    ...(schemaValidation ? { receipt_schema_validation: schemaValidation } : {}),
    error_message: row.error_message ?? null,
    retry_count: Number(row.retry_count ?? 0),
    max_retries: Number(row.max_retries ?? 2),
    timeout_sec: Number(row.timeout_sec ?? 600),
    claimed_by: row.claimed_by ?? null,
    claimed_at: row.claimed_at ?? null,
    lease_until: row.lease_until ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at ?? null,
    resolved_at: row.resolved_at ?? null,
    changed_seq: Number(row.changed_seq ?? 0),
  };
}

function buildSafeProgressSummary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.stage === "string" && raw.stage.trim()) out.stage = raw.stage.trim().slice(0, 120);
  if (typeof raw.detail === "string" && raw.detail.trim()) out.detail = raw.detail.trim().slice(0, 240);
  if (typeof raw.message === "string" && raw.message.trim()) out.message = raw.message.trim().slice(0, 240);
  if (raw.pct !== null && raw.pct !== undefined && raw.pct !== "" && Number.isFinite(Number(raw.pct))) {
    out.pct = Number(raw.pct);
  }
  if (raw.percent !== null && raw.percent !== undefined && raw.percent !== "" && Number.isFinite(Number(raw.percent))) {
    out.percent = Number(raw.percent);
  }
  return Object.keys(out).length > 0 ? out : null;
}

// 快照与待办分页共享同一组摘要字段，避免跨页丢失失败分类或下发完整回执。
export const TASK_SUMMARY_SELECT_COLS = `
  id, context_id, parent_task_id, run_id, step_index, from_node, to_agent_id, title,
  model, thinking_level, workspace, state, priority, source, schedule_id,
  CASE WHEN attachments_json IS NOT NULL AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_array_length(attachments_json) ELSE 0 END AS input_attachment_count,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) AND json_type(json_extract(receipt_json, '$.attachments')) = 'array' THEN json_array_length(json_extract(receipt_json, '$.attachments')) ELSE 0 END AS receipt_attachment_count,
  (receipt_json IS NOT NULL) AS has_receipt,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.summary') ELSE NULL END AS receipt_summary,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.meta.error_class') ELSE NULL END AS receipt_error_class,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.meta.error_provider') ELSE NULL END AS receipt_error_provider,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.meta.reset_at') ELSE NULL END AS receipt_reset_at,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.meta.replay_guarded') ELSE NULL END AS receipt_replay_guarded,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.meta.may_have_executed') ELSE NULL END AS receipt_may_have_executed,
  CASE WHEN progress_json IS NOT NULL AND progress_json != '{}' AND json_valid(progress_json) THEN json_extract(progress_json, '$.stage') ELSE NULL END AS progress_stage,
  CASE WHEN progress_json IS NOT NULL AND progress_json != '{}' AND json_valid(progress_json) THEN json_extract(progress_json, '$.detail') ELSE NULL END AS progress_detail,
  CASE WHEN progress_json IS NOT NULL AND progress_json != '{}' AND json_valid(progress_json) THEN json_extract(progress_json, '$.message') ELSE NULL END AS progress_message,
  CASE WHEN progress_json IS NOT NULL AND progress_json != '{}' AND json_valid(progress_json) THEN COALESCE(json_extract(progress_json, '$.pct'), json_extract(progress_json, '$.percent')) ELSE NULL END AS progress_pct,
  CASE WHEN progress_json IS NOT NULL AND progress_json != '{}' AND json_valid(progress_json) THEN json_extract(progress_json, '$.receipt_schema_validation') ELSE NULL END AS progress_schema_validation_json,
  CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json, '$.schema_validation') ELSE NULL END AS receipt_schema_validation_json,
  error_message, retry_count, max_retries, timeout_sec, claimed_by, claimed_at, lease_until,
  created_at, updated_at, completed_at, resolved_at, changed_seq
`;

export function serializeTaskSummary(row) {
  if (!row) return null;
  const hasReceipt = Boolean(row.has_receipt ?? row.receipt_json);
  let receipt = null;
  let parsedReceipt = null;
  if (hasReceipt) {
    if (row.receipt_summary !== undefined) {
      receipt = { summary: String(row.receipt_summary || "") };
    } else {
      parsedReceipt = parseJson(row.receipt_json, null);
      receipt = { summary: String(parsedReceipt?.summary || "") };
    }
    const errClass = String(row.receipt_error_class ?? parsedReceipt?.meta?.error_class ?? "").trim();
    const rawReplayGuarded = row.receipt_replay_guarded ?? parsedReceipt?.meta?.replay_guarded;
    const rawMayHaveExecuted = row.receipt_may_have_executed ?? parsedReceipt?.meta?.may_have_executed;
    const replayGuarded = rawReplayGuarded === true || rawReplayGuarded === 1;
    const mayHaveExecuted = rawMayHaveExecuted === true || rawMayHaveExecuted === 1;
    if (errClass || replayGuarded || mayHaveExecuted) {
      const errProvider = String(row.receipt_error_provider ?? parsedReceipt?.meta?.error_provider ?? "").trim();
      const resetAt = String(row.receipt_reset_at ?? parsedReceipt?.meta?.reset_at ?? "").trim();
      receipt.meta = {
        ...(errClass ? { error_class: errClass } : {}),
        ...(errClass && errProvider ? { error_provider: errProvider } : {}),
        ...(errClass && resetAt ? { reset_at: resetAt } : {}),
        ...(replayGuarded ? { replay_guarded: true } : {}),
        ...(mayHaveExecuted ? { may_have_executed: true } : {}),
      };
    }
  }
  const inputAttCount = row.input_attachment_count !== undefined
    ? Number(row.input_attachment_count || 0)
    : (() => {
        const list = parseJson(row.attachments_json, null);
        return Array.isArray(list) ? list.length : 0;
      })();
  const receiptAttCount = row.receipt_attachment_count !== undefined
    ? Number(row.receipt_attachment_count || 0)
    : (() => {
        const rObj = parsedReceipt ?? parseJson(row.receipt_json, null);
        return Array.isArray(rObj?.attachments) ? rObj.attachments.length : 0;
      })();

  const parsedProgress = row.progress_json ? parseJson(row.progress_json, null) : null;
  const safeProgress = buildSafeProgressSummary(
    row.progress_stage !== undefined ||
      row.progress_detail !== undefined ||
      row.progress_message !== undefined ||
      row.progress_pct !== undefined
      ? {
          stage: row.progress_stage,
          detail: row.progress_detail,
          message: row.progress_message,
          pct: row.progress_pct,
        }
      : parsedProgress
  );

  const rawSchemaVal =
    (row.receipt_schema_validation_json ? parseJson(row.receipt_schema_validation_json, null) : null) ||
    (row.progress_schema_validation_json ? parseJson(row.progress_schema_validation_json, null) : null) ||
    parsedReceipt?.schema_validation ||
    parsedProgress?.receipt_schema_validation ||
    null;
  const schemaValidation =
    rawSchemaVal && typeof rawSchemaVal === "object" && rawSchemaVal.status
      ? {
          status: String(rawSchemaVal.status),
          ...(Array.isArray(rawSchemaVal.errors) && rawSchemaVal.errors.length
            ? { errors: rawSchemaVal.errors.slice(0, 10).map((e) => String(e).slice(0, 200)) }
            : {}),
        }
      : null;

  return {
    id: row.id,
    context_id: row.context_id,
    parent_task_id: row.parent_task_id ?? null,
    run_id: row.run_id ?? null,
    step_index: row.step_index === null || row.step_index === undefined ? null : Number(row.step_index),
    from_node: row.from_node,
    to_agent_id: row.to_agent_id,
    title: row.title || "",
    model: row.model || "",
    thinking_level: row.thinking_level || "",
    workspace: row.workspace || "",
    state: row.state,
    priority: Number(row.priority ?? 5),
    source: row.source || "direct",
    schedule_id: row.schedule_id ?? null,
    attachment_count: inputAttCount + receiptAttCount,
    ...(safeProgress ? { progress: safeProgress } : {}),
    receipt,
    ...(schemaValidation ? { receipt_schema_validation: schemaValidation } : {}),
    error_message: row.error_message ?? null,
    retry_count: Number(row.retry_count ?? 0),
    max_retries: Number(row.max_retries ?? 2),
    timeout_sec: Number(row.timeout_sec ?? 600),
    claimed_by: row.claimed_by ?? null,
    claimed_at: row.claimed_at ?? null,
    lease_until: row.lease_until ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at ?? null,
    resolved_at: row.resolved_at ?? null,
    changed_seq: Number(row.changed_seq ?? 0),
  };
}

export function serializePlaybook(row) {
  if (!row) return null;
  const rawSteps = parseJson(row.steps_json, []);
  const steps = Array.isArray(rawSteps)
    ? rawSteps.map((s) => {
        if (!s || typeof s !== "object" || !Object.prototype.hasOwnProperty.call(s, "skill_hints")) return s;
        const { skill_hints: _ignored, ...rest } = s;
        return rest;
      })
    : [];
  return {
    id: row.id,
    name: row.name,
    icon: row.icon || "",
    category: row.category || "general",
    description: row.description || "",
    builtin: Boolean(row.builtin),
    steps,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export function serializeWorkflowRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    context_id: row.context_id,
    schedule_id: row.schedule_id ?? null,
    playbook_id: row.playbook_id ?? null,
    playbook_name: row.playbook_name || "",
    from_node: row.from_node || "owner",
    title: row.title || "",
    goal_text: row.goal_text || "",
    attachments: parseJson(row.attachments_json, []),
    status: row.status || "running",
    current_step_index: Number(row.current_step_index ?? 0),
    steps: parseJson(row.steps_json, []),
    step_states: parseJson(row.step_states_json, []),
    final_summary: row.final_summary || "",
    error_message: row.error_message ?? null,
    notify_audit: row.notify_audit_json ? parseJson(row.notify_audit_json, null) : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    completed_at: row.completed_at ?? null,
  };
}

export function serializeMessage(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    task_id: row.task_id,
    context_id: row.context_id,
    from_node: row.from_node,
    kind: row.kind,
    body: row.body || "",
    data: parseJson(row.data_json, {}),
    attachments: parseJson(row.attachments_json, []),
    signature: row.signature ?? null,
    created_at: row.created_at,
  };
}

export function serializeTaskActivity(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    task_id: row.task_id,
    root_task_id: row.root_task_id,
    context_id: row.context_id,
    actor_id: row.actor_id,
    kind: row.kind,
    body: row.body || "",
    evidence: parseJson(row.evidence_json, []),
    dedupe_key: row.dedupe_key || "",
    consumed_by_turn_id: row.consumed_by_turn_id ?? null,
    consumed_at: row.consumed_at ?? null,
    created_at: row.created_at,
  };
}

export function serializeSchedule(row) {
  if (!row) return null;
  const driver = row.driver === "hub" ? "hub" : "edge";
  return {
    id: row.id,
    agent_id: row.agent_id,
    name: row.name,
    driver,
    cron_expr: row.cron_expr || "",
    interval_min: Number(row.interval_min ?? 60),
    timezone: row.timezone || DEFAULT_TIMEZONE,
    grace_sec: row.grace_sec !== null && row.grace_sec !== undefined ? Number(row.grace_sec) : null,
    summary: row.summary || "",
    task_template: parseJson(row.task_template_json, {}),
    context_mode: row.context_mode === "rolling" ? "rolling" : "per_run",
    pinned_context_id: row.pinned_context_id || null,
    overlap_policy: row.overlap_policy === "allow" ? "allow" : "skip",
    misfire_policy: row.misfire_policy === "skip" ? "skip" : "fire_once",
    triggerable: row.triggerable === undefined || row.triggerable === null ? driver === "hub" : Boolean(row.triggerable),
    next_run_at: row.next_run_at ?? null,
    last_tick_at: row.last_tick_at ?? null,
    last_run_at: row.last_run_at ?? null,
    last_duration_ms: row.last_duration_ms !== null && row.last_duration_ms !== undefined ? Number(row.last_duration_ms) : null,
    last_outcome: row.last_outcome || null,
    last_task_id: row.last_task_id ?? null,
    alerted_missed_at: row.alerted_missed_at ?? null,
    recent_ticks: parseJson(row.recent_ticks_json, []),
    enabled: Boolean(row.enabled),
    created_by: row.created_by || "owner",
    updated_by: row.updated_by || "owner",
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

export function serializeOAuthClient(row) {
  if (!row) return null;
  return {
    client_id: row.client_id,
    client_name: row.client_name || "",
    redirect_uris: parseJson(row.redirect_uris_json, []),
    grant_types: parseJson(row.grant_types_json, ["authorization_code", "refresh_token"]),
    token_endpoint_auth_method: row.token_endpoint_auth_method || "none",
    created_at: Number(row.created_at),
    last_used_at: row.last_used_at ?? null,
  };
}

export function serializeOAuthGrant(row) {
  if (!row) return null;
  return {
    id: row.id,
    client_id: row.client_id,
    client_name: row.client_name || "",
    actor_id: row.actor_id,
    scope: row.scope || "mcp",
    access_token_expires_at: row.access_token_expires_at ?? null,
    refresh_token_expires_at: row.refresh_token_expires_at ?? null,
    revoked: Boolean(row.revoked_at),
    revoked_at: row.revoked_at ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    last_used_at: row.last_used_at ?? null,
  };
}

export function serializeOAuthGrantSummary(row) {
  if (!row) return null;
  return {
    id: row.id,
    client_id: row.client_id,
    client_name: row.client_name || "",
    created_at: Number(row.created_at),
    last_used_at: row.last_used_at ?? null,
    access_token_expires_at: row.access_token_expires_at ?? null,
  };
}

// 统一 Hub vs Edge 任务归属判定：
// 1) source='edge_cron' 固定属 Edge；
// 2) 优先按可信 Hub 归属判定（run_id、Hub 编排 source、可信 coordinator _origin），严禁业务 params._edge_schedule 覆盖；
// 3) 其余带服务端保留标记 params._edge_schedule=1 的归属 Edge。
export function isHubScheduleTask(task) {
  if (!task || typeof task !== "object") return false;
  const src = String(task.source || "");
  if (src === "edge_cron") return false;
  if (task.run_id) return true;
  if (["hub_cron", "hub_event", "workflow", "coordinator"].includes(src)) {
    return true;
  }
  const p =
    task.params && typeof task.params === "object"
      ? task.params
      : parseJson(task.params_json, null);
  if (p?.coordinator?._origin === "hub:coordinator:v1") return true;
  if (p?._coord_subtask?._origin === "hub:coordinator:v1") return true;
  if (p && Number(p._edge_schedule) === 1) return false;
  return false;
}
