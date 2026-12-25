// 共享 T3 执行过程摘录纯函数模块（零依赖，供 T3McpTransport、DeviceDaemon、TaskService 与 task-present 共用）。
// 安全边界：
// 1. 严格按本次任务实际获得的运行 ID 集合归属（缺 runId 一律弃用，绝不凭 latestRunId/线程 ID/时间戳猜测）；
// 2. 只收已完成的公开阶段性助手文本，排除隐藏思考、工具、用户、继承、旧轮、截断片段与最终答复；
// 3. 先脱敏再截断，绝不腰斩 [REDACTED]，服务端会再次校验脱敏；
// 4. 零新列区分原始时间与采集时间：通过服务端保留 dedupe_key 前缀编码顺序与时间来源标记。

import crypto from "node:crypto";
import { redactSensitiveText, safeDecodeRunId } from "./receipt.mjs";

export const T3_TRANSCRIPT_MAX_ITEMS = 30;
export const T3_TRANSCRIPT_WORKING_MAX_ITEMS = 10;
export const T3_TRANSCRIPT_MAX_CHARS = 500;
export const T3_TRANSCRIPT_BATCH_MAX_BYTES = 64 * 1024;
export const T3_ACTIVITY_SCAN_MAX_CHARS_PER_ITEM = 800;
export const T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM = 4000;
export const T3_TRANSCRIPT_BACKFILL_MAX_CHARS = 12_000;
export const T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT = "部分过程记录因截断或数量上限未完整保存";
export const T3_TRANSCRIPT_DEDUPE_PREFIX = "sys:runtime_transcript:";
export const T3_TRANSCRIPT_GRANT_TTL_MS = 60_000;
export const T3_TRANSCRIPT_GRANT_MAX_ENTRIES = 2000;

