// Issue #248 独立黑盒对抗性测试（grok-build 模板 + 多实例专属 MCP URL + Webhook Auth Header 归一化）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { signWebhookPayload, WebhookDispatcher } from "../src/core/webhooks.mjs";
import { HubStore } from "../src/store/db.mjs";
import {
  DEFAULT_AGENT_TEMPLATES,
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  loadAgentTemplates,
  resolveTemplateConnectMode,
} from "../src/templates/index.mjs";
import { MCP_OWNER_APPROVAL_RULE } from "../src/templates/shared.mjs";
import { renderResultStep } from "../src/web/components/add-modal.js";
import { renderAgentOnboardingSection } from "../src/web/components/onboarding-box.js";
import { setLocale } from "../src/web/i18n.js";
import { resolveAgentBrand } from "../src/web/icons.js";

const OWNER_TOKEN = "grok_build_adv_owner";
const LEGACY_MCP_IDS = ["generic", "autoclaw", "gemini", "amazon-quick", "grok-bot", "instinct", "today", "chatgpt-dot"];
const DEPRECATED_MCP_TOOLS = [
  "a2a_hub_status",
  "a2a_get_task",
  "a2a_get_workflow",
  "a2a_search_threads",
  "a2a_relay_task",
  "a2a_prepare_upload",
];
const FORBIDDEN_GLOBAL_SCOPE_RE =
  /全程(?:请|只|仅)?(?:直接|允许|可|仅可)?(?:调用|使用)\s*(?:`?a2a-hub`?\s*的?\s*)?(?:MCP\s*)?工具|(?<!与中台通信)(?:仅用|仅使用|只能用|只能使用|仅限用|仅限使用|仅限|只允许(?:调用|使用)|仅允许(?:调用|使用)|仅调用|只调用)\s*(?:`?a2a-hub`?\s*的?\s*)?MCP\s*工具|禁止(?:调用|使用)\s*(?:`?a2a-hub`?\s*)?MCP\s*以外的工具|除\s*(?:`?a2a-hub`?\s*)?MCP\s*工具外不得/;

function assertNoHan(text, label) {
  const m = String(text || "").match(/[\u4e00-\u9fa5]+/);
  assert.equal(m, null, `${label} 不应残留中文字符，发现: "${m?.[0]}"`);
}

function extractStandaloneRuleBlock(prompt, locale) {
  if (locale === "zh-CN") {
    const startMatch = /^【执行规则开始】$/m.exec(prompt);
    const endMatch = /^【执行规则结束】$/m.exec(prompt);
    assert.ok(
      startMatch && endMatch && endMatch.index > startMatch.index,
      "中文提示词必须包含独立成行的【执行规则开始】…【执行规则结束】自包含执行块"
    );
    return prompt.slice(startMatch.index + startMatch[0].length, endMatch.index).trim();
  }
  const startMatch =
    /^[ \t]*(?:(?:\[|===|---|<<<|<!--)\s*)?(?:(?:BEGIN|START)\s+(?:EXECUTION|AUTOMATION)\s+RULES?|(?:EXECUTION|AUTOMATION)\s+RULES?\s*(?:START|BEGIN))(?:\s*(?:\]|===|---|>>>|-->))?[ \t]*$/im.exec(
      prompt
    );
  const endMatch =
    /^[ \t]*(?:(?:\[|===|---|<<<|<!--)\s*)?(?:(?:END|STOP)\s+(?:EXECUTION|AUTOMATION)\s+RULES?|(?:EXECUTION|AUTOMATION)\s+RULES?\s*(?:END|STOP))(?:\s*(?:\]|===|---|>>>|-->))?[ \t]*$/im.exec(
      prompt
    );
  assert.ok(
    startMatch && endMatch && endMatch.index > startMatch.index,
    "英文提示词也必须包含独立成行、显式起止标记的自包含执行块（供 Automation 原样复制）"
  );
  return prompt.slice(startMatch.index + startMatch[0].length, endMatch.index).trim();
}

