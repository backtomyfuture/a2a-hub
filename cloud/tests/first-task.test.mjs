import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createPairRateLimiter, handlePair } from "../pair.mjs";
import { runPairJoin } from "../../src/cli/pair.mjs";
import { startHubRuntime } from "../../src/core/hub-runtime.mjs";
import { hashToken } from "../../src/store/db.mjs";
import { api, getApiCsrfToken, setApiCsrfToken } from "../../src/web/api.js";
import { renderAddModal, resetAddModalState } from "../../src/web/components/add-modal.js";
import { renderAgentDrawer } from "../../src/web/components/agent-drawer.js";
import { renderDeviceDrawer } from "../../src/web/components/device-drawer.js";
import { renderSettingsDrawer, resetSettingsCache } from "../../src/web/components/settings-drawer.js";
import { buildHomeViewModel } from "../../src/web/home-view-model.js";
import { setLocale } from "../../src/web/i18n.js";
import { isHostedDevicesEnabled, isHostedMode, setState, store } from "../../src/web/state.js";
import { renderAgentsView } from "../../src/web/views/agents.js";
import { clearHomeTransientState, renderHomeView } from "../../src/web/views/home.js";

const HAN_RE = /[\u4e00-\u9fff]/;

function createTempDir(prefix = "ah-cloud-first-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockContainer() {
  const listeners = new Map();
  let html = "";
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    classList: { toggle() {}, add() {}, remove() {} },
  };
}

function createSilentIo() {
  return { log() {}, error() {} };
}

