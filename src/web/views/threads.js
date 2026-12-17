import { api } from "../api.js";
import { renderAgentPills } from "../components/agent-picker.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { bindTaskActionEvents, renderTaskAuthControls, renderTaskReplyForm } from "../components/task-actions.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "../components/workflow-actions.js";
import { agentAvatar, uiIcon } from "../icons.js";
import { renderMarkdown, stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  actorDisplayName,
  agentDisplayName,
  attachmentUniqueKey,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  coordinatorStatusLabel,
  coordinatorStatusTone,
  copyText,
  escapeHtml,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  messageKindLabel,
  renderAttachmentsBar,
  showToast,
  sortAgentsForDisplay,
  stateLabel,
  stateTone,
  workflowStatusLabel,
  workflowStatusTone,
} from "../utils.js";

let loadingContextId = "";
let searchTimer = null;
let searchReqSeq = 0;
let backendSearchState = { query: "", results: null };
const replyPendingFiles = new Map();
const rawMessageStore = new Map();
const cleanMessageStore = new Map();
const rawViewMessageKeys = new Set();
const protocolRawMessageKeys = new Set();
const openRelayTaskIds = new Set();
const openReconcileSumKeys = new Set();
const openCoordContinueRoots = new Set();
const threadActivitiesCache = new Map(); // rootTaskId -> { items, loading, loadedAt, error }
const expandedActivityProgressRoots = new Set();
const PLAIN_MSG_KINDS = new Set(["status", "error"]);
const SAFE_DELIVERABLE_URL_RE = /^(https?:\/\/[^\s<>"'`]+|hub:\/\/files\/[a-f0-9]{16,64}(?:\?[^#\s<>"'`]*)?)$/i;

function resolveAgentFromMap(agentMap, id) {
  if (!id || !agentMap) return null;
  if (typeof agentMap.get === "function") return agentMap.get(id) || null;
  if (typeof agentMap === "object" && Object.prototype.hasOwnProperty.call(agentMap, id)) return agentMap[id] || null;
  return null;
}

function parseSafeHttpUrl(raw) {
  const rawStr = String(raw || "");
  if (/[\u0000-\u001f\u007f]/.test(rawStr)) return null;
  const s = rawStr.trim();
  if (!s || /[\s<>"'`]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return false;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "0.0.0.0" ||
    h === "::" ||
    h === "0:0:0:0:0:0:0:0" ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^::ffff:127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  if (h === "::ffff:0.0.0.0" || h === "::ffff:0:0") return true;
  return false;
}

function parseStrictNonNegativeInt(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 && raw <= Number.MAX_SAFE_INTEGER ? Math.trunc(raw) : null;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? Math.trunc(n) : null;
  }
  return null;
}

function parseValidTimestampMs(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

const T3_THREAD_STATUS_LABELS = {
  running: "执行中",
  in_progress: "执行中",
  working: "执行中",
  active: "执行中",
  idle: "空闲",
  ready: "空闲",
  waiting: "等待输入",
  waiting_input: "等待输入",
  "input-required": "等待输入",
  needs_input: "等待输入",
  paused: "已暂停",
  completed: "已完成",
  done: "已完成",
  finished: "已完成",
  failed: "执行失败",
  error: "执行失败",
  canceled: "已取消",
  cancelled: "已取消",
  stopped: "已停止",
};

function formatT3ThreadStatus(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return T3_THREAD_STATUS_LABELS[s.toLowerCase()] || s;
}

// 渲染 T3 Code 旁路微脉搏与跨设备线程可达性（严格覆盖非 T3、远程直达、本地可访、未获线程号、降级保旧快照 5 种状态）。
export function renderTaskT3Pulse(task, agentMap = null, { pageHostname = undefined, localDeviceId = undefined } = {}) {
  if (!task || typeof task !== "object") return "";
  const agent = resolveAgentFromMap(agentMap, task.to_agent_id);
  const agentPlatform = String(agent?.platform || "").trim().toLowerCase();
  const agentWorkerKey = String(agent?.worker_key || "").trim().toLowerCase();
  const isT3Agent = agentPlatform === "t3" || agentWorkerKey === "t3";

  const pulse = task.progress?.t3_pulse && typeof task.progress.t3_pulse === "object" ? task.progress.t3_pulse : null;
  const receiptMeta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const receiptData = task.receipt?.data && typeof task.receipt.data === "object" ? task.receipt.data : null;

  let questionData = null;
  if (isT3Agent && task.state === "input-required" && Array.isArray(task.messages)) {
    for (let i = task.messages.length - 1; i >= 0; i--) {
      const m = task.messages[i];
      if (m?.kind === "question" && m.data && typeof m.data === "object") {
        questionData = m.data;
        break;
      }
    }
  }

  const rawThreadLink = String(
    receiptMeta?.thread_link || receiptData?.thread_link || pulse?.thread_link || questionData?.thread_link || ""
  ).trim();
  const threadStatus = String(
    receiptMeta?.thread_status || receiptData?.thread_status || pulse?.thread_status || ""
  ).trim();
  const threadId = String(
    pulse?.thread_id || receiptMeta?.session_id || receiptData?.session_id || questionData?.session_id || ""
  ).trim();
  const hasT3Meta = Boolean(pulse || rawThreadLink || threadStatus);

  // 状态 1：非 T3 节点绝不渲染任何 T3 专属控件
  if (!isT3Agent && !hasT3Meta) return "";

  const isRunning = task.state === "working";
  const isTerminal =
    task.state === "completed" || task.state === "failed" || task.state === "canceled" || task.state === "rejected";

  if (!pulse && !rawThreadLink && !threadStatus && !threadId && !isRunning) {
    return "";
  }

  const parsedLink = parseSafeHttpUrl(rawThreadLink);
  const curHost =
    pageHostname !== undefined
      ? String(pageHostname || "").trim()
      : typeof globalThis.location?.hostname === "string"
        ? globalThis.location.hostname
        : "";
  const resolvedLocalDeviceId =
    localDeviceId !== undefined
      ? String(localDeviceId || "").trim()
      : String(
          store.state?.hub_device_id || (store.state?.devices || []).find((d) => d?.is_local)?.id || ""
        ).trim();
  const execDeviceId = String(pulse?.source_device_id || agent?.device_id || "").trim();
  let linkIsOpenable = false;
  if (parsedLink) {
    if (!isLoopbackHostname(parsedLink.hostname)) {
      linkIsOpenable = true;
    } else if (isLoopbackHostname(curHost)) {
      if (agent?.is_local === true) {
        linkIsOpenable = true;
      } else if (agent?.is_local === false) {
        linkIsOpenable = false;
      } else if (resolvedLocalDeviceId) {
        linkIsOpenable = Boolean(execDeviceId && execDeviceId === resolvedLocalDeviceId);
      } else {
        linkIsOpenable = !execDeviceId;
      }
    }
  }
  const openableHref = linkIsOpenable ? parsedLink.href : "";

  const isWaitingThreadId = !threadId && !openableHref && !rawThreadLink && (isRunning || Boolean(pulse && pulse.thread_id === "" && !threadStatus));
  const itemCount = parseStrictNonNegativeInt(pulse?.item_count);
  const runCount = parseStrictNonNegativeInt(pulse?.run_count);
  const pendingReqCount =
    parseStrictNonNegativeInt(pulse?.pending_request_count) ??
    parseStrictNonNegativeInt(questionData?.pending_request_count) ??
    0;
  const summaryText = typeof pulse?.summary === "string" ? pulse.summary.trim() : "";
  const updatedAt = parseValidTimestampMs(pulse?.updated_at);
  const isStale = Boolean(pulse?.stale === true && !isTerminal);

  const metaParts = ['<span class="t3-pulse-badge">T3</span>'];
  if (isWaitingThreadId) {
    metaParts.push('<span class="t3-pulse-waiting">T3 执行中 · 尚未获取线程号（新线程将在完成后补展链接）</span>');
  } else {
    if (threadStatus) {
      metaParts.push(`<span class="t3-pulse-status">状态：${escapeHtml(formatT3ThreadStatus(threadStatus))}</span>`);
    }
    if (itemCount !== null) {
      metaParts.push(`<span class="t3-pulse-metric">消息 ${itemCount}</span>`);
    }
    if (runCount !== null) {
      metaParts.push(`<span class="t3-pulse-metric">轮次 ${runCount}</span>`);
    }
    if (pendingReqCount > 0) {
      metaParts.push(`<span class="t3-pulse-pending">T3 有待处理请求（${pendingReqCount} 项）</span>`);
    }
    if (updatedAt) {
      metaParts.push(
        `<span class="t3-pulse-time" title="${escapeHtml(formatDateTime(updatedAt))}">更新于 ${escapeHtml(formatRelativeTime(updatedAt))}</span>`
      );
    }
    if (isStale) {
      metaParts.push('<span class="t3-pulse-stale">进度暂未刷新，显示上次记录</span>');
    }
  }

  let reachHtml = "";
  if (!isWaitingThreadId) {
    if (openableHref) {
      reachHtml = `
        <div class="t3-pulse-reach">
          <a class="btn btn-sm btn-secondary t3-pulse-link" href="${escapeHtml(openableHref)}" target="_blank" rel="noopener noreferrer">查看 T3 现场</a>
          ${threadId ? `<code class="mono t3-pulse-tid">${escapeHtml(threadId)}</code>` : ""}
        </div>`;
    } else if (threadId || rawThreadLink) {
      const displayTid = threadId || "-";
      const cmdTid = threadId || "<thread_id>";
      reachHtml = `
        <div class="t3-pulse-reach">
          <span class="t3-pulse-local">仅执行设备本地可访 · 线程 <code class="mono">${escapeHtml(displayTid)}</code> · 请在执行设备打开 T3 Code 桌面端或运行 <code class="mono">t3 thread show ${escapeHtml(cmdTid)}</code></span>
        </div>`;
    }
  }

  const summaryHtml = summaryText ? `<div class="t3-pulse-summary">${escapeHtml(summaryText)}</div>` : "";
  return `<div class="t3-pulse-row${isStale ? " is-stale" : ""}"><div class="t3-pulse-meta">${metaParts.join("")}</div>${reachHtml}${summaryHtml}</div>`;
}

// 优先读取后端计算好的 deliverables，保留 minimal fallback 兼容离线单测 Mock。
function passedThinkingText(task) {
  const meta = task?.receipt?.meta;
  const data = task?.receipt?.data;
  const hasMeta = meta && Object.prototype.hasOwnProperty.call(meta, "effective_thinking");
  const hasData = data && Object.prototype.hasOwnProperty.call(data, "effective_thinking");
  const hasPassed = hasMeta || hasData;
  const raw = hasMeta ? meta.effective_thinking : hasData ? data.effective_thinking : task?.thinking_level;
  return {
    text: String(raw || "").trim(),
    actual: hasPassed,
  };
}

function getTaskDeliverables(t) {
  if (Array.isArray(t?.deliverables) && t.deliverables.length) return t.deliverables;
  return (Array.isArray(t?.receipt?.deliverables) ? t.receipt.deliverables : []).filter((d) =>
    SAFE_DELIVERABLE_URL_RE.test(String(d?.url || d?.uri || "").trim())
  );
}

export function evaluateReceiptQualityClient(t) {
  if (!t || t.state !== "completed") return null;
  if (t.receipt_quality === "empty" || t.receipt_quality === "summary_only" || t.receipt_quality === "verified") {
    return t.receipt_quality;
  }
  const summary = String(t.receipt?.summary || "").trim();
  const text = String(t.receipt?.text || "").trim();
  const hasAtts = Array.isArray(t.receipt?.attachments) && t.receipt.attachments.length > 0;
  const hasDelivs = getTaskDeliverables(t).length > 0;
  if (!summary && !text && !hasAtts && !hasDelivs) return "empty";
  if (summary && !text && !hasAtts && !hasDelivs) return "summary_only";
  return "verified";
}

function renderDeliverablesBar(deliverables) {
  if (!Array.isArray(deliverables) || !deliverables.length) return "";
  const chips = deliverables
    .map((d) => {
      const url = String(d?.url || "").trim();
      if (!url || !SAFE_DELIVERABLE_URL_RE.test(url)) return "";
      const type = String(d.type || "link").toLowerCase();
      const icon = type === "pr" ? "🔀" : type === "doc" ? "📄" : type === "commit" ? "🔖" : type === "artifact" ? "📦" : "🔗";
      const label =
        type === "pr" && d.number
          ? `PR #${d.number}${d.title ? ` · ${d.title}` : ""}`
          : d.title || (type === "pr" ? "PR" : type === "doc" ? "文档" : type === "commit" ? "Commit" : type === "artifact" ? "产物" : url);
      const hubMatch = /^hub:\/\/files\/([a-f0-9]{16,64})/i.exec(url);
      if (hubMatch) {
        return `<a class="deliverable-chip" href="/api/v1/files/${encodeURIComponent(hubMatch[1])}" download="${escapeHtml(label)}"><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span></a>`;
      }
      return `<a class="deliverable-chip" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span>${d.state ? `<span class="deliverable-state">${escapeHtml(d.state)}</span>` : ""}</a>`;
    })
    .filter(Boolean)
    .join("");
  return chips ? `<div class="deliverable-bar">${chips}</div>` : "";
}

function isTrustedCoordRoundTask(t) {
  return Boolean(
    t &&
    (t.source === "coordinator" || t.source === "coordinator_wakeup") &&
    t.params?.coordinator?.enabled === true &&
    t.params?.coordinator?._origin === "hub:coordinator:v1"
  );
}

function isTrustedCoordSubtask(t) {
  return Boolean(
    t &&
    t.source === "coordinator_subtask" &&
    t.params?._coord_subtask?.root_task_id &&
    t.params?._coord_subtask?._origin === "hub:coordinator:v1"
  );
}

// 默认展示友好视图：剥离尾部「负责人异步协作指引」与原始 XML 围栏标签壳（保留内部数据内容，不改底层存储）。
export function stripCoordinatorProtocolNoise(rawText, task = null) {
  const src = String(rawText ?? "");
  if (!src) return "";
  const guideOffset = task?.params?.coordinator?.guide_offset;
  let body = src;
  if (Number.isInteger(guideOffset) && guideOffset >= 0 && guideOffset <= src.length) {
    body = src.slice(0, guideOffset);
  } else {
    const markerIdx = src.lastIndexOf("\n\n---\n【负责人异步协作指引】");
    if (markerIdx >= 0) body = src.slice(0, markerIdx);
  }
  const cleaned = body
    .replace(/<\/?untrusted-subtask-output(?:\s+[^>]*)?>/gi, "")
    .replace(/<\/?external-check-data>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned || body.trim() || src;
}

function findParallelBatches(tasks, wf) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length < 2) return [];
  const byId = new Map(list.map((t) => [t.id, t]));
  // 构建重试链：子任务（parent_task_id 指向同 Agent 原任务）应折叠替换原任务，避免重试被误算为新增 Agent。
  const latestRetryByOrigin = new Map();
  const retryTaskIds = new Set();
  for (const t of list) {
    if (!t.parent_task_id) continue;
    let root = byId.get(t.parent_task_id);
    const guard = new Set([t.id]);
    while (root?.parent_task_id && byId.has(root.parent_task_id) && !guard.has(root.id)) {
      guard.add(root.id);
      const parent = byId.get(root.parent_task_id);
      if (parent && parent.to_agent_id === root.to_agent_id) root = parent;
      else break;
    }
    if (root && root.to_agent_id === t.to_agent_id) {
      retryTaskIds.add(t.id);
      const prev = latestRetryByOrigin.get(root.id);
      if (!prev || Number(t.created_at || 0) >= Number(prev.created_at || 0)) {
        latestRetryByOrigin.set(root.id, t);
      }
    }
  }
  const resolveLatestAttempt = (t) => latestRetryByOrigin.get(t.id) || t;
  const collapseByAgent = (grp) => {
    const byAgent = new Map();
    for (const raw of grp) {
      const latest = resolveLatestAttempt(raw);
      const prev = byAgent.get(latest.to_agent_id);
      if (!prev || Number(latest.created_at || 0) >= Number(prev.created_at || 0)) {
        byAgent.set(latest.to_agent_id, latest);
      }
    }
    return [...byAgent.values()];
  };

  const batches = [];
  const wfMap = new Map();
  const adhocPool = [];

  for (const t of list) {
    if (t.run_id && t.step_index !== null && t.step_index !== undefined) {
      const k = `wf:${t.run_id}:${t.step_index}`;
      if (!wfMap.has(k)) wfMap.set(k, []);
      wfMap.get(k).push(t);
    } else if (
      !retryTaskIds.has(t.id) &&
      !isTrustedCoordRoundTask(t) &&
      !isTrustedCoordSubtask(t)
    ) {
      adhocPool.push(t);
    }
  }
  for (const [key, grp] of wfMap.entries()) {
    const collapsed = collapseByAgent(grp);
    if (collapsed.length >= 2) {
      batches.push({ key, tasks: collapsed, stepIndex: Number(grp[0].step_index), runId: grp[0].run_id });
    }
  }

  // 同发起方、同标题且创建时间差 <= 5 秒、面向不同 Agent 的非 workflow 非重试任务聚为一次并发扇出
  const used = new Set();
  for (let i = 0; i < adhocPool.length; i++) {
    const anchor = adhocPool[i];
    if (used.has(anchor.id)) continue;
    const grp = [anchor];
    for (let j = i + 1; j < adhocPool.length; j++) {
      const cand = adhocPool[j];
      if (used.has(cand.id)) continue;
      if (
        cand.from_node === anchor.from_node &&
        cand.title === anchor.title &&
        Math.abs(Number(cand.created_at || 0) - Number(anchor.created_at || 0)) <= 5000
      ) {
        grp.push(cand);
      }
    }
    const collapsed = collapseByAgent(grp);
    if (collapsed.length >= 2) {
      grp.forEach((x) => used.add(x.id));
      batches.push({ key: `fanout:${anchor.id}`, tasks: collapsed, stepIndex: null, runId: null });
    }
  }

  return batches.map((b) => {
    const batchIds = new Set(b.tasks.map((x) => x.id));
    const minCreated = b.tasks.reduce((m, t) => Math.min(m, Number(t.created_at || Infinity)), Infinity);
    const hasExplicitSummaryTask = list.some((t) => {
      if (batchIds.has(t.id) || retryTaskIds.has(t.id)) return false;
      if (Number(t.created_at || 0) < minCreated) return false;
      const title = String(t.title || "").trim();
      return title.startsWith("汇总：") || title.startsWith("汇总:") || t.source === "summarize";
    });
    const wfHasNextStep =
      b.stepIndex !== null &&
      wf &&
      wf.id === b.runId &&
      Array.isArray(wf.steps) &&
      wf.steps.length > b.stepIndex + 1 &&
      (wf.status === "completed" ||
        (Array.isArray(wf.step_states?.[b.stepIndex + 1]?.task_ids) &&
          wf.step_states[b.stepIndex + 1].task_ids.length > 0));
    return {
      ...b,
      summarized: Boolean(hasExplicitSummaryTask || wfHasNextStep),
    };
  });
}

function renderParallelReconcileCards(detail, agentMap, enabledAgents, controllerMap) {
  const batches = findParallelBatches(detail.tasks, detail.workflow_run);
  if (!batches.length) return "";
  const defaultLeader = enabledAgents.find((a) => a.role === "leader") || enabledAgents[0] || null;

  return batches
    .map((batch) => {
      const grp = batch.tasks;
      let validCount = 0;
      let reviewCount = 0;
      const rowsHtml = grp
        .map((t) => {
          const quality = evaluateReceiptQualityClient(t);
          const isEmpty = t.state === "completed" && quality === "empty";
          const isSummaryOnly = t.state === "completed" && quality === "summary_only";
          const isFail = FAILED_STATES.has(t.state);
          if (t.state === "completed" && !isEmpty) validCount += 1;
          if (isEmpty || isFail || t.state === "auth-required" || t.state === "input-required") reviewCount += 1;

          const badgeHtml = isEmpty
            ? `<span class="pill pill-warning recon-empty-badge">⚠ 空回执 · 未验证</span>`
            : isSummaryOnly
              ? `<span class="pill pill-success">已完成</span><span class="pill">仅摘要</span>`
              : `<span class="pill ${stateTone(t.state)}">${escapeHtml(stateLabel(t.state))}</span>`;
          const modelLabel = t.model || t.receipt?.meta?.actual_model || t.receipt?.data?.actual_model || "";
          const conclusion = isEmpty
            ? "未提交有效正文或交付物，请复核或重试"
            : String(t.receipt?.summary || t.receipt?.text || t.error_message || "等待执行中...").trim();
          const delivs = getTaskDeliverables(t);
          const canRetry = isEmpty || isFail || t.state === "canceled";

          return `
            <div class="recon-row ${isEmpty ? "is-empty-receipt" : ""}">
              <div class="recon-agent">
                ${agentAvatar(agentMap.get(t.to_agent_id) || { id: t.to_agent_id }, { size: "sm" })}
                <div style="min-width:0">
                  <div class="truncate" style="font-weight:600;font-size:13px">${escapeHtml(agentNameFromMap(agentMap, t.to_agent_id))}</div>
                  <div class="row" style="gap:4px;flex-wrap:wrap;margin-top:2px">
                    ${badgeHtml}
                    ${modelLabel ? `<span class="chip chip-model">${escapeHtml(modelLabel)}</span>` : ""}
                    ${passedThinkingText(t).text ? `<span class="chip chip-thinking">${escapeHtml(passedThinkingText(t).text)}</span>` : ""}
                    ${t.workspace || t.receipt?.meta?.workspace || t.receipt?.data?.workspace ? `<span class="chip" title="工作区">${escapeHtml(t.workspace || t.receipt?.meta?.workspace || t.receipt?.data?.workspace)}</span>` : ""}
                  </div>
                </div>
              </div>
              <div class="recon-content">
                <div class="recon-summary">${escapeHtml(conclusion)}</div>
                ${renderDeliverablesBar(delivs)}
              </div>
              <div class="recon-actions">
                <button type="button" class="btn btn-ghost btn-sm" data-scroll-task="${escapeHtml(t.id)}">定位正文</button>
                ${canRetry ? `<button type="button" class="btn btn-secondary btn-sm" data-retry-task="${escapeHtml(t.id)}">${uiIcon("retry", 12)} 重试</button>` : ""}
              </div>
            </div>
          `;
        })
        .join("");

      const canSummarize =
        !batch.summarized &&
        enabledAgents.length > 0 &&
        grp.some((t) => t.state === "completed" && evaluateReceiptQualityClient(t) !== "empty");
      const showSumBox = canSummarize && openReconcileSumKeys.has(batch.key);

      return `
        <section class="parallel-reconcile-card" data-reconcile-card="${escapeHtml(batch.key)}">
          <div class="row-between" style="flex-wrap:wrap;gap:8px;margin-bottom:10px">
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <strong style="font-size:13px">并行结果对账（${grp.length} 位 Agent · ${validCount} 份有效 · ${reviewCount} 份空回执/需复核）</strong>
            </div>
            ${
              canSummarize
                ? `<button type="button" class="btn btn-sm btn-primary" data-toggle-reconcile-sum="${escapeHtml(batch.key)}">${showSumBox ? "收起汇总" : "交给总管汇总 →"}</button>`
                : ""
            }
          </div>
          ${
            showSumBox
              ? `<form class="relay-inline-box stack-sm" style="margin-top:0;margin-bottom:10px" data-reconcile-sum-form="${escapeHtml(batch.key)}">
                  <div class="row" style="gap:8px;flex-wrap:wrap">
                    <select name="summarize_by" style="width:auto;min-width:180px">
                      ${enabledAgents
                        .map(
                          (ag) =>
                            `<option value="${escapeHtml(ag.id)}" ${defaultLeader?.id === ag.id ? "selected" : ""}>${escapeHtml(agentDisplayName(ag, ag.id))}${ag.role === "leader" ? "（总管）" : ""}</option>`
                        )
                        .join("")}
                    </select>
                    <input type="text" name="instruction" placeholder="汇总要求（可选，默认对比去重后给出结论）" style="flex:1;min-width:180px" />
                    <button type="submit" class="btn btn-sm btn-primary">立即派发汇总</button>
                    <button type="button" class="btn btn-sm btn-secondary" data-reconcile-open-modal="${escapeHtml(batch.key)}">在派单弹窗编辑</button>
                  </div>
                </form>`
              : ""
          }
          <div class="recon-list">${rowsHtml}</div>
        </section>
      `;
    })
    .join("");
}

function countTaskUniqueAttachments(t) {
  const keys = new Set();
  for (const att of t.attachments || []) {
    keys.add(attachmentUniqueKey(att));
  }
  for (const m of t.messages || []) {
    for (const att of m.attachments || []) {
      keys.add(attachmentUniqueKey(att));
    }
  }
  return keys.size;
}

function getOrphanTaskAttachments(t) {
  const inMessages = new Set();
  for (const m of t.messages || []) {
    for (const att of m.attachments || []) {
      inMessages.add(attachmentUniqueKey(att));
    }
  }
  return (t.attachments || []).filter((att) => !inMessages.has(attachmentUniqueKey(att)));
}

const THREAD_PAGE_SIZE = 12;
const THREAD_TASK_STEP = 5;
const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const FAILED_STATES = new Set(["failed", "rejected"]);

function threadUnresolvedFailCount(th) {
  if (Number.isFinite(Number(th?.unresolved_failed_count))) {
    return Number(th.unresolved_failed_count);
  }
  return Number(th?.states?.failed || 0) + Number(th?.states?.rejected || 0);
}

const THREAD_FILTERS = [
  { id: "all", label: "全部", match: () => true },
  { id: "pending", label: "待处理", match: (th) => th.pending_action_count > 0 || th.workflow?.status === "waiting_confirm" },
  {
    id: "active",
    label: "进行中",
    match: (th) =>
      Boolean(
        th.states?.working ||
          th.states?.submitted ||
          th.workflow?.status === "running" ||
          th.coordinator?.status === "running" ||
          th.coordinator?.status === "waiting_subtasks"
      ),
  },
  {
    id: "failed",
    label: "有失败",
    match: (th) =>
      threadUnresolvedFailCount(th) > 0 ||
      th.workflow?.status === "paused_error" ||
      th.coordinator?.status === "failed",
  },
];

function agentNameFromMap(agentMap, id) {
  const ag = agentMap.get(id);
  return ag ? agentDisplayName(ag, id) : id;
}

function threadMatchesSearch(th, q, agentName, actorName = null) {
  if (!q) return true;
  const fromLabel = typeof actorName === "function" && th.from_node ? actorName(th.from_node) : "";
  const hay = [th.title, th.context_id, th.from_node, fromLabel, th.workflow?.playbook_name, ...(th.agents || []).map(agentName)]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

function renderThreadStateSummary(th) {
  const states = th?.states || {};
  const parts = [
    ["working", "is-run", (states.working || 0) + (states.submitted || 0), "进行中"],
    ["pending", "is-warn", (states["input-required"] || 0) + (states["auth-required"] || 0), "待处理"],
    ["failed", "is-fail", threadUnresolvedFailCount(th), "未处理失败"],
    ["completed", "is-ok", states.completed || 0, "完成"],
  ].filter(([, , n]) => n > 0);
  return parts
    .map(([, cls, n, label]) => `<span class="thread-state-chip" title="${label} ${n}"><span class="status-dot ${cls}"></span>${n}</span>`)
    .join("");
}

function highlightSnippetHtml(snippet, query) {
  const src = String(snippet || "");
  const needle = String(query || "").trim();
  if (!src) return "";
  if (!needle) return escapeHtml(src);
  const lowerSrc = src.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let out = "";
  let pos = 0;
  while (pos < src.length) {
    const idx = lowerSrc.indexOf(lowerNeedle, pos);
    if (idx < 0) {
      out += escapeHtml(src.slice(pos));
      break;
    }
    if (idx > pos) out += escapeHtml(src.slice(pos, idx));
    out += `<mark>${escapeHtml(src.slice(idx, idx + needle.length))}</mark>`;
    pos = idx + needle.length;
  }
  return out;
}

function renderThreadItems(pageThreads, activeContextId, agentMap, agentName, searchQuery = "") {
  if (!pageThreads.length) return `<div class="panel-empty">没有符合条件的任务记录</div>`;
  return pageThreads
    .map(
      (th) => `
    <div class="thread-item ${th.context_id === activeContextId ? "active" : ""}" data-select-thread="${escapeHtml(th.context_id)}" ${th._matchedTaskId ? `data-matched-task="${escapeHtml(th._matchedTaskId)}"` : ""}>
      <div class="thread-item-head">
        <strong class="truncate">${escapeHtml(th.title || th.context_id)}</strong>
        <span class="thread-item-time">${formatRelativeTime(th.updated_at)}</span>
      </div>
      <div class="thread-agents">
        <span class="avatar-stack">${(th.agents || [])
          .slice(0, 4)
          .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentName(id) }))
          .join("")}</span>
        <span class="muted truncate">${(th.agents || []).map((id) => escapeHtml(agentName(id))).join(" · ")}</span>
      </div>
      <div class="thread-item-foot">
        <span class="thread-state-summary">${renderThreadStateSummary(th)}</span>
        <span class="muted">
          ${th.workflow ? `<span class="pill ${workflowStatusTone(th.workflow.status)}">${escapeHtml(th.workflow.playbook_name || "多步协作")} · ${th.workflow.current_step_index + 1}/${th.workflow.total_steps}</span> ` : ""}
          ${th.coordinator ? `<span class="pill ${coordinatorStatusTone(th.coordinator.status)}">负责人 · ${Number(th.coordinator.current_round || 1)}/${Number(th.coordinator.max_rounds || 8)}轮</span> ` : ""}
          ${th.task_count} 项${th.attachment_count ? ` · 📎 ${th.attachment_count}` : ""}${
            th.pending_action_count ? ` · <span class="thread-pending">${th.pending_action_count} 待处理</span>` : ""
          }
        </span>
      </div>
      ${th._searchSnippet ? `<div class="thread-search-snippet">${highlightSnippetHtml(th._searchSnippet, searchQuery)}</div>` : ""}
    </div>
  `
    )
    .join("");
}

export function renderThreadsView(container, refreshFn) {
  const s = store.state;
  if (!s) return;
  const threads = s.threads || [];
  if (!threads.length) {
    container.innerHTML = `<div class="empty-box">暂无任务记录。点击右上角「+ 发起任务」开始让 Agent 为你工作。</div>`;
    return;
  }

  const agentMap = new Map((s.agents || []).map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);
  const enabledAgents = sortAgentsForDisplay((s.agents || []).filter((a) => a.enabled));
  const agentName = (id) => agentNameFromMap(agentMap, id);
  const actorName = (id) => actorDisplayName(id, agentMap, controllerMap);
  const filterId = THREAD_FILTERS.some((f) => f.id === store.threadFilter) ? store.threadFilter : "all";
  const byFilter = threads.filter(THREAD_FILTERS.find((f) => f.id === filterId).match);

  const activeContextId = store.selectedThreadId || byFilter[0]?.context_id || threads[0].context_id;
  if (store.selectedThreadDetail?.context_id !== activeContextId && loadingContextId !== activeContextId) {
    loadingContextId = activeContextId;
    void api.getThread(activeContextId).then((res) => {
      loadingContextId = "";
      setState({ selectedThreadId: activeContextId, selectedThreadDetail: res.thread });
    }).catch(() => {
      loadingContextId = "";
    });
  }
  const detail = store.selectedThreadDetail?.context_id === activeContextId ? store.selectedThreadDetail : null;
  const counts = Object.fromEntries(THREAD_FILTERS.map((f) => [f.id, threads.filter(f.match).length]));

  container.innerHTML = `
    <div class="thread-layout">
      <aside class="thread-sidebar">
        <div class="thread-toolbar">
          <label class="thread-search">
            ${uiIcon("search", 14)}
            <input type="search" id="thread-search" placeholder="搜索标题、正文结论、Agent 或编号" value="${escapeHtml(store.threadSearch || "")}" />
          </label>
          <div class="seg-control thread-filter">
            ${THREAD_FILTERS.map(
              (f) => `<button type="button" class="seg-btn ${filterId === f.id ? "active" : ""}" data-thread-filter="${f.id}">${f.label}${
                f.id === "all" || counts[f.id] ? ` <span class="${f.id === "failed" || f.id === "pending" ? "seg-err-count" : ""}">${counts[f.id]}</span>` : ""
              }</button>`
            ).join("")}
          </div>
        </div>
        <div class="thread-list" id="thread-list"></div>
        <div class="thread-pager" id="thread-pager"></div>
      </aside>

      <div class="card thread-detail">
        ${
          detail
            ? renderThreadDetail(detail, agentMap, enabledAgents, controllerMap)
            : `<div class="muted" style="padding:30px;text-align:center">正在加载协作详情...</div>`
        }
      </div>
    </div>
  `;

  const listEl = container.querySelector("#thread-list");
  const pagerEl = container.querySelector("#thread-pager");
  const threadById = new Map(threads.map((th) => [th.context_id, th]));
  const activeFilterObj = THREAD_FILTERS.find((f) => f.id === filterId) || THREAD_FILTERS[0];

  const renderListRegion = () => {
    const rawQuery = String(store.threadSearch || "").trim();
    const q = rawQuery.toLowerCase();
    let matched;
    if (q && backendSearchState.query.toLowerCase() === q && Array.isArray(backendSearchState.results)) {
      const merged = [];
      const seenCtx = new Set();
      for (const r of backendSearchState.results) {
        const known = threadById.get(r.context_id);
        const item = known
          ? { ...known, _searchSnippet: r.snippet, _matchedTaskId: r.matched_task_id }
          : {
              context_id: r.context_id,
              title: r.title,
              from_node: r.from_node,
              agents: r.agents || [],
              task_count: r.task_count || 1,
              updated_at: r.updated_at,
              states: r.states || {},
              pending_action_count: Number(r.pending_action_count || 0),
              unresolved_failed_count: Number(r.unresolved_failed_count || 0),
              _searchSnippet: r.snippet,
              _matchedTaskId: r.matched_task_id,
            };
        if (filterId !== "all" && !activeFilterObj.match(item)) continue;
        seenCtx.add(item.context_id);
        merged.push(item);
      }
      for (const th of byFilter) {
        if (!seenCtx.has(th.context_id) && threadMatchesSearch(th, q, agentName, actorName)) {
          merged.push(th);
        }
      }
      matched = merged;
    } else {
      matched = byFilter.filter((th) => threadMatchesSearch(th, q, agentName, actorName));
    }

    const pageCount = Math.max(1, Math.ceil(matched.length / THREAD_PAGE_SIZE));
    const page = Math.min(Math.max(Number(store.threadPage) || 1, 1), pageCount);
    store.threadPage = page;
    const start = (page - 1) * THREAD_PAGE_SIZE;
    listEl.innerHTML = renderThreadItems(matched.slice(start, start + THREAD_PAGE_SIZE), activeContextId, agentMap, agentName, rawQuery);
    pagerEl.innerHTML =
      matched.length > THREAD_PAGE_SIZE
        ? `<button type="button" class="btn btn-ghost btn-sm btn-icon" data-thread-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页">${uiIcon("chevron-right", 14, "is-flipped")}</button>
           <span class="thread-pager-text">第 <strong>${page}</strong> / ${pageCount} 页 · 共 ${matched.length} 条记录</span>
           <button type="button" class="btn btn-ghost btn-sm btn-icon" data-thread-page="${page + 1}" ${page >= pageCount ? "disabled" : ""} aria-label="下一页">${uiIcon("chevron-right", 14)}</button>`
        : matched.length
          ? `<span class="thread-pager-text">共 ${matched.length} 条记录</span>`
          : "";

    listEl.querySelectorAll("[data-select-thread]").forEach((el) => {
      el.addEventListener("click", () => {
        const cid = el.getAttribute("data-select-thread");
        const matchedTaskId = el.getAttribute("data-matched-task") || "";
        store.pendingScrollTaskId = matchedTaskId;
        setState({ selectedThreadId: cid, selectedThreadDetail: null });
      });
    });
    pagerEl.querySelectorAll("[data-thread-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.threadPage = Number(btn.getAttribute("data-thread-page"));
        renderListRegion();
        listEl.scrollIntoView({ block: "nearest" });
      });
    });
  };
  renderListRegion();

  container.querySelector("#thread-search")?.addEventListener("input", (e) => {
    const val = String(e.target.value || "");
    store.threadSearch = val;
    store.threadPage = 1;
    const trimmed = val.trim();
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (!trimmed) {
      searchReqSeq += 1;
      backendSearchState = { query: "", results: null };
      renderListRegion();
      return;
    }
    renderListRegion();
    const seq = ++searchReqSeq;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (typeof api.searchThreads !== "function") return;
      void api.searchThreads(trimmed).then((res) => {
        if (seq !== searchReqSeq || String(store.threadSearch || "").trim() !== trimmed) return;
        backendSearchState = { query: trimmed, results: Array.isArray(res?.results) ? res.results : [] };
        renderListRegion();
      }).catch(() => {});
    }, 250);
  });
  container.querySelectorAll("[data-thread-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ threadFilter: btn.getAttribute("data-thread-filter"), threadPage: 1 });
    });
  });

  container.querySelector("[data-thread-more]")?.addEventListener("click", (e) => {
    const cid = e.currentTarget.getAttribute("data-thread-more");
    store.threadTaskVisible = { ...(store.threadTaskVisible || {}), [cid]: visibleTaskCount(cid) + THREAD_TASK_STEP };
    setState({});
  });

  container.querySelectorAll("[data-toggle-activity-progress]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rootId = btn.getAttribute("data-toggle-activity-progress") || "";
      if (!rootId) return;
      if (expandedActivityProgressRoots.has(rootId)) expandedActivityProgressRoots.delete(rootId);
      else expandedActivityProgressRoots.add(rootId);
      setState({});
    });
  });

  container.querySelector("[data-refresh-activities]")?.addEventListener("click", () => {
    if (detail) void ensureDetailActivities(detail, { force: true });
  });

  if (detail && detail.context_id === activeContextId) {
    void ensureDetailActivities(detail, { force: false });
  }

  bindThreadActions(container, refreshFn);

  if (store.pendingScrollTaskId && detail && detail.context_id === activeContextId) {
    const targetTid = store.pendingScrollTaskId;
    const hitCard = container.querySelector(`[data-task-card="${CSS.escape(targetTid)}"]`);
    if (hitCard) {
      store.pendingScrollTaskId = "";
      hitCard.classList?.add("is-search-hit");
      hitCard.scrollIntoView?.({ behavior: "smooth", block: "center" });
    } else if (Array.isArray(detail.tasks) && detail.tasks.some((t) => t.id === targetTid)) {
      store.threadTaskVisible = { ...(store.threadTaskVisible || {}), [detail.context_id]: detail.tasks.length };
      setState({});
    } else {
      store.pendingScrollTaskId = "";
    }
  }
}

