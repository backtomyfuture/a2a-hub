import { resolveAgentAvailability } from "../agent-view-model.js";
import { api } from "../api.js";
import { agentAvatar } from "../icons.js";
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
  formatRelativeTime,
  formatTelemetryDuration,
  isModelInAgentCatalog,
  isScriptAgent,
  normalizeModelPickerEntries,
  renderModelPicker,
  renderThinkingSelect,
  resolveThinkingControlState,
  thinkingChoiceId,
  showToast,
  stateLabel,
  stateTone,
} from "../utils.js";
import { bindAgentOnboardingEvents, renderAgentOnboardingSection } from "./onboarding-box.js";
import { bindWorkspaceRoot, isWorkspaceRootAgent, renderWorkspaceRootSection } from "./workspace-root.js";

const CATEGORY_LABELS = {
  coding: "编程开发",
  research: "调研分析",
  review: "代码审查",
  browser: "浏览器自动化",
  quick: "快速问答",
  general: "通用任务",
};

function renderT3NativeControlSection(agent) {
  const isT3 = String(agent?.platform || "").toLowerCase() === "t3" || String(agent?.worker_key || "").toLowerCase() === "t3";
  if (!isT3) return "";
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
        <span class="pill pill-primary">原生控制已启用</span>
        ${expText ? `<span class="muted" style="font-size:12px">到期 ${escapeHtml(expText)}</span>` : ""}
      </div>
    </div>`;
  }
  return `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
    <div class="row" style="gap:8px;flex-wrap:wrap">
      <span class="pill">基础 CLI 模式</span>
      <span class="muted" style="font-size:12px">未启用运行中纠偏。在该电脑执行 <span class="mono">ah workers auth t3</span></span>
    </div>
  </div>`;
}

function renderAgentTelemetrySection(agent) {
  const tel = agent?.telemetry;
  if (!tel || Number(tel.sample_count || 0) <= 0) return "";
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
        <h3 style="margin:0;font-size:13px">实证遥测表现</h3>
        ${
          isDegraded
            ? `<span class="pill pill-danger">⚠ 性能降级（连续失败 ${Number(tel.consecutive_failures || 0)} 次）</span>`
            : `<span class="pill pill-success">运行健康</span>`
        }
      </div>
      <div class="telemetry-grid">
        <div class="telemetry-stat"><span class="muted">样本数</span><strong>${Number(tel.sample_count)}</strong></div>
        <div class="telemetry-stat"><span class="muted">一次通过率</span><strong>${ratePct}</strong></div>
        <div class="telemetry-stat"><span class="muted">执行 p50 / p95</span><strong>${formatTelemetryDuration(tel.exec_p50_ms)} / ${formatTelemetryDuration(tel.exec_p95_ms)}</strong></div>
        <div class="telemetry-stat"><span class="muted">接单 p50</span><strong>${formatTelemetryDuration(tel.pickup_p50_ms)}</strong></div>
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
                  const catLabel = CATEGORY_LABELS[cat] || cat;
                  return `<span class="chip chip-telemetry">${escapeHtml(catLabel)} · ${Number(stats.sample_count)}次 · ${catPct} · p50 ${formatTelemetryDuration(stats.exec_p50_ms)}</span>`;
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
  if (title) title.textContent = avail.isPaused ? (agent.enabled ? "所属电脑已暂停接单" : "当前已暂停接单") : "当前已启用接单";
  if (meta) {
    const parts = [
      `最后活跃：${formatRelativeTime(agent.last_seen_at)}`,
      avail.label,
      avail.canDispatch && !avail.canStartNow && avail.waitReason ? avail.waitReason : "",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");
  }
  if (btn) {
    btn.textContent = agent.enabled ? "暂停 Agent" : "恢复启用";
    btn.className = `btn btn-sm ${agent.enabled ? "btn-secondary" : "btn-primary"}`;
  }
}

function resolveDrawerModelInvalidMessage(agent, modelVal) {
  const m = String(modelVal || "").trim();
  if (!m) return "";
  const configured = agentConfiguredModel(agent);
  const catalogCheck = isModelInAgentCatalog(agent, m);
  if (!catalogCheck.valid || (agent?.default_model_invalid && m === configured)) {
    return `当前配置的默认模型「${m}」不在该终端最新可用目录中，请重新选择或切回「跟随终端默认」`;
  }
  return "";
}

export function renderMcpEventsStatusCard(agent) {
  if (!agent || agent.kind === "device-worker") return "";
  const evh = agent.mcp_events_health;
  if (!evh || !evh.status || evh.status === "none") return "";
  const statusLabelMap = {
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
    ? ` · 有效期至 ${new Date(evh.expires_at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}`
    : "";
  return `<div class="card" data-mcp-events-status="${escapeHtml(evh.status)}" style="padding:10px 12px;background:var(--bg);font-size:12px">
    <div style="font-weight:600;color:${tone}">${escapeHtml(statusLabelMap[evh.status] || "实时提醒状态")}${evh.active_count > 1 ? `（${Number(evh.active_count)} 条订阅）` : ""}</div>
    ${evh.last_error ? `<div class="muted" style="margin-top:4px">${escapeHtml(evh.last_error)}</div>` : `<div class="muted" style="margin-top:4px">由客户端通过 MCP 协议自动维护，无需手动填写回调地址或密钥${escapeHtml(expText)}</div>`}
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
  const showMcpEventsOption = Boolean(hasMcpEventsNotice || isMcpTemplate || mcpEventsPreferred);
  const wakeHealth = agent?.wake_health || null;

  let mode = "poll";
  if (hasImessageWake) mode = "wake";
  else if (hasMcpEventsActive || (mcpEventsPreferred && !hasWebhook)) mode = "mcp_events";

  const showWebhookFields = Boolean(hasWebhook || mode !== "mcp_events");

  let summaryBadge = "定时检查";
  let summaryTone = "var(--muted)";
  if (hasMcpEventsActive) {
    if (evh.status === "degraded") {
      summaryBadge = "MCP Events 异常";
      summaryTone = "var(--warn, #b26a00)";
    } else if (evh.status === "paused") {
      summaryBadge = "MCP Events 已静音";
      summaryTone = "var(--muted)";
    } else if (evh.status === "awaiting_response") {
      summaryBadge = "MCP Events 等待认领";
      summaryTone = "var(--ok, #16a34a)";
    } else {
      summaryBadge = "MCP Events 实时提醒已连接";
      summaryTone = "var(--ok, #16a34a)";
    }
  } else if (hasImessageWake) {
    summaryBadge = wakeHealth?.status === "degraded" ? "Mac 信息提醒异常" : "Mac 信息提醒";
    summaryTone = wakeHealth?.status === "degraded" ? "var(--warn, #b26a00)" : "var(--ok, #16a34a)";
  } else if (hasWebhook) {
    summaryBadge = "Webhook 提醒";
    summaryTone = "var(--muted)";
  } else if (evh?.status === "expired") {
    summaryBadge = "MCP Events 已过期";
    summaryTone = "var(--warn, #b26a00)";
  } else if (evh?.status === "revoked") {
    summaryBadge = "MCP Events 已停止";
    summaryTone = "var(--muted)";
  } else if (mcpEventsPreferred) {
    summaryBadge = "MCP Events（待订阅）";
    summaryTone = "var(--muted)";
  }

  const defaultOpen = Boolean(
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
          ? `该快捷命令运行在「${escapeHtml(agent.device_name || "所属电脑")}」上，需在该电脑由本机 AI 助手或 ah workers 命令修改，中台仅可编辑私人备注。`
          : `带锁定的字段由 ${escapeHtml(agent.device_name || "所属电脑")} 上的 workers.json 管理，请在该电脑上修改，中台仅可编辑备注、默认模型与思考等级。`
      }</div>`
    : "";
  const scriptApprovalEffective = isScript && agent.approval_policy === "risk" ? "always" : agent.approval_policy;
  const drawerScriptAiGuide = `请帮我修改${agent.is_local_worker ? "本机" : `电脑「${agent.device_name || agent.device_id || "对应电脑"}」`}的快捷命令「${agent.worker_key || agent.name}」（如需加参数或裁剪返回字段，可在 ~/.a2a-hub/scripts/ 维护薄脚本，并用 ah workers add --kind script --key ${agent.worker_key || "<key>"} ... --test 试跑校验后保存）。`;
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
    `最后活跃：${formatRelativeTime(agent.last_seen_at)}`,
    avail.label,
    avail.canDispatch && !avail.canStartNow && avail.waitReason ? avail.waitReason : "",
  ].filter(Boolean).join(" · ");
  // 严格区分中台显式配置与终端探测默认值：未配置时表单值为空，避免打开保存静默锁死终端默认模型。
  const configuredModel = agentConfiguredModel(agent);
  const detectedModel = String(agent.detected_model || "").trim();
  const modelOptions = normalizeModelPickerEntries(Array.isArray(agent.model_catalog) ? agent.model_catalog : []);
  const agentConstraints = Array.isArray(agent.constraints) ? agent.constraints.filter((c) => c && c.message) : [];
  const modelEmptyLabel = agentDefaultModelOptionLabel(agent, { forDrawer: true });
  const thinkingEmptyLabel = agent.default_thinking ? `跟随默认（${agent.default_thinking}）` : "跟随默认";
  const canProbeModels = !isScript && Boolean(agent.can_refresh_models || isDeviceWorker);
  const curThinking = String(agent.default_thinking || "").trim();
  // 仅当服务端明确标记不支持（thinking_supported === false），或离线单测未提供该标志且为空列表时才禁用。
  const thinkingUnsupported = Boolean(
    agent.thinking_supported === false ||
      (agent.thinking_supported === undefined &&
        isDeviceWorker &&
        Array.isArray(agent.thinking_levels) &&
        agent.thinking_levels.length === 0)
  );
  const previewModel = isDeviceWorker ? configuredModel : (configuredModel || detectedModel);
  const thinkingState = resolveThinkingControlState(agent, previewModel);
  const initialInvalidMsg = resolveDrawerModelInvalidMessage(agent, configuredModel);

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
          <button class="btn btn-ghost btn-sm" id="drawer-close-btn">关闭</button>
        </div>

        <div class="row-between card" style="padding:10px 14px;margin-bottom:14px" data-drawer-status>
          <div>
            <div style="font-weight:600">${avail.isPaused ? (agent.enabled ? "所属电脑已暂停接单" : "当前已暂停接单") : "当前已启用接单"}</div>
            <div class="muted" style="font-size:12px">${escapeHtml(drawerStatusMeta)}</div>
          </div>
          <button class="btn btn-sm ${agent.enabled ? "btn-secondary" : "btn-primary"}" id="drawer-toggle-enabled">
            ${agent.enabled ? "暂停 Agent" : "恢复启用"}
          </button>
        </div>

        ${
          agent.command_error || agent.metadata?.command_error
            ? `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px;color:var(--danger, #c62828)">本地启动命令不可执行</div>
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
                ? `${label}（需在本机重新登录或授权）`
                : isEstimated
                  ? `${label}（未提供服务方恢复时间，当前为中台暂缓重试，不代表额度已恢复）`
                  : safeCd.reset_at
                    ? (safeReason || label)
                    : `${label}（未提供服务方恢复时间）`;
              return { label, title, isAuth, isEstimated, hasExplicitReset: !isAuth && !isEstimated && Boolean(safeCd.reset_at) };
            })
            .filter(Boolean);
          if (!items.length) return "";
          const hasUnknownReset = items.some((it) => !it.isAuth && !it.hasExplicitReset);
          return `<div class="stack-sm card" data-agent-cooldown-panel style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px">提供方冷却与授权提醒</div>
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  ${items
                    .map(
                      (it) =>
                        `<span class="pill ${it.isAuth ? "pill-danger" : "pill-warning"}" title="${escapeHtml(it.title)}">⏳ ${escapeHtml(it.label)}</span>`
                    )
                    .join("")}
                </div>
                <div class="muted" style="font-size:11px">仅对应渠道受限；如该助手还有其他可用模型或渠道，仍可正常使用。${hasUnknownReset ? "未标明恢复时间的渠道暂无法确认恢复时间，仅由中台暂缓重试。" : ""}</div>
              </div>`;
        })()}

        ${
          agentConstraints.length
            ? `<div class="stack-sm card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg)">
                <div style="font-weight:600;font-size:12px">节点运行限制与提醒</div>
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  ${agentConstraints
                    .map(
                      (c) =>
                        `<span class="pill ${c.severity === "blocking" ? "pill-danger" : "pill-warning"}">${c.severity === "blocking" ? "阻断派单：" : "提醒："}${escapeHtml(c.message)}</span>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        <form id="drawer-agent-form" class="stack-md">
          ${syncHint}
          <label class="field">
            <span>显示名称</span>
            <input type="text" name="name" value="${escapeHtml(agent.name)}" required ${ro("name")} />
          </label>
          <label class="field">
            <span>擅长做什么（展示在卡片正面，方便一眼选对它）</span>
            <textarea name="summary" rows="2" ${ro("summary")}>${escapeHtml(agent.summary || "")}</textarea>
          </label>
          <label class="field">
            <span>私人备注（仅自己可见）</span>
            <input type="text" name="note" value="${escapeHtml(agent.note || "")}" placeholder="例如：高费用模型慎用 / 仅工作时间运行" />
          </label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
            ${
              isScript
                ? `<div class="field">
                    <span class="muted" style="font-size:12px">运行类型</span>
                    <div style="padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);font-size:13px">快捷命令（固定脚本 · 零 Token）</div>
                  </div>`
                : `<label class="field">
                    <span>角色分工</span>
                    <select name="role" ${ro("role")}>
                      <option value="worker" ${agent.role === "worker" ? "selected" : ""}>执行 Agent（专注干活）</option>
                      <option value="leader" ${agent.role === "leader" ? "selected" : ""}>总管 Agent（可给别人派活）</option>
                    </select>
                  </label>`
            }
            <label class="field">
              <span>安全确认策略</span>
              ${
                isScript
                  ? `<select name="approval_policy" ${ro("approval_policy")}>
                      <option value="never" ${scriptApprovalEffective === "never" ? "selected" : ""}>直接执行（推荐用于只读查询/通知）</option>
                      <option value="always" ${scriptApprovalEffective === "always" ? "selected" : ""}>每次执行前都问我（推荐用于修改/重启/发送等写操作）</option>
                    </select>`
                  : `<select name="approval_policy" ${ro("approval_policy")}>
                      <option value="never" ${agent.approval_policy === "never" ? "selected" : ""}>直接执行（不额外确认）</option>
                      <option value="risk" ${agent.approval_policy === "risk" ? "selected" : ""}>敏感操作先问我</option>
                      <option value="always" ${agent.approval_policy === "always" ? "selected" : ""}>每次执行前都问我</option>
                    </select>`
              }
            </label>
          </div>
          ${
            isScript
              ? `<div class="stack-sm card" style="padding:10px 12px;background:var(--bg)">
                  <div class="row-between">
                    <strong style="font-size:12px">允许的参数白名单（args_schema）</strong>
                    <span class="muted mono" style="font-size:11px">输出: ${escapeHtml(agent.output_mode || agent.metadata?.output_mode || "json")}</span>
                  </div>
                  ${
                    scriptArgEntries.length
                      ? `<div class="stack-sm">${scriptArgEntries
                          .map(([k, spec]) => {
                            const extra = [
                              spec?.type || "string",
                              spec?.required ? "必填" : "可选",
                              Array.isArray(spec?.enum) ? `可选值: ${spec.enum.join("/")}` : "",
                              spec?.default !== undefined ? `默认: ${spec.default}` : "",
                            ].filter(Boolean).join(" · ");
                            return `<div style="font-size:12px"><span class="mono" style="font-weight:600">${escapeHtml(k)}</span> <span class="muted">(${escapeHtml(extra)})</span>${spec?.description ? `<div class="muted" style="font-size:11px">${escapeHtml(spec.description)}</div>` : ""}</div>`;
                          })
                          .join("")}</div>`
                      : `<div class="muted" style="font-size:12px">无参数（点运行直接执行）。如需补充或调整输入参数，可复制下方引导语让本机 AI 助手帮你配置。</div>`
                  }
                  <div class="row-between" style="gap:8px;margin-top:6px;padding-top:8px;border-top:1px solid var(--border)">
                    <span class="muted" style="font-size:11px">不懂命令行？复制这句话让本机 AI 助手帮你建/改参数</span>
                    <button type="button" class="btn btn-secondary btn-sm" id="drawer-copy-script-ai-guide">复制引导语</button>
                  </div>
                </div>`
              : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
                  <div class="field">
                    <div class="row-between" style="gap:6px">
                      <label for="${modelOptions.length ? "drawer-default-model-select" : "drawer-default-model"}" style="font-weight:550;color:var(--muted);font-size:12px">默认模型</label>
                      ${
                        canProbeModels
                          ? `<button type="button" class="btn btn-ghost btn-sm" id="drawer-probe-models" style="padding:1px 6px;font-size:11px;height:auto">刷新模型</button>`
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
                      })}
                    </div>
                    <div id="drawer-default-model-invalid" class="error-banner ${initialInvalidMsg ? "" : "hidden"}" style="font-size:11px;padding:6px 8px;margin-top:6px">
                      ${escapeHtml(initialInvalidMsg)}
                    </div>
                  </div>
                  <div id="drawer-default-thinking-box" class="field ${thinkingState.visible ? "" : "hidden"}">
                    <label for="drawer-default-thinking" style="font-weight:550;color:var(--muted);font-size:12px">默认思考等级</label>
                    ${renderThinkingSelect({
                      selectId: "drawer-default-thinking",
                      name: "default_thinking",
                      value: curThinking,
                      state: thinkingState,
                      emptyLabel: thinkingEmptyLabel,
                    })}
                  </div>
                </div>`
          }

          <details class="adv-details" ${!isDeviceWorker && notifyState?.defaultOpen ? "open" : ""}>
            <summary>${
              !isDeviceWorker
                ? `新任务提醒与高级连接设置<span data-notify-summary-badge style="font-weight:500;margin-left:8px;font-size:12px;color:${notifyState.summaryTone}">· ${escapeHtml(notifyState.summaryBadge)}</span>`
                : "高级连接与运行设置"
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
                <label class="field">
                  <span>有新任务时怎么通知它</span>
                  <select name="wake_mode" id="drawer-wake-mode">
                    ${
                      showMcpEventsOption
                        ? `<option value="mcp_events" ${initialNotifyMode === "mcp_events" ? "selected" : ""}>MCP Events 实时提醒（客户端自动维护）</option>`
                        : ""
                    }
                    <option value="poll" ${initialNotifyMode === "poll" ? "selected" : ""}>定时检查</option>
                    <option value="wake" ${initialNotifyMode === "wake" ? "selected" : ""}>Mac 信息提醒（iMessage 唤醒）</option>
                  </select>
                </label>
                ${
                  showMcpEventsOption
                    ? `<div id="drawer-mcp-events-fields" class="stack-sm ${initialNotifyMode === "mcp_events" ? "" : "hidden"}">
                        ${
                          mcpEventsCardHtml ||
                          `<div class="card" data-mcp-events-status="pending" style="padding:10px 12px;background:var(--bg);font-size:12px">
                            <div style="font-weight:600;color:var(--muted)">等待客户端自动订阅（MCP Events）</div>
                            <div class="muted" style="margin-top:4px">把下方接入说明发给支持 MCP Events 的客户端（如 ChatGPT Dot），自动订阅 <span class="mono">inbox.task_ready</span> 后即实时唤醒，无需手动填写回调地址或密钥。</div>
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
                    <span>由哪台 Mac 发送提醒</span>
                    <select name="wake_via" id="drawer-wake-via">
                      ${
                        candidateDevices.length
                          ? candidateDevices
                              .map((d) => {
                                const val = `device:${d.id}`;
                                const capReady = Boolean(d.capabilities?.imessage_wake_enabled);
                                const capLabel = capReady ? " · 已开启信息提醒" : " · 可在控制台「设备设置」开启（AH_IMESSAGE_WAKE=1）";
                                return `<option value="${escapeHtml(val)}" ${curVia === val ? "selected" : ""}>${escapeHtml(d.name || d.id)}${d.online ? "（在线" : "（离线"}${capLabel}）</option>`;
                              })
                              .join("")
                          : `<option value="">暂无已连接的 Mac 设备</option>`
                      }
                    </select>
                  </label>
                  ${
                    candidateDevices.length
                      ? `<div class="row-between" style="gap:8px">
                          <span class="muted" style="font-size:11px">可在对应设备的「设备设置」中开关信息提醒并维护联系人白名单</span>
                          <button type="button" class="btn btn-ghost btn-sm" id="drawer-open-wake-device" style="padding:1px 6px;font-size:11px;height:auto">打开该 Mac 的设备设置</button>
                        </div>`
                      : ""
                  }
                  <label class="field">
                    <span>接收提醒的联系人（Apple ID 邮箱或手机号）</span>
                    <input type="text" name="wake_target" value="${escapeHtml(curWake?.type === "imessage" ? curWake?.target || "" : "")}" placeholder="例如 +8613800138000 或 bot@icloud.com" />
                  </label>
                  <div class="muted" style="font-size:12px">仅发送简短提醒词，不含任务正文或附件；开启后可把定时检查间隔拉长到 60~240 分钟以节省 Token。</div>
                  ${
                    wakeHealth?.status === "degraded"
                      ? `<div class="card" style="padding:8px 10px;background:var(--bg);font-size:12px;color:var(--warn, #b26a00)">⚠ 提醒通道异常：${escapeHtml(wakeHealth.last_error || "上次提醒未送达或超时未认领")}</div>`
                      : ""
                  }
                </div>
                <div id="drawer-webhook-fields" class="stack-sm ${showWebhookFields ? "" : "hidden"}">
                  <label class="field">
                    <span>新任务通知网址（Webhook URL，可选）</span>
                    <input type="url" name="webhook_url" value="${escapeHtml(agent.webhook_url || "")}" placeholder="https://..." />
                  </label>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px" class="drawer-grid-2">
                    <label class="field">
                      <span>签名密钥（留空保持不变）</span>
                      <input type="password" name="webhook_secret" placeholder="${agent.webhook_has_secret ? "已设置 (" + escapeHtml(agent.webhook_secret_masked) + ")" : "未设置"}" />
                    </label>
                    <label class="field">
                      <span>安全校验请求头</span>
                      <input type="text" name="webhook_header" value="${escapeHtml(agent.webhook_header || "X-A2A-Signature")}" />
                    </label>
                  </div>
                </div>
              `;
                    })()
                  : agent.is_local_worker
                    ? `
                <label class="field">
                  <span>工作目录（保存到本机 workers.json）</span>
                  <input type="text" name="cwd" value="${escapeHtml(agent.worker_config?.cwd || "~")}" />
                </label>
                <label class="field">
                  <span>启动命令</span>
                  <input type="text" name="command" value="${escapeHtml(agent.worker_config?.command || "")}" />
                </label>
                <label class="field">
                  <span>继续对话命令（可选）</span>
                  <input type="text" name="resume_command" value="${escapeHtml(agent.worker_config?.resume_command || "")}" placeholder="含 {session} 占位符" />
                </label>
              `
                    : `
                <div class="card" style="padding:12px;background:var(--bg)">
                  <div style="font-weight:600;margin-bottom:4px">所在电脑：${escapeHtml(parentDev?.name || agent.device_id)}</div>
                  <div class="muted" style="font-size:12px">这台电脑上的工具由该电脑的本地配置维护（系统 ${escapeHtml(parentDev?.os_info || "-")}）。</div>
                </div>
              `
              }
            </div>
          </details>

          <div class="row-between">
            <button type="submit" class="btn btn-primary">保存设置</button>
            <div class="row">
              ${!isDeviceWorker && agent.metadata?.wake?.enabled && agent.metadata?.wake?.type === "imessage" ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-test-wake">发一条测试提醒</button>` : ""}
              ${!isDeviceWorker && agent.webhook_url ? `<button type="button" class="btn btn-secondary btn-sm" id="drawer-test-webhook">测试通知连接</button>` : ""}
              <button type="button" class="btn btn-danger btn-sm" id="drawer-delete-agent">删除</button>
            </div>
          </div>
        </form>

        ${isWorkspaceRootAgent(agent) ? renderWorkspaceRootSection(agent) : ""}

        ${renderAgentTelemetrySection(agent)}

        ${
          !isDeviceWorker
            ? `
          <div class="section-header" style="margin-top:20px">
            <h3 style="margin:0;font-size:14px">${isMcpTemplate ? "MCP 接入说明" : "连接密码与接入说明"}</h3>
            <div class="row">
              <button class="btn btn-secondary btn-sm" id="drawer-view-onboarding">查看说明</button>
              ${isMcpTemplate ? "" : `<button class="btn btn-secondary btn-sm" id="drawer-rotate-token">重设密码</button>`}
            </div>
          </div>
          ${isMcpTemplate ? "" : `<div class="muted mono">当前密码前缀：${escapeHtml(agent.token_prefix || "无")}</div>`}
          <div id="drawer-onboarding-box" class="stack-sm hidden" style="margin-top:10px"></div>
          ${
            showOAuthSection
              ? `
          <div class="section-header" style="margin-top:16px">
            <h3 style="margin:0;font-size:14px">已授权的 MCP 连接</h3>
          </div>
          ${
            oauthGrants.length
              ? `<div class="stack-sm">${oauthGrants
                  .map(
                    (g) => `
                  <div class="row-between card" style="padding:10px 12px;background:var(--bg)">
                    <div style="min-width:0">
                      <div class="truncate" style="font-weight:550">${escapeHtml(g.client_name || g.client_id)}</div>
                      <div class="muted" style="font-size:11px">授权于 ${escapeHtml(formatRelativeTime(g.created_at))}${g.last_used_at ? ` · 最近活跃 ${escapeHtml(formatRelativeTime(g.last_used_at))}` : ""}</div>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-revoke-agent-oauth="${escapeHtml(g.id)}">断开连接</button>
                  </div>
                `
                  )
                  .join("")}</div>`
              : `<div class="muted" style="font-size:12px">暂无通过 OAuth 授权的连接。在支持登录授权的客户端填入中台 MCP 地址后，可直接在网页绑定此助手。</div>`
          }
          `
              : ""
          }
        `
            : ""
        }

        <div class="section-header" style="margin-top:22px">
          <h3 style="margin:0;font-size:14px">最近任务</h3>
          <button class="btn btn-sm btn-primary" id="drawer-dispatch-btn">给它发任务</button>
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
                      ? `${stateLabel(t.state)} · 已处理`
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
            : `<div class="empty-box" style="padding:16px">暂无分配给该 Agent 的任务</div>`
        }
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), () => {
    setState({ selectedAgentId: null });
  });
  root.querySelector("#drawer-close-btn")?.addEventListener("click", () => setState({ selectedAgentId: null }));
  root.querySelector("#drawer-copy-script-ai-guide")?.addEventListener("click", () => {
    copyText(drawerScriptAiGuide, "已复制本机 AI 引导语，发给本机 AI 助手即可");
  });

  root.querySelector("#drawer-toggle-enabled")?.addEventListener("click", async () => {
    try {
      await api.updateAgent(agent.id, { enabled: !agent.enabled });
      showToast(agent.enabled ? "已暂停该 Agent" : "已恢复启用");
      await refreshFn();
      renderAgentDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  if (isWorkspaceRootAgent(agent)) bindWorkspaceRoot(root, agent, refreshFn, () => renderAgentDrawer(root, refreshFn));

  root.querySelector("#drawer-dispatch-btn")?.addEventListener("click", () => {
    setState({
      selectedAgentId: null,
      showDispatchModal: true,
      dispatchPreselect: [agent.id],
      dispatchContextId: "",
    });
  });

  let activeThinkingDraft = curThinking;
  const syncDrawerInvalidHint = (modelDraftVal) => {
    const warnEl = root.querySelector("#drawer-default-model-invalid");
    if (!warnEl) return;
    const msg = resolveDrawerModelInvalidMessage(agent, modelDraftVal);
    warnEl.textContent = msg;
    warnEl.classList?.toggle("hidden", !msg);
  };

  const syncDrawerThinkingBox = (modelDraftVal) => {
    syncDrawerInvalidHint(modelDraftVal);
    const tBox = root.querySelector("#drawer-default-thinking-box");
    const curSel = root.querySelector("#drawer-default-thinking");
    if (curSel && !curSel.disabled) activeThinkingDraft = String(curSel.value ?? "");
    const draftModel = String(modelDraftVal || "").trim();
    const effectivePreviewModel = isDeviceWorker ? draftModel : (draftModel || String(agent.detected_model || "").trim());
    const nextState = resolveThinkingControlState(agent, effectivePreviewModel);
    const nextIds = nextState.levels.map((lv) => thinkingChoiceId(lv));
    if (!nextState.visible || !nextState.supported) activeThinkingDraft = "";
    else if (activeThinkingDraft && !nextIds.includes(activeThinkingDraft)) activeThinkingDraft = "";
    if (!tBox) return;
    tBox.classList?.toggle("hidden", !nextState.visible);
    const nextThinkingEmpty = agent.default_thinking ? `跟随默认（${agent.default_thinking}）` : "跟随默认";
    tBox.innerHTML = `
      <label for="drawer-default-thinking" style="font-weight:550;color:var(--muted);font-size:12px">默认思考等级</label>
      ${renderThinkingSelect({
        selectId: "drawer-default-thinking",
        name: "default_thinking",
        value: activeThinkingDraft,
        state: nextState,
        emptyLabel: nextThinkingEmpty,
      })}
    `;
  };

  const bindDrawerModelControl = () => {
    bindModelPicker({
      root,
      selectId: "drawer-default-model-select",
      inputId: "drawer-default-model",
      onChange: syncDrawerThinkingBox,
    });
  };
  bindDrawerModelControl();

  root.querySelector("#drawer-probe-models")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn) btn.disabled = true;
    try {
      const res = await api.probeWorkerModels(agent.device_id, agent.worker_key);
      if (res?.local === false || res?.queued) {
        showToast(res?.online ? "已通知远端电脑刷新模型，几秒后自动同步" : "远端电脑当前离线，将在下次上线后自动刷新");
        return;
      }
      if (Array.isArray(res?.models)) agent.models = res.models;
      if (Array.isArray(res?.model_catalog)) agent.model_catalog = res.model_catalog;
      if (res?.capabilities_reported !== undefined) agent.capabilities_reported = Boolean(res.capabilities_reported);
      if (res?.detected_model !== undefined) agent.detected_model = String(res.detected_model || "").trim();
      if (res?.detected_thinking !== undefined) agent.detected_thinking = String(res.detected_thinking || "").trim();

      const cnt = Number(res?.probed_count ?? res?.models?.length ?? 0);
      // 保留用户在抽屉表单里尚未保存的草稿（空草稿绝不硬填成 detected_model）
      const modelEl = root.querySelector("#drawer-default-model-select") || root.querySelector("#drawer-default-model");
      const curDraftVal = String(modelEl ? modelEl.value : configuredModel).trim();
      const nextModels = normalizeModelPickerEntries(Array.isArray(agent.model_catalog) ? agent.model_catalog : []);
      const box = root.querySelector("#drawer-default-model-box");
      if (box) {
        box.innerHTML = renderModelPicker({
          selectId: "drawer-default-model-select",
          inputId: "drawer-default-model",
          inputName: "default_model",
          value: curDraftVal,
          options: nextModels,
          emptyLabel: agentDefaultModelOptionLabel(agent, { forDrawer: true }),
        });
        bindDrawerModelControl();
        syncDrawerThinkingBox(curDraftVal);
      }
      showToast(cnt > 0 ? `已刷新 ${cnt} 个可用模型` : "已同步最新模型列表");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  root.querySelector("#drawer-agent-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submittedModel = String(fd.get("default_model") || "").trim();
    const effectivePreviewModel = isDeviceWorker ? submittedModel : (submittedModel || String(agent.detected_model || "").trim());
    const submitThinkingState = resolveThinkingControlState(agent, effectivePreviewModel);
    const patch = {
      name: String(fd.get("name") || "").trim(),
      summary: String(fd.get("summary") || "").trim(),
      note: String(fd.get("note") || "").trim(),
      approval_policy: String(fd.get("approval_policy") || "never"),
      ...(!isScript
        ? {
            role: String(fd.get("role") || "worker"),
            default_model: submittedModel,
            // 当工具本身不支持思考等级时不得覆写清空；若工具支持但未选模型或模型不支持，则跟随清空。
            ...(!thinkingUnsupported
              ? {
                  default_thinking:
                    submitThinkingState.visible && submitThinkingState.supported
                      ? String(fd.get("default_thinking") ?? "").trim()
                      : "",
                }
              : {}),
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
      showToast("已保存配置");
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
      return "这台 Mac 还没打开信息提醒。可在控制台「设备设置」开启，或在 app.env 设置 AH_IMESSAGE_WAKE=1 并填写允许接收的联系人。";
    }
    if (code === "targets_not_configured") {
      return "这台 Mac 已打开提醒，但还没填写允许接收的联系人。可在控制台「设备设置」补充白名单，或在 app.env 写入 AH_IMESSAGE_WAKE_TARGETS（手机号或 Apple ID 邮箱）。";
    }
    if (code === "target_not_allowed") {
      return "这个联系人不在该 Mac 的允许名单里。可在控制台「设备设置」或 app.env 的 AH_IMESSAGE_WAKE_TARGETS 中加入后再试。";
    }
    if (code === "macos_permission_denied") {
      return "macOS 还没允许控制「信息」。请打开系统设置 → 隐私与安全性 → 自动化，勾选允许后重试。";
    }
    return err?.message || "提醒测试失败";
  };

  root.querySelector("#drawer-test-wake")?.addEventListener("click", async () => {
    try {
      const res = await api.testWake(agent.id);
      showToast(`Mac 信息提醒已送达（耗时 ${res.result?.latency_ms || 0}ms）`);
    } catch (err) {
      showToast(`测试提醒失败：${wakeTestHint(err)}`, true);
    }
  });

  root.querySelector("#drawer-test-webhook")?.addEventListener("click", async () => {
    try {
      await api.testWebhook(agent.id);
      showToast("Webhook 测试通知已送达");
    } catch (err) {
      showToast(`Webhook 测试失败：${err.message}`, true);
    }
  });

  root.querySelector("#drawer-delete-agent")?.addEventListener("click", async () => {
    if (!confirm(`确认删除 Agent「${agent.name}」吗？历史任务与消息仍将保留在 Thread 中。`)) return;
    try {
      await api.deleteAgent(agent.id);
      setState({ selectedAgentId: null });
      showToast("已删除 Agent");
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
      })}
      <button type="button" class="btn btn-primary btn-sm" id="drawer-copy-prompt">${isMcp ? "复制激活提示词" : "复制完整接入提示词"}</button>
    `;
    const { activePrompt } = bindAgentOnboardingEvents(box, {
      promptText,
      mcpOnboarding,
      connectMode: effectiveMode,
    });
    box.querySelector("#drawer-copy-prompt")?.addEventListener("click", () => copyText(activePrompt, "已复制接入提示词"));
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
    if (!confirm("重新生成 Token 会立即使旧 Token 及已授权的 OAuth 连接同时失效，确定继续？")) return;
    try {
      const r = await api.rotateAgentToken(agent.id);
      const mode = r.connect_mode || (r.mcp_onboarding ? "mcp" : "http");
      renderPromptBox(r.onboarding_prompt, r.token, mode === "mcp" ? (r.mcp_onboarding || null) : null, mode);
      showToast("已生成新 Token 并更新接入提示词");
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
        showToast("已断开该 MCP 连接");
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
