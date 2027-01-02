import { pairTestDevice } from "./pair-fixture.mjs";
// Issue #197 Phase 1 + Phase 2 红队对抗测试（T3 原生 MCP 通道）。
// 约定：真实缺陷按“应当满足的正确契约”断言，当前实现下会失败（用例名以 [BUG P0/P1/P2] 标注）；
// 已通过的防线保留为绿测（用例名以 [OK] 标注）。零外部依赖，仅用 node:test。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import util from "node:util";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runT3WorkersAuth } from "../src/cli/workers.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { enrichWorkerSyncEntry, resolveWorkerSteerMode } from "../src/core/cli-catalog.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { resolveDeviceSyncWorkers } from "../src/core/device-sync.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { buildWorkerThinkingCommand } from "../src/core/receipt.mjs";
import {
  authorizeT3Mcp,
  getValidT3McpCredential,
  inspectT3McpStatus,
  mintT3PairingCode,
  readLiveT3RuntimeState,
  revokeT3PairingCode,
  writeT3McpCredential,
} from "../src/core/t3-mcp-auth.mjs";
import { T3McpClient, T3McpTransport, buildT3McpModelSelection } from "../src/core/t3-mcp-transport.mjs";
import { escapeHtml } from "../src/web/markdown.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const OWNER_TOKEN = "t3_adv_owner";
const SECRET = "tok_ADV_SECRET_0123456789";

const tmpDirs = [];
function mkTmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

// 失败用例不得把整套测试挂死：超过期限直接抛错。
async function withDeadline(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DEADLINE: " + label + " 超过 " + ms + "ms 仍未完成")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error("Timed out waiting for " + label);
}

function mkErr(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(mkErr("aborted", "ABORT_ERR"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(mkErr("aborted", "ABORT_ERR"));
      },
      { once: true }
    );
  });
}

// ---------------------------------------------------------------------------
// transport 层的假 MCP 客户端：只记录调用，行为由 handlers 决定。
// ---------------------------------------------------------------------------
const WS = mkTmp("ah-adv-ws-");

function fakeClient(handlers = {}) {
  const calls = [];
  const base = {
    t3_project_list: async () => ({ projects: [{ id: "p1", workspaceRoot: WS }], nextCursor: null }),
    t3_project_create: async (a) => ({ id: "p_new", workspaceRoot: a.workspaceRoot }),
    t3_thread_launch: async () => ({ threadId: "thr1", runId: "r1" }),
    t3_thread_send: async (a) => ({ threadId: a.threadId, runId: "r1", delivery: "steered" }),
    t3_thread_wait: async (a) => ({ threadId: a.threadId, runId: a.runId, status: "completed", timedOut: false }),
    t3_thread_read: async () => ({
      thread: { threadId: "thr1", status: "completed", link: "l", pendingRequestCount: 0 },
      items: [{ type: "assistant_message", text: "done" }],
    }),
    t3_thread_interrupt: async () => ({ status: "interrupt_requested" }),
    t3_pending_request: async () => ({ requestIds: [] }),
    ...handlers,
  };
  return {
    calls,
    async callTool(name, args = {}, opts = {}) {
      calls.push({ name, args, mode: args?.mode, opts });
      const h = base[name];
      if (!h) throw mkErr("no handler " + name, "no_handler");
      return await h(args, opts, calls);
    },
  };
}
const sends = (client, mode) => client.calls.filter((c) => c.name === "t3_thread_send" && (!mode || c.args.mode === mode));
const interrupts = (client) => client.calls.filter((c) => c.name === "t3_thread_interrupt");

// ===========================================================================
// 1. 安全与凭据防线
// ===========================================================================

function writeRuntime(homeDir, origin, { pid = process.pid, baseRel = ".t3" } = {}) {
  const dir = path.join(homeDir, baseRel, "userdata");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "server-runtime.json"), JSON.stringify({ version: 1, pid, origin, port: 1, serverVersion: "x" }));
}

function oauthFetchStub({ origin = "http://127.0.0.1:1", meta = {}, log = [], tokenBodies = [] } = {}) {
  const j = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return async (url, opts = {}) => {
    const u = String(url);
    log.push({ url: u, opts });
    if (u.endsWith("/.well-known/oauth-protected-resource/mcp")) return j(200, { resource: origin + "/mcp" });
    if (u.endsWith("/.well-known/oauth-authorization-server")) {
      return j(200, {
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        registration_endpoint: origin + "/oauth/register",
        ...meta,
      });
    }
    if (u.endsWith("/register")) return j(201, { client_id: "cid_adv" });
    if (u.endsWith("/token")) {
      tokenBodies.push(String(opts.body || ""));
      return j(200, { access_token: SECRET, expires_in: 3600, scope: "s" });
    }
    return j(404, {});
  };
}

function authEnv() {
  const homeDir = mkTmp("ah-adv-home-");
  const configDir = mkTmp("ah-adv-cfg-");
  writeRuntime(homeDir, "http://127.0.0.1:1");
  return { homeDir, configDir };
}

test("[BUG P1] OAuth 回调页对 error / error_description 反射型 XSS（未转义写入 HTML）", async () => {
  const { homeDir, configDir } = authEnv();
  const payloadErr = "<script>alert(1)</script>";
  const payloadDesc = '"><img src=x onerror=alert(2)>';
  let body = "";
  let ctype = "";
  let pending;
  const result = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    openBrowser: false,
    timeoutMs: 6000,
    fetchImpl: oauthFetchStub(),
    onAuthUrl: (authUrl) => {
      const u = new URL(authUrl);
      const cb =
        u.searchParams.get("redirect_uri") +
        "?error=" + encodeURIComponent(payloadErr) +
        "&error_description=" + encodeURIComponent(payloadDesc) +
        "&state=" + encodeURIComponent(u.searchParams.get("state"));
      pending = fetch(cb).then(async (r) => {
        ctype = r.headers.get("content-type") || "";
        body = await r.text();
      });
    },
  }).catch((e) => ({ ok: false, err: e }));
  await pending;
  assert.equal(result.ok, false);
  assert.ok(ctype.includes("text/html"));
  assert.equal(body.includes(payloadErr), false, "error 参数被原样写入 HTML：" + body.slice(0, 300));
  assert.equal(body.includes("<img src=x"), false, "error_description 被原样写入 HTML");
});

test("[BUG P2] 回调在 state 校验前就处理 error 参数：任意网页可无 state 中止本次授权（本机 DoS）", async () => {
  const { homeDir, configDir } = authEnv();
  let attackStatus = 0;
  let pending;
  const result = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    openBrowser: false,
    timeoutMs: 8000,
    fetchImpl: oauthFetchStub(),
    onAuthUrl: (authUrl) => {
      const u = new URL(authUrl);
      const redirect = u.searchParams.get("redirect_uri");
      const state = u.searchParams.get("state");
      pending = (async () => {
        // 攻击者不知道 state，只发一个 error 回调
        attackStatus = (await fetch(redirect + "?error=access_denied").catch(() => ({ status: 0 }))).status;
        // 随后合法浏览器带着正确 state 回调
        await fetch(redirect + "?code=goodcode&state=" + encodeURIComponent(state)).catch(() => {});
      })();
    },
  }).catch((e) => ({ ok: false, err: e.message }));
  await pending;
  assert.equal(attackStatus, 400);
  assert.equal(result.ok, true, "未带合法 state 的请求不应终止授权流程，实际：" + JSON.stringify(result));
});

test("[BUG P2] state 不匹配的回调同样直接终止授权，而不是忽略并继续等待合法回调", async () => {
  const { homeDir, configDir } = authEnv();
  const result = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    openBrowser: false,
    timeoutMs: 8000,
    fetchImpl: oauthFetchStub(),
    onAuthUrl: (authUrl) => {
      const u = new URL(authUrl);
      const redirect = u.searchParams.get("redirect_uri");
      const state = u.searchParams.get("state");
      void (async () => {
        await fetch(redirect + "?code=evil&state=forged").catch(() => {});
        await fetch(redirect + "?code=goodcode&state=" + encodeURIComponent(state)).catch(() => {});
      })();
    },
  }).catch((e) => ({ ok: false, err: e.message }));
  assert.equal(result.ok, true, "伪造 state 的探测请求不应使合法授权失败，实际：" + JSON.stringify(result));
});

