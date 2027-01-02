// A6 服务资源边界：异常路径功能回归。全部使用临时目录、合成数据与本地替身，不对外请求。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { handleMcpRpcMessage, MCP_EVENT_INBOX_TASK_READY } from "../src/core/mcp-server.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";

const REAL_FETCH = globalThis.fetch;
const REASON_RE = /off|policy|outbound|public|https|策略|出站|外发|禁用|关闭/i;
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

// node:test 按注册顺序清理，Windows 删除临时目录前必须先关闭 SQLite。
const cleanups = new WeakMap();

function tmpDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-a6-${tag}-`));
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => {
      for (const cleanup of stack.reverse()) await cleanup();
    });
  }
  cleanups.get(t).push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openFiles(t, dir, opts) {
  const store = new HubStore(path.join(dir, "hub.db"));
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  cleanups.get(t).push(close);
  return { store, files: new FileStore(store, dir, opts), close };
}

const totalBytes = (store) => Number(store.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files").get().n);
const rowCount = (store) => Number(store.db.prepare("SELECT COUNT(*) AS n FROM files").get().n);

function blobFiles(dir) {
  const root = path.join(dir, "files", "blobs");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name);
}

async function assertBalanced(store, dir, quota) {
  // 留出异步清理时间，避免把尚在删除中的临时文件当成残留。
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(totalBytes(store) <= quota, `已入账 ${totalBytes(store)} 超过额度 ${quota}`);
  assert.equal(blobFiles(dir).length, rowCount(store), `磁盘与账目不一致: ${blobFiles(dir).join(",")}`);
}

const isRejection = (err) => {
  assert.ok(String(err?.message || "").length > 0, "拒绝必须带原因");
  const status = Number(err?.statusCode || err?.status || 0);
  assert.ok(status >= 400 && status < 600, `拒绝应带 HTTP 状态码，实际 ${status}: ${err?.message}`);
  return true;
};

// 分块之间让出事件循环，保证多个上传真正交错。
function slowStream(text, { failAfter = null } = {}) {
  return Readable.from(
    (async function* () {
      let i = 0;
      for (const ch of text) {
        await new Promise((r) => setImmediate(r));
        if (failAfter !== null && i++ >= failAfter) throw new Error("合成的客户端中断");
        yield Buffer.from(ch);
      }
    })()
  );
}

test("并发流式上传不超额，失败方不留 Blob 或临时文件", async (t) => {
  const dir = tmpDir(t, "concurrent");
  const { store, files } = openFiles(t, dir, { quotaBytes: 10 });
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => files.putFromStream(slowStream("abcd"), { name: `f${i}.txt` }))
  );
  const ok = results.filter((r) => r.status === "fulfilled");
  assert.equal(ok.length, 2, "额度 10 字节只应容纳两个 4 字节文件");
  for (const r of results.filter((r) => r.status === "rejected")) isRejection(r.reason);
  assert.equal(totalBytes(store), 8);
  await assertBalanced(store, dir, 10);
  files.put({ buffer: "xy", name: "fill.txt" });
  assert.throws(() => files.put({ buffer: "z", name: "over.txt" }), isRejection);
  await assertBalanced(store, dir, 10);
});

test("上传中途取消后额度与磁盘归零", async (t) => {
  const dir = tmpDir(t, "abort");
  const { store, files } = openFiles(t, dir, { quotaBytes: 10 });
  await assert.rejects(files.putFromStream(slowStream("abcdefgh", { failAfter: 5 }), { name: "a.txt" }), /合成的客户端中断/);
  assert.equal(totalBytes(store), 0);
  assert.equal(blobFiles(dir).length, 0);
  await files.putFromStream(slowStream("0123456789"), { name: "full.txt" });
  await assertBalanced(store, dir, 10);
});

test("分阶段写入：合计不超额，丢弃与事务回滚后释放额度", async (t) => {
  const dir = tmpDir(t, "stage");
  const { store, files } = openFiles(t, dir, { quotaBytes: 10 });

  const staged = [];
  let refused = 0;
  for (const name of ["a.md", "b.md"]) {
    try {
      staged.push(files.stageBlob({ buffer: "123456", name }));
    } catch (err) {
      isRejection(err);
      refused++;
    }
  }
  for (const s of staged) {
    try {
      files.commitStagedBlob(s);
    } catch (err) {
      isRejection(err);
      refused++;
    }
  }
  assert.equal(refused, 1, "两个 6 字节分阶段写入只能成功一个");
  assert.equal(totalBytes(store), 6);
  await assertBalanced(store, dir, 10);
  for (const row of store.db.prepare("SELECT id FROM files").all()) files.delete(row.id);

  const dropped = files.stageBlob({ buffer: "12345678", name: "drop.md" });
  files.discardStagedBlob(dropped);
  files.discardStagedBlob(dropped);
  assert.equal(blobFiles(dir).length, 0);

  const rolled = files.stageBlob({ buffer: "12345678", name: "roll.md" });
  assert.throws(
    () =>
      store.transaction(() => {
        files.commitStagedBlob(rolled);
        throw new Error("合成回滚");
      }),
    /合成回滚/
  );
  files.discardStagedBlob(rolled);
  assert.equal(totalBytes(store), 0);

  files.put({ buffer: "0123456789", name: "after.md" });
  await assertBalanced(store, dir, 10);
});

test("删除与过期清理释放额度", async (t) => {
  const dir = tmpDir(t, "sweep");
  const { store, files } = openFiles(t, dir, { quotaBytes: 10 });
  const first = files.put({ buffer: "0123456789", name: "one" });
  files.delete(first.id);
  files.put({ buffer: "0123456789", name: "two", ttlMs: 1000 });
  assert.equal(files.sweepExpired(Date.now() + 10_000), 1);
  files.put({ buffer: "0123456789", name: "three" });
  await assertBalanced(store, dir, 10);
});

test("重启后沿用已入账用量，未提交的分阶段写入不永久占额", (t) => {
  const dir = tmpDir(t, "restart");
  const first = openFiles(t, dir, { quotaBytes: 10 });
  const kept = first.files.put({ buffer: "123456", name: "kept" });
  first.files.stageBlob({ buffer: "1234", name: "crashed" });
  first.close();

  const second = openFiles(t, dir, { quotaBytes: 10 });
  assert.throws(() => second.files.put({ buffer: "12345", name: "over" }), isRejection);
  second.files.put({ buffer: "1234", name: "fits" });
  assert.equal(totalBytes(second.store), 10);
  assert.equal(second.files.readBuffer(kept.id).buffer.toString(), "123456");
  assert.equal(blobFiles(dir).length, rowCount(second.store), "重启应清理未提交的分阶段附件");
});

test("实例之间额度隔离；未配置额度保持原行为", (t) => {
  const a = openFiles(t, tmpDir(t, "inst-a"), { quotaBytes: 4 });
  const b = openFiles(t, tmpDir(t, "inst-b"), { quotaBytes: 10 });
  const c = openFiles(t, tmpDir(t, "inst-c"));
  a.files.put({ buffer: "1234", name: "a" });
  assert.throws(() => a.files.put({ buffer: "1", name: "a2" }), isRejection);
  b.files.put({ buffer: "0123456789", name: "b" });
  for (let i = 0; i < 3; i++) c.files.put({ buffer: Buffer.alloc(1024 * 1024), name: `c${i}` });
  assert.equal(totalBytes(c.store), 3 * 1024 * 1024);
});

// ---------- 运行时 ----------

async function startRuntime(t, { dir, env = {}, appEnv = null } = {}) {
  if (appEnv) {
    fs.writeFileSync(path.join(dir, "app.env"), Object.entries(appEnv).map(([k, v]) => `${k}=${v}\n`).join(""), {
      mode: 0o600,
    });
  }
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    noDevice: true,
    enableDeviceDaemon: false,
    env: { HOME: dir, ...env },
    logger: silent,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await rt.stop();
  };
  cleanups.get(t).push(stop);
  return { rt, stop };
}

async function upload(rt, body, name) {
  const res = await REAL_FETCH(`${rt.url}/api/v1/files`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rt.ownerToken}`,
      "Content-Type": "application/octet-stream",
      "X-File-Name": name,
    },
    body,
  });
  return { status: res.status, json: await res.json() };
}

