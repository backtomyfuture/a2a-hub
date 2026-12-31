import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentOnboardingPrompt, loadAgentTemplates } from "../src/templates/index.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { escapeHtml } from "../src/web/utils.js";

function collectHtmlIds(html) {
  return new Set([...String(html).matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
}

function cssRuleBody(css, selector) {
  const idx = String(css).indexOf(selector);
  if (idx < 0) return "";
  const open = css.indexOf("{", idx);
  if (open < 0) return "";
  const close = css.indexOf("}", open);
  return close < 0 ? css.slice(open + 1) : css.slice(open + 1, close);
}

function mockContainer() {
  let html = "";
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
}

function sliceBetween(html, startNeedle, endNeedle) {
  const start = String(html).indexOf(startNeedle);
  if (start < 0) return "";
  const end = html.indexOf(endNeedle, start);
  return end < 0 ? html.slice(start) : html.slice(start, end + endNeedle.length);
}


test("Web Console: 静态资源托管完整性、登录鉴权与 /api/v1/state 聚合视图", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-web-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "web_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    for (const asset of [
      "/",
      "/styles.css",
      "/app.js",
      "/api.js",
      "/state.js",
      "/utils.js",
      "/markdown.js",
      "/components/agent-card.js",
      "/components/agent-drawer.js",
      "/components/agent-picker.js",
      "/components/add-modal.js",
      "/components/add-worker-modal.js",
      "/components/dispatch-modal.js",
      "/components/file-upload-list.js",
      "/components/schedule-form.js",
      "/components/schedule-drawer.js",
      "/components/schedule-modal.js",
      "/components/settings-drawer.js",
      "/components/task-actions.js",
      "/cron-human.js",
      "/views/home.js",
      "/views/agents.js",
      "/views/threads.js",
      "/views/schedules.js",
      "/icons.js",
      "/favicon.svg",
      "/apple-touch-icon.png",
      "/icons/brands/claudecode.svg",
      "/icons/brands/windows.svg",
    ]) {
      const resp = await fetch(`${rt.url}${asset}`);
      assert.equal(resp.status, 200, `${asset} 应返回 200`);
    }

    const homePage = await fetch(`${rt.url}/`);
    assert.equal(homePage.status, 200);
    const homeHtml = await homePage.text();
    const homeIds = collectHtmlIds(homeHtml);
    for (const id of ["btn-theme-toggle", "btn-open-settings", "nav-tabs", "login-form", "login-token-input"]) {
      assert.ok(homeIds.has(id), `控制台壳层应包含 #${id}`);
    }
    const tabValues = [...homeHtml.matchAll(/data-tab=["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(tabValues, ["home", "agents", "threads", "schedules"]);
    const tabLabels = [...homeHtml.matchAll(/data-tab="[^"]+">\s*([^<]+)/g)].map((m) => m[1].trim());
    assert.deepEqual(tabLabels, ["首页", "助手与电脑", "任务记录", "自动化"]);
    const bootScript = [...homeHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1])
      .find((src) => src.includes("ah_theme"));
    assert.ok(bootScript, "首页应包含主题启动脚本");
    const applyTheme = new Function("localStorage", "document", bootScript);
    const darkDoc = { documentElement: { dataset: {} } };
    applyTheme({ getItem: () => "dark" }, darkDoc);
    assert.equal(darkDoc.documentElement.dataset.theme, "dark");
    const lightDoc = { documentElement: { dataset: {} } };
    applyTheme({ getItem: () => "light" }, lightDoc);
    assert.equal(lightDoc.documentElement.dataset.theme, "light");
    const unsetDoc = { documentElement: { dataset: {} } };
    applyTheme({ getItem: () => "system" }, unsetDoc);
    assert.equal(unsetDoc.documentElement.dataset.theme, undefined);

    const cssResp = await fetch(`${rt.url}/styles.css`);
    assert.equal(cssResp.status, 200);
    assert.equal((cssResp.headers.get("content-type") || "").includes("text/css"), true);
    const css = await cssResp.text();
    const darkRule = cssRuleBody(css, ':root[data-theme="dark"]');
    const lightRule = cssRuleBody(css, ':root[data-theme="light"]');
    const controlRule = cssRuleBody(css, "button, input, select, textarea");
    assert.ok(/color-scheme:\s*dark/.test(darkRule) && /--text:/.test(darkRule), "深色主题规则应设置 color-scheme 与文字色");
    assert.ok(/color-scheme:\s*light/.test(lightRule), "浅色主题规则应设置 color-scheme");
    assert.ok(/color:\s*var\(--text\)/.test(controlRule), "表单控件应继承可读文字色");

    // 表单登录获取 HttpOnly Cookie
    const loginResp = await fetch(`${rt.url}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "web_owner_tok" }),
    });
    assert.equal(loginResp.status, 200);
    const cookie = loginResp.headers.get("set-cookie").split(";")[0];

    // 创建 Agent 与 Device，验证返回 onboarding_prompt 与 join_command
    const agResp = await fetch(`${rt.url}/api/v1/agents`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: "muse",
        name: "Muse云端",
        summary: "我的云端主调度 Agent",
      }),
    });
    const agJson = await agResp.json();
    assert.equal(agJson.ok, true);
    assert.ok(agJson.onboarding_prompt.includes(agJson.token));
    assert.equal(agJson.agent.enabled, true);

    const devResp = await fetch(`${rt.url}/api/v1/devices`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "office-mac", name: "Office Mac" }),
    });
    const devJson = await devResp.json();
    assert.equal(devJson.ok, true);
    assert.ok(devJson.join_command.includes("install.sh") && devJson.join_command.includes("--join") && devJson.join_command.includes("--device office-mac"));
    assert.ok(devJson.join_commands?.unix.includes("install.sh"));
    assert.ok(devJson.join_commands?.windows.includes("install.ps1") && devJson.join_commands?.windows.includes("AH_JOIN"));
    assert.ok(devJson.join_commands?.cli.startsWith("ah join "));

    const stateResp = await fetch(`${rt.url}/api/v1/state`, { headers: { Cookie: cookie } });
    const state = await stateResp.json();
    assert.equal(state.ok, true);
    assert.equal(state.agents.length, 1);
    assert.equal(state.agents[0].summary, "我的云端主调度 Agent");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent Card: 正面显著展示能力定位 Summary（不被机主备注掩盖）且防御 XSS", () => {
  assert.equal(escapeHtml(`<img src=x onerror="alert(1)">`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");

  const html = renderAgentCard({
    id: "claude-mac",
    name: "Claude <script>",
    role: "worker",
    kind: "device-worker",
    device_name: "Mac mini",
    summary: "擅长 TypeScript 重构与疑难单测修复",
    note: "这条备注绝对不能覆盖能力定位",
    skills: ["coding", "git"],
    tools: ["bash"],
    default_model: "claude-sonnet-4-5",
    enabled: true,
    online: true,
  });

  assert.ok(html.includes("擅长 TypeScript 重构与疑难单测修复"));
  assert.ok(!html.includes("这条备注绝对不能覆盖能力定位"));
  assert.ok(!html.includes("<script>"), "必须转义名称中的 HTML 标签");
  assert.equal(html.includes("#coding"), false, "Agent 卡片不得渲染 #skill 标签芯片");
  assert.equal(html.includes("#tool:bash"), false, "Agent 卡片不得因移除 skills 而露出 #tool:* 芯片");
  assert.doesNotMatch(html, /claude-sonnet-4-5|chip-model/);

  const compactHtml = renderAgentCard(
    {
      id: "mac-mini--claude",
      worker_key: "claude",
      name: "Claude Code",
      role: "worker",
      kind: "device-worker",
      device_name: "Mac mini",
      summary: "终端编程",
      skills: ["coding"],
      tools: ["bash"],
      default_model: "claude-sonnet-4-5",
      approval_policy: "risk",
      enabled: true,
      online: true,
    },
    [],
    { compactInDevice: true }
  );
  assert.ok(compactHtml.includes("is-in-device"));
  assert.doesNotMatch(compactHtml, />claude</, "紧凑卡片不重复显示英文代号");
  assert.ok(!compactHtml.includes("Mac mini · 本机 CLI"), "设备分组内卡片不应重复显示设备名");
  assert.match(compactHtml, /终端编程/);
});

test("Web Console DOM Safety: 非 document 对象禁止调用 getElementById", () => {
  const webDir = path.resolve("src", "web");
  const walk = (dir) => {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...walk(full));
      else if (entry.name.endsWith(".js")) files.push(full);
    }
    return files;
  };
  for (const f of walk(webDir)) {
    const src = fs.readFileSync(f, "utf8");
    const bad = [...src.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\.getElementById\(/g)]
      .filter((m) => m[1] !== "document");
    assert.equal(bad.length, 0, `${f} 不得在 ${bad.map((m) => m[1]).join(",")} 上调用 getElementById`);
  }
});

test("Web Console UI & Templates: 17 套单轨平台模板、增量合并与专属接入提示词", () => {
  assert.equal(DEFAULT_AGENT_TEMPLATES[0].id, "generic");
  assert.equal(DEFAULT_AGENT_TEMPLATES[DEFAULT_AGENT_TEMPLATES.length - 1].id, "generic-http");
  assert.equal(
    DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "generic-poll" || t.id === "generic-longpoll" || t.id === "generic-webhook"),
    false,
    "不应再把 poll/longpoll/webhook 拆成冗余通用模板"
  );
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "generic" && t.connect_mode === "mcp"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "muse" && t.role === "leader" && t.connect_mode === "http"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "autoclaw" && t.role === "leader" && t.connect_mode === "mcp"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "gemini" && t.name.includes("桌面端") && t.connect_mode === "mcp" && t.poll_interval_min === 60));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "amazon-quick" && t.connect_mode === "mcp" && t.poll_interval_min === 15));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "grok-bot" && t.transport === "webhook" && t.connect_mode === "mcp"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "grok-build" && t.transport === "webhook" && t.poll_interval_min === 60 && t.connect_mode === "mcp" && t.webhook_header === "Authorization" && t.mcp_auth_style === "oauth"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "instinct" && t.role === "worker" && t.transport === "poll" && t.poll_interval_min === 5 && t.connect_mode === "mcp" && t.mcp_auth_style === "oauth"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "today" && t.role === "worker" && t.transport === "poll" && t.poll_interval_min === 15 && t.connect_mode === "mcp" && t.mcp_auth_style === "oauth"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "chatgpt-dot" && t.role === "worker" && t.transport === "poll" && t.poll_interval_min === 60 && t.connect_mode === "mcp" && t.mcp_auth_style === "oauth"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "generic-http" && t.role === "worker" && t.connect_mode === "http"));
  assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === "doubao" && t.transport === "webhook" && !t.poll_interval_min && t.connect_mode === "http" && !t.mcp_auth_style));
  for (const id of ["generic", "muse", "autoclaw", "gemini", "amazon-quick", "grok-bot", "grok-build", "instinct", "today", "chatgpt-dot", "workbuddy", "doubao", "xiaodou", "lingguang", "qwen", "pickle", "generic-http"]) {
    assert.ok(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === id), `DEFAULT_AGENT_TEMPLATES 缺少 ${id}`);
  }
  assert.equal(DEFAULT_AGENT_TEMPLATES.length, 17, "应包含 17 套单轨模板");
  for (const removedId of [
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
  ]) {
    assert.equal(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === removedId), false, `DEFAULT_AGENT_TEMPLATES 不应包含已移除的 ${removedId}`);
  }

  // 验证已有旧版 agent_templates.json 时会无损增量追加新增内置模板、过滤已移除模板，并刷新单轨 connect_mode / preferred_connect
  const tplDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-tpl-"));
  try {
    fs.writeFileSync(
      path.join(tplDir, "agent_templates.json"),
      JSON.stringify([
        { id: "custom-org", name: "Custom Org", role: "worker", transport: "poll", poll_interval_min: 5 },
        { id: "generic", name: "自定义通用", role: "worker", transport: "poll", poll_interval_min: 5, preferred_connect: "http" },
        { id: "muse", name: "Muse Custom", role: "leader", transport: "longpoll", poll_interval_min: 2, preferred_connect: "mcp" },
        { id: "gemini", name: "Gemini（桌面端）", role: "worker", transport: "longpoll", poll_interval_min: 5, preferred_connect: "mcp" },
        { id: "openclaw", name: "OpenClaw", role: "leader", transport: "longpoll", poll_interval_min: 2 },
        { id: "claude-client", name: "Claude", role: "worker", transport: "longpoll", poll_interval_min: 5 },
        { id: "coze", name: "Coze", role: "worker", transport: "webhook", poll_interval_min: 30 },
      ])
    );
    const mergedTpls = loadAgentTemplates(tplDir);
    assert.equal(mergedTpls[0].id, "custom-org");
    assert.equal(mergedTpls[0].connect_mode, "http");
    assert.equal(mergedTpls[0].preferred_connect, undefined);
    assert.equal(mergedTpls.find((t) => t.id === "generic")?.connect_mode, "mcp");
    assert.equal(mergedTpls.find((t) => t.id === "generic")?.preferred_connect, undefined);
    assert.equal(mergedTpls.find((t) => t.id === "muse")?.connect_mode, "http");
    assert.equal(mergedTpls.find((t) => t.id === "muse")?.preferred_connect, undefined);
    assert.equal(mergedTpls.find((t) => t.id === "muse")?.name, "Muse Custom");
    assert.ok(mergedTpls.some((t) => t.id === "autoclaw" && t.connect_mode === "mcp"));
    assert.ok(mergedTpls.some((t) => t.id === "gemini" && t.connect_mode === "mcp" && t.transport === "poll" && t.poll_interval_min === 60));
    assert.ok(mergedTpls.some((t) => t.id === "amazon-quick" && t.connect_mode === "mcp" && t.poll_interval_min === 15));
    assert.ok(mergedTpls.some((t) => t.id === "instinct" && t.connect_mode === "mcp" && t.poll_interval_min === 5));
    assert.ok(mergedTpls.some((t) => t.id === "today" && t.connect_mode === "mcp" && t.transport === "poll" && t.poll_interval_min === 15));
    assert.ok(mergedTpls.some((t) => t.id === "generic-http" && t.connect_mode === "http"));
    assert.equal(mergedTpls.some((t) => t.id === "openclaw"), false);
    assert.equal(mergedTpls.some((t) => t.id === "claude-client"), false);
    assert.equal(mergedTpls.some((t) => t.id === "coze"), false);
  } finally {
    fs.rmSync(tplDir, { recursive: true, force: true });
  }

  // 验证 Muse (VM 保活)、WorkBuddy (新沙箱)、豆包、千问、灵光/Manus/Kimi、Grok Bot 与通用三模式的实测专属提示词
  const musePrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "muse", name: "Muse", role: "leader", platform: "muse", transport: "longpoll", poll_interval_min: 2 },
    token: "ah_ag_muse_tok",
  });
  assert.ok(musePrompt.includes("Muse VM"));
  assert.ok(musePrompt.includes("install.sh"));
  assert.ok(musePrompt.includes("0600"));
  assert.ok(musePrompt.includes("agent.token"));
  assert.ok(musePrompt.includes("ah join"));
  assert.ok(musePrompt.includes("--agent --agent-role leader"));
  assert.ok(musePrompt.includes("--token-file ~/.a2a-hub-muse/agent.token --no-daemon"));
  assert.ok(musePrompt.includes("ensure.sh"));
  assert.ok(musePrompt.includes("flock -n 9"));
  assert.ok(musePrompt.includes("ah service --ensure"));
  assert.ok(musePrompt.includes("runtime hook"));
  assert.ok(musePrompt.includes("每 5 秒"));
  assert.ok(musePrompt.includes("ah inbox --config ~/.a2a-hub-muse --pop --json"));
  assert.ok(musePrompt.includes("ah task create --config ~/.a2a-hub-muse"));
  assert.ok(musePrompt.includes("--context <原ctx_id>"));
  assert.ok(musePrompt.includes("仅用于回复 input-required"));

  // 验证官方 ah / a2a-leader Skill 均包含「同事项续线程」与 reply 仅限 input-required 口径
  const ahSkillSrc = fs.readFileSync(path.resolve("skills", "ah", "SKILL.md"), "utf8");
  assert.ok(ahSkillSrc.includes("同事项续线程"), "skills/ah/SKILL.md 应包含同事项续线程判断规则");
  assert.ok(ahSkillSrc.includes("input-required") && ahSkillSrc.includes("ah task reply"));
  assert.ok(ahSkillSrc.includes("--context <原 ctx_id>"));
  assert.ok(ahSkillSrc.includes("按回执正文判结果"));

  const leaderSkillSrc = fs.readFileSync(path.resolve("skills", "a2a-leader", "SKILL.md"), "utf8");
  assert.ok(leaderSkillSrc.includes("同事项续线程"), "skills/a2a-leader/SKILL.md 应包含同事项续线程判断规则");
  assert.ok(leaderSkillSrc.includes("input-required") && leaderSkillSrc.includes("/reply"));
  assert.ok(leaderSkillSrc.includes("按回执正文判结果"));
  assert.equal(leaderSkillSrc.includes('"skills": ["planning", "orchestration"]'), false);
  assert.ok(leaderSkillSrc.includes("不要按技能标签选人") && leaderSkillSrc.includes("不参与派单"));

  const workerSkillSrc = fs.readFileSync(path.resolve("skills", "a2a-worker", "SKILL.md"), "utf8");
  assert.equal(workerSkillSrc.includes('"skills":'), false);

  const wbPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "workbuddy", name: "WorkBuddy", role: "worker", platform: "workbuddy", transport: "poll", poll_interval_min: 30 },
    token: "ah_ag_wb_tok_unique",
  });
  assert.ok(wbPrompt.includes("每 30 分钟"));
  assert.ok(wbPrompt.includes("新沙箱"));
  assert.equal(wbPrompt.split("ah_ag_wb_tok_unique").length - 1, 1, "WorkBuddy 令牌全文只允许在【每次运行】出现一次");
  assert.ok(wbPrompt.includes("预览确认"));
  assert.ok(wbPrompt.includes("无待办则静默结束") || wbPrompt.includes("静默结束本轮"));
  assert.ok(wbPrompt.includes("401/403") && wbPrompt.includes("5xx/429") && wbPrompt.includes("404/409/422"));
  assert.ok(!wbPrompt.includes("/auth"));
  assert.ok(!wbPrompt.includes('state = "submitted"'));

  const doubaoPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "doubao", name: "豆包", role: "worker", platform: "doubao", transport: "poll", poll_interval_min: 60 },
    token: "ah_ag_db_tok",
  });
  assert.match(doubaoPrompt, /飞书群门铃/);
  assert.doesNotMatch(doubaoPrompt, /60 分钟|定时|兜底/);
  assert.ok(doubaoPrompt.includes("/api/v1/agents/register"));
  assert.ok(doubaoPrompt.includes("/agents/doubao/poll?timeout=0"));
  assert.equal(doubaoPrompt.includes("ah_ag_db_tok"), true);
  assert.equal(/\bcurl\b/i.test(doubaoPrompt), true);
  assert.equal(doubaoPrompt.includes("/home/user/.a2a/token"), true);
  assert.ok(!doubaoPrompt.includes('state = "submitted"'));

  const doubaoBellPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "doubao", name: "豆包", role: "worker", platform: "doubao", transport: "webhook", poll_interval_min: 60 },
    token: "ah_ag_db_tok",
  });
  assert.ok(doubaoBellPrompt.includes("飞书群"));
  assert.ok(doubaoBellPrompt.includes("门铃"));
  assert.doesNotMatch(doubaoBellPrompt, /60 分钟|定时|兜底/);
  assert.ok(doubaoBellPrompt.includes("/api/v1/agents/register"));
  assert.ok(doubaoBellPrompt.includes("/agents/doubao/poll?timeout=0"));
  assert.ok(doubaoBellPrompt.includes("不要把任务结果"));
  assert.equal(doubaoBellPrompt.includes("ah_ag_db_tok"), true);
  assert.equal(/\bcurl\b/i.test(doubaoBellPrompt), true);
  assert.equal(doubaoBellPrompt.includes("/home/user/.a2a/token"), true);
  assert.equal(doubaoBellPrompt.includes("HMAC-SHA256"), false);
  assert.ok(!doubaoBellPrompt.includes('state = "submitted"'));

  const xiaodouPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "xiaodou", name: "小豆", role: "worker", platform: "xiaodou", transport: "poll", poll_interval_min: 60 },
    token: "ah_ag_xd_tok",
  });
  assert.ok(xiaodouPrompt.includes("install.sh"));
  assert.ok(xiaodouPrompt.includes("0600"));
  assert.ok(xiaodouPrompt.includes("--node xiaodou --config ~/.a2a-hub-xiaodou --token-file ~/.a2a-hub-xiaodou/agent.token --no-daemon"));
  assert.ok(xiaodouPrompt.includes("ensure.sh"));
  assert.ok(xiaodouPrompt.includes("command -v flock"));
  assert.ok(xiaodouPrompt.includes("ah service --ensure"));
  assert.ok(xiaodouPrompt.includes("每 60 分钟"));
  assert.ok(xiaodouPrompt.includes("ah inbox --config ~/.a2a-hub-xiaodou --pop --json"));
  assert.ok(xiaodouPrompt.includes("/home/user/Doubao/chats/*"));
  assert.ok(xiaodouPrompt.includes('--out "$HOME/.a2a-hub-xiaodou/workspace/<task_id>/<文件名>"'));
  assert.ok(!xiaodouPrompt.includes('state = "submitted"'));

  const qwenPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "qwen", name: "千问", role: "worker", platform: "qwen", transport: "poll", poll_interval_min: 60 },
    token: "ah_ag_qwen_tok",
  });
  assert.ok(qwenPrompt.includes("每 60 分钟"));
  assert.ok(qwenPrompt.includes("a2a_token.txt"));
  assert.ok(qwenPrompt.includes("找不到 a2a_token.txt"));
  assert.ok(qwenPrompt.includes("免确认"));
  assert.ok(qwenPrompt.includes("404/409/422"));
  assert.ok(!qwenPrompt.includes("/auth"));
  assert.ok(!qwenPrompt.includes('state = "submitted"'));

  const todayPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://ahub.up.railway.app/",
    agent: { id: "today", name: "Today AI", role: "worker", platform: "today", transport: "poll", poll_interval_min: 15 },
    token: "ah_ag_today_tok",
  });
  assert.equal(todayPrompt.includes("ah_ag_today_tok"), false);
  assert.equal(/\bcurl\b/i.test(todayPrompt), false);
  assert.ok(todayPrompt.includes("Today AI"));
  assert.ok(todayPrompt.includes("每 15 分钟"));
  assert.ok(todayPrompt.includes("a2a_register"));
  assert.ok(todayPrompt.includes('a2a_poll_inbox({ "auto_claim": true })'));
  assert.ok(todayPrompt.includes("NO_TASKS"));

  const instinctPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "instinct-2", name: "Instinct 2", role: "worker", platform: "instinct", transport: "poll", poll_interval_min: 5 },
    token: "ah_ag_instinct_tok",
  });
  assert.equal(instinctPrompt.includes("ah_ag_instinct_tok"), false);
  assert.equal(/\bcurl\b/i.test(instinctPrompt), false);
  assert.ok(instinctPrompt.includes("Instinct"));
  assert.ok(instinctPrompt.includes("每 5 分钟"));
  assert.ok(instinctPrompt.includes("a2a_register"));
  assert.ok(instinctPrompt.includes('a2a_poll_inbox({ "auto_claim": true })'));

  const grokTpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "grok-bot");
  assert.equal(grokTpl.webhook_header, "Authorization");
  assert.equal(grokTpl.connect_mode, "mcp");
  const grokPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "grok-bot", name: "Grok Bot", role: "worker", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
    token: "ah_ag_grok_tok",
  });
  assert.equal(grokPrompt.includes("ah_ag_grok_tok"), false);
  assert.equal(grokPrompt.includes("curl "), false);
  assert.ok(grokPrompt.includes("无需手动配置 `A2A_HUB_TOKEN`"));
  assert.ok(grokPrompt.includes("Details → Routines"));
  assert.ok(grokPrompt.includes("平台已自动回 200"));
  assert.ok(grokPrompt.includes("a2a_claim_task"));
  assert.ok(grokPrompt.includes("返回 409"));
  assert.ok(grokPrompt.includes("每 30 分钟触发的定时 routine"));

  const grokLeaderPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "grok-leader", name: "Grok Leader", role: "leader", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
    token: "ah_ag_grok_leader_tok",
  });
  assert.ok(grokLeaderPrompt.includes("a2a_check_updates"));
  assert.ok(grokLeaderPrompt.includes("另建一条跟单 routine"));
  assert.ok(grokLeaderPrompt.includes("edge_self_managed"));

  const autoClawPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "autoclaw", name: "AutoClaw", role: "leader", platform: "autoclaw", transport: "poll", poll_interval_min: 5 },
    token: "ah_ag_autoclaw_tok",
  });
  assert.equal(autoClawPrompt.includes("ah_ag_autoclaw_tok"), false);
  assert.equal(autoClawPrompt.includes("curl "), false);
  assert.equal(autoClawPrompt.includes("ah_ctl_"), false);
  assert.ok(autoClawPrompt.includes("AutoClaw"));
  assert.ok(autoClawPrompt.includes("Cron"));
  assert.ok(autoClawPrompt.includes("每 5 分钟"));
  assert.ok(autoClawPrompt.includes("a2a_poll_inbox"));
  assert.ok(autoClawPrompt.includes("a2a_check_updates"));
  assert.ok(autoClawPrompt.includes("a2a_list_schedules"));
  assert.ok(autoClawPrompt.includes("edge_self_managed"));

  for (const pid of ["lingguang"]) {
    const p = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent: { id: pid, name: `${pid}'s Bot`, role: "worker", platform: pid, transport: "poll", poll_interval_min: 10 },
      token: "ah_ag_cloud_tok",
    });
    assert.ok(p.includes("每 10 分钟"));
    assert.ok(p.includes("免确认"));
    assert.ok(p.includes("静默结束本轮"));
    assert.ok(p.includes("/check") && p.includes("/poll?timeout=0") && p.includes("/claim"));
    assert.ok(p.includes("'\\''"), `${pid} 应安全转义单引号`);
    assert.ok(!p.includes('state = "submitted"'));
  }

  // generic 单轨走 MCP；generic-http 支撑 HTTP 三模式；自定义 prompt 占位符替换保持兼容
  const genericMcp = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "gen-mcp", name: "O'Connor", role: "worker", platform: "generic", transport: "poll", poll_interval_min: 7 },
    token: "ah_ag_gen_tok",
  });
  assert.equal(genericMcp.includes("ah_ag_gen_tok"), false);
  assert.equal(genericMcp.includes("curl "), false);
  assert.ok(genericMcp.includes("每 7 分钟"));
  assert.ok(genericMcp.includes("a2a_register"));
  assert.ok(genericMcp.includes("a2a_poll_inbox"));

  const genericPoll = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "gen-poll", name: "O'Connor", role: "worker", platform: "generic-http", transport: "poll", poll_interval_min: 7 },
    token: "ah_ag_gen_tok",
  });
  assert.ok(genericPoll.includes("每 7 分钟"));
  assert.ok(genericPoll.includes("【首次接入】") && genericPoll.includes("【每次运行】"));
  assert.ok(genericPoll.includes("401/403") && genericPoll.includes("404/409/422"));
  assert.ok(genericPoll.includes("O'\\''Connor"));

  const genericLp = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "generic-lp", name: "generic", role: "leader", platform: "generic-http", transport: "longpoll", poll_interval_min: 2 },
    token: "ah_ag_lp_tok",
  });
  assert.ok(genericLp.includes("1 秒、3 秒、8 秒、30 秒"));
  assert.ok(genericLp.includes("云端平台降级方案"));
  assert.ok(genericLp.includes("/updates?new=1"));

  const genericWebhook = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "gen-wh", name: "Custom WH", role: "worker", platform: "generic-http", transport: "webhook", poll_interval_min: 30 },
    token: "ah_ag_wh_tok",
  });
  assert.ok(genericWebhook.includes("HMAC-SHA256"));
  assert.ok(genericWebhook.includes("每 30 分钟"));
  assert.ok(genericWebhook.includes("/api/v1/agents/gen-wh/check"));

  const customTplPrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "custom-1", name: "Custom", role: "worker", transport: "poll", poll_interval_min: 15 },
    token: "tok_$123",
    template: { id: "custom-1", prompt: "HUB={{base}} NODE={{node}} ROLE={{role}} INT={{interval}} TOK={{token}}" },
  });
  assert.equal(customTplPrompt, "HUB=https://hub.example.test NODE=custom-1 ROLE=worker INT=15 TOK=tok_$123");
});

test("Web Console: 浮层防误触关闭 (bindBackdropClose) 与 Drawer 稳定渲染机制", async () => {
  const { bindBackdropClose } = await import("../src/web/utils.js");

  // 1. 模拟 DOM 元素验证 bindBackdropClose 行为
  const makeElement = (name) => {
    const handlers = {};
    return {
      name,
      addEventListener(type, fn) {
        handlers[type] = handlers[type] || [];
        handlers[type].push(fn);
      },
      dispatch(type, target) {
        for (const fn of handlers[type] || []) {
          fn({ target });
        }
      },
    };
  };

  const backdrop = makeElement("backdrop");
  const card = makeElement("card");
  let closeCallCount = 0;
  bindBackdropClose(backdrop, () => {
    closeCallCount++;
  });

  // 模拟正常点击空白处：mousedown 和 click 都在 backdrop
  backdrop.dispatch("mousedown", backdrop);
  backdrop.dispatch("mouseup", backdrop);
  backdrop.dispatch("click", backdrop);
  assert.equal(closeCallCount, 1, "正常点击遮罩空白处应触发关闭");

  // 模拟文本拖选滑出边界：在内部 card 上 mousedown，抬起时落在 backdrop
  backdrop.dispatch("mousedown", card);
  backdrop.dispatch("mouseup", backdrop);
  backdrop.dispatch("click", backdrop);
  assert.equal(closeCallCount, 1, "内部拖选文本越界到遮罩抬起时，绝对不得触发关闭");

  // 模拟在遮罩按下但拖拽到 card 内部释放
  // 浏览器此时 click 的 target 会冒泡为共同祖先（遮罩），所以这里按真实行为派发 backdrop
  backdrop.dispatch("mousedown", backdrop);
  backdrop.dispatch("mouseup", card);
  backdrop.dispatch("click", backdrop);
  assert.equal(closeCallCount, 1, "从外部拖入内部松开不应触发关闭");

  // 2. 静态断言：所有 5 个组件均使用 bindBackdropClose 防御误关闭
  for (const comp of [
    "src/web/components/add-modal.js",
    "src/web/components/add-worker-modal.js",
    "src/web/components/dispatch-modal.js",
    "src/web/components/agent-drawer.js",
    "src/web/components/settings-drawer.js",
  ]) {
    const src = fs.readFileSync(path.resolve(comp), "utf8");
    assert.ok(src.includes("bindBackdropClose("), `${comp} 应使用 bindBackdropClose`);
    assert.ok(
      !src.includes(".hasAttribute(\"data-modal-backdrop\")") &&
        !src.includes(".hasAttribute(\"data-worker-modal-backdrop\")") &&
        !src.includes(".hasAttribute(\"data-dispatch-backdrop\")") &&
        !src.includes(".hasAttribute(\"data-drawer-backdrop\")") &&
        !src.includes(".hasAttribute(\"data-settings-backdrop\")"),
      `${comp} 不应再保留粗糙的 hasAttribute 遮罩点击判定`
    );
  }

  // 3. 抽屉状态区就地刷新：不重建 DOM，仅更新文字
  const { refreshAgentDrawerStatus } = await import("../src/web/components/agent-drawer.js");
  const { store, setState } = await import("../src/web/state.js");
  setState({
    selectedAgentId: "a1",
    state: { agents: [{ id: "a1", name: "A", enabled: false, online: true, last_seen_at: null }] },
  });
  const nodes = {
    title: { textContent: "" },
    meta: { textContent: "" },
    btn: { textContent: "", className: "" },
  };
  const box = {
    querySelector(sel) {
      if (sel === "div > div:first-child") return nodes.title;
      if (sel === "div > div:nth-child(2)") return nodes.meta;
      if (sel === "#drawer-toggle-enabled") return nodes.btn;
      return null;
    },
  };
  refreshAgentDrawerStatus({ querySelector: (s) => (s === "[data-drawer-status]" ? box : null) });
  assert.equal(nodes.title.textContent, "当前已暂停接单");
  assert.equal(nodes.btn.textContent, "恢复启用");
  assert.ok(store.selectedAgentId === "a1");
});

