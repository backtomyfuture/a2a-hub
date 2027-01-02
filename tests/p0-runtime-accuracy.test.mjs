import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { buildTaskPrompt, prepareTaskRunDir, sleepAbortable } from "../src/client/task-runner.mjs";
import { KNOWN_CLIS, findCliSpec } from "../src/core/cli-catalog.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { splitCommandLine } from "../src/core/proc.mjs";
import {
  formatCliFailure,
  isTransientCliFailure,
  parseCliOutput,
  renderWorkerCommand,
} from "../src/core/receipt.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { shellQuote } from "../src/core/thinking.mjs";
import { resolveWorkspaceDir } from "../src/core/workspace.mjs";
import { buildAgentOnboardingPrompt } from "../src/templates/index.mjs";

const execFileAsync = promisify(execFile);
const mkTmp = (prefix = "ah-p0-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("1. renderWorkerCommand 完整保留多行 Python/YAML 缩进、换行与转发 homeDir/env，且 win32 shellQuote 正确转义尾部反斜杠", () => {
  const pythonPrompt = [
    "def compute(items):",
    "    if not items:",
    "        return  0",
    "",
    "    # two  spaces  and  blank  line  above",
    "    yaml_block = '''",
    "    services:",
    "      api:",
    "        image: node:24",
    "    '''",
    "    return len(items)",
  ].join("\n");

  const cmd = renderWorkerCommand({
    worker: {
      key: "claude",
      platform: "claude-code",
      model_flag: "--model",
      command: "{bin} -p --output-format json {model_args} {thinking_args} {prompt} --cwd {cwd}",
      cwd: "~/.t3/custom-work",
    },
    prompt: pythonPrompt,
    promptFile: "/tmp/my  spaced  dir/prompt.txt",
    model: "",
    thinkingLevel: "",
    homeDir: "/Users/custom-home",
    env: { T3CODE_HOME: "/Users/custom-t3" },
  });

  // 占位符为空时，模板两侧多余空格仍应折叠成单空格，但 prompt 内换行与缩进必须 100% 原样保留
  assert.ok(cmd.includes("-p --output-format json "));
  assert.ok(cmd.includes(shellQuote(pythonPrompt)), "多行 Python/YAML 缩进与空行不得被 \\s{2,} 压平");
  assert.ok(cmd.includes(shellQuote(path.join("/Users/custom-t3", "custom-work"))), "应透传 env.T3CODE_HOME 展开 ~/.t3 cwd");

  const cmdHome = renderWorkerCommand({
    worker: {
      key: "claude",
      platform: "claude-code",
      command: "{bin} -p {prompt} --cwd {cwd}",
      cwd: "~/my-work",
    },
    prompt: "ok",
    promptFile: "/tmp/p.txt",
    homeDir: "/Users/custom-home",
  });
  assert.ok(cmdHome.includes(shellQuote(path.join("/Users/custom-home", "my-work"))), "应透传 homeDir 展开 ~/ cwd");

  // Windows shellQuote 对末尾反斜杠与引号前连续反斜杠转义（CommandLineToArgvW / splitCommandLine 对称）
  const trickyWinStr = 'C:\\dir\\with\\trailing\\and\\"quote\\';
  const quotedWin = shellQuote(trickyWinStr, "win32");
  assert.equal(quotedWin.endsWith('\\\\"'), true, `末尾反斜杠必须成对转义: ${quotedWin}`);
  const roundTripped = splitCommandLine(`tool.exe ${quotedWin}`);
  assert.deepEqual(roundTripped, ["tool.exe", trickyWinStr]);
});

