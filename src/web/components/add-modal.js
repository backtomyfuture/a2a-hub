import { api } from "../api.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, showToast } from "../utils.js";

let modalTab = "agent";
let selectedTemplateId = "generic";
let selectedJoinPlatform = "unix";
let selectedAgentConnectMode = "http";
let selectedMcpConfigTab = "http_json";
let createdResult = null;

export function resetAddModalState(defaultTab = "agent") {
  modalTab = defaultTab;
  selectedTemplateId = "generic";
  selectedJoinPlatform = "unix";
  selectedAgentConnectMode = "http";
  selectedMcpConfigTab = "http_json";
  createdResult = null;
}

const FALLBACK_TEMPLATES = [
  {
    id: "generic",
    name: "通用（自定义参数）",
    default_name: "",
    default_id: "",
    role: "worker",
    transport: "poll",
    poll_interval_min: 5,
    preferred_connect: "http",
    badge: "自由配置",
    summary_hint: "",
  },
  {
    id: "muse",
    name: "Muse（云端主协调）",
    default_name: "Muse",
    default_id: "muse",
    role: "leader",
    transport: "longpoll",
    poll_interval_min: 2,
    preferred_connect: "http",
    badge: "Leader · 长连接",
    summary_hint: "云端主调度 Agent，负责拆解目标并编排本机与云端 Worker 协同完成",
  },
];

