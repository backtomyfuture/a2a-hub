// 共享执行过程摘录与流式里程碑纯函数模块（零依赖，供 T3、Claude Code、Codex、DeviceDaemon、TaskService 与 task-present 共用）。
// 安全边界：
// 1. 严格白名单字段与保守纯文本净化：先剥离非嵌套思考块与协议控制行、拒收可疑标签/代码围栏/特殊 token、再脱敏、单行化、截断（不腰斩 [REDACTED]）；
// 2. 服务端二次校验并基于 dedupe_key 前缀编码顺序、里程碑与时间来源标记，零新列；
// 3. Claude/Codex 流式采集器按认领轮次隔离：工具请求不算成功、后台启动不算完成、嵌套与污染帧拒收、默认关闭时仅保留安全整数计数。

import crypto from "node:crypto";
import { redactSensitiveText, safeDecodeRunId } from "./receipt.mjs";

export const RUNTIME_TRANSCRIPT_MAX_ITEMS = 30;
export const RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS = 10;
export const RUNTIME_TRANSCRIPT_MAX_CHARS = 500;
export const RUNTIME_TRANSCRIPT_BATCH_MAX_BYTES = 64 * 1024;
export const RUNTIME_TRANSCRIPT_PARTIAL_NOTICE_TEXT = "部分过程记录因截断或数量上限未完整保存";
export const RUNTIME_TRANSCRIPT_DEDUPE_PREFIX = "sys:runtime_transcript:";
export const RUNTIME_TRANSCRIPT_GRANT_TTL_MS = 60_000;
export const RUNTIME_TRANSCRIPT_GRANT_MAX_ENTRIES = 2000;

export const MILESTONE_TITLE_MAX_CHARS = 120;
export const SUBAGENT_STATUS_LABELS = Object.freeze({
  started: "子任务启动",
  completed: "子任务完成",
  failed: "子任务失败",
  interrupted: "子任务中断",
});

const RESERVED_DEDUPE_KEY_RE = /^sys:runtime_transcript:([a-f0-9]{8}):(\d{2}):([tc]):([a-f0-9]{16})(?::(m))?(?::(p))?$/;
const SAFE_MSG_KEY_RE = /^[A-Za-z0-9:._-]{1,64}$/;
const SAFE_CORR_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
const PARTIAL_NOTICE_IDENTITY = "__partial_notice__";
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
const TOOL_OBJECT_KEYS = new Set(["tool", "tool_name", "toolname", "tool_call", "toolcall", "function_call", "functioncall", "arguments"]);
const MIN_VALID_TIME_MS = Date.UTC(2020, 0, 1);

const CLAUDE_TASK_CREATED_LINE_RE = /^Task #([A-Za-z0-9._-]{1,64}) created successfully(?:\b|$)/;
const MAX_STREAM_PENDING_TOOLS = 200;
const MAX_STREAM_CONFIRMED_TASKS = 200;
const MAX_STREAM_ACTIVE_SUBAGENTS = 100;
const MAX_STREAM_SEEN_TOOL_IDS = 500;
const MAX_STREAM_EXCLUDED_FINALS = 96;
const MAX_STREAM_SEEN_EXCERPTS = 256;
const MAX_STREAM_ECHO_HASHES = 128;
const MAX_STREAM_ECHO_SNIPPETS = 64;
const MAX_STREAM_SAFE_TEXT_INPUT_CHARS = 16_000;
const MAX_SAFE_COUNT_VALUE = 999_999;

export const SAFE_PROGRESS_COUNT_KEYS = Object.freeze([
  "tool_calls",
  "commentary_count",
  "todo_completed",
  "todo_total",
  "subagents_started",
  "subagents_completed",
  "subagents_failed",
]);

export function sha256Hex(input, len = 16) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex").slice(0, len);
}

export function isReservedTranscriptDedupeKey(dedupeKey) {
  return String(dedupeKey ?? "").trim().toLowerCase().startsWith(RUNTIME_TRANSCRIPT_DEDUPE_PREFIX);
}

export function isRuntimeTranscriptActivity(activity) {
  if (!activity || typeof activity !== "object") return false;
  return activity.kind === "system" && isReservedTranscriptDedupeKey(activity.dedupe_key);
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
  return `${RUNTIME_TRANSCRIPT_DEDUPE_PREFIX}${attemptHash8}:${seq2}:${timeFlag}:${msgHash16}${milestone ? ":m" : ""}${partial ? ":p" : ""}`;
}

