// 常驻模式（autoUnload=false）容量与负载回归测试。
// 覆盖：
// 1. 真实 createCloudServer (maxHot=2, maxTenants=4, autoUnload=false, signupEnabled=true) 开满两户、
//    acquire/release 并越过 TTL 后，以及两户同时保持真实 HTTP SSE（/api/v1/events）与长轮询（/api/v1/poll）未断时，
//    纯等待不单独计为工作负载，附件上传/下载、FTS 与导出均正常可用，且限流未被绕过；
// 2. 常驻模式长轮询上限允许最后一位承诺常驻用户保活，并正确随连接释放回收计数；
// 3. 满驻留且存在真实忙负载（普通活动请求、非等待 HTTP、活跃任务、调度检查、在途回调等）时高成本操作让路 503、
//    关键动作受保护、冷户不得挤占；
// 4. 显式 wakeReservedSlots 在常驻模式下保留到期唤醒保障与承压让路；
// 5. 临界容量 maxHot=1 在真实 HTTP SSE 保持连接时上传/FTS/导出可用，叠加真实忙请求时让路 503；
// 6. _resolveTenantRecord 字符串分支与对象分支均严格尊重 suspended / deleting / deleted / provisioning 状态。

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { PoolRateLimiter } from "../rate-limit.mjs";
import { createCloudServer } from "../server.mjs";
import { waitForPendingDataJobs } from "../export.mjs";
import { TenantPool } from "../tenant-pool.mjs";

const PORTAL = "hub.test";
const BASE = "u.test";
const PORTAL_ORIGIN = `https://${PORTAL}`;

function makeTempWorkspace(t, prefix = "ah-cloud-resident-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function createPlatformDb(dir) {
  const db = new DatabaseSync(path.join(dir, "platform.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tenants (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      owner_user_id TEXT UNIQUE NOT NULL,
      state TEXT NOT NULL,
      session_epoch INTEGER NOT NULL DEFAULT 1
    );
  `);
  return db;
}

function insertTenant(db, { id, slug = id, owner_user_id = `user-${id}`, state = "active", session_epoch = 1 }) {
  db.prepare(
    "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch) VALUES (?, ?, ?, ?, ?)"
  ).run(id, slug, owner_user_id, state, session_epoch);
  return { id, slug, owner_user_id, state, session_epoch };
}

function makeMockRuntime({ idle = true, idleStatus = null } = {}) {
  const state = {
    idle,
    idleStatus,
    drained: 0,
    stopped: 0,
    flushed: 0,
  };
  return {
    _state: state,
    store: {
      flushPresence() {
        state.flushed += 1;
      },
    },
    isIdle() {
      if (state.idleStatus !== null) {
        const st = typeof state.idleStatus === "function" ? state.idleStatus() : state.idleStatus;
        return Boolean(st?.idle);
      }
      return typeof state.idle === "function" ? state.idle() : state.idle;
    },
    getIdleStatus() {
      if (state.idleStatus !== null) {
        return typeof state.idleStatus === "function" ? state.idleStatus() : state.idleStatus;
      }
      const isIdleNow = typeof state.idle === "function" ? state.idle() : state.idle;
      return {
        idle: Boolean(isIdleNow),
        reasons: isIdleNow ? [] : ["runtime_not_idle"],
        counts: { http: 0, async: 0, sse: 0, longpoll: 0 },
      };
    },
    getNextWakeAt() {
      return { wakeAt: null, reason: "", maintenanceAt: null };
    },
    async drain() {
      state.drained += 1;
    },
    async stop() {
      state.stopped += 1;
    },
  };
}

function sendHttp(port, { host, method = "GET", path: target, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: target,
        agent: false,
        headers: {
          ...headers,
          host,
          ...(payload ? { "content-length": payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, buf, json });
        });
      }
    );
    req.setTimeout(15_000, () => req.destroy(new Error(`timeout: ${method} ${host}${target}`)));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

class LocalBrowser {
  constructor(port) {
    this.port = port;
    this.jars = new Map();
  }

  jar(host) {
    if (!this.jars.has(host)) this.jars.set(host, new Map());
    return this.jars.get(host);
  }

  cookieHeader(host) {
    const jar = this.jar(host);
    if (!jar.size) return "";
    return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(host, target, { method = "GET", headers = {}, json, form } = {}) {
    const h = { ...headers };
    const cookie = this.cookieHeader(host);
    if (cookie) h.cookie = cookie;
    let body;
    if (json !== undefined) {
      h["content-type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form !== undefined) {
      h["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    }
    const res = await sendHttp(this.port, { host, method, path: target, headers: h, body });
    for (const line of res.headers["set-cookie"] || []) {
      const pair = line.split(";")[0];
      const idx = pair.indexOf("=");
      const name = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (!value || /max-age=0/i.test(line)) this.jar(host).delete(name);
      else this.jar(host).set(name, value);
    }
    return res;
  }
}

// 建立真实保持打开状态的 HTTP SSE 连接（GET /api/v1/events），直到收到 200 响应头才返回。
function openRealSse(port, user) {
  return new Promise((resolve, reject) => {
    const cookie = user.browser.cookieHeader(user.host);
    let settled = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/api/v1/events",
        agent: false,
        headers: {
          host: user.host,
          accept: "text/event-stream",
          ...(cookie ? { cookie } : {}),
        },
      },
      (res) => {
        if (settled) return;
        settled = true;
        if (res.statusCode !== 200) {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            reject(new Error(`SSE failed with HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8")}`));
          });
          return;
        }
        res.resume();
        let closed = false;
        const close = () =>
          new Promise((done) => {
            if (closed) return done();
            closed = true;
            const finish = () => setTimeout(done, 15);
            res.once("close", finish);
            req.once("close", finish);
            try {
              res.destroy();
            } catch {}
            try {
              req.destroy();
            } catch {}
            setTimeout(done, 80);
          });
        resolve({ status: res.statusCode, headers: res.headers, req, res, close });
      }
    );
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

