// 任务记录页主视图：独立摘要历史查询（最近 30~300 整体重取 + 超 300 游标追加）、
// 共享关注候选查询、请求序号防乱序、SSE 合并刷新与滚动/草稿/展开保稳。

import { api } from "../api.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { bindTaskActionEvents } from "../components/task-action-events.js";
import { renderThreadListBody, renderThreadListSidebar } from "../components/thread-list.js";
import { renderThreadDetailView } from "../components/thread-process.js";
import { bindWorkflowActionEvents, updateWorkflowActionDisabledState } from "../components/workflow-actions.js";
import {
  renderWorkspaceFieldContent,
  resolveWorkspaceFieldPolicy,
  validateWorkspacePolicyValue,
} from "../components/workspace-picker.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { registerUiModule, setState, store } from "../state.js";
import {
  buildThreadListModel,
  buildThreadViewModel,
  classifyProcessActivity,
  evaluateReceiptQualityVM,
  stripProtocolNoise,
} from "../thread-view-model.js";
import {
  agentDisplayName,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  copyText,
  escapeHtml,
  formatClockTime,
  formatDateTime,
  formatRelativeTime,
  isLoopbackHostname,
  parseSafeHttpUrl,
  showToast,
} from "../utils.js";

const THREAD_WINDOW_STEP = 30;
const THREAD_WINDOW_MAX = 300;
const ATTENTION_BATCH_SIZE = 1000;
const DETAIL_BASE_LIMIT = 1000;
const DETAIL_OLDER_STEP = 100;
const LATEST_SCROLL_THRESHOLD_PX = 48;
const MAX_SEARCH_AUTO_PAGES = 5;
const NODE_ACTIVITY_PAGE_LIMIT = 100;
const NODE_ACTIVITY_MAX_PAGES = 50;
const CHAIN_ACTIVITY_PREFETCH_LIMIT = 100;

function createAllListState() {
  return {
    windowSize: THREAD_WINDOW_STEP,
    windowItems: [],
    windowNextCursor: null,
    olderItems: [],
    olderNextCursor: null,
    loaded: false,
    loading: false,
    loadingMore: false,
    error: "",
    hasNewUpdates: false,
    stale: false,
    dirtyDuringLoad: false,
  };
}

function createAttentionListState() {
  return {
    items: [],
    nextCursor: null,
    hasMore: false,
    extraPagesLoaded: 0,
    loaded: false,
    loading: false,
    loadingMore: false,
    error: "",
    hasNewUpdates: false,
    stale: false,
    dirtyDuringLoad: false,
  };
}

let allListState = createAllListState();
let attentionListState = createAttentionListState();
// 模块级单调递增序号：切换登录/重置视图时绝不归零，防止注销前在途旧响应与新会话请求重号。
let allReqSeq = 0;
let allWindowGen = 0;
let attnReqSeq = 0;
let sidebarScrollByView = { all: 0, active: 0, pending: 0, abnormal: 0 };
let lastRenderedFilter = "all";
let lastDetailContextId = "";
let activeContainerRef = null;
let activeRefreshFn = null;
let liveRefreshTimer = null;
let pendingLiveAllRefresh = false;
let pendingLiveAttentionRefresh = false;

let detailReqSeq = 0;
let detailTargetCount = DETAIL_BASE_LIMIT;
let detailPrevTargetCount = DETAIL_BASE_LIMIT;
let detailLastTotalTasks = 0;
let detailLoading = false;
let detailPassLoopExited = false;
let detailDirtyDuringLoad = false;
let detailDirtyPreserveError = true;
let detailDirtyLoadOlder = false;
let detailInFlightPromise = null;
let loadingContextId = "";
let wasInactiveOnThreads = false;
let detailErrorState = { contextId: "", message: "" };
let searchTimer = null;
let searchReqSeq = 0;
let isSearchComposing = false;
let backendSearchState = { query: "", loading: false, error: "", results: null };
let openMenuContextId = "";
let openRelayContextId = "";
let openRelayTaskId = "";
const replyPendingFiles = new Map(); // taskId -> File[]（提交时统一上传）
const replyDrafts = new Map(); // taskId -> reply input draft
const steerDrafts = new Map(); // rootTaskId -> steer input draft
const continueDrafts = new Map(); // rootTaskId -> continue textarea draft
const openCoordContinueRoots = new Set();
const relayDrafts = new Map(); // contextId -> { taskId, contextId, instruction, toIds: string[], workspace: string }
const threadActivitiesCache = new Map(); // rootTaskId -> { items, loading, loadedAt, error, truncated }
const visibleTimelineIds = new Set();
const nodeActivitiesCache = new Map(); // taskId -> { items, afterId, hasMore, loading, loadingMore, loaded, partial, error, stale, contextId, reqSeq }
let nodeActReqSeq = 0;
const searchPageExhausted = new Set(); // `${contextId}:${taskId}`
const searchPageAttempts = new Map(); // `${contextId}:${taskId}` -> number

function normalizeThreadFilter(raw) {
  const f = String(raw || "").trim().toLowerCase();
  if (f === "failed" || f === "abnormal") return "abnormal";
  if (f === "active") return "active";
  if (f === "pending") return "pending";
  return "all";
}

function mergeThreadsUnique(primary = [], secondary = []) {
  const out = [];
  const seen = new Set();
  for (const th of [...primary, ...secondary]) {
    if (!th || !th.context_id) continue;
    const cid = String(th.context_id);
    if (seen.has(cid)) continue;
    seen.add(cid);
    out.push(th);
  }
  return out;
}

function getAllDisplayedThreads() {
  return mergeThreadsUnique(allListState.windowItems, allListState.olderItems);
}

function getAllHasMore() {
  if (!allListState.loaded) return false;
  if (allListState.olderItems.length > 0 || allListState.olderNextCursor !== null) {
    return Boolean(allListState.olderNextCursor);
  }
  return Boolean(allListState.windowNextCursor);
}

function isInLatestZone(filter = normalizeThreadFilter(store.threadFilter)) {
  const norm = normalizeThreadFilter(filter);
  const canReadLiveScroll =
    store.activeTab === "threads" &&
    lastRenderedFilter === norm &&
    Boolean(activeContainerRef?.querySelector?.("[data-thread-list-scroll]"));
  const scrollEl = canReadLiveScroll ? activeContainerRef.querySelector("[data-thread-list-scroll]") : null;
  const curScroll = typeof scrollEl?.scrollTop === "number"
    ? scrollEl.scrollTop
    : (sidebarScrollByView[norm] || 0);
  if (curScroll > LATEST_SCROLL_THRESHOLD_PX) return false;
  if (norm === "all") return allListState.olderItems.length === 0;
  return attentionListState.extraPagesLoaded === 0;
}

function setUpdatesBannerVisible(visible) {
  const banner = activeContainerRef?.querySelector?.("[data-thread-updates-banner]");
  if (banner) banner.classList?.toggle?.("hidden", !visible);
}

function resetDetailLoadState({ bumpSeq = false } = {}) {
  if (bumpSeq) detailReqSeq += 1;
  detailTargetCount = DETAIL_BASE_LIMIT;
  detailPrevTargetCount = DETAIL_BASE_LIMIT;
  detailLastTotalTasks = 0;
  detailLoading = false;
  detailPassLoopExited = false;
  detailDirtyDuringLoad = false;
  detailDirtyPreserveError = true;
  detailDirtyLoadOlder = false;
  detailInFlightPromise = null;
  loadingContextId = "";
}

function evictDeletedContext(cid) {
  const id = String(cid || "").trim();
  if (!id) return;
  allListState.windowItems = allListState.windowItems.filter((t) => t?.context_id !== id);
  allListState.olderItems = allListState.olderItems.filter((t) => t?.context_id !== id);
  attentionListState.items = attentionListState.items.filter((t) => t?.context_id !== id);
  if (store.selectedThreadId === id || loadingContextId === id) {
    resetDetailLoadState({ bumpSeq: true });
  }
  // 若恰有删除前的列表请求在途，递增序号/窗口代数并标 stale，防止旧响应把已删线程复活
  for (const [tid, entry] of nodeActivitiesCache) {
    if (entry?.contextId === id) {
      nodeActivitiesCache.delete(tid);
    }
  }
  if (allListState.loading || allListState.loadingMore) {
    allReqSeq += 1;
    allWindowGen += 1;
    allListState.loading = false;
    allListState.loadingMore = false;
    allListState.dirtyDuringLoad = false;
    allListState.stale = true;
  }
  if (attentionListState.loading || attentionListState.loadingMore) {
    attnReqSeq += 1;
    attentionListState.loading = false;
    attentionListState.loadingMore = false;
    attentionListState.dirtyDuringLoad = false;
    attentionListState.stale = true;
  }
}

export function resetThreadsViewState() {
  if (liveRefreshTimer) {
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = null;
  }
  pendingLiveAllRefresh = false;
  pendingLiveAttentionRefresh = false;
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  allReqSeq += 1;
  allWindowGen += 1;
  attnReqSeq += 1;
  searchReqSeq += 1;
  resetDetailLoadState({ bumpSeq: true });
  allListState = createAllListState();
  attentionListState = createAttentionListState();
  sidebarScrollByView = { all: 0, active: 0, pending: 0, abnormal: 0 };
  lastRenderedFilter = "all";
  lastDetailContextId = "";
  wasInactiveOnThreads = false;
  activeContainerRef = null;
  activeRefreshFn = null;
  detailErrorState = { contextId: "", message: "" };
  isSearchComposing = false;
  store.threadSearch = "";
  backendSearchState = { query: "", loading: false, error: "", results: null };
  openMenuContextId = "";
  openRelayContextId = "";
  openRelayTaskId = "";
  replyPendingFiles.clear();
  replyDrafts.clear();
  steerDrafts.clear();
  continueDrafts.clear();
  openCoordContinueRoots.clear();
  relayDrafts.clear();
  threadActivitiesCache.clear();
  nodeActReqSeq += 1;
  nodeActivitiesCache.clear();
  visibleTimelineIds.clear();
  searchPageExhausted.clear();
  searchPageAttempts.clear();
}

function scheduleCoalescedRefresh({ refreshAll = false, refreshAttention = false } = {}) {
  if (refreshAll) pendingLiveAllRefresh = true;
  if (refreshAttention) pendingLiveAttentionRefresh = true;
  if (!liveRefreshTimer && (pendingLiveAllRefresh || pendingLiveAttentionRefresh)) {
    liveRefreshTimer = setTimeout(flushCoalescedLiveRefresh, 150);
  }
}

function rerenderIfOnThreads(expectedTab = "") {
  if (store.activeTab !== "threads") return;
  const isAttnTab = normalizeThreadFilter(store.threadFilter) !== "all";
  // 关注池完成加载后，即使停留在「全部」Tab 也需就地刷新顶部角标，避免角标停在「…」或旧值。
  if (expectedTab === "attention" && !isAttnTab) {
    if (activeContainerRef && store.state) {
      const { tabCounts, tabCountsLoaded, tabCountsHasMore, tabCountsError } = buildSidebarRenderContext(store.state);
      syncTabCountsInPlace(activeContainerRef, { tabCounts, tabCountsLoaded, tabCountsHasMore, tabCountsError });
    }
    return;
  }
  if (expectedTab === "all" && isAttnTab) return;
  if (!store.selectedThreadId || !activeContainerRef) {
    setState({});
    return;
  }
  refreshSidebarBodyOnly(activeContainerRef);
}

function settleDirtyAllList() {
  if (!allListState.dirtyDuringLoad) return false;
  allListState.dirtyDuringLoad = false;
  allListState.stale = true;
  if (store.activeTab === "threads" && isInLatestZone("all")) {
    allListState.hasNewUpdates = false;
    scheduleCoalescedRefresh({ refreshAll: true });
  } else {
    allListState.hasNewUpdates = true;
    if (normalizeThreadFilter(store.threadFilter) === "all") setUpdatesBannerVisible(true);
  }
  return true;
}

function settleDirtyAttentionList() {
  if (!attentionListState.dirtyDuringLoad) return false;
  attentionListState.dirtyDuringLoad = false;
  attentionListState.stale = true;
  const filter = normalizeThreadFilter(store.threadFilter);
  if (store.activeTab === "threads" && (filter === "all" || (attentionListState.extraPagesLoaded === 0 && isInLatestZone(filter)))) {
    attentionListState.hasNewUpdates = false;
    scheduleCoalescedRefresh({ refreshAttention: true });
  } else {
    attentionListState.hasNewUpdates = true;
    if (filter !== "all") setUpdatesBannerVisible(true);
  }
  return true;
}

function loadAllWindow(targetSize = allListState.windowSize, { isLoadMore = false, resetOlder = true } = {}) {
  if (typeof api.listThreads !== "function") return Promise.resolve();
  const safeSize = Math.min(THREAD_WINDOW_MAX, Math.max(THREAD_WINDOW_STEP, Math.trunc(Number(targetSize) || THREAD_WINDOW_STEP)));
  const seq = ++allReqSeq;
  allWindowGen += 1;
  allListState.loading = !isLoadMore;
  allListState.loadingMore = Boolean(isLoadMore);
  allListState.error = "";
  allListState.dirtyDuringLoad = false;
  return api
    .listThreads({ summary: true, limit: safeSize })
    .then((res) => {
      if (seq !== allReqSeq) return;
      const items = Array.isArray(res?.threads) ? res.threads : [];
      allListState.windowSize = safeSize;
      allListState.windowItems = items;
      allListState.windowNextCursor = res?.next_cursor || null;
      if (resetOlder) {
        allListState.olderItems = [];
        allListState.olderNextCursor = null;
      }
      allListState.loaded = true;
      allListState.loading = false;
      allListState.loadingMore = false;
      allListState.error = "";
      if (!settleDirtyAllList()) {
        allListState.stale = false;
        allListState.hasNewUpdates = false;
        if (normalizeThreadFilter(store.threadFilter) === "all") setUpdatesBannerVisible(false);
      }
      rerenderIfOnThreads("all");
    })
    .catch((err) => {
      if (seq !== allReqSeq) return;
      allListState.loading = false;
      allListState.loadingMore = false;
      if (allListState.dirtyDuringLoad) {
        allListState.dirtyDuringLoad = false;
        allListState.stale = true;
        allListState.hasNewUpdates = true;
      }
      allListState.error = String(err?.message || tr("加载任务记录失败", "Failed to load task records"));
      rerenderIfOnThreads("all");
    });
}

