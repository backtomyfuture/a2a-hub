// 首页单列视图（PR 3/4 与 PR 7 首次引导）。
// 取消四格统计卡、右栏、场景模板快捷条与重复离线异常条；
// 顶部一句话总览 + 按需待办（按协作去重、保留独立审批与附件回复）+ 进行中（≤3）+ 最近完成（≤5）+ 自动化一行。

import { getReliableWorkflowStepTotal, redactSensitiveDisplayText, resolveTaskFailureInfo } from "../thread-view-model.js";
import { api } from "../api.js";
import { buildDeviceUiCommand, isGrantControlledDevice, resolveHubUrlForOnboarding } from "../device-pair-path.js";
import { bindTaskReplyFiles } from "../components/file-upload-list.js";
import { renderTaskAuthControls, renderTaskReplyForm } from "../components/task-actions.js";
import {
  buildHomeViewModel,
  defaultTestPrompt,
  formatHomeProgressText,
  getTaskActionRequestId,
  ONBOARDING_QUEUED_TIMEOUT_MS,
  ONBOARDING_WORKING_TIMEOUT_MS,
} from "../home-view-model.js";
import { isEn, localizeHubSystemText, taskRetryWorkspaceHint, tr } from "../i18n.js";
import { normalizeScheduleFilter } from "../schedule-filter.js";
import { agentAvatar, agentStatusOf, uiIcon } from "../icons.js";
import { renderMarkdown } from "../markdown.js";
import { getUiModule, requestModalReset, setState, store } from "../state.js";
import {
  actorDisplayName,
  agentDisplayName,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  copyText,
  escapeHtml,
  formatRelativeTime,
  renderAttachmentsBar,
  showToast,
  stateLabel,
  stateTone,
  uploadFilesToAttachments,
  workflowStatusLabel,
  workflowStatusTone,
} from "../utils.js";

const ONBOARDING_SKIP_KEY = "ah_onboarding_skipped";
const ONBOARDING_TEST_TASK_KEY = "ah_onboarding_test_task_id";

const homeReplyPendingFiles = new Map(); // taskId -> File[]
const homeReplyDrafts = new Map(); // taskId -> string
const homeAuthNoteDrafts = new Map(); // taskId -> string
const homeInFlightKeys = new Set(); // actionKey，跨重渲染防双击
const homeOnboardingDraft = { targetId: "", prompt: "", touched: false, idempotencyKey: "", lastTestTaskId: "" };

