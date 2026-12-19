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
  assert.ok(
    cardAuto.includes('<span class="chip chip-model is-detected" title="跟随终端自身默认模型">默认 · claude-sonnet-4-6</span>'),
    "未指定 default_model 时卡片应展示跟随终端默认模型的柔和徽章"
  );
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
  assert.equal(cardExplicit.includes("is-detected"), false);
  assert.equal(cardExplicit.includes("chip-thinking"), false);

  const agentInvalid = {
    ...agentExplicit,
    id: "mac--bad",
    name: "Bad Model CLI",
    default_model: "retired-model-x",
    default_model_invalid: true,
  };
  const cardInvalid = renderAgentCard(agentInvalid);
  assert.ok(cardInvalid.includes('class="chip pill-danger"'), "default_model_invalid=true 应显示警告芯片");
  assert.ok(cardInvalid.includes("⚠ retired-model-x（已下线）"));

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
        json: async () => ({
          ok: true,
          worker_key: "opencode",
          models: ["openai/gpt-5", "anthropic/claude-4"],
          model_catalog: [
            { id: "openai/gpt-5", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
            { id: "anthropic/claude-4", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
          ],
          detected_model: "openai/gpt-5",
          probed_count: 2,
        }),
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
      model_catalog: [
        { id: "openai/gpt-5", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
        { id: "anthropic/claude-4", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
      ],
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
      model_catalog: [],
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

    assert.ok(root.innerHTML.includes('<select id="drawer-default-model-select" name="default_model">'));
    assert.equal(root.innerHTML.includes('id="drawer-default-model"'), false, "有能力卡时只渲染 select，不再渲染 input");
    assert.ok(root.innerHTML.includes('<option value="" selected>跟随终端默认（当前：openai/gpt-5）</option>'), "未锁定 default_model 时应选中跟随终端默认而非预填锁死");
    assert.equal(root.innerHTML.includes("__custom__"), false, "能力卡已有模型时不再提供自定义模型");
    assert.ok(root.innerHTML.includes('id="drawer-probe-models"'));
    assert.ok(root.innerHTML.includes("刷新模型"));
    assert.ok(root.innerHTML.includes('<select name="default_thinking" id="drawer-default-thinking">'));
    assert.ok(root.innerHTML.includes('<option value="" >跟随默认（medium）</option>'));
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
    assert.equal(optCount, 1, "下拉框应去重 model_catalog");

    // 切换下拉选择模型联动思考框；选回「跟随终端默认」时因 detected_model 支持思考仍保留思考框
    drawerModelSelectEl.value = "anthropic/claude-4";
    await drawerModelSelectEl.dispatch("change");
    assert.equal(drawerThinkingBoxEl.classList.contains("hidden"), false);

    drawerModelSelectEl.value = "";
    await drawerModelSelectEl.dispatch("change");
    assert.equal(drawerThinkingBoxEl.classList.contains("hidden"), false, "跟随终端默认且终端模型支持思考时应保持思考框可见");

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
    assert.equal("skills" in calls[1].body, false, "agent-drawer 提交体不得包含 skills 键");
    assert.equal(root.innerHTML.includes('name="skills"'), false, "agent-drawer 不得渲染 skills 输入框");
    assert.equal(root.innerHTML.includes("擅长标签"), false, "agent-drawer 不得渲染擅长标签文案");

    // 切换为不支持 thinking_levels 的 device-worker，保存时不得覆写清空 default_thinking（P1-3 回归）
    const formEl2 = makeMockElement();
    const root2 = {
      innerHTML: "",
      querySelector: (sel) => (sel === "#drawer-agent-form" ? formEl2 : null),
      querySelectorAll: () => [],
    };
    setState({ selectedAgentId: "mac--gemini" });
    renderAgentDrawer(root2, async () => {});
    assert.ok(root2.innerHTML.includes("请先选择模型"));
    assert.equal(root2.innerHTML.includes('id="drawer-default-thinking-box" class="field hidden"'), false);
    // 无候选模型时退回单文本框（不渲染空下拉）
    assert.equal(root2.innerHTML.includes('id="drawer-default-model-select"'), false);
    assert.ok(root2.innerHTML.includes('placeholder="跟随终端默认"'));
    assert.ok(root2.innerHTML.includes('id="drawer-probe-models"'), "device-worker 统一展示「刷新模型」按钮");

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
    assert.ok(root2.innerHTML.includes("该模型不支持思考等级"));
    assert.ok(root2.innerHTML.includes('id="drawer-default-thinking" disabled'));
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("Phase 3 Web (M3): add-worker-modal 去掉默认模型与硬编码五档思考，仅保留提示与基础配置", async () => {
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
      cwd: makeMockElement({ value: "~" }),
      summary: makeMockElement(),
      model_flag: makeMockElement(),
      platform: makeMockElement(),
    };
    const presetSel = makeMockElement({ value: "claude" });
    const formEl = {
      addEventListener(type, fn) { this._onSubmit = fn; },
      querySelector(sel) {
        if (sel === "#select-worker-preset") return presetSel;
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
    assert.equal(root.innerHTML.includes('name="default_model"'), false, "M3: 本机新建 Worker 不得渲染 default_model");
    assert.equal(root.innerHTML.includes('add-worker-model-list'), false, "M3: 本机新建 Worker 不得渲染 datalist");
    assert.equal(root.innerHTML.includes('name="default_thinking"'), false, "M3: 本机新建 Worker 不得渲染硬编码五档思考下拉");
    assert.ok(root.innerHTML.includes("上线采集能力卡后可在 Agent 详情抽屉中配置"));
    assert.equal(root.innerHTML.includes('name="skills"'), false, "add-worker-modal 不得渲染 skills 输入框");
    assert.equal(root.innerHTML.includes("擅长领域标签"), false, "add-worker-modal 不得渲染擅长领域标签");
    assert.equal(root.innerHTML.includes("技能标签"), false, "add-worker-modal 标题不得包含技能标签");

    await presetSel.dispatch("change");
    assert.equal(inputs.name.value, "Claude Code");
    assert.equal(inputs.key.value, "claude");
    assert.equal(inputs.command.value, "claude -p {prompt}");

    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["key", "claude"],
          ["name", "Claude Code"],
          ["command", "claude -p {prompt}"],
          ["resume_command", ""],
          ["cwd", "~"],
          ["summary", "Claude CLI"],
          ["model_flag", "--model"],
          ["platform", "claude-code"],
          ["approval_policy", "never"],
        ]);
      }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl._onSubmit({ preventDefault() {}, target: formEl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/devices/mac/workers");
    assert.equal("default_thinking" in calls[0].body, false, "M3: 提交体不再带 default_thinking");
    assert.equal("default_model" in calls[0].body, false, "M3: 提交体不再带 default_model");
    assert.equal("skills" in calls[0].body, false, "add-worker-modal 提交体不得包含 skills 键");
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
        model_catalog: [
          { id: "claude-sonnet-4-6", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
          { id: "opus", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
        ],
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
    assert.ok(root.innerHTML.includes('id="dispatch-model-select" name="model"'));
    assert.equal(root.innerHTML.includes('id="dispatch-model-input"'), false, "有能力卡时只渲染 select，不渲染 input");
    assert.equal(root.innerHTML.includes("__custom__"), false, "有能力卡时不渲染自定义模型入口");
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
    assert.ok(optsBox.innerHTML.includes('id="dispatch-model-select" name="model"'));
    assert.equal(optsBox.innerHTML.includes('id="dispatch-model-input"'), false);
    assert.ok(optsBox.innerHTML.includes('<option value="opus" selected>opus</option>'), "切换回单选时应选中之前的模型草稿");
    assert.ok(optsBox.innerHTML.includes('<option value="high" selected>high</option>'));

    // 单选空卡云端 Agent (muse)：无思考声明时填写模型也不会捏造五档思考枚举
    chkClaude.checked = false;
    chkMuse.checked = true;
    setState({ dispatchPreselect: ["muse"] });
    resetDispatchModalState();
    modelInputEl = makeMockElement({ value: "" });
    thinkingBoxEl = makeMockElement({ classes: ["hidden"] });
    renderDispatchModal(root, async () => {});
    assert.ok(root.innerHTML.includes('id="dispatch-model-input"'), "空卡应退回文本输入框");
    assert.equal(root.innerHTML.includes('id="dispatch-model-select"'), false);
    assert.ok(root.innerHTML.includes('id="dispatch-thinking-box" class="field hidden"'));
    modelInputEl.value = "gpt-5.4";
    await modelInputEl.dispatch("input");
    assert.equal(thinkingBoxEl.classList.contains("hidden"), true, "M1: 无按模型声明 thinking_values 时不得兜底五档");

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

    // 2) 模板模式移除顶部硬编码五档 thinking_level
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
    assert.equal(root.innerHTML.includes('name="thinking_level"'), false, "M1: 模板模式不再渲染顶部五档思考枚举");
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([["goal_text", "模板目标"]]);
      }
      getAll() { return []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[1].url, "/api/v1/workflows/runs");
    assert.equal("thinking_level" in calls[1].body, false);

    // 3) 自定义模式移除顶部硬编码五档 thinking_level（仅保留步级思考选择）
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
    assert.equal(root.innerHTML.includes('name="thinking_level"'), false, "M1: 自定义模式不再渲染顶部五档思考枚举");
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([["goal_text", "自定义目标"]]);
      }
      getAll() { return []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    assert.equal(calls[2].url, "/api/v1/workflows/runs");
    assert.equal("thinking_level" in calls[2].body, false);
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
  // P1-1: Depth 1 折叠态应保持降噪（不暴露正常态工程模型/思考芯片）
  setState({ threadExpandedNodes: {} });
  renderThreadsView(thEl, async () => {});
  assert.equal(thEl.innerHTML.includes("chip-model-auto"), false);
  assert.equal(thEl.innerHTML.includes("chip-thinking"), false);

  // 展开节点至 Depth 2 后，工程芯片完整展示在「运行信息」内
  setState({ threadExpandedNodes: { ctx_m: ["t_auto", "t_explicit"] } });
  renderThreadsView(thEl, async () => {});
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-model chip-model-auto" title="工具实际使用模型">claude-sonnet-4-6</span>'));
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-thinking" title="思考等级">high</span>'));
  assert.ok(thEl.innerHTML.includes('<span class="chip chip-model">opus</span>'));

  // 3) styles.css 包含 .chip-model-auto 与 .chip-thinking 及阶段 3 样式
  const css = fs.readFileSync(path.join(process.cwd(), "src/web/styles.css"), "utf8");
  assert.ok(css.includes(".chip-model-auto"));
  assert.ok(css.includes(".chip-thinking"));
  assert.ok(css.includes(".chip-model.is-detected"));
  assert.ok(css.includes(".sch-step-model-row"));
  assert.ok(css.includes(".sch-effective-models"));
});

test("Stage 3 Web: utils 纯函数、抽屉不锁死默认模型、agy 内嵌隐藏、下线提醒与跨机刷新", async () => {
  const {
    agentConfiguredModel,
    agentDisplayModelInfo,
    isModelThinkingEmbedded,
    resolveThinkingControlState,
  } = await import("../src/web/utils.js");

  const agyAgent = {
    id: "mac--agy",
    name: "Antigravity",
    kind: "device-worker",
    device_id: "mac",
    worker_key: "agy",
    platform: "agy",
    enabled: true,
    online: true,
    default_model: "",
    detected_model: "gemini-4-hydrogen-medium",
    default_thinking: "",
    thinking_levels: ["low", "medium", "high"],
    capabilities_reported: true,
    model_catalog: [
      { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
      { id: "claude-sonnet-4-6", options: { thinking: true } },
    ],
  };
  const piAgent = {
    id: "win--pi",
    name: "Pi CLI",
    kind: "device-worker",
    device_id: "win",
    worker_key: "pi",
    platform: "pi",
    enabled: true,
    online: true,
    default_model: "pi-fast",
    detected_model: "pi-base",
    default_thinking: "",
    thinking_levels: ["low", "high"],
    capabilities_reported: true,
    model_catalog: [
      { id: "pi-fast", options: { thinking: false } },
      { id: "pi-think", options: { thinking: true } },
    ],
  };

  assert.equal(isModelThinkingEmbedded(agyAgent, "gemini-4-hydrogen-medium"), true);
  assert.equal(isModelThinkingEmbedded({ platform: "antigravity" }, "claude-opus-4-high"), true);
  assert.equal(isModelThinkingEmbedded(agyAgent, "claude-sonnet-4-6"), false);

  const agyState = resolveThinkingControlState(agyAgent, "gemini-4-hydrogen-medium");
  assert.equal(agyState.visible, true);
  assert.equal(agyState.supported, false);
  assert.equal(agyState.embedded, true);
  assert.equal(agyState.reason, "该模型不支持思考等级");

  const piFastState = resolveThinkingControlState(piAgent, "pi-fast");
  assert.equal(piFastState.visible, true);
  assert.equal(piFastState.supported, false);

  assert.equal(agentConfiguredModel(agyAgent), "");
  assert.deepEqual(agentDisplayModelInfo(agyAgent), {
    model: "gemini-4-hydrogen-medium",
    source: "detected",
    invalid: false,
  });
  assert.deepEqual(agentDisplayModelInfo({ ...piAgent, default_model_invalid: true }), {
    model: "pi-fast",
    source: "configured",
    invalid: true,
  });

  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevFormData = globalThis.FormData;
  const calls = [];
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("/probe-models")) {
      if (String(url).includes("/devices/win/")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, local: false, queued: true, online: true }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          local: true,
          models: ["claude-opus-5-5", "claude-sonnet-4-6"],
          model_catalog: [
            { id: "claude-opus-5-5", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
            { id: "claude-sonnet-4-6", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
          ],
          detected_model: "claude-opus-5-5",
          probed_count: 2,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, local: false, queued: true, online: true }) };
  };

  try {
    // 1) 打开 default_model="" 且 detected_model="claude-opus-5-5" 的抽屉，保存后仍为 "" 不被锁死，且保留 default_thinking
    const claudeAgent = {
      id: "mac--claude",
      name: "Claude Code",
      kind: "device-worker",
      device_id: "mac",
      worker_key: "claude",
      is_local_worker: true,
      can_refresh_models: true,
      role: "worker",
      approval_policy: "never",
      enabled: true,
      online: true,
      default_model: "",
      detected_model: "claude-opus-5-5",
      default_thinking: "high",
      detected_thinking: "medium",
      thinking_levels: ["low", "medium", "high", "max"],
      models: ["claude-opus-5-5", "claude-sonnet-4-6"],
      model_catalog: [
        { id: "claude-opus-5-5", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
        { id: "claude-sonnet-4-6", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
      ],
      capabilities_reported: true,
    };
    setState({
      selectedAgentId: "mac--claude",
      state: {
        agents: [claudeAgent, agyAgent, piAgent],
        devices: [
          { id: "mac", name: "Mac", is_local: true, enabled: true, online: true },
          { id: "win", name: "Win", is_local: false, enabled: true, online: true },
        ],
        tasks: [],
      },
    });

    const formEl = makeMockElement();
    const probeBtn = makeMockElement();
    const modelBox = makeMockElement();
    const modelInputEl = makeMockElement({ value: "" });
    const root = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#drawer-agent-form") return formEl;
        if (sel === "#drawer-probe-models") return probeBtn;
        if (sel === "#drawer-default-model-box") return modelBox;
        if (sel === "#drawer-default-model") return modelInputEl;
        return null;
      },
      querySelectorAll: () => [],
    };
    renderAgentDrawer(root, async () => {});
    assert.ok(root.innerHTML.includes('<option value="" selected>跟随终端默认（当前：claude-opus-5-5）</option>'));
    assert.ok(root.innerHTML.includes('<option value="" >跟随默认（high）</option>'));
    assert.ok(root.innerHTML.includes('id="drawer-default-thinking-box" class="field "'));

    // 刷新模型时，空草稿不得被 detected_model 硬填
    await probeBtn.dispatch("click");
    assert.ok(modelBox.innerHTML.includes('<option value="" selected>跟随终端默认（当前：claude-opus-5-5）</option>'));

    globalThis.FormData = class {
      constructor() {
        this.map = new Map([
          ["name", "Claude Code"],
          ["summary", ""],
          ["note", ""],
          ["role", "worker"],
          ["approval_policy", "never"],
          ["default_model", ""],
          ["default_thinking", "high"],
        ]);
      }
      get(k) { return this.map.get(k) ?? null; }
    };
    await formEl.dispatch("submit");
    const patchCall = calls.find((c) => c.method === "PATCH");
    assert.equal(patchCall.body.default_model, "", "保存未改动的抽屉绝不可将 detected_model 锁死为 default_model");
    assert.equal(patchCall.body.default_thinking, "high", "跟随终端默认且模型支持思考时不得误清 default_thinking");

    // 2) agy 内嵌模型自动隐藏抽屉思考等级框
    setState({ selectedAgentId: "mac--agy" });
    renderAgentDrawer(root, async () => {});
    assert.ok(root.innerHTML.includes("该模型不支持思考等级"), "agy 内嵌模型应显示不支持，而不是再提供思考词");
    assert.equal(root.innerHTML.includes('id="drawer-default-thinking-box" class="field hidden"'), false);

    // 3) default_model_invalid 抽屉警告与远端刷新模型按钮
    const badRemoteAgent = {
      ...piAgent,
      id: "win--bad",
      worker_key: "bad",
      default_model: "retired-v1",
      default_model_invalid: true,
      can_refresh_models: true,
      models: ["pi-fast", "pi-think"],
      model_catalog: [
        { id: "pi-fast", options: { thinking: false } },
        { id: "pi-think", options: { thinking: true } },
      ],
    };
    setState({
      selectedAgentId: "win--bad",
      state: {
        agents: [claudeAgent, agyAgent, badRemoteAgent],
        devices: [
          { id: "mac", name: "Mac", is_local: true, enabled: true, online: true },
          { id: "win", name: "Win", is_local: false, enabled: true, online: true },
        ],
        tasks: [],
      },
    });
    const invalidHintEl = makeMockElement();
    const remoteSelectEl = makeMockElement({ value: "retired-v1" });
    const remoteInputEl = makeMockElement({ value: "retired-v1", classes: ["hidden"] });
    const remoteRoot = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#drawer-probe-models") return probeBtn;
        if (sel === "#drawer-default-model-invalid") return invalidHintEl;
        if (sel === "#drawer-default-model-select") return remoteSelectEl;
        if (sel === "#drawer-default-model") return remoteInputEl;
        return null;
      },
      querySelectorAll: () => [],
    };
    renderAgentDrawer(remoteRoot, async () => {});
    assert.ok(remoteRoot.innerHTML.includes("当前配置的默认模型「retired-v1」不在该终端最新可用目录中"));
    assert.ok(remoteRoot.innerHTML.includes('id="drawer-probe-models"'), "远端节点也应显示「刷新模型」按钮");

    await probeBtn.dispatch("click");
    assert.ok(calls.some((c) => c.url === "/api/v1/devices/win/workers/bad/probe-models"));

    remoteSelectEl.value = "pi-think";
    await remoteSelectEl.dispatch("change");
    assert.equal(invalidHintEl.classList.contains("hidden"), true, "切回合法目录模型后应立即消除失效警告");

    // 4) views/agents.js 电脑列表头部渲染刷新模型按钮并调用 refresh-capabilities
    setState({ agentFilter: "all", agentSearch: "", collapsedDeviceIds: [], focusDeviceId: "" });
    const refreshBtns = new Map();
    const agentsContainer = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#agents-list-region") return this;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-dev-refresh-models]") {
          const btnWin = makeMockElement({ attrs: { "data-dev-refresh-models": "win" } });
          refreshBtns.set("win", btnWin);
          return [btnWin];
        }
        return [];
      },
      addEventListener() {},
    };
    renderAgentsView(agentsContainer, async () => {});
    assert.ok(agentsContainer.innerHTML.includes('data-dev-refresh-models="mac"'));
    assert.ok(agentsContainer.innerHTML.includes('data-dev-refresh-models="win"'));
    await refreshBtns.get("win").dispatch("click");
    assert.ok(calls.some((c) => c.url === "/api/v1/devices/win/refresh-capabilities" && c.method === "POST"));
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("Stage 3 Web: 定时步级模型/收尾模型表单、列表与抽屉可观测性、以及派单多步模型对齐", async () => {
  const {
    bindHubFormEvents,
    buildHubSchedulePayload,
    createHubFormDraft,
    renderHubAdvancedDetails,
    renderHubStepsEditor,
    renderHubSummarizeSection,
  } = await import("../src/web/components/schedule-form.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");
  const { clearScheduleDrawerCache, renderScheduleDrawer } = await import("../src/web/components/schedule-drawer.js");

  const agClaude = {
    id: "mac--claude",
    name: "Claude Code",
    kind: "device-worker",
    device_id: "mac",
    worker_key: "claude",
    platform: "claude-code",
    enabled: true,
    online: true,
    default_model: "claude-sonnet-4-6",
    detected_model: "claude-sonnet-4-6",
    models: ["claude-sonnet-4-6", "claude-opus-4-6"],
    model_catalog: [
      { id: "claude-sonnet-4-6", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
      { id: "claude-opus-4-6", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
    ],
    thinking_levels: ["low", "medium", "high"],
    capabilities_reported: true,
  };
  const agAgy = {
    id: "mac--agy",
    name: "Antigravity",
    kind: "device-worker",
    device_id: "mac",
    worker_key: "agy",
    platform: "agy",
    enabled: true,
    online: true,
    default_model: "",
    detected_model: "gemini-4-hydrogen-medium",
    models: ["gemini-4-hydrogen-medium", "claude-sonnet-4-6"],
    model_catalog: [
      { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
      { id: "claude-sonnet-4-6", options: { thinking: true } },
    ],
    thinking_levels: ["low", "medium", "high"],
    capabilities_reported: true,
  };
  const agSum = {
    id: "muse",
    name: "Muse",
    kind: "agent",
    role: "leader",
    enabled: true,
    online: true,
    default_model: "gpt-5.4",
    detected_model: "",
    models: ["gpt-5.4", "o3"],
    model_catalog: [
      { id: "gpt-5.4", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
      { id: "o3", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
    ],
    capabilities_reported: true,
  };

  setState({
    state: {
      agents: [agClaude, agAgy, agSum],
      devices: [{ id: "mac", name: "Mac", is_local: true, enabled: true, online: true }],
      tasks: [],
      schedules: [],
      playbooks: [],
    },
  });

  // 1) 创建草稿与编辑既有草稿（剥离旧顶层 model / thinking_level，保留步级与收尾级）
  const draft = createHubFormDraft({
    existing: {
      id: "sch-step-model",
      name: "多模型流水线",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      task_template: {
        model: "legacy-top-model",
        thinking_level: "low",
        input_text: "跑分析",
        steps: [
          { name: "步1", agents: ["mac--claude"], model: "claude-opus-4-6", thinking_level: "high" },
          { name: "步2", agents: ["mac--agy"], model: "gemini-4-hydrogen-medium", thinking_level: "high" },
          { name: "步3并行", agents: ["mac--claude", "mac--agy"], model: "should-strip" },
        ],
        summarize_by: "muse",
        summarize_model: "o3",
        summarize_thinking_level: "medium",
      },
    },
  });
  assert.equal(draft.steps[0].model, "claude-opus-4-6");
  assert.equal(draft.steps[0].thinking_level, "high");
  assert.equal(draft.steps[2].model, "should-strip", "多人并行步若已带步级模型，编辑草稿应保留而非静默抹掉");
  assert.equal(draft.summarizeModel, "o3");
  assert.equal(draft.summarizeThinkingLevel, "medium");

  const stepsHtml = renderHubStepsEditor(draft, [agClaude, agAgy, agSum], [], []);
  assert.ok(stepsHtml.includes('id="sch-step-0-model-select"'));
  assert.ok(stepsHtml.includes('id="sch-step-0-thinking"'));
  assert.ok(stepsHtml.includes("该模型不支持思考等级"), "agy 内嵌模型步骤应显示不支持");
  assert.equal(stepsHtml.includes('id="sch-step-1-thinking-box" class="field hidden"'), false);
  assert.ok(stepsHtml.includes("should-strip"), "带模型的并行步应展示当前统一指定模型");
  assert.ok(stepsHtml.includes('data-sch-step-clear-model="2"'), "带模型的并行步应提供一键清除为各自默认按钮");
  assert.equal(stepsHtml.includes('id="sch-step-2-model-select"'), false, "多人并行步不渲染单 Agent 下拉选择器");

  const sumHtml = renderHubSummarizeSection(draft, [agClaude, agAgy, agSum]);
  assert.ok(sumHtml.includes('id="sch-summarize-model-select"'));
  assert.ok(sumHtml.includes('id="sch-summarize-thinking"'));

  const advHtml = renderHubAdvancedDetails(draft, { isCreate: false });
  assert.ok(advHtml.includes("高级选项（时区 / 超时）"));
  assert.equal(advHtml.includes("thinking_level"), false);

  const payload = buildHubSchedulePayload(draft, { isCreate: false });
  assert.equal(payload.task_template.model, undefined, "提交 payload 顶层绝不含旧 model");
  assert.equal(payload.task_template.thinking_level, undefined, "提交 payload 顶层绝不含旧 thinking_level");
  assert.equal(payload.task_template.steps[0].model, "claude-opus-4-6");
  assert.equal(payload.task_template.steps[0].thinking_level, "high");
  assert.equal(payload.task_template.steps[1].model, "gemini-4-hydrogen-medium");
  assert.equal(payload.task_template.steps[1].thinking_level, undefined, "agy 内嵌模型提交时不输出冲突 thinking_level");
  assert.equal(payload.task_template.steps[2].model, "should-strip", "多人并行步未点清除前保存应保留原有同步模型");
  assert.equal(payload.task_template.summarize_model, "o3");
  assert.equal(payload.task_template.summarize_thinking_level, "medium");

  // 点击「清除为各自默认」按钮后，并行步清空模型并恢复「各自使用自身默认」提示
  const clearBtn = makeMockElement();
  const step2Slot = makeMockElement();
  const sumSel = makeMockElement({ value: "" });
  const sumSlot = makeMockElement();
  const formMockRoot = {
    querySelector(sel) {
      if (sel === "[data-sch-summarize-by]") return sumSel;
      if (sel === "[data-sch-summarize-model-slot]") return sumSlot;
      if (sel === '[data-sch-step-clear-model="2"]') return clearBtn;
      if (sel === '[data-sch-step-model-slot="2"]') return step2Slot;
      return null;
    },
    querySelectorAll: () => [],
  };
  bindHubFormEvents(formMockRoot, draft, { agents: [agClaude, agAgy, agSum], devices: [], playbooks: [] });
  await clearBtn.dispatch("click");
  assert.equal(draft.steps[2].model, "");
  assert.ok(step2Slot.innerHTML.includes("多位并行将各自使用自身默认模型与思考等级"));
  await sumSel.dispatch("change");
  assert.equal(sumSlot.classList.contains("hidden"), true);
  const payloadNoSum = buildHubSchedulePayload(draft, { isCreate: false });
  assert.equal(payloadNoSum.task_template.steps[2].model, undefined, "点击清除后提交不再带并行步模型");
  assert.equal(payloadNoSum.task_template.summarize_model, undefined);
  assert.equal(payloadNoSum.task_template.summarize_thinking_level, undefined);

  // 2) 定时列表与抽屉展示 has_invalid_model 与 effective_steps 来源标签
  const schWithEffective = {
    id: "sch-obs",
    agent_id: "__hub__",
    legacy_top_level_ignored: true,
    name: "可观测性巡检",
    driver: "hub",
    cron_expr: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: true,
    health: "healthy",
    has_invalid_model: true,
    resolved_targets: ["mac--claude", "mac--agy", "muse"],
    recent_runs: [],
    task_template: {
      input_text: "巡检",
      steps: [
        { name: "分析", agents: ["mac--claude"], model: "retired-x" },
        { name: "实现", agents: ["mac--agy"] },
      ],
      summarize_by: "muse",
    },
    effective_steps: [
      {
        key: "step-1",
        name: "分析",
        targets: [
          {
            agent_id: "mac--claude",
            agent_name: "Claude Code",
            effective_model: "retired-x",
            model_source: "step",
            effective_thinking: "high",
            thinking_source: "agent_default",
            model_valid: false,
            model_error: "第 1 步（分析）· 模型「retired-x」不在可用目录中",
          },
        ],
      },
      {
        key: "step-2",
        name: "实现",
        targets: [
          {
            agent_id: "mac--agy",
            agent_name: "Antigravity",
            effective_model: "",
            model_source: "cli_default",
            effective_thinking: "",
            thinking_source: "embedded",
            model_valid: true,
            model_error: "",
          },
        ],
      },
      {
        key: "summarize",
        name: "收尾汇总",
        targets: [
          {
            agent_id: "muse",
            agent_name: "Muse",
            effective_model: "gpt-5.4",
            model_source: "agent_default",
            effective_thinking: "",
            thinking_source: "cli_default",
            model_valid: true,
            model_error: "",
          },
        ],
      },
    ],
  };

  setState({
    selectedScheduleKey: "__hub__:::sch-obs",
    scheduleDrawerTab: "run",
    scheduleFilter: "all",
    scheduleGroupMode: "source",
    state: {
      agents: [agClaude, agAgy, agSum],
      devices: [{ id: "mac", name: "Mac", is_local: true, enabled: true, online: true }],
      tasks: [],
      schedules: [schWithEffective],
      playbooks: [],
    },
  });
  const schListEl = mockContainer();
  renderSchedulesView(schListEl, async () => {});
  assert.ok(schListEl.innerHTML.includes("模型配置失效"), "定时列表应渲染模型配置失效警告 pill");

  const schDrawerEl = mockContainer();
  clearScheduleDrawerCache();
  renderScheduleDrawer(schDrawerEl, async () => {});
  assert.ok(schDrawerEl.innerHTML.includes("检测到旧版顶层模型配置已废除"), "P1-3: 定时详情抽屉应渲染废弃顶层模型提醒横幅");
  assert.ok(schDrawerEl.innerHTML.includes("步骤指定"));
  assert.ok(schDrawerEl.innerHTML.includes("终端默认"));
  assert.ok(schDrawerEl.innerHTML.includes("Agent 默认"));
  assert.ok(schDrawerEl.innerHTML.includes("第 1 步（分析）· 模型「retired-x」不在可用目录中"));

  // P1-2：远端设备打开「添加 Worker」弹窗时隐藏本地默认模型/思考等级输入框，避免误导
  setState({
    showAddWorkerDeviceId: "remote-pc",
    workerPresets: [],
    state: {
      agents: [],
      devices: [{ id: "remote-pc", name: "远端电脑", is_local: false, enabled: true, online: true }],
      tasks: [],
      schedules: [],
      playbooks: [],
    },
  });
  const addWorkerEl = mockContainer();
  renderAddWorkerModal(addWorkerEl, async () => {});
  assert.equal(addWorkerEl.innerHTML.includes('name="default_model"'), false, "远端电脑添加 Worker 不显示 default_model 输入框");
  assert.equal(addWorkerEl.innerHTML.includes('name="default_thinking"'), false, "远端电脑添加 Worker 不显示 default_thinking 下拉框");
  assert.ok(addWorkerEl.innerHTML.includes("默认模型与思考等级由中台统一管理"), "远端电脑添加 Worker 应提示上线后在中台配置");
  setState({ showAddWorkerDeviceId: null });

  // 3) dispatch-modal: 快速模式对 agy 内嵌模型隐藏思考框；自定义多步支持步级 model / thinking_level
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  const prevFormData = globalThis.FormData;
  const dispatchCalls = [];
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  globalThis.fetch = async (url, opts = {}) => {
    dispatchCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true, context_id: "ctx_wf", tasks: [] }) };
  };

  try {
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPreselect: ["mac--agy"],
      dispatchContextId: "",
      state: {
        agents: [agClaude, agAgy, agSum],
        devices: [{ id: "mac", name: "Mac", is_local: true, enabled: true, online: true }],
        tasks: [],
        playbooks: [],
      },
    });
    const dRoot = mockContainer();
    renderDispatchModal(dRoot, async () => {});
    assert.equal(
      dRoot.innerHTML.includes('id="dispatch-thinking-box" class="field hidden"'),
      false,
      "快速派单选中内嵌思考模型时仍显示思考框"
    );
    assert.ok(dRoot.innerHTML.includes("该模型不支持思考等级"), "内嵌思考模型的思考框应为禁用说明");
    assert.ok(dRoot.innerHTML.includes('id="dispatch-thinking-select" disabled'));

    // 自定义多步模式：步 1 选 1 人显示步级模型/思考框，提交时附带在 steps[0]
    resetDispatchModalState();
    setState({ dispatchMode: "custom" });
    const step0ChkClaude = makeMockElement({ value: "mac--claude", checked: true });
    const step0ChkAgy = makeMockElement({ value: "mac--agy", checked: false });
    const step0ModelSlot = makeMockElement();
    const step0ModelSel = makeMockElement({ value: "" });
    const step0ModelInp = makeMockElement({ value: "" });
    const step0ThinkSel = makeMockElement({ value: "" });
    const step0Name = makeMockElement({ value: "第 1 步" });
    const step0Instr = makeMockElement({ value: "审查代码" });
    const step0Confirm = makeMockElement({ checked: false });
    let wfFormEl = makeMockElement();
    const customRoot = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v ?? "");
        wfFormEl = makeMockElement();
      },
      querySelector(sel) {
        if (sel === "#dispatch-form") return wfFormEl;
        if (sel === '[data-custom-step-model-slot="0"]') return step0ModelSlot;
        if (sel === "#custom-step-0-model-select") return step0ModelSel;
        if (sel === "#custom-step-0-model-input") return step0ModelInp;
        if (sel === "#custom-step-0-thinking") return step0ThinkSel;
        if (sel === '[data-custom-step-agent="0"]') return step0ChkClaude;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-custom-step-agent]") return [step0ChkClaude, step0ChkAgy];
        if (sel === '[data-custom-step-agent="0"]:checked') return [step0ChkClaude, step0ChkAgy].filter((c) => c.checked);
        if (sel === "[data-custom-step-name]") return [step0Name];
        if (sel === "[data-custom-step-instr]") return [step0Instr];
        if (sel === "[data-custom-step-confirm]") return [step0Confirm];
        return [];
      },
    };
    renderDispatchModal(customRoot, async () => {});
    // 勾选步 1 单 Agent 后，动态渲染出步级模型与思考等级控件
    await step0ChkClaude.dispatch("change");
    assert.ok(step0ModelSlot.innerHTML.includes('id="custom-step-0-model-select"'));
    assert.ok(step0ModelSlot.innerHTML.includes('id="custom-step-0-thinking"'));

    // 选定模型与思考等级后提交
    step0ModelSel.value = "claude-opus-4-6";
    step0ThinkSel.value = "high";
    globalThis.FormData = class {
      constructor() {
        this.map = new Map([["goal_text", "自定义步级模型测试"]]);
      }
      getAll() { return []; }
      get(k) { return this.map.get(k) ?? null; }
    };
    await wfFormEl.dispatch("submit");
    const wfCall = dispatchCalls.find((c) => c.url === "/api/v1/workflows/runs");
    assert.equal(wfCall.body.steps[0].model, "claude-opus-4-6");
    assert.equal(wfCall.body.steps[0].thinking_level, "high");

    // 勾选第 2 个 Agent 变为多人并行后，自动隐藏步级模型控件并展示柔和提示
    step0ChkAgy.checked = true;
    await step0ChkAgy.dispatch("change");
    assert.ok(step0ModelSlot.innerHTML.includes("多位并行将各自使用自身默认模型与思考等级"));
    assert.equal(step0ModelSlot.innerHTML.includes("custom-step-0-model-select"), false);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    globalThis.FormData = prevFormData;
  }
});