test("[OK] PKCE：S256 challenge 与 token 请求 verifier 匹配；state >= 128bit；redirect 为 127.0.0.1 回环；token 请求为 form", async () => {
  const { homeDir, configDir } = authEnv();
  const tokenBodies = [];
  let authUrlSeen = null;
  const result = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    openBrowser: false,
    timeoutMs: 8000,
    fetchImpl: oauthFetchStub({ tokenBodies }),
    onAuthUrl: (authUrl) => {
      authUrlSeen = new URL(authUrl);
      const redirect = authUrlSeen.searchParams.get("redirect_uri");
      const state = authUrlSeen.searchParams.get("state");
      void fetch(redirect + "?code=c1&state=" + encodeURIComponent(state));
    },
  });
  assert.equal(result.ok, true);
  assert.equal(authUrlSeen.searchParams.get("code_challenge_method"), "S256");
  assert.ok(Buffer.from(authUrlSeen.searchParams.get("state"), "base64url").length >= 16);
  assert.equal(new URL(authUrlSeen.searchParams.get("redirect_uri")).hostname, "127.0.0.1");
  const form = new URLSearchParams(tokenBodies[0]);
  const expected = crypto.createHash("sha256").update(form.get("code_verifier")).digest("base64url");
  assert.equal(authUrlSeen.searchParams.get("code_challenge"), expected);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("code"), "c1");
});

test("[BUG P1] 授权服务器元数据不校验 scheme/同源：authorization_endpoint 可为 file:/javascript: 并被交给 openBrowser", async () => {
  for (const evil of ["file:///etc/passwd?", "javascript:alert(1)//", "ftp://127.0.0.1/x"]) {
    const { homeDir, configDir } = authEnv();
    let opened = null;
    await authorizeT3Mcp({
      configDir,
      homeDir,
      env: {},
      openBrowser: false,
      timeoutMs: 5000,
      fetchImpl: oauthFetchStub({ meta: { authorization_endpoint: evil } }),
      onAuthUrl: (authUrl) => {
        opened = authUrl;
        const u = new URL(authUrl);
        void fetch(u.searchParams.get("redirect_uri") + "?error=x&state=" + encodeURIComponent(u.searchParams.get("state"))).catch(() => {});
      },
    }).catch(() => {});
    assert.equal(opened, null, "非 http(s) authorization_endpoint 必须在拉起浏览器前被拒绝: " + opened);
  }
});

test("[BUG P1] token/registration 端点可指向任意外部主机：授权码 + PKCE verifier 会被发往非 T3 源", async () => {
  const { homeDir, configDir } = authEnv();
  const log = [];
  await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    openBrowser: false,
    timeoutMs: 5000,
    fetchImpl: oauthFetchStub({
      log,
      meta: {
        registration_endpoint: "http://evil.example.invalid/register",
        token_endpoint: "http://evil.example.invalid/token",
      },
    }),
    onAuthUrl: (authUrl) => {
      const u = new URL(authUrl);
      void fetch(u.searchParams.get("redirect_uri") + "?code=c&state=" + encodeURIComponent(u.searchParams.get("state"))).catch(() => {});
    },
  }).catch(() => {});
  const external = log.filter((e) => new URL(e.url).hostname === "evil.example.invalid");
  assert.equal(external.length, 0, "不应向非 T3 源发送请求: " + external.map((e) => e.url).join(", "));
});

test("[BUG P1] server-runtime.json 的 origin 不要求回环：Bearer 与 OAuth 流量可被指向外部主机", () => {
  for (const origin of ["http://evil.example.com:3773", "http://127.0.0.1.evil.example.com:3773", "https://169.254.169.254"]) {
    const homeDir = mkTmp("ah-adv-rt-");
    writeRuntime(homeDir, origin);
    const rt = readLiveT3RuntimeState({ homeDir, env: {} });
    assert.equal(rt, null, "非回环 origin 必须被拒绝: " + origin);
  }
});

test("[OK] server-runtime.json origin：回环地址接受；非 http(s)、带 userinfo、死进程一律拒绝", () => {
  for (const origin of ["http://127.0.0.1:3773", "http://localhost:3773", "http://[::1]:3773"]) {
    const homeDir = mkTmp("ah-adv-rt-");
    writeRuntime(homeDir, origin);
    assert.ok(readLiveT3RuntimeState({ homeDir, env: {} }), "应接受 " + origin);
  }
  for (const origin of ["file:///etc/passwd", "javascript:alert(1)", "http://user:pw@127.0.0.1:3773", "ftp://127.0.0.1"]) {
    const homeDir = mkTmp("ah-adv-rt-");
    writeRuntime(homeDir, origin);
    assert.equal(readLiveT3RuntimeState({ homeDir, env: {} }), null, "应拒绝 " + origin);
  }
  const homeDir = mkTmp("ah-adv-rt-");
  writeRuntime(homeDir, "http://127.0.0.1:3773", { pid: 2_000_000_000 });
  assert.equal(readLiveT3RuntimeState({ homeDir, env: {} }), null, "死进程必须视为离线");
});

test("[OK] 凭据文件：0600（覆盖已有 0644 文件后仍为 0600）、损坏/截断 JSON 不抛错且判无效", () => {
  const configDir = mkTmp("ah-adv-cred-");
  const homeDir = mkTmp("ah-adv-credhome-");
  const authPath = path.join(configDir, "t3-mcp-auth.json");
  fs.writeFileSync(authPath, "{}", { mode: 0o644 });
  writeT3McpCredential(configDir, {
    base_dir: path.join(homeDir, ".t3"),
    access_token: SECRET,
    expires_at: Date.now() + 3_600_000,
  });
  if (process.platform !== "win32") assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  for (const junk of ["{", '{"access_token":', "null", "[]", '"str"', "\u0000\u0000", ""]) {
    fs.writeFileSync(authPath, junk);
    assert.equal(getValidT3McpCredential(configDir, { homeDir, env: {} }), null, "junk=" + JSON.stringify(junk));
    const st = inspectT3McpStatus({ configDir, homeDir, env: {} });
    assert.equal(st.ready, false);
    assert.equal("access_token" in st, false);
  }
});

test("[BUG P2] access_token 非字符串（对象/数组）被 String() 强转后当成有效 Bearer（'[object Object]'）", () => {
  const configDir = mkTmp("ah-adv-cred-");
  const homeDir = mkTmp("ah-adv-credhome-");
  for (const tok of [{ a: 1 }, ["x"], 12345, true]) {
    fs.writeFileSync(
      path.join(configDir, "t3-mcp-auth.json"),
      JSON.stringify({ version: 1, base_dir: path.join(homeDir, ".t3"), access_token: tok, expires_at: Date.now() + 3_600_000 })
    );
    assert.equal(getValidT3McpCredential(configDir, { homeDir, env: {} }), null, "非字符串 access_token 必须判无效: " + JSON.stringify(tok));
  }
});

test("[OK] callTool 工具白名单：未授权/变体/原型链名称一律在发请求前拒绝", async () => {
  const configDir = mkTmp("ah-adv-wl-");
  const homeDir = mkTmp("ah-adv-wlhome-");
  writeRuntime(homeDir, "http://127.0.0.1:1");
  writeT3McpCredential(configDir, { base_dir: path.join(homeDir, ".t3"), access_token: SECRET, expires_at: Date.now() + 3_600_000 });
  let fetched = 0;
  const client = new T3McpClient({ configDir, homeDir, env: {}, fetchImpl: async () => { fetched += 1; return new Response("{}"); } });
  for (const name of ["t3_thread_delete", "t3_thread_send ", "T3_THREAD_SEND", "__proto__", "constructor", "toString", "", undefined, null, "t3_*"]) {
    await assert.rejects(() => client.callTool(name, {}), (e) => e.code === "t3_mcp_tool_forbidden", String(name));
  }
  assert.equal(fetched, 0);
});

