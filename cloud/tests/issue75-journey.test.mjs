// #75 两户端到端验收：真实网关、Better Auth、租户池与 Hub，只替换邮件发送。
// 断言消息只带状态码与错误码，避免把会话或令牌打到输出里。
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createCloudServer } from "../server.mjs";

const PORTAL = "hub.test";
const BASE = "u.test";
const PORTAL_ORIGIN = `https://${PORTAL}`;
const REDIRECT_URI = "http://127.0.0.1:49999/callback";
const CONTEXT_ID = "ctx-shared-first-order";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function send(port, { host, method = "GET", path: target, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: target,
        agent: false,
        headers: { ...headers, host, ...(payload ? { "content-length": payload.length } : {}) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.setTimeout(15_000, () => req.destroy(new Error(`timeout: ${method} ${host}`)));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

// 按 Host 隔离的最小浏览器 Cookie 罐；__Host- Cookie 本就不跨主机。
class Browser {
  constructor(port) {
    this.port = port;
    this.jars = new Map();
  }

  jar(host) {
    if (!this.jars.has(host)) this.jars.set(host, new Map());
    return this.jars.get(host);
  }

  async request(host, target, { method = "GET", headers = {}, json, form } = {}) {
    const jar = this.jar(host);
    const h = { ...headers };
    if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    let body;
    if (json !== undefined) {
      h["content-type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form !== undefined) {
      h["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    }
    const res = await send(this.port, { host, method, path: target, headers: h, body });
    for (const line of res.headers["set-cookie"] || []) {
      const pair = line.split(";")[0];
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /max-age=0/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }
}

function expectStatus(res, status, label) {
  assert.equal(res.status, status, `${label}: expected HTTP ${status}, got ${res.status} code=${res.json?.code ?? res.json?.error ?? "-"}${res.status >= 500 ? ` message=${res.json?.message ?? "-"}` : ""}`);
  return res;
}

// HTML 表单提交属于 navigate 模式：Fetch 规范规定 no-referrer 页面发出的非 GET 请求 Origin 为 "null"
// （已用无头 Chrome 复核），测试按来源页面实际返回头推导，不手填理想值。
function formOrigin(sourcePage, origin) {
  return String(sourcePage.headers["referrer-policy"] || "").includes("no-referrer") ? "null" : origin;
}

function portalWrite(user, target, json) {
  return user.browser.request(PORTAL, target, {
    method: "POST",
    json,
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": user.portalCsrf || "" },
  });
}

function ownerRequest(user, target, { method = "GET", json } = {}) {
  const headers =
    method === "GET" ? {} : { origin: user.origin, "x-ah-csrf": user.browser.jar(user.host).get("X-AH-CSRF") || "" };
  return user.browser.request(user.host, target, { method, json, headers });
}

function bearer(env, host, token, target, { method = "GET", json } = {}) {
  return send(env.port, {
    host,
    method,
    path: target,
    headers: {
      authorization: `Bearer ${token}`,
      ...(json === undefined ? {} : { "content-type": "application/json" }),
      accept: "application/json, text/event-stream",
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}

async function portalLogin(env, user) {
  env.clock.offset += 61_000; // 越过同邮箱 60 秒冷却，保留默认限流配置
  const sent = await portalWrite(user, "/api/cloud/auth/otp/send", { email: user.email });
  expectStatus(sent, 200, `${user.label} otp send`);
  const otp = env.mail.get(user.email);
  assert.ok(/^\d{6}$/.test(otp || ""), `${user.label}: mocked mail sender received no 6-digit code`);
  const verified = await portalWrite(user, "/api/cloud/auth/otp/verify", { email: user.email, otp });
  expectStatus(verified, 200, `${user.label} otp verify`);
  user.portalCsrf = verified.json.csrf_token;
}

// 从租户登录入口走到单次票据核销。startPath 可以是首页或 OAuth 续办入口。
async function sso(env, user, loginPath = "/_cloud/login") {
  const start = expectStatus(await user.browser.request(user.host, loginPath), 302, `${user.label} tenant /_cloud/login`);
  const portalUrl = new URL(start.headers.location);
  assert.equal(portalUrl.origin, PORTAL_ORIGIN);
  const page = expectStatus(
    await user.browser.request(PORTAL, portalUrl.pathname + portalUrl.search),
    200,
    `${user.label} portal page`
  );
  const issued = await portalWrite(user, "/api/cloud/sso", {
    tenant_slug: portalUrl.searchParams.get("sso_tenant"),
    nonce: portalUrl.searchParams.get("sso_nonce"),
    continuation_id: portalUrl.searchParams.get("continuation_id") || "",
  });
  expectStatus(issued, 200, `${user.label} issue ticket`);
  assert.equal(issued.json.consume_url, `${user.origin}/_cloud/sso/consume`);

  const consume = (origin) =>
    user.browser.request(user.host, "/_cloud/sso/consume", {
      method: "POST",
      form: { ticket: issued.json.ticket },
      headers: { origin, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" },
    });
  const origin = formOrigin(page, PORTAL_ORIGIN);
  let done = await consume(origin);
  if (done.status !== 303) {
    env.browserSsoFailures.push(`${user.label}: Origin=${origin} -> HTTP ${done.status} code=${done.json?.error ?? "-"}`);
    // 仅为继续检查后续链路改发主站 Origin；上面的失败会让专门用例保持红色。
    done = await consume(PORTAL_ORIGIN);
  }
  expectStatus(done, 303, `${user.label} consume ticket`);
  return done.headers.location;
}

async function provision(env, user) {
  await portalLogin(env, user);
  const created = expectStatus(await portalWrite(user, "/api/cloud/tenant", {}), 200, `${user.label} provision`);
  assert.equal(created.json.created, true);
  assert.equal(created.json.tenant.state, "active");
  user.slug = created.json.tenant.slug;
  user.host = `${user.slug}.${BASE}`;
  user.origin = `https://${user.host}`;
  assert.equal(created.json.tenant.url, user.origin);
}

async function pairMuse(env, user) {
  const machine = (target, json) =>
    send(env.port, {
      host: user.host,
      method: "POST",
      path: target,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(json),
    });
  const started = expectStatus(
    await machine("/_cloud/pair/start", { kind: "agent", platform: "muse", node_id: "muse", role: "leader" }),
    201,
    `${user.label} pair start`
  );
  assert.equal(started.json.verification_url, `${user.origin}/_cloud/pair`);
  const creds = { pair_id: started.json.pair_id, machine_secret: started.json.machine_secret };
  expectStatus(await machine("/_cloud/pair/exchange", creds), 202, `${user.label} exchange before confirm`);
  expectStatus(
    await ownerRequest(user, "/_cloud/pair/confirm", {
      method: "POST",
      json: { pair_id: creds.pair_id, user_code: started.json.user_code, action: "approve" },
    }),
    200,
    `${user.label} owner confirm`
  );
  await sleep(Number(started.json.poll_interval_sec || 2) * 1000 + 100);
  const exchanged = expectStatus(await machine("/_cloud/pair/exchange", creds), 200, `${user.label} exchange`);
  assert.equal(exchanged.json.hub_url, user.origin);
  assert.equal(exchanged.json.agent_id, "muse");
  assert.equal(exchanged.json.agent_role, "leader");
  assert.ok(exchanged.json.token, `${user.label}: exchange returned no credential`);
  user.museToken = exchanged.json.token;
}

async function authorizeWriter(env, user) {
  const resource = `${user.origin}/api/v1/mcp/agents/writer`;
  const registered = await send(env.port, {
    host: user.host,
    method: "POST",
    path: "/oauth/register",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Journey MCP Client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
    }),
  });
  expectStatus(registered, 201, `${user.label} client registration`);
  const clientId = registered.json.client_id;
  const verifier = crypto.randomBytes(32).toString("base64url");
  const authorizePath = `/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
    state: `state-${user.label}`,
  })}`;

  // 未登录发起授权：应经租户 SSO 续办回到同一授权请求。
  const bounce = expectStatus(await user.browser.request(user.host, authorizePath), 302, `${user.label} anonymous authorize`);
  assert.ok(bounce.headers.location.startsWith("/_cloud/login?continuation_id="), `${user.label}: no continuation`);
  const resumed = await sso(env, user, bounce.headers.location);
  assert.ok(resumed.startsWith("/oauth/authorize?"), `${user.label}: continuation returned to ${resumed.split("?")[0]}`);

  const consent = expectStatus(await user.browser.request(user.host, resumed), 200, `${user.label} consent page`);
  const fields = {};
  for (const m of consent.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    fields[m[1]] = m[2].replaceAll("&amp;", "&");
  }
  assert.equal(fields.target, "agent:writer", `${user.label}: consent page is not locked to writer`);
  const approved = await user.browser.request(user.host, "/oauth/authorize", {
    method: "POST",
    form: { ...fields, decision: "approve" },
    headers: { origin: formOrigin(consent, user.origin), "sec-fetch-site": "same-origin" },
  });
  expectStatus(approved, 302, `${user.label} approve`);
  const callback = new URL(approved.headers.location);
  assert.equal(callback.origin + callback.pathname, REDIRECT_URI);
  assert.equal(callback.searchParams.get("state"), `state-${user.label}`);
  const code = callback.searchParams.get("code");
  assert.ok(code, `${user.label}: no authorization code (error=${callback.searchParams.get("error")})`);

  const token = await send(env.port, {
    host: user.host,
    method: "POST",
    path: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  expectStatus(token, 200, `${user.label} token exchange`);
  user.writerToken = token.json.access_token;
}

async function mcpCall(env, user, name, args = {}) {
  const res = await bearer(env, user.host, user.writerToken, "/api/v1/mcp/agents/writer", {
    method: "POST",
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expectStatus(res, 200, `${user.label} ${name}`);
  assert.ok(!res.json.error && !res.json.result?.isError, `${user.label} ${name}: ${res.json.error?.message ?? res.json.result?.content?.[0]?.text}`);
  return res.json.result;
}

async function firstOrder(env, user) {
  const muse = (target, opts) => bearer(env, user.host, user.museToken, target, opts);
  const uploaded = expectStatus(
    await muse("/api/v1/files", { method: "POST", json: { name: "brief.txt", content: user.secretText } }),
    201,
    `${user.label} upload`
  );
  user.fileId = uploaded.json.file.id;
  const dispatched = expectStatus(
    await muse("/api/v1/tasks", {
      method: "POST",
      json: {
        to: "writer",
        title: "首单",
        input_text: `首单正文 ${user.label}`,
        context_id: CONTEXT_ID,
        attachments: [{ uri: `hub://files/${user.fileId}` }],
      },
    }),
    201,
    `${user.label} dispatch`
  );
  assert.equal(dispatched.json.tasks.length, 1);
  user.taskId = dispatched.json.tasks[0].id;

  const pending = expectStatus(await ownerRequest(user, `/api/v1/tasks/${user.taskId}`), 200, `${user.label} pending view`);
  assert.equal(pending.json.task.state, "submitted", `${user.label}: unclaimed task must not look done`);

  const inbox = await mcpCall(env, user, "a2a_poll_inbox");
  assert.ok(JSON.stringify(inbox).includes(user.taskId), `${user.label}: inbox lacks first task`);
  const claimed = await mcpCall(env, user, "a2a_claim_task", { task_id: user.taskId });
  const claimToken =
    claimed.structuredContent?.task?.claim_token ??
    claimed.structuredContent?.claim_token ??
    JSON.stringify(claimed).match(/claim_token\\?":\s*\\?"([^"\\]+)/)?.[1];
  const file = await mcpCall(env, user, "a2a_read_file", { file_id: user.fileId });
  assert.ok(JSON.stringify(file).includes(user.secretText), `${user.label}: writer cannot read own attachment`);
  await mcpCall(env, user, "a2a_submit_receipt", {
    task_id: user.taskId,
    status: "completed",
    ...(claimToken ? { claim_token: claimToken } : {}),
    summary: `回执 ${user.label}`,
    text: `交付内容 ${user.label}`,
  });
  await assertReceipt(env, user);
}

async function assertReceipt(env, user) {
  for (const [who, res] of [
    ["owner", await ownerRequest(user, `/api/v1/tasks/${user.taskId}`)],
    ["muse", await bearer(env, user.host, user.museToken, `/api/v1/tasks/${user.taskId}`)],
  ]) {
    expectStatus(res, 200, `${user.label} ${who} receipt view`);
    assert.equal(res.json.task.state, "completed");
    assert.ok(res.text.includes(`交付内容 ${user.label}`), `${user.label} ${who}: receipt text missing`);
  }
}

test("#75 两户合成旅程", { timeout: 120_000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah75-journey-"));
  const savedFetch = globalThis.fetch;
  const savedHome = process.env.AH_HOME;
  process.env.AH_HOME = path.join(dataDir, "unused-home");
  let externalCalls = 0;
  globalThis.fetch = async () => {
    externalCalls += 1;
    throw new Error("external fetch is forbidden in this test");
  };

  const env = { clock: { offset: 0 }, mail: new Map(), browserSsoFailures: [] };
  const serverErrors = [];
  const logger = { log() {}, info() {}, debug() {}, warn() {}, error: (m) => serverErrors.push(String(m)) };
  let cloud;
  t.after(async () => {
    await cloud?.close();
    globalThis.fetch = savedFetch;
    if (savedHome === undefined) delete process.env.AH_HOME;
    else process.env.AH_HOME = savedHome;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  cloud = await createCloudServer({
    signupEnabled: true,
    env: {},
    dataDir,
    portalHost: PORTAL,
    tenantBaseDomain: BASE,
    protocol: "https",
    now: () => Date.now() + env.clock.offset,
    logger,
    sendEmail: async ({ email, otp }) => {
      env.mail.set(email, otp);
    },
  });
  env.port = (await cloud.listen("127.0.0.1:0")).port;
  assert.equal(cloud.pool.constructor.name, "TenantPool", "real tenant pool must be in use");

  const [a, b] = ["甲", "乙"].map((label, i) => ({
    label,
    email: `journey-${i}@example.test`,
    secretText: `attachment-only-for-user-${i}-${crypto.randomUUID()}`,
    browser: new Browser(env.port),
  }));

  // 后一步依赖前一步；任一步失败即停止，避免级联噪声。
  let broken = false;
  const step = async (name, fn) => {
    await t.test(name, { skip: false }, async () => {
      assert.ok(!broken, "blocked by an earlier failed step");
      try {
        await fn();
      } catch (err) {
        broken = true;
        throw err;
      }
    });
  };

  await step("未登录与未知 Host 反例", async () => {
    expectStatus(await a.browser.request(PORTAL, "/api/cloud/me"), 401, "anonymous me");
    expectStatus(await portalWrite(a, "/api/cloud/tenant", {}), 401, "anonymous provision");
    expectStatus(await a.browser.request("evil.example", "/"), 404, "unknown host");
  });

  await step("两户邮箱登录并开通独立中台，租户 SSO", async () => {
    for (const user of [a, b]) {
      await provision(env, user);
      expectStatus(await ownerRequest(user, "/api/v1/tasks"), 401, `${user.label} pre-SSO api`);
      assert.equal(await sso(env, user), "/");
      expectStatus(await user.browser.request(user.host, "/"), 200, `${user.label} console`);
      const list = expectStatus(await ownerRequest(user, "/api/v1/tasks"), 200, `${user.label} empty list`);
      assert.equal(list.json.tasks.length, 0);
    }
    assert.notEqual(a.slug, b.slug);
    const again = await portalWrite(a, "/api/cloud/tenant", {});
    expectStatus(again, 200, "repeat provision");
    assert.equal(again.json.created, false);
    assert.equal(again.json.tenant.slug, a.slug);
    const stolen = await portalWrite(b, "/api/cloud/sso", { tenant_slug: a.slug, nonce: "n".repeat(32) });
    expectStatus(stolen, 403, "乙 issuing ticket for 甲");
  });

  await step("专属 MCP 路径与 OAuth 元数据按户返回", async () => {
    for (const user of [a, b]) {
      const resource = `${user.origin}/api/v1/mcp/agents/writer`;
      const metaPath = "/.well-known/oauth-protected-resource/api/v1/mcp/agents/writer";
      const unauth = await send(env.port, {
        host: user.host,
        method: "POST",
        path: "/api/v1/mcp/agents/writer",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expectStatus(unauth, 401, `${user.label} anonymous mcp`);
      assert.ok(
        String(unauth.headers["www-authenticate"]).includes(`resource_metadata="${user.origin}${metaPath}"`),
        `${user.label}: WWW-Authenticate does not point at own dedicated metadata`
      );
      const prm = expectStatus(await user.browser.request(user.host, metaPath), 200, `${user.label} PRM`);
      assert.equal(prm.json.resource, resource);
      assert.deepEqual(prm.json.authorization_servers, [user.origin]);
      const as = expectStatus(
        await user.browser.request(user.host, "/.well-known/oauth-authorization-server/api/v1/mcp/agents/writer"),
        200,
        `${user.label} AS metadata`
      );
      assert.equal(as.json.issuer, user.origin);
      for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
        assert.ok(as.json[key].startsWith(`${user.origin}/oauth/`), `${user.label}: ${key} off-tenant`);
      }
    }
  });

  await step("两户同名助手：Muse 配对与 writer", async () => {
    for (const user of [a, b]) {
      await pairMuse(env, user);
      const writer = await ownerRequest(user, "/api/v1/agents", {
        method: "POST",
        json: { id: "writer", name: "writer", platform: "generic", role: "worker" },
      });
      expectStatus(writer, 201, `${user.label} create writer`);
      assert.equal(writer.json.agent.id, "writer");
      assert.ok(!writer.json.token, "MCP agent must not receive a static token");
      assert.ok(writer.text.includes(`${user.origin}/api/v1/mcp/agents/writer`), `${user.label}: onboarding lacks own MCP URL`);
    }
  });

  await step("退出后经 OAuth 续办授权 writer", async () => {
    for (const user of [a, b]) {
      expectStatus(await ownerRequest(user, "/api/v1/auth/logout", { method: "POST", json: {} }), 200, `${user.label} logout`);
      expectStatus(await ownerRequest(user, "/api/v1/tasks"), 401, `${user.label} after logout`);
      await authorizeWriter(env, user);
    }
  });

  await step("首单：派发、收件、认领、完成、查看回执", async () => {
    for (const user of [a, b]) await firstOrder(env, user);
  });

  await step("同名数据与凭据按户隔离", async () => {
    for (const [mine, other] of [
      [a, b],
      [b, a],
    ]) {
      const list = expectStatus(await ownerRequest(mine, `/api/v1/tasks?context_id=${CONTEXT_ID}`), 200, "context list");
      assert.deepEqual(list.json.tasks.map((x) => x.id), [mine.taskId]);
      assert.ok(!list.text.includes(`交付内容 ${other.label}`) && !list.text.includes(`首单正文 ${other.label}`));
      expectStatus(await ownerRequest(mine, `/api/v1/tasks/${other.taskId}`), 404, "other tenant task id");
      expectStatus(await bearer(env, mine.host, mine.museToken, `/api/v1/files/${other.fileId}`), 404, "other tenant file id");
      expectStatus(await bearer(env, other.host, mine.museToken, "/api/v1/tasks"), 401, "cross-tenant muse credential");
      const oauth = await bearer(env, other.host, mine.writerToken, "/api/v1/mcp/agents/writer", {
        method: "POST",
        json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expectStatus(oauth, 401, "cross-tenant OAuth credential");
      const cookie = [...mine.browser.jar(mine.host)].map(([k, v]) => `${k}=${v}`).join("; ");
      expectStatus(await send(env.port, { host: other.host, path: "/api/v1/tasks", headers: { cookie } }), 401, "cross-tenant cookie");
    }
  });

  await step("租户与主站退出后重新登录，记录仍在", async () => {
    const oldCookie = [...a.browser.jar(a.host)].map(([k, v]) => `${k}=${v}`).join("; ");
    expectStatus(await ownerRequest(a, "/api/v1/auth/logout", { method: "POST", json: {} }), 200, "甲 tenant logout");
    expectStatus(await send(env.port, { host: a.host, path: "/api/v1/tasks", headers: { cookie: oldCookie } }), 401, "replayed cookie");
    expectStatus(await ownerRequest(b, `/api/v1/tasks/${b.taskId}`), 200, "乙 unaffected");

    expectStatus(await portalWrite(a, "/api/cloud/logout", {}), 200, "甲 portal logout");
    expectStatus(await a.browser.request(PORTAL, "/api/cloud/me"), 401, "甲 me after logout");
    expectStatus(await bearer(env, a.host, a.museToken, `/api/v1/tasks/${a.taskId}`), 200, "machine survives web logout");

    a.browser = new Browser(env.port);
    await portalLogin(env, a);
    const me = expectStatus(await a.browser.request(PORTAL, "/api/cloud/me"), 200, "甲 me after relogin");
    assert.equal(me.json.tenant.slug, a.slug);
    await sso(env, a);
    await assertReceipt(env, a);
    await mcpCall(env, a, "a2a_poll_inbox");
  });

  await t.test("浏览器按页面 Referrer-Policy 提交 SSO 表单应核销成功", () => {
    assert.ok(env.mail.size > 0);
    assert.deepEqual(env.browserSsoFailures, []);
  });

  await t.test("无外联、无服务端错误", () => {
    assert.equal(externalCalls, 0, "unexpected external fetch");
    assert.equal(serverErrors.length, 0, `server logged ${serverErrors.length} errors`);
  });
});
