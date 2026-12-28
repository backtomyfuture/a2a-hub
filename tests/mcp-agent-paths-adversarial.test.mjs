// Issue #247 对抗回归：专属 MCP 路径的授权正确性、兼容性与隔离。
// 仅走真实 HTTP / 表单 / OAuth 对外契约；原始路径用未标准化 request path 发送。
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

const OWNER_TOKEN = "mcp_agent_paths_owner";
const REDIRECT_URI = "http://127.0.0.1:42999/callback";
const AGENT_A = { id: "agent-a", name: "助手甲专名", role: "worker", platform: "generic" };
const AGENT_B = { id: "agent-b", name: "助手乙专名", role: "worker", platform: "generic" };
const LEADER = { id: "leader-z", name: "总管丙专名", role: "leader", platform: "generic" };
const AGENTS = [AGENT_A, AGENT_B, LEADER];

function makePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  return { codeVerifier, codeChallenge: crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url") };
}
function decodeHtml(v) {
  return String(v || "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function rawHttpRequest(baseUrl, rawPath, { method = "GET", headers = {}, body } = {}) {
  const base = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: base.hostname, port: base.port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, setCookies: [].concat(res.headers["set-cookie"] || []), raw, json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

class CookieJar {
  constructor() { this.map = new Map(); }
  apply(setCookies) {
    for (const item of setCookies || []) {
      const segs = String(item || "").split(";").map((s) => s.trim()).filter(Boolean);
      const eq = (segs[0] || "").indexOf("=");
      if (eq <= 0) continue;
      const name = segs[0].slice(0, eq);
      const value = segs[0].slice(eq + 1);
      let cookiePath = "/";
      let maxAge = null;
      for (const seg of segs.slice(1)) {
        const [k, ...rest] = seg.split("=");
        if (k.trim().toLowerCase() === "path") cookiePath = rest.join("=") || "/";
        if (k.trim().toLowerCase() === "max-age") maxAge = Number(rest.join("="));
      }
      if (value === "" || (maxAge !== null && maxAge <= 0)) this.map.delete(name);
      else this.map.set(name, { pair: `${name}=${value}`, path: cookiePath });
    }
  }
  header(rawPath = "/") {
    const pathname = String(rawPath || "/").split("?")[0].split("#")[0] || "/";
    return [...this.map.values()].filter((c) => pathname.startsWith(c.path)).map((c) => c.pair).join("; ");
  }
}

function extractHiddenFields(html) {
  const fields = {};
  for (const tag of String(html || "").match(/<input\b[^>]*>/gi) || []) {
    const hidden = /\btype\s*=\s*["']hidden["']/i.test(tag);
    const radio = /\btype\s*=\s*["']radio["']/i.test(tag);
    if ((!hidden && !radio) || (radio && !/\bchecked\b/i.test(tag))) continue;
    const name = /\bname\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (name) fields[decodeHtml(name)] = decodeHtml(/\bvalue\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] || "");
  }
  return fields;
}

const dedicatedPath = (id) => `/api/v1/mcp/agents/${id}`;
const dedicatedResource = (base, id) => `${base}${dedicatedPath(id)}`;
const jsonHasDedicatedUrl = (payload, base, id) => JSON.stringify(payload || {}).includes(dedicatedResource(base, id));

async function withHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-mcp-agent-paths-"));
  const rt = await startHubRuntime({ configDir: dir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: OWNER_TOKEN, AH_TIMEZONE: "Asia/Shanghai" }, withDeviceDaemon: false });
  try { await fn({ rt, owner: new GatewayClient(rt.url, { token: OWNER_TOKEN }) }); }
  finally { await rt.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}
async function seedAgents(owner) { for (const ag of AGENTS) await owner.post("/api/v1/agents", ag); }
async function registerClient(baseUrl, clientName = "Path Client") {
  const res = await rawHttpRequest(baseUrl, "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT_URI] }) });
  assert.equal(res.status, 201, res.raw);
  return res.json.client_id;
}
async function hubReq(baseUrl, rawPath, opts = {}, jar = null) {
  const headers = { ...(opts.headers || {}) };
  const cookie = jar?.header(rawPath);
  if (cookie) headers.Cookie = cookie;
  const res = await rawHttpRequest(baseUrl, rawPath, { ...opts, headers });
  jar?.apply(res.setCookies);
  return res;
}
async function loginOwner(baseUrl, jar) {
  await hubReq(baseUrl, "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: OWNER_TOKEN }) }, jar);
  assert.ok(jar.header("/").includes("ah_session="), "机主登录应种入 ah_session");
}
function authorizeQuery({ clientId, codeChallenge, resource = "", state = "st", lang = "" }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", code_challenge: codeChallenge, code_challenge_method: "S256", scope: "mcp", state });
  if (resource) q.set("resource", resource);
  if (lang) q.set("lang", lang);
  return `/oauth/authorize?${q.toString()}`;
}
const getAuthorize = (baseUrl, queryPath, jar) => hubReq(baseUrl, queryPath, {}, jar);
const postAuthorize = (baseUrl, fields, jar) => hubReq(baseUrl, "/oauth/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }, jar);

async function openConsent({ baseUrl, clientId, codeChallenge, resource = "", state = "st", lang = "", jar, twoStep = false }) {
  const query = authorizeQuery({ clientId, codeChallenge, resource, state, lang });
  if (twoStep) {
    const loginPage = await getAuthorize(baseUrl, query, jar);
    assert.equal(loginPage.status, 200, loginPage.raw);
    const hidden = extractHiddenFields(loginPage.raw);
    assert.ok(hidden.csrf_token, "两步登录页必须带 CSRF");
    const stepped = await postAuthorize(baseUrl, { ...hidden, owner_token: OWNER_TOKEN, decision: "login" }, jar);
    assert.equal(stepped.status, 200, stepped.raw);
    assert.ok(jar.header("/").includes("ah_session="), "口令验证后应写入共享会话");
    return stepped;
  }
  const consent = await getAuthorize(baseUrl, query, jar);
  assert.equal(consent.status, 200, consent.raw);
  return consent;
}
async function approvePage({ baseUrl, page, jar, target, tamper = {} }) {
  const hidden = extractHiddenFields(page.raw);
  assert.ok(hidden.csrf_token, "同意页必须带可提交的 CSRF 隐藏域");
  return postAuthorize(baseUrl, { ...hidden, decision: "approve", ...(target ? { target } : {}), ...tamper }, jar);
}
function tokenForm(baseUrl, body) {
  return rawHttpRequest(baseUrl, "/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
}
function exchangeCode({ baseUrl, code, clientId, codeVerifier, resource = "" }) {
  const body = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: codeVerifier };
  if (resource) body.resource = resource;
  return tokenForm(baseUrl, body);
}
function refreshToken({ baseUrl, refresh, clientId, resource = "" }) {
  const body = { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId };
  if (resource) body.resource = resource;
  return tokenForm(baseUrl, body);
}
async function completeAuth({ baseUrl, clientId, target, resource = "", jar, state = "st_ok", tokenResource, twoStep = false }) {
  const pkce = makePkcePair();
  const consent = await openConsent({ baseUrl, clientId, codeChallenge: pkce.codeChallenge, resource, state, jar, twoStep });
  const approved = await approvePage({ baseUrl, page: consent, jar, target });
  assert.equal(approved.status, 302, approved.raw);
  const code = new URL(approved.headers.location).searchParams.get("code");
  assert.ok(code, approved.raw);
  const tok = await exchangeCode({ baseUrl, code, clientId, codeVerifier: pkce.codeVerifier, resource: tokenResource === undefined ? resource : tokenResource });
  assert.equal(tok.status, 200, tok.raw);
  return { tokens: tok.json, code, pkce };
}
function mcpRpc(baseUrl, rawPath, accessToken, payload) {
  return rawHttpRequest(baseUrl, rawPath, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
}
function assertRpcOk(res, label) {
  assert.equal(res.status, 200, `${label}: ${res.raw}`);
  assert.equal(res.json?.jsonrpc, "2.0", `${label} 应为 JSON-RPC`);
  assert.ok(res.json?.result && typeof res.json.result === "object", `${label} 成功必须带 result: ${res.raw}`);
  assert.equal(res.json.error, undefined, `${label} 不得带 error`);
  return res.json.result;
}
function assertToolsList(res, label) {
  const result = assertRpcOk(res, label);
  assert.ok(Array.isArray(result.tools) && result.tools.length > 0, `${label} result.tools 应为非空数组`);
}
async function assertBoundAgent(baseUrl, agentId, token) {
  const probe = await rawHttpRequest(baseUrl, dedicatedPath(agentId), { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(probe.status, 200, probe.raw);
  assert.equal(probe.json?.actor?.kind, "agent");
  assert.equal(probe.json?.actor?.agent_id, agentId);
  assertToolsList(await mcpRpc(baseUrl, dedicatedPath(agentId), token, { jsonrpc: "2.0", id: 1, method: "tools/list" }), `专属 ${agentId}`);
  assert.ok(Array.isArray(assertRpcOk(await mcpRpc(baseUrl, dedicatedPath(agentId), token, { jsonrpc: "2.0", id: 11, method: "events/list" }), `events ${agentId}`).events));
}
function assertNoExistLeak(raw) {
  for (const ag of AGENTS) assert.equal(String(raw).includes(ag.name), false, `未认证响应不得泄露助手名称 ${ag.name}`);
}
function assertRejected(res, label) {
  assert.notEqual(res.status, 500, `${label} 不得 500: ${res.raw}`);
  assert.ok(res.status >= 400 && res.status < 500, `${label} 应 4xx 拒绝，实际 ${res.status}: ${res.raw}`);
}
function assertMismatch(res) {
  assert.equal(res.status, 403, res.raw);
  assert.equal(res.json.error, "mcp_agent_mismatch");
}

test("1. 通用入口兼容、专属路径共用网关、401 发现与 OAuth-only", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    const genericCtl = await completeAuth({ baseUrl: rt.url, clientId: await registerClient(rt.url, "Compat Client"), target: "controller", jar, twoStep: true, state: "st_ctl" });
    await loginOwner(rt.url, jar);
    const genericAgent = await completeAuth({ baseUrl: rt.url, clientId: await registerClient(rt.url, "Compat Agent"), target: `agent:${AGENT_A.id}`, jar, state: "st_ag" });
    assert.equal(assertRpcOk(await mcpRpc(rt.url, "/api/v1/mcp", genericCtl.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "initialize" }), "通用 controller initialize").serverInfo?.name, "a2a-hub");
    assertToolsList(await mcpRpc(rt.url, "/api/v1/mcp", genericAgent.tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }), "通用 agent tools/list");

    const options = await rawHttpRequest(rt.url, dedicatedPath(AGENT_A.id), { method: "OPTIONS" });
    assert.equal(options.status, 204);
    for (const method of ["GET", "POST", "DELETE"]) assert.match(String(options.headers["access-control-allow-methods"] || ""), new RegExp(method));

    const unauth = await rawHttpRequest(rt.url, dedicatedPath(AGENT_A.id), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" }) });
    assert.equal(unauth.status, 401);
    const www = String(unauth.headers["www-authenticate"] || "");
    assert.match(www, new RegExp(`resource_metadata="${rt.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.well-known/oauth-protected-resource/api/v1/mcp/agents/${AGENT_A.id}"`));
    assert.doesNotMatch(www, /error="invalid_token"/);
    const badTok = await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), "ah_oa_invalid_or_expired", { jsonrpc: "2.0", id: 4, method: "initialize" });
    assert.equal(badTok.status, 401);
    assert.match(String(badTok.headers["www-authenticate"] || ""), /error="invalid_token"/);
    assert.equal((await rawHttpRequest(rt.url, dedicatedPath(AGENT_A.id), { method: "POST", headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize" }) })).status, 401);
    const created = await owner.post("/api/v1/agents", { id: "http-static", name: "静态助手", role: "worker", platform: "generic-http" });
    if (created.token) assert.equal((await mcpRpc(rt.url, dedicatedPath("http-static"), created.token, { jsonrpc: "2.0", id: 6, method: "initialize" })).status, 401);

    const queryTok = await rawHttpRequest(rt.url, `${dedicatedPath(AGENT_A.id)}?token=${encodeURIComponent(genericAgent.tokens.access_token)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" }) });
    assert.ok(queryTok.status === 400 || queryTok.status === 401, `?token= 不得放行: ${queryTok.status}`);
    assert.equal(queryTok.json?.result, undefined);

    const meta = await rawHttpRequest(rt.url, `/.well-known/oauth-protected-resource/api/v1/mcp/agents/${AGENT_A.id}`);
    assert.equal(meta.status, 200, meta.raw);
    assert.equal(meta.json.resource, dedicatedResource(rt.url, AGENT_A.id));
    assert.deepEqual(meta.json.authorization_servers, [rt.url]);
    assert.deepEqual(meta.json.scopes_supported, ["mcp"]);
    assert.deepEqual(meta.json.bearer_methods_supported, ["header"]);
    const asMeta = await rawHttpRequest(rt.url, `/.well-known/oauth-authorization-server/api/v1/mcp/agents/${AGENT_A.id}`);
    const asRoot = await rawHttpRequest(rt.url, "/.well-known/oauth-authorization-server");
    assert.equal(asMeta.status, 200, asMeta.raw);
    assert.equal(asMeta.json.issuer, asRoot.json.issuer);
    assert.equal(asMeta.json.token_endpoint, asRoot.json.token_endpoint);
    assert.equal((await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp")).json.resource, `${rt.url}/api/v1/mcp`);
  });
});

test("2. 未登录元数据与授权页不泄露助手是否存在", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const existing = await rawHttpRequest(rt.url, `/.well-known/oauth-protected-resource/api/v1/mcp/agents/${AGENT_A.id}`);
    const missing = await rawHttpRequest(rt.url, "/.well-known/oauth-protected-resource/api/v1/mcp/agents/no-such-agent");
    assert.equal(existing.status, 200, existing.raw);
    assert.equal(missing.status, 200, missing.raw);
    assert.deepEqual(Object.keys(existing.json).sort(), Object.keys(missing.json).sort());
    assert.equal(existing.json.resource, dedicatedResource(rt.url, AGENT_A.id));
    assert.equal(missing.json.resource, dedicatedResource(rt.url, "no-such-agent"));
    assertNoExistLeak(existing.raw); assertNoExistLeak(missing.raw);
    for (const id of [AGENT_A.id, "no-such-agent"]) {
      const unauth = await rawHttpRequest(rt.url, dedicatedPath(id), { method: "GET" });
      assert.equal(unauth.status, 401);
      assert.ok(unauth.headers["www-authenticate"]);
      assertNoExistLeak(unauth.raw);
    }
    const clientId = await registerClient(rt.url);
    const { codeChallenge } = makePkcePair();
    for (const id of [AGENT_A.id, "no-such-agent"]) {
      const page = await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource: dedicatedResource(rt.url, id), state: `enum_${id}` }));
      assert.equal(page.status, 200, page.raw);
      assert.equal(page.headers.location, undefined);
      assertNoExistLeak(page.raw);
      assert.equal(page.raw.includes('value="controller"'), false);
    }
  });
});

test("3. 原始路径拒绝非规范 ID，禁止 URL 标准化误判", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const flow = await completeAuth({ baseUrl: rt.url, clientId: await registerClient(rt.url), target: `agent:${AGENT_A.id}`, jar, tokenResource: "" });
    assertToolsList(await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), flow.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" }), "规范专属路径");
    for (const rawPath of [
      `/api/v1/mcp/agents/${AGENT_A.id}/`, `/api/v1/mcp/agents/${AGENT_A.id}/extra`, `/api/v1/mcp/agents/`,
      `/api/v1/mcp/agents/.`, `/api/v1/mcp/agents/..`, `/api/v1/mcp/agents/${AGENT_B.id}/../${AGENT_A.id}`,
      `/api/v1/mcp/agents/%2e%2e/${AGENT_A.id}`, `/api/v1/mcp/agents/${AGENT_A.id}%2fextra`, `/api/v1/mcp/agents/${AGENT_A.id}%2F`,
      `/api/v1/mcp/agents/${AGENT_A.id}?x=1`, `/api/v1/mcp/agents/agent%20a`, `/api/v1/mcp/agents/agent@a`, `/api/v1/mcp/agents/${AGENT_A.id}#frag`,
      `/.well-known/oauth-protected-resource/api/v1/mcp/agents/${AGENT_B.id}/../${AGENT_A.id}`,
      `/.well-known/oauth-protected-resource/api/v1/mcp/agents/${AGENT_A.id}/`,
    ]) {
      assertRejected(await rawHttpRequest(rt.url, rawPath, { method: "GET" }), `未认证 ${rawPath}`);
      assertRejected(await mcpRpc(rt.url, rawPath, flow.tokens.access_token, { jsonrpc: "2.0", id: 9, method: "tools/list" }), `持票 ${rawPath}`);
    }
    const clientId = await registerClient(rt.url, "Bad Resource");
    const { codeChallenge } = makePkcePair();
    for (const resource of [`${rt.url}/api/v1/mcp/agents/${AGENT_A.id}/`, `${rt.url}/api/v1/mcp/agents/${AGENT_B.id}/../${AGENT_A.id}`, `${rt.url}/api/v1/mcp/agents/${AGENT_A.id}?x=1`, `${rt.url}/api/v1/mcp/agents/${AGENT_A.id}#x`, `${rt.url}/api/v1/mcp/agents/agent@a`]) {
      const res = await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource, state: "bad_res" }));
      if (res.status === 302) assert.equal(new URL(res.headers.location).searchParams.get("error"), "invalid_target", resource);
      else assertRejected(res, `非法 resource ${resource}`);
    }
  });
});

test("4. 登录后专属 resource 锁定单助手，表单不得改目标或原始 resource", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    rt.store.upsertDevice({ id: "mac-local", name: "Mac" });
    rt.store.syncDeviceWorkers("mac-local", [{ key: "claude", name: "本机 Claude" }]);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url, "Lock Client");
    const { codeChallenge } = makePkcePair();
    const resource = dedicatedResource(rt.url, AGENT_A.id);
    let consent = await openConsent({ baseUrl: rt.url, clientId, codeChallenge, resource, state: "lock", jar });
    assert.ok(consent.raw.includes(AGENT_A.id) || consent.raw.includes(AGENT_A.name));
    assert.equal(consent.raw.includes(`value="agent:${AGENT_B.id}"`) || consent.raw.includes('value="controller"') || consent.raw.includes("mac-local--claude"), false);
    assert.equal(extractHiddenFields(consent.raw).resource, resource);
    const enConsent = await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource, state: "lock_en", lang: "en" }), jar);
    assert.equal(enConsent.status, 200, enConsent.raw);
    assert.match(enConsent.raw, /<html lang="en">/);
    for (const leftover of ["同意授权", "选择接入身份", "作为外部控制端", "拒绝", "机主"]) {
      assert.equal(enConsent.raw.replace(/>中文</g, "><").includes(leftover), false, `英文锁定同意页不得残留中文文案: ${leftover}`);
    }
    consent = await openConsent({ baseUrl: rt.url, clientId, codeChallenge, resource, state: "lock", jar });
    for (const tamper of [
      { target: "controller" }, { target: `agent:${AGENT_B.id}` }, { target: "agent:mac-local--claude" },
      { resource: dedicatedResource(rt.url, AGENT_B.id) }, { resource: `${rt.url}/api/v1/mcp` }, { resource: "" },
      { resource: dedicatedResource(rt.url, AGENT_B.id), target: `agent:${AGENT_B.id}` }, { resource: "", target: "controller" },
    ]) {
      const denied = await approvePage({ baseUrl: rt.url, page: consent, jar, tamper });
      assert.notEqual(denied.status, 302, `篡改 ${JSON.stringify(tamper)} 不得发码`);
      assert.ok(denied.status === 400 || denied.status === 403, denied.raw);
      consent = await openConsent({ baseUrl: rt.url, clientId, codeChallenge, resource, state: "lock", jar });
    }
    const missing = await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource: dedicatedResource(rt.url, "no-such-agent"), state: "missing" }), jar);
    assert.ok(missing.status === 400 || missing.status === 404, missing.raw);
    assert.equal((await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource: dedicatedResource(rt.url, "mac-local--claude"), state: "dw" }), jar)).status, 403);
    const ctl = await completeAuth({ baseUrl: rt.url, clientId, target: "controller", jar, state: "ctl_id" });
    const controllerId = (await rawHttpRequest(rt.url, "/api/v1/mcp", { headers: { Authorization: `Bearer ${ctl.tokens.access_token}` } })).json?.actor?.agent_id;
    assert.ok(controllerId);
    const ctlLocked = await getAuthorize(rt.url, authorizeQuery({ clientId, codeChallenge, resource: dedicatedResource(rt.url, controllerId), state: "ctl_res" }), jar);
    assert.equal(ctlLocked.status, 403, ctlLocked.raw);
    assert.equal(ctlLocked.headers.location, undefined);
  });
});

