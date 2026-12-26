import { api } from "./api.js";
import { renderAddModal, resetAddModalState } from "./components/add-modal.js";
import { renderAddWorkerModal } from "./components/add-worker-modal.js";
import { refreshAgentDrawerStatus, renderAgentDrawer } from "./components/agent-drawer.js";
import { clearDeviceDrawerCache, refreshDeviceDrawerStatus, renderDeviceDrawer } from "./components/device-drawer.js";
import { renderDispatchModal, resetDispatchModalState } from "./components/dispatch-modal.js";
import { clearScheduleDrawerCache, refreshScheduleDrawerStatus, renderScheduleDrawer } from "./components/schedule-drawer.js";
import { renderScheduleModal, resetScheduleModalState } from "./components/schedule-modal.js";
import { renderSettingsDrawer, resetSettingsCache } from "./components/settings-drawer.js";
import { updateWorkflowActionDisabledState } from "./components/workflow-actions.js";
import { mountLocalNodePanel } from "./components/local-node-panel.js";
import { setState, store, subscribe } from "./state.js";
import { computeHomeBadgeInfo } from "./home-view-model.js";
import { applyStaticShellTranslations, initLocale, onLocaleChange, toggleLocale, tr } from "./i18n.js";
import { uiIcon } from "./icons.js";
import { classifySseRefresh, computeReconnectDelayMs } from "./live-sync.js";
import { bindBackdropClose, showToast } from "./utils.js";
import { renderAgentsView } from "./views/agents.js";
import {
  clearHomeTransientState,
  renderHomeView,
  resetHomePagingCache,
  restoreHomeScrollPosition,
  saveHomeScrollPosition,
  updateHomeSyncBanner,
} from "./views/home.js";
import { isSchedulePanelOpen, renderSchedulesView } from "./views/schedules.js";
import {
  invalidateTaskActivitiesCache,
  notifyThreadsLiveUpdate,
  renderThreadsView,
  resetThreadsViewState,
} from "./views/threads.js";

const mainEl = document.getElementById("main-view");
const drawerRoot = document.getElementById("drawer-root");
const modalRoot = document.getElementById("modal-root");
const loginOverlay = document.getElementById("login-overlay");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const livePill = document.getElementById("live-pill");
const logoutBtn = document.getElementById("btn-logout");
const actionBadge = document.getElementById("nav-action-badge");
const themeBtn = document.getElementById("btn-theme-toggle");
const langBtn = document.getElementById("btn-lang-toggle");
const loginLangBtn = document.getElementById("login-lang-toggle");

function effectiveTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "dark" || explicit === "light") return explicit;
  return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function syncThemeButton() {
  if (!themeBtn) return;
  const dark = effectiveTheme() === "dark";
  themeBtn.innerHTML = dark
    ? `${uiIcon("sun")}<span class="btn-label">${tr("浅色", "Light")}</span>`
    : `${uiIcon("moon")}<span class="btn-label">${tr("深色", "Dark")}</span>`;
}

function toggleTheme() {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("ah_theme", next);
  } catch {}
  syncThemeButton();
}

initLocale();
applyStaticShellTranslations();
syncThemeButton();
themeBtn?.addEventListener("click", toggleTheme);
langBtn?.addEventListener("click", () => toggleLocale());
loginLangBtn?.addEventListener("click", () => toggleLocale());
window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", syncThemeButton);

let pollSeq = 0;
let liveSyncGen = 0;
let pollingStarted = false;
let eventStreamHandle = null;
let sseReconnectAttempt = 0;
let sseReconnectTimer = null;
let refreshTimer = null;
let pendingThreadRefresh = false;
let lastRenderedMainTab = "";
let lastRenderedModalKey = "";
let lastRenderedDrawerKey = "";
const staleTabs = new Set();

let pendingContextIds = new Set();
let pendingOnlyProgress = true;
let pendingReconnected = false;

