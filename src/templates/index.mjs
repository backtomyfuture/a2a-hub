// 独立平台模板库总入口：
// 1. 每个平台的元数据与实测专属提示词独立存放在 src/templates/platforms/<id>.mjs，方便增改与维护；
// 2. 不再在首次启动时把内置模板整份拷进配置目录 agent_templates.json，彻底避免升级内置模板后老环境被旧文件遮盖；
// 3. 若配置目录存在 agent_templates.json：自定义平台完整保留；内置平台默认随新版代码自动刷新 intro/hint/transport/poll_interval_min 等元数据，除非显式声明 custom: true 或自定义 prompt。

import fs from "node:fs";
import path from "node:path";
import * as amazonQuick from "./platforms/amazon-quick.mjs";
import * as autoclaw from "./platforms/autoclaw.mjs";
import * as doubao from "./platforms/doubao.mjs";
import * as gemini from "./platforms/gemini.mjs";
import * as generic from "./platforms/generic.mjs";
import * as genericHttp from "./platforms/generic-http.mjs";
import * as grokBot from "./platforms/grok-bot.mjs";
import * as instinct from "./platforms/instinct.mjs";
import * as lingguang from "./platforms/lingguang.mjs";
import * as muse from "./platforms/muse.mjs";
import * as qwen from "./platforms/qwen.mjs";
import * as today from "./platforms/today.mjs";
import * as workbuddy from "./platforms/workbuddy.mjs";
import * as xiaodou from "./platforms/xiaodou.mjs";
import {
  buildAgentMcpOnboarding as buildMcpOnboardingBase,
  buildAgentMcpPrompt as buildMcpPromptBase,
  buildControllerMcpOnboarding,
  buildDeviceJoinCommands,
  buildGenericLongpollPrompt,
  buildGenericWebhookPrompt,
  buildScheduledPrompt,
  fillPromptPlaceholders,
} from "./shared.mjs";

const PLATFORM_MODULES = [
  generic,
  muse,
  autoclaw,
  gemini,
  amazonQuick,
  grokBot,
  instinct,
  today,
  workbuddy,
  doubao,
  xiaodou,
  lingguang,
  qwen,
  genericHttp,
];

export const DEFAULT_AGENT_TEMPLATES = PLATFORM_MODULES.map((m) => m.meta);

const PLATFORM_BUILDERS = new Map(
  PLATFORM_MODULES.filter((m) => typeof m.buildPrompt === "function").map((m) => [m.meta.id, m.buildPrompt])
);

const PLATFORM_MCP_BUILDERS = new Map(
  PLATFORM_MODULES.filter((m) => typeof m.buildMcpPrompt === "function").map((m) => [m.meta.id, m.buildMcpPrompt])
);

const LEGACY_HTTP_TEMPLATE_ALIASES = new Set([
  "generic-poll",
  "generic-longpoll",
  "generic-webhook",
]);

const RETIRED_TEMPLATE_IDS = new Set([
  "coze",
  "dify",
  "n8n",
  "feishu-bot",
  "claude-client",
  "cursor-agent",
  "lobechat",
  "openclaw",
  "hermes",
  "kimi-agent",
  "manus",
]);

// 历史出厂快照中由代码维护的元数据字段：除非用户显式设 custom: true 或提供自定义 prompt，
// 升级后始终以最新内置模板为准，防止旧版落盘快照长期遮盖新协议与新提示词。
const BUILTIN_MANAGED_KEYS = new Set([
  "connect_mode",
  "preferred_connect",
  "mcp_auth_style",
  "mcp_config_tab",
  "transport",
  "poll_interval_min",
  "badge",
  "summary_hint",
  "hint",
  "intro",
  "webhook_header",
  "webhook_url_placeholder",
  "webhook_key_placeholder",
]);

export function resolveTemplateConnectMode(template) {
  const raw = String(template?.connect_mode || template?.preferred_connect || "").trim().toLowerCase();
  return raw === "mcp" ? "mcp" : "http";
}

export function loadAgentTemplates(configDir) {
  const filePath = configDir ? path.join(configDir, "agent_templates.json") : "";
  // 不主动落盘复制整份内置模板：只有用户主动放置自定义覆盖文件时才读取合并，保证升级内置模板全员生效。
  if (!filePath || !fs.existsSync(filePath)) {
    return DEFAULT_AGENT_TEMPLATES;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(raw) && raw.length) {
      const defaultMap = new Map(DEFAULT_AGENT_TEMPLATES.map((t) => [t.id, t]));
      const hydrated = raw
        .filter((t) => t && typeof t === "object" && !RETIRED_TEMPLATE_IDS.has(t.id))
        .map((t) => {
          const builtin = defaultMap.get(t.id);
          if (!builtin) {
            const customMode = resolveTemplateConnectMode(t);
            return {
              ...t,
              connect_mode: customMode,
              preferred_connect: customMode,
            };
          }
          const hasCustomPrompt = Boolean(String(t.prompt || "").trim());
          const isExplicitOverride = Boolean(t.custom) || hasCustomPrompt;
          if (isExplicitOverride) {
            // 仅显式声明 connect_mode 或提供自定义 prompt 时才沿用旧协议；老快照无 connect_mode 且无自定义 prompt 时跟随新版内置单轨。
            const overrideMode = resolveTemplateConnectMode({
              connect_mode:
                t.connect_mode ||
                (hasCustomPrompt ? t.preferred_connect || builtin.connect_mode : builtin.connect_mode) ||
                builtin.preferred_connect,
            });
            return {
              ...builtin,
              ...t,
              connect_mode: overrideMode,
              preferred_connect: overrideMode,
            };
          }
          const merged = { ...builtin };
          for (const [k, v] of Object.entries(t)) {
            if (BUILTIN_MANAGED_KEYS.has(k)) continue;
            if (v !== undefined && v !== null && v !== "") merged[k] = v;
          }
          return merged;
        });
      const seen = new Set(hydrated.map((t) => t?.id).filter(Boolean));
      const extras = DEFAULT_AGENT_TEMPLATES.filter((t) => !seen.has(t.id));
      return extras.length ? [...hydrated, ...extras] : hydrated;
    }
  } catch {}
  return DEFAULT_AGENT_TEMPLATES;
}

