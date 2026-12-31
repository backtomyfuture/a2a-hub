// 云端门户与平台控制面本地回归：
// 覆盖默认同站本地域名、Google OAuth 回调与防合并、真实浏览器 SSO（strict-origin 与严格来源校验）、
// SSO 并发原子性与会话旋转、崩溃可恢复开户、暂停注册、删除后不自动重开、会话退出与前端交互契约、
// 以及启动与周期维护清理（保留删除墓碑与审计记录）。

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createCloudServer, loadCloudConfigFromEnv } from "../server.mjs";
import { ensureDataTables, appendTombstoneRecord } from "../data-store.mjs";
import { MESSAGES, pickApiError, setLocale } from "../web/i18n.js";

const PORTAL = "hub.test";
const BASE = "hub.test";
const PORTAL_ORIGIN = `https://${PORTAL}`;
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
        res.on("error", reject);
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

class Browser {
  constructor(port) {
    this.port = port;
    this.jars = new Map();
  }

  jar(host) {
    if (!this.jars.has(host)) this.jars.set(host, new Map());
    return this.jars.get(host);
  }

  cookieHeader(host) {
    return [...this.jar(host)].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(host, target, { method = "GET", headers = {}, json, form } = {}) {
    const jar = this.jar(host);
    const h = { ...headers };
    if (jar.size) h.cookie = this.cookieHeader(host);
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

function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function openEvents(port, host, cookieHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/v1/events",
        agent: false,
        headers: { host, cookie: cookieHeader, accept: "text/event-stream" },
      },
      (res) => {
        const conn = { status: res.statusCode, closed: false, destroy: () => req.destroy() };
        const done = () => (conn.closed = true);
        res.on("end", done);
        res.on("close", done);
        res.on("error", done);
        res.resume();
        resolve(conn);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function createEnv(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah75-portal-reg-"));
  const savedHome = process.env.AH_HOME;
  process.env.AH_HOME = path.join(dataDir, "unused-home");
  const mail = new Map();
  let offset = 0;
  const serverErrors = [];
  const logger = { log() {}, info() {}, debug() {}, warn() {}, error: (...m) => serverErrors.push(m.map(String).join(" ")) };

  const env = {
    dataDir,
    mail,
    serverErrors,
    advance(ms) {
      offset += ms;
    },
    now: () => Date.now() + offset,
  };

  env.boot = async (bootOverrides = {}) => {
    await env.cloud?.close();
    env.cloud = await createCloudServer({
      env: {},
      signupEnabled: true,
      dataDir,
      portalHost: PORTAL,
      tenantBaseDomain: BASE,
      protocol: "https",
      maintenanceIntervalMs: 0,
      now: env.now,
      logger,
      sendEmail: async ({ email, otp }) => {
        mail.set(email, otp);
      },
      ...overrides,
      ...bootOverrides,
    });
    env.port = (await env.cloud.listen("127.0.0.1:0")).port;
  };

  t.after(async () => {
    await env.cloud?.close();
    if (savedHome === undefined) delete process.env.AH_HOME;
    else process.env.AH_HOME = savedHome;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await env.boot();
  return env;
}

async function otpLogin(env, browser, email) {
  env.advance(61_000);
  const s = await browser.request(PORTAL, "/api/cloud/auth/otp/send", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN },
    json: { email },
  });
  assert.equal(s.status, 200, `otp send: ${s.status} ${s.json?.error}`);
  const v = await browser.request(PORTAL, "/api/cloud/auth/otp/verify", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN },
    json: { email, otp: env.mail.get(email) },
  });
  assert.equal(v.status, 200, `otp verify: ${v.status} ${v.json?.error}`);
  return v.json.csrf_token;
}

async function provisionViaApi(browser, csrf) {
  const res = await browser.request(PORTAL, "/api/cloud/tenant", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: {},
  });
  assert.equal(res.status, 200, `provision: ${res.status} ${res.json?.error}`);
  return res.json.tenant;
}

test("默认本地域名同站配置：hub.localhost 与 *.hub.localhost", () => {
  const defaults = loadCloudConfigFromEnv({});
  assert.equal(defaults.portalHost, "hub.localhost");
  assert.equal(defaults.tenantBaseDomain, "hub.localhost");
  assert.equal(defaults.signupEnabled, false);
  assert.equal(loadCloudConfigFromEnv({ CLOUD_SIGNUP_ENABLED: "" }).signupEnabled, false);
  assert.equal(loadCloudConfigFromEnv({ CLOUD_SIGNUP_ENABLED: "1" }).signupEnabled, true);

  const customPortal = loadCloudConfigFromEnv({ CLOUD_PORTAL_HOST: "hub.example.com" });
  assert.equal(customPortal.portalHost, "hub.example.com");
  assert.equal(customPortal.tenantBaseDomain, "hub.example.com");

  const customBoth = loadCloudConfigFromEnv({
    CLOUD_PORTAL_HOST: "hub.example.com",
    CLOUD_TENANT_BASE_DOMAIN: "u.example.com",
  });
  assert.equal(customBoth.portalHost, "hub.example.com");
  assert.equal(customBoth.tenantBaseDomain, "u.example.com");
});

test("Google OAuth 回调：固定主站、防未验证/防同邮箱静默合并、暂停注册已有 Google 用户可登", async (t) => {
  const savedFetch = globalThis.fetch;
  let mockGoogleUser = { sub: "g-1", email: "g1@example.test", email_verified: true, name: "G1" };
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("oauth2.googleapis.com/token")) {
      return new Response(
        JSON.stringify({
          access_token: "mock-google-at",
          id_token: fakeJwt({
            iss: "https://accounts.google.com",
            aud: "google-cid",
            exp: Math.floor(Date.now() / 1000) + 3600,
            ...mockGoogleUser,
          }),
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid email profile",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (s.includes("googleapis.com")) {
      return new Response(JSON.stringify(mockGoogleUser), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${s}`);
  };
  t.after(() => {
    globalThis.fetch = savedFetch;
  });

  const env = await createEnv(t, {
    googleClientId: "google-cid",
    googleClientSecret: "google-csec",
  });

  const b1 = new Browser(env.port);

  // 非白名单 Better Auth 端点被封堵
  const blockedSignOut = await b1.request(PORTAL, "/api/auth/sign-out", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN },
    json: {},
  });
  assert.equal(blockedSignOut.status, 404);
  const blockedOtp = await b1.request(PORTAL, "/api/auth/sign-in/email-otp", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN },
    json: { email: "a@example.test", otp: "123456" },
  });
  assert.equal(blockedOtp.status, 404);
  assert.equal(blockedOtp.json.error, "use_cloud_otp_endpoint");

  // 非法回调路径被拒
  for (const badField of [
    { callbackURL: "https://evil.example/steal" },
    { errorCallbackURL: "//evil.example/err" },
    { newUserCallbackURL: "https://evil.example/new" },
  ]) {
    const bad = await b1.request(PORTAL, "/api/auth/sign-in/social", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN },
      json: { provider: "google", ...badField },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "invalid_callback_url");
  }

  async function runGoogleCallback(browser, googleProfile, callbackURL = "/") {
    mockGoogleUser = googleProfile;
    const start = await browser.request(PORTAL, "/api/auth/sign-in/social", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN },
      json: { provider: "google", callbackURL },
    });
    assert.equal(start.status, 200);
    assert.equal(start.headers["referrer-policy"], "no-referrer");
    const authUrl = new URL(start.json.url);
    assert.equal(authUrl.searchParams.get("redirect_uri"), `${PORTAL_ORIGIN}/api/auth/callback/google`);
    const state = authUrl.searchParams.get("state");
    assert.ok(state);
    return browser.request(PORTAL, `/api/auth/callback/google?code=mock-code&state=${encodeURIComponent(state)}`);
  }

  // 1. 已验证 Google 新用户登录 + 自动记录 reauth + 开通租户
  const okCb = await runGoogleCallback(b1, { sub: "g-1", email: "g1@example.test", email_verified: true, name: "G1" });
  assert.equal(okCb.status, 302);
  assert.equal(okCb.headers.location, "/");
  assert.equal(okCb.headers["referrer-policy"], "no-referrer");
  const me1 = await b1.request(PORTAL, "/api/cloud/me");
  assert.equal(me1.status, 200);
  assert.equal(me1.json.user.email, "g1@example.test");
  assert.equal(me1.json.reauthenticated, true);
  const tenant1 = await provisionViaApi(b1, me1.json.csrf_token);
  assert.equal(tenant1.state, "active");

  // Google-only 用户过了近期验证窗口后，可用同一 Google 身份重新验证并继续敏感操作。
  env.advance(6 * 60_000);
  const beforeReauth = await b1.request(PORTAL, "/api/cloud/me");
  assert.equal(beforeReauth.json.reauthenticated, false);
  const blockedExport = await b1.request(PORTAL, "/api/cloud/exports", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": beforeReauth.json.csrf_token },
    json: {},
  });
  assert.equal(blockedExport.status, 403);
  assert.equal(blockedExport.json.error, "reauth_required");
  const reauthCb = await runGoogleCallback(b1, { sub: "g-1", email: "g1@example.test", email_verified: true, name: "G1" });
  assert.equal(reauthCb.status, 302);
  const afterReauth = await b1.request(PORTAL, "/api/cloud/me");
  assert.equal(afterReauth.json.reauthenticated, true);
  assert.equal(afterReauth.json.tenant.id, tenant1.id);

  // 2. 未验证邮箱的 Google 用户禁止建号
  const bUnverified = new Browser(env.port);
  const unvCb = await runGoogleCallback(bUnverified, {
    sub: "g-unv",
    email: "unv@example.test",
    email_verified: false,
    name: "Unv",
  });
  assert.equal(unvCb.status, 302);
  assert.match(unvCb.headers.location, /\/api\/auth\/error/);
  assert.equal((await bUnverified.request(PORTAL, "/api/cloud/me")).status, 401);

  // 3. 与既有邮箱 OTP 同邮箱的 Google 账号禁止静默合并
  const bOtp = new Browser(env.port);
  await otpLogin(env, bOtp, "same-email@example.test");
  const bMerge = new Browser(env.port);
  const mergeCb = await runGoogleCallback(bMerge, {
    sub: "g-merge",
    email: "same-email@example.test",
    email_verified: true,
    name: "Merge",
  });
  assert.equal(mergeCb.status, 302);
  assert.match(mergeCb.headers.location, /account_not_linked/);
  assert.equal((await bMerge.request(PORTAL, "/api/cloud/me")).status, 401);

  // 4. 暂停注册后：新 Google 用户被拒，已有 Google 用户仍可登录且访问既有中台
  await env.boot({ signupEnabled: false });
  const bNewPaused = new Browser(env.port);
  const newPausedCb = await runGoogleCallback(bNewPaused, {
    sub: "g-new-paused",
    email: "new-paused@example.test",
    email_verified: true,
    name: "PausedNew",
  });
  assert.equal(newPausedCb.status, 302);
  assert.match(newPausedCb.headers.location, /\/api\/auth\/error/);
  assert.equal((await bNewPaused.request(PORTAL, "/api/cloud/me")).status, 401);

  const bExistingGoogle = new Browser(env.port);
  const existingCb = await runGoogleCallback(bExistingGoogle, {
    sub: "g-1",
    email: "g1@example.test",
    email_verified: true,
    name: "G1",
  });
  assert.equal(existingCb.status, 302);
  assert.equal(existingCb.headers.location, "/");
  const meAgain = await bExistingGoogle.request(PORTAL, "/api/cloud/me");
  assert.equal(meAgain.status, 200);
  assert.equal(meAgain.json.tenant.slug, tenant1.slug);
});

test("门户 Referrer-Policy 分级、严格来源校验、SSO 并发原子性、续办防劫持与会话旋转", async (t) => {
  const env = await createEnv(t);
  const b = new Browser(env.port);
  const csrf = await otpLogin(env, b, "sso-owner@example.test");
  const tenant = await provisionViaApi(b, csrf);
  const tenantHost = `${tenant.slug}.${BASE}`;
  const tenantOrigin = `https://${tenantHost}`;

  // 1. 门户 HTML 为 strict-origin，脚本/样式/敏感 API 保持 no-referrer
  const htmlRes = await b.request(PORTAL, "/");
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers["referrer-policy"], "strict-origin");
  assert.equal(htmlRes.headers["cache-control"], "no-store");
  assert.equal(htmlRes.headers["x-frame-options"], "DENY");

  for (const [host, target] of [
    [PORTAL, "/app.js"],
    [PORTAL, "/styles.css"],
    [PORTAL, "/api/cloud/me"],
    [tenantHost, "/_cloud/login"],
  ]) {
    const r = await b.request(host, target);
    assert.equal(r.headers["referrer-policy"], "no-referrer", `${host}${target} must keep no-referrer`);
  }

  // 2. 任意 next 参数被拒
  for (const badPath of [
    "/_cloud/login?next=https://evil.example",
    "/_cloud/login?next=/api/v1/tasks",
    "/_cloud/login?redirect=/",
  ]) {
    const bad = await b.request(tenantHost, badPath);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "invalid_redirect_param");
  }

  // 3. 签发单次票据后校验各种非法 Origin / 跨站 / 无 Origin / HTTP 降级 / 租户自身 Origin 均 403 且不消耗票据
  const start = await b.request(tenantHost, "/_cloud/login");
  assert.equal(start.status, 302);
  const portalUrl = new URL(start.headers.location);
  const issued = await b.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: {
      tenant_slug: portalUrl.searchParams.get("sso_tenant"),
      nonce: portalUrl.searchParams.get("sso_nonce"),
    },
  });
  assert.equal(issued.status, 200);
  const ticket = issued.json.ticket;

  const badOrigins = [
    { label: "missing Origin", headers: { "sec-fetch-site": "same-site" }, code: "missing_origin" },
    { label: "Origin: null", headers: { origin: "null", "sec-fetch-site": "same-site" }, code: "origin_mismatch" },
    { label: "cross-site", headers: { origin: PORTAL_ORIGIN, "sec-fetch-site": "cross-site" }, code: "cross_site_forbidden" },
    { label: "HTTP downgrade", headers: { origin: `http://${PORTAL}`, "sec-fetch-site": "same-site" }, code: "origin_mismatch" },
    { label: "tenant origin", headers: { origin: tenantOrigin, "sec-fetch-site": "same-origin" }, code: "origin_mismatch" },
    { label: "evil origin", headers: { origin: "https://evil.test", "sec-fetch-site": "same-site" }, code: "origin_mismatch" },
  ];
  for (const item of badOrigins) {
    const denied = await b.request(tenantHost, "/_cloud/sso/consume", {
      method: "POST",
      headers: item.headers,
      form: { ticket },
    });
    assert.equal(denied.status, 403, `${item.label} should be 403`);
    assert.equal(denied.json.error, item.code, `${item.label} code`);
  }

  // 4. 并发 8 路核销同一张有效票据：恰有 1 路成功 303，其余 7 路 403 sso_ticket_reused
  const nonceCookie = b.cookieHeader(tenantHost);
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      send(env.port, {
        host: tenantHost,
        method: "POST",
        path: "/_cloud/sso/consume",
        headers: {
          cookie: nonceCookie,
          origin: PORTAL_ORIGIN,
          "sec-fetch-site": "same-site",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ ticket }).toString(),
      })
    )
  );
  const okOnes = results.filter((r) => r.status === 303);
  const reusedOnes = results.filter((r) => r.status === 403 && r.json?.error === "sso_ticket_reused");
  assert.equal(okOnes.length, 1, "exactly one concurrent consume succeeds");
  assert.equal(reusedOnes.length, 7, "other concurrent consumes rejected as reused");
  assert.equal(okOnes[0].headers.location, "/");

  // 把胜出的租户会话写入浏览器，开 SSE，再二次 SSO 旋转会话，验证旧会话失效且旧 SSE 断开
  for (const line of okOnes[0].headers["set-cookie"] || []) {
    const pair = line.split(";")[0];
    const i = pair.indexOf("=");
    const name = pair.slice(0, i);
    const val = pair.slice(i + 1);
    if (!val || /max-age=0/i.test(line)) b.jar(tenantHost).delete(name);
    else b.jar(tenantHost).set(name, val);
  }
  const oldSessionCookie = b.cookieHeader(tenantHost);
  const oldSse = await openEvents(env.port, tenantHost, oldSessionCookie);
  t.after(() => oldSse.destroy());
  assert.equal(oldSse.status, 200);

  const start2 = await b.request(tenantHost, "/_cloud/login");
  const url2 = new URL(start2.headers.location);
  const issued2 = await b.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: { tenant_slug: url2.searchParams.get("sso_tenant"), nonce: url2.searchParams.get("sso_nonce") },
  });
  const consumed2 = await b.request(tenantHost, "/_cloud/sso/consume", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "sec-fetch-site": "same-site" },
    form: { ticket: issued2.json.ticket },
  });
  assert.equal(consumed2.status, 303);
  for (let i = 0; i < 30 && !oldSse.closed; i++) await sleep(50);
  assert.equal(oldSse.closed, true, "old SSE must close on session rotation");
  const oldReplay = await send(env.port, {
    host: tenantHost,
    path: "/api/v1/tasks",
    headers: { cookie: oldSessionCookie },
  });
  assert.equal(oldReplay.status, 401, "rotated old session cookie must be rejected");
  assert.equal((await b.request(tenantHost, "/api/v1/tasks")).status, 200, "new rotated session works");

  // 5. 未绑定 continuation 不可绕过 /_cloud/login 直接换票；已绑定 continuation 不可被第二浏览器劫持
  const rawCont = env.cloud.ssoService.createContinuation({
    tenantId: tenant.id,
    rawTargetPath: "/_cloud/pair?code=ABCD-EFGH",
  });
  assert.equal(rawCont.ok, true);
  const bypassIssue = await b.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: { tenant_slug: tenant.slug, nonce: "z".repeat(32), continuation_id: rawCont.id },
  });
  assert.equal(bypassIssue.status, 403);
  assert.equal(bypassIssue.json.error, "sso_nonce_mismatch");

  const bind1 = await b.request(tenantHost, `/_cloud/login?continuation_id=${encodeURIComponent(rawCont.id)}`);
  assert.equal(bind1.status, 302);
  const hijackBrowser = new Browser(env.port);
  const bind2 = await hijackBrowser.request(tenantHost, `/_cloud/login?continuation_id=${encodeURIComponent(rawCont.id)}`);
  assert.equal(bind2.status, 400);
  assert.equal(bind2.json.error, "invalid_continuation");

  // 6. 票据过期 60s 后拒绝
  const startExp = await b.request(tenantHost, "/_cloud/login");
  const urlExp = new URL(startExp.headers.location);
  const issuedExp = await b.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: { tenant_slug: urlExp.searchParams.get("sso_tenant"), nonce: urlExp.searchParams.get("sso_nonce") },
  });
  env.advance(65_000);
  const expRes = await b.request(tenantHost, "/_cloud/sso/consume", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "sec-fetch-site": "same-site" },
    form: { ticket: issuedExp.json.ticket },
  });
  assert.equal(expRes.status, 403);
  assert.equal(expRes.json.error, "sso_ticket_expired");
});