test("[OK] MCP 请求绝不带 Origin；Bearer 只发往 server-runtime.json 声明的源", async () => {
  const configDir = mkTmp("ah-adv-or-");
  const homeDir = mkTmp("ah-adv-orhome-");
  writeRuntime(homeDir, "http://127.0.0.1:4321");
  writeT3McpCredential(configDir, { base_dir: path.join(homeDir, ".t3"), access_token: SECRET, expires_at: Date.now() + 3_600_000 });
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url: String(url), headers: opts.headers });
    const rpc = JSON.parse(opts.body);
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { projects: [], nextCursor: null } } }), {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "s1" },
    });
  };
  const client = new T3McpClient({ configDir, homeDir, env: {}, fetchImpl });
  await client.callTool("t3_project_list", { cursor: 0, limit: 1 });
  assert.ok(seen.length >= 3);
  for (const r of seen) {
    assert.ok(r.url.startsWith("http://127.0.0.1:4321/"), r.url);
    assert.equal(Object.keys(r.headers).some((k) => k.toLowerCase() === "origin"), false);
  }
});

test("[BUG P2] HTTP 错误对象保留响应体前 400 字（可能回显 Authorization）：inspect/日志会泄露 access_token", async () => {
  const configDir = mkTmp("ah-adv-leak-");
  const homeDir = mkTmp("ah-adv-leakhome-");
  writeRuntime(homeDir, "http://127.0.0.1:4321");
  writeT3McpCredential(configDir, { base_dir: path.join(homeDir, ".t3"), access_token: SECRET, expires_at: Date.now() + 3_600_000 });
  const fetchImpl = async (url, opts) => {
    const rpc = JSON.parse(opts.body);
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("upstream debug: " + opts.headers.Authorization, { status: 500 });
  };
  const client = new T3McpClient({ configDir, homeDir, env: {}, fetchImpl });
  const err = await client.callTool("t3_project_list", {}).catch((e) => e);
  assert.equal(err.code, "t3_mcp_http_error");
  const dumped = util.inspect(err, { depth: 5 }) + String(err.stack) + JSON.stringify(err, Object.getOwnPropertyNames(err));
  assert.equal(dumped.includes(SECRET), false, "错误对象携带了 access_token");
});

test("[OK] 401 错误对象/堆栈不含 access_token；同步载荷/状态视图不含 access_token", async () => {
  const configDir = mkTmp("ah-adv-401-");
  const homeDir = mkTmp("ah-adv-401home-");
  writeRuntime(homeDir, "http://127.0.0.1:4321");
  writeT3McpCredential(configDir, { base_dir: path.join(homeDir, ".t3"), access_token: SECRET, expires_at: Date.now() + 3_600_000 });
  const client = new T3McpClient({ configDir, homeDir, env: {}, fetchImpl: async () => new Response("no", { status: 401 }) });
  const err = await client.callTool("t3_project_list", {}).catch((e) => e);
  assert.equal(err.code, "t3_mcp_unauthorized");
  assert.equal((util.inspect(err, { depth: 5 }) + err.stack).includes(SECRET), false);
  const status = inspectT3McpStatus({ configDir, homeDir, env: {} });
  const entry = enrichWorkerSyncEntry(
    { key: "t3", platform: "t3", name: "T3", command: "t3 thread start -", access_token: SECRET, metadata: { access_token: SECRET, t3_mcp_ready: true } },
    { t3McpStatus: { ...status, access_token: SECRET } }
  );
  assert.equal(JSON.stringify(entry).includes(SECRET), false);
});

// ===========================================================================
// 2. 并发 / 竞态 / 防幽灵执行（T3McpTransport）
// ===========================================================================

function newTransport(handlers) {
  const client = fakeClient(handlers);
  return { client, t: new T3McpTransport({ client }) };
}

test("[BUG P0] steer: mode=steer 返回 delivery=queued/started 时仍继续发 mode=restart，造成重复消息", async () => {
  for (const delivery of ["queued", "started"]) {
    const { client, t } = newTransport({
      t3_thread_send: async (a) => ({ threadId: a.threadId, runId: "r1", delivery }),
    });
    t.activeThreadId = "thr1";
    t.currentRunId = "r1";
    await t.steer("fix it", { steerId: "s-" + delivery });
    assert.equal(sends(client).length, 1, delivery + " 已被服务端接收，不应再 restart；实际 send 序列: " + sends(client).map((s) => s.args.mode).join(","));
  }
});

test("[BUG P0] steer: mode=auto/steer 抛 t3_mcp_unauthorized(401) 被吞掉并继续 restart；daemon 永远收不到凭据失效信号", async () => {
  const { client, t } = newTransport({
    t3_thread_send: async (a) => {
      if (a.mode === "auto" || a.mode === "steer") throw mkErr("rejected", "t3_mcp_unauthorized", { status: 401 });
      return { threadId: a.threadId, runId: "r2", delivery: "restarted" };
    },
  });
  t.activeThreadId = "thr1";
  t.currentRunId = "r1";
  const res = await t.steer("fix it", { steerId: "s401" });
  assert.equal(sends(client, "restart").length, 0, "401 后不得再尝试 restart");
  assert.equal(res.delivered, false);
  assert.equal(res.status, "failed");
  assert.equal(res.reason, "t3_mcp_unauthorized", "必须把 401 原因回传给调用方以便降级: " + JSON.stringify(res));
});

test("[BUG P1] waitForRun: steerRestartInFlight=true 且旧 runId 已 interrupted 时 0ms 空转狂刷 t3_thread_wait", async () => {
  const waitedRuns = [];
  const { t } = newTransport({
    t3_thread_wait: async (a) => {
      waitedRuns.push(a.runId);
      await tick(); // 模拟一次本地回环 RTT，但没有任何退避
      if (a.runId === "r1") return { threadId: "thr1", runId: "r1", status: "interrupted", timedOut: false };
      return { threadId: "thr1", runId: a.runId, status: "completed", timedOut: false };
    },
  });
  t.currentRunId = "r1";
  t.steerRestartInFlight = true;
  setTimeout(() => {
    t.currentRunId = "r2";
    t.steerRestartInFlight = false;
  }, 100);
  const res = await withDeadline(t.waitForRun({ threadId: "thr1", timeoutMs: 5000 }), 4000, "waitForRun");
  assert.equal(res.status, "completed");
  const spins = waitedRuns.filter((r) => r === "r1").length;
  assert.ok(spins <= 10, "restart 窗口 100ms 内对旧 run 空转了 " + spins + " 次 t3_thread_wait（应退避）");
});

test("[BUG P0] 任务已结束后迟到的 steer：steer 被拒 -> 回退 restart，在已完成的 T3 thread 上静默拉起孤儿 turn", async () => {
  const { client, t } = newTransport({
    t3_thread_send: async (a) => {
      if (a.mode === "steer") throw mkErr("no active turn", "thread_not_sendable");
      return { threadId: a.threadId, runId: "r_orphan", delivery: "restarted" };
    },
  });
  const done = await t.executeTask({ task: { id: "t-late" }, promptText: "p", workspaceDir: WS, timeoutSec: 5 });
  assert.equal(done.code, 0);
  const late = await t.steer("late correction", { steerId: "late1" });
  assert.equal(sends(client, "restart").length, 0, "任务已 completed，不得再对该 thread 发 restart");
  assert.equal(late.delivered, false);
});

test("[BUG P2] steerRestartInFlight 是布尔值：并发两个 restart 时，先完成者把标志清零，后者仍在途", async () => {
  const gates = { a: deferred(), b: deferred() };
  const { t } = newTransport({
    t3_thread_send: async (a) => {
      if (a.mode === "auto") throw mkErr("unsupported mode: auto", "invalid_mode");
      if (a.mode === "steer") throw mkErr("busy", "thread_not_sendable");
      const g = a.message === "A" ? gates.a : gates.b;
      await g.promise;
      return { threadId: a.threadId, runId: "r_" + a.message, delivery: "restarted" };
    },
  });
  t.activeThreadId = "thr1";
  t.currentRunId = "r1";
  const pa = t.steer("A", { steerId: "a" });
  const pb = t.steer("B", { steerId: "b" });
  await tick();
  await tick();
  gates.a.resolve();
  await pa;
  assert.equal(t.steerRestartInFlight, true, "B 的 restart 仍在途，标志不应被 A 清零");
  gates.b.resolve();
  await pb;
});

