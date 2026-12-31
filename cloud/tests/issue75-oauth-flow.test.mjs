// #75 验收 C3：托管租户的 MCP OAuth 全链路（合成身份 + 回环 HTTP）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCloudServer } from "../server.mjs";

const PORTAL_HOST = "hub.localhost";
const BASE_DOMAIN = "u.localhost";
const PORTAL = `http://${PORTAL_HOST}`;
const REDIRECT_URI = "http://127.0.0.1:41999/callback";

function makeJar() {
  const map = new Map();
  return {
    absorb(setCookies) {
      for (const line of setCookies) {
        const [pair, ...attrs] = String(line).split(";");
        const i = pair.indexOf("=");
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        if (!value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) map.delete(name);
        else map.set(name, value);
      }
    },
    header: () => [...map].map(([k, v]) => `${k}=${v}`).join("; "),
    get: (name) => map.get(name),
  };
}

// 按绝对 URL 的主机名设置 Host，实际连接固定落在回环端口。
function makeClient(port) {
  return function call(absoluteUrl, { method = "GET", headers = {}, json, form, jar } = {}) {
    const u = new URL(absoluteUrl);
    assert.ok(u.hostname === PORTAL_HOST || u.hostname.endsWith(`.${BASE_DOMAIN}`), `非本地合成域名: ${u.hostname}`);
    const h = { ...headers, Host: u.host };
    let body;
    if (json !== undefined) {
      h["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form !== undefined) {
      h["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    }
    if (body !== undefined) h["Content-Length"] = Buffer.byteLength(body);
    if (jar?.header()) h.Cookie = jar.header();
    return new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: `${u.pathname}${u.search}`, method, headers: h },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch {}
            jar?.absorb(res.headers["set-cookie"] || []);
            resolve({ status: res.statusCode, headers: res.headers, raw, json: parsed });
          });
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  };
}

// 失败信息只带接口、状态码和错误码，避免把令牌、Cookie 或页面内容打到日志。
function expectStatus(res, status, label) {
  assert.equal(res.status, status, `${label} -> HTTP ${res.status} ${res.json?.error?.code || res.json?.error || res.json?.code || ""}`);
}

function hidden(html, name) {
  return new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? "";
}

