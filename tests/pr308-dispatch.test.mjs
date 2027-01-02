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

test("P2-5: workspace-picker 策略全矩阵与双语无泄漏校验", () => {
  const home1 = { id: "home--codex", name: "Home Codex", workspace_required: true, workspaces: ["home-only"] };
  const office1 = { id: "office--codex", name: "Office Codex", workspace_required: true, workspaces: ["office-only"] };
  const home2 = { id: "home2--codex", name: "Home2 Codex", workspace_required: true, workspaces: ["dir-a", "dir-b"] };
  const office2 = { id: "office2--codex", name: "Office2 Codex", workspace_required: true, workspaces: ["dir-c", "dir-d"] };
  const shared2 = { id: "shared--codex", name: "Shared Codex", workspace_required: true, workspaces: ["shared", "extra"] };
  const emptyReq = { id: "empty--codex", name: "Empty Codex", workspace_required: true, workspaces: [] };
  const unavail = { id: "unavail--codex", name: "Unavail Codex", workspace_required: true, grant_unavailable: true, workspaces: [] };
  const dotLeader = { id: "dot-leader", name: "Dot", kind: "cloud", role: "leader", platform: "dot", workspaces: [] };

  try {
    setLocale("zh-CN");
    // 一目录自动
    const pAuto1 = resolveWorkspaceFieldPolicy([home1]);
    assert.equal(pAuto1.mode, "auto_single");
    assert.equal(pAuto1.automatic, true);
    assert.equal(pAuto1.blocked, false);
    assert.match(pAuto1.message, /home-only/);

    // 双机各自唯一不同目录 -> 不强制同名、不写共享目录
    const pAutoMulti = resolveWorkspaceFieldPolicy([home1, office1]);
    assert.equal(pAutoMulti.mode, "auto_multi");
    assert.equal(pAutoMulti.automatic, true);
    assert.equal(pAutoMulti.blocked, false);
    assert.match(pAutoMulti.message, /各自唯一的授权目录/);

    // 云端 Leader + 单目录电脑 -> 自动解析（云端留空、电脑取唯一目录）
    const pCloudAndSingle = resolveWorkspaceFieldPolicy([dotLeader, home1]);
    assert.equal(pCloudAndSingle.mode, "auto_multi");
    assert.equal(pCloudAndSingle.blocked, false);

    // 多个授权目录 -> 必选
    const pMulti = resolveWorkspaceFieldPolicy([home2]);
    assert.equal(pMulti.mode, "select_required");
    assert.equal(pMulti.required, true);
    assert.deepEqual(pMulti.workspaces, ["dir-a", "dir-b"]);
    assert.ok(validateWorkspacePolicyValue(pMulti, "") !== "");
    assert.equal(validateWorkspacePolicyValue(pMulti, "dir-b"), "");

    // 无授权目录 -> 给出引导并阻止
    const pNone = resolveWorkspaceFieldPolicy([emptyReq]);
    assert.equal(pNone.mode, "none_required");
    assert.equal(pNone.blocked, true);
    assert.match(pNone.message, /授权/);
    const pNoneSum = resolveWorkspaceFieldPolicy([emptyReq], { hintContext: "summarize" });
    assert.match(pNoneSum.message, /收尾助手/);

    // 授权不可用 -> 阻止
    const pUnavail = resolveWorkspaceFieldPolicy([unavail]);
    assert.equal(pUnavail.mode, "unavailable");
    assert.equal(pUnavail.blocked, true);

    // 双机多目录且无同名目录 -> 清楚提示拆步
    const pSplit = resolveWorkspaceFieldPolicy([home2, office2], { hintContext: "step" });
    assert.equal(pSplit.mode, "split_required");
    assert.equal(pSplit.blocked, true);
    assert.match(pSplit.message, /添加一步/);
    const pSplitQuick = resolveWorkspaceFieldPolicy([home2, office2], { hintContext: "quick" });
    assert.match(pSplitQuick.message, /多步协作/);

    // 云端助手 + 多目录电脑混选 -> 清楚提示拆步
    const pMixed = resolveWorkspaceFieldPolicy([dotLeader, home2], { hintContext: "step" });
    assert.equal(pMixed.mode, "split_required");
    assert.equal(pMixed.hasMixedOptional, true);
    assert.match(pMixed.message, /无需工作区/);

    // 有共同目录但含独有目录 -> 提示仅展示共有目录及拆步方式
    const pOverlap = resolveWorkspaceFieldPolicy([home1, shared2]);
    assert.equal(pOverlap.mode, "split_required");
    const sharedB = { id: "b--codex", name: "B", workspace_required: true, workspaces: ["shared", "only-b"] };
    const pOverlapOk = resolveWorkspaceFieldPolicy([shared2, sharedB]);
    assert.equal(pOverlapOk.mode, "select_required");
    assert.deepEqual(pOverlapOk.workspaces, ["shared"]);
    assert.match(pOverlapOk.message, /共有/);

    // 离线/缺失助手保留既有目录
    const pUnknown = resolveWorkspaceFieldPolicy([], { currentValue: "saved-dir", missingAgentIds: ["gone-ag"] });
    assert.equal(pUnknown.mode, "preserved_unknown");
    assert.equal(validateWorkspacePolicyValue(pUnknown, "saved-dir"), "");

    // 英文模式无中文泄漏
    setLocale("en");
    for (const pol of [
      resolveWorkspaceFieldPolicy([home1]),
      resolveWorkspaceFieldPolicy([home1, office1]),
      resolveWorkspaceFieldPolicy([emptyReq], { hintContext: "summarize" }),
      resolveWorkspaceFieldPolicy([unavail]),
      resolveWorkspaceFieldPolicy([home2, office2], { hintContext: "quick" }),
      resolveWorkspaceFieldPolicy([dotLeader, home2], { hintContext: "step" }),
      resolveWorkspaceFieldPolicy([shared2, sharedB]),
      resolveWorkspaceFieldPolicy([], { currentValue: "saved-dir", missingAgentIds: ["gone-ag"] }),
      resolveWorkspaceFieldPolicy([home2], { currentValue: "revoked-dir" }),
    ]) {
      assertNoHan(pol.message, `policy.message (${pol.mode})`);
      const rendered = renderWorkspaceFieldContent({ policy: pol, value: "revoked-dir", selectId: "ws-s" });
      assertNoHan(rendered.html, `rendered workspace field (${pol.mode})`);
    }
  } finally {
    setLocale("zh-CN");
  }
});

