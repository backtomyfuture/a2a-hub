import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import { runAgentSetup, runDeviceJoin, runHubSetup } from "../src/cli/setup.mjs";
import { FeishuApprovalChannel, buildApprovalCard } from "../src/core/feishu-approval.mjs";
import {
  DEFAULT_LOCALE,
  buildLocaleCookieHeader,
  isEnLocale,
  localizeHttpError,
  localizeHubEventTitle,
  localizeHubSystemText,
  normalizeLocale,
  parseAcceptLanguage,
  resolveCliLocale,
  resolveHubLocale,
  resolveRequestLocale,
} from "../src/core/i18n.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier, resolveUrgencyChannelOptions } from "../src/core/notifier.mjs";
import {
  DEFAULT_AGENT_TEMPLATES,
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  loadAgentTemplates,
  resolveTemplateConnectMode,
} from "../src/templates/index.mjs";
import {
  DEFAULT_LOCALE as WEB_DEFAULT_LOCALE,
  applyStaticShellTranslations,
  getLocale,
  initLocale,
  isEn,
  onLocaleChange,
  setLocale,
  toggleLocale,
  tr,
  translateErrorMessage,
} from "../src/web/i18n.js";
import { formatHumanSchedule, formatNextRunAtText, previewNextRunText } from "../src/web/cron-human.js";
import { buildHomeViewModel, computeHomeBadgeInfo, defaultTestPrompt } from "../src/web/home-view-model.js";
import { resolveAgentAvailability, resolveDeviceConnectionStatus } from "../src/web/agent-view-model.js";
import { buildThreadListItem, buildThreadViewModel } from "../src/web/thread-view-model.js";
import {
  agentSourceLabel,
  coordinatorStatusLabel,
  formatCooldownLabel,
  formatInterval,
  formatRelativeTime,
  getTaskFailureInfo,
  messageKindLabel,
  onlineFractionLabel,
  stateLabel,
  thinkingChoiceLabel,
  workflowStatusLabel,
} from "../src/web/utils.js";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { renderAddWorkerModal } from "../src/web/components/add-worker-modal.js";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { renderScheduleModal, resetScheduleModalState } from "../src/web/components/schedule-modal.js";
import { renderScheduleDrawer } from "../src/web/components/schedule-drawer.js";
import { renderSettingsDrawer, resetSettingsCache } from "../src/web/components/settings-drawer.js";
import { renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { renderAgentsView } from "../src/web/views/agents.js";
import { renderHomeView } from "../src/web/views/home.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";
import { store } from "../src/web/state.js";

const HAN_RE = /[\u4e00-\u9fff]/;
const AH_BIN = path.resolve("bin/ah.mjs");

function assertNoHan(text, context) {
  const s = String(text ?? "");
  const m = HAN_RE.exec(s);
  if (m) {
    const idx = m.index;
    const snippet = s.slice(Math.max(0, idx - 30), Math.min(s.length, idx + 40));
    assert.fail(`${context} leaked Chinese text: ...${snippet}...`);
  }
}

function mockContainer() {
  let html = "";
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    classList: { toggle() {}, add() {}, remove() {} },
  };
}

