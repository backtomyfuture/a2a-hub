// PR #308 第二组回归测试：
// - P1-3: verify_only / replay_guard / startTaskHeartbeat 统一权威 server_now + 单调时钟契约，覆盖 ±180s 时钟偏差与真实过期/迟到/不完整拦截
// - P2-5: 多授权目录选择与编辑保存、一目录自动解析不跨机强套、无目录/不可表达组合拆步引导、收尾汇总工作区校验与 MCP/Web/REST 实际派单一致性

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { computeAuthoritativeLeaseRemainingMs, startTaskHeartbeat } from "../src/client/task-runner.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { shellQuote } from "../src/core/receipt.mjs";
import { hashToken } from "../src/store/db.mjs";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import {
  buildHubSchedulePayload,
  createHubFormDraft,
  locateHubFormError,
  renderHubStepsEditor,
  renderHubSummarizeSection,
  renderHubWhoSection,
} from "../src/web/components/schedule-form.js";
import { renderScheduleModal, resetScheduleModalState } from "../src/web/components/schedule-modal.js";
import { bindTaskActionEvents } from "../src/web/components/task-action-events.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import {
  renderWorkspaceFieldContent,
  resolveWorkspaceFieldPolicy,
  validateWorkspacePolicyValue,
} from "../src/web/components/workspace-picker.js";
import { setLocale, translateErrorMessage } from "../src/web/i18n.js";
import { setState } from "../src/web/state.js";
import { buildThreadViewModel } from "../src/web/thread-view-model.js";
import {
  extractSchedulePrefillFromThread,
  renderThreadsView,
  resetThreadsViewState,
} from "../src/web/views/threads.js";

const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const LIMIT = { timeout: 30_000 };

function makeTempDir(prefix = "ah-pr308-dispatch-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function createIsolatedEnv(dir) {
  const homeDir = path.join(dir, "home");
  const ahHome = path.join(dir, "ah-home");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ahHome, { recursive: true });
  return {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    AH_HOME: ahHome,
    AH_NOTIFY_ON: "off",
    AH_FEISHU_APP_ID: "",
    AH_FEISHU_APP_SECRET: "",
    AH_FEISHU_USER_ID: "",
    AH_BARK_KEY: "",
    AH_TG_BOT_TOKEN: "",
    AH_TG_CHAT_ID: "",
  };
}

function httpJson(url, { method = "GET", headers = {}, body = undefined } = {}) {
  const target = new URL(url);
  const rawBody = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: {
          ...(rawBody ? { "Content-Type": "application/json", "Content-Length": rawBody.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on("error", reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

async function setupIsolatedHub(t) {
  const tmpDir = makeTempDir();
  const prevHome = process.env.HOME;
  const prevAhHome = process.env.AH_HOME;
  const env = createIsolatedEnv(tmpDir);
  process.env.HOME = env.HOME;
  process.env.AH_HOME = env.AH_HOME;
  const hubDir = path.join(tmpDir, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const ownerToken = "tok-owner-pr308";
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { ...env, AH_API_TOKEN: ownerToken },
    logger: SILENT_LOGGER,
  });
  t.after(async () => {
    await rt.stop().catch(() => {});
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAhHome === undefined) delete process.env.AH_HOME;
    else process.env.AH_HOME = prevAhHome;
    rmDir(tmpDir);
  });

  const ownerAuth = { Authorization: `Bearer ${ownerToken}` };

  // 通过 store 签发设备与 Worker，方便精确测试双机异构目录与双路径心跳。
  const registerDevice = (id, name, workers = []) => {
    const { token } = rt.store.upsertDevice({ id, name, issueToken: true });
    rt.store.syncDeviceWorkers(id, workers, { platform: "darwin", os_info: "macOS", max_concurrent: 4 });
    return { id, token, client: new GatewayClient(rt.url, { token, logger: SILENT_LOGGER }) };
  };

  const registerCloudAgent = (id, name, { role = "worker", platform = "custom" } = {}) => {
    rt.store.createAgent({
      id,
      name,
      kind: "cloud",
      role,
      platform,
      enabled: true,
    });
    return rt.store.getAgent(id);
  };

  const apiCall = async (reqPath, method = "GET", body = undefined) => {
    const res = await httpJson(`${rt.url}${reqPath}`, {
      method,
      headers: ownerAuth,
      body,
    });
    return res;
  };

  return {
    tmpDir,
    hubDir,
    env,
    rt,
    registerDevice,
    registerCloudAgent,
    apiCall,
  };
}

function makeFakeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    innerHTML: "",
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    required: false,
    open: false,
    style: {},
    classList: {
      add: (...cs) => cs.forEach((c) => c && classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent: async (ev) => {
      const fns = [...(listeners.get(ev.type) || [])];
      for (const fn of fns) {
        await fn(ev);
      }
    },
    focus() {},
    remove() {},
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
}

function makeDispatchFormHarness({ fields = {}, checkedTargets = [], elements = {} } = {}) {
  const root = makeFakeElement("div");
  const form = makeFakeElement("form");
  const submitBtn = makeFakeElement("button");
  submitBtn.textContent = "立即发送";
  const allElements = {
    "#dispatch-form": form,
    "#dispatch-submit-btn": submitBtn,
    ...elements,
  };
  root.querySelector = (sel) => allElements[sel] || null;
  root.querySelectorAll = (sel) => {
    if (sel === 'input[name="targets"]:checked') {
      return checkedTargets.map((v) => ({ value: v, checked: true }));
    }
    return [];
  };
  const origFormData = globalThis.FormData;
  const triggerSubmit = async () => {
    globalThis.FormData = class MockFormData {
      get(k) {
        const v = fields[k];
        if (Array.isArray(v)) return v[0] ?? null;
        return v === undefined ? null : v;
      }
      getAll(k) {
        const v = fields[k];
        if (Array.isArray(v)) return v;
        return v === undefined || v === null ? [] : [v];
      }
    };
    try {
      await form.dispatchEvent({ type: "submit", target: form, currentTarget: form, preventDefault() {} });
    } finally {
      globalThis.FormData = origFormData;
    }
  };
  return { root, form, submitBtn, triggerSubmit };
}

function makeMockFetch(handler) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    const u = new URL(String(url), "http://localhost");
    const out = await handler({ method, path: u.pathname, query: u.search, body, headers: init.headers || {} });
    const status = out?.status ?? 200;
    const payload = out?.body ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
      headers: new Map([["content-type", "application/json"]]),
    };
  };
  return () => {
    globalThis.fetch = orig;
  };
}

function withMockedClock({ dateNowOffsetMs = 0, perfNowSteps = null, perfNow = null } = {}, fn) {
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  let idx = 0;
  Date.now = () => origDateNow() + dateNowOffsetMs;
  if (perfNow) {
    performance.now = perfNow;
  } else if (Array.isArray(perfNowSteps)) {
    performance.now = () => {
      const val = perfNowSteps[Math.min(idx, perfNowSteps.length - 1)];
      idx += 1;
      return val;
    };
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Date.now = origDateNow;
      performance.now = origPerfNow;
    });
}