test("5. 原请求无 resource 时回退选人，选对后专属路径可用", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url, "Fallback Client");
    const picker = await openConsent({ baseUrl: rt.url, clientId, codeChallenge: makePkcePair().codeChallenge, state: "pick", jar });
    assert.ok(picker.raw.includes(`value="agent:${AGENT_A.id}"`) && picker.raw.includes('value="controller"'));
    await assertBoundAgent(rt.url, AGENT_A.id, (await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_A.id}`, jar, state: "pick_ok", tokenResource: "" })).tokens.access_token);
    const wrong = await completeAuth({ baseUrl: rt.url, clientId: await registerClient(rt.url, "Fallback Wrong"), target: `agent:${AGENT_B.id}`, jar, state: "pick_bad", tokenResource: "" });
    assertMismatch(await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), wrong.tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
    const swapClient = await registerClient(rt.url, "Fallback Swap");
    const pkce = makePkcePair();
    const consent = await openConsent({ baseUrl: rt.url, clientId: swapClient, codeChallenge: pkce.codeChallenge, state: "pick_swap", jar });
    const approved = await approvePage({ baseUrl: rt.url, page: consent, jar, target: `agent:${AGENT_A.id}` });
    assert.equal(approved.status, 302, approved.raw);
    const swapped = await exchangeCode({ baseUrl: rt.url, code: new URL(approved.headers.location).searchParams.get("code"), clientId: swapClient, codeVerifier: pkce.codeVerifier, resource: dedicatedResource(rt.url, AGENT_B.id) });
    assert.equal(swapped.status, 400, swapped.raw);
    assert.equal(swapped.json.error, "invalid_target");
  });
});

test("6. 错配身份与 controller 为 403，且不触发领取/心跳/事件副作用", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url, "Iso Client");
    const flowA = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_A.id}`, resource: dedicatedResource(rt.url, AGENT_A.id), jar, state: "iso_a" });
    const flowB = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_B.id}`, resource: dedicatedResource(rt.url, AGENT_B.id), jar, state: "iso_b" });
    const flowC = await completeAuth({ baseUrl: rt.url, clientId, target: "controller", jar, state: "iso_c" });
    const dispatched = await owner.post("/api/v1/tasks", { to: [AGENT_B.id], title: "隔离领取", input_text: "不得被错配身份领取" });
    const taskId = dispatched.tasks?.[0]?.id;
    assert.equal(dispatched.ok, true);
    assert.ok(taskId, JSON.stringify(dispatched));
    assert.equal(dispatched.tasks[0].state, "submitted");
    const seenA = (await owner.get(`/api/v1/agents/${AGENT_A.id}`)).agent.last_seen_at;
    const seenB = (await owner.get(`/api/v1/agents/${AGENT_B.id}`)).agent.last_seen_at;
    const recordUsage = rt.store.recordOAuthUsage.bind(rt.store);
    let usageCalls = 0;
    rt.store.recordOAuthUsage = (...args) => {
      usageCalls++;
      return recordUsage(...args);
    };
    for (const [p, tok] of [[dedicatedPath(AGENT_B.id), flowA.tokens.access_token], [dedicatedPath(AGENT_A.id), flowB.tokens.access_token], [dedicatedPath(AGENT_A.id), flowC.tokens.access_token], [dedicatedPath(AGENT_B.id), flowC.tokens.access_token]]) {
      for (const payload of [
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "a2a_claim_task", arguments: { task_id: taskId } } },
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
        { jsonrpc: "2.0", id: 4, method: "events/list" },
      ]) assertMismatch(await mcpRpc(rt.url, p, tok, payload));
    }
    assert.equal(usageCalls, 0, "错配访问不得记录 OAuth 授权或客户端最近使用时间");
    assert.equal((await owner.get(`/api/v1/agents/${AGENT_B.id}`)).agent.last_seen_at, seenB, "错配访问不得刷新目标助手心跳");
    const claimForeign = await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), flowA.tokens.access_token, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "a2a_claim_task", arguments: { task_id: taskId } } });
    assert.equal(claimForeign.status, 200, claimForeign.raw);
    assert.equal(claimForeign.json?.result?.isError, true, claimForeign.raw);
    assert.equal((await owner.get(`/api/v1/agents/${AGENT_A.id}`)).agent.last_seen_at, seenA, "正常连接 A 认领 B 的任务不得刷新 A 心跳");
    assert.equal((await owner.get(`/api/v1/tasks/${taskId}`)).task.state, "submitted");
    await assertBoundAgent(rt.url, AGENT_A.id, flowA.tokens.access_token);
    assert.ok(usageCalls > 0, "匹配的专属访问应记录使用时间");
    const delA = await rawHttpRequest(rt.url, dedicatedPath(AGENT_A.id), { method: "DELETE", headers: { Authorization: `Bearer ${flowA.tokens.access_token}` } });
    assert.equal(delA.status, 200, delA.raw);
    assert.equal(delA.json?.ok, true);
    const filesOk = await rawHttpRequest(rt.url, "/api/v1/files", { method: "POST", headers: { Authorization: `Bearer ${flowA.tokens.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "iso.txt", content: "ok", mime: "text/plain" }) });
    assert.equal(filesOk.status, 201, filesOk.raw);
    assert.equal(filesOk.json?.file?.name, "iso.txt");
    assert.ok(filesOk.json.file.id);
    assertToolsList(await mcpRpc(rt.url, "/api/v1/mcp", flowA.tokens.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list" }), "通用入口仍可用");
  });
});