test("Web Console Icons: 站点图标、平台品牌图标映射与文件完整性", async () => {
  const { resolveAgentBrand, resolveDeviceBrand, agentAvatar, deviceAvatar, listMappedBrands, brandFile } = await import("../src/web/icons.js");
  const html = fs.readFileSync(path.resolve("src", "web", "index.html"), "utf8");
  const links = [...html.matchAll(/<link\b([^>]*)>/g)].map((m) => m[1]);
  const hasRelHref = (rel, hrefPart) => links.some((attrs) => attrs.includes(`rel="${rel}"`) && attrs.includes(hrefPart));
  assert.ok(hasRelHref("icon", "/favicon.svg"), "首页应声明 SVG favicon");
  assert.ok(hasRelHref("apple-touch-icon", "/apple-touch-icon.png"), "首页应声明 Apple touch icon");
  for (const f of ["favicon.svg", "favicon-32.png", "apple-touch-icon.png"]) {
    assert.ok(fs.existsSync(path.resolve("src", "web", f)), `缺少 ${f}`);
  }

  assert.equal(resolveAgentBrand({ kind: "device-worker", platform: "claude-code", worker_key: "claude" }).brand, "claudecode");
  assert.equal(resolveAgentBrand({ kind: "device-worker", platform: "cli", worker_key: "gemini" }).brand, "geminicli");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "gemini" }).brand, "gemini");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "doubao" }).brand, "doubao");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "xiaodou" }).brand, "doubao");
  assert.equal(resolveAgentBrand({ kind: "device-worker", platform: "aider" }).brand, "aider");
  assert.equal(resolveAgentBrand({ kind: "device-worker", platform: "droid" }).brand, "factory");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "amazon-quick" }).brand, "awsquick");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "muse" }).brand, "muse");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "today" }).brand, "todayai");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "generic", name: "Today AI 助手" }).brand, "todayai");
  assert.equal(resolveAgentBrand({ kind: "cloud", id: "cue", platform: "generic", name: "Cue" }).brand, "cue");
  assert.ok(agentAvatar({ kind: "cloud", id: "cue", platform: "generic", name: "Cue" }).includes("/icons/brands/cue.svg"));
  assert.equal(resolveAgentBrand({ kind: "cloud", id: "pickle", platform: "pickle", name: "Pickle" }).brand, "pickle");
  assert.ok(agentAvatar({ kind: "cloud", id: "pickle", platform: "pickle", name: "Pickle" }).includes("/icons/brands/pickle.png"));
  assert.ok(agentAvatar({ kind: "cloud", id: "pickle", platform: "pickle", name: "Pickle" }).includes("is-mono"));
  assert.ok(resolveAgentBrand({ kind: "device-worker", platform: "crush" }).mono, "无官方图标的平台应退回字母徽标");
  assert.deepEqual(resolveAgentBrand({ kind: "device-worker", platform: "t3", worker_key: "t3" }), {
    mono: { text: "T3", bg: "#18181B" },
  });
  assert.ok(agentAvatar({ kind: "agent", platform: "autoclaw" }).includes("/icons/brands/autoclaw.png"));
  assert.equal(resolveAgentBrand({ kind: "device-worker", platform: "cli", worker_key: "my-tool" }).glyph, "terminal");
  assert.equal(resolveAgentBrand({ kind: "agent", platform: "generic", role: "leader", name: "x" }).glyph, "sparkles");
  assert.equal(resolveDeviceBrand({ platform: "darwin" }).brand, "apple");
  assert.equal(resolveDeviceBrand({ platform: "win32" }).brand, "windows");
  assert.equal(resolveDeviceBrand({ platform: "", os_info: "Linux 6.8.0 (x64)" }).brand, "linux");
  assert.equal(resolveDeviceBrand({}).glyph, "monitor");

  // 映射到的每个品牌图标文件都必须真实存在，否则卡片会出现裂图
  const brandNames = listMappedBrands();
  const brandDir = path.resolve("src", "web", "icons", "brands");
  const available = new Set(fs.readdirSync(brandDir));
  assert.ok(brandNames.size > 20);
  for (const b of brandNames) {
    assert.ok(available.has(brandFile(b)), `缺少品牌图标文件 ${brandFile(b)}`);
  }

  const xss = agentAvatar({ kind: "agent", platform: "generic", name: "x" }, { title: `"><img src=x onerror=alert(1)>` });
  assert.ok(!xss.includes("<img src=x"), "头像 title 必须转义");
  assert.ok(deviceAvatar({ platform: "win32", enabled: true, online: true }, { status: "online" }).includes("/icons/brands/windows.svg"));
});

test("在线人数不计入暂停：整机暂停或单个暂停都不进分子分母", async () => {
  const { agentsInOnlineCount, onlineFractionLabel } = await import("../src/web/utils.js");
  const workers = [
    { id: "a", enabled: true, online: true },
    { id: "b", enabled: false, online: true },
  ];
  assert.deepEqual(
    agentsInOnlineCount(workers).map((agent) => agent.id),
    ["a"],
  );
  assert.equal(onlineFractionLabel(workers), "在线 1/1");
  assert.equal(onlineFractionLabel(workers, { deviceEnabled: false }), "已暂停");
  assert.equal(onlineFractionLabel([{ enabled: false, online: false }]), "已暂停");
  assert.equal(onlineFractionLabel([{ enabled: true, online: false }]), "在线 0/1");
  assert.equal(onlineFractionLabel([]), "");
  assert.equal(onlineFractionLabel([], { deviceEnabled: false }), "已暂停");
  const fleet = [
    { id: "g", device_id: "mac", enabled: true, online: true },
    { id: "agy", device_id: "nuc", enabled: true, online: true },
  ];
  assert.deepEqual(
    agentsInOnlineCount(fleet, { pausedDeviceIds: new Set(["nuc"]) }).map((agent) => agent.id),
    ["g"],
  );
});

test("Web Console 排序: Leader 置顶，其余在线 → 连不上 → 已暂停", async () => {
  const { sortAgentsForDisplay, sortDevicesForDisplay } = await import("../src/web/utils.js");
  const agents = [
    { id: "p", name: "暂停", enabled: false, online: true },
    { id: "off", name: "离线", enabled: true, online: false },
    { id: "b", name: "B 在线", enabled: true, online: true },
    { id: "lead", name: "Z Leader", role: "leader", enabled: true, online: false },
    { id: "a", name: "A 在线", enabled: true, online: true },
  ];
  assert.deepEqual(sortAgentsForDisplay(agents).map((a) => a.id), ["lead", "a", "b", "off", "p"]);
  const devices = [
    { id: "paused", name: "a", enabled: false, online: true, is_local: true },
    { id: "offline", name: "b", enabled: true, online: false },
    { id: "remote", name: "c", enabled: true, online: true },
    { id: "local", name: "d", enabled: true, online: true, is_local: true },
  ];
  assert.deepEqual(sortDevicesForDisplay(devices).map((d) => d.id), ["local", "remote", "offline", "paused"]);
});

test("Web Console 失败闭环 UI: 已消红失败退出红标，未处理失败显示重试/已处理，待回复显示取消，定时异常显示忽略", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");

  const makeMockContainer = () => ({
    innerHTML: "",
    querySelector: () => null,
    querySelectorAll: () => [],
  });

  const now = Date.now();
  const baseState = {
    hub_url: "http://127.0.0.1:8787",
    agents: [{ id: "a1", name: "Bot A", enabled: true, online: true, role: "worker" }],
    devices: [],
    pending_actions: [
      {
        id: "tsk_ask",
        context_id: "ctx_ask",
        to_agent_id: "a1",
        title: "需要确认参数",
        state: "input-required",
        updated_at: now,
        attachments: [],
        messages: [{ kind: "question", body: "用哪个目录？" }],
      },
    ],
    tasks: [
      {
        id: "tsk_fail_open",
        context_id: "ctx_open",
        to_agent_id: "a1",
        from_node: "owner",
        title: "未处理失败",
        state: "failed",
        error_message: "boom",
        resolved_at: null,
        created_at: now - 5000,
        updated_at: now - 1000,
      },
      {
        id: "tsk_fail_done",
        context_id: "ctx_done",
        to_agent_id: "a1",
        from_node: "owner",
        title: "已消红失败",
        state: "failed",
        error_message: "old_err",
        resolved_at: now - 500,
        created_at: now - 10000,
        updated_at: now - 2000,
      },
    ],
    threads: [
      {
        context_id: "ctx_open",
        title: "未处理线程",
        from_node: "owner",
        agents: ["a1"],
        states: { failed: 1 },
        unresolved_failed_count: 1,
        resolved_failed_count: 0,
        task_count: 1,
        pending_action_count: 0,
        updated_at: now - 1000,
      },
      {
        context_id: "ctx_done",
        title: "已消红线程",
        from_node: "owner",
        agents: ["a1"],
        states: { failed: 1 },
        unresolved_failed_count: 0,
        resolved_failed_count: 1,
        task_count: 1,
        pending_action_count: 0,
        updated_at: now - 2000,
      },
    ],
    schedules: [
      {
        id: "sch_fail",
        agent_id: "a1",
        agent_name: "Bot A",
        name: "失败定时",
        driver: "edge",
        interval_min: 60,
        enabled: true,
        health: "failing",
        recent_runs: [],
      },
      {
        id: "sch_missed",
        agent_id: "a1",
        agent_name: "Bot A",
        name: "超时定时",
        driver: "edge",
        interval_min: 60,
        enabled: true,
        health: "missed",
        missed: true,
        recent_runs: [],
      },
      {
        id: "sch_ok",
        agent_id: "a1",
        agent_name: "Bot A",
        name: "正常定时",
        driver: "edge",
        interval_min: 60,
        enabled: true,
        health: "healthy",
        recent_runs: [],
      },
    ],
  };

  setState({
    state: baseState,
    threadFilter: "failed",
    selectedThreadId: "ctx_done",
    selectedThreadDetail: {
      context_id: "ctx_done",
      title: "已消红线程",
      from_node: "owner",
      agents: ["a1"],
      updated_at: now - 2000,
      tasks: [
        {
          id: "tsk_fail_done",
          context_id: "ctx_done",
          to_agent_id: "a1",
          title: "已消红失败",
          state: "failed",
          resolved_at: now - 500,
          messages: [],
        },
      ],
    },
  });

  // 1) 首页：只展示未处理失败，带重试/已处理按钮；待回复卡片带取消按钮
  const homeEl = makeMockContainer();
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes("tsk_fail_open"));
  assert.ok(!homeEl.innerHTML.includes("tsk_fail_done"), "已消红的失败不得留在首页失败看板");
  assert.ok(homeEl.innerHTML.includes('data-retry-task="tsk_fail_open"'));
  assert.ok(homeEl.innerHTML.includes('data-resolve-task="tsk_fail_open"'));
  assert.doesNotMatch(homeEl.innerHTML, /home-resolve-all-failed/, "首页只处理明确的单项，避免误清其它协作");
  assert.ok(homeEl.innerHTML.includes('data-cancel-task="tsk_ask"'), "首页待回复卡片应支持取消");

  // 2) 线程页：独立关注候选查询下，已消红线程不再出现在「异常」筛选且详情展示「失败 · 已处理」与删除线程按钮
  const { resetThreadsViewState } = await import("../src/web/views/threads.js");
  const { api } = await import("../src/web/api.js");
  const origListThreads = api.listThreads;
  resetThreadsViewState();
  api.listThreads = async () => ({
    ok: true,
    threads: baseState.threads.filter((th) => Number(th.unresolved_failed_count || 0) > 0),
    next_cursor: null,
    has_more: false,
  });
  const threadListEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  try {
    renderThreadsView(threadsEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    renderThreadsView(threadsEl, async () => {});
    const sidebarHtml = sliceBetween(threadsEl.innerHTML, "<aside", "</aside>");
    assert.ok(sidebarHtml.includes("ctx_open"));
    assert.ok(!sidebarHtml.includes("ctx_done"), "已消红线程不得出现在「异常」筛选下");
    assert.ok(threadsEl.innerHTML.includes("失败 · 已处理"));
    assert.ok(threadsEl.innerHTML.includes('data-delete-thread="ctx_done"'));
    assert.ok(!threadsEl.innerHTML.includes('data-delete-task="tsk_fail_done"'), "Depth 1 节点行不应展示终态单任务删除按钮");
    setState({ threadExpandedNodes: { ctx_done: ["tsk_fail_done"] } });
    renderThreadsView(threadsEl, async () => {});
    assert.ok(threadsEl.innerHTML.includes('data-delete-task="tsk_fail_done"'), "Depth 2 展开节点后应展示终态单任务删除按钮");
    setState({ threadExpandedNodes: {} });
  } finally {
    api.listThreads = origListThreads;
    resetThreadsViewState();
  }

  // 3) 定时页：failing 显示「忽略异常」、missed 显示「忽略并顺延」、正常条目不显示
  const schEl = makeMockContainer();
  renderSchedulesView(schEl, async () => {});
  assert.ok(schEl.innerHTML.includes('data-sch-ack="a1:::sch_fail"') && schEl.innerHTML.includes("忽略异常"));
  assert.ok(schEl.innerHTML.includes('data-sch-ack="a1:::sch_missed"') && schEl.innerHTML.includes("忽略并顺延"));
  assert.ok(!schEl.innerHTML.includes('data-sch-ack="a1:::sch_ok"'));
  assert.doesNotMatch(homeEl.innerHTML, /kpi-strip|24h 完成/);
  assert.ok(!homeEl.innerHTML.includes("home-throughput-details"), "概览页不再渲染可折叠的近 24 小时图");
});

test("Web Console: 多 Agent 扇出派单时卡片与「进行中」筛选同时覆盖执行中、排队中与待处理", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const now = Date.now();

  const agents = [
    { id: "grok-bot", name: "Grok Bot", kind: "cloud", role: "worker", transport: "webhook", enabled: true, online: true, active_task_id: "tsk_run" },
    { id: "doubao", name: "豆包", kind: "cloud", role: "worker", transport: "poll", enabled: true, online: true, active_task_id: null },
    { id: "instinct", name: "Instinct", kind: "cloud", role: "worker", transport: "poll", enabled: true, online: true, active_task_id: null },
    { id: "idle-bot", name: "空闲", kind: "cloud", role: "worker", transport: "poll", enabled: true, online: true, active_task_id: null },
  ];
  const tasks = [
    { id: "tsk_run", context_id: "ctx_fanout", to_agent_id: "grok-bot", title: "多 Agent 调研", state: "working", created_at: now, updated_at: now },
    { id: "tsk_q1", context_id: "ctx_fanout", to_agent_id: "doubao", title: "多 Agent 调研", state: "submitted", created_at: now, updated_at: now },
    { id: "tsk_q2", context_id: "ctx_other", to_agent_id: "doubao", title: "补充任务", state: "submitted", created_at: now - 1000, updated_at: now - 1000 },
    { id: "tsk_ask", context_id: "ctx_fanout", to_agent_id: "instinct", title: "多 Agent 调研", state: "input-required", created_at: now, updated_at: now },
  ];

  // 单卡渲染：working / submitted(+N) / input-required / idle
  const grokHtml = renderAgentCard(agents[0], tasks);
  const doubaoHtml = renderAgentCard(agents[1], tasks);
  const instinctHtml = renderAgentCard(agents[2], tasks);
  const idleHtml = renderAgentCard(agents[3], tasks);

  assert.ok(grokHtml.includes("执行中：多 Agent 调研"));
  assert.ok(doubaoHtml.includes("排队中：多 Agent 调研（+1）"));
  assert.ok(instinctHtml.includes("等你回复：多 Agent 调研"));
  assert.ok(!idleHtml.includes("agent-running"));

  // 列表页「进行中」筛选计数与过滤结果应覆盖全部 3 个有活跃任务的 Agent
  setState({
    agentFilter: "running",
    agentSearch: "",
    collapsedDeviceIds: [],
    focusDeviceId: "",
    state: { devices: [], agents, tasks },
  });
  const container = {
    innerHTML: "",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  renderAgentsView(container, async () => {});
  assert.ok(container.innerHTML.includes("进行中 (3)"));
  assert.ok(container.innerHTML.includes('data-open-agent="grok-bot"'));
  assert.ok(container.innerHTML.includes('data-open-agent="doubao"'));
  assert.ok(container.innerHTML.includes('data-open-agent="instinct"'));
  assert.ok(!container.innerHTML.includes('data-open-agent="idle-bot"'));
});

test("Web Console Markdown: 零依赖渲染、防 XSS、保留标识符下划线与纯文本摘要清洗", async () => {
  const { renderMarkdown, stripMarkdown, sanitizeUrl } = await import("../src/web/markdown.js");
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");

  // 1) 常见语法：标题、粗斜体、删除线、列表与复选框、引用、代码块、表格、安全链接
  const md = [
    "### 执行结论",
    "",
    "已完成 **构建** 与 *校验*，保留 `AH_API_TOKEN`、to_agent_id 与 __init__ / __dirname__ 不被破坏，__中文加粗__生效，~~旧方案~~已弃用。",
    "",
    "- [x] 第一项：查看 [报告](https://example.com/a_b?x=1)",
    "  - 嵌套子项",
    "- [ ] 待确认事项",
    "",
    "> 引用说明",
    "",
    "| 节点 | 状态 |",
    "| --- | ---: |",
    "| mac | **OK** |",
    "",
    "```js",
    "const x = **not_bold**;",
    "console.log('<script>alert(1)</script>');",
    "```",
  ].join("\n");

  const html = renderMarkdown(md);
  assert.ok(html.includes('<h3 class="md-h md-h3">执行结论</h3>'));
  assert.ok(html.includes("<strong>构建</strong>"));
  assert.ok(html.includes("<em>校验</em>"));
  assert.ok(html.includes('<code class="md-code">AH_API_TOKEN</code>'));
  assert.ok(html.includes("to_agent_id"), "snake_case 标识符中的下划线不得被误判为斜体");
  assert.ok(!html.includes("<em>agent</em>"));
  assert.ok(html.includes("__init__") && html.includes("__dirname__"), "反引号外的双下划线标识符不得被误判为加粗");
  assert.ok(!html.includes("<strong>init</strong>") && !html.includes("<strong>dirname</strong>"));
  assert.ok(html.includes("<strong>中文加粗</strong>"), "正常的 __中文__ 加粗应仍生效");
  assert.ok(html.includes("<del>旧方案</del>"));
  assert.ok(html.includes("md-check is-checked"));
  assert.ok(html.includes('href="https://example.com/a_b?x=1"'));
  assert.ok(html.includes("<blockquote class=\"md-quote\">"));
  assert.ok(html.includes("<table class=\"md-table\">") && html.includes('style="text-align:right"'));
  assert.ok(html.includes("const x = **not_bold**;"), "代码块内部不得继续解析 Markdown");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  // 2) XSS 防御：原始 HTML 与危险协议必须拦截
  assert.equal(sanitizeUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(sanitizeUrl("https://example.com/ok"), "https://example.com/ok");
  const xssHtml = renderMarkdown('<img src=x onerror="alert(1)"> [点我](javascript:alert(1)) \u0000MD0\u0000');
  assert.ok(!xssHtml.includes("<img"), "原始 HTML 标签必须转义");
  assert.ok(!xssHtml.includes("href="), "危险链接协议不得渲染为可点击 href");
  assert.ok(!xssHtml.includes("<a "), "危险链接不得生成 <a>");
  assert.ok(xssHtml.includes("MD0"), "NUL 字节剥离后不应伪造占位符");

  // 3) stripMarkdown：清理单行摘要中的各类符号并保留可读文案与标识符
  const stripped = stripMarkdown("## 总结\n- **完成**了 [接口文档](https://a.test/x)\n- 保留 `to_agent_id`、foo_bar 与 __init__");
  assert.equal(stripped, "总结 完成了 接口文档 保留 to_agent_id、foo_bar 与 __init__");

  const css = fs.readFileSync(path.resolve("src", "web", "styles.css"), "utf8");
  const promptRule = cssRuleBody(css, ".action-prompt.md-content");
  assert.ok(/white-space\s*:/.test(promptRule) && /max-height\s*:/.test(promptRule), "首页待办卡片应覆盖 .action-prompt 的 white-space 并限制高度");

  // 4) 视图集成：线程页渲染 receipt 为富文本、保留 error 为纯文本，首页与定时页清洗单行摘要
  const now = Date.now();
  setState({
    state: {
      hub_url: "http://127.0.0.1:8787",
      agents: [{ id: "a1", name: "Bot A", enabled: true, online: true, role: "worker" }],
      devices: [],
      pending_actions: [
        {
          id: "tsk_q",
          context_id: "ctx_md",
          to_agent_id: "a1",
          title: "追问",
          state: "input-required",
          updated_at: now,
          attachments: [],
          messages: [{ kind: "question", body: "请选择 **环境 A** 或 `env_b`" }],
        },
      ],
      tasks: [
        {
          id: "tsk_done",
          context_id: "ctx_md",
          to_agent_id: "a1",
          from_node: "owner",
          title: "调研任务",
          state: "completed",
          receipt: { summary: "### 完成\n已生成 [总结](https://example.com) 并核对 **3 项**" },
          created_at: now - 3000,
          completed_at: now - 1000,
          updated_at: now - 1000,
        },
      ],
      threads: [
        {
          context_id: "ctx_md",
          title: "调研任务",
          from_node: "owner",
          agents: ["a1"],
          states: { completed: 1 },
          task_count: 1,
          pending_action_count: 0,
          updated_at: now - 1000,
        },
      ],
      schedules: [
        {
          id: "sch_md",
          agent_id: "a1",
          agent_name: "Bot A",
          name: "每日巡检",
          driver: "hub",
          cron_expr: "0 9 * * *",
          enabled: true,
          health: "healthy",
          last_run: { state: "completed", summary: "## 今日巡检\n- **全部正常**" },
          recent_runs: [{ state: "completed", created_at: now, summary: "**全部正常**" }],
        },
      ],
    },
    threadFilter: "all",
    selectedThreadId: "ctx_md",
    selectedThreadDetail: {
      context_id: "ctx_md",
      title: "调研任务",
      from_node: "owner",
      agents: ["a1"],
      updated_at: now - 1000,
      tasks: [
        {
          id: "tsk_done",
          context_id: "ctx_md",
          to_agent_id: "a1",
          title: "调研任务",
          state: "completed",
          messages: [
            { id: "m1", from_node: "a1", kind: "status", body: "claimed", created_at: now - 2000 },
            { id: "m2", from_node: "a1", kind: "receipt", body: "### 结果\n已搞定 **核心改动**", created_at: now - 1000 },
            { id: "m3", from_node: "a1", kind: "error", body: "**raw_err** at line 1", created_at: now - 500 },
          ],
        },
      ],
    },
  });

  const makeMock = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });
  const homeEl = makeMock();
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes("hm-todo-body md-content") && homeEl.innerHTML.includes("<strong>环境 A</strong>"));
  assert.doesNotMatch(homeEl.innerHTML, /已生成 \[总结|\*\*3 项\*\*|home-done-section/, "同一委托等待回复时，不重复展示已完成的子任务");

  const threadListEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  setState({ threadExpandedNodes: { ctx_md: ["tsk_done"] } });
  renderThreadsView(threadsEl, async () => {});
  assert.ok(threadsEl.innerHTML.includes('<h3 class="md-h md-h3">结果</h3>'));
  assert.ok(threadsEl.innerHTML.includes("<strong>核心改动</strong>"));
  assert.ok(threadsEl.innerHTML.includes("**raw_err** at line 1"), "error 消息应保持纯文本原貌");
  assert.ok(!threadsEl.innerHTML.includes("<strong>raw_err</strong>"), "error 消息不应按 Markdown 渲染");
  assert.ok(!threadsEl.innerHTML.includes(">claimed<"), "纯 status 噪声不应干扰主视图");
  setState({ threadExpandedNodes: {} });

  const schEl = makeMock();
  renderSchedulesView(schEl, async () => {});
  assert.ok(schEl.innerHTML.includes("今日巡检 全部正常") && !schEl.innerHTML.includes("**全部正常**"));
});

test("Web Console Workflows & Friendly Copy: 人工拍板卡、横纵步骤条、接力区与 XSS 转义", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { actorDisplayName, messageKindLabel, workflowStatusLabel } = await import("../src/web/utils.js");

  const agents = [
    { id: "a1", name: "调研助手", enabled: true, online: true, role: "worker" },
    { id: "muse", name: "Muse 总管", enabled: true, online: true, role: "leader" },
  ];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  assert.equal(actorDisplayName("owner", agentMap), "我");
  assert.equal(actorDisplayName("muse", agentMap), "Muse 总管");
  assert.ok(messageKindLabel("dispatch"));
  assert.ok(messageKindLabel("receipt"));
  assert.equal(workflowStatusLabel("waiting_confirm"), "等你确认");
  assert.equal(workflowStatusLabel("paused_error"), "出错暂停");

  const now = Date.now();
  setState({
    state: {
      hub_url: "http://127.0.0.1:8787",
      agents,
      devices: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [
        {
          id: "wf_confirm_1",
          context_id: "ctx_wf_1",
          title: "深色模式 <script>alert(1)</script>",
          playbook_name: "软件功能开发",
          status: "waiting_confirm",
          current_step_index: 0,
          updated_at: now,
          steps: [
            { key: "plan", name: "方案 <img src=x onerror=alert(1)>", agents: ["a1"] },
            { key: "code", name: "编码实现", agents: ["a1"] },
          ],
          step_states: [
            {
              index: 0,
              key: "plan",
              name: "方案 <img src=x onerror=alert(1)>",
              status: "waiting_confirm",
              round: 1,
              review_ref: "ref_plan_v1",
              can_revise: true,
              summary: "## 草案\n- 支持主题切换",
            },
            { index: 1, key: "code", name: "编码实现", status: "pending" },
          ],
        },
      ],
      playbooks: [
        { id: "research-synth", name: "深度调研与汇总", icon: "🔍", category: "research", description: "并行调研后汇总" },
        { id: "feature-dev", name: "软件功能开发", icon: "🛠️", category: "dev", description: "方案到验收" },
      ],
      workflow_runs: [
        {
          id: "wf_confirm_1",
          context_id: "ctx_wf_1",
          title: "深色模式 <script>alert(1)</script>",
          playbook_name: "软件功能开发",
          status: "waiting_confirm",
          current_step_index: 0,
          updated_at: now,
        },
      ],
      tasks: [
        {
          id: "tsk_wf_1",
          context_id: "ctx_wf_1",
          to_agent_id: "a1",
          from_node: "owner",
          title: "需求方案",
          state: "completed",
          created_at: now - 2000,
          updated_at: now - 1000,
        },
      ],
      threads: [
        {
          context_id: "ctx_wf_1",
          title: "深色模式",
          from_node: "owner",
          agents: ["a1"],
          states: { completed: 1 },
          task_count: 1,
          pending_action_count: 0,
          updated_at: now - 1000,
          workflow: { id: "wf_confirm_1", status: "waiting_confirm", playbook_name: "软件功能开发", current_step_index: 0, total_steps: 2 },
        },
      ],
    },
    threadFilter: "all",
    selectedThreadId: "ctx_wf_1",
    selectedThreadDetail: {
      context_id: "ctx_wf_1",
      title: "深色模式 <script>alert(1)</script>",
      from_node: "owner",
      agents: ["a1"],
      updated_at: now - 1000,
      workflow_run: {
        id: "wf_confirm_1",
        context_id: "ctx_wf_1",
        title: "深色模式 <script>alert(1)</script>",
        playbook_name: "软件功能开发",
        status: "completed",
        current_step_index: 1,
        final_summary: "### 最终总结\n已完成验证 <script>xss</script>",
        steps: [
          { key: "plan", name: "技术方案", agents: ["a1"] },
          { key: "verify", name: "验收测试", agents: ["muse"] },
        ],
        step_states: [
          { index: 0, key: "plan", name: "技术方案", status: "completed", round: 1, task_ids: ["tsk_wf_1"] },
          { index: 1, key: "verify", name: "验收测试", status: "completed", round: 1, task_ids: ["tsk_wf_2"] },
        ],
      },
      tasks: [
        {
          id: "tsk_wf_1",
          context_id: "ctx_wf_1",
          to_agent_id: "a1",
          from_node: "owner",
          title: "技术方案",
          state: "completed",
          messages: [
            { id: "m_rec", from_node: "a1", kind: "receipt", body: "方案已就绪", created_at: now - 1000 },
          ],
        },
      ],
    },
  });

  const makeMock = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });
  const homeEl = makeMock();
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes("wf_confirm_1"), "首页待我处理应展示 waiting_confirm 流程卡");
  assert.ok(homeEl.innerHTML.includes("确认继续"));
  assert.ok(homeEl.innerHTML.includes("提出修改意见"));
  assert.ok(homeEl.innerHTML.includes('data-wf-confirm-note="wf_confirm_1::0::ref_plan_v1"'));
  assert.ok(homeEl.innerHTML.includes('data-wf-revise-note="wf_confirm_1::0::ref_plan_v1"'), "确认备注与修改意见必须按交付标识拆分独立输入框");
  assert.doesNotMatch(homeEl.innerHTML, /data-wf-back-step|data-wf-send-back|退回修改/);
  assert.doesNotMatch(homeEl.innerHTML, /playbook-quick-bar|data-quick-playbook/);
  assert.ok(!homeEl.innerHTML.includes("<script>alert(1)</script>"), "首页确认卡标题必须转义 XSS");
  assert.ok(!homeEl.innerHTML.includes("<img src=x onerror=alert(1)>"), "步骤名必须转义 XSS");

  const threadListEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  renderThreadsView(threadsEl, async () => {});
  assert.ok(threadsEl.innerHTML.includes("tr-process-section") && threadsEl.innerHTML.includes("tr-stage"), "记录详情页应渲染协作步骤进度");
  assert.ok(threadsEl.innerHTML.includes("tr-result-section") && threadsEl.innerHTML.includes("最终总结"), "完成态协作应突出显示最终总结区");
  assert.ok(threadsEl.innerHTML.includes("data-thread-relay-latest"), "已完成线程应提供继续派单/接力入口");
  assert.ok(!threadsEl.innerHTML.includes("<script>xss</script>"), "Markdown 与标题均不得输出未转义脚本");

  // 最后一步等待确认时应显示「确认完成」，高危审批卡片应展示专属签名安全提示
  setState({
    state: {
      hub_url: "http://127.0.0.1:8787",
      agents,
      devices: [],
      schedules: [],
      playbooks: [],
      tasks: [],
      threads: [],
      workflow_runs: [],
      pending_actions: [
        {
          id: "tsk_auth_cue",
          context_id: "ctx_auth_cue",
          to_agent_id: "a1",
          title: "高危删除",
          state: "auth-required",
          updated_at: now,
          attachments: [],
          messages: [{ kind: "auth_request", body: "确认执行 rm?" }],
        },
      ],
      pending_confirms: [
        {
          id: "wf_last_1",
          context_id: "ctx_last_1",
          title: "终验卡点",
          status: "waiting_confirm",
          current_step_index: 1,
          updated_at: now,
          steps: [
            { key: "code", name: "编码", agents: ["a1"] },
            { key: "verify", name: "验收", agents: ["muse"] },
          ],
          step_states: [
            { index: 0, key: "code", status: "completed" },
            { index: 1, key: "verify", status: "waiting_confirm", round: 1, review_ref: "ref_verify_v1", can_revise: false, summary: "验收完成" },
          ],
        },
      ],
    },
  });
  const homeLastEl = makeMock();
  renderHomeView(homeLastEl, async () => {});
  assert.ok(homeLastEl.innerHTML.includes("确认完成"), "最后一步确认按钮应明确显示「确认完成」");
  assert.ok(homeLastEl.innerHTML.includes("专属密钥签名确认"), "高危审批卡片应保留专属密钥签名提示");

  // dispatch-modal 自定义步骤单调递增 key 防删后碰撞，workflow-actions 草稿不丢
  const { nextCustomStepKey, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");
  resetDispatchModalState();
  const k2 = nextCustomStepKey();
  const k3 = nextCustomStepKey();
  assert.notEqual(k2, k3);
  assert.equal(k2, "step-2");
  assert.equal(k3, "step-3");
  resetDispatchModalState();

  const { renderWorkflowActionControls, bindWorkflowActionEvents, getWorkflowDraftSnapshot, clearWorkflowActionDrafts } = await import("../src/web/components/workflow-actions.js");
  const draftRun = {
    id: "wf_draft_1",
    status: "waiting_confirm",
    current_step_index: 0,
    steps: [{ key: "s1", name: "方案" }],
    step_states: [{ index: 0, key: "s1", name: "方案", status: "waiting_confirm", round: 1, review_ref: "ref_v1", can_revise: true }],
  };
  const draftContainer = {
    innerHTML: renderWorkflowActionControls(draftRun, { prefix: "wf" }),
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === "[data-wf-confirm-note]") {
        const node = {
          value: "轮询前的补充备注",
          getAttribute: () => "wf_draft_1::0::ref_v1",
          addEventListener(type, fn) {
            if (type === "input") fn();
          },
        };
        return [node];
      }
      if (sel === "[data-wf-revise-note]") {
        const node = {
          value: "请细化风险分析",
          getAttribute: () => "wf_draft_1::0::ref_v1",
          addEventListener(type, fn) {
            if (type === "input") fn();
          },
        };
        return [node];
      }
      return [];
    },
  };
  bindWorkflowActionEvents(draftContainer, { prefix: "wf", reloadFn: async () => {} });
  const snap = getWorkflowDraftSnapshot("wf_draft_1", 0, "ref_v1");
  assert.equal(snap.confirmNote, "轮询前的补充备注");
  assert.equal(snap.reviseNote, "请细化风险分析");
  assert.ok(renderWorkflowActionControls(draftRun).includes('value="轮询前的补充备注"'));
  const nextVersionHtml = renderWorkflowActionControls({
    ...draftRun,
    step_states: [{ index: 0, key: "s1", name: "方案", status: "waiting_confirm", round: 2, review_ref: "ref_v2", can_revise: true }],
  });
  assert.equal(nextVersionHtml.includes("轮询前的补充备注"), false, "旧版确认备注不得串入新版交付");
  assert.equal(nextVersionHtml.includes("请细化风险分析"), false, "旧版修改意见不得串入新版交付");
  clearWorkflowActionDrafts("wf_draft_1");
});

