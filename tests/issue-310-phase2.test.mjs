// Issue #310 Phase 2 回归测试：一次性接入码、1-RTT 幂等重试、首同步抹除密文、
// 重名自动后缀、原设备重连、统一 ~/.a2a-hub CLI、同源脚本托管与控制台弹窗。

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDeviceCodeJoin } from "../src/cli/join.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadAppEnv, loadConfigJson, loadWorkersJson, saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { sanitizeExportDatabase } from "../src/core/export.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  DEFAULT_JOIN_CODE_TTL_MS,
  JOIN_CODE_META_PREFIX,
  JoinCodeService,
  createJoinRateLimiter,
  sha256Hex,
} from "../src/core/join-codes.mjs";
import { api } from "../src/web/api.js";
import { cleanupAddModal, notifyJoinCodeEvent, renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { classifySseRefresh } from "../src/web/live-sync.js";
import { setState, store as webStore } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(REPO_ROOT, "bin", "ah.mjs");
const OWNER_TOKEN = "p2_owner_secret_tok";
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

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

function mkTmp(t, tag = "p2") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-${tag}-`));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function startHub(t, { appEnv = {}, joinCodeOptions = null, withDeviceDaemon = false, deviceId = "hub-local" } = {}) {
  const dir = mkTmp(t, "hub");
  if (deviceId !== "hub-local") {
    saveConfigJson(dir, { mode: "hub", deviceId });
  }
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN, AH_NOTIFY_ON: "off", ...appEnv },
    joinCodeOptions,
    withDeviceDaemon,
    logger: silent,
  });
  defer(t, async () => {
    await rt.stop();
  });
  return rt;
}

async function rawJson(url, { method = "GET", token = "", body = undefined, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const resp = await fetch(url, {
    method,
    headers: h,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, headers: resp.headers, text, json };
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
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    setAttribute(name, val) { attrs.set(name, String(val)); },
    trigger(ev, eventObj = { preventDefault() {}, stopPropagation() {}, target: null }) {
      const fn = listeners.get(ev);
      return fn ? fn({ ...eventObj, currentTarget: this, target: eventObj.target || this }) : undefined;
    },
    get innerHTML() { return _html; },
    set innerHTML(v) { _html = String(v ?? ""); },
    get textContent() { return _text; },
    set textContent(v) { _text = String(v ?? ""); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function makeModalRoot() {
  const els = new Map();
  const getEl = (sel) => {
    if (!els.has(sel)) els.set(sel, makeFakeElement());
    return els.get(sel);
  };
  let html = "";
  const root = {
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = String(v ?? "");
      els.clear();
    },
    querySelector(sel) {
      if (sel.startsWith("#")) {
        const id = sel.slice(1);
        if (html.includes(`id="${id}"`)) return getEl(sel);
        return null;
      }
      if (sel === "[data-modal-backdrop]" && html.includes("data-modal-backdrop")) {
        return getEl(sel);
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-join-os]") {
        return [...html.matchAll(/data-join-os="([^"]+)"/g)].map((m) =>
          getEl(`[data-join-os="${m[1]}"]`)
        ).map((el, i, _arr) => {
          const id = [...html.matchAll(/data-join-os="([^"]+)"/g)][i][1];
          el.setAttribute("data-join-os", id);
          return el;
        });
      }
      if (sel === "[data-add-tab]") {
        return [...html.matchAll(/data-add-tab="([^"]+)"/g)].map((m) => {
          const el = getEl(`[data-add-tab="${m[1]}"]`);
          el.setAttribute("data-add-tab", m[1]);
          return el;
        });
      }
      return [];
    },
    el: (sel) => getEl(sel),
  };
  return root;
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

test("签发与生命周期：仅机主可签发、只存 SHA-256 哈希、10 分钟过期、限流与拒绝控制/原型污染键", async (t) => {
  let nowMs = 1_700_000_000_000;
  const rt = await startHub(t, {
    joinCodeOptions: {
      now: () => nowMs,
      rateLimiter: createJoinRateLimiter({ exchangeIpMax: 4, windowMs: 60_000 }),
    },
  });

  // 未鉴权签发 -> 401
  assert.equal((await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", body: {} })).status, 401);

  // 正常签发（默认 TTL 10 分钟）
  const issuedRes = await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
    method: "POST",
    token: OWNER_TOKEN,
    body: {},
  });
  assert.equal(issuedRes.status, 201);
  const issued = issuedRes.json;
  assert.equal(issued.ok, true);
  assert.match(issued.code, /^ah_join_[A-Za-z0-9_-]+$/);
  assert.equal(issued.expires_at, nowMs + DEFAULT_JOIN_CODE_TTL_MS);
  assert.equal(issued.target_device_id, null);
  assert.ok(issued.command_sh.includes(`${rt.url}/install.sh`));
  assert.ok(issued.command_sh.includes(`--code "${issued.code}"`));
  assert.ok(issued.command_ps1.includes(`$env:AH_CODE="${issued.code}"`));
  assert.ok(issued.command_ps1.includes(`${rt.url}/install.ps1`));
  assert.ok(issued.ai_prompt.includes(issued.command_sh));

  // 非机主设备令牌禁止签发或查询状态
  const devRes = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued.code, client_nonce: "nonce_alpha_12345678", device_id: "mac-a" },
  });
  assert.equal(devRes.status, 200);
  const devToken = devRes.json.token;
  assert.equal((await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: devToken, body: {} })).status, 403);
  assert.equal((await rawJson(`${rt.url}/api/v1/devices/join-codes/${issued.code_id}`, { token: devToken })).status, 403);

  // 数据库 meta 中绝不存明文 code 或明文 device token
  const metaRows = rt.store.listMetaByPrefix(JOIN_CODE_META_PREFIX);
  assert.equal(metaRows.length, 1);
  assert.equal(metaRows[0].value.includes(issued.code), false, "meta 不得存明文 join code");
  assert.equal(metaRows[0].value.includes(devToken), false, "meta 不得存明文 device token");
  const parsedMeta = JSON.parse(metaRows[0].value);
  assert.equal(parsedMeta.code_hash, sha256Hex(issued.code));
  assert.ok(parsedMeta.encrypted_token?.ct, "重放窗内应仅存 AES-256-GCM 密文");

  // 拒绝 EXEC_CONTROL_KEYS 与原型污染键（注意 raw JSON 字符串保留 __proto__ 自有键）
  const badExec = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: "ah_join_x", client_nonce: "nonce_exec_12345678", command: "rm -rf /" },
  });
  assert.equal(badExec.status, 400);
  assert.equal(badExec.json.error, "exec_control_key_forbidden");

  const badProto = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: '{"code":"ah_join_x","client_nonce":"nonce_proto_12345678","__proto__":{"polluted":true}}',
  });
  assert.equal(badProto.status, 400);
  assert.equal(badProto.json.error, "exec_control_key_forbidden");

  // 超过 IP 限流阈值 -> 429 + Retry-After（前面已发 3 次请求：devRes / badExec / badProto）
  const fourth = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: "ah_join_miss", client_nonce: "nonce_lim_1234567890" },
  });
  assert.equal(fourth.status, 404);
  const limited = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: "ah_join_miss", client_nonce: "nonce_lim_1234567890" },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, "rate_limited");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);

  // 推进时间窗口测试过期 -> 状态 expired 且兑换 410
  nowMs += 61_000;
  const expIssued = (await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: OWNER_TOKEN, body: {} })).json;
  nowMs += DEFAULT_JOIN_CODE_TTL_MS + 1;
  const stRes = await rawJson(`${rt.url}/api/v1/devices/join-codes/${expIssued.code_id}`, { token: OWNER_TOKEN });
  assert.equal(stRes.status, 200);
  assert.equal(stRes.json.status, "expired");
  const exExpired = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: expIssued.code, client_nonce: "nonce_exp_1234567890" },
  });
  assert.equal(exExpired.status, 410);
  assert.equal(exExpired.json.error, "join_code_expired");

  // 旧路由与 /pair 均返回 404，旧设备创建/轮换接口返回 410
  for (const oldPath of ["/pair", "/pair/", "/api/v1/pair/start", "/api/v1/pair/exchange", "/api/v1/pair/lookup", "/api/v1/pair/confirm", "/api/v1/pair/reject"]) {
    const r = await rawJson(`${rt.url}${oldPath}`, {
      method: oldPath.startsWith("/api/") && !oldPath.endsWith("lookup") ? "POST" : "GET",
      token: OWNER_TOKEN,
      ...(oldPath.startsWith("/api/") && !oldPath.endsWith("lookup") ? { body: {} } : {}),
    });
    assert.equal(r.status, 404, `旧路径 ${oldPath} 应返回 404`);
  }
  assert.equal((await rawJson(`${rt.url}/api/v1/devices`, { method: "POST", token: OWNER_TOKEN, body: {} })).status, 410);
  assert.equal((await rawJson(`${rt.url}/api/v1/devices/mac-a/rotate-token`, { method: "POST", token: OWNER_TOKEN, body: {} })).status, 410);
});

test("1-RTT 幂等重试、首同步抹除重放密文、不同客户端 409 与重放窗过期清理", async (t) => {
  let nowMs = 1_700_000_000_000;
  const rt = await startHub(t, { joinCodeOptions: { now: () => nowMs } });
  const events = [];
  rt.broker.subscribe?.((ev) => events.push(ev));

  const issued = (await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: OWNER_TOKEN, body: {} })).json;
  const nonceA = "client_a_nonce_1234567890";
  const nonceB = "client_b_nonce_0987654321";

  const first = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued.code, client_nonce: nonceA, device_id: "mac-one", name: "One Mac" },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.reconnected, false);
  assert.equal(first.json.device_id, "mac-one");
  assert.ok(events.some((e) => e.type === "device.joined" && e.deviceId === "mac-one" && e.codeId === issued.code_id));

  // 相同 client_nonce 在重放窗内重试返回完全相同的令牌
  const retry = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued.code, client_nonce: nonceA, device_id: "mac-one", name: "One Mac" },
  });
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.json, first.json);

  // 不同 client_nonce 被拒 409
  const other = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued.code, client_nonce: nonceB, device_id: "mac-two" },
  });
  assert.equal(other.status, 409);
  assert.equal(other.json.error, "join_code_used");

  // 同步前状态为 exchanged
  const stEx = (await rawJson(`${rt.url}/api/v1/devices/join-codes/${issued.code_id}`, { token: OWNER_TOKEN })).json;
  assert.equal(stEx.status, "exchanged");
  assert.equal(stEx.device_id, "mac-one");
  assert.equal(stEx.device_name, "One Mac");

  // 首次 /sync 立即抹除 encrypted_token 并推进至 synced
  const gw = new GatewayClient(rt.url, { token: first.json.token });
  await gw.syncDevice("mac-one", [
    { key: "claude", name: "Claude Code", command: "claude -p {prompt}" },
    { key: "codex", name: "Codex", command: "codex exec {prompt}" },
  ]);
  const metaAfterSync = JSON.parse(rt.store.getMeta(`${JOIN_CODE_META_PREFIX}${issued.code_id}`));
  assert.equal(metaAfterSync.status, "synced");
  assert.equal("encrypted_token" in metaAfterSync, false, "同步后必须立即删除 encrypted_token");
  assert.ok(events.some((e) => e.type === "device.join_synced" && e.deviceId === "mac-one" && e.codeId === issued.code_id));

  const stSynced = (await rawJson(`${rt.url}/api/v1/devices/join-codes/${issued.code_id}`, { token: OWNER_TOKEN })).json;
  assert.equal(stSynced.status, "synced");
  assert.equal(stSynced.worker_count, 2);
  assert.deepEqual(stSynced.tool_names, ["Claude Code", "Codex"]);
  assert.deepEqual(stSynced.agent_ids, ["mac-one--claude", "mac-one--codex"]);

  // 同步后即便同一 client_nonce 也返回 409
  const afterSyncRetry = await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued.code, client_nonce: nonceA },
  });
  assert.equal(afterSyncRetry.status, 409);
  assert.equal(afterSyncRetry.json.error, "join_code_used");

  // 未同步但超过 120s 重放窗后，pruneExpired 立即抹除密文且重放返回 409
  const issued2 = (await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: OWNER_TOKEN, body: {} })).json;
  await rawJson(`${rt.url}/api/v1/join/exchange`, {
    method: "POST",
    body: { code: issued2.code, client_nonce: "nonce_win_1234567890", device_id: "mac-win" },
  });
  nowMs += 121_000;
  const pruned = rt.joinCodeService.pruneExpired(nowMs);
  assert.equal(pruned.scrubbedCount, 1);
  assert.equal("encrypted_token" in JSON.parse(rt.store.getMeta(`${JOIN_CODE_META_PREFIX}${issued2.code_id}`)), false);
  assert.equal(
    (await rawJson(`${rt.url}/api/v1/join/exchange`, {
      method: "POST",
      body: { code: issued2.code, client_nonce: "nonce_win_1234567890" },
    })).status,
    409
  );
});

test("重名自动后缀不覆盖旧设备，重连绑定 target_device_id 保留元数据并恢复启用", async (t) => {
  const rt = await startHub(t, { withDeviceDaemon: true, deviceId: "hub-host" });
  const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });

  // 对本机中台设备签发重连码 -> 400
  const hubErr = await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
    method: "POST",
    token: OWNER_TOKEN,
    body: { device_id: "hub-host" },
  });
  assert.equal(hubErr.status, 400);
  assert.equal(hubErr.json.error, "cannot_reconnect_hub_device");

  // 对不存在设备签发重连码 -> 404
  assert.equal(
    (await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
      method: "POST",
      token: OWNER_TOKEN,
      body: { device_id: "ghost-pc" },
    })).status,
    404
  );

  // 预置同名 agent，新设备应跳过 agent ID
  rt.store.createAgent({ id: "studio", name: "Studio Agent", role: "worker" });
  const j1 = await owner.post("/api/v1/devices/join-codes", {});
  const e1 = await owner.post("/api/v1/join/exchange", { code: j1.code, client_nonce: "n1_12345678901234", device_id: "studio", name: "Studio 1" });
  assert.equal(e1.device_id, "studio-2");

  // 再接入同名新设备 -> studio-3，且原 studio-2 令牌仍有效
  const j2 = await owner.post("/api/v1/devices/join-codes", {});
  const e2 = await owner.post("/api/v1/join/exchange", { code: j2.code, client_nonce: "n2_12345678901234", device_id: "studio", name: "Studio 2" });
  assert.equal(e2.device_id, "studio-3");
  assert.ok(rt.store.authenticateToken(e1.token), "原设备令牌不得被同名新设备覆盖");

  // 设置元数据并暂停，再执行绑定重连
  rt.store.updateDevice("studio-2", { name: "家里工作站", summary: "主开发机", note: "别动配置", enabled: false });
  const recon = await owner.post("/api/v1/devices/join-codes", { device_id: "studio-2" });
  assert.equal(recon.target_device_id, "studio-2");
  const reconEx = await owner.post("/api/v1/join/exchange", {
    code: recon.code,
    client_nonce: "n3_12345678901234",
    device_id: "ignored-id",
    name: "不应覆盖",
  });
  assert.equal(reconEx.device_id, "studio-2");
  assert.equal(reconEx.reconnected, true);
  assert.equal(rt.store.authenticateToken(e1.token), null, "旧令牌应立即失效");
  const devAfter = rt.store.getDevice("studio-2");
  assert.equal(devAfter.name, "家里工作站");
  assert.equal(devAfter.summary, "主开发机");
  assert.equal(devAfter.note, "别动配置");
  assert.equal(devAfter.enabled, true, "重连必须恢复 enabled=true");
});

test("统一 ~/.a2a-hub CLI：中台本机拒绝且不烧码、网络重试复用 nonce、原地重连保留自定义 workers.json、真实子进程", async (t) => {
  const rt = await startHub(t, { withDeviceDaemon: true, deviceId: "hub-self" });
  const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });

  // 1) 同中台配置目录运行 ah join：退出 0 且不烧码，也不改 hub.db
  const logs = [];
  const memIo = { log: (m) => logs.push(String(m)) };
  const codeForHub = await owner.post("/api/v1/devices/join-codes", {});
  let fetchCalled = 0;
  const sameHubRes = await runDeviceCodeJoin({
    configDir: rt.configDir,
    joinUrl: rt.url,
    code: codeForHub.code,
    skipSkill: true,
    fetchFn: async () => { fetchCalled += 1; throw new Error("should not call"); },
    io: memIo,
  });
  assert.equal(sameHubRes.alreadyLocalHub, true);
  assert.equal(fetchCalled, 0);
  assert.match(logs.join("\n"), /这台电脑已是当前中台（自带本机执行池），无需再次接入/);
  assert.equal((await owner.get(`/api/v1/devices/join-codes/${codeForHub.code_id}`)).status, "pending", "码未被误烧");

  // 2) 中台配置目录指向另一中台：报错拒绝且不烧码
  await assert.rejects(
    runDeviceCodeJoin({
      configDir: rt.configDir,
      joinUrl: "https://other-hub.example.com",
      code: codeForHub.code,
      skipSkill: true,
      fetchFn: async () => { fetchCalled += 1; throw new Error("should not call"); },
      io: silent,
    }),
    /检测到配置目录已是中台/
  );
  assert.equal(fetchCalled, 0);

  // 3) 网络瞬断与 503 自动使用同一 client_nonce 重试成功，且日志绝不泄露 code 或 token
  const devDir = mkTmp(t, "cli-dev");
  const seenNonces = [];
  let attempt = 0;
  const joinLogs = [];
  const firstJoin = await runDeviceCodeJoin({
    configDir: devDir,
    joinUrl: rt.url,
    code: codeForHub.code,
    deviceId: "retry-mac",
    name: "Retry Mac",
    skipSkill: true,
    retryDelayMs: 1,
    io: { log: (m) => joinLogs.push(String(m)) },
    fetchFn: async (url, init) => {
      attempt += 1;
      const body = JSON.parse(init.body);
      seenNonces.push(body.client_nonce);
      if (attempt === 1) throw new Error("ECONNRESET");
      if (attempt === 2) return new Response("bad gateway", { status: 503 });
      return globalThis.fetch(url, init);
    },
  });
  assert.equal(attempt, 3);
  assert.equal(new Set(seenNonces).size, 1, "重试必须携带完全相同的 client_nonce");
  assert.equal(firstJoin.deviceId, "retry-mac");
  const savedTok = loadAppEnv(devDir).AH_API_TOKEN;
  assert.ok(savedTok);
  assert.equal(joinLogs.join("\n").includes(codeForHub.code), false);
  assert.equal(joinLogs.join("\n").includes(savedTok), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(devDir, "app.env")).mode & 0o777, 0o600);
  }

  // 4) 原地重连保留自定义 workers.json 与 workspaceRoot
  const customWorker = {
    key: "my-script",
    name: "Custom Script",
    kind: "script",
    command: "echo hi",
    cwd: "/custom/dir",
    enabled: true,
  };
  saveWorkersJson(devDir, [customWorker]);
  saveConfigJson(devDir, { ...loadConfigJson(devDir), workspaceRoot: "/custom/ws" });

  const reconCode = await owner.post("/api/v1/devices/join-codes", { device_id: "retry-mac" });
  const reconJoin = await runDeviceCodeJoin({
    configDir: devDir,
    joinUrl: rt.url,
    code: reconCode.code,
    skipSkill: true,
    io: silent,
  });
  assert.equal(reconJoin.reconnected, true);
  assert.equal(loadConfigJson(devDir).workspaceRoot, "/custom/ws");
  const kept = loadWorkersJson(devDir).find((w) => w.key === "my-script");
  assert.deepEqual(kept, customWorker, "重连必须完整保留自定义 workers.json 条目");
  assert.notEqual(loadAppEnv(devDir).AH_API_TOKEN, savedTok);

  // 5) 真实 CLI 异步子进程运行 `ah join <url> --code <code> --no-daemon --skip-skill`（勿用 spawnSync 阻塞同进程 Hub）
  const subHome = mkTmp(t, "sub-home");
  const subCode = await owner.post("/api/v1/devices/join-codes", {});
  const proc = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [AH_BIN, "join", rt.url, "--code", subCode.code, "--device", "proc-mac", "--no-daemon", "--skip-skill"],
      {
        env: { ...process.env, HOME: subHome, USERPROFILE: subHome, AH_HOME: "" },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(proc.status, 0, `stderr=${proc.stderr}\nstdout=${proc.stdout}`);
  const unifiedDir = path.join(subHome, ".a2a-hub");
  assert.equal(fs.existsSync(path.join(unifiedDir, "config.json")), true, "应统一落盘至 ~/.a2a-hub");
  assert.equal(fs.existsSync(path.join(subHome, ".a2a-hub-paired")), false, "不应再创建 ~/.a2a-hub-paired");
  assert.equal(loadConfigJson(unifiedDir).deviceId, "proc-mac");

  // 验证 help 不再出现 --pair
  const helpOut = spawnSync(process.execPath, [AH_BIN, "--help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(helpOut, /--pair/);
  assert.match(helpOut, /--code/);
});

test("同源托管 GET /install.sh 与 /install.ps1、Cloud 子路径、install.sh --code 透传与导出清理", async (t) => {
  const cloudPublicUrl = "https://cloud.example.com/u/alice";
  const rt = await startHub(t, { appEnv: { AH_PUBLIC_URL: cloudPublicUrl } });

  // Exact whitelist
  for (const name of ["install.sh", "install.ps1"]) {
    const resp = await fetch(`${rt.url}/${name}`);
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(resp.headers.get("cache-control"), "no-store");
    assert.equal(resp.headers.get("x-content-type-options"), "nosniff");
    const body = Buffer.from(await resp.arrayBuffer());
    assert.deepEqual(body, fs.readFileSync(path.join(REPO_ROOT, name)));
  }

  // install.ps1 必须保持无 BOM UTF-8 且支持 $env:AH_CODE 与 -Code / --code
  const ps1Buf = fs.readFileSync(path.join(REPO_ROOT, "install.ps1"));
  assert.equal(ps1Buf[0] === 0xef && ps1Buf[1] === 0xbb && ps1Buf[2] === 0xbf, false, "install.ps1 不得带 UTF-8 BOM");
  const ps1Text = ps1Buf.toString("utf8");
  assert.match(ps1Text, /\$env:AH_CODE/);
  assert.match(ps1Text, /Remove-Item Env:AH_CODE/);
  assert.match(ps1Text, /--code\|-Code/);
  assert.match(ps1Text, /@?\("--code",\s*\$joinCode\)/);

  // 非白名单路径不放行（用原始 HTTP 路径防止 fetch 自行折叠 /.. 为 /）
  const rawGet = (rawPath) => new Promise((resolve, reject) => {
    const u = new URL(rt.url);
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
  for (const bad of ["/install.sh/", "/install.ps1/", "/install.sh%2f..", "/package.json"]) {
    const r = await rawGet(bad);
    assert.equal(r.status, 404, `${bad} 应返回 404，实际 ${r.status}`);
  }
  const dotDot = await rawGet("/install.sh/..");
  assert.doesNotMatch(dotDot.body, /AH_INSTALL_SKIP_FETCH/, "/install.sh/.. 不得返回脚本内容");
  assert.notEqual(dotDot.headers["content-type"], "text/plain; charset=utf-8");

  // Cloud 子路径 URL 命令生成
  const issued = (await rawJson(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: OWNER_TOKEN, body: {} })).json;
  assert.equal(issued.hub_url, cloudPublicUrl);
  assert.equal(
    issued.command_sh,
    `curl -fsSL "${cloudPublicUrl}/install.sh" | sh -s -- --join "${cloudPublicUrl}" --code "${issued.code}"`
  );
  assert.equal(
    issued.command_ps1,
    `$env:AH_JOIN="${cloudPublicUrl}"; $env:AH_CODE="${issued.code}"; irm "${cloudPublicUrl}/install.ps1" | iex`
  );

  // 验证 install.sh --join --code 透传（AH_INSTALL_SKIP_FETCH=1 + 桩 ah.mjs；POSIX 平台）
  if (process.platform !== "win32") {
    const fakeHome = mkTmp(t, "inst-home");
    const appDir = path.join(fakeHome, ".a2a-hub", "app");
    fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
    const argsFile = path.join(fakeHome, "captured-args.json");
    fs.writeFileSync(
      path.join(appDir, "bin", "ah.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`
    );
    const shRun = spawnSync(
      "sh",
      [path.join(REPO_ROOT, "install.sh"), "--join", rt.url, "--code", "ah_join_test_1234", "--no-service", "--skip-skill"],
      {
        env: { ...process.env, HOME: fakeHome, AH_HOME: path.join(fakeHome, ".a2a-hub"), AH_INSTALL_SKIP_FETCH: "1" },
        encoding: "utf8",
        timeout: 15_000,
      }
    );
    assert.equal(shRun.status, 0, `stderr=${shRun.stderr}`);
    const captured = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.equal(captured[0], "join");
    assert.equal(captured[1], rt.url);
    assert.ok(captured.includes("--code") && captured[captured.indexOf("--code") + 1] === "ah_join_test_1234");
    assert.equal(captured.includes("--service"), false);
  }

  // sanitizeExportDatabase 清除 join:code:* 条目
  const rawDb = path.join(rt.configDir, "hub.db");
  const cleanDb = path.join(mkTmp(t, "exp-clean"), "clean.db");
  const stats = sanitizeExportDatabase(rawDb, cleanDb, { cutoffAt: Date.now() });
  assert.ok(stats.cleared_join_codes >= 1, "导出清理应删除 join:code:*");
});