function visibleTaskCount(contextId) {
  return Number(store.threadTaskVisible?.[contextId]) || THREAD_TASK_STEP;
}

function renderCoordTreeNode(task, { agentMap, isRound = false, labelPrefix = "" } = {}) {
  if (!task) return "";
  const ag = agentMap.get(task.to_agent_id);
  const agName = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const receiptQuality = evaluateReceiptQualityClient(task);
  const isEmptyReceipt = task.state === "completed" && receiptQuality === "empty";
  const isTerminal = TERMINAL_STATES.has(task.state);
  // 负责人轮次与协作子任务均由负责人状态机统一驱动，不提供单点重试。
  const durMs = task.completed_at && task.created_at
    ? Math.max(0, Number(task.completed_at) - Number(task.created_at))
    : task.state === "working" && (task.claimed_at || task.created_at)
      ? Math.max(0, Date.now() - Number(task.claimed_at || task.created_at))
      : null;
  const durLabel = durMs !== null ? (task.completed_at ? formatDuration(durMs) : `已运行 ${formatDuration(durMs)}`) : "";

  const schemaVal = task.receipt_schema_validation || task.progress?.receipt_schema_validation || null;
  const schemaBadgeHtml = schemaVal?.status === "failed"
    ? ` <span class="pill pill-danger" title="${escapeHtml((schemaVal.errors || []).join("; "))}">✗ schema校验失败</span>`
    : schemaVal?.status === "passed"
      ? ` <span class="pill pill-success">✓ schema已校验</span>`
      : "";
  const pillHtml = (isEmptyReceipt
    ? `<span class="pill pill-warning recon-empty-badge">⚠ 空回执</span>`
    : `<span class="pill ${stateTone(task.state)}">${escapeHtml(stateLabel(task.state))}</span>`) + schemaBadgeHtml;

  const delivs = getTaskDeliverables(task);
  const mergedAtts = [];
  const seenAttKeys = new Set();
  for (const att of [...(Array.isArray(task.attachments) ? task.attachments : []), ...(Array.isArray(task.receipt?.attachments) ? task.receipt.attachments : [])]) {
    if (!att) continue;
    const k = attachmentUniqueKey(att);
    if (k && seenAttKeys.has(k)) continue;
    if (k) seenAttKeys.add(k);
    mergedAtts.push(att);
  }
  const atts = mergedAtts;

  const previewText = task.error_message
    ? task.error_message
    : isEmptyReceipt
      ? "任务已结束，但未提交有效正文、附件或交付物"
      : stripMarkdown(String(task.receipt?.summary || task.receipt?.text || "")).slice(0, 200);

  return `
    <div class="${isRound ? "coord-round-head" : "coord-subtask-node"}" data-coord-node="${escapeHtml(task.id)}">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:7px;flex-wrap:wrap;min-width:0">
          ${labelPrefix ? `<span class="tag-subtle">${escapeHtml(labelPrefix)}</span>` : ""}
          ${agentAvatar(ag || { id: task.to_agent_id }, { size: "xs" })}
          <strong style="font-size:12px">${escapeHtml(agName)}</strong>
          ${pillHtml}
          ${
            task.model
              ? `<span class="chip chip-model">${escapeHtml(task.model)}</span>`
              : (task.receipt?.meta?.actual_model || task.receipt?.data?.actual_model)
                ? `<span class="chip chip-model chip-model-auto" title="工具实际使用模型">${escapeHtml(task.receipt?.meta?.actual_model || task.receipt?.data?.actual_model)}</span>`
                : ""
          }
          ${(() => {
            const passed = passedThinkingText(task);
            return passed.text
              ? `<span class="chip chip-thinking" title="${passed.actual ? "实际传递的思考等级" : "思考等级"}">${escapeHtml(passed.text)}</span>`
              : "";
          })()}
          ${Number(task.retry_count || 0) > 0 ? `<span class="chip chip-retry" title="该任务已自动重试 ${Number(task.retry_count)} 次">重试×${Number(task.retry_count)}</span>` : ""}
          ${!isRound && task.title ? `<span class="muted truncate" style="font-size:12px;max-width:260px">${escapeHtml(task.title)}</span>` : ""}
          ${durLabel ? `<span class="muted" style="font-size:11px">${escapeHtml(durLabel)}</span>` : ""}
        </div>
        <div class="row" style="gap:6px;flex-shrink:0">
          <button type="button" class="btn btn-ghost btn-sm" data-scroll-task="${escapeHtml(task.id)}">定位正文</button>
          ${
            !isTerminal
              ? (!isRound
                  ? `<button type="button" class="btn btn-danger btn-sm" data-skip-coord-subtask="${escapeHtml(task.id)}" title="取消这个子任务并跳过它，不会中止整条协作，其余子任务完成后将自动唤醒负责人进入下一轮">跳过此节点</button>`
                  : `<button type="button" class="btn btn-danger btn-sm" data-cancel-task="${escapeHtml(task.id)}">取消</button>`)
              : ""
          }
        </div>
      </div>
      ${previewText ? `<div class="${task.error_message || isEmptyReceipt ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;margin-top:6px;white-space:normal">${escapeHtml(previewText)}</div>` : ""}
      ${delivs.length ? `<div style="margin-top:6px">${renderDeliverablesBar(delivs)}</div>` : ""}
      ${atts.length ? `<div style="margin-top:6px">${renderAttachmentsBar(atts)}</div>` : ""}
      ${
        task.state === "auth-required"
          ? `<div style="margin-top:8px">${renderTaskAuthControls(task)}</div>`
          : task.state === "input-required"
            ? `<div style="margin-top:8px">${renderTaskReplyForm(task, { filesMap: replyPendingFiles })}</div>`
            : ""
      }
    </div>
  `;
}

