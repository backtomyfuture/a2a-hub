import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadOrCreateServerSecret } from "../src/core/server-secret.mjs";
import { LongPollBroker } from "../src/core/broker.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { startHubHttpServer } from "../src/server/http-server.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";

async function startTestServer(ownerToken = "owner_secret_token") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-auth-"));
  const store = new HubStore(path.join(dir, "hub.db"));
  const fileStore = new FileStore(store, dir);
  const broker = new LongPollBroker(store);
  const serverSecret = loadOrCreateServerSecret(dir);
  const taskService = new TaskService(store);
  store.setChangeHook((ev) => broker.publish(ev));

  const { server, issueLoopbackLoginCode } = startHubHttpServer({
    configDir: dir,
    store,
    taskService,
    broker,
    fileStore,
    serverSecret,
    ownerToken,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store,
    taskService,
    issueLoopbackLoginCode,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Auth: /api/v1/auth/login 兑换 HttpOnly Cookie，/?token= 不再种 Cookie，非授权请求返回 401", async () => {
  const srv = await startTestServer("my_secret_123");
  try {
    const health = await fetch(`${srv.baseUrl}/api/v1/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`${srv.baseUrl}/api/v1/state`);
    assert.equal(unauth.status, 401);

    // Wave 1: GET /?token= 已废弃，不得兑换会话 Cookie
    const legacyTokenUrl = await fetch(`${srv.baseUrl}/?token=my_secret_123`, { redirect: "manual" });
    assert.equal(legacyTokenUrl.status, 200);
    assert.equal(legacyTokenUrl.headers.get("set-cookie"), null);

    const loginRes = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "my_secret_123" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie");
    assert.ok(cookie.includes("HttpOnly"));
    assert.ok(cookie.includes("SameSite=Lax"));

    const cookiePair = cookie.split(";")[0];
    const authedState = await fetch(`${srv.baseUrl}/api/v1/state`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(authedState.status, 200);
  } finally {
    await srv.close();
  }
});

test("Auth Matrix: Worker / Leader / Device 权限隔离与防冒充、审批严格归属机主", async () => {
  const srv = await startTestServer("owner_tok");
  try {
    const devA = srv.store.upsertDevice({ id: "dev-a", name: "Dev A", issueToken: true });
    const devB = srv.store.upsertDevice({ id: "dev-b", name: "Dev B", issueToken: true });
    const worker1 = srv.store.createAgent({ id: "worker-1", name: "W1", role: "worker", approval_policy: "always" });
    const worker2 = srv.store.createAgent({ id: "worker-2", name: "W2", role: "worker" });
    const leader1 = srv.store.createAgent({ id: "leader-1", name: "L1", role: "leader" });

    // Worker 不能派单、不能看 Leader updates、不能冒充 register、不能看别的 Worker 邮箱
    const wPostTask = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${worker1.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "worker-2", input_text: "hi" }),
    });
    assert.equal(wPostTask.status, 403);

    const wSpoofReg = await fetch(`${srv.baseUrl}/api/v1/agents/register`, {
      method: "POST",
      headers: { Authorization: `Bearer ${worker1.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "worker-2" }),
    });
    assert.equal(wSpoofReg.status, 403);

    const wCrossCheck = await fetch(`${srv.baseUrl}/api/v1/agents/worker-2/check`, {
      headers: { Authorization: `Bearer ${worker1.token}` },
    });
    assert.equal(wCrossCheck.status, 403);

    const dCrossSync = await fetch(`${srv.baseUrl}/api/v1/devices/dev-b/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ workers: [] }),
    });
    assert.equal(dCrossSync.status, 403);

    // Leader 可以派给 approval_policy=always 的 worker-1，自动进入 auth-required
    const lPost = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leader1.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "worker-1", title: "敏感变更", input_text: "update prod" }),
    });
    assert.equal(lPost.status, 201);
    const created = (await lPost.json()).tasks[0];
    assert.equal(created.state, "auth-required");

    // 即使是 Leader 也绝不能自己批准 auth-required，必须机主 (owner) 批准
    const lApprove = await fetch(`${srv.baseUrl}/api/v1/approvals/${created.id}/decide`, {
      method: "POST",
      headers: { Authorization: "Bearer " + leader1.token, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(lApprove.status, 403);

    const oApprove = await fetch(`${srv.baseUrl}/api/v1/approvals/${created.id}/decide`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(oApprove.status, 200);
    const decided = (await oApprove.json()).task;
    assert.equal(decided.state, "submitted");
  } finally {
    await srv.close();
  }
});

test("File Auth Matrix: 扇出多节点自动授权下载、回执与回复附件互访及越权引用拦截", async () => {
  const srv = await startTestServer("owner_tok");
  try {
    const devA = srv.store.upsertDevice({ id: "dev-a", name: "Dev A", issueToken: true });
    const devB = srv.store.upsertDevice({ id: "dev-b", name: "Dev B", issueToken: true });
    srv.store.syncDeviceWorkers("dev-a", [{ key: "cli", name: "Dev A CLI" }]);
    srv.store.syncDeviceWorkers("dev-b", [{ key: "cli", name: "Dev B CLI" }]);

    const leader = srv.store.createAgent({ id: "muse", name: "Muse", role: "leader" });
    const cloudWorker = srv.store.createAgent({ id: "grok-bot", name: "Grok", role: "worker" });
    const bystander = srv.store.createAgent({ id: "bystander", name: "Other", role: "worker" });
    const badLeader = srv.store.createAgent({ id: "evil-leader", name: "Evil", role: "leader" });

    // 1) Leader 上传文件（task_id=null），随后扇出派给设备节点与云端节点
    const upRes = await fetch(`${srv.baseUrl}/api/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leader.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "hub-probe.txt", content: "CODE=MANGO-4729", mime: "text/plain" }),
    });
    assert.equal(upRes.status, 201);
    const probeFile = (await upRes.json()).file;
    assert.equal(probeFile.task_id, undefined);
    assert.deepEqual(srv.store.listFileLinkedTasks(probeFile.id), []);

    // 越权窃取防护：第三方 Leader 不能在派单中引用别人的文件 ID
    const stealResp = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${badLeader.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        to: ["bystander"],
        title: "越权引用",
        input_text: "read",
        attachments: [{ uri: probeFile.uri }],
      }),
    });
    assert.equal(stealResp.status, 403);

    // 正常扇出派单给 dev-a--cli 与 grok-bot
    const dispResp = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leader.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        to: ["dev-a--cli", "grok-bot"],
        title: "扇出读附件",
        input_text: "读取附件并汇报验证码",
        attachments: [{ uri: probeFile.uri }],
      }),
    });
    assert.equal(dispResp.status, 201);
    const dispJson = await dispResp.json();
    assert.equal(dispJson.tasks.length, 2);
    assert.equal(dispJson.tasks[0].attachments[0].size, 15);
    assert.equal(dispJson.tasks[0].attachments[0].download_path, `/api/v1/files/${probeFile.id}`);

    // 2) 设备节点 (dev-a) 与云端节点 (grok-bot) 均可下载原文件及元数据；未参与节点 (dev-b / bystander) 返回 403
    for (const tok of [devA.token, cloudWorker.token, leader.token]) {
      const dl = await fetch(`${srv.baseUrl}/api/v1/files/${probeFile.id}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(dl.status, 200);
      assert.equal(await dl.text(), "CODE=MANGO-4729");

      const meta = await fetch(`${srv.baseUrl}/api/v1/files/${probeFile.id}/meta`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(meta.status, 200);
    }

    for (const tok of [devB.token, bystander.token, badLeader.token]) {
      const denyDl = await fetch(`${srv.baseUrl}/api/v1/files/${probeFile.id}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(denyDl.status, 403);

      const denyMeta = await fetch(`${srv.baseUrl}/api/v1/files/${probeFile.id}/meta`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(denyMeta.status, 403);
    }

    // 3) Worker 上传回执文件并在 complete 时附带，Leader 可下载，bystander 仍为 403
    const workerTask = dispJson.tasks.find((t) => t.to_agent_id === "grok-bot");
    await fetch(`${srv.baseUrl}/api/v1/tasks/${workerTask.id}/claim`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloudWorker.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const outUp = await fetch(`${srv.baseUrl}/api/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloudWorker.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "result.json", content: "{\"code\":\"MANGO-4729\"}", mime: "application/json" }),
    });
    const outFile = (await outUp.json()).file;
    const compResp = await fetch(`${srv.baseUrl}/api/v1/tasks/${workerTask.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloudWorker.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ summary: "OK", text: "已读取", attachments: [outFile.uri] }),
    });
    assert.equal(compResp.status, 200);

    const leaderDlOut = await fetch(`${srv.baseUrl}/api/v1/files/${outFile.id}`, {
      headers: { Authorization: `Bearer ${leader.token}` },
    });
    assert.equal(leaderDlOut.status, 200);
    assert.equal(await leaderDlOut.text(), "{\"code\":\"MANGO-4729\"}");

    const bystanderDlOut = await fetch(`${srv.baseUrl}/api/v1/files/${outFile.id}`, {
      headers: { Authorization: `Bearer ${bystander.token}` },
    });
    assert.equal(bystanderDlOut.status, 403);
  } finally {
    await srv.close();
  }
});

