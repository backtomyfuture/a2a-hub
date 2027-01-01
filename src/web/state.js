const listeners = new Set();
const uiModules = new Map();
const pendingModalResets = new Map();

// 轻量懒加载模块注册表：让 app.js / home.js 无需静态导入重型视图与弹窗，同时保持测试同步导入后立即可用。
export function registerUiModule(name, exportsObj) {
  if (!name || !exportsObj || typeof exportsObj !== "object") return;
  uiModules.set(String(name), exportsObj);
}

export function getUiModule(name) {
  return uiModules.get(String(name)) || null;
}

export function requestModalReset(name, args = []) {
  const key = String(name || "");
  if (!key) return;
  const mod = uiModules.get(key);
  if (mod && typeof mod.reset === "function") {
    pendingModalResets.delete(key);
    mod.reset(...(Array.isArray(args) ? args : [args]));
    return;
  }
  pendingModalResets.set(key, Array.isArray(args) ? args : [args]);
}

export function consumeModalReset(name) {
  const key = String(name || "");
  if (!pendingModalResets.has(key)) return null;
  const args = pendingModalResets.get(key);
  pendingModalResets.delete(key);
  return args;
}

export function clearPendingModalResets() {
  pendingModalResets.clear();
}

export const store = {
  session: { authenticated: false, auth_required: false },
  state: null,
  templates: [],
  workerPresets: [],
  activeTab: "home",
  agentFilter: "all",
  agentSearch: "",
  collapsedDeviceIds: [],
  focusDeviceId: "",
  scheduleFilter: "all",
  scheduleSearch: "",
  collapsedScheduleDeviceIds: [],
  selectedScheduleKey: null,
  scheduleDrawerTab: "run", // 'run' | 'edit' | 'history' | 'checkin'
  showScheduleModal: null, // null | 'hub' | 'edge'
  scheduleModalPrefill: null,
  selectedAgentId: null,
  selectedDeviceId: null,
  showSettingsDrawer: false,
  showLocalNodeDrawer: false,
  selectedThreadId: null,
  selectedThreadDetail: null,
  threadFilter: "all",
  threadSearch: "",
  threadTaskVisible: {},
  threadRawLogMode: {},
  threadExpandedNodes: {},
  threadExpandedChains: {},
  threadExpandedReply: {},
  threadExpandedLinks: {},
  threadExpandedRequirement: {},
  pendingScrollTaskId: "",
  showAddModal: null, // null | 'agent' | 'device'
  showAddWorkerDeviceId: null,
  showDispatchModal: false,
  dispatchMode: "quick", // 'quick' | 'custom'
  dispatchPreselect: [],
  dispatchContextId: "",
  dispatchGoalPrefill: "",
  pollConnected: true,
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setState(patch) {
  Object.assign(store, patch);
  for (const fn of listeners) fn(store);
}

export function getAgentById(id) {
  return (store.state?.agents || []).find((a) => a.id === id) || null;
}

export function getDeviceById(id) {
  return (store.state?.devices || []).find((d) => d.id === id) || null;
}

// 解析机主会话里的设备短码配对能力（三态，零部署模式判断）：
// - enabled：服务端开启短码配对
// - disabled：服务端明确关闭短码配对，附带不可用原因
// - legacy：旧服务端未下发 capabilities.device_pairing，保持旧版令牌接入
export function getDevicePairingCapability(session = store.session) {
  const caps = session?.capabilities;
  if (!caps || typeof caps !== "object" || typeof caps.device_pairing !== "boolean") {
    return { status: "legacy", enabled: false, reason: "" };
  }
  if (caps.device_pairing === true) {
    return { status: "enabled", enabled: true, reason: "" };
  }
  return {
    status: "disabled",
    enabled: false,
    reason: String(caps.device_pairing_reason || "").trim(),
  };
}
