import { api } from "../api.js";
import { isEn, tr } from "../i18n.js";
import { getDeviceById, registerUiModule, requestModalReset, setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, showToast } from "../utils.js";
import { bindAgentOnboardingEvents, renderAgentOnboardingSection } from "./onboarding-box.js";

const MCP_EVENTS_TEMPLATE_IDS = new Set(["chatgpt-dot"]);
const isMcpEventsPreferredTpl = (tpl) => MCP_EVENTS_TEMPLATE_IDS.has(String(tpl?.id || ""));
const JOIN_POLL_INTERVAL_MS = 2500;

function initialJoinState() {
  return {
    phase: "idle", // 'idle' | 'loading' | 'ready' | 'error'
    error: "",
    codeId: "",
    code: "",
    hubUrl: "",
    expiresAt: 0,
    targetDeviceId: null,
    commandSh: "",
    commandPs1: "",
    aiPrompt: "",
    liveStatus: "pending", // 'pending' | 'exchanged' | 'synced' | 'expired'
    deviceId: "",
    deviceName: "",
    reconnected: false,
    workerCount: 0,
    toolNames: [],
    agentIds: [],
  };
}

function detectDefaultJoinOs() {
  if (typeof globalThis.window !== "object" || !globalThis.window) return "unix";
  const ua = String(globalThis.navigator?.userAgent || "");
  if (!ua || /node\.js/i.test(ua)) return "unix";
  const plat = String(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || "");
  return /windows/i.test(ua) || /^win/i.test(plat) ? "windows" : "unix";
}

let modalTab = "agent";
let selectedTemplateId = "generic";
let selectedJoinPlatform = "unix";
let selectedJoinOs = detectDefaultJoinOs(); // 'unix' | 'windows' | 'assistant'
let reconnectDeviceId = "";
let joinState = initialJoinState();
let createdResult = null;
let joinIssueSeq = 0;
let joinPollTimer = null;
let joinCountdownTimer = null;
let joinPollInFlight = false;
let activeModalRoot = null;
let activeRefreshFn = null;

function stopJoinWatchers() {
  if (joinPollTimer) {
    clearInterval(joinPollTimer);
    joinPollTimer = null;
  }
  if (joinCountdownTimer) {
    clearInterval(joinCountdownTimer);
    joinCountdownTimer = null;
  }
  joinPollInFlight = false;
}

export function cleanupAddModal() {
  joinIssueSeq += 1;
  stopJoinWatchers();
  activeModalRoot = null;
  activeRefreshFn = null;
}

export function resetAddModalState(defaultTab = "agent", opts = null) {
  joinIssueSeq += 1;
  stopJoinWatchers();
  modalTab = defaultTab === "device" ? "device" : "agent";
  selectedTemplateId = "generic";
  selectedJoinPlatform = "unix";
  selectedJoinOs = detectDefaultJoinOs();
  reconnectDeviceId = opts && typeof opts === "object" && opts.reconnectDeviceId
    ? String(opts.reconnectDeviceId).trim()
    : "";
  joinState = initialJoinState();
  createdResult = null;
}

function formatCountdown(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return tr("10 分钟有效", "Valid for 10 min");
  const remSec = Math.max(0, Math.ceil((Number(expiresAt) - nowMs) / 1000));
  if (remSec <= 0) return tr("正在向中台确认有效期…", "Checking expiry with Hub…");
  const mins = Math.floor(remSec / 60);
  const secs = remSec % 60;
  return isEn()
    ? `Expires in ${mins}:${String(secs).padStart(2, "0")}`
    : `剩余 ${mins}:${String(secs).padStart(2, "0")} 有效`;
}

function extractJoinHubUrl(state = joinState) {
  if (state?.hubUrl) return String(state.hubUrl).trim();
  const shMatch = /--join\s+"([^"]+)"/.exec(String(state?.commandSh || ""));
  if (shMatch) return shMatch[1].trim();
  const psMatch = /\$env:AH_JOIN="([^"]+)"/.exec(String(state?.commandPs1 || ""));
  if (psMatch) return psMatch[1].trim();
  return "";
}

function isLoopbackJoinUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const h = String(u.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0" || h === "::";
  } catch {
    return false;
  }
}

function activeJoinCommandText(state = joinState, osTab = selectedJoinOs) {
  if (osTab === "windows") return state.commandPs1 || "";
  if (osTab === "assistant") return state.aiPrompt || "";
  return state.commandSh || "";
}

function isJoinTerminal() {
  return joinState.liveStatus === "synced" || joinState.liveStatus === "expired" || joinState.phase === "error";
}

