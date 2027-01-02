// PR #308 第三组回归测试：P1-5、P2-3、P2-4、P3-1、P3-2、P3-3、P3-4、P3-5。
// 全部使用临时目录、内存替身与本地回环 Hub，不触碰真实配置、外部服务、通知或设备。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import { assertSafePairConfigDir, runDevicePairJoin, validatePairJoinUrl } from "../src/cli/pair.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadAppEnv } from "../src/core/config.mjs";
import { exportHubToArchive, verifyExportArchive } from "../src/core/export.mjs";
import { commitPreparedHandoff, discardPreparedHandoffs, prepareMarkdownAttachment } from "../src/core/handoff.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { createOutboundFetch, isNonRetryableOutboundError } from "../src/core/outbound-policy.mjs";
import { sha256Hex } from "../src/core/pair.mjs";
import { extractTarGzArchive, writeTarGzArchive } from "../src/core/tar-gz.mjs";
import { WebhookDispatcher } from "../src/core/webhooks.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/store/schema.mjs";
import { renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { buildDevicePairCommands } from "../src/web/device-pair.js";
import { setState, store as webStore } from "../src/web/state.js";

const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const cleanups = new WeakMap();

function tmpDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-pr308-g3-${tag}-`));
  registerCleanup(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registerCleanup(t, fn) {
  let stack = cleanups.get(t);
  if (!stack) {
    stack = new AsyncDisposableStack();
    cleanups.set(t, stack);
    t.after(() => stack.disposeAsync());
  }
  stack.defer(fn);
}

function openFileStore(t, dir, opts = {}) {
  const store = new HubStore(path.join(dir, "hub.db"));
  registerCleanup(t, () => store.close());
  return { store, files: new FileStore(store, dir, opts) };
}

function listFilesOnDisk(dir) {
  const root = path.join(dir, "files", "blobs");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name);
}

function listPendingMarkers(dir) {
  const root = path.join(dir, "files", "pending-writes");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root);
}

function sumDbBytes(store) {
  return Number(store.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files").get().n);
}

function createControlledStream() {
  const queue = [];
  let waiter = null;
  let ended = false;
  let failure = null;
  const push = (chunk) => {
    queue.push(Buffer.from(chunk));
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };
  const end = () => {
    ended = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };
  const fail = (err) => {
    failure = err;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };
  const stream = Readable.from(
    (async function* () {
      for (;;) {
        while (queue.length > 0) yield queue.shift();
        if (failure) throw failure;
        if (ended) return;
        await new Promise((resolve) => {
          waiter = resolve;
        });
      }
    })()
  );
  return { stream, push, end, fail };
}

async function waitTicks(n = 8) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

async function startTestHub(t, { dir, env = {}, appEnv = null, pairOptions = null } = {}) {
  if (appEnv) {
    fs.writeFileSync(
      path.join(dir, "app.env"),
      Object.entries(appEnv)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
      { mode: 0o600 }
    );
  }
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { HOME: dir, ...env },
    pairOptions,
    logger: silent,
  });
  registerCleanup(t, () => rt.stop());
  return rt;
}

// ---------- P1-5: 附件配额、流中途删除与事务回滚 ----------

test("P1-5: 流中途删文件后不误报超额也不取消其他并行流", async (t) => {
  for (const deleteMode of ["api", "sql"]) {
    const dir = tmpDir(t, `quota-mid-${deleteMode}`);
    const { store, files } = openFileStore(t, dir, { quotaBytes: 10 });
    const seed = files.put({ buffer: "123456", name: "seed.bin" });

    const s1 = createControlledStream();
    const s2 = createControlledStream();
    const p1 = files.putFromStream(s1.stream, { name: "s1.bin" });
    const p2 = files.putFromStream(s2.stream, { name: "s2.bin" });

    s1.push("ab");
    await waitTicks();
    s2.push("cd");
    await waitTicks();

    if (deleteMode === "api") {
      assert.equal(files.delete(seed.id), true);
    } else {
      store.db.prepare("DELETE FROM files WHERE id = ?").run(seed.id);
      fs.unlinkSync(path.join(dir, "files", "blobs", seed.id.slice(0, 2), seed.id));
    }

    s1.push("ef"); // s1 总共 4 字节；若缓存仍停留在 6，6+2+4=12 > 10 会误杀 s2 或报超额
    await waitTicks();
    s2.push("ghij"); // s2 总共 6 字节；4+6=10 恰好满额
    s1.end();
    s2.end();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.size, 4);
    assert.equal(r2.size, 6);
    assert.equal(sumDbBytes(store), 10);
    assert.equal(listFilesOnDisk(dir).length, 2);
    assert.equal(listPendingMarkers(dir).length, 0);
  }
});

test("P1-5: 外层事务回滚未调交接清理时仍清除标记、孤儿文件和配额缓存", (t) => {
  const dir = tmpDir(t, "tx-rollback");
  const { store, files } = openFileStore(t, dir, { quotaBytes: 10 });
  const staged = files.stageBlob({ buffer: "12345", name: "rb.md" });

  assert.throws(
    () =>
      store.transaction(() => {
        files.commitStagedBlob(staged);
        throw new Error("boom");
      }),
    /boom/
  );

  assert.equal(sumDbBytes(store), 0);
  assert.equal(listFilesOnDisk(dir).length, 0);
  assert.equal(listPendingMarkers(dir).length, 0);

  // 释放后应可写入完整 10 字节
  files.put({ buffer: "0123456789", name: "ok.bin" });
  assert.equal(sumDbBytes(store), 10);
  assert.equal(listPendingMarkers(dir).length, 0);
});

test("P1-5: 事务内删除在回滚时保留磁盘文件内容与配额，嵌套提交与孤儿清理正确，查询异常不误删", (t) => {
  const dir = tmpDir(t, "tx-delete-rb");
  const { store, files } = openFileStore(t, dir, { quotaBytes: 10 });
  const saved = files.put({ buffer: "123456789", name: "keep.bin" });

  // 1) 外层事务删除后回滚：元数据、磁盘内容与配额均应保留
  assert.throws(
    () =>
      store.transaction(() => {
        assert.equal(files.delete(saved.id), true);
        throw new Error("cancel");
      }),
    /cancel/
  );
  assert.ok(store.getFileMeta(saved.id));
  assert.equal(files.readBuffer(saved.id)?.buffer.toString(), "123456789");
  assert.equal(sumDbBytes(store), 9);
  assert.throws(() => files.put({ buffer: "12", name: "over.bin" }), (err) => err.code === "file_quota_exceeded");

  // 2) 嵌套 SAVEPOINT 删除后局部回滚、外层提交：文件仍应保留
  store.transaction(() => {
    assert.throws(
      () =>
        store.transaction(() => {
          assert.equal(files.delete(saved.id), true);
          throw new Error("inner-cancel");
        }),
      /inner-cancel/
    );
  });
  assert.ok(store.getFileMeta(saved.id));
  assert.equal(files.readBuffer(saved.id)?.buffer.toString(), "123456789");

  // 3) 嵌套 SAVEPOINT 删除成功且外层提交：提交后磁盘 Blob 才删除
  let diskExistedDuringTx = false;
  const savedBlobPath = path.join(dir, "files", "blobs", saved.id.slice(0, 2), saved.id);
  store.transaction(() => {
    store.transaction(() => {
      assert.equal(files.delete(saved.id), true);
    });
    diskExistedDuringTx = fs.existsSync(savedBlobPath);
  });
  assert.equal(diskExistedDuringTx, true);
  assert.equal(store.getFileMeta(saved.id), null);
  assert.equal(fs.existsSync(savedBlobPath), false);
  assert.equal(sumDbBytes(store), 0);

  // 4) 数据库无元数据但磁盘存在孤儿 Blob 时，事务提交或非事务 delete 仍可清理孤儿
  const orphanId = crypto.randomBytes(16).toString("hex");
  const orphanPath = path.join(dir, "files", "blobs", orphanId.slice(0, 2), orphanId);
  fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
  fs.writeFileSync(orphanPath, "orphan");
  store.transaction(() => {
    assert.equal(files.delete(orphanId), false);
  });
  assert.equal(fs.existsSync(orphanPath), false);

  // 5) _finishWrite 回滚时若数据库查询抛错，保守保留 Blob 与 pending marker，不误判为无记录
  const staged = files.stageBlob({ buffer: "12345", name: "unknown.md" });
  const origStmt = files._stmt.bind(files);
  assert.throws(
    () =>
      store.transaction(() => {
        files.commitStagedBlob(staged);
        files._stmt = (sql) => {
          if (String(sql).includes("SELECT 1 FROM files WHERE id = ?")) {
            throw new Error("db_busy");
          }
          return origStmt(sql);
        };
        throw new Error("rollback-with-query-err");
      }),
    /rollback-with-query-err/
  );
  files._stmt = origStmt;
  assert.equal(fs.existsSync(staged.dest), true);
  assert.equal(listPendingMarkers(dir).length, 1);
  files.discardStagedBlob(staged);
  assert.equal(fs.existsSync(staged.dest), false);
  assert.equal(listPendingMarkers(dir).length, 0);
});

test("P1-5: 开启配额后批量 sweepExpired 与正常写入不反复触发全表 SUM", (t) => {
  const dir = tmpDir(t, "sum-count");
  const { store, files } = openFileStore(t, dir, { quotaBytes: 1000 });
  const past = Date.now() - 10_000;
  for (let i = 0; i < 50; i++) {
    files.put({ buffer: "x", name: `old-${i}.txt`, ttlMs: 1 });
  }
  store.db.prepare("UPDATE files SET expires_at = ?").run(past);

  let sumCalls = 0;
  const origStmt = files._stmt.bind(files);
  files._stmt = (sql) => {
    if (String(sql).includes("SUM(size)")) sumCalls += 1;
    return origStmt(sql);
  };
  assert.equal(files.sweepExpired(Date.now()), 50);
  assert.equal(sumCalls, 0, "sweepExpired 批量删除 50 条不应反复执行全表 SUM");

  // 正常写入应仅在 _reserve 校验时执行 1 次 SUM，_finishWrite/afterCommit 不重复 SUM
  sumCalls = 0;
  const w = files.put({ buffer: "abcd", name: "one.txt" });
  assert.equal(sumCalls, 1, "单次写入只应触发 1 次配额 SUM");
  files._stmt = origStmt;
  assert.equal(w.size, 4);
  assert.equal(sumDbBytes(store), 4);
});

test("P1-5: 嵌套 SAVEPOINT 回滚清理自身，不影响外层事务提交", (t) => {
  const dir = tmpDir(t, "sp-rollback");
  const { store, files } = openFileStore(t, dir, { quotaBytes: 10 });
  const outer = files.stageBlob({ buffer: "1234", name: "outer.md" });
  const inner = files.stageBlob({ buffer: "56789", name: "inner.md" });

  store.transaction(() => {
    files.commitStagedBlob(outer);
    assert.throws(
      () =>
        store.transaction(() => {
          files.commitStagedBlob(inner);
          throw new Error("inner-fail");
        }),
      /inner-fail/
    );
  });

  assert.equal(sumDbBytes(store), 4);
  assert.equal(listFilesOnDisk(dir).length, 1);
  assert.equal(listPendingMarkers(dir).length, 0);
  files.put({ buffer: "abcdef", name: "rest.bin" });
  assert.equal(sumDbBytes(store), 10);
});

test("P1-5: 正常交接回滚清理幂等且零残留；流式入库回滚同样清理", async (t) => {
  const dir = tmpDir(t, "handoff-rb");
  const { store, files } = openFileStore(t, dir, { quotaBytes: 10 });
  const prepared = prepareMarkdownAttachment(files, { content: "12345", filename: "handoff_a.md" });

  assert.throws(
    () =>
      store.transaction(() => {
        commitPreparedHandoff(files, prepared);
        throw new Error("handoff-rollback");
      }),
    /handoff-rollback/
  );
  // 与既有调用路径一致再调一次 discardPreparedHandoffs，必须幂等无异常
  discardPreparedHandoffs(files, [prepared]);
  assert.equal(sumDbBytes(store), 0);
  assert.equal(listFilesOnDisk(dir).length, 0);
  assert.equal(listPendingMarkers(dir).length, 0);

  // putFromStream 在真实外层事务内落库后回滚，同样清理标记、孤儿文件与配额缓存
  const streamRollback = createControlledStream();
  const streamPromise = files.putFromStream(streamRollback.stream, { name: "tx.bin" });
  const origCreateFileRecord = store.createFileRecord.bind(store);
  let rolledBackFromStream = false;
  store.createFileRecord = (rec) => {
    try {
      return store.transaction(() => {
        const res = origCreateFileRecord(rec);
        store.afterCommit(() => {});
        throw new Error("outer-stream-rollback");
      });
    } catch (err) {
      if (err.message === "outer-stream-rollback") {
        rolledBackFromStream = true;
        throw err;
      }
      throw err;
    }
  };
  streamRollback.push("12345");
  streamRollback.end();
  await assert.rejects(streamPromise, /outer-stream-rollback/);
  store.createFileRecord = origCreateFileRecord;
  assert.equal(rolledBackFromStream, true);
  assert.equal(sumDbBytes(store), 0);
  assert.equal(listFilesOnDisk(dir).length, 0);
  assert.equal(listPendingMarkers(dir).length, 0);

  // putFromStream 在已开启的外层事务中正常提交 createFileRecord 后，由外层事务抛出回滚（不触发 _putFromStream catch）
  const s2 = createControlledStream();
  let rollbackOuterErr = null;
  store.createFileRecord = (rec) => {
    // 模拟外层事务包裹：手动触发与 HubStore.transaction 对称的回滚时序
    const res = origCreateFileRecord(rec);
    return res;
  };
  const origAfterCommit = store.afterCommit.bind(store);
  const savedCommits = [];
  const savedRollbacks = [];
  store.afterCommit = (fn) => savedCommits.push(fn);
  const origAfterRollback = store.afterRollback.bind(store);
  store.afterRollback = (fn) => savedRollbacks.push(fn);
  const p2 = files.putFromStream(s2.stream, { name: "tx2.bin" });
  s2.push("12345");
  s2.end();
  const r2 = await p2;
  store.createFileRecord = origCreateFileRecord;
  store.afterCommit = origAfterCommit;
  store.afterRollback = origAfterRollback;
  assert.equal(r2.size, 5);
  // 模拟外层事务回滚：删掉数据库记录并执行已登记的 afterRollback 回调，afterCommit 不执行
  store.db.prepare("DELETE FROM files WHERE id = ?").run(r2.id);
  try {
    for (const fn of savedRollbacks) fn();
  } catch (err) {
    rollbackOuterErr = err;
  }
  assert.equal(rollbackOuterErr, null);
  assert.equal(sumDbBytes(store), 0);
  assert.equal(listFilesOnDisk(dir).length, 0);
  assert.equal(listPendingMarkers(dir).length, 0);
  files.put({ buffer: "0123456789", name: "after-stream-rb.bin" });
  assert.equal(sumDbBytes(store), 10);
});

// ---------- P2-3: 原 ID 重配保留名称、简介、备注与暂停状态 ----------

test("P2-3: 原 ID 重配未提供名称和简介时保留中文名称、简介、备注与暂停状态，不泄露原名", async (t) => {
  const hubDir = tmpDir(t, "pair-preserve-hub");
  const homeDir = tmpDir(t, "pair-preserve-home");
  const rt = await startTestHub(t, { dir: hubDir });

  // 预置设备：中文名、简介、备注、暂停状态
  rt.store.upsertDevice({
    id: "mac-study",
    name: "书房的 Mac",
    summary: "主力开发机",
    note: "放在二楼书桌",
    enabled: false,
    issueToken: true,
  });

  let startRespBody = null;
  let lookupPair = null;
  const wrappedFetch = async (url, init) => {
    const resp = await globalThis.fetch(url, init);
    if (String(url).endsWith("/api/v1/pair/start")) {
      startRespBody = await resp.clone().json();
    }
    return resp;
  };

  const res = await runDevicePairJoin({
    joinUrl: rt.url,
    deviceId: "mac-study",
    homeDir,
    skipSkill: true,
    pollIntervalMs: 20,
    fetchFn: wrappedFetch,
    io: silent,
    onPending: async ({ userCode, pairId }) => {
      const lookRes = await fetch(`${rt.url}/api/v1/pair/lookup?code=${encodeURIComponent(userCode)}`, {
        headers: { Authorization: `Bearer ${rt.ownerToken}` },
      });
      lookupPair = (await lookRes.json()).pair;
      const confRes = await fetch(`${rt.url}/api/v1/pair/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rt.ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pair_id: pairId, replace_existing: true }),
      });
      assert.equal(confRes.status, 200);
    },
  });

  // 未鉴权 /start 不泄露已有设备中文名；机主鉴权 /lookup 展示真实原名与原简介
  assert.equal(startRespBody.name, "mac-study");
  assert.equal(lookupPair.name, "书房的 Mac");
  assert.equal(lookupPair.summary, "主力开发机");

  const after = rt.store.getDevice("mac-study");
  assert.equal(after.name, "书房的 Mac");
  assert.equal(after.summary, "主力开发机");
  assert.equal(after.note, "放在二楼书桌");
  assert.equal(after.enabled, false);
  assert.equal(res.config.deviceName, "书房的 Mac");

  // 显式传新名称和新简介时应更新两者，但仍保留备注与暂停状态
  await runDevicePairJoin({
    joinUrl: rt.url,
    deviceId: "mac-study",
    name: "书房 Mac M4",
    summary: "已升级内存",
    homeDir,
    skipSkill: true,
    pollIntervalMs: 20,
    io: silent,
    onPending: async ({ userCode, pairId }) => {
      await fetch(`${rt.url}/api/v1/pair/lookup?code=${encodeURIComponent(userCode)}`, {
        headers: { Authorization: `Bearer ${rt.ownerToken}` },
      });
      const confRes = await fetch(`${rt.url}/api/v1/pair/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rt.ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pair_id: pairId, replace_existing: true }),
      });
      assert.equal(confRes.status, 200);
    },
  });
  const updated = rt.store.getDevice("mac-study");
  assert.equal(updated.name, "书房 Mac M4");
  assert.equal(updated.summary, "已升级内存");
  assert.equal(updated.note, "放在二楼书桌");
  assert.equal(updated.enabled, false);

  // HTTP /start 显式传 summary: "" 应允许清空简介
  const secret = crypto.randomBytes(32).toString("hex");
  const sResp = await fetch(`${rt.url}/api/v1/pair/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_id: "mac-study", summary: "", secret_hash: sha256Hex(secret) }),
  });
  const sData = await sResp.json();
  await fetch(`${rt.url}/api/v1/pair/lookup?code=${encodeURIComponent(sData.user_code)}`, {
    headers: { Authorization: `Bearer ${rt.ownerToken}` },
  });
  await fetch(`${rt.url}/api/v1/pair/confirm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rt.ownerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pair_id: sData.pair_id, replace_existing: true }),
  });
  const exResp = await fetch(`${rt.url}/api/v1/pair/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pair_id: sData.pair_id, secret }),
  });
  assert.equal(exResp.status, 200);
  const cleared = rt.store.getDevice("mac-study");
  assert.equal(cleared.name, "书房 Mac M4");
  assert.equal(cleared.summary, "");
  assert.equal(cleared.note, "放在二楼书桌");
  assert.equal(cleared.enabled, false);
});