function renderCoordinatorSection(detail, agentMap) {
  const coordinators = Array.isArray(detail?.coordinators) ? detail.coordinators : [];
  const coord = detail?.coordinator || (coordinators.length ? coordinators[coordinators.length - 1] : null);
  if (!coord) return "";

  const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const leaderAg = agentMap.get(coord.agent_id);
  const leaderName = leaderAg ? agentDisplayName(leaderAg, coord.agent_id) : coord.agent_id;
  const isCoordActive = coord.status === "running" || coord.status === "waiting_subtasks";
  const bannerCls =
    coord.status === "waiting_subtasks"
      ? "is-waiting"
      : coord.status === "failed"
        ? "is-error"
        : coord.status === "completed"
          ? "is-done"
          : "";

  const finalTask = (coord.final_task_id && taskById.get(coord.final_task_id)) || null;
  const finalText = coord.status === "completed" ? String(finalTask?.receipt?.text || finalTask?.receipt?.summary || "").trim() : "";
  const finalDelivs = finalTask ? getTaskDeliverables(finalTask) : [];
  const finalAtts = Array.isArray(finalTask?.receipt?.attachments) ? finalTask.receipt.attachments : [];

  const rounds = Array.isArray(coord.rounds) ? coord.rounds : [];
  const olderCoords = coordinators.filter((c) => c && c.root_task_id !== coord.root_task_id);
  const pendingNotes = Array.isArray(coord.pending_owner_notes)
    ? coord.pending_owner_notes.filter((n) => n && String(n.body || "").trim())
    : [];
  const canContinueCoord = !isCoordActive && ["completed", "failed", "stopped"].includes(coord.status);
  const showContinueBox = canContinueCoord && openCoordContinueRoots.has(coord.root_task_id);
  const isAtFinalRound = Number(coord.current_round || 1) >= Number(coord.max_rounds || 8);

  return `
    ${
      coord.status === "completed" && finalText
        ? `<div class="wf-final-card coord-final-card">
            <div class="row-between" style="margin-bottom:8px">
              <strong style="font-size:14px">${uiIcon("check", 14)} 最终结论</strong>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-coord-final">复制最终结论</button>
            </div>
            <div class="md-content" id="coord-final-content">${renderMarkdown(finalText)}</div>
            ${finalDelivs.length ? `<div style="margin-top:8px">${renderDeliverablesBar(finalDelivs)}</div>` : ""}
            ${renderAttachmentsBar(finalAtts)}
          </div>`
        : ""
    }

    <div class="coord-banner ${bannerCls}">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          ${agentAvatar(leaderAg || { id: coord.agent_id }, { size: "sm" })}
          <strong style="font-size:13px">${escapeHtml(leaderName)}</strong>
          <span class="pill ${coordinatorStatusTone(coord.status)}">${escapeHtml(coordinatorStatusLabel(coord.status))}</span>
          <span class="tag-subtle">第 ${Number(coord.current_round || 1)}/${Number(coord.max_rounds || 8)} 轮</span>
          <span class="tag-subtle">已派子任务 ${Number(coord.total_subtasks || 0)}/${Number(coord.max_subtasks || 12)}</span>
        </div>
        <div class="row" style="gap:6px;flex-shrink:0">
          ${
            isCoordActive
              ? `<button type="button" class="btn btn-sm btn-danger" data-coord-stop="${escapeHtml(detail.context_id)}" data-coord-root="${escapeHtml(coord.root_task_id)}">停止协作</button>`
              : canContinueCoord
                ? `<button type="button" class="btn btn-sm btn-primary" data-toggle-coord-continue="${escapeHtml(coord.root_task_id)}">继续推进（+4 轮）</button>`
                : ""
          }
        </div>
      </div>
      ${
        showContinueBox
          ? `<form class="coord-continue-box" data-coord-continue-form="${escapeHtml(detail.context_id)}" data-coord-root="${escapeHtml(coord.root_task_id)}">
              <input type="text" name="instruction" placeholder="可选：补充接下来的推进要求（留空则沿既有进展继续）" maxlength="4000" />
              <button type="submit" class="btn btn-sm btn-primary">确认继续</button>
              <button type="button" class="btn btn-sm btn-ghost" data-toggle-coord-continue="${escapeHtml(coord.root_task_id)}">取消</button>
            </form>`
          : ""
      }
      ${
        coord.status === "failed" && coord.error_message
          ? `<div class="error-banner" style="margin-top:10px;font-size:12px">异常中止：${escapeHtml(coord.error_message)}</div>`
          : coord.status === "stopped" && coord.stop_reason
            ? `<div class="muted" style="margin-top:8px;font-size:12px">已停止：${escapeHtml(coord.stop_reason)}</div>`
            : ""
      }
      ${
        isCoordActive && (Number(coord.pending_notes_count || 0) > 0 || pendingNotes.length > 0)
          ? `<div class="coord-pending-notes">
              <div style="font-weight:600;margin-bottom:4px">待下轮唤醒时优先响应的补充指示（${pendingNotes.length || Number(coord.pending_notes_count || 0)} 条）：</div>
              ${
                pendingNotes.length
                  ? `<ul>${pendingNotes.map((n) => `<li>${escapeHtml(n.body)}</li>`).join("")}</ul>`
                  : `<div class="muted">已提交补充指示，将在下一轮唤醒时带入总管上下文。</div>`
              }
            </div>`
          : ""
      }
      ${
        isCoordActive && !isAtFinalRound
          ? `<form class="coord-steer-bar" data-coord-steer-form="${escapeHtml(detail.context_id)}" data-coord-root="${escapeHtml(coord.root_task_id)}">
              <input type="text" name="note" placeholder="给总管捎句话（下轮唤醒时优先响应，不会打断当前在途子任务）" maxlength="4000" />
              <button type="submit" class="btn btn-sm btn-secondary">下轮生效</button>
            </form>`
          : isCoordActive && isAtFinalRound
            ? `<div class="muted" style="margin-top:8px;font-size:12px">当前已是最后一轮（第 ${Number(coord.current_round || 1)}/${Number(coord.max_rounds || 8)} 轮），本轮结束后可点击「继续推进（+4 轮）」追加补充要求。</div>`
            : ""
      }

      <div class="coord-tree">
        ${rounds
          .map((r) => {
            const rTask = taskById.get(r.task_id) || null;
            const subIds = Array.isArray(r.subtask_ids) ? r.subtask_ids : [];
            const subsHtml = subIds.length
              ? `<div class="coord-subtasks">
                  ${subIds
                    .map((sid) => {
                      const subTask = taskById.get(sid);
                      return subTask ? renderCoordTreeNode(subTask, { agentMap, isRound: false }) : "";
                    })
                    .join("")}
                </div>`
              : "";
            const pendingSubCount = subIds.filter((sid) => {
              const st = taskById.get(sid);
              return st && !TERMINAL_STATES.has(st.state);
            }).length;
            const waitHintHtml =
              coord.status === "waiting_subtasks" && !r.wakeup_task_id && rTask?.state === "completed" && pendingSubCount > 0
                ? `<div class="muted" style="font-size:11px;padding-left:14px">⏳ 等待 ${pendingSubCount}/${subIds.length} 个子任务全部终态后，中台将自动唤醒进入第 ${Number(r.round || 1) + 1} 轮</div>`
                : "";
            const roundLabel = r.round > 1 ? `第 ${r.round} 轮 · 自动唤醒` : `第 ${r.round} 轮 · 负责人`;
            return `
              <div class="coord-round-node">
                ${rTask ? renderCoordTreeNode(rTask, { agentMap, isRound: true, labelPrefix: roundLabel }) : `<div class="muted" style="font-size:12px">第 ${r.round} 轮 (${escapeHtml(r.task_id)})</div>`}
                ${subsHtml}
                ${waitHintHtml}
              </div>
            `;
          })
          .join("")}
      </div>
    </div>

    ${
      olderCoords.length
        ? `<details class="adv-details" style="margin-bottom:10px" ${olderCoords.some((c) => ["running", "waiting_subtasks"].includes(c.status)) ? "open" : ""}>
            <summary>查看本记录的更早负责人协作链（${olderCoords.length} 次）</summary>
            <div class="stack-sm">
              ${olderCoords
                .map((c) => {
                  const olderActive = c.status === "running" || c.status === "waiting_subtasks";
                  return `<div class="row-between card" style="padding:8px 10px;background:var(--surface)">
                    <div class="row" style="gap:8px;min-width:0">
                      <span class="pill ${coordinatorStatusTone(c.status)}">${escapeHtml(coordinatorStatusLabel(c.status))}</span>
                      <span class="truncate" style="font-size:12px">${escapeHtml(agentNameFromMap(agentMap, c.agent_id))}</span>
                    </div>
                    <div class="row" style="gap:8px;flex-shrink:0">
                      <span class="muted" style="font-size:11px">第 ${c.current_round}/${c.max_rounds} 轮 · ${c.total_subtasks} 子任务</span>
                      ${
                        olderActive
                          ? `<button type="button" class="btn btn-sm btn-danger" data-coord-stop="${escapeHtml(detail.context_id)}" data-coord-root="${escapeHtml(c.root_task_id)}">停止协作</button>`
                          : ""
                      }
                    </div>
                  </div>`;
                })
                .join("")}
            </div>
          </details>`
        : ""
    }
  `;
}