const RESERVED_DEDUPE_KEY_RE = /^sys:runtime_transcript:([a-f0-9]{8}):(\d{2}):([tc]):([a-f0-9]{16})(?::(m))?(?::(p))?$/;
const SAFE_MSG_KEY_RE = /^[A-Za-z0-9:._-]{1,64}$/;
const PARTIAL_NOTICE_IDENTITY = "__partial_notice__";
const MILESTONE_TITLE_MAX_CHARS = 120;
const SUBAGENT_STATUS_LABELS = Object.freeze({
  started: "子任务启动",
  completed: "子任务完成",
  failed: "子任务失败",
  interrupted: "子任务中断",
});
const TODO_BRACKET_RE = /^\s*(?:[-*+]|\d+[.)])?\s*\[(completed|done|finished|running|in_progress|in-progress|active|pending|todo|queued|open|cancelled|canceled|skipped)\]\s*(.+?)\s*$/i;
const TODO_CHECKBOX_RE = /^\s*(?:[-*+]|\d+[.)])\s*\[([xX\s~>-])\]\s*(.+?)\s*$/;
const INTERNAL_WAKE_TEXT_RE = /\bDelegated task\s+["“”']?(.+?)["“”']?\s+(?:finished|completed|failed|canceled|cancelled|interrupted|settled|has\s+finished)\b/i;
const BACKGROUND_WAKE_TEXT_RE = /\bBackground activity updated\b/i;
const THINKING_BLOCK_RE = /<(think|thinking|reasoning)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
const ANY_THINK_TAG_RE = /<\/?\s*(?:think|thinking|reasoning)\b/i;
const SPECIAL_TOKEN_RE = /<\|[^|\n]{1,64}\|>/;
const CODE_FENCE_RE = /```|~~~/;
// 保守纯文本策略：剥离简单非嵌套思考块后，残留任意类 XML/HTML 标签（含闭合、属性与命名空间）均整条丢弃，避免无穷维护黑名单；
// 普通数学比较（a < b、a<b && c>d、x<=10、1<2）不匹配标签形态，保持原样。
const RESIDUAL_TAG_RE = /<\/\s*[a-z][a-z0-9_.:-]*\s*>|<[a-z][a-z0-9_.:-]*(?:\s+[a-z_:][a-z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))*\s*\/?>/i;
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>|&lt;system-reminder&gt;[\s\S]*?&lt;\/system-reminder&gt;/gi;
const FLOW_MARKER_RE = /\[A2A_FLOW:\s*(?:CONTINUE|STOP)\]/gi;
const HEARTBEAT_NOISE_RE = /^(?:ok|okay|ack|ping|pong|heartbeat|working|running|submitted|done|completed|thinking|…|\.+)$/i;
const DISALLOWED_CREATED_BY = new Set(["user", "system", "tool", "hub", "external"]);
const DISALLOWED_CREATION_SOURCE_RE = /(?:inherit|import|copy|copied|system|tool|user|hidden|think|reason|prompt|summary_cache)/i;
const ALLOWED_VISIBILITIES = new Set(["public", "local"]);
const TOOL_OBJECT_KEYS = new Set(["tool", "tool_name", "toolname", "tool_call", "toolcall", "function_call", "functioncall", "arguments"]);
const MIN_VALID_TIME_MS = Date.UTC(2020, 0, 1);

export function normalizeRunIdSet(rawRunIds) {
  const out = new Set();
  if (!rawRunIds) return out;
  const list = rawRunIds instanceof Set || Array.isArray(rawRunIds) ? [...rawRunIds] : [rawRunIds];
  for (const item of list) {
    const s = String(item ?? "").trim();
    if (!s) continue;
    out.add(s);
    const decoded = safeDecodeRunId(s);
    if (decoded) out.add(decoded);
  }
  return out;
}

export function matchesAllowedRunId(candidateRunId, allowedSet) {
  if (!allowedSet || allowedSet.size === 0) return false;
  const s = String(candidateRunId ?? "").trim();
  if (!s) return false;
  if (allowedSet.has(s)) return true;
  const decoded = safeDecodeRunId(s);
  return Boolean(decoded && allowedSet.has(decoded));
}

export function isReservedTranscriptDedupeKey(dedupeKey) {
  return String(dedupeKey ?? "").trim().toLowerCase().startsWith(T3_TRANSCRIPT_DEDUPE_PREFIX);
}

export function isRuntimeTranscriptActivity(activity) {
  if (!activity || typeof activity !== "object") return false;
  return activity.kind === "system" && isReservedTranscriptDedupeKey(activity.dedupe_key);
}

function sha256Hex(input, len = 16) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex").slice(0, len);
}

export function buildTranscriptDedupeKey({
  taskId,
  attemptId,
  seq = 0,
  hasSourceTime = false,
  msgKey = "",
  text = "",
  partial = false,
  milestone = false,
} = {}) {
  const attemptHash8 = sha256Hex(`${String(taskId ?? "")}\0${String(attemptId ?? "")}`, 8);
  const seq2 = String(Math.min(99, Math.max(0, Math.trunc(Number(seq) || 0)))).padStart(2, "0");
  const timeFlag = hasSourceTime ? "t" : "c";
  // 去重身份严禁混入 seq 或 partial，确保批次重排或截断状态变化时仍能识别为同一条目。
  const identity = String(msgKey || "").trim() || String(text ?? "");
  const msgHash16 = sha256Hex(identity, 16);
  return `${T3_TRANSCRIPT_DEDUPE_PREFIX}${attemptHash8}:${seq2}:${timeFlag}:${msgHash16}${milestone ? ":m" : ""}${partial ? ":p" : ""}`;
}

export function buildTranscriptPartialNoticeKey({ taskId, attemptId } = {}) {
  return buildTranscriptDedupeKey({
    taskId,
    attemptId,
    seq: 99,
    hasSourceTime: false,
    msgKey: PARTIAL_NOTICE_IDENTITY,
    text: T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT,
    partial: true,
    milestone: false,
  });
}

export function parseTranscriptDedupeIdentity(dedupeKey) {
  const s = String(dedupeKey ?? "").trim();
  const m = RESERVED_DEDUPE_KEY_RE.exec(s);
  if (!m) return null;
  const attemptHash8 = m[1];
  const msgHash16 = m[4];
  return {
    attemptHash8,
    seq: Number(m[2]),
    time_source: m[3] === "t" ? "message" : "captured",
    msgHash16,
    milestone: m[5] === "m",
    partial: m[6] === "p",
    stable_key: `${attemptHash8}:${msgHash16}`,
  };
}

export function parseTranscriptDedupeMeta(dedupeKey) {
  const parsed = parseTranscriptDedupeIdentity(dedupeKey);
  if (!parsed) return null;
  return {
    seq: parsed.seq,
    time_source: parsed.time_source,
    ...(parsed.milestone ? { kind: "milestone" } : {}),
    ...(parsed.partial ? { partial: true } : {}),
  };
}

export function parseValidIsoTime(raw, { nowMs = Date.now() } = {}) {
  if (raw === undefined || raw === null || raw === "") return "";
  let ms = NaN;
  if (typeof raw === "number") {
    ms = Number.isFinite(raw) ? raw : NaN;
  } else if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return "";
    if (/^\d+$/.test(s)) {
      ms = Number(s);
    } else if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) {
      ms = Date.parse(s);
    } else {
      return "";
    }
  } else {
    return "";
  }
  const maxMs = Number(nowMs) + 24 * 3600 * 1000;
  if (!Number.isFinite(ms) || ms < MIN_VALID_TIME_MS || ms > maxMs) return "";
  try {
    return new Date(ms).toISOString();
  } catch {
    return "";
  }
}

function normalizeCompareText(raw) {
  return String(raw ?? "")
    .replace(SYSTEM_REMINDER_RE, "")
    .replace(FLOW_MARKER_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isPureToolPayload(text) {
  const s = String(text ?? "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return false;
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const keys = Object.keys(obj).map((k) => k.toLowerCase());
    const hasToolKey = keys.some((k) => TOOL_OBJECT_KEYS.has(k));
    const hasReplyKey = keys.includes("reply") || keys.includes("answer");
    return hasToolKey && !hasReplyKey;
  } catch {
    return false;
  }
}

// 截断时避开 [REDACTED] 内部，防止把占位符切碎成残缺字符。
export function truncateWithoutSplittingRedacted(text, maxChars) {
  const limit = Number.isFinite(Number(maxChars)) ? Math.trunc(Number(maxChars)) : T3_TRANSCRIPT_MAX_CHARS;
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit === 1) return text.slice(0, 1);

  let cut = limit - 1;
  const marker = "[REDACTED]";
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const idx = text.indexOf(marker, searchFrom);
    if (idx < 0 || idx >= cut) break;
    const end = idx + marker.length;
    if (end > cut) {
      cut = idx;
      break;
    }
    searchFrom = end;
  }
  const head = text.slice(0, cut).trimEnd();
  if (!head) return "";
  return `${head}…`;
}

function decodeAngleEntities(raw) {
  let s = String(raw ?? "");
  for (let i = 0; i < 2; i += 1) {
    const next = s
      .replace(/&amp;/gi, "&")
      .replace(/&(lt|#0*60|#x0*3c);?/gi, "<")
      .replace(/&(gt|#0*62|#x0*3e);?/gi, ">");
    if (next === s) break;
    s = next;
  }
  return s;
}

// 先剔除协议控制行 -> 检测特殊 token 与转义/命名空间/复数可疑标签 -> 仅允许非嵌套的成对思考块并检测残余/单闭合思考标签 -> 先脱敏 -> 单行化 -> 排除噪声/空内容 -> 再截断至 maxChars。
export function sanitizeTranscriptText(raw, maxChars = T3_TRANSCRIPT_MAX_CHARS) {
  if (typeof raw !== "string") return "";
  const preStripped = raw
    .replace(SYSTEM_REMINDER_RE, " ")
    .replace(FLOW_MARKER_RE, " ");
  // 先剥离简单非嵌套的原生 <think|thinking|reasoning>...</...> 块；转义形态（&lt;think&gt;）与命名空间形态不会被剥离，将在下一步被整条拦截。
  let nestedThinkDetected = false;
  const withoutBlocks = preStripped.replace(THINKING_BLOCK_RE, (_full, _tag, inner) => {
    if (ANY_THINK_TAG_RE.test(decodeAngleEntities(String(inner || "")))) {
      nestedThinkDetected = true;
    }
    return " ";
  });
  const decodedCheck = decodeAngleEntities(withoutBlocks);
  // 嵌套/单闭合/转义思考标签、代码围栏（``` / ~~~）、特殊 <|...|> 控制 token 及任何残留类 XML 标签一律整条保守丢弃。
  if (
    nestedThinkDetected ||
    CODE_FENCE_RE.test(decodedCheck) ||
    SPECIAL_TOKEN_RE.test(decodedCheck) ||
    ANY_THINK_TAG_RE.test(decodedCheck) ||
    RESIDUAL_TAG_RE.test(decodedCheck)
  ) {
    return "";
  }
  const redacted = redactSensitiveText(withoutBlocks);
  const singleLine = redacted.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (HEARTBEAT_NOISE_RE.test(singleLine)) return "";
  if (isPureToolPayload(singleLine)) return "";
  // 若脱敏后除了占位符与标点外没有任何实质文本，说明整句仅为敏感凭据，直接丢弃。
  const residual = singleLine
    .replace(/\[REDACTED\]/g, "")
    .replace(/[\s:='"`,;(){}\[\]_-]+/g, "");
  if (!residual) return "";
  return truncateWithoutSplittingRedacted(singleLine, maxChars);
}

function hasExplicitMessageId(entry) {
  return Boolean(String(entry.itemId ?? entry.item_id ?? entry.messageId ?? entry.message_id ?? entry.id ?? "").trim());
}

function isAllowedTranscriptEntry(entry, { isItemsSource, allowedRunIds, threadId, allowTruncated = false }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, reason: "invalid_entry" };
  }
  // 必须具备明确 runId 且落在本次任务实际获得的运行 ID 集合内；缺失 runId 一律保守弃用。
  const itemRunId = String(entry.runId ?? entry.run_id ?? "").trim();
  if (!itemRunId) return { ok: false, reason: "missing_run_id" };
  if (!matchesAllowedRunId(itemRunId, allowedRunIds)) return { ok: false, reason: "other_run" };

  if (entry.inherited === true) return { ok: false, reason: "inherited" };
  if (entry.hidden === true || entry.internal === true) return { ok: false, reason: "non_public" };
  if (!allowTruncated && (entry.textTruncated === true || entry.text_truncated === true)) {
    return { ok: false, reason: "truncated", partial: true };
  }

  const rawType = String(entry.type ?? "").trim().toLowerCase();
  const rawRole = String(entry.role ?? "").trim().toLowerCase();
  if (isItemsSource) {
    if (rawType !== "assistant_message") return { ok: false, reason: "non_assistant_type" };
    if (rawRole && rawRole !== "assistant") return { ok: false, reason: "non_assistant_role" };
  } else if (rawType) {
    if (rawType !== "assistant_message" && rawType !== "assistant") {
      return { ok: false, reason: "non_assistant_type" };
    }
    if (rawRole && rawRole !== "assistant") return { ok: false, reason: "non_assistant_role" };
  } else if (rawRole !== "assistant") {
    return { ok: false, reason: "non_assistant_role" };
  }

  // 真实 T3 MCP items 必须具备 completed 状态与明确可见性（public 或本线程 provider 的 local）；缺字段保守排除。
  const rawStatus = entry.status !== undefined && entry.status !== null ? String(entry.status).trim().toLowerCase() : "";
  if (isItemsSource) {
    if (rawStatus !== "completed") return { ok: false, reason: rawStatus ? "not_completed" : "missing_status" };
  } else if (rawStatus && rawStatus !== "completed" && rawStatus !== "done") {
    return { ok: false, reason: "not_completed" };
  }

  const rawVis = entry.visibility !== undefined && entry.visibility !== null ? String(entry.visibility).trim().toLowerCase() : "";
  const sourceThreadId = String(entry.sourceThreadId ?? entry.source_thread_id ?? "").trim();
  const creationSource = String(entry.creationSource ?? entry.creation_source ?? "").trim();
  const creationSourceLower = creationSource.toLowerCase();

  if (isItemsSource || rawVis) {
    if (!ALLOWED_VISIBILITIES.has(rawVis)) {
      return { ok: false, reason: rawVis ? "non_public" : "missing_visibility" };
    }
    if (rawVis === "local") {
      // 实机 T3 MCP 本线程可见助手消息为 visibility=local；严格要求本线程 sourceThreadId、provider 来源与消息 ID。
      if (!threadId || !sourceThreadId) return { ok: false, reason: "missing_source_thread" };
      if (sourceThreadId !== threadId) return { ok: false, reason: "other_thread" };
      if (creationSourceLower !== "provider") return { ok: false, reason: "disallowed_source" };
      if (isItemsSource && !hasExplicitMessageId(entry)) return { ok: false, reason: "missing_msg_id" };
    } else {
      if (sourceThreadId && (!threadId || sourceThreadId !== threadId)) {
        return { ok: false, reason: "other_thread" };
      }
      if (creationSource && DISALLOWED_CREATION_SOURCE_RE.test(creationSource)) {
        return { ok: false, reason: "disallowed_source" };
      }
    }
  } else {
    if (sourceThreadId && (!threadId || sourceThreadId !== threadId)) {
      return { ok: false, reason: "other_thread" };
    }
    if (creationSource && DISALLOWED_CREATION_SOURCE_RE.test(creationSource)) {
      return { ok: false, reason: "disallowed_source" };
    }
  }

  const createdBy = String(entry.createdBy ?? entry.created_by ?? "").trim().toLowerCase();
  if (createdBy && DISALLOWED_CREATED_BY.has(createdBy)) {
    return { ok: false, reason: "disallowed_creator" };
  }

  // 只接受纯字符串 text（或 messages 形态的纯字符串 content），拒绝数组/对象避免混入 thinking 或 tool_use 块。
  const rawText = typeof entry.text === "string"
    ? entry.text
    : (!isItemsSource && typeof entry.content === "string" ? entry.content : null);
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, reason: "empty_text" };
  }

  return { ok: true, rawText, itemRunId };
}

