import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  OAUTH_AUTH_CODE_TTL_MS,
  OAUTH_AUTH_FAIL_WINDOW_MS,
  OAUTH_ACCESS_TOKEN_TTL_SEC,
  OAUTH_REFRESH_GRACE_MS,
  resolveOAuthOrigin,
  sanitizeDisplayText,
} from "../src/core/oauth.mjs";
import { hashToken } from "../src/store/db.mjs";

function makePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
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
          resolve({
            status: res.statusCode,
            headers: res.headers,
            setCookies,
            raw,
            json,
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

function extractHiddenInput(html, name) {
  const re = new RegExp(`<input[^>]*\\bname=["']${name}["'][^>]*\\bvalue=["']([^"']*)["']`, "i");
  const m = re.exec(html);
  if (m) return m[1];
  const reAlt = new RegExp(`<input[^>]*\\bvalue=["']([^"']*)["'][^>]*\\bname=["']${name}["']`, "i");
  const mAlt = reAlt.exec(html);
  return mAlt ? mAlt[1] : "";
}

function extractCookiePair(setCookies, cookieName) {
  for (const item of setCookies || []) {
    const first = String(item || "").split(";")[0].trim();
    if (first.startsWith(`${cookieName}=`)) return first;
  }
  return "";
}

async function withOAuthHub(fn, { ownerToken = "oauth_owner_secret", publicUrl = "" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-oauth-"));
  const env = { AH_TIMEZONE: "Asia/Shanghai" };
  if (ownerToken) env.AH_API_TOKEN = ownerToken;
  if (publicUrl) {
    fs.writeFileSync(path.join(dir, "app.env"), `AH_PUBLIC_URL=${JSON.stringify(publicUrl)}\n`, { mode: 0o600 });
  }
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env,
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    await fn({ rt, owner, dir, ownerToken });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function registerClient(baseUrl, body, { ipHeaders = {} } = {}) {
  return rawHttpRequest(baseUrl, "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...ipHeaders },
    body: JSON.stringify(body),
  });
}

async function completeOAuthFlow({
  baseUrl,
  ownerToken,
  clientName = "Test MCP Client",
  redirectUri = "http://127.0.0.1:41999/callback",
  target = "controller",
  controllerName = "",
  sessionCookie = "",
  state = "st_xyz",
}) {
  const reg = await registerClient(baseUrl, {
    client_name: clientName,
    redirect_uris: [redirectUri],
  });
  assert.equal(reg.status, 201, reg.raw);
  const clientId = reg.json.client_id;
  const { codeVerifier, codeChallenge } = makePkcePair();

  const authQuery = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope: "mcp",
    state,
  });
  const getAuth = await rawHttpRequest(baseUrl, `/oauth/authorize?${authQuery.toString()}`, {
    method: "GET",
    headers: sessionCookie ? { Cookie: sessionCookie } : {},
  });
  assert.equal(getAuth.status, 200, getAuth.raw);

  const csrfToken = extractHiddenInput(getAuth.raw, "csrf_token");
  const csrfCookie = extractCookiePair(getAuth.setCookies, "ah_oauth_csrf");
  assert.ok(csrfToken && csrfCookie);

  const form = new URLSearchParams({
    csrf_token: csrfToken,
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope: "mcp",
    state,
    target,
    decision: "approve",
  });
  if (controllerName) form.set("controller_name", controllerName);
  if (!sessionCookie) form.set("owner_token", ownerToken);

  const cookies = [csrfCookie, sessionCookie].filter(Boolean).join("; ");
  const postAuth = await rawHttpRequest(baseUrl, "/oauth/authorize", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookies,
    },
    body: form.toString(),
  });
  assert.equal(postAuth.status, 302, postAuth.raw);
  const loc = new URL(postAuth.headers.location);
  assert.equal(loc.searchParams.get("state"), state);
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const tokenRes = await rawHttpRequest(baseUrl, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, tokenRes.raw);
  return {
    clientId,
    redirectUri,
    codeVerifier,
    codeChallenge,
    tokens: tokenRes.json,
    authResponseHeaders: postAuth.headers,
    setCookies: postAuth.setCookies,
  };
}

function mcpRpc(baseUrl, accessToken, payload, extraHeaders = {}) {
  return rawHttpRequest(baseUrl, "/api/v1/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
}

test("1 & 2. 401 WWW-Authenticate 挑战、双路径发现元数据与反向代理 Host 注入防护", async () => {
  await withOAuthHub(async ({ rt }) => {
    // 1) 无 Token 调 /api/v1/mcp（GET/POST）应返回 401 + WWW-Authenticate；其他 REST 不带 WWW-Authenticate
    const mcpUnauthPost = await rawHttpRequest(rt.url, "/api/v1/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(mcpUnauthPost.status, 401);
    const www1 = String(mcpUnauthPost.headers["www-authenticate"] || "");
    assert.match(www1, /^Bearer realm="a2a-hub", resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/api\/v1\/mcp"$/);
    assert.doesNotMatch(www1, /error="invalid_token"/);

    const mcpUnauthGet = await rawHttpRequest(rt.url, "/api/v1/mcp", { method: "GET" });
    assert.equal(mcpUnauthGet.status, 401);
    assert.ok(mcpUnauthGet.headers["www-authenticate"]);

    const mcpBadTok = await rawHttpRequest(rt.url, "/api/v1/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer ah_oa_invalid_or_expired", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" }),
    });
    assert.equal(mcpBadTok.status, 401);
    assert.match(String(mcpBadTok.headers["www-authenticate"] || ""), /error="invalid_token"/);

    const restUnauth = await rawHttpRequest(rt.url, "/api/v1/state", { method: "GET" });
    assert.equal(restUnauth.status, 401);
    assert.equal(restUnauth.headers["www-authenticate"], undefined, "非 MCP REST 401 不得携带 WWW-Authenticate");

    // 2) RFC 9728 & RFC 8414 双路径元数据完整性、resource 无末尾斜杠
    for (const p of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/v1/mcp",
    ]) {
      const r = await rawHttpRequest(rt.url, p);
      assert.equal(r.status, 200);
      assert.match(r.json.resource, /\/api\/v1\/mcp$/);
      assert.equal(r.json.resource.endsWith("/"), false);
      assert.deepEqual(r.json.authorization_servers, [rt.url]);
      assert.deepEqual(r.json.scopes_supported, ["mcp"]);
      assert.deepEqual(r.json.bearer_methods_supported, ["header"]);
    }

    for (const p of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/api/v1/mcp",
    ]) {
      const r = await rawHttpRequest(rt.url, p);
      assert.equal(r.status, 200);
      assert.equal(r.json.issuer, rt.url);
      assert.equal(r.json.authorization_endpoint, `${rt.url}/oauth/authorize`);
      assert.equal(r.json.token_endpoint, `${rt.url}/oauth/token`);
      assert.equal(r.json.registration_endpoint, `${rt.url}/oauth/register`);
      assert.equal(r.json.revocation_endpoint, `${rt.url}/oauth/revoke`);
      assert.deepEqual(r.json.code_challenge_methods_supported, ["S256"]);
      assert.deepEqual(r.json.token_endpoint_auth_methods_supported, ["none"]);
      assert.deepEqual(r.json.grant_types_supported, ["authorization_code", "refresh_token"]);
    }

    // 反向代理头推导 Origin
    const proxied = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp", {
      headers: {
        Host: "internal:8787",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "hub.example.com",
      },
    });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.json.resource, "https://hub.example.com/api/v1/mcp");
    assert.deepEqual(proxied.json.authorization_servers, ["https://hub.example.com"]);

    // 非法 Host 注入回退到本地 Origin
    for (const badHost of ["evil.com@good.com", "evil.com/path", "bad host", "evil.com?x=1", "evil.com#frag"]) {
      const injected = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server", {
        headers: { Host: badHost, "X-Forwarded-Proto": "https" },
      });
      assert.equal(injected.status, 200);
      assert.equal(injected.json.issuer, rt.url, `非法 Host (${badHost}) 必须回退到安全 Origin`);
    }
  });

  // 显式公网 AH_PUBLIC_URL 优先级高于请求头 Host
  await withOAuthHub(
    async ({ rt }) => {
      const r = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource", {
        headers: { Host: "spoofed.attacker.example", "X-Forwarded-Proto": "http" },
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.resource, "https://my-hub.example.com/api/v1/mcp");
    },
    { publicUrl: "https://my-hub.example.com/" }
  );
});