async function refreshState({ refreshThread = true, contextIds = null, onlyProgress = false, reconnected = false } = {}) {
  const wasDisconnected = !store.pollConnected;
  // 在发起请求前清空已跳过标记，防止请求在途期间新跳过的视图事件在返回后被误清空
  staleTabs.clear();
  let data;
  try {
    data = await api.state();
  } catch (err) {
    // 仅在有效会话且非 401 时把待刷新上下文并回队列并直发一次独立线程通知，不启动自动重试定时器
    if (err?.status !== 401 && store.state && !(store.session?.auth_required && !store.session?.authenticated)) {
      if (refreshThread) pendingThreadRefresh = true;
      if (reconnected) pendingReconnected = true;
      if (!onlyProgress) pendingOnlyProgress = false;
      if (Array.isArray(contextIds)) {
        for (const cid of contextIds) {
          if (cid) pendingContextIds.add(String(cid));
        }
      }
      if (refreshThread || (Array.isArray(contextIds) && contextIds.length) || reconnected) {
        notifyThreadsLiveUpdate({
          contextIds: Array.isArray(contextIds) ? contextIds : [],
          onlyProgress,
          reconnected,
        });
      }
    }
    throw err;
  }
  pollSeq = Math.max(pollSeq, Number(data.seq || 0));
  if (wasDisconnected) resetHomePagingCache();
  const effReconnected = Boolean(wasDisconnected || reconnected);
  setState({
    state: data,
    hasSyncedOnce: true,
    lastSyncedAt: Date.now(),
    pollConnected: true,
  });
  if (refreshThread || contextIds || effReconnected) {
    notifyThreadsLiveUpdate({
      contextIds: Array.isArray(contextIds) ? contextIds : [],
      onlyProgress,
      reconnected: effReconnected,
    });
  }
}

function scheduleRefreshState({ refreshThread = false, contextIds = [], onlyProgress = false, reconnected = false } = {}) {
  if (refreshThread) pendingThreadRefresh = true;
  if (reconnected) pendingReconnected = true;
  if (!onlyProgress) pendingOnlyProgress = false;
  for (const cid of contextIds) {
    if (cid) pendingContextIds.add(String(cid));
  }
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const needThread = pendingThreadRefresh;
    const ids = [...pendingContextIds];
    const progOnly = pendingOnlyProgress;
    const recon = pendingReconnected;
    pendingThreadRefresh = false;
    pendingContextIds.clear();
    pendingOnlyProgress = true;
    pendingReconnected = false;
    void refreshState({
      refreshThread: needThread,
      contextIds: ids,
      onlyProgress: progOnly,
      reconnected: recon,
    }).catch(() => {});
  }, 120);
}

function stopLiveSync() {
  liveSyncGen += 1;
  pollingStarted = false;
  sseReconnectAttempt = 0;
  staleTabs.clear();
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  pendingThreadRefresh = false;
  pendingContextIds.clear();
  pendingOnlyProgress = true;
  pendingReconnected = false;
  if (eventStreamHandle) {
    eventStreamHandle.close();
    eventStreamHandle = null;
  }
}