function isDeviceJoinTabActive() {
  return Boolean(store.showAddModal) && modalTab === "device";
}

function applyJoinStatusPayload(payload, reqSeq) {
  if (reqSeq !== joinIssueSeq || !payload || typeof payload !== "object") return false;
  const prevStatus = joinState.liveStatus;
  const prevCount = joinState.workerCount;
  const nextStatus = String(payload.status || "pending");
  const nextDeviceId = String(payload.device_id || joinState.deviceId || "");
  const nextDeviceName = String(payload.device_name || nextDeviceId || joinState.deviceName || "");
  const nextWorkerCount = Number(payload.worker_count || 0);
  const nextToolNames = Array.isArray(payload.tool_names) ? payload.tool_names : [];
  const nextAgentIds = Array.isArray(payload.agent_ids) ? payload.agent_ids : [];
  const nextReconnected = Boolean(payload.reconnected);

  joinState = {
    ...joinState,
    liveStatus: nextStatus,
    deviceId: nextDeviceId,
    deviceName: nextDeviceName,
    reconnected: nextReconnected,
    workerCount: nextWorkerCount,
    toolNames: nextToolNames,
    agentIds: nextAgentIds,
  };

  if (nextStatus === "synced" || nextStatus === "expired") {
    stopJoinWatchers();
  }

  const changed = nextStatus !== prevStatus || nextWorkerCount !== prevCount;
  if (changed && activeModalRoot && isDeviceJoinTabActive()) {
    renderAddModal(activeModalRoot, activeRefreshFn);
  }
  if ((nextStatus === "exchanged" || nextStatus === "synced") && nextStatus !== prevStatus) {
    void activeRefreshFn?.();
  }
  return true;
}

async function pollJoinStatusNow(reqSeq = joinIssueSeq) {
  if (joinPollInFlight || reqSeq !== joinIssueSeq || !joinState.codeId || isJoinTerminal()) return;
  joinPollInFlight = true;
  try {
    const res = await api.getJoinCodeStatus(joinState.codeId);
    applyJoinStatusPayload(res, reqSeq);
  } catch (err) {
    if (reqSeq === joinIssueSeq && err?.status === 404) {
      joinState = { ...joinState, liveStatus: "expired" };
      stopJoinWatchers();
      if (activeModalRoot && isDeviceJoinTabActive()) {
        renderAddModal(activeModalRoot, activeRefreshFn);
      }
    }
  } finally {
    if (reqSeq === joinIssueSeq) joinPollInFlight = false;
  }
}

export function notifyJoinCodeEvent(ev) {
  if (!ev || !isDeviceJoinTabActive() || !joinState.codeId) return;
  const hitCode = ev.codeId && ev.codeId === joinState.codeId;
  const hitDevice = ev.deviceId && joinState.deviceId && ev.deviceId === joinState.deviceId;
  if (hitCode || hitDevice) {
    void pollJoinStatusNow(joinIssueSeq);
  }
}

function startJoinWatchers(reqSeq) {
  stopJoinWatchers();
  if (typeof setInterval !== "function") return;

  joinCountdownTimer = setInterval(() => {
    if (reqSeq !== joinIssueSeq || !isDeviceJoinTabActive()) {
      stopJoinWatchers();
      return;
    }
    const cdEl = activeModalRoot?.querySelector?.("#join-countdown");
    if (cdEl) cdEl.textContent = formatCountdown(joinState.expiresAt);
  }, 1000);
  if (typeof joinCountdownTimer?.unref === "function") joinCountdownTimer.unref();

  joinPollTimer = setInterval(() => {
    if (reqSeq !== joinIssueSeq || !isDeviceJoinTabActive() || isJoinTerminal()) {
      stopJoinWatchers();
      return;
    }
    void pollJoinStatusNow(reqSeq);
  }, JOIN_POLL_INTERVAL_MS);
  if (typeof joinPollTimer?.unref === "function") joinPollTimer.unref();
}