test("开户中断全阶段恢复、存储损坏拒重建空库、满额等待不占名额", async (t) => {
  const stages = ["before_init_db", "after_secret", "after_db", "before_rename", "after_rename"];
  for (const stage of stages) {
    let tripped = false;
    const env = await createEnv(t, {
      onProvisionStage(name) {
        if (name === stage && !tripped) {
          tripped = true;
          const err = new Error(`injected crash at ${stage}`);
          err.status = 500;
          err.code = "injected_crash";
          throw err;
        }
      },
    });
    const b = new Browser(env.port);
    const csrf = await otpLogin(env, b, `crash-${stage}@example.test`);
    const first = await b.request(PORTAL, "/api/cloud/tenant", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
      json: {},
    });
    assert.equal(first.status, 500, `stage ${stage} first attempt fails`);

    const resumed = await b.request(PORTAL, "/api/cloud/tenant", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
      json: {},
    });
    assert.equal(resumed.status, 200, `stage ${stage} resume succeeds`);
    assert.equal(resumed.json.tenant.state, "active");
    assert.equal(Number(env.cloud.db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n), 1);
  }

  // 容量满时返回 503 + Retry-After 不占名额；已开户用户丢失 hub.db 时 fail-closed 不重建空库
  const envCap = await createEnv(t, { maxTenants: 1, maxHot: 2 });
  const b1 = new Browser(envCap.port);
  const csrf1 = await otpLogin(envCap, b1, "cap-1@example.test");
  const t1 = await provisionViaApi(b1, csrf1);

  const b2 = new Browser(envCap.port);
  const csrf2 = await otpLogin(envCap, b2, "cap-2@example.test");
  const full = await b2.request(PORTAL, "/api/cloud/tenant", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf2 },
    json: {},
  });
  assert.equal(full.status, 503);
  assert.equal(full.json.error, "capacity_full");
  assert.ok(Number(full.headers["retry-after"]) > 0);
  assert.equal(Number(envCap.cloud.db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n), 1);

  // 破坏 t1 的 hub.db 后再次调用开户接口或访问租户均 fail-closed，且不会重建 hub.db
  const t1Dir = envCap.cloud.tenantRegistry.configDirFor(envCap.cloud.tenantRegistry.getTenantBySlug(t1.slug));
  const dbFile = path.join(t1Dir, "hub.db");
  fs.rmSync(dbFile);
  const corrupted = await b1.request(PORTAL, "/api/cloud/tenant", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf1 },
    json: {},
  });
  assert.equal(corrupted.status, 503);
  assert.equal(corrupted.json.error, "tenant_storage_corrupted");
  assert.equal(fs.existsSync(dbFile), false, "must never recreate empty hub.db for active tenant");
});

