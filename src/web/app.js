import { api, setApiCsrfToken } from "./api.js";
import { clearPendingModalResets, consumeModalReset, getUiModule, isHostedDevicesEnabled, isHostedMode, requestModalReset, setState, store, subscribe } from "./state.js";
import { computeHomeBadgeInfo } from "./home-view-model.js";
import { applyStaticShellTranslations, getLocale, initLocale, onLocaleChange, toggleLocale, tr } from "./i18n.js";
import { uiIcon } from "./icons.js";
import { applyInlineTaskProgressEvents, classifySseRefresh, computeReconnectDelayMs } from "./live-sync.js";
import { bindBackdropClose, showToast } from "./utils.js";
import {
  clearHomeTransientState,
  patchHomeTaskProgressDom,
  renderHomeView,
  resetHomePagingCache,
  restoreHomeScrollPosition,
  saveHomeScrollPosition,
  updateHomeSyncBanner,
} from "./views/home.js";

// 按需懒加载与 Promise 缓存；失败时自动清除缓存以便网络抖动后重试。
const lazyModuleCache = new Map();
const lazyModuleLoaded = new Map();
function loadLazy(key, loader) {
  if (lazyModuleLoaded.has(key)) return Promise.resolve(lazyModuleLoaded.get(key));
  if (lazyModuleCache.has(key)) return lazyModuleCache.get(key);
  const p = loader()
    .then((mod) => {
      lazyModuleLoaded.set(key, mod);
      return mod;
    })
    .catch((err) => {
      lazyModuleCache.delete(key);
      throw err;
    });
  lazyModuleCache.set(key, p);
  return p;
}

const LAZY_LOADERS = {
  "view:agents": () => import("./views/agents.js"),
  "view:threads": () => import("./views/threads.js"),
  "view:schedules": () => import("./views/schedules.js"),
  "drawer:local-node": () => import("./components/local-node-panel.js"),
  "drawer:settings": () => import("./components/settings-drawer.js"),
  "drawer:schedule": () => import("./components/schedule-drawer.js"),
  "drawer:device": () => import("./components/device-drawer.js"),
  "drawer:agent": () => import("./components/agent-drawer.js"),
  "modal:add": () => import("./components/add-modal.js"),
  "modal:worker": () => import("./components/add-worker-modal.js"),
  "modal:schedule": () => import("./components/schedule-modal.js"),
  "modal:dispatch": () => import("./components/dispatch-modal.js"),
};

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
const addTopBtn = document.getElementById("btn-open-add");

function redirectToHostedLogin() {
  try {
    if (typeof window !== "undefined" && window.location && typeof window.location.replace === "function") {
      window.location.replace("/_cloud/login");
      return;
    }
    if (typeof location !== "undefined") {
      location.href = "/_cloud/login";
    }
  } catch {}
}

function handleUnauthenticatedSession(sess = store.session) {
  resetSessionUiState();
  if (isHostedMode(sess)) {
    loginOverlay?.classList?.add("hidden");
    redirectToHostedLogin();
    return;
  }
  loginOverlay?.classList?.remove("hidden");
}

