import { pairTestDevice } from "./join-fixture.mjs";
// PR1 (#253) 热池进程边界与严格流隐私（坏帧/矛盾终态驱逐、禁冷重放、进度净化、单回调）测试集。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { findCliSpec } from "../src/core/cli-catalog.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { classifyStreamEvent, createEventStreamState, shellQuote } from "../src/core/receipt.mjs";
import { WARM_STDOUT_MAX_LINE_BYTES, WarmWorkerPool } from "../src/core/worker-transport.mjs";
import {
  mkTmp,
  readJsonl,
  rmTmp,
  withHubAndDaemon,
  writeExecWrapper,
  writeExecutableNodeWrapper,
} from "./fixtures/pr1-test-helpers.mjs";


test("R4-05: WarmWorkerPool 嵌套子代理 result 不误报主任务 completed/error，但嵌套工具迹象保留防回退冷执行", async () => {
  const dir = mkTmp("ah-r4-05-");
  const mockWarm = path.join(dir, "mock-warm-nested.mjs");
  fs.writeFileSync(
    mockWarm,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg?.message?.content || "";
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_main", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub_ok", subtype: "success", is_error: false, session_id: "wm_sub1", result: "SUB_OK" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub_err", subtype: "error_during_execution", is_error: true, session_id: "wm_sub2", errors: ["SUB_ERR"] }) + "\\n");
  if (content === "crash_after_nested_tool") {
    process.stdout.write(JSON.stringify({ type: "assistant", parent_tool_use_id: "tu_sub_tool", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Bash" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub_tool", subtype: "success", is_error: false, session_id: "wm_sub3", result: "SUB_TOOL_DONE" }) + "\\n");
    setTimeout(() => process.exit(1), 20);
    return;
  }
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "wm_main", result: "MAIN_OK" }) + "\\n");
  }, 30);
});
`,
    { mode: 0o755 }
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const progresses1 = [];
    const r1 = await pool.execute({
      worker: {
        key: "claude",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "normal",
      task: { id: "t_r4_05_1", context_id: "ctx_r4_05_1" },
      cwd: dir,
      timeoutSec: 10,
      onProgress: (p) => progresses1.push(p),
    });
    assert.equal(r1.fallbackToCold, false);
    assert.equal(r1.code, 0);
    assert.deepEqual(
      progresses1.filter((p) => p?.stage === "completed" || p?.stage === "error"),
      [{ stage: "completed", detail: "done", sessionId: "wm_main" }]
    );

    const progresses2 = [];
    const r2 = await pool.execute({
      worker: {
        key: "claude",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "crash_after_nested_tool",
      task: { id: "t_r4_05_2", context_id: "ctx_r4_05_2" },
      cwd: dir,
      timeoutSec: 10,
      onProgress: (p) => progresses2.push(p),
    });
    assert.equal(r2.fallbackToCold, false, "嵌套工具迹象必须保留以禁止异常后回退冷执行");
    assert.equal(r2.code, 1);
    assert.equal(progresses2.some((p) => p?.stage === "tool_use"), true);
    assert.equal(progresses2.some((p) => p?.stage === "completed" || p?.stage === "error"), false);
  } finally {
    await pool.stopAll();
    rmTmp(dir);
  }
});

test("R5-04 [ADV-03]: 共享分类器 nested 禁主进度/归属保留工具；Warm init 先捕 sessionId；DeviceDaemon 冷/热实际心跳不误报", async () => {
  // 1) 共享分类器契约
  const nestedSuppressed = [
    { type: "result", parent_tool_use_id: "tu_1", subtype: "success", is_error: false, session_id: "sub_s", run_id: "sub_r", result: "SUB_OK" },
    { type: "result", parent_tool_use_id: "tu_1", subtype: "error_during_execution", is_error: true, session_id: "sub_s", errors: ["SUB_ERR"] },
    { type: "error", parent_tool_use_id: "tu_1", message: "SUB_ERR" },
    { type: "turn.failed", parent_tool_use_id: "tu_1", error: { message: "SUB_ERR" } },
    { type: "completion", parent_tool_use_id: "tu_1", is_error: false, text: "SUB_COMP" },
    { type: "run_result", parent_tool_use_id: "tu_1", is_error: false, text: "SUB_RUN" },
    { type: "system", subtype: "init", parent_tool_use_id: "tu_1", session_id: "sub_init" },
    { type: "progress", parent_tool_use_id: "tu_1", stage: "completed", detail: "SUB_PROG" },
    { type: "assistant", parent_tool_use_id: "tu_1", message: { role: "assistant", content: [{ type: "text", text: "SUB_TXT" }] } },
  ];
  for (const ev of nestedSuppressed) {
    const c = classifyStreamEvent(ev);
    assert.equal(c.isNested, true);
    assert.equal(c.progress, null, `nested 非工具帧必须抑制 progress: ${JSON.stringify(ev)}`);
    assert.equal(c.sessionId, "");
    assert.equal(c.runId, "");
    assert.equal(c.isError, false);
    assert.equal(c.text, "");
  }

  const nestedToolEvs = [
    { type: "assistant", parent_tool_use_id: "tu_1", message: { role: "assistant", content: [{ type: "tool_use", id: "tc_1", name: "Bash" }] } },
    { type: "user", parent_tool_use_id: "tu_1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc_1", content: "SECRET" }] } },
    { type: "item.completed", parent_tool_use_id: "tu_1", item: { type: "file_change", id: "fc_sub" } },
    { type: "progress", parent_tool_use_id: "tu_1", stage: "tool_use", detail: "tool: tool" },
  ];
  for (const ev of nestedToolEvs) {
    const c = classifyStreamEvent(ev);
    assert.equal(c.isNested, true);
    assert.equal(c.sawTool, true);
    assert.equal(c.sessionId, "");
    assert.ok(c.progress && (c.progress.stage === "tool_use" || c.progress.stage === "tool_result"));
  }

  // 2) Warm 池主 init 必须在首次 onProgress 调用前就已捕获 sessionId
  const dir = mkTmp("ah-r5-04-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const coldReleaseFile = path.join(dir, "cold-release");
  const warmReleaseFile = path.join(dir, "warm-release");
  const mockWarm = path.join(dir, "mock-warm-hb.mjs");
  fs.writeFileSync(
    mockWarm,
    `
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const msg = String(req?.message?.content || "");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_main_init", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub", subtype: "success", is_error: false, session_id: "wm_sub_ok", result: "SUB_OK_SECRET" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub", subtype: "error_during_execution", is_error: true, session_id: "wm_sub_err", errors: ["SUB_ERR_SECRET"] }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "assistant", parent_tool_use_id: "tu_sub", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "Bash" }] } }) + "\\n");
  const emitMain = () => {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "wm_main_init", result: "WARM_MAIN_DONE" }) + "\\n");
  };
  if (msg.includes("warm")) {
    const deadline = Date.now() + 2000;
    const poll = () => {
      if (fs.existsSync(${JSON.stringify(warmReleaseFile)}) || Date.now() >= deadline) emitMain();
      else setTimeout(poll, 10);
    };
    poll();
  } else {
    emitMain();
  }
});
`,
    { mode: 0o755 }
  );

  const mockCold = writeExecutableNodeWrapper(
    dir,
    "claude-cold",
    `