function makeGrantWorker(key, workspaces = [], { grantUnavailable = false } = {}) {
  return {
    key,
    name: key,
    platform: "codex",
    workspaces,
    metadata: {
      grant_controlled: true,
      workspace_required: true,
      grant_mode: "restricted",
      grant_access_level: "workspace-write",
      ...(grantUnavailable ? { grant_unavailable: true } : {}),
    },
  };
}

function assertNoHan(str, label) {
  assert.equal(/[\u4e00-\u9fff]/.test(String(str || "")), false, `${label} 不得包含中文字符: ${str}`);
}

// =============================================================================
// P1-3: 跨机时钟偏差与权威时钟核验（HTTP + 同进程 + 边界条件）
// =============================================================================

test("P1-3: verify_only HTTP 与同进程双路径均返回同刻权威时钟，且设备正负 ±180s 时钟偏差下正常放行、不续租不改进度", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  const dev = ctx.registerDevice("mac-skew", "Skew Mac", [
    { key: "alpha", name: "Alpha", platform: "codex", metadata: { steer_mode: "restart" } },
  ]);
  const agentId = "mac-skew--alpha";
  const created = ctx.rt.taskService.dispatchTasks({
    fromNode: "owner",
    to: [agentId],
    title: "clock skew test",
    inputText: "hello",
  }).tasks[0];
  const claimed = (await dev.client.claimTask(created.id, { leaseSec: 60 })).task;

  const hbProgressRes = await dev.client.heartbeat(created.id, {
    claimToken: claimed.claim_token,
    leaseSec: 45,
    progress: { stage: "running", detail: "step-1" },
  });
  const leaseBefore = hbProgressRes.task.lease_until;
  const steerRes = ctx.rt.taskService.steerTask(created.id, { fromNode: "owner", text: "keep-steer" });
  const steerId = steerRes.steer.steer_id;

  // 1) 真实 HTTP verify_only 响应契约（单一权威字段 server_now）
  const httpVerify = await dev.client.heartbeat(created.id, {
    claimToken: claimed.claim_token,
    leaseSec: 300,
    verifyOnly: true,
    noRetry: true,
  });
  assert.equal(httpVerify.ok, true);
  assert.equal(httpVerify.verify_only, true);
  assert.equal(typeof httpVerify.server_now, "number");
  assert.equal(httpVerify.lease_remaining_ms, undefined, "不得返回冗余 lease_remaining_ms");
  assert.ok(httpVerify.task.lease_until > httpVerify.server_now);
  assert.equal(httpVerify.task.lease_until, leaseBefore, "HTTP verify_only 不得延长租约");

  // 2) 真实同进程 verify_only 与普通心跳响应契约
  assert.equal(typeof hbProgressRes.server_now, "number", "普通心跳也应返回同刻 server_now");
  const localClient = createInProcessDeviceClient({
    store: ctx.rt.store,
    taskService: ctx.rt.taskService,
    broker: ctx.rt.broker,
    deviceId: dev.id,
  });
  const localVerify = await localClient.heartbeat(created.id, {
    claimToken: claimed.claim_token,
    leaseSec: 300,
    verifyOnly: true,
  });
  assert.equal(localVerify.ok, true);
  assert.equal(localVerify.verify_only, true);
  assert.equal(typeof localVerify.server_now, "number");
  assert.equal(localVerify.lease_remaining_ms, undefined, "同进程不得返回冗余 lease_remaining_ms");
  assert.ok(localVerify.task.lease_until > localVerify.server_now);
  assert.equal(localVerify.task.lease_until, leaseBefore, "同进程 verify_only 不得延长租约");

  const storedAfter = ctx.rt.store.getTask(created.id);
  assert.equal(storedAfter.lease_until, leaseBefore);
  assert.equal(storedAfter.progress?.stage, "running");
  assert.equal(storedAfter.progress?.detail, "step-1");
  assert.equal((storedAfter.progress?.pending_steers || []).some((s) => s.steer_id === steerId), true);

  // 3) 设备时钟快 180s（+180_000）与慢 180s（-180_000），HTTP 与同进程两条路径均必须放行
  //    真实 Hub 在本进程内运行，通过包装 client.heartbeat 在服务端执行期间恢复真实时钟，忠实模拟两台物理机时钟偏差。
  const origNow = Date.now;
  const makeSkewedClient = (inner) => ({
    ...inner,
    heartbeat: async (...args) => {
      const saved = Date.now;
      Date.now = origNow;
      try {
        return await inner.heartbeat(...args);
      } finally {
        Date.now = saved;
      }
    },
  });
  for (const [label, client] of [["HTTP", dev.client], ["in-process", localClient]]) {
    for (const offsetMs of [180_000, -180_000]) {
      await withMockedClock({ dateNowOffsetMs: offsetMs }, async () => {
        const daemon = {
          isGrantControlled: false,
          client: makeSkewedClient(client),
          prelaunchVerifyTimeoutMs: 5000,
          logger: SILENT_LOGGER,
        };
        const res = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, claimed, {
          claimToken: claimed.claim_token,
        });
        assert.equal(res.ok, true, `${label} 路径在设备时钟偏差 ${offsetMs}ms 时应放行，实际: ${JSON.stringify(res)}`);
      });
    }
  }
});

