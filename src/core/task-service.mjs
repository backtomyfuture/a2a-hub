// 唯一权威的任务状态机引擎（A2A 八态模型）。
// 统一处理单/多节点派单、幂等去重、认领租约、上下文历史汇总、Chase 提问回复、
// 机主审批放行与 Leader 增量水位消费；全部状态变更都在单事务中完成。

import crypto from "node:crypto";
import { actorCanAccessFile, actorCanControlTaskAsSender, actorCanReadTask, deviceOwnsAgent, timingSafeEqualStr } from "./access.mjs";
import {
  PROGRESS_WAKE_HB_KEY,
  REPLAY_GUARD_PROGRESS_KEY,
  isHubScheduleTask,
  randomId,
  serializeMessage,
  serializeTask,
  serializeTaskSummary,
  stripPrivateProgressKeys,
} from "../store/db.mjs";
import { extractHubFileId } from "../store/files.mjs";
import { controlKeysIn, clampTimeoutSec, DEFAULT_TASK_LEASE_SEC, MAX_RETRIES, MAX_TASK_LEASE_SEC, MIN_TASK_LEASE_SEC, STALE_MIN, TASK_LEASE_GRACE_SEC } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { trustedTaskTitle } from "./event-hooks.mjs";
import { assertTargetDispatchable, cascadeCancelTasks } from "./run-runtime.mjs";
import { decorateWorkflowRunForOwnerReview, resolveWorkflowFinalTaskIds } from "./workflow-review.mjs";
import {
  formatScriptInputsPreview,
  isScriptWorker,
  scriptRequiresApproval,
  validateScriptInputs,
} from "./script-worker.mjs";
import {
  ACTIVE_COORDINATOR_STATUSES,
  COORDINATOR_ORIGIN,
  COORDINATOR_ROOT_SOURCE,
  COORDINATOR_ROUND_SOURCES,
  COORDINATOR_SUBTASK_SOURCE,
  CoordinatorService,
  DEFAULT_COORDINATOR_DEADLINE_SEC,
  DEFAULT_MAX_PROACTIVE_WAKES,
  extractSubstantiveProgressFromHeartbeat,
  extractSubstantiveProgressSummary,
  isCoordinatorRequested,
  isCoordinatorSubtask,
  isCoordinatorTask,
  stripCoordinatorGuideText,
  stripUntrustedCoordinatorParams,
  summarizeThreadCoordinators,
  truncateWithoutBreakingRedacted,
} from "./coordinator-service.mjs";
import {
  classifyFailure,
  NON_RETRYABLE_FAILURE_CLASSES,
} from "./failure-classify.mjs";
import {
  formatSteerResultActivityBody,
  HB_PROGRESS_DEDUPE_PREFIX,
  isActivityBodyWithinLimit,
  isReservedHbProgressDedupeKey,
  isReservedProgressWakeDedupeKey,
  isReservedSteerResultDedupeKey,
  normalizeSteerResultEntry,
  redactActivityEvidence,
  redactSensitiveText,
  STEER_RESULT_DEDUPE_PREFIX,
  STEER_TERMINAL_UNCONFIRMED_BODY,
} from "./receipt.mjs";
import {
  buildTranscriptDedupeKey,
  buildTranscriptPartialNoticeKey,
  isReservedTranscriptDedupeKey,
  normalizeServerMilestoneItems,
  normalizeServerTranscriptItems,
  parseTranscriptDedupeIdentity,
  T3_TRANSCRIPT_DEDUPE_PREFIX,
  T3_TRANSCRIPT_GRANT_MAX_ENTRIES,
  T3_TRANSCRIPT_GRANT_TTL_MS,
  T3_TRANSCRIPT_MAX_CHARS,
  T3_TRANSCRIPT_MAX_ITEMS,
  T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT,
  T3_TRANSCRIPT_WORKING_MAX_ITEMS,
} from "./t3-transcript.mjs";
import {
  normalizeReceiptSchema,
  normalizeReceiptTransfer,
  validateReceiptDataAgainstSchema,
} from "./receipt-schema.mjs";
import { ACTUAL_EXECUTION_MODES, ACTUAL_STEER_MODES } from "./runtime-execution.mjs";
import { classifyTaskCategory } from "./telemetry.mjs";
import {
  annotateAttachmentsWithRole,
  collectTaskDeliverables,
  evaluateReceiptQuality,
  evaluateReceiptSchemaValidation,
  hydrateTaskMessages,
  normalizeDeliverables,
  normalizeFlowAction,
  normalizeStructuredConfirmFields,
  presentTaskActivity,
  presentTaskFailure,
} from "./task-present.mjs";

export { hydrateTaskMessages, normalizeFlowAction };

export function isReservedSystemActivityDedupeKey(dedupeKey) {
  return (
    isReservedTranscriptDedupeKey(dedupeKey) ||
    isReservedSteerResultDedupeKey(dedupeKey) ||
    isReservedProgressWakeDedupeKey(dedupeKey) ||
    isReservedHbProgressDedupeKey(dedupeKey)
  );
}

export const MAX_STEERS_PER_TASK = 5;
export const MAX_INSTRUCTIONS_PER_TASK = 20;
export const MAX_ACTIVITY_BODY_CHARS = 2000;
export const MAX_ACTIVITY_EVIDENCE_ITEMS = 10;
export const REPLAY_GUARD_LEASE_EXPIRED_REASON = "replay_guard_lease_expired";
export const REPLAY_GUARD_LEASE_EXPIRED_ERROR =
  "task_lease_expired: 连接中断，任务可能已执行。请先核对结果，再决定是否重试";

function resolveEffectiveTaskSteerMode(task, agent) {
  if (!agent?.device_id) return "none";
  const rawActual = typeof task?.progress?.actual_steer_mode === "string"
    ? task.progress.actual_steer_mode.trim().toLowerCase()
    : "";
  if (ACTUAL_STEER_MODES.has(rawActual)) return rawActual;
  const declared = String(agent?.metadata?.steer_mode || "").trim().toLowerCase();
  return declared === "native" || declared === "restart" ? declared : "none";
}

function hashClaimTokenForGuard(claimToken) {
  return crypto.createHash("sha256").update(String(claimToken), "utf8").digest("hex");
}

function extractRawReplayGuard(rawProgressJson) {
  if (typeof rawProgressJson !== "string" || !rawProgressJson.includes(REPLAY_GUARD_PROGRESS_KEY)) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawProgressJson);
    const guard = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed[REPLAY_GUARD_PROGRESS_KEY]
      : null;
    if (!guard || typeof guard !== "object" || Array.isArray(guard) || guard.armed !== true) {
      return null;
    }
    const armedAt = Number(guard.armed_at);
    const claimTokenHash = typeof guard.claim_token_hash === "string" ? guard.claim_token_hash.trim() : "";
    return {
      version: 1,
      armed: true,
      claim_token_hash: claimTokenHash,
      armed_at: Number.isFinite(armedAt) && armedAt > 0 ? Math.trunc(armedAt) : 0,
    };
  } catch {
    return null;
  }
}

// 绑定当前认领轮次判定是否已启用防重放保护；若已写保护但 claim_token 被意外清空或缺失哈希，按 fail-closed 视为已保护。
function isReplayGuardArmedForClaim(rawProgressJson, storedClaimToken) {
  const guard = extractRawReplayGuard(rawProgressJson);
  if (!guard) return false;
  const tok = typeof storedClaimToken === "string" ? storedClaimToken.trim() : "";
  if (!tok || !guard.claim_token_hash) return true;
  return timingSafeEqualStr(guard.claim_token_hash, hashClaimTokenForGuard(tok));
}

const HB_PROGRESS_GUARD_MAX_SEEN = 32;
const HB_PROGRESS_MAX_ACTIVITIES_PER_CLAIM = 40;
const HB_PROGRESS_FIELD_MAX_CHARS = 16384;

// 在大心跳文本截断边界避免把跨界密钥/JWT/无空白连续串切半截：
// 若边界恰好落在连续 token 字符内部，不限窗口向前回退到该 token 起始之前彻底剔除残缺片段；
// 若整段 16KB 从索引 0 起全为单个无分隔符连续串（非人类可读进展），按 fail-closed 返回空串。
const HB_BOUNDARY_TOKEN_CHAR_RE = /[A-Za-z0-9._~+/=:-]/;

function boundRawHeartbeatField(raw, maxLen = HB_PROGRESS_FIELD_MAX_CHARS) {
  const s = String(raw ?? "");
  if (s.length <= maxLen) return s;
  if (!HB_BOUNDARY_TOKEN_CHAR_RE.test(s[maxLen]) || !HB_BOUNDARY_TOKEN_CHAR_RE.test(s[maxLen - 1])) {
    return s.slice(0, maxLen);
  }
  let cut = maxLen - 1;
  while (cut > 0 && HB_BOUNDARY_TOKEN_CHAR_RE.test(s[cut - 1])) {
    cut -= 1;
  }
  return cut > 0 ? s.slice(0, cut) : "";
}

function extractRawHbProgressGuard(rawProgressJson) {
  if (typeof rawProgressJson !== "string" || !rawProgressJson.includes(PROGRESS_WAKE_HB_KEY)) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawProgressJson);
    const guard = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed[PROGRESS_WAKE_HB_KEY]
      : null;
    if (!guard || typeof guard !== "object" || Array.isArray(guard)) {
      return null;
    }
    const claimTokenHash = typeof guard.claim_token_hash === "string" ? guard.claim_token_hash.trim() : "";
    const lastTextHash = typeof guard.last_text_hash === "string" ? guard.last_text_hash.trim() : "";
    const seenHashes = Array.isArray(guard.seen_hashes)
      ? guard.seen_hashes
          .filter((h) => typeof h === "string" && /^[a-f0-9]{64}$/i.test(h))
          .slice(-HB_PROGRESS_GUARD_MAX_SEEN)
      : [];
    const rawEmitted = Number(guard.emitted_count);
    const emittedCount = Number.isFinite(rawEmitted) && rawEmitted >= 0 ? Math.trunc(rawEmitted) : 0;
    if (!lastTextHash && seenHashes.length === 0 && emittedCount === 0) return null;
    return {
      claim_token_hash: claimTokenHash,
      last_text_hash: lastTextHash,
      emitted_count: emittedCount,
      ...(seenHashes.length > 0 ? { seen_hashes: seenHashes } : {}),
    };
  } catch {
    return null;
  }
}

function preserveRawReplayGuard(rawProgressJson, nextProgress) {
  const guard = extractRawReplayGuard(rawProgressJson);
  const hbGuard = extractRawHbProgressGuard(rawProgressJson);
  if (!guard && !hbGuard) return nextProgress;
  return {
    ...(nextProgress && typeof nextProgress === "object" && !Array.isArray(nextProgress) ? nextProgress : {}),
    ...(guard ? { [REPLAY_GUARD_PROGRESS_KEY]: guard } : {}),
    ...(hbGuard ? { [PROGRESS_WAKE_HB_KEY]: hbGuard } : {}),
  };
}
// 严格收敛 evidence.type 为枚举白名单，堵住通过自由文本 type 字段带出短凭据的侧门。
const ALLOWED_ACTIVITY_EVIDENCE_TYPES = new Set([
  "link",
  "url",
  "file",
  "ref",
  "commit",
  "symbol",
  "path",
  "doc",
  "pr",
  "artifact",
  "note",
]);

function canonicalizeForIdemHash(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map(canonicalizeForIdemHash);
  if (typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = canonicalizeForIdemHash(val[k]);
    }
    return out;
  }
  return val;
}

export function computeIdempotencyHash(payload) {
  return crypto.createHash("sha256").update(JSON.stringify(canonicalizeForIdemHash(payload))).digest("hex");
}

export function readIdempotencyWithHash(store, scope, key, hash) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || typeof store?.getIdempotency !== "function") return null;
  const cached = store.getIdempotency(scope, cleanKey);
  if (!cached) return null;
  if (cached && typeof cached === "object" && cached.__idem_v === 1) {
    if (cached.hash && hash && cached.hash !== hash) {
      throw makeHttpError("幂等键已用于不同请求参数，请更换 idempotency_key", 409, "idempotency_key_conflict");
    }
    return { ...(cached.response && typeof cached.response === "object" ? cached.response : {}), idempotent: true };
  }
  return { ...(cached && typeof cached === "object" ? cached : {}), idempotent: true };
}

export function saveIdempotencyWithHash(store, scope, key, hash, response) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || typeof store?.saveIdempotency !== "function") return;
  store.saveIdempotency(scope, cleanKey, { __idem_v: 1, hash: String(hash || ""), response });
}
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateGitBaseRef, validateWorkspaceIsolation, validateWorkspaceName } from "./workspace.mjs";

export const A2A_STATES = new Set([
  "submitted",
  "working",
  "input-required",
  "auth-required",
  "completed",
  "failed",
  "canceled",
  "rejected",
]);

export const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);

// 仅模块内部 expireApprovals 超时自动拒绝时允许将 auth_decision.from_node 记为 hub-approval-timeout，外部调用一律锁定 owner。
const APPROVAL_TIMEOUT_ACTOR = Symbol("hub-approval-timeout");
// 仅模块内部 reclaimStale 超时回收时允许跳过认领归属校验并记为 hub-stale-reaper，严禁外部传同名字符串绕过。
const STALE_REAPER_ACTOR = Symbol("hub-stale-reaper");
export const FAILED_STATES = new Set(["failed", "rejected"]);
export const RETRYABLE_TERMINAL_STATES = new Set(["failed", "rejected", "canceled"]);

const ALLOWED_TRANSITIONS = {
  submitted: new Set(["working", "auth-required", "canceled", "rejected"]),
  working: new Set(["completed", "failed", "submitted", "input-required", "auth-required", "canceled"]),
  "input-required": new Set(["submitted", "auth-required", "canceled"]),
  "auth-required": new Set(["submitted", "rejected", "canceled"]),
  completed: new Set([]),
  failed: new Set([]),
  canceled: new Set([]),
  rejected: new Set([]),
};

export function canTransition(from, to) {
  return Boolean(ALLOWED_TRANSITIONS[from]?.has(to));
}

function encodeThreadCursor({ u, c }) {
  return Buffer.from(JSON.stringify({ u: Number(u), c: String(c) }), "utf8").toString("base64url");
}

function decodeThreadCursor(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    const u = Number(parsed?.u);
    const c = String(parsed?.c || "").trim();
    if (!Number.isFinite(u) || !c) throw new Error("bad_cursor");
    return { u, c };
  } catch {
    throw makeHttpError("无效的分页游标 cursor", 400, "invalid_cursor");
  }
}

function escapeSqlLike(raw) {
  return String(raw || "").replace(/([\\_%])/g, "\\$1");
}

function buildSearchSnippet(text, queryLower, maxLen = 120) {
  const src = String(text || "").replace(/\s+/g, " ").trim();
  if (!src) return "";
  const idx = src.toLowerCase().indexOf(queryLower);
  if (idx < 0) return src.slice(0, maxLen);
  const start = Math.max(0, idx - 32);
  const end = Math.min(src.length, idx + queryLower.length + 68);
  return `${start > 0 ? "…" : ""}${src.slice(start, end)}${end < src.length ? "…" : ""}`;
}

export class TaskService {
  constructor(
    store,
    { defaultLeaseSec = DEFAULT_TASK_LEASE_SEC, fileStore = null, broker = null, findingCoalesceMs, progressWakeMinIntervalMs, logger = null } = {}
  ) {
    this.store = store;
    this.defaultLeaseSec = defaultLeaseSec;
    this._broker = broker || null;
    this._logger = logger || null;
    this._beforeCommitTransitionHook = null;
    this._transitionListeners = new Set();
    this._transcriptGrants = new Map();
    this._progressPublishState = new Map(); // taskId -> { at, stage, sig }（节流轻量 task.progress SSE）
    this.coordinatorService = new CoordinatorService(store, this, {
      fileStore,
      broker,
      findingCoalesceMs,
      progressWakeMinIntervalMs,
    });
  }

  setCoordinatorDeps({ fileStore = null, broker = null, findingCoalesceMs, progressWakeMinIntervalMs } = {}) {
    if (broker) this._broker = broker;
    this.coordinatorService.setDeps({ fileStore, broker, findingCoalesceMs, progressWakeMinIntervalMs });
  }

  _pruneTranscriptGrants(now = Date.now()) {
    for (const [hash, entry] of this._transcriptGrants) {
      if (!entry || now > entry.expiresAt) {
        this._transcriptGrants.delete(hash);
      }
    }
    while (this._transcriptGrants.size > T3_TRANSCRIPT_GRANT_MAX_ENTRIES) {
      const oldestKey = this._transcriptGrants.keys().next().value;
      if (!oldestKey) break;
      this._transcriptGrants.delete(oldestKey);
    }
  }

  _issueTranscriptGrant({ task, actor, attemptId, state, completedAt, retryCount, now = Date.now() }) {
    if (!task || !actor || actor.kind !== "device" || !actor.id) return null;
    if (state !== "completed" && state !== "failed") return null;
    if (!deviceOwnsAgent(this.store, actor.id, task.to_agent_id)) return null;
    // 默认关闭时跳过签发，避免对未开启过程摘录的节点产生无谓随机令牌、内存占用与攻击面。
    const agent = this.store.getAgent(task.to_agent_id);
    if (agent?.metadata?.save_transcript_excerpts !== true) return null;
    this._pruneTranscriptGrants(now);
    const token = `ah_tr_${crypto.randomBytes(24).toString("base64url")}`;
    const tokenHash = crypto.createHash("sha256").update(token, "utf8").digest("hex");
    const expiresAt = now + T3_TRANSCRIPT_GRANT_TTL_MS;
    this._transcriptGrants.set(tokenHash, {
      tokenHash,
      deviceId: String(actor.id),
      taskId: String(task.id),
      agentId: String(task.to_agent_id),
      attemptId: String(attemptId || `${task.id}:${retryCount}:${completedAt}`),
      state,
      completedAt: Number(completedAt || 0),
      retryCount: Number(retryCount || 0),
      expiresAt,
      consumed: false,
      contentHash: "",
      response: null,
    });
    return {
      token,
      expires_at: expiresAt,
      max_items: T3_TRANSCRIPT_MAX_ITEMS,
      max_working_items: T3_TRANSCRIPT_WORKING_MAX_ITEMS,
      max_chars: T3_TRANSCRIPT_MAX_CHARS,
    };
  }

  // 隔离终态提交后的授权签发与回调异常：数据库已落终态，绝不得因摘录授权失败把回执变成 500，日志严禁泄密。
  _tryIssueTranscriptGrant({ issuedGrantMeta, actor, state, onTranscriptGrant }) {
    if (!issuedGrantMeta || typeof onTranscriptGrant !== "function") return;
    try {
      const grant = this._issueTranscriptGrant({
        task: issuedGrantMeta.task,
        actor,
        attemptId: issuedGrantMeta.attemptId,
        state,
        completedAt: issuedGrantMeta.completedAt,
        retryCount: issuedGrantMeta.retryCount,
        now: issuedGrantMeta.now,
      });
      if (grant) onTranscriptGrant(grant);
    } catch (err) {
      const code = String(err?.code || err?.name || "grant_issue_failed").slice(0, 64);
      const warn = this._logger?.warn?.bind(this._logger) || console.warn;
      try {
        warn(`[task-service] 过程摘录授权签发已跳过 (${issuedGrantMeta.task?.id || ""}): ${code}`);
      } catch {}
    }
  }

  _readExistingTranscriptState(taskId) {
    const rows = this._stmt(
      "SELECT dedupe_key FROM task_activities WHERE task_id = ? AND kind = 'system' AND dedupe_key LIKE ?"
    ).all(taskId, `${T3_TRANSCRIPT_DEDUPE_PREFIX}%`);
    const existingStableKeys = new Set();
    const existingRawKeys = new Set();
    let existingMilestoneCount = 0;
    let existingHasPartial = false;
    for (const row of rows) {
      const dk = String(row?.dedupe_key || "").trim();
      if (!dk) continue;
      existingRawKeys.add(dk);
      const meta = parseTranscriptDedupeIdentity(dk);
      if (meta) {
        existingStableKeys.add(meta.stable_key);
        if (meta.milestone) existingMilestoneCount += 1;
        if (meta.partial) existingHasPartial = true;
      }
    }
    return {
      totalCount: rows.length,
      milestoneCount: existingMilestoneCount,
      hasPartial: existingHasPartial,
      stableKeys: existingStableKeys,
      rawKeys: existingRawKeys,
    };
  }

  _publishTranscriptActivitiesUpdated({ taskId, contextId, agentId, deviceId, state }) {
    if (!this._broker || typeof this._broker.publish !== "function") return;
    // 仅发送无序号 SSE 失效信号（不增 changed_seq / nextSeq，不走 emitChange，不触达设备/Leader 水位）。
    try {
      this._broker.publish({
        type: "task.activities_updated",
        taskId,
        contextId,
        agentId,
        deviceId,
        state,
      });
    } catch {}
  }

  // 仅限原执行设备提交受限 T3 过程摘录：
  // - 工作态（phase="working"）：凭当前有效 claim_token，仅允许结构化里程碑（todo_list / subagent），累计最多 10 条；
  // - 终态（completed / failed）：凭短期单次 ah_tr_ 授权，累计总额度最多 30 条。
  // 全程零任务状态/租约/updated_at/changed_seq/水位/唤醒/回执/预算副作用。
  submitTranscriptExcerpts(
    taskId,
    { deviceId = "", grantToken = "", claimToken = "", phase = "", items = [], partial = false, actor = null } = {}
  ) {
    const now = Date.now();
    this._pruneTranscriptGrants(now);

    const effDeviceId = actor ? (actor.kind === "device" ? String(actor.id || "") : "") : String(deviceId || "");
    if (!effDeviceId) {
      throw makeHttpError("仅执行设备可提交过程摘录", 403, "forbidden");
    }

    if (
      (phase !== undefined && phase !== null && typeof phase !== "string") ||
      (claimToken !== undefined && claimToken !== null && typeof claimToken !== "string") ||
      (grantToken !== undefined && grantToken !== null && typeof grantToken !== "string")
    ) {
      throw makeHttpError("phase、claim_token 与 grant_token 必须是字符串", 400, "invalid_request");
    }
    const effPhase = (phase || "").trim().toLowerCase();
    if (effPhase && effPhase !== "working" && effPhase !== "terminal") {
      throw makeHttpError("phase 仅允许为 working 或 terminal", 400, "invalid_phase");
    }
    const cleanGrantToken = (grantToken || "").trim();
    const cleanClaimToken = (claimToken || "").trim();
    const isWorkingPhase = effPhase === "working" || (effPhase === "" && !cleanGrantToken && Boolean(cleanClaimToken));
    if (isWorkingPhase) {
      if (!cleanClaimToken) {
        throw makeHttpError("工作态提交里程碑必须携带当前有效的 claim_token", 403, "claim_token_required");
      }
      const normalized = normalizeServerMilestoneItems(items, {
        maxItems: T3_TRANSCRIPT_WORKING_MAX_ITEMS,
        maxChars: T3_TRANSCRIPT_MAX_CHARS,
        nowMs: now,
      });
      if (!normalized.ok) {
        throw makeHttpError(normalized.error, 400, normalized.code || "invalid_milestones");
      }

      const outcome = this.store.transaction(() => {
        const task = this.store.getTask(String(taskId || ""));
        if (!task) {
          throw makeHttpError("任务不存在或已删除", 404, "task_not_found");
        }
        if (!deviceOwnsAgent(this.store, effDeviceId, task.to_agent_id)) {
          throw makeHttpError("设备已不再归属该任务执行者", 403, "forbidden");
        }
        if (task.state !== "working") {
          throw makeHttpError("任务不在运行中，禁止提交工作态里程碑", 409, "task_not_working");
        }
        const storedClaim = String(
          this._stmt("SELECT claim_token FROM tasks WHERE id = ?").get(task.id)?.claim_token || ""
        );
        if (!storedClaim || !timingSafeEqualStr(storedClaim, cleanClaimToken)) {
          throw makeHttpError("claim_token 已失效或不匹配", 409, "stale_claim");
        }
        const agent = this.store.getAgent(task.to_agent_id);
        if (agent?.metadata?.save_transcript_excerpts !== true) {
          throw makeHttpError("当前节点未开启过程摘录开关", 403, "transcript_excerpts_disabled");
        }

        const existing = this._readExistingTranscriptState(task.id);
        const rootTaskId = this.resolveRootTaskId(task);
        const capturedIso = new Date(now).toISOString();
        const attemptId = storedClaim;

        // 先去重再扣额度，避免重叠批次挤占新里程碑配额。
        let dedupedCount = 0;
        const freshCandidates = [];
        for (const item of normalized.items) {
          const candidateKey = buildTranscriptDedupeKey({
            taskId: task.id,
            attemptId,
            seq: item.seq,
            hasSourceTime: item.has_source_time,
            msgKey: item.msg_key,
            text: item.text,
            milestone: true,
            partial: false,
          });
          const candMeta = parseTranscriptDedupeIdentity(candidateKey);
          if (existing.rawKeys.has(candidateKey) || (candMeta && existing.stableKeys.has(candMeta.stable_key))) {
            dedupedCount += 1;
            continue;
          }
          freshCandidates.push({ item, candidateKey, stableKey: candMeta?.stable_key || "" });
        }

        const workingRemaining = Math.max(0, T3_TRANSCRIPT_WORKING_MAX_ITEMS - existing.milestoneCount);
        const totalRemaining = Math.max(0, T3_TRANSCRIPT_MAX_ITEMS - existing.totalCount);
        const remaining = Math.min(workingRemaining, totalRemaining);
        const toInsert = remaining > 0 ? freshCandidates.slice(0, remaining) : [];
        const droppedByCap = Math.max(0, freshCandidates.length - toInsert.length);
        const isPartialRecord = Boolean(partial || droppedByCap > 0);

        let savedCount = 0;
        const savedIds = [];
        for (const entry of toInsert) {
          const { item, candidateKey } = entry;
          const { activity, deduplicated } = this.store.appendTaskActivity({
            task_id: task.id,
            root_task_id: rootTaskId,
            context_id: task.context_id,
            actor_id: task.to_agent_id,
            claim_token: attemptId,
            kind: "system",
            body: item.text,
            evidence: [],
            dedupe_key: candidateKey,
            created_at: item.source_time || capturedIso,
          });
          if (deduplicated) {
            dedupedCount += 1;
          } else {
            savedCount += 1;
            savedIds.push(activity.id);
          }
        }

        return {
          task_id: task.id,
          context_id: task.context_id,
          phase: "working",
          saved_count: savedCount,
          deduplicated_count: dedupedCount,
          dropped_by_cap: droppedByCap,
          partial: isPartialRecord,
          activity_ids: savedIds,
          deduplicated: savedCount === 0 && dedupedCount > 0,
          __notify: savedCount > 0,
          __agentId: task.to_agent_id,
          __state: task.state,
        };
      });

      const { __notify, __agentId, __state, ...publicResult } = outcome;
      if (__notify) {
        this._publishTranscriptActivitiesUpdated({
          taskId: publicResult.task_id,
          contextId: publicResult.context_id,
          agentId: __agentId,
          deviceId: effDeviceId,
          state: __state,
        });
      }
      return publicResult;
    }

    if (typeof grantToken !== "string" || !grantToken.startsWith("ah_tr_") || grantToken.length < 16) {
      throw makeHttpError("缺少或非法的过程摘录补写授权", 403, "invalid_grant");
    }
    const tokenHash = crypto.createHash("sha256").update(grantToken, "utf8").digest("hex");
    const grant = this._transcriptGrants.get(tokenHash);
    if (!grant || !timingSafeEqualStr(grant.tokenHash, tokenHash)) {
      throw makeHttpError("过程摘录补写授权无效或已过期", 403, "grant_expired");
    }
    if (now > grant.expiresAt) {
      this._transcriptGrants.delete(tokenHash);
      throw makeHttpError("过程摘录补写授权已过期", 403, "grant_expired");
    }
    if (grant.deviceId !== effDeviceId || grant.taskId !== String(taskId || "")) {
      throw makeHttpError("过程摘录补写授权与设备或任务不匹配", 403, "grant_mismatch");
    }

    const normalized = normalizeServerTranscriptItems(items, {
      maxItems: T3_TRANSCRIPT_MAX_ITEMS,
      maxChars: T3_TRANSCRIPT_MAX_CHARS,
      nowMs: now,
    });
    if (!normalized.ok) {
      throw makeHttpError(normalized.error, 400, normalized.code || "invalid_excerpts");
    }
    const contentHash = computeIdempotencyHash({
      partial: Boolean(partial),
      items: normalized.items.map((it) => ({
        text: it.text,
        msg_key: it.msg_key,
        seq: it.seq,
        has_source_time: it.has_source_time,
        source_time: it.source_time || "",
      })),
    });

    const outcome = this.store.transaction(() => {
      const task = this.store.getTask(grant.taskId);
      if (!task) {
        throw makeHttpError("任务不存在或已删除", 404, "task_not_found");
      }
      if (!deviceOwnsAgent(this.store, effDeviceId, task.to_agent_id)) {
        throw makeHttpError("设备已不再归属该任务执行者", 403, "forbidden");
      }
      if (task.state !== grant.state) {
        throw makeHttpError("任务状态已变更，无法补写过程摘录", 409, "stale_grant");
      }
      if (Number(task.completed_at || 0) !== grant.completedAt || Number(task.retry_count || 0) !== grant.retryCount) {
        throw makeHttpError("任务执行轮次已变更，无法补写过程摘录", 409, "stale_grant");
      }

      if (grant.consumed) {
        if (grant.contentHash === contentHash) {
          return { ...grant.response, deduplicated: true, __notify: false };
        }
        throw makeHttpError("过程摘录补写授权已使用，禁止追加或修改内容", 409, "grant_already_used");
      }

      const agent = this.store.getAgent(task.to_agent_id);
      if (agent?.metadata?.save_transcript_excerpts !== true) {
        throw makeHttpError("当前节点未开启过程摘录开关", 403, "transcript_excerpts_disabled");
      }

      const existing = this._readExistingTranscriptState(task.id);
      const remaining = Math.max(0, T3_TRANSCRIPT_MAX_ITEMS - existing.totalCount);

      // 先按稳定去重键过滤已落库重复条目，再按剩余额度截断插入新条目，避免重叠批次挤占新条目配额。
      let dedupedCount = 0;
      const freshCandidates = [];
      for (const item of normalized.items) {
        const probeKey = buildTranscriptDedupeKey({
          taskId: task.id,
          attemptId: grant.attemptId,
          seq: item.seq,
          hasSourceTime: item.has_source_time,
          msgKey: item.msg_key,
          text: item.text,
          partial: false,
        });
        const candMeta = parseTranscriptDedupeIdentity(probeKey);
        if (existing.rawKeys.has(probeKey) || (candMeta && existing.stableKeys.has(candMeta.stable_key))) {
          dedupedCount += 1;
          continue;
        }
        freshCandidates.push(item);
      }

      const toInsert = remaining > 0 ? freshCandidates.slice(0, remaining) : [];
      const droppedByCap = Math.max(0, freshCandidates.length - toInsert.length);
      const isPartialRecord = Boolean(partial || droppedByCap > 0);
      const rootTaskId = this.resolveRootTaskId(task);
      const capturedIso = new Date(now).toISOString();

      let savedCount = 0;
      const savedIds = [];
      for (const item of toInsert) {
        const serverDedupeKey = buildTranscriptDedupeKey({
          taskId: task.id,
          attemptId: grant.attemptId,
          seq: item.seq,
          hasSourceTime: item.has_source_time,
          msgKey: item.msg_key,
          text: item.text,
          partial: isPartialRecord,
        });
        const { activity, deduplicated } = this.store.appendTaskActivity({
          task_id: task.id,
          root_task_id: rootTaskId,
          context_id: task.context_id,
          actor_id: task.to_agent_id,
          claim_token: grant.attemptId,
          kind: "system",
          body: item.text,
          evidence: [],
          dedupe_key: serverDedupeKey,
          created_at: item.source_time || capturedIso,
        });
        if (deduplicated) {
          dedupedCount += 1;
        } else {
          savedCount += 1;
          savedIds.push(activity.id);
        }
      }

      // 若出现 partial=true 且本批未新增任何行，在未达上限且尚无 partial 标记时写入单条轻量提示，确保控制台可感知。
      if (isPartialRecord && savedCount === 0 && !existing.hasPartial && remaining > 0) {
        const noticeKey = buildTranscriptPartialNoticeKey({ taskId: task.id, attemptId: grant.attemptId });
        const noticeMeta = parseTranscriptDedupeIdentity(noticeKey);
        if (!existing.rawKeys.has(noticeKey) && !(noticeMeta && existing.stableKeys.has(noticeMeta.stable_key))) {
          const { activity, deduplicated } = this.store.appendTaskActivity({
            task_id: task.id,
            root_task_id: rootTaskId,
            context_id: task.context_id,
            actor_id: task.to_agent_id,
            claim_token: grant.attemptId,
            kind: "system",
            body: T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT,
            evidence: [],
            dedupe_key: noticeKey,
            created_at: capturedIso,
          });
          if (!deduplicated) {
            savedCount += 1;
            savedIds.push(activity.id);
          }
        }
      }

      const response = {
        task_id: task.id,
        context_id: task.context_id,
        saved_count: savedCount,
        deduplicated_count: dedupedCount,
        dropped_by_cap: droppedByCap,
        partial: isPartialRecord,
        activity_ids: savedIds,
        deduplicated: false,
      };
      grant.consumed = true;
      grant.contentHash = contentHash;
      grant.response = response;
      return { ...response, __notify: savedCount > 0, __agentId: task.to_agent_id, __state: task.state };
    });

    const { __notify, __agentId, __state, ...publicResult } = outcome;
    if (__notify) {
      this._publishTranscriptActivitiesUpdated({
        taskId: publicResult.task_id,
        contextId: publicResult.context_id,
        agentId: __agentId,
        deviceId: effDeviceId,
        state: __state,
      });
    }
    return publicResult;
  }

