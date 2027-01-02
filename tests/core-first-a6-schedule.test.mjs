// A6 出站策略对定时任务 HTTP 前置检查的回归。临时 Hub + 本地网络替身，不对外请求。

import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import test from "node:test";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const REAL_FETCH = globalThis.fetch;
const OFF_REASON_RE = /AH_OUTBOUND_POLICY=off/;
const CHECK_HOST = "check.example.com";
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

// 记录所有可能的出站入口；回环连接放行，供测试客户端访问临时 Hub。
function fakeNetwork(t) {
  const calls = [];
  const isLoopback = (h) => !h || h === "127.0.0.1" || h === "::1" || h === "localhost";

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input?.url || input);
    if (url.startsWith("http://127.0.0.1:")) return REAL_FETCH(input, init);
    calls.push(`fetch ${url}`);
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  });
  t.mock.method(dns, "lookup", async (host, opts) => {
    calls.push(`dns ${host}`);
    const rec = { address: "93.184.216.34", family: 4 };
    return opts?.all ? [rec] : rec;
  });
  t.mock.method(https, "request", (options, onResponse) => {
    calls.push(`https ${options?.servername || options?.hostname || options?.host}`);
    const req = new EventEmitter();
    req.write = () => {};
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.destroy = () => {};
        res.resume = () => {};
        onResponse?.(res);
        queueMicrotask(() => {
          res.emit("data", Buffer.from(JSON.stringify({ items: [{ id: "item-1", title: "合成条目" }] })));
          res.emit("end");
        });
      });
    };
    return req;
  });
  for (const mod of [net, tls]) {
    const real = mod.connect;
    t.mock.method(mod, "connect", (...args) => {
      const first = args[0];
      const host = typeof first === "object" ? first?.host : typeof args[1] === "string" ? args[1] : "";
      const isPipe = typeof first === "object" && first?.path;
      if (!isPipe && !isLoopback(host)) {
        calls.push(`connect ${host}`);
        throw new Error("测试替身：禁止外部连接");
      }
      return real.apply(mod, args);
    });
  }
  return calls;
}