test("P1-3: 严格拦截迟到响应、真实过期、取消、旧认领与不完整/不一致响应", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  const dev = ctx.registerDevice("mac-strict", "Strict Mac", [{ key: "alpha", name: "Alpha", platform: "codex" }]);
  const agentId = "mac-strict--alpha";
  const localClient = createInProcessDeviceClient({
    store: ctx.rt.store,
    taskService: ctx.rt.taskService,
    broker: ctx.rt.broker,
    deviceId: dev.id,
  });

  // 1) 单调时钟扣除请求耗时：服务端权威剩余 50ms，耗时 80ms -> 必拒 verify_lease_invalid；
  //    同时把设备壁钟调慢 180s 也绝不能放行迟到响应！
  const serverNow = Date.now();
  await withMockedClock({ dateNowOffsetMs: -180_000, perfNowSteps: [1000, 1080] }, async () => {
    const daemon = {
      isGrantControlled: false,
      logger: SILENT_LOGGER,
      prelaunchVerifyTimeoutMs: 5000,
      client: {
        heartbeat: async () => ({
          ok: true,
          verify_only: true,
          server_now: serverNow,
          task: { id: "t-late", state: "working", lease_until: serverNow + 50 },
        }),
      },
    };
    const out = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, { id: "t-late" }, { claimToken: "c1" });
    assert.equal(out.ok, false);
    assert.equal(out.reason, "verify_lease_invalid");
  });

  // 2) 单一权威时间契约：仅认 server_now + task.lease_until，缺 server_now 或非法/过期/未确认全部 fail-closed
  const cases = [
    [
      "valid_server_now",
      { ok: true, verify_only: true, server_now: serverNow, task: { id: "t-1", state: "working", lease_until: serverNow + 1000 } },
      [100, 150],
      true,
      undefined,
    ],
    [
      "reject_legacy_lease_remaining_without_server_now",
      { ok: true, verify_only: true, lease_remaining_ms: 60_000, task: { id: "t-1", state: "working", lease_until: serverNow + 60_000 } },
      [100, 150],
      false,
      "verify_lease_invalid",
    ],
    [
      "expired_on_server_clock",
      { ok: true, verify_only: true, server_now: serverNow, task: { id: "t-1", state: "working", lease_until: serverNow } },
      [100, 110],
      false,
      "verify_lease_invalid",
    ],
    [
      "missing_server_now",
      { ok: true, verify_only: true, task: { id: "t-1", state: "working", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "verify_lease_invalid",
    ],
    [
      "null_server_now",
      { ok: true, verify_only: true, server_now: null, task: { id: "t-1", state: "working", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "verify_lease_invalid",
    ],
    [
      "string_server_now",
      { ok: true, verify_only: true, server_now: String(serverNow), task: { id: "t-1", state: "working", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "verify_lease_invalid",
    ],
    [
      "missing_lease_until",
      { ok: true, verify_only: true, server_now: serverNow, task: { id: "t-1", state: "working", lease_until: null } },
      [100, 110],
      false,
      "verify_lease_invalid",
    ],
    [
      "missing_verify_only_flag",
      { ok: true, server_now: serverNow, task: { id: "t-1", state: "working", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "upgrade_required",
    ],
    [
      "wrong_task_id",
      { ok: true, verify_only: true, server_now: serverNow, task: { id: "other", state: "working", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "verify_task_mismatch",
    ],
    [
      "canceled_state",
      { ok: true, verify_only: true, server_now: serverNow, task: { id: "t-1", state: "canceled", lease_until: serverNow + 60_000 } },
      [100, 110],
      false,
      "verify_task_not_working",
    ],
  ];
  for (const [name, reply, steps, expectOk, expectReason] of cases) {
    await withMockedClock({ dateNowOffsetMs: 180_000, perfNowSteps: steps }, async () => {
      const daemon = {
        isGrantControlled: false,
        logger: SILENT_LOGGER,
        prelaunchVerifyTimeoutMs: 5000,
        client: { heartbeat: async () => reply },
      };
      const out = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, { id: "t-1" }, { claimToken: "c1" });
      assert.equal(out.ok, expectOk, `${name}: expected ok=${expectOk}, got ${JSON.stringify(out)}`);
      if (expectReason) assert.equal(out.reason, expectReason, `${name}: expected reason=${expectReason}, got ${JSON.stringify(out)}`);
    });
  }

  // 3) Hub 真实过期（即使设备时钟慢 180s）必须在 HTTP 和同进程两条路径都被 409 lease_expired 阻止
  const tExp = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "expired task" }).tasks[0];
  const claimedExp = (await dev.client.claimTask(tExp.id, { leaseSec: 60 })).task;
  // 同进程测试中 global Date.now() 被整体偏移 -180s，故把 DB lease_until 设在 -200s 以保证 Hub 端确实判定已过期。
  ctx.rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 200_000, tExp.id);
  for (const [label, client] of [["HTTP", dev.client], ["in-process", localClient]]) {
    await withMockedClock({ dateNowOffsetMs: -180_000 }, async () => {
      const daemon = { isGrantControlled: false, logger: SILENT_LOGGER, prelaunchVerifyTimeoutMs: 5000, client };
      const out = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(daemon, claimedExp, {
        claimToken: claimedExp.claim_token,
      });
      assert.equal(out.ok, false, `${label} 真实过期必须拒跑`);
      assert.equal(out.reason, "lease_expired");
    });
  }

  // 4) Hub 真实取消与旧认领令牌（stale_claim）必须阻止
  const tCancel = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "cancel me" }).tasks[0];
  const claimedCancel = (await dev.client.claimTask(tCancel.id, { leaseSec: 60 })).task;
  ctx.rt.taskService.cancel(tCancel.id, { fromNode: "owner", reason: "stop" });
  const outCancel = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(
    { isGrantControlled: false, logger: SILENT_LOGGER, prelaunchVerifyTimeoutMs: 5000, client: dev.client },
    claimedCancel,
    { claimToken: claimedCancel.claim_token }
  );
  assert.equal(outCancel.ok, false);
  assert.equal(outCancel.reason, "invalid_state");

  const tStale = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "stale claim" }).tasks[0];
  const claimedStale = (await dev.client.claimTask(tStale.id, { leaseSec: 60 })).task;
  const outStale = await DeviceDaemon.prototype._verifyTaskActiveBeforeLaunch.call(
    { isGrantControlled: false, logger: SILENT_LOGGER, prelaunchVerifyTimeoutMs: 5000, client: dev.client },
    claimedStale,
    { claimToken: "wrong-claim-token" }
  );
  assert.equal(outStale.ok, false);
  assert.equal(outStale.reason, "stale_claim");
});

