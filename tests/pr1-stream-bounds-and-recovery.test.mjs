// PR1 (#253) 流边界（256KiB 软阈值 / 4MiB 硬单行 / 1MiB 终稿）、截断恢复、禁重试与局部修复测试集。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import { LEGACY_CLI_TEMPLATES, findCliSpec } from "../src/core/cli-catalog.mjs";
import { loadWorkersJson, resolveWorkerSchemaRepairConfig, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { localizeHubSystemText } from "../src/core/i18n.mjs";
import { createBoundedCapture, createLineStreamer, runDetachedCommand } from "../src/core/proc.mjs";
import {
  buildSafeStrictStreamFailure,
  createEventStreamState,
  parseCliOutput,
  resolveStrictStreamResult,
  shellQuote,
  validateCliStreamCompletion,
} from "../src/core/receipt.mjs";
import { WARM_STDOUT_MAX_LINE_BYTES } from "../src/core/worker-transport.mjs";
import {
  loginLocalUi,
  mkTmp,
  rawHttp,
  readInvs,
  readJsonl,
  rmTmp,
  withHubAndDaemon,
  writeExecWrapper,
  writeExecutableNodeWrapper,
} from "./fixtures/pr1-test-helpers.mjs";

const STRICT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" } },
};


test("R3-FIX-F1: 内置新旧 Claude/Codex 禁用全权限 resume_opt_in；保留自定义 Worker 与专用 repair_command 且修复输出须完整合法", async () => {
  const claudeSpec = findCliSpec("claude");
  const codexSpec = findCliSpec("codex");

  // 1) 新旧内置模板即使 allow_schema_repair:true 也必须 off
  for (const w of [
    {
      key: "claude",
      platform: "claude-code",
      command: claudeSpec.command.replace("{bin}", "/mock/claude"),
      resume_command: claudeSpec.resumeCommand.replace("{bin}", "/mock/claude"),
      allow_schema_repair: true,
    },
    {
      key: "claude-legacy",
      platform: "claude-code",
      command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", "/mock/claude"),
      resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", "/mock/claude"),
      allow_schema_repair: true,
    },
    {
      key: "codex",
      platform: "codex",
      command: codexSpec.command.replace("{bin}", "/mock/codex"),
      resume_command: codexSpec.resumeCommand.replace("{bin}", "/mock/codex"),
      allow_schema_repair: true,
    },
    {
      key: "codex-legacy",
      platform: "codex",
      command: LEGACY_CLI_TEMPLATES.codex.command.replace("{bin}", "/mock/codex"),
      resume_command: LEGACY_CLI_TEMPLATES.codex.resumeCommand.replace("{bin}", "/mock/codex"),
      allow_schema_repair: true,
    },
  ]) {
    assert.equal(resolveWorkerSchemaRepairConfig(w).mode, "off", `${w.key} 必须禁止全权限 resume_opt_in`);
  }

  // 2) 自定义无关 Worker 保留 resume_opt_in 契约
  const customOptIn = resolveWorkerSchemaRepairConfig({
    key: "optin_resume_mock",
    platform: "claude",
    command: "mock-claude -p {prompt_file}",
    resume_command: "mock-claude --resume {session} -p {prompt_file}",
    allow_schema_repair: true,
  });
  assert.equal(customOptIn.mode, "resume_opt_in");

  // 3) 专用只读 repair_command 若返回缺失终帧/损坏的 JSONL，不得作为修复结果覆盖并通过
  const dir = mkTmp("ah-r3fix-f1-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3fix_f1_tok" },
    withDeviceDaemon: false,
  });
  try {
    const reg = await new GatewayClient(rt.url, { token: "r3fix_f1_tok" }).post("/api/v1/devices", { id: "dev-r3fix-f1", name: "R3FixF1" });
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude Repair",
        platform: "claude-code",
        output_mode: "jsonl",
        command: claudeSpec.command.replace("{bin}", "/mock/claude"),
        resume_command: claudeSpec.resumeCommand.replace("{bin}", "/mock/claude"),
        repair_command: "/mock/claude --resume {session} -p --output-format stream-json --verbose --tools ''",
        approval_policy: "never",
      },
    ]);
    let calls = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3fix-f1",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: "system", subtype: "init", session_id: "s_rep_1", claude_code_version: "2.1.358" }),
              JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s_rep_1", result: "PLAIN_TEXT" }),
            ].join("\n"),
            stderr: "",
          };
        }
        // 故意返回缺 result 终帧的 assistant 草稿 JSON（虽含合法 JSON 但不完整），不得被采信
        return {
          code: 0,
          stdout: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "s_rep_1", claude_code_version: "2.1.358" }),
            JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: '{"verdict":"UNVERIFIED"}' }] } }),
          ].join("\n"),
          stderr: "",
        };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    const t = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r3fix-f1--claude",
      inputText: "check repair",
      params: { receipt_schema: STRICT_SCHEMA },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3fix-f1--claude" }));
    const detail = rt.taskService.getTaskDetail(t.id);
    assert.equal(calls, 2, "专用只读 repair_command 应最多运行 1 次");
    assert.equal(detail.state, "failed", "损坏/缺终帧的修复输出不得通过 schema 校验");
    assert.equal(JSON.stringify(detail).includes("UNVERIFIED"), false);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-FIX-F2: 负向护栏 — 工具/阶段/工作区改动或不确定/损坏终态/EPIPE 均不得按瞬态重试（DeviceDaemon + AgentDaemon）", async () => {
  const dir = mkTmp("ah-r3fix-f2-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3fix_f2_tok" },
    withDeviceDaemon: false,
  });
  try {
    const reg = await new GatewayClient(rt.url, { token: "r3fix_f2_tok" }).post("/api/v1/devices", { id: "dev-r3fix-f2", name: "R3FixF2" });
    const codexSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: codexSpec.command.replace("{bin}", "/mock/codex"),
        resume_command: codexSpec.resumeCommand.replace("{bin}", "/mock/codex"),
        approval_policy: "never",
      },
    ]);
    let nextRes = null;
    let nextGit = { changes: [], status: "ok" };
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3fix-f2",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => nextGit,
      runner: async () => nextRes,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const cases = [
      {
        name: "tool_then_503",
        res: {
          code: 1,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "t_tool" }),
            JSON.stringify({ type: "item.completed", item: { id: "fc1", type: "file_change", changes: [{ path: "/tmp/a" }] } }),
          ].join("\n"),
          stderr: "HTTP 503 Service Unavailable",
        },
        git: { changes: [], status: "ok" },
      },
      {
        name: "stage_then_503",
        res: {
          code: 1,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "t_stage" }),
            JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "PRIVATE_STAGE" } }),
          ].join("\n"),
          stderr: "HTTP 503 Service Unavailable",
        },
        git: { changes: [], status: "ok" },
      },
      {
        name: "dirty_git_503",
        res: { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" },
        git: { changes: [" M src/a.mjs"], status: "ok" },
      },
      {
        name: "unknown_git_503",
        res: { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" },
        git: { changes: [], status: "timeout" },
      },
      {
        name: "corrupt_jsonl_503",
        res: { code: 1, stdout: '{"type":"turn.failed","error":"PRIVATE_CUT', stderr: "HTTP 503 Service Unavailable" },
        git: { changes: [], status: "ok" },
      },
      {
        name: "epipe_503",
        res: { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable", stdinError: { code: "EPIPE", message: "PRIVATE_PATH broken pipe" } },
        git: { changes: [], status: "ok" },
      },
    ];

    for (const c of cases) {
      nextRes = c.res;
      nextGit = c.git;
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3fix-f2--codex", inputText: c.name, maxRetries: 2 }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3fix-f2--codex" }));
      const detail = rt.taskService.getTaskDetail(t.id);
      assert.equal(detail.state, "failed", `${c.name} 不得重排 retryable`);
      assert.equal(detail.retry_count, 0, `${c.name} retry_count 必须为 0`);
      assert.equal(JSON.stringify(detail).includes("PRIVATE_"), false, `${c.name} 不得向 Hub 泄露 PRIVATE_`);
    }

    // AgentDaemon 存在工具迹象或阶段文字或 EPIPE 时也不得 retryable
    for (const [label, res] of [
      ["ad_tool", { code: 1, stdout: JSON.stringify({ type: "item.completed", item: { id: "f1", type: "file_change" } }), stderr: "HTTP 503 Service Unavailable" }],
      ["ad_stage", { code: 1, stdout: JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "PRIVATE_STAGE" } }), stderr: "HTTP 503 Service Unavailable" }],
      ["ad_epipe", { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable", stdinError: { code: "EPIPE", message: "PRIVATE_PIPE" } }],
    ]) {
      let failPayload = null;
      const ad = new AgentDaemon({
        configDir: dir,
        agentId: `ag_${label}`,
        platform: "codex",
        command: codexSpec.command.replace("{bin}", "/mock/codex"),
        cwd: dir,
        client: {
          pollAgent: async () => ({ tasks: [{ id: `tsk_${label}`, context_id: `ctx_${label}`, to_agent_id: `ag_${label}`, state: "submitted", input_text: "hi", messages: [] }] }),
          claimTask: async () => ({ task: { id: `tsk_${label}`, context_id: `ctx_${label}`, to_agent_id: `ag_${label}`, state: "working", claim_token: "ct", input_text: "hi", messages: [] } }),
          heartbeat: async () => ({ ok: true }),
          complete: async () => ({ ok: true }),
          fail: async (_id, payload) => { failPayload = payload; return { ok: true }; },
        },
        runner: async () => res,
        logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      });
      await ad.runOnce();
      await ad.stop({ graceMs: 100 });
      assert.equal(failPayload?.retryable, false, `${label} 不得 retryable`);
      assert.equal(JSON.stringify(failPayload).includes("PRIVATE_"), false, `${label} 不得向 Hub 泄露 PRIVATE_`);
    }
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-FIX-F3: 横幅不掩盖 401/429/503 本地分类；Device/Agent 严格模式零泄露且固定错误均有英文翻译", async () => {
  const dir = mkTmp("ah-r3fix-f3-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3fix_f3_tok" },
    withDeviceDaemon: false,
  });
  try {
    const reg = await new GatewayClient(rt.url, { token: "r3fix_f3_tok" }).post("/api/v1/devices", { id: "dev-r3fix-f3", name: "R3FixF3" });
    const codexSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: codexSpec.command.replace("{bin}", "/mock/codex"),
        resume_command: codexSpec.resumeCommand.replace("{bin}", "/mock/codex"),
        approval_policy: "never",
      },
    ]);
    let nextRes = null;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3fix-f3",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async (_c, _s, _t, _cwd, _env, opts = {}) => {
        opts.onStdoutLine?.(JSON.stringify({ type: "progress", stage: "running", detail: "PRIVATE_PROGRESS_CMD" }));
        opts.onStdoutLine?.(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "mcp_tool_call", tool: "PRIVATE_TOOL_NAME" } }));
        return nextRes;
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    for (const [label, stderr, expectedClass] of [
      ["401", "Error: HTTP 401 Unauthorized PRIVATE_KEY_TAIL", "auth_expired"],
      ["429", "Error: HTTP 429 Too Many Requests PRIVATE_RATE_DETAIL", "rate_limited"],
      ["503", "Error: HTTP 503 Service Unavailable PRIVATE_503_DETAIL", "provider_error"],
    ]) {
      nextRes = { code: 1, stdout: "Warning: loading profile...\n", stderr };
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3fix-f3--codex", inputText: label, maxRetries: 2 }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3fix-f3--codex" }));
      const detail = rt.taskService.getTaskDetail(t.id);
      assert.equal(detail.state, "failed");
      assert.equal(detail.failure?.error_class, expectedClass, `${label} 必须分类为 ${expectedClass}`);
      const metaErrText = detail.receipt?.meta?.error_text || "";
      assert.equal(metaErrText === "" || metaErrText === detail.error_message, true, `${label} error_text 仅允许为空或等于固定安全文案，实际: ${metaErrText}`);
      assert.equal(metaErrText.includes("JSONL"), false, `${label} error_text 不应被 JSONL 固定文案覆盖`);
      assert.equal(detail.error_message.includes("JSONL"), false, `${label} error_message 不应被 JSONL 固定文案覆盖`);
      assert.equal(JSON.stringify(detail).includes("PRIVATE_"), false, `${label} 不得向 Hub 泄露 stderr/stage/tool`);
      const enMsg = localizeHubSystemText(detail.error_message, "en");
      assert.equal(/[\u4e00-\u9fff]/.test(enMsg), false, `${label} 英文翻译残留中文: ${enMsg}`);
    }

    // AgentDaemon 同款 401/429/503 本地分类与零泄露
    for (const [label, stderr, expectedClass] of [
      ["ad401", "Error: HTTP 401 Unauthorized PRIVATE_AD_401", "auth_expired"],
      ["ad429", "Error: HTTP 429 Too Many Requests PRIVATE_AD_429", "rate_limited"],
      ["ad503", "Error: HTTP 503 Service Unavailable PRIVATE_AD_503", "provider_error"],
    ]) {
      let failPayload = null;
      const ad = new AgentDaemon({
        configDir: dir,
        agentId: `ag_${label}`,
        platform: "codex",
        command: codexSpec.command.replace("{bin}", "/mock/codex"),
        cwd: dir,
        client: {
          pollAgent: async () => ({ tasks: [{ id: `tsk_${label}`, context_id: `ctx_${label}`, to_agent_id: `ag_${label}`, state: "submitted", input_text: "hi", messages: [] }] }),
          claimTask: async () => ({ task: { id: `tsk_${label}`, context_id: `ctx_${label}`, to_agent_id: `ag_${label}`, state: "working", claim_token: "ct", input_text: "hi", messages: [] } }),
          heartbeat: async () => ({ ok: true }),
          complete: async () => ({ ok: true }),
          fail: async (_id, payload) => { failPayload = payload; return { ok: true }; },
        },
        runner: async () => ({ code: 1, stdout: "Warning: profile banner\n", stderr }),
        logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      });
      await ad.runOnce();
      await ad.stop({ graceMs: 100 });
      assert.equal(failPayload?.error_class, expectedClass);
      assert.equal(failPayload?.error_text, "");
      assert.equal(JSON.stringify(failPayload).includes("PRIVATE_"), false);
      const enMsg = localizeHubSystemText(failPayload?.error, "en");
      assert.equal(/[\u4e00-\u9fff]/.test(enMsg), false, `${label} 英文翻译残留中文: ${enMsg}`);
    }

    // 所有新增固定错误文案均须有完整英文翻译
    for (const zh of [
      "CLI 输出不是合法的 JSONL 事件流，未交付任何内容。",
      "CLI 输出不是合法的 JSON 对象，未交付任何内容。",
      "CLI 输出包含损坏的终态事件，未交付任何内容。",
      "CLI 输出混杂了不兼容的协议终帧，未交付任何内容。",
      "CLI 在轮次结束后才返回终稿，未交付任何内容。",
      "CLI 开启了新轮次但未正常结束，未交付任何内容。",
      "CLI 未返回主会话成功终帧，未交付任何内容。",
      "CLI 未返回有效的最终结果正文，未交付任何内容。",
      "stdin 写入中断（EPIPE）",
      "CLI 执行超时",
      "CLI 执行被信号中断（SIGTERM）",
      "CLI 执行失败（exit_code=1）",
      "上游 AI 服务暂时不可用（codex）",
    ]) {
      const en = localizeHubSystemText(zh, "en");
      assert.notEqual(en, zh, `缺少英文翻译: ${zh}`);
      assert.equal(/[\u4e00-\u9fff]/.test(en), false, `英文翻译仍含中文: ${zh} -> ${en}`);
    }
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-FIX-F7/F8: stdinError 与缺终帧保留早捕获检查点但不污染健康会话；历史 Claude json 损坏失败但保留横幅与纯文本", async () => {
  // F8 纯解析验证：保留多行横幅完整 JSON 与合法自定义纯文本
  const bannerJson = parseCliOutput(
    'Notice: starting...\n{"type":"result","subtype":"success","session_id":"s_b","result":"BANNER_JSON_OK"}\n',
    { outputMode: "json", workerPlatform: "claude-code" }
  );
  assert.equal(bannerJson.isError, false);
  assert.equal(bannerJson.text, "BANNER_JSON_OK");

  const customText = parseCliOutput("Plain custom output\nThe result is: { ok: true }", {
    outputMode: "json",
    workerPlatform: "claude-code",
  });
  assert.equal(customText.isError, false);
  assert.equal(customText.text, "Plain custom output\nThe result is: { ok: true }");

  const truncBannerJson = parseCliOutput(
    'Notice: starting...\n{"type":"result","subtype":"success","session_id":"s_t","result":"PRIVATE_CUT',
    { outputMode: "json", workerPlatform: "claude-code" }
  );
  assert.equal(truncBannerJson.isError, true);
  assert.equal(truncBannerJson.invalidJson, true);
  assert.equal(truncBannerJson.text, "");

  // F7 端到端：stdinError exit 0 与缺终帧均不得污染健康会话，且检查点仍保留早捕获 session_id
  const dir = mkTmp("ah-r3fix-f7-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3fix_f7_tok" },
    withDeviceDaemon: false,
  });
  try {
    const reg = await new GatewayClient(rt.url, { token: "r3fix_f7_tok" }).post("/api/v1/devices", { id: "dev-r3fix-f7", name: "R3FixF7" });
    const claudeSpec = findCliSpec("claude");
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: claudeSpec.command.replace("{bin}", "/mock/claude"),
        resume_command: claudeSpec.resumeCommand.replace("{bin}", "/mock/claude"),
        approval_policy: "never",
      },
    ]);
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3fix-f7",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => ({
        code: 0,
        stdinError: { code: "EPIPE", message: "PRIVATE_PIPE_DETAIL" },
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "sess_bad_epipe", claude_code_version: "2.1.358" }),
          JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_bad_epipe", result: "OK_BUT_EPIPE" }),
        ].join("\n"),
        stderr: "",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    daemon.sessionStore.save("ctx_epipe_keep", "claude", { sessionId: "sess_good_orig", taskId: "prev_ok" });

    const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3fix-f7--claude", contextId: "ctx_epipe_keep", inputText: "epipe" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3fix-f7--claude" }));
    const d = rt.taskService.getTaskDetail(t.id);
    assert.equal(d.state, "failed");
    assert.equal(daemon.sessionStore.get("ctx_epipe_keep", "claude")?.session_id, "sess_good_orig", "stdinError 不得覆盖健康会话");
    const errMsg = d.messages.find((m) => m.kind === "error");
    assert.equal(errMsg?.data?.recovery_checkpoint?.session_id, "sess_bad_epipe", "检查点应保留早捕获 session_id");
    assert.equal(JSON.stringify(d).includes("PRIVATE_"), false);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-FIX-P2: AgentDaemon 正确解析带引号含空格路径；本机 PUT /workers/:key 保留/更新/清除并校验显式 output_mode", async () => {
  // 1) AgentDaemon 带引号空格路径：claude json 模式可被正确识别为 cliKey=claude / outputMode=json
  const dir = mkTmp("ah-r3fix-p2-");
  try {
    let completed = null;
    const spacedBin = path.join(dir, "My Claude Tools", "claude");
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_spaced_claude",
      platform: "",
      command: `${shellQuote(spacedBin)} -p --output-format json --dangerously-skip-permissions {prompt}`,
      cwd: dir,
      client: {
        pollAgent: async () => ({ tasks: [{ id: "tsk_sp", context_id: "ctx_sp", to_agent_id: "ag_spaced_claude", state: "submitted", input_text: "hi", messages: [] }] }),
        claimTask: async () => ({ task: { id: "tsk_sp", context_id: "ctx_sp", to_agent_id: "ag_spaced_claude", state: "working", claim_token: "ct_sp", input_text: "hi", messages: [] } }),
        heartbeat: async () => ({ ok: true }),
        complete: async (_id, payload) => { completed = payload; return { ok: true }; },
        fail: async (_id, payload) => { throw new Error(`unexpected fail: ${payload?.error}`); },
      },
      runner: async () => ({
        code: 0,
        stdout: 'Notice: banner\n{"type":"result","subtype":"success","session_id":"s_sp","result":"SPACED_PATH_OK"}',
        stderr: "",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await ad.runOnce();
    await ad.stop({ graceMs: 100 });
    assert.equal(completed?.text, "SPACED_PATH_OK");

    // 2) 本机 PUT /workers/:key 显式 output_mode 生效、空串清除、非法值 400（双语）
    const rt = await startLocalControlServer({ configDir: dir, port: 0, mode: "device" });
    try {
      const { cookiePair, csrfToken } = await loginLocalUi(rt);
      const commonHeaders = {
        Host: `127.0.0.1:${rt.port}`,
        Origin: `http://127.0.0.1:${rt.port}`,
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookiePair,
        "X-AH-Local-CSRF": csrfToken,
        "Content-Type": "application/json",
      };
      const putJson = await rawHttp({
        port: rt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/custom-ag",
        headers: commonHeaders,
        body: { kind: "agent", name: "Custom", command: "/mock/custom -p {prompt}", output_mode: "jsonl" },
      });
      assert.equal(putJson.status, 200);
      assert.equal(loadWorkersJson(dir).find((w) => w.key === "custom-ag")?.output_mode, "jsonl");

      const putSwitch = await rawHttp({
        port: rt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/custom-ag",
        headers: commonHeaders,
        body: { kind: "agent", name: "Custom", command: "/mock/custom -p {prompt}", output_mode: "text" },
      });
      assert.equal(putSwitch.status, 200);
      assert.equal(loadWorkersJson(dir).find((w) => w.key === "custom-ag")?.output_mode, "text");

      const putBad = await rawHttp({
        port: rt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/custom-ag",
        headers: { ...commonHeaders, "X-AH-Locale": "en" },
        body: { kind: "agent", name: "Custom", command: "/mock/custom -p {prompt}", output_mode: "xml" },
      });
      assert.equal(putBad.status, 400);
      assert.equal(putBad.json?.error, "invalid_output_mode");
      assert.match(putBad.json?.message || "", /output_mode/i);
      assert.equal(/[\u4e00-\u9fff]/.test(putBad.json?.message || ""), false);

      const putClear = await rawHttp({
        port: rt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/custom-ag",
        headers: commonHeaders,
        body: { kind: "agent", name: "Custom", command: "/mock/custom -p {prompt}", output_mode: "" },
      });
      assert.equal(putClear.status, 200);
      assert.equal(Object.prototype.hasOwnProperty.call(loadWorkersJson(dir).find((w) => w.key === "custom-ag"), "output_mode"), false);
    } finally {
      await rt.close();
    }
  } finally {
    rmTmp(dir);
  }
});

