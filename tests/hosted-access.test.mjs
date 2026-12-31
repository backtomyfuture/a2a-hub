import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { createSessionCookieValue } from "../src/server/auth.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// node:test 的 after 钩子按注册顺序执行；资源须逆序释放，且每拿到一个就立即登记。
const cleanupStacks = new WeakMap();
function defer(t, fn) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      const errors = [];
      for (const task of stack.reverse()) {
        try {
          await task();
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length) throw new AggregateError(errors, "清理失败");
    });
  }
  stack.push(fn);
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function reqJson(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null
        ? null
        : typeof body === "string"
          ? body
          : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          Host: "tenant.hub.test",
          ...(payload !== null && !headers["Content-Type"]
            ? { "Content-Type": "application/json" }
            : {}),
          ...(payload !== null ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error(`请求超时: ${method} ${reqPath}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractHiddenInput(html, name) {
  const re = new RegExp(`<input[^>]+name="${name}"[^>]+value="([^"]*)"`, "i");
  const m = re.exec(html);
  return m ? m[1] : "";
}

test("PR03: 托管机主认证、CSRF/Origin、禁止降级、宿主与旧发证入口禁用、环境变量隔离及敏感设置掩码", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-pr03-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  const sentinelSecret = "SENTINEL_PLATFORM_SECRET_991122";
  const savedEnv = {};
  defer(t, () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const injectedKeys = {
    AH_API_TOKEN: `ah_owner_${sentinelSecret}`,
    AH_FEISHU_WEBHOOK: `https://open.feishu.cn/open-apis/bot/v2/hook/${sentinelSecret}`,
    AH_BARK_URL: `https://api.day.app/${sentinelSecret}`,
    AH_TELEGRAM_BOT_TOKEN: `12345:${sentinelSecret}`,
    AH_FEISHU_APP_SECRET: sentinelSecret,
    AH_PUBLIC_URL: "https://hijack.platform.test",
    PLATFORM_ONLY_SECRET: sentinelSecret,
  };
  for (const [k, v] of Object.entries(injectedKeys)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }

  let beginLoginCalls = 0;
  let logoutCalls = 0;
  const hostedPolicy = {
    async resolveOwner(req) {
      const c = String(req.headers.cookie || "");
      if (c.includes("cloud_owner=valid")) {
        return {
          id: "owner",
          kind: "owner",
          authenticated: true,
          viaCookie: true,
          csrfToken: "csrf_tok_tenant_1",
        };
      }
      return null;
    },
    async beginLogin(req, res) {
      beginLoginCalls += 1;
      res.writeHead(302, { Location: `https://platform.hub.test/login?next=${encodeURIComponent(req.url || "/")}` });
      res.end();
    },
    async logout(_req, res) {
      logoutCalls += 1;
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": "cloud_owner=; Path=/; Max-Age=0",
      });
      res.end(JSON.stringify({ ok: true, cleared: true }));
    },
  };

  let rt = await startHubRuntime({
    configDir: dir,
    hosted: true,
    publicUrl: "https://tenant.hub.test",
    env: {},
    hostedPolicy,
    withDeviceDaemon: false,
  });

  defer(t, () => rt.stop());

  const server = http.createServer((req, res) => {
    void rt.handleHttpRequest(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  defer(t, () => closeServer(server));
  const { port } = server.address();

  const ownerReadHeaders = { Cookie: "cloud_owner=valid" };
  const ownerWriteHeaders = {
    Cookie: "cloud_owner=valid",
    Origin: "https://tenant.hub.test",
    "Sec-Fetch-Site": "same-origin",
    "X-AH-CSRF": "csrf_tok_tenant_1",
  };

  // 1. /api/v1/auth/session 未登录与已登录响应
  const sessAnon = await reqJson(port, "GET", "/api/v1/auth/session");
  assert.equal(sessAnon.status, 200);
  assert.equal(sessAnon.json.hosted, true);
  assert.equal(sessAnon.json.authenticated, false);
  assert.equal(sessAnon.json.csrf_token, null);

  const sessOwner = await reqJson(port, "GET", "/api/v1/auth/session", { headers: ownerReadHeaders });
  assert.equal(sessOwner.status, 200);
  assert.equal(sessOwner.json.hosted, true);
  assert.equal(sessOwner.json.authenticated, true);
  assert.equal(sessOwner.json.csrf_token, "csrf_tok_tenant_1");
  assert.deepEqual(sessOwner.json.capabilities, { outbound: false, mcp_events: false });

  // 2. 托管 API 未登录返回 401；旧登录、静态口令、旧 Cookie、显式无效 Authorization 均被拒
  assert.equal((await reqJson(port, "GET", "/api/v1/state")).status, 401);
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/auth/login", { body: { token: injectedKeys.AH_API_TOKEN } })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "GET", "/api/v1/state", { headers: { Authorization: `Bearer ${injectedKeys.AH_API_TOKEN}` } })).status,
    401
  );
  const legacyCookie = createSessionCookieValue(injectedKeys.AH_API_TOKEN, rt.serverSecret);
  assert.equal(
    (await reqJson(port, "GET", "/api/v1/state", { headers: { Cookie: `ah_session=${legacyCookie}` } })).status,
    401
  );
  for (const badAuth of ["", "   ", "Basic Zm9vOmJhcg==", "Bearer ", "Bearer bogus_tok"]) {
    const r = await reqJson(port, "GET", "/api/v1/state", {
      headers: { ...ownerReadHeaders, Authorization: badAuth },
    });
    assert.equal(r.status, 401, `Authorization=${JSON.stringify(badAuth)} 不得降级为 Cookie`);
  }

  // 3. ?login= 与本机节点、回环码、宿主预设扫描、旧设备/HTTP Agent 发证入口全部禁用
  assert.equal((await reqJson(port, "GET", "/?login=anything")).status, 403);
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/auth/loopback-login-code", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal((await reqJson(port, "GET", "/api/v1/local-node/status", { headers: ownerReadHeaders })).status, 403);
  assert.equal((await reqJson(port, "GET", "/api/v1/worker-presets", { headers: ownerReadHeaders })).status, 403);
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/devices", { headers: ownerWriteHeaders, body: { name: "Mac" } })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/agents", {
      headers: ownerWriteHeaders,
      body: { id: "muse", name: "Muse", platform: "muse" },
    })).status,
    403
  );

  // 壳直调 store 创建设备和 HTTP Agent 后，轮换与旧提示词依然被禁止
  rt.store.upsertDevice({ id: "mac1", name: "Mac 1", issueToken: true });
  const { token: museToken } = rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", platform: "muse", issueToken: true });
  assert.ok(museToken);
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/devices/mac1/rotate-token", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/devices/mac1/workers/scan", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/devices/mac1/refresh-capabilities", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/devices/mac1/settings", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/agents/muse/rotate-token", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "GET", "/api/v1/agents/muse/onboarding", { headers: ownerReadHeaders })).status,
    403
  );

  // 4. 保留 MCP Agent 创建与专属路径接入提示词，且 Cookie 写受 Origin + X-AH-CSRF 保护
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/agents", {
      headers: { Cookie: "cloud_owner=valid", Origin: "https://evil.test", "X-AH-CSRF": "csrf_tok_tenant_1" },
      body: { id: "claude-mcp", name: "Claude MCP", platform: "gemini", role: "leader" },
    })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/agents", {
      headers: { Cookie: "cloud_owner=valid", Origin: "https://tenant.hub.test", "X-AH-CSRF": "wrong_csrf" },
      body: { id: "claude-mcp", name: "Claude MCP", platform: "gemini", role: "leader" },
    })).status,
    403
  );
  const mcpAgentRes = await reqJson(port, "POST", "/api/v1/agents", {
    headers: ownerWriteHeaders,
    body: { id: "claude-mcp", name: "Claude MCP", platform: "gemini", role: "leader" },
  });
  assert.equal(mcpAgentRes.status, 201);
  assert.equal(mcpAgentRes.json.token, null);
  assert.equal(mcpAgentRes.json.connect_mode, "mcp");
  assert.equal(mcpAgentRes.json.mcp_onboarding.mcp_url, "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp");
  assert.doesNotMatch(mcpAgentRes.json.onboarding_prompt, /inbox\.task_ready|leader\.updates_ready/);
  const hostedTemplates = await reqJson(port, "GET", "/api/v1/templates", { headers: ownerReadHeaders });
  assert.equal(hostedTemplates.status, 200);
  assert.equal(hostedTemplates.json.templates.some((t) => t.id === "chatgpt-dot" || t.transport === "webhook"), false);
  assert.equal((await reqJson(port, "POST", "/api/v1/agents", {
    headers: ownerWriteHeaders,
    body: { id: "blocked-events", name: "Blocked Events", platform: "generic", transport: "mcp_events" },
  })).status, 403);
  const legacyTpl = await reqJson(port, "POST", "/api/v1/agents", {
    headers: ownerWriteHeaders,
    body: { id: "dot-poll", name: "Dot via polling", platform: "chatgpt-dot" },
  });
  assert.equal(legacyTpl.status, 201);
  assert.doesNotMatch(legacyTpl.json.onboarding_prompt, /inbox\.task_ready|leader\.updates_ready/);


  // 5. 环境变量哨兵零泄露 + 敏感设置掩码与保留/更新/删除分离 + 固定 public_url 锁定
  const settingsGet0 = await reqJson(port, "GET", "/api/v1/admin/settings", { headers: ownerReadHeaders });
  assert.equal(settingsGet0.status, 200);
  assert.equal(settingsGet0.text.includes(sentinelSecret), false);
  assert.equal(settingsGet0.json.hub_url, "https://tenant.hub.test");
  assert.equal(settingsGet0.json.hosted, true);
  assert.equal(settingsGet0.json.feishu_app.status.hosted_disabled, true);

  const stateRes = await reqJson(port, "GET", "/api/v1/state", { headers: ownerReadHeaders });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.text.includes(sentinelSecret), false);
  assert.equal(stateRes.json.auth_required, true);
  assert.equal(stateRes.json.hosted, true);

  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: { public_url: "https://other.hub.test" },
    })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: { feishu_app_id: "cli_xxx" },
    })).status,
    403
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/notifier-test", { headers: ownerWriteHeaders, body: {} })).status,
    403
  );

  // 更新 -> 掩码回显 -> 保留 -> 拒收掩码回写 -> 显式删除
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: {
        bark_url: { action: "update", value: "https://api.day.app/tenant_secret_key_7788" },
        approval_links: true,
      },
    })).status,
    200
  );
  const settingsGet1 = await reqJson(port, "GET", "/api/v1/admin/settings", { headers: ownerReadHeaders });
  assert.equal(settingsGet1.json.notifier.bark_url_set, true);
  assert.equal(settingsGet1.text.includes("tenant_secret_key_7788"), false);
  assert.ok(settingsGet1.json.notifier.bark_url.startsWith("https://api.day.app/"));

  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: { bark_url: settingsGet1.json.notifier.bark_url },
    })).status,
    400
  );
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: { bark_url: { action: "keep" }, locale: "en" },
    })).status,
    200
  );
  const settingsGet2 = await reqJson(port, "GET", "/api/v1/admin/settings", { headers: ownerReadHeaders });
  assert.equal(settingsGet2.json.notifier.bark_url_set, true);
  assert.equal(settingsGet2.json.locale, "en");

  assert.equal(
    (await reqJson(port, "POST", "/api/v1/admin/settings", {
      headers: ownerWriteHeaders,
      body: { bark_url: { action: "delete" } },
    })).status,
    200
  );
  const settingsGet3 = await reqJson(port, "GET", "/api/v1/admin/settings", { headers: ownerReadHeaders });
  assert.equal(settingsGet3.json.notifier.bark_url_set, false);
  assert.equal(settingsGet3.json.notifier.bark_url, "");

  // 6. 托管 OAuth 授权流程（含伪造 Host 防护、未登录转 beginLogin、专属路径同意与 20 工具全量保留）
  const spoofPrm = await reqJson(port, "GET", "/.well-known/oauth-protected-resource/api/v1/mcp/agents/claude-mcp", {
    headers: { Host: "spoofed.evil.test", "X-Forwarded-Host": "spoofed.evil.test" },
  });
  assert.equal(spoofPrm.status, 200);
  assert.equal(spoofPrm.json.resource, "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp");

  const dcr = await reqJson(port, "POST", "/oauth/register", {
    body: {
      client_name: "Hosted MCP Test Client",
      redirect_uris: ["https://client.example.test/callback"],
    },
  });
  assert.equal(dcr.status, 201);
  const clientId = dcr.json.client_id;
  const verifier = "v".repeat(64);
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  const authQs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: "https://client.example.test/callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp",
    state: "st_123",
  }).toString();

  // 未登录走 beginLogin（绝不展示 owner_token 登录表单）
  const authUnauth = await reqJson(port, "GET", `/oauth/authorize?${authQs}`);
  assert.equal(authUnauth.status, 302);
  assert.equal(beginLoginCalls, 1);
  assert.equal(authUnauth.text.includes("owner_token"), false);

  // 已登录展示单助手确认卡并提交同意
  const authConsent = await reqJson(port, "GET", `/oauth/authorize?${authQs}`, { headers: ownerReadHeaders });
  assert.equal(authConsent.status, 200);
  const csrfCookie = String(authConsent.headers["set-cookie"]?.[0] || "").split(";")[0];
  const formCsrf = extractHiddenInput(authConsent.text, "csrf_token");
  assert.ok(csrfCookie.startsWith("ah_oauth_csrf="));
  assert.ok(formCsrf);

  const approveForm = new URLSearchParams({
    csrf_token: formCsrf,
    client_id: clientId,
    redirect_uri: "https://client.example.test/callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    resource: "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp",
    state: "st_123",
    target: "agent:claude-mcp",
    decision: "approve",
  }).toString();
  const approveRes = await reqJson(port, "POST", "/oauth/authorize", {
    headers: {
      ...ownerReadHeaders,
      Cookie: `${ownerReadHeaders.Cookie}; ${csrfCookie}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: approveForm,
  });
  assert.equal(approveRes.status, 302);
  const callbackUrl = new URL(approveRes.headers.location);
  const code = callbackUrl.searchParams.get("code");
  assert.ok(code);

  const tokRes = await reqJson(port, "POST", "/oauth/token", {
    body: {
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: "https://client.example.test/callback",
      code,
      code_verifier: verifier,
      resource: "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp",
    },
  });
  assert.equal(tokRes.status, 200);
  const accessToken = tokRes.json.access_token;

  // 验证专属路径 MCP tools/list 完整保留 20 个 Leader 工具
  const toolsListRes = await reqJson(port, "POST", "/api/v1/mcp/agents/claude-mcp", {
    headers: { Authorization: `Bearer ${accessToken}` },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  assert.equal(toolsListRes.status, 200);
  assert.equal(toolsListRes.json.result.tools.length, 20);

  // 7. 托管审批短链：未登录 GET 跳 beginLogin、POST 拒 401；登录后须带 CSRF 方可放行
  const dispatched = await reqJson(port, "POST", "/api/v1/tasks", {
    headers: ownerWriteHeaders,
    body: { to: "muse", title: "Need Approval", input_text: "run dangerous op" },
  });
  assert.equal(dispatched.status, 201, dispatched.text);
  const createdTask = dispatched.json.tasks[0];
  const museHeaders = { Authorization: `Bearer ${museToken}` };
  const claimed = await reqJson(port, "POST", `/api/v1/tasks/${createdTask.id}/claim`, { headers: museHeaders, body: {} });
  assert.equal(claimed.status, 200, claimed.text);
  const asked = await reqJson(port, "POST", `/api/v1/tasks/${createdTask.id}/auth`, {
    headers: museHeaders,
    body: {
      claim_token: claimed.json.task.claim_token,
      reason: "delete temp files",
      command_preview: "rm -rf /tmp/demo",
    },
  });
  assert.equal(asked.status, 200, asked.text);
  assert.equal(rt.store.getTask(createdTask.id).state, "auth-required");
  assert.equal(rt.approvalLinks.isEnabled(), true);
  const link = rt.approvalLinks.issueForTask(createdTask.id);
  const linkPath = new URL(link.url).pathname;

  const approveGetAnon = await reqJson(port, "GET", linkPath);
  assert.equal(approveGetAnon.status, 302);
  assert.equal(beginLoginCalls, 2);

  const approvePostAnon = await reqJson(port, "POST", linkPath, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "decision=approve",
  });
  assert.equal(approvePostAnon.status, 401);
  assert.equal(rt.store.getTask(createdTask.id).state, "auth-required");

  const approveGetOwner = await reqJson(port, "GET", linkPath, { headers: ownerReadHeaders });
  assert.equal(approveGetOwner.status, 200);
  const approvalCsrf = extractHiddenInput(approveGetOwner.text, "csrf_token");
  assert.equal(approvalCsrf, "csrf_tok_tenant_1");

  const approvePostNoCsrf = await reqJson(port, "POST", linkPath, {
    headers: { ...ownerReadHeaders, "Content-Type": "application/x-www-form-urlencoded" },
    body: "decision=approve",
  });
  assert.equal(approvePostNoCsrf.status, 403);
  assert.equal(rt.store.getTask(createdTask.id).state, "auth-required");

  const approvePostOk = await reqJson(port, "POST", linkPath, {
    headers: {
      ...ownerReadHeaders,
      Origin: "https://tenant.hub.test",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ decision: "approve", csrf_token: approvalCsrf }).toString(),
  });
  assert.equal(approvePostOk.status, 200);
  assert.equal(rt.store.getTask(createdTask.id).state, "submitted");

  // 短链一次性：重放不得再次生效；放行后执行端可重新认领
  const approveReplay = await reqJson(port, "POST", linkPath, {
    headers: {
      ...ownerReadHeaders,
      Origin: "https://tenant.hub.test",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ decision: "approve", csrf_token: approvalCsrf }).toString(),
  });
  assert.notEqual(approveReplay.status, 200);
  assert.equal(rt.store.getTask(createdTask.id).state, "submitted");
  const reclaimed = await reqJson(port, "POST", `/api/v1/tasks/${createdTask.id}/claim`, { headers: museHeaders, body: {} });
  assert.equal(reclaimed.status, 200, reclaimed.text);
  assert.equal(reclaimed.json.task.state, "working");

  // 8. 托管登出校验 Origin + CSRF 并委托 hostedPolicy.logout
  assert.equal(
    (await reqJson(port, "POST", "/api/v1/auth/logout", { headers: ownerReadHeaders })).status,
    403
  );
  const logoutOk = await reqJson(port, "POST", "/api/v1/auth/logout", { headers: ownerWriteHeaders });
  assert.equal(logoutOk.status, 200);
  assert.equal(logoutCalls, 1);

  // 9. 卸载重开后，旧代次 OAuth 表单 CSRF 令牌自动失效不可重放
  const consentBeforeReload = await reqJson(port, "GET", `/oauth/authorize?${authQs}`, { headers: ownerReadHeaders });
  const oldCsrfCookie = String(consentBeforeReload.headers["set-cookie"]?.[0] || "").split(";")[0];
  const oldFormCsrf = extractHiddenInput(consentBeforeReload.text, "csrf_token");
  await rt.stop();
  rt = await startHubRuntime({
    configDir: dir,
    hosted: true,
    publicUrl: "https://tenant.hub.test",
    env: {},
    hostedPolicy,
    withDeviceDaemon: false,
  });
  const replayAfterReload = await reqJson(port, "POST", "/oauth/authorize", {
    headers: {
      ...ownerReadHeaders,
      Cookie: `${ownerReadHeaders.Cookie}; ${oldCsrfCookie}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      csrf_token: oldFormCsrf,
      client_id: clientId,
      redirect_uri: "https://client.example.test/callback",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp",
      resource: "https://tenant.hub.test/api/v1/mcp/agents/claude-mcp",
      state: "st_123",
      target: "agent:claude-mcp",
      decision: "approve",
    }).toString(),
  });
  assert.equal(replayAfterReload.status, 403);
});
