import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { api } from "../src/web/api.js";
import {
  clearScheduleDrawerCache,
  getScheduleEditDraftSnapshot,
  refreshScheduleDrawerStatus,
  renderScheduleDrawer,
} from "../src/web/components/schedule-drawer.js";
import {
  bindHubFormEvents,
  buildHookAiGuide,
  buildHubSchedulePayload,
  createHubFormDraft,
  isScheduleNotifyDeliveryIssue,
  locateHubFormError,
  renderHubAdvancedWorkspace,
  renderHubNotifyQuickSection,
  renderHubWhoSection,
  renderHumanTimePicker,
  resolveNotifyDeliveryStatus,
  revealHubFormValidationError,
  summarizeHubAdvancedConfig,
} from "../src/web/components/schedule-form.js";
import { renderScheduleModal, resetScheduleModalState } from "../src/web/components/schedule-modal.js";
import { formatNextRunAtText } from "../src/web/cron-human.js";
import { setState, store } from "../src/web/state.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";

function makeFakeEl(initial = {}) {
  const listeners = new Map();
  const classes = new Set(initial.classes || []);
  const attrs = new Map(Object.entries(initial.attrs || {}));
  let _open = Boolean(initial.open);
  const el = {
    tagName: initial.tagName || "DIV",
    type: initial.type || "",
    value: initial.value ?? "",
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    textContent: initial.textContent ?? "",
    innerHTML: initial.innerHTML ?? "",
    focused: false,
    get open() { return _open; },
    set open(v) { _open = Boolean(v); },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch: (ev, extra = {}) => {
      for (const fn of [...(listeners.get(ev) || [])]) {
        fn({
          target: el,
          currentTarget: el,
          preventDefault() {},
          stopPropagation() {},
          ...extra,
        });
      }
    },
    focus: () => { el.focused = true; },
    closest: () => null,
  };
  return el;
}

function makeFixture() {
  const devices = [
    { id: "dev-mac", name: "Studio Mac", hostname: "studio.local", enabled: true, online: true, is_local: true, platform: "darwin" },
    { id: "dev-win", name: "Office Win", hostname: "office-pc", enabled: true, online: false, is_local: false, platform: "win32" },
  ];
  const agents = [
    { id: "leader-1", name: "Muse 总管", kind: "cloud", role: "leader", enabled: true, online: true },
    {
      id: "mac--codex",
      name: "Codex",
      kind: "device-worker",
      device_id: "dev-mac",
      device_name: "Studio Mac",
      role: "worker",
      enabled: true,
      online: true,
      model_catalog: [{ id: "gpt-5", thinking_values: ["low", "medium", "high"] }, { id: "o3" }],
      default_model: "gpt-5",
    },
    {
      id: "win--claude",
      name: "Claude",
      kind: "device-worker",
      device_id: "dev-win",
      device_name: "Office Win",
      role: "worker",
      enabled: true,
      online: false,
      model_catalog: [{ id: "claude-sonnet-4-6" }],
    },
    {
      id: "mac--script",
      name: "打卡快查",
      kind: "device-worker",
      worker_kind: "script",
      device_id: "dev-mac",
      device_name: "Studio Mac",
      role: "worker",
      enabled: true,
      online: true,
      args_schema: {
        shift: { type: "string", required: true, description: "班次", enum: ["morning", "evening"] },
        dry_run: { type: "boolean", default: false, description: "仅预检" },
      },
    },
  ];
  const now = Date.now();
  const schedules = [
    {
      id: "cron-multi-win",
      agent_id: "__hub__",
      name: "跨电脑晨间巡检",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "30 8 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      resolved_targets: ["mac--codex", "win--claude"],
      device_ids: ["dev-mac", "dev-win"],
      next_expected_at: now + 3 * 3600_000,
      last_tick_at: now - 3600_000,
      created_by: "owner",
      updated_by: "leader-1",
      updated_by_name: "Muse 总管",
      last_run: {
        id: "r1",
        context_id: "ctx-cron-1",
        state: "completed",
        summary: "已完成巡检",
        notify_audit: { mode: "always", matched: true, delivery: { status: "sent", sent: 1, total: 1, channels: [] } },
      },
      recent_runs: [],
      task_template: {
        input_text: "巡检两个仓库",
        steps: [
          { name: "检索", agents: ["mac--codex"], instruction: "查提交", model: "gpt-5", thinking_level: "high", receipt_schema: { type: "object", required: ["ok"] } },
          { name: "复核Windows", agents: ["win--claude"], instruction: "跑检查", gate: false },
        ],
        summarize_by: "leader-1",
        summarize_prompt: "整理简报",
        summarize_model: "o3",
        summarize_receipt_schema: { type: "object", required: ["summary"] },
        notify_mode: "rule",
        notify_rule: { source: "data", field: "ok", op: "eq", value: "123", mode: "any", title: "提醒", bark: { level: "timeSensitive", group: "巡检", volume: 6 } },
        check: { type: "http", preset: "github_issues", method: "GET", url: "https://api.github.com/search/issues?q=repo:{params.repo}+is:issue+is:open", headers: { Authorization: "Bearer {secret:params.github_token}" }, pick: "$.items", dedup_key: "$.id" },
        params: { repo: "acme/demo", github_token: "***", custom_keep: "yes" },
        max_retries: 1,
        priority: 7,
        timeout_sec: 300,
      },
    },
    {
      id: "cron-notify-fail",
      agent_id: "__hub__",
      name: "日报生成（推送故障）",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "0 9 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      resolved_targets: ["mac--codex"],
      device_ids: ["dev-mac"],
      next_expected_at: now + 5 * 3600_000,
      last_tick_at: now - 600_000,
      last_run: {
        id: "r2",
        context_id: "ctx-notify-fail",
        run_id: "wf-notify-fail",
        state: "completed",
        summary: "日报正文已产出",
        notify_audit: {
          mode: "always",
          matched: true,
          delivery: { status: "failed", sent: 0, total: 1, error: "Bark HTTP 502", channels: [{ channel: "bark", ok: false, status: 502, error: "Bad Gateway" }] },
        },
      },
      recent_runs: [{ id: "r2", run_id: "wf-notify-fail", context_id: "ctx-notify-fail", state: "completed", summary: "日报正文已产出", created_at: now - 600_000, notify_audit: { mode: "always", matched: true, delivery: { status: "failed", sent: 0, total: 1, error: "Bark HTTP 502" } } }],
      task_template: { input_text: "写日报", steps: [{ agents: ["mac--codex"] }], notify_mode: "always" },
    },
    {
      id: "cron-paused",
      agent_id: "__hub__",
      name: "暂停中的中台任务",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "0 12 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: false,
      health: "paused",
      resolved_targets: ["leader-1"],
      device_ids: [],
      recent_runs: [],
      task_template: { input_text: "午间提醒", steps: [{ agents: ["leader-1"] }], notify_mode: "errors_only" },
    },
    {
      id: "event-active-idle",
      agent_id: "__hub__",
      name: "待命事件触发",
      driver: "hub",
      trigger_type: "event",
      cron_expr: "",
      enabled: true,
      health: "idle",
      pending_hooks_count: 0,
      resolved_targets: ["mac--script"],
      device_ids: ["dev-mac"],
      recent_runs: [],
      task_template: {
        trigger: { type: "event", debounce_sec: 10, debounce_mode: "fixed", dedup_window_sec: 60, max_wait_sec: 120, allowed_actions: ["fire", "cancel"] },
        steps: [{ agents: ["mac--script"], inputs: { shift: "morning", dry_run: true } }],
        input_text: "",
        notify_mode: "receipt",
      },
    },
    {
      id: "event-paused",
      agent_id: "__hub__",
      name: "已暂停事件触发",
      driver: "hub",
      trigger_type: "event",
      cron_expr: "",
      enabled: false,
      health: "paused",
      pending_hooks_count: 3,
      resolved_targets: ["mac--codex"],
      device_ids: ["dev-mac"],
      recent_runs: [],
      task_template: {
        trigger: { type: "event", debounce_sec: 0, debounce_mode: "fixed", dedup_window_sec: 0, max_wait_sec: 3600, allowed_actions: ["fire"] },
        steps: [{ agents: ["mac--codex"] }],
        input_text: "事件",
        notify_mode: "errors_only",
      },
    },
    {
      id: "edge-muted",
      agent_id: "mac--codex",
      agent_device_id: "dev-mac",
      agent_device_name: "Studio Mac",
      name: "助手自管静音任务",
      driver: "edge",
      trigger_type: "edge",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: false,
      health: "paused",
      next_expected_at: null,
      recent_runs: [],
    },
    {
      id: "edge-active",
      agent_id: "leader-1",
      name: "助手自管活跃任务 <script>xss</script>",
      driver: "edge",
      trigger_type: "edge",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      next_expected_at: now + 6 * 3600_000,
      last_tick_at: now - 1200_000,
      last_run: {
        id: "er1",
        state: "completed",
        summary: "上次正常",
      },
      recent_runs: [],
    },
  ];
  return { devices, agents, schedules };
}

