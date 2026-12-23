import { agentAvatar, agentStatusOf, uiIcon } from "../icons.js";
import {
  agentDisplayModelInfo,
  agentSourceLabel,
  escapeHtml,
  formatCooldownLabel,
  formatRelativeTime,
  formatTelemetryDuration,
  isScriptAgent,
  stateLabel,
} from "../utils.js";

const LIVE_STATE_PRIORITY = {
  working: 0,
  "auth-required": 1,
  "input-required": 2,
  submitted: 3,
};

// 汇总单个 Agent 的实时活跃任务（含执行中、待处理、排队待认领），供卡片与「进行中」筛选共用。
export function getAgentLiveTaskSummary(agent, tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const live = list.filter((t) => t && t.to_agent_id === agent.id && t.state in LIVE_STATE_PRIORITY);
  live.sort((a, b) => {
    if (agent.active_task_id) {
      if (a.id === agent.active_task_id && b.id !== agent.active_task_id) return -1;
      if (b.id === agent.active_task_id && a.id !== agent.active_task_id) return 1;
    }
    const pd = LIVE_STATE_PRIORITY[a.state] - LIVE_STATE_PRIORITY[b.state];
    if (pd !== 0) return pd;
    return Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0);
  });

  const primary = live[0] || null;
  if (primary) {
    return {
      hasLive: true,
      task: primary,
      state: primary.state,
      title: primary.title || primary.id,
      totalCount: live.length,
    };
  }
  if (agent.active_task_id) {
    return {
      hasLive: true,
      task: null,
      state: "working",
      title: agent.active_task_id,
      totalCount: 1,
    };
  }
  return { hasLive: false, task: null, state: "", title: "", totalCount: 0 };
}

function renderLiveTaskBanner(live) {
  if (!live.hasLive) return "";
  const extra = live.totalCount > 1 ? `（+${live.totalCount - 1}）` : "";
  if (live.state === "working") {
    return `<div class="agent-running truncate"><span class="status-dot is-run"></span>执行中：${escapeHtml(live.title)}${extra}</div>`;
  }
  if (live.state === "auth-required" || live.state === "input-required") {
    return `<div class="agent-running is-warn truncate"><span class="status-dot is-warn"></span>${escapeHtml(stateLabel(live.state))}：${escapeHtml(live.title)}${extra}</div>`;
  }
  return `<div class="agent-running is-queued truncate"><span class="status-dot is-idle"></span>排队中：${escapeHtml(live.title)}${extra}</div>`;
}

