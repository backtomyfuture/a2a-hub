import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { OAUTH_REFRESH_GRACE_MS } from "../src/core/oauth.mjs";
import { isValidAgentId } from "../src/core/access.mjs";
import {
  buildAgentMcpPath,
  buildAgentMcpUrl,
  buildProtectedResourceMetadataUrl,
  isOAuthPath,
  parseOAuthDiscoveryPath,
  parseOAuthResource,
  parseRawMcpRoute,
} from "../src/core/mcp-path.mjs";
import { DEFAULT_AGENT_TEMPLATES, resolveTemplateConnectMode } from "../src/templates/index.mjs";
import { setLocale } from "../src/web/i18n.js";
import { renderAgentOnboardingSection } from "../src/web/components/onboarding-box.js";

function makePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
}

function rawHttpRequest(baseUrl, rawPathAndQuery, { method = "GET", headers = {}, body } = {}) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: rawPathAndQuery,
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

async function withHub(fn, { ownerToken = "agent_paths_owner" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-agent-paths-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_TIMEZONE: "Asia/Shanghai" },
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

async function registerClient(baseUrl, clientName = "Multi Agent Client", redirectUri = "http://127.0.0.1:49111/cb") {
  const res = await rawHttpRequest(baseUrl, "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  assert.equal(res.status, 201);
  return res.json.client_id;
}

async function completeOAuth({
  baseUrl,
  ownerToken,
  clientId,
  redirectUri = "http://127.0.0.1:49111/cb",
  resource = "",
  target = "",
  state = "st_1",
  tokenResource = undefined,
}) {
  const { codeVerifier, codeChallenge } = makePkcePair();
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
  });
  if (resource) qs.set("resource", resource);
  const g = await rawHttpRequest(baseUrl, `/oauth/authorize?${qs.toString()}`);
  assert.equal(g.status, 200);
  const csrfCookie = extractCookiePair(g.setCookies, "ah_oauth_csrf");
  const csrfToken = extractHiddenInput(g.raw, "csrf_token");
  const loginRes = await rawHttpRequest(baseUrl, "/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie },
    body: new URLSearchParams({
      csrf_token: csrfToken,
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp",
      ...(resource ? { resource } : {}),
      state,
      owner_token: ownerToken,
      decision: "login",
    }).toString(),
  });
  assert.equal(loginRes.status, 200);
  const sessCookie = extractCookiePair(loginRes.setCookies, "ah_session");
  const csrf2 = extractHiddenInput(loginRes.raw, "csrf_token");
  const csrfCookie2 = extractCookiePair(loginRes.setCookies, "ah_oauth_csrf");
  const effectiveTarget = target || extractHiddenInput(loginRes.raw, "target");
  const postRes = await rawHttpRequest(baseUrl, "/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [csrfCookie2, sessCookie].join("; ") },
    body: new URLSearchParams({
      csrf_token: csrf2,
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp",
      ...(resource ? { resource } : {}),
      state,
      target: effectiveTarget,
      decision: "approve",
    }).toString(),
  });
  assert.equal(postRes.status, 302);
  const code = new URL(postRes.headers.location).searchParams.get("code");
  assert.ok(code);
  const tokParams = {
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  };
  const sendRes = tokenResource !== undefined ? tokenResource : resource;
  if (sendRes) tokParams.resource = sendRes;
  const tokRes = await rawHttpRequest(baseUrl, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(tokParams).toString(),
  });
  return { tokRes, loginRes, sessCookie, code, codeVerifier };
}

