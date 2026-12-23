import { api } from "../api.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, showToast } from "../utils.js";
import { bindAgentOnboardingEvents, renderAgentOnboardingSection } from "./onboarding-box.js";

const MCP_EVENTS_TEMPLATE_IDS = new Set(["chatgpt-dot"]);
const isMcpEventsPreferredTpl = (tpl) => MCP_EVENTS_TEMPLATE_IDS.has(String(tpl?.id || ""));

let modalTab = "agent";
let selectedTemplateId = "generic";
let selectedJoinPlatform = "unix";
let createdResult = null;

export function resetAddModalState(defaultTab = "agent") {
  modalTab = defaultTab;
  selectedTemplateId = "generic";
  selectedJoinPlatform = "unix";
  createdResult = null;
}

const FALLBACK_TEMPLATES = [
  {
    id: "generic",
    name: "通用（MCP 助手 · 推荐）",
    default_name: "",
    default_id: "",
    role: "worker",
    transport: "poll",
    poll_interval_min: 5,
    connect_mode: "mcp",
    mcp_auth_style: "oauth",
    badge: "MCP · 推荐",
    summary_hint: "",
  },
  {
    id: "muse",
    name: "Muse（临时云 VM）",
    default_name: "Muse",
    default_id: "muse",
    role: "leader",
    transport: "longpoll",
    poll_interval_min: 2,
    connect_mode: "http",
    badge: "Leader · VM 自愈保活",
    summary_hint: "云端主调度 Agent，负责拆解目标并编排本机与云端 Worker 协同完成",
  },
  {
    id: "generic-http",
    name: "通用 HTTP / Webhook（不支持 MCP 时用）",
    default_name: "",
    default_id: "",
    role: "worker",
    transport: "poll",
    poll_interval_min: 5,
    connect_mode: "http",
    badge: "HTTP · 兜底",
    summary_hint: "",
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
    if (createdResult.kind === "agent") {
      bindAgentOnboardingEvents(root, {
        promptText: createdResult.copyText,
        mcpOnboarding: createdResult.mcpOnboarding,
        connectMode: createdResult.connectMode || "http",
      });
    }
    root.querySelector("#btn-copy-created")?.addEventListener("click", () => {
      const textToCopy =
        createdResult.kind === "agent" && createdResult.connectMode === "mcp" && createdResult.mcpOnboarding
          ? (createdResult.mcpOnboarding.mcp_prompt || createdResult.copyText)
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
    root.querySelector("#btn-skip-add")?.addEventListener("click", () => {
      createdResult = null;
      setState({ showAddModal: null });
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
    const imessageBox = formEl.querySelector("#agent-imessage-fields");
    const mcpEventsBox = formEl.querySelector("#agent-mcp-events-fields");
    const webhookUrlInput = formEl.querySelector('input[name="webhook_url"]');
    const webhookSecretInput = formEl.querySelector('input[name="webhook_secret"]');
    const webhookSecretLabel = formEl.querySelector("#agent-webhook-secret-label");
    const hintEl = formEl.querySelector("#tpl-preset-hint");

    const defaultTransportValueForTpl = (tpl) =>
      isMcpEventsPreferredTpl(tpl) ? "mcp_events" : (tpl?.transport || "poll");

    const syncWebhookVisibility = (tpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl) => {
      const isWh = transportSelect?.value === "webhook";
      const isIm = transportSelect?.value === "wake_imessage";
      const isEv = transportSelect?.value === "mcp_events";
      if (webhookBox) webhookBox.classList.toggle("hidden", !isWh);
      if (imessageBox) imessageBox.classList.toggle("hidden", !isIm);
      if (mcpEventsBox) mcpEventsBox.classList.toggle("hidden", !isEv);
      if (webhookUrlInput) {
        // 允许先留空创建拿提示词（例如 Grok Bot 需先用提示词建 routine 再回填 POST to），服务端已支持空 URL。
        webhookUrlInput.required = false;
        webhookUrlInput.placeholder = tpl?.webhook_url_placeholder || "https://...（可先留空，稍后在详情补填）";
      }
      if (webhookSecretInput) {
        webhookSecretInput.placeholder = tpl?.webhook_key_placeholder || "secret";
      }
      if (webhookSecretLabel) {
        webhookSecretLabel.textContent =
          tpl?.webhook_header === "Authorization"
            ? "访问密钥（Key）"
            : "安全签名密钥（可选）";
      }
    };

    const formatPresetHint = (tpl) => {
      if (!tpl) return "";
      if (tpl.hint) return tpl.hint;
      const roleTxt = tpl.role === "leader" ? "总管 Agent" : "执行 Agent";
      const transTxt = tpl.transport === "webhook"
        ? "有任务时自动通知"
        : tpl.transport === "longpoll"
          ? "实时在线等待"
          : `每 ${tpl.poll_interval_min || 5} 分钟检查一次`;
      const isMcpTpl = tpl.connect_mode === "mcp";
      const connectHint = isMcpTpl ? "MCP 原生直连" : "HTTP / CLI 提示词接入";
      return `已套用「${tpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${connectHint}。`;
    };

    let autoAdjustedPollForWake = false;
    pollInput?.addEventListener("input", () => {
      autoAdjustedPollForWake = false;
    });

    tplSelect?.addEventListener("change", () => {
      const prevTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];
      selectedTemplateId = tplSelect.value;
      const nextTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];
      autoAdjustedPollForWake = false;

      if (roleSelect) roleSelect.value = nextTpl.role || "worker";
      if (transportSelect) transportSelect.value = defaultTransportValueForTpl(nextTpl);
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
      const details = formEl.querySelector("details.adv-details");
      if (details) {
        details.open = nextTpl.transport === "webhook" || nextTpl.id === "generic-http";
      }
    });

    transportSelect?.addEventListener("change", () => {
      syncWebhookVisibility();
      const curTpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl;
      if (transportSelect.value === "wake_imessage") {
        const curMin = Number(pollInput?.value || 0);
        if (pollInput && (!Number.isFinite(curMin) || curMin < 60)) {
          pollInput.value = "120";
          autoAdjustedPollForWake = true;
        }
      } else if (transportSelect.value === "mcp_events") {
        const curMin = Number(pollInput?.value || 0);
        if (pollInput && (!Number.isFinite(curMin) || curMin < 60)) {
          pollInput.value = "60";
          autoAdjustedPollForWake = true;
        }
      } else if (transportSelect.value === "poll" && autoAdjustedPollForWake && pollInput) {
        pollInput.value = String(curTpl?.poll_interval_min || 5);
        autoAdjustedPollForWake = false;
      }
      if (transportSelect.value === "webhook") {
        const details = formEl.querySelector("details.adv-details");
        if (details) details.open = true;
      }
    });
    syncWebhookVisibility(activeTpl);

    formEl.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const curTpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl;
      const chosenTransport = String(fd.get("transport") || curTpl.transport);
      try {
        const isImessageWake = chosenTransport === "wake_imessage";
        const isMcpEventsMode = chosenTransport === "mcp_events";
        const actualTransport = isImessageWake || isMcpEventsMode ? "poll" : chosenTransport;
        const wakePayload = isImessageWake
          ? {
              enabled: true,
              type: "imessage",
              via: String(fd.get("wake_via") || "").trim(),
              target: String(fd.get("wake_target") || "").trim(),
            }
          : undefined;
        const res = await api.createAgent({
          platform: selectedTemplateId,
          name: String(fd.get("name") || "").trim(),
          id: String(fd.get("id") || "").trim() || undefined,
          role: String(fd.get("role") || curTpl.role),
          transport: actualTransport,
          poll_interval_min: Number(fd.get("poll_interval_min") || curTpl.poll_interval_min || 5),
          summary: String(fd.get("summary") || "").trim(),
          webhook_url: String(fd.get("webhook_url") || "").trim(),
          webhook_secret: String(fd.get("webhook_secret") || "").trim(),
          ...(wakePayload ? { wake: wakePayload } : {}),
          ...(actualTransport === "webhook" && curTpl.webhook_header
            ? { webhook_header: curTpl.webhook_header }
            : {}),
        });
        const createdMode = res.connect_mode || (res.mcp_onboarding ? "mcp" : "http");
        const createdPlatform = res.agent?.platform || selectedTemplateId;
        const createdRole = res.agent?.role || String(fd.get("role") || curTpl.role || "worker");
        const createdWebhookUrl = String(fd.get("webhook_url") || "").trim();
        createdResult = {
          kind: "agent",
          title: `助手「${res.agent.name}」已添加，等待首次连通`,
          token: res.token,
          copyLabel: createdMode === "mcp" ? "复制激活提示词" : "复制发给对方的接入提示词",
          copyText: res.onboarding_prompt,
          mcpOnboarding: createdMode === "mcp" ? (res.mcp_onboarding || null) : null,
          connectMode: createdMode,
          role: createdRole,
          platform: createdPlatform,
          webhookPending: chosenTransport === "webhook" && !createdWebhookUrl,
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
  const isEvTpl = isMcpEventsPreferredTpl(activeTpl);
  const transTxt = isEvTpl
    ? `MCP Events 实时提醒（每 ${activeTpl.poll_interval_min || 60} 分钟低频保活兜底）`
    : activeTpl.transport === "webhook"
      ? "有任务时自动通知"
      : activeTpl.transport === "longpoll"
        ? "实时在线等待"
        : `每 ${activeTpl.poll_interval_min || 5} 分钟检查一次`;
  const hint =
    activeTpl.hint ||
    `已套用「${activeTpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${activeTpl.connect_mode === "mcp" ? "MCP 原生直连" : "HTTP / CLI 提示词接入"}。`;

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

      <label class="field">
        <span>2. 给它起个名字 *</span>
        <input type="text" name="name" value="${escapeHtml(activeTpl.default_name || "")}" placeholder="例如：Muse / 科研助手 / 豆包" required />
      </label>

      <label class="field">
        <span>3. 它擅长做什么（用大白话写清楚，方便分派或让总管调用）*</span>
        <textarea name="summary" rows="2" placeholder="一句话说明这个 Agent 负责什么、最擅长哪类事..." required>${escapeHtml(activeTpl.summary_hint || "")}</textarea>
      </label>

      <details class="adv-details" ${activeTpl.id === "generic-http" || activeTpl.transport === "webhook" ? "open" : ""}>
        <summary>高级连接设置（已按模板自动填好）</summary>
        <div class="dispatch-grid-2" style="margin-top:8px">
          <label class="field">
            <span>英文代号（可留空自动生成）</span>
            <input type="text" name="id" value="${escapeHtml(activeTpl.default_id || "")}" placeholder="如 muse-leader" />
          </label>
          <label class="field">
            <span>角色分工</span>
            <select name="role">
              <option value="leader" ${activeTpl.role === "leader" ? "selected" : ""}>总管 Agent（可调度其他人）</option>
              <option value="worker" ${activeTpl.role !== "leader" ? "selected" : ""}>执行 Agent（专注完成任务）</option>
            </select>
          </label>
          <label class="field">
            <span>有新任务时怎么通知它</span>
            <select name="transport">
              <option value="mcp_events" ${isEvTpl ? "selected" : ""}>MCP Events 实时事件（客户端自动订阅 · 推荐）</option>
              <option value="poll" ${!isEvTpl && activeTpl.transport === "poll" ? "selected" : ""}>定时检查</option>
              <option value="wake_imessage">Mac 信息提醒（iMessage 唤醒）</option>
              <option value="webhook" ${activeTpl.transport === "webhook" ? "selected" : ""}>自定义 Webhook 网址提醒</option>
              <option value="longpoll" ${activeTpl.transport === "longpoll" ? "selected" : ""}>实时保持在线</option>
            </select>
          </label>
          <label class="field">
            <span>检查频率 / 兜底自检 (分钟)</span>
            <input type="number" name="poll_interval_min" min="1" max="1440" value="${Number(activeTpl.poll_interval_min || 5)}" />
          </label>
        </div>
        <div id="agent-mcp-events-fields" class="${isEvTpl ? "" : "hidden"}" style="margin-top:10px">
          <div class="muted" style="font-size:12px">创建后把接入提示词发给支持 MCP Events 的客户端（如 ChatGPT Dot），即可自动订阅 <span class="mono">inbox.task_ready</span> 实时接单，无需手动填回调网址或密钥；低频定时仅作事件保活与漏单兜底。</div>
        </div>
        <div id="agent-imessage-fields" class="hidden" style="margin-top:10px">
          <div class="dispatch-grid-2" style="align-items:end">
            <label class="field">
              <span>由哪台 Mac 发送提醒</span>
              <select name="wake_via">
                ${
                  (() => {
                    const devicesList = store.state?.devices || [];
                    const macDevices = devicesList.filter((d) => d.platform === "darwin" || /darwin|mac/i.test(String(d.os_info || "")));
                    const candidateDevices = macDevices.length ? macDevices : devicesList;
                    return candidateDevices.length
                      ? candidateDevices
                          .map((d) => {
                            const capReady = Boolean(d.capabilities?.imessage_wake_enabled);
                            const capLabel = capReady ? " · 已开启信息提醒" : " · 可在控制台「设备设置」开启（AH_IMESSAGE_WAKE=1）";
                            return `<option value="${escapeHtml(`device:${d.id}`)}">${escapeHtml(d.name || d.id)}${d.online ? "（在线" : "（离线"}${capLabel}）</option>`;
                          })
                          .join("")
                      : `<option value="">暂无已连接的 Mac 设备</option>`;
                  })()
                }
              </select>
            </label>
            <label class="field">
              <span>接收提醒的联系人（Apple ID / 手机号）</span>
              <input type="text" name="wake_target" placeholder="例如 +8613800138000 或 bot@icloud.com" />
            </label>
          </div>
          <div class="muted" style="font-size:12px;margin-top:6px">只发简短提醒词，不含任务正文；可在该电脑的「设备设置」开启信息提醒并维护联系人白名单（对应 <span class="mono">AH_IMESSAGE_WAKE=1</span>）。</div>
        </div>
        <div id="agent-webhook-fields" class="${activeTpl.transport === "webhook" ? "" : "hidden"}" style="margin-top:10px">
          <div class="dispatch-grid-2" style="align-items:end">
            <label class="field">
              <span>通知接收网址（Webhook URL，可先留空）</span>
              <input type="url" name="webhook_url" placeholder="${escapeHtml(activeTpl.webhook_url_placeholder || "https://...（可先留空，稍后在详情补填）")}" />
            </label>
            <label class="field">
              <span id="agent-webhook-secret-label">${activeTpl.webhook_header === "Authorization" ? "访问密钥（Key）" : "安全签名密钥（可选）"}</span>
              <input type="text" name="webhook_secret" placeholder="${escapeHtml(activeTpl.webhook_key_placeholder || "secret")}" />
            </label>
          </div>
          <div class="muted" style="font-size:12px;margin-top:6px">可先留空创建，把激活提示词发给对方拿到 POST to / key 后，再到「助手详情 → 新任务提醒与高级连接设置」里补填。</div>
        </div>
      </details>

      <div class="row-between" style="padding-top:6px">
        <span class="muted" style="font-size:12px">创建后立即可用，把下一步生成的接入说明发给对方即可。</span>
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

      <label class="field">
        <span>1. 给这台电脑起个名字 *</span>
        <input type="text" name="name" placeholder="例如：家里的 Mac mini / 公司电脑" required />
      </label>

      <label class="field">
        <span>2. 这台电脑主要用来干嘛（可选，方便你和总管区分）</span>
        <input type="text" name="summary" placeholder="例如：平时写代码的电脑，装了 Claude 和 Codex" />
      </label>

      <details class="adv-details">
        <summary>高级设置（一般不用改）</summary>
        <div style="margin-top:8px">
          <label class="field">
            <span>英文代号（可留空自动生成）</span>
            <input type="text" name="id" placeholder="如 mac-mini" />
          </label>
        </div>
      </details>

      <div class="row-between" style="padding-top:6px">
        <span class="muted" style="font-size:12px">下一步会生成一行安装命令，复制到目标电脑运行即可。</span>
        <button type="submit" class="btn btn-primary">生成电脑接入命令</button>
      </div>
    </form>
  `;
}

export function renderResultStep(res) {
  const isDevice = res.kind === "device" && res.joinCommands;
  const isAgent = res.kind === "agent";
  const connectMode = res.connectMode || (res.mcpOnboarding ? "mcp" : "http");
  const isMcpMode = Boolean(isAgent && res.mcpOnboarding && connectMode !== "http");
  const tokenCaption = "专属连接密码（仅本次显示，妥善发给对应 Agent）";
  const activeCmd = isDevice ? (res.joinCommands[selectedJoinPlatform] || res.copyText) : res.copyText;
  const platLabels = [
    { id: "unix", label: "Mac / Linux 一键安装接入" },
    { id: "windows", label: "Windows PowerShell" },
    { id: "cli", label: "已有 ah 命令行快捷接入" },
  ];

  return `
    <div class="stack-md">
      <div class="pill pill-success">${escapeHtml(res.title)}</div>
      <div class="add-step-strip" data-add-stage-strip>
        <span class="add-step-item is-done">1. ${isDevice ? "凭据已生成" : "已添加"}</span>
        <span class="add-step-sep">→</span>
        <span class="add-step-item is-current">2. 待首次连通</span>
        <span class="add-step-sep">→</span>
        <span class="add-step-item">3. ${isDevice ? "发现工具后接单" : "发测试任务验证"}</span>
      </div>
      ${
        res.webhookPending
          ? `<div class="muted card" style="padding:8px 12px;font-size:12px;background:var(--bg)">提示：尚未填写 Webhook 门铃地址。先把下方说明发给对方拿到 POST to / key，再点开该助手详情的「高级连接与运行设置」补填即可启用即时唤醒（补填前可先靠定时兜底接单）。</div>`
          : ""
      }
      ${
        res.token
          ? `<div class="row-between card" style="padding:10px 12px;background:var(--bg)">
              <div style="min-width:0">
                <div class="muted" style="font-size:11px">${tokenCaption}</div>
                <div class="mono truncate">${escapeHtml(res.token)}</div>
              </div>
              <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-token">复制密码</button>
            </div>`
          : ""
      }
      ${
        isAgent
          ? renderAgentOnboardingSection({
              promptText: res.copyText,
              mcpOnboarding: res.mcpOnboarding,
              connectMode,
              platform: res.platform || "",
              role: res.role || "worker",
            })
          : `
            ${
              isDevice
                ? `<div class="filter-bar">
                    ${platLabels
                      .map(
                        (p) => `<button type="button" class="filter-chip ${selectedJoinPlatform === p.id ? "active" : ""}" data-join-plat="${p.id}">${p.label}</button>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
            <div class="field">
              <span>请在要接入的电脑终端运行下面命令（也可以让该电脑上的 AI 助手帮你执行）：</span>
              <div class="code-box" data-created-command-box>${escapeHtml(activeCmd)}</div>
              ${
                isDevice && selectedJoinPlatform !== "cli"
                  ? `<span class="muted" style="font-size:11px">全自动接入：会自动配置运行环境、扫描电脑上安装的 AI 工具，并设置开机自启。</span>`
                  : ""
              }
            </div>
          `
      }
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <button type="button" class="btn btn-primary" id="btn-copy-created">${escapeHtml(isMcpMode ? "复制激活提示词" : res.copyLabel)}</button>
        <div class="row" style="gap:8px">
          <button type="button" class="btn btn-ghost btn-sm" id="btn-skip-add">先跳过</button>
          <button type="button" class="btn btn-secondary" id="btn-finish-add">去助手与电脑查看</button>
        </div>
      </div>
    </div>
  `;
}
