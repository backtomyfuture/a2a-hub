import { resolveAgentAvailability } from "../agent-view-model.js";
import { api } from "../api.js";
import { agentAvatar } from "../icons.js";
import { isEn, tr } from "../i18n.js";
import { getAgentById, setState, store } from "../state.js";
import { redactSensitiveDisplayText, resolveTaskFailureInfo } from "../thread-view-model.js";
import {
  agentConfiguredModel,
  agentDefaultModelOptionLabel,
  agentSourceLabel,
  bindBackdropClose,
  bindModelPicker,
  copyText,
  escapeHtml,
  formatCooldownLabel,
  formatModelCatalogHint,
  formatRelativeTime,
  formatTelemetryDuration,
  isAgentSuggestedCatalog,
  isModelInAgentCatalog,
  isScriptAgent,
  normalizeModelPickerEntries,
  renderModelPicker,
  renderThinkingSelect,
  resolveThinkingControlState,
  resolveThinkingSelectionState,
  SAVED_THINKING_CONFLICT_VALUE,
  showToast,
  stateLabel,
  stateTone,
} from "../utils.js";
import { bindAgentOnboardingEvents, renderAgentOnboardingSection } from "./onboarding-box.js";

function categoryLabel(cat) {
  const map = isEn()
    ? {
        coding: "Coding",
        research: "Research",
        review: "Code Review",
        browser: "Browser Automation",
        quick: "Quick Q&A",
        general: "General",
      }
    : {
        coding: "编程开发",
        research: "调研分析",
        review: "代码审查",
        browser: "浏览器自动化",
        quick: "快速问答",
        general: "通用任务",
      };
  return map[cat] || cat;
}

function renderT3NativeControlSection(agent) {
  const isT3 = String(agent?.platform || "").toLowerCase() === "t3" || String(agent?.worker_key || "").toLowerCase() === "t3";
  if (!isT3) return "";
  const en = typeof isEn === "function" ? isEn() : false;
  const ctl = agent?.metadata?.t3_native_control && typeof agent.metadata.t3_native_control === "object"
    ? agent.metadata.t3_native_control
    : null;
  const enabled = Boolean(ctl?.enabled) || agent?.steer_mode === "native";
  if (enabled) {
    const exp = Number(ctl?.expires_at);
    // Date 合法上限为 8.64e15，越界时 toISOString 会抛 RangeError 把整个抽屉渲染打崩。
    const expText = Number.isFinite(exp) && exp > 0 && exp <= 8.64e15 ? new Date(exp).toISOString().slice(0, 10) : "";
    return `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <span class="pill pill-primary">${en ? "Native control enabled" : "原生控制已启用"}</span>
        ${expText ? `<span class="muted" style="font-size:12px">${en ? `Expires ${escapeHtml(expText)}` : `到期 ${escapeHtml(expText)}`}</span>` : ""}
      </div>
    </div>`;
  }
  return `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
    <div class="row" style="gap:8px;flex-wrap:wrap">
      <span class="pill">${en ? "Basic CLI mode" : "基础 CLI 模式"}</span>
      <span class="muted" style="font-size:12px">${en ? `Mid-run steering is off. Run <span class="mono">ah workers auth t3</span> on this device.` : `未启用运行中纠偏。在该电脑执行 <span class="mono">ah workers auth t3</span>`}</span>
    </div>
  </div>`;
}

function renderAgentTelemetrySection(agent) {
  const tel = agent?.telemetry;
  if (!tel || Number(tel.sample_count || 0) <= 0) return "";
  const en = isEn();
  const rate = tel.verified_rate ?? tel.success_rate;
  const ratePct = rate !== null && rate !== undefined && Number.isFinite(Number(rate))
    ? `${Math.round(Number(rate) * 100)}%`
    : "-";
  const isDegraded = tel.health_status === "degraded" || tel.degraded === true;
  const byCat = tel.by_category && typeof tel.by_category === "object"
    ? Object.entries(tel.by_category).filter(([, v]) => v && Number(v.sample_count || 0) > 0)
    : [];

  return `
    <div class="stack-sm card telemetry-panel" style="padding:12px;margin-top:16px;background:var(--bg)">
      <div class="row-between">
        <h3 style="margin:0;font-size:13px">${tr("实证遥测表现", "Observed Performance")}</h3>
        ${
          isDegraded
            ? `<span class="pill pill-danger">${en ? `⚠ Degraded (${Number(tel.consecutive_failures || 0)} consecutive failures)` : `⚠ 性能降级（连续失败 ${Number(tel.consecutive_failures || 0)} 次）`}</span>`
            : `<span class="pill pill-success">${tr("运行健康", "Healthy")}</span>`
        }
      </div>
      <div class="telemetry-grid">
        <div class="telemetry-stat"><span class="muted">${tr("样本数", "Samples")}</span><strong>${Number(tel.sample_count)}</strong></div>
        <div class="telemetry-stat"><span class="muted">${tr("一次通过率", "Pass rate")}</span><strong>${ratePct}</strong></div>
        <div class="telemetry-stat"><span class="muted">${tr("执行 p50 / p95", "Exec p50 / p95")}</span><strong>${formatTelemetryDuration(tel.exec_p50_ms)} / ${formatTelemetryDuration(tel.exec_p95_ms)}</strong></div>
        <div class="telemetry-stat"><span class="muted">${tr("接单 p50", "Pickup p50")}</span><strong>${formatTelemetryDuration(tel.pickup_p50_ms)}</strong></div>
      </div>
      ${
        byCat.length
          ? `<div class="telemetry-cat-list">
              ${byCat
                .map(([cat, stats]) => {
                  const catRate = stats.verified_rate ?? stats.success_rate;
                  const catPct = catRate !== null && catRate !== undefined && Number.isFinite(Number(catRate))
                    ? `${Math.round(Number(catRate) * 100)}%`
                    : "-";
                  const catLabel = categoryLabel(cat);
                  return `<span class="chip chip-telemetry">${escapeHtml(catLabel)} · ${en ? `${Number(stats.sample_count)} runs` : `${Number(stats.sample_count)}次`} · ${catPct} · p50 ${formatTelemetryDuration(stats.exec_p50_ms)}</span>`;
                })
                .join("")}
            </div>`
          : ""
      }
    </div>
  `;
}

