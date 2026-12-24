import {
  formatLiveTaskText,
  getAgentLiveTaskSummary,
  resolveAgentAvailability,
} from "../agent-view-model.js";
import { agentAvatar, uiIcon } from "../icons.js";
import {
  escapeHtml,
  formatCooldownLabel,
  formatRelativeTime,
  isScriptAgent,
} from "../utils.js";
import { redactSensitiveDisplayText } from "../thread-view-model.js";

export { getAgentLiveTaskSummary };

function renderLiveTaskBanner(live) {
  if (!live.hasLive) return "";
  const text = formatLiveTaskText(live);
  if (live.state === "working") {
    return `<div class="agent-running truncate" title="${escapeHtml(text)}"><span class="status-dot is-run"></span>${escapeHtml(text)}</div>`;
  }
  if (live.state === "auth-required" || live.state === "input-required") {
    return `<div class="agent-running is-warn truncate" title="${escapeHtml(text)}"><span class="status-dot is-warn"></span>${escapeHtml(text)}</div>`;
  }
  return `<div class="agent-running is-queued truncate" title="${escapeHtml(text)}"><span class="status-dot is-idle"></span>${escapeHtml(text)}</div>`;
}

function renderRestrictionLine(avail) {
  const first = avail.primaryRestriction;
  if (!first) return "";
  const extraCount = Math.max(0, avail.restrictions.length - 1);
  const fullText = `${first.text}${extraCount > 0 ? `（另有 ${extraCount} 项）` : ""}`;
  const fullTitle = avail.restrictions.map((r) => r.title || r.text).join("；");
  const isDanger = first.severity === "danger";
  return `<div class="agent-limit-note ${isDanger ? "is-danger" : "is-warning"} truncate" title="${escapeHtml(fullTitle)}">${uiIcon("alert", 12)} <span>${escapeHtml(fullText)}</span></div>`;
}

function renderQueueLine(queueDepth) {
  if (queueDepth <= 0) return "";
  return `<div class="agent-queue-note truncate">${uiIcon("clock", 12)} <span>当前排队 ${queueDepth} 个任务</span></div>`;
}

function describeCooldownEntry(cd) {
  if (!cd || typeof cd !== "object") return null;
  const isAuth = String(cd.error_class || "").trim().toLowerCase() === "auth_expired";
  const isEstimated = Boolean(cd.estimated);
  // 中台内部估算退避截止时间不得写成服务方额度恢复承诺，auth_expired 亦无自动恢复时间。
  const safeCd = isEstimated || isAuth ? { ...cd, reset_at: null } : cd;
  const label = formatCooldownLabel(safeCd);
  if (!label) return null;
  const rawReason = String(cd.reason || "").trim();
  const safeReason = rawReason ? redactSensitiveDisplayText(rawReason) : "";
  const title = isAuth
    ? `${label}，需在本机重新登录或授权；其他可用渠道仍可正常派单`
    : isEstimated
      ? `${label}（未提供服务方恢复时间，当前为中台暂缓重试）`
      : safeCd.reset_at
        ? (safeReason || label)
        : `${label}（未提供服务方恢复时间）`;
  return { label, title, isAuth };
}

function renderCooldownLine(agent) {
  const raw = Array.isArray(agent?.provider_cooldowns) ? agent.provider_cooldowns : [];
  const entries = raw.map(describeCooldownEntry).filter(Boolean);
  if (!entries.length) return "";
  const hasAuth = entries.some((e) => e.isAuth);
  const shown = entries.slice(0, 2);
  const extraCount = Math.max(0, entries.length - shown.length);
  const text = `${shown.map((e) => e.label).join(" · ")}${extraCount > 0 ? `（另有 ${extraCount} 项）` : ""}`;
  const title = entries.map((e) => e.title).join("；");
  return `<div class="agent-limit-note ${hasAuth ? "is-danger" : "is-warning"} truncate" data-agent-cooldowns="${entries.length}" title="${escapeHtml(title)}">${uiIcon(hasAuth ? "alert" : "clock", 12)} <span>${escapeHtml(text)}</span></div>`;
}