test("PR1 列表：去 KPI 与分组切换、三固定分组、空组隐藏、简洁行、事件/暂停/静音与自管语义", () => {
  const { devices, agents, schedules } = makeFixture();
  setState({
    scheduleFilter: "all",
    scheduleSearch: "",
    collapsedScheduleDeviceIds: [],
    selectedScheduleKey: null,
    showScheduleModal: null,
    state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules, playbooks: [] },
  });

  const el = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  renderSchedulesView(el, async () => {});
  const html = el.innerHTML;

  // 去 KPI 条和分组切换
  assert.equal(html.includes("kpi-strip"), false);
  assert.equal(html.includes("data-sch-group="), false);
  assert.equal(html.includes("按触发源"), false);
  assert.equal(html.includes("按设备与节点"), false);

  // 三固定分组按序出现
  const idxHub = html.indexOf("按时间运行");
  const idxEvent = html.indexOf("事件触发");
  const idxEdge = html.indexOf("助手自己管理");
  assert.ok(idxHub >= 0 && idxEvent > idxHub && idxEdge > idxEvent);

  // 顶部仅保留 3 个筛选芯片（全部 / 需关注 / 已暂停或静音），计数随搜索联动
  assert.match(html, /data-sch-filter="all"[^>]*>[\s\S]*?data-sch-filter-count="all">7</);
  assert.match(html, /data-sch-filter="attention"[^>]*>[\s\S]*?data-sch-filter-count="attention">1</);
  assert.match(html, /data-sch-filter="disabled"[^>]*>[\s\S]*?data-sch-filter-count="disabled">3</);
  assert.equal(html.includes('data-sch-filter="notify_failed"'), false);
  assert.equal(html.includes('data-sch-filter="paused"'), false);
  assert.equal(html.includes('data-sch-filter="muted"'), false);
  assert.equal(html.includes('data-sch-filter="hub"'), false);
  assert.equal(html.includes('data-sch-filter="event"'), false);
  assert.equal(html.includes('data-sch-filter="edge"'), false);

  // 默认行去掉步骤数/提醒规则/协作类型/sparkline 噪音
  assert.equal(html.includes("2 步 + 收尾"), false);
  assert.equal(html.includes("条件提醒"), false);
  assert.equal(html.includes("run-sparkline"), false);
  assert.equal(html.includes("负责人协作"), false);

  // 启用事件显示「等待触发」；暂停事件不得显示「等待触发」且头部不把暂停任务计入排队总数
  const eventPausedBlock = html.slice(html.indexOf("已暂停事件触发"), html.indexOf("已暂停事件触发") + 1600);
  assert.ok(eventPausedBlock.includes("已暂停接收触发"));
  assert.equal(eventPausedBlock.includes("等待触发"), false);
  const eventHead = html.match(/<header[^>]*sch-event-head[^>]*>[\s\S]*?<\/header>/)?.[0] || "";
  assert.equal(eventHead.includes("排队"), false, "暂停事件的遗留待派不得混入活跃头部排队数");

  // 中台用暂停运行/恢复运行；自管使用「关闭逾期提醒 / 恢复逾期提醒」并如实说明仅静默逾期提醒、失败仍可能触发通知；预期上报不写成下次运行
  assert.ok(html.includes("暂停运行"));
  assert.ok(html.includes("恢复运行"));
  assert.ok(html.includes("关闭逾期提醒"));
  assert.ok(html.includes("恢复逾期提醒"));
  assert.ok(html.includes("已关闭逾期提醒"));
  assert.ok(html.includes("任务仍会自己执行"));
  assert.ok(html.includes("失败仍可能触发通知"));
  assert.equal(html.includes("超时与失败提醒"), false, "自管提醒文案不得承诺关闭失败提醒");
  assert.ok(html.includes("预期上报："));
  const edgeActiveBlock = html.slice(html.indexOf("助手自管活跃任务"), html.indexOf("助手自管活跃任务") + 1800);
  assert.equal(edgeActiveBlock.includes("下次运行"), false, "自管项预期上报不得写成下次运行");
  assert.equal(edgeActiveBlock.includes("<script>xss</script>"), false, "名称必须 HTML 转义");
  assert.ok(edgeActiveBlock.includes("&lt;script&gt;xss&lt;/script&gt;"));

  // 执行成功但推送失败：标明「已完成，通知未送达」，提供「查看结果」，且弱化重跑按钮
  const notifyFailBlock = html.slice(html.indexOf("日报生成（推送故障）"), html.indexOf("日报生成（推送故障）") + 2200);
  assert.ok(notifyFailBlock.includes("已完成，通知未送达"));
  assert.ok(notifyFailBlock.includes("查看结果"));
  assert.ok(notifyFailBlock.includes("btn-subtle-rerun"));
  assert.equal(notifyFailBlock.includes("is-fail"), false, "推送失败不得标成执行失败红点");

  // 旧筛选 muted 映射到 disabled（包含已暂停与已静音三组）
  setState({ scheduleFilter: "muted" });
  renderSchedulesView(el, async () => {});
  assert.ok(el.innerHTML.includes("sch-hub-section"));
  assert.ok(el.innerHTML.includes("sch-event-section"));
  assert.ok(el.innerHTML.includes("sch-edge-section"));
  assert.equal(el.innerHTML.includes("跨电脑晨间巡检"), false);
  assert.equal(el.innerHTML.includes("日报生成（推送故障）"), false);
  assert.ok(el.innerHTML.includes("暂停中的中台任务"));
  assert.ok(el.innerHTML.includes("已暂停事件触发"));
  assert.ok(el.innerHTML.includes("助手自管静音任务"));

  // 旧筛选 abnormal / notify_failed 映射到 attention，仅显示需关注项（同一配置只计一次）
  setState({ scheduleFilter: "notify_failed" });
  renderSchedulesView(el, async () => {});
  assert.ok(el.innerHTML.includes("sch-hub-section"));
  assert.equal(el.innerHTML.includes("sch-event-section"), false);
  assert.equal(el.innerHTML.includes("sch-edge-section"), false);
  assert.ok(el.innerHTML.includes("日报生成（推送故障）"));
  assert.ok(el.innerHTML.includes("无需重复执行"));
});

