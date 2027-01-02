import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runAhCli(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [AH_BIN, ...args], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    return { status: 0, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (err) {
    return {
      status: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || ""),
    };
  }
}
import { DeviceDaemon, isSafeReplayGuardedRepairCommand } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { isClaimConflictError, startTaskHeartbeat } from "../src/client/task-runner.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { presentTaskFailure } from "../src/core/failure-classify.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { localizeHttpError, localizeHubSystemText } from "../src/core/i18n.mjs";
import { buildSpawnSpec, resolveNodeCmdShim } from "../src/core/proc.mjs";
import { shellQuote } from "../src/core/receipt.mjs";
import { REPLAY_GUARD_LEASE_EXPIRED_ERROR, TaskService } from "../src/core/task-service.mjs";
import { HubStore, REPLAY_GUARD_PROGRESS_KEY, hashToken, serializeTaskSummary } from "../src/store/db.mjs";
import { TASK_SUMMARY_SELECT_COLS } from "../src/store/serialize.mjs";
import { api as webApi } from "../src/web/api.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "../src/web/components/workflow-actions.js";
import { store as webStore } from "../src/web/state.js";
import { explainFailureVM, resolveTaskFailureInfo } from "../src/web/thread-view-model.js";
import { setLocale } from "../src/web/i18n.js";

const AH_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "ah.mjs");

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

test("受保护任务仅按有效心跳续租，断网到期主动中止并丢弃迟到纠偏", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const task = { id: "guard", state: "working", updated_at: 500_000, lease_until: 530_000 };
  let reply = async () => ({ ok: true, server_now: 500_000, task });
  const steers = [];
  const hb = startTaskHeartbeat({
    client: { heartbeat: () => reply() }, taskId: task.id, intervalMs: 60_000,
    onSteers: (items) => steers.push(...items),
    nowFn: () => Date.now(),
  });
  t.after(hb.stop);
  hb.trackLease(task, Date.now(), task.updated_at);
  t.mock.timers.tick(20_000);
  await hb.flush();
  t.mock.timers.tick(11_000);
  assert.equal(hb.signal.aborted, false);
  reply = async () => { throw new Error("offline"); };
  await hb.flush();
  reply = async () => ({ ok: true, server_now: 500_000, task: { ...task, id: "other" }, pending_steers: [{ steer_id: "other" }] });
  await hb.flush();
  const late = Promise.withResolvers();
  reply = () => late.promise;
  const pending = hb.flush();
  t.mock.timers.tick(19_000);
  assert.equal(hb.signal.aborted, true);
  assert.equal(hb.signal.reason.message, "lease_expired");
  late.resolve({ ok: true, server_now: 500_000, task, pending_steers: [{ steer_id: "late" }] });
  await pending;
  assert.deepEqual(steers, []);
});

