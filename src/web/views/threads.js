// 任务记录页主视图：串联左侧 4 Tab 列表、右侧三层阅读深度详情、长记录自动翻页定位与 SSE 状态保稳。

import { api } from "../api.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { renderThreadListSidebar } from "../components/thread-list.js";
import { renderThreadDetailView } from "../components/thread-process.js";
import { setState, store } from "../state.js";
import {
  buildThreadListModel,
  buildThreadViewModel,
  evaluateReceiptQualityVM,
  stripProtocolNoise,
} from "../thread-view-model.js";
import {
  actorDisplayName,
  agentDisplayName,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  copyText,
  escapeHtml,
  formatDateTime,
  formatRelativeTime,
  showToast,
} from "../utils.js";

let loadingContextId = "";
let loadingOlderContextId = "";
let searchTimer = null;
let searchReqSeq = 0;
let backendSearchState = { query: "", loading: false, error: "", results: null };
let openMenuContextId = "";
const replyPendingFiles = new Map(); // taskId -> uploaded file descriptors
const replyDrafts = new Map(); // taskId -> textarea draft
const steerDrafts = new Map(); // rootTaskId -> steer input draft
const continueDrafts = new Map(); // rootTaskId -> continue textarea draft
const openCoordContinueRoots = new Set();
const threadActivitiesCache = new Map(); // rootTaskId -> { items, loading, loadedAt, error }
const searchPageExhausted = new Set(); // `${contextId}:${taskId}`
const THREAD_LIST_PAGE_SIZE = 30;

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

// 保持既有公共导出契约：评估单任务回执质量（empty / summary_only / verified）
export function evaluateReceiptQualityClient(t) {
  return evaluateReceiptQualityVM(t);
}

// 保持既有公共导出契约：剥离负责人协议指引与 XML 围栏标签壳
export function stripCoordinatorProtocolNoise(rawText, task = null) {
  return stripProtocolNoise(rawText, task);
}

// 保持既有公共导出契约：从协作记录提取定时任务预填参数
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

function getExpandedSet(mapObj, contextId) {
  const arr = Array.isArray(mapObj?.[contextId]) ? mapObj[contextId] : [];
  return new Set(arr);
}

function toggleInMapSet(storeKey, contextId, itemId) {
  const cur = store[storeKey] && typeof store[storeKey] === "object" ? store[storeKey] : {};
  const set = new Set(Array.isArray(cur[contextId]) ? cur[contextId] : []);
  if (set.has(itemId)) set.delete(itemId);
  else set.add(itemId);
  store[storeKey] = { ...cur, [contextId]: [...set] };
}

function ensureInMapSet(storeKey, contextId, itemId) {
  const cur = store[storeKey] && typeof store[storeKey] === "object" ? store[storeKey] : {};
  const set = new Set(Array.isArray(cur[contextId]) ? cur[contextId] : []);
  if (set.has(itemId)) return false;
  set.add(itemId);
  store[storeKey] = { ...cur, [contextId]: [...set] };
  return true;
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
    if (ordered.length >= 6) break;
  }
  return ordered;
}