  setBeforeCommitTransitionHook(fn) {
    this._beforeCommitTransitionHook = typeof fn === "function" ? fn : null;
  }

  addTransitionListener(fn) {
    if (typeof fn !== "function") return () => {};
    this._transitionListeners.add(fn);
    return () => this.removeTransitionListener(fn);
  }

  removeTransitionListener(fn) {
    this._transitionListeners.delete(fn);
  }

  _emitTaskTransitionInTx(eventType, payload, { now = Date.now(), isBlocked = false } = {}) {
    let beforeCommitFailed = false;
    if (typeof this._beforeCommitTransitionHook === "function") {
      try {
        // 用嵌套 SAVEPOINT 隔离 Outbox 写入异常，确保任何编排层钩子故障绝不回滚已提交的外部任务结果
        this.store.transaction(() => {
          this._beforeCommitTransitionHook(eventType, payload, { now });
        });
      } catch {
        beforeCommitFailed = true;
        try {
          if (isBlocked) {
            this.coordinatorService?.handleTaskBlockedInTx?.(payload, { now });
          } else if (eventType !== "task.retried") {
            this.coordinatorService?.handleTaskTerminalInTx?.(payload, { now });
          }
        } catch {}
      }
    } else if (isBlocked) {
      this.coordinatorService?.handleTaskBlockedInTx?.(payload, { now });
    } else if (eventType !== "task.retried") {
      this.coordinatorService?.handleTaskTerminalInTx?.(payload, { now });
    }

    this.store.afterCommit(() => {
      if (
        payload?.id &&
        (eventType === "task.completed" ||
          eventType === "task.failed" ||
          eventType === "task.canceled" ||
          eventType === "task.rejected" ||
          eventType === "task.input_required" ||
          eventType === "task.auth_required")
      ) {
        this.clearProgressPublishState(payload.id);
      }
      if (this._transitionListeners.size > 0) {
        for (const listener of [...this._transitionListeners]) {
          try {
            listener(eventType, payload, { now, beforeCommitFailed });
          } catch {}
        }
      }
    });
  }

  _resolveAttachments(rawAttachments, { actor = null, fromNode = "owner", trustedFileIds = null } = {}) {
    const items = (Array.isArray(rawAttachments) ? rawAttachments : rawAttachments ? [rawAttachments] : []).filter(Boolean);
    if (!items.length) return { attachments: [], fileIds: [] };

    const effectiveActor =
      actor || (String(fromNode) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(fromNode) });
    const normalized = [];
    const fileIds = new Set();

    for (const item of items) {
      const fileId = extractHubFileId(item);
      if (fileId) {
        const meta = this.store.getFileMeta(fileId);
        if (!meta) {
          throw makeHttpError(`附件不存在或已过期: ${fileId}`, 404, "file_not_found");
        }
        const isTrusted = trustedFileIds instanceof Set && trustedFileIds.has(meta.id);
        if (!isTrusted && !actorCanAccessFile(effectiveActor, meta, this.store)) {
          throw makeHttpError(`无权引用该附件: ${fileId}`, 403, "file_forbidden");
        }
        const customName = typeof item === "object" && item?.name ? String(item.name).trim().slice(0, 200) : "";
        normalized.push({
          id: meta.id,
          uri: `hub://files/${meta.id}`,
          name: customName || meta.name,
          mime: meta.mime,
          size: meta.size,
          sha256: meta.sha256,
          download_path: `/api/v1/files/${meta.id}`,
        });
        fileIds.add(meta.id);
      } else if (typeof item === "string") {
        const uri = item.trim();
        if (!uri) continue;
        normalized.push({
          uri,
          name: uri.split("/").pop()?.slice(0, 200) || "attachment",
        });
      } else if (typeof item === "object") {
        const out = {};
        if (item.uri) out.uri = String(item.uri);
        if (item.url) out.url = String(item.url);
        if (item.name) out.name = String(item.name).slice(0, 200);
        if (item.mime) out.mime = String(item.mime).slice(0, 120);
        if (Number.isFinite(Number(item.size))) out.size = Number(item.size);
        if (Object.keys(out).length > 0) normalized.push(out);
      }
    }