function renderWorkflowBanner(wf, tasks, agentMap, allRuns = [], controllerMap = null) {
  if (!wf) return "";
  const steps = Array.isArray(wf.steps) ? wf.steps : [];
  const stepStates = Array.isArray(wf.step_states) ? wf.step_states : [];
  const curIdx = Number(wf.current_step_index ?? 0);
  const bannerCls =
    wf.status === "waiting_confirm"
      ? "is-waiting"
      : wf.status === "paused_error"
        ? "is-error"
        : wf.status === "completed"
          ? "is-done"
          : "";

  const lastStepTaskIds = stepStates[steps.length - 1]?.task_ids || [];
  const finalAtts = [];
  for (const tid of lastStepTaskIds) {
    const t = tasks.find((x) => x.id === tid);
    if (t?.receipt?.attachments) finalAtts.push(...t.receipt.attachments);
  }

  let confirmPreviewHtml = "";
  if (wf.status === "waiting_confirm") {
    const curTaskIds = stepStates[curIdx]?.task_ids || [];
    const previewParts = [];
    for (const tid of curTaskIds) {
      const t = tasks.find((x) => x.id === tid);
      if (t?.state === "completed") {
        const txt = t.receipt?.text || t.receipt?.summary || "";
        if (txt) {
          previewParts.push(curTaskIds.length > 1 ? `**${actorDisplayName(t.to_agent_id, agentMap, controllerMap)}**：\n${txt}` : txt);
        }
      }
    }
    const previewText = previewParts.join("\n\n") || stepStates[curIdx]?.summary || "";
    if (previewText) {
      confirmPreviewHtml = `<div class="action-prompt md-content" style="margin:6px 0">${renderMarkdown(previewText.slice(0, 2400)) || escapeHtml(previewText)}</div>`;
    }
  }

  const olderRuns = Array.isArray(allRuns) ? allRuns.filter((r) => r && r.id !== wf.id) : [];

  return `
    ${
      wf.status === "completed" && wf.final_summary
        ? `<div class="wf-final-card">
            <div class="row-between" style="margin-bottom:8px">
              <strong style="font-size:14px">${uiIcon("check", 14)} 最终总结</strong>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-wf-final">复制最终总结</button>
            </div>
            <div class="md-content" id="wf-final-content">${renderMarkdown(wf.final_summary)}</div>
            ${renderAttachmentsBar(finalAtts)}
          </div>`
        : ""
    }

    <div class="wf-banner ${bannerCls}">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <div class="row" style="gap:8px">
          <span class="pill ${workflowStatusTone(wf.status)}">${workflowStatusLabel(wf.status)}</span>
          <strong style="font-size:13px">${escapeHtml(wf.playbook_name || "多步协作")}</strong>
          <span class="muted" style="font-size:12px">进度 ${Math.min(curIdx + 1, steps.length)}/${steps.length}</span>
        </div>
        ${
          wf.status === "running"
            ? `<button type="button" class="btn btn-sm btn-danger" data-thread-wf-cancel="${escapeHtml(wf.id)}">终止协作</button>`
            : ""
        }
      </div>

      <div class="wf-stepper">
        ${steps
          .map((st, idx) => {
            const ss = stepStates[idx] || {};
            const stStatus = ss.status || "pending";
            const nodeCls =
              stStatus === "completed"
                ? "is-completed"
                : stStatus === "running"
                  ? "is-running"
                  : stStatus === "waiting_confirm"
                    ? "is-waiting"
                    : stStatus === "paused_error"
                      ? "is-error"
                      : stStatus === "skipped"
                        ? "is-skipped"
                        : "";
            const mark =
              stStatus === "completed"
                ? "✓"
                : stStatus === "running"
                  ? "●"
                  : stStatus === "waiting_confirm"
                    ? "⏸"
                    : stStatus === "paused_error"
                      ? "!"
                      : stStatus === "skipped"
                        ? "–"
                        : "○";
            const nodeTitle = stStatus === "skipped" && ss.skip_reason ? ` title="${escapeHtml(ss.skip_reason)}"` : "";
            const stepAgents = Array.isArray(st.agents) ? st.agents : [];
            return `
              <div class="wf-step-node ${nodeCls}"${nodeTitle}>
                <div class="wf-step-head">
                  <span class="truncate">${idx + 1}. ${escapeHtml(st.name)}</span>
                  <span>${mark}${ss.round > 1 ? ` · 第${ss.round}轮` : ""}</span>
                </div>
                <div class="wf-step-agents">
                  <span class="avatar-stack">${stepAgents.slice(0, 3).map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs" })).join("")}</span>
                  <span class="truncate">${stepAgents.map((id) => escapeHtml(actorDisplayName(id, agentMap, controllerMap))).join("、")}</span>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>

      ${confirmPreviewHtml}
      ${renderWorkflowActionControls(wf, { prefix: "thread-wf" })}
    </div>

    ${
      olderRuns.length
        ? `<details class="adv-details" style="margin-bottom:10px">
            <summary>查看本记录的更早协作轮次（${olderRuns.length} 次）</summary>
            <div class="stack-sm">
              ${olderRuns
                .map(
                  (r) => `<div class="row-between card" style="padding:8px 10px;background:var(--surface)">
                    <div class="row" style="gap:8px;min-width:0">
                      <span class="pill ${workflowStatusTone(r.status)}">${workflowStatusLabel(r.status)}</span>
                      <span class="truncate" style="font-size:12px">${escapeHtml(r.playbook_name || r.title || "多步协作")}</span>
                    </div>
                    <span class="muted" style="font-size:11px">第 ${Math.min(Number(r.current_step_index ?? 0) + 1, (r.steps || []).length)}/${(r.steps || []).length} 步</span>
                  </div>`
                )
                .join("")}
            </div>
          </details>`
        : ""
    }
  `;
}

function renderRelayInlineBox(t, enabledAgents) {
  return `
    <form class="relay-inline-box stack-sm" data-relay-form="${escapeHtml(t.id)}">
      <div class="row-between">
        <strong style="font-size:12px">接力交给下一位 Agent（自动带上本条完整结果与附件）</strong>
        <button type="button" class="btn btn-ghost btn-sm" data-toggle-relay="${escapeHtml(t.id)}">收起</button>
      </div>
      ${renderAgentPills({ agents: enabledAgents, inputName: "relay_to" })}
      <div class="hidden" data-relay-sum-wrap="${escapeHtml(t.id)}">
        <label class="field">
          <span>已选多位接力对象，全部完成后是否自动汇总成一份最终总结？</span>
          <select name="summarize_by">
            <option value="" selected>各自单独回复，不需要汇总（默认）</option>
            ${enabledAgents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}">自动交给「${escapeHtml(agentDisplayName(a, a.id))}」汇总${a.role === "leader" ? "（总管）" : ""}</option>`
              )
              .join("")}
          </select>
        </label>
      </div>
      <div class="row" style="gap:8px">
        <input type="text" name="instruction" placeholder="补充接力要求（可选，如：请根据上述结果帮我写一版总结）" />
        <button type="submit" class="btn btn-sm btn-primary" style="white-space:nowrap">立即交棒</button>
      </div>
    </form>
  `;
}

function renderThreadDetail(detail, agentMap = new Map(), enabledAgents = [], controllerMap = null) {
  rawMessageStore.clear();
  cleanMessageStore.clear();
  const total = detail.tasks.length;
  const visible = Math.min(total, visibleTaskCount(detail.context_id));
  const hidden = total - visible;
  const shownTasks = detail.tasks.slice(total - visible);
  const doneCount = detail.tasks.filter((t) => t.state === "completed").length;
  const wf = detail.workflow_run || null;
  const wfActive = wf && ["running", "waiting_confirm", "paused_error"].includes(wf.status);
  const allCoords = Array.isArray(detail.coordinators) && detail.coordinators.length
    ? detail.coordinators
    : detail.coordinator
      ? [detail.coordinator]
      : [];
  const coord = detail.coordinator || (allCoords.length ? allCoords[allCoords.length - 1] : null);
  const activeCoordRootIds = new Set(
    allCoords
      .filter((c) => c && ["running", "waiting_subtasks"].includes(c.status))
      .map((c) => c.root_task_id)
  );
  const coordActive = activeCoordRootIds.size > 0;
  // 记录已在上方「过程树」中渲染交互控件的任务 ID，避免下方卡片重复挂载审批/回复表单与 DOM 冲突
  const coordTreeTaskIds = new Set();
  if (coord && Array.isArray(coord.rounds)) {
    for (const r of coord.rounds) {
      if (r?.task_id) coordTreeTaskIds.add(r.task_id);
      for (const sid of r?.subtask_ids || []) {
        if (sid) coordTreeTaskIds.add(sid);
      }
    }
  }
  const canDeleteThread = !wfActive && !coordActive && detail.tasks.every((t) => TERMINAL_STATES.has(t.state));
  const canMakeSchedule = total > 0 || Boolean(wf);

  return `
    <div class="thread-detail-head">
      <div style="min-width:0">
        <h2 class="thread-detail-title">${escapeHtml(detail.title)}</h2>
        <div class="thread-detail-meta">
          <span class="avatar-stack">${detail.agents
            .slice(0, 6)
            .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentNameFromMap(agentMap, id) }))
            .join("")}</span>
          <span>共 ${total} 项执行 · 完成 ${doneCount}</span>
          <span>发起人：${escapeHtml(actorDisplayName(detail.from_node, agentMap, controllerMap))}</span>
          <button type="button" class="msg-head-btn mono" data-copy-ctx="${escapeHtml(detail.context_id)}" title="点击复制记录编号">${escapeHtml(detail.context_id)}</button>
        </div>
      </div>
      <div class="thread-detail-actions">
        ${
          canMakeSchedule
            ? `<button type="button" class="btn btn-secondary btn-sm" id="thread-make-schedule-btn" title="基于此任务的参数一键创建定时任务">
                ${uiIcon("clock", 12)} 设为定时
              </button>`
            : ""
        }
        <button class="btn btn-primary btn-sm" id="thread-continue-btn" data-ctx="${escapeHtml(detail.context_id)}" data-agents="${escapeHtml(detail.agents.join(","))}">
          ${uiIcon("plus", 12)} 在此记录继续派任务
        </button>
        ${
          canDeleteThread
            ? `<button type="button" class="btn btn-ghost btn-sm btn-icon btn-danger-ghost" data-delete-thread="${escapeHtml(detail.context_id)}" title="删除整条记录" aria-label="删除整条记录">${uiIcon("trash", 14)}</button>`
            : ""
        }
      </div>
    </div>

    ${renderCoordinatorSection(detail, agentMap)}

    ${renderWorkflowBanner(wf, detail.tasks, agentMap, detail.workflow_runs || [], controllerMap)}

    ${renderParallelReconcileCards(detail, agentMap, enabledAgents, controllerMap)}

    ${renderActivitiesSection(detail, agentMap)}

    ${
      hidden > 0
        ? `<button type="button" class="thread-more-btn" data-thread-more="${escapeHtml(detail.context_id)}">
            ${uiIcon("chevron-down", 13, "is-flipped-v")} 显示更早的 ${Math.min(hidden, THREAD_TASK_STEP)} 项记录 <span class="muted">（还有 ${hidden} 项）</span>
          </button>`
        : ""
    }

    <div class="stack-md">
      ${shownTasks
        .map((t) => {
          const taskAttCount = countTaskUniqueAttachments(t);
          const orphanAtts = getOrphanTaskAttachments(t);
          const delivs = getTaskDeliverables(t);
          const receiptQuality = evaluateReceiptQualityClient(t);
          const isEmptyReceipt = t.state === "completed" && receiptQuality === "empty";
          const isTerminal = TERMINAL_STATES.has(t.state);
          const isFailed = FAILED_STATES.has(t.state);
          const isResolvedFail = isFailed && Boolean(t.resolved_at);
          const isCoordRound = isTrustedCoordRoundTask(t);
          const isCoordSub = isTrustedCoordSubtask(t);
          const isCoordAny = isCoordRound || isCoordSub;
          const taskCoordRootId = isCoordRound
            ? String(t.params.coordinator.root_task_id || t.id)
            : isCoordSub
              ? String(t.params._coord_subtask.root_task_id || "")
              : "";
          const inCoordTree = coordTreeTaskIds.has(t.id);
          const canRetry = !isCoordAny && (isFailed || t.state === "canceled" || isEmptyReceipt);
          const canRelay = t.state === "completed" && enabledAgents.length > 0 && (!isCoordAny || t.id === coord?.final_task_id);
          const canDeleteTask = isTerminal && !(taskCoordRootId && activeCoordRootIds.has(taskCoordRootId));
          const pillHtml = isResolvedFail
            ? `<span class="pill" title="该失败已处理，不再触发告警">${escapeHtml(stateLabel(t.state))} · 已处理</span>`
            : isEmptyReceipt
              ? `<span class="pill pill-warning recon-empty-badge" title="任务虽已结束，但未提交有效正文、附件或交付物">⚠ 空回执 · 未验证</span>`
              : `<span class="pill ${stateTone(t.state)}">${stateLabel(t.state)}</span>`;
          const schemaVal = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
          const schemaBadgeHtml = schemaVal?.status === "failed"
            ? `<span class="pill pill-danger" title="${escapeHtml((schemaVal.errors || []).join("; "))}">✗ schema校验失败</span>`
            : schemaVal?.status === "passed"
              ? `<span class="pill pill-success">✓ schema已校验</span>`
              : "";
          const prog = t.state === "working" && t.progress && typeof t.progress === "object" ? t.progress : null;
          const progText = prog ? [prog.stage, prog.detail || prog.message].filter(Boolean).map(String).join(" · ") : "";
          const rawPct = prog ? (prog.pct ?? prog.percent) : null;
          const progPct = rawPct !== null && rawPct !== undefined && Number.isFinite(Number(rawPct))
            ? Math.max(0, Math.min(100, Math.round(Number(rawPct))))
            : null;
          const stepLabel = t.step_index !== null && t.step_index !== undefined && wf?.steps?.[t.step_index]
            ? `<span class="tag-subtle">第 ${Number(t.step_index) + 1} 步 · ${escapeHtml(wf.steps[t.step_index].name)}</span>`
            : "";

          return `
        <div class="card thread-task-card${isResolvedFail ? " is-resolved-fail" : ""}" data-task-card="${escapeHtml(t.id)}" style="background:var(--bg);padding:14px">
          <div class="row-between">
            <div class="row" style="flex-wrap:wrap">
              ${pillHtml}
              ${schemaBadgeHtml}
              ${stepLabel}
              <strong>${escapeHtml(t.title)}</strong>
              <span class="thread-task-target" title="${escapeHtml(agentNameFromMap(agentMap, t.to_agent_id))}">${uiIcon("arrow-right", 12)}${agentAvatar(agentMap.get(t.to_agent_id) || { id: t.to_agent_id }, { size: "xs" })}<span>${escapeHtml(agentNameFromMap(agentMap, t.to_agent_id))}</span></span>
              ${
                t.model
                  ? `<span class="chip chip-model">${escapeHtml(t.model)}</span>`
                  : (t.receipt?.meta?.actual_model || t.receipt?.data?.actual_model)
                    ? `<span class="chip chip-model chip-model-auto" title="工具实际使用模型">${escapeHtml(t.receipt?.meta?.actual_model || t.receipt?.data?.actual_model)}</span>`
                    : ""
              }
              ${(() => {
                const passed = passedThinkingText(t);
                return passed.text
                  ? `<span class="chip chip-thinking" title="${passed.actual ? "实际传递的思考等级" : "思考等级"}">${escapeHtml(passed.text)}</span>`
                  : "";
              })()}
              ${t.workspace || t.receipt?.meta?.workspace || t.receipt?.data?.workspace ? `<span class="chip" title="工作区">${escapeHtml(t.workspace || t.receipt?.meta?.workspace || t.receipt?.data?.workspace)}</span>` : ""}
              ${taskAttCount ? `<span class="attachment-tag">📎 ${taskAttCount}</span>` : ""}
            </div>
            <div class="row" style="gap:6px;flex-shrink:0">
              ${
                canRelay
                  ? `<button type="button" class="btn btn-sm btn-secondary" data-toggle-relay="${escapeHtml(t.id)}">接力给下一位 →</button>`
                  : ""
              }
              ${
                !isTerminal
                  ? (!inCoordTree ? `<button type="button" class="btn btn-sm btn-danger" data-cancel-task="${escapeHtml(t.id)}">取消任务</button>` : "")
                  : `
                    ${
                      canRetry
                        ? `<button type="button" class="btn btn-sm ${isFailed && !isResolvedFail ? "btn-secondary" : "btn-ghost"}" data-retry-task="${escapeHtml(t.id)}">${uiIcon("retry", 12)} 重试</button>`
                        : ""
                    }
                    ${
                      isFailed && !isResolvedFail
                        ? `<button type="button" class="btn btn-sm btn-ghost" data-resolve-task="${escapeHtml(t.id)}">${uiIcon("check", 12)} 已处理</button>`
                        : ""
                    }
                    ${
                      canDeleteTask
                        ? `<button type="button" class="btn btn-sm btn-ghost btn-icon btn-danger-ghost" data-delete-task="${escapeHtml(t.id)}" title="删除这条记录" aria-label="删除任务">${uiIcon("trash", 13)}</button>`
                        : ""
                    }
                  `
              }
            </div>
          </div>

          ${orphanAtts.length ? `<div style="margin-top:8px">${renderAttachmentsBar(orphanAtts)}</div>` : ""}
          ${delivs.length ? `<div style="margin-top:8px">${renderDeliverablesBar(delivs)}</div>` : ""}
          ${
            progText
              ? `<div class="task-progress-row" style="margin-top:8px">
                  <span class="task-progress-chip">${escapeHtml(progText)}${progPct !== null ? ` · ${progPct}%` : ""}</span>
                  ${progPct !== null ? `<span class="task-progress-bar"><span style="width:${progPct}%"></span></span>` : ""}
                </div>`
              : ""
          }
          ${renderTaskT3Pulse(t, agentMap, {
            localDeviceId: String(
              store.state?.hub_device_id || (store.state?.devices || []).find((d) => d?.is_local)?.id || ""
            ).trim(),
          })}

          <div class="msg-timeline">
            ${(t.messages || [])
              .filter((m) => m.kind !== "status")
              .map((m, mIdx) => {
                const actorName = actorDisplayName(m.from_node, agentMap, controllerMap);
                const kindLabel = messageKindLabel(m.kind);
                const cls =
                  m.kind === "receipt"
                    ? "is-receipt"
                    : m.kind === "error"
                      ? "is-error"
                      : m.kind === "auth_request" || m.kind === "auth_decision" || m.kind === "question" || m.kind === "steer"
                        ? "is-auth"
                        : "";
                const hasBodyText = typeof m.body === "string" && m.body.trim().length > 0;
                const rawText = hasBodyText ? m.body : JSON.stringify(m.data || {});
                const canRenderMd = hasBodyText && !PLAIN_MSG_KINDS.has(m.kind);
                const msgKey = String(m.id || `${t.id}:${mIdx}`);
                rawMessageStore.set(msgKey, rawText);
                const isCoordProtocolDispatch = isCoordRound && m.kind === "dispatch" && hasBodyText;
                const cleanText = isCoordProtocolDispatch ? stripCoordinatorProtocolNoise(rawText, t) : rawText;
                const hasProtocolDiff = isCoordProtocolDispatch && cleanText !== rawText;
                if (hasProtocolDiff) {
                  cleanMessageStore.set(msgKey, cleanText);
                }
                const showProtocolRaw = hasProtocolDiff && protocolRawMessageKeys.has(msgKey);
                const displayText = hasProtocolDiff && !showProtocolRaw ? cleanText : rawText;
                const showRaw = rawViewMessageKeys.has(msgKey);
                const bodyHtml =
                  canRenderMd && !showRaw
                    ? `<div class="msg-body md-content" data-msg-body="${escapeHtml(msgKey)}">${renderMarkdown(displayText)}</div>`
                    : `<div class="msg-body" data-msg-body="${escapeHtml(msgKey)}">${escapeHtml(displayText)}</div>`;
                return `
                  <div class="msg-bubble ${cls}">
                    <div class="msg-head">
                      <span><strong>${escapeHtml(actorName)}</strong> · ${escapeHtml(kindLabel)}</span>
                      <span class="msg-head-right">
                        ${
                          hasProtocolDiff
                            ? `<button type="button" class="msg-head-btn" data-toggle-msg-protocol="${escapeHtml(msgKey)}" title="切换友好视图与完整协议原文">${showProtocolRaw ? "收起协议" : "协议原文"}</button>`
                            : ""
                        }
                        ${
                          canRenderMd
                            ? `<button type="button" class="msg-head-btn" data-toggle-msg-raw="${escapeHtml(msgKey)}" title="切换排版与纯文本">${showRaw ? "排版" : "原文"}</button>`
                            : ""
                        }
                        <button type="button" class="msg-head-btn" data-copy-msg="${escapeHtml(msgKey)}" title="复制正文">复制</button>
                        <span>${formatDateTime(m.created_at)}</span>
                      </span>
                    </div>
                    ${bodyHtml}
                    ${renderAttachmentsBar(m.attachments || [])}
                  </div>
                `;
              })
              .join("")}
          </div>

          ${openRelayTaskIds.has(t.id) && enabledAgents.length ? renderRelayInlineBox(t, enabledAgents) : ""}

          ${
            t.state === "auth-required" || t.state === "input-required"
              ? inCoordTree
                ? `<div class="muted" style="margin-top:8px;font-size:12px">请在上方「协作过程树」中处理本条任务的${t.state === "auth-required" ? "审批" : "回复"}。</div>`
                : t.state === "auth-required"
                  ? `<div style="margin-top:10px">${renderTaskAuthControls(t)}</div>`
                  : `<div style="margin-top:10px">${renderTaskReplyForm(t, { filesMap: replyPendingFiles })}</div>`
              : ""
          }
        </div>
      `;
        })
        .join("")}
    </div>
  `;
}

export function extractSchedulePrefillFromThread(detail, _playbooks = []) {
  void _playbooks;
  if (!detail) return null;
  const coord = detail.coordinator || (Array.isArray(detail.coordinators) ? detail.coordinators[detail.coordinators.length - 1] : null);
  const wf = detail.workflow_run || (Array.isArray(detail.workflow_runs) ? detail.workflow_runs[0] : null) || null;
  const baseName = String(detail.title || wf?.title || "").trim();

  if (coord) {
    const rootTask = (Array.isArray(detail.tasks) ? detail.tasks : []).find((t) => t.id === coord.root_task_id) || detail.tasks?.[0] || null;
    const rawStr = String(rootTask?.input_text || baseName);
    const guideOffset = rootTask?.params?.coordinator?.guide_offset;
    let rawSlice = rawStr;
    if (Number.isInteger(guideOffset) && guideOffset >= 0 && guideOffset <= rawStr.length) {
      rawSlice = rawStr.slice(0, guideOffset);
    } else {
      const markerIdx = rawStr.lastIndexOf("\n\n---\n【负责人异步协作指引】");
      rawSlice = markerIdx >= 0 ? rawStr.slice(0, markerIdx) : rawStr;
    }
    const extOffset = rootTask?.params?.coordinator?.external_data_offset;
    if (Number.isInteger(extOffset) && extOffset >= 0 && extOffset <= rawSlice.length) {
      rawSlice = rawSlice.slice(0, extOffset);
    }
    const rawInput = rawSlice.trim();
    const leaderId = coord.agent_id || rootTask?.to_agent_id || "";
    return {
      name: baseName,
      steps: [{ name: "负责人异步协作", agents: leaderId ? [leaderId] : [], instruction: "" }],
      coordinator: {
        enabled: true,
        max_rounds: Number(coord.max_rounds || 8),
        max_subtasks: Number(coord.max_subtasks || 12),
        ...(Array.isArray(coord.allowed_agents) && coord.allowed_agents.length ? { allowed_agents: [...coord.allowed_agents] } : {}),
        ...(Number.isInteger(Number(coord.deadline_sec)) && Number(coord.deadline_sec) >= 60 ? { deadline_sec: Number(coord.deadline_sec) } : {}),
      },
      input_text: rawInput || baseName,
    };
  }

  if (wf && Array.isArray(wf.steps) && wf.steps.length > 0) {
    const rawSteps = wf.steps;
    const lastStep = rawSteps[rawSteps.length - 1];
    const hasSummarizeTail =
      rawSteps.length >= 2 &&
      lastStep?.key === "summarize" &&
      Array.isArray(lastStep?.agents) &&
      lastStep.agents.length === 1;
    const execSteps = (hasSummarizeTail ? rawSteps.slice(0, -1) : rawSteps).slice(0, 6);
    const steps = execSteps.map((st) => ({
      name: String(st?.name || "").trim(),
      agents: Array.isArray(st?.agents) ? [...st.agents].map(String).filter(Boolean) : [],
      instruction: String(st?.instruction || "").trim(),
    }));
    const summarizeBy = hasSummarizeTail ? String(lastStep.agents[0] || "").trim() : "";
    const summarizePrompt = hasSummarizeTail ? String(lastStep.instruction || "").trim() : "";
    return {
      name: baseName,
      steps,
      ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
      ...(summarizeBy && summarizePrompt ? { summarize_prompt: summarizePrompt } : {}),
      input_text: String(wf.goal_text || rawSteps[0]?.instruction || baseName).trim(),
    };
  }

  const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];
  if (!tasks.length) {
    const to = [...new Set((detail.agents || []).map(String).filter(Boolean))];
    return {
      name: baseName,
      steps: [{ name: "", agents: to, instruction: "" }],
      input_text: baseName,
    };
  }
  const firstCreated = Number(tasks[0]?.created_at || 0);
  const firstRound = tasks.filter(
    (t) => !t.parent_task_id && Math.abs(Number(t.created_at || 0) - firstCreated) <= 2000
  );
  const pickTasks = firstRound.length ? firstRound : [tasks[0]];
  const to = [...new Set(pickTasks.map((t) => t.to_agent_id).filter(Boolean))];
  return {
    name: baseName,
    steps: [{ name: "", agents: to, instruction: "" }],
    input_text: String(pickTasks[0]?.input_text || baseName).trim(),
  };
}

function bindThreadActions(container, refreshFn) {
  container.querySelector("#thread-make-schedule-btn")?.addEventListener("click", () => {
    const prefill = extractSchedulePrefillFromThread(store.selectedThreadDetail, store.state?.playbooks || []);
    if (!prefill) return;
    resetScheduleModalState("hub", prefill);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: prefill });
  });

  const contBtn = container.querySelector("#thread-continue-btn");
  contBtn?.addEventListener("click", () => {
    const ctx = contBtn.getAttribute("data-ctx") || "";
    const agents = (contBtn.getAttribute("data-agents") || "").split(",").filter(Boolean);
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: ctx,
      dispatchPreselect: agents,
    });
  });

  container.querySelectorAll("[data-copy-ctx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void copyText(btn.getAttribute("data-copy-ctx") || "", "已复制记录编号");
    });
  });

  container.querySelector("#btn-copy-wf-final")?.addEventListener("click", () => {
    const text = store.selectedThreadDetail?.workflow_run?.final_summary || "";
    if (text) void copyText(text, "已复制最终结论");
  });

  container.querySelector("#btn-copy-coord-final")?.addEventListener("click", () => {
    const detail = store.selectedThreadDetail;
    const coord = detail?.coordinator;
    const finalTask = coord?.final_task_id
      ? (detail.tasks || []).find((t) => t.id === coord.final_task_id)
      : null;
    const text = String(finalTask?.receipt?.text || finalTask?.receipt?.summary || "").trim();
    if (text) void copyText(text, "已复制最终结论");
  });

  const reloadThreadAndState = async () => {
    if (store.selectedThreadId) {
      const r = await api.getThread(store.selectedThreadId);
      setState({ selectedThreadDetail: r.thread });
    }
    await refreshFn();
  };

  container.querySelectorAll("[data-coord-stop]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.getAttribute("data-coord-stop");
      const rootId = btn.getAttribute("data-coord-root") || "";
      if (!cid || !confirm("确认停止负责人异步协作并取消全部在途任务吗？")) return;
      try {
        await api.stopCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), reason: "在协作详情页手动停止" });
        showToast("已停止负责人异步协作");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-coord-steer-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const cid = form.getAttribute("data-coord-steer-form");
      const rootId = form.getAttribute("data-coord-root") || "";
      const fd = new FormData(form);
      const note = String(fd.get("note") || "").trim();
      if (!note) {
        showToast("请输入要补充给总管的指示", true);
        return;
      }
      try {
        await api.steerCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), note });
        showToast("已记录，将在下一轮唤醒时交给总管");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-toggle-coord-continue]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rootId = btn.getAttribute("data-toggle-coord-continue") || "";
      if (!rootId) return;
      if (openCoordContinueRoots.has(rootId)) openCoordContinueRoots.delete(rootId);
      else openCoordContinueRoots.add(rootId);
      renderThreadsView(container, refreshFn);
    });
  });

  container.querySelectorAll("[data-coord-continue-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const cid = form.getAttribute("data-coord-continue-form");
      const rootId = form.getAttribute("data-coord-root") || "";
      const fd = new FormData(form);
      const instruction = String(fd.get("instruction") || "").trim();
      try {
        await api.continueCoordinator(cid, {
          ...(rootId ? { root_task_id: rootId } : {}),
          instruction,
          add_rounds: 4,
          add_subtasks: 8,
        });
        if (rootId) openCoordContinueRoots.delete(rootId);
        showToast("已续接总管继续推进（+4 轮）");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-skip-coord-subtask]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-skip-coord-subtask");
      if (!id) return;
      if (!confirm("确认跳过该子任务吗？跳过该子任务不会终止整条协作，其余子任务完成后将自动唤醒负责人进入下一轮。")) return;
      try {
        await api.cancelTask(id, "在协作过程树跳过此子任务");
        showToast("已跳过该子任务");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  bindWorkflowActionEvents(container, { prefix: "thread-wf", reloadFn: reloadThreadAndState, cancelSource: "在协作详情页" });

  const buildBatchSummarizeText = (batchTasks, customInstruction = "") => {
    const header = customInstruction.trim() || "请对比以下各位 Agent 的并行产出，去重并整理出一份完整清晰的综合结论：";
    const agentMap = new Map((store.state?.agents || []).map((a) => [a.id, a]));
    const parts = batchTasks
      .filter((t) => t.state === "completed" && evaluateReceiptQualityClient(t) !== "empty")
      .map((t) => {
        const body = String(t.receipt?.text || t.receipt?.summary || "").trim();
        const label = agentNameFromMap(agentMap, t.to_agent_id);
        return `### ${label}${label !== t.to_agent_id ? ` (${t.to_agent_id})` : ""}\n${body}`;
      });
    return parts.length ? `${header}\n\n${parts.join("\n\n")}` : "";
  };

  const collectUniqueBatchAttachments = (batchTasks) => {
    const seen = new Set();
    const out = [];
    for (const t of batchTasks || []) {
      for (const att of t.receipt?.attachments || []) {
        if (!att) continue;
        const k = attachmentUniqueKey(att);
        if (k && seen.has(k)) continue;
        if (k) seen.add(k);
        out.push(att);
      }
    }
    return out;
  };

  container.querySelectorAll("[data-scroll-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.getAttribute("data-scroll-task");
      if (!tid || !store.selectedThreadDetail) return;
      let card = container.querySelector(`[data-task-card="${CSS.escape(tid)}"]`);
      if (!card) {
        const cid = store.selectedThreadDetail.context_id;
        store.threadTaskVisible = { ...(store.threadTaskVisible || {}), [cid]: store.selectedThreadDetail.tasks.length };
        store.pendingScrollTaskId = tid;
        setState({});
        return;
      }
      card.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });

  container.querySelectorAll("[data-toggle-reconcile-sum]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-toggle-reconcile-sum");
      if (!key) return;
      if (openReconcileSumKeys.has(key)) openReconcileSumKeys.delete(key);
      else openReconcileSumKeys.add(key);
      renderThreadsView(container, refreshFn);
    });
  });

  container.querySelectorAll("[data-reconcile-sum-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const key = form.getAttribute("data-reconcile-sum-form");
      const detail = store.selectedThreadDetail;
      if (!detail) return;
      const batch = findParallelBatches(detail.tasks, detail.workflow_run).find((b) => b.key === key);
      if (!batch) return;
      const fd = new FormData(form);
      const target = String(fd.get("summarize_by") || "").trim();
      const instr = String(fd.get("instruction") || "").trim();
      if (!target) {
        showToast("请选择汇总 Agent", true);
        return;
      }
      const sumText = buildBatchSummarizeText(batch.tasks, instr);
      if (!sumText) {
        showToast("当前尚无有效回执可供汇总", true);
        return;
      }
      const atts = collectUniqueBatchAttachments(batch.tasks);
      try {
        await api.dispatchTask({
          to: target,
          context_id: detail.context_id,
          title: `汇总：${detail.title || detail.context_id}`.slice(0, 80),
          input_text: sumText,
          ...(atts.length ? { attachments: atts } : {}),
        });
        openReconcileSumKeys.delete(key);
        showToast("已交给总管汇总");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-reconcile-open-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-reconcile-open-modal");
      const detail = store.selectedThreadDetail;
      if (!detail) return;
      const batch = findParallelBatches(detail.tasks, detail.workflow_run).find((b) => b.key === key);
      if (!batch) return;
      const leader = (store.state?.agents || []).find((a) => a.enabled && a.role === "leader");
      setState({
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchContextId: detail.context_id,
        dispatchPreselect: leader ? [leader.id] : [],
        dispatchGoalPrefill: buildBatchSummarizeText(batch.tasks),
      });
    });
  });

  container.querySelectorAll("[data-toggle-relay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.getAttribute("data-toggle-relay");
      if (openRelayTaskIds.has(tid)) openRelayTaskIds.delete(tid);
      else openRelayTaskIds.add(tid);
      renderThreadsView(container, refreshFn);
    });
  });

  container.querySelectorAll("[data-relay-form]").forEach((form) => {
    const tid = form.getAttribute("data-relay-form");
    const sumWrap = form.querySelector(`[data-relay-sum-wrap="${CSS.escape(tid)}"]`);
    form.querySelectorAll('input[name="relay_to"]').forEach((chk) => {
      chk.addEventListener("change", () => {
        const cnt = form.querySelectorAll('input[name="relay_to"]:checked').length;
        sumWrap?.classList.toggle("hidden", cnt < 2);
      });
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const targets = fd.getAll("relay_to").map(String).filter(Boolean);
      if (!targets.length) {
        showToast("请至少选择 1 位下一棒 Agent", true);
        return;
      }
      const summarizeBy = targets.length >= 2 ? String(fd.get("summarize_by") || "").trim() : "";
      const instruction = String(fd.get("instruction") || "").trim();
      try {
        await api.relayTask(tid, {
          to: targets,
          instruction,
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
        });
        openRelayTaskIds.delete(tid);
        showToast("已接力交给下一位继续");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  bindTaskActionEvents(container, {
    reloadFn: reloadThreadAndState,
    filesMap: replyPendingFiles,
    cancelMessage: "控制台手动取消",
    denyDefaultNote: "拒绝",
    replyToast: "已发送回复",
    resolveToast: "已标为已处理",
  });

  container.querySelectorAll("[data-delete-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认删除这条任务记录吗？将一并删除该任务下的全部聊天和附件关联，删除后不可恢复。")) return;
      const id = btn.getAttribute("data-delete-task");
      const wasOnlyTask = (store.selectedThreadDetail?.tasks?.length || 0) <= 1;
      try {
        await api.deleteTask(id);
        showToast("任务记录已删除");
        if (wasOnlyTask) {
          setState({ selectedThreadId: null, selectedThreadDetail: null });
          await refreshFn();
        } else {
          await reloadThreadAndState();
        }
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-delete-thread]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认删除整条协作记录吗？将一并清理其下所有任务和附件关联，删除后不可恢复。")) return;
      const cid = btn.getAttribute("data-delete-thread");
      try {
        await api.deleteThread(cid);
        showToast("协作记录已删除");
        setState({ selectedThreadId: null, selectedThreadDetail: null });
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  const resolveShownMsgText = (key) => {
    if (cleanMessageStore.has(key) && !protocolRawMessageKeys.has(key)) {
      return cleanMessageStore.get(key) || "";
    }
    return rawMessageStore.get(key) || "";
  };

  const applyMsgBodyRender = (key) => {
    const bodyEl = container.querySelector(`[data-msg-body="${CSS.escape(key)}"]`);
    if (!bodyEl) return;
    const text = resolveShownMsgText(key);
    if (rawViewMessageKeys.has(key)) {
      bodyEl.classList.remove("md-content");
      bodyEl.textContent = text;
    } else {
      bodyEl.classList.add("md-content");
      bodyEl.innerHTML = renderMarkdown(text);
      bindMarkdownCopy(bodyEl);
    }
  };

  container.querySelectorAll("[data-toggle-msg-protocol]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-toggle-msg-protocol") || "";
      if (!key || !cleanMessageStore.has(key)) return;
      if (protocolRawMessageKeys.has(key)) {
        protocolRawMessageKeys.delete(key);
        btn.textContent = "协议原文";
      } else {
        protocolRawMessageKeys.add(key);
        btn.textContent = "收起协议";
      }
      applyMsgBodyRender(key);
    });
  });

  container.querySelectorAll("[data-toggle-msg-raw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-toggle-msg-raw") || "";
      if (!key || !rawMessageStore.has(key)) return;
      const nextRaw = !rawViewMessageKeys.has(key);
      if (nextRaw) {
        rawViewMessageKeys.add(key);
        btn.textContent = "排版";
      } else {
        rawViewMessageKeys.delete(key);
        btn.textContent = "原文";
      }
      applyMsgBodyRender(key);
    });
  });

  container.querySelectorAll("[data-copy-msg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-copy-msg") || "";
      if (!key || !rawMessageStore.has(key)) return;
      void copyText(resolveShownMsgText(key), "已复制正文");
    });
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}