function httpRequest(baseUrl, pathAndQuery, { method = "GET", headers = {}, body } = {}) {
  const u = new URL(pathAndQuery, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = raw;
        try { parsed = raw ? JSON.parse(raw) : raw; } catch {}
        const setCookie = res.headers["set-cookie"]
          ? [].concat(res.headers["set-cookie"]).join("\n")
          : "";
        resolve({
          status: res.statusCode,
          headers: res.headers,
          location: res.headers.location || "",
          setCookie,
          body: parsed,
          raw,
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

function hasLiveSessionCookie(setCookie) {
  return /ah_session=[^;]+/.test(setCookie) && !setCookie.includes("Max-Age=0");
}

test("Auth: 本机一次性登录码仅回环可兑换一次，过期与非回环拒绝", async () => {
  const {
    createLoopbackLoginIssuer,
    isLoopbackAddress,
    isLoopbackHost,
    isLoopbackRequest,
  } = await import("../src/server/loopback-login.mjs");

  const loopbackReq = { socket: { remoteAddress: "127.0.0.1" } };
  const v6Req = { socket: { remoteAddress: "::1" } };
  const mappedReq = { socket: { remoteAddress: "::ffff:127.0.0.1" } };
  const remoteReq = { socket: { remoteAddress: "203.0.113.10" } };
  const spoofedReq = {
    socket: { remoteAddress: "203.0.113.10" },
    headers: { "x-forwarded-for": "127.0.0.1" },
  };

  assert.equal(isLoopbackAddress("127.0.0.2"), true, "应接受 127.0.0.0/8");
  assert.equal(isLoopbackHost(""), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("localhost:8787"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.0.1:18766"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("[::1]:8787"), true);
  assert.equal(isLoopbackHost("my-hub.example.com"), false);
  assert.equal(isLoopbackHost("my-hub.example.com:443"), false);
  assert.equal(isLoopbackRequest(loopbackReq), true);
  assert.equal(isLoopbackRequest(v6Req), true);
  assert.equal(isLoopbackRequest(mappedReq), true);
  assert.equal(isLoopbackRequest(remoteReq), false);
  assert.equal(isLoopbackRequest(spoofedReq), false, "不得因 X-Forwarded-For 把远端当成回环");
  assert.equal(
    isLoopbackRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "my-hub.example.com" } }),
    false,
    "回环套接字配公网 Host 不得视为本机兑换"
  );
  assert.equal(
    isLoopbackRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:8787" } }),
    true
  );

  const issuer = createLoopbackLoginIssuer({ ttlMs: 60_000 });
  const issued = issuer.issue(1_000);
  assert.ok(issued.code.startsWith("ah_login_"));
  assert.equal(issuer.consume(issued.code, loopbackReq, 1_000).ok, true);
  const reused = issuer.consume(issued.code, loopbackReq, 1_001);
  assert.equal(reused.ok, false);
  assert.equal(reused.reason, "invalid");

  const expIssuer = createLoopbackLoginIssuer({ ttlMs: 5_000 });
  const expired = expIssuer.issue(10_000);
  const expiredRes = expIssuer.consume(expired.code, loopbackReq, 15_001);
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.reason, "expired");

  const remoteIssuer = createLoopbackLoginIssuer({ ttlMs: 60_000 });
  const remoteCode = remoteIssuer.issue(1_000);
  const remoteRes = remoteIssuer.consume(remoteCode.code, remoteReq, 1_000);
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteRes.reason, "not_loopback");
  assert.equal(remoteIssuer.consume(remoteCode.code, loopbackReq, 1_000).ok, true, "远端误用不得核销该码");

  const srv = await startTestServer("owner_login_tok");
  try {
    const issuedHttp = srv.issueLoopbackLoginCode();
    const exchange = await fetch(`${srv.baseUrl}/?login=${encodeURIComponent(issuedHttp.code)}`, { redirect: "manual" });
    assert.equal(exchange.status, 302);
    assert.equal(exchange.headers.get("location"), "/");
    const cookie = exchange.headers.get("set-cookie") || "";
    assert.ok(cookie.includes("HttpOnly"));
    assert.ok(cookie.includes("SameSite=Lax"));
    const cookiePair = cookie.split(";")[0];
    const authed = await fetch(`${srv.baseUrl}/api/v1/state`, { headers: { Cookie: cookiePair } });
    assert.equal(authed.status, 200);

    const reuse = await fetch(`${srv.baseUrl}/?login=${encodeURIComponent(issuedHttp.code)}`, { redirect: "manual" });
    assert.equal(reuse.status, 302, "失败兑换应 302 到干净 /，剥离 ?login=");
    assert.equal(reuse.headers.get("location"), "/");
    const reuseCookie = reuse.headers.get("set-cookie") || "";
    assert.equal(hasLiveSessionCookie(reuseCookie), false);

    const bad = await fetch(`${srv.baseUrl}/?login=ah_login_notreal`, { redirect: "manual" });
    assert.equal(bad.status, 302);
    assert.equal(bad.headers.get("location"), "/");
    assert.equal(hasLiveSessionCookie(bad.headers.get("set-cookie") || ""), false);

    const unauth = await fetch(`${srv.baseUrl}/api/v1/state`);
    assert.equal(unauth.status, 401);

    const tunnelCode = srv.issueLoopbackLoginCode();
    const port = new URL(srv.baseUrl).port;
    const publicHost = await httpRequest(srv.baseUrl, `/?login=${encodeURIComponent(tunnelCode.code)}`, {
      headers: { Host: "my-hub.example.com" },
    });
    assert.equal(publicHost.status, 302, "公网 Host 应被拒绝");
    assert.equal(publicHost.location, "/");
    assert.equal(hasLiveSessionCookie(publicHost.setCookie), false, "公网 Host 拒绝时不得种 Cookie");

    const loopbackHost = await httpRequest(srv.baseUrl, `/?login=${encodeURIComponent(tunnelCode.code)}`, {
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(loopbackHost.status, 302, "公网 Host 拒绝不得废码，本机 Host 仍可兑换");
    assert.equal(loopbackHost.location, "/");
    assert.ok(hasLiveSessionCookie(loopbackHost.setCookie), "本机 Host 兑换应种会话 Cookie");

    // 废弃 ?token= 后，URL 直传口令不再种 Cookie
    const legacy = await fetch(`${srv.baseUrl}/?token=owner_login_tok`, { redirect: "manual" });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get("set-cookie"), null);
  } finally {
    await srv.close();
  }
});

test("Auth: 畸形 Cookie 百分号编码不得使鉴权崩溃为 500", async () => {
  const srv = await startTestServer("owner_login_tok");
  try {
    const malformed = "foo=%ZZ; bar=ok; ah_session=%E0%A4%A";
    const unauth = await fetch(`${srv.baseUrl}/api/v1/state`, { headers: { Cookie: malformed } });
    assert.equal(unauth.status, 401, "畸形 Cookie 应视为未登录，而不是 500");

    const session = await fetch(`${srv.baseUrl}/api/v1/auth/session`, { headers: { Cookie: malformed } });
    assert.equal(session.status, 200);
    const body = await session.json();
    assert.equal(body.authenticated, false);

    const issued = srv.issueLoopbackLoginCode();
    const exchange = await fetch(`${srv.baseUrl}/?login=${encodeURIComponent(issued.code)}`, { redirect: "manual" });
    assert.equal(exchange.status, 302);
    const cookiePair = (exchange.headers.get("set-cookie") || "").split(";")[0];
    const mixed = `${malformed}; ${cookiePair}`;
    const authed = await fetch(`${srv.baseUrl}/api/v1/state`, { headers: { Cookie: mixed } });
    assert.equal(authed.status, 200, "有效会话 Cookie 夹杂畸形第三方 Cookie 时仍应能登录");
  } finally {
    await srv.close();
  }
});

test("Auth: Leader 任务列表与跨 Leader 附件只读对齐 actorCanReadTask", async () => {
  const srv = await startTestServer("owner_tok");
  try {
    const leaderA = srv.store.createAgent({ id: "leader-a", name: "Leader A", role: "leader" });
    const leaderB = srv.store.createAgent({ id: "leader-b", name: "Leader B", role: "leader" });
    const workerA = srv.store.createAgent({ id: "worker-a", name: "Worker A", role: "worker" });
    const workerB = srv.store.createAgent({ id: "worker-b", name: "Worker B", role: "worker" });

    const dispatched = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leaderA.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "worker-a", title: "A 的任务", input_text: "给 A 做" }),
    });
    assert.equal(dispatched.status, 201);
    const task = (await dispatched.json()).tasks[0];

    const upload = await fetch(`${srv.baseUrl}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${leaderA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "brief.txt",
        mime: "text/plain",
        content: "leader-a-secret-brief",
        task_id: task.id,
      }),
    });
    assert.equal(upload.status, 201);
    const file = (await upload.json()).file;

    const listAll = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      headers: { Authorization: `Bearer ${leaderB.token}` },
    });
    assert.equal(listAll.status, 200);
    const allIds = ((await listAll.json()).tasks || []).map((t) => t.id);
    assert.ok(allIds.includes(task.id), "Leader B 默认应能在任务列表中看到 Leader A 的任务");

    const listMine = await fetch(`${srv.baseUrl}/api/v1/tasks?scope=mine`, {
      headers: { Authorization: `Bearer ${leaderB.token}` },
    });
    assert.equal(listMine.status, 200);
    const mineIds = ((await listMine.json()).tasks || []).map((t) => t.id);
    assert.equal(mineIds.includes(task.id), false, "scope=mine 不得混入其他 Leader 的任务");

    const workerList = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      headers: { Authorization: `Bearer ${workerB.token}` },
    });
    assert.equal(workerList.status, 200);
    const workerIds = ((await workerList.json()).tasks || []).map((t) => t.id);
    assert.equal(workerIds.includes(task.id), false, "无关 Worker 不得出现在他人任务列表中");

    // 附件防窃取：只读查看任务不等于可下载未参与任务的附件，也不得把该文件再派给自己的 Worker。
    const leaderDl = await fetch(`${srv.baseUrl}/api/v1/files/${file.id}`, {
      headers: { Authorization: `Bearer ${leaderB.token}` },
    });
    assert.equal(leaderDl.status, 403, "未参与任务的 Leader 不得下载该附件");

    const steal = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leaderB.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "worker-b",
        title: "越权引用附件",
        input_text: "read",
        attachments: [{ uri: file.uri || `hub://files/${file.id}` }],
      }),
    });
    assert.equal(steal.status, 403, "未参与任务的 Leader 不得在派单中引用该附件");

    const workerDl = await fetch(`${srv.baseUrl}/api/v1/files/${file.id}`, {
      headers: { Authorization: `Bearer ${workerB.token}` },
    });
    assert.equal(workerDl.status, 403, "无关 Worker 仍不得下载该附件");

    const detail = await fetch(`${srv.baseUrl}/api/v1/tasks/${task.id}`, {
      headers: { Authorization: `Bearer ${leaderB.token}` },
    });
    assert.equal(detail.status, 200);
  } finally {
    await srv.close();
  }
});