test("R5-02a [ADV-01 单元边界]: createBoundedCapture 行边界元信息精确、不信伪省略标记、不认半行内层 JSON、不用头旧结果", () => {
  // 1) 未截断时 truncation 为 null，且伪省略标记不得掩盖损坏 JSON
  const fakeMarkerOut = [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    "…[中间省略 999 字节]…",
    '{"type":"turn.failed","error":"PRIVATE_FAKE_MARKER',
  ].join("\n");
  const pFakeMarker = parseCliOutput(fakeMarkerOut, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(pFakeMarker.isError, true);
  assert.equal(pFakeMarker.corruptJsonl, true);
  assert.equal(pFakeMarker.text, "");

  // 2) 中间截断（尾部落在半行内含伪造 result 内层 JSON + 多字节 UTF-8），text() 不变，仅解析切片跳过半行
  const capMid = createBoundedCapture(64, 160);
  const head = '{"type":"result","subtype":"success","result":"OLD_HEAD_OK"}\n' + "中".repeat(20);
  const midNoise = "a".repeat(200) + '{"noise":{"type":"result","subtype":"success","result":"FAKE_INNER"}}\n';
  const tailValid = '{"type":"stats","ok":true}\n';
  capMid.push(Buffer.from(head + midNoise + tailValid, "utf8"));
  const snapMid = capMid.snapshot();
  assert.ok(snapMid.truncation);
  assert.ok(snapMid.truncation.omittedBytes > 0);
  assert.equal(snapMid.truncation.tailStartsAtLineBoundary, false);
  assert.equal(snapMid.truncation.tailNoNewline, false);
  assert.equal(snapMid.text, capMid.text());
  assert.ok(snapMid.text.includes("…[中间省略 "));
  // 解析切片仅含 {"type":"stats","ok":true}：既不能命中 OLD_HEAD_OK，也不能命中 FAKE_INNER
  const pMid = parseCliOutput(snapMid.text, {
    outputMode: "jsonl",
    workerPlatform: "claude-code",
    stdoutTruncation: snapMid.truncation,
  });
  assert.equal(pMid.hasFinalResult, false);
  assert.equal(pMid.text, "");

  // 3) 恰好在 \n 后截断：tailStartsAtLineBoundary=true，首行完整保留
  const capAligned = createBoundedCapture(16, 39);
  const alignedLine = '{"type":"stats","k":"123456789012345"}\n'; // 39 bytes
  capAligned.push(Buffer.from("0123456789abcdef" + "zzzz\n" + alignedLine, "utf8"));
  const snapAligned = capAligned.snapshot();
  assert.ok(snapAligned.truncation);
  assert.equal(snapAligned.truncation.tailStartsAtLineBoundary, true);
  assert.equal(snapAligned.text.slice(snapAligned.truncation.tailStartOffset), alignedLine);

  // 4) 整个尾部都是超过 tailLimit 的单行碎片（无 \n）且包含合法内层 JSON：必须判损坏失败
  const capSingle = createBoundedCapture(16, 80);
  capSingle.push(Buffer.from(
    '{"type":"a"}\n' +
    "x".repeat(120) +
    '{"type":"result","subtype":"success","result":"FAKE_SINGLE_LINE"}',
    "utf8"
  ));
  const snapSingle = capSingle.snapshot();
  assert.ok(snapSingle.truncation);
  assert.equal(snapSingle.truncation.tailNoNewline, true);
  const pSingle = parseCliOutput(snapSingle.text, {
    outputMode: "jsonl",
    workerPlatform: "claude-code",
    stdoutTruncation: snapSingle.truncation,
  });
  assert.equal(pSingle.isError, true);
  assert.equal(pSingle.invalidJsonl, true);
  assert.equal(pSingle.corruptJsonl, true);
  assert.equal(pSingle.hasFinalResult, false);
  assert.equal(pSingle.text, "");
});

test("R5-02b [ADV-01 端到端]: 真实假进程 >1.1MiB 输出下两平台正常完成，且头部旧结果/尾部损坏/单行巨帧均严格失败", async () => {
  const dir = mkTmp("ah-r5-02b-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const makeBigCli = (name, body) =>
    writeExecutableNodeWrapper(dir, name, `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const mode = Buffer.concat(chunks).toString("utf8");
${body}
`);

  const fakeCodex = makeBigCli("codex", `
const pad = JSON.stringify({ type: "stats", payload: "p".repeat(1001) }) + "\\n";
if (mode.includes("BIG_OK")) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_big_ok" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
  for (let i = 0; i < 1250; i++) process.stdout.write(pad);
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "CODEX_BIG_FINAL_OK" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 4 } }) + "\\n");
} else if (mode.includes("BIG_HEAD_ONLY")) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_big_head" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "PRIVATE_OLD_HEAD" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
  for (let i = 0; i < 1250; i++) process.stdout.write(pad);
} else if (mode.includes("BIG_TAIL_CORRUPT")) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_big_bad" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
  for (let i = 0; i < 1250; i++) process.stdout.write(pad);
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "SHOULD_NOT_DELIVER" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
  process.stdout.write('{"type":"turn.failed","error":"PRIVATE_TAIL_CUT');
}
`);

  const fakeClaude = makeBigCli("claude", `
const pad = JSON.stringify({ type: "stats", payload: "q".repeat(997) }) + "\\n";
if (mode.includes("BIG_OK")) {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_big_ok", claude_code_version: "2.1.358" }) + "\\n");
  for (let i = 0; i < 1250; i++) process.stdout.write(pad);
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_big_ok", result: "CLAUDE_BIG_FINAL_OK", usage: { input_tokens: 11, output_tokens: 3 } }) + "\\n");
} else if (mode.includes("BIG_SINGLE_LINE")) {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_big_single", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write('{"type":"stats","blob":"' + "a".repeat(1200000) + '{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"result\\":\\"PRIVATE_FAKE_SINGLE\\"}');
}
`);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r5_02b_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r5_02b_tok" }).post("/api/v1/devices", { id: "dev-r502", name: "R502" });
    const clSpec = findCliSpec("claude");
    const cxSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: cxSpec.command.replace("{bin}", shellQuote(fakeCodex)),
        resume_command: cxSpec.resumeCommand.replace("{bin}", shellQuote(fakeCodex)),
        approval_policy: "never",
      },
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: clSpec.command.replace("{bin}", shellQuote(fakeClaude)),
        resume_command: clSpec.resumeCommand.replace("{bin}", shellQuote(fakeClaude)),
        approval_policy: "never",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r502",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const runCase = async (to, inputText) => {
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText, maxRetries: 2 }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
      const stdoutLog = fs.readFileSync(path.join(devDir, "runs", t.id, "stdout.log"), "utf8");
      return { detail: rt.taskService.getTaskDetail(t.id), stdoutLog };
    };

    // 1) Codex >1.2MiB 正常完成，且普通日志保留省略标记
    const cxOk = await runCase("dev-r502--codex", "BIG_OK");
    assert.equal(cxOk.detail.state, "completed");
    assert.equal(cxOk.detail.receipt?.text, "CODEX_BIG_FINAL_OK");
    assert.ok(cxOk.stdoutLog.includes("…[中间省略 "));

    // 2) Claude >1.2MiB 正常完成，且普通日志保留省略标记
    const clOk = await runCase("dev-r502--claude", "BIG_OK");
    assert.equal(clOk.detail.state, "completed");
    assert.equal(clOk.detail.receipt?.text, "CLAUDE_BIG_FINAL_OK");
    assert.ok(clOk.stdoutLog.includes("…[中间省略 "));

    // 3) Codex 仅头部有旧结果、尾部无终帧：不得冒用头旧结果
    const cxHead = await runCase("dev-r502--codex", "BIG_HEAD_ONLY");
    assert.equal(cxHead.detail.state, "failed");
    assert.equal(JSON.stringify(cxHead.detail).includes("PRIVATE_OLD_HEAD"), false);

    // 4) Codex 尾部真损坏：不得交付前序终帧且不泄露破损行
    const cxCorrupt = await runCase("dev-r502--codex", "BIG_TAIL_CORRUPT");
    assert.equal(cxCorrupt.detail.state, "failed");
    assert.equal(JSON.stringify(cxCorrupt.detail).includes("SHOULD_NOT_DELIVER"), false);
    assert.equal(JSON.stringify(cxCorrupt.detail).includes("PRIVATE_TAIL_CUT"), false);

    // 5) Claude >1.1MiB 无换行单行碎片内含伪造 result：必须失败
    const clSingle = await runCase("dev-r502--claude", "BIG_SINGLE_LINE");
    assert.equal(clSingle.detail.state, "failed");
    assert.equal(JSON.stringify(clSingle.detail).includes("PRIVATE_FAKE_SINGLE"), false);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R5-03 [ADV-02]: AgentDaemon 精确 65536B 行对齐截断淘汰工具/阶段帧后禁重试，且按轮隔离无副作用瞬态重试", async () => {
  const dir = mkTmp("ah-r5-03-");
  try {
    const codexSpec = findCliSpec("codex");
    const fakeCodex = writeExecutableNodeWrapper(
      dir,
      "codex",
      `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = Buffer.concat(chunks).toString("utf8");

function writeExactAlignedHead() {
  const prefix = JSON.stringify({ type: "thread.started", thread_id: "thr_exact_65536" }) + "\\n";
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const remain = 65536 - prefixBytes;
  const overhead = Buffer.byteLength(JSON.stringify({ type: "stats", p: "" }) + "\\n", "utf8");
  const line = JSON.stringify({ type: "stats", p: "a".repeat(remain - overhead) }) + "\\n";
  const out = prefix + line;
  if (Buffer.byteLength(out, "utf8") !== 65536) {
    throw new Error("head not exact 65536: " + Buffer.byteLength(out, "utf8"));
  }
  process.stdout.write(out);
}

function writeAlignedTail() {
  const failLine = JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }) + "\\n";
  const prefixPad = JSON.stringify({ type: "stats", p: "m".repeat(500) }) + "\\n";
  process.stdout.write(prefixPad);
  const targetTailBytes = 1048576;
  const overhead = Buffer.byteLength(JSON.stringify({ type: "stats", p: "" }) + "\\n", "utf8");
  let remain = targetTailBytes - Buffer.byteLength(failLine, "utf8");
  while (remain > 1024) {
    const chunkPayload = "b".repeat(1000);
    const line = JSON.stringify({ type: "stats", p: chunkPayload }) + "\\n";
    process.stdout.write(line);
    remain -= Buffer.byteLength(line, "utf8");
  }
  if (remain > overhead) {
    process.stdout.write(JSON.stringify({ type: "stats", p: "c".repeat(remain - overhead) }) + "\\n");
  } else if (remain > 0) {
    process.stdout.write("\\n".repeat(remain));
  }
  process.stdout.write(failLine);
}

if (input.includes("MODE_FILE_CHANGE")) {
  writeExactAlignedHead();
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "fc_1", type: "file_change", changes: [{ path: "/tmp/x" }] } }) + "\\n");
  writeAlignedTail();
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (input.includes("MODE_NESTED_TOOL")) {
  writeExactAlignedHead();
  process.stdout.write(JSON.stringify({ type: "assistant", parent_tool_use_id: "tu_p", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "Bash" }] } }) + "\\n");
  writeAlignedTail();
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (input.includes("MODE_COMMENTARY")) {
  writeExactAlignedHead();
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "c_1", type: "agent_message", phase: "commentary", text: "PRIVATE_STAGE_ALIGNED" } }) + "\\n");
  writeAlignedTail();
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (input.includes("MODE_CLEAN_503")) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_clean_503" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }) + "\\n");
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
}
`
    );

    // 先验证假进程确实在 65536B 处精确切在换行且无 corruptJsonl 偶然掩盖
    const rawCheck = await runDetachedCommand(
      `${shellQuote(fakeCodex)} exec --json -`,
      "MODE_FILE_CHANGE",
      15,
      dir
    );
    assert.ok(rawCheck.stdoutTruncation);
    assert.equal(rawCheck.stdoutTruncation.tailStartsAtLineBoundary, true);
    const parsedCheck = parseCliOutput(rawCheck.stdout, rawCheck.stderr, {
      outputMode: "jsonl",
      workerPlatform: "codex",
      stdoutTruncation: rawCheck.stdoutTruncation,
    });
    assert.equal(Boolean(parsedCheck.corruptJsonl), false, "行对齐截断下不应再靠 corruptJsonl 偶然掩盖");
    assert.equal(parsedCheck.sawTool, false, "中间 file_change 确实已被头尾窗口淘汰");

    const tasksQueue = [
      { id: "t_fc", text: "MODE_FILE_CHANGE" },
      { id: "t_nested", text: "MODE_NESTED_TOOL" },
      { id: "t_stage", text: "MODE_COMMENTARY" },
      { id: "t_clean", text: "MODE_CLEAN_503" },
    ];
    const failByTask = new Map();
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_r503",
      platform: "codex",
      command: codexSpec.command.replace("{bin}", shellQuote(fakeCodex)),
      cwd: dir,
      client: {
        pollAgent: async () => {
          const item = tasksQueue.shift();
          return item
            ? { tasks: [{ id: item.id, context_id: `ctx_${item.id}`, to_agent_id: "ag_r503", state: "submitted", input_text: item.text, messages: [] }] }
            : { tasks: [] };
        },
        claimTask: async (id) => ({
          task: {
            id,
            context_id: `ctx_${id}`,
            to_agent_id: "ag_r503",
            state: "working",
            claim_token: `ct_${id}`,
            input_text:
              id === "t_fc" ? "MODE_FILE_CHANGE"
                : id === "t_nested" ? "MODE_NESTED_TOOL"
                  : id === "t_stage" ? "MODE_COMMENTARY"
                    : "MODE_CLEAN_503",
            messages: [],
          },
        }),
        heartbeat: async () => ({ ok: true }),
        complete: async () => ({ ok: true }),
        fail: async (id, payload) => { failByTask.set(id, payload); return { ok: true }; },
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });

    for (let i = 0; i < 4; i++) await ad.runOnce();
    await ad.stop({ graceMs: 100 });

    assert.equal(failByTask.get("t_fc")?.retryable, false, "65536B 对齐淘汰 file_change 后禁止重试");
    assert.equal(failByTask.get("t_nested")?.retryable, false, "65536B 对齐淘汰嵌套工具后禁止重试");
    assert.equal(failByTask.get("t_stage")?.retryable, false, "65536B 对齐淘汰 commentary 阶段输出后禁止重试");
    assert.equal(JSON.stringify(failByTask.get("t_stage")).includes("PRIVATE_STAGE_ALIGNED"), false);
    assert.equal(failByTask.get("t_clean")?.retryable, true, "同实例下一轮无副作用瞬态 503 必须保持 retryable=true");
  } finally {
    rmTmp(dir);
  }
});

