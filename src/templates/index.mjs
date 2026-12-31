// 独立平台模板库总入口：
// 1. 每个平台的元数据与实测专属提示词独立存放在 src/templates/platforms/<id>.mjs，方便增改与维护；
// 2. 不再在首次启动时把内置模板整份拷进配置目录 agent_templates.json，彻底避免升级内置模板后老环境被旧文件遮盖；
// 3. 若配置目录存在 agent_templates.json：自定义平台完整保留；内置平台默认随新版代码自动刷新 intro/hint/transport/poll_interval_min 等元数据，除非显式声明 custom: true 或自定义 prompt。

import fs from "node:fs";
import path from "node:path";
import { isEnLocale } from "../core/i18n.mjs";
import { buildAgentHttpPromptEn, buildAgentMcpPromptEn, localizeTemplateMeta } from "./en.mjs";
import * as amazonQuick from "./platforms/amazon-quick.mjs";
import * as autoclaw from "./platforms/autoclaw.mjs";
import * as chatgptDot from "./platforms/chatgpt-dot.mjs";
import * as doubao from "./platforms/doubao.mjs";
import * as gemini from "./platforms/gemini.mjs";
import * as generic from "./platforms/generic.mjs";
import * as genericHttp from "./platforms/generic-http.mjs";
import * as grokBot from "./platforms/grok-bot.mjs";
import * as grokBuild from "./platforms/grok-build.mjs";
import * as instinct from "./platforms/instinct.mjs";
import * as lingguang from "./platforms/lingguang.mjs";
import * as muse from "./platforms/muse.mjs";
import * as pickle from "./platforms/pickle.mjs";
import * as qwen from "./platforms/qwen.mjs";
import * as today from "./platforms/today.mjs";
import * as workbuddy from "./platforms/workbuddy.mjs";
import * as xiaodou from "./platforms/xiaodou.mjs";
import {
  buildAgentMcpOnboarding as buildMcpOnboardingBase,
  buildAgentMcpPrompt as buildMcpPromptBase,
  buildDeviceJoinCommands,
  buildGenericHttpPrompt,
  defaultHttpIntro,
  fillPromptPlaceholders,
} from "./shared.mjs";

const PLATFORM_MODULES = [
  generic,
  muse,
  autoclaw,
  gemini,
  amazonQuick,
  grokBot,
  grokBuild,
  instinct,
  today,
  chatgptDot,
  workbuddy,
  doubao,
  xiaodou,
  lingguang,
  qwen,
  pickle,
  genericHttp,
];

export const DEFAULT_AGENT_TEMPLATES = PLATFORM_MODULES.map((m) => m.meta);

const PLATFORM_BUILDERS = new Map(
  PLATFORM_MODULES.filter((m) => typeof m.buildPrompt === "function").map((m) => [m.meta.id, m.buildPrompt])
);

const PLATFORM_MCP_BUILDERS = new Map(
  PLATFORM_MODULES.filter((m) => typeof m.buildMcpPrompt === "function").map((m) => [m.meta.id, m.buildMcpPrompt])
);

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

export function localizeTemplate(template, locale = "zh-CN") {
  return isEnLocale(locale) ? localizeTemplateMeta(template, "en") : template;
}

export function loadAgentTemplates(configDir, { locale = "zh-CN" } = {}) {
  const filePath = configDir ? path.join(configDir, "agent_templates.json") : "";
  const applyLocale = (list) => (isEnLocale(locale) ? list.map((t) => localizeTemplateMeta(t, "en")) : list);
  // 不主动落盘复制整份内置模板：只有用户主动放置自定义覆盖文件时才读取合并，保证升级内置模板全员生效。
  if (!filePath || !fs.existsSync(filePath)) {
    return applyLocale(DEFAULT_AGENT_TEMPLATES);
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
            const { preferred_connect: _legacyConnect, ...restCustom } = t;
            return {
              ...restCustom,
              connect_mode: customMode,
            };
          }
          const hasCustomPrompt = Boolean(String(t.prompt || "").trim());
          const isExplicitOverride = Boolean(t.custom) || hasCustomPrompt;
          if (isExplicitOverride) {
            // 仅显式声明 connect_mode 或提供自定义 prompt 时才沿用旧协议；老快照无 connect_mode 且无自定义 prompt 时跟随新版内置单轨。
            const overrideMode = resolveTemplateConnectMode({
              connect_mode:
                t.connect_mode ||
                (hasCustomPrompt ? t.preferred_connect || builtin.connect_mode : builtin.connect_mode),
            });
            const { preferred_connect: _legacyConnect, ...restOverride } = t;
            return {
              ...builtin,
              ...restOverride,
              connect_mode: overrideMode,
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
      return applyLocale(extras.length ? [...hydrated, ...extras] : hydrated);
    }
  } catch {}
  return applyLocale(DEFAULT_AGENT_TEMPLATES);
}

