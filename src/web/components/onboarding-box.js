import { copyText, escapeHtml } from "../utils.js";

export const MCP_TABS = [
  { id: "http_json", label: "Streamable HTTP 直连" },
  { id: "npx_json", label: "npx 免安装" },
  { id: "stdio_json", label: "本机 ah mcp" },
  { id: "gemini_cli", label: "Gemini CLI" },
  { id: "claude_cli", label: "Claude Code" },
];

export function getPreferredMcpTab(mcpOnboarding, platform) {
  const explicit = String(mcpOnboarding?.preferred_tab || "").trim();
  if (explicit && MCP_TABS.some((t) => t.id === explicit)) return explicit;
  const id = String(platform || mcpOnboarding?.platform || "").toLowerCase();
  if (id === "gemini") return "gemini_cli";
  if (id.includes("claude")) return "claude_cli";
  return "http_json";
}

export function getMcpConfigSnippet(mcp, tab) {
  if (!mcp) return "";
  if (tab === "npx_json") return mcp.npx_json || "";
  if (tab === "stdio_json") return mcp.stdio_json || "";
  if (tab === "gemini_cli") return mcp.cli_commands?.gemini || "";
  if (tab === "claude_cli") return mcp.cli_commands?.claude || "";
  return mcp.http_json || "";
}

function resolveAuthStyle(mcpOnboarding, platform) {
  const raw = String(mcpOnboarding?.auth_style || "").trim().toLowerCase();
  if (raw === "oauth" || raw === "config") return raw;
  const id = String(platform || mcpOnboarding?.platform || "").toLowerCase();
  if (["gemini", "amazon-quick", "autoclaw"].includes(id)) return "config";
  return "oauth";
}

function tabMeta(tabId) {
  return MCP_TABS.find((t) => t.id === tabId) || MCP_TABS[0];
}

function renderTabChip(tab, { active, preferred }) {
  const label = preferred ? `${tab.label}（推荐）` : tab.label;
  return `<button type="button" class="filter-chip ${active ? "active" : ""}" data-onboarding-mcp-tab="${tab.id}">${escapeHtml(label)}</button>`;
}

function renderCleanUrlBlock(cleanMcpUrl) {
  if (!cleanMcpUrl) return "";
  return `
    <div class="stack-sm">
      <div class="row-between" style="gap:8px">
        <span style="font-weight:600;font-size:12px">干净 MCP 服务地址（支持 OAuth 网页登录）</span>
        <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp-url>复制地址</button>
      </div>
      <div class="code-box" style="max-height:70px">${escapeHtml(cleanMcpUrl)}</div>
      <div class="muted" style="font-size:12px">填完地址点连接，在弹出的中台页面登录点选绑定即可，无需手填密码。</div>
    </div>
  `;
}