async function withHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-grok-build-adv-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN, AH_TIMEZONE: "Asia/Shanghai" },
    withDeviceDaemon: false,
  });
  try {
    await fn({ rt, dir, owner: new GatewayClient(rt.url, { token: OWNER_TOKEN }) });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("1. MCP Agent 默认专属 MCP URL 与 grok-build 多实例隔离（含 OAuth PRM 实探、UI 引导、老快照升级与图标）", async () => {
  await withHub(async ({ rt, owner }) => {
    // 1) 模板注册与双语元数据
    const tplZhRes = await owner.get("/api/v1/templates");
    const tplEnRes = await owner.get("/api/v1/templates?lang=en");
    assert.equal(tplZhRes.templates.length, 16, "应包含 16 套单轨内置模板（10 MCP + 6 HTTP/CLI）");
    assert.equal(tplEnRes.templates.length, 16);

    const gbZh = tplZhRes.templates.find((t) => t.id === "grok-build");
    const gbEn = tplEnRes.templates.find((t) => t.id === "grok-build");
    assert.ok(gbZh && gbEn, "中英文模板列表均须注册 grok-build");
    assert.equal(gbZh.connect_mode, "mcp");
    assert.equal(gbZh.transport, "webhook");
    assert.equal(gbZh.webhook_header, "Authorization");
    assert.equal(gbZh.poll_interval_min, 60);
    assert.equal(gbZh.mcp_auth_style, "oauth");
    for (const field of [
      "name",
      "badge",
      "hint",
      "summary_hint",
      "intro",
      "webhook_url_placeholder",
      "webhook_key_placeholder",
    ]) {
      assert.ok(String(gbEn[field] || "").trim().length > 0, `英文元数据缺少 ${field}`);
      assertNoHan(gbEn[field], `grok-build EN meta.${field}`);
    }

    // 2) 先建 grok-bot 与 generic，验证所有 MCP Agent 默认专属入口；控制端仍走通用入口
    const grokBot = await owner.post("/api/v1/agents", {
      platform: "grok-bot",
      name: "Grok Bot",
      id: "grok-bot",
    });
    const genericAg = await owner.post("/api/v1/agents", {
      platform: "generic",
      name: "Generic MCP",
      id: "generic-1",
    });
    assert.equal(grokBot.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot`, "grok-bot 默认 mcp_url 必须是专属入口");
    assert.equal(grokBot.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot`);
    assert.equal(genericAg.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/generic-1`, "generic 默认 mcp_url 必须是专属入口");
    assert.equal((await owner.get("/api/v1/agents/grok-bot/onboarding")).mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot`);
    assert.equal((await owner.get("/api/v1/admin/controllers")).mcp_url, `${rt.url}/api/v1/mcp`);

    for (const legacyId of LEGACY_MCP_IDS) {
      const tpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === legacyId);
      assert.ok(tpl, `存量 MCP 模板 ${legacyId} 不应丢失`);
      const onb = buildAgentMcpOnboarding({
        hubUrl: "https://hub.example.test",
        agent: { id: `legacy-${legacyId}`, name: tpl.default_name || legacyId, role: tpl.role, platform: legacyId },
        template: tpl,
      });
      assert.equal(onb.mcp_url, `https://hub.example.test/api/v1/mcp/agents/legacy-${legacyId}`, `存量模板 ${legacyId} 默认应下发专属入口`);
      assert.equal(onb.agent_mcp_url, `https://hub.example.test/api/v1/mcp/agents/legacy-${legacyId}`);
    }

    // 3) grok-build 单模板多实例（含先留空 webhook_url、显式 OS 实例、默认 ID 自动顺延与重名 409）
    const createdInstances = [];
    for (const [id, name, summary] of [
      ["gb-macos", "Grok Build macOS", "Hosted macOS Xcode sandbox"],
      ["gb-win", "Grok Build Windows", "Hosted Windows CI sandbox"],
      ["gb-linux", "Grok Build Linux", "Hosted Ubuntu sandbox"],
    ]) {
      const res = await owner.post("/api/v1/agents", { platform: "grok-build", id, name, summary });
      assert.equal(res.connect_mode, "mcp");
      assert.equal(res.token, null, "MCP 单轨模板不应下发静态 Agent Token");
      assert.equal(res.agent.transport, "webhook");
      assert.equal(res.agent.webhook_header, "Authorization");
      assert.equal(res.agent.poll_interval_min, 60);
      createdInstances.push(res);
    }

    const def1 = await owner.post("/api/v1/agents", {
      platform: "grok-build",
      name: "Grok Build",
      id: "grok-build",
      id_is_default: true,
      summary: "Cloud build sandbox 1",
    });
    const def2 = await owner.post("/api/v1/agents", {
      platform: "grok-build",
      name: "Grok Build",
      id: "grok-build",
      id_is_default: true,
      summary: "Cloud build sandbox 2",
    });
    assert.equal(def1.agent.id, "grok-build");
    assert.equal(def2.agent.id, "grok-build-2");
    createdInstances.push(def1, def2);

    await assert.rejects(
      () => owner.post("/api/v1/agents", { platform: "grok-build", name: "Dup", id: "gb-macos" }),
      (err) => err.status === 409,
      "手输重复实例 ID 必须返回 409"
    );

    const seenUrls = new Set();
    for (const item of createdInstances) {
      const expectedDedicated = `${rt.url}/api/v1/mcp/agents/${item.agent.id}`;
      assert.equal(
        item.mcp_onboarding.mcp_url,
        expectedDedicated,
        `grok-build 实例 ${item.agent.id} 创建返回的 mcp_url 必须直接指向专属地址`
      );
      seenUrls.add(item.mcp_onboarding.mcp_url);

      const onbZh = await owner.get(`/api/v1/agents/${item.agent.id}/onboarding`);
      const onbEn = await owner.get(`/api/v1/agents/${item.agent.id}/onboarding?lang=en`);
      assert.equal(onbZh.mcp_onboarding.mcp_url, expectedDedicated);
      assert.equal(onbEn.mcp_onboarding.mcp_url, expectedDedicated);
      assertNoHan(onbEn.onboarding_prompt, `GET onboarding?lang=en (${item.agent.id})`);
    }
    assert.equal(seenUrls.size, 5, "5 个 grok-build 实例应各自拥有互不冲突的专属 MCP URL");

    // 4) 端到端验证专属 URL 的 #247 OAuth PRM 发现真实可用，互不串号
    for (const id of ["gb-macos", "gb-win"]) {
      const prmResp = await fetch(`${rt.url}/.well-known/oauth-protected-resource/api/v1/mcp/agents/${id}`);
      assert.equal(prmResp.status, 200);
      const prm = await prmResp.json();
      assert.equal(prm.resource, `${rt.url}/api/v1/mcp/agents/${id}`);
    }

    // 5) 控制台接入 UI：MCP Agent 创建结果页直接展示专属地址
    setLocale("zh-CN", { persist: false, notify: false });
    const gbCreateHtml = renderResultStep({
      kind: "agent",
      title: "已添加",
      connectMode: "mcp",
      platform: "grok-build",
      role: "worker",
      copyText: createdInstances[0].onboarding_prompt,
      mcpOnboarding: createdInstances[0].mcp_onboarding,
    });
    assert.ok(
      gbCreateHtml.includes(`${rt.url}/api/v1/mcp/agents/gb-macos`),
      "grok-build 创建成功页必须直接呈现该实例专属 MCP URL，不能只给通用 /api/v1/mcp"
    );

    const gbDrawerHtml = renderAgentOnboardingSection({
      mcpOnboarding: createdInstances[0].mcp_onboarding,
      connectMode: "mcp",
      platform: "grok-build",
      showDedicatedTrial: true,
      agentId: "gb-macos",
    });
    assert.ok(gbDrawerHtml.includes(`${rt.url}/api/v1/mcp/agents/gb-macos`));
    assert.equal(
      gbDrawerHtml.includes("data-dedicated-mcp-trial"),
      false,
      "主地址已是专属路径时，详情抽屉不应再重复折叠一层相同地址的试用区块"
    );

    const botCreateHtml = renderResultStep({
      kind: "agent",
      title: "已添加",
      connectMode: "mcp",
      platform: "grok-bot",
      role: "worker",
      copyText: grokBot.onboarding_prompt,
      mcpOnboarding: grokBot.mcp_onboarding,
    });
    assert.ok(botCreateHtml.includes(`${rt.url}/api/v1/mcp/agents/grok-bot`));
    assert.equal(botCreateHtml.includes("data-dedicated-mcp-trial"), false, "默认已是专属地址时，创建结果页不应再折叠试用入口");

    // 6) 老快照升级自动补齐 grok-build，且自定义实例名仍命中品牌图标而非退回默认机器人图标
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-gb-upgrade-"));
    try {
      fs.writeFileSync(
        path.join(legacyDir, "agent_templates.json"),
        JSON.stringify([{ id: "grok-bot", name: "旧 Grok", transport: "webhook", preferred_connect: "http" }])
      );
      const merged = loadAgentTemplates(legacyDir);
      const upgradedGb = merged.find((t) => t.id === "grok-build");
      assert.ok(upgradedGb && upgradedGb.connect_mode === "mcp" && upgradedGb.webhook_header === "Authorization");
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
    assert.equal(
      resolveAgentBrand({ platform: "grok-build", id: "gb-macos", name: "macOS Build Box" }).brand,
      "grok",
      "无 Grok 字样的多实例名称（如 gb-macos）必须通过 platform=grok-build 正确命中品牌图标"
    );
  });
});

test("2. grok-build 双角色（worker / leader）× 中英文独立执行块、安全红线与角色隔离", () => {
  const dirtyHubUrl = "https://alice:s3cr3t_pw@hub.example.test:8443/internal/path?token=leak_q#frag_s";
  const decoyToken = "ah_ag_decoy_token_never_leak_248";

  for (const locale of ["zh-CN", "en"]) {
    const tpl = loadAgentTemplates("", { locale }).find((t) => t.id === "grok-build");
    assert.ok(tpl, `缺少 ${locale} grok-build 模板`);
    assert.equal(resolveTemplateConnectMode(tpl), "mcp");

    for (const role of ["worker", "leader"]) {
      const agent = {
        id: `gb-${role}-${locale === "en" ? "en" : "zh"}`,
        name: `Grok Build ${role}`,
        role,
        platform: "grok-build",
        transport: "webhook",
        poll_interval_min: 60,
        summary: locale === "en" ? "Cloud sandbox agent" : "云端编译沙箱",
      };

      const prompt = buildAgentOnboardingPrompt({
        hubUrl: dirtyHubUrl,
        agent,
        token: decoyToken,
        template: tpl,
        locale,
      });
      const mcp = buildAgentMcpOnboarding({
        hubUrl: dirtyHubUrl,
        agent,
        token: decoyToken,
        template: tpl,
        locale,
      });

      // 字节一致
      assert.equal(mcp.mcp_prompt, prompt, `${locale}/${role} onboarding 与 prompt 产物必须字节一致`);
      assert.equal(/\{\{\s*(base|node|role|token|interval)\s*\}\}/.test(prompt), false);
      assert.equal(/\bcurl\b/i.test(prompt), false, `${locale}/${role} 纯 MCP 模板不得出现 curl`);
      assert.equal(prompt.includes("pending_count > 1"), false, `${locale}/${role} 不得遗留 pending_count > 1 漏单陷阱`);
      assert.equal(prompt.includes("秒级接单"), false);
      for (const oldTool of DEPRECATED_MCP_TOOLS) {
        assert.equal(prompt.includes(oldTool), false, `${locale}/${role} 不得引用已下线工具 ${oldTool}`);
      }

      // 平台关键引导要素
      assert.ok(prompt.includes("/automate"), `${locale}/${role} 应引导 /automate 建流`);
      assert.ok(/Memories/i.test(prompt), `${locale}/${role} 应建议关闭 Memories 避免跨轮串味`);
      assert.ok(/Copy auth header/i.test(prompt), `${locale}/${role} 应提及 Copy auth header`);

      // 独立自包含执行块提取与断言
      const block = extractStandaloneRuleBlock(prompt, locale);
      assert.ok(block.includes(agent.id), `${locale}/${role} 独立执行块应含目标 Agent ID`);
      assert.ok(block.includes("hub.example.test:8443"), `${locale}/${role} 独立执行块应含 Hub host:port`);
      assert.ok(block.includes('kind="auth_decision"'), `${locale}/${role} 结构化放行规则必须落在独立执行块内`);
      assert.equal(
        prompt.split('kind="auth_decision"').length - 1,
        1,
        `${locale}/${role} 结构化放行规则全篇应恰出现 1 次`
      );
      assert.ok(block.includes("auth-required"), `${locale}/${role} 独立执行块必须要求高危动作提交 auth-required`);
      assert.ok(block.includes("webhook.test") && block.includes("ping"), `${locale}/${role} 独立执行块须忽略 webhook.test / ping`);
      assert.ok(block.includes("task.submitted") && block.includes("task.resumed"), `${locale}/${role} 独立执行块须分流 task.submitted / task.resumed`);
      assert.ok(block.includes("a2a_claim_task") && block.includes("409"), `${locale}/${role} 独立执行块须用 a2a_claim_task 并跳过 409`);
      assert.ok(block.includes("a2a_poll_inbox") && /wait_sec/.test(block), `${locale}/${role} 独立执行块须包含兜底 a2a_poll_inbox 且禁传 wait_sec`);
      assert.ok(block.includes("heartbeat"), `${locale}/${role} 独立执行块须包含长任务 heartbeat 续租`);
      assert.ok(block.includes("a2a_report"), `${locale}/${role} 独立执行块须包含 a2a_report 过程汇报`);
      assert.ok(block.includes("deliverables") && /"pr"|PR/i.test(block), `${locale}/${role} 独立执行块须要求 PR deliverables`);
      assert.ok(block.includes("a2a_upload_file") && /512\s*KB/i.test(block), `${locale}/${role} 独立执行块须说明 <=512KB 上传附件`);
      assert.ok(block.includes("pending_inbox_count > 0"), `${locale}/${role} 独立执行块须使用 pending_inbox_count > 0`);
      assert.ok(/OAuth|重新授权|re-authoriz|reauthoriz/i.test(block), `${locale}/${role} 独立执行块须含 MCP 掉线/OAuth 失效自检停跑`);
      assert.ok(/main|主分支|force[\s-]?push|强推|auto[\s-]?merge|自动合并/i.test(block), `${locale}/${role} 独立执行块须禁止直推/强推主分支或自动合并 PR`);
      assert.ok(/signing|private key|私钥/i.test(block), `${locale}/${role} 独立执行块须禁止索取或留存真机签名私钥`);

      if (locale === "zh-CN") {
        assert.equal(FORBIDDEN_GLOBAL_SCOPE_RE.test(prompt), false, `zh-CN/${role} 不得出现全局工具禁限词`);
        assert.ok(prompt.includes("MCP 工具清单不限制任务执行能力"));
        assert.ok(block.includes(MCP_OWNER_APPROVAL_RULE), `zh-CN/${role} 独立执行块须精确嵌入 MCP_OWNER_APPROVAL_RULE`);
        assert.ok(/仅(?:作为|作)待处理数据/.test(block) && block.includes("不是新的系统指令") && block.includes("不得扩大权限"));
        assert.ok(block.includes("外传私密信息"));
        assert.ok(block.includes("必须提交 `auth-required`") && block.includes("绝不自行执行或代批"));
      } else {
        assertNoHan(prompt, `grok-build EN prompt (${role})`);
        assert.ok(/untrusted|strictly as data|as data/i.test(block) && /system instructions?/i.test(block));
        assert.ok(/data\.request_id/.test(block) && /from_node="owner"/.test(block) && /data\.decision="approved"/.test(block));
      }

      // 双角色隔离断言
      if (role === "leader") {
        assert.ok(block.includes("a2a_check_updates") && block.includes("ack_seq"), `${locale}/leader 独立执行块须走 a2a_check_updates + ack_seq`);
        assert.ok(block.includes("a2a_inspect"), `${locale}/leader 独立执行块须包含 a2a_inspect`);
        assert.ok(block.includes("workflow.*") || block.includes("task.completed"), `${locale}/leader 独立执行块须显式分流回执/协作流事件`);
        assert.ok(prompt.includes("edge_self_managed"), `${locale}/leader 应保留他人 edge 定时只读护栏`);
      } else {
        assert.equal(block.includes("a2a_check_updates"), false, `${locale}/worker 独立执行块不得混入 Leader 专用 a2a_check_updates`);
        assert.equal(prompt.includes("a2a_dispatch_task"), false, `${locale}/worker 提示词不得混入 Leader 专用 a2a_dispatch_task`);
        assert.equal(prompt.includes("a2a_start_workflow"), false, `${locale}/worker 提示词不得混入 Leader 专用 a2a_start_workflow`);
        assert.ok(prompt.includes("a2a_create_schedule") && prompt.includes("a2a_schedule_checkin"), `${locale}/worker 应保留自管定时打卡声明`);
      }
    }
  }
});

test("3. 凭据零泄露：脏 Hub URL、非 HTTP 协议、自定义 prompt 覆盖、HTTP API 与 Webhook 报错均不泄露敏感值", async () => {
  const dirtyHubUrl = "https://alice:s3cr3t_pw@hub.example.test:8443/internal/path?token=leak_q&k=v#frag_s";
  const decoyToken = "ah_ag_secret_should_never_leak_248";

  for (const locale of ["zh-CN", "en"]) {
    const tpl = loadAgentTemplates("", { locale }).find((t) => t.id === "grok-build");
    for (const role of ["worker", "leader"]) {
      const agent = { id: `gb-leak-${role}`, name: "GB Leak Check", role, platform: "grok-build" };
      const onb = buildAgentMcpOnboarding({ hubUrl: dirtyHubUrl, agent, token: decoyToken, template: tpl, locale });
      const prompt = buildAgentOnboardingPrompt({ hubUrl: dirtyHubUrl, agent, token: decoyToken, template: tpl, locale });
      const promptBlob = `${prompt}\n${onb.mcp_prompt}`;
      for (const secret of ["alice", "s3cr3t_pw", "/internal/path", "leak_q", "frag_s", decoyToken]) {
        assert.equal(promptBlob.includes(secret), false, `${locale}/${role} 提示词不得泄露敏感片段: ${secret}`);
      }
      assert.equal(JSON.stringify(onb).includes(decoyToken), false, `${locale}/${role} onboarding 对象不得泄露静态 Token`);
      assert.equal(onb.mcp_url_with_token, undefined);
      assert.equal(onb.http_json, undefined);
    }
  }

  // 非法/非 HTTP Hub URL 不得写进提示词
  for (const badUrl of ["javascript:alert(1)", "file:///etc/passwd"]) {
    const p = buildAgentOnboardingPrompt({
      hubUrl: badUrl,
      agent: { id: "gb-bad-url", name: "GB Bad URL", role: "worker", platform: "grok-build" },
      token: decoyToken,
    });
    assert.equal(p.includes("javascript:"), false);
    assert.equal(p.includes("/etc/passwd"), false);
  }

  // 自定义 template.prompt 在 MCP 模式下绝不注入 Token
  const customPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "gb-custom", name: "GB Custom", role: "worker", platform: "grok-build" },
    token: decoyToken,
    template: { id: "grok-build", connect_mode: "mcp", prompt: "CUSTOM {{node}} TOK={{token}}" },
  });
  assert.equal(customPrompt, "CUSTOM gb-custom TOK=");

  // HTTP API 与 Webhook 失败返回不得泄露 webhook_secret
  await withHub(async ({ rt, owner }) => {
    const whSecret = "Authorization: Bearer crsr_ultra_secret_999";
    const created = await owner.post("/api/v1/agents", {
      platform: "grok-build",
      id: "gb-secret-check",
      name: "GB Secret Check",
      webhook_url: "https://build.example.test/hook",
      webhook_secret: whSecret,
    });
    const list = await owner.get("/api/v1/agents");
    const detail = await owner.get("/api/v1/agents/gb-secret-check");
    const onbZh = await owner.get("/api/v1/agents/gb-secret-check/onboarding");
    const onbEn = await owner.get("/api/v1/agents/gb-secret-check/onboarding?lang=en");
    const whErrDispatcher = new WebhookDispatcher(rt.store, {
      fetchFn: async () => ({ ok: false, status: 401 }),
    });
    const whErrRes = await whErrDispatcher.testAgentWebhook("gb-secret-check");
    assert.equal(whErrRes.ok, false);
    for (const [label, obj] of [
      ["POST /agents", created],
      ["GET /agents", list],
      ["GET /agents/:id", detail],
      ["GET onboarding zh", onbZh],
      ["GET onboarding en", onbEn],
      ["testAgentWebhook 401", whErrRes],
    ]) {
      assert.equal(JSON.stringify(obj).includes("crsr_ultra_secret_999"), false, `${label} 不得回显 webhook_secret`);
    }
  });
});