test("R6-01: createLineStreamer 与 runDetachedCommand 溢出信号覆盖同块/分片/CRLF 边界/EOF 与单参包装器", async () => {
  // 1) 同块溢出
  {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("a".repeat(1200) + "\nok\n", "utf8"));
    s.flush();
    assert.equal(ov, 1);
    assert.equal(s.hasOverflow(), true);
    assert.deepEqual(seen, [
      { len: 1024, truncated: true },
      { len: 2, truncated: false },
    ]);
  }

  // 2) 分片溢出 + 末尾 \r 不被剥离（确保丢弃 meta 时仍保持 maxLen）
  {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, tail: line.slice(-1), truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("b".repeat(600), "utf8"));
    s.push(Buffer.from("b".repeat(423) + "\r", "utf8"));
    assert.equal(ov, 0);
    s.push(Buffer.from("EXTRA", "utf8"));
    assert.equal(ov, 1);
    s.push(Buffer.from("\nend\n", "utf8"));
    s.flush();
    assert.deepEqual(seen, [
      { len: 1024, tail: "\r", truncated: true },
      { len: 3, tail: "d", truncated: false },
    ]);
  }

  // 3) 分片精确 CRLF 边界（恰好 maxLen + \r | \n）不得误报溢出
  {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("c".repeat(1024) + "\r", "utf8"));
    s.push(Buffer.from("\n", "utf8"));
    s.flush();
    assert.equal(ov, 0);
    assert.equal(s.hasOverflow(), false);
    assert.deepEqual(seen, [{ len: 1024, truncated: false }]);
  }

  // 4) 同块精确 CRLF 边界不得误报溢出
  {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("d".repeat(1024) + "\r\n", "utf8"));
    s.flush();
    assert.equal(ov, 0);
    assert.deepEqual(seen, [{ len: 1024, truncated: false }]);
  }

  // 5) 分片 maxLen + \r | X\n 以及 maxLen + \r | \r\n 均必须溢出
  for (const second of ["X\n", "\r\n"]) {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("e".repeat(1024) + "\r", "utf8"));
    s.push(Buffer.from(second, "utf8"));
    s.flush();
    assert.equal(ov, 1, `second=${JSON.stringify(second)} 必须触发溢出`);
    assert.deepEqual(seen, [{ len: 1024, truncated: true }]);
  }

  // 6) EOF 无换行溢出 & EOF 处多字节残缺补齐触发溢出
  {
    const seen = [];
    let ov = 0;
    const s = createLineStreamer((line, meta) => seen.push({ len: line.length, truncated: Boolean(meta?.truncated) }), {
      maxLineBytes: 1024,
      onOverflow: () => { ov += 1; },
    });
    s.push(Buffer.from("f".repeat(1024), "utf8"));
    s.push(Buffer.from([0xe4, 0xb8])); // 半个 UTF-8 字符，flush 时解码为 U+FFFD 触发溢出
    assert.equal(ov, 0);
    s.flush();
    assert.equal(ov, 1);
    assert.equal(s.hasOverflow(), true);
    assert.deepEqual(seen, [{ len: 1024, truncated: true }]);
  }

  // 7) 真实子进程 EOF 多字节溢出：runDetachedCommand 返回 stdoutLineOverflow=true 且单参包装器不丢失该信号
  const dir = mkTmp("ah-r6-01-");
  try {
    const script = path.join(dir, "eof-ov.mjs");
    fs.writeFileSync(
      script,
      `process.stdout.write(Buffer.concat([Buffer.alloc(262144, 0x61), Buffer.from([0xe4, 0xb8])]));\n`
    );
    let ovCb = 0;
    let wrappedSawLine = 0;
    const res = await runDetachedCommand(
      `${shellQuote(process.execPath)} ${shellQuote(script)}`,
      null,
      10,
      dir,
      null,
      {
        onStdoutLine: (_line) => { wrappedSawLine += 1; },
        onStdoutLineOverflow: () => { ovCb += 1; },
      }
    );
    assert.equal(res.code, 0);
    assert.equal(wrappedSawLine, 1);
    assert.equal(ovCb, 1);
    assert.equal(res.stdoutLineOverflow, true);
  } finally {
    rmTmp(dir);
  }
});