export function isCandidateTranscriptAssistant(entry, { allowedRunIds, threadId = "" } = {}) {
  const allowedSet = normalizeRunIdSet(allowedRunIds);
  if (allowedSet.size === 0) return false;
  return isAllowedTranscriptEntry(entry, {
    isItemsSource: true,
    allowedRunIds: allowedSet,
    threadId: String(threadId || "").trim(),
    allowTruncated: true,
  }).ok;
}

function buildEntryIdentityKey(entry, itemRunId, origIndex, normalizedText) {
  const explicitId = String(entry.itemId ?? entry.item_id ?? entry.messageId ?? entry.message_id ?? entry.id ?? "").trim();
  if (explicitId) return `id:${explicitId}`;
  const pos = typeof entry.position === "number" && Number.isFinite(entry.position) ? String(entry.position) : String(origIndex);
  return `h:${sha256Hex(`${safeDecodeRunId(itemRunId)}\0${pos}\0${normalizedText}`, 24)}`;
}

// 从 T3 MCP readRes（items）或 CLI thread show（messages）提取可归属、已脱敏、去重且不含各轮最终回答的过程摘录。
export function extractT3TranscriptExcerpts(
  readRes,
  {
    allowedRunIds,
    threadId = "",
    finalReplyText = "",
    finalReplyTexts = [],
    finalRunId = "",
    delegatedIntermediateRunIds = [],
    isCompleted = true,
    preAnswerBoundary = null,
    initialPartial = false,
    maxItems = T3_TRANSCRIPT_MAX_ITEMS,
    maxChars = T3_TRANSCRIPT_MAX_CHARS,
    nowMs = Date.now(),
  } = {}
) {
  const allowedSet = normalizeRunIdSet(allowedRunIds);
  const delegatedIntermediateSet = normalizeRunIdSet(delegatedIntermediateRunIds);
  const finalRunKey = finalRunId ? safeDecodeRunId(String(finalRunId).trim()) : "";
  const skippedReasons = {};
  const bumpSkip = (reason) => {
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  };
  if (allowedSet.size === 0) {
    bumpSkip("missing_run_ids");
    return { items: [], totalCandidates: 0, partial: Boolean(initialPartial), skippedReasons };
  }
  if (!readRes || typeof readRes !== "object") {
    bumpSkip("missing_read_result");
    return { items: [], totalCandidates: 0, partial: Boolean(initialPartial), skippedReasons };
  }

  const hasItems = Array.isArray(readRes.items) && readRes.items.length > 0;
  // CLI messages[] 无 status 字段：失败/中断且无完成证据时保守不采集任何片段。
  if (!hasItems && !isCompleted) {
    bumpSkip("cli_unconfirmed_completion");
    return { items: [], totalCandidates: 0, partial: Boolean(initialPartial), skippedReasons };
  }
  if (preAnswerBoundary?.preAnswerBoundaryUnknown) {
    bumpSkip("pre_answer_boundary_unknown");
    return { items: [], totalCandidates: 0, partial: true, skippedReasons };
  }
  const excludeIds = new Set(
    Array.isArray(preAnswerBoundary?.excludeItemIds)
      ? preAnswerBoundary.excludeItemIds.map((x) => String(x || "").trim()).filter(Boolean)
      : []
  );
  const minPosAfter = Number.isInteger(preAnswerBoundary?.minPositionAfter)
    ? preAnswerBoundary.minPositionAfter
    : null;
  const entries = hasItems ? readRes.items : (Array.isArray(readRes.messages) ? readRes.messages : []);
  if (!entries.length) {
    return { items: [], totalCandidates: 0, partial: Boolean(initialPartial), skippedReasons };
  }

  const cleanThreadId = String(threadId || readRes.thread?.threadId || readRes.thread?.id || "").trim();
  const normalizedFinals = new Set();
  for (const rawFinal of [finalReplyText, ...(Array.isArray(finalReplyTexts) ? finalReplyTexts : [])]) {
    const norm = normalizeCompareText(rawFinal);
    if (norm) normalizedFinals.add(norm);
  }
  const hasEarlierPosition =
    (readRes.earlierPosition !== undefined && readRes.earlierPosition !== null && readRes.earlierPosition !== "") ||
    (readRes.earlier_position !== undefined && readRes.earlier_position !== null && readRes.earlier_position !== "");
  let partial = Boolean(initialPartial || readRes.truncated || readRes.hasMore || readRes.has_more || hasEarlierPosition);

  const candidates = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const check = isAllowedTranscriptEntry(entry, {
      isItemsSource: hasItems,
      allowedRunIds: allowedSet,
      threadId: cleanThreadId,
    });
    if (!check.ok) {
      bumpSkip(check.reason);
      if (check.partial) partial = true;
      continue;
    }

    const pos = Number.isInteger(entry.position) && entry.position >= 0 ? entry.position : null;
    // 同 run 回答挂起问题前的历史消息不得当作回答后的本轮过程摘录。
    if (excludeIds.size > 0 || minPosAfter !== null) {
      const entryIds = [entry.itemId, entry.item_id, entry.messageId, entry.message_id, entry.id]
        .map((x) => String(x ?? "").trim())
        .filter(Boolean);
      const hitExcludeId = entryIds.some((eid) => excludeIds.has(eid));
      const beforeBoundaryPos = minPosAfter !== null && (pos === null || pos <= minPosAfter);
      if (hitExcludeId || beforeBoundaryPos) {
        bumpSkip("pre_answer_history");
        continue;
      }
    }
    const rawTime = entry.createdAt ?? entry.created_at ?? entry.updatedAt ?? entry.updated_at ?? "";
    const sourceTime = parseValidIsoTime(rawTime, { nowMs });
    const timeMs = sourceTime ? Date.parse(sourceTime) : null;

    candidates.push({
      entry,
      origIndex: i,
      position: pos,
      runKey: safeDecodeRunId(check.itemRunId),
      itemRunId: check.itemRunId,
      rawText: check.rawText,
      compareText: normalizeCompareText(check.rawText),
      sourceTime,
      timeMs,
    });
  }

  if (!candidates.length) {
    return { items: [], totalCandidates: 0, partial, skippedReasons };
  }

  const anyHasPosition = candidates.some((c) => c.position !== null);
  const allHavePosition = candidates.every((c) => c.position !== null);
  const uniquePositions = allHavePosition && new Set(candidates.map((c) => c.position)).size === candidates.length;
  const allHaveTime = candidates.every((c) => c.timeMs !== null);
  const uniqueTimes = allHaveTime && new Set(candidates.map((c) => c.timeMs)).size === candidates.length;

  let ambiguousOrder = false;
  if (uniquePositions) {
    candidates.sort((a, b) => a.position - b.position);
  } else if (anyHasPosition) {
    // 存在缺失或重复 position：顺序不可靠，保守标记并拒绝猜测最终答复。
    ambiguousOrder = true;
    partial = true;
  } else if (uniqueTimes) {
    candidates.sort((a, b) => a.timeMs - b.timeMs);
  } else if (hasItems) {
    // MCP items 既无完整唯一 position 也无唯一时间戳时，顺序不可靠，保守处理。
    ambiguousOrder = true;
    partial = true;
  }

  // 按 run 追踪已知最终答复命中情况与最后一条索引，确保多轮（续接/纠偏排队/委派唤醒）中每轮最终答复都不会被当作阶段进度。
  const runIndices = new Map();
  const runHasFinalMatch = new Map();
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (!runIndices.has(c.runKey)) runIndices.set(c.runKey, []);
    runIndices.get(c.runKey).push(i);
    if (normalizedFinals.has(c.compareText)) {
      runHasFinalMatch.set(c.runKey, true);
    }
  }
  const runLastIndex = new Map();
  for (const [rk, idxs] of runIndices) {
    runLastIndex.set(rk, idxs[idxs.length - 1]);
  }

  const filtered = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (normalizedFinals.has(c.compareText)) {
      bumpSkip("final_reply");
      continue;
    }
    if (isCompleted && !runHasFinalMatch.get(c.runKey)) {
      if (ambiguousOrder) {
        bumpSkip("ambiguous_order");
        continue;
      }
      // 仅对经正向因果链证明的内部委派中间轮（且不是最终轮）放宽保守保护，保留其阶段汇报；
      // 最终轮、独立纠偏轮或无法证明来源的轮次继续砍掉最后一条，防止误采终稿。
      const isProvenDelegatedIntermediate =
        Boolean(c.runKey) &&
        (!finalRunKey || c.runKey !== finalRunKey) &&
        matchesAllowedRunId(c.itemRunId, delegatedIntermediateSet);
      if (runLastIndex.get(c.runKey) === i && !isProvenDelegatedIntermediate) {
        bumpSkip("final_reply_conservative");
        continue;
      }
    }
    if (!isCompleted && normalizedFinals.size === 0 && !runHasFinalMatch.get(c.runKey)) {
      // 失败态无可靠终稿证据时保守丢弃各轮最后一条，避免将失败前的输出误当过程摘录。
      if (ambiguousOrder) {
        bumpSkip("ambiguous_order");
        continue;
      }
      if (runLastIndex.get(c.runKey) === i) {
        bumpSkip("final_reply_conservative");
        continue;
      }
    }
    const safeText = sanitizeTranscriptText(c.rawText, maxChars);
    if (!safeText) {
      bumpSkip("filtered_noise_or_secret");
      continue;
    }
    const msgKey = buildEntryIdentityKey(c.entry, c.itemRunId, c.origIndex, c.compareText);
    filtered.push({
      text: safeText,
      msg_key: msgKey,
      compareText: c.compareText,
      source_time: c.sourceTime,
      has_source_time: Boolean(c.sourceTime),
    });
  }

  // 按消息身份与归一化内容稳定去重，保留首次出现。
  const seenKeys = new Set();
  const seenTexts = new Set();
  const deduped = [];
  for (const item of filtered) {
    if (seenKeys.has(item.msg_key) || seenTexts.has(item.compareText)) {
      bumpSkip("duplicate");
      continue;
    }
    seenKeys.add(item.msg_key);
    seenTexts.add(item.compareText);
    deduped.push(item);
  }

  const safeMax = Math.max(0, Math.min(T3_TRANSCRIPT_MAX_ITEMS, Math.trunc(Number(maxItems) || T3_TRANSCRIPT_MAX_ITEMS)));
  const totalCandidates = deduped.length;
  const sliced = safeMax > 0 && deduped.length > safeMax ? deduped.slice(-safeMax) : deduped;
  if (deduped.length > sliced.length) partial = true;

  const items = sliced.map((item, idx) => ({
    text: item.text,
    msg_key: item.msg_key,
    seq: idx,
    has_source_time: item.has_source_time,
    ...(item.source_time ? { source_time: item.source_time } : {}),
  }));

  return { items, totalCandidates, partial, skippedReasons };
}