test("控制台 UI：一键接入弹窗（OS/AI 页签、两阶段状态、派单 CTA、零工具提示）、重连按钮与 SSE 分类", async () => {
  const prevCreate = api.createJoinCode;
  const prevStatus = api.getJoinCodeStatus;
  let statusResp = {
    ok: true,
    code_id: "jc_ui_test_12345",
    status: "pending",
    expires_at: Date.now() + 600_000,
    target_device_id: null,
    device_id: null,
    device_name: null,
    reconnected: false,
    worker_count: 0,
    tool_names: [],
    agent_ids: [],
  };
  let createPayload = null;
  api.createJoinCode = async (payload = {}) => {
    createPayload = payload;
    return {
      ok: true,
      code_id: "jc_ui_test_12345",
      code: "ah_join_ui_test_code",
      expires_at: Date.now() + 600_000,
      target_device_id: payload.device_id || null,
      hub_url: "https://hub.example.com",
      command_sh: 'curl -fsSL "https://hub.example.com/install.sh" | sh -s -- --join "https://hub.example.com" --code "ah_join_ui_test_code"',
      command_ps1: '$env:AH_JOIN="https://hub.example.com"; $env:AH_CODE="ah_join_ui_test_code"; irm "https://hub.example.com/install.ps1" | iex',
      ai_prompt: "AI_PROMPT_MARKER",
    };
  };
  api.getJoinCodeStatus = async () => statusResp;

  const prevState = webStore.state;
  const prevShow = webStore.showAddModal;
  const prevTarget = webStore.addModalTargetId;
  try {
    const root = makeModalRoot();
    resetAddModalState("device");
    setState({
      showAddModal: "device",
      addModalTargetId: "",
      state: { hub_url: "https://hub.example.com", devices: [], agents: [], tasks: [] },
    });
    renderAddModal(root, async () => {});
    await flushMicrotasks();

    assert.deepEqual(createPayload, {});
    assert.ok(root.innerHTML.includes("macOS / Linux"));
    assert.ok(root.innerHTML.includes("Windows"));
    assert.ok(root.innerHTML.includes("发给电脑上的 AI 助手"));
    assert.ok(root.innerHTML.includes("https://hub.example.com/install.sh"));
    assert.ok(root.innerHTML.includes('data-join-status="pending"'));
    assert.doesNotMatch(root.innerHTML, /--pair|\/pair|pair-version-check|inline-pair-box/);

    // 切换至 AI 助手页签
    const osBtns = root.querySelectorAll("[data-join-os]");
    osBtns.find((b) => b.getAttribute("data-join-os") === "assistant").trigger("click");
    assert.ok(root.innerHTML.includes("AI_PROMPT_MARKER"));

    // 推进至 exchanged（经 SSE 通知触发立即轮询）
    statusResp = { ...statusResp, status: "exchanged", device_id: "mac-ui", device_name: "UI Mac" };
    notifyJoinCodeEvent({ type: "device.joined", codeId: "jc_ui_test_12345", deviceId: "mac-ui" });
    await flushMicrotasks();
    assert.ok(root.innerHTML.includes('data-join-status="exchanged"'));
    assert.ok(root.innerHTML.includes("UI Mac"));

    // 推进至 synced（有工具 -> 显示「派一个任务试试」）
    statusResp = {
      ...statusResp,
      status: "synced",
      worker_count: 2,
      tool_names: ["Claude Code", "Codex"],
      agent_ids: ["mac-ui--claude", "mac-ui--codex"],
    };
    notifyJoinCodeEvent({ type: "device.join_synced", codeId: "jc_ui_test_12345", deviceId: "mac-ui" });
    await flushMicrotasks();
    assert.ok(root.innerHTML.includes('data-join-status="synced"'));
    assert.ok(root.innerHTML.includes("Claude Code、Codex"));
    assert.ok(root.innerHTML.includes("派一个任务试试"));

    // 点击「派一个任务试试」关闭弹窗并预选首个工具
    root.querySelector("#btn-join-dispatch-trial").trigger("click");
    assert.equal(webStore.showAddModal, null);
    assert.equal(webStore.showDispatchModal, true);
    assert.deepEqual(webStore.dispatchPreselect, ["mac-ui--claude"]);

    // 零工具场景
    statusResp = { ...statusResp, status: "synced", worker_count: 0, tool_names: [], agent_ids: [] };
    resetAddModalState("device");
    setState({ showAddModal: "device", showDispatchModal: false, dispatchPreselect: [] });
    renderAddModal(root, async () => {});
    await flushMicrotasks();
    notifyJoinCodeEvent({ type: "device.join_synced", codeId: "jc_ui_test_12345", deviceId: "mac-ui" });
    await flushMicrotasks();
    assert.ok(root.innerHTML.includes("暂未检测到常用 AI CLI"));
    assert.doesNotMatch(root.innerHTML, /派一个任务试试/);

    // 重连模式传入 { device_id }
    resetAddModalState("device", { reconnectDeviceId: "old-mac" });
    setState({
      showAddModal: "device",
      addModalTargetId: "old-mac",
      state: {
        hub_url: "https://hub.example.com",
        devices: [
          { id: "old-mac", name: "旧 Mac", is_local: false, online: false, enabled: false },
          { id: "this-hub", name: "本机中台", is_local: true, online: true, enabled: true },
        ],
        agents: [],
        tasks: [],
      },
    });
    renderAddModal(root, async () => {});
    await flushMicrotasks();
    assert.deepEqual(createPayload, { device_id: "old-mac" });
    assert.ok(root.innerHTML.includes("重新连接电脑"));
    cleanupAddModal();

    // agents.js 仅在非本机电脑卡片显示「重新连接」按钮（默认 all 筛选仅显示未暂停设备）
    setState({
      agentFilter: "all",
      state: {
        hub_url: "https://hub.example.com",
        devices: [
          { id: "old-mac", name: "旧 Mac", is_local: false, online: false, enabled: true },
          { id: "this-hub", name: "本机中台", is_local: true, online: true, enabled: true },
        ],
        agents: [],
        tasks: [],
      },
    });
    const agentsContainer = makeFakeElement();
    agentsContainer.querySelector = () => null;
    agentsContainer.querySelectorAll = () => [];
    renderAgentsView(agentsContainer, async () => {});
    assert.ok(agentsContainer.innerHTML.includes('data-dev-reconnect="old-mac"'));
    assert.equal(agentsContainer.innerHTML.includes('data-dev-reconnect="this-hub"'), false);

    // 暂停筛选项下同样显示「重新连接」按钮
    setState({
      agentFilter: "paused",
      state: {
        hub_url: "https://hub.example.com",
        devices: [
          { id: "old-mac", name: "旧 Mac", is_local: false, online: false, enabled: false },
          { id: "this-hub", name: "本机中台", is_local: true, online: true, enabled: true },
        ],
        agents: [],
        tasks: [],
      },
    });
    renderAgentsView(agentsContainer, async () => {});
    assert.ok(agentsContainer.innerHTML.includes('data-dev-reconnect="old-mac"'));
    setState({ agentFilter: "all" });

    // device-drawer.js 仅在非本机设备详情显示「重新连接」按钮
    const drawerRoot = makeFakeElement();
    drawerRoot.querySelector = () => null;
    drawerRoot.querySelectorAll = () => [];
    setState({ selectedDeviceId: "old-mac" });
    renderDeviceDrawer(drawerRoot, async () => {});
    assert.ok(drawerRoot.innerHTML.includes('id="device-reconnect-btn"'));
    setState({ selectedDeviceId: "this-hub" });
    renderDeviceDrawer(drawerRoot, async () => {});
    assert.equal(drawerRoot.innerHTML.includes('id="device-reconnect-btn"'), false);

    // SSE 分类包含 joinCodeUpdates
    const ssePlan = classifySseRefresh({
      events: [
        { type: "device.joined", codeId: "jc_1", deviceId: "mac-1" },
        { type: "device.join_synced", codeId: "jc_1", deviceId: "mac-1" },
      ],
      activeTab: "home",
    });
    assert.equal(ssePlan.joinCodeUpdates?.length, 2);
    assert.equal(ssePlan.shouldRefreshState, true);

    // 首屏入口懒加载守门：app.js / home.js 不得静态导入 add-modal 或已删 pair 模块
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, "src/web/app.js"), "utf8");
    const homeSrc = fs.readFileSync(path.join(REPO_ROOT, "src/web/views/home.js"), "utf8");
    assert.doesNotMatch(appSrc, /^import .*add-modal/m);
    assert.doesNotMatch(appSrc, /device-pair/);
    assert.doesNotMatch(homeSrc, /^import .*add-modal/m);
    assert.doesNotMatch(homeSrc, /device-pair/);
  } finally {
    cleanupAddModal();
    api.createJoinCode = prevCreate;
    api.getJoinCodeStatus = prevStatus;
    setState({
      state: prevState,
      showAddModal: prevShow,
      addModalTargetId: prevTarget,
      selectedDeviceId: null,
      showDispatchModal: false,
      dispatchPreselect: [],
    });
    resetAddModalState("agent");
  }
});