// ---------- P2-4: 内网与公网地址不同仍能用原命令重配，同时保护其他配置目录 ----------

test("P2-4: 内网入口配对公网地址 Hub 时保留实际连通 hubUrl，可用其同步和原命令重配，且拒绝覆盖其他中台或设备目录", async (t) => {
  const hubDir = tmpDir(t, "pair-split-hub");
  const homeDir = tmpDir(t, "pair-split-home");
  const otherDir = tmpDir(t, "pair-other-dir");
  const publicUrl = "https://unreachable-public.example.com";
  const rt = await startTestHub(t, {
    dir: hubDir,
    appEnv: { AH_PUBLIC_URL: publicUrl },
  });

  const confirmAll = async ({ userCode, pairId }) => {
    await fetch(`${rt.url}/api/v1/pair/lookup?code=${encodeURIComponent(userCode)}`, {
      headers: { Authorization: `Bearer ${rt.ownerToken}` },
    });
    const r = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rt.ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: pairId, replace_existing: true }),
    });
    assert.equal(r.status, 200);
  };

  // 1. 首次通过内网地址配对：即使中台配置了不同的公网地址，config.hubUrl 与授权文件仍保留实际连通的 rt.url
  const first = await runDevicePairJoin({
    joinUrl: rt.url,
    deviceId: "lan-mac",
    homeDir,
    skipSkill: true,
    pollIntervalMs: 20,
    io: silent,
    onPending: confirmAll,
  });
  assert.equal(first.config.hubUrl, rt.url);
  assert.equal("pairHubUrl" in first.config, false);

  // 直接用落盘的 config.hubUrl 与新凭据向原 Hub 同步，必须成功（不误连不可达公网地址）
  const deviceToken = loadAppEnv(first.configDir).AH_API_TOKEN;
  const gw = new GatewayClient(first.config.hubUrl, { token: deviceToken });
  const syncRes = await gw.syncDevice(first.deviceId, []);
  assert.equal(syncRes.ok, true);

  // 2. 用完全相同的内网命令重配，必须成功且保留同一个配置目录与 hubUrl
  const second = await runDevicePairJoin({
    joinUrl: rt.url,
    deviceId: "lan-mac",
    homeDir,
    skipSkill: true,
    pollIntervalMs: 20,
    io: silent,
    onPending: confirmAll,
  });
  assert.equal(second.configDir, first.configDir);
  assert.equal(second.config.hubUrl, rt.url);

  // 3. 仍拒绝覆盖其他中台目录或不同设备 ID 的配置目录
  fs.writeFileSync(
    path.join(otherDir, "config.json"),
    JSON.stringify({ mode: "device", paired: true, deviceId: "lan-mac", hubUrl: "https://other.example.com" })
  );
  assert.throws(
    () => assertSafePairConfigDir(otherDir, { baseUrl: rt.url, deviceId: "lan-mac" }),
    /拒绝覆盖|Refusing to overwrite/
  );
  await assert.rejects(
    runDevicePairJoin({
      configDir: otherDir,
      explicitConfigDir: true,
      joinUrl: rt.url,
      deviceId: "lan-mac",
      homeDir,
      skipSkill: true,
      io: silent,
    }),
    /拒绝覆盖|Refusing to overwrite/
  );

  // 不同设备 ID 也不得覆盖同中台目录
  assert.throws(
    () => assertSafePairConfigDir(first.configDir, { baseUrl: rt.url, deviceId: "other-mac" }),
    /拒绝覆盖|Refusing to overwrite/
  );
});

