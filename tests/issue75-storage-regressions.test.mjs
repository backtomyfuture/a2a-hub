// #75 附件流式上传、并发配额预留还原、磁盘底线与自托管兼容性回归测试。
// 仅使用本地临时合成数据与回环端口，无外部网络请求。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HubStore } from "../src/store/db.mjs";
import {
  DEFAULT_MAX_FILE_BYTES,
  FileStore,
  HOSTED_DEFAULT_MAX_FILE_BYTES,
  HOSTED_DEFAULT_MIN_DISK_FREE_BYTES,
  HostedStorageQuotaCoordinator,
} from "../src/store/files.mjs";
import { handleFileRoutes } from "../src/server/routes/files.mjs";
import { sendError } from "../src/server/routes/helpers.mjs";

const MiB = 1024 * 1024;
const PLENTY_DISK = 20 * 1024 * 1024 * 1024;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function listAllFiles(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

function makeTenantStore(t, prefix = "ah-i75-reg-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new HubStore(path.join(dir, "hub.db"));
  t.after(() => {
    try {
      store.close();
    } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return { dir, store };
}

async function startFileServer(t, { store, fileStore }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await handleFileRoutes({
        req,
        res,
        url,
        method: req.method || "GET",
        pathname: url.pathname,
        actor: { kind: "owner", id: "owner" },
        store,
        fileStore,
        getHubUrl: () => `http://127.0.0.1:${server.address().port}`,
      });
      if (!handled) sendError(res, 404, "Not Found", "not_found");
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "internal_error", err?.code || "internal_error", err);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

function openChunkedUpload(port, filename) {
  const req = http.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/api/v1/files",
    headers: {
      "content-type": "application/octet-stream",
      "transfer-encoding": "chunked",
      "x-file-name": filename,
    },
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
        resolve({ status: res.statusCode, text, json });
      });
    });
  });
  response.catch(() => {});
  return { req, response };
}

test("#75 回归: 异步生成器首块/次块超限时绝不遗留临时文件且预留归零", async (t) => {
  const { dir, store } = makeTenantStore(t);
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: { tenantId: "t-async-gen", diskFreeBytesFn: () => PLENTY_DISK },
  });
  t.after(() => fileStore.close());

  const overFirst = Buffer.alloc(HOSTED_DEFAULT_MAX_FILE_BYTES + 1);
  // 连续多轮触发首块超限与次块超限（覆盖 WriteStream open 在途场景）
  for (let i = 0; i < 10; i += 1) {
    await assert.rejects(
      () => fileStore.putFromStream((async function* () { yield overFirst; })(), { name: `first-${i}.bin`, maxBytes: 512 * MiB }),
      (err) => err?.statusCode === 413 && err?.code === "payload_too_large"
    );
    await assert.rejects(
      () =>
        fileStore.putFromStream(
          (async function* () {
            yield Buffer.alloc(64 * 1024, 0x11);
            yield Buffer.alloc(HOSTED_DEFAULT_MAX_FILE_BYTES, 0x22);
          })(),
          { name: `second-${i}.bin` }
        ),
      (err) => err?.statusCode === 413 && err?.code === "payload_too_large"
    );
  }

  // 等待事件循环一轮，确认没有任何延迟 open 创建的幽灵临时文件
  await delay(50);
  assert.deepEqual(listAllFiles(fileStore.blobsDir), []);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(fileStore.getQuotaStatus().tenant.usedBytes, 0);

  // 空流（0 字节）仍可正常写入与读回
  const emptyMeta = await fileStore.putFromStream((async function* () {})(), { name: "empty.txt" });
  assert.equal(emptyMeta.size, 0);
  assert.equal(fileStore.readBuffer(emptyMeta.id).buffer.byteLength, 0);
});

test("#75 回归: 余量 5 MiB 下两路/三路各 4 MiB chunked 并发到达严格只成一路且不超额度", { timeout: 60_000 }, async (t) => {
  const { dir, store } = makeTenantStore(t);
  const coord = new HostedStorageQuotaCoordinator({
    maxFileBytes: 10 * MiB,
    maxTenantBytes: 100 * MiB,
    diskFreeBytesFn: () => PLENTY_DISK,
  });
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: { tenantId: "t-chunked-race", coordinator: coord },
  });
  t.after(() => fileStore.close());

  for (let i = 0; i < 9; i += 1) {
    fileStore.put({ buffer: Buffer.alloc(10 * MiB), name: `seed-${i}.bin` });
  }
  fileStore.put({ buffer: Buffer.alloc(5 * MiB), name: "seed-half.bin" });

  const port = await startFileServer(t, { store, fileStore });

  for (const concurrency of [2, 3, 2, 2]) {
    const firstPart = Buffer.alloc(Math.floor((4 * MiB) / concurrency));
    const secondPart = Buffer.alloc(4 * MiB - firstPart.byteLength);
    const streams = Array.from({ length: concurrency }, (_, i) => {
      const s = openChunkedUpload(port, `race-${concurrency}-${i}.bin`);
      s.req.write(firstPart);
      return s;
    });
    await delay(150);
    for (const s of streams) {
      if (!s.req.destroyed && !s.req.writableEnded) s.req.end(secondPart);
    }
    const results = await Promise.all(
      streams.map((s) => s.response.catch((err) => ({ status: 0, text: err.message })))
    );
    const succeeded = results.filter((r) => r.status === 201);
    const rejected413 = results.filter((r) => r.status === 413);
    assert.equal(succeeded.length, 1, `concurrency=${concurrency} statuses=${results.map((r) => r.status)}`);
    assert.equal(rejected413.length, concurrency - 1, `concurrency=${concurrency} statuses=${results.map((r) => r.status)}`);

    const status = fileStore.getQuotaStatus();
    assert.equal(status.tenant.reservedBytes, 0);
    assert.equal(status.site.reservedBytes, 0);
    assert.equal(status.tenant.usedBytes, 99 * MiB);
    assert.ok(status.tenant.usedBytes <= 100 * MiB, "绝不可放宽 100 MiB 额度");
    assert.equal(listAllFiles(fileStore.blobsDir).filter((f) => f.includes(".tmp.")).length, 0);

    // 清理胜出文件以进入下一轮竞争
    assert.equal(fileStore.delete(succeeded[0].json.file.id), true);
    assert.equal(fileStore.getQuotaStatus().tenant.usedBytes, 95 * MiB);
  }
});