function loadAllOlderPage() {
  if (typeof api.listThreads !== "function") return Promise.resolve();
  // 整窗刷新在途时不并发追加旧游标页，防止新首页与旧后续页拼接或让 loading 卡死
  if (allListState.loading || allListState.loadingMore) return Promise.resolve();
  const cursor = allListState.olderItems.length > 0 || allListState.olderNextCursor !== null
    ? allListState.olderNextCursor
    : allListState.windowNextCursor;
  if (!cursor) return Promise.resolve();
  const seq = ++allReqSeq;
  const winGen = allWindowGen;
  allListState.loadingMore = true;
  allListState.error = "";
  rerenderIfOnThreads("all");
  return api
    .listThreads({ summary: true, limit: THREAD_WINDOW_STEP, cursor })
    .then((res) => {
      if (seq !== allReqSeq || winGen !== allWindowGen) return;
      const incoming = Array.isArray(res?.threads) ? res.threads : [];
      const existingIds = new Set(getAllDisplayedThreads().map((t) => t.context_id));
      const appended = incoming.filter((t) => t?.context_id && !existingIds.has(t.context_id));
      allListState.olderItems = [...allListState.olderItems, ...appended];
      allListState.olderNextCursor = res?.next_cursor || null;
      allListState.loadingMore = false;
      allListState.error = "";
      settleDirtyAllList();
      rerenderIfOnThreads("all");
    })
    .catch((err) => {
      if (seq !== allReqSeq || winGen !== allWindowGen) return;
      allListState.loadingMore = false;
      if (allListState.dirtyDuringLoad) {
        allListState.dirtyDuringLoad = false;
        allListState.stale = true;
        allListState.hasNewUpdates = true;
      }
      allListState.error = String(err?.message || tr("加载更早记录失败", "Failed to load earlier records"));
      rerenderIfOnThreads("all");
    });
}

function loadAttentionBatch({ append = false } = {}) {
  if (typeof api.listThreads !== "function") return Promise.resolve();
  if (append && (!attentionListState.nextCursor || attentionListState.loading || attentionListState.loadingMore)) {
    return Promise.resolve();
  }
  const seq = append ? attnReqSeq : ++attnReqSeq;
  if (append) {
    attentionListState.loadingMore = true;
  } else {
    attentionListState.loading = true;
    attentionListState.loadingMore = false;
    attentionListState.dirtyDuringLoad = false;
  }
  attentionListState.error = "";
  const cursor = append ? attentionListState.nextCursor : "";
  return api
    .listThreads({ summary: true, view: "attention", limit: ATTENTION_BATCH_SIZE, cursor })
    .then((res) => {
      if (seq !== attnReqSeq) return;
      const incoming = Array.isArray(res?.threads) ? res.threads : [];
      if (append) {
        attentionListState.items = mergeThreadsUnique(attentionListState.items, incoming);
        attentionListState.extraPagesLoaded += 1;
      } else {
        attentionListState.items = incoming;
        attentionListState.extraPagesLoaded = 0;
      }
      attentionListState.nextCursor = res?.next_cursor || null;
      attentionListState.hasMore = Boolean(res?.has_more ?? res?.next_cursor);
      attentionListState.loaded = true;
      attentionListState.loading = false;
      attentionListState.loadingMore = false;
      attentionListState.error = "";
      if (!settleDirtyAttentionList() && !append) {
        attentionListState.stale = false;
        attentionListState.hasNewUpdates = false;
        if (normalizeThreadFilter(store.threadFilter) !== "all") setUpdatesBannerVisible(false);
      }
      rerenderIfOnThreads("attention");
    })
    .catch((err) => {
      if (seq !== attnReqSeq) return;
      attentionListState.loading = false;
      attentionListState.loadingMore = false;
      if (attentionListState.dirtyDuringLoad) {
        attentionListState.dirtyDuringLoad = false;
        attentionListState.stale = true;
        attentionListState.hasNewUpdates = true;
      }
      attentionListState.error = String(err?.message || tr("加载关注列表失败", "Failed to load attention list"));
      rerenderIfOnThreads("attention");
    });
}

// 按目标深度统一重取并原子发布详情：未翻页时仍只发 1 次请求，翻过页时先取最新头页再沿本轮游标补至目标深度。
// 在途期间到来的事件与翻页仅合并记脏并在当前轮结束后补跑一次，彻底消除 M1-M4 竞态、漏项与高频刷新饥饿。
async function runDetailDepthPass(cid, { preserveErrorOnFail = false, isLoadOlder = false, prevTarget = DETAIL_BASE_LIMIT } = {}) {
  const seq = ++detailReqSeq;
  loadingContextId = cid;
  detailLoading = true;
  detailPassLoopExited = false;
  let failedOnCursorPage = false;
  let passUsedLoadOlder = isLoadOlder;
  let passPrevTarget = prevTarget;

  try {
    const headRes = await api.getThread(cid);
    if (seq !== detailReqSeq || (store.selectedThreadId && store.selectedThreadId !== cid)) {
      return { loadedMore: false, stale: true };
    }
    const headThread = headRes?.thread;
    if (!headThread) {
      const notFoundErr = new Error(tr("该协作记录不存在或已被删除。", "This record does not exist or has been deleted."));
      notFoundErr.status = 404;
      notFoundErr.code = "not_found";
      throw notFoundErr;
    }

    const seenIds = new Set();
    let ordered = [];
    for (const t of headThread.tasks || []) {
      if (t?.id && !seenIds.has(t.id)) {
        seenIds.add(t.id);
        ordered.push(t);
      }
    }
    let oldestOrigin = null;
    let curPg = headThread.pagination || null;
    const newTotalTasks = Number(curPg?.total_tasks || 0);
    // 用户已翻过页时，仅按总量正增量（上限 500/次）顺延目标深度以保住正在阅读的最早节点，不追已删或不存在的旧 ID。
    // 增量严格取自 total_tasks 差值，与翻页点击叠加时不会双计；未翻页线程仍只发 1 次请求。
    const headDelta =
      detailTargetCount > DETAIL_BASE_LIMIT && detailLastTotalTasks > 0 && newTotalTasks > detailLastTotalTasks
        ? Math.min(newTotalTasks - detailLastTotalTasks, 500)
        : 0;
    const prevCount = store.selectedThreadDetail?.context_id === cid
      ? (store.selectedThreadDetail.tasks || []).length
      : 0;

    // 在循环内动态读取目标深度，头页在途期间用户点「加载更早」可直接沿本轮游标续拉，省去二次头页请求。
    while (
      ordered.length < Math.max(DETAIL_BASE_LIMIT, detailTargetCount + headDelta) &&
      curPg?.has_more &&
      curPg?.next_before_created_at !== undefined &&
      curPg?.next_before_created_at !== null
    ) {
      if (detailDirtyLoadOlder) {
        passUsedLoadOlder = true;
        passPrevTarget = detailPrevTargetCount;
        detailDirtyLoadOlder = false;
      }
      const remaining = Math.max(DETAIL_BASE_LIMIT, detailTargetCount + headDelta) - ordered.length;
      const pageLimit = Math.min(DETAIL_BASE_LIMIT, Math.max(DETAIL_OLDER_STEP, remaining));
      let pageRes;
      try {
        pageRes = await api.getThread(cid, {
          limit: pageLimit,
          before_created_at: curPg.next_before_created_at,
          before_rowid: curPg.next_before_rowid,
        });
      } catch (err) {
        if (err?.status === 404 || err?.code === "not_found") throw err;
        failedOnCursorPage = true;
        throw err;
      }
      if (seq !== detailReqSeq || (store.selectedThreadId && store.selectedThreadId !== cid)) {
        return { loadedMore: false, stale: true };
      }
      const pageThread = pageRes?.thread;
      if (!pageThread) break;
      const chunk = [];
      for (const t of pageThread.tasks || []) {
        if (t?.id && !seenIds.has(t.id)) {
          seenIds.add(t.id);
          chunk.push(t);
        }
      }
      if (!chunk.length) break;
      ordered = [...chunk, ...ordered];
      oldestOrigin = pageThread.origin || oldestOrigin;
      curPg = pageThread.pagination || { ...curPg, has_more: false };
    }
    detailPassLoopExited = true;
    if (headDelta > 0) detailTargetCount += headDelta;
    if (newTotalTasks > 0) detailLastTotalTasks = newTotalTasks;

    const mergedThread = {
      ...headThread,
      ...(oldestOrigin ? { origin: oldestOrigin } : {}),
      tasks: ordered,
      ...(curPg ? { pagination: { ...curPg, returned_tasks: ordered.length } } : {}),
    };
    if (detailErrorState.contextId === cid) {
      detailErrorState = { contextId: "", message: "" };
    }
    // 仅清理当前线程内已离开 input-required 的草稿，严禁误删其他线程未发送的草稿
    for (const t of ordered) {
      if (t?.id && t.state !== "input-required") replyDrafts.delete(t.id);
    }
    // 首次自动选中提交前同步 lastDetailContextId，防止 setState 触发 renderThreadsView 时误重置 detailDirtyDuringLoad。
    lastDetailContextId = cid;
    setState({ selectedThreadId: cid, selectedThreadDetail: mergedThread });
    return { loadedMore: ordered.length > prevCount, stale: false };
  } catch (err) {
    if (seq !== detailReqSeq || (store.selectedThreadId && store.selectedThreadId !== cid)) {
      return { loadedMore: false, stale: true };
    }
    const isNotFound = err?.status === 404 || err?.code === "not_found";
    if (isNotFound) {
      detailDirtyDuringLoad = false;
      detailDirtyLoadOlder = false;
      evictDeletedContext(cid);
      detailErrorState = {
        contextId: cid,
        message: String(err?.message || tr("该协作记录不存在或已被删除。", "This record does not exist or has been deleted.")),
      };
      setState({ selectedThreadDetail: null });
      return { loadedMore: false, stale: false };
    }
    if (failedOnCursorPage) {
      if (passUsedLoadOlder) {
        detailTargetCount = passPrevTarget;
        showToast(err?.message || tr("加载更早记录失败", "Failed to load earlier records"), true);
      }
      detailDirtyDuringLoad = false;
      detailDirtyLoadOlder = false;
      return { loadedMore: false, stale: false };
    }
    if (preserveErrorOnFail) {
      if (passUsedLoadOlder) {
        detailTargetCount = passPrevTarget;
        showToast(err?.message || tr("加载更早记录失败", "Failed to load earlier records"), true);
      }
      detailDirtyDuringLoad = false;
      detailDirtyLoadOlder = false;
      return { loadedMore: false, stale: false };
    }
    detailDirtyDuringLoad = false;
    detailDirtyLoadOlder = false;
    detailErrorState = {
      contextId: cid,
      message: String(err?.message || tr("暂时无法读取该协作记录，请稍后重试。", "Unable to load this record right now. Please try again later.")),
    };
    setState({});
    return { loadedMore: false, stale: false };
  } finally {
    if (seq === detailReqSeq) {
      detailLoading = false;
      detailPassLoopExited = false;
      loadingContextId = "";
    }
  }
}

function fetchThreadDetail(contextId, { preserveErrorOnFail = false, isLoadOlder = false } = {}) {
  const cid = String(contextId || "").trim();
  if (!cid || typeof api.getThread !== "function") return Promise.resolve({ loadedMore: false, stale: false });

  if (isLoadOlder) {
    const curLen = store.selectedThreadDetail?.context_id === cid
      ? (store.selectedThreadDetail.tasks || []).length
      : 0;
    const prevTarget = detailTargetCount;
    if (!detailDirtyLoadOlder) detailPrevTargetCount = prevTarget;
    detailTargetCount = Math.max(detailTargetCount, curLen) + DETAIL_OLDER_STEP;
  }

  // 在途期间只记脏并复用同一 Promise 链，当前轮完成后补取一次（避免高频刷新饥饿）
  if (detailLoading && loadingContextId === cid && detailInFlightPromise) {
    if (isLoadOlder) {
      detailDirtyLoadOlder = true;
      if (detailPassLoopExited) detailDirtyDuringLoad = true;
    } else {
      detailDirtyDuringLoad = true;
    }
    detailDirtyPreserveError = detailDirtyPreserveError && preserveErrorOnFail;
    return detailInFlightPromise;
  }

  const startPrevTarget = isLoadOlder ? detailPrevTargetCount : detailTargetCount;
  detailDirtyDuringLoad = false;
  detailDirtyPreserveError = true;
  detailDirtyLoadOlder = false;

  const p = (async () => {
    let lastResult = await runDetailDepthPass(cid, {
      preserveErrorOnFail,
      isLoadOlder,
      prevTarget: startPrevTarget,
    });
    while (
      detailDirtyDuringLoad &&
      !lastResult.stale &&
      (!store.selectedThreadId || store.selectedThreadId === cid) &&
      detailErrorState.contextId !== cid
    ) {
      const nextPreserveErr = detailDirtyPreserveError;
      const nextIsLoadOlder = detailDirtyLoadOlder;
      const nextPrevTarget = detailPrevTargetCount;
      detailDirtyDuringLoad = false;
      detailDirtyPreserveError = true;
      detailDirtyLoadOlder = false;
      lastResult = await runDetailDepthPass(cid, {
        preserveErrorOnFail: nextPreserveErr,
        isLoadOlder: nextIsLoadOlder,
        prevTarget: nextPrevTarget,
      });
    }
    return lastResult;
  })();

  const wrapped = p.finally(() => {
    if (detailInFlightPromise === wrapped) detailInFlightPromise = null;
  });
  detailInFlightPromise = wrapped;
  return wrapped;
}