function rawHttpRequest(baseUrl, pathAndQuery, { method = "GET", headers = {}, body } = {}) {
  const u = new URL(pathAndQuery, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          const setCookies = res.headers["set-cookie"] ? [].concat(res.headers["set-cookie"]) : [];
          resolve({ status: res.statusCode, headers: res.headers, setCookies, raw, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test("core/i18n: locale normalization, Accept-Language parsing, priority chain, and cookies", () => {
  assert.equal(DEFAULT_LOCALE, "zh-CN");
  assert.equal(normalizeLocale("en"), "en");
  assert.equal(normalizeLocale("en-US"), "en");
  assert.equal(normalizeLocale("en_GB"), "en");
  assert.equal(normalizeLocale("zh"), "zh-CN");
  assert.equal(normalizeLocale("zh-CN"), "zh-CN");
  assert.equal(normalizeLocale("zh_TW"), "zh-CN");
  assert.equal(normalizeLocale("auto"), "");
  assert.equal(normalizeLocale("fr-FR"), "");
  assert.equal(isEnLocale("en-US"), true);
  assert.equal(isEnLocale("zh-CN"), false);

  assert.equal(parseAcceptLanguage(""), "");
  assert.equal(parseAcceptLanguage("en-US,en;q=0.9,zh-CN;q=0.8"), "en");
  assert.equal(parseAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh-CN");
  assert.equal(parseAcceptLanguage("en;q=0.5,zh-CN;q=0.9"), "zh-CN");
  assert.equal(parseAcceptLanguage("ja-JP,ja;q=0.9"), "en");
  assert.equal(parseAcceptLanguage("fr-FR,de;q=0.8"), "en");

  // 优先级：?lang > X-AH-Locale > ah_locale cookie > AH_LOCALE > Accept-Language > zh-CN
  const urlEn = new URL("http://127.0.0.1/?lang=en");
  assert.equal(
    resolveRequestLocale(
      { headers: { "x-ah-locale": "zh-CN", cookie: "ah_locale=zh-CN", "accept-language": "zh-CN" } },
      { url: urlEn, env: { AH_LOCALE: "zh-CN" } }
    ),
    "en"
  );
  assert.equal(
    resolveRequestLocale(
      { headers: { "x-ah-locale": "en", cookie: "ah_locale=zh-CN", "accept-language": "zh-CN" } },
      { env: { AH_LOCALE: "zh-CN" } }
    ),
    "en"
  );
  assert.equal(
    resolveRequestLocale(
      { headers: { cookie: "ah_locale=en", "accept-language": "zh-CN" } },
      { env: { AH_LOCALE: "zh-CN" } }
    ),
    "en"
  );
  assert.equal(
    resolveRequestLocale({ headers: { "accept-language": "zh-CN" } }, { env: { AH_LOCALE: "en" } }),
    "en"
  );
  assert.equal(resolveRequestLocale({ headers: { "accept-language": "en-US,en;q=0.9" } }), "en");
  assert.equal(resolveRequestLocale({ headers: {} }), "zh-CN");

  assert.equal(resolveHubLocale({ env: { AH_LOCALE: "en" } }), "en");
  assert.equal(resolveHubLocale({ env: {} }), "zh-CN");
  assert.equal(resolveCliLocale({ flags: { lang: "en" }, env: { AH_LOCALE: "zh-CN" } }), "en");
  assert.equal(resolveCliLocale({ flags: {}, env: { AH_LOCALE: "en" } }), "en");
  assert.equal(resolveCliLocale({ flags: {}, env: {} }), "zh-CN");

  const cookieHttp = buildLocaleCookieHeader({ headers: {}, socket: {} }, "en");
  assert.match(cookieHttp, /^ah_locale=en; Path=\/; SameSite=Lax; Max-Age=31536000$/);
  const cookieHttps = buildLocaleCookieHeader({ headers: { "x-forwarded-proto": "https" }, socket: {} }, "en");
  assert.match(cookieHttps, /; Secure$/);

  // Hub 系统审批文案与健康告警在英文模式下全部本地化，自由文本原样保留
  const hubSystemCases = [
    "执行前需机主签名确认",
    "执行前需机主签名确认（参数：env=prod）",
    "预检审批策略（approval_policy=always）",
    "任务显式要求执行前审批（require_approval）",
    "该任务要求执行前需机主审批（require_approval）",
    "任务文本或补充回复命中高危命令关键词，等待机主确认放行",
    "发起方（muse）对需审批任务补充了新内容，需机主重新确认放行",
    "Agent「Ops Bot」配置为执行前需机主审批",
    "快捷命令「Echo Script」配置为每次执行前确认（approval_policy=always）",
    "快捷命令「Echo Script」配置为执行前需机主审批（无额外参数）",
    "快捷命令「Echo Script」参数：env=prod",
    "快捷命令: Echo Script（无额外参数）",
    "参数: env=prod",
    "电脑设备「Mac mini」已失联（上次心跳：12 分钟前）",
    "主调度 Leader「Muse」已失联（上次活跃：2.5 小时前）",
    "共 2 个任务（最早「Deploy」）已排队 18 分钟，仍未被 codex 认领，请检查目标节点是否在线",
    "已超过预期完成窗口 12 分钟未收到状态上报（排期: 0 9 * * *）",
    "已超过预期完成窗口 5 分钟未收到状态上报（排期: 每 30 分钟）",
    "目标 Agent 已暂停: Codex",
    "派发失败(已重试3次，跳过本轮): 目标 Agent 已暂停: Codex",
    "派发失败(已重试3次，跳过本轮): 第 1 步（执行任务） · 目标 Agent 已暂停: Paused Bot",
    "第 1 步（执行任务） · 目标 Agent 配置异常，无法执行任务（Broken Bot）：本地启动命令配置异常，请联系机主在所属电脑运行 ah doctor 检查修复",
    "第 1 步（执行任务） · 目标 Agent「Codex」(codex) 不支持模型「gpt-old」，可选模型：gpt-5、gpt-5-mini",
    "步骤「执行任务」所有执行 Agent 已暂停，本轮跳过",
    "第 1 项不是有效的 JSON 对象",
    "第 2 项别名不合法 (\"bad/name\"): 名称非法",
    "第 1 项「proj」存在大小写不敏感重名冲突（冲突位置: #1(proj), #2(PROJ)），同名项已全部跳过",
    "[定时调度] Failing Schedule",
    "[定时调度] Failing Schedule · 执行任务",
    "[事件] Issue Hook · 多方并行执行",
    "a2a-hub · 协作步骤出错暂停",
    "事件派发失败(已放弃本条事件，共尝试3次): 目标设备已暂停: Mac mini",
    "等待上轮流程超时（active_run=run_abc），已丢弃事件",
    "等待上轮流程超时（active_run=run_abc），共丢弃 4 条事件",
    "工作日 09:30 (30 9 * * 1-5)",
    "事件触发 · 防抖 30s (v1)",
    "每周一、三、五 10:00 (0 10 * * 1,3,5)",
  ];
  for (const s of hubSystemCases) {
    assertNoHan(localizeHubSystemText(s, "en"), `localizeHubSystemText(${s})`);
    assert.equal(localizeHubSystemText(s, "zh-CN"), s);
  }
  assert.equal(localizeHubSystemText("Custom agent prompt", "en"), "Custom agent prompt");
  assertNoHan(localizeHubEventTitle("Deploy 等 3 个任务", "en"), "localizeHubEventTitle");
  assertNoHan(localizeHttpError({ code: "stale_request", message: "该审批请求已过期" }, "en"), "localizeHttpError code");
  assertNoHan(localizeHttpError({ message: "未映射中文错误" }, "en"), "localizeHttpError fallback");
});

test("web/i18n: locale switching, error translation, deprecated error codes, and static shell sync", () => {
  assert.equal(WEB_DEFAULT_LOCALE, "zh-CN");
  setLocale("zh-CN", { persist: false, notify: false });
  assert.equal(getLocale(), "zh-CN");
  assert.equal(isEn(), false);
  assert.equal(tr("中文", "English"), "中文");

  const observed = [];
  const off = onLocaleChange((loc) => observed.push(loc));
  try {
    assert.equal(toggleLocale(), "en");
    assert.equal(isEn(), true);
    assert.equal(tr("中文", "English"), "English");
    assert.deepEqual(observed, ["en"]);

    assert.equal(translateErrorMessage("机主密钥不正确", "invalid_credentials"), "Incorrect owner access token.");
    assert.equal(translateErrorMessage("HTTP 502", ""), "HTTP 502");
    assertNoHan(translateErrorMessage("未知中文错误", "custom_err"), "translateErrorMessage fallback");
    assertNoHan(translateErrorMessage("旧模板接口已下线", "playbooks_deprecated"), "playbooks_deprecated");
    assertNoHan(translateErrorMessage("旧退回接口已下线", "send_back_deprecated"), "send_back_deprecated");
    assertNoHan(translateErrorMessage("缺少版本标识", "missing_review_ref"), "missing_review_ref");
    assertNoHan(translateErrorMessage("交付已变化", "stale_review_ref"), "stale_review_ref");
    assertNoHan(translateErrorMessage("不支持一键修改", "revision_not_allowed"), "revision_not_allowed");

    // 静态壳层同步测试
    const elements = new Map();
    const makeEl = (id, text = "") => {
      const el = {
        id,
        textContent: text,
        title: "",
        attrs: {},
        firstChild: { nodeType: 3, nodeValue: text },
        setAttribute(k, v) { this.attrs[k] = v; },
        querySelector() { return null; },
      };
      elements.set(id, el);
      return el;
    };
    const tabMap = new Map();
    for (const tab of ["home", "agents", "threads", "schedules"]) {
      tabMap.set(tab, makeEl(`tab-${tab}`, tab));
    }
    makeEl("main-view");
    makeEl("nav-tabs");
    makeEl("live-pill");
    makeEl("btn-theme-toggle");
    makeEl("btn-lang-toggle");
    makeEl("btn-open-settings");
    makeEl("btn-open-add");
    makeEl("btn-open-dispatch");
    makeEl("btn-logout");
    makeEl("login-title");
    makeEl("login-subtitle");
    makeEl("login-token-label");
    makeEl("login-submit-btn");
    makeEl("login-lang-toggle");
    const fakeDoc = {
      title: "",
      documentElement: { lang: "zh-CN", dataset: {} },
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => {
        const m = /\.nav-tab\[data-tab="([^"]+)"\]/.exec(sel);
        return m ? tabMap.get(m[1]) || null : null;
      },
    };
    applyStaticShellTranslations(fakeDoc);
    assert.equal(fakeDoc.documentElement.lang, "en");
    assert.equal(fakeDoc.title, "a2a-hub · Personal Multi-Agent Hub");
    assert.equal(tabMap.get("home").firstChild.nodeValue.trim(), "Home");
    assert.equal(tabMap.get("agents").firstChild.nodeValue.trim(), "Agents & Devices");
    assert.equal(tabMap.get("threads").firstChild.nodeValue.trim(), "Tasks");
    assert.equal(tabMap.get("schedules").firstChild.nodeValue.trim(), "Automations");
    assert.equal(elements.get("btn-lang-toggle").textContent, "中文");
    assert.equal(elements.get("login-title").textContent, "Sign in to a2a-hub Console");

    // P2-1 & P2-3: 浏览器 navigator.languages 全表扫描 + 切语言清理 ?lang= 查询参数
    const prevWindow = globalThis.window;
    const prevNavigator = globalThis.navigator;
    const prevLocation = globalThis.location;
    const prevDocument = globalThis.document;
    try {
      const storage = new Map();
      const replacedUrls = [];
      const mockLocation = {
        href: "http://127.0.0.1:8787/?foo=1&lang=en#threads",
        search: "?foo=1&lang=en",
        protocol: "http:",
      };
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
          localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
          },
          location: mockLocation,
          history: {
            state: null,
            replaceState: (_st, _title, nextUrl) => replacedUrls.push(nextUrl),
          },
        },
      });
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: { cookie: "", documentElement: { lang: "", dataset: {} } },
      });
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        writable: true,
        value: { href: "http://127.0.0.1:8787/", search: "", protocol: "http:" },
      });
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: { languages: ["fr-FR", "zh-CN"] },
      });
      assert.equal(initLocale(), "zh-CN");

      storage.clear();
      globalThis.document.cookie = "";
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: { languages: ["fr-FR", "de-DE"] },
      });
      assert.equal(initLocale(), "en");

      // persist 切换语言应自动剥离 URL 中的 ?lang= 参数并保留其余 query 与 hash
      setLocale("zh-CN", { persist: true, notify: false });
      assert.deepEqual(replacedUrls, ["/?foo=1#threads"]);
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: prevWindow });
      if (prevNavigator === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: prevNavigator });
      if (prevLocation === undefined) delete globalThis.location;
      else Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: prevLocation });
      if (prevDocument === undefined) delete globalThis.document;
      else Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: prevDocument });
    }
  } finally {
    off();
    setLocale("zh-CN", { persist: false, notify: false });
  }
});