async function mcpRpc(baseUrl, endpoint, token, body, headers = {}) {
  return rawHttpRequest(baseUrl, endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("1. 统一 ID / 路径 / 资源校验与生成纯函数", () => {
  assert.equal(isValidAgentId("agent-a"), true);
  assert.equal(isValidAgentId("bot.v1_alpha-2"), true);
  assert.equal(isValidAgentId("a..b"), true);
  for (const bad of ["", ".", "..", "__hub__", "owner", "a/b", "a\\b", "a%20b", "a b", "a@b", "a?b", "a#b"]) {
    assert.equal(isValidAgentId(bad), false, `should reject id: ${JSON.stringify(bad)}`);
  }

  assert.equal(buildAgentMcpPath("bot.v1"), "/api/v1/mcp/agents/bot.v1");
  assert.equal(buildAgentMcpUrl("https://hub.example.com/", "bot.v1"), "https://hub.example.com/api/v1/mcp/agents/bot.v1");
  assert.equal(
    buildProtectedResourceMetadataUrl("https://hub.example.com", "bot.v1"),
    "https://hub.example.com/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot.v1"
  );

  assert.equal(isOAuthPath("/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot"), true);
  assert.equal(isOAuthPath("/.well-known/oauth-authorization-server/api/v1/mcp/agents/bot"), true);
  assert.equal(isOAuthPath("/oauth/authorize"), true);
  assert.equal(isOAuthPath("/api/v1/tasks"), false);

  assert.deepEqual(parseOAuthDiscoveryPath("/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot.1"), {
    surface: "prm",
    kind: "agent",
    agentId: "bot.1",
  });
  assert.deepEqual(parseOAuthDiscoveryPath("/.well-known/oauth-authorization-server/api/v1/mcp/agents/bot.1"), {
    surface: "as",
    kind: "agent",
    agentId: "bot.1",
  });
  assert.equal(parseOAuthDiscoveryPath("/.well-known/oauth-protected-resource/api/v1/mcp/agents/.."), null);

  // 无关 URL 不受影响
  assert.equal(parseRawMcpRoute("/api/v1/tasks/t1").handled, false);
  assert.equal(parseRawMcpRoute("/assets/hello%20world.png").handled, false);
  assert.equal(parseRawMcpRoute("/api/v1/mcp/other").handled, false);

  // 非法原始路径严格拦截
  for (const badPath of [
    "/api/v1/mcp/",
    "/api/v1/mcp/agents/",
    "/api/v1/mcp/agents/.",
    "/api/v1/mcp/agents/..",
    "/api/v1/mcp/agents/owner",
    "/api/v1/mcp/agents/__hub__",
    "/api/v1/mcp/agents/foo/",
    "/api/v1/mcp/agents/foo/bar",
    "/api/v1/mcp/agents/foo/../bar",
    "/api/v1/mcp/agents/%61",
    "/api/v1/mcp/agents/a\\b",
    "/api/v1/mcp/agents/foo#frag",
    "//api/v1/mcp",
    "/api/v1/./mcp",
    "/.well-known/oauth-protected-resource/api/v1/mcp/agents/..",
    "/.well-known/oauth-protected-resource/api/v1/mcp/agents/foo/",
    "/.well-known/oauth-authorization-server/api/v1/mcp/agents/%61",
    "/.well-known/oauth-protected-resource%2fapi%2fv1%2fmcp%2fagents%2fbot",
  ]) {
    const r = parseRawMcpRoute(badPath);
    assert.equal(r.handled, true, `expected handled=true for ${badPath}`);
    assert.equal(r.ok, false, `expected ok=false for ${badPath}`);
    assert.equal(r.status, 400);
  }

  // RFC 8707 resource 校验
  const origin = "https://hub.example.com";
  assert.equal(parseOAuthResource("", origin).empty, true);
  assert.equal(parseOAuthResource(origin, origin).kind, "generic");
  assert.equal(parseOAuthResource(`${origin}/api/v1/mcp`, origin).kind, "generic");
  assert.deepEqual(parseOAuthResource(`${origin}/api/v1/mcp/agents/bot.1`, origin), {
    ok: true,
    empty: false,
    kind: "agent",
    agentId: "bot.1",
    resource: `${origin}/api/v1/mcp/agents/bot.1`,
    origin,
  });
  assert.equal(parseOAuthResource(`${origin}/api/v1/mcp/`, origin).resource, `${origin}/api/v1/mcp`);
  for (const badRes of [
    " ", null, [origin],
    `${origin}/api/v1/mcp/agents/bot/`,
    `${origin}/api/v1/mcp/agents/..`,
    `${origin}/api/v1/mcp/agents/owner`,
    `${origin}/api/v1/mcp/agents/a/../b`,
    `${origin}/api/v1/mcp/agents/%61`,
    `${origin}/api/v1/mcp/agents/a\\b`,
    `${origin}/api/v1/mcp/agents/a?x=1`,
    `${origin}/api/v1/mcp/agents/a?`,
    `${origin}/api/v1/mcp/agents/a#frag`,
    `${origin}/api/v1/mcp/agents/a#`,
    "https://user:pass@hub.example.com/api/v1/mcp/agents/a",
    "https://@hub.example.com/api/v1/mcp/agents/a",
    "https://other.example.com/api/v1/mcp/agents/a",
    ` ${origin}/api/v1/mcp/agents/a `,
  ]) {
    assert.equal(parseOAuthResource(badRes, origin).ok, false, `should reject resource: ${badRes}`);
  }
});

test("2. 专属发现端点、401 挑战、403 强匹配、多助手同客户端隔离与通用入口共用凭据", async () => {
  await withHub(async ({ rt, owner, ownerToken }) => {
    const a = await owner.post("/api/v1/agents", { id: "bot.a", name: "Bot A", role: "worker", platform: "gemini" });
    const b = await owner.post("/api/v1/agents", { id: "bot-b", name: "Bot B", role: "leader", platform: "grok-bot" });
    assert.equal(a.token, null);
    assert.equal(b.token, null);

    // 发现端点：GET/OPTIONS 200，存在与不存在完全同构（零枚举）
    const prmA = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot.a");
    const prmGhost = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp/agents/ghost");
    assert.equal(prmA.status, 200);
    assert.equal(prmGhost.status, 200);
    assert.equal(prmA.json.resource, `${rt.url}/api/v1/mcp/agents/bot.a`);
    assert.deepEqual(prmA.json.authorization_servers, [rt.url]);
    assert.equal(prmGhost.json.resource, `${rt.url}/api/v1/mcp/agents/ghost`);
    assert.deepEqual(Object.keys(prmA.json), Object.keys(prmGhost.json));

    const prmOpt = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot.a", { method: "OPTIONS" });
    assert.equal(prmOpt.status, 204);
    assert.equal(prmOpt.headers["access-control-allow-origin"], "*");

    const asAlias = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server/api/v1/mcp/agents/bot.a");
    assert.equal(asAlias.status, 200);
    assert.equal(asAlias.json.issuer, rt.url);
    assert.equal(asAlias.json.authorization_endpoint, `${rt.url}/oauth/authorize`);
    const asOpt = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server/api/v1/mcp/agents/bot.a", { method: "OPTIONS" });
    assert.equal(asOpt.status, 204);
    const asPost = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server/api/v1/mcp/agents/bot.a", { method: "POST" });
    assert.equal(asPost.status, 405);

    // 401 挑战与非 OAuth 拦截
    const unauth = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", { method: "GET" });
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers["www-authenticate"],
      `Bearer realm="a2a-hub", resource_metadata="${rt.url}/.well-known/oauth-protected-resource/api/v1/mcp/agents/bot.a"`
    );
    const badBearer = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", {
      method: "POST",
      headers: { Authorization: "Bearer ah_oa_invalid", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badBearer.status, 401);
    assert.match(String(badBearer.headers["www-authenticate"] || ""), /error="invalid_token"/);

    const ownerDenied = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(ownerDenied.status, 401);

    // 同一个 client_id 分别授权给 bot.a、bot-b 与 controller
    const clientId = await registerClient(rt.url);
    const flowA = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: `${rt.url}/api/v1/mcp/agents/bot.a`,
    });
    assert.equal(flowA.tokRes.status, 200);
    const flowB = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: `${rt.url}/api/v1/mcp/agents/bot-b`,
    });
    assert.equal(flowB.tokRes.status, 200);
    const flowCtl = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: `${rt.url}/api/v1/mcp`,
      target: "controller",
    });
    assert.equal(flowCtl.tokRes.status, 200);

    const tokA = flowA.tokRes.json.access_token;
    const tokB = flowB.tokRes.json.access_token;
    const tokCtl = flowCtl.tokRes.json.access_token;

    // 各自访问自己的专属入口 & 通用入口均可正常调用（共用凭据），并验证角色过滤
    const probeA = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", {
      method: "GET",
      headers: { Authorization: `Bearer ${tokA}`, Accept: "application/json" },
    });
    assert.equal(probeA.status, 200);
    assert.equal(probeA.json.actor.agent_id, "bot.a");

    const toolsA = await mcpRpc(rt.url, "/api/v1/mcp/agents/bot.a", tokA, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(toolsA.status, 200);
    assert.ok(toolsA.json.result.tools.some((t) => t.name === "a2a_poll_inbox"));
    assert.equal(toolsA.json.result.tools.some((t) => t.name === "a2a_dispatch_task"), false);

    const toolsB = await mcpRpc(rt.url, "/api/v1/mcp/agents/bot-b", tokB, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(toolsB.status, 200);
    assert.ok(toolsB.json.result.tools.some((t) => t.name === "a2a_dispatch_task"));

    // 通用入口与同身份专属入口可共用凭据
    const aOnGeneric = await mcpRpc(rt.url, "/api/v1/mcp", tokA, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(aOnGeneric.status, 200);

    // 跨助手与 controller 访问专属路径 -> 403 mcp_agent_mismatch（不查目标存在性）
    for (const [label, tok, endpoint] of [
      ["A->B", tokA, "/api/v1/mcp/agents/bot-b"],
      ["A->ghost", tokA, "/api/v1/mcp/agents/ghost"],
      ["ctl->A", tokCtl, "/api/v1/mcp/agents/bot.a"],
      ["ctl->ghost", tokCtl, "/api/v1/mcp/agents/ghost"],
    ]) {
      const deny = await mcpRpc(rt.url, endpoint, tok, { jsonrpc: "2.0", id: 9, method: "tools/list" });
      assert.equal(deny.status, 403, label);
      assert.equal(deny.json.error, "mcp_agent_mismatch", label);
    }

    // 专属入口也复用 SSE 与 CORS OPTIONS 与 DELETE
    const opt = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", { method: "OPTIONS" });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers["access-control-allow-origin"], "*");
    const del = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokA}` },
    });
    assert.equal(del.status, 200);
    const sseOnly = await rawHttpRequest(rt.url, "/api/v1/mcp/agents/bot.a", {
      method: "GET",
      headers: { Authorization: `Bearer ${tokA}`, Accept: "text/event-stream" },
    });
    assert.equal(sseOnly.status, 405);
  });
});

test("3. 同意页单助手确认卡（双语）、零枚举、意图绑定 CSRF、多标签乱序、切语言与缺 resource 回退", async () => {
  await withHub(async ({ rt, owner, ownerToken }) => {
    rt.store.upsertDevice({ id: "dev-1", name: "Dev1" });
    rt.store.syncDeviceWorkers("dev-1", [{ key: "codex", name: "Codex", platform: "codex", enabled: true }]);
    await owner.post("/api/v1/agents", { id: "alpha", name: "Alpha 助手", role: "worker", platform: "gemini" });
    await owner.post("/api/v1/agents", { id: "beta", name: "Beta 助手", role: "leader", platform: "grok-bot" });

    const clientId = await registerClient(rt.url, "Consent Test Client");
    const pkce = makePkcePair();
    const resA = `${rt.url}/api/v1/mcp/agents/alpha`;
    const resB = `${rt.url}/api/v1/mcp/agents/beta`;
    const resGhost = `${rt.url}/api/v1/mcp/agents/no-such`;
    const resDw = `${rt.url}/api/v1/mcp/agents/dev-1--codex`;

    const buildQs = (res, extra = {}) =>
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        ...(res ? { resource: res } : {}),
        state: "st_consent",
        ...extra,
      }).toString();

    // 未登录 GET：存在 / 不存在 / device-worker 完全同构（零枚举）
    const gA = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resA)}`);
    const gGhost = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resGhost)}`);
    const gDw = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resDw)}`);
    assert.equal(gA.status, 200);
    assert.equal(gGhost.status, 200);
    assert.equal(gDw.status, 200);
    assert.equal(gA.raw.includes("Alpha 助手"), false);
    assert.equal(gA.raw.includes('value="agent:alpha"'), false);
    assert.equal(gGhost.raw.includes('value="agent:no-such"'), false);
    const normLoginHtml = (html, resVal) =>
      html
        .replaceAll(encodeURIComponent(resVal), "<RES_ENC>")
        .replaceAll(resVal, "<RES>")
        .replace(/name="csrf_token" value="[^"]+"/, 'name="csrf_token" value="<CSRF>"');
    assert.equal(
      normLoginHtml(gA.raw, resA),
      normLoginHtml(gGhost.raw, resGhost),
      "未登录存在与不存在 ID 登录页必须完全同构"
    );
    assert.equal(
      normLoginHtml(gA.raw, resA),
      normLoginHtml(gDw.raw, resDw),
      "未登录独立助手与 device-worker 登录页必须完全同构"
    );

    // 浏览器多标签页：A 与 B 并发打开，共享同一个浏览器级 Cookie；B 先切英文并完成，A 再完成
    const cookieA = extractCookiePair(gA.setCookies, "ah_oauth_csrf");
    const csrfA = extractHiddenInput(gA.raw, "csrf_token");
    const gB = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resB, { lang: "en" })}`, {
      headers: { Cookie: cookieA },
    });
    assert.equal(gB.status, 200);
    const cookieB = extractCookiePair(gB.setCookies, "ah_oauth_csrf");
    assert.equal(cookieB.split(".")[1], cookieA.split(".")[1], "续期时应保留浏览器绑定标识");
    const csrfB = extractHiddenInput(gB.raw, "csrf_token");

    // 攻击：同步篡改 target + resource（从 B 改成 A） -> 403 CSRF
    const tamperSync = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieB },
      body: new URLSearchParams({
        csrf_token: csrfB,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        resource: resA,
        state: "st_consent",
        target: "agent:alpha",
        owner_token: ownerToken,
        decision: "approve",
      }).toString(),
    });
    assert.equal(tamperSync.status, 403);
    assert.equal(tamperSync.headers.location, undefined);

    // B 正常登录（英文单助手确认卡：无中文残留、无 radio、无 Alpha/controller）
    const loginB = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieB },
      body: new URLSearchParams({
        csrf_token: csrfB,
        lang: "en",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        resource: resB,
        state: "st_consent",
        owner_token: ownerToken,
        decision: "login",
      }).toString(),
    });
    assert.equal(loginB.status, 200);
    assert.ok(loginB.raw.includes("Locked to this agent"));
    assert.ok(loginB.raw.includes("http://127.0.0.1:49111/cb"));
    assert.equal(loginB.raw.includes('type="radio"'), false);
    assert.equal(loginB.raw.includes("Alpha"), false);
    assert.equal(loginB.raw.includes('value="controller"'), false);
    // 顶栏语言切换按钮在英文模式下固定显示「中文」，其余 UI 文案不得残留中文。
    assert.equal(
      /[\u4e00-\u9fa5]/.test(loginB.raw.replace(/Beta 助手/g, "").replace(/>中文<\/a>/, "></a>")),
      false,
      "英文确认卡不应残留中文 UI 文案"
    );

    const sessCookie = extractCookiePair(loginB.setCookies, "ah_session");
    const csrfB2 = extractHiddenInput(loginB.raw, "csrf_token");

    // 审批时篡改 target（resource 仍是 B） -> 403 HTML 不重定向
    const tamperTarget = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [cookieB, sessCookie].join("; ") },
      body: new URLSearchParams({
        csrf_token: csrfB2,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        resource: resB,
        state: "st_consent",
        target: "controller",
        decision: "approve",
      }).toString(),
    });
    assert.equal(tamperTarget.status, 403);
    assert.equal(tamperTarget.headers.location, undefined);

    // 删除隐藏域 resource 试图依赖 URL query -> 403 CSRF
    const dropRes = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resB)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [cookieB, sessCookie].join("; ") },
      body: new URLSearchParams({
        csrf_token: csrfB2,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        state: "st_consent",
        target: "controller",
        decision: "approve",
      }).toString(),
    });
    assert.equal(dropRes.status, 403);

    // 重开 B 正常批准完成
    const gB2 = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resB)}`, {
      headers: { Cookie: [cookieA, sessCookie].join("; ") },
    });
    assert.equal(gB2.status, 200);
    assert.ok(gB2.raw.includes("已按专属连接地址锁定此助手"));
    const approveB = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [cookieA, sessCookie].join("; ") },
      body: new URLSearchParams({
        csrf_token: extractHiddenInput(gB2.raw, "csrf_token"),
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        resource: resB,
        state: "st_consent",
        target: "agent:beta",
        decision: "approve",
      }).toString(),
    });
    assert.equal(approveB.status, 302);

    // 多标签乱序：B 已完成后，早期打开的标签 A 表单仍可正常提交（未被覆盖也未被清除 Cookie）
    const loginA = await rawHttpRequest(rt.url, "/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [cookieA, sessCookie].join("; ") },
      body: new URLSearchParams({
        csrf_token: csrfA,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:49111/cb",
        response_type: "code",
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
        resource: resA,
        state: "st_consent",
        decision: "login",
      }).toString(),
    });
    assert.equal(loginA.status, 200);
    assert.ok(loginA.raw.includes("Alpha 助手"));

    // 已登录后访问不存在目标 -> 404 HTML 不重定向；访问 device-worker -> 403 HTML 不重定向
    const loggedGhost = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resGhost)}`, {
      headers: { Cookie: sessCookie },
    });
    assert.equal(loggedGhost.status, 404);
    assert.equal(loggedGhost.headers.location, undefined);

    const loggedDw = await rawHttpRequest(rt.url, `/oauth/authorize?${buildQs(resDw)}`, {
      headers: { Cookie: sessCookie },
    });
    assert.equal(loggedDw.status, 403);
    assert.equal(loggedDw.headers.location, undefined);

    // 原请求缺少 resource -> 平滑回退完整选择页；选中 alpha 后可访问专属路径
    const fallback = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: "",
      target: "agent:alpha",
    });
    assert.ok(fallback.loginRes.raw.includes('type="radio"'));
    assert.equal(fallback.tokRes.status, 200);
    const callDedicated = await mcpRpc(
      rt.url,
      "/api/v1/mcp/agents/alpha",
      fallback.tokRes.json.access_token,
      { jsonrpc: "2.0", id: 1, method: "tools/list" }
    );
    assert.equal(callDedicated.status, 200);
  });
});

test("4. 换票与刷新及 30s 宽限缓存受众校验（含防错配绕过超宽限吊销）", async () => {
  await withHub(async ({ rt, owner, ownerToken }) => {
    let fakeNow = 1_710_000_000_000;
    rt.oauthService.setNow(() => fakeNow);
    await owner.post("/api/v1/agents", { id: "ag-1", name: "Ag1", role: "worker", platform: "gemini" });
    await owner.post("/api/v1/agents", { id: "ag-2", name: "Ag2", role: "worker", platform: "gemini" });
    const clientId = await registerClient(rt.url);
    const res1 = `${rt.url}/api/v1/mcp/agents/ag-1`;
    const res2 = `${rt.url}/api/v1/mcp/agents/ag-2`;

    // 换票：缺传 resource 授权但换票补传错配专属 resource -> 400 invalid_target
    const mismatchEx = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: "",
      target: "agent:ag-1",
      tokenResource: res2,
    });
    assert.equal(mismatchEx.tokRes.status, 400);
    assert.equal(mismatchEx.tokRes.json.error, "invalid_target");

    // 正常专属授权换票
    const okFlow = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: res1,
    });
    assert.equal(okFlow.tokRes.status, 200);
    const r1 = okFlow.tokRes.json.refresh_token;

    // 普通刷新传错配专属 resource -> 400 invalid_target，且不轮换原 r1
    const badRefresh = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
        resource: res2,
      }).toString(),
    });
    assert.equal(badRefresh.status, 400);
    assert.equal(badRefresh.json.error, "invalid_target");

    // 原 r1 仍可正常刷新
    const goodRefresh = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
        resource: res1,
      }).toString(),
    });
    assert.equal(goodRefresh.status, 200);
    const a2 = goodRefresh.json.access_token;
    const r2 = goodRefresh.json.refresh_token;

    // 30s 宽限期内用旧 r1 + 错配 resource -> 400 invalid_target（不返回宽限缓存新对）
    fakeNow += 10_000;
    const graceMismatch = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
        resource: res2,
      }).toString(),
    });
    assert.equal(graceMismatch.status, 400);
    assert.equal(graceMismatch.json.error, "invalid_target");
    assert.equal(graceMismatch.json.access_token, undefined);

    // 超过 30s 宽限期后用旧 r1 + 错配 resource -> 仍先行吊销整条 grant（400 invalid_grant），a2/r2 一并失效
    fakeNow += OAUTH_REFRESH_GRACE_MS + 1000;
    const pastGraceMismatch = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: r1,
        client_id: clientId,
        resource: res2,
      }).toString(),
    });
    assert.equal(pastGraceMismatch.status, 400);
    assert.equal(pastGraceMismatch.json.error, "invalid_grant");

    const a2AfterRevoke = await mcpRpc(rt.url, res1, a2, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(a2AfterRevoke.status, 401);
    const r2AfterRevoke = await rawHttpRequest(rt.url, "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r2, client_id: clientId }).toString(),
    });
    assert.equal(r2AfterRevoke.status, 400);
  });
});

test("5. a2a_claim_task 指定 task_id 在存在与归属验证后才刷新心跳与 wakeChannels", async () => {
  await withHub(async ({ rt, owner, ownerToken }) => {
    await owner.post("/api/v1/agents", { id: "w-a", name: "WA", role: "worker", platform: "gemini" });
    await owner.post("/api/v1/agents", { id: "w-b", name: "WB", role: "worker", platform: "gemini" });
    const clientId = await registerClient(rt.url);
    const flowA = await completeOAuth({
      baseUrl: rt.url,
      ownerToken,
      clientId,
      resource: `${rt.url}/api/v1/mcp/agents/w-a`,
    });
    const tokA = flowA.tokRes.json.access_token;

    const dispatched = await owner.post("/api/v1/tasks", { to: ["w-b"], title: "B Task", input_text: "hello" });
    const taskBId = dispatched.tasks[0].id;

    // 先将 w-a 的 last_seen_at 置为较早时间戳并挂监听
    const oldSeen = Date.now() - 600_000;
    rt.store.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = 'w-a'").run(oldSeen);
    rt.store._dirtyAgents?.delete("w-a");
    rt.store._seenAgentCache?.delete("w-a");

    let wakeSeenCalls = 0;
    const origWakeOnSeen = rt.wakeChannels?.onAgentSeen;
    if (rt.wakeChannels) {
      rt.wakeChannels.onAgentSeen = (...args) => {
        wakeSeenCalls += 1;
        return origWakeOnSeen?.apply(rt.wakeChannels, args);
      };
    }

    // 1) 不存在 task_id -> 报错且不刷新心跳
    const missRes = await mcpRpc(rt.url, "/api/v1/mcp/agents/w-a", tokA, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_claim_task", arguments: { task_id: "nonexistent_task_id" } },
    });
    assert.equal(missRes.json.result.isError, true);
    assert.equal(rt.store.getAgent("w-a").last_seen_at, oldSeen);
    assert.equal(wakeSeenCalls, 0);

    // 2) 他人任务 task_id -> 403 且不刷新心跳
    const foreignRes = await mcpRpc(rt.url, "/api/v1/mcp/agents/w-a", tokA, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "a2a_claim_task", arguments: { task_id: taskBId } },
    });
    assert.equal(foreignRes.json.result.isError, true);
    assert.equal(rt.store.getAgent("w-a").last_seen_at, oldSeen);
    assert.equal(wakeSeenCalls, 0);

    // 3) 指定自己存在的任务 -> 刷新心跳并触发 wakeChannels
    const ownDispatched = await owner.post("/api/v1/tasks", { to: ["w-a"], title: "A Task", input_text: "hello a" });
    const ownTaskId = ownDispatched.tasks[0].id;
    const ownRes = await mcpRpc(rt.url, "/api/v1/mcp/agents/w-a", tokA, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "a2a_claim_task", arguments: { task_id: ownTaskId } },
    });
    assert.equal(ownRes.status, 200);
    assert.equal(ownRes.json.result.isError, false);
    assert.ok(rt.store.getAgent("w-a").last_seen_at > oldSeen);
    const wakeAfterOwnClaim = wakeSeenCalls;
    if (rt.wakeChannels) assert.ok(wakeAfterOwnClaim >= 1, "合法认领应触发 wakeChannels.onAgentSeen");

    // 4) 未指定 task_id 仍刷新心跳
    const nextRes = await mcpRpc(rt.url, "/api/v1/mcp/agents/w-a", tokA, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_claim_task", arguments: {} },
    });
    assert.equal(nextRes.status, 200);
    assert.ok(rt.store.getAgent("w-a").last_seen_at > oldSeen);
    if (rt.wakeChannels) assert.ok(wakeSeenCalls > wakeAfterOwnClaim, "未指定 task_id 仍应触发 wakeChannels.onAgentSeen");
  });
});

test("6. 创建助手拒 . / ..、自动顺延默认/空 ID、手输冲突 409 与分期试用地址 UI", async () => {
  await withHub(async ({ rt, owner }) => {
    // 1) 拒绝 . / .. 与保留字
    for (const badId of [".", ".."]) {
      await assert.rejects(
        () => owner.post("/api/v1/agents", { id: badId, name: "Bad", role: "worker" }),
        (err) => err.status === 400 && err.code === "invalid_agent_id"
      );
      assert.throws(
        () => rt.store.createAgent({ id: badId, name: "Bad", role: "worker" }),
        (err) => err.statusCode === 400 && err.code === "invalid_agent_id"
      );
    }
    await assert.rejects(
      () => owner.post("/api/v1/agents", { id: "__hub__", name: "Bad" }),
      (err) => err.status === 400 && err.code === "reserved_agent_id"
    );

    // 2) 系统默认代号顺延 -2 / -3；手输冲突原样 409
    const g1 = await owner.post("/api/v1/agents", { platform: "grok-bot", name: "Grok 1", id: "grok-bot", id_is_default: true });
    const g2 = await owner.post("/api/v1/agents", { platform: "grok-bot", name: "Grok 2", summary: "Cloud research helper", id: "grok-bot", id_is_default: true });
    const g3 = await owner.post("/api/v1/agents", { platform: "grok-bot", name: "Grok 3", id: "grok-bot", id_is_default: true });
    assert.equal(g1.agent.id, "grok-bot");
    assert.equal(g2.agent.id, "grok-bot-2");
    assert.equal(g3.agent.id, "grok-bot-3");

    await assert.rejects(
      () => owner.post("/api/v1/agents", { platform: "grok-bot", name: "Grok Dup", id: "grok-bot" }),
      (err) => err.status === 409
    );

    for (const [id, id_is_default] of [["grok-bot", "false"], ["grok-bot-2", true]]) {
      await assert.rejects(
        () => owner.post("/api/v1/agents", { platform: "grok-bot", name: "Manual", id, id_is_default }),
        (err) => err.status === 409
      );
    }

    // 空 ID 按 name 自动顺延
    const e1 = await owner.post("/api/v1/agents", { platform: "gemini", name: "Research Bot" });
    const e2 = await owner.post("/api/v1/agents", { platform: "gemini", name: "Research Bot" });
    assert.equal(e1.agent.id, "Research-Bot");
    assert.equal(e2.agent.id, "Research-Bot-2");

    // 3) 9 套 MCP 模板默认专属 mcp_url，详情页不重复显示试用入口
    const mcpTemplates = DEFAULT_AGENT_TEMPLATES.filter((t) => resolveTemplateConnectMode(t) === "mcp");
    assert.equal(mcpTemplates.length, 9);
    assert.equal(g1.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot`);
    assert.equal(g1.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot`);

    const gb1 = await owner.post("/api/v1/agents", { platform: "grok-build", name: "Grok Build macOS", id: "grok-build", id_is_default: true });
    const gb2 = await owner.post("/api/v1/agents", { platform: "grok-build", name: "Grok Build Win", id: "grok-build", id_is_default: true });
    assert.equal(gb1.agent.id, "grok-build");
    assert.equal(gb2.agent.id, "grok-build-2");
    assert.equal(gb1.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-build`);
    assert.equal(gb1.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-build`);
    assert.equal(gb2.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-build-2`);

    const baseHook = "https://example.test/base/trigger";
    const dbInput = { platform: "doubao", name: "Doubao", id: "doubao" };
    const missingBell = (err) => err.status === 400 && err.code === "doubao_webhook_required";
    await assert.rejects(() => owner.post("/api/v1/agents", dbInput), missingBell);
    await assert.rejects(() => owner.post("/api/v1/agents", { ...dbInput, webhook_url: baseHook, transport: "poll" }), missingBell);
    const doubao = await owner.post("/api/v1/agents", { ...dbInput, webhook_url: baseHook });
    assert.equal(doubao.agent.transport, "webhook");
    await assert.rejects(() => owner.patch("/api/v1/agents/doubao", { webhook_url: "" }), missingBell);
    await assert.rejects(() => owner.patch("/api/v1/agents/doubao", { transport: "longpoll" }), missingBell);
    assert.equal(doubao.connect_mode, "http");
    assert.equal(doubao.mcp_onboarding, null);
    assert.ok(doubao.token && doubao.onboarding_prompt.includes(doubao.token));
    assert.match(doubao.onboarding_prompt, /curl .*agents\/register/);
    assert.match(doubao.onboarding_prompt, /飞书群门铃/);
    assert.doesNotMatch(doubao.onboarding_prompt, /a2a_poll_inbox|HMAC-SHA256/);

    // 旧版 OAuth 豆包没有静态令牌，升级后由机主主动切换，保留原助手代号。
    rt.store.createAgent({ id: "db-old", name: "Old", platform: "doubao", transport: "poll", issueToken: false });
    const old = await owner.get("/api/v1/agents/db-old/onboarding");
    assert.equal(old.connect_mode, "http");
    assert.ok(!old.agent.token_prefix);
    await owner.patch("/api/v1/agents/db-old", { webhook_url: baseHook });
    assert.equal(rt.store.getAgent("db-old").transport, "webhook");
    const migrated = await owner.post("/api/v1/agents/db-old/rotate-token", {});
    assert.ok(migrated.token && migrated.onboarding_prompt.includes(migrated.token));
    assert.match(migrated.onboarding_prompt, /agents\/db-old\/poll/);
    assert.equal(migrated.mcp_onboarding, null);

    const onb = await owner.get("/api/v1/agents/grok-bot-2/onboarding");
    assert.equal(onb.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot-2`);
    assert.equal(onb.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot-2`);

    // 4) UI 渲染：默认已是专属地址时，创建弹窗与详情页都不重复显示试用折叠块
    setLocale("zh-CN", { persist: false, notify: false });
    const addModalHtml = renderAgentOnboardingSection({
      mcpOnboarding: onb.mcp_onboarding,
      connectMode: "mcp",
      showDedicatedTrial: false,
      agentId: "grok-bot-2",
    });
    assert.equal(addModalHtml.includes("data-dedicated-mcp-trial"), false);
    assert.ok(addModalHtml.includes("专属 MCP 服务地址"));
    assert.ok(addModalHtml.includes(`${rt.url}/api/v1/mcp/agents/grok-bot-2`));

    const gbDrawerZhHtml = renderAgentOnboardingSection({
      mcpOnboarding: gb1.mcp_onboarding,
      connectMode: "mcp",
      showDedicatedTrial: true,
      agentId: "grok-build",
    });
    assert.equal(gbDrawerZhHtml.includes("data-dedicated-mcp-trial"), false, "默认已是专属地址，不应重复展示试用折叠块");
    assert.ok(gbDrawerZhHtml.includes("专属 MCP 服务地址"));
    assert.ok(gbDrawerZhHtml.includes(`${rt.url}/api/v1/mcp/agents/grok-build`));

    const drawerZhHtml = renderAgentOnboardingSection({
      mcpOnboarding: onb.mcp_onboarding,
      connectMode: "mcp",
      showDedicatedTrial: true,
      agentId: "grok-bot-2",
    });
    assert.equal(drawerZhHtml.includes("data-dedicated-mcp-trial"), false, "默认已是专属地址，详情页不应再折叠试用入口");
    assert.ok(drawerZhHtml.includes("专属 MCP 服务地址"));
    assert.ok(drawerZhHtml.includes(`${rt.url}/api/v1/mcp/agents/grok-bot-2`));

    const gb1En = await owner.get("/api/v1/agents/grok-build/onboarding?lang=en");
    assert.equal(gb1En.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-build`);
    assert.equal(gb1En.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-build`);
    const onbEn = await owner.get("/api/v1/agents/grok-bot-2/onboarding?lang=en");
    assert.equal(onbEn.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot-2`);
    assert.equal(onbEn.mcp_onboarding.agent_mcp_url, `${rt.url}/api/v1/mcp/agents/grok-bot-2`);
    setLocale("en", { persist: false, notify: false });
    const gbDrawerEnHtml = renderAgentOnboardingSection({
      mcpOnboarding: gb1En.mcp_onboarding,
      connectMode: "mcp",
      showDedicatedTrial: true,
      agentId: "grok-build",
    });
    assert.equal(gbDrawerEnHtml.includes("data-dedicated-mcp-trial"), false);
    assert.ok(gbDrawerEnHtml.includes("Dedicated MCP Server URL"));
    assert.equal(/[\u4e00-\u9fa5]/.test(gbDrawerEnHtml), false, "grok-build 英文 UI 片段不应残留中文");
    const drawerEnHtml = renderAgentOnboardingSection({
      mcpOnboarding: onbEn.mcp_onboarding,
      connectMode: "mcp",
      showDedicatedTrial: true,
      agentId: "grok-bot-2",
    });
    assert.equal(drawerEnHtml.includes("data-dedicated-mcp-trial"), false);
    assert.ok(drawerEnHtml.includes("Dedicated MCP Server URL"));
    assert.ok(drawerEnHtml.includes(`${rt.url}/api/v1/mcp/agents/grok-bot-2`));
    assert.equal(/[\u4e00-\u9fa5]/.test(drawerEnHtml), false, "英文 UI 片段不应残留中文");
    setLocale("zh-CN", { persist: false, notify: false });
  });
});
