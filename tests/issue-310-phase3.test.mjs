// Issue #310 Phase 3 综合回归测试：
// 1. FileStore exportHold（引用计数、暂停 sweepExpired、延迟物理删盘与释放后复核删除）与在线热导出（无需停机/无 daemon.lock）
// 2. 导出脱敏、非机主鉴权拒绝 (401/403)、单飞互斥 (409 migration_in_progress)
// 3. 在线导入（含无本机设备与 withDeviceDaemon: true 自托管本机设备两种空库）、非空拒收 (409)、篡改归档零副作用 (400)、配额拒收 (413)
// 4. 热重载验证：端口不变、机主 Cookie/Token 持续有效、任务/消息/FTS5/附件立即可读、needs_reconnect 准确派生（绝不泄露 token_hash）
// 5. 端到端链路：旧 Hub 在线导出 -> 新 Hub 在线导入 -> Phase 2 一键重连 -> 派单真实执行完成 + 批量恢复全部定时（含注意事项告警）
// 6. 多租户同进程隔离（createHubRuntime）：导入并热重载 Tenant A 不影响 Tenant B
// 7. 移除 CLI 命令（ah export / ah verify-export / ah restore）以及 Settings 抽屉 / Schedules / Agents / Drawers UI 渲染校验

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import {
  exportLiveHubToArchive,
  inspectHubEmptyForImport,
  verifyExportArchive,
} from "../src/core/export.mjs";
import { createHubRuntime, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { buildSetSessionCookieHeader, createSessionCookieValue } from "../src/server/auth.mjs";
import { FileStore } from "../src/store/files.mjs";
import { HubStore } from "../src/store/db.mjs";
import { resolveAgentAvailability, resolveDeviceConnectionStatus } from "../src/web/agent-view-model.js";
import { api as webApi } from "../src/web/api.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { renderSettingsDrawer, resetSettingsCache } from "../src/web/components/settings-drawer.js";
import { setState, store as webStore } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";
import { renderSchedulesView } from "../src/web/views/schedules.js";
import { pairTestDevice } from "./join-fixture.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(REPO_ROOT, "bin", "ah.mjs");
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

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

function mkTmp(t, tag = "p3") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-${tag}-`));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function startHub(t, { token = "p3_owner_tok", appEnv = {}, withDeviceDaemon = false, deviceId = "hub-local", dir = null } = {}) {
  const configDir = dir || mkTmp(t, "hub");
  if (deviceId) {
    saveConfigJson(configDir, { mode: "hub", deviceId });
  }
  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: token, AH_NOTIFY_ON: "off", ...appEnv },
    withDeviceDaemon,
    logger: silent,
  });
  defer(t, async () => {
    await rt.stop();
  });
  return rt;
}

function makeFakeElement(initial = {}) {
  const listeners = new Map();
  const attrs = new Map(Object.entries(initial.attrs || {}));
  let _html = initial.innerHTML || "";
  let _text = initial.textContent || "";
  return {
    value: initial.value ?? "",
    checked: Boolean(initial.checked),
    disabled: Boolean(initial.disabled),
    files: initial.files || [],
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    setAttribute(name, val) { attrs.set(name, String(val)); },
    trigger(ev, eventObj = { preventDefault() {}, stopPropagation() {}, target: null }) {
      const fn = listeners.get(ev);
      return fn ? fn({ ...eventObj, currentTarget: this, target: eventObj.target || this }) : undefined;
    },
    click() {
      return this.trigger("click");
    },
    get innerHTML() { return _html; },
    set innerHTML(v) { _html = String(v ?? ""); },
    get textContent() { return _text; },
    set textContent(v) { _text = String(v ?? ""); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function makeDomRoot() {
  const els = new Map();
  const getEl = (sel) => {
    if (!els.has(sel)) els.set(sel, makeFakeElement());
    return els.get(sel);
  };
  let html = "";
  return {
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = String(v ?? "");
      els.clear();
    },
    querySelector(sel) {
      if (sel.startsWith("#")) {
        const id = sel.slice(1);
        return html.includes(`id="${id}"`) ? getEl(sel) : null;
      }
      if (sel.startsWith("[") && sel.endsWith("]")) {
        const attr = sel.slice(1, -1);
        return html.includes(attr) ? getEl(sel) : null;
      }
      return null;
    },
    querySelectorAll() { return []; },
    el: (sel) => getEl(sel),
  };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

async function invokeInProcess(rt, { method = "GET", url = "/", headers = {}, body = null } = {}) {
  const req = new Readable({ read() {} });
  req.method = method;
  req.url = url;
  req.headers = { host: "tenant.local", ...headers };
  req.socket = { remoteAddress: "127.0.0.1", encrypted: false };
  if (body !== null && body !== undefined) {
    req.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
  }
  req.push(null);

  const chunks = [];
  const resHeaders = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[String(k).toLowerCase()] = v;
      }
      return this;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      this.writableEnded = true;
      this._finish?.();
      return this;
    },
    once(ev, fn) {
      if (ev === "finish" || ev === "close") {
        const prev = this._finish;
        this._finish = () => {
          prev?.();
          fn();
        };
      }
    },
    off() {},
    removeListener() {},
  };

  await new Promise((resolve, reject) => {
    res.once("finish", resolve);
    Promise.resolve(rt.handleRequest(req, res)).catch(reject);
  });
  const buf = Buffer.concat(chunks);
  let json = null;
  try { json = JSON.parse(buf.toString("utf8")); } catch {}
  return { status: res.statusCode, headers: resHeaders, buffer: buf, json };
}

test("FileStore exportHold：引用计数阻塞 sweepExpired，延迟 delete 物理删盘并在归零后复核删除", (t) => {
  const dir = mkTmp(t, "hold");
  const store = new HubStore(path.join(dir, "hub.db"));
  defer(t, () => store.close());
  const fileStore = new FileStore(store, dir);

  const expired = fileStore.put({ buffer: Buffer.from("expired-blob"), name: "old.txt", ttlMs: 1 });
  const deleted = fileStore.put({ buffer: Buffer.from("delete-me-during-hold"), name: "del.txt", ttlMs: 60_000 });
  const deletedPath = fileStore.getBlobPath(deleted.id);
  const expiredPath = fileStore._blobPath(expired.id);
  assert.ok(fs.existsSync(deletedPath));
  assert.ok(fs.existsSync(expiredPath));

  // 嵌套引用计数
  assert.equal(fileStore.isExportHeld(), false);
  fileStore.enterExportHold();
  fileStore.enterExportHold();
  assert.equal(fileStore.isExportHeld(), true);

  // hold 期间 sweepExpired 直接返回 0，不删除过期记录或文件
  assert.equal(fileStore.sweepExpired(Date.now() + 60_000), 0);
  assert.ok(fs.existsSync(expiredPath));
  assert.ok(store.getFileMeta(expired.id, Date.now() - 10));

  // hold 期间 delete 移除 DB 记录，但延迟物理 unlink
  assert.equal(fileStore.delete(deleted.id), true);
  assert.equal(store.getFileMeta(deleted.id, Date.now()), null);
  assert.equal(fs.existsSync(deletedPath), true, "hold 期间物理 blob 必须保留");

  // 仅退出一层 hold 仍保持挂起
  fileStore.leaveExportHold();
  assert.equal(fileStore.isExportHeld(), true);
  assert.equal(fs.existsSync(deletedPath), true);

  // 完全退出 hold 后自动补删已无 DB 记录的 blob
  fileStore.leaveExportHold();
  assert.equal(fileStore.isExportHeld(), false);
  assert.equal(fs.existsSync(deletedPath), false, "退出 hold 后应执行延迟 unlink");

  // 退出 hold 后 sweepExpired 恢复正常
  assert.equal(fileStore.sweepExpired(Date.now() + 60_000), 1);
  assert.equal(fs.existsSync(expiredPath), false);
});

test("exportLiveHubToArchive 在快照窗口持有 exportHold 并延迟物理删盘，完成后补删", async (t) => {
  const rt = await startHub(t, { token: "hold_live_tok", deviceId: "hold-live-hub" });
  const liveBlob = rt.fileStore.put({ buffer: Buffer.from("keep-for-export-snapshot"), name: "snap.txt", ttlMs: 60_000 });
  const blobPath = rt.fileStore.getBlobPath(liveBlob.id);
  const expiredBlob = rt.fileStore.put({ buffer: Buffer.from("expired-during-export"), name: "exp.txt", ttlMs: 1 });
  const expiredPath = rt.fileStore._blobPath(expiredBlob.id);

  let sawHeld = false;
  let sweepDuringExport = -1;
  let deleteExistedDuringExport = false;
  const origEnter = rt.fileStore.enterExportHold.bind(rt.fileStore);
  rt.fileStore.enterExportHold = () => {
    origEnter();
    sawHeld = rt.fileStore.isExportHeld();
    // 模拟导出快照窗口内的并发过期清理与删除
    sweepDuringExport = rt.fileStore.sweepExpired(Date.now() + 60_000);
    rt.fileStore.delete(liveBlob.id);
    deleteExistedDuringExport = fs.existsSync(blobPath);
  };

  const outPath = path.join(mkTmp(t, "hold-out"), "live-hold.tar.gz");
  await exportLiveHubToArchive({
    store: rt.store,
    fileStore: rt.fileStore,
    configDir: rt.configDir,
    outputPath: outPath,
  });

  assert.equal(sawHeld, true);
  assert.equal(sweepDuringExport, 0, "导出快照窗口内 sweepExpired 必须返回 0");
  assert.equal(deleteExistedDuringExport, true, "导出快照窗口内 delete 不得立即 unlink");
  assert.equal(rt.fileStore.isExportHeld(), false, "导出完成后 exportHold 必须释放");
  assert.equal(fs.existsSync(blobPath), false, "导出完成后延迟删除的 blob 应已物理删盘");
  assert.equal(fs.existsSync(expiredPath), true, "被 sweep 跳过且未删记录的过期 blob 仍保持原状");
});

test("在线导出 + 鉴权边界 + 单飞互斥 + 在线导入端到端（含 Phase 2 重连与全部恢复）", async (t) => {
  const oldOwnerTok = "p3_old_owner_token";
  const newOwnerTok = "p3_new_owner_token";
  const oldRt = await startHub(t, { token: oldOwnerTok, deviceId: "old-hub-local" });
  const devDir = mkTmp(t, "old-dev");
  saveWorkersJson(devDir, [
    { key: "claude", name: "Claude", command: "mock-claude {prompt}", approval_policy: "never" },
  ]);

  // 模拟存活 daemon.lock，确认在线导出完全不依赖停写锁
  fs.writeFileSync(path.join(oldRt.configDir, "daemon.lock"), String(process.pid), { mode: 0o600 });

  const oldOwner = new GatewayClient(oldRt.url, { token: oldOwnerTok });
  const reg = await pairTestDevice(oldOwner, { id: "work-mac", name: "主力 Mac" });
  const patchDevResp = await fetch(`${oldRt.url}/api/v1/devices/work-mac`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${oldOwnerTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ summary: "研发电脑", note: "办公室" }),
  });
  assert.equal(patchDevResp.status, 200);
  const oldCalls = [];
  const oldDevDaemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "work-mac",
    hubUrl: oldRt.url,
    token: reg.token,
    runner: async (cmd) => {
      oldCalls.push(cmd);
      return { code: 0, stdout: JSON.stringify({ result: "OLD_OK", session_id: "s1" }), stderr: "" };
    },
    pollTimeoutSec: 1,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    logger: silent,
  });
  await oldDevDaemon.syncNow();
  defer(t, () => oldDevDaemon.stop({ graceMs: 0 }));

  // 写入已完成任务、在途任务、附件、独立助手、OAuth 授权、join code、定时（含剥离密钥的 HTTP 检查与无频率 Edge）
  const to = "work-mac--claude";
  const doneTask = (await oldOwner.dispatchTask({
    to,
    title: "迁移前检索锚点任务 UNIQUE_FTS_TOKEN_99",
    input_text: "请完成迁移前报告 UNIQUE_FTS_INPUT_88",
  })).tasks[0];
  await oldDevDaemon.runOnce();
  await Promise.all([...oldDevDaemon._activeTasks.values()]);
  assert.equal(oldCalls.length, 1);

  const filePayload = Buffer.from("phase3-live-attachment-payload-XYZ\n".repeat(16));
  const uploaded = await oldOwner.uploadFile({
    buffer: filePayload,
    name: "report.md",
    mime: "text/markdown",
    taskId: doneTask.id,
  });
  const fileId = (uploaded.file || uploaded).id;

  const inflightTask = (await oldOwner.dispatchTask({ to, title: "在途任务", input_text: "还没做完" })).tasks[0];

  const standaloneResp = await fetch(`${oldRt.url}/api/v1/agents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${oldOwnerTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "cloud-helper",
      name: "云端助手",
      role: "worker",
      platform: "generic-http",
      summary: "独立远端助手",
    }),
  });
  assert.equal(standaloneResp.status, 201);
  const standalone = await standaloneResp.json();
  const standaloneOldTok = standalone.token;
  assert.ok(standaloneOldTok, "generic-http 助手应返回初始 token");

  // 创建一条带敏感 HTTP 检查密钥占位符的定时、一条无频率 Edge 定时
  oldRt.store.upsertSchedule({
    id: "check-sched",
    agent_id: "__hub__",
    name: "带密钥检查定时",
    driver: "hub",
    cron_expr: "0 9 * * *",
    enabled: true,
    task_template: {
      title: "检查任务",
      to: [to],
      input_text: "执行检查",
      params: { api_key: "SUPER_SECRET_HTTP_CHECK_KEY", _seen_ids: ["seen-a", "seen-b"] },
      check: {
        type: "http",
        method: "GET",
        url: "https://api.example.com/items",
        headers: { Authorization: "Bearer {secret:params.api_key}" },
        pick: "$.items",
        dedup_key: "id",
      },
    },
  });
  oldRt.store.upsertSchedule({
    id: "edge-log-only",
    agent_id: "cloud-helper",
    name: "仅记录打卡",
    driver: "edge",
    cron_expr: "",
    interval_min: 0,
    enabled: false,
    task_template: { _edge_unscheduled: true },
  });

  // 制造一条一次性接入码与模拟 OAuth 客户端/授权
  oldRt.joinCodeService.issue({}, { hubUrl: oldRt.url });
  oldRt.store.db.exec(`
    INSERT INTO oauth_clients (client_id, client_name, created_at) VALUES ('old-cli', 'Old CLI', 1);
    INSERT INTO oauth_grants (id, client_id, actor_id, access_token_hash, refresh_token_hash, created_at, updated_at)
      VALUES ('old-grant', 'old-cli', 'cloud-helper', 'HASH_OLD_ACC', 'HASH_OLD_REF', 1, 1);
  `);

  // 鉴权检查：未登录 -> 401，非机主 -> 403
  assert.equal((await fetch(`${oldRt.url}/api/v1/migration/status`)).status, 401);
  assert.equal((await fetch(`${oldRt.url}/api/v1/migration/export`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${oldRt.url}/api/v1/migration/import`, { method: "POST", body: "x" })).status, 401);
  assert.equal(
    (await fetch(`${oldRt.url}/api/v1/migration/status`, { headers: { Authorization: `Bearer ${reg.token}` } })).status,
    403
  );
  assert.equal(
    (await fetch(`${oldRt.url}/api/v1/migration/export`, {
      method: "POST",
      headers: { Authorization: `Bearer ${standaloneOldTok}` },
    })).status,
    403
  );

  // 单飞互斥：并发导出时第二个请求返回 409 migration_in_progress
  const exportReq1 = fetch(`${oldRt.url}/api/v1/migration/export`, {
    method: "POST",
    headers: { Authorization: `Bearer ${oldOwnerTok}` },
  });
  const exportReq2 = fetch(`${oldRt.url}/api/v1/migration/export`, {
    method: "POST",
    headers: { Authorization: `Bearer ${oldOwnerTok}` },
  });
  const [expRes1, expRes2] = await Promise.all([exportReq1, exportReq2]);
  const statuses = [expRes1.status, expRes2.status].sort();
  assert.ok(statuses.includes(200), `应有一个导出成功，实际: ${statuses}`);
  if (statuses[1] === 409) {
    const busyBody = await (expRes1.status === 409 ? expRes1 : expRes2).json();
    assert.equal(busyBody.error, "migration_in_progress");
  }
  const okExpRes = expRes1.status === 200 ? expRes1 : expRes2;
  assert.equal(okExpRes.headers.get("content-type"), "application/gzip");
  assert.match(okExpRes.headers.get("content-disposition") || "", /^attachment; filename="a2a-hub-migration-\d{8}-\d{6}\.tar\.gz"$/);
  assert.equal(okExpRes.headers.get("cache-control"), "no-store");
  assert.equal(okExpRes.headers.get("x-content-type-options"), "nosniff");
  const archiveBuf = Buffer.from(await okExpRes.arrayBuffer());
  assert.ok(archiveBuf.byteLength > 0);
  assert.equal(oldRt.fileStore.isExportHeld(), false, "导出完成后 exportHold 必须归零");

  // 确认旧 Hub 归档不含任何秘密字节
  const plainArchive = zlib.gunzipSync(archiveBuf);
  for (const secret of [oldOwnerTok, reg.token, standaloneOldTok, "SUPER_SECRET_HTTP_CHECK_KEY", "HASH_OLD_ACC", "HASH_OLD_REF"]) {
    assert.equal(plainArchive.includes(secret), false, `在线导出包泄露凭据: ${secret}`);
  }
  // 验证 README-RESTORE.md 已更新为控制台迁移指引且不含已删 CLI 命令
  assert.equal(plainArchive.includes("ah verify-export"), false);
  assert.equal(plainArchive.includes("ah restore"), false);
  assert.equal(plainArchive.includes("数据迁移"), true);

  // 保存临时归档供后续配额 / 篡改 / 新 Hub 导入复用
  const archiveFile = path.join(mkTmp(t, "arch"), "live.tar.gz");
  fs.writeFileSync(archiveFile, archiveBuf);
  const verified = await verifyExportArchive(archiveFile);
  assert.equal(verified.counts.files, 1);

  // 非空 Hub 拒收导入 (409 hub_not_empty)
  const nonEmptyImport = await fetch(`${oldRt.url}/api/v1/migration/import`, {
    method: "POST",
    headers: { Authorization: `Bearer ${oldOwnerTok}`, "Content-Type": "application/gzip" },
    body: archiveBuf,
  });
  assert.equal(nonEmptyImport.status, 409);
  const nonEmptyJson = await nonEmptyImport.json();
  assert.equal(nonEmptyJson.error, "hub_not_empty");
  assert.ok(nonEmptyJson.blockers.tasks >= 2);
  assert.ok(nonEmptyJson.blockers.remote_devices >= 1);

  // 配额超限拒收 (413 file_quota_exceeded) — 不触碰目标空库
  const quotaRt = await startHub(t, {
    token: "p3_quota_tok",
    appEnv: { AH_FILE_QUOTA_BYTES: "10" },
  });
  const quotaResp = await fetch(`${quotaRt.url}/api/v1/migration/import`, {
    method: "POST",
    headers: { Authorization: "Bearer p3_quota_tok", "Content-Type": "application/gzip" },
    body: archiveBuf,
  });
  assert.equal(quotaResp.status, 413);
  assert.equal((await quotaResp.json()).error, "file_quota_exceeded");
  assert.equal(quotaRt.store.listTasks({ limit: 10 }).length, 0);

  // 启动全新空目标 Hub（无本机设备），验证篡改归档 400 且零副作用
  const newRt = await startHub(t, { token: newOwnerTok, deviceId: "new-hub-local" });
  const initialPort = newRt.server.address().port;
  const sessionCookie = createSessionCookieValue(newOwnerTok, newRt.serverSecret);
  const cookieHeader = buildSetSessionCookieHeader({ headers: {}, socket: { encrypted: false } }, sessionCookie).split(";")[0];

  const statusBefore = await (await fetch(`${newRt.url}/api/v1/migration/status`, {
    headers: { Cookie: cookieHeader },
  })).json();
  assert.equal(statusBefore.can_import, true);
  assert.deepEqual(statusBefore.blockers, {
    tasks: 0, schedules: 0, workflow_runs: 0, files: 0, remote_devices: 0, standalone_agents: 0,
  });

  const corruptBuf = Buffer.from(archiveBuf);
  corruptBuf[Math.floor(corruptBuf.length / 2)] ^= 0xff;
  const corruptResp = await fetch(`${newRt.url}/api/v1/migration/import`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/gzip" },
    body: corruptBuf,
  });
  assert.equal(corruptResp.status, 400);
  assert.equal(newRt.store.listTasks({ limit: 10 }).length, 0);

  // 正式在线导入并热重载（使用原 Cookie，验证端口不变且登录态不断）
  const importResp = await fetch(`${newRt.url}/api/v1/migration/import`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/gzip" },
    body: archiveBuf,
  });
  assert.equal(importResp.status, 200);
  const importJson = await importResp.json();
  assert.equal(importJson.ok, true);
  assert.equal(importJson.reloaded, true);
  assert.equal(importJson.counts.tasks, 2);
  assert.equal(importJson.counts.files, 1);
  assert.equal(importJson.manifest_summary.blob_count, 1);
  assert.equal(newRt.server.address().port, initialPort, "热重载期间 HTTP 端口必须保持绑定不变");

  // 导入后旧 Cookie 与新机主口令均立即可用；旧中台凭据无效
  const stateResp = await fetch(`${newRt.url}/api/v1/state`, { headers: { Cookie: cookieHeader } });
  assert.equal(stateResp.status, 200);
  const state = await stateResp.json();
  assert.equal(
    (await fetch(`${newRt.url}/api/v1/state`, { headers: { Authorization: `Bearer ${oldOwnerTok}` } })).status,
    401
  );
  assert.equal(
    (await fetch(`${newRt.url}/api/v1/state`, { headers: { Authorization: `Bearer ${reg.token}` } })).status,
    401
  );

  // 验证 FTS5 全文检索与附件下载立即可用，且在途任务已收敛 canceled
  const ftsRes = await (await fetch(`${newRt.url}/api/v1/threads/search?q=UNIQUE_FTS_TOKEN_99`, {
    headers: { Cookie: cookieHeader },
  })).json();
  assert.equal(ftsRes.ok, true);
  assert.ok((ftsRes.results || ftsRes.threads || ftsRes.items || []).length >= 1, "FTS5 索引应立即生效");
  const dlResp = await fetch(`${newRt.url}/api/v1/files/${fileId}`, { headers: { Cookie: cookieHeader } });
  assert.equal(dlResp.status, 200);
  assert.equal(sha256(Buffer.from(await dlResp.arrayBuffer())), sha256(filePayload));
  assert.equal(newRt.store.getTask(inflightTask.id).state, "canceled");

  // 验证 needs_reconnect 正确派生且绝不暴露 token_hash
  const migratedDev = state.devices.find((d) => d.id === "work-mac");
  assert.ok(migratedDev);
  assert.equal(migratedDev.needs_reconnect, true);
  assert.equal("token_hash" in migratedDev, false);
  const devicesApi = await (await fetch(`${newRt.url}/api/v1/devices`, {
    headers: { Authorization: `Bearer ${newOwnerTok}` },
  })).json();
  const migratedDevList = devicesApi.devices.find((d) => d.id === "work-mac");
  assert.equal(migratedDevList.needs_reconnect, true);
  assert.equal("token_hash" in migratedDevList, false);

  const migratedStandalone = state.agents.find((a) => a.id === "cloud-helper");
  assert.ok(migratedStandalone);
  assert.equal(migratedStandalone.needs_reconnect, true);
  assert.equal("token_hash" in migratedStandalone, false);

  // 全部恢复定时（POST /api/v1/schedules/enable-all）：非机主 403，机主恢复并提示缺密钥与未重连电脑
  assert.equal(
    (await fetch(`${newRt.url}/api/v1/schedules/enable-all`, { method: "POST" })).status,
    401
  );
  const enableAllRes = await (await fetch(`${newRt.url}/api/v1/schedules/enable-all`, {
    method: "POST",
    headers: { Authorization: `Bearer ${newOwnerTok}` },
  })).json();
  assert.equal(enableAllRes.ok, true);
  assert.equal(enableAllRes.enabled_count, 1);
  assert.equal(enableAllRes.skipped_count, 1, "无频率仅打卡的 Edge 条目应被跳过");
  assert.ok(enableAllRes.warnings.some((w) => w.code === "missing_http_check_secret"));
  assert.ok(enableAllRes.warnings.some((w) => w.code === "device_needs_reconnect" && w.device_id === "work-mac"));
  // 验证 _seen_ids 仍保留
  const checkSch = newRt.store.getSchedule("__hub__", "check-sched");
  assert.equal(checkSch.enabled, true);
  assert.deepEqual(checkSch.task_template.params._seen_ids, ["seen-a", "seen-b"]);

  // Phase 2 一键重连原电脑 -> 保留名称/简介/备注，清除 needs_reconnect，派新任务真实执行完成
  const newOwner = new GatewayClient(newRt.url, { token: newOwnerTok });
  const recon = await pairTestDevice(newOwner, { id: "work-mac", name: "忽略", rebind: true });
  const newCalls = [];
  const newDevDaemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "work-mac",
    hubUrl: newRt.url,
    token: recon.token,
    runner: async (cmd) => {
      newCalls.push(cmd);
      return { code: 0, stdout: JSON.stringify({ result: "NEW_HUB_OK", session_id: "s2" }), stderr: "" };
    },
    pollTimeoutSec: 1,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    logger: silent,
  });
  await newDevDaemon.syncNow();
  defer(t, () => newDevDaemon.stop({ graceMs: 0 }));

  const stateAfterRecon = await (await fetch(`${newRt.url}/api/v1/state`, { headers: { Cookie: cookieHeader } })).json();
  const reconnectedDev = stateAfterRecon.devices.find((d) => d.id === "work-mac");
  assert.equal(reconnectedDev.needs_reconnect, false);
  assert.equal(reconnectedDev.enabled, true);
  assert.equal(reconnectedDev.name, "主力 Mac");
  assert.equal(reconnectedDev.summary, "研发电脑");
  assert.equal(reconnectedDev.note, "办公室");

  // 启用其下工具后派单执行完成
  await fetch(`${newRt.url}/api/v1/devices/work-mac/workers/enable-all`, {
    method: "POST",
    headers: { Authorization: `Bearer ${newOwnerTok}` },
  });
  const postTask = (await newOwner.dispatchTask({
    to: "work-mac--claude",
    title: "迁移后首单",
    input_text: "请执行新单",
  })).tasks[0];
  await newDevDaemon.runOnce();
  await Promise.all([...newDevDaemon._activeTasks.values()]);
  assert.equal(newCalls.length, 1);
  const postDetail = await newOwner.getTask(postTask.id);
  assert.equal(postDetail.task.state, "completed");
  assert.equal(postDetail.task.receipt?.text, "NEW_HUB_OK");
});

test("自托管 withDeviceDaemon: true 空库可导入，且同名本机 hubDeviceId 自动恢复启用", async (t) => {
  const srcDir = mkTmp(t, "self-src");
  saveConfigJson(srcDir, { mode: "hub", deviceId: "shared-local" });
  const srcRt = await startHubRuntime({
    configDir: srcDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "self_src_tok", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: true,
    logger: silent,
  });
  defer(t, () => srcRt.stop());

  // 再接入一台远端电脑制造一条业务任务
  const srcOwner = new GatewayClient(srcRt.url, { token: "self_src_tok" });
  const remoteReg = await pairTestDevice(srcOwner, { id: "remote-pc", name: "远端 PC" });
  await new GatewayClient(srcRt.url, { token: remoteReg.token }).syncDevice("remote-pc", [{ key: "codex", name: "Codex" }]);
  await srcOwner.dispatchTask({ to: "remote-pc--codex", title: "跨机任务", input_text: "hello" });

  const archivePath = path.join(mkTmp(t, "self-arch"), "self.tar.gz");
  await exportLiveHubToArchive({
    store: srcRt.store,
    fileStore: srcRt.fileStore,
    configDir: srcDir,
    outputPath: archivePath,
  });

  // 启动全新自托管本机 Hub（含相同 deviceId，自动创建了本地设备）
  const dstDir = mkTmp(t, "self-dst");
  saveConfigJson(dstDir, { mode: "hub", deviceId: "shared-local" });
  const dstRt = await startHubRuntime({
    configDir: dstDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "self_dst_tok", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: true,
    logger: silent,
  });
  defer(t, () => dstRt.stop());

  const statusRes = await (await fetch(`${dstRt.url}/api/v1/migration/status`, {
    headers: { Authorization: "Bearer self_dst_tok" },
  })).json();
  assert.equal(statusRes.can_import, true, "仅含本机 hubDeviceId 时必须允许导入");
  assert.equal(statusRes.blockers.remote_devices, 0);

  const importRes = await fetch(`${dstRt.url}/api/v1/migration/import`, {
    method: "POST",
    headers: { Authorization: "Bearer self_dst_tok", "Content-Type": "application/gzip" },
    body: fs.readFileSync(archivePath),
  });
  assert.equal(importRes.status, 200);

  const stateAfter = await (await fetch(`${dstRt.url}/api/v1/state`, {
    headers: { Authorization: "Bearer self_dst_tok" },
  })).json();
  const localDev = stateAfter.devices.find((d) => d.id === "shared-local");
  const remoteDev = stateAfter.devices.find((d) => d.id === "remote-pc");
  assert.equal(localDev.enabled, true, "同名本机 Hub 设备应自动恢复 enabled=true");
  assert.equal(localDev.needs_reconnect, false);
  assert.equal(remoteDev.enabled, false, "迁移的远端设备应保持停用");
  assert.equal(remoteDev.needs_reconnect, true);
});

test("多实例同进程隔离（createHubRuntime）：导入热重载 Tenant A 不影响 Tenant B", async (t) => {
  const dirSrc = mkTmp(t, "t-src");
  const dirA = mkTmp(t, "t-a");
  const dirB = mkTmp(t, "t-b");
  const rtSrc = await createHubRuntime({ configDir: dirSrc, env: { AH_API_TOKEN: "tok_src" }, logger: silent });
  const rtA = await createHubRuntime({ configDir: dirA, env: { AH_API_TOKEN: "tok_a" }, logger: silent });
  const rtB = await createHubRuntime({ configDir: dirB, env: { AH_API_TOKEN: "tok_b" }, logger: silent });
  defer(t, async () => {
    await rtSrc.stop();
    await rtA.stop();
    await rtB.stop();
  });

  // 在源库与 Tenant B 各写入同名标识的不同任务
  rtSrc.store.createAgent({ id: "bot", name: "Source Bot", role: "worker" });
  rtSrc.taskService.dispatchTasks({ fromNode: "owner", to: ["bot"], title: "TENANT_A_IMPORTED_TASK", inputText: "from src" });

  rtB.store.createAgent({ id: "bot", name: "Tenant B Bot", role: "worker" });
  rtB.taskService.dispatchTasks({ fromNode: "owner", to: ["bot"], title: "TENANT_B_UNTOUCHED_TASK", inputText: "stay here" });

  const archPath = path.join(mkTmp(t, "t-arch"), "tenant-a.tar.gz");
  await exportLiveHubToArchive({
    store: rtSrc.store,
    fileStore: rtSrc.fileStore,
    configDir: dirSrc,
    outputPath: archPath,
  });

  // 确认 A 初始为空
  assert.equal(inspectHubEmptyForImport(rtA.store).can_import, true);

  // 通过 in-process handleRequest 导入到 Tenant A
  const imp = await invokeInProcess(rtA, {
    method: "POST",
    url: "/api/v1/migration/import",
    headers: { authorization: "Bearer tok_a", "content-type": "application/gzip" },
    body: fs.readFileSync(archPath),
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.reloaded, true);

  // A 看到新导入的数据，B 完好无损且未串户
  const stateA = await invokeInProcess(rtA, {
    method: "GET",
    url: "/api/v1/state",
    headers: { authorization: "Bearer tok_a" },
  });
  const stateB = await invokeInProcess(rtB, {
    method: "GET",
    url: "/api/v1/state",
    headers: { authorization: "Bearer tok_b" },
  });
  assert.equal(stateA.status, 200);
  assert.equal(stateB.status, 200);
  assert.deepEqual(stateA.json.tasks.map((x) => x.title), ["TENANT_A_IMPORTED_TASK"]);
  assert.deepEqual(stateB.json.tasks.map((x) => x.title), ["TENANT_B_UNTOUCHED_TASK"]);
});

test("CLI 已移除 export / verify-export / restore，且控制台恢复与数据迁移 UI 正常渲染", async () => {
  for (const removed of ["export", "verify-export", "restore"]) {
    const res = spawnSync(process.execPath, [AH_BIN, removed], { encoding: "utf8" });
    assert.notEqual(res.status, 0, `ah ${removed} 必须失败（已移除）`);
    assert.match(`${res.stdout}${res.stderr}`, /未知命令|Unknown command/i);
  }

  // 视图模型：needs_reconnect 优先于已暂停，不藏进「暂停」筛选
  const devStatus = resolveDeviceConnectionStatus({ id: "mac-1", enabled: false, needs_reconnect: true });
  assert.equal(devStatus.code, "needs_reconnect");
  assert.equal(devStatus.label, "待重新连接");
  assert.equal(devStatus.paused, false);

  const agStatus = resolveAgentAvailability({ id: "cloud-1", kind: "cloud", enabled: false, needs_reconnect: true });
  assert.equal(agStatus.code, "needs_reconnect");
  assert.equal(agStatus.label, "待重新连接");
  assert.equal(agStatus.isPaused, false);

  // 渲染 Agents View、Device Drawer、Agent Drawer
  const origState = webStore.state;
  const origTab = webStore.activeTab;
  const origDevId = webStore.selectedDeviceId;
  const origAgId = webStore.selectedAgentId;
  const origShowSettings = webStore.showSettingsDrawer;
  const origGetSettings = webApi.getSettings;
  const origListControllers = webApi.listControllers;
  const origGetMigrationStatus = webApi.getMigrationStatus;
  try {
    setState({
      state: {
        hub_url: "http://127.0.0.1:8787",
        has_local_device: false,
        devices: [{ id: "mac-1", name: "主力 Mac", enabled: false, needs_reconnect: true, online: false }],
        agents: [
          { id: "mac-1--claude", kind: "device-worker", device_id: "mac-1", worker_key: "claude", name: "Claude", enabled: false },
          { id: "cloud-1", kind: "cloud", name: "云端助手", platform: "generic", enabled: false, needs_reconnect: true, oauth_grants: [] },
        ],
        tasks: [],
        schedules: [
          { id: "s1", agent_id: "__hub__", name: "日报", driver: "hub", cron_expr: "0 9 * * *", enabled: false },
          { id: "s2", agent_id: "cloud-1", name: "仅打卡", driver: "edge", cadence_configured: false, enabled: false },
        ],
      },
      agentFilter: "all",
      selectedDeviceId: "mac-1",
      selectedAgentId: "cloud-1",
      showSettingsDrawer: true,
    });

    const agentsEl = makeDomRoot();
    renderAgentsView(agentsEl, async () => {});
    assert.ok(agentsEl.innerHTML.includes("待重新连接"));
    assert.ok(agentsEl.innerHTML.includes("btn-primary"));
    assert.ok(agentsEl.innerHTML.includes("重新连接"));

    const devDrawerEl = makeDomRoot();
    renderDeviceDrawer(devDrawerEl, async () => {});
    assert.ok(devDrawerEl.innerHTML.includes("待重新连接"));
    assert.ok(devDrawerEl.innerHTML.includes("data-device-needs-reconnect-note"));

    const agDrawerEl = makeDomRoot();
    renderAgentDrawer(agDrawerEl, async () => {});
    assert.ok(agDrawerEl.innerHTML.includes("待重新连接"));
    assert.ok(agDrawerEl.innerHTML.includes("data-agent-needs-reconnect-note"));

    const schEl = makeDomRoot();
    renderSchedulesView(schEl, async () => {});
    assert.ok(schEl.innerHTML.includes("btn-schedules-enable-all"));
    assert.ok(schEl.innerHTML.includes("全部恢复"));

    // Settings Drawer：非空态禁用导入并显示阻塞原因
    resetSettingsCache();
    webApi.getSettings = async () => ({ hub_url: "http://127.0.0.1:8787", notifier: {} });
    webApi.listControllers = async () => ({ credentials: [], sessions: [], mcp_url: "http://127.0.0.1:8787/api/v1/mcp" });
    webApi.getMigrationStatus = async () => ({
      ok: true,
      can_import: false,
      busy: false,
      blockers: { tasks: 3, schedules: 1, workflow_runs: 0, files: 0, remote_devices: 1, standalone_agents: 0 },
    });
    const settingsEl = makeDomRoot();
    renderSettingsDrawer(settingsEl, async () => {});
    await flushMicrotasks();
    assert.ok(settingsEl.innerHTML.includes("数据迁移"));
    assert.ok(settingsEl.innerHTML.includes("仅迁移业务数据"));
    assert.ok(settingsEl.innerHTML.includes("btn-migration-export"));
    assert.ok(settingsEl.innerHTML.includes("btn-migration-import"));
    assert.ok(settingsEl.innerHTML.includes("3 个任务"));
  } finally {
    resetSettingsCache();
    webApi.getSettings = origGetSettings;
    webApi.listControllers = origListControllers;
    webApi.getMigrationStatus = origGetMigrationStatus;
    setState({
      state: origState,
      activeTab: origTab,
      selectedDeviceId: origDevId,
      selectedAgentId: origAgId,
      showSettingsDrawer: origShowSettings,
    });
  }
});