test("控制台 UI 回归：从「接入助手 / 电脑」切换至「接入电脑」不卡在生成中，且支持双向切页与 SSE/失败渲染", async (t) => {
  const prevCreate = api.createJoinCode;
  const prevStatus = api.getJoinCodeStatus;
  const prevState = webStore.state;
  const prevShow = webStore.showAddModal;
  const prevTarget = webStore.addModalTargetId;

  let seq = 0;
  let shouldFail = false;
  let pollCalls = 0;
  let statusResp = {
    ok: true,
    code_id: "jc_tab_switch_1",
    status: "pending",
    expires_at: Date.now() + 600_000,
    device_id: null,
    device_name: null,
    reconnected: false,
    worker_count: 0,
    tool_names: [],
    agent_ids: [],
  };
  api.createJoinCode = async () => {
    if (shouldFail) throw new Error("模拟生成失败");
    seq += 1;
    const codeId = `jc_tab_switch_${seq}`;
    statusResp = { ...statusResp, code_id: codeId, status: "pending" };
    return {
      ok: true,
      code_id: codeId,
      code: `ah_join_tab_${seq}`,
      expires_at: Date.now() + 600_000,
      ttl_ms: 600_000,
      hub_url: "https://hub.example.com",
      command_sh: `curl -fsSL "https://hub.example.com/install.sh" | sh -s -- --join "https://hub.example.com" --code "ah_join_tab_${seq}"`,
      command_ps1: `$env:AH_JOIN="https://hub.example.com"; $env:AH_CODE="ah_join_tab_${seq}"; irm "https://hub.example.com/install.ps1" | iex`,
      ai_prompt: `AI_TAB_${seq}`,
    };
  };
  api.getJoinCodeStatus = async () => {
    pollCalls += 1;
    return statusResp;
  };

  t.after(() => {
    cleanupAddModal();
    api.createJoinCode = prevCreate;
    api.getJoinCodeStatus = prevStatus;
    setState({
      state: prevState,
      showAddModal: prevShow,
      addModalTargetId: prevTarget,
    });
    resetAddModalState("agent");
  });

  // 1) 从顶栏「接入助手 / 电脑」打开（showAddModal === "agent"）再点击「接入电脑」标签
  const root = makeModalRoot();
  resetAddModalState("agent");
  setState({
    showAddModal: "agent",
    addModalTargetId: "",
    state: { hub_url: "https://hub.example.com", devices: [], agents: [], tasks: [] },
  });
  renderAddModal(root, async () => {});
  assert.ok(root.innerHTML.includes('id="form-create-agent"'), "初始应停留在独立 Agent 表单");

  const deviceTabBtn = root.querySelectorAll("[data-add-tab]").find((b) => b.getAttribute("data-add-tab") === "device");
  assert.ok(deviceTabBtn, "应渲染接入电脑标签按钮");
  deviceTabBtn.trigger("click");
  await flushMicrotasks();

  assert.ok(root.innerHTML.includes('data-join-phase="ready"'), "切换至接入电脑后不得卡在生成中");
  assert.ok(root.innerHTML.includes("ah_join_tab_1"), "应展示生成的一次性接入命令");

  // SSE 通知在 showAddModal === "agent" && modalTab === "device" 时也应生效
  statusResp = {
    ...statusResp,
    status: "synced",
    device_id: "mac-tab",
    device_name: "Tab Mac",
    worker_count: 1,
    tool_names: ["Codex"],
    agent_ids: ["mac-tab--codex"],
  };
  notifyJoinCodeEvent({ type: "device.join_synced", codeId: "jc_tab_switch_1", deviceId: "mac-tab" });
  await flushMicrotasks();
  assert.ok(pollCalls >= 1, "SSE 应触发状态查询");
  assert.ok(root.innerHTML.includes('data-join-status="synced"'), "应更新为已上线状态");
  assert.ok(root.innerHTML.includes("Tab Mac"));

  // 2) 生成失败时同样必须离开 loading 并展示错误横幅
  shouldFail = true;
  root.querySelectorAll("[data-add-tab]").find((b) => b.getAttribute("data-add-tab") === "agent").trigger("click");
  assert.ok(root.innerHTML.includes('id="form-create-agent"'));
  root.querySelectorAll("[data-add-tab]").find((b) => b.getAttribute("data-add-tab") === "device").trigger("click");
  await flushMicrotasks();
  assert.ok(root.innerHTML.includes('data-join-phase="error"'), "接口失败时应展示错误态而非卡在生成中");
  assert.ok(root.innerHTML.includes("模拟生成失败"));

  // 3) 直接以 showAddModal === "device" 打开后，点击「接入独立 Agent」不应被弹回「接入电脑」
  shouldFail = false;
  cleanupAddModal();
  resetAddModalState("device");
  setState({ showAddModal: "device", addModalTargetId: "" });
  renderAddModal(root, async () => {});
  await flushMicrotasks();
  assert.ok(root.innerHTML.includes('data-join-phase="ready"'));

  const agentTabBtn = root.querySelectorAll("[data-add-tab]").find((b) => b.getAttribute("data-add-tab") === "agent");
  assert.ok(agentTabBtn, "应渲染接入独立 Agent 标签按钮");
  agentTabBtn.trigger("click");
  assert.ok(root.innerHTML.includes('id="form-create-agent"'), "应切回独立 Agent 表单而不是弹回接入电脑");
  assert.equal(root.innerHTML.includes('data-device-join-panel="1"'), false);

  // 再切回「接入电脑」应正常生成新命令
  const seqBeforeReopen = seq;
  root.querySelectorAll("[data-add-tab]").find((b) => b.getAttribute("data-add-tab") === "device").trigger("click");
  await flushMicrotasks();
  assert.equal(seq, seqBeforeReopen + 1);
  assert.ok(root.innerHTML.includes('data-join-phase="ready"'));
});