test("P2-5: 快捷派单与自定义多步协作选第 2 个授权目录并真实派发、双机异名唯一目录不强套、收尾汇总工作区一致", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  ctx.registerDevice("dev-home", "Home Mac", [
    makeGrantWorker("codex", ["proj-a", "proj-b"]),
    makeGrantWorker("only-one", ["home-unique"]),
  ]);
  ctx.registerDevice("dev-office", "Office Mac", [
    makeGrantWorker("codex", ["site-x", "site-y"]),
    makeGrantWorker("only-one", ["office-unique"]),
  ]);
  ctx.registerDevice("dev-sum", "Summary Mac", [
    makeGrantWorker("summarizer", ["sum-1", "sum-2"]),
  ]);
  // 非 Muse 的多平台 Leader 覆盖（Dot / Grok Bots / 自定义）
  ctx.registerCloudAgent("dot-leader", "Dot", { role: "leader", platform: "dot" });
  ctx.registerCloudAgent("grok-leader", "Grok Bots", { role: "leader", platform: "grok-bot" });
  ctx.registerCloudAgent("custom-leader", "Custom Leader", { role: "leader", platform: "my-custom" });

  const stateRes = await ctx.apiCall("/api/v1/state");
  assert.equal(stateRes.status, 200);
  const agents = stateRes.json.agents;
  const devices = stateRes.json.devices;

  const origDoc = globalThis.document;
  globalThis.document = {
    getElementById: () => null,
    createElement: (tag) => makeFakeElement(tag),
    body: makeFakeElement("body"),
  };
  try {
    setLocale("zh-CN");
    // 1) 快捷派单选中第 2 个目录 "proj-b" 并真实经 HTTP 派单
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: "",
      dispatchPreselect: ["dev-home--codex"],
      state: { agents, devices, tasks: [], threads: [], schedules: [] },
    });
    const quickRoot = makeDispatchFormHarness({
      fields: {
        targets: ["dev-home--codex"],
        input_text: "请检查第二个目录",
        workspace: "proj-b",
        priority: "5",
      },
    });
    renderDispatchModal(quickRoot.root, async () => {});
    assert.ok(quickRoot.root.innerHTML.includes('value="proj-a"'));
    assert.ok(quickRoot.root.innerHTML.includes('value="proj-b"'));
    assert.ok(quickRoot.root.innerHTML.includes('id="dispatch-workspace-select"'));

    const dispatchedPayloads = [];
    const restoreFetch = makeMockFetch(async ({ method, path: reqPath, body }) => {
      if (method === "POST" && reqPath === "/api/v1/tasks") {
        dispatchedPayloads.push(body);
        const r = await ctx.apiCall("/api/v1/tasks", "POST", body);
        return { status: r.status, body: r.json };
      }
      if (method === "POST" && reqPath === "/api/v1/workflows/runs") {
        dispatchedPayloads.push(body);
        const r = await ctx.apiCall("/api/v1/workflows/runs", "POST", body);
        return { status: r.status, body: r.json };
      }
      return { status: 200, body: { ok: true } };
    });
    try {
      await quickRoot.triggerSubmit();
      assert.equal(dispatchedPayloads.length, 1);
      assert.equal(dispatchedPayloads[0].workspace, "proj-b");
      const createdTask = ctx.rt.store.listTasks({ to_agent_id: "dev-home--codex", limit: 5 })[0];
      assert.equal(createdTask.workspace, "proj-b");

      // 2) 快捷派单：双机异名唯一目录并行 + 本地双目录收尾助手选第 2 个目录 "sum-2"
      resetDispatchModalState();
      setState({
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchPreselect: ["dev-home--only-one", "dev-office--only-one"],
        state: { agents, devices, tasks: [], threads: [], schedules: [] },
      });
      const fanoutRoot = makeDispatchFormHarness({
        fields: {
          targets: ["dev-home--only-one", "dev-office--only-one"],
          input_text: "并行各用自己唯一目录后汇总",
          workspace: "",
          summarize_by: "dev-sum--summarizer",
          summarize_workspace: "sum-2",
          priority: "5",
        },
      });
      renderDispatchModal(fanoutRoot.root, async () => {});
      assert.match(fanoutRoot.root.innerHTML, /每台电脑将使用各自唯一的授权目录/);
      assert.ok(fanoutRoot.root.innerHTML.includes('id="dispatch-summarize-workspace-box"'));
      await fanoutRoot.triggerSubmit();
      assert.equal(dispatchedPayloads.length, 2);
      assert.equal(dispatchedPayloads[1].workspace, undefined, "不得强制传递某台机器的目录名");
      assert.equal(dispatchedPayloads[1].summarize_workspace, "sum-2");

      const wfRuns = ctx.rt.store.listWorkflowRuns({ limit: 5 });
      const fanoutRun = wfRuns[0];
      const step0Tasks = ctx.rt.store.listTasks({ run_id: fanoutRun.id, limit: 10 });
      const homeTask = step0Tasks.find((x) => x.to_agent_id === "dev-home--only-one");
      const officeTask = step0Tasks.find((x) => x.to_agent_id === "dev-office--only-one");
      assert.equal(homeTask.workspace, "home-unique");
      assert.equal(officeTask.workspace, "office-unique");
      assert.equal(fanoutRun.steps[1].workspace, "sum-2");

      // 完成第 1 步，验证自动触发的收尾汇总任务确实落到 "sum-2"
      for (const stTask of [homeTask, officeTask]) {
        const cl = ctx.rt.taskService.claimTaskById(stTask.id, { claimant: stTask.to_agent_id, leaseSec: 60 });
        ctx.rt.taskService.complete(stTask.id, {
          actorId: stTask.to_agent_id,
          claimToken: cl.claim_token,
          summary: "ok",
          text: `done ${stTask.workspace}`,
        });
      }
      const sumTask = ctx.rt.store.listTasks({ run_id: fanoutRun.id, limit: 10 }).find((x) => x.to_agent_id === "dev-sum--summarizer");
      assert.ok(sumTask, "完成后应自动创建收尾汇总任务");
      assert.equal(sumTask.workspace, "sum-2", "收尾汇总任务必须实际派到 sum-2");

      // 3) 快捷派单：双机多目录且无同名目录 -> 必须渲染拆步引导并阻止提交
      resetDispatchModalState();
      setState({
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchPreselect: ["dev-home--codex", "dev-office--codex"],
        state: { agents, devices, tasks: [], threads: [], schedules: [] },
      });
      const splitRoot = makeDispatchFormHarness({
        fields: {
          targets: ["dev-home--codex", "dev-office--codex"],
          input_text: "无法表达的组合",
          priority: "5",
        },
      });
      renderDispatchModal(splitRoot.root, async () => {});
      assert.match(splitRoot.root.innerHTML, /多步协作/);
      assert.equal(splitRoot.root.innerHTML.includes('id="dispatch-workspace-select"'), false);
      const countBeforeBlocked = dispatchedPayloads.length;
      await splitRoot.triggerSubmit();
      assert.equal(dispatchedPayloads.length, countBeforeBlocked, "无共同目录且多目录时应阻断提交");

      // 4) 自定义多步协作渲染工作区选择器并提交到真实 /api/v1/workflows/start（两步各选第 2 个目录）
      resetDispatchModalState();
      setState({
        showDispatchModal: true,
        dispatchMode: "custom",
        dispatchContextId: "",
        state: { agents, devices, tasks: [], threads: [], schedules: [] },
      });
      const wsSelect0 = makeFakeElement("select");
      wsSelect0.value = "proj-b";
      const wsSelect1 = makeFakeElement("select");
      wsSelect1.value = "site-y";
      const addStepBtn = makeFakeElement("button");
      const customRoot = makeDispatchFormHarness({
        fields: { goal_text: "双机分步执行" },
        elements: {
          "#btn-add-custom-step": addStepBtn,
          "#custom-step-0-workspace-select": wsSelect0,
          "#custom-step-1-workspace-select": wsSelect1,
        },
      });
      customRoot.root.querySelectorAll = (sel) => {
        if (sel.startsWith('[data-custom-step-agent="0"]:checked')) return [{ value: "dev-home--codex" }];
        if (sel.startsWith('[data-custom-step-agent="1"]:checked')) return [{ value: "dev-office--codex" }];
        if (sel === '[data-custom-step-agent="0"]' || sel === '[data-custom-step-agent="1"]') return [{}];
        return [];
      };
      renderDispatchModal(customRoot.root, async () => {});
      assert.ok(customRoot.root.innerHTML.includes('data-custom-step-workspace-slot="0"'));
      await addStepBtn.dispatchEvent({ type: "click" });
      assert.ok(customRoot.root.innerHTML.includes('data-custom-step-workspace-slot="1"'));
      // 使用新的 harness 重新挂载监听避免重渲染重复注册导致提交两次
      const submitRoot = makeDispatchFormHarness({
        fields: { goal_text: "双机分步执行" },
        elements: {
          "#custom-step-0-workspace-select": wsSelect0,
          "#custom-step-1-workspace-select": wsSelect1,
        },
      });
      submitRoot.root.querySelectorAll = customRoot.root.querySelectorAll;
      renderDispatchModal(submitRoot.root, async () => {});
      const beforeWfCount = dispatchedPayloads.length;
      await submitRoot.triggerSubmit();
      assert.equal(dispatchedPayloads.length, beforeWfCount + 1);
      assert.equal(dispatchedPayloads[beforeWfCount].steps[0].workspace, "proj-b");
      assert.equal(dispatchedPayloads[beforeWfCount].steps[1].workspace, "site-y");
      const customWfRuns = ctx.rt.store.listWorkflowRuns({ limit: 5 });
      const customRun = customWfRuns.find((r) => r.goal_text === "双机分步执行");
      assert.ok(customRun);
      const cw0 = ctx.rt.store.listTasks({ run_id: customRun.id, limit: 10 }).find((x) => x.step_index === 0);
      assert.equal(cw0.workspace, "proj-b");
      const cw0c = ctx.rt.taskService.claimTaskById(cw0.id, { claimant: cw0.to_agent_id, leaseSec: 60 });
      ctx.rt.taskService.complete(cw0.id, { actorId: cw0.to_agent_id, claimToken: cw0c.claim_token, summary: "ok", text: "step0 ok" });
      const cw1 = ctx.rt.store.listTasks({ run_id: customRun.id, limit: 10 }).find((x) => x.step_index === 1);
      assert.equal(cw1.workspace, "site-y");
    } finally {
      restoreFetch();
    }
  } finally {
    globalThis.document = origDoc;
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchMode: "quick", dispatchPreselect: [], state: null });
    setLocale("zh-CN");
  }
});

