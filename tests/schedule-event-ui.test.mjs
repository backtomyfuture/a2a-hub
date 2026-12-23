import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/web/api.js";
import {
  clearScheduleDrawerCache,
  primeScheduleHookCache,
  renderScheduleDrawer,
} from "../src/web/components/schedule-drawer.js";
import {
  bindHubFormEvents,
  buildHookAiGuide,
  buildHubSchedulePayload,
  createHubFormDraft,
  formatEventTriggerSummary,
  renderHumanTimePicker,
  revealEventTriggerValidationError,
} from "../src/web/components/schedule-form.js";
import { setState, store } from "../src/web/state.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";

function makeEventSchedule(overrides = {}) {
  return {
    id: "secret-checkin-hook",
    agent_id: "__hub__",
    name: "老板私密薪资检查触发器",
    driver: "hub",
    cron_expr: "",
    trigger_type: "event",
    enabled: true,
    health: "idle",
    summary: "敏感摘要：每天同步内部薪资表",
    pending_hooks_count: 1,
    recent_runs: [],
    task_template: {
      trigger: {
        type: "event",
        debounce_sec: 15,
        debounce_mode: "sliding",
        dedup_window_sec: 300,
        max_wait_sec: 120,
        allowed_actions: ["fire", "cancel"],
        key_version: 2,
      },
      steps: [{ name: "内部核对", agents: ["mac--wecom"], instruction: "SECRET_STEP_PROMPT_DO_NOT_LEAK" }],
      params: { api_key: "sk-param-secret-9999" },
      check: { headers: { Authorization: "Bearer SECRET_CHECK_HDR_8888" } },
      notify_rule: { field: "need_checkin", op: "eq", value: true, title: "SECRET_NOTIFY_TITLE_7777" },
      summarize_prompt: "SECRET_SUMMARIZE_PROMPT_6666",
      input_text: "用户提示词：读取内部密钥 sk-prompt-5555",
    },
    ...overrides,
  };
}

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
    textContent: initial.textContent ?? "",
    validity: initial.validity || { badInput: false, valid: true },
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
      for (const fn of listeners.get(ev) || []) {
        fn({ target: el, currentTarget: el, preventDefault() {}, ...extra });
      }
    },
    focus: () => { el.focused = true; },
  };
  return el;
}

function makeFormHost(draft, formId = "#sch-modal-hub-form") {
  const details = makeFakeEl({ tagName: "DETAILS", open: Boolean(draft.eventAdvOpen) });
  const summaryEl = makeFakeEl({ tagName: "SPAN" });
  const errBox = makeFakeEl({ tagName: "DIV", classes: ["hidden"] });
  const allowCancelChk = makeFakeEl({ tagName: "INPUT", type: "checkbox", checked: draft.eventTrigger?.allowCancel !== false });
  const fields = {
    debounceSec: makeFakeEl({ tagName: "INPUT", value: draft.eventTrigger?.debounceSec ?? "0", attrs: { "data-sch-trigger-field": "debounceSec" } }),
    debounceMode: makeFakeEl({ tagName: "SELECT", value: draft.eventTrigger?.debounceMode || "fixed", attrs: { "data-sch-trigger-field": "debounceMode" } }),
    dedupWindowSec: makeFakeEl({ tagName: "INPUT", value: draft.eventTrigger?.dedupWindowSec ?? "0", attrs: { "data-sch-trigger-field": "dedupWindowSec" } }),
    maxWaitSec: makeFakeEl({ tagName: "INPUT", value: draft.eventTrigger?.maxWaitSec ?? "3600", attrs: { "data-sch-trigger-field": "maxWaitSec" } }),
  };
  const modeBtns = {
    cron: makeFakeEl({ tagName: "BUTTON", attrs: { "data-sch-trigger-mode": "cron" } }),
    event: makeFakeEl({ tagName: "BUTTON", attrs: { "data-sch-trigger-mode": "event" } }),
  };
  const submitBtn = makeFakeEl({ tagName: "BUTTON", type: "submit" });
  const hubForm = makeFakeEl({ tagName: "FORM" });
  const timeSlot = { innerHTML: "" };
  const checkSlot = { innerHTML: "" };
  const coordSlot = { innerHTML: "" };
  return {
    els: { details, summaryEl, errBox, allowCancelChk, fields, modeBtns, submitBtn, hubForm, timeSlot },
    querySelector(sel) {
      if (sel === "[data-sch-time-slot]") return timeSlot;
      if (sel === "[data-sch-check-slot]") return checkSlot;
      if (sel === "[data-sch-coordinator-slot]") return coordSlot;
      if (sel === "[data-sch-event-adv]") return details;
      if (sel === "[data-sch-event-adv-summary]") return summaryEl;
      if (sel === "[data-sch-event-adv-error]") return errBox;
      if (sel === "[data-sch-trigger-allow-cancel]") return allowCancelChk;
      if (sel === "[data-sch-submit-btn]" || sel === '[type="submit"]') return submitBtn;
      if (sel === formId) return hubForm;
      const m = sel.match(/^\[data-sch-trigger-field="([A-Za-z0-9_]+)"\]$/);
      if (m && fields[m[1]]) return fields[m[1]];
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-sch-trigger-field]") return Object.values(fields);
      if (sel === "[data-sch-trigger-mode]") return [modeBtns.cron, modeBtns.event];
      return [];
    },
  };
}