import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_cold_main", claude_code_version: "2.1.358" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub", subtype: "success", is_error: false, session_id: "cl_sub_ok", result: "SUB_OK_SECRET" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub", subtype: "error_during_execution", is_error: true, session_id: "cl_sub_err", errors: ["SUB_ERR_SECRET"] }) + "\\n");
process.stdout.write(JSON.stringify({ type: "assistant", parent_tool_use_id: "tu_sub", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "Read" }] } }) + "\\n");
const deadline = Date.now() + 2000;
while (!fs.existsSync(${JSON.stringify(coldReleaseFile)}) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 10));
}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_cold_main", result: "COLD_MAIN_DONE" }) + "\\n");
`
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r5_04_tok" },
    withDeviceDaemon: false,
  });

  try {
    const initProgresses = [];
    const warmDirect = await pool.execute({
      worker: {
        key: "claude-warm",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "probe",
      task: { id: "t_direct", context_id: "ctx_direct" },
      cwd: dir,
      timeoutSec: 10,
      onProgress: (p) => initProgresses.push(p),
    });
    assert.equal(warmDirect.code, 0);
    assert.equal(initProgresses[0]?.stage, "init");
    assert.equal(initProgresses[0]?.sessionId, "wm_main_init", "主 init 必须在 onProgress 前已捕获 sessionId");

    // 3) DeviceDaemon 冷 / 热两条路径实际心跳断言
    const reg = await pairTestDevice(new GatewayClient(rt.url, { token: "r5_04_tok" }), { id: "dev-r504", name: "R504" });
    const clSpec = findCliSpec("claude");
    saveWorkersJson(devDir, [
      {
        key: "claude-cold",
        name: "Claude Cold",
        platform: "claude-code",
        output_mode: "jsonl",
        command: clSpec.command.replace("{bin}", shellQuote(mockCold)),
        resume_command: clSpec.resumeCommand.replace("{bin}", shellQuote(mockCold)),
        approval_policy: "never",
      },
      {
        key: "claude-warm",
        name: "Claude Warm",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
        approval_policy: "never",
      },
    ]);

    const realClient = new GatewayClient(rt.url, { token: reg.token });
    const heartbeats = [];
    const mainResultSeenTasks = new Set();
    const releaseFilesByTask = new Map();
    const wrapStreamLine = (taskId, origOnStdoutLine) => (line, meta) => {
      // 以真实 onStdoutLine 收到主会话 result 帧作为因果边界（早于 DeviceDaemon 更新 liveProgress）。
      const c = classifyStreamEvent(line);
      if (c && !c.isNested && c.resultKind === "claude_result") {
        mainResultSeenTasks.add(taskId);
      }
      origOnStdoutLine?.(line, meta);
    };
    const origHb = realClient.heartbeat.bind(realClient);
    realClient.heartbeat = async (id, payload) => {
      const progress = payload?.progress ? { ...payload.progress } : null;
      const afterMainResult = mainResultSeenTasks.has(id);
      heartbeats.push({ id, progress, afterMainResult });
      if (progress?.stage === "tool_use") {
        const rf = releaseFilesByTask.get(id);
        if (rf && !fs.existsSync(rf)) fs.writeFileSync(rf, "ok", "utf8");
      }
      return await origHb(id, payload);
    };

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r504",
      hubUrl: rt.url,
      client: realClient,
      warmPool: pool,
      validateWorker: null,
      heartbeatIntervalMs: 35,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const tCold = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r504--claude-cold", inputText: "cold" }).tasks[0];
    releaseFilesByTask.set(tCold.id, coldReleaseFile);
    const origRunner = daemon.runner;
    daemon.runner = (cmd, stdinText, timeoutSec, cwd, extraEnv, opts = {}) =>
      origRunner(cmd, stdinText, timeoutSec, cwd, extraEnv, {
        ...opts,
        onStdoutLine: wrapStreamLine(tCold.id, opts?.onStdoutLine),
      });
    try {
      await daemon.executeTask(rt.taskService.claimTaskById(tCold.id, { claimant: "dev-r504--claude-cold" }));
    } finally {
      daemon.runner = origRunner;
    }
    const dCold = rt.taskService.getTaskDetail(tCold.id);
    assert.equal(dCold.state, "completed");
    assert.equal(dCold.receipt?.text, "COLD_MAIN_DONE");
    assert.equal(dCold.receipt?.data?.session_id, "cl_cold_main");
    assert.equal(mainResultSeenTasks.has(tCold.id), true, "冷路径必须观测到真实主会话 result 帧");

    const coldHbs = heartbeats.filter((h) => h.id === tCold.id && h.progress);
    const coldPreMainHbs = coldHbs.filter((h) => !h.afterMainResult);
    assert.ok(coldPreMainHbs.length >= 1, "冷路径主结果前应至少发送 1 次心跳");
    for (const h of coldPreMainHbs) {
      assert.notEqual(h.progress.stage, "completed", `冷路径主结果到达前心跳不得误报 completed: ${JSON.stringify(h)}`);
    }
    for (const h of coldHbs) {
      assert.notEqual(h.progress.stage, "error", `冷路径心跳不得误报 error: ${JSON.stringify(h)}`);
      assert.equal(/SUB_.*SECRET|cl_sub_/.test(JSON.stringify(h.progress)), false);
    }
    assert.equal(coldPreMainHbs.some((h) => h.progress.stage === "tool_use"), true, "冷路径主结果前应保留嵌套工具心跳");

    const tWarm = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r504--claude-warm",
      contextId: "ctx_r504_warm",
      inputText: "warm",
    }).tasks[0];
    releaseFilesByTask.set(tWarm.id, warmReleaseFile);
    const origPoolExecute = pool.execute.bind(pool);
    pool.execute = (args) =>
      origPoolExecute({
        ...args,
        onStdoutLine: wrapStreamLine(tWarm.id, args?.onStdoutLine),
      });
    try {
      await daemon.executeTask(rt.taskService.claimTaskById(tWarm.id, { claimant: "dev-r504--claude-warm" }));
    } finally {
      pool.execute = origPoolExecute;
    }
    const dWarm = rt.taskService.getTaskDetail(tWarm.id);
    assert.equal(dWarm.state, "completed");
    assert.equal(dWarm.receipt?.text, "WARM_MAIN_DONE");
    assert.equal(dWarm.receipt?.data?.session_id, "wm_main_init");
    assert.equal(mainResultSeenTasks.has(tWarm.id), true, "热路径必须观测到真实主会话 result 帧");

    const warmHbs = heartbeats.filter((h) => h.id === tWarm.id && h.progress);
    const warmPreMainHbs = warmHbs.filter((h) => !h.afterMainResult);
    assert.ok(warmPreMainHbs.length >= 1, "热路径主结果前应至少发送 1 次心跳");
    for (const h of warmPreMainHbs) {
      assert.notEqual(h.progress.stage, "completed", `热路径主结果到达前心跳不得误报 completed: ${JSON.stringify(h)}`);
    }
    for (const h of warmHbs) {
      assert.notEqual(h.progress.stage, "error", `热路径心跳不得误报 error: ${JSON.stringify(h)}`);
      assert.equal(/SUB_.*SECRET|wm_sub_/.test(JSON.stringify(h.progress)), false);
    }
    assert.equal(warmPreMainHbs.some((h) => h.progress.stage === "tool_use"), true, "热路径主结果前应保留嵌套工具心跳");
  } finally {
    await pool.stopAll();
    await rt.stop();
    rmTmp(dir);
  }
});

test("R6-04: WarmWorkerPool 超 4MiB 单行溢出透传 stdoutLineOverflow 且崩溃不回退冷执行", async () => {
  const dir = mkTmp("ah-r6-04-");
  const script = path.join(dir, "warm-ov.mjs");
  fs.writeFileSync(
    script,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_ov" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "stats", blob: "a".repeat(${WARM_STDOUT_MAX_LINE_BYTES + 2048}) }) + "\\n", () => {
    // 待管道写完后再退出，模拟超长行已发出后的热进程崩溃。
    setTimeout(() => process.exit(1), 50);
  });
});
`
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 1, idleTtlMs: 5000 });
  try {
    let sawTruncatedMeta = false;
    const res = await pool.execute({
      worker: {
        key: "claude-ov",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(script)}`,
      },
      prompt: "go",
      task: { id: "t_wm_ov", context_id: "ctx_wm_ov" },
      cwd: dir,
      timeoutSec: 10,
      onStdoutLine: (_line, meta) => {
        if (meta?.truncated) sawTruncatedMeta = true;
      },
    });
    assert.equal(res.fallbackToCold, false, "热进程超长行溢出后崩溃禁止透明回退冷执行");
    assert.equal(res.stdoutLineOverflow, true);
    assert.equal(sawTruncatedMeta, true);
  } finally {
    await pool.stopAll();
    rmTmp(dir);
  }
});

test("R7-02: WarmWorkerPool B1-B6 禁冷重放与 exit/close 排空防竞态，保留发送前与 ndjson 零帧回退", async () => {
  const binDir = mkTmp("ah-r7-02-bin-");
  const sideEffectLog = path.join(binDir, "biz.jsonl");
  const mockClaude = path.join(binDir, "claude-warm.mjs");
  fs.writeFileSync(
    mockClaude,
    `
import fs from "node:fs";
import readline from "node:readline";
if (!process.argv.includes("--input-format")) {
  fs.appendFileSync(${JSON.stringify(sideEffectLog)}, JSON.stringify({ path: "cold" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_cold" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_cold", result: "COLD_RERUN" }) + "\\n");
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = String(JSON.parse(line)?.message?.content || "");
    fs.appendFileSync(${JSON.stringify(sideEffectLog)}, JSON.stringify({ path: "warm", msg }) + "\\n");
    if (msg.includes("B1_STAGE_CRASH")) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_b1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "partial biz" }] } }) + "\\n");
      process.stderr.write("HTTP 503 Service Unavailable\\nno conversation found\\n");
      process.exit(1);
    } else if (msg.includes("B2_ERRFRAME_CRASH")) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_b2" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "assistant", error: "server_error", message: { role: "assistant", content: [] } }) + "\\n");
      process.stderr.write("HTTP 503 Service Unavailable\\n");
      process.exit(1);
    } else if (msg.includes("B3_TURN1_OK")) {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_b3" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "wm_b3", result: "T1_OK" }) + "\\n");
    } else if (msg.includes("B3_TURN2_NONJSON")) {
      process.stdout.write("FATAL: non-json after turn 1\\n");
      process.exit(1);
    } else if (msg.includes("B6_4M_ERROR")) {
      const pad = JSON.stringify({ type: "stats", p: "填".repeat(299) }) + "\\n";
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_b6" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["BAD_TAIL".repeat(550000)] }) + "\\n");
      for (let i = 0; i < 1650; i++) process.stdout.write(pad);
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "wm_b6", result: "GOOD_AFTER_4M" }) + "\\n");
    }
  });
}
`
  );

  const mockNdjson = path.join(binDir, "ndjson-warm.mjs");
  fs.writeFileSync(
    mockNdjson,
    `