test("Web Console: 已暂停的 Agent 和电脑只出现在「暂停」，全部里不显示", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const agents = [
    { id: "mac--grok", name: "Grok", kind: "device-worker", device_id: "mac", enabled: true, online: true },
    { id: "mac--claude", name: "Claude", kind: "device-worker", device_id: "mac", enabled: false, online: true },
    { id: "nuc--agy", name: "Antigravity", kind: "device-worker", device_id: "nuc", enabled: true, online: true },
    { id: "idle-box--kimi", name: "Kimi", kind: "device-worker", device_id: "idle-box", enabled: false, online: false },
    { id: "cloud-on", name: "云端在岗", kind: "cloud", enabled: true, online: true },
    { id: "cloud-off", name: "云端暂停", kind: "cloud", enabled: false, online: true },
  ];
  const devices = [
    { id: "mac", name: "Mac", enabled: true, online: true, max_concurrent: 4 },
    { id: "nuc", name: "NUC", enabled: false, online: true, max_concurrent: 2 },
    { id: "idle-box", name: "闲置电脑", enabled: true, online: false, max_concurrent: 2 },
  ];
  const mock = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });

  setState({
    agentFilter: "all",
    agentSearch: "",
    collapsedDeviceIds: [],
    focusDeviceId: "",
    state: { devices, agents, tasks: [] },
  });
  const allEl = mock();
  renderAgentsView(allEl, async () => {});
  assert.ok(allEl.innerHTML.includes("暂停 (4)"));
  assert.ok(allEl.innerHTML.includes("全部 (2)"));
  assert.ok(allEl.innerHTML.includes('data-open-agent="mac--grok"'));
  assert.ok(allEl.innerHTML.includes('data-open-agent="cloud-on"'));
  assert.ok(!allEl.innerHTML.includes('data-open-agent="mac--claude"'), "手工暂停的工具不出现在全部");
  assert.ok(!allEl.innerHTML.includes('data-open-agent="cloud-off"'));
  assert.ok(!allEl.innerHTML.includes('data-device-card="nuc"'), "整机暂停的电脑不出现在全部");
  assert.ok(!allEl.innerHTML.includes("Antigravity"));
  assert.ok(allEl.innerHTML.includes('data-device-card="idle-box"'));
  assert.ok(allEl.innerHTML.includes("这台电脑上的工具都已暂停，到「暂停」里可以恢复。"));

  setState({ agentFilter: "paused" });
  const pausedEl = mock();
  renderAgentsView(pausedEl, async () => {});
  assert.ok(pausedEl.innerHTML.includes('data-open-agent="mac--claude"'));
  assert.ok(pausedEl.innerHTML.includes('data-open-agent="cloud-off"'));
  assert.ok(pausedEl.innerHTML.includes('data-open-agent="nuc--agy"'), "暂停的电脑要能在暂停页恢复，上面的工具也要看得见");
  assert.ok(pausedEl.innerHTML.includes('data-device-card="nuc"'));
  assert.ok(pausedEl.innerHTML.includes("恢复电脑"));
  assert.ok(!pausedEl.innerHTML.includes('data-open-agent="mac--grok"'));
  assert.ok(!pausedEl.innerHTML.includes('data-open-agent="cloud-on"'));
  assert.ok(pausedEl.innerHTML.includes('data-open-agent="idle-box--kimi"'));

  setState({ agentFilter: "device" });
  const deviceEl = mock();
  renderAgentsView(deviceEl, async () => {});
  assert.doesNotMatch(deviceEl.innerHTML, /电脑里的工具|data-filter="device"|data-filter="cloud"/);
  assert.ok(deviceEl.innerHTML.includes('data-open-agent="mac--grok"'));
  assert.ok(!deviceEl.innerHTML.includes('data-open-agent="mac--claude"'));
  assert.ok(!deviceEl.innerHTML.includes('data-device-card="nuc"'));

  setState({
    agentFilter: "running",
    agentSearch: "",
    state: {
      devices,
      agents,
      tasks: [{ id: "tsk_live", to_agent_id: "nuc--agy", state: "working", title: "正在更新", updated_at: 1 }],
    },
  });
  const runningEl = mock();
  renderAgentsView(runningEl, async () => {});
  assert.ok(runningEl.innerHTML.includes('data-device-card="nuc"'), "整机暂停但还有在途任务时，进行中要显示这台电脑");
  assert.ok(runningEl.innerHTML.includes('data-open-agent="nuc--agy"'));
  assert.ok(!runningEl.innerHTML.includes('data-open-agent="mac--claude"'));

  setState({
    agentFilter: "all",
    agentSearch: "Antigravity",
    state: { devices, agents, tasks: [] },
  });
  const searchEl = mock();
  renderAgentsView(searchEl, async () => {});
  assert.ok(!searchEl.innerHTML.includes('data-open-agent="nuc--agy"'));
  assert.ok(searchEl.innerHTML.includes("另有 1 个已暂停的"));
  assert.ok(searchEl.innerHTML.includes("打开「暂停」"));

  setState({ agentSearch: "zzzz-not-here" });
  const missEl = mock();
  renderAgentsView(missEl, async () => {});
  assert.ok(missEl.innerHTML.includes("当前筛选下暂无匹配的助手或电脑。"));
  assert.ok(!missEl.innerHTML.includes("已暂停的"));

  function sliceFrom(html, marker) {
    const start = html.indexOf(marker);
    assert.ok(start >= 0, marker);
    return html.slice(start);
  }
  function sliceCard(html, id) {
    const marker = `data-device-card="${id}"`;
    const chunk = sliceFrom(html, marker);
    const next = chunk.indexOf('data-device-card="', marker.length);
    return next === -1 ? chunk : chunk.slice(0, next);
  }

  const macCard = sliceCard(allEl.innerHTML, "mac");
  const idleCard = sliceCard(allEl.innerHTML, "idle-box");
  assert.ok(macCard.includes("在线 1/1"), "仍在用的工具才进在线比例");
  assert.ok(!macCard.includes("在线 1/2") && !macCard.includes("在线 2/2"));
  assert.ok(idleCard.includes("已暂停"));
  assert.ok(!idleCard.includes("在线 0/1"), "工具都暂停时不要写成在线 0/1");

  const pausedMac = sliceCard(pausedEl.innerHTML, "mac");
  const pausedNuc = sliceCard(pausedEl.innerHTML, "nuc");
  assert.ok(pausedMac.includes("在线 1/1"), "电脑还在用时，暂停页头上的在线比例仍只算未暂停的工具");
  assert.ok(pausedNuc.includes("已暂停"));
  assert.ok(!pausedNuc.includes("在线 1/1"));

  const runningNuc = sliceCard(runningEl.innerHTML, "nuc");
  assert.ok(runningNuc.includes("已暂停"));
  assert.ok(!runningNuc.includes("在线 1/1"), "整机暂停即使还有在途任务，也不计在线");

  const { renderHomeView } = await import("../src/web/views/home.js");
  setState({
    agentFilter: "all",
    agentSearch: "",
    state: { devices, agents, tasks: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
  });
  const homeEl = mock();
  renderHomeView(homeEl, async () => {});
  assert.doesNotMatch(homeEl.innerHTML, /host-row|home-goto-cloud|kpi-nodes|mini-meter/);
  assert.doesNotMatch(homeEl.innerHTML, /云端暂停|电脑离线|台电脑在线/);
});

test("首页自动化：暂停与待运行不告警，没有本轮任务的漏报仍须可见", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const mock = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });
  const sch = (id, health) => ({
    id,
    name: id,
    agent_id: "a1",
    driver: "edge",
    enabled: health !== "paused",
    health,
    recent_runs: [],
  });
  setState({
    state: {
      agents: [],
      devices: [],
      tasks: [],
      schedules: [
        sch("h1", "healthy"),
        sch("h2", "healthy"),
        sch("run", "running"),
        sch("paused", "paused"),
        sch("idle", "idle"),
      ],
    },
  });
  const mixed = mock();
  renderHomeView(mixed, async () => {});
  assert.doesNotMatch(mixed.innerHTML, /kpi-schedules|[0-9]\/5|需关注异常|超时未收到/);
  assert.match(mixed.innerHTML, /自动化/);

  setState({
    state: {
      agents: [],
      devices: [],
      tasks: [],
      schedules: [sch("h1", "healthy"), sch("h2", "healthy")],
    },
  });
  const ok = mock();
  renderHomeView(ok, async () => {});
  assert.match(ok.innerHTML, /自动化/);
  assert.doesNotMatch(ok.innerHTML, /2\/2|需关注异常/);

  setState({
    state: {
      agents: [],
      devices: [],
      tasks: [],
      schedules: [sch("晨间汇报", "failing"), sch("晚间采集", "missed"), sch("h", "healthy")],
    },
  });
  const bad = mock();
  renderHomeView(bad, async () => {});
  assert.doesNotMatch(bad.innerHTML, /kpi-schedules|[12]\/3/);
  assert.match(bad.innerHTML, /晚间采集/);
  assert.match(bad.innerHTML, /晨间汇报/);
  assert.doesNotMatch(bad.innerHTML, /一切正常/);
});