// 服务端二次归一化与脱敏校验：只接受受限白名单字段，忽略客户端任何 kind/evidence/actor_id/dedupe_key/state。
export function normalizeServerTranscriptItems(
  rawItems,
  { maxItems = T3_TRANSCRIPT_MAX_ITEMS, maxChars = T3_TRANSCRIPT_MAX_CHARS, nowMs = Date.now() } = {}
) {
  if (!Array.isArray(rawItems)) {
    return { ok: false, code: "invalid_excerpts", error: "items 必须是数组", items: [] };
  }
  const safeMax = Math.max(1, Math.min(T3_TRANSCRIPT_MAX_ITEMS, Math.trunc(Number(maxItems) || T3_TRANSCRIPT_MAX_ITEMS)));
  if (rawItems.length > safeMax) {
    return { ok: false, code: "too_many_excerpts", error: `单批摘录不能超过 ${safeMax} 条`, items: [] };
  }
  const seenKeys = new Set();
  const seenTexts = new Set();
  const items = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, code: "invalid_excerpts", error: "摘录条目必须是对象", items: [] };
    }
    if (typeof raw.text !== "string") {
      return { ok: false, code: "invalid_excerpts", error: "摘录 text 必须为字符串", items: [] };
    }
    const safeText = sanitizeTranscriptText(raw.text, maxChars);
    if (!safeText) continue;
    const rawMsgKey = typeof raw.msg_key === "string" ? raw.msg_key.trim() : "";
    const msgKey = SAFE_MSG_KEY_RE.test(rawMsgKey) ? rawMsgKey : `s:${sha256Hex(`${i}\0${safeText}`, 24)}`;
    if (seenKeys.has(msgKey) || seenTexts.has(safeText)) continue;
    seenKeys.add(msgKey);
    seenTexts.add(safeText);
    const rawSeq = raw.seq;
    const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq >= 0 && rawSeq <= 99
      ? Math.trunc(rawSeq)
      : items.length;
    const sourceTime = parseValidIsoTime(raw.source_time, { nowMs });
    items.push({
      text: safeText,
      msg_key: msgKey,
      seq,
      has_source_time: Boolean(sourceTime),
      ...(sourceTime ? { source_time: sourceTime } : {}),
    });
  }
  return { ok: true, items };
}