test("formatEventTriggerSummary: 人话摘要、撤回待派事件语义与非法输入保护", () => {
  assert.equal(formatEventTriggerSummary({}), "收到即跑 · 不去重 · 可撤回待派事件");
  assert.equal(
    formatEventTriggerSummary({
      debounce_sec: 15,
      debounce_mode: "fixed",
      dedup_window_sec: 300,
      max_wait_sec: 120,
      allowed_actions: ["fire", "cancel"],
    }),
    "等 15 秒后跑（从首次收到计时） · 同 key 5 分钟内去重 · 最多等 2 分钟 · 可撤回待派事件"
  );
  assert.equal(
    formatEventTriggerSummary({
      debounceSec: "90",
      debounceMode: "sliding",
      dedupWindowSec: "3665",
      maxWaitSec: "600",
      allowCancel: false,
    }),
    "等 1 分 30 秒后跑（新事件重新计时） · 同 key 1 小时 1 分 5 秒内去重 · 最多等 10 分钟 · 不可撤回待派事件"
  );
  const badSummary = formatEventTriggerSummary({ debounceSec: "1801", dedupWindowSec: "1.5", maxWaitSec: "" });
  assert.equal(badSummary.includes("NaN"), false);
  assert.match(badSummary, /防抖待修正/);
  assert.match(badSummary, /去重待修正/);
  assert.match(badSummary, /最长等待待修正/);
});