function renderAll() {
  // 导航与角标
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === store.activeTab);
  });

  const badge = store.state
    ? computeHomeBadgeInfo(store.state, {
        pollConnected: store.pollConnected,
        hasSyncedOnce: store.hasSyncedOnce !== false,
        lastSyncedAt: store.lastSyncedAt || 0,
      })
    : { count: 0, text: "", title: "" };
  actionBadge.textContent = badge.text || String(badge.count || 0);
  actionBadge.title = badge.title || "";
  actionBadge.classList.toggle("hidden", badge.count === 0);

  if (store.pollConnected) {
    livePill.innerHTML = `<span class="dot dot-online"></span><span class="btn-label">${tr("实时同步", "Live")}</span>`;
  } else {
    livePill.innerHTML = `<span class="dot dot-paused"></span><span class="btn-label">${tr("重连中...", "Reconnecting...")}</span>`;
  }

  if (!store.state) return;

  // 若用户正在页面内输入框输入回复，或正在定时面板中填写表单，暂缓重绘主区域以免丢失草稿；切换 Tab 时立刻渲染
  const activeTag = document.activeElement?.tagName;
  const editingInMain =
    mainEl.contains(document.activeElement) && (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT");
  const tabChanged = store.activeTab !== lastRenderedMainTab;
  const editingInSchedulePanel = store.activeTab === "schedules" && isSchedulePanelOpen() && !tabChanged;

  if (tabChanged && lastRenderedMainTab === "home") {
    saveHomeScrollPosition();
  }

  if (tabChanged || (!editingInMain && !editingInSchedulePanel)) {
    lastRenderedMainTab = store.activeTab;
    if (tabChanged && staleTabs.has(store.activeTab)) {
      staleTabs.delete(store.activeTab);
      scheduleRefreshState({ refreshThread: store.activeTab === "threads" });
    }
    if (store.activeTab === "home") {
      renderHomeView(mainEl, refreshState);
      if (tabChanged) restoreHomeScrollPosition();
    } else if (store.activeTab === "agents") renderAgentsView(mainEl, refreshState);
    else if (store.activeTab === "threads") renderThreadsView(mainEl, refreshState, { reentered: tabChanged });
    else if (store.activeTab === "schedules") renderSchedulesView(mainEl, refreshState);
  } else if (editingInMain && store.activeTab === "home") {
    // 正在首页输入时原地更新断线/截断横幅和按钮禁用态，不重建输入框打断 IME。
    updateHomeSyncBanner(mainEl);
  } else if (editingInMain && store.activeTab === "threads") {
    // 正在任务记录页输入时原地同步协作按钮禁用态，不重建输入框也不打断 IME。
    updateWorkflowActionDisabledState(mainEl, { prefix: "wf", pollConnected: store.pollConnected });
  }

  const nextDrawerKey = store.showLocalNodeDrawer
    ? "local-node"
    : store.showSettingsDrawer
      ? "settings"
      : store.selectedScheduleKey
        ? `schedule:${store.selectedScheduleKey}:${store.scheduleDrawerTab || "run"}`
        : store.selectedDeviceId
          ? `device:${store.selectedDeviceId}`
          : store.selectedAgentId
            ? `agent:${store.selectedAgentId}`
            : "";
  if (!nextDrawerKey) {
    if (lastRenderedDrawerKey === "settings") resetSettingsCache();
    if (lastRenderedDrawerKey.startsWith("schedule:")) clearScheduleDrawerCache();
    if (lastRenderedDrawerKey.startsWith("device:")) clearDeviceDrawerCache();
    lastRenderedDrawerKey = "";
    drawerRoot.innerHTML = "";
  } else if (nextDrawerKey !== lastRenderedDrawerKey) {
    if (lastRenderedDrawerKey === "settings") resetSettingsCache();
    if (lastRenderedDrawerKey.startsWith("device:")) clearDeviceDrawerCache();
    if (lastRenderedDrawerKey.startsWith("schedule:")) {
      const prevSchKey = lastRenderedDrawerKey.split(":").slice(1, -1).join(":");
      const nextSchKey = nextDrawerKey.startsWith("schedule:")
        ? nextDrawerKey.split(":").slice(1, -1).join(":")
        : "";
      if (prevSchKey && prevSchKey !== nextSchKey) {
        clearScheduleDrawerCache();
      }
    }
    lastRenderedDrawerKey = nextDrawerKey;
    if (store.showLocalNodeDrawer) {
      drawerRoot.innerHTML = `
        <div class="drawer-backdrop" data-local-node-backdrop>
          <aside class="drawer-panel" style="max-width:760px;width:94vw">
            <div class="row-between" style="margin-bottom:14px">
              <div>
                <h2 style="margin:0;font-size:18px">${tr("本机节点管理（Hub 同机合流）", "Local Node Management (Same-Host Hub)")}</h2>
                <div class="muted" style="font-size:12px">${tr("仅限本机回环地址可写 · 覆盖连接、离线体检/日志、本机 Workers 与 T3/iMessage 授权", "Loopback write only · Connection, offline doctor/logs, local workers, and T3/iMessage authorization")}</div>
              </div>
              <button class="btn btn-ghost btn-sm" id="local-node-drawer-close" type="button">${tr("关闭", "Close")}</button>
            </div>
            <div id="local-node-drawer-body"></div>
          </aside>
        </div>
      `;
      const closeLocalNode = () => {
        if (location.hash === "#local-node") {
          history.replaceState(null, "", location.pathname + location.search);
        }
        setState({ showLocalNodeDrawer: false });
      };
      bindBackdropClose(drawerRoot.querySelector("[data-local-node-backdrop]"), closeLocalNode);
      drawerRoot.querySelector("#local-node-drawer-close")?.addEventListener("click", closeLocalNode);
      mountLocalNodePanel(drawerRoot.querySelector("#local-node-drawer-body"), {
        apiBase: "/api/v1/local-node",
        mode: "hub",
        onChanged: () => void refreshState(),
      });
    } else if (store.showSettingsDrawer) renderSettingsDrawer(drawerRoot, refreshState);
    else if (store.selectedScheduleKey) renderScheduleDrawer(drawerRoot, refreshState);
    else if (store.selectedDeviceId) renderDeviceDrawer(drawerRoot, refreshState);
    else renderAgentDrawer(drawerRoot, refreshState);
  } else if (store.selectedScheduleKey && !store.showSettingsDrawer) {
    refreshScheduleDrawerStatus(drawerRoot, refreshState);
  } else if (store.selectedDeviceId && !store.showSettingsDrawer) {
    refreshDeviceDrawerStatus(drawerRoot);
  } else if (store.selectedAgentId && !store.showSettingsDrawer) {
    refreshAgentDrawerStatus(drawerRoot);
  }

  const nextModalKey = store.showAddModal
    ? `add:${store.showAddModal}`
    : store.showAddWorkerDeviceId
      ? `worker:${store.showAddWorkerDeviceId}`
      : store.showScheduleModal
        ? `schedule-modal:${store.showScheduleModal}`
        : store.showDispatchModal
          ? `dispatch:${store.dispatchMode}:${store.dispatchContextId}:${(store.dispatchPreselect || []).join(",")}:${store.dispatchGoalPrefill || ""}`
          : "";
  if (!nextModalKey) {
    lastRenderedModalKey = "";
    modalRoot.innerHTML = "";
  } else if (nextModalKey !== lastRenderedModalKey) {
    lastRenderedModalKey = nextModalKey;
    if (store.showAddModal) renderAddModal(modalRoot, refreshState);
    else if (store.showAddWorkerDeviceId) renderAddWorkerModal(modalRoot, refreshState);
    else if (store.showScheduleModal) renderScheduleModal(modalRoot, refreshState);
    else if (store.showDispatchModal) renderDispatchModal(modalRoot, refreshState);
  }
}