// 按 UTF-8 JSON 序列化字节预算优雅裁剪批次（优先丢弃最早的条目，保留最新阶段进展）。
export function trimTranscriptBatchToBytes(payload = {}, maxBytes = T3_TRANSCRIPT_BATCH_MAX_BYTES) {
  const limit = Math.max(256, Math.trunc(Number(maxBytes) || T3_TRANSCRIPT_BATCH_MAX_BYTES));
  const items = Array.isArray(payload.items) ? [...payload.items] : [];
  let partial = Boolean(payload.partial);
  let dropped = 0;
  const measure = (curItems, curPartial) =>
    Buffer.byteLength(JSON.stringify({ ...payload, items: curItems, partial: curPartial }), "utf8");
  while (items.length > 0 && measure(items, partial) > limit) {
    items.shift();
    dropped += 1;
    partial = true;
  }
  const bytes = measure(items, partial);
  return { items, partial, dropped, bytes };
}

// 解析标准 todo_list 文本为紧凑结构快照；未识别到任何有效待办行时返回 null。
export function parseTodoListSnapshot(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const entries = [];
  for (const line of rawText.split(/\r?\n/)) {
    let status = "";
    let title = "";
    const mBracket = TODO_BRACKET_RE.exec(line);
    if (mBracket) {
      const rawStatus = mBracket[1].toLowerCase();
      if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "finished") status = "completed";
      else if (rawStatus === "running" || rawStatus === "in_progress" || rawStatus === "in-progress" || rawStatus === "active") status = "running";
      else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "skipped") status = "cancelled";
      else status = "pending";
      title = mBracket[2].trim();
    } else {
      const mBox = TODO_CHECKBOX_RE.exec(line);
      if (mBox) {
        const mark = mBox[1].toLowerCase();
        if (mark === "x") status = "completed";
        else if (mark === "~" || mark === ">") status = "running";
        else if (mark === "-") status = "cancelled";
        else status = "pending";
        title = mBox[2].trim();
      }
    }
    if (!status || !title) continue;
    entries.push({ status, title: title.replace(/\s+/g, " ").trim() });
  }
  if (!entries.length) return null;
  let completed = 0;
  let activeTitle = "";
  for (const e of entries) {
    if (e.status === "completed") completed += 1;
    if (!activeTitle && e.status === "running") activeTitle = e.title;
  }
  const total = entries.length;
  const structureSig = entries.map((e) => `${e.status[0]}:${e.title}`).join("\n");
  const signature = sha256Hex(`${completed}/${total}\0${activeTitle}\0${structureSig}`, 16);
  return { completed, total, activeTitle, signature };
}