test("7. 换票/刷新/宽限校验 actor，错配 invalid_target 不轮换不污染", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url, "Token Bind");
    const pkce = makePkcePair();
    const resourceA = dedicatedResource(rt.url, AGENT_A.id);
    const resourceB = dedicatedResource(rt.url, AGENT_B.id);
    const repeated = authorizeQuery({ clientId, codeChallenge: pkce.codeChallenge, resource: resourceA }) + "&resource=";
    const rejected = await getAuthorize(rt.url, repeated, jar);
    assert.equal(new URL(rejected.headers.location).searchParams.get("error"), "invalid_target");
    const consent = await openConsent({ baseUrl: rt.url, clientId, codeChallenge: pkce.codeChallenge, resource: resourceA, state: "bind", jar });
    const approved = await approvePage({ baseUrl: rt.url, page: consent, jar, target: `agent:${AGENT_A.id}` });
    assert.equal(approved.status, 302, approved.raw);
    const code = new URL(approved.headers.location).searchParams.get("code");
    const other = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_B.id}`, resource: resourceB, jar, state: "bind_b" });
    const mismatchExchange = await exchangeCode({ baseUrl: rt.url, code, clientId, codeVerifier: pkce.codeVerifier, resource: resourceB });
    assert.equal(mismatchExchange.status, 400, mismatchExchange.raw);
    assert.equal(mismatchExchange.json.error, "invalid_target");
    await assertBoundAgent(rt.url, AGENT_B.id, other.tokens.access_token);
    assert.equal((await exchangeCode({ baseUrl: rt.url, code, clientId, codeVerifier: pkce.codeVerifier, resource: resourceA })).json.error, "invalid_grant");

    const flowA = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_A.id}`, resource: resourceA, jar, state: "bind_a2" });
    const { access_token: access1, refresh_token: refresh1 } = flowA.tokens;
    const repeatedRefresh = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh1, client_id: clientId, resource: resourceB });
    repeatedRefresh.append("resource", resourceA);
    const duplicate = await tokenForm(rt.url, repeatedRefresh);
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.json.error, "invalid_target");
    assert.equal((await refreshToken({ baseUrl: rt.url, refresh: refresh1, clientId, resource: resourceB })).json.error, "invalid_target");
    assertToolsList(await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), access1, { jsonrpc: "2.0", id: 2, method: "tools/list" }), "错配刷新后原票仍有效");
    const stillRefresh = await refreshToken({ baseUrl: rt.url, refresh: refresh1, clientId, resource: resourceA });
    assert.equal(stillRefresh.status, 200, stillRefresh.raw);
    const { access_token: access2, refresh_token: refresh2 } = stillRefresh.json;
    assert.notEqual(refresh2, refresh1);
    assert.equal((await refreshToken({ baseUrl: rt.url, refresh: refresh1, clientId, resource: resourceB })).json.error, "invalid_target");
    assertToolsList(await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), access2, { jsonrpc: "2.0", id: 3, method: "tools/list" }), "宽限期错配不得吊销新票");
    const graceOk = await refreshToken({ baseUrl: rt.url, refresh: refresh1, clientId, resource: resourceA });
    assert.equal(graceOk.json.access_token, access2);
    assert.equal(graceOk.json.refresh_token, refresh2);

    let fakeNow = Date.now();
    rt.oauthService.setNow(() => fakeNow);
    fakeNow += OAUTH_REFRESH_GRACE_MS + 1000;
    const replayOld = await refreshToken({ baseUrl: rt.url, refresh: refresh1, clientId, resource: resourceB });
    assert.equal(replayOld.status, 400, replayOld.raw);
    assert.equal(replayOld.json.error, "invalid_grant", "超宽限重放即使 resource 错配也必须吊销，不得只报 invalid_target");
    assert.equal((await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), access2, { jsonrpc: "2.0", id: 4, method: "tools/list" })).status, 401);
    await assertBoundAgent(rt.url, AGENT_B.id, other.tokens.access_token);
  });
});

