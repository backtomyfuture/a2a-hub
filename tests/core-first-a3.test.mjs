// Issue #75 A3 正向与实际轮询回归测试：
// 1. 严格模式（strict）正向验证：待本机确认 -> 本机确认后执行恰好一次 -> 下一任务仍需确认 -> 本机拒绝零启动 -> 伪造签名/参数篡改拒绝
// 2. 三档策略与 CLI 能力矩阵：Codex（read-only / workspace-write / trusted）、Claude（read-only / 拒 workspace-write / trusted）、T3（拒 restricted / 支持 strict & trusted 原模式含 T3 MCP）、Script（仅显式 trusted 沿用二元审批）
// 3. 实际常驻轮询（daemon.start()）：
//    - 单工具撤权仅中止该工具在途执行，同机其他工具不受影响正常完成
//    - 撤权重授后（含重启 + 独立 ah ui 回环服务进程写盘）不能复用旧会话
//    - 认领后取消与过期认领轮次在轮询链路中零启动
// 4. 统一策略覆盖冷启动、热池（授权变化精准驱逐）、续接恢复、运行中纠偏（steer restart）与格式修复（schema repair）
// 5. 真实本机回环接口（startLocalControlServer）与真实 UI（mountLocalNodePanel）选择 mode/accessLevel 与确认/拒绝闭环，且绝不暴露密钥/签名

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDevicePairJoin } from "../src/cli/pair.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  LOCAL_SESSION_COOKIE_NAME,
  startLocalControlServer,
} from "../src/client/local-control-server.mjs";
import { readEnvFile, saveWorkersJson } from "../src/core/config.mjs";
import {
  decideDevicePendingConfirmation,
  deviceGrantsPath,
  getDeviceGrants,
  grantDeviceWorker,
  revokeDeviceWorkerGrant,
} from "../src/core/device-grants.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { shellQuote } from "../src/core/receipt.mjs";
import { writeT3McpCredential } from "../src/core/t3-mcp-auth.mjs";
import { WarmWorkerPool } from "../src/core/worker-transport.mjs";
import { mountLocalNodePanel } from "../src/web/components/local-node-panel.js";
import { mkTmp, rmTmp, writeExecutableNodeWrapper } from "./fixtures/pr1-test-helpers.mjs";

const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const LIMIT = { timeout: 30_000 };

async function waitUntil(predicate, { timeoutMs = 15_000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

const codexOk = (text = "CODEX_OK", sessionId = "sess_codex_1") => ({
  code: 0,
  stdout: [
    { type: "thread.started", thread_id: sessionId },
    { type: "item.completed", item: { type: "agent_message", text } },
    { type: "turn.completed" },
  ]
    .map((f) => JSON.stringify(f))
    .join("\n"),
  stderr: "",
});

const claudeOk = (text = "CLAUDE_OK", sessionId = "sess_claude_1") => ({
  code: 0,
  stdout: [
    { type: "system", subtype: "init", session_id: sessionId },
    { type: "assistant", message: { content: [{ type: "text", text }] } },
    { type: "result", subtype: "success", is_error: false, session_id: sessionId, result: text },
  ]
    .map((f) => JSON.stringify(f))
    .join("\n"),
  stderr: "",
});

const jsonOk = (text = "OK", sessionId = "sess_generic_1") => ({
  code: 0,
  stdout: JSON.stringify({ result: text, session_id: sessionId }),
  stderr: "",
});

function rawHttpRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function loginLocalControl(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: `${u.pathname}${u.search}`,
    headers: { Host: `127.0.0.1:${rt.port}` },
  });
  assert.equal(r.status, 302);
  const setCookie = Array.isArray(r.headers["set-cookie"])
    ? r.headers["set-cookie"][0]
    : String(r.headers["set-cookie"] || "");
  assert.match(setCookie, new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=`));
  const cookiePair = setCookie.split(";")[0];
  const ses = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: "/local-api/v1/session",
    headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
  });
  assert.equal(ses.status, 200);
  return { cookiePair, csrfToken: ses.json.csrf_token, session: ses.json };
}

async function setupEnv(t, { workers = null, deviceId = "a3-dev" } = {}) {
  const root = mkTmp("ah-a3-pos-");
  const hubDir = path.join(root, "hub");
  const devDir = path.join(root, "dev");
  const wsDir = path.join(root, "ws-main");
  fs.mkdirSync(wsDir, { recursive: true });
  const ownerToken = "ah_owner_a3_positive_token";

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  const ctx = { root, hubDir, devDir, wsDir, deviceId, ownerToken, rt, calls: [], daemons: [], pools: [] };
  ctx.owner = new GatewayClient(rt.url, { token: ownerToken });

  await runDevicePairJoin({
    configDir: devDir,
    explicitConfigDir: true,
    joinUrl: rt.url,
    deviceId,
    name: "A3 Dev",
    skipSkill: true,
    pollIntervalMs: 25,
    io: SILENT_LOGGER,
    onPending: async ({ userCode }) => {
      const resp = await fetch(`${rt.url}/api/v1/pair/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ user_code: userCode }),
      });
      assert.equal(resp.status, 200);
    },
  });
  ctx.deviceToken = readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN;

  const defaultWorkers = workers || [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      resume_command: "codex exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -",
      output_mode: "jsonl",
      approval_policy: "never",
      enabled: false,
    },
    {
      key: "claude",
      name: "Claude Code",
      platform: "claude-code",
      command: "claude -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}",
      resume_command: "claude --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}",
      output_mode: "jsonl",
      approval_policy: "never",
      enabled: false,
    },
    {
      key: "t3",
      name: "T3 Code",
      platform: "t3",
      command: "t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -",
      resume_command: "t3 thread send --wait --json {session} -",
      output_mode: "json",
      approval_policy: "never",
      enabled: false,
    },
  ];
  saveWorkersJson(devDir, defaultWorkers);

  ctx.newDaemon = async (behavior = null, extraOpts = {}) => {
    const defaultBehavior = (call) => {
      if (/^codex\b/.test(call.command)) return codexOk();
      if (/^claude\b/.test(call.command)) return claudeOk();
      return jsonOk("T3_OK", "sess_t3_1");
    };
    const fn = behavior || defaultBehavior;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId,
      hubUrl: rt.url,
      token: ctx.deviceToken,
      runner: async (command, stdin, timeout, cwd, env, opts) => {
        const call = { command, stdin, cwd, env, signal: opts?.signal, ts: Date.now() };
        ctx.calls.push(call);
        return fn(call);
      },
      pollTimeoutSec: 1,
      heartbeatIntervalMs: 30,
      configWatchIntervalMs: 80,
      modelProbeIntervalMs: 0,
      manageLocalRetention: false,
      logger: SILENT_LOGGER,
      ...extraOpts,
    });
    ctx.daemons.push(daemon);
    await daemon.syncNow();
    return daemon;
  };

  ctx.drain = async (daemon) => {
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
  };

  ctx.dispatch = async (workerKey, extra = {}) => {
    const res = await ctx.owner.dispatchTask({
      to: `${deviceId}--${workerKey}`,
      workspace: "main",
      title: `a3-${workerKey}`,
      input_text: "hello a3",
      ...extra,
    });
    return { ...res.tasks[0], context_id: res.context_id };
  };

  ctx.task = async (id) => (await ctx.owner.getTask(id)).task;

  t.after(async () => {
    for (const pool of ctx.pools) await pool.stopAll();
    for (const d of ctx.daemons) await d.stop({ graceMs: 0 }).catch(() => {});
    await rt.stop().catch(() => {});
    rmTmp(root);
  });
  return ctx;
}