export function formatTodoMilestoneText({ completed, total, activeTitle = "", maxChars = T3_TRANSCRIPT_MAX_CHARS } = {}) {
  const safeTotal = Math.max(1, Math.min(999, Math.trunc(Number(total) || 1)));
  const safeCompleted = Math.max(0, Math.min(safeTotal, Math.trunc(Number(completed) || 0)));
  if (safeCompleted >= safeTotal) {
    return truncateWithoutSplittingRedacted(`计划进度：已完成 ${safeCompleted}/${safeTotal} 项`, maxChars);
  }
  const rawTitle = typeof activeTitle === "string" ? activeTitle.trim() : "";
  const safeTitle = rawTitle ? sanitizeTranscriptText(rawTitle, MILESTONE_TITLE_MAX_CHARS) : "";
  if (safeTitle) {
    return truncateWithoutSplittingRedacted(`计划进度（${safeCompleted}/${safeTotal}）：进行中「${safeTitle}」`, maxChars);
  }
  return truncateWithoutSplittingRedacted(`计划进度：已完成 ${safeCompleted}/${safeTotal} 项`, maxChars);
}

// 严格白名单投影 subagent：仅读取标题与状态，绝不触碰 text/output/prompt/content 正文。
export function parseSubagentMilestone(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rawStatus = String(entry.status ?? entry.state ?? "").trim().toLowerCase();
  let status = "";
  if (["running", "working", "queued", "pending", "started", "in_progress", "submitted"].includes(rawStatus)) {
    status = "started";
  } else if (["completed", "done", "succeeded", "finished"].includes(rawStatus)) {
    status = "completed";
  } else if (["failed", "error"].includes(rawStatus)) {
    status = "failed";
  } else if (["interrupted", "canceled", "cancelled", "aborted"].includes(rawStatus)) {
    status = "interrupted";
  } else {
    return null;
  }
  const rawTitle = entry.title ?? entry.label ?? entry.taskTitle ?? entry.task_title ?? entry.name ?? "";
  const title = typeof rawTitle === "string" ? rawTitle.replace(/\s+/g, " ").trim().slice(0, MILESTONE_TITLE_MAX_CHARS) : "";
  return {
    status,
    title,
    terminal: status !== "started",
  };
}

export function formatSubagentMilestoneText({ status, title = "", maxChars = T3_TRANSCRIPT_MAX_CHARS } = {}) {
  const label = SUBAGENT_STATUS_LABELS[String(status || "").trim().toLowerCase()];
  if (!label) return "";
  const rawTitle = typeof title === "string" ? title.trim() : "";
  const safeTitle = rawTitle ? sanitizeTranscriptText(rawTitle, MILESTONE_TITLE_MAX_CHARS) : "";
  if (safeTitle) {
    return truncateWithoutSplittingRedacted(`${label}：${safeTitle}`, maxChars);
  }
  return truncateWithoutSplittingRedacted(label, maxChars);
}

// 服务端工作态里程碑严格校验：忽略任何客户端传入的 text/body/kind/evidence，完全基于结构化白名单字段重建文本。
export function normalizeServerMilestoneItems(
  rawItems,
  { maxItems = T3_TRANSCRIPT_WORKING_MAX_ITEMS, maxChars = T3_TRANSCRIPT_MAX_CHARS, nowMs = Date.now() } = {}
) {
  if (!Array.isArray(rawItems)) {
    return { ok: false, code: "invalid_milestones", error: "items 必须是数组", items: [] };
  }
  const safeMax = Math.max(1, Math.min(T3_TRANSCRIPT_WORKING_MAX_ITEMS, Math.trunc(Number(maxItems) || T3_TRANSCRIPT_WORKING_MAX_ITEMS)));
  if (rawItems.length > safeMax) {
    return { ok: false, code: "too_many_excerpts", error: `单批工作态里程碑不能超过 ${safeMax} 条`, items: [] };
  }
  const seenKeys = new Set();
  const seenTexts = new Set();
  const items = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, code: "invalid_milestones", error: "里程碑条目必须是对象", items: [] };
    }
    if (typeof raw.type !== "string") {
      return { ok: false, code: "invalid_milestones", error: "工作态仅允许提交 todo_list 或 subagent 结构化里程碑", items: [] };
    }
    const type = raw.type.trim().toLowerCase();
    let safeText = "";
    if (type === "todo_list") {
      if (
        typeof raw.total !== "number" ||
        typeof raw.completed !== "number" ||
        !Number.isInteger(raw.total) ||
        raw.total < 1 ||
        raw.total > 999 ||
        !Number.isInteger(raw.completed) ||
        raw.completed < 0 ||
        raw.completed > raw.total
      ) {
        return { ok: false, code: "invalid_milestones", error: "todo_list 计数无效", items: [] };
      }
      const total = raw.total;
      const completed = raw.completed;
      if (raw.active_title !== undefined && raw.active_title !== null && typeof raw.active_title !== "string") {
        return { ok: false, code: "invalid_milestones", error: "todo_list active_title 必须为字符串", items: [] };
      }
      safeText = formatTodoMilestoneText({
        completed,
        total,
        activeTitle: typeof raw.active_title === "string" ? raw.active_title : "",
        maxChars,
      });
    } else if (type === "subagent") {
      if (typeof raw.status !== "string") {
        return { ok: false, code: "invalid_milestones", error: "subagent status 无效", items: [] };
      }
      const status = raw.status.trim().toLowerCase();
      if (!SUBAGENT_STATUS_LABELS[status]) {
        return { ok: false, code: "invalid_milestones", error: "subagent status 无效", items: [] };
      }
      if (raw.title !== undefined && raw.title !== null && typeof raw.title !== "string") {
        return { ok: false, code: "invalid_milestones", error: "subagent title 必须为字符串", items: [] };
      }
      safeText = formatSubagentMilestoneText({
        status,
        title: typeof raw.title === "string" ? raw.title : "",
        maxChars,
      });
    } else {
      return { ok: false, code: "invalid_milestones", error: "工作态仅允许提交 todo_list 或 subagent 结构化里程碑", items: [] };
    }
    if (!safeText) continue;
    const rawMsgKey = typeof raw.msg_key === "string" ? raw.msg_key.trim() : "";
    const msgKey = SAFE_MSG_KEY_RE.test(rawMsgKey) ? rawMsgKey : `ms:${sha256Hex(`${type}\0${safeText}`, 24)}`;
    if (seenKeys.has(msgKey) || seenTexts.has(safeText)) continue;
    seenKeys.add(msgKey);
    seenTexts.add(safeText);
    const rawSeq = raw.seq;
    const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq >= 0 && rawSeq <= 99
      ? Math.trunc(rawSeq)
      : items.length;
    const sourceTime = parseValidIsoTime(raw.source_time, { nowMs });
    items.push({
      type,
      text: safeText,
      msg_key: msgKey,
      seq,
      milestone: true,
      has_source_time: Boolean(sourceTime),
      ...(sourceTime ? { source_time: sourceTime } : {}),
    });
  }
  return { ok: true, items };
}