export function renderAgentCard(agent, tasks = [], options = {}) {
  const compactInDevice = Boolean(options?.compactInDevice);
  const isScript = isScriptAgent(agent);
  const commandError = String(agent.command_error || agent.metadata?.command_error || "").trim();
  const wakeDegraded = agent.wake_health?.status === "degraded";
  const mcpEventsDegraded = agent.mcp_events_health?.status === "degraded";
  const statusText = !agent.enabled
    ? "已暂停"
    : commandError
      ? "配置异常"
      : agent.online
        ? "在线"
        : agent.reachable
          ? "可随时提醒"
          : "离线";
  const roleBadge = isScript
    ? `<span class="pill pill-primary">快捷命令</span>`
    : agent.role === "leader"
      ? `<span class="pill pill-primary">总管 Agent</span>`
      : `<span class="pill">执行 Agent</span>`;

  const subId = compactInDevice ? (agent.worker_key || agent.id) : agent.id;
  const needsApproval = Boolean(agent.approval_policy && agent.approval_policy !== "never");
  const footMeta = compactInDevice ? (needsApproval ? "执行前需确认" : "") : agentSourceLabel(agent);
  const footTitle = [statusText, commandError, footMeta, formatRelativeTime(agent.last_seen_at)].filter(Boolean).join(" · ");

  const summary = agent.summary || (isScript ? "固定脚本快捷命令 — 点这里补充说明" : "还没写擅长什么 — 点这里补充说明");

  const live = getAgentLiveTaskSummary(agent, tasks);

  const argKeys = isScript && agent.args_schema && typeof agent.args_schema === "object"
    ? Object.keys(agent.args_schema)
    : [];
  const modelInfo = isScript ? { source: "none", model: "", invalid: false } : agentDisplayModelInfo(agent);
  const modelChipHtml = isScript
    ? `<span class="chip chip-telemetry" title="${argKeys.length ? escapeHtml(`可传参数：${argKeys.join(", ")}`) : "无需传参"}">${argKeys.length ? `参数 ${argKeys.length}` : "无参"}</span>`
    : modelInfo.source === "configured" && modelInfo.invalid
      ? `<span class="chip pill-danger" title="当前中台配置的默认模型不在最新可用目录中，请点开重选">⚠ ${escapeHtml(modelInfo.model)}（已下线）</span>`
      : modelInfo.source === "configured"
        ? `<span class="chip chip-model">${escapeHtml(modelInfo.model)}</span>`
        : modelInfo.source === "detected"
          ? `<span class="chip chip-model is-detected" title="跟随终端自身默认模型">默认 · ${escapeHtml(modelInfo.model)}</span>`
          : "";

  const thinkingChipHtml = !isScript && agent.default_thinking
    ? `<span class="chip chip-thinking" title="默认思考等级">${escapeHtml(agent.default_thinking)}</span>`
    : "";

  const tel = agent.telemetry && Number(agent.telemetry.sample_count || 0) > 0 ? agent.telemetry : null;
  const telRate = tel ? (tel.verified_rate ?? tel.success_rate) : null;
  const telRatePct = telRate !== null && telRate !== undefined && Number.isFinite(Number(telRate))
    ? Math.round(Number(telRate) * 100)
    : null;
  const isDegraded = Boolean(tel && (tel.health_status === "degraded" || tel.degraded === true));
  const queueDepth = Number(agent.queue_depth || 0);
  const cooldowns = Array.isArray(agent.provider_cooldowns) ? agent.provider_cooldowns : [];
  const cooldownChipsHtml = cooldowns
    .slice(0, 3)
    .map((cd) => {
      const label = formatCooldownLabel(cd);
      if (!label) return "";
      const isAuth = cd?.error_class === "auth_expired";
      return `<span class="chip ${isAuth ? "pill-danger" : "pill-warning"}" title="${escapeHtml(cd?.reason || label)}">⏳ ${escapeHtml(label)}</span>`;
    })
    .filter(Boolean)
    .join("");
  const telChipsHtml = [
    telRatePct !== null
      ? `<span class="chip chip-telemetry" title="近 ${Number(tel.sample_count)} 次实证有效通过率">通过率 ${telRatePct}%</span>`
      : "",
    tel && tel.exec_p50_ms !== null && tel.exec_p50_ms !== undefined
      ? `<span class="chip chip-telemetry" title="执行耗时中位数 p50">p50 ${escapeHtml(formatTelemetryDuration(tel.exec_p50_ms))}</span>`
      : "",
    isDegraded
      ? `<span class="chip pill-danger" title="连续失败 ${Number(tel.consecutive_failures || 0)} 次">⚠ 性能降级</span>`
      : "",
    cooldownChipsHtml,
    wakeDegraded
      ? `<span class="chip pill-warn" title="${escapeHtml(agent.wake_health?.last_error || "提醒通道异常")}">⚠ 提醒异常</span>`
      : "",
    mcpEventsDegraded
      ? `<span class="chip pill-warn" title="${escapeHtml(agent.mcp_events_health?.last_error || "实时事件提醒异常，定时兜底仍可用")}">⚠ 实时提醒异常</span>`
      : "",
    queueDepth > 0
      ? `<span class="chip chip-queue" title="当前排队待认领任务数">队列 ${queueDepth}</span>`
      : "",
  ].filter(Boolean).join("");

  const chipRowHtml = modelChipHtml || thinkingChipHtml || telChipsHtml
    ? `<div class="chip-row">${modelChipHtml}${thinkingChipHtml}${telChipsHtml}</div>`
    : "";

  return `
    <article class="agent-card ${compactInDevice ? "is-in-device" : ""} ${agent.enabled ? "" : "is-paused"}" data-open-agent="${escapeHtml(agent.id)}">
      <div class="agent-card-head">
        <div class="agent-name-wrap">
          ${agentAvatar(agent, { size: "lg", status: agentStatusOf(agent), title: statusText })}
          <div style="min-width:0">
            <div class="agent-name truncate">${escapeHtml(agent.name)}</div>
            <div class="muted mono truncate">${escapeHtml(subId)}</div>
          </div>
        </div>
        ${roleBadge}
      </div>

      <div class="agent-summary">${escapeHtml(summary)}</div>

      ${commandError ? `<div class="agent-running is-warn truncate" title="${escapeHtml(commandError)}"><span class="status-dot is-warn"></span>${escapeHtml(commandError)}</div>` : ""}

      ${chipRowHtml}

      ${renderLiveTaskBanner(live)}

      <div class="agent-card-foot">
        <span class="agent-foot-meta truncate" title="${escapeHtml(footTitle)}">
          <span class="agent-status-text is-${agentStatusOf(agent)}">${escapeHtml(statusText)}</span>${
            footMeta ? `<span class="muted"> · ${escapeHtml(footMeta)}</span>` : ""
          }
        </span>
        <button
          class="btn btn-sm btn-secondary"
          type="button"
          data-quick-dispatch="${escapeHtml(agent.id)}"
          ${agent.enabled && !commandError ? "" : "disabled"}
        >
          ${uiIcon("send", 12)} ${isScript ? "运行" : "派任务"}
        </button>
      </div>
    </article>
  `;
}
