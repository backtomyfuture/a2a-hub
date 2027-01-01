import { api } from "../api.js";
import {
  bindInlinePairVerifyBox,
  buildDevicePairCommands,
  renderInlinePairVerifyBox,
  resolveHubUrlForOnboarding,
} from "../device-pair.js";
import { isEn, tr } from "../i18n.js";
import { getDevicePairingCapability, registerUiModule, setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, showToast } from "../utils.js";
import { bindAgentOnboardingEvents, renderAgentOnboardingSection } from "./onboarding-box.js";

const MCP_EVENTS_TEMPLATE_IDS = new Set(["chatgpt-dot"]);
const isMcpEventsPreferredTpl = (tpl) => MCP_EVENTS_TEMPLATE_IDS.has(String(tpl?.id || ""));

let modalTab = "agent";
let selectedTemplateId = "generic";
let selectedJoinPlatform = "unix";
let selectedPairPlatform = "unix";
let pairDeviceId = "";
let pairDeviceName = "";
let createdResult = null;

export function resetAddModalState(defaultTab = "agent") {
  modalTab = defaultTab;
  selectedTemplateId = "generic";
  selectedJoinPlatform = "unix";
  selectedPairPlatform = "unix";
  pairDeviceId = "";
  pairDeviceName = "";
  createdResult = null;
}

function webhookHelp(tpl) {
  return tpl?.id === "doubao"
    ? tr(
        "① 新建飞书多维表格，添加「接收 Webhook」自动化。② 添加「发送 HTTP 请求」动作，向指定群发送固定提醒，启用自动化。③ 这里填自动化的接收网址，签名密钥可留空。④ 让豆包订阅该群的新消息，再测试门铃。",
        "1. Create a Feishu Base automation triggered by an incoming webhook. 2. Add a Send HTTP Request action to post a fixed alert to a designated group and enable it. 3. Paste the automation’s incoming URL here. Signing secret is optional. 4. Have Doubao subscribe to new group messages, then test the bell."
      )
    : tr(
        "可先留空创建，把激活提示词发给对方拿到 POST to / key 后，再到「助手详情 → 新任务提醒与高级连接设置」里补填。",
        "You can leave this blank first. After sending the activation prompt to get the POST URL / key, fill it in under Agent Details → New Task Alerts & Advanced Connection."
      );
}

function getFallbackTemplates() {
  return [
    {
      id: "generic",
      name: tr("通用（MCP 助手 · 推荐）", "Generic (MCP Agent · Recommended)"),
      default_name: "",
      default_id: "",
      role: "worker",
      transport: "poll",
      poll_interval_min: 5,
      connect_mode: "mcp",
      mcp_auth_style: "oauth",
      badge: tr("MCP · 推荐", "MCP · Recommended"),
      summary_hint: "",
    },
    {
      id: "muse",
      name: tr("Muse（临时云 VM）", "Muse (Ephemeral Cloud VM)"),
      default_name: "Muse",
      default_id: "muse",
      role: "leader",
      transport: "longpoll",
      poll_interval_min: 2,
      connect_mode: "http",
      badge: tr("Leader · VM 自愈保活", "Leader · Self-healing VM"),
      summary_hint: tr(
        "云端主调度 Agent，负责拆解目标并编排本机与云端 Worker 协同完成",
        "Cloud lead agent that breaks down goals and coordinates local and cloud workers"
      ),
    },
    {
      id: "generic-http",
      name: tr("通用 HTTP / Webhook（不支持 MCP 时用）", "Generic HTTP / Webhook (when MCP is unavailable)"),
      default_name: "",
      default_id: "",
      role: "worker",
      transport: "poll",
      poll_interval_min: 5,
      connect_mode: "http",
      badge: tr("HTTP · 兜底", "HTTP · Fallback"),
      summary_hint: "",
    },
  ];
}