async function issueJoinCode(root, refreshFn) {
  const reqSeq = ++joinIssueSeq;
  stopJoinWatchers();
  joinState = {
    ...initialJoinState(),
    phase: "loading",
    targetDeviceId: reconnectDeviceId || null,
  };
  if (root && isDeviceJoinTabActive()) {
    renderAddModal(root, refreshFn);
  }
  try {
    const payload = reconnectDeviceId ? { device_id: reconnectDeviceId } : {};
    const res = await api.createJoinCode(payload);
    if (reqSeq !== joinIssueSeq) return;
    const rawTtlMs = Number(res.ttl_ms);
    const localExpiresAt = Number.isFinite(rawTtlMs) && rawTtlMs >= 0
      ? Date.now() + rawTtlMs
      : Number(res.expires_at || 0);
    joinState = {
      ...initialJoinState(),
      phase: "ready",
      codeId: String(res.code_id || ""),
      code: String(res.code || ""),
      hubUrl: String(res.hub_url || ""),
      expiresAt: localExpiresAt,
      targetDeviceId: res.target_device_id || reconnectDeviceId || null,
      commandSh: String(res.command_sh || ""),
      commandPs1: String(res.command_ps1 || ""),
      aiPrompt: String(res.ai_prompt || ""),
      liveStatus: "pending",
    };
    startJoinWatchers(reqSeq);
    if (activeModalRoot && isDeviceJoinTabActive()) {
      renderAddModal(activeModalRoot, activeRefreshFn);
    }
  } catch (err) {
    if (reqSeq !== joinIssueSeq) return;
    joinState = {
      ...initialJoinState(),
      phase: "error",
      targetDeviceId: reconnectDeviceId || null,
      error: err?.message || tr("生成一次性接入命令失败", "Failed to generate onboarding command"),
    };
    if (activeModalRoot && isDeviceJoinTabActive()) {
      renderAddModal(activeModalRoot, activeRefreshFn);
    }
  }
}

function closeAddModal() {
  cleanupAddModal();
  setState({ showAddModal: null, addModalTargetId: "" });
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
    cleanupAddModal();
    root.innerHTML = "";
    return;
  }

  const wasClosed = !activeModalRoot;
  activeModalRoot = root;
  activeRefreshFn = refreshFn;

  if (wasClosed && store.showAddModal === "device" && modalTab !== "device") {
    modalTab = "device";
  }

  const templates = store.templates?.length ? store.templates : getFallbackTemplates();
  const activeTpl = templates.find((t) => t.id === selectedTemplateId) || templates[0];
  const isReconnect = Boolean(modalTab === "device" && reconnectDeviceId);
  const reconnectDev = isReconnect ? getDeviceById(reconnectDeviceId) : null;

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-card">
        <div class="row-between" style="margin-bottom:14px">
          <h2 style="margin:0;font-size:18px">${
            isReconnect
              ? tr("重新连接电脑", "Reconnect Computer")
              : tr("添加新 Agent 或电脑", "Add Agent or Device")
          }</h2>
          <button class="btn btn-ghost btn-sm" id="add-modal-close">${tr("关闭", "Close")}</button>
        </div>

        ${
          isReconnect
            ? ""
            : `<div class="filter-bar" style="margin-bottom:16px">
                <button class="filter-chip ${modalTab === "agent" ? "active" : ""}" data-add-tab="agent">
                  ${tr("接入独立 Agent（云端助手 / 机器人）", "Connect Standalone Agent (Cloud / Bot)")}
                </button>
                <button class="filter-chip ${modalTab === "device" ? "active" : ""}" data-add-tab="device">
                  ${tr("接入电脑", "Connect a Computer")}
                </button>
              </div>`
        }

        ${
          createdResult
            ? renderResultStep(createdResult)
            : modalTab === "agent"
              ? renderAgentForm(templates, activeTpl)
              : renderDeviceJoinPanel({ isReconnect, reconnectDev })
        }
      </div>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-modal-backdrop]"), closeAddModal);
  root.querySelector("#add-modal-close")?.addEventListener("click", closeAddModal);

  root.querySelectorAll("[data-add-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTab = btn.getAttribute("data-add-tab") === "device" ? "device" : "agent";
      if (nextTab === modalTab) return;
      modalTab = nextTab;
      createdResult = null;
      if (nextTab !== "device") {
        joinIssueSeq += 1;
        stopJoinWatchers();
        reconnectDeviceId = "";
        joinState = initialJoinState();
      }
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
      cleanupAddModal();
      setState({ showAddModal: null, addModalTargetId: "", activeTab: "agents" });
    });
    root.querySelector("#btn-skip-add")?.addEventListener("click", () => {
      createdResult = null;
      closeAddModal();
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

  if (modalTab === "device") {
    if (joinState.phase === "idle") {
      void issueJoinCode(root, refreshFn);
      return;
    }

    root.querySelectorAll("[data-join-os]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedJoinOs = btn.getAttribute("data-join-os") || "unix";
        renderAddModal(root, refreshFn);
      });
    });

    root.querySelector("#btn-copy-join-cmd")?.addEventListener("click", () => {
      const text = activeJoinCommandText();
      if (!text) return;
      void copyText(
        text,
        selectedJoinOs === "assistant"
          ? tr("已复制给电脑 AI 助手的接入说明", "Copied instructions for AI assistant")
          : tr("已复制一键接入命令", "Copied onboarding command")
      );
    });

    root.querySelector("#btn-regenerate-join-code")?.addEventListener("click", () => {
      void issueJoinCode(root, refreshFn);
    });

    root.querySelector("#btn-join-dispatch-trial")?.addEventListener("click", () => {
      const firstAgentId = joinState.agentIds[0];
      if (!firstAgentId) return;
      cleanupAddModal();
      requestModalReset("dispatch-modal", []);
      setState({
        showAddModal: null,
        addModalTargetId: "",
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchPreselect: [firstAgentId],
        dispatchContextId: "",
        dispatchGoalPrefill: "",
      });
    });

    root.querySelector("#btn-join-view-device")?.addEventListener("click", () => {
      const devId = joinState.deviceId || reconnectDeviceId;
      cleanupAddModal();
      setState({
        showAddModal: null,
        addModalTargetId: "",
        selectedDeviceId: devId || null,
        selectedAgentId: null,
        showSettingsDrawer: false,
      });
    });
  }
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