test("任务记录: 本机工具带上电脑名，云端 Agent 只显示名字", async () => {
  const { agentDisplayName, actorDisplayName } = await import("../src/web/utils.js");
  assert.equal(
    agentDisplayName({ name: "Grok CLI", kind: "device-worker", device_id: "mba", device_name: "MacBook Air" }),
    "MacBook Air · Grok CLI",
  );
  assert.equal(agentDisplayName({ name: "Grok CLI", kind: "device-worker", device_id: "nuc" }), "nuc · Grok CLI");
  assert.equal(agentDisplayName({ name: "Muse 总管", kind: "agent", role: "leader" }), "Muse 总管");

  const agents = [
    { id: "grok-mba", name: "Grok CLI", kind: "device-worker", device_id: "mba", device_name: "MacBook Air" },
    { id: "muse", name: "Muse 总管", kind: "agent", role: "leader" },
  ];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  assert.equal(actorDisplayName("grok-mba", agentMap), "MacBook Air · Grok CLI");
  assert.equal(actorDisplayName("muse", agentMap), "Muse 总管");

  const { setState, store } = await import("../src/web/state.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const now = Date.now();
  store.threadFilter = "all";
  store.threadSearch = "";
  store.threadPage = 1;
  setState({
    selectedThreadId: "ctx_upd",
    selectedThreadDetail: {
      context_id: "ctx_upd",
      title: "ah update:同步最新版 7a5d992",
      from_node: "owner",
      agents: ["grok-mba", "muse"],
      tasks: [
        {
          id: "tsk_upd",
          context_id: "ctx_upd",
          to_agent_id: "grok-mba",
          title: "ah update:同步最新版 7a5d992",
          state: "completed",
          messages: [],
          attachments: [],
        },
        {
          id: "tsk_muse",
          context_id: "ctx_upd",
          to_agent_id: "muse",
          title: "汇总",
          state: "completed",
          messages: [],
          attachments: [],
        },
      ],
    },
    state: {
      agents,
      devices: [],
      threads: [
        {
          context_id: "ctx_upd",
          title: "ah update:同步最新版 7a5d992",
          from_node: "owner",
          agents: ["grok-mba", "muse"],
          states: { completed: 2 },
          task_count: 2,
          pending_action_count: 0,
          unresolved_failed_count: 0,
          updated_at: now,
        },
      ],
      tasks: [
        {
          id: "tsk_upd",
          context_id: "ctx_upd",
          to_agent_id: "grok-mba",
          from_node: "owner",
          title: "ah update:同步最新版 7a5d992",
          state: "completed",
          created_at: now - 1000,
          updated_at: now,
          completed_at: now,
        },
      ],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      workflow_runs: [],
    },
  });

  const { api } = await import("../src/web/api.js");
  const { resetThreadsViewState } = await import("../src/web/views/threads.js");
  const origListThreads = api.listThreads;
  resetThreadsViewState();
  api.listThreads = async () => ({
    ok: true,
    threads: store.state.threads,
    next_cursor: null,
    has_more: false,
  });
  const threadListEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  try {
    renderThreadsView(threadsEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    renderThreadsView(threadsEl, async () => {});
    assert.ok(sliceBetween(threadsEl.innerHTML, "<aside", "</aside>").includes("MacBook Air · Grok CLI"));
    assert.ok(threadsEl.innerHTML.includes("MacBook Air · Grok CLI"));
    assert.ok(threadsEl.innerHTML.includes("Muse 总管"));
    assert.ok(!threadsEl.innerHTML.includes("MacBook Air · Muse"));
  } finally {
    api.listThreads = origListThreads;
    resetThreadsViewState();
  }

  const homeEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes("MacBook Air · Grok CLI"));
});

test("Web Console: 首次接入只给下一步，完成有效交付后结束引导", async (t) => {
  const oldSessionStorage = globalThis.sessionStorage;
  let trackedTaskId = "";
  globalThis.sessionStorage = {
    getItem: (key) => key === "ah_onboarding_test_task_id" ? trackedTaskId : null,
    setItem: (key, value) => { if (key === "ah_onboarding_test_task_id") trackedTaskId = String(value); },
    removeItem: (key) => { if (key === "ah_onboarding_test_task_id") trackedTaskId = ""; },
  };
  t.after(() => {
    if (oldSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = oldSessionStorage;
  });
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const el = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };

  setState({
    state: {
      agents: [],
      devices: [],
      tasks: [],
      threads: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      playbooks: [],
    },
  });
  renderHomeView(el, async () => {});
  assert.ok(el.innerHTML.includes('id="home-onboarding"'));
  assert.ok(el.innerHTML.includes('data-onboarding="fresh"'));
  assert.match(el.innerHTML, /接入第一个助手或电脑/);
  assert.doesNotMatch(el.innerHTML, /id="home-onboarding-form"/);
  assert.ok(el.innerHTML.includes('id="home-onboarding-add"'));

  setState({
    state: {
      agents: [{ id: "muse", name: "Muse", role: "leader", enabled: true, online: true }],
      devices: [{ id: "mbp", name: "Mac", enabled: true, online: true }],
      tasks: [],
      threads: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      playbooks: [],
    },
  });
  renderHomeView(el, async () => {});
  assert.ok(el.innerHTML.includes('data-onboarding="ready"'), "已接入但尚无任务时，引导应高亮派任务");
  assert.match(el.innerHTML, /id="home-onboarding-form"/);
  assert.match(el.innerHTML, /发送一条测试任务/);

  setState({
    state: {
      agents: [{ id: "muse", name: "Muse", role: "leader", enabled: true, online: true }],
      devices: [{ id: "mbp", name: "Mac", enabled: true, online: true }],
      tasks: [
        {
          id: "tsk_first",
          receipt: { summary: "验证完成" },
          title: "第一条任务",
          state: "completed",
          to_agent_id: "muse",
          from_node: "owner",
          created_at: Date.now(),
          updated_at: Date.now(),
          completed_at: Date.now(),
        },
      ],
      threads: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      playbooks: [],
    },
  });
  trackedTaskId = "tsk_first";
  renderHomeView(el, async () => {});
  assert.ok(el.innerHTML.includes('data-onboarding="suggestions"'), "首次测试刚成功后在原引导区展示建议");
  assert.ok(el.innerHTML.includes("先调研再总结"), "只有 1 位可用助手时展示单助手示例");
  assert.ok(el.innerHTML.includes("data-suggestion-copy=") && el.innerHTML.includes("data-suggestion-prefill="));

  setState({
    state: {
      agents: [{ id: "muse", name: "Muse", role: "leader", enabled: true, online: true }],
      devices: [{ id: "mbp", name: "Mac", enabled: true, online: true }],
      tasks: [
        {
          id: "tsk_first",
          receipt: { summary: "验证完成" },
          title: "第一条任务",
          state: "completed",
          to_agent_id: "muse",
          from_node: "owner",
          created_at: Date.now(),
          updated_at: Date.now(),
          completed_at: Date.now(),
        },
        {
          id: "tsk_second",
          receipt: { summary: "完成" },
          title: "第二条任务",
          state: "completed",
          to_agent_id: "muse",
          from_node: "owner",
          created_at: Date.now(),
          updated_at: Date.now(),
          completed_at: Date.now(),
        },
        {
          id: "tsk_third",
          receipt: { summary: "完成" },
          title: "第三条任务",
          state: "completed",
          to_agent_id: "muse",
          from_node: "owner",
          created_at: Date.now(),
          updated_at: Date.now(),
          completed_at: Date.now(),
        },
      ],
      threads: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
    },
  });
  renderHomeView(el, async () => {});
  assert.equal(el.innerHTML.includes("home-onboarding"), false, "进入日常使用后不再展示新手引导或建议卡片");
  assert.doesNotMatch(el.innerHTML, /kpi-strip/);
});


test("Web Console: 概览/设备/派单/接入/定时表单按渲染结果验证钩子与分层", async (t) => {
  const oldSessionStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = { getItem: (key) => key === "ah_onboarding_test_task_id" ? "tsk_attach" : null };
  t.after(() => {
    if (oldSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = oldSessionStorage;
  });
  const { setState } = await import("../src/web/state.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const { renderThreadsView, extractSchedulePrefillFromThread } = await import("../src/web/views/threads.js");
  const { renderDispatchModal, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");
  const { renderAddModal, resetAddModalState, renderResultStep } = await import("../src/web/components/add-modal.js");
  const { renderAgentOnboardingSection } = await import("../src/web/components/onboarding-box.js");
  const { setLocale } = await import("../src/web/i18n.js");
  const { renderAttachmentsBar } = await import("../src/web/utils.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const { renderScheduleDrawer } = await import("../src/web/components/schedule-drawer.js");

  const now = Date.now();
  const agents = [
    { id: "muse", name: "Muse", role: "leader", kind: "agent", enabled: true, online: true, summary: "总管" },
    { id: "mac--grok", name: "Grok CLI", worker_key: "grok", role: "worker", kind: "device-worker", device_id: "mac", device_name: "MacBook", enabled: true, online: true },
  ];
  const devices = [{ id: "mac", name: "MacBook", enabled: true, online: true, platform: "darwin", max_concurrent: 4, active_count: 1 }];
  const tasks = [
    {
      id: "tsk_attach",
      context_id: "ctx_attach",
      title: "带附件的任务",
      state: "working",
      from_node: "muse",
      to_agent_id: "mac--grok",
      created_at: now,
      updated_at: now,
      attachments: [{ id: "aaaaaaaaaaaaaaaa", name: "notes.md", mime: "text/markdown", size: 12 }],
      attachment_count: 1,
    },
  ];

  setState({
    agentFilter: "all",
    agentSearch: "",
    state: {
      agents, devices, tasks,
      threads: [{ context_id: "ctx_attach", title: tasks[0].title, states: { working: 1 }, attachment_count: 1, agents: ["mac--grok"], updated_at: now }],
      pending_actions: [], pending_confirms: [], schedules: [], playbooks: [],
    },
  });
  const homeEl = mockContainer();
  renderHomeView(homeEl, async () => {});
  const homeIds = collectHtmlIds(homeEl.innerHTML);
  assert.equal(homeIds.has("home-add-btn"), false, "概览页不得再包含重复的接入按钮");
  assert.equal(homeIds.has("home-dispatch-btn"), false, "概览页不得再包含重复的派发按钮");
  assert.match(homeEl.innerHTML, /data-onboarding-phase="waiting_result"/);
  assert.equal(homeEl.innerHTML.includes("all-clear-bar"), false, "有任务时不得渲染占位大绿条");
  assert.equal(homeIds.has("home-throughput-details"), false, "近 24 小时折叠图已从概览页移除");
  assert.doesNotMatch(homeEl.innerHTML, /kpi-strip|home-anomaly-strip|home-goto-cloud|data-quick-playbook/);
  assert.match(homeEl.innerHTML, /带附件的任务/);
  assert.match(homeEl.innerHTML, /ctx_attach/);
  assert.doesNotMatch(homeEl.innerHTML, /近 24 小时|24h|台电脑在线/);

  const emptyHome = mockContainer();
  setState({ state: { agents: [], devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] } });
  renderHomeView(emptyHome, async () => {});
  assert.ok(emptyHome.innerHTML.includes('id="home-onboarding"'));
  assert.ok(emptyHome.innerHTML.includes('id="home-onboarding-add"'));
  assert.doesNotMatch(emptyHome.innerHTML, /id="home-onboarding-dispatch"/);
  assert.equal(emptyHome.innerHTML.includes("可用 Agent 能力总览"), false);
  assert.equal(emptyHome.innerHTML.includes("all-clear-bar"), false);

  setState({
    agentFilter: "all",
    agentSearch: "",
    state: { agents, devices, tasks, threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
  });
  const agentsEl = mockContainer();
  renderAgentsView(agentsEl, async () => {});
  const agentIds = collectHtmlIds(agentsEl.innerHTML);
  assert.equal(agentIds.has("agents-add-btn"), false, "Agent 页顶部不得重复接入按钮");
  assert.ok(agentIds.has("agent-search-input"));
  assert.ok(agentsEl.innerHTML.includes("device-node-card"));
  assert.ok(agentsEl.innerHTML.includes('data-toggle-device-collapse="mac"'));

  const attachBar = renderAttachmentsBar([{ id: "aaaaaaaaaaaaaaaa", name: "notes.md", mime: "text/markdown", size: 12 }]);
  assert.ok(attachBar.includes("attachment-chip") && attachBar.includes("data-preview-file="));

  resetDispatchModalState();
  const manyAgents = [
    ...agents,
    { id: "w2", name: "Worker 2", role: "worker", kind: "agent", enabled: true, online: true },
    { id: "w3", name: "Worker 3", role: "worker", kind: "agent", enabled: true, online: true },
    { id: "w4", name: "Worker 4", role: "worker", kind: "agent", enabled: true, online: true },
  ];
  setState({
    showDispatchModal: true,
    dispatchMode: "quick",
    dispatchPlaybookId: "",
    dispatchPreselect: [],
    state: { agents: manyAgents, devices, tasks, threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
  });
  const dispatchEl = mockContainer();
  renderDispatchModal(dispatchEl, async () => {});
  const dispatchIds = collectHtmlIds(dispatchEl.innerHTML);
  assert.ok(dispatchIds.has("dispatch-agent-search"));
  assert.ok(dispatchIds.has("dispatch-file-input"));
  assert.ok(dispatchIds.has("dispatch-dropzone"));
  assert.ok(dispatchEl.innerHTML.includes("dispatch-group") || dispatchEl.innerHTML.includes("data-dispatch-group"));

  const threadTask = {
    ...tasks[0],
    id: "tsk_ask",
    context_id: "ctx1",
    state: "input-required",
    messages: [{ kind: "question", body: "还需要哪份材料？", attachments: [{ id: "aaaaaaaaaaaaaaaa", name: "notes.md", mime: "text/markdown", size: 12 }] }],
    attachments: [{ id: "aaaaaaaaaaaaaaaa", name: "notes.md", mime: "text/markdown", size: 12 }],
    attachment_count: 1,
  };
  setState({
    showDispatchModal: false,
    threadFilter: "all",
    threadSearch: "",
    threadPage: 1,
    selectedThreadId: "ctx1",
    selectedThreadDetail: { context_id: "ctx1", title: "带附件的任务", from_node: "muse", agents: ["mac--grok"], tasks: [threadTask] },
    state: {
      agents,
      devices,
      tasks: [threadTask],
      threads: [{ context_id: "ctx1", title: "带附件的任务", tasks: [threadTask] }],
      pending_actions: [],
      pending_confirms: [],
      schedules: [],
      playbooks: [],
    },
  });
  const threadListEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  renderThreadsView(threadsEl, async () => {});
  assert.ok(threadsEl.innerHTML.includes('data-reply-file-input="tsk_ask"'), "待回复任务应提供附件上传入口");
  assert.ok(threadsEl.innerHTML.includes("attachment-chip") && threadsEl.innerHTML.includes("notes.md"), "任务详情应渲染附件条");

  resetAddModalState("agent");
  setState({ showAddModal: "agent", templates: [], state: { agents, devices, tasks: [], playbooks: [] } });
  const addEl = mockContainer();
  renderAddModal(addEl, async () => {});
  const details = sliceBetween(addEl.innerHTML, "高级连接设置（已按模板自动填好）", "</details>");
  assert.ok(details, "添加 Agent 表单应将底层连接参数收入高级折叠块");
  assert.ok(/<select[^>]*name="role"/.test(details), "角色选择应位于高级连接设置折叠块内");
  assert.ok(/<select[^>]*name="transport"/.test(details), "传输方式应位于高级连接设置折叠块内");
  assert.ok(details.includes('id="agent-webhook-fields"'), "Webhook 字段应位于高级连接设置折叠块内");
  assert.ok(/<input[^>]*name="name"/.test(addEl.innerHTML), "默认视图仍应保留名称字段");
  assert.ok(/<textarea[^>]*name="summary"/.test(addEl.innerHTML), "默认视图仍应保留用途描述");

  const joinHtml = renderResultStep({
    kind: "device",
    title: "电脑已创建",
    copyText: "ah join http://127.0.0.1:8787 --device office",
    copyLabel: "复制命令",
    joinCommands: {
      unix: "curl -fsSL install.sh | sh",
      windows: "irm install.ps1 | iex",
      cli: "ah join http://127.0.0.1:8787 --device office",
    },
  });
  assert.ok(joinHtml.includes('data-join-plat="unix"'));
  assert.ok(joinHtml.includes('data-join-plat="windows"') && joinHtml.includes("Windows PowerShell"));

  setLocale("zh-CN", { persist: false, notify: false });
  const doubaoPendingHtml = renderResultStep({
    kind: "agent",
    title: "助手「豆包」已添加",
    copyText: "curl 接入说明",
    platform: "doubao",
    connectMode: "http",
    mcpOnboarding: null,
    webhookPending: true,
  });
  assert.ok(doubaoPendingHtml.includes("飞书多维表格"));
  assert.ok(doubaoPendingHtml.includes("尚未接通飞书群即时唤醒"));
  assert.doesNotMatch(doubaoPendingHtml, /兜底|60 分钟/);
  assert.equal(doubaoPendingHtml.includes("POST to / key"), false);
  const grokPendingHtml = renderResultStep({
    kind: "agent",
    title: "助手「Grok Bot」已添加",
    copyText: "MCP 激活说明",
    platform: "grok-bot",
    connectMode: "mcp",
    mcpOnboarding: { mcp_url: "https://hub.example.test/api/v1/mcp", mcp_prompt: "MCP 激活说明", connect_mode: "mcp" },
    webhookPending: true,
  });
  assert.ok(grokPendingHtml.includes("POST to / key"));

  // 单轨引导 UI：彻底移除双轨切换条与 5 个手动配置 Tab，MCP 统一 OAuth 2.1 干净地址 + 激活提示词，Worker 不展示 data-claude-mcp-warning
  const oauthWorkerOnboarding = renderAgentOnboardingSection({
    promptText: "MCP 激活说明",
    mcpOnboarding: {
      mcp_url: "https://hub.example.test/api/v1/mcp",
      mcp_prompt: "MCP 激活说明",
      connect_mode: "mcp",
    },
    connectMode: "mcp",
    role: "worker",
  });
  assert.equal(oauthWorkerOnboarding.includes("data-onboarding-connect="), false, "单轨 UI 不得再渲染协议切换按钮");
  assert.equal(oauthWorkerOnboarding.includes("data-onboarding-mcp-tab="), false, "不再渲染 5 个手动配置 Tab");
  assert.ok(oauthWorkerOnboarding.includes("data-onboarding-copy-mcp-url"));
  assert.ok(oauthWorkerOnboarding.includes("https://hub.example.test/api/v1/mcp"));
  assert.equal(oauthWorkerOnboarding.includes("?token="), false);
  assert.equal(oauthWorkerOnboarding.includes("data-claude-mcp-warning"), false, "Worker 不得展示 Leader 控制端提示");

  const leaderOnboarding = renderAgentOnboardingSection({
    promptText: "AutoClaw 激活说明",
    mcpOnboarding: {
      mcp_url: "https://hub.example.test/api/v1/mcp",
      mcp_prompt: "AutoClaw 激活说明",
      connect_mode: "mcp",
    },
    connectMode: "mcp",
    role: "leader",
  });
  assert.ok(leaderOnboarding.includes("data-claude-mcp-warning"), "Leader 应展示控制端提醒");

  const httpSingleOnboarding = renderAgentOnboardingSection({
    promptText: "HTTP 接入说明",
    mcpOnboarding: null,
    connectMode: "http",
    platform: "doubao",
    role: "worker",
  });
  assert.equal(httpSingleOnboarding.includes("data-onboarding-connect="), false);
  assert.equal(httpSingleOnboarding.includes("data-onboarding-copy-mcp"), false);
  assert.equal(httpSingleOnboarding.includes("data-claude-mcp-warning"), false);
  assert.ok(httpSingleOnboarding.includes("把下面整段提示词发给目标助手即可完成接入："));
  assert.ok(httpSingleOnboarding.includes("HTTP 接入说明"));

  resetScheduleModalState("hub");
  setState({
    scheduleFilter: "all",
    scheduleSearch: "",
    showScheduleModal: "hub",
    scheduleModalPrefill: null,
    selectedScheduleKey: null,
    state: {
      agents,
      devices,
      tasks: [],
      pending_actions: [],
      pending_confirms: [],
      schedules: [
        {
          id: "edge-cron-1",
          agent_id: "grok",
          name: "外部巡检",
          driver: "edge",
          cron_expr: "0 8 * * *",
          interval_min: 1440,
          timezone: "Asia/Shanghai",
          triggerable: false,
          enabled: true,
          health: "healthy",
          recent_runs: [],
        },
      ],
      playbooks: [],
    },
  });
  const schModalEl = mockContainer();
  renderScheduleModal(schModalEl, async () => {});
  const adv = sliceBetween(schModalEl.innerHTML, 'data-sch-adv-section="runtime"', "</details>");
  assert.ok(adv, "新建中台定时弹窗应包含高级选项折叠块");
  assert.ok(/name="timezone"/.test(adv) && /name="timeout_sec"/.test(adv));
  assert.equal(/name="thinking_level"/.test(adv), false, "方案 B: 高级选项不再渲染全局 thinking_level");
  assert.equal(/name="misfire_policy"|name="overlap_policy"|name="context_mode"/.test(adv), false, "精简版高级选项不得暴露工程开关");
  assert.ok(schModalEl.innerHTML.includes("data-sch-preview-text"), "应渲染实时下次触发预览");

  setState({ showScheduleModal: null, selectedScheduleKey: "grok:::edge-cron-1", scheduleDrawerTab: "edit" });
  const schDrawerEl = mockContainer();
  renderScheduleDrawer(schDrawerEl, async () => {});
  assert.ok(/name="triggerable"/.test(schDrawerEl.innerHTML), "外部打卡抽屉应保留手动触发开关");
  assert.ok(schDrawerEl.innerHTML.includes('id="edge-readonly-period"'), "外部打卡抽屉排期应只读展示");

  const schListEl = mockContainer();
  renderSchedulesView(schListEl, async () => {});
  assert.ok(schListEl.innerHTML.includes('id="btn-open-hub-modal"'));
  assert.ok(schListEl.innerHTML.includes('id="btn-open-edge-modal"'));

  // 首页摘要不泄露内部 ID，自动化页按名称显示，线程详情保留创建入口。
  const hubHomeEl = mockContainer();
  setState({
    state: {
      agents,
      devices,
      tasks: [],
      pending_actions: [],
      pending_confirms: [],
      playbooks: [],
      schedules: [
        {
          id: "hub-daily-joint",
          agent_id: "__hub__",
          agent_name: "Muse、Grok CLI",
          resolved_targets: ["muse", "mac--grok"],
          name: "跨端联合日报",
          driver: "hub",
          cron_expr: "30 8 * * *",
          enabled: true,
          health: "healthy",
          recent_runs: [],
        },
      ],
    },
  });
  renderHomeView(hubHomeEl, async () => {});
  assert.match(hubHomeEl.innerHTML, /自动化/);
  assert.doesNotMatch(hubHomeEl.innerHTML, /__hub__/);
  const hubListEl = mockContainer();
  renderSchedulesView(hubListEl, async () => {});
  assert.match(hubListEl.innerHTML, /跨端联合日报/);

  const sampleThread = {
    context_id: "ctx_tpl_test",
    title: "每日调研汇报",
    from_node: "owner",
    agents: ["muse", "mac--grok"],
    tasks: [
      { id: "t1", context_id: "ctx_tpl_test", to_agent_id: "muse", title: "调研", input_text: "调研 AI 新闻", state: "completed", created_at: 1000, messages: [] },
      { id: "t2", context_id: "ctx_tpl_test", to_agent_id: "mac--grok", title: "汇总", input_text: "汇总", state: "completed", created_at: 10000, messages: [] },
    ],
    workflow_run: {
      id: "wf_1",
      playbook_id: "research-synth",
      title: "每日调研汇报",
      goal_text: "整理今日行业动态",
      steps: [
        { key: "gather", agents: ["mac--grok"] },
        { key: "synthesize", agents: ["muse"] },
      ],
    },
  };
  setState({
    selectedThreadId: "ctx_tpl_test",
    selectedThreadDetail: sampleThread,
    state: {
      agents,
      devices,
      tasks: sampleThread.tasks,
      threads: [{ context_id: "ctx_tpl_test", title: "每日调研汇报", from_node: "owner", agents: ["muse", "mac--grok"], states: { completed: 2 }, task_count: 2, pending_action_count: 0, updated_at: 2000 }],
      pending_actions: [],
      pending_confirms: [],
      schedules: [],
      playbooks: [{ id: "research-synth", name: "深度调研与汇总", steps: [{ key: "gather" }, { key: "synthesize" }] }],
    },
  });
  const thEl = {
    innerHTML: "",
    querySelector: (sel) => (sel === "#thread-list" || sel === "#thread-pager" ? { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} } : null),
    querySelectorAll: () => [],
  };
  renderThreadsView(thEl, async () => {});
  assert.ok(thEl.innerHTML.includes('id="thread-make-schedule-btn"'), "线程详情头部应展示「设为定时」按钮");
  const prefillPb = extractSchedulePrefillFromThread(sampleThread);
  assert.equal(prefillPb.mode, undefined);
  assert.equal(prefillPb.playbook_id, undefined);
  assert.equal(prefillPb.steps.length, 2);
  assert.deepEqual(prefillPb.steps[0].agents, ["mac--grok"]);
  assert.deepEqual(prefillPb.steps[1].agents, ["muse"]);
  assert.equal(prefillPb.input_text, "整理今日行业动态");
  const prefillWithSummarize = extractSchedulePrefillFromThread({
    ...sampleThread,
    workflow_run: {
      ...sampleThread.workflow_run,
      steps: [
        { key: "step_1", name: "抓取新闻", agents: ["mac--grok"], instruction: "抓取今日新闻" },
        { key: "summarize", name: "收尾汇总", agents: ["muse"], instruction: "汇总发我" },
      ],
    },
  });
  assert.equal(prefillWithSummarize.steps.length, 1);
  assert.equal(prefillWithSummarize.summarize_by, "muse");
  assert.equal(prefillWithSummarize.summarize_prompt, "汇总发我");
  const prefillDirect = extractSchedulePrefillFromThread({ ...sampleThread, workflow_run: null });
  assert.equal(prefillDirect.mode, undefined);
  assert.equal(prefillDirect.steps.length, 1);
  assert.deepEqual(prefillDirect.steps[0].agents, ["muse"]);
  assert.equal(prefillDirect.input_text, "调研 AI 新闻");
});

test("Web Console OAuth & Controller UI: 控制端可读名称、Agent OAuth 授权管理、设置抽屉 OAuth 徽章与干净 MCP 地址", async () => {
  const { api } = await import("../src/web/api.js");
  const { setState, store } = await import("../src/web/state.js");
  const { actorDisplayName, buildControllerMap } = await import("../src/web/utils.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");
  const { renderSettingsDrawer, resetSettingsCache } = await import("../src/web/components/settings-drawer.js");
  const { renderAgentOnboardingSection, bindAgentOnboardingEvents } = await import("../src/web/components/onboarding-box.js");

  const now = Date.now();

  // 1) actorDisplayName + buildControllerMap 在 utils / home / threads（详情与搜索）显示控制端可读名称
  const agents = [{ id: "w1", name: "编码助手", kind: "agent", role: "worker", enabled: true, online: true }];
  const controllers = [
    { id: "ctl_cursor_1", name: "我的 Cursor", revoked: false },
    { id: "ctl_claude_2", name: "书房的 Claude Code", revoked: false },
  ];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const controllerMap = buildControllerMap({ controllers });
  assert.equal(actorDisplayName("ctl_cursor_1", agentMap, controllerMap), "我的 Cursor");
  assert.equal(actorDisplayName("ctl_unknown", agentMap, controllerMap), "ctl_unknown");
  assert.equal(actorDisplayName("ctl_cursor_1", agentMap), "ctl_cursor_1", "兼容旧版 2 参数调用");

  setState({
    threadFilter: "all",
    threadSearch: "Cursor",
    threadPage: 1,
    selectedThreadId: "ctx_ctl_1",
    selectedThreadDetail: {
      context_id: "ctx_ctl_1",
      title: "检查线上日志",
      from_node: "ctl_cursor_1",
      agents: ["w1"],
      updated_at: now,
      tasks: [
        {
          id: "tsk_ctl_1",
          context_id: "ctx_ctl_1",
          from_node: "ctl_cursor_1",
          to_agent_id: "w1",
          title: "检查线上日志",
          state: "working",
          messages: [
            { id: "m_ctl_1", from_node: "ctl_cursor_1", kind: "dispatch", body: "请检查日志", created_at: now - 1000 },
          ],
          attachments: [],
        },
      ],
    },
    state: {
      hub_url: "https://hub.example.test",
      auth_required: true,
      agents,
      devices: [],
      controllers,
      pending_actions: [],
      pending_confirms: [],
      schedules: [],
      playbooks: [],
      tasks: [
        {
          id: "tsk_ctl_1",
          context_id: "ctx_ctl_1",
          from_node: "ctl_cursor_1",
          to_agent_id: "w1",
          title: "检查线上日志",
          state: "working",
          created_at: now - 2000,
          updated_at: now,
        },
      ],
      threads: [
        {
          context_id: "ctx_ctl_1",
          title: "检查线上日志",
          from_node: "ctl_cursor_1",
          agents: ["w1"],
          states: { working: 1 },
          task_count: 1,
          pending_action_count: 0,
          updated_at: now,
        },
        {
          context_id: "ctx_ctl_2",
          title: "整理周报",
          from_node: "ctl_claude_2",
          agents: ["w1"],
          states: { completed: 1 },
          task_count: 1,
          pending_action_count: 0,
          updated_at: now - 5000,
        },
      ],
    },
  });

  const homeEl = mockContainer();
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes("我的 Cursor"), "首页任务动态应显示控制端可读名称");
  assert.ok(!homeEl.innerHTML.includes("ctl_cursor_1"), "首页任务动态不应裸露 ctl_ ID");

  const { resetThreadsViewState } = await import("../src/web/views/threads.js");
  const origListThreads = api.listThreads;
  resetThreadsViewState();
  store.threadSearch = "Cursor";
  api.listThreads = async () => ({
    ok: true,
    threads: store.state.threads,
    next_cursor: null,
    has_more: false,
  });
  const threadListEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
  const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const threadsEl = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return threadListEl;
      if (sel === "#thread-pager") return threadPagerEl;
      return null;
    },
    querySelectorAll: () => [],
  };
  try {
    renderThreadsView(threadsEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    renderThreadsView(threadsEl, async () => {});
    assert.ok(threadsEl.innerHTML.includes("发起人：我的 Cursor"), "线程详情发起人应显示控制端可读名称");
    assert.ok(!threadsEl.innerHTML.includes("ctl_cursor_1"), "线程详情不应裸露发起人 ctl_ ID");
    const ctlSidebarHtml = sliceBetween(threadsEl.innerHTML, "<aside", "</aside>");
    assert.ok(ctlSidebarHtml.includes("ctx_ctl_1"), "搜索 Cursor 应匹配到对应控制端发起的线程");
    assert.ok(!ctlSidebarHtml.includes("ctx_ctl_2"), "搜索 Cursor 不应命中其他控制端线程");
  } finally {
    api.listThreads = origListThreads;
    resetThreadsViewState();
  }

  // 2) renderAgentDrawer：独立 Agent 展示 OAuth 授权连接并可一键断开，device-worker 不展示
  const origDoc = globalThis.document;
  const origConfirm = globalThis.confirm;
  const origRevokeGrant = api.revokeAgentOAuthGrant;
  const origGetSettings = api.getSettings;
  const origListControllers = api.listControllers;
  const origRevokeController = api.revokeController;

  try {
    globalThis.document = { getElementById: () => null };

    const makeInteractiveRoot = () => {
      let html = "";
      const listeners = new Map();
      const registerBtn = (key) => {
        const el = {
          getAttribute: (attr) => {
            if (attr === "data-revoke-agent-oauth") return key;
            return "";
          },
          addEventListener(type, fn) {
            if (type === "click") listeners.set(key, fn);
          },
        };
        return el;
      };
      return {
        get innerHTML() { return html; },
        set innerHTML(v) {
          html = String(v ?? "");
          listeners.clear();
        },
        querySelector: () => null,
        querySelectorAll(sel) {
          if (sel === "[data-revoke-agent-oauth]") {
            return [...html.matchAll(/data-revoke-agent-oauth="([^"]+)"/g)].map((m) => registerBtn(m[1]));
          }
          return [];
        },
        async clickRevokeGrant(grantId) {
          const fn = listeners.get(grantId);
          assert.ok(fn, `应绑定 data-revoke-agent-oauth="${grantId}" 点击事件`);
          await fn();
        },
      };
    };

    const standaloneAgent = {
      id: "ag_cloud_1",
      name: "云端写作助手",
      kind: "cloud",
      platform: "generic",
      role: "worker",
      transport: "poll",
      enabled: true,
      online: true,
      token_prefix: "ah_ag_1234",
      oauth_grants: [
        { id: "gr_1", client_id: "cli_cursor", client_name: "Cursor MCP", created_at: now - 60_000, last_used_at: now - 5000 },
      ],
    };
    const httpAgent = {
      id: "ag_workbuddy_1",
      name: "WorkBuddy 助手",
      kind: "cloud",
      platform: "workbuddy",
      role: "worker",
      transport: "poll",
      enabled: true,
      online: true,
      token_prefix: "ah_ag_5678",
      oauth_grants: [],
    };
    const workerAgent = {
      id: "mac--claude",
      name: "Claude Code",
      kind: "device-worker",
      device_id: "mac",
      role: "worker",
      enabled: true,
      online: true,
      oauth_grants: [{ id: "gr_ignored", client_name: "ShouldNotShow", created_at: now }],
    };

    setState({
      selectedAgentId: standaloneAgent.id,
      templates: [
        { id: "generic", connect_mode: "mcp" },
        { id: "workbuddy", connect_mode: "http" },
      ],
      state: { ...store.state, agents: [standaloneAgent, httpAgent, workerAgent] },
    });

    const revokeCalls = [];
    let refreshCalls = 0;
    api.revokeAgentOAuthGrant = async (agentId, grantId) => {
      revokeCalls.push({ agentId, grantId });
      return { ok: true };
    };
    const drawerRoot = makeInteractiveRoot();
    renderAgentDrawer(drawerRoot, async () => {
      refreshCalls += 1;
    });
    assert.ok(drawerRoot.innerHTML.includes("已授权的 MCP 连接"));
    assert.ok(drawerRoot.innerHTML.includes("Cursor MCP"));
    assert.ok(drawerRoot.innerHTML.includes('data-revoke-agent-oauth="gr_1"'));
    assert.ok(drawerRoot.innerHTML.includes("断开连接"));

    await drawerRoot.clickRevokeGrant("gr_1");
    assert.deepEqual(revokeCalls, [{ agentId: "ag_cloud_1", grantId: "gr_1" }]);
    assert.equal(refreshCalls, 1);

    // MCP 模板无活跃授权时展示轻提示；纯 HTTP 模板且无 OAuth 记录时隐藏整个空 OAuth 区块
    setState({
      selectedAgentId: standaloneAgent.id,
      state: { ...store.state, agents: [{ ...standaloneAgent, oauth_grants: [] }, httpAgent, workerAgent] },
    });
    renderAgentDrawer(drawerRoot, async () => {});
    assert.ok(drawerRoot.innerHTML.includes("暂无通过 OAuth 授权的连接"));
    assert.equal(drawerRoot.innerHTML.includes("data-revoke-agent-oauth"), false);

    setState({ selectedAgentId: httpAgent.id });
    renderAgentDrawer(drawerRoot, async () => {});
    assert.equal(drawerRoot.innerHTML.includes("已授权的 MCP 连接"), false, "纯 HTTP 模板无 OAuth 授权时应隐藏空 OAuth 区块");
    assert.equal(drawerRoot.innerHTML.includes("暂无通过 OAuth 授权的连接"), false);

    // device-worker 不展示 OAuth 区块
    setState({ selectedAgentId: workerAgent.id });
    renderAgentDrawer(drawerRoot, async () => {});
    assert.equal(drawerRoot.innerHTML.includes("已授权的 MCP 连接"), false);
    assert.equal(drawerRoot.innerHTML.includes("data-revoke-agent-oauth"), false);

    // 3) renderSettingsDrawer：极简 MCP 接入卡片、会话与凭证合并排序、旧 Token/直连/已撤销过滤、撤销交互与免密提示
    resetSettingsCache();
    api.getSettings = async () => ({
      hub_url: "https://hub.example.test",
      public_key: "ed25519_pub",
      notifier: {},
      approval: {},
      feishu_app: {},
    });
    api.listControllers = async () => ({
      mcp_url: "https://hub.example.test/api/v1/mcp",
      convertible_leaders: [{ id: "old_l", name: "旧总管", platform: "generic" }],
      sessions: [
        {
          controller_id: "ctl_oauth_1",
          name: "我的 Grok",
          client_label: "Grok Desktop",
          transport: "http",
          last_active_at: now - 5_000,
        },
        {
          controller_id: "local_stdio_1",
          name: "本机 Claude Code",
          client_label: "Claude Code CLI",
          transport: "stdio",
          last_active_at: now - 10_000,
        },
      ],
      credentials: [
        {
          id: "ctl_oauth_1",
          name: "我的 Grok",
          via_oauth: true,
          has_token: false,
          token_prefix: "",
          revoked: false,
          created_at: now - 30_000,
        },
        {
          id: "ctl_manual_1",
          name: "书房的 Claude Code",
          via_oauth: false,
          has_token: true,
          token_prefix: "ah_ctl_9999...",
          revoked: false,
          created_at: now - 40_000,
        },
        {
          id: "ctl_oauth_2",
          name: "闲置 Cursor",
          via_oauth: true,
          has_token: false,
          token_prefix: "",
          revoked: false,
          created_at: now - 60_000,
        },
        {
          id: "ctl_revoked_1",
          name: "已吊销工具",
          via_oauth: true,
          has_token: false,
          token_prefix: "",
          revoked: true,
          created_at: now - 90_000,
        },
      ],
    });

    const makeSettingsRoot = () => {
      let html = "";
      const revokeListeners = new Map();
      return {
        get innerHTML() { return html; },
        set innerHTML(v) {
          html = String(v ?? "");
          revokeListeners.clear();
        },
        querySelector() { return null; },
        querySelectorAll(sel) {
          if (sel === "[data-revoke-controller]") {
            return [...html.matchAll(/data-revoke-controller="([^"]+)"\s+data-revoke-name="([^"]*)"/g)].map((m) => ({
              getAttribute: (attr) => (attr === "data-revoke-controller" ? m[1] : attr === "data-revoke-name" ? m[2] : ""),
              addEventListener: (type, fn) => {
                if (type === "click") revokeListeners.set(m[1], fn);
              },
            }));
          }
          return [];
        },
        async clickRevoke(id) {
          const fn = revokeListeners.get(id);
          assert.ok(fn, `应绑定 data-revoke-controller="${id}" 点击事件`);
          await fn();
        },
      };
    };

    setState({
      showSettingsDrawer: true,
      state: { ...store.state, auth_required: true, hub_url: "https://hub.example.test" },
    });
    const settingsRoot = makeSettingsRoot();
    renderSettingsDrawer(settingsRoot);
    await new Promise((r) => setTimeout(r, 15));

    const settingsHtml = settingsRoot.innerHTML;
    assert.ok(settingsHtml.includes("MCP 接入"));
    assert.ok(settingsHtml.includes('<span class="pill pill-primary">OAuth 授权</span>'));
    assert.ok(settingsHtml.includes('id="btn-copy-mcp-url"'));
    assert.ok(settingsHtml.includes("https://hub.example.test/api/v1/mcp"));
    assert.equal(settingsHtml.includes("?token="), false, "MCP 地址不得拼接 ?token=");
    // 彻底移除旧签发表单、轮换按钮、旧总管迁移卡与工程术语
    assert.equal(settingsHtml.includes("controller-issue-form"), false);
    assert.equal(settingsHtml.includes("data-rotate-controller"), false);
    assert.equal(settingsHtml.includes("data-convert-leader"), false);
    assert.equal(settingsHtml.includes("发现可迁移的旧总管账号"), false);
    for (const banned of ["允许外部助手指挥中台", "控制端", "控制出口凭证", "已签发凭证", "已读水位"]) {
      assert.equal(settingsHtml.includes(banned), false, `页面不应再出现工程术语「${banned}」`);
    }

    const clientSection = settingsHtml.slice(settingsHtml.indexOf("已授权的客户端"));
    assert.ok(clientSection.includes('<span class="pill pill-success">2 活跃</span>'));
    assert.equal(clientSection.includes("已吊销工具"), false, "已撤销凭证应被过滤隐藏");

    const clientRows = [...clientSection.matchAll(/<li class="mcp-ctl-row">[\s\S]*?<\/li>/g)].map((m) => m[0]);
    const findRow = (name) => clientRows.find((row) => row.includes(name)) || "";
    const grokItem = findRow("我的 Grok");
    const localItem = findRow("本机 Claude Code");
    const manualItem = findRow("书房的 Claude Code");
    const idleOAuthItem = findRow("闲置 Cursor");

    assert.ok(grokItem.includes("dot-online"));
    assert.ok(grokItem.includes('<span class="pill pill-success">使用中</span>'));
    assert.ok(grokItem.includes("Grok Desktop"));
    assert.ok(grokItem.includes('data-revoke-controller="ctl_oauth_1"'));

    assert.ok(localItem.includes("dot-online"));
    assert.ok(localItem.includes('<span class="pill pill-success">使用中</span>'));
    assert.ok(localItem.includes("Claude Code CLI"));
    assert.equal(localItem.includes("data-revoke-controller"), false, "游离本机会话不渲染撤销按钮");

    // 有效授权即便不在 3 分钟活跃租约内也常亮绿灯，实时活跃由「使用中」徽标区分
    assert.ok(manualItem.includes("dot-online"));
    assert.equal(manualItem.includes("使用中"), false);
    assert.ok(manualItem.includes('data-revoke-controller="ctl_manual_1"'));

    assert.ok(idleOAuthItem.includes("dot-online"));
    assert.equal(idleOAuthItem.includes("使用中"), false);
    assert.ok(idleOAuthItem.includes("授权于"));
    assert.ok(idleOAuthItem.includes('data-revoke-controller="ctl_oauth_2"'));

    // 排序：活跃项在前（按 last_active_at 倒序），非活跃在后（按 created_at 倒序）
    assert.ok(clientSection.indexOf("我的 Grok") < clientSection.indexOf("本机 Claude Code"));
    assert.ok(clientSection.indexOf("本机 Claude Code") < clientSection.indexOf("书房的 Claude Code"));
    assert.ok(clientSection.indexOf("书房的 Claude Code") < clientSection.indexOf("闲置 Cursor"));

    // 撤销交互：cancel confirm 时不调用；确认后调用并刷新
    const revokedCtlIds = [];
    api.revokeController = async (id) => {
      revokedCtlIds.push(id);
      return { ok: true };
    };
    globalThis.confirm = () => false;
    await settingsRoot.clickRevoke("ctl_manual_1");
    assert.deepEqual(revokedCtlIds, []);

    delete globalThis.confirm;
    await settingsRoot.clickRevoke("ctl_manual_1");
    assert.deepEqual(revokedCtlIds, ["ctl_manual_1"]);

    // 空态验证
    resetSettingsCache();
    api.listControllers = async () => ({
      mcp_url: "https://hub.example.test/api/v1/mcp",
      sessions: [],
      credentials: [],
    });
    renderSettingsDrawer(settingsRoot);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(settingsRoot.innerHTML.includes("mcp-empty-box"));
    assert.ok(settingsRoot.innerHTML.includes("还没有已授权的客户端。复制上方地址到 Claude、Cursor 等客户端完成授权后会出现在这里。"));
    assert.equal(settingsRoot.innerHTML.includes("本机免密"), false);
    assert.equal(settingsRoot.innerHTML.includes("旧 Token"), false);
    assert.equal(settingsRoot.innerHTML.includes("public_key"), false);
  } finally {
    setState({ showSettingsDrawer: false, selectedAgentId: null, threadSearch: "", templates: [] });
    resetSettingsCache();
    globalThis.document = origDoc;
    globalThis.confirm = origConfirm;
    api.revokeAgentOAuthGrant = origRevokeGrant;
    api.getSettings = origGetSettings;
    api.listControllers = origListControllers;
    api.revokeController = origRevokeController;
  }

  // 4) renderAgentOnboardingSection：MCP 模式下仅展示无密钥干净 mcp_url 与激活提示词
  const cleanMcpOnboarding = {
    mcp_url: "https://hub.example.test/api/v1/mcp",
    mcp_prompt: "MCP 激活说明",
    connect_mode: "mcp",
  };
  const mcpHtml = renderAgentOnboardingSection({
    promptText: "HTTP 接入说明",
    mcpOnboarding: cleanMcpOnboarding,
    connectMode: "mcp",
    role: "worker",
  });
  assert.ok(mcpHtml.includes('data-onboarding-copy-mcp-url'), "MCP 模式下应渲染复制干净地址按钮");
  assert.ok(mcpHtml.includes("https://hub.example.test/api/v1/mcp"), "OAuth 引导区块应展示干净 MCP 地址");
  assert.equal(mcpHtml.includes("?token="), false, "OAuth 引导区块不得携带 ?token= 密钥");

  // 验证点击绑定也不报错
  const bound = bindAgentOnboardingEvents(
    {
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    {
      promptText: "HTTP 接入说明",
      mcpOnboarding: cleanMcpOnboarding,
      connectMode: "mcp",
    }
  );
  assert.equal(bound.activePrompt, "MCP 激活说明");
});

test("Agents REST API 单轨契约：MCP 模板返回 mcp_onboarding，HTTP 模板 mcp_onboarding 固定为 null", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-agent-single-track-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "single_track_owner" },
    withDeviceDaemon: false,
  });
  try {
    const authHeaders = {
      Authorization: "Bearer single_track_owner",
      "Content-Type": "application/json",
    };

    // 1) MCP 模板 (grok-bot)：create 不签发静态 Token（token: null）并返回 connect_mode=mcp 与脱敏激活提示词；rotate-token 返回 400 oauth_only_agent
    const createMcpResp = await fetch(`${rt.url}/api/v1/agents`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "grok-1", platform: "grok-bot", name: "Grok 1" }),
    });
    const createMcp = await createMcpResp.json();
    assert.equal(createMcpResp.status, 201);
    assert.equal(createMcp.token, null);
    assert.equal(createMcp.connect_mode, "mcp");
    assert.ok(createMcp.mcp_onboarding);
    assert.equal(createMcp.onboarding_prompt, createMcp.mcp_onboarding.mcp_prompt);

    const getMcpResp = await fetch(`${rt.url}/api/v1/agents/grok-1/onboarding`, { headers: authHeaders });
    const getMcp = await getMcpResp.json();
    assert.equal(getMcp.connect_mode, "mcp");
    assert.ok(getMcp.mcp_onboarding);
    assert.equal(getMcp.onboarding_prompt, getMcp.mcp_onboarding.mcp_prompt);

    const rotMcpResp = await fetch(`${rt.url}/api/v1/agents/grok-1/rotate-token`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    const rotMcp = await rotMcpResp.json();
    assert.equal(rotMcpResp.status, 400);
    assert.equal(rotMcp.error, "oauth_only_agent");

    // 2) HTTP 模板 (workbuddy)：create / onboarding / rotate-token 全部返回 connect_mode=http 且 mcp_onboarding=null
    const createHttpResp = await fetch(`${rt.url}/api/v1/agents`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "workbuddy-1", platform: "workbuddy", name: "WorkBuddy 1" }),
    });
    const createHttp = await createHttpResp.json();
    assert.equal(createHttpResp.status, 201);
    assert.equal(createHttp.connect_mode, "http");
    assert.equal(createHttp.mcp_onboarding, null);
    assert.ok(createHttp.onboarding_prompt.includes(createHttp.token));

    const getHttpResp = await fetch(`${rt.url}/api/v1/agents/workbuddy-1/onboarding`, { headers: authHeaders });
    const getHttp = await getHttpResp.json();
    assert.equal(getHttp.connect_mode, "http");
    assert.equal(getHttp.mcp_onboarding, null);

    const rotHttpResp = await fetch(`${rt.url}/api/v1/agents/workbuddy-1/rotate-token`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    const rotHttp = await rotHttpResp.json();
    assert.equal(rotHttp.connect_mode, "http");
    assert.equal(rotHttp.mcp_onboarding, null);
    assert.ok(rotHttp.onboarding_prompt.includes(rotHttp.token));

    // 3) 历史老平台 ID（如 generic-poll）的存量 Agent 查 onboarding 仍安全走 HTTP 单轨，不会静默翻成 MCP
    rt.store.createAgent({
      id: "legacy-poll-1",
      name: "Legacy Poll Agent",
      role: "worker",
      platform: "generic-poll",
      transport: "poll",
      poll_interval_min: 5,
      issueToken: true,
    });
    const legacyOnbResp = await fetch(`${rt.url}/api/v1/agents/legacy-poll-1/onboarding`, { headers: authHeaders });
    const legacyOnb = await legacyOnbResp.json();
    assert.equal(legacyOnbResp.status, 200);
    assert.equal(legacyOnb.connect_mode, "http");
    assert.equal(legacyOnb.mcp_onboarding, null);
    assert.ok(legacyOnb.onboarding_prompt.includes("/api/v1/agents/legacy-poll-1/check"));

    // 4) Grok Bot 表单不强制 webhook_url 必填，默认 generic 折叠高级设置
    const { renderAddModal, resetAddModalState } = await import("../src/web/components/add-modal.js");
    const { setState } = await import("../src/web/state.js");
    resetAddModalState("agent");
    setState({
      showAddModal: "agent",
      templates: DEFAULT_AGENT_TEMPLATES,
    });
    const formRoot = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderAddModal(formRoot, async () => {});
    assert.equal(formRoot.innerHTML.includes('<details class="adv-details" open>'), false, "默认 generic MCP 模板不应强制展开高级设置");
    assert.equal(/name="webhook_url"[^>]*\brequired\b/.test(formRoot.innerHTML), false, "Webhook URL 不应设为必填，避免 Grok Bot 先后顺序死锁");
    assert.ok(formRoot.innerHTML.includes('value="grok-build"'), "添加助手表单应列出 grok-build 模板");

    // 5) 切换 grok-build 时（中英文）：自动填好名称/占位提示/Authorization 访问密钥标签并允许先留空后补填；图标映射为 grok
    const { resolveAgentBrand } = await import("../src/web/icons.js");
    const { setLocale } = await import("../src/web/i18n.js");
    const { loadAgentTemplates } = await import("../src/templates/index.mjs");
    assert.deepEqual(resolveAgentBrand({ id: "grok-build", kind: "cloud" }), { brand: "grok" });
    assert.deepEqual(resolveAgentBrand({ id: "gb-macos", platform: "grok-build", kind: "cloud" }), { brand: "grok" });

    for (const loc of ["zh-CN", "en"]) {
      setLocale(loc, { persist: false, notify: false });
      const localizedTemplates = loadAgentTemplates("", { locale: loc });
      const gbTpl = localizedTemplates.find((t) => t.id === "grok-build");
      resetAddModalState("agent");
      setState({ showAddModal: "agent", templates: localizedTemplates });
      const listeners = new Map();
      const mkEl = (tag = "div") => ({
        tag,
        value: "",
        textContent: "",
        required: true,
        open: false,
        placeholder: "",
        classList: { toggle() {} },
        closest() { return { classList: { toggle: (_, hidden) => { this.labelHidden = hidden; } } }; },
        addEventListener(type, fn) { listeners.set(`${tag}:${type}`, fn); },
      });
      const tplSelectEl = mkEl("tplSelect");
      tplSelectEl.value = "grok-build";
      const roleSelectEl = mkEl("roleSelect");
      const transportSelectEl = mkEl("transportSelect");
      const pollInputEl = mkEl("pollInput");
      const nameInputEl = mkEl("nameInput");
      const idInputEl = mkEl("idInput");
      const summaryInputEl = mkEl("summaryInput");
      const webhookUrlEl = mkEl("webhookUrl");
      const webhookSecretEl = mkEl("webhookSecret");
      const webhookSecretLabelEl = mkEl("webhookSecretLabel");
      const hintEl = mkEl("hint");
      const detailsEl = mkEl("details");
      const formEl = {
        addEventListener() {},
        querySelector(sel) {
          return ({
            "#select-agent-template": tplSelectEl,
            'select[name="role"]': roleSelectEl,
            'select[name="transport"]': transportSelectEl,
            'input[name="poll_interval_min"]': pollInputEl,
            'input[name="name"]': nameInputEl,
            'input[name="id"]': idInputEl,
            'textarea[name="summary"]': summaryInputEl,
            'input[name="webhook_url"]': webhookUrlEl,
            'input[name="webhook_secret"]': webhookSecretEl,
            "#agent-webhook-secret-label": webhookSecretLabelEl,
            "#tpl-preset-hint": hintEl,
            "details.adv-details": detailsEl,
          })[sel] || null;
        },
      };
      const gbRoot = {
        innerHTML: "",
        querySelector: (sel) => (sel === "#form-create-agent" ? formEl : null),
        querySelectorAll: () => [],
      };
      renderAddModal(gbRoot, async () => {});
      assert.ok(gbRoot.innerHTML.includes(gbTpl.name), `${loc} 表单应展示 grok-build 名称`);
      listeners.get("tplSelect:change")?.();
      assert.equal(nameInputEl.value, "Grok Build");
      assert.equal(idInputEl.value, "grok-build");
      assert.equal(transportSelectEl.value, "webhook");
      assert.equal(pollInputEl.value, "60");
      assert.equal(webhookUrlEl.required, false);
      assert.equal(webhookUrlEl.placeholder, gbTpl.webhook_url_placeholder);
      assert.equal(webhookSecretEl.placeholder, gbTpl.webhook_key_placeholder);
      assert.equal(webhookSecretLabelEl.textContent, loc === "en" ? "Access Key" : "访问密钥（Key）");
      assert.equal(detailsEl.open, true);
      tplSelectEl.value = "doubao";
      listeners.get("tplSelect:change")();
      assert.equal(webhookUrlEl.required, true);
      assert.equal(transportSelectEl.value, "webhook");
      assert.doesNotMatch(hintEl.textContent, /定时|轮询|兜底|fallback|polling/i);
      for (const field of [transportSelectEl, pollInputEl]) {
        assert.equal(field.disabled, true);
        assert.equal(field.labelHidden, true);
      }
      tplSelectEl.value = "pickle";
      listeners.get("tplSelect:change")();
      assert.equal(roleSelectEl.value, "worker");
      assert.equal(transportSelectEl.value, "poll");
      assert.equal(pollInputEl.value, "5");
      assert.equal(webhookUrlEl.required, false);
      assert.equal(roleSelectEl.disabled, true);
      assert.equal(transportSelectEl.disabled, true);
      assert.equal(pollInputEl.disabled, true);
      tplSelectEl.value = "grok-build";
      listeners.get("tplSelect:change")();
      assert.equal(roleSelectEl.disabled, false);
      assert.equal(pollInputEl.disabled, false);
      assert.equal(webhookUrlEl.required, false);
      assert.equal(transportSelectEl.disabled, false);
      assert.equal(pollInputEl.labelHidden, false);
      if (loc === "en") {
        assert.equal(/[\u4e00-\u9fff]/.test(gbTpl.name + gbTpl.webhook_url_placeholder + gbTpl.webhook_key_placeholder + webhookSecretLabelEl.textContent), false);
      }
    }
    setLocale("zh-CN", { persist: false, notify: false });
    setState({ showAddModal: null });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Web Console: 连接电脑表单去并发配置降噪、卡片忙碌胶囊、首页不重复设备统计与远端抽屉去分母", async () => {
  const { api } = await import("../src/web/api.js");
  const { setState } = await import("../src/web/state.js");
  const { renderAddModal, resetAddModalState } = await import("../src/web/components/add-modal.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const { renderHomeView } = await import("../src/web/views/home.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");

  // 1) 「连接一台电脑」弹窗：不含 max_concurrent / 同时最多处理几个任务，英文代号收进折叠高级区，提交不传 max_concurrent
  resetAddModalState("device");
  setState({ showAddModal: "device", templates: [], state: { agents: [], devices: [], tasks: [], playbooks: [] } });
  let deviceSubmitHandler = null;
  const addRoot = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#form-create-device") {
        return {
          addEventListener(evt, fn) {
            if (evt === "submit") deviceSubmitHandler = fn;
          },
        };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  renderAddModal(addRoot, async () => {});
  assert.equal(addRoot.innerHTML.includes('name="max_concurrent"'), false, "连接电脑表单不应含 max_concurrent 输入框");
  assert.equal(addRoot.innerHTML.includes("同时最多处理几个任务"), false, "连接电脑表单不应出现并发数文案");
  assert.ok(/<input[^>]*name="name"[^>]*required/.test(addRoot.innerHTML));
  assert.ok(/<input[^>]*name="summary"/.test(addRoot.innerHTML));
  assert.equal(addRoot.innerHTML.includes('<details class="adv-details" open>'), false, "电脑高级设置默认应折叠");
  const devAdv = sliceBetween(addRoot.innerHTML, "高级设置（一般不用改）", "</details>");
  assert.ok(devAdv.includes('name="id"'), "英文代号应位于高级设置折叠区内");
  assert.ok(addRoot.innerHTML.includes("下一步会生成一行安装命令，复制到目标电脑运行即可。"));
  assert.ok(typeof deviceSubmitHandler === "function");

  const origCreateDevice = api.createDevice;
  const origFormData = globalThis.FormData;
  const origDoc = globalThis.document;
  const sentPayloads = [];
  api.createDevice = async (payload) => {
    sentPayloads.push(payload);
    return {
      device: { id: payload.id || "device", name: payload.name },
      token: "ah_dev_test",
      join_command: "ah join http://127.0.0.1:8787",
      join_commands: { unix: "sh", windows: "ps1", cli: "ah join" },
    };
  };
  globalThis.document = { getElementById: () => null };
  globalThis.FormData = class {
    get(k) {
      return { name: "家里电脑", id: "", summary: "平时写代码" }[k] ?? "";
    }
  };
  try {
    await deviceSubmitHandler({ preventDefault() {}, target: {} });
  } finally {
    api.createDevice = origCreateDevice;
    globalThis.FormData = origFormData;
    globalThis.document = origDoc;
  }
  assert.deepEqual(sentPayloads, [{ name: "家里电脑", id: undefined, summary: "平时写代码" }]);
  assert.equal("max_concurrent" in sentPayloads[0], false);

  // 2) 电脑卡片：空闲不显示「同时最多」，忙碌显示「处理中 N 个」不含分母
  const busyDevices = [
    { id: "dev-idle", name: "空闲电脑", enabled: true, online: true, max_concurrent: 4, active_count: 0 },
    { id: "dev-busy", name: "忙碌电脑", enabled: true, online: true, max_concurrent: 4, active_count: 2 },
  ];
  const devWorkers = [
    { id: "dev-idle--claude", name: "Claude", kind: "device-worker", device_id: "dev-idle", enabled: true, online: true },
    { id: "dev-busy--codex", name: "Codex", kind: "device-worker", device_id: "dev-busy", enabled: true, online: true },
  ];
  setState({
    agentFilter: "all",
    agentSearch: "",
    collapsedDeviceIds: [],
    focusDeviceId: "",
    state: { devices: busyDevices, agents: devWorkers, tasks: [] },
  });
  const agentsEl = mockContainer();
  renderAgentsView(agentsEl, async () => {});
  const idleChunk = sliceBetween(agentsEl.innerHTML, 'data-device-card="dev-idle"', 'data-device-card="dev-busy"');
  const busyChunk = agentsEl.innerHTML.slice(agentsEl.innerHTML.indexOf('data-device-card="dev-busy"'));
  assert.equal(idleChunk.includes("同时最多"), false, "空闲电脑卡片不得显示「同时最多」");
  assert.equal(idleChunk.includes("处理中"), false, "空闲电脑卡片不得显示「处理中」");
  assert.ok(busyChunk.includes("处理中 2 个"), "忙碌电脑卡片应显示「处理中 N 个」");
  assert.equal(busyChunk.includes("处理中 2/4"), false, "忙碌电脑卡片不得带 /max_concurrent 分母");

  // 3) 在线数只在助手与电脑页解释，首页不因闲置电脑暂停或离线报错。
  for (const [devices, agents] of [
    [busyDevices, []],
    [busyDevices, devWorkers.map((agent) => ({ ...agent, enabled: false }))],
    [busyDevices, devWorkers],
    [[], []],
    [busyDevices.map((device) => ({ ...device, online: false })), devWorkers],
  ]) {
    const home = mockContainer();
    setState({ state: { devices, agents, tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] } });
    renderHomeView(home, async () => {});
    assert.doesNotMatch(home.innerHTML, /kpi-nodes|台电脑在线|同时执行|电脑离线|home-anomaly-strip/);
  }

  // 4) 远端工具抽屉：只读提示不含「最多同时」
  const remoteWorker = {
    id: "remote-mac--claude",
    name: "Claude",
    kind: "device-worker",
    device_id: "remote-mac",
    is_local_worker: false,
    role: "worker",
    enabled: true,
    online: true,
  };
  setState({
    selectedAgentId: remoteWorker.id,
    state: {
      devices: [{ id: "remote-mac", name: "公司 Mac", os_info: "Darwin 24.3.0", max_concurrent: 8 }],
      agents: [remoteWorker],
      tasks: [],
    },
  });
  const drawerEl = mockContainer();
  renderAgentDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes("这台电脑上的工具由该电脑的本地配置维护（系统 Darwin 24.3.0）。"));
  assert.equal(drawerEl.innerHTML.includes("最多同时"), false, "远端工具抽屉不得显示「最多同时」");
  setState({ showAddModal: null, selectedAgentId: null, state: null });
});

