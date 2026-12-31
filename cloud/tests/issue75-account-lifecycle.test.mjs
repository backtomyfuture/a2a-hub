// #75 账号生命周期回归：真实网关、Better Auth、租户池与 Hub，临时平台库和租户库，只替换邮件发送。
// 每组各起一套服务，某一组未修复不连带其他组。断言消息只带状态码与错误码。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createCloudServer } from "../server.mjs";
import { pickApiError } from "../web/i18n.js";

const PORTAL = "hub.test";
const BASE = "u.test";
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
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
        });
      }
    );
    req.setTimeout(15_000, () => req.destroy(new Error(`timeout: ${method} ${host}`)));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

class Browser {
  constructor(env) {
    this.env = env;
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
    const res = await send(this.env.port, { host, method, path: target, headers: h, body });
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
  assert.equal(res.status, status, `${label}: expected HTTP ${status}, got ${res.status} code=${res.json?.code ?? res.json?.error ?? "-"}`);
  return res;
}

async function startEnv(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah75-lifecycle-"));
  const savedFetch = globalThis.fetch;
  const savedHome = process.env.AH_HOME;
  process.env.AH_HOME = path.join(dataDir, "unused-home");
  const env = { dataDir, offset: 0, mail: new Map(), mailCount: 0, externalCalls: 0, serverErrors: [], userSeq: 0 };
  globalThis.fetch = async () => {
    env.externalCalls += 1;
    throw new Error("external fetch is forbidden in this test");
  };
  const logger = { log() {}, info() {}, debug() {}, warn() {}, error: (...m) => env.serverErrors.push(m.map(String).join(" ")) };

  env.boot = async (overrides = {}) => {
    await env.cloud?.close();
    env.cloud = await createCloudServer({
      env: {},
      signupEnabled: true,
      dataDir,
      portalHost: PORTAL,
      tenantBaseDomain: BASE,
      protocol: "https",
      now: () => Date.now() + env.offset,
      logger,
      sendEmail: async ({ email, otp }) => {
        env.mailCount += 1;
        env.mail.set(email, otp);
      },
      ...overrides,
    });
    env.port = (await env.cloud.listen("127.0.0.1:0")).port;
  };
  env.user = (label) => ({ label, email: `lifecycle-${(env.userSeq += 1)}@example.test`, browser: new Browser(env) });
  env.assertClean = () => {
    assert.equal(env.externalCalls, 0, "unexpected external fetch");
    assert.equal(env.serverErrors.length, 0, `server logged ${env.serverErrors.length} errors`);
  };

  t.after(async () => {
    await env.cloud?.close();
    globalThis.fetch = savedFetch;
    if (savedHome === undefined) delete process.env.AH_HOME;
    else process.env.AH_HOME = savedHome;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await env.boot();
  assert.equal(env.cloud.pool.constructor.name, "TenantPool", "real tenant pool must be in use");
  return env;
}

// 主站页面的同源 fetch 属于 cors 模式，即使 no-referrer 也会带真实 Origin。
function portalWrite(user, target, json) {
  return user.browser.request(PORTAL, target, {
    method: "POST",
    json,
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": user.portalCsrf || "" },
  });
}

const portalGet = (user, target) => user.browser.request(PORTAL, target);
const me = async (user) => expectStatus(await portalGet(user, "/api/cloud/me"), 200, `${user.label} me`).json;

function ownerRequest(user, target, { method = "GET", json } = {}) {
  const headers =
    method === "GET" ? {} : { origin: user.origin, "x-ah-csrf": user.browser.jar(user.host).get("X-AH-CSRF") || "" };
  return user.browser.request(user.host, target, { method, json, headers });
}

function bearer(env, user, target, { method = "GET", json } = {}) {
  return send(env.port, {
    host: user.host,
    method,
    path: target,
    headers: {
      authorization: `Bearer ${user.museToken}`,
      ...(json === undefined ? {} : { "content-type": "application/json" }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}

async function portalLogin(env, user) {
  env.offset += 61_000; // 越过同邮箱 60 秒冷却
  expectStatus(await portalWrite(user, "/api/cloud/auth/otp/send", { email: user.email }), 200, `${user.label} otp send`);
  const otp = env.mail.get(user.email);
  assert.ok(/^\d{6}$/.test(otp || ""), `${user.label}: mocked mail sender received no 6-digit code`);
  const verified = expectStatus(
    await portalWrite(user, "/api/cloud/auth/otp/verify", { email: user.email, otp }),
    200,
    `${user.label} otp verify`
  );
  user.portalCsrf = verified.json.csrf_token;
}

function adoptTenant(user, tenant) {
  user.slug = tenant.slug;
  user.host = `${tenant.slug}.${BASE}`;
  user.origin = `https://${user.host}`;
}

async function register(env, user) {
  await portalLogin(env, user);
  const created = expectStatus(await portalWrite(user, "/api/cloud/tenant", {}), 200, `${user.label} provision`);
  assert.equal(created.json.created, true);
  assert.equal(created.json.tenant.state, "active");
  adoptTenant(user, created.json.tenant);
  assert.equal(created.json.tenant.url, user.origin);
}

async function issueTicket(user) {
  const start = expectStatus(await user.browser.request(user.host, "/_cloud/login"), 302, `${user.label} tenant login`);
  const portalUrl = new URL(start.headers.location);
  assert.equal(portalUrl.origin, PORTAL_ORIGIN);
  const page = expectStatus(await portalGet(user, portalUrl.pathname + portalUrl.search), 200, `${user.label} portal page`);
  const issued = expectStatus(
    await portalWrite(user, "/api/cloud/sso", {
      tenant_slug: portalUrl.searchParams.get("sso_tenant"),
      nonce: portalUrl.searchParams.get("sso_nonce"),
      continuation_id: "",
    }),
    200,
    `${user.label} issue ticket`
  );
  assert.equal(issued.json.consume_url, `${user.origin}/_cloud/sso/consume`);
  return { page, ticket: issued.json.ticket };
}

const consumeTicket = (user, ticket, origin) =>
  user.browser.request(user.host, "/_cloud/sso/consume", {
    method: "POST",
    form: { ticket },
    headers: { origin, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" },
  });

// 仅作前置夹具：直接给主站 Origin，让依赖租户会话的其他功能组可测。
// 不能当作浏览器 SSO 通过的证据，浏览器行为由单独用例按响应头推导。
async function fixtureSession(user) {
  const { ticket } = await issueTicket(user);
  expectStatus(await consumeTicket(user, ticket, PORTAL_ORIGIN), 303, `${user.label} fixture session`);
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
  expectStatus(
    await ownerRequest(user, "/_cloud/pair/confirm", {
      method: "POST",
      json: { pair_id: started.json.pair_id, user_code: started.json.user_code, action: "approve" },
    }),
    200,
    `${user.label} pair confirm`
  );
  await sleep(Number(started.json.poll_interval_sec || 2) * 1000 + 100);
  const exchanged = expectStatus(
    await machine("/_cloud/pair/exchange", { pair_id: started.json.pair_id, machine_secret: started.json.machine_secret }),
    200,
    `${user.label} pair exchange`
  );
  assert.ok(exchanged.json.token, `${user.label}: exchange returned no credential`);
  user.museToken = exchanged.json.token;
  expectStatus(
    await ownerRequest(user, "/api/v1/agents", {
      method: "POST",
      json: { id: "writer", name: "writer", platform: "generic", role: "worker" },
    }),
    201,
    `${user.label} create writer`
  );
}

async function seedWork(env, user, tag) {
  const content = `attachment-${tag}-${crypto.randomUUID()}`;
  const uploaded = expectStatus(
    await bearer(env, user, "/api/v1/files", { method: "POST", json: { name: `${tag}.txt`, content } }),
    201,
    `${user.label} upload`
  );
  const fileId = uploaded.json.file.id;
  const dispatched = expectStatus(
    await bearer(env, user, "/api/v1/tasks", {
      method: "POST",
      json: { to: "writer", title: tag, input_text: `body-${tag}`, attachments: [{ uri: `hub://files/${fileId}` }] },
    }),
    201,
    `${user.label} dispatch`
  );
  return { content, fileId, taskId: dispatched.json.tasks[0].id };
}

async function ready(env, label) {
  const user = env.user(label);
  await register(env, user);
  await fixtureSession(user);
  await pairMuse(env, user);
  user.work = await seedWork(env, user, `seed-${label}`);
  return user;
}

async function createExport(user) {
  const res = expectStatus(await portalWrite(user, "/api/cloud/exports", {}), 202, `${user.label} create export`);
  return res.json.export.id;
}

async function waitExportReady(user, id) {
  for (let i = 0; i < 100; i += 1) {
    const res = expectStatus(await portalGet(user, `/api/cloud/exports/${id}`), 200, `${user.label} export detail`);
    const job = res.json.export;
    const state = job.state ?? job.status;
    if (state === "ready") return job;
    assert.ok(state === "queued" || state === "running", `${user.label}: export ended as ${state}`);
    await sleep(100);
  }
  assert.fail(`${user.label}: export not ready within 10s`);
}

const downloadExport = (user, id) =>
  user.browser.request(PORTAL, `/api/cloud/exports/${id}/download`, {
    method: "POST",
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": user.portalCsrf || "" },
  });

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

// 等删除落定，返回删除前记下的租户目录。
async function waitDeleted(env, user, tenantId) {
  for (let i = 0; i < 100; i += 1) {
    const job = env.cloud.db.prepare("SELECT status, primary_storage_purged FROM deletion_jobs WHERE tenant_id = ?").get(tenantId);
    assert.notEqual(job?.status, "failed", `${user.label}: deletion job failed`);
    if (job?.status === "completed") {
      assert.equal(Number(job.primary_storage_purged), 1);
      return;
    }
    await sleep(100);
  }
  assert.fail(`${user.label}: deletion not completed within 10s`);
}

function openEvents(env, user) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: env.port,
        path: "/api/v1/events",
        agent: false,
        headers: { host: user.host, cookie: user.browser.cookieHeader(user.host), accept: "text/event-stream" },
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

test("#75 生命周期：OTP 注册与同一用户重复开户", { timeout: 60_000 }, async (t) => {
  const env = await startEnv(t);
  const a = env.user("甲");
  expectStatus(await portalGet(a, "/api/cloud/me"), 401, "anonymous me");
  await register(env, a);
  assert.equal((await me(a)).tenant.slug, a.slug);

  const again = expectStatus(await portalWrite(a, "/api/cloud/tenant", {}), 200, "repeat provision");
  assert.deepEqual([again.json.created, again.json.tenant.slug], [false, a.slug]);

  a.browser = new Browser(env);
  await portalLogin(env, a);
  const relogin = expectStatus(await portalWrite(a, "/api/cloud/tenant", {}), 200, "provision after relogin");
  assert.deepEqual([relogin.json.created, relogin.json.tenant.slug], [false, a.slug]);

  const b = env.user("乙");
  await portalLogin(env, b);
  const parallel = await Promise.all(Array.from({ length: 5 }, () => portalWrite(b, "/api/cloud/tenant", {})));
  for (const res of parallel) expectStatus(res, 200, "parallel provision");
  assert.equal(parallel.filter((r) => r.json.created).length, 1, "exactly one request creates the hub");
  assert.equal(new Set(parallel.map((r) => r.json.tenant.slug)).size, 1);
  assert.notEqual(parallel[0].json.tenant.slug, a.slug);
  assert.equal(Number(env.cloud.db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n), 2);
  env.assertClean();
});

test("#75 生命周期：按门户响应头提交表单 SSO，一次核销成功", { timeout: 60_000 }, async (t) => {
  const env = await startEnv(t);
  const a = env.user("甲");
  await register(env, a);
  const { page, ticket } = await issueTicket(a);
  // Fetch 规范：no-referrer 页面发起的表单导航，非 GET 请求 Origin 为 "null"。
  const policy = String(page.headers["referrer-policy"] || "");
  const origin = policy.includes("no-referrer") ? "null" : PORTAL_ORIGIN;
  const done = await consumeTicket(a, ticket, origin);
  assert.equal(
    done.status,
    303,
    `portal Referrer-Policy=${policy || "-"} -> Origin=${origin} -> HTTP ${done.status} code=${done.json?.error ?? "-"}`
  );
  assert.equal(done.headers.location, "/");
  expectStatus(await a.browser.request(a.host, "/"), 200, "console");
  expectStatus(await ownerRequest(a, "/api/v1/tasks"), 200, "owner api");
  env.assertClean();
});

test("#75 生命周期：暂停注册时已有用户续用，新邮箱被拒", { timeout: 90_000 }, async (t) => {
  const env = await startEnv(t);
  const a = await ready(env, "甲");

  await env.boot({ signupEnabled: false });
  expectStatus(await bearer(env, a, `/api/v1/tasks/${a.work.taskId}`), 200, "machine credential after restart");

  a.browser = new Browser(env);
  await portalLogin(env, a);
  const info = await me(a);
  assert.deepEqual([info.signup_enabled, info.tenant.slug, info.tenant.state], [false, a.slug, "active"]);
  const again = expectStatus(await portalWrite(a, "/api/cloud/tenant", {}), 200, "existing provision while paused");
  assert.deepEqual([again.json.created, again.json.tenant.slug], [false, a.slug]);
  await fixtureSession(a);
  expectStatus(await ownerRequest(a, `/api/v1/tasks/${a.work.taskId}`), 200, "existing data");
  await seedWork(env, a, "while-paused");

  const fresh = env.user("新人");
  const mailBefore = env.mailCount;
  env.offset += 61_000;
  const denied = expectStatus(await portalWrite(fresh, "/api/cloud/auth/otp/send", { email: fresh.email }), 403, "new signup");
  assert.equal(denied.json.error, "signup_disabled");
  assert.equal(env.mailCount, mailBefore, "no mail for rejected signup");
  assert.equal(Number(env.cloud.db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n), 1);
  env.assertClean();
});

test("#75 生命周期：敏感操作超过 5 分钟须重新验证", { timeout: 60_000 }, async (t) => {
  const env = await startEnv(t);
  const a = env.user("甲");
  await register(env, a);
  assert.equal((await me(a)).reauthenticated, true);

  env.offset += 6 * 60_000;
  assert.equal((await me(a)).reauthenticated, false);
  const blocked = expectStatus(await portalWrite(a, "/api/cloud/exports", {}), 403, "stale export");
  assert.equal(blocked.json.error, "reauth_required");
  const blockedDelete = expectStatus(
    await portalWrite(a, "/api/cloud/delete", { confirm: true, confirm_slug: a.slug }),
    403,
    "stale delete"
  );
  assert.equal(blockedDelete.json.error, "reauth_required");

  expectStatus(await portalWrite(a, "/api/cloud/reauth/otp/send", {}), 200, "reauth send");
  const verified = expectStatus(
    await portalWrite(a, "/api/cloud/reauth/otp/verify", { otp: env.mail.get(a.email) }),
    200,
    "reauth verify"
  );
  a.portalCsrf = verified.json.csrf_token;
  const info = await me(a);
  assert.deepEqual([info.reauthenticated, info.tenant.state], [true, "active"]);
  const id = await createExport(a);
  await waitExportReady(a, id);
  env.assertClean();
});

test("#75 生命周期：导出列表、详情与单次下载", { timeout: 90_000 }, async (t) => {
  const env = await startEnv(t);
  const a = await ready(env, "甲");
  const b = await ready(env, "乙");

  const id = await createExport(a);
  const job = await waitExportReady(a, id);
  const list = expectStatus(await portalGet(a, "/api/cloud/exports"), 200, "export list");
  assert.deepEqual(list.json.exports.map((x) => x.id), [id]);
  const otherList = expectStatus(await portalGet(b, "/api/cloud/exports"), 200, "other export list");
  assert.deepEqual(otherList.json.exports, []);

  const dl = expectStatus(await downloadExport(a, id), 200, "download");
  assert.equal(dl.headers["content-type"], "application/gzip");
  assert.equal(dl.buf.length, Number(dl.headers["content-length"]));
  assert.equal(crypto.createHash("sha256").update(dl.buf).digest("hex"), dl.headers["x-export-sha256"]);
  if (job.sha256) assert.equal(job.sha256, dl.headers["x-export-sha256"]);

  // 用系统 tar 解包，不借助被测打包实现。
  const out = fs.mkdtempSync(path.join(env.dataDir, "unpacked-"));
  const archive = path.join(out, "bundle.tar.gz");
  const extracted = path.join(out, "x");
  fs.writeFileSync(archive, dl.buf);
  fs.mkdirSync(extracted);
  execFileSync("tar", ["-xzf", archive, "-C", extracted]);
  const files = walk(extracted);
  const dbFile = files.find((f) => path.basename(f) === "hub.db");
  assert.ok(dbFile, "bundle has no hub.db");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT id FROM tasks").all().map((r) => r.id), [a.work.taskId]);
  } finally {
    db.close();
  }
  assert.ok(files.some((f) => fs.readFileSync(f).includes(a.work.content)), "bundle lacks own attachment");
  assert.ok(!files.some((f) => fs.readFileSync(f).includes(b.work.content)), "bundle contains other tenant data");

  const second = expectStatus(await downloadExport(a, id), 410, "second download");
  assert.equal(second.json.code, "export_already_downloaded");
  let state;
  for (let i = 0; i < 50 && state !== "downloaded"; i += 1) {
    const detail = expectStatus(await portalGet(a, `/api/cloud/exports/${id}`), 200, "detail after download").json.export;
    state = detail.state ?? detail.status;
    if (state !== "downloaded") await sleep(100);
  }
  assert.equal(state, "downloaded");
  env.assertClean();
});

test("#75 生命周期：门户能显示导出接口返回的错误原因", { timeout: 60_000 }, async (t) => {
  const env = await startEnv(t);
  const a = env.user("甲");
  await register(env, a);
  const res = expectStatus(await downloadExport(a, "exp_000000000000000000000000"), 404, "missing export");
  assert.equal(res.json.code, "export_not_found");
  // 门户用同一个函数把响应体转成提示文字，服务端文案须能被它取到。
  const shown = pickApiError(res.json);
  assert.ok(["导出作业不存在", "Export job not found."].includes(shown), `portal would show: ${shown}`);
  env.assertClean();
});

test("#75 生命周期：门户页面实际发出的删除确认请求被接受（测试账号）", { timeout: 60_000 }, async (t) => {
  const env = await startEnv(t);
  const c = env.user("丙");
  await register(env, c);
  const tenantId = (await me(c)).tenant.id;

  const script = expectStatus(await portalGet(c, "/app.js"), 200, "portal script").text;
  const literal = /apiRequest\("\/api\/cloud\/delete",\s*\{[\s\S]*?body:\s*(\{[^{}]*\})/.exec(script)?.[1];
  assert.ok(literal, "cannot locate the portal delete request body; update this test with the portal");
  const body = new Function("state", `return (${literal});`)({ tenant: { slug: c.slug } });

  const res = await portalWrite(c, "/api/cloud/delete", body);
  assert.equal(
    res.status,
    202,
    `portal sends keys [${Object.keys(body).join(", ")}] -> HTTP ${res.status} code=${res.json?.code ?? res.json?.error ?? "-"}`
  );
  await waitDeleted(env, c, tenantId);
  assert.equal((await me(c)).tenant, null);
  env.assertClean();
});

test("#75 生命周期：确认删除后旧连接失效、账号状态正确、另一户照常（测试账号）", { timeout: 90_000 }, async (t) => {
  const env = await startEnv(t);
  const a = await ready(env, "甲");
  const b = await ready(env, "乙");
  const tenantId = (await me(a)).tenant.id;
  const tenantDir = env.cloud.tenantRegistry.configDirFor(env.cloud.tenantRegistry.getTenantBySlug(a.slug));
  const exportId = await createExport(a);
  await waitExportReady(a, exportId);

  const events = await openEvents(env, a);
  t.after(() => events.destroy());
  assert.equal(events.status, 200, "event stream opens before deletion");

  const unconfirmed = expectStatus(await portalWrite(a, "/api/cloud/delete", { confirm: true }), 400, "no slug");
  assert.equal(unconfirmed.json.code, "delete_confirmation_required");
  expectStatus(await bearer(env, a, "/api/v1/tasks"), 200, "unconfirmed delete changes nothing");

  expectStatus(await portalWrite(a, "/api/cloud/delete", { confirm: true, confirm_slug: a.slug }), 202, "confirmed delete");
  await waitDeleted(env, a, tenantId);

  await t.test("旧事件流断开", async () => {
    for (let i = 0; i < 50 && !events.closed; i += 1) await sleep(100);
    assert.ok(events.closed, "event stream still open 5s after deletion completed");
  });
  await t.test("旧凭据、会话和登录入口失效", async () => {
    expectStatus(await bearer(env, a, "/api/v1/tasks"), 410, "old machine credential");
    expectStatus(await ownerRequest(a, "/api/v1/tasks"), 410, "old tenant cookie");
    expectStatus(await a.browser.request(a.host, "/_cloud/login"), 410, "old login entry");
    assert.ok(!fs.existsSync(tenantDir), "tenant directory still exists");
  });
  await t.test("主站账号状态：可重新登录，已无中台，旧导出不可下载", async () => {
    a.browser = new Browser(env);
    await portalLogin(env, a);
    assert.equal((await me(a)).tenant, null);
    expectStatus(await downloadExport(a, exportId), 404, "old export");
  });
  await t.test("另一户正常使用", async () => {
    assert.equal((await me(b)).tenant.state, "active");
    expectStatus(await ownerRequest(b, `/api/v1/tasks/${b.work.taskId}`), 200, "other owner session");
    const file = expectStatus(await bearer(env, b, `/api/v1/files/${b.work.fileId}`), 200, "other attachment");
    assert.ok(file.text.includes(b.work.content));
    const next = await seedWork(env, b, "after-delete");
    expectStatus(await ownerRequest(b, `/api/v1/tasks/${next.taskId}`), 200, "other new task");
    await waitExportReady(b, await createExport(b));
  });
  env.assertClean();
});