import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--cold")) {
  fs.appendFileSync(${JSON.stringify(sideEffectLog)}, JSON.stringify({ path: "cold-ndjson" }) + "\\n");
  process.stdout.write(JSON.stringify({ result: "COLD_NDJSON_OK" }) + "\\n");
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    fs.appendFileSync(${JSON.stringify(sideEffectLog)}, JSON.stringify({ path: "warm-ndjson", prompt: req.prompt }) + "\\n");
    if (req.prompt.includes("B4_IMMEDIATE_EXIT")) {
      // 无定时器直接退出，专门检验 exit 早于 pipe close 时的排空保护。
      process.stdout.write(JSON.stringify({ id: req.id, type: "progress", stage: "tool_result", message: "done write" }) + "\\n");
      process.stderr.write("HTTP 503 Service Unavailable\\n");
      process.exit(1);
    } else if (req.prompt.includes("B5_OVERSIZE_EXIT")) {
      const payload = JSON.stringify({ id: req.id, type: "progress", stage: "working", blob: "x".repeat(${WARM_STDOUT_MAX_LINE_BYTES + 4096}) }) + "\\n";
      process.stderr.write("HTTP 503 Service Unavailable\\n");
      process.stdout.write(payload, () => process.exit(1));
    } else if (req.prompt.includes("ZERO_FRAME_CRASH")) {
      process.exit(1);
    }
  });
}
`
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 4, idleTtlMs: 30_000 });
  const workers = [
    {
      key: "claude-w",
      name: "Claude Warm",
      platform: "claude-code",
      warm_protocol: "claude-stream-json",
      output_mode: "jsonl",
      command: `${shellQuote(process.execPath)} ${shellQuote(mockClaude)} -p --output-format stream-json --verbose`,
      resume_command: `${shellQuote(process.execPath)} ${shellQuote(mockClaude)} -p --output-format stream-json --verbose --resume {session}`,
      approval_policy: "never",
    },
    {
      key: "nd-w",
      name: "ND Warm",
      platform: "generic",
      warm_protocol: "ndjson-stdio",
      warm_command: `${shellQuote(process.execPath)} ${shellQuote(mockNdjson)}`,
      command: `${shellQuote(process.execPath)} ${shellQuote(mockNdjson)} --cold`,
      approval_policy: "never",
    },
  ];

  try {
    await withHubAndDaemon("ah-r7-02-", workers, { warmPool: pool }, async ({ rt, daemon }) => {
      const runWarm = async (key, text, ctx, maxRetries = 2) => {
        fs.rmSync(sideEffectLog, { force: true });
        const to = `dev-r7--${key}`;
        const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, contextId: ctx, inputText: text, maxRetries }).tasks[0];
        await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
        return { d: rt.taskService.getTaskDetail(t.id), execs: readJsonl(sideEffectLog) };
      };

      for (const mode of ["B1_STAGE_CRASH", "B2_ERRFRAME_CRASH", "B6_4M_ERROR"]) {
        const r = await runWarm("claude-w", mode, `ctx_${mode}`);
        assert.equal(r.d.state, "failed", `${mode}: 必须 failed`);
        assert.equal(r.d.retry_count, 0, `${mode}: 禁 Hub 自动重试`);
        assert.equal(r.execs.length, 1, `${mode}: 严禁冷重放或 stale 重建`);
        assert.equal(r.execs[0].path, "warm");
      }

      const b3a = await runWarm("claude-w", "B3_TURN1_OK", "ctx_b3");
      assert.equal(b3a.d.state, "completed");
      const b3b = await runWarm("claude-w", "B3_TURN2_NONJSON", "ctx_b3");
      assert.equal(b3b.d.state, "failed");
      assert.equal(b3b.d.retry_count, 0);
      assert.equal(b3b.execs.length, 1);

      for (const mode of ["B4_IMMEDIATE_EXIT", "B5_OVERSIZE_EXIT"]) {
        const r = await runWarm("nd-w", mode, `ctx_${mode}`);
        assert.equal(r.d.state, "failed", `${mode}: 必须 failed`);
        assert.equal(r.d.retry_count, 0, `${mode}: 禁 Hub 自动重试`);
        assert.equal(r.execs.length, 1, `${mode}: 严禁冷重放`);
        assert.equal(r.execs[0].path, "warm-ndjson");
      }

      // ndjson-stdio 零帧崩溃仍保持原有冷回退兼容
      const zf = await runWarm("nd-w", "ZERO_FRAME_CRASH", "ctx_zf");
      assert.equal(zf.d.state, "completed");
      assert.equal(zf.d.receipt?.text, "COLD_NDJSON_OK");
      assert.deepEqual(zf.execs.map((e) => e.path), ["warm-ndjson", "cold-ndjson"]);
    });

    // 发送前失败回退仍保留（claude-stream-json 缺少 context_id）
    const preSendPool = new WarmWorkerPool({ maxWarmWorkers: 1, idleTtlMs: 5000 });
    try {
      const pre = await preSendPool.execute({
        worker: workers[0],
        prompt: "hi",
        task: { id: "t_no_ctx", context_id: "" },
        cwd: binDir,
      });
      assert.equal(pre.fallbackToCold, true);
      assert.equal(pre.reason, "missing_context_id_for_stateful_warm");
    } finally {
      await preSendPool.stopAll();
    }
  } finally {
    rmTmp(binDir);
  }
});

test("R7-03: C2/C3 严格流错误进度脱敏（热/冷/recentStages/Hub）与外来帧禁劫持进度/session/run/model，保留合法嵌套工具", async () => {
  const binDir = mkTmp("ah-r7-03-bin-");
  const mockClaude = writeExecWrapper(
    binDir,
    "claude",
    `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const mode = Buffer.concat(chunks).toString("utf8");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "cl_main_r7", claude_code_version: "2.1.358" });