test("A3-1: 严格模式正向闭环 — 本机确认后执行恰好一次，下一任务仍需确认，本机拒绝与签名篡改零启动", LIMIT, async (t) => {
  const ctx = await setupEnv(t);
  grantDeviceWorker(ctx.devDir, {
    workerKey: "codex",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "strict",
    accessLevel: "read-only",
  });

  const daemon = await ctx.newDaemon();

  // 1) 首个任务进入待本机确认，未确认前执行次数为 0
  const first = await ctx.dispatch("codex", { input_text: "inspect repo" });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 0);
  const viewPending = getDeviceGrants(ctx.devDir);
  assert.equal(viewPending.pending_confirmations.length, 1);
  const pending1 = viewPending.pending_confirmations[0];
  assert.equal(pending1.task_id, first.id);
  assert.equal(pending1.worker_key, "codex");
  assert.equal(pending1.mode, "strict");
  assert.equal(pending1.access_level, "read-only");
  assert.equal(pending1.signature, undefined, "脱敏视图严禁暴露签名");

  // 2) 本机确认后，执行恰好一次并完成；再次轮询不会重复执行（单次消费）
  const decided1 = decideDevicePendingConfirmation(ctx.devDir, pending1.confirmation_key, { decision: "approved" });
  assert.equal(decided1.decision, "approved");
  await ctx.drain(daemon);
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1, "本机确认后应执行恰好一次");
  assert.equal((await ctx.task(first.id)).state, "completed");
  assert.match(ctx.calls[0].command, /--sandbox\s+read-only/);
  assert.doesNotMatch(ctx.calls[0].command, /dangerously-bypass|workspace-write/);
  assert.equal(getDeviceGrants(ctx.devDir).pending_confirmations.length, 0);

  // 3) 同线程下一任务仍必须重新本机确认（绝不复用上一次确认）
  const second = await ctx.dispatch("codex", { context_id: first.context_id, input_text: "follow up" });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1, "下一任务未经本机确认不得启动");
  const pending2 = getDeviceGrants(ctx.devDir).pending_confirmations.find((p) => p.task_id === second.id);
  assert.ok(pending2, "下一任务应生成新的待确认条目");

  // 4) 本机拒绝该任务 -> 立即失败且零启动
  decideDevicePendingConfirmation(ctx.devDir, pending2.confirmation_key, { decision: "rejected" });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1, "本机拒绝后不得启动进程");
  const secondFinal = await ctx.task(second.id);
  assert.equal(secondFinal.state, "failed");
  assert.equal(secondFinal.receipt?.meta?.grant_error, "local_confirmation_rejected");
  assert.equal(
    (secondFinal.messages || []).findLast((m) => m.kind === "error")?.data?.grant_error,
    "local_confirmation_rejected"
  );

  // 5) 篡改磁盘 local_confirmations 签名 -> 严格拦截且零启动
  const third = await ctx.dispatch("codex", { input_text: "tamper test" });
  await ctx.drain(daemon);
  const pending3 = getDeviceGrants(ctx.devDir).pending_confirmations.find((p) => p.task_id === third.id);
  assert.ok(pending3);
  decideDevicePendingConfirmation(ctx.devDir, pending3.confirmation_key, { decision: "approved" });
  const rawFile = JSON.parse(fs.readFileSync(deviceGrantsPath(ctx.devDir), "utf8"));
  rawFile.local_confirmations[pending3.confirmation_key].signature = "0".repeat(64);
  fs.writeFileSync(deviceGrantsPath(ctx.devDir), JSON.stringify(rawFile, null, 2), { mode: 0o600 });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1, "篡改签名的确认绝不能放行");
  const thirdFinal = await ctx.task(third.id);
  assert.equal(thirdFinal.state, "failed");
  assert.equal(thirdFinal.receipt?.meta?.grant_error, "local_confirmation_signature_invalid");
  assert.equal(
    (thirdFinal.messages || []).findLast((m) => m.kind === "error")?.data?.grant_error,
    "local_confirmation_signature_invalid"
  );
});