test("3. DCR 动态注册：白黑名单校验、单 IP 限流 429、200 客户端上限与 24h 僵尸清理", async () => {
  await withOAuthHub(async ({ rt }) => {
    let fakeNow = Date.now();
    rt.oauthService.setNow(() => fakeNow);

    const allowedUris = [
      "https://claude.ai/api/mcp/auth_callback",
      "http://127.0.0.1:5173/callback",
      "http://localhost/oauth/cb",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
    ];
    const okReg = await registerClient(rt.url, {
      client_name: "Allowed Client",
      redirect_uris: allowedUris,
    });
    assert.equal(okReg.status, 201);
    assert.equal(okReg.json.token_endpoint_auth_method, "none");

    for (const badUri of [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "file:///etc/passwd",
      "http://example.com/callback",
      "https://example.com/cb#fragment",
      "https://user@example.com/cb",
      "https://example.com/@user",
    ]) {
      const bad = await registerClient(rt.url, {
        client_name: "Bad",
        redirect_uris: [badUri],
      });
      assert.equal(bad.status, 400, `应拒绝非法 redirect_uri: ${badUri}`);
      assert.equal(bad.json.error, "invalid_redirect_uri");
    }

    const badAuthMethod = await registerClient(rt.url, {
      redirect_uris: ["https://claude.ai/cb"],
      token_endpoint_auth_method: "client_secret_basic",
    });
    assert.equal(badAuthMethod.status, 400);

    // 验证 200 上限 + 24h 僵尸自动清理
    // 1) 先塞满 200 条 25 小时前创建的无授权僵尸客户端
    const oldTs = fakeNow - 25 * 3600 * 1000;
    while (rt.store.countOAuthClients() < 200) {
      rt.store.createOAuthClient({
        clientName: "zombie",
        redirectUris: ["https://zombie.example.com/cb"],
        now: oldTs,
      });
    }
    assert.equal(rt.store.countOAuthClients(), 200);
    // 注册新客户端时应自动清理僵尸并成功
    const afterPrune = await registerClient(rt.url, {
      client_name: "Fresh After Prune",
      redirect_uris: ["https://fresh.example.com/cb"],
    });
    assert.equal(afterPrune.status, 201, afterPrune.raw);
    assert.ok(rt.store.countOAuthClients() < 200);

    // 2) 再塞满 200 条刚创建的客户端（未满 24h，不可清理）-> 再注册返回 429
    while (rt.store.countOAuthClients() < 200) {
      rt.store.createOAuthClient({
        clientName: "fresh-active",
        redirectUris: ["https://active.example.com/cb"],
        now: fakeNow,
      });
    }
    const capBlocked = await registerClient(rt.url, {
      client_name: "Over Cap",
      redirect_uris: ["https://over.example.com/cb"],
    });
    assert.equal(capBlocked.status, 429);
    assert.equal(capBlocked.json.error, "too_many_clients");

    // 3) 单 IP 速率限制（10 分钟内第 61 次触发 429；跨过窗口恢复）
    const windowStart = fakeNow + 11 * 60 * 1000;
    rt.oauthService.setNow(() => windowStart);
    for (let i = 0; i < 60; i++) {
      // 故意用 400 的简单请求也能计入单 IP 速率，避免受 200 客户端上限影响
      const r = await registerClient(rt.url, { redirect_uris: [] });
      assert.equal(r.status, 400);
    }
    const rateLimited = await registerClient(rt.url, { redirect_uris: ["https://x.example.com/cb"] });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.json.error, "too_many_requests");

    // 跨过 10 分钟窗口后恢复正常
    rt.oauthService.setNow(() => windowStart + 10 * 60 * 1000 + 1);
    const recovered = await registerClient(rt.url, { redirect_uris: [] });
    assert.equal(recovered.status, 400);
  });
});