function ensureOnboardingIdempotencyKey(targetId, prompt, workspace = "") {
  const sig = JSON.stringify([targetId, prompt, workspace]);
  if (homeOnboardingDraft._sig === sig && homeOnboardingDraft.idempotencyKey) {
    return homeOnboardingDraft.idempotencyKey;
  }
  homeOnboardingDraft._sig = sig;
  homeOnboardingDraft.idempotencyKey = `onboard_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return homeOnboardingDraft.idempotencyKey;
}

let extraPendingActions = [];
let extraPendingConfirms = [];
let extraFailedTasks = [];
let extraPagingState = {
  gen: 0,
  loading: false,
  authCursor: null,
  inputCursor: null,
  confirmCursor: null,
  pausedErrorCursor: null,
  failedCursor: null,
  cursorsSeededFromSeq: -1,
};
let lastHomeScrollY = 0;
let lastObservedSeq = null;
let lastObservedCompletenessKey = "";
let lastObservedPollConnected = null;
let onboardingSending = false;
let onboardingWaitTimer = null;
let workflowActionsLoadPromise = null;
let workflowActionsLoadFailed = false;
let pendingWorkflowDeferredRefresh = false;
const focusOutBoundContainers = new WeakSet();
let lastHomeRefreshFn = null;
let homeRenderGen = 0;
let needsWorkflowActionsLoad = false;

function syncButtonDisabledLocal(btn, { disconnected = false, busy = false } = {}) {
  const wfMod = getUiModule("workflow-actions");
  if (wfMod?.syncActionButtonDisabled) {
    wfMod.syncActionButtonDisabled(btn, { disconnected, busy });
    return;
  }
  if (!btn) return;
  const getAttr = (k) => (typeof btn.getAttribute === "function" ? btn.getAttribute(k) : null);
  const setAttr = (k, v) => btn.setAttribute?.(k, v);
  const removeAttr = (k) => btn.removeAttribute?.(k);
  if (disconnected) {
    if (!btn.disabled) {
      btn.disabled = true;
      setAttr("data-offline-disabled", "1");
    } else if (busy && getAttr("data-offline-disabled") !== "1") {
      setAttr("data-busy-disabled", "1");
    }
    if (getAttr("data-orig-title") === null) {
      setAttr("data-orig-title", getAttr("title") || "");
      setAttr("title", tr("连接已中断，恢复并核对最新状态后再操作", "Disconnected. Reconnect and verify state before taking action."));
    }
    return;
  }
  if (getAttr("data-orig-title") !== null) {
    const orig = getAttr("data-orig-title");
    if (orig) setAttr("title", orig);
    else removeAttr("title");
    removeAttr("data-orig-title");
  }
  const offlineOwned = getAttr("data-offline-disabled") === "1";
  const busyOwned = getAttr("data-busy-disabled") === "1";
  if (offlineOwned) removeAttr("data-offline-disabled");
  if (busy) {
    setAttr("data-busy-disabled", "1");
    btn.disabled = true;
  } else if (offlineOwned || busyOwned) {
    if (busyOwned) removeAttr("data-busy-disabled");
    btn.disabled = false;
  }
}

function bindDeferredFocusOut(container) {
  if (!container || typeof container.addEventListener !== "function" || focusOutBoundContainers.has(container)) return;
  focusOutBoundContainers.add(container);
  container.addEventListener("focusout", () => {
    setTimeout(() => {
      if (!pendingWorkflowDeferredRefresh || (!getUiModule("workflow-actions") && !workflowActionsLoadFailed)) return;
      if (store.activeTab !== "home" || !store.state) return;
      const activeTag = globalThis.document?.activeElement?.tagName;
      const stillEditing =
        container.contains?.(globalThis.document?.activeElement) &&
        (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT");
      if (stillEditing) return;
      pendingWorkflowDeferredRefresh = false;
      renderHomeView(container, lastHomeRefreshFn);
    }, 0);
  });
}

function ensureWorkflowActionsLoaded(container, refreshFn, gen, { force = false } = {}) {
  if (getUiModule("workflow-actions")) return;
  if (workflowActionsLoadFailed && !force) return;
  if (force) workflowActionsLoadFailed = false;
  lastHomeRefreshFn = refreshFn;
  if (!workflowActionsLoadPromise) {
    workflowActionsLoadPromise = import("../components/workflow-actions.js").catch((err) => {
      workflowActionsLoadPromise = null;
      throw err;
    });
  }
  workflowActionsLoadPromise
    .then(() => {
      workflowActionsLoadFailed = false;
      if (gen !== homeRenderGen || store.activeTab !== "home" || !store.state || !container) return;
      const activeTag = globalThis.document?.activeElement?.tagName;
      const editingInContainer =
        container.contains?.(globalThis.document?.activeElement) &&
        (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT");
      if (editingInContainer) {
        // 输入框聚焦期间暂缓重绘，失焦后自动补绘，避免加载占位符永久卡死。
        pendingWorkflowDeferredRefresh = true;
        bindDeferredFocusOut(container);
        return;
      }
      pendingWorkflowDeferredRefresh = false;
      renderHomeView(container, refreshFn);
    })
    .catch(() => {
      workflowActionsLoadFailed = true;
      if (gen !== homeRenderGen || store.activeTab !== "home" || !store.state || !container) return;
      const activeTag = globalThis.document?.activeElement?.tagName;
      const editingInContainer =
        container.contains?.(globalThis.document?.activeElement) &&
        (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT");
      if (editingInContainer) {
        pendingWorkflowDeferredRefresh = true;
        bindDeferredFocusOut(container);
        return;
      }
      renderHomeView(container, refreshFn);
    });
}

// 供 app.js 收到内联 task.progress SSE 后原地刷新进度文案与时间，绝不重建 DOM 或打断输入框焦点。
export function patchHomeTaskProgressDom(container, updates = []) {
  if (!container || typeof container.querySelectorAll !== "function" || !Array.isArray(updates) || !updates.length) return;
  const byCtx = new Map();
  for (const upd of updates) {
    const cid = String(upd?.contextId || "").trim();
    if (!cid || !upd.progress) continue;
    const updTs = Number(upd.updatedAt || 0);
    const prev = byCtx.get(cid);
    if (!prev || updTs >= Number(prev.updatedAt || 0)) {
      byCtx.set(cid, upd);
    }
  }
  if (!byCtx.size) return;
  container.querySelectorAll?.("[data-progress-ctx]").forEach((el) => {
    const cid = el.getAttribute?.("data-progress-ctx") || "";
    const upd = byCtx.get(cid);
    if (!upd) return;
    const prevTs = Number(el.getAttribute?.("data-progress-ts") || 0);
    const nextTs = Number(upd.updatedAt || 0);
    if (prevTs > 0 && nextTs > 0 && nextTs < prevTs) return;
    const progText = formatHomeProgressText(upd.progress) || el.getAttribute?.("data-progress-fallback") || "";
    const tail = el.getAttribute?.("data-progress-tail") || "";
    el.textContent = [progText, tail].filter(Boolean).join(" · ");
    if (nextTs > 0) el.setAttribute?.("data-progress-ts", String(nextTs));
  });
  container.querySelectorAll?.("[data-progress-time-ctx]").forEach((el) => {
    const cid = el.getAttribute?.("data-progress-time-ctx") || "";
    const upd = byCtx.get(cid);
    if (!upd?.updatedAt) return;
    const prevTs = Number(el.getAttribute?.("data-progress-ts") || 0);
    const nextTs = Number(upd.updatedAt || 0);
    if (prevTs > 0 && nextTs < prevTs) return;
    el.textContent = formatRelativeTime(upd.updatedAt);
    el.setAttribute?.("data-progress-ts", String(nextTs));
  });
}

function readOnboardingSkipped() {
  try {
    return globalThis.localStorage?.getItem(ONBOARDING_SKIP_KEY) === "1";
  } catch {
    return false;
  }
}

function writeOnboardingSkipped(val) {
  try {
    if (val) globalThis.localStorage?.setItem(ONBOARDING_SKIP_KEY, "1");
    else globalThis.localStorage?.removeItem(ONBOARDING_SKIP_KEY);
  } catch {}
}

function readOnboardingTestTaskId() {
  if (homeOnboardingDraft.lastTestTaskId) return homeOnboardingDraft.lastTestTaskId;
  try {
    const stored = String(globalThis.sessionStorage?.getItem(ONBOARDING_TEST_TASK_KEY) || "").trim();
    if (stored) {
      homeOnboardingDraft.lastTestTaskId = stored;
      return stored;
    }
  } catch {}
  return "";
}

function writeOnboardingTestTaskId(taskId) {
  const clean = String(taskId || "").trim();
  homeOnboardingDraft.lastTestTaskId = clean;
  try {
    if (clean) globalThis.sessionStorage?.setItem(ONBOARDING_TEST_TASK_KEY, clean);
    else globalThis.sessionStorage?.removeItem(ONBOARDING_TEST_TASK_KEY);
  } catch {}
}

function clearOnboardingWaitTimer() {
  if (onboardingWaitTimer) {
    clearTimeout(onboardingWaitTimer);
    onboardingWaitTimer = null;
  }
}

function scheduleOnboardingWaitTimer(container, refreshFn, onboarding, renderGen) {
  clearOnboardingWaitTimer();
  if (!onboarding || onboarding.phase !== "waiting_result" || onboarding.waitingTimedOut) return;
  const setTimer = globalThis.window?.setTimeout;
  if (typeof setTimer !== "function") return;
  const thresholdMs =
    onboarding.waitingTaskState === "submitted"
      ? ONBOARDING_QUEUED_TIMEOUT_MS
      : onboarding.waitingTaskState === "working"
        ? ONBOARDING_WORKING_TIMEOUT_MS
        : 0;
  if (!thresholdMs) return;
  const delayMs = Math.max(1000, thresholdMs - Number(onboarding.waitingTaskAgeMs || 0) + 200);
  onboardingWaitTimer = setTimer(() => {
    onboardingWaitTimer = null;
    if (renderGen !== homeRenderGen || store.activeTab !== "home" || !store.state || !container) return;
    renderHomeView(container, refreshFn);
  }, delayMs);
  onboardingWaitTimer?.unref?.();
}

export function resetHomePagingCache(comp = null) {
  extraPendingActions = [];
  extraPendingConfirms = [];
  extraFailedTasks = [];
  extraPagingState = {
    gen: extraPagingState.gen + 1,
    loading: false,
    authCursor: comp?.pending_actions?.auth_next_cursor || null,
    inputCursor: comp?.pending_actions?.input_next_cursor || null,
    confirmCursor: comp?.pending_confirms?.waiting_confirm_next_cursor || null,
    pausedErrorCursor: comp?.pending_confirms?.paused_error_next_cursor || null,
    failedCursor: comp?.attention_failed?.next_cursor || null,
    cursorsSeededFromSeq: -1,
  };
  lastObservedSeq = null;
  lastObservedCompletenessKey = "";
  lastObservedPollConnected = null;
}

export function clearHomeTransientState() {
  homeReplyPendingFiles.clear();
  homeReplyDrafts.clear();
  homeAuthNoteDrafts.clear();
  homeInFlightKeys.clear();
  homeOnboardingDraft.targetId = "";
  homeOnboardingDraft.prompt = "";
  homeOnboardingDraft.touched = false;
  homeOnboardingDraft.idempotencyKey = "";
  homeOnboardingDraft._sig = "";
  writeOnboardingTestTaskId("");
  clearOnboardingWaitTimer();
  resetHomePagingCache();
  lastHomeScrollY = 0;
  onboardingSending = false;
  workflowActionsLoadFailed = false;
  pendingWorkflowDeferredRefresh = false;
}

export function saveHomeScrollPosition() {
  try {
    if (typeof globalThis.window?.scrollY === "number") {
      lastHomeScrollY = globalThis.window.scrollY;
    }
  } catch {}
}

export function restoreHomeScrollPosition() {
  try {
    if (lastHomeScrollY > 0 && typeof globalThis.window?.scrollTo === "function") {
      globalThis.window.scrollTo({ top: lastHomeScrollY, behavior: "auto" });
    }
  } catch {}
}

function isStaleOrConflictError(err) {
  const status = Number(err?.status || 0);
  const code = String(err?.code || "").toLowerCase();
  if (status === 404 || status === 409) return true;
  return /invalid_state|stale_request|already_decided|not_pending|task_not_found|not_found/.test(code);
}

function buildCompletenessKey(comp) {
  if (!comp || typeof comp !== "object") return "missing";
  const pa = comp.pending_actions || {};
  const pc = comp.pending_confirms || {};
  const af = comp.attention_failed || {};
  return [
    pa.auth_total ?? "",
    pa.auth_next_cursor ?? "",
    pa.input_total ?? "",
    pa.input_next_cursor ?? "",
    pc.waiting_confirm_total ?? "",
    pc.waiting_confirm_next_cursor ?? "",
    pc.paused_error_total ?? "",
    pc.paused_error_next_cursor ?? "",
    af.total ?? "",
    af.next_cursor ?? "",
  ].join("|");
}

function seedPagingCursors(comp, seq) {
  extraPagingState.authCursor = comp?.pending_actions?.auth_next_cursor || null;
  extraPagingState.inputCursor = comp?.pending_actions?.input_next_cursor || null;
  extraPagingState.confirmCursor = comp?.pending_confirms?.waiting_confirm_next_cursor || null;
  extraPagingState.pausedErrorCursor = comp?.pending_confirms?.paused_error_next_cursor || null;
  extraPagingState.failedCursor = comp?.attention_failed?.next_cursor || null;
  extraPagingState.cursorsSeededFromSeq = seq;
}

// 翻页缓存不得跨过新快照、完整性变化、断线重连或登出边界，避免已处理项继续残留可点。
function reconcilePagingCacheWithSnapshot(state, { pollConnected = true, hasSyncedOnce = true } = {}) {
  const comp = state?.state_completeness && typeof state.state_completeness === "object" ? state.state_completeness : null;
  const seq = state && state.seq !== undefined && state.seq !== null ? Number(state.seq) : -1;
  const compKey = buildCompletenessKey(comp);
  const reconnected = lastObservedPollConnected === false && pollConnected === true;

  if (lastObservedSeq === null) {
    seedPagingCursors(comp, seq);
    lastObservedSeq = seq;
    lastObservedCompletenessKey = compKey;
    lastObservedPollConnected = pollConnected;
    return;
  }

  if (!hasSyncedOnce || compKey === "missing" || reconnected || seq !== lastObservedSeq || compKey !== lastObservedCompletenessKey) {
    extraPendingActions = [];
    extraPendingConfirms = [];
    extraFailedTasks = [];
    extraPagingState.gen += 1;
    extraPagingState.loading = false;
    seedPagingCursors(comp, seq);
  }
  lastObservedSeq = seq;
  lastObservedCompletenessKey = compKey;
  lastObservedPollConnected = pollConnected;
}

function pruneSettledDrafts(state) {
  const pa = state?.state_completeness?.pending_actions;
  if (!pa) return;
  const activeAuthIds = new Set();
  const activeInputIds = new Set();
  for (const t of [...(state.pending_actions || []), ...extraPendingActions]) {
    if (t?.state === "auth-required") activeAuthIds.add(t.id);
    else if (t?.state === "input-required") activeInputIds.add(t.id);
  }
  // 仅在对应状态已全部加载时清理离开待办的草稿，避免翻页缓存重置后误删未在首屏的草稿。
  const authComplete = !pa.auth_truncated || activeAuthIds.size >= Number(pa.auth_total ?? Infinity);
  const inputComplete = !pa.input_truncated || activeInputIds.size >= Number(pa.input_total ?? Infinity);
  if (authComplete) {
    for (const tid of [...homeAuthNoteDrafts.keys()]) {
      if (!activeAuthIds.has(tid)) homeAuthNoteDrafts.delete(tid);
    }
  }
  if (inputComplete) {
    for (const tid of [...homeReplyDrafts.keys()]) {
      if (!activeInputIds.has(tid)) homeReplyDrafts.delete(tid);
    }
  }
}

function mergeUnique(base, incoming, getKey = (x) => x?.id) {
  const seen = new Set(base.map((item) => String(getKey(item) || "")));
  const merged = [...base];
  for (const item of incoming || []) {
    const k = String(getKey(item) || "");
    if (!k || seen.has(k)) continue;
    seen.add(k);
    merged.push(item);
  }
  return merged;
}

async function loadMorePending(refreshFn) {
  if (extraPagingState.loading || typeof api.statePending !== "function") return;
  if (!store.pollConnected) {
    showToast(tr("连接已中断，恢复后再加载更多待办", "Disconnected. Reconnect before loading more items."), true);
    return;
  }
  const s = store.state;
  const comp = s?.state_completeness;
  if (!comp) return;
  reconcilePagingCacheWithSnapshot(s, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
  });
  const vm = buildHomeViewModel(s, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
    lastSyncedAt: store.lastSyncedAt || 0,
    onboardingSkipped: readOnboardingSkipped(),
    onboardingTestTaskId: readOnboardingTestTaskId(),
    extraPendingActions,
    extraPendingConfirms,
    extraFailedTasks,
  });

  // 按优先级依次补拉：审批 → 回复 → 待确认 → 受阻流程 → 未解决异常。
  const targets = [
    {
      need: vm.todoSummary.moreAuthCount > 0 && extraPagingState.authCursor,
      kind: "actions",
      state: "auth-required",
      cursorKey: "authCursor",
      apply: (items) => { extraPendingActions = mergeUnique(extraPendingActions, items); },
    },
    {
      need: vm.todoSummary.moreInputCount > 0 && extraPagingState.inputCursor,
      kind: "actions",
      state: "input-required",
      cursorKey: "inputCursor",
      apply: (items) => { extraPendingActions = mergeUnique(extraPendingActions, items); },
    },
    {
      need: vm.todoSummary.moreConfirmCount > 0 && extraPagingState.confirmCursor,
      kind: "confirms",
      state: "waiting_confirm",
      cursorKey: "confirmCursor",
      apply: (items) => { extraPendingConfirms = mergeUnique(extraPendingConfirms, items); },
    },
    {
      need: vm.todoSummary.morePausedErrorCount > 0 && extraPagingState.pausedErrorCursor,
      kind: "confirms",
      state: "paused_error",
      cursorKey: "pausedErrorCursor",
      apply: (items) => { extraPendingConfirms = mergeUnique(extraPendingConfirms, items); },
    },
    {
      need: vm.todoSummary.moreFailedCount > 0 && extraPagingState.failedCursor,
      kind: "unresolved_failed",
      state: "failed",
      cursorKey: "failedCursor",
      apply: (items) => { extraFailedTasks = mergeUnique(extraFailedTasks, items); },
    },
  ].filter((x) => x.need);

  if (!targets.length) {
    await refreshFn?.();
    return;
  }

  extraPagingState.loading = true;
  const reqGen = extraPagingState.gen;
  setState({});
  try {
    const nextTarget = targets[0];
    const res = await api.statePending({
      kind: nextTarget.kind,
      state: nextTarget.state,
      limit: 50,
      cursor: extraPagingState[nextTarget.cursorKey],
    });
    // 若在请求在途期间发生登出、断线重连或新快照到达，丢弃过期分页结果。
    if (reqGen !== extraPagingState.gen || !store.pollConnected) return;
    nextTarget.apply(res?.items || []);
    extraPagingState[nextTarget.cursorKey] = res?.has_more ? res.next_cursor : null;
    if (!res?.items?.length) {
      showToast(tr("没有更多待办记录，正在核对最新状态", "No more pending items. Refreshing latest state."));
      extraPagingState[nextTarget.cursorKey] = null;
      await refreshFn?.();
    }
  } catch (err) {
    if (reqGen === extraPagingState.gen && store.pollConnected) {
      showToast(err?.message || tr("加载更多待办失败", "Failed to load more pending items"), true);
    }
  } finally {
    if (reqGen === extraPagingState.gen) {
      extraPagingState.loading = false;
      setState({});
    }
  }
}

function captureDraftsAndFocus(container) {
  container.querySelectorAll("[data-auth-note]").forEach((inp) => {
    const tid = inp.getAttribute("data-auth-note");
    if (tid) homeAuthNoteDrafts.set(tid, inp.value);
  });
  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    const tid = form.getAttribute("data-reply-form");
    const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
    if (tid && field) homeReplyDrafts.set(tid, field.value);
  });
  const promptEl = container.querySelector?.("#home-onboarding-prompt");
  if (promptEl && typeof promptEl.value === "string" && homeOnboardingDraft.touched) {
    homeOnboardingDraft.prompt = promptEl.value;
  }
  const targetEl = container.querySelector?.("#home-onboarding-target");
  if (targetEl && typeof targetEl.value === "string" && targetEl.value) {
    homeOnboardingDraft.targetId = targetEl.value;
  }

  let focusSpec = null;
  const ae = typeof document !== "undefined" ? document.activeElement : null;
  if (ae && container.contains?.(ae)) {
    const selStart = typeof ae.selectionStart === "number" ? ae.selectionStart : null;
    const selEnd = typeof ae.selectionEnd === "number" ? ae.selectionEnd : null;
    if (ae.getAttribute?.("data-auth-note")) {
      focusSpec = { selector: `[data-auth-note="${CSS.escape(ae.getAttribute("data-auth-note"))}"]`, selStart, selEnd };
    } else if (ae.closest?.("[data-reply-form]")) {
      const tid = ae.closest("[data-reply-form]").getAttribute("data-reply-form");
      if (tid) {
        focusSpec = {
          selector: `[data-reply-form="${CSS.escape(tid)}"] input[name="reply"], [data-reply-form="${CSS.escape(tid)}"] textarea[name="body"]`,
          selStart,
          selEnd,
        };
      }
    } else if (ae.id === "home-onboarding-prompt") {
      focusSpec = { selector: "#home-onboarding-prompt", selStart, selEnd };
    } else if (ae.id === "home-onboarding-target") {
      focusSpec = { selector: "#home-onboarding-target", selStart: null, selEnd: null };
    }
  }
  return { focusSpec };
}

function restoreDraftsAndFocus(container, snap, { pollConnected = true } = {}) {
  container.querySelectorAll("[data-auth-note]").forEach((inp) => {
    const tid = inp.getAttribute("data-auth-note");
    if (tid && homeAuthNoteDrafts.has(tid)) {
      inp.value = homeAuthNoteDrafts.get(tid);
    }
  });
  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    const tid = form.getAttribute("data-reply-form");
    const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
    if (tid && field && homeReplyDrafts.has(tid)) {
      field.value = homeReplyDrafts.get(tid);
    }
  });
  applyActionDisabledState(container, { pollConnected });

  if (snap?.focusSpec?.selector) {
    const el = container.querySelector?.(snap.focusSpec.selector);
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

// 断线或请求提交中时禁用审批/确认/回复提交按钮，避免把过期审批提交给服务端。
function applyActionDisabledState(container, { pollConnected = true } = {}) {
  const disconnected = !pollConnected;
  getUiModule("workflow-actions")?.updateWorkflowActionDisabledState?.(container, { prefix: "wf", pollConnected });
  container.querySelectorAll(
    "[data-decide-approve], [data-decide-deny], [data-quick-reply-task], [data-reply-form] button[type=\"submit\"], [data-retry-task], [data-resolve-task], [data-cancel-task], [data-cancel-and-retry], [data-home-cancel-thread]"
  ).forEach((btn) => {
    const tid =
      btn.getAttribute("data-decide-approve") ||
      btn.getAttribute("data-decide-deny") ||
      btn.getAttribute("data-quick-reply-task") ||
      btn.getAttribute("data-retry-task") ||
      btn.getAttribute("data-resolve-task") ||
      btn.getAttribute("data-cancel-task") ||
      btn.getAttribute("data-cancel-and-retry") ||
      btn.closest?.("[data-reply-form]")?.getAttribute?.("data-reply-form") ||
      "";
    const homeCid = btn.getAttribute("data-home-cancel-thread") || "";
    const busy =
      (tid &&
        (homeInFlightKeys.has(`auth:${tid}`) ||
          homeInFlightKeys.has(`reply:${tid}`) ||
          homeInFlightKeys.has(`retry:${tid}`) ||
          homeInFlightKeys.has(`resolve:${tid}`) ||
          homeInFlightKeys.has(`cancel:${tid}`))) ||
      (homeCid && homeInFlightKeys.has(`cancel-thread:${homeCid}`));
    syncButtonDisabledLocal(btn, { disconnected, busy: Boolean(busy) });
  });
  const loadMoreBtn = container.querySelector?.("#home-load-more-pending");
  if (loadMoreBtn) syncButtonDisabledLocal(loadMoreBtn, { disconnected, busy: Boolean(extraPagingState.loading) });
  const onboardingSendBtn = container.querySelector?.("#home-onboarding-send");
  if (onboardingSendBtn) syncButtonDisabledLocal(onboardingSendBtn, { disconnected, busy: Boolean(onboardingSending) });
}

// 供 app.js 在用户正在输入时原地同步断线/重连状态条，而不破坏焦点与 IME 组字。
export function updateHomeSyncBanner(container) {
  if (!container || !store.state) return;
  reconcilePagingCacheWithSnapshot(store.state, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
  });
  const banner = container.querySelector?.("#home-sync-banner");
  const vm = buildHomeViewModel(store.state, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
    lastSyncedAt: store.lastSyncedAt || 0,
    onboardingSkipped: readOnboardingSkipped(),
    onboardingTestTaskId: readOnboardingTestTaskId(),
    extraPendingActions,
    extraPendingConfirms,
    extraFailedTasks,
  });
  if (banner) {
    banner.className = `hm-sync-banner is-${vm.syncStatus.isDisconnected ? "offline" : "partial"}${vm.syncStatus.showSyncWarning ? "" : " hidden"}`;
    const textEl = banner.querySelector?.("[data-sync-text]");
    if (textEl) textEl.textContent = vm.syncStatus.syncText;
  }
  applyActionDisabledState(container, { pollConnected: store.pollConnected });
}

function renderSyncBanner(syncStatus) {
  if (!syncStatus.showSyncWarning) {
    return `<section class="hm-sync-banner hidden" id="home-sync-banner" role="status"><span data-sync-text></span></section>`;
  }
  return `
    <section class="hm-sync-banner is-${syncStatus.isDisconnected ? "offline" : "partial"}" id="home-sync-banner" role="status">
      <span class="hm-sync-icon">${uiIcon(syncStatus.isDisconnected ? "alert" : "clock", 14)}</span>
      <span class="hm-sync-text" data-sync-text>${escapeHtml(syncStatus.syncText)}</span>
      ${syncStatus.isDisconnected ? `<button type="button" class="btn btn-ghost btn-sm" id="home-retry-sync">${tr("重新核对", "Recheck")}</button>` : ""}
    </section>
  `;
}

function renderHeadline(headline, syncStatus) {
  return `
    <header class="hm-headline is-${escapeHtml(headline.tone)}" id="home-headline">
      <div class="hm-headline-row">
        <span class="hm-status-glyph" aria-hidden="true">${
          headline.tone === "attention"
            ? uiIcon("alert", 16)
            : headline.tone === "warn"
              ? uiIcon("clock", 16)
              : headline.tone === "running"
                ? uiIcon("activity", 16)
                : uiIcon("check", 16)
        }</span>
        <h1 class="hm-headline-title">${escapeHtml(headline.text)}</h1>
      </div>
      ${syncStatus.syncClock && !syncStatus.isDisconnected ? `<span class="hm-headline-meta">${isEn() ? `Updated ${escapeHtml(syncStatus.syncClock)}` : `更新于 ${escapeHtml(syncStatus.syncClock)}`}</span>` : ""}
    </header>
  `;
}

function renderOnboardingSection(onboarding, agentMap) {
  if (!onboarding.show) return "";
  const skipBtn = onboarding.canSkip
    ? `<button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-skip">${tr("跳过引导", "Skip guide")}</button>`
    : "";

  if (onboarding.phase === "connect_first") {
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="fresh" data-onboarding-phase="connect_first">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">${tr("下一步：接入第一个助手或电脑", "Next step: Connect your first agent or device")}</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-skip">${tr("跳过引导", "Skip guide")}</button>
        </div>
        <p class="hm-onboarding-desc">${tr("连接一个云端助手或挂载本机电脑后，就可以发出一条无副作用的测试任务确认链路畅通。", "Connect a cloud agent or link this computer, then send a safe test task to verify everything works.")}</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-add">${uiIcon("plus", 14)} ${tr("接入第一个助手或电脑", "Connect your first agent or device")}</button>
          <button type="button" class="btn btn-secondary" id="home-onboarding-add-device">${uiIcon("plus", 14)} ${tr("连接一台电脑", "Connect a computer")}</button>
        </div>
      </section>
    `;
  }

  if (onboarding.phase === "finish_connect") {
    if (onboarding.reason === "zero_tools") {
      const zeroDevs = Array.isArray(onboarding.zeroToolDevices) ? onboarding.zeroToolDevices : [];
      const primaryDev = zeroDevs[0] || null;
      const hubUrl = resolveHubUrlForOnboarding(store.state);
      const isGrant = primaryDev ? isGrantControlledDevice(primaryDev) : false;
      const uiCmd = primaryDev ? buildDeviceUiCommand(primaryDev, { hubUrl }) : "ah ui";
      const devLabel = primaryDev ? `${primaryDev.name || primaryDev.id} (${primaryDev.id})` : tr("已连接的电脑", "your connected computer");
      const desc = primaryDev?.is_local
        ? tr("中台所在电脑无需配对。在该电脑打开本机管理，选择工具和允许访问的目录。", "No pairing is needed on the Hub computer. Open local settings there to choose tools and folders.")
        : isGrant
        ? isEn()
          ? `Computer "${devLabel}" is connected, and paired devices start with zero enabled tools. Run the command below on that computer to authorize tools and directories locally, then come back to send a test task.`
          : `电脑「${devLabel}」已连上中台，新配对电脑默认零工具。请在该电脑终端运行下方命令，在本地浏览器授权要开放的工具与目录，完成后即可发送测试任务。`
        : isEn()
          ? `Computer "${devLabel}" is online with no local tools configured yet. Scan/add tools in Agents & Devices or open local management on that computer with the command below.`
          : `电脑「${devLabel}」已在线，但还没有配置可用工具。你可以前往「助手与电脑」扫描或添加工具，也可以在该电脑运行下方命令打开本机管理。`;
      return `
        <section class="hm-onboarding" id="home-onboarding" data-onboarding="zero-tools" data-onboarding-phase="finish_connect">
          <div class="hm-onboarding-head">
            <h2 class="hm-onboarding-title">${tr("下一步：在本机授权至少一个工具", "Next step: Authorize at least one tool on your computer")}</h2>
            ${skipBtn}
          </div>
          <p class="hm-onboarding-desc">${escapeHtml(desc)}</p>
          <div class="card stack-sm" style="background:var(--bg);padding:10px 12px;margin-bottom:10px" data-home-zero-tools-guide="1">
            <div class="row-between" style="gap:8px;flex-wrap:wrap">
              <span style="font-size:12px;font-weight:600">${tr("在目标电脑终端运行本机授权界面：", "Run local authorization UI on that computer:")}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="home-onboarding-copy-ui-cmd" data-copy-ui-cmd="${escapeHtml(uiCmd)}">${tr("复制命令", "Copy command")}</button>
            </div>
            <div class="code-box" style="font-size:12px">${escapeHtml(uiCmd)}</div>
          </div>
          <div class="hm-onboarding-actions">
            <button type="button" class="btn btn-primary" id="home-onboarding-connect">${tr("查看电脑与工具", "View devices & tools")} ${uiIcon("arrow-right", 13)}</button>
            <button type="button" class="btn btn-secondary" id="home-onboarding-add-device">${tr("连接另一台电脑", "Connect another computer")}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-add">${tr("接入云端助手", "Add cloud agent")}</button>
          </div>
        </section>
      `;
    }
    const desc =
      onboarding.reason === "all_paused"
        ? tr("已添加的助手或电脑当前处于暂停状态。开启后即可接收任务。", "Your added agents or devices are currently paused. Resume them to start receiving tasks.")
        : onboarding.reason === "config_blocked"
          ? tr("已添加的助手存在配置异常或限制，暂无法接单。先前往检查修复。", "Your added agents have a configuration error or restriction and cannot take tasks yet. Inspect and fix them first.")
          : tr("已登记助手或电脑，但还没有连通。先完成连接后再发送测试任务。", "An agent or device has been added, but isn't connected yet. Finish connecting it before sending a test task.");
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="connecting" data-onboarding-phase="finish_connect">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">${
            onboarding.reason === "all_paused"
              ? tr("下一步：开启已添加的助手", "Next step: Resume your added agent")
              : onboarding.reason === "config_blocked"
                ? tr("下一步：修复助手连接配置", "Next step: Fix agent configuration")
                : tr("下一步：继续完成连接", "Next step: Finish connecting")
          }</h2>
          ${skipBtn}
        </div>
        <p class="hm-onboarding-desc">${escapeHtml(desc)}</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-connect">${tr("查看连接状态", "Check connection status")} ${uiIcon("arrow-right", 13)}</button>
          <button type="button" class="btn btn-secondary" id="home-onboarding-add">${tr("继续接入其他助手", "Add another agent")}</button>
        </div>
      </section>
    `;
  }

  if (onboarding.phase === "waiting_result") {
    const taskState = onboarding.waitingTaskState || "submitted";
    const isClaimed = taskState !== "submitted";
    const waitDesc =
      taskState === "auth-required"
        ? tr(
            "助手已领取测试任务，正在等待你在下方「待你处理」中审批放行。",
            "The agent has claimed the test task and is waiting for your approval in Needs Your Attention below."
          )
        : taskState === "input-required"
          ? tr(
              "助手已领取测试任务并向你提问，请在下方「待你处理」中补充回复。",
              "The agent has claimed the test task and asked a question — reply in Needs Your Attention below."
            )
          : isClaimed
            ? tr(
                "助手已领取测试任务，正在处理中；收到非空终态回执后引导会自动结束。",
                "The agent has claimed the test task and is working on it. This guide completes once a substantive receipt arrives."
              )
            : tr(
                "任务已入队，正在等待助手实际领取（仅保持在线保活但未领取时不会算完成）。",
                "The test task is queued and waiting to be claimed by the agent (online keepalive alone never counts as completion)."
              );
    const diagHtml = onboarding.waitingTimedOut
      ? `<div class="card" style="padding:10px 12px;margin:8px 0;background:var(--bg);font-size:12px" data-onboarding-timeout-diag="1">
          <div style="font-weight:600;margin-bottom:4px">${
            isClaimed
              ? tr("等待终态回执时间较长", "Taking longer than expected for a final receipt")
              : tr("等待领取超时 — 排查建议", "Timed out waiting for claim — troubleshooting")
          }</div>
          <div class="muted">${
            isClaimed
              ? tr(
                  "对方已领取任务但尚未回报终态。你可以点「查看进展」查看详情，或取消当前测试后重试。",
                  "The agent claimed the task but has not submitted a final receipt yet. Open View progress for details, or cancel and retry."
                )
              : tr(
                  "助手可能只保持了在线心跳，尚未配置收件箱取单（如 runtime hook / ah inbox --pop，或 MCP 客户端的实时事件/定时巡检）。检查配置后可取消并重发。",
                  "The agent may only be keeping a heartbeat alive without polling/claiming inbox tasks (e.g. runtime hook / `ah inbox --pop`, or MCP Events / scheduled poll). Check its setup, then cancel and retry."
                )
          }</div>
        </div>`
      : "";
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="waiting" data-onboarding-phase="waiting_result" data-waiting-state="${escapeHtml(taskState)}">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">${
            isClaimed
              ? tr("助手已领取，等待第一条有效回执", "Claimed by agent — waiting for final receipt")
              : tr("测试任务已排队，等待助手领取", "Test task queued — waiting for agent to claim")
          }</h2>
          ${skipBtn}
        </div>
        <div class="add-step-strip" data-onboarding-stage-strip style="margin-bottom:8px">
          <span class="add-step-item is-done" data-stage="connected">1. ${onboarding.waitingAgentOnline ? tr("已连接", "Connected") : tr("已登记", "Registered")}</span>
          <span class="add-step-sep">→</span>
          <span class="add-step-item ${isClaimed ? "is-done" : "is-current"}" data-stage="claimed">2. ${isClaimed ? tr("已领取", "Claimed") : tr("待领取", "Awaiting claim")}</span>
          <span class="add-step-sep">→</span>
          <span class="add-step-item ${isClaimed ? "is-current" : ""}" data-stage="terminal">3. ${tr("终态回执", "Final receipt")}</span>
        </div>
        <p class="hm-onboarding-desc">${escapeHtml(waitDesc)}</p>
        ${diagHtml}
        <div class="hm-onboarding-actions" style="flex-wrap:wrap">
          ${onboarding.waitingContextId ? `<button type="button" class="btn btn-primary" data-view-thread="${escapeHtml(onboarding.waitingContextId)}">${tr("查看进展", "View progress")} ${uiIcon("arrow-right", 13)}</button>` : ""}
          ${onboarding.waitingAgentId && onboarding.waitingTimedOut ? `<button type="button" class="btn btn-secondary btn-sm" data-focus-agent="${escapeHtml(onboarding.waitingAgentId)}">${tr("检查助手状态", "Inspect agent")}</button>` : ""}
          ${onboarding.waitingTaskId && onboarding.waitingTimedOut ? `<button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-retry-waiting" data-cancel-and-retry="${escapeHtml(onboarding.waitingTaskId)}">${tr("取消并重试", "Cancel & retry")}</button>` : ""}
        </div>
      </section>
    `;
  }

  if (onboarding.phase === "suggestions") {
    const suggestions = Array.isArray(onboarding.suggestions) ? onboarding.suggestions : [];
    const subtitle =
      onboarding.eligibleAiAgents.length === 1
        ? tr(
            "连接测试已通过。目前只有 1 位可用助手，可以先复制或预填下面这些单助手任务；确认前不会自动发送。",
            "Connection verified. With 1 available agent, you can copy or prefill any example below — nothing is sent until you confirm."
          )
        : onboarding.onlineLeaderCount > 0
          ? tr(
              "连接测试已通过。你可以复制或预填下面三句常用说法；确认前不会派单，也不会创建自动化。",
              "Connection verified. Copy or prefill any suggestion below — nothing is dispatched or scheduled until you confirm."
            )
          : tr(
              "连接测试已通过。当前没有在线总管，可以先复制或预填下面的直接派单示例；确认前不会自动发送。",
              "Connection verified. No leader agent is online right now, so these use direct dispatch — nothing is sent until you confirm."
            );
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="suggestions" data-onboarding-phase="suggestions">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">${tr("接下来可以试试这样派任务", "Try one of these next")}</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-skip">${tr("知道了", "Dismiss")}</button>
        </div>
        <p class="hm-onboarding-desc">${escapeHtml(subtitle)}</p>
        <div class="hm-suggestions-list">
          ${suggestions
            .map(
              (s) => `
                <div class="hm-suggestion-item" data-suggestion-id="${escapeHtml(s.id)}">
                  <div class="hm-suggestion-main">
                    <strong>${escapeHtml(s.label)}</strong>
                    <div class="muted hm-suggestion-prompt">${escapeHtml(s.prompt)}</div>
                  </div>
                  <div class="hm-suggestion-actions">
                    <button type="button" class="btn btn-ghost btn-sm" data-suggestion-copy="${escapeHtml(s.id)}">${tr("复制", "Copy")}</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-suggestion-prefill="${escapeHtml(s.id)}">${
                      s.target === "schedule"
                        ? tr("预填到自动化", "Prefill automation")
                        : s.target === "dispatch_custom"
                          ? tr("预填到多步协作", "Prefill workflow")
                          : tr("预填到发任务", "Prefill task")
                    }</button>
                  </div>
                </div>
              `
            )
            .join("")}
        </div>
      </section>
    `;
  }

  // phase === "send_test"
  if (onboarding.scriptOnly) {
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="script-only" data-onboarding-phase="send_test">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">${tr("当前只有固定脚本可用", "Only script shortcuts are available")}</h2>
          ${skipBtn}
        </div>
        <p class="hm-onboarding-desc">${tr("固定脚本只接受结构化参数，不能直接发送自由文本测试消息。你可以打开发起弹窗按参数试跑，或再接入一位 AI 助手。", "Script shortcuts only accept structured parameters, not free-text test prompts. Open the dispatch dialog to run one with parameters, or connect an AI agent.")}</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-dispatch">${tr("打开发起弹窗", "Open dispatch dialog")}</button>
          <button type="button" class="btn btn-secondary" id="home-onboarding-add">${tr("接入 AI 助手", "Connect an AI agent")}</button>
        </div>
      </section>
    `;
  }

  const eligibleIds = new Set(onboarding.eligibleAiAgents.map((a) => a.id));
  const selectedTarget =
    homeOnboardingDraft.targetId && eligibleIds.has(homeOnboardingDraft.targetId)
      ? homeOnboardingDraft.targetId
      : onboarding.defaultTargetId;
  const selectedAgent = onboarding.eligibleAiAgents.find((a) => a.id === selectedTarget);
  const workspaces = Array.isArray(selectedAgent?.workspaces) ? selectedAgent.workspaces : [];
  const workspaceRequired = selectedAgent?.workspace_required === true;
  const offlineLeaderNote =
    onboarding.hasLeader && onboarding.onlineLeaderCount === 0
      ? tr("当前总管不在线，你可以先直接发给下方其他可用助手。", "Your leader agent is offline right now; you can send directly to another available agent below.")
      : "";
  const emptyPrevNote = onboarding.hadEmptyLastAttempt
    ? tr("上一条任务未返回有效结果，可以调整内容后再试一次，或跳过引导。", "The previous task returned no substantive output. Adjust the prompt and try again, or skip this guide.")
    : onboarding.lastAttemptOutcome === "failed"
      ? (isEn()
          ? `The previous test failed${onboarding.lastAttemptError ? ` (${onboarding.lastAttemptError})` : ""}. Check the agent and retry.`
          : `上一条测试失败${onboarding.lastAttemptError ? `（${onboarding.lastAttemptError}）` : ""}，检查助手后可重新发送。`)
      : "";
  const promptValue = homeOnboardingDraft.touched ? homeOnboardingDraft.prompt : defaultTestPrompt();

  return `
    <section class="hm-onboarding" id="home-onboarding" data-onboarding="ready" data-onboarding-phase="send_test">
      <div class="hm-onboarding-head">
        <h2 class="hm-onboarding-title">${tr("下一步：发送一条测试任务验证连通", "Next step: Send a test task to verify connection")}</h2>
        ${skipBtn}
      </div>
      <p class="hm-onboarding-desc">${tr("这是一条无外部副作用的简单文本请求，确认后才会发出；执行会使用你所连接助手自身的模型额度。", "This is a harmless plain-text check that only sends when you click Send; execution uses your connected agent's own model quota.")}${emptyPrevNote ? ` ${escapeHtml(emptyPrevNote)}` : ""}${offlineLeaderNote ? ` ${escapeHtml(offlineLeaderNote)}` : ""}</p>
      <form class="hm-onboarding-form" id="home-onboarding-form">
        <div class="hm-onboarding-field">
          <label for="home-onboarding-target">${tr("发送给", "Send to")}</label>
          <select id="home-onboarding-target" name="target" required>
            <option value="">${onboarding.eligibleAiAgents.length > 1 && !selectedTarget ? tr("请选择一位助手...", "Choose an agent...") : tr("请选择助手", "Select an agent")}</option>
            ${(() => {
              const displayCounts = new Map();
              for (const ag of onboarding.eligibleAiAgents) {
                const fullAg = agentMap.get(ag.id) || ag;
                const label = agentDisplayName(fullAg, ag.id);
                displayCounts.set(label, (displayCounts.get(label) || 0) + 1);
              }
              return onboarding.eligibleAiAgents
                .map((ag) => {
                  const fullAg = agentMap.get(ag.id) || ag;
                  const baseLabel = agentDisplayName(fullAg, ag.id);
                  const disambig =
                    (displayCounts.get(baseLabel) || 0) > 1
                      ? ` (${fullAg.device_id || ag.id})`
                      : "";
                  const roleTag = fullAg.role === "leader" ? tr("（总管）", " (Leader)") : "";
                  return `<option value="${escapeHtml(ag.id)}" ${ag.id === selectedTarget ? "selected" : ""}>${escapeHtml(`${baseLabel}${disambig}`)}${roleTag}</option>`;
                })
                .join("");
            })()}
          </select>
        </div>
        ${workspaceRequired ? `<div class="hm-onboarding-field">
          <label for="home-onboarding-workspace">${tr("工作区", "Workspace")}</label>
          ${workspaces.length ? `<select id="home-onboarding-workspace">${workspaces.length > 1 ? `<option value="">${tr("请选择工作区", "Select a workspace")}</option>` : ""}${workspaces.map((ws) => `<option value="${escapeHtml(ws)}">${escapeHtml(ws)}</option>`).join("")}</select>` : `<p>${tr("请先在目标电脑本机授权工作区。", "Authorize a workspace on the target computer first.")}</p>`}
        </div>` : ""}
        <div class="hm-onboarding-field">
          <label for="home-onboarding-prompt">${tr("测试消息（可编辑）", "Test message (editable)")}</label>
          <textarea id="home-onboarding-prompt" name="prompt" rows="2">${escapeHtml(promptValue)}</textarea>
        </div>
        <div class="hm-onboarding-foot">
          <span class="hm-onboarding-note">${tr("将直接发送给所选助手，不会开启自主分派，也不附加本地文件。", "Sends directly to the selected agent — no autonomous delegation and no local files attached.")}</span>
          <div class="hm-onboarding-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-dispatch">${tr("完整发起选项", "Full dispatch options")}</button>
            <button type="submit" class="btn btn-primary btn-sm" id="home-onboarding-send" ${onboardingSending || !store.pollConnected ? "disabled" : ""}>${onboardingSending ? tr("发送中...", "Sending...") : tr("发送测试任务", "Send test task")}</button>
          </div>
        </div>
      </form>
    </section>
  `;
}

function renderTodoAuthItem(task, agentMap) {
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const msgs = Array.isArray(task.messages) ? task.messages : [];
  const lastAuth = [...msgs].reverse().find((m) => m.kind === "auth_request");
  const rawPrompt = lastAuth?.body || lastAuth?.data?.reason || "";
  const promptText = rawPrompt
    ? localizeHubSystemText(rawPrompt)
    : (task.title || tr("请求高危操作审批", "Approval requested for sensitive action"));
  const reqId = getTaskActionRequestId(task);
  const promptHtml = renderMarkdown(promptText) || escapeHtml(promptText);

  return `
    <div class="hm-todo-item is-auth" data-todo-task-id="${escapeHtml(task.id)}" data-auth-request-id="${escapeHtml(reqId)}">
      <div class="hm-todo-item-head">
        ${agentAvatar(ag || { id: task.to_agent_id }, { size: "sm", status: ag ? agentStatusOf(ag) : "" })}
        <span class="pill ${stateTone(task.state)}">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(localizeHubSystemText(task.title || "") || tr("待审批请求", "Pending approval"))}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)} · ${escapeHtml(formatRelativeTime(task.updated_at))}</span>
      </div>
      <div class="hm-todo-body md-content">${promptHtml}</div>
      ${renderAttachmentsBar(task.attachments || [])}
      ${renderTaskAuthControls(task, { compact: true })}
    </div>
  `;
}

function renderTodoInputItem(task, agentMap) {
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const msgs = Array.isArray(task.messages) ? task.messages : [];
  const lastQ = [...msgs].reverse().find((m) => m.kind === "question");
  const promptText = lastQ?.body || task.title || tr("等待你补充信息", "Waiting for your input");
  const reqId = getTaskActionRequestId(task);
  const promptHtml = renderMarkdown(promptText) || escapeHtml(promptText);

  return `
    <div class="hm-todo-item is-input" data-todo-task-id="${escapeHtml(task.id)}" data-input-request-id="${escapeHtml(reqId)}">
      <div class="hm-todo-item-head">
        ${agentAvatar(ag || { id: task.to_agent_id }, { size: "sm", status: ag ? agentStatusOf(ag) : "" })}
        <span class="pill ${stateTone(task.state)}">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(task.title || tr("待回复提问", "Question awaiting reply"))}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)} · ${escapeHtml(formatRelativeTime(task.updated_at))}</span>
      </div>
      <div class="hm-todo-body md-content">${promptHtml}</div>
      ${renderAttachmentsBar(task.attachments || [])}
      ${renderTaskReplyForm(task, {
        filesMap: homeReplyPendingFiles,
        showCancel: true,
        placeholder: tr("输入补充说明并继续执行...", "Add details and continue..."),
        submitHtml: `${uiIcon("send", 12)} ${tr("发送回复", "Send reply")}`,
      })}
    </div>
  `;
}

function renderTodoWorkflowItem(run, agentMap, controllerMap) {
  const en = isEn();
  const isErr = run.status === "paused_error";
  const stepStates = Array.isArray(run.step_states) ? run.step_states : [];
  const waitingCount = stepStates.filter((ss) => ss?.status === "waiting_confirm").length;
  const multiWaiting = !isErr && waitingCount > 1;
  const stepIdx = Number(run.current_step_index ?? 0);
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const total = getReliableWorkflowStepTotal(run);
  const step = steps[stepIdx] || {};
  const stepState = stepStates[stepIdx] || {};
  const stepTitle = localizeHubSystemText(step.name || stepState.name || "") || tr("当前步骤", "Current step");
  const waitingTaskIds = new Set(
    stepStates
      .filter((ss) => ss?.status === "waiting_confirm")
      .flatMap((ss) => (Array.isArray(ss.task_ids) ? ss.task_ids : []))
  );
  const pool = Array.isArray(run.step_tasks) ? run.step_tasks : [];
  const stepTasks = !multiWaiting && stepState.task_ids?.length
    ? pool.filter((task) => stepState.task_ids.includes(task.id))
    : isErr && waitingTaskIds.size > 0
      ? pool.filter((task) => !waitingTaskIds.has(task.id))
      : pool;

  const allAtts = [];
  const previewParts = [];
  const rawPreviewParts = [];
  let hasRawDelivery = false;
  let hasRawTruncated = false;
  let hasPlainTruncated = false;
  let hasSummaryTruncated = false;
  const wfMod = getUiModule("workflow-actions");
  if (!wfMod) {
    needsWorkflowActionsLoad = !workflowActionsLoadFailed;
    const stepTitleHeading = multiWaiting
      ? en
        ? `${waitingCount} steps awaiting confirmation`
        : `${waitingCount} 个并行步骤待你确认`
      : en
        ? `${total && stepIdx < total ? `Step ${stepIdx + 1}/${total}: ` : ""}${escapeHtml(stepTitle)}`
        : `${total && stepIdx < total ? `第 ${stepIdx + 1}/${total} 步` : ""}「${escapeHtml(stepTitle)}」`;
    return `
      <div class="hm-todo-item ${isErr ? "is-err" : "is-confirm"}" data-todo-run-id="${escapeHtml(run.id)}">
        <div class="hm-todo-item-head">
          <span class="pill ${workflowStatusTone(run.status)}">${escapeHtml(workflowStatusLabel(run.status))}</span>
          <strong class="hm-todo-item-title truncate">${stepTitleHeading}</strong>
          <span class="hm-todo-item-meta">${isErr ? tr("流程受阻", "Workflow blocked") : tr("等你确认", "Awaiting confirmation")} · ${escapeHtml(formatRelativeTime(run.updated_at))}</span>
        </div>
        ${
          workflowActionsLoadFailed
            ? `<div class="row" style="gap:8px;padding:6px 0;font-size:12px">
                <span class="muted">${tr("协作操作控件加载失败", "Failed to load workflow controls")}</span>
                <button type="button" class="btn btn-secondary btn-sm" data-home-retry-wf="1">${tr("重试", "Retry")}</button>
              </div>`
            : `<div class="muted" style="font-size:12px;padding:6px 0">${tr("正在加载协作操作控件…", "Loading workflow controls…")}</div>`
        }
      </div>
    `;
  }
  for (const stTask of stepTasks) {
    const label = actorDisplayName(stTask.to_agent_id, agentMap, controllerMap);
    if (!multiWaiting) {
      if (stTask.state === "completed") {
        const delivery = wfMod.resolveStepTaskDelivery(stTask);
        if (delivery.displayText) {
          previewParts.push(
            stepTasks.length > 1
              ? (en ? `**${label}**:\n${delivery.displayText}` : `**${label}**：\n${delivery.displayText}`)
              : delivery.displayText
          );
        }
        if (delivery.displaySummaryTruncated) hasSummaryTruncated = true;
        if (delivery.hasRawDelivery) {
          hasRawDelivery = true;
          if (delivery.sourceTruncated) hasRawTruncated = true;
          if (delivery.rawText) {
            rawPreviewParts.push(
              stepTasks.length > 1
                ? (en ? `**${label}**:\n${delivery.rawText}` : `**${label}**：\n${delivery.rawText}`)
                : delivery.rawText
            );
          }
        } else if (delivery.sourceTruncated) {
          hasPlainTruncated = true;
        }
      } else if (stTask.error_message || stTask.state === "failed") {
        const errDetail = resolveTaskFailureInfo(stTask)?.summary || redactSensitiveDisplayText(stTask.error_message);
        previewParts.push(en ? `**${label}** failed: ${errDetail}` : `**${label}** 失败：${errDetail}`);
      }
      for (const att of stTask.receipt?.attachments || stTask.attachments || []) {
        allAtts.push(att);
      }
    }
  }
  const fallbackBody = en
    ? isErr
      ? `${stepTitle} is blocked`
      : `${stepTitle} completed — awaiting your confirmation`
    : `${stepTitle}${isErr ? "执行受阻" : "已完成，等你确认"}`;
  const bodyText = multiWaiting
    ? ""
    : previewParts.join("\n\n") ||
      redactSensitiveDisplayText(localizeHubSystemText(run.error_message || "")) ||
      localizeHubSystemText(stepState.summary || "") ||
      fallbackBody;
  const bodyTruncated = !multiWaiting && (bodyText.length > 2400 || hasPlainTruncated || hasSummaryTruncated);
  const bodyHtml = bodyText ? (renderMarkdown(bodyText.slice(0, 2400)) || escapeHtml(bodyText.slice(0, 2400))) : "";
  const rawBodyText = rawPreviewParts.join("\n\n");
  const showRawFold = !multiWaiting && hasRawDelivery;
  const stepTitleHeading = multiWaiting
    ? en
      ? `${waitingCount} steps awaiting confirmation`
      : `${waitingCount} 个并行步骤待你确认`
    : en
      ? `${total && stepIdx < total ? `Step ${stepIdx + 1}/${total}: ` : ""}${escapeHtml(stepTitle)}`
      : `${total && stepIdx < total ? `第 ${stepIdx + 1}/${total} 步` : ""}「${escapeHtml(stepTitle)}」`;

  return `
    <div class="hm-todo-item ${isErr ? "is-err" : "is-confirm"}" data-todo-run-id="${escapeHtml(run.id)}">
      <div class="hm-todo-item-head">
        <span class="pill ${workflowStatusTone(run.status)}">${escapeHtml(workflowStatusLabel(run.status))}</span>
        <strong class="hm-todo-item-title truncate">${stepTitleHeading}</strong>
        <span class="hm-todo-item-meta">${isErr ? tr("流程受阻", "Workflow blocked") : tr("等你确认", "Awaiting confirmation")} · ${escapeHtml(formatRelativeTime(run.updated_at))}</span>
      </div>
      ${bodyHtml ? `<div class="hm-todo-body md-content">${bodyHtml}</div>` : ""}
      ${
        bodyTruncated
          ? `<div class="wf-review-truncated-row">
              <span class="muted">${tr("交付预览已截断", "Delivery preview truncated")}</span>
              ${run.context_id ? `<button type="button" class="hm-inline-link" data-view-thread="${escapeHtml(run.context_id)}">${tr("查看完整交付 →", "View full delivery →")}</button>` : ""}
            </div>`
          : ""
      }
      ${
        showRawFold
          ? `<div class="wf-review-truncated-row">
              <details class="tr-subfold wf-full-delivery-fold">
                <summary>${tr("查看原始交付", "View raw delivery")}</summary>
                ${
                  rawBodyText
                    ? `<pre class="code-box tr-raw-pre">${escapeHtml(rawBodyText)}</pre>`
                    : `<div class="muted">${tr("原始数据未包含在当前摘要中。", "Raw data is not included in this summary.")}</div>`
                }
                ${
                  hasRawTruncated
                    ? `<div class="muted">${tr("原始交付较长，此处仅显示前段预览。", "Raw delivery is long; only the leading preview is shown here.")}</div>`
                    : ""
                }
              </details>
              ${!bodyTruncated && run.context_id ? `<button type="button" class="hm-inline-link" data-view-thread="${escapeHtml(run.context_id)}">${tr("查看完整交付 →", "View full delivery →")}</button>` : ""}
            </div>`
          : ""
      }
      ${multiWaiting ? "" : renderAttachmentsBar(allAtts)}
      ${wfMod.renderWorkflowActionControls(run, {
        prefix: "wf",
        agentMap,
        controllerMap,
        showDeliveryPreview: multiWaiting,
        previewLimit: 1200,
        detailJumpAttr: run.context_id ? "data-view-thread" : "",
        detailJumpVal: run.context_id || "",
      })}
    </div>
  `;
}

function renderTodoFailedItem(task, agentMap) {
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const failure = resolveTaskFailureInfo(task, { agent: ag });
  const reason = failure?.summary || tr("未收到明确失败原因", "No specific error message received");
  return `
    <div class="hm-todo-item is-err" data-todo-task-id="${escapeHtml(task.id)}">
      <div class="hm-todo-item-head">
        <span class="pill pill-danger">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(localizeHubSystemText(task.title || task.id))}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)} · ${escapeHtml(formatRelativeTime(task.updated_at))}</span>
      </div>
      <div class="hm-todo-reason">${escapeHtml(reason)}</div>
      <div class="hm-todo-actions-row">
        ${task.state === "rejected" || failure?.canDirectRetry === false
          ? `<span class="muted">${escapeHtml(failure.suggestion)}</span>`
          : `<button type="button" class="btn btn-secondary btn-sm" data-retry-task="${escapeHtml(task.id)}">${uiIcon("retry", 12)} ${tr("重试", "Retry")}</button>`}
        <button type="button" class="btn btn-ghost btn-sm" data-resolve-task="${escapeHtml(task.id)}">${uiIcon("check", 12)} ${tr("已知晓", "Dismiss")}</button>
      </div>
    </div>
  `;
}

function renderTodoBlockingItem(task, agentMap) {
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  return `
    <div class="hm-todo-item is-blocking" data-todo-task-id="${escapeHtml(task.id)}">
      <div class="hm-todo-item-head">
        <span class="pill pill-warning">${task.state === "working" ? tr("执行受阻", "Execution blocked") : tr("排队受阻", "Queue blocked")}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(localizeHubSystemText(task.title || task.id))}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)}</span>
      </div>
      <div class="hm-todo-reason">${escapeHtml(task._blocking_reason || tr("当前目标暂时无法执行", "Target is currently unable to run"))}</div>
      <div class="hm-todo-actions-row">
        <button type="button" class="btn btn-secondary btn-sm" data-focus-agent="${escapeHtml(task.to_agent_id)}">${tr("检查助手", "Inspect agent")}</button>
        <button type="button" class="btn btn-danger btn-sm" data-cancel-task="${escapeHtml(task.id)}" data-cancel-task-state="${escapeHtml(task.state || "")}">${tr("取消任务", "Cancel task")}</button>
      </div>
    </div>
  `;
}

function renderTodoGroup(group, agentMap, controllerMap) {
  const en = isEn();
  if (group.kind === "schedule") {
    const sch = group.schedule;
    const schKey = `${sch.agent_id}:::${sch.id}`;
    const isMissed = sch.health === "missed";
    const overMin = Math.max(1, Math.round(Number(sch.overdue_ms || 0) / 60_000));
    const reason = isMissed
      ? en
        ? `No check-in received (${overMin}m overdue)${sch.driver === "edge" ? " (agent-managed)" : ""}; this run may never have started`
        : `本轮超时 ${overMin} 分钟未上报${sch.driver === "edge" ? "（助手自管）" : ""}，可能从未生成本轮任务`
      : sch.health === "attention"
        ? tr("有一项关联运行正在等待处理", "A linked run needs your attention")
        : localizeHubSystemText(redactSensitiveDisplayText(sch.last_run?.error_message || tr("最近一次运行失败", "Most recent run failed"))).slice(0, 200);
    return `
      <article class="hm-todo-group is-schedule" data-todo-group="${escapeHtml(group.key)}" data-todo-kind="schedule">
        <div class="hm-todo-group-head">
          <div class="hm-todo-group-title-row">
            <span class="pill ${isMissed || sch.health === "failing" ? "pill-danger" : "pill-warning"}">${escapeHtml(isMissed ? tr("漏报", "Missed") : group.metaLabel)}</span>
            <strong class="hm-todo-group-title truncate">${escapeHtml(group.title)}</strong>
            ${sch.driver === "edge" ? `<span class="hm-tag">${tr("助手自管", "Agent-managed")}</span>` : ""}
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-open-schedule="${escapeHtml(schKey)}">${tr("查看自动化", "View automation")} ${uiIcon("arrow-right", 12)}</button>
        </div>
        <div class="hm-todo-reason">${escapeHtml(reason)}</div>
      </article>
    `;
  }

  const headPillText = group.isMultiDecision
    ? en
      ? `1 item · ${group.metaLabel}`
      : `1 件事 · ${group.metaLabel}`
    : group.metaLabel;
  const linkedSchLinks = (group.linkedSchedules || [])
    .map(
      (sch) =>
        `<button type="button" class="hm-inline-link" data-open-schedule="${escapeHtml(`${sch.agent_id}:::${sch.id}`)}">${en ? `Linked automation: ${escapeHtml(sch.name)}` : `关联自动化：${escapeHtml(sch.name)}`}</button>`
    )
    .join("");
  const itemsHtml = [
    ...group.authTasks.map((t) => renderTodoAuthItem(t, agentMap)),
    ...group.inputTasks.map((t) => renderTodoInputItem(t, agentMap)),
    ...group.confirmRuns.map((r) => renderTodoWorkflowItem(r, agentMap, controllerMap)),
    ...group.pausedErrorRuns.map((r) => renderTodoWorkflowItem(r, agentMap, controllerMap)),
    ...group.failedTasks.map((t) => renderTodoFailedItem(t, agentMap)),
    ...group.blockingTasks.map((t) => renderTodoBlockingItem(t, agentMap)),
  ].join("");

  return `
    <article class="hm-todo-group is-tier-${group.tier}" data-todo-group="${escapeHtml(group.key)}" data-todo-kind="context">
      <div class="hm-todo-group-head">
        <div class="hm-todo-group-title-row">
          <span class="hm-group-badge is-tier-${group.tier}">${escapeHtml(headPillText)}</span>
          <strong class="hm-todo-group-title truncate">${escapeHtml(group.title)}</strong>
          ${group.activeSubtaskCount > 0 ? `<span class="hm-tag">${en ? `${group.activeSubtaskCount} other ${group.activeSubtaskCount === 1 ? "subtask" : "subtasks"} running` : `另有 ${group.activeSubtaskCount} 项子任务执行中`}</span>` : ""}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-view-thread="${escapeHtml(group.contextId)}">${tr("查看详情", "View details")} ${uiIcon("arrow-right", 12)}</button>
      </div>
      ${linkedSchLinks ? `<div class="hm-linked-schedules">${linkedSchLinks}</div>` : ""}
      <div class="hm-todo-items">
        ${itemsHtml}
      </div>
    </article>
  `;
}

function renderTodoSection(vm, agentMap, controllerMap) {
  const { todoGroups, todoSummary } = vm;
  if (!todoGroups.length && !todoSummary.hasMoreToLoad) return "";
  const remainingCount =
    todoSummary.moreAuthCount +
    todoSummary.moreInputCount +
    todoSummary.moreConfirmCount +
    todoSummary.morePausedErrorCount +
    todoSummary.moreFailedCount;
  return `
    <section class="hm-section" id="home-actions-section">
      <div class="hm-section-head">
        <h2 class="hm-section-title">${tr("待你处理", "Needs Your Attention")} <span class="hm-section-count">${escapeHtml(todoSummary.badgeText || String(todoGroups.length))}</span></h2>
      </div>
      <div class="hm-todo-list">
        ${todoGroups.map((g) => renderTodoGroup(g, agentMap, controllerMap)).join("")}
      </div>
      ${
        todoSummary.hasMoreToLoad
          ? `<button type="button" class="hm-load-more" id="home-load-more-pending" ${extraPagingState.loading || !vm.syncStatus.pollConnected ? "disabled" : ""}>${
              extraPagingState.loading
                ? tr("正在加载更多待办...", "Loading more items...")
                : isEn()
                  ? `Load more pending items (${remainingCount} remaining)`
                  : `继续加载更多待办（还有 ${remainingCount} 项）`
            }</button>`
          : ""
      }
    </section>
  `;
}

function getLatestProgressSnippet(contextId, activeTasks = []) {
  const matching = activeTasks.filter((t) => t.context_id === contextId && t.state === "working" && t.progress);
  if (!matching.length) return "";
  return formatHomeProgressText(matching[0].progress);
}

function getSchemaFailWarning(contextId, activeTasks = []) {
  const failed = activeTasks.find((t) => t.context_id === contextId && t.receipt_schema_validation?.status === "failed");
  if (!failed) return "";
  return (failed.receipt_schema_validation.errors || []).join("; ");
}

function formatRowSubline(item, primaryText) {
  const en = isEn();
  const actorNames = (item.visibleAgents || []).map((a) => a.name).filter(Boolean).join(en ? ", " : "、");
  const extraSuffix = item.extraAgentCount > 0
    ? en
      ? ` (+${item.extraAgentCount} more)`
      : ` 等 ${item.visibleAgents.length + item.extraAgentCount} 位`
    : "";
  const execPart = actorNames ? `${actorNames}${extraSuffix}` : "";
  const fromPart = item.from_node && item.from_node !== "owner" && item.fromName
    ? en
      ? `from ${item.fromName}`
      : `来自 ${item.fromName}`
    : "";
  return [primaryText, execPart, fromPart].filter(Boolean).join(" · ");
}

function renderProgressSection(inProgress, state, agentMap) {
  if (!inProgress.visibleItems.length) return "";
  const en = isEn();
  const activeTasks = Array.isArray(state.active_tasks) ? state.active_tasks : (state.tasks || []);
  return `
    <section class="hm-section" id="home-progress-section">
      <div class="hm-section-head">
        <h2 class="hm-section-title">${tr("正在进行", "In Progress")}</h2>
        ${
          inProgress.hasOverflow
            ? `<button type="button" class="btn btn-ghost btn-sm" data-goto-threads="active">${
                inProgress.totalIsExact
                  ? en
                    ? `View all ${inProgress.totalCount}`
                    : `查看全部 ${inProgress.totalCount} 件事`
                  : tr("查看更多进行中", "View more in progress")
              } ${uiIcon("arrow-right", 12)}</button>`
            : ""
        }
      </div>
      <div class="hm-list">
        ${inProgress.visibleItems
          .map((item) => {
            const firstAgId = item.agents?.[0] || "";
            const ag = firstAgId ? agentMap.get(firstAgId) : null;
            const prog = getLatestProgressSnippet(item.context_id, activeTasks);
            const schemaErr = getSchemaFailWarning(item.context_id, activeTasks);
            const subline = formatRowSubline(item, prog || item.subtitle);
            const sublineTail = formatRowSubline(item, "");
            const cancelBtnHtml = item.canCancel
              ? `<button
                  type="button"
                  class="hm-row-cancel-btn"
                  data-home-cancel-thread="${escapeHtml(item.context_id)}"
                  data-home-cancel-kind="${escapeHtml(item.cancelKind || "task")}"
                  data-home-cancel-phase="${escapeHtml(item.cancelPhase || "active")}"${
                    item.cancelWorkflowId ? ` data-home-cancel-wf="${escapeHtml(item.cancelWorkflowId)}"` : ""
                  }${
                    item.cancelCoordRootId ? ` data-home-cancel-coord-root="${escapeHtml(item.cancelCoordRootId)}"` : ""
                  }
                  title="${escapeHtml(item.cancelTitle || tr("取消任务", "Cancel task"))}"
                  aria-label="${escapeHtml(en ? `${item.cancelLabel || "Cancel"}: ${item.title || item.context_id}` : `${item.cancelLabel || "取消"}：${item.title || item.context_id}`)}"
                >${escapeHtml(item.cancelLabel || tr("取消", "Cancel"))}</button>`
              : "";
            return `
              <div class="hm-row-item">
                <button type="button" class="hm-row" data-view-thread="${escapeHtml(item.context_id)}">
                  ${agentAvatar(ag || { id: firstAgId }, { size: "sm" })}
                  <span class="hm-row-main">
                    <span class="hm-row-title-line">
                      <span class="hm-row-title truncate">${escapeHtml(item.title)}</span>
                      ${schemaErr ? `<span class="pill pill-danger" title="${escapeHtml(redactSensitiveDisplayText(schemaErr))}">${tr("结果格式不符合要求", "Output format mismatch")}</span>` : ""}
                    </span>
                    <span class="hm-row-sub truncate" data-progress-ctx="${escapeHtml(item.context_id)}" data-progress-tail="${escapeHtml(sublineTail)}" data-progress-fallback="${escapeHtml(item.subtitle || "")}" data-progress-ts="${escapeHtml(String(item.updated_at || 0))}">${escapeHtml(subline)}</span>
                  </span>
                  <span class="hm-row-meta">
                    <span class="status-dot is-run"></span>
                    <span data-progress-time-ctx="${escapeHtml(item.context_id)}" data-progress-ts="${escapeHtml(String(item.updated_at || 0))}">${escapeHtml(formatRelativeTime(item.updated_at))}</span>
                  </span>
                </button>
                ${cancelBtnHtml}
              </div>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

function renderRecentDoneSection(recentDone, agentMap) {
  if (!recentDone.visibleItems.length) return "";
  return `
    <section class="hm-section" id="home-done-section">
      <div class="hm-section-head">
        <h2 class="hm-section-title">${tr("最近完成", "Recently Completed")}</h2>
        <button type="button" class="btn btn-ghost btn-sm" id="home-goto-threads" data-goto-threads="all">${tr("全部记录", "All tasks")} ${uiIcon("arrow-right", 12)}</button>
      </div>
      <div class="hm-list">
        ${recentDone.visibleItems
          .map((item) => {
            const firstAgId = item.agents?.[0] || "";
            const ag = firstAgId ? agentMap.get(firstAgId) : null;
            const subline = formatRowSubline(item, item.subtitle);
            return `
              <button type="button" class="hm-row" data-view-thread="${escapeHtml(item.context_id)}">
                ${agentAvatar(ag || { id: firstAgId }, { size: "sm" })}
                <span class="hm-row-main">
                  ${
                    item.hasEmptyReceipt
                      ? `<span class="hm-row-title-line">
                          <span class="hm-row-title truncate">${escapeHtml(item.title)}</span>
                          <span class="pill pill-warning">${tr("空回执", "Empty receipt")}</span>
                        </span>`
                      : `<span class="hm-row-title truncate">${escapeHtml(item.title)}</span>`
                  }
                  <span class="hm-row-sub truncate">${escapeHtml(subline)}</span>
                </span>
                <span class="hm-row-meta">
                  <span class="status-dot ${item.hasEmptyReceipt ? "is-warn" : "is-ok"}"></span>
                  <span>${escapeHtml(formatRelativeTime(item.updated_at))}</span>
                </span>
              </button>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

function renderAutomationLine(automationLine) {
  if (automationLine.hidden) return "";
  const openAttr = automationLine.targetScheduleKey
    ? `data-open-schedule="${escapeHtml(automationLine.targetScheduleKey)}"`
    : `data-goto-schedules="${escapeHtml(automationLine.actionFilter)}"`;
  return `
    <section class="hm-automation-line is-${escapeHtml(automationLine.tone)}" id="home-automation-line">
      <span class="hm-auto-text">
        ${uiIcon("clock", 14)}
        <span>${escapeHtml(automationLine.text)}${automationLine.detailText ? ` · ${escapeHtml(automationLine.detailText)}` : ""}</span>
      </span>
      <button type="button" class="btn btn-ghost btn-sm" ${openAttr}>${tr("查看自动化", "View automations")} ${uiIcon("arrow-right", 12)}</button>
    </section>
  `;
}

export function renderHomeView(container, refreshFn) {
  const s = store.state;
  if (!s) return;

  const snap = captureDraftsAndFocus(container);
  reconcilePagingCacheWithSnapshot(s, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
  });
  pruneSettledDrafts(s);

  const agentMap = new Map((s.agents || []).map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);
  const vm = buildHomeViewModel(s, {
    pollConnected: store.pollConnected,
    hasSyncedOnce: store.hasSyncedOnce !== false,
    lastSyncedAt: store.lastSyncedAt || 0,
    onboardingSkipped: readOnboardingSkipped(),
    onboardingTestTaskId: readOnboardingTestTaskId(),
    extraPendingActions,
    extraPendingConfirms,
    extraFailedTasks,
    agentMap,
    controllerMap,
  });
  if (vm.onboarding.phase === "done" && homeOnboardingDraft.lastTestTaskId) {
    writeOnboardingTestTaskId("");
  }

  homeRenderGen += 1;
  const renderGen = homeRenderGen;
  needsWorkflowActionsLoad = false;

  container.innerHTML = `
    <div class="hm-page" id="home-page">
      ${renderSyncBanner(vm.syncStatus)}
      ${renderHeadline(vm.headline, vm.syncStatus)}
      ${renderOnboardingSection(vm.onboarding, agentMap)}
      ${renderTodoSection(vm, agentMap, controllerMap)}
      ${renderProgressSection(vm.inProgress, s, agentMap)}
      ${renderRecentDoneSection(vm.recentDone, agentMap)}
      ${renderAutomationLine(vm.automationLine)}
    </div>
  `;

  restoreDraftsAndFocus(container, snap, { pollConnected: store.pollConnected });
  bindHomeEvents(container, refreshFn, vm);
  scheduleOnboardingWaitTimer(container, refreshFn, vm.onboarding, renderGen);
  if (needsWorkflowActionsLoad) {
    ensureWorkflowActionsLoaded(container, refreshFn, renderGen);
  }
}

function navigateToThread(ctxId) {
  if (!ctxId) return;
  saveHomeScrollPosition();
  setState({
    activeTab: "threads",
    threadFilter: "all",
    threadSearch: "",
    selectedThreadId: ctxId,
    selectedThreadDetail: null,
  });
}

function navigateToThreadsFilter(filter = "all") {
  saveHomeScrollPosition();
  setState({
    activeTab: "threads",
    threadFilter: filter,
    threadSearch: "",
    selectedThreadId: null,
    selectedThreadDetail: null,
  });
}

function navigateToScheduleDrawer(schKey) {
  if (!schKey) return;
  saveHomeScrollPosition();
  const idx = schKey.indexOf(":::");
  const sch = idx >= 0
    ? (store.state?.schedules || []).find((x) => `${x.agent_id}:::${x.id}` === schKey)
    : null;
  setState({
    activeTab: "schedules",
    scheduleFilter: "all",
    scheduleSearch: "",
    selectedScheduleKey: schKey,
    scheduleDrawerTab: sch?.driver === "hub" ? "run" : "edit",
    selectedAgentId: null,
    selectedDeviceId: null,
    showSettingsDrawer: false,
  });
}

function navigateToSchedulesFilter(filter = "all") {
  saveHomeScrollPosition();
  setState({
    activeTab: "schedules",
    scheduleFilter: normalizeScheduleFilter(filter),
    scheduleSearch: "",
    selectedScheduleKey: null,
  });
}

function navigateToAgent(agentId = "") {
  saveHomeScrollPosition();
  const ag = agentId ? (store.state?.agents || []).find((a) => a.id === agentId) : null;
  const nextCollapsed = ag?.device_id
    ? (store.collapsedDeviceIds || []).filter((id) => id !== ag.device_id)
    : (store.collapsedDeviceIds || []);
  setState({
    activeTab: "agents",
    agentFilter: "all",
    agentSearch: "",
    collapsedDeviceIds: nextCollapsed,
    focusDeviceId: ag?.device_id || "",
    selectedAgentId: ag ? ag.id : null,
  });
}

async function runHomeLockedTaskAction(container, lockKey, fn, reloadFn) {
  if (homeInFlightKeys.has(lockKey)) return;
  if (!store.pollConnected) {
    showToast(tr("连接已中断，恢复并核对最新状态后再操作", "Disconnected. Reconnect and verify state before taking action."), true);
    return;
  }
  homeInFlightKeys.add(lockKey);
  applyActionDisabledState(container, { pollConnected: store.pollConnected });
  try {
    await fn();
  } catch (err) {
    const hint = lockKey.startsWith("retry:") && taskRetryWorkspaceHint(err);
    if (hint) {
      showToast(hint, true);
    } else if (isStaleOrConflictError(err)) {
      const idx = lockKey.indexOf(":");
      const taskId = idx >= 0 ? lockKey.slice(idx + 1) : "";
      if (taskId) {
        extraPendingActions = extraPendingActions.filter((t) => t.id !== taskId);
        extraFailedTasks = extraFailedTasks.filter((t) => t.id !== taskId);
      }
      showToast(tr("这项待办已被处理或已过期，已为你刷新最新状态", "This item was already handled or has expired. Refreshed to the latest state."), true);
      await reloadFn?.().catch(() => {});
    } else {
      showToast(err?.message || tr("操作失败", "Action failed"), true);
    }
  } finally {
    homeInFlightKeys.delete(lockKey);
    applyActionDisabledState(container, { pollConnected: store.pollConnected });
  }
}

function bindHomeEvents(container, refreshFn, vm) {
  container.querySelector("#home-retry-sync")?.addEventListener("click", async () => {
    try {
      await refreshFn?.();
      showToast(tr("已重新核对最新状态", "Latest state verified"));
    } catch (err) {
      showToast(err?.message || tr("暂时无法连接中台", "Unable to reach the hub right now"), true);
    }
  });

  container.querySelector("#home-load-more-pending")?.addEventListener("click", () => {
    void loadMorePending(refreshFn);
  });

  // 引导交互
  container.querySelector("#home-onboarding-skip")?.addEventListener("click", () => {
    writeOnboardingSkipped(true);
    writeOnboardingTestTaskId("");
    clearOnboardingWaitTimer();
    setState({});
  });
  container.querySelector("#home-onboarding-add")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    requestModalReset("add-modal", ["agent"]);
    setState({ showAddModal: "agent", showDispatchModal: false, showSettingsDrawer: false });
  });
  container.querySelector("#home-onboarding-add-device")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    requestModalReset("add-modal", ["device"]);
    setState({ showAddModal: "device", showDispatchModal: false, showSettingsDrawer: false });
  });
  container.querySelector("#home-onboarding-copy-ui-cmd")?.addEventListener("click", (e) => {
    const cmd = e.currentTarget?.getAttribute?.("data-copy-ui-cmd") || "";
    if (cmd) void copyText(cmd, tr("已复制本机授权命令", "Copied local authorization command"));
  });
  container.querySelector("#home-onboarding-retry-waiting")?.addEventListener("click", async (e) => {
    const taskId = e.currentTarget?.getAttribute?.("data-cancel-and-retry") || "";
    if (!taskId || taskId !== readOnboardingTestTaskId() || taskId !== vm.onboarding.waitingTaskId || !vm.onboarding.waitingTimedOut) return;
    void runHomeLockedTaskAction(container, `cancel:${taskId}`, async () => {
      if (taskId !== readOnboardingTestTaskId()) return;
      const latest = (await api.getTask(taskId))?.task;
      if (taskId !== readOnboardingTestTaskId() || !latest || !["submitted", "working"].includes(latest.state)) {
        await refreshFn?.();
        return;
      }
      await api.cancelTask(taskId, tr("首页测试等待超时后重试", "Canceled timed-out onboarding test to retry"));
      homeOnboardingDraft.idempotencyKey = "";
      homeOnboardingDraft._sig = "";
      writeOnboardingTestTaskId("");
      clearOnboardingWaitTimer();
      showToast(tr("已取消超时测试任务，请重新发送", "Timed-out test canceled — ready to retry"));
      await refreshFn?.();
    }, refreshFn);
  });
  container.querySelector("#home-onboarding-connect")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    setState({ activeTab: "agents", agentFilter: "all", agentSearch: "" });
  });
  container.querySelector("#home-onboarding-dispatch")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    requestModalReset("dispatch-modal", []);
    setState({
      showDispatchModal: true,
      showAddModal: null,
      dispatchMode: "quick",
      dispatchPreselect: [],
      dispatchContextId: "",
      dispatchGoalPrefill: "",
    });
  });
  const suggestionsById = new Map((vm.onboarding?.suggestions || []).map((s) => [s.id, s]));
  container.querySelectorAll("[data-suggestion-copy]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = suggestionsById.get(btn.getAttribute("data-suggestion-copy"));
      if (s?.prompt) void copyText(s.prompt, tr("已复制建议文本", "Suggestion copied"));
    });
  });
  container.querySelectorAll("[data-suggestion-prefill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = suggestionsById.get(btn.getAttribute("data-suggestion-prefill"));
      if (!s) return;
      saveHomeScrollPosition();
      if (s.target === "schedule") {
        const prefill = { input_text: s.prompt };
        requestModalReset("schedule-modal", ["hub", prefill]);
        setState({ showScheduleModal: "hub", scheduleModalPrefill: prefill, showDispatchModal: false });
        return;
      }
      requestModalReset("dispatch-modal", []);
      setState({
        showDispatchModal: true,
        showAddModal: null,
        dispatchMode: s.target === "dispatch_custom" ? "custom" : "quick",
        dispatchPreselect: Array.isArray(s.preselect) ? [...s.preselect] : [],
        dispatchContextId: "",
        dispatchGoalPrefill: s.prompt,
      });
    });
  });
  container.querySelector("#home-onboarding-target")?.addEventListener("change", (e) => {
    homeOnboardingDraft.targetId = String(e.target?.value || "");
    setState({});
  });
  container.querySelector("#home-onboarding-prompt")?.addEventListener("input", (e) => {
    homeOnboardingDraft.prompt = String(e.target?.value || "");
    homeOnboardingDraft.touched = true;
  });
  container.querySelector("#home-onboarding-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (onboardingSending) return;
    if (!store.pollConnected) {
      showToast(tr("连接已中断，恢复后再发送测试任务", "Disconnected. Reconnect before sending a test task."), true);
      return;
    }
    const targetEl = container.querySelector("#home-onboarding-target");
    const promptEl = container.querySelector("#home-onboarding-prompt");
    const targetId = String(targetEl?.value || homeOnboardingDraft.targetId || vm.onboarding.defaultTargetId || "").trim();
    const prompt = String(
      promptEl?.value ?? (homeOnboardingDraft.touched ? homeOnboardingDraft.prompt : defaultTestPrompt()) ?? ""
    ).trim();
    if (!targetId) {
      showToast(tr("请先选择一位要发送的助手", "Please select an agent first"), true);
      targetEl?.focus?.();
      return;
    }
    if (!prompt) {
      showToast(tr("请输入测试消息", "Please enter a test message"), true);
      promptEl?.focus?.();
      return;
    }
    const targetAgent = vm.onboarding.eligibleAiAgents.find((a) => a.id === targetId);
    const allowedWorkspaces = Array.isArray(targetAgent?.workspaces) ? targetAgent.workspaces : [];
    const workspace = String(container.querySelector("#home-onboarding-workspace")?.value || (allowedWorkspaces.length === 1 ? allowedWorkspaces[0] : "")).trim();
    if (targetAgent?.workspace_required === true && !allowedWorkspaces.includes(workspace)) {
      showToast(allowedWorkspaces.length ? tr("请选择工作区", "Select a workspace") : tr("请先在目标电脑授权工作区", "Authorize a workspace on the target computer first"), true);
      return;
    }
    onboardingSending = true;
    const sendBtn = container.querySelector("#home-onboarding-send");
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = tr("发送中...", "Sending...");
    }
    let dispatched = false;
    try {
      const idempotencyKey = ensureOnboardingIdempotencyKey(targetId, prompt, workspace);
      const res = await api.dispatchTask({
        to: targetId,
        title: tr("连接测试", "Connection test"),
        input_text: prompt,
        ...(workspace ? { workspace } : {}),
        idempotency_key: idempotencyKey,
      });
      const dispatchedTask = res?.tasks?.[0] || res?.task || null;
      const dispatchedId = String(dispatchedTask?.id || "").trim();
      if (!dispatchedId) {
        throw new Error(tr("无法确认测试任务是否已发出，请重试；不会重复派单", "Unable to confirm whether the test was sent. Retry safely without creating a duplicate."));
      }
      dispatched = true;
      writeOnboardingTestTaskId(dispatchedId);
      homeOnboardingDraft.prompt = "";
      homeOnboardingDraft.touched = false;
      homeOnboardingDraft.idempotencyKey = "";
      homeOnboardingDraft._sig = "";
      if (dispatchedTask?.id && store.state) {
        const prevTasks = Array.isArray(store.state.tasks) ? store.state.tasks : [];
        const prevActive = Array.isArray(store.state.active_tasks) ? store.state.active_tasks : [];
        const nextTasks = prevTasks.some((t) => t?.id === dispatchedTask.id) ? prevTasks : [dispatchedTask, ...prevTasks];
        const nextActive = prevActive.some((t) => t?.id === dispatchedTask.id) ? prevActive : [dispatchedTask, ...prevActive];
        setState({
          state: {
            ...store.state,
            tasks: nextTasks,
            ...(Array.isArray(store.state.active_tasks) ? { active_tasks: nextActive } : {}),
          },
        });
      }
      showToast(tr("已发出测试任务，等待助手领取与回执", "Test task sent — waiting for claim and receipt"));
    } catch (err) {
      showToast(err?.message || tr("发送测试任务失败", "Failed to send test task"), true);
    } finally {
      onboardingSending = false;
      const liveSendBtn = container.querySelector?.("#home-onboarding-send");
      if (liveSendBtn) {
        liveSendBtn.disabled = !store.pollConnected;
        liveSendBtn.textContent = tr("发送测试任务", "Send test task");
      }
    }
    if (dispatched && typeof refreshFn === "function") {
      try {
        await refreshFn();
      } catch {
        showToast(tr("测试任务已发出，刷新状态稍有延迟", "Test task sent; state refresh was delayed"));
      }
    }
  });

  // 导航跳转：清理冲突筛选与搜索词，保存首页滚动位置。
  container.querySelectorAll("[data-view-thread]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target?.closest?.("button, a, input, select, textarea, .attachment-bar")) {
        if (!el.matches?.("button[data-view-thread]")) return;
      }
      navigateToThread(el.getAttribute("data-view-thread"));
    });
  });
  container.querySelectorAll("[data-goto-threads]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToThreadsFilter(btn.getAttribute("data-goto-threads") || "all");
    });
  });
  container.querySelectorAll("[data-open-schedule]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      navigateToScheduleDrawer(btn.getAttribute("data-open-schedule"));
    });
  });
  container.querySelectorAll("[data-goto-schedules]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToSchedulesFilter(btn.getAttribute("data-goto-schedules") || "all");
    });
  });
  container.querySelectorAll("[data-focus-agent]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToAgent(btn.getAttribute("data-focus-agent") || "");
    });
  });

  // 草稿同步：避免实时更新时丢失文字与附件。
  container.querySelectorAll("[data-auth-note]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const tid = inp.getAttribute("data-auth-note");
      if (tid) homeAuthNoteDrafts.set(tid, inp.value);
    });
  });
  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    const tid = form.getAttribute("data-reply-form");
    const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
    field?.addEventListener("input", () => {
      if (tid) homeReplyDrafts.set(tid, field.value);
    });
  });

  // 附件队列（直接复用既有组件）
  bindTaskReplyFiles(container, homeReplyPendingFiles);

  // 多步流程操作（按需懒加载后绑定）
  container.querySelectorAll("[data-home-retry-wf]").forEach((btn) => {
    btn.addEventListener("click", () => {
      workflowActionsLoadFailed = false;
      ensureWorkflowActionsLoaded(container, refreshFn, homeRenderGen, { force: true });
      renderHomeView(container, refreshFn);
    });
  });
  getUiModule("workflow-actions")?.bindWorkflowActionEvents?.(container, {
    prefix: "wf",
    reloadFn: refreshFn,
    cancelSource: tr("在首页", "From Home"),
  });

  // 独立任务审批/回复/重试/消红/取消（增加 request_id 防过期审批 + 防双击锁 + 409 自动刷新）。
  container.querySelectorAll("[data-decide-approve]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-decide-approve");
      const itemEl = btn.closest?.("[data-auth-request-id]");
      const requestId = itemEl?.getAttribute?.("data-auth-request-id") || "";
      const scope = btn.closest?.(".stack-sm") || container;
      const note = String(scope.querySelector?.(`[data-auth-note="${CSS.escape(id)}"]`)?.value ?? homeAuthNoteDrafts.get(id) ?? "");
      void runHomeLockedTaskAction(container, `auth:${id}`, async () => {
        await api.decideApproval(id, "approve", note, requestId);
        homeAuthNoteDrafts.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast(tr("已签名批准执行", "Signed and approved"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-decide-deny]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-decide-deny");
      const itemEl = btn.closest?.("[data-auth-request-id]");
      const requestId = itemEl?.getAttribute?.("data-auth-request-id") || "";
      const scope = btn.closest?.(".stack-sm") || container;
      const note = String(scope.querySelector?.(`[data-auth-note="${CSS.escape(id)}"]`)?.value ?? homeAuthNoteDrafts.get(id) ?? "") || tr("拒绝执行", "Denied");
      void runHomeLockedTaskAction(container, `auth:${id}`, async () => {
        await api.decideApproval(id, "deny", note, requestId);
        homeAuthNoteDrafts.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast(tr("已拒绝该任务", "Task denied"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-quick-reply-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-quick-reply-task");
      const val = btn.getAttribute("data-quick-reply-value") || "";
      const itemEl = btn.closest?.("[data-input-request-id]");
      const requestId = itemEl?.getAttribute?.("data-input-request-id") || "";
      if (!id || !val) return;
      void runHomeLockedTaskAction(container, `reply:${id}`, async () => {
        await api.replyTask(id, val, [], requestId);
        homeReplyDrafts.delete(id);
        homeReplyPendingFiles.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast(tr("已提交快捷回复", "Quick reply sent"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const id = form.getAttribute("data-reply-form");
      const itemEl = form.closest?.("[data-input-request-id]");
      const requestId = itemEl?.getAttribute?.("data-input-request-id") || "";
      const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
      const fd = typeof FormData === "function" ? new FormData(form) : null;
      const text = String(field?.value ?? fd?.get("reply") ?? fd?.get("body") ?? homeReplyDrafts.get(id) ?? "").trim();
      const files = homeReplyPendingFiles.get(id) || [];
      if (!text && !files.length) {
        showToast(tr("请输入补充说明或附加文件", "Please enter a reply or attach a file"), true);
        return;
      }
      void runHomeLockedTaskAction(container, `reply:${id}`, async () => {
        const uploaded = files.length ? await uploadFilesToAttachments(files, { taskId: id }) : [];
        await api.replyTask(id, text, uploaded, requestId);
        homeReplyDrafts.delete(id);
        homeReplyPendingFiles.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast(tr("回复已发送，任务继续执行", "Reply sent — task resumed"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-home-cancel-thread]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const cid = btn.getAttribute("data-home-cancel-thread");
      if (!cid) return;
      const kind = btn.getAttribute("data-home-cancel-kind") || "task";
      const phase = btn.getAttribute("data-home-cancel-phase") || "active";
      const wfId = btn.getAttribute("data-home-cancel-wf") || "";
      const coordRootId = btn.getAttribute("data-home-cancel-coord-root") || "";
      const confirmMsg =
        kind === "coordinator"
          ? tr("确认停止负责人协作并取消全部在途任务吗？", "Stop leader coordination and cancel all in-flight tasks?")
          : kind === "workflow"
            ? tr("确认终止这项协作流程吗？", "Stop this workflow?")
            : phase === "queued"
              ? tr("确认取消这个排队中的任务吗？取消后不会再派给对方执行。", "Cancel this queued task? It will not be dispatched to the agent.")
              : tr("确认取消这项进行中的任务吗？", "Cancel this in-progress task?");
      if (!confirm(confirmMsg)) return;
      void runHomeLockedTaskAction(container, `cancel-thread:${cid}`, async () => {
        if (kind === "coordinator") {
          await api.stopCoordinator(cid, {
            ...(coordRootId ? { root_task_id: coordRootId } : {}),
            reason: tr("在首页手动停止", "Stopped from Home"),
          });
          showToast(tr("已停止协作", "Coordination stopped"));
        } else if (kind === "workflow" && wfId) {
          await api.cancelWorkflow(wfId, tr("在首页终止流程", "Canceled workflow from Home"));
          showToast(tr("已终止流程", "Workflow stopped"));
        } else if (typeof api.cancelThread === "function") {
          await api.cancelThread(cid, tr("在首页取消任务", "Canceled task from Home"));
          showToast(tr("任务已取消", "Task canceled"));
        } else {
          const res = typeof api.getThread === "function" ? await api.getThread(cid) : null;
          const active = (res?.thread?.tasks || []).filter(
            (t) => t && !["completed", "failed", "canceled", "rejected"].includes(t.state)
          );
          for (const t of active) {
            await api.cancelTask(t.id, tr("在首页取消任务", "Canceled task from Home"));
          }
          showToast(tr("任务已取消", "Task canceled"));
        }
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const id = btn.getAttribute("data-cancel-task");
      const state = btn.getAttribute("data-cancel-task-state") || "";
      const confirmMsg =
        state === "submitted"
          ? tr("确认取消这个排队中的任务吗？取消后不会再派给对方执行。", "Cancel this queued task? It will not be dispatched to the agent.")
          : state === "working"
            ? tr("确认取消这个正在处理的任务吗？", "Cancel this running task?")
            : tr("确认取消这个等待回复的任务吗？", "Cancel this task awaiting reply?");
      if (!confirm(confirmMsg)) return;
      void runHomeLockedTaskAction(container, `cancel:${id}`, async () => {
        await api.cancelTask(id, tr("在首页取消任务", "Canceled task from Home"));
        homeReplyDrafts.delete(id);
        homeReplyPendingFiles.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast(tr("任务已取消", "Task canceled"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const id = btn.getAttribute("data-retry-task");
      void runHomeLockedTaskAction(container, `retry:${id}`, async () => {
        let res;
        try {
          res = await api.retryTask(id);
        } catch (firstErr) {
          if (firstErr?.code !== "replay_confirmation_required") throw firstErr;
          const ok = confirm(
            tr(
              "连接中断，原任务可能已执行。系统无法保证外部操作仅执行一次。\n\n请先核对目标结果，再确认是否重新发起新一轮任务？",
              "Connection was interrupted and the original task may have already executed. External exactly-once execution is not guaranteed.\n\nHave you verified the result and want to start a new retry round?"
            )
          );
          if (!ok) return;
          res = await api.retryTask(id, { confirm_replay: true });
        }
        extraFailedTasks = extraFailedTasks.filter((t) => t.id !== id);
        const dropped = Number(res?.dropped_attachments || 0);
        showToast(
          dropped > 0
            ? isEn()
              ? `Task retried (${dropped} expired temporary ${dropped === 1 ? "attachment" : "attachments"} omitted)`
              : `已重新发起任务（${dropped} 个临时附件已过期未携带）`
            : tr("已重新发起任务", "Task retried")
        );
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-resolve-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const id = btn.getAttribute("data-resolve-task");
      void runHomeLockedTaskAction(container, `resolve:${id}`, async () => {
        await api.resolveTask(id);
        extraFailedTasks = extraFailedTasks.filter((t) => t.id !== id);
        showToast(tr("已标为已知晓", "Marked as acknowledged"));
        await refreshFn?.();
      }, refreshFn);
    });
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}