test("P1-3: DeviceDaemon.executeTask 在设备时钟快 180s 时正常执行合法任务并零启动已过期任务", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  const devDir = makeTempDir("ah-pr308-dev-");
  const wsDir = path.join(devDir, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  t.after(() => rmDir(devDir));

  const workersList = [
    { key: "alpha", name: "Alpha", platform: "cli", command: "echo ok", workspace_root: wsDir, enabled: true },
  ];
  saveWorkersJson(devDir, workersList);
  const dev = ctx.registerDevice("mac-exec", "Exec Mac", workersList);
  const agentId = "mac-exec--alpha";
  const calls = [];
  const origNowExec = Date.now;
  const skewedExecClient = Object.create(dev.client);
  skewedExecClient.heartbeat = async (...args) => {
    const saved = Date.now;
    Date.now = origNowExec;
    try {
      return await dev.client.heartbeat(...args);
    } finally {
      Date.now = saved;
    }
  };
  const daemon = new DeviceDaemon({
    configDir: devDir,
    hubUrl: ctx.rt.url,
    deviceId: dev.id,
    token: dev.token,
    client: skewedExecClient,
    runner: async () => {
      calls.push("run");
      return { code: 0, stdout: JSON.stringify({ result: "DONE_WITH_SKEW" }), stderr: "" };
    },
    logger: SILENT_LOGGER,
    manageLocalRetention: false,
    prelaunchVerifyTimeoutMs: 3000,
    heartbeatIntervalMs: 1000,
  });

  await daemon.syncNow();

  // 合法任务在设备时钟 +180s 时正常完成
  const tOk = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "run ok" }).tasks[0];
  const claimedOk = (await dev.client.claimTask(tOk.id, { leaseSec: 60 })).task;
  await withMockedClock({ dateNowOffsetMs: 180_000 }, () => daemon.executeTask(claimedOk));
  assert.equal(calls.length, 1);
  assert.equal(ctx.rt.store.getTask(tOk.id).state, "completed");

  // 真实过期任务即使设备时钟慢 180s 也零启动（设 -200s 保证 Hub 时钟在同进程 mock 下也已过期）
  const tExp = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "run expired" }).tasks[0];
  const claimedExp = (await dev.client.claimTask(tExp.id, { leaseSec: 60 })).task;
  ctx.rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 200_000, tExp.id);
  await withMockedClock({ dateNowOffsetMs: -180_000 }, () => daemon.executeTask(claimedExp));
  assert.equal(calls.length, 1, "真实过期任务绝不得启动");
});

// =============================================================================
// P2-5: 多授权目录策略、多步协作、定时表单、summarize_by 与实际派单一致性
// =============================================================================