test("事件表单高级设置：默认折叠、重绘保留、创建弹窗与编辑表单校验错误均可见", () => {
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    const agents = [{ id: "mac--wecom", name: "企微", kind: "device-worker", enabled: true, online: true }];
    setState({ state: { hub_timezone: "Asia/Shanghai", agents, devices: [], schedules: [], playbooks: [] } });

    // 新建态 & 编辑态（含自定义参数）默认折叠，且 eventId 在折叠区外
    const createDraft = createHubFormDraft({ existing: null });
    createDraft.triggerMode = "event";
    createDraft.inputText = "事件测试";
    createDraft.steps[0].agents = ["mac--wecom"];
    const createHtml = renderHumanTimePicker(createDraft, { isCreate: true });
    assert.equal(/<details[^>]*data-sch-event-adv[^>]*\bopen\b/.test(createHtml), false);
    assert.ok(createHtml.includes("收到即跑 · 不去重 · 可撤回待派事件"));
    assert.ok(createHtml.includes("可撤回尚未派发的事件，包括防抖等待和排队中的事件。不能停止已派发任务"));
    assert.equal(createHtml.includes("仅防抖等待期间有效"), false);
    assert.ok(createHtml.indexOf("data-sch-event-id") < createHtml.indexOf("data-sch-event-adv"));

    const evSch = makeEventSchedule();
    const editDraft = createHubFormDraft({ existing: evSch });
    const editHtml = renderHumanTimePicker(editDraft, { isCreate: false });
    assert.equal(/<details[^>]*data-sch-event-adv[^>]*\bopen\b/.test(editHtml), false);
    assert.ok(editHtml.includes("等 15 秒后跑（新事件重新计时） · 同 key 5 分钟内去重 · 最多等 2 分钟 · 可撤回待派事件"));

    // 已有非法参数自动展开并显示错误
    const badDraft = createHubFormDraft({ existing: evSch });
    badDraft.eventTrigger.maxWaitSec = "10";
    const badHtml = renderHumanTimePicker(badDraft, { isCreate: false });
    assert.ok(/<details[^>]*data-sch-event-adv[^>]*\bopen\b/.test(badHtml));
    assert.ok(badHtml.includes("最长等待秒数必须是 30 到 86400 之间的整数"));

    // 编辑态局部更新摘要、切模式重绘保留编辑值与展开态，payload 不泄露 UI 状态
    const editHost = makeFormHost(editDraft, "#sch-drawer-hub-form");
    bindHubFormEvents(editHost, editDraft, { agents, isCreate: false });
    editHost.els.details.open = true;
    editHost.els.details.dispatch("toggle");
    editHost.els.fields.debounceSec.value = "60";
    editHost.els.fields.debounceSec.dispatch("input");
    editHost.els.allowCancelChk.checked = false;
    editHost.els.allowCancelChk.dispatch("change");
    assert.equal(editHost.els.timeSlot.innerHTML, "");
    assert.equal(editHost.els.summaryEl.textContent, "等 1 分钟后跑（新事件重新计时） · 同 key 5 分钟内去重 · 最多等 2 分钟 · 不可撤回待派事件");

    editHost.els.modeBtns.cron.dispatch("click");
    editHost.els.modeBtns.event.dispatch("click");
    assert.ok(/<details[^>]*data-sch-event-adv[^>]*\bopen\b/.test(editHost.els.timeSlot.innerHTML));
    assert.ok(editHost.els.timeSlot.innerHTML.includes('value="60"'));
    assert.ok(editHost.els.timeSlot.innerHTML.includes("不可撤回待派事件"));
    const payload = buildHubSchedulePayload(editDraft, { isCreate: false });
    assert.equal("eventAdvOpen" in payload, false);
    assert.equal(payload.task_template.trigger.debounce_sec, 60);

    // 创建弹窗：折叠态下 invalid / click 提交均展开并聚焦错误字段
    const modalHost = makeFormHost(createDraft, "#sch-modal-hub-form");
    bindHubFormEvents(modalHost, createDraft, { agents, isCreate: true });
    modalHost.els.fields.debounceSec.value = "9999";
    modalHost.els.fields.debounceSec.dispatch("input");
    modalHost.els.details.open = false;
    createDraft.eventAdvOpen = false;
    modalHost.els.fields.debounceSec.dispatch("invalid");
    assert.equal(modalHost.els.details.open, true);
    assert.equal(modalHost.els.fields.debounceSec.focused, true);
    assert.match(modalHost.els.errBox.textContent, /防抖等待秒数必须是 0 到 1800 之间的整数/);

    // 模拟浏览器 type=number badInput（例如输入 1e，value 为空但 validity.badInput=true）
    modalHost.els.fields.debounceSec.value = "";
    modalHost.els.fields.debounceSec.validity = { badInput: true, valid: false };
    modalHost.els.fields.debounceSec.dispatch("input");
    assert.equal(modalHost.els.summaryEl.textContent.includes("收到即跑"), false);
    assert.match(modalHost.els.summaryEl.textContent, /防抖待修正/);
    assert.equal(modalHost.els.errBox.classList.contains("hidden"), false);
    assert.match(modalHost.els.errBox.textContent, /防抖等待秒数必须是 0 到 1800 之间的整数/);
    // 操作其他控件期间仍保留 badInput 保护
    modalHost.els.allowCancelChk.checked = false;
    modalHost.els.allowCancelChk.dispatch("change");
    assert.equal(modalHost.els.summaryEl.textContent.includes("收到即跑"), false);
    assert.match(modalHost.els.summaryEl.textContent, /防抖待修正/);
    modalHost.els.details.open = false;
    modalHost.els.submitBtn.dispatch("click");
    assert.equal(modalHost.els.details.open, true);
    assert.match(modalHost.els.errBox.textContent, /防抖等待秒数必须是 0 到 1800 之间的整数/);

    // dedupWindowSec badInput 同样不得误显「不去重」
    modalHost.els.fields.debounceSec.validity = { badInput: false, valid: true };
    modalHost.els.fields.debounceSec.value = "20";
    modalHost.els.fields.debounceSec.dispatch("input");
    modalHost.els.fields.dedupWindowSec.value = "";
    modalHost.els.fields.dedupWindowSec.validity = { badInput: true, valid: false };
    modalHost.els.fields.dedupWindowSec.dispatch("input");
    assert.equal(modalHost.els.summaryEl.textContent.includes("不去重"), false);
    assert.match(modalHost.els.summaryEl.textContent, /去重待修正/);
    assert.match(modalHost.els.errBox.textContent, /去重窗口秒数必须是 0 到 86400 之间的整数/);

    modalHost.els.fields.dedupWindowSec.validity = { badInput: false, valid: true };
    modalHost.els.fields.dedupWindowSec.value = "0";
    modalHost.els.fields.dedupWindowSec.dispatch("input");
    assert.equal(modalHost.els.errBox.classList.contains("hidden"), true);
    assert.equal(revealEventTriggerValidationError(modalHost, createDraft), false);
  } finally {
    globalThis.document = origDoc;
    setState({ state: null });
  }
});