    return { attachments: normalized, fileIds: [...fileIds] };
  }

  _stmt(sql) {
    return typeof this.store.stmt === "function" ? this.store.stmt(sql) : this.store.db.prepare(sql);
  }

  _stmtForIn(sql, argCount = 0) {
    if (typeof this.store.stmtForIn === "function") return this.store.stmtForIn(sql, argCount);
    if (Number(argCount) <= 16) return this._stmt(sql);
    return this.store.db.prepare(sql);
  }

  _isCrossContextFile(fileId, targetContextId, allowFileIds = null) {
    if (!fileId || !targetContextId) return false;
    if (allowFileIds instanceof Set && allowFileIds.has(fileId)) return false;
    if (typeof this.store.listFileLinkedContexts === "function") {
      return this.store.listFileLinkedContexts(fileId).some((cid) => cid && cid !== targetContextId);
    }
    if (typeof this.store.listFileLinkedTasks !== "function") return false;
    const linked = this.store.listFileLinkedTasks(fileId);
    return linked.some((lt) => lt.context_id && lt.context_id !== targetContextId);
  }

  // 统一事务内任务落库、消息写入、附件授权、预检审批与事件发射（首轮派单、协作子任务与跨轮唤醒共用唯一路径）。
  _createTaskRecordInTx({
    taskId = randomId("tsk"),
    contextId,
    parentTaskId = null,
    runId = null,
    stepIndex = null,
    fromNode = "owner",
    agent,
    title = "",
    inputText = "",
    params = {},
    attachments = [],
    fileIds = [],
    model = "",
    thinkingLevel = "",
    workspace = "",
    priority = 5,
    source = "direct",
    scheduleId = null,
    maxRetries = 0,
    timeoutSec = 600,
    coordinatorSubtask = false,
    now = Date.now(),
  }) {
    const isScript = isScriptWorker(agent);
    const localApprovalAlways = agent.metadata?.local_approval_policy === "always";
    const isPolicyAlways = isScript
      ? (scriptRequiresApproval(agent) || localApprovalAlways)
      : (agent.approval_policy === "always" || localApprovalAlways);
    const requirePreflight = isPolicyAlways || Boolean(params?.require_approval);
    const initialState = requirePreflight ? "auth-required" : "submitted";
    const seq = this.store.nextSeq();

    this._stmt(`
      INSERT INTO tasks (
        id, context_id, parent_task_id, run_id, step_index, from_node, to_agent_id, title, input_text,
        params_json, attachments_json, model, thinking_level, workspace, state, priority, source, schedule_id,
        progress_json, receipt_json, error_message, retry_count, max_retries, timeout_sec,
        claimed_by, claimed_at, lease_until,
        created_at, updated_at, completed_at, changed_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', NULL, NULL, 0, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?)
    `).run(
      taskId,
      String(contextId),
      parentTaskId ? String(parentTaskId) : null,
      runId ? String(runId) : null,
      stepIndex !== null && stepIndex !== undefined ? Math.trunc(Number(stepIndex)) : null,
      String(fromNode),
      agent.id,
      String(title || ""),
      String(inputText || ""),
      JSON.stringify(params || {}),
      JSON.stringify(attachments || []),
      String(model || ""),
      String(thinkingLevel || ""),
      String(workspace || ""),
      initialState,
      Number(priority || 5),
      String(source || "direct"),
      scheduleId ? String(scheduleId) : null,
      Number(maxRetries ?? 0),
      Number(timeoutSec || 600),
      now,
      now,
      seq
    );

    // dispatch 正文已存入 tasks.input_text 与 tasks_fts；messages 只存轻量事件引用，读取侧按需水合，避免 2x 存储与 FTS 索引放大。
    const dispatchMsg = this.store.appendMessage({
      task_id: taskId,
      context_id: String(contextId),
      from_node: String(fromNode),
      kind: "dispatch",
      body: "",
      data: {
        title: String(title || ""),
        model: String(model || ""),
        thinking_level: String(thinkingLevel || ""),
        ...(workspace ? { workspace: String(workspace) } : {}),
        params: params || {},
        to_agent_id: agent.id,
        _body_ref: "task.input_text",
      },
      attachments: attachments || [],
      created_at: now,
    });

    for (const fid of fileIds || []) {
      this.store.linkFileToTask({
        fileId: fid,
        taskId,
        contextId: String(contextId),
        createdAt: now,
      });
    }

    let authReasonSummary = requirePreflight ? "执行前需机主签名确认" : undefined;
    if (requirePreflight) {
      const authRequestId = randomId("req");
      const scriptInputs = isScript && params?.inputs && typeof params.inputs === "object" && !Array.isArray(params.inputs)
        ? params.inputs
        : {};
      const inputsPreview = isScript ? formatScriptInputsPreview(scriptInputs, { maxLen: 280 }) : "";
      const scriptActionSummary = isScript
        ? (inputsPreview
            ? `快捷命令「${agent.name}」参数：${inputsPreview}`
            : `快捷命令「${agent.name}」（无额外参数）`)
        : "";
      const scriptCommandPreview = isScript
        ? (inputsPreview
            ? `参数: ${inputsPreview}`
            : `快捷命令: ${agent.name}（无额外参数）`)
        : "";
      if (isScript && inputsPreview) {
        authReasonSummary = `执行前需机主签名确认（参数：${inputsPreview.slice(0, 120)}）`;
      }
      this.store.appendMessage({
        task_id: taskId,
        context_id: String(contextId),
        from_node: "hub",
        kind: "auth_request",
        body: isScript
          ? (isPolicyAlways
              ? `快捷命令「${agent.name}」配置为执行前需机主审批${inputsPreview ? `（参数：${inputsPreview}）` : "（无额外参数）"}`
              : `该快捷命令任务要求执行前需机主审批${inputsPreview ? `（参数：${inputsPreview}）` : "（无额外参数）"}`)
          : (isPolicyAlways
              ? `Agent「${agent.name}」配置为执行前需机主审批`
              : `该任务要求执行前需机主审批（require_approval）`),
        data: {
          request_id: authRequestId,
          reason: isPolicyAlways
            ? (isScript ? `快捷命令「${agent.name}」配置为每次执行前确认（approval_policy=always）` : "预检审批策略（approval_policy=always）")
            : "任务显式要求执行前审批（require_approval）",
          risk_level: "preflight",
          title: String(title || ""),
          ...(isScript
            ? {
                worker_kind: "script",
                inputs: scriptInputs,
                action_summary: scriptActionSummary.slice(0, 300),
                command_preview: scriptCommandPreview.slice(0, 300),
              }
            : {}),
        },
        created_at: now,
      });
    }

    const task = this.store.getTask(taskId);
    this.store.emitChange({
      type: requirePreflight ? "task.auth_required" : "task.created",
      seq,
      taskId,
      contextId: String(contextId),
      fromNode: String(fromNode),
      agentId: agent.id,
      deviceId: agent.device_id ?? null,
      state: initialState,
      title: String(title || ""),
      reason: authReasonSummary,
      messageId: dispatchMsg.id,
      ...(coordinatorSubtask ? { coordinatorSubtask: true } : {}),
    });
    return task;
  }

  // 构建同 Thread（context_id）的跨任务前序摘要，便于新接入的 Worker 或续接任务拿到完整前情。
  buildContextHistory(contextId, excludeTaskId = null, limit = 10) {
    // 按创建时间与 rowid 倒序取最近 50 条再反转为严格创建正序，避免长线程超 50 条冻结与同毫秒扇出顺序翻转
    const rows = this._stmt(
      "SELECT * FROM tasks WHERE context_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50"
    ).all(String(contextId));
    const tasks = rows.reverse().map(serializeTask);
    const history = [];
    for (const t of tasks) {
      if (excludeTaskId && t.id === excludeTaskId) continue;
      if (!["completed", "failed", "input-required", "auth-required", "working"].includes(t.state)) continue;
      // 已标为「已处理 / 消红」的旧失败不再喂给后续 Agent，避免过期报错污染上下文
      if (FAILED_STATES.has(t.state) && t.resolved_at) continue;
      const summary = t.receipt?.text || t.receipt?.summary || t.error_message || "";
      // 同轮并发扇出下仍在执行且尚无产出的兄弟任务，不注入其他节点的上下文前情，避免浪费 Token 与身份串联
      if (t.state === "working" && !String(summary).trim()) continue;
      // 防止超长历史任务或含协作指引的轮次任务在普通线程中撑爆上下文
      const rawInput = isCoordinatorTask(t) ? stripCoordinatorGuideText(t) : String(t.input_text || "");
      const truncatedInput = rawInput.length > 1200 ? `${rawInput.slice(0, 1200)}…` : rawInput;
      history.push({
        task_id: t.id,
        to_agent_id: t.to_agent_id,
        from_node: t.from_node,
        title: trustedTaskTitle(t),
        input_text: truncatedInput,
        state: t.state,
        summary: String(summary).slice(0, 2400),
        created_at: t.created_at,
        completed_at: t.completed_at,
        changed_seq: t.changed_seq,
      });
    }
    return history.slice(-limit);
  }

  getTaskDetail(taskId, options = {}) {
    const { includeContextHistory = true, compactForClaim = false } = options;
    const task = this.store.getTask(taskId);
    if (!task) return null;
    const rawMessages = this.store.listMessages(taskId);
    const isCoordRole = isCoordinatorSubtask(task) || isCoordinatorTask(task);
    const isSelfContainedSource = task.source === "workflow" || task.source === "relay";
    const explicitIncludeHistory =
      Object.prototype.hasOwnProperty.call(options, "includeContextHistory") &&
      options.includeContextHistory === true &&
      !compactForClaim;
    // 透明水合瘦身存储的 dispatch/receipt 消息；claim 响应中仍保持 dispatch.body === "" 去重。
    const messages = hydrateTaskMessages(task, rawMessages, { stripDispatchBody: compactForClaim });
    // 负责人轮次、协作子任务与已内嵌上一步产出的 workflow/relay 任务已各自持有完整上下文，
    // 跳过全线程 context_history 避免重复灌入与交叉污染（未显式传 includeContextHistory=true 时跳过，claim 始终精简）。
    const skipContextHistory =
      (compactForClaim && isCoordRole) ||
      (isSelfContainedSource && !explicitIncludeHistory);
    const context_history =
      includeContextHistory && !skipContextHistory
        ? this.buildContextHistory(task.context_id, task.id)
        : [];
    const schemaValidation = evaluateReceiptSchemaValidation(task);
    const failure = presentTaskFailure(task);
    return {
      ...task,
      receipt_quality: evaluateReceiptQuality(task),
      ...(schemaValidation ? { receipt_schema_validation: schemaValidation } : {}),
      ...(failure ? { failure } : {}),
      deliverables: collectTaskDeliverables(task),
      messages,
      context_history,
    };
  }

  // 派单（支持单目标 to: "id" 与多目标扇出 to: ["a", "b"]，共享同一个 context_id）
  dispatchTasks({
    fromNode = "owner",
    to,
    title = "",
    inputText = "",
    params = {},
    attachments = [],
    actor = null,
    model = "",
    thinkingLevel = "",
    thinking_level = "",
    workspace = "",
    isolation = "",
    baseRef = "",
    base_ref = "",
    receiptSchema = null,
    receipt_schema = null,
    priority = 5,
    contextId = "",
    parentTaskId = null,
    runId = null,
    stepIndex = null,
    source = "direct",
    scheduleId = null,
    touchScheduleRunAt = true,
    idempotencyKey = "",
    timeoutSec,
    maxRetries = undefined,
    trustedFileIds = null,
    coordinator = null,
    coordinatorExternalDataOffset = null,
    summarizeBy = "",
    claimToken = null,
    claim_token = null,
    parentClaimToken = null,
    parent_claim_token = null,
    triggeredByActivityId = null,
    triggered_by_activity_id = null,
    notifyOnComplete = undefined,
    notify_on_complete = undefined,
    isEdgeScheduleTrigger = false,
  } = {}) {
    const targetsRaw = Array.isArray(to) ? to : to ? [to] : [];
    const targets = [...new Set(targetsRaw.map((x) => String(x || "").trim()).filter(Boolean))];
    if (!targets.length) {
      throw makeHttpError("必须至少指定一个目标 Agent (to)", 400, "missing_target");
    }

    const rawThinking = thinkingLevel !== "" ? thinkingLevel : thinking_level;
    const normThinking = normalizeThinkingLevel(rawThinking, { strict: true });
    if (!isValidModelInput(model)) {
      throw makeHttpError(`非法模型参数: ${String(model).slice(0, 40)}`, 400, "invalid_model");
    }
    const normWorkspace = validateWorkspaceName(workspace);
    const normIsolation = validateWorkspaceIsolation(isolation !== "" ? isolation : params?.isolation);
    const rawBaseRef = baseRef !== "" ? baseRef : (base_ref !== "" ? base_ref : (params?.base_ref ?? ""));
    const normBaseRef = validateGitBaseRef(rawBaseRef);
    const rawReceiptSchema = receiptSchema ?? receipt_schema ?? params?.receipt_schema ?? null;
    const normReceiptSchema = normalizeReceiptSchema(rawReceiptSchema);

    // 剥离合法声明的 receipt_schema 再做 EXEC_CONTROL_KEYS 扫描，避免业务 Schema 定义如 thinking/command 等属性名被误拦。
    const paramsForControlCheck = params && typeof params === "object" && !Array.isArray(params)
      ? (() => {
          const copy = { ...params };
          delete copy.receipt_schema;
          return copy;
        })()
      : params;
    const forbidden = controlKeysIn(paramsForControlCheck);
    if (forbidden.length) {
      throw makeHttpError(`任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
    }

    const scope = `dispatch:${fromNode}`;
    const hasCoordinatorReq = isCoordinatorRequested(coordinator);
    const reqContextId = String(contextId || "").trim();
    const safePriority = Math.min(Math.max(Number(priority || 5), 1), 10);
    const hasExplicitTimeout = timeoutSec !== undefined && timeoutSec !== null && timeoutSec !== "";
    const safeTimeout = clampTimeoutSec(timeoutSec);
    const hasExplicitMaxRetries = maxRetries !== undefined && maxRetries !== null && maxRetries !== "";
    const effectiveParentClaimToken = claimToken ?? claim_token ?? parentClaimToken ?? parent_claim_token ?? null;
    const effectiveTriggeredByActivityId = triggeredByActivityId ?? triggered_by_activity_id ?? null;
    const rawNotifyOnComplete = notifyOnComplete !== undefined ? notifyOnComplete : notify_on_complete;
    const now = Date.now();

    return this.store.transaction(() => {
      const cleanBaseParams = stripUntrustedCoordinatorParams(params);
      delete cleanBaseParams._timeout_explicit;
      // 保留内部标记 _edge_schedule 仅由受信任的 Edge 反向触发/重试入口写入，剥离一切外部业务参数注入。
      delete cleanBaseParams._edge_schedule;
      if (isEdgeScheduleTrigger) {
        cleanBaseParams._edge_schedule = 1;
      }
      if (rawNotifyOnComplete !== undefined) {
        if (rawNotifyOnComplete === true) cleanBaseParams.notify_on_complete = true;
        else if (rawNotifyOnComplete === false) delete cleanBaseParams.notify_on_complete;
      }
      const rawParentTaskId = parentTaskId ? String(parentTaskId).trim() : "";
      const idemHash = idempotencyKey
        ? computeIdempotencyHash({
            to: targets,
            title: String(title || ""),
            inputText: String(inputText || ""),
            params: cleanBaseParams,
            attachments: Array.isArray(attachments) ? attachments : [],
            model: String(model || ""),
            thinking: normThinking,
            workspace: normWorkspace,
            isolation: normIsolation,
            baseRef: normBaseRef,
            receiptSchema: normReceiptSchema,
            priority: safePriority,
            timeoutSec: hasExplicitTimeout ? safeTimeout : null,
            maxRetries: hasExplicitMaxRetries ? Number(maxRetries) : null,
            contextId: reqContextId,
            parentTaskId: rawParentTaskId,
            coordinator: coordinator ?? null,
            summarizeBy: String(summarizeBy || ""),
            ...(effectiveTriggeredByActivityId !== null && effectiveTriggeredByActivityId !== ""
              ? { triggeredByActivityId: Number(effectiveTriggeredByActivityId) }
              : {}),
          })
        : "";
      const cachedDispatch = readIdempotencyWithHash(this.store, scope, idempotencyKey, idemHash);
      if (cachedDispatch) return cachedDispatch;
      const rawParentTask = rawParentTaskId ? this.store.getTask(rawParentTaskId) : null;

      // 统一入口归属与防绕过：发件人正处于未终态协作轮次时，中台强制归属或拦阻旁路（同时放行既有静态流的续派）
      const { parentTask } = this.coordinatorService.resolveActiveRoundAttribution({
        fromNode,
        actor,
        rawParentTaskId,
        parentTask: rawParentTask,
        reqContextId,
        hasCoordinatorReq,
        isWorkflowDispatch: Boolean(runId) || String(source || "") === "relay",
        runId,
      });
      const effectiveParentTaskId = parentTask ? parentTask.id : (rawParentTaskId || null);

      let coordConfig = null;
      if (hasCoordinatorReq) {
        if (targets.length !== 1) {
          throw makeHttpError("负责人异步协作仅支持指定 1 位负责人 Agent", 400, "coordinator_single_target_only");
        }
        const preTarget = this.store.getAgent(targets[0]);
        if (!preTarget) {
          throw makeHttpError(`目标 Agent 不存在: ${targets[0]}`, 404, "agent_not_found");
        }
        coordConfig = this.coordinatorService.prepareInitialRound({
          rawCoordinator: coordinator,
          targets,
          targetAgent: preTarget,
          parentTask,
          summarizeBy,
        });
      }

      const subtaskCtx = parentTask && isCoordinatorTask(parentTask)
        ? this.coordinatorService.validateAndPrepareSubtaskInTx({
            parentTask,
            targets,
            fromNode,
            actor,
            contextId: reqContextId,
            claimToken: effectiveParentClaimToken,
            triggeredByActivityId: effectiveTriggeredByActivityId,
            now,
          })
        : null;

      const finalContextId = subtaskCtx?.effectiveContextId || reqContextId || randomId("ctx");
      const effectiveScheduleId = scheduleId ? String(scheduleId) : (subtaskCtx?.effectiveScheduleId || null);

      const { attachments: normalizedAttachments, fileIds } = this._resolveAttachments(attachments, {
        actor,
        fromNode,
        trustedFileIds,
      });
      // 对称跨上下文附件防护：非机主在协作子任务派单时，禁止把其他 context_id 的 Hub 文件挂入当前协作上下文
      const isOwnerSender = actor ? actor.kind === "owner" : String(fromNode) === "owner";
      if (subtaskCtx && !isOwnerSender && fileIds.length) {
        for (const fid of fileIds) {
          if (this._isCrossContextFile(fid, finalContextId, subtaskCtx.rootInitHubIds)) {
            throw makeHttpError(`禁止在协作子任务中引用其他上下文的附件: ${fid}`, 403, "file_forbidden");
          }
        }
      }
      const effectiveSource = coordConfig
        ? COORDINATOR_ROOT_SOURCE
        : subtaskCtx
          ? COORDINATOR_SUBTASK_SOURCE
          : String(source || "direct");
      // 负责人首轮与协作子任务未显式指定 max_retries 时默认 0，防止双倍派单与副作用重跑；普通任务保持 MAX_RETRIES
      const defaultRetries = coordConfig || subtaskCtx ? 0 : MAX_RETRIES;
      const rawMaxRetries = hasExplicitMaxRetries ? Number(maxRetries) : defaultRetries;
      const safeMaxRetries = Number.isFinite(rawMaxRetries)
        ? Math.min(Math.max(Math.trunc(rawMaxRetries), 0), 5)
        : defaultRetries;

      // 多目标混发时拒绝共用一份 inputs，避免不同脚本互相校验失败或污染 AI Agent 任务参数。
      if (cleanBaseParams.inputs !== undefined && targets.length > 1) {
        const hasScriptTarget = targets.some((id) => isScriptWorker(this.store.getAgent(id)));
        if (hasScriptTarget) {
          throw makeHttpError("快捷命令传参 (params.inputs) 仅支持单目标派发", 400, "script_inputs_single_target_only");
        }
      }
      const created = [];
      for (const targetId of targets) {
        const { agent, resolved, workspace: effectiveWorkspace } = assertTargetDispatchable(this.store, targetId, {
          model,
          thinkingLevel: normThinking,
          workspace: normWorkspace,
          overrideSource: "dispatch",
          actor,
          fromNode,
        });

        const taskId = randomId("tsk");
        const taskTitle = String(title || "").trim() || String(inputText || "").trim().slice(0, 80) || `Task -> ${agent.name}`;
        const chosenModel = resolved.effective_model;
        const chosenThinking = resolved.effective_thinking;

        let finalInputText = String(inputText || "");
        let finalParams = {
          ...cleanBaseParams,
          ...(hasExplicitTimeout ? { _timeout_explicit: true } : {}),
        };
        // 零迁移落库：仅在 worktree 隔离、显式指定 base_ref 或声明 receipt_schema 时写入 params_json
        if (normIsolation === "worktree") finalParams.isolation = "worktree";
        else delete finalParams.isolation;
        if (normBaseRef) finalParams.base_ref = normBaseRef;
        else delete finalParams.base_ref;
        if (normReceiptSchema) finalParams.receipt_schema = normReceiptSchema;
        else delete finalParams.receipt_schema;
        if (isScriptWorker(agent)) {
          const { normalizedInputs } = validateScriptInputs(cleanBaseParams.inputs, agent.metadata?.args_schema, {
            label: agent.name || agent.id,
          });
          if (Object.keys(normalizedInputs).length > 0) finalParams.inputs = normalizedInputs;
          else delete finalParams.inputs;
        }
        if (coordConfig) {
          const deadlineSec = Number(coordConfig.deadline_sec || DEFAULT_COORDINATOR_DEADLINE_SEC);
          const validExtOffset =
            Number.isInteger(coordinatorExternalDataOffset) &&
            coordinatorExternalDataOffset >= 0 &&
            coordinatorExternalDataOffset <= finalInputText.length
              ? coordinatorExternalDataOffset
              : null;
          const maxProactiveWakes = Number(coordConfig.max_proactive_wakes ?? DEFAULT_MAX_PROACTIVE_WAKES);
          finalParams.coordinator = {
            _origin: COORDINATOR_ORIGIN,
            enabled: true,
            root_task_id: taskId,
            prev_round_task_id: null,
            round: 1,
            business_round: 1,
            wake_kind: "business",
            proactive_wake_used: 0,
            progress_wake_used: 0,
            max_proactive_wakes: maxProactiveWakes,
            max_rounds: coordConfig.max_rounds,
            max_subtasks: coordConfig.max_subtasks,
            allowed_agents: coordConfig.allowed_agents,
            wake_policy: coordConfig.wake_policy || "all",
            ...(coordConfig.wake_on_failure === true ? { wake_on_failure: true } : {}),
            ...(coordConfig.wake_on_progress === true ? { wake_on_progress: true } : {}),
            deadline_sec: deadlineSec,
            deadline_at: now + deadlineSec * 1000,
            guide_offset: finalInputText.length,
            ...(validExtOffset !== null ? { external_data_offset: validExtOffset } : {}),
            wakeup_task_id: null,
            status: "running",
            current_round: 1,
            latest_round_task_id: taskId,
            total_subtasks: 0,
            stopped: false,
            stopped_at: null,
            stopped_by: null,
            stop_reason: "",
            finished_at: null,
            final_task_id: null,
            error_message: "",
          };
          finalInputText += this.coordinatorService.buildRoundGuidance({
            taskId,
            contextId: finalContextId,
            coordinatorAgentId: agent.id,
            round: 1,
            businessRound: 1,
            wakeKind: "business",
            proactiveWakeUsed: 0,
            maxProactiveWakes,
            maxRounds: coordConfig.max_rounds,
            totalSubtasks: 0,
            maxSubtasks: coordConfig.max_subtasks,
            allowedAgents: coordConfig.allowed_agents,
            taskCategory: classifyTaskCategory({
              title: taskTitle,
              input_text: finalInputText,
              params: finalParams,
              workspace: effectiveWorkspace,
            }),
            now,
          });
        } else if (subtaskCtx) {
          finalParams._coord_subtask = { ...subtaskCtx.subtaskMeta };
          if (subtaskCtx.rootRequireApproval) finalParams.require_approval = true;
        }

        const task = this._createTaskRecordInTx({
          taskId,
          contextId: finalContextId,
          parentTaskId: effectiveParentTaskId,
          runId: runId ? String(runId) : null,
          stepIndex,
          fromNode: String(fromNode),
          agent,
          title: taskTitle,
          inputText: finalInputText,
          params: finalParams,
          attachments: normalizedAttachments,
          fileIds,
          model: chosenModel,
          thinkingLevel: chosenThinking,
          workspace: effectiveWorkspace,
          priority: safePriority,
          source: effectiveSource,
          scheduleId: effectiveScheduleId,
          maxRetries: safeMaxRetries,
          timeoutSec: safeTimeout,
          coordinatorSubtask: Boolean(subtaskCtx),
          now,
        });

        if (effectiveScheduleId && touchScheduleRunAt && !coordConfig && !subtaskCtx) {
          const schDriver = isHubScheduleTask({ run_id: runId, source: effectiveSource, params: finalParams })
            ? "hub"
            : isEdgeScheduleTrigger || effectiveSource === "edge_cron" || effectiveSource === "manual"
              ? "edge"
              : null;
          if (schDriver) {
            this.store.recordScheduleTaskActivity(agent.id, effectiveScheduleId, {
              taskId,
              touchRunAt: true,
              clearAlert: true,
              contextId: finalContextId,
              driver: schDriver,
              now,
            });
          }
        }

        created.push(task);
      }

      const result = {
        context_id: finalContextId,
        tasks: created,
        ...(coordConfig && created[0]
          ? { coordinator: summarizeThreadCoordinators(created).coordinator }
          : {}),
      };
      if (idempotencyKey) {
        saveIdempotencyWithHash(this.store, scope, idempotencyKey, idemHash, result);
      }
      return result;
    });
  }

  _resolveLeaseSec(leaseSec, timeoutSec) {
    if (leaseSec !== undefined && leaseSec !== null && leaseSec !== "") {
      const n = Number(leaseSec);
      if (!Number.isFinite(n) || n <= 0) {
        throw makeHttpError("lease_sec 必须是大于 0 的数字", 400, "invalid_lease_sec");
      }
      return Math.min(Math.max(Math.trunc(n), MIN_TASK_LEASE_SEC), MAX_TASK_LEASE_SEC);
    }
    const aligned = Math.max(
      Number(this.defaultLeaseSec) || DEFAULT_TASK_LEASE_SEC,
      clampTimeoutSec(timeoutSec) + TASK_LEASE_GRACE_SEC
    );
    return Math.min(Math.max(aligned, MIN_TASK_LEASE_SEC), MAX_TASK_LEASE_SEC);
  }

  // 服务层契约：TaskService 属于无鉴权领域状态机，agentIds 与 claimant 必须由上层 HTTP / MCP 网关
  // 从已验签令牌派生后注入，严禁将客户端自报的 agent_ids 或 claimant 未经收窄直接透传至此。
  claimNext({ agentIds, claimant, leaseSec, grantId = "" } = {}) {
    const ids = [...new Set((Array.isArray(agentIds) ? agentIds : [agentIds]).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) return null;

    const placeholders = ids.map(() => "?").join(",");
    const selectSql = `
      SELECT t.* FROM tasks t
      JOIN agents a ON a.id = t.to_agent_id
      LEFT JOIN devices d ON d.id = a.device_id
      WHERE t.to_agent_id IN (${placeholders})
        AND t.state = 'submitted'
        AND a.enabled = 1
        AND a.kind != 'controller'
        AND (CASE WHEN json_valid(a.metadata_json) = 1 THEN CASE WHEN json_type(a.metadata_json) = 'object' THEN json_extract(a.metadata_json, '$.local_missing') ELSE NULL END ELSE NULL END) IS NOT 1
        AND (a.device_id IS NULL OR d.enabled = 1)
      ORDER BY t.priority DESC, t.created_at ASC
      LIMIT 1
    `;
    // 空队列先只读检查，避免每次空认领都开启一次 SQLite BEGIN IMMEDIATE 写事务
    if (!this.store._inTx) {
      const probe = this._stmt(
        `SELECT t.id FROM tasks t
         JOIN agents a ON a.id = t.to_agent_id
         LEFT JOIN devices d ON d.id = a.device_id
         WHERE t.to_agent_id IN (${placeholders})
           AND t.state = 'submitted'
           AND a.enabled = 1
           AND a.kind != 'controller'
           AND (CASE WHEN json_valid(a.metadata_json) = 1 THEN CASE WHEN json_type(a.metadata_json) = 'object' THEN json_extract(a.metadata_json, '$.local_missing') ELSE NULL END ELSE NULL END) IS NOT 1
           AND (a.device_id IS NULL OR d.enabled = 1)
         ORDER BY t.priority DESC, t.created_at ASC
         LIMIT 1`
      ).get(...ids);
      if (!probe) return null;
    }

    return this.store.transaction(() => {
      const candidate = this._stmt(selectSql).get(...ids);
      if (!candidate) return null;
      return this._claimRow(candidate, { claimant: claimant || candidate.to_agent_id, leaseSec, grantId });
    });
  }

  // 服务层契约：TaskService 属于无鉴权领域状态机，allowedAgentIds 与 claimant 必须由上层 HTTP / MCP 网关
  // 从已验签令牌派生后注入，严禁将客户端自报字段直接透传至服务层跳过归属校验。
  claimTaskById(taskId, { claimant, allowedAgentIds = null, leaseSec, grantId = "" } = {}) {
    return this.store.transaction(() => {
      const row = this._stmt("SELECT * FROM tasks WHERE id = ?").get(String(taskId));
      if (!row) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (Array.isArray(allowedAgentIds) && !allowedAgentIds.includes(row.to_agent_id)) {
        throw makeHttpError("无权认领其他 Agent 的任务", 403, "forbidden");
      }
      const agent = this.store.getAgent(row.to_agent_id);
      if (agent && agent.kind === "controller") {
        throw makeHttpError("控制端不可认领任务", 403, "forbidden");
      }
      if (agent && !agent.enabled) {
        throw makeHttpError(`Agent 已暂停: ${agent.name}`, 409, "agent_paused");
      }
      if (agent && agent.metadata?.local_missing === true) {
        throw makeHttpError(`目标工具在本机未找到: ${agent.name || agent.id}`, 409, "worker_missing");
      }
      if (row.state !== "submitted") {
        throw makeHttpError(`任务当前状态为 ${row.state}，不可认领`, 409, "invalid_state");
      }
      return this._claimRow(row, { claimant: claimant || row.to_agent_id, leaseSec, grantId });
    });
  }

  _claimRow(row, { claimant, leaseSec, grantId = "" }) {
    const now = Date.now();
    const safeLease = this._resolveLeaseSec(leaseSec, row.timeout_sec);
    const leaseUntil = now + safeLease * 1000;
    const seq = this.store.nextSeq();
    // 每次认领签发唯一轮次令牌（Fencing Token），防止租约回收重领后遭旧会话迟到心跳/回执覆盖。
    const claimToken = randomId("clm");

    // 新一轮认领时清理旧一轮遗留的 schema 校验失败标记与私有防重放/心跳进展去重标记，避免跨轮次残留影响后续状态判定。
    let nextProgressJson = row.progress_json || "{}";
    if (
      typeof row.progress_json === "string" &&
      (row.progress_json.includes("receipt_schema_validation") ||
        row.progress_json.includes(REPLAY_GUARD_PROGRESS_KEY) ||
        row.progress_json.includes(PROGRESS_WAKE_HB_KEY))
    ) {
      try {
        const parsedProgress = JSON.parse(row.progress_json);
        if (parsedProgress && typeof parsedProgress === "object" && !Array.isArray(parsedProgress)) {
          delete parsedProgress.receipt_schema_validation;
          delete parsedProgress[REPLAY_GUARD_PROGRESS_KEY];
          delete parsedProgress[PROGRESS_WAKE_HB_KEY];
          nextProgressJson = JSON.stringify(parsedProgress);
        }
      } catch {}
    }

    const upd = this._stmt(`
      UPDATE tasks
      SET state = 'working', claimed_by = ?, claimed_at = ?, lease_until = ?, claim_token = ?, progress_json = ?, updated_at = ?, changed_seq = ?
      WHERE id = ? AND state = 'submitted'
    `).run(String(claimant), now, leaseUntil, claimToken, nextProgressJson, now, seq, row.id);
    if (upd.changes === 0) {
      throw makeHttpError("任务已被其他执行者认领", 409, "claim_conflict");
    }

    if (COORDINATOR_ROUND_SOURCES.has(row.source)) {
      this.coordinatorService.onLeaderTurnClaimedInTx(row.id, { now });
    }

    const ag = this.store.getAgent(row.to_agent_id);
    this.store.touchAgentSeen(row.to_agent_id, now, 0);

    this.store.appendMessage({
      task_id: row.id,
      context_id: row.context_id,
      from_node: String(claimant),
      kind: "status",
      body: "claimed",
      data: { state: "working", lease_until: leaseUntil },
      created_at: now,
    });

    this.store.emitChange({
      type: "task.working",
      seq,
      taskId: row.id,
      contextId: row.context_id,
      fromNode: row.from_node,
      agentId: row.to_agent_id,
      deviceId: ag?.device_id ?? null,
      state: "working",
      title: row.title,
      ...(grantId ? { grantId: String(grantId) } : {}),
    });

    return { ...this.getTaskDetail(row.id, { includeContextHistory: true, compactForClaim: true }), claim_token: claimToken };
  }

  // 认领归属与轮次令牌护栏：仅在 working 态校验；claim_token 不经公开读接口暴露，仅认领时下发给获胜方。
  // 升级兼容：v3 -> v4 迁移时已处于 working 且 claim_token=NULL 的存量任务，未传 claimToken 时跳过 claimed_by 校验；
  // 若任务已发生过回收或重试（retry_count > 0），对远端执行通道（HTTP/MCP）强制要求回传匹配的最新 claim_token，防止同 Agent 僵尸会话竞态覆盖。
  _assertClaimOwnership(task, { actorId, claimToken, requireTokenOnRetry = false, requireTokenOnReclaim = false } = {}) {
    if (task.state !== "working") return;
    const storedToken = this._stmt("SELECT claim_token FROM tasks WHERE id = ?").get(task.id)?.claim_token ?? null;
    if (storedToken && task.claimed_by) {
      const callerId = actorId ? String(actorId) : String(task.to_agent_id || "");
      if (callerId !== String(task.claimed_by)) {
        throw makeHttpError(
          `任务当前由 ${task.claimed_by} 认领执行中，无权以 ${callerId || "unknown"} 身份操作`,
          409,
          "claim_ownership_mismatch"
        );
      }
    }
    const missingToken = claimToken === undefined || claimToken === null || claimToken === "";
    if (!missingToken) {
      if (typeof claimToken !== "string" || !storedToken || claimToken !== String(storedToken)) {
        throw makeHttpError("认领令牌已失效，任务可能已被回收并重新认领", 409, "stale_claim");
      }
    } else if (storedToken) {
      let mustProvide = Boolean(requireTokenOnRetry && Number(task.retry_count || 0) > 0);
      if (!mustProvide && requireTokenOnReclaim) {
        const claimRow = this._stmt(
          "SELECT COUNT(*) AS cnt FROM messages WHERE task_id = ? AND kind = 'status' AND body = 'claimed'"
        ).get(task.id);
        mustProvide = Number(claimRow?.cnt || 0) > 1;
      }
      if (mustProvide) {
        throw makeHttpError("任务已发生回收、重试或重新认领，必须携带最新 claim_token 才能提交状态", 409, "stale_claim");
      }
    }
  }

  _publishActivitiesUpdated(task, { deviceId = null, state = null } = {}) {
    if (!task || !this._broker || typeof this._broker.publish !== "function") return;
    // 无序号 SSE 失效信号（不增 changed_seq / nextSeq，不触达设备/Leader 水位）。
    try {
      const ag = deviceId === null ? this.store.getAgent(task.to_agent_id) : null;
      this._broker.publish({
        type: "task.activities_updated",
        taskId: task.id,
        contextId: task.context_id,
        agentId: task.to_agent_id,
        deviceId: deviceId !== null ? deviceId : (ag?.device_id ?? null),
        state: state || task.state,
      });
    } catch {}
  }

  // 在终态/挂起/重试清除 pending_steers 前，为从未收到回执的纠偏补记一条服务端系统活动，防止石沉大海。
  _finalizeUnconfirmedPendingSteersInTx(task, progressObj, { body = STEER_TERMINAL_UNCONFIRMED_BODY, targetState = null } = {}) {
    const rawPending = Array.isArray(progressObj?.pending_steers) ? progressObj.pending_steers : [];
    if (rawPending.length === 0) return false;
    const rootTaskId = this.resolveRootTaskId(task);
    const seen = new Set();
    let insertedAny = false;
    for (const s of rawPending) {
      const sid = String(s?.steer_id || "").trim();
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const dedupeKey = `${STEER_RESULT_DEDUPE_PREFIX}${sid}`;
      try {
        const { deduplicated } = this.store.appendTaskActivity({
          task_id: task.id,
          root_task_id: rootTaskId,
          context_id: task.context_id,
          actor_id: "hub",
          claim_token: "",
          kind: "system",
          body,
          evidence: [],
          dedupe_key: dedupeKey,
        });
        if (!deduplicated) insertedAny = true;
      } catch (err) {
        if (err?.code !== "dedupe_conflict") throw err;
      }
    }
    if (insertedAny) {
      this.store.afterCommit(() => {
        this._publishActivitiesUpdated(task, { state: targetState || task.state });
      });
    }
    return insertedAny;
  }

  _readRawTaskGuardRow(taskId) {
    return this._stmt(
      "SELECT state, claimed_by, claim_token, lease_until, updated_at, progress_json FROM tasks WHERE id = ?"
    ).get(String(taskId));
  }

  _sanitizeProgressForSse(rawProgress) {
    if (!rawProgress || typeof rawProgress !== "object" || Array.isArray(rawProgress)) return null;
    const out = {};
    for (const [key, maxLen] of [["stage", 200], ["detail", 400], ["message", 400]]) {
      const val = rawProgress[key];
      if (typeof val === "string" && val.trim()) {
        out[key] = redactSensitiveText(val).trim().slice(0, maxLen);
      }
    }
    const rawPct = rawProgress.pct !== undefined && rawProgress.pct !== null && rawProgress.pct !== ""
      ? rawProgress.pct
      : rawProgress.percent;
    if (rawPct !== undefined && rawPct !== null && rawPct !== "") {
      const num = Number(rawPct);
      if (Number.isFinite(num)) {
        out.pct = Math.max(0, Math.min(100, Math.round(num)));
      }
    }
    if (!Object.keys(out).length) return null;
    return out;
  }

  clearProgressPublishState(taskId) {
    const id = String(taskId || "");
    if (!id) return;
    const entry = this._progressPublishState.get(id);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this._progressPublishState.delete(id);
  }

  stop() {
    for (const entry of this._progressPublishState.values()) {
      if (entry?.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this._progressPublishState.clear();
  }

  _pruneProgressPublishState(now = Date.now(), maxEntries = 1000) {
    const limit = Math.max(1, Number(maxEntries) || 1000);
    if (this._progressPublishState.size <= limit) return;
    for (const [k, v] of this._progressPublishState) {
      if (!v || (!v.timer && now - Number(v.at || 0) > 10 * 60_000)) {
        this._progressPublishState.delete(k);
      }
    }
    while (this._progressPublishState.size > limit) {
      const firstKey = this._progressPublishState.keys().next().value;
      if (!firstKey) break;
      this.clearProgressPublishState(firstKey);
    }
  }

  _publishProgressEvent(task, progressObj, updatedAt) {
    this._broker.publishEphemeral({
      type: "task.progress",
      taskId: task.id,
      contextId: task.context_id,
      agentId: task.to_agent_id,
      ...(task.schedule_id ? { scheduleId: task.schedule_id } : {}),
      state: task.state,
      progress: progressObj,
      updatedAt,
    });
  }

  _emitProgressIfChanged(task, _prevProgress, nextProgress, now = Date.now()) {
    if (!this._broker || typeof this._broker.publishEphemeral !== "function") return;
    const nextPublic = this._sanitizeProgressForSse(nextProgress);
    if (!nextPublic) return;
    const nextSig = JSON.stringify([nextPublic.stage || "", nextPublic.detail || "", nextPublic.message || "", nextPublic.pct ?? null]);
    const nextStage = nextPublic.stage || "";

    const entry = this._progressPublishState.get(task.id);
    // 基于 lastSentSig（实际经 SSE 发出的进度）而非仅靠 DB 前后对比，杜绝同阶段最后一次进度被永久吞掉。
    if (entry && entry.lastSentSig === nextSig) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.latest = null;
      return;
    }

    const elapsed = entry ? now - Number(entry.at || 0) : Infinity;
    const stageChanged = !entry || entry.stage !== nextStage;
    if (stageChanged || elapsed >= 1000) {
      if (entry?.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const nextEntry = { at: now, stage: nextStage, lastSentSig: nextSig, timer: null, latest: null };
      this._progressPublishState.delete(task.id);
      this._progressPublishState.set(task.id, nextEntry);
      this._pruneProgressPublishState(now, 1000);
      this._publishProgressEvent(task, nextPublic, now);
      return;
    }

    // 节流窗口内：缓存最新进度并挂一个轻量尾部补发定时器（.unref() 防阻挡进程退出）。
    entry.latest = {
      task: {
        id: task.id,
        context_id: task.context_id,
        to_agent_id: task.to_agent_id,
        schedule_id: task.schedule_id,
        state: task.state,
      },
      progress: nextPublic,
      sig: nextSig,
      updatedAt: now,
    };
    if (!entry.timer) {
      const delayMs = Math.max(1, 1000 - elapsed);
      const taskId = task.id;
      const timer = setTimeout(() => {
        const cur = this._progressPublishState.get(taskId);
        if (!cur || cur !== entry) return;
        cur.timer = null;
        const pending = cur.latest;
        cur.latest = null;
        if (!pending || pending.sig === cur.lastSentSig) return;
        let liveTask = null;
        try {
          liveTask = this.store.getTask(taskId);
        } catch {
          this.clearProgressPublishState(taskId);
          return;
        }
        if (!liveTask || liveTask.state !== "working") {
          this.clearProgressPublishState(taskId);
          return;
        }
        const emitAt = Date.now();
        cur.at = emitAt;
        cur.stage = pending.progress.stage || "";
        cur.lastSentSig = pending.sig;
        this._publishProgressEvent(
          {
            id: liveTask.id,
            context_id: liveTask.context_id,
            to_agent_id: liveTask.to_agent_id,
            schedule_id: liveTask.schedule_id,
            state: liveTask.state,
          },
          pending.progress,
          Math.max(pending.updatedAt, emitAt)
        );
      }, delayMs);
      if (typeof timer.unref === "function") timer.unref();
      entry.timer = timer;
    }
  }

  heartbeat(
    taskId,
    {
      actorId,
      claimToken = null,
      progress = {},
      leaseSec,
      ackSteerIds = [],
      steerResults = [],
      actor = null,
      requireClaimTokenOnRetry = false,
      replayGuardArm = undefined,
      verifyOnly = false,
    } = {}
  ) {
    if (replayGuardArm !== undefined && replayGuardArm !== null && typeof replayGuardArm !== "boolean") {
      throw makeHttpError("replay_guard_arm 必须是布尔值", 400, "invalid_replay_guard_arm");
    }
    if (verifyOnly !== undefined && verifyOnly !== null && typeof verifyOnly !== "boolean") {
      throw makeHttpError("verify_only 必须是布尔值", 400, "invalid_verify_only");
    }
    const armReplayGuard = replayGuardArm === true;
    const isVerifyOnly = verifyOnly === true;
    if (isVerifyOnly && armReplayGuard) {
      throw makeHttpError("verify_only 不能与 replay_guard_arm 同时使用", 400, "invalid_verify_only");
    }
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (task.state !== "working") {
        throw makeHttpError(`任务状态为 ${task.state}，仅 working 支持心跳续约`, 409, "invalid_state");
      }
      const rawGuardRow = this._readRawTaskGuardRow(task.id);
      const storedToken = rawGuardRow?.claim_token ?? null;
      const hasNonEmptySteerResults = Array.isArray(steerResults) && steerResults.length > 0;
      this._assertClaimOwnership(task, {
        actorId,
        claimToken,
        requireTokenOnRetry: Boolean(requireClaimTokenOnRetry || actor || hasNonEmptySteerResults || armReplayGuard || isVerifyOnly),
        requireTokenOnReclaim: hasNonEmptySteerResults || armReplayGuard || isVerifyOnly,
      });
      if (isVerifyOnly) {
        if (storedToken) {
          const expectedActor = String(task.claimed_by || task.to_agent_id || "");
          const callerId = actorId ? String(actorId) : "";
          if (!callerId || (expectedActor && callerId !== expectedActor)) {
            throw makeHttpError(
              `任务当前由 ${expectedActor || "unknown"} 认领执行中，无权以 ${callerId || "unknown"} 身份核验`,
              409,
              "claim_ownership_mismatch"
            );
          }
          if (
            typeof claimToken !== "string" ||
            !claimToken.trim() ||
            typeof storedToken !== "string" ||
            !storedToken.trim() ||
            !timingSafeEqualStr(storedToken, claimToken)
          ) {
            throw makeHttpError("认领令牌已失效，任务可能已被回收并重新认领", 409, "stale_claim");
          }
        }
        const now = Date.now();
        const rawLeaseUntil = rawGuardRow?.lease_until;
        const hasExplicitLease = rawLeaseUntil !== null && rawLeaseUntil !== undefined;
        const leaseUntilMs = hasExplicitLease ? Number(rawLeaseUntil) : NaN;
        const isLeaseExpired = hasExplicitLease
          ? (!Number.isFinite(leaseUntilMs) || leaseUntilMs <= now)
          : Number(rawGuardRow?.updated_at || 0) < now - STALE_MIN * 60_000;
        if (isLeaseExpired) {
          throw makeHttpError("任务租约已过期，禁止继续执行", 409, "lease_expired");
        }
        const pendingSteers = Array.isArray(task.progress?.pending_steers) ? task.progress.pending_steers : [];
        const out = this.getTaskDetail(task.id, { includeContextHistory: false });
        out.pending_steers = pendingSteers;
        out.verify_only = true;
        out.server_now = now;
        return out;
      }
      if (armReplayGuard) {
        const expectedActor = String(task.claimed_by || task.to_agent_id || "");
        const callerId = actorId ? String(actorId) : "";
        if (!callerId || (expectedActor && callerId !== expectedActor)) {
          throw makeHttpError(
            `任务当前由 ${expectedActor || "unknown"} 认领执行中，无权以 ${callerId || "unknown"} 身份启用防重放保护`,
            409,
            "claim_ownership_mismatch"
          );
        }
        if (
          typeof claimToken !== "string" ||
          !claimToken.trim() ||
          typeof storedToken !== "string" ||
          !storedToken.trim() ||
          !timingSafeEqualStr(storedToken, claimToken)
        ) {
          throw makeHttpError("启用防重放保护必须携带有效且匹配的 claim_token", 409, "stale_claim");
        }
      } else if (hasNonEmptySteerResults) {
        // 携带 steer_results 会消费 pending_steers 并写系统活动，首次认领也必须持有匹配的有效 claim_token。
        if (typeof claimToken !== "string" || !claimToken.trim() || !storedToken || claimToken !== String(storedToken)) {
          throw makeHttpError("提交纠偏结果必须携带有效且匹配的 claim_token", 409, "stale_claim");
        }
      }
      const now = Date.now();
      const existingGuard = extractRawReplayGuard(rawGuardRow?.progress_json);
      const existingHbGuard = extractRawHbProgressGuard(rawGuardRow?.progress_json);
      const alreadyArmedForClaim = isReplayGuardArmedForClaim(rawGuardRow?.progress_json, storedToken);
      const isLeaseExpired =
        rawGuardRow?.lease_until !== null && rawGuardRow?.lease_until !== undefined
          ? Number(rawGuardRow.lease_until) <= now
          : Number(rawGuardRow?.updated_at || 0) < now - STALE_MIN * 60_000;
      if ((armReplayGuard || alreadyArmedForClaim) && isLeaseExpired) {
        throw makeHttpError("任务租约已过期，禁止启用防重放保护或继续执行指令", 409, "lease_expired");
      }
      const safeLease = this._resolveLeaseSec(leaseSec, task.timeout_sec);
      const leaseUntil = now + safeLease * 1000;
      const {
        pending_steers: _ignoredPendingSteers,
        pending_instructions: _ignoredPendingInsts,
        [REPLAY_GUARD_PROGRESS_KEY]: _ignoredReplayGuard,
        [PROGRESS_WAKE_HB_KEY]: _ignoredHbProgressGuard,
        ...safeProgress
      } = progress && typeof progress === "object" && !Array.isArray(progress) ? progress : {};
      if (Object.prototype.hasOwnProperty.call(safeProgress, "execution_mode")) {
        const normExecMode = typeof safeProgress.execution_mode === "string"
          ? safeProgress.execution_mode.trim().toLowerCase()
          : "";
        if (ACTUAL_EXECUTION_MODES.has(normExecMode)) safeProgress.execution_mode = normExecMode;
        else delete safeProgress.execution_mode;
      }
      if (Object.prototype.hasOwnProperty.call(safeProgress, "actual_steer_mode")) {
        const normSteerMode = typeof safeProgress.actual_steer_mode === "string"
          ? safeProgress.actual_steer_mode.trim().toLowerCase()
          : "";
        if (ACTUAL_STEER_MODES.has(normSteerMode)) safeProgress.actual_steer_mode = normSteerMode;
        else delete safeProgress.actual_steer_mode;
      }
      const ackSet = new Set((Array.isArray(ackSteerIds) ? ackSteerIds : []).map((x) => String(x || "").trim()).filter(Boolean));
      const existingSteers = Array.isArray(task.progress?.pending_steers) ? task.progress.pending_steers : [];
      const pendingSteerIdSet = new Set(existingSteers.map((s) => String(s?.steer_id || "").trim()).filter(Boolean));
      const handledSteerIds = new Set();
      let insertedSteerActivity = false;
      const rawSteerResults = Array.isArray(steerResults) ? steerResults.slice(0, 50) : [];
      let rootTaskIdForSteer = "";
      for (const rawItem of rawSteerResults) {
        const norm = normalizeSteerResultEntry(rawItem);
        // 非法枚举、陌生/已处理的 steer_id、批内重复一律静默丢弃，保证幂等且不报 500。
        if (!norm || !pendingSteerIdSet.has(norm.steer_id) || handledSteerIds.has(norm.steer_id)) continue;
        if (!rootTaskIdForSteer) rootTaskIdForSteer = this.resolveRootTaskId(task);
        const dedupeKey = `${STEER_RESULT_DEDUPE_PREFIX}${norm.steer_id}`;
        const bodyText = formatSteerResultActivityBody(norm.status, { via: norm.via, reason: norm.reason });
        try {
          const { deduplicated } = this.store.appendTaskActivity({
            task_id: task.id,
            root_task_id: rootTaskIdForSteer,
            context_id: task.context_id,
            actor_id: "hub",
            claim_token: "",
            kind: "system",
            body: bodyText,
            evidence: [],
            dedupe_key: dedupeKey,
          });
          if (!deduplicated) insertedSteerActivity = true;
        } catch (err) {
          if (err?.code !== "dedupe_conflict") throw err;
        }
        handledSteerIds.add(norm.steer_id);
      }

      const remainingSteers = (ackSet.size > 0 || handledSteerIds.size > 0)
        ? existingSteers.filter((s) => {
            const id = String(s?.steer_id || "");
            return !ackSet.has(id) && !handledSteerIds.has(id);
          })
        : existingSteers;
      const existingInstructions = Array.isArray(task.progress?.pending_instructions) ? task.progress.pending_instructions : [];
      const mergedProgress = {
        ...stripPrivateProgressKeys(task.progress || {}),
        ...safeProgress,
        updated_at: now,
      };
      if (mergedProgress.counts === null) delete mergedProgress.counts;
      if (remainingSteers.length > 0) mergedProgress.pending_steers = remainingSteers;
      else delete mergedProgress.pending_steers;
      if (existingInstructions.length > 0) mergedProgress.pending_instructions = existingInstructions;
      else delete mergedProgress.pending_instructions;

      let replayGuardResponse = null;
      const progressToPersist = { ...mergedProgress };
      if (armReplayGuard) {
        if (alreadyArmedForClaim && existingGuard) {
          progressToPersist[REPLAY_GUARD_PROGRESS_KEY] = existingGuard;
          replayGuardResponse = {
            armed: true,
            idempotent: true,
            armed_at: Number(existingGuard.armed_at || now),
          };
        } else {
          const armedGuard = {
            version: 1,
            armed: true,
            claim_token_hash: hashClaimTokenForGuard(storedToken),
            armed_at: now,
          };
          progressToPersist[REPLAY_GUARD_PROGRESS_KEY] = armedGuard;
          replayGuardResponse = {
            armed: true,
            idempotent: false,
            armed_at: now,
          };
        }
      } else if (existingGuard) {
        // 普通心跳严禁覆盖或清除服务端私有认领轮次保护标记。
        progressToPersist[REPLAY_GUARD_PROGRESS_KEY] = existingGuard;
      }

      const prevProgressForSse = task.progress || {};
      if (existingHbGuard) {
        progressToPersist[PROGRESS_WAKE_HB_KEY] = existingHbGuard;
      }
      let hbActivity = null;
      // 快路径：仅当任务为协调子任务且所属活跃根链显式开启 wake_on_progress 时才做文本提取、脱敏与正则过滤。
      if (isCoordinatorSubtask(task)) {
        const hbRootTaskId = rootTaskIdForSteer || this.resolveRootTaskId(task);
        const hbRootTask = hbRootTaskId ? this.store.getTask(hbRootTaskId) : null;
        const shouldTrackHbProgress = Boolean(
          hbRootTask &&
          isCoordinatorTask(hbRootTask) &&
          !hbRootTask.params?.coordinator?.stopped &&
          ACTIVE_COORDINATOR_STATUSES.has(hbRootTask.params?.coordinator?.status) &&
          hbRootTask.params?.coordinator?.wake_on_progress === true
        );
        if (shouldTrackHbProgress) {
          const curClaimHash = hashClaimTokenForGuard(storedToken || "");
          const sameClaimGuard =
            existingHbGuard && existingHbGuard.claim_token_hash === curClaimHash ? existingHbGuard : null;
          const prevEmittedCount = Number(sameClaimGuard?.emitted_count || 0);
          if (prevEmittedCount < HB_PROGRESS_MAX_ACTIVITIES_PER_CLAIM) {
            const boundedHbInput = {
              ...(typeof safeProgress.stage === "string"
                ? { stage: safeProgress.stage.slice(0, 120) }
                : {}),
              ...(typeof safeProgress.summary === "string"
                ? { summary: boundRawHeartbeatField(safeProgress.summary) }
                : {}),
              ...(typeof safeProgress.message === "string"
                ? { message: boundRawHeartbeatField(safeProgress.message) }
                : {}),
              ...(typeof safeProgress.text === "string"
                ? { text: boundRawHeartbeatField(safeProgress.text) }
                : {}),
              ...(typeof safeProgress.detail === "string"
                ? { detail: boundRawHeartbeatField(safeProgress.detail) }
                : {}),
            };
            const nextSub = extractSubstantiveProgressFromHeartbeat(boundedHbInput);
            if (nextSub) {
              const textHash = crypto.createHash("sha256").update(nextSub.text, "utf8").digest("hex");
              const prevSeen = sameClaimGuard && Array.isArray(sameClaimGuard.seen_hashes) ? sameClaimGuard.seen_hashes : [];
              const isDuplicateHb = Boolean(
                sameClaimGuard && (sameClaimGuard.last_text_hash === textHash || prevSeen.includes(textHash))
              );
              if (!isDuplicateHb) {
                const nextSeen = [...prevSeen.filter((h) => h !== textHash), textHash].slice(-HB_PROGRESS_GUARD_MAX_SEEN);
                const hbBody = truncateWithoutBreakingRedacted(nextSub.text, MAX_ACTIVITY_BODY_CHARS);
                if (hbBody) {
                  const baseDedupeKey = `${HB_PROGRESS_DEDUPE_PREFIX}${now}:${textHash.slice(0, 16)}`;
                  let appendRes = null;
                  try {
                    appendRes = this.store.appendTaskActivity({
                      task_id: task.id,
                      root_task_id: hbRootTaskId,
                      context_id: task.context_id,
                      actor_id: String(actorId || task.to_agent_id),
                      claim_token: String(claimToken || storedToken || ""),
                      kind: "progress",
                      body: hbBody,
                      evidence: [],
                      dedupe_key: baseDedupeKey,
                      created_at: new Date(now).toISOString(),
                    });
                  } catch (err) {
                    if (err?.code === "dedupe_conflict") {
                      appendRes = this.store.appendTaskActivity({
                        task_id: task.id,
                        root_task_id: hbRootTaskId,
                        context_id: task.context_id,
                        actor_id: String(actorId || task.to_agent_id),
                        claim_token: String(claimToken || storedToken || ""),
                        kind: "progress",
                        body: hbBody,
                        evidence: [],
                        dedupe_key: `${baseDedupeKey}:${crypto.randomBytes(3).toString("hex")}`,
                        created_at: new Date(now).toISOString(),
                      });
                    } else {
                      throw err;
                    }
                  }
                  if (appendRes && !appendRes.deduplicated) {
                    hbActivity = appendRes.activity;
                  }
                  progressToPersist[PROGRESS_WAKE_HB_KEY] = {
                    claim_token_hash: curClaimHash,
                    last_text_hash: textHash,
                    emitted_count: prevEmittedCount + (hbActivity ? 1 : 0),
                    seen_hashes: nextSeen,
                  };
                }
              }
            }
          }
        }
      }

      this._stmt(`
        UPDATE tasks SET lease_until = ?, progress_json = ?, updated_at = ? WHERE id = ?
      `).run(leaseUntil, JSON.stringify(progressToPersist), now, task.id);

      this.store.touchAgentSeen(actorId || task.to_agent_id, now);
      if (insertedSteerActivity || hbActivity) {
        this.store.afterCommit(() => {
          this._publishActivitiesUpdated(task, { state: task.state });
        });
      }
      if (hbActivity) {
        this.store.afterCommit(() => {
          this.coordinatorService.evaluateSubtaskProgressWake(task.id, {
            summaryText: hbActivity.body,
            activityId: hbActivity.id,
            channel: "heartbeat",
            now,
          });
        });
      }
      this.store.afterCommit(() => {
        this._emitProgressIfChanged(task, prevProgressForSse, mergedProgress, now);
      });
      return {
        ...task,
        lease_until: leaseUntil,
        progress: stripPrivateProgressKeys(mergedProgress),
        pending_steers: remainingSteers,
        ...(replayGuardResponse ? { replay_guard: replayGuardResponse } : {}),
        server_now: now,
        updated_at: now,
      };
    });
  }

  // 解析任务所属协作链根任务 ID：优先取服务端可信 coordinator/subtask 元数据，否则沿 parent_task_id 回溯。
  resolveRootTaskId(task) {
    if (!task) return "";
    if (isCoordinatorTask(task) && task.params?.coordinator?.root_task_id) {
      return String(task.params.coordinator.root_task_id);
    }
    if (isCoordinatorSubtask(task) && task.params?._coord_subtask?.root_task_id) {
      return String(task.params._coord_subtask.root_task_id);
    }
    let cur = task;
    const seen = new Set([cur.id]);
    for (let i = 0; i < 16 && cur?.parent_task_id; i++) {
      const parentId = String(cur.parent_task_id).trim();
      if (!parentId || seen.has(parentId)) break;
      seen.add(parentId);
      const parent = this.store.getTask(parentId);
      if (!parent) break;
      if (isCoordinatorTask(parent) && parent.params?.coordinator?.root_task_id) {
        return String(parent.params.coordinator.root_task_id);
      }
      if (isCoordinatorSubtask(parent) && parent.params?._coord_subtask?.root_task_id) {
        return String(parent.params._coord_subtask.root_task_id);
      }
      cur = parent;
    }
    return String(cur?.id || task.id);
  }

  _normalizeActivityEvidence(rawEvidence, { task, actor = null, actorId = "" } = {}) {
    if (rawEvidence === undefined || rawEvidence === null) return [];
    if (!Array.isArray(rawEvidence)) {
      throw makeHttpError("evidence 必须是数组", 400, "invalid_evidence");
    }
    if (rawEvidence.length > MAX_ACTIVITY_EVIDENCE_ITEMS) {
      throw makeHttpError(`evidence 最多允许 ${MAX_ACTIVITY_EVIDENCE_ITEMS} 项`, 400, "invalid_evidence");
    }
    const effectiveActor =
      actor || (String(actorId) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(actorId || task.to_agent_id) });
    const isOwner = effectiveActor.kind === "owner";
    const inputHubIdsOnTask = new Set();
    for (const att of task.attachments || []) {
      const fid = extractHubFileId(att);
      if (fid) inputHubIdsOnTask.add(fid);
    }

    const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
    const UNSAFE_SCHEME_RE = /^(?:javascript|data|vbscript|file):/i;
    const normalized = [];
    for (const item of rawEvidence) {
      if (item === undefined || item === null) continue;
      const obj = typeof item === "string"
        ? { ref: item }
        : (typeof item === "object" && !Array.isArray(item) ? item : null);
      if (!obj) {
        throw makeHttpError("evidence 项必须是字符串或对象", 400, "invalid_evidence");
      }
      const candidateFileInput =
        obj.file_id || obj.id || obj.uri || obj.url || obj.ref || obj.path || "";
      const fileId = extractHubFileId(item) || extractHubFileId(candidateFileInput);
      if (fileId) {
        const meta = this.store.getFileMeta(fileId);
        if (!meta) {
          throw makeHttpError(`证据引用的附件不存在或已过期: ${fileId}`, 404, "file_not_found");
        }
        if (!actorCanAccessFile(effectiveActor, meta, this.store)) {
          throw makeHttpError(`无权在活动证据中引用该附件: ${fileId}`, 403, "file_forbidden");
        }
        if (!isOwner && this._isCrossContextFile(fileId, task.context_id, inputHubIdsOnTask)) {
          throw makeHttpError(`禁止在活动证据中引用其他上下文的附件: ${fileId}`, 403, "file_forbidden");
        }
        const rawLabel = String(obj.label || obj.name || meta.name || "").slice(0, 1000);
        const label = redactSensitiveText(rawLabel).trim().slice(0, 200);
        normalized.push({
          type: "file",
          file_id: meta.id,
          uri: `hub://files/${meta.id}`,
          ...(label ? { label } : {}),
          mime: meta.mime,
          size: meta.size,
        });
        continue;
      }

      const rawRef = String(obj.url || obj.uri || obj.ref || obj.path || "").slice(0, 2000).trim();
      const rawLabel = String(obj.label || obj.title || obj.name || "").slice(0, 1000).trim();
      if (!rawRef && !rawLabel) continue;
      if (rawRef && CONTROL_CHAR_RE.test(rawRef)) {
        throw makeHttpError("evidence 包含非法控制字符", 400, "invalid_evidence");
      }
      const compactScheme = rawRef.replace(/[\u0000-\u0020\u007f]+/g, "");
      if (compactScheme && UNSAFE_SCHEME_RE.test(compactScheme)) {
        throw makeHttpError("evidence 包含不安全的链接协议", 400, "invalid_evidence");
      }
      const rawType = String(obj.type || "").trim().toLowerCase().slice(0, 32);
      const defaultType = /^https?:\/\//i.test(rawRef) ? "link" : "ref";
      const type = ALLOWED_ACTIVITY_EVIDENCE_TYPES.has(rawType) ? rawType : defaultType;
      if ((type === "link" || type === "url") && rawRef) {
        let parsedUrl = null;
        try {
          parsedUrl = new URL(rawRef);
        } catch {
          parsedUrl = null;
        }
        if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
          throw makeHttpError("链接类 evidence 仅允许 http/https 协议", 400, "invalid_evidence");
        }
      }
      // 先脱敏再截断，避免长文本或链接第 390 字处的令牌被截成半截明文残留。
      const refStr = redactSensitiveText(rawRef).trim().slice(0, 400);
      const labelStr = redactSensitiveText(rawLabel).trim().slice(0, 200);
      if (!refStr && !labelStr) continue;
      if ((type === "link" || type === "url") && refStr) {
        let parsedSafeUrl = null;
        try {
          parsedSafeUrl = new URL(refStr);
        } catch {
          parsedSafeUrl = null;
        }
        if (!parsedSafeUrl || (parsedSafeUrl.protocol !== "http:" && parsedSafeUrl.protocol !== "https:")) {
          throw makeHttpError("脱敏后的链接类 evidence 不是有效的 http/https 地址", 400, "invalid_evidence");
        }
      }
      normalized.push({
        type,
        ...(labelStr ? { label: labelStr } : {}),
        ...(refStr ? { ref: refStr } : {}),
      });
    }
    return normalized;
  }

  // 上报任务运行中的离散动态（支持顺带下发与显式确认 pending_instructions，以及 finding 触发协作链合并评估）。
  reportActivity(taskId, {
    actorId,
    claimToken = null,
    kind = "progress",
    body,
    text,
    evidence = [],
    dedupeKey = "",
    dedupe_key = "",
    ackInstructionIds = [],
    ack_instruction_ids = [],
    actor = null,
    requireClaimToken = true,
  } = {}) {
    const normKind = String(kind || "progress").trim().toLowerCase();
    if (normKind !== "progress" && normKind !== "finding") {
      throw makeHttpError("kind 仅允许 progress 或 finding", 400, "invalid_activity_kind");
    }
    const rawBody = body !== undefined ? body : text;
    if (rawBody === undefined || rawBody === null) {
      throw makeHttpError("活动内容 body/text 不能为空", 400, "missing_body");
    }
    if (typeof rawBody !== "string") {
      throw makeHttpError("活动内容 body/text 必须为字符串", 400, "invalid_body");
    }
    const cleanBody = rawBody.trim();
    if (!cleanBody) {
      throw makeHttpError("活动内容 body/text 不能为空", 400, "missing_body");
    }
    if (!isActivityBodyWithinLimit(cleanBody, MAX_ACTIVITY_BODY_CHARS)) {
      throw makeHttpError(`活动内容长度不能超过 ${MAX_ACTIVITY_BODY_CHARS} 字符`, 400, "body_too_long");
    }
    // 长度校验完成后再脱敏，避免 [REDACTED] 膨胀误触发 400 或二次截断破坏闭合引号；dedupe_key 保持原文语义。
    const safeBody = redactSensitiveText(cleanBody);
    const cleanDedupe = String(dedupeKey || dedupe_key || "").trim();
    if (cleanDedupe.length > 128) {
      throw makeHttpError("dedupe_key 长度不能超过 128 字符", 400, "invalid_dedupe_key");
    }
    if (isReservedSystemActivityDedupeKey(cleanDedupe)) {
      throw makeHttpError("dedupe_key 使用了服务端保留前缀", 400, "reserved_dedupe_key");
    }
    const rawAckIds = Array.isArray(ackInstructionIds) && ackInstructionIds.length
      ? ackInstructionIds
      : (Array.isArray(ack_instruction_ids) ? ack_instruction_ids : []);
    const ackSet = new Set(rawAckIds.map((x) => String(x || "").trim()).filter(Boolean));

    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (task.state !== "working") {
        throw makeHttpError(`任务当前状态为 ${task.state}，仅 working 状态允许上报动态`, 409, "invalid_state");
      }
      const callerId = String(actorId || "").trim();
      if (!callerId || callerId !== String(task.to_agent_id)) {
        throw makeHttpError("仅当前任务的执行 Agent 可上报动态", 403, "forbidden");
      }

      const storedToken = this._stmt("SELECT claim_token FROM tasks WHERE id = ?").get(task.id)?.claim_token ?? null;
      const isNonStringToken = claimToken !== undefined && claimToken !== null && typeof claimToken !== "string";
      if (isNonStringToken) {
        throw makeHttpError("认领令牌格式非法，无权上报动态", 409, "stale_claim");
      }
      const missingToken = claimToken === undefined || claimToken === null || claimToken.trim() === "";
      if (requireClaimToken) {
        if (!storedToken || missingToken || claimToken !== String(storedToken)) {
          throw makeHttpError("认领令牌缺失或已失效，无权上报动态", 409, "stale_claim");
        }
      } else {
        this._assertClaimOwnership(task, {
          actorId: callerId,
          claimToken,
          requireTokenOnRetry: true,
          requireTokenOnReclaim: true,
        });
      }

      const normalizedEvidence = this._normalizeActivityEvidence(evidence, { task, actor, actorId: callerId });
      const rootTaskId = this.resolveRootTaskId(task);
      let activity;
      let deduplicated;
      try {
        ({ activity, deduplicated } = this.store.appendTaskActivity({
          task_id: task.id,
          root_task_id: rootTaskId,
          context_id: task.context_id,
          actor_id: callerId,
          claim_token: String(claimToken || storedToken || ""),
          kind: normKind,
          body: safeBody,
          evidence: normalizedEvidence,
          dedupe_key: cleanDedupe,
        }));
      } catch (err) {
        if (err?.code !== "dedupe_conflict" || !cleanDedupe) throw err;
        // 兼容升级前已落库的存量明文动态：在不改 store 层的前提下将历史行按同一脱敏规则归一后重判幂等，
        // 使跨越升级窗口的同 key 同原文重试命中 deduplicated:true，而非误报 409 dedupe_conflict。
        const existingRow = this._stmt(
          "SELECT id FROM task_activities WHERE task_id = ? AND dedupe_key = ?"
        ).get(task.id, cleanDedupe);
        const existingAct = existingRow ? this.store.getTaskActivityById(existingRow.id) : null;
        if (!existingAct || existingAct.kind !== normKind) throw err;
        const legacyBody = redactSensitiveText(existingAct.body);
        const legacyEvidence = redactActivityEvidence(existingAct.evidence);
        const sameLegacy =
          legacyBody === safeBody &&
          JSON.stringify(canonicalizeForIdemHash(legacyEvidence)) ===
            JSON.stringify(canonicalizeForIdemHash(normalizedEvidence));
        if (!sameLegacy) throw err;
        activity = existingAct;
        deduplicated = true;
      }

      const prevProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      const existingInsts = Array.isArray(prevProgress.pending_instructions) ? prevProgress.pending_instructions : [];
      let ackUpdated = false;
      const nowAck = Date.now();
      const nextInsts = existingInsts.map((item) => {
        if (!item || typeof item !== "object") return item;
        const iid = String(item.instruction_id || "").trim();
        if (ackSet.size > 0 && iid && ackSet.has(iid) && item.status !== "acked") {
          ackUpdated = true;
          return { ...item, status: "acked", acked_at: nowAck };
        }
        return item;
      });
      if (ackUpdated) {
        const rawGuardRow = this._readRawTaskGuardRow(task.id);
        this._stmt("UPDATE tasks SET progress_json = ? WHERE id = ?").run(
          JSON.stringify(preserveRawReplayGuard(rawGuardRow?.progress_json, { ...prevProgress, pending_instructions: nextInsts })),
          task.id
        );
      }
      const pendingInstructions = nextInsts.filter(
        (item) => item && typeof item === "object" && item.status !== "acked"
      );

      if (!deduplicated && normKind === "finding" && isCoordinatorSubtask(task)) {
        const rootTask = rootTaskId ? this.store.getTask(rootTaskId) : null;
        const isActiveCoordChain = Boolean(
          rootTask &&
          isCoordinatorTask(rootTask) &&
          !rootTask.params?.coordinator?.stopped &&
          ACTIVE_COORDINATOR_STATUSES.has(rootTask.params?.coordinator?.status)
        );
        if (isActiveCoordChain) {
          this.store.afterCommit(() => {
            this.coordinatorService.scheduleFindingEvaluation(rootTaskId);
          });
        }
      } else if (!deduplicated && normKind === "progress" && isCoordinatorSubtask(task)) {
        const rootTask = rootTaskId ? this.store.getTask(rootTaskId) : null;
        const isActiveProgressChain = Boolean(
          rootTask &&
          isCoordinatorTask(rootTask) &&
          !rootTask.params?.coordinator?.stopped &&
          ACTIVE_COORDINATOR_STATUSES.has(rootTask.params?.coordinator?.status) &&
          rootTask.params?.coordinator?.wake_on_progress === true
        );
        if (isActiveProgressChain && extractSubstantiveProgressSummary(safeBody)) {
          this.store.afterCommit(() => {
            this._publishActivitiesUpdated(task, { state: task.state });
            this.coordinatorService.evaluateSubtaskProgressWake(task.id, {
              summaryText: safeBody,
              activityId: activity.id,
              channel: "activity",
            });
          });
        }
      }

      return {
        activity: presentTaskActivity(activity),
        deduplicated,
        pending_instructions: pendingInstructions,
      };
    });
  }

  listTaskActivities(taskId, { scope = "chain", afterId = 0, limit = 100, actor = null } = {}) {
    const task = this.store.getTask(taskId);
    if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
    if (actor && !actorCanReadTask(actor, task, this.store)) {
      throw makeHttpError("无权查看该任务的活动动态", 403, "forbidden");
    }
    const cleanScope = String(scope || "chain").trim().toLowerCase();
    if (cleanScope !== "chain" && cleanScope !== "task") {
      throw makeHttpError("scope 仅允许 chain 或 task", 400, "invalid_scope");
    }
    const rootTaskId = this.resolveRootTaskId(task);
    const safeAfterId = Math.max(0, Number.isFinite(Number(afterId)) ? Math.trunc(Number(afterId)) : 0);
    const safeLimit = Math.min(Math.max(Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 100, 1), 500);

    const needsFilter = Boolean(
      actor
      && cleanScope === "chain"
      && actor.kind !== "owner"
      && actor.kind !== "controller"
      && !(actor.kind === "agent" && actor.role === "leader"),
    );

    let rows = [];
    let nextAfterId = safeAfterId;
    if (!needsFilter) {
      rows = cleanScope === "task"
        ? this.store.listTaskActivities({ taskId: task.id, afterId: safeAfterId, limit: safeLimit })
        : this.store.listTaskActivities({ rootTaskId, afterId: safeAfterId, limit: safeLimit });
      nextAfterId = rows.length ? rows[rows.length - 1].id : safeAfterId;
    } else {
      // 非全局只读角色（普通 Worker / Device）在 chain 视图下需分批扫描并先过滤再截断，
      // 避免首页全为无权读取的兄弟任务动态时 next_after_id 卡死。
      const cache = new Map([[task.id, true]]);
      const batchSize = Math.min(Math.max(safeLimit * 2, 50), 500);
      let rawCursor = safeAfterId;
      let lastScannedId = safeAfterId;
      let exhausted = false;
      while (rows.length < safeLimit) {
        const batch = this.store.listTaskActivities({ rootTaskId, afterId: rawCursor, limit: batchSize });
        if (batch.length === 0) {
          exhausted = true;
          break;
        }
        for (const act of batch) {
          lastScannedId = act.id;
          let allowed = cache.get(act.task_id);
          if (allowed === undefined) {
            const t = this.store.getTask(act.task_id);
            allowed = Boolean(t && actorCanReadTask(actor, t, this.store));
            cache.set(act.task_id, allowed);
          }
          if (allowed) {
            rows.push(act);
            if (rows.length >= safeLimit) break;
          }
        }
        rawCursor = batch[batch.length - 1].id;
        if (batch.length < batchSize) {
          exhausted = true;
          break;
        }
      }
      nextAfterId = rows.length >= safeLimit
        ? rows[rows.length - 1].id
        : (exhausted ? lastScannedId : (rows.length ? rows[rows.length - 1].id : lastScannedId));
    }

    const activities = rows.map((act) => presentTaskActivity(act));
    return {
      task_id: task.id,
      root_task_id: rootTaskId,
      scope: cleanScope,
      after_id: safeAfterId,
      next_after_id: nextAfterId,
      activities,
    };
  }

  // 运行中任务纠偏（Issue #151）：仅 working 态且目标 Worker 支持 native/restart steer 时放行；
  // 不修改 context_id / parent_task_id / 负责人配额或轮次归属。
  steerTask(taskId, { fromNode = "owner", text = "", actor = null, idempotencyKey = "" } = {}) {
    const cleanText = String(text || "").trim().slice(0, 16000);
    if (!cleanText) {
      throw makeHttpError("纠偏内容 text 不能为空", 400, "missing_text");
    }
    const idemKey = String(idempotencyKey || "").trim();
    const idemScope = `steer:${fromNode}:${taskId}`;
    const idemHash = idemKey ? computeIdempotencyHash({ taskId: String(taskId), text: cleanText }) : "";
    return this.store.transaction(() => {
      const cached = readIdempotencyWithHash(this.store, idemScope, idemKey, idemHash);
      if (cached) return cached;
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      const effectiveActor = actor || (String(fromNode) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(fromNode) });
      if (!actorCanControlTaskAsSender(effectiveActor, task)) {
        throw makeHttpError("仅机主或任务发起方可对运行中任务纠偏", 403, "forbidden");
      }
      if (task.state !== "working") {
        throw makeHttpError(`当前状态 ${task.state} 不可运行中纠偏（仅 working 状态支持 steer）`, 409, "invalid_state");
      }
      const ag = this.store.getAgent(task.to_agent_id);
      const prevMsgs = this.store.listMessages(task.id);
      // 安全边界：已走过审批或需审批任务，禁止非机主（如负责人）绕过审批注入新执行指令
      const isOwner = effectiveActor.kind === "owner";
      if (!isOwner) {
        const hadAuthRequest = prevMsgs.some((m) => m.kind === "auth_request");
        const rootTaskId = task.params?._coord_subtask?.root_task_id || "";
        const rootTask = rootTaskId ? this.store.getTask(rootTaskId) : null;
        const requiresApproval = Boolean(
          ag?.approval_policy === "always" ||
          ag?.metadata?.local_approval_policy === "always" ||
          task.params?.require_approval ||
          rootTask?.params?.require_approval ||
          hadAuthRequest
        );
        if (requiresApproval) {
          throw makeHttpError("需审批任务仅允许机主进行运行中纠偏", 403, "steer_requires_owner");
        }
      }
      // 优先采纳本轮实际执行上报的 task.progress.actual_steer_mode（白名单校验），未上报时回退 Agent metadata.steer_mode
      const steerMode = resolveEffectiveTaskSteerMode(task, ag);
      if (steerMode === "none") {
        throw makeHttpError(
          `目标执行端（${ag?.name || task.to_agent_id}）不支持运行中纠偏（steer_mode=none）`,
          400,
          "steer_not_supported"
        );
      }
      const prevSteerCount = prevMsgs.filter((m) => m.kind === "steer").length;
      if (prevSteerCount >= MAX_STEERS_PER_TASK) {
        throw makeHttpError(`单任务运行中纠偏次数已达上限（${MAX_STEERS_PER_TASK} 次）`, 409, "steer_limit_reached");
      }
      const now = Date.now();
      const seq = this.store.nextSeq();
      const steerEntry = {
        steer_id: randomId("str"),
        text: cleanText,
        from_node: String(fromNode),
        steer_mode: steerMode,
        created_at: now,
      };
      const prevProgress = task.progress && typeof task.progress === "object" ? task.progress : {};
      const prevSteers = Array.isArray(prevProgress.pending_steers) ? prevProgress.pending_steers : [];
      const nextSteers = [...prevSteers, steerEntry].slice(-50);
      const rawGuardRowForSteer = this._readRawTaskGuardRow(task.id);
      const nextProgress = preserveRawReplayGuard(rawGuardRowForSteer?.progress_json, {
        ...prevProgress,
        pending_steers: nextSteers,
        updated_at: now,
      });
      this._stmt(`
        UPDATE tasks SET progress_json = ?, updated_at = ?, changed_seq = ? WHERE id = ?
      `).run(JSON.stringify(nextProgress), now, seq, task.id);

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(fromNode),
        kind: "steer",
        body: cleanText,
        data: {
          steer_id: steerEntry.steer_id,
          steer_mode: steerMode,
          created_at: now,
        },
        created_at: now,
      });

      this.store.emitChange({
        type: "task.steered",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: String(fromNode),
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: task.state,
        title: task.title,
        steerId: steerEntry.steer_id,
        steerMode,
        messageId: msg.id,
      });

      const res = {
        task: this.getTaskDetail(task.id, { includeContextHistory: false }),
        steer: steerEntry,
        steer_mode: steerMode,
      };
      if (idemKey) {
        saveIdempotencyWithHash(this.store, idemScope, idemKey, idemHash, res);
      }
      return res;
    });
  }

  // 双向指示通道（与 steer 互斥去重，绝不双通道重复发送，绝不触发破坏性 restart）：
  // - steer_mode === "native": 复用 steerTask 实时 stdin 注入，不写入 pending_instructions；
  // - steer_mode === "restart" / "none"（含冷执行 CLI 与云端 MCP/HTTP Agent）: 写入 progress_json.pending_instructions 随 reportActivity 返回并需显式 ack。
  sendTaskInstruction(taskId, { fromNode = "owner", text = "", actor = null, idempotencyKey = "" } = {}) {
    const rawTrimmed = String(text || "").trim();
    if (!rawTrimmed) {
      throw makeHttpError("指示内容 text 不能为空", 400, "missing_text");
    }
    const cleanText = rawTrimmed.slice(0, 16000);
    const idemKey = String(idempotencyKey || "").trim();
    const idemScope = `instruct:${fromNode}:${taskId}`;
    // 基于完整未截断原文计算幂等哈希，防止超过 16000 字时不同指令发生幂等碰撞串单
    const idemHash = idemKey ? computeIdempotencyHash({ taskId: String(taskId), text: rawTrimmed }) : "";

    return this.store.transaction(() => {
      const cached = readIdempotencyWithHash(this.store, idemScope, idemKey, idemHash);
      if (cached) return cached;

      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      const effectiveActor =
        actor || (String(fromNode) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(fromNode) });
      if (!actorCanControlTaskAsSender(effectiveActor, task)) {
        throw makeHttpError("仅机主或任务发起方可向运行中任务发送指示", 403, "forbidden");
      }
      if (task.state !== "working") {
        throw makeHttpError(`当前状态 ${task.state} 不可发送运行中指示（仅 working 状态支持）`, 409, "invalid_state");
      }

      const ag = this.store.getAgent(task.to_agent_id);
      const prevMsgs = this.store.listMessages(task.id);
      const isOwner = effectiveActor.kind === "owner";
      if (!isOwner) {
        const hadAuthRequest = prevMsgs.some((m) => m.kind === "auth_request");
        const rootTaskId = task.params?._coord_subtask?.root_task_id || "";
        const rootTask = rootTaskId ? this.store.getTask(rootTaskId) : null;
        const requiresApproval = Boolean(
          ag?.approval_policy === "always" ||
          ag?.metadata?.local_approval_policy === "always" ||
          task.params?.require_approval ||
          rootTask?.params?.require_approval ||
          hadAuthRequest
        );
        if (requiresApproval) {
          throw makeHttpError("需审批任务仅允许机主发送运行中指示", 403, "steer_requires_owner");
        }
      }

      const steerMode = resolveEffectiveTaskSteerMode(task, ag);

      if (steerMode === "native") {
        const steerRes = this.steerTask(taskId, { fromNode, text: cleanText, actor, idempotencyKey });
        const res = {
          ok: true,
          channel: "native_steer",
          instruction_id: steerRes.steer.steer_id,
          steer: steerRes.steer,
          steer_mode: "native",
          task: steerRes.task,
          ...(steerRes.idempotent ? { idempotent: true } : {}),
        };
        if (idemKey) {
          saveIdempotencyWithHash(this.store, idemScope, idemKey, idemHash, res);
        }
        return res;
      }

      const prevInstCount = prevMsgs.filter((m) => m.kind === "instruction").length;
      if (prevInstCount >= MAX_INSTRUCTIONS_PER_TASK) {
        throw makeHttpError(`单任务运行中指示次数已达上限（${MAX_INSTRUCTIONS_PER_TASK} 次）`, 409, "instruction_limit_reached");
      }

      const now = Date.now();
      const seq = this.store.nextSeq();
      const instEntry = {
        instruction_id: randomId("ins"),
        text: cleanText,
        from_node: String(fromNode),
        status: "sent",
        created_at: now,
      };
      const prevProgress = task.progress && typeof task.progress === "object" ? task.progress : {};
      const prevInsts = Array.isArray(prevProgress.pending_instructions) ? prevProgress.pending_instructions : [];
      const nextInsts = [...prevInsts, instEntry].slice(-50);
      const rawGuardRowForInst = this._readRawTaskGuardRow(task.id);
      const nextProgress = preserveRawReplayGuard(rawGuardRowForInst?.progress_json, {
        ...prevProgress,
        pending_instructions: nextInsts,
        updated_at: now,
      });
      this._stmt("UPDATE tasks SET progress_json = ?, updated_at = ?, changed_seq = ? WHERE id = ?")
        .run(JSON.stringify(nextProgress), now, seq, task.id);

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(fromNode),
        kind: "instruction",
        body: cleanText,
        data: {
          instruction_id: instEntry.instruction_id,
          channel: "report_piggyback",
          created_at: now,
        },
        created_at: now,
      });

      this.store.emitChange({
        type: "task.instruction_sent",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: String(fromNode),
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: task.state,
        title: task.title,
        instructionId: instEntry.instruction_id,
        channel: "report_piggyback",
        messageId: msg.id,
      });

      // 仅认可当前有效认领轮次的真实 progress / finding 自报；旧轮次、心跳衍生 progress、自动摘录及其他系统事件不得消除提示。
      const storedClaimToken = String(this._stmt("SELECT claim_token FROM tasks WHERE id = ?").get(task.id)?.claim_token || "");
      const hasPriorActivity = Boolean(
        storedClaimToken
          ? this._stmt(
              "SELECT 1 FROM task_activities WHERE task_id = ? AND kind IN ('progress', 'finding') AND claim_token = ? AND lower(substr(COALESCE(dedupe_key, ''), 1, ?)) != ? LIMIT 1"
            ).get(task.id, storedClaimToken, HB_PROGRESS_DEDUPE_PREFIX.length, HB_PROGRESS_DEDUPE_PREFIX)
          : false
      );
      const deliveryHint = hasPriorActivity
        ? undefined
        : "对方尚未上报过进度动态，指示已入队并将随其下次上报顺带送达；若该执行端不支持中途上报，指示可能无法在结束前生效";

      const res = {
        ok: true,
        channel: "report_piggyback",
        instruction_id: instEntry.instruction_id,
        instruction: instEntry,
        steer_mode: steerMode,
        ...(deliveryHint ? { delivery_hint: deliveryHint } : {}),
        task: this.getTaskDetail(task.id, { includeContextHistory: false }),
      };
      if (idemKey) {
        saveIdempotencyWithHash(this.store, idemScope, idemKey, idemHash, res);
      }
      return res;
    });
  }

  ask(taskId, { actorId, claimToken = null, prompt, choices = [], actionSummary = "", diffPreview = "", options = [], data = {}, actor = null, requireClaimTokenOnRetry = false } = {}) {
    if (!String(prompt || "").trim()) {
      throw makeHttpError("追问内容 prompt 不能为空", 400, "missing_prompt");
    }
    const rawData = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    // 剥离受保护字段并把调用方 data 放在展开最前，防止通过 data 覆盖可信控制字段或伪造审批状态。
    const {
      choices: _ignoredChoices,
      decision: _ignoredDecision,
      approved_by: _ignoredApprovedBy,
      signature: _ignoredSignature,
      request_id: _ignoredReqId,
      ...safeExtraData
    } = rawData;
    const structured = normalizeStructuredConfirmFields({
      action_summary: actionSummary || rawData.action_summary,
      diff_preview: diffPreview || rawData.diff_preview,
      options: Array.isArray(options) && options.length ? options : rawData.options,
    });
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!canTransition(task.state, "input-required")) {
        throw makeHttpError(`状态 ${task.state} 不允许转为 input-required`, 409, "invalid_state");
      }
      this._assertClaimOwnership(task, {
        actorId,
        claimToken,
        requireTokenOnRetry: Boolean(requireClaimTokenOnRetry || actor),
      });
      const now = Date.now();
      const seq = this.store.nextSeq();
      const requestId = randomId("qreq");
      const askProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      this._finalizeUnconfirmedPendingSteersInTx(task, askProgress, {
        body: "任务已进入等待回复，运行中纠偏结果未确认。",
        targetState: "input-required",
      });
      delete askProgress.pending_steers;
      delete askProgress.pending_instructions;
      delete askProgress[REPLAY_GUARD_PROGRESS_KEY];
      delete askProgress[PROGRESS_WAKE_HB_KEY];
      this._stmt(`
        UPDATE tasks SET state = 'input-required', progress_json = ?, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ? WHERE id = ?
      `).run(JSON.stringify(askProgress), now, seq, task.id);

      const ag = this.store.getAgent(task.to_agent_id);
      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(actorId || task.to_agent_id),
        kind: "question",
        body: String(prompt),
        data: {
          ...safeExtraData,
          request_id: requestId,
          choices: Array.isArray(choices) ? choices : [],
          ...structured,
        },
        created_at: now,
      });

      this.store.emitChange({
        type: "task.input_required",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "input-required",
        title: task.title,
        prompt: String(prompt),
        requestId,
        messageId: msg.id,
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
      });
      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      this._emitTaskTransitionInTx("task.input_required", detail, { now, isBlocked: true });
      return detail;
    });
  }

  requestAuth(taskId, { actorId, claimToken = null, reason, commandPreview = "", riskLevel = "high", actionSummary = "", diffPreview = "", data = {}, actor = null, requireClaimTokenOnRetry = false } = {}) {
    if (!String(reason || "").trim()) {
      throw makeHttpError("审批原因 reason 不能为空", 400, "missing_reason");
    }
    const rawData = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    // 严禁 Worker 通过 data 覆盖审批可信字段或注入伪造的 decision / approved_by / signature。
    const {
      request_id: _ignoredReqId,
      reason: _ignoredReason,
      command_preview: _ignoredCmdPreview,
      risk_level: _ignoredRiskLevel,
      decision: _ignoredDecision,
      approved_by: _ignoredApprovedBy,
      signature: _ignoredSignature,
      ...safeExtraData
    } = rawData;
    const structured = normalizeStructuredConfirmFields({
      action_summary: actionSummary || rawData.action_summary,
      diff_preview: diffPreview || rawData.diff_preview,
    });
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!canTransition(task.state, "auth-required")) {
        throw makeHttpError(`状态 ${task.state} 不允许转为 auth-required`, 409, "invalid_state");
      }
      if (task.state === "working") {
        this._assertClaimOwnership(task, {
          actorId,
          claimToken,
          requireTokenOnRetry: Boolean(requireClaimTokenOnRetry || actor),
        });
      }
      const now = Date.now();
      const seq = this.store.nextSeq();
      const requestId = randomId("req");
      const authProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      this._finalizeUnconfirmedPendingSteersInTx(task, authProgress, {
        body: "任务已进入审批等待，运行中纠偏结果未确认。",
        targetState: "auth-required",
      });
      delete authProgress.pending_steers;
      delete authProgress.pending_instructions;
      delete authProgress[REPLAY_GUARD_PROGRESS_KEY];
      delete authProgress[PROGRESS_WAKE_HB_KEY];
      this._stmt(`
        UPDATE tasks SET state = 'auth-required', progress_json = ?, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ? WHERE id = ?
      `).run(JSON.stringify(authProgress), now, seq, task.id);

      const ag = this.store.getAgent(task.to_agent_id);
      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(actorId || task.to_agent_id),
        kind: "auth_request",
        body: String(reason),
        data: {
          ...safeExtraData,
          request_id: requestId,
          reason: String(reason),
          command_preview: String(commandPreview || ""),
          risk_level: String(riskLevel || "high"),
          ...structured,
        },
        created_at: now,
      });

      this.store.emitChange({
        type: "task.auth_required",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "auth-required",
        title: task.title,
        reason: String(reason),
        messageId: msg.id,
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
      });
      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      this._emitTaskTransitionInTx("task.auth_required", detail, { now, isBlocked: true });
      return detail;
    });
  }

  // 判断定时任务的手动重试是否仍对应当前定时账本头部（last_task_id），避免重试历史旧单覆写更新的失败状态
  _scheduleMatchesRetryHead(scheduleId, task, driver = null) {
    const ids = [task.id, task.parent_task_id].filter(Boolean).map(String);
    if (!ids.length) return false;
    const placeholders = ids.map(() => "?").join(",");
    if (driver === "edge") {
      const row = this._stmtForIn(
        `SELECT 1 FROM schedules WHERE agent_id = ? AND id = ? AND driver = 'edge' AND last_task_id IN (${placeholders}) LIMIT 1`,
        ids.length
      ).get(String(task.to_agent_id), String(scheduleId), ...ids);
      return Boolean(row);
    }
    if (driver === "hub") {
      const row = this._stmtForIn(
        `SELECT 1 FROM schedules WHERE id = ? AND driver = 'hub' AND last_task_id IN (${placeholders}) LIMIT 1`,
        ids.length
      ).get(String(scheduleId), ...ids);
      return Boolean(row);
    }
    const row = this._stmtForIn(
      `SELECT 1 FROM schedules WHERE id = ? AND last_task_id IN (${placeholders}) LIMIT 1`,
      ids.length
    ).get(String(scheduleId), ...ids);
    return Boolean(row);
  }

  complete(taskId, { actorId, claimToken = null, summary = "", text = "", artifacts = [], deliverables = [], data = {}, meta = null, transfer = null, usage = null, attachments = [], flowAction, flow_action, actor = null, requireClaimTokenOnRetry = false, onTranscriptGrant = null } = {}) {
    const normalizedDeliverables = normalizeDeliverables(deliverables, { strict: true });
    const rawFlowAction = flowAction !== undefined ? flowAction : flow_action;
    const normFlowAction = normalizeFlowAction(rawFlowAction, { strict: true });
    const normTransfer = normalizeReceiptTransfer(transfer, { strict: true });
    let issuedGrantMeta = null;
    const txResult = this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!canTransition(task.state, "completed")) {
        throw makeHttpError(`状态 ${task.state} 不允许转为 completed`, 409, "invalid_state");
      }
      this._assertClaimOwnership(task, {
        actorId,
        claimToken,
        requireTokenOnRetry: Boolean(requireClaimTokenOnRetry || actor),
      });
      const rawGuardRow = this._readRawTaskGuardRow(task.id);
      const attemptClaimToken = String(rawGuardRow?.claim_token || claimToken || "");
      const now = Date.now();
      const seq = this.store.nextSeq();

      // 若派单声明了 receipt_schema，提交回执时强校验并原样保存 receipt.data（支持对象、数组及标量根 Schema）；
      // 不合规时记录校验失败状态到 progress_json 并保持 working（不消耗 max_retries），允许 worker 修正后重交。
      const declaredSchema = task.params?.receipt_schema;
      const hasDeclaredSchema = Boolean(declaredSchema && typeof declaredSchema === "object");
      const receiptData = hasDeclaredSchema
        ? (data === undefined ? {} : data)
        : (data !== null && typeof data === "object" ? data : {});
      let schemaValidationMeta = null;
      if (hasDeclaredSchema) {
        const check = validateReceiptDataAgainstSchema(declaredSchema, receiptData);
        if (!check.valid) {
          const nextProgress = preserveRawReplayGuard(rawGuardRow?.progress_json, {
            ...(task.progress && typeof task.progress === "object" ? task.progress : {}),
            receipt_schema_validation: {
              status: "failed",
              errors: check.errors,
              checked_at: now,
            },
          });
          this._stmt(`
            UPDATE tasks
            SET progress_json = ?, updated_at = ?, changed_seq = ?
            WHERE id = ?
          `).run(JSON.stringify(nextProgress), now, seq, task.id);
          return { __schemaFailure: check };
        }
        schemaValidationMeta = { status: "passed", checked_at: now };
      }

      const { attachments: rawResolvedAttachments, fileIds: rawResolvedFileIds } = this._resolveAttachments(attachments, {
        actor,
        fromNode: actorId || task.to_agent_id,
      });
      // 跨上下文下载授权隔离（必须在写入 file_links 之前生效）：
      // 非机主提交回执时，若附件已关联至其他 context_id 且非本任务输入附件，绝不写入 file_links，防止向 task.from_node 越权授予下载权。
      const isOwnerCompleter = actor ? actor.kind === "owner" : String(actorId || "") === "owner";
      const inputHubIdsOnTask = new Set();
      for (const att of task.attachments || []) {
        const fid = extractHubFileId(att);
        if (fid) inputHubIdsOnTask.add(fid);
      }
      const blockedCrossCtxIds = new Set();
      if (!isOwnerCompleter) {
        for (const fid of rawResolvedFileIds) {
          if (this._isCrossContextFile(fid, task.context_id, inputHubIdsOnTask)) {
            blockedCrossCtxIds.add(fid);
          }
        }
      }
      const fileIds = rawResolvedFileIds.filter((fid) => !blockedCrossCtxIds.has(fid));
      const normalizedAttachments =
        blockedCrossCtxIds.size > 0 && isCoordinatorSubtask(task)
          ? rawResolvedAttachments.filter((att) => {
              const fid = extractHubFileId(att);
              return !fid || !blockedCrossCtxIds.has(fid);
            })
          : rawResolvedAttachments;
      const existingDeliverables = collectTaskDeliverables(task);
      const mergedDeliverables = existingDeliverables.length || normalizedDeliverables.length
        ? normalizeDeliverables([...existingDeliverables, ...normalizedDeliverables], { strict: false })
        : [];
      let normalizedMeta = null;
      if (meta !== undefined && meta !== null) {
        if (typeof meta !== "object" || Array.isArray(meta)) {
          throw makeHttpError("receipt.meta 必须是普通 JSON 对象", 400, "invalid_receipt_meta");
        }
        const metaKeys = Object.keys(meta);
        if (metaKeys.length > 32) {
          throw makeHttpError("receipt.meta 键数量超过上限（最多 32 个）", 400, "invalid_receipt_meta");
        }
        if (metaKeys.length > 0) {
          let metaBytes = 0;
          try {
            metaBytes = Buffer.byteLength(JSON.stringify(meta), "utf8");
          } catch {
            throw makeHttpError("receipt.meta 无法序列化为 JSON", 400, "invalid_receipt_meta");
          }
          if (metaBytes > 4096) {
            throw makeHttpError("receipt.meta 体积超过上限（最大 4096 字节）", 400, "invalid_receipt_meta");
          }
          normalizedMeta = meta;
        }
      }
      const receipt = {
        summary: String(summary || text || "").slice(0, 600),
        // 保留 summary 与 text 区分：仅传 summary 时 text 保持为空，便于回执质量识别 summary_only。
        text: String(text || ""),
        artifacts: Array.isArray(artifacts) ? artifacts : [],
        attachments: normalizedAttachments,
        ...(mergedDeliverables.length ? { deliverables: mergedDeliverables } : {}),
        ...(normFlowAction ? { flow_action: normFlowAction } : {}),
        ...(normTransfer ? { transfer: normTransfer } : {}),
        ...(schemaValidationMeta ? { schema_validation: schemaValidationMeta } : {}),
        ...(normalizedMeta ? { meta: normalizedMeta } : {}),
        data: receiptData,
        usage: usage || null,
        completed_by: String(actorId || task.to_agent_id),
      };

      const cleanedProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      this._finalizeUnconfirmedPendingSteersInTx(task, cleanedProgress, {
        body: STEER_TERMINAL_UNCONFIRMED_BODY,
        targetState: "completed",
      });
      delete cleanedProgress.receipt_schema_validation;
      delete cleanedProgress.pending_steers;
      delete cleanedProgress.pending_instructions;
      this._stmt(`
        UPDATE tasks
        SET state = 'completed', receipt_json = ?, progress_json = ?, error_message = NULL, lease_until = NULL, claim_token = NULL,
            completed_at = ?, updated_at = ?, changed_seq = ?
        WHERE id = ?
      `).run(JSON.stringify(receipt), JSON.stringify(cleanedProgress), now, now, seq, task.id);

      // 仅自动消红同线程「更早轮次」（created_at 严格小于当前任务）的未处理失败；
      // 同轮并发扇出（created_at 相同）、同协调轮次（parent_task_id 相同）或同工作流步骤（run_id + step_index 相同）的兄弟失败绝不误消。
      const extraResolveGuards = [];
      const extraResolveArgs = [];
      if (task.parent_task_id) {
        extraResolveGuards.push("(parent_task_id IS NULL OR parent_task_id != ?)");
        extraResolveArgs.push(String(task.parent_task_id));
      }
      if (task.run_id && task.step_index !== null && task.step_index !== undefined) {
        extraResolveGuards.push("(run_id IS NULL OR step_index IS NULL OR run_id != ? OR step_index != ?)");
        extraResolveArgs.push(String(task.run_id), Number(task.step_index));
      }
      const resolveGuardSql = extraResolveGuards.length ? `AND ${extraResolveGuards.join(" AND ")}` : "";
      this._stmt(`
        UPDATE tasks
        SET resolved_at = ?
        WHERE context_id = ? AND id != ? AND created_at < ?
          AND state IN ('failed', 'rejected') AND resolved_at IS NULL
          ${resolveGuardSql}
      `).run(now, task.context_id, task.id, Number(task.created_at || 0), ...extraResolveArgs);

      // 属于协作流或负责人异步协作的定时任务由各自引擎统一收口写入状态，避免子任务完成中途抢写
      if (task.schedule_id && !task.run_id && !isCoordinatorTask(task) && !isCoordinatorSubtask(task)) {
        const schDriver = isHubScheduleTask(task)
          ? "hub"
          : task.source === "edge_cron" || Number(task.params?._edge_schedule) === 1 || task.source === "manual"
            ? "edge"
            : null;
        const isRetry = Boolean(task.parent_task_id);
        if (schDriver && (!isRetry || this._scheduleMatchesRetryHead(task.schedule_id, task, schDriver))) {
          const durationMs = task.created_at ? Math.max(0, now - Number(task.created_at)) : undefined;
          const failedSibling = this.store.hasFailedScheduleSiblingTask(task.schedule_id, task.context_id, {
            driver: schDriver,
            agentId: schDriver === "edge" ? task.to_agent_id : null,
          });
          this.store.recordScheduleTaskActivity(
            task.to_agent_id,
            task.schedule_id,
            failedSibling
              ? { touchRunAt: !isRetry, clearAlert: !isRetry, contextId: task.context_id, driver: schDriver, now }
              : {
                  taskId: task.id,
                  outcome: "completed",
                  durationMs,
                  touchRunAt: !isRetry,
                  clearAlert: !isRetry,
                  contextId: task.context_id,
                  driver: schDriver,
                  now,
                }
          );
        }
      }

      const ag = this.store.getAgent(task.to_agent_id);
      // 回执正文与完整 JSON 已存入 tasks.receipt_json；messages 仅存轻量引用与短摘要，避免 3x~4x 重复存储。
      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(actorId || task.to_agent_id),
        kind: "receipt",
        body: "",
        data: {
          _body_ref: "task.receipt",
          summary: String(receipt.summary || "").slice(0, 240),
        },
        attachments: normalizedAttachments,
        created_at: now,
      });

      for (const fid of fileIds) {
        this.store.linkFileToTask({
          fileId: fid,
          taskId: task.id,
          contextId: task.context_id,
          createdAt: now,
        });
      }

      this.store.emitChange({
        type: "task.completed",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        runId: task.run_id ?? null,
        source: task.source,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "completed",
        title: task.title,
        summary: receipt.summary,
        messageId: msg.id,
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
      });

      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      this._emitTaskTransitionInTx("task.completed", detail, { now });
      if (typeof onTranscriptGrant === "function" && actor?.kind === "device") {
        issuedGrantMeta = {
          task,
          attemptId: attemptClaimToken || `${task.id}:${Number(task.retry_count || 0)}:${now}`,
          completedAt: now,
          retryCount: Number(task.retry_count || 0),
          now,
        };
      }
      return detail;
    });
    if (txResult?.__schemaFailure) {
      const errs = txResult.__schemaFailure.errors || [];
      throw makeHttpError(
        `回执 data 未通过 receipt_schema 校验: ${errs.join("; ")}`,
        400,
        "receipt_schema_violation",
        { details: { errors: errs } }
      );
    }
    if (issuedGrantMeta && txResult?.state === "completed") {
      this._tryIssueTranscriptGrant({ issuedGrantMeta, actor, state: "completed", onTranscriptGrant });
    }
    return txResult;
  }

  // 追加或幂等更新任务交付物（按 URL 去重），支持执行中或完成后补挂 PR/文档/链接。
  addDeliverables(taskId, { deliverables = [], actorId = "owner", claimToken = null } = {}) {
    const incoming = normalizeDeliverables(deliverables, { strict: true });
    if (!incoming.length) {
      throw makeHttpError("请提供至少一项有效的交付物 deliverables", 400, "missing_deliverables");
    }
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!["working", "input-required", "auth-required", "completed"].includes(task.state)) {
        throw makeHttpError(`当前状态 ${task.state} 不允许追加交付物（请先认领执行或等待完成后再挂接）`, 409, "invalid_state");
      }
      if (task.state === "working") {
        this._assertClaimOwnership(task, { actorId, claimToken });
      }
      const existing = collectTaskDeliverables(task);
      const merged = normalizeDeliverables([...existing, ...incoming], { strict: false });
      const baseReceipt = task.receipt && typeof task.receipt === "object"
        ? { ...task.receipt }
        : {
            summary: "",
            text: "",
            artifacts: [],
            attachments: [],
            data: {},
            usage: null,
            ...(task.state === "completed" ? { completed_by: String(actorId || task.to_agent_id || "owner") } : {}),
          };
      baseReceipt.deliverables = merged;
      const now = Date.now();
      const seq = this.store.nextSeq();
      this._stmt(
        "UPDATE tasks SET receipt_json = ?, updated_at = ?, changed_seq = ? WHERE id = ?"
      ).run(JSON.stringify(baseReceipt), now, seq, task.id);

      const ag = this.store.getAgent(task.to_agent_id);
      this.store.emitChange({
        type: "task.updated",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: task.state,
        title: task.title,
      });
      return this.getTaskDetail(task.id, { includeContextHistory: false });
    });
  }

  // 供外部自管定时任务（driver='edge'）在失败、带附件或显式要求归档时单步写入终态记录（见 docs/standard.md §1 例外说明）。
  ingestScheduleTask({
    agentId,
    scheduleId,
    outcome = "completed",
    title = "",
    inputText = "",
    summary = "",
    text = "",
    error = "",
    data = {},
    artifacts = [],
    usage = null,
    attachments = [],
    contextId = "",
    durationMs = null,
    actor = null,
    suppressNotify = false,
    now = Date.now(),
  } = {}) {
    const forbidden = controlKeysIn(data);
    if (forbidden.length) {
      throw makeHttpError(`回执数据严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
    }

    return this.store.transaction(() => {
      const agent = this.store.getAgent(agentId);
      if (!agent) {
        throw makeHttpError(`Agent 不存在: ${agentId}`, 404, "agent_not_found");
      }

      const isFail = outcome === "failed";
      const state = isFail ? "failed" : "completed";
      const taskId = randomId("tsk");
      const finalContextId = String(contextId || "").trim() || randomId("ctx");
      const seq = this.store.nextSeq();
      const safeDuration =
        durationMs !== null && durationMs !== undefined && Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
          ? Math.trunc(Number(durationMs))
          : null;
      const createdAt = safeDuration !== null ? Math.max(1, now - safeDuration) : now;
      const taskTitle =
        String(title || "").trim() ||
        String(summary || text || error || "").trim().slice(0, 80) ||
        `[定时自报] ${scheduleId}`;

      const { attachments: normalizedAttachments, fileIds } = this._resolveAttachments(attachments, {
        actor,
        fromNode: agent.id,
      });

      const receipt = isFail
        ? null
        : {
            summary: String(summary || text || taskTitle).slice(0, 600),
            text: String(text || summary || taskTitle),
            artifacts: Array.isArray(artifacts) ? artifacts : [],
            attachments: normalizedAttachments,
            data: data && typeof data === "object" ? data : {},
            usage: usage || null,
            completed_by: agent.id,
          };
      const errText = isFail ? String(error || summary || "schedule_execution_failed") : null;

      this._stmt(`
        INSERT INTO tasks (
          id, context_id, parent_task_id, from_node, to_agent_id, title, input_text,
          params_json, attachments_json, model, thinking_level, state, priority, source, schedule_id,
          progress_json, receipt_json, error_message, retry_count, max_retries, timeout_sec,
          claimed_by, claimed_at, lease_until,
          created_at, updated_at, completed_at, changed_seq
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 5, 'edge_cron', ?, '{}', ?, ?, 0, 0, 600, ?, ?, NULL, ?, ?, ?, ?)
      `).run(
        taskId,
        finalContextId,
        agent.id,
        agent.id,
        taskTitle,
        String(inputText || taskTitle),
        JSON.stringify(normalizedAttachments),
        agent.default_model || "",
        normalizeThinkingLevel(agent.default_thinking || ""),
        state,
        String(scheduleId),
        receipt ? JSON.stringify(receipt) : null,
        errText,
        agent.id,
        createdAt,
        createdAt,
        now,
        now,
        seq
      );

      const msg = this.store.appendMessage({
        task_id: taskId,
        context_id: finalContextId,
        from_node: agent.id,
        kind: isFail ? "error" : "receipt",
        body: isFail ? errText : "",
        data: isFail
          ? (data && typeof data === "object" ? data : {})
          : { _body_ref: "task.receipt", summary: String(receipt.summary || "").slice(0, 240) },
        attachments: normalizedAttachments,
        created_at: now,
      });

      for (const fid of fileIds) {
        this.store.linkFileToTask({
          fileId: fid,
          taskId,
          contextId: finalContextId,
          createdAt: now,
        });
      }

      this.store.emitChange({
        type: isFail ? "task.failed" : "task.completed",
        seq,
        taskId,
        contextId: finalContextId,
        fromNode: agent.id,
        agentId: agent.id,
        deviceId: agent.device_id ?? null,
        state,
        title: taskTitle,
        source: "edge_cron",
        ...(isFail ? { error: errText } : { summary: receipt.summary }),
        ...(suppressNotify ? { suppressNotify: true } : {}),
        messageId: msg.id,
      });

      return this.getTaskDetail(taskId, { includeContextHistory: false });
    });
  }

  fail(
    taskId,
    {
      actorId,
      claimToken = null,
      error = "execution_failed",
      retryable = false,
      error_class,
      errorClass,
      error_text,
      errorText,
      reset_at,
      resetAt,
      error_provider,
      errorProvider,
      actual_model,
      actualModel,
      timezone = "",
      data = {},
      actor = null,
      requireClaimTokenOnRetry = false,
      onTranscriptGrant = null,
    } = {}
  ) {
    let issuedGrantMeta = null;
    const txResult = this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!canTransition(task.state, "failed")) {
        throw makeHttpError(`状态 ${task.state} 不允许标记失败`, 409, "invalid_state");
      }
      const isReaper = actorId === STALE_REAPER_ACTOR;
      if (!isReaper) {
        this._assertClaimOwnership(task, {
          actorId,
          claimToken,
          requireTokenOnRetry: Boolean(requireClaimTokenOnRetry || actor),
        });
      }
      const rawFailGuardRow = this._readRawTaskGuardRow(task.id);
      const attemptClaimToken = String(rawFailGuardRow?.claim_token || claimToken || "");
      const rawFailGuard = extractRawReplayGuard(rawFailGuardRow?.progress_json);
      const replayGuarded =
        task.state === "working" &&
        isReplayGuardArmedForClaim(rawFailGuardRow?.progress_json, rawFailGuardRow?.claim_token);
      const msgFromNode = isReaper ? "hub-stale-reaper" : String(actorId || task.to_agent_id);
      const now = Date.now();
      const seq = this.store.nextSeq();
      const ag = this.store.getAgent(task.to_agent_id);
      const dataObj = data && typeof data === "object" && !Array.isArray(data) ? data : {};
      const SENSITIVE_FAIL_KEY_RE =
        /^(?:x-)?(?:api[_-]?key|auth(?:orization)?|token|access[_-]?token|refresh[_-]?token|session[_-]?token|secret|password|passwd|private[_-]?key|(?:set[_-])?cookie|credentials?)$/i;
      // 递归脱敏失败附加数据中的明文凭据（敏感键向下传播，普通字符串先剥离 ANSI 再走文本脱敏），不修改调用方入参。
      const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
      const redactFailValue = (val, key = "", depth = 0, insideSensitive = false) => {
        const sensitive = insideSensitive || Boolean(key && SENSITIVE_FAIL_KEY_RE.test(String(key).trim()));
        if (typeof val === "string") {
          if (sensitive) return "[REDACTED]";
          const normalized = val.includes("\x1b[") ? val.replace(ANSI_ESCAPE_RE, "") : val;
          return redactSensitiveText(normalized);
        }
        if (!val || typeof val !== "object") return val;
        if (depth >= 6) return "[REDACTED]";
        if (Array.isArray(val)) {
          return val.map((item) => redactFailValue(item, "", depth + 1, sensitive));
        }
        const out = {};
        for (const [k, v] of Object.entries(val)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          out[k] = redactFailValue(v, k, depth + 1, sensitive);
        }
        return out;
      };
      const safeData = redactFailValue(dataObj);
      const failure = classifyFailure({
        error: String(error || "execution_failed"),
        errorText: error_text ?? errorText ?? dataObj.error_text ?? dataObj.errorText ?? "",
        errorClass: error_class ?? errorClass ?? dataObj.error_class ?? dataObj.errorClass ?? "",
        resetAt: reset_at ?? resetAt ?? dataObj.reset_at ?? dataObj.resetAt ?? "",
        errorProvider: error_provider ?? errorProvider ?? dataObj.error_provider ?? dataObj.errorProvider ?? "",
        actualModel: actual_model ?? actualModel ?? dataObj.actual_model ?? dataObj.actualModel ?? "",
        model: task.model || "",
        platform: ag?.platform || ag?.worker_key || "",
        timezone: String(timezone || dataObj.timezone || "").trim(),
        code: dataObj.code ?? null,
        signal: dataObj.signal ?? null,
        failedAt: now,
      });
      const errText = failure.error_message;
      // 负责人轮次一旦已派出子任务即产生了不可逆副作用，发生故障或租约过期时禁止自动重入队重跑（避免重复扇出与孤儿任务）
      const hasDispatchedCoordSubtasks =
        isCoordinatorTask(task) && this.coordinatorService._listDirectSubtasks(task.id).length > 0;
      // 容量阻塞与鉴权过期属于非瞬态阻塞，即使调用方误传 retryable=true 也强拦截自动重试。
      const effectiveRetryable =
        Boolean(retryable) && !NON_RETRYABLE_FAILURE_CLASSES.has(failure.error_class);
      // 已写入认领轮次级防重放保护的任务，即使 max_retries > 0 或调用方传入 retryable=true，也严禁自动重入队重排。
      const canRetry =
        effectiveRetryable &&
        !hasDispatchedCoordSubtasks &&
        !replayGuarded &&
        Number(task.retry_count) < Number(task.max_retries);

      if (replayGuarded) {
        safeData.replay_guarded = true;
        safeData.may_have_executed = true;
        if (safeData.recovery_checkpoint && typeof safeData.recovery_checkpoint === "object" && !Array.isArray(safeData.recovery_checkpoint)) {
          safeData.recovery_checkpoint = {
            ...safeData.recovery_checkpoint,
            side_effects_unconfirmed: true,
            may_have_executed: true,
          };
        }
      }

      const cleanedFailProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      if (replayGuarded && rawFailGuard) {
        cleanedFailProgress[REPLAY_GUARD_PROGRESS_KEY] = rawFailGuard;
      }
      this._finalizeUnconfirmedPendingSteersInTx(task, cleanedFailProgress, {
        body: canRetry ? "任务已重试重置，运行中纠偏结果未确认。" : STEER_TERMINAL_UNCONFIRMED_BODY,
        targetState: canRetry ? "submitted" : "failed",
      });
      delete cleanedFailProgress.pending_steers;
      delete cleanedFailProgress.pending_instructions;
      if (!canRetry) {
        const cpReason = String(safeData?.recovery_checkpoint?.reason || "").trim();
        if (
          cpReason === "corrupt_terminal" ||
          cpReason === "invalid_jsonl" ||
          cpReason === "invalid_json" ||
          cpReason === "line_overflow" ||
          cpReason === "mixed_protocol_frames" ||
          cpReason === "late_final_answer"
        ) {
          cleanedFailProgress.stage = "error";
          cleanedFailProgress.detail = "error";
          delete cleanedFailProgress.counts;
        } else if (safeData?.recovery_checkpoint?.last_stage === "error") {
          cleanedFailProgress.stage = "error";
          cleanedFailProgress.detail = "error";
        }
      }

      if (canRetry) {
        const nextRetry = Number(task.retry_count) + 1;
        let nextParamsJson = null;
        if (isCoordinatorTask(task) && task.params?.coordinator) {
          const nextParams = {
            ...task.params,
            coordinator: {
              ...task.params.coordinator,
              claimed_activity_ids: [],
              claimed_finding_max_id: 0,
            },
          };
          nextParamsJson = JSON.stringify(nextParams);
        }
        if (nextParamsJson !== null) {
          this._stmt(`
            UPDATE tasks
            SET state = 'submitted', retry_count = ?, error_message = ?, progress_json = ?, params_json = ?,
                claimed_by = NULL, claimed_at = NULL, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ?
            WHERE id = ?
          `).run(nextRetry, errText, JSON.stringify(cleanedFailProgress), nextParamsJson, now, seq, task.id);
        } else {
          this._stmt(`
            UPDATE tasks
            SET state = 'submitted', retry_count = ?, error_message = ?, progress_json = ?,
                claimed_by = NULL, claimed_at = NULL, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ?
            WHERE id = ?
          `).run(nextRetry, errText, JSON.stringify(cleanedFailProgress), now, seq, task.id);
        }

        const msg = this.store.appendMessage({
          task_id: task.id,
          context_id: task.context_id,
          from_node: msgFromNode,
          kind: "retry",
          body: errText,
          data: { retry_count: nextRetry, ...safeData },
          created_at: now,
        });

        this.store.emitChange({
          type: "task.requeued",
          seq,
          taskId: task.id,
          contextId: task.context_id,
          fromNode: task.from_node,
          agentId: task.to_agent_id,
          deviceId: ag?.device_id ?? null,
          state: "submitted",
          title: task.title,
          messageId: msg.id,
        });
        return this.getTaskDetail(task.id, { includeContextHistory: false });
      }

      // 失败结构化元信息仅写入 receipt.meta，绝不写入或篡改 receipt.data（保护 receipt_schema 与 gate_rule）。
      const prevReceipt = task.receipt && typeof task.receipt === "object" && !Array.isArray(task.receipt)
        ? task.receipt
        : {};
      const prevMeta = prevReceipt.meta && typeof prevReceipt.meta === "object" && !Array.isArray(prevReceipt.meta)
        ? prevReceipt.meta
        : {};
      const nextMeta = {
        ...prevMeta,
        error_class: failure.error_class,
        error_text: failure.error_text,
        classified_by: failure.classified_by,
        ...(replayGuarded ? { replay_guarded: true, may_have_executed: true } : {}),
        ...(failure.reset_at ? { reset_at: failure.reset_at } : {}),
        ...(failure.error_provider ? { error_provider: failure.error_provider } : {}),
        ...(failure.actual_model ? { actual_model: failure.actual_model } : {}),
        ...(safeData.thread_link ? { thread_link: String(safeData.thread_link) } : {}),
        ...(safeData.session_id ? { session_id: String(safeData.session_id) } : {}),
        ...(safeData.thread_status ? { thread_status: String(safeData.thread_status) } : {}),
        ...(safeData.grant_error ? { grant_error: String(safeData.grant_error) } : {}),
      };
      const nextReceipt = {
        ...prevReceipt,
        summary: failure.summary,
        text: prevReceipt.text ?? "",
        meta: nextMeta,
      };

      this._stmt(`
        UPDATE tasks
        SET state = 'failed', receipt_json = ?, error_message = ?, progress_json = ?, lease_until = NULL, claim_token = NULL, completed_at = ?, updated_at = ?, changed_seq = ?
        WHERE id = ?
      `).run(JSON.stringify(nextReceipt), errText, JSON.stringify(cleanedFailProgress), now, now, seq, task.id);

      // 属于协作流或负责人异步协作的定时任务由各自引擎统一收口写入状态，避免子任务完成中途抢写
      if (task.schedule_id && !task.run_id && !isCoordinatorTask(task) && !isCoordinatorSubtask(task)) {
        const schDriver = isHubScheduleTask(task)
          ? "hub"
          : task.source === "edge_cron" || Number(task.params?._edge_schedule) === 1 || task.source === "manual"
            ? "edge"
            : null;
        const isRetry = Boolean(task.parent_task_id);
        if (schDriver && (!isRetry || this._scheduleMatchesRetryHead(task.schedule_id, task, schDriver))) {
          this.store.recordScheduleTaskActivity(task.to_agent_id, task.schedule_id, {
            taskId: task.id,
            outcome: "failed",
            contextId: task.context_id,
            driver: schDriver,
            now,
          });
        }
      }

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: msgFromNode,
        kind: "error",
        body: errText,
        data: safeData,
        created_at: now,
      });

      this.store.emitChange({
        type: "task.failed",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        runId: task.run_id ?? null,
        source: task.source,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "failed",
        title: task.title,
        error: errText,
        error_class: failure.error_class,
        error_provider: failure.error_provider,
        reset_at: failure.reset_at,
        classified_by: failure.classified_by,
        summary: failure.summary,
        error_text: failure.error_text,
        messageId: msg.id,
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
      });
      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      this._emitTaskTransitionInTx("task.failed", detail, { now });
      if (typeof onTranscriptGrant === "function" && !isReaper && actor?.kind === "device") {
        issuedGrantMeta = {
          task,
          attemptId: attemptClaimToken || `${task.id}:${Number(task.retry_count || 0)}:${now}`,
          completedAt: now,
          retryCount: Number(task.retry_count || 0),
          now,
        };
      }
      return detail;
    });
    // 严格守卫：仅真正落入 failed 终态才签发短期单次摘录补写授权，submitted 重试绝不签发。
    if (issuedGrantMeta && txResult?.state === "failed") {
      this._tryIssueTranscriptGrant({ issuedGrantMeta, actor, state: "failed", onTranscriptGrant });
    }
    return txResult;
  }

  reply(taskId, { fromNode = "owner", body = "", data = {}, attachments = [], actor = null, requestId = "", idempotencyKey = "" } = {}) {
    if (!String(body || "").trim() && !attachments?.length) {
      throw makeHttpError("回复内容不能为空", 400, "missing_body");
    }
    const idemKey = String(idempotencyKey || "").trim();
    const cleanReqId = String(requestId || "").trim();
    const idemScope = `reply:${fromNode}:${taskId}`;
    const idemHash = idemKey
      ? computeIdempotencyHash({
          taskId: String(taskId),
          requestId: cleanReqId,
          body: String(body || ""),
          data: data && typeof data === "object" ? data : {},
          attachments: Array.isArray(attachments) ? attachments : [],
        })
      : "";
    return this.store.transaction(() => {
      const cached = readIdempotencyWithHash(this.store, idemScope, idemKey, idemHash);
      if (cached) return cached;
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (task.state !== "input-required") {
        throw makeHttpError(`当前状态 ${task.state} 不可回复（仅 input-required 可补充回复）`, 409, "invalid_state");
      }
      const prevMsgs = this.store.listMessages(task.id);
      const lastQuestion = [...prevMsgs].reverse().find((m) => m.kind === "question");
      const latestQuestionReqId = String(lastQuestion?.data?.request_id || "").trim();
      if (cleanReqId && latestQuestionReqId && cleanReqId !== latestQuestionReqId) {
        throw makeHttpError("该提问请求已过期或 request_id 不匹配", 409, "stale_request");
      }
      const effectiveReqId = cleanReqId || latestQuestionReqId;

      const now = Date.now();
      const seq = this.store.nextSeq();
      const { attachments: normalizedAttachments, fileIds } = this._resolveAttachments(attachments, { actor, fromNode });
      const ag = this.store.getAgent(task.to_agent_id);
      const isOwner = actor ? actor.kind === "owner" : String(fromNode) === "owner";
      if (!isOwner && fileIds.length) {
        const inputHubIdsOnTask = new Set();
        for (const att of task.attachments || []) {
          const fid = extractHubFileId(att);
          if (fid) inputHubIdsOnTask.add(fid);
        }
        for (const fid of fileIds) {
          if (this._isCrossContextFile(fid, task.context_id, inputHubIdsOnTask)) {
            throw makeHttpError(`禁止在回复中引用其他上下文的附件: ${fid}`, 403, "file_forbidden");
          }
        }
      }
      const hadAuthRequest = prevMsgs.some((m) => m.kind === "auth_request");
      // 安全边界：任务若已走过机主审批或目标策略为 always，非机主（如 Leader）补答可能注入新指令，
      // 必须作废旧审批并重新生成新 request_id 交由机主确认，防止复用旧审批决定绕过审批。
      const needsReauth = !isOwner && (
        ag?.approval_policy === "always" ||
        ag?.metadata?.local_approval_policy === "always" ||
        scriptRequiresApproval(ag) ||
        hadAuthRequest
      );
      const nextState = needsReauth ? "auth-required" : "submitted";

      this._stmt(`
        UPDATE tasks
        SET state = ?, claimed_by = NULL, claimed_at = NULL, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ?
        WHERE id = ?
      `).run(nextState, now, seq, task.id);

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(fromNode),
        kind: "answer",
        body: String(body || ""),
        data: {
          ...(data && typeof data === "object" ? data : {}),
          ...(effectiveReqId ? { request_id: effectiveReqId } : {}),
        },
        attachments: normalizedAttachments,
        created_at: now,
      });

      for (const fid of fileIds) {
        this.store.linkFileToTask({
          fileId: fid,
          taskId: task.id,
          contextId: task.context_id,
          createdAt: now,
        });
      }

      if (needsReauth) {
        const reqId = randomId("req");
        const reason = `发起方（${fromNode}）对需审批任务补充了新内容，需机主重新确认放行`;
        const authMsg = this.store.appendMessage({
          task_id: task.id,
          context_id: task.context_id,
          from_node: "hub",
          kind: "auth_request",
          body: reason,
          data: {
            request_id: reqId,
            reason,
            command_preview: String(body || "").slice(0, 300),
            risk_level: "high",
            reauth_after_reply: true,
          },
          created_at: now,
        });
        this.store.emitChange({
          type: "task.auth_required",
          seq,
          taskId: task.id,
          contextId: task.context_id,
          fromNode: task.from_node,
          agentId: task.to_agent_id,
          deviceId: ag?.device_id ?? null,
          state: "auth-required",
          title: task.title,
          reason,
          messageId: authMsg.id,
          ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
        });
        const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
        if (idemKey) saveIdempotencyWithHash(this.store, idemScope, idemKey, idemHash, detail);
        return detail;
      }

      this.store.emitChange({
        type: "task.resumed",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "submitted",
        title: task.title,
        messageId: msg.id,
      });
      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      if (idemKey) saveIdempotencyWithHash(this.store, idemScope, idemKey, idemHash, detail);
      return detail;
    });
  }

  // 按待答提问 request_id 路由回复（Issue #154）：仅回答 question 类提问，审批（auth-required）始终由机主通道处理。
  replyPendingRequest(requestId, { fromNode = "owner", body = "", data = {}, attachments = [], actor = null, idempotencyKey = "" } = {}) {
    const cleanReqId = String(requestId || "").trim();
    if (!cleanReqId) throw makeHttpError("缺少 request_id", 400, "missing_request_id");
    const row = this._stmt(`
      SELECT task_id FROM messages
      WHERE kind = 'question' AND json_extract(data_json, '$.request_id') = ?
      ORDER BY id DESC LIMIT 1
    `).get(cleanReqId);
    if (!row?.task_id) {
      throw makeHttpError(`未找到对应的提问请求: ${cleanReqId}`, 404, "request_not_found");
    }
    const task = this.store.getTask(row.task_id);
    if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
    const effectiveActor = actor || (String(fromNode) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(fromNode) });
    if (!actorCanControlTaskAsSender(effectiveActor, task)) {
      throw makeHttpError("仅机主或任务发起方可回复该提问", 403, "forbidden");
    }
    return this.reply(row.task_id, {
      fromNode,
      body,
      data,
      attachments,
      actor,
      requestId: cleanReqId,
      idempotencyKey,
    });
  }

  decideApproval(taskId, { fromNode = "owner", decision, note = "", requestId = "", channel = "console", operator = "" } = {}) {
    const raw = String(decision || "").trim().toLowerCase();
    const normalized = ["approve", "approved", "allow", "yes"].includes(raw)
      ? "approved"
      : ["deny", "denied", "reject", "rejected", "no"].includes(raw)
        ? "rejected"
        : "";
    if (!normalized) {
      throw makeHttpError("decision 必须是 approve 或 deny", 400, "invalid_decision");
    }

    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (task.state !== "auth-required") {
        throw makeHttpError(`当前状态 ${task.state} 无需审批`, 409, "invalid_state");
      }

      const msgs = this.store.listMessages(task.id);
      const lastAuthReq = [...msgs].reverse().find((m) => m.kind === "auth_request");
      const latestReqId = String(lastAuthReq?.data?.request_id || "default");
      // 外部渠道（链接、飞书卡片）可能拿着旧请求来点：只认最新一条审批请求，避免放行过期请求。
      if (requestId && String(requestId) !== latestReqId) {
        throw makeHttpError("该审批请求已过期，请处理最新的审批", 409, "stale_request");
      }
      const finalReqId = latestReqId;

      const now = Date.now();
      const seq = this.store.nextSeq();
      const nextState = normalized === "approved" ? "submitted" : "rejected";
      const ag = this.store.getAgent(task.to_agent_id);

      if (normalized === "approved") {
        this._stmt(`
          UPDATE tasks
          SET state = 'submitted', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, claim_token = NULL, updated_at = ?, changed_seq = ?
          WHERE id = ?
        `).run(now, seq, task.id);
      } else {
        this._stmt(`
          UPDATE tasks
          SET state = 'rejected', error_message = ?, lease_until = NULL, claim_token = NULL, completed_at = ?, updated_at = ?, changed_seq = ?
          WHERE id = ?
        `).run(String(note || "机主拒绝审批"), now, now, seq, task.id);
      }

      const lockedFromNode =
        normalized === "rejected" && fromNode === APPROVAL_TIMEOUT_ACTOR
          ? "hub-approval-timeout"
          : "owner";

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        // 强制锁定 from_node="owner"（仅内部审批超时拒绝记 hub-approval-timeout），与执行端 isTaskApproved 契约一致。
        from_node: lockedFromNode,
        kind: "auth_decision",
        body: note ? String(note) : normalized,
        data: {
          request_id: finalReqId,
          decision: normalized,
          note: String(note || ""),
          channel: String(channel || "console"),
          ...(operator ? { operator: String(operator) } : {}),
        },
        signature: null,
        created_at: now,
      });

      this.store.emitChange({
        type: normalized === "approved" ? "task.resumed" : "task.rejected",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: nextState,
        title: task.title,
        messageId: msg.id,
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
      });

      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      if (normalized === "rejected") {
        this._emitTaskTransitionInTx("task.rejected", detail, { now });
      }
      return detail;
    });
  }

  cancel(taskId, { fromNode = "owner", reason = "" } = {}) {
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (TERMINAL_STATES.has(task.state)) {
        throw makeHttpError(`终态任务 (${task.state}) 不可取消`, 409, "terminal_task");
      }
      const now = Date.now();
      const seq = this.store.nextSeq();
      const ag = this.store.getAgent(task.to_agent_id);

      const rawGuardRow = this._readRawTaskGuardRow(task.id);
      const keepReplayGuard =
        task.state === "working" &&
        isReplayGuardArmedForClaim(rawGuardRow?.progress_json, rawGuardRow?.claim_token);
      const cleanedCancelProgress = task.progress && typeof task.progress === "object" ? { ...task.progress } : {};
      this._finalizeUnconfirmedPendingSteersInTx(task, cleanedCancelProgress, {
        body: STEER_TERMINAL_UNCONFIRMED_BODY,
        targetState: "canceled",
      });
      delete cleanedCancelProgress.pending_steers;
      delete cleanedCancelProgress.pending_instructions;
      const persistedCancelProgress = keepReplayGuard
        ? preserveRawReplayGuard(rawGuardRow?.progress_json, cleanedCancelProgress)
        : cleanedCancelProgress;
      this._stmt(`
        UPDATE tasks
        SET state = 'canceled', error_message = ?, progress_json = ?, lease_until = NULL, claim_token = NULL, completed_at = ?, updated_at = ?, changed_seq = ?
        WHERE id = ?
      `).run(String(reason || "canceled"), JSON.stringify(persistedCancelProgress), now, now, seq, task.id);

      const msg = this.store.appendMessage({
        task_id: task.id,
        context_id: task.context_id,
        from_node: String(fromNode),
        kind: "cancel",
        body: String(reason || "已取消"),
        created_at: now,
      });

      this.store.emitChange({
        type: "task.canceled",
        seq,
        taskId: task.id,
        contextId: task.context_id,
        runId: task.run_id ?? null,
        ...(task.schedule_id ? { scheduleId: task.schedule_id } : {}),
        fromNode: task.from_node,
        agentId: task.to_agent_id,
        deviceId: ag?.device_id ?? null,
        state: "canceled",
        title: task.title,
        canceledBy: String(fromNode),
        ...(isCoordinatorSubtask(task) ? { coordinatorSubtask: true } : {}),
        messageId: msg.id,
      });
      const detail = this.getTaskDetail(task.id, { includeContextHistory: false });
      this._emitTaskTransitionInTx("task.canceled", detail, { now });
      return detail;
    });
  }

  // 原子取消整条协作记录下全部未结束的协作链、多步流程与直派/扇出任务。
  // 与 deleteThread 严格分离语义：cancelThread 负责终止未结束任务并保留记录进入终态，deleteThread 仅清理已结束历史。
  cancelThread(contextId, { fromNode = "owner", reason = "", actor = null, workflowService = null } = {}) {
    const cid = String(contextId || "").trim();
    if (!cid) throw makeHttpError("缺少 context_id", 400, "missing_context_id");
    const effectiveActor = actor || (String(fromNode) === "owner" ? { kind: "owner", id: "owner" } : { kind: "agent", id: String(fromNode) });
    if (effectiveActor.kind !== "owner" && effectiveActor.kind !== "agent" && effectiveActor.kind !== "controller") {
      throw makeHttpError("无权取消该协作记录", 403, "forbidden");
    }
    const cleanReason = String(reason || "").trim() || "canceled";
    const opFrom = String(fromNode || (effectiveActor.kind === "owner" ? "owner" : effectiveActor.id));

    return this.store.transaction(() => {
      const taskCountRow = this._stmt("SELECT COUNT(*) AS cnt FROM tasks WHERE context_id = ?").get(cid);
      const wfRuns = typeof this.store.listWorkflowRunsByContext === "function"
        ? this.store.listWorkflowRunsByContext(cid)
        : [];
      if (Number(taskCountRow?.cnt || 0) === 0 && wfRuns.length === 0) {
        throw makeHttpError("Thread 不存在", 404, "thread_not_found");
      }

      const activeCoordRows = this._stmt(`
        SELECT id, from_node FROM tasks
        WHERE context_id = ?
          AND source = 'coordinator'
          AND json_extract(params_json, '$.coordinator.enabled') = 1
          AND json_extract(params_json, '$.coordinator._origin') = ?
          AND json_extract(params_json, '$.coordinator.round') = 1
          AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
        ORDER BY created_at ASC, rowid ASC
      `).all(cid, COORDINATOR_ORIGIN);

      const activeWfRuns = wfRuns.filter((r) =>
        ["running", "waiting_confirm", "paused_error"].includes(r.status)
      );
      const activeTasks = this._stmt(`
        SELECT id, from_node, state, run_id, source, params_json FROM tasks
        WHERE context_id = ?
          AND state IN ('submitted', 'working', 'input-required', 'auth-required')
        ORDER BY created_at ASC, rowid ASC
      `).all(cid);

      if (activeCoordRows.length === 0 && activeWfRuns.length === 0 && activeTasks.length === 0) {
        throw makeHttpError("该协作记录已结束，无需取消", 409, "terminal_thread");
      }

      if (activeWfRuns.length > 0 && (!workflowService || typeof workflowService.cancelRun !== "function")) {
        throw makeHttpError("WorkflowService 未就绪，无法终止关联协作流程", 500, "no_workflow_service");
      }

      // 严格权限判定：非机主须拥有该线程内全部待取消顶层对象（协作链/协作流/独立任务）的发起方控制权，绝不越权或半截取消。
      if (effectiveActor.kind !== "owner") {
        const activeCoordIds = new Set(activeCoordRows.map((r) => String(r.id)));
        const activeWfIds = new Set(activeWfRuns.map((r) => String(r.id)));
        const ownsAllCoords = activeCoordRows.every((r) => r.from_node === effectiveActor.id);
        const ownsAllWfs = activeWfRuns.every((r) => r.from_node === effectiveActor.id);
        const ownsAllStandaloneTasks = activeTasks.every((t) => {
          if (t.run_id && activeWfIds.has(String(t.run_id))) return true;
          if (activeCoordIds.size > 0 && (COORDINATOR_ROUND_SOURCES.has(t.source) || t.source === COORDINATOR_SUBTASK_SOURCE)) {
            try {
              const p = JSON.parse(t.params_json || "{}");
              const rootId = String(p?.coordinator?.root_task_id || p?._coord_subtask?.root_task_id || t.id);
              if (activeCoordIds.has(rootId)) return true;
            } catch {}
          }
          return actorCanControlTaskAsSender(effectiveActor, t);
        });
        if (!ownsAllCoords || !ownsAllWfs || !ownsAllStandaloneTasks) {
          throw makeHttpError("仅机主或该协作记录全部在途任务的发起方可取消", 403, "forbidden");
        }
      }

      const canceledTaskIdSet = new Set();
      const stoppedCoordinatorIds = [];
      const canceledWorkflowIds = [];

      // 先停协作链与多步流程，再回收剩余独立任务，避免单点取消先触发下一轮唤醒或将流程误标 paused_error。
      for (const cr of activeCoordRows) {
        const stopRes = this.coordinatorService.stopCoordinator(cid, {
          rootTaskId: cr.id,
          fromNode: opFrom,
          reason: cleanReason,
          actor: effectiveActor,
        });
        stoppedCoordinatorIds.push(cr.id);
        for (const tid of stopRes?.canceled_task_ids || []) canceledTaskIdSet.add(tid);
      }

      for (const run of activeWfRuns) {
        const wfRes = workflowService.cancelRun(run.id, {
          fromNode: opFrom,
          reason: cleanReason,
        });
        canceledWorkflowIds.push(run.id);
        for (const tid of wfRes?.canceled_task_ids || []) canceledTaskIdSet.add(tid);
      }

      const remainingRows = this._stmt(`
        SELECT id FROM tasks
        WHERE context_id = ?
          AND state IN ('submitted', 'working', 'input-required', 'auth-required')
        ORDER BY created_at ASC, rowid ASC
      `).all(cid);
      if (remainingRows.length > 0) {
        const { canceledIds } = cascadeCancelTasks(
          this,
          remainingRows.map((r) => r.id),
          { fromNode: opFrom, reason: cleanReason }
        );
        for (const tid of canceledIds) canceledTaskIdSet.add(tid);
      }

      const canceledTaskIds = [...canceledTaskIdSet];
      return {
        ok: true,
        context_id: cid,
        canceled_task_ids: canceledTaskIds,
        canceled_count: canceledTaskIds.length,
        canceled_workflow_ids: canceledWorkflowIds,
        stopped_coordinator_ids: stoppedCoordinatorIds,
      };
    });
  }

  // ---- 机主处置闭环：消红（已处理）、一键重试与终态清理（不破坏 A2A 八态协议） ----

  resolveTask(taskId, { now = Date.now() } = {}) {
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!FAILED_STATES.has(task.state)) {
        throw makeHttpError(`当前状态 ${task.state} 无需消红（仅失败或已拒绝任务可标为已处理）`, 409, "invalid_state");
      }
      if (task.resolved_at) {
        return { task, already_resolved: true };
      }
      this._stmt("UPDATE tasks SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL")
        .run(now, task.id);
      // 属于协作流或负责人异步协作的定时任务由各自引擎统一收口写入状态，避免子任务完成中途抢写
      if (task.schedule_id && !task.run_id && !isCoordinatorTask(task) && !isCoordinatorSubtask(task)) {
        this._stmt(`
          UPDATE schedules
          SET last_outcome = NULL, updated_at = ?
          WHERE id = ? AND last_task_id = ? AND last_outcome = 'failed'
        `).run(now, task.schedule_id, task.id);
      }
      // 仅通知 Web 控制台刷新，不改任务 changed_seq，不惊动 Agent / Webhook / Leader 水位
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "task.resolved",
        seq,
        taskId: task.id,
        contextId: task.context_id,
      });
      return { task: this.store.getTask(task.id), already_resolved: false };
    });
  }

  resolveAllFailed({ contextId = null, sinceMs = null, now = Date.now() } = {}) {
    return this.store.transaction(() => {
      const cid = String(contextId || "").trim();
      const clauses = ["state IN ('failed', 'rejected')", "resolved_at IS NULL"];
      const args = [];
      if (cid) {
        clauses.push("context_id = ?");
        args.push(cid);
      }
      const safeSince =
        sinceMs !== null && sinceMs !== undefined && sinceMs !== "" && Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0
          ? Math.trunc(Number(sinceMs))
          : null;
      if (safeSince !== null) {
        clauses.push("updated_at >= ?");
        args.push(safeSince);
      }
      const where = clauses.join(" AND ");
      const matchedRows = this._stmt(`SELECT id FROM tasks WHERE ${where}`).all(...args);
      const matchedIds = matchedRows.map((r) => String(r.id));
      if (!matchedIds.length) {
        return { resolved_count: 0 };
      }

      const placeholders = matchedIds.map(() => "?").join(",");
      const res = this._stmtForIn(`UPDATE tasks SET resolved_at = ? WHERE id IN (${placeholders})`, matchedIds.length)
        .run(now, ...matchedIds);
      const resolvedCount = Number(res.changes || 0);
      if (resolvedCount > 0) {
        // 仅清理 last_task_id 落入本次消红集合的定时条目，避免跨线程/跨时间窗误清无关定时状态
        this._stmtForIn(`
          UPDATE schedules
          SET last_outcome = NULL, updated_at = ?
          WHERE last_outcome = 'failed' AND last_task_id IN (${placeholders})
        `, matchedIds.length).run(now, ...matchedIds);
        const seq = this.store.nextSeq();
        this.store.emitChange({
          type: "task.resolved",
          seq,
          ...(cid ? { contextId: cid } : {}),
        });
      }
      return { resolved_count: resolvedCount };
    });
  }

  retryTask(taskId, {
    fromNode = "owner",
    actor = null,
    inputText = undefined,
    to = undefined,
    model = undefined,
    thinkingLevel = undefined,
    thinking_level = undefined,
    workspace = undefined,
    confirmReplay = false,
    now = Date.now(),
  } = {}) {
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (isCoordinatorTask(task) || isCoordinatorSubtask(task)) {
        throw makeHttpError(
          isCoordinatorSubtask(task)
            ? "该任务属于负责人异步协作子任务，不可单独重试；负责人会在汇总后自动决策是否重派，或可重新发起协作"
            : "该任务属于负责人异步协作轮次，不可单点重试，请重新发起协作或停止当前协作",
          409,
          "obsolete_coordinator_task"
        );
      }
      const isEmptyCompleted = task.state === "completed" && evaluateReceiptQuality(task) === "empty";
      if (!RETRYABLE_TERMINAL_STATES.has(task.state) && !isEmptyCompleted) {
        throw makeHttpError(`当前状态 ${task.state} 不可重试（仅失败、已拒绝、已取消或空回执任务可重试）`, 409, "invalid_state");
      }
      const rawRetryGuardRow = this._readRawTaskGuardRow(task.id);
      const wasReplayGuarded =
        Boolean(task.receipt?.meta?.replay_guarded === true && task.receipt?.meta?.may_have_executed === true) ||
        Boolean(extractRawReplayGuard(rawRetryGuardRow?.progress_json));
      if (wasReplayGuarded && confirmReplay !== true) {
        throw makeHttpError(
          "连接中断，原任务可能已执行。请先核对结果，确认后传入 confirm_replay=true 再人工重试（将创建新一轮任务）",
          409,
          "replay_confirmation_required"
        );
      }
      let effectiveRunId = task.run_id || null;
      let effectiveStepIndex = task.step_index ?? null;
      if (task.run_id && typeof this.store.getWorkflowRun === "function") {
        const run = this.store.getWorkflowRun(task.run_id);
        if (run) {
          const isDag = Array.isArray(run.steps) && run.steps.some((s) => Array.isArray(s?.depends_on));
          const stepIdx = isDag ? Number(task.step_index) : Number(run.current_step_index ?? 0);
          const curTaskIds = run.step_states?.[stepIdx]?.task_ids || [];
          const isCurrentStepTask =
            run.status === "paused_error" &&
            Number(task.step_index) === stepIdx &&
            (!isDag || run.step_states?.[stepIdx]?.status === "paused_error") &&
            Array.isArray(curTaskIds) &&
            curTaskIds.includes(task.id);
          if (!isCurrentStepTask) {
            throw makeHttpError(
              "该任务属于多步协作的旧轮次或非当前暂停步骤，请在协作横幅中使用「提出修改意见」或「重试失败项」",
              409,
              "obsolete_workflow_task"
            );
          }
        } else {
          // 若原归属的协作流程已被删除，重派时剥离悬空 run_id/step_index，按独立任务重新执行
          effectiveRunId = null;
          effectiveStepIndex = null;
        }
      }
      // 原任务附带的临时中转文件若已过期则剔除并记录，调用方据此向机主明确提示，不静默丢失
      const validAttachments = [];
      const droppedAttachmentNames = [];
      for (const att of Array.isArray(task.attachments) ? task.attachments : []) {
        const fid = extractHubFileId(att);
        if (!fid) {
          validAttachments.push(att);
          continue;
        }
        if (this.store.getFileMeta(fid, now)) {
          validAttachments.push(att);
        } else {
          const name = typeof att === "object" && att?.name ? String(att.name) : fid;
          droppedAttachmentNames.push(name);
        }
      }

      // 机主手动重试视为机主接管重派（fromNode 默认 owner，不冒充原 Leader 发起）；
      // 若原任务归属定时条目，保留 schedule_id 关联但不修改跑批时钟（touchScheduleRunAt=false）。
      const hasThinkingOverride = thinkingLevel !== undefined || thinking_level !== undefined;
      const effectiveThinking = hasThinkingOverride
        ? (thinkingLevel !== undefined ? thinkingLevel : thinking_level)
        : (task.thinking_level || "");
      const dispatched = this.dispatchTasks({
        fromNode,
        to: to || task.to_agent_id,
        title: task.title,
        inputText: inputText !== undefined ? String(inputText) : task.input_text,
        params: stripUntrustedCoordinatorParams(task.params),
        attachments: validAttachments,
        actor,
        model: model !== undefined ? (model === null ? "" : model) : task.model,
        thinkingLevel: effectiveThinking,
        workspace: workspace !== undefined ? (workspace === null ? "" : workspace) : (task.workspace || ""),
        priority: task.priority,
        contextId: task.context_id,
        parentTaskId: task.id,
        runId: effectiveRunId,
        stepIndex: effectiveStepIndex,
        source: task.source || "direct",
        scheduleId: task.schedule_id || null,
        isEdgeScheduleTrigger: Boolean(
          task.schedule_id &&
            !isHubScheduleTask(task) &&
            (task.source === "edge_cron" || Number(task.params?._edge_schedule) === 1 || task.source === "manual")
        ),
        touchScheduleRunAt: false,
        timeoutSec: task.timeout_sec,
        maxRetries: task.max_retries,
      });

      if (FAILED_STATES.has(task.state) && !task.resolved_at) {
        this._stmt("UPDATE tasks SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL")
          .run(now, task.id);
        // 属于协作流的定时任务由 WorkflowService._syncScheduleActivity 统一收口写入状态
        if (task.schedule_id && !task.run_id) {
          this._stmt(`
            UPDATE schedules
            SET last_outcome = NULL, updated_at = ?
            WHERE id = ? AND last_task_id = ? AND last_outcome = 'failed'
          `).run(now, task.schedule_id, task.id);
        }
      }

      if (dispatched.tasks[0]) {
        const retriedNewTask = dispatched.tasks[0];
        this._emitTaskTransitionInTx("task.retried", { oldTask: task, newTask: retriedNewTask }, { now });
      }

      return {
        task: dispatched.tasks[0] || null,
        tasks: dispatched.tasks,
        context_id: dispatched.context_id,
        retried_from: task.id,
        dropped_attachments: droppedAttachmentNames.length,
        dropped_attachment_names: droppedAttachmentNames,
      };
    });
  }

  deleteTask(taskId) {
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw makeHttpError("任务不存在", 404, "task_not_found");
      if (!TERMINAL_STATES.has(task.state)) {
        throw makeHttpError(`进行中或待处理的任务 (${task.state}) 不可删除，请先取消`, 409, "active_task_forbidden");
      }
      this.coordinatorService.assertTaskDeletableInTx(task);
      const now = Date.now();
      this._stmt(`
        UPDATE schedules
        SET last_task_id = NULL,
            last_outcome = CASE WHEN last_outcome = 'failed' THEN NULL ELSE last_outcome END,
            updated_at = ?
        WHERE last_task_id = ?
      `).run(now, task.id);
      this._stmt("DELETE FROM tasks WHERE id = ?").run(task.id);

      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "task.deleted",
        seq,
        taskId: task.id,
        contextId: task.context_id,
      });
      return { deleted: true, task_id: task.id, context_id: task.context_id };
    });
  }

  deleteThread(contextId) {
    const cid = String(contextId || "").trim();
    if (!cid) throw makeHttpError("缺少 context_id", 400, "missing_context_id");
    return this.store.transaction(() => {
      const rows = this._stmt("SELECT id, state FROM tasks WHERE context_id = ?").all(cid);
      if (!rows.length) throw makeHttpError("Thread 不存在", 404, "thread_not_found");
      const active = rows.find((r) => !TERMINAL_STATES.has(r.state));
      if (active) {
        throw makeHttpError(`该记录仍有未结束的任务 (${active.state})，请先取消后再删除`, 409, "active_thread_forbidden");
      }
      const activeRun = this.store.listWorkflowRunsByContext(cid).find((r) =>
        ["running", "waiting_confirm", "paused_error"].includes(r.status)
      );
      if (activeRun) {
        throw makeHttpError("该记录关联的协作流程尚未结束，请先终止或完成后再删除", 409, "active_workflow_forbidden");
      }
      const activeCoord = this._stmt(`
        SELECT id FROM tasks
        WHERE context_id = ?
          AND source = 'coordinator'
          AND json_extract(params_json, '$.coordinator.enabled') = 1
          AND json_extract(params_json, '$.coordinator._origin') = ?
          AND json_extract(params_json, '$.coordinator.round') = 1
          AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
        LIMIT 1
      `).get(cid, COORDINATOR_ORIGIN);
      if (activeCoord) {
        throw makeHttpError("该记录关联的负责人异步协作尚未结束，请先停止协作后再删除", 409, "active_coordinator_forbidden");
      }
      const now = Date.now();
      this._stmt(`
        UPDATE schedules
        SET last_task_id = NULL,
            last_outcome = CASE WHEN last_outcome = 'failed' THEN NULL ELSE last_outcome END,
            updated_at = ?
        WHERE last_task_id IN (SELECT id FROM tasks WHERE context_id = ?)
      `).run(now, cid);
      this._stmt("UPDATE schedules SET pinned_context_id = NULL, updated_at = ? WHERE pinned_context_id = ?").run(now, cid);
      this.store.deleteWorkflowRunsByContext(cid);
      this._stmt("DELETE FROM tasks WHERE context_id = ?").run(cid);

      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "thread.deleted",
        seq,
        contextId: cid,
      });
      return { deleted: true, context_id: cid, deleted_tasks: rows.length };
    });
  }

  // 有明确租约的任务只看租约：慢速 Agent（如邮件驱动）无法频繁心跳，不能被 updated_at 兜底误回收后重复派发；
  // 仅无租约的 working 任务才用 STALE_MIN 兜底。
  reclaimStale(now = Date.now()) {
    const staleCutoff = now - STALE_MIN * 60_000;
    const staleRows = this._stmt(`
      SELECT * FROM tasks
      WHERE state = 'working' AND (
        (lease_until IS NOT NULL AND lease_until < ?)
        OR (lease_until IS NULL AND updated_at < ?)
      )
    `).all(now, staleCutoff);

    const reclaimed = [];
    for (const row of staleRows) {
      try {
        const updated = this.store.transaction(() => {
          // 事务内二次核对当前状态、租约是否仍过期及认领时间，防止扫描间隙刚续租或重认领被误杀
          const cur = this.store.getTask(row.id);
          if (!cur || cur.state !== "working") return null;
          const isExpired =
            cur.lease_until !== null && cur.lease_until !== undefined
              ? Number(cur.lease_until) < now
              : Number(cur.updated_at) < staleCutoff;
          if (!isExpired) return null;
          if ((cur.claimed_at ?? null) !== (row.claimed_at ?? null)) return null;
          const rawCurGuardRow = this._readRawTaskGuardRow(row.id);
          const curClaimToken = rawCurGuardRow?.claim_token ?? null;
          if ((curClaimToken ?? null) !== (row.claim_token ?? null)) return null;
          const replayGuarded = isReplayGuardArmedForClaim(rawCurGuardRow?.progress_json, curClaimToken);

          // Issue #157：结构化回执校验失败且租约已过期时，严禁重入队重跑业务（防重复副作用），也绝不停在 working 僵死，
          // 直接以 retryable=false 推进到明确终态 failed 并唤醒下游编排器/通知发起方。
          if (cur.progress?.receipt_schema_validation?.status === "failed") {
            const schemaErrors = Array.isArray(cur.progress.receipt_schema_validation.errors)
              ? cur.progress.receipt_schema_validation.errors
              : [];
            const detailMsg = schemaErrors.length ? schemaErrors.join("; ") : "回执结构校验未通过且租约已过期";
            return this.fail(cur.id, {
              actorId: STALE_REAPER_ACTOR,
              error: `receipt_schema_violation_lease_expired: ${detailMsg}`.slice(0, 2000),
              retryable: false,
              data: {
                reason: "receipt_schema_violation_lease_expired",
                schema_errors: schemaErrors,
                ...(replayGuarded
                  ? {
                      replay_guarded: true,
                      may_have_executed: true,
                      recovery_checkpoint: {
                        version: 1,
                        task_id: cur.id,
                        reason: "receipt_schema_violation_lease_expired",
                        captured_at: now,
                        last_stage: cur.progress?.stage || "",
                        last_detail: cur.progress?.detail || "",
                        side_effects_unconfirmed: true,
                        may_have_executed: true,
                      },
                    }
                  : {}),
              },
            });
          }

          // Issue #255 PR5：认领轮次级防重放保护已写入时，租约过期严禁自动重入队（即便 max_retries > 0）。
          if (replayGuarded) {
            return this.fail(cur.id, {
              actorId: STALE_REAPER_ACTOR,
              error: REPLAY_GUARD_LEASE_EXPIRED_ERROR,
              retryable: false,
              data: {
                reason: REPLAY_GUARD_LEASE_EXPIRED_REASON,
                replay_guarded: true,
                may_have_executed: true,
                recovery_checkpoint: {
                  version: 1,
                  task_id: cur.id,
                  reason: "lease_expired",
                  captured_at: now,
                  last_stage: cur.progress?.stage || "",
                  last_detail: cur.progress?.detail || "",
                  side_effects_unconfirmed: true,
                  may_have_executed: true,
                },
              },
            });
          }

          const canRetry = Number(cur.retry_count) < Number(cur.max_retries);
          return this.fail(cur.id, {
            actorId: STALE_REAPER_ACTOR,
            error: "task_lease_expired",
            retryable: canRetry,
          });
        });
        if (updated) reclaimed.push(updated);
      } catch (err) {
        // 仅忽略并发状态变化（409），避免单条竞态中断本轮其余任务回收；磁盘或 SQLite 异常仍向外抛出
        if (err?.statusCode !== 409) throw err;
      }
    }
    this.coordinatorService.reconcileExpiredCoordinators(now);
    return reclaimed;
  }

  // 审批挂起超过 timeoutMin 分钟自动拒绝，防止无人处理的任务一直占着线程。timeoutMin<=0 表示关闭。
  expireApprovals(timeoutMin, now = Date.now()) {
    const minutes = Number(timeoutMin);
    if (!Number.isFinite(minutes) || minutes <= 0) return [];
    const cutoff = now - minutes * 60_000;
    const rows = this._stmt(
      "SELECT id FROM tasks WHERE state = 'auth-required' AND updated_at < ?"
    ).all(cutoff);
    const expired = [];
    for (const row of rows) {
      try {
        expired.push(this.decideApproval(row.id, {
          fromNode: APPROVAL_TIMEOUT_ACTOR,
          decision: "deny",
          note: `审批超时（${minutes} 分钟未处理），已自动拒绝`,
          channel: "timeout",
        }));
      } catch {}
    }
    return expired;
  }

  // ---- Leader 增量拉取与 Agent 只读 Check ----

  getLeaderUpdates(
    actorId,
    { sinceSeq = null, advance = false, ackSeq = null, full = false, includeWorking = false } = {}
  ) {
    const actorKey = String(actorId);
    let storedWatermark = this.store.getWatermark(actorKey);
    const hasAck = ackSeq !== null && ackSeq !== undefined && ackSeq !== "";
    if (hasAck) {
      const ackNum = Math.trunc(Number(ackSeq));
      const curSeq = this.store.currentSeq();
      const clampedAck = Number.isFinite(ackNum) ? Math.min(ackNum, curSeq) : 0;
      if (clampedAck > storedWatermark) {
        this.store.setWatermark(actorKey, clampedAck);
        storedWatermark = clampedAck;
      }
    }

    const hasExplicitSince = sinceSeq !== null && sinceSeq !== undefined && sinceSeq !== "";
    const parsedSince = hasExplicitSince ? Number(sinceSeq) : NaN;
    const hasValidSince = hasExplicitSince && Number.isFinite(parsedSince);
    const effectiveSince = hasValidSince ? Math.trunc(parsedSince) : storedWatermark;
    // 显式传入高于当前水位的 since_seq 会跳过中间未读区间，绝不得借 advance 把跳过的回执静默标为已读。
    const skippedUnreadWindow = hasValidSince && effectiveSince > storedWatermark;

    const filterNoise = !includeWorking && !full;
    const filterCoordSubtasks = !full;
    const rows = this._stmt(`
      SELECT * FROM tasks
      WHERE from_node = ? AND changed_seq > ?
      ${filterNoise ? "AND (state NOT IN ('submitted', 'working') OR (state = 'submitted' AND retry_count > 0))" : ""}
      ${filterCoordSubtasks ? "AND NOT (source = 'coordinator_subtask' AND state NOT IN ('input-required', 'auth-required'))" : ""}
      ORDER BY changed_seq ASC
      LIMIT 200
    `).all(actorKey, effectiveSince);

    // 单次批量查询每条任务的最新一条消息，消除逐行 getTask + listMessages 的 N+1 查询
    const latestMsgByTask = new Map();
    if (rows.length > 0) {
      const taskIds = rows.map((r) => r.id);
      const placeholders = taskIds.map(() => "?").join(",");
      const msgRows = this._stmtForIn(`
        SELECT m.* FROM messages m
        INNER JOIN (
          SELECT task_id, MAX(id) AS max_id FROM messages WHERE task_id IN (${placeholders}) GROUP BY task_id
        ) lm ON lm.task_id = m.task_id AND lm.max_id = m.id
      `, taskIds.length).all(...taskIds);
      for (const mr of msgRows) {
        latestMsgByTask.set(mr.task_id, serializeMessage(mr));
      }
    }

    const MAX_COMPACT_RECEIPT_CHARS = 4000;
    let maxSeq = skippedUnreadWindow ? storedWatermark : effectiveSince;
    const updates = rows.map((r) => {
      const task = serializeTask(r);
      if (task.changed_seq > maxSeq) maxSeq = task.changed_seq;
      const latestMsg = latestMsgByTask.get(task.id) || null;
      const receiptQuality = evaluateReceiptQuality(task);
      const deliverables = collectTaskDeliverables(task);
      const failure = presentTaskFailure(task);
      if (full) {
        const hydratedLatest = latestMsg ? hydrateTaskMessages(task, [latestMsg])[0] : null;
        return {
          ...task,
          receipt_quality: receiptQuality,
          ...(failure ? { failure } : {}),
          deliverables,
          latest_message: hydratedLatest,
        };
      }

      // 默认精简回包：去除 Leader 自己写的 input_text 回显与 latest_message 里的双份回执正文拷贝，
      // 保留单份完整回执（仅超 4000 字截断并提示 text_truncated），省 65%+ Token 且不增加二次取详情往返。
      let compactReceipt = null;
      if (task.receipt) {
        const rawText = String(task.receipt.text || "");
        const truncated = rawText.length > MAX_COMPACT_RECEIPT_CHARS;
        const hasData = task.receipt.data && typeof task.receipt.data === "object" && Object.keys(task.receipt.data).length > 0;
        const hasMeta = task.receipt.meta && typeof task.receipt.meta === "object" && Object.keys(task.receipt.meta).length > 0;
        compactReceipt = {
          summary: task.receipt.summary || "",
          text: truncated ? `${rawText.slice(0, MAX_COMPACT_RECEIPT_CHARS)}…` : rawText,
          ...(truncated ? { text_truncated: true, full_text_length: rawText.length } : {}),
          ...(Array.isArray(task.receipt.artifacts) && task.receipt.artifacts.length ? { artifacts: task.receipt.artifacts } : {}),
          ...(Array.isArray(task.receipt.attachments) && task.receipt.attachments.length ? { attachments: task.receipt.attachments } : {}),
          ...(deliverables.length ? { deliverables } : {}),
          ...(hasData ? { data: task.receipt.data } : {}),
          ...(hasMeta ? { meta: task.receipt.meta } : {}),
          ...(task.receipt.usage ? { usage: task.receipt.usage } : {}),
          ...(task.receipt.completed_by ? { completed_by: task.receipt.completed_by } : {}),
        };
      }

      let compactLatest = null;
      if (latestMsg) {
        if (latestMsg.kind === "receipt" && compactReceipt) {
          compactLatest = {
            id: latestMsg.id,
            kind: latestMsg.kind,
            from_node: latestMsg.from_node,
            created_at: latestMsg.created_at,
          };
        } else {
          const rawBody = String(latestMsg.body || "");
          const bodyTruncated = rawBody.length > 1200;
          compactLatest = {
            id: latestMsg.id,
            kind: latestMsg.kind,
            from_node: latestMsg.from_node,
            body: bodyTruncated ? `${rawBody.slice(0, 1200)}…` : rawBody,
            ...(bodyTruncated ? { body_truncated: true, full_body_length: rawBody.length } : {}),
            ...(latestMsg.kind === "question" && latestMsg.data?.request_id
              ? { request_id: latestMsg.data.request_id }
              : {}),
            ...(latestMsg.kind === "question" && latestMsg.data?.choices?.length
              ? { choices: latestMsg.data.choices }
              : {}),
            ...(latestMsg.kind === "question" && latestMsg.data?.options?.length
              ? { options: latestMsg.data.options }
              : {}),
            ...((latestMsg.kind === "question" || latestMsg.kind === "auth_request") && latestMsg.data?.action_summary
              ? { action_summary: latestMsg.data.action_summary }
              : {}),
            ...((latestMsg.kind === "question" || latestMsg.kind === "auth_request") && latestMsg.data?.diff_preview
              ? { diff_preview: latestMsg.data.diff_preview }
              : {}),
            ...(latestMsg.kind === "auth_request"
              ? {
                  request_id: latestMsg.data?.request_id || "",
                  risk_level: latestMsg.data?.risk_level || "high",
                  ...(latestMsg.data?.command_preview ? { command_preview: String(latestMsg.data.command_preview).slice(0, 300) } : {}),
                }
              : {}),
            ...(latestMsg.attachments?.length ? { attachments: latestMsg.attachments } : {}),
            created_at: latestMsg.created_at,
          };
        }
      }

      const hasProgress = task.progress && typeof task.progress === "object" && Object.keys(task.progress).length > 0;
      return {
        id: task.id,
        context_id: task.context_id,
        parent_task_id: task.parent_task_id,
        ...(task.run_id ? { run_id: task.run_id, step_index: task.step_index } : {}),
        from_node: task.from_node,
        to_agent_id: task.to_agent_id,
        title: task.title,
        model: task.model,
        thinking_level: task.thinking_level || "",
        state: task.state,
        receipt_quality: receiptQuality,
        deliverables,
        priority: task.priority,
        source: task.source,
        schedule_id: task.schedule_id,
        ...(Array.isArray(task.attachments) && task.attachments.length ? { attachments: task.attachments } : {}),
        ...(hasProgress ? { progress: task.progress } : {}),
        receipt: compactReceipt,
        ...(failure ? { failure } : {}),
        error_message: task.error_message,
        retry_count: task.retry_count,
        created_at: task.created_at,
        updated_at: task.updated_at,
        completed_at: task.completed_at,
        changed_seq: task.changed_seq,
        latest_message: compactLatest,
      };
    });

    // 线程级一行进度汇总：多节点并发扇出时让 Leader 一眼掌握每条线程整体进度
    const threadsSummary = [];
    const ctxIds = [...new Set(updates.map((u) => u.context_id).filter(Boolean))];
    if (ctxIds.length > 0) {
      const ctxPlaceholders = ctxIds.map(() => "?").join(",");
      const statRows = this._stmtForIn(
        `SELECT context_id, state, COUNT(*) AS cnt FROM tasks WHERE context_id IN (${ctxPlaceholders}) GROUP BY context_id, state`,
        ctxIds.length
      ).all(...ctxIds);
      const byCtx = new Map();
      for (const cid of ctxIds) byCtx.set(cid, { context_id: cid, total: 0, states: {} });
      for (const sr of statRows) {
        const entry = byCtx.get(sr.context_id);
        if (!entry) continue;
        const c = Number(sr.cnt || 0);
        entry.total += c;
        entry.states[sr.state] = c;
      }
      for (const entry of byCtx.values()) {
        const st = entry.states;
        const done = st.completed || 0;
        const parts = [`${done}/${entry.total} 已完成`];
        if (st["input-required"]) parts.push(`${st["input-required"]} 待回复`);
        if (st["auth-required"]) parts.push(`${st["auth-required"]} 待审批`);
        if (st.failed || st.rejected) parts.push(`${(st.failed || 0) + (st.rejected || 0)} 失败`);
        if (st.canceled) parts.push(`${st.canceled} 已取消`);
        if (st.working || st.submitted) parts.push(`${(st.working || 0) + (st.submitted || 0)} 进行中`);
        threadsSummary.push({ ...entry, brief: parts.join("，") });
      }
    }

    // Issue #154：为负责人单独汇总当前挂起中的子任务提问（pending_requests）；
    // 审批类（auth-required）严禁进入 pending_requests，仍归机主专属审批通道。
    const pendingReqRows = this._stmt(`
      SELECT * FROM tasks
      WHERE from_node = ? AND source = 'coordinator_subtask' AND state = 'input-required'
      ORDER BY updated_at ASC
      LIMIT 50
    `).all(actorKey);
    const pendingRequests = [];
    if (pendingReqRows.length > 0) {
      const prTaskIds = pendingReqRows.map((r) => r.id);
      const prPlaceholders = prTaskIds.map(() => "?").join(",");
      const qMsgRows = this._stmtForIn(`
        SELECT m.* FROM messages m
        INNER JOIN (
          SELECT task_id, MAX(id) AS max_id FROM messages
          WHERE kind = 'question' AND task_id IN (${prPlaceholders})
          GROUP BY task_id
        ) lm ON lm.task_id = m.task_id AND lm.max_id = m.id
      `, prTaskIds.length).all(...prTaskIds);
      const qByTask = new Map();
      for (const mr of qMsgRows) qByTask.set(mr.task_id, serializeMessage(mr));
      for (const r of pendingReqRows) {
        const t = serializeTask(r);
        const qm = qByTask.get(t.id);
        pendingRequests.push({
          request_id: String(qm?.data?.request_id || ""),
          task_id: t.id,
          context_id: t.context_id,
          parent_task_id: t.parent_task_id,
          to_agent_id: t.to_agent_id,
          title: t.title,
          prompt: String(qm?.body || ""),
          ...(Array.isArray(qm?.data?.choices) && qm.data.choices.length ? { choices: qm.data.choices } : {}),
          ...(Array.isArray(qm?.data?.options) && qm.data.options.length ? { options: qm.data.options } : {}),
          ...(qm?.data?.action_summary ? { action_summary: qm.data.action_summary } : {}),
          ...(qm?.data?.diff_preview ? { diff_preview: qm.data.diff_preview } : {}),
          created_at: qm?.created_at || t.updated_at,
          updated_at: t.updated_at,
        });
      }
    }

    const latestSeqNow = this.store.currentSeq();
    const clampedAdvance = Number.isFinite(maxSeq) ? Math.min(maxSeq, latestSeqNow) : storedWatermark;
    const shouldAdvance = Boolean(advance && !skippedUnreadWindow && clampedAdvance > storedWatermark);
    if (shouldAdvance) {
      this.store.setWatermark(actorKey, clampedAdvance);
    }

    return {
      actor_id: actorKey,
      since_seq: effectiveSince,
      watermark: shouldAdvance ? Math.max(storedWatermark, clampedAdvance) : storedWatermark,
      next_seq: maxSeq,
      ack_required: (!advance || skippedUnreadWindow) && updates.length > 0,
      updates,
      ...(pendingRequests.length ? { pending_requests: pendingRequests } : {}),
      ...(threadsSummary.length ? { threads_summary: threadsSummary } : {}),
    };
  }

  checkAgentInbox(agentId) {
    const agent = this.store.getAgent(agentId);
    if (!agent) return null;
    const pendingTasks = this.store.listTasks({ to_agent_id: agent.id, state: "submitted", limit: 20 });
    const watermark = this.store.getWatermark(agent.id);
    const leaderUpdatesRow = this._stmt(`
      SELECT COUNT(*) AS cnt FROM tasks
      WHERE from_node = ? AND changed_seq > ?
        AND (state NOT IN ('submitted', 'working') OR (state = 'submitted' AND retry_count > 0))
        AND NOT (source = 'coordinator_subtask' AND state NOT IN ('input-required', 'auth-required'))
    `).get(agent.id, watermark);
    const leaderUpdatesCount = Number(leaderUpdatesRow?.cnt || 0);

    const mutedSchedules = this.store.listMutedScheduleIds(agent.id);

    return {
      ok: true,
      agent_id: agent.id,
      paused: !agent.enabled,
      work: Boolean(agent.enabled && (pendingTasks.length > 0 || leaderUpdatesCount > 0)),
      pending_count: pendingTasks.length,
      leader_updates_count: leaderUpdatesCount,
      watermark,
      muted_schedules: mutedSchedules,
      tasks: agent.enabled
        ? pendingTasks.map((t) => ({
            id: t.id,
            context_id: t.context_id,
            title: t.title,
            from_node: t.from_node,
            priority: t.priority,
            attachments: t.attachments || [],
            attachment_count: (t.attachments || []).length,
            created_at: t.created_at,
          }))
        : [],
    };
  }

  // 按可信来源、同 run/同 (context_id, schedule_id) 兄弟证据与 schedules 定义解析每条任务的调度来源（"event" | "cron" | ""）。
  // 绝不凭标题前缀或无 schedule_id 的 from_node 推断，也绝不把继承自事件触发的 coordinator 子任务或重试误判为 cron。
  // 调用方保证受限 Worker（hideForeignOrigin=true）一律传 allVisibleInMemory=true，仅使用可见兄弟证据，无越权查询。
  _resolveTaskOriginKinds(tasks, { contextIds = null, allVisibleInMemory = false } = {}) {
    const out = new Map();
    if (!Array.isArray(tasks) || tasks.length === 0) return out;

    const scheduleIds = new Set();
    const lookupCtxIds = new Set();
    const runKindFlags = new Map(); // `${ctx}::${runId}` -> { event, cron }
    const ctxSchKindFlags = new Map(); // `${ctx}::${schId}` -> { event, cron }
    const recordFlag = (map, key, kind) => {
      let entry = map.get(key);
      if (!entry) {
        entry = { event: false, cron: false };
        map.set(key, entry);
      }
      if (kind === "event") entry.event = true;
      else if (kind === "cron") entry.cron = true;
    };
    const recordEvidence = (r) => {
      const kind = r.source === "hub_event" || r.from_node === "hub:event" ? "event" : "cron";
      if (r.run_id) recordFlag(runKindFlags, `${r.context_id}::${r.run_id}`, kind);
      if (r.schedule_id) recordFlag(ctxSchKindFlags, `${r.context_id}::${r.schedule_id}`, kind);
    };

    for (const t of tasks) {
      if (!t || !t.id) continue;
      if (t.source === "hub_event") {
        out.set(t.id, "event");
        if (t.schedule_id) recordEvidence(t);
        continue;
      }
      if (t.source === "hub_cron" || t.source === "edge_cron") {
        out.set(t.id, "cron");
        if (t.schedule_id) recordEvidence(t);
        continue;
      }
      if (!t.schedule_id) {
        out.set(t.id, "");
        continue;
      }
      if (t.from_node === "hub:event") {
        out.set(t.id, "event");
        recordEvidence(t);
        continue;
      }
      if (t.from_node === "hub:cron") {
        out.set(t.id, "cron");
        recordEvidence(t);
        continue;
      }
      scheduleIds.add(String(t.schedule_id));
      if (t.context_id) lookupCtxIds.add(String(t.context_id));
    }

    if (scheduleIds.size === 0) return out;

    const scheduleKindMap = new Map();
    const sidArr = [...scheduleIds];
    for (let i = 0; i < sidArr.length; i += 200) {
      const slice = sidArr.slice(i, i + 200);
      const ph = slice.map(() => "?").join(",");
      const rows = this._stmtForIn(
        `SELECT id, driver, task_template_json FROM schedules WHERE id IN (${ph})`,
        slice.length
      ).all(...slice);
      for (const r of rows) {
        if (r.driver === "hub") {
          let isEvent = false;
          try {
            const tpl = JSON.parse(r.task_template_json || "{}");
            isEvent = tpl?.trigger?.type === "event";
          } catch {}
          scheduleKindMap.set(String(r.id), isEvent ? "event" : "cron");
        } else if (r.driver === "edge") {
          scheduleKindMap.set(String(r.id), "cron");
        }
      }
    }

    // 所有可见任务已在内存中时直接复用上方收集的证据，不再重复查询 SQLite 兄弟行
    const ctxArr = Array.isArray(contextIds) && contextIds.length
      ? [...new Set(contextIds.map(String).filter((c) => lookupCtxIds.has(c)))]
      : [...lookupCtxIds];
    if (!allVisibleInMemory && ctxArr.length > 0) {
      for (let ci = 0; ci < ctxArr.length; ci += 100) {
        const ctxSlice = ctxArr.slice(ci, ci + 100);
        const ctxPh = ctxSlice.map(() => "?").join(",");
        for (let si = 0; si < sidArr.length; si += 100) {
          const sidSlice = sidArr.slice(si, si + 100);
          const sidPh = sidSlice.map(() => "?").join(",");
          const rows = this._stmtForIn(
            `SELECT id, context_id, schedule_id, run_id, source, from_node
             FROM tasks
             WHERE context_id IN (${ctxPh})
               AND schedule_id IN (${sidPh})
               AND (source IN ('hub_event', 'hub_cron', 'edge_cron') OR from_node IN ('hub:event', 'hub:cron'))`,
            ctxSlice.length * 1000 + sidSlice.length
          ).all(...ctxSlice, ...sidSlice);
          for (const r of rows) {
            recordEvidence(r);
          }
        }
      }
    }

    const pickUnique = (entry) => {
      if (!entry) return "";
      if (entry.event && !entry.cron) return "event";
      if (entry.cron && !entry.event) return "cron";
      return "";
    };

    for (const t of tasks) {
      if (!t || !t.id || out.has(t.id)) continue;
      let resolved = "";
      if (t.run_id) {
        resolved = pickUnique(runKindFlags.get(`${t.context_id}::${t.run_id}`));
      }
      if (!resolved) {
        resolved = pickUnique(ctxSchKindFlags.get(`${t.context_id}::${t.schedule_id}`));
      }
      if (!resolved) {
        resolved = scheduleKindMap.get(String(t.schedule_id)) || "";
      }
      out.set(t.id, resolved);
    }
    return out;
  }

  // ---- Thread 视角聚合 ----

  listThreadsPage({
    limit = 60,
    agentId = null,
    visibleTo = null,
    hideForeignOrigin = false,
    includeTasks = true,
    state = null,
    cursor = null,
    titleContains = "",
    scheduledFilter = null,
  } = {}) {
    const stateFilter = String(state || "").trim();
    const titleNeedle = String(titleContains || "").trim().toLowerCase();
    const decodedCursor = cursor ? decodeThreadCursor(cursor) : null;
    const safeLimit = Math.min(Math.max(Number(limit || 60), 1), 300);

    // 将游标、标题与定时/关注分池过滤下推到 GROUP BY 之后的 HAVING，避免长链线程按任务行数重复执行关联子查询；
    // 同时对 OR 条件加括号确保与游标条件的优先级准确无误。
    const SCHED_PRED = "((t_s.schedule_id IS NOT NULL AND t_s.schedule_id != '') OR t_s.source IN ('hub_cron', 'edge_cron', 'hub_event'))";
    const safeJsonExtract = (col, jsonPath) =>
      `(CASE WHEN ${col} IS NOT NULL THEN CASE WHEN json_valid(${col}) = 1 THEN CASE WHEN json_type(${col}) = 'object' THEN json_extract(${col}, '${jsonPath}') ELSE NULL END ELSE NULL END ELSE NULL END)`;
    const ctxClauses = [];
    const ctxArgs = [];
    const havingClauses = [];
    const havingArgs = [];
    if (agentId) {
      ctxClauses.push("to_agent_id = ?");
      ctxArgs.push(String(agentId));
    }
    if (visibleTo) {
      ctxClauses.push("(to_agent_id = ? OR from_node = ?)");
      ctxArgs.push(String(visibleTo), String(visibleTo));
    }
    if (stateFilter) {
      ctxClauses.push("state = ?");
      ctxArgs.push(stateFilter);
    }
    if (decodedCursor) {
      havingClauses.push("(MAX(updated_at) < ? OR (MAX(updated_at) = ? AND context_id < ?))");
      havingArgs.push(decodedCursor.u, decodedCursor.u, decodedCursor.c);
    }
    const wantsAttentionFilter =
      scheduledFilter === "manual_attention" ||
      scheduledFilter === "scheduled_attention" ||
      scheduledFilter === "attention";
    let withClause = "";
    if (wantsAttentionFilter) {
      // 先通过状态/部分索引收集需关注的候选 context_id，避免对全库历史任务做 GROUP BY 后再逐组跑 EXISTS。
      withClause = `WITH attention_ctxs AS (
        SELECT context_id FROM tasks WHERE state IN ('submitted', 'working', 'input-required', 'auth-required')
        UNION
        SELECT t_a.context_id FROM tasks t_a
        WHERE t_a.state IN ('failed', 'rejected')
          AND t_a.resolved_at IS NULL
          AND NOT (
            t_a.source = 'coordinator_subtask'
            AND EXISTS (
              SELECT 1 FROM tasks t_ca
              WHERE t_ca.context_id = t_a.context_id
                AND t_ca.source = 'coordinator'
                AND ${safeJsonExtract("t_ca.params_json", "$.coordinator.enabled")} = 1
                AND ${safeJsonExtract("t_ca.params_json", "$.coordinator.round")} = 1
                AND ${safeJsonExtract("t_ca.params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'completed')
            )
          )
        UNION
        SELECT context_id FROM workflow_runs WHERE status IN ('running', 'waiting_confirm', 'paused_error')
        UNION
        SELECT context_id FROM tasks
        WHERE source = 'coordinator'
          AND ${safeJsonExtract("params_json", "$.coordinator.round")} = 1
          AND ${safeJsonExtract("params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks', 'failed')
      ) `;
      ctxClauses.push("context_id IN (SELECT context_id FROM attention_ctxs)");
    }
    if (scheduledFilter === "manual") {
      havingClauses.push(`NOT EXISTS (SELECT 1 FROM tasks t_s WHERE t_s.context_id = tasks.context_id AND ${SCHED_PRED})`);
    } else if (scheduledFilter === "manual_attention") {
      havingClauses.push(`NOT EXISTS (SELECT 1 FROM tasks t_s WHERE t_s.context_id = tasks.context_id AND ${SCHED_PRED})`);
    } else if (scheduledFilter === "scheduled") {
      havingClauses.push(`EXISTS (SELECT 1 FROM tasks t_s WHERE t_s.context_id = tasks.context_id AND ${SCHED_PRED})`);
    } else if (scheduledFilter === "scheduled_attention") {
      havingClauses.push(`EXISTS (SELECT 1 FROM tasks t_s WHERE t_s.context_id = tasks.context_id AND ${SCHED_PRED})`);
    }
    if (titleNeedle) {
      const titlePat = `%${escapeSqlLike(titleNeedle)}%`;
      havingClauses.push(
        "EXISTS (SELECT 1 FROM tasks t0 WHERE t0.context_id = tasks.context_id AND (t0.title LIKE ? ESCAPE '\\' OR t0.context_id LIKE ? ESCAPE '\\'))"
      );
      havingArgs.push(titlePat, titlePat);
    }
    const ctxWhere = ctxClauses.length ? `WHERE ${ctxClauses.join(" AND ")}` : "";
    const havingClause = havingClauses.length ? `HAVING ${havingClauses.join(" AND ")}` : "";
    const ctxLimit = titleNeedle ? Math.min(Math.max(safeLimit * 4, 200), 600) : safeLimit + 1;
    const ctxRows = this._stmt(`
      ${withClause}SELECT context_id, MAX(updated_at) AS max_u
      FROM tasks
      ${ctxWhere}
      GROUP BY context_id
      ${havingClause}
      ORDER BY max_u DESC, context_id DESC
      LIMIT ?
    `).all(...ctxArgs, ...havingArgs, ctxLimit);

    if (!ctxRows.length) {
      return { threads: [], next_cursor: null };
    }

    const hasMoreByCtx = !titleNeedle && ctxRows.length > safeLimit;
    const candidateCtxIds = (titleNeedle ? ctxRows : ctxRows.slice(0, safeLimit)).map((r) => String(r.context_id));
    const ctxPlaceholders = candidateCtxIds.map(() => "?").join(",");
    const taskClauses = [`context_id IN (${ctxPlaceholders})`];
    const taskArgs = [...candidateCtxIds];
    if (agentId) {
      taskClauses.push("to_agent_id = ?");
      taskArgs.push(String(agentId));
    }
    if (visibleTo) {
      taskClauses.push("(to_agent_id = ? OR from_node = ?)");
      taskArgs.push(String(visibleTo), String(visibleTo));
    }
    if (stateFilter) {
      taskClauses.push("state = ?");
      taskArgs.push(stateFilter);
    }
    const includeFullTasks = includeTasks === true;
    const embedTasks = Boolean(includeTasks);
    const summaryCols = !includeFullTasks
      ? `id, context_id, parent_task_id, run_id, step_index, from_node, to_agent_id, title, model, thinking_level, workspace, state, priority, source, schedule_id,
         CASE WHEN attachments_json IS NOT NULL THEN CASE WHEN json_valid(attachments_json) = 1 THEN CASE WHEN json_type(attachments_json) = 'array' THEN json_array_length(attachments_json) ELSE 0 END ELSE 0 END ELSE 0 END AS input_attachment_count,
         CASE WHEN receipt_json IS NOT NULL THEN CASE WHEN json_valid(receipt_json) = 1 THEN CASE WHEN json_type(receipt_json, '$.attachments') = 'array' THEN json_array_length(receipt_json, '$.attachments') ELSE 0 END ELSE 0 END ELSE 0 END AS receipt_attachment_count,
         (receipt_json IS NOT NULL) AS has_receipt,
         CASE WHEN receipt_json IS NOT NULL THEN CASE WHEN json_valid(receipt_json) = 1 THEN json_extract(receipt_json, '$.summary') ELSE NULL END ELSE NULL END AS receipt_summary,
         CASE WHEN receipt_json IS NOT NULL THEN CASE WHEN json_valid(receipt_json) = 1 THEN json_extract(receipt_json, '$.meta.error_class') ELSE NULL END ELSE NULL END AS receipt_error_class,
         CASE WHEN receipt_json IS NOT NULL THEN CASE WHEN json_valid(receipt_json) = 1 THEN json_extract(receipt_json, '$.meta.error_provider') ELSE NULL END ELSE NULL END AS receipt_error_provider,
         CASE WHEN receipt_json IS NOT NULL THEN CASE WHEN json_valid(receipt_json) = 1 THEN json_extract(receipt_json, '$.meta.reset_at') ELSE NULL END ELSE NULL END AS receipt_reset_at,
         error_message, retry_count, max_retries, timeout_sec, claimed_by, claimed_at, lease_until,
         created_at, updated_at, completed_at, resolved_at, changed_seq`
      : "*";
    const taskRows = this._stmtForIn(
      `SELECT ${summaryCols} FROM tasks WHERE ${taskClauses.join(" AND ")} ORDER BY updated_at DESC, created_at DESC`,
      candidateCtxIds.length
    ).all(...taskArgs);

    const tasks = taskRows.map((r) => (includeFullTasks ? serializeTask(r) : serializeTaskSummary(r)));
    const visibleTaskIds = new Set(tasks.map((t) => t.id));
    const allVisibleInMemory = hideForeignOrigin || (!agentId && !visibleTo && !stateFilter);
    const originKinds = this._resolveTaskOriginKinds(tasks, {
      contextIds: candidateCtxIds,
      allVisibleInMemory,
    });

    const groups = new Map();
    const attKeyOf = (att) => {
      if (!att) return "";
      if (typeof att === "string") return att.trim();
      return String(att.id || att.file_id || att.uri || att.url || att.name || "");
    };

    for (const t of tasks) {
      let g = groups.get(t.context_id);
      if (!g) {
        g = {
          context_id: t.context_id,
          title: t.title,
          from_node: t.from_node,
          created_at: t.created_at,
          updated_at: t.updated_at,
          agents: [],
          states: {},
          task_count: 0,
          pending_action_count: 0,
          unresolved_failed_count: 0,
          capacity_blocked_count: 0,
          auth_blocked_count: 0,
          resolved_failed_count: 0,
          is_scheduled: false,
          has_cron: false,
          has_event: false,
          has_manual: false,
          _coordSubtaskUnresolvedFailed: 0,
          _coordSubtaskCapacityBlocked: 0,
          attachment_count: 0,
          _attKeys: new Set(),
          _fallbackAttCount: 0,
          ...(embedTasks ? { tasks: [] } : {}),
        };
        groups.set(t.context_id, g);
      }
      g.task_count += 1;
      const originKind = originKinds.get(t.id) || "";
      if (originKind === "event") {
        g.has_event = true;
        g.is_scheduled = true;
      } else if (originKind === "cron") {
        g.has_cron = true;
        g.is_scheduled = true;
      } else if (t.schedule_id) {
        // 继承了未知或已删除的 schedule_id 时保留调度归属标记，但不误判为定时或手动
        g.is_scheduled = true;
      } else {
        g.has_manual = true;
      }
      // 线程标题取最早的任务，与 getThread 详情一致
      if (t.created_at <= g.created_at && t.title) {
        g.title = t.title;
        g.from_node = t.from_node;
      }
      g.created_at = Math.min(g.created_at, t.created_at);
      if (t.updated_at >= g.updated_at) {
        g.updated_at = t.updated_at;
        if (!g.title) g.title = t.title;
      }
      if (!g.agents.includes(t.to_agent_id)) g.agents.push(t.to_agent_id);
      g.states[t.state] = (g.states[t.state] || 0) + 1;
      if (FAILED_STATES.has(t.state)) {
        if (t.resolved_at) g.resolved_failed_count += 1;
        else {
          g.unresolved_failed_count += 1;
          const errClass = String(t.receipt?.meta?.error_class || "").trim().toLowerCase();
          const isCapBlocked = errClass === "quota_exhausted" || errClass === "rate_limited";
          if (isCapBlocked) g.capacity_blocked_count += 1;
          else if (errClass === "auth_expired") g.auth_blocked_count += 1;
          if (t.source === COORDINATOR_SUBTASK_SOURCE) {
            g._coordSubtaskUnresolvedFailed += 1;
            if (isCapBlocked) g._coordSubtaskCapacityBlocked += 1;
          }
        }
      }
      if (t.state === "input-required" || t.state === "auth-required") {
        g.pending_action_count += 1;
      }
      if (Array.isArray(t.attachments) || Array.isArray(t.receipt?.attachments)) {
        for (const att of [...(t.attachments || []), ...(t.receipt?.attachments || [])]) {
          const k = attKeyOf(att);
          if (k) g._attKeys.add(k);
        }
      } else if (Number(t.attachment_count || 0) > 0) {
        g._fallbackAttCount += Number(t.attachment_count || 0);
      }
      if (embedTasks) g.tasks.push(t);
    }

    if (groups.size > 0) {
      if (!includeFullTasks) {
        const now = Date.now();
        const linkRows = this._stmtForIn(
          `SELECT fl.task_id, fl.context_id, fl.file_id
           FROM file_links fl
           JOIN files f ON f.id = fl.file_id
           WHERE fl.context_id IN (${ctxPlaceholders}) AND (f.expires_at IS NULL OR f.expires_at > ?)`,
          candidateCtxIds.length
        ).all(...candidateCtxIds, now);
        for (const row of linkRows) {
          if (!visibleTaskIds.has(row.task_id)) continue;
          const g = groups.get(row.context_id);
          if (g && row.file_id) g._attKeys.add(String(row.file_id));
        }
      }
      const answerRows = this._stmtForIn(
        `SELECT task_id, context_id, attachments_json FROM messages WHERE context_id IN (${ctxPlaceholders}) AND kind = 'answer' AND attachments_json != '[]'`,
        candidateCtxIds.length
      ).all(...candidateCtxIds);
      for (const row of answerRows) {
        if (!visibleTaskIds.has(row.task_id)) continue;
        const g = groups.get(row.context_id);
        if (!g) continue;
        try {
          const atts = JSON.parse(row.attachments_json || "[]");
          for (const att of Array.isArray(atts) ? atts : []) {
            const k = attKeyOf(att);
            if (k) g._attKeys.add(k);
          }
        } catch {}
      }
    }

    // visibleTo / state 先滤掉了部分任务。线程级 from_node 与 title 仍取该 context 最早一条，
    // 不能取过滤后子集的最早一条，否则接力进别人线程后 scope=mine 会把发起人算成自己。
    // 对无全局读取权限的普通 Worker（hideForeignOrigin=true）不回填不可见首任务的标题与发起人，防越权泄露。
    if ((visibleTo || stateFilter) && !hideForeignOrigin && groups.size > 0) {
      const ids = [...groups.keys()];
      const placeholders = ids.map(() => "?").join(",");
      const originRows = this._stmtForIn(`
        SELECT context_id, from_node, title
        FROM (
          SELECT context_id, from_node, title,
                 ROW_NUMBER() OVER (PARTITION BY context_id ORDER BY created_at ASC, id ASC) AS rn
          FROM tasks
          WHERE context_id IN (${placeholders})
        )
        WHERE rn = 1
      `, ids.length).all(...ids);
      for (const row of originRows) {
        const g = groups.get(row.context_id);
        if (g) {
          g.from_node = row.from_node || "";
          if (row.title) g.title = row.title;
        }
      }
    }

    const wfByCtx = new Map();
    if (groups.size > 0 && typeof this.store.listWorkflowRunsForContexts === "function") {
      const wfRuns = this.store.listWorkflowRunsForContexts([...groups.keys()]);
      for (const r of wfRuns) {
        if (hideForeignOrigin && visibleTo && r.from_node !== String(visibleTo)) continue;
        if (!wfByCtx.has(r.context_id)) {
          wfByCtx.set(r.context_id, {
            id: r.id,
            status: r.status,
            playbook_id: r.playbook_id ?? null,
            playbook_name: r.playbook_name || "",
            current_step_index: r.current_step_index,
            is_dag: r.is_dag,
            total_steps: r.total_steps,
            current_step_name: r.current_step_name,
          });
        }
      }
    }

    const coordByCtx = new Map();
    if (groups.size > 0) {
      const ctxIds = [...groups.keys()];
      const placeholders = ctxIds.map(() => "?").join(",");
      const coordRows = this._stmtForIn(`
        SELECT id, context_id, from_node, to_agent_id, params_json, created_at
        FROM tasks
        WHERE context_id IN (${placeholders})
          AND source = 'coordinator'
          AND ${safeJsonExtract("params_json", "$.coordinator.enabled")} = 1
          AND ${safeJsonExtract("params_json", "$.coordinator._origin")} = ?
          AND ${safeJsonExtract("params_json", "$.coordinator.round")} = 1
        ORDER BY
          CASE WHEN ${safeJsonExtract("params_json", "$.coordinator.status")} IN ('running', 'waiting_subtasks') THEN 0 ELSE 1 END ASC,
          created_at DESC,
          rowid DESC
      `, ctxIds.length).all(...ctxIds, COORDINATOR_ORIGIN);
      for (const r of coordRows) {
        if (hideForeignOrigin && visibleTo && r.to_agent_id !== String(visibleTo) && r.from_node !== String(visibleTo)) continue;
        if (coordByCtx.has(r.context_id)) continue;
        try {
          const p = JSON.parse(r.params_json || "{}");
          const c = p?.coordinator;
          if (c?.enabled) {
            coordByCtx.set(r.context_id, {
              root_task_id: r.id,
              agent_id: r.to_agent_id,
              status: c.status || "running",
              current_round: Number(c.current_round || 1),
              max_rounds: Number(c.max_rounds || 8),
              total_subtasks: Number(c.total_subtasks || 0),
            });
          }
        } catch {}
      }
    }

    let list = [...groups.values()]
      .map((g) => {
        const attachment_count = g._attKeys.size > 0 ? g._attKeys.size : g._fallbackAttCount;
        const absorbedCoordCap = g._coordSubtaskCapacityBlocked || 0;
        const coordSubtaskFailed = Math.max(
          0,
          (g._coordSubtaskUnresolvedFailed || 0) - absorbedCoordCap
        );
        const is_cron = Boolean(g.has_cron);
        const is_event = Boolean(g.has_event);
        const has_manual = Boolean(g.has_manual);
        delete g._attKeys;
        delete g._fallbackAttCount;
        delete g._coordSubtaskUnresolvedFailed;
        delete g._coordSubtaskCapacityBlocked;
        delete g.has_cron;
        delete g.has_event;
        delete g.has_manual;
        const workflow = wfByCtx.get(g.context_id) || null;
        const coordinator = coordByCtx.get(g.context_id) || null;
        // 负责人仍在协调或已成功收口时，已被其吸收的子任务失败与容量阻塞均不计入线程级待关注提示。
        const coordAbsorbsSubtaskFail = Boolean(
          coordinator && (coordinator.status === "running" || coordinator.status === "waiting_subtasks" || coordinator.status === "completed")
        );
        const rawCapacityBlockedCount = Number(g.capacity_blocked_count || 0);
        const capacity_blocked_count = Math.max(
          0,
          rawCapacityBlockedCount - (coordAbsorbsSubtaskFail ? absorbedCoordCap : 0)
        );
        const needs_attention_fail_count = Math.max(
          0,
          Number(g.unresolved_failed_count || 0) -
            rawCapacityBlockedCount -
            (coordAbsorbsSubtaskFail ? coordSubtaskFailed : 0)
        );
        return {
          ...g,
          is_cron,
          is_event,
          has_manual,
          capacity_blocked_count,
          needs_attention_fail_count,
          attachment_count,
          ...(workflow ? { workflow } : {}),
          ...(coordinator ? { coordinator } : {}),
        };
      })
      .sort((a, b) => {
        const diff = Number(b.updated_at || 0) - Number(a.updated_at || 0);
        if (diff !== 0) return diff;
        return a.context_id < b.context_id ? 1 : a.context_id > b.context_id ? -1 : 0;
      });

    if (titleNeedle) {
      list = list.filter((g) => String(g.title || g.context_id || "").toLowerCase().includes(titleNeedle));
    }
    if (decodedCursor) {
      list = list.filter((g) => {
        const u = Number(g.updated_at || 0);
        if (u < decodedCursor.u) return true;
        if (u === decodedCursor.u && g.context_id < decodedCursor.c) return true;
        return false;
      });
    }

    const pageItems = list.slice(0, safeLimit);
    const hasMore = titleNeedle ? list.length > safeLimit : (hasMoreByCtx || list.length > safeLimit);
    const last = pageItems[pageItems.length - 1] || null;
    const next_cursor = hasMore && last
      ? encodeThreadCursor({ u: last.updated_at, c: last.context_id })
      : null;

    return { threads: pageItems, next_cursor };
  }

  listThreads(opts = {}) {
    return this.listThreadsPage(opts).threads;
  }

  _buildFtsSearchExpr(q) {
    // 仅对纯 ASCII 词/前缀使用 unicode61 FTS5 快速路径；CJK 子串与特殊符号直接走 SQL LIKE 保全精度。
    // Phase 7.5 实测（10k 任务 + 50k 消息）：trigram 使 FTS 索引占 DB 比从 37.2% 膨胀至 64.3%（+84%），
    // 且 2 字中文（周报/登录/鉴权）直接 MATCH 召回率为 0%；保持 unicode61 + Phase 7.1 瘦身后 LIKE 兜底兼顾 100% 召回与 14-17ms p95。
    if (!/^[\x20-\x7E]+$/.test(q)) return null;
    const parts = q.split(/\s+/).filter(Boolean);
    if (!parts.length) return null;
    if (!parts.every((p) => /^[A-Za-z0-9_.\-:]+$/.test(p) && /[A-Za-z0-9]{2,}/.test(p))) {
      return null;
    }
    return parts.map((p) => `"${p.replace(/"/g, '""')}"*`).join(" ");
  }

  // 全库协作线程检索：只读且不推进水位；按线程标题 > 任务标题 > 指令/回执/消息正文排序。
  searchThreads({ query = "", visibleTo = null, actorId = "owner", limit = 20 } = {}) {
    const q = String(query || "").trim();
    if (!q) {
      throw makeHttpError("缺少检索关键词 query", 400, "missing_query");
    }
    if (q.length > 200) {
      throw makeHttpError("检索关键词 query 长度不能超过 200 字符", 400, "query_too_long");
    }
    const qLower = q.toLowerCase();
    const likePat = `%${escapeSqlLike(q)}%`;
    const safeLimit = Math.min(Math.max(Number(limit || 20), 1), 50);

    const taskVisClause = visibleTo ? "AND (to_agent_id = ? OR from_node = ?)" : "";
    const joinedTaskVisClause = visibleTo ? "AND (t.to_agent_id = ? OR t.from_node = ?)" : "";
    const visArgs = visibleTo ? [String(visibleTo), String(visibleTo)] : [];

    const runLikeSearch = () => {
      const matchedTaskCtxRows = this._stmt(`
        SELECT context_id, MAX(updated_at) AS max_u
        FROM tasks
        WHERE (
          title LIKE ? ESCAPE '\\'
          OR input_text LIKE ? ESCAPE '\\'
          OR receipt_json LIKE ? ESCAPE '\\'
          OR error_message LIKE ? ESCAPE '\\'
          OR context_id LIKE ? ESCAPE '\\'
        )
        ${taskVisClause}
        GROUP BY context_id
        ORDER BY max_u DESC
        LIMIT 150
      `).all(likePat, likePat, likePat, likePat, likePat, ...visArgs);

      const msgVisClause = visibleTo
        ? "AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = messages.task_id AND (t.to_agent_id = ? OR t.from_node = ?))"
        : "";
      const matchedMsgCtxRows = this._stmt(`
        SELECT context_id, MAX(created_at) AS max_u
        FROM messages
        WHERE body LIKE ? ESCAPE '\\'
        ${msgVisClause}
        GROUP BY context_id
        ORDER BY max_u DESC
        LIMIT 150
      `).all(likePat, ...visArgs);

      return [
        ...new Set([
          ...matchedTaskCtxRows.map((r) => String(r.context_id)),
          ...matchedMsgCtxRows.map((r) => String(r.context_id)),
        ]),
      ].slice(0, 200);
    };

    let ctxList = [];
    const ftsExpr = this._buildFtsSearchExpr(q);
    if (ftsExpr) {
      const ftsTaskRows = this._stmt(`
        SELECT t.context_id, MAX(t.updated_at) AS max_u
        FROM tasks_fts f
        JOIN tasks t ON t.id = f.task_id
        WHERE tasks_fts MATCH ?
        ${joinedTaskVisClause}
        GROUP BY t.context_id
        ORDER BY max_u DESC
        LIMIT 150
      `).all(ftsExpr, ...visArgs);

      const ftsMsgRows = visibleTo
        ? this._stmt(`
            SELECT m.context_id, MAX(m.created_at) AS max_u
            FROM messages_fts f
            JOIN messages m ON m.id = f.rowid
            JOIN tasks t ON t.id = m.task_id
            WHERE messages_fts MATCH ?
              AND (t.to_agent_id = ? OR t.from_node = ?)
            GROUP BY m.context_id
            ORDER BY max_u DESC
            LIMIT 150
          `).all(ftsExpr, ...visArgs)
        : this._stmt(`
            SELECT m.context_id, MAX(m.created_at) AS max_u
            FROM messages_fts f
            JOIN messages m ON m.id = f.rowid
            WHERE messages_fts MATCH ?
            GROUP BY m.context_id
            ORDER BY max_u DESC
            LIMIT 150
          `).all(ftsExpr);

      // context_id 在 FTS5 中为 UNINDEXED，额外按索引扫描补充按 context_id 检索的场景。
      const ctxIdRows = !q.includes(" ")
        ? this._stmt(`
            SELECT context_id, MAX(updated_at) AS max_u
            FROM tasks
            WHERE context_id LIKE ? ESCAPE '\\'
            ${taskVisClause}
            GROUP BY context_id
            ORDER BY max_u DESC
            LIMIT 50
          `).all(likePat, ...visArgs)
        : [];

      ctxList = [
        ...new Set([
          ...ftsTaskRows.map((r) => String(r.context_id)),
          ...ftsMsgRows.map((r) => String(r.context_id)),
          ...ctxIdRows.map((r) => String(r.context_id)),
        ]),
      ].slice(0, 200);

      // 词中子串（如 AAAUNIQUE_MIDDLE_TOKENBBB）unicode61 FTS5 无法按词前缀命中：无命中时兜底 SQL LIKE 确保 100% 召回。
      if (ctxList.length === 0) {
        ctxList = runLikeSearch();
      }
    } else {
      ctxList = runLikeSearch();
    }

    if (!ctxList.length) return [];

    // 批量查命中消息正文与候选线程任务，消除循环内逐线程 listTasks / listMessages 的 N+1 查询。
    const ctxPlaceholders = ctxList.map(() => "?").join(",");
    const matchedMsgsByTask = new Map();
    const hitMsgRows = this._stmtForIn(`
      SELECT task_id, body
      FROM messages
      WHERE context_id IN (${ctxPlaceholders}) AND body LIKE ? ESCAPE '\\'
      ORDER BY created_at ASC
    `, ctxList.length).all(...ctxList, likePat);
    for (const row of hitMsgRows) {
      const tid = String(row.task_id || "");
      if (tid && !matchedMsgsByTask.has(tid)) {
        matchedMsgsByTask.set(tid, String(row.body || ""));
      }
    }

    const allTaskRows = this._stmtForIn(`
      SELECT * FROM tasks
      WHERE context_id IN (${ctxPlaceholders})
      ORDER BY created_at ASC, rowid ASC
    `, ctxList.length).all(...ctxList);
    const tasksByCtx = new Map();
    for (const row of allTaskRows) {
      const t = serializeTask(row);
      let arr = tasksByCtx.get(t.context_id);
      if (!arr) {
        arr = [];
        tasksByCtx.set(t.context_id, arr);
      }
      if (arr.length < 1000) arr.push(t);
    }

    const results = [];
    for (const ctxId of ctxList) {
      const allTasks = tasksByCtx.get(ctxId) || [];
      if (!allTasks.length) continue;
      const readableTasks = visibleTo
        ? allTasks.filter((t) => t.to_agent_id === visibleTo || t.from_node === visibleTo)
        : allTasks;
      if (!readableTasks.length) continue;

      // scope=mine 时仅从调用方可见任务取标题与发起人，避免泄露无权查看的首条任务标题。
      const anchorTask = visibleTo ? readableTasks[0] : allTasks[0];
      const threadTitle = anchorTask.title || anchorTask.input_text.slice(0, 80) || ctxId;
      const threadFromNode = anchorTask.from_node || "";
      const agents = [...new Set(readableTasks.map((t) => t.to_agent_id))];
      const updatedAt = readableTasks.reduce((m, t) => Math.max(m, Number(t.updated_at || 0)), 0);
      const mine = threadFromNode === actorId;
      const states = {};
      let pendingActionCount = 0;
      let unresolvedFailedCount = 0;
      let capacityBlockedCount = 0;
      let authBlockedCount = 0;
      let coordSubtaskUnresolvedFailed = 0;
      let coordSubtaskCapacityBlocked = 0;
      for (const t of readableTasks) {
        states[t.state] = (states[t.state] || 0) + 1;
        if (t.state === "input-required" || t.state === "auth-required") pendingActionCount += 1;
        if (FAILED_STATES.has(t.state) && !t.resolved_at) {
          unresolvedFailedCount += 1;
          const errClass = String(t.receipt?.meta?.error_class || "").trim().toLowerCase();
          const isCapBlocked = errClass === "quota_exhausted" || errClass === "rate_limited";
          if (isCapBlocked) capacityBlockedCount += 1;
          else if (errClass === "auth_expired") authBlockedCount += 1;
          if (t.source === COORDINATOR_SUBTASK_SOURCE) {
            coordSubtaskUnresolvedFailed += 1;
            if (isCapBlocked) coordSubtaskCapacityBlocked += 1;
          }
        }
      }
      const coordAbsorbsSubtaskFail = allTasks.some(
        (t) =>
          t.source === COORDINATOR_ROOT_SOURCE &&
          t.params?.coordinator?.enabled &&
          Number(t.params?.coordinator?.round || 1) === 1 &&
          ["running", "waiting_subtasks", "completed"].includes(t.params?.coordinator?.status)
      );
      const nonCapCoordSubtaskFail = Math.max(0, coordSubtaskUnresolvedFailed - coordSubtaskCapacityBlocked);
      const effectiveCapacityBlockedCount = Math.max(
        0,
        capacityBlockedCount - (coordAbsorbsSubtaskFail ? coordSubtaskCapacityBlocked : 0)
      );
      const needsAttentionFailCount = Math.max(
        0,
        unresolvedFailedCount - capacityBlockedCount - (coordAbsorbsSubtaskFail ? nonCapCoordSubtaskFail : 0)
      );

      let matchTier = 0;
      let matchIn = "body";
      let matchedTaskId = readableTasks[0].id;
      let snippet = "";

      if (threadTitle.toLowerCase().includes(qLower) || ctxId.toLowerCase().includes(qLower)) {
        matchTier = 3;
        matchIn = "title";
        matchedTaskId = readableTasks[0].id;
        snippet = buildSearchSnippet(threadTitle, qLower);
      } else {
        const taskTitleHit = readableTasks.find((t) => String(t.title || "").toLowerCase().includes(qLower));
        if (taskTitleHit) {
          matchTier = 2;
          matchIn = "task";
          matchedTaskId = taskTitleHit.id;
          snippet = buildSearchSnippet(taskTitleHit.title, qLower);
        } else {
          for (const t of readableTasks) {
            const candidates = [
              t.receipt?.text,
              t.receipt?.summary,
              t.input_text,
              t.error_message,
              matchedMsgsByTask.get(t.id),
            ];
            const foundText = candidates.find((c) => c && String(c).toLowerCase().includes(qLower));
            if (foundText) {
              matchTier = 1;
              matchIn = "body";
              matchedTaskId = t.id;
              snippet = buildSearchSnippet(foundText, qLower);
              break;
            }
          }
        }
      }

      if (matchTier > 0) {
        results.push({
          context_id: ctxId,
          title: threadTitle,
          from_node: threadFromNode,
          mine,
          match_in: matchIn,
          matched_task_id: matchedTaskId,
          snippet,
          updated_at: updatedAt,
          task_count: readableTasks.length,
          agents,
          states,
          pending_action_count: pendingActionCount,
          unresolved_failed_count: unresolvedFailedCount,
          capacity_blocked_count: effectiveCapacityBlockedCount,
          auth_blocked_count: authBlockedCount,
          needs_attention_fail_count: needsAttentionFailCount,
          _tier: matchTier,
        });
      }
    }

    results.sort((a, b) => {
      if (b._tier !== a._tier) return b._tier - a._tier;
      const uDiff = Number(b.updated_at || 0) - Number(a.updated_at || 0);
      if (uDiff !== 0) return uDiff;
      return a.context_id < b.context_id ? 1 : a.context_id > b.context_id ? -1 : 0;
    });

    return results.slice(0, safeLimit).map(({ _tier, ...item }) => item);
  }

  getThread(contextId, opts = {}) {
    const cid = String(contextId || "").trim();
    if (!cid) return null;

    const rawLimit = opts?.limit;
    const safeLimit =
      rawLimit !== undefined && rawLimit !== null && rawLimit !== "" && Number.isFinite(Number(rawLimit))
        ? Math.min(Math.max(Math.trunc(Number(rawLimit)), 1), 1000)
        : 1000;
    const rawBeforeCreated = opts?.beforeCreatedAt ?? opts?.before_created_at;
    const hasBeforeCreated =
      rawBeforeCreated !== undefined && rawBeforeCreated !== null && rawBeforeCreated !== "" && Number.isFinite(Number(rawBeforeCreated));
    const beforeCreated = hasBeforeCreated ? Math.trunc(Number(rawBeforeCreated)) : null;
    const rawBeforeRowid = opts?.beforeRowid ?? opts?.before_rowid;
    const hasBeforeRowid =
      rawBeforeRowid !== undefined && rawBeforeRowid !== null && rawBeforeRowid !== "" && Number.isFinite(Number(rawBeforeRowid));
    const beforeRowid = hasBeforeRowid ? Math.trunc(Number(rawBeforeRowid)) : null;
    const rawOffset = opts?.offset;
    const safeOffset =
      !hasBeforeCreated && rawOffset !== undefined && rawOffset !== null && rawOffset !== "" && Number.isFinite(Number(rawOffset))
        ? Math.max(0, Math.trunc(Number(rawOffset)))
        : 0;

    const totalTasks = Number(
      this._stmt("SELECT COUNT(*) AS cnt FROM tasks WHERE context_id = ?").get(cid)?.cnt || 0
    );
    if (totalTasks === 0) return null;

    let rawRows;
    if (hasBeforeCreated && hasBeforeRowid) {
      rawRows = this._stmt(
        "SELECT rowid AS _rowid, * FROM tasks WHERE context_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?)) ORDER BY created_at DESC, rowid DESC LIMIT ?"
      ).all(cid, beforeCreated, beforeCreated, beforeRowid, safeLimit + 1);
    } else if (hasBeforeCreated) {
      rawRows = this._stmt(
        "SELECT rowid AS _rowid, * FROM tasks WHERE context_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
      ).all(cid, beforeCreated, safeLimit + 1);
    } else if (safeOffset > 0) {
      rawRows = this._stmt(
        "SELECT rowid AS _rowid, * FROM tasks WHERE context_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
      ).all(cid, safeLimit + 1, safeOffset);
    } else {
      rawRows = this._stmt(
        "SELECT rowid AS _rowid, * FROM tasks WHERE context_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
      ).all(cid, safeLimit + 1);
    }

    const hasMore = rawRows.length > safeLimit;
    const pageRowsDesc = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
    const pageRowsAsc = pageRowsDesc.reverse();
    const tasks = pageRowsAsc.map(serializeTask);

    // 严格按当前页 taskIds 批量拉取消息（消除超长线程全量拉取 context_id 消息的内存压力），并做 7.1 透明水合。
    const msgsByTask = new Map();
    if (tasks.length > 0) {
      const taskIds = tasks.map((t) => t.id);
      let allMsgs = [];
      if (typeof this.store.listMessagesByTaskIds === "function") {
        allMsgs = this.store.listMessagesByTaskIds(taskIds);
      } else {
        for (let i = 0; i < taskIds.length; i += 200) {
          const slice = taskIds.slice(i, i + 200);
          const ph = slice.map(() => "?").join(",");
          const msgRows = this._stmtForIn(`SELECT * FROM messages WHERE task_id IN (${ph}) ORDER BY id ASC`, slice.length).all(...slice);
          for (const mr of msgRows) allMsgs.push(serializeMessage(mr));
        }
      }
      for (const m of allMsgs) {
        let arr = msgsByTask.get(m.task_id);
        if (!arr) {
          arr = [];
          msgsByTask.set(m.task_id, arr);
        }
        arr.push(m);
      }
    }

    const enriched = tasks.map((t) => {
      const schemaVal = evaluateReceiptSchemaValidation(t);
      return {
        ...t,
        receipt_quality: evaluateReceiptQuality(t),
        ...(schemaVal ? { receipt_schema_validation: schemaVal } : {}),
        deliverables: collectTaskDeliverables(t),
        messages: hydrateTaskMessages(t, msgsByTask.get(t.id) || []),
      };
    });

    const isPaginatedSlice = hasMore || totalTasks > enriched.length || enriched.length === 0;
    const firstRow = isPaginatedSlice
      ? this._stmt(
          "SELECT id, title, input_text, from_node, created_at, attachments_json FROM tasks WHERE context_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1"
        ).get(cid)
      : null;
    const agents = isPaginatedSlice
      ? this._stmt("SELECT DISTINCT to_agent_id FROM tasks WHERE context_id = ?").all(cid).map((r) => String(r.to_agent_id))
      : [...new Set(enriched.map((t) => t.to_agent_id))];
    const updatedAt = isPaginatedSlice
      ? Number(this._stmt("SELECT MAX(updated_at) AS max_u FROM tasks WHERE context_id = ?").get(cid)?.max_u || 0)
      : enriched.reduce((m, t) => Math.max(m, t.updated_at), 0);

    const rawWorkflowRuns = typeof this.store.listWorkflowRunsByContext === "function"
      ? this.store.listWorkflowRunsByContext(cid)
      : [];
    const includeReviewMeta = opts?.includeReviewMeta === true || opts?.actor?.kind === "owner";
    // 对已完成的协作流只读派生 final_task_ids（不落库；无权读者会在 presentThreadForReader 中走 summarizeWorkflowRun 自动剥离）。
    const withFinalTaskIds = (run) => (
      run && run.status === "completed"
        ? { ...run, final_task_ids: resolveWorkflowFinalTaskIds(run, run.step_states) }
        : run
    );
    const workflowRuns = rawWorkflowRuns.map((run) => {
      const decorated = includeReviewMeta ? decorateWorkflowRunForOwnerReview(run, this.store) : run;
      return withFinalTaskIds(decorated);
    });
    // 直接从已查回的 workflowRuns 派生最新活跃/最近一条流程，省去冗余的第二次 getLatestWorkflowRunByContext 查询。
    const activeWfStatuses = new Set(["running", "waiting_confirm", "paused_error"]);
    const workflowRun = workflowRuns.length
      ? [...workflowRuns].sort((a, b) => {
          const aAct = activeWfStatuses.has(a.status) ? 0 : 1;
          const bAct = activeWfStatuses.has(b.status) ? 0 : 1;
          if (aAct !== bAct) return aAct - bAct;
          const uDiff = Number(b.updated_at || 0) - Number(a.updated_at || 0);
          if (uDiff !== 0) return uDiff;
          return Number(b.created_at || 0) - Number(a.created_at || 0);
        })[0]
      : null;

    // 若线程未包含全部任务，额外按服务端协作标识补齐全部协作任务（避免更早活跃链根任务落出分页窗口）
    let coordInputTasks = enriched;
    if (isPaginatedSlice) {
      const allCoordTasks = this.coordinatorService.listAllCoordinatorTasksForContext(cid);
      if (allCoordTasks.length) {
        const byId = new Map(enriched.map((t) => [t.id, t]));
        for (const ct of allCoordTasks) {
          if (!byId.has(ct.id)) byId.set(ct.id, ct);
        }
        coordInputTasks = [...byId.values()].sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      }
    }
    const { coordinator, coordinators } = summarizeThreadCoordinators(coordInputTasks);

    // 构造长线程稳定的原始需求对象，避免分页切片把中间任务误当成用户首条需求。
    let originAttachmentsRaw = [];
    if (firstRow) {
      try {
        const parsed = JSON.parse(firstRow.attachments_json || "[]");
        if (Array.isArray(parsed)) originAttachmentsRaw = parsed;
      } catch {}
    } else if (enriched[0]) {
      originAttachmentsRaw = Array.isArray(enriched[0].attachments) ? enriched[0].attachments : [];
    }

    // 批量查一次 files.owner_node，用于精准识别中台自动生成的内部交接文件（绝不误隐藏用户或 Agent 上传的同名 .md）。
    const hubFileIds = new Set();
    const collectFileIds = (list) => {
      for (const att of Array.isArray(list) ? list : []) {
        const fid = extractHubFileId(att);
        if (fid) hubFileIds.add(fid);
      }
    };
    collectFileIds(originAttachmentsRaw);
    for (const t of enriched) {
      collectFileIds(t.attachments);
      collectFileIds(t.receipt?.attachments);
      for (const msg of t.messages || []) collectFileIds(msg.attachments);
    }
    const ownerByFileId = new Map();
    if (hubFileIds.size > 0) {
      const ids = [...hubFileIds];
      for (let i = 0; i < ids.length; i += 200) {
        const slice = ids.slice(i, i + 200);
        const ph = slice.map(() => "?").join(",");
        const rows = this._stmtForIn(`SELECT id, owner_node FROM files WHERE id IN (${ph})`, slice.length).all(...slice);
        for (const r of rows) ownerByFileId.set(String(r.id), String(r.owner_node || ""));
      }
    }

    // 区分「最终交付物」与「成员过程产物」：编排线程仅把最终收口节点回执附件标为 deliverable，普通直派/扇出回执附件直接为 deliverable。
    const finalDeliverableTaskIds = new Set();
    if (coordinators.length > 0) {
      for (const c of coordinators) {
        if (c.final_task_id) finalDeliverableTaskIds.add(c.final_task_id);
      }
    }
    if (workflowRun && Array.isArray(workflowRun.step_states) && workflowRun.step_states.length > 0) {
      const wfFinalIds = workflowRun.status === "completed"
        ? (Array.isArray(workflowRun.final_task_ids)
            ? workflowRun.final_task_ids
            : resolveWorkflowFinalTaskIds(workflowRun, workflowRun.step_states))
        : (workflowRun.step_states[workflowRun.step_states.length - 1]?.task_ids || []);
      for (const tid of wfFinalIds) finalDeliverableTaskIds.add(tid);
    }
    const hasOrchestration = coordinators.length > 0 || Boolean(workflowRun);

    const detailOriginKinds = this._resolveTaskOriginKinds(enriched, {
      contextIds: [cid],
      allVisibleInMemory: !isPaginatedSlice,
    });
    const annotatedTasks = enriched.map((t) => {
      const originKind = detailOriginKinds.get(t.id) || "";
      const isFinalTask = hasOrchestration ? finalDeliverableTaskIds.has(t.id) : true;
      const nextAttachments = annotateAttachmentsWithRole(t.attachments, { ownerByFileId, source: "input" });
      const nextReceipt = t.receipt && typeof t.receipt === "object"
        ? {
            ...t.receipt,
            ...(Array.isArray(t.receipt.attachments)
              ? {
                  attachments: annotateAttachmentsWithRole(t.receipt.attachments, {
                    ownerByFileId,
                    source: "receipt",
                    isFinalDeliverableTask: isFinalTask,
                  }),
                }
              : {}),
          }
        : t.receipt;
      const nextMessages = Array.isArray(t.messages)
        ? t.messages.map((m) => (
            Array.isArray(m.attachments) && m.attachments.length
              ? {
                  ...m,
                  attachments: annotateAttachmentsWithRole(m.attachments, {
                    ownerByFileId,
                    source: m.kind === "receipt" ? "receipt" : "input",
                    isFinalDeliverableTask: isFinalTask,
                  }),
                }
              : m
          ))
        : t.messages;
      return {
        ...t,
        ...(originKind ? { origin_kind: originKind } : {}),
        attachments: nextAttachments,
        receipt: nextReceipt,
        messages: nextMessages,
      };
    });

    const originTask = firstRow || enriched[0] || null;
    const origin = originTask
      ? {
          task_id: originTask.id,
          title: String(originTask.title || ""),
          input_text: String(originTask.input_text || ""),
          from_node: String(originTask.from_node || ""),
          created_at: Number(originTask.created_at || 0),
          attachments: annotateAttachmentsWithRole(originAttachmentsRaw, { ownerByFileId, source: "input" }),
        }
      : null;

    return {
      context_id: cid,
      title:
        (firstRow?.title || firstRow?.input_text?.slice(0, 80)) ||
        (enriched[0] ? (enriched[0].title || enriched[0].input_text.slice(0, 80)) : cid),
      from_node: firstRow?.from_node || enriched[0]?.from_node || "",
      origin,
      agents,
      updated_at: updatedAt,
      tasks: annotatedTasks,
      pagination: {
        total_tasks: totalTasks,
        returned_tasks: annotatedTasks.length,
        limit: safeLimit,
        has_more: hasMore,
        next_before_created_at: hasMore && pageRowsAsc[0] ? Number(pageRowsAsc[0].created_at) : null,
        next_before_rowid: hasMore && pageRowsAsc[0] ? Number(pageRowsAsc[0]._rowid) : null,
      },
      workflow_run: workflowRun,
      workflow_runs: workflowRuns,
      ...(coordinators.length ? { coordinator, coordinators } : {}),
    };
  }
}