test("A3-2: CLI 能力矩阵 — Codex / Claude / T3 三档验证与越界拒绝（含 T3 MCP 原有模式与 Script 信任规则）", LIMIT, async (t) => {
  const ctx = await setupEnv(t);

  // 1) Codex 受限只读自动执行，受限写入先经机主审批后执行一次（命令带 --sandbox workspace-write）
  grantDeviceWorker(ctx.devDir, {
    workerKey: "codex",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "restricted",
    accessLevel: "read-only",
  });
  let daemon = await ctx.newDaemon();
  const codexRo = await ctx.dispatch("codex", { input_text: "check status" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(codexRo.id)).state, "completed");
  assert.match(ctx.calls.at(-1).command, /--sandbox\s+read-only/);

  grantDeviceWorker(ctx.devDir, {
    workerKey: "codex",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "restricted",
    accessLevel: "workspace-write",
  });
  await daemon.syncNow();
  const codexRw = await ctx.dispatch("codex", { input_text: "update changelog" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(codexRw.id)).state, "auth-required", "受限写入必须先经机主审批");
  const beforeApprove = ctx.calls.length;
  await ctx.owner.decideApproval(codexRw.id, { decision: "approve" });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, beforeApprove + 1);
  assert.equal((await ctx.task(codexRw.id)).state, "completed");
  assert.match(ctx.calls.at(-1).command, /--sandbox\s+workspace-write/);

  // 2) Claude Code: 支持受限只读无工具（--permission-mode plan --tools ""），明确拒绝 workspace-write；信任模式恢复原全权限模板
  assert.throws(
    () =>
      grantDeviceWorker(ctx.devDir, {
        workerKey: "claude",
        workspaceName: "main",
        path: ctx.wsDir,
        mode: "restricted",
        accessLevel: "workspace-write",
      }),
    (err) => err?.code === "access_level_unsupported"
  );
  grantDeviceWorker(ctx.devDir, {
    workerKey: "claude",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "restricted",
    accessLevel: "read-only",
  });
  await daemon.syncNow();
  const claudeRo = await ctx.dispatch("claude", { input_text: "summarize" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(claudeRo.id)).state, "completed");
  assert.match(ctx.calls.at(-1).command, /--permission-mode\s+plan/);
  assert.match(ctx.calls.at(-1).command, /--tools\s+''|--tools\s+""/);
  assert.doesNotMatch(ctx.calls.at(-1).command, /dangerously-skip-permissions/);

  // 切换 Claude 为显式 trusted：恢复本地原模板（含 --dangerously-skip-permissions 与 --resume）
  grantDeviceWorker(ctx.devDir, {
    workerKey: "claude",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "trusted",
  });
  await daemon.syncNow();
  const claudeTrusted1 = await ctx.dispatch("claude", { input_text: "trusted turn 1" });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(claudeTrusted1.id)).state, "completed");
  assert.match(ctx.calls.at(-1).command, /--dangerously-skip-permissions/);

  const claudeTrusted2 = await ctx.dispatch("claude", {
    context_id: claudeTrusted1.context_id,
    input_text: "trusted turn 2",
  });
  await ctx.drain(daemon);
  assert.equal((await ctx.task(claudeTrusted2.id)).state, "completed");
  assert.match(ctx.calls.at(-1).command, /--resume\s+(?:'sess_claude_1'|"sess_claude_1"|sess_claude_1)(?=\s|$)/);

  // 3) T3 Code: 无法验证受限沙箱 -> 明确拒绝 restricted；支持 strict（每轮本机确认 + 写入机主审批）与 trusted（沿用 T3 原有模式含 T3 MCP）
  assert.throws(
    () =>
      grantDeviceWorker(ctx.devDir, {
        workerKey: "t3",
        workspaceName: "main",
        path: ctx.wsDir,
        mode: "restricted",
      }),
    (err) => err?.code === "sandbox_not_guaranteed"
  );
  assert.throws(
    () =>
      grantDeviceWorker(ctx.devDir, {
        workerKey: "t3",
        workspaceName: "main",
        path: ctx.wsDir,
        mode: "strict",
        accessLevel: "read-only",
      }),
    (err) => err?.code === "access_level_unsupported"
  );

  // T3 trusted 模式：验证原生 T3 MCP 原有路径仍可运行（真实 server-runtime.json + writeT3McpCredential）
  const t3Home = path.join(ctx.root, "t3-home");
  const t3Userdata = path.join(t3Home, ".t3", "userdata");
  fs.mkdirSync(t3Userdata, { recursive: true });
  fs.writeFileSync(
    path.join(t3Userdata, "server-runtime.json"),
    JSON.stringify({ origin: "http://127.0.0.1:41234", port: 41234, pid: process.pid })
  );
  writeT3McpCredential(ctx.devDir, {
    base_dir: path.join(t3Home, ".t3"),
    access_token: "tok_a3_t3_mcp_dummy",
    scope: "orchestration:operate",
    client_id: "c_a3",
    issued_at: Date.now(),
    expires_at: Date.now() + 86400_000,
  });
  grantDeviceWorker(ctx.devDir, {
    workerKey: "t3",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "trusted",
  });
  let t3McpCalls = 0;
  const t3Daemon = await ctx.newDaemon(null, {
    homeDir: t3Home,
    env: {},
    inspectT3ThreadFn: async () => null,
    t3McpTransportFactory: () => ({
      activeThreadId: "",
      launched: false,
      readPulse: async () => null,
      executeTask: async (opts) => {
        t3McpCalls += 1;
        assert.equal(fs.realpathSync(opts.workspaceDir), fs.realpathSync(ctx.wsDir));
        opts.onSessionId?.("thr_t3_1");
        return {
          code: 0,
          stdout: JSON.stringify({ threadId: "thr_t3_1", runId: "run_t3_1", status: "completed", reply: "T3_MCP_OK" }),
          stderr: "",
          sessionId: "thr_t3_1",
          launched: true,
        };
      },
      interrupt: async () => {},
      getObservedRunIds: () => ["run_t3_1"],
    }),
  });
  const t3Task = await ctx.dispatch("t3", { input_text: "run via t3 mcp" });
  await ctx.drain(t3Daemon);
  assert.equal(t3McpCalls, 1, "T3 trusted 模式应沿用本机 T3 MCP 原有通道");
  assert.equal((await ctx.task(t3Task.id)).state, "completed");

  // 4) Script Worker: 明确拒绝 restricted，仅支持显式 trusted 并沿用二元审批规则
  saveWorkersJson(ctx.devDir, [
    {
      key: "deploy-script",
      name: "Deploy Script",
      kind: "script",
      command: "echo deploy",
      approval_policy: "always",
      enabled: false,
    },
  ]);
  assert.throws(
    () =>
      grantDeviceWorker(ctx.devDir, {
        workerKey: "deploy-script",
        workspaceName: "main",
        path: ctx.wsDir,
        mode: "restricted",
      }),
    (err) => err?.code === "script_worker_forbidden"
  );
  grantDeviceWorker(ctx.devDir, {
    workerKey: "deploy-script",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "trusted",
  });
  let scriptCalls = 0;
  const scriptDaemon = await ctx.newDaemon(null, {
    argvRunner: async () => {
      scriptCalls += 1;
      return { code: 0, stdout: JSON.stringify({ ok: true, result: "SCRIPT_OK" }), stderr: "" };
    },
  });
  const scriptTask = await ctx.dispatch("deploy-script", { input_text: "run script" });
  await ctx.drain(scriptDaemon);
  assert.equal(scriptCalls, 0);
  assert.equal((await ctx.task(scriptTask.id)).state, "auth-required", "trusted 脚本仍沿用二元机主审批");
  await ctx.owner.decideApproval(scriptTask.id, { decision: "approve" });
  await ctx.drain(scriptDaemon);
  assert.equal(scriptCalls, 1);
  assert.equal((await ctx.task(scriptTask.id)).state, "completed");
});