for (const source of ["env", "app.env"]) {
  test(`AH_FILE_QUOTA_BYTES（${source}）限制 HTTP 并发上传总量`, async (t) => {
    const dir = tmpDir(t, "http-quota");
    const setting = { AH_FILE_QUOTA_BYTES: "10" };
    const { rt } = await startRuntime(t, { dir, ...(source === "env" ? { env: setting } : { appEnv: setting }) });
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => upload(rt, "abcd", `u${i}.bin`)));
    assert.equal(results.filter((r) => r.status === 201).length, 2, JSON.stringify(results.map((r) => r.status)));
    for (const r of results.filter((r) => r.status !== 201)) {
      assert.ok(r.status >= 400 && r.status < 600);
      assert.ok(JSON.stringify(r.json).length > 10, "拒绝响应应可解释");
    }
    assert.equal(totalBytes(rt.store), 8);
    await assertBalanced(rt.store, dir, 10);
  });
}

test("未设额度与策略时运行时保持原行为", async (t) => {
  const { rt } = await startRuntime(t, { dir: tmpDir(t, "compat") });
  for (let i = 0; i < 4; i++) assert.equal((await upload(rt, "x".repeat(64 * 1024), `n${i}`)).status, 201);
});

// ---------- 出站策略 ----------

// 拦截一切非回环出站：fetch、https.request、DNS 与 WebSocket 都换成本地记录替身。
function fakeNetwork(t) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input?.url || input);
    if (/^https?:\/\/127\.0\.0\.1:\d+\/api\//.test(url)) return REAL_FETCH(input, init);
    calls.push(url);
    return new Response(JSON.stringify({ code: 200, StatusCode: 0 }), { status: 200 });
  });
  t.mock.method(dns, "lookup", async (_host, opts) => {
    const rec = { address: "93.184.216.34", family: 4 };
    return opts?.all ? [rec] : rec;
  });
  t.mock.method(https, "request", (options, onResponse) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = (c) => chunks.push(Buffer.from(c));
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = (c) => {
      if (c) chunks.push(Buffer.from(c));
      calls.push(`https://${options?.hostname || options?.host || options?.href || options}${options?.path || ""}`);
      let challenge;
      try {
        challenge = JSON.parse(Buffer.concat(chunks).toString()).challenge;
      } catch {}
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.destroy = () => {};
        res.resume = () => {};
        onResponse?.(res);
        queueMicrotask(() => {
          res.emit("data", Buffer.from(JSON.stringify(challenge ? { challenge } : { ok: true })));
          res.emit("end");
        });
      });
    };
    return req;
  });
  const realWs = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor(url) {
      calls.push(String(url));
      throw new Error("测试替身：不建立 WebSocket");
    }
  };
  t.after(() => {
    globalThis.WebSocket = realWs;
  });
  return calls;
}