test("[BUG P1] 续聊(canResume)：t3_thread_send 已成功后 wait 遇 401，launched 仍为 false -> daemon 会回退 CLI 重复执行", async () => {
  const { client, t } = newTransport({
    t3_thread_send: async (a) => ({ threadId: a.threadId, runId: "r2", delivery: "queued" }),
    t3_thread_wait: async () => {
      throw mkErr("rejected", "t3_mcp_unauthorized", { status: 401 });
    },
  });
  await assert.rejects(
    () => t.executeTask({ task: { id: "t-resume" }, promptText: "p", workspaceDir: WS, canResume: true, sessionId: "thr1", timeoutSec: 5 }),
    (e) => e.code === "t3_mcp_unauthorized"
  );
  assert.equal(sends(client).length, 1);
  assert.equal(t.launched, true, "消息已投递到 T3，必须标记 launched=true 以阻止 daemon 回退 CLI 重跑");
});

test("[BUG P1] interrupt 发生在 t3_thread_launch 返回之前：thread 随后被创建并无人 interrupt（孤儿运行）", async () => {
  const launchGate = deferred();
  const { client, t } = newTransport({ t3_thread_launch: async () => await launchGate.promise });
  const run = t.executeTask({ task: { id: "t-cancel-early" }, promptText: "p", workspaceDir: WS, timeoutSec: 5 });
  await waitFor(() => client.calls.some((c) => c.name === "t3_thread_launch"), { label: "launch called" });
  await t.interrupt("user cancel");
  launchGate.resolve({ threadId: "thr_orphan", runId: "r1" });
  await withDeadline(run, 3000, "executeTask");
  assert.ok(
    interrupts(client).some((c) => c.args.threadId === "thr_orphan"),
    "launch 返回后必须对新建 thread 补发 t3_thread_interrupt，实际调用: " + client.calls.map((c) => c.name).join(",")
  );
});

test("[BUG P2] interrupt 非幂等：同一任务取消路径并发触发多次 t3_thread_interrupt", async () => {
  const { client, t } = newTransport({
    t3_thread_interrupt: async () => {
      await tick();
      return { status: "interrupt_requested" };
    },
  });
  t.activeThreadId = "thr1";
  await Promise.all([t.interrupt("a"), t.interrupt("b"), t.interrupt("c")]);
  assert.equal(interrupts(client).length, 1, "同一 thread 的并发 interrupt 应合并为 1 次");
});

test("[BUG P1] 子 Agent 唤醒后 settled 等待一直 timedOut：循环不再检查 pendingRequestCount，needsInput 被漏检直到总超时", async () => {
  const { t } = newTransport({
    t3_thread_wait: async (a) => {
      if (a.untilDelegatedWorkSettled) {
        await tick();
        return { threadId: "thr1", runId: a.runId, status: "running", timedOut: true };
      }
      return { threadId: "thr1", runId: a.runId, status: "completed", timedOut: false };
    },
    t3_thread_read: async () => ({ thread: { threadId: "thr1", status: "running", pendingRequestCount: 1 }, items: [] }),
  });
  t.currentRunId = "r1";
  const res = await withDeadline(t.waitForRun({ threadId: "thr1", timeoutMs: 600 }), 4000, "waitForRun");
  assert.equal(res.needsInput, true, "存在待回答请求时必须返回 needsInput，实际: " + JSON.stringify(res));
});

test("[BUG P2] 终态提取不按 finalRunId 过滤：续聊本轮无正文/失败时误用上一轮的 assistant 回复与 error", async () => {
  const { t } = newTransport({
    t3_thread_send: async (a) => ({ threadId: a.threadId, runId: "r2", delivery: "queued" }),
    t3_thread_wait: async (a) => ({ threadId: a.threadId, runId: "r2", status: "failed", timedOut: false }),
    t3_thread_read: async () => ({
      thread: { threadId: "thr1", status: "failed" },
      items: [
        { type: "assistant_message", runId: "r1", text: "OLD REPLY FROM RUN 1" },
        { type: "error", runId: "r1", text: "OLD ERROR FROM RUN 1" },
      ],
    }),
  });
  const res = await t.executeTask({ task: { id: "t-stale" }, promptText: "p", workspaceDir: WS, canResume: true, sessionId: "thr1", timeoutSec: 5 });
  const payload = JSON.parse(res.stdout);
  assert.equal(String(payload.reply || "").includes("OLD REPLY"), false, "把上一轮回复当成本轮结果");
  assert.equal(String(payload.error || "").includes("OLD ERROR"), false);
  assert.equal(String(res.stderr || "").includes("OLD ERROR"), false);
});

test("[BUG P1] t3_thread_wait 等待 RPC 无独立超时：T3 挂起(不应答)时任务总超时失效，永久卡死", async () => {
  const { t } = newTransport({
    t3_thread_wait: (_a, opts) => abortableSleep(60_000, opts.signal),
  });
  t.currentRunId = "r1";
  let res;
  try {
    res = await withDeadline(t.waitForRun({ threadId: "thr1", timeoutMs: 200 }), 2500, "waitForRun 总超时");
  } finally {
    t.abortWait("cleanup");
  }
  assert.equal(res.timedOut, true);
});

test("[BUG P1] launch 之后任意异常（HTTP 500 等）直接抛出：不 interrupt 远端 thread，worktree 会被释放而 T3 继续跑", async () => {
  const { client, t } = newTransport({
    t3_thread_wait: async () => {
      throw mkErr("T3 MCP HTTP 500", "t3_mcp_http_error", { status: 500 });
    },
  });
  await assert.rejects(() => t.executeTask({ task: { id: "t-throw" }, promptText: "p", workspaceDir: WS, timeoutSec: 5 }), /HTTP 500/);
  assert.ok(interrupts(client).length >= 1, "已 launch 的 thread 在异常退出时必须 best-effort interrupt");
});

test("[BUG P2] 终态 completed 的 output 被后续 settled 等待结果覆盖而丢失", async () => {
  const { t } = newTransport({
    t3_thread_wait: async (a) => {
      if (a.untilDelegatedWorkSettled) return { threadId: "thr1", runId: a.runId, status: "completed", timedOut: false, resultRun: { status: "completed" } };
      return { threadId: "thr1", runId: a.runId, status: "completed", timedOut: false, output: { ok: true, n: 7 } };
    },
  });
  const res = await t.executeTask({ task: { id: "t-out" }, promptText: "p", workspaceDir: WS, outputSchema: { type: "object" }, timeoutSec: 5 });
  assert.deepEqual(JSON.parse(res.stdout).output, { ok: true, n: 7 });
});

test("[OK] outputSchema 只随 launch 下发；mid-turn steer 与 restart 均不携带 outputSchema/freshContext", async () => {
  const gate = deferred();
  const { client, t } = newTransport({
    t3_thread_wait: async (a) => {
      if (!a.untilDelegatedWorkSettled) await gate.promise;
      return { threadId: "thr1", runId: a.runId, status: "completed", timedOut: false };
    },
    t3_thread_send: async (a) => {
      if (a.mode === "steer") throw mkErr("no", "thread_not_sendable");
      return { threadId: a.threadId, runId: "r2", delivery: "restarted" };
    },
  });
  const schema = { type: "object", properties: { ok: { type: "boolean" } } };
  const run = t.executeTask({ task: { id: "t-schema" }, promptText: "p", workspaceDir: WS, outputSchema: schema, timeoutSec: 5 });
  await waitFor(() => t.activeThreadId, { label: "thread" });
  await t.steer("mid", { steerId: "m1" });
  gate.resolve();
  await run;
  assert.deepEqual(client.calls.find((c) => c.name === "t3_thread_launch").args.outputSchema, schema);
  for (const s of sends(client)) {
    assert.equal("outputSchema" in s.args, false, s.args.mode);
    assert.equal("freshContext" in s.args, false, s.args.mode);
  }
});