function flushCoalescedLiveRefresh() {
  liveRefreshTimer = null;
  const doAll = pendingLiveAllRefresh;
  const doAttn = pendingLiveAttentionRefresh;
  pendingLiveAllRefresh = false;
  pendingLiveAttentionRefresh = false;
  if (store.activeTab !== "threads") return;
  const filter = normalizeThreadFilter(store.threadFilter);
  if (doAll && !allListState.loading && !allListState.loadingMore) {
    if (allListState.loaded && isInLatestZone("all")) {
      void loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true });
    } else if (!allListState.loaded && !allListState.error) {
      void loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true });
    }
  }
  if (doAttn && !attentionListState.loading && !attentionListState.loadingMore) {
    if (filter === "all" || (attentionListState.extraPagesLoaded === 0 && isInLatestZone(filter))) {
      void loadAttentionBatch({ append: false });
    }
  }
}

// 供 app.js 在相关 SSE 事件或断线重连时调用：不在心跳时拉历史，不丢弃首次加载期间的新事件，停留在历史区时不强跳或重绘列表。
export function notifyThreadsLiveUpdate({ contextIds = [], onlyProgress = false, reconnected = false } = {}) {
  const filter = normalizeThreadFilter(store.threadFilter);
  const selectedCid = String(store.selectedThreadId || (detailLoading ? loadingContextId : "") || "").trim();
  const ids = Array.isArray(contextIds) ? contextIds.map(String).filter(Boolean) : [];

  if (store.activeTab !== "threads") {
    wasInactiveOnThreads = true;
    if (!onlyProgress || reconnected) {
      if (allListState.loading || allListState.loadingMore) allListState.dirtyDuringLoad = true;
      else allListState.stale = true;
      if (attentionListState.loading || attentionListState.loadingMore) attentionListState.dirtyDuringLoad = true;
      else attentionListState.stale = true;
    }
    return;
  }

  // 详情始终读取最新结果（按已浏览深度重取，404 会清缓存并呈现错误框）
  if (reconnected) {
    for (const entry of nodeActivitiesCache.values()) {
      if (entry) entry.stale = true;
    }
    if (selectedCid) {
      for (const tid of getExpandedSet(store.threadExpandedNodes, selectedCid)) {
        void loadNodeActivities(tid, { contextId: selectedCid, force: true });
      }
    }
  }
  if (selectedCid && (reconnected || ids.length === 0 || ids.includes(selectedCid))) {
    if (onlyProgress && !ids.includes(selectedCid) && !reconnected) {
      // 其他线程的 progress 事件不打扰当前详情
    } else {
      void fetchThreadDetail(selectedCid, { preserveErrorOnFail: true });
    }
  }

  if (onlyProgress && !reconnected) return;

  let needAll = false;
  let needAttn = false;

  if (allListState.loading || allListState.loadingMore) {
    allListState.dirtyDuringLoad = true;
  } else if (filter === "all" && isInLatestZone("all")) {
    if (allListState.loaded) needAll = true;
  } else {
    allListState.stale = true;
    if (filter === "all") {
      allListState.hasNewUpdates = true;
      setUpdatesBannerVisible(true);
    }
  }

  if (attentionListState.loading || attentionListState.loadingMore) {
    attentionListState.dirtyDuringLoad = true;
  } else if (
    (attentionListState.loaded || Boolean(attentionListState.error)) &&
    (filter === "all" || (!attentionListState.loaded ? isInLatestZone(filter) : (attentionListState.extraPagesLoaded === 0 && isInLatestZone(filter))))
  ) {
    // 停留在「全部」页时无条件重取首批关注候选（忽略此前在关注 Tab 的续读状态），并在首载失败后允许下一事件/重连恢复一次。
    needAttn = true;
  } else {
    attentionListState.stale = true;
    if (filter !== "all") {
      attentionListState.hasNewUpdates = true;
      setUpdatesBannerVisible(true);
    }
  }

  if (needAll || needAttn) {
    scheduleCoalescedRefresh({ refreshAll: needAll, refreshAttention: needAttn });
  }
}

function handleBackToLatest(container) {
  const filter = normalizeThreadFilter(store.threadFilter);
  sidebarScrollByView[filter] = 0;
  const scrollEl = container?.querySelector?.("[data-thread-list-scroll]");
  if (scrollEl) scrollEl.scrollTop = 0;
  allListState.windowSize = THREAD_WINDOW_STEP;
  allListState.olderItems = [];
  allListState.olderNextCursor = null;
  allListState.hasNewUpdates = false;
  attentionListState.extraPagesLoaded = 0;
  attentionListState.hasNewUpdates = false;
  setUpdatesBannerVisible(false);
  if (filter === "all") {
    void loadAttentionBatch({ append: false });
    void loadAllWindow(THREAD_WINDOW_STEP, { isLoadMore: false, resetOlder: true });
  } else {
    allListState.stale = true;
    void loadAttentionBatch({ append: false });
  }
}