const settle = () => new Promise((r) => setTimeout(r, 250));
// MCP Events 投递有短窗合并，等待需长于该窗口。
const settleEvents = () => new Promise((r) => setTimeout(r, 2200));

const NOTIFY_HTTPS = {
  AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook",
  AH_BARK_URL: "https://bark.example.com/synthetic-device",
  AH_FEISHU_WEBHOOK: "https://open.feishu.example.com/open-apis/bot/v2/hook/synthetic",
  AH_TELEGRAM_BOT_TOKEN: "000000:synthetic",
  AH_TELEGRAM_CHAT_ID: "1",
  AH_FEISHU_APP_ID: "cli_synthetic",
  AH_FEISHU_APP_SECRET: "synthetic-secret",
  AH_FEISHU_APPROVERS: "ou_synthetic",
};

function webhookAgent(store, url) {
  const { agent } = store.createAgent({
    id: "hooked",
    name: "Hooked",
    kind: "cloud",
    webhook_url: url,
    webhook_secret: "synthetic",
  });
  return agent;
}

function subscriber(store) {
  const { agent } = store.createAgent({ id: "evented", name: "Evented", kind: "cloud", platform: "chatgpt" });
  const client = store.createOAuthClient({
    clientName: "synthetic",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  });
  const now = Date.now();
  const access = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: "synthetic",
    actorId: agent.id,
    accessTokenHash: hashToken(access),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return access;
}

function subscribeRpc(rt, accessToken) {
  const grant = rt.store.findOAuthGrantByAccessTokenHash(hashToken(accessToken));
  return handleMcpRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "events/subscribe",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://events.example.com/cb",
          secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
        },
        ttlMs: 3600_000,
      },
    },
    {
      store: rt.store,
      taskService: rt.taskService,
      mcpEvents: rt.mcpEvents,
      broker: rt.broker,
      agentId: grant.actor_id,
      actorKind: "agent",
      agent: rt.store.getAgent(grant.actor_id),
      role: "worker",
      rawActor: { kind: "agent", id: grant.actor_id, role: "worker", oauthGrantId: grant.id, oauthClientId: grant.client_id },
    }
  );
}

const newTask = (rt, to) => rt.taskService.dispatchTasks({ fromNode: "owner", to, title: "合成任务", inputText: "synthetic" });

for (const policy of [undefined, "default"]) {
  test(`出站策略 ${policy || "未设"}：通知与 Webhook 仍投递到原目标（替身对照组）`, async (t) => {
    const calls = fakeNetwork(t);
    const { rt } = await startRuntime(t, {
      dir: tmpDir(t, "default"),
      env: policy ? { AH_OUTBOUND_POLICY: policy } : {},
      appEnv: { AH_NOTIFY_WEBHOOK: "http://127.0.0.1:9/hook" },
    });
    const sent = await rt.notifier.sendAlert({ title: "t", body: "b" });
    assert.equal(sent.sent, 1, JSON.stringify(sent));
    webhookAgent(rt.store, "http://127.0.0.1:9/agent");
    const res = await rt.webhooks.testAgentWebhook("hooked");
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(calls.filter((u) => u.startsWith("http://127.0.0.1:9/")).length, 2);
  });
}