subscribe(renderAll);

let localeReloadSeq = 0;

onLocaleChange(() => {
  applyStaticShellTranslations();
  syncThemeButton();
  // 强制重绘当前视图、抽屉和弹窗，并在已登录状态下按新语言刷新模板与预设
  lastRenderedMainTab = "";
  lastRenderedDrawerKey = "";
  lastRenderedModalKey = "";
  renderAll();
  if (store.state && (!store.session?.auth_required || store.session?.authenticated)) {
    const reqSeq = ++localeReloadSeq;
    const reqLocale = getLocale();
    void Promise.all([
      api.templates().catch(() => null),
      api.workerPresets().catch(() => null),
    ]).then(([tplRes, presetRes]) => {
      if (reqSeq !== localeReloadSeq || getLocale() !== reqLocale) return;
      const patch = {};
      if (tplRes?.templates) patch.templates = tplRes.templates;
      if (presetRes?.presets) patch.workerPresets = presetRes.presets;
      if (Object.keys(patch).length) {
        lastRenderedDrawerKey = "";
        lastRenderedModalKey = "";
        setState(patch);
      }
    });
  }
});

async function startLongPollLoop(gen = liveSyncGen) {
  if (pollingStarted || eventStreamHandle || gen !== liveSyncGen) return;
  pollingStarted = true;
  while (pollingStarted && gen === liveSyncGen && !eventStreamHandle) {
    try {
      const res = await api.poll(pollSeq, 30);
      if (!pollingStarted || gen !== liveSyncGen || eventStreamHandle) return;
      const wasDisconnected = !store.pollConnected;
      if (wasDisconnected) {
        resetHomePagingCache();
        setState({ pollConnected: true });
      }
      // 恢复连接后无条件重新核对一次状态（即便 seq 未变，在线态或审批状态也可能已过期）
      if (wasDisconnected || res?.woke || Number(res?.seq || 0) > pollSeq) {
        pollSeq = Math.max(pollSeq, Number(res?.seq || 0));
        await refreshState();
      }
    } catch (err) {
      if (!pollingStarted || gen !== liveSyncGen || eventStreamHandle) return;
      if (err?.status === 401) {
        stopLiveSync();
        clearHomeTransientState();
        resetThreadsViewState();
        setState({ state: null, hasSyncedOnce: false, lastSyncedAt: 0, selectedThreadId: null, selectedThreadDetail: null });
        loginOverlay.classList.remove("hidden");
        return;
      }
      setState({ pollConnected: false });
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function scheduleSseReconnect(gen = liveSyncGen) {
  if (sseReconnectTimer || eventStreamHandle || gen !== liveSyncGen) return;
  const delayMs = computeReconnectDelayMs(sseReconnectAttempt);
  sseReconnectAttempt += 1;
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    if (gen !== liveSyncGen || eventStreamHandle) return;
    if (store.session?.auth_required && !store.session?.authenticated) return;
    openEventStream();
  }, delayMs);
}

function openEventStream() {
  if (eventStreamHandle) return true;
  const gen = liveSyncGen;
  const conn = api.connectEvents?.({
    onReady: (payload) => {
      if (gen !== liveSyncGen) return;
      sseReconnectAttempt = 0;
      if (sseReconnectTimer) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
      }
      // SSE 恢复后立即停掉降级中的长轮询，防止双通道重复拉流
      pollingStarted = false;
      const wasDisconnected = !store.pollConnected;
      if (wasDisconnected) {
        resetHomePagingCache();
        setState({ pollConnected: true });
      }
      const nextSeq = Number(payload?.seq || 0);
      if (nextSeq > pollSeq) pollSeq = nextSeq;
      // 重连恢复后无论 seq 是否变化均自动核对，防止漏掉仅依赖时间/内存态的变化或过期审批
      if (wasDisconnected) scheduleRefreshState({ refreshThread: true, reconnected: true });
    },
    onDelta: (payload) => {
      if (gen !== liveSyncGen) return;
      sseReconnectAttempt = 0;
      if (!store.pollConnected) setState({ pollConnected: true });
      const nextSeq = Number(payload?.seq || 0);
      if (nextSeq > pollSeq) pollSeq = nextSeq;
      const events = Array.isArray(payload?.events) ? payload.events : [];
      const plan = classifySseRefresh({
        events,
        activeTab: store.activeTab,
        selectedThreadId: store.selectedThreadId,
        selectedAgentId: store.selectedAgentId,
        selectedDeviceId: store.selectedDeviceId,
        selectedScheduleKey: store.selectedScheduleKey,
        showSettingsDrawer: store.showSettingsDrawer,
      });
      if (Array.isArray(plan.activityUpdates) && plan.activityUpdates.length > 0) {
        for (const upd of plan.activityUpdates) {
          invalidateTaskActivitiesCache(upd);
        }
      }
      if (!plan.shouldRefreshState && !plan.shouldRefreshThread) {
        for (const tab of plan.skippedForTabs) staleTabs.add(tab);
        return;
      }
      const eventContextIds = events.map((ev) => ev?.contextId || ev?.context_id).filter(Boolean);
      const onlyProgress = events.length > 0 && events.every((ev) => {
        const tp = String(ev?.type || "").trim();
        return tp === "task.progress" || tp === "agent.heartbeat";
      });
      scheduleRefreshState({
        refreshThread: plan.shouldRefreshThread,
        contextIds: eventContextIds,
        onlyProgress,
      });
    },
    onError: () => {
      if (gen !== liveSyncGen) return;
      setState({ pollConnected: false });
      if (eventStreamHandle) {
        eventStreamHandle.close();
        eventStreamHandle = null;
      }
      void api.session().then((sess) => {
        if (gen !== liveSyncGen || eventStreamHandle) return;
        if (sess?.auth_required && !sess?.authenticated) {
          stopLiveSync();
          clearHomeTransientState();
          resetThreadsViewState();
          setState({ state: null, hasSyncedOnce: false, lastSyncedAt: 0, selectedThreadId: null, selectedThreadDetail: null });
          loginOverlay.classList.remove("hidden");
          return;
        }
        scheduleSseReconnect(gen);
        void startLongPollLoop(gen);
      }).catch(() => {
        if (gen !== liveSyncGen || eventStreamHandle) return;
        scheduleSseReconnect(gen);
        void startLongPollLoop(gen);
      });
    },
  });
  if (conn) {
    eventStreamHandle = conn;
    return true;
  }
  return false;
}