function collectDetailRootTaskIds(detail) {
  const tasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
  const ordered = [];
  const seen = new Set();
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const t = tasks[i];
    const rootId = String(t?.root_task_id || t?.id || "").trim();
    if (!rootId || seen.has(rootId)) continue;
    seen.add(rootId);
    ordered.push(rootId);
    if (ordered.length >= 5) break;
  }
  return ordered;
}

async function ensureDetailActivities(detail, { force = false } = {}) {
  const rootIds = collectDetailRootTaskIds(detail);
  if (rootIds.length === 0) return;
  const now = Date.now();
  const hasWorking = (detail?.tasks || []).some((t) => t.state === "working" || t.state === "submitted");
  const ttlMs = hasWorking ? 3000 : 15_000;
  let changed = false;

  await Promise.all(
    rootIds.map(async (rootId) => {
      const prev = threadActivitiesCache.get(rootId);
      if (prev?.loading) return;
      if (!force && prev && now - (prev.loadedAt || 0) < ttlMs) return;
      threadActivitiesCache.set(rootId, {
        items: prev?.items || [],
        loading: true,
        loadedAt: prev?.loadedAt || 0,
        error: "",
      });
      try {
        const res = await api.getTaskActivities(rootId, { scope: "chain", limit: 100 });
        threadActivitiesCache.set(rootId, {
          items: Array.isArray(res?.activities) ? res.activities : [],
          loading: false,
          loadedAt: Date.now(),
          error: "",
        });
        changed = true;
      } catch (err) {
        threadActivitiesCache.set(rootId, {
          items: prev?.items || [],
          loading: false,
          loadedAt: Date.now(),
          error: err?.message || "加载失败",
        });
        changed = true;
      }
    })
  );

  if (changed && store.selectedThreadId === detail.context_id) {
    setState({});
  }
}

function isSafeHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function parseActivityTimeMs(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw ?? "").trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  return Date.parse(s);
}

function renderActivityEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return "";
  const chips = evidence
    .map((ev) => {
      if (!ev || typeof ev !== "object") return "";
      const type = String(ev.type || "").trim().toLowerCase();
      const label = String(ev.label || ev.file_id || ev.url || ev.ref || "").trim();
      if (!label) return "";
      const fileId = ev.file_id
        || (/^hub:\/\/files\/([A-Za-z0-9._-]+)$/.exec(String(ev.uri || ev.ref || "").trim())?.[1] ?? "");
      if (type === "file" && fileId) {
        const href = `/api/v1/files/${encodeURIComponent(String(fileId))}`;
        return `<a class="activity-evidence-chip" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">文件 · ${escapeHtml(label)}</a>`;
      }
      const linkHref = String(ev.url || ev.ref || "").trim();
      if ((type === "link" || type === "url") && isSafeHttpUrl(linkHref)) {
        return `<a class="activity-evidence-chip" href="${escapeHtml(linkHref)}" target="_blank" rel="noopener noreferrer">链接 · ${escapeHtml(label)}</a>`;
      }
      const prefix = type === "commit" ? "提交" : type === "symbol" ? "符号" : type === "path" ? "路径" : "证据";
      return `<span class="activity-evidence-chip mono">${escapeHtml(prefix)} · ${escapeHtml(label)}</span>`;
    })
    .filter(Boolean);
  if (chips.length === 0) return "";
  return `<div class="activity-evidence-row">${chips.join("")}</div>`;
}

