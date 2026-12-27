import { tr } from "../i18n.js";
import { copyText, escapeHtml } from "../utils.js";

function renderCleanUrlBlock(cleanMcpUrl, { isDedicated = false } = {}) {
  if (!cleanMcpUrl) return "";
  const title = isDedicated
    ? tr("专属 MCP 服务地址（OAuth 2.1 授权登录）", "Dedicated MCP Server URL (OAuth 2.1)")
    : tr("MCP 服务地址（OAuth 2.1 授权登录）", "MCP Server URL (OAuth 2.1)");
  const hint = isDedicated
    ? tr(
        "此助手默认使用专属连接地址，避免与同账号其他助手混淆。填完地址点连接，在弹出的中台页面登录点选绑定即可，无需手填密码。",
        "This agent defaults to its dedicated URL so it won't collide with other agents on the same account. Paste the URL and click Connect, then sign in on the Hub consent page to bind—no manual token needed."
      )
    : tr(
        "填完地址点连接，在弹出的中台页面登录点选绑定即可，无需手填密码。",
        "Paste the URL and click Connect, then sign in on the Hub consent page to bind—no manual token needed."
      );
  return `
    <div class="stack-sm">
      <div class="row-between" style="gap:8px">
        <span style="font-weight:600;font-size:12px">${title}</span>
        <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp-url>${tr("复制地址", "Copy URL")}</button>
      </div>
      <div class="code-box" style="max-height:70px">${escapeHtml(cleanMcpUrl)}</div>
      <div class="muted" style="font-size:12px">${hint}</div>
    </div>
  `;
}

function renderDedicatedTrialBlock(agentMcpUrl, agentId = "") {
  if (!agentMcpUrl) return "";
  const suggestedName = escapeHtml(`a2a-${agentId || "bot"}`);
  return `
    <details class="adv-details" data-dedicated-mcp-trial style="margin-top:8px">
      <summary>${tr("多助手独立连接地址（试用）", "Dedicated per-agent URL (beta)")}</summary>
      <div class="stack-sm" style="margin-top:8px">
        <div class="row-between" style="gap:8px">
          <span class="muted" style="font-size:12px">${tr("同一客户端账号需绑定多个助手时可试用此专属地址：", "Try this URL when binding multiple agents under the same client account:")}</span>
          <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-agent-mcp-url>${tr("复制专属地址", "Copy dedicated URL")}</button>
        </div>
        <div class="code-box" style="max-height:70px" data-dedicated-agent-mcp-url>${escapeHtml(agentMcpUrl)}</div>
        <div class="muted" style="font-size:12px">
          ${tr(
            `单独新建连接（如 ${suggestedName}），只为这个助手的自动化启用。若连错助手，请在「已授权的 MCP 连接」中断开对应授权，再用专属地址重连。`,
            `Create a separate connection (e.g. ${suggestedName}) and enable it only for this agent’s automations. If you connected the wrong agent, revoke that grant under Authorized MCP Connections and reconnect with the dedicated URL.`
          )}
        </div>
      </div>
    </details>
  `;
}

