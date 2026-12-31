// #75 托管嵌入模式的独立对抗性契约测试。仅用临时目录、合成数据与回环端口。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const MiB = 1024 * 1024;
const FAR_FUTURE = () => Date.now() + 24 * 3600 * 1000;
const rand = () => crypto.randomBytes(18).toString("base64url");
const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(fn, message, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(20);
  }
  assert.fail(message);
}

function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function makePolicy() {
  const session = rand();
  const csrfToken = rand();
  const calls = { login: 0, logout: 0 };
  return {
    session,
    csrfToken,
    cookie: `t_sess=${session}`,
    calls,
    policy: {
      async resolveOwner(req) {
        const cookies = String(req.headers.cookie || "").split(/;\s*/);
        return cookies.includes(`t_sess=${session}`)
          ? { id: "owner", kind: "owner", authenticated: true, viaCookie: true, csrfToken }
          : null;
      },
      beginLogin(_req, res) {
        calls.login += 1;
        res.writeHead(303, { Location: "https://portal.invalid/login" });
        res.end();
      },
      logout(_req, res) {
        calls.logout += 1;
        res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "t_sess=; Max-Age=0; Path=/" });
        res.end('{"ok":true}');
      },
    },
  };
}

// node:test 的 after 钩子按注册顺序执行；资源须逆序释放（先停运行时，再删目录、关监听器）。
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