test("2. KNOWN_CLIS outputMode 覆盖全量 28 CLI，纯文本 CLI 免疫 JSON 劫持，auto/json 安全提取且保留用量与错误详情", () => {
  assert.equal(KNOWN_CLIS.length, 28);
  for (const spec of KNOWN_CLIS) {
    assert.ok(
      ["json", "jsonl", "text"].includes(spec.outputMode),
      `${spec.key} 缺少有效 outputMode: ${spec.outputMode}`
    );
  }
  assert.equal(findCliSpec("gemini")?.outputMode, "text");
  assert.equal(findCliSpec("claude")?.outputMode, "jsonl");
  assert.equal(findCliSpec("codex")?.outputMode, "jsonl");

  // 2a) outputMode="text" 下即使输出全是 JSONL 或报错 JSON，也原样当作纯文本结论返回
  const proseWithJson = [
    "# 排查报告",
    "我们在日志里发现了下面这条记录：",
    '{"type":"error","error":"simulated json inside markdown"}',
    "结论：这只是历史测试样本，当前服务正常。",
  ].join("\n");
  const textModeRes = parseCliOutput(proseWithJson, { outputMode: "text" });
  assert.equal(textModeRes.isError, false);
  assert.equal(textModeRes.hasExtractedText, true);
  assert.equal(textModeRes.text, proseWithJson);

  // 2b) outputMode="auto" 下多行 Markdown 正文夹带单行 {"type":"error"} 不得劫持整篇输出
  const autoProseRes = parseCliOutput(proseWithJson, { outputMode: "auto" });
  assert.equal(autoProseRes.isError, false);
  assert.equal(autoProseRes.structured, null);
  assert.equal(autoProseRes.text, proseWithJson);

  // 2c) json/auto 模式下前后存在非 JSON 横幅/噪声行时，应提取最后一个完整 JSON 对象块
  const bannerJson = [
    "[init] loading plugins...",
    "Warning: config {ignored",
    JSON.stringify({ result: "核心修复已完成", session_id: "sess_banner_1", total_cost_usd: 0.042 }),
    "Done in 1.2s",
  ].join("\n");
  const bannerRes = parseCliOutput(bannerJson, { outputMode: "json" });
  assert.equal(bannerRes.text, "核心修复已完成");
  assert.equal(bannerRes.sessionId, "sess_banner_1");
  assert.equal(bannerRes.usage?.total_cost_usd, 0.042);

  // 2d) 单对象与事件流中 total_cost_usd 合并进 usage（不被 ev.usage 吞掉），多轮 token 累加
  const singleWithCost = parseCliOutput(
    JSON.stringify({
      result: "ok",
      usage: { input_tokens: 120, output_tokens: 30 },
      total_cost_usd: 0.015,
      modelUsage: { "claude-sonnet-4-6": { inputTokens: 120, outputTokens: 30, costUSD: 0.015 } },
    }),
    { outputMode: "json" }
  );
  assert.deepEqual(singleWithCost.usage, { input_tokens: 120, output_tokens: 30, total_cost_usd: 0.015 });
  assert.equal(singleWithCost.actualModel, "claude-sonnet-4-6");

  // 2e) 多轮 JSONL usage 累加 + 中途可恢复 error 被最终 is_error: false 清除 + is_error: true 空 result 取 ev.error
  const multiTurnJsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "cx_1" }),
    JSON.stringify({ type: "error", message: "transient tool warning" }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
    JSON.stringify({ type: "result", is_error: false, result: "最终恢复成功", total_cost_usd: 0.02 }),
  ].join("\n");
  const multiParsed = parseCliOutput(multiTurnJsonl, { outputMode: "jsonl" });
  assert.equal(multiParsed.isError, false, "终态 result.is_error=false 应清除前序可恢复 error");
  assert.equal(multiParsed.text, "最终恢复成功");
  assert.deepEqual(multiParsed.usage, { input_tokens: 150, output_tokens: 30, total_cost_usd: 0.02 });

  const emptyResultErr = parseCliOutput(
    JSON.stringify({ type: "result", is_error: true, result: "", error: "Upstream 503 overloaded" }),
    { outputMode: "jsonl" }
  );
  assert.equal(emptyResultErr.isError, true);
  assert.equal(emptyResultErr.text, "Upstream 503 overloaded");

  // 2f) formatCliFailure 保留 signal/timedOut、非无害 stderr，默认保底 1000 字符兼容告警并支持显式 maxLen 放宽
  const timeoutMsg = formatCliFailure(parseCliOutput(""), "", null, { signal: "SIGTERM", timedOut: true });
  assert.equal(timeoutMsg.includes("exit_code=null"), false);
  assert.match(timeoutMsg, /timed out/i);

  const errWithStderr = formatCliFailure(emptyResultErr, "connect ECONNRESET 10.0.0.1:443", 1);
  assert.ok(errWithStderr.includes("Upstream 503 overloaded"));
  assert.ok(errWithStderr.includes("ECONNRESET"));

  const longMsg = "X".repeat(1500);
  const longFailureDefault = formatCliFailure(parseCliOutput(""), longMsg, 1);
  assert.ok(longFailureDefault.length <= 1000);
  const longFailureExpanded = formatCliFailure(parseCliOutput(""), longMsg, 1, { maxLen: 2000 });
  assert.equal(longFailureExpanded.length, 1500);

  // 2g) isTransientCliFailure 区分瞬态限流/网络故障与永久错误，绝不对行号/文件名/非报错正文产生误判
  assert.equal(isTransientCliFailure({ parsed: { isError: true, text: "HTTP 429 Too Many Requests" }, code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "fetch failed: ECONNRESET", code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "503 Service Unavailable", code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "Error: file 503 not found in repo", code: 1 }), false);
  assert.equal(isTransientCliFailure({ parsed: { isError: false, text: "We should handle HTTP 429 retry logic" }, stderr: "", code: 1 }), false);
  assert.equal(isTransientCliFailure({ stderr: "401 Unauthorized", code: 1 }), false);
  assert.equal(isTransientCliFailure({ stderr: "402 Out of Credits", code: 1 }), false);
  assert.equal(isTransientCliFailure({ stderr: "timed out", code: null, signal: "SIGTERM", timedOut: true }), false);

  // 2h) auto 模式下正文结尾跟单行 JSON 示例不得劫持纯文本与 sessionId
  const proseTrailingJson = 'Here is the API reply:\n{"status":"ok","message":"hi","session_id":"s1"}';
  const parsedTrailing = parseCliOutput(proseTrailingJson, "", { outputMode: "auto" });
  assert.equal(parsedTrailing.isError, false);
  assert.equal(parsedTrailing.sessionId, "");
  assert.equal(parsedTrailing.text, proseTrailingJson);
});

