// 共享 T3 执行过程摘录纯函数模块（零依赖，供 T3McpTransport、DeviceDaemon、TaskService 与 task-present 共用）。
// 安全边界：
// 1. 严格按本次任务实际获得的运行 ID 集合归属（缺 runId 一律弃用，绝不凭 latestRunId/线程 ID/时间戳猜测）；
// 2. 只收已完成的公开阶段性助手文本，排除隐藏思考、工具、用户、继承、旧轮、截断片段与最终答复；
// 3. 先脱敏再截断，绝不腰斩 [REDACTED]，服务端会再次校验脱敏；
// 4. 零新列区分原始时间与采集时间：通过服务端保留 dedupe_key 前缀编码顺序与时间来源标记。

import crypto from "node:crypto";
import { redactSensitiveText, safeDecodeRunId } from "./receipt.mjs";

export const T3_TRANSCRIPT_MAX_ITEMS = 10;
export const T3_TRANSCRIPT_MAX_CHARS = 240;
export const T3_TRANSCRIPT_BATCH_MAX_BYTES = 32 * 1024;
export const T3_TRANSCRIPT_DEDUPE_PREFIX = "sys:runtime_transcript:";
export const T3_TRANSCRIPT_GRANT_TTL_MS = 60_000;
export const T3_TRANSCRIPT_GRANT_MAX_ENTRIES = 2000;

const RESERVED_DEDUPE_KEY_RE = /^sys:runtime_transcript:([a-f0-9]{8}):(\d{2}):([tc]):([a-f0-9]{16})(?::(p))?$/;
const SAFE_MSG_KEY_RE = /^[A-Za-z0-9:._-]{1,64}$/;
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
} = {}) {
  const attemptHash8 = sha256Hex(`${String(taskId ?? "")}\0${String(attemptId ?? "")}`, 8);
  const seq2 = String(Math.min(99, Math.max(0, Math.trunc(Number(seq) || 0)))).padStart(2, "0");
  const timeFlag = hasSourceTime ? "t" : "c";
  const identity = String(msgKey || "").trim() || `${seq2}\0${String(text ?? "")}`;
  const msgHash16 = sha256Hex(identity, 16);
  return `${T3_TRANSCRIPT_DEDUPE_PREFIX}${attemptHash8}:${seq2}:${timeFlag}:${msgHash16}${partial ? ":p" : ""}`;
}

export function parseTranscriptDedupeMeta(dedupeKey) {
  const s = String(dedupeKey ?? "").trim();
  const m = RESERVED_DEDUPE_KEY_RE.exec(s);
  if (!m) return null;
  return {
    seq: Number(m[2]),
    time_source: m[3] === "t" ? "message" : "captured",
    ...(m[5] === "p" ? { partial: true } : {}),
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
function truncateWithoutSplittingRedacted(text, maxChars) {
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

function isAllowedTranscriptEntry(entry, { isItemsSource, allowedRunIds, threadId }) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, reason: "invalid_entry" };
  }
  // 必须具备明确 runId 且落在本次任务实际获得的运行 ID 集合内；缺失 runId 一律保守弃用。
  const itemRunId = String(entry.runId ?? entry.run_id ?? "").trim();
  if (!itemRunId) return { ok: false, reason: "missing_run_id" };
  if (!matchesAllowedRunId(itemRunId, allowedRunIds)) return { ok: false, reason: "other_run" };

  if (entry.inherited === true) return { ok: false, reason: "inherited" };
  if (entry.hidden === true || entry.internal === true) return { ok: false, reason: "non_public" };
  if (entry.textTruncated === true || entry.text_truncated === true) {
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
    isCompleted = true,
    preAnswerBoundary = null,
    maxItems = T3_TRANSCRIPT_MAX_ITEMS,
    maxChars = T3_TRANSCRIPT_MAX_CHARS,
    nowMs = Date.now(),
  } = {}
) {
  const allowedSet = normalizeRunIdSet(allowedRunIds);
  const skippedReasons = {};
  const bumpSkip = (reason) => {
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  };
  if (allowedSet.size === 0) {
    bumpSkip("missing_run_ids");
    return { items: [], totalCandidates: 0, partial: false, skippedReasons };
  }
  if (!readRes || typeof readRes !== "object") {
    bumpSkip("missing_read_result");
    return { items: [], totalCandidates: 0, partial: false, skippedReasons };
  }

  const hasItems = Array.isArray(readRes.items) && readRes.items.length > 0;
  // CLI messages[] 无 status 字段：失败/中断且无完成证据时保守不采集任何片段。
  if (!hasItems && !isCompleted) {
    bumpSkip("cli_unconfirmed_completion");
    return { items: [], totalCandidates: 0, partial: false, skippedReasons };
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
    return { items: [], totalCandidates: 0, partial: false, skippedReasons };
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
  let partial = Boolean(readRes.truncated || readRes.hasMore || readRes.has_more || hasEarlierPosition);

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