function resolveAgentFromMap(agentMap, id) {
  if (!id || !agentMap) return null;
  if (typeof agentMap.get === "function") return agentMap.get(id) || null;
  if (typeof agentMap === "object" && Object.prototype.hasOwnProperty.call(agentMap, id)) return agentMap[id] || null;
  return null;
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

const T3_THREAD_STATUS_LABELS_ZH = {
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

const T3_THREAD_STATUS_LABELS_EN = {
  running: "Running",
  in_progress: "Running",
  working: "Running",
  active: "Running",
  idle: "Idle",
  ready: "Idle",
  waiting: "Waiting for input",
  waiting_input: "Waiting for input",
  "input-required": "Waiting for input",
  needs_input: "Waiting for input",
  paused: "Paused",
  completed: "Completed",
  done: "Completed",
  finished: "Completed",
  failed: "Failed",
  error: "Failed",
  canceled: "Canceled",
  cancelled: "Canceled",
  stopped: "Stopped",
};

function formatT3ThreadStatus(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const map = isEn() ? T3_THREAD_STATUS_LABELS_EN : T3_THREAD_STATUS_LABELS_ZH;
  return map[s.toLowerCase()] || s;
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

  const en = isEn();
  const metaParts = ['<span class="t3-pulse-badge">T3</span>'];
  if (isWaitingThreadId) {
    metaParts.push(`<span class="t3-pulse-waiting">${tr("T3 执行中 · 尚未获取线程号（新线程将在完成后补展链接）", "T3 running · Thread ID not yet available (link will appear once ready)")}</span>`);
  } else {
    if (threadStatus) {
      metaParts.push(`<span class="t3-pulse-status">${en ? `Status: ${escapeHtml(formatT3ThreadStatus(threadStatus))}` : `状态：${escapeHtml(formatT3ThreadStatus(threadStatus))}`}</span>`);
    }
    if (itemCount !== null) {
      metaParts.push(`<span class="t3-pulse-metric">${en ? `Messages ${itemCount}` : `消息 ${itemCount}`}</span>`);
    }
    if (runCount !== null) {
      metaParts.push(`<span class="t3-pulse-metric">${en ? `Runs ${runCount}` : `轮次 ${runCount}`}</span>`);
    }
    if (pendingReqCount > 0) {
      metaParts.push(`<span class="t3-pulse-pending">${en ? `T3 has pending request(s) (${pendingReqCount})` : `T3 有待处理请求（${pendingReqCount} 项）`}</span>`);
    }
    if (updatedAt) {
      metaParts.push(
        `<span class="t3-pulse-time" title="${escapeHtml(formatDateTime(updatedAt))}">${en ? `Updated ${escapeHtml(formatRelativeTime(updatedAt))}` : `更新于 ${escapeHtml(formatRelativeTime(updatedAt))}`}</span>`
      );
    }
    if (isStale) {
      metaParts.push(`<span class="t3-pulse-stale">${tr("进度暂未刷新，显示上次记录", "Progress not refreshed yet; showing last snapshot")}</span>`);
    }
  }

  let reachHtml = "";
  if (!isWaitingThreadId) {
    if (openableHref) {
      reachHtml = `
        <div class="t3-pulse-reach">
          <a class="btn btn-sm btn-secondary t3-pulse-link" href="${escapeHtml(openableHref)}" target="_blank" rel="noopener noreferrer">${tr("查看 T3 现场", "Open in T3")}</a>
          ${threadId ? `<code class="mono t3-pulse-tid">${escapeHtml(threadId)}</code>` : ""}
        </div>`;
    } else if (threadId || rawThreadLink) {
      const displayTid = threadId || "-";
      const cmdTid = threadId || "<thread_id>";
      reachHtml = `
        <div class="t3-pulse-reach">
          <span class="t3-pulse-local">${
            en
              ? `Local to host device · Thread <code class="mono">${escapeHtml(displayTid)}</code> · Open T3 Code on that device or run <code class="mono">t3 thread show ${escapeHtml(cmdTid)}</code>`
              : `仅执行设备本地可访 · 线程 <code class="mono">${escapeHtml(displayTid)}</code> · 请在执行设备打开 T3 Code 桌面端或运行 <code class="mono">t3 thread show ${escapeHtml(cmdTid)}</code>`
          }</span>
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
export function extractSchedulePrefillFromThread(detail) {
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
    const coordWorkspace = String(rootTask?.workspace || "").trim();
    return {
      name: baseName,
      steps: [{
        name: tr("负责人异步协作", "Leader Collaboration"),
        agents: leaderId ? [leaderId] : [],
        instruction: "",
        ...(coordWorkspace ? { workspace: coordWorkspace } : {}),
      }],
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
    const steps = execSteps.map((st) => {
      const stepWorkspace = String(st?.workspace || "").trim();
      return {
        name: String(st?.name || "").trim(),
        agents: Array.isArray(st?.agents) ? [...st.agents].map(String).filter(Boolean) : [],
        instruction: String(st?.instruction || "").trim(),
        ...(stepWorkspace ? { workspace: stepWorkspace } : {}),
      };
    });
    const summarizeBy = hasSummarizeTail ? String(lastStep.agents[0] || "").trim() : "";
    const summarizePrompt = hasSummarizeTail ? String(lastStep.instruction || "").trim() : "";
    const summarizeWorkspace = hasSummarizeTail ? String(lastStep.workspace || "").trim() : "";
    return {
      name: baseName,
      steps,
      ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
      ...(summarizeBy && summarizePrompt ? { summarize_prompt: summarizePrompt } : {}),
      ...(summarizeBy && summarizeWorkspace ? { summarize_workspace: summarizeWorkspace } : {}),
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
  const taskWorkspaces = pickTasks.map((t) => String(t?.workspace || "").trim());
  const uniqueWs = [...new Set(taskWorkspaces.filter(Boolean))];
  // 仅当本轮全部任务都显式指向同一目录时才保留；避免把某台电脑的目录强套给并行派出的另一台电脑。
  const sharedWs = uniqueWs.length === 1 && taskWorkspaces.every((w) => w === uniqueWs[0]) ? uniqueWs[0] : "";
  return {
    name: baseName,
    steps: [{
      name: "",
      agents: to,
      instruction: "",
      ...(sharedWs ? { workspace: sharedWs } : {}),
    }],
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

function mergeActivitiesByTaskForDetail(detail) {
  const byTask = new Map();
  const prefetched = collectCachedActivitiesForDetail(detail);
  for (const act of prefetched) {
    const tid = String(act?.task_id || "").trim();
    if (!tid) continue;
    if (!byTask.has(tid)) byTask.set(tid, []);
    byTask.get(tid).push(act);
  }
  // 已按 scope=task 逐页读取的节点与较新的 chain 预取按 ID 合并去重，既保留 >100 条历史又不冻结实时进展/发现。
  for (const t of detail?.tasks || []) {
    const tid = String(t?.id || "").trim();
    if (!tid) continue;
    const nodeEntry = nodeActivitiesCache.get(tid);
    if (nodeEntry && (nodeEntry.loaded || nodeEntry.items.length > 0)) {
      byTask.set(tid, mergeUniqueActivities(nodeEntry.items, byTask.get(tid) || []));
    }
  }
  return byTask;
}

function mergeUniqueActivities(base = [], incoming = []) {
  const out = [];
  const seen = new Set();
  for (const act of [...base, ...incoming]) {
    if (!act || typeof act !== "object") continue;
    const k = act.id !== undefined && act.id !== null
      ? `id:${act.id}`
      : `${act.task_id}:${act.dedupe_key || ""}:${act.created_at}:${act.body}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(act);
  }
  return out;
}

function getTaskStateById(taskId) {
  const tid = String(taskId || "").trim();
  const detailTasks = store.selectedThreadDetail?.tasks || [];
  const t = detailTasks.find((item) => item?.id === tid);
  return t ? String(t.state || "") : "";
}

function isTaskNonTerminal(taskId) {
  const st = getTaskStateById(taskId);
  if (!st) return false;
  return !["completed", "failed", "canceled", "rejected"].includes(st);
}

// 终态摘录晚到或运行中里程碑到达时精准失效目标任务缓存；
// 对已展开节点触发全分页重拉，对运行中节点或单任务直派节点立即刷新可见时间线，绝不刷新全局 state 或推进水位。
export function invalidateTaskActivitiesCache({ taskId = "", contextId = "" } = {}) {
  const tid = String(taskId || "").trim();
  const cid = String(contextId || "").trim();
  if (!tid && !cid) return;
  let isActiveTask = false;
  let isSingleNodeMatch = false;
  let targetRootId = "";
  if (tid) {
    const prev = nodeActivitiesCache.get(tid);
    if (prev) {
      // 必须同步清掉 loading/loadingMore，防止失效撞上在途请求后卡死在“刷新中…”。
      nodeActivitiesCache.set(tid, {
        ...prev,
        loading: false,
        loadingMore: false,
        stale: true,
        loaded: false,
        reqSeq: ++nodeActReqSeq,
      });
    }
    const detailTasks = store.selectedThreadDetail?.tasks || [];
    const targetTask = detailTasks.find((t) => t?.id === tid);
    isActiveTask = Boolean(
      targetTask && !["completed", "failed", "canceled", "rejected"].includes(targetTask.state)
    );
    isSingleNodeMatch = Boolean(
      cid &&
      store.selectedThreadDetail?.context_id === cid &&
      detailTasks.length === 1 &&
      targetTask
    );
    targetRootId = String(targetTask?.root_task_id || targetTask?.params?._coord_subtask?.root_task_id || tid).trim();
    if (targetRootId && threadActivitiesCache.has(targetRootId)) {
      const cachedChain = threadActivitiesCache.get(targetRootId);
      if (cachedChain) {
        // 仅置 loadedAt=0 标为待重取，保留已有 items 避免界面闪白
        cachedChain.loadedAt = 0;
      }
    }
  }
  if (tid && cid && store.activeTab === "threads" && store.selectedThreadId === cid) {
    if (getExpandedSet(store.threadExpandedNodes, cid).has(tid)) {
      void loadNodeActivities(tid, { contextId: cid, force: true });
    } else if ((isActiveTask || isSingleNodeMatch || visibleTimelineIds.has(tid)) && store.selectedThreadDetail?.context_id === cid) {
      void ensureDetailActivities(store.selectedThreadDetail, {
        force: true,
        onlyRootIds: targetRootId ? [targetRootId] : null,
      });
    }
  }
}

async function loadNodeActivities(taskId, { contextId = "", force = false, resume = false, liveCheck = false } = {}) {
  const tid = String(taskId || "").trim();
  if (!tid || typeof api.getTaskActivities !== "function") return;
  const expectedCid = String(contextId || store.selectedThreadId || "").trim();
  const prev = nodeActivitiesCache.get(tid) || null;
  const curState = getTaskStateById(tid);
  const stateChanged = Boolean(prev?.taskState && curState && prev.taskState !== curState);
  if (!force && (prev?.loading || prev?.loadingMore) && (!prev.contextId || prev.contextId === expectedCid)) {
    if (stateChanged) {
      nodeActivitiesCache.set(tid, { ...prev, dirtyAfterLoad: true, taskState: curState });
    }
    return;
  }

  let effResume = Boolean(resume);
  const isLive = isTaskNonTerminal(tid);
  if (!force && !effResume && prev?.loaded && !prev.stale && !prev.hasMore && !prev.error) {
    const ageMs = Date.now() - Number(prev.loadedAt || 0);
    // 非终态节点按期或状态变化（含进入终态前最后一条写入）按 after_id 增量续读一次，不从 0 全量重取。
    if ((stateChanged || (isLive && (liveCheck || ageMs >= 3000))) && Number(prev.afterId || 0) >= 0) {
      effResume = true;
    } else {
      return;
    }
  }
  if (effResume && (!prev || prev.stale)) effResume = false;

  const seq = ++nodeActReqSeq;
  const baseItems = effResume && prev ? [...prev.items] : [];
  let cursor = effResume && prev ? Number(prev.afterId || 0) : 0;
  let items = baseItems;
  let hasMore = false;
  let partial = false;
  const releaseStaleLoading = () => {
    const cur = nodeActivitiesCache.get(tid);
    if (cur && cur.reqSeq === seq) {
      nodeActivitiesCache.set(tid, {
        ...cur,
        loading: false,
        loadingMore: false,
        stale: true,
        loaded: false,
        dirtyAfterLoad: false,
      });
    }
  };

  nodeActivitiesCache.set(tid, {
    items: effResume && prev ? prev.items : (prev?.items || []),
    afterId: cursor,
    hasMore: Boolean(prev?.hasMore),
    loading: !effResume,
    loadingMore: effResume,
    loaded: Boolean(prev?.loaded && !force && effResume),
    loadedAt: Number(prev?.loadedAt || 0),
    taskState: curState || prev?.taskState || "",
    dirtyAfterLoad: false,
    partial: Boolean(prev?.partial),
    error: "",
    stale: false,
    contextId: expectedCid,
    reqSeq: seq,
  });
  if (store.activeTab === "threads" && store.selectedThreadId === expectedCid) {
    setState({});
  }

  let errorMsg = "";
  let pagesFetched = 0;
  try {
    while (pagesFetched < NODE_ACTIVITY_MAX_PAGES) {
      const res = await api.getTaskActivities(tid, {
        scope: "task",
        afterId: cursor,
        limit: NODE_ACTIVITY_PAGE_LIMIT,
      });
      if (nodeActivitiesCache.get(tid)?.reqSeq !== seq) return;
      if (expectedCid && store.selectedThreadId !== expectedCid) {
        // 切线程丢弃旧响应时必须复位 loading 并标 stale，确保切回后能恢复加载。
        releaseStaleLoading();
        return;
      }
      pagesFetched += 1;
      const batch = Array.isArray(res?.activities) ? res.activities : [];
      items = mergeUniqueActivities(items, batch);
      const nextAfterId = Number(res?.next_after_id ?? cursor);
      const advanced = Number.isFinite(nextAfterId) && nextAfterId > cursor;
      const serverSaysMore = typeof res?.has_more === "boolean" ? res.has_more : null;
      if (serverSaysMore === false || (serverSaysMore === null && batch.length < NODE_ACTIVITY_PAGE_LIMIT)) {
        hasMore = false;
        cursor = advanced ? nextAfterId : cursor;
        break;
      }
      if (!advanced) {
        hasMore = false;
        partial = true;
        break;
      }
      cursor = nextAfterId;
      if (pagesFetched >= NODE_ACTIVITY_MAX_PAGES) {
        hasMore = true;
        partial = true;
        break;
      }
    }
  } catch (err) {
    if (nodeActivitiesCache.get(tid)?.reqSeq !== seq) return;
    if (expectedCid && store.selectedThreadId !== expectedCid) {
      releaseStaleLoading();
      return;
    }
    errorMsg = String(err?.message || tr("加载失败", "Failed to load"));
    // 仅在后续页失败（cursor > 0 且已有已读范围页）时标部分加载；首页即失败保持 error 态以展示明确重试按钮。
    if (cursor > 0 && items.length > 0) {
      partial = true;
      hasMore = true;
    }
  }

  const latest = nodeActivitiesCache.get(tid);
  if (!latest || latest.reqSeq !== seq) return;
  if (expectedCid && store.selectedThreadId !== expectedCid) {
    releaseStaleLoading();
    return;
  }
  const latestState = getTaskStateById(tid) || curState || latest.taskState || "";
  const shouldTailSync = Boolean(latest.dirtyAfterLoad) && !errorMsg && !hasMore;
  nodeActivitiesCache.set(tid, {
    items,
    afterId: cursor,
    hasMore,
    loading: false,
    loadingMore: false,
    loaded: !errorMsg && !hasMore,
    loadedAt: Date.now(),
    taskState: latestState,
    dirtyAfterLoad: false,
    partial,
    error: errorMsg,
    stale: false,
    contextId: expectedCid,
    reqSeq: seq,
  });
  if (shouldTailSync) {
    void loadNodeActivities(tid, { contextId: expectedCid, resume: true });
    return;
  }
  if (store.activeTab === "threads" && store.selectedThreadId === expectedCid) {
    setState({});
  }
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

async function ensureDetailActivities(detail, { force = false, onlyRootIds = null } = {}) {
  let rootIds = collectDetailRootTaskIds(detail);
  if (Array.isArray(onlyRootIds) && onlyRootIds.length > 0) {
    const allow = new Set(onlyRootIds.map(String).filter(Boolean));
    rootIds = rootIds.filter((id) => allow.has(id));
  }
  if (rootIds.length === 0) return;
  const now = Date.now();
  const hasWorking = (detail?.tasks || []).some((t) => t.state === "working" || t.state === "submitted");
  const ttlMs = hasWorking ? 3000 : 15_000;
  let changed = false;

  await Promise.all(
    rootIds.map(async (rootId) => {
      const prev = threadActivitiesCache.get(rootId);
      if (prev?.loading) {
        // 多次晚到事件合并为一次补读，防止旧响应覆盖在途通知。
        if (force) prev.dirtyAfterLoad = true;
        return;
      }
      if (!force && prev && now - (prev.loadedAt || 0) < ttlMs) return;
      const pending = {
        items: prev?.items || [],
        loading: true,
        loadedAt: prev?.loadedAt || 0,
        error: "",
        truncated: Boolean(prev?.truncated),
      };
      threadActivitiesCache.set(rootId, pending);
      try {
        const res = await api.getTaskActivities(rootId, { scope: "chain", limit: CHAIN_ACTIVITY_PREFETCH_LIMIT });
        if (threadActivitiesCache.get(rootId) !== pending) return;
        const fetchedItems = Array.isArray(res?.activities) ? res.activities : [];
        const truncated = typeof res?.has_more === "boolean"
          ? res.has_more
          : fetchedItems.length >= CHAIN_ACTIVITY_PREFETCH_LIMIT;
        threadActivitiesCache.set(rootId, {
          items: fetchedItems,
          loading: false,
          loadedAt: Date.now(),
          error: "",
          truncated,
        });
        changed = true;
      } catch (err) {
        if (threadActivitiesCache.get(rootId) !== pending) return;
        threadActivitiesCache.set(rootId, {
          items: prev?.items || [],
          loading: false,
          loadedAt: Date.now(),
          error: err?.message || tr("加载失败", "Failed to load"),
          truncated: Boolean(prev?.truncated),
        });
        changed = true;
      }
      if (pending.dirtyAfterLoad && store.selectedThreadId === detail.context_id) {
        void ensureDetailActivities(detail, { force: true, onlyRootIds: [rootId] });
      }
    })
  );

  if (changed && store.selectedThreadId === detail.context_id) {
    for (const tid of getExpandedSet(store.threadExpandedNodes, detail.context_id)) {
      const nodeEntry = nodeActivitiesCache.get(tid);
      if (isTaskNonTerminal(tid) && nodeEntry?.loaded && !nodeEntry.loading && !nodeEntry.loadingMore && !nodeEntry.hasMore) {
        void loadNodeActivities(tid, { contextId: detail.context_id, resume: true });
      }
    }
    setState({});
  }
}

// 长记录翻页加载更早任务：统一走按目标深度的详情刷新路径，消除乱序漏项与状态回退
async function loadOlderTasks(contextId) {
  const cur = store.selectedThreadDetail;
  if (!cur || cur.context_id !== contextId) return false;
  if (!cur.pagination?.has_more) return false;
  const res = await fetchThreadDetail(contextId, { preserveErrorOnFail: true, isLoadOlder: true });
  return Boolean(res?.loadedMore);
}

// 捕获重渲染前的滚动条与焦点草稿，避免 SSE 推送打断阅读或清掉输入内容
function captureSidebarFocusSpec(container) {
  const ae = typeof document !== "undefined" ? document.activeElement : null;
  if (!ae || !container.contains?.(ae)) return null;
  const selStart = typeof ae.selectionStart === "number" ? ae.selectionStart : null;
  const selEnd = typeof ae.selectionEnd === "number" ? ae.selectionEnd : null;
  if (ae.matches?.("[data-thread-search]")) {
    return { selector: "[data-thread-search]", selStart, selEnd };
  }
  if (ae.matches?.("[data-thread-load-more]")) {
    const mode = ae.getAttribute?.("data-thread-load-more") || "";
    return {
      selector: mode ? `[data-thread-load-more="${CSS.escape(mode)}"]` : "[data-thread-load-more]",
      fallbackSelector: "[data-thread-list-scroll]",
      selStart: null,
      selEnd: null,
    };
  }
  if (ae.matches?.("[data-select-thread]")) {
    const cid = ae.getAttribute?.("data-select-thread") || "";
    return cid
      ? { selector: `[data-select-thread="${CSS.escape(cid)}"]`, selStart: null, selEnd: null }
      : null;
  }
  return null;
}

function captureInteractionSnapshot(container) {
  const curFilter = normalizeThreadFilter(store.threadFilter);
  const switchingFilter = lastRenderedFilter !== curFilter;
  const sidebarEl = container.querySelector("[data-thread-list-scroll]");
  if (!switchingFilter && sidebarEl && typeof sidebarEl.scrollTop === "number") {
    sidebarScrollByView[curFilter] = sidebarEl.scrollTop;
  }
  const sidebarScroll = sidebarScrollByView[curFilter] || 0;
  const detailScroll = container.querySelector("[data-thread-detail-scroll]")?.scrollTop ?? null;

  let openFoldKeys = [];
  let relayDraft = null;
  let detailCtxId = "";
  // 仅当容器仍处于任务记录页（存在 .thread-layout）时才采集输入框草稿，防止从首页返回时读到首页同任务的空回复框覆盖未发草稿。
  if (container.querySelector?.(".thread-layout")) {
    detailCtxId = container.querySelector("[data-thread-detail]")?.getAttribute?.("data-thread-detail") || "";
    container.querySelectorAll("[data-reply-form]").forEach((form) => {
      const tid = form.getAttribute("data-reply-form");
      const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
      if (tid && field) replyDrafts.set(tid, field.value);
    });
    container.querySelectorAll("[data-coord-steer-form]").forEach((form) => {
      const rootId = form.getAttribute("data-coord-root") || form.getAttribute("data-coord-steer-form");
      const inp = form.querySelector?.('input[name="note"]');
      if (rootId && inp) steerDrafts.set(rootId, inp.value);
    });
    container.querySelectorAll("[data-coord-continue-form]").forEach((form) => {
      const rootId = form.getAttribute("data-coord-continue-form");
      const ta = form.querySelector?.('textarea[name="instruction"]');
      if (rootId && ta) continueDrafts.set(rootId, ta.value);
    });
    const relayForm = container.querySelector?.("[data-thread-relay-form]");
    if (relayForm && detailCtxId && openRelayTaskId && relayForm.getAttribute("data-thread-relay-form") === openRelayTaskId) {
      const ta = relayForm.querySelector?.('textarea[name="instruction"]');
      const checkedIds = Array.from(relayForm.querySelectorAll?.('input[name="relay_to"]:checked') || [])
        .map((el) => el.value)
        .filter(Boolean);
      const wsEl = relayForm.querySelector?.("[data-thread-relay-workspace]");
      const workspace = wsEl ? String(wsEl.value || "").trim() : "";
      relayDraft = { taskId: openRelayTaskId, contextId: detailCtxId, instruction: ta?.value || "", toIds: checkedIds, workspace };
      relayDrafts.set(detailCtxId, relayDraft);
    }
    container.querySelectorAll?.("details[data-fold-key]").forEach((el) => {
      const k = el.getAttribute?.("data-fold-key");
      if (k && el.open) openFoldKeys.push(k);
    });
  }

  let focusSpec = captureSidebarFocusSpec(container);
  const ae = typeof document !== "undefined" ? document.activeElement : null;
  if (!focusSpec && ae && container.contains?.(ae)) {
    const selStart = typeof ae.selectionStart === "number" ? ae.selectionStart : null;
    const selEnd = typeof ae.selectionEnd === "number" ? ae.selectionEnd : null;
    const toggleAttr = ["data-toggle-full-reply", "data-toggle-links", "data-open-process", "data-toggle-requirement"]
      .find(attr => ae.hasAttribute?.(attr));
    if (toggleAttr) {
      focusSpec = { selector: `[${toggleAttr}="${CSS.escape(ae.getAttribute(toggleAttr))}"]`, selStart: null };
    } else if (ae.closest?.("[data-thread-relay-form]") && ae.name === "instruction") {
      focusSpec = { selector: '[data-thread-relay-form] textarea[name="instruction"]', selStart, selEnd };
    } else if (ae.closest?.("[data-reply-form]")) {
      const tid = ae.closest("[data-reply-form]").getAttribute("data-reply-form");
      if (tid) focusSpec = { selector: `[data-reply-form="${CSS.escape(tid)}"] input[name="reply"], [data-reply-form="${CSS.escape(tid)}"] textarea[name="body"]`, selStart, selEnd };
    } else if (ae.closest?.("[data-coord-steer-form]")) {
      const rootId = ae.closest("[data-coord-steer-form]").getAttribute("data-coord-steer-form");
      if (rootId) focusSpec = { selector: `[data-coord-steer-form="${CSS.escape(rootId)}"] input[name="note"]`, selStart, selEnd };
    } else if (ae.closest?.("[data-coord-continue-form]")) {
      const rootId = ae.closest("[data-coord-continue-form]").getAttribute("data-coord-continue-form");
      if (rootId) focusSpec = { selector: `[data-coord-continue-form="${CSS.escape(rootId)}"] textarea[name="instruction"]`, selStart, selEnd };
    }
  }
  return { sidebarScroll, detailScroll, focusSpec, openFoldKeys, detailCtxId };
}

function restoreFocusSpec(container, focusSpec) {
  if (!focusSpec?.selector) return;
  const el =
    container.querySelector(focusSpec.selector) ||
    (focusSpec.fallbackSelector ? container.querySelector(focusSpec.fallbackSelector) : null);
  if (el && typeof el.focus === "function") {
    el.focus({ preventScroll: true });
    if (focusSpec.selStart !== null && typeof el.setSelectionRange === "function") {
      try {
        el.setSelectionRange(focusSpec.selStart, focusSpec.selEnd ?? focusSpec.selStart);
      } catch {}
    }
  }
}

function restoreInteractionSnapshot(container, snap) {
  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    const tid = form.getAttribute("data-reply-form");
    const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
    if (tid && field && replyDrafts.has(tid) && !field.value) {
      field.value = replyDrafts.get(tid);
    }
  });
  if (!snap) return;
  const sidebarEl = container.querySelector("[data-thread-list-scroll]");
  if (sidebarEl && snap.sidebarScroll !== null && snap.sidebarScroll !== undefined) {
    sidebarEl.scrollTop = snap.sidebarScroll;
  }
  const detailEl = container.querySelector("[data-thread-detail-scroll]");
  if (detailEl && snap.detailScroll !== null && snap.detailScroll !== undefined) {
    detailEl.scrollTop = snap.detailScroll;
  }
  const renderedCtxId = container.querySelector?.("[data-thread-detail]")?.getAttribute?.("data-thread-detail") || "";
  if (renderedCtxId && snap.detailCtxId === renderedCtxId && Array.isArray(snap.openFoldKeys) && snap.openFoldKeys.length > 0) {
    const foldSet = new Set(snap.openFoldKeys);
    container.querySelectorAll?.("details[data-fold-key]").forEach((el) => {
      const k = el.getAttribute?.("data-fold-key");
      if (k && foldSet.has(k)) el.open = true;
    });
  }
  const relayForm = renderedCtxId ? container.querySelector?.("[data-thread-relay-form]") : null;
  const savedRelay = renderedCtxId ? relayDrafts.get(renderedCtxId) : null;
  if (relayForm && savedRelay && savedRelay.taskId === openRelayTaskId) {
    const ta = relayForm.querySelector?.('textarea[name="instruction"]');
    if (ta && !ta.value && savedRelay.instruction) ta.value = savedRelay.instruction;
    const picked = new Set(savedRelay.toIds || []);
    relayForm.querySelectorAll?.('input[name="relay_to"]').forEach((el) => {
      if (picked.has(el.value)) el.checked = true;
    });
    const wsEl = relayForm.querySelector?.("[data-thread-relay-workspace]");
    if (wsEl && savedRelay.workspace) {
      const hasOption = Array.from(wsEl.options || []).some((opt) => opt.value === savedRelay.workspace);
      if (hasOption) wsEl.value = savedRelay.workspace;
    }
  }
  restoreFocusSpec(container, snap.focusSpec);
}

function buildSidebarRenderContext(s) {
  const agentMap = new Map((s.agents || []).map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);
  const normalizedFilter = normalizeThreadFilter(store.threadFilter);
  const isAttentionView = normalizedFilter !== "all";
  const allDisplayed = getAllDisplayedThreads();
  const activeSource = isAttentionView ? attentionListState.items : allDisplayed;
  const allHasMore = getAllHasMore();
  const listModel = buildThreadListModel(activeSource, {
    filter: normalizedFilter,
    agentMap,
    controllerMap,
    attentionHasMore: attentionListState.hasMore,
  });
  // 标签角标始终从共享的关注候选池计算，绝不拿「全部」当前窗口的 30 条切片冒充全局角标。
  const attentionModel = isAttentionView
    ? listModel
    : buildThreadListModel(attentionListState.items, {
        filter: "all",
        agentMap,
        controllerMap,
        attentionHasMore: attentionListState.hasMore,
      });
  const activeListState = isAttentionView ? attentionListState : allListState;
  const hasMore = isAttentionView ? attentionListState.hasMore : allHasMore;
  const hasNewUpdates = isAttentionView
    ? attentionListState.hasNewUpdates
    : allListState.hasNewUpdates;
  return {
    agentMap,
    controllerMap,
    normalizedFilter,
    isAttentionView,
    listModel,
    activeListState,
    hasMore,
    loadedCount: activeSource.length,
    hasNewUpdates,
    tabCounts: attentionModel.counts,
    tabCountsLoaded: attentionListState.loaded,
    tabCountsHasMore: attentionListState.hasMore,
    tabCountsError: attentionListState.error,
  };
}

function ensureActiveListLoaded(normalizedFilter) {
  // 过期自动补刷严格检查 !error 与 !pendingLive*Refresh，防止 502 紧循环及 150ms 合并定时器重复发单。
  if (normalizedFilter === "all") {
    if (!allListState.loaded && !allListState.loading && !allListState.error) {
      void loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true });
    } else if (
      allListState.stale &&
      !allListState.loading &&
      !allListState.loadingMore &&
      !allListState.error &&
      !pendingLiveAllRefresh
    ) {
      if (isInLatestZone("all")) {
        void loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true });
      } else {
        allListState.hasNewUpdates = true;
      }
    }
  }
  // 无论当前在哪个 Tab，均维护共享关注候选池以保证顶部角标准确（未加载完显示「…」）。
  if (!attentionListState.loaded && !attentionListState.loading && !attentionListState.error) {
    void loadAttentionBatch({ append: false });
  } else if (
    attentionListState.stale &&
    !attentionListState.loading &&
    !attentionListState.loadingMore &&
    !attentionListState.error &&
    !pendingLiveAttentionRefresh
  ) {
    if (normalizedFilter === "all") {
      // 在「全部」页忽略此前关注 Tab 的续读状态，直接重取首批候选，防止角标冻结
      void loadAttentionBatch({ append: false });
    } else if (isInLatestZone(normalizedFilter)) {
      void loadAttentionBatch({ append: false });
    } else {
      attentionListState.hasNewUpdates = true;
    }
  }
}

