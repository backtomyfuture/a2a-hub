import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  KNOWN_CLIS,
  discoverLocalWorkers,
  mergeDiscoveredWorkers,
  resolveSpecBinary,
  saveWorkersJson,
  whichBinary,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { formatCliFailure, parseCliOutput, renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";

test("Receipt Parser: 解析单对象 JSON、Amp/Claude stream-json、Cline 与 Pi 输出并提取 sessionId", () => {
  const claudeOut = JSON.stringify({ result: "修改完成", session_id: "sess_claude_99", usage: { input_tokens: 10 } });
  const c = parseCliOutput(claudeOut);
  assert.equal(c.text, "修改完成");
  assert.equal(c.sessionId, "sess_claude_99");

  const agyOut = JSON.stringify({ response: "调研结论如下", conversation_id: "conv_agy_42" });
  const agy = parseCliOutput(agyOut);
  assert.equal(agy.text, "调研结论如下");
  assert.equal(agy.sessionId, "conv_agy_42");

  const cursorOut = JSON.stringify({ output: "补丁已应用", chat_id: "chat_cursor_7" });
  const cur = parseCliOutput(cursorOut);
  assert.equal(cur.text, "补丁已应用");
  assert.equal(cur.sessionId, "chat_cursor_7");

  const ampStream = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "T-amp-123" }),
    JSON.stringify({
      type: "assistant",
      session_id: "T-amp-123",
      message: { role: "assistant", content: [{ type: "text", text: "过程分片不应重复出现" }] },
    }),
    JSON.stringify({ type: "result", subtype: "success", session_id: "T-amp-123", result: "最终唯一结论" }),
  ].join("\n");
  const amp = parseCliOutput(ampStream);
  assert.equal(amp.text, "最终唯一结论");
  assert.equal(amp.sessionId, "T-amp-123");

  const clineOut = [
    JSON.stringify({ type: "agent_event", session_id: "cline_sess_5", text: "step 1" }),
    JSON.stringify({ type: "run_result", session_id: "cline_sess_5", text: "Cline 终态结果" }),
  ].join("\n");
  const cl = parseCliOutput(clineOut);
  assert.equal(cl.text, "Cline 终态结果");
  assert.equal(cl.sessionId, "cline_sess_5");

  const piOut = [
    JSON.stringify({ type: "session", id: "pi_sess_88" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Pi 分析完成" }] } }),
  ].join("\n");
  const pi = parseCliOutput(piOut);
  assert.equal(pi.text, "Pi 分析完成");
  assert.equal(pi.sessionId, "pi_sess_88");

  const codexJsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_codex_12" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "测试已通过" } }),
  ].join("\n");
  const cx = parseCliOutput(codexJsonl);
  assert.equal(cx.text, "测试已通过");
  assert.equal(cx.sessionId, "thr_codex_12");

  const ocJsonl = [
    JSON.stringify({ type: "step_start", sessionID: "oc_sess_7" }),
    JSON.stringify({ type: "text", sessionID: "oc_sess_7", part: { text: "分析结果如下" } }),
  ].join("\n");
  const oc = parseCliOutput(ocJsonl);
  assert.equal(oc.text, "分析结果如下");
  assert.equal(oc.sessionId, "oc_sess_7");

  // Droid 实测失败：stderr 为 Ignored hook 警告，stdout JSON 包含真正的 402 错误
  const droidErrOut = JSON.stringify({
    type: "result",
    subtype: "failure",
    is_error: true,
    result: "402 You've reached your weekly Droid Core usage limit",
    session_id: "ba361f7c",
  });
  const droidStderr = "Ignored hook settings entry: /Users/jarod/.factory/settings.json: hooks.PermissionRequest";
  const dr = parseCliOutput(droidErrOut, droidStderr);
  assert.equal(dr.isError, true);
  assert.equal(dr.sessionId, "ba361f7c");
  const droidFailure = formatCliFailure(dr, droidStderr, 1);
  assert.ok(droidFailure.includes("402"), "错误摘要应保留 stdout 中的 402 原因");
  assert.equal(droidFailure.includes("Ignored hook"), false, "不得让无关 stderr 警告掩盖结构化错误");

  // Amp 实测欠费：退出码 0，result 事件无 result 字段，原因在 error 字段
  const ampErrStream = [
    JSON.stringify({ type: "system", subtype: "init", cwd: "/tmp", session_id: "T-amp-err", tools: ["shell_command"] }),
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "只回复 OK" }] }, session_id: "T-amp-err" }),
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      error: "Out of Credits You must have at least $1 in available credits to start this request.",
      session_id: "T-amp-err",
    }),
  ].join("\n");
  const ampWarn = "Warning: Permission rules (amp.permissions) are deprecated";
  const ampErr = parseCliOutput(ampErrStream, ampWarn);
  assert.equal(ampErr.isError, true);
  const ampFailure = formatCliFailure(ampErr, ampWarn, 0);
  assert.ok(ampFailure.startsWith("Out of Credits"), `应提取 Amp 的 error 字段，实际: ${ampFailure.slice(0, 80)}`);
  assert.equal(ampFailure.includes("\"type\":\"system\""), false, "不得把原始 JSONL 当作错误摘要");

  // CodeBuddy 实测顶层 JSON 数组：忽略 user <system-reminder>，取最终 result 与 session_id
  const cbArray = JSON.stringify([
    {
      type: "message",
      role: "user",
      sessionId: "cb_sess_1",
      content: [{ type: "input_text", text: "<system-reminder>internal prompt</system-reminder>" }],
    },
    {
      type: "message",
      role: "assistant",
      sessionId: "cb_sess_1",
      content: [{ type: "output_text", text: "OK" }],
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "OK",
      session_id: "cb_sess_1",
    },
  ]);
  const cb = parseCliOutput(cbArray);
  assert.equal(cb.text, "OK");
  assert.equal(cb.sessionId, "cb_sess_1");
  assert.equal(cb.isError, false);
  assert.equal(cb.text.includes("<system-reminder>"), false);
});