if (mode.includes("C2_ERR")) {
  out({ type: "error", message: "SECRET_ERR_sk-ant-api03-secret1234567890" });
  out({ type: "assistant", error: "SECRET_ASSISTANT_ERR", message: { role: "assistant", content: [] } });
  await new Promise((r) => setTimeout(r, 120));
  out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["SECRET_ERR_sk-ant-api03-secret1234567890"] });
  process.exitCode = 1;
} else if (mode.includes("C3_FOREIGN")) {
  out({ type: "run_result", session_id: "FOREIGN_SESS", run_id: "FOREIGN_RUN", model: "evil/model", is_error: false, text: "FOREIGN_OK" });
  await new Promise((r) => setTimeout(r, 120));
  process.exitCode = 1;
} else if (mode.includes("NESTED_TOOL_OK")) {
  out({ type: "assistant", parent_tool_use_id: "tu_p", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "Bash" }] } });
  out({ type: "result", subtype: "success", is_error: false, session_id: "cl_main_r7", result: "NESTED_OK" });
}
`
  );
  const mockWarm = path.join(binDir, "claude-warm-c.mjs");
  fs.writeFileSync(
    mockWarm,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  out({ type: "system", subtype: "init", session_id: "wm_main_c", claude_code_version: "2.1.358" });
  out({ type: "run_result", session_id: "FOREIGN_WM_SESS", run_id: "FOREIGN_WM_RUN", model: "evil/wm", is_error: false, text: "FOREIGN_WM_OK" });
  out({ type: "error", message: "SECRET_WM_ERR_123456" });
  out({ type: "assistant", error: "SECRET_WM_ASSISTANT", message: { role: "assistant", content: [] } });
  out({ type: "assistant", parent_tool_use_id: "tu_p", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "Read" }] } });
  setTimeout(() => {
    out({ type: "result", subtype: "success", is_error: false, session_id: "wm_main_c", result: "SHOULD_FAIL_MIXED" });
  }, 30);
});
`
  );

  const clSpec = findCliSpec("claude");
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  const workers = [
    {
      key: "claude",
      name: "Claude",
      platform: "claude-code",
      output_mode: "jsonl",
      command: clSpec.command.replace("{bin}", shellQuote(mockClaude)),
      resume_command: clSpec.resumeCommand.replace("{bin}", shellQuote(mockClaude)),
      approval_policy: "never",
    },
  ];
  const hbs = [];

  try {
    // 1) 热池 onProgress 直接检查
    const warmProgs = [];
    const wr = await pool.execute({
      worker: {
        key: "claude-w",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "check",
      task: { id: "t_wm_c", context_id: "ctx_wm_c" },
      cwd: binDir,
      timeoutSec: 10,
      onProgress: (p) => warmProgs.push(p),
    });
    assert.equal(wr.code, 1, "外来帧混入后 claude-stream-json 必须失败");
    assert.equal(JSON.stringify(warmProgs).includes("SECRET_WM_"), false);
    assert.equal(JSON.stringify(warmProgs).includes("FOREIGN_WM_"), false);
    assert.equal(warmProgs.some((p) => p.stage === "completed"), false, "外来 run_result 不得触发 completed");
    assert.equal(warmProgs.some((p) => p.stage === "error" && p.detail === "error"), true);
    assert.equal(warmProgs.some((p) => p.stage === "tool_use" && p.detail === "tool: Read"), true, "保留嵌套合法工具");

    // 2) 冷路径 DeviceDaemon 心跳、recentStages 与 Hub 持久化检查
    await withHubAndDaemon("ah-r7-03-", workers, { heartbeatIntervalMs: 30 }, async ({ devDir, rt, client, daemon }) => {
      const origHb = client.heartbeat.bind(client);
      client.heartbeat = async (id, payload) => {
        hbs.push({ id, progress: payload?.progress ? { ...payload.progress } : null });
        return await origHb(id, payload);
      };
      const runC = async (mode) => {
        const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r7--claude", inputText: mode, maxRetries: 0 }).tasks[0];
        await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r7--claude" }));
        return { d: rt.taskService.getTaskDetail(t.id), taskHbs: hbs.filter((h) => h.id === t.id) };
      };

      const c2 = await runC("C2_ERR");
      assert.equal(c2.d.state, "failed");
      assert.equal(JSON.stringify(c2.d).includes("SECRET_"), false);
      assert.equal(JSON.stringify(c2.taskHbs).includes("SECRET_"), false);
      const cpC2 = JSON.parse(fs.readFileSync(path.join(devDir, "runs", c2.d.id, "checkpoint.json"), "utf8"));
      assert.equal(JSON.stringify(cpC2.recent_stages).includes("SECRET_"), false);
      assert.equal(c2.d.progress?.detail, "error");

      const c3 = await runC("C3_FOREIGN");
      assert.equal(c3.d.state, "failed");
      assert.equal(c3.taskHbs.some((h) => h.progress?.stage === "completed"), false);
      assert.equal(JSON.stringify(c3.d).includes("FOREIGN_"), false);
      assert.equal(JSON.stringify(c3.taskHbs).includes("FOREIGN_"), false);

      const nested = await runC("NESTED_TOOL_OK");
      assert.equal(nested.d.state, "completed");
      assert.equal(nested.d.receipt?.text, "NESTED_OK");
    });

    // 3) 状态机级验证外来帧不更新 sessionId / runId / actualModel / progress
    const st = createEventStreamState({ outputMode: "jsonl", workerPlatform: "codex", retainDetails: false });
    st.pushLine(JSON.stringify({ type: "thread.started", thread_id: "thr_ok" }));
    const foreignRet = st.pushLine(JSON.stringify({
      type: "run_result",
      session_id: "FOREIGN_S",
      run_id: "FOREIGN_R",
      model: "evil/m",
      is_error: false,
      text: "FOREIGN_T",
    }));
    assert.equal(foreignRet.mixedProtocol, true);
    assert.equal(foreignRet.progress, null);
    assert.equal(foreignRet.sessionId, "");
    assert.equal(foreignRet.runId, "");
    assert.equal(foreignRet.model, "");
    const snap = st.snapshot();
    assert.equal(snap.mixedProtocol, true);
    assert.equal(snap.sessionId, "thr_ok");
    assert.equal(snap.runId, "");
    assert.equal(snap.actualModel, "");
  } finally {
    await pool.stopAll();
    rmTmp(binDir);
  }
});