export function renderAddModal(root, refreshFn) {
  if (!store.showAddModal) {
    root.innerHTML = "";
    return;
  }

  const templates = store.templates?.length ? store.templates : FALLBACK_TEMPLATES;
  const activeTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-card">
        <div class="row-between" style="margin-bottom:14px">
          <h2 style="margin:0;font-size:18px">添加新 Agent 或电脑</h2>
          <button class="btn btn-ghost btn-sm" id="add-modal-close">关闭</button>
        </div>

        <div class="filter-bar" style="margin-bottom:16px">
          <button class="filter-chip ${modalTab === "agent" ? "active" : ""}" data-add-tab="agent">
            接入独立 Agent（云端助手 / 机器人）
          </button>
          <button class="filter-chip ${modalTab === "device" ? "active" : ""}" data-add-tab="device">
            连接一台电脑（自动发现本机 AI 工具）
          </button>
        </div>

        ${
          createdResult
            ? renderResultStep(createdResult)
            : modalTab === "agent"
              ? renderAgentForm(templates, activeTpl)
              : renderDeviceForm()
        }
      </div>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-modal-backdrop]"), () => {
    setState({ showAddModal: null });
  });
  root.querySelector("#add-modal-close")?.addEventListener("click", () => setState({ showAddModal: null }));

  root.querySelectorAll("[data-add-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      modalTab = btn.getAttribute("data-add-tab");
      createdResult = null;
      renderAddModal(root, refreshFn);
    });
  });

  if (createdResult) {
    root.querySelectorAll("[data-join-plat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedJoinPlatform = btn.getAttribute("data-join-plat") || "unix";
        if (createdResult.joinCommands) {
          createdResult.copyText = createdResult.joinCommands[selectedJoinPlatform] || createdResult.copyText;
        }
        renderAddModal(root, refreshFn);
      });
    });
    root.querySelectorAll("[data-agent-connect-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedAgentConnectMode = btn.getAttribute("data-agent-connect-mode") || "http";
        renderAddModal(root, refreshFn);
      });
    });
    root.querySelectorAll("[data-mcp-cfg-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedMcpConfigTab = btn.getAttribute("data-mcp-cfg-tab") || "http_json";
        renderAddModal(root, refreshFn);
      });
    });
    root.querySelector("#btn-copy-mcp-cfg")?.addEventListener("click", () => {
      copyText(getMcpConfigSnippet(createdResult.mcpOnboarding, selectedMcpConfigTab), "已复制 MCP 挂载配置");
    });
    root.querySelector("#btn-copy-created")?.addEventListener("click", () => {
      const textToCopy =
        createdResult.kind === "agent" && selectedAgentConnectMode === "mcp" && createdResult.mcpOnboarding
          ? createdResult.mcpOnboarding.mcp_prompt
          : createdResult.copyText;
      copyText(textToCopy, "已复制到剪贴板");
    });
    root.querySelector("#btn-copy-token")?.addEventListener("click", () => {
      copyText(createdResult.token, "Token 已复制");
    });
    root.querySelector("#btn-finish-add")?.addEventListener("click", () => {
      createdResult = null;
      setState({ showAddModal: null, activeTab: "agents" });
    });
    return;
  }

  const formEl = root.querySelector("#form-create-agent");
  if (formEl) {
    const tplSelect = formEl.querySelector("#select-agent-template");
    const roleSelect = formEl.querySelector('select[name="role"]');
    const transportSelect = formEl.querySelector('select[name="transport"]');
    const pollInput = formEl.querySelector('input[name="poll_interval_min"]');
    const nameInput = formEl.querySelector('input[name="name"]');
    const idInput = formEl.querySelector('input[name="id"]');
    const summaryInput = formEl.querySelector('textarea[name="summary"]');
    const webhookBox = formEl.querySelector("#agent-webhook-fields");
    const webhookUrlInput = formEl.querySelector('input[name="webhook_url"]');
    const webhookSecretInput = formEl.querySelector('input[name="webhook_secret"]');
    const webhookSecretLabel = formEl.querySelector("#agent-webhook-secret-label");
    const hintEl = formEl.querySelector("#tpl-preset-hint");

    const syncWebhookVisibility = (tpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl) => {
      const isWh = transportSelect?.value === "webhook";
      if (webhookBox) webhookBox.classList.toggle("hidden", !isWh);
      if (webhookUrlInput) {
        webhookUrlInput.required = isWh;
        webhookUrlInput.placeholder = tpl?.webhook_url_placeholder || "https://...";
      }
      if (webhookSecretInput) {
        webhookSecretInput.placeholder = tpl?.webhook_key_placeholder || "secret";
      }
      if (webhookSecretLabel) {
        webhookSecretLabel.textContent =
          tpl?.webhook_header === "Authorization"
            ? "Webhook 密钥 / Bearer key（对方 routine key）"
            : "HMAC 签名密钥（可选）";
      }
    };

    const formatPresetHint = (tpl) => {
      if (!tpl) return "";
      if (tpl.hint) return tpl.hint;
      if (tpl.id === "generic") {
        return "自由配置模式：可自定义它能不能给别人派活，以及如何接收新任务。";
      }
      const roleTxt = tpl.role === "leader" ? "总管 Agent" : "执行 Agent";
      const transTxt = tpl.transport === "webhook"
        ? "有任务时自动通知"
        : tpl.transport === "longpoll"
          ? "实时在线等待"
          : `每 ${tpl.poll_interval_min || 5} 分钟检查一次`;
      const connectHint = tpl.preferred_connect === "mcp" ? "优先使用插件直连（也支持接入说明）" : "优先发送一段接入说明（也支持插件）";
      return `已套用「${tpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${connectHint}。`;
    };

    tplSelect?.addEventListener("change", () => {
      const prevTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];
      selectedTemplateId = tplSelect.value;
      const nextTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];

      if (roleSelect) roleSelect.value = nextTpl.role || "worker";
      if (transportSelect) transportSelect.value = nextTpl.transport || "poll";
      if (pollInput) pollInput.value = String(nextTpl.poll_interval_min || 5);

      if (nameInput && (!nameInput.value.trim() || nameInput.value.trim() === (prevTpl.default_name || ""))) {
        nameInput.value = nextTpl.default_name || "";
      }
      if (idInput && (!idInput.value.trim() || idInput.value.trim() === (prevTpl.default_id || ""))) {
        idInput.value = nextTpl.default_id || "";
      }
      if (summaryInput && (!summaryInput.value.trim() || summaryInput.value.trim() === (prevTpl.summary_hint || ""))) {
        summaryInput.value = nextTpl.summary_hint || "";
      }
      if (hintEl) hintEl.textContent = formatPresetHint(nextTpl);
      syncWebhookVisibility(nextTpl);
    });

    transportSelect?.addEventListener("change", () => syncWebhookVisibility());
    syncWebhookVisibility(activeTpl);

    formEl.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const curTpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl;
      const chosenTransport = String(fd.get("transport") || curTpl.transport);
      try {
        const res = await api.createAgent({
          platform: selectedTemplateId,
          name: String(fd.get("name") || "").trim(),
          id: String(fd.get("id") || "").trim() || undefined,
          role: String(fd.get("role") || curTpl.role),
          transport: chosenTransport,
          poll_interval_min: Number(fd.get("poll_interval_min") || curTpl.poll_interval_min || 5),
          summary: String(fd.get("summary") || "").trim(),
          webhook_url: String(fd.get("webhook_url") || "").trim(),
          webhook_secret: String(fd.get("webhook_secret") || "").trim(),
          ...(chosenTransport === "webhook" && curTpl.webhook_header
            ? { webhook_header: curTpl.webhook_header }
            : {}),
        });
        const preferred = res.mcp_onboarding?.preferred_connect || activeTpl.preferred_connect || "http";
        selectedAgentConnectMode = preferred;
        selectedMcpConfigTab = "http_json";
        createdResult = {
          kind: "agent",
          title: `Agent「${res.agent.name}」已创建并立即激活`,
          token: res.token,
          copyLabel: "复制发给对方的接入提示词",
          copyText: res.onboarding_prompt,
          mcpOnboarding: res.mcp_onboarding || null,
        };
        showToast("Agent 创建成功");
        await refreshFn();
        renderAddModal(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  root.querySelector("#form-create-device")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await api.createDevice({
        name: String(fd.get("name") || "").trim(),
        id: String(fd.get("id") || "").trim() || undefined,
        max_concurrent: Number(fd.get("max_concurrent") || 4),
        summary: String(fd.get("summary") || "").trim(),
      });
      const joinCommands = res.join_commands || {
        unix: res.join_command || "",
        windows: res.join_command || "",
        cli: res.join_command || "",
      };
      selectedJoinPlatform = "unix";
      createdResult = {
        kind: "device",
        title: `设备「${res.device.name}」凭据已生成`,
        token: res.token,
        copyLabel: "复制一行安装挂载命令",
        copyText: joinCommands[selectedJoinPlatform] || res.join_command,
        joinCommands,
      };
      showToast("设备已创建，请在目标电脑运行命令完成安装并挂载");
      await refreshFn();
      renderAddModal(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

function renderAgentForm(templates, activeTpl) {
  const roleTxt = activeTpl.role === "leader" ? "总管 Agent" : "执行 Agent";
  const transTxt = activeTpl.transport === "webhook"
    ? "有任务时自动通知"
    : activeTpl.transport === "longpoll"
      ? "实时在线等待"
      : `每 ${activeTpl.poll_interval_min || 5} 分钟检查一次`;
  const hint =
    activeTpl.hint ||
    (activeTpl.id === "generic"
      ? "自由配置模式：可自定义它能不能给别人派活，以及如何接收新任务。"
      : `已套用「${activeTpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${activeTpl.preferred_connect === "mcp" ? "优先使用插件直连" : "优先发送一段接入说明"}。`);

  return `
    <form id="form-create-agent" class="stack-md">
      <label class="field">
        <span>1. 选择平台模板（选好后会自动填好推荐配置）</span>
        <select id="select-agent-template" name="platform">
          ${templates
            .map(
              (t) => `
            <option value="${escapeHtml(t.id)}" ${t.id === activeTpl.id ? "selected" : ""}>
              ${escapeHtml(t.name)}${t.badge ? ` — ${escapeHtml(t.badge)}` : ""}
            </option>
          `
            )
            .join("")}
        </select>
        <div class="muted" id="tpl-preset-hint" style="font-size:12px">${escapeHtml(hint)}</div>
      </label>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field">
          <span>2. 给它起个名字 *</span>
          <input type="text" name="name" value="${escapeHtml(activeTpl.default_name || "")}" placeholder="例如：Muse / 科研助手 / 豆包" required />
        </label>
        <label class="field">
          <span>3. 角色分工</span>
          <select name="role">
            <option value="leader" ${activeTpl.role === "leader" ? "selected" : ""}>总管 Agent（可调度其他人）</option>
            <option value="worker" ${activeTpl.role !== "leader" ? "selected" : ""}>执行 Agent（专注完成任务）</option>
          </select>
        </label>
      </div>

      <label class="field">
        <span>4. 它擅长做什么（用大白话写清楚，方便分派或让总管调用）*</span>
        <textarea name="summary" rows="2" placeholder="一句话说明这个 Agent 负责什么、最擅长哪类事..." required>${escapeHtml(activeTpl.summary_hint || "")}</textarea>
      </label>

      <div id="agent-webhook-fields" class="${activeTpl.transport === "webhook" ? "" : "hidden"}" style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
        <label class="field">
          <span>通知接收网址（Webhook URL）*</span>
          <input type="url" name="webhook_url" placeholder="${escapeHtml(activeTpl.webhook_url_placeholder || "https://...")}" ${activeTpl.transport === "webhook" ? "required" : ""} />
        </label>
        <label class="field">
          <span id="agent-webhook-secret-label">${activeTpl.webhook_header === "Authorization" ? "对方密钥 / Bearer key" : "安全签名密钥（可选）"}</span>
          <input type="text" name="webhook_secret" placeholder="${escapeHtml(activeTpl.webhook_key_placeholder || "secret")}" />
        </label>
      </div>

      <details class="adv-details" ${activeTpl.id === "generic" ? "open" : ""}>
        <summary>高级连接设置（英文代号 / 接收方式 / 检查频率）</summary>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
          <label class="field">
            <span>英文代号（可留空自动生成）</span>
            <input type="text" name="id" value="${escapeHtml(activeTpl.default_id || "")}" placeholder="如 muse-leader" />
          </label>
          <label class="field">
            <span>新任务接收方式</span>
            <select name="transport">
              <option value="poll" ${activeTpl.transport === "poll" ? "selected" : ""}>定时来领任务</option>
              <option value="longpoll" ${activeTpl.transport === "longpoll" ? "selected" : ""}>实时保持在线</option>
              <option value="webhook" ${activeTpl.transport === "webhook" ? "selected" : ""}>有任务时主动通知它</option>
            </select>
          </label>
          <label class="field">
            <span>检查频率 / 在线时长 (分钟)</span>
            <input type="number" name="poll_interval_min" min="1" max="120" value="${Number(activeTpl.poll_interval_min || 5)}" />
          </label>
        </div>
      </details>

      <div class="row-between" style="padding-top:6px">
        <span class="muted" style="font-size:12px">创建后立即可以使用，不需要额外审核。</span>
        <button type="submit" class="btn btn-primary">创建并生成接入说明</button>
      </div>
    </form>
  `;
}

function renderDeviceForm() {
  return `
    <form id="form-create-device" class="stack-md">
      <div class="card" style="background:var(--bg);padding:12px">
        <div style="font-weight:600;margin-bottom:4px">一行命令自动连接你的电脑</div>
        <div class="muted" style="font-size:12px">
          生成的命令会自动安装所需运行环境、把电脑连回中台，并自动发现本机安装的常见 AI 工具（支持 Mac / Linux / Windows），无需开放任何公网端口。
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <label class="field">
          <span>电脑名称 *</span>
          <input type="text" name="name" placeholder="例如：家里的 Mac mini" required />
        </label>
        <label class="field">
          <span>英文代号（可选）</span>
          <input type="text" name="id" placeholder="如 mac-mini" />
        </label>
      </div>

      <div style="display:grid;grid-template-columns:1fr 2fr;gap:10px">
        <label class="field">
          <span>同时最多处理几个任务</span>
          <input type="number" name="max_concurrent" min="1" max="16" value="4" />
        </label>
        <label class="field">
          <span>这台电脑主要用来干嘛（可选）</span>
          <input type="text" name="summary" placeholder="例如：家里写代码的电脑，装了 Claude 和 Codex" />
        </label>
      </div>

      <div style="display:flex;justify-content:flex-end">
        <button type="submit" class="btn btn-primary">生成电脑接入命令</button>
      </div>
    </form>
  `;
}

function getMcpConfigSnippet(mcp, tab) {
  if (!mcp) return "";
  if (tab === "npx_json") return mcp.npx_json || "";
  if (tab === "stdio_json") return mcp.stdio_json || "";
  if (tab === "gemini_cli") return mcp.cli_commands?.gemini || "";
  if (tab === "claude_cli") return mcp.cli_commands?.claude || "";
  return mcp.http_json || "";
}

function renderResultStep(res) {
  const isDevice = res.kind === "device" && res.joinCommands;
  const isAgentWithMcp = res.kind === "agent" && res.mcpOnboarding;
  const isMcpMode = isAgentWithMcp && selectedAgentConnectMode === "mcp";
  const activeCmd = isDevice
    ? (res.joinCommands[selectedJoinPlatform] || res.copyText)
    : isMcpMode
      ? res.mcpOnboarding.mcp_prompt
      : res.copyText;
  const platLabels = [
    { id: "unix", label: "Mac / Linux 一键安装接入" },
    { id: "windows", label: "Windows PowerShell" },
    { id: "cli", label: "已有 ah 命令行快捷接入" },
  ];
  const mcpTabs = [
    { id: "http_json", label: "直接链接（推荐 · 免环境）" },
    { id: "npx_json", label: "npx 免安装" },
    { id: "stdio_json", label: "本机 ah mcp" },
    { id: "gemini_cli", label: "Gemini CLI" },
    { id: "claude_cli", label: "Claude Code" },
  ];

  return `
    <div class="stack-md">
      <div class="pill pill-success">${escapeHtml(res.title)}</div>
      ${
        res.token
          ? `<div class="row-between card" style="padding:10px 12px;background:var(--bg)">
              <div style="min-width:0">
                <div class="muted" style="font-size:11px">专属连接密码（仅本次显示，妥善发给对应 Agent）</div>
                <div class="mono truncate">${escapeHtml(res.token)}</div>
              </div>
              <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-token">复制密码</button>
            </div>`
          : ""
      }
      ${
        isAgentWithMcp
          ? `<div class="filter-bar">
              <button type="button" class="filter-chip ${selectedAgentConnectMode === "http" ? "active" : ""}" data-agent-connect-mode="http">
                🌐 方式 A：发一段接入说明（最通用${res.mcpOnboarding.preferred_connect === "http" ? " · 推荐" : ""}）
              </button>
              <button type="button" class="filter-chip ${selectedAgentConnectMode === "mcp" ? "active" : ""}" data-agent-connect-mode="mcp">
                🔌 方式 B：MCP 插件直连（桌面端免授权弹窗${res.mcpOnboarding.preferred_connect === "mcp" ? " · 推荐" : ""}）
              </button>
            </div>`
          : ""
      }
      ${
        isMcpMode
          ? `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
              <div class="row-between">
                <span style="font-weight:600;font-size:12px">第 1 步：把配置添加到对方客户端的 MCP 设置里</span>
                <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-mcp-cfg">复制配置</button>
              </div>
              <div class="filter-bar">
                ${mcpTabs
                  .map(
                    (t) => `
                  <button type="button" class="filter-chip ${selectedMcpConfigTab === t.id ? "active" : ""}" data-mcp-cfg-tab="${t.id}">
                    ${escapeHtml(t.label)}
                  </button>
                `
                  )
                  .join("")}
              </div>
              <div class="code-box" style="max-height:150px">${escapeHtml(getMcpConfigSnippet(res.mcpOnboarding, selectedMcpConfigTab))}</div>
            </div>`
          : ""
      }
      ${
        isDevice
          ? `<div class="filter-bar">
              ${platLabels
                .map(
                  (p) => `
                <button type="button" class="filter-chip ${selectedJoinPlatform === p.id ? "active" : ""}" data-join-plat="${p.id}">
                  ${p.label}
                </button>
              `
                )
                .join("")}
            </div>`
          : ""
      }
      <div class="field">
        <span>${
          isMcpMode
            ? "第 2 步：把下面激活说明发给这个 Agent，即可开始接活："
            : res.kind === "agent"
              ? "请把下面整段接入说明发给这个 Agent："
              : "请在要接入的电脑终端运行下面命令（也可以让该电脑上的 AI 助手帮你执行）："
        }</span>
        <div class="code-box" id="created-command-box">${escapeHtml(activeCmd)}</div>
        ${
          isDevice && selectedJoinPlatform !== "cli"
            ? `<span class="muted" style="font-size:11px">全自动接入：会自动配置运行环境、扫描电脑上安装的 AI 工具，并设置开机自启。</span>`
            : ""
        }
      </div>
      <div class="row-between">
        <button type="button" class="btn btn-primary" id="btn-copy-created">${escapeHtml(isMcpMode ? "复制激活说明" : res.copyLabel)}</button>
        <button type="button" class="btn btn-secondary" id="btn-finish-add">完成</button>
      </div>
    </div>
  `;
}