test("PR1 搜索与计数一致：多步关联电脑命中、筛选计数随搜索联动、不搜索密钥", () => {
  const { devices, agents, schedules } = makeFixture();
  setState({
    scheduleFilter: "all",
    scheduleSearch: "",
    collapsedScheduleDeviceIds: [],
    state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules, playbooks: [] },
  });

  const countEls = new Map();
  for (const id of ["all", "attention", "disabled"]) {
    countEls.set(id, makeFakeEl({ tagName: "SPAN" }));
  }
  const listRegion = makeFakeEl({ tagName: "DIV" });
  const searchInput = makeFakeEl({ tagName: "INPUT", value: "" });
  const host = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#schedules-list-region") return listRegion;
      if (sel === "#sch-search-input") return searchInput;
      const m = /^\[data-sch-filter-count="([a-z_]+)"\]$/.exec(sel);
      return m ? countEls.get(m[1]) || null : null;
    },
    querySelectorAll: () => [],
  };

  renderSchedulesView(host, async () => {});

  // 搜索第 2 步才涉及的电脑名称 "Office Win"
  searchInput.value = "Office Win";
  searchInput.dispatch("input");
  assert.ok(listRegion.innerHTML.includes("跨电脑晨间巡检"));
  assert.equal(listRegion.innerHTML.includes("日报生成（推送故障）"), false);
  assert.equal(countEls.get("all").textContent, "1");
  assert.equal(countEls.get("attention").textContent, "0");
  assert.equal(countEls.get("disabled").textContent, "0");
  assert.ok(listRegion.innerHTML.includes(">1 项</span>"), "重绘后的分组头应显示筛选后数量");

  // 不得凭 secret 或 params 字段命中
  searchInput.value = "acme/demo";
  searchInput.dispatch("input");
  assert.equal(listRegion.innerHTML.includes("跨电脑晨间巡检"), false);
  assert.equal(countEls.get("all").textContent, "0");
  assert.ok(listRegion.innerHTML.includes("清除筛选与搜索"));
});