export function buildTranscriptPartialNoticeKey({ taskId, attemptId } = {}) {
  return buildTranscriptDedupeKey({
    taskId,
    attemptId,
    seq: 99,
    hasSourceTime: false,
    msgKey: PARTIAL_NOTICE_IDENTITY,
    text: RUNTIME_TRANSCRIPT_PARTIAL_NOTICE_TEXT,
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

export function normalizeCompareText(raw) {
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
  const limit = Number.isFinite(Number(maxChars)) ? Math.trunc(Number(maxChars)) : RUNTIME_TRANSCRIPT_MAX_CHARS;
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
export function sanitizeTranscriptText(raw, maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS) {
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

// 服务端二次归一化与脱敏校验：只接受受限白名单字段，忽略客户端任何 kind/evidence/actor_id/dedupe_key/state。
export function normalizeServerTranscriptItems(
  rawItems,
  { maxItems = RUNTIME_TRANSCRIPT_MAX_ITEMS, maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS, nowMs = Date.now() } = {}
) {
  if (!Array.isArray(rawItems)) {
    return { ok: false, code: "invalid_excerpts", error: "items 必须是数组", items: [] };
  }
  const safeMax = Math.max(1, Math.min(RUNTIME_TRANSCRIPT_MAX_ITEMS, Math.trunc(Number(maxItems) || RUNTIME_TRANSCRIPT_MAX_ITEMS)));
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
export function trimTranscriptBatchToBytes(payload = {}, maxBytes = RUNTIME_TRANSCRIPT_BATCH_MAX_BYTES) {
  const limit = Math.max(256, Math.trunc(Number(maxBytes) || RUNTIME_TRANSCRIPT_BATCH_MAX_BYTES));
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

export function formatTodoMilestoneText({ completed, total, activeTitle = "", maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS } = {}) {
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

export function formatSubagentMilestoneText({ status, title = "", maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS } = {}) {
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
  { maxItems = RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS, maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS, nowMs = Date.now() } = {}
) {
  if (!Array.isArray(rawItems)) {
    return { ok: false, code: "invalid_milestones", error: "items 必须是数组", items: [] };
  }
  const safeMax = Math.max(1, Math.min(RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS, Math.trunc(Number(maxItems) || RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS)));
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

// 清洗基础心跳安全计数：仅保留白名单非负整数，缺少确认总数时绝不输出 todo_completed / todo_total。
export function sanitizeSafeProgressCounts(rawCounts) {
  if (!rawCounts || typeof rawCounts !== "object" || Array.isArray(rawCounts)) return null;
  const out = {};
  for (const key of SAFE_PROGRESS_COUNT_KEYS) {
    const val = rawCounts[key];
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) continue;
    const clamped = Math.min(MAX_SAFE_COUNT_VALUE, val);
    if (clamped > 0 || key === "todo_completed") out[key] = clamped;
  }
  if (!out.todo_total || out.todo_total < 1) {
    delete out.todo_total;
    delete out.todo_completed;
  } else {
    out.todo_completed = Math.max(0, Math.min(out.todo_total, out.todo_completed || 0));
  }
  return Object.keys(out).length > 0 ? out : null;
}

function isPlainObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function normalizeSafeCorrId(raw) {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return String(raw);
  }
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  return SAFE_CORR_ID_RE.test(s) ? s : "";
}

function safeShortTitle(raw, { isExcludedEcho = null } = {}) {
  return sanitizeSafeMilestoneTitle(raw, { isExcludedEcho });
}

function isNestedStreamFrame(ev, classified) {
  if (classified?.isNested) return true;
  if (!isPlainObj(ev)) return false;
  if (ev.is_sidechain === true || ev.isSidechain === true) return true;
  const p = ev.parent_tool_use_id;
  if (p !== undefined && p !== null && p !== false) {
    if (typeof p === "string") return p.trim().length > 0;
    return true;
  }
  return false;
}

function normalizeClaudeTodoWriteSnapshot(rawTodos, { captureTitle = false, isExcludedEcho = null } = {}) {
  if (!Array.isArray(rawTodos) || rawTodos.length === 0 || rawTodos.length > 999) return null;
  let completed = 0;
  let activeTitle = "";
  const sigParts = [];
  for (const item of rawTodos) {
    if (!isPlainObj(item)) return null;
    const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
    let status = "";
    if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "finished") status = "completed";
    else if (rawStatus === "in_progress" || rawStatus === "in-progress" || rawStatus === "running") status = "running";
    else if (rawStatus === "pending" || rawStatus === "todo" || rawStatus === "queued") status = "pending";
    else return null;
    if (status === "completed") completed += 1;
    const rawTitle = typeof item.content === "string" && item.content.trim()
      ? item.content
      : (typeof item.activeForm === "string" ? item.activeForm : (typeof item.title === "string" ? item.title : ""));
    const cleanTitle = captureTitle ? safeShortTitle(rawTitle, { isExcludedEcho }) : "";
    if (status === "running" && !activeTitle && cleanTitle) activeTitle = cleanTitle;
    sigParts.push(`${status[0]}:${sha256Hex(rawTitle || "", 8)}`);
  }
  const total = rawTodos.length;
  const signature = sha256Hex(`${completed}/${total}\0${sigParts.join(",")}`, 16);
  return { completed, total, activeTitle, signature };
}

function normalizeCodexTodoListSnapshot(rawItems, { captureTitle = false, isExcludedEcho = null } = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 999) return null;
  let completed = 0;
  let activeTitle = "";
  const sigParts = [];
  for (const item of rawItems) {
    if (!isPlainObj(item) || typeof item.completed !== "boolean" || typeof item.text !== "string") return null;
    const done = item.completed === true;
    if (done) completed += 1;
    const cleanTitle = captureTitle ? safeShortTitle(item.text, { isExcludedEcho }) : "";
    if (!done && !activeTitle && cleanTitle) activeTitle = cleanTitle;
    sigParts.push(`${done ? "c" : "p"}:${sha256Hex(item.text, 8)}`);
  }
  const total = rawItems.length;
  const signature = sha256Hex(`${completed}/${total}\0${sigParts.join(",")}`, 16);
  return { completed, total, activeTitle, signature };
}

function normalizeClaudeTaskStatus(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "completed" || s === "done" || s === "finished") return "completed";
  if (s === "in_progress" || s === "in-progress" || s === "running") return "running";
  if (s === "pending" || s === "todo" || s === "open") return "pending";
  if (s === "deleted" || s === "removed") return "deleted";
  return "";
}

function extractConfirmedTaskCreateId(part, evToolResult) {
  if (isPlainObj(evToolResult)) {
    const id = normalizeSafeCorrId(evToolResult.task?.id ?? evToolResult.id);
    if (id) return id;
  }
  const content = part?.content;
  if (isPlainObj(content)) {
    const id = normalizeSafeCorrId(content.task?.id ?? content.id);
    if (id) return id;
  }
  let text = "";
  if (typeof content === "string") {
    text = content.trim();
  } else if (Array.isArray(content) && content.length === 1 && isPlainObj(content[0]) && content[0].type === "text" && typeof content[0].text === "string") {
    text = content[0].text.trim();
  }
  if (!text || text.length > 4096) return "";
  if (text[0] === "{") {
    try {
      const obj = JSON.parse(text);
      if (isPlainObj(obj)) {
        const id = normalizeSafeCorrId(obj.task?.id ?? obj.id);
        if (id) return id;
      }
    } catch {}
    return "";
  }
  const m = CLAUDE_TASK_CREATED_LINE_RE.exec(text);
  return m ? normalizeSafeCorrId(m[1]) : "";
}

function mapSubagentTerminalStatus(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (["completed", "done", "succeeded", "finished"].includes(s)) return "completed";
  if (["failed", "error"].includes(s)) return "failed";
  if (["interrupted", "canceled", "cancelled", "stopped", "aborted"].includes(s)) return "interrupted";
  return "";
}

function setBoundedMap(map, key, val, limit, onEvict = null) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    if (onEvict) onEvict(oldest);
  }
}

function addBoundedSet(set, val, limit) {
  if (set.has(val)) return false;
  set.add(val);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return true;
}

// 规范化回显排除器：同时覆盖任务输入、当前轮实际提示词与纠偏输入（含按行归一化与主要输入双向包含），
// 防止模型回显业务输入污染过程摘录或里程碑标题，同时保持有界 O(1) 内存。
export function createEchoExclusionMatcher(excludedInputs = null) {
  const exactHashes = new Set();
  const primarySnippets = new Set();
  const maxInputChars = MAX_STREAM_SAFE_TEXT_INPUT_CHARS * 4;

  const pushExact = (normText) => {
    if (!normText) return;
    addBoundedSet(exactHashes, sha256Hex(normText, 24), MAX_STREAM_ECHO_HASHES);
  };
  const pushSnippet = (normText) => {
    if (!normText || normText.length < 8 || normText.length > 4000) return;
    addBoundedSet(primarySnippets, normText, MAX_STREAM_ECHO_SNIPPETS);
  };
  const ingestOne = (raw, isPrimary) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const bounded = raw.length > maxInputChars ? raw.slice(0, maxInputChars) : raw;
    const fullNorm = normalizeCompareText(bounded);
    if (!fullNorm) return;
    pushExact(fullNorm);
    const safeFull = sanitizeTranscriptText(bounded, maxInputChars);
    if (safeFull) pushExact(normalizeCompareText(safeFull));
    if (isPrimary) pushSnippet(fullNorm);
    const minLineLen = isPrimary ? 6 : 8;
    for (const rawLine of bounded.split(/\r?\n/)) {
      const stripped = rawLine.replace(/^\s*[-*+]\s+/, "");
      const lineNorm = normalizeCompareText(stripped);
      if (!lineNorm || lineNorm.length < minLineLen) continue;
      pushExact(lineNorm);
      if (isPrimary) pushSnippet(lineNorm);
    }
  };

  if (Array.isArray(excludedInputs)) {
    for (const raw of excludedInputs) ingestOne(raw, true);
  } else if (isPlainObj(excludedInputs)) {
    for (const raw of Array.isArray(excludedInputs.primaryInputs) ? excludedInputs.primaryInputs : []) {
      ingestOne(raw, true);
    }
    for (const raw of Array.isArray(excludedInputs.promptInputs) ? excludedInputs.promptInputs : []) {
      ingestOne(raw, false);
    }
  }

  const isEcho = (candidateRaw) => {
    if (exactHashes.size === 0 && primarySnippets.size === 0) return false;
    if (typeof candidateRaw !== "string" || !candidateRaw.trim()) return false;
    const norm = normalizeCompareText(candidateRaw);
    if (!norm) return false;
    if (exactHashes.has(sha256Hex(norm, 24))) return true;
    for (const snip of primarySnippets) {
      if (norm.includes(snip)) return true;
      if (norm.length >= 16 && snip.includes(norm)) return true;
    }
    return false;
  };

  return { isEcho };
}

// 统一记录正式答复的比对哈希（原文规范化 + 净化完整版 + 净化截断版），
// 防止 commentary=<think>...</think>+长正文 绕过 >500 字截断后的排重泄露前 500 字。
export function addFinalCompareKeys(targetSet, rawText, maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS, maxSetSize = 0) {
  if (!targetSet || typeof rawText !== "string" || !rawText) return;
  const maxFull = MAX_STREAM_SAFE_TEXT_INPUT_CHARS * 4;
  const bounded = rawText.length > maxFull ? rawText.slice(0, maxFull) : rawText;
  const push = (val) => {
    if (!val) return;
    const h = sha256Hex(val, 24);
    if (maxSetSize > 0) addBoundedSet(targetSet, h, maxSetSize);
    else targetSet.add(h);
  };
  push(normalizeCompareText(bounded));
  const safeTrunc = sanitizeTranscriptText(bounded, maxChars);
  if (safeTrunc) push(safeTrunc);
  const safeFull = sanitizeTranscriptText(bounded, maxFull);
  if (safeFull) push(normalizeCompareText(safeFull));
}

// 发送前里程碑标题净化：严禁先截断破坏过滤；遇推理标签、残留标签、代码围栏、特殊 token、工具原文或回显则整体丢弃仅保留计数。
function sanitizeSafeMilestoneTitle(raw, { isExcludedEcho = null } = {}) {
  if (typeof raw !== "string") return "";
  if (raw.length > MAX_STREAM_SAFE_TEXT_INPUT_CHARS) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const decoded = decodeAngleEntities(trimmed);
  if (
    ANY_THINK_TAG_RE.test(decoded) ||
    CODE_FENCE_RE.test(decoded) ||
    SPECIAL_TOKEN_RE.test(decoded) ||
    RESIDUAL_TAG_RE.test(decoded) ||
    isPureToolPayload(trimmed)
  ) {
    return "";
  }
  if (typeof isExcludedEcho === "function" && isExcludedEcho(trimmed)) return "";
  const safe = sanitizeTranscriptText(trimmed, MILESTONE_TITLE_MAX_CHARS);
  if (!safe) return "";
  if (typeof isExcludedEcho === "function" && isExcludedEcho(safe)) return "";
  return safe;
}

// 设备端外发前结构化里程碑净化（零预截断破坏过滤，不可信标题回退为纯计数，不安全 msg_key 仅发哈希）。
export function sanitizeMilestoneForWire(raw, { isExcludedEcho = null, nowMs = Date.now() } = {}) {
  if (!isPlainObj(raw) || typeof raw.type !== "string") return null;
  const type = raw.type.trim().toLowerCase();
  const sourceTime = parseValidIsoTime(raw.source_time, { nowMs });
  let out = null;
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
      return null;
    }
    const safeTitle = typeof raw.active_title === "string"
      ? sanitizeSafeMilestoneTitle(raw.active_title, { isExcludedEcho })
      : "";
    out = {
      type: "todo_list",
      completed: raw.completed,
      total: raw.total,
      ...(safeTitle ? { active_title: safeTitle } : {}),
    };
  } else if (type === "subagent") {
    if (typeof raw.status !== "string") return null;
    const status = raw.status.trim().toLowerCase();
    if (!SUBAGENT_STATUS_LABELS[status]) return null;
    const safeTitle = typeof raw.title === "string"
      ? sanitizeSafeMilestoneTitle(raw.title, { isExcludedEcho })
      : "";
    out = {
      type: "subagent",
      status,
      ...(safeTitle ? { title: safeTitle } : {}),
    };
  } else {
    return null;
  }
  const rawMsgKey = typeof raw.msg_key === "string" ? raw.msg_key.trim() : "";
  const msgKeyIsSafe = Boolean(rawMsgKey && SAFE_MSG_KEY_RE.test(rawMsgKey) && redactSensitiveText(rawMsgKey) === rawMsgKey);
  const msgKey = msgKeyIsSafe
    ? rawMsgKey
    : `ms:${sha256Hex(rawMsgKey || JSON.stringify(out), 24)}`;
  return {
    ...out,
    msg_key: msgKey,
    ...(sourceTime ? { source_time: sourceTime } : {}),
  };
}

