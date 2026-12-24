import { copyText, escapeHtml } from "../utils.js";

function renderCleanUrlBlock(cleanMcpUrl) {
  if (!cleanMcpUrl) return "";
  return `
    <div class="stack-sm">
      <div class="row-between" style="gap:8px">
        <span style="font-weight:600;font-size:12px">MCP 服务地址（OAuth 2.1 授权登录）</span>
        <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp-url>复制地址</button>
      </div>
      <div class="code-box" style="max-height:70px">${escapeHtml(cleanMcpUrl)}</div>
      <div class="muted" style="font-size:12px">填完地址点连接，在弹出的中台页面登录点选绑定即可，无需手填密码。</div>
    </div>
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
} = {}) {
  const isMcp = Boolean(mcpOnboarding && connectMode !== "http");
  const activePrompt = isMcp ? (mcpOnboarding.mcp_prompt || promptText) : promptText;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";
  const isLeader = role === "leader";
  const isDot = String(platform || "").trim().toLowerCase() === "chatgpt-dot";
  const mcpTip = isDot
    ? "首次接入请按需授权中台工具。已接入的 ChatGPT Dot 可重新复制本提示词发给它，原位更新现有规则而无需重复创建。"
    : "首次接入请按需授权中台工具。";

  const leaderWarningHtml = isLeader
    ? `<div class="adv-callout" data-claude-mcp-warning>
        小提示：若只是让 Claude、Cursor、Antigravity 等客户端临时指挥中台，无需新建常驻总管——直接到「设置 → MCP 接入」复制地址并授权登录即可。
      </div>`
    : "";

  const step1Html = isMcp
    ? `<div class="card stack-sm" style="padding:${compact ? "10px" : "12px"};background:var(--bg)">
        <div style="font-weight:600;font-size:12px">步骤 1：连接 a2a-hub MCP 服务</div>
        ${renderCleanUrlBlock(cleanMcpUrl)}
        ${leaderWarningHtml}
      </div>`
    : "";

  return `
    ${
      showTokenBanner && token
        ? `<div class="pill pill-warning">新 Token（仅显示本次）：<span class="mono">${escapeHtml(token)}</span></div>`
        : ""
    }
    ${step1Html}
    <div class="field">
      <span>${isMcp ? "步骤 2：把下面激活提示词发给助手：" : "把下面整段提示词发给目标助手即可完成接入："}</span>
      <div class="code-box" data-onboarding-prompt-box>${escapeHtml(activePrompt)}</div>
      ${
        isMcp
          ? `<div class="muted" style="font-size:12px">${mcpTip}</div>`
          : ""
      }
      <div class="muted" style="font-size:12px">发送后等待对方首次连通；你也可以先跳过，随时在「助手与电脑」查看连接状态。</div>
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

  container.querySelector("[data-onboarding-copy-mcp-url]")?.addEventListener("click", () => {
    copyText(cleanMcpUrl, "已复制 MCP 地址");
  });
  return { activePrompt };
}