function renderActivityItem(item, agentMap, taskTitleMap = null) {
  const kind = String(item?.kind || "progress");
  const isFinding = kind === "finding";
  const isSystem = kind === "system" || item?.source_type === "system";
  const kindLabel = isFinding ? "关键发现" : isSystem ? "系统事件" : "常规进度";
  const kindTone = isFinding ? "pill-warning" : isSystem ? "pill-primary" : "";
  const cls = isFinding ? "is-finding" : isSystem ? "is-system" : "is-progress";
  const actorId = String(item?.actor_id || item?.actor_agent_id || "").trim();
  const actorAgent = actorId && agentMap
    ? (typeof agentMap.get === "function" ? agentMap.get(actorId) : agentMap[actorId])
    : null;
  const actor = isSystem && (!actorId || actorId === "system" || actorId === "hub")
    ? "Hub 系统"
    : (actorId ? agentDisplayName(actorAgent, actorId) : (isSystem ? "Hub 系统" : "未知成员"));
  const taskId = String(item?.task_id || "").trim();
  const rawTitle = taskId && taskTitleMap
    ? (typeof taskTitleMap.get === "function" ? taskTitleMap.get(taskId) : taskTitleMap[taskId])
    : "";
  const taskTitle = String(rawTitle || "").trim();
  const taskTitleChip = taskTitle
    ? `<span class="muted truncate" style="max-width:220px" title="${escapeHtml(taskId ? `${taskTitle} (${taskId})` : taskTitle)}">${escapeHtml(taskTitle)}</span>`
    : "";
  const createdAtMs = parseActivityTimeMs(item?.created_at);
  const timeText = Number.isFinite(createdAtMs) ? formatRelativeTime(createdAtMs) : "";
  const exactTime = Number.isFinite(createdAtMs) ? formatDateTime(createdAtMs) : "";
  return `
    <div class="activity-item ${cls}"${taskId ? ` data-task-id="${escapeHtml(taskId)}" title="任务 ${escapeHtml(taskId)}"` : ""}>
      <div class="activity-item-head">
        <span class="pill ${kindTone}">${escapeHtml(kindLabel)}</span>
        <strong class="activity-actor">${escapeHtml(actor)}</strong>
        ${taskTitleChip}
        <span class="muted activity-time" title="${escapeHtml(exactTime)}">${escapeHtml(timeText)}</span>
      </div>
      <div class="activity-item-body">${escapeHtml(item?.body || "")}</div>
      ${renderActivityEvidence(item?.evidence)}
    </div>
  `;
}