test("P2-5: 定时表单单步/多步/收尾汇总工作区选择、编辑保存不丢失、真实触发与非 Muse Leader 兼容", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  ctx.registerDevice("dev-home", "Home Mac", [
    makeGrantWorker("codex", ["proj-a", "proj-b"]),
    makeGrantWorker("only-one", ["home-unique"]),
  ]);
  ctx.registerDevice("dev-office", "Office Mac", [
    makeGrantWorker("codex", ["site-x", "site-y"]),
    makeGrantWorker("only-one", ["office-unique"]),
  ]);
  ctx.registerDevice("dev-sum", "Summary Mac", [
    makeGrantWorker("summarizer", ["sum-1", "sum-2"]),
  ]);
  ctx.registerCloudAgent("dot-leader", "Dot", { role: "leader", platform: "dot" });
  ctx.registerCloudAgent("grok-leader", "Grok Bots", { role: "leader", platform: "grok-bot" });
  ctx.registerCloudAgent("custom-leader", "Custom Leader", { role: "leader", platform: "my-custom" });

  const stateRes = await ctx.apiCall("/api/v1/state");
  assert.equal(stateRes.status, 200);
  const agents = stateRes.json.agents;
  const devices = stateRes.json.devices;

  try {
    setLocale("zh-CN");
    setState({
      showScheduleModal: "hub",
      scheduleModalPrefill: null,
      state: { agents, devices, schedules: [], hub_timezone: "Asia/Shanghai" },
    });

    // 1) 新建单步定时：选双目录电脑时目录选择器直接出现在首屏「谁来做」区域，未选目录必报错并精准定位
    const singleDraft = createHubFormDraft({ existing: null });
    singleDraft.inputText = "每日检查第二个目录";
    singleDraft.steps[0].agents = ["dev-home--codex"];
    const whoHtml = renderHubWhoSection(singleDraft, agents, devices);
    assert.ok(whoHtml.includes('data-sch-step-workspace="0"'), "单步目录选择器必须直接显示在「谁来做」");
    assert.ok(whoHtml.includes('value="proj-b"'));
    assert.throws(() => buildHubSchedulePayload(singleDraft, { isCreate: true }), /第 1 步：请选择工作区/);
    const locSingle = locateHubFormError("第 1 步：请选择工作区", singleDraft);
    assert.equal(locSingle.openAdvRoot, false, "单步工作区报错无需展开高级设置");
    assert.equal(locSingle.fieldSelector, '[data-sch-step-workspace="0"]');

    // 选择第 2 个目录 "proj-b" -> 创建 -> 重开编辑 -> 改名保存仍保留 "proj-b"
    singleDraft.steps[0].workspace = "proj-b";
    const singlePayload = buildHubSchedulePayload(singleDraft, { isCreate: true });
    assert.equal(singlePayload.task_template.steps[0].workspace, "proj-b");
    const createRes = await ctx.apiCall("/api/v1/schedules", "POST", singlePayload);
    assert.equal(createRes.status, 201);
    const createdSchId = createRes.json.schedule.id;

    const editSingleDraft = createHubFormDraft({ existing: createRes.json.schedule });
    assert.equal(editSingleDraft.steps[0].workspace, "proj-b");
    const editWhoHtml = renderHubWhoSection(editSingleDraft, agents, devices);
    assert.match(editWhoHtml, /value="proj-b"[^>]*selected/);
    editSingleDraft.name = "改名后仍保留目录";
    const resavePayload = buildHubSchedulePayload(editSingleDraft, { isCreate: false });
    assert.equal(resavePayload.task_template.steps[0].workspace, "proj-b");
    const resaveRes = await ctx.apiCall(`/api/v1/schedules/${createdSchId}`, "PUT", resavePayload);
    assert.equal(resaveRes.status, 200);
    assert.equal(resaveRes.json.schedule.task_template.steps[0].workspace, "proj-b");

    // 2) 多步定时 + 双目录收尾汇总助手：缺 summarize_workspace 前后端均拒绝；选 "sum-2" 后保存、重开、触发实际执行全部一致
    const multiDraft = createHubFormDraft({ existing: null });
    multiDraft.name = "双机分步与本地汇总";
    multiDraft.inputText = "分别执行后汇总";
    multiDraft.steps = [
      { name: "家电脑", agents: ["dev-home--codex"], instruction: "step1", workspace: "proj-b", gate: false, model: "", thinking_level: "", inputs: null, receiptSchemaText: "", gateRuleText: "" },
      { name: "公司电脑", agents: ["dev-office--codex"], instruction: "step2", workspace: "site-y", gate: false, model: "", thinking_level: "", inputs: null, receiptSchemaText: "", gateRuleText: "" },
    ];
    multiDraft.summarizeBy = "dev-sum--summarizer";
    multiDraft.summarizeWorkspace = "";

    const multiStepsHtml = renderHubStepsEditor(multiDraft, agents, devices);
    assert.ok(multiStepsHtml.includes('data-sch-step-workspace="0"'));
    assert.ok(multiStepsHtml.includes('data-sch-step-workspace="1"'));
    assert.match(multiStepsHtml, /value="proj-b"[^>]*selected/);
    assert.match(multiStepsHtml, /value="site-y"[^>]*selected/);
    const sumHtml = renderHubSummarizeSection(multiDraft, agents);
    assert.ok(sumHtml.includes('data-sch-summarize-workspace="1"'));
    assert.ok(sumHtml.includes('value="sum-2"'));

    // 前端拦下未选收尾目录
    assert.throws(() => buildHubSchedulePayload(multiDraft, { isCreate: true }), /收尾汇总：请选择工作区/);
    const locSum = locateHubFormError("收尾汇总：请选择工作区", multiDraft);
    assert.equal(locSum.openAdvRoot, true);
    assert.equal(locSum.section, "summarize");
    assert.equal(locSum.fieldSelector, "[data-sch-summarize-workspace]");

    // 后端直接调 API 未传 summarize_workspace 也必须一致拦截并标明「收尾汇总」
    const badServerRes = await ctx.apiCall("/api/v1/schedules", "POST", {
      name: "bad-sum-ws",
      driver: "hub",
      every: "1d",
      task_template: {
        input_text: "test",
        steps: [
          { name: "s1", agents: ["dev-home--codex"], workspace: "proj-b" },
        ],
        summarize_by: "dev-sum--summarizer",
      },
    });
    assert.equal(badServerRes.status, 400);
    assert.equal(badServerRes.json.error, "workspace_required");
    assert.match(badServerRes.json.message, /收尾汇总/);

    // 选第 2 个收尾目录 "sum-2" -> 保存 -> 编辑回读保留 -> 触发并跑完全程验证实际任务目录
    multiDraft.summarizeWorkspace = "sum-2";
    const multiPayload = buildHubSchedulePayload(multiDraft, { isCreate: true });
    assert.equal(multiPayload.task_template.summarize_workspace, "sum-2");
    const multiCreateRes = await ctx.apiCall("/api/v1/schedules", "POST", multiPayload);
    assert.equal(multiCreateRes.status, 201);
    const multiSch = multiCreateRes.json.schedule;
    const reopenMulti = createHubFormDraft({ existing: multiSch });
    assert.equal(reopenMulti.steps[0].workspace, "proj-b");
    assert.equal(reopenMulti.steps[1].workspace, "site-y");
    assert.equal(reopenMulti.summarizeWorkspace, "sum-2");
    reopenMulti.name = "改名不丢三段目录";
    const multiResave = await ctx.apiCall(`/api/v1/schedules/${multiSch.id}`, "PUT", buildHubSchedulePayload(reopenMulti, { isCreate: false }));
    assert.equal(multiResave.status, 200);
    assert.equal(multiResave.json.schedule.task_template.steps[0].workspace, "proj-b");
    assert.equal(multiResave.json.schedule.task_template.steps[1].workspace, "site-y");
    assert.equal(multiResave.json.schedule.task_template.summarize_workspace, "sum-2");

    // 触发运行并逐步完成，核验实际下发的三个任务 workspace
    const trigRes = await ctx.apiCall(`/api/v1/schedules/${multiSch.id}/trigger`, "POST", {});
    assert.equal(trigRes.status, 200);
    const runId = trigRes.json.workflow_run.id;
    const t0 = ctx.rt.store.listTasks({ run_id: runId, limit: 10 }).find((x) => x.step_index === 0);
    assert.equal(t0.workspace, "proj-b");
    const c0 = ctx.rt.taskService.claimTaskById(t0.id, { claimant: t0.to_agent_id, leaseSec: 60 });
    ctx.rt.taskService.complete(t0.id, { actorId: t0.to_agent_id, claimToken: c0.claim_token, summary: "s0", text: "ok0" });

    const t1 = ctx.rt.store.listTasks({ run_id: runId, limit: 10 }).find((x) => x.step_index === 1);
    assert.equal(t1.workspace, "site-y");
    const c1 = ctx.rt.taskService.claimTaskById(t1.id, { claimant: t1.to_agent_id, leaseSec: 60 });
    ctx.rt.taskService.complete(t1.id, { actorId: t1.to_agent_id, claimToken: c1.claim_token, summary: "s1", text: "ok1" });

    const t2 = ctx.rt.store.listTasks({ run_id: runId, limit: 10 }).find((x) => x.step_index === 2);
    assert.equal(t2.to_agent_id, "dev-sum--summarizer");
    assert.equal(t2.workspace, "sum-2");

    // 3) 定时并行步双机各唯一不同目录：保存时不写入共享 workspace，实际执行各自解析本机唯一目录
    const uniquePairDraft = createHubFormDraft({ existing: null });
    uniquePairDraft.name = "异名唯一目录并行";
    uniquePairDraft.inputText = "各自目录执行";
    uniquePairDraft.steps[0].agents = ["dev-home--only-one", "dev-office--only-one"];
    const uniquePairPayload = buildHubSchedulePayload(uniquePairDraft, { isCreate: true });
    assert.equal(uniquePairPayload.task_template.steps[0].workspace, undefined);
    const uniquePairRes = await ctx.apiCall("/api/v1/schedules", "POST", uniquePairPayload);
    assert.equal(uniquePairRes.status, 201);
    const uniqueTrig = await ctx.apiCall(`/api/v1/schedules/${uniquePairRes.json.schedule.id}/trigger`, "POST", {});
    assert.equal(uniqueTrig.status, 200);
    const pairTasks = ctx.rt.store.listTasks({ run_id: uniqueTrig.json.workflow_run.id, limit: 10 });
    assert.equal(pairTasks.find((x) => x.to_agent_id === "dev-home--only-one")?.workspace, "home-unique");
    assert.equal(pairTasks.find((x) => x.to_agent_id === "dev-office--only-one")?.workspace, "office-unique");

    // 4) Dot / Grok Bots / 自定义任意 Leader 作为收尾汇总者（无需 Muse），均可保存并执行
    for (const leaderId of ["dot-leader", "grok-leader", "custom-leader"]) {
      const ldrDraft = createHubFormDraft({ existing: null });
      ldrDraft.name = `leader-${leaderId}`;
      ldrDraft.inputText = "交由指定角色总管收尾";
      ldrDraft.steps[0].agents = ["dev-home--codex"];
      ldrDraft.steps[0].workspace = "proj-b";
      ldrDraft.summarizeBy = leaderId;
      const ldrPayload = buildHubSchedulePayload(ldrDraft, { isCreate: true });
      const ldrRes = await ctx.apiCall("/api/v1/schedules", "POST", ldrPayload);
      assert.equal(ldrRes.status, 201, `${leaderId} 作为收尾汇总角色应可正常保存`);
      assert.equal(ldrRes.json.schedule.task_template.summarize_workspace, undefined);
    }

    // 5) 新建定时弹窗渲染（中文 & 英文）含步骤工作区与收尾汇总工作区节点
    resetScheduleModalState("hub");
    const modalRoot = makeFakeElement("div");
    renderScheduleModal(modalRoot, async () => {});
    assert.ok(modalRoot.innerHTML.includes("data-sch-summarize-workspace-slot"));
    assert.ok(modalRoot.innerHTML.includes('data-sch-step-workspace-slot="0"'));

    setLocale("en");
    const enWho = renderHubWhoSection(singleDraft, agents, devices);
    assertNoHan(enWho, "renderHubWhoSection EN");
    const enSum = renderHubSummarizeSection(multiDraft, agents);
    assertNoHan(enSum, "renderHubSummarizeSection EN");
  } finally {
    resetScheduleModalState("hub");
    setState({ showScheduleModal: null, scheduleModalPrefill: null, state: null });
    setLocale("zh-CN");
  }
});