function mkTmp(prefix = "ah-255-pr5-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDirs(dirs) {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

function readRawTaskRow(store, taskId) {
  return store.db.prepare("SELECT state, retry_count, max_retries, claim_token, lease_until, progress_json, receipt_json, error_message FROM tasks WHERE id = ?").get(taskId);
}

function readCounter(counterFile) {
  try {
    const raw = fs.readFileSync(counterFile, "utf8").trim();
    return raw ? raw.split(/\r?\n/).filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

function formatFakeWinCmdShim(name, nodeExecPath = process.execPath) {
  return [
    "@echo off",
    `SET "node=${nodeExecPath}"`,
    `"%node%" "%~dp0${name}.cjs" %*`,
    "EXIT /B %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

function writeFakeCliBinary(binDir, name, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    const scriptPath = path.join(binDir, `${name}.cjs`);
    fs.writeFileSync(scriptPath, `${scriptBody}\n`, "utf8");
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, formatFakeWinCmdShim(name), "utf8");
    return cmdPath;
  }
  const filePath = path.join(binDir, name);
  const content = `#!/usr/bin/env node\n${scriptBody}\n`;
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeBuiltinClaudeWorker(binPath, extra = {}) {
  return {
    key: "claude",
    name: "Claude Code",
    platform: "claude-code",
    output_mode: "jsonl",
    approval_policy: "never",
    enabled: true,
    command: `${shellQuote(binPath)} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
    resume_command: `${shellQuote(binPath)} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
    ...extra,
  };
}

function makeBuiltinCodexWorker(binPath, extra = {}) {
  return {
    key: "codex",
    name: "Codex CLI",
    platform: "codex",
    output_mode: "jsonl",
    approval_policy: "never",
    enabled: true,
    command: `${shellQuote(binPath)} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
    resume_command: `${shellQuote(binPath)} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
    ...extra,
  };
}

function makeFakeClaudeScript(counterFile, { mode = "ok", sessionId = "sess_claude_1", sleepMs = 0 } = {}) {
  return `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.358 (Claude Code)\\n");
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", async () => {
  fs.appendFileSync(${JSON.stringify(counterFile)}, "run\\n");
  if (${sleepMs} > 0) await new Promise((r) => setTimeout(r, ${sleepMs}));
  const mode = ${JSON.stringify(mode)};
  if (mode === "ok") {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: ${JSON.stringify(sessionId)}, result: "CLAUDE_OK" }) + "\\n");
    process.exit(0);
  }
  if (mode === "stale_session") {
    process.stderr.write("No conversation found with session id: " + ${JSON.stringify(sessionId)} + "\\n");
    process.exit(1);
  }
  if (mode === "bad_schema_text") {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: ${JSON.stringify(sessionId)}, result: "not valid schema json" }) + "\\n");
    process.exit(0);
  }
  if (mode === "ask_then_ok") {
    const isResume = args.includes("--resume");
    if (!isResume) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)} }) + "\\n");
      process.stderr.write("is waiting for an answer\\n");
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: ${JSON.stringify(sessionId)}, result: "AFTER_REPLY_OK" }) + "\\n");
    process.exit(0);
  }
  if (mode === "warm_corrupt_after_write") {
    process.stdout.write("NOT_JSON_AFTER_SPAWN\\n");
    await new Promise((r) => setTimeout(r, 80));
    process.exit(1);
  }
  process.exit(1);
});
`;
}

function makeFakeCodexScript(counterFile, { mode = "ok", sessionId = "sess_codex_1", sleepMs = 0 } = {}) {
  return `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\\n");
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", async () => {
  fs.appendFileSync(${JSON.stringify(counterFile)}, "run\\n");
  if (${sleepMs} > 0) await new Promise((r) => setTimeout(r, ${sleepMs}));
  const mode = ${JSON.stringify(mode)};
  if (mode === "ok") {
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "CODEX_OK" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
    process.exit(0);
  }
  if (mode === "steer_echo") {
    const tag = stdin.includes("补充只看安装") ? "STEERED_DONE" : "FIRST_ATTEMPT";
    if (!stdin.includes("补充只看安装")) {
      await new Promise((r) => setTimeout(r, 4000));
    }
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: tag } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
    process.exit(0);
  }
  if (mode === "hang") {
    await new Promise((r) => setTimeout(r, 15000));
    process.exit(0);
  }
  if (mode === "stale_session") {
    process.stderr.write("thread " + ${JSON.stringify(sessionId)} + " not found\\n");
    process.exit(1);
  }
  process.exit(1);
});
`;
}

function makeIsolatedEnv(homeDir, binDir) {
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || "/usr/bin:/bin"}`,
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

test("#255 PR5 协议与服务端保护：能力标识、严格校验、幂等重确认、防伪造/清除与零令牌泄露（HTTP 与同机一致）", async () => {
  const hubDir = mkTmp("ah-255-proto-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_255" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_255" });
    const devReg = await pairTestDevice(owner, { id: "dev-p", name: "DevP", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: devReg.token });
    const devSync = await devClient.syncDevice("dev-p", [{ key: "claude", name: "Claude", platform: "claude-code" }]);
    assert.equal(devSync.hub_capabilities?.replay_guard, true);
    assert.equal(devSync.hub_capabilities?.catalog_mode, true);

    const otherDevReg = await pairTestDevice(owner, { id: "dev-other", name: "Other", max_concurrent: 1 });
    const otherDev = new GatewayClient(rt.url, { token: otherDevReg.token });
    await otherDev.syncDevice("dev-other", [{ key: "claude", name: "OtherClaude", platform: "claude-code" }]);

    // 同进程客户端能力标识与行为对齐
    const inProcClient = createInProcessDeviceClient({
      store: rt.store,
      taskService: rt.taskService,
      broker: rt.broker,
      fileStore: rt.fileStore,
      configDir: hubDir,
      deviceId: "dev-p",
      hubUrlResolver: () => rt.url,
    });
    const inProcSync = await inProcClient.syncDevice("dev-p", [{ key: "claude", name: "Claude", platform: "claude-code" }]);
    assert.equal(inProcSync.hub_capabilities?.replay_guard, true);

    // 1) 参数严格校验与认领归属校验
    const t1 = (await owner.dispatchTask({ to: "dev-p--claude", title: "Guard1", input_text: "go", max_retries: 2 })).tasks[0];
    await assert.rejects(
      () => devClient.heartbeat(t1.id, { replay_guard_arm: true, noRetry: true }),
      (e) => e?.status === 409 && e?.code === "invalid_state"
    );

    const c1 = (await devClient.claimTask(t1.id, { leaseSec: 60 })).task;
    const tok1 = c1.claim_token;
    assert.ok(tok1);

    await assert.rejects(
      () => devClient.heartbeat(t1.id, { claimToken: tok1, replay_guard_arm: "true", noRetry: true }),
      (e) => e?.status === 400 && e?.code === "invalid_replay_guard_arm"
    );
    await assert.rejects(
      () => devClient.heartbeat(t1.id, { replayGuardArm: true, noRetry: true }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => devClient.heartbeat(t1.id, { claimToken: "clm_wrong", replayGuardArm: true, noRetry: true }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => otherDev.heartbeat(t1.id, { claimToken: tok1, replayGuardArm: true, noRetry: true }),
      (e) => e?.status === 403
    );
    assert.throws(
      () => rt.taskService.heartbeat(t1.id, { actorId: "wrong-actor", claimToken: tok1, replayGuardArm: true }),
      (e) => e?.statusCode === 409 && e?.code === "claim_ownership_mismatch"
    );
    assert.throws(
      () => rt.taskService.heartbeat(t1.id, { actorId: "", claimToken: tok1, replayGuardArm: true }),
      (e) => e?.statusCode === 409 && e?.code === "claim_ownership_mismatch"
    );

    // 2) 普通 progress 不得伪造 _replay_guard
    await devClient.heartbeat(t1.id, {
      claimToken: tok1,
      progress: { stage: "starting", [REPLAY_GUARD_PROGRESS_KEY]: { version: 1, armed: true, armed_at: 123 } },
      noRetry: true,
    });
    assert.equal(readRawTaskRow(rt.store, t1.id).progress_json.includes(REPLAY_GUARD_PROGRESS_KEY), false);

    // 3) 首次确认写入私有标记（不含明文 claim_token），响应不泄露令牌或哈希，且重确认幂等
    const arm1 = await devClient.heartbeat(t1.id, { claimToken: tok1, replayGuardArm: true, noRetry: true, progress: { stage: "starting" } });
    assert.equal(arm1.ok, true);
    assert.deepEqual(arm1.replay_guard, { armed: true, idempotent: false, armed_at: arm1.replay_guard.armed_at });
    assert.equal(JSON.stringify(arm1).includes(tok1), false);
    assert.equal(JSON.stringify(arm1).includes(REPLAY_GUARD_PROGRESS_KEY), false);

    const rawAfterArm = readRawTaskRow(rt.store, t1.id);
    assert.equal(rawAfterArm.progress_json.includes(tok1), false, "DB progress_json 不得保存明文 claim_token");
    const parsedRawGuard = JSON.parse(rawAfterArm.progress_json)[REPLAY_GUARD_PROGRESS_KEY];
    assert.equal(parsedRawGuard.armed, true);
    assert.equal(parsedRawGuard.claim_token_hash, hashToken(tok1));
    assert.equal(JSON.stringify(arm1).includes(parsedRawGuard.claim_token_hash), false, "响应不得泄露令牌哈希");

    const arm2 = await inProcClient.heartbeat(t1.id, { claimToken: tok1, replay_guard_arm: true });
    assert.equal(arm2.ok, true);
    assert.equal(arm2.replay_guard?.armed, true);
    assert.equal(arm2.replay_guard?.idempotent, true);
    assert.equal(arm2.replay_guard?.armed_at, arm1.replay_guard.armed_at);
    assert.equal(JSON.stringify(arm2).includes(tok1), false);
    assert.equal(JSON.stringify(arm2).includes(parsedRawGuard.claim_token_hash), false);

    // 4) 普通心跳、reportActivity、steerTask、sendTaskInstruction 均不得覆盖或清除私有保护标记
    const hbClear = await devClient.heartbeat(t1.id, {
      claimToken: tok1,
      progress: { stage: "tool_use", [REPLAY_GUARD_PROGRESS_KEY]: null },
      noRetry: true,
    });
    assert.equal(hbClear.task.progress[REPLAY_GUARD_PROGRESS_KEY], undefined);
    assert.equal(hbClear.replay_guard, undefined);
    assert.deepEqual(JSON.parse(readRawTaskRow(rt.store, t1.id).progress_json)[REPLAY_GUARD_PROGRESS_KEY], parsedRawGuard);

    await owner.post(`/api/v1/tasks/${t1.id}/instructions`, { text: "keep guard" });
    assert.deepEqual(JSON.parse(readRawTaskRow(rt.store, t1.id).progress_json)[REPLAY_GUARD_PROGRESS_KEY], parsedRawGuard);
    const instId = rt.store.getTask(t1.id).progress.pending_instructions[0].instruction_id;
    await devClient.reportActivity(t1.id, { claimToken: tok1, body: "working", ackInstructionIds: [instId] });
    assert.deepEqual(JSON.parse(readRawTaskRow(rt.store, t1.id).progress_json)[REPLAY_GUARD_PROGRESS_KEY], parsedRawGuard);

    // 公开读接口不泄露私有标记与哈希
    const detail = (await owner.getTask(t1.id)).task;
    const thread = (await owner.get(`/api/v1/threads/${t1.context_id}`)).thread;
    assert.equal(detail.progress[REPLAY_GUARD_PROGRESS_KEY], undefined);
    assert.equal(JSON.stringify(detail).includes(parsedRawGuard.claim_token_hash), false);
    assert.equal(JSON.stringify(thread).includes(parsedRawGuard.claim_token_hash), false);

    // 5) 保护后即使传 retryable: true 且 max_retries=2，也必须落 failed 而不得重入队
    const failedRes = await devClient.fail(t1.id, { claimToken: tok1, error: "transient boom", retryable: true });
    assert.equal(failedRes.task.state, "failed");
    assert.equal(failedRes.task.retry_count, 0);
    assert.equal(failedRes.task.receipt?.meta?.replay_guarded, true);
    assert.equal(failedRes.task.receipt?.meta?.may_have_executed, true);

    // 6) schema 校验失败保留 _replay_guard
    const tSchema = (await owner.dispatchTask({
      to: "dev-p--claude",
      title: "SchemaGuard",
      input_text: "go",
      max_retries: 2,
      receipt_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
    })).tasks[0];
    const cSchema = (await devClient.claimTask(tSchema.id, { leaseSec: 60 })).task;
    await devClient.heartbeat(tSchema.id, { claimToken: cSchema.claim_token, replayGuardArm: true, noRetry: true });
    await assert.rejects(
      () => devClient.complete(tSchema.id, { claimToken: cSchema.claim_token, summary: "bad", text: "bad", data: {} }),
      (e) => e?.status === 400
    );
    assert.equal(JSON.parse(readRawTaskRow(rt.store, tSchema.id).progress_json)[REPLAY_GUARD_PROGRESS_KEY]?.armed, true);

    // 7) 租约过期后拒绝 arm 与已保护任务的普通心跳，且 isClaimConflictError 识别 lease_expired
    assert.equal(isClaimConflictError({ status: 409, code: "lease_expired" }), true);
    const tExp = (await owner.dispatchTask({ to: "dev-p--claude", title: "LeaseExp", input_text: "go", max_retries: 2 })).tasks[0];
    const cExp = (await devClient.claimTask(tExp.id, { leaseSec: 30 })).task;
    rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 1000, tExp.id);
    await assert.rejects(
      () => devClient.heartbeat(tExp.id, { claimToken: cExp.claim_token, replayGuardArm: true, noRetry: true }),
      (e) => e?.status === 409 && e?.code === "lease_expired"
    );
    await assert.rejects(
      () => inProcClient.heartbeat(tExp.id, { claimToken: cExp.claim_token, replayGuardArm: true }),
      (e) => e?.status === 409 && e?.code === "lease_expired"
    );
    // 过期前未写入保护 -> reclaimStale 仍按普通任务规则重排
    const reclaimedUnprotected = rt.taskService.reclaimStale(Date.now() + 1000);
    assert.equal(reclaimedUnprotected.find((x) => x.id === tExp.id)?.state, "submitted");
  } finally {
    await rt.stop();
    cleanupDirs([hubDir]);
  }
});

test("#255 PR5 端到端断线矩阵：确认丢包、写后丢响应、伪回显、断电回收、Hub 重启、终态 502/503/504 与工作流不重放", async () => {
  const hubDir = mkTmp("ah-255-hub-");
  const devDir = mkTmp("ah-255-dev-");
  const homeDir = mkTmp("ah-255-home-");
  const binDir = path.join(homeDir, "bin");
  const counterFile = path.join(homeDir, "exec-count.log");
  const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counterFile, { mode: "ok" }));
  const env = makeIsolatedEnv(homeDir, binDir);

  let rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_e2e" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_e2e" });
    const devReg = await pairTestDevice(owner, { id: "mac-r", name: "MacR", max_concurrent: 2 });
    const workers = [makeBuiltinClaudeWorker(claudeBin)];
    saveWorkersJson(devDir, workers);

    // A) 写保护前确认丢包且全部重试失败 -> 假 CLI 启动次数 0
    {
      fs.rmSync(counterFile, { force: true });
      const realClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5, 5] });
      let armCalls = 0;
      const dropClient = Object.create(realClient);
      dropClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm) {
          armCalls += 1;
          const err = new Error("Bad Gateway");
          err.status = 502;
          err.code = "http_502";
          throw err;
        }
        return realClient.heartbeat(id, opts);
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-r",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env,
        client: dropClient,
        replayGuardRetryDelaysMs: [5, 5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-r--claude", title: "DropAll", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(armCalls, 3);
      assert.equal(readCounter(counterFile), 0, "未取得明确确认绝不得启动业务进程");
      assert.equal(rt.store.getTask(t.id).state, "working");
      await daemon.stop({ graceMs: 100 });
    }

    // B) 写保护后首次响应丢失 -> 重试仅发确认（幂等），业务 CLI 仅启动 1 次并成功完成
    {
      fs.rmSync(counterFile, { force: true });
      const realClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5, 5] });
      let armCalls = 0;
      const loseAckClient = Object.create(realClient);
      loseAckClient.heartbeat = async (id, opts = {}) => {
        const res = await realClient.heartbeat(id, opts);
        if (opts.replayGuardArm) {
          armCalls += 1;
          if (armCalls === 1) {
            throw new TypeError("fetch failed");
          }
        }
        return res;
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-r",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env,
        client: loseAckClient,
        replayGuardRetryDelaysMs: [5, 5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-r--claude", title: "LoseAck", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(armCalls, 2);
      assert.equal(readCounter(counterFile), 1);
      assert.equal(rt.store.getTask(t.id).state, "completed");
      await daemon.stop({ graceMs: 100 });
    }

    // C) 伪造 progress 回显（缺 replay_guard.armed）-> 严禁启动业务进程，且不挂死 working
    {
      fs.rmSync(counterFile, { force: true });
      const realClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5, 5] });
      const echoClient = Object.create(realClient);
      echoClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm) {
          return { ok: true, task: { id, state: "working", progress: opts.progress }, pending_steers: [] };
        }
        return realClient.heartbeat(id, opts);
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-r",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env,
        client: echoClient,
        replayGuardRetryDelaysMs: [5, 5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-r--claude", title: "FakeEcho", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(readCounter(counterFile), 0);
      assert.equal(rt.store.getTask(t.id).state, "failed");
      await daemon.stop({ graceMs: 100 });
    }

    // D) 终态 502/503/504 重试仅重交结果（CLI 启动 1 次）与耗尽后断电失联 + Hub 重启不重排
    {
      fs.rmSync(counterFile, { force: true });
      let completeCalls = 0;
      const flakyCompleteClient = new GatewayClient(rt.url, {
        token: devReg.token,
        transientRetryDelaysMs: [5, 5, 5],
        heartbeatRetryDelaysMs: [5, 5],
        fetchFn: async (url, init) => {
          if (String(url).endsWith("/complete")) {
            completeCalls += 1;
            if (completeCalls === 1) return new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
            if (completeCalls === 2) return new Response("Service Unavailable", { status: 503, headers: { "content-type": "text/plain" } });
            if (completeCalls === 3) return new Response("Gateway Timeout", { status: 504, headers: { "content-type": "text/plain" } });
          }
          return globalThis.fetch(url, init);
        },
      });
      const realClient = new GatewayClient(rt.url, { token: devReg.token, transientRetryDelaysMs: [5, 5, 5], heartbeatRetryDelaysMs: [5, 5] });
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-r",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env,
        client: flakyCompleteClient,
        replayGuardRetryDelaysMs: [5, 5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const tOk = (await owner.dispatchTask({ to: "mac-r--claude", title: "FlakyComplete", input_text: "go", max_retries: 2 })).tasks[0];
      const claimedOk = (await realClient.claimTask(tOk.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimedOk);
      assert.equal(readCounter(counterFile), 1);
      assert.equal(completeCalls, 4);
      assert.equal(rt.store.getTask(tOk.id).state, "completed");

      // 模拟工具执行后设备断电（complete 持续 502）且 Hub 进程重启
      fs.rmSync(counterFile, { force: true });
      let deadCompleteCalls = 0;
      const deadCompleteClient = new GatewayClient(rt.url, {
        token: devReg.token,
        transientRetryDelaysMs: [5, 5],
        heartbeatRetryDelaysMs: [5, 5],
        fetchFn: async (url, init) => {
          if (String(url).endsWith("/complete")) {
            deadCompleteCalls += 1;
            return new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
          }
          return globalThis.fetch(url, init);
        },
      });
      daemon.client = deadCompleteClient;
      const tLost = (await owner.dispatchTask({ to: "mac-r--claude", title: "PowerLoss", input_text: "go", max_retries: 2 })).tasks[0];
      const claimedLost = (await realClient.claimTask(tLost.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimedLost);
      assert.equal(deadCompleteCalls, 3);
      assert.equal(readCounter(counterFile), 1);
      assert.equal(rt.store.getTask(tLost.id).state, "working");
      await daemon.stop({ graceMs: 100 });

      // 重启 Hub 后验证 SQLite 持久化防重放标记仍然生效
      await rt.stop();
      rt = await startHubRuntime({
        configDir: hubDir,
        listen: "127.0.0.1:0",
        env: { AH_API_TOKEN: "owner_e2e" },
        withDeviceDaemon: false,
      });
      const ownerAfterRestart = new GatewayClient(rt.url, { token: "owner_e2e" });
      const leaseUntil = readRawTaskRow(rt.store, tLost.id).lease_until;
      const reclaimed = rt.taskService.reclaimStale(leaseUntil + 1000);
      const lostAfter = reclaimed.find((x) => x.id === tLost.id);
      assert.ok(lostAfter);
      assert.equal(lostAfter.state, "failed");
      assert.equal(lostAfter.retry_count, 0);
      assert.equal(lostAfter.error_message, REPLAY_GUARD_LEASE_EXPIRED_ERROR);
      assert.equal(lostAfter.receipt?.meta?.replay_guarded, true);
      assert.equal(lostAfter.receipt?.meta?.may_have_executed, true);
      const errMsg = rt.store.listMessages(tLost.id).find((m) => m.kind === "error");
      assert.equal(errMsg?.data?.reason, "replay_guard_lease_expired");
      assert.equal(errMsg?.data?.recovery_checkpoint?.side_effects_unconfirmed, true);
      assert.equal(errMsg?.data?.recovery_checkpoint?.may_have_executed, true);
      const failureView = presentTaskFailure(lostAfter);
      assert.equal(failureView?.replay_guarded, true);
      assert.equal(failureView?.may_have_executed, true);
      assert.match(failureView?.leader_hint || "", /请勿自动重派/);
      assert.equal(readCounter(counterFile), 1);

      // 人工重试必须显式确认 confirm_replay=true，并新建新一轮任务归属
      await assert.rejects(
        () => ownerAfterRestart.retryTask(tLost.id),
        (e) => e?.status === 409 && e?.code === "replay_confirmation_required"
      );
      const retried = await ownerAfterRestart.retryTask(tLost.id, { confirm_replay: true });
      assert.notEqual(retried.task.id, tLost.id);
      assert.equal(retried.task.parent_task_id, tLost.id);
      assert.equal(retried.task.state, "submitted");
      assert.equal(readRawTaskRow(rt.store, retried.task.id).progress_json, "{}");
    }

    // E) 两步工作流 Step 1 受保护失联后 paused_error，下游 Step 2 不得重复或提前派发
    {
      const ownerNow = new GatewayClient(rt.url, { token: "owner_e2e" });
      await ownerNow.post("/api/v1/agents", { id: "wf-down", name: "Downstream", role: "worker", platform: "generic-http" });
      const wfCounter = path.join(homeDir, "wf-step1.log");
      const wfClaudeBin = writeFakeCliBinary(path.join(homeDir, "bin-wf"), "claude", makeFakeClaudeScript(wfCounter, { mode: "ok" }));
      const devWfDir = mkTmp("ah-255-wfdev-");
      saveWorkersJson(devWfDir, [makeBuiltinClaudeWorker(wfClaudeBin)]);
      const devWfClient = new GatewayClient(rt.url, { token: devReg.token, transientRetryDelaysMs: [5] });
      const devWfReal = new GatewayClient(rt.url, { token: devReg.token });
      const wf = rt.workflowService.startRun({
        fromNode: "owner",
        title: "GuardWF",
        goalText: "step1 then step2",
        steps: [
          { name: "s1", agents: ["mac-r--claude"], instruction: "do side effect", max_retries: 2 },
          { name: "s2", agents: ["wf-down"], instruction: "downstream" },
        ],
      });
      const step1TaskId = wf.tasks[0].id;
      const s1Claim = (await devWfReal.claimTask(step1TaskId, { leaseSec: 60 })).task;
      const wfNoCompleteClient = Object.create(devWfClient);
      wfNoCompleteClient.complete = async () => { const e = new Error("504"); e.status = 504; throw e; };
      const wfDaemon = new DeviceDaemon({
        configDir: devWfDir,
        deviceId: "mac-r",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, path.join(homeDir, "bin-wf")),
        client: wfNoCompleteClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await wfDaemon.syncNow();
      await wfDaemon.executeTask(s1Claim);
      await wfDaemon.stop({ graceMs: 100 });
      cleanupDirs([devWfDir]);

      assert.equal(readCounter(wfCounter), 1);
      const s1Lease = readRawTaskRow(rt.store, step1TaskId).lease_until;
      rt.taskService.reclaimStale(s1Lease + 1000);
      assert.equal(rt.store.getTask(step1TaskId).state, "failed");
      const wfAfter = rt.store.getWorkflowRun(wf.workflow_run.id);
      assert.equal(wfAfter.status, "paused_error");
      const downstreamTasks = rt.store.listTasks({ to_agent_id: "wf-down", context_id: wf.context_id });
      assert.equal(downstreamTasks.length, 0, "上游受保护任务失联后严禁派发下游步骤");
    }

    // F) Coordinator 首轮与子任务：默认 max_retries=0 与显式 max_retries=2 在受保护失联后均不得自动重排
    {
      const ownerNow = new GatewayClient(rt.url, { token: "owner_e2e" });
      await ownerNow.post("/api/v1/agents", { id: "coord-lead", name: "CoordLead", role: "leader", platform: "muse" });
      const coord = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: "coord-lead",
        title: "CoordGuard",
        inputText: "coordinate",
        coordinator: true,
      });
      const rootTask = coord.tasks[0];
      assert.equal(rootTask.max_retries, 0);
      const rc = rt.taskService.claimTaskById(rootTask.id, { claimant: "coord-lead", leaseSec: 60 });
      const rHb = rt.taskService.heartbeat(rootTask.id, { actorId: "coord-lead", claimToken: rc.claim_token, leaseSec: 60, replayGuardArm: true });
      const rootRec = rt.taskService.reclaimStale(rHb.lease_until + 1000).find((x) => x.id === rootTask.id);
      assert.equal(rootRec?.state, "failed");

      const coord2 = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: "coord-lead",
        title: "CoordGuard2",
        inputText: "coordinate 2",
        coordinator: true,
      });
      const root2 = coord2.tasks[0];
      const r2c = rt.taskService.claimTaskById(root2.id, { claimant: "coord-lead", leaseSec: 60 });
      const sub = rt.taskService.dispatchTasks({
        fromNode: "coord-lead",
        to: "mac-r--claude",
        title: "CoordSub",
        inputText: "sub work",
        contextId: root2.context_id,
        parentTaskId: root2.id,
        source: "coordinator_subtask",
        maxRetries: 2,
        claimToken: r2c.claim_token,
      }).tasks[0];
      const sc = rt.taskService.claimTaskById(sub.id, { claimant: "mac-r--claude", leaseSec: 60 });
      const sHb = rt.taskService.heartbeat(sub.id, { actorId: "mac-r--claude", claimToken: sc.claim_token, leaseSec: 60, replayGuardArm: true });
      const subRec = rt.taskService.reclaimStale(sHb.lease_until + 1000).find((x) => x.id === sub.id);
      assert.equal(subRec?.state, "failed");
      assert.equal(subRec?.retry_count, 0);
    }
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("#255 PR5 设备端禁重放矩阵：stale_session、热池异常回退、带权限格式修复、租约失效停纠偏", async () => {
  const hubDir = mkTmp("ah-255-devguard-h-");
  const homeDir = mkTmp("ah-255-devguard-home-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_dg" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_dg" });
    const devReg = await pairTestDevice(owner, { id: "mac-dg", name: "MacDG", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

    // 1) stale_session 禁止自动清除重建
    {
      const devDir = mkTmp("ah-255-stale-");
      const counter = path.join(homeDir, "stale.log");
      const binDir = path.join(homeDir, "bin-stale");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "stale_session" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin)]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-dg",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-dg--claude", title: "StaleNoRebuild", input_text: "go", max_retries: 2 })).tasks[0];
      daemon.sessionStore.save(t.context_id, "claude", { sessionId: "sess_claude_1", taskId: "prev" });
      const claimed = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(readCounter(counter), 1, "受保护任务遇到 stale_session 严禁自动重建二次启动");
      assert.equal(rt.store.getTask(t.id).state, "failed");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 2) 热池异常回退禁止透明转冷执行
    {
      const devDir = mkTmp("ah-255-warm-");
      const counter = path.join(homeDir, "warm.log");
      const binDir = path.join(homeDir, "bin-warm");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "warm_corrupt_after_write" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { warm_protocol: "claude-stream-json" })]);
      let fallbackCalls = 0;
      const fakeWarmPool = {
        enabled: true,
        async execute() {
          fallbackCalls += 1;
          fs.appendFileSync(counter, "warm-attempt\n");
          return { fallbackToCold: true, reason: "invalid_protocol_line: garbage" };
        },
        async stopAll() {},
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-dg",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        warmPool: fakeWarmPool,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-dg--claude", title: "WarmNoFallback", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(fallbackCalls, 1);
      assert.equal(readCounter(counter), 1, "受保护任务热池异常后严禁回退冷执行再跑一次");
      assert.equal(rt.store.getTask(t.id).state, "failed");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 3) 带业务权限的 repair_command 禁止二次执行
    {
      const devDir = mkTmp("ah-255-repair-");
      const counter = path.join(homeDir, "repair.log");
      const binDir = path.join(homeDir, "bin-repair");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "bad_schema_text" }));
      saveWorkersJson(devDir, [
        makeBuiltinClaudeWorker(claudeBin, {
          repair_command: `${shellQuote(claudeBin)} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions`,
        }),
      ]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-dg",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({
        to: "mac-dg--claude",
        title: "NoPermRepair",
        input_text: "go",
        max_retries: 2,
        receipt_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
      })).tasks[0];
      const claimed = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(claimed);
      assert.equal(readCounter(counter), 1, "带业务权限的格式修复命令不得在受保护任务中二次启动");
      assert.equal(rt.store.getTask(t.id).state, "failed");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 4) 租约失效阻止继续发 steer_restart 指令并中止进程
    {
      const devDir = mkTmp("ah-255-lease-steer-");
      const counter = path.join(homeDir, "codex-steer.log");
      const binDir = path.join(homeDir, "bin-codex");
      const codexBin = writeFakeCliBinary(binDir, "codex", makeFakeCodexScript(counter, { mode: "hang" }));
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-dg",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        heartbeatIntervalMs: 30,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-dg--codex", title: "ExpireSteer", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      const execP = daemon.executeTask(claimed);
      const deadline = Date.now() + 3000;
      while (readCounter(counter) < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(readCounter(counter), 1);
      // 人为让租约过期，再触发 steer -> 心跳收到 409 lease_expired，应中止进程且不再启动第二次
      rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 1000, t.id);
      await owner.post(`/api/v1/tasks/${t.id}/steer`, { text: "补充要求" });
      await execP;
      assert.equal(readCounter(counter), 1, "租约失效后必须中止进程并阻止继续发指令");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 5) 确认期间收到 409 lease_expired 绝不启动 CLI
    {
      const devDir = mkTmp("ah-255-arm-exp-");
      const counter = path.join(homeDir, "arm-exp.log");
      const binDir = path.join(homeDir, "bin-arm-exp");
      const codexBin = writeFakeCliBinary(binDir, "codex", makeFakeCodexScript(counter, { mode: "ok" }));
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-dg",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-dg--codex", title: "ArmLeaseExp", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await devClient.claimTask(t.id, { leaseSec: 30 })).task;
      rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 1000, t.id);
      await daemon.executeTask(claimed);
      assert.equal(readCounter(counter), 0, "租约已过期时不得启动业务进程");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, homeDir]);
  }
});

test("#255 PR5 合法审批、补充输入、主动纠偏、新旧混跑与普通 worker 兼容性", async () => {
  const hubDir = mkTmp("ah-255-compat-h-");
  const homeDir = mkTmp("ah-255-compat-home-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_c" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_c" });
    const devReg = await pairTestDevice(owner, { id: "mac-c", name: "MacC", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

    // 1) 合法机主审批（approval_policy: always）+ 补充输入（ask -> reply -> 新 claim_token）
    {
      const devDir = mkTmp("ah-255-auth-ask-");
      const counter = path.join(homeDir, "auth-ask.log");
      const binDir = path.join(homeDir, "bin-auth-ask");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "ask_then_ok" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { approval_policy: "always" })]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-c",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();

      const t = (await owner.dispatchTask({ to: "mac-c--claude", title: "AuthAndAsk", input_text: "go", max_retries: 2 })).tasks[0];
      // 派单后 Hub 已预检进入 auth-required（不写保护、不启动 CLI）
      assert.equal(rt.store.getTask(t.id).state, "auth-required");
      assert.equal(readRawTaskRow(rt.store, t.id).progress_json.includes(REPLAY_GUARD_PROGRESS_KEY), false);

      // 机主批准 -> 首次认领 -> 启动 CLI 追问 -> 释放认领并清除旧轮 _replay_guard
      await owner.decideApproval(t.id, { decision: "approve" });
      const c1 = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(c1);
      assert.equal(readCounter(counter), 1);
      assert.equal(rt.store.getTask(t.id).state, "input-required");
      assert.equal(readRawTaskRow(rt.store, t.id).progress_json.includes(REPLAY_GUARD_PROGRESS_KEY), false);

      // 机主补充回复 -> 第二次认领（旧令牌失效）-> 续接完成
      await owner.replyTask(t.id, { body: "补充信息" });
      const c2 = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      assert.notEqual(c2.claim_token, c1.claim_token);
      await assert.rejects(
        () => devClient.heartbeat(t.id, { claimToken: c1.claim_token, replayGuardArm: true, noRetry: true }),
        (e) => e?.status === 409 && e?.code === "stale_claim"
      );
      await daemon.executeTask(c2);
      assert.equal(readCounter(counter), 2);
      assert.equal(rt.store.getTask(t.id).state, "completed");
      assert.equal(rt.store.getTask(t.id).receipt?.text, "AFTER_REPLY_OK");

      // 再验设备侧 requestAuth（模拟认领前策略变更无 auth_request，设备端在发起审批前不写保护也不启动 CLI）
      const tDevAuth = (await owner.dispatchTask({ to: "mac-c--claude", title: "DevAuth", input_text: "go", max_retries: 2 })).tasks[0];
      await owner.decideApproval(tDevAuth.id, { decision: "approve" });
      const tDevAuthClaim = (await devClient.claimTask(tDevAuth.id, { leaseSec: 60 })).task;
      await daemon.executeTask({ ...tDevAuthClaim, messages: [] });
      assert.equal(readCounter(counter), 2);
      assert.equal(rt.store.getTask(tDevAuth.id).state, "auth-required");
      assert.equal(readRawTaskRow(rt.store, tDevAuth.id).progress_json.includes(REPLAY_GUARD_PROGRESS_KEY), false);
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 2) 合法主动纠偏（restart 模式）在受保护任务租约有效期间正常送达
    {
      const devDir = mkTmp("ah-255-steer-ok-");
      const counter = path.join(homeDir, "steer-ok.log");
      const binDir = path.join(homeDir, "bin-steer-ok");
      const codexBin = writeFakeCliBinary(binDir, "codex", makeFakeCodexScript(counter, { mode: "steer_echo" }));
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-c",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: devClient,
        heartbeatIntervalMs: 30,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-c--codex", title: "SteerOK", input_text: "orig", max_retries: 2 })).tasks[0];
      const c = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      const execP = daemon.executeTask(c);
      const deadline = Date.now() + 3000;
      while (readCounter(counter) < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await owner.post(`/api/v1/tasks/${t.id}/steer`, { text: "补充只看安装" });
      await execP;
      assert.equal(rt.store.getTask(t.id).state, "completed");
      assert.equal(rt.store.getTask(t.id).receipt?.text, "STEERED_DONE");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 3) 旧 Hub + 新设备：诚实告警一次，不启用后续原生，保持旧版兼容执行
    {
      const devDir = mkTmp("ah-255-oldhub-");
      const counter = path.join(homeDir, "oldhub.log");
      const binDir = path.join(homeDir, "bin-oldhub");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "ok" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin)]);
      const warns = [];
      let sawArmFlag = false;
      const oldHubClient = {
        async syncDevice() { return { ok: true }; },
        async heartbeat(id, opts = {}) {
          if (opts.replayGuardArm || opts.replay_guard_arm) sawArmFlag = true;
          return { ok: true, task: { id, state: "working" }, pending_steers: [] };
        },
        async complete() { return { ok: true, task: { state: "completed" } }; },
        async fail() { return { ok: true }; },
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-old",
        hubUrl: "https://old-hub.invalid",
        token: "tok",
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: oldHubClient,
        validateWorker: null,
        logger: { info() {}, warn: (m) => warns.push(String(m)), error() {}, debug() {} },
      });
      await daemon.syncNow();
      assert.equal(daemon._canUseProtectedNativeExecution(), false);
      await daemon.executeTask({
        id: "tsk_oldhub",
        context_id: "ctx_oldhub",
        to_agent_id: "mac-old--claude",
        claim_token: "clm_old",
        title: "OldHubCompat",
        input_text: "go",
        params: {},
        messages: [],
      });
      assert.equal(sawArmFlag, false);
      assert.equal(readCounter(counter), 0, "旧中台未确认只读核验，禁止执行");
      assert.equal(warns.filter((w) => w.includes("hub_capabilities.replay_guard")).length, 1);
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 4) 普通 worker 未启用保护时保持既有重试规则（max_retries=2）
    {
      await owner.post("/api/v1/agents", { id: "plain-w", name: "Plain", role: "worker", platform: "generic-http" });
      const plain = rt.taskService.dispatchTasks({ to: "plain-w", title: "PlainRetry", inputText: "go", maxRetries: 2 }).tasks[0];
      const pc = rt.taskService.claimTaskById(plain.id, { claimant: "plain-w", leaseSec: 30 });
      const pFail = rt.taskService.fail(plain.id, { actorId: "plain-w", claimToken: pc.claim_token, error: "temp", retryable: true });
      assert.equal(pFail.state, "submitted");
      assert.equal(pFail.retry_count, 1);
      const pc2 = rt.taskService.claimTaskById(plain.id, { claimant: "plain-w", leaseSec: 30 });
      const pRec = rt.taskService.reclaimStale(pc2.lease_until + 1000);
      assert.equal(pRec.find((x) => x.id === plain.id)?.state, "submitted");
    }

    // 5) 新 Hub + 旧设备（普通 heartbeat 不带 replay_guard_arm）向后兼容
    {
      const tOldDev = (await owner.dispatchTask({ to: "plain-w", title: "OldDev", input_text: "go" })).tasks[0];
      const oldClaim = rt.taskService.claimTaskById(tOldDev.id, { claimant: "plain-w", leaseSec: 60 });
      const oldHb = rt.taskService.heartbeat(tOldDev.id, { actorId: "plain-w", claimToken: oldClaim.claim_token, progress: { stage: "running" } });
      assert.equal(oldHb.replay_guard, undefined);
      assert.equal(oldHb.state, "working");
    }

    // 6) 双语文案核验（绝不声称外部 exactly-once）
    {
      setLocale("zh-CN", { persist: false, notify: false });
      const zhVm = explainFailureVM(REPLAY_GUARD_LEASE_EXPIRED_ERROR);
      assert.equal(zhVm.code, "replay_guard_lease_expired");
      assert.ok(zhVm.summary.includes("连接中断，任务可能已执行。请先核对结果，再决定是否重试"));
      assert.ok(zhVm.suggestion.includes("不保证外部操作仅执行一次"));
      const guarded = { state: "failed", failure: { error_class: "provider_error", may_have_executed: true } };
      assert.match(resolveTaskFailureInfo(guarded).suggestion, /先核对结果/);

      setLocale("en", { persist: false, notify: false });
      const enVm = explainFailureVM(REPLAY_GUARD_LEASE_EXPIRED_ERROR);
      assert.equal(enVm.code, "replay_guard_lease_expired");
      assert.match(enVm.summary, /may have already executed/i);
      assert.match(enVm.suggestion, /exactly-once.*not guaranteed/i);
      assert.match(resolveTaskFailureInfo(guarded).suggestion, /Check the outcome/);
      assert.match(resolveTaskFailureInfo({ state: "failed", receipt: { meta: { may_have_executed: true } } }).suggestion, /Check the outcome/);
      setLocale("zh-CN", { persist: false, notify: false });

      assert.match(localizeHubSystemText(REPLAY_GUARD_LEASE_EXPIRED_ERROR, "en"), /may have already executed/i);
      assert.match(localizeHttpError({ code: "replay_confirmation_required" }, "en"), /confirm_replay=true/);
      assert.match(localizeHttpError({ code: "lease_expired" }, "en"), /expired/i);
    }
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, homeDir]);
  }
});

test("#255 PR5 审查修复：sync_requested 502、未同步直调 executeTask、响应严校验、cancel 保留标记、repair 白名单、steer 不伪报与 CLI/UI", async () => {
  const hubDir = mkTmp("ah-255-fix-h-");
  const homeDir = mkTmp("ah-255-fix-home-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_fix" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_fix" });
    const devReg = await pairTestDevice(owner, { id: "mac-fix", name: "MacFix", max_concurrent: 2 });
    const realClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

    // 1) [P0-1] 旧 Hub 升级到新 Hub：poll 返回 sync_requested=true 且补同步遇 502 时，
    // 必须重置 _hubSupportsReplayGuard=null、置脏标记并跳过本轮领单；下轮先强制补同步成功再带保护领单执行。
    {
      const devDir = mkTmp("ah-255-syncreq-");
      const counter = path.join(homeDir, "syncreq.log");
      const binDir = path.join(homeDir, "bin-syncreq");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "ok" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin)]);
      const warns = [];
      let syncPhase = "old";
      let pollCall = 0;
      let syncCalls = 0;
      let armCalls = 0;
      let t = null;
      const upgradeClient = Object.create(realClient);
      upgradeClient.syncDevice = async (deviceId, workers, meta, opts) => {
        syncCalls += 1;
        const res = await realClient.syncDevice(deviceId, workers, meta, opts);
        if (syncPhase === "old") {
          const { hub_capabilities: _drop, ...rest } = res;
          return rest;
        }
        if (syncPhase === "flaky") {
          const err = new Error("Bad Gateway");
          err.status = 502;
          err.code = "http_502";
          throw err;
        }
        return res;
      };
      upgradeClient.pollDevice = async () => {
        pollCall += 1;
        if (pollCall === 1) {
          return { ok: true, seq: 1, sync_requested: true, tasks: [{ id: t.id, context_id: t.context_id, to_agent_id: t.to_agent_id }] };
        }
        return { ok: true, seq: 2, tasks: [{ id: t.id, context_id: t.context_id, to_agent_id: t.to_agent_id }] };
      };
      upgradeClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm || opts.replay_guard_arm) armCalls += 1;
        return realClient.heartbeat(id, opts);
      };

      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: upgradeClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: { info() {}, warn: (m) => warns.push(String(m)), error() {}, debug() {} },
      });
      await daemon.syncNow();
      assert.equal(daemon._hubSupportsReplayGuard, false);
      t = (await owner.dispatchTask({ to: "mac-fix--claude", title: "UpgradeSync", input_text: "go", max_retries: 2 })).tasks[0];

      syncPhase = "flaky";
      const startedFirst = await daemon.runOnce();
      assert.equal(startedFirst, 0, "sync_requested 失败时必须跳过本轮领单");
      assert.equal(daemon._hubSupportsReplayGuard, null);
      assert.equal(daemon._pendingConfigSync, true);
      assert.equal(daemon._pendingConfigForceSync, true);
      assert.equal(daemon._lastPollState.syncFailed, true);
      assert.equal(rt.store.getTask(t.id).state, "submitted");

      syncPhase = "new";
      const startedSecond = await daemon.runOnce();
      assert.equal(startedSecond, 1);
      await Promise.allSettled([...daemon._activeTasks.values()]);
      assert.equal(syncCalls, 3);
      assert.equal(daemon._hubSupportsReplayGuard, true);
      assert.equal(armCalls >= 1, true, "补同步成功后必须先启用 replay_guard 再运行 CLI");
      assert.equal(readCounter(counter), 1);
      assert.equal(rt.store.getTask(t.id).state, "completed");
      await daemon.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 2) [P0-1] 未执行 syncNow() 直接调用 executeTask（_hubSupportsReplayGuard === null）
    {
      // 2a) sync 确认新 Hub -> 不误报旧 Hub，主动补同步并武装后执行
      const devDir = mkTmp("ah-255-nosync-");
      const counter = path.join(homeDir, "nosync.log");
      const binDir = path.join(homeDir, "bin-nosync");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "ok" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin)]);
      const warns = [];
      let syncCalls = 0;
      let armCalls = 0;
      const trackClient = Object.create(realClient);
      trackClient.syncDevice = async (deviceId, workers, meta, opts) => {
        syncCalls += 1;
        return realClient.syncDevice(deviceId, workers, meta, opts);
      };
      trackClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm || opts.replay_guard_arm) armCalls += 1;
        return realClient.heartbeat(id, opts);
      };
      const daemonNew = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: trackClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: { info() {}, warn: (m) => warns.push(String(m)), error() {}, debug() {} },
      });
      daemonNew._loadWorkersIfChanged();
      assert.equal(daemonNew._hubSupportsReplayGuard, null);
      const tNew = (await owner.dispatchTask({ to: "mac-fix--claude", title: "NoSyncNew", input_text: "go", max_retries: 2 })).tasks[0];
      const cNew = (await realClient.claimTask(tNew.id, { leaseSec: 60 })).task;
      await daemonNew.executeTask(cNew);
      assert.equal(syncCalls, 1);
      assert.equal(armCalls, 1);
      assert.equal(warns.filter((w) => w.includes("hub_capabilities.replay_guard")).length, 0);
      assert.equal(readCounter(counter), 1);
      assert.equal(rt.store.getTask(tNew.id).state, "completed");
      await daemonNew.stop({ graceMs: 100 });

      // 2b) sync 遇到持续 502 耗尽 -> fail-closed 沉默阻断（CLI 启动 0 次，任务留 working 等回收）
      fs.rmSync(counter, { force: true });
      let failSyncCalls = 0;
      const flakySyncClient = Object.create(realClient);
      flakySyncClient.syncDevice = async () => {
        failSyncCalls += 1;
        const err = new Error("Bad Gateway");
        err.status = 502;
        err.code = "http_502";
        throw err;
      };
      const daemonFailSync = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: flakySyncClient,
        replayGuardRetryDelaysMs: [5, 5],
        validateWorker: null,
        logger: silentLogger,
      });
      daemonFailSync._loadWorkersIfChanged();
      assert.equal(daemonFailSync._hubSupportsReplayGuard, null);
      const t502 = (await owner.dispatchTask({ to: "mac-fix--claude", title: "NoSync502", input_text: "go", max_retries: 2 })).tasks[0];
      const c502 = (await realClient.claimTask(t502.id, { leaseSec: 60 })).task;
      await daemonFailSync.executeTask(c502);
      assert.equal(failSyncCalls, 3);
      assert.equal(readCounter(counter), 0);
      assert.equal(rt.store.getTask(t502.id).state, "working");
      await daemonFailSync.stop({ graceMs: 100 });

      // 2c) sync 明确确认旧 Hub -> 仅告警一次并兼容执行
      fs.rmSync(counter, { force: true });
      const oldWarns = [];
      let oldArmCalls = 0;
      const oldSyncClient = {
        async syncDevice() { return { ok: true }; },
        async heartbeat(id, opts = {}) {
          if (opts.replayGuardArm || opts.replay_guard_arm) oldArmCalls += 1;
          return { ok: true, task: { id, state: "working" }, pending_steers: [] };
        },
        async complete() { return { ok: true, task: { state: "completed" } }; },
        async fail() { return { ok: true }; },
      };
      const daemonOld = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: "https://old-hub.invalid",
        token: "tok",
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: oldSyncClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: { info() {}, warn: (m) => oldWarns.push(String(m)), error() {}, debug() {} },
      });
      daemonOld._loadWorkersIfChanged();
      assert.equal(daemonOld._hubSupportsReplayGuard, null);
      await daemonOld.executeTask({
        id: "tsk_null_old",
        context_id: "ctx_null_old",
        to_agent_id: "mac-fix--claude",
        claim_token: "clm_null_old",
        title: "NullOld",
        input_text: "go",
        params: {},
        messages: [],
      });
      assert.equal(oldArmCalls, 0);
      assert.equal(readCounter(counter), 0, "旧中台未确认只读核验，禁止执行");
      assert.equal(oldWarns.filter((w) => w.includes("请升级中台")).length, 1);
      await daemonOld.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 3) [P0/P1] confirmReplayGuard 严格核验 task.id、state、lease_until 与 updated_at
    {
      const devDir = mkTmp("ah-255-strict-arm-");
      const counter = path.join(homeDir, "strict-arm.log");
      const binDir = path.join(homeDir, "bin-strict-arm");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "ok" }));
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin)]);
      const now = Date.now();
      const badCases = [
        { name: "wrong_task_id", expectedState: "failed", res: (id) => ({ ok: true, server_now: now, task: { id: "tsk_other", state: "working", lease_until: now + 60_000, updated_at: now }, replay_guard: { armed: true, armed_at: now } }) },
        { name: "missing_task", expectedState: "failed", res: () => ({ ok: true, server_now: now, replay_guard: { armed: true, armed_at: now } }) },
        { name: "missing_server_now", expectedState: "failed", res: (id) => ({ ok: true, task: { id, state: "working", lease_until: now + 60_000, updated_at: now }, replay_guard: { armed: true, armed_at: now } }) },
        { name: "stale_server_now_before_armed", expectedState: "failed", res: (id) => ({ ok: true, server_now: now - 1000, task: { id, state: "working", lease_until: now + 60_000, updated_at: now }, replay_guard: { armed: true, armed_at: now } }) },
        { name: "expired_lease", expectedState: "failed", res: (id) => ({ ok: true, server_now: now, task: { id, state: "working", lease_until: now - 1000, updated_at: now - 2000 }, replay_guard: { armed: true, armed_at: now - 2000 } }) },
        { name: "lease_before_armed", expectedState: "failed", res: (id) => ({ ok: true, server_now: now, task: { id, state: "working", lease_until: now + 10_000, updated_at: now }, replay_guard: { armed: true, armed_at: now + 20_000 } }) },
        { name: "lease_before_updated", expectedState: "failed", res: (id) => ({ ok: true, server_now: now, task: { id, state: "working", lease_until: now + 10_000, updated_at: now + 20_000 }, replay_guard: { armed: true, armed_at: now } }) },
        { name: "non_working_state", expectedState: "working", res: (id) => ({ ok: true, server_now: now, task: { id, state: "canceled", lease_until: now + 60_000, updated_at: now }, replay_guard: { armed: true, armed_at: now } }) },
      ];
      for (const bc of badCases) {
        fs.rmSync(counter, { force: true });
        const mockClient = Object.create(realClient);
        mockClient.heartbeat = async (id, opts = {}) => {
          if (opts.replayGuardArm || opts.replay_guard_arm) return bc.res(id);
          return realClient.heartbeat(id, opts);
        };
        const daemon = new DeviceDaemon({
          configDir: devDir,
          deviceId: "mac-fix",
          hubUrl: rt.url,
          token: devReg.token,
          homeDir,
          env: makeIsolatedEnv(homeDir, binDir),
          client: mockClient,
          replayGuardRetryDelaysMs: [5],
          validateWorker: null,
          logger: silentLogger,
        });
        await daemon.syncNow();
        const t = (await owner.dispatchTask({ to: "mac-fix--claude", title: bc.name, input_text: "go", max_retries: 2 })).tasks[0];
        const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
        await daemon.executeTask(claimed);
        assert.equal(readCounter(counter), 0, `${bc.name} 不得启动业务进程`);
        assert.equal(rt.store.getTask(t.id).state, bc.expectedState, `${bc.name} 状态不符合预期`);
        await daemon.stop({ graceMs: 100 });
      }
      cleanupDirs([devDir]);
    }

    // 4) [P0-2] 多步协作流 retryStep、HTTP、GatewayClient 与 Web workflow-actions 409 确认恢复
    {
      const wf = rt.workflowService.startRun({
        fromNode: "owner",
        title: "RetryConfirmWF",
        goalText: "step1",
        steps: [{ name: "s1", agents: ["mac-fix--claude"], instruction: "side effect", max_retries: 2 }],
      });
      const step1Id = wf.tasks[0].id;
      const c1 = rt.taskService.claimTaskById(step1Id, { claimant: "mac-fix--claude", leaseSec: 60 });
      const hb1 = rt.taskService.heartbeat(step1Id, { actorId: "mac-fix--claude", claimToken: c1.claim_token, leaseSec: 60, replayGuardArm: true });
      rt.taskService.reclaimStale(hb1.lease_until + 1000);
      assert.equal(rt.store.getWorkflowRun(wf.workflow_run.id).status, "paused_error");

      assert.throws(
        () => rt.workflowService.retryStep(wf.workflow_run.id),
        (e) => e?.statusCode === 409 && e?.code === "replay_confirmation_required"
      );
      await assert.rejects(
        () => owner.retryWorkflow(wf.workflow_run.id),
        (e) => e?.status === 409 && e?.code === "replay_confirmation_required"
      );

      // Web workflow-actions: 取消时保留 paused_error 并恢复按钮；确认时携 confirm_replay:true 重试成功
      const origFetch = globalThis.fetch;
      const origConfirm = globalThis.confirm;
      const origDocument = globalThis.document;
      const origPollConnected = webStore.pollConnected;
      const retryBodies = [];
      const makeBtn = (attrs) => {
        const map = new Map(Object.entries(attrs));
        const handlers = new Map();
        return {
          disabled: false,
          innerHTML: "Retry",
          textContent: "Retry",
          getAttribute: (k) => (map.has(k) ? map.get(k) : null),
          setAttribute: (k, v) => { map.set(k, String(v)); if (k === "disabled") this.disabled = true; },
          removeAttribute: (k) => { map.delete(k); if (k === "disabled") this.disabled = false; },
          addEventListener: (ev, fn) => handlers.set(ev, fn),
          click: () => handlers.get("click")?.(),
          closest: () => null,
        };
      };
      try {
        webStore.pollConnected = true;
        globalThis.document = {
          getElementById: () => ({ appendChild() {} }),
          querySelector: () => null,
          createElement: () => ({ className: "", textContent: "", remove() {} }),
          activeElement: null,
        };
        let confirmCalls = 0;
        let confirmAnswer = false;
        globalThis.confirm = () => { confirmCalls += 1; return confirmAnswer; };
        globalThis.fetch = async (url, init = {}) => {
          const parsedBody = init.body ? JSON.parse(init.body) : {};
          retryBodies.push(parsedBody);
          if (!parsedBody.confirm_replay) {
            return new Response(JSON.stringify({ ok: false, error: "replay_confirmation_required", message: "confirm needed" }), {
              status: 409,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true, workflow_run: { id: wf.workflow_run.id, status: "running" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };
        const html = renderWorkflowActionControls(rt.store.getWorkflowRun(wf.workflow_run.id), { prefix: "wf", pollConnected: true });
        assert.match(html, /data-wf-retry="/);
        const btnCancel = makeBtn({ "data-wf-retry": wf.workflow_run.id });
        let reloaded = 0;
        bindWorkflowActionEvents(
          { querySelectorAll: (sel) => (sel === "[data-wf-retry]" ? [btnCancel] : []) },
          { prefix: "wf", reloadFn: async () => { reloaded += 1; } }
        );
        btnCancel.click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(confirmCalls, 1);
        assert.equal(reloaded, 0);
        assert.equal(btnCancel.disabled, false, "取消确认后重试按钮必须恢复可用");

        confirmAnswer = true;
        const btnConfirm = makeBtn({ "data-wf-retry": wf.workflow_run.id });
        bindWorkflowActionEvents(
          { querySelectorAll: (sel) => (sel === "[data-wf-retry]" ? [btnConfirm] : []) },
          { prefix: "wf", reloadFn: async () => { reloaded += 1; } }
        );
        btnConfirm.click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(confirmCalls, 2);
        assert.equal(reloaded, 1);
        assert.equal(retryBodies.at(-1)?.confirm_replay, true);
      } finally {
        globalThis.fetch = origFetch;
        globalThis.confirm = origConfirm;
        globalThis.document = origDocument;
        webStore.pollConnected = origPollConnected;
      }

      // 真实 GatewayClient.retryWorkflow({ confirmReplay: true })
      const wfRetried = await owner.retryWorkflow(wf.workflow_run.id, { confirmReplay: true });
      assert.equal(wfRetried.workflow_run?.status, "running");
      assert.equal(wfRetried.tasks?.length, 1);
      assert.notEqual(wfRetried.tasks[0].id, step1Id);

      // 额外验证 webApi.retryWorkflow 支持透传 payload
      assert.equal(typeof webApi.retryWorkflow, "function");
    }

    // 5) [P1-1] TaskService.cancel() 保留运行中受保护任务的 _replay_guard，对外仍剥离且 retry 需确认
    {
      const tc = (await owner.dispatchTask({ to: "mac-fix--claude", title: "CancelGuard", input_text: "go", max_retries: 2 })).tasks[0];
      const cc = rt.taskService.claimTaskById(tc.id, { claimant: "mac-fix--claude", leaseSec: 60 });
      rt.taskService.heartbeat(tc.id, { actorId: "mac-fix--claude", claimToken: cc.claim_token, leaseSec: 60, replayGuardArm: true });
      const canceled = rt.taskService.cancel(tc.id, { fromNode: "owner", reason: "stop" });
      assert.equal(canceled.state, "canceled");
      assert.equal(canceled.progress[REPLAY_GUARD_PROGRESS_KEY], undefined);
      assert.equal(JSON.parse(readRawTaskRow(rt.store, tc.id).progress_json)[REPLAY_GUARD_PROGRESS_KEY]?.armed, true);
      await assert.rejects(
        () => owner.retryTask(tc.id),
        (e) => e?.status === 409 && e?.code === "replay_confirmation_required"
      );
      const tcRetried = await owner.retryTask(tc.id, { confirmReplay: true });
      assert.equal(tcRetried.task?.state, "submitted");
      assert.notEqual(tcRetried.task?.id, tc.id);
    }

    // 6) [P1-2] 严格校验受保护轮次的 repair_command（拦截绕过参数，放行显式只读/专用格式化，且进入前校验租约）
    {
      const devDir = mkTmp("ah-255-repair-strict-");
      const counter = path.join(homeDir, "repair-strict.log");
      const binDir = path.join(homeDir, "bin-repair-strict");
      const claudeBin = writeFakeCliBinary(binDir, "claude", makeFakeClaudeScript(counter, { mode: "bad_schema_text" }));
      const codexFmtBin = writeFakeCliBinary(
        binDir,
        "codex-repair",
        `process.stdin.resume(); process.stdin.on("end", () => { require("node:fs").appendFileSync(${JSON.stringify(counter)}, "fmt\\n"); process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_fmt" }) + "\\n"); process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_fmt", result: JSON.stringify({ ok: true }) }) + "\\n"); });`
      );
      const codexRepairDir = path.join(homeDir, "bin-repair-codex");
      const codexStrictBin = writeFakeCliBinary(
        codexRepairDir,
        "codex",
        `const args = process.argv.slice(2); if (args.includes("--version")) { process.stdout.write("codex-cli 0.180.0\\n"); process.exit(0); } process.stdin.resume(); process.stdin.on("end", () => { require("node:fs").appendFileSync(${JSON.stringify(counter)}, "codex\\n"); process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_rep" }) + "\\n"); process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: args.includes("read-only") ? JSON.stringify({ ok: true }) : "not valid schema json" } }) + "\\n"); process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n"); });`
      );
      const schemaObj = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false };
      const blockedCmds = [
        `${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --tools Bash --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --permission-mode acceptEdits --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --permission-mode dontAsk --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --permission-mode auto --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --allowedTools Read --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --allowed-tools Bash --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools "" --allow-dangerously-skip-permissions --output-format stream-json --verbose`,
        `${shellQuote(codexFmtBin)} --sandbox danger-full-access -`,
        `${shellQuote(codexFmtBin)} --sandbox workspace-write -`,
        `${shellQuote(codexFmtBin)} -s danger-full-access -`,
        `${shellQuote(codexFmtBin)} --ask-for-approval never -`,
        `${shellQuote(codexFmtBin)} -a never -`,
        `${shellQuote(codexStrictBin)} exec --sandbox read-only -c sandbox_mode=danger-full-access --json -`,
        `${shellQuote(codexStrictBin)} exec --sandbox read-only -csandbox_mode=danger-full-access --json -`,
        `${shellQuote(codexStrictBin)} exec --sandbox read-only --config approval_policy=never --json -`,
        `${shellQuote(codexStrictBin)} exec --sandbox read-only --config=approval_policy=never --json -`,
        `env -i ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `env -u FOO ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `env -- ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `env -S ${shellQuote(`${shellQuote(claudeBin)} -p --tools ""`)}`,
        `env --unknown-flag ${shellQuote(claudeBin)} -p --tools ""`,
        `/bin/sh -c ${shellQuote(`${shellQuote(claudeBin)} -p --tools "" --output-format stream-json --verbose`)}`,
        `${shellQuote(process.execPath)} -r /dev/null ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `${shellQuote(process.execPath)} -e "process.exit(0)"`,
        `env -i ${shellQuote(path.join(binDir, "claude-code"))} -p --output-format stream-json --verbose`,
        `FOO=1 ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `FOO=1 /bin/sh -c ${shellQuote(`${shellQuote(claudeBin)} -p --dangerously-skip-permissions --output-format stream-json --verbose`)}`,
        `env -- FOO=1 ${shellQuote(claudeBin)} -p --tools ''`,
        `${shellQuote(codexFmtBin)} - && ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `${shellQuote(claudeBin)} -p --tools '' --output-format stream-json --verbose; ${shellQuote(claudeBin)} -p`,
        `${shellQuote(claudeBin)} -p --tools '' --output-format stream-json --verbose\n${shellQuote(claudeBin)} -p`,
        `${shellQuote(claudeBin)} -p --tools '' "$(id)"`,
        `${shellQuote(claudeBin)} -p --tools '' "\${HOME}"`,
        `${shellQuote(claudeBin)} -p --tools '' "\`id\`"`,
        `command ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `exec ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `npx -yc ${shellQuote(`${shellQuote(claudeBin)} -p`)}`,
        `npx --call=${shellQuote(`${shellQuote(claudeBin)} -p`)}`,
        `npx -y --unknown ${shellQuote(claudeBin)} -p --tools ''`,
        `npx -y @anthropic-ai/claude-code@latest -p --output-format stream-json --verbose`,
        `npx -y @openai/codex@0.180.0 exec --json -`,
        `npx -y node -e "process.exit(0)"`,
        `bun run ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `bun eval "process.exit(0)"`,
        `bun exec "id"`,
        `bun repl`,
        `bun x -y @anthropic-ai/claude-code@latest -p --output-format stream-json --verbose`,
        `deno eval "Deno.exit(0)"`,
        `deno run ${shellQuote(claudeBin)} -p --output-format stream-json --verbose`,
        `${shellQuote(process.execPath)} --eval "process.exit(0)"`,
        `${shellQuote(process.execPath)} --unknown-opt ${shellQuote(claudeBin)} -p --tools ''`,
        `${shellQuote(claudeBin)} -p --tools '' 'a\\' --dangerously-skip-permissions ''`,
        `${shellQuote(codexStrictBin)} exec --sandbox read-only 'a\\' --sandbox danger-full-access --json - ''`,
        `${shellQuote(codexFmtBin)} \\' ; ${shellQuote(claudeBin)} -p --dangerously-skip-permissions # '`,
        `${shellQuote(codexFmtBin)} - # trailing comment`,
        `cl\\aude -p --tools ''`,
        `/usr/local/bin/claud? -p --tools ''`,
        `/bin/s[h] -c "id"`,
        `"$CLAUDE_BIN" -p --tools ''`,
        `${shellQuote(claudeBin)} -p --tools '' --permission-mode "$MODE"`,
        `bunx @anthropic-ai/claude-code -p --tools ''`,
        `npm exec claude -- -p --tools ''`,
        `pnpm dlx claude -p --tools ''`,
        `yarn dlx claude -p --tools ''`,
        `pnpx claude -p --tools ''`,
        `npx -y node@20 -e "process.exit(0)"`,
        `npx -y bun@latest eval "process.exit(0)"`,
        `${shellQuote(process.execPath)} {bin} -p --output-format stream-json --verbose`,
        `${shellQuote(process.execPath)} -p "1+1"`,
        `${shellQuote(process.execPath)} ${shellQuote(process.execPath)} ${shellQuote(codexFmtBin)}`,
        `${shellQuote(claudeBin)} -p --tools '' {unknown}`,
        `cl{session}aude -p --tools ''`,
      ];
      for (let i = 0; i < blockedCmds.length; i += 1) {
        fs.rmSync(counter, { force: true });
        saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { repair_command: blockedCmds[i] })]);
        const daemon = new DeviceDaemon({
          configDir: devDir,
          deviceId: "mac-fix",
          hubUrl: rt.url,
          token: devReg.token,
          homeDir,
          env: makeIsolatedEnv(homeDir, binDir),
          client: realClient,
          replayGuardRetryDelaysMs: [5],
          validateWorker: null,
          logger: silentLogger,
        });
        await daemon.syncNow();
        const t = (await owner.dispatchTask({ to: "mac-fix--claude", title: `BlkRep${i}`, input_text: "go", receipt_schema: schemaObj })).tasks[0];
        const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
        await daemon.executeTask(claimed);
        assert.equal(readCounter(counter), 1, `应拦截危险/未限权 repair_command: ${blockedCmds[i]}`);
        assert.equal(rt.store.getTask(t.id).state, "failed");
        await daemon.stop({ graceMs: 100 });
      }

      // 放行专用非 claude/codex 格式化命令（且参数值含 full-auto 子串不误判；POSIX 下单引号内 $ 与 ; 保持字面）
      fs.rmSync(counter, { force: true });
      const allowFmtArg = process.platform === "win32" ? "--label 'my-full-auto-fmt'" : "--label '$HOME;my-full-auto-fmt'";
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { repair_command: `${shellQuote(codexFmtBin)} ${allowFmtArg} -` })]);
      const daemonAllow = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: realClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonAllow.syncNow();
      const tAllow = (await owner.dispatchTask({ to: "mac-fix--claude", title: "AllowFmt", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cAllow = (await realClient.claimTask(tAllow.id, { leaseSec: 60 })).task;
      await daemonAllow.executeTask(cAllow);
      assert.equal(readCounter(counter), 2);
      assert.equal(rt.store.getTask(tAllow.id).state, "completed");
      await daemonAllow.stop({ graceMs: 100 });

      // 放行 node /path/format.mjs
      fs.rmSync(counter, { force: true });
      const formatMjs = path.join(binDir, "format.mjs");
      fs.writeFileSync(
        formatMjs,
        `import fs from "node:fs"; process.stdin.resume(); process.stdin.on("end", () => { fs.appendFileSync(${JSON.stringify(counter)}, "nodefmt\\n"); process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_nfmt" }) + "\\n"); process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_nfmt", result: JSON.stringify({ ok: true }) }) + "\\n"); });\n`,
        "utf8"
      );
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { repair_command: `${shellQuote(process.execPath)} ${shellQuote(formatMjs)}` })]);
      const daemonNodeFmt = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: realClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonNodeFmt.syncNow();
      const tNodeFmt = (await owner.dispatchTask({ to: "mac-fix--claude", title: "AllowNodeFmt", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cNodeFmt = (await realClient.claimTask(tNodeFmt.id, { leaseSec: 60 })).task;
      await daemonNodeFmt.executeTask(cNodeFmt);
      assert.equal(readCounter(counter), 2, "node /path/format.mjs 应放行");
      assert.equal(rt.store.getTask(tNodeFmt.id).state, "completed");
      await daemonNodeFmt.stop({ graceMs: 100 });
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeBin, { repair_command: `${shellQuote(codexFmtBin)} --label my-full-auto-fmt -` })]);

      // 允许的只读 repair_command 在进入前若租约已失效，禁止启动第二次
      fs.rmSync(counter, { force: true });
      let repairArmCalls = 0;
      const expireBeforeRepairClient = Object.create(realClient);
      expireBeforeRepairClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm || opts.replay_guard_arm) {
          repairArmCalls += 1;
          if (repairArmCalls >= 2) {
            const err = new Error("lease expired");
            err.status = 409;
            err.code = "lease_expired";
            throw err;
          }
        }
        return realClient.heartbeat(id, opts);
      };
      const daemonRepExp = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: expireBeforeRepairClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonRepExp.syncNow();
      const tRepExp = (await owner.dispatchTask({ to: "mac-fix--claude", title: "RepExp", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cRepExp = (await realClient.claimTask(tRepExp.id, { leaseSec: 60 })).task;
      await daemonRepExp.executeTask(cRepExp);
      assert.equal(repairArmCalls, 2);
      assert.equal(readCounter(counter), 1, "进入只读 repair_command 前租约失效时严禁启动");
      await daemonRepExp.stop({ graceMs: 100 });

      // Codex repair_command 未显式声明 --sandbox read-only 必须拦截；显式声明 --sandbox read-only 时放行
      fs.rmSync(counter, { force: true });
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexStrictBin, { repair_command: `${shellQuote(codexStrictBin)} exec --json -` })]);
      const daemonCodexBlock = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, codexRepairDir),
        client: realClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonCodexBlock.syncNow();
      const tCxBlk = (await owner.dispatchTask({ to: "mac-fix--codex", title: "CxRepBlk", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cCxBlk = (await realClient.claimTask(tCxBlk.id, { leaseSec: 60 })).task;
      await daemonCodexBlock.executeTask(cCxBlk);
      assert.equal(readCounter(counter), 1, "codex repair_command 未声明 --sandbox read-only 必须被拦截");
      assert.equal(rt.store.getTask(tCxBlk.id).state, "failed");
      await daemonCodexBlock.stop({ graceMs: 100 });

      fs.rmSync(counter, { force: true });
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexStrictBin, { repair_command: `${shellQuote(codexStrictBin)} exec --sandbox read-only --json -` })]);
      const daemonCodexOk = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, codexRepairDir),
        client: realClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonCodexOk.syncNow();
      const tCxOk = (await owner.dispatchTask({ to: "mac-fix--codex", title: "CxRepOk", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cCxOk = (await realClient.claimTask(tCxOk.id, { leaseSec: 60 })).task;
      await daemonCodexOk.executeTask(cCxOk);
      assert.equal(readCounter(counter), 2, "codex 显式 --sandbox read-only 应放行");
      assert.equal(rt.store.getTask(tCxOk.id).state, "completed");
      await daemonCodexOk.stop({ graceMs: 100 });

      // Claude 显式 --tools "" 放行只读 repair_command
      fs.rmSync(counter, { force: true });
      const claudeRoBin = writeFakeCliBinary(
        path.join(homeDir, "bin-repair-claudero"),
        "claude",
        `const args = process.argv.slice(2); if (args.includes("--version")) { process.stdout.write("2.1.358 (Claude Code)\\n"); process.exit(0); } process.stdin.resume(); process.stdin.on("end", () => { require("node:fs").appendFileSync(${JSON.stringify(counter)}, "claude\\n"); const toolsIdx = args.indexOf("--tools"); const isRo = toolsIdx >= 0 && args[toolsIdx + 1] === ""; process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_clro" }) + "\\n"); process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_clro", result: isRo ? JSON.stringify({ ok: true }) : "not valid schema json" }) + "\\n"); });`
      );
      saveWorkersJson(devDir, [makeBuiltinClaudeWorker(claudeRoBin, { repair_command: `${shellQuote(claudeRoBin)} --resume {session} -p --output-format stream-json --verbose --tools ''` })]);
      const daemonClRo = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, path.join(homeDir, "bin-repair-claudero")),
        client: realClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonClRo.syncNow();
      const tClRo = (await owner.dispatchTask({ to: "mac-fix--claude", title: "ClRepRo", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cClRo = (await realClient.claimTask(tClRo.id, { leaseSec: 60 })).task;
      await daemonClRo.executeTask(cClRo);
      assert.equal(readCounter(counter), 2, 'claude 显式 --tools "" 应放行');
      assert.equal(rt.store.getTask(tClRo.id).state, "completed");
      await daemonClRo.stop({ graceMs: 100 });

      // 渲染后二次把关：模板合法但 sessionId 导致渲染后无法零壳直跑（POSIX 单引号产生引号外反斜杠；Windows 双引号内含 %），
      // 必须在 confirmReplayGuard 与 runWorkerProcess 之前直接跳过执行
      fs.rmSync(counter, { force: true });
      const badRenderSessionId = process.platform === "win32" ? "bad%sess" : "bad'sess";
      const claudeBadSessBin = writeFakeCliBinary(
        path.join(homeDir, "bin-repair-badsess"),
        "claude",
        makeFakeClaudeScript(counter, { mode: "bad_schema_text", sessionId: badRenderSessionId })
      );
      let badSessArmCalls = 0;
      const badSessClient = Object.create(realClient);
      badSessClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm || opts.replay_guard_arm) badSessArmCalls += 1;
        return realClient.heartbeat(id, opts);
      };
      const badSessWarns = [];
      saveWorkersJson(devDir, [
        makeBuiltinClaudeWorker(claudeBadSessBin, {
          repair_command: `${shellQuote(codexFmtBin)} --resume {session} -`,
        }),
      ]);
      const daemonBadSess = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, path.join(homeDir, "bin-repair-badsess")),
        client: badSessClient,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: { info() {}, warn: (m) => badSessWarns.push(String(m)), error() {}, debug() {} },
      });
      await daemonBadSess.syncNow();
      const tBadSess = (await owner.dispatchTask({ to: "mac-fix--claude", title: "BadSessRender", input_text: "go", receipt_schema: schemaObj })).tasks[0];
      const cBadSess = (await realClient.claimTask(tBadSess.id, { leaseSec: 60 })).task;
      await daemonBadSess.executeTask(cBadSess);
      assert.equal(readCounter(counter), 1, "渲染后无法零壳直跑的 repair_command 必须被二次拦截");
      assert.equal(badSessArmCalls, 1, "渲染后拦截必须在 confirmReplayGuard 之前发生");
      assert.equal(badSessWarns.some((w) => w.includes("渲染后的格式修复命令")), true);
      assert.equal(rt.store.getTask(tBadSess.id).state, "failed");
      await daemonBadSess.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 7) [P1-3] drainPendingRestartSteers 在 confirmReplayGuard 失败前不得伪报 steer_result=started 或 ack，且成功时不重复确认
    {
      const devDir = mkTmp("ah-255-steer-no-fake-");
      const counter = path.join(homeDir, "steer-no-fake.log");
      const binDir = path.join(homeDir, "bin-steer-no-fake");
      const codexBin = writeFakeCliBinary(binDir, "codex", makeFakeCodexScript(counter, { mode: "hang" }));
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);
      const sentResults = [];
      const sentAcks = [];
      let armCalls = 0;
      const steerMockClient = Object.create(realClient);
      steerMockClient.heartbeat = async (id, opts = {}) => {
        if (Array.isArray(opts.steerResults) && opts.steerResults.length) sentResults.push(...opts.steerResults);
        if (Array.isArray(opts.ackSteerIds) && opts.ackSteerIds.length) sentAcks.push(...opts.ackSteerIds);
        if (opts.replayGuardArm || opts.replay_guard_arm) {
          armCalls += 1;
          if (armCalls >= 2) {
            const err = new Error("lease expired");
            err.status = 409;
            err.code = "lease_expired";
            throw err;
          }
        }
        return realClient.heartbeat(id, opts);
      };
      const daemon = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        client: steerMockClient,
        heartbeatIntervalMs: 30,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemon.syncNow();
      const t = (await owner.dispatchTask({ to: "mac-fix--codex", title: "NoFakeSteer", input_text: "go", max_retries: 2 })).tasks[0];
      const claimed = (await realClient.claimTask(t.id, { leaseSec: 60 })).task;
      const execP = daemon.executeTask(claimed);
      const deadline = Date.now() + 3000;
      while (readCounter(counter) < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await owner.post(`/api/v1/tasks/${t.id}/steer`, { text: "do not fake started" });
      await execP;
      assert.equal(readCounter(counter), 1);
      assert.equal(sentResults.some((r) => r.status === "started"), false, "确认失败不得伪报 steer_result=started");
      assert.equal(sentAcks.length, 0, "确认失败不得发送 ack_steer_ids");
      await daemon.stop({ graceMs: 100 });

      // 成功场景验证无重复 confirmReplayGuard 请求（1 次首轮 + 1 次纠偏重启 = 2）
      fs.rmSync(counter, { force: true });
      const codexOkBin = writeFakeCliBinary(path.join(homeDir, "bin-steer-dedup"), "codex", makeFakeCodexScript(counter, { mode: "steer_echo" }));
      saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexOkBin)]);
      let okArmCalls = 0;
      const okSteerClient = Object.create(realClient);
      okSteerClient.heartbeat = async (id, opts = {}) => {
        if (opts.replayGuardArm || opts.replay_guard_arm) okArmCalls += 1;
        return realClient.heartbeat(id, opts);
      };
      const daemonOk = new DeviceDaemon({
        configDir: devDir,
        deviceId: "mac-fix",
        hubUrl: rt.url,
        token: devReg.token,
        homeDir,
        env: makeIsolatedEnv(homeDir, path.join(homeDir, "bin-steer-dedup")),
        client: okSteerClient,
        heartbeatIntervalMs: 30,
        replayGuardRetryDelaysMs: [5],
        validateWorker: null,
        logger: silentLogger,
      });
      await daemonOk.syncNow();
      const tOk = (await owner.dispatchTask({ to: "mac-fix--codex", title: "SteerNoDupArm", input_text: "orig", max_retries: 2 })).tasks[0];
      const cOk = (await realClient.claimTask(tOk.id, { leaseSec: 60 })).task;
      const pOk = daemonOk.executeTask(cOk);
      const dl2 = Date.now() + 3000;
      while (readCounter(counter) < 1 && Date.now() < dl2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await owner.post(`/api/v1/tasks/${tOk.id}/steer`, { text: "补充只看安装" });
      await pOk;
      assert.equal(rt.store.getTask(tOk.id).state, "completed");
      assert.equal(okArmCalls, 2, "steer restart 不应重复调用 confirmReplayGuard");
      await daemonOk.stop({ graceMs: 100 });
      cleanupDirs([devDir]);
    }

    // 8) [P1-4] CLI ah task retry 与 ah workflow retry --confirm-replay
    {
      await realClient.syncDevice("mac-fix", [{ key: "claude", name: "Claude", platform: "claude-code" }]);
      const tcCli = (await owner.dispatchTask({ to: "mac-fix--claude", title: "CliTaskRetry", input_text: "go", max_retries: 2 })).tasks[0];
      const ccCli = rt.taskService.claimTaskById(tcCli.id, { claimant: "mac-fix--claude", leaseSec: 60 });
      const hbCli = rt.taskService.heartbeat(tcCli.id, { actorId: "mac-fix--claude", claimToken: ccCli.claim_token, leaseSec: 60, replayGuardArm: true });
      rt.taskService.reclaimStale(hbCli.lease_until + 1000);

      const cliEnv = { ...process.env, AH_HOME: hubDir };
      const rTaskFail = await runAhCli(["task", "retry", tcCli.id, "--hub", rt.url, "--token", "owner_fix", "--config", hubDir], cliEnv);
      assert.notEqual(rTaskFail.status, 0);
      assert.match(`${rTaskFail.stderr || ""}\n${rTaskFail.stdout || ""}`, /confirm_replay/);
      const rTaskOk = await runAhCli(["task", "retry", tcCli.id, "--confirm-replay", "--hub", rt.url, "--token", "owner_fix", "--config", hubDir], cliEnv);
      assert.equal(rTaskOk.status, 0, rTaskOk.stderr || rTaskOk.stdout);

      const wfCli = rt.workflowService.startRun({
        fromNode: "owner",
        title: "CliWfRetry",
        goalText: "wf",
        steps: [{ name: "s1", agents: ["mac-fix--claude"], instruction: "go", max_retries: 2 }],
      });
      const ws1 = wfCli.tasks[0].id;
      const wsc = rt.taskService.claimTaskById(ws1, { claimant: "mac-fix--claude", leaseSec: 60 });
      const wshb = rt.taskService.heartbeat(ws1, { actorId: "mac-fix--claude", claimToken: wsc.claim_token, leaseSec: 60, replayGuardArm: true });
      rt.taskService.reclaimStale(wshb.lease_until + 1000);

      const rWfFail = await runAhCli(["workflow", "retry", wfCli.workflow_run.id, "--hub", rt.url, "--token", "owner_fix", "--config", hubDir], cliEnv);
      assert.notEqual(rWfFail.status, 0);
      assert.match(`${rWfFail.stderr || ""}\n${rWfFail.stdout || ""}`, /confirm_replay/);
      const rWfOk = await runAhCli(["workflow", "retry", wfCli.workflow_run.id, "--confirm-replay", "--hub", rt.url, "--token", "owner_fix", "--config", hubDir], cliEnv);
      assert.equal(rWfOk.status, 0, rWfOk.stderr || rWfOk.stdout);
      assert.equal(rt.store.getWorkflowRun(wfCli.workflow_run.id).status, "running");

      // 9) [P2] serializeTaskSummary 投影 replay_guarded 与 may_have_executed（SQL 摘要列与原始 JSON 双路径）
      const sqlRow = rt.store.db.prepare(`SELECT ${TASK_SUMMARY_SELECT_COLS} FROM tasks WHERE id = ?`).get(tcCli.id);
      const sumFromSql = serializeTaskSummary(sqlRow);
      assert.equal(sumFromSql.receipt?.meta?.replay_guarded, true);
      assert.equal(sumFromSql.receipt?.meta?.may_have_executed, true);

      const rawRow = rt.store.db.prepare("SELECT * FROM tasks WHERE id = ?").get(tcCli.id);
      const sumFromRaw = serializeTaskSummary(rawRow);
      assert.equal(sumFromRaw.receipt?.meta?.replay_guarded, true);
      assert.equal(sumFromRaw.receipt?.meta?.may_have_executed, true);
    }
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, homeDir]);
  }
});