test("Web Console Hub 定时统一分步工作流编辑器、抽屉本轮过程、草稿缓存与列表渲染", async () => {
  const { api } = await import("../src/web/api.js");
  const { setState, store } = await import("../src/web/state.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const {
    MAX_HUB_SCHEDULE_STEPS,
    createHubFormDraft,
    renderHubStepsEditor,
    renderHubSummarizeSection,
    buildHubSchedulePayload,
  } = await import("../src/web/components/schedule-form.js");
  const {
    renderScheduleDrawer,
    refreshScheduleDrawerStatus,
    clearScheduleDrawerCache,
    getScheduleEditDraftSnapshot,
  } = await import("../src/web/components/schedule-drawer.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");

  const agents = [
    { id: "muse", name: "Muse", kind: "cloud", role: "leader", enabled: true, online: true },
    { id: "mac--codex", name: "Codex CLI", kind: "device-worker", device_id: "mac", role: "worker", enabled: true, online: true },
    { id: "mac--claude", name: "Claude CLI", kind: "device-worker", device_id: "mac", role: "worker", enabled: true, online: true },
  ];
  const devices = [{ id: "mac", name: "我的 Mac", online: true }];
  const playbooks = [
    {
      id: "research-synth",
      name: "并发调研与综合",
      description: "先并发调研再归纳",
      steps: [
        { key: "gather", name: "并发调研", mode: "fanout", agents: ["mac--codex", "mac--claude"], instruction: "分别调研", confirm_after: true },
        { key: "synthesize", name: "综合汇总", mode: "single", agents: ["muse"], instruction: "归纳输出", confirm_after: true },
      ],
    },
  ];

  // 1) 线性弹窗无三模式切换，默认收尾为「无需收尾」
  resetScheduleModalState("hub");
  setState({
    showScheduleModal: "hub",
    scheduleModalPrefill: null,
    selectedScheduleKey: null,
    state: { agents, devices, playbooks, schedules: [], tasks: [], pending_actions: [], pending_confirms: [] },
  });
  const modalEl = mockContainer();
  renderScheduleModal(modalEl, async () => {});
  assert.equal(modalEl.innerHTML.includes("data-sch-mode"), false, "不再存在三模式切换按钮");
  assert.equal(modalEl.innerHTML.includes("选择协作模板"), false, "不再存在 Playbook 绑定选择器");
  assert.equal(modalEl.innerHTML.includes("data-sch-import-playbook"), false, "自动化表单已移除协作模板导入下拉");
  assert.ok(modalEl.innerHTML.includes("无需收尾"), "默认收尾应为「无需收尾」");
  assert.match(modalEl.innerHTML, /什么时候[\s\S]*做什么[\s\S]*谁来做[\s\S]*何时提醒/);

  // 2) 表单草稿、上限 6 步与 payload 输出
  const draft = createHubFormDraft({ agents, playbooks });
  assert.equal(draft.steps.length, 1);
  assert.equal(draft.summarizeBy, "");
  draft.name = "每日多步巡检";
  draft.inputText = "整理每日变更";
  draft.steps = Array.from({ length: MAX_HUB_SCHEDULE_STEPS }, (_, idx) => ({
    name: `步骤${idx + 1}`,
    agents: idx === 0 ? ["mac--codex", "mac--claude"] : ["mac--codex"],
    instruction: `说明${idx + 1}`,
    confirm_after: idx === 1,
  }));
  const maxStepsHtml = renderHubStepsEditor(draft, agents, devices, playbooks);
  assert.ok(/data-sch-add-step[^>]*disabled/.test(maxStepsHtml), "达到 6 步上限后应禁用添加一步按钮");
  assert.ok(maxStepsHtml.includes("自动并行 ×2"), "单步选 ≥ 2 个 Agent 应提示并行执行");
  const sumHtml = renderHubSummarizeSection(draft, agents);
  assert.ok(sumHtml.includes('value=""') && sumHtml.includes("无需收尾"));
  draft.summarizeBy = "muse";
  draft.summarizePrompt = "按条列总结";
  const payload = buildHubSchedulePayload(draft, { isCreate: true });
  assert.equal(payload.mode, undefined);
  assert.equal(payload.playbook_id, undefined);
  assert.equal(payload.task_template.steps.length, 6);
  assert.equal(payload.task_template.summarize_by, "muse");
  assert.equal(payload.task_template.summarize_prompt, "按条列总结");

  // 3) 抽屉默认停在「本轮过程」，未运行过时展示步骤预览与「立即试跑」，切页保留编辑草稿，局部刷新不冲掉输入
  clearScheduleDrawerCache();
  const hubSch = {
    id: "hub-multi-1",
    agent_id: "__hub__",
    agent_name: "Codex CLI、Muse",
    name: "每日代码巡检",
    driver: "hub",
    cron_expr: "0 9 * * *",
    timezone: "Asia/Shanghai",
    enabled: true,
    health: "idle",
    steps_count: 2,
    total_steps: 3,
    summarize_by: "muse",
    resolved_targets: ["mac--codex", "mac--claude", "muse"],
    recent_runs: [],
    task_template: {
      input_text: "巡检昨日提交",
      steps: [
        { name: "并发分析", agents: ["mac--codex", "mac--claude"], instruction: "分析代码", confirm_after: true },
        { name: "人工复核", agents: ["mac--codex"], instruction: "输出清单", confirm_after: false },
      ],
      summarize_by: "muse",
      summarize_prompt: "汇总并通知",
    },
  };
  setState({
    showScheduleModal: null,
    selectedScheduleKey: "__hub__:::hub-multi-1",
    scheduleDrawerTab: "run",
    state: { agents, devices, playbooks, schedules: [hubSch], tasks: [], pending_actions: [], pending_confirms: [] },
  });
  const drawerEl = mockContainer();
  renderScheduleDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes("本轮过程"));
  assert.ok(drawerEl.innerHTML.includes("编辑设置"));
  assert.ok(drawerEl.innerHTML.includes("执行历史") && drawerEl.innerHTML.includes('data-sch-history-count>0</span>'));
  assert.ok(drawerEl.innerHTML.includes("立即试跑"), "未运行过的定时在「本轮过程」应展示步骤预览与立即试跑");
  assert.ok(drawerEl.innerHTML.includes("第 1 步 · 并发分析") && drawerEl.innerHTML.includes("收尾汇总"));

  // 模拟切到「编辑设置」产生未保存草稿，再切回「本轮过程」仍保留草稿
  setState({ scheduleDrawerTab: "edit" });
  renderScheduleDrawer(drawerEl, async () => {});
  const snap = getScheduleEditDraftSnapshot("hub-multi-1");
  assert.ok(snap, "打开编辑页签后应初始化抽屉编辑草稿缓存");
  snap.name = "未保存改名";
  setState({ scheduleDrawerTab: "run" });
  renderScheduleDrawer(drawerEl, async () => {});
  assert.equal(getScheduleEditDraftSnapshot("hub-multi-1")?.name, "未保存改名", "切换页签不得丢失未保存草稿");

  // 有 run_id 时「本轮过程」拉取 workflow 详情并展示步骤状态 + 内联人工确认动作；局部刷新在 edit 页签时不覆盖编辑区
  const origGetWorkflow = api.getWorkflow;
  const runDetail = {
    run: {
      id: "run_wf_1",
      schedule_id: "hub-multi-1",
      status: "waiting_confirm",
      current_step_index: 0,
      goal_text: "巡检昨日提交",
      steps: [
        { key: "step_1", name: "并发分析", agents: ["mac--codex"], instruction: "分析代码", confirm_after: true },
        { key: "summarize", name: "收尾汇总", agents: ["muse"], instruction: "汇总", confirm_after: false },
      ],
      step_states: [
        { index: 0, key: "step_1", name: "并发分析", status: "waiting_confirm", round: 1, review_ref: "ref_sch_1", can_revise: true, task_ids: ["t_wf_1"] },
        { index: 1, key: "summarize", name: "收尾汇总", status: "pending", task_ids: [] },
      ],
    },
    tasks: [
      { id: "t_wf_1", step_index: 0, step_key: "step_1", to_agent_id: "mac--codex", state: "completed", receipt: { summary: "完成分析" }, completed_at: Date.now() },
    ],
  };
  api.getWorkflow = async () => runDetail;
  try {
    const runningSch = {
      ...hubSch,
      health: "attention",
      last_run: {
        state: "input-required",
        run_id: "run_wf_1",
        summary: "待确认",
        workflow_status: "waiting_confirm",
        workflow_step: { index: 0, total: 2, name: "并发分析", status: "waiting_confirm" },
      },
      recent_runs: [
        {
          at: Date.now(),
          outcome: "waiting_confirm",
          run_id: "run_wf_1",
          summary: "待确认",
          workflow_step: { index: 0, total: 2, name: "并发分析", status: "waiting_confirm" },
        },
      ],
    };
    setState({
      scheduleDrawerTab: "run",
      state: { agents, devices, playbooks, schedules: [runningSch], tasks: [], pending_actions: [], pending_confirms: [] },
    });
    const runDrawerEl = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "[data-sch-run-panel]") return this._runPanel || (this._runPanel = mockContainer());
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
    };
    renderScheduleDrawer(runDrawerEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(runDrawerEl._runPanel.innerHTML.includes("并发分析") && runDrawerEl._runPanel.innerHTML.includes("确认继续"));
    assert.ok(runDrawerEl._runPanel.innerHTML.includes("完成分析"), "步骤内任务卡片应按 step_index 渲染回执摘要");
    assert.ok(runDrawerEl._runPanel.innerHTML.includes("提出修改意见"));

    // 收尾及步骤详情放在抽屉，列表不重复展示
    const listEl = mockContainer();
    renderSchedulesView(listEl, async () => {});
    assert.match(listEl.innerHTML, /每日代码巡检/);
    assert.doesNotMatch(listEl.innerHTML, /2 步 \+ 收尾|第 1\/2 步 · 并发分析|Muse\(收尾\)/);

    // 在编辑标签页调用 refreshScheduleDrawerStatus 不得替换 [data-sch-edit-form]
    setState({ scheduleDrawerTab: "edit" });
    let touchedBody = false;
    const editRoot = {
      querySelector(sel) {
        if (sel === ".drawer-header .row") return mockContainer();
        if (sel === "[data-sch-history-panel]") return mockContainer();
        if (sel === ".drawer-body") { touchedBody = true; return mockContainer(); }
        return null;
      },
    };
    refreshScheduleDrawerStatus(editRoot, async () => {});
    assert.equal(touchedBody, false, "在编辑标签页局部刷新不得重绘 .drawer-body 表单");

    // 三方评审回归：Web 编辑保留隐藏高级字段(max_retries/priority/params)并剥离已废弃顶层 model/thinking_level、兼容旧 to 回填、已删除 Agent 可见可移除、getWorkflow 失败展示重试
    const draftPreserve = createHubFormDraft({
      existing: {
        ...hubSch,
        task_template: {
          steps: [{ name: "分析", agents: ["mac--codex", "ghost-agent"], instruction: "查日志" }],
          input_text: "巡检",
          max_retries: 0,
          model: "gpt-5",
          thinking_level: "high",
          priority: 8,
          params: { env: "prod" },
        },
      },
    });
    draftPreserve.name = "改名不丢隐藏字段";
    const preservedPayload = buildHubSchedulePayload(draftPreserve, { isCreate: false });
    assert.equal(preservedPayload.task_template.max_retries, 0);
    assert.equal(preservedPayload.task_template.model, undefined, "方案 B: 编辑保存不再偷偷保留旧顶层 model");
    assert.equal(preservedPayload.task_template.thinking_level, undefined, "方案 B: 编辑保存不再输出顶层 thinking_level");
    assert.equal(preservedPayload.task_template.priority, 8);
    assert.deepEqual(preservedPayload.task_template.params, { env: "prod" });
    const deletedAgentHtml = renderHubStepsEditor(draftPreserve, agents, devices, playbooks);
    assert.ok(deletedAgentHtml.includes("ghost-agent（已删除）"), "步骤里已删除的 Agent 应可见并可取消勾选");

    const legacyDraft = createHubFormDraft({
      existing: { ...hubSch, task_template: { to: ["mac--claude"], input_text: "旧版任务" } },
    });
    assert.deepEqual(legacyDraft.steps[0].agents, ["mac--claude"], "打开旧库无 steps 记录应回填旧 to 执行人");

    api.getWorkflow = async () => { throw new Error("模拟断网"); };
    setState({ scheduleDrawerTab: "run" });
    const errDrawerEl = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "[data-sch-run-panel]") return this._runPanel || (this._runPanel = mockContainer());
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
    };
    renderScheduleDrawer(errDrawerEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(errDrawerEl._runPanel.innerHTML.includes("加载本轮过程失败") && errDrawerEl._runPanel.innerHTML.includes("重试加载"));
  } finally {
    api.getWorkflow = origGetWorkflow;
    clearScheduleDrawerCache();
    setState({ showScheduleModal: null, selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});

test("Web Console Issue #90: schedule-form 条件门禁开关、schedule-drawer 跳过态与 threads 灰态步进条", async () => {
  const { setState } = await import("../src/web/state.js");
  const {
    createHubFormDraft,
    renderHubStepsEditor,
    buildHubSchedulePayload,
  } = await import("../src/web/components/schedule-form.js");
  const {
    renderScheduleDrawer,
    clearScheduleDrawerCache,
  } = await import("../src/web/components/schedule-drawer.js");
  const { renderThreadsView } = await import("../src/web/views/threads.js");
  const { api } = await import("../src/web/api.js");

  const agents = [
    { id: "muse", name: "Muse", kind: "cloud", role: "leader", enabled: true, online: true },
    { id: "mac--codex", name: "Codex CLI", kind: "device-worker", device_id: "mac", role: "worker", enabled: true, online: true },
    { id: "mac--claude", name: "Claude CLI", kind: "device-worker", device_id: "mac", role: "worker", enabled: true, online: true },
  ];
  const devices = [{ id: "mac", name: "我的 Mac", online: true }];

  // 1) 单步且无 summarizeBy 时不渲染 gate 复选框；多步或有 summarizeBy 时仅非绝对最后一步展示
  const singleDraft = createHubFormDraft({
    prefill: { input_text: "单步任务", steps: [{ name: "唯一一步", agents: ["mac--codex"], gate: true }] },
  });
  const singleHtml = renderHubStepsEditor(singleDraft, agents, devices, []);
  assert.equal(singleHtml.includes("data-sch-step-gate"), false, "单步且无收尾时不应显示门禁勾选框");
  const singlePayload = buildHubSchedulePayload(singleDraft, { isCreate: true });
  assert.equal("gate" in singlePayload.task_template.steps[0], false, "绝对最后一步保存时不得传 gate: true");

  singleDraft.summarizeBy = "muse";
  const singleWithSumHtml = renderHubStepsEditor(singleDraft, agents, devices, []);
  assert.ok(singleWithSumHtml.includes('data-sch-step-gate="0"'), "有收尾 Agent 时第 1 步应显示门禁勾选框");
  assert.ok(singleWithSumHtml.includes("检查关卡（需明确放行才继续）"));
  const singleWithSumPayload = buildHubSchedulePayload(singleDraft, { isCreate: true });
  assert.equal(singleWithSumPayload.task_template.steps[0].gate, true);

  // 2) 回填已有 gate=true，并验证多步时最后一步（无收尾）不显示 gate
  const multiDraft = createHubFormDraft({
    existing: {
      id: "resign-sch",
      agent_id: "__hub__",
      name: "重签检查",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      task_template: {
        input_text: "检查证书",
        steps: [
          { name: "检查", agents: ["mac--codex"], instruction: "查到期", gate: true },
          { name: "重签", agents: ["mac--claude"], instruction: "重签", gate: false },
        ],
      },
    },
  });
  assert.equal(multiDraft.steps[0].gate, true);
  assert.equal(multiDraft.steps[1].gate, false);
  const multiHtml = renderHubStepsEditor(multiDraft, agents, devices, []);
  assert.ok(multiHtml.includes('data-sch-step-gate="0"'));
  assert.equal(multiHtml.includes('data-sch-step-gate="1"'), false, "无收尾时最后一步不应显示门禁勾选框");

  // 3) schedule-drawer 展示「检查关卡」徽标与 skipped 步骤原因（不误显示「待触发」）
  const origGetWorkflow = api.getWorkflow;
  clearScheduleDrawerCache();
  api.getWorkflow = async () => ({
    run: {
      id: "wf_skip_1",
      schedule_id: "resign-sch",
      status: "completed",
      current_step_index: 0,
      title: "重签检查",
      goal_text: "检查证书",
      final_summary: "证书未过期，无需重签",
      steps: [
        { key: "step-1", name: "检查", agents: ["mac--codex"], gate: true },
        { key: "step-2", name: "重签", agents: ["mac--claude"], gate: false },
      ],
      step_states: [
        { index: 0, status: "completed", flow_action: "stop", summary: "证书未过期", started_at: 1000, completed_at: 2000 },
        { index: 1, status: "skipped", skip_reason: "第 1 步「检查」判定无需继续：证书剩余 18 天", completed_at: 2000 },
      ],
    },
    tasks: [
      { id: "t_s1", step_index: 0, to_agent_id: "mac--codex", state: "completed", receipt: { summary: "证书未过期" }, created_at: 1000, completed_at: 2000 },
    ],
  });

  try {
    const schObj = {
      id: "resign-sch",
      agent_id: "__hub__",
      name: "重签检查",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      health: "healthy",
      recent_runs: [{ run_id: "wf_skip_1", state: "completed", created_at: 1000 }],
      task_template: {
        input_text: "检查证书",
        steps: [
          { name: "检查", agents: ["mac--codex"], gate: true },
          { name: "重签", agents: ["mac--claude"] },
        ],
      },
    };
    setState({
      showScheduleModal: null,
      selectedScheduleKey: "__hub__:::resign-sch",
      scheduleDrawerTab: "run",
      state: { agents, devices, playbooks: [], schedules: [schObj], tasks: [], pending_actions: [], pending_confirms: [] },
    });
    const drawerEl = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "[data-sch-run-panel]") return this._runPanel || (this._runPanel = mockContainer());
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
    };
    renderScheduleDrawer(drawerEl, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    const panelHtml = drawerEl._runPanel.innerHTML;
    assert.ok(panelHtml.includes("检查关卡"), "gate=true 步骤应展示「检查关卡」徽标");
    assert.ok(panelHtml.includes("已跳过"), "skipped 步骤应展示「已跳过」");
    assert.ok(panelHtml.includes("is-muted"), "skipped 步骤状态圆点应使用 is-muted");
    assert.ok(panelHtml.includes("第 1 步「检查」判定无需继续：证书剩余 18 天"), "skipped 步骤应展示 skip_reason");
    assert.equal(panelHtml.includes("待触发"), false, "skipped 步骤不得误显示待触发");

    // 4) threads 视图 wf-stepper 渲染 skipped 灰态节点（is-skipped / – / title）
    const threadListEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
    const threadPagerEl = { innerHTML: "", querySelectorAll: () => [] };
    const threadEl = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#thread-list") return threadListEl;
        if (sel === "#thread-pager") return threadPagerEl;
        return null;
      },
      querySelectorAll: () => [],
    };
    setState({
      selectedThreadId: "ctx_skip_1",
      state: {
        agents,
        devices,
        playbooks: [],
        schedules: [schObj],
        tasks: [],
        threads: [{ context_id: "ctx_skip_1", title: "重签检查", from_node: "owner", task_count: 1, updated_at: 2000 }],
        workflow_runs: [],
        pending_actions: [],
        pending_confirms: [],
      },
      selectedThreadDetail: {
        context_id: "ctx_skip_1",
        title: "重签检查",
        from_node: "owner",
        agents: ["mac--codex", "mac--claude"],
        tasks: [
          { id: "t_s1", context_id: "ctx_skip_1", to_agent_id: "mac--codex", from_node: "owner", state: "completed", title: "检查", receipt: { summary: "证书未过期" }, created_at: 1000, completed_at: 2000 },
        ],
        workflow_run: {
          id: "wf_skip_1",
          context_id: "ctx_skip_1",
          status: "completed",
          playbook_name: "重签检查",
          current_step_index: 0,
          final_summary: "证书未过期，无需重签",
          steps: [
            { key: "step-1", name: "检查", agents: ["mac--codex"], gate: true },
            { key: "step-2", name: "重签", agents: ["mac--claude"] },
          ],
          step_states: [
            { index: 0, status: "completed", summary: "证书未过期" },
            { index: 1, status: "skipped", skip_reason: "第 1 步「检查」判定无需继续：证书剩余 18 天" },
          ],
        },
      },
    });
    renderThreadsView(threadEl, async () => {});
    assert.ok(threadEl.innerHTML.includes("wf-step-node is-skipped"), "threads wf-stepper 应为 skipped 步骤加 is-skipped");
    assert.ok(threadEl.innerHTML.includes("<span>–</span>"), "threads wf-stepper 应对 skipped 步骤渲染 – 图标");
    assert.ok(threadEl.innerHTML.includes('title="第 1 步「检查」判定无需继续：证书剩余 18 天"'), "threads wf-stepper 应在 title 展示 skip_reason");

    // 5) workflow-actions 对 gate_blocked 展示语义准确的「重新执行本步 / 手动放行继续」文案
    const { renderWorkflowActionControls } = await import("../src/web/components/workflow-actions.js");
    const gateCtrlHtml = renderWorkflowActionControls({
      id: "wf_gate_pause",
      status: "paused_error",
      current_step_index: 0,
      error_message: "未收到 flow_action",
      steps: [{ name: "检查", gate: true }, { name: "重签" }],
      step_states: [{ index: 0, status: "paused_error", gate_blocked: true }],
    });
    assert.ok(gateCtrlHtml.includes("重新执行本步") && gateCtrlHtml.includes("手动放行继续"));

    // 6) schedule-form 切空收尾人隐藏末步门禁时清掉残留 gate，避免重新增步后意外复活
    const { bindHubFormEvents } = await import("../src/web/components/schedule-form.js");
    const formDraft = createHubFormDraft({
      prefill: { input_text: "检查任务", steps: [{ name: "检查", agents: ["mac--codex"], gate: true }], summarize_by: "muse" },
    });
    const listeners = new Map();
    const stepsSlot = { innerHTML: "" };
    const sumSelect = {
      value: "muse",
      addEventListener(ev, fn) { listeners.set(`sum:${ev}`, fn); },
    };
    const fakeRoot = {
      querySelector(sel) {
        if (sel === "[data-sch-steps-slot]") return stepsSlot;
        if (sel === "[data-sch-summarize-by]") return sumSelect;
        return null;
      },
      querySelectorAll() { return []; },
    };
    bindHubFormEvents(fakeRoot, formDraft, { agents, devices, playbooks: [] });
    sumSelect.value = "";
    listeners.get("sum:change")({ target: sumSelect });
    assert.equal(formDraft.steps[0].gate, false, "隐藏末步门禁勾选框后应同步清零 gate，防止后续增步复活");
  } finally {
    api.getWorkflow = origGetWorkflow;
    clearScheduleDrawerCache();
    setState({ showScheduleModal: null, selectedScheduleKey: null, scheduleDrawerTab: "run", selectedThreadId: null, selectedThreadDetail: null, state: null });
  }
});