export function renderThreadsView(container, refreshFn, { reentered = false } = {}) {
  const s = store.state;
  if (!s) return;
  activeContainerRef = container;
  activeRefreshFn = typeof refreshFn === "function" ? refreshFn : activeRefreshFn;
  const needRevalidateDetail = Boolean(reentered || wasInactiveOnThreads);
  wasInactiveOnThreads = false;

  // 若选中线程在点击处理器之外发生变化（如深链跳转/重置），重置详情深度与在途状态
  const nextSelectedId = String(store.selectedThreadId || "");
  if (nextSelectedId !== lastDetailContextId) {
    resetDetailLoadState({ bumpSeq: true });
    lastDetailContextId = nextSelectedId;
  }

  // 从首页/自动化跳转直达时若清空了搜索词，同步清理残留的后端检索状态，防止被旧搜索结果遮蔽。
  if (
    !String(store.threadSearch || "").trim() &&
    (backendSearchState.query || backendSearchState.results || backendSearchState.loading || backendSearchState.error)
  ) {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchReqSeq += 1;
    backendSearchState = { query: "", loading: false, error: "", results: null };
  }

  const snap = captureInteractionSnapshot(container);
  const ctx = buildSidebarRenderContext(s);
  const {
    agentMap,
    controllerMap,
    normalizedFilter,
    isAttentionView,
    listModel,
    activeListState,
    hasMore,
    loadedCount,
    tabCounts,
    tabCountsLoaded,
    tabCountsHasMore,
    tabCountsError,
  } = ctx;

  // 绝不依赖 /api/v1/state 的快照长度决定任务记录是否为空或还有多少历史。
  ensureActiveListLoaded(normalizedFilter);
  // 关注池首次加载失败后，仅在用户重新进入任务记录页时重试一次（普通重渲染不重试，防风暴）
  if (needRevalidateDetail && !attentionListState.loaded && attentionListState.error && !attentionListState.loading) {
    void loadAttentionBatch({ append: false });
  }
  const hasNewUpdates = isAttentionView
    ? attentionListState.hasNewUpdates
    : allListState.hasNewUpdates;
  lastRenderedFilter = normalizedFilter;

  const fallbackFirst = listModel.visibleItems[0]?.context_id || "";
  const activeContextId = store.selectedThreadId || fallbackFirst;

  const hasDetailError = Boolean(activeContextId) && detailErrorState.contextId === activeContextId && Boolean(detailErrorState.message);
  if (needRevalidateDetail && activeContextId && !hasDetailError) {
    // 若旧详情请求仍在途，复用 dirty 标记让当前轮结束后自动补核对一次，防止返回后停在旧详情
    if (detailLoading && loadingContextId === activeContextId) {
      detailDirtyDuringLoad = true;
    } else {
      void fetchThreadDetail(activeContextId, {
        preserveErrorOnFail: store.selectedThreadDetail?.context_id === activeContextId,
      });
    }
  } else if (
    activeContextId &&
    !hasDetailError &&
    loadingContextId !== activeContextId &&
    store.selectedThreadDetail?.context_id !== activeContextId
  ) {
    void fetchThreadDetail(activeContextId, { preserveErrorOnFail: false });
  }

  const detail = activeContextId && store.selectedThreadDetail?.context_id === activeContextId ? store.selectedThreadDetail : null;
  const rawLogMode = Boolean(activeContextId && store.threadRawLogMode?.[activeContextId]);
  const reqExpanded = Boolean(activeContextId && store.threadExpandedRequirement?.[activeContextId]);
  const expandedReplyKeys = getExpandedSet(store.threadExpandedReply, activeContextId);
  const expandedLinkKeys = getExpandedSet(store.threadExpandedLinks, activeContextId);
  const expandedNodeIds = getExpandedSet(store.threadExpandedNodes, activeContextId);
  const expandedChainIds = getExpandedSet(store.threadExpandedChains, activeContextId);
  const localDeviceId = String(
    s.hub_device_id || (s.devices || []).find((d) => d?.is_local)?.id || ""
  ).trim();
  const pageHostname = typeof globalThis.location?.hostname === "string" ? globalThis.location.hostname : "";

  let vm = null;
  let detailHtml = "";
  if (!activeContextId) {
    if (!activeListState.loaded && activeListState.loading) {
      detailHtml = `<div class="muted" style="padding:36px;text-align:center">${tr("正在加载协作记录…", "Loading task records…")}</div>`;
    } else if (isAttentionView && hasMore) {
      detailHtml = `<div class="muted" style="padding:36px;text-align:center">${tr("当前批次暂未匹配到该分类，可在左侧继续加载更多记录。", "No match in the loaded batch yet. Load more records on the left.")}</div>`;
    } else {
      detailHtml = `<div class="empty-box" style="margin:12px">${tr("暂无可展示的任务记录。点击右上角「+ 发起任务」开始让 Agent 为你工作。", 'No task records to display yet. Click "+ New Task" at top right to get started.')}</div>`;
    }
  } else if (hasDetailError) {
    detailHtml = `<div class="tr-detail-error">
        <strong>${tr("无法打开这条协作记录", "Unable to open this record")}</strong>
        <div class="muted">${escapeHtml(detailErrorState.message)}</div>
        <div class="row" style="gap:8px;justify-content:center;flex-wrap:wrap">
          <button type="button" class="btn btn-secondary btn-sm" data-retry-load-thread="${escapeHtml(activeContextId)}">${tr("重试加载", "Retry")}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-back-to-thread-list>${tr("返回全部记录", "Back to all records")}</button>
        </div>
      </div>`;
  } else if (!detail) {
    detailHtml = `<div class="muted" style="padding:36px;text-align:center">${tr("正在加载协作详情…", "Loading details…")}</div>`;
  } else {
    const activitiesByTask = mergeActivitiesByTaskForDetail(detail);
    vm = buildThreadViewModel(detail, { agentMap, controllerMap, activitiesByTask });

    const activeCoordRootId = vm.header.activeCoordinator?.root_task_id || "";
    const latestCoordRootId = vm.header.latestCoordinator?.root_task_id || "";
    const taskTitleMap = new Map();
    const taskRootMap = new Map();
    for (const t of detail.tasks || []) {
      if (t?.id && t?.title) taskTitleMap.set(t.id, String(t.title).trim());
      if (t?.id) taskRootMap.set(t.id, String(t.root_task_id || t.params?._coord_subtask?.root_task_id || t.id).trim());
    }

    detailHtml = renderThreadDetailView(vm, {
      rawLogMode,
      menuOpen: openMenuContextId === activeContextId,
      reqExpanded,
      expandedReplyKeys,
      expandedLinkKeys,
      isReplyExpandedFn: (key) => expandedReplyKeys.has(key),
      isLinksExpandedFn: (key) => expandedLinkKeys.has(key),
      continueOpen: Boolean(latestCoordRootId && openCoordContinueRoots.has(latestCoordRootId)),
      continueDraft: latestCoordRootId ? (continueDrafts.get(latestCoordRootId) || "") : "",
      steerDraft: activeCoordRootId ? (steerDrafts.get(activeCoordRootId) || "") : "",
      replyDrafts,
      replyFilesMap: replyPendingFiles,
      relaySourceTaskId: openRelayContextId === activeContextId ? openRelayTaskId : "",
      relayDraft: openRelayContextId === activeContextId ? (relayDrafts.get(activeContextId) || null) : null,
      agents: s.agents || [],
      expandedNodeIds,
      expandedChainIds,
      highlightTaskId: store.pendingScrollTaskId || "",
      pagination: detail.pagination || null,
      agentMap,
      controllerMap,
      pageHostname,
      localDeviceId,
      renderTaskT3PulseFn: renderTaskT3Pulse,
      renderActivityItemFn: (act, agMap) => renderActivityItem(act, agMap, taskTitleMap, { compactInNode: true }),
      getNodeActivityStateFn: (tid) => {
        const nodeEntry = nodeActivitiesCache.get(tid) || null;
        const rootId = taskRootMap.get(tid) || tid;
        const chainEntry = threadActivitiesCache.get(rootId) || null;
        const prefetchTruncated = Boolean(chainEntry?.truncated && !nodeEntry?.loaded);
        if (nodeEntry) {
          return prefetchTruncated ? { ...nodeEntry, prefetchTruncated: true } : nodeEntry;
        }
        return prefetchTruncated
          ? { loaded: false, loading: false, hasMore: false, partial: false, error: "", prefetchTruncated: true }
          : null;
      },
    });
  }

  const sidebarHtml = renderThreadListSidebar({
    listModel,
    selectedThreadId: activeContextId,
    searchQuery: store.threadSearch || "",
    searchState: backendSearchState,
    listStatus: {
      loaded: activeListState.loaded,
      loading: activeListState.loading,
      error: activeListState.error,
    },
    hasMore,
    loadingMore: activeListState.loadingMore,
    loadedCount,
    isAttentionView,
    hasNewUpdates,
    agentMap,
    tabCounts,
    tabCountsLoaded,
    tabCountsHasMore,
    tabCountsError,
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

  // 终态摘录可能晚于任务完成，只更新已挂载的节点，历史折叠链保持按需加载。
  visibleTimelineIds.clear();
  container.querySelectorAll("[data-open-process]").forEach(btn => {
    const id = btn.getAttribute("data-open-process");
    if (id) visibleTimelineIds.add(id);
  });
  restoreInteractionSnapshot(container, snap);
  updateWorkflowActionDisabledState(container, { prefix: "wf", pollConnected: store.pollConnected });
  bindSidebarEvents(container, refreshFn);
  container.querySelector("[data-retry-load-thread]")?.addEventListener("click", () => {
    detailErrorState = { contextId: "", message: "" };
    loadingContextId = "";
    setState({});
  });
  container.querySelector("[data-back-to-thread-list]")?.addEventListener("click", () => {
    detailErrorState = { contextId: "", message: "" };
    setState({ selectedThreadId: null, selectedThreadDetail: null, threadFilter: "all", threadSearch: "" });
  });
  if (detail && vm) {
    void ensureDetailActivities(detail, { force: false });
    for (const tid of expandedNodeIds) {
      const nodeEntry = nodeActivitiesCache.get(tid);
      const curState = getTaskStateById(tid);
      const wrongCtx = Boolean(nodeEntry?.contextId && nodeEntry.contextId !== detail.context_id);
      const stateChanged = Boolean(nodeEntry?.taskState && curState && nodeEntry.taskState !== curState);
      if (!nodeEntry || wrongCtx || (nodeEntry.stale && !nodeEntry.loading && !nodeEntry.error)) {
        void loadNodeActivities(tid, { contextId: detail.context_id, force: Boolean(nodeEntry?.stale || wrongCtx) });
      } else if (stateChanged) {
        if (nodeEntry.loading || nodeEntry.loadingMore) {
          nodeEntry.dirtyAfterLoad = true;
          nodeEntry.taskState = curState;
        } else if (nodeEntry.loaded && !nodeEntry.hasMore) {
          void loadNodeActivities(tid, { contextId: detail.context_id, resume: true });
        }
      }
    }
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
    const attempts = searchPageAttempts.get(exhaustKey) || 0;
    if (detail.pagination?.has_more && !searchPageExhausted.has(exhaustKey) && attempts < MAX_SEARCH_AUTO_PAGES) {
      searchPageAttempts.set(exhaustKey, attempts + 1);
      void loadOlderTasks(cid).then((loadedMore) => {
        if (!loadedMore) searchPageExhausted.add(exhaustKey);
      });
      return;
    }
    searchPageExhausted.add(exhaustKey);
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

function refreshListsAfterMutation() {
  const jobs = [];
  if (typeof api.listThreads === "function") {
    if (allListState.loading || allListState.loadingMore) {
      allListState.dirtyDuringLoad = true;
    } else if (allListState.loaded) {
      jobs.push(loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true }));
    }
    if (attentionListState.loading || attentionListState.loadingMore) {
      attentionListState.dirtyDuringLoad = true;
    } else if (attentionListState.loaded) {
      jobs.push(loadAttentionBatch({ append: false }));
    }
  }
  return Promise.all(jobs);
}

function buildTaskCancelConfirmMessage({ state = "", kind = "", isWorkflow = false } = {}) {
  if (kind === "subtask") {
    return state === "submitted"
      ? tr("确认跳过此节点吗？将取消该成员排队中的任务。", "Skip this node? This will cancel the agent's queued task.")
      : tr("确认跳过此节点吗？将取消该成员当前执行中的任务。", "Skip this node? This will cancel the agent's running task.");
  }
  if (isWorkflow) {
    return tr(
      "确认取消该成员的当前任务吗？若同步骤有其他成员，待其余成员完成后流程会暂停供你选择重试、跳过或终止。",
      "Cancel this agent's current task? If other agents are in the same step, the workflow will pause after they finish so you can retry, skip, or cancel."
    );
  }
  if (state === "submitted") {
    return tr("确认取消这个排队中的任务吗？取消后不会再派给对方执行。", "Cancel this queued task? It will not be dispatched for execution.");
  }
  if (state === "input-required") {
    return tr("确认取消这个等待回复的任务吗？", "Cancel this task awaiting your reply?");
  }
  if (state === "auth-required") {
    return tr("确认取消这个等待审批的任务吗？取消后不会再执行。", "Cancel this task awaiting approval? It will not be executed.");
  }
  return tr("确认取消这个正在处理的任务吗？", "Cancel this running task?");
}

async function cancelThreadFallback(cid, reason) {
  if (typeof api.cancelThread === "function") {
    return await api.cancelThread(cid, reason);
  }
  const res = typeof api.getThread === "function" ? await api.getThread(cid) : null;
  const active = (res?.thread?.tasks || []).filter(
    (t) => t && !["completed", "failed", "canceled", "rejected"].includes(t.state)
  );
  for (const t of active) {
    await api.cancelTask(t.id, reason);
  }
  return { ok: true, canceled_count: active.length };
}

function bindSidebarListBodyEvents(scopeEl) {
  if (!scopeEl) return;
  scopeEl.querySelectorAll("[data-select-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      const cid = el.getAttribute("data-select-thread");
      if (!cid) return;
      const matchedTaskId = el.getAttribute("data-select-task") || "";
      openMenuContextId = "";
      openRelayContextId = "";
      openRelayTaskId = "";
      detailErrorState = { contextId: "", message: "" };
      store.pendingScrollTaskId = matchedTaskId;
      if (store.selectedThreadId === cid && store.selectedThreadDetail?.context_id === cid) {
        setState({});
      } else {
        // 切换选中时重置目标深度并递增序号，避免在途旧请求（如 A→B→A 或旧翻页）覆盖当前线程
        resetDetailLoadState({ bumpSeq: true });
        lastDetailContextId = cid;
        setState({ selectedThreadId: cid, selectedThreadDetail: null });
      }
    });
  });

  scopeEl.querySelectorAll("[data-list-cancel-thread]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const cid = btn.getAttribute("data-list-cancel-thread");
      if (!cid) return;
      const kind = btn.getAttribute("data-list-cancel-kind") || "task";
      const phase = btn.getAttribute("data-list-cancel-phase") || "active";
      const wfId = btn.getAttribute("data-list-cancel-wf") || "";
      const coordRootId = btn.getAttribute("data-list-cancel-coord-root") || "";
      const confirmMsg =
        kind === "coordinator"
          ? tr("确认停止负责人协作并取消全部在途任务吗？", "Stop leader collaboration and cancel all in-flight tasks?")
          : kind === "workflow"
            ? tr("确认终止这项协作流程吗？", "Cancel this workflow?")
            : phase === "queued"
              ? tr("确认取消这个排队中的任务吗？取消后不会再派给对方执行。", "Cancel this queued task? It will not be dispatched for execution.")
              : tr("确认取消这项进行中的任务吗？", "Cancel this active task?");
      if (!confirm(confirmMsg)) return;
      btn.disabled = true;
      try {
        if (kind === "coordinator") {
          await api.stopCoordinator(cid, {
            ...(coordRootId ? { root_task_id: coordRootId } : {}),
            reason: tr("在任务列表手动停止", "Stopped manually from task list"),
          });
          showToast(tr("已停止协作", "Collaboration stopped"));
        } else if (kind === "workflow" && wfId) {
          await api.cancelWorkflow(wfId, tr("在任务列表终止流程", "Workflow canceled from task list"));
          showToast(tr("已终止流程", "Workflow canceled"));
        } else {
          await cancelThreadFallback(cid, tr("在任务列表取消任务", "Task canceled from task list"));
          showToast(tr("任务已取消", "Task canceled"));
        }
        const jobs = [refreshListsAfterMutation()];
        if (store.selectedThreadId === cid) {
          jobs.push(fetchThreadDetail(cid, { preserveErrorOnFail: true }));
        }
        await Promise.all(jobs);
        await activeRefreshFn?.();
      } catch (err) {
        showToast(err?.message || tr("取消失败", "Failed to cancel"), true);
      } finally {
        if (btn.isConnected !== false) btn.disabled = false;
      }
    });
  });

  scopeEl.querySelectorAll("[data-thread-load-more]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-thread-load-more");
      if (mode === "attention") {
        void loadAttentionBatch({ append: true });
        return;
      }
      if (allListState.windowSize < THREAD_WINDOW_MAX) {
        const nextSize = Math.min(THREAD_WINDOW_MAX, allListState.windowSize + THREAD_WINDOW_STEP);
        allListState.loadingMore = true;
        rerenderIfOnThreads();
        void loadAllWindow(nextSize, { isLoadMore: true, resetOlder: true });
      } else {
        void loadAllOlderPage();
      }
    });
  });

  scopeEl.querySelector("[data-thread-list-retry]")?.addEventListener("click", () => {
    const filter = normalizeThreadFilter(store.threadFilter);
    if (filter === "all") {
      if (allListState.loaded && allListState.windowSize >= THREAD_WINDOW_MAX && allListState.olderItems.length > 0) {
        void loadAllOlderPage();
      } else {
        void loadAllWindow(allListState.windowSize, { isLoadMore: false, resetOlder: true });
      }
      if (!attentionListState.loading && (!attentionListState.loaded || attentionListState.error || attentionListState.stale)) {
        void loadAttentionBatch({ append: false });
      }
    } else {
      void loadAttentionBatch({ append: attentionListState.loaded && attentionListState.extraPagesLoaded > 0 });
    }
  });
}