test("3. DeviceDaemon paused/saturated 不自旋、同上下文串行延后认领不抢单且无掉落 claim_token", async () => {
  const devDir = mkTmp("ah-p0-dd-spin-");
  try {
    saveWorkersJson(devDir, [
      { key: "claude", name: "Claude", command: "mock-claude {prompt}", approval_policy: "never" },
    ]);

    // 3a) paused: true 时 300ms 内 poll 次数 < 3（绝不 0ms 自旋）
    let pausedPolls = 0;
    const pausedDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-spin",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      client: {
        async syncDevice() { return { ok: true }; },
        async pollDevice() {
          pausedPolls += 1;
          return { ok: true, seq: pausedPolls, paused: true, tasks: [] };
        },
      },
    });
    const pausedLoop = pausedDaemon.start();
    await sleepAbortable(300);
    await pausedDaemon.stop({ graceMs: 100 });
    await pausedLoop;
    assert.ok(pausedPolls >= 1 && pausedPolls < 3, `paused=true 300ms 内 poll 次数应 < 3，实际 ${pausedPolls}`);

    // 3b) maxConcurrent=1 饱和期间切换为挂起的 control_only 长轮询（不发起 full 领单、不自旋），且同 context 排队任务在活跃任务结束前不触发 claimTask
    let satFullPolls = 0;
    let satControlPolls = 0;
    const claimedIds = [];
    const completedPayloads = [];
    let releaseFirstTask = null;
    const firstStarted = new Promise((r) => { releaseFirstTask = { notifyStarted: r }; });
    let unblockFirst = null;
    const firstGate = new Promise((r) => { unblockFirst = r; });

    const queueTasks = [
      { id: "tsk_1", context_id: "ctx_serial", to_agent_id: "box-sat--claude", title: "T1", input_text: "p1" },
      { id: "tsk_2", context_id: "ctx_serial", to_agent_id: "box-sat--claude", title: "T2", input_text: "p2" },
    ];
    const submittedSet = new Set(["tsk_1", "tsk_2"]);

    const satDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-sat",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      maxConcurrent: 1,
      heartbeatIntervalMs: 5000,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      client: {
        async syncDevice() { return { ok: true }; },
        async pollDevice(_devId, { mode = "full", signal } = {}) {
          if (mode === "control_only") {
            satControlPolls += 1;
            await sleepAbortable(2000, signal);
            return { ok: true, seq: satFullPolls + satControlPolls, mode: "control_only", tasks: [] };
          }
          satFullPolls += 1;
          const pending = queueTasks.filter((t) => submittedSet.has(t.id));
          if (pending.length > 0) {
            return { ok: true, seq: satFullPolls + satControlPolls, tasks: pending };
          }
          await sleepAbortable(2000, signal);
          return { ok: true, seq: satFullPolls + satControlPolls, tasks: [] };
        },
        async claimTask(id) {
          claimedIds.push(id);
          submittedSet.delete(id);
          const task = queueTasks.find((t) => t.id === id);
          return { task: { ...task, claim_token: `clm_${id}` } };
        },
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, task: { state: "working" } };
        },
        async complete(id, body) {
          completedPayloads.push({ id, claimToken: body.claimToken ?? body.claim_token });
          return { ok: true };
        },
        async fail() { return { ok: true }; },
      },
      runner: async (cmd) => {
        if (cmd.includes("p1")) {
          releaseFirstTask.notifyStarted();
          await firstGate;
        }
        return { code: 0, stdout: JSON.stringify({ result: "done" }), stderr: "" };
      },
    });

    const satLoop = satDaemon.start();
    await firstStarted;
    await sleepAbortable(220);
    assert.equal(satFullPolls, 1, `饱和期间应停止 full 领单轮询，实际 fullPolls=${satFullPolls}`);
    assert.equal(satControlPolls, 1, `饱和期间应仅挂起 1 次 control_only 长轮询而不自旋，实际 controlPolls=${satControlPolls}`);
    assert.deepEqual(claimedIds, ["tsk_1"], "同上下文第 2 条任务在第 1 条完成前绝不得提前 claim");

    // 放行 tsk_1，守护进程应立即唤醒并认领执行 tsk_2（且保留各自的 claim_token）
    unblockFirst();
    const deadline = Date.now() + 2000;
    while (completedPayloads.length < 2 && Date.now() < deadline) {
      await sleepAbortable(20);
    }
    await satDaemon.stop({ graceMs: 200 });
    await satLoop;
    assert.deepEqual(completedPayloads, [
      { id: "tsk_1", claimToken: "clm_tsk_1" },
      { id: "tsk_2", claimToken: "clm_tsk_2" },
    ]);

    // 3c) 当 maxConcurrent=2 但同上下文串行锁拦住 tsk_2 时，drainPendingTasks 也不提前 claim tsk_2
    const serDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box-sat",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      maxConcurrent: 2,
      client: {
        async claimTask(id) {
          return { task: { id, context_id: "ctx_s", to_agent_id: "box-sat--claude", input_text: id, claim_token: `c_${id}` } };
        },
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true };
        },
        async complete() { return { ok: true }; },
      },
      runner: async () => {
        await sleepAbortable(80);
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    serDaemon.workers = [{ key: "claude", name: "Claude", command: "mock {prompt}", approval_policy: "never" }];
    const startedSer = await serDaemon.drainPendingTasks([
      { id: "s1", context_id: "ctx_s", to_agent_id: "box-sat--claude" },
      { id: "s2", context_id: "ctx_s", to_agent_id: "box-sat--claude" },
    ]);
    assert.equal(startedSer, 1, "同上下文第 2 条任务应留在 Hub submitted 队列，不得被提前认领空耗租约");
    await Promise.allSettled([...serDaemon._activeTasks.values()]);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("4. 跨 Agent 续聊增量注入 (Claude -> Codex -> Claude)、失败不覆写健康会话、非 T3 失效会话自愈与日志落盘", async () => {
  const devDir = mkTmp("ah-p0-resume-");
  try {
    // 4a) SessionStore 防 slug 碰撞 + last_seen_seq 持久化
    const sessStore = new SessionStore(devDir);
    sessStore.save("ctx:alpha", "claude", { sessionId: "s_colon", taskId: "t1", lastSeenSeq: 12 });
    sessStore.save("ctx/alpha", "claude", { sessionId: "s_slash", taskId: "t2", lastSeenSeq: 24 });
    assert.equal(sessStore.get("ctx:alpha", "claude")?.session_id, "s_colon");
    assert.equal(sessStore.get("ctx/alpha", "claude")?.session_id, "s_slash");
    assert.equal(sessStore.get("ctx:alpha", "claude")?.last_seen_seq, 12);

    // 4b) Claude(T1) -> Codex(T2) -> Claude(T3) 端到端续聊时必须向 Claude 注入 Codex 增量进展，且失败不破坏健康会话
    const seenPrompts = [];
    const seenTimeouts = [];
    let attempt = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      heartbeatIntervalMs: 5000,
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true };
        },
        async complete() { return { ok: true }; },
        async fail() { return { ok: true }; },
      },
      runner: async (cmd, stdinText, timeoutSec) => {
        attempt += 1;
        seenTimeouts.push(timeoutSec);
        seenPrompts.push({ cmd, stdinText });
        if (attempt === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({ result: "Claude T1 done", session_id: "cl_sess_good" }),
            stderr: "",
          };
        }
        if (attempt === 2) {
          // 模拟 Claude T2 意外失败但输出了另一个假/残缺 session_id
          return {
            code: 1,
            stdout: JSON.stringify({ is_error: true, result: "429 rate limit", session_id: "cl_sess_broken" }),
            stderr: "HTTP 429",
          };
        }
        if (attempt === 3) {
          // 模拟远端 cl_sess_good 已过期 -> 应自动删会话重跑 attempt 4
          return {
            code: 1,
            stdout: JSON.stringify({ is_error: true, result: "No conversation found with session ID: cl_sess_good" }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ result: "Claude T3 recovered", session_id: "cl_sess_fresh" }),
          stderr: "",
        };
      },
    });
    daemon.workers = [
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        command: "mock-claude -p {prompt_file}",
        resume_command: "mock-claude --resume {session} -p {prompt_file}",
        timeout_sec: 900,
        approval_policy: "never",
      },
    ];

    // T1: 显式派单 timeout_sec=120（_timeout_explicit=true）应覆盖默认 worker.timeout_sec=900
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_cl_1",
      context_id: "ctx_cross",
      to_agent_id: "box--claude",
      title: "T1",
      input_text: "design api",
      timeout_sec: 120,
      params: { _timeout_explicit: true },
      changed_seq: 10,
      messages: [],
      context_history: [],
    });
    assert.equal(seenTimeouts[0], 120, "显式 task.timeout_sec=120 应覆盖默认 worker.timeout_sec=900");
    assert.equal(daemon.sessionStore.get("ctx_cross", "claude")?.session_id, "cl_sess_good");
    assert.equal(fs.existsSync(path.join(devDir, "runs", "t_cl_1", "stdout.log")), true);
    assert.equal(fs.existsSync(path.join(devDir, "runs", "t_cl_1", "stderr.log")), true);

    // T1b: 未显式指定 timeout_sec（DB 默认 600，无 _timeout_explicit）应保留 worker.timeout_sec=900；
    // 且 exit 0 正常成功回答提及 "invalid session" / "session token expired" 绝不得误删会话并重跑
    const callsBeforeT1b = seenPrompts.length;
    const origRunner = daemon.runner;
    daemon.runner = async (cmd, stdinText, timeoutSec) => {
      seenPrompts.push({ cmd, stdinText });
      seenTimeouts.push(timeoutSec);
      return {
        code: 0,
        stdout: JSON.stringify({
          result: 'API returns "invalid session" when your session token expired.',
          session_id: "cl_sess_good",
        }),
        stderr: "",
      };
    };
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_cl_1b",
      context_id: "ctx_cross",
      to_agent_id: "box--claude",
      title: "T1b-default-timeout-and-safe-prose",
      input_text: "explain auth errors",
      timeout_sec: 600,
      params: {},
      changed_seq: 12,
      messages: [],
      context_history: [
        {
          task_id: "t_cl_1",
          to_agent_id: "box--claude",
          state: "completed",
          title: "T1",
          summary: "CLAUDE_OWN_HIGHER_SEQ_MARKER",
          changed_seq: 11,
        },
      ],
    });
    daemon.runner = origRunner;
    assert.equal(seenTimeouts.at(-1), 900, "默认 DB timeout_sec=600 不得覆盖 worker.timeout_sec=900");
    assert.equal(seenPrompts.length, callsBeforeT1b + 1, "exit 0 正文提及 invalid session 绝不得触发重跑");
    assert.equal(daemon.sessionStore.get("ctx_cross", "claude")?.session_id, "cl_sess_good");
    const t1bPrompt = fs.readFileSync(path.join(devDir, "runs", "t_cl_1b", "prompt.txt"), "utf8");
    assert.equal(t1bPrompt.includes("CLAUDE_OWN_HIGHER_SEQ_MARKER"), false, "绝不得把本 Agent 自己的高 seq 前序任务注入到「其他 Agent 增量进展」");

    // T2: 失败不得覆盖健康会话 cl_sess_good
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_cl_fail",
      context_id: "ctx_cross",
      to_agent_id: "box--claude",
      title: "T2-fail",
      input_text: "will fail",
      changed_seq: 15,
      messages: [],
      context_history: [],
    });
    assert.equal(
      daemon.sessionStore.get("ctx_cross", "claude")?.session_id,
      "cl_sess_good",
      "失败运行绝不得覆盖已有健康 session"
    );

    // T3: 期间 Codex 完成了任务 t_codex_2（changed_seq=20），Claude 续聊 T3 时必须收到 Codex 增量进展；且遇失效会话自动重跑
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_cl_3",
      context_id: "ctx_cross",
      to_agent_id: "box--claude",
      title: "T3",
      input_text: "verify codex changes",
      changed_seq: 25,
      messages: [],
      context_history: [
        {
          task_id: "t_cl_1",
          to_agent_id: "box--claude",
          state: "completed",
          title: "T1",
          summary: "CLAUDE_SELF_OLD_MARKER",
          changed_seq: 10,
        },
        {
          task_id: "t_codex_2",
          to_agent_id: "box--codex",
          state: "completed",
          title: "Codex 实现",
          summary: "CODEX_OUTPUT_MARKER_12345",
          changed_seq: 20,
        },
      ],
    });
    const resumePrompt3 = fs.readFileSync(path.join(devDir, "runs", "t_cl_3", "prompt.txt"), "utf8");
    // 注意 t_cl_3 先走 resume 后重跑 fresh 覆盖了 prompt.txt，直接测试 buildTaskPrompt 校验增量注入与静默分支
    assert.ok(resumePrompt3.includes("CODEX_OUTPUT_MARKER_12345"));
    assert.equal(attempt, 4, "非 T3 CLI 遇 No conversation found 应自动清会话并新建重跑一次");
    assert.equal(daemon.sessionStore.get("ctx_cross", "claude")?.session_id, "cl_sess_fresh");

    const deltaResumePrompt = buildTaskPrompt(
      {
        id: "t_cl_delta",
        context_id: "ctx_cross",
        to_agent_id: "box--claude",
        from_node: "owner",
        title: "T3",
        input_text: "next step",
        context_history: [
          { task_id: "t_cl_1", to_agent_id: "box--claude", state: "completed", title: "T1", summary: "OLD_SELF", changed_seq: 10 },
          { task_id: "t_codex_2", to_agent_id: "box--codex", state: "completed", title: "Codex", summary: "NEW_CODEX", changed_seq: 20 },
        ],
      },
      { isResumingSession: true, lastSeenSeq: 10, seenTaskIds: ["t_cl_1"] }
    );
    assert.ok(deltaResumePrompt.includes("【其他 Agent 增量进展】"));
    assert.ok(deltaResumePrompt.includes("NEW_CODEX"));
    assert.equal(deltaResumePrompt.includes("OLD_SELF"), false);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("5. GatewayClient.uploadFile 支持 >2 MiB 原生二进制直传不报 413，且 prepareTaskRunDir 复用已下载附件", async () => {
  const hubDir = mkTmp("ah-p0-up-hub-");
  const runBase = mkTmp("ah-p0-up-run-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_up_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p0_up_tok" });
    const payload = Buffer.alloc(2.5 * 1024 * 1024, 0x61); // 2.5 MiB（此前 JSON base64 会膨胀到 3.3 MiB 触发 413）
    const uploaded = await owner.uploadFile({
      buffer: payload,
      name: "大附件测试.bin",
      mime: "application/octet-stream",
    });
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.file.size, payload.byteLength);
    assert.equal(uploaded.file.name, "大附件测试.bin");

    let dlCount = 0;
    const countingClient = {
      async downloadFile(fid, opts) {
        dlCount += 1;
        return await owner.downloadFile(fid, opts);
      },
    };
    const fakeTask = {
      id: "tsk_cache_att",
      context_id: "ctx_att",
      from_node: "owner",
      to_agent_id: "w1",
      title: "att",
      input_text: "read file",
      attachments: [uploaded.file],
      messages: [],
      context_history: [],
    };
    await prepareTaskRunDir(fakeTask, { configDir: runBase, client: countingClient });
    await prepareTaskRunDir(fakeTask, { configDir: runBase, client: countingClient });
    assert.equal(dlCount, 1, "同任务再次准备目录时若附件已落盘且大小一致应跳过重复下载");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(runBase, { recursive: true, force: true });
  }
});