test("4. 授权同意页安全：零 JS CSP、不跳非法回调、CSRF 403、错口令 401、已登录免密、禁绑 owner/device-worker 与拒绝", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    rt.store.upsertDevice({ id: "mac-local", name: "Mac" });
    rt.store.syncDeviceWorkers("mac-local", [{ key: "claude", name: "本机 Claude" }]);
    await owner.post("/api/v1/agents", { id: "grok-helper", name: "Grok 助手", role: "worker" });

    const reg = await registerClient(rt.url, {
      client_name: "Grok",
      redirect_uris: ["https://grok.com/oauth/callback", "http://127.0.0.1/cb"],
    });
    const clientId = reg.json.client_id;
    const { codeChallenge } = makePkcePair();

    // 非法 client_id / redirect_uri 绝不 302
    const badClient = await rawHttpRequest(
      rt.url,
      `/oauth/authorize?client_id=no_such&redirect_uri=${encodeURIComponent("https://evil.com/cb")}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    assert.equal(badClient.status, 400);
    assert.equal(badClient.headers.location, undefined);

    const badRedir = await rawHttpRequest(
      rt.url,
      `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent("https://evil.com/cb")}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=S256`
    );
    assert.equal(badRedir.status, 400);
    assert.equal(badRedir.headers.location, undefined);

    // 合法 client_id + redirect_uri 但缺 S256 -> 302 error=invalid_request
    const badPkce = await rawHttpRequest(
      rt.url,
      `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent("https://grok.com/oauth/callback")}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=plain&state=s1`
    );
    assert.equal(badPkce.status, 302);
    const badPkceLoc = new URL(badPkce.headers.location);
    assert.equal(badPkceLoc.origin, "https://grok.com");
    assert.equal(badPkceLoc.searchParams.get("error"), "invalid_request");
    assert.equal(badPkceLoc.searchParams.get("state"), "s1");

    // RFC 8707：不匹配的 resource -> 302 error=invalid_target
    const badResource = await rawHttpRequest(
      rt.url,
      `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent("https://grok.com/oauth/callback")}&response_type=code&code_challenge=${codeChallenge}&code_challenge_method=S256&resource=${encodeURIComponent("https://evil.example.com/api/v1/mcp")}&state=s_res`
    );
    assert.equal(badResource.status, 302);
    const badResLoc = new URL(badResource.headers.location);
    assert.equal(badResLoc.searchParams.get("error"), "invalid_target");
    assert.equal(badResLoc.searchParams.get("state"), "s_res");

    // 正常 GET 同意页（未登录）：只渲染第 1 步口令页，零 JS CSP + 防嵌入 + 零 Agent 信息泄漏 + 展示目标域名与完整 redirect_uri
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:45555/cb",
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: "st_page",
    });
    const page = await rawHttpRequest(rt.url, `/oauth/authorize?${qs.toString()}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers["x-frame-options"], "DENY");
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(
      page.headers["content-security-policy"],
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
    );
    assert.doesNotMatch(
      String(page.headers["content-security-policy"] || ""),
      /\bform-action\b/i,
      "授权页不得设置 form-action 'self'，否则 Chromium/Safari 会静默拦截 302 跨源回调"
    );
    assert.doesNotMatch(page.raw, /<script/i);
    assert.ok(page.raw.includes("http://127.0.0.1:45555"));
    assert.ok(page.raw.includes("http://127.0.0.1:45555/cb"));
    assert.ok(page.raw.includes('value="login"'));
    assert.equal(page.raw.includes("grok-helper"), false, "未登录第 1 步不得泄漏任何 Agent ID");
    assert.equal(page.raw.includes("Grok 助手"), false, "未登录第 1 步不得泄漏任何 Agent 名称");
    assert.equal(page.raw.includes("mac-local--claude"), false, "同意页不得暴露 device-worker");
    assert.equal(page.raw.includes('value="owner"'), false, "同意页不得提供 owner 选项");
    assert.equal(page.raw.includes('value="controller"'), false, "未登录第 1 步不得暴露控制端选项");

    // CSRF 缺失/伪造 -> 403 HTML（不 302）
    const noCsrf = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:45555/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        target: "controller",
        decision: "approve",
        owner_token: ownerToken,
      }).toString(),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.headers.location, undefined);

    // 错误口令 -> 401 重渲第 1 步登录页（依然零 Agent 信息）并换发新 CSRF Token
    const csrf1 = extractHiddenInput(page.raw, "csrf_token");
    const csrfCookie1 = extractCookiePair(page.setCookies, "ah_oauth_csrf");
    const wrongPass = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie1 },
      body: new URLSearchParams({
        csrf_token: csrf1,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:45555/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        target: "agent:grok-helper",
        owner_token: "wrong_secret",
        decision: "approve",
        state: "st_page",
      }).toString(),
    });
    assert.equal(wrongPass.status, 401);
    assert.equal(wrongPass.headers.location, undefined);
    assert.equal(wrongPass.raw.includes("grok-helper"), false, "错口令 401 页面不得泄漏 Agent ID");
    assert.equal(wrongPass.raw.includes("Grok 助手"), false, "错口令 401 页面不得泄漏 Agent 名称");
    const csrf2 = extractHiddenInput(wrongPass.raw, "csrf_token");
    const csrfCookie2 = extractCookiePair(wrongPass.setCookies, "ah_oauth_csrf");
    assert.ok(csrf2 && csrf2 !== csrf1);

    // 正确口令 decision=login -> 200 种入 ah_session 并渲染第 2 步页面（不自动预选撞名 Agent，默认选中 controller）
    await owner.post("/api/v1/agents", { id: "grok-leader", name: "Grok 总管", role: "leader" });
    const step2Res = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie2 },
      body: new URLSearchParams({
        csrf_token: csrf2,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:45555/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        owner_token: ownerToken,
        decision: "login",
        state: "st_page",
      }).toString(),
    });
    assert.equal(step2Res.status, 200);
    const step2SessionCookie = extractCookiePair(step2Res.setCookies, "ah_session");
    assert.ok(step2SessionCookie, "login 成功后应种入 ah_session Cookie");
    assert.ok(step2Res.raw.includes('value="agent:grok-helper"'));
    assert.ok(step2Res.raw.includes("Grok 助手"));
    assert.ok(step2Res.raw.includes("与维护自身名片"));
    assert.equal(step2Res.raw.includes('value="agent:grok-helper" checked'), false, "不得按 client_name 模糊预选 Agent");
    assert.ok(step2Res.raw.includes('value="controller" checked'), "第 2 步默认应选中 controller");
    assert.ok(
      step2Res.raw.indexOf('value="controller"') < step2Res.raw.indexOf('value="agent:grok-helper"'),
      "第 2 步外部控制端默认选项应排在 Agent 列表之前"
    );
    assert.ok(step2Res.raw.includes("http://127.0.0.1:45555/cb"));
    assert.equal(step2Res.raw.includes("mac-local--claude"), false, "同意页不得暴露 device-worker");
    assert.equal(step2Res.raw.includes('value="owner"'), false, "同意页不得提供 owner 选项");

    // 尝试绑定 owner 或 device-worker -> 403 HTML
    const csrfStep2 = extractHiddenInput(step2Res.raw, "csrf_token");
    const csrfCookieStep2 = extractCookiePair(step2Res.setCookies, "ah_oauth_csrf");
    const bindOwner = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [csrfCookieStep2, step2SessionCookie].join("; ") },
      body: new URLSearchParams({
        csrf_token: csrfStep2,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:45555/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        target: "owner",
        decision: "approve",
        state: "st_page",
      }).toString(),
    });
    assert.equal(bindOwner.status, 403);

    // 刷新页面测 device-worker 拦截
    const page2 = await rawHttpRequest(rt.url, `/oauth/authorize?${qs.toString()}`);
    const csrf3 = extractHiddenInput(page2.raw, "csrf_token");
    const csrfCookie3 = extractCookiePair(page2.setCookies, "ah_oauth_csrf");
    const bindDw = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie3 },
      body: new URLSearchParams({
        csrf_token: csrf3,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:45555/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        target: "agent:mac-local--claude",
        owner_token: ownerToken,
        decision: "approve",
        state: "st_page",
      }).toString(),
    });
    assert.equal(bindDw.status, 403);

    // 用户点击拒绝 -> 302 error=access_denied
    const denyQs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: "https://grok.com/oauth/callback",
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: "st_deny",
    });
    const page3 = await rawHttpRequest(rt.url, `/oauth/authorize?${denyQs.toString()}`);
    const csrf4 = extractHiddenInput(page3.raw, "csrf_token");
    const csrfCookie4 = extractCookiePair(page3.setCookies, "ah_oauth_csrf");
    const denied = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie4 },
      body: new URLSearchParams({
        csrf_token: csrf4,
        client_id: clientId,
        redirect_uri: "https://grok.com/oauth/callback",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        target: "agent:grok-helper",
        decision: "deny",
        state: "st_deny",
      }).toString(),
    });
    assert.equal(denied.status, 302);
    const denyLoc = new URL(denied.headers.location);
    assert.equal(denyLoc.searchParams.get("error"), "access_denied");
    assert.equal(denyLoc.searchParams.get("state"), "st_deny");

    // 已登录 ah_session Cookie 免输口令即可同意
    const loginRes = await rawHttpRequest(rt.url, "/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ownerToken }),
    });
    const sessionCookie = extractCookiePair(loginRes.setCookies, "ah_session");
    assert.ok(sessionCookie);
    const flowWithSession = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Session Client",
      redirectUri: "https://grok.com/oauth/callback",
      target: "agent:grok-helper",
      sessionCookie,
    });
    assert.ok(flowWithSession.tokens.access_token.startsWith("ah_oa_"));
  });
});