// =============================================================================
// 补充回归 1: replayGuardArm 受保护任务 + startTaskHeartbeat.trackLease 统一权威时钟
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
  assert.equal(parTasks0.find((x) => x.to_agent_id === "dev-home--only-one")?.workspace, "home-unique");
  assert.equal(parTasks0.find((x) => x.to_agent_id === "dev-office--only-one")?.workspace, "office-unique");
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

  // 4) MCP a2a_create_schedule：缺目录拦截 -> 创建选 sum-2 -> 仅改名保留 -> 改选 sum-1 -> 改回 sum-2 -> 触发执行实际落到 sum-2
  const badSchRes = await mcpCall("tools/call", {
    name: "a2a_create_schedule",
    arguments: {
      schedule_id: "mcp-sum-ws-bad",
      name: "缺汇总目录",
      every: "1h",
      input_text: "test",
      steps: [{ name: "s1", agents: ["dev-home--only-one", "dev-office--only-one"] }],
      summarize_by: "dev-sum--summarizer",
    },
  });
  assert.equal(badSchRes.result?.isError, true);
  assert.match(JSON.stringify(badSchRes.result), /workspace_required|工作区/);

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

test("P2-5 (Round 3): 线程「接力给下一位」支持双目录选择（含接回原电脑）、切换清旧值、单目录自动与真实提交 workspace", LIMIT, async (t) => {
  const ctx = await setupIsolatedHub(t);
  ctx.registerDevice("dev-home", "Home Mac", [
    makeGrantWorker("codex", ["proj-a", "proj-b"]),
    makeGrantWorker("only-one", ["home-unique"]),
  ]);
  ctx.registerDevice("dev-office", "Office Mac", [
    makeGrantWorker("codex", ["site-x", "site-y"]),
  ]);
  const stateRes = await ctx.apiCall("/api/v1/state");
  assert.equal(stateRes.status, 200);
  const agents = stateRes.json.agents;
  const agentMap = new Map(agents.map((a) => [a.id, a]));

  // 创建并完成一个来自双目录 dev-home--codex 的源任务
  const srcTask = ctx.rt.taskService.dispatchTasks({
    fromNode: "owner",
    to: ["dev-home--codex"],
    title: "第一棒",
    inputText: "初稿完成",
    workspace: "proj-a",
  }).tasks[0];
  const srcClaim = ctx.rt.taskService.claimTaskById(srcTask.id, { claimant: srcTask.to_agent_id, leaseSec: 60 });
  ctx.rt.taskService.complete(srcTask.id, {
    actorId: srcTask.to_agent_id,
    claimToken: srcClaim.claim_token,
    summary: "done",
    text: "step 1 done",
  });
  const detailRes = await ctx.apiCall(`/api/v1/threads/${srcTask.context_id}`);
  assert.equal(detailRes.status, 200);
  const detail = detailRes.json.thread || detailRes.json;

  // 1) renderThreadDetailView 渲染层核验：接回原双目录电脑 / 单目录自动 / 无共有目录冲突 / 英文零中文
  const vm = buildThreadViewModel(detail, { agentMap });
  try {
    setLocale("zh-CN");
    const htmlMulti = renderThreadDetailView(vm, {
      relaySourceTaskId: srcTask.id,
      relayDraft: { taskId: srcTask.id, contextId: srcTask.context_id, toIds: ["dev-home--codex"], workspace: "proj-b", instruction: "继续" },
      agents,
      agentMap,
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
    });
    assert.ok(htmlMulti.includes('id="thread-relay-workspace-select"'), "接回原双目录电脑必须展示目录选择");
    assert.match(htmlMulti, /value="proj-b"[^>]*selected/);

    const htmlSingle = renderThreadDetailView(vm, {
      relaySourceTaskId: srcTask.id,
      relayDraft: { taskId: srcTask.id, contextId: srcTask.context_id, toIds: ["dev-home--only-one"], workspace: "", instruction: "" },
      agents,
      agentMap,
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
    });
    assert.equal(htmlSingle.includes('id="thread-relay-workspace-select"'), false, "单目录助手应保持自动使用，不弹出下拉框");
    assert.match(htmlSingle, /home-unique/);

    const htmlSplit = renderThreadDetailView(vm, {
      relaySourceTaskId: srcTask.id,
      relayDraft: { taskId: srcTask.id, contextId: srcTask.context_id, toIds: ["dev-home--codex", "dev-office--codex"], workspace: "", instruction: "" },
      agents,
      agentMap,
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
    });
    assert.match(htmlSplit, /分别为每台电脑发起接力/);
    assert.equal(htmlSplit.includes("添加一步"), false, "接力引导不应引用不存在的添加一步按钮");

    setLocale("en");
    const htmlEnSplit = renderThreadDetailView(vm, {
      relaySourceTaskId: srcTask.id,
      relayDraft: { taskId: srcTask.id, contextId: srcTask.context_id, toIds: ["dev-home--codex", "dev-office--codex"], workspace: "", instruction: "" },
      agents,
      agentMap,
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
    });
    const relayEnMatch = htmlEnSplit.match(/data-thread-relay-workspace-slot>([\s\S]*?)<\/div>/);
    assert.ok(relayEnMatch, "英文接力应渲染目录提示槽位");
    assertNoHan(relayEnMatch[1], "thread relay EN notice");
  } finally {
    setLocale("zh-CN");
  }

  // 2) renderThreadsView 交互层核验：选中双目录 -> 未选阻断 -> 选 proj-b -> 切换到另一台电脑清旧值 -> 再切回并选 proj-b 提交真实 relay API
  const origDoc = globalThis.document;
  const toasts = [];
  const toastRoot = {
    appendChild(el) {
      toasts.push(String(el.textContent || ""));
    },
  };
  globalThis.document = {
    getElementById: (id) => (id === "toast-root" ? toastRoot : null),
    createElement: (tag) => makeFakeElement(tag),
    body: makeFakeElement("body"),
    activeElement: null,
  };
  const relayPayloads = [];
  const restoreFetch = makeMockFetch(async ({ method, path: reqPath, body }) => {
    if (method === "POST" && reqPath === `/api/v1/tasks/${srcTask.id}/relay`) {
      relayPayloads.push(body);
      const r = await ctx.apiCall(reqPath, "POST", body);
      return { status: r.status, body: r.json };
    }
    if (reqPath.startsWith("/api/v1/threads")) {
      const r = await ctx.apiCall(reqPath);
      return { status: r.status, body: r.json };
    }
    return { status: 200, body: { ok: true, tasks: [], threads: [], activities: [] } };
  });
  try {
    resetThreadsViewState();
    setState({
      activeTab: "threads",
      selectedThreadId: srcTask.context_id,
      selectedThreadDetail: detail,
      state: { agents, devices: stateRes.json.devices, tasks: [], threads: [], schedules: [] },
    });

    const openBtn = makeFakeElement("button");
    const bindWsProxyFromSlot = () => {
      if (wsSlot.innerHTML.includes('id="thread-relay-workspace-select"')) {
        liveWsSelect = makeFakeElement("select");
        liveWsSelect.value = wsSlot.innerHTML.match(/value="([^"]+)"[^>]*selected/)?.[1] || "";
      } else {
        liveWsSelect = null;
      }
    };

    const chkHome = makeFakeElement("input");
    chkHome.value = "dev-home--codex";
    const chkOffice = makeFakeElement("input");
    chkOffice.value = "dev-office--codex";
    const chkSingle = makeFakeElement("input");
    chkSingle.value = "dev-home--only-one";
    const allChks = [chkHome, chkOffice, chkSingle];
    const instrEl = makeFakeElement("textarea");
    instrEl.value = "请用第二个目录继续";
    const wsSlot = makeFakeElement("div");
    let liveWsSelect = null;
    const makeThreadHarness = () => {
      const f = makeFakeElement("form");
      f.setAttribute("data-thread-relay-form", srcTask.id);
      f.querySelector = (sel) => {
        if (sel === 'textarea[name="instruction"]') return instrEl;
        if (sel === "[data-thread-relay-workspace-slot]") return wsSlot;
        if (sel === "[data-thread-relay-workspace]") return liveWsSelect;
        return null;
      };
      f.querySelectorAll = (sel) => {
        if (sel === 'input[name="relay_to"]') return allChks;
        if (sel === 'input[name="relay_to"]:checked') return allChks.filter((c) => c.checked);
        return [];
      };
      const c = makeFakeElement("div");
      c.querySelector = (sel) => {
        if (sel === "[data-thread-relay-latest]") return openBtn;
        if (sel === "[data-thread-relay-form]") return f;
        return null;
      };
      c.querySelectorAll = () => [];
      return { c, f };
    };

    const first = makeThreadHarness();
    renderThreadsView(first.c, async () => {});
    await openBtn.dispatchEvent({ type: "click" });
    // 重建容器以模拟真实重渲染（避免在同一个 fake form 上重复叠加监听）
    const active = makeThreadHarness();
    const relayForm = active.f;
    renderThreadsView(active.c, async () => {});

    // 勾选原双目录电脑 dev-home--codex -> 应显示下拉框，未选时提交必阻断
    chkHome.checked = true;
    await chkHome.dispatchEvent({ type: "change" });
    bindWsProxyFromSlot();
    assert.ok(wsSlot.innerHTML.includes('id="thread-relay-workspace-select"'));
    assert.ok(wsSlot.innerHTML.includes('value="proj-b"'));
    await relayForm.dispatchEvent({ type: "submit", preventDefault() {} });
    assert.equal(relayPayloads.length, 0, "双目录接力未选目录时必须阻断提交");
    assert.match(toasts[toasts.length - 1] || "", /请选择工作区/);

    // 选 proj-b -> 切换到另一台电脑 dev-office--codex -> 旧值必须被清除，不得把 proj-b 带给 office
    liveWsSelect.value = "proj-b";
    chkHome.checked = false;
    chkOffice.checked = true;
    await chkOffice.dispatchEvent({ type: "change" });
    bindWsProxyFromSlot();
    assert.equal(liveWsSelect.value, "", "切换为不同电脑时必须清除旧目录值");
    assert.ok(wsSlot.innerHTML.includes('value="site-y"'));
    assert.equal(wsSlot.innerHTML.includes('value="proj-b"'), false);

    // 切回单目录电脑 dev-home--only-one -> 自动模式，无下拉框，且不传 workspace 也能成功接力
    chkOffice.checked = false;
    chkSingle.checked = true;
    await chkSingle.dispatchEvent({ type: "change" });
    bindWsProxyFromSlot();
    assert.equal(liveWsSelect, null);
    assert.match(wsSlot.innerHTML, /home-unique/);
    await relayForm.dispatchEvent({ type: "submit", preventDefault() {} });
    assert.equal(relayPayloads.length, 1);
    assert.equal(relayPayloads[0].workspace, undefined, "单目录自动接力不应强制传 workspace");

    // 再次打开并接回原双目录电脑 dev-home--codex，选 proj-b 提交真实 API，核验数据库实际落地目录
    await openBtn.dispatchEvent({ type: "click" });
    chkSingle.checked = false;
    chkOffice.checked = false;
    chkHome.checked = true;
    await chkHome.dispatchEvent({ type: "change" });
    bindWsProxyFromSlot();
    liveWsSelect.value = "proj-b";
    await relayForm.dispatchEvent({ type: "submit", preventDefault() {} });
    assert.equal(relayPayloads.length, 2);
    assert.equal(relayPayloads[1].workspace, "proj-b");
    const relayedTask = ctx.rt.store
      .listTasks({ to_agent_id: "dev-home--codex", limit: 10 })
      .find((x) => x.parent_task_id === srcTask.id);
    assert.ok(relayedTask, "真实 relay API 应创建接力子任务");
    assert.equal(relayedTask.workspace, "proj-b", "接回原双目录电脑的子任务必须落到 proj-b");
  } finally {
    restoreFetch();
    resetThreadsViewState();
    globalThis.document = origDoc;
    setState({ activeTab: "home", selectedThreadId: null, selectedThreadDetail: null, state: null });
  }
});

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
  assert.equal(parStep0.find((x) => x.to_agent_id === "dev-home--only-one")?.workspace, "home-unique");
  assert.equal(parStep0.find((x) => x.to_agent_id === "dev-office--only-one")?.workspace, "office-unique");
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

  const errWsReq = await runAh(["task", "create", "--hub", ctx.rt.url, "--to", "dev-home--codex", "--text", "x"]);
  assert.notEqual(errWsReq.status, 0);
  assert.match(errWsReq.stderr, /--workspace/);
  assert.match(errWsReq.stderr, /proj-a/);
  assert.match(errWsReq.stderr, /proj-b/);

  const errSumWsReq = await runAh([
    "task", "create",
    "--hub", ctx.rt.url,
    "--to", "dev-home--only-one,dev-office--only-one",
    "--text", "x",
    "--summarize-by", "dev-sum--summarizer",
    "--lang", "en",
  ]);
  assert.notEqual(errSumWsReq.status, 0);
  assert.match(errSumWsReq.stderr, /--summarize-workspace/);
  assert.match(errSumWsReq.stderr, /sum-1/);
  assert.match(errSumWsReq.stderr, /sum-2/);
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