// ---------- P3-1: 网页配对子路径与 CLI 一致，并如实说明安装包尚未发布 ----------

test("P3-1: 网页配对接受子路径并与 CLI 一致，同时如实提示安装状态和反代范围", () => {
  resetAddModalState("device");
  setState({
    showAddModal: "device",
    session: { authenticated: true, role: "owner", capabilities: { device_pairing: true } },
    state: { hub_url: "https://proxy.example.com/a2a-hub/", devices: [] },
  });

  const listeners = new Map();
  let toasted = "";
  const urlInput = {
    value: "https://proxy.example.com/a2a-hub/",
    addEventListener(ev, fn) {
      listeners.set(`#pair-hub-url:${ev}`, fn);
    },
  };
  const root = {
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; },
    querySelector(sel) {
      if (sel === "#pair-hub-url") return urlInput;
      return null;
    },
    querySelectorAll() { return []; },
  };
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = { ...prevWin };
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ className: "", textContent: "", setAttribute() {}, remove() {}, appendChild() {} }),
    body: { appendChild() {} },
  };
  try {
    renderAddModal(root, () => {});
    assert.ok(root.innerHTML.includes("剥离前缀") || root.innerHTML.includes("strips the prefix"));
    assert.ok(root.innerHTML.includes("根路径部署") || root.innerHTML.includes("root-path deployment"));
    assert.ok(root.innerHTML.includes("/hub/pair"));
    assert.ok(root.innerHTML.includes("尚未发布") || root.innerHTML.includes("not available yet"));

    const changeFn = listeners.get("#pair-hub-url:change");
    assert.equal(typeof changeFn, "function");
    urlInput.value = "https://new-proxy.example.com/hub///";
    changeFn({ target: urlInput });
    assert.ok(root.innerHTML.includes("https://new-proxy.example.com/hub"));
    const cliParsed = validatePairJoinUrl("https://new-proxy.example.com/hub///");
    const webCmds = buildDevicePairCommands({ hubUrl: cliParsed.baseUrl, deviceId: "sub-pc" });
    assert.equal(webCmds.verificationUrl, "https://new-proxy.example.com/hub/pair");
    assert.ok(webCmds.unix.includes(`"${cliParsed.baseUrl}"`));

    // 重渲染后重新取绑定的 change 处理器，验证仍拒绝带凭据、查询参数或片段的地址
    const nextChangeFn = listeners.get("#pair-hub-url:change");
    for (const bad of [
      "https://tok@example.com/hub",
      "https://example.com/hub?a=1",
      "https://example.com/hub#frag",
    ]) {
      urlInput.value = bad;
      nextChangeFn({ target: urlInput });
      assert.equal(urlInput.value, "https://new-proxy.example.com/hub", `应拒绝非法地址: ${bad}`);
      toasted = bad;
    }
    assert.ok(toasted);
  } finally {
    setState({ showAddModal: null, session: webStore.session });
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    resetAddModalState("agent");
  }
});