test("5. 绑定独立 Worker Agent 全链路：工具隔离、?token= 拒收、文件互访与 REST 纵深封堵", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    await owner.post("/api/v1/agents", {
      id: "grok-worker",
      name: "Grok Worker",
      role: "worker",
      kind: "cloud",
    });

    const flow = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Grok Web",
      redirectUri: "https://grok.com/oauth/callback",
      target: "agent:grok-worker",
    });
    const { access_token: accessToken } = flow.tokens;
    assert.match(accessToken, /^ah_oa_/);

    // ?token=ah_oa_... 在 /api/v1/mcp 上必须被拒 401
    const queryTokRejected = await rawHttpRequest(
      rt.url,
      `/api/v1/mcp?token=${encodeURIComponent(accessToken)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }
    );
    assert.equal(queryTokRejected.status, 401);

    // 正常 Bearer 调 initialize & tools/list：仅见 Worker 工具，不见 Leader 工具，且刷新 last_seen_at
    assert.equal(rt.store.getAgent("grok-worker").last_seen_at, null);
    const initRes = await mcpRpc(rt.url, accessToken, { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(initRes.status, 200);
    assert.ok(rt.store.getAgent("grok-worker").last_seen_at > 0);

    const listRes = await mcpRpc(rt.url, accessToken, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = (listRes.json.result?.tools || []).map((t) => t.name);
    assert.ok(toolNames.includes("a2a_poll_inbox"));
    assert.ok(toolNames.includes("a2a_claim_task"));
    assert.ok(toolNames.includes("a2a_submit_receipt"));
    assert.equal(toolNames.includes("a2a_dispatch_task"), false);
    assert.equal(toolNames.includes("a2a_run_schedule_now"), false);
    assert.ok(toolNames.includes("a2a_create_schedule"), "Worker 可见瘦身版 a2a_create_schedule");
    assert.ok(toolNames.includes("a2a_schedule_checkin"), "Worker 可见 a2a_schedule_checkin");

    // 允许调用 /api/v1/files 上传与下载
    const uploadRes = await rawHttpRequest(rt.url, "/api/v1/files", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "oauth-note.txt", content: "hello oauth file", mime: "text/plain" }),
    });
    assert.equal(uploadRes.status, 201, uploadRes.raw);
    const fileId = uploadRes.json.file.id;

    const dlRes = await rawHttpRequest(rt.url, `/api/v1/files/${fileId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.raw, "hello oauth file");

    const metaRes = await rawHttpRequest(rt.url, `/api/v1/files/${fileId}/meta`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.json.file.id, fileId);

    // 无关 REST 路由返回 403 oauth_scope_forbidden
    for (const p of ["/api/v1/state", "/api/v1/agents", "/api/v1/tasks", "/api/v1/admin/settings"]) {
      const denied = await rawHttpRequest(rt.url, p, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(denied.status, 403, `${p} 应被 OAuth 作用域纵深拦截`);
      assert.equal(denied.json.error, "oauth_scope_forbidden");
    }
  });
});

test("6. 绑定独立 Leader Agent 全链路：派单/看线程、单条断开、轮换 Token 与删除 Agent 级联吊销", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker" });
    await owner.post("/api/v1/agents", { id: "muse-leader", name: "Muse 总管", role: "leader" });

    const flow1 = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Claude Desktop",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      target: "agent:muse-leader",
    });

    // 可派单、可看线程
    const disp = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: { to: "worker-a", title: "OAuth Leader 派单", input_text: "请执行" },
      },
    });
    assert.equal(disp.status, 200);
    const dispOut = disp.json.result?.structuredContent;
    assert.equal(dispOut.ok, true);
    assert.equal(dispOut.from_node, "muse-leader");

    const threadRes = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "a2a_get_thread",
        arguments: { context_id: dispOut.context_id },
      },
    });
    assert.equal(threadRes.json.result?.structuredContent?.ok, true);

    // 绑定 Leader 的 OAuth 凭证可管理 >=30m 中台定时，受 <30m 护栏拦截，且不可越权访问 /api/v1/schedules REST
    const oaListSch = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "a2a_list_schedules", arguments: {} },
    });
    assert.equal(oaListSch.json.result?.isError, false);
    const oaTooFast = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "a2a_create_schedule", arguments: { name: "过频", every: "10m", to: ["worker-a"], input_text: "no" } },
    });
    assert.equal(oaTooFast.json.result?.isError, true);
    assert.equal(oaTooFast.json.result?.structuredContent?.error, "leader_interval_too_short");
    const oaCreateSch = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "a2a_create_schedule", arguments: { schedule_id: "oa-sch", name: "OAuth 定时", every: "1h", to: ["worker-a"], input_text: "ok" } },
    });
    assert.equal(oaCreateSch.json.result?.isError, false);
    assert.equal(oaCreateSch.json.result?.structuredContent?.schedule?.created_by, "muse-leader");
    const oaDelSch = await mcpRpc(rt.url, flow1.tokens.access_token, {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: { name: "a2a_delete_schedule", arguments: { schedule_id: "oa-sch" } },
    });
    assert.equal(oaDelSch.json.result?.isError, false);
    const oaRestSchDenied = await rawHttpRequest(rt.url, "/api/v1/schedules", {
      headers: { Authorization: `Bearer ${flow1.tokens.access_token}` },
    });
    assert.equal(oaRestSchDenied.status, 403);
    assert.equal(oaRestSchDenied.json.error, "oauth_scope_forbidden");

    // 机主查看 Agent 详情与 /api/v1/state 均带 oauth_grants 摘要且不含哈希
    const agDetail = await owner.get("/api/v1/agents/muse-leader");
    assert.equal(agDetail.agent.oauth_grants.length, 1);
    const grant1 = agDetail.agent.oauth_grants[0];
    assert.equal(grant1.client_name, "Claude Desktop");
    assert.equal(grant1.access_token_hash, undefined);
    assert.equal(grant1.refresh_token_hash, undefined);

    const stateSnap = await owner.get("/api/v1/state");
    const museInState = stateSnap.agents.find((a) => a.id === "muse-leader");
    assert.equal(museInState.oauth_grants.length, 1);

    // 1) 机主单条断开 grant1 -> access 与 refresh 均立即失效
    const disc = await owner.post(`/api/v1/agents/muse-leader/oauth-grants/${grant1.id}/revoke`, {});
    assert.equal(disc.ok, true);
    assert.equal(disc.grant.revoked, true);

    const afterDisc = await mcpRpc(rt.url, flow1.tokens.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(afterDisc.status, 401);
    const refAfterDisc = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: flow1.tokens.refresh_token,
        client_id: flow1.clientId,
      }).toString(),
    });
    assert.equal(refAfterDisc.status, 400);

    // 2) MCP Agent 不允许轮换静态 Token（400 oauth_only_agent）；HTTP Agent 轮换静态 Token 时同步吊销其 OAuth 授权
    await assert.rejects(
      () => owner.post("/api/v1/agents/muse-leader/rotate-token", {}),
      (err) => err.status === 400 && err.code === "oauth_only_agent"
    );

    await owner.post("/api/v1/agents", {
      id: "http-leader",
      name: "HTTP 总管",
      role: "leader",
      platform: "generic-http",
    });
    const flow2 = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Second Client",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      target: "agent:http-leader",
    });
    await owner.post("/api/v1/agents/http-leader/rotate-token", {});
    const afterRotate = await mcpRpc(rt.url, flow2.tokens.access_token, { jsonrpc: "2.0", id: 4, method: "tools/list" });
    assert.equal(afterRotate.status, 401);

    // 3) 新建授权后删除 Agent -> 同步吊销所有 OAuth 授权
    const flow3 = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Third Client",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      target: "agent:muse-leader",
    });
    await owner.del("/api/v1/agents/muse-leader");
    const afterDel = await mcpRpc(rt.url, flow3.tokens.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list" });
    assert.equal(afterDel.status, 401);
  });
});