test("Web Console Wave 0 回归: rotateDeviceToken 二次确认、搜索不销毁 input、settings 统一表单保留 refreshFn、无个人硬编码", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const { renderSettingsDrawer, resetSettingsCache } = await import("../src/web/components/settings-drawer.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const { api } = await import("../src/web/api.js");

  const origConfirm = globalThis.confirm;
  const origDoc = globalThis.document;
  const origRotateDeviceToken = api.rotateDeviceToken;
  const origGetSettings = api.getSettings;
  const origListControllers = api.listControllers;
  const origSaveSettings = api.saveSettings;

  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ className: "", textContent: "", remove() {} }),
    body: { appendChild() {} },
  };

  try {
    // 1) agents.js: 搜索输入只更新 #agents-list-region 不重建 #agent-search-input，且重置电脑连接命令需 confirm
    const agents = [
      { id: "dev-1--claude", name: "Claude Code", kind: "device-worker", device_id: "dev-1", enabled: true, online: true },
      { id: "cloud-1", name: "云端写作", kind: "cloud", enabled: true, online: true },
    ];
    const devices = [{ id: "dev-1", name: "工作室 Mac", enabled: true, online: true, max_concurrent: 4 }];
    setState({
      agentFilter: "all",
      agentSearch: "",
      collapsedDeviceIds: [],
      focusDeviceId: "",
      state: { agents, devices, tasks: [] },
    });

    const listeners = new Map();
    const listRegionEl = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v ?? ""); },
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === "[data-dev-rotate]") {
          return [...this._html.matchAll(/data-dev-rotate="([^"]+)"/g)].map((m) => ({
            getAttribute: () => m[1],
            addEventListener: (ev, fn) => { listeners.set(`rotate:${m[1]}:${ev}`, fn); },
          }));
        }
        return [];
      },
    };
    const searchInputEl = {
      value: "",
      addEventListener: (ev, fn) => listeners.set(`search:${ev}`, fn),
    };
    let rootAssignCount = 0;
    let rootHtml = "";
    const agentsRoot = {
      get innerHTML() { return rootHtml; },
      set innerHTML(v) {
        rootAssignCount += 1;
        rootHtml = String(v ?? "");
        listRegionEl._html = rootHtml;
      },
      querySelector(sel) {
        if (sel === "#agents-list-region") return listRegionEl;
        if (sel === "#agent-search-input") return searchInputEl;
        return null;
      },
      querySelectorAll() { return []; },
    };

    renderAgentsView(agentsRoot, async () => {});
    assert.equal(rootAssignCount, 1);

    // 触发搜索输入：仅局部更新 #agents-list-region，绝不重新赋值整个 agentsRoot.innerHTML
    await listeners.get("search:input")({ target: { value: "云端" } });
    assert.equal(rootAssignCount, 1, "搜索输入不得重绘外层容器以免打断中文 IME");
    assert.ok(listRegionEl.innerHTML.includes("云端写作"));
    assert.equal(listRegionEl.innerHTML.includes("dev-1--claude"), false);

    // 清空搜索词恢复设备列表后测 [data-dev-rotate] 确认拦截
    await listeners.get("search:input")({ target: { value: "" } });
    const rotateCalls = [];
    api.rotateDeviceToken = async (id) => {
      rotateCalls.push(id);
      return { ok: true, join_command: "ah join http://new" };
    };
    globalThis.confirm = () => false;
    await listeners.get("rotate:dev-1:click")({ stopPropagation() {} });
    assert.deepEqual(rotateCalls, [], "取消 confirm 时不得调用 rotateDeviceToken 作废旧 Token");

    let refreshedOnRotate = 0;
    const origNav = globalThis.navigator;
    renderAgentsView(agentsRoot, async () => { refreshedOnRotate += 1; });
    globalThis.confirm = () => true;
    await listeners.get("rotate:dev-1:click")({ stopPropagation() {} });
    assert.deepEqual(rotateCalls, ["dev-1"], "确认后才轮换设备 Token");
    assert.equal(refreshedOnRotate, 1);
    void origNav;

    // 2) settings-drawer.js: 统一表单保存两块配置且保留 refreshFn
    resetSettingsCache();
    api.getSettings = async () => ({
      hub_url: "https://hub.example.test",
      public_key: "pub",
      notifier: { feishu_webhook: "https://open.feishu.cn/hook/1", notify_on: "action" },
      approval: { links_enabled: false, link_ttl_min: 30, timeout_min: 1440 },
      feishu_app: {},
    });
    api.listControllers = async () => ({ mcp_url: "https://hub.example.test/api/v1/mcp", sessions: [], credentials: [] });
    const savedPayloads = [];
    api.saveSettings = async (payload) => {
      savedPayloads.push(payload);
      return { ok: true };
    };

    const formListeners = new Map();
    const origFormData = globalThis.FormData;
    globalThis.FormData = class MockFormData {
      constructor() {
        this._map = new Map([
          ["public_url", "https://hub.example.test"],
          ["notify_on", "all"],
          ["feishu_webhook", "https://open.feishu.cn/hook/edited"],
          ["approval_links", "on"],
          ["approval_link_ttl_min", "45"],
          ["approval_timeout_min", "600"],
        ]);
      }
      get(k) { return this._map.get(k) ?? null; }
    };
    const settingsRoot = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#settings-form") {
          return { addEventListener: (ev, fn) => formListeners.set(ev, fn) };
        }
        return null;
      },
      querySelectorAll() { return []; },
    };
    let settingsRefreshCalls = 0;
    const settingsRefreshFn = async () => { settingsRefreshCalls += 1; };
    setState({ showSettingsDrawer: true, state: { auth_required: true, hub_url: "https://hub.example.test" } });
    try {
      renderSettingsDrawer(settingsRoot, settingsRefreshFn);
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(settingsRoot.innerHTML.includes('id="settings-form"'));
      assert.equal(settingsRoot.innerHTML.includes("settings-notifier-form"), false);
      assert.equal(settingsRoot.innerHTML.includes("settings-approval-form"), false);

      await formListeners.get("submit")({ preventDefault() {}, target: {} });
      assert.equal(savedPayloads.length, 1);
      assert.equal(savedPayloads[0].feishu_webhook, "https://open.feishu.cn/hook/edited");
      assert.equal(savedPayloads[0].approval_links, true);
      assert.equal(savedPayloads[0].approval_link_ttl_min, "45");
      assert.equal(settingsRefreshCalls, 1, "保存设置后必须调用 refreshFn");

      // 保存后重绘出的新表单仍持有 refreshFn，再次提交仍会触发 refreshFn
      await formListeners.get("submit")({ preventDefault() {}, target: {} });
      assert.equal(settingsRefreshCalls, 2, "重绘后的设置抽屉不得丢失 refreshFn");
    } finally {
      globalThis.FormData = origFormData;
    }

    // 3) schedule-modal.js: edge 模式不包含写死的个人 iPad 续签默认值
    setState({ showScheduleModal: "edge", state: { agents, devices, playbooks: [], hub_url: "https://hub.example.test" } });
    resetScheduleModalState("edge");
    const edgeModalEl = mockContainer();
    renderScheduleModal(edgeModalEl, async () => {});
    assert.equal(edgeModalEl.innerHTML.includes("iPad应用续签"), false);
    assert.equal(edgeModalEl.innerHTML.includes("ipad-sign"), false);

    // 4) home.js 与 threads.js 共享 task-actions.js：首页待处理同样渲染 structured-confirm-box、快捷回复与附件上传
    const { renderHomeView } = await import("../src/web/views/home.js");
    const origFetch = globalThis.fetch;
    const apiFetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      apiFetchCalls.push({ url: String(url), method: opts?.method || "GET", body: opts?.body || null });
      return { ok: true, json: async () => ({ ok: true }) };
    };
    try {
      setState({
        state: {
          agents: [{ id: "coder", name: "Coder", kind: "agent", enabled: true, online: true }],
          devices: [],
          schedules: [],
          playbooks: [],
          workflow_runs: [],
          pending_actions: [
            {
              id: "tsk_home_ask",
              context_id: "ctx_home_1",
              state: "input-required",
              title: "确认写入迁移文件",
              to_agent_id: "coder",
              updated_at: Date.now(),
              messages: [
                {
                  kind: "question",
                  body: "请确认是否继续修改？",
                  data: {
                    action_summary: "准备修改 db.mjs",
                    diff_preview: "+ CREATE INDEX idx_test ...",
                    options: [{ label: "继续执行", value: "继续执行" }],
                  },
                },
              ],
            },
            {
              id: "tsk_home_auth",
              context_id: "ctx_home_2",
              state: "auth-required",
              title: "高危操作待签批",
              to_agent_id: "coder",
              updated_at: Date.now(),
              messages: [
                {
                  kind: "auth_request",
                  body: "准备执行高危命令",
                  data: {
                    action_summary: "覆盖生产配置",
                    command_preview: "cp prod.env.new prod.env",
                  },
                },
              ],
            },
          ],
          recent_tasks: [],
          attention_items: [],
          summary: { total_tasks: 2, pending_actions: 2 },
        },
      });
      const homeEl = mockContainer();
      renderHomeView(homeEl, async () => {});
      assert.ok(homeEl.innerHTML.includes("structured-confirm-box"), "首页待处理卡片应渲染结构化确认框");
      assert.ok(homeEl.innerHTML.includes("准备修改 db.mjs"), "首页应展示 action_summary");
      assert.ok(homeEl.innerHTML.includes("cp prod.env.new prod.env"), "首页审批应展示 command_preview");
      assert.ok(homeEl.innerHTML.includes('data-quick-reply-value="继续执行"'), "首页应展示快捷回复选项按钮");
      assert.ok(homeEl.innerHTML.includes('data-reply-file-input="tsk_home_ask"'), "首页追问卡片应提供附件上传入口");

      await api.createSchedule({ name: "S1", every: "1h", task_template: { to: ["coder"], input_text: "go" } });
      await api.upsertSchedule("s-edge", { name: "Edge", driver: "edge", every: "1d" }, "coder");
      await api.triggerSchedule("s-edge", {}, "coder");
      await api.ackSchedule("s-edge", "coder");
      await api.deleteSchedule("s-edge", "coder");
      assert.equal(apiFetchCalls.length, 5);
      assert.ok(apiFetchCalls.every((c) => c.url.startsWith("/api/v1/schedules")), "Web Schedule API 应统一收敛为 /api/v1/schedules");
      assert.equal(apiFetchCalls[4].url, "/api/v1/schedules/s-edge?agent_id=coder");
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    globalThis.confirm = origConfirm;
    globalThis.document = origDoc;
    api.rotateDeviceToken = origRotateDeviceToken;
    api.getSettings = origGetSettings;
    api.listControllers = origListControllers;
    api.saveSettings = origSaveSettings;
    resetSettingsCache();
    setState({ showSettingsDrawer: false, showScheduleModal: null, agentSearch: "", state: null });
  }
});

test("Web Console Issue #92: 定时任务编辑器前置检查开关、GitHub 三字段预设与自定义 HTTPS JSON 表单", async () => {
  const { setState } = await import("../src/web/state.js");
  const {
    createHubFormDraft,
    renderHubCheckSection,
    bindHubFormEvents,
    buildHubSchedulePayload,
  } = await import("../src/web/components/schedule-form.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const { renderScheduleDrawer, clearScheduleDrawerCache } = await import("../src/web/components/schedule-drawer.js");

  const agents = [
    { id: "muse", name: "Muse", kind: "cloud", role: "leader", enabled: true, online: true },
    { id: "coder", name: "Coder", kind: "cloud", role: "worker", enabled: true, online: true },
  ];

  // 1) 新建弹窗默认折叠前置检查内容，仅展示开关
  resetScheduleModalState("hub");
  setState({
    showScheduleModal: "hub",
    scheduleModalPrefill: null,
    selectedScheduleKey: null,
    state: { agents, devices: [], playbooks: [], schedules: [], tasks: [], pending_actions: [], pending_confirms: [] },
  });
  const modalEl = mockContainer();
  renderScheduleModal(modalEl, async () => {});
  assert.ok(modalEl.innerHTML.includes("data-sch-check-slot"), "新建弹窗应挂载前置检查区域");
  assert.ok(modalEl.innerHTML.includes("执行前先检查数据源（零 LLM 巡检）"));
  assert.equal(modalEl.innerHTML.includes("data-sch-check-body"), false, "默认关闭时不展开配置体");

  // 2) 开启 GitHub 新 Issue 三字段预设并编译 payload
  const draft = createHubFormDraft({
    prefill: { name: "GitHub 闭环", input_text: "评审并处理新 Issue", steps: [{ name: "评审", agents: ["muse"] }] },
  });
  draft.check.enabled = true;
  const ghHtml = renderHubCheckSection(draft);
  assert.ok(ghHtml.includes('data-sch-check-preset="github_issues"'));
  assert.ok(ghHtml.includes('data-sch-check-field="ghRepo"'));
  assert.ok(ghHtml.includes('data-sch-check-field="ghLabel"'));
  assert.ok(ghHtml.includes('data-sch-check-field="ghToken"'));

  // 仓库格式不合法应报错
  draft.check.ghRepo = "invalid-repo";
  assert.throws(() => buildHubSchedulePayload(draft, { isCreate: true }), /owner\/repo/);

  draft.check.ghRepo = "backtomyfuture/a2a-hub";
  draft.check.ghLabel = "ai-todo";
  draft.check.ghToken = "mock-web-tok-123";
  draft.runAfterSave = true; // 带前置检查时自动屏蔽同步 run: true
  const ghPayload = buildHubSchedulePayload(draft, { isCreate: true });
  assert.equal(ghPayload.run, undefined, "启用前置检查时不得传同步 run: true");
  assert.equal(ghPayload.task_template.check.preset, "github_issues");
  assert.equal(ghPayload.task_template.check.method, "GET");
  assert.match(ghPayload.task_template.check.url, /api\.github\.com\/search\/issues\?q=repo:\{params\.repo\}\+is:issue\+is:open\+label:%22\{params\.label\}%22&sort=created&order=desc&per_page=30/);
  assert.equal(ghPayload.task_template.check.pick, "$.items");
  assert.equal(ghPayload.task_template.check.headers.Authorization, "Bearer {secret:params.github_token}");
  assert.equal(ghPayload.task_template.check.dedup_key, "$.id");
  assert.equal(ghPayload.task_template.params.repo, "backtomyfuture/a2a-hub");
  assert.equal(ghPayload.task_template.params.label, "ai-todo");
  assert.equal(ghPayload.task_template.params.github_token, "mock-web-tok-123");

  // 3) 切换自定义 HTTPS JSON（POST + GraphQL body + 自动识别 {secret:params.*} 与 {params.*}）
  draft.check.mode = "custom";
  draft.check.method = "POST";
  draft.check.url = "https://api.linear.app/graphql?team={params.team_id}";
  draft.check.pick = "$.data.issues.nodes[0]";
  draft.check.dedupKey = "$.id";
  draft.check.injectFieldsText = "title, url, state.name";
  draft.check.headersText = "";
  draft.check.bodyText = "";
  const postEmptyHtml = renderHubCheckSection(draft);
  assert.ok(postEmptyHtml.includes('<details class="adv-details" open>'), "POST 模式即使 Headers/Body 为空也应展开高级折叠区");

  draft.check.headersText = '{"Authorization": "{secret:params.linear_key}"}';
  draft.check.bodyText = '{"query": "{ issues(first: 1) { nodes { id title url } } }"}';
  const customHtml = renderHubCheckSection(draft);
  assert.ok(customHtml.includes('data-sch-check-preset="custom"'));
  assert.ok(customHtml.includes('data-sch-check-field="bodyText"'), "POST 模式应展示 POST Body 输入框");
  assert.ok(customHtml.includes('type="password"') && customHtml.includes('data-sch-check-param="linear_key"'), "应自动渲染密钥参数输入框");
  assert.ok(customHtml.includes('type="text"') && customHtml.includes('data-sch-check-param="team_id"'), "应自动渲染普通参数输入框");
  assert.throws(() => buildHubSchedulePayload(draft, { isCreate: true }), /team_id|linear_key/);

  draft.check.customParams = { team_id: "eng", linear_key: "demo-val-1" };
  const customPayload = buildHubSchedulePayload(draft, { isCreate: true });
  assert.equal(customPayload.task_template.check.method, "POST");
  assert.equal(customPayload.task_template.check.url, "https://api.linear.app/graphql?team={params.team_id}");
  assert.deepEqual(customPayload.task_template.check.inject_fields, ["title", "url", "state.name"]);
  assert.equal(typeof customPayload.task_template.check.body, "object");
  assert.deepEqual(customPayload.task_template.params, { team_id: "eng", linear_key: "demo-val-1" });

  // 4) 编辑抽屉回填已有 GitHub 预设（含脱敏 ***），且关闭开关可清除 check
  clearScheduleDrawerCache();
  const existingSch = {
    id: "gh-watch-ui",
    agent_id: "__hub__",
    name: "GitHub 闭环",
    driver: "hub",
    interval_min: 5,
    timezone: "Asia/Shanghai",
    enabled: true,
    health: "healthy",
    recent_runs: [],
    task_template: {
      input_text: "评审新 Issue",
      steps: [{ name: "评审", agents: ["muse"] }],
      check: ghPayload.task_template.check,
      params: { repo: "backtomyfuture/a2a-hub", label: "ai-todo", github_token: "***" },
    },
  };
  const editDraft = createHubFormDraft({ existing: existingSch });
  assert.equal(editDraft.check.enabled, true);
  assert.equal(editDraft.check.mode, "github_issues");
  assert.equal(editDraft.check.ghRepo, "backtomyfuture/a2a-hub");
  assert.equal(editDraft.check.ghToken, "***");

  setState({
    showScheduleModal: null,
    selectedScheduleKey: "__hub__:::gh-watch-ui",
    scheduleDrawerTab: "edit",
    state: { agents, devices: [], playbooks: [], schedules: [existingSch], tasks: [], pending_actions: [], pending_confirms: [] },
  });
  const drawerEl = mockContainer();
  renderScheduleDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes("data-sch-check-slot"), "编辑抽屉应挂载前置检查区域");
  assert.ok(drawerEl.innerHTML.includes("backtomyfuture/a2a-hub"), "编辑抽屉应回填 GitHub 仓库名");
  assert.ok(drawerEl.innerHTML.includes("保持 *** 不变，清空将移除 Token"), "Token 提示文案应与清空移除行为一致");

  // 切到自定义模式应清除 GitHub 预设 params 并写入新 custom param
  editDraft.check.mode = "custom";
  editDraft.check.url = "https://api.example.com/items";
  editDraft.check.headersText = '{"X-Custom": "{secret:params.custom_hdr}"}';
  editDraft.check.customParams = { custom_hdr: "demo-val-2" };
  const switchedPayload = buildHubSchedulePayload(editDraft, { isCreate: false });
  assert.deepEqual(switchedPayload.task_template.params, { custom_hdr: "demo-val-2" });

  // 关闭前置检查开关后应同时清除 check 与 check 占用的 params
  editDraft.check.enabled = false;
  const disabledPayload = buildHubSchedulePayload(editDraft, { isCreate: false });
  assert.equal("check" in disabledPayload.task_template, false, "关闭前置检查开关后保存应清除 check 字段");
  assert.equal("params" in disabledPayload.task_template, false, "关闭前置检查开关后应清理残留的预设 params");

  // 存在非 check 参数（如 env）时，关闭开关应仅剔除 check 参数、保留非 check 参数
  const mixedDraft = createHubFormDraft({
    existing: {
      ...existingSch,
      task_template: {
        ...existingSch.task_template,
        params: { ...existingSch.task_template.params, env: "prod" },
      },
    },
  });
  mixedDraft.check.enabled = false;
  const mixedPayload = buildHubSchedulePayload(mixedDraft, { isCreate: false });
  assert.deepEqual(mixedPayload.task_template.params, { env: "prod" }, "关闭前置检查应保留无关自定义 params");

  // 编辑既有自定义 HTTPS JSON 定时：自动回填脱敏 *** customParams
  const editCustomDraft = createHubFormDraft({
    existing: {
      ...existingSch,
      task_template: {
        input_text: "巡检 Linear",
        steps: [{ name: "评审", agents: ["muse"] }],
        check: customPayload.task_template.check,
        params: { team_id: "eng", linear_key: "***" },
      },
    },
  });
  assert.equal(editCustomDraft.check.mode, "custom");
  assert.deepEqual(editCustomDraft.check.customParams, { team_id: "eng", linear_key: "***" });

  // 5) bindHubFormEvents: 勾选前置检查开关时自动禁用 runAfterSave 复选框
  const evDraft = createHubFormDraft({ prefill: { input_text: "测试", steps: [{ name: "步1", agents: ["muse"] }] } });
  evDraft.runAfterSave = true;
  const evListeners = new Map();
  const checkSlot = { innerHTML: "" };
  const runChk = { checked: true, disabled: false, addEventListener() {} };
  const enableChk = {
    checked: false,
    addEventListener(ev, fn) { evListeners.set(`check:${ev}`, fn); },
  };
  const fakeRoot = {
    querySelector(sel) {
      if (sel === "[data-sch-check-slot]") return checkSlot;
      if (sel === "[data-sch-check-enabled]") return enableChk;
      if (sel === "[data-sch-run-after]") return runChk;
      return null;
    },
    querySelectorAll() { return []; },
  };
  bindHubFormEvents(fakeRoot, evDraft, { agents, devices: [], playbooks: [] });
  enableChk.checked = true;
  evListeners.get("check:change")({ target: enableChk });
  assert.equal(evDraft.check.enabled, true);
  assert.equal(evDraft.runAfterSave, false);
  assert.equal(runChk.disabled, true);
  assert.ok(checkSlot.innerHTML.includes('data-sch-check-preset="github_issues"'));
  assert.equal(evDraft.check.pick, "", "新建草稿自定义默认 pick 应为空，避免残留 GitHub 路径");
  assert.equal(evDraft.check.dedupKey, "", "新建草稿自定义默认 dedupKey 应为空");

  // 6) 真实交互事件模拟：GitHub 预设 -> 自定义模式切换、GET -> POST 切换、动态识别占位符刷新参数区
  const modeListeners = new Map();
  const fieldListeners = new Map();
  const paramsSlot = { innerHTML: "" };
  const customModeBtn = {
    getAttribute: (a) => (a === "data-sch-check-mode" ? "custom" : ""),
    addEventListener: (ev, fn) => modeListeners.set(`custom:${ev}`, fn),
  };
  const methodSel = {
    tagName: "SELECT",
    value: "GET",
    getAttribute: (a) => (a === "data-sch-check-field" ? "method" : ""),
    addEventListener: (ev, fn) => fieldListeners.set(`method:${ev}`, fn),
  };
  const headersTa = {
    tagName: "TEXTAREA",
    value: "",
    getAttribute: (a) => (a === "data-sch-check-field" ? "headersText" : ""),
    addEventListener: (ev, fn) => fieldListeners.set(`headers:${ev}`, fn),
  };
  const interactiveRoot = {
    querySelector(sel) {
      if (sel === "[data-sch-check-slot]") return checkSlot;
      if (sel === "[data-sch-check-params-slot]") return paramsSlot;
      if (sel === "[data-sch-run-after]") return runChk;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-sch-check-mode]") return [customModeBtn];
      if (sel === "[data-sch-check-field]") return [methodSel, headersTa];
      return [];
    },
  };
  bindHubFormEvents(interactiveRoot, evDraft, { agents, devices: [], playbooks: [] });
  modeListeners.get("custom:click")();
  assert.equal(evDraft.check.mode, "custom");
  assert.ok(checkSlot.innerHTML.includes('data-sch-check-preset="custom"'));
  methodSel.value = "POST";
  fieldListeners.get("method:change")({ target: methodSel });
  assert.equal(evDraft.check.method, "POST");
  assert.ok(checkSlot.innerHTML.includes('data-sch-check-field="bodyText"'));
  assert.ok(checkSlot.innerHTML.includes('<details class="adv-details" open>'));
  headersTa.value = '{"X-Auth": "{ secret:params.live_tok }", "X-Team": "{ params.live_team }"}';
  fieldListeners.get("headers:input")({ target: headersTa });
  assert.ok(paramsSlot.innerHTML.includes('data-sch-check-param="live_tok"'), "应兼容带空格的 secret 占位符");
  assert.ok(paramsSlot.innerHTML.includes('data-sch-check-param="live_team"'), "应兼容带空格的普通参数占位符");

  // L-3: GitHub 预设拒绝 ../admin 路径穿越段
  const badRepoDraft = createHubFormDraft({
    prefill: { name: "非法仓库", input_text: "测试", steps: [{ name: "步1", agents: ["muse"] }] },
  });
  badRepoDraft.check.enabled = true;
  badRepoDraft.check.ghRepo = "../admin";
  assert.throws(() => buildHubSchedulePayload(badRepoDraft, { isCreate: true }), /owner\/repo/);

  clearScheduleDrawerCache();
  setState({ showScheduleModal: null, selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
});

test("Issue #117 Web 回归: 卡片不渲染 #skill/#tool 芯片、列表与派单弹窗搜索不再凭 skills 命中", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderAgentsView } = await import("../src/web/views/agents.js");
  const { renderDispatchModal, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");

  const cardWithTags = renderAgentCard({
    id: "tag-card",
    name: "Worker One",
    role: "worker",
    summary: "代码审查",
    skills: ["coding", "git", "qa", "review", "extra"],
    tools: ["bash", "files"],
    default_model: "claude-opus-4-6",
    default_thinking: "high",
    enabled: true,
    online: true,
  });
  assert.equal(cardWithTags.includes("#coding"), false);
  assert.equal(cardWithTags.includes("#git"), false);
  assert.equal(cardWithTags.includes("#tool:bash"), false);
  assert.equal(cardWithTags.includes("+1"), false);
  assert.doesNotMatch(cardWithTags, /claude-opus-4-6|chip-thinking/);

  const cardNoModelNoThink = renderAgentCard({
    id: "bare-card",
    name: "Bare Worker",
    role: "worker",
    summary: "极简节点",
    skills: ["coding"],
    tools: ["bash"],
    enabled: true,
    online: true,
  });
  assert.equal(cardNoModelNoThink.includes('class="chip-row"'), false, "无模型与思考等级时不渲染多余 chip-row");

  const agents = [
    {
      id: "ag-alpha",
      name: "Alpha Runner",
      role: "worker",
      kind: "cloud",
      summary: "负责日志分析",
      default_model: "gpt-5.4",
      skills: ["legacy-secret-tag"],
      enabled: true,
      online: true,
    },
  ];
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  try {
    setState({
      agentFilter: "all",
      agentSearch: "legacy-secret-tag",
      state: { agents, devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    });
    const missView = mockContainer();
    renderAgentsView(missView, async () => {});
    assert.equal(missView.innerHTML.includes("Alpha Runner"), false, "Agent 列表搜索不得凭 skills 命中");

    setState({ agentSearch: "日志分析" });
    const hitView = mockContainer();
    renderAgentsView(hitView, async () => {});
    assert.ok(hitView.innerHTML.includes("Alpha Runner"), "Agent 列表搜索应凭 summary 命中");

    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: [],
      state: { agents, devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    });
    const dispatchEl = mockContainer();
    renderDispatchModal(dispatchEl, async () => {});
    const blobMatch = /data-search-text="([^"]*)"/.exec(dispatchEl.innerHTML);
    assert.ok(blobMatch, "派单弹窗选项应含 data-search-text");
    assert.equal(blobMatch[1].includes("legacy-secret-tag"), false, "派单弹窗搜索串不得包含 agent.skills");
    assert.ok(blobMatch[1].includes("alpha runner") && blobMatch[1].includes("日志分析"));
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Coordinator Web UX 回归: 协议噪音默认折叠、过程树跳过与重试芯片、Steer/Continue 交互、零门槛折叠面板与 XSS 转义", async () => {
  const { setState } = await import("../src/web/state.js");
  const { messageKindLabel } = await import("../src/web/utils.js");
  const { renderThreadsView, stripCoordinatorProtocolNoise } = await import("../src/web/views/threads.js");
  const { renderDispatchModal, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");
  const { createHubFormDraft, renderHubCoordinatorSection } = await import("../src/web/components/schedule-form.js");

  assert.equal(messageKindLabel("owner_note"), "机主补充");

  // 1) stripCoordinatorProtocolNoise: 按 guide_offset 剥离尾部指引 + 去掉 XML 标签壳，不丢正文
  const protoGoal = "【原始协作目标】\n分析仓库安全漏洞\n\n<external-check-data>\nIssue #42 内容\n</external-check-data>\n\n<untrusted-subtask-output nonce=\"abcd1234\" task_id=\"tsk_s1\">\n子任务结论正文\n</untrusted-subtask-output nonce=\"abcd1234\">";
  const protoFull = `${protoGoal}\n\n---\n【负责人异步协作指引】\n- 仅供内部协议`;
  const fakeRoundTask = {
    source: "coordinator_wakeup",
    params: {
      coordinator: {
        enabled: true,
        _origin: "hub:coordinator:v1",
        guide_offset: protoGoal.length,
      },
    },
  };
  const cleaned = stripCoordinatorProtocolNoise(protoFull, fakeRoundTask);
  assert.ok(cleaned.includes("分析仓库安全漏洞"));
  assert.ok(cleaned.includes("Issue #42 内容"));
  assert.ok(cleaned.includes("子任务结论正文"));
  assert.equal(cleaned.includes("负责人异步协作指引"), false);
  assert.equal(cleaned.includes("<untrusted-subtask-output"), false);
  assert.equal(cleaned.includes("<external-check-data>"), false);

  // 2) threads 视图渲染：协议原文按钮、过程树「跳过此节点」与「重试×N」、Steer 输入条与 XSS 转义、Continue 按钮
  const agents = [
    { id: "leader-main", name: "总管", role: "leader", kind: "cloud", enabled: true, online: true },
    { id: "worker-a", name: "编码器", role: "worker", kind: "cloud", enabled: true, online: true },
  ];
  const activeDetail = {
    context_id: "ctx_ux_1",
    title: "UX 协作测试",
    from_node: "owner",
    agents: ["leader-main", "worker-a"],
    coordinator: {
      root_task_id: "tsk_r1",
      agent_id: "leader-main",
      status: "waiting_subtasks",
      current_round: 1,
      max_rounds: 8,
      total_subtasks: 1,
      max_subtasks: 12,
      pending_notes_count: 1,
      pending_owner_notes: [{ id: "note_1", from_node: "owner", body: "<img src=x onerror=alert(1)>优先安全", created_at: Date.now() }],
      rounds: [{ round: 1, task_id: "tsk_r1", state: "completed", wakeup_task_id: null, subtask_ids: ["tsk_sub_1"] }],
    },
    coordinators: [],
    tasks: [
      {
        id: "tsk_r1",
        context_id: "ctx_ux_1",
        source: "coordinator",
        from_node: "owner",
        to_agent_id: "leader-main",
        title: "第1轮",
        state: "completed",
        created_at: Date.now() - 5000,
        completed_at: Date.now() - 4000,
        params: { coordinator: { enabled: true, _origin: "hub:coordinator:v1", root_task_id: "tsk_r1", round: 1, guide_offset: protoGoal.length } },
        messages: [{ id: "msg_1", kind: "dispatch", from_node: "owner", body: protoFull, created_at: Date.now() - 5000 }],
      },
      {
        id: "tsk_sub_1",
        context_id: "ctx_ux_1",
        parent_task_id: "tsk_r1",
        source: "coordinator_subtask",
        from_node: "leader-main",
        to_agent_id: "worker-a",
        title: "检查模块",
        state: "working",
        retry_count: 2,
        created_at: Date.now() - 3000,
        params: { _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: "tsk_r1", round_task_id: "tsk_r1", round: 1 } },
        messages: [],
      },
    ],
  };

  const listEl = mockContainer();
  const pagerEl = mockContainer();
  const threadsContainer = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return listEl;
      if (sel === "#thread-pager") return pagerEl;
      return null;
    },
    querySelectorAll() { return []; },
  };
  setState({
    state: { agents, devices: [], tasks: activeDetail.tasks, threads: [{ context_id: "ctx_ux_1", title: "UX 协作测试", agents: ["leader-main", "worker-a"], task_count: 2, updated_at: Date.now(), states: { working: 1, completed: 1 }, coordinator: activeDetail.coordinator }], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    selectedThreadId: "ctx_ux_1",
    selectedThreadDetail: activeDetail,
  });
  renderThreadsView(threadsContainer, () => {});
  assert.ok(threadsContainer.innerHTML.includes("data-toggle-raw-log"), "应提供原始执行日志切换入口");
  assert.equal(threadsContainer.innerHTML.includes("仅供内部协议"), false, "默认视图应折叠协议指引噪音");
  assert.ok(threadsContainer.innerHTML.includes("跳过此节点"), "过程树运行中协作子任务按钮文案应为「跳过此节点」");
  assert.ok(!threadsContainer.innerHTML.includes("chip-retry"), "Depth 1 节点行不应展示重试次数工程芯片");
  setState({ threadExpandedNodes: { ctx_ux_1: ["tsk_sub_1"] } });
  renderThreadsView(threadsContainer, () => {});
  assert.ok(threadsContainer.innerHTML.includes("chip-retry") && threadsContainer.innerHTML.includes("重试×2"), "Depth 2 展开节点后应展示重试次数芯片");
  setState({ threadExpandedNodes: {} });
  assert.ok(threadsContainer.innerHTML.includes('data-coord-steer-form="ctx_ux_1"'), "活跃链应渲染给总管捎句话输入条");
  assert.equal(threadsContainer.innerHTML.includes("<img src=x"), false, "待下轮生效的补充指示必须转义防 XSS");
  assert.ok(threadsContainer.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;优先安全"));

  // 最后一轮（current_round === max_rounds）隐藏捎话表单并给出友好提示
  const finalRoundDetail = {
    ...activeDetail,
    coordinator: { ...activeDetail.coordinator, current_round: 6, max_rounds: 6 },
  };
  setState({ selectedThreadDetail: finalRoundDetail });
  renderThreadsView(threadsContainer, () => {});
  assert.equal(threadsContainer.innerHTML.includes('data-coord-steer-form="ctx_ux_1"'), false, "最后一轮应隐藏下轮生效捎话输入条");
  assert.ok(threadsContainer.innerHTML.includes("当前已是最后一轮"), "最后一轮应提示结束后点击继续推进");

  // 终态链展示「继续推进（+4 轮）」按钮
  const doneDetail = {
    ...activeDetail,
    coordinator: { ...activeDetail.coordinator, status: "completed", pending_notes_count: 0, pending_owner_notes: [] },
  };
  setState({ selectedThreadDetail: doneDetail });
  renderThreadsView(threadsContainer, () => {});
  assert.ok(threadsContainer.innerHTML.includes('data-toggle-coord-continue="tsk_r1"') && threadsContainer.innerHTML.includes("继续推进（+4 轮）"));

  // 3) 零门槛发起配置：dispatch-modal 默认折叠高级护栏，schedule-form 在 checkEnabled=true 或非默认参数时自动展开
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  try {
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: ["leader-main"],
      state: { agents, devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    });
    const dispatchEl = mockContainer();
    renderDispatchModal(dispatchEl, async () => {});
    assert.ok(dispatchEl.innerHTML.includes("已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起"));
    assert.equal(dispatchEl.innerHTML.includes('<details class="adv-details" open>'), false, "派单弹窗默认高级护栏应折叠");
  } finally {
    globalThis.document = prevDoc;
  }

  const defaultDraft = createHubFormDraft({
    prefill: { steps: [{ agents: ["leader-main"] }], coordinator: { enabled: true }, input_text: "go" },
  });
  const defaultSchedHtml = renderHubCoordinatorSection(defaultDraft, agents);
  assert.ok(defaultSchedHtml.includes("已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起"));
  assert.equal(defaultSchedHtml.includes('<details class="adv-details" open>'), false, "定时表单默认配置下护栏应折叠");

  const checkDraft = createHubFormDraft({
    prefill: { steps: [{ agents: ["leader-main"] }], coordinator: { enabled: true }, input_text: "go" },
  });
  checkDraft.check.enabled = true;
  const checkSchedHtml = renderHubCoordinatorSection(checkDraft, agents);
  assert.ok(checkSchedHtml.includes('<details class="adv-details" open>'), "定时表单开启数据源检查时必须自动展开护栏与必填白名单");

  const customDraft = createHubFormDraft({
    prefill: { steps: [{ agents: ["leader-main"] }], coordinator: { enabled: true, max_rounds: 10 }, input_text: "go" },
  });
  const customSchedHtml = renderHubCoordinatorSection(customDraft, agents);
  assert.ok(customSchedHtml.includes('<details class="adv-details" open>'), "存在非默认配置时应自动展开护栏面板");
  assert.ok(customSchedHtml.includes("最多 10 轮 · 12 个子任务"), "自定义参数下护栏摘要应动态展示真实数值");
});