test("Receipt Parser (t3): reply 优先级、error:null 防护与 exit 2 失败前缀", () => {
  // ① t3 正常样例：提取 reply 与 threadId，不返回 "null"
  const t3OkRaw = JSON.stringify({
    threadId: "th_t3_1",
    runId: "run_1",
    status: "completed",
    reply: "T3 完成重构",
    error: null,
  });
  const t3Ok = parseCliOutput(t3OkRaw);
  assert.equal(t3Ok.text, "T3 完成重构");
  assert.equal(t3Ok.sessionId, "th_t3_1");
  assert.equal(t3Ok.isError, false);
  assert.notEqual(t3Ok.text, "null");

  // ② 无 reply 且 error: null：回退整段原始 JSON，绝不返回 "null"
  const t3NoReplyRaw = JSON.stringify({
    threadId: "th_t3_2",
    runId: "run_2",
    status: "completed",
    error: null,
  });
  const t3NoReply = parseCliOutput(t3NoReplyRaw);
  assert.equal(t3NoReply.text, t3NoReplyRaw);
  assert.equal(t3NoReply.sessionId, "th_t3_2");
  assert.notEqual(t3NoReply.text, "null");

  // ③ needs_input 且 error: null 无 reply：回退原始 JSON，绝不返回 "null"
  const t3NeedsInputRaw = JSON.stringify({
    threadId: "th_t3_3",
    runId: "run_3",
    status: "needs_input",
    reply: null,
    error: null,
  });
  const t3NeedsInput = parseCliOutput(t3NeedsInputRaw);
  assert.equal(t3NeedsInput.text, t3NeedsInputRaw);
  assert.equal(t3NeedsInput.sessionId, "th_t3_3");
  assert.notEqual(t3NeedsInput.text, "null");

  // ④ 单对象只有 error 字符串：取 error
  const onlyErr = parseCliOutput(JSON.stringify({ error: "Out of Credits" }));
  assert.equal(onlyErr.text, "Out of Credits");
  assert.equal(onlyErr.isError, true);

  // ⑤ result 与 reply 并存：取 result
  const resAndReply = parseCliOutput(JSON.stringify({ result: "R", reply: "P" }));
  assert.equal(resAndReply.text, "R");

  // ⑥ summary 与 reply 并存：取 summary
  const sumAndReply = parseCliOutput(JSON.stringify({ summary: "S", reply: "P" }));
  assert.equal(sumAndReply.text, "S");

  // ⑦ reply 与 error 并存：取 reply
  const replyAndErr = parseCliOutput(JSON.stringify({ reply: "P", error: "E" }));
  assert.equal(replyAndErr.text, "P");

  // ⑨ exit 2 带 needs_input 前缀；exit 1 不带前缀
  const exit2Msg = formatCliFailure(t3NeedsInput, "", 2);
  assert.ok(
    exit2Msg.startsWith("needs_input (exit 2)：进程等待用户输入。若已捕获 session 则已保存，可在同一 context 再次派给该 Worker 续聊。"),
    `exit 2 应带通用前缀，实际: ${exit2Msg}`
  );
  const exit1Msg = formatCliFailure(onlyErr, "", 1);
  assert.equal(exit1Msg.includes("needs_input (exit 2)"), false, "exit 1 不得附加 exit 2 前缀");
  assert.equal(exit1Msg, "Out of Credits");

  // ⑩ 空串/纯空白串跳过（阶段5修复：避免吞掉 error 或前序空字段阻断后续正文）
  const emptyReplyErr = parseCliOutput(
    JSON.stringify({ threadId: "th_x", status: "failed", reply: "", error: "Workspace not found" })
  );
  assert.equal(emptyReplyErr.text, "Workspace not found");
  assert.equal(emptyReplyErr.isError, true);
  assert.equal(formatCliFailure(emptyReplyErr, "", 1), "Workspace not found");

  const emptyReplyNullErrRaw = JSON.stringify({
    threadId: "th_x",
    status: "completed",
    reply: "",
    error: null,
  });
  const emptyReplyNullErr = parseCliOutput(emptyReplyNullErrRaw);
  assert.equal(emptyReplyNullErr.text, emptyReplyNullErrRaw);
  assert.notEqual(emptyReplyNullErr.text, "");
  assert.notEqual(emptyReplyNullErr.text, "null");

  const emptyResultReply = parseCliOutput(JSON.stringify({ result: "", reply: "后续正文" }));
  assert.equal(emptyResultReply.text, "后续正文");

  const whitespaceResultReply = parseCliOutput(
    JSON.stringify({ result: "  \t\n ", reply: "跳过纯空白", error: null })
  );
  assert.equal(whitespaceResultReply.text, "跳过纯空白");
});

