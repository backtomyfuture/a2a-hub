// PR04 托管附件存储硬限、并发预留、断流/回滚释放、磁盘底线、孤儿清理与软限准入测试。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { HubStore } from "../src/store/db.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import {
  DEFAULT_FILE_TTL_MS,
  DEFAULT_MAX_FILE_BYTES,
  FileStore,
  HOSTED_DEFAULT_FILE_TTL_MS,
  HOSTED_DEFAULT_MAX_FILE_BYTES,
  HOSTED_DEFAULT_MIN_DISK_FREE_BYTES,
  HOSTED_DEFAULT_TENANT_QUOTA_BYTES,
  HostedStorageQuotaCoordinator,
} from "../src/store/files.mjs";
import { handleFileRoutes } from "../src/server/routes/files.mjs";
import { sendError } from "../src/server/routes/helpers.mjs";
import {
  HANDOFF_TTL_MS,
  commitPreparedHandoff,
  discardPreparedHandoffs,
  prepareMarkdownAttachment,
} from "../src/core/handoff.mjs";

const PLENTY_DISK = 20 * 1024 * 1024 * 1024; // 20 GiB

function makeTempTenant(t, prefix = "ah-hosted-quota-") {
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

function listAllFilesRecursively(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

async function startMinimalFileServer(t, { store, fileStore }) {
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
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("hosted FileStore: 缺省 quota 仍有托管硬限，环境与调用者参数不可放宽，自托管默认保持不变", async (t) => {
  const { dir, store } = makeTempTenant(t);
  const prevMax = process.env.AH_FILE_MAX_BYTES;
  const prevTtl = process.env.AH_FILE_TTL_MS;
  process.env.AH_FILE_MAX_BYTES = String(500 * 1024 * 1024);
  process.env.AH_FILE_TTL_MS = String(90 * 24 * 3600 * 1000);
  t.after(() => {
    if (prevMax === undefined) delete process.env.AH_FILE_MAX_BYTES;
    else process.env.AH_FILE_MAX_BYTES = prevMax;
    if (prevTtl === undefined) delete process.env.AH_FILE_TTL_MS;
    else process.env.AH_FILE_TTL_MS = prevTtl;
  });

  // 缺省 quota，同时传入旧参数企图放宽到 50 MiB / 30 天
  const hostedFiles = new FileStore(store, dir, {
    hosted: true,
    maxFileBytes: 50 * 1024 * 1024,
    defaultTtlMs: 30 * 24 * 3600 * 1000,
  });
  t.after(() => hostedFiles.close());

  assert.equal(hostedFiles.hosted, true);
  assert.equal(hostedFiles.maxFileBytes, HOSTED_DEFAULT_MAX_FILE_BYTES);
  assert.equal(hostedFiles.defaultTtlMs, HOSTED_DEFAULT_FILE_TTL_MS);
  assert.equal(hostedFiles.maxTtlMs, HOSTED_DEFAULT_FILE_TTL_MS);
  const st = hostedFiles.getQuotaStatus();
  assert.equal(st.tenant.maxBytes, HOSTED_DEFAULT_TENANT_QUOTA_BYTES);
  assert.equal(st.disk.minFreeBytes, HOSTED_DEFAULT_MIN_DISK_FREE_BYTES);

  // 调用 put / stageBlob 传入 30 天 TTL（如 handoff.mjs）必须被钳位到 3 天
  const m = hostedFiles.put({
    buffer: Buffer.from("hello-hosted"),
    name: "handoff.md",
    ttlMs: HANDOFF_TTL_MS,
  });
  assert.equal(m.expires_at - m.created_at, HOSTED_DEFAULT_FILE_TTL_MS);

  // 自托管模式（hosted 未开）保留原 50 MiB / 7 天默认与环境变量覆盖能力
  const { dir: selfDir, store: selfStore } = makeTempTenant(t, "ah-self-quota-");
  const selfFiles = new FileStore(selfStore, selfDir);
  assert.equal(selfFiles.hosted, false);
  assert.equal(selfFiles.maxFileBytes, 500 * 1024 * 1024);
  delete process.env.AH_FILE_MAX_BYTES;
  delete process.env.AH_FILE_TTL_MS;
  const selfDefaultFiles = new FileStore(selfStore, selfDir);
  assert.equal(selfDefaultFiles.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  assert.equal(selfDefaultFiles.defaultTtlMs, DEFAULT_FILE_TTL_MS);
});

test("hosted FileStore: 覆盖流式 HTTP、JSON（保留 2 MiB 较小上限）、MCP put 与自动交接各入口", async (t) => {
  const { dir, store } = makeTempTenant(t);
  let freeDisk = PLENTY_DISK;
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: {
      tenantId: "tenant-entry",
      maxFileBytes: 4096, // 4 KiB 单文件上限，用于快速验证调用者不可放宽
      maxTenantBytes: 10_000,
      defaultTtlMs: 3 * 24 * 3600 * 1000,
      diskFreeBytesFn: () => freeDisk,
    },
  });
  t.after(() => fileStore.close());

  const baseUrl = await startMinimalFileServer(t, { store, fileStore });

  // 1) 流式 HTTP 上传：调用路由内部传入 50 MiB 时仍强制受 4 KiB 托管硬限约束
  const overResp = await fetch(`${baseUrl}/api/v1/files`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": "too-big.bin" },
    body: Buffer.alloc(4097, 0x41),
  });
  assert.equal(overResp.status, 413);
  const overJson = await overResp.json();
  assert.equal(overJson.error, "payload_too_large");

  // 合法流式上传成功
  const okBuf = crypto.randomBytes(2000);
  const okResp = await fetch(`${baseUrl}/api/v1/files`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": "ok.bin" },
    body: okBuf,
  });
  assert.equal(okResp.status, 201);
  const okJson = await okResp.json();
  assert.equal(okJson.file.size, 2000);

  // 2) JSON 上传入口：走 FileStore.put 硬限；当单文件上限允许 > 2 MiB 时仍保留 2 MiB JSON 请求体较小上限
  const jsonOkResp = await fetch(`${baseUrl}/api/v1/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "note.txt", content: "hello-json" }),
  });
  assert.equal(jsonOkResp.status, 201);

  const jsonOverStoreResp = await fetch(`${baseUrl}/api/v1/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "big.txt", content: "x".repeat(4097) }),
  });
  assert.equal(jsonOverStoreResp.status, 413);

  // 单独验证 10 MiB 托管 FileStore 下 JSON 入口仍保留 2 MiB 较小限制
  const { dir: dir2, store: store2 } = makeTempTenant(t, "ah-hosted-json-");
  const bigFileStore = new FileStore(store2, dir2, {
    hosted: true,
    quota: { diskFreeBytesFn: () => PLENTY_DISK },
  });
  t.after(() => bigFileStore.close());
  const baseUrl2 = await startMinimalFileServer(t, { store: store2, fileStore: bigFileStore });
  const bigJsonResp = await fetch(`${baseUrl2}/api/v1/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "huge.txt", content: "a".repeat(2 * 1024 * 1024 + 512) }),
  });
  assert.equal(bigJsonResp.status, 413, "JSON 入口必须保留 2 MiB 较小上限");

  // 3) 自动交接入口（handoff.mjs -> stageBlob / commitStagedBlob / discardPreparedHandoffs）：TTL 钳位 3 天 + 计入配额
  const handoffText = "H".repeat(3000);
  const prepared = prepareMarkdownAttachment(fileStore, {
    content: handoffText,
    filename: "step_1_handoff.md",
    ttlMs: HANDOFF_TTL_MS, // 30 天
  });
  assert.ok(prepared.staged);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 3000, "stageBlob 后必须占用预留空间");
  const committedAtt = commitPreparedHandoff(fileStore, prepared);
  assert.ok(committedAtt.id);
  const committedMeta = store.getFileMeta(committedAtt.id);
  assert.equal(committedMeta.expires_at - committedMeta.created_at, HOSTED_DEFAULT_FILE_TTL_MS);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);

  // 未提交交接被丢弃时立刻释放预留与磁盘文件
  const prepDiscard = prepareMarkdownAttachment(fileStore, {
    content: "D".repeat(2500),
    filename: "step_2_handoff.md",
  });
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 2500);
  discardPreparedHandoffs(fileStore, [prepDiscard]);
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(fs.existsSync(prepDiscard.staged.dest), false);

  // 4) MCP put 路径触发单户配额上限返回 413
  // 当前已用：2000 + 10 + 3000 = 5010，剩余 4990；写入 3000 成功（8010），再写 3000 触发 413
  fileStore.put({ buffer: Buffer.alloc(3000, 1), name: "mcp1.bin" });
  assert.throws(
    () => fileStore.put({ buffer: Buffer.alloc(3000, 2), name: "mcp2.bin" }),
    (err) => err.statusCode === 413 && err.code === "tenant_quota_exceeded"
  );
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
});

test("hosted FileStore: 活跃协作流保护的过期文件不被清理且仍计入配额", async (t) => {
  const { dir, store } = makeTempTenant(t);
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: {
      tenantId: "tenant-active-wf",
      maxFileBytes: 1000,
      maxTenantBytes: 1200,
      diskFreeBytesFn: () => PLENTY_DISK,
    },
  });
  t.after(() => fileStore.close());

  store.createAgent({ id: "w1", name: "W1", role: "worker" });
  const taskService = new TaskService(store);
  const now = Date.now();
  store.createWorkflowRun({
    id: "wfr_active",
    title: "活跃协作",
    goal_text: "测试活跃保护",
    from_node: "owner",
    context_id: "ctx_wf",
    status: "running",
    steps_json: "[]",
    created_at: now,
    updated_at: now,
  });
  const created = taskService.dispatchTasks({
    fromNode: "owner",
    to: ["w1"],
    contextId: "ctx_wf",
    title: "步1",
    inputText: "hi",
    runId: "wfr_active",
    stepIndex: 0,
  });
  const task = created.tasks[0];

  // 写入 1 个被活跃流程保护的 800B 文件和 1 个未关联的 300B 文件（都设为已过期）
  const protectedFile = fileStore.put({ buffer: Buffer.alloc(800, 0x11), name: "protected.md", taskId: task.id, ttlMs: 10 });
  const unprotectedFile = fileStore.put({ buffer: Buffer.alloc(300, 0x22), name: "ephemeral.md", ttlMs: 10 });

  const future = now + 60_000;
  const swept = fileStore.sweepExpired(future);
  assert.equal(swept, 1, "仅清理未受保护的过期文件");
  assert.equal(store.getFileMeta(unprotectedFile.id, future), null);
  assert.ok(store.getFileMeta(protectedFile.id, future), "活跃流程保护的文件必须保留");
  assert.equal(fileStore.getQuotaStatus().tenant.usedBytes, 800, "活跃保护文件必须继续计入租户用量");

  // 剩余额度 400B：500B 必须被 413 拒绝，350B 可正常写入
  assert.throws(
    () => fileStore.put({ buffer: Buffer.alloc(500, 0x33), name: "over.bin" }),
    (err) => err.statusCode === 413 && err.code === "tenant_quota_exceeded"
  );
  const fits = fileStore.put({ buffer: Buffer.alloc(350, 0x44), name: "fits.bin" });
  assert.equal(fits.size, 350);
});

test("hosted FileStore: 并行流式上传抢占最后额度（单户 413 与全站 507）及中途断流释放预留", async (t) => {
  // 1) 单户并行分块（无 Content-Length）抢占最后 1000B 额度
  const { dir: dirA, store: storeA } = makeTempTenant(t, "ah-race-a-");
  const coord = new HostedStorageQuotaCoordinator({
    maxFileBytes: 2000,
    maxTenantBytes: 1000,
    maxSiteBytes: 1400,
    diskFreeBytesFn: () => PLENTY_DISK,
  });
  const filesA = new FileStore(storeA, dirA, { hosted: true, quota: { tenantId: "tenant-a", coordinator: coord } });
  t.after(() => filesA.close());

  const s1 = new PassThrough();
  const s2 = new PassThrough();
  const p1 = filesA.putFromStream(s1, { name: "race1.bin" });
  const p2 = filesA.putFromStream(s2, { name: "race2.bin" });

  // 交替推块：各自先推 300B（合计 600B <= 1000B），随后 s1 推 400B（合计 1000B 刚好落入），s2 再推 400B 立即 413 并释放预留
  s1.write(Buffer.alloc(300, 1));
  s2.write(Buffer.alloc(300, 2));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(filesA.getQuotaStatus().tenant.reservedBytes, 600);

  s1.write(Buffer.alloc(400, 1));
  s2.write(Buffer.alloc(400, 2)); // 此时 s1 占 700B + s2 尝试占 700B = 1400 > 1000，s2 立即 413 并释放 300B 预留
  s1.end();
  s2.end();

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, "fulfilled");
  assert.equal(r1.value.size, 700);
  assert.equal(r2.status, "rejected");
  assert.equal(r2.reason.statusCode, 413);
  assert.equal(r2.reason.code, "tenant_quota_exceeded");
  assert.equal(filesA.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(filesA.getQuotaStatus().tenant.usedBytes, 700);
  assert.equal(
    listAllFilesRecursively(filesA.blobsDir).filter((f) => f.includes(".tmp.")).length,
    0,
    "失败流不得遗留临时文件"
  );

  // 2) 全站并发抢占：Tenant A 已用 700B，全站上限 1400B（剩余 700B）；Tenant B 上传 800B 触发全站 507
  const { dir: dirB, store: storeB } = makeTempTenant(t, "ah-race-b-");
  const filesB = new FileStore(storeB, dirB, { hosted: true, quota: { tenantId: "tenant-b", coordinator: coord } });
  t.after(() => filesB.close());

  const sb = new PassThrough();
  const pb = filesB.putFromStream(sb, { name: "site-over.bin" });
  sb.write(Buffer.alloc(500, 3));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getStatus("tenant-b").site.reservedBytes, 500);
  sb.write(Buffer.alloc(300, 3)); // 700 + 800 = 1500 > 1400 -> 507
  sb.end();
  await assert.rejects(pb, (err) => err.statusCode === 507 && err.code === "site_quota_exceeded");
  assert.equal(coord.getStatus("tenant-b").site.reservedBytes, 0);

  // 3) 中途断流（stream.destroy() 无错提前关闭 + aborted 事件）：必须释放租户与全站预留且不落库
  const abortedStream = new PassThrough();
  const pAbort = filesB.putFromStream(abortedStream, { name: "cut.bin", expectedBytes: 600 });
  abortedStream.write(Buffer.alloc(200, 9));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(filesB.getQuotaStatus().tenant.reservedBytes, 600);
  assert.equal(coord.getStatus("tenant-b").site.reservedBytes, 600);
  abortedStream.destroy();
  await assert.rejects(pAbort, (err) => err.code === "upload_aborted");
  assert.equal(filesB.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(coord.getStatus("tenant-b").site.reservedBytes, 0);
  assert.equal(filesB.getPersistedUsedBytes(), 0);
  assert.equal(listAllFilesRecursively(filesB.blobsDir).length, 0);

  // 断流释放后，Tenant B 可正常写入 600B
  const afterAbort = await filesB.putFromStream(Readable.from([Buffer.alloc(600, 5)]), { name: "ok-after.bin" });
  assert.equal(afterAbort.size, 600);
  assert.equal(coord.getStatus("tenant-b").site.usedBytes, 1300);
});

test("hosted FileStore: 外层与嵌套事务回滚自动释放预留和清理孤儿 Blob，以及重启孤儿清理", async (t) => {
  const { dir, store } = makeTempTenant(t);
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: {
      tenantId: "tenant-tx",
      maxFileBytes: 4096,
      maxTenantBytes: 4096,
      diskFreeBytesFn: () => PLENTY_DISK,
    },
  });
  t.after(() => fileStore.close());

  // 1) 外层事务回滚且调用方未显式调用 discardStagedBlob：仍须自动释放预留并清理孤儿 Blob
  const staged = fileStore.stageBlob({ buffer: Buffer.alloc(1500, 0xaa), name: "tx-rollback.md" });
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 1500);
  assert.throws(() => {
    store.transaction(() => {
      fileStore.commitStagedBlob(staged);
      // 事务内仍持有预留且不重复计入已持久化用量
      assert.equal(fileStore.getQuotaStatus().tenant.effectiveBytes, 1500);
      throw new Error("simulated_tx_abort");
    });
  }, /simulated_tx_abort/);

  // 同步调用 getQuotaStatus() 或微任务后立即核销
  const stAfterRollback = fileStore.getQuotaStatus();
  assert.equal(stAfterRollback.tenant.reservedBytes, 0);
  assert.equal(stAfterRollback.tenant.usedBytes, 0);
  assert.equal(fs.existsSync(staged.dest), false, "回滚后磁盘孤儿 Blob 必须被删除");

  // 2) 嵌套 SAVEPOINT 回滚但外层事务提交：内层文件的预留被释放，外层正常文件落库转实耗
  const outerStaged = fileStore.stageBlob({ buffer: Buffer.alloc(500, 0xbb), name: "outer.md" });
  const innerStaged = fileStore.stageBlob({ buffer: Buffer.alloc(700, 0xcc), name: "inner.md" });
  store.transaction(() => {
    fileStore.commitStagedBlob(outerStaged);
    try {
      store.transaction(() => {
        fileStore.commitStagedBlob(innerStaged);
        throw new Error("inner_savepoint_fail");
      });
    } catch {}
  });
  const stAfterNested = fileStore.getQuotaStatus();
  assert.equal(stAfterNested.tenant.reservedBytes, 0);
  assert.equal(stAfterNested.tenant.usedBytes, 500);
  assert.equal(fs.existsSync(outerStaged.dest), true);
  assert.equal(fs.existsSync(innerStaged.dest), false);

  // 3) 重启清理孤儿：预置残留 .tmp.* 和未入库 Blob，新开 FileStore 启动即清干净，合法文件保留
  const orphanTmpDir = path.join(fileStore.blobsDir, "aa");
  const orphanBlobDir = path.join(fileStore.blobsDir, "bb");
  fs.mkdirSync(orphanTmpDir, { recursive: true });
  fs.mkdirSync(orphanBlobDir, { recursive: true });
  const orphanTmp = path.join(orphanTmpDir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp.99999.1.beef");
  const orphanBlob = path.join(orphanBlobDir, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  fs.writeFileSync(orphanTmp, Buffer.alloc(123, 1));
  fs.writeFileSync(orphanBlob, Buffer.alloc(456, 2));

  fileStore.close();
  const restarted = new FileStore(store, dir, {
    hosted: true,
    quota: {
      tenantId: "tenant-tx",
      maxFileBytes: 4096,
      maxTenantBytes: 4096,
      diskFreeBytesFn: () => PLENTY_DISK,
    },
  });
  t.after(() => restarted.close());

  assert.equal(fs.existsSync(orphanTmp), false, "重启必须清理残留 .tmp.* 文件");
  assert.equal(fs.existsSync(orphanBlob), false, "重启必须清理未入库的孤儿 Blob");
  assert.ok(restarted.readBuffer(outerStaged.id), "已提交合法文件不得被误删");
  assert.equal(restarted.getQuotaStatus().tenant.usedBytes, 500);
});

test("hosted FileStore: 1.5 GiB 主机磁盘底线（507）、导出/WAL 额外余量、软限门控与单户停用隔离", async (t) => {
  const { dir: dirA, store: storeA } = makeTempTenant(t, "ah-disk-a-");
  const { dir: dirB, store: storeB } = makeTempTenant(t, "ah-disk-b-");

  const FLOOR = HOSTED_DEFAULT_MIN_DISK_FREE_BYTES; // 1.5 GiB
  let freeDisk = FLOOR - 1;
  const coord = new HostedStorageQuotaCoordinator({
    maxFileBytes: 1024 * 1024,
    maxTenantBytes: 512 * 1024,
    softTenantBytes: 300 * 1024,
    softDiskMarginBytes: 2 * 1024 * 1024, // 磁盘软限比底线高 2 MiB
    minDiskFreeBytes: FLOOR,
    diskFreeBytesFn: () => freeDisk,
  });
  const filesA = new FileStore(storeA, dirA, { hosted: true, quota: { tenantId: "tenant-a", coordinator: coord } });
  const filesB = new FileStore(storeB, dirB, { hosted: true, quota: { tenantId: "tenant-b", coordinator: coord } });
  t.after(() => {
    filesA.close();
    filesB.close();
  });

  // 1) 主机可用盘低于 1.5 GiB -> 拒绝新附件并返回 507
  assert.throws(
    () => filesA.put({ buffer: Buffer.alloc(100, 1), name: "blocked.bin" }),
    (err) => err.statusCode === 507 && err.code === "insufficient_storage"
  );

  // 2) 磁盘恢复到 1.5 GiB + 500 KiB，导出/WAL 预留 400 KiB 后，200 KiB 附件被 507 拒绝，释放预留后放行
  freeDisk = FLOOR + 500 * 1024;
  const aux = coord.reserveAuxiliary({ bytes: 400 * 1024, purpose: "export" });
  assert.throws(
    () => filesA.put({ buffer: Buffer.alloc(200 * 1024, 1), name: "aux-blocked.bin" }),
    (err) => err.statusCode === 507 && err.code === "insufficient_storage"
  );
  aux.release();
  const afterAuxRelease = filesA.put({ buffer: Buffer.alloc(200 * 1024, 1), name: "aux-ok.bin" });
  assert.equal(afterAuxRelease.size, 200 * 1024);

  // 放宽足够磁盘测试软限：freeDisk = FLOOR + 1 MiB（高于 1.5 GiB 硬底线，低于 +2 MiB 磁盘软限）
  freeDisk = FLOOR + 1024 * 1024;
  const softLargeTask = filesA.checkAdmission({ kind: "large_task", bytes: 100 });
  assert.equal(softLargeTask.allowed, false);
  assert.equal(softLargeTask.code, "storage_soft_limit_reached");
  assert.equal(softLargeTask.statusCode, 507);

  // 软限下心跳、取消、回执和恢复全部保留
  for (const op of ["heartbeat", "cancel", "receipt", "recovery"]) {
    const adm = filesA.checkAdmission({ kind: op });
    assert.equal(adm.allowed, true, `软限下必须保留 ${op}`);
    assert.equal(adm.preserved, true);
  }

  // 磁盘充裕时，测试租户级软限（softTenantBytes = 300 KiB, maxTenantBytes = 512 KiB；当前已用 200 KiB，再写 150 KiB 后达 350 KiB > 300 KiB）
  freeDisk = PLENTY_DISK;
  const savedA = filesA.put({ buffer: Buffer.alloc(150 * 1024, 7), name: "a-file.bin" });
  assert.equal(savedA.size, 150 * 1024);
  const tenantSoft = filesA.checkAdmission({ kind: "large_task" });
  assert.equal(tenantSoft.allowed, false);
  assert.equal(tenantSoft.code, "storage_soft_limit_reached");
  assert.equal(tenantSoft.statusCode, 413);
  assert.throws(
    () => filesA.put({ buffer: Buffer.alloc(100, 1), name: "lt.bin", admissionKind: "large_task" }),
    (err) => err.statusCode === 413 && err.code === "storage_soft_limit_reached"
  );
  assert.equal(filesA.checkAdmission({ kind: "heartbeat" }).allowed, true);
  assert.equal(filesA.checkAdmission({ kind: "cancel" }).allowed, true);
  assert.equal(filesA.checkAdmission({ kind: "receipt" }).allowed, true);
  assert.equal(filesA.checkAdmission({ kind: "recovery" }).allowed, true);

  // 3) 独立停用 Tenant A 上传：Tenant A 写失败 503，但 Tenant A 仍可读，Tenant B 读写完全不受影响
  filesA.setUploadsEnabled(false, "单户临时停写");
  assert.throws(
    () => filesA.put({ buffer: Buffer.alloc(100, 1), name: "disabled.bin" }),
    (err) => err.statusCode === 503 && err.code === "tenant_uploads_disabled"
  );
  const readBackA = filesA.readBuffer(savedA.id);
  assert.ok(readBackA);
  assert.equal(readBackA.buffer.byteLength, 150 * 1024);

  const savedB = filesB.put({ buffer: Buffer.alloc(500, 9), name: "b-ok.bin" });
  assert.equal(savedB.size, 500);
  assert.equal(filesB.readBuffer(savedB.id).buffer.byteLength, 500);
});

test("hosted HTTP routes: 真实分块上传触发 507 与 TCP 半路断流均释放预留且无残留", async (t) => {
  const { dir, store } = makeTempTenant(t, "ah-http-abort-");
  let freeDisk = HOSTED_DEFAULT_MIN_DISK_FREE_BYTES + 2048;
  const fileStore = new FileStore(store, dir, {
    hosted: true,
    quota: {
      tenantId: "tenant-http",
      maxFileBytes: 8192,
      maxTenantBytes: 16384,
      diskFreeBytesFn: () => freeDisk,
    },
  });
  t.after(() => fileStore.close());
  const baseUrl = await startMinimalFileServer(t, { store, fileStore });
  const u = new URL(baseUrl);

  // 1) 无 Content-Length 分块上传超过磁盘余量 -> 返回 507 并清空预留
  const res507 = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: "/api/v1/files",
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "Transfer-Encoding": "chunked",
          "X-File-Name": "disk507.bin",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      }
    );
    req.on("error", reject);
    req.write(Buffer.alloc(1024, 1));
    setTimeout(() => {
      req.write(Buffer.alloc(2048, 2));
      req.end();
    }, 15);
  });
  assert.equal(res507.status, 507);
  assert.equal(res507.body.error, "insufficient_storage");
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(listAllFilesRecursively(fileStore.blobsDir).length, 0);

  // 2) TCP 客户端发送一半字节后强制断流 -> 服务端必须释放预留并清理临时文件
  freeDisk = PLENTY_DISK;
  await new Promise((resolve) => {
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: "/api/v1/files",
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": "4096",
        "X-File-Name": "client-drop.bin",
      },
    });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write(Buffer.alloc(1024, 3));
    setTimeout(() => {
      req.destroy();
    }, 25);
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fileStore.getQuotaStatus().tenant.reservedBytes, 0);
  assert.equal(fileStore.getQuotaStatus().tenant.usedBytes, 0);
  assert.equal(listAllFilesRecursively(fileStore.blobsDir).length, 0);
});
