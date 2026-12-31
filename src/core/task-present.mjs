// 纯领域任务/线程/协作流展示与回执质量评估逻辑（供 TaskService、WorkflowService、HTTP 与 MCP 共用）。

import { makeHttpError } from "./errors.mjs";
import { presentTaskFailure } from "./failure-classify.mjs";
import { redactActivityEvidence, redactSensitiveText } from "./receipt.mjs";
import { normalizeReceiptTransfer } from "./receipt-schema.mjs";
import { isRuntimeTranscriptActivity, parseTranscriptDedupeMeta } from "./t3-transcript.mjs";

export { presentTaskFailure };

const ALLOWED_DELIVERABLE_TYPES = new Set(["pr", "doc", "link", "commit", "artifact"]);
const SAFE_DELIVERABLE_URL_RE = /^(https?:\/\/[^\s<>"'`]+|hub:\/\/files\/[a-f0-9]{16,64}(?:\?[^#\s<>"'`]*)?)$/i;
const HUB_FILE_DELIVERABLE_RE = /^hub:\/\/files\/([a-f0-9]{16,64})(?:\?[^#\s<>"'`]*)?$/i;
const GITHUB_PR_RE = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#]|$)/i;
const GITLAB_MR_RE = /^https?:\/\/[^/\s]+\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#]|$)/i;

// 严格匹配中台自动生成的交接/台账/发现汇总 .md 文件名；须配合 files.owner_node === "hub" 使用，
// 避免把用户或 Agent 自行上传的同名业务 .md 误归类为内部交接文件。
const INTERNAL_HANDOFF_FILENAME_RE =
  /^(?:step_\d+_handoff\.md|handoff_[A-Za-z0-9_]+\.md|review_feedback_[a-z0-9]+\.md|r\d+_[A-Za-z0-9._-]+\.md|coord_round_\d+_handoff\.md|coord_round_\d+_progress_wake\.md|coord_(?:round_\d+_)?findings(?:_[A-Za-z0-9._-]+)?\.md|coord_goal\.md|coord_external_data\.md)$/i;

export function isInternalHandoffFilename(name) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  return INTERNAL_HANDOFF_FILENAME_RE.test(clean);
}

// 只读派生附件语义角色（零迁移），供 Web 任务记录页按「用户附件 / 最终交付 / 成员过程产物 / 内部交接材料」分层展示。
export function classifyAttachmentRole(att, { ownerNode = "", source = "input", isFinalDeliverableTask = false } = {}) {
  const name = typeof att === "string" ? att.split("/").pop() || "" : String(att?.name || "");
  if (String(ownerNode || "").trim() === "hub" && isInternalHandoffFilename(name)) {
    return "internal_handoff";
  }
  if (source === "receipt") {
    return isFinalDeliverableTask ? "deliverable" : "worker_artifact";
  }
  return "user_input";
}

export function annotateAttachmentsWithRole(list, { ownerByFileId = null, source = "input", isFinalDeliverableTask = false } = {}) {
  if (!Array.isArray(list) || !list.length) return Array.isArray(list) ? list : [];
  return list.map((att) => {
    if (!att || typeof att !== "object") return att;
    const fid = String(att.id || att.file_id || "").trim();
    const ownerNode = fid && ownerByFileId instanceof Map ? (ownerByFileId.get(fid) || "") : "";
    const role = classifyAttachmentRole(att, { ownerNode, source, isFinalDeliverableTask });
    return { ...att, attachment_role: role };
  });
}

// 执行器自动写入的运行元数据键，不代表业务回执产出，避免 CLI 空输出被误判为有效回执。
const RECEIPT_META_DATA_KEYS = new Set([
  "worker_key",
  "session_id",
  "requested_model",
  "actual_model",
  "thinking_level",
  "effective_thinking",
  "workspace",
]);

// 声明了 schema 的回执将运行元数据另存于 meta，业务字段即使同名也应完整保留。
export function reviewReceiptData(task) {
  const data = task.receipt?.data;
  if (task.params?.receipt_schema) return data;
  if (data == null || (typeof data === "string" && !data.trim())) return undefined;
  if (Array.isArray(data)) return data.length ? data : undefined;
  if (typeof data !== "object") return data;
  const entries = Object.entries(data).filter(([key]) => !RECEIPT_META_DATA_KEYS.has(key));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function hasMeaningfulReceiptData(data, { hasDeclaredSchema = false } = {}) {
  // 声明 receipt_schema 时与 reviewReceiptData 保持一致，不跳过与运行元数据同名的业务键。
  if (hasDeclaredSchema && data !== undefined) {
    if (data === null || typeof data !== "object") return true;
    if (Array.isArray(data)) return data.length > 0;
    return Object.keys(data).length > 0;
  }
  if (Array.isArray(data)) return data.length > 0;
  if (!data || typeof data !== "object") return false;
  for (const [k, v] of Object.entries(data)) {
    if (RECEIPT_META_DATA_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    return true;
  }
  return false;
}

const FAILED_READING_STATES = new Set(["failed", "rejected"]);
const SUMMARY_PLACEHOLDERS = new Set(["(执行完成)", "(执行完成，无输出文本)"]);
const RECEIPT_TEXT_TRUNCATE_SUFFIX = "\n...(内容较长已节选)";
const JSON_OBJECT_KEY_START_RE = /^\{\s*"[^"\r\n]+"\s*:/;
const JSON_ARRAY_OBJECT_START_RE = /^\[\s*\{\s*"[^"\r\n]+"\s*:/;

function isPlainObjectTP(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// 仅用于回声识别与可读摘要投影（与前端 thread-view-model.js 同口径，不改 RECEIPT_META_DATA_KEYS 质检口径）。
function isExecutorMetaEntryTP(k, v, data, { hasDeclaredSchema = false } = {}) {
  if (hasDeclaredSchema) return false;
  if (RECEIPT_META_DATA_KEYS.has(k)) return true;
  if (data?.worker_key === "t3" && (k === "thread_link" || k === "thread_status")) return true;
  if (k === "worker_kind" && (v === "script" || v === "agent")) return true;
  return false;
}

function stripMetaKeysFromObjectTP(data, { hasDeclaredSchema = false } = {}) {
  const entries = [];
  let removed = 0;
  for (const [k, v] of Object.entries(data)) {
    if (isExecutorMetaEntryTP(k, v, data, { hasDeclaredSchema })) {
      removed += 1;
      continue;
    }
    entries.push([k, v]);
  }
  // 使用 Object.fromEntries 保留 "__proto__" 等普通自有业务键。
  return { out: Object.fromEntries(entries), removed };
}

function safeJsonStringifyTP(value, space) {
  try {
    return JSON.stringify(value, null, space);
  } catch {
    return undefined;
  }
}

function jsonEqualBoundedTP(a, b, depth, isRoot, state, maxDepth, maxNodes, { hasDeclaredSchema = false } = {}) {
  state.nodes += 1;
  if (state.nodes > maxNodes || depth > maxDepth) return false;
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqualBoundedTP(a[i], b[i], depth + 1, false, state, maxDepth, maxNodes, { hasDeclaredSchema })) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonEqualBoundedTP(a[k], b[k], depth + 1, false, state, maxDepth, maxNodes, { hasDeclaredSchema })) return false;
  }
  for (const k of keysB) {
    if (Object.prototype.hasOwnProperty.call(a, k)) continue;
    // 仅在未声明 Schema 时忽略根层只存在于 data 一侧的执行器运行元键，避免吞掉同名业务字段。
    if (isRoot && !hasDeclaredSchema && isExecutorMetaEntryTP(k, b[k], b, { hasDeclaredSchema: false })) continue;
    return false;
  }
  return true;
}

// 判定回执正文是否为同源 receipt.data 的裸 JSON 回声（支持超长节选前缀与有界结构等价比较）。
export function isReceiptJsonEcho(text, data, { maxChars = 200000, hasDeclaredSchema = false } = {}) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return false;
  if (data === null || typeof data !== "object") return false;

  let strippedData = data;
  let hasStripped = false;
  if (Array.isArray(data)) {
    if (data.length === 0) return false;
  } else if (hasDeclaredSchema) {
    if (Object.keys(data).length === 0) return false;
  } else {
    const res = stripMetaKeysFromObjectTP(data, { hasDeclaredSchema: false });
    if (Object.keys(res.out).length === 0) return false;
    if (res.removed > 0) {
      strippedData = res.out;
      hasStripped = true;
    }
  }

  const candidates = [];
  for (const target of hasStripped ? [data, strippedData] : [data]) {
    const compact = safeJsonStringifyTP(target);
    const pretty = safeJsonStringifyTP(target, 2);
    if (compact !== undefined) candidates.push(compact);
    if (pretty !== undefined && pretty !== compact) candidates.push(pretty);
  }
  for (const c of candidates) {
    if (trimmed === c) return true;
  }

  if (trimmed.endsWith(RECEIPT_TEXT_TRUNCATE_SUFFIX)) {
    const prefix = trimmed.slice(0, -RECEIPT_TEXT_TRUNCATE_SUFFIX.length);
    if (prefix.length >= 64) {
      for (const c of candidates) {
        if (c.startsWith(prefix)) return true;
      }
    }
  }

  if (trimmed.length > maxChars) return false;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object") return false;
  if (Array.isArray(parsed) !== Array.isArray(data)) return false;
  return jsonEqualBoundedTP(parsed, data, 0, true, { nodes: 0 }, 16, 5000, { hasDeclaredSchema });
}

function pickNotifyTextPartTP(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function isJsonLikeSummaryTP(summary, data) {
  if (!summary.startsWith("{") && !summary.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(summary);
    if (parsed !== null && typeof parsed === "object") return true;
  } catch {
    // 截断的半截 JSON 继续走前缀与键形态检查
  }
  if (data !== null && typeof data === "object") {
    const prefixLen = Math.min(summary.length, 48);
    if (prefixLen > 0) {
      const compact = safeJsonStringifyTP(data);
      const pretty = safeJsonStringifyTP(data, 2);
      if (compact && summary.slice(0, prefixLen) === compact.slice(0, prefixLen)) return true;
      if (pretty && summary.slice(0, prefixLen) === pretty.slice(0, prefixLen)) return true;
    }
  }
  if (JSON_OBJECT_KEY_START_RE.test(summary) || JSON_ARRAY_OBJECT_START_RE.test(summary)) return true;
  return false;
}

// 从回执中提取最可读的人话摘要：优先 notify（不按 urgency 过滤），其次过滤占位符与 JSON 形态后的 summary。
export function selectReadableReceiptSummary(receipt, { data } = {}) {
  const notify = receipt?.data?.notify;
  if (isPlainObjectTP(notify)) {
    const title = pickNotifyTextPartTP(notify.title);
    const body = pickNotifyTextPartTP(notify.body);
    if (title && body) {
      const text = body === title || body.startsWith(title) ? body : `${title}\n${body}`;
      return { text, source: "notify" };
    }
    if (title) return { text: title, source: "notify" };
    if (body) return { text: body, source: "notify" };
  }

  const summary = String(receipt?.summary ?? "").trim();
  if (summary && !SUMMARY_PLACEHOLDERS.has(summary)) {
    const effectiveData = data !== undefined ? data : receipt?.data;
    if (!isJsonLikeSummaryTP(summary, effectiveData)) {
      return { text: summary, source: "summary" };
    }
  }

  return { text: "", source: "none" };
}

function taskHasBusinessDataForEcho(task) {
  const r = task?.receipt || {};
  const hasDeclaredSchema = Boolean(task?.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  if (hasDeclaredSchema && r.data !== undefined) {
    return hasMeaningfulReceiptData(r.data, { hasDeclaredSchema: true });
  }
  if (Array.isArray(r.data)) return r.data.length > 0;
  if (!isPlainObjectTP(r.data)) return false;
  for (const [k, v] of Object.entries(r.data)) {
    if (isExecutorMetaEntryTP(k, v, r.data, { hasDeclaredSchema: false })) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (isPlainObjectTP(v) && Object.keys(v).length === 0) continue;
    return true;
  }
  return false;
}

function getTaskReceiptTextTP(task) {
  const direct = String(task?.receipt?.text || "").trim();
  if (direct) return direct;
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.kind === "receipt" && String(m.body || "").trim()) {
      return String(m.body).trim();
    }
  }
  return "";
}

// 后端与前端同口径的单任务可读正文投影（零依赖，供工作流终态汇总与防漂移测试使用）。
export function projectTaskReadableText(task) {
  if (!task || FAILED_READING_STATES.has(task.state)) {
    return { text: "", source: "none", isJsonEcho: false };
  }
  const hasData = taskHasBusinessDataForEcho(task);
  const rawText = getTaskReceiptTextTP(task);
  const hasDeclaredSchema = Boolean(task?.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const jsonEcho = Boolean(rawText && hasData && isReceiptJsonEcho(rawText, task?.receipt?.data, { hasDeclaredSchema }));
  if (rawText && !jsonEcho) {
    return { text: rawText, source: "text", isJsonEcho: false };
  }
  const picked = selectReadableReceiptSummary(task?.receipt, { data: task?.receipt?.data });
  return { text: picked.text, source: picked.source, isJsonEcho: jsonEcho };
}

export function normalizeDeliverables(rawList, { strict = false } = {}) {
  const items = Array.isArray(rawList) ? rawList : [];
  if (!items.length) return [];
  const byUrl = new Map();

  for (const raw of items) {
    if (!raw) continue;
    const obj = typeof raw === "string" ? { url: raw } : (typeof raw === "object" ? raw : null);
    if (!obj) continue;
    const url = String(obj.url || obj.uri || "").trim();
    if (!url || !SAFE_DELIVERABLE_URL_RE.test(url)) {
      if (strict) {
        throw makeHttpError(
          `非法交付物链接（仅允许 http://、https:// 或 hub://files/）: ${url.slice(0, 80)}`,
          400,
          "invalid_deliverable_url"
        );
      }
      continue;
    }

    let inferredRepo = "";
    let inferredNumber;
    const ghMatch = GITHUB_PR_RE.exec(url);
    const glMatch = ghMatch ? null : GITLAB_MR_RE.exec(url);
    if (ghMatch) {
      inferredRepo = ghMatch[1];
      inferredNumber = Number(ghMatch[2]);
    } else if (glMatch) {
      inferredRepo = glMatch[1];
      inferredNumber = Number(glMatch[2]);
    }

    const isHubFile = HUB_FILE_DELIVERABLE_RE.test(url);
    const rawType = String(obj.type || "").trim().toLowerCase();
    const type = isHubFile
      ? "artifact"
      : ALLOWED_DELIVERABLE_TYPES.has(rawType)
        ? rawType
        : (inferredNumber !== undefined ? "pr" : "link");
    const title = obj.title !== undefined && obj.title !== null ? String(obj.title).trim().slice(0, 200) : "";
    const repo = obj.repo !== undefined && obj.repo !== null ? String(obj.repo).trim().slice(0, 160) : inferredRepo;
    const rawNum = obj.number !== undefined && obj.number !== null && obj.number !== "" ? Number(obj.number) : inferredNumber;
    const number = Number.isFinite(rawNum) && rawNum > 0 ? Math.trunc(rawNum) : undefined;
    const state = obj.state !== undefined && obj.state !== null ? String(obj.state).trim().slice(0, 40) : "";

    const entry = {
      type,
      url,
      ...(title ? { title } : {}),
      ...(repo ? { repo } : {}),
      ...(number !== undefined ? { number } : {}),
      ...(state ? { state } : {}),
    };
    byUrl.set(url, entry);
    if (byUrl.size >= 20) break;
  }

  return [...byUrl.values()];
}

export function collectTaskDeliverables(task) {
  const fromReceipt = Array.isArray(task?.receipt?.deliverables) ? task.receipt.deliverables : [];
  const fromTask = Array.isArray(task?.deliverables) ? task.deliverables : [];
  if (!fromReceipt.length && !fromTask.length) return [];
  return normalizeDeliverables([...fromReceipt, ...fromTask], { strict: false });
}

// 交付物单行文本供工作流交接复用；清洗换行与反引号，防止上游标题伪造中台区块
export function formatDeliverablesLine(task) {
  const clean = (v, n) =>
    String(v ?? "")
      .replace(/[\r\n\t\x00-\x1f\x7f`]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, n);
  const list = collectTaskDeliverables(task);
  return list.length ? `交付物：${list.map((d) => `${clean(d.title || d.type, 80)}(${clean(d.url, 300)})`).join("、")}` : "";
}

// 统一评估已完成任务的回执质量，避免空壳回执混过并行对账与自动汇总。
export function evaluateReceiptQuality(task) {
  if (!task || task.state !== "completed") return null;
  const receipt = task.receipt || {};
  const summary = String(receipt.summary || "").trim();
  const text = String(receipt.text || "").trim();
  const hasAttachments = Array.isArray(receipt.attachments) && receipt.attachments.length > 0;
  const hasDeliverables = collectTaskDeliverables(task).length > 0;
  const hasDeclaredSchema = Boolean(task.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const hasData = hasMeaningfulReceiptData(receipt.data, { hasDeclaredSchema });
  const hasTransfer = Boolean(normalizeReceiptTransfer(receipt.transfer, { strict: false }));
  if (!summary && !text && !hasAttachments && !hasDeliverables && !hasData && !hasTransfer) return "empty";
  if (summary && !text && !hasAttachments && !hasDeliverables && !hasData && !hasTransfer) return "summary_only";
  return "verified";
}

// 与 receipt_quality 并列呈现的回执结构校验状态。
export function evaluateReceiptSchemaValidation(task) {
  if (!task || !task.params?.receipt_schema || typeof task.params.receipt_schema !== "object") {
    return null;
  }
  const fromReceipt = task.receipt?.schema_validation;
  if (fromReceipt && typeof fromReceipt === "object" && fromReceipt.status) {
    return fromReceipt;
  }
  const fromProgress = task.progress?.receipt_schema_validation;
  if (fromProgress && typeof fromProgress === "object" && fromProgress.status) {
    return fromProgress;
  }
  return { status: "pending" };
}

export function normalizeStructuredConfirmFields(input = {}) {
  const actionSummary = String(input.action_summary ?? input.actionSummary ?? "").trim().slice(0, 300);
  const diffPreview = String(input.diff_preview ?? input.diffPreview ?? "").slice(0, 4000);
  const rawOptions = Array.isArray(input.options) ? input.options : [];
  const options = [];
  for (const item of rawOptions) {
    if (options.length >= 6) break;
    if (typeof item === "string") {
      const label = item.trim().slice(0, 120);
      if (!label) continue;
      options.push({ label, value: label });
    } else if (item && typeof item === "object") {
      const label = String(item.label || item.value || "").trim().slice(0, 120);
      if (!label) continue;
      const value = String(item.value ?? item.label ?? "").trim().slice(0, 300) || label;
      const description = item.description ? String(item.description).trim().slice(0, 300) : "";
      options.push({
        label,
        value,
        ...(description ? { description } : {}),
      });
    }
  }
  return {
    ...(actionSummary ? { action_summary: actionSummary } : {}),
    ...(diffPreview.trim() ? { diff_preview: diffPreview } : {}),
    ...(options.length ? { options } : {}),
  };
}

export function tagTaskMine(task, actorId) {
  if (!task || typeof task !== "object") return task;
  const fromNode = task.from_node || "";
  const schemaValidation = evaluateReceiptSchemaValidation(task);
  const failure = presentTaskFailure(task);
  return {
    ...task,
    from_node: fromNode,
    mine: fromNode === actorId,
    receipt_quality: evaluateReceiptQuality(task),
    ...(schemaValidation ? { receipt_schema_validation: schemaValidation } : {}),
    ...(failure ? { failure } : {}),
    deliverables: collectTaskDeliverables(task),
  };
}

export function annotateThreadView(thread, actorId, { includeMessages = true, actor = null } = {}) {
  const tasks = (thread.tasks || []).map((task) => {
    const tagged = tagTaskMine(task, actorId);
    if (includeMessages) return tagged;
    const copy = { ...tagged };
    delete copy.messages;
    return copy;
  });
  const origin = thread.from_node || tasks.find((t) => t.from_node)?.from_node || "";
  let recent = origin;
  let recentAt = -1;
  for (const task of tasks) {
    const stamp = Number(task.updated_at || task.created_at || 0);
    if (task.from_node && stamp >= recentAt) {
      recentAt = stamp;
      recent = task.from_node;
    }
  }
  const fromNode = origin || recent || "";
  return presentThreadForReader({
    ...thread,
    from_node: fromNode,
    mine: fromNode === actorId,
    ...(tasks.length || Array.isArray(thread.tasks) ? { tasks } : {}),
  }, actor);
}

// 协作流全文只给机主和该 run 的发起方。其他总管走线程只读时只留进度摘要，
// 与 a2a_inspect(view="task") 的 workflow_run 及 view="workflow" 的 from_node 限制对齐。
export function presentThreadForReader(thread, actor) {
  if (!thread || typeof thread !== "object") return thread;
  const canSeeFull = (run) => {
    if (!run) return true;
    if (actor?.kind === "owner") return true;
    if ((actor?.kind === "agent" || actor?.kind === "controller") && run.from_node === actor.id) return true;
    return false;
  };
  const next = { ...thread };
  if (Object.prototype.hasOwnProperty.call(thread, "workflow_run")) {
    next.workflow_run = !thread.workflow_run || canSeeFull(thread.workflow_run)
      ? thread.workflow_run
      : summarizeWorkflowRun(thread.workflow_run);
  }
  if (Array.isArray(thread.workflow_runs)) {
    next.workflow_runs = thread.workflow_runs.map((run) => (
      canSeeFull(run) ? run : summarizeWorkflowRun(run)
    ));
  }
  return next;
}

export function collectTaskAttachments(task) {
  const input = Array.isArray(task?.attachments) ? task.attachments : [];
  const receipt = Array.isArray(task?.receipt?.attachments) ? task.receipt.attachments : [];
  return [...input, ...receipt];
}

function stripInternalBodyRef(data) {
  if (!data || typeof data !== "object" || !("_body_ref" in data)) return data;
  const { _body_ref: _ignored, ...rest } = data;
  return rest;
}

// 按需透明水合瘦身存储的 dispatch/receipt 事件引用，兼顾存量完整消息行与 claim 去重语义。
export function hydrateTaskMessages(task, messages, { stripDispatchBody = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return [];
  const inputText = String(task?.input_text || "");
  const receipt = task?.receipt && typeof task.receipt === "object" ? task.receipt : null;
  const receiptBody = receipt ? String(receipt.text || receipt.summary || "") : "";

  return list.map((m) => {
    if (!m || typeof m !== "object") return m;
    if (m.kind === "dispatch") {
      const hasBodyRef = m.data?._body_ref === "task.input_text";
      const cleanData = hasBodyRef ? stripInternalBodyRef(m.data) : m.data;
      if (stripDispatchBody) {
        if (hasBodyRef) {
          return { ...m, body: "", data: cleanData };
        }
        if (inputText && m.body === inputText) {
          return { ...m, body: "" };
        }
        return m;
      }
      if (hasBodyRef) {
        return { ...m, body: m.body || inputText, data: cleanData };
      }
      return m;
    }
    if (m.kind === "receipt" && m.data?._body_ref === "task.receipt") {
      const cleanData = stripInternalBodyRef(m.data);
      return {
        ...m,
        body: m.body || receiptBody || String(m.data?.summary || ""),
        data: receipt || cleanData,
      };
    }
    return m;
  });
}

export function summarizeWorkflowRun(run) {
  if (!run) return null;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const idx = Number(run.current_step_index ?? 0);
  const current = steps[idx] || null;
  return {
    id: run.id,
    context_id: run.context_id,
    status: run.status,
    playbook_id: run.playbook_id ?? null,
    playbook_name: run.playbook_name || "",
    from_node: run.from_node || "",
    title: run.title || "",
    current_step_index: idx,
    total_steps: steps.length,
    current_step_name: current?.name || "",
    final_summary: run.final_summary ? String(run.final_summary).slice(0, 800) : "",
  };
}

// 统一归一化回执流向控制字段 flow_action，避免非法值被静默忽略。
export function normalizeFlowAction(raw, { strict = true } = {}) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    if (strict) {
      throw makeHttpError("无效的 flow_action（仅允许 continue 或 stop）", 400, "invalid_flow_action");
    }
    return "";
  }
  const v = raw.trim().toLowerCase();
  if (!v) return "";
  if (v === "continue" || v === "stop") return v;
  if (strict) {
    throw makeHttpError(`无效的 flow_action "${raw}"（仅允许 continue 或 stop）`, 400, "invalid_flow_action");
  }
  return "";
}

// 仅在编排判定时读取有效 flow_action：结构化字段优先，缺省时兼容纯文本 CLI 末行哨兵。
export function resolveEffectiveFlowAction(task) {
  const direct = normalizeFlowAction(task?.receipt?.flow_action, { strict: false });
  if (direct) return direct;
  const lines = String(task?.receipt?.text || "").split(/\r?\n/);
  let lastLine = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) {
      lastLine = trimmed;
      break;
    }
  }
  if (!lastLine) return "";
  let cleaned = lastLine;
  for (let i = 0; i < 4; i++) {
    const next = cleaned
      .replace(/^`+([\s\S]*?)`+$/, "$1")
      .replace(/^\*\*([\s\S]*?)\*\*$/, "$1")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  const m = /^\[A2A_FLOW:\s*(CONTINUE|STOP)\]$/i.exec(cleaned);
  return m ? m[1].toLowerCase() : "";
}

// 按 A2A TaskStatusUpdateEvent 语义投影任务动态，并显式区分系统事件、助手执行过程摘录与 Agent 自述。
export function presentTaskActivity(activity) {
  if (!activity || typeof activity !== "object") return activity;
  const isTranscript = isRuntimeTranscriptActivity(activity);
  const transcriptMeta = isTranscript ? parseTranscriptDedupeMeta(activity.dedupe_key) : null;
  const sourceType = isTranscript
    ? "runtime_transcript"
    : (activity.kind === "system" ? "system" : "agent_self_report");
  // 读回侧再做幂等脱敏且不改入参，覆盖升级前已落库的历史明文记录。
  const safeBody = typeof activity.body === "string" ? redactSensitiveText(activity.body) : activity.body;
  const safeEvidence = isTranscript
    ? []
    : (Array.isArray(activity.evidence) ? redactActivityEvidence(activity.evidence) : activity.evidence);
  return {
    ...activity,
    body: safeBody,
    ...(Array.isArray(safeEvidence) ? { evidence: safeEvidence } : {}),
    source_type: sourceType,
    ...(transcriptMeta ? { transcript_meta: transcriptMeta } : {}),
    a2a_event: {
      type: "TaskStatusUpdateEvent",
      taskId: activity.task_id,
      contextId: activity.context_id,
      final: false,
      status: {
        state: "working",
        timestamp: activity.created_at,
        message: {
          role: "agent",
          parts: [{ type: "text", text: safeBody || "" }],
        },
      },
      metadata: {
        activity_id: activity.id,
        root_task_id: activity.root_task_id,
        actor_id: activity.actor_id,
        kind: activity.kind,
        source_type: sourceType,
        ...(transcriptMeta ? { transcript_meta: transcriptMeta } : {}),
        ...(Array.isArray(safeEvidence) && safeEvidence.length ? { evidence: safeEvidence } : {}),
        ...(activity.dedupe_key ? { dedupe_key: activity.dedupe_key } : {}),
      },
    },
  };
}