// 发起真实保持挂起状态的 HTTP 长轮询连接（GET /api/v1/poll），不等待返回，提供 close() 主动断开。
function openRealLongPoll(port, user, { since = 999_999, timeout = 30 } = {}) {
  const cookie = user.browser.cookieHeader(user.host);
  let ended = false;
  let statusCode = null;
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      method: "GET",
      path: `/api/v1/poll?since=${encodeURIComponent(since)}&timeout=${encodeURIComponent(timeout)}`,
      agent: false,
      headers: {
        host: user.host,
        ...(cookie ? { cookie } : {}),
      },
    },
    (res) => {
      statusCode = res.statusCode;
      res.resume();
      res.once("end", () => {
        ended = true;
      });
    }
  );
  req.on("error", () => {
    ended = true;
  });
  req.end();

  const close = () =>
    new Promise((done) => {
      if (ended) return done();
      ended = true;
      req.once("close", () => setTimeout(done, 15));
      try {
        req.destroy();
      } catch {}
      setTimeout(done, 80);
    });

  return {
    req,
    get ended() {
      return ended;
    },
    get statusCode() {
      return statusCode;
    },
    close,
  };
}

async function waitUntil(pred, timeoutMs = 2_000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(pred());
}

function formOrigin(sourcePage, origin) {
  return String(sourcePage.headers["referrer-policy"] || "").includes("no-referrer") ? "null" : origin;
}

async function loginAndProvision(env, email) {
  const browser = new LocalBrowser(env.port);
  env.advanceClock(61_000);
  const sendRes = await browser.request(PORTAL, "/api/cloud/auth/otp/send", {
    method: "POST",
    json: { email },
    headers: { origin: PORTAL_ORIGIN },
  });
  assert.equal(sendRes.status, 200, `otp send for ${email} failed: ${sendRes.status} ${sendRes.json?.code}`);
  const otp = env.mail.get(email);
  assert.match(otp || "", /^\d{6}$/);

  const verifyRes = await browser.request(PORTAL, "/api/cloud/auth/otp/verify", {
    method: "POST",
    json: { email, otp },
    headers: { origin: PORTAL_ORIGIN },
  });
  assert.equal(verifyRes.status, 200, `otp verify for ${email} failed: ${verifyRes.status}`);
  const portalCsrf = verifyRes.json.csrf_token;

  const provRes = await browser.request(PORTAL, "/api/cloud/tenant", {
    method: "POST",
    json: {},
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": portalCsrf },
  });
  return { browser, portalCsrf, provRes };
}

async function completeSso(env, user) {
  const start = await user.browser.request(user.host, "/_cloud/login");
  assert.equal(start.status, 302, "tenant /_cloud/login should redirect");
  const portalUrl = new URL(start.headers.location);
  const page = await user.browser.request(PORTAL, portalUrl.pathname + portalUrl.search);
  assert.equal(page.status, 200);
  const issued = await user.browser.request(PORTAL, "/api/cloud/sso", {
    method: "POST",
    json: {
      tenant_slug: portalUrl.searchParams.get("sso_tenant"),
      nonce: portalUrl.searchParams.get("sso_nonce"),
      continuation_id: portalUrl.searchParams.get("continuation_id") || "",
    },
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": user.portalCsrf },
  });
  assert.equal(issued.status, 200, `issue sso ticket failed: ${issued.status}`);
  const consume = await user.browser.request(user.host, "/_cloud/sso/consume", {
    method: "POST",
    form: { ticket: issued.json.ticket },
    headers: {
      origin: formOrigin(page, PORTAL_ORIGIN),
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "navigate",
    },
  });
  assert.equal(consume.status, 303, `consume sso ticket failed: ${consume.status}`);
}

function tenantOwnerReq(user, target, { method = "GET", json } = {}) {
  const headers =
    method === "GET"
      ? {}
      : { origin: user.origin, "x-ah-csrf": user.browser.jar(user.host).get("X-AH-CSRF") || "" };
  return user.browser.request(user.host, target, { method, json, headers });
}