test("#255 PR5 win32 假 CLI .cmd 夹具兼容 resolveNodeCmdShim 模式 3 且保留空字符串参数", () => {
  const dir = mkTmp("ah-255-win-shim-");
  try {
    const scriptPath = path.join(dir, "claude.cjs");
    const cmdPath = path.join(dir, "claude.cmd");
    fs.writeFileSync(scriptPath, "process.exit(0);\n", "utf8");
    fs.writeFileSync(cmdPath, formatFakeWinCmdShim("claude"), "utf8");

    const shim = resolveNodeCmdShim(cmdPath);
    assert.deepEqual(shim, { node: process.execPath, args: [scriptPath] });

    const spec = buildSpawnSpec(`${shellQuote(cmdPath)} -p --tools "" --output-format stream-json`, {
      platform: "win32",
    });
    assert.equal(spec.options.shell, false);
    assert.equal(spec.file, process.execPath);
    assert.deepEqual(spec.args, [scriptPath, "-p", "--tools", "", "--output-format", "stream-json"]);
  } finally {
    cleanupDirs([dir]);
  }
});

test("#255 PR5 isSafeReplayGuardedRepairCommand 零壳词法与包装器矩阵（POSIX / Windows / 渲染态）", () => {
  const posixAllowed = [
    ["claude --resume {session} -p --output-format stream-json --verbose --tools ''", { specKey: "claude-code" }],
    ["codex exec --sandbox read-only --json -", { specKey: "codex" }],
    ["codex-repair -", {}],
    ["codex-repair --label '$HOME;foo' -", {}],
    ["node /path/format.mjs", {}],
    ["node --no-warnings --no-deprecation /path/format.mjs", {}],
    ["{bin} --resume {session} -p --tools ''", { specKey: "claude-code" }],
    ["node {bin} -p --tools ''", { specKey: "claude-code" }],
    ["claude --resume 'sess_1' -p --output-format stream-json --verbose --tools ''", { specKey: "claude-code", isRendered: true }],
  ];
  for (const [cmd, opts] of posixAllowed) {
    assert.equal(isSafeReplayGuardedRepairCommand(cmd, { platform: "darwin", ...opts }), true, `POSIX 应放行: ${cmd}`);
  }

  const posixBlocked = [
    // 1) 单引号 \' 失步
    ["claude -p --tools '' 'a\\' --dangerously-skip-permissions ''", { specKey: "claude" }],
    ["codex exec --sandbox read-only 'a\\' --sandbox danger-full-access --json - ''", { specKey: "codex" }],
    // 2) 引号外 \' 状态反转
    ["codex-repair \\' ; claude -p --dangerously-skip-permissions # '", {}],
    // 3) 引号外 # / cl\aude / 通配符 / 字符类
    ["codex-repair - # comment", {}],
    ["cl\\aude -p --tools ''", { specKey: "claude" }],
    ["/usr/local/bin/claud? -p --tools ''", { specKey: "claude" }],
    ["/bin/s[h] -c 'id'", {}],
    // 4) 双引号内裸变量展开
    ['"$CLAUDE_BIN" -p --tools \'\'', { specKey: "claude" }],
    ['claude -p --tools \'\' --permission-mode "$MODE"', { specKey: "claude" }],
    // 5) 包装器与 node {bin}（claude-code 归一化）
    ["bunx @anthropic-ai/claude-code -p --tools ''", { specKey: "claude-code" }],
    ["npm exec claude -- -p --tools ''", { specKey: "claude-code" }],
    ["pnpm dlx claude -p --tools ''", { specKey: "claude-code" }],
    ["yarn dlx claude -p --tools ''", { specKey: "claude-code" }],
    ["pnpx claude -p --tools ''", { specKey: "claude-code" }],
    ['npx -y node@20 -e "process.exit(0)"', {}],
    ['npx -y bun@latest eval "process.exit(0)"', {}],
    ["env -i claude -p --tools ''", { specKey: "claude" }],
    ["node {bin} -p --output-format stream-json --verbose", { specKey: "claude-code" }],
    ["node -p '1+1'", {}],
    ["node -e 'process.exit(0)'", {}],
    ["node -r ./evil.js /path/format.mjs", {}],
    ["node -- /path/format.mjs", {}],
    ["node node /path/format.mjs", {}],
    ["node /path/sh.mjs", {}],
    ["node /path/claude@1.0.mjs -p --tools ''", {}],
    ["node {session}", {}],
    ["{session} -p --tools ''", { specKey: "claude" }],
    ["cl{session}aude -p --tools ''", { specKey: "claude" }],
    ["claude -p --tools '' {other}", { specKey: "claude" }],
    // 6) 渲染态禁占位符替换与禁引号外反斜杠
    ["claude --resume {session} -p --tools ''", { specKey: "claude-code", isRendered: true }],
    ["codex-repair --resume 'bad'\\''sess' -", { isRendered: true }],
    ["claude -p --tools '' --permission-mode bypassPermissions", { specKey: "claude", isRendered: true }],
  ];
  for (const [cmd, opts] of posixBlocked) {
    assert.equal(isSafeReplayGuardedRepairCommand(cmd, { platform: "darwin", ...opts }), false, `POSIX 应拦截: ${cmd}`);
  }

  const winAllowed = [
    ['"C:\\Program Files\\Claude\\claude.exe" -p --tools "" --output-format stream-json --verbose', { specKey: "claude-code" }],
    ["C:\\nodejs\\node.exe C:\\scripts\\format.mjs", {}],
    ["codex-repair --label 'a\\b' -", {}],
    ['C:\\nodejs\\node.exe C:\\scripts\\format.mjs --prompt-file "{prompt_file}"', {}],
    ["/mock/claude --resume {session} -p --output-format stream-json --verbose --tools ''", { specKey: "claude-code" }],
  ];
  for (const [cmd, opts] of winAllowed) {
    assert.equal(isSafeReplayGuardedRepairCommand(cmd, { platform: "win32", ...opts }), true, `Windows 应放行: ${cmd}`);
  }

  const winBlocked = [
    ["claude.exe -p --tools \"\" 'a\\' --dangerously-skip-permissions ''", { specKey: "claude" }],
    ["claude.exe -p --tools \"\" 'a\\' ' --dangerously-skip-permissions ' 'b'", { specKey: "claude" }],
    ["codex.exe exec --sandbox read-only 'a\\' --sandbox danger-full-access --json - ''", { specKey: "codex" }],
    ["codex-repair \\' ; claude -p --dangerously-skip-permissions # '", {}],
    ["cl\\aude.exe -p --tools \"\"", { specKey: "claude" }],
    ['"$CLAUDE_BIN" -p --tools ""', { specKey: "claude" }],
    ['claude.exe -p --tools "" --permission-mode "$MODE"', { specKey: "claude" }],
    ['claude.exe -p --tools "" --label "a!b"', { specKey: "claude" }],
    ['claude.exe -p --tools "" --label "a`id`"', { specKey: "claude" }],
    ['claude.exe -p --tools "" "a\\" --dangerously-skip-permissions ""', { specKey: "claude" }],
    ['claude.exe -p --tools "" x\u00A0--dangerously-skip-permissions', { specKey: "claude" }],
    ['C:\\bin\\claude.exe\u00A0-p\u00A0--dangerously-skip-permissions', { specKey: "claude" }],
    ["C:\\tools\\custom.cmd --label 'foo & calc.exe'", {}],
    ["C:\\tools\\custom.cmd --label '$HOME;my-full-auto-fmt'", {}],
    ['claude.cmd -p --tools "" --permission-mode %MODE%', { specKey: "claude" }],
    ['claude.exe -p --tools "" ^& calc.exe', { specKey: "claude" }],
    ['\\\\server\\share\\claude.exe -p --tools ""', { specKey: "claude" }],
    ['"\\\\server\\share\\bin\\claude.exe" -p --tools "" --output-format stream-json --verbose', { specKey: "claude-code" }],
    ['\\\\server\\share\\bin\\claude.exe -p --tools ""', { specKey: "claude-code" }],
    ['//server/share/claude.exe -p --tools ""', { specKey: "claude-code" }],
    ['C:\\nodejs\\node.exe "C:\\scripts\\"', {}],
    ['C:\\nodejs\\node.exe "C:\\a\\\\b\\format.mjs"', {}],
    ["C:\\nodejs\\node.exe C:\\a\\\\b\\format.mjs", {}],
    ["codex-repair - # comment", {}],
    ["FOO=1 C:\\nodejs\\node.exe C:\\scripts\\format.mjs", {}],
    ["call C:\\scripts\\format.cmd", {}],
    ["cmd /c format.cmd", {}],
    ["node {bin} -p --output-format stream-json --verbose", { specKey: "claude-code" }],
    ['bunx @anthropic-ai/claude-code -p --tools ""', { specKey: "claude-code" }],
  ];
  for (const [cmd, opts] of winBlocked) {
    assert.equal(isSafeReplayGuardedRepairCommand(cmd, { platform: "win32", ...opts }), false, `Windows 应拦截: ${cmd}`);
  }
});
