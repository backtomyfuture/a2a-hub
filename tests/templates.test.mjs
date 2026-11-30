import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_AGENT_TEMPLATES,
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  loadAgentTemplates,
} from "../src/templates/index.mjs";

test("Template Library: 无自定义时不写盘遮盖升级，全平台契约均生成合法提示词", () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-clean-"));
  try {
    const loaded = loadAgentTemplates(emptyDir);
    assert.equal(loaded.length, DEFAULT_AGENT_TEMPLATES.length);
    assert.equal(
      fs.existsSync(path.join(emptyDir, "agent_templates.json")),
      false,
      "未自定义模板时不得自动落盘拷贝整份内置模板，避免阻断后续升级"
    );

    // 对全部内置模板（含小豆共 12 套）校验基本接入契约（HTTP + MCP 双轨均不崩溃且核心占位符完全替换）
    assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "xiaodou"), "应包含小豆（豆包工作沙箱）预设模板");
    for (const tpl of DEFAULT_AGENT_TEMPLATES) {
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
      const httpPrompt = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent,
        token,
        template: tpl,
      });
      assert.ok(httpPrompt.length > 100, `${tpl.id} HTTP 提示词不应为空`);
      assert.equal(/\{\{\s*(base|node|role|token|interval)\s*\}\}/.test(httpPrompt), false, `${tpl.id} 不得遗留未替换占位符`);
      assert.ok(httpPrompt.includes("https://hub.example.test"), `${tpl.id} 提示词应包含 Hub URL`);
      assert.ok(httpPrompt.includes(agent.id), `${tpl.id} 提示词应包含 Agent ID`);

      const mcp = buildAgentMcpOnboarding({
        hubUrl: "https://hub.example.test",
        agent,
        token,
        template: tpl,
      });
      assert.ok(mcp.mcp_prompt.includes("a2a_register"), `${tpl.id} MCP 提示词应包含 a2a_register`);
      assert.equal(mcp.mcp_prompt.includes(token), false, `${tpl.id} MCP 提示词严禁暴露 Token 明文`);
      assert.ok(mcp.http_json.includes(token), `${tpl.id} MCP HTTP 配置应携带 Token`);
    }
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("Template Library: 老环境出厂快照 agent_templates.json 升级时自动刷新内置 intro/hint，同时保留显式 custom/prompt 与自定义平台", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-upgrade-"));
  try {
    const builtinMuse = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "muse");
    const builtinDoubao = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "doubao");
    fs.writeFileSync(
      path.join(dir, "agent_templates.json"),
      JSON.stringify([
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
    const muse = loaded.find((t) => t.id === "muse");
    assert.equal(muse.name, "我的 Muse", "用户改过的显示名称应保留");
    assert.equal(muse.intro, builtinMuse.intro, "未声明 custom 的老快照 intro 必须随代码升级刷新");
    assert.equal(muse.hint, builtinMuse.hint, "未声明 custom 的老快照 hint 必须随代码升级刷新");
    assert.equal(muse.transport, builtinMuse.transport);
    assert.equal(muse.poll_interval_min, builtinMuse.poll_interval_min);

    const doubao = loaded.find((t) => t.id === "doubao");
    assert.equal(doubao.intro, "用户显式定制 intro", "显式 custom: true 应保留用户自定义 intro");
    assert.equal(doubao.hint, "用户显式定制 hint");
    assert.equal(doubao.preferred_connect, builtinDoubao.preferred_connect);

    const corp = loaded.find((t) => t.id === "my-corp-bot");
    assert.ok(corp && corp.name === "公司自建机器人");
    assert.ok(loaded.some((t) => t.id === "xiaodou"), "新增内置模板应自动补齐");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