// 共享的 Agent 接入提示词面板（供 add-modal 与 agent-drawer 复用）：
// 单轨呈现——MCP 平台统一展示 OAuth 2.1 接入地址 + 激活提示词；HTTP/CLI 仅展示 1 步提示词。
export function renderAgentOnboardingSection({
  promptText = "",
  token = "",
  mcpOnboarding = null,
  connectMode = "",
  platform = "",
  role = "worker",
  showTokenBanner = false,
  compact = false,
  showDedicatedTrial = false,
  agentId = "",
} = {}) {
  const isMcp = Boolean(mcpOnboarding && connectMode !== "http");
  const activePrompt = isMcp ? (mcpOnboarding.mcp_prompt || promptText) : promptText;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";
  const rawAgentMcpUrl = isMcp ? String(mcpOnboarding?.agent_mcp_url || "").trim() : "";
  const isDedicatedDefault = Boolean(cleanMcpUrl && rawAgentMcpUrl && rawAgentMcpUrl === cleanMcpUrl);
  // 若默认 mcp_url 已是专属地址（如 grok-build），不再重复展示折叠的试用入口。
  const agentMcpUrl = isMcp && showDedicatedTrial && rawAgentMcpUrl && !isDedicatedDefault ? rawAgentMcpUrl : "";
  const isLeader = role === "leader";
  const isDot = String(platform || "").trim().toLowerCase() === "chatgpt-dot";
  const mcpTip = isDot
    ? tr(
        "首次接入请按需授权中台工具。已接入的 ChatGPT Dot 可重新复制本提示词发给它，原位更新现有规则而无需重复创建。",
        "Approve Hub tools as needed on first connection. If ChatGPT Dot is already connected, resend this prompt to update its rules in place without recreating it."
      )
    : tr("首次接入请按需授权中台工具。", "Approve Hub tools as needed on first connection.");

  const leaderWarningHtml = isLeader
    ? `<div class="adv-callout" data-claude-mcp-warning>
        ${tr(
          "小提示：若只是让 Claude、Cursor、Antigravity 等客户端临时指挥中台，无需新建常驻总管——直接到「设置 → MCP 接入」复制地址并授权登录即可。",
          "Tip: If you only want Claude, Cursor, Antigravity, or another MCP client to control the Hub temporarily, you don't need a dedicated Leader—go to Settings → MCP Access to copy the URL and sign in."
        )}
      </div>`
    : "";

  const step1Html = isMcp
    ? `<div class="card stack-sm" style="padding:${compact ? "10px" : "12px"};background:var(--bg)">
        <div style="font-weight:600;font-size:12px">${tr("步骤 1：连接 a2a-hub MCP 服务", "Step 1: Connect the a2a-hub MCP server")}</div>
        ${renderCleanUrlBlock(cleanMcpUrl, { isDedicated: isDedicatedDefault })}
        ${renderDedicatedTrialBlock(agentMcpUrl, agentId)}
        ${leaderWarningHtml}
      </div>`
    : "";

  return `
    ${
      showTokenBanner && token
        ? `<div class="pill pill-warning">${tr("新 Token（仅显示本次）：", "New token (shown once): ")}<span class="mono">${escapeHtml(token)}</span></div>`
        : ""
    }
    ${step1Html}
    <div class="field">
      <span>${isMcp ? tr("步骤 2：把下面激活提示词发给助手：", "Step 2: Send this activation prompt to the agent:") : tr("把下面整段提示词发给目标助手即可完成接入：", "Send the prompt below to the agent to finish setup:")}</span>
      <div class="code-box" data-onboarding-prompt-box>${escapeHtml(activePrompt)}</div>
      ${
        isMcp
          ? `<div class="muted" style="font-size:12px">${mcpTip}</div>`
          : ""
      }
      <div class="muted" style="font-size:12px">${tr("发送后等待对方首次连通；你也可以先跳过，随时在「助手与电脑」查看连接状态。", "Wait for the agent's first connection after sending, or skip for now and check status anytime in Agents & Devices.")}</div>
    </div>
  `;
}

export function bindAgentOnboardingEvents(container, {
  promptText = "",
  mcpOnboarding = null,
  connectMode = "",
} = {}) {
  if (!container) return;
  const isMcp = Boolean(mcpOnboarding && connectMode !== "http");
  const activePrompt = isMcp ? (mcpOnboarding.mcp_prompt || promptText) : promptText;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";
  const agentMcpUrl = isMcp ? String(mcpOnboarding?.agent_mcp_url || "").trim() : "";

  container.querySelector("[data-onboarding-copy-mcp-url]")?.addEventListener("click", () => {
    copyText(cleanMcpUrl, tr("已复制 MCP 地址", "MCP URL copied"));
  });
  container.querySelector("[data-onboarding-copy-agent-mcp-url]")?.addEventListener("click", () => {
    copyText(agentMcpUrl, tr("已复制专属 MCP 地址", "Dedicated MCP URL copied"));
  });
  return { activePrompt };
}