function startLiveSync() {
  if (eventStreamHandle || pollingStarted) return;
  if (!openEventStream()) {
    void startLongPollLoop();
  }
}

// 浏览器切到离线时，已有 SSE 可能迟迟不报错，先暂停提交并等待重新同步。
window.addEventListener("offline", () => {
  if (store.state) setState({ pollConnected: false });
});

window.addEventListener("online", () => {
  if (!store.state || (store.session?.auth_required && !store.session?.authenticated)) return;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  sseReconnectAttempt = 0;
  if (!eventStreamHandle) openEventStream();
  scheduleRefreshState({ refreshThread: store.activeTab === "threads" });
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!store.state || (store.session?.auth_required && !store.session?.authenticated)) return;
  if (!eventStreamHandle) {
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    sseReconnectAttempt = 0;
    openEventStream();
  }
  scheduleRefreshState({ refreshThread: store.activeTab === "threads" });
});

function syncHashDrawer() {
  if (location.hash === "#local-node") {
    setState({
      showLocalNodeDrawer: true,
      showSettingsDrawer: false,
      selectedAgentId: null,
      selectedDeviceId: null,
      selectedScheduleKey: null,
    });
  }
}

window.addEventListener("hashchange", syncHashDrawer);

async function bootApp() {
  const qs = new URLSearchParams(location.search);
  const deepThread = qs.get("thread");
  if (deepThread) {
    store.activeTab = "threads";
    store.selectedThreadId = deepThread;
  }
  if (location.hash === "#local-node") {
    store.showLocalNodeDrawer = true;
  }

  const sess = await api.session();
  if (sess?.locale) {
    initLocale({ hubDefaultLocale: sess.locale });
    applyStaticShellTranslations();
    syncThemeButton();
  }
  setState({ session: sess });
  logoutBtn.classList.toggle("hidden", !sess.auth_required || !sess.authenticated);

  if (sess.auth_required && !sess.authenticated) {
    loginOverlay.classList.remove("hidden");
    return;
  }

  loginOverlay.classList.add("hidden");
  const [tplRes, presetRes] = await Promise.all([
    api.templates().catch(() => ({ templates: [] })),
    api.workerPresets().catch(() => ({ presets: [] })),
    refreshState(),
  ]);
  setState({
    templates: tplRes.templates || [],
    workerPresets: presetRes.presets || [],
  });
  startLiveSync();
}

