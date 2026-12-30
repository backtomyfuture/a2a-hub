import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LongPollBroker } from "../src/core/broker.mjs";
import { ControllerPresence } from "../src/core/controller-presence.mjs";
import { OAuthService } from "../src/core/oauth.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { createHubRequestHandler, startHubHttpServer } from "../src/server/http-server.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildStandaloneDeps(dir, { ownerToken, publicUrl }) {
  const store = new HubStore(path.join(dir, "hub.db"));
  const fileStore = new FileStore(store, dir);
  const broker = new LongPollBroker(store);
  const controllerPresence = new ControllerPresence();
  const serverSecret = Buffer.from(`secret-${path.basename(dir)}`.padEnd(32, "x"));
  const oauthService = new OAuthService({ store, controllerPresence, serverSecret });
  const taskService = new TaskService(store);
  const workflowService = new WorkflowService(store, taskService, { fileStore });
  store.setChangeHook((ev) => broker.publish(ev));
  return {
    configDir: dir,
    store,
    taskService,
    workflowService,
    broker,
    controllerPresence,
    oauthService,
    fileStore,
    serverSecret,
    ownerToken,
    hubUrlResolver: () => publicUrl,
  };
}

function requestViaHost(port, host, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          Host: host,
          ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("PR01: 单监听按固定 Host 分发到两个独立处理器，public URL / OAuth / Cookie / 静态资源 / 错误响应无串户", async (t) => {
  const dirA = makeTempDir("ah-pr01-a-");
  const dirB = makeTempDir("ah-pr01-b-");
  const depsA = buildStandaloneDeps(dirA, { ownerToken: "tok_owner_alpha", publicUrl: "https://alpha.hub.test" });
  const depsB = buildStandaloneDeps(dirB, { ownerToken: "tok_owner_beta", publicUrl: "https://beta.hub.test" });
  const handlerA = createHubRequestHandler(depsA);
  const handlerB = createHubRequestHandler(depsB);

  const routed = { a: 0, b: 0 };
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();
    if (host === "alpha.hub.test") {
      routed.a += 1;
      void handlerA.handleRequest(req, res);
      return;
    }
    if (host === "beta.hub.test") {
      routed.b += 1;
      void handlerB.handleRequest(req, res);
      return;
    }
    res.writeHead(421, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "unknown_host" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  t.after(async () => {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    handlerA.dispose();
    handlerB.dispose();
    depsA.store.close();
    depsB.store.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  // 未识别 Host 不进入任何处理器
  const unknownRes = await requestViaHost(port, "evil.hub.test", "GET", "/api/v1/health");
  assert.equal(unknownRes.status, 421);
  assert.equal(routed.a, 0);
  assert.equal(routed.b, 0);

  // 交替请求 OAuth 元数据，各自锁定独立 publicUrl
  const prmA = await requestViaHost(port, "alpha.hub.test", "GET", "/.well-known/oauth-protected-resource");
  const prmB = await requestViaHost(port, "beta.hub.test", "GET", "/.well-known/oauth-protected-resource");
  assert.equal(prmA.status, 200);
  assert.equal(prmB.status, 200);
  assert.equal(prmA.json.resource, "https://alpha.hub.test/api/v1/mcp");
  assert.equal(prmB.json.resource, "https://beta.hub.test/api/v1/mcp");

  // 分别登录获取 Cookie，互换 Cookie 均无效
  const loginA = await requestViaHost(port, "alpha.hub.test", "POST", "/api/v1/auth/login", {
    body: { token: "tok_owner_alpha" },
  });
  const loginB = await requestViaHost(port, "beta.hub.test", "POST", "/api/v1/auth/login", {
    body: { token: "tok_owner_beta" },
  });
  assert.equal(loginA.status, 200);
  assert.equal(loginB.status, 200);
  const cookieA = String(loginA.headers["set-cookie"]?.[0] || "").split(";")[0];
  const cookieB = String(loginB.headers["set-cookie"]?.[0] || "").split(";")[0];
  assert.ok(cookieA.startsWith("ah_session="));
  assert.ok(cookieB.startsWith("ah_session="));

  const crossA = await requestViaHost(port, "alpha.hub.test", "GET", "/api/v1/state", {
    headers: { Cookie: cookieB },
  });
  const crossB = await requestViaHost(port, "beta.hub.test", "GET", "/api/v1/state", {
    headers: { Cookie: cookieA },
  });
  assert.equal(crossA.status, 401);
  assert.equal(crossB.status, 401);

  // 各自创建同名 agent 并读取 state，无串户
  const createA = await requestViaHost(port, "alpha.hub.test", "POST", "/api/v1/agents", {
    headers: { Cookie: cookieA },
    body: { id: "writer", name: "Alpha Writer", platform: "claude-code" },
  });
  const createB = await requestViaHost(port, "beta.hub.test", "POST", "/api/v1/agents", {
    headers: { Cookie: cookieB },
    body: { id: "writer", name: "Beta Writer", platform: "claude-code" },
  });
  assert.equal(createA.status, 201);
  assert.equal(createB.status, 201);

  const stateA = await requestViaHost(port, "alpha.hub.test", "GET", "/api/v1/state", {
    headers: { Cookie: cookieA },
  });
  const stateB = await requestViaHost(port, "beta.hub.test", "GET", "/api/v1/state", {
    headers: { Cookie: cookieB },
  });
  assert.equal(stateA.status, 200);
  assert.equal(stateB.status, 200);
  assert.equal(stateA.json.hub_url, "https://alpha.hub.test");
  assert.equal(stateB.json.hub_url, "https://beta.hub.test");
  assert.equal(stateA.json.agents[0].name, "Alpha Writer");
  assert.equal(stateB.json.agents[0].name, "Beta Writer");

  // 静态资源与 404 错误响应正常隔离
  const htmlA = await requestViaHost(port, "alpha.hub.test", "GET", "/");
  assert.equal(htmlA.status, 200);
  assert.match(String(htmlA.headers["content-type"] || ""), /text\/html/);
  const notFoundB = await requestViaHost(port, "beta.hub.test", "GET", "/api/v1/does-not-exist", {
    headers: { Cookie: cookieB },
  });
  assert.equal(notFoundB.status, 404);
  assert.equal(notFoundB.json.error, "not_found");
});

test("PR01: startHubHttpServer 保持原签名、超时配置并在 close 时自动 dispose 状态缓存监听", async (t) => {
  const dir = makeTempDir("ah-pr01-compat-");
  const deps = buildStandaloneDeps(dir, { ownerToken: "tok_compat", publicUrl: "" });
  delete deps.hubUrlResolver;

  const started = startHubHttpServer({ ...deps, listen: "127.0.0.1:0" });
  assert.equal(started.server.requestTimeout, 90_000);
  assert.equal(started.server.keepAliveTimeout, 65_000);
  assert.equal(started.server.headersTimeout, 66_000);
  assert.equal(typeof started.enrichStateSnapshot, "function");
  assert.equal(typeof started.issueLoopbackLoginCode, "function");
  assert.equal(typeof started.handleRequest, "function");
  assert.equal(typeof started.dispose, "function");
  assert.equal(deps.broker._invalidationListeners.size, 1);
  assert.equal(deps.store._commitListeners.size, 1);

  await new Promise((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  const { port } = started.server.address();
  const res = await requestViaHost(port, `127.0.0.1:${port}`, "GET", "/api/v1/state", {
    headers: { Authorization: "Bearer tok_compat" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.hub_url, `http://127.0.0.1:${port}`);

  await new Promise((resolve) => {
    started.server.close(() => resolve());
    started.server.closeAllConnections?.();
  });
  assert.equal(deps.broker._invalidationListeners.size, 0);
  assert.equal(deps.store._commitListeners.size, 0);

  deps.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