test("7. 绑定外部控制端 controller 全链路：放弃不落库、has_token=false、from_node 追溯与撤销联动", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    await owner.post("/api/v1/agents", { id: "worker-b", name: "Worker B", role: "worker" });

    // 先测授权中途放弃（只到 GET/POST /oauth/authorize 不换 token）：controllers 表不得新增孤儿行
    const regAbandon = await registerClient(rt.url, {
      client_name: "Abandoned Cursor",
      redirect_uris: ["cursor://oauth/cb"],
    });
    const pkceAb = makePkcePair();
    const getAb = await rawHttpRequest(
      rt.url,
      `/oauth/authorize?${new URLSearchParams({
        client_id: regAbandon.json.client_id,
        redirect_uri: "cursor://oauth/cb",
        response_type: "code",
        code_challenge: pkceAb.codeChallenge,
        code_challenge_method: "S256",
      }).toString()}`
    );
    const postAb = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: extractCookiePair(getAb.setCookies, "ah_oauth_csrf"),
      },
      body: new URLSearchParams({
        csrf_token: extractHiddenInput(getAb.raw, "csrf_token"),
        client_id: regAbandon.json.client_id,
        redirect_uri: "cursor://oauth/cb",
        response_type: "code",
        code_challenge: pkceAb.codeChallenge,
        code_challenge_method: "S256",
        target: "controller",
        controller_name: "半路放弃的控制端",
        owner_token: ownerToken,
        decision: "approve",
      }).toString(),
    });
    assert.equal(postAb.status, 302);
    assert.equal(rt.store.listControllers().length, 0, "未换令牌前不得提前写入 controllers 表");

    // 完成两路控制端授权，确保撤销 A 不影响 B
    const flowA = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Cursor Desktop",
      redirectUri: "cursor://anysphere.cursor-retrieval/oauth/callback",
      target: "controller",
      controllerName: "我的 Cursor",
    });
    const flowB = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Claude Code",
      redirectUri: "http://127.0.0.1:42001/cb",
      target: "controller",
      controllerName: "我的 Claude Code",
    });

    const ctlList = await owner.get("/api/v1/admin/controllers");
    const ctlA = ctlList.credentials.find((c) => c.name === "我的 Cursor");
    const ctlB = ctlList.credentials.find((c) => c.name === "我的 Claude Code");
    assert.ok(ctlA && ctlB);
    assert.equal(ctlA.has_token, false);
    assert.equal(ctlA.via_oauth, true);
    assert.equal(ctlA.oauth_grants.length, 1);

    // 已移除手动轮换控制端接口，应返回 404
    const rotateOAuthCtl = await rawHttpRequest(
      rt.url,
      `/api/v1/admin/controllers/${encodeURIComponent(ctlA.id)}/rotate`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: "{}",
      }
    );
    assert.equal(rotateOAuthCtl.status, 404);

    // 控制端不出现在 listAgents() 与 stateSnap.agents，且不能通过 /api/v1/agents/:id 删除
    assert.equal(rt.store.listAgents().some((a) => a.id === ctlA.id || a.id === ctlB.id), false);
    await assert.rejects(
      () => owner.del(`/api/v1/agents/${encodeURIComponent(ctlA.id)}`),
      (err) => err.status === 400 && err.code === "controller_forbidden"
    );

    // 控制端派单并登记 controllerPresence
    const disp = await mcpRpc(rt.url, flowA.tokens.access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: { to: "worker-b", title: "Cursor 派单", input_text: "跑测试" },
      },
    });
    assert.equal(disp.status, 200);
    assert.equal(disp.json.result.structuredContent.from_node, ctlA.id);
    assert.equal(disp.json.result.structuredContent.from_node_name, "我的 Cursor");

    const withPresence = await owner.get("/api/v1/admin/controllers");
    assert.ok(withPresence.sessions.some((s) => s.controller_id === ctlA.id));

    // enrichStateSnapshot 包含 controllers 精简列表（id, name, revoked），且 agents 不包含控制端
    const stateSnap = await owner.get("/api/v1/state");
    assert.ok(stateSnap.controllers.some((c) => c.id === ctlA.id && c.name === "我的 Cursor" && c.revoked === false));
    assert.equal(stateSnap.agents.some((a) => a.id === ctlA.id || a.id === ctlB.id), false);

    // 撤销 ctlA -> OAuth Token 与 controllerPresence 立即失效，不影响 ctlB
    await owner.post(`/api/v1/admin/controllers/${encodeURIComponent(ctlA.id)}/revoke`, {});
    const afterRevokeA = await mcpRpc(rt.url, flowA.tokens.access_token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "overview" } },
    });
    assert.equal(afterRevokeA.status, 401);

    const afterList = await owner.get("/api/v1/admin/controllers");
    assert.equal(afterList.sessions.some((s) => s.controller_id === ctlA.id), false);

    const stillB = await mcpRpc(rt.url, flowB.tokens.access_token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "overview" } },
    });
    assert.equal(stillB.status, 200);
    assert.equal(stillB.json.result.structuredContent.ok, true);
  });
});

test("8 & 9. PKCE 严格校验、授权码防重放与 120s 过期、Refresh 30s 宽限与超时重放整条吊销", async () => {
  await withOAuthHub(async ({ rt, ownerToken }) => {
    let fakeNow = 1_700_100_000_000;
    rt.oauthService.setNow(() => fakeNow);

    const reg = await registerClient(rt.url, {
      client_name: "Clock Client",
      redirect_uris: ["http://127.0.0.1/cb"],
    });
    const clientId = reg.json.client_id;

    async function getAuthCode(redirectUri, codeChallenge) {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });
      const g = await rawHttpRequest(rt.url, `/oauth/authorize?${q.toString()}`);
      const p = await rawHttpRequest(rt.url, "/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: extractCookiePair(g.setCookies, "ah_oauth_csrf"),
        },
        body: new URLSearchParams({
          csrf_token: extractHiddenInput(g.raw, "csrf_token"),
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          target: "controller",
          owner_token: ownerToken,
          decision: "approve",
        }).toString(),
      });
      return new URL(p.headers.location).searchParams.get("code");
    }

    // 8a) 错 code_verifier 拒
    const pkce1 = makePkcePair();
    const code1 = await getAuthCode("http://127.0.0.1:41001/cb", pkce1.codeChallenge);
    const badVerifier = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code1,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:41001/cb",
        code_verifier: makePkcePair().codeVerifier,
      }).toString(),
    });
    assert.equal(badVerifier.status, 400);
    assert.equal(badVerifier.json.error, "invalid_grant");

    // 8b) 错 redirect_uri 逐字节不匹配拒（哪怕同为回环端口不同）
    const pkce2 = makePkcePair();
    const code2 = await getAuthCode("http://127.0.0.1:41002/cb", pkce2.codeChallenge);
    const badRedir = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49999/cb",
        code_verifier: pkce2.codeVerifier,
      }).toString(),
    });
    assert.equal(badRedir.status, 400);
    assert.equal(badRedir.json.error, "invalid_grant");

    // 8c) 120s 过期拒
    const pkce3 = makePkcePair();
    const code3 = await getAuthCode("http://127.0.0.1:41003/cb", pkce3.codeChallenge);
    fakeNow += OAUTH_AUTH_CODE_TTL_MS + 1;
    const expiredCode = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code3,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:41003/cb",
        code_verifier: pkce3.codeVerifier,
      }).toString(),
    });
    assert.equal(expiredCode.status, 400);
    assert.equal(expiredCode.json.error, "invalid_grant");

    // 8d) 正常换取后二次重放拒绝
    const pkce4 = makePkcePair();
    const code4 = await getAuthCode("http://127.0.0.1:41004/cb", pkce4.codeChallenge);
    const tok1Res = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code4,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:41004/cb",
        code_verifier: pkce4.codeVerifier,
      }).toString(),
    });
    assert.equal(tok1Res.status, 200);
    const replayCode = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code4,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:41004/cb",
        code_verifier: pkce4.codeVerifier,
      }).toString(),
    });
    assert.equal(replayCode.status, 400);
    assert.equal(replayCode.json.error, "invalid_grant");

    // 9a) Access Token 2 小时 TTL 过期
    const a1 = tok1Res.json.access_token;
    const r1 = tok1Res.json.refresh_token;
    fakeNow += OAUTH_ACCESS_TOKEN_TTL_SEC * 1000 + 1000;
    const expiredAccess = await mcpRpc(rt.url, a1, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(expiredAccess.status, 401);
    assert.match(String(expiredAccess.headers["www-authenticate"] || ""), /error="invalid_token"/);

    // 9b) Refresh 滚动刷新 + 30 秒宽限并发重复返回同一新对
    const ref1 = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(ref1.status, 200);
    const a2 = ref1.json.access_token;
    const r2 = ref1.json.refresh_token;
    assert.notEqual(r2, r1);

    fakeNow += 15_000;
    const refConcurrent = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(refConcurrent.status, 200);
    assert.equal(refConcurrent.json.access_token, a2);
    assert.equal(refConcurrent.json.refresh_token, r2);

    const a2Ok = await mcpRpc(rt.url, a2, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(a2Ok.status, 200);

    // 9c) 超过 30 秒宽限后重放旧 r1 -> 立即吊销整条 grant（a2 与 r2 一并失效，无手动口令的 controller 同步撤销）
    fakeNow += OAUTH_REFRESH_GRACE_MS + 1000;
    const replayOld = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(replayOld.status, 400);
    assert.equal(replayOld.json.error, "invalid_grant");

    const a2Revoked = await mcpRpc(rt.url, a2, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(a2Revoked.status, 401);
    const r2Revoked = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r2,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(r2Revoked.status, 400);
  });
});