// 共享的 Agent 接入提示词面板（供 add-modal 与 agent-drawer 复用）：
// 单轨呈现——MCP 平台直出 2 步 MCP 引导（OAuth 优先或 Config 优先），老方案 HTTP/CLI 仅展示 1 步提示词。
export function renderAgentOnboardingSection({
  promptText = "",
  token = "",
  mcpOnboarding = null,
  connectMode = "",
  mcpTab = "",
  platform = "",
  role = "worker",
  showTokenBanner = false,
  compact = false,
} = {}) {
  const isMcp = Boolean(mcpOnboarding && connectMode !== "http");
  const activePrompt = isMcp ? (mcpOnboarding.mcp_prompt || promptText) : promptText;
  const preferredTab = getPreferredMcpTab(mcpOnboarding, platform);
  const effectiveTab = MCP_TABS.some((t) => t.id === mcpTab) ? mcpTab : preferredTab;
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, effectiveTab) : "";
  const authStyle = isMcp ? resolveAuthStyle(mcpOnboarding, platform) : "oauth";
  const preferredMeta = tabMeta(preferredTab);
  const currentMeta = tabMeta(effectiveTab);
  const otherTabs = MCP_TABS.filter((t) => t.id !== preferredTab);
  const currentIsPreferred = effectiveTab === preferredTab;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";
  const isLeader = role === "leader";

  const hasPlaceholderToken = isMcp && mcpCfgText.includes("<使用已有 Token(");
  const placeholderHintHtml = hasPlaceholderToken
    ? `<div class="muted" style="font-size:12px">提示：下方配置中的密码为占位符；如需包含真实密码的完整配置，请先点击「重设密码」。</div>`
    : "";

  const leaderWarningHtml = isLeader
    ? `<div class="adv-callout" data-claude-mcp-warning>
        小提示：若只是让 Claude Code / Cursor 等编码助手临时指挥中台，可到「设置 → 允许外部助手指挥中台」签发控制端凭证（ah_ctl_），不必新建常驻总管；请勿共用机主口令或无参数裸跑 ah mcp。
      </div>`
    : "";

  const step1Html = isMcp
    ? authStyle === "oauth"
      ? `<div class="card stack-sm" style="padding:${compact ? "10px" : "12px"};background:var(--bg)">
          <div style="font-weight:600;font-size:12px">步骤 1：连接 a2a-hub MCP 服务</div>
          ${renderCleanUrlBlock(cleanMcpUrl)}
          ${leaderWarningHtml}
          <details class="adv-details"${currentIsPreferred ? "" : " open"}>
            <summary>客户端不支持网页登录？展开手动配置</summary>
            <div class="stack-sm" style="margin-top:8px">
              <div class="row-between">
                <span class="muted" style="font-size:12px">${currentIsPreferred ? `推荐配置：${escapeHtml(preferredMeta.label)}` : `当前：${escapeHtml(currentMeta.label)}`}</span>
                <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp>复制 MCP 配置</button>
              </div>
              <div class="filter-bar">
                ${MCP_TABS.map((t) => renderTabChip(t, { active: effectiveTab === t.id, preferred: t.id === preferredTab })).join("")}
              </div>
              ${placeholderHintHtml}
              <div class="code-box" style="max-height:${compact ? "130px" : "150px"}">${escapeHtml(mcpCfgText)}</div>
            </div>
          </details>
        </div>`
      : `<div class="card stack-sm" style="padding:${compact ? "10px" : "12px"};background:var(--bg)">
          <div class="row-between">
            <span style="font-weight:600;font-size:12px">步骤 1：连接 a2a-hub MCP 服务${currentIsPreferred ? ` · 推荐接法：${escapeHtml(preferredMeta.label)}` : ` · 当前：${escapeHtml(currentMeta.label)}`}</span>
            <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp>复制 MCP 配置</button>
          </div>
          ${
            currentIsPreferred
              ? ""
              : `<button type="button" class="btn btn-ghost btn-sm" data-onboarding-mcp-tab="${preferredTab}">改回推荐接法（${escapeHtml(preferredMeta.label)}）</button>`
          }
          ${placeholderHintHtml}
          <div class="code-box" style="max-height:${compact ? "130px" : "150px"}">${escapeHtml(mcpCfgText)}</div>
          ${leaderWarningHtml}
          <details class="adv-details"${currentIsPreferred ? "" : " open"}>
            <summary>其他接入方式（网页登录 / npx / stdio 等）</summary>
            <div class="stack-sm" style="margin-top:8px">
              ${cleanMcpUrl ? renderCleanUrlBlock(cleanMcpUrl) : ""}
              <div class="filter-bar">
                ${otherTabs.map((t) => renderTabChip(t, { active: effectiveTab === t.id, preferred: false })).join("")}
              </div>
            </div>
          </details>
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
    </div>
  `;
}

export function bindAgentOnboardingEvents(container, {
  promptText = "",
  mcpOnboarding = null,
  connectMode = "",
  mcpTab = "",
  platform = "",
  onChange,
} = {}) {
  if (!container) return;
  const isMcp = Boolean(mcpOnboarding && connectMode !== "http");
  const preferredTab = getPreferredMcpTab(mcpOnboarding, platform);
  const effectiveTab = MCP_TABS.some((t) => t.id === mcpTab) ? mcpTab : preferredTab;
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, effectiveTab) : "";
  const activePrompt = isMcp ? (mcpOnboarding.mcp_prompt || promptText) : promptText;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";

  container.querySelectorAll("[data-onboarding-mcp-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onChange?.({ mcpTab: btn.getAttribute("data-onboarding-mcp-tab") || preferredTab });
    });
  });
  container.querySelector("[data-onboarding-copy-mcp-url]")?.addEventListener("click", () => {
    copyText(cleanMcpUrl, "已复制 MCP 地址");
  });
  container.querySelector("[data-onboarding-copy-mcp]")?.addEventListener("click", () => {
    copyText(mcpCfgText, "已复制 MCP 挂载配置");
  });
  return { activePrompt, mcpCfgText };
}