test("PR1 通知投递判定：严格区分未送达、静音、未命中、无渠道、无记录与空转", () => {
  assert.equal(resolveNotifyDeliveryStatus({ status: "sent", sent: 2, total: 2 }).isFailure, false);
  assert.equal(resolveNotifyDeliveryStatus({ status: "muted" }).isFailure, false);
  assert.equal(resolveNotifyDeliveryStatus({ status: "skipped" }).isFailure, false);
  assert.equal(resolveNotifyDeliveryStatus({ status: "no_channels" }).isFailure, false);
  assert.equal(resolveNotifyDeliveryStatus(null).isFailure, false);
  assert.equal(resolveNotifyDeliveryStatus({ status: "failed" }).isFailure, true);
  assert.equal(resolveNotifyDeliveryStatus({ status: "partial", sent: 1, total: 2 }).isFailure, true);

  for (const st of ["muted", "skipped", "no_channels", "pending", "sent"]) {
    assert.equal(
      isScheduleNotifyDeliveryIssue({ driver: "hub", last_run: { state: "completed", notify_audit: { delivery: { status: st } } } }),
      false,
      `${st} 不得判为通知未送达`
    );
  }
  assert.equal(
    isScheduleNotifyDeliveryIssue({ driver: "hub", last_run: { state: "noop", notify_audit: { delivery: { status: "failed" } } } }),
    false,
    "noop 空转不得判为通知未送达"
  );
  assert.equal(
    isScheduleNotifyDeliveryIssue({ driver: "hub", last_run: { state: "failed", notify_audit: { delivery: { status: "failed" } } } }),
    false,
    "执行失败与通知未送达必须分开"
  );
  assert.equal(
    isScheduleNotifyDeliveryIssue({ driver: "hub", last_run: { state: "completed", notify_audit: { delivery: { status: "failed" } } } }),
    true
  );
});