test("real createCloudServer resident mode (maxHot=2, maxTenants=4, autoUnload=false): idle residency and live HTTP SSE/longpoll keep upload/FTS/export available; real busy work sheds 503 and preserves rate limits", async (t) => {
  const dataDir = makeTempWorkspace(t, "ah-cloud-resident-srv-");
  const mail = new Map();
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;

  const cloud = await createCloudServer({
    dataDir,
    portalHost: PORTAL,
    tenantBaseDomain: BASE,
    protocol: "https",
    signupEnabled: true,
    autoUnload: false,
    allowOutbound: false,
    maxHot: 2,
    maxTenants: 4,
    idleTtlMs: 1_000,
    now,
    logger: { info() {}, warn() {}, error() {} },
    sendEmail: async ({ email, otp }) => {
      mail.set(String(email).toLowerCase(), String(otp));
      return { ok: true };
    },
  });
  const bound = await cloud.listen("127.0.0.1:0");
  t.after(async () => {
    await cloud.close();
  });

  const env = {
    port: bound.port,
    mail,
    advanceClock(ms) {
      clockOffset += ms;
    },
  };

  assert.equal(cloud.config.maxHot, 2);
  assert.equal(cloud.config.maxTenants, 2, "autoUnload=false 时开户上限收敛至 maxHot");
  assert.equal(cloud.config.autoUnload, false);
  assert.equal(cloud.pool.maxLongPollHot, 2, "常驻模式所有承诺常驻户均可保活");

  // 1) 注册并开满两户，完成各自 SSO 登录
  const aAuth = await loginAndProvision(env, "alice@resident.test");
  assert.equal(aAuth.provRes.status, 200);
  const userA = {
    browser: aAuth.browser,
    portalCsrf: aAuth.portalCsrf,
    tenant: aAuth.provRes.json.tenant,
    host: `${aAuth.provRes.json.tenant.slug}.${BASE}`,
    origin: `https://${aAuth.provRes.json.tenant.slug}.${BASE}`,
  };
  await completeSso(env, userA);

  const bAuth = await loginAndProvision(env, "bob@resident.test");
  assert.equal(bAuth.provRes.status, 200);
  const userB = {
    browser: bAuth.browser,
    portalCsrf: bAuth.portalCsrf,
    tenant: bAuth.provRes.json.tenant,
    host: `${bAuth.provRes.json.tenant.slug}.${BASE}`,
    origin: `https://${bAuth.provRes.json.tenant.slug}.${BASE}`,
  };
  await completeSso(env, userB);

  // 2) 依次 acquire 后 release，再等待超过 idleTtlMs：双方 refs=0, idle，不得永久 503
  const ha = await cloud.pool.acquire(userA.tenant);
  ha.release();
  const hb = await cloud.pool.acquire(userB.tenant);
  hb.release();

  env.advanceClock(5_000);
  assert.deepEqual(await cloud.pool.evictIdle(now()), []);

  const stA = cloud.pool.getTenantStatus(userA.tenant.id);
  const stB = cloud.pool.getTenantStatus(userB.tenant.id);
  assert.equal(stA.state, "hot");
  assert.equal(stB.state, "hot");
  assert.equal(stA.refs, 0);
  assert.equal(stB.refs, 0);
  assert.deepEqual(stA.residencyReasons, []);
  assert.deepEqual(stB.residencyReasons, []);
  assert.equal(cloud.pool.getStats().occupied, 2);
  assert.equal(cloud.pool.getStats().busy, 0);
  assert.equal(cloud.pool.isOverloaded(), false, "常驻满编但空闲时不得误判为过载");

  // 3) 真实 HTTP SSE 未断 + 真实长轮询挂起：两户同时持续保活（含最后一位承诺常驻用户）
  const sseA = await openRealSse(bound.port, userA);
  const sseB = await openRealSse(bound.port, userB);
  t.after(async () => {
    await sseA.close();
    await sseB.close();
  });

  // 再叠加一户真实 HTTP /api/v1/poll 空等长轮询
  const lpHttpB = openRealLongPoll(bound.port, userB, { since: 999_999, timeout: 30 });
  t.after(async () => {
    await lpHttpB.close();
  });
  const pollRegistered = await waitUntil(() => {
    const sb = cloud.pool.getTenantStatus(userB.tenant.id);
    return sb.refs >= 2 && (sb.reasonCounts.longpoll || 0) >= 1 && (sb.reasonCounts.sse || 0) >= 1;
  });
  assert.equal(pollRegistered, true, "第二户应同时持有真实 SSE 与长轮询连接");

  // 验证真实运行时内部确实报了 http_in_flight + sse_connected (+ longpoll_connected)，但池将其识别为纯等待而非工作负载
  const entryA = cloud.pool._entries.get(userA.tenant.id);
  const entryB = cloud.pool._entries.get(userB.tenant.id);
  const rtIdleA = entryA.runtime.getIdleStatus(now());
  const rtIdleB = entryB.runtime.getIdleStatus(now());
  assert.ok(rtIdleA.reasons.includes("http_in_flight") && rtIdleA.reasons.includes("sse_connected"));
  assert.ok(
    rtIdleB.reasons.includes("http_in_flight") &&
      rtIdleB.reasons.includes("sse_connected") &&
      rtIdleB.reasons.includes("longpoll_connected")
  );
  assert.equal(cloud.pool.getStats().occupied, 2);
  assert.equal(cloud.pool.getStats().longPollTenants, 2, "两位承诺常驻用户均可同时保活");
  assert.equal(cloud.pool.getStats().busy, 0, "纯 SSE 与空等长轮询不单独算工作负载");
  assert.equal(cloud.pool.isOverloaded(), false, "两户仅保持真实 SSE/长轮询等待时不得触发过载 503");

  // 同时复核直接 acquire({purpose:'longpoll', reason:'sse'}) 也不触发 503
  const extraLpA = await cloud.pool.acquire(userA.tenant, { purpose: "longpoll", reason: "sse" });
  const extraLpB = await cloud.pool.acquire(userB.tenant, { purpose: "longpoll", reason: "sse" });
  assert.equal(cloud.pool.isOverloaded(), false);
  assert.equal(cloud.pool.checkAdmission({ kind: "export", tenantId: userA.tenant.id }).allowed, true);
  assert.equal(cloud.pool.checkAdmission({ kind: "fts", tenantId: userB.tenant.id }).allowed, true);
  const heavyUnderSse = await cloud.pool.acquire(userA.tenant, { cost: "heavy", reason: "heavy_under_sse" });
  heavyUnderSse.release();
  extraLpA.release();
  extraLpB.release();

  // 4) 关键真实验收：两户真实 HTTP SSE 与长轮询均未断时，真实附件上传/下载、FTS 检索、导出作业全部成功
  const uploadRes = await tenantOwnerReq(userA, "/api/v1/files", {
    method: "POST",
    json: { name: "sse-live-note.txt", mime: "text/plain", content: "uploaded while both real SSE streams stay open" },
  });
  assert.ok(
    uploadRes.status === 200 || uploadRes.status === 201,
    `双户真实 SSE 未断时附件上传不应 503，实际状态 ${uploadRes.status} ${uploadRes.json?.code || ""}`
  );
  const fileId = uploadRes.json?.file?.id || uploadRes.json?.id;
  assert.ok(fileId, "附件上传应返回文件 ID");

  const dlRes = await tenantOwnerReq(userA, `/api/v1/files/${encodeURIComponent(fileId)}`);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.text, "uploaded while both real SSE streams stay open");

  const ftsA = await tenantOwnerReq(userA, "/api/v1/threads?q=resident-query");
  assert.equal(ftsA.status, 200, `双户真实 SSE 未断时 FTS 检索不应 503，实际 ${ftsA.status}`);
  const ftsB = await tenantOwnerReq(userB, "/api/v1/threads?q=resident-query");
  assert.equal(ftsB.status, 200, `第二户真实 SSE 未断时 FTS 检索不应 503，实际 ${ftsB.status}`);

  // 真实导出接口在双户真实 SSE 未断时放行 202（前面 checkAdmission 已消耗 1 次 export 预算，此处为第 2 次）
  const expRes = await userA.browser.request(PORTAL, "/api/cloud/exports", {
    method: "POST",
    json: {},
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": userA.portalCsrf },
  });
  assert.equal(expRes.status, 202, `双户真实 SSE 未断时真实导出应放行 202，实际 ${expRes.status} ${expRes.json?.code || ""}`);

  // 紧接着第 3 次消费 export 预算：必须返回 429，证明限流未被绕过
  const rateLimitedExp = cloud.pool.consumeBudget("export", { tenantId: userA.tenant.id, cost: 1, now: now() });
  assert.equal(rateLimitedExp.allowed, false);
  assert.equal(rateLimitedExp.status, 429);

  // 5) 负向对照：在真实 SSE 仍保持打开的前提下，两户同时叠加真实活动请求（purpose:'interactive'）-> 真正忙时必须 503 让路
  const activeWorkA = await cloud.pool.acquire(userA.tenant, { purpose: "interactive", reason: "http" });
  assert.equal(cloud.pool.getStats().busy, 1);
  assert.equal(cloud.pool.isOverloaded(), false, "仅 1 户忙时未达交互上限");

  const activeWorkB = await cloud.pool.acquire(userB.tenant, { purpose: "interactive", reason: "http" });
  assert.equal(cloud.pool.getStats().busy, 2);
  assert.equal(cloud.pool.isOverloaded(), true, "两户同时存在实际活动请求时必须判定过载");
  assert.equal(cloud.pool.checkAdmission({ kind: "export", tenantId: userB.tenant.id }).status, 503);
  assert.equal(cloud.pool.checkAdmission({ kind: "fts", tenantId: userA.tenant.id }).status, 503);
  await assert.rejects(
    () => cloud.pool.acquire(userA.tenant, { cost: "heavy", reason: "export" }),
    (err) => err.status === 503 && err.code === "pool_overloaded_shed"
  );
  // 真实 HTTP 附件上传在真正忙时也被 503 让路
  const shedUpload = await tenantOwnerReq(userB, "/api/v1/files", {
    method: "POST",
    json: { name: "shed.txt", mime: "text/plain", content: "should-shed" },
  });
  assert.equal(shedUpload.status, 503, "真正忙时真实 HTTP 附件上传应 503 让路");
  // 关键控制动作在真正忙时仍受保护
  for (const criticalKind of ["heartbeat", "approval", "receipt", "cancel"]) {
    assert.equal(cloud.pool.checkAdmission({ kind: criticalKind, tenantId: userA.tenant.id }).allowed, true);
    const ch = await cloud.pool.acquire(userA.tenant, { cost: "critical", reason: criticalKind });
    ch.release();
  }

  // 释放其中一户实际活动请求后（两户真实 SSE 均仍未断），立刻恢复可用
  activeWorkB.release();
  assert.equal(cloud.pool.getStats().busy, 1);
  assert.equal(cloud.pool.isOverloaded(), false);
  const ftsRecovered = await tenantOwnerReq(userB, "/api/v1/threads?q=after-busy");
  assert.equal(ftsRecovered.status, 200);
  activeWorkA.release();
  assert.equal(cloud.pool.getStats().busy, 0);

  // 断开全部真实 SSE 与长轮询后，longPollTenants 归零且 slotClass 回退为 interactive
  await lpHttpB.close();
  await sseA.close();
  await sseB.close();
  const drained = await waitUntil(() => cloud.pool.getStats().longPollTenants === 0);
  assert.equal(drained, true, "断开真实 SSE/长轮询后 longPollTenants 应归零");
  assert.equal(cloud.pool.getTenantStatus(userA.tenant.id).slotClass, "interactive");
  assert.equal(cloud.pool.getTenantStatus(userB.tenant.id).slotClass, "interactive");

  // 6) 第三户新注册被容量上限拦截，且冷户无法挤占常驻户
  const cAuth = await loginAndProvision(env, "charlie@resident.test");
  assert.equal(cAuth.provRes.status, 503);
  assert.equal(cloud.pool.checkAdmission({ kind: "signup", ip: "198.51.100.3" }).status, 503);

  const coldId = "tn_000000000000000000000099";
  fs.mkdirSync(path.join(dataDir, "tenants", coldId), { recursive: true });
  cloud.db
    .prepare(
      "INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?)"
    )
    .run(coldId, "coldintruder", "user-cold-intruder", now(), now());
  assert.equal(cloud.pool.checkAdmission({ kind: "export", tenantId: coldId }).status, 503);
  await assert.rejects(
    () => cloud.pool.acquire(coldId),
    (err) => err.status === 503 && err.code === "pool_at_capacity"
  );
  assert.equal(cloud.pool.getTenantStatus(userA.tenant.id).state, "hot");
  assert.equal(cloud.pool.getTenantStatus(userB.tenant.id).state, "hot");
});