document.querySelectorAll(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    setState({ activeTab: btn.getAttribute("data-tab") });
  });
});

document.getElementById("btn-open-settings")?.addEventListener("click", () => {
  setState({ showSettingsDrawer: true, selectedAgentId: null, selectedDeviceId: null });
});

document.getElementById("btn-open-add")?.addEventListener("click", () => {
  resetAddModalState("agent");
  setState({ showAddModal: "agent", showDispatchModal: false, showSettingsDrawer: false });
});

document.getElementById("btn-open-dispatch")?.addEventListener("click", () => {
  resetDispatchModalState();
  setState({
    showDispatchModal: true,
    showAddModal: null,
    dispatchMode: "quick",
    dispatchPreselect: [],
    dispatchContextId: "",
    dispatchGoalPrefill: "",
  });
});

loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.classList.add("hidden");
  const token = document.getElementById("login-token-input")?.value?.trim();
  try {
    await api.login(token);
    clearHomeTransientState();
    resetThreadsViewState();
    setState({ selectedThreadId: null, selectedThreadDetail: null });
    await bootApp();
    showToast(tr("登录成功", "Signed in"));
  } catch (err) {
    loginError.textContent = err.message || tr("登录失败", "Sign-in failed");
    loginError.classList.remove("hidden");
  }
});

logoutBtn?.addEventListener("click", async () => {
  await api.logout().catch(() => {});
  stopLiveSync();
  clearHomeTransientState();
  resetThreadsViewState();
  setState({ state: null, hasSyncedOnce: false, lastSyncedAt: 0, selectedThreadId: null, selectedThreadDetail: null });
  await bootApp();
});

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  {
    if (store.showAddModal || store.showAddWorkerDeviceId || store.showDispatchModal || store.showScheduleModal) {
      resetDispatchModalState();
      resetScheduleModalState("hub", null);
      setState({
        showAddModal: null,
        showAddWorkerDeviceId: null,
        showScheduleModal: null,
        scheduleModalPrefill: null,
        showDispatchModal: false,
        dispatchMode: "quick",
        dispatchPreselect: [],
        dispatchContextId: "",
        dispatchGoalPrefill: "",
      });
    } else if (store.showLocalNodeDrawer || store.showSettingsDrawer || store.selectedAgentId || store.selectedDeviceId || store.selectedScheduleKey) {
      if (store.showLocalNodeDrawer && location.hash === "#local-node") {
        history.replaceState(null, "", location.pathname + location.search);
      }
      setState({ showLocalNodeDrawer: false, showSettingsDrawer: false, selectedAgentId: null, selectedDeviceId: null, selectedScheduleKey: null });
    }
  }
});

void bootApp();