export function renderAddModal(root, refreshFn) {
  if (!store.showAddModal) {
    root.innerHTML = "";
    return;
  }

  const templates = store.templates?.length ? store.templates : getFallbackTemplates();
  const activeTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];
  const pairingCap = getDevicePairingCapability(store.session);

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-card">
        <div class="row-between" style="margin-bottom:14px">
          <h2 style="margin:0;font-size:18px">${tr("添加新 Agent 或电脑", "Add Agent or Device")}</h2>
          <button class="btn btn-ghost btn-sm" id="add-modal-close">${tr("关闭", "Close")}</button>
        </div>

        <div class="filter-bar" style="margin-bottom:16px">
          <button class="filter-chip ${modalTab === "agent" ? "active" : ""}" data-add-tab="agent">
            ${tr("接入独立 Agent（云端助手 / 机器人）", "Connect Standalone Agent (Cloud / Bot)")}
          </button>
          <button class="filter-chip ${modalTab === "device" ? "active" : ""}" data-add-tab="device">
            ${
              pairingCap.enabled
                ? tr("连接一台电脑（短码安全配对）", "Connect a Computer (Short-Code Pairing)")
                : tr("连接一台电脑（自动发现本机 AI 工具）", "Connect a Computer (Auto-discover Local AI Tools)")
            }
          </button>
        </div>

        ${
          createdResult
            ? renderResultStep(createdResult)
            : modalTab === "agent"
              ? renderAgentForm(templates, activeTpl)
              : renderDeviceTab(pairingCap)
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
      copyText(textToCopy, tr("已复制到剪贴板", "Copied to clipboard"));
    });
    root.querySelector("#btn-copy-token")?.addEventListener("click", () => {
      copyText(createdResult.token, tr("Token 已复制", "Token copied"));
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
    let idManuallyEdited = false;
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

    const mcpEventsHintEl = formEl.querySelector("#agent-mcp-events-hint");
    const syncMcpEventsHint = () => {
      if (!mcpEventsHintEl) return;
      const isLeaderRole = roleSelect?.value === "leader";
      mcpEventsHintEl.innerHTML = isLeaderRole
        ? isEn()
          ? 'After creation, send the onboarding prompt to an MCP Events client (such as ChatGPT Dot) to auto-subscribe to <span class="mono">inbox.task_ready</span> and <span class="mono">leader.updates_ready</span>—no manual callback URL or secret needed. Infrequent polling acts only as a safety fallback.'
          : '创建后把接入提示词发给支持 MCP Events 的客户端（如 ChatGPT Dot），即可自动订阅 <span class="mono">inbox.task_ready</span> 与 <span class="mono">leader.updates_ready</span> 实时接单并收子任务回执，无需手动填回调网址或密钥；低频定时仅作事件保活与漏单兜底。'
        : isEn()
          ? 'After creation, send the onboarding prompt to an MCP Events client (such as ChatGPT Dot) to auto-subscribe to <span class="mono">inbox.task_ready</span>—no manual callback URL or secret needed. Infrequent polling acts only as a safety fallback.'
          : '创建后把接入提示词发给支持 MCP Events 的客户端（如 ChatGPT Dot），即可自动订阅 <span class="mono">inbox.task_ready</span> 实时接单，无需手动填回调网址或密钥；低频定时仅作事件保活与漏单兜底。';
    };

    const syncWebhookVisibility = (tpl = templates.find((t) => t.id === selectedTemplateId) || activeTpl) => {
      const groupOnly = tpl?.id === "doubao";
      const pickle = tpl?.id === "pickle" && !tpl.custom;
      if (roleSelect) roleSelect.disabled = pickle;
      for (const field of [transportSelect, pollInput]) {
        if (!field) continue;
        field.disabled = groupOnly || pickle;
        field.closest("label")?.classList.toggle("hidden", groupOnly);
      }
      const isWh = transportSelect?.value === "webhook";
      const isIm = transportSelect?.value === "wake_imessage";
      const isEv = transportSelect?.value === "mcp_events";
      if (webhookBox) webhookBox.classList.toggle("hidden", !isWh);
      if (imessageBox) imessageBox.classList.toggle("hidden", !isIm);
      if (mcpEventsBox) mcpEventsBox.classList.toggle("hidden", !isEv);
      syncMcpEventsHint();
      if (webhookUrlInput) {
        // 允许先留空创建拿提示词（例如 Grok Bot 需先用提示词建 routine 再回填 POST to），服务端已支持空 URL。
        webhookUrlInput.required = groupOnly;
        const label = formEl.querySelector("#agent-webhook-url-label");
        if (label) label.textContent = groupOnly
          ? tr("飞书多维表格接收网址（必填）", "Feishu Base webhook URL (required)")
          : tr("通知接收网址（Webhook URL，可先留空）", "Webhook URL (optional for now)");
        webhookUrlInput.placeholder =
          tpl?.webhook_url_placeholder ||
          tr("https://...（可先留空，稍后在详情补填）", "https://... (optional for now; can fill in later)");
      }
      if (webhookSecretInput) {
        webhookSecretInput.placeholder = tpl?.webhook_key_placeholder || "secret";
      }
      if (webhookSecretLabel) {
        webhookSecretLabel.textContent =
          tpl?.webhook_header === "Authorization"
            ? tr("访问密钥（Key）", "Access Key")
            : tr("安全签名密钥（可选）", "Signing Secret (optional)");
      }
      const webhookHelpEl = formEl.querySelector("#agent-webhook-help");
      if (webhookHelpEl) {
        webhookHelpEl.textContent = webhookHelp(tpl);
      }
    };

    const formatPresetHint = (tpl) => {
      if (!tpl) return "";
      if (tpl.hint) return tpl.hint;
      const roleTxt = tpl.role === "leader" ? tr("总管 Agent", "Leader Agent") : tr("执行 Agent", "Worker Agent");
      const transTxt = tpl.transport === "webhook"
        ? tr("有任务时自动通知", "Auto-notify on new tasks")
        : tpl.transport === "longpoll"
          ? tr("实时在线等待", "Live long-poll")
          : isEn()
            ? `Checks every ${tpl.poll_interval_min || 5} min`
            : `每 ${tpl.poll_interval_min || 5} 分钟检查一次`;
      const isMcpTpl = tpl.connect_mode === "mcp";
      const connectHint = isMcpTpl ? tr("MCP 原生直连", "Native MCP") : tr("HTTP / CLI 提示词接入", "HTTP / CLI Prompt");
      return isEn()
        ? `Preset applied for "${tpl.name}": ${roleTxt} · ${transTxt} · ${connectHint}.`
        : `已套用「${tpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${connectHint}。`;
    };

    let autoAdjustedPollForWake = false;
    pollInput?.addEventListener("input", () => {
      autoAdjustedPollForWake = false;
    });
    idInput?.addEventListener("input", () => {
      // 用户手动修改过代号才按手输处理（冲突返回 409）；清空后恢复为空 ID 自动生成。
      idManuallyEdited = Boolean(idInput.value.trim());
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
      if (idInput && !idManuallyEdited) {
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
    roleSelect?.addEventListener("change", () => {
      syncMcpEventsHint();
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
        const rawAgentId = String(fd.get("id") || "").trim();
        const isDefaultAgentId = Boolean(rawAgentId && !idManuallyEdited);
        const res = await api.createAgent({
          platform: selectedTemplateId,
          name: String(fd.get("name") || "").trim(),
          id: rawAgentId || undefined,
          ...(isDefaultAgentId ? { id_is_default: true } : {}),
          role: String(fd.get("role") || curTpl.role),
          transport: actualTransport,
          ...(curTpl.id === "doubao" ? {} : { poll_interval_min: Number(fd.get("poll_interval_min") || curTpl.poll_interval_min || 5) }),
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
          title: isEn()
            ? `Agent "${res.agent.name}" added — awaiting first connection`
            : `助手「${res.agent.name}」已添加，等待首次连通`,
          token: res.token,
          copyLabel:
            createdMode === "mcp"
              ? tr("复制激活提示词", "Copy Activation Prompt")
              : tr("复制发给对方的接入提示词", "Copy Onboarding Prompt"),
          copyText: res.onboarding_prompt,
          mcpOnboarding: createdMode === "mcp" ? (res.mcp_onboarding || null) : null,
          connectMode: createdMode,
          role: createdRole,
          platform: createdPlatform,
          webhookPending: chosenTransport === "webhook" && !createdWebhookUrl,
        };
        showToast(tr("Agent 创建成功", "Agent created"));
        await refreshFn();
        renderAddModal(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  if (modalTab === "device" && pairingCap.enabled) {
    const hubUrl = resolveHubUrlForOnboarding(store.state);
    const existingDevices = Array.isArray(store.state?.devices) ? store.state.devices : [];
    const syncPairPreviewDom = () => {
      const cmds = buildDevicePairCommands({
        hubUrl,
        deviceId: pairDeviceId,
        deviceName: pairDeviceName,
        existingDevices,
      });
      const cmdBox = root.querySelector("#pair-device-cmd-box");
      if (cmdBox) cmdBox.textContent = cmds[selectedPairPlatform] || cmds.unix;
      const uiCmdEl = root.querySelector("#pair-device-ui-cmd");
      if (uiCmdEl) {
        uiCmdEl.textContent = selectedPairPlatform === "windows" ? cmds.winUiCommand : cmds.unixUiCommand;
      }
      const verCmdEl = root.querySelector("#pair-version-check-cmd");
      if (verCmdEl) {
        verCmdEl.textContent = selectedPairPlatform === "windows" ? cmds.winVersionCheck : cmds.unixVersionCheck;
      }
      return cmds;
    };

    root.querySelectorAll("[data-pair-plat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedPairPlatform = btn.getAttribute("data-pair-plat") || "unix";
        renderAddModal(root, refreshFn);
      });
    });

    root.querySelector("#pair-device-id")?.addEventListener("input", (e) => {
      pairDeviceId = String(e.target?.value || "");
      syncPairPreviewDom();
    });
    root.querySelector("#pair-device-name")?.addEventListener("input", (e) => {
      pairDeviceName = String(e.target?.value || "");
      syncPairPreviewDom();
    });

    root.querySelector("#btn-copy-pair-cmd")?.addEventListener("click", () => {
      const cmds = buildDevicePairCommands({
        hubUrl,
        deviceId: pairDeviceId,
        deviceName: pairDeviceName,
        existingDevices,
      });
      void copyText(
        cmds[selectedPairPlatform] || cmds.unix,
        selectedPairPlatform === "assistant"
          ? tr("已复制给本机助手的配对说明", "Copied pairing guide for local assistant")
          : tr("已复制电脑配对命令", "Copied device pairing command")
      );
    });

    root.querySelector("#btn-copy-pair-version-check")?.addEventListener("click", () => {
      const cmds = buildDevicePairCommands({
        hubUrl,
        deviceId: pairDeviceId,
        deviceName: pairDeviceName,
        existingDevices,
      });
      const verCmd = selectedPairPlatform === "windows" ? cmds.winVersionCheck : cmds.unixVersionCheck;
      void copyText(verCmd, tr("已复制版本检查命令", "Copied version check command"));
    });

    root.querySelector("#btn-copy-pair-ui-cmd")?.addEventListener("click", () => {
      const cmds = buildDevicePairCommands({
        hubUrl,
        deviceId: pairDeviceId,
        deviceName: pairDeviceName,
        existingDevices,
      });
      const uiCmd = selectedPairPlatform === "windows" ? cmds.winUiCommand : cmds.unixUiCommand;
      void copyText(uiCmd, tr("已复制本机授权命令", "Copied local authorization command"));
    });

    bindInlinePairVerifyBox(root, {
      prefix: "add-device-pair",
      hubUrl,
      onConfirmed: async () => {
        await refreshFn?.();
      },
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
        title: isEn()
          ? `Credentials created for device "${res.device.name}"`
          : `设备「${res.device.name}」凭据已生成`,
        token: res.token,
        copyLabel: tr("复制一行安装挂载命令", "Copy One-Line Install Command"),
        copyText: joinCommands[selectedJoinPlatform] || res.join_command,
        joinCommands,
      };
      showToast(
        tr(
          "设备已创建，请在目标电脑运行命令完成安装并挂载",
          "Device created. Run the command on the target computer to install and connect."
        )
      );
      await refreshFn();
      renderAddModal(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

function renderAgentForm(templates, activeTpl) {
  const roleTxt = activeTpl.role === "leader" ? tr("总管 Agent", "Leader Agent") : tr("执行 Agent", "Worker Agent");
  const isEvTpl = isMcpEventsPreferredTpl(activeTpl);
  const transTxt = isEvTpl
    ? isEn()
      ? `MCP Events live alerts (fallback check every ${activeTpl.poll_interval_min || 60} min)`
      : `MCP Events 实时提醒（每 ${activeTpl.poll_interval_min || 60} 分钟低频保活兜底）`
    : activeTpl.transport === "webhook"
      ? tr("有任务时自动通知", "Auto-notify on new tasks")
      : activeTpl.transport === "longpoll"
        ? tr("实时在线等待", "Live long-poll")
        : isEn()
          ? `Checks every ${activeTpl.poll_interval_min || 5} min`
          : `每 ${activeTpl.poll_interval_min || 5} 分钟检查一次`;
  const connectHint =
    activeTpl.connect_mode === "mcp" ? tr("MCP 原生直连", "Native MCP") : tr("HTTP / CLI 提示词接入", "HTTP / CLI Prompt");
  const hint =
    activeTpl.hint ||
    (isEn()
      ? `Preset applied for "${activeTpl.name}": ${roleTxt} · ${transTxt} · ${connectHint}.`
      : `已套用「${activeTpl.name}」推荐设置：${roleTxt} · ${transTxt} · ${connectHint}。`);

  return `
    <form id="form-create-agent" class="stack-md">
      <label class="field">
        <span>${tr("1. 选择平台模板（选好后会自动填好推荐配置）", "1. Choose a platform template (auto-fills recommended settings)")}</span>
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
        <span>${tr("2. 给它起个名字 *", "2. Name this agent *")}</span>
        <input type="text" name="name" value="${escapeHtml(activeTpl.default_name || "")}" placeholder="${escapeHtml(tr("例如：Muse / 科研助手 / 豆包", "e.g. Muse / Research Assistant / Doubao"))}" required />
      </label>

      <label class="field">
        <span>${tr("3. 它擅长做什么（用大白话写清楚，方便分派或让总管调用）*", "3. What is it good at? (plain description helps routing) *")}</span>
        <textarea name="summary" rows="2" placeholder="${escapeHtml(tr("一句话说明这个 Agent 负责什么、最擅长哪类事...", "Briefly describe what this agent handles and excels at..."))}" required>${escapeHtml(activeTpl.summary_hint || "")}</textarea>
      </label>

      <details class="adv-details" ${activeTpl.id === "generic-http" || activeTpl.transport === "webhook" ? "open" : ""}>
        <summary>${tr("高级连接设置（已按模板自动填好）", "Advanced connection settings (auto-filled from template)")}</summary>
        <div class="dispatch-grid-2" style="margin-top:8px">
          <label class="field">
            <span>${tr("英文代号（可留空自动生成）", "ID slug (leave blank to auto-generate)")}</span>
            <input type="text" name="id" value="${escapeHtml(activeTpl.default_id || "")}" placeholder="${escapeHtml(tr("如 muse-leader", "e.g. muse-leader"))}" />
          </label>
          <label class="field">
            <span>${tr("角色分工", "Role")}</span>
            <select name="role">
              <option value="leader" ${activeTpl.role === "leader" ? "selected" : ""}>${tr("总管 Agent（可调度其他人）", "Leader Agent (can coordinate others)")}</option>
              <option value="worker" ${activeTpl.role !== "leader" ? "selected" : ""}>${tr("执行 Agent（专注完成任务）", "Worker Agent (executes assigned tasks)")}</option>
            </select>
          </label>
          <label class="field ${activeTpl.id === "doubao" ? "hidden" : ""}">
            <span>${tr("有新任务时怎么通知它", "How to notify it of new tasks")}</span>
            <select name="transport">
              <option value="mcp_events" ${isEvTpl ? "selected" : ""}>${tr("MCP Events 实时事件（客户端自动订阅 · 推荐）", "MCP Events (client auto-subscribes · Recommended)")}</option>
              <option value="poll" ${!isEvTpl && activeTpl.transport === "poll" ? "selected" : ""}>${tr("定时检查", "Scheduled polling")}</option>
              <option value="wake_imessage">${tr("Mac 信息提醒（iMessage 唤醒）", "Mac iMessage wake alert")}</option>
              <option value="webhook" ${activeTpl.transport === "webhook" ? "selected" : ""}>${tr("自定义 Webhook 网址提醒", "Custom Webhook URL alert")}</option>
              <option value="longpoll" ${activeTpl.transport === "longpoll" ? "selected" : ""}>${tr("实时保持在线", "Stay connected (long-poll)")}</option>
            </select>
          </label>
          <label class="field ${activeTpl.id === "doubao" ? "hidden" : ""}">
            <span>${tr("检查频率 / 兜底自检 (分钟)", "Check / fallback interval (min)")}</span>
            <input type="number" name="poll_interval_min" min="1" max="1440" value="${Number(activeTpl.poll_interval_min || 5)}" />
          </label>
        </div>
        <div id="agent-mcp-events-fields" class="${isEvTpl ? "" : "hidden"}" style="margin-top:10px">
          <div id="agent-mcp-events-hint" class="muted" style="font-size:12px">${
            activeTpl.role === "leader"
              ? isEn()
                ? 'After creation, send the onboarding prompt to an MCP Events client (such as ChatGPT Dot) to auto-subscribe to <span class="mono">inbox.task_ready</span> and <span class="mono">leader.updates_ready</span>—no manual callback URL or secret needed. Infrequent polling acts only as a safety fallback.'
                : '创建后把接入提示词发给支持 MCP Events 的客户端（如 ChatGPT Dot），即可自动订阅 <span class="mono">inbox.task_ready</span> 与 <span class="mono">leader.updates_ready</span> 实时接单并收子任务回执，无需手动填回调网址或密钥；低频定时仅作事件保活与漏单兜底。'
              : isEn()
                ? 'After creation, send the onboarding prompt to an MCP Events client (such as ChatGPT Dot) to auto-subscribe to <span class="mono">inbox.task_ready</span>—no manual callback URL or secret needed. Infrequent polling acts only as a safety fallback.'
                : '创建后把接入提示词发给支持 MCP Events 的客户端（如 ChatGPT Dot），即可自动订阅 <span class="mono">inbox.task_ready</span> 实时接单，无需手动填回调网址或密钥；低频定时仅作事件保活与漏单兜底。'
          }</div>
        </div>
        <div id="agent-imessage-fields" class="hidden" style="margin-top:10px">
          <div class="dispatch-grid-2" style="align-items:end">
            <label class="field">
              <span>${tr("由哪台 Mac 发送提醒", "Send alert from which Mac")}</span>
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
                            const capLabel = capReady
                              ? tr(" · 已开启信息提醒", " · iMessage wake enabled")
                              : tr(" · 可在控制台「设备设置」开启（AH_IMESSAGE_WAKE=1）", " · Enable in Device Settings (AH_IMESSAGE_WAKE=1)");
                            const statusText = isEn()
                              ? `${d.online ? " (Online" : " (Offline"}${capLabel})`
                              : `${d.online ? "（在线" : "（离线"}${capLabel}）`;
                            return `<option value="${escapeHtml(`device:${d.id}`)}">${escapeHtml(d.name || d.id)}${statusText}</option>`;
                          })
                          .join("")
                      : `<option value="">${tr("暂无已连接的 Mac 设备", "No connected Mac devices")}</option>`;
                  })()
                }
              </select>
            </label>
            <label class="field">
              <span>${tr("接收提醒的联系人（Apple ID / 手机号）", "Recipient contact (Apple ID / phone)")}</span>
              <input type="text" name="wake_target" placeholder="${escapeHtml(tr("例如 +8613800138000 或 bot@icloud.com", "e.g. +14155550100 or bot@icloud.com"))}" />
            </label>
          </div>
          <div class="muted" style="font-size:12px;margin-top:6px">${
            isEn()
              ? 'Sends only a short wake ping without task content. Enable iMessage wake and manage the allowed contacts in that computer\'s Device Settings (<span class="mono">AH_IMESSAGE_WAKE=1</span>).'
              : '只发简短提醒词，不含任务正文；可在该电脑的「设备设置」开启信息提醒并维护联系人白名单（对应 <span class="mono">AH_IMESSAGE_WAKE=1</span>）。'
          }</div>
        </div>
        <div id="agent-webhook-fields" class="${activeTpl.transport === "webhook" ? "" : "hidden"}" style="margin-top:10px">
          <div class="dispatch-grid-2" style="align-items:end">
            <label class="field">
              <span id="agent-webhook-url-label">${tr("通知接收网址（Webhook URL，可先留空）", "Webhook URL (optional for now)")}</span>
              <input type="url" name="webhook_url" placeholder="${escapeHtml(activeTpl.webhook_url_placeholder || tr("https://...（可先留空，稍后在详情补填）", "https://... (optional for now; can fill in later)"))}" />
            </label>
            <label class="field">
              <span id="agent-webhook-secret-label">${activeTpl.webhook_header === "Authorization" ? tr("访问密钥（Key）", "Access Key") : tr("安全签名密钥（可选）", "Signing Secret (optional)")}</span>
              <input type="text" name="webhook_secret" placeholder="${escapeHtml(activeTpl.webhook_key_placeholder || "secret")}" />
            </label>
          </div>
          <div class="muted" id="agent-webhook-help" style="font-size:12px;margin-top:6px">${
            webhookHelp(activeTpl)
          }</div>
        </div>
      </details>

      <div class="row-between" style="padding-top:6px">
        <span class="muted" style="font-size:12px">${tr("创建后立即可用，把下一步生成的接入说明发给对方即可。", "Ready right after creation—just send the generated setup guide to your agent.")}</span>
        <button type="submit" class="btn btn-primary">${tr("创建并生成接入说明", "Create & Generate Setup Guide")}</button>
      </div>
    </form>
  `;
}

function renderDeviceTab(pairingCap) {
  if (pairingCap.status === "enabled") {
    return renderDevicePairPanel();
  }
  if (pairingCap.status === "disabled") {
    const reason =
      pairingCap.reason ||
      tr(
        "当前中台已关闭设备短码配对。你仍可使用下方旧版令牌方式接入电脑。",
        "Device short-code pairing is currently disabled on this hub. You can still connect a computer with the legacy token method below."
      );
    return `
      <div class="stack-md">
        <div class="card stack-sm" style="background:var(--bg);padding:12px;border-color:var(--warn, #b26a00)" data-pairing-disabled-notice="1">
          <div style="font-weight:600;font-size:13px">${tr("短码配对当前未开启", "Short-code pairing is currently disabled")}</div>
          <div class="muted" style="font-size:12px" data-pairing-disabled-reason>${escapeHtml(reason)}</div>
          <div class="muted" style="font-size:11px">${tr("已接入的电脑不受影响；你仍可通过下方旧版令牌方式连接新电脑。", "Existing connected devices are unaffected; you can still connect a new computer using the legacy token form below.")}</div>
        </div>
        ${renderDeviceForm()}
      </div>
    `;
  }
  return renderDeviceForm();
}

function renderDevicePairPanel() {
  const hubUrl = resolveHubUrlForOnboarding(store.state);
  const existingDevices = Array.isArray(store.state?.devices) ? store.state.devices : [];
  const cmds = buildDevicePairCommands({
    hubUrl,
    deviceId: pairDeviceId,
    deviceName: pairDeviceName,
    existingDevices,
  });
  const plats = [
    { id: "unix", label: "macOS / Linux" },
    { id: "windows", label: "Windows PowerShell" },
    { id: "assistant", label: tr("复制给本机助手", "Copy for Local Assistant") },
  ];
  const isWin = selectedPairPlatform === "windows";
  const activeText = cmds[selectedPairPlatform] || cmds.unix;
  const activeVersionCheck = isWin ? cmds.winVersionCheck : cmds.unixVersionCheck;
  const activeUiCmd = isWin ? cmds.winUiCommand : cmds.unixUiCommand;

  return `
    <div class="stack-md" data-device-pair-panel="1">
      <div class="card stack-sm" style="background:var(--bg);padding:12px">
        <div style="font-weight:600">${tr("短码安全配对（推荐 · 零长期令牌暴露）", "Short-Code Pairing (Recommended · Secret-Free)")}</div>
        <div class="muted" style="font-size:12px">
          ${tr(
            "目标电脑发起配对并在终端显示 8 位短码，你在此核对确认后单次兑换凭据。配对完成的电脑使用独立配置目录且默认零工具，需在该电脑本地授权工具与目录。",
            "Start pairing on the target computer, verify the 8-character code here, and redeem credentials once. Paired computers use an isolated config directory with zero enabled tools until you authorize tools and folders locally."
          )}
        </div>
      </div>

      <div class="dispatch-grid-2">
        <label class="field">
          <span>${tr("电脑代号（--device）", "Device ID (--device)")}</span>
          <input type="text" id="pair-device-id" value="${escapeHtml(pairDeviceId)}" placeholder="${escapeHtml(cmds.deviceId)}" />
        </label>
        <label class="field">
          <span>${tr("显示名称（可选，方便区分多台电脑）", "Display name (optional, helps tell computers apart)")}</span>
          <input type="text" id="pair-device-name" value="${escapeHtml(pairDeviceName)}" placeholder="${escapeHtml(tr("例如：家里的 Mac / 公司电脑", "e.g. Home Mac / Office Laptop"))}" />
        </label>
      </div>

      <div class="filter-bar">
        ${plats
          .map(
            (p) => `<button type="button" class="filter-chip ${selectedPairPlatform === p.id ? "active" : ""}" data-pair-plat="${p.id}">${escapeHtml(p.label)}</button>`
          )
          .join("")}
      </div>

      <div class="card stack-sm" style="background:var(--bg);padding:10px 12px" data-pair-version-check="1">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <span style="font-weight:600;font-size:12px">${tr("前置检查：确认目标电脑的 ah CLI 支持 --pair", "Prerequisite: Verify ah CLI supports --pair on the target computer")}</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-copy-pair-version-check">${tr("复制检查命令", "Copy check")}</button>
        </div>
        <div class="code-box" id="pair-version-check-cmd" style="font-size:12px">${escapeHtml(activeVersionCheck)}</div>
        <div class="muted" style="font-size:11px">
          ${tr(
            "请先确认以上检查能看到 --pair 选项；若无输出，请使用已包含配对能力的源码或发行版本安装/更新，或展开下方「旧版令牌接入」兼容旧版 CLI。",
            "Confirm the check above prints the --pair option. If there is no match, install or update from a release or source build that includes pairing support, or use the legacy token option below."
          )}
        </div>
      </div>

      <div class="field">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <span>${
            selectedPairPlatform === "assistant"
              ? tr("步骤 1：把下面引导发给目标电脑上的 AI 助手", "Step 1: Send this guide to the AI assistant on the target computer")
              : tr("步骤 1：在目标电脑终端运行配对命令", "Step 1: Run this pairing command in the target computer's terminal")
          }</span>
          <button type="button" class="btn btn-sm btn-primary" id="btn-copy-pair-cmd">${tr("复制", "Copy")}</button>
        </div>
        <div class="code-box" id="pair-device-cmd-box">${escapeHtml(activeText)}</div>
      </div>

      ${renderInlinePairVerifyBox({ prefix: "add-device-pair", hubUrl })}

      <div class="card stack-sm" style="background:var(--bg);padding:10px 12px" data-pair-ui-guide="1">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <span style="font-weight:600;font-size:12px">${tr("步骤 3：配对完成后，在该电脑打开本机授权（使用独立配置目录）", "Step 3: After pairing, authorize tools locally using the isolated config directory")}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-pair-ui-cmd">${tr("复制命令", "Copy command")}</button>
        </div>
        <div class="code-box" id="pair-device-ui-cmd" style="font-size:12px">${escapeHtml(activeUiCmd)}</div>
        <div class="muted" style="font-size:11px">
          ${tr(
            "配对默认写入独立目录以免影响旧配置；直接运行不带 --config 的 ah ui 只会打开默认目录，不会看到刚配对的电脑。",
            "Pairing writes to an isolated directory so existing configs stay untouched; running plain `ah ui` without `--config` opens the default directory instead of this paired computer."
          )}
        </div>
      </div>

      <details class="adv-details" data-legacy-device-fallback="1">
        <summary>${tr("使用旧版令牌接入（兼容旧版 CLI 或自动化脚本）", "Or connect with a legacy token (older CLI / automation)")}</summary>
        <div style="margin-top:10px">
          ${renderDeviceForm({ compact: true })}
        </div>
      </details>
    </div>
  `;
}

function renderDeviceForm({ compact = false } = {}) {
  return `
    <form id="form-create-device" class="stack-md">
      ${
        compact
          ? `<div class="muted" style="font-size:12px">${tr("旧版令牌接入会在控制台签发一次性展示的设备令牌，适合尚未支持 --pair 的旧版 CLI。", "Legacy token join issues a one-time device token in the console, suitable for older CLIs that do not support --pair yet.")}</div>`
          : `<div class="card" style="background:var(--bg);padding:12px">
              <div style="font-weight:600;margin-bottom:4px">${tr("一行命令自动连接你的电脑", "Connect your computer with one command")}</div>
              <div class="muted" style="font-size:12px">
                ${tr("生成的命令会自动安装所需运行环境、把电脑连回中台，并自动发现本机安装的常见 AI 工具（支持 Mac / Linux / Windows），无需开放任何公网端口。", "The generated command installs the runtime, connects your computer to the Hub, and auto-discovers installed AI CLIs (Mac / Linux / Windows)—no public ports required.")}
              </div>
            </div>`
      }

      <label class="field">
        <span>${tr("1. 给这台电脑起个名字 *", "1. Name this computer *")}</span>
        <input type="text" name="name" placeholder="${escapeHtml(tr("例如：家里的 Mac mini / 公司电脑", "e.g. Home Mac mini / Work Laptop"))}" required />
      </label>

      <label class="field">
        <span>${tr("2. 这台电脑主要用来干嘛（可选，方便你和总管区分）", "2. What is this computer mainly used for? (optional)")}</span>
        <input type="text" name="summary" placeholder="${escapeHtml(tr("例如：平时写代码的电脑，装了 Claude 和 Codex", "e.g. Daily coding machine with Claude and Codex installed"))}" />
      </label>

      <details class="adv-details">
        <summary>${tr("高级设置（一般不用改）", "Advanced settings (usually no changes needed)")}</summary>
        <div style="margin-top:8px">
          <label class="field">
            <span>${tr("英文代号（可留空自动生成）", "ID slug (leave blank to auto-generate)")}</span>
            <input type="text" name="id" placeholder="${escapeHtml(tr("如 mac-mini", "e.g. mac-mini"))}" />
          </label>
        </div>
      </details>

      <div class="row-between" style="padding-top:6px">
        <span class="muted" style="font-size:12px">${tr("下一步会生成一行安装命令，复制到目标电脑运行即可。", "Next step generates a one-line command to paste and run on the target computer.")}</span>
        <button type="submit" class="btn btn-primary">${tr("生成电脑接入命令", "Generate Device Join Command")}</button>
      </div>
    </form>
  `;
}

export function renderResultStep(res) {
  const isDevice = res.kind === "device" && res.joinCommands;
  const isAgent = res.kind === "agent";
  const connectMode = res.connectMode || (res.mcpOnboarding ? "mcp" : "http");
  const isMcpMode = Boolean(isAgent && res.mcpOnboarding && connectMode !== "http");
  const tokenCaption = tr(
    "专属连接密码（仅本次显示，妥善发给对应 Agent）",
    "Connection token (shown once—share only with this agent)"
  );
  const activeCmd = isDevice ? (res.joinCommands[selectedJoinPlatform] || res.copyText) : res.copyText;
  const platLabels = [
    { id: "unix", label: tr("Mac / Linux 一键安装接入", "Mac / Linux One-Line Install") },
    { id: "windows", label: "Windows PowerShell" },
    { id: "cli", label: tr("已有 ah 命令行快捷接入", "Quick Join (ah CLI installed)") },
  ];

  return `
    <div class="stack-md">
      <div class="pill pill-success">${escapeHtml(res.title)}</div>
      <div class="add-step-strip" data-add-stage-strip>
        <span class="add-step-item is-done">1. ${isDevice ? tr("凭据已生成", "Credentials created") : tr("已添加", "Added")}</span>
        <span class="add-step-sep">→</span>
        <span class="add-step-item is-current">2. ${tr("待首次连通", "Awaiting connection")}</span>
        <span class="add-step-sep">→</span>
        <span class="add-step-item">3. ${isDevice ? tr("发现工具后接单", "Discover tools & run") : tr("发测试任务验证", "Send a test task")}</span>
      </div>
      ${
        res.webhookPending
          ? `<div class="muted card" style="padding:8px 12px;font-size:12px;background:var(--bg)">${
              res.platform === "doubao"
                ? tr(
                    "尚未接通飞书群即时唤醒。请在助手详情填写飞书多维表格自动化的接收网址，并让豆包订阅指定群。",
                    "Instant alerts are not connected. Add the incoming Feishu Base webhook URL in Agent Details and have Doubao subscribe to the group."
                  )
                : tr(
                    "提示：尚未填写 Webhook 门铃地址。先把下方说明发给对方拿到 POST to / key，再点开该助手详情的「高级连接与运行设置」补填即可启用即时唤醒（补填前可先靠定时兜底接单）。",
                    "Note: Webhook URL is not set yet. Send the guide below to obtain the POST URL / key, then fill it in under Agent Details → Advanced Connection & Runtime to enable instant wake (polling fallback works in the meantime)."
                  )
            }</div>`
          : ""
      }
      ${
        res.token
          ? `<div class="row-between card" style="padding:10px 12px;background:var(--bg)">
              <div style="min-width:0">
                <div class="muted" style="font-size:11px">${tokenCaption}</div>
                <div class="mono truncate">${escapeHtml(res.token)}</div>
              </div>
              <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-token">${tr("复制密码", "Copy Token")}</button>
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
              <span>${tr("请在要接入的电脑终端运行下面命令（也可以让该电脑上的 AI 助手帮你执行）：", "Run this command in the target computer's terminal (or ask a local AI assistant to run it):")}</span>
              <div class="code-box" data-created-command-box>${escapeHtml(activeCmd)}</div>
              ${
                isDevice && selectedJoinPlatform !== "cli"
                  ? `<span class="muted" style="font-size:11px">${tr("全自动接入：会自动配置运行环境、扫描电脑上安装的 AI 工具，并设置开机自启。", "Fully automatic: sets up the runtime, scans installed AI tools, and configures launch on startup.")}</span>`
                  : ""
              }
            </div>
          `
      }
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <button type="button" class="btn btn-primary" id="btn-copy-created">${escapeHtml(isMcpMode ? tr("复制激活提示词", "Copy Activation Prompt") : res.copyLabel)}</button>
        <div class="row" style="gap:8px">
          <button type="button" class="btn btn-ghost btn-sm" id="btn-skip-add">${tr("先跳过", "Skip for now")}</button>
          <button type="button" class="btn btn-secondary" id="btn-finish-add">${tr("去助手与电脑查看", "View in Agents & Devices")}</button>
        </div>
      </div>
    </div>
  `;
}

registerUiModule("add-modal", { reset: resetAddModalState });