test("runtime.getIdleStatus distinguishes pure SSE/longpoll http_in_flight from real active HTTP, tasks, schedules, and async callbacks", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);
  const t1 = insertTenant(db, { id: "t-busy-1" });
  const t2 = insertTenant(db, { id: "t-busy-2" });
  const t3 = insertTenant(db, { id: "t-busy-3" });
  for (const ten of [t1, t2, t3]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let clock = 10_000_000;
  const runtimes = new Map();
  const rateLimiter = new PoolRateLimiter({
    enabled: true,
    perIp: { capacity: 100, refillPerSec: 10 },
    perTenant: { capacity: 100, refillPerSec: 10 },
    global: { capacity: 200, refillPerSec: 20 },
    budgets: {
      export: { capacity: 2, refillPerSec: 0.01 },
      fts: { capacity: 2, refillPerSec: 0.01 },
    },
  });

  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 2,
    autoUnload: false,
    idleTtlMs: 1_000,
    rateLimiter,
    now: () => clock,
    async load(ten) {
      const rt = makeMockRuntime({ idle: true });
      runtimes.set(ten.id, rt);
      return rt;
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  const lp1 = await pool.acquire(t1, { purpose: "longpoll", reason: "sse" });
  const lp2 = await pool.acquire(t2, { purpose: "longpoll", reason: "longpoll" });
  clock += 10_000;

  // 1) 双方 runtime.getIdleStatus 均仅有 http_in_flight + sse_connected / longpoll_connected（http <= sse + longpoll）-> 纯等待不计忙
  runtimes.get(t1.id)._state.idleStatus = {
    idle: false,
    reasons: ["http_in_flight", "sse_connected"],
    counts: { http: 1, async: 0, sse: 1, longpoll: 0 },
  };
  runtimes.get(t2.id)._state.idleStatus = {
    idle: false,
    reasons: ["http_in_flight", "sse_connected", "longpoll_connected"],
    counts: { http: 2, async: 0, sse: 1, longpoll: 1 },
  };
  assert.equal(pool.getStats().occupied, 2);
  assert.equal(pool.getStats().longPollTenants, 2);
  assert.equal(pool.getStats().busy, 0);
  assert.equal(pool.isOverloaded(), false);
  assert.equal(pool.checkAdmission({ kind: "fts", tenantId: t1.id, now: clock }).allowed, true);

  // 2) 仅 1 户叠加真实非等待 HTTP 请求（http=2 > sse=1 + longpoll=0）-> busy=1 < 2，仍未过载
  runtimes.get(t1.id)._state.idleStatus = {
    idle: false,
    reasons: ["http_in_flight", "sse_connected"],
    counts: { http: 2, async: 0, sse: 1, longpoll: 0 },
  };
  assert.equal(pool.getStats().busy, 1);
  assert.equal(pool.isOverloaded(), false);

  // 3) 第 2 户分别出现活跃任务、调度检查、在途回调、无 counts 兜底 http_in_flight -> 均应计为真实忙负载并触发 503 让路
  for (const busyStatus of [
    {
      idle: false,
      reasons: ["http_in_flight", "sse_connected", "active_tasks"],
      counts: { http: 1, async: 0, sse: 1, longpoll: 0, nonTerminalTasks: 1 },
    },
    {
      idle: false,
      reasons: ["http_in_flight", "longpoll_connected", "schedule_checks_in_flight"],
      counts: { http: 1, async: 0, sse: 0, longpoll: 1 },
    },
    {
      idle: false,
      reasons: ["http_in_flight", "sse_connected", "async_callbacks_in_flight"],
      counts: { http: 1, async: 1, sse: 1, longpoll: 0 },
    },
    {
      idle: false,
      reasons: ["http_in_flight"],
    },
  ]) {
    runtimes.get(t2.id)._state.idleStatus = busyStatus;
    assert.equal(pool.getStats().busy, 2, `reasons=${busyStatus.reasons.join(",")} should count as busy`);
    assert.equal(pool.isOverloaded(), true);
    assert.equal(pool.checkAdmission({ kind: "export", tenantId: t1.id, now: clock }).status, 503);
    assert.equal(pool.consumeBudget("export", { tenantId: t1.id, now: clock }).status, 503);
    await assert.rejects(
      () => pool.acquire(t1, { cost: "heavy" }),
      (err) => err.status === 503 && err.code === "pool_overloaded_shed"
    );
    assert.equal(pool.checkAdmission({ kind: "heartbeat", tenantId: t1.id, now: clock }).allowed, true);
  }

  // 4) 恢复纯等待后立刻解除 503，且预算限流继续生效（第 2 次 fts 放行，第 3 次返回 429）
  runtimes.get(t1.id)._state.idleStatus = {
    idle: false,
    reasons: ["http_in_flight", "sse_connected"],
    counts: { http: 1, async: 0, sse: 1, longpoll: 0 },
  };
  runtimes.get(t2.id)._state.idleStatus = {
    idle: false,
    reasons: ["http_in_flight", "longpoll_connected"],
    counts: { http: 1, async: 0, sse: 0, longpoll: 1 },
  };
  assert.equal(pool.getStats().busy, 0);
  assert.equal(pool.isOverloaded(), false);
  assert.equal(pool.checkAdmission({ kind: "fts", tenantId: t1.id, now: clock }).allowed, true);
  const ftsThird = pool.checkAdmission({ kind: "fts", tenantId: t1.id, now: clock });
  assert.equal(ftsThird.allowed, false);
  assert.equal(ftsThird.status, 429);

  // 5) 冷户仍不得挤占
  await assert.rejects(
    () => pool.acquire(t3),
    (err) => err.status === 503 && err.code === "pool_at_capacity"
  );

  lp1.release();
  lp2.release();
});

