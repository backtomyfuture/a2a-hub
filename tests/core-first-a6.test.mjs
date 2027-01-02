import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { resolveOutboundPolicy, createOutboundFetch, createOutboundSender } from "../src/core/outbound-policy.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { runHttpCheck } from "../src/core/http-check.mjs";

test("附件额度覆盖预留、并发、清理和重启", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a6-"));
  let store = new HubStore(path.join(dir, "hub.db"));
  try {
    let files = new FileStore(store, dir, { quotaBytes: 10 });
    const staged = files.stageBlob({ buffer: Buffer.alloc(6) });
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    files.discardStagedBlob(staged);
    const file = await files.putFromStream(Readable.from([Buffer.alloc(6)]));
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    const loose = new FileStore(store, dir);
    assert.throws(() => loose.put({ buffer: Buffer.alloc(5) }), /配额/);
    store.close();
    store = new HubStore(path.join(dir, "hub.db"));
    files = new FileStore(store, dir, { quotaBytes: 10 });
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    files.delete(file.id);
    assert.equal(files.put({ buffer: Buffer.alloc(10) }).size, 10);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("出站策略拒绝发送及限制公网 HTTPS", async () => {
  assert.throws(() => resolveOutboundPolicy("invalid"));
  await assert.rejects(createOutboundFetch("off", {})('https://example.invalid'), /禁用/);
  await assert.rejects(createOutboundSender("off")({}), /禁用/);
  await assert.rejects(createOutboundFetch("public-https", {})('http://127.0.0.1'), /HTTPS|https/);
});

test("关闭出站时自动和手动前置检查均在 DNS 前失败", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a6-schedule-"));
  fs.writeFileSync(path.join(dir, "app.env"), "AH_OUTBOUND_POLICY=off\n", { mode: 0o600 });
  let rt;
  try {
    rt = await startHubRuntime({ configDir: dir, listen: "127.0.0.1:0", env: { HOME: dir, AH_OUTBOUND_POLICY: "default" }, withDeviceDaemon: false, logger: { error() {}, warn() {}, info() {} } });
    rt.store.createAgent({ id: "worker", name: "Worker", role: "worker", kind: "agent", enabled: true });
    const now = Date.now();
    rt.schedules.upsertHubSchedule("check", {
      name: "检查", every: "5m", task_template: {
        check: { type: "http", url: "https://example.com/check" },
        steps: [{ name: "执行", agents: ["worker"] }],
      },
    }, { now });
    let lookups = 0, sends = 0;
    const lookupFn = async () => { lookups++; return [{ address: "8.8.8.8", family: 4 }]; };
    const fetchFn = async () => { sends++; return new Response('{}'); };
    await assert.rejects(rt.schedules.triggerHubScheduleAsync("check", { now, lookupFn, fetchFn }), /AH_OUTBOUND_POLICY=off/);
    const result = await rt.schedules.tickAsync(now + 6 * 60_000, { lookupFn, fetchFn });
    assert.equal(result.failed.length, 1);
    assert.match(rt.store.getSchedule("__hub__", "check").recent_ticks.at(-1).summary, /AH_OUTBOUND_POLICY=off/);
    assert.equal(lookups, 0);
    assert.equal(sends, 0);
    assert.equal(rt.store.listTasks({ limit: 20 }).length, 0);
  } finally {
    if (rt) await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("公网策略保留前置检查限制，默认策略保持兼容", async () => {
  const lookupFn = async () => [{ address: "8.8.8.8", family: 4 }];
  let sends = 0;
  const fetchFn = async () => { sends++; return new Response(JSON.stringify({ item: "ok" })); };
  const check = { type: "http", url: "https://example.com:8443/check", pick: "$.item" };
  assert.equal((await runHttpCheck(check, {}, { outboundMode: "public-https", lookupFn, fetchFn })).ok, false);
  assert.equal(sends, 0);
  assert.equal((await runHttpCheck(check, {}, { lookupFn, fetchFn })).matched, true);
  const normal = { ...check, url: "https://example.com/check" };
  assert.equal((await runHttpCheck(normal, {}, { outboundMode: "public-https", lookupFn, fetchFn })).matched, true);
  const oversized = await runHttpCheck(normal, {}, { outboundMode: "public-https", lookupFn, fetchFn, maxBodyBytes: 2 });
  assert.match(oversized.error, /上限/);
  const fakeIp = await runHttpCheck(normal, {}, { outboundMode: "public-https", lookupFn: async () => [{ address: "198.18.0.1", family: 4 }], env: { HTTPS_PROXY: "http://127.0.0.1:7890" } });
  assert.equal(fakeIp.ok, false);
});