function tmpDir(t, appEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a6-sch-"));
  const lines = Object.entries(appEnv).map(([k, v]) => `${k}=${v}`);
  if (lines.length) fs.writeFileSync(path.join(dir, "app.env"), `${lines.join("\n")}\n`, { mode: 0o600 });
  t.cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 后注册先清理：Hub 必须在删除临时目录前关闭。
function withCleanups(fn) {
  return async (t) => {
    t.cleanups = [];
    try {
      await fn(t);
    } finally {
      for (const cleanup of t.cleanups.reverse()) await cleanup();
    }
  };
}

const hubOptions = (dir, env) => ({
  configDir: dir,
  listen: "127.0.0.1:0",
  env: { AH_API_TOKEN: "ah_owner_synthetic", ...env },
  withDeviceDaemon: false,
  logger: silent,
});

async function startHub(t, { env = {}, appEnv = {} } = {}) {
  const dir = tmpDir(t, appEnv);
  const rt = await startHubRuntime(hubOptions(dir, env));
  t.cleanups.push(() => rt.stop());
  rt.store.createAgent({ id: "worker-a", name: "Worker A", kind: "cloud" });
  return rt;
}

async function api(rt, method, pathname, body) {
  const res = await fetch(`${rt.url}${pathname}`, {
    method,
    headers: { Authorization: "Bearer ah_owner_synthetic", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

async function createSchedule(rt) {
  const res = await api(rt, "POST", "/api/v1/schedules", {
    id: "check-watch",
    driver: "hub",
    name: "合成巡检",
    every: "5m",
    task_template: {
      title: "合成巡检",
      input_text: "synthetic",
      check: { type: "http", url: `https://${CHECK_HOST}/items`, pick: "$.items", dedup_key: "$.id" },
      steps: [{ name: "处理", agents: ["worker-a"] }],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
}

const readSchedule = (rt) => rt.store.getSchedule("__hub__", "check-watch");
const workCount = (rt) => ({
  runs: rt.store.listWorkflowRuns({ limit: 20 }).length,
  tasks: rt.store.listTasks({ limit: 20 }).length,
});

const OFF_SOURCES = [
  ["环境变量", { env: { AH_OUTBOUND_POLICY: "off" } }],
  ["app.env", { appEnv: { AH_OUTBOUND_POLICY: "off" } }],
  ["app.env=off 且环境变量=default", { appEnv: { AH_OUTBOUND_POLICY: "off" }, env: { AH_OUTBOUND_POLICY: "default" } }],
];

for (const [label, options] of OFF_SOURCES) {
  test(
    `off（${label}）：手动触发不访问网络并返回原因`,
    withCleanups(async (t) => {
      const calls = fakeNetwork(t);
      const rt = await startHub(t, options);
      await createSchedule(rt);

      const res = await api(rt, "POST", "/api/v1/schedules/check-watch/trigger", {});
      assert.ok(res.status >= 400, JSON.stringify(res.json));
      assert.match(JSON.stringify(res.json), OFF_REASON_RE);
      assert.deepEqual(calls, []);
      assert.deepEqual(workCount(rt), { runs: 0, tasks: 0 });
    })
  );

  test(
    `off（${label}）：自动到期检查不访问网络并记录原因`,
    withCleanups(async (t) => {
      const calls = fakeNetwork(t);
      const rt = await startHub(t, options);
      await createSchedule(rt);

      const out = await rt.schedules.tickAsync(Date.now() + 6 * 60_000);
      assert.deepEqual(calls, []);
      assert.equal(out.failed.length, 1, JSON.stringify(out));
      assert.equal(out.dispatched.length, 0);
      assert.match(JSON.stringify(readSchedule(rt)), OFF_REASON_RE, "定时条目应可查到原因");
      assert.deepEqual(workCount(rt), { runs: 0, tasks: 0 });
    })
  );
}

for (const [label, env] of [
  ["未设置", {}],
  ["default", { AH_OUTBOUND_POLICY: "default" }],
]) {
  test(
    `默认模式（${label}）：手动触发执行检查并派发`,
    withCleanups(async (t) => {
      const calls = fakeNetwork(t);
      const rt = await startHub(t, { env });
      await createSchedule(rt);

      const res = await api(rt, "POST", "/api/v1/schedules/check-watch/trigger", {});
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.ok(calls.includes(`https ${CHECK_HOST}`), JSON.stringify(calls));
      assert.deepEqual(workCount(rt), { runs: 1, tasks: 1 });
    })
  );

  test(
    `默认模式（${label}）：自动到期检查执行并派发`,
    withCleanups(async (t) => {
      const calls = fakeNetwork(t);
      const rt = await startHub(t, { env });
      await createSchedule(rt);

      const out = await rt.schedules.tickAsync(Date.now() + 6 * 60_000);
      assert.ok(calls.includes(`https ${CHECK_HOST}`), JSON.stringify(calls));
      assert.equal(out.failed.length, 0, JSON.stringify(out));
      assert.equal(out.dispatched.length, 1, JSON.stringify(out));
      assert.deepEqual(workCount(rt), { runs: 1, tasks: 1 });
    })
  );
}

for (const [label, env, appEnv] of [
  ["环境变量非法", { AH_OUTBOUND_POLICY: "offline" }, {}],
  ["app.env 非法", {}, { AH_OUTBOUND_POLICY: "offline" }],
  ["app.env 非法不被合法环境变量掩盖", { AH_OUTBOUND_POLICY: "off" }, { AH_OUTBOUND_POLICY: "offline" }],
  ["环境变量非法不被合法 app.env 掩盖", { AH_OUTBOUND_POLICY: "offline" }, { AH_OUTBOUND_POLICY: "off" }],
]) {
  test(
    `非法出站策略拒绝启动：${label}`,
    withCleanups(async (t) => {
      const dir = tmpDir(t, appEnv);
      let rt = null;
      t.cleanups.push(() => rt?.stop());
      await assert.rejects(async () => {
        rt = await startHubRuntime(hubOptions(dir, env));
      }, /AH_OUTBOUND_POLICY/);
      assert.equal(fs.existsSync(path.join(dir, "hub_runtime.json")), false);
      assert.equal(fs.existsSync(path.join(dir, "hub.db")), false);
    })
  );
}