test("explicit wakeReservedSlots keeps wake capacity guaranteed and sheds only while wake reserve or interactive workload is busy; autoUnload=true releases longpoll slot on disconnect", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);
  const t1 = insertTenant(db, { id: "t-wr-1" });
  const t2 = insertTenant(db, { id: "t-wr-2" });
  const t3 = insertTenant(db, { id: "t-wr-3" });
  const tWake = insertTenant(db, { id: "t-wr-wake" });
  for (const ten of [t1, t2, t3, tWake]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let clock = 20_000_000;
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 3,
    wakeReservedSlots: 1,
    autoUnload: false,
    idleTtlMs: 1_000,
    now: () => clock,
    async load() {
      return makeMockRuntime({ idle: true });
    },
  });
  t.after(async () => {
    await pool.stop();
  });

  assert.equal(pool.interactiveSlots, 2);
  assert.equal(pool.wakeReservedSlots, 1);
  assert.equal(pool.maxLongPollHot, 2);

  // 2 个交互常驻户同时开启纯 SSE / 长轮询保活：占满交互槽但不算工作负载
  const lp1 = await pool.acquire(t1, { purpose: "longpoll", reason: "sse" });
  const lp2 = await pool.acquire(t2, { purpose: "longpoll", reason: "longpoll" });
  assert.equal(pool.getStats().longPollTenants, 2);
  assert.equal(pool.getStats().busy, 0);
  assert.equal(pool.isOverloaded(), false);

  // 冷交互户不得挤占交互槽
  await assert.rejects(
    () => pool.acquire(t3, { purpose: "interactive" }),
    (err) => err.status === 503 && err.code === "pool_at_capacity"
  );

  // 显式 wakeReservedSlots 保留槽仍保障到期唤醒进入第 3 槽，且到期执行承压期间触发 503 让路
  const hWake = await pool.acquire(tWake, { purpose: "wake", reason: "due_wake", touchActivity: false });
  assert.equal(pool.getStats().occupied, 3);
  assert.equal(pool.getStats().busy, 1);
  assert.equal(pool.isOverloaded(), true);
  assert.equal(pool.checkAdmission({ kind: "export", tenantId: t1.id }).status, 503);
  assert.equal(pool.checkAdmission({ kind: "heartbeat", tenantId: t1.id }).allowed, true);

  // 到期唤醒释放后，即便 t1/t2 仍维持纯 SSE/长轮询等待，也不再过载，重型操作恢复，冷户仍被拒
  hWake.release();
  clock += 5_000;
  assert.equal(pool.getStats().occupied, 3);
  assert.equal(pool.getStats().busy, 0);
  assert.equal(pool.getStats().longPollTenants, 2);
  assert.equal(pool.isOverloaded(), false);
  assert.equal(pool.checkAdmission({ kind: "export", tenantId: t1.id }).allowed, true);
  assert.equal(pool.checkAdmission({ kind: "export", tenantId: t3.id }).status, 503);

  lp1.release();
  lp2.release();
  assert.equal(pool.getStats().longPollTenants, 0);

  // 对照：autoUnload=true 且未传 wakeReservedSlots 时，maxHot=2 默认保留 1 槽（maxLongPollHot=1），
  // 且断开长轮询后计数必须正确归零，另一户随后可接管长轮询。
  const dynPool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 2,
    autoUnload: true,
    idleTtlMs: 600_000,
    now: () => clock,
    async load() {
      return makeMockRuntime({ idle: true });
    },
  });
  t.after(async () => {
    await dynPool.stop();
    db.close();
  });

  assert.equal(dynPool.maxLongPollHot, 1);
  const d1 = await dynPool.acquire(t1, { purpose: "longpoll", reason: "sse" });
  await assert.rejects(
    () => dynPool.acquire(t2, { purpose: "longpoll", reason: "sse" }),
    (err) => err.status === 503 && err.code === "longpoll_capacity_exhausted"
  );
  d1.release();
  assert.equal(dynPool.getStats().longPollTenants, 0);
  const d2 = await dynPool.acquire(t2, { purpose: "longpoll", reason: "sse" });
  assert.equal(dynPool.getStats().longPollTenants, 1);
  d2.release();
});