test("PR1 抽屉：不补造缺失归属、推送失败横幅不诱导重跑、保留编辑草稿与自管开关文案", async () => {
  const origDoc = globalThis.document;
  const origGetWf = api.getWorkflow;
  globalThis.document = { getElementById: () => null, activeElement: null };
  try {
    clearScheduleDrawerCache();
    const { devices, agents, schedules } = makeFixture();
    // 缺失 created_by / updated_by 的历史记录不得补造「由 机主 创建」
    const noAttrSch = {
      id: "legacy-no-attr",
      agent_id: "__hub__",
      name: "无归属老任务",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "0 10 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      recent_runs: [],
      task_template: { input_text: "old", steps: [{ agents: ["mac--codex"] }] },
    };
    setState({
      selectedScheduleKey: "__hub__:::legacy-no-attr",
      scheduleDrawerTab: "run",
      state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules: [noAttrSch, ...schedules], playbooks: [] },
    });
    const host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderScheduleDrawer(host, async () => {});
    assert.equal(host.innerHTML.includes("由 机主 创建"), false, "缺失归属时不得补造历史创建人");

    // 有明确归属时如实展示
    setState({ selectedScheduleKey: "__hub__:::cron-multi-win", scheduleDrawerTab: "run" });
    api.getWorkflow = async () => ({ workflow_run: { id: "wf-x", status: "completed", steps: [], step_states: [] }, tasks: [] });
    renderScheduleDrawer(host, async () => {});
    assert.ok(host.innerHTML.includes("由 机主 创建"));
    assert.ok(host.innerHTML.includes("最近由 Muse 总管 修改"));

    // 推送失败横幅在 run 面板提示无需重跑并提供查看结果入口
    api.getWorkflow = async () => ({
      workflow_run: {
        id: "wf-notify-fail",
        context_id: "ctx-notify-fail",
        status: "completed",
        title: "日报",
        steps: [{ key: "step-1", name: "执行", agents: ["mac--codex"] }],
        step_states: [{ status: "completed" }],
        notify_audit: { mode: "always", matched: true, delivery: { status: "failed", sent: 0, total: 1, error: "Bark HTTP 502" } },
      },
      tasks: [],
    });
    const runPanel = makeFakeEl({ tagName: "DIV" });
    const notifyHost = {
      innerHTML: "",
      querySelector: (sel) => (sel === "[data-sch-run-panel]" ? runPanel : null),
      querySelectorAll: () => [],
    };
    setState({ selectedScheduleKey: "__hub__:::cron-notify-fail", scheduleDrawerTab: "run" });
    renderScheduleDrawer(notifyHost, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(runPanel.innerHTML.includes("无需重跑"));
    assert.ok(runPanel.innerHTML.includes("查看结果"));
    assert.ok(runPanel.innerHTML.includes("通知未送达"));

    // 抽屉编辑标签页在实时刷新 refreshScheduleDrawerStatus 下绝不重建编辑区，切页签保留草稿
    setState({ selectedScheduleKey: "__hub__:::cron-multi-win", scheduleDrawerTab: "edit" });
    renderScheduleDrawer(host, async () => {});
    const draft = getScheduleEditDraftSnapshot("cron-multi-win");
    draft.name = "临时改名草稿";
    const statusDot = makeFakeEl({ tagName: "SPAN" });
    const healthPill = makeFakeEl({ tagName: "SPAN" });
    const editPanelTouch = { touched: false };
    refreshScheduleDrawerStatus({
      querySelector(sel) {
        if (sel === "[data-sch-drawer-status-dot]") return statusDot;
        if (sel === "[data-sch-drawer-health-pill]") return healthPill;
        if (sel === "[data-sch-edit-panel]") { editPanelTouch.touched = true; return makeFakeEl(); }
        return null;
      },
    });
    assert.equal(editPanelTouch.touched, false);
    setState({ scheduleDrawerTab: "history" });
    renderScheduleDrawer(host, async () => {});
    setState({ scheduleDrawerTab: "edit" });
    renderScheduleDrawer(host, async () => {});
    assert.equal(getScheduleEditDraftSnapshot("cron-multi-win")?.name, "临时改名草稿");
    assert.ok(host.innerHTML.includes("临时改名草稿"));

    // 助手自管抽屉如实说明关闭后仅静默逾期提醒、任务仍继续执行且失败仍可能触发通知
    setState({ selectedScheduleKey: "mac--codex:::edge-muted", scheduleDrawerTab: "edit" });
    renderScheduleDrawer(host, async () => {});
    assert.ok(host.innerHTML.includes("关闭后仅静默逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知"));
    assert.equal(host.innerHTML.includes("超时与失败提醒"), false, "自管抽屉不得承诺关闭失败提醒");
    assert.ok(host.innerHTML.includes("已关闭逾期提醒"));
    assert.ok(host.innerHTML.includes("恢复逾期提醒"));
  } finally {
    globalThis.document = origDoc;
    api.getWorkflow = origGetWf;
    clearScheduleDrawerCache();
    setState({ selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});

test("PR2 新建与编辑：默认四问+高级摘要折叠、无重复控件、快捷命令参数就地展示、改名不丢配置、错误展开聚焦", () => {
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    const { devices, agents, schedules } = makeFixture();
    setState({
      showScheduleModal: "hub",
      scheduleModalPrefill: null,
      state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules, playbooks: [] },
    });

    // 1) 新建弹窗默认四问 + 高级区折叠 + novalidate + 显示时区
    resetScheduleModalState("hub");
    const modalEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderScheduleModal(modalEl, async () => {});
    assert.ok(modalEl.innerHTML.includes("novalidate"));
    assert.ok(modalEl.innerHTML.includes("什么时候"));
    assert.ok(modalEl.innerHTML.includes("做什么"));
    assert.ok(modalEl.innerHTML.includes("谁来做"));
    assert.ok(modalEl.innerHTML.includes("何时提醒"));
    assert.ok(modalEl.innerHTML.includes("data-sch-preview-tz"));
    assert.ok(modalEl.innerHTML.includes("Asia/Shanghai"));
    assert.equal(/<details[^>]*data-sch-adv-root[^>]*\bopen\b/.test(modalEl.innerHTML), false, "高级设置默认必须折叠");
    assert.equal((modalEl.innerHTML.match(/data-sch-step-agent="0"/g) || []).length > 0, true);
    assert.equal(
      modalEl.innerHTML.indexOf('data-sch-step-agent="0"') < modalEl.innerHTML.indexOf("data-sch-adv-root"),
      true,
      "单步选人应在问题 3 就地展示，且高级区不重复渲染"
    );

    // 2) 编辑复杂任务：默认仍折叠，摘要准确列出全部启用能力；无隐形 required
    const complexSch = schedules.find((s) => s.id === "cron-multi-win");
    const complexDraft = createHubFormDraft({ existing: complexSch });
    const summary = summarizeHubAdvancedConfig(complexDraft, agents);
    assert.match(summary.summaryText, /已启用：.*2 个步骤/);
    assert.match(summary.summaryText, /格式校验/);
    assert.match(summary.summaryText, /指定模型/);
    assert.match(summary.summaryText, /数据源检查/);
    assert.match(summary.summaryText, /收尾汇总/);
    assert.match(summary.summaryText, /汇总格式校验/);
    assert.match(summary.summaryText, /条件提醒（含 Bark）/);
    assert.match(summary.summaryText, /自定义超时/);

    const whoMultiHtml = renderHubWhoSection(complexDraft, agents, devices, []);
    assert.ok(whoMultiHtml.includes("当前已配置 2 个步骤"));
    assert.equal(whoMultiHtml.includes("data-sch-step-agent"), false, "多步摘要不得重复渲染选人复选框");
    const advHtml = renderHubAdvancedWorkspace(complexDraft, { agents, devices, playbooks: [], isCreate: false });
    assert.equal(/<details[^>]*data-sch-adv-root[^>]*\bopen\b/.test(advHtml), false, "复杂旧任务编辑时高级区默认折叠");
    assert.equal(/<[a-z][^>]*\srequired(?:\s|=|>)/i.test(advHtml), false, "折叠区内严禁存在原生 required 属性");

    const quickNotifyHtml = renderHubNotifyQuickSection(complexDraft);
    assert.ok(quickNotifyHtml.includes("已配置条件提醒"));
    assert.ok(quickNotifyHtml.includes("调整条件"));

    // 3) 仅修改名称保存：定时、事件、带脚本参数、多步协作全部语义不变，且不泄露 UI 标志
    const onlyRenameComplex = { ...complexDraft, name: "新名字-跨电脑" };
    const renamedComplexPayload = buildHubSchedulePayload(onlyRenameComplex, { isCreate: false });
    assert.equal(renamedComplexPayload.name, "新名字-跨电脑");
    assert.equal(renamedComplexPayload.cron_expr, undefined, "仅改名不重发 cron 字段");
    assert.equal("advOpen" in renamedComplexPayload, false);
    assert.equal("advSections" in renamedComplexPayload, false);
    assert.equal("eventAdvOpen" in renamedComplexPayload, false);
    assert.equal(renamedComplexPayload.task_template.steps.length, 2);
    assert.equal(renamedComplexPayload.task_template.steps[0].model, "gpt-5");
    assert.equal(renamedComplexPayload.task_template.steps[0].thinking_level, "high");
    assert.deepEqual(renamedComplexPayload.task_template.steps[0].receipt_schema, { type: "object", required: ["ok"] });
    assert.equal(renamedComplexPayload.task_template.summarize_by, "leader-1");
    assert.equal(renamedComplexPayload.task_template.summarize_model, "o3");
    assert.deepEqual(renamedComplexPayload.task_template.summarize_receipt_schema, { type: "object", required: ["summary"] });
    assert.strictEqual(renamedComplexPayload.task_template.notify_rule.value, "123");
    assert.deepEqual(renamedComplexPayload.task_template.notify_rule.bark, { level: "timeSensitive", group: "巡检", volume: 6 });
    assert.equal(renamedComplexPayload.task_template.check.preset, "github_issues");
    assert.equal(renamedComplexPayload.task_template.params.github_token, "***");
    assert.equal(renamedComplexPayload.task_template.params.custom_keep, "yes");
    assert.equal(renamedComplexPayload.task_template.max_retries, 1);
    assert.equal(renamedComplexPayload.task_template.priority, 7);
    assert.equal(renamedComplexPayload.task_template.timeout_sec, 300);

    const scriptEventSch = schedules.find((s) => s.id === "event-active-idle");
    const scriptDraft = createHubFormDraft({ existing: scriptEventSch });
    const scriptWhoHtml = renderHubWhoSection(scriptDraft, agents, devices, []);
    assert.ok(scriptWhoHtml.includes('data-sch-step-input="0"'), "单步快捷命令参数必须在问题 3 就地展示");
    assert.ok(scriptWhoHtml.includes("shift"));
    scriptDraft.name = "改名-事件脚本";
    const renamedScriptPayload = buildHubSchedulePayload(scriptDraft, { isCreate: false });
    assert.equal(renamedScriptPayload.name, "改名-事件脚本");
    assert.deepEqual(renamedScriptPayload.task_template.steps[0].inputs, { shift: "morning", dry_run: true });
    assert.equal(renamedScriptPayload.task_template.notify_mode, "receipt");
    assert.deepEqual(renamedScriptPayload.task_template.trigger, {
      type: "event",
      debounce_sec: 10,
      debounce_mode: "fixed",
      dedup_window_sec: 60,
      max_wait_sec: 120,
      allowed_actions: ["fire", "cancel"],
    });

    // 4) 验证失败自动展开对应折叠区、展示 alert 并聚焦错误字段
    const advRootEl = makeFakeEl({ tagName: "DETAILS", open: false });
    const secStepsEl = makeFakeEl({ tagName: "DETAILS", open: false });
    const step0AdvEl = makeFakeEl({ tagName: "DETAILS", open: false });
    const schemaInputEl = makeFakeEl({ tagName: "TEXTAREA" });
    const secNotifyEl = makeFakeEl({ tagName: "DETAILS", open: false });
    const barkAdvEl = makeFakeEl({ tagName: "DETAILS", open: false });
    const barkVolEl = makeFakeEl({ tagName: "INPUT" });
    const formErrEl = makeFakeEl({ tagName: "DIV", classes: ["hidden"] });
    const errHost = {
      querySelector(sel) {
        if (sel === "[data-sch-adv-root]") return advRootEl;
        if (sel === '[data-sch-adv-section="steps"]') return secStepsEl;
        if (sel === '[data-sch-step-adv="0"]') return step0AdvEl;
        if (sel === '[data-sch-step-schema="0"]') return schemaInputEl;
        if (sel === '[data-sch-adv-section="notify"]') return secNotifyEl;
        if (sel === "[data-sch-notify-bark-adv]") return barkAdvEl;
        if (sel === '[data-sch-notify-bark="volume"]') return barkVolEl;
        if (sel === "[data-sch-form-error]") return formErrEl;
        return null;
      },
      querySelectorAll: () => [],
    };
    const errDraft = createHubFormDraft({ existing: complexSch });
    assert.equal(revealHubFormValidationError(errHost, errDraft, "第 1 步 receipt_schema 不是合法 JSON：Unexpected token"), true);
    assert.equal(advRootEl.open, true);
    assert.equal(secStepsEl.open, true);
    assert.equal(step0AdvEl.open, true);
    assert.equal(schemaInputEl.focused, true);
    assert.equal(errDraft.advOpen, true);
    assert.equal(errDraft.advSections.steps, true);
    assert.equal(formErrEl.classList.contains("hidden"), false);

    assert.equal(revealHubFormValidationError(errHost, errDraft, "notify_rule.bark.volume 必须是 0 到 10 之间的整数"), true);
    assert.equal(secNotifyEl.open, true);
    assert.equal(barkAdvEl.open, true);
    assert.equal(barkVolEl.focused, true);

    assert.equal(locateHubFormError("Headers 不是合法 JSON", errDraft).fieldSelector, '[data-sch-check-field="headersText"]');
    assert.equal(locateHubFormError("超时时间必须是 10 到 3600 之间的整数秒", errDraft).section, "runtime");

    // 5) 时区预览保留原 previewNextRunText 契约，并提供 formatNextRunAtText
    const anchor = Date.UTC(2026, 11, 23, 2, 0, 0); // 2026-12-23 10:00 Asia/Shanghai
    assert.equal(formatNextRunAtText(Date.UTC(2026, 11, 23, 12, 30, 0), "Asia/Shanghai", anchor), "今天 20:30");
    assert.equal(formatNextRunAtText(Date.UTC(2026, 11, 24, 0, 0, 0), "Asia/Shanghai", anchor), "明天 08:00");
    const pickerHtml = renderHumanTimePicker(createHubFormDraft({ existing: null }), { isCreate: true });
    assert.ok(pickerHtml.includes("data-sch-preview-tz"));
    assert.ok(pickerHtml.includes("Asia/Shanghai"));

    // 6) 安全复制接入说明不含密钥
    const guide = buildHookAiGuide({ trigger: scriptEventSch.task_template.trigger });
    assert.equal(guide.includes("ah_hk_"), true);
    assert.equal(guide.includes("event-active-idle"), false);
    assert.equal(guide.includes("sk-"), false);
  } finally {
    globalThis.document = origDoc;
    resetScheduleModalState("hub");
    setState({ showScheduleModal: null, state: null });
  }
});

test("PR1 交互：键盘折叠、忽略并顺延确认守卫、查看结果直达线程与自管关闭提醒", async () => {
  const origDoc = globalThis.document;
  const origConfirm = globalThis.confirm;
  const origAck = api.ackSchedule;
  const origUpsert = api.upsertSchedule;
  const calls = { ack: 0, upsert: [] };
  try {
    globalThis.document = { getElementById: () => null };
    globalThis.confirm = () => false;
    api.ackSchedule = async () => { calls.ack += 1; return { skipped_window: true }; };
    api.upsertSchedule = async (id, body, agentId) => { calls.upsert.push({ id, body, agentId }); return { ok: true }; };

    const { devices, agents, schedules } = makeFixture();
    const missedEdge = {
      ...schedules.find((s) => s.id === "edge-active"),
      id: "edge-missed",
      name: "超时自管任务",
      health: "missed",
      missed: true,
      overdue_ms: 15 * 60_000,
    };
    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      collapsedScheduleDeviceIds: [],
      activeTab: "schedules",
      selectedThreadId: null,
      state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules: [missedEdge, ...schedules], playbooks: [] },
    });

    const toggleCollapseEl = makeFakeEl({ tagName: "DIV", attrs: { "data-toggle-sch-collapse": "edge-dev:dev-mac" } });
    const ackBtn = makeFakeEl({ tagName: "BUTTON", attrs: { "data-sch-ack": "leader-1:::edge-missed", "data-sch-health": "missed" } });
    const viewResultBtn = makeFakeEl({ tagName: "BUTTON", attrs: { "data-sch-view-result": "__hub__:::cron-notify-fail", "data-sch-result-ctx": "ctx-notify-fail" } });
    const muteBtn = makeFakeEl({ tagName: "BUTTON", attrs: { "data-sch-toggle-btn": "leader-1:::edge-missed", "data-next-enabled": "0" } });
    const listRegion = {
      innerHTML: "",
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === "[data-toggle-sch-collapse]") return [toggleCollapseEl];
        if (sel === "[data-sch-ack]") return [ackBtn];
        if (sel === "[data-sch-view-result]") return [viewResultBtn];
        if (sel === "[data-sch-toggle-btn]") return [muteBtn];
        return [];
      },
    };
    const host = {
      innerHTML: "",
      querySelector: (sel) => (sel === "#schedules-list-region" ? listRegion : null),
      querySelectorAll: () => [],
    };
    renderSchedulesView(host, async () => {});

    // 键盘 Enter 触发折叠
    toggleCollapseEl.dispatch("keydown", { key: "Enter" });
    assert.deepEqual(store.collapsedScheduleDeviceIds, ["edge-dev:dev-mac"]);

    // 取消确认不得调用 ackSchedule
    ackBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.ack, 0);

    // 关闭自管异常提醒传入 agentId 与 enabled: false
    muteBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls.upsert, [{ id: "edge-missed", body: { enabled: false }, agentId: "leader-1" }]);

    // 查看结果直达线程
    viewResultBtn.dispatch("click");
    assert.equal(store.activeTab, "threads");
    assert.equal(store.selectedThreadId, "ctx-notify-fail");
  } finally {
    globalThis.document = origDoc;
    globalThis.confirm = origConfirm;
    api.ackSchedule = origAck;
    api.upsertSchedule = origUpsert;
    setState({ activeTab: "home", selectedThreadId: null, collapsedScheduleDeviceIds: [], state: null });
  }
});

