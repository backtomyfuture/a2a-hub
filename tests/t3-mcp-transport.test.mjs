import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { enrichWorkerSyncEntry, resolveWorkerSteerMode } from "../src/core/cli-catalog.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { parseSimpleFlags } from "../src/cli/flags.mjs";
import { runT3WorkersAuth } from "../src/cli/workers.mjs";
import {
  T3_MCP_ACCESS_LEVELS,
  authorizeT3Mcp,
  inspectT3McpStatus,
  mintT3PairingCode,
  normalizeT3McpAccess,
  resolveT3CliBinary,
  revokeT3PairingCode,
  writeT3McpCredential,
} from "../src/core/t3-mcp-auth.mjs";
import { T3McpTransport, buildT3McpModelSelection } from "../src/core/t3-mcp-transport.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);
const OWNER_TOKEN = "t3_mcp_owner";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw lastError || new Error(`Timed out waiting for ${label}`);
}

function json(res, status, body, headers = {}) {
  const raw = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(raw);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function startMockT3(opts = {}) {
  const state = {
    origin: "",
    requests: [],
    decisions: [],
    launches: 0,
    sends: [],
    interrupts: [],
    waits: [],
    reads: 0,
    sessionId: "sess-1",
    threadId: "thr_mcp_1",
    runId: "run_1",
    currentRunId: "run_1",
    steerMode: opts.steerMode || "native",
    autoDelivery: opts.autoDelivery || "steered",
    autoUnsupported: Boolean(opts.autoUnsupported),
    noSteerableRun: Boolean(opts.noSteerableRun),
    sendDelayMs: opts.sendDelayMs ?? 0,
    sendTimeout: Boolean(opts.sendTimeout),
    waitHoldMs: opts.waitHoldMs ?? 80,
    forceUnauthorized: Boolean(opts.forceUnauthorized),
    sse: Boolean(opts.sse),
    launchDelayMs: opts.launchDelayMs ?? 0,
    completeAfterSteer: opts.completeAfterSteer !== false,
    pendingQuestion: Boolean(opts.pendingQuestion),
    port: 0,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const rec = {
      method: req.method,
      path: url.pathname,
      headers: { ...req.headers },
      body: "",
    };
    rec.body = await readBody(req);
    state.requests.push(rec);
    if (req.headers.origin) {
      res.writeHead(403);
      res.end("origin forbidden");
      return;
    }

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(res, 200, { resource: `${state.origin}/mcp` });
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer: state.origin,
        authorization_endpoint: `${state.origin}/oauth/mcp/authorize`,
        token_endpoint: `${state.origin}/oauth/mcp/token`,
        registration_endpoint: `${state.origin}/oauth/mcp/register`,
        revocation_endpoint: `${state.origin}/oauth/mcp/revoke`,
      });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/register") {
      assert.equal(String(req.headers["content-type"] || "").includes("application/json"), true);
      const body = JSON.parse(rec.body || "{}");
      assert.equal(body.client_name, "a2a-hub");
      assert.equal(body.token_endpoint_auth_method, "none");
      return json(res, 201, { client_id: "cli_test_1" });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/decision") {
      const body = JSON.parse(rec.body || "{}");
      state.decisions.push({ headers: { ...req.headers }, body });
      if (typeof opts.decisionHandler === "function") {
        return opts.decisionHandler(req, res, body, state);
      }
      const auth = body.authorization || {};
      const redirectTo = `${auth.redirect_uri}?code=headless_code_1&state=${encodeURIComponent(auth.state || "")}`;
      return json(res, 200, { redirectTo });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/token") {
      assert.equal(String(req.headers["content-type"] || "").includes("application/x-www-form-urlencoded"), true);
      const form = new URLSearchParams(rec.body);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.ok(form.get("code_verifier"));
      assert.equal(form.get("resource"), `${state.origin}/mcp`);
      return json(res, 200, {
        access_token: "tok_live_secret_abc",
        token_type: "Bearer",
        expires_in: 2592000,
        scope: "orchestration:read orchestration:operate",
      });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/revoke") {
      assert.equal(String(req.headers["content-type"] || "").includes("application/x-www-form-urlencoded"), true);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/mcp") {
      if (state.forceUnauthorized) {
        return json(res, 401, { error: "invalid_mcp_credential" });
      }
      const rpc = JSON.parse(rec.body || "{}");
      const reply = (result) => {
        const payload = { jsonrpc: "2.0", id: rpc.id, result };
        if (state.sse) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "mcp-session-id": state.sessionId,
          });
          res.end(`data: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        json(res, 200, payload, { "mcp-session-id": state.sessionId });
      };
      if (rpc.method === "initialize") {
        return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "t3" } });
      }
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === "tools/call") {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        if (name === "t3_project_list") {
          return reply({
            structuredContent: {
              projects: [{ id: "proj_1", workspaceRoot: state.workspaceRoot }],
              nextCursor: null,
            },
          });
        }
        if (name === "t3_project_create") {
          return reply({ structuredContent: { id: "proj_1", workspaceRoot: args.workspaceRoot } });
        }
        if (name === "t3_thread_launch") {
          state.launches += 1;
          state.lastLaunch = args;
          if (state.launchDelayMs) await sleep(state.launchDelayMs);
          state.currentRunId = "run_1";
          return reply({
            structuredContent: { threadId: state.threadId, runId: "run_1", projectId: args.projectId },
          });
        }
        if (name === "t3_thread_send") {
          state.sends.push(args);
          if (state.sendDelayMs) await sleep(state.sendDelayMs);
          if (typeof opts.sendHandler === "function") {
            const custom = await opts.sendHandler(args, state);
            if (custom) return reply(custom);
          }
          if (args.mode === "auto") {
            if (state.sendTimeout) {
              throw new Error("request timed out");
            }
            if (state.autoUnsupported || state.steerMode === "reject") {
              return reply({
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ code: "invalid_mode", message: 'Invalid mode "auto"' }) }],
              });
            }
            if (state.autoDelivery === "started") {
              state.currentRunId = "run_2";
              return reply({ structuredContent: { threadId: args.threadId, runId: "run_2", delivery: "started" } });
            }
            if (state.autoDelivery === "queued") {
              return reply({ structuredContent: { threadId: args.threadId, runId: "run_q", delivery: "queued" } });
            }
            return reply({ structuredContent: { threadId: args.threadId, runId: state.currentRunId, delivery: "steered", read: true } });
          }
          if (args.mode === "steer") {
            if (state.noSteerableRun) {
              return reply({
                isError: true,
                content: [{ type: "text", text: JSON.stringify({
                  code: "ThreadManagementNoSteerableRunError",
                  message: `Thread ${args.threadId} has no running turn that can be steered. Send with mode:"auto" or "queue" to start a new turn there.`,
                }) }],
              });
            }
            if (state.steerMode === "reject") {
              return reply({
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ code: "thread_not_sendable", message: "busy" }) }],
              });
            }
            return reply({ structuredContent: { threadId: args.threadId, runId: state.currentRunId, delivery: "steered", read: true } });
          }
          if (args.mode === "restart") {
            if (state.noSteerableRun) {
              return reply({
                isError: true,
                content: [{ type: "text", text: JSON.stringify({
                  code: "ThreadManagementNoSteerableRunError",
                  message: `Thread ${args.threadId} has no running turn that can be restarted.`,
                }) }],
              });
            }
            state.currentRunId = "run_2";
            return reply({ structuredContent: { threadId: args.threadId, runId: "run_2", delivery: "restarted" } });
          }
          state.currentRunId = state.currentRunId || "run_1";
          return reply({ structuredContent: { threadId: args.threadId, runId: state.currentRunId, delivery: "queued" } });
        }
        if (name === "t3_thread_wait") {
          state.waits.push(args);
          await sleep(Math.min(Number(args.timeoutMs) || 20, state.waitHoldMs));
          if (args.runId === "run_1" && state.currentRunId === "run_2") {
            return reply({ structuredContent: { threadId: args.threadId, runId: "run_1", status: "interrupted", timedOut: false } });
          }
          if (state.pendingQuestion) {
            return reply({ structuredContent: { threadId: args.threadId, runId: args.runId, status: "running", timedOut: true } });
          }
          if (state.holdUntilInterrupt && !state.interrupted) {
            return reply({ structuredContent: { threadId: args.threadId, runId: args.runId, status: "running", timedOut: true } });
          }
          return reply({
            structuredContent: {
              threadId: args.threadId,
              runId: state.currentRunId,
              status: "completed",
              timedOut: false,
              output: args.untilDelegatedWorkSettled ? { ok: true } : undefined,
            },
          });
        }
        if (name === "t3_thread_read") {
          state.reads += 1;
          return reply({
            structuredContent: {
              thread: {
                threadId: state.threadId,
                status: state.pendingQuestion ? "waiting" : "completed",
                link: `${state.origin}/thr`,
                pendingRequestCount: state.pendingQuestion ? 1 : 0,
                itemCount: 2,
                runCount: 1,
                providerInstanceId: "grok",
                model: "grok-4.7",
                activeRunId: state.currentRunId,
                latestRunId: state.currentRunId,
              },
              items: [{ type: "assistant_message", text: state.pendingQuestion ? "need input" : "done from mcp" }],
              recentRuns: [{ runId: state.currentRunId, status: "completed", ordinal: 1 }],
            },
          });
        }
        if (name === "t3_thread_interrupt") {
          state.interrupts.push(args);
          state.interrupted = true;
          return reply({ structuredContent: { threadId: args.threadId, status: "interrupt_requested" } });
        }
        if (name === "t3_pending_request") {
          if (args.action === "list") return reply({ structuredContent: { requestIds: ["q1"] } });
          if (args.action === "read") return reply({ structuredContent: { questions: [{ id: "qq1" }] } });
          return reply({ structuredContent: { sequence: 1 } });
        }
      }
      return json(res, 400, { error: "unknown" });
    }

    res.writeHead(404);
    res.end("no");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      state.port = port;
      state.origin = `http://127.0.0.1:${port}`;
      resolve({
        state,
        server,
        async close() {
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function writeRuntime(homeDir, origin, port) {
  const dir = path.join(homeDir, ".t3", "userdata");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      origin,
      port,
      serverVersion: "0.1.16",
    })
  );
}

async function bootHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-mcp-hub-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN },
    withDeviceDaemon: false,
  });
  return {
    dir,
    rt,
    owner: new GatewayClient(rt.url, { token: OWNER_TOKEN }),
    async done() {
      await rt.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("resolveWorkerSteerMode 能力矩阵：T3 默认 none，MCP 就绪 native，resume 不再误绑 restart", () => {
  assert.equal(resolveWorkerSteerMode({ key: "t3", platform: "t3", resume_command: "t3 thread send {session}" }), "none");
  assert.equal(resolveWorkerSteerMode({ key: "t3", platform: "t3", t3_mcp_ready: true }), "native");
  assert.equal(resolveWorkerSteerMode({ platform: "t3", metadata: { native_transport: "t3-mcp" } }), "native");
  assert.equal(resolveWorkerSteerMode({ metadata: { native_transport: "t3-mcp" } }), "none");
  assert.equal(resolveWorkerSteerMode({ resume_command: "codex exec resume {session_id}" }), "restart");
  const enriched = enrichWorkerSyncEntry(
    { key: "t3", name: "T3", platform: "t3", command: "t3 thread start", resume_command: "t3 thread send {session}" },
    { t3McpStatus: { ready: false, reason: "not_authorized" } }
  );
  assert.equal(enriched.metadata.steer_mode, "none");
  assert.equal(enriched.metadata.t3_native_control.enabled, false);
  assert.equal(JSON.stringify(enriched).includes("access_token"), false);
  const ready = enrichWorkerSyncEntry(
    { key: "t3", name: "T3", platform: "t3", command: "t3 thread start", resume_command: "t3 thread send {session}" },
    { t3McpStatus: { ready: true, expires_at: Date.now() + 86400000 } }
  );
  assert.equal(ready.metadata.steer_mode, "native");
  assert.equal(ready.metadata.t3_native_control.enabled, true);
});

test("非设备节点 GET /api/v1/agents 的 steer_mode 固定为 none", async () => {
  const env = await bootHub();
  try {
    env.rt.store.createAgent({
      id: "cloud-t3",
      kind: "cloud",
      name: "cloud",
      role: "worker",
      platform: "t3",
      metadata: { steer_mode: "restart" },
    });
    const list = await env.owner.listAgents();
    const hit = list.agents.find((a) => a.id === "cloud-t3");
    assert.equal(hit.steer_mode, "none");
  } finally {
    await env.done();
  }
});

test("OAuth 2.1 + PKCE 全链路、0600 落盘、form revoke，且请求不含 Origin / token 不外泄", async () => {
  const mock = await startMockT3();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-cfg-"));
  writeRuntime(homeDir, mock.state.origin, mock.state.port);
  try {
    const result = await authorizeT3Mcp({
      configDir,
      homeDir,
      env: {},
      openBrowser: false,
      timeoutMs: 10_000,
      onAuthUrl: async (authUrl) => {
        const u = new URL(authUrl);
        const redirect = u.searchParams.get("redirect_uri");
        const state = u.searchParams.get("state");
        await fetch(`${redirect}?code=authcode&state=${encodeURIComponent(state)}`);
      },
    });
    assert.equal(result.ok, true);
    const authPath = path.join(configDir, "t3-mcp-auth.json");
    const st = fs.statSync(authPath);
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o777, 0o600);
    }
    const saved = JSON.parse(fs.readFileSync(authPath, "utf8"));
    assert.equal(saved.version, 2);
    const entries = Object.values(saved.credentials || {});
    assert.equal(entries.length, 1);
    assert.equal(entries[0].access_token, "tok_live_secret_abc");
    const status = inspectT3McpStatus({ configDir, homeDir, env: {} });
    assert.equal(status.ready, true);
    assert.equal("access_token" in status, false);

    const tokenReq = mock.state.requests.find((r) => r.path === "/oauth/mcp/token");
    assert.ok(tokenReq);
    assert.equal(String(tokenReq.headers.origin || ""), "");
    const mcpReqs = mock.state.requests.filter((r) => r.path.includes("oauth") || r.path.includes("well-known"));
    assert.ok(mcpReqs.every((r) => !r.headers.origin));

    const { runT3WorkersAuth } = await import("../src/cli/workers.mjs");
    const logs = [];
    await runT3WorkersAuth({
      configDir,
      homeDir,
      env: {},
      flags: { status: true, _: ["workers", "auth", "t3"] },
      io: { log: (m) => logs.push(String(m)) },
    });
    assert.equal(logs.join("\n").includes("tok_live_secret_abc"), false);

    await runT3WorkersAuth({
      configDir,
      homeDir,
      env: {},
      flags: { revoke: true, _: ["workers", "auth", "t3"] },
      io: { log() {} },
    });
    assert.equal(fs.existsSync(authPath), false);
    const revokeReq = mock.state.requests.find((r) => r.path === "/oauth/mcp/revoke");
    assert.ok(revokeReq);
    assert.equal(String(revokeReq.headers["content-type"] || "").includes("application/x-www-form-urlencoded"), true);
  } finally {
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("transport launch 携带 outputSchema，mid-turn steer 绝不携带", async () => {
  const mock = await startMockT3({ waitHoldMs: 30 });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-cfg-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-ws-"));
  mock.state.workspaceRoot = fs.realpathSync(workspace);
  writeRuntime(homeDir, mock.state.origin, mock.state.port);
  writeT3McpCredential(configDir, {
    base_dir: path.join(homeDir, ".t3"),
    access_token: "tok_live_secret_abc",
    client_id: "cli",
    issued_at: Date.now(),
    expires_at: Date.now() + 86400_000,
  });
  try {
    const transport = new T3McpTransport({ configDir, homeDir, env: {} });
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    const runPromise = transport.executeTask({
      task: { id: "tsk_schema" },
      promptText: "do work",
      workspaceDir: workspace,
      outputSchema: schema,
      timeoutSec: 10,
    });
    await waitFor(() => mock.state.launches === 1, { label: "launch schema" });
    assert.deepEqual(mock.state.lastLaunch.outputSchema, schema);
    await transport.steer("mid", { steerId: "s1" });
    const steerCall = mock.state.sends.find((s) => s.mode === "steer");
    assert.equal("outputSchema" in (steerCall || {}), false);
    await runPromise;
  } finally {
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("modelSelection 精确结构：instanceId/model 与布尔 option", () => {
  const sel = buildT3McpModelSelection({
    requestedModel: "codex/gpt-5",
    thinkingLevel: "high",
    modelCatalog: [{ id: "codex/gpt-5", thinking_key: "reasoningEffort", thinking_type: "select" }],
  });
  assert.deepEqual(sel, {
    instanceId: "codex",
    model: "gpt-5",
    options: [{ id: "reasoningEffort", value: "high" }],
  });
  const boolSel = buildT3McpModelSelection({
    requestedModel: "x/y",
    thinkingLevel: "on",
    modelCatalog: [{ id: "x/y", thinking_key: "thinking", thinking_type: "boolean" }],
  });
  assert.equal(boolSel.options[0].value, true);
});

async function bootMcpDaemon({ mock, homeDir, runner, heartbeatIntervalMs = 30 } = {}) {
  const env = await bootHub();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-dev-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-ws-"));
  mock.state.workspaceRoot = fs.realpathSync(workspace);
  writeRuntime(homeDir, mock.state.origin, mock.state.port);
  writeT3McpCredential(devDir, {
    base_dir: path.join(homeDir, ".t3"),
    access_token: "tok_live_secret_abc",
    scope: "orchestration:operate",
    client_id: "cli_test_1",
    issued_at: Date.now(),
    expires_at: Date.now() + 86400_000,
  });
  const devReg = await pairTestDevice(env.owner, { id: "mac-t3", name: "Mac T3", max_concurrent: 2 });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-t3",
    hubUrl: env.rt.url,
    token: devReg.token,
    heartbeatIntervalMs,
    pollTimeoutSec: 1,
    t3PulseIntervalMs: 30,
    homeDir,
    env: {},
    runner: runner || (async () => {
      throw new Error("CLI runner should not be used when T3 MCP is ready");
    }),
    inspectT3ThreadFn: async () => null,
  });
  saveWorkersJson(devDir, [{
    key: "t3",
    name: "T3",
    platform: "t3",
    command: "mock-t3 thread start --wait --json /tmp/ws -",
    resume_command: "mock-t3 thread send --wait --json {session} -",
    cwd: workspace,
    approval_policy: "never",
  }]);
  await daemon.syncNow();
  return {
    ...env,
    daemon,
    devDir,
    workspace,
    homeDir,
    async done() {
      await daemon.stop().catch(() => {});
      await env.done();
      fs.rmSync(devDir, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    },
  };
}

test("T3 MCP 执行：launch 即激活 pulse、outputSchema 不随 steer、native steer 只 launch 一次", async () => {
  const mock = await startMockT3({ waitHoldMs: 120, sse: true });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const env = await bootMcpDaemon({ mock, homeDir });
  try {
    const agents = await env.owner.listAgents();
    const t3 = agents.agents.find((a) => a.worker_key === "t3");
    assert.equal(t3.steer_mode, "native");
    assert.equal(JSON.stringify(agents).includes("tok_live_secret_abc"), false);

    const task = (await env.owner.dispatchTask({
      to: "mac-t3--t3",
      input_text: "read files slowly",
      model: "grok/grok-4.7",
    })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.launches === 1, { label: "launch" });
    await waitFor(() => env.rt.store.getTask(task.id).progress?.t3_pulse?.thread_id === mock.state.threadId, { label: "pulse" });
    assert.equal(mock.state.lastLaunch.modelSelection.instanceId, "grok");
    assert.equal(mock.state.lastLaunch.modelSelection.model, "grok-4.7");

    const steered = await env.owner.steerTask(task.id, { text: "stop reading and check version" });
    assert.equal(steered.steer_mode, "native");
    await waitFor(() => mock.state.sends.some((s) => s.mode === "auto"), { label: "steer send" });
    const steerCall = mock.state.sends.find((s) => s.mode === "auto");
    assert.equal("outputSchema" in steerCall, false);
    assert.equal("freshContext" in steerCall, false);

    await Promise.all([...env.daemon._activeTasks.values()]);
    const done = env.rt.store.getTask(task.id);
    assert.equal(done.state, "completed");
    assert.equal(mock.state.launches, 1);
    const doneTask = (await env.owner.getTask(task.id)).task;
    assert.equal(doneTask.receipt?.data?.steered_via, "native");
    assert.equal(JSON.stringify(done).includes("tok_live_secret_abc"), false);
    const mcpCalls = mock.state.requests.filter((r) => r.path === "/mcp");
    assert.ok(mcpCalls.every((r) => !r.headers.origin));
  } finally {
    await env.done();
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("steer 被拒后回退服务端 restart，忽略旧 run interrupted，且不二次 launch", async () => {
  const mock = await startMockT3({ steerMode: "reject", waitHoldMs: 60 });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const env = await bootMcpDaemon({ mock, homeDir });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-t3--t3", input_text: "long job" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.launches === 1, { label: "launch" });
    await env.owner.steerTask(task.id, { text: "change course" });
    await waitFor(() => mock.state.sends.some((s) => s.mode === "restart"), { label: "restart send" });
    await Promise.all([...env.daemon._activeTasks.values()]);
    const done = env.rt.store.getTask(task.id);
    assert.equal(done.state, "completed");
    assert.equal(mock.state.launches, 1);
    const doneTask = (await env.owner.getTask(task.id)).task;
    assert.equal(doneTask.receipt?.data?.steered_via, "restart");
  } finally {
    await env.done();
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("native 模式下 instruct 自动走 native_steer", async () => {
  const mock = await startMockT3({ waitHoldMs: 150 });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const env = await bootMcpDaemon({ mock, homeDir });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-t3--t3", input_text: "working" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.launches === 1, { label: "launch" });
    const ins = await env.owner.sendTaskInstruction(task.id, { text: "please note this" });
    assert.equal(ins.channel, "native_steer");
    await waitFor(() => mock.state.sends.some((s) => s.mode === "auto"), { label: "instruct steer" });
    await Promise.all([...env.daemon._activeTasks.values()]);
  } finally {
    await env.done();
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cancel 调用 t3_thread_interrupt(stop:true)，且不复用已 abort 的 hb.signal", async () => {
  const mock = await startMockT3({ waitHoldMs: 40 });
  mock.state.holdUntilInterrupt = true;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const env = await bootMcpDaemon({ mock, homeDir });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-t3--t3", input_text: "hang" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => mock.state.launches === 1, { label: "launch" });
    await env.owner.post(`/api/v1/tasks/${task.id}/cancel`, { reason: "stop now" });
    await waitFor(() => mock.state.interrupts.length > 0, { label: "interrupt" });
    assert.equal(mock.state.interrupts[0].stop, true);
    assert.equal(mock.state.interrupts[0].threadId, mock.state.threadId);
    await Promise.allSettled([...env.daemon._activeTasks.values()]);
  } finally {
    await env.done();
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("401 在 launch 前降级 steer_mode=none 并回退 CLI", async () => {
  const mock = await startMockT3({ forceUnauthorized: true });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  let cliRuns = 0;
  const env = await bootMcpDaemon({
    mock,
    homeDir,
    runner: async () => {
      cliRuns += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_cli", status: "completed", reply: "cli fallback" }), stderr: "" };
    },
  });
  try {
    const task = (await env.owner.dispatchTask({ to: "mac-t3--t3", input_text: "fallback" })).tasks[0];
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    assert.equal(cliRuns, 1);
    assert.equal(mock.state.launches, 0);
    await waitFor(async () => {
      const agents = await env.owner.listAgents();
      return agents.agents.find((a) => a.worker_key === "t3")?.steer_mode === "none";
    }, { label: "steer_mode none" });
    const done = env.rt.store.getTask(task.id);
    assert.equal(done.state, "completed");
  } finally {
    await env.done();
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("端口切换后自动重读 server-runtime.json", async () => {
  const mock1 = await startMockT3();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-home-"));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-cfg-"));
  writeRuntime(homeDir, mock1.state.origin, mock1.state.port);
  writeT3McpCredential(configDir, {
    base_dir: path.join(homeDir, ".t3"),
    access_token: "tok_live_secret_abc",
    client_id: "cli",
    issued_at: Date.now(),
    expires_at: Date.now() + 86400_000,
  });
  const transport = new T3McpTransport({ configDir, homeDir, env: {} });
  try {
    await transport.client.initialize();
    const firstOrigin = transport.client.origin;
    await mock1.close();
    const mock2 = await startMockT3();
    mock2.state.workspaceRoot = homeDir;
    writeRuntime(homeDir, mock2.state.origin, mock2.state.port);
    const listed = await transport.client.callTool("t3_project_list", { cursor: 0, limit: 100 });
    assert.ok(Array.isArray(listed.projects));
    assert.notEqual(transport.client.origin, firstOrigin);
    await mock2.close();
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("非流式本地 CLI 首轮无 session 的 restart 标记 cold_restart", async () => {
  const env = await bootHub();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cold-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cold-home-"));
  try {
    const devReg = await pairTestDevice(env.owner, { id: "mac-cold", name: "Cold", max_concurrent: 1 });
    let attempts = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-cold",
      hubUrl: env.rt.url,
      token: devReg.token,
      heartbeatIntervalMs: 25,
      homeDir,
      env: {},
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, hooks = {}) => {
        attempts += 1;
        if (attempts === 1) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 500);
            hooks.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return { code: 0, stdout: "partial without session", stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ reply: "cold restarted" }), stderr: "" };
      },
    });
    saveWorkersJson(devDir, [{
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "mock-codex {prompt}",
      resume_command: "mock-codex resume {session} {prompt}",
      approval_policy: "never",
    }]);
    await daemon.syncNow();
    const agents = await env.owner.listAgents();
    assert.equal(agents.agents.find((a) => a.worker_key === "codex")?.steer_mode, "restart");
    const task = (await env.owner.dispatchTask({ to: "mac-cold--codex", input_text: "first turn" })).tasks[0];
    await daemon.runOnce();
    await waitFor(() => attempts === 1, { label: "first run" });
    await env.owner.steerTask(task.id, { text: "correct now" });
    await Promise.all([...daemon._activeTasks.values()]);
    const done = env.rt.store.getTask(task.id);
    assert.equal(done.state, "completed");
    const doneTask = (await env.owner.getTask(task.id)).task;
    assert.equal(doneTask.receipt?.data?.steered_via, "cold_restart");
    await daemon.stop();
  } finally {
    await env.done();
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("ah doctor 对未授权 T3 给出 auth 提示且不打印 token", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-doc-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-doc-home-"));
  try {
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mode: "device", deviceId: "mac-t3" }));
    saveWorkersJson(configDir, [{
      key: "t3",
      name: "T3",
      platform: "t3",
      command: "t3 thread start --wait --json -",
      enabled: true,
    }]);
    const logs = [];
    await runDoctor({
      configDir,
      homeDir,
      env: {},
      whichFn: (bin) => (bin === "t3" ? "/mock/t3" : null),
      probeT3Fn: async () => ({ ok: true }),
      io: { log: (m) => logs.push(String(m)) },
    });
    const text = logs.join("\n");
    assert.ok(text.includes("ah workers auth t3"));
    assert.equal(text.includes("tok_live_secret"), false);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("CLI help 包含 workers auth t3 与 headless 参数", async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, "bin/ah.mjs"), "--help", "--all"]);
  assert.ok(stdout.includes("auth t3"));
  assert.ok(stdout.includes("--access"));
  assert.ok(stdout.includes("--no-browser"));
});

test("Issue #202: Headless 正常全链路（不调 onAuthUrl、请求体与无 Origin 校验、0600 落盘、method=headless）", async () => {
  const mock = await startMockT3();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-hl-home-"));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-hl-cfg-"));
  writeRuntime(homeDir, mock.state.origin, mock.state.port);
  try {
    let onAuthUrlCalled = false;
    let fallbackCalled = false;
    let revokeCalled = false;
    const result = await authorizeT3Mcp({
      configDir,
      homeDir,
      env: {},
      authMode: "auto",
      access: "auto",
      openBrowser: false,
      timeoutMs: 10_000,
      mintPairingCodeFn: async () => ({ id: "pair_ok_1", credential: "PAIR_CRED_SECRET_1" }),
      revokePairingCodeFn: async () => { revokeCalled = true; },
      onFallback: () => { fallbackCalled = true; },
      onAuthUrl: () => { onAuthUrlCalled = true; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, "headless");
    assert.equal(result.access, "auto");
    assert.equal(onAuthUrlCalled, false);
    assert.equal(fallbackCalled, false);
    assert.equal(revokeCalled, false);

    assert.equal(mock.state.decisions.length, 1);
    const dec = mock.state.decisions[0];
    assert.equal(dec.headers.origin, undefined);
    assert.equal(dec.headers.cookie, undefined);
    assert.equal(dec.headers.authorization, undefined);
    assert.equal(String(dec.headers["content-type"] || "").includes("application/json"), true);
    assert.equal(String(dec.headers.accept || "").includes("application/json"), true);
    assert.equal(dec.body.authorization.response_type, "code");
    assert.equal(dec.body.authorization.client_id, "cli_test_1");
    assert.equal(dec.body.authorization.code_challenge_method, "S256");
    assert.equal(dec.body.authorization.resource, `${mock.state.origin}/mcp`);
    assert.equal(dec.body.decision._tag, "pairing-code");
    assert.equal(dec.body.decision.access, "auto");
    assert.equal(dec.body.decision.code, "PAIR_CRED_SECRET_1");

    const tokenReq = mock.state.requests.find((r) => r.path === "/oauth/mcp/token");
    assert.ok(tokenReq);
    const form = new URLSearchParams(tokenReq.body);
    assert.equal(form.get("code"), "headless_code_1");
    const expectedChallenge = crypto.createHash("sha256").update(form.get("code_verifier")).digest("base64url");
    assert.equal(dec.body.authorization.code_challenge, expectedChallenge);

    const authPath = path.join(configDir, "t3-mcp-auth.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
    }
    const saved = JSON.parse(fs.readFileSync(authPath, "utf8"));
    assert.equal(saved.version, 2);
    assert.equal(Object.values(saved.credentials)[0].access_token, "tok_live_secret_abc");
  } finally {
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test("Issue #202: workers.json 自定义 --base-dir（含空格）精确透传至 t3 auth pairing create 且 shell:false", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-space-"));
  const customBase = path.join(root, "my t3 base");
  fs.mkdirSync(customBase, { recursive: true });
  const calls = [];
  const fakeSpawn = (file, args, options) => {
    calls.push({ file, args, options });
    const listeners = {};
    const stdoutListeners = {};
    const child = {
      stdout: { on: (ev, fn) => { stdoutListeners[ev] = fn; } },
      stderr: { on: () => {} },
      on: (ev, fn) => { listeners[ev] = fn; },
      kill: () => {},
    };
    queueMicrotask(() => {
      stdoutListeners.data?.(Buffer.from(JSON.stringify({ id: "pair_42", credential: "cred_xyz" })));
      listeners.close?.(0);
    });
    return child;
  };
  try {
    const worker = { key: "t3", platform: "t3", command: `/custom/bin/t3 thread start --base-dir "${customBase}" --wait --json -` };
    assert.equal(resolveT3CliBinary({ worker, platform: "darwin" }).file, "/custom/bin/t3");
    assert.equal(resolveT3CliBinary({ command: "/override/t3 up", worker, platform: "darwin" }).file, "/override/t3");
    assert.equal(resolveT3CliBinary({ platform: "darwin" }).file, "t3");

    const minted = await mintT3PairingCode({ worker, platform: "darwin", spawnFn: fakeSpawn });
    assert.equal(minted.id, "pair_42");
    assert.equal(minted.credential, "cred_xyz");
    assert.equal(minted.base_dir, path.resolve(customBase));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "/custom/bin/t3");
    assert.equal(calls[0].options.shell, false);
    assert.deepEqual(calls[0].args, [
      "auth",
      "pairing",
      "create",
      "--base-dir",
      path.resolve(customBase),
      "--ttl",
      "5m",
      "--label",
      "a2a-hub",
      "--json",
    ]);

    const rev = await revokeT3PairingCode("pair_42", { worker, platform: "darwin", spawnFn: fakeSpawn });
    assert.equal(rev.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.shell, false);
    assert.deepEqual(calls[1].args, ["auth", "pairing", "revoke", "pair_42", "--base-dir", path.resolve(customBase)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #202: authMode=auto 在 mint 失败及 /oauth/mcp/decision 返回 404/403/500 时回退浏览器并 revoke 配对码", async () => {
  // 1) mintPairingCodeFn 失败
  {
    const mock = await startMockT3();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-fb-mint-h-"));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-fb-mint-c-"));
    writeRuntime(homeDir, mock.state.origin, mock.state.port);
    try {
      const fallbacks = [];
      const result = await authorizeT3Mcp({
        configDir,
        homeDir,
        env: {},
        authMode: "auto",
        openBrowser: false,
        timeoutMs: 10_000,
        mintPairingCodeFn: async () => {
          throw new Error("t3 CLI 未找到");
        },
        onFallback: (reason) => fallbacks.push(reason),
        onAuthUrl: async (authUrl) => {
          const u = new URL(authUrl);
          await fetch(`${u.searchParams.get("redirect_uri")}?code=browser_code_mint&state=${encodeURIComponent(u.searchParams.get("state"))}`);
        },
      });
      assert.equal(result.ok, true);
      assert.equal(result.method, "browser");
      assert.equal("access" in result, false);
      assert.equal(fallbacks.length, 1);
      assert.equal(mock.state.requests.filter((r) => r.path === "/oauth/mcp/register").length, 1);
    } finally {
      await mock.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }

  // 2) /oauth/mcp/decision 返回 404 / 403 / 500：复用同一套 clientId/redirectUri/state 且调用 revokePairingCodeFn(id)
  for (const status of [404, 403, 500]) {
    const rawSecretBody = `raw_error_body_${status}_LEAK_CHECK`;
    const mock = await startMockT3({
      decisionHandler: (_req, res) => {
        res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(rawSecretBody);
      },
    });
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-t3-fb-${status}-h-`));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-t3-fb-${status}-c-`));
    writeRuntime(homeDir, mock.state.origin, mock.state.port);
    try {
      const revoked = [];
      const fallbacks = [];
      let browserUrl = null;
      const result = await authorizeT3Mcp({
        configDir,
        homeDir,
        env: {},
        authMode: "auto",
        openBrowser: false,
        timeoutMs: 10_000,
        mintPairingCodeFn: async () => ({ id: `pair_${status}`, credential: `CRED_SECRET_${status}` }),
        revokePairingCodeFn: async (id) => { revoked.push(id); },
        onFallback: (reason) => fallbacks.push(reason),
        onAuthUrl: async (authUrl) => {
          browserUrl = new URL(authUrl);
          await fetch(
            `${browserUrl.searchParams.get("redirect_uri")}?code=browser_code_${status}&state=${encodeURIComponent(browserUrl.searchParams.get("state"))}`
          );
        },
      });
      assert.equal(result.ok, true);
      assert.equal(result.method, "browser");
      assert.deepEqual(revoked, [`pair_${status}`], `HTTP ${status} 必须撤销未消费配对码`);
      assert.equal(fallbacks.length, 1);
      assert.equal(fallbacks[0].includes(rawSecretBody), false, "onFallback 不得包含原始响应体");
      assert.equal(fallbacks[0].includes(`CRED_SECRET_${status}`), false, "onFallback 不得包含配对码");
      // 确认浏览器回退复用了同一套 register/clientId/redirectUri/state
      assert.equal(mock.state.requests.filter((r) => r.path === "/oauth/mcp/register").length, 1);
      const decAuth = mock.state.decisions[0].body.authorization;
      assert.equal(browserUrl.searchParams.get("client_id"), decAuth.client_id);
      assert.equal(browserUrl.searchParams.get("redirect_uri"), decAuth.redirect_uri);
      assert.equal(browserUrl.searchParams.get("state"), decAuth.state);
      assert.equal(browserUrl.searchParams.get("code_challenge"), decAuth.code_challenge);
    } finally {
      await mock.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }
});

test("Issue #202: --access 白名单、--browser/--no-browser 互斥与 flag 解析不吞位置参数", async () => {
  assert.deepEqual([...T3_MCP_ACCESS_LEVELS], ["full-access", "auto", "approval-required"]);
  assert.equal(normalizeT3McpAccess(undefined), "full-access");
  assert.equal(normalizeT3McpAccess(""), "full-access");
  assert.equal(normalizeT3McpAccess("auto"), "auto");
  assert.equal(normalizeT3McpAccess("APPROVAL-REQUIRED"), "approval-required");
  assert.throws(() => normalizeT3McpAccess("read-only"), /不支持的 T3 MCP 权限档位/);
  assert.throws(() => normalizeT3McpAccess("admin"), /不支持的 T3 MCP 权限档位/);

  const parsed1 = parseSimpleFlags(["workers", "auth", "--no-browser", "t3"]);
  assert.equal(parsed1["no-browser"], true);
  assert.deepEqual(parsed1._, ["workers", "auth", "t3"]);
  const parsed2 = parseSimpleFlags(["workers", "auth", "--browser", "t3"]);
  assert.equal(parsed2.browser, true);
  assert.deepEqual(parsed2._, ["workers", "auth", "t3"]);

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-flags-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-flags-h-"));
  try {
    await assert.rejects(
      () => runT3WorkersAuth({ configDir, homeDir, env: {}, flags: { browser: true, "no-browser": true, _: ["workers", "auth", "t3"] } }),
      /--browser 与 --no-browser 不能同时使用/
    );
    await assert.rejects(
      () => runT3WorkersAuth({ configDir, homeDir, env: {}, flags: { access: "read-only", _: ["workers", "auth", "t3"] } }),
      /read-only/
    );
    await assert.rejects(
      () => runT3WorkersAuth({ configDir, homeDir, env: {}, flags: { access: true, _: ["workers", "auth", "t3"] } }),
      /--access 需要指定权限档位/
    );
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Issue #202: CLI 文案回归（移除 t3 pair，改为 t3 auth pairing create 并说明仅本机回环）", async () => {
  const mock = await startMockT3({
    decisionHandler: (_req, res) => {
      res.writeHead(404);
      res.end("not found");
    },
  });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-msg-h-"));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-t3-msg-c-"));
  writeRuntime(homeDir, mock.state.origin, mock.state.port);
  try {
    const logs = [];
    await runT3WorkersAuth({
      configDir,
      homeDir,
      env: {},
      openBrowser: false,
      timeoutMs: 10_000,
      flags: { _: ["workers", "auth", "t3"] },
      io: { log: (m) => logs.push(String(m)) },
      mintPairingCodeFn: async () => ({ id: "pair_msg", credential: "PAIR_MSG_SECRET" }),
      revokePairingCodeFn: async () => {},
      onAuthUrl: async (authUrl) => {
        const u = new URL(authUrl);
        await fetch(`${u.searchParams.get("redirect_uri")}?code=cb_ok&state=${encodeURIComponent(u.searchParams.get("state"))}`);
      },
    });
    const output = logs.join("\n");
    assert.equal(output.includes("t3 pair"), false, "不得再输出误导文案 t3 pair");
    assert.ok(output.includes("t3 auth pairing create --base-dir"), output);
    assert.ok(output.includes("127.0.0.1"), output);
    assert.ok(output.includes("Tailscale"), output);
    assert.ok(output.includes("T3 Connect"), output);
    assert.equal(output.includes("PAIR_MSG_SECRET"), false);
    assert.equal(output.includes("tok_live_secret_abc"), false);
  } finally {
    await mock.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

function createIssue217Transport(handlers = {}) {
  const calls = [];
  const client = {
    async callTool(name, args = {}) {
      calls.push({ name, args });
      if (handlers[name]) return await handlers[name](args, calls);
      if (name === "t3_project_list") return { projects: [{ id: "proj_1", workspaceRoot: "/tmp/ws-217" }], nextCursor: null };
      if (name === "t3_thread_launch") return { threadId: "thr_217", runId: "run_1", projectId: args.projectId };
      if (name === "t3_thread_interrupt") return { threadId: args.threadId, status: "interrupt_requested" };
      if (name === "t3_pending_request") return { requestIds: [] };
      throw new Error(`unexpected tool: ${name}`);
    },
  };
  return { client, calls, transport: new T3McpTransport({ client }) };
}

function deferred() {
  let resolve;
  return { promise: new Promise((r) => { resolve = r; }), resolve };
}

const w217 = (extra = {}) => ({ threadId: "thr_217", runId: "run_1", status: "completed", timedOut: false, ...extra });
const m217 = (type, text, runId) => ({ type, text, ...(runId ? { runId } : {}) });

async function runIssue217Case({ id, wait1 = w217(), settled, items = [], threadStatus = "completed", latestRunId = "run_2", outputSchema }) {
  const { transport } = createIssue217Transport({
    t3_thread_wait: async (args) => (args.untilDelegatedWorkSettled ? settled : wait1),
    t3_thread_read: async () => ({
      thread: { threadId: "thr_217", status: threadStatus, link: "http://127.0.0.1/thr_217", latestRunId },
      items,
    }),
  });
  const res = await transport.executeTask({
    task: { id },
    promptText: "create pr",
    workspaceDir: "/tmp/ws-217",
    ...(outputSchema ? { outputSchema } : {}),
    timeoutSec: 5,
  });
  return { res, payload: JSON.parse(res.stdout), transport };
}

test("Issue #217: settle 真实返回结构、权威 output 优先级、失败不带旧输出、无 resultRun 兼容与 waiting 状态", async () => {
  const cases = [
    {
      name: "t3_0_1_17_top_output_and_final_pr_reply",
      wait1: w217(),
      settled: w217({
        output: { prUrl: "https://github.com/o/r/pull/217" },
        resultRun: { runId: "run_2", status: "completed" },
      }),
      items: [
        m217("assistant_message", "已派子Agent", "run_1"),
        m217("assistant_message", "PR https://github.com/o/r/pull/217", "run_2"),
      ],
      outputSchema: { type: "object" },
      expect: {
        code: 0,
        runId: "run_2",
        status: "completed",
        reply: "PR https://github.com/o/r/pull/217",
        output: { prUrl: "https://github.com/o/r/pull/217" },
      },
    },
    {
      name: "result_run_output_overrides_top_output",
      wait1: w217({ output: { stage: "delegated" } }),
      settled: w217({
        output: { prUrl: "https://github.com/o/r/pull/old" },
        resultRun: { runId: "run_2", status: "completed", output: { prUrl: "https://github.com/o/r/pull/new" } },
      }),
      items: [m217("assistant_message", "首轮进度", "run_1"), m217("assistant_message", "最终 PR 已创建", "run_2")],
      expect: { code: 0, runId: "run_2", status: "completed", reply: "最终 PR 已创建", output: { prUrl: "https://github.com/o/r/pull/new" } },
    },
    {
      name: "switch_without_output_drops_old_completed_run_output",
      wait1: w217({ output: { stage: "delegated" } }),
      settled: w217({ resultRun: { runId: "run_2", status: "completed" } }),
      items: [m217("assistant_message", "首轮进度", "run_1"), m217("assistant_message", "PR #9", "run_2")],
      expect: { code: 0, runId: "run_2", status: "completed", reply: "PR #9", noOutput: true },
    },
    {
      name: "switch_failed_drops_old_output_and_reads_final_error",
      wait1: w217({ output: { stage: "run1" } }),
      settled: w217({ output: { stage: "run1" }, error: "STALE_RUN1_ERR", resultRun: { runId: "run_2", status: "failed" } }),
      items: [m217("assistant_message", "已派子Agent", "run_1"), m217("error", "boom", "run_2")],
      threadStatus: "failed",
      expect: { code: 1, runId: "run_2", status: "failed", reply: undefined, error: "boom", stderr: "boom", noOutput: true },
    },
    {
      name: "switch_failed_prefers_result_run_error_over_top_error",
      wait1: w217({ output: { stage: "delegated" } }),
      settled: w217({ error: "STALE", output: { stale: true }, resultRun: { runId: "run_2", status: "failed", error: "PR creation failed" } }),
      items: [m217("assistant_message", "首轮进度", "run_1"), m217("error", "首轮旧错误", "run_1")],
      threadStatus: "failed",
      expect: { code: 1, runId: "run_2", status: "failed", reply: undefined, error: "PR creation failed", stderr: "PR creation failed", noOutput: true },
    },
    {
      name: "switch_failed_does_not_leak_top_error_from_old_run",
      settled: w217({ status: "failed", error: "STALE FAILED", resultRun: { runId: "run_2", status: "failed" } }),
      items: [m217("assistant_message", "首轮", "run_1")],
      threadStatus: "failed",
      expect: { code: 1, runId: "run_2", status: "failed", reply: undefined, error: undefined, stderr: "failed", noOutput: true },
    },
    {
      name: "legacy_without_result_run_uses_completed_run_output",
      wait1: w217({ output: { legacy: true } }),
      settled: w217(),
      items: [m217("assistant_message", "legacy reply")],
      expect: { code: 0, runId: "run_1", status: "completed", reply: "legacy reply", output: { legacy: true } },
    },
    {
      name: "legacy_assistant_message_without_run_id",
      settled: w217({ resultRun: { runId: "run_2", status: "completed" } }),
      items: [m217("assistant_message", "首轮进度", "run_1"), m217("assistant_message", "最终PR（无runId）")],
      expect: { code: 0, runId: "run_2", status: "completed", reply: "最终PR（无runId）", noOutput: true },
    },
    {
      name: "switch_needs_input",
      settled: w217({ error: "STALE", resultRun: { runId: "run_2", status: "needs_input" } }),
      items: [m217("assistant_message", "首轮进度", "run_1"), m217("assistant_message", "请确认目标分支", "run_2")],
      threadStatus: "waiting",
      expect: { code: 2, needsInput: true, runId: "run_2", status: "waiting", reply: "请确认目标分支", error: undefined, noOutput: true },
    },
  ];

  for (const tc of cases) {
    const { res, payload, transport } = await runIssue217Case({ id: `tsk_217_${tc.name}`, ...tc });
    assert.equal(res.code, tc.expect.code, tc.name);
    assert.equal(Boolean(res.needsInput), Boolean(tc.expect.needsInput), tc.name);
    assert.equal(payload.runId, tc.expect.runId, tc.name);
    assert.equal(transport.currentRunId, tc.expect.runId, tc.name);
    assert.equal(payload.status, tc.expect.status, tc.name);
    assert.equal(payload.reply, tc.expect.reply, tc.name);
    if ("error" in tc.expect) assert.equal(payload.error, tc.expect.error, tc.name);
    if ("stderr" in tc.expect) assert.equal(res.stderr, tc.expect.stderr, tc.name);
    if (tc.expect.noOutput) assert.equal("output" in payload, false, tc.name);
    else if ("output" in tc.expect) assert.deepEqual(payload.output, tc.expect.output, tc.name);
  }
});

test("Issue #217 / PR1: settling 与普通完成共享后续 run 消费（不漏等 queued），且 restart 切轮后忽略过时结果继续等", async () => {
  // 1) settle 超时期间收到 queued 纠偏：先继续 settle(run_1) 直到委派完成，随后消费未结算的 run_q
  {
    const log = [];
    let settleCalls = 0;
    let childDone = false;
    let transport;
    ({ transport } = createIssue217Transport({
      t3_thread_send: async (args) => ({ threadId: args.threadId, runId: "run_q", delivery: "queued" }),
      t3_thread_wait: async (args) => {
        log.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
        if (!args.untilDelegatedWorkSettled) return w217({ runId: args.runId });
        settleCalls += 1;
        if (settleCalls === 1) {
          const s = await transport.steer("补充", { steerId: "q1" });
          assert.equal(s.delivered, true);
          assert.equal(s.via, "queued");
          return w217({ timedOut: true });
        }
        if (args.runId === "run_1") {
          childDone = true;
          return w217({ output: { prUrl: "https://github.com/o/r/pull/9" }, resultRun: { runId: "run_3", status: "completed" } });
        }
        return w217({ output: { prUrl: "https://github.com/o/r/pull/10" }, resultRun: { runId: "run_q", status: "completed" } });
      },
      t3_thread_read: async () => ({
        thread: { threadId: "thr_217", status: "completed" },
        items: [
          m217("assistant_message", "已派子Agent", "run_1"),
          ...(childDone ? [m217("assistant_message", "PR #9", "run_3")] : []),
          m217("assistant_message", "收到补充 PR #10", "run_q"),
        ],
      }),
    }));
    const payload = JSON.parse((await transport.executeTask({ task: { id: "tsk_217_q_timeout" }, promptText: "p", workspaceDir: "/tmp/ws-217", timeoutSec: 5 })).stdout);
    assert.equal(childDone, true);
    assert.deepEqual(log, ["wait(run_1)", "settle(run_1)", "settle(run_1)", "wait(run_q)", "settle(run_q)"]);
    assert.equal(payload.runId, "run_q");
    assert.equal(payload.reply, "收到补充 PR #10");
    assert.deepEqual(payload.output, { prUrl: "https://github.com/o/r/pull/10" });
  }

  // 2) settle 返回 completed 时已有未结算 queued：继续等待并消费 run_q
  {
    const log = [];
    let transport;
    ({ transport } = createIssue217Transport({
      t3_thread_send: async (args) => ({ threadId: args.threadId, runId: "run_q", delivery: "queued" }),
      t3_thread_wait: async (args) => {
        log.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
        if (!args.untilDelegatedWorkSettled) return w217({ runId: args.runId });
        if (args.runId === "run_1") {
          await transport.steer("补充", { steerId: "q2" });
          return w217({ output: { pr: 9 }, resultRun: { runId: "run_2", status: "completed" } });
        }
        return w217({ output: { pr: 10 }, resultRun: { runId: "run_q", status: "completed" } });
      },
      t3_thread_read: async () => ({
        thread: { threadId: "thr_217", status: "completed" },
        items: [m217("assistant_message", "PR #9", "run_2"), m217("assistant_message", "收到补充", "run_q")],
      }),
    }));
    const payload = JSON.parse((await transport.executeTask({ task: { id: "tsk_217_q_done" }, promptText: "p", workspaceDir: "/tmp/ws-217", timeoutSec: 5 })).stdout);
    assert.deepEqual(log, ["wait(run_1)", "settle(run_1)", "wait(run_q)", "settle(run_q)"]);
    assert.equal(payload.runId, "run_q");
    assert.equal(payload.reply, "收到补充");
    assert.deepEqual(payload.output, { pr: 10 });
  }

  // 3) settling 期间发生 restart（分别覆盖 settle 返回完成与返回超时）：忽略旧 run_1 结果并继续等 run_s
  for (const staleTimedOut of [false, true]) {
    const entered = deferred();
    const gate = deferred();
    const log = [];
    const { transport } = createIssue217Transport({
      t3_thread_send: async (args) => {
        if (args.mode === "steer") throw Object.assign(new Error("busy"), { code: "thread_not_sendable" });
        return { threadId: args.threadId, runId: "run_s", delivery: "restarted" };
      },
      t3_thread_wait: async (args) => {
        log.push(`${args.untilDelegatedWorkSettled ? "settle" : "wait"}(${args.runId})`);
        if (args.runId === "run_1" && args.untilDelegatedWorkSettled) {
          entered.resolve();
          await gate.promise;
          return staleTimedOut ? w217({ timedOut: true }) : w217({ resultRun: { runId: "run_2", status: "completed" } });
        }
        return w217({
          runId: args.runId,
          ...(args.untilDelegatedWorkSettled ? { resultRun: { runId: "run_s", status: "completed" } } : {}),
        });
      },
      t3_thread_read: async () => ({
        thread: { threadId: "thr_217", status: "completed" },
        items: [m217("assistant_message", "旧PR", "run_2"), m217("assistant_message", "纠偏后PR", "run_s")],
      }),
    });
    const runPromise = transport.executeTask({ task: { id: `tsk_217_rst_${staleTimedOut}` }, promptText: "p", workspaceDir: "/tmp/ws-217", timeoutSec: 5 });
    await entered.promise;
    const s = await transport.steer("改", { steerId: `r_${staleTimedOut}` });
    assert.equal(s.delivered, true);
    assert.equal(s.via, "restart");
    gate.resolve();
    const payload = JSON.parse((await runPromise).stdout);
    assert.deepEqual(log, ["wait(run_1)", "settle(run_1)", "wait(run_s)", "settle(run_s)"]);
    assert.equal(payload.runId, "run_s");
    assert.equal(payload.reply, "纠偏后PR");
  }
});

test("Issue #228: 混合格式不取无归属答复、错误和兜底，保留纯旧版回读", async () => {
  const own = m217("assistant_message", "本轮答复", "run_1");
  const unknown = m217("assistant_message", "归属不明");
  const { payload } = await runIssue217Case({ id: "mixed", settled: w217(), items: [own, unknown] });
  assert.equal(payload.reply, "本轮答复");
  const failed = w217({ status: "failed" });
  const { res } = await runIssue217Case({
    id: "failed-mixed", wait1: failed, settled: failed,
    items: [own, unknown, m217("error", "归属不明"), m217("warning", "归属不明")],
  });
  assert.equal(res.code, 1);
  assert.doesNotMatch(res.stdout + res.stderr, /归属不明/);
  const { payload: legacy } = await runIssue217Case({ id: "legacy", latestRunId: "run_1", settled: w217(), items: [unknown] });
  assert.equal(legacy.reply, "归属不明");
  const other = await runIssue217Case({ id: "old-other", settled: w217(), items: [m217("assistant_message", "其他轮", "run_2"), unknown] });
  assert.equal(other.payload.reply, undefined);
});