test("#75 回归: 并发 chunked 触及 1.5 GiB 磁盘底线时严格返回 507 且完整还原预留", { timeout: 60_000 }, async (t) => {
  const { dir, store } = makeTenantStore(t);
  // 磁盘仅高出 1.5 GiB 底线 5 MiB；两路各 4 MiB 并发时，一路因 507 释放预留，另一路可在底线内完成；
  // 若磁盘余量再降到底线 + 3 MiB，4 MiB 上传必须被 507 拒绝且不留临时文件。
  let freeDisk = HOSTED_DEFAULT_MIN_DISK_FREE_BYTES + 5 * MiB;
  const coord = new HostedStorageQuotaCoordinator({
    maxFileBytes: 10 * MiB,
    maxTenantBytes: 100 * MiB,
    minDiskFreeBytes: HOSTED_DEFAULT_MIN_DISK_FREE_BYTES,
    diskFreeBytesFn: () => freeDisk,
  });
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: { tenantId: "t-disk-race", coordinator: coord },
  });
  t.after(() => fileStore.close());
  const port = await startFileServer(t, { store, fileStore });

  const half = Buffer.alloc(2 * MiB);
  const streams = [0, 1].map((i) => {
    const s = openChunkedUpload(port, `disk-${i}.bin`);
    s.req.write(half);
    return s;
  });
  await delay(150);
  for (const s of streams) {
    if (!s.req.destroyed && !s.req.writableEnded) s.req.end(half);
  }
  const results = await Promise.all(
    streams.map((s) => s.response.catch((err) => ({ status: 0, text: err.message })))
  );
  const ok = results.filter((r) => r.status === 201);
  const fail507 = results.filter((r) => r.status === 507);
  assert.equal(ok.length, 1, `disk race statuses=${results.map((r) => r.status)}`);
  assert.equal(fail507.length, 1, `disk race statuses=${results.map((r) => r.status)}`);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(fileStore.getQuotaStatus().site.reservedBytes, 0);
  assert.equal(listAllFiles(fileStore.blobsDir).filter((f) => f.includes(".tmp.")).length, 0);

  // 磁盘低于底线 + 4 MiB 时，单路 4 MiB 必须被 507 拒绝且不破坏底线
  freeDisk = HOSTED_DEFAULT_MIN_DISK_FREE_BYTES + 3 * MiB;
  const blocked = openChunkedUpload(port, "over-floor.bin");
  blocked.req.end(Buffer.alloc(4 * MiB));
  const blockedRes = await blocked.response;
  assert.equal(blockedRes.status, 507);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(fileStore.getQuotaStatus().site.reservedBytes, 0);
  assert.equal(listAllFiles(fileStore.blobsDir).filter((f) => f.includes(".tmp.")).length, 0);
});

test("#75 回归: 自托管模式（hosted=false）流式上传、空文件与单文件限额保持完全兼容", async (t) => {
  const { dir, store } = makeTenantStore(t, "ah-selfhost-compat-");
  const fileStore = new FileStore(store, dir, { maxFileBytes: 256 * 1024 });
  assert.equal(fileStore.hosted, false);
  assert.equal(fileStore.maxFileBytes, 256 * 1024);

  const port = await startFileServer(t, { store, fileStore });

  // 1) 正常 chunked 流式上传与下载校验
  const payload = crypto.randomBytes(128 * 1024);
  const up = openChunkedUpload(port, "self-ok.bin");
  up.req.write(payload.subarray(0, 64 * 1024));
  await delay(20);
  up.req.end(payload.subarray(64 * 1024));
  const upRes = await up.response;
  assert.equal(upRes.status, 201);
  assert.equal(upRes.json.file.size, payload.byteLength);
  assert.equal(fileStore.readBuffer(upRes.json.file.id).buffer.equals(payload), true);

  // 2) 超限流式上传与异步生成器上传均返回 413 且无残留临时文件
  await assert.rejects(
    () => fileStore.putFromStream((async function* () { yield Buffer.alloc(256 * 1024 + 1); })(), { name: "over.bin" }),
    (err) => err?.statusCode === 413
  );
  const emptyUp = openChunkedUpload(port, "self-empty.txt");
  emptyUp.req.end();
  const emptyRes = await emptyUp.response;
  assert.equal(emptyRes.status, 201);
  assert.equal(emptyRes.json.file.size, 0);

  await delay(30);
  assert.equal(listAllFiles(fileStore.blobsDir).filter((f) => f.includes(".tmp.")).length, 0);

  // 默认自托管保持 50 MiB 单文件上限
  const { dir: dirDef, store: storeDef } = makeTenantStore(t, "ah-selfhost-def-");
  const saved = process.env.AH_FILE_MAX_BYTES;
  delete process.env.AH_FILE_MAX_BYTES;
  t.after(() => {
    if (saved !== undefined) process.env.AH_FILE_MAX_BYTES = saved;
  });
  const defFiles = new FileStore(storeDef, dirDef);
  assert.equal(defFiles.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
});