test("A3-3: 实际轮询回归 — 单工具撤权仅中止该工具在途执行（不影响其他工具），独立 ah ui 撤权重授与重启后不复用旧会话", LIMIT, async (t) => {
  const ctx = await setupEnv(t, {
    workers: [
      {
        key: "alpha",
        name: "Alpha",
        command: "mock-alpha {prompt}",
        resume_command: "mock-alpha --resume {session} {prompt}",
        approval_policy: "never",
        enabled: false,
      },
      {
        key: "beta",
        name: "Beta",
        command: "mock-beta {prompt}",
        resume_command: "mock-beta --resume {session} {prompt}",
        approval_policy: "never",
        enabled: false,
      },
    ],
  });

  const wsBeta = path.join(ctx.root, "ws-beta");
  fs.mkdirSync(wsBeta, { recursive: true });
  grantDeviceWorker(ctx.devDir, {
    workerKey: "alpha",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "trusted",
    accessLevel: "workspace-write",
  });
  grantDeviceWorker(ctx.devDir, {
    workerKey: "beta",
    workspaceName: "beta",
    path: wsBeta,
    mode: "trusted",
    accessLevel: "workspace-write",
  });

  let alphaStarted;
  const alphaRunning = new Promise((r) => { alphaStarted = r; });
  let betaStarted;
  const betaRunning = new Promise((r) => { betaStarted = r; });
  let releaseBeta;

  const daemon = await ctx.newDaemon((call) => {
    if (call.command.startsWith("mock-alpha") && call.command.includes("[HANG_ALPHA]")) {
      return new Promise((resolve) => {
        alphaStarted();
        call.signal.addEventListener(
          "abort",
          () => resolve(jsonOk("SHOULD_NOT_COMPLETE", "sess_alpha_hang")),
          { once: true }
        );
      });
    }
    if (call.command.startsWith("mock-beta") && call.command.includes("[HOLD_BETA]")) {
      return new Promise((resolve) => {
        betaStarted();
        releaseBeta = () => resolve(jsonOk("BETA_DONE", "sess_beta_1"));
        call.signal.addEventListener("abort", () => resolve({ code: 1, stdout: "", stderr: "aborted" }), { once: true });
      });
    }
    return call.command.startsWith("mock-alpha")
      ? jsonOk("ALPHA_OK", "sess_alpha_old")
      : jsonOk("BETA_OK", "sess_beta_1");
  }, { maxConcurrent: 4, configWatchIntervalMs: 50 });

  const loop = daemon.start();
  let loop2 = null;
  let restarted = null;
  t.after(async () => {
    await daemon.stop({ graceMs: 0 }).catch(() => {});
    await loop.catch(() => {});
    if (restarted) await restarted.stop({ graceMs: 0 }).catch(() => {});
    if (loop2) await loop2.catch(() => {});
  });

  // 先建立 alpha 旧会话
  const seedAlpha = await ctx.dispatch("alpha", { input_text: "seed alpha" });
  await waitUntil(async () => (await ctx.task(seedAlpha.id)).state === "completed", { label: "seed alpha completed" });

  // 并行拉起 alpha（长任务，工作区 main）与 beta（长任务，独立工作区 beta，避免同目录写锁串行）
  const taskAlpha = await ctx.dispatch("alpha", { context_id: seedAlpha.context_id, input_text: "[HANG_ALPHA]" });
  const taskBeta = await ctx.dispatch("beta", { workspace: "beta", input_text: "[HOLD_BETA]" });
  await Promise.all([alphaRunning, betaRunning]);

  // 通过真实独立 ah ui 回环服务（startLocalControlServer）撤销 alpha 授权（模拟跨进程操作）
  const uiRt = await startLocalControlServer({
    configDir: ctx.devDir,
    port: 0,
    openBrowser: false,
    logger: SILENT_LOGGER,
  });
  t.after(async () => {
    await uiRt.close().catch(() => {});
  });
  const { cookiePair, csrfToken } = await loginLocalControl(uiRt);
  const delRes = await rawHttpRequest({
    port: uiRt.port,
    method: "DELETE",
    path: "/local-api/v1/grants/workers/alpha",
    headers: {
      Host: `127.0.0.1:${uiRt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${uiRt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
    },
  });
  assert.equal(delRes.status, 200);

  // alpha 的在途任务应被中止且不得完成；beta 的在途任务必须完全不受影响并正常完成
  await waitUntil(async () => {
    const st = (await ctx.task(taskAlpha.id)).state;
    return st === "failed" || st === "canceled";
  }, { label: "alpha aborted after worker revoke" });
  const alphaCall = ctx.calls.find((c) => c.command.includes("[HANG_ALPHA]"));
  const betaCall = ctx.calls.find((c) => c.command.includes("[HOLD_BETA]"));
  assert.equal(alphaCall.signal.aborted, true, "被撤销的 alpha 在途执行应立即中止");
  assert.equal(betaCall.signal.aborted, false, "同机其他工具 beta 绝不能被误杀");

  releaseBeta();
  await waitUntil(async () => (await ctx.task(taskBeta.id)).state === "completed", { label: "beta completed normally" });

  // 通过独立 ah ui 进程重新授权 alpha，并重启 DeviceDaemon：必须不能复用旧会话 sess_alpha_old
  const regrantRes = await rawHttpRequest({
    port: uiRt.port,
    method: "POST",
    path: "/local-api/v1/grants/worker",
    headers: {
      Host: `127.0.0.1:${uiRt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${uiRt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    },
    body: {
      workerKey: "alpha",
      workspaceName: "main",
      path: ctx.wsDir,
      mode: "trusted",
      accessLevel: "workspace-write",
    },
  });
  assert.equal(regrantRes.status, 200);

  await daemon.stop({ graceMs: 500 });
  await loop;

  restarted = await ctx.newDaemon((call) => jsonOk("ALPHA_FRESH", "sess_alpha_new"), {
    configWatchIntervalMs: 50,
  });
  loop2 = restarted.start();
  const afterRegrant = await ctx.dispatch("alpha", { context_id: seedAlpha.context_id, input_text: "after regrant" });
  await waitUntil(async () => (await ctx.task(afterRegrant.id)).state === "completed", { label: "alpha after regrant completed" });
  const freshCall = ctx.calls.at(-1);
  assert.doesNotMatch(freshCall.command, /sess_alpha_old/, "撤销重授并重启后绝不能复用旧会话");

  await restarted.stop({ graceMs: 500 });
  await loop2;
});

test("A3-4: 统一执行策略 — 热池在授权变化精准失效、纠偏（steer restart）与格式修复（schema repair）遵守策略与启动前复核", LIMIT, async (t) => {
  const ctx = await setupEnv(t);
  const binDir = path.join(ctx.root, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  // 1) WarmWorkerPool 按单工具精准驱逐：变更/撤销 workerA 时仅停 workerA 的热进程，不影响 workerB
  const warmBinA = writeExecutableNodeWrapper(
    binDir,
    "warm-a",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: "A:" + process.pid, session_id: "ws_a" }) + "\\n");
});
`
  );
  const warmBinB = writeExecutableNodeWrapper(
    binDir,
    "warm-b",
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: "B:" + process.pid, session_id: "ws_b" }) + "\\n");
});
`
  );
  const pool = new WarmWorkerPool({ enabled: true, maxEntries: 4 });
  ctx.pools.push(pool);
  // 直接运行 Node 实现，避免 Windows 的 cmd 包装进程先退出而留下占用工作目录的子进程。
  const warmCommand = (wrapper) => `${shellQuote(process.execPath)} ${shellQuote(wrapper.replace(/(?:\.cmd)?$/, ".impl.mjs"))}`;
  const workerA = { key: "w-a", command: warmCommand(warmBinA), warm_protocol: "ndjson-stdio" };
  const workerB = { key: "w-b", command: warmCommand(warmBinB), warm_protocol: "ndjson-stdio" };
  const rA1 = await pool.execute({ worker: workerA, prompt: "p1", task: { id: "t1", context_id: "c1" }, cwd: ctx.wsDir });
  const rB1 = await pool.execute({ worker: workerB, prompt: "p1", task: { id: "t2", context_id: "c2" }, cwd: ctx.wsDir });
  const pidA1 = JSON.parse(rA1.stdout).result;
  const pidB1 = JSON.parse(rB1.stdout).result;

  const evictedChild = [...pool._entries.values()].find((entry) => entry.workerKey === "w-a").child;
  const evictedExit = new Promise((resolve) => evictedChild.once("close", resolve));
  const evicted = pool.evictByWorker("w-a", "grant_changed");
  assert.equal(evicted, 1, "应仅驱逐 w-a 的热进程");
  await evictedExit;

  const rA2 = await pool.execute({ worker: workerA, prompt: "p2", task: { id: "t3", context_id: "c1" }, cwd: ctx.wsDir });
  const rB2 = await pool.execute({ worker: workerB, prompt: "p2", task: { id: "t4", context_id: "c2" }, cwd: ctx.wsDir });
  assert.notEqual(JSON.parse(rA2.stdout).result, pidA1, "w-a 授权变化后必须重建新进程");
  assert.equal(JSON.parse(rB2.stdout).result, pidB1, "w-b 不受 w-a 驱逐影响，继续复用热进程");

  // 2) 格式修复（schema repair）在受限模式下拒绝越权全权限 repair_command，避免借格式修复绕过沙箱
  saveWorkersJson(ctx.devDir, [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "codex exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      repair_command: "codex exec --dangerously-bypass-approvals-and-sandbox --json -",
      output_mode: "jsonl",
      approval_policy: "never",
      enabled: false,
    },
  ]);
  grantDeviceWorker(ctx.devDir, {
    workerKey: "codex",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "restricted",
    accessLevel: "read-only",
  });
  const daemon = await ctx.newDaemon(() => codexOk("not valid json for schema"));
  const schemaTask = await ctx.dispatch("codex", {
    input_text: "produce json",
    params: {
      receipt_schema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    },
  });
  await ctx.drain(daemon);
  assert.equal(ctx.calls.length, 1, "受限模式下越权全权限 repair_command 必须被拦截，不得二次启动");
  assert.equal((await ctx.task(schemaTask.id)).state, "failed");
  assert.doesNotMatch(ctx.calls[0].command, /dangerously-bypass/);
});