test("8. 同 client 多授权独立、撤销互不影响、无 schema 迁移", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const schemaBefore = rt.store.getMeta("schema_version");
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url, "Shared Client");
    const flowA = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_A.id}`, resource: dedicatedResource(rt.url, AGENT_A.id), jar, state: "share_a" });
    const flowB = await completeAuth({ baseUrl: rt.url, clientId, target: `agent:${AGENT_B.id}`, resource: dedicatedResource(rt.url, AGENT_B.id), jar, state: "share_b" });
    await assertBoundAgent(rt.url, AGENT_A.id, flowA.tokens.access_token);
    await assertBoundAgent(rt.url, AGENT_B.id, flowB.tokens.access_token);
    const grantsA = (await owner.get(`/api/v1/agents/${AGENT_A.id}`)).agent.oauth_grants;
    assert.equal(grantsA.length, 1);
    assert.equal((await owner.post(`/api/v1/agents/${AGENT_A.id}/oauth-grants/${grantsA[0].id}/revoke`, {})).ok, true);
    assert.equal((await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), flowA.tokens.access_token, { jsonrpc: "2.0", id: 3, method: "tools/list" })).status, 401);
    await assertBoundAgent(rt.url, AGENT_B.id, flowB.tokens.access_token);
    assert.equal(rt.store.getMeta("schema_version"), schemaBefore);
  });
});

test("9. 多标签页授权可乱序完成，CSRF 与授权码禁止重放", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    const clientId = await registerClient(rt.url, "Tab Client");
    const tabA = makePkcePair();
    const tabB = makePkcePair();
    const pageA = await openConsent({ baseUrl: rt.url, clientId, codeChallenge: tabA.codeChallenge, resource: dedicatedResource(rt.url, AGENT_A.id), state: "tab_a", jar, twoStep: true });
    const pageB = await openConsent({ baseUrl: rt.url, clientId, codeChallenge: tabB.codeChallenge, resource: dedicatedResource(rt.url, AGENT_B.id), state: "tab_b", jar });
    const approveB = await approvePage({ baseUrl: rt.url, page: pageB, jar, target: `agent:${AGENT_B.id}` });
    assert.equal(approveB.status, 302, approveB.raw);
    const approveA = await approvePage({ baseUrl: rt.url, page: pageA, jar, target: `agent:${AGENT_A.id}` });
    assert.equal(approveA.status, 302, `共享 cookie 乱序提交 A 应成功: ${approveA.status} ${approveA.raw}`);
    const replayCsrf = await approvePage({ baseUrl: rt.url, page: pageB, jar, target: `agent:${AGENT_B.id}` });
    assert.equal(replayCsrf.status, 403);
    assert.equal(replayCsrf.headers.location, undefined);
    const codeB = new URL(approveB.headers.location).searchParams.get("code");
    const tokB = await exchangeCode({ baseUrl: rt.url, code: codeB, clientId, codeVerifier: tabB.codeVerifier, resource: dedicatedResource(rt.url, AGENT_B.id) });
    assert.equal(tokB.status, 200, tokB.raw);
    assert.equal((await exchangeCode({ baseUrl: rt.url, code: codeB, clientId, codeVerifier: tabB.codeVerifier, resource: dedicatedResource(rt.url, AGENT_B.id) })).json.error, "invalid_grant");
    const tokA = await exchangeCode({ baseUrl: rt.url, code: new URL(approveA.headers.location).searchParams.get("code"), clientId, codeVerifier: tabA.codeVerifier, resource: dedicatedResource(rt.url, AGENT_A.id) });
    assert.equal(tokA.status, 200, tokA.raw);
    await assertBoundAgent(rt.url, AGENT_A.id, tokA.json.access_token);
    await assertBoundAgent(rt.url, AGENT_B.id, tokB.json.access_token);
    assertMismatch(await mcpRpc(rt.url, dedicatedPath(AGENT_A.id), tokB.json.access_token, { jsonrpc: "2.0", id: 9, method: "tools/list" }));
  });
});

test("10. MCP Agent 默认走专属地址，控制端仍用通用入口", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const created = await owner.post("/api/v1/agents", { id: "trial-agent", name: "试用助手", role: "worker", platform: "generic" });
    assert.equal(created.mcp_onboarding?.mcp_url, `${rt.url}/api/v1/mcp/agents/trial-agent`);
    const onboarding = await owner.get("/api/v1/agents/trial-agent/onboarding");
    assert.equal(onboarding.mcp_onboarding?.mcp_url, `${rt.url}/api/v1/mcp/agents/trial-agent`);
    assert.equal(jsonHasDedicatedUrl(onboarding, rt.url, "trial-agent") || jsonHasDedicatedUrl(await owner.get("/api/v1/agents/trial-agent"), rt.url, "trial-agent"), true, "助手详情或接入引导应提供可复制的专属 MCP 地址");
    assert.equal((await owner.get("/api/v1/admin/controllers")).mcp_url, `${rt.url}/api/v1/mcp`);
  });
});

test("同一客户端总管扇出派单，两个专属助手并发领取、回执互不串号", async () => {
  await withHub(async ({ rt, owner }) => {
    await seedAgents(owner);
    const jar = new CookieJar();
    await loginOwner(rt.url, jar);
    const clientId = await registerClient(rt.url);
    const connections = new Map();
    for (const { id } of AGENTS) {
      // 直接提交确认卡生成的隐藏目标，模拟用户只点一次「同意」。
      const { tokens } = await completeAuth({
        baseUrl: rt.url, clientId, resource: dedicatedResource(rt.url, id), jar, state: id,
      });
      connections.set(id, tokens.access_token);
    }
    let rpcId = 0;
    async function call(agent, name, args) {
      const response = await mcpRpc(rt.url, dedicatedPath(agent.id), connections.get(agent.id), {
        jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args },
      });
      const result = assertRpcOk(response, name);
      assert.equal(result.isError, false, response.raw);
      return result.structuredContent;
    }
    const workers = [AGENT_A, AGENT_B];
    for (const agent of AGENTS) {
      assert.equal((await call(agent, "a2a_register", {})).agent_id, agent.id);
    }
    const { tasks } = await call(LEADER, "a2a_dispatch_task", {
      to: workers.map((a) => a.id), title: "核对身份", input_text: "返回当前助手 ID",
    });
    assert.equal(tasks.length, 2);
    await Promise.all(workers.map(async (worker) => {
      const { claimed_task: task } = await call(worker, "a2a_poll_inbox", { auto_claim: true });
      assert.equal(task.to_agent_id, worker.id);
      assert.equal(task.id, tasks.find((t) => t.to_agent_id === worker.id).id);
      assert.ok(task.claim_token);
      const receipt = await call(worker, "a2a_submit_receipt", {
        task_id: task.id, claim_token: task.claim_token, status: "completed", text: worker.id,
      });
      assert.equal(receipt.task.state, "completed");
    }));
    const { updates } = await call(LEADER, "a2a_check_updates", { advance: false });
    assert.equal(updates.length, 2);
    for (const task of tasks) {
      assert.equal(updates.find((u) => u.id === task.id)?.receipt?.text, task.to_agent_id);
    }
  });
});