export function findTemplate(configDir, platformId, { locale = "zh-CN" } = {}) {
  const list = loadAgentTemplates(configDir, { locale });
  const raw = String(platformId || "").trim();
  if (!raw || raw === "generic") {
    return list.find((t) => t.id === "generic") || localizeTemplate(DEFAULT_AGENT_TEMPLATES[0], locale);
  }
  const exact = list.find((t) => t.id === raw);
  if (exact) return exact;
  // 历史与未知老平台 ID 安全回落到 generic-http，避免存量 HTTP Agent 被静默翻成 MCP。
  return (
    list.find((t) => t.id === "generic-http") ||
    localizeTemplate(DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "generic-http"), locale) ||
    list.find((t) => t.id === "generic") ||
    localizeTemplate(DEFAULT_AGENT_TEMPLATES[0], locale)
  );
}

export function buildAgentMcpPrompt({ hubUrl = "", agent, template, locale = "zh-CN", outboundEnabled = true }) {
  const baseUrl = hubUrl ? String(hubUrl).replace(/\/+$/, "") : "";
  const tpl = template || findTemplate("", agent?.platform, { locale });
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
  if (isEnLocale(locale)) {
    return buildAgentMcpPromptEn({ hubUrl: baseUrl, agent, template: tpl, outboundEnabled });
  }
  const platformId = tpl?.id || agent?.platform || "generic";
  const customMcpBuilder = PLATFORM_MCP_BUILDERS.get(platformId);
  if (customMcpBuilder && outboundEnabled) {
    const customOut = customMcpBuilder({ hubUrl: baseUrl, agent, template: tpl });
    if (customOut) return customOut;
  }
  return buildMcpPromptBase({ hubUrl: baseUrl, agent, template: tpl, defaultTemplate: DEFAULT_AGENT_TEMPLATES[0], outboundEnabled });
}

export function buildAgentMcpOnboarding({ hubUrl, agent, token, template, locale = "zh-CN", outboundEnabled = true }) {
  const baseUrl = String(hubUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const tpl = template || findTemplate("", agent.platform, { locale });
  const mcpPrompt = buildAgentMcpPrompt({ hubUrl: baseUrl, agent, template: tpl, locale, outboundEnabled });
  return buildMcpOnboardingBase({ hubUrl: baseUrl, agent, token, template: tpl, mcpPrompt });
}

export function buildAgentOnboardingPrompt({ hubUrl, agent, token, template, mode = "", locale = "zh-CN", outboundEnabled = true }) {
  const baseUrl = String(hubUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const tpl = template || findTemplate("", agent.platform, { locale });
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
    return buildAgentMcpPrompt({ hubUrl: baseUrl, agent, template: tpl, locale, outboundEnabled });
  }

  const transport = agent.transport || tpl.transport || "poll";
  if (isEnLocale(locale)) {
    return buildAgentHttpPromptEn({ baseUrl, agent, token, template: tpl, pollMin, transport });
  }

  const platformId = tpl?.id || agent?.platform || "generic";

  const intro = tpl?.intro
    ? fillPromptPlaceholders(tpl.intro, promptCtx)
    : defaultHttpIntro({ baseUrl, agent, pollMin, transport });

  const customBuilder = PLATFORM_BUILDERS.get(platformId);
  if (customBuilder) {
    const customOut = customBuilder({ baseUrl, agent, token, tpl, pollMin, intro, transport });
    if (customOut) return customOut;
  }

  return buildGenericHttpPrompt({ baseUrl, agent, token, tpl, pollMin, intro, transport });
}

export { buildDeviceJoinCommands };