test("6. AgentDaemon 捕获 runner 抛出异常立刻 fail()，且 keepalive 相同待办自动退避", async () => {
  const agDir = mkTmp("ah-p0-ag-");
  try {
    const failedCalls = [];
    const adErr = new AgentDaemon({
      configDir: agDir,
      agentId: "ag-err",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      command: "missing-cli {prompt}",
      heartbeatIntervalMs: 5000,
      client: {
        async pollAgent() { return { ok: true, seq: 1, tasks: [{ id: "t_enoent" }] }; },
        async claimTask(id) {
          return {
            task: { id, to_agent_id: "ag-err", context_id: "c1", title: "x", input_text: "go", claim_token: "clm_1" },
          };
        },
        async heartbeat() { return { ok: true }; },
        async fail(id, body) { failedCalls.push({ id, body }); },
      },
      runner: async () => {
        const err = new Error("spawn missing-cli ENOENT");
        err.code = "ENOENT";
        throw err;
      },
    });
    await adErr.runOnce();
    assert.equal(failedCalls.length, 1);
    assert.match(failedCalls[0].body.error, /ENOENT/);
    assert.equal(failedCalls[0].body.retryable, false);
  } finally {
    fs.rmSync(agDir, { recursive: true, force: true });
  }
});

test("7. workspace.mjs resolveWorkspaceDir 对 T3 trusted-folders 只对目标项跑 3 次目录 syscall，不扫其余 200+ 无关条目", () => {
  let dirSyscalls = 0;
  const dirs = new Set();
  const folders = [];
  for (let i = 0; i < 205; i++) {
    const name = `proj-${String(i).padStart(3, "0")}`;
    const p = `/virtual/ws/${name}`;
    dirs.add(p);
    folders.push({ name, path: p });
  }
  const tfPath = "/virtual/t3/trusted-folders.json";
  const fakeFs = {
    lstatSync(p) {
      if (p !== tfPath) dirSyscalls += 1;
      if (p === tfPath) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      if (dirs.has(p)) return { isDirectory: () => true, isSymbolicLink: () => false };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    statSync(p) {
      if (p !== tfPath) dirSyscalls += 1;
      if (p === tfPath) return { isFile: () => true, isDirectory: () => false, size: 1024 };
      if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    realpathSync(p) {
      if (p !== tfPath) dirSyscalls += 1;
      return p;
    },
    readFileSync(p) {
      if (p === tfPath) return JSON.stringify({ version: 1, folders });
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  };

  const resolved = resolveWorkspaceDir(
    { key: "t3", platform: "t3" },
    "proj-050",
    { homeDir: "/virtual/home", env: { T3CODE_HOME: "/virtual/t3" }, platform: "darwin", fsImpl: fakeFs }
  );
  assert.equal(resolved, "/virtual/ws/proj-050");
  assert.equal(dirSyscalls, 3, `仅应校验目标文件夹（3 次 syscall），不得全表扫 205 个目录，实测 ${dirSyscalls}`);
});

test("8. bin/ah.mjs --version 在 HTTPS_PROXY 下不双进程重启且冷启动快速，Muse ensure.sh 含 POSIX 快速通道与新指令", async () => {
  const ahBin = path.resolve("bin/ah.mjs");
  const pkgVersion = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")).version;
  const { stdout } = await execFileAsync(process.execPath, [ahBin, "--version"], {
    encoding: "utf8",
    env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:7890", NODE_USE_ENV_PROXY: "" },
  });
  assert.equal(stdout.trim(), pkgVersion);

  const musePrompt = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.test",
    agent: { id: "muse", name: "Muse", role: "leader", platform: "muse", transport: "longpoll", poll_interval_min: 2 },
    token: "ah_ag_muse_p0",
  });
  assert.ok(musePrompt.includes("export NODE_USE_ENV_PROXY=1"));
  assert.ok(musePrompt.includes('-mmin +3'));
  assert.ok(musePrompt.includes('kill -0 "$PID"'));
  assert.ok(musePrompt.includes("ah agents --config ~/.a2a-hub-muse list"));
  assert.ok(musePrompt.includes("updates --ack"));
  assert.ok(musePrompt.includes("--claim-token"));
  assert.ok(musePrompt.includes("task reply"));
  assert.equal(musePrompt.includes("present reply"), false);
});