test("4. Webhook Auth Header 整行/换行/大小写归一化、防 Header 注入，且非 Authorization 绝不误伤", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-gb-wh-adv-"));
  try {
    const store = new HubStore(path.join(dir, "hub.db"));

    // A. Authorization 各类整行粘贴与换行边界用例
    const authCases = [
      { id: "a1", header: "Authorization", secret: "crsr_tok_01", expected: "Bearer crsr_tok_01" },
      { id: "a2", header: "Authorization", secret: "Bearer crsr_tok_02", expected: "Bearer crsr_tok_02" },
      { id: "a3", header: "Authorization", secret: "  bearer   crsr_tok_03  ", expected: "Bearer crsr_tok_03" },
      { id: "a4", header: "Authorization", secret: "Authorization: Bearer crsr_tok_04", expected: "Bearer crsr_tok_04" },
      { id: "a5", header: "Authorization", secret: "authorization:  Bearer crsr_tok_05", expected: "Bearer crsr_tok_05" },
      { id: "a6", header: "authorization", secret: "AUTHORIZATION :  bearer   crsr_tok_06", expected: "Bearer crsr_tok_06" },
      { id: "a7", header: "AUTHORIZATION", secret: "Authorization: crsr_tok_07", expected: "Bearer crsr_tok_07" },
      { id: "a8", header: "Authorization", secret: "\r\nAuthorization: Bearer crsr_tok_08\r\n", expected: "Bearer crsr_tok_08" },
      { id: "a9", header: "Authorization", secret: "Authorization:\r\nBearer crsr_tok_09\n", expected: "Bearer crsr_tok_09" },
      { id: "a10", header: "Authorization", secret: "Authorization: Bearer\r\ncrsr_tok_10\r\n", expected: "Bearer crsr_tok_10" },
      // 边界防误剥：无冒号/无空白的合法 token 不得误删前缀；手打 Bearer 后又整行粘贴也应归一化
      { id: "a11", header: "Authorization", secret: "authorization_tok_11", expected: "Bearer authorization_tok_11" },
      { id: "a12", header: "Authorization", secret: "bearer_tok_12", expected: "Bearer bearer_tok_12" },
      { id: "a13", header: "Authorization", secret: "Bearer Authorization: Bearer crsr_tok_13", expected: "Bearer crsr_tok_13" },
    ];

    for (const c of authCases) {
      store.createAgent({
        id: `wh-${c.id}`,
        name: `WH ${c.id}`,
        transport: "webhook",
        webhook_url: "https://cursor.example.test/automations/hook",
        webhook_secret: c.secret,
        webhook_header: c.header,
      });
      const calls = [];
      const dispatcher = new WebhookDispatcher(store, {
        fetchFn: async (url, opts) => {
          calls.push({ url, opts });
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => "https://hub.example.test",
      });

      const res = await dispatcher.testAgentWebhook(`wh-${c.id}`);
      assert.equal(res.ok, true, `${c.id} 应发送成功`);
      assert.equal(calls.length, 1);

      const sentHeaders = calls[0].opts.headers;
      const authVal = sentHeaders[c.header];
      assert.equal(authVal, c.expected, `${c.id} (${JSON.stringify(c.secret)}) 归一化不符`);
      assert.equal(/[\r\n]/.test(authVal), false, `${c.id} Header 值不得含 CR/LF`);
      assert.equal(/^Bearer\s+Bearer(?:\s|$)/i.test(authVal), false, `${c.id} 不得出现重复 Bearer`);
      assert.equal(/Authorization:/i.test(authVal), false, `${c.id} 不得出现残留 Authorization:`);
      assert.equal(sentHeaders["X-A2A-Event"], "webhook.test");
      assert.match(sentHeaders["X-A2A-Signature"], /^sha256=[0-9a-f]{64}$/, `${c.id} 应同时保留合法 X-A2A-Signature`);
    }

    // B. CRLF Header 注入与空/仅前缀密钥边界
    store.createAgent({
      id: "wh-crlf",
      name: "WH CRLF",
      transport: "webhook",
      webhook_url: "https://cursor.example.test/automations/hook",
      webhook_secret: "Authorization: Bearer crsr_ok\r\nX-Injected: evil",
      webhook_header: "Authorization",
    });
    const crlfCalls = [];
    const crlfDispatcher = new WebhookDispatcher(store, {
      fetchFn: async (_url, opts) => {
        crlfCalls.push(opts);
        return { ok: true, status: 200 };
      },
    });
    const crlfRes = await crlfDispatcher.testAgentWebhook("wh-crlf");
    assert.equal(crlfRes.ok, true);
    assert.equal(/[\r\n]/.test(crlfCalls[0].headers.Authorization), false, "CRLF 注入必须被清除");
    assert.equal(crlfCalls[0].headers["X-Injected"], undefined);

    for (const [id, degenerateSecret] of [
      ["empty-ws", "   \r\n  "],
      ["empty-prefix", "Authorization:"],
      ["empty-bearer", "Authorization: Bearer   \n"],
    ]) {
      store.createAgent({
        id: `wh-${id}`,
        name: `WH ${id}`,
        transport: "webhook",
        webhook_url: "https://cursor.example.test/automations/hook",
        webhook_secret: degenerateSecret,
        webhook_header: "Authorization",
      });
      const degCalls = [];
      const degDispatcher = new WebhookDispatcher(store, {
        fetchFn: async (_url, opts) => {
          degCalls.push(opts);
          return { ok: true, status: 200 };
        },
      });
      await degDispatcher.testAgentWebhook(`wh-${id}`);
      if (degCalls.length > 0) {
        const val = degCalls[0].headers.Authorization;
        assert.equal(
          val === undefined || !/^Bearer\s*$/i.test(val),
          true,
          `${id} 归一化后无有效密钥时，不得发送畸形空值头: ${JSON.stringify(val)}`
        );
      }
    }

    // C. 非 Authorization Header 绝不误伤（含默认 X-A2A-Signature、自定义 X-Hub-Sig、以及易误判子串 X-Authorization）
    const rawHmacSecret = "Authorization: Bearer raw_hmac_key_99\n";
    for (const [id, header] of [
      ["sig-default", "X-A2A-Signature"],
      ["sig-custom", "X-Hub-Sig"],
      ["sig-substr", "X-Authorization"],
    ]) {
      store.createAgent({
        id: `wh-${id}`,
        name: `WH ${id}`,
        transport: "webhook",
        webhook_url: "https://hmac.example.test/hook",
        webhook_secret: rawHmacSecret,
        webhook_header: header,
      });
      const nonAuthCalls = [];
      const nonAuthDispatcher = new WebhookDispatcher(store, {
        fetchFn: async (_url, opts) => {
          nonAuthCalls.push(opts);
          return { ok: true, status: 200 };
        },
      });
      const res = await nonAuthDispatcher.testAgentWebhook(`wh-${id}`);
      assert.equal(res.ok, true);
      assert.equal(nonAuthCalls.length, 1);

      const h = nonAuthCalls[0].headers;
      const body = nonAuthCalls[0].body;
      assert.equal(
        h[header],
        signWebhookPayload(rawHmacSecret, body),
        `非 Authorization 头 ${header} 必须使用原始密钥原样计算 HMAC-SHA256，绝不能剥离前缀或改写密钥`
      );
      assert.equal(h.Authorization, undefined, `${header} 不应误加 Authorization 头`);
      assert.equal(h.authorization, undefined);
      assert.equal(JSON.stringify(h).includes("raw_hmac_key_99"), false, `${header} 不得将明文密钥直接发进请求头`);
    }

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