test("P1-3: 受保护任务 (replayGuardArm) 在 ±180s 时钟偏差下正常启动完成，真实过期/缺 server_now/迟到响应零启动", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  const devDir = makeTempDir("ah-pr308-rg-");
  const counterFile = path.join(devDir, "claude-calls.log");
  const binDir = path.join(devDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  t.after(() => rmDir(devDir));

  const fakeClaude = path.join(binDir, process.platform === "win32" ? "claude.cjs" : "claude");
  const fakeScript = [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { process.stdout.write("2.1.358 (Claude Code)\\n"); process.exit(0); }',
    'process.stdin.resume();',
    'process.stdin.on("end", () => {',
    `  fs.appendFileSync(${JSON.stringify(counterFile)}, "run\\n");`,
    '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_rg_1" }) + "\\n");',
    '  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_rg_1", result: "RG_OK" }) + "\\n");',
    '});',
  ].join("\n");
  let binExec = fakeClaude;
  if (process.platform === "win32") {
    fs.writeFileSync(fakeClaude, fakeScript, "utf8");
    binExec = path.join(binDir, "claude.cmd");
    fs.writeFileSync(binExec, `@echo off\r\n"${process.execPath}" "${fakeClaude}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(fakeClaude, `#!/usr/bin/env node\n${fakeScript}\n`, { mode: 0o755 });
  }

  const readCalls = () => {
    try {
      const txt = fs.readFileSync(counterFile, "utf8").trim();
      return txt ? txt.split(/\r?\n/).filter(Boolean).length : 0;
    } catch {
      return 0;
    }
  };

  const workerDef = {
    key: "claude",
    name: "Claude Code",
    platform: "claude-code",
    output_mode: "jsonl",
    approval_policy: "never",
    enabled: true,
    command: `${shellQuote(binExec)} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
    resume_command: `${shellQuote(binExec)} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
  };
  saveWorkersJson(devDir, [workerDef]);
  const dev = ctx.registerDevice("mac-rg", "Protected Mac", [workerDef]);
  const agentId = "mac-rg--claude";
  const origNow = Date.now;

  const makeDaemon = (wrapHeartbeat = null) => {
    const client = Object.create(dev.client);
    client.heartbeat = async (...args) => {
      const saved = Date.now;
      Date.now = origNow;
      try {
        if (wrapHeartbeat) return await wrapHeartbeat(dev.client, ...args);
        return await dev.client.heartbeat(...args);
      } finally {
        Date.now = saved;
      }
    };
    return new DeviceDaemon({
      configDir: devDir,
      hubUrl: ctx.rt.url,
      deviceId: dev.id,
      token: dev.token,
      homeDir: ctx.env.HOME,
      env: { ...ctx.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` },
      client,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      manageLocalRetention: false,
      logger: SILENT_LOGGER,
    });
  };

  // 1) 设备时钟快 180s 与慢 180s：受保护任务均须通过 verify_only + replayGuardArm 并恰好启动一次完成
  for (const offsetMs of [180_000, -180_000]) {
    fs.rmSync(counterFile, { force: true });
    let sawArm = 0;
    const daemon = makeDaemon(async (real, id, opts = {}) => {
      const out = await real.heartbeat(id, opts);
      if (opts.replayGuardArm || opts.replay_guard_arm) {
        sawArm += 1;
        assert.equal(typeof out.server_now, "number");
        assert.equal(out.replay_guard?.armed, true);
      }
      return out;
    });
    await daemon.syncNow();
    const task = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: `rg ${offsetMs}` }).tasks[0];
    const claimed = (await dev.client.claimTask(task.id, { leaseSec: 60 })).task;
    await withMockedClock({ dateNowOffsetMs: offsetMs }, () => daemon.executeTask(claimed));
    assert.equal(sawArm >= 1, true, `offset ${offsetMs}ms 应走过 replayGuardArm 确认`);
    assert.equal(readCalls(), 1, `offset ${offsetMs}ms 受保护任务应正常启动一次`);
    assert.equal(ctx.rt.store.getTask(task.id).state, "completed");
    await daemon.stop({ graceMs: 100 });
  }

  // 2) Hub 真实过期（即使设备时钟慢 180s）：零启动
  fs.rmSync(counterFile, { force: true });
  const daemonExp = makeDaemon();
  await daemonExp.syncNow();
  const tExp = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: "rg expired" }).tasks[0];
  const cExp = (await dev.client.claimTask(tExp.id, { leaseSec: 60 })).task;
  ctx.rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(origNow() - 2000, tExp.id);
  await withMockedClock({ dateNowOffsetMs: -180_000 }, () => daemonExp.executeTask(cExp));
  assert.equal(readCalls(), 0, "真实过期受保护任务严禁启动");
  await daemonExp.stop({ graceMs: 100 });

  // 3) replayGuardArm 响应缺失 server_now、server_now 早于 armed_at 或迟到耗尽剩余租期：均须零启动
  for (const [label, mutate] of [
    ["missing_server_now", (out) => { const { server_now: _omit, ...rest } = out; return rest; }],
    ["stale_server_now_before_armed", (out) => ({ ...out, server_now: out.replay_guard.armed_at - 1000 })],
    ["late_response_exhausts_lease", (out) => ({ ...out, task: { ...out.task, lease_until: out.server_now + 20 } })],
  ]) {
    fs.rmSync(counterFile, { force: true });
    let mono = 1000;
    let armResponses = 0;
    const daemonBad = makeDaemon(async (real, id, opts = {}) => {
      const out = await real.heartbeat(id, opts);
      if (opts.replayGuardArm || opts.replay_guard_arm) {
        armResponses++;
        // 只在确认回包时推进时钟，避免不同平台的额外读钟消耗预设时间序列。
        if (label === "late_response_exhausts_lease") mono += 50;
        return mutate(out);
      }
      return out;
    });
    await daemonBad.syncNow();
    const task = ctx.rt.taskService.dispatchTasks({ fromNode: "owner", to: [agentId], inputText: label }).tasks[0];
    const claimed = (await dev.client.claimTask(task.id, { leaseSec: 60 })).task;
    await withMockedClock({ dateNowOffsetMs: -180_000, perfNow: () => mono }, () => daemonBad.executeTask(claimed));
    assert.ok(armResponses > 0, `${label} 必须实际进入防重放确认`);
    const rejected = ctx.rt.store.getTask(task.id);
    assert.equal(rejected.state, "failed", label);
    assert.match(rejected.receipt?.summary || "", /replay_guard_confirmation_missing/, label);
    assert.equal(readCalls(), 0, `${label} 必须阻止启动受保护进程`);
    await daemonBad.stop({ graceMs: 100 });
  }

  // 4) startTaskHeartbeat.trackLease 一致性：使用单调时钟 + server_now，忽略缺 server_now / 过期响应，免疫墙钟回拨
  let fakeMono = 1000;
  const origDateNowForHb = Date.now;
  try {
    Date.now = () => origDateNowForHb() + 180_000;
    const hb = startTaskHeartbeat({
      client: {
        heartbeat: async () => ({
          ok: true,
          task: { id: "t-hb", state: "working", updated_at: 2000, lease_until: 2000 },
        }),
      },
      taskId: "t-hb",
      intervalMs: 60_000,
      nowFn: () => fakeMono,
    });
    const baseTask = { id: "t-hb", state: "working", updated_at: 500_000, lease_until: 500_100 };
    assert.equal(computeAuthoritativeLeaseRemainingMs({ task: baseTask, server_now: 500_000 }, 1000, 1020), 80);
    hb.trackLease(baseTask, 1000, 500_000);
    assert.equal(hb.checkLease(), true);
    // 缺 server_now 不得续期
    hb.trackLease({ ...baseTask, lease_until: 999_999 }, 1000, undefined);
    // server_now 早于 updated_at 不得续期
    hb.trackLease({ ...baseTask, updated_at: 500_050, lease_until: 999_999 }, 1000, 500_000);
    // 墙钟再往回调 10 分钟仍按单调时钟准时过期
    Date.now = () => origDateNowForHb() - 600_000;
    fakeMono = 1100;
    assert.equal(hb.checkLease(), false);
    assert.equal(hb.signal.aborted, true);
    assert.equal(hb.signal.reason?.message, "lease_expired");
    hb.stop();
  } finally {
    Date.now = origDateNowForHb;
  }
});

// =============================================================================
// 补充回归 2: MCP a2a_dispatch_task（并行 + relay）与 a2a_create_schedule（创建 + 编辑）透传 summarize_workspace
// =============================================================================

test("P2-5: MCP a2a_dispatch_task 与 a2a_create_schedule 支持 summarize_workspace（保持 20 工具与角色不变）并实际落到第 2 目录", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  ctx.registerDevice("dev-home", "Home Mac", [
    makeGrantWorker("only-one", ["home-unique"]),
  ]);
  ctx.registerDevice("dev-office", "Office Mac", [
    makeGrantWorker("only-one", ["office-unique"]),
  ]);
  ctx.registerDevice("dev-sum", "Summary Mac", [
    makeGrantWorker("summarizer", ["sum-1", "sum-2"]),
  ]);
  const leaderCreated = await ctx.apiCall("/api/v1/agents", "POST", {
    id: "dot-leader",
    name: "Dot",
    role: "leader",
    platform: "dot",
  });
  assert.equal(leaderCreated.status, 201);
  const oauthClient = ctx.rt.store.createOAuthClient({
    clientName: "PR308 MCP Test",
    redirectUris: ["http://127.0.0.1:41999/callback"],
  });
  const oauthNow = Date.now();
  const leaderPlainToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const leaderRefreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  ctx.rt.store.createOAuthGrant({
    clientId: oauthClient.client_id,
    clientName: "PR308 MCP Test",
    actorId: "dot-leader",
    accessTokenHash: hashToken(leaderPlainToken),
    accessTokenExpiresAt: oauthNow + 3600_000,
    refreshTokenHash: hashToken(leaderRefreshToken),
    refreshTokenExpiresAt: oauthNow + 30 * 86400_000,
    now: oauthNow,
  });

  const mcpCall = async (method, params = {}) => {
    const res = await httpJson(`${ctx.rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leaderPlainToken}` },
      body: { jsonrpc: "2.0", id: 1, method, params },
    });
    assert.equal(res.status, 200);
    return res.json;
  };

  // 1) 工具总数仍为 20，角色不变，且两工具均包含 summarize_workspace
  const listRes = await mcpCall("tools/list");
  const tools = listRes.result?.tools || [];
  assert.equal(tools.length, 20);
  const dispatchTool = tools.find((x) => x.name === "a2a_dispatch_task");
  const scheduleTool = tools.find((x) => x.name === "a2a_create_schedule");
  assert.equal(dispatchTool?.inputSchema?.properties?.summarize_workspace?.type, "string");
  assert.equal(scheduleTool?.inputSchema?.properties?.summarize_workspace?.type, "string");

  const completeAllStep0 = (runId) => {
    const step0 = ctx.rt.store.listTasks({ run_id: runId, limit: 10 }).filter((x) => x.step_index === 0);
    assert.ok(step0.length >= 2);
    for (const stTask of step0) {
      const cl = ctx.rt.taskService.claimTaskById(stTask.id, { claimant: stTask.to_agent_id, leaseSec: 60 });
      ctx.rt.taskService.complete(stTask.id, {
        actorId: stTask.to_agent_id,
        claimToken: cl.claim_token,
        summary: "done",
        text: `ok ${stTask.workspace}`,
      });
    }
  };

  // 2) MCP a2a_dispatch_task 并行 + summarize_by + summarize_workspace: "sum-2"
  const parRes = await mcpCall("tools/call", {
    name: "a2a_dispatch_task",
    arguments: {
      to: ["dev-home--only-one", "dev-office--only-one"],
      input_text: "MCP 并行后落到第二个汇总目录",
      summarize_by: "dev-sum--summarizer",
      summarize_workspace: "sum-2",
    },
  });
  assert.equal(parRes.result?.isError, false, JSON.stringify(parRes));
  const parRunId = parRes.result.structuredContent.workflow_run.id;
  const parTasks0 = ctx.rt.store.listTasks({ run_id: parRunId, limit: 10 });
  assert.equal(parTasks0.find((x) => x.to_agent_id === "dev-home--only-one")?.workspace, "");
  assert.equal(parTasks0.find((x) => x.to_agent_id === "dev-office--only-one")?.workspace, "");
  completeAllStep0(parRunId);
  const parSumTask = ctx.rt.store.listTasks({ run_id: parRunId, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
  assert.equal(parSumTask.workspace, "sum-2");

  // 3) MCP a2a_dispatch_task relay_from_task_id + summarize_by + summarize_workspace: "sum-2"
  const srcTask = ctx.rt.taskService.dispatchTasks({
    fromNode: "dot-leader",
    to: ["dev-home--only-one"],
    inputText: "前置源任务",
  }).tasks[0];
  const srcClaim = ctx.rt.taskService.claimTaskById(srcTask.id, { claimant: srcTask.to_agent_id, leaseSec: 60 });
  ctx.rt.taskService.complete(srcTask.id, {
    actorId: srcTask.to_agent_id,
    claimToken: srcClaim.claim_token,
    summary: "src done",
    text: "ready to relay",
  });
  const relayRes = await mcpCall("tools/call", {
    name: "a2a_dispatch_task",
    arguments: {
      relay_from_task_id: srcTask.id,
      to: ["dev-home--only-one", "dev-office--only-one"],
      input_text: "MCP relay 后落到第二个汇总目录",
      summarize_by: "dev-sum--summarizer",
      summarize_workspace: "sum-2",
      idempotency_key: "mcp-relay-sum-ws-1",
    },
  });
  assert.equal(relayRes.result?.isError, false, JSON.stringify(relayRes));
  const relayRunId = relayRes.result.structuredContent.workflow_run.id;
  completeAllStep0(relayRunId);
  const relaySumTask = ctx.rt.store.listTasks({ run_id: relayRunId, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
  assert.equal(relaySumTask.workspace, "sum-2");

  // 4) MCP a2a_create_schedule：创建选 sum-2 -> 仅改名保留 -> 改选 sum-1 -> 改回 sum-2 -> 触发执行实际落到 sum-2
  const createSchRes = await mcpCall("tools/call", {
    name: "a2a_create_schedule",
    arguments: {
      schedule_id: "mcp-sum-ws",
      name: "MCP汇总目录测试",
      every: "1h",
      input_text: "定期双机并行后汇总",
      steps: [{ name: "s1", agents: ["dev-home--only-one", "dev-office--only-one"] }],
      summarize_by: "dev-sum--summarizer",
      summarize_workspace: "sum-2",
    },
  });
  assert.equal(createSchRes.result?.isError, false, JSON.stringify(createSchRes));
  assert.equal(createSchRes.result.structuredContent.schedule.task_template.summarize_workspace, "sum-2");

  // 仅改名不传 summarize_workspace -> 原 sum-2 保留
  const renameRes = await mcpCall("tools/call", {
    name: "a2a_create_schedule",
    arguments: {
      schedule_id: "mcp-sum-ws",
      name: "MCP汇总目录改名",
    },
  });
  assert.equal(renameRes.result?.isError, false, JSON.stringify(renameRes));
  assert.equal(renameRes.result.structuredContent.schedule.task_template.summarize_workspace, "sum-2");

  // 增量编辑为 sum-1
  const editTo1 = await mcpCall("tools/call", {
    name: "a2a_create_schedule",
    arguments: {
      schedule_id: "mcp-sum-ws",
      summarize_workspace: "sum-1",
    },
  });
  assert.equal(editTo1.result?.isError, false, JSON.stringify(editTo1));
  assert.equal(editTo1.result.structuredContent.schedule.task_template.summarize_workspace, "sum-1");

  // 增量编辑回 sum-2 并触发执行
  const editTo2 = await mcpCall("tools/call", {
    name: "a2a_create_schedule",
    arguments: {
      schedule_id: "mcp-sum-ws",
      summarize_workspace: "sum-2",
    },
  });
  assert.equal(editTo2.result?.isError, false, JSON.stringify(editTo2));
  assert.equal(editTo2.result.structuredContent.schedule.task_template.summarize_workspace, "sum-2");

  const runRes = await mcpCall("tools/call", {
    name: "a2a_run_schedule_now",
    arguments: { schedule_id: "mcp-sum-ws" },
  });
  assert.equal(runRes.result?.isError, false, JSON.stringify(runRes));
  const schRunId = runRes.result.structuredContent.workflow_run.id;
  completeAllStep0(schRunId);
  const schSumTask = ctx.rt.store.listTasks({ run_id: schRunId, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
  assert.equal(schSumTask.workspace, "sum-2");
});

// =============================================================================
// 补充回归 3（Round 3）: 线程接力选目录、转定时保留与失效提醒、CLI --summarize-workspace、快捷派单细节与重试提示
// =============================================================================

test("P2-5 (Round 3): CLI bin/ah.mjs task create/relay 支持 --summarize-workspace 与 --workspace 透传、帮助与报错引导", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  ctx.registerDevice("dev-home", "Home Mac", [
    makeGrantWorker("codex", ["proj-a", "proj-b"]),
    makeGrantWorker("only-one", ["home-unique"]),
  ]);
  ctx.registerDevice("dev-office", "Office Mac", [
    makeGrantWorker("only-one", ["office-unique"]),
  ]);
  ctx.registerDevice("dev-sum", "Summary Mac", [
    makeGrantWorker("summarizer", ["sum-1", "sum-2"]),
  ]);

  const binPath = path.resolve("bin/ah.mjs");
  const runAh = (args, extraEnv = {}) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [binPath, ...args],
        {
          encoding: "utf8",
          env: {
            ...ctx.env,
            AH_HUB_URL: ctx.rt.url,
            AH_API_TOKEN: "tok-owner-pr308",
            ...extraEnv,
          },
          timeout: 15_000,
        },
        (err, stdout, stderr) => {
          resolve({
            status: err ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
        }
      );
    });

  // 1) 中英文帮助均包含 --summarize-workspace
  const helpZh = await runAh(["--help", "--all"]);
  assert.equal(helpZh.status, 0);
  assert.match(helpZh.stdout, /--summarize-workspace/);
  const helpEn = await runAh(["--help", "--all", "--lang", "en"]);
  assert.equal(helpEn.status, 0);
  assert.match(helpEn.stdout, /--summarize-workspace/);

  // 2) task create --workspace proj-b 实际落到 proj-b
  const createSingle = await runAh([
    "task", "create",
    "--hub", ctx.rt.url,
    "--to", "dev-home--codex",
    "--text", "CLI 单任务第二目录",
    "--workspace", "proj-b",
  ]);
  assert.equal(createSingle.status, 0, createSingle.stderr);
  const createdSingleJson = JSON.parse(createSingle.stdout);
  const singleTaskId = createdSingleJson.tasks[0].id;
  assert.equal(ctx.rt.store.getTask(singleTaskId).workspace, "proj-b");

  // 3) task create 并行 + --summarize-by + --summarize-workspace sum-2
  const createPar = await runAh([
    "task", "create",
    "--hub", ctx.rt.url,
    "--to", "dev-home--only-one,dev-office--only-one",
    "--text", "CLI 并行汇总第二目录",
    "--summarize-by", "dev-sum--summarizer",
    "--summarize-workspace", "sum-2",
  ]);
  assert.equal(createPar.status, 0, createPar.stderr);
  const parRunId = JSON.parse(createPar.stdout).workflow_run.id;
  const parStep0 = ctx.rt.store.listTasks({ run_id: parRunId, limit: 10 });
  assert.equal(parStep0.find((x) => x.to_agent_id === "dev-home--only-one")?.workspace, "");
  assert.equal(parStep0.find((x) => x.to_agent_id === "dev-office--only-one")?.workspace, "");
  for (const st of parStep0) {
    const cl = ctx.rt.taskService.claimTaskById(st.id, { claimant: st.to_agent_id, leaseSec: 60 });
    ctx.rt.taskService.complete(st.id, { actorId: st.to_agent_id, claimToken: cl.claim_token, summary: "ok", text: "ok" });
  }
  const parSumTask = ctx.rt.store.listTasks({ run_id: parRunId, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
  assert.equal(parSumTask.workspace, "sum-2");

  // 4) task relay --workspace proj-b 与 --summarize-workspace sum-2
  const srcClaim = ctx.rt.taskService.claimTaskById(singleTaskId, { claimant: "dev-home--codex", leaseSec: 60 });
  ctx.rt.taskService.complete(singleTaskId, { actorId: "dev-home--codex", claimToken: srcClaim.claim_token, summary: "ok", text: "done" });

  const relaySingle = await runAh([
    "task", "relay", singleTaskId,
    "--hub", ctx.rt.url,
    "--to", "dev-home--codex",
    "--text", "CLI 接力第二目录",
    "--workspace", "proj-b",
  ]);
  assert.equal(relaySingle.status, 0, relaySingle.stderr);
  assert.equal(ctx.rt.store.getTask(JSON.parse(relaySingle.stdout).tasks[0].id).workspace, "proj-b");

  const relayPar = await runAh([
    "task", "relay", singleTaskId,
    "--hub", ctx.rt.url,
    "--to", "dev-home--only-one,dev-office--only-one",
    "--text", "CLI 接力并行汇总",
    "--summarize-by", "dev-sum--summarizer",
    "--summarize-workspace", "sum-2",
  ]);
  assert.equal(relayPar.status, 0, relayPar.stderr);
  const relayRunId = JSON.parse(relayPar.stdout).workflow_run.id;
  for (const st of ctx.rt.store.listTasks({ run_id: relayRunId, limit: 10 })) {
    const cl = ctx.rt.taskService.claimTaskById(st.id, { claimant: st.to_agent_id, leaseSec: 60 });
    ctx.rt.taskService.complete(st.id, { actorId: st.to_agent_id, claimToken: cl.claim_token, summary: "ok", text: "ok" });
  }
  const relaySumTask = ctx.rt.store.listTasks({ run_id: relayRunId, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
  assert.equal(relaySumTask.workspace, "sum-2");

  // 5) 报错引导：缺失值、缺少 --summarize-by、workspace_required、收尾汇总缺 summarize-workspace
  const errMissingVal = await runAh(["task", "create", "--hub", ctx.rt.url, "--to", "dev-home--codex", "--text", "x", "--summarize-by", "dev-sum--summarizer", "--summarize-workspace"]);
  assert.notEqual(errMissingVal.status, 0);
  assert.match(errMissingVal.stderr, /--summarize-workspace/);

  const errNoSumBy = await runAh(["task", "create", "--hub", ctx.rt.url, "--to", "dev-home--codex", "--text", "x", "--workspace", "proj-b", "--summarize-workspace", "sum-2"]);
  assert.notEqual(errNoSumBy.status, 0);
  assert.match(errNoSumBy.stderr, /--summarize-by/);

});

test("P2-5 (Round 3): 设为定时任务保留步骤与汇总目录（不跨机强套），变更/失效时提示重选并阻断保存", () => {
  const agents = [
    { id: "dev-home--codex", name: "Home Codex", enabled: true, workspace_required: true, workspaces: ["proj-a", "proj-b"] },
    { id: "dev-office--codex", name: "Office Codex", enabled: true, workspace_required: true, workspaces: ["site-x", "site-y"] },
    { id: "dev-sum--summarizer", name: "Summary", enabled: true, workspace_required: true, workspaces: ["sum-1", "sum-2"] },
    { id: "dot-leader", name: "Dot", kind: "cloud", role: "leader", enabled: true, workspaces: [] },
  ];
  const devices = [
    { id: "dev-home", name: "Home Mac" },
    { id: "dev-office", name: "Office Mac" },
    { id: "dev-sum", name: "Summary Mac" },
  ];

  // 1) 多步 workflow（含收尾 summarize_workspace）完整保留
  const wfPrefill = extractSchedulePrefillFromThread({
    title: "每日汇总",
    workflow_run: {
      goal_text: "跑双机后汇总",
      steps: [
        { key: "s1", name: "家电脑", agents: ["dev-home--codex"], instruction: "查状态", workspace: "proj-b" },
        { key: "s2", name: "公司电脑", agents: ["dev-office--codex"], instruction: "跑测试", workspace: "site-y" },
        { key: "summarize", name: "汇总", agents: ["dev-sum--summarizer"], instruction: "总结", workspace: "sum-2" },
      ],
    },
  });
  assert.equal(wfPrefill.steps[0].workspace, "proj-b");
  assert.equal(wfPrefill.steps[1].workspace, "site-y");
  assert.equal(wfPrefill.summarize_by, "dev-sum--summarizer");
  assert.equal(wfPrefill.summarize_workspace, "sum-2");

  const wfDraft = createHubFormDraft({ existing: null, prefill: wfPrefill });
  assert.equal(wfDraft.steps[0].workspace, "proj-b");
  assert.equal(wfDraft.steps[1].workspace, "site-y");
  assert.equal(wfDraft.summarizeWorkspace, "sum-2");

  // 2) 单步 + summarize_workspace 失效时，首屏「谁来做」立即提示重选并阻断保存
  const staleSingleSumPrefill = extractSchedulePrefillFromThread({
    title: "单步+失效汇总",
    workflow_run: {
      goal_text: "单步执行后汇总",
      steps: [
        { key: "s1", name: "家电脑", agents: ["dev-home--codex"], workspace: "proj-old" },
        { key: "summarize", name: "汇总", agents: ["dev-sum--summarizer"], workspace: "sum-old" },
      ],
    },
  });
  try {
    setLocale("zh-CN");
    setState({ state: { agents, devices, hub_timezone: "Asia/Shanghai" } });
    const staleDraft = createHubFormDraft({ existing: null, prefill: staleSingleSumPrefill });
    const whoHtml = renderHubWhoSection(staleDraft, agents, devices);
    assert.match(whoHtml, /proj-old/);
    assert.match(whoHtml, /当前不可用，请重选/);
    assert.ok(whoHtml.includes("data-sch-who-sum-ws-warn"), "单步+汇总模式下也必须在「谁来做」显式提示失效汇总目录");
    assert.match(whoHtml, /sum-old/);
    assert.throws(() => buildHubSchedulePayload(staleDraft, { isCreate: true }), /proj-old/);
    staleDraft.steps[0].workspace = "proj-b";
    assert.throws(() => buildHubSchedulePayload(staleDraft, { isCreate: true }), /sum-old/);
    staleDraft.summarizeWorkspace = "sum-2";
    const fixedPayload = buildHubSchedulePayload(staleDraft, { isCreate: true });
    assert.equal(fixedPayload.task_template.steps[0].workspace, "proj-b");
    assert.equal(fixedPayload.task_template.summarize_workspace, "sum-2");
  } finally {
    setState({ state: null });
  }

  // 3) coordinator 与直派任务（单目录保留；并行异目录不强套）
  const coordPrefill = extractSchedulePrefillFromThread({
    title: "总管协作",
    coordinator: { root_task_id: "t-root", agent_id: "dev-home--codex" },
    tasks: [{ id: "t-root", to_agent_id: "dev-home--codex", input_text: "统筹", workspace: "proj-b" }],
  });
  assert.equal(coordPrefill.steps[0].workspace, "proj-b");

  const singleDirectPrefill = extractSchedulePrefillFromThread({
    title: "单直派",
    tasks: [{ id: "t1", to_agent_id: "dev-home--codex", input_text: "干活", workspace: "proj-b", created_at: 1000 }],
  });
  assert.equal(singleDirectPrefill.steps[0].workspace, "proj-b");

  const mixedFanoutPrefill = extractSchedulePrefillFromThread({
    title: "异目录并行",
    tasks: [
      { id: "t1", to_agent_id: "dev-home--codex", input_text: "A", workspace: "proj-a", created_at: 1000 },
      { id: "t2", to_agent_id: "dev-office--codex", input_text: "B", workspace: "site-x", created_at: 1100 },
    ],
  });
  assert.equal(mixedFanoutPrefill.steps[0].workspace, undefined, "异目录并行直派转定时不得把一台机器目录强套给另一台");
});