test("M1/M2 Web 回归: 无 ALL_THINKING_LEVELS 与 CUSTOM_MODEL_OPTION，只认 model_catalog", async () => {
  const utils = await import("../src/web/utils.js");
  assert.equal("ALL_THINKING_LEVELS" in utils, false, "M1: utils.js 不得导出 ALL_THINKING_LEVELS");
  assert.equal("CUSTOM_MODEL_OPTION" in utils, false, "M2: utils.js 不得导出 CUSTOM_MODEL_OPTION");

  const cloudNoCard = {
    id: "cloud-plain",
    kind: "cloud",
    models: ["legacy-only"],
    capabilities_reported: true,
    model_catalog: [],
  };
  assert.deepEqual(utils.getAgentCatalogIds(cloudNoCard), [], "M2: getAgentCatalogIds 不再合并旧 agent.models");
  assert.deepEqual(utils.isModelInAgentCatalog(cloudNoCard, "any-model"), { valid: true, available: [] });
  assert.deepEqual(
    utils.resolveThinkingControlState(cloudNoCard, "any-model"),
    { visible: false, supported: false, levels: [], reason: "" },
    "M1: 无 model_catalog / model_thinking 声明时不得兜底五档"
  );

  const cloudWithCard = {
    id: "cloud-card",
    kind: "cloud",
    capabilities_reported: false,
    model_catalog: [
      { id: "m1", thinking_values: [{ id: "low" }, { id: "xhigh" }] },
      { id: "m2" },
    ],
  };
  assert.deepEqual(utils.isModelInAgentCatalog(cloudWithCard, "bad-m"), {
    valid: false,
    available: ["m1", "m2"],
  }, "M2: 只要 model_catalog 非空即校验，不依赖 capabilities_reported");
  assert.deepEqual(
    utils.resolveThinkingControlState(cloudWithCard, "m1"),
    { visible: true, supported: true, levels: [{ id: "low", label: "low" }, { id: "xhigh", label: "xhigh" }], reason: "" }
  );
  assert.deepEqual(
    utils.resolveThinkingControlState(cloudWithCard, "m2"),
    { visible: false, supported: false, levels: [], reason: "" }
  );

  const selHtml = utils.renderModelPicker({
    selectId: "s1",
    inputId: "i1",
    inputName: "model",
    options: cloudWithCard.model_catalog,
  });
  assert.ok(selHtml.includes('<select id="s1" name="model">'));
  assert.equal(selHtml.includes("<input"), false);
  assert.equal(selHtml.includes("__custom__"), false);

  const inpHtml = utils.renderModelPicker({
    selectId: "s2",
    inputId: "i2",
    inputName: "model",
    options: [],
  });
  assert.ok(inpHtml.includes('<input id="i2" type="text" name="model"'));
  assert.equal(inpHtml.includes("<select"), false);

  // T3 设备 Worker：未设 default_model 时，即使有 detected_model，步骤/派单留空模型也必须禁用思考框；
  // 设了 default_model 时，留空模型应按 default_model 能力卡启用思考框。
  const t3NoDefault = {
    id: "mac--t3",
    kind: "device-worker",
    platform: "t3",
    worker_key: "t3",
    default_model: "",
    detected_model: "antigravity/gemini-4-hydrogen",
    model_catalog: [
      { id: "antigravity/gemini-4-hydrogen", thinking_values: [{ id: "high" }, { id: "xhigh" }] },
    ],
  };
  const pairNoDefaultHtml = utils.renderAgentModelThinkingPair({
    agent: t3NoDefault,
    selectId: "p-s1",
    inputId: "p-i1",
    inputName: "m",
    thinkingBoxId: "p-tb1",
    thinkingSelectId: "p-t1",
    thinkingName: "t",
    warnId: "p-w1",
  });
  assert.ok(pairNoDefaultHtml.includes("disabled") && pairNoDefaultHtml.includes("请先选择模型"));

  const t3WithDefault = { ...t3NoDefault, default_model: "antigravity/gemini-4-hydrogen" };
  const pairWithDefaultHtml = utils.renderAgentModelThinkingPair({
    agent: t3WithDefault,
    selectId: "p-s2",
    inputId: "p-i2",
    inputName: "m",
    thinkingBoxId: "p-tb2",
    thinkingSelectId: "p-t2",
    thinkingName: "t",
    warnId: "p-w2",
  });
  assert.ok(pairWithDefaultHtml.includes('<option value="xhigh" >xhigh</option>'));
  assert.equal(pairWithDefaultHtml.includes("请先选择模型"), false);
});