function makeLegacyNoReplayGuardClient(realClient) {
  const client = Object.create(realClient);
  client.syncDevice = async (deviceId, workers, deviceMeta, opts) => {
    const res = await realClient.syncDevice(deviceId, workers, deviceMeta, opts);
    if (!res || typeof res !== "object" || !res.hub_capabilities || typeof res.hub_capabilities !== "object") {
      return res;
    }
    const { replay_guard: _omitted, ...restCaps } = res.hub_capabilities;
    return { ...res, hub_capabilities: restCaps };
  };
  return client;
}

test("R6-02 [R5-OVERSIZE-01]: 两 daemon 超长行溢出阻断 retry/stale/resume_opt_in，不伪造进度，不误伤合法长结果与无副作用恢复", async () => {
  const dir = mkTmp("ah-r6-02-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invFile = path.join(dir, "inv.jsonl");

  const fakeCodex = writeExecutableNodeWrapper(
    dir,
    "codex",
    `
import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const mode = Buffer.concat(chunks).toString("utf8");
const args = process.argv.slice(2);
const isResume = args.includes("resume");
fs.appendFileSync(${JSON.stringify(invFile)}, JSON.stringify({ cli: "codex", mode: mode.trim(), isResume }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const pad = JSON.stringify({ type: "stats", p: "x".repeat(900) }) + "\\n";

if (mode.includes("STALE_OVERSIZE")) {
  if (!isResume) {
    out({ type: "thread.started", thread_id: "thr_prev" });
    out({ type: "turn.started" });
    out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "OK1" } });
    out({ type: "turn.completed" });
  } else {
    out({ type: "thread.started", thread_id: "thr_prev" });
    for (let i = 0; i < 100; i++) process.stdout.write(pad);
    out({ type: "item.completed", item: { id: "fc_st", type: "file_change", diff: "d".repeat(300000) } });
    for (let i = 0; i < 1200; i++) process.stdout.write(pad);
    process.stderr.write("thread thr_prev not found\\n");
    process.exitCode = 1;
  }
} else if (mode.includes("STALE_CLEAN")) {
  if (isResume) {
    out({ type: "thread.started", thread_id: "thr_prev" });
    out({ type: "turn.failed", error: { message: "thread thr_prev not found" } });
    process.stderr.write("thread thr_prev not found\\n");
    process.exitCode = 1;
  } else {
    out({ type: "thread.started", thread_id: "thr_fresh" });
    out({ type: "turn.started" });
    out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "RECOVERED_CLEAN" } });
    out({ type: "turn.completed" });
  }
} else if (mode.includes("STALE_WITH_STAGE")) {
  out({ type: "thread.started", thread_id: "thr_prev" });
  out({ type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "PRIVATE_STAGE_EVIDENCE" } });
  for (let i = 0; i < 1300; i++) process.stdout.write(pad);
  process.stderr.write("thread thr_prev not found\\n");
  process.exitCode = 1;
} else if (mode.includes("TOOL_350K_503")) {
  out({ type: "thread.started", thread_id: "thr_503_ov" });
  for (let i = 0; i < 100; i++) process.stdout.write(pad);
  out({ type: "item.completed", item: { id: "fc_drop", type: "file_change", payload: "a".repeat(350000), changes: [{ path: "/tmp/x" }] } });
  for (let i = 0; i < 1200; i++) process.stdout.write(pad);
  out({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } });
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (mode.includes("CLEAN_503")) {
  out({ type: "thread.started", thread_id: "thr_clean_503" });
  out({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } });
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (mode.includes("BIG_FINAL_350K")) {
  out({ type: "thread.started", thread_id: "thr_big_final" });
  out({ type: "turn.started" });
  out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "F".repeat(350000) } });
  out({ type: "turn.completed" });
} else if (mode.includes("BIG_TOOL_1200K_OK")) {
  out({ type: "thread.started", thread_id: "thr_big_tool_ok" });
  out({ type: "turn.started" });
  out({ type: "item.completed", item: { id: "fc_huge", type: "file_change", payload: "t".repeat(1200000) } });
  out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "AFTER_BIG_TOOL_OK" } });
  out({ type: "turn.completed" });
}
`
  );

  const fakeClaude = writeExecutableNodeWrapper(
    dir,
    "claude",
    `
import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const mode = Buffer.concat(chunks).toString("utf8");
const args = process.argv.slice(2);
const isResume = args.includes("--resume");
fs.appendFileSync(${JSON.stringify(invFile)}, JSON.stringify({ cli: "claude", mode: mode.trim(), isResume }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const pad = JSON.stringify({ type: "stats", p: "q".repeat(900) }) + "\\n";

if (mode.includes("BIG_FINAL_350K")) {
  out({ type: "system", subtype: "init", session_id: "cl_big_final", claude_code_version: "2.1.358" });
  out({ type: "result", subtype: "success", is_error: false, session_id: "cl_big_final", result: "C".repeat(350000) });
} else if (mode.includes("BIG_TOOL_350K_OK")) {
  out({ type: "system", subtype: "init", session_id: "cl_tool_ok", claude_code_version: "2.1.358" });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "z".repeat(350000) }] } });
  out({ type: "result", subtype: "success", is_error: false, session_id: "cl_tool_ok", result: "CL_AFTER_TOOL_OK" });
} else if (mode.includes("BIG_TOOL_350K_503")) {
  out({ type: "system", subtype: "init", session_id: "cl_tool_503", claude_code_version: "2.1.358" });
  for (let i = 0; i < 100; i++) process.stdout.write(pad);
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "z".repeat(350000) }] } });
  for (let i = 0; i < 1200; i++) process.stdout.write(pad);
  out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["HTTP 503 Service Unavailable"] });
  process.stderr.write("HTTP 503 Service Unavailable\\n");
  process.exitCode = 1;
} else if (mode.includes("STALE_LEGACY_CLEAN")) {
  if (isResume) {
    out({ type: "system", subtype: "init", session_id: "cl_stale_dead" });
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: cl_stale_dead" }] } });
    out({ type: "result", subtype: "error", is_error: true, session_id: "cl_stale_dead", result: "" });
    process.exitCode = 1;
  } else {
    out({ type: "system", subtype: "init", session_id: "cl_fresh_ok" });
    out({ type: "result", subtype: "success", is_error: false, session_id: "cl_fresh_ok", result: "CL_STALE_RECOVERED" });
  }
} else if (mode.includes("STALE_WITH_BIZ_STAGE")) {
  out({ type: "system", subtype: "init", session_id: "cl_stale_biz" });
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "已完成部分写入" }] } });
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: cl_stale_biz" }] } });
  out({ type: "result", subtype: "error", is_error: true, session_id: "cl_stale_biz", result: "" });
  process.exitCode = 1;
} else if (mode.includes("REPAIR_OVERSIZE")) {
  out({ type: "system", subtype: "init", session_id: "cl_rep_ov", claude_code_version: "2.1.358" });
  out({ type: "result", subtype: "success", is_error: false, session_id: "cl_rep_ov", result: "R".repeat(300000) });
}
`
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r6_02_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r6_02_tok" }).post("/api/v1/devices", { id: "dev-r602", name: "R602" });
    const cxSpec = findCliSpec("codex");
    const clSpec = findCliSpec("claude");
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: cxSpec.command.replace("{bin}", shellQuote(fakeCodex)),
        resume_command: cxSpec.resumeCommand.replace("{bin}", shellQuote(fakeCodex)),
        approval_policy: "never",
      },
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: clSpec.command.replace("{bin}", shellQuote(fakeClaude)),
        resume_command: clSpec.resumeCommand.replace("{bin}", shellQuote(fakeClaude)),
        approval_policy: "never",
      },
      {
        key: "claude-repair",
        name: "Claude Repair",
        platform: "claude-code",
        output_mode: "jsonl",
        // 非内置模板以触发 resume_opt_in，验证溢出后仍阻断自动 replay。
        command: `${shellQuote(fakeClaude)} -p --output-format stream-json --verbose`,
        resume_command: `${shellQuote(fakeClaude)} -p --output-format stream-json --verbose --resume {session}`,
        allow_schema_repair: true,
        approval_policy: "never",
      },
    ]);

    const realClient = new GatewayClient(rt.url, { token: reg.token });
    const singleArgRunner = (cmd, stdinText, timeoutSec, cwd, extraEnv, opts = {}) => {
      const origOnStdout = opts?.onStdoutLine;
      return runDetachedCommand(cmd, stdinText, timeoutSec, cwd, extraEnv, {
        ...opts,
        onStdoutLine: origOnStdout ? (line) => origOnStdout(line) : undefined,
      });
    };
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r602",
      hubUrl: rt.url,
      client: realClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      // 模拟包装器只透传单个 line 参数、丢弃 meta。
      runner: singleArgRunner,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const legacyDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r602",
      hubUrl: rt.url,
      client: makeLegacyNoReplayGuardClient(realClient),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: singleArgRunner,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await legacyDaemon.syncNow();

    const runOnDaemon = async (targetDaemon, to, inputText, { contextId, maxRetries = 2, params } = {}) => {
      fs.rmSync(invFile, { force: true });
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText, contextId, maxRetries, params }).tasks[0];
      await targetDaemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
      return { detail: rt.taskService.getTaskDetail(t.id), invs: readInvs(invFile) };
    };
    const runDevTask = (to, inputText, opts) => runOnDaemon(daemon, to, inputText, opts);
    const runLegacyDevTask = (to, inputText, opts) => runOnDaemon(legacyDaemon, to, inputText, opts);

    // 1) Codex stale_session + 300KB file_change 溢出：禁重建重跑，禁自动重试
    const rStaleT1 = await runDevTask("dev-r602--codex", "STALE_OVERSIZE_1", { contextId: "ctx_ov_stale" });
    assert.equal(rStaleT1.detail.state, "completed");
    assert.equal(rStaleT1.invs.length, 1);
    const rStaleT2 = await runDevTask("dev-r602--codex", "STALE_OVERSIZE_2", { contextId: "ctx_ov_stale" });
    assert.equal(rStaleT2.detail.state, "failed");
    assert.equal(rStaleT2.invs.length, 1, "溢出后禁止 stale_session 重建重跑");
    assert.equal(rStaleT2.invs[0].isResume, true);
    assert.equal(rStaleT2.detail.retry_count, 0);
    const cpStale = JSON.parse(fs.readFileSync(path.join(devDir, "runs", rStaleT2.detail.id, "checkpoint.json"), "utf8"));
    assert.equal(cpStale.recent_stages.some((s) => s.stage === "tool_use" || s.stage === "tool_result"), false, "溢出不得伪造工具进度");

    // 2) Codex 350KB file_change + 503（经单参包装器）：禁止 retryable=true
    const r503Ov = await runDevTask("dev-r602--codex", "TOOL_350K_503", { maxRetries: 2 });
    assert.equal(r503Ov.detail.state, "failed");
    assert.equal(r503Ov.detail.retry_count, 0);
    assert.equal(r503Ov.invs.length, 1);

    // 3) Claude 350KB tool_result + 503（经单参包装器）：禁止 retryable=true
    const cl503Ov = await runDevTask("dev-r602--claude", "BIG_TOOL_350K_503", { maxRetries: 2 });
    assert.equal(cl503Ov.detail.state, "failed");
    assert.equal(cl503Ov.detail.retry_count, 0);
    assert.equal(cl503Ov.invs.length, 1);

    // 4) 旧 Hub 兼容模式：Codex 无副作用 503 必须保持 retryable=true（任务重回 submitted）
    const rClean503 = await runLegacyDevTask("dev-r602--codex", "CLEAN_503", { maxRetries: 2 });
    assert.equal(rClean503.detail.state, "submitted");
    assert.equal(rClean503.detail.retry_count, 1);
    // 配对验证 PR5 真新 Hub：受保护任务严禁自动重排
    const rClean503New = await runDevTask("dev-r602--codex", "CLEAN_503", { maxRetries: 2 });
    assert.equal(rClean503New.detail.state, "failed");
    assert.equal(rClean503New.detail.retry_count, 0);
    assert.equal(rClean503New.invs.length, 1);

    // 5) 合法 350KB final_answer / result（经单参包装器）：必须完整 completed
    const cxBigFinal = await runDevTask("dev-r602--codex", "BIG_FINAL_350K");
    assert.equal(cxBigFinal.detail.state, "completed");
    assert.equal(cxBigFinal.detail.receipt?.text, "F".repeat(350000));
    const clBigFinal = await runDevTask("dev-r602--claude", "BIG_FINAL_350K");
    assert.equal(clBigFinal.detail.state, "completed");
    assert.equal(clBigFinal.detail.receipt?.text, "C".repeat(350000));

    // 6) 正常 1.2MB (Codex) 与 350KB (Claude) 大工具后有效终态：必须 completed
    const cxBigToolOk = await runDevTask("dev-r602--codex", "BIG_TOOL_1200K_OK");
    assert.equal(cxBigToolOk.detail.state, "completed");
    assert.equal(cxBigToolOk.detail.receipt?.text, "AFTER_BIG_TOOL_OK");
    const clBigToolOk = await runDevTask("dev-r602--claude", "BIG_TOOL_350K_OK");
    assert.equal(clBigToolOk.detail.state, "completed");
    assert.equal(clBigToolOk.detail.receipt?.text, "CL_AFTER_TOOL_OK");

    // 7) 旧 Hub 兼容模式：Codex 首帧无业务 stale 恢复成功；新 Hub 禁自动重建重跑；有完整阶段证据则禁止 stale 重跑
    legacyDaemon.sessionStore.save("ctx_cx_stale_clean", "codex", { sessionId: "thr_prev", taskId: "prev" });
    const cxStaleClean = await runLegacyDevTask("dev-r602--codex", "STALE_CLEAN", { contextId: "ctx_cx_stale_clean" });
    assert.equal(cxStaleClean.detail.state, "completed");
    assert.equal(cxStaleClean.detail.receipt?.text, "RECOVERED_CLEAN");
    assert.equal(cxStaleClean.invs.length, 2);

    daemon.sessionStore.save("ctx_cx_stale_clean_new", "codex", { sessionId: "thr_prev", taskId: "prev" });
    const cxStaleCleanNew = await runDevTask("dev-r602--codex", "STALE_CLEAN", { contextId: "ctx_cx_stale_clean_new" });
    assert.equal(cxStaleCleanNew.detail.state, "failed");
    assert.equal(cxStaleCleanNew.detail.retry_count, 0);
    assert.equal(cxStaleCleanNew.invs.length, 1);

    daemon.sessionStore.save("ctx_cx_stale_stage", "codex", { sessionId: "thr_prev", taskId: "prev" });
    const cxStaleStage = await runDevTask("dev-r602--codex", "STALE_WITH_STAGE", { contextId: "ctx_cx_stale_stage" });
    assert.equal(cxStaleStage.detail.state, "failed");
    assert.equal(cxStaleStage.invs.length, 1);
    assert.equal(JSON.stringify(cxStaleStage.detail).includes("PRIVATE_STAGE_EVIDENCE"), false);

    // 8) 旧 Hub 兼容模式：Claude 旧格式首帧无业务 stale 恢复成功；新 Hub 禁自动重建重跑；有业务 assistant 阶段输出则禁止 stale 重跑
    legacyDaemon.sessionStore.save("ctx_cl_stale_clean", "claude", { sessionId: "cl_stale_dead", taskId: "prev" });
    const clStaleClean = await runLegacyDevTask("dev-r602--claude", "STALE_LEGACY_CLEAN", { contextId: "ctx_cl_stale_clean" });
    assert.equal(clStaleClean.detail.state, "completed");
    assert.equal(clStaleClean.detail.receipt?.text, "CL_STALE_RECOVERED");
    assert.equal(clStaleClean.invs.length, 2);

    daemon.sessionStore.save("ctx_cl_stale_clean_new", "claude", { sessionId: "cl_stale_dead", taskId: "prev" });
    const clStaleCleanNew = await runDevTask("dev-r602--claude", "STALE_LEGACY_CLEAN", { contextId: "ctx_cl_stale_clean_new" });
    assert.equal(clStaleCleanNew.detail.state, "failed");
    assert.equal(clStaleCleanNew.detail.retry_count, 0);
    assert.equal(clStaleCleanNew.invs.length, 1);

    daemon.sessionStore.save("ctx_cl_stale_biz", "claude", { sessionId: "cl_stale_biz", taskId: "prev" });
    const clStaleBiz = await runDevTask("dev-r602--claude", "STALE_WITH_BIZ_STAGE", { contextId: "ctx_cl_stale_biz" });
    assert.equal(clStaleBiz.detail.state, "failed");
    assert.equal(clStaleBiz.invs.length, 1);
    assert.equal(JSON.stringify(clStaleBiz.detail).includes("已完成部分写入"), false);

    // 9) allow_schema_repair (resume_opt_in) 在严格流溢出后禁止二次重放
    const repOv = await runDevTask("dev-r602--claude-repair", "REPAIR_OVERSIZE", {
      params: {
        receipt_schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    });
    assert.equal(repOv.detail.state, "failed");
    assert.equal(repOv.invs.length, 1, "溢出后禁止 resume_opt_in 自动重放");

    // 10) AgentDaemon 同步验证：350KB 溢出 + 503（经单参包装器）禁重试；无副作用 503 保持 retryable=true；合法 350KB final 成功
    const runAgentCase = async (platform, bin, mode) => {
      fs.rmSync(invFile, { force: true });
      let failPayload = null;
      let completePayload = null;
      const spec = findCliSpec(platform === "codex" ? "codex" : "claude");
      const ad = new AgentDaemon({
        configDir: dir,
        agentId: `ag_${platform}`,
        platform,
        command: spec.command.replace("{bin}", shellQuote(bin)),
        cwd: dir,
        runner: (cmd, stdinText, timeoutSec, cwd, extraEnv, opts = {}) => {
          const origOnStdout = opts?.onStdoutLine;
          return runDetachedCommand(cmd, stdinText, timeoutSec, cwd, extraEnv, {
            ...opts,
            onStdoutLine: origOnStdout ? (line) => origOnStdout(line) : undefined,
          });
        },
        client: {
          pollAgent: async () => ({
            tasks: [{ id: `t_${mode}`, context_id: `c_${mode}`, to_agent_id: `ag_${platform}`, state: "submitted", input_text: mode, messages: [] }],
          }),
          claimTask: async () => ({
            task: { id: `t_${mode}`, context_id: `c_${mode}`, to_agent_id: `ag_${platform}`, state: "working", claim_token: "ct", input_text: mode, messages: [] },
          }),
          heartbeat: async () => ({ ok: true }),
          complete: async (_id, payload) => { completePayload = payload; return { ok: true }; },
          fail: async (_id, payload) => { failPayload = payload; return { ok: true }; },
        },
        logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      });
      await ad.runOnce();
      await ad.stop({ graceMs: 100 });
      return { failPayload, completePayload, invs: readInvs(invFile) };
    };

    const adOv = await runAgentCase("codex", fakeCodex, "TOOL_350K_503");
    assert.equal(adOv.failPayload?.retryable, false);
    assert.equal(adOv.invs.length, 1);

    const adClean = await runAgentCase("codex", fakeCodex, "CLEAN_503");
    assert.equal(adClean.failPayload?.retryable, true);

    const adBigFinal = await runAgentCase("claude-code", fakeClaude, "BIG_FINAL_350K");
    assert.equal(adBigFinal.completePayload?.text, "C".repeat(350000));
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R6-03: 被省略早期/中段错误、损坏 JSON、跨协议帧与迟到终帧在两 daemon 长短流结果一致且不泄漏不重放", async () => {
  const dir = mkTmp("ah-r6-03-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invFile = path.join(dir, "inv.jsonl");

  const mock = path.join(dir, "stream-mock.mjs");
  fs.writeFileSync(
    mock,
    `
import fs from "node:fs";
let input = "";
for await (const c of process.stdin) input += c;
const cli = process.argv[2];
fs.appendFileSync(${JSON.stringify(invFile)}, JSON.stringify({ cli, input: input.trim() }) + "\\n");
const out = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const codex = cli === "codex";
const longMode = input.includes("LONG");
const earlyOnly = input.includes("EARLY_HEAD");
const prePad = earlyOnly ? 0 : 120;
const postPad = longMode ? 1650 : 2;

if (input.includes("PRETTY_SINGLE")) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "PRETTY_OK" }, null, 2) + "\\n");
  process.exit(0);
}
if (input.includes("DROID_OK")) {
  out({ type: "completion", is_error: false, finalText: "DROID_GOOD" });
  process.exit(0);
}

out(codex ? { type: "thread.started", thread_id: "thr_r6" } : { type: "system", subtype: "init", session_id: "cl_r6" });
if (codex) out({ type: "turn.started" });
for (let i = 0; i < prePad; i++) out({ type: "stats", payload: "填".repeat(299) });
if (input.includes("CASE_foreign")) out({ type: "run_result", result: "BAD_TAIL" });
if (input.includes("CASE_broken")) process.stdout.write('{"type":"error","message":"BAD_TAIL\\n');
if (input.includes("CASE_nested")) out({ type: "result", subtype: "error_during_execution", parent_tool_use_id: "tool", is_error: true, errors: ["BAD_TAIL"] });
if (input.includes("CASE_early-error")) out(codex ? { type: "turn.failed", error: { message: "BAD_TAIL" } } : { type: "result", subtype: "error_during_execution", is_error: true, errors: ["BAD_TAIL"] });
if (input.includes("CASE_nonreconnect")) out({ type: "error", message: "BAD_TAIL" });
if (input.includes("CASE_reconnect")) out({ type: "error", message: "Reconnecting..." });
if (input.includes("CASE_late_setup")) {
  out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "OLD_OK" } });
  out({ type: "turn.completed" });
}
for (let i = 0; i < postPad; i++) out({ type: "stats", payload: "填".repeat(299) });
if (codex) {
  out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "GOOD" } });
  out({ type: "turn.completed" });
} else {
  out({ type: "result", subtype: "success", result: "GOOD" });
}
if (input.includes("CASE_bad-end")) process.stdout.write('{"type":"error","message":"BAD_TAIL');
`
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r6_03_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r6_03_tok" }).post("/api/v1/devices", { id: "dev-r603", name: "R603" });
    saveWorkersJson(devDir, [
      ...["claude", "codex"].map((key) => ({
        key,
        platform: findCliSpec(key).platform,
        name: key,
        cwd: dir,
        command: [process.execPath, mock, key].map(shellQuote).join(" "),
        approval_policy: "never",
        output_mode: "jsonl",
      })),
      {
        key: "droid",
        platform: "droid",
        name: "droid",
        cwd: dir,
        command: [process.execPath, mock, "droid"].map(shellQuote).join(" "),
        approval_policy: "never",
        output_mode: "jsonl",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r603",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const cases = [
      ["early-error", "failed", false],
      ["foreign", "failed", false],
      ["broken", "failed", false],
      ["nested", "completed", true],
      ["good-end", "completed", true],
      ["bad-end", "failed", false],
    ];

    for (const cli of ["claude", "codex"]) {
      for (const [name, expState, expGood] of cases) {
        const results = {};
        for (const mode of ["SHORT", "LONG"]) {
          fs.rmSync(invFile, { force: true });
          const to = `dev-r603--${cli}`;
          const t = rt.taskService.dispatchTasks({
            fromNode: "owner",
            to,
            inputText: `CASE_${name} ${mode}`,
            maxRetries: 2,
          }).tasks[0];
          await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
          const detail = rt.taskService.getTaskDetail(t.id);
          const invs = readInvs(invFile);
          assert.equal(invs.length, 1, `${cli} ${name} ${mode}: 必须仅执行 1 次`);
          assert.equal(detail.state, expState, `${cli} ${name} ${mode}: state`);
          assert.equal(detail.receipt?.text === "GOOD", expGood, `${cli} ${name} ${mode}: receipt=GOOD`);
          assert.equal(JSON.stringify(detail).includes("BAD_TAIL"), false, `${cli} ${name} ${mode}: 不得泄漏 BAD_TAIL`);
          assert.equal(detail.retry_count, 0, `${cli} ${name} ${mode}: 不得自动重试`);
          results[mode] = { state: detail.state, good: detail.receipt?.text === "GOOD" };
        }
        assert.deepEqual(results.LONG, results.SHORT, `${cli} ${name}: 长短流结果必须一致`);
      }

      // 头部（无 prePad）early-error 长流同样必须失败
      fs.rmSync(invFile, { force: true });
      const tHead = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: `dev-r603--${cli}`,
        inputText: "CASE_early-error EARLY_HEAD LONG",
        maxRetries: 2,
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tHead.id, { claimant: `dev-r603--${cli}` }));
      const dHead = rt.taskService.getTaskDetail(tHead.id);
      assert.equal(dHead.state, "failed", `${cli} EARLY_HEAD LONG 必须 failed`);
      assert.equal(JSON.stringify(dHead).includes("BAD_TAIL"), false);
      assert.equal(readInvs(invFile).length, 1);

      // 非重连 error：Codex turn.completed 不可清除；Claude 沿用既有契约（仅 result.is_error/error_* 为致命，长短流保持一致）。
      const tNonRec = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: `dev-r603--${cli}`,
        inputText: "CASE_nonreconnect LONG",
        maxRetries: 2,
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tNonRec.id, { claimant: `dev-r603--${cli}` }));
      const tNonRecShort = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: `dev-r603--${cli}`,
        inputText: "CASE_nonreconnect SHORT",
        maxRetries: 2,
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tNonRecShort.id, { claimant: `dev-r603--${cli}` }));
      const dNonRecLong = rt.taskService.getTaskDetail(tNonRec.id);
      const dNonRecShort = rt.taskService.getTaskDetail(tNonRecShort.id);
      assert.equal(dNonRecLong.state, dNonRecShort.state, `${cli} nonreconnect 长短流状态必须一致`);
      if (cli === "codex") {
        assert.equal(dNonRecLong.state, "failed");
        assert.equal(JSON.stringify(dNonRecLong).includes("BAD_TAIL"), false);
      } else {
        assert.equal(dNonRecLong.state, "completed");
        assert.equal(dNonRecLong.receipt?.text, "GOOD");
      }

      const tRec = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: `dev-r603--${cli}`,
        inputText: "CASE_reconnect LONG",
        maxRetries: 2,
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tRec.id, { claimant: `dev-r603--${cli}` }));
      const dRec = rt.taskService.getTaskDetail(tRec.id);
      assert.equal(dRec.state, "completed");
      assert.equal(dRec.receipt?.text, "GOOD");
    }

    // Codex 省略前已完成 turn.completed，尾窗再出现迟到 final_answer 必须 failed
    const tLate = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r603--codex",
      inputText: "CASE_late_setup LONG",
      maxRetries: 2,
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tLate.id, { claimant: "dev-r603--codex" }));
    assert.equal(rt.taskService.getTaskDetail(tLate.id).state, "failed");

    // 独立美化单 JSON 对象（Claude）与非严格其他 CLI（droid）保持原行为
    const tPretty = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r603--claude", inputText: "PRETTY_SINGLE" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tPretty.id, { claimant: "dev-r603--claude" }));
    const dPretty = rt.taskService.getTaskDetail(tPretty.id);
    assert.equal(dPretty.state, "completed");
    assert.equal(dPretty.receipt?.text, "PRETTY_OK");

    const tDroid = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r603--droid", inputText: "DROID_OK" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tDroid.id, { claimant: "dev-r603--droid" }));
    const dDroid = rt.taskService.getTaskDetail(tDroid.id);
    assert.equal(dDroid.state, "completed");
    assert.equal(dDroid.receipt?.text, "DROID_GOOD");

    // AgentDaemon 覆盖：同一套早/中段错误、损坏、跨协议与 nested/good-end 长流
    for (const cli of ["claude", "codex"]) {
      const platform = findCliSpec(cli).platform;
      for (const [name, expOk, expGood] of [
        ["early-error", false, false],
        ["foreign", false, false],
        ["broken", false, false],
        ["nested", true, true],
        ["good-end", true, true],
        ["bad-end", false, false],
      ]) {
        fs.rmSync(invFile, { force: true });
        let completed = null;
        let failed = null;
        const ad = new AgentDaemon({
          configDir: dir,
          agentId: `ag_${cli}`,
          platform,
          command: [
            shellQuote(process.execPath),
            shellQuote(mock),
            shellQuote(cli),
            ...(cli === "claude" ? ["--output-format", "stream-json"] : ["--json"]),
          ].join(" "),
          cwd: dir,
          client: {
            pollAgent: async () => ({
              tasks: [{ id: `ta_${cli}_${name}`, context_id: `ca_${cli}`, to_agent_id: `ag_${cli}`, state: "submitted", input_text: `CASE_${name} LONG`, messages: [] }],
            }),
            claimTask: async () => ({
              task: { id: `ta_${cli}_${name}`, context_id: `ca_${cli}`, to_agent_id: `ag_${cli}`, state: "working", claim_token: "ct", input_text: `CASE_${name} LONG`, messages: [] },
            }),
            heartbeat: async () => ({ ok: true }),
            complete: async (_id, p) => { completed = p; return { ok: true }; },
            fail: async (_id, p) => { failed = p; return { ok: true }; },
          },
          logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
        });
        await ad.runOnce();
        await ad.stop({ graceMs: 100 });
        assert.equal(readInvs(invFile).length, 1, `AgentDaemon ${cli} ${name}: 仅执行 1 次`);
        assert.equal(Boolean(completed), expOk, `AgentDaemon ${cli} ${name}: complete`);
        assert.equal(completed?.text === "GOOD", expGood, `AgentDaemon ${cli} ${name}: GOOD`);
        assert.equal(JSON.stringify({ completed, failed }).includes("BAD_TAIL"), false, `AgentDaemon ${cli} ${name}: 不得泄漏`);
        if (!expOk) assert.equal(failed?.retryable, false, `AgentDaemon ${cli} ${name}: retryable=false`);
      }
    }

    // 有界状态机 O(1) 内存检查：喂入 2000 帧后 snapshot 不保存原始帧或大文本
    const bounded = createEventStreamState({ outputMode: "jsonl", workerPlatform: "codex", retainDetails: false });
    for (let i = 0; i < 2000; i++) {
      bounded.pushLine(JSON.stringify({ type: "stats", payload: "m".repeat(1000) }));
    }
    bounded.pushLine(JSON.stringify({ type: "turn.failed", error: { message: "x".repeat(5000) } }));
    const snap = bounded.snapshot();
    assert.equal(snap.isError, true);
    assert.ok(snap.errorText.length <= 512);
    assert.ok(JSON.stringify(snap).length < 1500);
    // 确认 parseCliOutput 本身对单对象/数组行为不受影响
    assert.equal(parseCliOutput(JSON.stringify({ type: "completion", finalText: "OK" }), { outputMode: "jsonl", workerPlatform: "droid" }).text, "OK");
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R7-01: 严格 Claude/Codex 冷执行 4MiB 单行完整解析、硬上限 fail closed（含单参包装器）与半行防误判", async () => {
  const binDir = mkTmp("ah-r7-01-bin-");
  const invFile = path.join(binDir, "inv.jsonl");
  const mockSrc = `
import fs from "node:fs";
let input = "";
for await (const c of process.stdin) input += c;
const cli = process.argv[2];
const codex = cli === "codex";
const args = process.argv.slice(3);
const isResume = args.includes("resume") || args.includes("--resume");
fs.appendFileSync(${JSON.stringify(invFile)}, JSON.stringify({ cli, isResume, mode: input.trim().slice(0, 64) }) + "\\n");
const w = async (s) => { if (!process.stdout.write(s)) await new Promise((r) => process.stdout.once("drain", r)); };
const out = (o) => w(JSON.stringify(o) + "\\n");
const pad = JSON.stringify({ type: "stats", payload: "填".repeat(299) }) + "\\n";
const HUGE = "BAD_TAIL".repeat(44000);

await out(codex ? { type: "thread.started", thread_id: "thr_r7" } : { type: "system", subtype: "init", session_id: "cl_r7" });
if (codex) await out({ type: "turn.started" });

if (input.includes("A8_RECONNECT_350K_FINAL")) {
  await out({ type: "error", message: "Reconnecting..." });
  if (codex) {
    await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "F".repeat(350000) } });
    await out({ type: "turn.completed" });
  } else {
    await out({ type: "result", subtype: "success", is_error: false, result: "C".repeat(350000) });
  }
} else if (input.includes("A7_LATE_350K_FINAL")) {
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "OLD_OK" } });
  await out({ type: "turn.completed" });
  for (let i = 0; i < 1650; i++) await w(pad);
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "L".repeat(350000) } });
  await out({ type: "turn.completed" });
} else if (input.includes("HARD_AT_LIMIT") || input.includes("HARD_OVER_LIMIT")) {
  for (let i = 0; i < 120; i++) await w(pad);
  const n = ${WARM_STDOUT_MAX_LINE_BYTES} + (input.includes("OVER") ? 1 : 0);
  const frame = { type: "stats", payload: "" };
  frame.payload = "a".repeat(n - JSON.stringify(frame).length);
  await out(frame);
  for (let i = 0; i < 1650; i++) await w(pad);
  await out(codex ? { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "GOOD" } } : { type: "result", subtype: "success", result: "GOOD" });
  if (codex) await out({ type: "turn.completed" });
} else if (input.includes("HARD_OVER_BROKEN")) {
  for (let i = 0; i < 120; i++) await w(pad);
  await w('{"type":"error","message":"BAD_TAIL' + "z".repeat(4300000) + "\\n");
  for (let i = 0; i < 1650; i++) await w(pad);
  await out(codex ? { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "GOOD" } } : { type: "result", subtype: "success", result: "GOOD" });
  if (codex) await out({ type: "turn.completed" });
} else if (input.includes("HARD_OVER_STALE")) {
  const frame = { type: "stats", payload: "" };
  frame.payload = "s".repeat(${WARM_STDOUT_MAX_LINE_BYTES} + 100 - JSON.stringify(frame).length);
  await out(frame);
  process.stderr.write("thread thr_prev not found\\nno conversation found with session ID: thr_prev\\n");
  process.exitCode = 1;
} else {
  for (let i = 0; i < 120; i++) await w(pad);
  if (input.includes("A1_HUGE_EARLY_ERROR")) {
    await out(codex ? { type: "turn.failed", error: { message: HUGE } } : { type: "result", subtype: "error_during_execution", is_error: true, errors: [HUGE] });
  } else if (input.includes("A2_HUGE_FOREIGN")) {
    await out({ type: "run_result", result: HUGE });
  } else if (input.includes("A3_HUGE_BROKEN")) {
    await w('{"type":"error","message":"' + HUGE + "\\n");
  } else if (input.includes("A3B_HUGE_BROKEN_STATS")) {
    await w('{"type":"stats","payload":"' + HUGE + "\\n");
  } else if (input.includes("A4_HUGE_ERROR_META_AFTER")) {
    await out(codex ? { error: { message: HUGE }, type: "turn.failed" } : { errors: [HUGE], type: "result", subtype: "error_during_execution", is_error: true });
  } else if (input.includes("A5_HUGE_FOREIGN_META_AFTER")) {
    await out({ result: HUGE, type: "run_result" });
  } else if (input.includes("A6A_HUGE_NESTED_BEFORE")) {
    await out({ type: "result", subtype: "error_during_execution", parent_tool_use_id: "tool_1", is_error: true, errors: [HUGE] });
  } else if (input.includes("A6B_HUGE_NESTED_AFTER")) {
    await out({ type: "result", subtype: "error_during_execution", is_error: true, errors: [HUGE], parent_tool_use_id: "tool_1" });
  } else if (input.includes("A9_LEGIT_BIG_TOOL_12M")) {
    await out(codex
      ? { type: "item.completed", item: { id: "fc_12m", type: "file_change", diff: "D".repeat(1200000) } }
      : { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_12m", content: "T".repeat(1200000) }] } });
  }
  for (let i = 0; i < 1650; i++) await w(pad);
  await out(codex ? { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "GOOD" } } : { type: "result", subtype: "success", result: "GOOD" });
  if (codex) await out({ type: "turn.completed" });
}
`;
  const mockPath = path.join(binDir, "mock-r7.mjs");
  fs.writeFileSync(mockPath, mockSrc, "utf8");

  const workers = ["claude", "codex"].map((key) => ({
    key,
    name: key,
    platform: findCliSpec(key).platform,
    output_mode: "jsonl",
    command: [process.execPath, mockPath, key].map(shellQuote).join(" "),
    resume_command: [process.execPath, mockPath, key, key === "codex" ? "resume" : "--resume", "{session}"].map(shellQuote).join(" "),
    approval_policy: "never",
  }));

  // 模拟单参包装器：只转发 line、丢弃 meta 与 onStdoutLineOverflow，且剔除 res.stdoutLineOverflow。
  const stripMetaRunner = async (cmd, stdinText, timeoutSec, cwd, extraEnv, opts = {}) => {
    const orig = opts?.onStdoutLine;
    const res = await runDetachedCommand(cmd, stdinText, timeoutSec, cwd, extraEnv, {
      ...opts,
      onStdoutLine: orig ? (line) => orig(line) : undefined,
      onStdoutLineOverflow: undefined,
    });
    const { stdoutLineOverflow: _drop, ...rest } = res;
    return rest;
  };

  try {
    await withHubAndDaemon("ah-r7-01-", workers, { runner: stripMetaRunner }, async ({ rt, daemon }) => {
      const runDev = async (cli, mode, { contextId } = {}) => {
        fs.rmSync(invFile, { force: true });
        const to = `dev-r7--${cli}`;
        const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, contextId, inputText: mode, maxRetries: 2 }).tasks[0];
        await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
        const d = rt.taskService.getTaskDetail(t.id);
        return { d, invs: readJsonl(invFile) };
      };

      const matrix = [
        ["A1_HUGE_EARLY_ERROR", "failed"],
        ["A2_HUGE_FOREIGN", "failed"],
        ["A3_HUGE_BROKEN", "failed"],
        ["A3B_HUGE_BROKEN_STATS", "failed"],
        ["A4_HUGE_ERROR_META_AFTER", "failed"],
        ["A5_HUGE_FOREIGN_META_AFTER", "failed"],
        ["A6A_HUGE_NESTED_BEFORE", "completed"],
        ["A6B_HUGE_NESTED_AFTER", "completed"],
        ["A9_LEGIT_BIG_TOOL_12M", "completed"],
        ["A8_RECONNECT_350K_FINAL", "completed"],
        ["HARD_AT_LIMIT", "completed"],
        ["HARD_OVER_LIMIT", "failed"],
        ["HARD_OVER_BROKEN", "failed"],
      ];
      for (const cli of ["claude", "codex"]) {
        for (const [mode, expState] of matrix) {
          const { d, invs } = await runDev(cli, mode);
          assert.equal(invs.length, 1, `${cli} ${mode}: 仅执行 1 次`);
          assert.equal(d.state, expState, `${cli} ${mode}: state`);
          assert.equal(d.retry_count, 0, `${cli} ${mode}: 禁重试`);
          assert.equal(JSON.stringify(d).includes("BAD_TAIL"), false, `${cli} ${mode}: 禁泄露 BAD_TAIL`);
          if (mode === "A8_RECONNECT_350K_FINAL") {
            assert.equal((d.receipt?.text || "").length, 350000);
          } else if (expState === "completed") {
            assert.equal(d.receipt?.text, "GOOD");
          } else {
            assert.notEqual(d.receipt?.text, "GOOD");
          }
        }
      }

      // Codex 迟到 350K final_answer 必须失败
      const late = await runDev("codex", "A7_LATE_350K_FINAL");
      assert.equal(late.d.state, "failed");
      assert.equal(late.invs.length, 1);

      // 硬上限溢出 + stale_session 报错文案：禁止 stale 重建重跑
      for (const cli of ["claude", "codex"]) {
        daemon.sessionStore.save(`ctx_ov_stale_${cli}`, cli, { sessionId: "thr_prev", taskId: "prev" });
        const st = await runDev(cli, "HARD_OVER_STALE", { contextId: `ctx_ov_stale_${cli}` });
        assert.equal(st.d.state, "failed", `${cli} HARD_OVER_STALE 必须 failed`);
        assert.equal(st.invs.length, 1, `${cli} HARD_OVER_STALE 禁 stale 重建`);
        assert.equal(st.invs[0].isResume, true);
        assert.equal(st.d.retry_count, 0);
      }

      // AgentDaemon 同口径验收（含单参包装器丢弃 meta/overflow）
      for (const cli of ["claude", "codex"]) {
        for (const [mode, expOk] of [
          ["A1_HUGE_EARLY_ERROR", false],
          ["A3_HUGE_BROKEN", false],
          ["HARD_OVER_LIMIT", false],
          ["HARD_AT_LIMIT", true],
          ["A8_RECONNECT_350K_FINAL", true],
        ]) {
          fs.rmSync(invFile, { force: true });
          let comp = null;
          let fail = null;
          const ad = new AgentDaemon({
            configDir: binDir,
            agentId: `ag_r7_${cli}`,
            platform: findCliSpec(cli).platform,
            command: [
              shellQuote(process.execPath),
              shellQuote(mockPath),
              shellQuote(cli),
              ...(cli === "claude" ? ["--output-format", "stream-json"] : ["--json"]),
            ].join(" "),
            cwd: binDir,
            runner: stripMetaRunner,
            client: {
              pollAgent: async () => ({
                tasks: [{ id: `ta_${cli}_${mode}`, context_id: `ca_${cli}`, to_agent_id: `ag_r7_${cli}`, state: "submitted", input_text: mode, messages: [] }],
              }),
              claimTask: async () => ({
                task: { id: `ta_${cli}_${mode}`, context_id: `ca_${cli}`, to_agent_id: `ag_r7_${cli}`, state: "working", claim_token: "ct", input_text: mode, messages: [] },
              }),
              heartbeat: async () => ({ ok: true }),
              complete: async (_id, p) => { comp = p; return { ok: true }; },
              fail: async (_id, p) => { fail = p; return { ok: true }; },
            },
            logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
          });
          await ad.runOnce();
          await ad.stop({ graceMs: 100 });
          assert.equal(readJsonl(invFile).length, 1, `AgentDaemon ${cli} ${mode}: 仅执行 1 次`);
          assert.equal(Boolean(comp), expOk, `AgentDaemon ${cli} ${mode}: complete`);
          if (expOk && mode === "A8_RECONNECT_350K_FINAL") assert.equal(comp?.text?.length, 350000);
          if (!expOk) assert.equal(fail?.retryable, false, `AgentDaemon ${cli} ${mode}: retryable=false`);
        }
      }
    });

    // header/tail 截断 + 半行内层伪造 JSON + 尾无换行：新 4MiB 上限下仍不得误判交付
    const cap = createBoundedCapture(64, 160);
    cap.push(Buffer.from(
      '{"type":"result","subtype":"success","result":"OLD_HEAD"}\n' +
      "中".repeat(20) +
      "x".repeat(200) +
      '{"noise":{"type":"result","subtype":"success","result":"FAKE_INNER"}}\n' +
      '{"type":"stats","ok":true}\n',
      "utf8"
    ));
    const snap = cap.snapshot();
    const st = createEventStreamState({
      outputMode: "jsonl",
      workerPlatform: "claude-code",
      retainDetails: false,
      maxLineBytes: WARM_STDOUT_MAX_LINE_BYTES,
    });
    const resolvedTail = resolveStrictStreamResult(st, { stdout: snap.text, stderr: "", stdoutTruncation: snap.truncation }, {
      outputMode: "jsonl",
      workerPlatform: "claude-code",
      stdoutTruncation: snap.truncation,
    });
    assert.equal(resolvedTail.hasFinalResult, false);
    assert.equal(resolvedTail.text, "");
  } finally {
    rmTmp(binDir);
  }
});

