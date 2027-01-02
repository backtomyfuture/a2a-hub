import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { prepareTaskRunDir, sleepAbortable } from "../src/client/task-runner.mjs";
import { KNOWN_CLIS, findCliSpec } from "../src/core/cli-catalog.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { splitCommandLine } from "../src/core/proc.mjs";
import { parseCliOutput, renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { pruneLocalArtifacts } from "../src/core/retention.mjs";
import { extractStreamProgressHint } from "../src/core/worker-transport.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function setMtimeDaysAgo(targetPath, daysAgo, nowMs) {
  const ts = new Date(nowMs - daysAgo * DAY_MS);
  fs.utimesSync(targetPath, ts, ts);
}

test("Phase 4.1: 6 大核心 CLI 流式化配置、pi 续聊补全与多格式流式 JSONL 解析矩阵", () => {
  const droid = findCliSpec("droid");
  const agy = findCliSpec("agy");
  const grok = findCliSpec("grok");
  const amp = findCliSpec("amp");
  const pi = findCliSpec("pi");
  const claude = findCliSpec("claude");
  const t3 = findCliSpec("t3");

  assert.equal(droid.outputMode, "jsonl");
  assert.ok(droid.command.includes("--output-format stream-json"));
  assert.ok(droid.resumeCommand.includes("--output-format stream-json"));

  assert.equal(agy.outputMode, "jsonl");
  assert.ok(agy.command.includes("--output-format stream-json"));
  assert.ok(agy.resumeCommand.includes("--output-format stream-json"));
  assert.deepEqual(agy.schemaFlag, { flag: "--json-schema", mode: "file" });

  assert.equal(grok.outputMode, "jsonl");
  assert.ok(grok.command.includes("--output-format stream-json"));
  assert.ok(grok.resumeCommand.includes("--output-format stream-json"));
  assert.deepEqual(grok.schemaFlag, { flag: "--json-schema", mode: "inline" });

  assert.equal(amp.outputMode, "jsonl");
  assert.ok(amp.command.includes("--stream-json"));

  assert.equal(pi.outputMode, "jsonl");
  assert.ok(pi.resumeCommand.includes("--session-id {session}"));
  assert.ok(pi.resumeCommand.includes("--mode json"));

  assert.deepEqual(claude.schemaFlag, { flag: "--json-schema", mode: "inline" });
  assert.deepEqual(t3.schemaFlag, { flag: "--output-schema", mode: "file", newThreadOnly: true });

  // pi 续聊命令渲染
  const piResume = renderWorkerCommand({
    worker: {
      key: "pi",
      platform: "pi",
      model_flag: pi.modelFlag,
      command: pi.command,
      resume_command: pi.resumeCommand,
    },
    sessionId: "pi_sess_01",
    model: "anthropic/claude-sonnet-4-6",
    thinkingLevel: "high",
    prompt: "continue fix",
  });
  assert.ok(piResume.includes(`--session-id ${shellQuote("pi_sess_01")}`));
  assert.ok(piResume.includes(`--model ${shellQuote("anthropic/claude-sonnet-4-6")}`));
  assert.ok(piResume.includes(`--thinking ${shellQuote("high")}`));
  assert.ok(piResume.endsWith(shellQuote("continue fix")));

  // 1) Droid stream-json：忽略 user message，提取 tool_call 进度与 completion finalText
  const droidLines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "dr_sess_1", model: "claude-opus-4-6" }),
    JSON.stringify({ type: "message", role: "user", text: "USER_PROMPT_SHOULD_NOT_LEAK" }),
    JSON.stringify({ type: "tool_call", toolName: "Execute", session_id: "dr_sess_1" }),
    JSON.stringify({ type: "message", role: "assistant", text: "中间观察..." }),
    JSON.stringify({ type: "completion", finalText: "Droid 流式最终完成", session_id: "dr_sess_1", usage: { input_tokens: 50, output_tokens: 20 } }),
  ];
  assert.deepEqual(extractStreamProgressHint(droidLines[2]), {
    sessionId: "dr_sess_1",
    progress: { stage: "tool_use", detail: "tool: Execute" },
  });
  assert.equal(extractStreamProgressHint(droidLines[1]), null);
  const droidParsed = parseCliOutput(droidLines.join("\n"), { outputMode: "jsonl" });
  assert.equal(droidParsed.sessionId, "dr_sess_1");
  assert.equal(droidParsed.actualModel, "claude-opus-4-6");
  assert.equal(droidParsed.text, "Droid 流式最终完成");
  assert.equal(droidParsed.text.includes("USER_PROMPT_SHOULD_NOT_LEAK"), false);

  // 2) Agy stream-json：提取 conversation_id、delta 与 result.response
  const agyLines = [
    JSON.stringify({ type: "system", subtype: "init", conversation_id: "conv_agy_77", model: "gemini-4-hydrogen" }),
    JSON.stringify({ type: "response_delta", text: "思考完毕，" }),
    JSON.stringify({ type: "result", response: "Agy 流式完整结论", conversation_id: "conv_agy_77", usage: { input_tokens: 80, output_tokens: 40 } }),
  ];
  assert.deepEqual(extractStreamProgressHint(agyLines[1]), {
    sessionId: "",
    progress: { stage: "responding", detail: "responding" },
  });
  const agyParsed = parseCliOutput(agyLines.join("\n"), { outputMode: "jsonl" });
  assert.equal(agyParsed.sessionId, "conv_agy_77");
  assert.equal(agyParsed.actualModel, "gemini-4-hydrogen");
  assert.equal(agyParsed.text, "Agy 流式完整结论");

  // 3) Grok stream-json：tool_call + usage + result
  const grokLines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "grok_s_1", model: "grok-4.7" }),
    JSON.stringify({ type: "tool_call", function: { name: "web_search" } }),
    JSON.stringify({ type: "result", result: "Grok 检索完成", session_id: "grok_s_1", usage: { prompt_tokens: 30, completion_tokens: 15 } }),
  ];
  assert.deepEqual(extractStreamProgressHint(grokLines[1]), {
    sessionId: "",
    progress: { stage: "tool_use", detail: "tool: web_search" },
  });
  const grokParsed = parseCliOutput(grokLines.join("\n"), { outputMode: "jsonl" });
  assert.equal(grokParsed.sessionId, "grok_s_1");
  assert.equal(grokParsed.actualModel, "grok-4.7");
  assert.equal(grokParsed.text, "Grok 检索完成");
  assert.deepEqual(grokParsed.usage, { prompt_tokens: 30, completion_tokens: 15 });

  // 4) Pi JSONL：session + message_update + tool_execution_start + message_end (不重复拼接 delta 与 message_end)
  const piLines = [
    JSON.stringify({ type: "session", id: "pi_s_9" }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta" } }),
    JSON.stringify({ type: "tool_execution_start", toolName: "bash" }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Pi 增量" } }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 12, output_tokens: 8 },
        content: [{ type: "text", text: "Pi 完整结论" }],
      },
    }),
  ];
  assert.deepEqual(extractStreamProgressHint(piLines[0]), {
    sessionId: "pi_s_9",
    progress: { stage: "init", detail: "session initialized" },
  });
  assert.deepEqual(extractStreamProgressHint(piLines[2]), {
    sessionId: "",
    progress: { stage: "tool_use", detail: "tool: bash" },
  });
  const piParsed = parseCliOutput(piLines.join("\n"), { outputMode: "jsonl" });
  assert.equal(piParsed.sessionId, "pi_s_9");
  assert.equal(piParsed.actualModel, "claude-sonnet-4-6");
  assert.equal(piParsed.text, "Pi 完整结论");
  assert.deepEqual(piParsed.usage, { input_tokens: 12, output_tokens: 8 });

  // 5) Pi 半截超时仅含 message_update text_delta 时，应能兜底拼出增量文本
  const piPartial = parseCliOutput(piLines.slice(0, 4).join("\n"), { outputMode: "jsonl" });
  assert.equal(piPartial.sessionId, "pi_s_9");
  assert.equal(piPartial.text, "Pi 增量");

  // 6) Claude & Amp stream-json：content_block_delta + error 事件
  const claudeDeltaLine = JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hello" } });
  assert.deepEqual(extractStreamProgressHint(claudeDeltaLine), {
    sessionId: "",
    progress: { stage: "responding", detail: "responding" },
  });
  const errHint = extractStreamProgressHint(JSON.stringify({ type: "error", error: "Rate limit" }));
  assert.deepEqual(errHint, { sessionId: "", progress: { stage: "error", detail: "Rate limit" } });
});