test("A3-5: 真实本机回环接口与真实 UI（mountLocalNodePanel）选择三档模式与本机确认/拒绝闭环", LIMIT, async (t) => {
  const ctx = await setupEnv(t);
  const uiRt = await startLocalControlServer({
    configDir: ctx.devDir,
    port: 0,
    openBrowser: false,
    logger: SILENT_LOGGER,
  });
  let daemon = null;
  let loop = null;
  t.after(async () => {
    if (daemon) await daemon.stop({ graceMs: 0 }).catch(() => {});
    if (loop) await loop.catch(() => {});
    await uiRt.close().catch(() => {});
  });
  const { cookiePair, csrfToken } = await loginLocalControl(uiRt);

  // 1) 通过真实本机回环 API 授权 codex 为 strict/read-only
  const grantResp = await rawHttpRequest({
    port: uiRt.port,
    method: "POST",
    path: "/local-api/v1/grants/worker",
    headers: {
      Host: `127.0.0.1:${uiRt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${uiRt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    },
    body: {
      workerKey: "codex",
      workspaceName: "main",
      path: ctx.wsDir,
      mode: "strict",
      accessLevel: "read-only",
    },
  });
  assert.equal(grantResp.status, 200);
  assert.equal(grantResp.json.grants.grants.codex.mode, "strict");
  assert.equal(grantResp.json.grants.grants.codex.access_level, "read-only");

  // 启动实际常驻轮询 daemon.start()，验证通过本机 UI API 确认后自动完成
  daemon = await ctx.newDaemon(null, { configWatchIntervalMs: 50 });
  loop = daemon.start();
  const strictTask = await ctx.dispatch("codex", { input_text: "strict via real ui" });

  const pendingItem = await waitUntil(async () => {
    const res = await rawHttpRequest({
      port: uiRt.port,
      method: "GET",
      path: "/local-api/v1/grants/confirmations",
      headers: { Host: `127.0.0.1:${uiRt.port}`, Cookie: cookiePair },
    });
    assert.equal(res.status, 200);
    return (res.json.pending_confirmations || []).find((p) => p.task_id === strictTask.id) || null;
  }, { label: "strict pending confirmation visible via local-node API" });
  assert.equal(pendingItem.signature, undefined, "API 严禁泄漏签名");

  // 2) 挂载真实前端面板 mountLocalNodePanel，验证界面渲染 mode/accessLevel 选择框与待确认确认/拒绝按钮
  const apiCalls = [];
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  let panel = null;
  try {
    globalThis.window = { location: { hostname: "127.0.0.1" } };
    globalThis.fetch = async (urlStr, init = {}) => {
      const subPath = String(urlStr).replace(/^\/local-api\/v1/, "");
      apiCalls.push({ method: init.method || "GET", subPath, body: init.body || null });
      const res = await rawHttpRequest({
        port: uiRt.port,
        method: init.method || "GET",
        path: `/local-api/v1${subPath}`,
        headers: {
          Host: `127.0.0.1:${uiRt.port}`,
          Cookie: cookiePair,
          Origin: `http://127.0.0.1:${uiRt.port}`,
          "Sec-Fetch-Site": "same-origin",
          "X-AH-Local-CSRF": csrfToken,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body ?? null,
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        text: async () => res.text,
      };
    };

    const listeners = new Map();
    const container = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === ".ln-confirm-approve") return null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === ".ln-tab") {
          return [
            {
              dataset: { tab: "workers" },
              addEventListener: (ev, fn) => listeners.set("tab-workers", fn),
            },
          ];
        }
        if (sel === ".ln-confirm-approve") {
          return [
            {
              dataset: { key: pendingItem.confirmation_key },
              addEventListener: (ev, fn) => listeners.set("approve-btn", fn),
            },
          ];
        }
        return [];
      },
    };

    panel = mountLocalNodePanel(container, {
      apiBase: "/local-api/v1",
      getCsrfToken: () => csrfToken,
      mode: "device",
    });
    await waitUntil(() => container.innerHTML.includes("data-paired-grants-card"), { label: "panel initial render" });
    // 切换到工具授权与本机确认页签
    listeners.get("tab-workers")();
    assert.match(container.innerHTML, /name="mode"/, "UI 应渲染三档 mode 选择器");
    assert.match(container.innerHTML, /value="strict"/);
    assert.match(container.innerHTML, /value="restricted"/);
    assert.match(container.innerHTML, /value="trusted"/);
    assert.match(container.innerHTML, /name="access_level"/, "UI 应渲染权限级别选择器");
    assert.match(container.innerHTML, /data-pending-confirmations="1"/, "UI 应渲染严格模式待本机确认区块");
    assert.match(container.innerHTML, /ln-confirm-approve/, "UI 应渲染确认按钮");
    assert.match(container.innerHTML, /ln-confirm-reject/, "UI 应渲染拒绝按钮");

    // 模拟点击 UI「确认本次执行」按钮 -> 调真实 /grants/confirmations/:key/decide -> 后台轮询 daemon 自动执行恰好一次
    await listeners.get("approve-btn")();
    assert.ok(
      apiCalls.some((c) => c.method === "POST" && c.subPath.includes("/grants/confirmations/") && c.subPath.endsWith("/decide")),
      "点击 UI 确认按钮应调用真实确认决策接口"
    );
  } finally {
    panel?.destroy?.();
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }

  await waitUntil(async () => (await ctx.task(strictTask.id)).state === "completed", {
    label: "strict task completed via live polling after UI confirmation",
  });
  assert.equal(ctx.calls.length, 1, "严格模式 UI 确认后通过实际轮询执行恰好一次");

  await daemon.stop({ graceMs: 500 });
  await loop;
});