function renderJoinLiveStatus() {
  const en = isEn();
  const displayName = joinState.deviceName || joinState.deviceId || tr("电脑", "Computer");
  if (joinState.liveStatus === "exchanged") {
    return `
      <div class="card stack-sm" id="join-live-status" data-join-status="exchanged" style="padding:12px;background:var(--bg)">
        <div class="row" style="gap:8px">
          <span class="status-dot is-run"></span>
          <strong>${escapeHtml(
            en
              ? `Computer connected (${displayName}), scanning local tools…`
              : `电脑已连接（${displayName}），正在扫描本机工具…`
          )}</strong>
        </div>
      </div>
    `;
  }
  if (joinState.liveStatus === "synced") {
    if (joinState.workerCount > 0) {
      const toolList = joinState.toolNames.join("、");
      const toolListEn = joinState.toolNames.join(", ");
      const canDispatch = joinState.agentIds.length > 0;
      return `
        <div class="card stack-sm" id="join-live-status" data-join-status="synced" style="padding:12px;background:var(--bg)">
          <div class="pill pill-success" style="white-space:normal">${escapeHtml(
            en
              ? `Online (${displayName}), found ${joinState.workerCount} tool${joinState.workerCount === 1 ? "" : "s"}: ${toolListEn}`
              : `已上线（${displayName}），发现 ${joinState.workerCount} 个工具：${toolList}`
          )}</div>
          <div class="row" style="gap:8px;justify-content:flex-end;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-join-view-device">${tr("查看电脑详情", "View computer details")}</button>
            ${
              canDispatch
                ? `<button type="button" class="btn btn-primary btn-sm" id="btn-join-dispatch-trial">${tr("派一个任务试试", "Send a test task")}</button>`
                : ""
            }
          </div>
        </div>
      `;
    }
    return `
      <div class="card stack-sm" id="join-live-status" data-join-status="synced" style="padding:12px;background:var(--bg)">
        <div class="pill pill-warning" style="white-space:normal">${escapeHtml(
          en
            ? `Online (${displayName}), no common AI CLI detected yet`
            : `已上线（${displayName}），暂未检测到常用 AI CLI`
        )}</div>
        <div class="row" style="gap:8px;justify-content:flex-end">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-join-view-device">${tr("查看电脑详情", "View computer details")}</button>
        </div>
      </div>
    `;
  }
  if (joinState.liveStatus === "expired") {
    return `
      <div class="card row-between" id="join-live-status" data-join-status="expired" style="padding:12px;background:var(--bg);gap:10px;flex-wrap:wrap">
        <span style="color:var(--danger);font-size:13px">${tr("接入命令已过期（超过 10 分钟），请重新生成。", "This command expired (over 10 min). Generate a new one.")}</span>
        <button type="button" class="btn btn-primary btn-sm" id="btn-regenerate-join-code">${tr("重新生成命令", "Generate new command")}</button>
      </div>
    `;
  }
  return `
    <div class="card row" id="join-live-status" data-join-status="pending" style="padding:12px;background:var(--bg);gap:8px">
      <span class="status-dot is-idle"></span>
      <span class="muted" style="font-size:13px">${tr("等待在电脑终端粘贴并运行上方命令…", "Waiting for you to paste and run the command above…")}</span>
    </div>
  `;
}

