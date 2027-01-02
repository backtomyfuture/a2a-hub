import { verifiedClaim } from "./claim-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GatewayClient, isTransientGatewayError } from "../src/client/gateway-client.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { activeTaskFiles } from "../src/core/active-task.mjs";
import { startHubHttpServer } from "../src/server/http-server.mjs";

function makeJsonResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(k) {
        return String(k).toLowerCase() === "content-type" ? "application/json" : null;
      },
    },
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function makeTextResp(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(k) {
        return String(k).toLowerCase() === "content-type" ? "text/plain" : null;
      },
    },
    async text() {
      return text;
    },
  };
}

function receiptMarkerPath(configDir, taskId) {
  return activeTaskFiles(configDir, taskId).receiptPath;
}

test("GatewayClient: complete() 在 502、fetch failed 与 ECONNRESET 瞬断后自动退避重试并成功", async () => {
  let attempts = 0;
  const client = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [5, 5, 5],
    fetchFn: async () => {
      attempts += 1;
      if (attempts === 1) return makeTextResp(502, "Application failed to respond");
      if (attempts === 2) throw new TypeError("fetch failed");
      if (attempts === 3) {
        const err = new Error("socket closed");
        err.cause = { code: "UND_ERR_SOCKET" };
        throw err;
      }
      return makeJsonResp(200, { ok: true, task: { id: "tsk_1", state: "completed" } });
    },
  });

  const res = await client.complete("tsk_1", { summary: "done", text: "ok", claimToken: "ct_1" });
  assert.equal(attempts, 4);
  assert.equal(res.ok, true);
  assert.equal(res.task.state, "completed");
});

test("GatewayClient: AbortError、JSON 循环引用与 400/409 均不重试（只请求 1 次）", async () => {
  let abortAttempts = 0;
  const cAbort = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [5, 5, 5],
    fetchFn: async () => {
      abortAttempts += 1;
      throw new DOMException("The operation was aborted.", "AbortError");
    },
  });
  await assert.rejects(() => cAbort.complete("tsk_abort", { summary: "x" }), (err) => {
    assert.equal(err.name, "AbortError");
    assert.equal(isTransientGatewayError(err), false);
    return true;
  });
  assert.equal(abortAttempts, 1);

  let circularAttempts = 0;
  const cCircular = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [5, 5],
    fetchFn: async () => {
      circularAttempts += 1;
      return makeJsonResp(200, { ok: true });
    },
  });
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => cCircular.complete("tsk_circ", { data: circular }), (err) => {
    assert.equal(isTransientGatewayError(err), false);
    return true;
  });
  assert.equal(circularAttempts, 0);

  let attempts400 = 0;
  const c400 = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [5, 5],
    fetchFn: async () => {
      attempts400 += 1;
      return makeJsonResp(400, { error: "receipt_schema_violation", message: "missing field" });
    },
  });
  await assert.rejects(() => c400.complete("tsk_1", { summary: "x" }), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, "receipt_schema_violation");
    return true;
  });
  assert.equal(attempts400, 1);

  let attempts409 = 0;
  const c409 = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [5, 5],
    fetchFn: async () => {
      attempts409 += 1;
      return makeJsonResp(409, { error: "claim_conflict", message: "stale claim" });
    },
  });
  await assert.rejects(() => c409.complete("tsk_1", { summary: "x" }), (err) => {
    assert.equal(err.status, 409);
    assert.equal(isTransientGatewayError(err), false);
    return true;
  });
  assert.equal(attempts409, 1);
});

test("GatewayClient: 外部 signal.abort() 立即打断重试退避等待", async () => {
  let attempts = 0;
  const ac = new AbortController();
  const client = new GatewayClient("https://example.invalid", {
    transientRetryDelaysMs: [10_000, 10_000],
    fetchFn: async () => {
      attempts += 1;
      setTimeout(() => ac.abort(new DOMException("shutdown", "AbortError")), 15);
      return makeTextResp(502, "Application failed to respond");
    },
  });

  const startedAt = Date.now();
  await assert.rejects(() => client.complete("tsk_sig", { summary: "x", signal: ac.signal }));
  assert.equal(attempts, 1);
  assert.ok(Date.now() - startedAt < 1000, "应在信号中止后迅速退出，而非等满退避时间");
});

test("GatewayClient: heartbeat() 使用独立短退避在 503 后重试成功", async () => {
  let attempts = 0;
  const client = new GatewayClient("https://example.invalid", {
    heartbeatRetryDelaysMs: [5, 5],
    fetchFn: async () => {
      attempts += 1;
      if (attempts === 1) return makeTextResp(503, "Service Unavailable");
      return makeJsonResp(200, { ok: true, state: "working" });
    },
  });
  const res = await client.heartbeat("tsk_hb", { claimToken: "ct_hb" });
  assert.equal(attempts, 2);
  assert.equal(res.ok, true);
});