test("critical capacity maxHot=1 allows real upload/FTS/export while real HTTP SSE stays open and sheds only on real busy work", async (t) => {
  const dataDir = makeTempWorkspace(t, "ah-cloud-cap1-");
  const mail = new Map();
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;

  const cloud = await createCloudServer({
    dataDir,
    portalHost: PORTAL,
    tenantBaseDomain: BASE,
    protocol: "https",
    signupEnabled: true,
    autoUnload: false,
    allowOutbound: false,
    maxHot: 1,
    maxTenants: 4,
    idleTtlMs: 1_000,
    now,
    logger: { info() {}, warn() {}, error() {} },
    sendEmail: async ({ email, otp }) => {
      mail.set(String(email).toLowerCase(), String(otp));
      return { ok: true };
    },
  });
  const bound = await cloud.listen("127.0.0.1:0");
  t.after(async () => {
    await cloud.close();
  });

  const env = {
    port: bound.port,
    mail,
    advanceClock(ms) {
      clockOffset += ms;
    },
  };

  assert.equal(cloud.config.maxHot, 1);
  assert.equal(cloud.config.maxTenants, 1);
  assert.equal(cloud.pool.maxLongPollHot, 1);

  const auth1 = await loginAndProvision(env, "solo@resident.test");
  assert.equal(auth1.provRes.status, 200);
  const solo = {
    browser: auth1.browser,
    portalCsrf: auth1.portalCsrf,
    tenant: auth1.provRes.json.tenant,
    host: `${auth1.provRes.json.tenant.slug}.${BASE}`,
    origin: `https://${auth1.provRes.json.tenant.slug}.${BASE}`,
  };
  await completeSso(env, solo);

  const h = await cloud.pool.acquire(solo.tenant);
  h.release();
  env.advanceClock(5_000);
  assert.deepEqual(await cloud.pool.evictIdle(now()), []);

  // 临界容量 1 打开真实 HTTP SSE 保持连接未断：纯 SSE 不应触发 503
  const sseSolo = await openRealSse(bound.port, solo);
  t.after(async () => {
    await sseSolo.close();
  });

  assert.equal(cloud.pool.getStats().occupied, 1);
  assert.equal(cloud.pool.getStats().longPollTenants, 1);
  assert.equal(cloud.pool.getStats().busy, 0);
  assert.equal(cloud.pool.isOverloaded(), false);
  assert.equal(cloud.pool.checkAdmission({ kind: "export", tenantId: solo.tenant.id }).allowed, true);
  const heavy = await cloud.pool.acquire(solo.tenant, { cost: "heavy", reason: "fts" });
  heavy.release();

  // 真实 HTTP SSE 未断时，附件上传、FTS 检索、导出均成功
  const up = await tenantOwnerReq(solo, "/api/v1/files", {
    method: "POST",
    json: { name: "solo-sse.txt", mime: "text/plain", content: "cap1-sse-ok" },
  });
  assert.ok(up.status === 200 || up.status === 201, `临界容量 1 真实 SSE 未断时上传应成功，实际 ${up.status}`);
  const fts = await tenantOwnerReq(solo, "/api/v1/threads?q=cap1");
  assert.equal(fts.status, 200);
  const exp = await solo.browser.request(PORTAL, "/api/cloud/exports", {
    method: "POST",
    json: {},
    headers: { origin: PORTAL_ORIGIN, "x-ah-cloud-csrf": solo.portalCsrf },
  });
  assert.equal(exp.status, 202, `临界容量 1 真实 SSE 未断时导出应 202，实际 ${exp.status}`);
  await waitForPendingDataJobs(solo.tenant.id);

  // 负向对照：叠加真实活动请求（purpose:'interactive'）时 busy=1 >= 1 -> 503 让路，关键动作仍受保护
  const busyReq = await cloud.pool.acquire(solo.tenant, { purpose: "interactive", reason: "http" });
  assert.equal(cloud.pool.getStats().busy, 1);
  assert.equal(cloud.pool.isOverloaded(), true);
  assert.equal(cloud.pool.checkAdmission({ kind: "export", tenantId: solo.tenant.id }).status, 503);
  await assert.rejects(
    () => cloud.pool.acquire(solo.tenant, { cost: "heavy", reason: "export" }),
    (err) => err.status === 503 && err.code === "pool_overloaded_shed"
  );
  assert.equal(cloud.pool.checkAdmission({ kind: "heartbeat", tenantId: solo.tenant.id }).allowed, true);
  busyReq.release();
  // 释放普通活动请求后（真实 SSE 仍未断）立即恢复非过载
  assert.equal(cloud.pool.getStats().busy, 0);
  assert.equal(cloud.pool.isOverloaded(), false);

  await sseSolo.close();

  // 第二户注册被拒，冷户不得挤占
  const auth2 = await loginAndProvision(env, "second@resident.test");
  assert.equal(auth2.provRes.status, 503);

  // 临界容量 1 显式传入 wakeReservedSlots=1 亦不崩溃且可正常工作
  const unitDir = makeTempWorkspace(t, "ah-cloud-cap1-unit-");
  const unitDb = createPlatformDb(unitDir);
  const u1 = insertTenant(unitDb, { id: "u-cap1-1" });
  const u2 = insertTenant(unitDb, { id: "u-cap1-2" });
  fs.mkdirSync(path.join(unitDir, "tenants", u1.id), { recursive: true });
  fs.mkdirSync(path.join(unitDir, "tenants", u2.id), { recursive: true });
  const cap1Pool = new TenantPool({
    db: unitDb,
    configDirFor: (ten) => path.join(unitDir, "tenants", ten.id),
    maxHot: 1,
    wakeReservedSlots: 1,
    autoUnload: false,
    async load() {
      return makeMockRuntime({ idle: true });
    },
  });
  t.after(async () => {
    await cap1Pool.stop();
    unitDb.close();
  });
  assert.equal(cap1Pool.wakeReservedSlots, 0);
  assert.equal(cap1Pool.interactiveSlots, 1);
  assert.equal(cap1Pool.maxLongPollHot, 1);
  const uh = await cap1Pool.acquire(u1, { purpose: "longpoll", reason: "sse" });
  assert.equal(cap1Pool.isOverloaded(), false, "纯 SSE 等待在临界容量 1 下也不应触发过载");
  const work = await cap1Pool.acquire(u1, { purpose: "interactive", reason: "http" });
  assert.equal(cap1Pool.isOverloaded(), true, "叠加实际活动请求时触发过载");
  work.release();
  assert.equal(cap1Pool.isOverloaded(), false);
  uh.release();
  await assert.rejects(
    () => cap1Pool.acquire(u2),
    (err) => err.status === 503 && err.code === "pool_at_capacity"
  );
});