test("PR2 交互：单步切多步自动展开且无重复控件、时区徽章随编辑更新、简单定时仅改名不发周期", () => {
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    const { devices, agents } = makeFixture();
    setState({ state: { hub_timezone: "Asia/Shanghai", devices, agents, schedules: [], playbooks: [] } });

    const simpleSch = {
      id: "simple-cron",
      agent_id: "__hub__",
      name: "简单每日任务",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "30 8 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      recent_runs: [],
      task_template: { input_text: "巡检", steps: [{ agents: ["mac--codex"] }], notify_mode: "errors_only" },
    };
    const draft = createHubFormDraft({ existing: simpleSch });
    draft.name = "简单每日任务-改名";
    const renamed = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal(renamed.name, "简单每日任务-改名");
    assert.equal(renamed.cron_expr, undefined);
    assert.equal(renamed.timezone, undefined);

    const addStepBtn = makeFakeEl({ tagName: "BUTTON" });
    const advRoot = makeFakeEl({ tagName: "DETAILS", open: false });
    const stepsSec = makeFakeEl({ tagName: "DETAILS", open: false });
    const whoSlot = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
    const stepsSlot = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
    const advSummary = makeFakeEl({ tagName: "SPAN" });
    const tzInput = makeFakeEl({ tagName: "INPUT", value: "Asia/Shanghai", attrs: { "data-sch-adv": "timezone" } });
    const previewEl = makeFakeEl({ tagName: "DIV" });

    const host = {
      querySelector(sel) {
        if (sel === "[data-sch-who-slot]") return whoSlot;
        if (sel === "[data-sch-steps-slot]") return stepsSlot;
        if (sel === "[data-sch-adv-root]") return advRoot;
        if (sel === '[data-sch-adv-section="steps"]') return stepsSec;
        if (sel === "[data-sch-adv-summary]") return advSummary;
        if (sel === "[data-sch-add-step]") return addStepBtn;
        if (sel === "[data-sch-preview-text]") return previewEl;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-sch-adv]") return [tzInput];
        return [];
      },
    };
    bindHubFormEvents(host, draft, { agents, devices, playbooks: [], isCreate: false });

    tzInput.value = "UTC";
    tzInput.dispatch("input");
    assert.ok(previewEl.innerHTML.includes("UTC"));
    assert.match(advSummary.textContent, /自定义时区/);

    addStepBtn.dispatch("click");
    assert.equal(draft.steps.length, 2);
    assert.equal(advRoot.open, true);
    assert.equal(stepsSec.open, true);
    assert.ok(whoSlot.innerHTML.includes("当前已配置 2 个步骤"));
    assert.equal(whoSlot.innerHTML.includes("data-sch-step-agent"), false);
    assert.ok(stepsSlot.innerHTML.includes('data-sch-step-agent="1"'));
    assert.match(advSummary.textContent, /2 个步骤/);
  } finally {
    globalThis.document = origDoc;
    setState({ state: null });
  }
});

