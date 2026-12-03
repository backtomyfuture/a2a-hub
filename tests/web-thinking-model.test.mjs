import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderAddWorkerModal, resetAddWorkerModalState } from "../src/web/components/add-worker-modal.js";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { setState } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";
import { renderThreadsView } from "../src/web/views/threads.js";

function makeMockElement(initial = {}) {
  const listeners = new Map();
  const classes = new Set(initial.classes || []);
  return {
    value: initial.value ?? "",
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    placeholder: initial.placeholder ?? "",
    innerHTML: initial.innerHTML ?? "",
    textContent: initial.textContent ?? "",
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => (initial.attrs && k in initial.attrs ? initial.attrs[k] : null),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatch(type, ev = {}) {
      const list = [...(listeners.get(type) || [])];
      for (const fn of list) {
        await fn({
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        });
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function mockContainer() {
  let html = "";
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
}

test("Phase 3 Web: agent-card 与 views/agents.js 渲染与搜索", () => {
  const agentAuto = {
    id: "mac--claude",
    name: "Claude Code",
    worker_key: "claude",
    kind: "device-worker",
    device_id: "mac",
    role: "worker",
    enabled: true,
    online: true,
    default_model: "",
    detected_model: "claude-sonnet-4-6",
    default_thinking: "high",
    skills: ["coding"],
  };
  const cardAuto = renderAgentCard(agentAuto);
  assert.ok(cardAuto.includes('<span class="chip chip-model">claude-sonnet-4-6</span>'), "统一展示有效默认模型，不再区分双轨徽章");
  assert.equal(cardAuto.includes("自动 ·"), false);
  assert.ok(cardAuto.includes('class="chip chip-thinking" title="默认思考等级">high</span>'));

  const agentExplicit = {
    ...agentAuto,
    id: "mac--codex",
    name: "Codex CLI",
    default_model: "gpt-5.3-codex",
    detected_model: "o3",
    default_thinking: "",
  };
  const cardExplicit = renderAgentCard(agentExplicit);
  assert.ok(cardExplicit.includes('<span class="chip chip-model">gpt-5.3-codex</span>'));
  assert.equal(cardExplicit.includes("chip-model-auto"), false);
  assert.equal(cardExplicit.includes("chip-thinking"), false);

  setState({
    agentFilter: "all",
    agentSearch: "claude-sonnet-4-6",
    collapsedDeviceIds: [],
    focusDeviceId: "",
    state: {
      agents: [agentAuto, agentExplicit],
      devices: [{ id: "mac", name: "Mac", enabled: true, online: true, max_concurrent: 4 }],
      tasks: [],
    },
  });
  const agentsEl = mockContainer();
  renderAgentsView(agentsEl, async () => {});
  assert.ok(agentsEl.innerHTML.includes("Claude Code"), "搜索 detected_model 应命中对应 Agent");
  assert.equal(agentsEl.innerHTML.includes("Codex CLI"), false);

  setState({ agentSearch: "high" });
  renderAgentsView(agentsEl, async () => {});
  assert.ok(agentsEl.innerHTML.includes("Claude Code"), "搜索 default_thinking 应命中对应 Agent");
});

test("Phase 3 Web: agent-drawer 模型 datalist、思考等级选择器、探测模型与保存", async () => {
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevFormData = globalThis.FormData;
  const calls = [];

  globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => makeMockElement(),
    body: { appendChild() {} },
  };
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("/probe-models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, worker_key: "opencode", models: ["openai/gpt-5", "anthropic/claude-4"], detected_model: "openai/gpt-5", probed_count: 2 }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const localWorker = {
      id: "mac--opencode",
      name: "OpenCode",
      kind: "device-worker",
      device_id: "mac",
      worker_key: "opencode",
      is_local_worker: true,
      role: "worker",
      approval_policy: "never",
      enabled: true,
      online: true,
      default_model: "",
      detected_model: "openai/gpt-5",
      models: ["openai/gpt-5", "anthropic/claude-4"],
      default_thinking: "medium",
      thinking_levels: ["low", "medium", "high", "max"],
      worker_config: { cwd: "~", command: "opencode run", resume_command: "", has_model_probe: true },
      skills: ["coding"],
    };
    const unsupportedWorker = {
      ...localWorker,
      id: "mac--gemini",
      name: "Gemini CLI",
      worker_key: "gemini",
      default_model: "",
      detected_model: "",
      models: [],
      default_thinking: "",
      thinking_levels: [],
      worker_config: { cwd: "~", command: "gemini", resume_command: "", has_model_probe: false },
    };

    setState({
      selectedAgentId: "mac--opencode",
      state: {
        agents: [localWorker, unsupportedWorker],
        devices: [{ id: "mac", name: "Mac", is_local: true, max_concurrent: 4 }],
        tasks: [],
      },
    });

    const probeBtn = makeMockElement();
    const formEl = makeMockElement();
    const drawerModelSelectEl = makeMockElement({ value: "" });
    const drawerModelInputEl = makeMockElement({ value: "", classes: ["hidden"] });
    const drawerThinkingBoxEl = makeMockElement();
    const root = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#drawer-probe-models") return probeBtn;
        if (sel === "#drawer-agent-form") return formEl;
        if (sel === "#drawer-default-model-select") return drawerModelSelectEl;
        if (sel === "#drawer-default-model") return drawerModelInputEl;
        if (sel === "#drawer-default-thinking-box") return drawerThinkingBoxEl;
        return null;
      },
      querySelectorAll: () => [],
    };

    let refreshed = 0;
    renderAgentDrawer(root, async () => { refreshed += 1; });

    assert.ok(root.innerHTML.includes('<select id="drawer-default-model-select">'));
    assert.ok(root.innerHTML.includes('<option value="" >跟随工具默认</option>'));
    assert.ok(root.innerHTML.includes('<option value="__custom__" >自定义模型 ID…</option>'));
    assert.ok(root.innerHTML.includes('id="drawer-probe-models"'));
    assert.ok(root.innerHTML.includes('<select name="default_thinking" id="drawer-default-thinking">'));
    assert.ok(/<option value=""\s*>跟随默认<\/option>/.test(root.innerHTML));
    assert.ok(root.innerHTML.includes('<option value="medium" selected>medium</option>'));
    // OpenCode thinking_levels 不含 off，不应在未选中时额外展示 off
    assert.equal(root.innerHTML.includes('value="off"'), false);
    // 顺序校验：模型在前（左），思考等级在后（右）
    assert.ok(
      root.innerHTML.indexOf('id="drawer-default-model-box"') < root.innerHTML.indexOf('id="drawer-default-thinking-box"'),
      "默认模型应在默认思考等级之前"
    );

    // 验证重复 model 去重
    const optCount = (root.innerHTML.match(/<option value="openai\/gpt-5"/g) || []).length;
    assert.equal(optCount, 1, "下拉框应去重 detected_model 与 models");

    // 切换下拉选择模型应同步到隐藏的 default_model 输入框；清空模型时隐藏思考等级
    drawerModelSelectEl.value = "anthropic/claude-4";
    await drawerModelSelectEl.dispatch("change");
    assert.equal(drawerModelInputEl.value, "anthropic/claude-4");
    assert.equal(drawerModelInputEl.classList.contains("hidden"), true);
    assert.equal(drawerThinkingBoxEl.classList.contains("hidden"), false);

    drawerModelSelectEl.value = "";
    await drawerModelSelectEl.dispatch("change");
    assert.equal(drawerModelInputEl.value, "");
    assert.equal(drawerThinkingBoxEl.classList.contains("hidden"), true, "未选模型时应隐藏思考等级");

    drawerModelSelectEl.value = "__custom__";
    await drawerModelSelectEl.dispatch("change");
    assert.equal(drawerModelInputEl.classList.contains("hidden"), false);

    // 触发「探测模型」按钮
    await probeBtn.dispatch("click");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/devices/mac/workers/opencode/probe-models");
    assert.equal(calls[0].method, "POST");
    assert.equal(refreshed, 1);

    // 模拟提交表单：带模型时透传 default_thinking
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["name", "OpenCode"],
          ["summary", ""],
          ["note", ""],
          ["role", "worker"],
          ["approval_policy", "never"],
          ["default_model", "anthropic/claude-4"],
          ["default_thinking", "high"],
          ["skills", "coding"],
          ["cwd", "~"],
          ["command", "opencode run"],
          ["resume_command", ""],
        ]);
      }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[1].url, "/api/v1/agents/mac--opencode");
    assert.equal(calls[1].method, "PATCH");
    assert.equal(calls[1].body.default_model, "anthropic/claude-4");
    assert.equal(calls[1].body.default_thinking, "high");

    // 切换为不支持 thinking_levels 的 device-worker，保存时不得覆写清空 default_thinking（P1-3 回归）
    const formEl2 = makeMockElement();
    const root2 = {
      innerHTML: "",
      querySelector: (sel) => (sel === "#drawer-agent-form" ? formEl2 : null),
      querySelectorAll: () => [],
    };
    setState({ selectedAgentId: "mac--gemini" });
    renderAgentDrawer(root2, async () => {});
    assert.ok(root2.innerHTML.includes('id="drawer-default-thinking-box" class="field hidden"'));
    // 无候选模型时退回单文本框（不渲染空下拉）
    assert.equal(root2.innerHTML.includes('id="drawer-default-model-select"'), false);
    assert.ok(root2.innerHTML.includes('placeholder="跟随工具默认"'));
    assert.equal(root2.innerHTML.includes('id="drawer-probe-models"'), false);

    await formEl2.dispatch("submit");
    assert.equal(calls[2].url, "/api/v1/agents/mac--gemini");
    assert.equal(Object.prototype.hasOwnProperty.call(calls[2].body, "default_thinking"), false);

    // 未知自定义脚本（thinking_supported: null）在选中模型后不得误判为不支持而禁用选择器
    setState({
      selectedAgentId: "mac--custom",
      state: {
        devices: [{ id: "mac", name: "Mac", is_local: true }],
        agents: [
          {
            id: "mac--custom",
            kind: "device-worker",
            device_id: "mac",
            worker_key: "custom",
            name: "Custom",
            platform: "cli",
            default_model: "my-custom-model",
            detected_model: "",
            default_thinking: "",
            thinking_levels: [],
            thinking_supported: null,
            enabled: true,
            online: true,
          },
        ],
        tasks: [],
      },
    });
    renderAgentDrawer(root2, async () => {});
    assert.ok(root2.innerHTML.includes('<select name="default_thinking" id="drawer-default-thinking">'));
    assert.equal(root2.innerHTML.includes('id="drawer-default-thinking" disabled'), false);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("Phase 3 Web: add-worker-modal 默认留空、预设动态 placeholder 与 default_thinking 提交", async () => {
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevFormData = globalThis.FormData;
  const calls = [];
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true, local: true }) };
  };

  try {
    resetAddWorkerModalState();
    setState({
      showAddWorkerDeviceId: "mac",
      workerPresets: [
        {
          key: "claude",
          name: "Claude Code",
          platform: "claude-code",
          command: "claude -p {prompt}",
          resume_command: "",
          summary: "Claude CLI",
          skills: ["coding"],
          models: ["claude-sonnet-4-6", "sonnet", "opus"],
          default_model: "",
          detected_model: "claude-sonnet-4-6",
          default_thinking: "",
          model_flag: "--model",
        },
      ],
      state: { devices: [{ id: "mac", name: "Mac", is_local: true }], agents: [] },
    });

    const inputs = {
      name: makeMockElement(),
      key: makeMockElement(),
      command: makeMockElement(),
      resume_command: makeMockElement(),
      summary: makeMockElement(),
      default_model: makeMockElement(),
      skills: makeMockElement(),
      model_flag: makeMockElement(),
      platform: makeMockElement(),
      default_thinking: makeMockElement({ value: "" }),
    };
    const presetSel = makeMockElement({ value: "claude" });
    const modelList = makeMockElement();
    const thinkingBox = makeMockElement({ classes: ["hidden"] });
    const formEl = {
      addEventListener(type, fn) { this._onSubmit = fn; },
      querySelector(sel) {
        if (sel === "#select-worker-preset") return presetSel;
        if (sel === "#add-worker-model-list") return modelList;
        if (sel === "#add-worker-thinking-box") return thinkingBox;
        const m = /^(?:input|textarea|select)\[name="([^"]+)"\]$/.exec(sel);
        return m ? inputs[m[1]] || null : null;
      },
    };
    const root = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#form-add-worker") return formEl;
        return null;
      },
      querySelectorAll: () => [],
    };

    renderAddWorkerModal(root, async () => {});
    assert.ok(root.innerHTML.includes('placeholder="留空跟随工具默认"'));
    assert.ok(root.innerHTML.includes('id="add-worker-thinking-box" class="field hidden"'));
    assert.ok(root.innerHTML.includes('<select name="default_thinking">'));
    assert.ok(root.innerHTML.includes('<datalist id="add-worker-model-list">'));

    await presetSel.dispatch("change");
    assert.equal(inputs.default_model.value, "claude-sonnet-4-6");
    assert.equal(inputs.default_model.placeholder, "留空跟随工具默认");
    assert.equal(thinkingBox.classList.contains("hidden"), false, "预设填入模型后应带出思考等级");
    assert.ok(modelList.innerHTML.includes("claude-sonnet-4-6") && modelList.innerHTML.includes("opus"));

    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["key", "claude"],
          ["name", "Claude Code"],
          ["command", "claude -p {prompt}"],
          ["resume_command", ""],
          ["cwd", "~"],
          ["summary", "Claude CLI"],
          ["default_model", ""],
          ["default_thinking", "high"],
          ["model_flag", "--model"],
          ["platform", "claude-code"],
          ["skills", "coding"],
          ["approval_policy", "never"],
        ]);
      }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl._onSubmit({ preventDefault() {}, target: formEl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/devices/mac/workers");
    assert.equal(calls[0].body.default_thinking, "high");
    assert.equal(calls[0].body.default_model, "");
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("Phase 3 Web: dispatch-modal 单选模型/思考等级联动、多选防广播误伤与模板思考透传", async () => {
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevFormData = globalThis.FormData;
  const calls = [];
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, context_id: "ctx_new", tasks: [{ id: "t1" }] }),
    };
  };

  try {
    const agents = [
      {
        id: "mac--claude",
        name: "Claude Code",
        worker_key: "claude",
        kind: "device-worker",
        device_id: "mac",
        role: "worker",
        enabled: true,
        online: true,
        default_model: "",
        detected_model: "claude-sonnet-4-6",
        models: ["claude-sonnet-4-6", "opus"],
        default_thinking: "medium",
        thinking_levels: ["low", "medium", "high", "max"],
      },
      {
        id: "mac--gemini",
        name: "Gemini CLI",
        worker_key: "gemini",
        kind: "device-worker",
        device_id: "mac",
        role: "worker",
        enabled: true,
        online: true,
        default_model: "gemini-2.5-pro",
        detected_model: "",
        models: ["gemini-2.5-pro"],
        default_thinking: "",
        thinking_levels: [],
      },
      {
        id: "muse",
        name: "Muse",
        kind: "agent",
        role: "leader",
        enabled: true,
        online: true,
        default_model: "",
        detected_model: "",
        models: [],
      },
    ];
    const devices = [{ id: "mac", name: "Mac", is_local: true }];

    // 1) 单选 Claude：显示 model 输入框与 datalist，thinking 显示支持档位
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: ["mac--claude"],
      dispatchContextId: "",
      dispatchGoalPrefill: "",
      state: { agents, devices, tasks: [], playbooks: [] },
    });

    const chkClaude = makeMockElement({ value: "mac--claude", checked: true });
    const chkGemini = makeMockElement({ value: "mac--gemini", checked: false });
    const chkMuse = makeMockElement({ value: "muse", checked: false });
    let modelSelectEl = makeMockElement({ value: "" });
    let modelInputEl = makeMockElement({ value: "", classes: ["hidden"] });
    let thinkingSelectEl = makeMockElement({ value: "" });
    let thinkingBoxEl = makeMockElement();
    const optsBox = makeMockElement();
    let formEl = makeMockElement();

    const root = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v ?? "");
        formEl = makeMockElement();
      },
      querySelector(sel) {
        if (sel === "#dispatch-quick-opts") return optsBox;
        if (sel === "#dispatch-model-select") return modelSelectEl;
        if (sel === "#dispatch-model-input") return modelInputEl;
        if (sel === "#dispatch-thinking-select") return thinkingSelectEl;
        if (sel === "#dispatch-thinking-box") return thinkingBoxEl;
        if (sel === "#dispatch-form") return formEl;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'input[name="targets"]') return [chkClaude, chkGemini, chkMuse];
        if (sel === 'input[name="targets"]:checked') {
          return [chkClaude, chkGemini, chkMuse].filter((c) => c.checked);
        }
        return [];
      },
    };

    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('<span class="chip chip-model">claude-sonnet-4-6</span>'), "候选卡应统一展示默认模型");
    assert.equal(root.innerHTML.includes("自动 ·"), false);
    assert.ok(root.innerHTML.includes('class="chip chip-thinking" title="默认思考等级">medium</span>'));
    assert.ok(root.innerHTML.includes('data-search-text="claude code mac--claude claude mac claude-sonnet-4-6 medium"'));
    assert.ok(root.innerHTML.includes('id="dispatch-model-select"'));
    assert.ok(root.innerHTML.includes('id="dispatch-model-input"'));
    assert.ok(root.innerHTML.includes('id="dispatch-thinking-select"'));
    assert.ok(
      root.innerHTML.indexOf('id="dispatch-model-select"') < root.innerHTML.indexOf('id="dispatch-thinking-box"'),
      "模型选择应位于思考等级之前"
    );
    assert.ok(root.innerHTML.includes('<option value="opus" >opus</option>'));
    assert.ok(root.innerHTML.includes("更多设置（任务标题 / 关联记录编号 / 优先级）"));
    assert.equal(root.innerHTML.includes("指定模型（可选）"), false, "更多设置不应再包含重复的旧 model 框");

    // 模拟从下拉框选择模型与思考等级草稿，然后勾选第 2 个 Agent（变为多选）
    modelSelectEl.value = "opus";
    await modelSelectEl.dispatch("change");
    assert.equal(modelInputEl.value, "opus");
    thinkingSelectEl.value = "high";
    await thinkingSelectEl.dispatch("change");

    chkGemini.checked = true;
    await chkGemini.dispatch("change");
    assert.ok(optsBox.innerHTML.includes("多选时各 Agent 使用各自默认模型与思考等级"), "多选 >= 2 时应一起收起模型与思考等级");
    assert.equal(optsBox.innerHTML.includes('id="dispatch-model-input"'), false);
    assert.equal(optsBox.innerHTML.includes('id="dispatch-model-select"'), false);
    assert.equal(optsBox.innerHTML.includes('id="dispatch-thinking-select"'), false);

    // 取消第 2 个 Agent 回到单选时，应恢复之前的草稿模型与思考等级
    modelSelectEl = null;
    modelInputEl = null; // 多选状态下已不在 DOM
    chkGemini.checked = false;
    await chkGemini.dispatch("change");
    assert.ok(optsBox.innerHTML.includes('id="dispatch-model-select"'));
    assert.ok(optsBox.innerHTML.includes('id="dispatch-model-input"'));
    assert.ok(optsBox.innerHTML.includes('<option value="opus" selected>opus</option>'), "切换回单选时应选中之前的模型草稿");
    assert.ok(optsBox.innerHTML.includes('value="opus"'), "切换回单选时应保留之前的模型草稿");
    assert.ok(optsBox.innerHTML.includes('<option value="high" selected>high</option>'));

    // 单选无默认模型的 Agent (muse)：未填模型时不带出思考等级；输入模型后才带出
    chkClaude.checked = false;
    chkMuse.checked = true;
    setState({ dispatchPreselect: ["muse"] });
    resetDispatchModalState();
    modelInputEl = makeMockElement({ value: "" });
    thinkingBoxEl = makeMockElement({ classes: ["hidden"] });
    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('id="dispatch-thinking-box" class="field hidden"'));
    modelInputEl.value = "gpt-5.4";
    await modelInputEl.dispatch("input");
    assert.equal(thinkingBoxEl.classList.contains("hidden"), false, "填写模型后应立即带出思考等级");

    // 单选不支持 thinking 的 device-worker (Gemini CLI)
    chkMuse.checked = false;
    chkGemini.checked = true;
    setState({ dispatchPreselect: ["mac--gemini"] });
    resetDispatchModalState();
    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('<select name="thinking_level" id="dispatch-thinking-select" disabled>'));
    assert.ok(root.innerHTML.includes("该模型不支持思考等级"));

    // 验证多选提交时不广播单模型与单思考等级
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["title", "并行任务"],
          ["input_text", "请执行"],
          ["context_id", ""],
          ["model", "opus"],
          ["thinking_level", "high"],
          ["priority", "5"],
        ]);
      }
      getAll(k) { return k === "targets" ? ["mac--claude", "muse"] : []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[0].url, "/api/v1/tasks");
    assert.equal("thinking_level" in calls[0].body, false, "多选提交不广播单个 thinking_level");
    assert.equal("model" in calls[0].body, false, "多选提交绝不能把单个 model 广播给多个 Agent");

    // 2) 模板模式透传 thinking_level
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "template",
      dispatchPlaybookId: "pb1",
      state: {
        agents,
        devices,
        tasks: [],
        playbooks: [
          {
            id: "pb1",
            name: "测试模板",
            steps: [{ key: "s1", name: "步骤1", mode: "single", default_agents: ["mac--claude"] }],
          },
        ],
      },
    });
    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('<select name="thinking_level"'));
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["goal_text", "模板目标"],
          ["thinking_level", "max"],
        ]);
      }
      getAll() { return []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[1].url, "/api/v1/workflows/runs");
    assert.equal(calls[1].body.thinking_level, "max");

    // 3) 自定义模式透传 thinking_level
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "custom",
      state: { agents, devices, tasks: [], playbooks: [] },
    });
    const customNameEl = makeMockElement({ value: "第 1 步", attrs: { "data-custom-step-name": "0" } });
    const customInstrEl = makeMockElement({ value: "", attrs: { "data-custom-step-instr": "0" } });
    const customConfirmEl = makeMockElement({ checked: false, attrs: { "data-custom-step-confirm": "0" } });
    const customAgentChk = makeMockElement({ value: "mac--claude", checked: true });
    const origQsa = root.querySelectorAll;
    root.querySelectorAll = (sel) => {
      if (sel === "[data-custom-step-name]") return [customNameEl];
      if (sel === "[data-custom-step-instr]") return [customInstrEl];
      if (sel === "[data-custom-step-confirm]") return [customConfirmEl];
      if (sel === '[data-custom-step-agent="0"]:checked') return [customAgentChk];
      return origQsa(sel);
    };
    const origQs = root.querySelector.bind(root);
    root.querySelector = (sel) => {
      if (sel === '[data-custom-step-agent="0"]') return customAgentChk;
      return origQs(sel);
    };
    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('<select name="thinking_level"'));
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["goal_text", "自定义目标"],
          ["thinking_level", "low"],
        ]);
      }
      getAll() { return []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[2].url, "/api/v1/workflows/runs");
    assert.equal(calls[2].body.thinking_level, "low");
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("Phase 3 Web: threads 视图徽章与 styles.css 样式", () => {
  // 1) threads 视图渲染 actual_model 与 thinking_level 徽章
  const sampleTasks = [
    {
      id: "t_auto",
      context_id: "ctx_m",
      to_agent_id: "mac--claude",
      title: "自动模型任务",
      state: "completed",
      model: "",
      thinking_level: "high",
      receipt: { data: { actual_model: "claude-sonnet-4-6" } },
      messages: [],
      created_at: 1000,
    },
    {
      id: "t_explicit",
      context_id: "ctx_m",
      to_agent_id: "mac--claude",
      title: "显式模型任务",
      state: "completed",
      model: "opus",
      thinking_level: "",
      receipt: { data: { actual_model: "claude-opus-4-6" } },
      messages: [],
      created_at: 2000,
    },
  ];
  setState({
    selectedThreadId: "ctx_m",
    selectedThreadDetail: {
      context_id: "ctx_m",
      title: "模型与思考展示",
      from_node: "owner",
      agents: ["mac--claude"],
      tasks: sampleTasks,
    },
    state: {
      agents: [{ id: "mac--claude", name: "Claude Code", enabled: true }],
      devices: [],
      tasks: sampleTasks,
      threads: [{ context_id: "ctx_m", title: "模型与思考展示", agents: ["mac--claude"], tasks: sampleTasks }],
      pending_actions: [],
      pending_confirms: [],
      schedules: [],
      playbooks: [],
    },
  });
  const thEl = {
    innerHTML: "",
    querySelector: (sel) => (sel === "#thread-list" || sel === "#thread-pager" ? mockContainer() : null),
    querySelectorAll: () => [],
  };
  renderThreadsView(thEl, async () => {});
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-model chip-model-auto" title="工具实际使用模型">claude-sonnet-4-6</span>'));
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-thinking" title="思考等级">high</span>'));
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-model">opus</span>'));

  // 3) styles.css 包含 .chip-model-auto 与 .chip-thinking
  const css = fs.readFileSync(path.join(process.cwd(), "src/web/styles.css"), "utf8");
  assert.ok(css.includes(".chip-model-auto"));
  assert.ok(css.includes(".chip-thinking"));
});