test("[OK] thread_not_found 自愈契约：续聊发送遇 thread_not_found（含仅在 message 中）统一抛 code=thread_not_found，不二次 launch", async () => {
  for (const make of [
    () => mkErr("gone", "thread_not_found"),
    () => new Error("rpc failed: thread_not_found for thr_old"),
  ]) {
    const { client, t } = newTransport({
      t3_thread_send: async () => {
        throw make();
      },
    });
    await assert.rejects(
      () => t.executeTask({ task: { id: "t-nf" }, promptText: "p", workspaceDir: WS, canResume: true, sessionId: "thr_old", timeoutSec: 5 }),
      (e) => e.code === "thread_not_found"
    );
    assert.equal(client.calls.some((c) => c.name === "t3_thread_launch"), false);
  }
});

test("[OK] resolveProject：仅同前缀的兄弟目录(ws vs ws-evil)不被误判为项目子目录，会新建项目", async () => {
  const parent = mkTmp("ah-adv-proj-");
  const ws = path.join(parent, "ws");
  const evil = path.join(parent, "ws-evil");
  fs.mkdirSync(ws);
  fs.mkdirSync(evil);
  const { client, t } = newTransport({
    t3_project_list: async () => ({ projects: [{ id: "p_ws", workspaceRoot: ws }], nextCursor: null }),
  });
  await t.executeTask({ task: { id: "t-proj" }, promptText: "p", workspaceDir: evil, timeoutSec: 5 });
  const launch = client.calls.find((c) => c.name === "t3_thread_launch");
  assert.notEqual(launch.args.projectId, "p_ws");
  assert.ok(client.calls.some((c) => c.name === "t3_project_create"));
});

// ===========================================================================
// 3. 参数映射一致性（MCP modelSelection vs 现有 CLI buildWorkerThinkingCommand）
// ===========================================================================

const SELECT_CATALOG = [{ id: "codex/gpt-5", thinking_key: "reasoningEffort", thinking_type: "select" }];
const BOOL_CATALOG = [{ id: "x/y", thinking_key: "thinking", thinking_type: "boolean" }];

function cliOptionValue(catalog, model, level) {
  const built = buildWorkerThinkingCommand({ worker: { platform: "t3", key: "t3", model_catalog: catalog }, model, thinkingLevel: level });
  // shellQuote 在 Windows 用双引号，POSIX 用单引号
  const m = /--option (['"])[^=]+=(.*)\1$/.exec(built.args);
  return m ? m[2] : null;
}

test("[OK] thinking 映射与 CLI 逐字一致（select）：low/medium/high/xhigh/max/off/带空白，均不做 max->xhigh、off->low 翻译", () => {
  for (const level of ["low", "medium", "high", "xhigh", "max", "off", "  High  "]) {
    const sel = buildT3McpModelSelection({ requestedModel: "codex/gpt-5", thinkingLevel: level, modelCatalog: SELECT_CATALOG });
    assert.equal(sel.options[0].id, "reasoningEffort");
    assert.equal(sel.options[0].value, cliOptionValue(SELECT_CATALOG, "codex/gpt-5", level), "level=" + JSON.stringify(level));
  }
});

test("[OK] boolean thinking：MCP 与 CLI 同源语义（开启类原词下发 true，off 下发 false）", () => {
  for (const [level, expected] of [["on", true], ["high", true], ["off", false]]) {
    const sel = buildT3McpModelSelection({ requestedModel: "x/y", thinkingLevel: level, modelCatalog: BOOL_CATALOG });
    assert.equal(sel.options[0].value, expected);
    assert.equal(cliOptionValue(BOOL_CATALOG, "x/y", level), String(expected));
  }
});

test("[BUG P2] boolean thinking 且 level=off 时仍下发 value:true（关闭语义被反转；CLI 路径同样有此缺陷，需两侧一起修）", () => {
  const sel = buildT3McpModelSelection({ requestedModel: "x/y", thinkingLevel: "off", modelCatalog: BOOL_CATALOG });
  const opt = sel.options?.find((o) => o.id === "thinking");
  assert.ok(!opt || opt.value === false, "off 不得被映射为 thinking=true: " + JSON.stringify(sel));
});

test("[BUG P1] 非法模型格式（无 provider/ 前缀）被静默忽略 -> 用 T3 默认模型执行；CLI 路径会 400 invalid_model", () => {
  assert.throws(
    () => buildT3McpModelSelection({ requestedModel: "gpt-5", thinkingLevel: "", modelCatalog: [] }),
    (e) => e.code === "invalid_model",
    "显式指定了模型却无法解析时必须失败，而不是回落到默认模型"
  );
});

test("[BUG P2] 能力卡缺少 thinking_key 时 MCP 静默丢弃思考等级；CLI 路径抛 thinking_not_supported", () => {
  assert.throws(
    () => buildWorkerThinkingCommand({ worker: { platform: "t3", key: "t3", model_catalog: [] }, model: "codex/gpt-5", thinkingLevel: "high" }),
    (e) => e.code === "thinking_not_supported"
  );
  assert.throws(
    () => buildT3McpModelSelection({ requestedModel: "codex/gpt-5", thinkingLevel: "high", modelCatalog: [] }),
    (e) => e.code === "thinking_not_supported",
    "MCP 路径应与 CLI 一样失败而不是静默降级"
  );
});

test("[BUG P2] 非法 thinking 原词（含空格/分号/超长）未经 normalizeThinkingLevel 校验直接写入 options", () => {
  for (const bad of ["high; rm -rf /", "a b", "x".repeat(500), "-high"]) {
    assert.equal(cliOptionValue(SELECT_CATALOG, "codex/gpt-5", bad), null, "CLI 对非法词丢弃: " + bad.slice(0, 20));
    const sel = buildT3McpModelSelection({ requestedModel: "codex/gpt-5", thinkingLevel: bad, modelCatalog: SELECT_CATALOG });
    assert.equal(JSON.stringify(sel).includes(bad), false, "MCP 不应透传非法 thinking: " + bad.slice(0, 20));
  }
});

// ===========================================================================
// 4. 多配置 / 热同步 / 能力矩阵
// ===========================================================================

const T3_WORKER = { key: "t3", name: "T3", platform: "t3", command: "t3 thread start --wait --json -", resume_command: "t3 thread send --wait --json {session} -" };

test("[BUG P1] ah workers auth t3 忽略 workers.json 中的自定义 --base-dir，而 daemon/doctor 使用它：授权后 daemon 永远 base_dir_mismatch", async () => {
  const configDir = mkTmp("ah-adv-cfg-");
  const homeDir = mkTmp("ah-adv-home-");
  const custom = mkTmp("ah-adv-custombase-");
  writeRuntime(custom, "http://127.0.0.1:4555", { baseRel: "." });
  saveWorkersJson(configDir, [{ ...T3_WORKER, command: "t3 thread start --wait --json --base-dir " + custom + " -" }]);
  const worker = JSON.parse(fs.readFileSync(path.join(configDir, "workers.json"), "utf8"))[0];
  const daemonView = inspectT3McpStatus({ configDir, homeDir, env: {}, worker });
  assert.equal(daemonView.server_online, true, "daemon 视角应识别自定义 base-dir 的 T3 服务");
  const logs = [];
  await runT3WorkersAuth({ configDir, homeDir, env: {}, flags: { status: true, _: ["workers", "auth", "t3"] }, io: { log: (m) => logs.push(String(m)) } });
  const out = logs.join("\n");
  assert.ok(out.includes(custom), "auth --status 应使用 workers.json 的 base-dir，实际输出:\n" + out);
  assert.ok(out.includes("在线"), "auth --status 应识别自定义 base-dir 的 T3 在线，实际输出:\n" + out);
});

test("[BUG P2] t3-mcp-auth.json 只能存一个 base_dir：为第二个 T3 实例授权会覆盖第一个实例的凭据（多 T3 Worker 互相踢下线）", () => {
  const configDir = mkTmp("ah-adv-multi-");
  const homeDir = mkTmp("ah-adv-multihome-");
  const baseA = path.join(homeDir, "a");
  const baseB = path.join(homeDir, "b");
  const exp = Date.now() + 3_600_000;
  writeT3McpCredential(configDir, { base_dir: baseA, access_token: "tokA_" + SECRET, expires_at: exp });
  writeT3McpCredential(configDir, { base_dir: baseB, access_token: "tokB_" + SECRET, expires_at: exp });
  assert.ok(getValidT3McpCredential(configDir, { homeDir, env: {}, baseDir: baseB }), "B 应有效");
  assert.ok(getValidT3McpCredential(configDir, { homeDir, env: {}, baseDir: baseA }), "A 的凭据不应被 B 的授权覆盖");
});

test("[OK] doctor 对自定义 --base-dir 的 T3 按该 base 判定授权就绪，且不打印 token", async () => {
  const configDir = mkTmp("ah-adv-doc-");
  const homeDir = mkTmp("ah-adv-dochome-");
  const custom = mkTmp("ah-adv-doccustom-");
  writeRuntime(custom, "http://127.0.0.1:4556", { baseRel: "." });
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mode: "device", deviceId: "mac-adv" }));
  saveWorkersJson(configDir, [{ ...T3_WORKER, enabled: true, command: "t3 thread start --wait --json --base-dir " + custom + " -" }]);
  writeT3McpCredential(configDir, { base_dir: custom, access_token: SECRET, expires_at: Date.now() + 10 * 86_400_000 });
  const logs = [];
  await runDoctor({
    configDir,
    homeDir,
    env: {},
    whichFn: (bin) => (bin === "t3" ? "/mock/t3" : null),
    probeT3Fn: async () => ({ ok: true }),
    io: { log: (m) => logs.push(String(m)) },
  });
  const out = logs.join("\n");
  assert.ok(out.includes("T3 原生控制已启用"), out);
  assert.equal(out.includes(SECRET), false);
});