test("templates: all 17 built-in templates produce clean English metadata & onboarding prompts with zero Chinese leaks", () => {
  const enTemplates = loadAgentTemplates("", { locale: "en" });
  assert.equal(enTemplates.length, 17);
  assert.equal(enTemplates.length, DEFAULT_AGENT_TEMPLATES.length);

  for (const tpl of enTemplates) {
    assertNoHan(tpl.name, `template ${tpl.id} name`);
    assertNoHan(tpl.badge, `template ${tpl.id} badge`);
    assertNoHan(tpl.hint, `template ${tpl.id} hint`);
    assertNoHan(tpl.summary_hint, `template ${tpl.id} summary_hint`);
    assertNoHan(tpl.intro, `template ${tpl.id} intro`);

    const agent = {
      id: tpl.default_id || `${tpl.id}-node`,
      name: tpl.default_name || tpl.id,
      role: tpl.role,
      platform: tpl.id,
      transport: tpl.transport,
      poll_interval_min: tpl.poll_interval_min,
      summary: tpl.summary_hint || "Test agent",
    };
    const token = `ah_ag_en_${tpl.id}`;
    const prompt = buildAgentOnboardingPrompt({
      hubUrl: "https://hub.example.test",
      agent,
      token,
      template: tpl,
      locale: "en",
    });
    assert.ok(prompt.length > 100, `${tpl.id} EN prompt should not be empty`);
    assert.equal(/\{\{\s*(base|node|role|token|interval)\s*\}\}/.test(prompt), false, `${tpl.id} EN prompt has unresolved placeholders`);
    assertNoHan(prompt, `template ${tpl.id} EN onboarding prompt`);

    if (tpl.id === "doubao") {
      assertNoHan(tpl.webhook_url_placeholder, "doubao webhook_url_placeholder");
      assertNoHan(tpl.webhook_key_placeholder, "doubao webhook_key_placeholder");
      assert.equal(tpl.transport, "webhook");
      assert.ok(prompt.includes("Feishu group"));
      assert.doesNotMatch(prompt, /fallback|scheduled poll|every 60/i);
      assert.ok(prompt.includes("/api/v1/agents/register"));
      assert.ok(prompt.includes("/agents/doubao/poll?timeout=0"));
      assert.equal(prompt.includes(token), true);
      assert.equal(/\bcurl\b/i.test(prompt), true);
      assert.equal(prompt.includes("HMAC-SHA256"), false);
    }

    if (tpl.id === "grok-build") {
      assertNoHan(tpl.webhook_url_placeholder, "grok-build webhook_url_placeholder");
      assertNoHan(tpl.webhook_key_placeholder, "grok-build webhook_key_placeholder");
      assert.equal(tpl.name, "Grok Build Cloud Agent (Webhook + MCP)");
      assert.ok(prompt.includes("/automate"));
      assert.ok(prompt.includes("disable Memories"));
      assert.ok(prompt.includes("Copy auth header"));
      assert.ok(prompt.includes('type: "pr"'));
      assert.ok(prompt.includes("pending_inbox_count > 0"));
      assert.ok(prompt.includes("OAuth expired"));
      const gbLeaderPrompt = buildAgentOnboardingPrompt({
        hubUrl: "https://hub.example.test",
        agent: { ...agent, id: "gb-leader", role: "leader" },
        token,
        template: tpl,
        locale: "en",
      });
      assertNoHan(gbLeaderPrompt, "template grok-build EN leader prompt");
      assert.ok(gbLeaderPrompt.includes("a2a_check_updates") && gbLeaderPrompt.includes("a2a_inspect"));
    }

    if (resolveTemplateConnectMode(tpl) === "mcp") {
      assert.ok(prompt.includes("a2a_register"), `${tpl.id} EN MCP prompt must reference a2a_register`);
      assert.equal(prompt.includes(token), false, `${tpl.id} EN MCP prompt must never leak token`);
      const mcp = buildAgentMcpOnboarding({
        hubUrl: "https://hub.example.test",
        agent,
        template: tpl,
        locale: "en",
      });
      assertNoHan(mcp.mcp_prompt, `template ${tpl.id} EN mcp_prompt`);
    } else {
      assert.ok(prompt.includes("https://hub.example.test"), `${tpl.id} EN HTTP prompt must contain hub URL`);
      if (tpl.id === "muse" || tpl.id === "xiaodou") {
        // P1-3: CLI 写凭据须先收紧 umask 077 消除默认权限窗口，且避免自相矛盾文案
        assert.ok(prompt.includes("(umask 077 && mkdir -p"), `${tpl.id} EN prompt must protect agent.token with umask 077`);
        assert.equal(prompt.includes("never print token in logs or command history"), false);
      } else {
        // P1-1: 所有非 CLI HTTP 英文接入模板必须在 claim 后每个动作示例携带 claim_token，防止重试任务报 409 stale_claim
        assert.match(prompt, /\/heartbeat with \{"claim_token":"<claim_token>"/, `${tpl.id} heartbeat must include claim_token`);
        assert.match(prompt, /\/activities with \{"claim_token":"<claim_token>"/, `${tpl.id} activities must include claim_token`);
        assert.match(prompt, /\/complete \{"claim_token":"<claim_token>"/, `${tpl.id} complete must include claim_token`);
        assert.match(prompt, /\/fail \{"claim_token":"<claim_token>"/, `${tpl.id} fail must include claim_token`);
        assert.match(prompt, /\/ask \{"claim_token":"<claim_token>"/, `${tpl.id} ask must include claim_token`);
        assert.match(prompt, /\/auth \{"claim_token":"<claim_token>"/, `${tpl.id} auth must include claim_token`);
      }
    }
  }
});

test("HTTP + OAuth + Approval Page + Settings AH_LOCALE + API locale integration", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-i18n-http-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "i18n_owner_tok", AH_APPROVAL_LINKS: "1" },
    withDeviceDaemon: false,
  });

  try {
    // 1. 静态资产 /i18n.js 与顶栏语言切换按钮
    const i18nResp = await fetch(`${rt.url}/i18n.js`);
    assert.equal(i18nResp.status, 200);
    const indexHtml = await (await fetch(`${rt.url}/`)).text();
    assert.ok(indexHtml.includes('id="btn-lang-toggle"'));
    assert.ok(indexHtml.includes('id="login-lang-toggle"'));

    // 2. 登录并读写 AH_LOCALE 设置
    const loginResp = await fetch(`${rt.url}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "i18n_owner_tok" }),
    });
    assert.equal(loginResp.status, 200);
    const cookie = loginResp.headers.get("set-cookie").split(";")[0];

    const saveEn = await fetch(`${rt.url}/api/v1/admin/settings`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ locale: "en" }),
    });
    assert.equal(saveEn.status, 200);

    const sessAfter = await (await fetch(`${rt.url}/api/v1/auth/session`, { headers: { Cookie: cookie } })).json();
    assert.equal(sessAfter.locale, "en");

    const badLoc = await fetch(`${rt.url}/api/v1/admin/settings`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ locale: "klingon" }),
    });
    assert.equal(badLoc.status, 400);

    // 3. 模板与预设 API 按 X-AH-Locale 返回英文
    const tplEn = await (
      await fetch(`${rt.url}/api/v1/templates`, {
        headers: { Cookie: cookie, "X-AH-Locale": "en" },
      })
    ).json();
    assert.equal(tplEn.ok, true);
    assertNoHan(tplEn.templates[0].name, "GET /api/v1/templates?en");

    const presetsEn = await (
      await fetch(`${rt.url}/api/v1/worker-presets`, {
        headers: { Cookie: cookie, "X-AH-Locale": "en" },
      })
    ).json();
    assert.equal(presetsEn.ok, true);
    for (const p of presetsEn.presets) {
      assertNoHan(p.summary, `worker preset ${p.key} summary`);
    }

    // 恢复 auto 以测试 Accept-Language / ?lang= 优先级
    await fetch(`${rt.url}/api/v1/admin/settings`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ locale: "auto" }),
    });

    // 4. OAuth 2.1 零 JS 同意页（英文 ?lang=en 与 Accept-Language: en-US）
    const reg = await rawHttpRequest(rt.url, "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Cursor Test",
        redirect_uris: ["http://127.0.0.1:41999/cb"],
      }),
    });
    assert.equal(reg.status, 201);
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
    const authQs = new URLSearchParams({
      client_id: reg.json.client_id,
      redirect_uri: "http://127.0.0.1:41999/cb",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp",
      state: "st_i18n",
      lang: "en",
    });

    const oauthStep1 = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs.toString()}`);
    assert.equal(oauthStep1.status, 200);
    assert.ok(oauthStep1.raw.includes('<html lang="en">'));
    assert.ok(oauthStep1.raw.includes("Step 1: Verify Owner Token"));
    assert.ok(oauthStep1.raw.includes("lang=zh-CN"));
    assert.equal(oauthStep1.headers["content-security-policy"].includes("default-src 'none'"), true);
    assert.ok(oauthStep1.setCookies.some((c) => c.startsWith("ah_locale=en")));
    assertNoHan(oauthStep1.raw.replace(">中文<", "><"), "OAuth step 1 EN page");

    // 已登录会话 + Accept-Language: en-US 访问第 2 步同意页
    authQs.delete("lang");
    const oauthStep2 = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs.toString()}`, {
      headers: { Cookie: cookie, "Accept-Language": "en-US,en;q=0.9" },
    });
    assert.equal(oauthStep2.status, 200);
    assert.ok(oauthStep2.raw.includes('<html lang="en">'));
    assert.ok(oauthStep2.raw.includes("Connect as External Controller"));
    assertNoHan(oauthStep2.raw.replace(">中文<", "><"), "OAuth step 2 EN page");

    // 5. 一次性审批确认页英文 GET & POST（覆盖 always / require_approval / script / 高危关键词）
    rt.store.createAgent({ id: "ops-bot", name: "Ops Bot", approval_policy: "always" });
    const dispatched = rt.taskService.dispatchTasks({
      to: "ops-bot",
      title: "Deploy release",
      inputText: "Deploy v2",
    }).tasks[0];
    assert.equal(dispatched.state, "auth-required");
    const reqMsg = [...rt.store.listMessages(dispatched.id)].reverse().find((m) => m.kind === "auth_request");
    const issuedLink = rt.approvalLinks.issue({
      taskId: dispatched.id,
      requestId: reqMsg.data.request_id,
    });

    const approveGet = await rawHttpRequest(rt.url, `${new URL(issuedLink.url).pathname}?lang=en`);
    assert.equal(approveGet.status, 200);
    assert.ok(approveGet.raw.includes('<html lang="en">'));
    assert.ok(approveGet.raw.includes("Sign &amp; Approve"));
    assert.ok(approveGet.setCookies.some((c) => c.startsWith("ah_locale=en")));
    assertNoHan(approveGet.raw.replace(">中文<", "><"), "Approval link GET EN page (always)");

    // require_approval=true 路径
    rt.store.createAgent({ id: "normal-bot", name: "Normal Bot", approval_policy: "never" });
    const explicitTask = rt.taskService.dispatchTasks({
      to: "normal-bot",
      title: "Sensitive migration",
      inputText: "Run schema update",
      params: { require_approval: true },
    }).tasks[0];
    const explicitReq = [...rt.store.listMessages(explicitTask.id)].reverse().find((m) => m.kind === "auth_request");
    const explicitLink = rt.approvalLinks.issue({ taskId: explicitTask.id, requestId: explicitReq.data.request_id });
    const explicitGet = await rawHttpRequest(rt.url, `${new URL(explicitLink.url).pathname}?lang=en`);
    assert.equal(explicitGet.status, 200);
    assertNoHan(explicitGet.raw.replace(">中文<", "><"), "Approval link GET EN page (require_approval)");

    // script worker approval_policy=always（真实挂载设备，确保命中 isScriptWorker()=true 与真实「快捷命令「…」」文案）
    rt.store.upsertDevice({ id: "mac-script-test", name: "Mac Script Test" });
    rt.store.createAgent({
      id: "echo-script",
      name: "Echo Script",
      kind: "device-worker",
      device_id: "mac-script-test",
      metadata: { worker_kind: "script", args_schema: {} },
      approval_policy: "always",
    });
    const scriptTask = rt.taskService.dispatchTasks({
      to: "echo-script",
      title: "Run Echo Script",
      inputText: "",
    }).tasks[0];
    const scriptReq = [...rt.store.listMessages(scriptTask.id)].reverse().find((m) => m.kind === "auth_request");
    assert.match(String(scriptReq?.data?.reason || ""), /快捷命令「Echo Script」/);
    const scriptLink = rt.approvalLinks.issue({ taskId: scriptTask.id, requestId: scriptReq.data.request_id });
    const scriptGet = await rawHttpRequest(rt.url, `${new URL(scriptLink.url).pathname}?lang=en`);
    assert.equal(scriptGet.status, 200);
    assert.ok(scriptGet.raw.includes("Quick command &quot;Echo Script&quot;"));
    assertNoHan(scriptGet.raw.replace(">中文<", "><"), "Approval link GET EN page (script worker)");

    // 超大审批 POST (>16KiB) 应平稳返回本地化 413 错误页而不是直接断开套接字
    const oversizedPost = await rawHttpRequest(rt.url, `${new URL(explicitLink.url).pathname}?lang=en`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `decision=approve&note=${"x".repeat(20 * 1024)}`,
    });
    assert.equal(oversizedPost.status, 413);
    assertNoHan(oversizedPost.raw, "Approval link POST 413 EN page");

    const approvePost = await rawHttpRequest(rt.url, new URL(issuedLink.url).pathname, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ decision: "approve", note: "LGTM", lang: "en" }).toString(),
    });
    assert.equal(approvePost.status, 200);
    assert.ok(approvePost.raw.includes("Approved"));
    assertNoHan(approvePost.raw, "Approval link POST EN page");

    // 5b. P1-1 协议实证：重试后未带新 claim_token 会 409 stale_claim，按英文模板携带最新 claim_token 可顺利完成
    const { token: retryBotTok } = rt.store.createAgent({
      id: "retry-bot",
      name: "Retry Bot",
      approval_policy: "never",
    });
    const retryTask = rt.taskService.dispatchTasks({
      to: "retry-bot",
      title: "Retry claim_token check",
      inputText: "Run once",
      maxRetries: 2,
    }).tasks[0];
    const authHdr = { Authorization: `Bearer ${retryBotTok}`, "Content-Type": "application/json" };
    const claim1 = await rawHttpRequest(rt.url, `/api/v1/tasks/${retryTask.id}/claim`, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({}),
    });
    assert.equal(claim1.status, 200);
    assert.ok(claim1.json?.task?.claim_token);
    const fail1 = await rawHttpRequest(rt.url, `/api/v1/tasks/${retryTask.id}/fail`, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ claim_token: claim1.json.task.claim_token, error: "transient", retryable: true }),
    });
    assert.equal(fail1.status, 200);
    const claim2 = await rawHttpRequest(rt.url, `/api/v1/tasks/${retryTask.id}/claim`, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({}),
    });
    assert.equal(claim2.status, 200);
    assert.ok(claim2.json?.task?.claim_token);
    assert.notEqual(claim2.json.task.claim_token, claim1.json.task.claim_token);
    const completeStale = await rawHttpRequest(rt.url, `/api/v1/tasks/${retryTask.id}/complete`, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ summary: "Missing token", text: "Missing token" }),
    });
    assert.equal(completeStale.status, 409);
    assert.equal(completeStale.json?.error, "stale_claim");
    const completeOk = await rawHttpRequest(rt.url, `/api/v1/tasks/${retryTask.id}/complete`, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ claim_token: claim2.json.task.claim_token, summary: "Done", text: "Done with latest claim_token" }),
    });
    assert.equal(completeOk.status, 200);
    assert.equal(completeOk.json?.task?.state, "completed");

    // 6. 独立 ah ui 回环服务允许提供 /i18n.js
    const localUiDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-local-i18n-"));
    const localSrv = await startLocalControlServer({ configDir: localUiDir, host: "127.0.0.1", port: 0 });
    try {
      const uiI18n = await rawHttpRequest(localSrv.url, "/i18n.js", {
        headers: { Host: `127.0.0.1:${localSrv.port}` },
      });
      assert.equal(uiI18n.status, 200);
      const uiHtml = await rawHttpRequest(localSrv.url, "/", {
        headers: { Host: `127.0.0.1:${localSrv.port}` },
      });
      assert.equal(uiHtml.status, 200);
      assert.ok(uiHtml.raw.includes('id="node-ui-lang-toggle"'));
      // 严守零内联 script CSP
      assert.equal(/<script(?![^>]*\bsrc=)/i.test(uiHtml.raw), false);
      // 登录后验证 GET /local-api/v1/doctor 按 X-AH-Locale: en 返回英文自检报告
      const uiLoginCode = new URL(localSrv.loginUrl).searchParams.get("login");
      const uiAuth = await rawHttpRequest(localSrv.url, `/?login=${encodeURIComponent(uiLoginCode)}`, {
        headers: { Host: `127.0.0.1:${localSrv.port}` },
      });
      const uiCookie = uiAuth.setCookies.map((c) => c.split(";")[0]).join("; ");
      const uiDoc = await rawHttpRequest(localSrv.url, "/local-api/v1/doctor", {
        headers: { Host: `127.0.0.1:${localSrv.port}`, Cookie: uiCookie, "X-AH-Locale": "en" },
      });
      assert.equal(uiDoc.status, 200);
      assert.equal(uiDoc.json?.ok, true);
      for (const ck of uiDoc.json?.report?.checks || []) {
        assertNoHan(ck.message, "local-api GET /doctor EN check");
      }
    } finally {
      await localSrv.close();
      fs.rmSync(localUiDir, { recursive: true, force: true });
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ExternalNotifier: sends clean English notifications when AH_LOCALE=en", async () => {
  assert.equal(resolveUrgencyChannelOptions("high", null, { locale: "en" }).titlePrefix, "[High] ");
  assert.equal(resolveUrgencyChannelOptions("urgent", null, { locale: "en" }).titlePrefix, "[Urgent] ");

  const sent = [];
  const notifier = new ExternalNotifier(
    {
      AH_LOCALE: "en",
      AH_NOTIFY_ON: "all",
      AH_NOTIFY_WEBHOOK: "https://hooks.example.test/notify",
    },
    {
      fetchFn: async (_url, opts) => {
        sent.push(JSON.parse(opts.body));
        return { ok: true, status: 200, text: async () => "{}" };
      },
      hubUrlResolver: () => "https://hub.example.test",
      approvalLinkResolver: () => "https://hub.example.test/approve/tok.sig",
      retryDelaysMs: [],
    }
  );

  notifier.handleEvent({ type: "task.auth_required", taskId: "t1", agentId: "codex", title: "Run migration", reason: "执行前需机主签名确认", seq: 1 });
  notifier.handleEvent({ type: "task.input_required", taskId: "t2", agentId: "claude", title: "Pick branch", prompt: "Which branch?", seq: 2 });
  notifier.handleEvent({ type: "task.failed", taskId: "t3", agentId: "codex", title: "Build", error_class: "quota_exhausted", seq: 3 });
  notifier.handleEvent({ type: "workflow.completed", runId: "wf1", title: "Release flow", summary: "All passed", seq: 4 });
  notifier.handleEvent({ type: "coordinator.completed", rootTaskId: "c1", agentId: "muse", title: "Audit", round: 2, summary: "Done", seq: 5 });
  notifier.handleEvent({ type: "schedule.missed", agentId: "muse", scheduleId: "s1", scheduleName: "Daily check", reason: "已超过预期完成窗口 12 分钟未收到状态上报（排期: 0 9 * * *）", seq: 6 });
  notifier.handleEvent({ type: "device.offline", deviceId: "mac-mini", deviceName: "Mac mini", reason: "电脑设备「Mac mini」已失联（上次心跳：12 分钟前）", seq: 7 });
  notifier.handleEvent({ type: "agent.offline", agentId: "muse", agentName: "Muse", reason: "主调度 Leader「Muse」已失联（上次活跃：2.5 小时前）", seq: 8 });
  notifier.handleEvent({ type: "task.orphan_submitted", agentId: "codex", taskId: "t9", title: "Deploy 等 2 个任务", reason: "共 2 个任务（最早「Deploy」）已排队 18 分钟，仍未被 codex 认领，请检查目标节点是否在线", seq: 9 });
  notifier.handleEvent({ type: "schedule.failed", agentId: "codex", scheduleId: "s2", scheduleName: "Nightly build", reason: "第 1 步（执行任务） · 目标 Agent 已暂停: Codex", seq: 10 });
  notifier.handleEvent({ type: "schedule.hook_dropped", agentId: "__hub__", scheduleId: "s3", scheduleName: "Issue hook", hookKey: "issue-42", reason: "等待上轮流程超时（active_run=run_abc），已丢弃事件", seq: 11 });
  notifier.handleEvent({ type: "schedule.leader_changed", actorId: "muse", actorName: "Muse", action: "updated", scheduleId: "s4", scheduleName: "Morning sync", scheduleDesc: "工作日 09:30 (30 9 * * 1-5)", seq: 12 });
  notifier.handleEvent({ type: "schedule.leader_changed", actorId: "muse", actorName: "Muse", action: "created", scheduleId: "s5", scheduleName: "PR hook", scheduleDesc: "事件触发 · 防抖 30s (v1)", seq: 13 });
  notifier.handleEvent({
    type: "workflow.paused_error",
    runId: "wf_err_1",
    title: "[定时调度] Failing Schedule",
    stepIndex: 0,
    stepName: "执行任务",
    error: "第 1 步（执行任务） · 目标 Agent 配置异常，无法执行任务（Broken Bot）：missing binary",
    seq: 14,
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent.length, 14);
  for (const item of sent) {
    assertNoHan(item.title, `notifier title (${item.event?.type})`);
    assertNoHan(item.body, `notifier body (${item.event?.type})`);
  }
  assert.ok(sent[0].title.includes("Approval Required"));
  assert.ok(sent[0].body.includes("Owner approval signature required"));
  assert.ok(sent[2].title.includes("Quota"));
  assert.ok(sent[4].title.includes("Coordinated run completed"));
  assert.ok(sent[5].body.includes("Missed expected completion window by 12 min"));
  assert.ok(sent[6].body.includes('Device "Mac mini" is offline'));
  assert.ok(sent[8].body.includes("Deploy (2 tasks)"));
  assert.ok(sent[9].body.includes("Step 1 (Run task) · Target agent is paused: Codex"));
  assert.ok(sent[10].body.includes("Timed out waiting for previous run (active_run=run_abc)"));
  assert.ok(sent[11].body.includes("Weekdays at 09:30 (30 9 * * 1-5)"));
  assert.ok(sent[12].body.includes("Event trigger · debounce 30s (v1)"));
  assert.ok(sent[13].body.includes("Workflow: [Scheduled] Failing Schedule"));
  assert.ok(sent[13].body.includes("Step: Run task"));
  assert.ok(sent[13].body.includes("Step 1 (Run task) · Target agent configuration error (Broken Bot): missing binary"));

  // Feishu 审批卡片在 AH_LOCALE=en 下零中文残留
  const cardPending = buildApprovalCard({
    task: { id: "t1", title: "Run Echo Script", to_agent_id: "echo-script", from_node: "muse" },
    authReq: {
      body: "快捷命令「Echo Script」配置为执行前需机主审批（无额外参数）",
      data: {
        request_id: "req_1",
        risk_level: "preflight",
        reason: "快捷命令「Echo Script」配置为每次执行前确认（approval_policy=always）",
        command_preview: "快捷命令: Echo Script（无额外参数）",
      },
    },
    outcome: "pending",
    consoleLink: "https://hub.example.test/?task=t1",
    locale: "en",
  });
  assertNoHan(JSON.stringify(cardPending), "Feishu buildApprovalCard pending EN");
  assert.equal(cardPending.header.title.content, "a2a-hub · Approval Required");

  const cardApproved = buildApprovalCard({
    task: { id: "t1", title: "Run Echo Script", to_agent_id: "echo-script", from_node: "muse" },
    authReq: { data: { request_id: "req_1", risk_level: "preflight", reason: "任务显式要求执行前审批（require_approval）" } },
    outcome: "approved",
    decisionMsg: { data: { channel: "feishu", note: "飞书审批（ou_123）" } },
    locale: "en",
  });
  assertNoHan(JSON.stringify(cardApproved), "Feishu buildApprovalCard approved EN");
  assert.equal(cardApproved.header.title.content, "a2a-hub · Approved");

  const feishuChannel = new FeishuApprovalChannel({
    envResolver: () => ({ AH_LOCALE: "en", AH_FEISHU_APP_ID: "cli_1", AH_FEISHU_APP_SECRET: "sec", AH_FEISHU_APPROVERS: "ou_allowed" }),
  });
  feishuChannel.cfg = { appId: "cli_1", appSecret: "sec", domain: "https://open.feishu.cn", approvers: ["ou_allowed"], chatId: "", configured: true };
  const unauthResp = await feishuChannel.handleCallback({
    header: { event_type: "card.action.trigger", app_id: "cli_1" },
    event: { operator: { open_id: "ou_other" }, action: { value: { ah: "approval", task_id: "t1", decision: "approve" } } },
  });
  assertNoHan(unauthResp?.toast?.content, "Feishu unauthorized toast EN");
});

test("Web views & components: zero Chinese character leaks in English mode", () => {
  const prevState = { ...store };
  setLocale("en", { persist: false, notify: false });
  try {
    const now = new Date("2026-12-25T10:00:00Z").getTime();

    // 1. Utils & Cron humanizer
    assertNoHan(formatRelativeTime(now - 90_000), "formatRelativeTime");
    assertNoHan(formatInterval(45), "formatInterval");
    for (const st of ["submitted", "working", "input-required", "auth-required", "completed", "failed", "canceled", "rejected"]) {
      assertNoHan(stateLabel(st), `stateLabel(${st})`);
    }
    for (const k of ["dispatch", "status", "question", "answer", "auth_request", "auth_decision", "receipt", "owner_note", "steer", "error", "retry", "cancel"]) {
      assertNoHan(messageKindLabel(k), `messageKindLabel(${k})`);
    }
    for (const ws of ["running", "waiting_confirm", "paused_error", "completed", "canceled"]) {
      assertNoHan(workflowStatusLabel(ws), `workflowStatusLabel(${ws})`);
    }
    for (const cs of ["running", "waiting_subtasks", "completed", "stopped", "failed"]) {
      assertNoHan(coordinatorStatusLabel(cs), `coordinatorStatusLabel(${cs})`);
    }
    assertNoHan(agentSourceLabel({ kind: "device-worker", device_name: "Mac" }), "agentSourceLabel worker");
    assertNoHan(agentSourceLabel({ kind: "cloud", transport: "poll", poll_interval_min: 10 }), "agentSourceLabel poll");
    assertNoHan(onlineFractionLabel([{ enabled: true, online: true }]), "onlineFractionLabel");
    assertNoHan(formatCooldownLabel({ provider: "openai", error_class: "rate_limited", reset_at: "2026-12-25T12:00:00Z" }), "formatCooldownLabel");
    assertNoHan(getTaskFailureInfo({ state: "failed", failure: { error_class: "quota_exhausted", error_provider: "openai" } }).summary, "getTaskFailureInfo");
    assertNoHan(formatHumanSchedule({ cron_expr: "30 9 * * 1-5" }), "formatHumanSchedule weekdays");
    assertNoHan(formatHumanSchedule({ cron_expr: "0 10 * * 1,3,5" }), "formatHumanSchedule weekly");
    assertNoHan(formatHumanSchedule({ trigger_type: "event", task_template: { trigger: { type: "event", debounce_sec: 30 } } }), "formatHumanSchedule event");
    assertNoHan(formatNextRunAtText(now + 3600_000, "UTC", now), "formatNextRunAtText");
    assertNoHan(previewNextRunText({ cron_expr: "0 9 * * *" }, "UTC", now), "previewNextRunText");
    assertNoHan(previewNextRunText({ cron_expr: "bad cron" }, "UTC", now), "previewNextRunText invalid");
    assertNoHan(defaultTestPrompt(), "defaultTestPrompt");
    assert.equal(thinkingChoiceLabel({ id: "true", label: "开" }), "On");

    // 2. ViewModels
    const sampleState = {
      hub_url: "https://hub.example.test",
      hub_timezone: "UTC",
      notifier: { feishu: false, bark: true, telegram: false, webhook: false },
      devices: [
        {
          id: "mac-mini",
          name: "Mac mini",
          enabled: true,
          online: true,
          last_seen_at: now - 5000,
          is_local: true,
          platform: "darwin",
          doctor_report: {
            checked_at: now - 2000,
            summary: { ok: 2, info: 1, warn: 0, fail: 1 },
            checks: [
              { level: "OK", message: "已加载配置 /Users/me/.a2a-hub/config.json" },
              { level: "OK", message: "app.env 权限符合 0600 安全要求" },
              { level: "INFO", message: "运行模式: hub  设备/节点 ID: mac-mini" },
              { level: "WARN", message: "T3 可信文件夹项已跳过 [invalid_entry]: 第 1 项不是有效的 JSON 对象" },
              { level: "FAIL", message: "缺少 /Users/me/.a2a-hub/config.json，请先运行 ah up 或 ah join <url>" },
            ],
          },
        },
      ],
      agents: [
        { id: "muse", name: "Muse", kind: "cloud", role: "leader", enabled: true, online: true, transport: "longpoll", last_seen_at: now - 3000 },
        { id: "mac-mini--codex", name: "Codex CLI", kind: "device-worker", device_id: "mac-mini", device_name: "Mac mini", worker_key: "codex", role: "worker", enabled: true, online: true, model_catalog: [{ id: "gpt-5", label: "GPT-5" }] },
      ],
      controllers: [],
      tasks: [
        { id: "tsk_1", context_id: "ctx_1", title: "Audit repo", from_node: "owner", to_agent_id: "mac-mini--codex", state: "working", created_at: now - 20_000, updated_at: now - 1000 },
        {
          id: "tsk_auth",
          context_id: "ctx_auth",
          title: "Deploy release",
          from_node: "muse",
          to_agent_id: "mac-mini--codex",
          state: "auth-required",
          created_at: now - 15_000,
          updated_at: now - 2000,
          messages: [
            {
              id: 1,
              kind: "auth_request",
              from_node: "hub",
              body: "Agent「Ops Bot」配置为执行前需机主审批",
              data: {
                request_id: "req_home",
                reason: "任务显式要求执行前审批（require_approval）",
                action_summary: "快捷命令「Echo Script」（无额外参数）",
                command_preview: "快捷命令: Echo Script（无额外参数）",
              },
              created_at: now - 2000,
            },
          ],
        },
      ],
      active_tasks: [
        { id: "tsk_1", context_id: "ctx_1", title: "Audit repo", from_node: "owner", to_agent_id: "mac-mini--codex", state: "working", created_at: now - 20_000, updated_at: now - 1000 },
      ],
      pending_actions: [
        {
          id: "tsk_auth",
          context_id: "ctx_auth",
          title: "Deploy release",
          from_node: "muse",
          to_agent_id: "mac-mini--codex",
          state: "auth-required",
          created_at: now - 15_000,
          updated_at: now - 2000,
          messages: [
            {
              id: 1,
              kind: "auth_request",
              from_node: "hub",
              body: "Agent「Ops Bot」配置为执行前需机主审批",
              data: {
                request_id: "req_home",
                reason: "任务显式要求执行前审批（require_approval）",
                action_summary: "快捷命令「Echo Script」（无额外参数）",
                command_preview: "快捷命令: Echo Script（无额外参数）",
              },
              created_at: now - 2000,
            },
          ],
        },
      ],
      pending_confirms: [
        {
          id: "wf_paused_en",
          context_id: "ctx_wf_err",
          title: "[定时调度] Failing Schedule",
          playbook_name: "自定义多步协作",
          status: "paused_error",
          current_step_index: 0,
          steps: [{ key: "step_1", name: "执行任务", agents: ["mac-mini--codex"] }],
          step_states: [{ name: "执行任务", status: "paused_error", error: "Upstream exit 1" }],
          error_message: "第 1 步（执行任务） · 目标 Agent 已暂停: Codex",
          updated_at: now - 1500,
        },
        {
          id: "wf_confirm_en",
          context_id: "ctx_wf_confirm_en",
          title: "Draft & Format",
          status: "waiting_confirm",
          current_step_index: 0,
          steps: [
            { key: "draft", name: "Draft", agents: ["mac-mini--codex"] },
            { key: "format", name: "Format", agents: ["mac-mini--codex"] },
          ],
          step_states: [
            { index: 0, key: "draft", name: "Draft", status: "waiting_confirm", round: 1, review_ref: "ref_en_1", can_revise: true, summary: "Draft v1" },
            { index: 1, key: "format", name: "Format", status: "pending" },
          ],
          updated_at: now - 1200,
        },
      ],
      attention_failed_tasks: [],
      threads: [
        { context_id: "ctx_1", title: "Audit repo", from_node: "owner", agents: ["mac-mini--codex"], states: { working: 1 }, is_cron: true, updated_at: now - 1000, created_at: now - 20_000 },
        { context_id: "ctx_wf_err", title: "[定时调度] Failing Schedule · 执行任务", from_node: "owner", agents: ["mac-mini--codex"], states: { failed: 1 }, is_cron: true, workflow: { id: "wf_paused_en", status: "paused_error", current_step_index: 0, current_step_name: "执行任务", total_steps: 1 }, updated_at: now - 1500, created_at: now - 18_000 },
      ],
      schedules: [
        { id: "daily-brief", agent_id: "__hub__", driver: "hub", name: "Daily Brief", cron_expr: "0 9 * * *", timezone: "UTC", enabled: true, health: "ok", next_expected_at: now + 3600_000 },
        {
          id: "nightly-sync",
          agent_id: "__hub__",
          driver: "hub",
          name: "Nightly Sync",
          cron_expr: "0 2 * * *",
          timezone: "UTC",
          enabled: true,
          health: "failing",
          last_tick_at: now - 60_000,
          last_run: {
            state: "failed",
            error_message: "派发失败(已重试3次，跳过本轮): 第 1 步（执行任务） · 目标 Agent 已暂停: Codex",
          },
          has_invalid_model: true,
          effective_steps: [
            {
              key: "step_1",
              name: "执行任务",
              targets: [
                {
                  agent_id: "mac-mini--codex",
                  agent_name: "Codex CLI",
                  effective_model: "gpt-old",
                  model_source: "step",
                  model_valid: false,
                  model_error: "第 1 步（执行任务） · 目标 Agent「Codex CLI」(mac-mini--codex) 不支持模型「gpt-old」，可选模型：gpt-5",
                },
              ],
            },
          ],
          recent_runs: [
            {
              state: "failed",
              error_message: "派发失败(已重试3次，跳过本轮): 第 1 步（执行任务） · 目标 Agent 已暂停: Codex",
              created_at: now - 60_000,
            },
            {
              state: "completed",
              summary: "步骤「执行任务」所有执行 Agent 已暂停，本轮跳过",
              created_at: now - 120_000,
            },
          ],
        },
      ],
      state_completeness: {
        pending_actions: { auth_total: 1, auth_returned: 1, input_total: 0, input_returned: 0, total: 1, returned: 1 },
        pending_confirms: { waiting_confirm_total: 1, waiting_confirm_returned: 1, paused_error_total: 1, paused_error_returned: 1, total: 2, returned: 2 },
        active_tasks: { total: 1, returned: 1, truncated: false },
        attention_failed: { total: 0, returned: 0, truncated: false },
        pending_context_total: 3,
        has_existing_usage: true,
      },
    };

    const homeVm = buildHomeViewModel(sampleState, { now });
    assertNoHan(homeVm.headline.text, "homeVm.headline");
    assertNoHan(homeVm.automationLine.text, "homeVm.automationLine");
    const badge = computeHomeBadgeInfo(sampleState, { now });
    assertNoHan(badge.title, "homeBadge.title");
    assertNoHan(resolveDeviceConnectionStatus(sampleState.devices[0], [sampleState.agents[1]], { now }).label, "deviceStatus");
    assertNoHan(resolveAgentAvailability(sampleState.agents[0], { devices: sampleState.devices, tasks: sampleState.tasks, now }).label, "agentAvailability");
    const threadItem = buildThreadListItem(sampleState.threads[0]);
    assertNoHan(threadItem.subtitle, "threadItem.subtitle");
    assert.deepEqual(threadItem.originBadges, ["Scheduled"]);
    const wfThreadItem = buildThreadListItem(sampleState.threads[1]);
    assert.equal(wfThreadItem.title, "[Scheduled] Failing Schedule · Run task");
    assertNoHan(wfThreadItem.subtitle, "wfThreadItem.subtitle");
    const threadDetailVm = buildThreadViewModel({ context_id: "ctx_auth", title: "[定时调度] Failing Schedule · 执行任务", tasks: sampleState.tasks, workflow_run: sampleState.pending_confirms[0] }, { now });
    assert.equal(threadDetailVm.header.title, "[Scheduled] Failing Schedule · Run task");
    assertNoHan(threadDetailVm.header.overallStatusLabel, "threadDetailVm.overallStatusLabel");
    assertNoHan(threadDetailVm.liveProgress?.headline || "", "threadDetailVm.liveProgress.headline");
    const threadProcessHtml = renderThreadDetailView(threadDetailVm, {
      agentMap: new Map(sampleState.agents.map((a) => [a.id, a])),
      expandedNodeIds: new Set(["tsk_auth"]),
      expandedGroupIds: new Set(),
    });
    assertNoHan(threadProcessHtml, "renderThreadDetailView auth & workflow_error EN");

    // 3. Views & Modals & Drawers
    Object.assign(store, {
      state: sampleState,
      templates: loadAgentTemplates("", { locale: "en" }),
      workerPresets: [],
      showSettingsDrawer: true,
      showAddModal: "agent",
      showAddWorkerDeviceId: "mac-mini",
      selectedDeviceId: "mac-mini",
      showDispatchModal: true,
      dispatchMode: "custom",
      showScheduleModal: "hub",
    });

    assertNoHan(renderAgentCard(sampleState.agents[0]), "renderAgentCard");

    const cHome = mockContainer();
    renderHomeView(cHome, () => {});
    assertNoHan(cHome.innerHTML, "renderHomeView EN");

    const cAgents = mockContainer();
    renderAgentsView(cAgents, () => {});
    assertNoHan(cAgents.innerHTML, "renderAgentsView EN");

    const cSchedules = mockContainer();
    renderSchedulesView(cSchedules, () => {});
    assertNoHan(cSchedules.innerHTML, "renderSchedulesView EN");

    resetSettingsCache();
    const cSettings = mockContainer();
    // 跳过异步拉取，仅验证同步首帧渲染（把 select 里的 "简体中文 (zh-CN)" 选项名排除）
    renderSettingsDrawer(cSettings, () => {});
    assertNoHan(cSettings.innerHTML.replace("简体中文 (zh-CN)", ""), "renderSettingsDrawer EN");

    resetAddModalState("agent");
    const cAdd = mockContainer();
    renderAddModal(cAdd, () => {});
    assertNoHan(cAdd.innerHTML, "renderAddModal EN");

    const cAddWorker = mockContainer();
    renderAddWorkerModal(cAddWorker, () => {});
    assertNoHan(cAddWorker.innerHTML, "renderAddWorkerModal EN");

    resetDispatchModalState();
    const cDispatch = mockContainer();
    renderDispatchModal(cDispatch, () => {});
    assertNoHan(cDispatch.innerHTML, "renderDispatchModal EN");

    resetScheduleModalState("hub", null);
    const cSchModal = mockContainer();
    renderScheduleModal(cSchModal, () => {});
    assertNoHan(cSchModal.innerHTML, "renderScheduleModal EN");

    const cDevDrawer = mockContainer();
    renderDeviceDrawer(cDevDrawer, () => {});
    assertNoHan(cDevDrawer.innerHTML, "renderDeviceDrawer EN (cached ZH doctor report)");

    // PR #241: T3 执行摘要 5 态控件在英文模式下零中文泄漏
    const t3State = {
      ...sampleState,
      devices: [
        {
          ...sampleState.devices[0],
          capabilities: {
            ...sampleState.devices[0].capabilities,
            supports_worker_transcript_toggle: true,
          },
        },
      ],
      agents: [
        ...sampleState.agents,
        {
          id: "mac-mini--t3",
          name: "T3 Code",
          role: "worker",
          kind: "device-worker",
          device_id: "mac-mini",
          worker_key: "t3",
          enabled: true,
          online: true,
          last_seen_at: now - 5_000,
          capabilities: {
            cli_type: "t3",
            save_transcript_excerpts: true,
          },
        },
      ],
    };
    store.state = t3State;
    for (const variant of [
      { online: true, remote: true, supports: true, enabled: true },
      { online: true, remote: true, supports: true, enabled: false },
      { online: true, remote: false, supports: true, enabled: true },
      { online: false, remote: true, supports: true, enabled: true },
      { online: true, remote: true, supports: false, enabled: true },
    ]) {
      t3State.devices[0].online = variant.online;
      t3State.devices[0].capabilities.remote_settings_enabled = variant.remote;
      t3State.devices[0].capabilities.supports_worker_transcript_toggle = variant.supports;
      t3State.agents[2].capabilities.save_transcript_excerpts = variant.enabled;
      const cT3Dev = mockContainer();
      renderDeviceDrawer(cT3Dev, () => {});
      assertNoHan(cT3Dev.innerHTML, `renderDeviceDrawer EN T3 variant ${JSON.stringify(variant)}`);
    }
    store.state = sampleState;

    store.selectedScheduleKey = "__hub__:::nightly-sync";
    for (const tab of ["run", "history", "edit"]) {
      store.scheduleDrawerTab = tab;
      const cSchDrawer = mockContainer();
      renderScheduleDrawer(cSchDrawer, () => {});
      assertNoHan(cSchDrawer.innerHTML, `renderScheduleDrawer EN (${tab})`);
    }
  } finally {
    Object.assign(store, prevState);
    setLocale("zh-CN", { persist: false, notify: false });
  }
});

test("CLI: ah --help / --all / mcp / setup respect --lang en and AH_LOCALE=en", async () => {
  const shortEn = execFileSync(process.execPath, [AH_BIN, "--help", "--lang", "en"], { encoding: "utf8" });
  assert.match(shortEn, /Personal Multi-Agent Orchestration Hub CLI/);
  assert.match(shortEn, /Run `ah --help --all` to view all commands/);
  assertNoHan(shortEn, "ah --help --lang en");

  const fullEn = execFileSync(process.execPath, [AH_BIN, "--help", "--all"], {
    encoding: "utf8",
    env: { ...process.env, AH_LOCALE: "en" },
  });
  assert.match(fullEn, /^Operations:$/m);
  assert.match(fullEn, /^Tasks & Orchestration:$/m);
  assert.match(fullEn, /^Schedules & Files:$/m);
  assertNoHan(fullEn, "AH_LOCALE=en ah --help --all");

  const mcpEn = spawnSync(process.execPath, [AH_BIN, "mcp", "--lang", "en"], { encoding: "utf8" });
  assert.equal(mcpEn.status, 1);
  assert.match(mcpEn.stderr, /OAuth 2\.1/);
  assertNoHan(mcpEn.stderr, "ah mcp --lang en");

  const setupDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-setup-en-"));
  const cliSetupDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cli-setup-en-"));
  const joinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-join-en-"));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-agent-en-"));
  try {
    const logs = [];
    await runHubSetup({
      configDir: setupDir,
      noDevice: true,
      skipSkill: true,
      locale: "en",
      io: { log: (m) => logs.push(String(m)) },
    });
    const output = logs.join("\n");
    assert.match(output, /Hub initialized/);
    assertNoHan(output, "runHubSetup EN");
    const envContent = fs.readFileSync(path.join(setupDir, "app.env"), "utf8");
    assert.match(envContent, /AH_LOCALE="en"|AH_LOCALE=en/);

    // 真实 CLI 非交互路径：ah setup --yes --lang en 必须输出英文并持久化 AH_LOCALE=en
    const setupCli = spawnSync(
      process.execPath,
      [AH_BIN, "setup", "--yes", "--lang", "en", "--mode", "hub", "--no-device", "--skip-skill", "--config", cliSetupDir],
      { encoding: "utf8" }
    );
    assert.equal(setupCli.status, 0, setupCli.stderr);
    assert.match(setupCli.stdout, /Hub initialized/);
    assertNoHan(setupCli.stdout, "ah setup --yes --lang en stdout");
    const cliEnv = fs.readFileSync(path.join(cliSetupDir, "app.env"), "utf8");
    assert.match(cliEnv, /AH_LOCALE="en"|AH_LOCALE=en/);

    // ah join --lang en 与 ah ui --lang en --port abc 错误文案零中文
    const joinUsage = spawnSync(process.execPath, [AH_BIN, "join", "--lang", "en"], { encoding: "utf8" });
    assert.equal(joinUsage.status, 1);
    assert.match(joinUsage.stderr, /Usage: ah join/);
    assertNoHan(joinUsage.stderr, "ah join --lang en stderr");

    const uiPortErr = spawnSync(process.execPath, [AH_BIN, "ui", "--lang", "en", "--port", "abc"], { encoding: "utf8" });
    assert.equal(uiPortErr.status, 1);
    assert.match(uiPortErr.stderr, /Invalid --port value/);
    assertNoHan(uiPortErr.stderr, "ah ui --lang en --port abc stderr");

    // ah doctor --lang en / ah workers list --lang en / ah task create --lang en / ah setup --max-concurrent abc
    const docEn = spawnSync(process.execPath, [AH_BIN, "doctor", "--lang", "en", "--config", joinDir], { encoding: "utf8" });
    assert.match(docEn.stdout, /Missing .*config\.json/);
    assertNoHan(docEn.stdout, "ah doctor --lang en stdout");

    const workersEmptyEn = spawnSync(process.execPath, [AH_BIN, "workers", "list", "--lang", "en", "--config", joinDir], { encoding: "utf8" });
    assert.equal(workersEmptyEn.status, 0);
    assert.match(workersEmptyEn.stdout, /No local workers configured/);
    assertNoHan(workersEmptyEn.stdout, "ah workers list --lang en stdout");

    const taskCreateUsage = spawnSync(process.execPath, [AH_BIN, "task", "create", "--lang", "en"], { encoding: "utf8" });
    assert.equal(taskCreateUsage.status, 1);
    assert.match(taskCreateUsage.stderr, /Usage: ah task create/);
    assertNoHan(taskCreateUsage.stderr, "ah task create --lang en stderr");

    const badConc = spawnSync(
      process.execPath,
      [AH_BIN, "setup", "--yes", "--lang", "en", "--max-concurrent", "abc", "--config", joinDir],
      { encoding: "utf8" }
    );
    assert.equal(badConc.status, 1);
    assert.match(badConc.stderr, /--max-concurrent must be an integer/);
    assertNoHan(badConc.stderr, "ah setup --lang en --max-concurrent abc stderr");

    // P1-2: report / workflow / file / inbox / present / schedule / agents / task / workers --lang en 零中文
    const enCliProbes = [
      { args: ["report", "--lang", "en"], status: 0, expectStderr: /ah report warning:/ },
      { args: ["workflow", "show", "--lang", "en"], status: 1, expectStderr: /Usage: ah workflow show/ },
      { args: ["file", "upload", "--lang", "en"], status: 1, expectStderr: /Usage: ah file upload/ },
      { args: ["inbox", "show", "--lang", "en"], status: 1, expectStderr: /Usage: ah inbox show/ },
      { args: ["present", "approve", "--lang", "en"], status: 1, expectStderr: /Usage: ah present approve/ },
      { args: ["schedule", "ok", "--lang", "en"], status: 1, expectStderr: /Usage: ah schedule ok/ },
      { args: ["agents", "pause", "--lang", "en"], status: 1, expectStderr: /Usage: ah agents pause/ },
      { args: ["task", "delete", "--lang", "en"], status: 1, expectStderr: /Usage: ah task delete/ },
      { args: ["workers", "remove", "--lang", "en"], status: 1, expectStderr: /Usage: ah workers remove/ },
    ];
    for (const p of enCliProbes) {
      const res = spawnSync(process.execPath, [AH_BIN, ...p.args, "--config", joinDir], {
        encoding: "utf8",
        env: { ...process.env, AH_REPORT_URL: "", AH_REPORT_TOKEN: "" },
      });
      assert.equal(res.status, p.status, `ah ${p.args.join(" ")} exit code`);
      assert.match(res.stderr, p.expectStderr, `ah ${p.args.join(" ")} stderr`);
      assertNoHan(res.stdout, `ah ${p.args.join(" ")} stdout`);
      assertNoHan(res.stderr, `ah ${p.args.join(" ")} stderr`);
    }

    // runDeviceJoin & runAgentSetup 尊重 locale: "en"
    const joinLogs = [];
    await runDeviceJoin({
      paired: true, token: "device_test",
      configDir: joinDir,
      joinUrl: "http://127.0.0.1:8787",
      skipSkill: true,
      locale: "en",
      io: { log: (m) => joinLogs.push(String(m)) },
    });
    assertNoHan(joinLogs.join("\n"), "runDeviceJoin EN");
    assert.match(fs.readFileSync(path.join(joinDir, "app.env"), "utf8"), /AH_LOCALE="en"|AH_LOCALE=en/);

    const agentLogs = [];
    await runAgentSetup({
      configDir: agentDir,
      joinUrl: "http://127.0.0.1:8787",
      agentId: "bot-en",
      skipSkill: true,
      locale: "en",
      fetchFn: null,
      io: { log: (m) => agentLogs.push(String(m)) },
    });
    assertNoHan(agentLogs.join("\n"), "runAgentSetup EN");
    assert.match(fs.readFileSync(path.join(agentDir, "app.env"), "utf8"), /AH_LOCALE="en"|AH_LOCALE=en/);
  } finally {
    fs.rmSync(setupDir, { recursive: true, force: true });
    fs.rmSync(cliSetupDir, { recursive: true, force: true });
    fs.rmSync(joinDir, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