function syncHostedShellChrome() {
  if (!addTopBtn) return;
  if (isHostedMode() && !isHostedDevicesEnabled()) {
    const txt = tr("接入助手", "Connect Agent");
    addTopBtn.title = txt;
    addTopBtn.setAttribute("aria-label", txt);
    const lbl = addTopBtn.querySelector?.(".btn-label");
    if (lbl) lbl.textContent = txt;
  }
}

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
let mainRenderGen = 0;
let drawerRenderGen = 0;
let modalRenderGen = 0;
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
        getUiModule("threads")?.notifyThreadsLiveUpdate?.({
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
    getUiModule("threads")?.notifyThreadsLiveUpdate?.({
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
  mainRenderGen += 1;
  drawerRenderGen += 1;
  modalRenderGen += 1;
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

function resetSessionUiState() {
  stopLiveSync();
  clearHomeTransientState();
  getUiModule("threads")?.resetThreadsViewState?.();
  getUiModule("settings-drawer")?.resetCache?.();
  getUiModule("schedule-drawer")?.clearCache?.();
  getUiModule("device-drawer")?.clearCache?.();
  clearPendingModalResets();
  lastRenderedMainTab = "";
  lastRenderedDrawerKey = "";
  lastRenderedModalKey = "";
  if (drawerRoot) drawerRoot.innerHTML = "";
  if (modalRoot) modalRoot.innerHTML = "";
  if (mainEl) mainEl.innerHTML = "";
  setState({
    state: null,
    hasSyncedOnce: false,
    lastSyncedAt: 0,
    selectedThreadId: null,
    selectedThreadDetail: null,
    selectedAgentId: null,
    selectedDeviceId: null,
    selectedScheduleKey: null,
    scheduleDrawerTab: "run",
    showSettingsDrawer: false,
    showLocalNodeDrawer: false,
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
  const editingInSchedulePanel =
    store.activeTab === "schedules" &&
    Boolean(getUiModule("schedules")?.isSchedulePanelOpen?.()) &&
    !tabChanged;

  if (tabChanged && lastRenderedMainTab === "home") {
    saveHomeScrollPosition();
  }

  if (tabChanged || (!editingInMain && !editingInSchedulePanel)) {
    const targetTab = store.activeTab;
    lastRenderedMainTab = targetTab;
    if (tabChanged && staleTabs.has(targetTab)) {
      staleTabs.delete(targetTab);
      scheduleRefreshState({ refreshThread: targetTab === "threads" });
    }
    if (targetTab === "home") {
      mainRenderGen += 1;
      renderHomeView(mainEl, refreshState);
      if (tabChanged) restoreHomeScrollPosition();
    } else {
      const loaderKey = `view:${targetTab}`;
      const loadedMod = lazyModuleLoaded.get(loaderKey);
      if (loadedMod) {
        mainRenderGen += 1;
        if (targetTab === "agents") loadedMod.renderAgentsView(mainEl, refreshState);
        else if (targetTab === "threads") loadedMod.renderThreadsView(mainEl, refreshState, { reentered: tabChanged });
        else if (targetTab === "schedules") loadedMod.renderSchedulesView(mainEl, refreshState);
      } else if (LAZY_LOADERS[loaderKey]) {
        const gen = ++mainRenderGen;
        mainEl.innerHTML = `<div class="empty-state" style="padding:48px 16px"><span class="muted">${tr("正在加载视图…", "Loading view…")}</span></div>`;
        void loadLazy(loaderKey, LAZY_LOADERS[loaderKey])
          .then((mod) => {
            // 竞态守卫：快速连切 Tab 或已登出时丢弃过期异步渲染，绝不覆盖当前视图。
            if (gen !== mainRenderGen || store.activeTab !== targetTab || !store.state) return;
            if (targetTab === "agents") mod.renderAgentsView(mainEl, refreshState);
            else if (targetTab === "threads") mod.renderThreadsView(mainEl, refreshState, { reentered: true });
            else if (targetTab === "schedules") mod.renderSchedulesView(mainEl, refreshState);
          })
          .catch(() => {
            if (gen !== mainRenderGen || store.activeTab !== targetTab || !store.state) return;
            // 失败后重置渲染 key，确保下次触发可重新发起加载且用户可立即点重试。
            lastRenderedMainTab = "";
            mainEl.innerHTML = `
              <div class="empty-state" style="padding:48px 16px">
                <div class="muted" style="margin-bottom:10px">${tr("视图加载失败，请重试", "Failed to load view. Please retry.")}</div>
                <button type="button" class="btn btn-secondary btn-sm" data-retry-lazy-view="1">${tr("重试", "Retry")}</button>
              </div>
            `;
            mainEl.querySelector("[data-retry-lazy-view]")?.addEventListener("click", () => renderAll());
          });
      }
    }
  } else if (editingInMain && store.activeTab === "home") {
    // 正在首页输入时原地更新断线/截断横幅和按钮禁用态，不重建输入框打断 IME。
    updateHomeSyncBanner(mainEl);
  } else if (editingInMain && store.activeTab === "threads") {
    // 正在任务记录页输入时原地同步协作按钮禁用态，不重建输入框也不打断 IME。
    getUiModule("workflow-actions")?.updateWorkflowActionDisabledState?.(mainEl, {
      prefix: "wf",
      pollConnected: store.pollConnected,
    });
  }

  const nextDrawerKey = store.showLocalNodeDrawer && !isHostedMode()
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
    if (lastRenderedDrawerKey === "settings") getUiModule("settings-drawer")?.resetCache?.();
    if (lastRenderedDrawerKey.startsWith("schedule:")) getUiModule("schedule-drawer")?.clearCache?.();
    if (lastRenderedDrawerKey.startsWith("device:")) getUiModule("device-drawer")?.clearCache?.();
    drawerRenderGen += 1;
    lastRenderedDrawerKey = "";
    drawerRoot.innerHTML = "";
  } else if (nextDrawerKey !== lastRenderedDrawerKey) {
    if (lastRenderedDrawerKey === "settings") getUiModule("settings-drawer")?.resetCache?.();
    if (lastRenderedDrawerKey.startsWith("device:")) getUiModule("device-drawer")?.clearCache?.();
    if (lastRenderedDrawerKey.startsWith("schedule:")) {
      const prevSchKey = lastRenderedDrawerKey.split(":").slice(1, -1).join(":");
      const nextSchKey = nextDrawerKey.startsWith("schedule:")
        ? nextDrawerKey.split(":").slice(1, -1).join(":")
        : "";
      if (prevSchKey && prevSchKey !== nextSchKey) {
        getUiModule("schedule-drawer")?.clearCache?.();
      }
    }
    lastRenderedDrawerKey = nextDrawerKey;
    const expectedDrawerKey = nextDrawerKey;
    const gen = ++drawerRenderGen;
    const drawerKind = store.showLocalNodeDrawer && !isHostedMode()
      ? "local-node"
      : store.showSettingsDrawer
        ? "settings"
        : store.selectedScheduleKey
          ? "schedule"
          : store.selectedDeviceId
            ? "device"
            : "agent";
    const renderLoadedDrawer = (mod) => {
      if (gen !== drawerRenderGen || lastRenderedDrawerKey !== expectedDrawerKey || !store.state) return;
      if (drawerKind === "local-node") {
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
        mod.mountLocalNodePanel(drawerRoot.querySelector("#local-node-drawer-body"), {
          apiBase: "/api/v1/local-node",
          mode: "hub",
          onChanged: () => void refreshState(),
        });
      } else if (drawerKind === "settings") mod.renderSettingsDrawer(drawerRoot, refreshState);
      else if (drawerKind === "schedule") mod.renderScheduleDrawer(drawerRoot, refreshState);
      else if (drawerKind === "device") mod.renderDeviceDrawer(drawerRoot, refreshState);
      else mod.renderAgentDrawer(drawerRoot, refreshState);
    };
    const drawerLoaderKey = `drawer:${drawerKind}`;
    const loadedDrawer = lazyModuleLoaded.get(drawerLoaderKey);
    if (loadedDrawer) {
      renderLoadedDrawer(loadedDrawer);
    } else {
      void loadLazy(drawerLoaderKey, LAZY_LOADERS[drawerLoaderKey])
        .then(renderLoadedDrawer)
        .catch(() => {
          if (gen !== drawerRenderGen || lastRenderedDrawerKey !== expectedDrawerKey || !store.state) return;
          lastRenderedDrawerKey = "";
          showToast(tr("面板加载失败，请重试", "Failed to load panel. Please retry."), true);
          drawerRoot.innerHTML = `
            <div class="drawer-backdrop" data-drawer-err-backdrop>
              <aside class="drawer-panel" style="max-width:420px;width:92vw">
                <div class="empty-state" style="padding:36px 16px">
                  <div class="muted" style="margin-bottom:12px">${tr("面板加载失败，请重试", "Failed to load panel. Please retry.")}</div>
                  <div class="row" style="gap:8px;justify-content:center">
                    <button type="button" class="btn btn-secondary btn-sm" data-retry-lazy-drawer="1">${tr("重试", "Retry")}</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-close-lazy-drawer="1">${tr("关闭", "Close")}</button>
                  </div>
                </div>
              </aside>
            </div>
          `;
          const closeErrDrawer = () => {
            if (location.hash === "#local-node") {
              history.replaceState(null, "", location.pathname + location.search);
            }
            setState({ showLocalNodeDrawer: false, showSettingsDrawer: false, selectedAgentId: null, selectedDeviceId: null, selectedScheduleKey: null });
          };
          bindBackdropClose(drawerRoot.querySelector("[data-drawer-err-backdrop]"), closeErrDrawer);
          drawerRoot.querySelector("[data-close-lazy-drawer]")?.addEventListener("click", closeErrDrawer);
          drawerRoot.querySelector("[data-retry-lazy-drawer]")?.addEventListener("click", () => renderAll());
        });
    }
  } else if (store.selectedScheduleKey && !store.showSettingsDrawer) {
    lazyModuleLoaded.get("drawer:schedule")?.refreshScheduleDrawerStatus?.(drawerRoot, refreshState);
  } else if (store.selectedDeviceId && !store.showSettingsDrawer) {
    lazyModuleLoaded.get("drawer:device")?.refreshDeviceDrawerStatus?.(drawerRoot);
  } else if (store.selectedAgentId && !store.showSettingsDrawer) {
    lazyModuleLoaded.get("drawer:agent")?.refreshAgentDrawerStatus?.(drawerRoot);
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
    modalRenderGen += 1;
    lastRenderedModalKey = "";
    modalRoot.innerHTML = "";
  } else if (nextModalKey !== lastRenderedModalKey) {
    lastRenderedModalKey = nextModalKey;
    const expectedModalKey = nextModalKey;
    const gen = ++modalRenderGen;
    const modalKind = store.showAddModal
      ? "add"
      : store.showAddWorkerDeviceId
        ? "worker"
        : store.showScheduleModal
          ? "schedule"
          : "dispatch";
    const renderLoadedModal = (mod) => {
      if (gen !== modalRenderGen || lastRenderedModalKey !== expectedModalKey || !store.state) return;
      if (modalKind === "add") {
        const args = consumeModalReset("add-modal");
        if (args) mod.resetAddModalState?.(...args);
        mod.renderAddModal(modalRoot, refreshState);
      } else if (modalKind === "worker") {
        mod.renderAddWorkerModal(modalRoot, refreshState);
      } else if (modalKind === "schedule") {
        const args = consumeModalReset("schedule-modal");
        if (args) mod.resetScheduleModalState?.(...args);
        mod.renderScheduleModal(modalRoot, refreshState);
      } else {
        const args = consumeModalReset("dispatch-modal");
        if (args) mod.resetDispatchModalState?.(...args);
        mod.renderDispatchModal(modalRoot, refreshState);
      }
    };
    const modalLoaderKey = `modal:${modalKind}`;
    const loadedModal = lazyModuleLoaded.get(modalLoaderKey);
    if (loadedModal) {
      renderLoadedModal(loadedModal);
    } else {
      void loadLazy(modalLoaderKey, LAZY_LOADERS[modalLoaderKey])
        .then(renderLoadedModal)
        .catch(() => {
          if (gen !== modalRenderGen || lastRenderedModalKey !== expectedModalKey || !store.state) return;
          lastRenderedModalKey = "";
          showToast(tr("弹窗加载失败，请重试", "Failed to load dialog. Please retry."), true);
          modalRoot.innerHTML = `
            <div class="modal-backdrop" data-modal-err-backdrop>
              <div class="modal-card" style="max-width:380px">
                <div class="empty-state" style="padding:28px 16px">
                  <div class="muted" style="margin-bottom:12px">${tr("弹窗加载失败，请重试", "Failed to load dialog. Please retry.")}</div>
                  <div class="row" style="gap:8px;justify-content:center">
                    <button type="button" class="btn btn-secondary btn-sm" data-retry-lazy-modal="1">${tr("重试", "Retry")}</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-close-lazy-modal="1">${tr("关闭", "Close")}</button>
                  </div>
                </div>
              </div>
            </div>
          `;
          const closeErrModal = () => {
            setState({
              showAddModal: null,
              showAddWorkerDeviceId: null,
              showScheduleModal: null,
              scheduleModalPrefill: null,
              showDispatchModal: false,
            });
          };
          bindBackdropClose(modalRoot.querySelector("[data-modal-err-backdrop]"), closeErrModal);
          modalRoot.querySelector("[data-close-lazy-modal]")?.addEventListener("click", closeErrModal);
          modalRoot.querySelector("[data-retry-lazy-modal]")?.addEventListener("click", () => renderAll());
        });
    }
  }
}

subscribe(renderAll);

let localeReloadSeq = 0;

onLocaleChange(() => {
  applyStaticShellTranslations();
  syncHostedShellChrome();
  syncThemeButton();
  // 强制重绘当前视图、抽屉和弹窗，并在已登录状态下按新语言刷新模板与预设
  lastRenderedMainTab = "";
  lastRenderedDrawerKey = "";
  lastRenderedModalKey = "";
  renderAll();
  if (store.state && (!store.session?.auth_required || store.session?.authenticated)) {
    const reqSeq = ++localeReloadSeq;
    const reqLocale = getLocale();
    const hosted = isHostedMode();
    void Promise.all([
      api.templates().catch(() => null),
      hosted ? Promise.resolve(null) : api.workerPresets().catch(() => null),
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
        handleUnauthenticatedSession(store.session);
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
      // 携带内联 progress 的纯 task.progress 事件直接原地合并并局部更新 DOM，不拉 /api/v1/state 也不打断输入焦点。
      const inlineProg = applyInlineTaskProgressEvents(store.state, events);
      if (inlineProg.handledAll) {
        if (store.activeTab === "home") {
          patchHomeTaskProgressDom(mainEl, inlineProg.updates);
        } else if (store.activeTab === "threads") {
          // 首次自动选中加载期间 selectedThreadId 仍可能为空，交由 threads.js 按 selectedThreadId || loadingContextId 判定。
          const hitIds = [...new Set(inlineProg.updates.map((u) => u.contextId).filter(Boolean))];
          if (hitIds.length) {
            getUiModule("threads")?.notifyThreadsLiveUpdate?.({
              contextIds: hitIds,
              onlyProgress: true,
            });
          }
        }
        return;
      }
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
          getUiModule("threads")?.invalidateTaskActivitiesCache?.(upd);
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
          setState({ session: sess });
          handleUnauthenticatedSession(sess);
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
    if (isHostedMode()) {
      history.replaceState(null, "", location.pathname + location.search);
      return;
    }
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

  const sess = await api.session();
  setApiCsrfToken(sess?.csrf_token || sess?.csrfToken || "");
  if (sess?.locale) {
    initLocale({ hubDefaultLocale: sess.locale });
    applyStaticShellTranslations();
    syncThemeButton();
  }
  const hosted = isHostedMode(sess);
  if (location.hash === "#local-node") {
    if (hosted) {
      history.replaceState(null, "", location.pathname + location.search);
      store.showLocalNodeDrawer = false;
    } else {
      store.showLocalNodeDrawer = true;
    }
  }
  setState({ session: sess });
  syncHostedShellChrome();
  logoutBtn.classList.toggle("hidden", !sess.auth_required || !sess.authenticated);

  if (sess.auth_required && !sess.authenticated) {
    if (hosted) {
      loginOverlay.classList.add("hidden");
      redirectToHostedLogin();
      return;
    }
    loginOverlay.classList.remove("hidden");
    return;
  }

  loginOverlay.classList.add("hidden");
  const [tplRes, presetRes] = await Promise.all([
    api.templates().catch(() => ({ templates: [] })),
    hosted ? Promise.resolve({ presets: [] }) : api.workerPresets().catch(() => ({ presets: [] })),
    refreshState(),
  ]);
  setState({
    templates: tplRes.templates || [],
    workerPresets: presetRes.presets || [],
  });
  syncHostedShellChrome();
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
  const defaultTab = isHostedMode() ? "muse" : "agent";
  requestModalReset("add-modal", [defaultTab]);
  setState({ showAddModal: defaultTab, showDispatchModal: false, showSettingsDrawer: false });
});

document.getElementById("btn-open-dispatch")?.addEventListener("click", () => {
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

loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.classList.add("hidden");
  const token = document.getElementById("login-token-input")?.value?.trim();
  try {
    await api.login(token);
    clearHomeTransientState();
    getUiModule("threads")?.resetThreadsViewState?.();
    setState({ selectedThreadId: null, selectedThreadDetail: null });
    await bootApp();
    showToast(tr("登录成功", "Signed in"));
  } catch (err) {
    loginError.textContent = err.message || tr("登录失败", "Sign-in failed");
    loginError.classList.remove("hidden");
  }
});

logoutBtn?.addEventListener("click", async () => {
  const wasHosted = isHostedMode();
  logoutBtn.disabled = true;
  try {
    await api.logout();
  } catch (err) {
    showToast(err.message || tr("退出失败，请重试", "Sign-out failed; please try again"));
    logoutBtn.disabled = false;
    return;
  }
  setApiCsrfToken("");
  resetSessionUiState();
  if (wasHosted) {
    window.location.replace("/_cloud/signed-out");
    return;
  }
  logoutBtn.disabled = false;
  await bootApp();
});

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  {
    if (store.showAddModal || store.showAddWorkerDeviceId || store.showDispatchModal || store.showScheduleModal) {
      requestModalReset("dispatch-modal", []);
      requestModalReset("schedule-modal", ["hub", null]);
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