// Claude Code / Codex CLI 认领轮次级有界流式采集器：
// - 每个执行尝试独立创建，严禁跨任务、跨认领、跨重启或跨纠偏轮次复用候选内容；
// - 持久化关闭（enabled=false）时仅更新安全整数计数，不保存任何摘录文本、任务标题或子代理标题，也不触发 onMilestones；
// - 热关闭调用 stopAndClear() 立即锁存 stopped、清空全部缓存，本轮重开也不补传旧内容。
export function createStreamTranscriptCollector({
  source = "",
  enabled = false,
  maxItems = RUNTIME_TRANSCRIPT_MAX_ITEMS,
  maxChars = RUNTIME_TRANSCRIPT_MAX_CHARS,
  excludedInputs = null,
  nowMs = () => Date.now(),
  onMilestones = null,
  onTurnReset = null,
} = {}) {
  const normSource = String(source || "").trim().toLowerCase();
  const effSource = normSource === "claude" || normSource === "codex" ? normSource : "";
  const safeMaxItems = Math.max(1, Math.min(RUNTIME_TRANSCRIPT_MAX_ITEMS, Math.trunc(Number(maxItems) || RUNTIME_TRANSCRIPT_MAX_ITEMS)));
  const safeMaxChars = Math.max(16, Math.min(RUNTIME_TRANSCRIPT_MAX_CHARS, Math.trunc(Number(maxChars) || RUNTIME_TRANSCRIPT_MAX_CHARS)));
  const echoMatcher = createEchoExclusionMatcher(excludedInputs);

  let collectEnabled = Boolean(effSource && enabled);
  let stopped = false;
  let tainted = false;
  let partial = false;
  let hasEvents = false;
  let emittedMilestoneCount = 0;
  let seq = 0;
  let taskAggregateTainted = false;
  let lastTodoSig = "";

  const counts = {
    tool_calls: 0,
    commentary_count: 0,
    todo_completed: 0,
    todo_total: 0,
    subagents_started: 0,
    subagents_completed: 0,
    subagents_failed: 0,
  };

  let excerpts = [];
  const seenExcerptKeys = new Set();
  const seenExcerptTexts = new Set();
  const excludedFinals = new Set();
  const seenToolUseIds = new Set();
  const pendingTools = new Map();
  const confirmedTasks = new Map();
  const activeSubagents = new Map();
  const emittedMilestoneKeys = new Set();

  const canPersistContent = () => Boolean(collectEnabled && !stopped && !tainted);

  const clearCounts = () => {
    counts.tool_calls = 0;
    counts.commentary_count = 0;
    counts.todo_completed = 0;
    counts.todo_total = 0;
    counts.subagents_started = 0;
    counts.subagents_completed = 0;
    counts.subagents_failed = 0;
  };

  const clearPersistBuffers = () => {
    excerpts = [];
    seenExcerptKeys.clear();
    seenExcerptTexts.clear();
    emittedMilestoneKeys.clear();
    lastTodoSig = "";
    pendingTools.clear();
    confirmedTasks.clear();
    activeSubagents.clear();
    taskAggregateTainted = false;
  };

  const recordExcludedFinal = (rawText) => {
    addFinalCompareKeys(excludedFinals, rawText, safeMaxChars, MAX_STREAM_EXCLUDED_FINALS);
  };

  const isExcludedFinal = (compareText) => {
    if (!compareText) return true;
    return excludedFinals.has(sha256Hex(compareText, 24));
  };

  const emitMilestone = (milestone) => {
    if (!canPersistContent() || typeof onMilestones !== "function") return;
    if (!milestone || !milestone.msg_key) return;
    if (emittedMilestoneKeys.has(milestone.msg_key)) return;
    if (emittedMilestoneCount >= RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS) {
      partial = true;
      return;
    }
    const wireItem = sanitizeMilestoneForWire(milestone, { isExcludedEcho: echoMatcher.isEcho, nowMs: nowMs() });
    if (!wireItem) return;
    addBoundedSet(emittedMilestoneKeys, wireItem.msg_key, RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS * 4);
    emittedMilestoneCount += 1;
    try {
      onMilestones([wireItem]);
    } catch {}
  };

  const syncConfirmedTaskAggregate = (sourceTime = "") => {
    if (taskAggregateTainted) return;
    const total = confirmedTasks.size;
    if (total === 0) {
      counts.todo_total = 0;
      counts.todo_completed = 0;
      return;
    }
    let completed = 0;
    let activeTitle = "";
    const sigParts = [];
    for (const [id, entry] of confirmedTasks) {
      if (entry.status === "completed") completed += 1;
      if (entry.status === "running" && !activeTitle && entry.title) activeTitle = entry.title;
      sigParts.push(`${id}:${entry.status[0]}`);
    }
    counts.todo_total = total;
    counts.todo_completed = completed;
    if (!canPersistContent()) return;
    const sig = sha256Hex(`${completed}/${total}\0${sigParts.join(",")}`, 16);
    if (sig === lastTodoSig) return;
    lastTodoSig = sig;
    emitMilestone({
      type: "todo_list",
      completed,
      total,
      ...(activeTitle ? { active_title: activeTitle } : {}),
      msg_key: `todo:${sig}`,
      ...(sourceTime ? { source_time: sourceTime } : {}),
    });
  };

  const recordCommentaryExcerpt = (rawText, { msgId = "", sourceTime = "" } = {}) => {
    counts.commentary_count += 1;
    if (!canPersistContent()) return;
    if (typeof rawText !== "string" || !rawText.trim()) return;
    if (rawText.length > MAX_STREAM_SAFE_TEXT_INPUT_CHARS) {
      partial = true;
      return;
    }
    const compareText = normalizeCompareText(rawText);
    if (!compareText || echoMatcher.isEcho(rawText) || isExcludedFinal(compareText)) return;
    const safeText = sanitizeTranscriptText(rawText, safeMaxChars);
    if (!safeText || echoMatcher.isEcho(safeText)) return;
    const safeFull = sanitizeTranscriptText(rawText, MAX_STREAM_SAFE_TEXT_INPUT_CHARS * 4);
    const safeFullNorm = safeFull ? normalizeCompareText(safeFull) : "";
    const textHash = sha256Hex(compareText, 24);
    const safeHash = sha256Hex(safeText, 24);
    const safeFullHash = safeFullNorm ? sha256Hex(safeFullNorm, 24) : "";
    if (
      excludedFinals.has(safeHash) ||
      (safeFullHash && excludedFinals.has(safeFullHash))
    ) {
      return;
    }
    // 外部消息 ID 仅发送确定性哈希，避免将模拟密钥或业务标识通过 msg_key 泄露。
    const msgKey = msgId ? `id:${sha256Hex(msgId, 24)}` : `h:${textHash}`;
    if (
      seenExcerptKeys.has(msgKey) ||
      seenExcerptTexts.has(textHash) ||
      seenExcerptTexts.has(safeHash) ||
      (safeFullHash && seenExcerptTexts.has(safeFullHash))
    ) {
      return;
    }
    addBoundedSet(seenExcerptKeys, msgKey, MAX_STREAM_SEEN_EXCERPTS);
    addBoundedSet(seenExcerptTexts, textHash, MAX_STREAM_SEEN_EXCERPTS);
    addBoundedSet(seenExcerptTexts, safeHash, MAX_STREAM_SEEN_EXCERPTS);
    if (safeFullHash && safeFullHash !== safeHash) {
      addBoundedSet(seenExcerptTexts, safeFullHash, MAX_STREAM_SEEN_EXCERPTS);
    }
    excerpts.push({
      text: safeText,
      msg_key: msgKey,
      text_hash: textHash,
      safe_hash: safeHash,
      safe_full_hash: safeFullHash,
      seq: seq++,
      has_source_time: Boolean(sourceTime),
      ...(sourceTime ? { source_time: sourceTime } : {}),
    });
    if (excerpts.length > safeMaxItems) {
      excerpts.shift();
      partial = true;
    }
  };

  const pushCodexEvent = (ev, classified, sourceTime) => {
    const rawType = classified?.rawType || String(ev.type || "").trim();
    if (rawType === "turn.started") {
      resetTurn();
      if (typeof onTurnReset === "function") {
        try { onTurnReset(); } catch {}
      }
      return;
    }
    if (rawType !== "item.started" && rawType !== "item.updated" && rawType !== "item.completed") return;
    const it = ev.item;
    if (!isPlainObj(it)) return;
    const itType = String(it.type || "").trim();
    const itId = normalizeSafeCorrId(it.id);

    if (
      itType === "command_execution" ||
      itType === "file_change" ||
      itType === "web_search" ||
      itType === "mcp_tool_call"
    ) {
      if (itId) {
        if (addBoundedSet(seenToolUseIds, itId, MAX_STREAM_SEEN_TOOL_IDS)) {
          counts.tool_calls += 1;
        }
      } else if (rawType === "item.started" || rawType === "item.completed") {
        counts.tool_calls += 1;
      }
      return;
    }

    if (itType === "collab_tool_call") {
      if (itId) {
        if (addBoundedSet(seenToolUseIds, itId, MAX_STREAM_SEEN_TOOL_IDS)) {
          counts.tool_calls += 1;
        }
      } else if (rawType === "item.started" || rawType === "item.completed") {
        counts.tool_calls += 1;
      }
      // 仅对带有真实 ID 且明确确认 completed 的 spawn_agent 上报「启动」，绝不把请求或启动回执当成子任务完成。
      if (rawType === "item.completed" && itId) {
        const toolName = typeof it.tool === "string" ? it.tool.trim().toLowerCase() : "";
        const status = typeof it.status === "string" ? it.status.trim().toLowerCase() : "";
        if (toolName === "spawn_agent" && status === "completed") {
          if (!activeSubagents.has(itId)) {
            setBoundedMap(activeSubagents, itId, { title: "", corrKey: itId, hasRealAgentId: true }, MAX_STREAM_ACTIVE_SUBAGENTS);
            counts.subagents_started += 1;
            emitMilestone({
              type: "subagent",
              status: "started",
              msg_key: `sub:${sha256Hex(itId, 16)}:started`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
          }
        } else if (toolName === "spawn_agent" && status === "failed") {
          counts.subagents_failed += 1;
          emitMilestone({
            type: "subagent",
            status: "failed",
            msg_key: `sub:${sha256Hex(itId, 16)}:failed`,
            ...(sourceTime ? { source_time: sourceTime } : {}),
          });
        }
      }
      return;
    }

    if (itType === "todo_list") {
      if (rawType !== "item.updated" && rawType !== "item.completed") return;
      const snap = normalizeCodexTodoListSnapshot(it.items, { captureTitle: canPersistContent(), isExcludedEcho: echoMatcher.isEcho });
      if (!snap) return;
      counts.todo_completed = snap.completed;
      counts.todo_total = snap.total;
      if (canPersistContent() && snap.signature !== lastTodoSig) {
        lastTodoSig = snap.signature;
        emitMilestone({
          type: "todo_list",
          completed: snap.completed,
          total: snap.total,
          ...(snap.activeTitle ? { active_title: snap.activeTitle } : {}),
          msg_key: `todo:${snap.signature}`,
          ...(sourceTime ? { source_time: sourceTime } : {}),
        });
      }
      return;
    }

    if (itType === "agent_message") {
      if (rawType !== "item.completed") return;
      const rawPhase = typeof it.phase === "string" ? it.phase.trim().toLowerCase() : "";
      if (rawPhase === "final_answer") {
        recordExcludedFinal(it.text);
        return;
      }
      if (rawPhase === "commentary") {
        recordCommentaryExcerpt(it.text, { msgId: itId, sourceTime });
      }
      // 无 phase 或未知 phase 保守省略，防止旧版最终答案混入过程摘录。
    }
  };

  const pushClaudeEvent = (ev, classified, sourceTime) => {
    const rawType = classified?.rawType || String(ev.type || "").trim();
    if (rawType === "result") {
      if (typeof ev.result === "string") recordExcludedFinal(ev.result);
      return;
    }
    if (rawType === "system") {
      const subtype = typeof ev.subtype === "string" ? ev.subtype.trim().toLowerCase() : "";
      if (subtype !== "task_notification") return;
      const corrId = normalizeSafeCorrId(ev.task_id ?? ev.taskId ?? ev.agent_id ?? ev.agentId);
      if (!corrId) return;
      const active = activeSubagents.get(corrId);
      // 仅凭确认启动时拿到的真实关联 ID 收敛子任务终态，严禁读取 summary/output/result 正文。
      if (!active || !active.hasRealAgentId) return;
      const terminalStatus = mapSubagentTerminalStatus(ev.status);
      if (!terminalStatus) return;
      activeSubagents.delete(corrId);
      if (terminalStatus === "completed") counts.subagents_completed += 1;
      else if (terminalStatus === "failed") counts.subagents_failed += 1;
      emitMilestone({
        type: "subagent",
        status: terminalStatus,
        ...(active.title ? { title: active.title } : {}),
        msg_key: `sub:${sha256Hex(active.corrKey, 16)}:${terminalStatus}`,
        ...(sourceTime ? { source_time: sourceTime } : {}),
      });
      return;
    }

    if (rawType === "assistant") {
      const content = ev.message?.content;
      if (!Array.isArray(content)) return;
      for (const part of content) {
        if (!isPlainObj(part)) continue;
        if (part.type !== "tool_use") continue;
        const toolUseId = normalizeSafeCorrId(part.id);
        if (toolUseId) {
          if (addBoundedSet(seenToolUseIds, toolUseId, MAX_STREAM_SEEN_TOOL_IDS)) {
            counts.tool_calls += 1;
          }
        } else {
          counts.tool_calls += 1;
          continue;
        }
        const toolName = typeof part.name === "string" ? part.name.trim() : "";
        const input = isPlainObj(part.input) ? part.input : null;
        if (!input) continue;

        if (toolName === "TodoWrite") {
          const snap = normalizeClaudeTodoWriteSnapshot(input.todos, { captureTitle: canPersistContent(), isExcludedEcho: echoMatcher.isEcho });
          if (snap) {
            setBoundedMap(pendingTools, toolUseId, { kind: "TodoWrite", snapshot: snap }, MAX_STREAM_PENDING_TOOLS, () => {
              if (canPersistContent()) partial = true;
            });
          }
        } else if (toolName === "TaskCreate") {
          const title = canPersistContent() ? safeShortTitle(input.subject || input.activeForm, { isExcludedEcho: echoMatcher.isEcho }) : "";
          setBoundedMap(pendingTools, toolUseId, { kind: "TaskCreate", title }, MAX_STREAM_PENDING_TOOLS, () => {
            if (canPersistContent()) partial = true;
          });
        } else if (toolName === "TaskUpdate") {
          const taskId = normalizeSafeCorrId(input.taskId ?? input.task_id);
          const status = normalizeClaudeTaskStatus(input.status);
          if (taskId && status) {
            const title = canPersistContent() ? safeShortTitle(input.subject || input.activeForm, { isExcludedEcho: echoMatcher.isEcho }) : "";
            setBoundedMap(pendingTools, toolUseId, { kind: "TaskUpdate", taskId, status, title }, MAX_STREAM_PENDING_TOOLS, () => {
              if (canPersistContent()) partial = true;
            });
          }
        } else if (toolName === "Task" || toolName === "Agent") {
          const title = canPersistContent() ? safeShortTitle(input.description, { isExcludedEcho: echoMatcher.isEcho }) : "";
          const runInBackground = input.run_in_background === true || input.runInBackground === true;
          setBoundedMap(pendingTools, toolUseId, { kind: "Subagent", title, runInBackground }, MAX_STREAM_PENDING_TOOLS, () => {
            if (canPersistContent()) partial = true;
          });
        }
      }
      // Claude 无可靠 phase 标记，保守省略所有 assistant text，避免草稿/正式答案混入摘录。
      return;
    }

    if (rawType === "user") {
      const content = ev.message?.content ?? ev.content;
      if (!Array.isArray(content)) return;
      const toolResults = content.filter((part) => isPlainObj(part) && part.type === "tool_result");
      if (!toolResults.length) return;
      // 仅当本帧包含唯一 tool_result 时才绑定顶层 ev.tool_use_result，避免多工具并发返回时串位归属。
      const frameToolUseResult = toolResults.length === 1 && isPlainObj(ev.tool_use_result) ? ev.tool_use_result : null;

      for (const part of toolResults) {
        const toolUseId = normalizeSafeCorrId(part.tool_use_id);
        if (!toolUseId || !pendingTools.has(toolUseId)) continue;
        const pending = pendingTools.get(toolUseId);
        pendingTools.delete(toolUseId);
        const evToolResult = isPlainObj(part.tool_use_result) ? part.tool_use_result : frameToolUseResult;
        const isErr = part.is_error === true || evToolResult?.is_error === true;

        if (pending.kind === "TodoWrite") {
          if (isErr) continue;
          const snap = pending.snapshot;
          counts.todo_completed = snap.completed;
          counts.todo_total = snap.total;
          if (canPersistContent() && snap.signature !== lastTodoSig) {
            lastTodoSig = snap.signature;
            emitMilestone({
              type: "todo_list",
              completed: snap.completed,
              total: snap.total,
              ...(snap.activeTitle ? { active_title: snap.activeTitle } : {}),
              msg_key: `todo:${snap.signature}`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
          }
          continue;
        }

        if (pending.kind === "TaskCreate") {
          if (isErr || taskAggregateTainted) continue;
          const taskId = extractConfirmedTaskCreateId(part, evToolResult);
          if (!taskId) continue;
          if (!confirmedTasks.has(taskId) && confirmedTasks.size >= MAX_STREAM_CONFIRMED_TASKS) {
            taskAggregateTainted = true;
            if (canPersistContent()) partial = true;
            continue;
          }
          confirmedTasks.set(taskId, { status: "pending", title: canPersistContent() ? pending.title : "" });
          syncConfirmedTaskAggregate(sourceTime);
          continue;
        }

        if (pending.kind === "TaskUpdate") {
          if (isErr || taskAggregateTainted) continue;
          // 未见过 TaskCreate 确认 ID 的孤立 TaskUpdate 无法确定总数，绝不编造总数。
          if (!confirmedTasks.has(pending.taskId)) continue;
          if (pending.status === "deleted") {
            confirmedTasks.delete(pending.taskId);
          } else {
            const cur = confirmedTasks.get(pending.taskId);
            confirmedTasks.set(pending.taskId, {
              status: pending.status,
              title: (canPersistContent() && pending.title) ? pending.title : cur.title,
            });
          }
          syncConfirmedTaskAggregate(sourceTime);
          continue;
        }

        if (pending.kind === "Subagent") {
          if (isErr) {
            counts.subagents_failed += 1;
            emitMilestone({
              type: "subagent",
              status: "failed",
              ...(pending.title ? { title: pending.title } : {}),
              msg_key: `sub:${sha256Hex(toolUseId, 16)}:failed`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
            continue;
          }
          const agentId = normalizeSafeCorrId(
            evToolResult?.agentId ?? evToolResult?.agent_id ?? evToolResult?.task_id ?? evToolResult?.taskId ?? ""
          );
          const corrKey = agentId || toolUseId;
          const rawStatus = typeof evToolResult?.status === "string" ? evToolResult.status.trim().toLowerCase() : "";
          const isAsync = Boolean(
            pending.runInBackground ||
            evToolResult?.isAsync === true ||
            evToolResult?.async === true ||
            rawStatus === "async_launched" ||
            rawStatus === "started" ||
            rawStatus === "running" ||
            rawStatus === "queued" ||
            rawStatus === "in_progress"
          );
          if (isAsync) {
            setBoundedMap(
              activeSubagents,
              corrKey,
              { title: pending.title, corrKey, hasRealAgentId: Boolean(agentId) },
              MAX_STREAM_ACTIVE_SUBAGENTS,
              () => { if (canPersistContent()) partial = true; }
            );
            counts.subagents_started += 1;
            emitMilestone({
              type: "subagent",
              status: "started",
              ...(pending.title ? { title: pending.title } : {}),
              msg_key: `sub:${sha256Hex(corrKey, 16)}:started`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
            continue;
          }
          const terminalStatus = mapSubagentTerminalStatus(rawStatus);
          if (terminalStatus) {
            counts.subagents_started += 1;
            if (terminalStatus === "completed") counts.subagents_completed += 1;
            else if (terminalStatus === "failed") counts.subagents_failed += 1;
            emitMilestone({
              type: "subagent",
              status: "started",
              ...(pending.title ? { title: pending.title } : {}),
              msg_key: `sub:${sha256Hex(corrKey, 16)}:started`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
            emitMilestone({
              type: "subagent",
              status: terminalStatus,
              ...(pending.title ? { title: pending.title } : {}),
              msg_key: `sub:${sha256Hex(corrKey, 16)}:${terminalStatus}`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
          } else {
            // 无明确可靠完成状态时仅记录启动迹象，绝不把 tool_result 无状态返回误判为子任务完成。
            setBoundedMap(
              activeSubagents,
              corrKey,
              { title: pending.title, corrKey, hasRealAgentId: Boolean(agentId) },
              MAX_STREAM_ACTIVE_SUBAGENTS
            );
            counts.subagents_started += 1;
            emitMilestone({
              type: "subagent",
              status: "started",
              ...(pending.title ? { title: pending.title } : {}),
              msg_key: `sub:${sha256Hex(corrKey, 16)}:started`,
              ...(sourceTime ? { source_time: sourceTime } : {}),
            });
          }
        }
      }
    }
  };

  const resetTurn = () => {
    clearPersistBuffers();
    excludedFinals.clear();
    seenToolUseIds.clear();
    emittedMilestoneCount = 0;
    seq = 0;
    partial = false;
    clearCounts();
  };

  const markTainted = () => {
    tainted = true;
    partial = true;
    clearPersistBuffers();
    clearCounts();
  };

  const markPartial = () => {
    partial = true;
  };

  const stopAndClear = () => {
    stopped = true;
    collectEnabled = false;
    clearPersistBuffers();
  };

  const pushEvent = (ev, classified, meta = {}) => {
    if (!effSource || !isPlainObj(ev)) return;
    if (classified?.mixedProtocol) {
      markTainted();
      return;
    }
    if (meta?.softOversized) {
      if (canPersistContent()) partial = true;
      return;
    }
    if (isNestedStreamFrame(ev, classified)) return;
    if (tainted) return;
    hasEvents = true;

    const rawTime = ev.timestamp ?? ev.created_at ?? ev.createdAt ?? ev.item?.created_at ?? ev.item?.createdAt ?? "";
    const sourceTime = parseValidIsoTime(rawTime, { nowMs: nowMs() });

    if (effSource === "codex") {
      pushCodexEvent(ev, classified, sourceTime);
    } else if (effSource === "claude") {
      pushClaudeEvent(ev, classified, sourceTime);
    }
  };

  const getSafeCounts = () => sanitizeSafeProgressCounts(counts);

  const finish = ({ finalReplyTexts = [], streamSnapshot = null } = {}) => {
    if (
      streamSnapshot &&
      (streamSnapshot.corruptJsonl ||
        streamSnapshot.mixedProtocol ||
        streamSnapshot.sawLineOverflow ||
        streamSnapshot.sawFinalOverflow ||
        streamSnapshot.lateFinalAnswer)
    ) {
      markTainted();
    }
    if (!canPersistContent()) {
      return {
        source: effSource,
        items: [],
        partial: false,
        tainted,
        counts: getSafeCounts(),
        hasEvents,
      };
    }
    const extraFinals = new Set(excludedFinals);
    for (const rawFinal of Array.isArray(finalReplyTexts) ? finalReplyTexts : []) {
      addFinalCompareKeys(extraFinals, rawFinal, safeMaxChars, 0);
    }
    const filtered = excerpts
      .filter((item) => {
        if (extraFinals.has(item.text_hash)) return false;
        if (item.safe_hash && extraFinals.has(item.safe_hash)) return false;
        if (item.safe_full_hash && extraFinals.has(item.safe_full_hash)) return false;
        if (echoMatcher.isEcho(item.text)) return false;
        return true;
      })
      .slice(-safeMaxItems)
      .map((item, idx) => ({
        text: item.text,
        msg_key: item.msg_key,
        seq: idx,
        has_source_time: item.has_source_time,
        ...(item.source_time ? { source_time: item.source_time } : {}),
      }));
    return {
      source: effSource,
      items: filtered,
      partial: Boolean(partial),
      tainted,
      counts: getSafeCounts(),
      hasEvents,
    };
  };

  return {
    source: effSource,
    pushEvent,
    resetTurn,
    markTainted,
    markPartial,
    stopAndClear,
    getSafeCounts,
    finish,
  };
}