// 精简卡片：默认只呈现名称、能力、接活状态、当前工作；队列非空或有实际限制/渠道受限时追加一句。
// 模型、思考等级、耗时、通过率等技术细节统一收进助手详情抽屉。
export function renderAgentCard(agent, tasks = [], options = {}) {
  const compactInDevice = Boolean(options?.compactInDevice);
  const device = options?.device || null;
  const devices = Array.isArray(options?.devices) ? options.devices : [];
  const isScript = isScriptAgent(agent);
  const avail = resolveAgentAvailability(agent, { device, devices, tasks });
  const live = avail.live;

  const roleBadge = isScript
    ? `<span class="pill pill-primary">快捷命令</span>`
    : agent.role === "leader"
      ? `<span class="pill pill-primary">总管</span>`
      : `<span class="pill">执行</span>`;

  const needsApproval = Boolean(agent.approval_policy && agent.approval_policy !== "never");
  const footMeta = needsApproval ? "执行前需确认" : "";
  const footTitle = [
    avail.label,
    avail.waitReason,
    avail.primaryRestriction?.text || "",
    footMeta,
    formatRelativeTime(agent.last_seen_at),
  ]
    .filter(Boolean)
    .join(" · ");

  const summary = agent.summary || (isScript ? "固定脚本快捷命令 — 点这里补充说明" : "还没写擅长什么 — 点这里补充说明");

  // 只展示与接活直接相关的状态文案 + 预计等待条件（非可立即执行时）
  const showWaitLine = Boolean(avail.canDispatch && !avail.canStartNow && avail.waitReason);
  const btnTitle = !avail.canDispatch
    ? (avail.primaryRestriction?.text || avail.label)
    : showWaitLine
      ? avail.waitReason
      : isScript
        ? "运行此快捷命令"
        : "直接给它派任务";
  const btnLabel = !avail.canDispatch
    ? (isScript ? "运行" : "派任务")
    : !avail.canStartNow
      ? (isScript ? "排队运行" : "排队派单")
      : (isScript ? "运行" : "派任务");

  return `
    <article class="agent-card ${compactInDevice ? "is-in-device" : ""} ${avail.isPaused ? "is-paused" : ""} ${avail.isBlocked ? "is-blocked" : ""}" data-open-agent="${escapeHtml(agent.id)}" data-agent-status="${escapeHtml(avail.code)}">
      <div class="agent-card-head">
        <div class="agent-name-wrap">
          ${agentAvatar(agent, { size: "lg", status: avail.avatarStatus, title: avail.label })}
          <div style="min-width:0">
            <button type="button" class="agent-name truncate" aria-label="查看助手详情 ${escapeHtml(agent.name)}">${escapeHtml(agent.name)}</button>
          </div>
        </div>
        ${roleBadge}
      </div>

      <div class="agent-summary">${escapeHtml(summary)}</div>

      ${renderRestrictionLine(avail)}
      ${renderCooldownLine(agent)}
      ${renderLiveTaskBanner(live)}
      ${renderQueueLine(avail.queueDepth)}
      ${showWaitLine ? `<div class="agent-wait-note truncate" title="${escapeHtml(avail.waitReason)}">${uiIcon("clock", 12)} <span>${escapeHtml(avail.waitReason)}</span></div>` : ""}

      <div class="agent-card-foot">
        <span class="agent-foot-meta truncate" title="${escapeHtml(footTitle)}">
          <span class="agent-avail-line is-${escapeHtml(avail.tone)}">${uiIcon(avail.statusIcon, 12)}<span>${escapeHtml(avail.label)}</span></span>${
            footMeta ? `<span class="muted"> · ${escapeHtml(footMeta)}</span>` : ""
          }
        </span>
        <button
          class="btn btn-sm btn-secondary"
          type="button"
          data-quick-dispatch="${escapeHtml(agent.id)}"
          title="${escapeHtml(btnTitle)}"
          ${avail.canDispatch ? "" : "disabled"}
        >
          ${uiIcon("send", 12)} ${escapeHtml(btnLabel)}
        </button>
      </div>
    </article>
  `;
}
