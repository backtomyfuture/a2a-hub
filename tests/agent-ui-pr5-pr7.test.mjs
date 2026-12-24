import assert from "node:assert/strict";
import test from "node:test";

import {

  normalizeAgentFilter,
  resolveAgentAvailability,
  dispatchLeaderHint,
  resolveDeviceConnectionStatus,
} from "../src/web/agent-view-model.js";
import { renderResultStep } from "../src/web/components/add-modal.js";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { setState, store } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";

function makeMockEl(initialHtml = "") {
  const listeners = new Map();
  let html = initialHtml;
  return {
    attributes: {},
    classList: {
      toggle() {},
      add() {},
      remove() {},
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = String(v ?? "");
    },
    getAttribute(k) {
      return this.attributes[k] ?? null;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    emit(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
  };
}

test("PR5 view-model: 精准区分设备首次未连接、已连接零工具、休眠与整机暂停", () => {
  const now = 1_700_000_000_000;

  const brandNew = resolveDeviceConnectionStatus(
    { id: "new-mac", name: "新 Mac", enabled: true, online: false, connected: false, last_seen_at: 0 },
    [],
    { now }
  );
  assert.equal(brandNew.code, "never_connected");
  assert.equal(brandNew.label, "待首次连接");
  assert.equal(brandNew.tone, "muted");
  assert.equal(brandNew.needsOnboarding, true);

  const onlineZero = resolveDeviceConnectionStatus(
    { id: "ok-mac", name: "空工具 Mac", enabled: true, online: true, last_seen_at: now - 1000 },
    [],
    { now }
  );
  assert.equal(onlineZero.code, "online");
  assert.equal(onlineZero.zeroWorkers, true);
  assert.equal(onlineZero.needsOnboarding, false);

  const sleepingDev = {
    id: "sleep-mac",
    name: "休眠 Mac",
    enabled: true,
    online: false,
    connected: false,
    last_seen_at: now - 3600_000,
    poll_interval_min: 5,
  };
  const sleepStatus = resolveDeviceConnectionStatus(sleepingDev, [{ id: "sleep-mac--claude" }], { now });
  assert.equal(sleepStatus.code, "offline");
  assert.equal(sleepStatus.label, "暂时离线");
  const sleepWorkerAvail = resolveAgentAvailability(
    { id: "sleep-mac--claude", kind: "device-worker", device_id: "sleep-mac", enabled: true, online: false, last_seen_at: now - 3600_000 },
    { device: sleepingDev, now }
  );
  assert.equal(sleepWorkerAvail.code, "offline");
  assert.equal(sleepWorkerAvail.canDispatch, true);
  assert.equal(sleepWorkerAvail.canStartNow, false);
  assert.equal(sleepWorkerAvail.isAvailable, false);
  assert.ok(sleepWorkerAvail.waitReason.includes("电脑上线后"));

  const pausedDev = { id: "paused-mac", name: "暂停 Mac", enabled: false, online: true, last_seen_at: now - 1000 };
  const pausedWorkerAvail = resolveAgentAvailability(
    { id: "paused-mac--codex", kind: "device-worker", device_id: "paused-mac", enabled: true, online: true },
    { device: pausedDev, tasks: [{ id: "t1", to_agent_id: "paused-mac--codex", state: "working", title: "在途任务" }], now }
  );
  assert.equal(pausedWorkerAvail.isPaused, true);
  assert.equal(pausedWorkerAvail.canDispatch, false);
  assert.equal(pausedWorkerAvail.hasLive, true);
});

test("PR5 view-model: 云端可唤醒、仅配置周期未连通、周期逾期、唤醒异常仍可轮询与模型下线", () => {
  const now = 1_700_000_000_000;

  const wakeable = resolveAgentAvailability(
    {
      id: "cloud-wake",
      kind: "cloud",
      transport: "poll",
      poll_interval_min: 60,
      enabled: true,
      online: false,
      reachable: true,
      last_seen_at: now - 90 * 60_000,
      wake_health: { enabled: true, reachable: true, status: "ok" },
    },
    { now }
  );
  assert.equal(wakeable.code, "wakeable");
  assert.equal(wakeable.canDispatch, true);
  assert.equal(wakeable.canStartNow, true);
  assert.equal(wakeable.isAvailable, true);

  const pollOnlyNeverSeen = resolveAgentAvailability(
    {
      id: "cloud-never",
      kind: "cloud",
      transport: "poll",
      poll_interval_min: 5,
      enabled: true,
      online: false,
      reachable: false,
      last_seen_at: 0,
    },
    { now }
  );
  assert.equal(pollOnlyNeverSeen.code, "awaiting_connect");
  assert.equal(pollOnlyNeverSeen.tone, "muted");
  assert.equal(pollOnlyNeverSeen.isAvailable, false);
  assert.equal(pollOnlyNeverSeen.canStartNow, false);

  const pollOverdue = resolveAgentAvailability(
    {
      id: "cloud-overdue",
      kind: "cloud",
      transport: "poll",
      poll_interval_min: 5,
      enabled: true,
      online: false,
      reachable: false,
      last_seen_at: now - 60 * 60_000,
    },
    { now }
  );
  assert.equal(pollOverdue.code, "poll_overdue");
  assert.equal(pollOverdue.label, "轮询逾期");
  assert.equal(pollOverdue.tone, "warning");
  assert.equal(pollOverdue.canDispatch, true);
  assert.equal(pollOverdue.canStartNow, false);
  assert.equal(pollOverdue.isAvailable, false);

  const wakeBrokenStillPolling = resolveAgentAvailability(
    {
      id: "cloud-wake-broken",
      kind: "cloud",
      transport: "poll",
      poll_interval_min: 10,
      enabled: true,
      online: true,
      reachable: true,
      last_seen_at: now - 60_000,
      wake_health: { enabled: true, reachable: false, status: "degraded", last_error: "Mac 离线" },
    },
    { now }
  );
  assert.equal(wakeBrokenStillPolling.code, "polling");
  assert.equal(wakeBrokenStillPolling.isAvailable, true);
  assert.ok(wakeBrokenStillPolling.primaryRestriction?.text.includes("仍可按周期轮询"));

  const modelDown = resolveAgentAvailability(
    {
      id: "dev--claude",
      kind: "device-worker",
      device_id: "dev",
      enabled: true,
      online: true,
      default_model: "old-model",
      default_model_invalid: true,
      telemetry: { sample_count: 5, verified_rate: 0.4, exec_p50_ms: 8000, degraded: true, consecutive_failures: 3 },
    },
    { device: { id: "dev", enabled: true, online: true, last_seen_at: now - 1000 }, now }
  );
  assert.equal(modelDown.code, "online");
  assert.equal(modelDown.isAvailable, true);
  assert.ok(modelDown.restrictions.some((r) => r.text.includes("已下线")));
  assert.ok(modelDown.restrictions.some((r) => r.text.includes("性能降级")));

  assert.equal(normalizeAgentFilter("online"), "available");
});

test("PR5 卡片精简与抽屉保留全部技术细节", () => {
  const agent = {
    id: "cloud-dot",
    name: "研究助手",
    role: "worker",
    kind: "cloud",
    transport: "poll",
    poll_interval_min: 10,
    summary: "整理资料与输出简报",
    default_model: "gpt-5.4",
    default_thinking: "high",
    default_model_invalid: false,
    enabled: true,
    online: true,
    last_seen_at: Date.now() - 30_000,
    queue_depth: 2,
    mcp_events_health: { status: "degraded", last_error: "<script>alert(1)</script>" },
    telemetry: {
      sample_count: 10,
      verified_rate: 0.92,
      exec_p50_ms: 4200,
      exec_p95_ms: 9100,
      pickup_p50_ms: 350,
      health_status: "healthy",
    },
  };

  const cardHtml = renderAgentCard(agent, []);
  assert.ok(cardHtml.includes("研究助手"));
  assert.ok(cardHtml.includes("整理资料与输出简报"));
  assert.ok(cardHtml.includes("待命 · 周期检查"));
  assert.ok(cardHtml.includes("当前排队 2 个任务"));
  assert.ok(cardHtml.includes("实时提醒异常"));
  assert.equal(cardHtml.includes("<script>"), false, "异常信息必须转义防 XSS");
  // 模型、思考等级、常规耗时与通过率已移入抽屉，不出现在卡片正面
  assert.equal(cardHtml.includes("gpt-5.4"), false);
  assert.equal(cardHtml.includes("chip-thinking"), false);
  assert.equal(cardHtml.includes("通过率 92%"), false);
  assert.equal(cardHtml.includes("p50 4.2s"), false);

  // 离线可排队卡片展示等待条件与「排队派单」
  const offlineCard = renderAgentCard(
    { id: "dev--w", name: "本机工具", kind: "device-worker", device_id: "dev", enabled: true, online: false, last_seen_at: Date.now() - 3600_000 },
    [],
    { compactInDevice: true, device: { id: "dev", name: "家里的 Mac", enabled: true, online: false, last_seen_at: Date.now() - 3600_000 } }
  );
  assert.ok(offlineCard.includes("电脑离线 · 可排队"));
  assert.ok(offlineCard.includes("电脑上线后自动开始"));
  assert.ok(offlineCard.includes("排队派单"));
  assert.equal(offlineCard.includes('disabled'), false);

  // 抽屉保留完整技术细节
  setState({
    selectedAgentId: agent.id,
    state: { agents: [agent], devices: [], tasks: [] },
    templates: [],
  });
  const drawerRoot = makeMockEl();
  renderAgentDrawer(drawerRoot, async () => {});
  assert.ok(drawerRoot.innerHTML.includes("gpt-5.4"));
  assert.ok(drawerRoot.innerHTML.includes("实证遥测表现"));
  assert.ok(drawerRoot.innerHTML.includes("92%"));
  assert.ok(drawerRoot.innerHTML.includes("4.2s"));
  assert.ok(drawerRoot.innerHTML.includes("实时提醒异常"));
});

test("PR5 助手与电脑页：四筛选、设备更多菜单、首次连接引导与局部故障不误报整机离线", () => {
  const now = Date.now();
  const devices = [
    { id: "new-pc", name: "新电脑", enabled: true, online: false, last_seen_at: 0 },
    { id: "zero-pc", name: "空电脑", enabled: true, online: true, last_seen_at: now - 1000 },
    { id: "ok-pc", name: "主力电脑", enabled: true, online: true, last_seen_at: now - 1000 },
    { id: "paused-pc", name: "停用电脑", enabled: false, online: true, last_seen_at: now - 1000 },
  ];
  const agents = [
    { id: "leader-1", name: "总管 Muse", role: "leader", kind: "cloud", transport: "longpoll", enabled: true, online: true, last_seen_at: now - 1000 },
    { id: "ok-pc--broken", name: "故障 CLI", kind: "device-worker", device_id: "ok-pc", enabled: true, online: true, command_error: "未找到命令" },
    { id: "ok-pc--good", name: "正常 CLI", kind: "device-worker", device_id: "ok-pc", enabled: true, online: true },
    { id: "paused-pc--busy", name: "在途 CLI", kind: "device-worker", device_id: "paused-pc", enabled: true, online: true },
    { id: "cloud-off", name: "暂停助手", kind: "cloud", enabled: false, online: false },
  ];
  const tasks = [{ id: "tsk_run", to_agent_id: "paused-pc--busy", state: "working", title: "收尾中", updated_at: now }];

  setState({
    agentFilter: "all",
    agentSearch: "",
    collapsedDeviceIds: [],
    focusDeviceId: "",
    state: { devices, agents, tasks },
  });
  const el = makeMockEl();
  renderAgentsView(el, async () => {});

  // 仅四筛选
  const filterLabels = [...el.innerHTML.matchAll(/class="filter-chip[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.equal(filterLabels.length, 4);
  assert.match(filterLabels[0], /^全部 \(3\)$/);
  assert.match(filterLabels[1], /^可用 \(2\)$/);
  assert.match(filterLabels[2], /^进行中 \(1\)$/);
  assert.match(filterLabels[3], /^暂停 \(2\)$/);

  // 头部只留「设备设置」与「更多」，移除项在分隔线后
  assert.ok(el.innerHTML.includes('class="device-more-menu"'));
  assert.ok(el.innerHTML.includes('class="device-menu-sep"'));
  assert.ok(el.innerHTML.includes('class="device-menu-item is-danger" role="menuitem" data-dev-delete="ok-pc"'));
  assert.ok(el.innerHTML.includes('data-device-first-connect="new-pc"'));
  assert.ok(el.innerHTML.includes('data-device-zero-workers="zero-pc"'));
  // 新电脑未接入不标红
  const newCardIdx = el.innerHTML.indexOf('data-device-card="new-pc"');
  const newCardSlice = el.innerHTML.slice(newCardIdx, newCardIdx + 1200);
  assert.equal(newCardSlice.includes("pill-danger"), false);
  // 主力电脑单工具 command_error 不影响电脑自身在线
  assert.ok(el.innerHTML.includes('data-device-card="ok-pc" data-device-status="online"'));

  // 整机暂停但在途任务可在「进行中」找到
  setState({ agentFilter: "running" });
  const runEl = makeMockEl();
  renderAgentsView(runEl, async () => {});
  assert.ok(runEl.innerHTML.includes('data-device-card="paused-pc"'));
  assert.ok(runEl.innerHTML.includes('data-open-agent="paused-pc--busy"'));

  // 设备抽屉展示未首次连接指引
  setState({ selectedDeviceId: "new-pc" });
  const devDrawerEl = makeMockEl();
  renderDeviceDrawer(devDrawerEl, async () => {});
  assert.ok(devDrawerEl.innerHTML.includes("待首次连接"));
  assert.ok(devDrawerEl.innerHTML.includes("这台电脑尚未首次连接"));
});

test("PR7 默认负责人、首屏层次、直接/自主分派说明与脚本必填项", () => {
  const now = Date.now();
  const baseWorkers = [
    { id: "w1", name: "代码助手", role: "worker", kind: "cloud", transport: "longpoll", enabled: true, online: true, last_seen_at: now - 1000 },
  ];

  // 无总管：不预选
  assert.equal(dispatchLeaderHint(baseWorkers, { now }), "");

  // 多总管未指定默认：不预选
  const twoLeaders = [
    { id: "l1", name: "总管 A", role: "leader", kind: "cloud", transport: "longpoll", enabled: true, online: true, last_seen_at: now - 1000 },
    { id: "l2", name: "总管 B", role: "leader", kind: "cloud", transport: "longpoll", enabled: true, online: true, last_seen_at: now - 1000 },
    ...baseWorkers,
  ];
  assert.match(dispatchLeaderHint(twoLeaders, { now }), /多位总管/);
  for (const leaders of [[twoLeaders[0]], twoLeaders]) {
    resetDispatchModalState();
    setState({
      showDispatchModal: true, dispatchMode: "quick", dispatchPreselect: [], dispatchContextId: "",
      state: { agents: leaders.map(a => ({ ...a, metadata: { is_default_leader: a.id === "l1" } })), devices: [], tasks: [], playbooks: [] },
    });
    const root = makeMockEl();
    renderDispatchModal(root, async () => {});
    assert.match(root.innerHTML, /name="targets"/);
    assert.doesNotMatch(root.innerHTML, /name="targets"[^>]*checked/);
  }

  // 单总管但离线：不强行预选，提示直选其他助手
  const offlineLeader = [
    { id: "l-off", name: "总管离线", role: "leader", kind: "cloud", transport: "poll", poll_interval_min: 5, enabled: true, online: false, last_seen_at: now - 3600_000 },
    ...baseWorkers,
  ];
  assert.match(dispatchLeaderHint(offlineLeader, { now }), /其他可用助手/);

  // 弹窗首屏顺序：目标 -> 接收方 -> 附件 -> 高级折叠 -> 模式折叠
  resetDispatchModalState();
  setState({
    showDispatchModal: true,
    dispatchMode: "quick",
    dispatchPlaybookId: "",
    dispatchPreselect: ["l1"],
    dispatchContextId: "",
    state: { agents: twoLeaders, devices: [], tasks: [], playbooks: [] },
  });
  const modalEl = makeMockEl();
  renderDispatchModal(modalEl, async () => {});
  const h = modalEl.innerHTML;
  const idxGoal = h.indexOf('id="dispatch-input-text-field"');
  const idxTargets = h.indexOf('data-dispatch-group');
  const idxFiles = h.indexOf('id="dispatch-dropzone"');
  const idxAdv = h.indexOf('id="dispatch-advanced-details"');
  const idxModes = h.indexOf("dispatch-more-modes");
  assert.ok(idxGoal > 0 && idxGoal < idxTargets && idxTargets < idxFiles && idxFiles < idxAdv && idxAdv < idxModes);
  assert.ok(h.includes("未勾选时为直接交给它本人处理"), "明确说明直接交给与自主分派差异");
  assert.equal(h.includes('id="dispatch-coordinator-chk" value="1" checked'), false, "绝不静默打开自主分派");
  assert.equal(h.includes('id="dispatch-advanced-details" open'), false, "无已填高级项时默认收起");

  // 仅固定脚本且带必填项：必填项就地显示，绝不收进折叠区
  resetDispatchModalState();
  const scriptAgent = {
    id: "dev--ping",
    name: "检查日志",
    kind: "device-worker",
    worker_kind: "script",
    device_id: "dev",
    enabled: true,
    online: true,
    args_schema: { service: { type: "string", required: true, description: "服务名" } },
  };
  setState({
    showDispatchModal: true,
    dispatchMode: "quick",
    dispatchPreselect: ["dev--ping"],
    state: { agents: [scriptAgent], devices: [{ id: "dev", name: "Mac", enabled: true, online: true, last_seen_at: now }], tasks: [], playbooks: [] },
  });
  const scriptModalEl = makeMockEl();
  renderDispatchModal(scriptModalEl, async () => {});
  const sh = scriptModalEl.innerHTML;
  const advStart = sh.indexOf('id="dispatch-advanced-details"');
  const reqInputIdx = sh.indexOf('name="script_input__service"');
  assert.ok(reqInputIdx > 0 && reqInputIdx < advStart, "脚本必填参数必须在折叠区外首屏显示");
  assert.ok(sh.includes('id="dispatch-input-text-field" class="field hidden"'));
});

test("PR7 接入结果页不误报已连通", () => {
  const resHtml = renderResultStep({
    kind: "agent",
    title: "助手「测试」已添加，等待首次连通",
    token: "",
    copyLabel: "复制激活提示词",
    copyText: "请接入",
    mcpOnboarding: { mcp_url: "https://hub.example/mcp", mcp_prompt: "请连接" },
    connectMode: "mcp",
    platform: "chatgpt-dot",
    role: "worker",
  });
  assert.ok(resHtml.includes("1. 已添加"));
  assert.ok(resHtml.includes("2. 待首次连通"));
  assert.ok(resHtml.includes("3. 发测试任务验证"));
  assert.ok(resHtml.includes('id="btn-skip-add"'));
  assert.ok(resHtml.includes("ChatGPT Dot"));
  assert.equal(store.activeTab !== null, true);
});