test("主动删除中台后 /me 标记 has_deleted_tenant=true 且不再自动开户，显式重新开通才建新子域", async (t) => {
  const env = await createEnv(t);
  const b = new Browser(env.port);
  const csrf = await otpLogin(env, b, "del-reprov@example.test");

  // 首次登录未删过：has_deleted_tenant=false
  const meBefore = await b.request(PORTAL, "/api/cloud/me");
  assert.equal(meBefore.status, 200);
  assert.equal(meBefore.json.tenant, null);
  assert.equal(meBefore.json.has_deleted_tenant, false);

  const firstTenant = await provisionViaApi(b, csrf);
  const del = await b.request(PORTAL, "/api/cloud/delete", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
    json: { confirm: true, confirm_slug: firstTenant.slug },
  });
  assert.equal(del.status, 202);

  for (let i = 0; i < 100; i++) {
    const row = env.cloud.db.prepare("SELECT status FROM deletion_jobs WHERE tenant_id = ?").get(firstTenant.id);
    if (row?.status === "completed") break;
    await sleep(50);
  }

  // 删除完成后同会话查询 /me：tenant=null 且 has_deleted_tenant=true
  const meAfterDel = await b.request(PORTAL, "/api/cloud/me");
  assert.equal(meAfterDel.status, 200);
  assert.equal(meAfterDel.json.tenant, null);
  assert.equal(meAfterDel.json.has_deleted_tenant, true);

  // 退出再重新登录后查询 /me：仍保持 tenant=null 且 has_deleted_tenant=true（前端不会自动开户）
  const b2 = new Browser(env.port);
  const csrf2 = await otpLogin(env, b2, "del-reprov@example.test");
  const meRelogin = await b2.request(PORTAL, "/api/cloud/me");
  assert.equal(meRelogin.status, 200);
  assert.equal(meRelogin.json.tenant, null);
  assert.equal(meRelogin.json.has_deleted_tenant, true);

  // 明确点重新开通（POST /api/cloud/tenant）后分配全新 slug，旧 slug 永不复用
  const secondTenant = await provisionViaApi(b2, csrf2);
  assert.equal(secondTenant.state, "active");
  assert.notEqual(secondTenant.slug, firstTenant.slug);
  const meReprovisioned = await b2.request(PORTAL, "/api/cloud/me");
  assert.equal(meReprovisioned.json.tenant.slug, secondTenant.slug);
  assert.equal(meReprovisioned.json.has_deleted_tenant, false);
  assert.equal(env.serverErrors.length, 0);
});