// 宿主：一个监听器按固定 Host 分发给多个运行时。
async function startGateway(t) {
  const routes = new Map();
  const errors = [];
  const server = http.createServer((req, res) => {
    const rt = routes.get(req.headers.host);
    if (!rt) {
      res.writeHead(421);
      res.end();
      return;
    }
    Promise.resolve()
      .then(() => rt.handleHttpRequest(req, res))
      .catch((err) => {
        errors.push(err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  defer(t, () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { server, routes, errors, port: server.address().port };
}

function openRequest(port, host, method, urlPath, headers = {}) {
  const req = http.request({
    host: "127.0.0.1",
    port,
    method,
    path: urlPath,
    headers: { host, ...headers },
    agent: false,
  });
  const response = new Promise((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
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
    });
  });
  response.catch(() => {});
  return { req, response };
}

function send(port, host, method, urlPath, { headers = {}, body } = {}) {
  const payload =
    body === undefined ? null : Buffer.isBuffer(body) || typeof body === "string" ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
  const extra = payload
    ? { "content-length": payload.length, ...(typeof body === "object" && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}) }
    : {};
  const { req, response } = openRequest(port, host, method, urlPath, { ...extra, ...headers });
  req.end(payload);
  return within(response, 15_000, `请求超时: ${method} ${urlPath}`);
}

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i75-"));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const bootHosted = ({ configDir, publicUrl, hostedPolicy, ...rest }) =>
  startHubRuntime({ configDir, hosted: true, publicUrl, env: {}, hostedPolicy, withDeviceDaemon: false, logger: quiet, ...rest });

async function makeTenant(t, gateway, label, { configDir } = {}) {
  const dir = configDir || tempDir(t);
  const host = `${label}.hub.invalid`;
  const publicUrl = `https://${host}`;
  const auth = makePolicy();
  const rt = await bootHosted({ configDir: dir, publicUrl, hostedPolicy: auth.policy });
  gateway.routes.set(host, rt);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await within(Promise.resolve(rt.stop()), 10_000, `stop() 超时: ${label}`);
  };
  defer(t, stop);
  const ownerHeaders = { cookie: auth.cookie, origin: publicUrl, "x-ah-csrf": auth.csrfToken };
  const owner = (method, urlPath, opts = {}) =>
    send(gateway.port, host, method, urlPath, { ...opts, headers: { ...ownerHeaders, ...(opts.headers || {}) } });
  const bearer = (token, method, urlPath, opts = {}) =>
    send(gateway.port, host, method, urlPath, { ...opts, headers: { authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  return { rt, dir, host, publicUrl, auth, stop, owner, bearer, ownerHeaders };
}

// 直接写本户 store：夹具需要确定性地拿到 HTTP 令牌，不依赖平台模板的接入方式。
function addAgent(tenant, id, role) {
  const { token } = tenant.rt.store.createAgent({ id, kind: "cloud", name: id, role, platform: "generic", issueToken: true });
  assert.ok(token, `${id} 未取得合成 Agent 令牌`);
  return token;
}

async function dispatch(tenant, title, extra = {}) {
  const res = await tenant.owner("POST", "/api/v1/tasks", { body: { to: "writer", title, input_text: title, ...extra } });
  assert.ok(res.status < 300, `派单失败: ${res.status} ${res.text}`);
  return res.json.tasks[0];
}

async function seedTenant(t, gateway, label, opts) {
  const tenant = await makeTenant(t, gateway, label, opts);
  tenant.museToken = addAgent(tenant, "muse", "leader");
  tenant.writerToken = addAgent(tenant, "writer", "worker");
  tenant.rt.store.upsertDevice({ id: "laptop", name: "laptop", platform: "darwin", transport: "longpoll" });
  return tenant;
}

const upload = (tenant, buffer, headers = {}) =>
  tenant.owner("POST", "/api/v1/files", {
    body: buffer,
    headers: { "content-type": "application/octet-stream", "x-file-name": "a.bin", ...headers },
  });

const listFiles = (dir) => {
  const root = path.join(dir, "files");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
};

// ---------- 装配 ----------

test("#75 装配: hosted 不监听、不写本机运行信息、不生成机主口令、不起设备守护", { timeout: 30_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  for (const name of ["handleHttpRequest", "isIdle", "drain", "stop"]) {
    assert.equal(typeof a.rt[name], "function", `缺少 ${name}`);
  }
  assert.ok(!a.rt.server?.listening, "hosted 不得自行监听");
  assert.ok(!a.rt.deviceDaemon, "hosted 不得创建 DeviceDaemon");
  assert.ok(!a.rt.ownerToken, "hosted 不得持有机主静态口令");
  assert.equal(fs.existsSync(path.join(a.dir, "hub_runtime.json")), false);
  const appEnv = path.join(a.dir, "app.env");
  if (fs.existsSync(appEnv)) assert.doesNotMatch(fs.readFileSync(appEnv, "utf8"), /AH_API_TOKEN=\S/);
  assert.equal(a.rt.store.stmt("SELECT COUNT(*) AS n FROM devices").get().n, 0, "不得登记宿主机设备");
});

test("#75 装配: 缺策略或要求本机守护时，在开库前失败", { timeout: 30_000 }, async (t) => {
  const cases = [
    ["缺 hostedPolicy", { hostedPolicy: undefined }],
    ["缺 resolveOwner", { hostedPolicy: { beginLogin() {}, logout() {} } }],
    ["开启本机守护", { hostedPolicy: makePolicy().policy, withDeviceDaemon: true }],
  ];
  for (const [label, override] of cases) {
    const dir = tempDir(t);
    let rt;
    await assert.rejects(async () => {
      rt = await bootHosted({ configDir: dir, publicUrl: "https://x.hub.invalid", ...override });
    }, `${label} 应当拒绝启动`);
    await rt?.stop();
    assert.equal(fs.existsSync(path.join(dir, "hub.db")), false, `${label}: 失败前不得开库`);
  }
});

// ---------- 隔离 ----------

test("#75 隔离: 两户同名助手/设备/context_id，数据、令牌、Cookie、public URL 不串", { timeout: 60_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  const b = await seedTenant(t, gateway, "b");
  const contextId = "ctx-shared";
  const taskA = await dispatch(a, "SECRET-ALPHA", { context_id: contextId });
  const taskB = await dispatch(b, "SECRET-BRAVO", { context_id: contextId });

  for (const [self, mine, theirs, theirTask] of [
    [a, "SECRET-ALPHA", "SECRET-BRAVO", taskB],
    [b, "SECRET-BRAVO", "SECRET-ALPHA", taskA],
  ]) {
    for (const urlPath of ["/api/v1/tasks", `/api/v1/tasks?context_id=${contextId}`, "/api/v1/state"]) {
      const res = await self.owner("GET", urlPath);
      assert.equal(res.status, 200, `${urlPath}: ${res.text}`);
      assert.ok(res.text.includes(mine), `${urlPath} 应含本户任务`);
      assert.ok(!res.text.includes(theirs), `${urlPath} 泄露他户任务`);
    }
    assert.equal((await self.owner("GET", `/api/v1/tasks/${theirTask.id}`)).status, 404);
  }

  assert.equal((await b.bearer(a.writerToken, "GET", "/api/v1/tasks")).status, 401, "他户 Agent 令牌必须无效");
  const crossCookie = await send(gateway.port, b.host, "GET", "/api/v1/tasks", { headers: { cookie: a.auth.cookie } });
  assert.equal(crossCookie.status, 401, "他户 Cookie 必须无效");

  // 伪造转发头不得改变固定的租户 public URL。
  for (const self of [a, b]) {
    const meta = await send(gateway.port, self.host, "GET", "/.well-known/oauth-protected-resource", {
      headers: { "x-forwarded-host": "evil.invalid", "x-forwarded-proto": "http", forwarded: "host=evil.invalid" },
    });
    assert.equal(meta.status, 200, meta.text);
    assert.ok(meta.text.includes(self.publicUrl));
    assert.ok(!meta.text.includes("evil.invalid"));
  }
  assert.deepEqual(gateway.errors, []);
});

test("#75 隔离: 同一监听器停甲，乙在途长轮询/派单/终态不受影响，甲重开可取回", { timeout: 60_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  const b = await seedTenant(t, gateway, "b");
  const taskA = await dispatch(a, "A-before-stop");

  const poll = (tenant, timeout) =>
    tenant.bearer(tenant.writerToken, "GET", `/api/v1/agents/writer/poll?since=${tenant.rt.broker.currentSeq()}&timeout=${timeout}`);
  const pollB = poll(b, 10);
  await delay(150);

  await a.stop();
  assert.ok(gateway.server.listening, "stop() 不得关闭宿主监听器");

  const after = await a.owner("GET", "/api/v1/tasks").catch((err) => ({ status: 0, text: String(err) }));
  assert.ok(after.status === 0 || after.status >= 400, `停止后的甲不得继续服务: ${after.status}`);

  const taskB = await dispatch(b, "B-after-stop-a");
  const woke = await pollB;
  assert.equal(woke.status, 200, woke.text);
  assert.ok(woke.text.includes(taskB.id), "乙的长轮询应被本户派单唤醒");

  const claim = await b.bearer(b.writerToken, "POST", `/api/v1/tasks/${taskB.id}/claim`, { body: {} });
  assert.equal(claim.status, 200, claim.text);
  const done = await b.bearer(b.writerToken, "POST", `/api/v1/tasks/${taskB.id}/complete`, {
    body: { claim_token: claim.json.task.claim_token, summary: "ok" },
  });
  assert.equal(done.status, 200, done.text);
  assert.equal(b.rt.store.getTask(taskB.id).state, "completed");

  const reopened = await makeTenant(t, gateway, "a", { configDir: a.dir });
  const got = await reopened.owner("GET", `/api/v1/tasks/${taskA.id}`);
  assert.equal(got.status, 200, got.text);
  assert.ok(got.text.includes("A-before-stop"));
  assert.ok(!got.text.includes("B-after-stop-a"));
  assert.deepEqual(gateway.errors, []);
});

// ---------- 认证 ----------

test("#75 认证: 显式无效 Authorization 不回退到有效机主 Cookie", { timeout: 30_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  assert.equal((await a.owner("GET", "/api/v1/tasks")).status, 200, "对照组: 仅 Cookie 应可用");

  const bad = [
    "Bearer wrong-token",
    "Bearer ah_oa_forged",
    "Bearer",
    "Bearer ",
    "",
    "Basic b3duZXI6b3duZXI=",
    "Token abc",
    a.auth.session,
  ];
  for (const value of bad) {
    for (const [method, urlPath, body] of [
      ["GET", "/api/v1/tasks", undefined],
      ["POST", "/api/v1/tasks", { to: "writer", title: "fallback-probe", input_text: "x" }],
    ]) {
      const res = await a.owner(method, urlPath, { body, headers: { authorization: value } });
      assert.equal(res.status, 401, `Authorization=${JSON.stringify(value)} ${method} 得到 ${res.status}`);
    }
    const sess = await a.owner("GET", "/api/v1/auth/session", { headers: { authorization: value } });
    assert.notEqual(sess.json?.authenticated, true, `session 探针对 ${JSON.stringify(value)} 回退到了 Cookie`);
  }
  assert.ok(!(await a.owner("GET", "/api/v1/tasks")).text.includes("fallback-probe"));

  // 有效 Agent 令牌叠加机主 Cookie 时，只能拿到 Agent 权限。
  const mixed = await a.owner("POST", "/api/v1/agents", {
    body: { id: "escalated", name: "escalated" },
    headers: { authorization: `Bearer ${a.writerToken}` },
  });
  assert.equal(mixed.status, 403, mixed.text);
});

test("#75 认证: Cookie 写操作要求精确 Origin 与 X-AH-CSRF", { timeout: 30_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  const b = await makeTenant(t, gateway, "b");
  const base = { cookie: a.auth.cookie, origin: a.publicUrl, "x-ah-csrf": a.auth.csrfToken };
  const variants = {
    缺CSRF: { ...base, "x-ah-csrf": undefined },
    错CSRF: { ...base, "x-ah-csrf": "wrong" },
    他户CSRF: { ...base, "x-ah-csrf": b.auth.csrfToken },
    缺Origin: { ...base, origin: undefined },
    nullOrigin: { ...base, origin: "null" },
    他户Origin: { ...base, origin: b.publicUrl },
    后缀Origin: { ...base, origin: `${a.publicUrl}.evil.invalid` },
    降级协议: { ...base, origin: a.publicUrl.replace("https:", "http:") },
  };
  for (const [label, raw] of Object.entries(variants)) {
    const headers = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));
    const res = await send(gateway.port, a.host, "POST", "/api/v1/agents", {
      headers,
      body: { id: "csrf-probe", name: "csrf-probe" },
    });
    assert.equal(res.status, 403, `${label}: ${res.status} ${res.text}`);
  }
  assert.equal(a.rt.store.getAgent("csrf-probe"), null);
  const accepted = await send(gateway.port, a.host, "POST", "/api/v1/agents", {
    headers: base,
    body: { id: "csrf-probe", name: "csrf-probe" },
  });
  assert.ok(accepted.status < 300, `对照组: 正确 Origin + CSRF 应放行: ${accepted.status} ${accepted.text}`);
});

test("#75 认证: 静态机主口令、旧会话、平台环境秘密在 hosted 全部无效且不泄露", { timeout: 30_000 }, async (t) => {
  const sentinel = `ah_owner_SENTINEL_${rand()}`;
  const keys = ["AH_API_TOKEN", "AH_PUBLIC_URL", "AH_WEBHOOK_URL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.AH_API_TOKEN = sentinel;
  process.env.AH_PUBLIC_URL = "https://platform-SENTINEL.invalid";
  delete process.env.AH_WEBHOOK_URL;
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const gateway = await startGateway(t);
  const dir = tempDir(t);
  const fileToken = `ah_owner_FILE_${rand()}`;
  fs.writeFileSync(path.join(dir, "app.env"), `AH_API_TOKEN=${fileToken}\n`, { mode: 0o600 });
  const a = await makeTenant(t, gateway, "a", { configDir: dir });
  const anon = (method, urlPath, opts) => send(gateway.port, a.host, method, urlPath, opts);

  for (const token of [sentinel, fileToken]) {
    assert.equal((await anon("GET", "/api/v1/tasks", { headers: { authorization: `Bearer ${token}` } })).status, 401);
    const login = await anon("POST", "/api/v1/auth/login", { body: { token }, headers: { origin: a.publicUrl } });
    assert.notEqual(login.json?.authenticated, true, "静态口令不得换取会话");
    assert.doesNotMatch(String(login.headers["set-cookie"] || ""), /ah_session=[^;]+/);
    const oldCookie = crypto.createHmac("sha256", token).update("x").digest("hex");
    assert.equal((await anon("GET", "/api/v1/tasks", { headers: { cookie: `ah_session=${oldCookie}` } })).status, 401);
  }

  for (const urlPath of [
    "/api/v1/auth/session",
    "/api/v1/state",
    "/api/v1/admin/settings",
    "/api/v1/templates",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
  ]) {
    const res = await a.owner("GET", urlPath);
    const dump = res.text + JSON.stringify(res.headers);
    assert.ok(!dump.includes("SENTINEL"), `${urlPath} 泄露平台环境哨兵`);
    assert.ok(!dump.includes(fileToken), `${urlPath} 泄露配置内口令`);
  }
});

test("#75 认证: hosted 机主也不能用回环登录与宿主机接口", { timeout: 30_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");

  // 伪装成最理想的回环请求形态：Host 为 127.0.0.1:port。
  const loopHost = `127.0.0.1:${gateway.port}`;
  gateway.routes.set(loopHost, a.rt);

  const probes = [
    ["GET", "/api/v1/local-node"],
    ["GET", "/api/v1/local-node/status"],
    ["GET", "/api/v1/local-node/workers"],
    ["GET", "/api/v1/local-node/doctor"],
    ["POST", "/api/v1/local-node/workers", {}],
    ["GET", "/local-api/v1/status"],
    ["POST", "/api/v1/auth/loopback-login-code", {}],
    ["GET", "/api/v1/worker-presets?refresh=1"],
    ["POST", "/api/v1/devices/laptop/workers/scan", {}],
    ["POST", "/api/v1/devices/laptop/refresh-capabilities", {}],
    ["POST", "/api/v1/devices/laptop/workers/writer/probe-models", {}],
    ["POST", "/api/v1/devices/laptop/workers/writer/workspace-root", { mode: "default" }],
    ["POST", "/api/v1/devices/laptop/settings", {}],
    ["POST", "/api/v1/devices", { id: "legacy", name: "legacy" }],
    ["POST", "/api/v1/devices/laptop/rotate-token", {}],
  ];
  const allowed = [];
  for (const [method, urlPath, body] of probes) {
    for (const host of [a.host, loopHost]) {
      const origin = host === loopHost ? `http://${loopHost}` : a.publicUrl;
      const res = await send(gateway.port, host, method, urlPath, {
        headers: { ...a.ownerHeaders, origin, "x-ah-local-csrf": a.auth.csrfToken },
        body,
      });
      if (res.status < 400) allowed.push(`${method} ${urlPath} via ${host} -> ${res.status}`);
    }
  }
  assert.deepEqual(allowed, [], "这些宿主/旧发证入口在 hosted 仍可用");

  const login = await send(gateway.port, loopHost, "GET", "/?login=abc&next=local-node");
  assert.doesNotMatch(String(login.headers["set-cookie"] || ""), /ah_session=[^;]+/);
  assert.equal(a.rt.issueLoopbackLoginCode ? typeof a.rt.issueLoopbackLoginCode : "absent", "absent", "hosted 不应暴露回环码签发");
});

async function requestApproval(t, opts) {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a", opts);
  const task = await dispatch(a, "needs approval");
  const claim = await a.bearer(a.writerToken, "POST", `/api/v1/tasks/${task.id}/claim`, { body: {} });
  const asked = await a.bearer(a.writerToken, "POST", `/api/v1/tasks/${task.id}/auth`, {
    body: { claim_token: claim.json.task.claim_token, reason: "synthetic" },
  });
  assert.equal(asked.status, 200, asked.text);
  const link = a.rt.approvalLinks.issueForTask(task.id);
  assert.ok(link, "auth-required 任务应可签发审批链接令牌");
  const state = () => a.rt.store.getTask(task.id).state;
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const ownerPost = () =>
    send(gateway.port, a.host, "POST", `/approve/${link.token}`, {
      headers: { ...form, cookie: a.auth.cookie, origin: a.publicUrl },
      body: new URLSearchParams({ decision: "approve", csrf_token: a.auth.csrfToken }).toString(),
    });
  return { gateway, a, link, state, form, ownerPost };
}

test("#75 认证: 审批短链默认关闭时，本户机主经短链也不能放行", { timeout: 30_000 }, async (t) => {
  const { a, state, ownerPost } = await requestApproval(t);
  assert.equal(a.rt.approvalLinks.isEnabled(), false);
  const res = await ownerPost();
  assert.equal(res.status, 404, res.text);
  assert.equal(state(), "auth-required");
});

test("#75 认证: 审批短链启用后，无本户登录机主时不能放行", { timeout: 30_000 }, async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "app.env"), "AH_APPROVAL_LINKS=1\n", { mode: 0o600 });
  const { gateway, a, link, state, form, ownerPost } = await requestApproval(t, { configDir: dir });
  assert.equal(a.rt.approvalLinks.isEnabled(), true, "租户 app.env 应能启用审批链接");
  const b = await makeTenant(t, gateway, "b");
  for (const headers of [form, { ...form, cookie: b.auth.cookie, origin: a.publicUrl }]) {
    const res = await send(gateway.port, a.host, "POST", `/approve/${link.token}`, { headers, body: "decision=approve" });
    assert.ok([303, 401, 403].includes(res.status), `匿名/他户应被认证拒绝: ${res.status}`);
    assert.equal(state(), "auth-required", "匿名/他户不得放行");
  }
  // 对照组: 链接本身有效，本户机主携带 CSRF 可放行，上面的拒绝才有意义。
  const decided = await ownerPost();
  assert.equal(decided.status, 200, decided.text);
  assert.notEqual(state(), "auth-required", "本户机主应能放行");
});

// ---------- 附件配额 ----------

async function fillTo95MiB(tenant) {
  for (let i = 0; i < 9; i += 1) await tenant.rt.fileStore.put({ buffer: Buffer.alloc(10 * MiB), name: `f${i}` });
  await tenant.rt.fileStore.put({ buffer: Buffer.alloc(5 * MiB), name: "half" });
}

const is413 = (err) => err?.statusCode === 413;

test("#75 配额: 单文件 10 MiB 硬限不受调用参数与环境放宽", { timeout: 60_000 }, async (t) => {
  const saved = process.env.AH_FILE_MAX_BYTES;
  process.env.AH_FILE_MAX_BYTES = String(512 * MiB);
  t.after(() => {
    if (saved === undefined) delete process.env.AH_FILE_MAX_BYTES;
    else process.env.AH_FILE_MAX_BYTES = saved;
  });
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  const big = Buffer.alloc(10 * MiB + 1);
  await assert.rejects(async () => a.rt.fileStore.put({ buffer: big, name: "big" }), is413);
  await assert.rejects(
    async () => a.rt.fileStore.putFromStream((async function* () { yield big; })(), { name: "big", maxBytes: 512 * MiB }),
    is413,
  );
  const res = await upload(a, big);
  assert.equal(res.status, 413, res.text);
  assert.deepEqual(listFiles(a.dir), []);
});

test("#75 配额: 两路并发上传抢最后额度，只能成功一路且不超 100 MiB", { timeout: 90_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  await fillTo95MiB(a);
  // 分别覆盖带 Content-Length 与 chunked；两路都先发半截，保证预留窗口重叠。
  for (const chunked of [false, true]) {
    const half = Buffer.alloc(2 * MiB);
    const streams = [0, 1].map((i) => {
      const s = openRequest(gateway.port, a.host, "POST", "/api/v1/files", {
        ...a.ownerHeaders,
        "content-type": "application/octet-stream",
        "x-file-name": `race-${chunked}-${i}.bin`,
        ...(chunked ? { "transfer-encoding": "chunked" } : { "content-length": 4 * MiB }),
      });
      s.req.write(half);
      return s;
    });
    await delay(300);
    for (const s of streams) {
      if (!s.req.destroyed && !s.req.writableEnded) s.req.end(half);
    }
    const results = await Promise.all(
      streams.map((s) => within(s.response, 15_000, "上传无响应").catch((err) => ({ status: 0, text: err.message }))),
    );
    const ok = results.filter((r) => r.status === 201);
    assert.equal(ok.length, 1, `chunked=${chunked}: ${results.map((r) => r.status)}`);
    const total = a.rt.store.stmt("SELECT COALESCE(SUM(size),0) AS n FROM files").get().n;
    assert.ok(total <= 100 * MiB, `实耗 ${total} 超限`);
    assert.equal(listFiles(a.dir).filter((n) => n.includes(".tmp")).length, 0);
    a.rt.fileStore.delete(ok[0].json.file.id);
  }
});

test("#75 配额: 断流释放预留且清理临时文件", { timeout: 90_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  await fillTo95MiB(a);
  const before = listFiles(a.dir).length;
  for (let i = 0; i < 3; i += 1) {
    const s = openRequest(gateway.port, a.host, "POST", "/api/v1/files", {
      ...a.ownerHeaders,
      "content-type": "application/octet-stream",
      "x-file-name": "broken.bin",
      "content-length": 4 * MiB,
    });
    s.req.write(Buffer.alloc(MiB));
    await eventually(() => listFiles(a.dir).length === before + 1, "断流前应已建立临时文件");
    s.req.destroy();
    await eventually(() => listFiles(a.dir).length === before, "断流后遗留临时文件");
  }
  const res = await upload(a, Buffer.alloc(4 * MiB));
  assert.equal(res.status, 201, `预留未释放: ${res.status} ${res.text}`);
});

test("#75 配额: staged 预留计入额度、丢弃后释放；一户超限不影响另一户", { timeout: 90_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  const b = await makeTenant(t, gateway, "b");
  await fillTo95MiB(a);
  const staged = await a.rt.fileStore.stageBlob({ buffer: Buffer.alloc(4 * MiB), name: "s1" });
  await assert.rejects(async () => a.rt.fileStore.stageBlob({ buffer: Buffer.alloc(4 * MiB), name: "s2" }), is413);
  await a.rt.fileStore.discardStagedBlob(staged);
  const again = await a.rt.fileStore.stageBlob({ buffer: Buffer.alloc(4 * MiB), name: "s3" });
  await a.rt.fileStore.discardStagedBlob(again);

  assert.equal((await upload(a, Buffer.alloc(6 * MiB))).status, 413);
  assert.equal((await upload(b, Buffer.alloc(6 * MiB))).status, 201);
});

test("#75 配额: 主机可用盘低于 1.5 GiB 时返回 507，心跳类读接口仍可用", { timeout: 30_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await makeTenant(t, gateway, "a");
  const low = { type: 0, bsize: 4096, blocks: 1_000_000, bfree: 1000, bavail: 1000, files: 1000, ffree: 1000 };
  const mocks = [
    t.mock.method(fs, "statfsSync", () => low),
    t.mock.method(fs.promises, "statfs", async () => low),
    t.mock.method(fs, "statfs", (_p, opts, cb) => (cb || opts)(null, low)),
  ];
  syncBuiltinESMExports();
  t.after(() => {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  });
  const res = await upload(a, Buffer.alloc(1024));
  assert.equal(res.status, 507, `${res.status} ${res.text} (若磁盘探测走注入接口需联调)`);
  assert.deepEqual(listFiles(a.dir), []);
  assert.equal((await a.owner("GET", "/api/v1/tasks")).status, 200);
});

// ---------- 卸载计时 ----------

test("#75 卸载: 长轮询、SSE、半截上传、未终态任务都阻止 isIdle", { timeout: 60_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  const idle = () => a.rt.isIdle(FAR_FUTURE());
  assert.equal(typeof idle(), "boolean", "isIdle 应返回布尔值");
  await eventually(() => idle() === true, "无在途操作时应空闲");

  const holds = {
    长轮询: () => {
      const s = openRequest(gateway.port, a.host, "GET", `/api/v1/agents/writer/poll?since=${a.rt.broker.currentSeq()}&timeout=30`, {
        authorization: `Bearer ${a.writerToken}`,
      });
      s.req.end();
      return s;
    },
    SSE: () => {
      const s = openRequest(gateway.port, a.host, "GET", "/api/v1/events", { ...a.ownerHeaders, accept: "text/event-stream" });
      s.req.end();
      return s;
    },
    半截上传: () => {
      const s = openRequest(gateway.port, a.host, "POST", "/api/v1/files", {
        ...a.ownerHeaders,
        "content-type": "application/octet-stream",
        "content-length": 1024,
      });
      s.req.write(Buffer.alloc(10));
      return s;
    },
    半截JSON请求体: () => {
      const s = openRequest(gateway.port, a.host, "POST", "/api/v1/tasks", {
        ...a.ownerHeaders,
        "content-type": "application/json",
        "content-length": 100,
      });
      s.req.write('{"to":');
      return s;
    },
  };
  for (const [label, hold] of Object.entries(holds)) {
    const s = hold();
    await delay(150);
    assert.equal(idle(), false, `${label} 在途时不得判空闲`);
    s.req.destroy();
    await eventually(() => idle() === true, `${label} 断开后引用未释放`);
  }

  await dispatch(a, "pending work");
  await delay(100);
  assert.equal(idle(), false, "存在 submitted 任务时不得判空闲");
});

test("#75 卸载: drain 后拒新请求并结束在途长连，stop 可并发重复调用", { timeout: 60_000 }, async (t) => {
  const gateway = await startGateway(t);
  const a = await seedTenant(t, gateway, "a");
  const s = openRequest(gateway.port, a.host, "GET", `/api/v1/agents/writer/poll?since=${a.rt.broker.currentSeq()}&timeout=30`, {
    authorization: `Bearer ${a.writerToken}`,
  });
  s.req.end();
  await delay(150);

  await within(Promise.resolve(a.rt.drain()), 8_000, "drain() 被长轮询卡住");
  await within(s.response.catch(() => null), 8_000, "drain 后长轮询仍挂起");
  const late = await a.owner("POST", "/api/v1/tasks", { body: { to: "writer", title: "late", input_text: "x" } });
  assert.ok(late.status >= 400, `drain 后仍接受新写入: ${late.status}`);

  await within(Promise.all([a.rt.stop(), a.rt.stop()]), 10_000, "并发 stop() 超时");
  await a.rt.stop();
  const afterStop = await a.owner("GET", "/api/v1/tasks");
  assert.ok(afterStop.status >= 400 && afterStop.status !== 500, `stop 后应明确拒绝: ${afterStop.status}`);
  assert.deepEqual(gateway.errors, []);
});

test("#75 卸载: 反复开关不累积进程级监听器与计时器", { timeout: 90_000 }, async (t) => {
  const dir = tempDir(t);
  const count = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout" || r === "FSReqCallback").length;
  const listeners = () => process.eventNames().reduce((n, e) => n + process.listenerCount(e), 0);
  const cycle = async () => {
    const rt = await bootHosted({ configDir: dir, publicUrl: "https://c.hub.invalid", hostedPolicy: makePolicy().policy });
    await rt.stop();
  };
  await cycle();
  await delay(100);
  const baseline = { timers: count(), listeners: listeners() };
  for (let i = 0; i < 20; i += 1) await cycle();
  await delay(200);
  assert.ok(count() <= baseline.timers + 1, `活动计时器 ${baseline.timers} -> ${count()}`);
  assert.equal(listeners(), baseline.listeners);
});