test("P3-1: 子路径反代剥前缀全链路登录→核对→确认/拒绝→兑换（含回环 AH_PUBLIC_URL），且区分路径/网络/密钥错误并保留根路径行为", async (t) => {
  const hubDir = tmpDir(t, "subpath-hub");
  const homeDir = tmpDir(t, "subpath-home");
  let hubPort = 0;
  const proxyMisses = [];
  const proxy = http.createServer((q, s) => {
    if (!(q.url === "/hub" || q.url.startsWith("/hub/"))) {
      proxyMisses.push(`${q.method} ${q.url}`);
      s.writeHead(404, { "Content-Type": "text/plain" });
      s.end("outside subpath");
      return;
    }
    const stripped = q.url.slice(4) || "/";
    const fwd = http.request(
      { host: "127.0.0.1", port: hubPort, method: q.method, path: stripped, headers: q.headers },
      (r) => {
        s.writeHead(r.statusCode, r.headers);
        r.pipe(s);
      }
    );
    fwd.on("error", () => {
      s.writeHead(502);
      s.end();
    });
    q.pipe(fwd);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  registerCleanup(t, () => new Promise((r) => proxy.close(r)));

  const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;
  const subBase = `${proxyOrigin}/hub`;
  const rt = await startTestHub(t, {
    dir: hubDir,
    appEnv: { AH_PUBLIC_URL: subBase, AH_API_TOKEN: "ah_owner_subpath_test" },
  });
  hubPort = rt.port;

  function makeMiniDom(initialValues = {}) {
    const els = new Map();
    const get = (id) => {
      if (!els.has(id)) {
        const listeners = new Map();
        const classes = new Set();
        els.set(id, {
          id,
          value: initialValues[id] ?? "",
          textContent: "",
          innerHTML: "",
          disabled: false,
          children: [],
          classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            contains: (c) => classes.has(c),
          },
          addEventListener: (ev, fn) => listeners.set(ev, fn),
          trigger: (ev, eventObj = { preventDefault() {} }) => listeners.get(ev)?.(eventObj),
          appendChild(child) {
            this.children.push(child);
            if (child.textContent) this.textContent += child.textContent;
          },
        });
      }
      return els.get(id);
    };
    return {
      get,
      document: {
        getElementById: (id) => get(id),
        createElement: (tag) => ({ tag, className: "", textContent: "" }),
      },
    };
  }

  function extractInlineScript(html) {
    const m = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(m, "页面应包含内联脚本");
    return m[1];
  }

  async function waitFor(pred, timeoutMs = 2000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(pred(), "等待异步页面状态超时");
  }

  async function runScript(html, { pageUrl, fetchImpl, values = {} }) {
    const dom = makeMiniDom(values);
    let reloaded = false;
    const u = new URL(pageUrl);
    const ctx = vm.createContext({
      document: dom.document,
      location: { origin: u.origin, host: u.host, pathname: u.pathname, reload: () => { reloaded = true; } },
      window: { confirm: () => true },
      fetch: fetchImpl,
      encodeURIComponent,
      Date,
      JSON,
      String,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(extractInlineScript(html), ctx);
    return { dom, reloaded: () => reloaded };
  }

  let cookiePair = "";
  const makePageFetch = (pageUrl, { override = null } = {}) => async (target, init = {}) => {
    const resolved = new URL(target, pageUrl);
    if (override) {
      const hit = override(resolved, init);
      if (hit) return hit;
    }
    const headers = new Headers(init.headers || {});
    headers.set("Origin", resolved.origin);
    headers.set("Sec-Fetch-Site", "same-origin");
    if (cookiePair) headers.set("Cookie", cookiePair);
    const resp = await globalThis.fetch(resolved.toString(), { ...init, headers });
    const setCookie = resp.headers.get("set-cookie");
    if (setCookie) cookiePair = setCookie.split(";")[0];
    return resp;
  };

  // 1) 通过子路径反代发起配对、登录、核对、确认、兑换
  let seenVerificationUrl = "";
  let loginHtml = "";
  let verifyHtml = "";
  const joined = await runDevicePairJoin({
    joinUrl: subBase,
    deviceId: "sub-pc",
    homeDir,
    skipSkill: true,
    pollIntervalMs: 25,
    io: silent,
    onPending: async ({ userCode, verificationUrl }) => {
      seenVerificationUrl = verificationUrl;
      assert.equal(verificationUrl, `${subBase}/pair`);

      const loginResp = await globalThis.fetch(`${verificationUrl}?code=${encodeURIComponent(userCode)}&lang=zh-CN`);
      assert.equal(loginResp.status, 200);
      loginHtml = await loginResp.text();
      assert.match(loginHtml, /href="\?code=[^"]*&lang=en"/);

      // 1a) 错误密钥提示密钥错误
      const wrongRun = await runScript(loginHtml, {
        pageUrl: verificationUrl,
        fetchImpl: makePageFetch(verificationUrl),
        values: { "owner-token": "wrong" },
      });
      await wrongRun.dom.get("login-form").trigger("submit", { preventDefault() {} });
      assert.match(wrongRun.dom.get("login-err").textContent, /机主密钥不正确/);

      // 1b) 404 纯文本不误报为密钥错误
      const nfRun = await runScript(loginHtml, {
        pageUrl: verificationUrl,
        fetchImpl: makePageFetch(verificationUrl, {
          override: () => new Response("Not found", { status: 404 }),
        }),
        values: { "owner-token": "ah_owner_subpath_test" },
      });
      await nfRun.dom.get("login-form").trigger("submit", { preventDefault() {} });
      assert.match(nfRun.dom.get("login-err").textContent, /路径不可用.*404/);
      assert.doesNotMatch(nfRun.dom.get("login-err").textContent, /密钥不正确/);

      // 1c) 网络异常不误报为密钥错误
      const netRun = await runScript(loginHtml, {
        pageUrl: verificationUrl,
        fetchImpl: async () => { throw new Error("ECONNRESET"); },
        values: { "owner-token": "ah_owner_subpath_test" },
      });
      await netRun.dom.get("login-form").trigger("submit", { preventDefault() {} });
      assert.match(netRun.dom.get("login-err").textContent, /网络异常/);
      assert.doesNotMatch(netRun.dom.get("login-err").textContent, /密钥不正确/);

      // 1d) 正确密钥经 /hub/api/v1/auth/login 登录并拿 Cookie
      const okLogin = await runScript(loginHtml, {
        pageUrl: verificationUrl,
        fetchImpl: makePageFetch(verificationUrl),
        values: { "owner-token": "ah_owner_subpath_test" },
      });
      await okLogin.dom.get("login-form").trigger("submit", { preventDefault() {} });
      assert.equal(okLogin.reloaded(), true);
      assert.ok(cookiePair.startsWith("ah_session="));

      // 1e) 携带 Cookie 打开 /hub/pair，核对并确认
      const vResp = await globalThis.fetch(`${verificationUrl}?lang=zh-CN`, { headers: { Cookie: cookiePair } });
      assert.equal(vResp.status, 200);
      verifyHtml = await vResp.text();
      assert.match(verifyHtml, /控制台本身仍需根路径部署/);
      assert.doesNotMatch(verifyHtml, /<a href="\/">/);

      const vRun = await runScript(verifyHtml, {
        pageUrl: verificationUrl,
        fetchImpl: makePageFetch(verificationUrl),
        values: { "pair-code-input": userCode },
      });
      await waitFor(() => vRun.dom.get("pair-details").classList.contains("show"));
      vRun.dom.get("pair-confirm-btn").trigger("click");
      await waitFor(() => vRun.dom.get("pair-result").classList.contains("show"));
      assert.match(vRun.dom.get("pair-result").textContent, /已确认电脑配对/);
    },
  });

  assert.equal(seenVerificationUrl, `${subBase}/pair`);
  assert.equal(joined.config.hubUrl, subBase);
  assert.deepEqual(proxyMisses, [], `不应有漏出 /hub/ 前缀的请求: ${proxyMisses.join(", ")}`);

  // 2) 子路径下拒绝流程同样命中 /hub/api/v1/pair/reject 且无漏出请求
  const rejSecret = crypto.randomBytes(32).toString("hex");
  const rejStart = await (
    await globalThis.fetch(`${subBase}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "rej-pc", secret_hash: sha256Hex(rejSecret) }),
    })
  ).json();
  const rejRun = await runScript(verifyHtml, {
    pageUrl: `${subBase}/pair`,
    fetchImpl: makePageFetch(`${subBase}/pair`),
    values: { "pair-code-input": rejStart.user_code },
  });
  await waitFor(() => rejRun.dom.get("pair-details").classList.contains("show"));
  rejRun.dom.get("pair-reject-btn").trigger("click");
  await waitFor(() => rejRun.dom.get("pair-result").classList.contains("show"));
  assert.match(rejRun.dom.get("pair-result").textContent, /已拒绝本次配对请求/);
  assert.deepEqual(proxyMisses, []);

  // 3) 根路径回归：直接访问 Hub /pair（不经 /hub）仍保留返回控制台链接并可正常登录核对
  const rootHubDir = tmpDir(t, "root-pair-hub");
  const rootRt = await startTestHub(t, {
    dir: rootHubDir,
    appEnv: { AH_API_TOKEN: "ah_owner_root_test" },
  });
  cookiePair = "";
  const rootLoginHtml = await (await globalThis.fetch(`${rootRt.url}/pair?lang=zh-CN`)).text();
  const rootLogin = await runScript(rootLoginHtml, {
    pageUrl: `${rootRt.url}/pair`,
    fetchImpl: makePageFetch(`${rootRt.url}/pair`),
    values: { "owner-token": "ah_owner_root_test" },
  });
  await rootLogin.dom.get("login-form").trigger("submit", { preventDefault() {} });
  assert.equal(rootLogin.reloaded(), true);

  const rootVerifyHtml = await (
    await globalThis.fetch(`${rootRt.url}/pair?lang=zh-CN`, { headers: { Cookie: cookiePair } })
  ).text();
  assert.match(rootVerifyHtml, /<a href="\/">/);
  const rootSecret = crypto.randomBytes(32).toString("hex");
  const rootStart = await (
    await globalThis.fetch(`${rootRt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "root-pc", secret_hash: sha256Hex(rootSecret) }),
    })
  ).json();
  assert.equal(rootStart.verification_url, `${rootRt.url}/pair`);
  const rootVerify = await runScript(rootVerifyHtml, {
    pageUrl: `${rootRt.url}/pair`,
    fetchImpl: makePageFetch(`${rootRt.url}/pair`),
    values: { "pair-code-input": rootStart.user_code },
  });
  await waitFor(() => rootVerify.dom.get("pair-details").classList.contains("show"));
  rootVerify.dom.get("pair-confirm-btn").trigger("click");
  await waitFor(() => rootVerify.dom.get("pair-result").classList.contains("show"));
  assert.match(rootVerify.dom.get("pair-result").textContent, /已确认电脑配对/);
});

// ---------- P3-2: 出站策略确定性拒绝不重试，瞬态错误保留重试 ----------

test("P3-2: 通知与 Webhook 对确定性出站策略拒绝不重试，瞬态错误仍重试", async (t) => {
  assert.equal(isNonRetryableOutboundError(Object.assign(new Error("x"), { code: "outbound_disabled" })), true);
  assert.equal(isNonRetryableOutboundError(Object.assign(new Error("x"), { code: "ssrf_blocked" })), true);
  assert.equal(isNonRetryableOutboundError(Object.assign(new Error("x"), { code: "ECONNRESET" })), false);

  const offFetch = createOutboundFetch("off", {});
  const publicFetch = createOutboundFetch("public-https", {});

  for (const [label, fetchFn] of [["off", offFetch], ["public-https", publicFetch]]) {
    let notifierCalls = 0;
    const countedFetch = async (...args) => {
      notifierCalls += 1;
      return fetchFn(...args);
    };
    const notifier = new ExternalNotifier(
      { AH_NOTIFY_WEBHOOK: "http://127.0.0.1:9/hook" },
      { fetchFn: countedFetch, retryDelaysMs: [10, 20], logger: silent }
    );
    const nRes = await notifier.sendAlert({ title: "t", body: "b" });
    assert.equal(nRes.channels[0].ok, false, label);
    assert.equal(nRes.channels[0].attempts, 1, `ExternalNotifier(${label}) 不得重试确定性拒绝`);
    assert.equal(notifierCalls, 1);

    const dir = tmpDir(t, `wh-${label}`);
    const store = new HubStore(path.join(dir, "hub.db"));
    registerCleanup(t, () => store.close());
    store.createAgent({ id: "wh-agent", name: "WH", kind: "cloud", webhook_url: "http://127.0.0.1:9/cb", webhook_secret: "sec" });
    let whCalls = 0;
    const wh = new WebhookDispatcher(store, {
      fetchFn: async (...args) => {
        whCalls += 1;
        return fetchFn(...args);
      },
    });
    const wRes = await wh.testAgentWebhook("wh-agent");
    assert.equal(wRes.ok, false, label);
    assert.equal(whCalls, 1, `WebhookDispatcher(${label}) 不得重试确定性拒绝`);
  }

  // 对照组：瞬态网络异常仍正常重试
  let transientNotifierCalls = 0;
  const notifierOk = new ExternalNotifier(
    { AH_NOTIFY_WEBHOOK: "https://example.com/hook" },
    {
      retryDelaysMs: [1, 1],
      logger: silent,
      fetchFn: async () => {
        transientNotifierCalls += 1;
        if (transientNotifierCalls === 1) throw new Error("ECONNRESET");
        return new Response("{}", { status: 200 });
      },
    }
  );
  const tr = await notifierOk.sendAlert({ title: "t", body: "b" });
  assert.equal(tr.ok, true);
  assert.equal(transientNotifierCalls, 2);

  const dir2 = tmpDir(t, "wh-transient");
  const store2 = new HubStore(path.join(dir2, "hub.db"));
  registerCleanup(t, () => store2.close());
  store2.createAgent({ id: "wh-tr", name: "WH", kind: "cloud", webhook_url: "https://example.com/cb", webhook_secret: "sec" });
  let transientWhCalls = 0;
  const whOk = new WebhookDispatcher(store2, {
    fetchFn: async () => {
      transientWhCalls += 1;
      if (transientWhCalls === 1) throw new Error("ECONNRESET");
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal((await whOk.testAgentWebhook("wh-tr")).ok, true);
  assert.equal(transientWhCalls, 2);
});

// ---------- P3-3: 无硬链接介质无覆盖落位 + 导出清单核实源库 schema_version ----------

test("P3-3: 不支持硬链接时退回独占创建并保持无覆盖语义", async (t) => {
  const dir = tmpDir(t, "nolink");
  const outPath = path.join(dir, "export.tar.gz");
  t.mock.method(fs, "linkSync", () => {
    const err = new Error("hard link unsupported");
    err.code = "EOPNOTSUPP";
    throw err;
  });

  await writeTarGzArchive(outPath, [{ name: "hello.txt", buffer: "world" }], { noOverwrite: true });
  const extracted = await extractTarGzArchive(outPath, path.join(dir, "out"));
  assert.equal(extracted.entries.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "out", "hello.txt"), "utf8"), "world");
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes(".tmp.")).length, 0);

  // 目标在初始存在检查后被并发创建时，必须返回 output_already_exists 且不覆盖原内容
  const racePath = path.join(dir, "race.tar.gz");
  fs.linkSync.mock.mockImplementation(() => {
    if (!fs.existsSync(racePath)) fs.writeFileSync(racePath, "existing-data");
    const err = new Error("hard link unsupported");
    err.code = "EOPNOTSUPP";
    throw err;
  });
  await assert.rejects(
    writeTarGzArchive(racePath, [{ name: "new.txt", buffer: "overwrite" }], { noOverwrite: true }),
    (err) => err.code === "output_already_exists"
  );
  assert.equal(fs.readFileSync(racePath, "utf8"), "existing-data");

  // 独占创建后拷贝中途失败时，清理半成品与临时文件并给出可操作提示
  const failPath = path.join(dir, "fail-copy.tar.gz");
  fs.linkSync.mock.mockImplementation(() => {
    const err = new Error("hard link unsupported");
    err.code = "ENOSYS";
    throw err;
  });
  const origWriteSync = fs.writeSync;
  t.mock.method(fs, "writeSync", (fd, ...rest) => {
    const err = new Error("disk error");
    err.code = "EIO";
    throw err;
  });
  await assert.rejects(
    writeTarGzArchive(failPath, [{ name: "bad.txt", buffer: "content" }], { noOverwrite: true }),
    (err) => err.code === "EIO" && /本地目录|NAS/.test(err.message)
  );
  fs.writeSync.mock.restore();
  assert.equal(typeof origWriteSync, "function");
  assert.equal(fs.existsSync(failPath), false);
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes(".tmp.")).length, 0);
});