function collectCachedActivitiesForDetail(detail) {
  const rootIds = collectDetailRootTaskIds(detail);
  const merged = [];
  const seen = new Set();
  for (const rootId of rootIds) {
    const entry = threadActivitiesCache.get(rootId);
    if (!entry || !Array.isArray(entry.items)) continue;
    for (const act of entry.items) {
      const k = act?.id || `${act?.task_id}:${act?.created_at}:${act?.body}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(act);
    }
  }
  return merged;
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

// 长记录翻页加载更早任务，合并后保持 origin 与最新状态不变
async function loadOlderTasks(contextId) {
  const cur = store.selectedThreadDetail;
  if (!cur || cur.context_id !== contextId) return false;
  const pg = cur.pagination;
  if (!pg?.has_more || loadingOlderContextId === contextId) return false;
  loadingOlderContextId = contextId;
  try {
    const res = await api.getThread(contextId, {
      limit: 100,
      before_created_at: pg.next_before_created_at,
      before_rowid: pg.next_before_rowid,
    });
    const olderThread = res?.thread;
    if (!olderThread || store.selectedThreadId !== contextId) return false;
    const latest = store.selectedThreadDetail;
    const existingIds = new Set((latest?.tasks || []).map((t) => t.id));
    const prepended = (olderThread.tasks || []).filter((t) => t && !existingIds.has(t.id));
    const mergedTasks = [...prepended, ...(latest?.tasks || [])];
    const nextPg = olderThread.pagination
      ? {
          ...olderThread.pagination,
          returned_tasks: mergedTasks.length,
        }
      : { ...pg, has_more: false, returned_tasks: mergedTasks.length };
    setState({
      selectedThreadDetail: {
        ...latest,
        origin: olderThread.origin || latest.origin,
        tasks: mergedTasks,
        pagination: nextPg,
      },
    });
    return prepended.length > 0;
  } catch (err) {
    showToast(err?.message || "加载更早记录失败", true);
    return false;
  } finally {
    loadingOlderContextId = "";
  }
}

// 捕获重渲染前的滚动条与焦点草稿，避免 SSE 推送打断阅读或清掉输入内容
function captureInteractionSnapshot(container) {
  const sidebarScroll = container.querySelector("[data-thread-list-scroll]")?.scrollTop ?? null;
  const detailScroll = container.querySelector("[data-thread-detail-scroll]")?.scrollTop ?? null;

  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    const tid = form.getAttribute("data-reply-form");
    const ta = form.querySelector('textarea[name="body"]');
    if (tid && ta) replyDrafts.set(tid, ta.value);
  });
  container.querySelectorAll("[data-coord-steer-form]").forEach((form) => {
    const rootId = form.getAttribute("data-coord-root") || form.getAttribute("data-coord-steer-form");
    const inp = form.querySelector('input[name="note"]');
    if (rootId && inp) steerDrafts.set(rootId, inp.value);
  });
  container.querySelectorAll("[data-coord-continue-form]").forEach((form) => {
    const rootId = form.getAttribute("data-coord-continue-form");
    const ta = form.querySelector('textarea[name="instruction"]');
    if (rootId && ta) continueDrafts.set(rootId, ta.value);
  });

  let focusSpec = null;
  const ae = typeof document !== "undefined" ? document.activeElement : null;
  if (ae && container.contains(ae)) {
    const selStart = typeof ae.selectionStart === "number" ? ae.selectionStart : null;
    const selEnd = typeof ae.selectionEnd === "number" ? ae.selectionEnd : null;
    if (ae.matches?.("[data-thread-search]")) {
      focusSpec = { selector: "[data-thread-search]", selStart, selEnd };
    } else if (ae.closest?.("[data-reply-form]")) {
      const tid = ae.closest("[data-reply-form]").getAttribute("data-reply-form");
      if (tid) focusSpec = { selector: `[data-reply-form="${CSS.escape(tid)}"] textarea[name="body"]`, selStart, selEnd };
    } else if (ae.closest?.("[data-coord-steer-form]")) {
      const rootId = ae.closest("[data-coord-steer-form]").getAttribute("data-coord-steer-form");
      if (rootId) focusSpec = { selector: `[data-coord-steer-form="${CSS.escape(rootId)}"] input[name="note"]`, selStart, selEnd };
    } else if (ae.closest?.("[data-coord-continue-form]")) {
      const rootId = ae.closest("[data-coord-continue-form]").getAttribute("data-coord-continue-form");
      if (rootId) focusSpec = { selector: `[data-coord-continue-form="${CSS.escape(rootId)}"] textarea[name="instruction"]`, selStart, selEnd };
    }
  }
  return { sidebarScroll, detailScroll, focusSpec };
}

function restoreInteractionSnapshot(container, snap) {
  if (!snap) return;
  const sidebarEl = container.querySelector("[data-thread-list-scroll]");
  if (sidebarEl && snap.sidebarScroll !== null) sidebarEl.scrollTop = snap.sidebarScroll;
  const detailEl = container.querySelector("[data-thread-detail-scroll]");
  if (detailEl && snap.detailScroll !== null) detailEl.scrollTop = snap.detailScroll;
  if (snap.focusSpec?.selector) {
    const el = container.querySelector(snap.focusSpec.selector);
    if (el && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
      if (snap.focusSpec.selStart !== null && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(snap.focusSpec.selStart, snap.focusSpec.selEnd ?? snap.focusSpec.selStart);
        } catch {}
      }
    }
  }
}

export function renderThreadsView(container, refreshFn) {
  const s = store.state;
  if (!s) return;
  const threads = Array.isArray(s.threads) ? s.threads : [];
  if (!threads.length) {
    container.innerHTML = `<div class="empty-box">暂无任务记录。点击右上角「+ 发起任务」开始让 Agent 为你工作。</div>`;
    return;
  }

  const snap = captureInteractionSnapshot(container);
  const agentMap = new Map((s.agents || []).map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);
  const normalizedFilter = store.threadFilter === "failed" ? "abnormal" : (store.threadFilter || "all");
  const listModel = buildThreadListModel(threads, {
    filter: normalizedFilter,
    scheduledSummary: s.scheduled_summary || null,
    agentMap,
    controllerMap,
  });

  const fallbackFirst =
    listModel.visibleItems[0]?.context_id ||
    listModel.routineScheduled[0]?.context_id ||
    threads[0].context_id;
  const activeContextId = store.selectedThreadId || fallbackFirst;

  if (store.selectedThreadDetail?.context_id !== activeContextId && loadingContextId !== activeContextId) {
    loadingContextId = activeContextId;
    void api
      .getThread(activeContextId)
      .then((res) => {
        loadingContextId = "";
        if (store.selectedThreadId && store.selectedThreadId !== activeContextId) return;
        setState({ selectedThreadId: activeContextId, selectedThreadDetail: res.thread });
      })
      .catch(() => {
        loadingContextId = "";
      });
  }

  const detail = store.selectedThreadDetail?.context_id === activeContextId ? store.selectedThreadDetail : null;
  const rawLogMode = Boolean(store.threadRawLogMode?.[activeContextId]);
  const reqExpanded = Boolean(store.threadExpandedRequirement?.[activeContextId]);
  const replyExpanded = Boolean(store.threadExpandedReply?.[activeContextId]);
  const expandedNodeIds = getExpandedSet(store.threadExpandedNodes, activeContextId);
  const expandedChainIds = getExpandedSet(store.threadExpandedChains, activeContextId);
  const localDeviceId = String(
    s.hub_device_id || (s.devices || []).find((d) => d?.is_local)?.id || ""
  ).trim();
  const pageHostname = typeof globalThis.location?.hostname === "string" ? globalThis.location.hostname : "";

  let vm = null;
  let detailHtml = `<div class="muted" style="padding:36px;text-align:center">正在加载协作详情…</div>`;
  if (detail) {
    const activities = collectCachedActivitiesForDetail(detail);
    vm = buildThreadViewModel(detail, { agentMap, controllerMap, activities });


    const activeCoordRootId = vm.header.activeCoordinator?.root_task_id || "";
    const latestCoordRootId = vm.header.latestCoordinator?.root_task_id || "";
    const taskTitleMap = new Map();
    for (const t of detail.tasks || []) {
      if (t?.id && t?.title) taskTitleMap.set(t.id, String(t.title).trim());
    }

    detailHtml = renderThreadDetailView(vm, {
      rawLogMode,
      menuOpen: openMenuContextId === activeContextId,
      reqExpanded,
      replyExpanded,
      continueOpen: Boolean(latestCoordRootId && openCoordContinueRoots.has(latestCoordRootId)),
      continueDraft: latestCoordRootId ? (continueDrafts.get(latestCoordRootId) || "") : "",
      steerDraft: activeCoordRootId ? (steerDrafts.get(activeCoordRootId) || "") : "",
      replyDrafts,
      expandedNodeIds,
      expandedChainIds,
      highlightTaskId: store.pendingScrollTaskId || "",
      pagination: detail.pagination || null,
      agentMap,
      controllerMap,
      pageHostname,
      localDeviceId,
      renderTaskT3PulseFn: renderTaskT3Pulse,
      renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, taskTitleMap),
    });
  }

  const sidebarHtml = renderThreadListSidebar({
    listModel,
    selectedThreadId: activeContextId,
    searchQuery: store.threadSearch || "",
    searchState: backendSearchState,
    scheduledExpanded: Boolean(store.threadScheduledExpanded),
    page: store.threadPage || 1,
    pageSize: THREAD_LIST_PAGE_SIZE,
    agentMap,
    controllerMap,
  });

  container.innerHTML = `
    <div class="thread-layout tr-layout">
      <aside class="thread-sidebar tr-sidebar-wrap">
        ${sidebarHtml}
      </aside>
      <div class="card thread-detail tr-detail-scroll" data-thread-detail-scroll>
        ${detailHtml}
      </div>
    </div>
  `;

  restoreInteractionSnapshot(container, snap);
  bindSidebarEvents(container, refreshFn);
  if (detail && vm) {
    void ensureDetailActivities(detail, { force: false });
    bindDetailEvents(container, detail, vm, refreshFn);
    handlePendingSearchScroll(container, detail, vm);
  }
}

function handlePendingSearchScroll(container, detail, vm) {
  const targetTid = String(store.pendingScrollTaskId || "").trim();
  if (!targetTid) return;
  const cid = detail.context_id;
  const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];
  const inLoaded = tasks.some((t) => t.id === targetTid);

  if (!inLoaded) {
    const exhaustKey = `${cid}:${targetTid}`;
    if (detail.pagination?.has_more && !searchPageExhausted.has(exhaustKey)) {
      void loadOlderTasks(cid).then((loadedMore) => {
        if (!loadedMore) searchPageExhausted.add(exhaustKey);
      });
      return;
    }
    store.pendingScrollTaskId = "";
    return;
  }

  // 若命中节点在默认折叠的历史委托链中，或节点尚未展开，则自动展开后重渲染定位
  let needRerender = false;
  for (const chain of vm.processModel?.chains || []) {
    const hasTarget = (chain.stages || []).some((st) => {
      const checkNode = (n) => n && (n.taskId === targetTid || (n.followUps || []).some(checkNode));
      return checkNode(st.leaderNode) || (st.workerNodes || []).some(checkNode);
    });
    if (hasTarget && chain.collapsedByDefault) {
      if (ensureInMapSet("threadExpandedChains", cid, chain.rootTaskId)) needRerender = true;
    }
  }
  if (!store.threadRawLogMode?.[cid]) {
    if (ensureInMapSet("threadExpandedNodes", cid, targetTid)) needRerender = true;
  }
  if (needRerender) {
    setState({});
    return;
  }

  const hitEl = container.querySelector(`[data-task-id="${CSS.escape(targetTid)}"]`);
  if (hitEl) {
    store.pendingScrollTaskId = "";
    hitEl.classList?.add("is-search-hit");
    hitEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
  } else {
    store.pendingScrollTaskId = "";
  }
}

function bindSidebarEvents(container) {
  const searchInput = container.querySelector("[data-thread-search]");
  searchInput?.addEventListener("input", (e) => {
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
      backendSearchState = { query: "", loading: false, error: "", results: null };
      setState({});
      return;
    }
    backendSearchState = { query: trimmed, loading: true, error: "", results: null };
    setState({});
    const seq = ++searchReqSeq;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (typeof api.searchThreads !== "function") return;
      void api
        .searchThreads(trimmed)
        .then((res) => {
          if (seq !== searchReqSeq || String(store.threadSearch || "").trim() !== trimmed) return;
          backendSearchState = {
            query: trimmed,
            loading: false,
            error: "",
            results: Array.isArray(res?.results) ? res.results : [],
          };
          setState({});
        })
        .catch((err) => {
          if (seq !== searchReqSeq) return;
          backendSearchState = {
            query: trimmed,
            loading: false,
            error: err?.message || "请求失败",
            results: [],
          };
          setState({});
        });
    }, 250);
  });

  container.querySelector("[data-clear-thread-search]")?.addEventListener("click", () => {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchReqSeq += 1;
    backendSearchState = { query: "", loading: false, error: "", results: null };
    setState({ threadSearch: "", threadPage: 1 });
  });

  container.querySelectorAll("[data-thread-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ threadFilter: btn.getAttribute("data-thread-filter") || "all", threadPage: 1 });
    });
  });

  container.querySelectorAll("[data-select-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      const cid = el.getAttribute("data-select-thread");
      if (!cid) return;
      const matchedTaskId = el.getAttribute("data-select-task") || "";
      openMenuContextId = "";
      store.pendingScrollTaskId = matchedTaskId;
      if (store.selectedThreadId === cid && store.selectedThreadDetail?.context_id === cid) {
        setState({});
      } else {
        setState({ selectedThreadId: cid, selectedThreadDetail: null });
      }
    });
  });

  container.querySelectorAll("[data-thread-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = Number(btn.getAttribute("data-thread-page") || 1);
      if (Number.isFinite(p) && p >= 1) setState({ threadPage: p });
    });
  });

  container.querySelector("[data-toggle-scheduled-fold]")?.addEventListener("click", () => {
    setState({ threadScheduledExpanded: !store.threadScheduledExpanded });
  });

  container.querySelector("[data-jump-schedules]")?.addEventListener("click", () => {
    setState({ activeTab: "schedules" });
  });
}

function bindDetailEvents(container, detail, vm, refreshFn) {
  const cid = detail.context_id;
  const reloadThreadAndState = async () => {
    try {
      const r = await api.getThread(cid);
      if (store.selectedThreadId === cid) {
        setState({ selectedThreadDetail: r.thread });
      }
    } catch {}
    await refreshFn?.();
  };

  // 右上角「···」菜单及点击外部自动收起
  container.querySelector("[data-toggle-thread-menu]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openMenuContextId = openMenuContextId === cid ? "" : cid;
    setState({});
  });
  if (openMenuContextId === cid) {
    container.addEventListener(
      "click",
      (e) => {
        if (openMenuContextId !== cid) return;
        if (e.target?.closest?.("[data-thread-more-menu], [data-toggle-thread-menu]")) return;
        openMenuContextId = "";
        setState({});
      },
      { once: true }
    );
  }

  container.querySelectorAll("[data-toggle-raw-log]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openMenuContextId = "";
      const cur = Boolean(store.threadRawLogMode?.[cid]);
      store.threadRawLogMode = { ...(store.threadRawLogMode || {}), [cid]: !cur };
      setState({});
    });
  });

  container.querySelector("[data-thread-relay-latest]")?.addEventListener("click", () => {
    openMenuContextId = "";
    const latestDone = [...(detail.tasks || [])]
      .reverse()
      .find((t) => t.state === "completed" && String(t.receipt?.text || t.receipt?.summary || "").trim());
    const prefill = latestDone
      ? `请基于上一棒结果继续推进：\n\n${String(latestDone.receipt?.text || latestDone.receipt?.summary || "").trim().slice(0, 3000)}`
      : "";
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: cid,
      dispatchPreselect: Array.isArray(detail.agents) ? [...detail.agents] : [],
      ...(prefill ? { dispatchGoalPrefill: prefill } : {}),
    });
  });

  container.querySelector("[data-thread-make-schedule]")?.addEventListener("click", () => {
    openMenuContextId = "";
    const prefill = extractSchedulePrefillFromThread(detail, store.state?.playbooks || []);
    if (!prefill) return;
    resetScheduleModalState("hub", prefill);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: prefill });
  });

  container.querySelector("[data-copy-context-id]")?.addEventListener("click", () => {
    openMenuContextId = "";
    void copyText(cid, "已复制记录编号");
    setState({});
  });

  container.querySelector("[data-delete-thread]")?.addEventListener("click", async () => {
    openMenuContextId = "";
    if (!confirm("确认删除整条协作记录吗？将一并清理其下所有任务和附件关联，删除后不可恢复。")) return;
    try {
      await api.deleteThread(cid);
      showToast("协作记录已删除");
      setState({ selectedThreadId: null, selectedThreadDetail: null });
      await refreshFn?.();
    } catch (err) {
      showToast(err?.message || "删除失败", true);
    }
  });

  // 需求与最终答复展开/收起
  container.querySelector("[data-toggle-requirement]")?.addEventListener("click", () => {
    const cur = Boolean(store.threadExpandedRequirement?.[cid]);
    store.threadExpandedRequirement = { ...(store.threadExpandedRequirement || {}), [cid]: !cur };
    setState({});
  });

  container.querySelector("[data-toggle-full-reply]")?.addEventListener("click", () => {
    const cur = Boolean(store.threadExpandedReply?.[cid]);
    store.threadExpandedReply = { ...(store.threadExpandedReply || {}), [cid]: !cur };
    setState({});
  });

  // 扇出多意见：一键综合
  container.querySelector("[data-fanout-summarize]")?.addEventListener("click", () => {
    const opinions = vm.resultSection?.opinions || [];
    const parts = opinions
      .filter((op) => op.text)
      .map((op) => `### ${op.agentName}\n${op.text}`);
    const prefill = parts.length
      ? `请综合以下各位成员的独立意见，对比异同并给出最终建议：\n\n${parts.join("\n\n")}`
      : "";
    const leader = (store.state?.agents || []).find((a) => a.enabled && a.role === "leader");
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: cid,
      dispatchPreselect: leader ? [leader.id] : [],
      dispatchGoalPrefill: prefill,
    });
  });

  // 顶部「待你处理」：审批批准 / 拒绝
  container.querySelectorAll("[data-decide-approve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.getAttribute("data-decide-approve");
      const note = container.querySelector(`[data-decide-note="${CSS.escape(tid)}"]`)?.value?.trim() || "";
      try {
        await api.decideApproval(tid, "approve", note);
        showToast("已批准继续执行");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "审批失败", true);
      }
    });
  });

  container.querySelectorAll("[data-decide-deny]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.getAttribute("data-decide-deny");
      const note = container.querySelector(`[data-decide-note="${CSS.escape(tid)}"]`)?.value?.trim() || "拒绝";
      try {
        await api.decideApproval(tid, "deny", note);
        showToast("已拒绝该请求");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "操作失败", true);
      }
    });
  });

  // 顶部「待你处理」：快捷回复选项
  container.querySelectorAll("[data-quick-reply-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.getAttribute("data-quick-reply-task");
      const val = btn.getAttribute("data-quick-reply-value") || "";
      if (!tid || !val) return;
      try {
        await api.replyTask(tid, val);
        replyDrafts.delete(tid);
        showToast("已发送回复");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "发送回复失败", true);
      }
    });
  });

  // 顶部「待你处理」：回复附件上传与表单提交
  container.querySelectorAll("[data-reply-file-input]").forEach((inp) => {
    inp.addEventListener("change", async () => {
      const tid = inp.getAttribute("data-reply-file-input");
      const files = Array.from(inp.files || []);
      if (!tid || !files.length) return;
      const statusEl = container.querySelector(`[data-reply-file-status="${CSS.escape(tid)}"]`);
      if (statusEl) statusEl.textContent = `正在上传 ${files.length} 个文件…`;
      const existing = replyPendingFiles.get(tid) || [];
      try {
        for (const f of files) {
          const uploaded = await api.uploadFile(f, { taskId: tid });
          if (uploaded?.file) existing.push(uploaded.file);
        }
        replyPendingFiles.set(tid, existing);
        if (statusEl) statusEl.textContent = `已附带 ${existing.length} 个文件`;
      } catch (err) {
        showToast(err?.message || "文件上传失败", true);
        if (statusEl) statusEl.textContent = existing.length ? `已附带 ${existing.length} 个文件` : "";
      } finally {
        inp.value = "";
      }
    });
  });

  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const tid = form.getAttribute("data-reply-form");
      const ta = form.querySelector('textarea[name="body"]');
      const body = String(ta?.value || "").trim();
      const atts = replyPendingFiles.get(tid) || [];
      if (!body && !atts.length) {
        showToast("请输入回复内容或附带文件", true);
        return;
      }
      try {
        await api.replyTask(tid, body || "（见附件）", atts);
        replyDrafts.delete(tid);
        replyPendingFiles.delete(tid);
        showToast("已发送回复");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "回复失败", true);
      }
    });
  });

  // Workflow 控制按钮
  container.querySelectorAll("[data-wf-confirm]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-wf-confirm");
      const note = container.querySelector(`[data-wf-confirm-note="${CSS.escape(runId)}"]`)?.value?.trim() || "";
      try {
        await api.confirmWorkflow(runId, note);
        showToast("已确认进入下一步");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "确认失败", true);
      }
    });
  });

  container.querySelectorAll("[data-wf-sendback]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-wf-sendback");
      const note = container.querySelector(`[data-wf-confirm-note="${CSS.escape(runId)}"]`)?.value?.trim() || "";
      try {
        await api.sendBackWorkflow(runId, { note });
        showToast("已退回修改");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "退回失败", true);
      }
    });
  });

  container.querySelectorAll("[data-wf-retry]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-wf-retry");
      try {
        await api.retryWorkflow(runId);
        showToast("已重试失败步骤");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "重试失败", true);
      }
    });
  });

  container.querySelectorAll("[data-wf-skip]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-wf-skip");
      if (!confirm("确认跳过当前受阻步骤并继续流程吗？")) return;
      try {
        await api.skipWorkflow(runId, { note: "在任务记录页跳过受阻步骤" });
        showToast("已跳过当前步骤");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "跳过失败", true);
      }
    });
  });

  container.querySelectorAll("[data-wf-cancel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-wf-cancel");
      if (!confirm("确认终止当前协作流程吗？")) return;
      try {
        await api.cancelWorkflow(runId, "在任务记录页终止流程");
        showToast("已终止协作流程");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "终止失败", true);
      }
    });
  });

  // 失败任务重试 / 标为已处理
  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.getAttribute("data-retry-task");
      try {
        await api.retryTask(tid);
        showToast("已发起重试");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "重试失败", true);
      }
    });
  });

  container.querySelectorAll("[data-resolve-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tid = btn.getAttribute("data-resolve-task");
      try {
        await api.resolveTask(tid);
        showToast("已标为已处理");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "标记失败", true);
      }
    });
  });

  // Coordinator 停止 / 补充要求 / 继续推进
  container.querySelectorAll("[data-coord-stop]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rootId = btn.getAttribute("data-coord-stop") || "";
      if (!confirm("确认停止负责人协作并取消全部在途任务吗？")) return;
      try {
        await api.stopCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), reason: "在任务记录页手动停止" });
        showToast("已停止协作");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "停止失败", true);
      }
    });
  });

  container.querySelectorAll("[data-coord-steer-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const rootId = form.getAttribute("data-coord-root") || "";
      const inp = form.querySelector('input[name="note"]');
      const note = String(inp?.value || "").trim();
      if (!note) {
        showToast("请输入要补充的要求", true);
        return;
      }
      try {
        await api.steerCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), note });
        if (rootId) steerDrafts.delete(rootId);
        showToast("已记录，将在下一轮唤醒时交给负责人");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "提交失败", true);
      }
    });
  });

  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-cancel-task");
      if (!tid) return;
      try {
        await api.cancelTask(tid, "在任务记录页跳过该节点");
        showToast("已跳过此节点");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "跳过节点失败", true);
      }
    });
  });

  container.querySelectorAll("[data-delete-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-delete-task");
      if (!tid) return;
      if (!confirm("确认删除这条任务记录吗？")) return;
      try {
        await api.deleteTask(tid);
        showToast("任务记录已删除");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "删除任务失败", true);
      }
    });
  });

  container.querySelectorAll("[data-coord-continue-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rootId = btn.getAttribute("data-coord-continue-toggle") || "";
      if (!rootId) return;
      if (openCoordContinueRoots.has(rootId)) openCoordContinueRoots.delete(rootId);
      else openCoordContinueRoots.add(rootId);
      setState({});
    });
  });

  container.querySelector("[data-coord-continue-cancel]")?.addEventListener("click", () => {
    const rootId = vm.header.latestCoordinator?.root_task_id || "";
    if (rootId) openCoordContinueRoots.delete(rootId);
    setState({});
  });

  container.querySelectorAll("[data-coord-continue-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const rootId = form.getAttribute("data-coord-continue-form") || "";
      const ta = form.querySelector('textarea[name="instruction"]');
      const instruction = String(ta?.value || "").trim();
      try {
        await api.continueCoordinator(cid, {
          ...(rootId ? { root_task_id: rootId } : {}),
          instruction,
          add_rounds: 4,
          add_subtasks: 8,
        });
        if (rootId) {
          openCoordContinueRoots.delete(rootId);
          continueDrafts.delete(rootId);
        }
        showToast("已继续推进协作（+4 轮）");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || "继续推进失败", true);
      }
    });
  });

  // 节点展开（Depth 2）与历史委托链展开
  container.querySelectorAll("[data-stop-prop]").forEach((el) => {
    el.addEventListener("click", (e) => e.stopPropagation());
  });

  container.querySelectorAll("[data-toggle-node]").forEach((row) => {
    const toggle = () => {
      const tid = row.getAttribute("data-toggle-node");
      if (!tid) return;
      toggleInMapSet("threadExpandedNodes", cid, tid);
      setState({});
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  });

  container.querySelectorAll("[data-toggle-chain]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const chainId = btn.getAttribute("data-toggle-chain");
      if (!chainId) return;
      toggleInMapSet("threadExpandedChains", cid, chainId);
      setState({});
    });
  });

  container.querySelector("[data-load-older-tasks]")?.addEventListener("click", () => {
    void loadOlderTasks(cid);
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}

// 以下辅助函数保持原签名与实现，供节点详情时间线复用及既有单测契约校验。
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