function renderActivitiesSection(detail, agentMap) {
  const rootIds = collectDetailRootTaskIds(detail);
  if (rootIds.length === 0) return "";

  const taskTitleMap = new Map();
  for (const t of Array.isArray(detail?.tasks) ? detail.tasks : []) {
    if (t?.id && t?.title) taskTitleMap.set(t.id, String(t.title).trim());
  }

  const groups = rootIds
    .map((rootId) => {
      const entry = threadActivitiesCache.get(rootId) || { items: [], loading: false, error: "" };
      return { rootId, ...entry };
    })
    .filter((g) => g.items.length > 0 || g.error);

  if (groups.length === 0) return "";

  const totalCount = groups.reduce((acc, g) => acc + g.items.length, 0);
  const bodyHtml = groups
    .map((g) => {
      const highlighted = g.items.filter((it) => it.kind === "finding" || it.kind === "system" || it.source_type === "system");
      const progressItems = g.items.filter((it) => it.kind === "progress" && it.source_type !== "system");
      const expanded = expandedActivityProgressRoots.has(g.rootId);
      const rootLabel = taskTitleMap.get(g.rootId) || g.rootId;
      const rootHeader = groups.length > 1
        ? `<div class="activity-group-head muted" title="${escapeHtml(g.rootId)}">任务链 ${escapeHtml(rootLabel)}（${g.items.length} 条）</div>`
        : "";
      const errorHtml = g.error
        ? `<div class="muted" style="font-size:12px">动态加载失败：${escapeHtml(g.error)}</div>`
        : "";
      const toggleBtn = progressItems.length > 0
        ? `<button type="button" class="btn btn-ghost btn-sm activity-toggle-btn" data-toggle-activity-progress="${escapeHtml(g.rootId)}">
            ${expanded ? `收起 ${progressItems.length} 条常规进度` : `展开 ${progressItems.length} 条常规进度`}
          </button>`
        : "";
      return `
        <div class="activity-group">
          ${rootHeader}
          ${errorHtml}
          ${highlighted.map((it) => renderActivityItem(it, agentMap, taskTitleMap)).join("")}
          ${toggleBtn}
          ${expanded ? `<div class="activity-progress-list">${progressItems.map((it) => renderActivityItem(it, agentMap, taskTitleMap)).join("")}</div>` : ""}
        </div>
      `;
    })
    .join("");

  return `
    <section class="activity-section" aria-label="工作动态">
      <div class="activity-section-head">
        <div class="row" style="gap:6px">
          <strong style="font-size:13px">工作动态</strong>
          <span class="tag-subtle">${totalCount} 条</span>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-refresh-activities="1">刷新动态</button>
      </div>
      <div class="activity-list">
        ${bodyHtml}
      </div>
    </section>
  `;
}