test("HTTP: 超限请求体返回完整 413 JSON，且随后的正常请求不受影响", async () => {
  const srv = await startTestServer("owner_tok");
  try {
    const oversized = `{"title":"${"x".repeat(2 * 1024 * 1024 + 64)}","to":"nobody"}`;
    const res = await fetch(`${srv.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: "Bearer owner_tok", "Content-Type": "application/json" },
      body: oversized,
    });
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, "payload_too_large");
    assert.match(String(body.message || ""), /过大/);

    const health = await fetch(`${srv.baseUrl}/api/v1/health`);
    assert.equal(health.status, 200);
    const ok = await health.json();
    assert.equal(ok.ok, true);

    const early = await httpRequest(srv.baseUrl, "/api/v1/tasks", {
      method: "POST",
      headers: {
        Authorization: "Bearer owner_tok",
        "Content-Type": "application/json",
        "Content-Length": String(3 * 1024 * 1024),
      },
    });
    assert.equal(early.status, 413, "声明的 Content-Length 超限应提前 413，无需再发完整正文");
    assert.equal(early.body?.error, "payload_too_large");
    const conn = String(early.headers.connection || early.headers.Connection || "");
    assert.match(conn, /close/i);

    const health2 = await fetch(`${srv.baseUrl}/api/v1/health`);
    assert.equal(health2.status, 200);
  } finally {
    await srv.close();
  }
});