test("PR1-BOUNDS-PARITY: >1MiB 单终稿安全失败、长短流 commentary 淘汰一致、lateFinalAnswer 持续拦截与多字节 4M UTF-16 精确边界", async () => {
  const dir = mkTmp("ah-pr1-bounds-parity-");
  const invFile = path.join(dir, "inv.jsonl");
  const mock = path.join(dir, "mock-parity.mjs");
  fs.writeFileSync(
    mock,
    `
import fs from "node:fs";
let input = "";
for await (const c of process.stdin) input += c;
const cli = process.argv[2];
const codex = cli === "codex";
fs.appendFileSync(${JSON.stringify(invFile)}, JSON.stringify({ cli }) + "\\n");
async function w(s) { if (!process.stdout.write(s)) await new Promise((r) => process.stdout.once("drain", r)); }
const out = (o) => w(JSON.stringify(o) + "\\n");
const pad = JSON.stringify({ type: "stats", payload: "填".repeat(299) }) + "\\n";

if (input.includes("M1_CLAUDE_1_2M")) {
  await out({ type: "system", subtype: "init", session_id: "cl_big" });
  await out({ type: "result", subtype: "success", is_error: false, result: "A".repeat(1200000) });
} else if (input.includes("M1_CLAUDE_NO_NL")) {
  await w(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Z".repeat(1200000) }));
} else if (input.includes("M2_CODEX_1_2M")) {
  await out({ type: "thread.started", thread_id: "cx_big" });
  await out({ type: "turn.started" });
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "B".repeat(1200000) } });
  await out({ type: "turn.completed" });
} else if (input.includes("M3_CODEX_EVICTED_COMMENTARY")) {
  await out({ type: "thread.started", thread_id: "cx_ph" });
  await out({ type: "turn.started" });
  await out({ type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "thinking step" } });
  for (let i = 0; i < 1650; i++) await w(pad);
  await out({ type: "item.completed", item: { type: "agent_message", text: "UNPHASED_LEAK_AFTER_EVICTED_COMMENTARY" } });
  await out({ type: "turn.completed" });
} else if (input.includes("M4_CODEX_LATE_THEN_TURN")) {
  await out({ type: "thread.started", thread_id: "cx_lt" });
  await out({ type: "turn.started" });
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T1" } });
  await out({ type: "turn.completed" });
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "ROGUE_LATE" } });
  await out({ type: "turn.started" });
  await out({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T2_AFTER_ROGUE" } });
  await out({ type: "turn.completed" });
} else if (input.includes("M7_UTF16_4M")) {
  await out({ type: "system", subtype: "init", session_id: "cl_u" });
  const targetLen = ${WARM_STDOUT_MAX_LINE_BYTES} + (input.includes("OVER") ? 1 : 0);
  const frame = { type: "stats", payload: "" };
  frame.payload = "填".repeat(targetLen - JSON.stringify(frame).length);
  await out(frame);
  await out({ type: "result", subtype: "success", is_error: false, result: "GOOD" });
}
`
  );

  const workers = ["claude", "codex"].map((key) => ({
    key,
    name: key,
    platform: findCliSpec(key).platform,
    output_mode: "jsonl",
    command: [process.execPath, mock, key].map(shellQuote).join(" "),
    approval_policy: "never",
  }));

  try {
    await withHubAndDaemon("ah-pr1-bounds-d-", workers, {}, async ({ rt, daemon }) => {
      const runDev = async (cli, text) => {
        fs.rmSync(invFile, { force: true });
        const to = `dev-r7--${cli}`;
        const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText: text, maxRetries: 2 }).tasks[0];
        await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
        return { d: rt.taskService.getTaskDetail(t.id), invCount: readJsonl(invFile).length };
      };

      for (const [cli, mode] of [
        ["claude", "M1_CLAUDE_1_2M"],
        ["codex", "M2_CODEX_1_2M"],
        ["codex", "M3_CODEX_EVICTED_COMMENTARY"],
        ["codex", "M4_CODEX_LATE_THEN_TURN"],
      ]) {
        const r = await runDev(cli, mode);
        assert.equal(r.d.state, "failed", `${cli} ${mode} 必须 failed`);
        assert.equal(r.invCount, 1, `${cli} ${mode} 禁止重跑`);
        assert.equal(r.d.receipt?.text || "", "", `${cli} ${mode} 禁止部分交付`);
      }

      const at = await runDev("claude", "M7_UTF16_4M_AT");
      const over = await runDev("claude", "M7_UTF16_4M_OVER");
      assert.equal(at.d.state, "completed");
      assert.equal(at.d.receipt?.text, "GOOD");
      assert.equal(over.d.state, "failed");
      assert.equal(over.invCount, 1);
    });

    // AgentDaemon 对称验收：M1 无换行 1.2MiB 终稿 与 M3 长流 commentary 淘汰
    for (const [cli, mode, flag] of [
      ["claude", "M1_CLAUDE_NO_NL", "--output-format stream-json"],
      ["codex", "M3_CODEX_EVICTED_COMMENTARY", "--json"],
    ]) {
      let comp = null;
      let fail = null;
      const ad = new AgentDaemon({
        configDir: dir,
        agentId: `ag_${cli}`,
        platform: findCliSpec(cli).platform,
        command: `${shellQuote(process.execPath)} ${shellQuote(mock)} ${shellQuote(cli)} ${flag}`,
        cwd: dir,
        client: {
          pollAgent: async () => ({ tasks: [{ id: `t_${mode}`, context_id: `c_${mode}`, to_agent_id: `ag_${cli}`, state: "submitted", input_text: mode, messages: [] }] }),
          claimTask: async () => ({ task: { id: `t_${mode}`, context_id: `c_${mode}`, to_agent_id: `ag_${cli}`, state: "working", claim_token: "ct", input_text: mode, messages: [] } }),
          heartbeat: async () => ({ ok: true }),
          complete: async (_id, p) => { comp = p; return { ok: true }; },
          fail: async (_id, p) => { fail = p; return { ok: true }; },
        },
        logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      });
      await ad.runOnce();
      await ad.stop({ graceMs: 100 });
      assert.equal(Boolean(comp), false, `AgentDaemon ${mode} 禁止 completed`);
      assert.equal(Boolean(fail), true, `AgentDaemon ${mode} 必须 failed`);
    }
  } finally {
    rmTmp(dir);
  }
});