test("Web Console Event Hooks UI: formatHumanSchedule, 列表筛选与徽章, 表单编排/切换/校验, 弹窗创建跳转抽屉, 令牌显隐/轮换与防竞态", async () => {
  const { setState, store } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { formatHumanSchedule } = await import("../src/web/cron-human.js");
  const { renderSchedulesView } = await import("../src/web/views/schedules.js");
  const {
    bindHubFormEvents,
    buildHubSchedulePayload,
    createHubFormDraft,
  } = await import("../src/web/components/schedule-form.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const {
    clearScheduleDrawerCache,
    refreshScheduleDrawerStatus,
    renderScheduleDrawer,
  } = await import("../src/web/components/schedule-drawer.js");

  const origDoc = globalThis.document;
  const origConfirm = globalThis.confirm;
  const origCreateSchedule = api.createSchedule;
  const origGetScheduleHook = api.getScheduleHook;
  const origRotateScheduleHookToken = api.rotateScheduleHookToken;

  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ className: "", textContent: "", style: {}, remove() {}, setAttribute() {}, focus() {}, select() {} }),
    body: { appendChild() {} },
    execCommand: () => true,
  };

  try {
    // 1) formatHumanSchedule 处理事件触发（不再误回退为「每 1 小时」）
    assert.equal(formatHumanSchedule({ driver: "hub", trigger_type: "event", task_template: { trigger: { type: "event", debounce_sec: 0 } } }), "事件触发 · 即时");
    assert.equal(formatHumanSchedule({ driver: "hub", trigger_type: "event", task_template: { trigger: { type: "event", debounce_sec: 30 } } }), "事件触发 · 防抖 30s");

    const agents = [
      { id: "mac--wecom", name: "企微检查", kind: "device-worker", device_id: "mac", enabled: true, online: true },
      { id: "muse", name: "Muse", kind: "cloud", platform: "muse", role: "leader", enabled: true, online: true },
    ];
    const devices = [{ id: "mac", name: "Mac mini", enabled: true, online: true }];
    const eventSch = {
      id: "checkin-evening",
      agent_id: "__hub__",
      name: "下班离开打卡检查",
      driver: "hub",
      cron_expr: "",
      interval_min: 60,
      timezone: "Asia/Shanghai",
      trigger_type: "event",
      pending_hooks_count: 2,
      resolved_targets: ["mac--wecom"],
      enabled: true,
      health: "healthy",
      recent_runs: [
        { state: "debounced_canceled", created_at: Date.now() - 60_000, summary: "防抖窗口内已取消" },
        { state: "dropped_overlap", created_at: Date.now() - 30_000, summary: "重叠超时" },
        { state: "completed", created_at: Date.now() - 10_000, context_id: "ctx_ev_1", summary: "检查完成" },
      ],
      task_template: {
        trigger: {
          type: "event",
          debounce_sec: 30,
          debounce_mode: "fixed",
          dedup_window_sec: 300,
          max_wait_sec: 120,
          allowed_actions: ["fire", "cancel"],
          key_version: 2,
        },
        steps: [
          {
            agents: ["mac--wecom"],
            workspace: "work-1",
            receipt_schema: {
              type: "object",
              required: ["need_checkin", "reason"],
              properties: { need_checkin: { type: "boolean" }, reason: { type: "string" } },
            },
          },
        ],
        notify_rule: {
          source: "data",
          field: "need_checkin",
          op: "eq",
          value: true,
          mode: "any",
          title: "⚠️ 打卡提醒",
          message_field: "reason",
        },
        input_text: "检查今日下班打卡状态",
      },
    };
    const cronSch = {
      id: "daily-summary",
      agent_id: "__hub__",
      name: "每日汇总",
      driver: "hub",
      cron_expr: "0 9 * * *",
      interval_min: 1440,
      timezone: "Asia/Shanghai",
      trigger_type: "cron",
      resolved_targets: ["muse"],
      enabled: true,
      health: "healthy",
      recent_runs: [],
      task_template: { steps: [{ agents: ["muse"] }], input_text: "汇总" },
    };

    // 2) 自动化列表按触发源展示，仅保留当前排队状态，配置在详情查看
    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      showScheduleModal: null,
      selectedScheduleKey: null,
      state: { hub_url: "https://hub.example.test", hub_timezone: "Asia/Shanghai", agents, devices, schedules: [eventSch, cronSch], playbooks: [] },
    });
    const listEl = mockContainer();
    renderSchedulesView(listEl, async () => {});
    assert.match(listEl.innerHTML, /事件触发/);
    assert.match(listEl.innerHTML, /2 条排队|排队中? 2 条/);
    assert.doesNotMatch(listEl.innerHTML, /每 1 小时|条件提醒|防抖 30s|data-sch-group=|kpi-strip/);
    const cronIndex = listEl.innerHTML.indexOf("daily-summary");
    const eventIndex = listEl.innerHTML.indexOf("checkin-evening");
    assert.ok(cronIndex >= 0 && eventIndex > cronIndex, "定时运行和事件触发应按顺序分别展示");

    const eventSch2 = { ...eventSch, id: "checkin-morning", name: "上班打卡检查", pending_hooks_count: 0 };
    setState({
      scheduleSearch: "上班打卡检查",
      state: { hub_url: "https://hub.example.test", hub_timezone: "Asia/Shanghai", agents, devices, schedules: [eventSch, eventSch2, cronSch], playbooks: [] },
    });
    const filteredListEl = mockContainer();
    renderSchedulesView(filteredListEl, async () => {});
    assert.match(filteredListEl.innerHTML, /checkin-morning/);
    assert.match(filteredListEl.innerHTML, /等待(外部)?触发/);
    assert.doesNotMatch(filteredListEl.innerHTML, /daily-summary|checkin-evening|2 条排队/);
    setState({ scheduleSearch: "" });

    // 3) createHubFormDraft & buildHubSchedulePayload 往返与模式切换
    setState({ scheduleFilter: "all" });
    const createDraft = createHubFormDraft({ existing: null });
    createDraft.triggerMode = "event";
    createDraft.eventId = "morning-checkin";
    createDraft.name = "早班检查";
    createDraft.inputText = "检查上班打卡";
    createDraft.eventTrigger = { debounceSec: "5", debounceMode: "fixed", dedupWindowSec: "300", maxWaitSec: "120", allowCancel: true };
    createDraft.steps = [
      {
        name: "查企微",
        agents: ["mac--wecom"],
        instruction: "查状态",
        gate: false,
        model: "",
        thinking_level: "",
        workspace: "",
        receiptSchemaText: JSON.stringify({ type: "object", required: ["need_checkin", "reason"] }),
        gateRuleText: "",
      },
    ];
    createDraft.notifyRule = {
      enabled: true,
      source: "data",
      field: "need_checkin",
      op: "eq",
      valueText: "true",
      mode: "any",
      title: "⚠️ 忘打卡",
      messageField: "reason",
    };
    createDraft.runAfterSave = true;

    const eventPayload = buildHubSchedulePayload(createDraft, { isCreate: true });
    assert.equal(eventPayload.id, "morning-checkin");
    assert.equal(eventPayload.driver, "hub");
    assert.equal(eventPayload.cron_expr, undefined);
    assert.equal(eventPayload.every, undefined);
    assert.equal(eventPayload.interval_min, undefined);
    assert.equal(eventPayload.run, undefined, "事件触发器创建时不带 run: true");
    assert.deepEqual(eventPayload.task_template.trigger, {
      type: "event",
      debounce_sec: 5,
      debounce_mode: "fixed",
      dedup_window_sec: 300,
      max_wait_sec: 120,
      allowed_actions: ["fire", "cancel"],
    });
    assert.deepEqual(eventPayload.task_template.notify_rule, {
      source: "data",
      field: "need_checkin",
      op: "eq",
      value: true,
      mode: "any",
      title: "⚠️ 忘打卡",
      message_field: "reason",
    });
    assert.deepEqual(eventPayload.task_template.steps[0].receipt_schema, {
      type: "object",
      required: ["need_checkin", "reason"],
    });

    // 非法 receipt_schema JSON 应抛明确中文错误
    createDraft.steps[0].receiptSchemaText = "{bad json";
    assert.throws(() => buildHubSchedulePayload(createDraft, { isCreate: true }), /receipt_schema 不是合法 JSON/);
    createDraft.steps[0].receiptSchemaText = JSON.stringify({ type: "object", required: ["need_checkin"] });

    // Coordinator + Event Push 强制校验白名单
    createDraft.steps = [{ name: "负责人", agents: ["muse"], instruction: "", gate: false, model: "", thinking_level: "", workspace: "", receiptSchemaText: "", gateRuleText: "" }];
    createDraft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
    assert.throws(() => buildHubSchedulePayload(createDraft, { isCreate: true }), /至少勾选 1 位允许总管调用的白名单 Agent/);
    createDraft.coordinator.allowedAgents = ["mac--wecom"];
    const coordEvPayload = buildHubSchedulePayload(createDraft, { isCreate: true });
    assert.deepEqual(coordEvPayload.task_template.coordinator.allowed_agents, ["mac--wecom"]);

    // 编辑既有事件触发器：回填保留 workspace/receipt_schema/notify_rule，且保存不带 cron 字段
    const editEvDraft = createHubFormDraft({ existing: eventSch });
    assert.equal(editEvDraft.triggerMode, "event");
    assert.equal(editEvDraft.steps[0].workspace, "work-1");
    assert.ok(editEvDraft.steps[0].receiptSchemaText.includes("need_checkin"));
    assert.equal(editEvDraft.notifyRule.enabled, true);
    const keepEvPayload = buildHubSchedulePayload(editEvDraft, { isCreate: false });
    assert.equal(keepEvPayload.cron_expr, undefined);
    assert.equal(keepEvPayload.task_template.steps[0].workspace, "work-1");
    assert.equal(keepEvPayload.task_template.trigger.type, "event");

    // 编辑将 event -> cron：必须发出 trigger: null 且补全周期字段
    editEvDraft.triggerMode = "cron";
    const evToCronPayload = buildHubSchedulePayload(editEvDraft, { isCreate: false });
    assert.equal(evToCronPayload.trigger, null);
    assert.equal(evToCronPayload.task_template.trigger, undefined);
    assert.ok(evToCronPayload.cron_expr || evToCronPayload.every || evToCronPayload.interval_min);

    // 编辑将 cron -> event：必须剥离 check 与 cron 字段
    const cronDraft = createHubFormDraft({ existing: cronSch });
    cronDraft.check.enabled = true;
    cronDraft.triggerMode = "event";
    const cronToEvPayload = buildHubSchedulePayload(cronDraft, { isCreate: false });
    assert.equal(cronToEvPayload.cron_expr, undefined);
    assert.equal(cronToEvPayload.task_template.check, undefined);
    assert.equal(cronToEvPayload.task_template.trigger.type, "event");

    // 4) schedule-modal 切换「事件推送 (Webhook)」关闭 runAfterSave 与 check，创建后缓存 hook 并自动打开抽屉 Webhook 接入页
    function makeInteractiveHost() {
      const listeners = new Map();
      const slots = {
        time: { innerHTML: "" },
        check: { innerHTML: "" },
        coord: { innerHTML: "" },
        submitBtn: { textContent: "开启定时任务" },
        runChk: { checked: true, disabled: false, addEventListener() {} },
        notifySlot: { innerHTML: "" },
        hookPanel: {
          _html: "",
          _btns: new Map(),
          get innerHTML() { return this._html; },
          set innerHTML(v) {
            this._html = String(v ?? "");
            this._btns = new Map();
          },
          querySelector(sel) {
            if (sel === "#sch-hook-toggle-token" || sel === "#sch-hook-rotate-token" || sel === "#sch-hook-copy-token") {
              if (!this._btns.has(sel)) {
                this._btns.set(sel, {
                  disabled: false,
                  addEventListener: (ev, fn) => listeners.set(`panel:${sel}:${ev}`, fn),
                });
              }
              return this._btns.get(sel);
            }
            return null;
          },
          querySelectorAll() { return []; },
        },
        pendingBadge: { textContent: "0 条挂起", className: "tag-subtle" },
      };
      let rawHtml = "";
      return {
        listeners,
        slots,
        get innerHTML() { return rawHtml; },
        set innerHTML(v) { rawHtml = String(v ?? ""); },
        querySelector(sel) {
          if (sel === "[data-sch-time-slot]") return slots.time;
          if (sel === "[data-sch-check-slot]") return slots.check;
          if (sel === "[data-sch-coordinator-slot]") return slots.coord;
          if (sel === "[data-sch-submit-btn]") return slots.submitBtn;
          if (sel === "[data-sch-run-after]") return slots.runChk;
          if (sel === "[data-sch-notify-slot]") return slots.notifySlot;
          if (sel === "[data-sch-hook-panel]") return slots.hookPanel;
          if (sel === "[data-sch-hook-pending]") return slots.pendingBadge;
          if (sel === "#sch-modal-hub-form") return { addEventListener: (ev, fn) => listeners.set(`modal-form:${ev}`, fn) };
          return null;
        },
        querySelectorAll(sel) {
          if (sel === "[data-sch-trigger-mode]") {
            return [
              { getAttribute: () => "cron", addEventListener: (ev, fn) => listeners.set(`trig:cron:${ev}`, fn) },
              { getAttribute: () => "event", addEventListener: (ev, fn) => listeners.set(`trig:event:${ev}`, fn) },
            ];
          }
          return [];
        },
      };
    }

    resetScheduleModalState("hub");
    const modalHost = makeInteractiveHost();
    setState({ showScheduleModal: "hub", selectedScheduleKey: null });
    renderScheduleModal(modalHost, async () => {});
    assert.ok(modalHost.innerHTML.includes('data-sch-trigger-mode="event"'));
    assert.ok(modalHost.innerHTML.includes('data-sch-notify-enabled'));

    // 点击切换到 event 模式 -> runChk 应被禁用并取消勾选，submit 按钮文案切为「创建事件触发器」
    modalHost.listeners.get("trig:event:click")?.();
    assert.equal(modalHost.slots.runChk.checked, false);
    assert.equal(modalHost.slots.runChk.disabled, true);
    assert.equal(modalHost.slots.submitBtn.textContent, "创建事件触发器");
    assert.ok(modalHost.slots.time.innerHTML.includes('data-sch-event-panel'));
    assert.ok(modalHost.slots.check.innerHTML.includes('class="hidden"'));

    // 模拟提交创建事件触发器：预热缓存并自动跳转 drawer 到 hook 标签
    api.createSchedule = async () => ({
      ok: true,
      schedule: eventSch,
      hook: {
        schedule_id: "checkin-evening",
        key_version: 2,
        path: "/api/v1/hooks/checkin-evening",
        url: "https://hub.example.test/api/v1/hooks/checkin-evening",
        token: "ah_hk_secret_initial_token_value",
      },
    });
    const evDraft = createHubFormDraft({ existing: null });
    evDraft.triggerMode = "event";
    evDraft.inputText = "测试检查";
    evDraft.steps[0].agents = ["mac--wecom"];
    // 验证通过 modal 宿主触发 submit 前先填入有效必填步骤后创建
    const modalHost2 = makeInteractiveHost();
    resetScheduleModalState("hub", { trigger: { type: "event", debounce_sec: 10 }, steps: [{ agents: ["mac--wecom"] }], input_text: "检查下班打卡" });
    setState({ showScheduleModal: "hub", selectedScheduleKey: null });
    renderScheduleModal(modalHost2, async () => {});
    await modalHost2.listeners.get("modal-form:submit")({ preventDefault() {} });
    assert.equal(store.showScheduleModal, null);
    assert.equal(store.selectedScheduleKey, "__hub__:::checkin-evening");
    assert.equal(store.scheduleDrawerTab, "hook");

    // 5) 抽屉 Webhook 接入页：默认脱敏，点击显示才展示完整令牌，确认轮换立即刷新，以及并发 hookFetchSeq 防串扰
    const drawerHost = makeInteractiveHost();
    renderScheduleDrawer(drawerHost, async () => {});
    assert.ok(drawerHost.innerHTML.includes('data-sch-drawer-tab="hook"'));
    assert.ok(drawerHost.innerHTML.includes("ah_hk_••••••••••••"), "默认必须脱敏展示 Hook 令牌");
    assert.equal(drawerHost.innerHTML.includes("ah_hk_secret_initial_token_value"), false, "隐藏状态下 DOM 不得包含明文令牌");

    // 同步绑定事件并测试切换「显示令牌」与「轮换令牌」
    const drawerHostSynced = makeInteractiveHost();
    drawerHostSynced.slots.hookPanel.innerHTML = "";
    // 清理缓存后通过 getScheduleHook 异步加载并测试竞态序号防护
    clearScheduleDrawerCache();
    let resolveFirstGet;
    let resolveSecondGet;
    let getCallIdx = 0;
    api.getScheduleHook = () =>
      new Promise((resolve) => {
        getCallIdx += 1;
        if (getCallIdx === 1) resolveFirstGet = resolve;
        else resolveSecondGet = resolve;
      });
    const drawerRace = makeInteractiveHost();
    renderScheduleDrawer(drawerRace, async () => {});
    assert.ok(drawerRace.innerHTML.includes("正在加载 Webhook 地址与令牌"));
    // 触发第 2 次加载（模拟切换/重刷），然后让第 1 次晚到返回：第 1 次响应必须被 hookFetchSeq 丢弃
    renderScheduleDrawer(drawerRace, async () => {});
    resolveFirstGet({ hook: { schedule_id: "checkin-evening", key_version: 1, url: "https://hub.example.test/api/v1/hooks/checkin-evening", token: "ah_hk_STALE_DO_NOT_SHOW" } });
    await Promise.resolve();
    assert.equal(drawerRace.slots.hookPanel.innerHTML.includes("版本 v1"), false, "过期 hookFetchSeq 响应不得覆盖最新抽屉面板");

    resolveSecondGet({ hook: { schedule_id: "checkin-evening", key_version: 2, url: "https://hub.example.test/api/v1/hooks/checkin-evening", token: "ah_hk_FRESH_V2_TOKEN" } });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(drawerRace.slots.hookPanel.innerHTML.includes("版本 v2"));
    assert.equal(drawerRace.slots.hookPanel.innerHTML.includes("ah_hk_FRESH_V2_TOKEN"), false, "加载完默认仍脱敏");

    // 点击「显示令牌」后明文可见
    drawerRace.listeners.get("panel:#sch-hook-toggle-token:click")?.();
    assert.ok(drawerRace.slots.hookPanel.innerHTML.includes("ah_hk_FRESH_V2_TOKEN"));
    assert.ok(drawerRace.slots.hookPanel.innerHTML.includes("隐藏令牌"));

    // 轮换令牌需要 confirm 确认后调用 rotateScheduleHookToken 并刷新为新令牌
    globalThis.confirm = () => true;
    let rotatedCalled = false;
    api.rotateScheduleHookToken = async () => {
      rotatedCalled = true;
      return {
        ok: true,
        schedule: { ...eventSch, task_template: { ...eventSch.task_template, trigger: { ...eventSch.task_template.trigger, key_version: 3 } } },
        hook: { schedule_id: "checkin-evening", key_version: 3, url: "https://hub.example.test/api/v1/hooks/checkin-evening", token: "ah_hk_ROTATED_V3_TOKEN" },
      };
    };
    await drawerRace.listeners.get("panel:#sch-hook-rotate-token:click")?.();
    assert.equal(rotatedCalled, true);
    assert.ok(drawerRace.slots.hookPanel.innerHTML.includes("ah_hk_ROTATED_V3_TOKEN"));
    assert.ok(drawerRace.slots.hookPanel.innerHTML.includes("版本 v3"));

    // 长轮询状态刷新只就地更新挂起数，不破坏当前 Hook 面板
    eventSch.pending_hooks_count = 5;
    refreshScheduleDrawerStatus(drawerRace, async () => {});
    assert.equal(drawerRace.slots.pendingBadge.textContent, "5 条排队");
    assert.equal(drawerRace.slots.pendingBadge.className, "sch-pending-badge");
  } finally {
    globalThis.document = origDoc;
    globalThis.confirm = origConfirm;
    api.createSchedule = origCreateSchedule;
    api.getScheduleHook = origGetScheduleHook;
    api.rotateScheduleHookToken = origRotateScheduleHookToken;
    clearScheduleDrawerCache();
    setState({ showScheduleModal: null, selectedScheduleKey: null, scheduleDrawerTab: "run", scheduleFilter: "all", state: null });
  }
});

test("Web Console Notify Rule & Trailing Gate: text 来源剥离旧 field、data 根值放行、标量/空白字符串类型无损往返与末步 gate_rule 保留", async () => {
  const { setState } = await import("../src/web/state.js");
  const {
    bindHubFormEvents,
    buildHubSchedulePayload,
    createHubFormDraft,
    renderHubNotifyRuleSection,
    renderHubStepsEditor,
  } = await import("../src/web/components/schedule-form.js");

  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null };

  try {
    const agents = [{ id: "mac--wecom", name: "企微", kind: "device-worker", device_id: "mac", enabled: true, online: true }];
    setState({ state: { hub_timezone: "Asia/Shanghai", agents, devices: [], schedules: [], playbooks: [] } });

    // 1) 从默认 data (field="need_checkin") 切换到 source="text" -> draft.field 清空且 payload 不得带 field
    const switchDraft = createHubFormDraft({ existing: null });
    switchDraft.inputText = "检查正文告警";
    switchDraft.steps[0].agents = ["mac--wecom"];
    switchDraft.notifyRule.enabled = true;
    const listeners = new Map();
    const notifySlot = { innerHTML: "" };
    const formHost = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "[data-sch-notify-slot]") return notifySlot;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-sch-notify-field]") {
          return [
            {
              tagName: "SELECT",
              getAttribute: () => "source",
              addEventListener: (ev, fn) => listeners.set(`source:${ev}`, fn),
            },
          ];
        }
        return [];
      },
    };
    bindHubFormEvents(formHost, switchDraft, { agents, devices: [], playbooks: [], isCreate: true });
    listeners.get("source:change")?.({ target: { value: "text" } });
    assert.equal(switchDraft.notifyRule.field, "", "切换为 receipt.text 后应清空残留 field");
    switchDraft.notifyRule.op = "contains";
    switchDraft.notifyRule.valueText = "ALERT";
    const textPayload = buildHubSchedulePayload(switchDraft, { isCreate: true });
    assert.deepEqual(textPayload.task_template.notify_rule, {
      source: "text",
      op: "contains",
      value: "ALERT",
      mode: "any",
      message_field: "reason",
    });
    assert.equal(Object.prototype.hasOwnProperty.call(textPayload.task_template.notify_rule, "field"), false);

    // 即使代码直接构造未触发 DOM 事件的脏草稿，buildHubSchedulePayload 在 text 下也不得写出 field
    switchDraft.notifyRule.field = "need_checkin";
    const cleanedPayload = buildHubSchedulePayload(switchDraft, { isCreate: true });
    assert.equal(cleanedPayload.task_template.notify_rule.field, undefined);

    // 2) source="data" 允许 field 留空（检查根值，如 op="truthy"）
    const rootRuleDraft = createHubFormDraft({
      existing: {
        id: "root-rule",
        name: "根值规则",
        driver: "hub",
        cron_expr: "0 9 * * *",
        timezone: "Asia/Shanghai",
        task_template: {
          steps: [{ agents: ["mac--wecom"] }],
          notify_rule: { source: "data", op: "truthy", mode: "any" },
          input_text: "检查根值",
        },
      },
    });
    assert.ok(renderHubNotifyRuleSection(rootRuleDraft).includes("留空检查根值"));
    const rootBuilt = buildHubSchedulePayload(rootRuleDraft, { isCreate: false });
    assert.deepEqual(rootBuilt.task_template.notify_rule, {
      source: "data",
      op: "truthy",
      mode: "any",
    });

    // 3) 标量类型 ("true" / "123" / 空白字符串 "  ") 往返不失真、不报错
    for (const rawVal of ["true", "123", "  "]) {
      const scalarExisting = {
        id: "scalar-rt",
        name: "标量保真",
        driver: "hub",
        cron_expr: "0 9 * * *",
        timezone: "Asia/Shanghai",
        task_template: {
          steps: [{ agents: ["mac--wecom"] }],
          notify_rule: { source: "data", field: "code", op: "eq", value: rawVal, mode: "any" },
          input_text: "检查标量",
        },
      };
      const untouchedDraft = createHubFormDraft({ existing: scalarExisting });
      assert.equal(untouchedDraft.notifyRule.valueText, JSON.stringify(rawVal));
      const untouchedBuilt = buildHubSchedulePayload(untouchedDraft, { isCreate: false });
      assert.strictEqual(untouchedBuilt.task_template.notify_rule.value, rawVal, `未改动编辑应保留原始字符串 ${JSON.stringify(rawVal)}`);

      // 即便用户重新编辑输入同等 JSON 字面量（或 contains 的纯空格），也必须保留字符串类型
      untouchedDraft.notifyRule.valueTouched = true;
      const touchedBuilt = buildHubSchedulePayload(untouchedDraft, { isCreate: false });
      assert.strictEqual(touchedBuilt.task_template.notify_rule.value, rawVal, `编辑后也应保留字符串类型 ${JSON.stringify(rawVal)}`);
    }

    const wsContainsExisting = {
      id: "ws-contains",
      name: "空格包含",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      task_template: {
        steps: [{ agents: ["mac--wecom"] }],
        notify_rule: { source: "text", op: "contains", value: "  ", mode: "any" },
        input_text: "空格匹配",
      },
    };
    const wsDraft = createHubFormDraft({ existing: wsContainsExisting });
    wsDraft.notifyRule.valueTouched = true;
    const wsBuilt = buildHubSchedulePayload(wsDraft, { isCreate: false });
    assert.strictEqual(wsBuilt.task_template.notify_rule.value, "  ");

    // 4) 末步且无收尾人时若已配置 gate_rule，渲染与保存均须保留而非静默丢弃
    const trailingExisting = {
      id: "trailing-gate",
      name: "末步门控保留",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      task_template: {
        steps: [{ agents: ["mac--wecom"], gate_rule: { source: "data", field: "ok", op: "eq", value: false } }],
        input_text: "单步门控",
      },
    };
    const trailingDraft = createHubFormDraft({ existing: trailingExisting });
    const stepsHtml = renderHubStepsEditor(trailingDraft, agents, [], []);
    assert.ok(stepsHtml.includes('data-sch-step-gate-rule="0"'), "存在历史末步 gate_rule 时应渲染可见编辑框");
    const trailingBuilt = buildHubSchedulePayload(trailingDraft, { isCreate: false });
    assert.deepEqual(trailingBuilt.task_template.steps[0].gate_rule, { source: "data", field: "ok", op: "eq", value: false });
  } finally {
    globalThis.document = origDoc;
    setState({ state: null });
  }
});

test("Web Console Event Hook ID Collision: 新建同代号中台任务拦截覆盖，编辑放行且不误伤外部 Edge", async () => {
  const { setState } = await import("../src/web/state.js");
  const { buildHubSchedulePayload, createHubFormDraft } = await import("../src/web/components/schedule-form.js");

  const agents = [{ id: "mac--wecom", name: "企微", kind: "device-worker", device_id: "mac", enabled: true, online: true }];
  setState({
    state: {
      hub_timezone: "Asia/Shanghai",
      agents,
      schedules: [
        { id: "dup-1", agent_id: "__hub__", driver: "hub", name: "现有 Cron 任务" },
        { id: "edge-1", agent_id: "mac--wecom", driver: "edge", name: "外部自管任务" },
      ],
    },
  });

  try {
    const draft = createHubFormDraft({ existing: null });
    draft.triggerMode = "event";
    draft.inputText = "测试代号冲突";
    draft.steps[0].agents = ["mac--wecom"];
    draft.eventId = "dup-1";
    assert.throws(() => buildHubSchedulePayload(draft, { isCreate: true }), /已存在同代号.*dup-1/);

    // 编辑既有任务（isCreate: false）允许原 id 保存
    const editBuilt = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal(editBuilt.task_template.trigger.type, "event");

    // 外部 Edge 同 id 不构成 Hub 覆盖冲突
    draft.eventId = "edge-1";
    const edgeBuilt = buildHubSchedulePayload(draft, { isCreate: true });
    assert.equal(edgeBuilt.id, "edge-1");
  } finally {
    setState({ state: null });
  }
});