test("10, 11, 12, 13. RFC 7009 撤销、取消 open 免密（自动生成机主密钥）、CORS 隔离与纯 OAuth MCP 拦截", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    await owner.post("/api/v1/agents", { id: "legacy-leader", name: "Legacy Leader", role: "leader" });
    await assert.rejects(
      () => owner.post("/api/v1/admin/controllers", { name: "Legacy Ctl" }),
      (err) => err.status === 404
    );
    const legacyAgent = await owner.post("/api/v1/agents", {
      id: "legacy-worker",
      name: "Legacy Worker",
      role: "worker",
      platform: "generic-http",
    });

    // 10) RFC 7009：撤销 access 或 refresh 后均失效；未知令牌也返回 200
    const flowA = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      target: "agent:legacy-leader",
    });
    const revAcc = await rawHttpRequest(rt.url, "/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: flowA.tokens.access_token }).toString(),
    });
    assert.equal(revAcc.status, 200);
    assert.equal((await mcpRpc(rt.url, flowA.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);

    const flowB = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      target: "controller",
    });
    const revRef = await rawHttpRequest(rt.url, "/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: flowB.tokens.refresh_token }),
    });
    assert.equal(revRef.status, 200);
    assert.equal((await mcpRpc(rt.url, flowB.tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 401);

    const revUnknown = await rawHttpRequest(rt.url, "/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "ah_oa_does_not_exist" }).toString(),
    });
    assert.equal(revUnknown.status, 200);

    // 12) CORS 隔离
    for (const p of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/token",
      "/oauth/revoke",
      "/api/v1/mcp",
    ]) {
      const opt = await rawHttpRequest(rt.url, p, { method: "OPTIONS" });
      assert.equal(opt.status, 204, `${p} OPTIONS 应返回 204`);
      assert.equal(opt.headers["access-control-allow-origin"], "*");
      assert.equal(opt.headers["access-control-allow-credentials"], undefined);
    }
    const mcpOpt = await rawHttpRequest(rt.url, "/api/v1/mcp", { method: "OPTIONS" });
    assert.ok(String(mcpOpt.headers["access-control-expose-headers"] || "").includes("WWW-Authenticate"));
    assert.ok(String(mcpOpt.headers["access-control-allow-headers"] || "").includes("Mcp-Protocol-Version"));
    assert.ok(String(mcpOpt.headers["access-control-allow-headers"] || "").includes("Accept"));

    const authOpt = await rawHttpRequest(rt.url, "/oauth/authorize", { method: "OPTIONS" });
    assert.equal(authOpt.headers["access-control-allow-origin"], undefined);
    const adminRes = await rawHttpRequest(rt.url, "/api/v1/admin/controllers", {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.headers["access-control-allow-origin"], undefined);

    // 13) /api/v1/mcp 仅接受 OAuth 2.1：owner、ah_ag_、?token= 均返回 401 + WWW-Authenticate；HTTP Agent 仍可调 REST
    for (const tok of [ownerToken, legacyAgent.token]) {
      const rHeader = await mcpRpc(rt.url, tok, { jsonrpc: "2.0", id: 10, method: "tools/list" });
      assert.equal(rHeader.status, 401);
      assert.ok(String(rHeader.headers["www-authenticate"] || "").includes("resource_metadata="));
      const rQuery = await rawHttpRequest(rt.url, `/api/v1/mcp?token=${encodeURIComponent(tok)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
      });
      assert.equal(rQuery.status, 401);
    }
    const restCheck = await rawHttpRequest(rt.url, "/api/v1/agents/legacy-worker/check", {
      headers: { Authorization: `Bearer ${legacyAgent.token}` },
    });
    assert.equal(restCheck.status, 200);
  });

  // 11) 未传 AH_API_TOKEN 启动时自动生成机主口令并始终开启 OAuth 鉴权（不再存在免密 open 模式）
  await withOAuthHub(
    async ({ rt }) => {
      const mcpNoAuth = await rawHttpRequest(rt.url, "/api/v1/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcpNoAuth.status, 401);
      assert.ok(String(mcpNoAuth.headers["www-authenticate"] || "").includes("resource_metadata="));
      assert.equal(mcpNoAuth.headers["access-control-allow-origin"], "*");

      const metaRes = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server");
      assert.equal(metaRes.status, 200);
    },
    { ownerToken: "" }
  );
});

test("14 & 15. 同意页口令 IP 限流（429 + Retry-After + 窗口恢复 + 成功清零）与无状态 CSRF 抗 1100 次 GET 驱逐", async () => {
  await withOAuthHub(async ({ rt, ownerToken }) => {
    let fakeNow = 1_700_200_000_000;
    rt.oauthService.setNow(() => fakeNow);

    const reg = await registerClient(rt.url, {
      client_name: "RateLimit & CSRF Client",
      redirect_uris: ["http://127.0.0.1/cb"],
    });
    assert.equal(reg.status, 201);
    const clientId = reg.json.client_id;
    const { codeChallenge } = makePkcePair();
    const authQs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:43210/cb",
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: "st_rl",
    }).toString();

    // 15) 无状态 CSRF 抗驱逐：先取第 1 张表单，再并发/连续发起 1100 次 GET，最后提交第 1 张表单仍可成功，二次重放则被 403 拒
    const firstGet = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
    assert.equal(firstGet.status, 200);
    const firstCsrf = extractHiddenInput(firstGet.raw, "csrf_token");
    const firstCookie = extractCookiePair(firstGet.setCookies, "ah_oauth_csrf");
    assert.ok(firstCsrf && firstCookie);

    for (let i = 0; i < 1100; i++) {
      const flood = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
      assert.equal(flood.status, 200);
    }

    const submitFirst = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: firstCookie },
      body: new URLSearchParams({
        csrf_token: firstCsrf,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:43210/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_rl",
        owner_token: ownerToken,
        decision: "login",
      }).toString(),
    });
    assert.equal(submitFirst.status, 200, "1100 次 GET 不得驱逐首个合法 CSRF 表单");

    const replayFirst = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: firstCookie },
      body: new URLSearchParams({
        csrf_token: firstCsrf,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:43210/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_rl",
        owner_token: ownerToken,
        decision: "login",
      }).toString(),
    });
    assert.equal(replayFirst.status, 403, "同一 CSRF 令牌二次提交必须被 403 拒绝");

    // 14) 同意页口令校验按 IP 限流：连错 10 次后，第 11 次即使传正确口令也必须返回 429 + Retry-After
    for (let i = 0; i < 10; i++) {
      const g = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
      const res = await rawHttpRequest(rt.url, "/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: extractCookiePair(g.setCookies, "ah_oauth_csrf"),
        },
        body: new URLSearchParams({
          csrf_token: extractHiddenInput(g.raw, "csrf_token"),
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:43210/cb",
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state: "st_rl",
          owner_token: "bad_pass",
          decision: "login",
        }).toString(),
      });
      if (i < 9) {
        assert.equal(res.status, 401);
      } else {
        assert.equal(res.status, 429);
        assert.ok(Number(res.headers["retry-after"]) >= 1);
      }
    }

    const g11 = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
    const res11 = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: extractCookiePair(g11.setCookies, "ah_oauth_csrf"),
      },
      body: new URLSearchParams({
        csrf_token: extractHiddenInput(g11.raw, "csrf_token"),
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:43210/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_rl",
        owner_token: ownerToken,
        decision: "login",
      }).toString(),
    });
    assert.equal(res11.status, 429, "触发限流后即使传对口令也必须被 429 挡住");
    assert.equal(res11.headers.location, undefined);
    assert.ok(Number(res11.headers["retry-after"]) >= 1);

    // 跨过窗口后恢复，且登录成功立即清零失败计数
    fakeNow += OAUTH_AUTH_FAIL_WINDOW_MS + 1000;
    for (let i = 0; i < 5; i++) {
      const g = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
      const r = await rawHttpRequest(rt.url, "/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: extractCookiePair(g.setCookies, "ah_oauth_csrf"),
        },
        body: new URLSearchParams({
          csrf_token: extractHiddenInput(g.raw, "csrf_token"),
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:43210/cb",
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state: "st_rl",
          owner_token: "bad_pass",
          decision: "login",
        }).toString(),
      });
      assert.equal(r.status, 401);
    }
    const gOk = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
    const rOk = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: extractCookiePair(gOk.setCookies, "ah_oauth_csrf"),
      },
      body: new URLSearchParams({
        csrf_token: extractHiddenInput(gOk.raw, "csrf_token"),
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:43210/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_rl",
        owner_token: ownerToken,
        decision: "login",
      }).toString(),
    });
    assert.equal(rOk.status, 200);

    // 成功后计数应已清零：接下来再连错 9 次仍应回 401 而非 429
    for (let i = 0; i < 9; i++) {
      const g = await rawHttpRequest(rt.url, `/oauth/authorize?${authQs}`);
      const r = await rawHttpRequest(rt.url, "/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: extractCookiePair(g.setCookies, "ah_oauth_csrf"),
        },
        body: new URLSearchParams({
          csrf_token: extractHiddenInput(g.raw, "csrf_token"),
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:43210/cb",
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state: "st_rl",
          owner_token: "bad_pass",
          decision: "login",
        }).toString(),
      });
      assert.equal(r.status, 401, `清零后第 ${i + 1} 次错误不应提前触发 429`);
    }
  });
});

test("16 & 17. 重启后宽限期重放安全（不二次轮换不吊销）、Refresh CAS 保护与 DCR 已撤销客户端僵尸清理", async () => {
  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    let fakeNow = 1_700_300_000_000;
    rt.oauthService.setNow(() => fakeNow);

    const flow = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Grace & CAS Client",
      redirectUri: "http://127.0.0.1:41888/cb",
      target: "controller",
    });
    const r1 = flow.tokens.refresh_token;

    // 1) 正常刷新得到 a2 / r2
    const ref1 = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: flow.clientId,
      }).toString(),
    });
    assert.equal(ref1.status, 200);
    const a2 = ref1.json.access_token;
    const r2 = ref1.json.refresh_token;

    // 2) 模拟 Hub 在 30 秒宽限期内重启（清空内存 _graceCache），再重放旧 r1
    rt.oauthService._graceCache.clear();
    fakeNow += 10_000;
    assert.ok(10_000 < OAUTH_REFRESH_GRACE_MS);
    const replayAfterRestart = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: flow.clientId,
      }).toString(),
    });
    assert.equal(replayAfterRestart.status, 400);
    assert.equal(replayAfterRestart.json.error, "invalid_grant");

    // 不得二次轮换也不得吊销 grant：合法客户端手上的 a2 / r2 依然完全可用
    const a2StillOk = await mcpRpc(rt.url, a2, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(a2StillOk.status, 200);

    // 3) Refresh CAS 保护：expectedRefreshTokenHash 不匹配时返回 null 且不改数据库
    const grantRow = rt.store.findOAuthGrantByRefreshTokenHash(hashToken(r2));
    assert.ok(grantRow);
    const casMiss = rt.store.rotateOAuthGrantTokens(grantRow.id, {
      accessTokenHash: hashToken("ah_oa_should_not_apply"),
      accessTokenExpiresAt: fakeNow + 3600_000,
      refreshTokenHash: hashToken("ah_or_should_not_apply"),
      refreshTokenExpiresAt: fakeNow + 3600_000,
      prevRefreshTokenHash: hashToken(r2),
      prevGraceUntil: fakeNow + 30_000,
      expectedRefreshTokenHash: hashToken("ah_or_wrong_expected"),
      now: fakeNow,
    });
    assert.equal(casMiss, null);
    assert.ok(rt.store.findOAuthGrantByRefreshTokenHash(hashToken(r2)), "CAS 失败不得覆盖现有 refresh_token_hash");

    // 确认 r2 仍可正常刷新
    const ref2 = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r2,
        client_id: flow.clientId,
      }).toString(),
    });
    assert.equal(ref2.status, 200);

    // 4) DCR 200 上限僵尸清理：挂过已撤销 grant 且超 24h 的客户端应被回收；仍有活跃 grant 的客户端不被误删
    await owner.post("/api/v1/agents", { id: "keep-alive-ag", name: "Keep Alive", role: "worker" });
    const oldTs = fakeNow - 25 * 3600 * 1000;
    const activeClient = rt.store.createOAuthClient({
      clientName: "active-with-old-client-ts",
      redirectUris: ["https://keep.example.com/cb"],
      now: oldTs,
    });
    rt.store.createOAuthGrant({
      clientId: activeClient.client_id,
      actorKind: "agent",
      actorId: "keep-alive-ag",
      accessTokenHash: hashToken("ah_oa_keep_alive"),
      accessTokenExpiresAt: fakeNow + 3600_000,
      refreshTokenHash: hashToken("ah_or_keep_alive"),
      refreshTokenExpiresAt: fakeNow + 86400_000,
      now: oldTs,
    });
    // 故意把 activeClient 的 last_used_at 回拨到 25h 前，测试活跃 grant 保护
    rt.store.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(oldTs, activeClient.client_id);

    // 创建 198 个「曾经签发过 grant 但已全部撤销且超过 24h」的历史客户端填满 200 上限
    let revokedClientIds = [];
    while (rt.store.countOAuthClients() < 200) {
      const zc = rt.store.createOAuthClient({
        clientName: "revoked-zombie",
        redirectUris: ["https://revoked-zombie.example.com/cb"],
        now: oldTs,
      });
      const zg = rt.store.createOAuthGrant({
        clientId: zc.client_id,
        actorKind: "agent",
        actorId: "keep-alive-ag",
        accessTokenHash: hashToken(`ah_oa_rev_${zc.client_id}`),
        accessTokenExpiresAt: oldTs + 3600_000,
        refreshTokenHash: hashToken(`ah_or_rev_${zc.client_id}`),
        refreshTokenExpiresAt: oldTs + 86400_000,
        now: oldTs,
      });
      rt.store.revokeOAuthGrant(zg.id, oldTs + 1000);
      rt.store.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(oldTs, zc.client_id);
      revokedClientIds.push(zc.client_id);
    }
    assert.equal(rt.store.countOAuthClients(), 200);

    const newAfterZombie = await registerClient(rt.url, {
      client_name: "New After Revoked Prune",
      redirect_uris: ["https://new.example.com/cb"],
    });
    assert.equal(newAfterZombie.status, 201, "挂过已撤销 grant 的超龄客户端应被回收，不得永久 429");
    assert.ok(rt.store.getOAuthClient(activeClient.client_id), "仍有活跃 grant 的客户端绝不可被误删");
    assert.equal(rt.store.getOAuthClient(revokedClientIds[0]), null);
  });
});

test("18 & 19. 转发头来源限制、防视觉欺骗、同 client 控制端复用、scope 归一与 token invalid_target", async () => {
  // 18) resolveOAuthOrigin 仅对回环对端采信 X-Forwarded-*
  const nonLoopbackOrigin = resolveOAuthOrigin(
    {
      socket: { remoteAddress: "203.0.113.10", encrypted: false },
      headers: {
        host: "192.168.1.50:8787",
        "x-forwarded-host": "evil.attacker.example",
        "x-forwarded-proto": "https",
      },
    },
    () => "http://127.0.0.1:8787"
  );
  assert.equal(nonLoopbackOrigin, "http://192.168.1.50:8787");

  for (const loopbackAddr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    const loopbackOrigin = resolveOAuthOrigin(
      {
        socket: { remoteAddress: loopbackAddr, encrypted: false },
        headers: {
          host: "127.0.0.1:8787",
          "x-forwarded-host": "hub.example.com",
          "x-forwarded-proto": "https",
        },
      },
      () => "http://127.0.0.1:8787"
    );
    assert.equal(loopbackOrigin, "https://hub.example.com");
  }

  // 19) sanitizeDisplayText 剥离 RLO 与零宽字符
  assert.equal(sanitizeDisplayText("Bad\u202eevil\u200bName\x07"), "BadevilName");

  await withOAuthHub(async ({ rt, owner, ownerToken }) => {
    // a) client_name 含 RLO/零宽字符会被剥离，未知 scope 归一为 "mcp"，同一 client_id 复用同一个 controller
    const dirtyReg = await registerClient(rt.url, {
      client_name: "Cursor\u202eSpoof\u200bClient",
      redirect_uris: ["http://127.0.0.1/cb"],
    });
    assert.equal(dirtyReg.status, 201);
    assert.equal(dirtyReg.json.client_name, "CursorSpoofClient");
    const cid = dirtyReg.json.client_id;

    async function authorizeWithClient(clientId, { scope = "mcp admin", controllerName = "" } = {}) {
      const { codeVerifier, codeChallenge } = makePkcePair();
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:44001/cb",
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope,
        resource: `${rt.url}/api/v1/mcp`,
      });
      const g = await rawHttpRequest(rt.url, `/oauth/authorize?${q.toString()}`);
      assert.equal(g.status, 200);
      assert.equal(g.raw.includes("\u202e"), false);
      assert.equal(g.raw.includes("\u200b"), false);

      const post = await rawHttpRequest(rt.url, "/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: extractCookiePair(g.setCookies, "ah_oauth_csrf"),
        },
        body: new URLSearchParams({
          csrf_token: extractHiddenInput(g.raw, "csrf_token"),
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:44001/cb",
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          scope,
          resource: `${rt.url}/api/v1/mcp`,
          target: "controller",
          controller_name: controllerName,
          owner_token: ownerToken,
          decision: "approve",
        }).toString(),
      });
      assert.equal(post.status, 302);
      const code = new URL(post.headers.location).searchParams.get("code");
      return { code, codeVerifier };
    }

    // /oauth/token 传入不匹配 resource 返回 400 invalid_target
    const badTargetAuth = await authorizeWithClient(cid);
    const badTargetTok = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: badTargetAuth.code,
        client_id: cid,
        redirect_uri: "http://127.0.0.1:44001/cb",
        code_verifier: badTargetAuth.codeVerifier,
        resource: "https://other.example.com/api/v1/mcp",
      }).toString(),
    });
    assert.equal(badTargetTok.status, 400);
    assert.equal(badTargetTok.json.error, "invalid_target");

    // 第一次授权换取令牌 -> scope 归一为 "mcp"
    const auth1 = await authorizeWithClient(cid, { scope: "mcp admin superuser", controllerName: "My\u202eCtl\u200b1" });
    const tok1 = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: auth1.code,
        client_id: cid,
        redirect_uri: "http://127.0.0.1:44001/cb",
        code_verifier: auth1.codeVerifier,
        resource: `${rt.url}/api/v1/mcp`,
      }).toString(),
    });
    assert.equal(tok1.status, 200);
    assert.equal(tok1.json.scope, "mcp");

    const ctlsAfter1 = await owner.get("/api/v1/admin/controllers");
    assert.equal(ctlsAfter1.credentials.length, 1);
    const ctl1 = ctlsAfter1.credentials[0];
    assert.equal(ctl1.name, "MyCtl1");

    // 同一 client_id 再次授权 controller -> 复用同一个控制端且可同步更新名称
    const auth2 = await authorizeWithClient(cid, { scope: "unknown_scope", controllerName: "MyCtlRenamed" });
    const tok2 = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: auth2.code,
        client_id: cid,
        redirect_uri: "http://127.0.0.1:44001/cb",
        code_verifier: auth2.codeVerifier,
      }).toString(),
    });
    assert.equal(tok2.status, 200);
    assert.equal(tok2.json.scope, "mcp");

    const ctlsAfter2 = await owner.get("/api/v1/admin/controllers");
    assert.equal(ctlsAfter2.credentials.length, 1, "同一 client_id 重复授权应复用同一控制端");
    assert.equal(ctlsAfter2.credentials[0].id, ctl1.id);
    assert.equal(ctlsAfter2.credentials[0].name, "MyCtlRenamed");

    // 不同 client_id 仍各自创建独立控制端
    const otherFlow = await completeOAuthFlow({
      baseUrl: rt.url,
      ownerToken,
      clientName: "Another Client",
      redirectUri: "http://127.0.0.1:44002/cb",
      target: "controller",
      controllerName: "OtherCtl",
    });
    assert.equal(otherFlow.tokens.scope, "mcp");
    const ctlsAfter3 = await owner.get("/api/v1/admin/controllers");
    assert.equal(ctlsAfter3.credentials.length, 2, "不同 client_id 应创建独立控制端");
  });
});