test("Phase 4.2: 原生 --json-schema / --output-schema 参数注入（含位置顺序、8KB 上限、手写去重、T3 跳过冗余 show）", async () => {
  const schema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { type: "string" } },
    additionalProperties: false,
  };
  const schemaJson = JSON.stringify(schema);
  const schemaFile = "/tmp/ah-run/receipt-schema.json";

  // 1) claude inline --json-schema（新版走 stdin 无 {prompt}，历史模板仍置于 {prompt} 之前）
  const claudeSpec = findCliSpec("claude");
  const claudeCmd = renderWorkerCommand({
    worker: { key: "claude", platform: claudeSpec.platform, model_flag: claudeSpec.modelFlag, command: claudeSpec.command },
    prompt: "inspect",
    schemaJson,
    schemaFile,
  });
  assert.ok(claudeCmd.includes(`--json-schema ${shellQuote(schemaJson)}`));
  assert.equal(claudeCmd.includes(shellQuote("inspect")), false, "新版 Claude 模板应走 stdin 而非 argv prompt");
  const claudeLegacyCmd = renderWorkerCommand({
    worker: {
      key: "claude",
      platform: claudeSpec.platform,
      model_flag: claudeSpec.modelFlag,
      command: "{bin} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
    },
    prompt: "inspect",
    schemaJson,
    schemaFile,
  });
  assert.ok(claudeLegacyCmd.indexOf("--json-schema") < claudeLegacyCmd.indexOf(shellQuote("inspect")));

  // 2) agy file --json-schema 位于 -p {prompt} 之前
  const agySpec = findCliSpec("agy");
  const agyCmd = renderWorkerCommand({
    worker: { key: "agy", platform: agySpec.platform, model_flag: agySpec.modelFlag, command: agySpec.command },
    prompt: "hello agy",
    schemaFile,
    schemaJson,
  });
  const agyPromptPart = `-p ${shellQuote("hello agy")}`;
  assert.ok(agyCmd.includes(`--json-schema ${shellQuote(schemaFile)}`));
  assert.ok(agyCmd.endsWith(agyPromptPart));
  assert.ok(agyCmd.indexOf("--json-schema") < agyCmd.indexOf(agyPromptPart));

  // 3) grok inline --json-schema 位于 -p {prompt} 之前
  const grokSpec = findCliSpec("grok");
  const grokCmd = renderWorkerCommand({
    worker: { key: "grok", platform: grokSpec.platform, model_flag: grokSpec.modelFlag, command: grokSpec.command },
    prompt: "hello grok",
    schemaFile,
    schemaJson,
  });
  const grokPromptPart = `-p ${shellQuote("hello grok")}`;
  assert.ok(grokCmd.includes(`--json-schema ${shellQuote(schemaJson)}`));
  assert.ok(grokCmd.endsWith(grokPromptPart));
  assert.ok(grokCmd.indexOf("--json-schema") < grokCmd.indexOf(grokPromptPart));

  // 4) t3 file --output-schema 仅在 thread start 注入，thread send 跳过
  const t3Spec = findCliSpec("t3");
  const t3StartCmd = renderWorkerCommand({
    worker: {
      key: "t3",
      platform: t3Spec.platform,
      model_flag: t3Spec.modelFlag,
      command: t3Spec.command,
      resume_command: t3Spec.resumeCommand,
      cwd: "/tmp/ws",
    },
    prompt: "hello t3",
    schemaFile,
    schemaJson,
    workspaceDir: "/tmp/ws",
  });
  assert.ok(t3StartCmd.includes(`--output-schema ${shellQuote(schemaFile)}`));
  assert.ok(t3StartCmd.endsWith(`${shellQuote("/tmp/ws")} -`));
  assert.ok(t3StartCmd.indexOf("--output-schema") < t3StartCmd.indexOf(shellQuote("/tmp/ws")));

  const t3ResumeCmd = renderWorkerCommand({
    worker: {
      key: "t3",
      platform: t3Spec.platform,
      model_flag: t3Spec.modelFlag,
      command: t3Spec.command,
      resume_command: t3Spec.resumeCommand,
      cwd: "/tmp/ws",
    },
    prompt: "reply t3",
    sessionId: "thr_abc",
    schemaFile,
    schemaJson,
    workspaceDir: "/tmp/ws",
  });
  assert.equal(t3ResumeCmd.includes("--output-schema"), false, "t3 thread send 不得注入 --output-schema");

  // 5) inline 模式超 8192 字节安全跳过；手写 --json-schema 不重复追加
  const hugeSchemaJson = JSON.stringify({
    type: "object",
    properties: { note: { type: "string", description: "x".repeat(9000) } },
  });
  const skippedHugeCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: claudeSpec.command },
    prompt: "hi",
    schemaJson: hugeSchemaJson,
  });
  assert.equal(skippedHugeCmd.includes("--json-schema"), false, "超 8192 字节应安全跳过 inline schema");

  const manualSchemaCmd = renderWorkerCommand({
    worker: {
      key: "claude",
      platform: "claude-code",
      command: "{bin} -p --json-schema '{\"type\":\"object\"}' {prompt}",
    },
    prompt: "hi",
    schemaJson,
  });
  assert.equal(manualSchemaCmd.match(/--json-schema/g)?.length, 1, "已手写 --json-schema 时不得重复注入");

  // 6) DeviceDaemon 端到端落盘 receipt-schema.json (0o600) + T3 已有完整元数据时跳过冗余 inspectT3ThreadFn
  const devDir = mkTmp("ah-p4-schema-dev-");
  try {
    const renderedCmds = [];
    const completes = [];
    let t3ShowCalls = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-p4",
      hubUrl: "http://127.0.0.1:9",
      validateWorker: null,
      inspectT3ThreadFn: async () => {
        t3ShowCalls += 1;
        return { threadId: "thr_x", link: "https://t3.local/x", actualModel: "x/y", status: "idle" };
      },
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, task: { state: "working" } };
        },
        async complete(id, payload) { completes.push({ id, payload }); },
        async fail() { throw new Error("unexpected fail"); },
      },
      runner: async (cmd) => {
        renderedCmds.push(cmd);
        if (cmd.includes("agy")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              type: "result",
              conversation_id: "conv_1",
              response: JSON.stringify({ verdict: "pass" }),
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            threadId: "thr_fast",
            link: "https://app.t3.codes/threads/env1/thr_fast",
            providerInstanceId: "grok",
            model: "grok-4.7",
            status: "completed",
            reply: JSON.stringify({ verdict: "pass" }),
          }),
          stderr: "",
        };
      },
    });
    daemon.workers = [
      { key: "agy", name: "Agy", platform: "antigravity", command: "mock-agy --output-format stream-json -p {prompt}", approval_policy: "never" },
      { key: "t3", name: "T3", platform: "t3", command: "mock-t3 thread start --wait --json {cwd} -", resume_command: "mock-t3 thread send --wait --json {session} -", approval_policy: "never" },
    ];

    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_agy_schema",
      context_id: "ctx_agy_s",
      to_agent_id: "box-p4--agy",
      input_text: "check",
      params: { receipt_schema: schema },
      messages: [],
    });
    const agySchemaPath = path.join(devDir, "runs", "tsk_agy_schema", "receipt-schema.json");
    assert.equal(fs.existsSync(agySchemaPath), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(agySchemaPath, "utf8")), schema);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(agySchemaPath).mode & 0o777, 0o600);
    }
    assert.ok(renderedCmds[0].includes(`--json-schema ${shellQuote(agySchemaPath)}`));
    assert.deepEqual(completes[0].payload.data, { verdict: "pass" });

    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_t3_fast",
      context_id: "ctx_t3_f",
      to_agent_id: "box-p4--t3",
      input_text: "check t3",
      params: { receipt_schema: schema },
      messages: [],
    });
    assert.equal(t3ShowCalls, 0, "finalParsed 已含 threadLink、actualModel 与 status 时应跳过冗余 t3 thread show 冷启");
    assert.equal(completes[1].payload.meta.thread_link, "https://app.t3.codes/threads/env1/thr_fast");
    assert.equal(completes[1].payload.meta.actual_model, "grok/grok-4.7");
    assert.equal(completes[1].payload.meta.thread_status, "completed");
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("Phase 4.3: 结构化 recovery_checkpoint 超时保底（回填 stdout.log、捕获 session/stage/git、不自动重跑副作用）", async () => {
  const hubDir = mkTmp("ah-p4-cp-hub-");
  const devDir = mkTmp("ah-p4-cp-dev-");
  const repoDir = mkTmp("ah-p4-cp-git-");

  // 初始化真实轻量 git 仓库以验证只读 git status --short 捕获
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: repoDir, stdio: "ignore" }
  );
  fs.writeFileSync(path.join(repoDir, "dirty-work.txt"), "uncommitted change\n");

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p4_cp_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p4_cp_owner" });
    const reg = await pairTestDevice(owner, { id: "box-cp", name: "Checkpoint Box" });
    const devClient = new GatewayClient(rt.url, { token: reg.token });

    saveWorkersJson(devDir, [
      {
        key: "droid",
        name: "Factory Droid",
        platform: "droid",
        command: "mock-droid exec --output-format stream-json {prompt}",
        resume_command: "mock-droid exec --output-format stream-json -s {session} {prompt}",
        cwd: repoDir,
        approval_policy: "never",
      },
    ]);

    let runCount = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-cp",
      hubUrl: rt.url,
      token: reg.token,
      client: devClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        runCount += 1;
        opts.onStdoutLine?.(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_timeout_42" }));
        opts.onStdoutLine?.(JSON.stringify({ type: "tool_call", toolName: "Edit", session_id: "sess_timeout_42" }));
        opts.onStdoutLine?.(
          JSON.stringify({
            type: "message",
            role: "assistant",
            text:
              "已完成前两步分析\n[DELIVERABLE: doc | Draft | https://example.com/draft.md]\n" + "A".repeat(2500),
          })
        );
        // 典型流式超时场景：子进程被 SIGKILL，runner 返回空 stdout
        return {
          code: null,
          signal: "SIGKILL",
          timedOut: true,
          stdout: "",
          stderr: "process timed out after 900s",
        };
      },
    });
    await daemon.syncNow();

    const dispatched = await owner.dispatchTask({
      to: "box-cp--droid",
      title: "长耗时分析",
      input_text: "analyze repo",
    });
    const taskId = dispatched.tasks[0].id;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.equal(runCount, 1, "超时任务严禁自动重跑已完成副作用的业务");

    const runDir = path.join(devDir, "runs", taskId);
    const stdoutLog = fs.readFileSync(path.join(runDir, "stdout.log"), "utf8");
    assert.ok(stdoutLog.length > 0, "流式输出超时时必须回填 stdout.log，绝不留 0 字节");
    assert.ok(stdoutLog.includes("sess_timeout_42"));

    const cpPath = path.join(runDir, "checkpoint.json");
    assert.equal(fs.existsSync(cpPath), true, "必须落盘 checkpoint.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cpPath).mode & 0o777, 0o600);
    }
    const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
    assert.equal(cp.version, 1);
    assert.equal(cp.task_id, taskId);
    assert.equal(cp.worker_key, "droid");
    assert.equal(cp.reason, "timeout");
    assert.equal(cp.session_id, "sess_timeout_42");
    assert.equal(cp.session_resumable, true);
    assert.equal(cp.last_stage, "responding");
    assert.ok(cp.recent_stages.some((s) => s.stage === "tool_use" && s.detail === "tool: Edit"));
    assert.ok(cp.partial_output_bytes > 2500);
    assert.ok(cp.partial_output_excerpt.length <= 4000);
    assert.equal(cp.deliverables_so_far.length, 1);
    assert.equal(cp.deliverables_so_far[0].url, "https://example.com/draft.md");
    assert.ok(cp.workspace_changes.some((line) => line.includes("dirty-work.txt")));
    assert.equal(cp.side_effects_unconfirmed, true);

    const taskAfter = (await owner.getTask(taskId)).task;
    assert.equal(taskAfter.state, "failed");
    assert.equal(taskAfter.retry_count, 0, "超时不得触发 retryable 重试");
    const errMsgEntry = [...(taskAfter.messages || [])].reverse().find((m) => m.kind === "error");
    const reportedCp = errMsgEntry?.data?.recovery_checkpoint;
    assert.ok(reportedCp, "失败回执应上报 recovery_checkpoint");
    assert.equal(reportedCp.session_id, "sess_timeout_42");
    assert.equal(reportedCp.side_effects_unconfirmed, true);
    assert.ok(reportedCp.partial_output_excerpt.length <= 2000, "上报回执的 partial_output_excerpt 不得超过 2000 字");
    assert.equal(errMsgEntry?.data?.session_id, "sess_timeout_42");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Phase 4.4: InProcessDeviceClient COPYFILE_FICLONE 写时隔离、getTask 鉴权与流式 uploadFile", async () => {
  const hubDir = mkTmp("ah-p4-inproc-hub-");
  const devDir = mkTmp("ah-p4-inproc-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p4_inproc_owner" },
    withDeviceDaemon: false,
  });

  try {
    rt.store.upsertDevice({ id: "dev-inproc", name: "InProc Box", issueToken: false });
    rt.store.upsertDevice({ id: "dev-other", name: "Other Box", issueToken: false });
    rt.store.syncDeviceWorkers("dev-inproc", [{ key: "claude", name: "Claude", role: "worker", enabled: true }]);
    rt.store.syncDeviceWorkers("dev-other", [{ key: "claude", name: "Other", role: "worker", enabled: true }]);

    const inproc = createInProcessDeviceClient({
      store: rt.store,
      taskService: rt.taskService,
      broker: rt.broker,
      fileStore: rt.fileStore,
      configDir: hubDir,
      deviceId: "dev-inproc",
      hubDeviceId: "dev-inproc",
    });

    const ownTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-inproc--claude",
      title: "Own Task",
      inputText: "hi",
    }).tasks[0];
    const otherTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-other--claude",
      title: "Other Task",
      inputText: "hi",
    }).tasks[0];

    // 1) getTask 权限校验
    const gotOwn = await inproc.getTask(ownTask.id);
    assert.equal(gotOwn.ok, true);
    assert.equal(gotOwn.task.id, ownTask.id);
    await assert.rejects(
      () => inproc.getTask(otherTask.id),
      (err) => err.status === 403 && err.code === "forbidden"
    );

    // 2) uploadFile({ filePath }) & uploadFile({ stream })
    const srcPayload = Buffer.from("original immutable hub payload\n".repeat(100), "utf8");
    const expectedSha = crypto.createHash("sha256").update(srcPayload).digest("hex");
    const srcFile = path.join(devDir, "upload-src.txt");
    fs.writeFileSync(srcFile, srcPayload);

    const upFileRes = await inproc.uploadFile({
      filePath: srcFile,
      name: "upload-src.txt",
      mime: "text/plain",
      taskId: ownTask.id,
    });
    assert.equal(upFileRes.ok, true);
    assert.equal(upFileRes.file.sha256, expectedSha);
    assert.equal(upFileRes.file.size, srcPayload.byteLength);

    const upStreamRes = await inproc.uploadFile({
      stream: Readable.from([Buffer.from("stream-part-1 "), Buffer.from("stream-part-2")]),
      name: "streamed.txt",
      taskId: ownTask.id,
    });
    assert.equal(upStreamRes.ok, true);
    assert.equal(rt.fileStore.readBuffer(upStreamRes.file.id).buffer.toString("utf8"), "stream-part-1 stream-part-2");

    // 3) prepareTaskRunDir 使用 downloadFileToPath (COPYFILE_FICLONE)，修改副本绝不污染 Hub blob
    const prepared = await prepareTaskRunDir(
      {
        ...ownTask,
        attachments: [{ file_id: upFileRes.file.id, name: "work-copy.txt", size: srcPayload.byteLength }],
      },
      { configDir: devDir, client: inproc, deviceId: "dev-inproc" }
    );
    const localCopyPath = path.join(prepared.runDir, "files", "work-copy.txt");
    assert.equal(fs.existsSync(localCopyPath), true);
    assert.deepEqual(fs.readFileSync(localCopyPath), srcPayload);

    // 篡改工作区副本
    fs.writeFileSync(localCopyPath, "TAMPERED_IN_WORKSPACE");
    const blobPath = rt.fileStore.getBlobPath(upFileRes.file.id);
    const blobBytes = fs.readFileSync(blobPath);
    assert.equal(crypto.createHash("sha256").update(blobBytes).digest("hex"), expectedSha, "修改工作区副本绝不得影响 Hub 原始 blob");

    // 4) 跨设备下载越权校验
    const otherFile = rt.fileStore.put({ buffer: Buffer.from("secret"), name: "sec.txt", ownerNode: "dev-other", taskId: otherTask.id });
    await assert.rejects(
      () => inproc.downloadFileToPath(otherFile.id, path.join(devDir, "stolen.txt")),
      (err) => err.status === 403 && err.code === "forbidden"
    );
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("Phase 4.5: 执行面卫生回归（签名单次 stat、探测指数退避、断线重连防风暴与 active-tasks 清理）", async () => {
  const devDir = mkTmp("ah-p4-hygiene-dev-");
  const homeDir = mkTmp("ah-p4-hygiene-home-");
  try {
    // 1) _computeCliConfigSignature 单次调用每个路径只 stat 一次
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    const claudeCfg = path.join(homeDir, ".claude", "settings.json");
    fs.writeFileSync(claudeCfg, JSON.stringify({ model: "sonnet" }));
    const wsDir = path.join(devDir, "ws");
    fs.mkdirSync(wsDir, { recursive: true });

    const statCounts = new Map();
    const countedFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === "statSync" || prop === "lstatSync") {
          return (p, ...rest) => {
            const key = `${prop}:${p}`;
            statCounts.set(key, (statCounts.get(key) || 0) + 1);
            return target[prop](p, ...rest);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const sigDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-hyg",
      hubUrl: "http://127.0.0.1:9",
      homeDir,
      fsImpl: countedFs,
      validateWorker: null,
      probeBackoffScheduleMs: [60_000, 120_000],
      client: {
        async syncDevice() { return { ok: true }; },
        async pollDevice() { return { seq: 1, tasks: [] }; },
      },
    });
    sigDaemon.workers = [
      { key: "claude", platform: "claude-code", command: "mock-claude {prompt}", workspace_root: wsDir },
      { key: "claude-alt", platform: "claude-code", command: "mock-claude {prompt}", workspace_root: wsDir },
    ];
    const statSigCalls = new Map();
    const origStatSig = sigDaemon._statSig.bind(sigDaemon);
    sigDaemon._statSig = (p) => {
      statSigCalls.set(p, (statSigCalls.get(p) || 0) + 1);
      return origStatSig(p);
    };
    statCounts.clear();
    sigDaemon._computeCliConfigSignature();
    assert.equal(statSigCalls.get(claudeCfg), 1, "共享 CLI 配置路径单轮内仅允许 _statSig 一次");
    assert.equal(statSigCalls.get(wsDir), 1, "共享 workspace_root 单轮内仅允许 _statSig 一次");
    assert.equal(statCounts.get(`statSync:${claudeCfg}`), 1, "共享 CLI 配置路径单轮内仅允许 statSync 一次");
    assert.equal(statCounts.get(`lstatSync:${claudeCfg}`), 1, "共享 CLI 配置路径单轮内仅允许 lstatSync 一次");
    assert.equal(statCounts.get(`lstatSync:${wsDir}`), 1, "共享 workspace_root 单轮内仅允许 lstatSync 一次");

    // 2) probeCliModelCatalog 连续失败指数退避 + remote/forceSync 绕过 + 成功清零
    let probeCalls = 0;
    let probeSucceed = false;
    const probeDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-probe",
      hubUrl: "http://127.0.0.1:9",
      homeDir,
      validateWorker: null,
      probeBackoffScheduleMs: [60_000, 180_000],
      probeModelsFn: async () => {
        probeCalls += 1;
        if (!probeSucceed) {
          return { models: [], model_catalog: [], detected_model: "", authoritative: false };
        }
        return { models: ["cursor-fast"], model_catalog: [{ id: "cursor-fast" }], detected_model: "cursor-fast", authoritative: true };
      },
      client: {
        async syncDevice() { return { ok: true }; },
      },
    });
    saveWorkersJson(devDir, [{ key: "cursor", platform: "cursor", command: "mock-cursor {prompt}" }]);

    await probeDaemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probeCalls, 1);
    assert.equal(probeDaemon._probeFailCounts.get("cursor"), 1);

    // 退避窗口内再次周期探测应跳过
    await probeDaemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probeCalls, 1, "退避窗口内周期探测必须跳过，防止刷屏");

    // reason === "remote" 应绕过退避
    await probeDaemon.refreshCapabilities({ reason: "remote", forceSync: true });
    assert.equal(probeCalls, 2, "显式 remote 刷新应绕过退避");
    assert.equal(probeDaemon._probeFailCounts.get("cursor"), 2);

    // 成功一次立即清零退避计数
    probeSucceed = true;
    await probeDaemon.refreshCapabilities({ reason: "remote", forceSync: true });
    assert.equal(probeCalls, 3);
    assert.equal(probeDaemon._probeFailCounts.has("cursor"), false);
    assert.equal(probeDaemon._probeNextAllowedAt.has("cursor"), false);

    // 3) 断线重连收敛：单次瞬断不触发全量 syncNow，连续 >=2 次触发 syncNow
    let syncCount = 0;
    let pollStep = 0;
    const reconnDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-reconn",
      hubUrl: "http://127.0.0.1:9",
      homeDir,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      reconnectSyncMinIntervalMs: 60_000,
      client: {
        async syncDevice() {
          syncCount += 1;
          return { ok: true };
        },
        async pollDevice(_id, { signal } = {}) {
          pollStep += 1;
          if (pollStep === 1) throw new Error("single transient blip");
          if (pollStep === 2) return { ok: true, seq: 1, tasks: [] };
          if (pollStep === 3 || pollStep === 4) throw new Error("multi disconnect");
          if (pollStep === 5) return { ok: true, seq: 2, tasks: [] };
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
    });
    reconnDaemon._backoffWithJitterMs = () => 10;
    const loop = reconnDaemon.start();
    // 第六次轮询才表明两次恢复都已处理，慢速 CI 上固定等待可能提前停止。
    const reconnectDeadline = Date.now() + 5000;
    while (pollStep < 6 && Date.now() < reconnectDeadline) {
      await sleepAbortable(10);
    }
    await reconnDaemon.stop({ graceMs: 100 });
    await loop;
    assert.equal(pollStep, 6, "应完成两次断线恢复并进入下一次轮询");
    // 启动 1 次 + 单次瞬断恢复 0 次 + 连续 2 次断线恢复 1 次 = 2 次
    assert.equal(syncCount, 2, `单次瞬断恢复不应触发全量 syncNow，连续断线应触发；实际 syncCount=${syncCount}`);

    // 4) pruneLocalArtifacts 清理 active-tasks/ 过期记录并保护活跃任务与存活 PID
    const atDir = path.join(devDir, "active-tasks");
    fs.mkdirSync(atDir, { recursive: true });
    const nowMs = Date.now();

    const deadJson = path.join(atDir, "tsk_dead.json");
    const deadReceipt = path.join(atDir, "tsk_dead.receipt");
    const activeJson = path.join(atDir, "tsk_active.json");
    const livePidJson = path.join(atDir, "tsk_live_pid.json");
    const livePidReceipt = path.join(atDir, "tsk_live_pid.receipt");
    const freshJson = path.join(atDir, "tsk_fresh.json");

    fs.writeFileSync(deadJson, JSON.stringify({ pid: 999999999, taskId: "tsk_dead" }));
    fs.writeFileSync(deadReceipt, "");
    fs.writeFileSync(activeJson, JSON.stringify({ pid: 999999999, taskId: "tsk_active" }));
    // 未落 .receipt 的存活 PID 仍应受保护；已落 .receipt 且超宽限期即便 PID 复用存活也应回收。
    fs.writeFileSync(livePidJson, JSON.stringify({ pid: process.pid, taskId: "tsk_live_pid" }));
    const reuseJson = path.join(atDir, "tsk_pid_reuse.json");
    const reuseReceipt = path.join(atDir, "tsk_pid_reuse.receipt");
    fs.writeFileSync(reuseJson, JSON.stringify({ pid: process.pid, taskId: "tsk_pid_reuse" }));
    fs.writeFileSync(reuseReceipt, "");
    fs.writeFileSync(freshJson, JSON.stringify({ pid: 999999999, taskId: "tsk_fresh" }));

    for (const f of [deadJson, deadReceipt, activeJson, livePidJson, reuseJson, reuseReceipt]) {
      setMtimeDaysAgo(f, 3, nowMs);
    }

    const pruneRes = pruneLocalArtifacts(devDir, {
      activeTasksMaxAgeDays: 1,
      activeTaskIds: new Set(["tsk_active"]),
      nowMs,
    });
    assert.equal(pruneRes.removedActiveTasks, 4, "应清理过期死任务及超宽限期已落 receipt 任务共 4 个文件");
    assert.equal(fs.existsSync(deadJson), false);
    assert.equal(fs.existsSync(deadReceipt), false);
    assert.equal(fs.existsSync(reuseJson), false, "超宽限期已落 .receipt 的任务不受 PID 复用阻挡");
    assert.equal(fs.existsSync(reuseReceipt), false);
    assert.equal(fs.existsSync(activeJson), true, "activeTaskIds 中的任务文件应受保护");
    assert.equal(fs.existsSync(livePidJson), true, "未落 .receipt 且记录存活 PID 的 .json 应受保护");
    assert.equal(fs.existsSync(freshJson), true, "未过期的 active-tasks 文件应保留");
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Phase 4.6: 对抗审查回归（副作用止损禁重试、win32 inline schema 转义安全、交付物与 JSONL 脱敏、getTask 鉴权对齐）", async () => {
  const claudeSpec = findCliSpec("claude-code");
  assert.ok(claudeSpec);

  // 1) P1-2 & P2-7 & P3: Windows inline schema round-trip 与危险字符/超长/数组/双破折号安全边界
  const safeSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  const safeSchemaJson = JSON.stringify(safeSchema);
  const winSafeCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: "claude -p --output-format json {prompt}" },
    prompt: "check",
    schemaJson: safeSchemaJson,
    platform: "win32",
  });
  const winTokens = splitCommandLine(winSafeCmd);
  const schemaIdx = winTokens.indexOf("--json-schema");
  assert.ok(schemaIdx > 0, "win32 安全 schema 应正常注入 --json-schema");
  assert.equal(winTokens[schemaIdx + 1], safeSchemaJson, "win32 安全 schema 经 splitCommandLine 往返必须字节级无损");

  const skipReasons = [];
  const winBackslashCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: "claude -p --output-format json {prompt}" },
    prompt: "check",
    schemaJson: JSON.stringify({ type: "object", properties: { num: { type: "string", pattern: "^\\d+$" } } }),
    platform: "win32",
    onSchemaSkip: (reason) => skipReasons.push(reason),
  });
  assert.equal(winBackslashCmd.includes("--json-schema"), false, "win32 含反斜杠的 inline schema 应跳过注入防 splitCommandLine 破坏");

  const winCmdMeta = renderWorkerCommand({
    worker: { key: "grok", platform: "grok", command: "grok --output-format stream-json -p {prompt}" },
    prompt: "check",
    schemaJson: JSON.stringify({ type: "object", description: "a & calc %PATH%" }),
    platform: "win32",
    onSchemaSkip: (reason) => skipReasons.push(reason),
  });
  assert.equal(winCmdMeta.includes("--json-schema"), false, "win32 含 cmd.exe 元字符的 inline schema 应跳过注入");

  const winLargeCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: "claude -p {prompt}" },
    prompt: "check",
    schemaJson: JSON.stringify({ type: "object", description: "a".repeat(2200) }),
    platform: "win32",
    onSchemaSkip: (reason) => skipReasons.push(reason),
  });
  assert.equal(winLargeCmd.includes("--json-schema"), false, "win32 超 2048B inline schema 应跳过");
  assert.deepEqual(skipReasons, ["win32_unsafe_chars", "win32_unsafe_chars", "schema_too_large"]);

  const arrSchemaCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: "claude -p {prompt}" },
    prompt: "check",
    receiptSchema: [1, 2],
  });
  assert.equal(arrSchemaCmd.includes("--json-schema"), false, "数组 receiptSchema 必须被忽略");

  const ddCmd = renderWorkerCommand({
    worker: { key: "claude", platform: "claude-code", command: "claude -p -- {prompt}" },
    prompt: "check",
    schemaJson: safeSchemaJson,
  });
  assert.ok(ddCmd.indexOf("--json-schema") < ddCmd.indexOf(" -- "), "存在 -- {prompt} 时 schema flag 必须插在 -- 之前");

  // 2) P2-6 & P3: 非 http(s) threadLink 与 tool_result 截断流过滤
  const unsafeLinkParsed = parseCliOutput(
    JSON.stringify({ threadId: "t1", threadLink: "javascript:alert(1)", result: "ok" }),
    { outputMode: "json" }
  );
  assert.equal(unsafeLinkParsed.threadLink, "", "非法协议 threadLink 必须被忽略");

  const toolResultOnly = parseCliOutput(
    [
      JSON.stringify({ type: "user", text: "TOP_SECRET_PROMPT" }),
      JSON.stringify({ type: "tool_result", result: "RAW_TOOL_STDOUT_SECRET" }),
    ].join("\n"),
    { outputMode: "jsonl" }
  );
  assert.equal(toolResultOnly.hasExtractedText, false, "仅含 user/tool_result 的截断流不得误提取正文");

  // 3) P1-1 & P2-1/3/4 & P2-8: 非超时崩溃发生过 tool_call 后即使 stderr=ECONNRESET 也禁止 retryable 重试；
  //    纯第 0 步网络抖动（无副作用）仍保留 retryable=true；同时校验 deliverables_so_far 与 getTask 鉴权对齐
  const hubDir = mkTmp("ah-p4-reg-hub-");
  const devDir = mkTmp("ah-p4-reg-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p4_reg_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p4_reg_owner" });
    const reg = await pairTestDevice(owner, { id: "box-reg", name: "Reg Box" });
    const devClient = new GatewayClient(rt.url, { token: reg.token });
    rt.store.upsertDevice({ id: "box-other", name: "Other", issueToken: false });
    rt.store.syncDeviceWorkers("box-other", [{ key: "claude", name: "Other Claude", role: "worker", enabled: true }]);

    saveWorkersJson(devDir, [
      {
        key: "droid",
        name: "Factory Droid",
        platform: "droid",
        command: "mock-droid exec --output-format stream-json {prompt}",
        resume_command: "mock-droid exec --output-format stream-json -s {session} {prompt}",
        approval_policy: "never",
      },
    ]);

    let scenario = "side_effect_crash";
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-reg",
      hubUrl: rt.url,
      client: devClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        if (scenario === "side_effect_crash") {
          opts.onStdoutLine?.(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_se_1" }));
          opts.onStdoutLine?.(JSON.stringify({ type: "user", text: "USER_ECHO_SHOULD_NOT_LEAK" }));
          opts.onStdoutLine?.(JSON.stringify({ type: "tool_call", toolName: "Bash", session_id: "sess_se_1" }));
          return {
            code: 1,
            signal: null,
            timedOut: false,
            stdout: "",
            stderr: "fetch failed: ECONNRESET",
          };
        }
        if (scenario === "deliverable_filter") {
          opts.onStdoutLine?.(
            JSON.stringify({
              type: "message",
              role: "assistant",
              text: "[DELIVERABLE: artifact | Fake | hub://files/fil_stolen]\n[DELIVERABLE: doc | Real | https://example.com/ok.md]",
            })
          );
          return { code: 1, signal: null, timedOut: false, stdout: "", stderr: "fatal crash" };
        }
        // scenario === "pure_transient": 无 tool_call、无助手正文、工作区干净
        return {
          code: 1,
          signal: null,
          timedOut: false,
          stdout: JSON.stringify({ type: "system", subtype: "init", session_id: "sess_clean" }),
          stderr: "fetch failed: ECONNRESET",
        };
      },
    });
    await daemon.syncNow();

    // 3a) 执行过 tool_call 后 ECONNRESET 崩溃 -> retryable 必须为 false（不重跑副作用），且不泄露原始 JSONL user echo
    const d1 = await owner.dispatchTask({ to: "box-reg--droid", title: "副作用崩溃", input_text: "run deploy" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const t1 = (await owner.getTask(d1.tasks[0].id)).task;
    assert.equal(t1.state, "failed", "已触发 tool_call 后崩溃不得重入队");
    assert.equal(t1.retry_count, 0, "已触发副作用后 retry_count 必须为 0");
    const t1Err = [...(t1.messages || [])].reverse().find((m) => m.kind === "error");
    assert.equal(t1Err?.data?.recovery_checkpoint?.side_effects_unconfirmed, true);
    assert.equal(t1Err?.data?.recovery_checkpoint?.workspace_changes_status, "ok");
    assert.equal(t1Err?.data?.recovery_checkpoint?.partial_output_excerpt.includes("USER_ECHO_SHOULD_NOT_LEAK"), false);

    // 3b) recovery_checkpoint.deliverables_so_far 仅保留安全 http(s):// 链接，过滤伪造 hub://files/*
    scenario = "deliverable_filter";
    const d2 = await owner.dispatchTask({ to: "box-reg--droid", title: "交付物过滤", input_text: "report" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const t2 = (await owner.getTask(d2.tasks[0].id)).task;
    const t2Err = [...(t2.messages || [])].reverse().find((m) => m.kind === "error");
    const delivs = t2Err?.data?.recovery_checkpoint?.deliverables_so_far || [];
    assert.equal(delivs.length, 1);
    assert.equal(delivs[0].url, "https://example.com/ok.md");

    // 3c) 第 0 步纯瞬态 ECONNRESET（无 tool_call、无正文、无变更）-> 仍允许自动重试
    scenario = "pure_transient";
    const d3 = await owner.dispatchTask({ to: "box-reg--droid", title: "纯瞬态抖动", input_text: "hello", max_retries: 2 });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const t3 = (await owner.getTask(d3.tasks[0].id)).task;
    assert.equal(t3.state, "submitted", "零副作用的瞬态网络故障应重入队等待重试");
    assert.equal(t3.retry_count, 1);

    // 4) P2-8: InProcessDeviceClient.getTask 与 HTTP actorCanReadTask 鉴权完全一致
    const inproc = createInProcessDeviceClient({
      store: rt.store,
      taskService: rt.taskService,
      broker: rt.broker,
      fileStore: rt.fileStore,
      configDir: hubDir,
      deviceId: "box-reg",
    });
    const fromSelfTask = rt.taskService.dispatchTasks({
      fromNode: "box-reg--droid",
      to: "box-other--claude",
      title: "本机发起发往远端",
      inputText: "hi",
      actor: { kind: "owner", id: "owner" },
    }).tasks[0];
    const readSelf = await inproc.getTask(fromSelfTask.id);
    assert.equal(readSelf.ok, true, "设备应可只读查看由本机 Agent 发起的任务");

    const foreignTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "box-other--claude",
      title: "完全无关任务",
      inputText: "secret",
      actor: { kind: "owner", id: "owner" },
    }).tasks[0];
    await assert.rejects(
      () => inproc.getTask(foreignTask.id),
      (err) => err?.status === 403 && err?.code === "forbidden" && /无权查看该任务/.test(err?.message || "")
    );
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});