function renderDeviceJoinPanel({ isReconnect, reconnectDev }) {
  const osTabs = [
    { id: "unix", label: "macOS / Linux" },
    { id: "windows", label: "Windows" },
    { id: "assistant", label: tr("发给电脑上的 AI 助手", "Send to AI Assistant") },
  ];
  const targetLabel = reconnectDev ? `${reconnectDev.name || reconnectDev.id} (${reconnectDev.id})` : reconnectDeviceId;

  if (joinState.phase === "idle" || joinState.phase === "loading") {
    return `
      <div class="stack-md" data-device-join-panel="1" data-join-phase="loading">
        <div class="card" style="padding:16px;background:var(--bg);text-align:center">
          <span class="muted">${tr("正在生成一次性接入命令…", "Generating one-time onboarding command…")}</span>
        </div>
      </div>
    `;
  }

  if (joinState.phase === "error") {
    return `
      <div class="stack-md" data-device-join-panel="1" data-join-phase="error">
        <div class="error-banner">${escapeHtml(joinState.error || tr("生成命令失败", "Failed to generate command"))}</div>
        <div class="row" style="justify-content:flex-end">
          <button type="button" class="btn btn-primary btn-sm" id="btn-regenerate-join-code">${tr("重新生成命令", "Generate new command")}</button>
        </div>
      </div>
    `;
  }

  const activeText = activeJoinCommandText();
  const isExpired = joinState.liveStatus === "expired";
  const showLoopbackWarning = isLoopbackJoinUrl(extractJoinHubUrl(joinState));

  return `
    <div class="stack-md" data-device-join-panel="1" data-join-phase="ready"${isReconnect ? ` data-reconnect-device="${escapeHtml(reconnectDeviceId)}"` : ""}>
      ${
        showLoopbackWarning
          ? `<div class="card" data-join-loopback-warning="1" style="padding:10px 12px;font-size:12px;border-color:var(--warning, #d97706);background:var(--bg)">
              <strong>${tr("当前地址是本机回环地址，其他电脑无法访问", "This command uses a loopback address that other computers cannot reach")}</strong>
              <div class="muted" style="margin-top:4px">${tr(
                "请改用局域网 IP 或公网地址打开控制台，或先运行 ah expose 配置公网访问后再重新生成命令。",
                "Open the console via your LAN IP or public URL, or run ah expose to configure public access, then regenerate this command."
              )}</div>
            </div>`
          : ""
      }
      ${
        isReconnect
          ? `<div class="card stack-sm" style="background:var(--bg);padding:10px 12px;font-size:12px">
              <strong>${escapeHtml(
                isEn()
                  ? `Reconnecting ${targetLabel}`
                  : `正在重新连接：${targetLabel}`
              )}</strong>
              <span class="muted">${tr(
                "运行下方命令后将保留原名称、简介与备注，轮换设备凭据并自动恢复启用。",
                "Running this command preserves name, summary, and note, rotates credentials, and resumes the device."
              )}</span>
            </div>`
          : `<div class="muted" style="font-size:13px">${tr(
              "复制下面一条命令并在目标电脑终端运行。命令包含 10 分钟有效的一次性接入码，会自动安装 CLI、扫描本机工具并启动后台服务。",
              "Copy and run this single command on the target computer. It uses a 10-minute one-time code to install the CLI, scan local tools, and start the background service."
            )}</div>`
      }

      <div class="filter-bar">
        ${osTabs
          .map(
            (tab) => `<button type="button" class="filter-chip ${selectedJoinOs === tab.id ? "active" : ""}" data-join-os="${tab.id}">${escapeHtml(tab.label)}</button>`
          )
          .join("")}
      </div>

      <div class="field">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <span class="muted" id="join-countdown" style="font-size:12px">${escapeHtml(formatCountdown(joinState.expiresAt))}</span>
          <div class="row" style="gap:8px">
            ${isExpired ? "" : `<button type="button" class="btn btn-ghost btn-sm" id="btn-regenerate-join-code">${tr("重新生成", "Regenerate")}</button>`}
            <button type="button" class="btn btn-primary btn-sm" id="btn-copy-join-cmd" ${isExpired ? "disabled" : ""}>${tr("复制", "Copy")}</button>
          </div>
        </div>
        <div class="code-box" id="join-command-box" style="white-space:pre-wrap;word-break:break-all">${escapeHtml(activeText)}</div>
      </div>

      ${renderJoinLiveStatus()}
    </div>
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

registerUiModule("add-modal", {
  reset: resetAddModalState,
  cleanup: cleanupAddModal,
  notifyJoinCodeEvent,
});