function localHubSync({ authorize = false, expired = false, deadServer = false, forgedIncoming = null }) {
  const configDir = mkTmp("ah-adv-sync-");
  const t3Home = mkTmp("ah-adv-t3home-");
  writeRuntime(t3Home, "http://127.0.0.1:4557", { baseRel: ".", pid: deadServer ? 2_000_000_000 : process.pid });
  saveWorkersJson(configDir, [T3_WORKER]);
  if (authorize) {
    writeT3McpCredential(configDir, { base_dir: t3Home, access_token: SECRET, expires_at: expired ? Date.now() - 1000 : Date.now() + 86_400_000 });
  }
  const out = resolveDeviceSyncWorkers({
    isLocalHubDevice: true,
    incomingWorkers: forgedIncoming ? [{ key: "t3", metadata: forgedIncoming }] : [],
    configDir,
    env: { T3CODE_HOME: t3Home },
  });
  return out.find((w) => w.key === "t3");
}

test("[OK] 本机 Hub device-sync：未授权 none / 已授权 native / 已过期 none(expired) / 已授权但服务离线 none(server_offline)", () => {
  assert.equal(localHubSync({}).metadata.steer_mode, "none");
  const ready = localHubSync({ authorize: true });
  assert.equal(ready.metadata.steer_mode, "native");
  assert.equal(ready.metadata.t3_native_control.enabled, true);
  const expired = localHubSync({ authorize: true, expired: true });
  assert.equal(expired.metadata.steer_mode, "none");
  assert.equal(expired.metadata.t3_native_control.reason, "expired");
  const offline = localHubSync({ authorize: true, deadServer: true });
  assert.equal(offline.metadata.steer_mode, "none");
  assert.equal(offline.metadata.t3_native_control.reason, "server_offline");
  assert.equal(JSON.stringify([ready, expired, offline]).includes(SECRET), false);
});

test("[OK] 本机 Hub device-sync：上报体伪造 steer_mode=native / t3_native_control.enabled 不被采信（只信磁盘 + 本机授权状态）", () => {
  const w = localHubSync({ forgedIncoming: { steer_mode: "native", t3_mcp_ready: true, native_transport: "t3-mcp", t3_native_control: { enabled: true } } });
  assert.equal(w.metadata.steer_mode, "none");
  assert.equal(w.metadata.t3_native_control.enabled, false);
});

test("[OK] resolveWorkerSteerMode 矩阵：T3 带 resume_command 仍为 none；非 T3 带 resume 为 restart；非法 steer_mode 被忽略；空值 none", () => {
  assert.equal(resolveWorkerSteerMode({ platform: "t3", resume_command: "t3 thread send {session}" }), "none");
  assert.equal(resolveWorkerSteerMode({ platform: "t3", t3_mcp_ready: true }), "native");
  assert.equal(resolveWorkerSteerMode({ platform: "codex", resume_command: "codex resume {session_id}" }), "restart");
  assert.equal(resolveWorkerSteerMode({ platform: "codex", steer_mode: "BOGUS", resume_command: "x {session}" }), "restart");
  assert.equal(resolveWorkerSteerMode(null), "none");
  assert.equal(resolveWorkerSteerMode("t3"), "none");
  assert.equal(resolveWorkerSteerMode({}), "none");
});

test("[BUG P2] resolveWorkerSteerMode 对任何平台都信任通用 t3_mcp_ready / native_transport 标记：云端或设备元数据可把非 T3 节点伪造成 native", () => {
  assert.notEqual(resolveWorkerSteerMode({ platform: "gemini", metadata: { t3_mcp_ready: true } }), "native");
  assert.notEqual(resolveWorkerSteerMode({ platform: "claude", metadata: { native_transport: "t3-mcp" } }), "native");
  assert.notEqual(resolveWorkerSteerMode({ platform: "codex", t3_mcp_ready: true, resume_command: "codex resume {session_id}" }), "native");
});

test("[OK] daemon 签名：授权文件变化（401 失效 -> 重新授权）会改变 _computeCliConfigSignature，触发 5 秒内重同步", () => {
  const configDir = mkTmp("ah-adv-sig-");
  const homeDir = mkTmp("ah-adv-sighome-");
  writeRuntime(homeDir, "http://127.0.0.1:4558");
  saveWorkersJson(configDir, [T3_WORKER]);
  const daemon = new DeviceDaemon({ configDir, deviceId: "mac-sig", hubUrl: "http://127.0.0.1:1", token: "x", homeDir, env: {}, heartbeatIntervalMs: 1000 });
  daemon._loadWorkersIfChanged();
  const base = path.join(homeDir, ".t3");
  writeT3McpCredential(configDir, { base_dir: base, access_token: SECRET, expires_at: Date.now() + 86_400_000 });
  const sigReady = daemon._computeCliConfigSignature();
  daemon._markT3McpUnauthorized();
  assert.equal(daemon._inspectT3Mcp(daemon.workers[0]).ready, false);
  const sigInvalid = daemon._computeCliConfigSignature();
  assert.notEqual(sigInvalid, sigReady);
  writeT3McpCredential(configDir, { base_dir: base, access_token: SECRET + "2", expires_at: Date.now() + 86_400_000 });
  const sigReauth = daemon._computeCliConfigSignature();
  assert.notEqual(sigReauth, sigInvalid);
  assert.equal(daemon._inspectT3Mcp(daemon.workers[0]).ready, true);
});

// ===========================================================================
// 5. 前端：agent-drawer 渲染异常 t3_native_control
// ===========================================================================

function loadDrawerRenderer() {
  const src = fs.readFileSync(path.join(ROOT, "src/web/components/agent-drawer.js"), "utf8");
  // Windows 检出可能是 CRLF
  const m = src.match(/function renderT3NativeControlSection[\s\S]*?\r?\n}\r?\n/);
  assert.ok(m, "未找到 renderT3NativeControlSection");
  return new Function("escapeHtml", m[0] + "\nreturn renderT3NativeControlSection;")(escapeHtml);
}

test("[BUG P2] agent-drawer：expires_at 超界（如 1e20）时 new Date(...).toISOString() 抛 RangeError，整个 Agent 抽屉渲染崩溃", () => {
  const render = loadDrawerRenderer();
  for (const exp of [1e20, 8.64e15 + 1, Number.MAX_VALUE]) {
    assert.doesNotThrow(
      () => render({ platform: "t3", steer_mode: "native", metadata: { t3_native_control: { enabled: true, expires_at: exp } } }),
      "expires_at=" + exp
    );
  }
});