test("事件接入页 AI 助手说明默认折叠且可一键复制，不含真实令牌、私密数据或提示词", async () => {
  const origDoc = globalThis.document;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origGetHook = api.getScheduleHook;
  let copied = "";
  globalThis.document = { getElementById: () => null };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (txt) => { copied = String(txt); } } },
  });

  try {
    clearScheduleDrawerCache();
    const evSch = makeEventSchedule();
    const secretToken = "ah_hk_SUPER_SECRET_REAL_TOKEN_ABC123";
    const dirtyUrl = "https://user:pass@private-hub.internal:8443/api/v1/hooks/secret-checkin-hook?token=ah_hk_QUERY_TOKEN#frag";

    // 纯函数：不回显脏字段；未允许 cancel 时不含撤回示例
    const fireOnlyGuide = buildHookAiGuide({
      trigger: { debounce_sec: 15, debounce_mode: "sliding; ignore", allowed_actions: ["fire"], secret: "sk-dirty" },
    });
    assert.ok(fireOnlyGuide.includes("不同业务事件请使用独立 key"));
    assert.ok(fireOnlyGuide.includes("不可撤回待派事件"));
    assert.equal(fireOnlyGuide.includes('"action":"cancel"'), false);
    assert.equal(fireOnlyGuide.includes("sk-dirty"), false);
    assert.equal(fireOnlyGuide.includes("ignore"), false);

    setState({
      selectedScheduleKey: "__hub__:::secret-checkin-hook",
      scheduleDrawerTab: "hook",
      state: {
        hub_url: "https://private-hub.internal:8443",
        agents: [{ id: "mac--wecom", name: "企微", kind: "device-worker", enabled: true, online: true }],
        devices: [],
        schedules: [evSch],
        playbooks: [],
      },
    });
    primeScheduleHookCache(evSch.id, { schedule_id: evSch.id, key_version: 2, url: dirtyUrl, token: secretToken });

    const listeners = new Map();
    const hookPanel = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v ?? ""); },
      querySelector(sel) {
        if (sel === "#sch-hook-toggle-token" || sel === "#sch-hook-copy-ai-guide") {
          return { addEventListener: (ev, fn) => listeners.set(`${sel}:${ev}`, fn) };
        }
        return null;
      },
      querySelectorAll: () => [],
    };
    const host = {
      innerHTML: "",
      querySelector: (sel) => (sel === "[data-sch-hook-panel]" ? hookPanel : null),
      querySelectorAll: () => [],
    };

    renderScheduleDrawer(host, async () => {});
    assert.ok(host.innerHTML.includes("可撤回待派事件"));
    // 接入帮助默认折叠且按钮在外层可一键复制
    assert.equal(/<details[^>]*data-sch-hook-ai-guide-details[^>]*\bopen\b/.test(host.innerHTML), false);
    assert.ok(host.innerHTML.indexOf("sch-hook-copy-ai-guide") < host.innerHTML.indexOf("data-sch-hook-ai-guide-details"));

    // 即使上方已点击「显示令牌」，预览框与复制内容仍不含任何敏感信息
    listeners.get("#sch-hook-toggle-token:click")?.();
    assert.ok(hookPanel.innerHTML.includes(secretToken));
    const guideHtml = hookPanel.innerHTML.match(/id="sch-hook-ai-guide-box"[^>]*>([\s\S]*?)<\/div>/)?.[1] || "";
    listeners.get("#sch-hook-copy-ai-guide:click")?.();
    await new Promise((r) => setTimeout(r, 0));

    for (const secret of [
      secretToken,
      "ah_hk_QUERY_TOKEN",
      "private-hub.internal",
      evSch.id,
      evSch.name,
      evSch.summary,
      "SECRET_STEP_PROMPT_DO_NOT_LEAK",
      "sk-param-secret-9999",
      "SECRET_CHECK_HDR_8888",
      "SECRET_NOTIFY_TITLE_7777",
      "SECRET_SUMMARIZE_PROMPT_6666",
      "sk-prompt-5555",
    ]) {
      assert.equal(guideHtml.includes(secret), false, `预览框不得含 ${secret}`);
      assert.equal(copied.includes(secret), false, `复制文本不得含 ${secret}`);
    }
    assert.ok(copied.includes("$AH_HOOK_URL"));
    assert.ok(copied.includes("$AH_HOOK_TOKEN"));
    assert.ok(copied.includes("不同业务事件请使用独立 key"));
    assert.ok(copied.includes("可撤回尚未派发的事件，包括防抖等待和排队中的事件。不能停止已派发任务"));
    assert.equal(copied.includes("防抖等待且尚未派发期间"), false);
    assert.equal(copied.includes("不能停止已在运行的任务"), false);

    // 令牌加载失败视图下仍保留安全接入说明
    clearScheduleDrawerCache();
    api.getScheduleHook = async () => { throw new Error("无权限读取令牌"); };
    renderScheduleDrawer(host, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(hookPanel.innerHTML.includes("data-sch-hook-ai-guide"));
    assert.equal(hookPanel.innerHTML.includes(secretToken), false);
  } finally {
    globalThis.document = origDoc;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else delete globalThis.navigator;
    api.getScheduleHook = origGetHook;
    clearScheduleDrawerCache();
    setState({ selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});

test("抽屉编辑切换标签保留草稿/展开态，列表 tooltip 复用人话摘要", () => {
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    clearScheduleDrawerCache();
    const evSch = makeEventSchedule();
    setState({
      selectedScheduleKey: "__hub__:::secret-checkin-hook",
      scheduleDrawerTab: "edit",
      state: {
        hub_timezone: "Asia/Shanghai",
        agents: [{ id: "mac--wecom", name: "企微", kind: "device-worker", enabled: true, online: true }],
        devices: [],
        schedules: [evSch],
        playbooks: [],
      },
    });
    const advDetails = makeFakeEl({ tagName: "DETAILS", open: false });
    const debInput = makeFakeEl({ tagName: "INPUT", value: "15", attrs: { "data-sch-trigger-field": "debounceSec" } });
    const host = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "[data-sch-event-adv]") return advDetails;
        if (sel === '[data-sch-trigger-field="debounceSec"]') return debInput;
        return null;
      },
      querySelectorAll: (sel) => (sel === "[data-sch-trigger-field]" ? [debInput] : []),
    };
    renderScheduleDrawer(host, async () => {});
    advDetails.open = true;
    advDetails.dispatch("toggle");
    debInput.value = "9999";
    debInput.dispatch("input");

    setState({ scheduleDrawerTab: "history" });
    renderScheduleDrawer(host, async () => {});
    setState({ scheduleDrawerTab: "edit" });
    renderScheduleDrawer(host, async () => {});
    assert.ok(/<details[^>]*data-sch-event-adv[^>]*\bopen\b/.test(host.innerHTML));
    assert.ok(host.innerHTML.includes('value="9999"'));
    assert.ok(host.innerHTML.includes("防抖等待秒数必须是 0 到 1800 之间的整数"));

    const listHost = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderSchedulesView(listHost, async () => {});
    assert.ok(listHost.innerHTML.includes("Webhook 事件推送 · 等 15 秒后跑（新事件重新计时） · 同 key 5 分钟内去重 · 最多等 2 分钟 · 可撤回待派事件"));
  } finally {
    globalThis.document = origDoc;
    clearScheduleDrawerCache();
    setState({ selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});
