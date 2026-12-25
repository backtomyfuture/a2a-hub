// 首页单列视图（PR 3/4 与 PR 7 首次引导）。
// 取消四格统计卡、右栏、场景模板快捷条与重复离线异常条；
// 顶部一句话总览 + 按需待办（按协作去重、保留独立审批与附件回复）+ 进行中（≤3）+ 最近完成（≤5）+ 自动化一行。

import { getReliableWorkflowStepTotal, redactSensitiveDisplayText, resolveTaskFailureInfo } from "../thread-view-model.js";
import { api } from "../api.js";
import { resetAddModalState } from "../components/add-modal.js";
import { resetDispatchModalState } from "../components/dispatch-modal.js";
import { bindTaskReplyFiles } from "../components/file-upload-list.js";
import { renderTaskAuthControls, renderTaskReplyForm } from "../components/task-actions.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "../components/workflow-actions.js";
import {
  DEFAULT_TEST_PROMPT,
  buildHomeViewModel,
  formatHomeProgressText,
  getTaskActionRequestId,
} from "../home-view-model.js";
import { normalizeScheduleFilter } from "./schedules.js";
import { agentAvatar, agentStatusOf, uiIcon } from "../icons.js";
import { renderMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  actorDisplayName,
  agentDisplayName,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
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

const homeReplyPendingFiles = new Map(); // taskId -> File[]
const homeReplyDrafts = new Map(); // taskId -> string
const homeAuthNoteDrafts = new Map(); // taskId -> string
const homeInFlightKeys = new Set(); // actionKey，跨重渲染防双击
const homeOnboardingDraft = { targetId: "", prompt: DEFAULT_TEST_PROMPT, touched: false };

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
  homeOnboardingDraft.prompt = DEFAULT_TEST_PROMPT;
  homeOnboardingDraft.touched = false;
  resetHomePagingCache();
  lastHomeScrollY = 0;
  onboardingSending = false;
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
    showToast("连接已中断，恢复后再加载更多待办", true);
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
      showToast("没有更多待办记录，正在核对最新状态");
      extraPagingState[nextTarget.cursorKey] = null;
      await refreshFn?.();
    }
  } catch (err) {
    if (reqGen === extraPagingState.gen && store.pollConnected) {
      showToast(err?.message || "加载更多待办失败", true);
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
  if (promptEl && typeof promptEl.value === "string") {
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
  container.querySelectorAll(
    "[data-decide-approve], [data-decide-deny], [data-quick-reply-task], [data-reply-form] button[type=\"submit\"], [data-wf-confirm], [data-wf-send-back], [data-wf-retry], [data-wf-skip], [data-retry-task], [data-resolve-task], [data-cancel-task], [data-home-cancel-thread]"
  ).forEach((btn) => {
    const tid =
      btn.getAttribute("data-decide-approve") ||
      btn.getAttribute("data-decide-deny") ||
      btn.getAttribute("data-quick-reply-task") ||
      btn.getAttribute("data-retry-task") ||
      btn.getAttribute("data-resolve-task") ||
      btn.getAttribute("data-cancel-task") ||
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
    const shouldDisable = Boolean(disconnected || busy);
    btn.disabled = shouldDisable;
    if (disconnected && !btn.getAttribute("data-orig-title")) {
      btn.setAttribute("data-orig-title", btn.getAttribute("title") || "");
      btn.setAttribute("title", "连接已中断，恢复并核对最新状态后再操作");
    } else if (!disconnected && btn.getAttribute("data-orig-title") !== null) {
      const orig = btn.getAttribute("data-orig-title");
      if (orig) btn.setAttribute("title", orig);
      else btn.removeAttribute?.("title");
      btn.removeAttribute?.("data-orig-title");
    }
  });
  const loadMoreBtn = container.querySelector?.("#home-load-more-pending");
  if (loadMoreBtn) loadMoreBtn.disabled = Boolean(disconnected || extraPagingState.loading);
  const onboardingSendBtn = container.querySelector?.("#home-onboarding-send");
  if (onboardingSendBtn) onboardingSendBtn.disabled = Boolean(disconnected || onboardingSending);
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
      ${syncStatus.isDisconnected ? `<button type="button" class="btn btn-ghost btn-sm" id="home-retry-sync">重新核对</button>` : ""}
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
      ${syncStatus.syncClock && !syncStatus.isDisconnected ? `<span class="hm-headline-meta">更新于 ${escapeHtml(syncStatus.syncClock)}</span>` : ""}
    </header>
  `;
}

function renderOnboardingSection(onboarding, agentMap) {
  if (!onboarding.show) return "";
  const skipBtn = onboarding.canSkip
    ? `<button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-skip">跳过引导</button>`
    : "";

  if (onboarding.phase === "connect_first") {
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="fresh" data-onboarding-phase="connect_first">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">下一步：接入第一个助手或电脑</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-skip">跳过引导</button>
        </div>
        <p class="hm-onboarding-desc">连接一个云端助手或挂载本机电脑后，就可以发出一条无副作用的测试任务确认链路畅通。</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-add">${uiIcon("plus", 14)} 接入第一个助手或电脑</button>
        </div>
      </section>
    `;
  }

  if (onboarding.phase === "finish_connect") {
    const desc =
      onboarding.reason === "all_paused"
        ? "已添加的助手或电脑当前处于暂停状态。开启后即可接收任务。"
        : onboarding.reason === "config_blocked"
          ? "已添加的助手存在配置异常或限制，暂无法接单。先前往检查修复。"
          : "已登记助手或电脑，但还没有连通。先完成连接后再发送测试任务。";
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="connecting" data-onboarding-phase="finish_connect">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">下一步：${onboarding.reason === "all_paused" ? "开启已添加的助手" : onboarding.reason === "config_blocked" ? "修复助手连接配置" : "继续完成连接"}</h2>
          ${skipBtn}
        </div>
        <p class="hm-onboarding-desc">${escapeHtml(desc)}</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-connect">查看连接状态 ${uiIcon("arrow-right", 13)}</button>
          <button type="button" class="btn btn-secondary" id="home-onboarding-add">继续接入其他助手</button>
        </div>
      </section>
    `;
  }

  if (onboarding.phase === "waiting_result") {
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="waiting" data-onboarding-phase="waiting_result">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">正在等待第一条有效回执</h2>
          ${skipBtn}
        </div>
        <p class="hm-onboarding-desc">任务已经发出，收到有效结果后引导会自动结束。</p>
        <div class="hm-onboarding-actions">
          ${onboarding.waitingContextId ? `<button type="button" class="btn btn-primary" data-view-thread="${escapeHtml(onboarding.waitingContextId)}">查看进展 ${uiIcon("arrow-right", 13)}</button>` : ""}
        </div>
      </section>
    `;
  }

  // phase === "send_test"
  if (onboarding.scriptOnly) {
    return `
      <section class="hm-onboarding" id="home-onboarding" data-onboarding="script-only" data-onboarding-phase="send_test">
        <div class="hm-onboarding-head">
          <h2 class="hm-onboarding-title">当前只有固定脚本可用</h2>
          ${skipBtn}
        </div>
        <p class="hm-onboarding-desc">固定脚本只接受结构化参数，不能直接发送自由文本测试消息。你可以打开发起弹窗按参数试跑，或再接入一位 AI 助手。</p>
        <div class="hm-onboarding-actions">
          <button type="button" class="btn btn-primary" id="home-onboarding-dispatch">打开发起弹窗</button>
          <button type="button" class="btn btn-secondary" id="home-onboarding-add">接入 AI 助手</button>
        </div>
      </section>
    `;
  }

  const eligibleIds = new Set(onboarding.eligibleAiAgents.map((a) => a.id));
  const selectedTarget =
    homeOnboardingDraft.targetId && eligibleIds.has(homeOnboardingDraft.targetId)
      ? homeOnboardingDraft.targetId
      : onboarding.defaultTargetId;
  const offlineLeaderNote =
    onboarding.hasLeader && onboarding.onlineLeaderCount === 0
      ? "当前总管不在线，你可以先直接发给下方其他可用助手。"
      : "";
  const emptyPrevNote = onboarding.hadEmptyLastAttempt
    ? "上一条任务未返回有效结果，可以调整内容后再试一次，或跳过引导。"
    : "";

  return `
    <section class="hm-onboarding" id="home-onboarding" data-onboarding="ready" data-onboarding-phase="send_test">
      <div class="hm-onboarding-head">
        <h2 class="hm-onboarding-title">下一步：发送一条测试任务验证连通</h2>
        ${skipBtn}
      </div>
      <p class="hm-onboarding-desc">这是一条无外部副作用的简单文本请求，确认后才会发出。${emptyPrevNote ? ` ${escapeHtml(emptyPrevNote)}` : ""}${offlineLeaderNote ? ` ${escapeHtml(offlineLeaderNote)}` : ""}</p>
      <form class="hm-onboarding-form" id="home-onboarding-form">
        <div class="hm-onboarding-field">
          <label for="home-onboarding-target">发送给</label>
          <select id="home-onboarding-target" name="target" required>
            <option value="">${onboarding.eligibleAiAgents.length > 1 && !selectedTarget ? "请选择一位助手..." : "请选择助手"}</option>
            ${onboarding.eligibleAiAgents
              .map((ag) => {
                const fullAg = agentMap.get(ag.id) || ag;
                const roleTag = fullAg.role === "leader" ? "（总管）" : "";
                return `<option value="${escapeHtml(ag.id)}" ${ag.id === selectedTarget ? "selected" : ""}>${escapeHtml(agentDisplayName(fullAg, ag.id))}${roleTag}</option>`;
              })
              .join("")}
          </select>
        </div>
        <div class="hm-onboarding-field">
          <label for="home-onboarding-prompt">测试消息（可编辑）</label>
          <textarea id="home-onboarding-prompt" name="prompt" rows="2">${escapeHtml(homeOnboardingDraft.prompt)}</textarea>
        </div>
        <div class="hm-onboarding-foot">
          <span class="hm-onboarding-note">将直接发送给所选助手，不会开启自主分派，也不附加本地文件。</span>
          <div class="hm-onboarding-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="home-onboarding-dispatch">完整发起选项</button>
            <button type="submit" class="btn btn-primary btn-sm" id="home-onboarding-send" ${onboardingSending || !store.pollConnected ? "disabled" : ""}>${onboardingSending ? "发送中..." : "发送测试任务"}</button>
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
  const promptText = lastAuth?.body || task.title || "请求高危操作审批";
  const reqId = getTaskActionRequestId(task);
  const promptHtml = renderMarkdown(promptText) || escapeHtml(promptText);

  return `
    <div class="hm-todo-item is-auth" data-todo-task-id="${escapeHtml(task.id)}" data-auth-request-id="${escapeHtml(reqId)}">
      <div class="hm-todo-item-head">
        ${agentAvatar(ag || { id: task.to_agent_id }, { size: "sm", status: ag ? agentStatusOf(ag) : "" })}
        <span class="pill ${stateTone(task.state)}">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(task.title || "待审批请求")}</strong>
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
  const promptText = lastQ?.body || task.title || "等待你补充信息";
  const reqId = getTaskActionRequestId(task);
  const promptHtml = renderMarkdown(promptText) || escapeHtml(promptText);

  return `
    <div class="hm-todo-item is-input" data-todo-task-id="${escapeHtml(task.id)}" data-input-request-id="${escapeHtml(reqId)}">
      <div class="hm-todo-item-head">
        ${agentAvatar(ag || { id: task.to_agent_id }, { size: "sm", status: ag ? agentStatusOf(ag) : "" })}
        <span class="pill ${stateTone(task.state)}">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(task.title || "待回复提问")}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)} · ${escapeHtml(formatRelativeTime(task.updated_at))}</span>
      </div>
      <div class="hm-todo-body md-content">${promptHtml}</div>
      ${renderAttachmentsBar(task.attachments || [])}
      ${renderTaskReplyForm(task, {
        filesMap: homeReplyPendingFiles,
        showCancel: true,
        placeholder: "输入补充说明并继续执行...",
        submitHtml: `${uiIcon("send", 12)} 发送回复`,
      })}
    </div>
  `;
}

function renderTodoWorkflowItem(run, agentMap, controllerMap) {
  const isErr = run.status === "paused_error";
  const stepIdx = Number(run.current_step_index ?? 0);
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const total = getReliableWorkflowStepTotal(run);
  const step = steps[stepIdx] || {};
  const stepState = run.step_states?.[stepIdx] || {};
  const stepTitle = step.name || stepState.name || "当前步骤";
  const stepTasks = Array.isArray(run.step_tasks) ? run.step_tasks : [];

  const previewParts = [];
  const allAtts = [];
  for (const stTask of stepTasks) {
    const label = actorDisplayName(stTask.to_agent_id, agentMap, controllerMap);
    if (stTask.state === "completed") {
      const txt = stTask.receipt?.text || stTask.receipt?.summary || "";
      if (txt) previewParts.push(stepTasks.length > 1 ? `**${label}**：\n${txt}` : txt);
    } else if (stTask.error_message || stTask.state === "failed") {
      previewParts.push(`**${label}** 失败：${resolveTaskFailureInfo(stTask)?.summary || redactSensitiveDisplayText(stTask.error_message)}`);
    }
    for (const att of stTask.receipt?.attachments || stTask.attachments || []) {
      allAtts.push(att);
    }
  }
  const bodyText = previewParts.join("\n\n") || redactSensitiveDisplayText(run.error_message || "") || stepState.summary || `${stepTitle}${isErr ? "执行受阻" : "已完成，等你确认"}`;
  const bodyHtml = renderMarkdown(bodyText.slice(0, 2400)) || escapeHtml(bodyText);

  return `
    <div class="hm-todo-item ${isErr ? "is-err" : "is-confirm"}" data-todo-run-id="${escapeHtml(run.id)}">
      <div class="hm-todo-item-head">
        <span class="pill ${workflowStatusTone(run.status)}">${escapeHtml(workflowStatusLabel(run.status))}</span>
        <strong class="hm-todo-item-title truncate">${total && stepIdx < total ? `第 ${stepIdx + 1}/${total} 步` : ""}「${escapeHtml(stepTitle)}」</strong>
        <span class="hm-todo-item-meta">${isErr ? "流程受阻" : "等你确认"} · ${escapeHtml(formatRelativeTime(run.updated_at))}</span>
      </div>
      <div class="hm-todo-body md-content">${bodyHtml}</div>
      ${renderAttachmentsBar(allAtts)}
      ${renderWorkflowActionControls(run, { prefix: "wf" })}
    </div>
  `;
}

function renderTodoFailedItem(task, agentMap) {
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const failure = resolveTaskFailureInfo(task, { agent: ag });
  const reason = failure?.summary || "未收到明确失败原因";
  return `
    <div class="hm-todo-item is-err" data-todo-task-id="${escapeHtml(task.id)}">
      <div class="hm-todo-item-head">
        <span class="pill pill-danger">${escapeHtml(stateLabel(task.state))}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(task.title || task.id)}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)} · ${escapeHtml(formatRelativeTime(task.updated_at))}</span>
      </div>
      <div class="hm-todo-reason">${escapeHtml(reason)}</div>
      <div class="hm-todo-actions-row">
        ${task.state === "rejected" || failure?.canDirectRetry === false
          ? `<span class="muted">${escapeHtml(failure.suggestion)}</span>`
          : `<button type="button" class="btn btn-secondary btn-sm" data-retry-task="${escapeHtml(task.id)}">${uiIcon("retry", 12)} 重试</button>`}
        <button type="button" class="btn btn-ghost btn-sm" data-resolve-task="${escapeHtml(task.id)}">${uiIcon("check", 12)} 已知晓</button>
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
        <span class="pill pill-warning">${task.state === "working" ? "执行受阻" : "排队受阻"}</span>
        <strong class="hm-todo-item-title truncate">${escapeHtml(task.title || task.id)}</strong>
        <span class="hm-todo-item-meta">${escapeHtml(agentLabel)}</span>
      </div>
      <div class="hm-todo-reason">${escapeHtml(task._blocking_reason || "当前目标暂时无法执行")}</div>
      <div class="hm-todo-actions-row">
        <button type="button" class="btn btn-secondary btn-sm" data-focus-agent="${escapeHtml(task.to_agent_id)}">检查助手</button>
        <button type="button" class="btn btn-danger btn-sm" data-cancel-task="${escapeHtml(task.id)}" data-cancel-task-state="${escapeHtml(task.state || "")}">取消任务</button>
      </div>
    </div>
  `;
}

function renderTodoGroup(group, agentMap, controllerMap) {
  if (group.kind === "schedule") {
    const sch = group.schedule;
    const schKey = `${sch.agent_id}:::${sch.id}`;
    const isMissed = sch.health === "missed";
    const overMin = Math.max(1, Math.round(Number(sch.overdue_ms || 0) / 60_000));
    const reason = isMissed
      ? `本轮超时 ${overMin} 分钟未上报${sch.driver === "edge" ? "（助手自管）" : ""}，可能从未生成本轮任务`
      : sch.health === "attention"
        ? "有一项关联运行正在等待处理"
        : redactSensitiveDisplayText(sch.last_run?.error_message || "最近一次运行失败").slice(0, 200);
    return `
      <article class="hm-todo-group is-schedule" data-todo-group="${escapeHtml(group.key)}" data-todo-kind="schedule">
        <div class="hm-todo-group-head">
          <div class="hm-todo-group-title-row">
            <span class="pill ${isMissed || sch.health === "failing" ? "pill-danger" : "pill-warning"}">${escapeHtml(isMissed ? "漏报" : group.metaLabel)}</span>
            <strong class="hm-todo-group-title truncate">${escapeHtml(group.title)}</strong>
            ${sch.driver === "edge" ? `<span class="hm-tag">助手自管</span>` : ""}
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-open-schedule="${escapeHtml(schKey)}">查看自动化 ${uiIcon("arrow-right", 12)}</button>
        </div>
        <div class="hm-todo-reason">${escapeHtml(reason)}</div>
      </article>
    `;
  }

  const headPillText = group.isMultiDecision ? `1 件事 · ${group.metaLabel}` : group.metaLabel;
  const linkedSchLinks = (group.linkedSchedules || [])
    .map(
      (sch) =>
        `<button type="button" class="hm-inline-link" data-open-schedule="${escapeHtml(`${sch.agent_id}:::${sch.id}`)}">关联自动化：${escapeHtml(sch.name)}</button>`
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
          ${group.activeSubtaskCount > 0 ? `<span class="hm-tag">另有 ${group.activeSubtaskCount} 项子任务执行中</span>` : ""}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-view-thread="${escapeHtml(group.contextId)}">查看详情 ${uiIcon("arrow-right", 12)}</button>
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
        <h2 class="hm-section-title">待你处理 <span class="hm-section-count">${escapeHtml(todoSummary.badgeText || String(todoGroups.length))}</span></h2>
      </div>
      <div class="hm-todo-list">
        ${todoGroups.map((g) => renderTodoGroup(g, agentMap, controllerMap)).join("")}
      </div>
      ${
        todoSummary.hasMoreToLoad
          ? `<button type="button" class="hm-load-more" id="home-load-more-pending" ${extraPagingState.loading || !vm.syncStatus.pollConnected ? "disabled" : ""}>${
              extraPagingState.loading ? "正在加载更多待办..." : `继续加载更多待办（还有 ${remainingCount} 项）`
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
  const actorNames = (item.visibleAgents || []).map((a) => a.name).filter(Boolean).join("、");
  const extraSuffix = item.extraAgentCount > 0 ? ` 等 ${item.visibleAgents.length + item.extraAgentCount} 位` : "";
  const execPart = actorNames ? `${actorNames}${extraSuffix}` : "";
  const fromPart = item.from_node && item.from_node !== "owner" && item.fromName ? `来自 ${item.fromName}` : "";
  return [primaryText, execPart, fromPart].filter(Boolean).join(" · ");
}

