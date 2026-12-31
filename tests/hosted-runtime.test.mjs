import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// node:test 的 after 钩子按注册顺序执行；资源须逆序释放，且每拿到一个就立即登记。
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

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function within(promise, message, ms = 10_000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function eventually(fn, message, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(message);
}

async function boot(t, options) {
  const rt = await startHubRuntime(options);
  defer(t, () => within(rt.stop(), "stop() 超时"));
  return rt;
}

function makeHostedPolicy({ csrf = "csrf_default", loggedIn = true, quota = undefined } = {}) {
  return {
    ...(quota !== undefined ? { quota } : {}),
    async resolveOwner(req) {
      if (!loggedIn) return null;
      const cookie = String(req.headers.cookie || "");
      if (!cookie.includes("hosted_sid=ok")) return null;
      return {
        id: "owner",
        kind: "owner",
        authenticated: true,
        viaCookie: true,
        csrfToken: csrf,
      };
    },
    async beginLogin(_req, res) {
      res.writeHead(302, { Location: "https://cloud.example.test/login" });
      res.end();
    },
    async logout(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, logged_out: true }));
    },
  };
}

function reqViaServer(port, host, method, reqPath, { headers = {}, body = null } = {}) {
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
    req.setTimeout(10_000, () => req.destroy(new Error(`请求超时: ${method} ${reqPath}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("PR02: 托管参数校验在开库、生成密钥和建目录前快速失败", { timeout: 30_000 }, async (t) => {
  const base = makeTempDir("ah-hosted-fail-");
  defer(t, () => fs.rmSync(base, { recursive: true, force: true }));

  const d1 = path.join(base, "no-policy");
  await assert.rejects(
    () => boot(t, { configDir: d1, hosted: true, publicUrl: "https://a.hub.test", withDeviceDaemon: false }),
    (err) => err?.code === "hosted_policy_required"
  );
  assert.equal(fs.existsSync(d1), false);

  const d2 = path.join(base, "with-daemon");
  await assert.rejects(
    () =>
      boot(t, {
        configDir: d2,
        hosted: true,
        publicUrl: "https://a.hub.test",
        hostedPolicy: makeHostedPolicy(),
        withDeviceDaemon: true,
      }),
    (err) => err?.code === "hosted_device_daemon_forbidden"
  );
  assert.equal(fs.existsSync(d2), false);

  const d3 = path.join(base, "bad-url");
  await assert.rejects(
    () =>
      boot(t, {
        configDir: d3,
        hosted: true,
        publicUrl: "ftp://invalid.test",
        hostedPolicy: makeHostedPolicy(),
        withDeviceDaemon: false,
      }),
    (err) => err?.code === "invalid_hosted_public_url"
  );
  assert.equal(fs.existsSync(d3), false);
});

test("PR02: 双托管租户同监听并行运行，停甲不影响乙的 SSE / 长轮询 / 派单终态，甲重开取回原记录", { timeout: 30_000 }, async (t) => {
  const dirA = makeTempDir("ah-hosted-a-");
  defer(t, () => fs.rmSync(dirA, { recursive: true, force: true }));
  const dirB = makeTempDir("ah-hosted-b-");
  defer(t, () => fs.rmSync(dirB, { recursive: true, force: true }));
  const policyA = makeHostedPolicy({ csrf: "csrf_alpha" });
  const policyB = makeHostedPolicy({ csrf: "csrf_beta" });

  let rtA = await boot(t, {
    configDir: dirA,
    hosted: true,
    publicUrl: "https://alpha.hub.test",
    env: {},
    hostedPolicy: policyA,
    withDeviceDaemon: false,
  });
  const rtB = await boot(t, {
    configDir: dirB,
    hosted: true,
    publicUrl: "https://beta.hub.test",
    env: {},
    hostedPolicy: policyB,
    withDeviceDaemon: false,
  });

  // 确认 hosted 不监听、不生成 hub_runtime.json / app.env 机主口令、不起 DeviceDaemon 与飞书 WS
  assert.equal(rtA.server, null);
  assert.equal(rtA.port, null);
  assert.equal(rtA.ownerToken, "");
  assert.equal(rtA.deviceDaemon, null);
  assert.equal(rtA.feishuApproval, null);
  assert.equal(fs.existsSync(path.join(dirA, "hub_runtime.json")), false);
  assert.equal(fs.existsSync(path.join(dirA, "app.env")), false);

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();
    if (host === "alpha.hub.test" && rtA) {
      void rtA.handleHttpRequest(req, res);
      return;
    }
    if (host === "beta.hub.test") {
      void rtB.handleHttpRequest(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  defer(t, () => closeServer(server));
  const { port } = server.address();

  // 壳直调 store 为甲乙分别建同名 writer 助手
  const agentA = rtA.store.createAgent({ id: "writer", name: "Writer A", role: "worker", platform: "generic", issueToken: true });
  const agentB = rtB.store.createAgent({ id: "writer", name: "Writer B", role: "worker", platform: "generic", issueToken: true });

  // 甲乙各自在相同 context_id 下派单
  const dispA = await reqViaServer(port, "alpha.hub.test", "POST", "/api/v1/tasks", {
    headers: { Cookie: "hosted_sid=ok", Origin: "https://alpha.hub.test", "X-AH-CSRF": "csrf_alpha" },
    body: { to: "writer", title: "Alpha Task", input: "alpha payload", context_id: "ctx_shared" },
  });
  assert.equal(dispA.status, 201);
  const taskAId = dispA.json.tasks[0].id;
  assert.equal(rtA.isIdle(), false);

  // 乙建立 SSE 和 Agent 长轮询连接
  const sseEvents = [];
  const sseReq = http.request({
    host: "127.0.0.1",
    port,
    method: "GET",
    path: "/api/v1/events",
    headers: { Host: "beta.hub.test", Cookie: "hosted_sid=ok" },
  });
  defer(t, () => sseReq.destroy());
  const sseReady = new Promise((resolve, reject) => {
    sseReq.on("error", reject);
    sseReq.on("response", (res) => {
      res.on("data", (chunk) => {
        const s = chunk.toString("utf8");
        sseEvents.push(s);
        if (s.includes("event: ready")) resolve(res);
      });
    });
  });
  sseReq.end();
  const sseRes = await within(sseReady, "乙的 SSE 未就绪");
  assert.equal(rtB.isIdle(), false);

  const pollBPromise = reqViaServer(port, "beta.hub.test", "GET", `/api/v1/agents/writer/poll?since=${rtB.broker.currentSeq()}&timeout=15`, {
    headers: { Authorization: `Bearer ${agentB.token}` },
  });
  pollBPromise.catch(() => {});
  await eventually(() => rtB.broker._waiters.size === 1, "乙的长轮询未挂起");

  // 停甲（并发重复调用 stop）
  await Promise.all([rtA.stop(), rtA.stop()]);
  rtA = null;

  // 乙在甲停止后继续派单、长轮询收到任务、认领并完成
  const dispB = await reqViaServer(port, "beta.hub.test", "POST", "/api/v1/tasks", {
    headers: { Cookie: "hosted_sid=ok", Origin: "https://beta.hub.test", "X-AH-CSRF": "csrf_beta" },
    body: { to: "writer", title: "Beta Task", input: "beta payload", context_id: "ctx_shared" },
  });
  assert.equal(dispB.status, 201);
  const taskBId = dispB.json.tasks[0].id;

  const pollB = await pollBPromise;
  assert.equal(pollB.status, 200);
  assert.equal(pollB.json.tasks.length, 1);
  assert.equal(pollB.json.tasks[0].id, taskBId);
  await eventually(
    () => sseEvents.join("").includes(taskBId),
    "甲停止后乙的 SSE 未收到本户派单事件"
  );
  assert.equal(sseEvents.join("").includes(taskAId), false);

  const claimB = await reqViaServer(port, "beta.hub.test", "POST", `/api/v1/tasks/${taskBId}/claim`, {
    headers: { Authorization: `Bearer ${agentB.token}` },
    body: {},
  });
  assert.equal(claimB.status, 200);
  const completeB = await reqViaServer(port, "beta.hub.test", "POST", `/api/v1/tasks/${taskBId}/complete`, {
    headers: { Authorization: `Bearer ${agentB.token}` },
    body: { summary: "beta done", text: "beta output", claim_token: claimB.json.task.claim_token },
  });
  assert.equal(completeB.status, 200);
  assert.equal(completeB.json.task.state, "completed");

  sseReq.destroy();
  sseRes.destroy();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rtB.isIdle(), true);

  // 重开甲并取回原记录
  rtA = await boot(t, {
    configDir: dirA,
    hosted: true,
    publicUrl: "https://alpha.hub.test",
    env: {},
    hostedPolicy: policyA,
    withDeviceDaemon: false,
  });
  const readA = await reqViaServer(port, "alpha.hub.test", "GET", `/api/v1/tasks/${taskAId}`, {
    headers: { Cookie: "hosted_sid=ok" },
  });
  assert.equal(readA.status, 200);
  assert.equal(readA.json.task.title, "Alpha Task");
  assert.equal(readA.json.task.context_id, "ctx_shared");
});

test("PR02/PR08: isIdle 不把内部监听当长连，跟踪异步回调与两类 MCP Events 延迟重试，drain 防关库后回调", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-idle-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = await boot(t, {
    configDir: dir,
    hosted: true,
    publicUrl: "https://idle.hub.test",
    env: {},
    hostedPolicy: { ...makeHostedPolicy({ csrf: "csrf_idle" }), allowOutbound: true },
    withDeviceDaemon: false,
  });

  // 刚启动时有内部 _invalidationListeners，但无外部连接 -> 必须判定为空闲
  assert.equal(rt.broker._invalidationListeners.size, 1);
  assert.equal(rt.isIdle(), true);
  assert.deepEqual(rt.getIdleStatus().reasons, []);

  // 模拟 MCP Events 退避重试定时器与复查定时器 -> isIdle 必须返回 false
  const dummyRetry = setTimeout(() => {}, 60_000);
  dummyRetry.unref();
  rt.mcpEvents._retryTimers.set("sub_retry", dummyRetry);
  assert.equal(rt.isIdle(), false);
  assert.ok(rt.getIdleStatus().reasons.includes("mcp_events_delayed_work"));
  clearTimeout(dummyRetry);
  rt.mcpEvents._retryTimers.delete("sub_retry");
  assert.equal(rt.isIdle(), true);

  const dummyRecheck = setTimeout(() => {}, 60_000);
  dummyRecheck.unref();
  rt.mcpEvents._recheckTimers.set("sub_recheck", dummyRecheck);
  assert.equal(rt.isIdle(), false);
  assert.ok(rt.getIdleStatus().reasons.includes("mcp_events_delayed_work"));
  clearTimeout(dummyRecheck);
  rt.mcpEvents._recheckTimers.delete("sub_recheck");
  assert.equal(rt.isIdle(), true);

  // 模拟在途异步回调（notifier.sendAlert），确认 drain 等待完成且 stop 后不会报错
  let releaseFetch;
  const fetchEntered = new Promise((r) => { releaseFetch = r; });
  let resolveSlow;
  const slowPromise = new Promise((r) => { resolveSlow = r; });
  defer(t, () => resolveSlow());
  // 托管通知走 _httpSender 严格出站而非 fetchFn；替换它以保证零外联
  let sends = 0;
  rt.notifier._httpSender = async () => {
    sends += 1;
    releaseFetch();
    await slowPromise;
    return { status: 200, text: "{}" };
  };
  rt.notifier.updateEnv({ AH_NOTIFY_WEBHOOK: "https://hook.example.test/notify" });
  const alertPromise = rt.notifier.sendAlert({ title: "t", body: "b" });
  await within(fetchEntered, "通知发送器未被调用");
  assert.equal(rt.isIdle(), false);
  assert.ok(rt.getIdleStatus().reasons.includes("async_callbacks_in_flight"));

  const drainPromise = rt.drain({ timeoutMs: 2000 });
  // 排空中新请求应被拒 503
  let status503 = 0;
  const mockReq = { method: "GET", url: "/api/v1/health", headers: {} };
  const mockRes = {
    writableEnded: false,
    destroyed: false,
    writeHead(s) { status503 = s; },
    end() { this.writableEnded = true; },
  };
  await rt.handleHttpRequest(mockReq, mockRes);
  assert.equal(status503, 503);

  resolveSlow();
  const drainRes = await within(drainPromise, "drain 未返回");
  const alertRes = await within(alertPromise, "在途通知未结束");
  assert.equal(alertRes.sent, 1);
  assert.equal(drainRes.ok, true);
  assert.equal(drainRes.timedOut, false);
  assert.equal(drainRes.remainingAsync, 0);

  await rt.stop();
  // 停后再次调用包装后的异步入口不抛已关库异常
  const afterStop = await rt.notifier.sendAlert({ title: "late", body: "late" });
  assert.equal(afterStop.sent, 0);
  assert.equal(sends, 1);
});

test("PR02: 重复 100 轮开关租户，验证监听器与资源无累积泄漏", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-100-");
  const policy = makeHostedPolicy({ csrf: "csrf_100" });
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));

  const baselineUncaught = process.listenerCount("uncaughtException");
  const baselineSigint = process.listenerCount("SIGINT");

  for (let i = 0; i < 100; i++) {
    const rt = await boot(t, {
      configDir: dir,
      hosted: true,
      publicUrl: "https://cycle.hub.test",
      env: {},
      hostedPolicy: policy,
      withDeviceDaemon: false,
    });
    assert.equal(rt.isIdle(), true);
    await rt.stop();
    assert.equal(rt.broker._invalidationListeners.size, 0);
    assert.equal(rt.store._commitListeners.size, 0);
    assert.equal(rt.store.changeHook, null);
  }

  assert.equal(process.listenerCount("uncaughtException"), baselineUncaught);
  assert.equal(process.listenerCount("SIGINT"), baselineSigint);
});

test("PR02/PR04 集成: stop() 调用 fileStore.close() 从共享配额协调器注销，不留悬空引用", { timeout: 30_000 }, async (t) => {
  const dir = makeTempDir("ah-hosted-quota-close-");
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true }));

  const { HostedStorageQuotaCoordinator } = await import("../src/store/hosted-quota.mjs");
  const coordinator = new HostedStorageQuotaCoordinator();

  const rt = await boot(t, {
    configDir: dir,
    hosted: true,
    publicUrl: "https://quota.hub.test",
    env: {},
    hostedPolicy: makeHostedPolicy({ csrf: "csrf_q", quota: { coordinator, tenantId: "tenant_q" } }),
    withDeviceDaemon: false,
  });

  assert.equal(coordinator._tenants.has("tenant_q"), true);
  await rt.stop();
  assert.equal(coordinator._tenants.has("tenant_q"), false);
});