test("P3-3: exportHubToArchive 从源库核实 schema_version 并拦截非法或过高版本", async (t) => {
  const srcV7 = tmpDir(t, "exp-v7");
  const store7 = new HubStore(path.join(srcV7, "hub.db"));
  store7.setMeta("schema_version", "7");
  store7.close();
  const arch7 = path.join(tmpDir(t, "exp-out"), "v7.tar.gz");
  const exp7 = await exportHubToArchive({ configDir: srcV7, outputPath: arch7 });
  assert.equal(exp7.manifest.schema_version, 7);
  const ver7 = await verifyExportArchive(arch7);
  assert.equal(ver7.manifest.schema_version, 7);

  // 缺失 schema_version 时拒收
  const srcMissing = tmpDir(t, "exp-missing");
  const storeM = new HubStore(path.join(srcMissing, "hub.db"));
  storeM.deleteMeta("schema_version");
  storeM.close();
  await assert.rejects(
    exportHubToArchive({ configDir: srcMissing, outputPath: path.join(tmpDir(t, "exp-out-m"), "m.tar.gz") }),
    (err) => err.code === "source_db_schema_invalid"
  );

  // 高于当前支持上限时拒收
  const srcFuture = tmpDir(t, "exp-future");
  const storeF = new HubStore(path.join(srcFuture, "hub.db"));
  storeF.setMeta("schema_version", String(CURRENT_SCHEMA_VERSION + 2));
  storeF.close();
  await assert.rejects(
    exportHubToArchive({ configDir: srcFuture, outputPath: path.join(tmpDir(t, "exp-out-f"), "f.tar.gz") }),
    (err) => err.code === "source_db_unsupported_schema"
  );

  // verifyExportArchive 校验 manifest.schema_version 与 hub.db 内一致
  const tamperDir = tmpDir(t, "exp-tamper");
  await extractTarGzArchive(arch7, tamperDir);
  const manifestPath = path.join(tamperDir, "manifest.json");
  const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  m.schema_version = CURRENT_SCHEMA_VERSION;
  fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\n");
  const entries = fs
    .readdirSync(tamperDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const abs = path.join(e.parentPath, e.name);
      return { name: path.relative(tamperDir, abs).replace(/\\/g, "/"), filePath: abs };
    })
    .filter((e) => e.name !== "SHA256SUMS");
  const sumLines = [];
  for (const e of entries) {
    const digest = crypto.createHash("sha256").update(fs.readFileSync(e.filePath)).digest("hex");
    sumLines.push(`${digest}  ${e.name}`);
  }
  entries.push({ name: "SHA256SUMS", buffer: `${sumLines.sort().join("\n")}\n` });
  const tamperedArch = path.join(tmpDir(t, "exp-tamper-out"), "bad.tar.gz");
  await writeTarGzArchive(tamperedArch, entries, { noOverwrite: true });
  await assert.rejects(verifyExportArchive(tamperedArch), (err) => err.code === "export_manifest_invalid");
});