test("P2-5 (Round 3): 快捷派单临时多勾取消恢复目录、折叠多步入口自动展开、跟进引导无幽灵按钮、去重复步骤名与英文半角冒号、重试失效提示", async () => {
  const agents = [
    { id: "dev-home--codex", name: "Home Codex", enabled: true, workspace_required: true, workspaces: ["proj-a", "proj-b"] },
    { id: "dev-office--codex", name: "Office Codex", enabled: true, workspace_required: true, workspaces: ["site-x", "site-y"] },
  ];
  const devices = [
    { id: "dev-home", name: "Home Mac" },
    { id: "dev-office", name: "Office Mac" },
  ];
  const origDoc = globalThis.document;
  const toasts = [];
  const toastRoot = {
    appendChild(el) {
      toasts.push(String(el.textContent || ""));
    },
  };
  globalThis.document = {
    getElementById: (id) => (id === "toast-root" ? toastRoot : null),
    createElement: (tag) => makeFakeElement(tag),
    body: makeFakeElement("body"),
  };

  try {
    // 1) 临时多勾再取消后恢复原选择 proj-b，且冲突时自动展开 #dispatch-more-modes
    setLocale("zh-CN");
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: "",
      dispatchPreselect: ["dev-home--codex"],
      state: { agents, devices, tasks: [], threads: [], schedules: [] },
    });
    const bindWsProxyFromSlot = () => {
      if (wsSlot.innerHTML.includes('id="thread-relay-workspace-select"')) {
        liveWsSelect = makeFakeElement("select");
        liveWsSelect.value = wsSlot.innerHTML.match(/value="([^"]+)"[^>]*selected/)?.[1] || "";
      } else {
        liveWsSelect = null;
      }
    };

    const chkHome = makeFakeElement("input");
    chkHome.value = "dev-home--codex";
    chkHome.checked = true;
    const chkOffice = makeFakeElement("input");
    chkOffice.value = "dev-office--codex";
    chkOffice.checked = false;
    const wsBox = makeFakeElement("div");
    const moreModes = makeFakeElement("details");
    const wsSelect = makeFakeElement("select");
    wsSelect.value = "proj-b";
    let activeWsSelect = wsSelect;
    const harness = makeDispatchFormHarness({
      elements: {
        "#dispatch-workspace-box": wsBox,
        "#dispatch-more-modes": moreModes,
      },
    });
    harness.root.querySelector = (sel) => {
      if (sel === "#dispatch-workspace-select") return activeWsSelect;
      if (sel === "#dispatch-workspace-box") return wsBox;
      if (sel === "#dispatch-more-modes") return moreModes;
      return null;
    };
    harness.root.querySelectorAll = (sel) => {
      if (sel === 'input[name="targets"]') return [chkHome, chkOffice];
      if (sel === 'input[name="targets"]:checked') return [chkHome, chkOffice].filter((c) => c.checked);
      return [];
    };
    renderDispatchModal(harness.root, async () => {});
    // 用户在单选 dev-home--codex 时选择 proj-b
    await wsSelect.dispatchEvent({ type: "change", target: wsSelect });
    // 临时加勾无共有目录的 dev-office--codex
    chkOffice.checked = true;
    await chkOffice.dispatchEvent({ type: "change" });
    activeWsSelect = null;
    assert.equal(moreModes.open, true, "冲突组合必须自动展开多步协作入口");
    assert.match(wsBox.innerHTML, /多步协作/);
    // 取消 dev-office--codex -> 必须恢复 proj-b 选中态
    chkOffice.checked = false;
    await chkOffice.dispatchEvent({ type: "change" });
    assert.match(wsBox.innerHTML, /value="proj-b"[^>]*selected/, "临时多勾再取消后必须恢复原选择 proj-b");

    // 2) 跟进模式 (contextId 非空) 不存在多步协作按钮 -> 提示不得提及「多步协作」或 "Multi-Step Workflow"
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: "ctx-followup-1",
      dispatchPreselect: ["dev-home--codex", "dev-office--codex"],
      state: { agents, devices, tasks: [], threads: [], schedules: [] },
    });
    const followRoot = makeDispatchFormHarness({});
    renderDispatchModal(followRoot.root, async () => {});
    assert.equal(followRoot.root.innerHTML.includes("dispatch-more-modes"), false);
    assert.equal(followRoot.root.innerHTML.includes("多步协作"), false, "跟进弹窗不得引导用户点击不存在的多步协作按钮");
    assert.match(followRoot.root.innerHTML, /分开|分别发送/);

    setLocale("en");
    renderDispatchModal(followRoot.root, async () => {});
    assert.equal(followRoot.root.innerHTML.includes("Multi-Step Workflow"), false);
    assert.match(followRoot.root.innerHTML, /separate follow-up tasks/i);

    // 3) 自定义多步协作：默认第 2 步名缺失目录时不得重复「第 2 步（第 2 步）」，且英文使用半角冒号 ": "
    setLocale("zh-CN");
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "custom",
      dispatchContextId: "",
      state: { agents, devices, tasks: [], threads: [], schedules: [] },
    });
    const addStepBtn = makeFakeElement("button");
    const customRoot = makeDispatchFormHarness({
      fields: { goal_text: "测试步骤名" },
      elements: { "#btn-add-custom-step": addStepBtn },
    });
    customRoot.root.querySelectorAll = (sel) => {
      if (sel.startsWith('[data-custom-step-agent="0"]:checked')) return [{ value: "dev-home--codex" }];
      if (sel.startsWith('[data-custom-step-agent="1"]:checked')) return [{ value: "dev-office--codex" }];
      if (sel === '[data-custom-step-agent="0"]' || sel === '[data-custom-step-agent="1"]') return [{}];
      return [];
    };
    renderDispatchModal(customRoot.root, async () => {});
    await addStepBtn.dispatchEvent({ type: "click" });
    const submitCustom = makeDispatchFormHarness({ fields: { goal_text: "测试步骤名" } });
    submitCustom.root.querySelectorAll = (sel) => {
      if (sel.startsWith('[data-custom-step-agent="0"]:checked')) return [{ value: "dev-home--codex" }];
      if (sel.startsWith('[data-custom-step-agent="1"]:checked')) return [{ value: "dev-office--codex" }];
      if (sel === '[data-custom-step-agent="0"]' || sel === '[data-custom-step-agent="1"]') return [{}];
      return [];
    };
    const ws0El = makeFakeElement("select");
    ws0El.value = "proj-b";
    submitCustom.root.querySelector = (sel) => {
      if (sel === "#dispatch-form") return submitCustom.form;
      if (sel === "#dispatch-submit-btn") return submitCustom.submitBtn;
      if (sel === "#custom-step-0-workspace-select") return ws0El;
      return null;
    };
    renderDispatchModal(submitCustom.root, async () => {});
    toasts.length = 0;
    await submitCustom.triggerSubmit();
    assert.equal(toasts[0], "第 2 步：请选择工作区");
    assert.equal(toasts[0].includes("（第 2 步）"), false);

    setLocale("en");
    toasts.length = 0;
    await submitCustom.triggerSubmit();
    assert.equal(toasts[0], "Step 2: Select a workspace");
    assert.equal(toasts[0].includes("："), false, "英文报错不得含全角冒号");

    // 4) 重试原目录失效时提示改用「接力给下一位」重选目录（不改自动重试语义），且 EN error map 含 workspace_required
    assert.match(translateErrorMessage("需要工作区", "workspace_required"), /authorized workspace/i);
    const restoreRetryFetch = makeMockFetch(async ({ method, path: reqPath }) => {
      if (method === "POST" && reqPath === "/api/v1/tasks/t-bad-ws/retry") {
        return { status: 400, body: { ok: false, error: "invalid_workspace", message: "工作区已不存在" } };
      }
      return { status: 200, body: { ok: true } };
    });
    try {
      const retryBtn = makeFakeElement("button");
      retryBtn.setAttribute("data-retry-task", "t-bad-ws");
      const retryBox = makeFakeElement("div");
      retryBox.querySelectorAll = (sel) => (sel === "[data-retry-task]" ? [retryBtn] : []);
      bindTaskActionEvents(retryBox, { reloadFn: async () => {} });

      setLocale("zh-CN");
      toasts.length = 0;
      await retryBtn.dispatchEvent({ type: "click", stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 10));
      assert.match(toasts[0] || "", /工作区已不存在/);
      assert.match(toasts[0] || "", /「接力给下一位」/);
      assert.match(toasts[0] || "", /最近结束的任务/);

      setLocale("en");
      toasts.length = 0;
      await retryBtn.dispatchEvent({ type: "click", stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 10));
      assert.match(toasts[0] || "", /“Relay to next agent”/);
      assert.match(toasts[0] || "", /last task that ended/i);
    } finally {
      restoreRetryFetch();
    }
  } finally {
    globalThis.document = origDoc;
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchMode: "quick", dispatchPreselect: [], dispatchContextId: "", state: null });
    setLocale("zh-CN");
  }
});