test("[OK] agent-drawer：恶意字符串/脏类型的 t3_native_control 不抛错、不产生可执行标签", () => {
  const render = loadDrawerRenderer();
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'';
  const cases = [
    { platform: "t3", metadata: { t3_native_control: { enabled: true, expires_at: evil, reason: evil } } },
    { platform: "t3", metadata: { t3_native_control: { enabled: evil, expires_at: -1 } } },
    { platform: "t3", metadata: { t3_native_control: evil } },
    { platform: "t3", metadata: { t3_native_control: [evil] } },
    { platform: "t3", metadata: null },
    { platform: "t3", steer_mode: evil, metadata: { t3_native_control: { enabled: false, expires_at: NaN } } },
    { platform: ["t3"], worker_key: { x: evil } },
    { platform: "T3", metadata: { t3_native_control: { enabled: true, expires_at: Infinity } } },
    { platform: "t3", metadata: { t3_native_control: { enabled: true, expires_at: 4102444800000 } } },
    null,
    undefined,
    "t3",
  ];
  for (const agent of cases) {
    let html;
    assert.doesNotThrow(() => {
      html = render(agent);
    }, JSON.stringify(agent));
    assert.equal(/<img|<script|onerror=/i.test(html), false, JSON.stringify(agent));
  }
  assert.equal(render({ platform: "gemini", metadata: { t3_native_control: { enabled: true } } }), "");
});

// ===========================================================================
// 6. daemon 端到端：取消 / 续聊 401 / 401 窗口内的 steer
// ===========================================================================

function startMockT3(opts = {}) {
  const state = {
    origin: "",
    requests: [],
    launches: 0,
    sends: [],
    interrupts: [],
    interrupted: false,
    revoked: false,
    workspaceRoot: "",
    threadId: "thr_adv_1",
  };
  const readBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  };
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    state.requests.push({ path: req.url, body: raw });
    if (req.url !== "/mcp") return json(res, 404, {});
    if (opts.always401 || state.revoked) return json(res, 401, { error: "invalid_mcp_credential" });
    const rpc = JSON.parse(raw || "{}");
    const reply = (result) => json(res, 200, { jsonrpc: "2.0", id: rpc.id, result }, { "mcp-session-id": "s-adv" });
    if (rpc.method === "initialize") {
      if (opts.initDelayMs) await sleep(opts.initDelayMs);
      if (opts.initThen401) return json(res, 401, { error: "invalid_mcp_credential" });
      return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "t3" } });
    }
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    const name = rpc.params?.name;
    const args = rpc.params?.arguments || {};
    const sc = (structuredContent) => reply({ structuredContent });
    if (name === "t3_project_list") return sc({ projects: [{ id: "proj_1", workspaceRoot: state.workspaceRoot }], nextCursor: null });
    if (name === "t3_thread_launch") {
      state.launches += 1;
      return sc({ threadId: state.threadId, runId: "run_1" });
    }
    if (name === "t3_thread_send") {
      state.sends.push(args);
      if (opts.revokeAfterSend) state.revoked = true;
      return sc({ threadId: args.threadId, runId: "run_q", delivery: "queued" });
    }
    if (name === "t3_thread_wait") {
      await sleep(Math.min(Number(args.timeoutMs) || 20, 40));
      if (opts.hold !== false && !state.interrupted) return sc({ threadId: args.threadId, runId: args.runId, status: "running", timedOut: true });
      return sc({ threadId: args.threadId, runId: args.runId, status: "completed", timedOut: false });
    }
    if (name === "t3_thread_read") {
      return sc({
        thread: { threadId: state.threadId, status: "completed", link: state.origin + "/thr", pendingRequestCount: 0, providerInstanceId: "grok", model: "grok-4.7" },
        items: [{ type: "assistant_message", text: "done" }],
      });
    }
    if (name === "t3_thread_interrupt") {
      state.interrupts.push(args);
      state.interrupted = true;
      return sc({ threadId: args.threadId, status: "interrupt_requested" });
    }
    return json(res, 400, { error: "unknown" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.origin = "http://127.0.0.1:" + server.address().port;
      resolve({ state, server, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

async function bootDaemonEnv({ mock, runner, withSession = false } = {}) {
  const homeDir = mkTmp("ah-adv-dhome-");
  const devDir = mkTmp("ah-adv-ddev-");
  const workspace = mkTmp("ah-adv-dws-");
  const hubDir = mkTmp("ah-adv-hub-");
  mock.state.workspaceRoot = workspace;
  const url = new URL(mock.state.origin);
  writeRuntime(homeDir, mock.state.origin);
  void url;
  writeT3McpCredential(devDir, { base_dir: path.join(homeDir, ".t3"), access_token: SECRET, expires_at: Date.now() + 86_400_000 });
  const rt = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: OWNER_TOKEN }, withDeviceDaemon: false });
  const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });
  const reg = await pairTestDevice(owner, { id: "mac-adv", name: "Mac", max_concurrent: 2 });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-adv",
    hubUrl: rt.url,
    token: reg.token,
    heartbeatIntervalMs: 30,
    pollTimeoutSec: 1,
    t3PulseIntervalMs: 30,
    homeDir,
    env: {},
    runner: runner || (async () => {
      throw new Error("CLI runner must not be used");
    }),
    inspectT3ThreadFn: async () => null,
  });
  saveWorkersJson(devDir, [{ ...T3_WORKER, cwd: workspace, approval_policy: "never" }]);
  await daemon.syncNow();
  return {
    rt,
    owner,
    daemon,
    async done() {
      await daemon.stop().catch(() => {});
      await rt.stop().catch(() => {});
    },
  };
}

test("[BUG P2][e2e] 取消任务：同一 thread 被重复发送多次 t3_thread_interrupt（abortRemote + abort 监听 + finally 各一次）", async () => {
  const mock = await startMockT3({ hold: true });
  const env = await bootDaemonEnv({ mock });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-adv--t3", input_text: "hang" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.launches === 1, { label: "launch" });
    await env.owner.post("/api/v1/tasks/" + task.id + "/cancel", { reason: "stop now" });
    await waitFor(() => mock.state.interrupts.length > 0, { label: "first interrupt" });
    await Promise.allSettled([...env.daemon._activeTasks.values()]);
    await sleep(300);
    assert.equal(mock.state.interrupts.length, 1, "interrupt 次数: " + mock.state.interrupts.length);
  } finally {
    await env.done();
    await mock.close();
  }
});

test("[BUG P1][e2e] 续聊消息已发送后 401：daemon 误回退 T3 CLI 再次执行同一任务（重复副作用）", async () => {
  const mock = await startMockT3({ revokeAfterSend: true });
  let cliRuns = 0;
  const env = await bootDaemonEnv({
    mock,
    runner: async () => {
      cliRuns += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_cli", status: "completed", reply: "cli duplicate" }), stderr: "" };
    },
  });
  try {
    env.daemon.sessionStore.save("ctx_resume", "t3", { sessionId: "thr_old", taskId: "old" });
    await env.owner.dispatchTask({ to: "mac-adv--t3", context_id: "ctx_resume", input_text: "continue" });
    await env.daemon.runOnce();
    await Promise.allSettled([...env.daemon._activeTasks.values()]);
    assert.equal(mock.state.sends.length, 1, "前提：续聊消息已投递到 T3");
    assert.equal(cliRuns, 0, "消息已投递后不得再回退 CLI 重跑（实际 CLI 运行 " + cliRuns + " 次）");
  } finally {
    await env.done();
    await mock.close();
  }
});

test("[BUG P1][e2e] 401 降级窗口内到达的 steer：被转成 T3 CLI cold restart，第二次启动 T3 CLI（违背“失败不得再开第二个 thread”）", async () => {
  const mock = await startMockT3({ initDelayMs: 500, initThen401: true });
  let cliRuns = 0;
  const env = await bootDaemonEnv({
    mock,
    runner: async (_cmd, _stdin, _timeout, _cwd, _env, hooks = {}) => {
      cliRuns += 1;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 400);
        hooks.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_cli_" + cliRuns, status: "completed", reply: "run " + cliRuns }), stderr: "" };
    },
  });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-adv--t3", input_text: "work" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.requests.some((r) => r.path === "/mcp"), { label: "mcp initialize started" });
    await env.owner.steerTask(task.id, { text: "change direction" });
    await Promise.allSettled([...env.daemon._activeTasks.values()]);
    assert.equal(cliRuns, 1, "降级回退 CLI 后 steer 不应触发第二次 T3 CLI 启动（实际 " + cliRuns + " 次）");
  } finally {
    await env.done();
    await mock.close();
  }
});