test("#75 C3: 托管租户 MCP 发现、注册、SSO 续办、同意、换码、调用、刷新、撤销与取消", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-issue75-oauth-"));
  const otps = new Map();
  const cloud = await createCloudServer({
    signupEnabled: true,
    env: {},
    protocol: "http",
    portalHost: PORTAL_HOST,
    tenantBaseDomain: BASE_DOMAIN,
    dataDir,
    platformSecret: crypto.randomBytes(32).toString("hex"),
    sendEmail: async ({ email, otp }) => otps.set(email, otp),
    fetchImpl: async () => {
      throw new Error("测试禁止对外请求");
    },
    logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(async () => {
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { port } = await cloud.listen("127.0.0.1:0");
  const call = makeClient(port);

  // 平台会话走真实邮箱 OTP 流程，仅邮件投递换成内存收件箱。
  const portalJar = makeJar();
  const email = "synthetic-owner@example.test";
  const portalHeaders = { Origin: PORTAL };
  expectStatus(await call(`${PORTAL}/api/cloud/auth/otp/send`, { method: "POST", headers: portalHeaders, json: { email }, jar: portalJar }), 200, "POST otp/send");
  const verified = await call(`${PORTAL}/api/cloud/auth/otp/verify`, { method: "POST", headers: portalHeaders, json: { email, otp: otps.get(email) }, jar: portalJar });
  expectStatus(verified, 200, "POST otp/verify");
  const portalWrite = { Origin: PORTAL, "X-AH-CSRF": verified.json.csrf_token };
  const provisioned = await call(`${PORTAL}/api/cloud/tenant`, { method: "POST", headers: portalWrite, json: {}, jar: portalJar });
  expectStatus(provisioned, 200, "POST /api/cloud/tenant");
  const tenant = `http://${provisioned.json.tenant.slug}.${BASE_DOMAIN}`;
  const resource = `${tenant}/api/v1/mcp/agents/writer`;

  async function ssoLogin(jar, loginLocation) {
    const login = await call(new URL(loginLocation, tenant).href, { jar });
    expectStatus(login, 302, "GET /_cloud/login");
    const portalUrl = new URL(login.headers.location);
    assert.equal(portalUrl.origin, PORTAL);
    const issued = await call(`${PORTAL}/api/cloud/sso`, {
      method: "POST",
      headers: portalWrite,
      jar: portalJar,
      json: {
        tenant_slug: portalUrl.searchParams.get("sso_tenant"),
        nonce: portalUrl.searchParams.get("sso_nonce"),
        continuation_id: portalUrl.searchParams.get("continuation_id") || "",
      },
    });
    expectStatus(issued, 200, "POST /api/cloud/sso");
    assert.equal(issued.json.consume_url, `${tenant}/_cloud/sso/consume`);
    const consumed = await call(issued.json.consume_url, { method: "POST", headers: { Origin: PORTAL }, form: { ticket: issued.json.ticket }, jar });
    expectStatus(consumed, 303, "POST /_cloud/sso/consume");
    return consumed.headers.location;
  }

  // 本户创建 MCP 助手并派一单，之后用授权身份读取它。
  const adminJar = makeJar();
  assert.equal(await ssoLogin(adminJar, "/_cloud/login"), "/");
  const tenantWrite = { Origin: tenant, "X-AH-CSRF": adminJar.get("X-AH-CSRF") };
  const created = await call(`${tenant}/api/v1/agents`, { method: "POST", headers: tenantWrite, jar: adminJar, json: { platform: "generic", id: "writer", name: "Writer", summary: "合成写作助手" } });
  expectStatus(created, 201, "POST /api/v1/agents");
  assert.equal(created.json.token, null);
  assert.equal(created.json.mcp_onboarding.agent_mcp_url, resource);
  const dispatched = await call(`${tenant}/api/v1/tasks`, { method: "POST", headers: tenantWrite, jar: adminJar, json: { to: "writer", title: "合成授权任务", input_text: "合成内容" } });
  expectStatus(dispatched, 201, "POST /api/v1/tasks");
  const taskId = dispatched.json.tasks[0].id;

  const rpc = (accessToken, method, params = {}) =>
    call(resource, {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
      json: { jsonrpc: "2.0", id: 1, method, params },
    });

  // 发现：401 挑战 -> 受保护资源元数据 -> 授权服务器元数据。
  const challenge = await rpc("", "initialize");
  expectStatus(challenge, 401, "匿名 MCP initialize");
  const metaUrl = /resource_metadata="([^"]+)"/.exec(String(challenge.headers["www-authenticate"]))?.[1];
  assert.equal(metaUrl, `${tenant}/.well-known/oauth-protected-resource/api/v1/mcp/agents/writer`);
  const prm = await call(metaUrl);
  expectStatus(prm, 200, "GET protected-resource metadata");
  assert.equal(prm.json.resource, resource);
  assert.deepEqual(prm.json.authorization_servers, [tenant]);
  const as = await call(`${prm.json.authorization_servers[0]}/.well-known/oauth-authorization-server`);
  expectStatus(as, 200, "GET authorization-server metadata");
  const meta = as.json;
  assert.equal(meta.issuer, tenant);
  assert.equal(meta.authorization_endpoint, `${tenant}/oauth/authorize`);
  assert.equal(meta.token_endpoint, `${tenant}/oauth/token`);
  assert.equal(meta.registration_endpoint, `${tenant}/oauth/register`);
  assert.equal(meta.revocation_endpoint, `${tenant}/oauth/revoke`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);

  const registered = await call(meta.registration_endpoint, { method: "POST", json: { client_name: "Synthetic MCP Client", redirect_uris: [REDIRECT_URI] } });
  expectStatus(registered, 201, "POST /oauth/register");
  const clientId = registered.json.client_id;

  function newIntent(state) {
    const verifier = crypto.randomBytes(32).toString("base64url");
    return {
      verifier,
      params: {
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        scope: "mcp",
        resource,
        state,
      },
    };
  }

  // 全新浏览器：未登录 -> SSO 续办 -> 回到原授权请求。
  async function openConsent(jar, intent) {
    const anonymous = await call(`${meta.authorization_endpoint}?${new URLSearchParams(intent.params)}`, { jar });
    expectStatus(anonymous, 302, "匿名 GET /oauth/authorize");
    assert.match(anonymous.headers.location, /^\/_cloud\/login\?continuation_id=/);
    const resumed = new URL(await ssoLogin(jar, anonymous.headers.location), tenant);
    assert.equal(resumed.pathname, "/oauth/authorize");
    for (const [key, value] of Object.entries(intent.params)) {
      assert.equal(resumed.searchParams.get(key), value, `续办参数 ${key} 应保持一致`);
    }
    const consent = await call(resumed.href, { jar });
    expectStatus(consent, 200, "登录后 GET /oauth/authorize");
    assert.equal(hidden(consent.raw, "target"), "agent:writer");
    assert.doesNotMatch(consent.raw, /name="owner_token"/);
    return consent.raw;
  }

  async function decide(jar, intent, html, decision) {
    const res = await call(meta.authorization_endpoint, {
      method: "POST",
      headers: { Origin: tenant },
      jar,
      form: { ...intent.params, csrf_token: hidden(html, "csrf_token"), target: "agent:writer", decision },
    });
    expectStatus(res, 302, `POST /oauth/authorize (${decision})`);
    const location = new URL(res.headers.location);
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT_URI);
    assert.equal(location.searchParams.get("state"), intent.params.state);
    return location.searchParams;
  }

  const browser = makeJar();
  const intent = newIntent("state-approve");
  const approved = await decide(browser, intent, await openConsent(browser, intent), "approve");
  const code = approved.get("code");
  assert.ok(code, "同意后应返回授权码");

  const exchanged = await call(meta.token_endpoint, {
    method: "POST",
    form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: intent.verifier, resource },
  });
  expectStatus(exchanged, 200, "POST /oauth/token authorization_code");
  const first = exchanged.json;
  assert.equal(String(first.token_type).toLowerCase(), "bearer");
  assert.ok(first.access_token && first.refresh_token);

  async function assertMcpWorks(accessToken, label) {
    const init = await rpc(accessToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic", version: "1" } });
    expectStatus(init, 200, `${label} initialize`);
    assert.equal(init.json.result.protocolVersion, "2025-06-18");
    const inbox = await rpc(accessToken, "tools/call", { name: "a2a_poll_inbox", arguments: {} });
    expectStatus(inbox, 200, `${label} a2a_poll_inbox`);
    assert.ok(!inbox.json.error && !inbox.json.result.isError, `${label} a2a_poll_inbox 返回错误`);
    assert.ok(JSON.stringify(inbox.json.result).includes(taskId), `${label} 应看到派给 writer 的任务`);
  }
  await assertMcpWorks(first.access_token, "首个访问令牌");

  const refreshForm = (refreshToken) => ({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource });
  const refreshed = await call(meta.token_endpoint, { method: "POST", form: refreshForm(first.refresh_token) });
  expectStatus(refreshed, 200, "POST /oauth/token refresh_token");
  const second = refreshed.json;
  assert.ok(second.access_token && second.access_token !== first.access_token, "刷新应换发新访问令牌");
  assert.ok(second.refresh_token && second.refresh_token !== first.refresh_token, "刷新应滚动刷新令牌");
  await assertMcpWorks(second.access_token, "刷新后访问令牌");

  const revoked = await call(meta.revocation_endpoint, { method: "POST", form: { token: second.refresh_token, client_id: clientId } });
  expectStatus(revoked, 200, "POST /oauth/revoke");

  for (const [label, accessToken] of [["刷新前", first.access_token], ["刷新后", second.access_token]]) {
    const denied = await rpc(accessToken, "initialize");
    expectStatus(denied, 401, `撤销后使用${label}访问令牌`);
    const header = String(denied.headers["www-authenticate"]);
    assert.match(header, /error="invalid_token"/);
    assert.ok(header.includes(`resource_metadata="${metaUrl}"`));
  }
  for (const [label, refreshToken] of [["当前", second.refresh_token], ["上一代", first.refresh_token]]) {
    const denied = await call(meta.token_endpoint, { method: "POST", form: refreshForm(refreshToken) });
    expectStatus(denied, 400, `撤销后使用${label}刷新令牌`);
    assert.equal(denied.json.error, "invalid_grant");
  }

  const cancelBrowser = makeJar();
  const cancelIntent = newIntent("state-deny");
  const cancelled = await decide(cancelBrowser, cancelIntent, await openConsent(cancelBrowser, cancelIntent), "deny");
  assert.equal(cancelled.get("error"), "access_denied");
  assert.equal(cancelled.get("code"), null);
});
