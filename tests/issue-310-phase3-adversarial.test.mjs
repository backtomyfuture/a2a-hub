// Issue #310 Phase 3 对抗测试。全部用例断言期望行为。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { exportLiveHubToArchive, sanitizeExportDatabase } from "../src/core/export.mjs";
import { createHubRuntime, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { writeTarGzArchive } from "../src/core/tar-gz.mjs";
import { buildSetSessionCookieHeader, createSessionCookieValue } from "../src/server/auth.mjs";
import { api as webApi } from "../src/web/api.js";
import { setState, store as webStore } from "../src/web/state.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";

const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OWNER = "adv_owner_token";
const ownerAuth = { Authorization: `Bearer ${OWNER}` };

const cleanups = new WeakMap();
function defer(t, fn) {
  let list = cleanups.get(t);
  if (!list) {
    list = [];
    cleanups.set(t, list);
    t.after(async () => {
      let firstErr = null;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        try { await list[i](); } catch (err) { if (!firstErr) firstErr = err; }
      }
      if (firstErr) throw firstErr;
    });
  }
  list.push(fn);
}

function mkTmp(t, tag = "adv") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-${tag}-`));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function startHub(t, { appEnv = {}, withDeviceDaemon = false, deviceId = "hub-local", dir = null, workers = null } = {}) {
  const configDir = dir || mkTmp(t, "hub");
  saveConfigJson(configDir, { mode: "hub", deviceId });
  if (workers) saveWorkersJson(configDir, workers);
  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off", ...appEnv },
    withDeviceDaemon,
    logger: silent,
  });
  defer(t, () => rt.stop());
  return rt;
}

const post = (rt, url, { headers = ownerAuth, body } = {}) => fetch(`${rt.url}${url}`, { method: "POST", headers, body });

async function exportArchive(rt) {
  const res = await post(rt, "/api/v1/migration/export");
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}

async function seededArchive(t) {
  const src = await startHub(t, { deviceId: "src-hub" });
  const file = src.fileStore.put({ buffer: Buffer.alloc(4096, 7), name: "a.bin", ttlMs: 3_600_000 });
  return { src, file, buf: await exportArchive(src) };
}

const leftovers = (configDir) => fs.readdirSync(configDir).filter((n) => n.startsWith(".ah-"));

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(20);
  }
  return false;
}

async function createAgent(rt, body) {
  const res = await post(rt, "/api/v1/agents", {
    headers: { ...ownerAuth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  return json;
}

const cookieFor = (rt) =>
  buildSetSessionCookieHeader({ headers: {}, socket: {} }, createSessionCookieValue(OWNER, rt.serverSecret)).split(";")[0];

// ---------------- 1. 鉴权与秘密 ----------------

test("鉴权矩阵：anonymous/device/worker/leader 访问迁移与 enable-all 一律 401/403", async (t) => {
  const rt = await startHub(t);
  const worker = await createAgent(rt, { id: "w1", name: "w1", role: "worker", platform: "generic-http", summary: "x" });
  const leader = await createAgent(rt, { id: "l1", name: "l1", role: "leader", platform: "generic-http", summary: "x" });
  rt.store.upsertDevice({ id: "d1", name: "d1", issueToken: false });
  const dev = rt.store.rotateDeviceToken("d1");
  const routes = [
    ["GET", "/api/v1/migration/status"],
    ["POST", "/api/v1/migration/export"],
    ["POST", "/api/v1/migration/import"],
    ["POST", "/api/v1/schedules/enable-all"],
  ];
  const actors = [
    ["anonymous", null, 401],
    ["bogus", "ah_ag_bogusbogus", 401],
    ["worker", worker.token, 403],
    ["leader", leader.token, 403],
    ["device", dev.token, 403],
  ];
  for (const [label, token, want] of actors) {
    for (const [method, url] of routes) {
      const res = await fetch(`${rt.url}${url}`, {
        method,
        headers: token ? { Authorization: `Bearer ${token}`, "X-A2A-Node": "owner" } : {},
        body: method === "POST" ? "{}" : undefined,
      });
      assert.equal(res.status, want, `${label} ${method} ${url}`);
      await res.arrayBuffer();
    }
  }
  for (const url of ["/api/v1/state", "/api/v1/devices", "/api/v1/agents", "/api/v1/migration/status"]) {
    const text = await (await fetch(`${rt.url}${url}`, { headers: ownerAuth })).text();
    assert.equal(text.includes("token_hash"), false, `${url} 泄露 token_hash`);
  }
});

test("CSRF：Cookie 鉴权的 enable-all / import 必须拒绝跨源（同站不同端口）请求", async (t) => {
  const { buf } = await seededArchive(t);
  const rt = await startHub(t);
  // SameSite=Lax 会在同站跨源请求上携带 Cookie；text/plain 属简单请求，无预检
  const headers = {
    Cookie: cookieFor(rt),
    Origin: "http://127.0.0.1:1",
    "Sec-Fetch-Site": "same-site",
    "Content-Type": "text/plain",
  };
  const enable = await post(rt, "/api/v1/schedules/enable-all", { headers, body: "" });
  const imp = await post(rt, "/api/v1/migration/import", { headers, body: buf });
  assert.deepEqual([enable.status, imp.status], [403, 403]);
});

test("导出包不含令牌、join code、meta 秘密、webhook 密钥与 HTTP 检查 params", async (t) => {
  const rt = await startHub(t);
  const a = await createAgent(rt, { id: "w1", name: "w1", role: "worker", platform: "generic-http", summary: "x" });
  rt.store.upsertDevice({ id: "d1", name: "d1", issueToken: false });
  const dev = rt.store.rotateDeviceToken("d1");
  const code = rt.joinCodeService.issue({}, { hubUrl: rt.url });
  rt.store.db.prepare("UPDATE agents SET webhook_url=?, webhook_secret=? WHERE id='w1'").run("https://hooks.example.com/WHURL_SECRET", "WHSECRET_VALUE");
  for (const k of ["mcp_sub:x", "pending_advance:x", "join:code:x"]) {
    rt.store.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, "METASECRET_VALUE");
  }
  const plain = zlib.gunzipSync(await exportArchive(rt));
  const codeText = code.code || code.join_code || "";
  for (const s of [OWNER, a.token, dev.token, "WHURL_SECRET", "WHSECRET_VALUE", "METASECRET_VALUE", ...(codeText ? [codeText] : [])]) {
    assert.equal(plain.includes(s), false, `泄露 ${s.slice(0, 10)}`);
  }
});

test("导出包不得保留 HTTP 检查里硬编码的厂商凭据头与 client_secret 查询参数", async (t) => {
  const rt = await startHub(t);
  rt.store.upsertSchedule({
    id: "s1",
    agent_id: "__hub__",
    name: "s1",
    driver: "hub",
    cron_expr: "0 9 * * *",
    enabled: true,
    task_template: {
      title: "t",
      to: ["x"],
      check: {
        type: "http",
        url: "https://api.example.com/i?client_secret=QUERYLEAK_123456",
        headers: { "X-Shopify-Access-Token": "shpat_HEADERLEAK_123456", "X-Goog-Api-Key": "AIzaHEADERLEAK_789" },
      },
    },
  });
  const plain = zlib.gunzipSync(await exportArchive(rt)).toString("latin1");
  const leaked = ["QUERYLEAK_123456", "shpat_HEADERLEAK_123456", "AIzaHEADERLEAK_789"].filter((s) => plain.includes(s));
  assert.deepEqual(leaked, []);
});

// ---------------- 2. exportHold / 单飞 / 清理 ----------------

test("导出失败（附件缺失）后 exportHold 归零、单飞锁释放、无临时目录残留", async (t) => {
  const rt = await startHub(t);
  const f = rt.fileStore.put({ buffer: Buffer.from("x"), name: "x", ttlMs: 60_000 });
  fs.unlinkSync(rt.fileStore._blobPath(f.id));
  for (let i = 0; i < 2; i += 1) {
    const res = await post(rt, "/api/v1/migration/export");
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, "missing_blob");
  }
  assert.equal(rt.fileStore.isExportHeld(), false);
  assert.deepEqual(leftovers(rt.configDir), []);
});

test("导出下载中途客户端断开：锁及时释放且临时归档清理", async (t) => {
  const rt = await startHub(t);
  rt.fileStore.put({ buffer: crypto.randomBytes(8 * 1024 * 1024), name: "big", ttlMs: 60_000 });
  await new Promise((resolve) => {
    const req = http.request(`${rt.url}/api/v1/migration/export`, { method: "POST", headers: ownerAuth }, (res) => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.end();
  });
  assert.ok(await waitFor(() => !rt.isMigrationBusy()), "锁未释放");
  assert.ok(await waitFor(() => leftovers(rt.configDir).length === 0), `残留 ${leftovers(rt.configDir)}`);

  // 打包阶段（响应头之前）断开
  const req = http.request(`${rt.url}/api/v1/migration/export`, { method: "POST", headers: ownerAuth });
  req.on("error", () => {});
  req.end();
  await waitFor(() => rt.isMigrationBusy());
  req.destroy();
  assert.ok(await waitFor(() => !rt.isMigrationBusy() && leftovers(rt.configDir).length === 0, 10_000));
});

test("进程崩溃遗留的 .ah-migration-* / .ah-rollback-* 目录应在启动时清理（含未脱敏快照）", async (t) => {
  const dir = mkTmp(t, "crash");
  const stale = path.join(dir, ".ah-migration-export-dead", "ah-export-stage-dead");
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, "raw-snapshot.db"), "token_hash...");
  fs.mkdirSync(path.join(dir, ".ah-rollback-dead"));
  await startHub(t, { dir });
  assert.deepEqual(leftovers(dir), []);
});

// ---------------- 3. 导入：TOCTOU / 恶意归档 ----------------

test("TOCTOU：上传流传输期间产生业务数据 → 409 且新数据不被覆盖", async (t) => {
  const { buf } = await seededArchive(t);
  const rt = await startHub(t);
  const result = new Promise((resolve, reject) => {
    const req = http.request(
      `${rt.url}/api/v1/migration/import`,
      { method: "POST", headers: { ...ownerAuth, "Content-Length": buf.length } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      }
    );
    req.on("error", reject);
    req.write(buf.subarray(0, 100));
    waitFor(() => leftovers(rt.configDir).length > 0).then(() => {
      rt.store.upsertDevice({ id: "late-dev", name: "late" });
      req.end(buf.subarray(100));
    });
  });
  const { status, body } = await result;
  assert.equal(status, 409);
  assert.equal(body.error, "hub_not_empty");
  assert.ok(rt.store.getDevice("late-dev"));
  assert.deepEqual(leftovers(rt.configDir), []);
});

function tarEntry(name, data, type = "0", link = "") {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write("0000600\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.fill(" ", 148, 156);
  h.write(type, 156);
  h.write(link, 157, 100);
  h.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

test("恶意归档：穿越/绝对路径/符号链接/禁止文件/垃圾数据全部 400 且现网与配置不动；超大声明 413", async (t) => {
  const { buf } = await seededArchive(t);
  const rt = await startHub(t);
  const secretBefore = fs.readFileSync(path.join(rt.configDir, "server.secret"));
  const raw = zlib.gunzipSync(buf);
  const make = (extra) => zlib.gzipSync(Buffer.concat([extra, raw]));
  const cases = {
    traversal: make(tarEntry("../server.secret", Buffer.from("evil"))),
    absolute: make(tarEntry("/tmp/ah-adv-abs", Buffer.from("evil"))),
    symlink: make(tarEntry("files/link", Buffer.alloc(0), "2", "../../server.secret")),
    forbidden: make(tarEntry("app.env", Buffer.from("AH_API_TOKEN=evil"))),
    garbage: Buffer.from("not a gzip"),
    truncated: buf.subarray(0, Math.floor(buf.length / 2)),
  };
  for (const [label, body] of Object.entries(cases)) {
    const res = await post(rt, "/api/v1/migration/import", { body });
    assert.equal(res.status, 400, `${label}: ${await res.clone().text()}`);
    await res.arrayBuffer();
  }
  const oversized = await new Promise((resolve) => {
    const req = http.request(
      `${rt.url}/api/v1/migration/import`,
      { method: "POST", headers: { ...ownerAuth, "Content-Length": 600 * 1024 * 1024 } },
      (res) => {
        resolve(res.statusCode);
        req.destroy();
      }
    );
    req.on("error", () => {});
    req.write("x");
  });
  assert.equal(oversized, 413);
  assert.ok(await waitFor(() => !rt.isMigrationBusy()));
  assert.deepEqual(leftovers(rt.configDir), []);
  assert.deepEqual(fs.readFileSync(path.join(rt.configDir, "server.secret")), secretBefore);
  assert.equal(rt.store.listDevices().length, 0);
});

test("TAR 结束块之后的解压数据必须受总量上限约束（gzip 炸弹）", async (t) => {
  const { buf } = await seededArchive(t);
  const rt = await startHub(t);
  const chunk = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024), { level: 9 });
  // 追加 10 个 gzip member：约 640 KiB 上传解压出 640 MiB，超过 512 MiB 上限
  const bomb = Buffer.concat([buf, ...Array(10).fill(chunk)]);
  const started = Date.now();
  const res = await post(rt, "/api/v1/migration/import", { body: bomb });
  t.diagnostic(`upload=${bomb.length} bytes, status=${res.status}, ms=${Date.now() - started}`);
  assert.ok(res.status === 400 || res.status === 413, `status=${res.status}`);
});

test("配额：导入热重载后配额用量按新库计算", async (t) => {
  const { buf } = await seededArchive(t);
  const rt = await startHub(t, { appEnv: { AH_FILE_QUOTA_BYTES: "6000" } });
  assert.equal((await post(rt, "/api/v1/migration/import", { body: buf })).status, 200);
  assert.throws(() => rt.fileStore.put({ buffer: Buffer.alloc(3000), name: "over" }), /配额/);
  rt.fileStore.put({ buffer: Buffer.alloc(1000), name: "ok" });
});

// ---------------- 4. 热重载生命周期 ----------------

test("SSE 与长轮询在途时导入：导入返回 200、旧连接被关闭、无未捕获异常、二次导入 409、配置文件不变", async (t) => {
  const errors = [];
  const onErr = (e) => errors.push(e);
  process.on("unhandledRejection", onErr);
  t.after(() => process.off("unhandledRejection", onErr));

  const { buf } = await seededArchive(t);
  const rt = await startHub(t, { withDeviceDaemon: true });
  fs.writeFileSync(path.join(rt.configDir, "approval_key.pem"), "KEEP");
  const names = ["app.env", "config.json", "server.secret", "approval_key.pem", "hub_runtime.json"].filter((n) =>
    fs.existsSync(path.join(rt.configDir, n))
  );
  const before = names.map((n) => fs.readFileSync(path.join(rt.configDir, n), "utf8"));
  const cookie = cookieFor(rt);
  const sse = await fetch(`${rt.url}/api/v1/events`, { headers: ownerAuth });
  const sseDone = sse.text().then(() => "closed", () => "errored");
  const poll = fetch(`${rt.url}/api/v1/devices/hub-local/poll?timeout=20`, { headers: ownerAuth }).then(
    async (r) => r.status,
    () => "errored"
  );
  await sleep(100);

  const pending = post(rt, "/api/v1/migration/import", { headers: { Cookie: cookie }, body: buf });
  const res = await pending;
  assert.equal(res.status, 200, await res.clone().text());
  assert.notEqual(await Promise.race([sseDone, sleep(3000).then(() => "hung")]), "hung");
  const pollStatus = await Promise.race([poll, sleep(3000).then(() => "hung")]);
  t.diagnostic(`long-poll result=${pollStatus}`);
  assert.notEqual(pollStatus, "hung");
  assert.equal((await fetch(`${rt.url}/api/v1/state`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await post(rt, "/api/v1/migration/import", { body: buf })).status, 409);
  assert.deepEqual(names.map((n) => fs.readFileSync(path.join(rt.configDir, n), "utf8")), before);
  assert.deepEqual(errors, []);
});

test("切换窗口返回 503 hub_reloading；坏库切换回滚后数据与附件完好", async (t) => {
  const rt = await startHub(t);
  const f = rt.fileStore.put({ buffer: Buffer.from("keep"), name: "k", ttlMs: 60_000 });
  const bad = path.join(mkTmp(t, "bad"), "bad.db");
  fs.writeFileSync(bad, "garbage".repeat(200));
  const rejected = assert.rejects(rt.swapDatabaseAndReload({ stagedDbPath: bad }));
  let raw = "";
  const during = {
    statusCode: 0,
    setHeader() {},
    getHeader() {},
    writeHead(code) { this.statusCode = code; return this; },
    end(chunk) { raw += chunk ?? ""; },
  };
  await rt.handleRequest({ method: "GET", url: "/api/v1/state", headers: {} }, during);
  await rejected;
  assert.equal(during.statusCode, 503);
  assert.match(raw, /hub_reloading/);
  assert.equal((await fetch(`${rt.url}/api/v1/state`, { headers: ownerAuth })).status, 200);
  assert.equal(rt.fileStore.getBlobPath(f.id) && fs.readFileSync(rt.fileStore.getBlobPath(f.id), "utf8"), "keep");
  assert.deepEqual(leftovers(rt.configDir), []);
});

test("回滚本身失败时不得删除唯一的原库备份目录", async (t) => {
  const rt = await startHub(t);
  const bad = path.join(mkTmp(t, "bad2"), "bad.db");
  fs.writeFileSync(bad, "garbage".repeat(200));
  const origRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).includes(".ah-rollback-")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return origRename(from, to);
  };
  try {
    await assert.rejects(rt.swapDatabaseAndReload({ stagedDbPath: bad }));
  } finally {
    fs.renameSync = origRename;
  }
  const backups = leftovers(rt.configDir).filter((n) => fs.existsSync(path.join(rt.configDir, n, "hub.db")));
  assert.equal(backups.length, 1, "还原失败后原 hub.db 备份已被删除");
});

test("stop() 与热重载并发：停止后不得复活新的内层运行时", async (t) => {
  const dir = mkTmp(t, "race");
  const rt = await createHubRuntime({ configDir: dir, env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off" }, logger: silent });
  const swap = rt.swapDatabaseAndReload();
  const stopping = rt.stop();
  await Promise.allSettled([swap, stopping]);
  const revived = rt.store;
  defer(t, () => {
    try { revived?.close(); } catch {}
  });
  assert.equal(revived, undefined, "stop() 之后仍持有打开的 HubStore 与后台定时器");
});

test("多租户：A 导入热重载不影响 B，A.stop() 关闭重载后的新实例", async (t) => {
  const { buf } = await seededArchive(t);
  const src = path.join(mkTmp(t, "arch"), "x.tgz");
  fs.writeFileSync(src, buf);
  const mk = () => createHubRuntime({ configDir: mkTmp(t, "tenant"), env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off" }, logger: silent });
  const a = await mk();
  const b = await mk();
  defer(t, () => Promise.all([a.stop(), b.stop()]));
  const bStore = b.store;
  await a.swapDatabaseAndReload();
  const reloaded = a.store;
  assert.equal(b.store, bStore);
  assert.equal(bStore.db.isOpen, true);
  await a.stop();
  assert.equal(reloaded.db.isOpen, false);
});

for (const [label, srcId, dstId] of [["不同 deviceId", "mac-a", "mac-b"], ["相同 deviceId", "mac-a", "mac-a"]]) {
  test(`自托管 ${label}：导入后本机电脑与本机工具可用`, async (t) => {
    const workers = [{ key: "claude", name: "Claude", command: "mock-claude {prompt}", approval_policy: "never" }];
    const a = await startHub(t, { withDeviceDaemon: true, deviceId: srcId, workers });
    assert.ok(await waitFor(() => a.store.getAgent(`${srcId}--claude`), 30_000));
    const buf = await exportArchive(a);
    const b = await startHub(t, { withDeviceDaemon: true, deviceId: dstId, workers });
    assert.ok(await waitFor(() => b.store.getAgent(`${dstId}--claude`), 30_000));
    const res = await post(b, "/api/v1/migration/import", { body: buf });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(await waitFor(() => b.store.getAgent(`${dstId}--claude`), 30_000));
    await sleep(500);
    const state = await (await fetch(`${b.url}/api/v1/state`, { headers: ownerAuth })).json();
    const local = state.devices.find((d) => d.id === dstId);
    assert.equal(local.enabled, true);
    assert.equal(local.needs_reconnect, false);
    if (srcId !== dstId) {
      const remote = state.devices.find((d) => d.id === srcId);
      assert.equal(remote.needs_reconnect, true);
      assert.equal(remote.enabled, false);
    }
    const agent = state.agents.find((x) => x.id === `${dstId}--claude`);
    t.diagnostic(`local worker enabled after import = ${agent.enabled}`);
    if (srcId === dstId) assert.equal(agent.enabled, true, "同名本机工具导入后保持停用");
  });
}

// ---------------- 5. 恢复体验 ----------------

test("全新中台上尚未 OAuth 授权的 MCP 助手不应显示「迁移后凭据已清空/待重新连接」", async (t) => {
  const rt = await startHub(t);
  await createAgent(rt, { id: "fresh-mcp", name: "fresh", role: "worker", platform: "gemini", summary: "x" });
  const state = await (await fetch(`${rt.url}/api/v1/state`, { headers: ownerAuth })).json();
  assert.equal(state.agents.find((a) => a.id === "fresh-mcp").needs_reconnect, false);
});

test("enable-all：单个脏时区定时不应让整批恢复失败", async (t) => {
  const rt = await startHub(t);
  const base = { agent_id: "__hub__", driver: "hub", enabled: false, task_template: { title: "t", to: ["x"] } };
  rt.store.upsertSchedule({ ...base, id: "good", name: "good", cron_expr: "0 9 * * *" });
  rt.store.upsertSchedule({ ...base, id: "badtz", name: "badtz", cron_expr: "0 9 * * *", timezone: "Not/AZone" });
  const res = await post(rt, "/api/v1/schedules/enable-all");
  t.diagnostic(`status=${res.status} ${await res.clone().text()}`);
  assert.equal(res.status, 200);
  assert.equal(rt.store.getSchedule("__hub__", "good").enabled, true);
});

test(
  "慢速上传超过 90s 的迁移包不应被 server.requestTimeout 掐断",
  { skip: process.env.AH_ADV_SLOW !== "1" && "set AH_ADV_SLOW=1 (约 2 分钟)", timeout: 200_000 },
  async (t) => {
    const { buf } = await seededArchive(t);
    const rt = await startHub(t);
    const outcome = await new Promise((resolve) => {
      const started = Date.now();
      const done = (v) => {
        clearInterval(timer);
        resolve({ ...v, sec: Math.round((Date.now() - started) / 1000) });
      };
      const req = http.request(
        `${rt.url}/api/v1/migration/import`,
        { method: "POST", headers: { ...ownerAuth, "Content-Length": buf.length } },
        (res) => {
          res.resume();
          done({ status: res.statusCode });
        }
      );
      req.on("error", (e) => done({ error: e.code }));
      let off = 0;
      const step = Math.ceil(buf.length / 125);
      const timer = setInterval(() => {
        req.write(buf.subarray(off, off + step));
        off += step;
        if (off >= buf.length) {
          clearInterval(timer);
          req.end();
        }
      }, 1000);
    });
    t.diagnostic(JSON.stringify(outcome));
    assert.equal(outcome.status, 200);
  }
);

test("「全部恢复」应先确认：否则会一键重启用户主动暂停的定时", async (t) => {
  const origState = webStore.state;
  const origEnable = webApi.enableAllSchedules;
  const origConfirm = globalThis.confirm;
  t.after(() => {
    webApi.enableAllSchedules = origEnable;
    globalThis.confirm = origConfirm;
    setState({ state: origState });
  });
  let calls = 0;
  webApi.enableAllSchedules = async () => {
    calls += 1;
    return { enabled_count: 1, skipped_count: 0, warnings: [] };
  };
  globalThis.confirm = () => false;
  setState({
    state: {
      schedules: [{ id: "p", agent_id: "__hub__", name: "user paused", driver: "hub", enabled: false, task_template: {} }],
      agents: [],
      devices: [],
      tasks: [],
      workflow_runs: [],
    },
  });
  const listeners = new Map();
  const el = (id) => ({
    disabled: false,
    value: "",
    addEventListener: (ev, fn) => listeners.set(`${id}:${ev}`, fn),
    setAttribute() {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const cache = new Map();
  const container = {
    innerHTML: "",
    querySelector(sel) {
      if (sel !== "#btn-schedules-enable-all") return null;
      if (!cache.has(sel)) cache.set(sel, el(sel));
      return cache.get(sel);
    },
    querySelectorAll: () => [],
  };
  renderSchedulesView(container, async () => {});
  const click = listeners.get("#btn-schedules-enable-all:click");
  assert.ok(click, "按钮未绑定");
  const origDocument = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    await click({ currentTarget: cache.get("#btn-schedules-enable-all") });
  } finally {
    globalThis.document = origDocument;
  }
  assert.equal(calls, 0, "用户未确认就调用了 enable-all");
});