function syncTabCountsInPlace(container, { tabCounts = null, tabCountsLoaded = true, tabCountsHasMore = false, tabCountsError = "" } = {}) {
  const en = isEn();
  const counts = tabCounts || { active: 0, pending: 0, abnormal: 0 };
  for (const key of ["active", "pending", "abnormal"]) {
    const btn = container.querySelector(`[data-thread-filter="${key}"]`);
    if (!btn) continue;
    const label = key === "active" ? tr("进行中", "Active") : key === "pending" ? tr("待处理", "Pending") : tr("异常", "Issues");
    const c = Number(counts[key] || 0);
    let badgeHtml = "";
    if (!tabCountsLoaded) {
      const tip = tabCountsError
        ? (en ? `Failed to load counts: ${tabCountsError}` : `角标加载失败：${tabCountsError}`)
        : tr("正在统计待关注记录", "Counting records needing attention");
      badgeHtml = `<span class="tl-tab-count is-${key}" title="${escapeHtml(tip)}">…</span>`;
    } else if (tabCountsHasMore) {
      badgeHtml = `<span class="tl-tab-count is-${key}" title="${escapeHtml(tr("还有更多记录未加载，当前仅统计已加载候选", "More records not yet loaded; count reflects loaded candidates only"))}">${c > 0 ? `${c}+` : "…"}</span>`;
    } else if (c > 0) {
      badgeHtml = `<span class="tl-tab-count is-${key}">${c}</span>`;
    }
    btn.innerHTML = `<span>${label}</span>${badgeHtml}`;
  }
}

