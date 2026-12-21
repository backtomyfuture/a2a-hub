const listeners = new Set();

export const store = {
  session: { authenticated: false, auth_required: false },
  state: null,
  templates: [],
  workerPresets: [],
  activeTab: "home",
  homeTaskFilter: "all",
  agentFilter: "all",
  agentSearch: "",
  collapsedDeviceIds: [],
  focusDeviceId: "",
  scheduleFilter: "all",
  scheduleGroupMode: "source", // 'source' | 'device'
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
  threadPage: 1,
  threadTaskVisible: {},
  threadScheduledExpanded: false,
  threadRawLogMode: {},
  threadExpandedNodes: {},
  threadExpandedChains: {},
  threadExpandedReply: {},
  threadExpandedRequirement: {},
  pendingScrollTaskId: "",
  showAddModal: null, // null | 'agent' | 'device'
  showAddWorkerDeviceId: null,
  showDispatchModal: false,
  dispatchMode: "quick", // 'quick' | 'template' | 'custom'
  dispatchPlaybookId: "",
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