function normalizeWakeTitle(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^["“”']+|["“”']+$/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function isInternalWakeNotification(entry, { knownSubagentTitles, prevRunHadDelegation }) {
  const type = String(entry?.type || "").trim().toLowerCase();
  if (type !== "notification") return false;
  const text = typeof entry?.text === "string" ? entry.text : "";
  const mDelegated = INTERNAL_WAKE_TEXT_RE.exec(text);
  if (mDelegated) {
    // 严格要求标题命中已确认轮次派发过的 subagent，严禁误晋升历史遗留或第三方子任务完成通知。
    const wokeTitle = normalizeWakeTitle(mDelegated[1]);
    return knownSubagentTitles.size > 0 && Boolean(wokeTitle) && knownSubagentTitles.has(wokeTitle);
  }
  if (BACKGROUND_WAKE_TEXT_RE.test(text)) {
    return true;
  }
  const notifKind = String(entry?.notificationType ?? entry?.notification_type ?? entry?.source ?? "").trim().toLowerCase();
  if (notifKind === "background_activity") {
    return true;
  }
  if (notifKind === "delegated_task" || notifKind === "subagent_finished") {
    const rawExplicitTitle = entry?.title ?? entry?.taskTitle ?? entry?.task_title ?? "";
    const explicitTitle = typeof rawExplicitTitle === "string" ? normalizeWakeTitle(rawExplicitTitle) : "";
    if (explicitTitle) {
      return knownSubagentTitles.size > 0 && knownSubagentTitles.has(explicitTitle);
    }
    return Boolean(prevRunHadDelegation);
  }
  return false;
}

// 正向因果证明追踪器：严禁仅凭连续 ordinal 区间授权。
// 必须连续无缺口看到新轮次首条为 T3 内部唤醒 notification，且该轮无外部 user_message，才晋升进 confirmedRuns。
export function createT3CausalTracker({
  threadId = "",
  seedRunIds = [],
  startPosition = -1,
  clientRequestIds = [],
} = {}) {
  const seedRaw = new Set();
  const seedDecoded = new Set();
  const confirmedRaw = new Set();
  const confirmedDecoded = new Set();
  const delegatedChainRaw = new Set();
  const delegatedChainDecoded = new Set();
  const delegatedParentRaw = new Set();
  const delegatedParentDecoded = new Set();
  const ownRequestIds = new Set();
  const runFirstSeenType = new Map();
  const runSawForeignUser = new Set();
  const runHadSubagent = new Set();
  const knownSubagentTitles = new Set();
  const revokedDecoded = new Set();

  let cursor = Number.isInteger(startPosition) ? startPosition : -1;
  let halted = false;
  let haltReason = "";
  // 区分永久性不完整（分页缺口/缺 position/truncated/边界不明）与瞬态 hasMore（扫完下一页后清零）。
  let permanentPartial = false;
  let hasMoreRemaining = false;
  let lastRunKey = "";
  let lastRunRaw = "";
  const isPartial = () => Boolean(permanentPartial || hasMoreRemaining);

  const addToPair = (rawSet, decodedSet, raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return false;
    const decoded = safeDecodeRunId(s);
    const isNew = !decodedSet.has(decoded);
    rawSet.add(s);
    if (decoded) decodedSet.add(decoded);
    return isNew;
  };
  const removeFromPair = (rawSet, decodedSet, raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return false;
    const decoded = safeDecodeRunId(s);
    let removed = false;
    for (const v of [...rawSet]) {
      if (v === s || (decoded && safeDecodeRunId(v) === decoded)) {
        rawSet.delete(v);
        removed = true;
      }
    }
    if (decoded && decodedSet.delete(decoded)) removed = true;
    return removed;
  };
  const addOwnClientRequestId = (id) => {
    const s = String(id ?? "").trim();
    if (s) ownRequestIds.add(s);
  };
  const extractThreadSendRequestId = (rawId) => {
    if (typeof rawId !== "string") return "";
    const marker = ":thread-send:";
    const idx = rawId.lastIndexOf(marker);
    if (idx < 0) return "";
    return rawId.slice(idx + marker.length).trim();
  };
  const isOwnUserMessage = (entry, runKey) => {
    const reqId = typeof entry?.clientRequestId === "string"
      ? entry.clientRequestId.trim()
      : (typeof entry?.client_request_id === "string" ? entry.client_request_id.trim() : "");
    if (reqId && ownRequestIds.has(reqId)) return true;
    // 真实 T3 MCP 的 user_message 可能不带顶层 clientRequestId，而编在 messageId/itemId 尾部 ":thread-send:<id>"。
    for (const field of ["messageId", "message_id", "itemId", "item_id"]) {
      const suffix = extractThreadSendRequestId(entry?.[field]);
      if (!suffix) continue;
      if (ownRequestIds.has(suffix)) return true;
      try {
        const decoded = decodeURIComponent(suffix);
        if (decoded && ownRequestIds.has(decoded)) return true;
      } catch {}
    }
    // 本任务直接拿到的种子 runId 对应的用户首条输入归属本任务（即便旧版 T3 回显省略了 clientRequestId）。
    if (runKey && seedDecoded.has(runKey)) return true;
    return false;
  };
  const halt = (reason) => {
    if (!halted) {
      halted = true;
      haltReason = String(reason || "causal_halted");
    }
  };
  const addSeedRunId = (runId) => {
    const s = String(runId ?? "").trim();
    if (!s) return false;
    const decoded = safeDecodeRunId(s);
    revokedDecoded.delete(decoded);
    addToPair(seedRaw, seedDecoded, s);
    return addToPair(confirmedRaw, confirmedDecoded, s);
  };
  const setBoundaryUnknown = () => {
    permanentPartial = true;
    halt("boundary_unknown");
  };

  for (const rid of Array.isArray(seedRunIds) ? seedRunIds : []) addSeedRunId(rid);
  for (const reqId of Array.isArray(clientRequestIds) ? clientRequestIds : []) addOwnClientRequestId(reqId);

  const ingestPage = ({ items = [], earlierPosition = null, hasMore = false, truncated = false } = {}) => {
    const newlyConfirmedRunIds = [];
    const promotedRunIds = [];
    const revokedRunIds = [];
    const newlySeenItems = [];
    hasMoreRemaining = Boolean(hasMore);
    if (truncated) permanentPartial = true;

    const list = Array.isArray(items) ? items : [];
    const hasEarlier = earlierPosition !== undefined && earlierPosition !== null && earlierPosition !== "";
    // 若起点尚无已验证游标且响应自带 earlierPosition，则说明早期条目已截断，无法连续证明新轮次来源。
    if (hasEarlier && list.length > 0) {
      const firstIntPos = list.find((it) => Number.isInteger(it?.position) && it.position >= 0)?.position;
      if (firstIntPos !== undefined && firstIntPos > cursor + 1) {
        permanentPartial = true;
        halt("pagination_gap");
      }
    }

    // 仅按整数 position 升序消费新条目，遇到非整数 position 或跳号立即熔断。
    const withPos = [];
    let sawMissingPos = false;
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (!Number.isInteger(item.position) || item.position < 0) {
        sawMissingPos = true;
        continue;
      }
      withPos.push(item);
    }
    if (sawMissingPos) {
      permanentPartial = true;
      halt("missing_position");
    }
    withPos.sort((a, b) => a.position - b.position);

    for (const item of withPos) {
      if (item.position <= cursor) continue;
      if (item.position > cursor + 1) {
        // 分页缺口：跳过了一个或多个条目，无法验证中间是否发生第三方插话。
        permanentPartial = true;
        halt("pagination_gap");
      }
      cursor = item.position;
      newlySeenItems.push(item);

      const rawType = String(item.type || "").trim().toLowerCase();
      const rawRole = String(item.role || "").trim().toLowerCase();
      const rawRunId = String(item.runId ?? item.run_id ?? "").trim();
      const runKey = rawRunId ? safeDecodeRunId(rawRunId) : "";
      const isUserMsg = rawType === "user_message" || (!rawType && rawRole === "user");

      if (isUserMsg) {
        if (!isOwnUserMessage(item, runKey)) {
          // 遇到非本任务 clientRequestId 发起的用户消息（如桌面端插话）：立即熔断并撤销非种子晋升轮。
          if (runKey) runSawForeignUser.add(runKey);
          halt("foreign_user_message");
          if (runKey && !seedDecoded.has(runKey) && confirmedDecoded.has(runKey)) {
            removeFromPair(confirmedRaw, confirmedDecoded, rawRunId);
            removeFromPair(delegatedChainRaw, delegatedChainDecoded, rawRunId);
            revokedDecoded.add(runKey);
            revokedRunIds.push(rawRunId);
          }
          lastRunKey = runKey;
          lastRunRaw = rawRunId;
          continue;
        }
        // 本任务自有 clientRequestId（含 :thread-send: 精确匹配）对应的 queued steer 轮次可直接确认为己方运行，避免误报 unproven_run_origin。
        if (runKey && !halted && !revokedDecoded.has(runKey) && !runSawForeignUser.has(runKey)) {
          if (addToPair(confirmedRaw, confirmedDecoded, rawRunId)) {
            newlyConfirmedRunIds.push(rawRunId);
          }
        }
      }

      if (!runKey) {
        // 新位置条目缺少 runId，无法验证轮次归属，保守熔断后续晋升。
        halt("missing_run_id");
        continue;
      }

      const isFirstInRun = !runFirstSeenType.has(runKey);
      if (isFirstInRun) {
        runFirstSeenType.set(runKey, rawType || rawRole || "unknown");
      }

      if (confirmedDecoded.has(runKey)) {
        if (rawType === "subagent") {
          runHadSubagent.add(runKey);
          const sub = parseSubagentMilestone(item);
          if (sub?.title) knownSubagentTitles.add(normalizeWakeTitle(sub.title));
        }
        lastRunKey = runKey;
        lastRunRaw = rawRunId;
        continue;
      }

      if (halted || revokedDecoded.has(runKey) || runSawForeignUser.has(runKey)) {
        lastRunKey = runKey;
        lastRunRaw = rawRunId;
        continue;
      }

      // 正向因果晋升：仅当本轮首条就是 T3 内部唤醒 notification，且紧承已确认轮次无缺口无外部用户消息。
      const prevConfirmed = Boolean(lastRunKey && confirmedDecoded.has(lastRunKey));
      const prevHadDelegation = Boolean(lastRunKey && runHadSubagent.has(lastRunKey));
      if (
        isFirstInRun &&
        prevConfirmed &&
        isInternalWakeNotification(item, { knownSubagentTitles, prevRunHadDelegation: prevHadDelegation })
      ) {
        addToPair(delegatedParentRaw, delegatedParentDecoded, lastRunRaw);
        addToPair(delegatedChainRaw, delegatedChainDecoded, rawRunId);
        if (addToPair(confirmedRaw, confirmedDecoded, rawRunId)) {
          newlyConfirmedRunIds.push(rawRunId);
          promotedRunIds.push(rawRunId);
        }
        lastRunKey = runKey;
        lastRunRaw = rawRunId;
        continue;
      }

      // 无法证明来源的未知新轮次：立即停止扩展 confirmedRuns。
      if (isFirstInRun) {
        halt("unproven_run_origin");
      }
      lastRunKey = runKey;
      lastRunRaw = rawRunId;
    }

    return {
      newlyConfirmedRunIds,
      promotedRunIds,
      revokedRunIds,
      newlySeenItems,
      halted,
      haltReason,
      partial: isPartial(),
      cursor,
    };
  };

  const getConfirmedRunIds = () => [...confirmedRaw];
  const getDelegatedIntermediateRunIds = (finalRunId = "") => {
    const finalKey = finalRunId ? safeDecodeRunId(String(finalRunId).trim()) : "";
    const out = [];
    const seen = new Set();
    for (const rid of [...delegatedParentRaw, ...delegatedChainRaw]) {
      const decoded = safeDecodeRunId(rid);
      if (!decoded || seen.has(decoded)) continue;
      if (!confirmedDecoded.has(decoded)) continue;
      if (finalKey && decoded === finalKey) continue;
      seen.add(decoded);
      out.push(rid);
    }
    return out;
  };
  const getState = () => ({
    threadId: String(threadId || "").trim(),
    cursor,
    halted,
    haltReason,
    partial: isPartial(),
    confirmedRunIds: getConfirmedRunIds(),
    delegatedChainRunIds: [...delegatedChainRaw],
    delegatedParentRunIds: [...delegatedParentRaw],
  });

  return {
    addSeedRunId,
    addOwnClientRequestId,
    setBoundaryUnknown,
    halt,
    ingestPage,
    getConfirmedRunIds,
    getDelegatedIntermediateRunIds,
    getState,
    isConfirmed: (runId) => matchesAllowedRunId(runId, confirmedDecoded),
  };
}