test("PR09 First Task E2E: 双租户同名 Muse + 专属 MCP 助手隔离协作、附件交付与关网页定时执行", async () => {
  const rootDir = createTempDir("ah-first-e2e-");
  const platformDb = new DatabaseSync(path.join(rootDir, "platform.db"));
  const dirA = path.join(rootDir, "ten-a");
  const dirB = path.join(rootDir, "ten-b");
  const museHomeA = path.join(rootDir, "muse-home-a");
  const museHomeB = path.join(rootDir, "muse-home-b");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const rtA = await startHubRuntime({
    configDir: dirA,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_a", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });
  const rtB = await startHubRuntime({
    configDir: dirB,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_b", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });

  const makePairedGateway = (tenantId, slug, rt, cookieVal, csrfToken) => {
    const rateLimiter = createPairRateLimiter({ minPollGapMs: 0 });
    const srv = http.createServer(async (req, res) => {
      const origin = `http://127.0.0.1:${srv.address().port}`;
      const handled = await handlePair({
        req,
        res,
        db: platformDb,
        tenant: { id: tenantId, slug, state: "active", origin },
        runtime: rt,
        resolveOwner: async (r) =>
          String(r.headers.cookie || "").includes(cookieVal)
            ? { id: "owner", kind: "owner", authenticated: true, viaCookie: true, csrfToken }
            : null,
        rateLimiter,
        minPollIntervalMs: 0,
      });
      if (handled) return;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
      const fwdHeaders = { ...req.headers };
      delete fwdHeaders.host;
      const up = await fetch(`${rt.url}${req.url}`, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
      });
      const buf = Buffer.from(await up.arrayBuffer());
      const outH = {};
      up.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "transfer-encoding") outH[k] = v;
      });
      res.writeHead(up.status, outH);
      res.end(buf);
    });
    return srv;
  };

  const srvA = makePairedGateway("ten_a", "jia", rtA, "sess_a", "csrf_a");
  const srvB = makePairedGateway("ten_b", "yi", rtB, "sess_b", "csrf_b");
  await Promise.all([
    new Promise((r) => srvA.listen(0, "127.0.0.1", r)),
    new Promise((r) => srvB.listen(0, "127.0.0.1", r)),
  ]);
  const urlA = `http://127.0.0.1:${srvA.address().port}`;
  const urlB = `http://127.0.0.1:${srvB.address().port}`;

  try {
    // 1. 甲和乙各自配对同名 muse (leader)
    const pairMuse = async (url, cookie, csrf, homeDir) => {
      const res = await runPairJoin({
        joinUrl: url,
        kind: "agent",
        nodeId: "muse",
        agentRole: "leader",
        homeDir,
        skipSkill: true,
        sleepFn: async () => {},
        io: createSilentIo(),
        onPending: async (info) => {
          const c = await fetch(`${url}/_cloud/pair/confirm`, {
            method: "POST",
            headers: { Cookie: cookie, Origin: url, "X-AH-CSRF": csrf, "Content-Type": "application/json" },
            body: JSON.stringify({ pair_id: info.pairId, user_code: info.userCode, action: "approve" }),
          });
          assert.equal(c.status, 200);
        },
      });
      return fs.readFileSync(res.config.tokenFile, "utf8").trim();
    };

    const museTokA = await pairMuse(urlA, "sess_a", "csrf_a", museHomeA);
    const museTokB = await pairMuse(urlB, "sess_b", "csrf_b", museHomeB);

    // 2. 甲和乙各自创建同名 MCP 助手 writer（专属 MCP URL /api/v1/mcp/agents/writer，无静态 Token）
    const createWriter = async (baseUrl, ownerTok) => {
      const r = await fetch(`${baseUrl}/api/v1/agents`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "generic", id: "writer", name: "Writer", summary: "写作助手" }),
      });
      assert.equal(r.status, 201);
      const j = await r.json();
      assert.equal(j.token, null, "MCP 助手不签发静态 Token");
      assert.equal(j.mcp_onboarding.agent_mcp_url, `${baseUrl}/api/v1/mcp/agents/writer`);
      return j;
    };
    await createWriter(rtA.url, "owner_tok_a");
    await createWriter(rtB.url, "owner_tok_b");

    // 为两个租户的 writer 各自模拟授权 OAuth 令牌（通过内部 oauthService / store 保持真实鉴权路径）
    const issueWriterOAuth = (rt, suffix) => {
      const client = rt.store.createOAuthClient({
        clientName: `MCP Client ${suffix}`,
        redirectUris: ["https://client.example/cb"],
      });
      const rawAccess = `ah_oa_${crypto.randomBytes(16).toString("base64url")}`;
      const rawRefresh = `ah_or_${crypto.randomBytes(16).toString("base64url")}`;
      const now = Date.now();
      rt.store.createOAuthGrant({
        id: `gr_${suffix}`,
        clientId: client.client_id,
        actorKind: "agent",
        actorId: "writer",
        scope: "mcp",
        accessTokenHash: hashToken(rawAccess),
        refreshTokenHash: hashToken(rawRefresh),
        accessTokenExpiresAt: now + 3600_000,
        refreshTokenExpiresAt: now + 86_400_000,
      });
      return rawAccess;
    };
    const writerTokA = issueWriterOAuth(rtA, "a");
    const writerTokB = issueWriterOAuth(rtB, "b");

    // 3. 甲上传附件并向 muse 发起同 context_id 任务；muse 领取后派给 writer，writer 通过专属 MCP 接单并交回执
    const uploadA = await fetch(`${rtA.url}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: "Bearer owner_tok_a",
        "Content-Type": "text/plain",
        "X-File-Name": encodeURIComponent("brief.txt"),
      },
      body: "甲户专属机密素材",
    });
    assert.equal(uploadA.status, 201);
    const fileA = (await uploadA.json()).file;

    const dispatchA = await fetch(`${rtA.url}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok_a", "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "muse",
        context_id: "ctx_shared",
        title: "甲户首单协作",
        input_text: "请交给 writer 总结附件",
        attachments: [{ uri: fileA.uri, name: fileA.name }],
      }),
    });
    assert.equal(dispatchA.status, 201);
    const rootTaskA = (await dispatchA.json()).tasks[0];

    // 乙户用同一 context_id 也建一单，验证完全隔离
    const dispatchB = await fetch(`${rtB.url}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok_b", "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "muse",
        context_id: "ctx_shared",
        title: "乙户独立任务",
        input_text: "乙户自己的事",
      }),
    });
    assert.equal(dispatchB.status, 201);

    // 甲户 muse 轮询并认领
    const pollMuseA = await (
      await fetch(`${urlA}/api/v1/agents/muse/poll?timeout=0`, {
        headers: { Authorization: `Bearer ${museTokA}` },
      })
    ).json();
    assert.equal(pollMuseA.tasks.length, 1);
    assert.equal(pollMuseA.tasks[0].id, rootTaskA.id);

    const claimMuseA = await (
      await fetch(`${urlA}/api/v1/tasks/${rootTaskA.id}/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${museTokA}`, "Content-Type": "application/json" },
        body: "{}",
      })
    ).json();
    const museClaimTok = claimMuseA.task.claim_token;

    // 甲户 muse 派子任务给 writer
    const subDispatch = await (
      await fetch(`${urlA}/api/v1/tasks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${museTokA}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: "writer",
          context_id: "ctx_shared",
          parent_task_id: rootTaskA.id,
          title: "整理摘要",
          input_text: "请阅读附件并输出摘要",
          attachments: [{ uri: fileA.uri, name: fileA.name }],
        }),
      })
    ).json();
    const subTaskA = subDispatch.tasks[0];

    // 甲户 writer 通过专属 MCP 入口认领并提交回执；同时验证乙户 writer 看不到甲户任务
    const mcpCall = async (baseUrl, token, method, params) => {
      const r = await fetch(`${baseUrl}/api/v1/mcp/agents/writer`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.error, undefined, `MCP error: ${JSON.stringify(j.error)}`);
      return j.result;
    };

    // 反向对照：跨户令牌与伪造令牌在专属 MCP 入口一律 401
    for (const [url, tok] of [[rtB.url, writerTokA], [rtA.url, writerTokB], [rtA.url, "ah_oa_forged"]]) {
      const denied = await fetch(`${url}/api/v1/mcp/agents/writer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(denied.status, 401);
    }

    const pollWriterB = await mcpCall(rtB.url, writerTokB, "tools/call", {
      name: "a2a_poll_inbox",
      arguments: { auto_claim: true },
    });
    assert.equal(pollWriterB.structuredContent.claimed_task, undefined, "乙户 writer 绝不能看到甲户任务");
    assert.deepEqual(pollWriterB.structuredContent.tasks, []);

    const pollWriterA = await mcpCall(rtA.url, writerTokA, "tools/call", {
      name: "a2a_poll_inbox",
      arguments: { auto_claim: true },
    });
    const claimedSub = pollWriterA.structuredContent.claimed_task;
    assert.equal(claimedSub.id, subTaskA.id);

    const submitSub = await mcpCall(rtA.url, writerTokA, "tools/call", {
      name: "a2a_submit_receipt",
      arguments: {
        task_id: claimedSub.id,
        claim_token: claimedSub.claim_token,
        status: "completed",
        summary: "已完成附件摘要",
        text: "附件核心内容：甲户专属机密素材已核对。",
      },
    });
    assert.equal(submitSub.structuredContent.task.state, "completed");

    // 甲户 muse 拉取 updates 并提交根任务回执
    const updatesA = await (
      await fetch(`${urlA}/api/v1/agents/muse/updates?new=1`, {
        headers: { Authorization: `Bearer ${museTokA}` },
      })
    ).json();
    assert.ok(updatesA.updates.some((u) => u.id === subTaskA.id && u.state === "completed"));

    const doneRoot = await fetch(`${urlA}/api/v1/tasks/${rootTaskA.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${museTokA}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        claim_token: museClaimTok,
        summary: "甲户首单已完成",
        text: "writer 已完成附件摘要并交付。",
      }),
    });
    assert.equal(doneRoot.status, 200);

    // 核对跨户隔离：乙户看不到甲户任务与附件，甲户记录完整可读
    const stateA = await (await fetch(`${rtA.url}/api/v1/state`, { headers: { Authorization: "Bearer owner_tok_a" } })).json();
    const stateB = await (await fetch(`${rtB.url}/api/v1/state`, { headers: { Authorization: "Bearer owner_tok_b" } })).json();
    assert.ok(stateA.tasks.some((t) => t.id === rootTaskA.id && t.state === "completed"));
    assert.equal(stateB.tasks.some((t) => t.id === rootTaskA.id), false);
    assert.equal(stateB.tasks.some((t) => t.title === "甲户首单协作"), false);
    const crossFile = await fetch(`${rtB.url}/api/v1/files/${fileA.id}`, {
      headers: { Authorization: "Bearer owner_tok_b" },
    });
    assert.equal(crossFile.status, 404);

    // 4. 中台定时：无网页会话，仅由调度循环派给 writer；未到点不派、同一到点不重复派、不串户
    const createdSchedule = await fetch(`${rtA.url}/api/v1/schedules`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok_a", "Content-Type": "application/json" },
      body: JSON.stringify({ id: "daily-digest", cron_expr: "0 9 * * *", to: "writer", title: "定时摘要", input_text: "整理昨日素材" }),
    });
    assert.equal(createdSchedule.status, 201);
    const dueAt = rtA.store.getSchedule("__hub__", "daily-digest").next_run_at;
    const scheduledTasks = (rt) => rt.store.db.prepare("SELECT to_agent_id FROM tasks WHERE title = ?").all("定时摘要 · 执行任务");
    rtA.schedules.tick(dueAt - 1000);
    assert.equal(scheduledTasks(rtA).length, 0);
    rtA.schedules.tick(dueAt + 1000);
    rtA.schedules.tick(dueAt + 1000);
    assert.deepEqual(scheduledTasks(rtA).map((t) => t.to_agent_id), ["writer"]);
    assert.equal(scheduledTasks(rtB).length, 0);
    const pollScheduled = await mcpCall(rtA.url, writerTokA, "tools/call", {
      name: "a2a_poll_inbox",
      arguments: { auto_claim: true },
    });
    assert.equal(pollScheduled.structuredContent.claimed_task.title, "定时摘要 · 执行任务");
  } finally {
    await Promise.all([
      new Promise((r) => srvA.close(() => r())),
      new Promise((r) => srvB.close(() => r())),
    ]);
    await rtA.stop();
    await rtB.stop();
    platformDb.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Web Console Hosted Mode: CSRF 写请求头、隐藏宿主机与旧长期 Token UI、保留专属 MCP 与自托管体验", async () => {
  const prevFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (url, opts = {}) => {
    captured.push({ url: String(url), method: opts.method || "GET", headers: opts.headers || {} });
    if (String(url).includes("/api/v1/auth/session")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          authenticated: true,
          auth_required: true,
          hosted: true,
          csrf_token: "csrf_hosted_tok_123",
          devices_enabled: false,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const sess = await api.session();
    assert.equal(sess.hosted, true);
    assert.equal(getApiCsrfToken(), "csrf_hosted_tok_123");

    // GET 不强加 X-AH-CSRF，POST/PATCH/DELETE 与 uploadFile 必须带 X-AH-CSRF
    await api.state();
    await api.dispatchTask({ to: "muse", title: "t", input_text: "hi" });
    await api.updateAgent("muse", { enabled: true });
    await api.deleteAgent("muse");
    await api.uploadFile(new Blob(["abc"], { type: "text/plain" }));

    const getReq = captured.find((c) => c.url === "/api/v1/state");
    assert.equal(getReq.headers["X-AH-CSRF"], undefined);
    for (const writeUrl of ["/api/v1/tasks", "/api/v1/agents/muse", "/api/v1/files"]) {
      const hit = captured.find((c) => c.url === writeUrl);
      assert.equal(hit.headers["X-AH-CSRF"], "csrf_hosted_tok_123", `${writeUrl} 写请求必须携带 X-AH-CSRF`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    setApiCsrfToken("");
  }

  // 渲染托管态与自托管态控制台对比
  setLocale("zh-CN", { persist: false, notify: false });
  const baseState = {
    hub_url: "https://alice.hub.example",
    agents: [
      { id: "muse", name: "Muse", kind: "independent", role: "leader", platform: "muse", token_prefix: "ah_ag_xx", enabled: true, online: true },
      { id: "writer", name: "Writer", kind: "cloud", role: "worker", platform: "generic", enabled: true, online: true },
      { id: "mac-1--claude", name: "Claude", kind: "device-worker", device_id: "mac-1", worker_key: "claude", role: "worker", enabled: true, online: true },
    ],
    devices: [
      { id: "mac-1", name: "Mac mini", enabled: true, online: true, last_seen_at: Date.now(), capabilities: { remote_settings_enabled: true } },
    ],
    tasks: [],
    schedules: [],
  };

  setState({
    session: { authenticated: true, auth_required: true, hosted: true, csrf_token: "csrf_1", devices_enabled: false },
    state: baseState,
    templates: [
      { id: "generic", name: "通用 MCP", connect_mode: "mcp", role: "worker", transport: "poll", poll_interval_min: 5 },
      { id: "muse", name: "Muse", connect_mode: "http", role: "leader", transport: "longpoll", poll_interval_min: 2 },
      { id: "generic-http", name: "通用 HTTP", connect_mode: "http", role: "worker", transport: "poll", poll_interval_min: 5 },
    ],
    showAddModal: "muse",
    showSettingsDrawer: true,
    selectedAgentId: "muse",
    selectedDeviceId: "mac-1",
  });

  assert.equal(isHostedMode(), true);
  assert.equal(isHostedDevicesEnabled(), false);

  // 1. Add Modal（托管默认关闭电脑）
  resetAddModalState("muse");
  const modalBox = makeMockContainer();
  renderAddModal(modalBox, async () => {});
  assert.ok(modalBox.innerHTML.includes("连接 Muse"));
  assert.ok(modalBox.innerHTML.includes("连接其他助手"));
  assert.equal(modalBox.innerHTML.includes('data-add-tab="device"'), false, "默认关闭电脑配对 Tab");
  assert.ok(modalBox.innerHTML.includes("--pair --agent --node muse --agent-role leader"));
  assert.ok(modalBox.innerHTML.includes("/_cloud/pair"));

  // 切换到「连接其他助手」：只允许 MCP 模板，禁止 generic-http
  resetAddModalState("agent");
  renderAddModal(modalBox, async () => {});
  assert.ok(modalBox.innerHTML.includes('value="generic"'));
  assert.equal(modalBox.innerHTML.includes('value="generic-http"'), false, "托管模式必须关闭旧 HTTP 静态 Token 模板");
  assert.equal(modalBox.innerHTML.includes('value="wake_imessage"'), false, "托管模式不展示宿主机 iMessage 唤醒");

  // 启用电脑配对（PR13）：显示电脑配对 Tab 与「复制给本机助手」且不含长期 Token
  setState({ session: { ...store.session, devices_enabled: true }, showAddModal: "device" });
  resetAddModalState("device");
  renderAddModal(modalBox, async () => {});
  assert.ok(modalBox.innerHTML.includes('data-add-tab="device"'));
  assert.ok(modalBox.innerHTML.includes("复制给本机助手"));
  assert.ok(modalBox.innerHTML.includes("--pair"));

  // 2. Settings Drawer：隐藏宿主机本机面板、public_url 与飞书应用长连，保留 MCP 接入
  resetSettingsCache();
  const settingsBox = makeMockContainer();
  renderSettingsDrawer(settingsBox, async () => {});
  assert.equal(settingsBox.innerHTML.includes("btn-open-local-node"), false, "托管模式必须隐藏本机节点管理面板");
  assert.equal(settingsBox.innerHTML.includes('name="public_url"'), false, "托管模式不开放改写 public_url");
  assert.equal(settingsBox.innerHTML.includes('name="feishu_app_id"'), false, "托管模式关闭飞书应用长连");
  assert.ok(settingsBox.innerHTML.includes("MCP 接入"));

  // 3. Agent Drawer（Muse）：隐藏旧重设静态密码按钮，改展示无口令重新配对指引
  const agentBox = makeMockContainer();
  renderAgentDrawer(agentBox, async () => {});
  assert.equal(agentBox.innerHTML.includes("drawer-rotate-token"), false, "托管模式必须隐藏网页重置长期密码按钮");
  assert.ok(agentBox.innerHTML.includes("data-hosted-repair-hint"));
  assert.ok(agentBox.innerHTML.includes("/_cloud/pair"));

  // 4. Device Drawer & Agents View：隐藏远程配置与旧 rotateDeviceToken 入口
  const devBox = makeMockContainer();
  renderDeviceDrawer(devBox, async () => {});
  assert.ok(devBox.innerHTML.includes("data-hosted-device-policy-notice"));
  assert.equal(devBox.innerHTML.includes("device-imessage-form"), false);
  assert.equal(devBox.innerHTML.includes("data-device-worker-toggle"), false);

  const agentsBox = makeMockContainer();
  renderAgentsView(agentsBox, async () => {});
  assert.equal(agentsBox.innerHTML.includes("data-dev-rotate"), false, "托管模式不得调用旧 rotateDeviceToken");
  assert.equal(agentsBox.innerHTML.includes("data-dev-scan-workers"), false, "托管模式关闭远程扫描宿主机工具");
  assert.ok(agentsBox.innerHTML.includes("data-dev-delete"), "托管模式保留撤销/移除电脑入口");

  // 5. 切回自托管模式（hosted: false）：原样恢复全部自托管入口
  setState({ session: { authenticated: true, auth_required: true, hosted: false, csrf_token: "" }, showAddModal: "agent" });
  resetSettingsCache();
  renderSettingsDrawer(settingsBox, async () => {});
  assert.ok(settingsBox.innerHTML.includes("btn-open-local-node"), "自托管模式必须保留本机节点面板");
  renderAgentDrawer(agentBox, async () => {});
  assert.ok(agentBox.innerHTML.includes("drawer-rotate-token"), "自托管模式必须保留重设密码入口");
});

test("PR09 Home First-Task Onboarding: 仅保活未领取不误报完成、仅控制端提示、额度提示、超时诊断与中英文", async (t) => {
  const previousSessionStorage = globalThis.sessionStorage;
  let trackedTaskId = "";
  globalThis.sessionStorage = {
    getItem: (key) => key === "ah_onboarding_test_task_id" ? trackedTaskId : null,
    setItem: (key, value) => { if (key === "ah_onboarding_test_task_id") trackedTaskId = String(value); },
    removeItem: (key) => { if (key === "ah_onboarding_test_task_id") trackedTaskId = ""; },
  };
  t.after(() => {
    clearHomeTransientState();
    if (previousSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = previousSessionStorage;
  });
  const NOW = 1_750_000_000_000;
  setLocale("zh-CN", { persist: false, notify: false });
  clearHomeTransientState();

  // 1. 托管空户：首页先呈现「连接 Muse」与「连接其他助手」，无电脑入口
  setState({
    session: { authenticated: true, auth_required: true, hosted: true, csrf_token: "c1", devices_enabled: false },
    pollConnected: true,
    hasSyncedOnce: true,
    state: {
      agents: [],
      devices: [],
      tasks: [],
      threads: [],
      schedules: [],
      state_completeness: {
        has_existing_usage: false,
        has_effective_completion: false,
        has_workflow_history: false,
        tasks_total: 0,
        threads_total: 0,
      },
    },
  });
  const homeBox = makeMockContainer();
  renderHomeView(homeBox, async () => {});
  assert.ok(homeBox.innerHTML.includes("home-onboarding-add-muse"));
  assert.ok(homeBox.innerHTML.includes("home-onboarding-add-mcp"));
  assert.equal(homeBox.innerHTML.includes("home-onboarding-add-device"), false);

  // 2. 只接控制端时提示添加执行助手
  const ctlOnlyVm = buildHomeViewModel(
    {
      agents: [{ id: "ctl_1", name: "Claude Desktop", kind: "controller", enabled: true, online: true }],
      devices: [],
      tasks: [],
      threads: [],
      schedules: [],
      state_completeness: { has_existing_usage: false, has_effective_completion: false, has_workflow_history: false },
    },
    { now: NOW }
  );
  assert.equal(ctlOnlyVm.onboarding.phase, "connect_first");
  assert.equal(ctlOnlyVm.onboarding.controllerOnly, true);
  setState({
    state: {
      agents: [{ id: "ctl_1", name: "Claude Desktop", kind: "controller", enabled: true, online: true }],
      devices: [],
      tasks: [],
      threads: [],
      schedules: [],
      state_completeness: { has_existing_usage: false, has_effective_completion: false, has_workflow_history: false },
    },
  });
  renderHomeView(homeBox, async () => {});
  assert.ok(homeBox.innerHTML.includes("外部控制端"));
  assert.ok(homeBox.innerHTML.includes('data-controller-only="1"'));

  // 3. 准备发首单：明确提示消耗用户自身模型额度，不自动派单
  setState({
    state: {
      agents: [{ id: "muse", name: "Muse", kind: "independent", role: "leader", enabled: true, online: true }],
      devices: [],
      tasks: [],
      threads: [],
      schedules: [],
      state_completeness: { has_existing_usage: false, has_effective_completion: false, has_workflow_history: false },
    },
  });
  renderHomeView(homeBox, async () => {});
  assert.ok(homeBox.innerHTML.includes("模型额度"));

  // 4. 只有保活、没有领取（submitted）：不得误报完成，明确区分「已连接 → 待领取 → 终态回执」，超时给出诊断与重试
  const queuedState = {
    agents: [{ id: "muse", name: "Muse", kind: "independent", role: "leader", enabled: true, online: true }],
    devices: [],
    tasks: [
      {
        id: "tsk_keepalive_only",
        context_id: "ctx_test_1",
        to_agent_id: "muse",
        state: "submitted",
        title: "连接测试",
        created_at: NOW - 60_000,
        updated_at: NOW - 60_000,
      },
    ],
    threads: [],
    schedules: [],
    state_completeness: { has_existing_usage: false, has_effective_completion: false, has_workflow_history: false, tasks_total: 1 },
  };
  trackedTaskId = queuedState.tasks[0].id;
  const queuedVm = buildHomeViewModel(queuedState, { now: NOW, onboardingTestTaskId: trackedTaskId });
  assert.equal(queuedVm.onboarding.phase, "waiting_result");
  assert.equal(queuedVm.onboarding.waitingTaskState, "submitted");
  assert.equal(queuedVm.onboarding.waitingTimedOut, true);
  assert.notEqual(queuedVm.onboarding.phase, "suggestions");

  setState({ state: { ...queuedState, tasks: [{ ...queuedState.tasks[0], created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000 }] } });
  renderHomeView(homeBox, async () => {});
  assert.ok(homeBox.innerHTML.includes('data-waiting-state="submitted"'));
  assert.ok(homeBox.innerHTML.includes("仅保持在线保活但未领取时不会算完成"));
  assert.ok(homeBox.innerHTML.includes("data-onboarding-timeout-diag"));
  assert.ok(homeBox.innerHTML.includes("home-onboarding-retry-waiting"));

  // 5. 已被领取（working）：状态切为「已领取」，等待终态回执
  const workingVm = buildHomeViewModel(
    {
      ...queuedState,
      tasks: [{ ...queuedState.tasks[0], state: "working", created_at: NOW - 5_000, updated_at: NOW - 2_000 }],
    },
    { now: NOW, onboardingTestTaskId: trackedTaskId }
  );
  assert.equal(workingVm.onboarding.phase, "waiting_result");
  assert.equal(workingVm.onboarding.waitingTaskState, "working");
  assert.equal(workingVm.onboarding.waitingTimedOut, false);

  // 5b. 首单测试失败沿用统一失败分类与脱敏，且无关普通任务不混入首单提示
  // 失败行必须由真实 fail 接口产生：落库的 error_message 是统一分类后的文案，而非上游原文
  const failedStateViaHub = async (failBody) => {
    const dir = createTempDir("ah-first-fail-");
    const rt = await startHubRuntime({
      configDir: dir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "owner_tok_f", AH_NOTIFY_ON: "off" },
      withDeviceDaemon: false,
    });
    const call = async (token, method, route, body) => {
      const r = await fetch(`${rt.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.ok(r.ok, `${method} ${route} -> ${r.status}`);
      return r.json();
    };
    try {
      const muse = await call("owner_tok_f", "POST", "/api/v1/agents", { platform: "muse", id: "muse", name: "Muse", role: "leader" });
      const { tasks } = await call("owner_tok_f", "POST", "/api/v1/tasks", { to: "muse", title: "连接测试", input_text: "ping" });
      const { task } = await call(muse.token, "POST", `/api/v1/tasks/${tasks[0].id}/claim`, {});
      await call(muse.token, "POST", `/api/v1/tasks/${task.id}/fail`, { claim_token: task.claim_token, ...failBody });
      return { state: await call("owner_tok_f", "GET", "/api/v1/state"), taskId: task.id };
    } finally {
      await rt.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const quota = await failedStateViaHub({ error: "provider-raw-error sk-secret-token-123", error_class: "quota_exhausted" });
  const failedFirstVm = buildHomeViewModel(quota.state, { now: Date.now(), onboardingTestTaskId: quota.taskId });
  assert.equal(failedFirstVm.onboarding.phase, "send_test");
  assert.equal(failedFirstVm.onboarding.lastAttemptOutcome, "failed");
  assert.match(failedFirstVm.onboarding.lastAttemptError, /额度/);
  assert.equal(failedFirstVm.onboarding.lastAttemptError.includes("provider-raw-error"), false);
  assert.equal(failedFirstVm.onboarding.lastAttemptError.includes("sk-secret-token-123"), false);

  // 反向对照：普通任务错误保留可诊断正文、不冒充额度问题，凭据仍脱敏
  const plain = await failedStateViaHub({ error: "build step failed sk-secret-token-123456789012", error_class: "task_error" });
  const plainVm = buildHomeViewModel(plain.state, { now: Date.now(), onboardingTestTaskId: plain.taskId });
  assert.match(plainVm.onboarding.lastAttemptError, /build step failed/);
  assert.doesNotMatch(plainVm.onboarding.lastAttemptError, /额度|sk-secret-token/);

  // 6. 英文模式下托管控制台无中文泄漏
  setLocale("en", { persist: false, notify: false });
  setState({
    state: {
      ...queuedState,
      tasks: [{ ...queuedState.tasks[0], title: "Connection test", created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000 }],
    },
  });
  renderHomeView(homeBox, async () => {});
  assert.equal(HAN_RE.test(homeBox.innerHTML), false, `English home onboarding leaked Chinese: ${homeBox.innerHTML}`);

  resetAddModalState("muse");
  setState({ showAddModal: "muse" });
  const enModal = makeMockContainer();
  renderAddModal(enModal, async () => {});
  assert.equal(HAN_RE.test(enModal.innerHTML), false, "English hosted add-modal leaked Chinese");
  setLocale("zh-CN", { persist: false, notify: false });
});

test("PR09 Home First-Task Onboarding: 无关普通任务失败不混入首单提示", () => {
  const NOW = 1_750_000_000_000;
  const unrelatedFailVm = buildHomeViewModel(
    {
      agents: [{ id: "muse", name: "Muse", kind: "independent", role: "leader", enabled: true, online: true }],
      devices: [],
      tasks: [
        {
          id: "tsk_unrelated",
          context_id: "ctx_other",
          to_agent_id: "muse",
          state: "failed",
          title: "待确认的失败",
          error_message: "provider-raw-error",
          receipt: { meta: { error_class: "quota_exhausted" } },
          created_at: NOW - 5_000,
          updated_at: NOW - 1_000,
        },
      ],
      threads: [],
      schedules: [],
      state_completeness: { has_existing_usage: false, has_effective_completion: false, has_workflow_history: false },
    },
    { now: NOW }
  );
  assert.equal(unrelatedFailVm.onboarding.lastAttemptOutcome, "");
  assert.equal(unrelatedFailVm.onboarding.lastAttemptError, "");
});