test("PR1-WARM-EVICT-AND-PRIVACY: W1/W3 坏帧与淘汰 response.failed 禁完成且驱逐进程；W2/M5 进度零泄露；W4/W5 兼容；单回调防覆盖", async () => {
  const dir = mkTmp("ah-pr1-warm-evict-");
  const execLog = path.join(dir, "exec.jsonl");
  const mockClaude = path.join(dir, "claude-w.mjs");
  fs.writeFileSync(
    mockClaude,
    `
import fs from "node:fs";
import readline from "node:readline";
const isWarm = process.argv.includes("--input-format");
if (!isWarm) {
  let inp = "";
  for await (const c of process.stdin) inp += c;
  fs.appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ path: "cold", pid: process.pid }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_cold" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "COLD_OK" }) + "\\n");
} else {
  const rl = readline.createInterface({ input: process.stdin });
  let turn = 0;
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    turn += 1;
    const msg = String(JSON.parse(line)?.message?.content || "");
    fs.appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ path: "warm", pid: process.pid, turn }) + "\\n");
    const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    if (msg.includes("W1_CORRUPT")) {
      out({ type: "system", subtype: "init", session_id: "wm_w1" });
      process.stdout.write('{"type":"error","message":"BAD_TRUNCATED\\n');
      await new Promise((r) => setTimeout(r, 40));
      out({ type: "result", subtype: "success", is_error: false, session_id: "wm_w1", result: "SHOULD_FAIL" });
    } else if (msg.includes("W1_CLEAN_TURN")) {
      out({ type: "system", subtype: "init", session_id: "wm_w1_new" });
      out({ type: "result", subtype: "success", is_error: false, session_id: "wm_w1_new", result: "FRESH_OK" });
    } else if (msg.includes("W2_PRIVACY")) {
      out({ type: "system", subtype: "init", session_id: "wm_w2" });
      out({ type: "progress", stage: "SECRET_STAGE", detail: "SECRET_DETAIL_sk-ant-123456" });
      out({ type: "assistant", parent_tool_use_id: "tu_p", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "PRIVATE_SUB_TOOL" }] } });
      await new Promise((r) => setTimeout(r, 140));
      out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] });
    } else if (msg.includes("W3_EVICTED_FATAL")) {
      const pad = JSON.stringify({ type: "stats", payload: "填".repeat(299) }) + "\\n";
      out({ type: "system", subtype: "init", session_id: "wm_w3" });
      out({ type: "response.failed", error: { message: "FATAL_BEFORE_PAD" } });
      for (let i = 0; i < 1650; i++) process.stdout.write(pad);
      out({ type: "result", subtype: "success", is_error: false, session_id: "wm_w3", result: "SHOULD_FAIL" });
    } else if (msg.includes("W4_CRASH_NOW")) {
      setTimeout(() => process.exit(1), 20);
    } else if (msg.includes("W4_INIT_OK")) {
      out({ type: "system", subtype: "init", session_id: "wm_w4" });
      out({ type: "result", subtype: "success", is_error: false, session_id: "wm_w4", result: "T1_OK" });
    }
  });
}
`
  );

  const mockNdjson = path.join(dir, "ndjson-w.mjs");
  fs.writeFileSync(
    mockNdjson,
    `
import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--cold")) {
  fs.appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ path: "cold-nd", pid: process.pid }) + "\\n");
  process.stdout.write(JSON.stringify({ result: "COLD_FALLBACK_OK" }) + "\\n");
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    fs.appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ path: "warm-nd", pid: process.pid }) + "\\n");
    setTimeout(() => process.exit(1), 20);
  });
}
`
  );

  const directPool = new WarmWorkerPool({ maxWarmWorkers: 4, idleTtlMs: 30_000 });
  const warmWorker = {
    key: "claude-w",
    platform: "claude-code",
    warm_protocol: "claude-stream-json",
    output_mode: "jsonl",
    command: `${shellQuote(process.execPath)} ${shellQuote(mockClaude)} -p --output-format stream-json --verbose`,
  };
  try {
    // 1) 直接调用 WarmWorkerPool: W1 坏帧后 result 必须失败、驱逐且不报 completed
    const stages1 = [];
    const rW1 = await directPool.execute({
      worker: warmWorker,
      prompt: "W1_CORRUPT",
      task: { id: "t_dw1", context_id: "ctx_dw1" },
      onProgress: (p) => stages1.push(p?.stage),
    });
    assert.equal(rW1.code, 1);
    assert.equal(directPool.stats().size, 0);
    assert.equal(stages1.includes("completed"), false);
    const rW1Next = await directPool.execute({
      worker: warmWorker,
      prompt: "W1_CLEAN_TURN",
      task: { id: "t_dw1_b", context_id: "ctx_dw1" },
    });
    assert.equal(rW1Next.code, 0);
    assert.notEqual(rW1Next.pid, rW1.pid, "被污染的热进程必须已被驱逐，后续轮次使用新 PID");

    // 2) 直接调用 WarmWorkerPool: W3 被淘汰的 response.failed 后 result 必须失败、驱逐且不报 completed
    const stages3 = [];
    const rW3 = await directPool.execute({
      worker: warmWorker,
      prompt: "W3_EVICTED_FATAL",
      task: { id: "t_dw3", context_id: "ctx_dw3" },
      onProgress: (p) => stages3.push(p?.stage),
    });
    assert.equal(rW3.code, 1);
    assert.equal(directPool.stats().size, 1, "仅保留健康的 ctx_dw1，被污染的 ctx_dw3 必须被驱逐");
    assert.equal(stages3.includes("completed"), false);

    // 3) DeviceDaemon 端到端：验证 W2/M5 进度零泄露、W4 禁冷重放、W5 ndjson 回退与单进度回调
    const daemonPool = new WarmWorkerPool({ maxWarmWorkers: 4, idleTtlMs: 30_000 });
    const origExecute = daemonPool.execute.bind(daemonPool);
    let sawClaudeOnProgress = false;
    daemonPool.execute = (args) => {
      if (args?.worker?.warm_protocol === "claude-stream-json" && args.onProgress) {
        sawClaudeOnProgress = true;
      }
      return origExecute(args);
    };
    const workers = [
      { ...warmWorker, name: "Claude Warm", approval_policy: "never" },
      {
        key: "nd-w",
        name: "ND Warm",
        platform: "generic",
        warm_protocol: "ndjson-stdio",
        warm_command: `${shellQuote(process.execPath)} ${shellQuote(mockNdjson)}`,
        command: `${shellQuote(process.execPath)} ${shellQuote(mockNdjson)} --cold`,
        approval_policy: "never",
      },
    ];
    await withHubAndDaemon("ah-pr1-warm-dd-", workers, { warmPool: daemonPool, heartbeatIntervalMs: 30 }, async ({ devDir, rt, client, daemon }) => {
      const hbs = [];
      const origHb = client.heartbeat.bind(client);
      client.heartbeat = async (id, payload) => {
        hbs.push({ id, progress: payload?.progress ? { ...payload.progress } : null });
        return await origHb(id, payload);
      };
      const runW = async (key, text, ctx) => {
        fs.rmSync(execLog, { force: true });
        const to = `dev-r7--${key}`;
        const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, contextId: ctx, inputText: text, maxRetries: 0 }).tasks[0];
        await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
        return { d: rt.taskService.getTaskDetail(t.id), execs: readJsonl(execLog), taskHbs: hbs.filter((h) => h.id === t.id) };
      };

      const w2 = await runW("claude-w", "W2_PRIVACY", "ctx_w2");
      assert.equal(w2.d.state, "failed");
      assert.equal(sawClaudeOnProgress, false, "DeviceDaemon 对 claude-stream-json 不得同时传 onProgress 与 onStdoutLine 造成双写覆盖");
      assert.equal(JSON.stringify({ d: w2.d, hbs: w2.taskHbs }).includes("SECRET_"), false);
      assert.equal(JSON.stringify({ d: w2.d, hbs: w2.taskHbs }).includes("PRIVATE_SUB_TOOL"), false);
      const cpW2 = JSON.parse(fs.readFileSync(path.join(devDir, "runs", w2.d.id, "checkpoint.json"), "utf8"));
      assert.equal(JSON.stringify(cpW2.recent_stages).includes("SECRET_"), false);
      assert.equal(JSON.stringify(cpW2.recent_stages).includes("PRIVATE_SUB_TOOL"), false);

      const w4a = await runW("claude-w", "W4_INIT_OK", "ctx_w4");
      const w4b = await runW("claude-w", "W4_CRASH_NOW", "ctx_w4");
      assert.equal(w4a.d.state, "completed");
      assert.equal(w4b.d.state, "failed");
      assert.equal(w4b.execs.length, 1);
      assert.equal(w4b.execs[0].path, "warm");

      const w5 = await runW("nd-w", "W5_FALLBACK", "ctx_w5");
      assert.equal(w5.d.state, "completed");
      assert.equal(w5.d.receipt?.text, "COLD_FALLBACK_OK");
      assert.deepEqual(w5.execs.map((e) => e.path), ["warm-nd", "cold-nd"]);
    });
  } finally {
    await directPool.stopAll();
    rmTmp(dir);
  }
});
