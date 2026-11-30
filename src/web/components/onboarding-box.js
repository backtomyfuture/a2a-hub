import { copyText, escapeHtml } from "../utils.js";

const MCP_TABS = [
  { id: "http_json", label: "Streamable HTTP 直连（推荐）" },
  { id: "npx_json", label: "npx 免安装" },
  { id: "stdio_json", label: "本机 ah mcp" },
  { id: "gemini_cli", label: "Gemini CLI" },
  { id: "claude_cli", label: "Claude Code" },
];

export function getMcpConfigSnippet(mcp, tab) {
  if (!mcp) return "";
  if (tab === "npx_json") return mcp.npx_json || "";
  if (tab === "stdio_json") return mcp.stdio_json || "";
  if (tab === "gemini_cli") return mcp.cli_commands?.gemini || "";
  if (tab === "claude_cli") return mcp.cli_commands?.claude || "";
  return mcp.http_json || "";
}

// 共享的 Agent 接入提示词面板（供 add-modal 与 agent-drawer 复用，消除双份重复实现）。
// HTTP 选项卡固定排在 MCP 之前，默认突出推荐方式，避免非技术用户被多协议选项卡淹没。
export function renderAgentOnboardingSection({
  promptText = "",
  token = "",
  mcpOnboarding = null,
  connectMode = "http",
  mcpTab = "http_json",
  showTokenBanner = false,
  compact = false,
} = {}) {
  const isMcp = Boolean(mcpOnboarding && connectMode === "mcp");
  const activePrompt = isMcp ? mcpOnboarding.mcp_prompt : promptText;
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, mcpTab) : "";
  const pref = mcpOnboarding?.preferred_connect || "http";

  return `
    ${
      showTokenBanner && token
        ? `<div class="pill pill-warning">新 Token（仅显示本次）：<span class="mono">${escapeHtml(token)}</span></div>`
        : ""
    }
    ${
      mcpOnboarding
        ? `<div class="filter-bar">
            <button type="button" class="filter-chip ${connectMode === "http" ? "active" : ""}" data-onboarding-connect="http">
              🌐 提示词直连${pref === "http" ? "（推荐）" : ""}
            </button>
            <button type="button" class="filter-chip ${connectMode === "mcp" ? "active" : ""}" data-onboarding-connect="mcp">
              🔌 MCP 挂载${pref === "mcp" ? "（推荐）" : ""}
            </button>
          </div>`
        : ""
    }
    ${
      isMcp
        ? `<div class="card stack-sm" style="padding:${compact ? "10px" : "12px"};background:var(--bg)">
            <div class="row-between">
              <span style="font-weight:600;font-size:12px">步骤 1：在客户端添加 MCP 服务</span>
              <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp>复制 MCP 配置</button>
            </div>
            <div class="filter-bar">
              ${MCP_TABS.map(
                (t) => `<button type="button" class="filter-chip ${mcpTab === t.id ? "active" : ""}" data-onboarding-mcp-tab="${t.id}">${escapeHtml(t.label)}</button>`
              ).join("")}
            </div>
            <div class="code-box" style="max-height:${compact ? "130px" : "150px"}">${escapeHtml(mcpCfgText)}</div>
          </div>`
        : ""
    }
    <div class="field">
      <span>${isMcp ? "步骤 2：把下面提示词发给助手完成激活：" : "把下面整段提示词发给目标助手即可完成接入："}</span>
      <div class="code-box" data-onboarding-prompt-box>${escapeHtml(activePrompt)}</div>
    </div>
  `;
}

export function bindAgentOnboardingEvents(container, {
  promptText = "",
  mcpOnboarding = null,
  connectMode = "http",
  mcpTab = "http_json",
  onChange,
} = {}) {
  if (!container) return;
  const isMcp = Boolean(mcpOnboarding && connectMode === "mcp");
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, mcpTab) : "";
  const activePrompt = isMcp ? mcpOnboarding.mcp_prompt : promptText;

  container.querySelectorAll("[data-onboarding-connect]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onChange?.({ connectMode: btn.getAttribute("data-onboarding-connect") || "http", mcpTab });
    });
  });
  container.querySelectorAll("[data-onboarding-mcp-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onChange?.({ connectMode, mcpTab: btn.getAttribute("data-onboarding-mcp-tab") || "http_json" });
    });
  });
  container.querySelector("[data-onboarding-copy-mcp]")?.addEventListener("click", () => {
    copyText(mcpCfgText, "已复制 MCP 挂载配置");
  });
  return { activePrompt, mcpCfgText };
}