test("会话退出：主站登出废库内会话并作废未用 SSO 票据，租户单会话登出仅断对应 SSE 不影响第二会话", async (t) => {
  const env = await createEnv(t);
  const b1 = new Browser(env.port);
  const csrf1 = await otpLogin(env, b1, "logout-user@example.test");
  const tenant = await provisionViaApi(b1, csrf1);
  const tenantHost = `${tenant.slug}.${BASE}`;
  const tenantOrigin = `https://${tenantHost}`;

  async function doSso(browser, portalBrowser, csrf) {
    const start = await browser.request(tenantHost, "/_cloud/login");
    const u = new URL(start.headers.location);
    const issued = await portalBrowser.request(PORTAL, "/api/cloud/sso", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf },
      json: { tenant_slug: u.searchParams.get("sso_tenant"), nonce: u.searchParams.get("sso_nonce") },
    });
    assert.equal(issued.status, 200);
    const done = await browser.request(tenantHost, "/_cloud/sso/consume", {
      method: "POST",
      headers: { origin: PORTAL_ORIGIN, "sec-fetch-site": "same-site" },
      form: { ticket: issued.json.ticket },
    });
    assert.equal(done.status, 303);
  }

  const b2 = new Browser(env.port);
  await doSso(b1, b1, csrf1);
  await doSso(b2, b1, csrf1);

  const sse1 = await openEvents(env.port, tenantHost, b1.cookieHeader(tenantHost));
  const sse2 = await openEvents(env.port, tenantHost, b2.cookieHeader(tenantHost));
  t.after(() => {
    sse1.destroy();
    sse2.destroy();
  });
  assert.equal(sse1.status, 200);
  assert.equal(sse2.status, 200);

  // 缺 CSRF 的租户登出被拒
  const badTenantLogout = await b1.request(tenantHost, "/_cloud/logout", {
    method: "POST",
    headers: { origin: tenantOrigin },
    json: {},
  });
  assert.equal(badTenantLogout.status, 403);

  // b1 单会话登出：仅断 sse1，b2 会话与 sse2 不受影响
  const okTenantLogout = await b1.request(tenantHost, "/_cloud/logout", {
    method: "POST",
    headers: { origin: tenantOrigin, "x-ah-csrf": b1.jar(tenantHost).get("X-AH-CSRF") || "" },
    json: {},
  });
  assert.equal(okTenantLogout.status, 200);
  for (let i = 0; i < 30 && !sse1.closed; i++) await sleep(50);
  assert.equal(sse1.closed, true, "sse1 closed on b1 logout");
  assert.equal(sse2.closed, false, "sse2 stays open when b1 logs out");
  assert.equal((await b2.request(tenantHost, "/api/v1/tasks")).status, 200, "b2 session stays valid");

  // 已登出页不自动发 SSO 票据；门户会话保持有效，重新进入由用户主动点击。
  const signedOut = await b1.request(tenantHost, "/_cloud/signed-out", { headers: { accept: "text/html" } });
  assert.equal(signedOut.status, 200);
  assert.match(signedOut.headers["content-type"], /text\/html/);
  assert.match(signedOut.text, /已退出当前中台/);
  assert.match(signedOut.text, /href="\/_cloud\/login"/);
  assert.match(signedOut.text, /href="https:\/\/hub\.test\/"/);
  assert.doesNotMatch(signedOut.text, /<script|http-equiv="refresh"|\/api\/cloud\/sso/i);
  assert.equal(signedOut.headers.location, undefined);
  assert.equal((await b1.request(PORTAL, "/api/cloud/me")).status, 200, "portal session remains signed in");
  assert.notEqual((await b1.request(tenantHost, "/api/v1/auth/session")).json.authenticated, true);

  // 控制台的同域退出接口也应撤销该会话，由前端导航至已登出页。
  const consoleLogout = await b2.request(tenantHost, "/api/v1/auth/logout", {
    method: "POST",
    headers: { origin: tenantOrigin, "x-ah-csrf": b2.jar(tenantHost).get("X-AH-CSRF") || "" },
    json: {},
  });
  assert.equal(consoleLogout.status, 200);
  assert.notEqual((await b2.request(tenantHost, "/api/v1/auth/session")).json.authenticated, true);
  assert.equal((await b2.request(tenantHost, "/_cloud/signed-out")).status, 200);
  assert.equal((await b2.request(PORTAL, "/api/cloud/me")).status, 401, "第二浏览器无门户会话");

  // 签一张未消费的 SSO 票据，然后主站登出：主站旧 Cookie 失效且未消费票据被作废
  const pendingStart = await b1.request(tenantHost, "/_cloud/login");
  const pendingUrl = new URL(pendingStart.headers.location);
  const pendingIssued = await b1.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf1 },
    json: { tenant_slug: pendingUrl.searchParams.get("sso_tenant"), nonce: pendingUrl.searchParams.get("sso_nonce") },
  });
  assert.equal(pendingIssued.status, 200);

  // 缺 CSRF 的主站登出被拒
  const badPortalLogout = await b1.request(PORTAL, "/api/cloud/logout", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN },
    json: {},
  });
  assert.equal(badPortalLogout.status, 403);

  const oldPortalCookie = b1.cookieHeader(PORTAL);
  const okPortalLogout = await b1.request(PORTAL, "/api/cloud/logout", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": csrf1 },
    json: {},
  });
  assert.equal(okPortalLogout.status, 200);
  const replayPortal = await send(env.port, {
    host: PORTAL,
    path: "/api/cloud/me",
    headers: { cookie: oldPortalCookie },
  });
  assert.equal(replayPortal.status, 401, "replayed portal cookie must be rejected after logout");

  const consumeAfterLogout = await b1.request(tenantHost, "/_cloud/sso/consume", {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "sec-fetch-site": "same-site" },
    form: { ticket: pendingIssued.json.ticket },
  });
  assert.equal(consumeAfterLogout.status, 403, "unconsumed SSO ticket revoked on portal logout");
  assert.equal(env.serverErrors.length, 0);
});

