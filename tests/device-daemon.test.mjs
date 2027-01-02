import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../src/cli/doctor.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { collectAnswersSinceLastQuestion } from "../src/client/task-runner.mjs";
import { isCodeBuddyEnterpriseBinary, readT3CapabilityCard, resolveWorkerCliSpec } from "../src/core/cli-catalog.mjs";
import { capabilityCardForWorker } from "../src/core/capability-card.mjs";
import {
  KNOWN_CLIS,
  detectConfiguredModels,
  detectDefaultModel,
  detectDefaultThinking,
  discoverLocalWorkers,
  expandCliCommandTemplate,
  findCliSpec,
  getCliConfigPathsForWorker,
  mergeDiscoveredWorkers,
  resolveSpecBinary,
  saveConfigJson,
  saveWorkersJson,
  validateWorkerCommand,
  whichBinary,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { splitCommandLine } from "../src/core/proc.mjs";
import {
  buildNeedsInputPrompt,
  formatCliFailure,
  parseCliOutput,
  parseT3ThreadShowOutput,
  renderWorkerCommand,
  shellQuote,
} from "../src/core/receipt.mjs";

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

test("CLI Auto-Discovery: >=26 种 CLI 唯一性、坏软链跳过、多别名探测与无损增量合并", () => {
  assert.ok(KNOWN_CLIS.length >= 27, `预期 KNOWN_CLIS >= 27，实际 ${KNOWN_CLIS.length}`);
  const keys = KNOWN_CLIS.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length, "KNOWN_CLIS 中不得存在重复 key");
  for (const required of ["claude", "codex", "opencode", "amp", "droid", "agy", "grok", "cursor", "codebuddy", "kimi", "qwen", "copilot", "cline", "kilo"]) {
    assert.ok(keys.includes(required), `KNOWN_CLIS 缺少 ${required}`);
  }
  const kimiSpec = KNOWN_CLIS.find((s) => s.key === "kimi");
  assert.equal(kimiSpec.command.includes("--yolo"), false, "Kimi -p 模式不得拼接冲突的 --yolo 参数");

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
    assert.ok(agyCmd.includes("--output-format stream-json"));
    assert.ok(agyCmd.endsWith(quotedHello), `agy 命令应以 ${quotedHello} 结尾，实际: ${agyCmd}`);
    assert.ok(agyCmd.indexOf("--output-format stream-json") < agyCmd.indexOf(quotedHello));

    const agyResumeCmd = renderWorkerCommand({ worker: agyWorker, prompt: "hello", sessionId: "conv_1" });
    assert.ok(agyResumeCmd.includes(`--conversation ${shellQuote("conv_1")}`));
    assert.ok(agyResumeCmd.endsWith(quotedHello), `agy 续接命令应以 ${quotedHello} 结尾，实际: ${agyResumeCmd}`);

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

test("企业版 CodeBuddy：泛名 cli 必须自证后才扫描，并读取 ~/.cli 默认模型", () => {
  const spec = findCliSpec("cli");
  assert.equal(spec?.acceptBinary, "codebuddy-enterprise");
  assert.equal(spec?.platform, "codebuddy");
  assert.equal(spec?.command, "{bin} -p --output-format json -y {model_args} {thinking_args} {prompt}");
  assert.equal(spec?.resumeCommand, "{bin} -p --output-format json -y -r {session} {model_args} {thinking_args} {prompt}");
  assert.equal(spec?.thinking?.flag, "--effort");
  assert.deepEqual(spec?.thinking?.levels, ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(spec?.modelsCommand, ["--help"]);
  assert.equal(findCliSpec("codebuddy")?.key, "codebuddy");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-cli-ent-"));
  const homeDir = path.join(tmpDir, "home");
  const okBin = path.join(tmpDir, "cli-ok");
  const badBin = path.join(tmpDir, "cli-other");
  try {
    fs.mkdirSync(path.join(homeDir, ".cli"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".cli", "settings.json"), JSON.stringify({ model: "hy4-flash-free" }));
    fs.writeFileSync(okBin, "#!/usr/bin/env node\n// CODEBUDDY enterprise\n", { mode: 0o755 });
    fs.writeFileSync(badBin, "#!/bin/sh\necho other-cli\n", { mode: 0o755 });

    const found = discoverLocalWorkers({
      whichFn: (bin) => (bin === "cli" ? okBin : null),
      homeDir,
      defaultCwd: homeDir,
    });
    assert.deepEqual(found.map((w) => w.key), ["cli"]);
    assert.equal(found[0].platform, "codebuddy");
    assert.equal(found[0].default_model, "");
    assert.equal(found[0].detected_model, "hy4-flash-free");
    // Windows 短路径里的 ~ 会被 quoteCliPathToken 加上引号，不能用 startsWith(okBin)。
    assert.equal(splitCommandLine(found[0].command)[0], okBin);
    assert.ok(found[0].command.includes("-p --output-format json -y"));
    assert.ok(found[0].command.includes("{thinking_args}"));
    assert.ok(found[0].resume_command.includes("-r"));
    assert.equal(found[0].thinking?.flag, "--effort");
    const renderedMin = renderWorkerCommand({ worker: found[0], prompt: "hi", thinkingLevel: "minimal" });
    assert.match(renderedMin, /--effort ['"]minimal['"]/);
    const renderedEmpty = renderWorkerCommand({ worker: found[0], prompt: "hi", thinkingLevel: "" });
    assert.equal(renderedEmpty.includes("--effort"), false);
    const renderedResume = renderWorkerCommand({
      worker: found[0],
      prompt: "hi",
      sessionId: "sess-1",
      thinkingLevel: "xhigh",
    });
    assert.match(renderedResume, /--effort ['"]xhigh['"]/);
    assert.match(renderedResume, /(^|\s)-r(\s|$)/);
    assert.equal(
      validateWorkerCommand(
        { key: "cli", platform: "codebuddy", command: "{bin} -p {prompt}" },
        { whichFn: () => badBin, homeDir, platform: "darwin" }
      ).ok,
      false
    );
    assert.equal(
      validateWorkerCommand(
        { key: "cli", platform: "codebuddy", command: "{bin} -p {prompt}" },
        { whichFn: (name) => (name === "cli" ? okBin : null), homeDir, platform: "darwin" }
      ).ok,
      true
    );

    const card = capabilityCardForWorker(found[0], { homeDir });
    assert.equal(card, null, "企业版目录只来自 --help 探测；探测还没成功时不用单个默认模型冒充完整目录");
    const watched = getCliConfigPathsForWorker(found[0], homeDir);
    assert.equal(watched.length, 1);
    assert.ok(watched[0].endsWith(`${path.sep}.cli${path.sep}settings.json`));

    const missed = discoverLocalWorkers({
      whichFn: (bin) => (bin === "cli" ? badBin : null),
      homeDir,
      defaultCwd: homeDir,
    });
    assert.deepEqual(missed.map((w) => w.key), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("企业版 CodeBuddy：自证认路径分隔符，占位平台名 cli 不认领", () => {
  function fakeFs({ real = "", head = "", isFile = true } = {}) {
    return {
      statSync() {
        return { isFile: () => isFile };
      },
      realpathSync() {
        return real;
      },
      openSync() {
        return 3;
      },
      readSync(_fd, buf) {
        const src = Buffer.from(head);
        src.copy(buf);
        return src.length;
      },
      closeSync() {},
    };
  }

  assert.equal(
    isCodeBuddyEnterpriseBinary("C:\\npm\\cli.cmd", fakeFs({
      real: "C:\\npm\\node_modules\\@genie\\agent-cli\\bin\\cli.cmd",
    })),
    true
  );
  assert.equal(
    isCodeBuddyEnterpriseBinary("/opt/cli", fakeFs({
      real: "/opt/cli",
      head: "%~dp0\\node_modules\\@genie\\agent-cli\\bin\\cli",
    })),
    true
  );
  assert.equal(
    isCodeBuddyEnterpriseBinary("/opt/cli", fakeFs({ real: "/opt/other", head: "echo hi" })),
    false
  );
  assert.equal(
    isCodeBuddyEnterpriseBinary("/dev/fifo", fakeFs({ real: "/dev/fifo", isFile: false })),
    false
  );

  assert.equal(resolveWorkerCliSpec({ key: "custom-sh", platform: "cli" }), null);
  assert.equal(resolveWorkerCliSpec({ key: "cli", platform: "cli" }), null);
  assert.equal(resolveWorkerCliSpec({ platform: "codebuddy", worker_key: "cli" })?.key, "cli");
  assert.equal(resolveWorkerCliSpec({ key: "cli", platform: "codebuddy" })?.key, "cli");
  assert.equal(resolveWorkerCliSpec({ platform: "codebuddy", worker_key: "codebuddy" })?.key, "codebuddy");
  assert.equal(resolveWorkerCliSpec({ key: "claude", platform: "cli" })?.key, "claude");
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
    const devReg = await pairTestDevice(owner, { id: "mbp-test", name: "MBP", max_concurrent: 3 });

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
    // Issue #218：402 usage limit 归类为 quota_exhausted，error_message 展示中文人话，脱敏原文落在 receipt.meta.error_text。
    assert.equal(droidFinal.receipt?.meta?.error_class, "quota_exhausted");
    assert.ok(droidFinal.error_message.includes("额度已用完"));
    assert.ok(String(droidFinal.receipt?.meta?.error_text || "").includes("402 usage limit reached"));
    assert.equal(droidFinal.error_message.includes("Ignored hook"), false);
    assert.equal(String(droidFinal.receipt?.meta?.error_text || "").includes("Ignored hook"), false);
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
    const devReg = await pairTestDevice(owner, { id: "mac-mini", name: "Mac mini", max_concurrent: 4 });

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
    const devReg = await pairTestDevice(owner, { id: "risk-box", name: "Risk Box", max_concurrent: 2 });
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
    const devReg = await pairTestDevice(owner, { id: "cancel-box", name: "Cancel Box", max_concurrent: 2 });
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
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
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
      claim_token: "clm_fixture",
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
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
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
      claim_token: "clm_fixture",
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
        heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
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
      claim_token: "clm_fixture",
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

test("T3 Code Receipt & Failure: parseCliOutput / parseT3ThreadShowOutput / buildNeedsInputPrompt / formatCliFailure 全边界", () => {
  // 1) 成功态：提取 reply 与 threadId，error: null 不误判失败
  const okOut = parseCliOutput(
    JSON.stringify({ status: "completed", reply: "已完成重构并跑通测试", threadId: "thr_t3_1", runId: "r_1", error: null })
  );
  assert.equal(okOut.text, "已完成重构并跑通测试");
  assert.equal(okOut.sessionId, "thr_t3_1");
  assert.equal(okOut.isError, false);
  assert.equal(okOut.needsInput, false);
  assert.equal(okOut.hasExtractedText, true);

  // 2) error: null 且无其他正文候选时，不得兜成 "null"；但 Claude 等 CLI 显式返回 result: "" 时保持空串回归兼容
  const nullErrOnly = parseCliOutput(JSON.stringify({ threadId: "thr_only", error: null }));
  assert.equal(nullErrOnly.isError, false);
  assert.equal(nullErrOnly.hasExtractedText, false);
  assert.notEqual(nullErrOnly.text, "null");

  const claudeEmptyResult = parseCliOutput(
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", session_id: "s_claude_empty" })
  );
  assert.equal(claudeEmptyResult.text, "", "result 为空字符串时不得退回含 session_id 的原始 JSON");
  assert.equal(claudeEmptyResult.sessionId, "s_claude_empty");
  assert.equal(claudeEmptyResult.isError, false);
  assert.equal(claudeEmptyResult.hasExtractedText, false);

  // 空 reply + 非空 error 时仍须取到 error（不得被空串吞掉）
  const emptyReplyWithError = parseCliOutput(
    JSON.stringify({ threadId: "thr_err", status: "failed", reply: "", error: "Workspace not found" })
  );
  assert.equal(emptyReplyWithError.isError, true);
  assert.equal(emptyReplyWithError.text, "Workspace not found");

  // 3) 真实 T3 v0.1.15 等待输入 payload：status === "waiting", reply: null, error: null + stderr 文案
  const realWaitingStdout = JSON.stringify({
    threadId: "thr_real_wait",
    runId: "run_w1",
    status: "waiting",
    reply: null,
    error: null,
  });
  const realWaitingStderr = "Thread thr_real_wait is waiting for an answer. Open it in T3 Code to respond.";
  const realWaiting = parseCliOutput(realWaitingStdout, realWaitingStderr);
  assert.equal(realWaiting.needsInput, true, "真实 T3 status: waiting 必须识别为 needsInput");
  assert.equal(realWaiting.isError, false);
  assert.equal(realWaiting.sessionId, "thr_real_wait");
  assert.equal(realWaiting.hasExtractedText, false);

  // 超长回复进入 buildNeedsInputPrompt 时须保留末尾提问而非只保留开头
  const longQuestion = `${"前置背景。".repeat(300)}\n${"中间日志。".repeat(700)}\n请问最终是否要删除旧表？`;
  const longPrompt = buildNeedsInputPrompt(realWaiting, {
    threadInfo: { threadId: "thr_real_wait", lastAssistantText: longQuestion, pendingRequestCount: 0 },
  });
  assert.ok(longPrompt.length <= 4000, `超长追问应控制在 4000 字内，实际 ${longPrompt.length}`);
  assert.ok(longPrompt.includes("请问最终是否要删除旧表？"), "超长追问必须保留末尾真正的问题");
  assert.ok(longPrompt.includes("thr_real_wait"), "超长追问必须保留底部线程引导");

  // 无 thread show 预览时，prompt 仍须带 threadId 并明确告知回 T3 桌面端或回复文字
  const promptWithoutShow = buildNeedsInputPrompt(realWaiting);
  assert.ok(promptWithoutShow.includes("thr_real_wait"));
  assert.ok(promptWithoutShow.includes("T3 Code 桌面端"));

  // 结合 t3 thread show --json 提取最近 assistant 提问、直达链接与 pendingRequestCount
  const showJson = JSON.stringify({
    thread: {
      threadId: "thr_real_wait",
      title: "重构模块 A",
      link: "https://app.t3.codes/threads/env1/thr_real_wait",
      status: "waiting",
      providerInstanceId: "claudeAgent",
      model: "claude-opus-4-6",
      pendingRequestCount: 1,
    },
    messages: [
      { role: "user", text: "帮我重构" },
      { role: "assistant", text: "请确认是否修改数据库 schema？" },
    ],
  });
  const threadInfo = parseT3ThreadShowOutput(showJson);
  assert.equal(threadInfo.threadId, "thr_real_wait");
  assert.equal(threadInfo.providerInstanceId, "claudeAgent");
  assert.equal(threadInfo.model, "claude-opus-4-6");
  assert.equal(threadInfo.actualModel, "claudeAgent/claude-opus-4-6");
  assert.equal(threadInfo.pendingRequestCount, 1);
  assert.equal(threadInfo.lastAssistantText, "请确认是否修改数据库 schema？");
  const promptWithShow = buildNeedsInputPrompt(realWaiting, { threadInfo });
  assert.ok(promptWithShow.includes("请确认是否修改数据库 schema？"));
  assert.ok(promptWithShow.includes("thr_real_wait"));
  assert.ok(promptWithShow.includes("https://app.t3.codes/threads/env1/thr_real_wait"));
  assert.ok(promptWithShow.includes("待确认/审批请求"));

  // 4) 仅 stderr 提示 waiting（无 stdout JSON）时仍可捕获 threadId 与 needsInput
  const stderrOnlyWait = parseCliOutput("", realWaitingStderr);
  assert.equal(stderrOnlyWait.needsInput, true);
  assert.equal(stderrOnlyWait.sessionId, "thr_real_wait");

  // 5) 兼容未来可能出现的 status: "needs_input" + reply/question
  const compatAsk = parseCliOutput(
    JSON.stringify({ status: "needs_input", reply: "请确认目标分支？", threadId: "thr_compat", error: null })
  );
  assert.equal(compatAsk.needsInput, true);
  assert.equal(compatAsk.hasExtractedText, true);
  const compatPrompt = buildNeedsInputPrompt(compatAsk);
  assert.ok(compatPrompt.includes("请确认目标分支？") && compatPrompt.includes("thr_compat"));

  // 6) 离线、不可达与工作区未登记报错：超长报错正文绝不截断末尾中文行动提示
  const longPrefix = "E".repeat(1200);
  const serverOff = parseCliOutput("", `${longPrefix}\nNo running T3 Code server uses /Users/a/.t3. Start T3 Code, then retry.`);
  const serverOffMsg = formatCliFailure(serverOff, `${longPrefix}\nNo running T3 Code server uses /Users/a/.t3.`, 1);
  assert.ok(serverOffMsg.length <= 1000, `总长度不得超过 1000，实际 ${serverOffMsg.length}`);
  assert.ok(serverOffMsg.includes("t3 up / t3 service install"), "超长报错不得把中文启动提示截掉");

  const unreachableMsg = formatCliFailure(
    parseCliOutput("", "Could not reach the T3 Code server at http://127.0.0.1:3773"),
    "Could not reach the T3 Code server at http://127.0.0.1:3773",
    1
  );
  assert.ok(unreachableMsg.includes("t3 up / t3 service install"));

  const noProjMsg = formatCliFailure(
    parseCliOutput("", "No T3 Code project matches '/Users/alice/.t3/scratch'. Pass a project id or a path inside a project."),
    "No T3 Code project matches '/Users/alice/.t3/scratch'. Pass a project id or a path inside a project.",
    1
  );
  assert.ok(noProjMsg.includes("t3 project add"));

  const noModelErr = "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.";
  const noModelMsg = formatCliFailure(parseCliOutput("", noModelErr), noModelErr, 1);
  assert.ok(noModelMsg.includes("未设置默认模型") && noModelMsg.includes("<provider>/<model>"));

  // 7) cancelled / interrupted 无正文时转友好中文而非裸 JSON
  const cancelledOut = parseCliOutput(
    JSON.stringify({ threadId: "thr_c1", runId: "r_c1", status: "cancelled", reply: null, error: null })
  );
  assert.equal(cancelledOut.isError, true);
  assert.equal(formatCliFailure(cancelledOut, "", 1), "T3 Code 线程已被中断或取消。");

  // 8) 降级 formatCliFailure：仅 code === 2 && needsInput/waiting 才加前缀；普通 exit 2 绝不误报
  const waitingFailMsg = formatCliFailure(realWaiting, realWaitingStderr, 2);
  assert.ok(waitingFailMsg.startsWith("waiting / needs_input (exit 2)（T3 线程 thr_real_wait）"));

  const plainExit2 = parseCliOutput("", "getopt: invalid option -- 'z'");
  assert.equal(plainExit2.needsInput, false);
  assert.equal(plainExit2.hasExtractedText, false);
  const plainExit2Msg = formatCliFailure(plainExit2, "getopt: invalid option -- 'z'", 2);
  assert.equal(plainExit2Msg.includes("needs_input"), false, "普通 exit 2 不得误报 needs_input");
  assert.ok(plainExit2Msg.includes("invalid option"));

  // 纯文本回退的 hasExtractedText 为 false
  const plainText = parseCliOutput("hello world");
  assert.equal(plainText.needsInput, false);
  assert.equal(plainText.hasExtractedText, false);
});

test("T3 Code Discovery & Template Expansion: whichBinary / expandCliCommandTemplate / renderWorkerCommand / discoverLocalWorkers", () => {
  const spec = findCliSpec("t3");
  assert.ok(spec, "KNOWN_CLIS 应包含 t3");
  assert.equal(spec.key, "t3");
  assert.equal(spec.timeoutSec, 3600);
  assert.equal(spec.approvalPolicy, "never");
  assert.ok(spec.command.endsWith(" -"));
  assert.ok(spec.resumeCommand.endsWith(" -"));
  assert.ok(spec.promptHint.includes("切勿"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-t3-which-"));
  try {
    // 1) POSIX: ~/.t3/bin 与 $T3CODE_HOME/bin 发现
    const defaultT3Bin = path.join(tmpDir, ".t3", "bin");
    const customT3Home = path.join(tmpDir, "custom t3 home");
    const customT3Bin = path.join(customT3Home, "bin");
    fs.mkdirSync(defaultT3Bin, { recursive: true });
    fs.mkdirSync(customT3Bin, { recursive: true });

    const isWinHost = process.platform === "win32";
    const defExe = path.join(defaultT3Bin, isWinHost ? "t3.cmd" : "t3");
    const cusExe = path.join(customT3Bin, isWinHost ? "t3.cmd" : "t3");
    fs.writeFileSync(defExe, isWinHost ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(cusExe, isWinHost ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });

    assert.equal(whichBinary("t3", { env: { PATH: "" }, homeDir: tmpDir }), defExe);
    assert.equal(
      whichBinary("t3", { env: { PATH: "", T3CODE_HOME: customT3Home }, homeDir: tmpDir }),
      cusExe,
      "设置 T3CODE_HOME 时应优先发现 $T3CODE_HOME/bin"
    );

    // 2) Windows 虚拟 fs: ~/.t3/bin 与 T3CODE_HOME/bin
    const makeWinFs = (files) => {
      const set = new Set(files.map((f) => f.toLowerCase()));
      return {
        statSync(p) {
          if (set.has(String(p).toLowerCase())) return { isFile: () => true };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        accessSync() {},
      };
    };
    const winFs = makeWinFs(["C:\\Users\\alice\\.t3\\bin\\t3.exe", "D:\\T3 Alt\\bin\\t3.cmd"]);
    assert.equal(
      whichBinary("t3", {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { Path: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        fsImpl: winFs,
      }),
      "C:\\Users\\alice\\.t3\\bin\\t3.exe"
    );
    assert.equal(
      whichBinary("t3", {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { Path: "", PATHEXT: ".COM;.EXE;.BAT;.CMD", T3CODE_HOME: "D:\\T3 Alt" },
        fsImpl: winFs,
      }),
      "D:\\T3 Alt\\bin\\t3.cmd"
    );

    // 3) expandCliCommandTemplate: {bin} 展开（含 $&/$$、含撇号与 win32），以及旧版 ~/.t3/scratch 模板兼容
    assert.equal(
      expandCliCommandTemplate(spec.command, {
        bin: "/usr/local/bin/t3",
        homeDir: "/Users/alice",
        platform: "darwin",
        env: {},
        specKey: "t3",
      }),
      "/usr/local/bin/t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -"
    );
    // $& 与 $$ 不得被 String.replace 误解析
    const dollarCmd = expandCliCommandTemplate(spec.command, {
      bin: "/opt/a$&$$b/t3",
      homeDir: "/Users/alice",
      platform: "darwin",
      env: {},
      specKey: "t3",
    });
    assert.equal(
      dollarCmd,
      "'/opt/a$&$$b/t3' thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -"
    );
    // POSIX 含撇号路径用双引号包裹，保证 sh 与 splitCommandLine 双向一致
    const legacyT3Tpl = "{bin} thread start --wait --json --generate-title ~/.t3/scratch -";
    const apostropheCmd = expandCliCommandTemplate(legacyT3Tpl, {
      bin: "/Users/O'Brien/bin/t3",
      homeDir: "/Users/O'Brien",
      platform: "darwin",
      env: {},
      specKey: "t3",
    });
    assert.equal(
      apostropheCmd,
      '"/Users/O\'Brien/bin/t3" thread start --wait --json --generate-title "/Users/O\'Brien/.t3/scratch" -'
    );
    const splitApo = splitCommandLine(apostropheCmd);
    assert.equal(splitApo[0], "/Users/O'Brien/bin/t3");
    assert.equal(splitApo[6], "/Users/O'Brien/.t3/scratch");

    // expandHome=false 保留可移植模板（用于跨机 preset）
    assert.equal(
      expandCliCommandTemplate(spec.command, {
        bin: "t3",
        homeDir: "/Users/hub-host",
        platform: "darwin",
        env: {},
        specKey: "t3",
        expandHome: false,
      }),
      "t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -"
    );
    assert.equal(
      expandCliCommandTemplate(legacyT3Tpl, {
        bin: "C:\\Program Files\\T3 Code\\t3.exe",
        homeDir: "C:\\Users\\My Name",
        platform: "win32",
        env: {},
        specKey: "t3",
      }),
      '"C:\\Program Files\\T3 Code\\t3.exe" thread start --wait --json --generate-title "C:\\Users\\My Name\\.t3\\scratch" -'
    );
    assert.equal(
      expandCliCommandTemplate(legacyT3Tpl, {
        bin: "C:\\t3\\t3.exe",
        homeDir: "C:\\Users\\alice",
        platform: "win32",
        env: { T3CODE_HOME: "D:\\T3 Data" },
        specKey: "t3",
      }),
      'C:\\t3\\t3.exe thread start --wait --json --generate-title "D:\\T3 Data\\scratch" -'
    );

    // 4) renderWorkerCommand: T3 只认任务原词和能力卡上的 thinking_key，不读缓存、不猜键名、不翻译
    const t3Worker = {
      key: "t3",
      platform: "t3",
      command: "t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -",
      resume_command: "t3 thread send --wait --json {session} -",
      cwd: "/Users/alice/projects/demo",
      model_catalog: [
        { id: "claudeAgent/claude-opus-4-6", thinking_key: "effort", thinking_type: "select", thinking_values: [{ id: "high" }, { id: "off" }] },
        { id: "codex/gpt-5.4", thinking_key: "reasoningEffort", thinking_type: "select", thinking_values: [{ id: "max" }] },
        { id: "antigravity/gemini-4-neon", thinking_key: "thought_level", thinking_type: "select", thinking_values: [{ id: "high" }, { id: "max" }] },
        { id: "antigravity/gemini-pro-orchestrator-neon" },
        { id: "pi/default" },
        { id: "pi/magpie/strata/qwen3.8", thinking_key: "thinking", thinking_type: "select", thinking_values: [{ id: "high" }] },
        { id: "acpRegistry_factory_droid/auto" },
        { id: "acpRegistry_factory_droid/claude-fable-5.2", thinking_key: "reasoning_effort", thinking_type: "select", thinking_values: [{ id: "max" }] },
        { id: "claudeAgent/claude-haiku-4-5", thinking_key: "thinking", thinking_type: "boolean", thinking_values: [{ id: "true", label: "开" }] },
        { id: "grok/grok-4.7", thinking_key: "reasoningEffort", thinking_type: "select", thinking_values: [{ id: "medium" }, { id: "xhigh" }] },
      ],
    };
    const emptyT3Env = { T3CODE_HOME: path.join(tmpDir, "no-such-t3-home") };
    const t3ClaudeCmd = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "claudeAgent/claude-opus-4-6",
      thinkingLevel: "high",
      homeDir: tmpDir,
      env: emptyT3Env,
    });
    assert.ok(t3ClaudeCmd.includes(`--provider ${shellQuote("claudeAgent")} --model ${shellQuote("claude-opus-4-6")}`));
    assert.ok(t3ClaudeCmd.includes(`--option ${shellQuote("effort=high")}`));
    assert.ok(t3ClaudeCmd.includes(shellQuote("/Users/alice/projects/demo")));

    const t3CodexMaxCmd = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "codex/gpt-5.4",
      thinkingLevel: "max",
      homeDir: tmpDir,
      env: emptyT3Env,
    });
    assert.ok(t3CodexMaxCmd.includes(`--provider ${shellQuote("codex")} --model ${shellQuote("gpt-5.4")}`));
    assert.ok(t3CodexMaxCmd.includes(`--option ${shellQuote("reasoningEffort=max")}`));

    const t3OffCmd = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "claudeAgent/claude-opus-4-6",
      thinkingLevel: "off",
      homeDir: tmpDir,
      env: emptyT3Env,
    });
    assert.ok(t3OffCmd.includes(`--option ${shellQuote("effort=off")}`), "off 是原词，有键名时照传");

    const cacheHome = path.join(tmpDir, "t3-render-ignores-cache");
    fs.mkdirSync(path.join(cacheHome, "caches"), { recursive: true });
    fs.writeFileSync(
      path.join(cacheHome, "caches", "grok.json"),
      JSON.stringify({
        instanceId: "grok",
        enabled: true,
        status: "ready",
        models: [{ slug: "grok-4.7", capabilities: { optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "xhigh" }] }] } }],
      }),
      "utf8"
    );
    assert.throws(
      () => renderWorkerCommand({
        worker: { ...t3Worker, model_catalog: [] },
        prompt: "hi",
        model: "grok/grok-4.7",
        thinkingLevel: "xhigh",
        homeDir: tmpDir,
        env: { T3CODE_HOME: cacheHome },
      }),
      (err) => err && err.code === "thinking_not_supported",
      "执行端不得回头读 T3 缓存猜思考参数名"
    );

    // 命中 ~/.t3/caches/*.json 的 optionDescriptors：按模型实际支持动态拼装，无思考选项的模型不传 --option
    const t3OptHome = path.join(tmpDir, "t3-opt-home");
    fs.mkdirSync(path.join(t3OptHome, "caches"), { recursive: true });
    fs.writeFileSync(
      path.join(t3OptHome, "caches", "antigravity.json"),
      JSON.stringify({
        instanceId: "antigravity",
        enabled: true,
        status: "ready",
        models: [
          {
            slug: "gemini-4-neon",
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  type: "select",
                  options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
                },
              ],
            },
          },
          {
            slug: "gemini-pro-orchestrator-neon",
            capabilities: { optionDescriptors: [] },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3OptHome, "caches", "pi.json"),
      JSON.stringify({
        instanceId: "pi",
        enabled: true,
        status: "ready",
        models: [
          { slug: "default", capabilities: { optionDescriptors: [] } },
          {
            slug: "magpie/strata/qwen3.8",
            capabilities: {
              optionDescriptors: [
                {
                  id: "thinking",
                  type: "select",
                  options: [{ id: "off" }, { id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }],
                },
              ],
            },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3OptHome, "caches", "acpRegistry_factory_droid.json"),
      JSON.stringify({
        instanceId: "acpRegistry_factory_droid",
        enabled: true,
        status: "ready",
        models: [
          {
            slug: "auto",
            capabilities: {
              optionDescriptors: [{ id: "autonomy_level", type: "select", options: [{ id: "auto-high" }] }],
            },
          },
          {
            slug: "claude-fable-5.2",
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoning_effort",
                  type: "select",
                  options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
                },
              ],
            },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3OptHome, "caches", "claudeAgent.json"),
      JSON.stringify({
        instanceId: "claudeAgent",
        enabled: true,
        status: "ready",
        models: [
          {
            slug: "claude-haiku-4-5",
            capabilities: { optionDescriptors: [{ id: "thinking", type: "boolean" }] },
          },
        ],
      }),
      "utf8"
    );
    const t3OptEnv = { T3CODE_HOME: t3OptHome };

    const agyNeonHigh = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "antigravity/gemini-4-neon",
      thinkingLevel: "high",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(agyNeonHigh.includes(`--option ${shellQuote("thought_level=high")}`));

    const agyNeonMax = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "antigravity/gemini-4-neon",
      thinkingLevel: "max",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(agyNeonMax.includes(`--option ${shellQuote("thought_level=max")}`));

    const agyNeonOff = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "antigravity/gemini-4-neon",
      thinkingLevel: "off",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(agyNeonOff.includes(`--option ${shellQuote("thought_level=off")}`));

    assert.throws(
      () => renderWorkerCommand({
        worker: t3Worker,
        prompt: "hi",
        model: "antigravity/gemini-pro-orchestrator-neon",
        thinkingLevel: "high",
      }),
      (err) => err && err.code === "thinking_not_supported"
    );

    assert.throws(
      () => renderWorkerCommand({
        worker: t3Worker,
        prompt: "hi",
        model: "pi/default",
        thinkingLevel: "high",
      }),
      (err) => err && err.code === "thinking_not_supported"
    );

    const piQwenMax = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "pi/magpie/strata/qwen3.8",
      thinkingLevel: "max",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(piQwenMax.includes(`--option ${shellQuote("thinking=max")}`), "不含该原词时也不再降级，原词照传");

    assert.throws(
      () => renderWorkerCommand({
        worker: t3Worker,
        prompt: "hi",
        model: "acpRegistry_factory_droid/auto",
        thinkingLevel: "high",
      }),
      (err) => err && err.code === "thinking_not_supported"
    );

    const droidFableMax = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "acpRegistry_factory_droid/claude-fable-5.2",
      thinkingLevel: "max",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(droidFableMax.includes(`--option ${shellQuote("reasoning_effort=max")}`));

    const haikuBool = renderWorkerCommand({
      worker: t3Worker,
      prompt: "hi",
      model: "claudeAgent/claude-haiku-4-5",
      thinkingLevel: "high",
      homeDir: tmpDir,
      env: t3OptEnv,
    });
    assert.ok(haikuBool.includes(`--option ${shellQuote("thinking=true")}`));

    // 未传模型时无法从能力卡取出 thinking_key，必须失败，不能猜键名
    assert.throws(
      () => renderWorkerCommand({
        worker: t3Worker,
        prompt: "hi",
        model: "",
        thinkingLevel: "high",
        homeDir: tmpDir,
        env: emptyT3Env,
      }),
      (err) => err && err.code === "thinking_not_supported"
    );

    // 裸模型名（缺少 <provider>/）必须抛 400 invalid_model
    assert.throws(
      () => renderWorkerCommand({ worker: t3Worker, prompt: "hi", model: "claude-opus-4-6" }),
      (err) => err && err.code === "invalid_model" && err.status === 400
    );

    // thread send 续接时不得带 --provider/--model/--option
    const t3ResumeCmd = renderWorkerCommand({
      worker: t3Worker,
      prompt: "follow up",
      sessionId: "thr_1",
      model: "claudeAgent/claude-opus-4-6",
      thinkingLevel: "high",
      homeDir: tmpDir,
      env: emptyT3Env,
    });
    assert.equal(t3ResumeCmd.includes("--provider"), false);
    assert.equal(t3ResumeCmd.includes("--model"), false);
    assert.equal(t3ResumeCmd.includes("--option"), false);
    assert.ok(t3ResumeCmd.includes(`thread send --wait --json ${shellQuote("thr_1")} -`));

    // 兼容 PR #120 旧模板（无 {model_args}/{thinking_args}）：自动在 thread start 后注入
    const legacyRendered = renderWorkerCommand({
      worker: {
        key: "t3",
        platform: "t3",
        command: "t3 thread start --wait --json --generate-title ~/.t3/scratch -",
        model_catalog: t3Worker.model_catalog,
      },
      prompt: "check ~/secret",
      model: "grok/grok-4.7",
      thinkingLevel: "medium",
      homeDir: tmpDir,
      env: emptyT3Env,
    });
    assert.equal(legacyRendered.includes("~/.t3/scratch"), false, "renderWorkerCommand 应在目标机运行时展开 ~/.t3/scratch");
    assert.ok(legacyRendered.includes(`--provider ${shellQuote("grok")} --model ${shellQuote("grok-4.7")}`));
    assert.ok(legacyRendered.includes(`--option ${shellQuote("reasoningEffort=medium")}`));
    assert.ok(legacyRendered.endsWith(" -"));

    const promptKeptTilde = renderWorkerCommand({
      worker: {
        key: "claude",
        platform: "claude-code",
        command: "claude -p {prompt}",
      },
      prompt: "inspect ~/.ssh/config",
    });
    assert.ok(promptKeptTilde.includes("~/.ssh/config"), "renderWorkerCommand 绝不得展开用户输入 {prompt} 中的 ~/");

    // 4b) detectDefaultModel / detectDefaultThinking / detectConfiguredModels 读取 T3 配置：
    // 仅有 settings.json 而无就绪缓存时 detectConfiguredModels 返回空列表；补上就绪缓存后按 hiddenModels/modelOrder 与启用状态收口
    const t3CfgHome = path.join(tmpDir, "t3-settings-home");
    fs.mkdirSync(path.join(t3CfgHome, "userdata"), { recursive: true });
    fs.writeFileSync(
      path.join(t3CfgHome, "userdata", "settings.json"),
      JSON.stringify({
        defaultModelSelection: {
          providerInstanceId: "claudeAgent",
          model: "claude-opus-4-6",
          options: { effort: "high" },
        },
        providerInstances: [
          { id: "claudeAgent", enabled: true },
          { id: "disabledProv", enabled: false },
        ],
        providerModelPreferences: {
          claudeAgent: {
            modelOrder: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-hidden"],
            hiddenModels: ["claude-hidden"],
          },
          disabledProv: {
            modelOrder: ["should-not-appear"],
            hiddenModels: [],
          },
        },
      }),
      "utf8"
    );
    assert.equal(detectDefaultModel("t3", tmpDir, { T3CODE_HOME: t3CfgHome }), "claudeAgent/claude-opus-4-6");
    assert.equal(detectDefaultThinking("t3", tmpDir, { T3CODE_HOME: t3CfgHome }), "high");
    assert.deepEqual(detectConfiguredModels("t3", tmpDir, { T3CODE_HOME: t3CfgHome }), []);
    fs.mkdirSync(path.join(t3CfgHome, "caches"), { recursive: true });
    fs.writeFileSync(
      path.join(t3CfgHome, "caches", "claudeAgent.json"),
      JSON.stringify({
        instanceId: "claudeAgent",
        enabled: true,
        status: "ready",
        models: [{ slug: "claude-sonnet-4-6" }, { slug: "claude-opus-4-6" }, { slug: "claude-hidden" }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3CfgHome, "caches", "disabledProv.json"),
      JSON.stringify({
        instanceId: "disabledProv",
        enabled: true,
        status: "ready",
        models: [{ slug: "should-not-appear" }],
      }),
      "utf8"
    );
    assert.deepEqual(detectConfiguredModels("t3", tmpDir, { T3CODE_HOME: t3CfgHome }), [
      "claudeAgent/claude-opus-4-6",
      "claudeAgent/claude-sonnet-4-6",
    ]);

    // 4c) 真实 T3 结构：caches/*.json 提供就绪 provider 模型，settings.json providerInstances 为对象映射且 modelOrder 为空
    const t3CacheHome = path.join(tmpDir, "t3-cache-home");
    fs.mkdirSync(path.join(t3CacheHome, "userdata"), { recursive: true });
    fs.mkdirSync(path.join(t3CacheHome, "caches"), { recursive: true });
    fs.writeFileSync(
      path.join(t3CacheHome, "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          grok: { enabled: true },
          pi: { enabled: true },
          disabledInSettings: { enabled: false },
        },
        providerModelPreferences: {
          grok: { hiddenModels: ["grok-4.6"], modelOrder: [] },
          pi: { hiddenModels: ["hidden/model"], modelOrder: ["magpie/strata/qwen3.8"] },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3CacheHome, "caches", "grok.json"),
      JSON.stringify({
        instanceId: "grok",
        enabled: true,
        status: "ready",
        models: [{ slug: "grok-4.7" }, { slug: "grok-4.6" }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3CacheHome, "caches", "pi.json"),
      JSON.stringify({
        instanceId: "pi",
        enabled: true,
        status: "ready",
        models: [{ slug: "default" }, { slug: "magpie/strata/qwen3.8" }, { slug: "hidden/model" }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3CacheHome, "caches", "cursor.json"),
      JSON.stringify({
        instanceId: "cursor",
        enabled: false,
        status: "disabled",
        models: [{ slug: "cursor-small" }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(t3CacheHome, "caches", "disabledInSettings.json"),
      JSON.stringify({
        instanceId: "disabledInSettings",
        enabled: true,
        status: "ready",
        models: [{ slug: "should-skip" }],
      }),
      "utf8"
    );
    assert.deepEqual(detectConfiguredModels("t3", tmpDir, { T3CODE_HOME: t3CacheHome }), [
      "grok/grok-4.7",
      "pi/magpie/strata/qwen3.8",
      "pi/default",
    ]);

    // 5) discoverLocalWorkers 渲染 t3 command、resume_command 与默认工作区 cwd
    const discovered = discoverLocalWorkers({
      whichFn: (b) => (b === "t3" ? "/Users/alice/.t3/bin/t3" : null),
      homeDir: "/Users/alice",
      defaultCwd: "/Users/alice",
      platform: "darwin",
      env: { T3CODE_HOME: "/var/t3 home" },
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].key, "t3");
    assert.equal(discovered[0].cwd, "/var/t3 home/scratch");
    assert.equal(discovered[0].model_flag, "--model");
    assert.deepEqual(discovered[0].thinking_levels, [], "T3 思考原词只来自缓存能力卡，静态发现不再填五档");
    assert.equal(
      discovered[0].command,
      "/Users/alice/.t3/bin/t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -"
    );
    assert.equal(
      discovered[0].resume_command,
      "/Users/alice/.t3/bin/t3 thread send --wait --json {session} -"
    );

    // 6) collectAnswersSinceLastQuestion 仅取最后一条 question 之后的 answer 或非空 auth_decision
    assert.deepEqual(collectAnswersSinceLastQuestion([{ kind: "answer", body: "orphan" }]), []);
    assert.deepEqual(
      collectAnswersSinceLastQuestion([
        { kind: "question", body: "q1" },
        { kind: "answer", body: "a1" },
        { kind: "question", body: "q2" },
        { kind: "auth_decision", body: "" },
        { kind: "answer", body: "a2" },
      ]),
      [{ kind: "answer", body: "a2" }]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon + T3 Code: 真实 waiting 追问补齐与续接、旧线程失效自愈、重领防重投、超时提示与 doctor 探活", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-t3-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-t3-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "t3_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "t3_owner_tok" });
    const devReg = await pairTestDevice(owner, { id: "mac-t3", name: "Mac T3", max_concurrent: 2 });
    const t3Spec = findCliSpec("t3");

    saveWorkersJson(devDir, [
      {
        key: "t3",
        name: "T3 Code",
        platform: "t3",
        command: "mock-t3 thread start --wait --json --generate-title /tmp/t3-scratch -",
        resume_command: "mock-t3 thread send --wait --json {session} -",
        timeout_sec: 3600,
        approval_policy: "never",
      },
    ]);

    const invocations = [];
    const inspectedThreads = [];
    let callIdx = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-t3",
      hubUrl: rt.url,
      token: devReg.token,
      maxConcurrent: 2,
      pollTimeoutSec: 1,
      inspectT3ThreadFn: async (_worker, threadId) => {
        inspectedThreads.push(threadId);
        return {
          threadId,
          title: "重构模块 A",
          link: `https://app.t3.codes/threads/env1/${threadId}`,
          status: callIdx === 1 ? "waiting" : "idle",
          providerInstanceId: "claudeAgent",
          model: "claude-opus-4-6",
          actualModel: "claudeAgent/claude-opus-4-6",
          pendingRequestCount: 0,
          lastAssistantText: "请确认目标分支名（main 还是 dev）？",
        };
      },
      runner: async (cmd, stdinText) => {
        callIdx += 1;
        invocations.push({ cmd, stdinText });
        if (callIdx === 1) {
          // 真实 T3 v0.1.15 waiting payload：reply 与 error 均为 null
          return {
            code: 2,
            stdout: JSON.stringify({
              threadId: "thr_t3_abc",
              runId: "run_1",
              status: "waiting",
              reply: null,
              error: null,
            }),
            stderr: "Thread thr_t3_abc is waiting for an answer. Open it in T3 Code to respond.",
          };
        }
        if (callIdx === 2) {
          return {
            code: 0,
            stdout: JSON.stringify({
              threadId: "thr_t3_abc",
              runId: "run_2",
              status: "completed",
              reply: "已在 dev 分支完成任务1",
              error: null,
            }),
            stderr: "",
          };
        }
        if (callIdx === 3) {
          // 模拟用户在 T3 Code 删除了 thr_t3_abc，触发旧会话失效自愈
          return {
            code: 1,
            stdout: "",
            stderr: "Thread thr_t3_abc was not found.",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            threadId: "thr_t3_reborn",
            runId: "run_3",
            status: "completed",
            reply: "旧线程已自动重建并完成任务2",
            error: null,
          }),
          stderr: "",
        };
      },
    });
    await daemon.syncNow();

    // 1) 首轮派单 -> exit 2 + 真实 status: waiting -> 自动调用 inspectT3ThreadFn 并转原生 input-required
    const d1 = await owner.dispatchTask({
      to: "mac-t3--t3",
      title: "重构模块 A",
      input_text: "ORIGINAL_TASK_1_INSTRUCTIONS_XYZ",
    });
    const t1Id = d1.tasks[0].id;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.equal(invocations.length, 1);
    assert.ok(invocations[0].cmd.startsWith("mock-t3 thread start "));
    assert.ok(invocations[0].cmd.endsWith(" -"));
    assert.ok(invocations[0].stdinText.includes(t3Spec.promptHint), "首次派单 stdin 应包含防环执行边界提示");
    assert.ok(invocations[0].stdinText.includes("ORIGINAL_TASK_1_INSTRUCTIONS_XYZ"));
    assert.deepEqual(inspectedThreads, ["thr_t3_abc"]);

    const t1Waiting = (await owner.getTask(t1Id)).task;
    assert.equal(t1Waiting.state, "input-required");
    const qMsg = t1Waiting.messages.find((m) => m.kind === "question");
    assert.ok(qMsg, "应写入 question 消息");
    assert.ok(qMsg.body.includes("main 还是 dev"), "应透传 thread show 拉取到的真实提问");
    assert.ok(qMsg.body.includes("thr_t3_abc"), "追问正文必须携带 T3 threadId");
    assert.ok(qMsg.body.includes("https://app.t3.codes/threads/env1/thr_t3_abc"));
    assert.ok(qMsg.body.includes("T3 Code 桌面端"));

    // 2) 机主回复 -> DeviceDaemon 自动 thread send 续接同一 threadId 且仅发送简洁续接回复
    await owner.replyTask(t1Id, { body: "使用 dev 分支继续" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.equal(invocations.length, 2);
    assert.ok(invocations[1].cmd.includes("thread send --wait --json"));
    assert.ok(invocations[1].cmd.includes("thr_t3_abc"));
    assert.ok(invocations[1].cmd.endsWith(" -"));
    assert.ok(invocations[1].stdinText.includes("### 续接回复（回答上一轮追问，继续当前任务）"));
    assert.ok(invocations[1].stdinText.includes("使用 dev 分支继续"));
    assert.ok(invocations[1].stdinText.includes(t3Spec.promptHint), "续接回复也应保留防环执行边界");
    assert.equal(
      invocations[1].stdinText.includes("ORIGINAL_TASK_1_INSTRUCTIONS_XYZ"),
      false,
      "同一任务追问续接时不得重复发送原始 input_text"
    );

    const t1Done = (await owner.getTask(t1Id)).task;
    assert.equal(t1Done.state, "completed");
    assert.equal(t1Done.receipt.text, "已在 dev 分支完成任务1");
    assert.equal(t1Done.receipt.data.actual_model, "claudeAgent/claude-opus-4-6");
    assert.equal(t1Done.receipt.data.thread_link, "https://app.t3.codes/threads/env1/thr_t3_abc");
    assert.equal(t1Done.receipt.data.thread_status, "idle");

    // 3) 同 context_id 下派发新任务 -> 先尝试复用 thr_t3_abc 遇 was not found -> 自动删旧会话并用 thread start 重建完成
    const d2 = await owner.dispatchTask({
      to: "mac-t3--t3",
      title: "补充单测",
      input_text: "NEW_TASK_2_FULL_GOAL_ABC",
      context_id: d1.context_id,
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.equal(invocations.length, 4, "旧线程 not found 应自动清除并重试一次 thread start");
    assert.ok(invocations[2].cmd.includes("thread send --wait --json"));
    assert.ok(invocations[2].cmd.includes("thr_t3_abc"));
    assert.ok(invocations[3].cmd.startsWith("mock-t3 thread start "));
    assert.ok(invocations[3].stdinText.includes("NEW_TASK_2_FULL_GOAL_ABC"));
    const t2Done = (await owner.getTask(d2.tasks[0].id)).task;
    assert.equal(t2Done.state, "completed");
    assert.equal(t2Done.receipt.text, "旧线程已自动重建并完成任务2");
    assert.equal(daemon.sessionStore.get(d1.context_id, "t3")?.session_id, "thr_t3_reborn");

    // 4) 崩溃重领防重复投递 + 超时/SIGTERM 提示 + 无 ask() 降级
    const failPayloads = [];
    const reclaimStdins = [];
    const liteDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-t3",
      hubUrl: "http://127.0.0.1:9",
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, task: { state: "working" } };
        },
        async complete() {},
        async fail(id, payload) { failPayloads.push({ id, payload }); },
      },
      runner: async (_cmd, stdinText) => {
        reclaimStdins.push(stdinText);
        if (reclaimStdins.length === 1) {
          return {
            code: 2,
            stdout: JSON.stringify({ threadId: "thr_lite", runId: "r_l1", status: "waiting", reply: null, error: null }),
            stderr: "Thread thr_lite is waiting for an answer. Open it in T3 Code to respond.",
          };
        }
        return {
          code: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "timed out",
        };
      },
    });
    liteDaemon.workers = [
      {
        key: "t3",
        name: "T3 Code",
        platform: "t3",
        command: "mock-t3 thread start --wait --json /tmp/s -",
        resume_command: "mock-t3 thread send --wait --json {session} -",
        approval_policy: "never",
      },
    ];
    await liteDaemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_lite_t3",
      to_agent_id: "mac-t3--t3",
      context_id: "ctx_lite_t3",
      input_text: "BIG_INITIAL_PROMPT_SHOULD_NOT_REPEAT",
      messages: [],
    });
    assert.equal(failPayloads.length, 1);
    assert.equal(failPayloads[0].payload.retryable, false);
    assert.ok(failPayloads[0].payload.error.startsWith("waiting / needs_input (exit 2)（T3 线程 thr_lite）"));
    assert.equal(failPayloads[0].payload.data.code, 2);
    assert.equal(failPayloads[0].payload.data.session_id, "thr_lite");

    // 同一 tsk_lite_t3 无新回答再次被认领（模拟崩溃/租约回收重试）：不得重复投喂首条完整指令，且超时失败带 T3 停止提示与 session_id
    await liteDaemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_lite_t3",
      to_agent_id: "mac-t3--t3",
      context_id: "ctx_lite_t3",
      input_text: "BIG_INITIAL_PROMPT_SHOULD_NOT_REPEAT",
      messages: [],
    });
    assert.equal(reclaimStdins.length, 2);
    assert.ok(reclaimStdins[1].includes("### 续接确认（任务因异常中断后重新认领）"));
    assert.equal(reclaimStdins[1].includes("BIG_INITIAL_PROMPT_SHOULD_NOT_REPEAT"), false);
    assert.equal(failPayloads.length, 2);
    assert.ok(failPayloads[1].payload.error.includes("T3 Code 后台线程可能仍在运行"));
    assert.equal(failPayloads[1].payload.data.session_id, "thr_lite");

    // 4b) 防御回归：非 T3 Worker 输出含 "thread ... not found" 不得误删会话重跑；exit 0 + status: "waiting" 也走 ask()
    const nonT3Fails = [];
    let nonT3Runs = 0;
    const nonT3Daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-t3",
      hubUrl: "http://127.0.0.1:9",
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, task: { state: "working" } };
        },
        async complete() {},
        async fail(id, payload) { nonT3Fails.push({ id, payload }); },
      },
      runner: async () => {
        nonT3Runs += 1;
        return { code: 1, stdout: "Error: thread 123 not found in repo tests", stderr: "" };
      },
    });
    nonT3Daemon.workers = [
      {
        key: "claude",
        name: "Claude Code",
        platform: "claude-code",
        command: "mock-claude -p {prompt}",
        resume_command: "mock-claude --resume {session} -p {prompt}",
        approval_policy: "never",
      },
    ];
    nonT3Daemon.sessionStore.save("ctx_non_t3", "claude", { sessionId: "cl_keep", taskId: "tsk_prev" });
    await nonT3Daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_non_t3",
      to_agent_id: "mac-t3--claude",
      context_id: "ctx_non_t3",
      input_text: "run test",
      messages: [],
    });
    assert.equal(nonT3Runs, 1, "非 T3 Worker 不得因报错文案含 thread not found 而重跑");
    assert.equal(nonT3Fails.length, 1);
    assert.equal(nonT3Daemon.sessionStore.get("ctx_non_t3", "claude")?.session_id, "cl_keep", "非 T3 Worker 会话不得被误删");

    const exit0Asks = [];
    let exit0Completes = 0;
    const exit0Daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-t3",
      hubUrl: "http://127.0.0.1:9",
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true, task: { state: "working" } };
        },
        async complete() { exit0Completes += 1; },
        async ask(id, payload) { exit0Asks.push({ id, payload }); },
        async fail() {},
      },
      runner: async () => ({
        code: 0,
        stdout: JSON.stringify({ threadId: "thr_zero_wait", runId: "r0", status: "waiting", reply: null, error: null }),
        stderr: "",
      }),
    });
    exit0Daemon.workers = [
      { key: "t3", name: "T3 Code", platform: "t3", command: "mock-t3 -", approval_policy: "never" },
    ];
    await exit0Daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_zero_wait",
      to_agent_id: "mac-t3--t3",
      context_id: "ctx_zero_wait",
      input_text: "run",
      messages: [],
    });
    assert.equal(exit0Completes, 0, "exit 0 但 status=waiting 不得误判完成");
    assert.equal(exit0Asks.length, 1);
    assert.ok(exit0Asks[0].payload.prompt.includes("thr_zero_wait"));

    // 5) runDoctor 对 t3 Worker 支持实时探活（在线 / 服务未运行 / 工作区未登记）及无探活 INFO 兜底
    const docDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-t3-doc-"));
    try {
      saveConfigJson(docDir, { mode: "device", deviceId: "mac-t3" });
      saveWorkersJson(docDir, [
        {
          key: "t3",
          name: "T3 Code",
          platform: "t3",
          command: "t3 thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -",
          cwd: "~/.t3/scratch",
          enabled: true,
        },
      ]);

      const mockWhich = (bin) => (bin === "t3" ? "/mock/.t3/bin/t3" : null);
      const okLogs = [];
      const emptyT3Home = path.join(docDir, "empty-t3-home");
      fs.mkdirSync(path.join(emptyT3Home, "userdata"), { recursive: true });
      fs.writeFileSync(path.join(emptyT3Home, "userdata", "settings.json"), JSON.stringify({ defaultModelSelection: null }), "utf8");
      await runDoctor({
        configDir: docDir,
        env: { ...process.env, T3CODE_HOME: emptyT3Home },
        whichFn: mockWhich,
        probeT3Fn: async () => ({ ok: true }),
        io: { log: (m) => okLogs.push(m) },
      });
      assert.ok(okLogs.some((l) => l.includes("[OK]") && l.includes("T3 Code 服务在线且工作区可用")));
      assert.ok(okLogs.some((l) => l.includes("[INFO]") && l.includes("尚未设置默认模型")));

      const offLogs = [];
      await runDoctor({
        configDir: docDir,
        whichFn: mockWhich,
        probeT3Fn: async () => ({ ok: false, error: "No running T3 Code server uses ~/.t3" }),
        io: { log: (m) => offLogs.push(m) },
      });
      assert.ok(offLogs.some((l) => l.includes("[WARN]") && l.includes("T3 Code 后台服务未运行")));

      const noProjLogs = [];
      await runDoctor({
        configDir: docDir,
        whichFn: mockWhich,
        probeT3Fn: async () => ({ ok: false, error: "No T3 Code project matches '/mock/.t3/scratch'" }),
        io: { log: (m) => noProjLogs.push(m) },
      });
      assert.ok(noProjLogs.some((l) => l.includes("[WARN]") && l.includes("t3 project add")));

      const infoLogs = [];
      await runDoctor({
        configDir: docDir,
        whichFn: mockWhich,
        io: { log: (m) => infoLogs.push(m) },
      });
      assert.ok(
        infoLogs.some((l) => l.includes("[INFO]") && l.includes("Worker t3") && l.includes("T3 Code 桌面端或后台服务在线"))
      );
    } finally {
      fs.rmSync(docDir, { recursive: true, force: true });
    }
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 同模型续聊跳过 prompt 重复历史，切换模型与切回默认空模型时隔离 CLI session", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-session-iso-"));
  try {
    const runRecords = [];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "iso-box",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      heartbeatIntervalMs: 5000,
      client: {
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true };
        },
        async complete() {},
        async fail() {},
      },
      runner: async (cmd) => {
        const idx = runRecords.length + 1;
        runRecords.push({ cmd, idx });
        return {
          code: 0,
          stdout: JSON.stringify({ result: `ok_${idx}`, session_id: `sess_${idx}` }),
          stderr: "",
        };
      },
    });
    daemon.workers = [
      {
        key: "cli",
        name: "Mock CLI",
        command: "mock-cli {model_args} -p {prompt_file}",
        resume_command: "mock-cli --resume {session} {model_args} -p {prompt_file}",
        model_flag: "--model",
        approval_policy: "never",
      },
    ];

    const ctxId = "ctx_model_iso";
    const histItem = {
      task_id: "t_prev",
      to_agent_id: "iso-box--cli",
      state: "completed",
      title: "历史步骤",
      summary: "HISTORICAL_CONTEXT_MARKER",
    };

    // 第 1 次：显式模型 gemini-4-neon-xhigh，无历史 session，应走 command 且 prompt.txt 保留 context_history
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_iso_1",
      to_agent_id: "iso-box--cli",
      context_id: ctxId,
      from_node: "owner",
      title: "第1轮",
      input_text: "请用 neon 执行",
      model: "gemini-4-neon-xhigh",
      context_history: [histItem],
      messages: [],
    });
    assert.equal(runRecords[0].cmd.includes("--resume"), false);
    assert.equal(daemon.sessionStore.get(ctxId, "cli").session_id, "sess_1");
    assert.equal(daemon.sessionStore.get(ctxId, "cli").model, "gemini-4-neon-xhigh");
    const prompt1 = fs.readFileSync(path.join(devDir, "runs", "t_iso_1", "prompt.txt"), "utf8");
    assert.ok(prompt1.includes("HISTORICAL_CONTEXT_MARKER"), "首次新建会话应保留 context_history");

    // 第 2 次：同线程同模型 gemini-4-neon-xhigh，应触发 --resume sess_1 且 prompt.txt 跳过重复的 context_history
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_iso_2",
      to_agent_id: "iso-box--cli",
      context_id: ctxId,
      from_node: "owner",
      title: "第2轮同模型",
      input_text: "继续执行",
      model: "gemini-4-neon-xhigh",
      context_history: [histItem],
      messages: [],
    });
    // 兼容 POSIX 单引号（'sess_1'）与 Windows 双引号（"sess_1"）
    assert.match(runRecords[1].cmd, /--resume\s+(['"]?)sess_1\1/);
    const prompt2 = fs.readFileSync(path.join(devDir, "runs", "t_iso_2", "prompt.txt"), "utf8");
    assert.equal(prompt2.includes("HISTORICAL_CONTEXT_MARKER"), false, "--resume 续聊时 prompt.txt 不得重复拼入 context_history");

    // 第 3 次：同线程切换模型为 gemini-4-hydrogen-high，严禁复用 sess_1（不传 --resume），应开启新会话并更新 model
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_iso_3",
      to_agent_id: "iso-box--cli",
      context_id: ctxId,
      from_node: "owner",
      title: "第3轮切换模型",
      input_text: "切换为 hydrogen",
      model: "gemini-4-hydrogen-high",
      context_history: [histItem],
      messages: [],
    });
    assert.equal(runRecords[2].cmd.includes("--resume"), false, "切换模型时严禁传入 --resume 复用旧模型会话");
    assert.equal(daemon.sessionStore.get(ctxId, "cli").session_id, "sess_3");
    assert.equal(daemon.sessionStore.get(ctxId, "cli").model, "gemini-4-hydrogen-high");
    const prompt3 = fs.readFileSync(path.join(devDir, "runs", "t_iso_3", "prompt.txt"), "utf8");
    assert.ok(prompt3.includes("HISTORICAL_CONTEXT_MARKER"), "新建会话应重新提供 context_history");

    // 第 4 次：从显式模型切回默认空模型 ""，同样不得复用 sess_3，且 SessionStore.model 应更新为 ""
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "t_iso_4",
      to_agent_id: "iso-box--cli",
      context_id: ctxId,
      from_node: "owner",
      title: "第4轮切回默认空模型",
      input_text: "用默认模型",
      model: "",
      context_history: [histItem],
      messages: [],
    });
    assert.equal(runRecords[3].cmd.includes("--resume"), false, "从显式模型切回空模型时严禁复用旧会话");
    assert.equal(daemon.sessionStore.get(ctxId, "cli").session_id, "sess_4");
    assert.equal(daemon.sessionStore.get(ctxId, "cli").model, "", "SessionStore 必须把 model 准确更新为空字符串");
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("S3 T3 缓存保护：仅改子文件 .json mtime 触发重同步，且存在 enabled && status!==ready 时保旧卡不误清默认值", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-s3-t3-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-s3-t3-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-s3-t3-home-"));
  const t3Home = path.join(homeDir, ".t3");
  const cachesDir = path.join(t3Home, "caches");
  const userdataDir = path.join(t3Home, "userdata");
  fs.mkdirSync(cachesDir, { recursive: true });
  fs.mkdirSync(userdataDir, { recursive: true });

  fs.writeFileSync(
    path.join(userdataDir, "settings.json"),
    JSON.stringify({
      providerInstances: {
        grok: { enabled: true },
        pi: { enabled: true },
        disabledProv: { enabled: false },
      },
    })
  );
  const grokFile = path.join(cachesDir, "grok.json");
  const piFile = path.join(cachesDir, "pi.json");
  const disabledFile = path.join(cachesDir, "disabledProv.json");
  fs.writeFileSync(
    grokFile,
    JSON.stringify({
      instanceId: "grok",
      enabled: true,
      status: "ready",
      models: [{ slug: "grok-4.7", name: "Grok 4.7" }],
    })
  );
  fs.writeFileSync(
    piFile,
    JSON.stringify({
      instanceId: "pi",
      enabled: true,
      status: "ready",
      models: [{ slug: "pi-1", name: "Pi 1" }],
    })
  );
  // settings.json 里已禁用的实例即使未 ready，也不阻塞整体就绪判定
  fs.writeFileSync(
    disabledFile,
    JSON.stringify({
      instanceId: "disabledProv",
      enabled: true,
      status: "loading",
      models: [],
    })
  );

  saveWorkersJson(devDir, [
    {
      key: "t3",
      name: "T3 Code",
      platform: "t3",
      command: "mock-t3 thread start --wait --json {model_args} {thinking_args} -",
      resume_command: "mock-t3 thread send --wait --json {session} -",
    },
  ]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "s3_t3_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "s3_t3_owner" });
    const devReg = await pairTestDevice(owner, { id: "edge-t3-s3", name: "Edge T3 S3" });
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-t3-s3",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: { T3CODE_HOME: t3Home },
      validateWorker: null,
      pollTimeoutSec: 1,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
    });
    daemon._running = true;

    await daemon.refreshCapabilities({ reason: "boot", forceSync: true });
    await owner.patch("/api/v1/agents/edge-t3-s3--t3", { default_model: "pi/pi-1" });
    assert.deepEqual(
      rt.store.getAgent("edge-t3-s3--t3").models,
      ["grok/grok-4.7", "pi/pi-1"]
    );

    // 1) 瞬态未就绪：pi.json 处于 enabled=true 且 status='loading' 时，readT3CapabilityCard 返回 null
    fs.writeFileSync(
      piFile,
      JSON.stringify({
        instanceId: "pi",
        enabled: true,
        status: "loading",
        models: [],
      })
    );
    const prevT = fs.statSync(piFile).mtimeMs;
    const bumped1 = new Date(Math.max(Date.now() + 2000, prevT + 2000));
    fs.utimesSync(piFile, bumped1, bumped1);

    assert.equal(readT3CapabilityCard(homeDir, { T3CODE_HOME: t3Home }), null);
    assert.deepEqual(detectConfiguredModels("t3", homeDir, { T3CODE_HOME: t3Home }), []);
    assert.equal(daemon._hasCliConfigChanged(), true, "仅修改子文件 .json mtime 必须触发签名变化");

    // 刷新能力卡时不覆盖上一张成功的卡，也不误清机主设置的 pi/pi-1
    await daemon.refreshCapabilities({ reason: "transient-loading", forceSync: true });
    const agDuringLoading = rt.store.getAgent("edge-t3-s3--t3");
    assert.deepEqual(agDuringLoading.models, ["grok/grok-4.7", "pi/pi-1"]);
    assert.equal(agDuringLoading.default_model, "pi/pi-1");

    // 2) 恢复 ready 并新增模型后，仅改子文件 .json mtime 即可被 _checkLocalConfigWatchTick 捕获重同步
    fs.writeFileSync(
      piFile,
      JSON.stringify({
        instanceId: "pi",
        enabled: true,
        status: "ready",
        models: [{ slug: "pi-1", name: "Pi 1" }, { slug: "pi-2", name: "Pi 2" }],
      })
    );
    const bumped2 = new Date(bumped1.getTime() + 2000);
    fs.utimesSync(piFile, bumped2, bumped2);

    await daemon._checkLocalConfigWatchTick();
    // 等待 _flushLocalConfigChanges 触发的后台 refreshCapabilities 完成
    const deadline = Date.now() + 3000;
    let agAfterReady = null;
    while (Date.now() < deadline) {
      agAfterReady = rt.store.getAgent("edge-t3-s3--t3");
      if (agAfterReady?.models?.includes("pi/pi-2")) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.deepEqual(agAfterReady.models, ["grok/grok-4.7", "pi/pi-1", "pi/pi-2"]);
    assert.equal(agAfterReady.default_model, "pi/pi-1");

    // 3) 某个已启用 provider 处于非瞬态 error 时，仅跳过该 provider，不拖死其余 ready provider
    fs.writeFileSync(
      path.join(cachesDir, "broken.json"),
      JSON.stringify({
        instanceId: "broken",
        enabled: true,
        status: "error",
        models: [],
      })
    );
    const cardWithBroken = readT3CapabilityCard(homeDir, { T3CODE_HOME: t3Home });
    assert.ok(cardWithBroken, "单个 provider error 不应导致整张 T3 能力卡返回 null");
    assert.deepEqual(
      cardWithBroken.models.map((m) => m.id),
      ["grok/grok-4.7", "pi/pi-1", "pi/pi-2"]
    );
    await daemon.stop();
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