// 长轮询刷新时只更新状态区文字，避免重建整个抽屉导致表单草稿、焦点与滚动位置丢失
export function refreshAgentDrawerStatus(root) {
  const agent = store.selectedAgentId ? getAgentById(store.selectedAgentId) : null;
  const box = root.querySelector("[data-drawer-status]");
  if (!agent || !box) return;
  const avail = resolveAgentAvailability(agent, {
    devices: store.state?.devices || [],
    tasks: store.state?.tasks || [],
  });
  const title = box.querySelector("div > div:first-child");
  const meta = box.querySelector("div > div:nth-child(2)");
  const btn = box.querySelector("#drawer-toggle-enabled");
  const manuallyPaused = Boolean(
    agent.manually_paused === true ||
    (agent.manually_paused === undefined && agent.enabled === false)
  );
  if (title) {
    title.textContent = agent.kind !== "device-worker" && agent.needs_reconnect
      ? tr("待重新连接", "Reconnect required")
      : avail.isPaused
        ? (!manuallyPaused ? tr("所属电脑已暂停接单", "Host device is paused") : tr("当前已暂停接单", "Paused"))
        : tr("当前已启用接单", "Active");
  }
  if (meta) {
    const parts = [
      isEn() ? `Last active: ${formatRelativeTime(agent.last_seen_at)}` : `最后活跃：${formatRelativeTime(agent.last_seen_at)}`,
      avail.label,
      avail.canDispatch && !avail.canStartNow && avail.waitReason ? avail.waitReason : "",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");
  }
  if (btn) {
    btn.hidden = false;
    {
      btn.textContent = manuallyPaused ? tr("恢复启用", "Resume") : tr("暂停 Agent", "Pause agent");
      btn.className = `btn btn-sm ${manuallyPaused ? "btn-primary" : "btn-secondary"}`;
    }
  }
}

function resolveDrawerModelHint(agent, modelVal) {
  const m = String(modelVal || "").trim();
  if (!m) return { text: "", tone: "" };
  const configured = agentConfiguredModel(agent);
  const catalogCheck = isModelInAgentCatalog(agent, m);
  if (!catalogCheck.valid || (!catalogCheck.suggested && agent?.default_model_invalid && m === configured)) {
    return {
      text: isEn()
        ? `Configured default model "${m}" is not in this CLI's latest catalog. Choose another model or switch back to "Follow CLI default".`
        : `当前配置的默认模型「${m}」不在该终端最新可用目录中，请重新选择或切回「跟随终端默认」`,
      tone: "warning",
    };
  }
  return formatModelCatalogHint(agent, m);
}

export function renderMcpEventsStatusCard(agent) {
  if (!agent || agent.kind === "device-worker") return "";
  const evh = agent.mcp_events_health;
  if (!evh || !evh.status || evh.status === "none") return "";
  const en = isEn();
  const statusLabelMap = en
    ? {
        healthy: "Live notifications connected (MCP Events)",
        verified: "Live notifications connected, awaiting first task verification",
        awaiting_response: "Live notification sent, waiting for inbox check",
        degraded: "Live notifications degraded; low-frequency fallback active",
        paused: "Agent paused; live notifications muted",
        expired: "Live notifications expired; re-subscribe in the client",
        revoked: "Authorization revoked; live notifications stopped",
      }
    : {
        healthy: "实时提醒已连接（MCP Events）",
        verified: "实时提醒已连接，等待首次接单验证",
        awaiting_response: "已发出实时提醒，等待对方检查收件箱",
        degraded: "实时提醒异常，低频兜底仍可用",
        paused: "节点已暂停，实时提醒已静音",
        expired: "实时提醒已过期，请在客户端重新订阅",
        revoked: "授权已撤销，实时提醒已停止",
      };
  const tone =
    evh.status === "healthy" || evh.status === "verified" || evh.status === "awaiting_response"
      ? "var(--ok, #16a34a)"
      : evh.status === "degraded" || evh.status === "expired"
        ? "var(--warn, #b26a00)"
        : "var(--muted)";
  const expText = evh.expires_at
    ? en
      ? ` · expires ${new Date(evh.expires_at).toLocaleString("en-US", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}`
      : ` · 有效期至 ${new Date(evh.expires_at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}`
    : "";
  const eventTagsHtml = Array.isArray(evh.events) && evh.events.length > 0
    ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px">${evh.events
        .map((evName) => `<span class="pill mono" style="font-size:11px">${escapeHtml(String(evName || ""))}</span>`)
        .join("")}</div>`
    : "";
  return `<div class="card" data-mcp-events-status="${escapeHtml(evh.status)}" style="padding:10px 12px;background:var(--bg);font-size:12px">
    <div style="font-weight:600;color:${tone}">${escapeHtml(statusLabelMap[evh.status] || tr("实时提醒状态", "Live notifications status"))}${evh.active_count > 1 ? (en ? ` (${Number(evh.active_count)} subscriptions)` : `（${Number(evh.active_count)} 条订阅）`) : ""}</div>
    ${evh.last_error ? `<div class="muted" style="margin-top:4px">${escapeHtml(evh.last_error)}</div>` : `<div class="muted" style="margin-top:4px">${tr("由客户端通过 MCP 协议自动维护，无需手动填写回调地址或密钥", "Automatically managed by the client over MCP — no callback URL or secret needed")}${escapeHtml(expText)}</div>`}
    ${eventTagsHtml}
  </div>`;
}

// 统一归口独立/云端 Agent 的新任务提醒状态与折叠标题摘要，消除 MCP Events 与高级提醒设置割裂感。
export function resolveAgentNotifySectionState(agent, { isMcpTemplate = false, mcpEventsPreferred = false } = {}) {
  const curWake = agent?.metadata?.wake && typeof agent.metadata.wake === "object" ? agent.metadata.wake : null;
  const hasImessageWake = Boolean(curWake?.enabled && (curWake.type || "imessage") === "imessage");
  const hasWebhook = Boolean(String(agent?.webhook_url || "").trim());
  const evh = agent?.mcp_events_health && typeof agent.mcp_events_health === "object" ? agent.mcp_events_health : null;
  const hasMcpEventsActive = Boolean(evh?.enabled);
  const hasMcpEventsNotice = Boolean(evh?.status && evh.status !== "none");
  const groupOnly = agent?.platform === "doubao";
  const showMcpEventsOption = !groupOnly && Boolean(hasMcpEventsNotice || isMcpTemplate || mcpEventsPreferred);
  const wakeHealth = agent?.wake_health || null;

  let mode = "poll";
  if (groupOnly) mode = "webhook";
  else if (hasImessageWake) mode = "wake";
  else if (hasMcpEventsActive || (mcpEventsPreferred && !hasWebhook)) mode = "mcp_events";

  const showWebhookFields = Boolean(hasWebhook || mode !== "mcp_events");

  let summaryBadge = tr("定时检查", "Scheduled polling");
  let summaryTone = "var(--muted)";
  if (groupOnly) {
    summaryBadge = hasWebhook ? tr("飞书群即时唤醒", "Feishu group alerts") : tr("待填写飞书接收网址", "Feishu webhook required");
  } else if (hasMcpEventsActive) {
    if (evh.status === "degraded") {
      summaryBadge = tr("MCP Events 异常", "MCP Events degraded");
      summaryTone = "var(--warn, #b26a00)";
    } else if (evh.status === "paused") {
      summaryBadge = tr("MCP Events 已静音", "MCP Events muted");
      summaryTone = "var(--muted)";
    } else if (evh.status === "awaiting_response") {
      summaryBadge = tr("MCP Events 等待认领", "MCP Events awaiting claim");
      summaryTone = "var(--ok, #16a34a)";
    } else {
      summaryBadge = tr("MCP Events 实时提醒已连接", "MCP Events connected");
      summaryTone = "var(--ok, #16a34a)";
    }
  } else if (hasImessageWake) {
    summaryBadge = wakeHealth?.status === "degraded"
      ? tr("Mac 信息提醒异常", "Mac iMessage wake degraded")
      : tr("Mac 信息提醒", "Mac iMessage wake");
    summaryTone = wakeHealth?.status === "degraded" ? "var(--warn, #b26a00)" : "var(--ok, #16a34a)";
  } else if (hasWebhook) {
    summaryBadge = tr("Webhook 提醒", "Webhook notifications");
    summaryTone = "var(--muted)";
  } else if (evh?.status === "expired") {
    summaryBadge = tr("MCP Events 已过期", "MCP Events expired");
    summaryTone = "var(--warn, #b26a00)";
  } else if (evh?.status === "revoked") {
    summaryBadge = tr("MCP Events 已停止", "MCP Events stopped");
    summaryTone = "var(--muted)";
  } else if (mcpEventsPreferred) {
    summaryBadge = tr("MCP Events（待订阅）", "MCP Events (not subscribed)");
    summaryTone = "var(--muted)";
  }

  const defaultOpen = Boolean(
    (groupOnly && !hasWebhook) ||
      hasImessageWake ||
      wakeHealth?.status === "degraded" ||
      evh?.status === "degraded" ||
      evh?.status === "expired"
  );

  return {
    curWake,
    hasImessageWake,
    hasWebhook,
    evh,
    hasMcpEventsActive,
    hasMcpEventsNotice,
    showMcpEventsOption,
    wakeHealth,
    mode,
    showWebhookFields,
    summaryBadge,
    summaryTone,
    defaultOpen,
  };
}

export function renderAgentDrawer(root, refreshFn) {
  const agent = store.selectedAgentId ? getAgentById(store.selectedAgentId) : null;
  if (!agent) {
    root.innerHTML = "";
    return;
  }

  const en = isEn();
  const tasks = (store.state?.tasks || []).filter((t) => t.to_agent_id === agent.id).slice(0, 8);
  const isDeviceWorker = agent.kind === "device-worker";
  const isScript = isScriptAgent(agent);
  const scriptArgEntries = isScript && agent.args_schema && typeof agent.args_schema === "object"
    ? Object.entries(agent.args_schema)
    : [];
  // 远端 device-worker 的设备同步字段由服务端下发 readonly_fields，前端只按其声明式禁用。
  const readonlyFields = new Set(Array.isArray(agent.readonly_fields) ? agent.readonly_fields : []);
  const ro = (field) => (readonlyFields.has(field) ? "disabled" : "");
  const syncHint = readonlyFields.size
    ? `<div class="muted" style="font-size:12px;padding:6px 8px;background:var(--bg);border-radius:6px">${
        isScript
          ? en
            ? `This script shortcut runs on "${escapeHtml(agent.device_name || "host device")}". Edit it there via your local AI assistant or the ah workers CLI; only private notes can be edited here.`
            : `该快捷命令运行在「${escapeHtml(agent.device_name || "所属电脑")}」上，需在该电脑由本机 AI 助手或 ah workers 命令修改，中台仅可编辑私人备注。`
          : en
            ? `Locked fields are managed by workers.json on ${escapeHtml(agent.device_name || "host device")}. Edit them on that computer; only notes, default model, and thinking level can be edited here.`
            : `带锁定的字段由 ${escapeHtml(agent.device_name || "所属电脑")} 上的 workers.json 管理，请在该电脑上修改，中台仅可编辑备注、默认模型与思考等级。`
      }</div>`
    : "";
  const localApprovalLocked = agent.metadata?.local_approval_policy === "always";
  const scriptApprovalEffective = isScript && (localApprovalLocked || agent.approval_policy === "always" || agent.approval_policy === "risk")
    ? "always"
    : "never";
  const legacyAiApprovalAlways = !isScript && agent.approval_policy === "always";
  const legacyAiLocalApproval = !isScript && localApprovalLocked;
  const drawerScriptAiGuide = en
    ? `Please help me update the script shortcut "${agent.worker_key || agent.name}" on ${agent.is_local_worker ? "this computer" : `device "${agent.device_name || agent.device_id || "the target computer"}"`} (if you need to add parameters or trim output fields, keep a thin script under ~/.a2a-hub/scripts/ and test it with: ah workers add --kind script --key ${agent.worker_key || "<key>"} ... --test).`
    : `请帮我修改${agent.is_local_worker ? "本机" : `电脑「${agent.device_name || agent.device_id || "对应电脑"}」`}的快捷命令「${agent.worker_key || agent.name}」（如需加参数或裁剪返回字段，可在 ~/.a2a-hub/scripts/ 维护薄脚本，并用 ah workers add --kind script --key ${agent.worker_key || "<key>"} ... --test 试跑校验后保存）。`;
  const oauthGrants = !isDeviceWorker && Array.isArray(agent.oauth_grants) ? agent.oauth_grants : [];
  const tplMeta = !isDeviceWorker ? (store.templates || []).find((t) => t.id === agent.platform) : null;
  const isMcpTemplate = tplMeta?.connect_mode === "mcp";
  const showOAuthSection = !isDeviceWorker && (oauthGrants.length > 0 || isMcpTemplate);
  const notifyState = !isDeviceWorker
    ? resolveAgentNotifySectionState(agent, {
        isMcpTemplate,
        mcpEventsPreferred: agent.platform === "chatgpt-dot",
      })
    : null;
  const parentDev = isDeviceWorker
    ? (store.state?.devices || []).find((d) => d.id === agent.device_id)
    : null;
  const avail = resolveAgentAvailability(agent, {
    device: parentDev,
    devices: store.state?.devices || [],
    tasks: store.state?.tasks || [],
  });
  const drawerStatusMeta = [
    en ? `Last active: ${formatRelativeTime(agent.last_seen_at)}` : `最后活跃：${formatRelativeTime(agent.last_seen_at)}`,
    avail.label,
    avail.canDispatch && !avail.canStartNow && avail.waitReason ? avail.waitReason : "",
  ].filter(Boolean).join(" · ");
  // 严格区分中台显式配置与终端探测默认值：未配置时表单值为空，避免打开保存静默锁死终端默认模型。
  const configuredModel = agentConfiguredModel(agent);
  const detectedModel = String(agent.detected_model || "").trim();
  const modelOptions = normalizeModelPickerEntries(Array.isArray(agent.model_catalog) ? agent.model_catalog : []);
  const allowCustomModel = isAgentSuggestedCatalog(agent);
  const agentConstraints = Array.isArray(agent.constraints) ? agent.constraints.filter((c) => c && c.message) : [];
  const modelEmptyLabel = agentDefaultModelOptionLabel(agent, { forDrawer: true });
  const thinkingEmptyLabel = agent.default_thinking
    ? en
      ? `Use default (${agent.default_thinking})`
      : `跟随默认（${agent.default_thinking}）`
    : tr("跟随默认", "Use default");
  const canProbeModels = !isScript && Boolean(agent.can_refresh_models || isDeviceWorker);
  const curThinking = String(agent.default_thinking || "").trim();
  // 动态计算当前助手是否明确不支持思考等级，避免刷新模型目录后 submit 闭包仍读取旧布尔值。
  const isDrawerThinkingUnsupported = (targetAgent) =>
    Boolean(
      targetAgent?.thinking_supported === false ||
        (targetAgent?.thinking_supported === undefined &&
          targetAgent?.kind === "device-worker" &&
          !isAgentSuggestedCatalog(targetAgent) &&
          Array.isArray(targetAgent?.thinking_levels) &&
          targetAgent.thinking_levels.length === 0)
    );
  const previewModel = isDeviceWorker ? configuredModel : (configuredModel || detectedModel);
  const thinkingState = resolveThinkingControlState(agent, previewModel);
  const initialThinkingSelection = resolveThinkingSelectionState({
    agent,
    model: previewModel,
    value: curThinking,
    state: thinkingState,
  });
  const initialHasSavedConflict = Boolean(isDeviceWorker && curThinking && !initialThinkingSelection.valid && !thinkingState.embedded);
  const initialModelHint = resolveDrawerModelHint(agent, configuredModel);
  const initialModelHintClass =
    initialModelHint.tone === "warning"
      ? "error-banner"
      : initialModelHint.tone === "muted"
        ? "muted"
        : "error-banner hidden";

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer-panel">
        <div class="row-between" style="margin-bottom:14px">
          <div class="row" style="min-width:0;gap:12px">
            ${agentAvatar(agent, { size: "xl" })}
            <div style="min-width:0">
              <h2 style="margin:0;font-size:18px" class="truncate">${escapeHtml(agent.name)}</h2>
              <div class="muted mono truncate">${escapeHtml(agent.id)} · ${escapeHtml(agentSourceLabel(agent))}</div>
            </div>
          </div>
          <button class="btn btn-ghost btn-sm" id="drawer-close-btn">${tr("关闭", "Close")}</button>
        </div>

        <div class="row-between card" style="padding:10px 14px;margin-bottom:14px" data-drawer-status>
          <div>
            <div style="font-weight:600">${
              !isDeviceWorker && agent.needs_reconnect
                ? `${tr("待重新连接", "Reconnect required")} <span class="pill pill-warning" style="margin-left:6px">${tr("待重新连接", "Reconnect required")}</span>`
                : avail.isPaused
                  ? (!(agent.manually_paused === true || (agent.manually_paused === undefined && agent.enabled === false))
                      ? tr("所属电脑已暂停接单", "Host device is paused")
                      : tr("当前已暂停接单", "Paused"))
                  : tr("当前已启用接单", "Active")
            }</div>
            <div class="muted" style="font-size:12px">${escapeHtml(drawerStatusMeta)}</div>
          </div>
          ${(() => {
            const manuallyPaused = Boolean(
              agent.manually_paused === true ||
              (agent.manually_paused === undefined && agent.enabled === false)
            );
            return `<button class="btn btn-sm ${manuallyPaused ? "btn-primary" : "btn-secondary"}" id="drawer-toggle-enabled">
            ${manuallyPaused ? tr("恢复启用", "Resume") : tr("暂停 Agent", "Pause agent")}
          </button>`;
          })()}
        </div>

        ${
          !isDeviceWorker && agent.needs_reconnect
            ? `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);border-color:var(--warn, #b26a00)" data-agent-needs-reconnect-note>
                <div style="font-weight:600;font-size:12px;color:var(--warn, #b26a00)">${tr("需要重新授权或重设连接密码", "Re-authorization or new token required")}</div>
                <div class="muted" style="font-size:12px">${
                  isMcpTemplate
                    ? tr(
                        "迁移后原有 OAuth 授权与访问令牌已清空。请在下方查看 MCP 接入说明，让客户端重新完成 OAuth 授权即可恢复连接。",
                        "Previous OAuth grants and tokens were cleared during migration. Open the MCP setup guide below and re-authorize from your client."
                      )
                    : tr(
                        "迁移后原有访问令牌与 OAuth 授权已清空。请点击下方「重设密码」生成新令牌，或重新完成 MCP OAuth 授权。",
                        "Previous access tokens and OAuth grants were cleared during migration. Click Reset token below or re-authorize over MCP OAuth."
                      )
                }</div>
              </div>`
            : ""
        }

        ${
          agent.command_error || agent.metadata?.command_error
            ? `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px;color:var(--danger, #c62828)">${tr("本地启动命令不可执行", "Local launch command is not executable")}</div>
                <div style="font-size:12px;word-break:break-word">${escapeHtml(agent.command_error || agent.metadata?.command_error)}</div>
              </div>`
            : ""
        }

        ${renderT3NativeControlSection(agent)}

        ${(() => {
          const rawCooldowns = Array.isArray(agent.provider_cooldowns) ? agent.provider_cooldowns : [];
          const items = rawCooldowns
            .map((cd) => {
              if (!cd || typeof cd !== "object") return null;
              const isAuth = String(cd.error_class || "").trim().toLowerCase() === "auth_expired";
              const isEstimated = Boolean(cd.estimated);
              // 中台内部估算退避时间不得写成服务方额度恢复承诺，auth_expired 亦无自动恢复时间。
              const safeCd = isEstimated || isAuth ? { ...cd, reset_at: null } : cd;
              const label = formatCooldownLabel(safeCd);
              if (!label) return null;
              const rawReason = String(cd.reason || "").trim();
              const safeReason = rawReason ? redactSensitiveDisplayText(rawReason) : "";
              const title = isAuth
                ? en
                  ? `${label} (sign in or re-authorize on this device)`
                  : `${label}（需在本机重新登录或授权）`
                : isEstimated
                  ? en
                    ? `${label} (no provider reset time given; hub is temporarily backing off — quota may not be restored yet)`
                    : `${label}（未提供服务方恢复时间，当前为中台暂缓重试，不代表额度已恢复）`
                  : safeCd.reset_at
                    ? (safeReason || label)
                    : en
                      ? `${label} (no provider reset time given)`
                      : `${label}（未提供服务方恢复时间）`;
              return { label, title, isAuth, isEstimated, hasExplicitReset: !isAuth && !isEstimated && Boolean(safeCd.reset_at) };
            })
            .filter(Boolean);
          if (!items.length) return "";
          const hasUnknownReset = items.some((it) => !it.isAuth && !it.hasExplicitReset);
          return `<div class="stack-sm card" data-agent-cooldown-panel style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px">${tr("提供方冷却与授权提醒", "Provider Cooldowns & Auth Alerts")}</div>
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  ${items
                    .map(
                      (it) =>
                        `<span class="pill ${it.isAuth ? "pill-danger" : "pill-warning"}" title="${escapeHtml(it.title)}">⏳ ${escapeHtml(it.label)}</span>`
                    )
                    .join("")}
                </div>
                <div class="muted" style="font-size:11px">${tr("仅对应渠道受限；如该助手还有其他可用模型或渠道，仍可正常使用。", "Only the affected channel is limited; other available models or channels on this agent still work.")}${hasUnknownReset ? tr("未标明恢复时间的渠道暂无法确认恢复时间，仅由中台暂缓重试。", " Channels without a reset time are temporarily backed off by the hub.") : ""}</div>
              </div>`;
        })()}

        ${
          agentConstraints.length
            ? `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px">${tr("节点运行限制与提醒", "Agent Restrictions & Notices")}</div>
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  ${agentConstraints
                    .map(
                      (c) =>
                        `<span class="pill ${c.severity === "blocking" ? "pill-danger" : "pill-warning"}">${c.severity === "blocking" ? tr("阻断派单：", "Blocking: ") : tr("提醒：", "Notice: ")}${escapeHtml(c.message)}</span>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        ${
          legacyAiApprovalAlways || legacyAiLocalApproval
            ? `<div class="row-between card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);border-color:var(--warn, #b26a00);gap:10px;flex-wrap:wrap" data-agent-legacy-approval-note>
                <div style="min-width:0;font-size:12px">
                  <div style="font-weight:600;color:var(--warn, #b26a00)">${tr("当前处于「每次执行前确认」状态", "Pre-run approval is currently active")}</div>
                  <div class="muted" style="margin-top:2px">${
                    legacyAiApprovalAlways && legacyAiLocalApproval
                      ? tr("中台与本机 workers.json 均设置了每次执行前确认；可先关闭中台设置，如需彻底取消请同时清理本机 workers.json 的 approval_policy。", "Both the Hub and local workers.json require approval before every run; clear Hub first and remove approval_policy in local workers.json to disable completely.")
                      : legacyAiApprovalAlways
                        ? tr("AI 助手默认直接执行（「执行前问我」仅针对固定脚本）；点击右侧按钮即可恢复直接执行。", "AI agents run directly by default (pre-run approval is meant for fixed scripts). Click the button to restore direct execution.")
                        : tr("本机 workers.json 配置了每次执行前确认规则；如需恢复直接执行，请在该电脑 workers.json 中移除 approval_policy。", "Local workers.json requires approval before every run. Remove approval_policy in workers.json on that computer to restore direct execution.")
                  }</div>
                </div>
                ${legacyAiApprovalAlways ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-reset-approval-btn">${tr("恢复直接执行", "Restore direct run")}</button>` : ""}
              </div>`
            : ""
        }

        <form id="drawer-agent-form" class="stack-md">
          ${syncHint}
          <label class="field">
            <span>${tr("显示名称", "Display name")}</span>
            <input type="text" name="name" value="${escapeHtml(agent.name)}" required ${ro("name")} />
          </label>
          <label class="field">
            <span>${tr("擅长做什么（展示在卡片正面，方便一眼选对它）", "What it's good at (shown on the card)")}</span>
            <textarea name="summary" rows="2" ${ro("summary")}>${escapeHtml(agent.summary || "")}</textarea>
          </label>
          <label class="field">
            <span>${tr("私人备注（仅自己可见）", "Private note (only visible to you)")}</span>
            <input type="text" name="note" value="${escapeHtml(agent.note || "")}" placeholder="${tr("例如：高费用模型慎用 / 仅工作时间运行", "e.g. Expensive model — use selectively / business hours only")}" />
          </label>
          ${
            isScript
              ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
                  <div class="field">
                    <span class="muted" style="font-size:12px">${tr("运行类型", "Type")}</span>
                    <div style="padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);font-size:13px">${tr("快捷命令（固定脚本 · 零 Token）", "Script shortcut (Fixed script · Zero tokens)")}</div>
                  </div>
                  <label class="field">
                    <span>${tr("执行前问我（安全确认）", "Ask before running")}</span>
                    <select name="approval_policy" ${localApprovalLocked ? "disabled" : ro("approval_policy")}>
                      <option value="never" ${scriptApprovalEffective === "never" ? "selected" : ""}>${tr("直接执行（推荐用于只读查询/通知）", "Run directly (recommended for read-only/notifications)")}</option>
                      <option value="always" ${scriptApprovalEffective === "always" ? "selected" : ""}>${tr("每次执行前都问我（推荐用于修改/重启/发送等写操作）", "Ask before every run (recommended for writes/restarts/sends)")}</option>
                    </select>
                    ${localApprovalLocked ? `<span class="muted" style="font-size:11px">${tr("本机规则要求每次执行前确认", "Required by local rule")}</span>` : ""}
                  </label>
                </div>`
              : `<label class="field">
                  <span>${tr("角色分工", "Role")}</span>
                  <select name="role" ${ro("role")}>
                    <option value="worker" ${agent.role === "worker" ? "selected" : ""}>${tr("执行 Agent（专注干活）", "Worker (executes tasks)")}</option>
                    <option value="leader" ${agent.role === "leader" ? "selected" : ""}>${tr("总管 Agent（可给别人派活）", "Leader (can delegate to others)")}</option>
                  </select>
                </label>`
          }
          ${
            isScript
              ? `<div class="stack-sm card" style="padding:10px 12px;background:var(--bg)">
                  <div class="row-between">
                    <strong style="font-size:12px">${tr("允许的参数白名单（args_schema）", "Allowed parameters (args_schema)")}</strong>
                    <span class="muted mono" style="font-size:11px">${tr("输出: ", "Output: ")}${escapeHtml(agent.output_mode || agent.metadata?.output_mode || "json")}</span>
                  </div>
                  ${
                    scriptArgEntries.length
                      ? `<div class="stack-sm">${scriptArgEntries
                          .map(([k, spec]) => {
                            const extra = [
                              spec?.type || "string",
                              spec?.required ? tr("必填", "required") : tr("可选", "optional"),
                              Array.isArray(spec?.enum) ? `${tr("可选值: ", "values: ")}${spec.enum.join("/")}` : "",
                              spec?.default !== undefined ? `${tr("默认: ", "default: ")}${spec.default}` : "",
                            ].filter(Boolean).join(" · ");
                            return `<div style="font-size:12px"><span class="mono" style="font-weight:600">${escapeHtml(k)}</span> <span class="muted">(${escapeHtml(extra)})</span>${spec?.description ? `<div class="muted" style="font-size:11px">${escapeHtml(spec.description)}</div>` : ""}</div>`;
                          })
                          .join("")}</div>`
                      : `<div class="muted" style="font-size:12px">${tr("无参数（点运行直接执行）。如需补充或调整输入参数，可复制下方引导语让本机 AI 助手帮你配置。", "No parameters (runs immediately). To add or adjust inputs, copy the prompt below for your local AI assistant.")}</div>`
                  }
                  <div class="row-between" style="gap:8px;margin-top:6px;padding-top:8px;border-top:1px solid var(--border)">
                    <span class="muted" style="font-size:11px">${tr("不懂命令行？复制这句话让本机 AI 助手帮你建/改参数", "Prefer not to use the CLI? Copy this prompt for your local AI assistant")}</span>
                    <button type="button" class="btn btn-secondary btn-sm" id="drawer-copy-script-ai-guide">${tr("复制引导语", "Copy prompt")}</button>
                  </div>
                </div>`
              : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
                  <div class="field">
                    <div class="row-between" style="gap:6px">
                      <label for="${modelOptions.length && !allowCustomModel ? "drawer-default-model-select" : "drawer-default-model"}" style="font-weight:550;color:var(--muted);font-size:12px">${tr("默认模型", "Default model")}</label>
                      ${
                        canProbeModels
                          ? `<button type="button" class="btn btn-ghost btn-sm" id="drawer-probe-models" style="padding:1px 6px;font-size:11px;height:auto">${tr("刷新模型", "Refresh models")}</button>`
                          : ""
                      }
                    </div>
                    <div id="drawer-default-model-box">
                      ${renderModelPicker({
                        selectId: "drawer-default-model-select",
                        inputId: "drawer-default-model",
                        inputName: "default_model",
                        value: configuredModel,
                        options: modelOptions,
                        emptyLabel: modelEmptyLabel,
                        allowCustom: allowCustomModel,
                      })}
                    </div>
                    <div id="drawer-default-model-invalid" class="${initialModelHintClass}" style="font-size:11px;${initialModelHint.tone === "warning" ? "padding:6px 8px;" : ""}margin-top:6px">
                      ${escapeHtml(initialModelHint.text)}
                    </div>
                  </div>
                  <div id="drawer-default-thinking-box" class="field ${thinkingState.visible || initialHasSavedConflict ? "" : "hidden"}">
                    <label for="drawer-default-thinking" style="font-weight:550;color:var(--muted);font-size:12px">${tr("默认思考等级", "Default thinking level")}</label>
                    ${renderThinkingSelect({
                      selectId: "drawer-default-thinking",
                      name: "default_thinking",
                      value: initialThinkingSelection.value,
                      state: thinkingState,
                      emptyLabel: thinkingEmptyLabel,
                      agent,
                      model: previewModel,
                      allowSavedExtended: initialThinkingSelection.savedAllowed,
                      conflictPlaceholder: initialHasSavedConflict,
                      incompatibleValue: initialThinkingSelection.incompatibleValue,
                    })}
                    ${
                      initialHasSavedConflict
                        ? `<div data-thinking-warning class="muted" style="font-size:11px;color:var(--warning);margin-top:4px">${escapeHtml(
                            tr(
                              `已保存的思考等级「${curThinking}」与当前目录冲突；仅改备注不会清除原设置，如需生效请重新选择档位或切回「跟随默认」`,
                              `Saved thinking level "${curThinking}" conflicts with the current catalog; editing notes alone keeps it unchanged—pick a level or switch back to "Use default" to update`
                            )
                          )}</div>`
                        : thinkingState.suggested && thinkingState.hint
                          ? `<div class="muted" style="font-size:11px;margin-top:4px">${escapeHtml(thinkingState.hint)}</div>`
                          : ""
                    }
                  </div>
                </div>`
          }

          <details class="adv-details" ${!isDeviceWorker && notifyState?.defaultOpen ? "open" : ""}>
            <summary>${
              !isDeviceWorker
                ? `${tr("新任务提醒与高级连接设置", "New Task Alerts & Advanced Connection")}<span data-notify-summary-badge style="font-weight:500;margin-left:8px;font-size:12px;color:${notifyState.summaryTone}">· ${escapeHtml(notifyState.summaryBadge)}</span>`
                : tr("高级连接与运行设置", "Advanced Connection & Runtime Settings")
            }</summary>
            <div class="stack-md">
              ${
                !isDeviceWorker
                  ? (() => {
                      const {
                        curWake,
                        hasMcpEventsNotice,
                        showMcpEventsOption,
                        showWebhookFields,
                        wakeHealth,
                        mode: initialNotifyMode,
                      } = notifyState;
                      const devicesList = store.state?.devices || [];
                      const macDevices = devicesList.filter((d) => d.platform === "darwin" || /darwin|mac/i.test(String(d.os_info || "")));
                      const candidateDevices = macDevices.length ? macDevices : devicesList;
                      const curVia = String(curWake?.via || (candidateDevices[0] ? `device:${candidateDevices[0].id}` : ""));
                      const mcpEventsCardHtml = renderMcpEventsStatusCard(agent);
                      return `
                ${initialNotifyMode === "webhook" ? "" : `
                <label class="field">
                  <span>${tr("有新任务时怎么通知它", "How to notify this agent of new tasks")}</span>
                  <select name="wake_mode" id="drawer-wake-mode">
                    ${
                      showMcpEventsOption
                        ? `<option value="mcp_events" ${initialNotifyMode === "mcp_events" ? "selected" : ""}>${tr("MCP Events 实时提醒（客户端自动维护）", "MCP Events live alerts (managed by client)")}</option>`
                        : ""
                    }
                    <option value="poll" ${initialNotifyMode === "poll" ? "selected" : ""}>${tr("定时检查", "Scheduled polling")}</option>
                    <option value="wake" ${initialNotifyMode === "wake" ? "selected" : ""}>${tr("Mac 信息提醒（iMessage 唤醒）", "Mac iMessage wake")}</option>
                  </select>
                </label>
                ${
                  showMcpEventsOption
                    ? `<div id="drawer-mcp-events-fields" class="stack-sm ${initialNotifyMode === "mcp_events" ? "" : "hidden"}">
                        ${
                          mcpEventsCardHtml ||
                          `<div class="card" data-mcp-events-status="pending" style="padding:10px 12px;background:var(--bg);font-size:12px">
                            <div style="font-weight:600;color:var(--muted)">${tr("等待客户端自动订阅（MCP Events）", "Waiting for client subscription (MCP Events)")}</div>
                            <div class="muted" style="margin-top:4px">${
                              agent.role === "leader"
                                ? en
                                  ? `Share the onboarding instructions below with an MCP Events-compatible client (e.g. ChatGPT Dot). Once it subscribes to <span class="mono">inbox.task_ready</span> and <span class="mono">leader.updates_ready</span>, live wake-ups work automatically with no callback URL or secret.`
                                  : `把下方接入说明发给支持 MCP Events 的客户端（如 ChatGPT Dot），自动订阅 <span class="mono">inbox.task_ready</span> 与 <span class="mono">leader.updates_ready</span> 后即可实时唤醒接单并接收子任务回执，无需手动填写回调地址或密钥。`
                                : en
                                  ? `Share the onboarding instructions below with an MCP Events-compatible client (e.g. ChatGPT Dot). Once it subscribes to <span class="mono">inbox.task_ready</span>, live wake-ups work automatically with no callback URL or secret.`
                                  : `把下方接入说明发给支持 MCP Events 的客户端（如 ChatGPT Dot），自动订阅 <span class="mono">inbox.task_ready</span> 后即实时唤醒，无需手动填写回调地址或密钥。`
                            }</div>
                          </div>`
                        }
                      </div>`
                    : ""
                }
                <div id="drawer-poll-fields" class="stack-sm ${initialNotifyMode === "poll" && hasMcpEventsNotice ? "" : "hidden"}">
                  ${hasMcpEventsNotice ? mcpEventsCardHtml : ""}
                </div>
                <div id="drawer-wake-fields" class="stack-sm ${initialNotifyMode === "wake" ? "" : "hidden"}">
                  <label class="field">
                    <span>${tr("由哪台 Mac 发送提醒", "Mac device that sends alerts")}</span>
                    <select name="wake_via" id="drawer-wake-via">
                      ${
                        candidateDevices.length
                          ? candidateDevices
                              .map((d) => {
                                const val = `device:${d.id}`;
                                const capReady = Boolean(d.capabilities?.imessage_wake_enabled);
                                const capLabel = capReady
                                  ? tr(" · 已开启信息提醒", " · iMessage wake enabled")
                                  : tr(" · 可在控制台「设备设置」开启（AH_IMESSAGE_WAKE=1）", " · Enable in Device settings (AH_IMESSAGE_WAKE=1)");
                                const stateTag = en
                                  ? `${d.online ? " (online" : " (offline"}${capLabel})`
                                  : `${d.online ? "（在线" : "（离线"}${capLabel}）`;
                                return `<option value="${escapeHtml(val)}" ${curVia === val ? "selected" : ""}>${escapeHtml(d.name || d.id)}${stateTag}</option>`;
                              })
                              .join("")
                          : `<option value="">${tr("暂无已连接的 Mac 设备", "No Mac devices connected")}</option>`
                      }
                    </select>
                  </label>
                  ${
                    candidateDevices.length
                      ? `<div class="row-between" style="gap:8px">
                          <span class="muted" style="font-size:11px">${tr("可在对应设备的「设备设置」中开关信息提醒并维护联系人白名单", "Toggle iMessage alerts and manage the contact allowlist in that device's settings")}</span>
                          <button type="button" class="btn btn-ghost btn-sm" id="drawer-open-wake-device" style="padding:1px 6px;font-size:11px;height:auto">${tr("打开该 Mac 的设备设置", "Open Mac device settings")}</button>
                        </div>`
                      : ""
                  }
                  <label class="field">
                    <span>${tr("接收提醒的联系人（Apple ID 邮箱或手机号）", "Alert recipient (Apple ID email or phone number)")}</span>
                    <input type="text" name="wake_target" value="${escapeHtml(curWake?.type === "imessage" ? curWake?.target || "" : "")}" placeholder="${tr("例如 +8613800138000 或 bot@icloud.com", "e.g. +14155550123 or bot@icloud.com")}" />
                  </label>
                  <div class="muted" style="font-size:12px">${tr("仅发送简短提醒词，不含任务正文或附件；开启后可把定时检查间隔拉长到 60~240 分钟以节省 Token。", "Sends only a short wake ping with no task content or attachments. Once enabled, you can raise polling intervals to 60–240 min to save tokens.")}</div>
                  ${
                    wakeHealth?.status === "degraded"
                      ? `<div class="card" style="padding:8px 10px;background:var(--bg);font-size:12px;color:var(--warn, #b26a00)">${tr("⚠ 提醒通道异常：", "⚠ Wake channel degraded: ")}${escapeHtml(wakeHealth.last_error || tr("上次提醒未送达或超时未认领", "Last alert was not delivered or went unclaimed"))}</div>`
                      : ""
                  }
                </div>
                `}
                <div id="drawer-webhook-fields" class="stack-sm ${showWebhookFields ? "" : "hidden"}">
                  <label class="field">
                    <span>${agent.platform === "doubao" ? tr("飞书多维表格接收网址（必填）", "Feishu Base webhook URL (required)") : tr("新任务通知网址（Webhook URL，可选）", "New task notification URL (Webhook URL, optional)")}</span>
                    <input type="url" name="webhook_url" ${agent.platform === "doubao" ? "required" : ""} value="${escapeHtml(agent.webhook_url || "")}" placeholder="https://..." />
                  </label>
                  ${agent.platform === "doubao" ? `<div class="muted">${tr(
                    "填飞书多维表格自动化的「接收 Webhook」网址。群机器人地址填在自动化的「发送 HTTP 请求」动作里。启用后让豆包订阅该群的新消息。",
                    "Paste the incoming Feishu Base webhook URL here. Put the group bot URL in the automation’s Send HTTP Request action. Enable it and have Doubao subscribe to new group messages."
                  )}</div>` : ""}
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
                    <label class="field">
                      <span>${tr("签名密钥（留空保持不变）", "Signing secret (leave blank to keep current)")}</span>
                      <input type="password" name="webhook_secret" placeholder="${agent.webhook_has_secret ? (en ? `Configured (${escapeHtml(agent.webhook_secret_masked)})` : `已设置 (${escapeHtml(agent.webhook_secret_masked)})`) : tr("未设置", "Not set")}" />
                    </label>
                    <label class="field">
                      <span>${tr("安全校验请求头", "Signature header")}</span>
                      <input type="text" name="webhook_header" value="${escapeHtml(agent.webhook_header || "X-A2A-Signature")}" />
                    </label>
                  </div>
                </div>
              `;
                    })()
                  : agent.is_local_worker
                    ? `
                <label class="field">
                  <span>${tr("工作目录（保存到本机 workers.json）", "Working directory (saved to local workers.json)")}</span>
                  <input type="text" name="cwd" value="${escapeHtml(agent.worker_config?.cwd || "~")}" />
                </label>
                <label class="field">
                  <span>${tr("启动命令", "Launch command")}</span>
                  <input type="text" name="command" value="${escapeHtml(agent.worker_config?.command || "")}" />
                </label>
                <label class="field">
                  <span>${tr("继续对话命令（可选）", "Resume command (optional)")}</span>
                  <input type="text" name="resume_command" value="${escapeHtml(agent.worker_config?.resume_command || "")}" placeholder="${tr("含 {session} 占位符", "Includes {session} placeholder")}" />
                </label>
              `
                    : `
                <div class="card" style="padding:12px;background:var(--bg)">
                  <div style="font-weight:600;margin-bottom:4px">${tr("所在电脑：", "Host computer: ")}${escapeHtml(parentDev?.name || agent.device_id)}</div>
                  <div class="muted" style="font-size:12px">${en ? `Tools on this computer are configured locally (OS: ${escapeHtml(parentDev?.os_info || "-")}).` : `这台电脑上的工具由该电脑的本地配置维护（系统 ${escapeHtml(parentDev?.os_info || "-")}）。`}</div>
                </div>
              `
              }
            </div>
          </details>

          <div class="row-between">
            <button type="submit" class="btn btn-primary">${tr("保存设置", "Save settings")}</button>
            <div class="row">
              ${!isDeviceWorker && agent.metadata?.wake?.enabled && agent.metadata?.wake?.type === "imessage" ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-test-wake">${tr("发一条测试提醒", "Send test alert")}</button>` : ""}
              ${!isDeviceWorker && agent.webhook_url ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-test-webhook">${tr("测试通知连接", "Test webhook")}</button>` : ""}
              <button type="button" class="btn btn-danger btn-sm" id="drawer-delete-agent">${tr("删除", "Delete")}</button>
            </div>
          </div>
        </form>

        ${agent.kind === "device-worker" ? `<div class="muted" style="font-size:12px;margin-top:16px">${tr("工作区目录设置已整合到对应电脑的「设备详情」抽屉中。", "Workspace root settings have moved into the device details drawer.")}</div>` : ""}

        ${renderAgentTelemetrySection(agent)}

        ${
          !isDeviceWorker
            ? `
          <div class="section-header" style="margin-top:20px">
            <h3 style="margin:0;font-size:14px">${isMcpTemplate ? tr("MCP 接入说明", "MCP Setup Guide") : tr("连接密码与接入说明", "Access Token & Setup Guide")}</h3>
            <div class="row">
              <button class="btn btn-secondary btn-sm" id="drawer-view-onboarding">${tr("查看说明", "View guide")}</button>
              ${isMcpTemplate ? "" : `<button class="btn btn-secondary btn-sm" id="drawer-rotate-token">${tr("重设密码", "Reset token")}</button>`}
            </div>
          </div>
          ${isMcpTemplate ? "" : `<div class="muted mono">${tr("当前密码前缀：", "Current token prefix: ")}${escapeHtml(agent.token_prefix || tr("无", "None"))}</div>`}
          ${agent.platform === "doubao" && !isMcpTemplate && !agent.token_prefix ? `<div class="muted">${tr(
            "此豆包助手还没有 curl 接入密码。切换时点「重设密码」，再把新说明私发给豆包。重设会断开此助手已有的 OAuth 连接。",
            "This Doubao agent has no token for curl yet. To switch, select Reset token and privately send the new guide to Doubao. Resetting revokes existing OAuth connections for this agent."
          )}</div>` : ""}
          <div id="drawer-onboarding-box" class="stack-sm hidden" style="margin-top:10px"></div>
          ${
            showOAuthSection
              ? `
          <div class="section-header" style="margin-top:16px">
            <h3 style="margin:0;font-size:14px">${tr("已授权的 MCP 连接", "Authorized MCP Connections")}</h3>
          </div>
          ${
            oauthGrants.length
              ? `<div class="stack-sm">${oauthGrants
                  .map(
                    (g) => `
                  <div class="row-between card" style="padding:10px 12px;background:var(--bg)">
                    <div style="min-width:0">
                      <div class="truncate" style="font-weight:550">${escapeHtml(g.client_name || g.client_id)}</div>
                      <div class="muted" style="font-size:11px">${
                        en
                          ? `Authorized ${escapeHtml(formatRelativeTime(g.created_at))}${g.last_used_at ? ` · Last used ${escapeHtml(formatRelativeTime(g.last_used_at))}` : ""}`
                          : `授权于 ${escapeHtml(formatRelativeTime(g.created_at))}${g.last_used_at ? ` · 最近活跃 ${escapeHtml(formatRelativeTime(g.last_used_at))}` : ""}`
                      }</div>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-revoke-agent-oauth="${escapeHtml(g.id)}">${tr("断开连接", "Revoke")}</button>
                  </div>
                `
                  )
                  .join("")}</div>`
              : `<div class="muted" style="font-size:12px">${tr("暂无通过 OAuth 授权的连接。在支持登录授权的客户端填入中台 MCP 地址后，可直接在网页绑定此助手。", "No OAuth connections yet. Enter this hub's MCP URL in a compatible client to bind this agent via browser sign-in.")}</div>`
          }
          `
              : ""
          }
        `
            : ""
        }

        <div class="section-header" style="margin-top:22px">
          <h3 style="margin:0;font-size:14px">${tr("最近任务", "Recent Tasks")}</h3>
          <button class="btn btn-sm btn-primary" id="drawer-dispatch-btn">${tr("给它发任务", "Dispatch task")}</button>
        </div>
        ${
          tasks.length
            ? `<div class="stack-sm">${tasks
                .map(
                  (t) => {
                    const isResolvedFail = (t.state === "failed" || t.state === "rejected") && Boolean(t.resolved_at);
                    const failInfo = !isResolvedFail && t.state === "failed" ? resolveTaskFailureInfo(t) : null;
                    const pillCls = isResolvedFail
                      ? ""
                      : failInfo?.isCapacityBlocked
                        ? "pill-warning"
                        : stateTone(t.state);
                    const pillLabel = isResolvedFail
                      ? en
                        ? `${stateLabel(t.state)} · Resolved`
                        : `${stateLabel(t.state)} · 已处理`
                      : failInfo?.isCapacityBlocked || failInfo?.isAuthExpired
                        ? failInfo.label
                        : stateLabel(t.state);
                    return `
              <div class="card" style="padding:10px 12px;cursor:pointer" data-jump-thread="${escapeHtml(t.context_id)}">
                <div class="row-between">
                  <span class="truncate" style="font-weight:550">${escapeHtml(t.title)}</span>
                  <span class="pill ${pillCls}">${escapeHtml(pillLabel)}</span>
                </div>
                <div class="muted" style="font-size:11px;margin-top:3px">${formatRelativeTime(t.updated_at)} · <span class="mono">${escapeHtml(t.id)}</span></div>
              </div>
            `;
                  }
                )
                .join("")}</div>`
            : `<div class="empty-box" style="padding:16px">${tr("暂无分配给该 Agent 的任务", "No tasks assigned to this agent yet")}</div>`
        }
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), () => {
    setState({ selectedAgentId: null });
  });
  root.querySelector("#drawer-close-btn")?.addEventListener("click", () => setState({ selectedAgentId: null }));
  root.querySelector("#drawer-copy-script-ai-guide")?.addEventListener("click", () => {
    copyText(drawerScriptAiGuide, tr("已复制本机 AI 引导语，发给本机 AI 助手即可", "Copied prompt — paste it to your local AI assistant"));
  });

  root.querySelector("#drawer-toggle-enabled")?.addEventListener("click", async () => {
    try {
      const manuallyPaused = Boolean(
        agent.manually_paused === true ||
        (agent.manually_paused === undefined && agent.enabled === false)
      );
      await api.updateAgent(agent.id, { enabled: manuallyPaused });
      showToast(manuallyPaused ? tr("已恢复启用", "Agent resumed") : tr("已暂停该 Agent", "Agent paused"));
      await refreshFn();
      renderAgentDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#drawer-dispatch-btn")?.addEventListener("click", () => {
    setState({
      selectedAgentId: null,
      showDispatchModal: true,
      dispatchPreselect: [agent.id],
      dispatchContextId: "",
    });
  });

  let activeThinkingDraft = curThinking;
  let modelTouched = false;
  let thinkingTouched = false;
  const syncDrawerInvalidHint = (modelDraftVal) => {
    const warnEl = root.querySelector("#drawer-default-model-invalid");
    if (!warnEl) return;
    const hint = resolveDrawerModelHint(agent, modelDraftVal);
    warnEl.textContent = hint.text;
    const isWarn = hint.tone === "warning";
    const isMuted = hint.tone === "muted";
    warnEl.classList?.toggle("error-banner", isWarn);
    warnEl.classList?.toggle("muted", isMuted);
    warnEl.classList?.toggle("hidden", !hint.text);
    if (warnEl.style) warnEl.style.padding = isWarn ? "6px 8px" : "";
  };

  const bindDrawerThinkingSelect = () => {
    root.querySelector("#drawer-default-thinking")?.addEventListener("change", (e) => {
      const nextVal = String(e.target?.value ?? "").trim();
      if (nextVal === SAVED_THINKING_CONFLICT_VALUE) return;
      thinkingTouched = true;
      activeThinkingDraft = nextVal;
      root.querySelector("#drawer-default-thinking-box [data-thinking-warning]")?.remove?.();
    });
  };
  bindDrawerThinkingSelect();

  const syncDrawerThinkingBox = (modelDraftVal, { fromModelChange = false } = {}) => {
    syncDrawerInvalidHint(modelDraftVal);
    const tBox = root.querySelector("#drawer-default-thinking-box");
    const curSel = root.querySelector("#drawer-default-thinking");
    if (curSel && !curSel.disabled) {
      const selVal = String(curSel.value ?? "").trim();
      if (selVal !== SAVED_THINKING_CONFLICT_VALUE) activeThinkingDraft = selVal;
    }
    const draftModel = String(modelDraftVal || "").trim();
    const effectivePreviewModel = isDeviceWorker ? draftModel : (draftModel || String(agent.detected_model || "").trim());
    const nextState = resolveThinkingControlState(agent, effectivePreviewModel);
    const selState = resolveThinkingSelectionState({
      agent,
      model: effectivePreviewModel,
      value: activeThinkingDraft,
      state: nextState,
    });
    let warningText = "";
    let showConflict = false;
    if (activeThinkingDraft && !selState.valid) {
      if (fromModelChange) {
        activeThinkingDraft = "";
        warningText = selState.warning;
      } else {
        showConflict = Boolean(isDeviceWorker && activeThinkingDraft && !nextState.embedded);
        warningText = showConflict
          ? tr(
              `已保存的思考等级「${activeThinkingDraft}」与当前目录冲突；仅改备注不会清除原设置，如需生效请重新选择档位或切回「跟随默认」`,
              `Saved thinking level "${activeThinkingDraft}" conflicts with the current catalog; editing notes alone keeps it unchanged—pick a level or switch back to "Use default" to update`
            )
          : selState.warning;
      }
    }
    if (!tBox) return;
    tBox.classList?.toggle("hidden", !nextState.visible && !warningText);
    const nextThinkingEmpty = agent.default_thinking
      ? isEn()
        ? `Use default (${agent.default_thinking})`
        : `跟随默认（${agent.default_thinking}）`
      : tr("跟随默认", "Use default");
    tBox.innerHTML = `
      <label for="drawer-default-thinking" style="font-weight:550;color:var(--muted);font-size:12px">${tr("默认思考等级", "Default thinking level")}</label>
      ${renderThinkingSelect({
        selectId: "drawer-default-thinking",
        name: "default_thinking",
        value: selState.value,
        state: nextState,
        emptyLabel: nextThinkingEmpty,
        agent,
        model: effectivePreviewModel,
        allowSavedExtended: selState.savedAllowed,
        conflictPlaceholder: showConflict,
        incompatibleValue: selState.incompatibleValue,
      })}
      ${warningText ? `<div data-thinking-warning class="muted" style="font-size:11px;color:var(--warning);margin-top:4px">${escapeHtml(warningText)}</div>` : nextState.suggested && nextState.hint ? `<div class="muted" style="font-size:11px;margin-top:4px">${escapeHtml(nextState.hint)}</div>` : ""}
    `;
    bindDrawerThinkingSelect();
  };

  const bindDrawerModelControl = () => {
    bindModelPicker({
      root,
      selectId: "drawer-default-model-select",
      inputId: "drawer-default-model",
      onChange: (val) => {
        modelTouched = true;
        syncDrawerThinkingBox(val, { fromModelChange: true });
      },
    });
  };
  bindDrawerModelControl();

  root.querySelector("#drawer-probe-models")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn) btn.disabled = true;
    try {
      const res = await api.probeWorkerModels(agent.device_id, agent.worker_key);
      if (res?.local === false || res?.queued) {
        showToast(res?.online ? tr("已通知远端电脑刷新模型，几秒后自动同步", "Requested model refresh on the remote device; will sync in a few seconds") : tr("远端电脑当前离线，将在下次上线后自动刷新", "Remote device is offline; models will refresh automatically when it reconnects"));
        return;
      }
      if (Array.isArray(res?.models)) agent.models = res.models;
      if (Array.isArray(res?.model_catalog)) agent.model_catalog = res.model_catalog;
      if (res?.capabilities_reported !== undefined) agent.capabilities_reported = Boolean(res.capabilities_reported);
      if (res?.detected_model !== undefined) agent.detected_model = String(res.detected_model || "").trim();
      if (res?.detected_thinking !== undefined) agent.detected_thinking = String(res.detected_thinking || "").trim();
      if (Array.isArray(res?.thinking_levels)) agent.thinking_levels = res.thinking_levels;
      if (res?.thinking_supported !== undefined) agent.thinking_supported = Boolean(res.thinking_supported);
      if (Array.isArray(res?.cli_thinking_levels)) agent.cli_thinking_levels = res.cli_thinking_levels;
      else if (res?.catalog_mode !== undefined) delete agent.cli_thinking_levels;
      if (res?.default_model_invalid !== undefined) agent.default_model_invalid = Boolean(res.default_model_invalid);
      if (res?.catalog_mode !== undefined) {
        agent.catalog_mode = res.catalog_mode;
        agent.metadata = { ...(agent.metadata || {}) };
        if (res.catalog_mode) agent.metadata.catalog_mode = res.catalog_mode;
        else delete agent.metadata.catalog_mode;
      }

      const cnt = Number(res?.probed_count ?? res?.models?.length ?? 0);
      // 保留用户在抽屉表单里尚未保存的草稿（空草稿绝不硬填成 detected_model）
      const modelEl = root.querySelector("#drawer-default-model-select") || root.querySelector("#drawer-default-model");
      const curDraftVal = String(modelEl ? modelEl.value : configuredModel).trim();
      const nextModels = normalizeModelPickerEntries(Array.isArray(agent.model_catalog) ? agent.model_catalog : []);
      const nextAllowCustom = isAgentSuggestedCatalog(agent);
      const box = root.querySelector("#drawer-default-model-box");
      if (box) {
        box.innerHTML = renderModelPicker({
          selectId: "drawer-default-model-select",
          inputId: "drawer-default-model",
          inputName: "default_model",
          value: curDraftVal,
          options: nextModels,
          emptyLabel: agentDefaultModelOptionLabel(agent, { forDrawer: true }),
          allowCustom: nextAllowCustom,
        });
        bindDrawerModelControl();
        syncDrawerThinkingBox(curDraftVal);
      }
      showToast(cnt > 0 ? (isEn() ? `Refreshed ${cnt} available ${cnt === 1 ? "model" : "models"}` : `已刷新 ${cnt} 个可用模型`) : tr("已同步最新模型列表", "Synced latest model list"));
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  root.querySelector("#drawer-reset-approval-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn) btn.disabled = true;
    try {
      await api.updateAgent(agent.id, { approval_policy: "never" });
      showToast(tr("已恢复直接执行", "Restored direct execution"));
      await refreshFn();
      renderAgentDrawer(root, refreshFn);
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err.message || tr("恢复直接执行失败", "Failed to restore direct execution"), true);
    }
  });

  root.querySelector("#drawer-agent-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submittedModel = String(fd.get("default_model") || "").trim();
    const effectivePreviewModel = isDeviceWorker ? submittedModel : (submittedModel || String(agent.detected_model || "").trim());
    const submitThinkingState = resolveThinkingControlState(agent, effectivePreviewModel);
    const currentThinkingUnsupported = isDrawerThinkingUnsupported(agent);
    const savedModel = agentConfiguredModel(agent);
    const rawThinkingEntry = fd.get("default_thinking");
    const rawSubmittedThinking = String(rawThinkingEntry ?? "").trim();
    const explicitClearSavedConflict = Boolean(
      isDeviceWorker &&
        curThinking &&
        thinkingTouched &&
        rawThinkingEntry !== null &&
        rawSubmittedThinking === "" &&
        activeThinkingDraft === ""
    );
    const keepSavedConflictUntouched = Boolean(
      isDeviceWorker &&
        !modelTouched &&
        !thinkingTouched &&
        submittedModel === savedModel &&
        rawSubmittedThinking === SAVED_THINKING_CONFLICT_VALUE
    );
    const liveSel = resolveThinkingSelectionState({
      agent,
      model: effectivePreviewModel,
      value: activeThinkingDraft,
      state: submitThinkingState,
    });
    const omitUntouchedConflict = Boolean(
      keepSavedConflictUntouched ||
        (isDeviceWorker && !modelTouched && !thinkingTouched && submittedModel === savedModel && curThinking && !liveSel.valid)
    );
    const rawApprovalPolicy = fd.get("approval_policy");
    const patch = {
      name: String(fd.get("name") || "").trim(),
      summary: String(fd.get("summary") || "").trim(),
      note: String(fd.get("note") || "").trim(),
      ...(isScript && !localApprovalLocked && rawApprovalPolicy !== null
        ? { approval_policy: String(rawApprovalPolicy || "never") }
        : {}),
      ...(!isScript
        ? {
            role: String(fd.get("role") || "worker"),
            ...(omitUntouchedConflict
              ? {}
              : {
                  default_model: submittedModel,
                  // 工具本身不支持思考等级时默认不覆写清空，避免误清；
                  // 仅机主主动将已有冲突切回「跟随默认」时明确提交空字符串清除。
                  ...((!currentThinkingUnsupported || explicitClearSavedConflict) &&
                  rawSubmittedThinking !== SAVED_THINKING_CONFLICT_VALUE
                    ? {
                        default_thinking:
                          submitThinkingState.visible && submitThinkingState.supported
                            ? rawSubmittedThinking
                            : "",
                      }
                    : {}),
                }),
          }
        : {}),
    };
    // 只读的同步字段不提交，避免远端 device-worker 因全量 payload 被服务端拒绝。
    for (const field of readonlyFields) delete patch[field];
    if (!isDeviceWorker) {
      const wakeMode = String(fd.get("wake_mode") || "poll").trim();
      patch.webhook_url = String(fd.get("webhook_url") || "").trim();
      patch.webhook_header = String(fd.get("webhook_header") || "X-A2A-Signature").trim();
      const sec = String(fd.get("webhook_secret") || "");
      if (sec) patch.webhook_secret = sec;
      if (wakeMode === "wake") {
        patch.wake = {
          enabled: true,
          type: "imessage",
          via: String(fd.get("wake_via") || "").trim(),
          target: String(fd.get("wake_target") || "").trim(),
        };
      } else {
        patch.wake = { enabled: false };
      }
    } else if (agent.is_local_worker) {
      patch.cwd = String(fd.get("cwd") || "").trim();
      patch.command = String(fd.get("command") || "").trim();
      if (!isScript) patch.resume_command = String(fd.get("resume_command") || "").trim();
    }
    try {
      await api.updateAgent(agent.id, patch);
      showToast(tr("已保存配置", "Settings saved"));
      await refreshFn();
      renderAgentDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const syncDrawerWakeUi = () => {
    const modeSel = root.querySelector("#drawer-wake-mode");
    if (!modeSel) return;
    const modeVal = String(modeSel.value || "poll");
    const hasWhVal = Boolean(String(root.querySelector('input[name="webhook_url"]')?.value || "").trim());
    root.querySelector("#drawer-mcp-events-fields")?.classList.toggle("hidden", modeVal !== "mcp_events");
    root.querySelector("#drawer-poll-fields")?.classList.toggle("hidden", !(modeVal === "poll" && notifyState?.hasMcpEventsNotice));
    root.querySelector("#drawer-wake-fields")?.classList.toggle("hidden", modeVal !== "wake");
    root.querySelector("#drawer-webhook-fields")?.classList.toggle("hidden", modeVal === "mcp_events" && !hasWhVal);
  };
  root.querySelector("#drawer-wake-mode")?.addEventListener("change", syncDrawerWakeUi);
  root.querySelector("#drawer-open-wake-device")?.addEventListener("click", () => {
    const viaVal = String(root.querySelector("#drawer-wake-via")?.value || "").trim();
    const devId = viaVal.startsWith("device:") ? viaVal.slice("device:".length).trim() : "";
    if (!devId) return;
    setState({ selectedDeviceId: devId, selectedAgentId: null, showSettingsDrawer: false, selectedScheduleKey: null });
  });

  const wakeTestHint = (err) => {
    const code = String(err?.code || err?.error_code || "").trim();
    if (code === "disabled") {
      return tr(
        "这台 Mac 还没打开信息提醒。可在控制台「设备设置」开启，或在 app.env 设置 AH_IMESSAGE_WAKE=1 并填写允许接收的联系人。",
        "iMessage wake is not enabled on this Mac. Turn it on in Device settings, or set AH_IMESSAGE_WAKE=1 and allowed contacts in app.env."
      );
    }
    if (code === "targets_not_configured") {
      return tr(
        "这台 Mac 已打开提醒，但还没填写允许接收的联系人。可在控制台「设备设置」补充白名单，或在 app.env 写入 AH_IMESSAGE_WAKE_TARGETS（手机号或 Apple ID 邮箱）。",
        "iMessage wake is enabled on this Mac, but no contacts are allowlisted yet. Add them in Device settings or set AH_IMESSAGE_WAKE_TARGETS in app.env."
      );
    }
    if (code === "target_not_allowed") {
      return tr(
        "这个联系人不在该 Mac 的允许名单里。可在控制台「设备设置」或 app.env 的 AH_IMESSAGE_WAKE_TARGETS 中加入后再试。",
        "This contact isn't on this Mac's allowlist. Add it in Device settings or AH_IMESSAGE_WAKE_TARGETS in app.env and try again."
      );
    }
    if (code === "macos_permission_denied") {
      return tr(
        "macOS 还没允许控制「信息」。请打开系统设置 → 隐私与安全性 → 自动化，勾选允许后重试。",
        "macOS hasn't granted Automation permission for Messages. Open System Settings → Privacy & Security → Automation and allow it."
      );
    }
    return err?.message || tr("提醒测试失败", "Test alert failed");
  };

  root.querySelector("#drawer-test-wake")?.addEventListener("click", async () => {
    try {
      const res = await api.testWake(agent.id);
      showToast(isEn() ? `Mac iMessage alert delivered (${res.result?.latency_ms || 0}ms)` : `Mac 信息提醒已送达（耗时 ${res.result?.latency_ms || 0}ms）`);
    } catch (err) {
      showToast(isEn() ? `Test alert failed: ${wakeTestHint(err)}` : `测试提醒失败：${wakeTestHint(err)}`, true);
    }
  });

  root.querySelector("#drawer-test-webhook")?.addEventListener("click", async () => {
    try {
      await api.testWebhook(agent.id);
      showToast(tr("Webhook 测试通知已送达", "Test webhook delivered"));
    } catch (err) {
      showToast(isEn() ? `Webhook test failed: ${err.message}` : `Webhook 测试失败：${err.message}`, true);
    }
  });

  root.querySelector("#drawer-delete-agent")?.addEventListener("click", async () => {
    if (!confirm(isEn() ? `Delete agent "${agent.name}"? Past tasks and messages will remain in Tasks.` : `确认删除 Agent「${agent.name}」吗？历史任务与消息仍将保留在 Thread 中。`)) return;
    try {
      await api.deleteAgent(agent.id);
      setState({ selectedAgentId: null });
      showToast(tr("已删除 Agent", "Agent deleted"));
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const renderPromptBox = (promptText, token = "", mcpOnboarding = null, connectMode = "") => {
    const box = root.querySelector("#drawer-onboarding-box");
    if (!box) return;
    box.classList.remove("hidden");
    const effectiveMode = connectMode || (mcpOnboarding ? "mcp" : "http");
    const isMcp = Boolean(mcpOnboarding && effectiveMode !== "http");

    box.innerHTML = `
      ${renderAgentOnboardingSection({
        promptText,
        token,
        mcpOnboarding,
        connectMode: effectiveMode,
        platform: agent.platform || "",
        role: agent.role || "worker",
        showTokenBanner: true,
        compact: true,
        showDedicatedTrial: true,
        agentId: agent.id || "",
      })}
      <button type="button" class="btn btn-primary btn-sm" id="drawer-copy-prompt">${isMcp ? tr("复制激活提示词", "Copy activation prompt") : tr("复制完整接入提示词", "Copy full setup prompt")}</button>
    `;
    const { activePrompt } = bindAgentOnboardingEvents(box, {
      promptText,
      mcpOnboarding,
      connectMode: effectiveMode,
    });
    box.querySelector("#drawer-copy-prompt")?.addEventListener("click", () => copyText(activePrompt, tr("已复制接入提示词", "Setup prompt copied")));
  };

  root.querySelector("#drawer-view-onboarding")?.addEventListener("click", async () => {
    try {
      const r = await api.agentOnboarding(agent.id);
      const mode = r.connect_mode || (r.mcp_onboarding ? "mcp" : "http");
      renderPromptBox(r.onboarding_prompt, "", mode === "mcp" ? (r.mcp_onboarding || null) : null, mode);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#drawer-rotate-token")?.addEventListener("click", async () => {
    if (!confirm(tr("重新生成 Token 会立即使旧 Token 及已授权的 OAuth 连接同时失效，确定继续？", "Resetting the token immediately invalidates the old token and all authorized OAuth connections. Continue?"))) return;
    try {
      const r = await api.rotateAgentToken(agent.id);
      const mode = r.connect_mode || (r.mcp_onboarding ? "mcp" : "http");
      renderPromptBox(r.onboarding_prompt, r.token, mode === "mcp" ? (r.mcp_onboarding || null) : null, mode);
      showToast(tr("已生成新 Token 并更新接入提示词", "Generated new token and updated setup prompt"));
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelectorAll("[data-revoke-agent-oauth]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const grantId = btn.getAttribute("data-revoke-agent-oauth") || "";
      if (!grantId) return;
      try {
        await api.revokeAgentOAuthGrant(agent.id, grantId);
        showToast(tr("已断开该 MCP 连接", "MCP connection revoked"));
        await refreshFn();
        renderAgentDrawer(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  root.querySelectorAll("[data-jump-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      setState({
        selectedAgentId: null,
        activeTab: "threads",
        selectedThreadId: el.getAttribute("data-jump-thread"),
      });
    });
  });
}