test("启动与周期维护清理过期导出、过期票据/续办与过期会话，不误清在途/未过期且保留删除墓碑", async (t) => {
  const env = await createEnv(t, { maintenanceIntervalMs: 80 });
  const b = new Browser(env.port);
  const csrf = await otpLogin(env, b, "maint@example.test");
  const tenant = await provisionViaApi(b, csrf);

  ensureDataTables(env.cloud.db);
  const exportsDir = env.cloud.config.exportsDir;
  fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 });

  const ts = env.now();
  const expiredFile = path.join(exportsDir, "exp_expired_job.tar.gz");
  const activeFile = path.join(exportsDir, "exp_active_job.tar.gz");
  const orphanFile = path.join(exportsDir, "exp_orphan_leftover.tar.gz");
  fs.writeFileSync(expiredFile, "expired-archive");
  fs.writeFileSync(activeFile, "active-archive");
  fs.writeFileSync(orphanFile, "orphan-archive");

  env.cloud.db
    .prepare(
      `INSERT INTO export_jobs (id, tenant_id, owner_user_id, slug, status, artifact_path, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?)`
    )
    .run("exp_expired_job", tenant.id, "u1", tenant.slug, expiredFile, ts - 20 * 60_000, ts - 20 * 60_000, ts - 1000);
  env.cloud.db
    .prepare(
      `INSERT INTO export_jobs (id, tenant_id, owner_user_id, slug, status, artifact_path, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?)`
    )
    .run("exp_active_job", tenant.id, "u1", tenant.slug, activeFile, ts, ts, ts + 15 * 60_000);

  // 插入过期票据、过期续办、过期租户会话、过期重验，以及一条应被永久保留的删除墓碑
  env.cloud.db
    .prepare(
      `INSERT INTO cloud_sso_tickets
         (token_hash, tenant_id, owner_user_id, portal_origin, tenant_origin, nonce_hash, session_epoch, continuation_id, created_at, expires_at, consumed_at)
       VALUES ('h_exp', ?, 'u1', ?, ?, 'n', 1, NULL, ?, ?, NULL)`
    )
    .run(tenant.id, PORTAL_ORIGIN, tenant.url, ts - 120_000, ts - 1000);
  env.cloud.db
    .prepare(
      `INSERT INTO cloud_continuations (id, tenant_id, nonce_hash, kind, target_path, created_at, expires_at, consumed_at)
       VALUES ('cnt_exp', ?, 'n', 'home', '/', ?, ?, NULL)`
    )
    .run(tenant.id, ts - 120_000, ts - 1000);
  env.cloud.db
    .prepare(
      `INSERT INTO tenant_sessions
         (token_hash, session_id, tenant_id, owner_user_id, session_epoch, csrf_token, created_at, expires_at, revoked_at, last_seen_at)
       VALUES ('s_exp', 'ts_exp', ?, 'u1', 1, 'csrf', ?, ?, NULL, ?)`
    )
    .run(tenant.id, ts - 10 * 24 * 3600_000, ts - 1000, ts - 1000);
  env.cloud.db
    .prepare(
      `INSERT INTO cloud_portal_reauth (session_id, user_id, reauth_at, method, updated_at)
       VALUES ('reauth_exp', 'u1', ?, 'email_otp', ?)`
    )
    .run(ts - 10 * 60_000, ts - 10 * 60_000);
  env.cloud.db
    .prepare(
      `INSERT INTO deletion_tombstones (tenant_id, slug, owner_user_id, session_epoch, reason, deleted_at, revoked_before)
       VALUES ('tn_deleted_keep', 'u-keepdeleted', 'u-del', 2, 'user_requested', ?, ?)`
    )
    .run(ts - 40 * 24 * 3600_000, ts - 40 * 24 * 3600_000);
  appendTombstoneRecord(path.join(env.cloud.config.tenantsDir, ".tombstones"), {
    tenant_id: "tn_deleted_keep",
    slug: "u-keepdeleted",
    owner_user_id: "u-del",
    session_epoch: 2,
    deleted_at: ts - 40 * 24 * 3600_000,
    revoked_before: ts - 40 * 24 * 3600_000,
  });

  // 等待低频维护定时器触发（80ms 间隔）
  for (let i = 0; i < 40 && fs.existsSync(expiredFile); i++) {
    await sleep(30);
  }

  assert.equal(fs.existsSync(expiredFile), false, "expired export artifact purged");
  assert.equal(fs.existsSync(orphanFile), false, "orphan export artifact purged");
  assert.equal(fs.existsSync(activeFile), true, "active unexpired export artifact preserved");
  assert.equal(env.cloud.db.prepare("SELECT status FROM export_jobs WHERE id = 'exp_expired_job'").get().status, "expired");
  assert.equal(env.cloud.db.prepare("SELECT status FROM export_jobs WHERE id = 'exp_active_job'").get().status, "ready");
  assert.equal(env.cloud.db.prepare("SELECT 1 FROM cloud_sso_tickets WHERE token_hash = 'h_exp'").get(), undefined);
  assert.equal(env.cloud.db.prepare("SELECT 1 FROM cloud_continuations WHERE id = 'cnt_exp'").get(), undefined);
  assert.equal(env.cloud.db.prepare("SELECT 1 FROM tenant_sessions WHERE token_hash = 's_exp'").get(), undefined);
  assert.equal(env.cloud.db.prepare("SELECT 1 FROM cloud_portal_reauth WHERE session_id = 'reauth_exp'").get(), undefined);
  assert.ok(
    env.cloud.db.prepare("SELECT 1 FROM deletion_tombstones WHERE tenant_id = 'tn_deleted_keep'").get(),
    "deletion tombstone must be preserved"
  );

  // 关闭时停止维护定时器且不报错
  await env.cloud.close();
  assert.equal(env.serverErrors.length, 0);
});