test("PR1/PR2 手机布局 CSS 区块独立追加且无写死横向溢出", () => {
  const css = fs.readFileSync(path.resolve("src/web/styles.css"), "utf8");
  const markerIdx = css.indexOf("/* === Automation UI (a2a-hub #222 Phase 1 PR1/PR2) === */");
  assert.ok(markerIdx > 0, "styles.css 末尾应包含独立限定的 Automation UI 区块");
  const block = css.slice(markerIdx);
  assert.ok(block.includes("@media (max-width: 780px)"));
  assert.ok(block.includes("@media (max-width: 480px)"));
  assert.ok(block.includes("overflow-wrap: anywhere"));
  assert.ok(block.includes(".sch-drawer-panel"));
  assert.ok(block.includes(".sch-modal-card"));
});

test("F3/模型失效用语统一：未上报模型目录改名保留 thinking_level、内嵌/显式不支持仍剥离、列表与抽屉统一「模型配置失效」", () => {
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, activeElement: null };
  try {
    const agents = [
      { id: "no-catalog", name: "无目录助手", kind: "cloud", role: "worker", enabled: true, online: true },
      { id: "agy-node", name: "Agy", kind: "device-worker", platform: "agy", enabled: true, online: true },
      {
        id: "explicit-no-think",
        name: "显式不支持",
        kind: "cloud",
        role: "worker",
        enabled: true,
        online: true,
        metadata: { model_thinking: { "m-no": [] } },
      },
    ];
    const invalidSch = {
      id: "invalid-model-sch",
      agent_id: "__hub__",
      name: "失效模型任务",
      driver: "hub",
      trigger_type: "cron",
      cron_expr: "0 9 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      has_invalid_model: true,
      recent_runs: [],
      task_template: {
        input_text: "处理",
        steps: [
          { agents: ["no-catalog"], thinking_level: "high" },
          { agents: ["agy-node"], model: "gemini-4-hydrogen-medium", thinking_level: "high" },
          { agents: ["explicit-no-think"], model: "m-no", thinking_level: "high" },
        ],
      },
    };
    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      collapsedScheduleDeviceIds: [],
      selectedScheduleKey: "__hub__:::invalid-model-sch",
      scheduleDrawerTab: "run",
      state: { hub_timezone: "Asia/Shanghai", devices: [], agents, schedules: [invalidSch], playbooks: [] },
    });

    const draft = createHubFormDraft({ existing: invalidSch });
    draft.name = "只改名";
    const payload = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal(payload.task_template.steps[0].thinking_level, "high", "未上报模型目录时改名不得清空 thinking_level");
    assert.equal(payload.task_template.steps[1].thinking_level, undefined, "内嵌思考档位模型仍须剥离");
    assert.equal(payload.task_template.steps[2].thinking_level, undefined, "显式声明不支持思考的模型仍须剥离");

    const listEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderSchedulesView(listEl, async () => {});
    assert.ok(listEl.innerHTML.includes("模型配置失效"));
    assert.equal(listEl.innerHTML.includes("模型已失效"), false);

    const drawerEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    clearScheduleDrawerCache();
    renderScheduleDrawer(drawerEl, async () => {});
    assert.ok(drawerEl.innerHTML.includes("模型配置失效"));
    assert.equal(drawerEl.innerHTML.includes("模型已失效"), false);
  } finally {
    globalThis.document = origDoc;
    clearScheduleDrawerCache();
    setState({ selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});