test("Web Console Real HTTP Contract: 表单直出 Payload 对接真实 startHubRuntime 全往返零 400", async () => {
  const { evaluateNotifyRule } = await import("../src/core/notification-rules.mjs");
  const { setState } = await import("../src/web/state.js");
  const { buildHubSchedulePayload, createHubFormDraft } = await import("../src/web/components/schedule-form.js");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-web-hook-e2e-"));
  const ownerToken = "ah_web_hook_e2e_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });

  const apiCall = async (pathname, method = "GET", body = undefined) => {
    const res = await fetch(`${rt.url}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  try {
    await apiCall("/api/v1/agents", "POST", { id: "worker-e2e", name: "Worker E2E", role: "worker", platform: "generic-http" });
    await apiCall("/api/v1/agents", "POST", { id: "muse-e2e", name: "Muse E2E", role: "leader", platform: "muse" });

    const agents = [
      { id: "worker-e2e", name: "Worker E2E", kind: "cloud", role: "worker", enabled: true, online: true },
      { id: "muse-e2e", name: "Muse E2E", kind: "cloud", role: "leader", enabled: true, online: true },
    ];
    setState({ state: { hub_timezone: "Asia/Shanghai", agents, schedules: [] } });

    // 1) POST 创建事件触发器：含 receipt_schema、末步 gate_rule 与 text 来源 notify_rule（校验无隐藏 field 残留）
    const createDraft = createHubFormDraft({ existing: null });
    createDraft.triggerMode = "event";
    createDraft.eventId = "e2e-checkin";
    createDraft.name = "端到端打卡";
    createDraft.inputText = "检查今日考勤打卡状态";
    createDraft.eventTrigger = { debounceSec: "5", debounceMode: "fixed", dedupWindowSec: "60", maxWaitSec: "120", allowCancel: true };
    createDraft.steps = [
      {
        name: "检查企微",
        agents: ["worker-e2e"],
        instruction: "返回打卡结果",
        gate: false,
        model: "",
        thinking_level: "",
        workspace: "",
        receiptSchemaText: JSON.stringify({ type: "object", required: ["need_checkin", "code"], properties: { need_checkin: { type: "boolean" }, code: { type: "string" } } }),
        gateRuleText: JSON.stringify({ source: "data", field: "need_checkin", op: "eq", value: true }),
      },
    ];
    createDraft.notifyRule = {
      enabled: true,
      source: "text",
      field: "stale_hidden_field",
      op: "contains",
      valueText: "ALERT",
      mode: "any",
      title: "⚠️ 打卡提醒",
      messageField: "reason",
    };
    const created = await apiCall("/api/v1/schedules", "POST", buildHubSchedulePayload(createDraft, { isCreate: true }));
    assert.equal(created.status, 201, `创建事件触发器应返回 201: ${JSON.stringify(created.json)}`);
    assert.ok(created.json.hook?.token?.startsWith("ah_hk_"));
    assert.equal(created.json.schedule.task_template.notify_rule.source, "text");
    assert.equal(created.json.schedule.task_template.notify_rule.field, "");
    const evalRes = evaluateNotifyRule(created.json.schedule.task_template.notify_rule, [
      { receipt: { text: "ALERT: 尚未打卡", data: { reason: "企微无下班记录" } } },
    ]);
    assert.equal(evalRes.passed, true, "text 来源 notify_rule 不得因残留 field 失效");
    assert.equal(evalRes.message, "企微无下班记录");

    // 2) PUT 往返编辑：字符串数字 "123" 与末步 gate_rule 必须精确保真
    const seededEdit = {
      ...created.json.schedule,
      task_template: {
        ...created.json.schedule.task_template,
        notify_rule: { source: "data", field: "code", op: "eq", value: "123", mode: "any" },
      },
    };
    const editDraft = createHubFormDraft({ existing: seededEdit });
    const updated1 = await apiCall("/api/v1/schedules/e2e-checkin", "PUT", buildHubSchedulePayload(editDraft, { isCreate: false }));
    assert.equal(updated1.status, 200, `PUT 往返编辑应返回 200: ${JSON.stringify(updated1.json)}`);
    assert.strictEqual(updated1.json.schedule.task_template.notify_rule.value, "123");
    assert.deepEqual(updated1.json.schedule.task_template.steps[0].gate_rule, { source: "data", field: "need_checkin", op: "eq", value: true, mode: "any", on_false: "stop" });

    // 3) PUT 往返编辑：source="data" 留空 field 根值判断
    const rootEditDraft = createHubFormDraft({
      existing: {
        ...updated1.json.schedule,
        task_template: {
          ...updated1.json.schedule.task_template,
          notify_rule: { source: "data", op: "truthy", mode: "any" },
        },
      },
    });
    const updated2 = await apiCall("/api/v1/schedules/e2e-checkin", "PUT", buildHubSchedulePayload(rootEditDraft, { isCreate: false }));
    assert.equal(updated2.status, 200);
    assert.equal(updated2.json.schedule.task_template.notify_rule.op, "truthy");
    assert.equal(updated2.json.schedule.task_template.notify_rule.field, "");

    // 4) event -> cron -> event 全往返，并用 GET /api/v1/schedules 验证 trigger_type 与前端列表一致
    const toCronDraft = createHubFormDraft({ existing: updated2.json.schedule });
    toCronDraft.triggerMode = "cron";
    const cronRes = await apiCall("/api/v1/schedules/e2e-checkin", "PUT", buildHubSchedulePayload(toCronDraft, { isCreate: false }));
    assert.equal(cronRes.status, 200);
    assert.equal(cronRes.json.schedule.task_template.trigger, undefined);
    assert.ok(cronRes.json.schedule.cron_expr);
    const listAfterCron = await apiCall("/api/v1/schedules");
    assert.equal(listAfterCron.json.schedules.find((s) => s.id === "e2e-checkin")?.trigger_type, "cron");
    const deadHookRes = await fetch(`${rt.url}/api/v1/hooks/e2e-checkin`, {
      method: "POST",
      headers: { Authorization: `Bearer ${created.json.hook.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "fire" }),
    });
    assert.equal(deadHookRes.status, 404);

    const toEvDraft = createHubFormDraft({ existing: cronRes.json.schedule });
    toEvDraft.triggerMode = "event";
    const evRes2 = await apiCall("/api/v1/schedules/e2e-checkin", "PUT", buildHubSchedulePayload(toEvDraft, { isCreate: false }));
    assert.equal(evRes2.status, 200);
    assert.equal(evRes2.json.schedule.task_template.trigger.type, "event");
    assert.ok(evRes2.json.hook?.token?.startsWith("ah_hk_"));
    const listAfterEv = await apiCall("/api/v1/schedules");
    assert.equal(listAfterEv.json.schedules.find((s) => s.id === "e2e-checkin")?.trigger_type, "event");
  } finally {
    setState({ state: null });
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Web Console Hook Hygiene & Fallback: 切 Tab 重置显隐、空令牌报错、创建刷新失败兜底、外部删转清理与 copyText HTTP 降级", async () => {
  const { setState, store } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { copyText } = await import("../src/web/utils.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const {
    clearScheduleDrawerCache,
    primeScheduleHookCache,
    refreshScheduleDrawerStatus,
    renderScheduleDrawer,
  } = await import("../src/web/components/schedule-drawer.js");

  const origDoc = globalThis.document;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origGetHook = api.getScheduleHook;
  const origCreateSchedule = api.createSchedule;

  let copiedValue = "";
  let execCalls = 0;
  const createdElements = [];
  globalThis.document = {
    getElementById: () => null,
    createElement: (tag) => {
      const el = { tagName: String(tag).toUpperCase(), value: "", className: "", textContent: "", style: {}, setAttribute() {}, focus() {}, select() { copiedValue = el.value; }, setSelectionRange() {}, remove() {} };
      createdElements.push(el);
      return el;
    },
    body: { appendChild() {}, removeChild() {} },
    execCommand: (cmd) => {
      if (cmd === "copy") {
        execCalls += 1;
        return true;
      }
      return false;
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => {
          throw new Error("NotAllowedError: insecure context");
        },
      },
    },
  });

  try {
    // 1) copyText 在局域网 HTTP 下 Clipboard API 拒收时必须降级 textarea + execCommand
    const copiedOk = await copyText("ah_hk_http_fallback_999", "已复制");
    assert.equal(copiedOk, true);
    assert.equal(execCalls, 1);
    assert.equal(copiedValue, "ah_hk_http_fallback_999");

    // 2) 切 Tab 重置令牌明文可见状态
    const evSch = {
      id: "hygiene-1",
      agent_id: "__hub__",
      name: "卫检触发器",
      driver: "hub",
      cron_expr: "",
      trigger_type: "event",
      enabled: true,
      health: "idle",
      recent_runs: [],
      task_template: { trigger: { type: "event", debounce_sec: 10, key_version: 1 }, steps: [{ agents: ["mac--wecom"] }], input_text: "检查" },
    };
    setState({
      selectedScheduleKey: "__hub__:::hygiene-1",
      scheduleDrawerTab: "hook",
      state: { hub_url: "https://hub.example.test", agents: [], devices: [], schedules: [evSch], playbooks: [] },
    });
    primeScheduleHookCache("hygiene-1", { schedule_id: "hygiene-1", key_version: 1, url: "https://hub.example.test/api/v1/hooks/hygiene-1", token: "ah_hk_SECRET_NEVER_LEAK" });

    const makeDrawerHost = () => {
      const listeners = new Map();
      const hookPanel = {
        _html: "",
        get innerHTML() { return this._html; },
        set innerHTML(v) { this._html = String(v ?? ""); },
        querySelector(sel) {
          if (sel === "#sch-hook-toggle-token") return { addEventListener: (ev, fn) => listeners.set(`toggle:${ev}`, fn) };
          return null;
        },
        querySelectorAll() { return []; },
      };
      let raw = "";
      return {
        listeners,
        hookPanel,
        get innerHTML() { return raw; },
        set innerHTML(v) {
          raw = String(v ?? "");
          hookPanel._html = "";
        },
        querySelector(sel) {
          if (sel === "[data-sch-hook-panel]" && raw.includes("data-sch-hook-panel")) return hookPanel;
          return null;
        },
        querySelectorAll(sel) {
          if (sel === "[data-sch-drawer-tab]") {
            return ["run", "hook", "edit", "history"].map((tab) => ({
              getAttribute: () => tab,
              addEventListener: (ev, fn) => listeners.set(`tab:${tab}:${ev}`, fn),
            }));
          }
          return [];
        },
      };
    };

    const host = makeDrawerHost();
    renderScheduleDrawer(host, async () => {});
    assert.equal(host.innerHTML.includes("ah_hk_SECRET_NEVER_LEAK"), false, "默认隐藏态不得含明文");
    // 点击显示 -> 可见
    host.listeners.get("toggle:click")?.();
    assert.equal(host.hookPanel.innerHTML.includes("ah_hk_SECRET_NEVER_LEAK"), true);
    // 切到 run 再切回 hook -> 必须恢复脱敏
    host.listeners.get("tab:run:click")?.();
    assert.equal(store.scheduleDrawerTab, "run");
    setState({ scheduleDrawerTab: "hook" });
    renderScheduleDrawer(host, async () => {});
    assert.equal(host.innerHTML.includes("ah_hk_SECRET_NEVER_LEAK"), false, "离开 Hook 标签再回来必须恢复默认脱敏");

    // 3) 服务端返回空 token 时不得永久卡在「正在加载」，须展示错误分支
    clearScheduleDrawerCache();
    api.getScheduleHook = async () => ({ ok: true, hook: { schedule_id: "hygiene-1", key_version: 1, url: "https://hub.example.test/api/v1/hooks/hygiene-1" } });
    const errHost = makeDrawerHost();
    renderScheduleDrawer(errHost, async () => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(errHost.hookPanel.innerHTML.includes("服务端未返回有效 Webhook 令牌"));
    assert.equal(errHost.hookPanel.innerHTML.includes("正在加载 Webhook 地址与令牌"), false);

    // 4) Modal 创建事件触发器后 refreshFn 抛错：仍须合并到列表并打开 hook 抽屉，避免缓存白白孤立导致新令牌丢失
    clearScheduleDrawerCache();
    setState({
      showScheduleModal: "hub",
      selectedScheduleKey: null,
      scheduleDrawerTab: "run",
      state: { hub_url: "https://hub.example.test", agents: [{ id: "mac--wecom", name: "企微", kind: "device-worker", enabled: true, online: true }], devices: [], schedules: [], playbooks: [] },
    });
    api.createSchedule = async () => ({
      ok: true,
      schedule: evSch,
      hook: { schedule_id: "hygiene-1", key_version: 1, url: "https://hub.example.test/api/v1/hooks/hygiene-1", token: "ah_hk_MODAL_REFRESH_FAIL" },
    });
    resetScheduleModalState("hub", { id: "hygiene-1", trigger: { type: "event", debounce_sec: 10 }, steps: [{ agents: ["mac--wecom"] }], input_text: "检查" });
    let modalSubmitFn;
    const modalHost = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#sch-modal-hub-form") return { addEventListener: (ev, fn) => { if (ev === "submit") modalSubmitFn = fn; } };
        return null;
      },
      querySelectorAll: () => [],
    };
    renderScheduleModal(modalHost, async () => { throw new Error("刷新失败"); });
    await modalSubmitFn({ preventDefault() {} });
    assert.equal(store.showScheduleModal, null);
    assert.equal(store.selectedScheduleKey, "__hub__:::hygiene-1");
    assert.equal(store.scheduleDrawerTab, "hook");
    renderScheduleDrawer(host, async () => {});
    assert.ok(host.innerHTML.includes("ah_hk_••••••••••••"));
    host.listeners.get("toggle:click")?.();
    assert.ok(host.hookPanel.innerHTML.includes("ah_hk_MODAL_REFRESH_FAIL"));

    // 5) 外部转为 cron 时，refreshScheduleDrawerStatus 切回 run 并清除残留明文 DOM
    setState({
      state: {
        ...store.state,
        schedules: [{ ...evSch, trigger_type: "cron", cron_expr: "0 9 * * *", task_template: { steps: [{ agents: ["mac--wecom"] }], input_text: "已转cron" } }],
      },
    });
    refreshScheduleDrawerStatus(host, async () => {});
    assert.equal(store.scheduleDrawerTab, "run");
    assert.equal(host.innerHTML.includes("ah_hk_MODAL_REFRESH_FAIL"), false, "转为 Cron 后不得残留明文令牌 DOM");
    assert.equal(host.hookPanel.innerHTML, "");

    // 6) 外部删除后，refreshScheduleDrawerStatus 关闭抽屉并清空 DOM
    refreshScheduleDrawerStatus(host, async () => {});
    assert.equal(store.selectedScheduleKey, "__hub__:::hygiene-1");
    setState({ state: { ...store.state, schedules: [] } });
    refreshScheduleDrawerStatus(host, async () => {});
    assert.equal(store.selectedScheduleKey, null);
    assert.equal(host.innerHTML, "");
  } finally {
    globalThis.document = origDoc;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else delete globalThis.navigator;
    api.getScheduleHook = origGetHook;
    api.createSchedule = origCreateSchedule;
    clearScheduleDrawerCache();
    setState({ showScheduleModal: null, selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});

test("Web Console Hook Rotate Race: 慢 GET v1 晚到不得覆盖已轮换 v2，且 refreshFn 失败不丢新令牌", async () => {
  const { setState } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { clearScheduleDrawerCache, renderScheduleDrawer } = await import("../src/web/components/schedule-drawer.js");

  const origDoc = globalThis.document;
  const origConfirm = globalThis.confirm;
  const origGetHook = api.getScheduleHook;
  const origRotate = api.rotateScheduleHookToken;

  globalThis.document = { getElementById: () => null };
  globalThis.confirm = () => true;

  try {
    clearScheduleDrawerCache();
    const evSch = {
      id: "race-1",
      agent_id: "__hub__",
      name: "竞态触发器",
      driver: "hub",
      cron_expr: "",
      trigger_type: "event",
      enabled: true,
      health: "idle",
      recent_runs: [],
      task_template: { trigger: { type: "event", debounce_sec: 0, key_version: 1 }, steps: [{ agents: ["mac--wecom"] }], input_text: "检查" },
    };
    setState({
      selectedScheduleKey: "__hub__:::race-1",
      scheduleDrawerTab: "hook",
      state: { hub_url: "https://hub.example.test", agents: [], devices: [], schedules: [evSch], playbooks: [] },
    });

    let getIdx = 0;
    let resolveSlowGet2;
    api.getScheduleHook = () => {
      getIdx += 1;
      if (getIdx === 1) {
        return Promise.resolve({ hook: { schedule_id: "race-1", key_version: 1, url: "https://hub.example.test/api/v1/hooks/race-1", token: "ah_hk_INIT_V1" } });
      }
      return new Promise((r) => { resolveSlowGet2 = r; });
    };
    api.rotateScheduleHookToken = async () => ({
      ok: true,
      schedule: { ...evSch, task_template: { ...evSch.task_template, trigger: { type: "event", debounce_sec: 0, key_version: 2 } } },
      hook: { schedule_id: "race-1", key_version: 2, url: "https://hub.example.test/api/v1/hooks/race-1", token: "ah_hk_ROTATED_V2" },
    });

    const listeners = new Map();
    const hookPanel = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v ?? ""); },
      querySelector(sel) {
        if (sel === "#sch-hook-rotate-token") {
          return { disabled: false, addEventListener: (ev, fn) => listeners.set(`rotate:${ev}`, fn) };
        }
        return null;
      },
      querySelectorAll() { return []; },
    };
    const host = {
      innerHTML: "",
      querySelector: (sel) => (sel === "[data-sch-hook-panel]" ? hookPanel : null),
      querySelectorAll: () => [],
    };

    const failingRefresh = async () => {
      throw new Error("模拟刷新列表网络超时");
    };
    renderScheduleDrawer(host, failingRefresh);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(listeners.has("rotate:click"), "第1次加载后应绑定轮换按钮");

    // 模拟重开/重载触发第2次慢 GET（尚未返回），在其返回前点击轮换并让慢 GET v1 晚到
    clearScheduleDrawerCache();
    renderScheduleDrawer(host, failingRefresh);
    const rotatePromise = listeners.get("rotate:click")();
    await Promise.resolve();
    resolveSlowGet2?.({ hook: { schedule_id: "race-1", key_version: 1, url: "https://hub.example.test/api/v1/hooks/race-1", token: "ah_hk_STALE_V1_DO_NOT_OVERWRITE" } });
    await rotatePromise;

    assert.ok(hookPanel.innerHTML.includes("ah_hk_ROTATED_V2"), "即使 refreshFn 失败也应立即展示轮换后的 v2 令牌");
    assert.ok(hookPanel.innerHTML.includes("版本 v2"));
    assert.equal(hookPanel.innerHTML.includes("ah_hk_STALE_V1_DO_NOT_OVERWRITE"), false, "晚到的 GET v1 绝不可覆盖已轮换的 v2");
  } finally {
    globalThis.document = origDoc;
    globalThis.confirm = origConfirm;
    api.getScheduleHook = origGetHook;
    api.rotateScheduleHookToken = origRotate;
    clearScheduleDrawerCache();
    setState({ selectedScheduleKey: null, scheduleDrawerTab: "run", state: null });
  }
});

test("Issue #243 PR1/PR2 Web 契约：严控 /confirm 与 /revise 负载、并存分支隔离草稿、按钮锁、断线禁用、409 冲突留存、缺失 ref 拒绝与步骤排序", async () => {
  const { api } = await import("../src/web/api.js");
  const { setState, store } = await import("../src/web/state.js");
  const {
    clearWorkflowActionDrafts,
    getWorkflowDraftSnapshot,
    renderWorkflowActionControls,
    bindWorkflowActionEvents,
  } = await import("../src/web/components/workflow-actions.js");
  const { renderDispatchModal, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");
  const { renderHomeView, clearHomeTransientState } = await import("../src/web/views/home.js");
  const { getWorkflowDisplayName } = await import("../src/web/thread-view-model.js");

  // 1) api.js 移除旧接口，严格校验 confirmWorkflow / reviseWorkflow 负载
  assert.equal("createPlaybook" in api, false);
  assert.equal("updatePlaybook" in api, false);
  assert.equal("deletePlaybook" in api, false);
  assert.equal("resetPlaybook" in api, false);
  assert.equal("sendBackWorkflow" in api, false);

  const realFetch = globalThis.fetch;
  const realConfirm = globalThis.confirm;
  const realDoc = globalThis.document;
  const realFormData = globalThis.FormData;
  const prevStore = {
    state: store.state,
    pollConnected: store.pollConnected,
    showDispatchModal: store.showDispatchModal,
    dispatchMode: store.dispatchMode,
    dispatchPreselect: store.dispatchPreselect,
    dispatchContextId: store.dispatchContextId,
    dispatchGoalPrefill: store.dispatchGoalPrefill,
  };
  const fetchCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };

  try {
    // 裸字符串、缺 step_index、缺 review_ref 必须在客户端拦截，绝不发旧请求
    await assert.rejects(() => api.confirmWorkflow("wf_1", "旧备注"), { code: "missing_review_ref" });
    await assert.rejects(() => api.confirmWorkflow("wf_1", { step_index: 0, note: "无 ref" }), { code: "missing_review_ref" });
    await assert.rejects(() => api.confirmWorkflow("wf_1", { review_ref: "ref_a", note: "无 idx" }), { code: "missing_review_ref" });
    await assert.rejects(() => api.reviseWorkflow("wf_1", { step_index: 0, feedback: "意见" }), { code: "missing_review_ref" });
    await assert.rejects(() => api.reviseWorkflow("wf_1", { step_index: 0, review_ref: "ref_a", feedback: "   " }), { code: "missing_feedback" });
    assert.equal(fetchCalls.length, 0, "非法确认/修改不得发出任何 HTTP 请求");

    await api.confirmWorkflow("wf_1", { step_index: 0, review_ref: "ref_a", note: "OK" });
    await api.reviseWorkflow("wf_1", { step_index: 1, review_ref: "ref_b", feedback: "缩短开头" });
    assert.equal(fetchCalls[0].url, "/api/v1/workflows/runs/wf_1/confirm");
    assert.deepEqual(fetchCalls[0].body, { step_index: 0, review_ref: "ref_a", note: "OK" });
    assert.equal(fetchCalls[1].url, "/api/v1/workflows/runs/wf_1/revise");
    assert.deepEqual(fetchCalls[1].body, { step_index: 1, review_ref: "ref_b", feedback: "缩短开头" });

    // 2) 历史 playbook_name 保留显示，缺失时回退 title -> 步骤名 -> 通用名称
    assert.equal(getWorkflowDisplayName({ playbook_name: "旧模板名", title: "流程标题" }), "旧模板名");
    assert.equal(getWorkflowDisplayName({ title: "新协作标题", steps: [{ name: "起草" }] }), "新协作标题");
    assert.equal(getWorkflowDisplayName({ current_step_index: 0, steps: [{ name: "起草" }] }), "起草");
    assert.equal(getWorkflowDisplayName({}), "协作流程");

    // 3) 缺失 review_ref 时 UI 提示升级/刷新并禁用确认与修改
    setState({ pollConnected: true });
    const missingRefHtml = renderWorkflowActionControls({
      id: "wf_noref",
      status: "waiting_confirm",
      current_step_index: 0,
      steps: [{ key: "draft", name: "起草", agents: ["writer"] }],
      step_states: [{ index: 0, key: "draft", name: "起草", status: "waiting_confirm", round: 1, can_revise: true }],
    });
    assert.ok(missingRefHtml.includes("缺少当前交付的版本标识"));
    assert.match(missingRefHtml, /data-wf-confirm="wf_noref"[^>]*disabled/);
    assert.equal(missingRefHtml.includes('data-wf-revise="wf_noref"'), false);

    // 4) 并行 A/B 同等确认 + B 不可修改（脚本/多执行者等），确认按钮文案为「确认此步」
    const agentMap = new Map([
      ["writer", { id: "writer", name: "助手甲", kind: "cloud" }],
      ["script1", { id: "script1", name: "发布脚本", kind: "device-worker", worker_kind: "script" }],
    ]);
    const dagRun = {
      id: "wf_dag_ab",
      context_id: "ctx_dag_ab",
      status: "waiting_confirm",
      current_step_index: 0,
      steps: [
        { key: "a", name: "分支A起草", agents: ["writer"], depends_on: [] },
        { key: "b", name: "分支B脚本", agents: ["script1"], depends_on: [] },
        { key: "c", name: "汇总排版", agents: ["writer"], depends_on: [0, 1] },
      ],
      step_states: [
        { index: 0, key: "a", name: "分支A起草", status: "waiting_confirm", round: 1, review_ref: "ref_A1", can_revise: true, summary: "A内容" },
        {
          index: 1,
          key: "b",
          name: "分支B脚本",
          status: "waiting_confirm",
          round: 1,
          review_ref: "ref_B1",
          can_revise: false,
          revise_block_code: "revise_not_supported_script",
          revise_block_reason: "脚本步骤不支持一键修改，请确认或终止后重新运行",
          summary: "B产出",
        },
        { index: 2, key: "c", name: "汇总排版", status: "pending" },
      ],
    };
    const dagHtml = renderWorkflowActionControls(dagRun, { agentMap, showDeliveryPreview: true });
    assert.ok(dagHtml.includes("分支A起草") && dagHtml.includes("分支B脚本"));
    assert.ok(dagHtml.includes('data-wf-review-ref="ref_A1"') && dagHtml.includes('data-wf-review-ref="ref_B1"'));
    assert.doesNotMatch(dagHtml, />ref ref_/);
    assert.ok(dagHtml.includes("确认此步"));
    assert.ok(dagHtml.includes("将向原助手重新派单，请确认上次没有发送、发布或写入外部系统"));
    assert.ok(dagHtml.includes("脚本步骤不支持一键修改"));
    assert.ok(dagHtml.includes("终止协作将取消整个协作的全部在途任务"));
    assert.equal(dagHtml.includes('data-wf-step-key="wf_dag_ab::0::ref_A1"'), true);
    assert.equal(dagHtml.includes('data-wf-step-key="wf_dag_ab::1::ref_B1"'), true);

    // 5) DAG 同时存在 paused_error 与 waiting_confirm 分支时，不得用整条状态覆盖分支待确认
    const mixedDagHtml = renderWorkflowActionControls({
      ...dagRun,
      status: "paused_error",
      error_message: "分支B执行失败",
      step_states: [
        { index: 0, key: "a", name: "分支A起草", status: "waiting_confirm", round: 1, review_ref: "ref_A1", can_revise: true, summary: "A内容" },
        { index: 1, key: "b", name: "分支B脚本", status: "failed", task_ids: [] },
      ],
    }, { agentMap });
    assert.ok(mixedDagHtml.includes('data-wf-retry="wf_dag_ab"'));
    assert.ok(mixedDagHtml.includes('data-wf-step-key="wf_dag_ab::0::ref_A1"'));

    // 6) 断线禁用写按钮且点击不发请求
    setState({ pollConnected: false });
    const offlineHtml = renderWorkflowActionControls(dagRun, { agentMap });
    assert.match(offlineHtml, /data-wf-confirm="wf_dag_ab"[^>]*disabled/);
    assert.match(offlineHtml, /data-wf-revise="wf_dag_ab"[^>]*disabled/);
    assert.match(offlineHtml, /data-wf-cancel="wf_dag_ab"[^>]*disabled/);
    setState({ pollConnected: true });

    // 7) 按钮锁防双击 + 409 冲突保留待复制意见（不自动填入新版草稿）+ 触发 reloadFn
    clearWorkflowActionDrafts("wf_dag_ab");
    let releaseRevise;
    let reviseAttempt = 0;
    let reloadCount = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
      reviseAttempt += 1;
      await new Promise((r) => { releaseRevise = r; });
      return { ok: false, status: 409, json: async () => ({ ok: false, error: "review_ref_mismatch", message: "交付版本已变化" }) };
    };
    const makeBtn = (attrs) => {
      const listeners = new Map();
      const b = {
        disabled: false,
        innerHTML: "提出修改意见",
        textContent: "提出修改意见",
        getAttribute: (k) => attrs[k] ?? null,
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        click: () => listeners.get("click")?.(),
        closest: (sel) => (sel === "[data-wf-step-group]" ? stepGroup : sel === "[data-wf-group]" ? runGroup : null),
      };
      return b;
    };
    const btnConfirmA = makeBtn({ "data-wf-confirm": "wf_dag_ab", "data-wf-step-index": "0", "data-wf-review-ref": "ref_A1", "data-wf-step-key": "wf_dag_ab::0::ref_A1", "data-wf-action-kind": "confirm_step" });
    const btnReviseA = makeBtn({ "data-wf-revise": "wf_dag_ab", "data-wf-step-index": "0", "data-wf-review-ref": "ref_A1", "data-wf-step-key": "wf_dag_ab::0::ref_A1" });
    const stepGroup = { querySelectorAll: () => [btnConfirmA, btnReviseA] };
    const runGroup = { querySelectorAll: () => [btnConfirmA, btnReviseA] };
    const reviseInputA = { value: "缩短开头，保留案例", getAttribute: () => "wf_dag_ab::0::ref_A1", addEventListener: () => {} };
    const lockHost = {
      querySelector(sel) {
        if (sel.includes('data-wf-revise-note="wf_dag_ab::0::ref_A1"')) return reviseInputA;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-wf-revise]") return [btnReviseA];
        if (sel === "[data-wf-confirm]") return [btnConfirmA];
        return [];
      },
    };
    bindWorkflowActionEvents(lockHost, { prefix: "wf", reloadFn: async () => { reloadCount += 1; } });
    btnReviseA.click();
    assert.equal(btnReviseA.disabled, true, "提交中应禁用本组修改按钮");
    assert.equal(btnConfirmA.disabled, true, "提交中应同步禁用本组确认按钮");
    // 连点第二次不得发请求
    btnReviseA.click();
    assert.equal(reviseAttempt, 1, "锁生效期间连点不得重复发起请求");
    releaseRevise();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reloadCount, 1, "409 冲突后应刷新最新状态且不自动重提交");
    assert.equal(reviseAttempt, 1);

    const afterV2Html = renderWorkflowActionControls({
      ...dagRun,
      step_states: [
        { index: 0, key: "a", name: "分支A起草", status: "waiting_confirm", round: 2, review_ref: "ref_A2", can_revise: true, summary: "A第二版" },
      ],
    }, { agentMap });
    assert.ok(afterV2Html.includes("wf-conflict-banner"), "409 后应展示冲突留存提示");
    assert.ok(afterV2Html.includes("缩短开头，保留案例"), "409 后应保留待复制意见");
    assert.equal(afterV2Html.includes('value="缩短开头，保留案例"'), false, "旧意见绝不得自动填入新版输入框");
    assert.equal(getWorkflowDraftSnapshot("wf_dag_ab", 0, "ref_A2").reviseNote, "");
    clearWorkflowActionDrafts("wf_dag_ab");

    // 8) 终止确认提示明确取消整个协作全部在途任务
    let confirmPromptSeen = "";
    globalThis.confirm = (msg) => { confirmPromptSeen = msg; return false; };
    const btnCancel = makeBtn({ "data-wf-cancel": "wf_dag_ab" });
    bindWorkflowActionEvents({
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === "[data-wf-cancel]" ? [btnCancel] : []),
    }, { prefix: "wf", reloadFn: async () => {} });
    btnCancel.click();
    assert.match(confirmPromptSeen, /整个协作的全部在途任务/);

    // 9) dispatch-modal 多步模式步骤排序（上移/下移）且无模板/保存模板残留
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "custom",
      state: {
        agents: [
          { id: "writer", name: "甲", kind: "cloud", enabled: true, online: true },
          { id: "editor", name: "乙", kind: "cloud", enabled: true, online: true },
        ],
        devices: [],
        tasks: [],
      },
    });
    const makeSimpleBtn = (attrs) => {
      const ls = new Map();
      return {
        getAttribute: (k) => attrs[k] ?? null,
        addEventListener: (ev, fn) => ls.set(ev, fn),
        click: () => ls.get("click")?.(),
      };
    };
    let addBtn = null;
    let moveUpBtn1 = null;
    const dRoot = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#btn-add-custom-step") return addBtn;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-move-custom-step-up]") return moveUpBtn1 ? [moveUpBtn1] : [];
        return [];
      },
    };
    addBtn = makeSimpleBtn({});
    renderDispatchModal(dRoot, async () => {});
    addBtn.click();
    assert.ok(dRoot.innerHTML.includes('value="第 1 步"') && dRoot.innerHTML.includes('value="第 2 步"'));
    assert.ok(dRoot.innerHTML.includes('data-move-custom-step-up="1"') && dRoot.innerHTML.includes('data-move-custom-step-down="0"'));
    assert.equal(dRoot.innerHTML.includes("data-select-playbook"), false);
    assert.equal(dRoot.innerHTML.includes("save_as_playbook"), false);
    moveUpBtn1 = makeSimpleBtn({ "data-move-custom-step-up": "1" });
    renderDispatchModal(dRoot, async () => {});
    moveUpBtn1.click();
    assert.ok(dRoot.innerHTML.indexOf('value="第 2 步"') < dRoot.innerHTML.indexOf('value="第 1 步"'), "点击上移后步骤顺序应互换");

    // 10) 首页首次测试完成后按可用助手数与总管在线态筛选三条自然语言建议，仅复制/预填不自动派单
    clearHomeTransientState();
    const basePostTest = {
      devices: [],
      tasks: [{ id: "t1", context_id: "c1", state: "completed", to_agent_id: "w1", receipt: { summary: "ok" }, created_at: Date.now(), updated_at: Date.now() }],
      threads: [{ context_id: "c1", title: "测试", states: { completed: 1 }, updated_at: Date.now() }],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      state_completeness: {
        tasks_total: 1, threads_total: 1,
        has_effective_completion: true, has_workflow_history: false, has_existing_usage: true,
        pending_actions: { auth_total: 0, auth_returned: 0, input_total: 0, input_returned: 0, total: 0, returned: 0 },
        pending_confirms: { waiting_confirm_total: 0, waiting_confirm_returned: 0, paused_error_total: 0, paused_error_returned: 0, total: 0, returned: 0 },
        active_tasks: { total: 0, returned: 0, truncated: false },
        attention_failed: { total: 0, returned: 0, truncated: false },
      },
    };
    const hEl = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    setState({
      pollConnected: true,
      state: {
        ...basePostTest,
        agents: [
          { id: "l1", name: "总管", role: "leader", kind: "cloud", enabled: true, online: true },
          { id: "w1", name: "甲", role: "worker", kind: "cloud", enabled: true, online: true },
        ],
      },
    });
    globalThis.sessionStorage = { getItem: (key) => key === "ah_onboarding_test_task_id" ? "t1" : null };
    renderHomeView(hEl, async () => {});
    assert.ok(hEl.innerHTML.includes("分别调研后汇总"));
    assert.ok(hEl.innerHTML.includes("写完后请另一位助手校对"));
    assert.ok(hEl.innerHTML.includes("每天整理重要消息"));
    assert.equal(fetchCalls.filter((c) => c.url === "/api/v1/tasks" || c.url === "/api/v1/schedules").length, 0, "展示建议绝不自动派单或建自动化");

    // 无总管时提示直接派单而非自动分派
    setState({
      state: {
        ...basePostTest,
        agents: [
          { id: "w1", name: "甲", role: "worker", kind: "cloud", enabled: true, online: true },
          { id: "w2", name: "乙", role: "worker", kind: "cloud", enabled: true, online: true },
        ],
      },
    });
    renderHomeView(hEl, async () => {});
    assert.ok(hEl.innerHTML.includes("当前没有在线总管"));
  } finally {
    globalThis.fetch = realFetch;
    globalThis.confirm = realConfirm;
    globalThis.document = realDoc;
    globalThis.FormData = realFormData;
    clearWorkflowActionDrafts("wf_dag_ab");
    clearHomeTransientState();
    resetDispatchModalState();
    setState(prevStore);
  }
});

test("豆包详情固定飞书群即时唤醒，旧配置缺少接收网址时展开提示", async () => {
  const { resolveAgentNotifySectionState } = await import("../src/web/components/agent-drawer.js");
  const old = resolveAgentNotifySectionState({ platform: "doubao", transport: "poll" });
  assert.equal(old.mode, "webhook");
  assert.equal(old.defaultOpen, true);
  assert.equal(old.showWebhookFields, true);
  assert.equal(old.showMcpEventsOption, false);
});