// ---------- P3-4: 文档与本机远程设置文案对齐 ----------

test("P3-4: 接口文档、迁移手册与本机远程设置文案和现行行为一致", () => {
  const root = process.cwd();
  const standard = fs.readFileSync(path.join(root, "docs/standard.md"), "utf8");
  assert.match(standard, /410 device_pairing_required/);
  assert.match(standard, /\/api\/v1\/pair\/start/);
  assert.match(standard, /\/api\/v1\/pair\/confirm/);

  const migration = fs.readFileSync(path.join(root, "docs/data-migration.md"), "utf8");
  assert.match(migration, /保留暂停状态/);
  assert.match(migration, /preserves the paused state/i);

  const configDoc = fs.readFileSync(path.join(root, "docs/configuration.md"), "utf8");
  assert.match(configDoc, /POST \/api\/v1\/devices\/:id\/settings/);
  assert.match(configDoc, /~\/a2a-workspace/);
  assert.doesNotMatch(configDoc, /grant_locked/);

  const archDoc = fs.readFileSync(path.join(root, "docs/architecture.md"), "utf8");
  assert.match(archDoc, /POST \/api\/v1\/devices\/:id\/settings/);
  assert.doesNotMatch(archDoc, /grant_locked/);
});

// ---------- P3-5: 单附件限制与 TTL 按实例注入 ----------