// 局部刷新左侧列表区，绝不销毁重建 <input data-thread-search> 或滚动容器，保护中文 IME 组字、焦点与阅读位置。
function refreshSidebarBodyOnly(container) {
  const scrollEl = container.querySelector("[data-thread-list-scroll]");
  const s = store.state;
  if (!scrollEl || !s) return;
  const normFilter = normalizeThreadFilter(store.threadFilter);
  const prevScroll = typeof scrollEl.scrollTop === "number" ? scrollEl.scrollTop : (sidebarScrollByView[normFilter] || 0);
  const sidebarFocus = captureSidebarFocusSpec(container);
  const {
    agentMap,
    controllerMap,
    isAttentionView,
    listModel,
    activeListState,
    hasMore,
    loadedCount,
    hasNewUpdates,
    tabCounts,
    tabCountsLoaded,
    tabCountsHasMore,
    tabCountsError,
  } = buildSidebarRenderContext(s);
  const fallbackFirst = listModel.visibleItems[0]?.context_id || "";
  const activeContextId = store.selectedThreadId || fallbackFirst;
  const searchQuery = String(store.threadSearch || "");
  syncTabCountsInPlace(container, { tabCounts, tabCountsLoaded, tabCountsHasMore, tabCountsError });
  const banner = container.querySelector("[data-thread-updates-banner]");
  if (banner) banner.classList?.toggle?.("hidden", !hasNewUpdates);
  scrollEl.innerHTML = renderThreadListBody({
    listModel,
    selectedThreadId: activeContextId,
    searchQuery,
    searchState: backendSearchState,
    listStatus: {
      loaded: activeListState.loaded,
      loading: activeListState.loading,
      error: activeListState.error,
    },
    hasMore,
    loadingMore: activeListState.loadingMore,
    loadedCount,
    isAttentionView,
    agentMap,
    controllerMap,
  });
  scrollEl.scrollTop = prevScroll;
  const clearBtn = container.querySelector("[data-clear-thread-search]");
  clearBtn?.classList?.toggle("hidden", !searchQuery.trim());
  bindSidebarListBodyEvents(scrollEl);
  if (sidebarFocus && sidebarFocus.selector !== "[data-thread-search]") {
    restoreFocusSpec(container, sidebarFocus);
  }
}

function bindSidebarEvents(container) {
  const searchInput = container.querySelector("[data-thread-search]");
  const applySearchValue = (rawVal) => {
    const val = String(rawVal || "");
    store.threadSearch = val;
    const trimmed = val.trim();
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (!trimmed) {
      searchReqSeq += 1;
      backendSearchState = { query: "", loading: false, error: "", results: null };
      refreshSidebarBodyOnly(container);
      return;
    }
    backendSearchState = { query: trimmed, loading: true, error: "", results: null };
    refreshSidebarBodyOnly(container);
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
          refreshSidebarBodyOnly(container);
        })
        .catch((err) => {
          if (seq !== searchReqSeq) return;
          backendSearchState = {
            query: trimmed,
            loading: false,
            error: err?.message || tr("请求失败", "Request failed"),
            results: [],
          };
          refreshSidebarBodyOnly(container);
        });
    }, 250);
  };

  searchInput?.addEventListener("compositionstart", () => {
    isSearchComposing = true;
  });
  searchInput?.addEventListener("compositionend", (e) => {
    isSearchComposing = false;
    applySearchValue(e.target?.value ?? searchInput.value);
  });
  searchInput?.addEventListener("input", (e) => {
    if (isSearchComposing || e.isComposing) return;
    applySearchValue(e.target?.value ?? searchInput.value);
  });

  container.querySelector("[data-clear-thread-search]")?.addEventListener("click", () => {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchReqSeq += 1;
    isSearchComposing = false;
    backendSearchState = { query: "", loading: false, error: "", results: null };
    store.threadSearch = "";
    if (searchInput) {
      searchInput.value = "";
      searchInput.focus?.();
    }
    refreshSidebarBodyOnly(container);
  });

  container.querySelectorAll("[data-thread-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const curFilter = normalizeThreadFilter(store.threadFilter);
      const scrollElNow = container.querySelector("[data-thread-list-scroll]");
      if (scrollElNow && typeof scrollElNow.scrollTop === "number") {
        sidebarScrollByView[curFilter] = scrollElNow.scrollTop;
      }
      const nextFilter = normalizeThreadFilter(btn.getAttribute("data-thread-filter"));
      setState({ threadFilter: nextFilter });
    });
  });

  container.querySelector("[data-thread-back-to-latest]")?.addEventListener("click", () => {
    handleBackToLatest(container);
  });

  const scrollEl = container.querySelector("[data-thread-list-scroll]");
  scrollEl?.addEventListener?.("scroll", () => {
    if (typeof scrollEl.scrollTop === "number") {
      sidebarScrollByView[lastRenderedFilter] = scrollEl.scrollTop;
    }
  });

  bindSidebarListBodyEvents(scrollEl || container);
}

function bindDetailEvents(container, detail, vm, refreshFn) {
  const cid = detail.context_id;
  const reloadThreadAndState = async () => {
    await Promise.all([
      fetchThreadDetail(cid, { preserveErrorOnFail: false }),
      refreshListsAfterMutation(),
    ]);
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

  // 接力给下一位：基于最新有效终态任务打开内联接力选择，提交时调用真实 api.relayTask
  container.querySelector("[data-thread-relay-latest]")?.addEventListener("click", () => {
    openMenuContextId = "";
    const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];
    const latestTerminal =
      [...tasks].reverse().find((t) => t.state === "completed") ||
      [...tasks].reverse().find((t) => t.state === "failed" || t.state === "canceled" || t.state === "rejected");
    if (!latestTerminal) {
      showToast(tr("当前记录暂无可接力的终态任务", "No terminal task available to relay"), true);
      return;
    }
    if (openRelayContextId !== cid || openRelayTaskId !== latestTerminal.id) {
      relayDrafts.delete(cid);
    }
    openRelayContextId = cid;
    openRelayTaskId = latestTerminal.id;
    setState({});
  });

  container.querySelector("[data-thread-relay-cancel]")?.addEventListener("click", () => {
    openRelayContextId = "";
    openRelayTaskId = "";
    relayDrafts.delete(cid);
    setState({});
  });

  const relayFormEl = container.querySelector("[data-thread-relay-form]");
  if (relayFormEl) {
    const relayTaskId = relayFormEl.getAttribute("data-thread-relay-form") || "";
    const getRelayCheckedIds = () =>
      Array.from(relayFormEl.querySelectorAll('input[name="relay_to"]:checked')).map((el) => el.value).filter(Boolean);
    const getRelayPolicy = (toIds, currentValue = "") => {
      const allAgents = store.state?.agents || [];
      const agentById = new Map(allAgents.map((a) => [a.id, a]));
      const selectedAgents = toIds.map((id) => agentById.get(id)).filter(Boolean);
      const missingAgentIds = toIds.filter((id) => !agentById.has(id));
      return resolveWorkspaceFieldPolicy(selectedAgents, {
        currentValue,
        missingAgentIds,
        hintContext: "relay",
      });
    };
    const saveRelayDraft = ({ toIds, workspace }) => {
      const ta = relayFormEl.querySelector('textarea[name="instruction"]');
      relayDrafts.set(cid, {
        taskId: relayTaskId,
        contextId: cid,
        instruction: ta?.value || "",
        toIds,
        workspace,
      });
    };
    const bindRelayWorkspaceSelect = () => {
      relayFormEl.querySelector("[data-thread-relay-workspace]")?.addEventListener("change", (ev) => {
        saveRelayDraft({
          toIds: getRelayCheckedIds(),
          workspace: String(ev.target?.value || "").trim(),
        });
      });
    };
    bindRelayWorkspaceSelect();

    relayFormEl.querySelectorAll('input[name="relay_to"]').forEach((chk) => {
      chk.addEventListener("change", () => {
        const prevDraft = relayDrafts.get(cid);
        const prevIds = new Set(prevDraft?.taskId === relayTaskId ? (prevDraft.toIds || []) : []);
        const wsEl = relayFormEl.querySelector("[data-thread-relay-workspace]");
        const prevWs = wsEl ? String(wsEl.value || "").trim() : String(prevDraft?.workspace || "").trim();
        const nextIds = getRelayCheckedIds();
        const hasOverlap = nextIds.some((id) => prevIds.has(id));
        // 切换为完全不同的目标时清空旧目录，避免把原目标目录带给新成员；增删并行目标时若旧目录不在共有列表也立即清空。
        const nextPolicy = getRelayPolicy(nextIds, "");
        const nextWs =
          hasOverlap &&
          prevWs &&
          !nextPolicy.automatic &&
          !nextPolicy.blocked &&
          nextPolicy.mode !== "hidden" &&
          nextPolicy.workspaces.includes(prevWs)
            ? prevWs
            : "";
        saveRelayDraft({ toIds: nextIds, workspace: nextWs });
        const wsSlot = relayFormEl.querySelector("[data-thread-relay-workspace-slot]");
        if (wsSlot) {
          const rendered = renderWorkspaceFieldContent({
            policy: nextPolicy,
            value: nextWs,
            selectId: "thread-relay-workspace-select",
            name: "workspace",
            extraAttrs: 'data-thread-relay-workspace="1"',
          });
          wsSlot.classList?.toggle?.("hidden", !rendered.visible);
          wsSlot.innerHTML = rendered.html;
          bindRelayWorkspaceSelect();
        }
      });
    });

    relayFormEl.addEventListener("submit", async (e) => {
      e.preventDefault();
      const sourceTaskId = relayFormEl.getAttribute("data-thread-relay-form") || "";
      const to = getRelayCheckedIds();
      const instruction = String(relayFormEl.querySelector('textarea[name="instruction"]')?.value || "").trim();
      const wsEl = relayFormEl.querySelector("[data-thread-relay-workspace]");
      const rawWs = wsEl ? String(wsEl.value || "").trim() : "";
      if (!sourceTaskId) return;
      if (!to.length) {
        showToast(tr("请至少选择一位接力成员", "Please select at least one agent to relay to"), true);
        return;
      }
      const wsPolicy = getRelayPolicy(to, rawWs);
      const wsErr = validateWorkspacePolicyValue(wsPolicy, rawWs);
      if (wsErr) {
        showToast(wsErr, true);
        return;
      }
      const workspace = wsPolicy.automatic || wsPolicy.mode === "hidden" ? "" : rawWs;
      try {
        await api.relayTask(sourceTaskId, {
          to,
          instruction,
          ...(workspace ? { workspace } : {}),
        });
        openRelayContextId = "";
        openRelayTaskId = "";
        relayDrafts.delete(cid);
        showToast(tr("已接力给下一位成员", "Relayed to next agent"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("接力失败", "Relay failed"), true);
      }
    });
  }

  container.querySelector("[data-thread-make-schedule]")?.addEventListener("click", () => {
    openMenuContextId = "";
    const prefill = extractSchedulePrefillFromThread(detail);
    if (!prefill) return;
    resetScheduleModalState("hub", prefill);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: prefill });
  });

  container.querySelector("[data-copy-context-id]")?.addEventListener("click", () => {
    openMenuContextId = "";
    void copyText(cid, tr("已复制记录编号", "Record ID copied"));
    setState({});
  });

  container.querySelector("[data-delete-thread]")?.addEventListener("click", async () => {
    openMenuContextId = "";
    if (!confirm(tr("确认删除整条协作记录吗？将一并清理其下所有任务和附件关联，删除后不可恢复。", "Delete this entire record? All tasks and attachment links under it will be permanently removed."))) return;
    try {
      await api.deleteThread(cid);
      evictDeletedContext(cid);
      for (const t of detail.tasks || []) {
        if (t?.id) replyDrafts.delete(t.id);
      }
      showToast(tr("协作记录已删除", "Record deleted"));
      setState({ selectedThreadId: null, selectedThreadDetail: null });
      await refreshFn?.();
    } catch (err) {
      showToast(err?.message || tr("删除失败", "Failed to delete"), true);
    }
  });

  // 需求与最终答复展开/收起
  container.querySelector("[data-toggle-requirement]")?.addEventListener("click", () => {
    const cur = Boolean(store.threadExpandedRequirement?.[cid]);
    store.threadExpandedRequirement = { ...(store.threadExpandedRequirement || {}), [cid]: !cur };
    setState({});
  });

  container.querySelectorAll("[data-toggle-full-reply]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = btn.getAttribute("data-toggle-full-reply") || "result:main";
      toggleInMapSet("threadExpandedReply", cid, key);
      setState({});
    });
  });

  container.querySelectorAll("[data-toggle-links]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = btn.getAttribute("data-toggle-links") || "links:default";
      toggleInMapSet("threadExpandedLinks", cid, key);
      setState({});
    });
  });

  // 扇出多意见：一键综合
  container.querySelector("[data-fanout-summarize]")?.addEventListener("click", () => {
    const opinions = vm.resultSection?.opinions || [];
    const parts = opinions
      .filter((op) => op.text)
      .map((op) => `### ${op.agentName}\n${op.text}`);
    const prefill = parts.length
      ? (isEn()
          ? `Please synthesize the independent perspectives below, compare agreements and differences, and give a final recommendation:\n\n${parts.join("\n\n")}`
          : `请综合以下各位成员的独立意见，对比异同并给出最终建议：\n\n${parts.join("\n\n")}`)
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

  // 顶部「待你处理」复用共享交互组件（审批/追问/快捷选项/附件队列/重试消红 + 工作流确认/退回/跳过/终止）
  const actionZoneEl = container.querySelector("[data-action-zone]");
  if (actionZoneEl) {
    // 实时保存回复草稿，避免跨线程切换或局部重渲染丢稿
    actionZoneEl.querySelectorAll("[data-reply-form]").forEach((form) => {
      const tid = form.getAttribute("data-reply-form");
      const field = form.querySelector?.('input[name="reply"], textarea[name="body"]');
      field?.addEventListener?.("input", () => {
        if (tid) replyDrafts.set(tid, field.value);
      });
    });
    bindTaskActionEvents(actionZoneEl, {
      reloadFn: reloadThreadAndState,
      filesMap: replyPendingFiles,
      cancelMessage: tr("在任务记录页取消任务", "Task canceled from Tasks view"),
      confirmActionCardCancel: true,
      denyDefaultNote: tr("拒绝", "Denied"),
    });
  }
  const detailShellEl = container.querySelector("[data-thread-detail]") || container;
  bindWorkflowActionEvents(detailShellEl, {
    prefix: "wf",
    reloadFn: reloadThreadAndState,
    cancelSource: tr("任务记录页", "Tasks view"),
  });

  // Coordinator 停止 / 补充要求 / 继续推进
  container.querySelectorAll("[data-coord-stop]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rootId = btn.getAttribute("data-coord-stop") || "";
      if (!confirm(tr("确认停止负责人协作并取消全部在途任务吗？", "Stop leader collaboration and cancel all in-flight tasks?"))) return;
      try {
        await api.stopCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), reason: tr("在任务记录页手动停止", "Stopped manually from Tasks view") });
        showToast(tr("已停止协作", "Collaboration stopped"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("停止失败", "Failed to stop"), true);
      }
    });
  });

  container.querySelectorAll("[data-coord-steer-form]").forEach((form) => {
    const rootId = form.getAttribute("data-coord-root") || "";
    const inp = form.querySelector('input[name="note"]');
    inp?.addEventListener?.("input", () => {
      if (rootId) steerDrafts.set(rootId, inp.value);
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const note = String(inp?.value || "").trim();
      if (!note) {
        showToast(tr("请输入要补充的要求", "Please enter guidance to send"), true);
        return;
      }
      try {
        await api.steerCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), note });
        if (rootId) steerDrafts.delete(rootId);
        showToast(tr("已记录，将在下一轮唤醒时交给负责人", "Saved — will be delivered to the leader on the next round"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("提交失败", "Failed to submit"), true);
      }
    });
  });

  // 详情头部批量取消（并行扇出等多条未结束直派任务）
  container.querySelectorAll("[data-cancel-thread]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const targetCid = btn.getAttribute("data-cancel-thread") || cid;
      const cnt = Number(btn.getAttribute("data-cancel-thread-count") || 0);
      const confirmMsg =
        cnt > 1
          ? (isEn()
              ? `Cancel these ${cnt} active tasks? They will not continue executing.`
              : `确认取消这 ${cnt} 个未结束的任务吗？取消后将不再继续执行。`)
          : tr("确认取消这项记录中的所有未结束任务吗？取消后将不再继续执行。", "Cancel all active tasks in this record? They will not continue executing.");
      if (!confirm(confirmMsg)) return;
      btn.disabled = true;
      try {
        await cancelThreadFallback(targetCid, tr("在任务记录页取消全部任务", "All active tasks canceled from Tasks view"));
        showToast(tr("已取消全部未结束任务", "All active tasks canceled"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("取消失败", "Failed to cancel"), true);
      } finally {
        if (btn.isConnected !== false) btn.disabled = false;
      }
    });
  });

  // 详情头部「取消任务」及过程节点行「取消 / 跳过此节点」（排除已在 actionZoneEl 绑定的按钮，并增加二次确认防误触）
  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    if (actionZoneEl && actionZoneEl.contains(btn)) return;
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const tid = btn.getAttribute("data-cancel-task");
      if (!tid) return;
      const state = btn.getAttribute("data-cancel-task-state") || "";
      const kind = btn.getAttribute("data-cancel-task-kind") || "";
      const isWf = btn.getAttribute("data-cancel-task-wf") === "1";
      const confirmMsg = buildTaskCancelConfirmMessage({ state, kind, isWorkflow: isWf });
      if (!confirm(confirmMsg)) return;
      btn.disabled = true;
      try {
        await api.cancelTask(
          tid,
          kind === "subtask" ? tr("在任务记录页跳过该节点", "Node skipped from Tasks view") : tr("在任务记录页取消任务", "Task canceled from Tasks view")
        );
        showToast(kind === "subtask" ? tr("已跳过此节点", "Node skipped") : tr("任务已取消", "Task canceled"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || (kind === "subtask" ? tr("跳过节点失败", "Failed to skip node") : tr("取消任务失败", "Failed to cancel task")), true);
      } finally {
        if (btn.isConnected !== false) btn.disabled = false;
      }
    });
  });

  container.querySelectorAll("[data-delete-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-delete-task");
      if (!tid) return;
      if (!confirm(tr("确认删除这条任务记录吗？", "Delete this task record?"))) return;
      const isLastTask = (detail.tasks || []).length <= 1 && !detail.pagination?.has_more;
      try {
        await api.deleteTask(tid);
        replyDrafts.delete(tid);
        nodeActivitiesCache.delete(tid);
        showToast(tr("任务记录已删除", "Task deleted"));
        if (isLastTask) {
          evictDeletedContext(cid);
          setState({ selectedThreadId: null, selectedThreadDetail: null });
          await refreshFn?.();
          return;
        }
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("删除任务失败", "Failed to delete task"), true);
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
    const rootId = form.getAttribute("data-coord-continue-form") || "";
    const ta = form.querySelector('textarea[name="instruction"]');
    ta?.addEventListener?.("input", () => {
      if (rootId) continueDrafts.set(rootId, ta.value);
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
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
        showToast(tr("已继续推进协作（+4 轮）", "Collaboration continued (+4 rounds)"));
        await reloadThreadAndState();
      } catch (err) {
        showToast(err?.message || tr("继续推进失败", "Failed to continue collaboration"), true);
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
      if (getExpandedSet(store.threadExpandedNodes, cid).has(tid)) {
        void loadNodeActivities(tid, { contextId: cid, liveCheck: true });
      }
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

  container.querySelectorAll("[data-open-process]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-open-process");
      if (!tid) return;
      toggleInMapSet("threadExpandedNodes", cid, tid);
      if (getExpandedSet(store.threadExpandedNodes, cid).has(tid)) {
        void loadNodeActivities(tid, { contextId: cid, liveCheck: true });
      }
      setState({});
    });
  });

  container.querySelectorAll("[data-retry-node-activities]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-retry-node-activities");
      if (!tid) return;
      void loadNodeActivities(tid, { contextId: cid, force: true });
    });
  });

  container.querySelectorAll("[data-more-node-activities]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const tid = btn.getAttribute("data-more-node-activities");
      if (!tid) return;
      void loadNodeActivities(tid, { contextId: cid, resume: true });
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

export function renderActivityEvidence(evidence) {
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
        return `<a class="activity-evidence-chip" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${tr("文件", "File")} · ${escapeHtml(label)}</a>`;
      }
      const linkHref = String(ev.url || ev.ref || "").trim();
      if ((type === "link" || type === "url") && isSafeHttpUrl(linkHref)) {
        return `<a class="activity-evidence-chip" href="${escapeHtml(linkHref)}" target="_blank" rel="noopener noreferrer">${tr("链接", "Link")} · ${escapeHtml(label)}</a>`;
      }
      const prefix =
        type === "commit"
          ? tr("提交", "Commit")
          : type === "symbol"
            ? tr("符号", "Symbol")
            : type === "path"
              ? tr("路径", "Path")
              : tr("证据", "Evidence");
      return `<span class="activity-evidence-chip mono">${escapeHtml(prefix)} · ${escapeHtml(label)}</span>`;
    })
    .filter(Boolean);
  if (chips.length === 0) return "";
  return `<div class="activity-evidence-row">${chips.join("")}</div>`;
}