test("Cookie 鉴权 POST /api/v1/devices/join-codes：同源直连与无 X-Forwarded-Proto 的 HTTPS 反代均正常返回 201", async (t) => {
  const rt = await startHub(t);
  const loginRes = await fetch(`${rt.url}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: OWNER_TOKEN }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";")[0];
  assert.ok(cookiePair.startsWith("ah_session="));

  const directRes = await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
    method: "POST",
    headers: {
      Cookie: cookiePair,
      Origin: rt.url,
      "Sec-Fetch-Site": "same-origin",
    },
    body: {},
  });
  assert.equal(directRes.status, 201);
  assert.ok(directRes.json?.code_id);

  // 模拟反代终止 TLS 但漏传 X-Forwarded-Proto（Origin 为 https://<Host>，Sec-Fetch-Site 为 same-origin）
  const hostHeader = new URL(rt.url).host;
  const proxyRes = await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
    method: "POST",
    headers: {
      Cookie: cookiePair,
      Origin: `https://${hostHeader}`,
      "Sec-Fetch-Site": "same-origin",
    },
    body: {},
  });
  assert.equal(proxyRes.status, 201);
  assert.ok(proxyRes.json?.code_id);

  // 同站不同端口仍必须 403 拦截
  const crossPortRes = await rawJson(`${rt.url}/api/v1/devices/join-codes`, {
    method: "POST",
    headers: {
      Cookie: cookiePair,
      Origin: "http://127.0.0.1:1",
      "Sec-Fetch-Site": "same-site",
    },
    body: {},
  });
  assert.equal(crossPortRes.status, 403);
});