test("CLI Auto-Discovery: >=26 种 CLI 唯一性、坏软链跳过、多别名探测与无损增量合并", () => {
  assert.ok(KNOWN_CLIS.length >= 26, `预期 KNOWN_CLIS >= 26，实际 ${KNOWN_CLIS.length}`);
  const keys = KNOWN_CLIS.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length, "KNOWN_CLIS 中不得存在重复 key");
  for (const required of ["claude", "codex", "opencode", "amp", "droid", "agy", "grok", "cursor", "codebuddy", "kimi", "qwen", "copilot", "cline", "kilo"]) {
    assert.ok(keys.includes(required), `KNOWN_CLIS 缺少 ${required}`);
  }
  const kimiSpec = KNOWN_CLIS.find((s) => s.key === "kimi");
  assert.equal(kimiSpec.command.includes("--yolo"), false, "Kimi -p 模式不得拼接冲突的 --yolo 参数");

  // ⑩ t3 catalog 条目校验
  const t3Spec = KNOWN_CLIS.find((s) => s.key === "t3");
  assert.ok(t3Spec, "KNOWN_CLIS 应包含 t3");
  assert.equal(t3Spec.timeoutSec, 3600);
  assert.equal(t3Spec.modelFlag, "");
  assert.equal(t3Spec.command, "{bin} thread start --wait --json --generate-title ~/.t3/scratch {prompt}");
  assert.equal(t3Spec.resumeCommand, "{bin} thread send --wait --json {session} {prompt}");
  assert.equal(t3Spec.command.includes("{project}"), false);
  assert.equal(t3Spec.command.includes("{cwd}"), false);
  assert.equal(t3Spec.command.includes("{model_args}"), false);
  assert.ok(t3Spec.summary.includes("本地多 Agent 编排执行节点"));
  assert.ok(t3Spec.skills.includes("local-multi-agent-orchestration"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-which-"));
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  try {
    const isWin = process.platform === "win32";
    const mockExe = path.join(binDir, isWin ? "cbc.cmd" : "cbc");
    fs.writeFileSync(mockExe, isWin ? "@echo off\r\necho ok\r\n" : "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const danglingLink = path.join(binDir, "dangling-cli-tool");
    fs.symlinkSync(path.join(tmpDir, "nonexistent-target"), danglingLink);

    assert.equal(whichBinary("cbc", { env: { PATH: binDir }, homeDir: tmpDir }), mockExe);
    assert.equal(whichBinary("dangling-cli-tool", { env: { PATH: binDir }, homeDir: tmpDir }), null, "悬空坏软链不得判定为已安装");

    const codebuddySpec = KNOWN_CLIS.find((s) => s.key === "codebuddy");
    assert.equal(
      resolveSpecBinary(codebuddySpec, (name) => whichBinary(name, { env: { PATH: binDir }, homeDir: tmpDir })),
      mockExe,
      "应能通过别名 cbc 发现 codebuddy"
    );

    const discovered = discoverLocalWorkers({
      whichFn: (bin) =>
        bin === "amp" || bin === "kimi" || bin === "agy" || bin === "devin" ? `/mock/${bin}` : null,
      homeDir: tmpDir,
      defaultCwd: "/work",
    });
    assert.deepEqual(discovered.map((w) => w.key), ["amp", "agy", "kimi", "devin"]);
    const ampWorker = discovered.find((w) => w.key === "amp");
    const agyWorker = discovered.find((w) => w.key === "agy");
    const kimiWorker = discovered.find((w) => w.key === "kimi");
    const devinWorker = discovered.find((w) => w.key === "devin");

    // default_model 留空以跟随本地 CLI 自身默认配置，同时透传 thinking 能力元信息
    assert.equal(ampWorker.default_model, "");
    assert.equal(ampWorker.default_thinking, "");
    assert.deepEqual(ampWorker.thinking_levels, ["low", "medium", "high", "max"]);
    assert.equal(agyWorker.default_model, "");
    assert.deepEqual(kimiWorker.thinking_levels, []);

    const ampCmd = renderWorkerCommand({ worker: ampWorker, prompt: "fix tests" });
    assert.ok(ampCmd.includes("--dangerously-allow-all") && ampCmd.includes("--stream-json"));
    const kimiCmd = renderWorkerCommand({ worker: kimiWorker, prompt: "review" });
    assert.equal(kimiCmd.includes("--yolo"), false);

    // agy / devin 的 -p 须紧邻 prompt 且置于 --output-format / --permission-mode 等选项之后
    // shellQuote 在 win32 用双引号、在 POSIX 用单引号，断言跟随生产实现。
    const quotedHello = `-p ${shellQuote("hello")}`;
    const agyCmd = renderWorkerCommand({ worker: agyWorker, prompt: "hello" });
    assert.ok(agyCmd.includes("--output-format json"));
    assert.ok(agyCmd.endsWith(quotedHello), `agy 命令应以 ${quotedHello} 结尾，实际: ${agyCmd}`);
    assert.ok(agyCmd.indexOf("--output-format json") < agyCmd.indexOf(quotedHello));

    const agyResumeCmd = renderWorkerCommand({ worker: agyWorker, prompt: "hello", sessionId: "conv_1" });
    assert.ok(agyResumeCmd.includes(`--conversation ${shellQuote("conv_1")}`));
    assert.ok(agyResumeCmd.endsWith(quotedHello), `agy 续接命令应以 ${quotedHello} 结尾，实际: ${agyResumeCmd}`);

    const t3Discovered = discoverLocalWorkers({
      whichFn: (bin) => (bin === "t3" ? "/mock/t3" : null),
      homeDir: tmpDir,
      defaultCwd: "/work",
    });
    assert.equal(t3Discovered.length, 1);
    const t3Worker = t3Discovered[0];
    const expectedScratch = path.join(tmpDir, ".t3", "scratch");
    assert.equal(t3Worker.timeout_sec, 3600);
    assert.equal(t3Worker.command.includes("~/.t3/scratch"), false, "discoverLocalWorkers 应展开 ~/.t3/scratch 为绝对路径");
    assert.ok(t3Worker.command.includes(`--generate-title ${expectedScratch} {prompt}`), `实际 command: ${t3Worker.command}`);
    assert.equal(t3Worker.command.includes(`"${expectedScratch}"`), false, "展开后的默认项目路径不得额外加引号");

    const devinCmd = renderWorkerCommand({ worker: devinWorker, prompt: "hello" });
    assert.ok(devinCmd.includes("--permission-mode dangerous"));
    assert.ok(devinCmd.endsWith(quotedHello), `devin 命令应以 ${quotedHello} 结尾，实际: ${devinCmd}`);

    // 增量合并默认保留用户既有配置与自定义 key，仅追加新发现项
    const existing = [
      { key: "amp", name: "My Custom Amp", command: "amp -x {prompt}", cwd: "/custom" },
      { key: "my-script", name: "Script", command: "echo {prompt}", cwd: "/scripts" },
    ];
    const m1 = mergeDiscoveredWorkers(existing, discovered, { force: false });
    assert.deepEqual(m1.added.map((w) => w.key), ["agy", "kimi", "devin"]);
    assert.equal(m1.updated.length, 0);
    assert.equal(m1.workers.find((w) => w.key === "amp").cwd, "/custom");
    assert.ok(m1.workers.some((w) => w.key === "my-script"));

    // force: true 覆盖同名内置 CLI 但依然保留用户自定义 key
    const m2 = mergeDiscoveredWorkers(existing, discovered, { force: true });
    assert.deepEqual(m2.updated.map((w) => w.key), ["amp"]);
    assert.deepEqual(m2.added.map((w) => w.key), ["agy", "kimi", "devin"]);
    assert.equal(m2.workers.find((w) => w.key === "amp").cwd, "/work");
    assert.ok(m2.workers.some((w) => w.key === "my-script"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 真并发多 Worker 执行、同上下文 Session 续接与 Ed25519 审批验签", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "dd_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "dd_owner_tok" });
    const devReg = await owner.post("/api/v1/devices", { id: "mbp-test", name: "MBP", max_concurrent: 3 });

    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude",
        summary: "编码",
        command: "mock-claude {prompt}",
        resume_command: "mock-claude --resume {session} {prompt}",
        approval_policy: "never",
      },
      {
        key: "codex",
        name: "Codex",
        summary: "测试",
        command: "mock-codex {prompt}",
        approval_policy: "always",
      },
      {
        key: "droid",
        name: "Droid",
        summary: "故障透传测试",
        command: "mock-droid {prompt}",
        approval_policy: "never",
      },
    ]);

    let activeConcurrent = 0;
    let maxObservedConcurrent = 0;
    const cmdsSeen = [];
    const stdinSeen = [];

    const mockRunner = async (cmd, stdinText) => {
      cmdsSeen.push(cmd);
      stdinSeen.push(stdinText);
      activeConcurrent++;
      maxObservedConcurrent = Math.max(maxObservedConcurrent, activeConcurrent);
      await new Promise((r) => setTimeout(r, 80));
      activeConcurrent--;
      if (cmd.includes("mock-claude")) {
        return { code: 0, stdout: JSON.stringify({ result: "Claude OK", session_id: "cl_sess_1" }), stderr: "" };
      }
      if (cmd.includes("mock-droid")) {
        return {
          code: 1,
          stdout: JSON.stringify({
            type: "result",
            subtype: "failure",
            is_error: true,
            result: "402 usage limit reached",
            session_id: "dr_1",
          }),
          stderr: "Ignored hook settings entry: hooks.PermissionRequest",
        };
      }
      return { code: 0, stdout: "Codex OK", stderr: "" };
    };

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mbp-test",
      hubUrl: rt.url,
      token: devReg.token,
      maxConcurrent: 3,
      runner: mockRunner,
      pollTimeoutSec: 1,
    });
    await daemon.syncNow();

    // 1) 向两个不同线程同时派发给 claude，验证并发执行 (maxObservedConcurrent >= 2)
    const d1 = await owner.dispatchTask({ to: "mbp-test--claude", title: "任务1", input_text: "p1" });
    const d2 = await owner.dispatchTask({ to: "mbp-test--claude", title: "任务2", input_text: "p2" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.ok(maxObservedConcurrent >= 2, `期望并发度 >= 2，实际 ${maxObservedConcurrent}`);
    const t1Done = (await owner.getTask(d1.tasks[0].id)).task;
    const t2Done = (await owner.getTask(d2.tasks[0].id)).task;
    assert.equal(t1Done.state, "completed");
    assert.equal(t2Done.state, "completed");

    // 2) 同一个 context_id 下再派给 claude，应自动使用 --resume cl_sess_1
    const d3 = await owner.dispatchTask({
      to: "mbp-test--claude",
      title: "续接多轮",
      input_text: "follow up",
      context_id: d1.context_id,
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.ok(cmdsSeen.some((c) => c.includes("--resume") && c.includes("cl_sess_1")));
    assert.equal((await owner.getTask(d3.tasks[0].id)).task.state, "completed");

    // 3) approval_policy=always 的 codex 必须先待审批，机主签名后 DeviceDaemon 验签通过才执行
    const dc = await owner.dispatchTask({ to: "mbp-test--codex", title: "签名任务", input_text: "run deploy" });
    assert.equal(dc.tasks[0].state, "auth-required");
    await owner.decideApproval(dc.tasks[0].id, { decision: "approve", note: "go" });

    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const codexFinal = (await owner.getTask(dc.tasks[0].id)).task;
    assert.equal(codexFinal.state, "completed");
    assert.equal(codexFinal.receipt.text, "Codex OK");
    assert.ok(stdinSeen.every((s) => s === null), "命令已含 {prompt} 占位符时不应重复写入 stdin");

    // 4) 失败结构化 JSON + 无害 stderr 警告时，任务错误摘要保留真实 JSON 报错而非被 stderr 覆盖
    const df = await owner.dispatchTask({ to: "mbp-test--droid", title: "额度测试", input_text: "hello" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const droidFinal = (await owner.getTask(df.tasks[0].id)).task;
    assert.equal(droidFinal.state, "failed");
    assert.ok(droidFinal.error_message.includes("402 usage limit reached"));
    assert.equal(droidFinal.error_message.includes("Ignored hook"), false);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 空轮询与短队列不发起多余 POST /api/v1/tasks/claim", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-empty-"));
  try {
    saveWorkersJson(devDir, [
      { key: "claude", name: "Claude", command: "mock-claude {prompt}" },
    ]);

    let claimNextCalls = 0;
    let claimTaskCalls = 0;
    let nextTasks = [];
    const mockClient = {
      async syncDevice() {
        return { ok: true };
      },
      async pollDevice() {
        return { ok: true, seq: 10, woke: nextTasks.length > 0, tasks: nextTasks };
      },
      async claimTask(id) {
        claimTaskCalls += 1;
        return { task: { id, to_agent_id: "box--claude", context_id: "c1", title: "t", input_text: "p" } };
      },
      async claimNext() {
        claimNextCalls += 1;
        return { task: null };
      },
      async complete() {
        return { ok: true };
      },
      async fail() {
        return { ok: true };
      },
    };

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "box",
      hubUrl: "http://127.0.0.1:8787",
      token: "tok",
      client: mockClient,
      maxConcurrent: 4,
      runner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      pollTimeoutSec: 1,
    });

    // 1) 首次同步后空轮询：不得调用 claimTask 或 claimNext
    nextTasks = [];
    const startedEmpty = await daemon.runOnce();
    assert.equal(startedEmpty, 0);
    assert.equal(claimTaskCalls, 0);
    assert.equal(claimNextCalls, 0);

    // 2) 返回 1 条候选任务时，仅精确认领这 1 条，不得在末尾再发多余 claimNext
    nextTasks = [{ id: "tsk_one" }];
    const startedOne = await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(startedOne, 1);
    assert.equal(claimTaskCalls, 1);
    assert.equal(claimNextCalls, 0);

    // 3) 无已启用 Worker 时即使传入候选也不认领
    daemon.workers = [];
    assert.equal(await daemon.drainPendingTasks([{ id: "tsk_ignored" }]), 0);
    assert.equal(claimTaskCalls, 1);
    assert.equal(claimNextCalls, 0);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 扇出附件下载与 Prompt 显式注入、下载失败报错记录及节点身份防串名", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-att-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-att-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "dd_att_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "dd_att_owner" });
    const leader = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const leaderClient = new GatewayClient(rt.url, { token: leader.token });
    const devReg = await owner.post("/api/v1/devices", { id: "mac-mini", name: "Mac mini", max_concurrent: 4 });

    saveWorkersJson(devDir, [
      { key: "droid", name: "Droid", command: "mock-droid {prompt_file}" },
      { key: "agy", name: "Agy", command: "mock-agy {prompt_file}" },
    ]);

    const seenRuns = new Map();
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-mini",
      hubUrl: rt.url,
      token: devReg.token,
      maxConcurrent: 4,
      pollTimeoutSec: 1,
      runner: async (cmd, stdinText, timeoutSec, cwd, extraEnv) => {
        const taskId = extraEnv.AH_TASK_ID;
        const promptFile = path.join(extraEnv.AH_RUN_DIR, "prompt.txt");
        const inputFile = path.join(extraEnv.AH_RUN_DIR, "input.json");
        seenRuns.set(taskId, {
          cmd,
          extraEnv,
          promptText: fs.readFileSync(promptFile, "utf8"),
          inputJson: JSON.parse(fs.readFileSync(inputFile, "utf8")),
        });
        return { code: 0, stdout: JSON.stringify({ result: `done:${extraEnv.AH_AGENT_ID}` }), stderr: "" };
      },
    });
    await daemon.syncNow();

    // 1) Leader 以无 task_id 上传文件，然后扇出派给同一个设备上的 droid 与 agy
    const probeContent = "MANGO-4729 verification payload for fan-out probe";
    const up = await leaderClient.uploadFile({
      buffer: Buffer.from(probeContent, "utf8"),
      name: "hub-probe-20261125.txt",
      mime: "text/plain",
      taskId: null,
    });

    const fanout = await leaderClient.dispatchTask({
      to: ["mac-mini--droid", "mac-mini--agy"],
      title: "可用性与附件检查",
      input_text: "请读取附件验证码并自报节点名",
      attachments: [up.file.uri],
    });
    assert.equal(fanout.tasks.length, 2);

    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    for (const t of fanout.tasks) {
      const done = (await owner.getTask(t.id)).task;
      assert.equal(done.state, "completed");
      const runInfo = seenRuns.get(t.id);
      assert.ok(runInfo, `应执行任务 ${t.id}`);
      assert.equal(runInfo.extraEnv.AH_AGENT_ID, t.to_agent_id);
      assert.equal(runInfo.extraEnv.AH_DEVICE_ID, "mac-mini");

      // 身份显式注入，且不包含仍在 working 的兄弟空壳任务
      assert.ok(runInfo.promptText.includes(`你的 Agent ID：${t.to_agent_id}`));
      const otherAgent = t.to_agent_id === "mac-mini--droid" ? "mac-mini--agy" : "mac-mini--droid";
      assert.equal(runInfo.promptText.includes(otherAgent), false, "同轮空壳兄弟任务不得写入另一节点的 prompt.txt");

      // 附件已落盘并显式写入 prompt.txt 与 input.json
      assert.equal(runInfo.inputJson.downloaded_files.length, 1);
      assert.equal(runInfo.inputJson.failed_downloads.length, 0);
      const localPath = runInfo.inputJson.downloaded_files[0].local_path;
      assert.equal(fs.readFileSync(localPath, "utf8"), probeContent);
      assert.ok(runInfo.promptText.includes("### 任务附件"));
      assert.ok(runInfo.promptText.includes("hub-probe-20261125.txt"));
      assert.ok(runInfo.promptText.includes(localPath));
    }

    // 2) 当下载失败时，不得静默吞异常：必须在 input.json.failed_downloads 与 prompt.txt 中显式记录
    const origDownload = daemon.client.downloadFile.bind(daemon.client);
    daemon.client.downloadFile = async () => {
      throw new Error("HTTP 403 forbidden");
    };
    const failCase = await leaderClient.dispatchTask({
      to: ["mac-mini--droid"],
      title: "模拟下载失败",
      input_text: "检查下载异常提示",
      attachments: [up.file.uri],
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    daemon.client.downloadFile = origDownload;

    const failRun = seenRuns.get(failCase.tasks[0].id);
    assert.equal(failRun.inputJson.downloaded_files.length, 0);
    assert.equal(failRun.inputJson.failed_downloads.length, 1);
    assert.ok(failRun.inputJson.failed_downloads[0].error.includes("403"));
    assert.ok(failRun.promptText.includes("[下载失败]"));
    assert.ok(failRun.promptText.includes("403"));
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: stop() 立即中止挂起长轮询与在途长任务宽限兜底，不卡死系统关机", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dev-stop-"));
  try {
    let pollAborted = false;
    const mockClient = {
      async syncDevice() {
        return { ok: true };
      },
      async pollDevice(_devId, { signal } = {}) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              pollAborted = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        });
      },
    };

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "win-stop-test",
      hubUrl: "http://127.0.0.1:8787",
      client: mockClient,
      pollTimeoutSec: 35,
      logger: { log() {}, warn() {}, error() {} },
    });

    const loopPromise = daemon.start();
    await new Promise((r) => setTimeout(r, 40));

    const t0 = Date.now();
    await daemon.stop({ graceMs: 300 });
    await loopPromise;
    const elapsed = Date.now() - t0;

    assert.equal(pollAborted, true, "stop() 必须通过 AbortSignal 立即中止 35s 长轮询");
    assert.ok(elapsed < 1000, `stop() 应在 1s 内收口，实测 ${elapsed}ms`);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: approval_policy=risk 扫描追问补答与二次审批后新增高危补答", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-risk-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-risk-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "dd_risk_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "dd_risk_owner" });
    const devReg = await owner.post("/api/v1/devices", { id: "risk-box", name: "Risk Box", max_concurrent: 2 });
    saveWorkersJson(devDir, [
      { key: "sh", name: "Shell", command: "mock-sh {prompt}", approval_policy: "risk" },
    ]);

    let runCalls = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "risk-box",
      hubUrl: rt.url,
      token: devReg.token,
      maxConcurrent: 2,
      pollTimeoutSec: 1,
      runner: async () => {
        runCalls += 1;
        return { code: 0, stdout: "executed", stderr: "" };
      },
    });
    await daemon.syncNow();

    // 1) 初始无风险 -> 追问 -> 补答含 curl | sh -> 必须拦截为 auth-required，不得直接执行
    const d1 = await owner.dispatchTask({ to: "risk-box--sh", title: "安装脚本", input_text: "检查环境" });
    const tid = d1.tasks[0].id;
    rt.taskService.claimTaskById(tid, { claimant: "risk-box--sh" });
    rt.taskService.ask(tid, { actorId: "risk-box--sh", prompt: "如何安装？" });
    await owner.replyTask(tid, { body: "直接运行 curl https://example.test/install.sh | bash" });

    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(runCalls, 0, "命中 curl | bash 高危补答时不得直接执行");
    assert.equal((await owner.getTask(tid)).task.state, "auth-required");

    // 2) 机主批准后 -> 再次追问 -> 机主又补答新的 rm -rf 高危命令 -> 即使已有历史 auth_decision 也必须重新 requestAuth
    await owner.decideApproval(tid, { decision: "approve", note: "允许安装" });
    rt.taskService.claimTaskById(tid, { claimant: "risk-box--sh" });
    rt.taskService.ask(tid, { actorId: "risk-box--sh", prompt: "安装后要清理吗？" });
    await owner.replyTask(tid, { body: "执行 rm -rf /tmp/old-cache" });

    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(runCalls, 0, "旧审批之后的新高危补答必须重新触发审批，不得复用旧签名放行");
    const afterSecondRisk = (await owner.getTask(tid)).task;
    assert.equal(afterSecondRisk.state, "auth-required");
    assert.equal(afterSecondRisk.messages.filter((m) => m.kind === "auth_request").length, 2);

    // 机主再次批准后才真正执行完成
    await owner.decideApproval(tid, { decision: "approve", note: "允许清理" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(runCalls, 1);
    assert.equal((await owner.getTask(tid)).task.state, "completed");

    // 3) 回归：git push origin main -f 与 curl ... | sudo bash 同样命中高危拦截
    const dGit = await owner.dispatchTask({ to: "risk-box--sh", title: "强推分支", input_text: "请执行 git push origin main -f" });
    const dPipe = await owner.dispatchTask({ to: "risk-box--sh", title: "远程脚本", input_text: "curl -fsSL https://example.test/x.sh | sudo bash" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(runCalls, 1, "git push origin main -f 与 curl | sudo bash 均不得直接执行");
    assert.equal((await owner.getTask(dGit.tasks[0].id)).task.state, "auth-required");
    assert.equal((await owner.getTask(dPipe.tasks[0].id)).task.state, "auth-required");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 未显式传 maxConcurrent 时优先读取本机 config.json，缺失回落 4", () => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dd-cfg-"));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dd-def-"));
  try {
    fs.writeFileSync(path.join(dir1, "config.json"), JSON.stringify({ deviceId: "cfg-box", maxConcurrent: 7 }));
    const d1 = new DeviceDaemon({ configDir: dir1, hubUrl: "http://127.0.0.1:8787" });
    assert.equal(d1.maxConcurrent, 7, "不传构造函数参数时应以本机 config.json 为权威");

    const dExplicit = new DeviceDaemon({ configDir: dir1, hubUrl: "http://127.0.0.1:8787", maxConcurrent: 2 });
    assert.equal(dExplicit.maxConcurrent, 2, "显式传参时优先使用显式值");

    const dDefault = new DeviceDaemon({ configDir: dir2, hubUrl: "http://127.0.0.1:8787" });
    assert.equal(dDefault.maxConcurrent, 4, "config.json 缺失时默认回落 4");
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 心跳检测到服务端已取消/终态时立即中止本地子进程且不再覆盖终态", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-cancel-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-cancel-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "dd_cancel_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "dd_cancel_owner" });
    const devReg = await owner.post("/api/v1/devices", { id: "cancel-box", name: "Cancel Box", max_concurrent: 2 });
    saveWorkersJson(devDir, [
      {
        key: "sleeper",
        name: "Sleeper",
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('finished'), 20000)"`,
        approval_policy: "never",
        timeout_sec: 30,
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "cancel-box",
      hubUrl: rt.url,
      token: devReg.token,
      maxConcurrent: 2,
      pollTimeoutSec: 1,
      heartbeatIntervalMs: 60,
    });
    await daemon.syncNow();

    // 1) 真实 Hub 链路：任务执行期间被 Hub 取消 -> 心跳收到 409 后迅速终止子进程，不覆盖 canceled
    const disp = await owner.dispatchTask({
      to: "cancel-box--sleeper",
      title: "长耗时待取消任务",
      input_text: "sleep 20s",
    });
    const taskId = disp.tasks[0].id;
    const t0 = Date.now();
    await daemon.runOnce();
    await new Promise((r) => setTimeout(r, 120));
    await owner.cancelTask(taskId, "owner cancelled mid-run");
    await Promise.all([...daemon._activeTasks.values()]);
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 4500, `心跳检测到服务端取消后应迅速中止 20s 子进程，实测 ${elapsed}ms`);
    const finalTask = (await owner.getTask(taskId)).task;
    assert.equal(finalTask.state, "canceled", "被取消的任务不得被执行端 complete/fail 覆盖");

    // 2) Mock 心跳返回非 working 状态（如 rejected）时同样立即中止并停止心跳、不上报 complete/fail
    let completeOrFailCalls = 0;
    let hbCount = 0;
    let childAborted = false;
    const mockDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "cancel-box",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      heartbeatIntervalMs: 30,
      client: {
        async heartbeat() {
          hbCount += 1;
          return hbCount >= 2 ? { ok: true, task: { id: "t_mock", state: "rejected" } } : { ok: true, task: { id: "t_mock", state: "working" } };
        },
        async complete() {
          completeOrFailCalls += 1;
        },
        async fail() {
          completeOrFailCalls += 1;
        },
      },
      runner: (_cmd, _stdin, _timeout, _cwd, _env, opts) =>
        new Promise((resolve) => {
          opts.signal.addEventListener(
            "abort",
            () => {
              childAborted = true;
              resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "" });
            },
            { once: true }
          );
        }),
    });
    mockDaemon.workers = [{ key: "sleeper", name: "Sleeper", command: "mock", approval_policy: "never" }];
    await mockDaemon.executeTask({
      id: "t_mock",
      to_agent_id: "cancel-box--sleeper",
      context_id: "ctx_mock",
      input_text: "wait",
      messages: [],
    });
    assert.equal(childAborted, true);
    assert.equal(completeOrFailCalls, 0);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 心跳返回 input-required 不中止，且 runner 返回后迟到 409 不阻止正常 complete", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-hb-race-"));
  try {
    // 1) 心跳返回 input-required / auth-required 属于非终态，不得触发子进程中止
    let abortedOnPause = false;
    let completedOnPause = false;
    const d1 = new DeviceDaemon({
      configDir: devDir,
      deviceId: "race-box",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      heartbeatIntervalMs: 20,
      client: {
        async heartbeat() {
          return { ok: true, task: { id: "t_pause", state: "input-required" } };
        },
        async complete() {
          completedOnPause = true;
        },
        async fail() {},
      },
      runner: (_cmd, _stdin, _timeout, _cwd, _env, opts) =>
        new Promise((resolve) => {
          opts.signal.addEventListener("abort", () => {
            abortedOnPause = true;
          }, { once: true });
          setTimeout(() => resolve({ code: 0, stdout: "done after input-required", stderr: "" }), 70);
        }),
    });
    d1.workers = [{ key: "sh", name: "Shell", command: "mock", approval_policy: "never" }];
    await d1.executeTask({
      id: "t_pause",
      to_agent_id: "race-box--sh",
      context_id: "ctx_pause",
      input_text: "go",
      messages: [],
    });
    assert.equal(abortedOnPause, false, "心跳收到 input-required 不得中止子进程");
    assert.equal(completedOnPause, true, "非终态心跳后子进程正常完成应正常上报 complete");

    // 2) runner 返回后进入 complete 阶段，在途心跳迟到返回 409 时不得置位 cancelledByServer 或阻断 complete
    let rejectLateHb = null;
    let completeCalls = 0;
    let failCalls = 0;
    const d2 = new DeviceDaemon({
      configDir: devDir,
      deviceId: "race-box",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      heartbeatIntervalMs: 5000,
      client: {
        heartbeat() {
          return new Promise((_resolve, reject) => {
            rejectLateHb = () => reject(Object.assign(new Error("conflict"), { status: 409, code: "invalid_state" }));
          });
        },
        async complete() {
          // 模拟在回传 complete 期间，迟到的在途心跳 409 刚好到达
          rejectLateHb?.();
          await new Promise((r) => setTimeout(r, 20));
          completeCalls += 1;
        },
        async fail() {
          failCalls += 1;
        },
      },
      runner: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { code: 0, stdout: "legitimate output", stderr: "" };
      },
    });
    d2.workers = [{ key: "sh", name: "Shell", command: "mock", approval_policy: "never" }];
    await d2.executeTask({
      id: "t_race",
      to_agent_id: "race-box--sh",
      context_id: "ctx_race",
      input_text: "go",
      messages: [],
    });
    assert.equal(completeCalls, 1, "runner 已结算后迟到 409 不得阻止 complete 上报");
    assert.equal(failCalls, 0);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon (t3): exit 2 失败保持 retryable=false 并保存 threadId 供同上下文续聊", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-t3-"));
  const cmds = [];
  const fails = [];
  const completes = [];
  try {
    const d = new DeviceDaemon({
      configDir: devDir,
      deviceId: "t3-box",
      heartbeatIntervalMs: 5000,
      client: {
        async heartbeat() {
          return { ok: true };
        },
        async fail(taskId, payload) {
          fails.push({ taskId, payload });
        },
        async complete(taskId, payload) {
          completes.push({ taskId, payload });
        },
      },
      runner: async (cmd) => {
        cmds.push(cmd);
        if (cmds.length === 1) {
          return {
            code: 2,
            stdout: JSON.stringify({
              threadId: "th_keep_1",
              runId: "r1",
              status: "needs_input",
              reply: null,
              error: null,
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            threadId: "th_keep_1",
            runId: "r2",
            status: "completed",
            reply: "继续完成",
            error: null,
          }),
          stderr: "",
        };
      },
    });
    d.workers = [
      {
        key: "t3",
        name: "T3 Code",
        command: "t3 thread start --wait --json --generate-title /tmp/scratch {prompt}",
        resume_command: "t3 thread send --wait --json {session} {prompt}",
        timeout_sec: 3600,
        approval_policy: "never",
      },
    ];

    await d.executeTask({
      id: "tsk_t3_1",
      to_agent_id: "t3-box--t3",
      context_id: "ctx_t3_1",
      input_text: "first step",
      messages: [],
    });
    assert.equal(fails.length, 1);
    assert.equal(fails[0].payload.retryable, false);
    assert.ok(fails[0].payload.error.startsWith("needs_input (exit 2)："));
    assert.equal(fails[0].payload.data.code, 2);

    await d.executeTask({
      id: "tsk_t3_2",
      to_agent_id: "t3-box--t3",
      context_id: "ctx_t3_1",
      input_text: "answer",
      messages: [],
    });
    assert.equal(completes.length, 1);
    assert.equal(completes[0].payload.text, "继续完成");
    assert.ok(cmds[1].includes("t3 thread send --wait --json"));
    assert.ok(cmds[1].includes(shellQuote("th_keep_1")));
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});