function renderProgressSection(inProgress, state, agentMap) {
  if (!inProgress.visibleItems.length) return "";
  const activeTasks = Array.isArray(state.active_tasks) ? state.active_tasks : (state.tasks || []);
  return `
    <section class="hm-section" id="home-progress-section">
      <div class="hm-section-head">
        <h2 class="hm-section-title">正在进行</h2>
        ${
          inProgress.hasOverflow
            ? `<button type="button" class="btn btn-ghost btn-sm" data-goto-threads="active">${
                inProgress.totalIsExact
                  ? `查看全部 ${inProgress.totalCount} 件事`
                  : "查看更多进行中"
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
                  title="${escapeHtml(item.cancelTitle || "取消任务")}"
                  aria-label="${escapeHtml(`${item.cancelLabel || "取消"}：${item.title || item.context_id}`)}"
                >${escapeHtml(item.cancelLabel || "取消")}</button>`
              : "";
            return `
              <div class="hm-row-item">
                <button type="button" class="hm-row" data-view-thread="${escapeHtml(item.context_id)}">
                  ${agentAvatar(ag || { id: firstAgId }, { size: "sm" })}
                  <span class="hm-row-main">
                    <span class="hm-row-title-line">
                      <span class="hm-row-title truncate">${escapeHtml(item.title)}</span>
                      ${schemaErr ? `<span class="pill pill-danger" title="${escapeHtml(redactSensitiveDisplayText(schemaErr))}">结果格式不符合要求</span>` : ""}
                    </span>
                    <span class="hm-row-sub truncate">${escapeHtml(subline)}</span>
                  </span>
                  <span class="hm-row-meta">
                    <span class="status-dot is-run"></span>
                    <span>${escapeHtml(formatRelativeTime(item.updated_at))}</span>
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
        <h2 class="hm-section-title">最近完成</h2>
        <button type="button" class="btn btn-ghost btn-sm" id="home-goto-threads" data-goto-threads="all">全部记录 ${uiIcon("arrow-right", 12)}</button>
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
                          <span class="pill pill-warning">空回执</span>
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
      <button type="button" class="btn btn-ghost btn-sm" ${openAttr}>查看自动化 ${uiIcon("arrow-right", 12)}</button>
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
    extraPendingActions,
    extraPendingConfirms,
    extraFailedTasks,
    agentMap,
    controllerMap,
  });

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
    showToast("连接已中断，恢复并核对最新状态后再操作", true);
    return;
  }
  homeInFlightKeys.add(lockKey);
  applyActionDisabledState(container, { pollConnected: store.pollConnected });
  try {
    await fn();
  } catch (err) {
    if (isStaleOrConflictError(err)) {
      const idx = lockKey.indexOf(":");
      const taskId = idx >= 0 ? lockKey.slice(idx + 1) : "";
      if (taskId) {
        extraPendingActions = extraPendingActions.filter((t) => t.id !== taskId);
        extraFailedTasks = extraFailedTasks.filter((t) => t.id !== taskId);
      }
      showToast("这项待办已被处理或已过期，已为你刷新最新状态", true);
      await reloadFn?.().catch(() => {});
    } else {
      showToast(err?.message || "操作失败", true);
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
      showToast("已重新核对最新状态");
    } catch (err) {
      showToast(err?.message || "暂时无法连接中台", true);
    }
  });

  container.querySelector("#home-load-more-pending")?.addEventListener("click", () => {
    void loadMorePending(refreshFn);
  });

  // 引导交互
  container.querySelector("#home-onboarding-skip")?.addEventListener("click", () => {
    writeOnboardingSkipped(true);
    setState({});
  });
  container.querySelector("#home-onboarding-add")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    resetAddModalState("agent");
    setState({ showAddModal: "agent", showDispatchModal: false, showSettingsDrawer: false });
  });
  container.querySelector("#home-onboarding-connect")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    setState({ activeTab: "agents", agentFilter: "all", agentSearch: "" });
  });
  container.querySelector("#home-onboarding-dispatch")?.addEventListener("click", () => {
    saveHomeScrollPosition();
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      showAddModal: null,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: [],
      dispatchContextId: "",
      dispatchGoalPrefill: "",
    });
  });
  container.querySelector("#home-onboarding-target")?.addEventListener("change", (e) => {
    homeOnboardingDraft.targetId = String(e.target?.value || "");
  });
  container.querySelector("#home-onboarding-prompt")?.addEventListener("input", (e) => {
    homeOnboardingDraft.prompt = String(e.target?.value || "");
    homeOnboardingDraft.touched = true;
  });
  container.querySelector("#home-onboarding-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (onboardingSending) return;
    if (!store.pollConnected) {
      showToast("连接已中断，恢复后再发送测试任务", true);
      return;
    }
    const targetEl = container.querySelector("#home-onboarding-target");
    const promptEl = container.querySelector("#home-onboarding-prompt");
    const targetId = String(targetEl?.value || homeOnboardingDraft.targetId || vm.onboarding.defaultTargetId || "").trim();
    const prompt = String(promptEl?.value ?? homeOnboardingDraft.prompt ?? "").trim();
    if (!targetId) {
      showToast("请先选择一位要发送的助手", true);
      targetEl?.focus?.();
      return;
    }
    if (!prompt) {
      showToast("请输入测试消息", true);
      promptEl?.focus?.();
      return;
    }
    onboardingSending = true;
    const sendBtn = container.querySelector("#home-onboarding-send");
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = "发送中...";
    }
    try {
      await api.dispatchTask({
        to: targetId,
        title: "连接测试",
        input_text: prompt,
      });
      homeOnboardingDraft.prompt = DEFAULT_TEST_PROMPT;
      homeOnboardingDraft.touched = false;
      showToast("已发出测试任务，等待首条回执");
      await refreshFn?.();
    } catch (err) {
      showToast(err?.message || "发送测试任务失败", true);
    } finally {
      onboardingSending = false;
      if (sendBtn) {
        sendBtn.disabled = !store.pollConnected;
        sendBtn.textContent = "发送测试任务";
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

  // 多步流程操作（已有 runLockedAction 防双击与草稿缓存）
  bindWorkflowActionEvents(container, { prefix: "wf", reloadFn: refreshFn, cancelSource: "在首页" });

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
        showToast("已签名批准执行");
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
      const note = String(scope.querySelector?.(`[data-auth-note="${CSS.escape(id)}"]`)?.value ?? homeAuthNoteDrafts.get(id) ?? "") || "拒绝执行";
      void runHomeLockedTaskAction(container, `auth:${id}`, async () => {
        await api.decideApproval(id, "deny", note, requestId);
        homeAuthNoteDrafts.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast("已拒绝该任务");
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
        showToast("已提交快捷回复");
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
        showToast("请输入补充说明或附加文件", true);
        return;
      }
      void runHomeLockedTaskAction(container, `reply:${id}`, async () => {
        const uploaded = files.length ? await uploadFilesToAttachments(files, { taskId: id }) : [];
        await api.replyTask(id, text, uploaded, requestId);
        homeReplyDrafts.delete(id);
        homeReplyPendingFiles.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast("回复已发送，任务继续执行");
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
          ? "确认停止负责人协作并取消全部在途任务吗？"
          : kind === "workflow"
            ? "确认终止这项协作流程吗？"
            : phase === "queued"
              ? "确认取消这个排队中的任务吗？取消后不会再派给对方执行。"
              : "确认取消这项进行中的任务吗？";
      if (!confirm(confirmMsg)) return;
      void runHomeLockedTaskAction(container, `cancel-thread:${cid}`, async () => {
        if (kind === "coordinator") {
          await api.stopCoordinator(cid, {
            ...(coordRootId ? { root_task_id: coordRootId } : {}),
            reason: "在首页手动停止",
          });
          showToast("已停止协作");
        } else if (kind === "workflow" && wfId) {
          await api.cancelWorkflow(wfId, "在首页终止流程");
          showToast("已终止流程");
        } else if (typeof api.cancelThread === "function") {
          await api.cancelThread(cid, "在首页取消任务");
          showToast("任务已取消");
        } else {
          const res = typeof api.getThread === "function" ? await api.getThread(cid) : null;
          const active = (res?.thread?.tasks || []).filter(
            (t) => t && !["completed", "failed", "canceled", "rejected"].includes(t.state)
          );
          for (const t of active) {
            await api.cancelTask(t.id, "在首页取消任务");
          }
          showToast("任务已取消");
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
          ? "确认取消这个排队中的任务吗？取消后不会再派给对方执行。"
          : state === "working"
            ? "确认取消这个正在处理的任务吗？"
            : "确认取消这个等待回复的任务吗？";
      if (!confirm(confirmMsg)) return;
      void runHomeLockedTaskAction(container, `cancel:${id}`, async () => {
        await api.cancelTask(id, "在首页取消任务");
        homeReplyDrafts.delete(id);
        homeReplyPendingFiles.delete(id);
        extraPendingActions = extraPendingActions.filter((t) => t.id !== id);
        showToast("任务已取消");
        await refreshFn?.();
      }, refreshFn);
    });
  });

  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const id = btn.getAttribute("data-retry-task");
      void runHomeLockedTaskAction(container, `retry:${id}`, async () => {
        const res = await api.retryTask(id);
        extraFailedTasks = extraFailedTasks.filter((t) => t.id !== id);
        const dropped = Number(res?.dropped_attachments || 0);
        showToast(dropped > 0 ? `已重新发起任务（${dropped} 个临时附件已过期未携带）` : "已重新发起任务");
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
        showToast("已标为已知晓");
        await refreshFn?.();
      }, refreshFn);
    });
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}
