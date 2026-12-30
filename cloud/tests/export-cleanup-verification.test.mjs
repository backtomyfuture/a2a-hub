// #75 导出下载收尾竞态消除、清理实证校验、失败冻结与可恢复重试、跨户隔离与下载互斥测试。
// 仅使用本地合成临时目录与回环 HTTP，无外联与真实秘密。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { HubStore } from "../../src/store/db.mjs";
import { FileStore } from "../../src/store/files.mjs";
import { ensureDataTables } from "../data-store.mjs";
import {
  handleData,
  purgeExpiredExports,
  startTenantDeletion,
  waitForPendingDataJobs,
} from "../export.mjs";

function makeTempDir(prefix = "ah-exp-cleanup-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createPlatformDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tenants (
      id            TEXT PRIMARY KEY,
      slug          TEXT NOT NULL UNIQUE,
      owner_user_id TEXT UNIQUE,
      state         TEXT NOT NULL DEFAULT 'active',
      session_epoch INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenant_wake_index (
      tenant_id      TEXT PRIMARY KEY,
      generation     INTEGER NOT NULL DEFAULT 1,
      dirty          INTEGER NOT NULL DEFAULT 0,
      wake_at        INTEGER,
      reason         TEXT,
      maintenance_at INTEGER,
      updated_at     INTEGER NOT NULL
    );
  `);
  ensureDataTables(db);
  return db;
}

function seedSimpleTenant(configDir, { extraBlobBytes = 0 } = {}) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const store = new HubStore(path.join(configDir, "hub.db"));
  const fileStore = new FileStore(store, configDir);
  if (extraBlobBytes > 0) {
    fileStore.put({
      buffer: crypto.randomBytes(extraBlobBytes),
      name: "synthetic.bin",
      mime: "application/octet-stream",
      ownerNode: "owner",
    });
  }
  return { store, fileStore };
}

function createMockPool(stores) {
  const suspendedIds = [];
  return {
    suspendedIds,
    async acquire(tenant) {
      const st = stores.get(tenant.id);
      return {
        runtime: { store: st },
        async release() {},
      };
    },
    async suspend(tenantId) {
      suspendedIds.push(tenantId);
      const st = stores.get(tenantId);
      if (st) {
        try {
          st.close();
        } catch {}
        stores.delete(tenantId);
      }
    },
  };
}

async function startServer(handler) {
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await handler(req, res);
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.end('{"ok":false}');
      }
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: err?.message || "err" }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function httpReq(baseUrl, method, urlPath, body = null) {
  const headers = {};
  let payload;
  if (body !== null) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
  const buf = Buffer.from(await resp.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {}
  return { status: resp.status, headers: resp.headers, buf, json };
}

test("#75 导出下载收尾无竞态: 连续 20 轮含小包与多块大包，收齐字节瞬间文件与状态均已落盘清理", async () => {
  const root = makeTempDir();
  try {
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantDir = path.join(root, "tenants", "tenant_a");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const tenant = { id: "tenant_a", slug: "race-free", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const { store } = seedSimpleTenant(tenantDir, { extraBlobBytes: 0 });
    const stores = new Map([["tenant_a", store]]);
    const pool = createMockPool(stores);

    const srv = await startServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant,
        pool,
        configDir: tenantDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        maxReadyPerTenant: 5,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      })
    );

    try {
      for (let round = 0; round < 20; round += 1) {
        if (round === 10) {
          // 后 10 轮加入 >256 KiB 不可压缩合成附件，覆盖多块流式回压路径
          const fsStore = new FileStore(store, tenantDir);
          fsStore.put({ buffer: crypto.randomBytes(260 * 1024), name: "multi-chunk.bin", ownerNode: "owner" });
        }
        const created = await httpReq(srv.baseUrl, "POST", "/api/cloud/exports", {});
        assert.equal(created.status, 202);
        const exportId = created.json.export.id;
        await waitForPendingDataJobs("tenant_a");

        const detail = await httpReq(srv.baseUrl, "GET", `/api/cloud/exports/${exportId}`);
        assert.equal(detail.status, 200);
        assert.equal(detail.json.export.status, "ready");
        const expectedSha = detail.json.export.sha256;

        const dl = await httpReq(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
        assert.equal(dl.status, 200);
        assert.equal(crypto.createHash("sha256").update(dl.buf).digest("hex"), expectedSha);

        // 客户端刚收齐 Content-Length 字节，不等待任何延迟，临时文件与 DB 状态必须已经同步完成清理
        assert.equal(
          fs.existsSync(path.join(exportsDir, `${exportId}.tar.gz`)),
          false,
          `第 ${round + 1} 轮客户端收齐字节时临时归档仍未清理`
        );
        const row = db.prepare("SELECT status, artifact_path FROM export_jobs WHERE id = ?").get(exportId);
        assert.equal(row.status, "downloaded", `第 ${round + 1} 轮库态未更新为 downloaded`);
        assert.equal(row.artifact_path, null);

        // 紧跟第二次下载必须 410
        const dl2 = await httpReq(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
        assert.equal(dl2.status, 410);
        assert.equal(dl2.json.code, "export_already_downloaded");
      }
    } finally {
      await srv.close();
      await pool.suspend("tenant_a");
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#75 下载收尾清理失败校验: 不误报成功、记录可恢复状态、保持单次下载互斥且修复后可回收", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root 用户不受 chmod 0500 限制");
    return;
  }
  const root = makeTempDir();
  const exportsDir = path.join(root, "exports");
  try {
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantDir = path.join(root, "tenants", "tenant_a");
    const tombstoneDir = path.join(root, "tombstones");
    const tenant = { id: "tenant_a", slug: "dl-fail", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const { store } = seedSimpleTenant(tenantDir, { extraBlobBytes: 128 * 1024 });
    const stores = new Map([["tenant_a", store]]);
    const pool = createMockPool(stores);

    const srv = await startServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant,
        pool,
        configDir: tenantDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      })
    );

    try {
      const created = await httpReq(srv.baseUrl, "POST", "/api/cloud/exports", {});
      assert.equal(created.status, 202);
      const exportId = created.json.export.id;
      await waitForPendingDataJobs("tenant_a");

      const artifactPath = path.join(exportsDir, `${exportId}.tar.gz`);
      assert.equal(fs.existsSync(artifactPath), true);

      // 锁定 exportsDir 为只读（可读文件但禁止 unlink），模拟下载收尾删文件失败
      fs.chmodSync(exportsDir, 0o500);
      try {
        // 1) 下载不得误报完整 200 成功（最后 1 字节前校验删除失败会中断响应）
        await assert.rejects(
          () => httpReq(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`),
          "收尾删除失败时客户端不得收到完整成功响应"
        );

        // 等待服务端收尾落库
        const row = db.prepare("SELECT status, artifact_path, error_code FROM export_jobs WHERE id = ?").get(exportId);
        assert.equal(row.status, "cleanup_failed", "不得误标为 downloaded");
        assert.equal(row.error_code, "export_cleanup_failed");
        assert.equal(row.artifact_path, artifactPath, "失败态必须保留 artifact_path 以便恢复清理");
        assert.equal(fs.existsSync(artifactPath), true);

        // 2) 单次下载互斥仍生效：不能趁失败重复下载
        const retryDl = await httpReq(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
        assert.equal(retryDl.status, 410);
        assert.equal(retryDl.json.code, "export_already_downloaded");
      } finally {
        fs.chmodSync(exportsDir, 0o700);
      }

      // 3) 权限恢复后执行对账清理，应回收残留文件并收敛状态
      const purged = purgeExpiredExports({ db, exportsDir, tenantId: "tenant_a" });
      assert.equal(purged.reconciledCount, 1);
      assert.equal(purged.failedCleanupCount, 0);
      assert.equal(fs.existsSync(artifactPath), false, "恢复后残留归档必须被彻底删除");
      const recovered = db.prepare("SELECT status, artifact_path FROM export_jobs WHERE id = ?").get(exportId);
      assert.equal(recovered.status, "expired");
      assert.equal(recovered.artifact_path, null);
    } finally {
      await srv.close();
      await pool.suspend("tenant_a");
      db.close();
    }
  } finally {
    try {
      fs.chmodSync(exportsDir, 0o700);
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#75 删除主库 rename 后 rm 失败: 不误标 primary_storage_purged=1、保持冻结、不误删其它户且可恢复完成", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root 用户不受 chmod 0500 限制");
    return;
  }
  const root = makeTempDir();
  const tenantsDir = path.join(root, "tenants");
  const exportsDir = path.join(root, "exports");
  const tombstoneDir = path.join(root, "tombstones");
  const lockedPaths = [];

  try {
    const nowMs = Date.now();
    const db = createPlatformDb(path.join(root, "platform.db"));
    const dirA = path.join(tenantsDir, "tenant_a");
    const dirB = path.join(tenantsDir, "tenant_b");
    const { store: storeA } = seedSimpleTenant(dirA, { extraBlobBytes: 16 * 1024 });
    const { store: storeB } = seedSimpleTenant(dirB, { extraBlobBytes: 16 * 1024 });

    db.prepare(`
      INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, created_at, updated_at)
      VALUES ('tenant_a', 'alice-hub', 'user_a', 'active', 1, ?, ?),
             ('tenant_b', 'bob-hub', 'user_b', 'active', 1, ?, ?)
    `).run(nowMs, nowMs, nowMs, nowMs);

    const tenantA = { id: "tenant_a", slug: "alice-hub", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const tenantB = { id: "tenant_b", slug: "bob-hub", state: "active", owner_user_id: "user_b", session_epoch: 1 };
    const stores = new Map([["tenant_a", storeA], ["tenant_b", storeB]]);
    const pool = createMockPool(stores);

    let activeTenant = tenantA;
    let activeDir = dirA;
    const srv = await startServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant: activeTenant,
        pool,
        configDir: activeDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      })
    );

    try {
      // 乙先生成一个就绪导出，用于验证甲的删除与对账绝不会误删乙的导出或目录
      activeTenant = tenantB;
      activeDir = dirB;
      const expB = await httpReq(srv.baseUrl, "POST", "/api/cloud/exports", {});
      assert.equal(expB.status, 202);
      const expBId = expB.json.export.id;
      await waitForPendingDataJobs("tenant_b");
      const expBArtifact = path.join(exportsDir, `${expBId}.tar.gz`);
      assert.equal(fs.existsSync(expBArtifact), true);

      // 锁定甲内部子目录：renameSync(dirA -> .deleting-<hash>-*) 会成功，但随后 rmSync 会因权限失败
      const lockedSub = path.join(dirA, "locked-sub");
      fs.mkdirSync(lockedSub, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(lockedSub, "data.txt"), "synthetic-locked");
      fs.chmodSync(lockedSub, 0o500);
      lockedPaths.push(lockedSub);

      // 触发甲删除
      activeTenant = tenantA;
      activeDir = dirA;
      const del1 = await httpReq(srv.baseUrl, "POST", "/api/cloud/delete", {
        confirm: true,
        confirm_slug: "alice-hub",
      });
      assert.equal(del1.status, 202);
      const delJobId = del1.json.deletion.id;
      await waitForPendingDataJobs("tenant_a");

      // 1) 必须记录可恢复失败态，绝不能误标 primary_storage_purged=1 或 deleted
      const delRowFail = db.prepare("SELECT * FROM deletion_jobs WHERE id = ?").get(delJobId);
      assert.equal(delRowFail.status, "failed", "rm 失败时 deletion_jobs 必须为 failed");
      assert.equal(delRowFail.primary_storage_purged, 0, "rm 失败时严禁标记 primary_storage_purged=1");
      assert.ok(delRowFail.error_code);

      // 2) 租户必须保持冻结（deleting），不可再导出，墓碑已写入
      const tenantARowFail = db.prepare("SELECT * FROM tenants WHERE id = 'tenant_a'").get();
      assert.equal(tenantARowFail.state, "deleting", "清理失败后租户必须保持冻结态 deleting");
      assert.equal(tenantARowFail.owner_user_id, "user_a");
      assert.ok(Number(tenantARowFail.session_epoch) > 1);
      assert.ok(db.prepare("SELECT 1 FROM deletion_tombstones WHERE tenant_id = 'tenant_a'").get());

      const expBlocked = await httpReq(srv.baseUrl, "POST", "/api/cloud/exports", {});
      assert.equal(expBlocked.status, 409);
      assert.equal(expBlocked.json.code, "tenant_deleting");

      // 3) 隔离目录确实存在且乙完全不受影响（目录与导出均完好）
      const qDirs = fs.readdirSync(tenantsDir).filter((n) => n.startsWith(".deleting-"));
      assert.equal(qDirs.length, 1, "rename 后的隔离目录应在失败后保留待恢复清理");
      const qLockedSub = path.join(tenantsDir, qDirs[0], "locked-sub");
      assert.equal(fs.existsSync(qLockedSub), true);
      lockedPaths.push(qLockedSub);

      assert.equal(fs.existsSync(dirB), true, "乙主目录不得被误删");
      assert.equal(fs.existsSync(expBArtifact), true, "乙导出包不得被误删");

      // 4) 解除目录锁定后，重新提交删除请求应恢复原作业、彻底清理隔离目录并完成删除
      fs.chmodSync(qLockedSub, 0o700);
      const delRetry = await httpReq(srv.baseUrl, "POST", "/api/cloud/delete", {
        confirm: true,
        confirm_slug: "alice-hub",
      });
      assert.equal(delRetry.status, 202);
      assert.equal(delRetry.json.deletion.id, delJobId, "恢复重试应沿用同一删除作业 ID");
      await waitForPendingDataJobs("tenant_a");

      const delRowDone = db.prepare("SELECT * FROM deletion_jobs WHERE id = ?").get(delJobId);
      assert.equal(delRowDone.status, "completed");
      assert.equal(delRowDone.primary_storage_purged, 1);
      assert.equal(delRowDone.error_code, null);
      assert.ok(delRowDone.completed_at);

      const tenantARowDone = db.prepare("SELECT * FROM tenants WHERE id = 'tenant_a'").get();
      assert.equal(tenantARowDone.state, "deleted");
      assert.equal(tenantARowDone.owner_user_id, null);

      assert.equal(fs.existsSync(dirA), false);
      assert.deepEqual(
        fs.readdirSync(tenantsDir).filter((n) => n.startsWith(".deleting-")),
        [],
        "恢复完成后不得残留任何隔离目录"
      );

      // 乙全程安然无恙且仍可正常单次下载自己的导出包
      assert.equal(fs.existsSync(dirB), true);
      assert.equal(fs.existsSync(expBArtifact), true);
      activeTenant = tenantB;
      activeDir = dirB;
      const dlB = await httpReq(srv.baseUrl, "POST", `/api/cloud/exports/${expBId}/download`);
      assert.equal(dlB.status, 200);
      assert.equal(fs.existsSync(expBArtifact), false);
    } finally {
      await srv.close();
      await pool.suspend("tenant_b");
      db.close();
    }
  } finally {
    for (const p of lockedPaths) {
      try {
        fs.chmodSync(p, 0o700);
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#75 删除中止在途下载并保持互斥，且单户巡检不误删其它户产物", async () => {
  const root = makeTempDir();
  try {
    const nowMs = Date.now();
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const dirA = path.join(tenantsDir, "tenant_a");
    const dirB = path.join(tenantsDir, "tenant_b");
    const { store: storeA } = seedSimpleTenant(dirA, { extraBlobBytes: 512 * 1024 });
    const { store: storeB } = seedSimpleTenant(dirB, { extraBlobBytes: 64 * 1024 });

    db.prepare(`
      INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, created_at, updated_at)
      VALUES ('tenant_a', 'alice-dl', 'user_a', 'active', 1, ?, ?),
             ('tenant_b', 'bob-dl', 'user_b', 'active', 1, ?, ?)
    `).run(nowMs, nowMs, nowMs, nowMs);

    const tenantA = { id: "tenant_a", slug: "alice-dl", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const tenantB = { id: "tenant_b", slug: "bob-dl", state: "active", owner_user_id: "user_b", session_epoch: 1 };
    const stores = new Map([["tenant_a", storeA], ["tenant_b", storeB]]);
    const pool = createMockPool(stores);

    const srv = await startServer((req, res) => {
      const target = req.headers["x-tenant"] === "b" ? tenantB : tenantA;
      const targetDir = req.headers["x-tenant"] === "b" ? dirB : dirA;
      return handleData({
        req,
        res,
        db,
        tenant: target,
        pool,
        configDir: targetDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      });
    });

    try {
      // 乙创建一个导出，同时在 exportsDir 模拟一个属于乙 running 态的导出文件
      const bExpResp = await fetch(`${srv.baseUrl}/api/cloud/exports`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "b" },
        body: "{}",
      });
      assert.equal(bExpResp.status, 202);
      const expBId = (await bExpResp.json()).export.id;
      await waitForPendingDataJobs("tenant_b");
      const expBPath = path.join(exportsDir, `${expBId}.tar.gz`);
      assert.equal(fs.existsSync(expBPath), true);

      // 针对甲运行 purgeExpiredExports 不得误删乙的导出文件
      purgeExpiredExports({ db, exportsDir, tenantId: "tenant_a" });
      assert.equal(fs.existsSync(expBPath), true);

      // 甲创建导出并发起下载，在首包到达时触发并发第二次下载（应 410）及甲删除
      const aExpResp = await fetch(`${srv.baseUrl}/api/cloud/exports`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "a" },
        body: "{}",
      });
      assert.equal(aExpResp.status, 202);
      const expAId = (await aExpResp.json()).export.id;
      await waitForPendingDataJobs("tenant_a");

      const parsed = new URL(`${srv.baseUrl}/api/cloud/exports/${expAId}/download`);
      let concurrentStatus = 0;
      await new Promise((resolve) => {
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname,
            method: "POST",
            headers: { "x-tenant": "a" },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.pause();
            // 在途下载尚未结束时，并发第二次下载必须返回 410 保持互斥
            fetch(`${srv.baseUrl}/api/cloud/exports/${expAId}/download`, {
              method: "POST",
              headers: { "x-tenant": "a" },
            })
              .then((r) => {
                concurrentStatus = r.status;
                // 触发甲删除，应中止甲在途下载并清理甲全部产物，不碰乙
                startTenantDeletion({
                  db,
                  tenant: tenantA,
                  pool,
                  configDir: dirA,
                  exportsDir,
                  tombstoneDir,
                });
              })
              .finally(() => {
                res.resume();
              });
            res.on("end", resolve);
            res.on("close", resolve);
            res.on("error", resolve);
          }
        );
        req.on("error", resolve);
        req.end();
      });

      await waitForPendingDataJobs("tenant_a");
      assert.equal(concurrentStatus, 410, "在途下载期间并发下载必须互斥返回 410");
      assert.equal(fs.existsSync(path.join(exportsDir, `${expAId}.tar.gz`)), false);
      assert.equal(fs.existsSync(dirA), false);
      assert.equal(fs.existsSync(dirB), true);
      assert.equal(fs.existsSync(expBPath), true);
    } finally {
      await srv.close();
      await pool.suspend("tenant_b");
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