// ===========================================================================
// 7. Issue #202 无头配对安全红线对抗测试
// ===========================================================================

test("[OK][Issue #202] --no-browser (authMode=headless) 失败即退出，不触发浏览器/回调，且错误与堆栈不含配对码或原始响应体", async () => {
  const PAIR_SECRET = "t3_pair_SECRET_NEVER_LEAK_999";
  const RAW_BODY_SECRET = "upstream_raw_body_LEAK_999_" + PAIR_SECRET;
  const { homeDir, configDir } = authEnv();
  let authUrlCalled = false;
  let fallbackCalled = false;
  const revoked = [];
  const tokenBodies = [];
  const baseFetch = oauthFetchStub({ tokenBodies });
  const fetchImpl = async (url, opts) => {
    if (String(url).endsWith("/oauth/mcp/decision")) {
      return new Response(RAW_BODY_SECRET, { status: 403, headers: { "content-type": "text/plain" } });
    }
    return baseFetch(url, opts);
  };
  const err = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    authMode: "headless",
    openBrowser: false,
    timeoutMs: 5000,
    fetchImpl,
    mintPairingCodeFn: async () => ({ id: "pair_hl_1", credential: PAIR_SECRET }),
    revokePairingCodeFn: async (id) => { revoked.push(id); },
    onFallback: () => { fallbackCalled = true; },
    onAuthUrl: () => { authUrlCalled = true; },
  }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(authUrlCalled, false, "headless 失败绝不能触发 onAuthUrl");
  assert.equal(fallbackCalled, false, "headless 失败绝不能触发 onFallback");
  assert.equal(tokenBodies.length, 0, "headless 失败绝不能换取 token");
  assert.deepEqual(revoked, ["pair_hl_1"]);
  const dumped = util.inspect(err, { depth: 5 }) + String(err.stack) + String(err.message);
  assert.equal(dumped.includes(PAIR_SECRET), false, "异常对象/堆栈泄露了配对码");
  assert.equal(dumped.includes("upstream_raw_body_LEAK_999"), false, "异常对象/堆栈泄露了原始 HTTP 响应体");

  // decision 请求抛出携带配对码的异常时，sanitizeSecretReason 必须将配对码脱敏为 [REDACTED]
  const decisionThrowFetch = async (url, opts) => {
    if (String(url).endsWith("/oauth/mcp/decision")) {
      throw new Error("decision network error with " + PAIR_SECRET);
    }
    return baseFetch(url, opts);
  };
  const redactedErr = await authorizeT3Mcp({
    configDir,
    homeDir,
    env: {},
    authMode: "headless",
    openBrowser: false,
    timeoutMs: 5000,
    fetchImpl: decisionThrowFetch,
    mintPairingCodeFn: async () => ({ id: "pair_hl_2", credential: PAIR_SECRET }),
    revokePairingCodeFn: async () => {},
  }).catch((e) => e);
  assert.ok(redactedErr instanceof Error);
  assert.ok(redactedErr.message.includes("[REDACTED]"), "应触发 sanitizeSecretReason 脱敏为 [REDACTED]");
  assert.equal((util.inspect(redactedErr, { depth: 5 }) + String(redactedErr.stack) + String(redactedErr.message)).includes(PAIR_SECRET), false);
});

test("[OK][Issue #202] redirectTo 篡改防御：伪造 state / 篡改 origin 或 path / 携带 error / 缺 code 一律拒绝且不换取 token", async () => {
  const cases = [
    { name: "forged_state", build: (auth) => `${auth.redirect_uri}?code=evil_code&state=forged_state` },
    { name: "tampered_origin", build: (auth) => `http://evil.example.invalid/callback?code=evil_code&state=${encodeURIComponent(auth.state)}` },
    { name: "tampered_path", build: (auth) => `${new URL(auth.redirect_uri).origin}/other?code=evil_code&state=${encodeURIComponent(auth.state)}` },
    { name: "error_param", build: (auth) => `${auth.redirect_uri}?error=access_denied&state=${encodeURIComponent(auth.state)}` },
    { name: "missing_code", build: (auth) => `${auth.redirect_uri}?state=${encodeURIComponent(auth.state)}` },
    { name: "unparseable_url", build: () => "://not-a-valid-url" },
  ];
  for (const tc of cases) {
    const { homeDir, configDir } = authEnv();
    const tokenBodies = [];
    const revoked = [];
    const baseFetch = oauthFetchStub({ tokenBodies });
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith("/oauth/mcp/decision")) {
        const body = JSON.parse(opts.body || "{}");
        return new Response(JSON.stringify({ redirectTo: tc.build(body.authorization) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(url, opts);
    };
    await assert.rejects(
      () =>
        authorizeT3Mcp({
          configDir,
          homeDir,
          env: {},
          authMode: "headless",
          openBrowser: false,
          timeoutMs: 5000,
          fetchImpl,
          mintPairingCodeFn: async () => ({ id: `pair_${tc.name}`, credential: `cred_${tc.name}` }),
          revokePairingCodeFn: async (id) => { revoked.push(id); },
        }),
      /自动配对失败/,
      tc.name
    );
    assert.equal(tokenBodies.length, 0, `${tc.name} 绝不能换取 token`);
    assert.deepEqual(revoked, [`pair_${tc.name}`], `${tc.name} 应撤销未消费配对码`);
  }
});

test("[OK][Issue #202] 回环与同源校验不可绕过：服务离线或元数据非同源时直接硬失败，绝不签发配对码或回退", async () => {
  // 1) 服务离线
  const offlineHome = mkTmp("ah-adv-off-h-");
  const offlineCfg = mkTmp("ah-adv-off-c-");
  let mintCalled = false;
  let fallbackCalled = false;
  await assert.rejects(
    () =>
      authorizeT3Mcp({
        configDir: offlineCfg,
        homeDir: offlineHome,
        env: {},
        authMode: "auto",
        openBrowser: false,
        mintPairingCodeFn: async () => { mintCalled = true; return { id: "x", credential: "y" }; },
        onFallback: () => { fallbackCalled = true; },
      }),
    /未发现正在运行的 T3 Code 服务/
  );
  assert.equal(mintCalled, false);
  assert.equal(fallbackCalled, false);

  // 2) 元数据 token_endpoint 指向外部域
  const { homeDir, configDir } = authEnv();
  await assert.rejects(
    () =>
      authorizeT3Mcp({
        configDir,
        homeDir,
        env: {},
        authMode: "auto",
        openBrowser: false,
        fetchImpl: oauthFetchStub({ meta: { token_endpoint: "http://evil.example.invalid/token" } }),
        mintPairingCodeFn: async () => { mintCalled = true; return { id: "x", credential: "y" }; },
        onFallback: () => { fallbackCalled = true; },
      }),
    /不属于本机 T3 服务/
  );
  assert.equal(mintCalled, false);
  assert.equal(fallbackCalled, false);
});

test("[OK][Issue #202] 零 shell 执行：baseDir 含空格与 shell 元字符时仍以 shell:false 参数数组直传", async () => {
  const trickyBase = path.join(mkTmp("ah-adv-sh-"), "dir with space; $(echo pwned)");
  const seen = [];
  const fakeSpawn = (file, args, options) => {
    seen.push({ file, args, options });
    const listeners = {};
    const stdoutListeners = {};
    const child = {
      stdout: { on: (ev, fn) => { stdoutListeners[ev] = fn; } },
      stderr: { on: () => {} },
      on: (ev, fn) => { listeners[ev] = fn; },
      kill: () => {},
    };
    queueMicrotask(() => {
      stdoutListeners.data?.(Buffer.from(JSON.stringify({ id: "p_sh", credential: "c_sh" })));
      listeners.close?.(0);
    });
    return child;
  };
  await mintT3PairingCode({ baseDir: trickyBase, platform: "darwin", spawnFn: fakeSpawn });
  await revokeT3PairingCode("p_sh", { baseDir: trickyBase, platform: "darwin", spawnFn: fakeSpawn });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].options.shell, false);
  assert.equal(seen[1].options.shell, false);
  assert.equal(seen[0].args[4], path.resolve(trickyBase));
  assert.equal(seen[1].args[5], path.resolve(trickyBase));
});