test("出站策略 off：通知、飞书应用、Webhook、MCP Events 均不发出请求并给出原因", async (t) => {
  const calls = fakeNetwork(t);
  const { rt } = await startRuntime(t, {
    dir: tmpDir(t, "off"),
    env: { AH_OUTBOUND_POLICY: "off" },
    appEnv: NOTIFY_HTTPS,
  });

  const alert = await rt.notifier.sendAlert({ title: "t", body: "b" });
  assert.equal(Number(alert.sent || 0), 0, JSON.stringify(alert));
  assert.match(JSON.stringify(alert), REASON_RE);

  webhookAgent(rt.store, "https://agent.example.com/hook");
  const hook = await rt.webhooks.testAgentWebhook("hooked");
  assert.equal(hook.ok, false, JSON.stringify(hook));
  assert.match(JSON.stringify(hook), REASON_RE);

  const sub = await subscribeRpc(rt, subscriber(rt.store));
  assert.ok(sub.error, `off 时订阅验活无法进行，应返回错误: ${JSON.stringify(sub)}`);
  assert.match(JSON.stringify(sub.error), REASON_RE);

  newTask(rt, "hooked");
  await settle();
  assert.deepEqual(calls, []);
});

test("出站策略 off（写在 app.env）同样生效", async (t) => {
  const calls = fakeNetwork(t);
  const { rt } = await startRuntime(t, {
    dir: tmpDir(t, "off-file"),
    appEnv: { AH_OUTBOUND_POLICY: "off", ...NOTIFY_HTTPS },
  });
  const alert = await rt.notifier.sendAlert({ title: "t", body: "b" });
  assert.equal(Number(alert.sent || 0), 0, JSON.stringify(alert));
  webhookAgent(rt.store, "https://agent.example.com/hook");
  newTask(rt, "hooked");
  await settle();
  assert.deepEqual(calls, []);
});

test("public-https：非 HTTPS 与回环目标不发送并给出原因", async (t) => {
  const calls = fakeNetwork(t);
  const { rt } = await startRuntime(t, {
    dir: tmpDir(t, "public"),
    env: { AH_OUTBOUND_POLICY: "public-https" },
    appEnv: { AH_NOTIFY_WEBHOOK: "http://127.0.0.1:9/hook", AH_BARK_URL: "https://127.0.0.1:9/synthetic-device" },
  });
  const alert = await rt.notifier.sendAlert({ title: "t", body: "b" });
  assert.equal(Number(alert.sent || 0), 0, JSON.stringify(alert));
  assert.match(JSON.stringify(alert), REASON_RE);
  webhookAgent(rt.store, "http://127.0.0.1:9/agent");
  const hook = await rt.webhooks.testAgentWebhook("hooked");
  assert.equal(hook.ok, false, JSON.stringify(hook));
  assert.match(JSON.stringify(hook), REASON_RE);
  await settle();
  assert.deepEqual(calls, []);
});

test("public-https：公网 HTTPS 目标仍可投递", async (t) => {
  const calls = fakeNetwork(t);
  const { rt } = await startRuntime(t, {
    dir: tmpDir(t, "public-ok"),
    env: { AH_OUTBOUND_POLICY: "public-https" },
    appEnv: { AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook" },
  });
  const alert = await rt.notifier.sendAlert({ title: "t", body: "b" });
  assert.equal(alert.sent, 1, JSON.stringify(alert));
  webhookAgent(rt.store, "https://agent.example.com/hook");
  const hook = await rt.webhooks.testAgentWebhook("hooked");
  assert.equal(hook.ok, true, JSON.stringify(hook));
  assert.equal(calls.length, 2, JSON.stringify(calls));
});

test("已有 MCP Events 订阅在重启为 off 后不再投递", async (t) => {
  const calls = fakeNetwork(t);
  const dir = tmpDir(t, "events-restart");
  const first = await startRuntime(t, { dir });
  const token = subscriber(first.rt.store);
  const sub = await subscribeRpc(first.rt, token);
  assert.ok(sub.result, JSON.stringify(sub));
  newTask(first.rt, "evented");
  await settleEvents();
  assert.ok(calls.filter((u) => u.includes("events.example.com")).length >= 2, `对照组应有验活与投递: ${calls}`);
  await first.stop();

  calls.length = 0;
  const second = await startRuntime(t, { dir, env: { AH_OUTBOUND_POLICY: "off" } });
  newTask(second.rt, "evented");
  await settleEvents();
  assert.deepEqual(calls, []);
});