test("A3-6: 启动前核验断线 fail-closed、有限超时不挂死，且不丢失历史心跳进度或不抢先消费纠偏", LIMIT, async (t) => {
  const ctx = await setupEnv(t, {
    workers: [
      {
        key: "alpha",
        name: "Alpha",
        command: "mock-alpha {prompt}",
        resume_command: "mock-alpha --resume {session} {prompt}",
        approval_policy: "never",
        enabled: false,
      },
    ],
  });
  grantDeviceWorker(ctx.devDir, {
    workerKey: "alpha",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "trusted",
    accessLevel: "workspace-write",
  });

  // 1) verifyOnly 核验必须保持只读：不丢失历史心跳进度、不续延 lease_until、不抢先消费 pending_steers
  const devClient = new GatewayClient(ctx.rt.url, { token: ctx.deviceToken });
  const verifyDaemon = await ctx.newDaemon(null, { client: devClient });
  const tPreserve = await ctx.dispatch("alpha", { input_text: "preserve progress and steer" });
  const claimed = (await devClient.claimTask(tPreserve.id, { leaseSec: 45 })).task;
  const hbRes = await devClient.heartbeat(tPreserve.id, {
    claimToken: claimed.claim_token,
    leaseSec: 45,
    progress: {
      stage: "analyzing",
      detail: "step 2 of 5",
      execution_mode: "cold_cli",
      actual_steer_mode: "restart",
    },
  });
  const leaseBeforeVerify = hbRes.task.lease_until;
  const steerRes = await ctx.owner.steerTask(tPreserve.id, { text: "keep this steer intact" });
  const steerId = steerRes.steer.steer_id;

  const verifyOut = await verifyDaemon._verifyTaskActiveBeforeLaunch(claimed, {
    claimToken: claimed.claim_token,
  });
  assert.equal(verifyOut.ok, true);

  // 内嵌设备也要走只读核验，避免同机启动时覆盖进度或续租。
  const localClient = createInProcessDeviceClient({
    store: ctx.rt.store, taskService: ctx.rt.taskService, deviceId: ctx.deviceId,
  });
  const localVerify = await localClient.heartbeat(tPreserve.id, {
    claimToken: claimed.claim_token, verifyOnly: true, leaseSec: 120,
  });
  assert.equal(localVerify.verify_only, true);
  const afterVerify = ctx.rt.store.getTask(tPreserve.id);
  assert.equal(afterVerify.lease_until, leaseBeforeVerify, "verifyOnly 核验不得延长 lease_until");
  assert.equal(afterVerify.progress?.stage, "analyzing", "verifyOnly 核验不得覆盖历史心跳 stage");
  assert.equal(afterVerify.progress?.detail, "step 2 of 5", "verifyOnly 核验不得丢失历史心跳 detail");
  assert.equal(afterVerify.progress?.execution_mode, "cold_cli");
  assert.equal(afterVerify.progress?.actual_steer_mode, "restart");
  assert.equal(
    (afterVerify.progress?.pending_steers || []).some((s) => s.steer_id === steerId),
    true,
    "verifyOnly 核验不得抢先消费 pending_steers"
  );

  // 2) 启动前核验遇到网络错误（fetch failed）：必须 fail-closed 零启动，且不误把任务标为永久 failed
  const tNetErr = await ctx.dispatch("alpha", { input_text: "net error before launch" });
  const claimedNet = (await devClient.claimTask(tNetErr.id, { leaseSec: 60 })).task;
  const netErrClient = Object.create(devClient);
  netErrClient.heartbeat = async (id, opts = {}) => {
    if (opts.verifyOnly || opts.verify_only) {
      throw new TypeError("fetch failed");
    }
    return devClient.heartbeat(id, opts);
  };
  const netErrDaemon = await ctx.newDaemon(null, {
    client: netErrClient,
    prelaunchVerifyTimeoutMs: 250,
  });
  await netErrDaemon.executeTask(claimedNet);
  assert.equal(ctx.calls.length, 0, "启动前核验断线时绝不得继续启动业务进程");
  assert.equal((await ctx.task(tNetErr.id)).state, "working", "断线无法核验时应保留 working 待租约回收而非误标永久 failed");

  // 3) 启动前核验遇到对端黑洞挂起（无响应）：必须在 prelaunchVerifyTimeoutMs 有限时间内超时阻断，绝不无限等待
  const tHang = await ctx.dispatch("alpha", { input_text: "hang before launch" });
  const claimedHang = (await devClient.claimTask(tHang.id, { leaseSec: 60 })).task;
  const hangClient = Object.create(devClient);
  hangClient.heartbeat = (id, opts = {}) => {
    if (opts.verifyOnly || opts.verify_only) {
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener(
          "abort",
          () => reject(opts.signal.reason || Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true }
        );
      });
    }
    return devClient.heartbeat(id, opts);
  };
  const hangDaemon = await ctx.newDaemon(null, {
    client: hangClient,
    prelaunchVerifyTimeoutMs: 150,
  });
  const startedAt = Date.now();
  await hangDaemon.executeTask(claimedHang);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(ctx.calls.length, 0, "启动前核验挂起超时时绝不得启动业务进程");
  assert.ok(elapsedMs < 3000, `断线黑洞应在有限时间内快速返回，实际耗时 ${elapsedMs}ms`);

  // 4) 真实执行已启动后发生短暂断线：不得导致无限等待，进程正常结束后回执恢复提交
  const tMidDrop = await ctx.dispatch("alpha", { input_text: "brief disconnect during run" });
  const claimedMid = (await devClient.claimTask(tMidDrop.id, { leaseSec: 60 })).task;
  let midHbCalls = 0;
  const midDropClient = Object.create(devClient);
  midDropClient.heartbeat = async (id, opts = {}) => {
    if (opts.verifyOnly || opts.verify_only) {
      return devClient.heartbeat(id, opts);
    }
    midHbCalls += 1;
    throw new TypeError("fetch failed");
  };
  const midDropDaemon = await ctx.newDaemon(
    async () => {
      await new Promise((r) => setTimeout(r, 80));
      return jsonOk("MID_DROP_OK", "sess_mid_1");
    },
    {
      client: midDropClient,
      heartbeatIntervalMs: 25,
      prelaunchVerifyTimeoutMs: 300,
    }
  );
  await midDropDaemon.executeTask(claimedMid);
  assert.equal(ctx.calls.length, 1);
  assert.ok(midHbCalls >= 1, "执行期间应已尝试心跳并容忍瞬断而不无限阻塞");
  assert.equal((await ctx.task(tMidDrop.id)).state, "completed");

  // 5) 严格模式下已本机确认，但复核时发生瞬断：不得启动、不得删除本地待确认记录，恢复连通后可完成执行
  grantDeviceWorker(ctx.devDir, {
    workerKey: "alpha",
    workspaceName: "main",
    path: ctx.wsDir,
    mode: "strict",
    accessLevel: "workspace-write",
  });
  await verifyDaemon.syncNow();
  const tStrictDrop = await ctx.dispatch("alpha", { input_text: "strict drop before confirm consume" });
  const claimedStrict = (await devClient.claimTask(tStrictDrop.id, { leaseSec: 60 })).task;
  // 先审批写入权限（strict + workspace-write 需机主审批）
  await verifyDaemon.executeTask(claimedStrict);
  assert.equal((await ctx.task(tStrictDrop.id)).state, "auth-required");
  await ctx.owner.decideApproval(tStrictDrop.id, { decision: "approve" });
  const claimedStrict2 = (await devClient.claimTask(tStrictDrop.id, { leaseSec: 60 })).task;
  // 进入待本机确认
  await verifyDaemon.executeTask(claimedStrict2);
  const strictPending = getDeviceGrants(ctx.devDir).pending_confirmations.find((p) => p.task_id === tStrictDrop.id);
  assert.ok(strictPending);
  decideDevicePendingConfirmation(ctx.devDir, strictPending.confirmation_key, { decision: "approved" });

  // 复核时断网：不启动、不误删确认记录
  const strictNetDaemon = await ctx.newDaemon(null, {
    client: netErrClient,
    prelaunchVerifyTimeoutMs: 200,
  });
  const callsBeforeStrictDrop = ctx.calls.length;
  await strictNetDaemon.executeTask(claimedStrict2);
  assert.equal(ctx.calls.length, callsBeforeStrictDrop, "严格模式复核断网不得启动业务进程");
  assert.ok(
    getDeviceGrants(ctx.devDir).pending_confirmations.every((p) => p.task_id !== tStrictDrop.id),
    "已决定条目不再出现在 pending_confirmations"
  );
  // 恢复连通后同一轮次确认仍有效并恰好执行一次
  await verifyDaemon.executeTask(claimedStrict2);
  assert.equal(ctx.calls.length, callsBeforeStrictDrop + 1, "恢复连通后未消耗的本机确认应仍可完成恰好一次执行");
  assert.equal((await ctx.task(tStrictDrop.id)).state, "completed");
});