export function findTemplate(configDir, platformId) {
  const list = loadAgentTemplates(configDir);
  const raw = String(platformId || "").trim();
  if (!raw || raw === "generic") {
    return list.find((t) => t.id === "generic") || DEFAULT_AGENT_TEMPLATES[0];
  }
  const exact = list.find((t) => t.id === raw);
  if (exact) return exact;
  // 历史 generic-poll/longpoll/webhook 与退役/未知老平台 ID 安全回落到 generic-http，避免存量 HTTP Agent 被静默翻成 MCP。
  if (LEGACY_HTTP_TEMPLATE_ALIASES.has(raw) || RETIRED_TEMPLATE_IDS.has(raw) || raw) {
    return (
      list.find((t) => t.id === "generic-http") ||
      DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "generic-http") ||
      list.find((t) => t.id === "generic") ||
      DEFAULT_AGENT_TEMPLATES[0]
    );
  }
  return list.find((t) => t.id === "generic") || DEFAULT_AGENT_TEMPLATES[0];
}

export function buildAgentMcpPrompt({ agent, template }) {
  const tpl = template || findTemplate("", agent?.platform);
  if (String(tpl?.prompt || "").trim()) {
    const pollMin = Number(agent?.poll_interval_min || tpl?.poll_interval_min || 5) || 5;
    return fillPromptPlaceholders(tpl.prompt, {
      base: "",
      node: agent?.id || "",
      role: agent?.role === "leader" ? "leader" : "worker",
      token: "",
      interval: pollMin,
    });
  }
  const platformId = tpl?.id || agent?.platform || "generic";
  const customMcpBuilder = PLATFORM_MCP_BUILDERS.get(platformId);
  if (customMcpBuilder) {
    const customOut = customMcpBuilder({ agent, template: tpl });
    if (customOut) return customOut;
  }
  return buildMcpPromptBase({ agent, template: tpl, defaultTemplate: DEFAULT_AGENT_TEMPLATES[0] });
}

export function buildAgentMcpOnboarding({ hubUrl, agent, token, template }) {
  const tpl = template || findTemplate("", agent.platform);
  const mcpPrompt = buildAgentMcpPrompt({ agent, template: tpl });
  return buildMcpOnboardingBase({ hubUrl, agent, token, template: tpl, mcpPrompt });
}

export function buildAgentOnboardingPrompt({ hubUrl, agent, token, template, mode = "" }) {
  const baseUrl = String(hubUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const tpl = template || findTemplate("", agent.platform);
  const effectiveMode = String(mode || resolveTemplateConnectMode(tpl)).trim().toLowerCase();
  const pollMin = Number(agent.poll_interval_min || tpl.poll_interval_min || 5) || 5;
  const promptCtx = {
    base: baseUrl,
    node: agent.id,
    role: agent.role === "leader" ? "leader" : "worker",
    token: effectiveMode === "mcp" ? "" : (token || "<AGENT_TOKEN>"),
    interval: pollMin,
  };

  // 用户在 agent_templates.json 显式配置了自定义 prompt 时，无论单轨模式为 mcp 还是 http 均优先尊重（MCP 模式下绝不注入 Token 明文）。
  if (String(tpl?.prompt || "").trim()) {
    return fillPromptPlaceholders(tpl.prompt, promptCtx);
  }

  if (effectiveMode === "mcp") {
    return buildAgentMcpPrompt({ agent, template: tpl });
  }

  const transport = agent.transport || tpl.transport || "poll";
  const platformId = tpl?.id || agent.platform || "generic";

  const defaultIntroFallback =
    transport === "longpoll"
      ? `你是常驻运行的 HTTP Agent，进程保持在线，向中台 ${baseUrl} 发起出站长轮询取任务，不开监听端口。下面是完整流程，不需要下载或运行任何脚本。`
      : transport === "webhook"
        ? `你是由中台 Webhook 门铃唤醒的 HTTP Agent，节点 ${agent.id}，Hub ${baseUrl}。门铃只提醒、不含指令正文，收到后回 Hub 拉详情。`
        : `我是 ${baseUrl} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你以节点 ${agent.id} 的身份，每 ${pollMin} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。`;

  const intro = tpl?.intro
    ? fillPromptPlaceholders(tpl.intro, promptCtx)
    : defaultIntroFallback;

  const customBuilder = PLATFORM_BUILDERS.get(platformId);
  if (customBuilder) {
    const customOut = customBuilder({ baseUrl, agent, token, tpl, pollMin, intro, transport });
    if (customOut) return customOut;
  }

  if (transport === "longpoll") {
    return buildGenericLongpollPrompt({ baseUrl, agent, token, tpl, pollMin, intro });
  }
  if (transport === "webhook") {
    return buildGenericWebhookPrompt({ baseUrl, agent, token, tpl, pollMin, intro });
  }
  return buildScheduledPrompt({
    baseUrl,
    agent,
    token,
    tpl,
    pollMin,
    intro,
  });
}

export { buildControllerMcpOnboarding, buildDeviceJoinCommands };
export function buildDeviceJoinCommand(opts) {
  return buildDeviceJoinCommands(opts).unix;
}