test("_resolveTenantRecord string and object branches both enforce suspended, deleting, deleted, and provisioning states", async (t) => {
  const dir = makeTempWorkspace(t);
  const db = createPlatformDb(dir);

  const tActive = insertTenant(db, { id: "t-st-active", state: "active" });
  const tSuspended = insertTenant(db, { id: "t-st-suspended", state: "suspended" });
  const tDeleting = insertTenant(db, { id: "t-st-deleting", state: "deleting" });
  const tDeleted = insertTenant(db, { id: "t-st-deleted", state: "deleted" });
  const tProv = insertTenant(db, { id: "t-st-prov", state: "provisioning" });
  for (const ten of [tActive, tSuspended, tDeleting, tDeleted, tProv]) {
    fs.mkdirSync(path.join(dir, "tenants", ten.id), { recursive: true });
  }

  let loadCalls = 0;
  const pool = new TenantPool({
    db,
    configDirFor: (ten) => path.join(dir, "tenants", ten.id),
    maxHot: 4,
    autoUnload: false,
    async load() {
      loadCalls += 1;
      return makeMockRuntime({ idle: true });
    },
  });
  t.after(async () => {
    await pool.stop();
    db.close();
  });

  // 1) 冷态下字符串分支与对象分支（含调用方持有过期 state:'active' 的对象）均在开库前拒绝
  const cases = [
    { tenant: tSuspended, status: 403, code: "tenant_suspended" },
    { tenant: tDeleting, status: 410, code: "tenant_not_active" },
    { tenant: tDeleted, status: 410, code: "tenant_not_active" },
    { tenant: tProv, status: 403, code: "tenant_not_active" },
  ];

  for (const c of cases) {
    await assert.rejects(
      () => pool.acquire(c.tenant.id),
      (err) => err.status === c.status && err.code === c.code,
      `string acquire(${c.tenant.id}) must reject with ${c.status}/${c.code}`
    );
    await assert.rejects(
      () => pool.acquire({ id: c.tenant.id, state: c.tenant.state }),
      (err) => err.status === c.status && err.code === c.code,
      `object acquire(${c.tenant.id}, state=${c.tenant.state}) must reject`
    );
    await assert.rejects(
      () => pool.acquire({ id: c.tenant.id, state: "active" }),
      (err) => err.status === c.status && err.code === c.code,
      `stale-active object acquire(${c.tenant.id}) must respect DB state`
    );
  }
  assert.equal(loadCalls, 0, "所有冻结/删除/准备中状态必须在 load() 前拦截");

  // 2) 已热租户随后在平台库转为 suspended / deleting / deleted，字符串与对象分支均不得再放行热句柄
  const hActive = await pool.acquire(tActive.id);
  hActive.release();
  assert.equal(loadCalls, 1);
  assert.equal(pool.getTenantStatus(tActive.id).state, "hot");

  db.prepare("UPDATE tenants SET state = 'suspended' WHERE id = ?").run(tActive.id);
  await assert.rejects(
    () => pool.acquire(tActive.id),
    (err) => err.status === 403 && err.code === "tenant_suspended"
  );
  await assert.rejects(
    () => pool.acquire({ id: tActive.id, state: "active" }),
    (err) => err.status === 403 && err.code === "tenant_suspended"
  );

  db.prepare("UPDATE tenants SET state = 'deleting' WHERE id = ?").run(tActive.id);
  await assert.rejects(
    () => pool.acquire(tActive.id),
    (err) => err.status === 410 && err.code === "tenant_not_active"
  );
  await assert.rejects(
    () => pool.acquire({ id: tActive.id, state: "active" }),
    (err) => err.status === 410 && err.code === "tenant_not_active"
  );

  db.prepare("UPDATE tenants SET state = 'deleted' WHERE id = ?").run(tActive.id);
  await assert.rejects(
    () => pool.acquire(tActive.id),
    (err) => err.status === 410 && err.code === "tenant_not_active"
  );
  await assert.rejects(
    () => pool.acquire({ id: tActive.id, state: "active" }),
    (err) => err.status === 410 && err.code === "tenant_not_active"
  );
});