test("租户控制台成功退出只导航到已登出页，不直接触发自动 SSO", () => {
  const app = fs.readFileSync(new URL("../../src/web/app.js", import.meta.url), "utf8");
  const logoutHandler = app.slice(app.indexOf('logoutBtn?.addEventListener("click"'), app.indexOf('window.addEventListener("keydown"'));
  assert.match(logoutHandler, /await api\.logout\(\)/);
  assert.match(logoutHandler, /window\.location\.replace\("\/_cloud\/signed-out"\)/);
  assert.doesNotMatch(logoutHandler, /redirectToHostedLogin/);
});

test("门户前端契约：pickApiError 兼容 export/server 双格式、删除用 confirm_slug、退出失败不假装成功、文案诚实无过度承诺", () => {
  // 1. pickApiError 兼容双格式和中英文
  setLocale("zh-CN");
  assert.equal(
    pickApiError({ ok: false, code: "export_not_found", error: "导出作业不存在", error_en: "Export job not found." }),
    "导出作业不存在"
  );
  assert.equal(
    pickApiError({ ok: false, error: "reauth_required", message: "需重新验证", message_en: "Reauth required" }),
    "需重新验证"
  );
  setLocale("en");
  assert.equal(
    pickApiError({ ok: false, code: "export_not_found", error: "导出作业不存在", error_en: "Export job not found." }),
    "Export job not found."
  );
  assert.equal(
    pickApiError({ ok: false, error: "reauth_required", message: "需重新验证", message_en: "Reauth required" }),
    "Reauth required"
  );
  assert.equal(pickApiError({ ok: false, error: "raw_code_only" }), MESSAGES.en.networkError);
  setLocale("zh-CN");

  // 2. app.js 源码契约核验：confirm_slug、退出失败不清空 state.user、删除后不自动开户、导出可刷新
  const appJs = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(appJs, /body:\s*\{\s*confirm:\s*true,\s*confirm_slug:\s*state\.tenant\.slug\s*\}/);
  assert.match(appJs, /btnLogout\.addEventListener\("click"[\s\S]*?const res = await apiRequest\("\/api\/cloud\/logout"[\s\S]*?if \(!res\.ok\)\s*\{[\s\S]*?return;/);
  assert.match(appJs, /!state\.hasDeletedTenant/);
  assert.match(appJs, /btnExportRefresh\.addEventListener\("click"/);
  assert.match(appJs, /hasInFlight/);

  // 3. 中英文文案与 index.html 均无“完整离线副本 / 彻底删除”过度承诺，并准确披露边界
  const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const zhAll = Object.values(MESSAGES["zh-CN"]).join("\n") + "\n" + html;
  const enAll = Object.values(MESSAGES.en).join("\n");

  assert.doesNotMatch(zhAll, /完整离线副本/);
  assert.doesNotMatch(zhAll, /彻底删除/);
  assert.doesNotMatch(enAll, /complete offline copy|permanently delete your cloud data|Permanently Delete Hub/i);

  assert.match(MESSAGES["zh-CN"].exportDesc, /凭据/);
  assert.match(MESSAGES["zh-CN"].exportDesc, /停用/);
  assert.match(MESSAGES["zh-CN"].exportDesc, /秘密/);
  assert.match(MESSAGES["zh-CN"].deleteDesc, /30\s*天/);
  assert.match(MESSAGES["zh-CN"].deleteDesc, /异步/);
  assert.match(MESSAGES["zh-CN"].deleteDesc, /删除.*记录|记录.*保留/);
  assert.match(MESSAGES["zh-CN"].boundaryItem4, /托管.*接触|可接触存储内容/);

  assert.match(MESSAGES.en.exportDesc, /credentials stripped/i);
  assert.match(MESSAGES.en.exportDesc, /paused/i);
  assert.match(MESSAGES.en.exportDesc, /secrets/i);
  assert.match(MESSAGES.en.deleteDesc, /30-day/i);
  assert.match(MESSAGES.en.deleteDesc, /asynchronously/i);
  assert.match(MESSAGES.en.deleteDesc, /deletion records/i);
  assert.match(MESSAGES.en.boundaryItem4, /operators can access stored content/i);
});