test("DeviceDaemon: complete() 遭遇网关 502 或单次 AbortError 时不反手调用 fail(retryable: false)", async () => {
  for (const mode of ["502", "abort"]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-receipt-${mode}-`));
    try {
      let failCalled = false;
      let completeCalled = 0;
      const warnings = [];
      const daemon = new DeviceDaemon({
        configDir: tmpDir,
        deviceId: "test-node",
        hubUrl: "https://example.invalid",
        token: "tok",
        logger: {
          info() {},
          warn(msg) {
            warnings.push(String(msg));
          },
          error() {},
        },
        runner: async () => ({
          code: 0,
          stdout: "task finished successfully",
          stderr: "",
          signal: null,
          timedOut: false,
        }),
      });

      daemon.client = {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, state: "working" };
        },
        async complete() {
          completeCalled += 1;
          if (mode === "502") {
            const err = new Error("Application failed to respond");
            err.status = 502;
            err.code = "http_502";
            throw err;
          }
          throw new DOMException("The operation was aborted.", "AbortError");
        },
        async fail() {
          failCalled = true;
          return { ok: true };
        },
      };

      const worker = {
        key: "droid",
        name: "Droid",
        platform: "droid",
        command: "echo ok",
        cwd: tmpDir,
        approval_policy: "never",
        enabled: true,
      };
      const task = {
        id: `tsk_${mode}_guard`,
        context_id: `ctx_${mode}_guard`,
        to_agent_id: "test-node--droid",
        claim_token: `ct_${mode}`,
        title: "long task",
        messages: [{ role: "user", body: "do work" }],
        params: {},
      };

      daemon.workers = [worker];
      await daemon.executeTask(task);
      assert.equal(completeCalled, 1);
      assert.equal(failCalled, false);
      assert.equal(fs.existsSync(receiptMarkerPath(tmpDir, task.id)), false);
      assert.ok(warnings.some((w) => w.includes("不误标为 failed")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("DeviceDaemon: 409 冲突时区分已到达目标终态与租约回收，仅前者写 hub-receipt.ok", async () => {
  for (const [remoteState, expectMarker] of [
    ["completed", true],
    ["failed", false],
    ["submitted", false],
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-409-${remoteState}-`));
    try {
      let failCalled = false;
      const daemon = new DeviceDaemon({
        configDir: tmpDir,
        deviceId: "test-node",
        hubUrl: "https://example.invalid",
        token: "tok",
        logger: { info() {}, warn() {}, error() {} },
        runner: async () => ({
          code: 0,
          stdout: "done",
          stderr: "",
          signal: null,
          timedOut: false,
        }),
      });

      daemon.client = {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, state: "working" };
        },
        async complete() {
          const err = new Error("invalid state");
          err.status = 409;
          err.code = "invalid_state";
          throw err;
        },
        async getTask() {
          return { ok: true, task: { id: `tsk_409_${remoteState}`, state: remoteState } };
        },
        async fail() {
          failCalled = true;
          return { ok: true };
        },
      };

      const worker = {
        key: "droid",
        name: "Droid",
        platform: "droid",
        command: "echo ok",
        cwd: tmpDir,
        approval_policy: "never",
        enabled: true,
      };
      const task = {
        id: `tsk_409_${remoteState}`,
        context_id: `ctx_409_${remoteState}`,
        to_agent_id: "test-node--droid",
        claim_token: "ct_409",
        title: "409 check",
        messages: [{ role: "user", body: "do work" }],
        params: {},
      };

      daemon.workers = [worker];
      await daemon.executeTask(task);
      assert.equal(failCalled, false);
      assert.equal(fs.existsSync(receiptMarkerPath(tmpDir, task.id)), expectMarker);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("HubHttpServer: headersTimeout 严格大于 keepAliveTimeout 以兼容上游代理保活", () => {
  const { server } = startHubHttpServer({
    store: {
      getController: () => null,
      listAgents: () => [],
    },
    taskService: {},
    broker: {},
    fileStore: {},
    serverSecret: "test-secret",
    ownerToken: "test-owner",
  });
  try {
    assert.equal(server.keepAliveTimeout, 65_000);
    assert.equal(server.headersTimeout, 66_000);
    assert.ok(server.headersTimeout > server.keepAliveTimeout);
  } finally {
    try { server.close(); } catch {}
  }
});
