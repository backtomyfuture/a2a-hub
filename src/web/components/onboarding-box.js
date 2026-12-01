import { copyText, escapeHtml } from "../utils.js";

export const MCP_TABS = [
  { id: "http_json", label: "Streamable HTTP 直连" },
  { id: "npx_json", label: "npx 免安装" },
  { id: "stdio_json", label: "本机 ah mcp" },
  { id: "gemini_cli", label: "Gemini CLI" },
  { id: "claude_cli", label: "Claude Code" },
];

export function getPreferredMcpTab(mcpOnboarding, platform) {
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

function tabMeta(tabId) {
  return MCP_TABS.find((t) => t.id === tabId) || MCP_TABS[0];
}

function renderTabChip(tab, { active, preferred }) {
  const label = preferred ? `${tab.label}（推荐）` : tab.label;
  return `<button type="button" class="filter-chip ${active ? "active" : ""}" data-onboarding-mcp-tab="${tab.id}">${escapeHtml(label)}</button>`;
}

// 共享的 Agent 接入提示词面板（供 add-modal 与 agent-drawer 复用，消除双份重复实现）。
// HTTP 选项卡固定排在 MCP 之前，默认突出推荐方式，避免非技术用户被多协议选项卡淹没。
export function renderAgentOnboardingSection({
  promptText = "",
  token = "",
  mcpOnboarding = null,
  connectMode = "http",
  mcpTab = "http_json",
  platform = "",
  showTokenBanner = false,
  compact = false,
} = {}) {
  const isMcp = Boolean(mcpOnboarding && connectMode === "mcp");
  const activePrompt = isMcp ? mcpOnboarding.mcp_prompt : promptText;
  const preferredTab = getPreferredMcpTab(mcpOnboarding, platform);
  const effectiveTab = MCP_TABS.some((t) => t.id === mcpTab) ? mcpTab : preferredTab;
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, effectiveTab) : "";
  const pref = mcpOnboarding?.preferred_connect || "http";
  const preferredMeta = tabMeta(preferredTab);
  const currentMeta = tabMeta(effectiveTab);
  const otherTabs = MCP_TABS.filter((t) => t.id !== preferredTab);
  const currentIsPreferred = effectiveTab === preferredTab;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";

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
            ${
              cleanMcpUrl
                ? `<div class="stack-sm" style="padding-bottom:8px;border-bottom:1px solid var(--border)">
                    <div class="row-between" style="gap:8px">
                      <span style="font-weight:600;font-size:12px">推荐：支持登录授权（OAuth）的客户端直接填此地址</span>
                      <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp-url>复制干净地址</button>
                    </div>
                    <div class="code-box" style="max-height:70px">${escapeHtml(cleanMcpUrl)}</div>
                    <div class="muted" style="font-size:12px">支持 Grok / Cursor / Claude 等，填完点连接即可网页点选绑定，不用把密码写进网址或配置。</div>
                  </div>`
                : ""
            }
            <div class="row-between">
              <span style="font-weight:600;font-size:12px">步骤 1：在客户端添加 MCP 服务${currentIsPreferred ? ` · 推荐接法：${escapeHtml(preferredMeta.label)}` : ` · 当前：${escapeHtml(currentMeta.label)}`}</span>
              <button type="button" class="btn btn-sm btn-secondary" data-onboarding-copy-mcp>复制 MCP 配置</button>
            </div>
            ${
              currentIsPreferred
                ? ""
                : `<button type="button" class="btn btn-ghost btn-sm" data-onboarding-mcp-tab="${preferredTab}">改回推荐接法（${escapeHtml(preferredMeta.label)}）</button>`
            }
            <div class="code-box" style="max-height:${compact ? "130px" : "150px"}">${escapeHtml(mcpCfgText)}</div>
            <div class="adv-callout" data-claude-mcp-warning>
              若只是让 Claude Code 指挥中台，请到「设置 → 允许外部助手指挥中台」签发控制端凭证（ah_ctl_），不必先建一个总管。不要用机主口令，也不要无参数直接跑 ah mcp（默认会读机主 Token，从而共用水位）。只有真正需要 7×24 在线的常驻总管，才在这里创建 Leader。
            </div>
            <details class="adv-details" ${currentIsPreferred ? "" : "open"}>
              <summary>其他客户端接入方式</summary>
              <div class="filter-bar">
                ${otherTabs.map((t) => renderTabChip(t, { active: effectiveTab === t.id, preferred: false })).join("")}
              </div>
            </details>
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
  platform = "",
  onChange,
} = {}) {
  if (!container) return;
  const isMcp = Boolean(mcpOnboarding && connectMode === "mcp");
  const preferredTab = getPreferredMcpTab(mcpOnboarding, platform);
  const effectiveTab = MCP_TABS.some((t) => t.id === mcpTab) ? mcpTab : preferredTab;
  const mcpCfgText = isMcp ? getMcpConfigSnippet(mcpOnboarding, effectiveTab) : "";
  const activePrompt = isMcp ? mcpOnboarding.mcp_prompt : promptText;
  const cleanMcpUrl = isMcp ? String(mcpOnboarding?.mcp_url || "").trim() : "";

  container.querySelectorAll("[data-onboarding-connect]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onChange?.({ connectMode: btn.getAttribute("data-onboarding-connect") || "http", mcpTab: effectiveTab });
    });
  });
  container.querySelectorAll("[data-onboarding-mcp-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onChange?.({ connectMode, mcpTab: btn.getAttribute("data-onboarding-mcp-tab") || preferredTab });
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
