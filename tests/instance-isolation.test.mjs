import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubRuntime } from "../src/core/hub-runtime.mjs";

const logger = { log() {}, info() {}, warn() {}, error() {} };

test("同进程实例共享宿主监听但隔离状态、凭据和生命周期", async (t) => {
  // 逆序释放 SSE、监听和两个实例，最后再删除 SQLite 所在目录。
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-instance-"));
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = await createHubRuntime({ configDir: path.join(root, "a"), env: { AH_API_TOKEN: "token-a", AH_NOTIFY_ON: "off" }, logger });
  cleanup.defer(() => a.stop());
  const b = await createHubRuntime({ configDir: path.join(root, "b"), env: { AH_API_TOKEN: "token-b", AH_NOTIFY_ON: "off" }, logger });
  cleanup.defer(() => b.stop());
  assert.equal(a.server, null);
  assert.equal(b.server, null);
  assert.equal(a.port, null);
  assert.equal(fs.existsSync(path.join(root, "a", "hub_runtime.json")), false);
  const host = http.createServer((req, res) => (req.headers["x-instance"] === "a" ? a : b).handleRequest(req, res));
  await new Promise(resolve => host.listen(0, "127.0.0.1", resolve));
  cleanup.defer(() => new Promise(resolve => host.close(resolve)));
  const url = `http://127.0.0.1:${host.address().port}`;
  async function call(instance, token, method, route, body) {
    const response = await fetch(url + route, { method, headers: { "x-instance": instance, authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  for (const [instance, token, name] of [["a", "token-a", "Alpha"], ["b", "token-b", "Beta"]]) {
    const result = await pairTestDevice({ post: async (path, body) => (await call(instance, token, "POST", path, body)).body }, { id: "same-device", name });
    assert.ok(result.token);
  }
  assert.equal((await call("a", "token-b", "GET", "/api/v1/devices")).status, 401);
  assert.equal(a.store.getDevice("same-device").name, "Alpha");
  assert.equal(b.store.getDevice("same-device").name, "Beta");
  a.store.setWatermark("same-actor", 11);
  b.store.setWatermark("same-actor", 3);
  assert.equal(a.store.getWatermark("same-actor"), 11);
  assert.equal(b.store.getWatermark("same-actor"), 3);
  const auth = a.oauthService.registerClient({ redirect_uris: ["https://example.com/return"] });
  assert.equal(auth.ok, true);
  assert.ok(a.store.getOAuthClient(auth.payload.client_id));
  assert.equal(b.store.getOAuthClient(auth.payload.client_id), null);
  const file = a.fileStore.put({ name: "sample.txt", buffer: Buffer.from("sample"), ownerNode: "owner" });
  assert.equal(a.fileStore.readBuffer(file.id).buffer.toString(), "sample");
  assert.equal(b.fileStore.readBuffer(file.id), null);

  const streams = await Promise.all(["a", "b"].map(async instance => {
    const res = await fetch(url + "/api/v1/events", {
      headers: { "x-instance": instance, authorization: `Bearer token-${instance}` },
      signal: AbortSignal.timeout(5000),
    });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    cleanup.defer(() => reader.cancel().catch(() => {}));
    assert.match((await reader.read()).value, /event: ready/);
    return reader;
  }));
  const dispatch = (rt, title) => rt.taskService.dispatchTasks({
    fromNode: "owner", to: "same-worker", title, inputText: title,
  }).tasks[0];
  for (const rt of [a, b]) rt.store.createAgent({ id: "same-worker", name: "same", role: "worker" });
  const one = dispatch(a, "alphaonly");
  const two = dispatch(b, "betaonly");
  assert.equal(b.store.getTask(one.id), null);
  assert.equal(a.store.getTask(two.id), null);
  const hits = (rt) => rt.store.stmt("SELECT count(*) AS n FROM tasks_fts WHERE tasks_fts MATCH ?").get("alphaonly").n;
  assert.equal(hits(a), 1);
  assert.equal(hits(b), 0);
  const readThrough = async (reader, id) => {
    let data = "";
    while (!data.includes(id)) {
      const frame = await reader.read();
      assert.ok(!frame.done, "事件流不应提前关闭");
      data += frame.value;
    }
    return data;
  };
  assert.ok(!(await readThrough(streams[0], one.id)).includes(two.id));
  assert.ok(!(await readThrough(streams[1], two.id)).includes(one.id));
  await Promise.all([a.stop(), a.stop()]);
  assert.equal((await streams[0].read()).done, true);
  assert.equal((await call("a", "token-a", "GET", "/api/v1/devices")).status, 503);
  await readThrough(streams[1], dispatch(b, "stillrunning").id);
  assert.equal((await call("b", "token-b", "GET", "/api/v1/devices")).status, 200);
  assert.equal(b.store.getDevice("same-device").name, "Beta");
});
