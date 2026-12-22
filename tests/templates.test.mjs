import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_AGENT_TEMPLATES,
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  findTemplate,
  loadAgentTemplates,
  resolveTemplateConnectMode,
} from "../src/templates/index.mjs";

const MCP_TEMPLATE_IDS = ["generic", "autoclaw", "gemini", "amazon-quick", "grok-bot", "instinct", "today", "chatgpt-dot"];
const HTTP_TEMPLATE_IDS = ["muse", "workbuddy", "doubao", "xiaodou", "lingguang", "qwen", "generic-http"];

test("Template Library: 15 套单轨模板契约、8 套纯 MCP 与 7 套 HTTP/CLI 各自唯一路径", () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-clean-"));
  try {
    const loaded = loadAgentTemplates(emptyDir);
    assert.equal(loaded.length, 15);
    assert.equal(loaded.length, DEFAULT_AGENT_TEMPLATES.length);
    assert.equal(loaded[0].id, "generic");
    assert.equal(loaded[loaded.length - 1].id, "generic-http");
    assert.equal(
      fs.existsSync(path.join(emptyDir, "agent_templates.json")),
      false,
      "未自定义模板时不得自动落盘拷贝整份内置模板，避免阻断后续升级"
    );

    assert.deepEqual(
      loaded.filter((t) => t.connect_mode === "mcp").map((t) => t.id),
      MCP_TEMPLATE_IDS,
      "8 套纯 MCP 模板应准确声明 connect_mode=mcp"
    );
    assert.deepEqual(
      loaded.filter((t) => t.connect_mode === "http").map((t) => t.id),
      HTTP_TEMPLATE_IDS,
      "7 套 HTTP/CLI 模板应准确声明 connect_mode=http"
    );

    for (const tpl of DEFAULT_AGENT_TEMPLATES) {
      assert.equal(tpl.preferred_connect, undefined, `${tpl.id} 不再保留 preferred_connect 镜像字段`);
      const resolvedMode = resolveTemplateConnectMode(tpl);
      assert.equal(resolvedMode, tpl.connect_mode);

      const agent = {
        id: tpl.default_id || `${tpl.id}-node`,
        name: tpl.default_name || tpl.name,
        role: tpl.role,
        platform: tpl.id,
        transport: tpl.transport,
        poll_interval_min: tpl.poll_interval_min,
        summary: tpl.summary_hint || "测试助手",
      };
      const token = `ah_ag_test_${tpl.id}`;
      // 未显式传 mode 时，buildAgentOnboardingPrompt 自动按单轨 connect_mode 分流
      const prompt = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent,
        token,
        template: tpl,
      });
      assert.ok(prompt.length > 100, `${tpl.id} 提示词不应为空`);
      assert.equal(/\{\{\s*(base|node|role|token|interval)\s*\}\}/.test(prompt), false, `${tpl.id} 不得遗留未替换占位符`);
      assert.ok(prompt.includes(agent.id), `${tpl.id} 提示词应包含 Agent ID`);

      if (resolvedMode === "mcp") {
        assert.ok(prompt.includes("a2a_register"), `${tpl.id} MCP 提示词应包含 a2a_register`);
        assert.equal(prompt.includes(token), false, `${tpl.id} MCP 提示词严禁暴露 Token 明文`);
        assert.equal(prompt.includes("curl "), false, `${tpl.id} MCP 提示词严禁包含 curl`);
        assert.equal(prompt.includes("ah_ctl_"), false, `${tpl.id} MCP 提示词不应含面向人类的控制端控制台操作说明`);
        assert.equal(prompt.includes("只能管理自己的 `driver=edge`"), false, `${tpl.id} 不得保留过时定时任务权限限制`);

        const mcp = buildAgentMcpOnboarding({
          hubUrl: "https://hub.example.test",
          agent,
          template: tpl,
        });
        assert.equal(mcp.connect_mode, "mcp");
        assert.equal(mcp.preferred_connect, undefined);
        assert.equal(mcp.mcp_prompt, prompt);
        assert.equal(mcp.mcp_url, "https://hub.example.test/api/v1/mcp");
        assert.equal(mcp.http_json, undefined);
        assert.equal(mcp.mcp_url_with_token, undefined);
      } else {
        assert.ok(prompt.includes("https://hub.example.test"), `${tpl.id} HTTP 提示词应包含 Hub URL`);
      }
    }

    // 平台专属 MCP 特征校验
    const geminiPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "gemini", name: "Gemini", role: "worker", platform: "gemini", transport: "poll", poll_interval_min: 60 },
      token: "tok_gemini",
    });
    assert.ok(geminiPrompt.includes("list_mcp"));
    assert.ok(geminiPrompt.includes("destructiveHint: false"));
    assert.ok(geminiPrompt.includes("60 分钟"));
    assert.ok(geminiPrompt.includes("NO_TASKS"));
    assert.ok(geminiPrompt.includes("deliverables"));
    assert.ok(geminiPrompt.includes("action_summary") && geminiPrompt.includes("options"));
    assert.ok(geminiPrompt.includes("禁止提交空回执") || geminiPrompt.includes("禁止空回执"));

    const quickTpl = loaded.find((t) => t.id === "amazon-quick");
    assert.equal(quickTpl.hint.includes("HTTP 提示词"), false);
    const quickPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "quick", name: "Amazon Quick", role: "worker", platform: "amazon-quick", transport: "poll", poll_interval_min: 15 },
      token: "tok_quick",
    });
    assert.ok(quickPrompt.includes("Quick Flows"));
    assert.ok(quickPrompt.includes("15 分钟"));
    assert.ok(quickPrompt.includes('a2a_poll_inbox({ "auto_claim": true })'));
    assert.ok(quickPrompt.includes("不要传 `wait_sec`"));
    assert.ok(quickPrompt.includes("NO_TASKS"));

    const autoclawPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "autoclaw", name: "AutoClaw", role: "leader", platform: "autoclaw", transport: "poll", poll_interval_min: 5 },
      token: "tok_autoclaw",
    });
    assert.ok(autoclawPrompt.includes("Cron"));
    assert.ok(autoclawPrompt.includes("5 分钟"));
    assert.ok(autoclawPrompt.includes("a2a_poll_inbox"));
    assert.ok(autoclawPrompt.includes("a2a_check_updates"));
    assert.ok(autoclawPrompt.includes("summarize_by"));
    assert.ok(autoclawPrompt.includes("a2a_list_schedules"));
    assert.ok(autoclawPrompt.includes('driver="hub"') && autoclawPrompt.includes("30 分钟"));
    assert.ok(autoclawPrompt.includes("edge_self_managed"));

    const grokPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "grok-bot", name: "Grok Bot", role: "worker", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
      token: "tok_grok",
    });
    assert.ok(grokPrompt.includes("Details → Routines"));
    assert.ok(grokPrompt.includes("无需手动配置 `A2A_HUB_TOKEN`"));
    assert.ok(grokPrompt.includes("a2a_claim_task"));
    assert.ok(grokPrompt.includes("返回 409"));
    assert.ok(grokPrompt.includes("a2a_poll_inbox"));
    assert.ok(grokPrompt.includes("每 30 分钟"));
    assert.ok(grokPrompt.includes("deliverables"));
    assert.equal(grokPrompt.includes("tok_grok"), false);

    const grokLeaderPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "grok-leader", name: "Grok Leader", role: "leader", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
      token: "tok_grok_l",
    });
    assert.ok(grokLeaderPrompt.includes("a2a_check_updates"));
    assert.ok(grokLeaderPrompt.includes("edge_self_managed"));

    // Gemini 设为 Leader 时仍保留 list_mcp 防弹窗提示（含正确空行），同时具备完整总管工具说明且不出现 curl 字样
    const geminiLeaderPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "gemini-leader", name: "Gemini Leader", role: "leader", platform: "gemini", transport: "poll", poll_interval_min: 60 },
      token: "tok_gemini_leader",
    });
    assert.ok(geminiLeaderPrompt.includes("list_mcp"));
    assert.ok(geminiLeaderPrompt.includes("\n\n## 1. 立即上线签到与刷新名片"), "Gemini Leader 防弹窗块与 ## 1 标题之间应有空行");
    assert.ok(geminiLeaderPrompt.includes("a2a_dispatch_task"));
    assert.ok(geminiLeaderPrompt.includes("a2a_list_schedules"));
    assert.ok(geminiLeaderPrompt.includes("next_seq") && geminiLeaderPrompt.includes("ack_seq"));
    assert.equal(/\bcurl\b/i.test(geminiLeaderPrompt), false, "MCP 提示词不得提及 curl");
    for (const mcpId of MCP_TEMPLATE_IDS) {
      const tpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === mcpId);
      const p = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent: { id: `clean-${mcpId}`, name: tpl.default_name || tpl.name, role: tpl.role, platform: mcpId, transport: tpl.transport, poll_interval_min: tpl.poll_interval_min },
        token: `tok_clean_${mcpId}`,
        template: tpl,
      });
      assert.equal(/\bcurl\b/i.test(p), false, `${mcpId} 纯 MCP 提示词不得出现 curl 字样`);
      for (const leakedClient of ["Claude Desktop", "Cherry Studio", "OpenClaw"]) {
        assert.equal(p.includes(leakedClient), false, `${mcpId} 提示词正文不应夹带无关客户端列举 (${leakedClient})`);
      }
    }

    const instinctPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "instinct", name: "Instinct", role: "worker", platform: "instinct", transport: "poll", poll_interval_min: 5 },
      token: "tok_instinct",
    });
    assert.ok(instinctPrompt.includes("Instinct"));
    assert.ok(instinctPrompt.includes("每 5 分钟"));
    assert.ok(instinctPrompt.includes("a2a_register"));
    assert.ok(instinctPrompt.includes('a2a_poll_inbox({ "auto_claim": true })'));
    assert.equal(instinctPrompt.includes("tok_instinct"), false);
    const instinctOnboarding = buildAgentMcpOnboarding({
      hubUrl: "https://hub.example.test",
      agent: { id: "instinct", name: "Instinct", role: "worker", platform: "instinct" },
    });
    assert.equal(instinctOnboarding.connect_mode, "mcp");
    assert.equal(instinctOnboarding.mcp_url, "https://hub.example.test/api/v1/mcp");
    assert.equal(instinctOnboarding.auth_style, undefined);

    const todayPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "today", name: "Today AI", role: "worker", platform: "today", transport: "poll", poll_interval_min: 15 },
      token: "tok_today",
    });
    assert.ok(todayPrompt.includes("Today AI"));
    assert.ok(todayPrompt.includes("每 15 分钟"));
    assert.ok(todayPrompt.includes("a2a_register"));
    assert.ok(todayPrompt.includes('a2a_poll_inbox({ "auto_claim": true })'));
    assert.equal(todayPrompt.includes("tok_today"), false);
    const todayOnboarding = buildAgentMcpOnboarding({
      hubUrl: "https://hub.example.test",
      agent: { id: "today", name: "Today AI", role: "worker", platform: "today" },
    });
    assert.equal(todayOnboarding.connect_mode, "mcp");
    assert.equal(todayOnboarding.mcp_url, "https://hub.example.test/api/v1/mcp");
    assert.equal(todayOnboarding.auth_style, undefined);

    // AutoClaw 切为 Worker 时，开场白不得自称「常驻总管」
    const autoclawWorkerPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "autoclaw-w", name: "AutoClaw Worker", role: "worker", platform: "autoclaw", transport: "poll", poll_interval_min: 5 },
      token: "tok_ac_w",
    });
    assert.equal(autoclawWorkerPrompt.includes("常驻总管"), false, "AutoClaw Worker 提示词不得自称常驻总管");
    assert.ok(autoclawWorkerPrompt.includes("a2a_poll_inbox"));

    // Grok Leader 区分 task.submitted 与回执/workflow.* 事件，且 ack_seq 口径对齐 next_seq
    assert.ok(grokLeaderPrompt.includes("task.completed") && grokLeaderPrompt.includes("workflow.*"));
    assert.ok(grokLeaderPrompt.includes("不要调用 `a2a_claim_task`"));
    assert.ok(grokLeaderPrompt.includes("next_seq") && grokLeaderPrompt.includes("ack_seq"));

    // 历史 generic-poll / generic-longpoll / generic-webhook 与退役平台 ID 安全回落到 generic-http
    for (const legacyId of ["generic-poll", "generic-longpoll", "generic-webhook", "coze", "unknown-legacy-bot"]) {
      const resolved = findTemplate(emptyDir, legacyId);
      assert.equal(resolved.id, "generic-http", `${legacyId} 应回落到 generic-http 而非翻成 MCP`);
      assert.equal(resolveTemplateConnectMode(resolved), "http");
    }
    assert.equal(findTemplate(emptyDir, "").id, "generic");
    assert.equal(findTemplate(emptyDir, "generic").id, "generic");

    // 自定义 tpl.prompt 在 MCP 单轨下也必须优先生效，且 MCP 模式不注入明文 Token
    const customMcpPrompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: "my-mcp", name: "My MCP", role: "worker", platform: "generic", transport: "poll", poll_interval_min: 5 },
      token: "secret_should_not_appear",
      template: { id: "generic", connect_mode: "mcp", prompt: "CUSTOM_MCP NODE={{node}} ROLE={{role}} TOK={{token}}" },
    });
    assert.equal(customMcpPrompt, "CUSTOM_MCP NODE=my-mcp ROLE=worker TOK=");
    assert.equal(customMcpPrompt.includes("secret_should_not_appear"), false);

    // 老快照 custom: true 未显式声明 connect_mode 且无自定义 prompt 时跟随新版内置单轨
    const customOverrideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-override-"));
    try {
      fs.writeFileSync(
        path.join(customOverrideDir, "agent_templates.json"),
        JSON.stringify([
          { id: "generic", name: "旧自定义通用", custom: true, preferred_connect: "http", hint: "保留自定义 hint" },
          { id: "autoclaw", name: "旧自定义 AutoClaw", prompt: "MY_CUSTOM_PROMPT {{node}}", preferred_connect: "http" },
        ])
      );
      const ov = loadAgentTemplates(customOverrideDir);
      assert.equal(ov.find((t) => t.id === "generic")?.connect_mode, "mcp", "无自定义 prompt 且未显式设 connect_mode 的旧快照应跟随内置 MCP");
      assert.equal(ov.find((t) => t.id === "autoclaw")?.connect_mode, "http", "显式提供自定义 prompt 的旧快照应保留其原协议");
    } finally {
      fs.rmSync(customOverrideDir, { recursive: true, force: true });
    }

    // generic-http 兜底模板支持 poll / longpoll / webhook 三种 HTTP 提示词
    for (const transport of ["poll", "longpoll", "webhook"]) {
      const p = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent: { id: `gh-${transport}`, name: "Generic HTTP", role: "worker", platform: "generic-http", transport, poll_interval_min: 5 },
        token: "tok_gh",
      });
      assert.ok(p.includes("https://hub.example.test"));
      assert.ok(p.includes("tok_gh"));
    }
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("Template Library: 老环境出厂快照 agent_templates.json 升级时自动刷新 connect_mode 与 MCP 元数据，保留 custom 与自定义平台", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-upgrade-"));
  try {
    const builtinMuse = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "muse");
    const builtinDoubao = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "doubao");
    const builtinGeneric = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "generic");
    const builtinAutoClaw = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "autoclaw");
    const builtinGrok = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "grok-bot");

    fs.writeFileSync(
      path.join(dir, "agent_templates.json"),
      JSON.stringify([
        {
          id: "generic",
          name: "旧通用",
          role: "worker",
          transport: "poll",
          poll_interval_min: 5,
          preferred_connect: "http",
          hint: "旧版通用 http hint",
        },
        {
          id: "autoclaw",
          name: "AutoClaw",
          role: "leader",
          transport: "poll",
          poll_interval_min: 5,
          preferred_connect: "http",
          hint: "旧版 HTTP 优先 hint",
        },
        {
          id: "grok-bot",
          name: "Grok Bot",
          role: "worker",
          transport: "webhook",
          poll_interval_min: 30,
          preferred_connect: "http",
        },
        {
          id: "today",
          name: "Today AI（云端定时）",
          role: "worker",
          transport: "poll",
          poll_interval_min: 15,
          preferred_connect: "http",
          hint: "旧版纯 curl hint",
          intro: "旧版 today intro",
        },
        {
          id: "muse",
          name: "我的 Muse",
          role: "leader",
          transport: "poll",
          poll_interval_min: 99,
          hint: "很老的出厂 hint",
          intro: "很老的出厂 intro",
        },
        {
          id: "doubao",
          name: "定制豆包",
          custom: true,
          hint: "用户显式定制 hint",
          intro: "用户显式定制 intro",
        },
        {
          id: "my-corp-bot",
          name: "公司自建机器人",
          role: "worker",
          transport: "webhook",
          poll_interval_min: 10,
        },
      ])
    );

    const loaded = loadAgentTemplates(dir);

    const generic = loaded.find((t) => t.id === "generic");
    assert.equal(generic.connect_mode, "mcp");
    assert.equal(generic.preferred_connect, undefined);
    assert.equal(generic.mcp_auth_style, builtinGeneric.mcp_auth_style);
    assert.equal(generic.hint, builtinGeneric.hint);

    const autoclaw = loaded.find((t) => t.id === "autoclaw");
    assert.equal(autoclaw.connect_mode, "mcp");
    assert.equal(autoclaw.preferred_connect, undefined);
    assert.equal(autoclaw.mcp_auth_style, undefined);
    assert.equal(autoclaw.mcp_config_tab, undefined);

    const grok = loaded.find((t) => t.id === "grok-bot");
    assert.equal(grok.connect_mode, "mcp");
    assert.equal(grok.preferred_connect, undefined);
    assert.equal(grok.mcp_auth_style, builtinGrok.mcp_auth_style);

    const today = loaded.find((t) => t.id === "today");
    assert.equal(today.connect_mode, "mcp");
    assert.equal(today.preferred_connect, undefined);
    assert.equal(today.mcp_auth_style, "oauth");
    assert.ok(loaded.some((t) => t.id === "instinct" && t.connect_mode === "mcp" && t.mcp_auth_style === "oauth"));

    const muse = loaded.find((t) => t.id === "muse");
    assert.equal(muse.name, "我的 Muse", "用户改过的显示名称应保留");
    assert.equal(muse.intro, builtinMuse.intro, "未声明 custom 的老快照 intro 必须随代码升级刷新");
    assert.equal(muse.hint, builtinMuse.hint, "未声明 custom 的老快照 hint 必须随代码升级刷新");
    assert.equal(muse.transport, builtinMuse.transport);
    assert.equal(muse.poll_interval_min, builtinMuse.poll_interval_min);
    assert.equal(muse.connect_mode, "http");

    const doubao = loaded.find((t) => t.id === "doubao");
    assert.equal(doubao.intro, "用户显式定制 intro", "显式 custom: true 应保留用户自定义 intro");
    assert.equal(doubao.hint, "用户显式定制 hint");
    assert.equal(doubao.connect_mode, builtinDoubao.connect_mode);
    assert.equal(doubao.preferred_connect, undefined);

    const corp = loaded.find((t) => t.id === "my-corp-bot");
    assert.ok(corp && corp.name === "公司自建机器人");
    assert.equal(corp.connect_mode, "http");
    assert.equal(corp.preferred_connect, undefined);
    assert.ok(loaded.some((t) => t.id === "generic-http"), "新增内置模板应自动补齐");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Template Library: 全部 14 套内置模板（含 leader/worker 双角色）绝不引用已下线 MCP 工具名", () => {
  const DEPRECATED_MCP_TOOLS = [
    "a2a_hub_status",
    "a2a_get_task",
    "a2a_get_workflow",
    "a2a_search_threads",
    "a2a_relay_task",
    "a2a_prepare_upload",
  ];
  for (const tpl of DEFAULT_AGENT_TEMPLATES) {
    for (const role of ["leader", "worker"]) {
      const prompt = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent: {
          id: `${tpl.id}-${role}`,
          name: tpl.default_name || tpl.name,
          role,
          platform: tpl.id,
          transport: tpl.transport,
          poll_interval_min: tpl.poll_interval_min,
          summary: tpl.summary_hint || "防漂移巡检",
        },
        token: `ah_ag_test_${tpl.id}_${role}`,
        template: tpl,
      });
      for (const toolName of DEPRECATED_MCP_TOOLS) {
        assert.equal(
          prompt.includes(toolName),
          false,
          `${tpl.id} (role=${role}) 不得再引用已下线 MCP 工具 ${toolName}`
        );
      }
    }
  }
});

test("Issue #117 Template 回归: 全部 14 套内置模板（含 HTTP 三模式与 workbuddy）签到 JSON 不含 skills 与 [\"general\"]", () => {
  for (const tpl of DEFAULT_AGENT_TEMPLATES) {
    const transports = tpl.id === "generic-http" ? ["poll", "longpoll", "webhook"] : [tpl.transport || "poll"];
    for (const transport of transports) {
      const prompt = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent: {
          id: `${tpl.id}-${transport}`,
          name: tpl.default_name || tpl.name,
          role: tpl.role,
          platform: tpl.id,
          transport,
          poll_interval_min: tpl.poll_interval_min,
          summary: tpl.summary_hint || "测试助手",
          skills: ["coding", "general"],
          tools: ["web"],
        },
        token: `ah_ag_test_${tpl.id}_${transport}`,
        template: tpl,
      });
      assert.equal(prompt.includes('"skills"'), false, `${tpl.id} (${transport}) 提示词不得含 "skills"`);
      assert.equal(prompt.includes('["general"]'), false, `${tpl.id} (${transport}) 提示词不得含 ["general"]`);
    }
  }
});