export function renderActivityItem(item, agentMap, taskTitleMap = null, opts = {}) {
  const en = isEn();
  const info = classifyProcessActivity(item);
  const isTranscript = item?.source_type === "runtime_transcript";
  const isMilestone = info.category === "milestone";
  const isFinding = info.category === "finding";
  const isSystem = info.category === "system";

  let kindLabel = tr("常规进度", "Progress");
  let kindTone = "";
  let cls = "is-progress";
  if (isMilestone) {
    if (info.milestoneKind === "subagent") {
      if (info.milestoneStatus === "completed") {
        kindLabel = tr("子任务完成", "Subagent Done");
        kindTone = "pill-milestone-done";
        cls = "is-transcript is-milestone is-milestone-done";
      } else if (info.milestoneStatus === "failed") {
        kindLabel = tr("子任务失败", "Subagent Failed");
        kindTone = "pill-milestone-fail";
        cls = "is-transcript is-milestone is-milestone-fail";
      } else if (info.milestoneStatus === "interrupted") {
        kindLabel = tr("子任务中断", "Subagent Interrupted");
        kindTone = "pill-milestone-fail";
        cls = "is-transcript is-milestone is-milestone-fail";
      } else {
        kindLabel = tr("子任务启动", "Subagent Started");
        kindTone = "pill-milestone";
        cls = "is-transcript is-milestone";
      }
    } else if (info.milestoneKind === "todo") {
      kindLabel = tr("计划进度", "Plan Progress");
      kindTone = "pill-milestone";
      cls = "is-transcript is-milestone";
    } else {
      kindLabel = tr("执行里程碑", "Milestone");
      kindTone = "pill-milestone";
      cls = "is-transcript is-milestone";
    }
  } else if (isTranscript) {
    kindLabel = tr("助手执行过程摘录", "Execution Excerpt");
    kindTone = "pill-transcript";
    cls = "is-transcript";
  } else if (isFinding) {
    kindLabel = tr("关键发现", "Key Finding");
    kindTone = "pill-warning";
    cls = "is-finding";
  } else if (isSystem) {
    kindLabel = tr("系统事件", "System Event");
    kindTone = "pill-primary";
    cls = "is-system";
  }

  const actorId = String(item?.actor_id || item?.actor_agent_id || "").trim();
  const actorAgent = actorId && agentMap
    ? (typeof agentMap.get === "function" ? agentMap.get(actorId) : agentMap[actorId])
    : null;
  const actor = isTranscript
    ? (actorId ? agentDisplayName(actorAgent, actorId) : tr("助手", "Agent"))
    : isSystem && (!actorId || actorId === "system" || actorId === "hub")
      ? tr("Hub 系统", "Hub System")
      : (actorId ? agentDisplayName(actorAgent, actorId) : (isSystem ? tr("Hub 系统", "Hub System") : tr("未知成员", "Unknown Agent")));
  const taskId = String(item?.task_id || "").trim();
  const rawTitle = !opts?.compactInNode && taskId && taskTitleMap
    ? (typeof taskTitleMap.get === "function" ? taskTitleMap.get(taskId) : taskTitleMap[taskId])
    : "";
  const taskTitle = String(rawTitle || "").trim();
  const taskTitleChip = taskTitle
    ? `<span class="muted truncate" style="max-width:220px" title="${escapeHtml(taskId ? `${taskTitle} (${taskId})` : taskTitle)}">${escapeHtml(taskTitle)}</span>`
    : "";
  const createdAtMs = parseActivityTimeMs(item?.created_at);
  const tMeta = isTranscript && item?.transcript_meta && typeof item.transcript_meta === "object"
    ? item.transcript_meta
    : null;
  const seqPrefix = tMeta && typeof tMeta.seq === "number" ? (en ? `#${tMeta.seq + 1}` : `顺序 #${tMeta.seq + 1}`) : "";
  const exactTime = Number.isFinite(createdAtMs) ? formatDateTime(createdAtMs) : "";
  const clockTime = Number.isFinite(createdAtMs) ? formatClockTime(createdAtMs) : "";
  let timeText = Number.isFinite(createdAtMs) ? formatRelativeTime(createdAtMs) : "";
  let timeTitle = exactTime;
  if (isTranscript) {
    if (tMeta?.time_source === "captured") {
      timeText = exactTime
        ? (en
            ? `${seqPrefix ? `${seqPrefix} · ` : ""}Captured at ${exactTime}`
            : `${seqPrefix ? `${seqPrefix} · ` : ""}采集于 ${exactTime}`)
        : seqPrefix;
      timeTitle = exactTime
        ? (en ? `Captured time (source message had no timestamp): ${exactTime}` : `采集时间（原消息无时间戳）：${exactTime}`)
        : tr("原消息无时间戳", "Source message had no timestamp");
    } else if (clockTime) {
      // 有准确原消息时间戳时直接展示时刻与相对时间，避免工作态里程碑与终态摘录各自从 #1 起号导致混排撞号。
      timeText = timeText ? `${clockTime} · ${timeText}` : clockTime;
      timeTitle = exactTime ? (en ? `Message time: ${exactTime}` : `消息时间：${exactTime}`) : "";
    } else if (seqPrefix) {
      timeText = seqPrefix;
    }
  }
  return `
    <div class="activity-item ${cls}"${taskId ? ` data-task-id="${escapeHtml(taskId)}" title="${en ? `Task ${escapeHtml(taskId)}` : `任务 ${escapeHtml(taskId)}`}"` : ""}>
      <div class="activity-item-head">
        <span class="pill ${kindTone}">${escapeHtml(kindLabel)}</span>
        ${tMeta?.partial ? `<span class="pill">${tr("部分记录", "Partial")}</span>` : ""}
        <strong class="activity-actor">${escapeHtml(actor)}</strong>
        ${taskTitleChip}
        <span class="muted activity-time" title="${escapeHtml(timeTitle)}">${escapeHtml(timeText)}</span>
      </div>
      ${
        isMilestone || isSystem
          ? `<div class="activity-item-body">${escapeHtml(localizeHubSystemText(item?.body || ""))}</div>`
          : `<div class="activity-item-body">${escapeHtml(item?.body || "")}</div>`
      }
      ${isTranscript ? "" : renderActivityEvidence(item?.evidence)}
    </div>
  `;
}

registerUiModule("threads", {
  invalidateTaskActivitiesCache,
  notifyThreadsLiveUpdate,
  resetThreadsViewState,
});