test("P3-5: 双实例使用各自单附件大小限制与 TTL，不受进程级环境变量污染", async (t) => {
  const prevMax = process.env.AH_FILE_MAX_BYTES;
  const prevTtl = process.env.AH_FILE_TTL_MS;
  process.env.AH_FILE_MAX_BYTES = "99999";
  process.env.AH_FILE_TTL_MS = "99999999";
  registerCleanup(t, () => {
    if (prevMax === undefined) delete process.env.AH_FILE_MAX_BYTES;
    else process.env.AH_FILE_MAX_BYTES = prevMax;
    if (prevTtl === undefined) delete process.env.AH_FILE_TTL_MS;
    else process.env.AH_FILE_TTL_MS = prevTtl;
  });

  // 直接构造 FileStore 时显式参数优先生效
  const directDir = tmpDir(t, "fs-direct");
  const { files: directFiles } = openFileStore(t, directDir, { maxFileBytes: 5, defaultTtlMs: 1200 });
  assert.equal(directFiles.maxFileBytes, 5);
  assert.equal(directFiles.defaultTtlMs, 1200);

  // 同进程双 Hub 实例各自生效，互不干扰且不被 process.env 覆盖
  const dirA = tmpDir(t, "hub-a");
  const dirB = tmpDir(t, "hub-b");
  const rtA = await startTestHub(t, {
    dir: dirA,
    appEnv: { AH_FILE_MAX_BYTES: "4", AH_FILE_TTL_MS: "1000" },
  });
  const rtB = await startTestHub(t, {
    dir: dirB,
    appEnv: { AH_FILE_MAX_BYTES: "12", AH_FILE_TTL_MS: "5000" },
  });

  assert.equal(rtA.fileStore.maxFileBytes, 4);
  assert.equal(rtA.fileStore.defaultTtlMs, 1000);
  assert.equal(rtB.fileStore.maxFileBytes, 12);
  assert.equal(rtB.fileStore.defaultTtlMs, 5000);

  assert.throws(() => rtA.fileStore.put({ buffer: "12345", name: "big.bin" }), /超出大小限制/);
  const okA = rtA.fileStore.put({ buffer: "1234", name: "fit.bin" });
  const okB = rtB.fileStore.put({ buffer: "123456789012", name: "fit-b.bin" });
  assert.ok(okB.expires_at - okB.created_at >= 4500);
  assert.ok(okA.expires_at - okA.created_at <= 1500);
  assert.equal(rtA.fileStore.sweepExpired(okA.created_at + 2000), 1);
  assert.equal(rtB.fileStore.sweepExpired(okB.created_at + 2000), 0);
});
