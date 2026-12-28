// PR1 (#253) CLI 兼容、>16KB stdin 字节无损、原生 Schema 门控与模板安全升级测试集。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import {
  LEGACY_CLI_TEMPLATES,
  applyWorkerTemplateUpgrade,
  computeWorkerTemplateFingerprint,
  findCliSpec,
  planWorkerTemplateUpgrade,
} from "../src/core/cli-catalog.mjs";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { classifyFailure, normalizeCliFailureMeta } from "../src/core/failure-classify.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { localizeHubSystemText } from "../src/core/i18n.mjs";
import { buildSpawnSpec, runDetachedCommand, splitCommandLine } from "../src/core/proc.mjs";
import { checkNativeReceiptSchemaCompatibility } from "../src/core/receipt-schema.mjs";
import {
  buildSafeStrictStreamFailure,
  parseCliOutput,
  renderWorkerCommand,
  shellQuote,
} from "../src/core/receipt.mjs";
import { WarmWorkerPool } from "../src/core/worker-transport.mjs";
import {
  AH_BIN,
  loginLocalUi,
  mkTmp,
  rawHttp,
  rmTmp,
  sha256,
  writeExecutableNodeWrapper,
} from "./fixtures/pr1-test-helpers.mjs";

const STRICT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" } },
};

test("NEON-01 [PASS 预期]: 假进程 >16KB 复杂中文/引号/反斜杠/CRLF/emoji stdin 字节无损、单次传入、续聊与防递归提示", async () => {
  const dir = mkTmp("ah-neon-01-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invLog = path.join(dir, "inv.jsonl");
  const mockCli = path.join(dir, "mock-cli.mjs");

  fs.writeFileSync(
    mockCli,
    `
import crypto from "node:crypto";
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const buf = Buffer.concat(chunks);
const str = buf.toString("utf8");
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({
  args,
  bytes: buf.length,
  sha: crypto.createHash("sha256").update(buf).digest("hex"),
  stdinText: str,
}) + "\\n");
if (args.includes("exec")) {
  const isResume = args.includes("resume");
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_n1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: isResume ? "CODEX_RESUME_OK" : "CODEX_NEW_OK" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");
} else {
  const isResume = args.includes("--resume");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_n1", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_n1", result: isResume ? "CLAUDE_RESUME_OK" : "CLAUDE_NEW_OK", usage: { input_tokens: 12, output_tokens: 6 } }) + "\\n");
}
`,
    { mode: 0o755 }
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "neon_tok_1" },
    withDeviceDaemon: false,
  });

  try {
    const complexBody =
      `HEAD_中文_引号"'_反斜杠\\\\_美元$HOME_$(whoami)_\`tick\`_🚀🔥\r\n` +
      `第2行：'single' "double" \\n \\r\\n C:\\Users\\test\\file.txt\r\n`.repeat(500) +
      `TAIL_END_CRLF_MARKER\r\n`;
    const complexBuf = Buffer.from(complexBody, "utf8");
    assert.ok(complexBuf.length > 24 * 1024);

    const rawRes = await runDetachedCommand(
      `${shellQuote(process.execPath)} ${shellQuote(mockCli)} exec --json -`,
      complexBody,
      15,
      dir
    );
    assert.equal(rawRes.code, 0);
    assert.equal(rawRes.stdinError, undefined);
    const inv0 = JSON.parse(fs.readFileSync(invLog, "utf8").trim().split(/\r?\n/)[0]);
    assert.equal(inv0.bytes, complexBuf.length);
    assert.equal(inv0.sha, sha256(complexBuf));

    const reg = await new GatewayClient(rt.url, { token: "neon_tok_1" }).post("/api/v1/devices", { id: "dev-n1", name: "Neon1" });
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockCli)} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
        resume_command: `${shellQuote(process.execPath)} ${shellQuote(mockCli)} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
        approval_policy: "never",
      },
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockCli)} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
        resume_command: `${shellQuote(process.execPath)} ${shellQuote(mockCli)} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
        approval_policy: "never",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-n1",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      probeCliVersionFn: async () => "codex-cli 0.180.0",
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const readInvs = () => fs.readFileSync(invLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const startCount = readInvs().length;

    for (const [agentId, ctxId, label] of [
      ["dev-n1--claude", "ctx_cl_1", "CLAUDE"],
      ["dev-n1--codex", "ctx_cx_1", "CODEX"],
    ]) {
      const tNew = rt.taskService.dispatchTasks({ fromNode: "owner", to: agentId, contextId: ctxId, inputText: complexBody }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tNew.id, { claimant: agentId }));
      const dNew = rt.taskService.getTaskDetail(tNew.id);
      assert.equal(dNew.state, "completed");
      assert.equal(dNew.receipt.text, `${label}_NEW_OK`);

      const tRes = rt.taskService.dispatchTasks({ fromNode: "owner", to: agentId, contextId: ctxId, inputText: "第二轮续聊\r\n含\"引号\"与\\反斜杠" }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tRes.id, { claimant: agentId }));
      const dRes = rt.taskService.getTaskDetail(tRes.id);
      assert.equal(dRes.state, "completed");
      assert.equal(dRes.receipt.text, `${label}_RESUME_OK`);
    }

    const invs = readInvs().slice(startCount);
    assert.equal(invs.length, 4);
    for (const inv of invs) {
      assert.equal(inv.args.some((a) => a.includes("HEAD_中文") || a.includes("第二轮续聊")), false);
      assert.match(inv.stdinText, /切勿.*反向派单/);
    }
    assert.ok(invs[0].stdinText.includes(complexBody));
    assert.ok(invs[2].stdinText.includes(complexBody));
    assert.ok(invs[1].args.includes("--resume") && invs[1].args.includes("cl_n1"));
    assert.ok(invs[3].args.includes("resume") && invs[3].args.at(-2) === "thr_n1" && invs[3].args.at(-1) === "-");
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("NEON-02 [PASS 预期]: 假进程分片拆 UTF-8 多字节、CRLF、混合 stderr 与噪声控制帧", async () => {
  const dir = mkTmp("ah-neon-02-");
  const mockChunk = path.join(dir, "mock-chunk.mjs");
  fs.writeFileSync(
    mockChunk,
    `
const payload = [
  "非JSON启动横幅 warning",
  JSON.stringify({ type: "thread.started", thread_id: "thr_chunk" }),
  JSON.stringify({ type: "stats", text: "STATS_NOISE_DO_NOT_LEAK" }),
  JSON.stringify({ type: "unknown_event_v9", result: "UNKNOWN_NOISE" }),
  JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "阶段1：正在分析🚀中文" } }),
  JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "最终结果：多字节中文🚀与\\"引号\\"\\\\完好" } }),
  JSON.stringify({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } }),
].join("\\r\\n") + "\\r\\n";
const buf = Buffer.from(payload, "utf8");
for (let i = 0; i < buf.length; i += 5) {
  process.stdout.write(buf.subarray(i, i + 5));
  if (i % 50 === 0) process.stderr.write("stderr noise line " + i + "\\r\\n");
  await new Promise((r) => setTimeout(r, 1));
}
`,
    { mode: 0o755 }
  );

  try {
    const streamedLines = [];
    const res = await runDetachedCommand(`${shellQuote(process.execPath)} ${shellQuote(mockChunk)}`, "ping", 15, dir, null, {
      onStdoutLine: (l) => streamedLines.push(l),
    });
    assert.equal(res.code, 0);
    assert.ok(streamedLines.some((l) => l.includes("最终结果：多字节中文🚀")));
    const parsed = parseCliOutput(res.stdout, res.stderr, { outputMode: "jsonl", workerPlatform: "codex" });
    assert.equal(parsed.isError, false);
    assert.equal(parsed.sessionId, "thr_chunk");
    assert.equal(parsed.text, '最终结果：多字节中文🚀与"引号"\\完好');
    assert.equal(parsed.text.includes("STATS_NOISE"), false);
    assert.equal(parsed.text.includes("阶段1"), false);
  } finally {
    rmTmp(dir);
  }
});

test("NEON-03 [PASS 预期]: Claude structured_output 优先、多段阶段/终稿、重复 usage 与工具后异常退出/EPIPE 韧性", async () => {
  const bothOut = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_so", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", usage: { input_tokens: 20, output_tokens: 8 }, message: { role: "assistant", content: [{ type: "text", text: "思考中" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "自然语言总结", structured_output: { verdict: "pass", score: 9 }, usage: { input_tokens: 20, output_tokens: 8 } }),
  ].join("\n");
  const pSchema = parseCliOutput(bothOut, { outputMode: "jsonl", workerPlatform: "claude-code", hasReceiptSchema: true });
  assert.deepEqual(JSON.parse(pSchema.text), { verdict: "pass", score: 9 });
  assert.deepEqual(pSchema.usage, { input_tokens: 20, output_tokens: 8 });

  const multiCodex = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_m" }),
    JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "阶段1" } }),
    JSON.stringify({ type: "item.completed", item: { id: "c2", type: "agent_message", phase: "commentary", text: "阶段2" } }),
    JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "初版终稿" } }),
    JSON.stringify({ type: "item.completed", item: { id: "f2", type: "agent_message", phase: "final_answer", text: "最终唯一正式稿" } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");
  const pMulti = parseCliOutput(multiCodex, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(pMulti.text, "最终唯一正式稿");
  assert.equal(pMulti.text.includes("阶段"), false);

  // 真实 EPIPE 后进程池与后续执行不受影响
  const dir = mkTmp("ah-neon-03-");
  const mockEpipe = path.join(dir, "epipe.mjs");
  const mockOk = path.join(dir, "ok.mjs");
  fs.writeFileSync(mockEpipe, `process.exit(0);\n`, { mode: 0o755 });
  fs.writeFileSync(mockOk, `let s=''; for await (const c of process.stdin) s+=c; process.stdout.write('OK:' + s.length);\n`, { mode: 0o755 });
  try {
    const big = "A".repeat(300 * 1024);
    const eRes = await runDetachedCommand(`${shellQuote(process.execPath)} ${shellQuote(mockEpipe)}`, big, 10, dir);
    assert.ok(eRes.stdinError, "大载荷提前退出必须上报 stdinError");
    const okRes = await runDetachedCommand(`${shellQuote(process.execPath)} ${shellQuote(mockOk)}`, "hello", 10, dir);
    assert.equal(okRes.code, 0);
    assert.equal(okRes.stdout, "OK:5");
  } finally {
    rmTmp(dir);
  }
});

test("NEON-04 [PASS 预期]: Codex 失败分类、凭据脱敏防泄露、定向升级保留全配置/手改跳过/幂等/双语 CLI 与本机 API 守卫", async () => {
  const futureSec = Math.floor((Date.now() + 7200_000) / 1000);
  const rawFailStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_sec" }),
    JSON.stringify({
      type: "turn.failed",
      error: {
        message: "Limit hit Bearer sk-proj-secret1234567890abcdef token=ah_ag_secret1234567890",
        codexErrorInfo: { usageLimitExceeded: { resets_at: futureSec } },
        internal_debug_dump: "RAW_INTERNAL_EVENT_DUMP_SECRET",
      },
    }),
  ].join("\n");
  const parsed = parseCliOutput(rawFailStream, { outputMode: "jsonl", workerPlatform: "codex" });
  const norm = normalizeCliFailureMeta(parsed.errorMeta);
  const cls = classifyFailure({ error: parsed.text, errorText: parsed.text, errorClass: norm.errorClass, resetAt: norm.resetAt, platform: "codex" });
  assert.equal(cls.error_class, "quota_exhausted");
  assert.ok(cls.reset_at);
  assert.equal(JSON.stringify(cls).includes("sk-proj-secret"), false);
  assert.equal(JSON.stringify(cls).includes("ah_ag_secret"), false);
  assert.equal(JSON.stringify(cls).includes("RAW_INTERNAL_EVENT_DUMP_SECRET"), false);

  // 定向升级保留全字段 + 双语 CLI + 本机 API 拒绝越权/非法字段
  const dir = mkTmp("ah-neon-04-");
  try {
    saveWorkersJson(dir, [
      {
        key: "claude",
        name: "My Claude",
        platform: "claude-code",
        command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", '"/opt/my bin/claude"'),
        resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", '"/opt/my bin/claude"'),
        enabled: false,
        approval_policy: "always",
        workspace_root: "",
        cwd: "/custom/cwd",
        default_model: "opus",
        default_thinking: "high",
        env: { FOO: "bar" },
        warm_protocol: "claude-stream-json",
        prompt_hint: "CUSTOM_HINT",
        custom_extra: { keep: 42 },
      },
      {
        key: "codex-hand",
        name: "Hand Edited",
        platform: "codex",
        command: "/usr/bin/codex exec --extra --json {prompt}",
        resume_command: "/usr/bin/codex exec resume --json {session} {prompt}",
      },
    ]);

    const zhDry = spawnSync(process.execPath, [AH_BIN, "workers", "upgrade", "--dry-run", "--config", dir], {
      encoding: "utf8",
      env: { ...process.env, AH_LOCALE: "zh-CN" },
    });
    assert.equal(zhDry.status, 0, zhDry.stderr);
    assert.match(zhDry.stdout, /可升级/);
    assert.match(zhDry.stdout, /已跳过/);
    assert.equal(zhDry.stdout.includes("scan --force"), false);

    const enDry = spawnSync(process.execPath, [AH_BIN, "workers", "upgrade", "--dry-run", "--config", dir], {
      encoding: "utf8",
      env: { ...process.env, AH_LOCALE: "en" },
    });
    assert.equal(enDry.status, 0, enDry.stderr);
    assert.match(enDry.stdout, /UPGRADEABLE/);
    assert.match(enDry.stdout, /SKIPPED/);
    assert.equal(enDry.stdout.includes("scan --force"), false);

    const fp = computeWorkerTemplateFingerprint(loadWorkersJson(dir)[0]);
    assert.equal(applyWorkerTemplateUpgrade(dir, "claude", { expectedFingerprint: fp }).status, "upgraded");
    const after = loadWorkersJson(dir)[0];
    assert.equal(after.enabled, false);
    assert.equal(after.approval_policy, "always");
    assert.equal(after.workspace_root, "");
    assert.equal(after.cwd, "/custom/cwd");
    assert.equal(after.default_model, "opus");
    assert.equal(after.default_thinking, "high");
    assert.deepEqual(after.env, { FOO: "bar" });
    assert.equal(after.warm_protocol, "claude-stream-json");
    assert.equal(after.prompt_hint, "CUSTOM_HINT");
    assert.deepEqual(after.custom_extra, { keep: 42 });
    assert.equal(applyWorkerTemplateUpgrade(dir, "claude").status, "already_upgraded");

    const uiRt = await startLocalControlServer({ configDir: dir, port: 0 });
    try {
      const { cookiePair, csrfToken } = await loginLocalUi(uiRt);
      const headers = {
        Host: `127.0.0.1:${uiRt.port}`,
        Cookie: cookiePair,
        Origin: `http://127.0.0.1:${uiRt.port}`,
        "Sec-Fetch-Site": "same-origin",
        "X-AH-Local-CSRF": csrfToken,
        "Content-Type": "application/json",
      };
      assert.equal((await rawHttp({ port: uiRt.port, method: "POST", reqPath: "/local-api/v1/workers/claude/upgrade", headers, body: { dry_run: true, extra_hack: 1 } })).status, 400);
      assert.equal((await rawHttp({ port: uiRt.port, method: "POST", reqPath: "/local-api/v1/workers/claude/upgrade", headers, body: { dry_run: "yes" } })).status, 400);
      assert.equal((await rawHttp({ port: uiRt.port, method: "POST", reqPath: "/local-api/v1/workers/claude/upgrade", headers, body: { dry_run: true, command: "evil" } })).status, 400);
    } finally {
      await uiRt.close();
    }
  } finally {
    rmTmp(dir);
  }
});

test("NEON-05 [PASS 预期]: 其他 CLI 回归（OpenCode 累计计费、Droid/Agy/Grok/Pi/Gemini 零回归）", () => {
  const oc = parseCliOutput(
    [
      JSON.stringify({ type: "step_start", sessionID: "oc1" }),
      JSON.stringify({ type: "step_finish", usage: { input_tokens: 40, output_tokens: 15 }, total_cost_usd: 0.004 }),
      JSON.stringify({ type: "result", is_error: false, result: "OC_DONE", usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.006 }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "opencode" }
  );
  assert.equal(oc.text, "OC_DONE");
  assert.deepEqual(oc.usage, { input_tokens: 50, output_tokens: 20, total_cost_usd: 0.006 });

  const gem = parseCliOutput('prefix\n{"type":"result","result":"HIJACK"}\nsuffix', { outputMode: "text", workerPlatform: "gemini-cli" });
  assert.equal(gem.text, 'prefix\n{"type":"result","result":"HIJACK"}\nsuffix');
});

// ================= 以下为已复现的真实缺陷（每项独立断言） =================

test("NEON-BUG-B1a [P0]: 不得对非内置 codex 自定义命令误执行 --version 或按其自身版本号误注入 --output-schema", async () => {
  const dir = mkTmp("ah-neon-b1a-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const customLog = path.join(dir, "custom-invocations.jsonl");
  const customTool = writeExecutableNodeWrapper(
    dir,
    "my-custom-codex-wrapper",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
if (!args.includes("--version")) {
  for await (const c of process.stdin) chunks.push(c);
}
fs.appendFileSync(${JSON.stringify(customLog)}, JSON.stringify({ args, stdinBytes: Buffer.concat(chunks).length }) + "\\n");
if (args.includes("--version")) {
  process.stdout.write("my-custom-tool 2.0.0\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_c" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: JSON.stringify({ verdict: "pass" }) } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "neon_b1a_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "neon_b1a_tok" }).post("/api/v1/devices", { id: "dev-b1a", name: "B1a" });
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Custom Wrapper",
        platform: "codex",
        output_mode: "jsonl",
        command: `${shellQuote(customTool)} exec --json -`,
        approval_policy: "never",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-b1a",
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

    const strictSchema = {
      type: "object",
      additionalProperties: false,
      required: ["verdict"],
      properties: { verdict: { type: "string" } },
    };
    const t1 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-b1a--codex",
      inputText: "run custom wrapper",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t1.id, { claimant: "dev-b1a--codex" }));
    const detail = rt.taskService.getTaskDetail(t1.id);
    assert.equal(detail.state, "completed");
    const invs = fs.readFileSync(customLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(invs.length, 1, `自定义命令被误执行了 ${invs.length} 次: ${JSON.stringify(invs)}`);
    assert.equal(invs[0].args.includes("--version"), false, `误执行了 --version: ${JSON.stringify(invs[0].args)}`);
    assert.equal(invs[0].args.includes("--output-schema"), false, `误注入了 --output-schema: ${JSON.stringify(invs[0].args)}`);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("NEON-BUG-B1b [P0]: 解释器包装命令（node/bash/sh/cmd）不得把解释器版本号当作 Codex >= 0.180.0 注入 --output-schema", async () => {
  const dir = mkTmp("ah-neon-b1b-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invLog = path.join(dir, "interp-inv.jsonl");
  const wrapperMjs = path.join(dir, "wrap.mjs");
  fs.writeFileSync(
    wrapperMjs,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ args, stdinBytes: Buffer.concat(chunks).length }) + "\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_interp" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: JSON.stringify({ verdict: "pass" }) } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`,
    "utf8"
  );

  // 静态跨平台验证 bash / sh / cmd.exe 等解释器版本号均不会通过品牌化版本门控
  const strictSchema = {
    type: "object",
    additionalProperties: false,
    required: ["verdict"],
    properties: { verdict: { type: "string" } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "GNU bash, version 5.2.15(1)-release", env: {} }).compatible, false);
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: process.version, env: {} }).compatible, false);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "neon_b1b_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "neon_b1b_tok" }).post("/api/v1/devices", { id: "dev-b1b", name: "B1b" });
    const workers = [
      {
        key: "codex-interp",
        name: "Interpreter Wrapper",
        platform: "codex",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(wrapperMjs)} -`,
        approval_policy: "never",
      },
    ];
    let shInvLog = "";
    if (process.platform !== "win32") {
      shInvLog = path.join(dir, "bash-inv.txt");
      const shWrapper = path.join(dir, "wrap.sh");
      fs.writeFileSync(
        shWrapper,
        `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(shInvLog)}
cat >/dev/null
printf '%s\\n' '{"type":"thread.started","thread_id":"thr_sh"}'
printf '%s\\n' '{"type":"item.completed","item":{"id":"f1","type":"agent_message","phase":"final_answer","text":"{\\"verdict\\":\\"pass\\"}"}}'
printf '%s\\n' '{"type":"turn.completed"}'
`,
        { mode: 0o755 }
      );
      workers.push({
        key: "codex-sh",
        name: "Bash Wrapper",
        platform: "codex",
        output_mode: "jsonl",
        command: `bash ${shellQuote(shWrapper)} -`,
        approval_policy: "never",
      });
    }
    saveWorkersJson(devDir, workers);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-b1b",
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

    // 1) 全平台实跑：以真实 Node 解释器（v24+）作为首命令，不得触发 --version 探测或误注 --output-schema
    const tNode = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-b1b--codex-interp",
      inputText: "run node wrapper",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tNode.id, { claimant: "dev-b1b--codex-interp" }));
    assert.equal(rt.taskService.getTaskDetail(tNode.id).state, "completed");
    const nodeInvs = fs.readFileSync(invLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(nodeInvs.length, 1, `解释器包装命令实际启动 ${nodeInvs.length} 次`);
    assert.equal(nodeInvs[0].args.includes("--output-schema"), false, `node --version 被误当作 codex 并注入 --output-schema: ${JSON.stringify(nodeInvs[0].args)}`);

    // 2) POSIX 额外保留真实 bash 包装实跑，确保零强度降级
    if (process.platform !== "win32") {
      const tSh = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: "dev-b1b--codex-sh",
        inputText: "run sh wrapper",
        params: { receipt_schema: strictSchema },
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(tSh.id, { claimant: "dev-b1b--codex-sh" }));
      assert.equal(rt.taskService.getTaskDetail(tSh.id).state, "completed");
      const lines = fs.readFileSync(shInvLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 1, `bash 包装命令实际启动 ${lines.length} 次`);
      assert.equal(lines.join("\n").includes("--output-schema"), false, `bash --version 被误当作 codex >= 0.180.0 并注入 --output-schema: ${lines.join("\n")}`);
    }
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("NEON-BUG-B2 [P1]: 升级后的新版 Claude 模板配合 WarmWorkerPool (claude-stream-json) 不得把字面量 '{schema_args}' 传入 CLI argv", async () => {
  const dir = mkTmp("ah-neon-b2-");
  const mockWarm = path.join(dir, "mock-warm.mjs");
  const argvLog = path.join(dir, "warm-argv.json");
  fs.writeFileSync(
    mockWarm,
    `
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "warm_s1", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "warm_s1", result: "WARM_OK" }) + "\\n");
});
`,
    { mode: 0o755 }
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const claudeSpec = findCliSpec("claude");
    const worker = {
      key: "claude",
      platform: "claude-code",
      warm_protocol: "claude-stream-json",
      output_mode: "jsonl",
      command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)} ${claudeSpec.command.replace(/^\{bin\}\s*/, "")}`,
    };
    const r = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_b2", context_id: "ctx_b2" },
      cwd: dir,
      timeoutSec: 10,
    });
    assert.equal(r.fallbackToCold, false);
    const argv = JSON.parse(fs.readFileSync(argvLog, "utf8"));
    assert.equal(argv.includes("{schema_args}"), false, `WarmWorkerPool 把未剥离的 '{schema_args}' 传给了 CLI: ${JSON.stringify(argv)}`);
  } finally {
    await pool.stopAll();
    rmTmp(dir);
  }
});

test("NEON-BUG-B3a [P0]: Claude 正常终帧 result:''（无 structured_output）不得回退交付旧 assistant 草稿", () => {
  const raw = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_e1", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "OLD_DRAFT_MUST_NOT_DELIVER" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s_e1", result: "" }),
  ].join("\n");
  const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "claude-code", hasReceiptSchema: false });
  assert.equal(parsed.text, "", `实际泄露了旧草稿: ${parsed.text}`);
});

test("NEON-BUG-B3b [P0]: Claude 错误终帧无文案时，不得把旧 assistant 草稿当报错上报", () => {
  const withDraft = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_ed", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "DRAFT_SHOULD_NOT_BE_ERROR" }] } }),
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s_ed", result: "" }),
  ].join("\n");
  const p1 = parseCliOutput(withDraft, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(p1.isError, true);
  assert.equal(p1.text.includes("DRAFT_SHOULD_NOT_BE_ERROR"), false, `错误帧无文案时泄露了旧草稿: ${p1.text}`);
});

test("NEON-BUG-B3d [P0]: Claude 错误终帧无文案且无草稿时，parsed.text 不得回退泄露原始 JSONL 帧（含 cwd/session_id）", () => {
  const noDraft = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_raw", cwd: "/Users/alice/secret-project", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s_raw", result: "" }),
  ].join("\n");
  const p2 = parseCliOutput(noDraft, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(p2.isError, true);
  assert.equal(p2.text.includes("/Users/alice/secret-project"), false, `失败无文案时 parsed.text 泄露了原始 JSONL: ${p2.text}`);
});

test("NEON-BUG-B3c [P0]: Codex final_answer 后紧跟无文案 turn.failed 时，错误优先且不得返回已失效正文", () => {
  const raw = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_ef" }),
    JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "STALE_FINAL_BEFORE_FAIL" } }),
    JSON.stringify({ type: "turn.failed" }),
  ].join("\n");
  const p = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(p.isError, true);
  assert.equal(p.text.includes("STALE_FINAL_BEFORE_FAIL"), false, `turn.failed 后泄露了先前的 final_answer: ${p.text}`);
});

test("NEON-BUG-B4a [P0/P1]: Claude 缺失 result 终帧但 exit 0 不得静默标为 completed", async () => {
  const dir = mkTmp("ah-neon-b4a-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const mock = path.join(dir, "trunc-claude.mjs");
  fs.writeFileSync(
    mock,
    `
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s_tr0", claude_code_version: "2.1.358" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "HALF_DRAFT" }] } }) + "\\n");
process.exit(0);
`,
    { mode: 0o755 }
  );
  const rt = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "tok_b4a" }, withDeviceDaemon: false });
  try {
    const reg = await new GatewayClient(rt.url, { token: "tok_b4a" }).post("/api/v1/devices", { id: "dev-b4a", name: "B4a" });
    saveWorkersJson(devDir, [{ key: "claude", name: "Claude", platform: "claude-code", output_mode: "jsonl", command: `${shellQuote(process.execPath)} ${shellQuote(mock)}`, approval_policy: "never" }]);
    const daemon = new DeviceDaemon({
      configDir: devDir, deviceId: "dev-b4a", hubUrl: rt.url, client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null, modelProbeIntervalMs: 0, configWatchIntervalMs: 0, manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }), logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-b4a--claude", inputText: "check" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-b4a--claude" }));
    const d = rt.taskService.getTaskDetail(t.id);
    assert.equal(d.state, "failed", `缺失 result 终帧却静默 completed: text=${d.receipt?.text}`);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("NEON-BUG-B4b [P0]: 旧版无 phase Codex 缺失 turn.completed 但 exit 0 不得把半截消息当 completed 交付", async () => {
  const dir = mkTmp("ah-neon-b4b-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const mock = path.join(dir, "trunc-codex.mjs");
  fs.writeFileSync(
    mock,
    `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_tr0" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "UNFINISHED_LEGACY_TURN" } }) + "\\n");
process.exit(0);
`,
    { mode: 0o755 }
  );
  const rt = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "tok_b4b" }, withDeviceDaemon: false });
  try {
    const reg = await new GatewayClient(rt.url, { token: "tok_b4b" }).post("/api/v1/devices", { id: "dev-b4b", name: "B4b" });
    saveWorkersJson(devDir, [{ key: "codex", name: "Codex", platform: "codex", output_mode: "jsonl", command: `${shellQuote(process.execPath)} ${shellQuote(mock)}`, approval_policy: "never" }]);
    const daemon = new DeviceDaemon({
      configDir: devDir, deviceId: "dev-b4b", hubUrl: rt.url, client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null, modelProbeIntervalMs: 0, configWatchIntervalMs: 0, manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }), logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-b4b--codex", inputText: "check" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-b4b--codex" }));
    const d = rt.taskService.getTaskDetail(t.id);
    assert.equal(d.state, "failed", `旧版无 phase Codex 缺失 turn.completed 却静默 completed: text=${d.receipt?.text}`);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("NEON-BUG-B5a [P0]: 子代理帧（parent_tool_use_id 非空）不得覆盖主会话 session_id", () => {
  const raw = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "main_sess_001", claude_code_version: "2.1.358" }),
    JSON.stringify({
      type: "result",
      parent_tool_use_id: "tu_sub_1",
      session_id: "subagent_sess_999",
      subtype: "success",
      is_error: false,
      result: "SUB_RESULT",
    }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "MAIN_RESULT" }),
  ].join("\n");
  const p = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(p.text, "MAIN_RESULT");
  assert.equal(p.sessionId, "main_sess_001", `主会话 session_id 被子代理覆盖为: ${p.sessionId}`);
});

test("NEON-BUG-B5b [P0]: WarmWorkerPool (claude-stream-json) 不得在子代理 result 帧提前结束当前轮造成串台", async () => {
  const dir = mkTmp("ah-neon-b5b-");
  const mockWarm = path.join(dir, "mock-warm-sub.mjs");
  fs.writeFileSync(
    mockWarm,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  turn += 1;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "warm_main_1", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_child", subtype: "success", is_error: false, session_id: "warm_sub_9", result: "SUB_EARLY_RESULT" }) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "warm_main_1", result: "MAIN_WARM_TURN_" + turn }) + "\\n");
  }, 40);
});
`,
    { mode: 0o755 }
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const r1 = await pool.execute({
      worker: {
        key: "claude",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "turn 1",
      task: { id: "t_b5_1", context_id: "ctx_b5" },
      cwd: dir,
      timeoutSec: 10,
    });
    const p1 = parseCliOutput(r1.stdout, { outputMode: "jsonl", workerPlatform: "claude-code" });
    assert.equal(p1.text, "MAIN_WARM_TURN_1", `WarmWorkerPool 在子代理 result 处提前截断了主轮: stdout=${r1.stdout}`);
  } finally {
    await pool.stopAll();
    rmTmp(dir);
  }
});

test("NEON-BUG-B6 [P1]: Windows 含空格双引号二进制路径旧模板应可识别升级而非误报 binary_mismatch", () => {
  const winCodexLegacy = {
    key: "codex",
    platform: "codex",
    command: `"C:\\Program Files\\OpenAI\\codex.exe" exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {prompt}`,
    resume_command: `"C:\\Program Files\\OpenAI\\codex.exe" exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {session} {prompt}`,
  };
  const plan = planWorkerTemplateUpgrade(winCodexLegacy, { env: {} });
  assert.equal(plan.status, "upgrade_available", `实际: status=${plan.status}, reason=${plan.reason}`);
});

test("NEON-BUG-B7 [P1]: 未升级旧版 Codex 续聊模板（{session} {prompt}）注入 --output-schema 必须位于 {session} 之前", () => {
  const cmd = renderWorkerCommand({
    worker: {
      key: "codex",
      platform: "codex",
      command: LEGACY_CLI_TEMPLATES.codex.command.replace("{bin}", "/usr/local/bin/codex"),
      resume_command: LEGACY_CLI_TEMPLATES.codex.resumeCommand.replace("{bin}", "/usr/local/bin/codex"),
    },
    sessionId: "thr_legacy_9",
    prompt: "hello",
    schemaFile: "/tmp/schema.json",
  });
  assert.ok(
    cmd.indexOf("--output-schema") > 0 && cmd.indexOf("--output-schema") < cmd.indexOf("thr_legacy_9"),
    `--output-schema 落到了 {session} 之后: ${cmd}`
  );
});

test("NEON-BUG-B8a [P1]: Claude assistant.error='rate_limit' 不得被后续 result 错误帧覆盖丢失", () => {
  const raw = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_rl", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: "API error" }] } }),
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API error" }),
  ].join("\n");
  const p = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "claude-code" });
  const norm = normalizeCliFailureMeta(p.errorMeta);
  assert.equal(norm.errorClass, "rate_limited", `errorMeta=${JSON.stringify(p.errorMeta)}`);
});

test("NEON-BUG-B8b [P2]: Codex 严格子集应拒绝跨类型关键字（如 string 上的 additionalProperties）", () => {
  const crossType = checkNativeReceiptSchemaCompatibility(
    { type: "object", additionalProperties: false, required: ["x"], properties: { x: { type: "string", additionalProperties: false } } },
    { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }
  );
  assert.equal(crossType.compatible, false, "string 节点上的 additionalProperties 应被拒绝");
});

test("NEON-BUG-B8c [P2]: Codex 版本门控应拒绝低于 0.180.0 的预发布版本 0.180.0-alpha.1", () => {
  const prerelease = checkNativeReceiptSchemaCompatibility(
    { type: "object", additionalProperties: false, required: ["x"], properties: { x: { type: "string" } } },
    { cliKey: "codex", cliVersion: "codex-cli 0.180.0-alpha.1", env: {} }
  );
  assert.equal(prerelease.compatible, false, "预发布版本 0.180.0-alpha.1 不应按 >= 0.180.0 放行");
});

test("NEON-BUG-B8d [P1]: AgentDaemon 运行旧版 Claude --output-format json 带横幅多行输出应兼容不退化", async () => {
  const dir = mkTmp("ah-neon-b8d-");
  try {
    let completedPayload = null;
    const mockClient = {
      pollAgent: async () => ({
        tasks: [{ id: "tsk_ad_1", context_id: "ctx_ad_1", to_agent_id: "ag_claude", state: "submitted", input_text: "hi", messages: [] }],
      }),
      claimTask: async () => ({
        task: {
          id: "tsk_ad_1", context_id: "ctx_ad_1", to_agent_id: "ag_claude", state: "working", claim_token: "ct_1", input_text: "hi", messages: [],
        },
      }),
      heartbeat: async () => ({ ok: true }),
      complete: async (_id, payload) => { completedPayload = payload; return { ok: true }; },
      fail: async () => ({ ok: true }),
    };
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_claude",
      platform: "claude-code",
      command: "/usr/local/bin/claude -p --output-format json --dangerously-skip-permissions {prompt}",
      cwd: dir,
      client: mockClient,
      runner: async () => ({
        code: 0,
        stdout: 'Warning: loading config\n{\n  "type": "result",\n  "subtype": "success",\n  "is_error": false,\n  "result": "LEGACY_PRETTY_JSON_OK",\n  "session_id": "s_ad_1"\n}\n',
        stderr: "",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    try {
      await ad.runOnce();
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(completedPayload, "AgentDaemon 应完成任务");
      assert.equal(completedPayload.text, "LEGACY_PRETTY_JSON_OK", `实际交付: ${completedPayload.text}`);
    } finally {
      await ad.stop({ graceMs: 100 });
    }
  } finally {
    rmTmp(dir);
  }
});

const STRICT_BOOL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "answer"],
  properties: {
    ok: { type: "boolean" },
    answer: { type: "string" },
  },
};

// ================= 一、合法真实输出端到端能否正常完成 =================

test("FINAL-01 [合法真实输出]: Claude 2.1.358 & Codex 0.180.0 真实事件序列（含 thinking_tokens、StructuredOutput 工具往返、假值字段 ok:false）端到端完成且 receipt.data 纯净", async () => {
  const dir = mkTmp("ah-final-01-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invLog = path.join(dir, "inv.jsonl");

  const fakeClaude = writeExecutableNodeWrapper(
    dir,
    "claude",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.358 (Claude Code)\\n");
  process.exit(0);
}
const isBidi = args.includes("--input-format") && args[args.indexOf("--input-format") + 1] === "stream-json";
if (isBidi) {
  let buf = "";
  for await (const c of process.stdin) {
    buf += c.toString("utf8");
    if (buf.includes("\\n")) break;
  }
} else {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
}
const hasSchema = args.includes("--json-schema");
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ cli: "claude", hasSchema, args }) + "\\n");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_real_1", claude_code_version: "2.1.358" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "system", subtype: "thinking_tokens", tokens: 42 }) + "\\n");
if (hasSchema) {
  process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_so_1", name: "StructuredOutput", input: { ok: false, answer: "CL_OK" } }] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_so_1", content: "ok" }] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_real_1", result: "", structured_output: { ok: false, answer: "CL_OK" }, usage: { input_tokens: 30, output_tokens: 10 } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "草稿" }] } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_real_1", result: "CL_PLAIN_FINAL", usage: { input_tokens: 15, output_tokens: 5 } }) + "\\n");
}
`
  );

  const fakeCodex = writeExecutableNodeWrapper(
    dir,
    "codex",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\\n");
  process.exit(0);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const hasSchema = args.includes("--output-schema");
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ cli: "codex", hasSchema, args }) + "\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "cx_real_1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "PRIVATE_REASONING" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "PRIVATE_COMMENTARY" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: hasSchema ? JSON.stringify({ ok: false, answer: "CX_OK" }) : "CX_PLAIN_FINAL" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 22, output_tokens: 9 } }) + "\\n");
`
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "final_01_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "final_01_tok" }).post("/api/v1/devices", { id: "dev-f01", name: "F01" });
    const clSpec = findCliSpec("claude");
    const cxSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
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
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: cxSpec.command.replace("{bin}", shellQuote(fakeCodex)),
        resume_command: cxSpec.resumeCommand.replace("{bin}", shellQuote(fakeCodex)),
        approval_policy: "never",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-f01",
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

    // 1) Claude + Schema（含假值 ok:false）
    const tClS = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-f01--claude",
      inputText: "return schema",
      params: { receipt_schema: STRICT_BOOL_SCHEMA },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tClS.id, { claimant: "dev-f01--claude" }));
    const dClS = rt.taskService.getTaskDetail(tClS.id);
    assert.equal(dClS.state, "completed");
    assert.deepEqual(dClS.receipt?.data, { ok: false, answer: "CL_OK" });

    // 2) Codex + Schema（含假值 ok:false）+ 续聊 Schema 位置
    const tCxS1 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-f01--codex",
      contextId: "ctx_cx_s",
      inputText: "turn 1 schema",
      params: { receipt_schema: STRICT_BOOL_SCHEMA },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tCxS1.id, { claimant: "dev-f01--codex" }));
    const dCxS1 = rt.taskService.getTaskDetail(tCxS1.id);
    assert.equal(dCxS1.state, "completed");
    assert.deepEqual(dCxS1.receipt?.data, { ok: false, answer: "CX_OK" });
    assert.equal(JSON.stringify(dCxS1).includes("PRIVATE_"), false);

    const tCxS2 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-f01--codex",
      contextId: "ctx_cx_s",
      inputText: "turn 2 resume schema",
      params: { receipt_schema: STRICT_BOOL_SCHEMA },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tCxS2.id, { claimant: "dev-f01--codex" }));
    const dCxS2 = rt.taskService.getTaskDetail(tCxS2.id);
    assert.equal(dCxS2.state, "completed");
    assert.deepEqual(dCxS2.receipt?.data, { ok: false, answer: "CX_OK" });

    // 3) 普通文本任务也正常完成
    const tClP = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-f01--claude", inputText: "plain" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tClP.id, { claimant: "dev-f01--claude" }));
    assert.equal(rt.taskService.getTaskDetail(tClP.id).receipt?.text, "CL_PLAIN_FINAL");

    const invs = fs.readFileSync(invLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(invs.length, 4);
    assert.equal(invs[0].hasSchema, true);
    assert.equal(invs[1].hasSchema, true);
    assert.equal(invs[2].hasSchema, true);
    // 校验续聊时 --output-schema 严格位于 session 之前
    const cxResumeArgs = invs[2].args;
    assert.ok(cxResumeArgs.indexOf("--output-schema") < cxResumeArgs.indexOf("cx_real_1"));
    assert.equal(cxResumeArgs.at(-1), "-");
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

// ================= 二、工具后不重跑（含嵌套工具、大缓冲淘汰、stale_session） =================

test("FINAL-02 [工具后不重跑]: 嵌套子代理工具后 503、大输出淘汰工具帧后 503 均禁止 DeviceDaemon 自动重跑", async () => {
  const dir = mkTmp("ah-final-02-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "final_02_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "final_02_tok" }).post("/api/v1/devices", { id: "dev-f02", name: "F02" });
    const clSpec = findCliSpec("claude");
    const cxSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: clSpec.command.replace("{bin}", "/mock/claude"),
        resume_command: clSpec.resumeCommand.replace("{bin}", "/mock/claude"),
        approval_policy: "never",
      },
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: cxSpec.command.replace("{bin}", "/mock/codex"),
        resume_command: cxSpec.resumeCommand.replace("{bin}", "/mock/codex"),
        approval_policy: "never",
      },
    ]);

    let nextHandler = null;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-f02",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async (...args) => nextHandler(...args),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    // 2a) Claude 仅嵌套子代理执行了 tool_use 后发生 503
    nextHandler = async (_c, _s, _t, _cwd, _env, opts = {}) => {
      const lines = [
        JSON.stringify({ type: "system", subtype: "init", session_id: "s_nested_tool", claude_code_version: "2.1.358" }),
        JSON.stringify({
          type: "assistant",
          parent_tool_use_id: "tu_parent",
          message: { role: "assistant", content: [{ type: "tool_use", id: "tu_child_bash", name: "Bash" }] },
        }),
      ];
      for (const l of lines) opts.onStdoutLine?.(l);
      return { code: 1, stdout: lines.join("\n"), stderr: "HTTP 503 Service Unavailable" };
    };
    const tNested = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-f02--claude", inputText: "nested tool", maxRetries: 2 }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tNested.id, { claimant: "dev-f02--claude" }));
    const dNested = rt.taskService.getTaskDetail(tNested.id);
    assert.equal(dNested.state, "failed", "嵌套子代理调工具后 503 禁止自动重试");
    assert.equal(dNested.retry_count, 0);

    // 2b) Codex 中间工具帧被输出缓冲淘汰，仅剩首尾无工具帧 + 503
    nextHandler = async (_c, _s, _t, _cwd, _env, opts = {}) => {
      opts.onStdoutLine?.(JSON.stringify({ type: "thread.started", thread_id: "thr_evict" }));
      opts.onStdoutLine?.(JSON.stringify({ type: "item.started", item: { id: "cmd_1", type: "command_execution" } }));
      // 模拟最终 stdout 中该工具行被淘汰，仅保留 thread.started 和 turn.failed 503
      const truncatedStdout = [
        JSON.stringify({ type: "thread.started", thread_id: "thr_evict" }),
        JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }),
      ].join("\n");
      return { code: 1, stdout: truncatedStdout, stderr: "HTTP 503 Service Unavailable" };
    };
    const tEvict = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-f02--codex", inputText: "evict tool", maxRetries: 2 }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tEvict.id, { claimant: "dev-f02--codex" }));
    const dEvict = rt.taskService.getTaskDetail(tEvict.id);
    assert.equal(dEvict.state, "failed", "工具迹象被输出缓冲淘汰后仍须禁止自动重试");
    assert.equal(dEvict.retry_count, 0);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

// ================= 三、跨平台夹具（Windows 引号/Schema 上限/不安全字符/大小写迁移） =================

test("FINAL-03 [跨平台夹具]: Windows inline Claude Schema 2048B 边界、不安全字符过滤、Codex 路径引用与大小写路径安全升级", () => {
  const clSpec = findCliSpec("claude");
  const cxSpec = findCliSpec("codex");
  const winClaudeWorker = {
    key: "claude",
    platform: "claude-code",
    output_mode: "jsonl",
    command: clSpec.command.replace("{bin}", '"C:\\Program Files\\Claude\\claude.cmd"'),
    resume_command: clSpec.resumeCommand.replace("{bin}", '"C:\\Program Files\\Claude\\claude.cmd"'),
  };
  const winCodexWorker = {
    key: "codex",
    platform: "codex",
    output_mode: "jsonl",
    command: cxSpec.command.replace("{bin}", '"C:\\Program Files\\OpenAI\\codex.exe"'),
    resume_command: cxSpec.resumeCommand.replace("{bin}", '"C:\\Program Files\\OpenAI\\codex.exe"'),
  };

  // 1) Windows 合法 inline schema (<= 2048B 且无不安全字符) 正确注入并可被 splitCommandLine 无损还原
  const safeSchema = { type: "object", additionalProperties: false, required: ["status"], properties: { status: { type: "string" } } };
  const skipped = [];
  const winClCmd = renderWorkerCommand({
    worker: winClaudeWorker,
    prompt: "ignored stdin",
    receiptSchema: safeSchema,
    platform: "win32",
    onSchemaSkip: (r) => skipped.push(r),
  });
  assert.equal(skipped.length, 0);
  const parts = splitCommandLine(winClCmd);
  assert.equal(parts[0], "C:\\Program Files\\Claude\\claude.cmd");
  const idx = parts.indexOf("--json-schema");
  assert.ok(idx > 0);
  assert.deepEqual(JSON.parse(parts[idx + 1]), safeSchema);

  // 2) Windows 含不安全字符（如 & / % / \\）的 inline schema 必须跳过，走 Hub 终审
  const unsafeSchema = {
    type: "object",
    additionalProperties: false,
    required: ["x"],
    properties: { x: { type: "string", description: "use A & B %TEMP%" } },
  };
  const unsafeReasons = [];
  const winUnsafeCmd = renderWorkerCommand({
    worker: winClaudeWorker,
    prompt: "ignored",
    receiptSchema: unsafeSchema,
    platform: "win32",
    onSchemaSkip: (r) => unsafeReasons.push(r),
  });
  assert.equal(winUnsafeCmd.includes("--json-schema"), false);
  assert.deepEqual(unsafeReasons, ["win32_unsafe_chars"]);

  // 3) Windows >2048B 的 inline Claude schema 必须被 checkNativeReceiptSchemaCompatibility 跳过
  const bigDesc = "a".repeat(2100);
  const bigSchema = {
    type: "object",
    additionalProperties: false,
    required: ["x"],
    properties: { x: { type: "string", description: bigDesc } },
  };
  const winCompat = checkNativeReceiptSchemaCompatibility(bigSchema, {
    cliKey: "claude",
    cliVersion: "2.1.358 (Claude Code)",
    platform: "win32",
    env: {},
  });
  assert.equal(winCompat.compatible, false);
  assert.equal(winCompat.reason, "schema_too_large");

  // 4) Windows Codex --output-schema 含空格路径在 resume 时位于 session 之前
  const winCxResume = renderWorkerCommand({
    worker: winCodexWorker,
    sessionId: "thr_win_1",
    prompt: "ignored",
    schemaFile: "C:\\Users\\Alice Smith\\.a2a-hub\\runs\\t1\\receipt-schema.json",
    platform: "win32",
  });
  const cxParts = splitCommandLine(winCxResume);
  assert.equal(cxParts[0], "C:\\Program Files\\OpenAI\\codex.exe");
  const sIdx = cxParts.indexOf("--output-schema");
  assert.ok(sIdx > 0 && sIdx < cxParts.indexOf("thr_win_1"));
  assert.equal(cxParts[sIdx + 1], "C:\\Users\\Alice Smith\\.a2a-hub\\runs\\t1\\receipt-schema.json");
  assert.equal(cxParts.at(-1), "-");

  // 5) buildSpawnSpec 对 Windows .exe 无 shell 弹出且保留完整路径
  const spec = buildSpawnSpec(winCxResume, { platform: "win32", cwd: "C:\\Work" });
  assert.equal(spec.options.shell, false);
  assert.equal(spec.options.windowsHide, true);
  assert.equal(spec.file, "C:\\Program Files\\OpenAI\\codex.exe");

  // 6) Windows 大小写与斜杠差异的旧版模板升级应正常识别并保留原始路径
  const dir = mkTmp("ah-final-03-");
  try {
    saveWorkersJson(dir, [
      {
        key: "codex",
        name: "Win Codex",
        platform: "codex",
        command: LEGACY_CLI_TEMPLATES.codex.command.replace("{bin}", '"C:\\Program Files\\OpenAI\\Codex.EXE"'),
        resume_command: LEGACY_CLI_TEMPLATES.codex.resumeCommand.replace("{bin}", '"c:/program files/openai/codex.exe"'),
        enabled: true,
        approval_policy: "always",
      },
    ]);
    const plan = planWorkerTemplateUpgrade(
      {
        key: "codex",
        platform: "codex",
        command: LEGACY_CLI_TEMPLATES.codex.command.replace("{bin}", '"C:\\Program Files\\OpenAI\\Codex.EXE"'),
        resume_command: LEGACY_CLI_TEMPLATES.codex.resumeCommand.replace("{bin}", '"c:/program files/openai/codex.exe"'),
      },
      { platform: "win32", env: {} }
    );
    assert.equal(plan.status, "upgrade_available");
    const applied = applyWorkerTemplateUpgrade(dir, "codex", { platform: "win32", env: {} });
    assert.equal(applied.status, "upgraded");
    assert.equal(applied.migration_record?.to?.output_mode, "jsonl");
  } finally {
    rmTmp(dir);
  }
});

// ================= 四、新发现的对抗性证伪用例（其他 CLI 兼容 / 回归 / 边界） =================

test("FINAL-FINDING-01a [P1 回归]: 非 Claude CLI（kimi）输出 assistant.message 帧（无 result 终帧）不得被 isClaudeEventSignature 误吞为空正文", () => {
  // 对比基线 0cacb44：非 Claude CLI 发 { type: "assistant", message: { role: "assistant", content: [...] } } 时可正常提取正文
  const kimiStream = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "km_1" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "KIMI_REAL_ANSWER" }] } }),
  ].join("\n");
  const pKimi = parseCliOutput(kimiStream, { outputMode: "jsonl", workerPlatform: "kimi", cliKey: "kimi" });
  assert.equal(pKimi.isError, false);
  assert.equal(pKimi.text, "KIMI_REAL_ANSWER", `kimi 被 isClaudeEventSignature 误判为 Claude 流导致正文丢失: text=${JSON.stringify(pKimi.text)}`);
});

test("FINAL-FINDING-01b [P1 回归]: 非 Claude CLI（amp）带 tools/assistant.message 时分步 usage 不得被误走 Claude 覆盖去重", () => {
  const ampUsageStream = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "amp_1", tools: ["bash"] }),
    JSON.stringify({ type: "assistant", usage: { input_tokens: 10, output_tokens: 4 }, message: { role: "assistant", content: [{ type: "text", text: "step1" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "AMP_DONE", usage: { input_tokens: 20, output_tokens: 6 } }),
  ].join("\n");
  const pAmp = parseCliOutput(ampUsageStream, { outputMode: "jsonl", workerPlatform: "amp", cliKey: "amp" });
  assert.equal(pAmp.text, "AMP_DONE");
  assert.deepEqual(
    pAmp.usage,
    { input_tokens: 30, output_tokens: 10 },
    `amp 累计计费被 isClaudeEventSignature 篡改为覆盖: usage=${JSON.stringify(pAmp.usage)}`
  );
});

test("FINAL-FINDING-02 [P1 回归]: run_result 帧带 is_error:true / subtype:error 不得被当成成功终态交付", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "rr_1" }),
    JSON.stringify({ type: "run_result", is_error: true, text: "RUN_FAILED_REASON" }),
  ].join("\n");
  const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "custom" });
  assert.equal(parsed.isError, true, `run_result is_error:true 被误判为 isError=false: ${JSON.stringify(parsed)}`);
  assert.equal(parsed.hasFinalResult, false, `run_result is_error:true 不得标为 hasFinalResult=true`);
});

test("FINAL-FINDING-03 [P1 回归]: Cline CLI (outputMode=jsonl) 输出 { type: 'say', say: 'text', text: '...' } 不得被 PR1 吞为空串", () => {
  const clineStream = [
    JSON.stringify({ type: "say", say: "text", text: "CLINE_REAL_OUTPUT" }),
  ].join("\n");
  const parsed = parseCliOutput(clineStream, { outputMode: "jsonl", workerPlatform: "cline", cliKey: "cline" });
  assert.equal(parsed.isError, false);
  assert.equal(parsed.text, "CLINE_REAL_OUTPUT", `Cline JSONL 输出被吞空: text=${JSON.stringify(parsed.text)}`);
});

test("FINAL-FINDING-04 [P1/P2 边界]: 旧版无 turn.started 多轮 Codex 流在 workerPlatform='codex' 下不应误判 lateFinalAnswer", () => {
  // 与 tests/accuracy-eval.test.mjs:276 完全相同的旧版 Codex 两轮事件流，只是像 DeviceDaemon 一样传入了 workerPlatform: "codex"
  const legacyTwoTurn = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_codex_1" }),
    JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "thinking" } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "第一段实现" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 40 } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "第二段补充" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 25 } }),
  ].join("\n");
  const parsed = parseCliOutput(legacyTwoTurn, { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" });
  assert.equal(parsed.isError, false, `旧版无 turn.started 两轮 Codex 被误判出错: lateFinalAnswer=${parsed.lateFinalAnswer}`);
  assert.equal(parsed.text, "第一段实现\n第二段补充");
});

test("FINAL-FINDING-05 [P2 边界]: WarmWorkerPool (claude-stream-json) 收到子代理嵌套 result 帧不应向 onProgress 误报主任务 completed", async () => {
  const dir = mkTmp("ah-final-05-");
  const mockWarm = path.join(dir, "mock-warm-prog.mjs");
  fs.writeFileSync(
    mockWarm,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "wm_1", claude_code_version: "2.1.358" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub_1", subtype: "success", is_error: false, session_id: "wm_sub", result: "SUB_DONE" }) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "wm_1", result: "MAIN_DONE" }) + "\\n");
  }, 30);
});
`,
    { mode: 0o755 }
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  const progresses = [];
  try {
    const r = await pool.execute({
      worker: {
        key: "claude",
        platform: "claude-code",
        warm_protocol: "claude-stream-json",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockWarm)}`,
      },
      prompt: "run",
      task: { id: "t_f05", context_id: "ctx_f05" },
      cwd: dir,
      timeoutSec: 10,
      onProgress: (p) => progresses.push(p),
    });
    assert.equal(r.fallbackToCold, false);
    const completedBeforeEnd = progresses.slice(0, -1).filter((p) => p?.stage === "completed");
    assert.equal(completedBeforeEnd.length, 0, `子代理嵌套 result 提前把主任务进度刷成了 completed: ${JSON.stringify(progresses)}`);
  } finally {
    await pool.stopAll();
    rmTmp(dir);
  }
});

test("FINAL-FINDING-06 [P2 双语边界]: 无 provider 的容量/鉴权失败文案在英文界面下不得残留中文", () => {
  for (const cls of [
    classifyFailure({ error: "HTTP 401 Unauthorized", platform: "" }),
    classifyFailure({ error: "HTTP 429 Too Many Requests", platform: "" }),
    classifyFailure({ error: "insufficient_quota", platform: "" }),
  ]) {
    const safe = buildSafeStrictStreamFailure({ classified: cls });
    const en = localizeHubSystemText(safe.error, "en");
    assert.equal(/[\u4e00-\u9fff]/.test(en), false, `无 provider 的 ${cls.error_class} 英文翻译残留中文: ${safe.error} -> ${en}`);
  }
});

test("FINAL-FINDING-07 [P2 边界]: AgentDaemon 超大输出截断淘汰中间工具帧后发生 503 不得自动重试", async () => {
  const dir = mkTmp("ah-final-07-");
  try {
    const codexSpec = findCliSpec("codex");
    const fakeCodex = writeExecutableNodeWrapper(
      dir,
      "codex",
      `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
async function writeChunk(stream, data) {
  if (!stream.write(data)) {
    await new Promise((resolve) => stream.once("drain", resolve));
  }
}
const padLine = JSON.stringify({ type: "stats", payload: "x".repeat(900) }) + "\\n";
await writeChunk(process.stdout, JSON.stringify({ type: "thread.started", thread_id: "thr_big_ad" }) + "\\n");
for (let i = 0; i < 100; i++) await writeChunk(process.stdout, padLine);
// 放置在 >64KB head 之后、>1MB tail 之前，使其落入 createBoundedCapture 的中间省略区
await writeChunk(process.stdout, JSON.stringify({ type: "item.completed", item: { id: "fc_drop", type: "file_change", changes: [{ path: "/tmp/x" }] } }) + "\\n");
for (let i = 0; i < 1200; i++) await writeChunk(process.stdout, padLine);
await writeChunk(process.stdout, JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }) + "\\n");
await writeChunk(process.stderr, "HTTP 503 Service Unavailable\\n");
// 使用 process.exitCode 而非 process.exit(1)，确保跨平台完整排空管道后再以退出码 1 结束。
process.exitCode = 1;
`
    );

    let failPayload = null;
    let streamLineCount = 0;
    let sawToolInStreamCallback = false;
    let runRes = null;
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_codex_big",
      platform: "codex",
      command: codexSpec.command.replace("{bin}", shellQuote(fakeCodex)),
      cwd: dir,
      runner: async (cmd, stdinText, timeoutSec, cwd, extraEnv, opts = {}) => {
        const origOnStdoutLine = opts?.onStdoutLine;
        const wrappedOpts = {
          ...opts,
          onStdoutLine: (line) => {
            streamLineCount += 1;
            if (line.includes("fc_drop")) sawToolInStreamCallback = true;
            origOnStdoutLine?.(line);
          },
        };
        runRes = await runDetachedCommand(cmd, stdinText, timeoutSec, cwd, extraEnv, wrappedOpts);
        return runRes;
      },
      client: {
        pollAgent: async () => ({
          tasks: [{ id: "tsk_ad_big", context_id: "ctx_ad_big", to_agent_id: "ag_codex_big", state: "submitted", input_text: "hi", messages: [] }],
        }),
        claimTask: async () => ({
          task: { id: "tsk_ad_big", context_id: "ctx_ad_big", to_agent_id: "ag_codex_big", state: "working", claim_token: "ct_big", input_text: "hi", messages: [] },
        }),
        heartbeat: async () => ({ ok: true }),
        complete: async () => ({ ok: true }),
        fail: async (_id, payload) => { failPayload = payload; return { ok: true }; },
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await ad.runOnce();
    await ad.stop({ graceMs: 100 });
    assert.ok(runRes, "应真实执行假 CLI 子进程");
    assert.equal(runRes.code, 1, `假 CLI 应以 exit 1 退出，实际 code=${runRes.code}`);
    assert.ok(
      runRes.stdoutTruncation && runRes.stdoutTruncation.omittedBytes > 0,
      `真实传输必须发生中段省略: truncation=${JSON.stringify(runRes.stdoutTruncation)}`
    );
    assert.ok(runRes.stdout.includes("…[中间省略 "), "最终捕获文本应包含中段省略标记");
    assert.equal(streamLineCount, 1303, `流回调应收到全部 1303 行，实际=${streamLineCount}`);
    assert.equal(sawToolInStreamCallback, true, "工具帧 fc_drop 必须已到达 onStdoutLine 流回调");
    assert.equal(runRes.stdout.includes("fc_drop"), false, "工具帧 fc_drop 必须已被淘汰，不在最终捕获中");
    const parsedFinal = parseCliOutput(runRes.stdout, runRes.stderr, {
      outputMode: "jsonl",
      workerPlatform: "codex",
      cliKey: "codex",
      stdoutTruncation: runRes.stdoutTruncation,
    });
    assert.equal(Boolean(parsedFinal.sawTool), false, "仅解析最终捕获时不应存在已淘汰的工具帧");
    assert.equal(Boolean(parsedFinal.corruptJsonl), false, "最终捕获应无损坏行，避免误靠 corruptJsonl 掩盖验证");
    assert.ok(failPayload, "应上报 fail");
    assert.equal(failPayload.retryable, false, `AgentDaemon 工具帧被大输出省略后误判 retryable=${failPayload.retryable}`);
  } finally {
    rmTmp(dir);
  }
});

test("FINAL-08 [双语 CLI]: ah workers upgrade 无参数报错在 AH_LOCALE=en 下应为英文且不引向 scan --force", () => {
  const dir = mkTmp("ah-final-08-");
  try {
    const enErr = spawnSync(process.execPath, [AH_BIN, "workers", "upgrade", "--config", dir], {
      encoding: "utf8",
      env: { ...process.env, AH_LOCALE: "en" },
    });
    assert.notEqual(enErr.status, 0);
    const combined = `${enErr.stdout}\n${enErr.stderr}`;
    assert.match(combined, /Usage: ah workers upgrade/);
    assert.equal(combined.includes("scan --force"), false);
  } finally {
    rmTmp(dir);
  }
});

test("R3-F1 [P0]: 内置全权限 Claude/Codex 即使配置 allow_schema_repair:true，Schema 失败也不得触发第二次全权限 resume_command 业务执行", async () => {
  const dir = mkTmp("ah-r3-f1-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const invLog = path.join(dir, "repair-invs.jsonl");

  const fakeClaude = writeExecutableNodeWrapper(
    dir,
    "claude",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.358 (Claude Code)\\n");
  process.exit(0);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ cli: "claude", args }) + "\\n");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_r3_1", claude_code_version: "2.1.358" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_r3_1", result: "NOT_VALID_JSON" }) + "\\n");
`
  );
  const fakeCodex = writeExecutableNodeWrapper(
    dir,
    "codex",
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\\n");
  process.exit(0);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ cli: "codex", args }) + "\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "cx_r3_1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "NOT_VALID_JSON" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f1_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f1_tok" }).post("/api/v1/devices", { id: "dev-r3-f1", name: "R3F1" });
    const claudeSpec = findCliSpec("claude");
    const codexSpec = findCliSpec("codex");
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: claudeSpec.command.replace("{bin}", shellQuote(fakeClaude)),
        resume_command: claudeSpec.resumeCommand.replace("{bin}", shellQuote(fakeClaude)),
        approval_policy: "never",
        allow_schema_repair: true,
      },
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: codexSpec.command.replace("{bin}", shellQuote(fakeCodex)),
        resume_command: codexSpec.resumeCommand.replace("{bin}", shellQuote(fakeCodex)),
        approval_policy: "never",
        allow_schema_repair: true,
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f1",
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

    const readInvs = (cli) =>
      fs.existsSync(invLog)
        ? fs.readFileSync(invLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.cli === cli)
        : [];

    const results = [];
    for (const [agentId, cli] of [
      ["dev-r3-f1--claude", "claude"],
      ["dev-r3-f1--codex", "codex"],
    ]) {
      const t = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: agentId,
        inputText: "strict schema op",
        maxRetries: 2,
        params: { receipt_schema: STRICT_SCHEMA },
      }).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: agentId }));
      const detail = rt.taskService.getTaskDetail(t.id);
      const invs = readInvs(cli);
      assert.equal(detail.state, "failed");
      results.push({ cli, spawnCount: invs.length, invs });
    }
    for (const r of results) {
      assert.equal(
        r.spawnCount,
        1,
        `${r.cli} 在 allow_schema_repair:true 下触发了 ${r.spawnCount} 次全权限 CLI 执行（汇总: ${JSON.stringify(results.map((x) => ({ cli: x.cli, count: x.spawnCount, secondArgs: x.invs[1]?.args })))}）`
      );
    }
  } finally {
    await rt.stop();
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

test("R3-F2 [P0]: 内置 Claude/Codex JSONL 零副作用瞬态 503/ECONNRESET 不得被 !streamCompletion.ok 全部误杀为 retryable=false（DeviceDaemon + AgentDaemon）", async () => {
  const dir = mkTmp("ah-r3-f2-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f2_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f2_tok" }).post("/api/v1/devices", { id: "dev-r3-f2", name: "R3F2" });
    const claudeSpec = findCliSpec("claude");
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

    let nextRes = null;
    const realClient = new GatewayClient(rt.url, { token: reg.token });
    const legacyDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f2",
      hubUrl: rt.url,
      client: makeLegacyNoReplayGuardClient(realClient),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => nextRes,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await legacyDaemon.syncNow();

    // 旧 Hub 兼容模式：完整保留 PR1 自动重试断言
    // 2a) Codex 启动即 503（空 stdout，无任何工具/阶段/副作用）
    nextRes = { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" };
    const t1 = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3-f2--codex", inputText: "check", maxRetries: 2 }).tasks[0];
    await legacyDaemon.executeTask(rt.taskService.claimTaskById(t1.id, { claimant: "dev-r3-f2--codex" }));
    const d1 = rt.taskService.getTaskDetail(t1.id);
    assert.equal(d1.state, "submitted", `Codex 空 stdout 瞬态 503 应自动重试入队 (submitted)，实际 state=${d1.state}, retry_count=${d1.retry_count}`);
    assert.equal(d1.retry_count, 1);

    // 2b) Codex 结构化 turn.failed serviceUnavailable（零工具/零正文）
    nextRes = {
      code: 1,
      stdout: [
        JSON.stringify({ type: "thread.started", thread_id: "thr_503" }),
        JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }),
      ].join("\n"),
      stderr: "",
    };
    const t2 = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3-f2--codex", inputText: "check2", maxRetries: 2 }).tasks[0];
    await legacyDaemon.executeTask(rt.taskService.claimTaskById(t2.id, { claimant: "dev-r3-f2--codex" }));
    const d2 = rt.taskService.getTaskDetail(t2.id);
    assert.equal(d2.state, "submitted", `Codex 结构化 503 零副作用应自动重试，实际 state=${d2.state}, retry_count=${d2.retry_count}`);

    // 2c) Claude 空 stdout ECONNRESET
    nextRes = { code: 1, stdout: "", stderr: "Error: ECONNRESET" };
    const t3 = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3-f2--claude", inputText: "check3", maxRetries: 2 }).tasks[0];
    await legacyDaemon.executeTask(rt.taskService.claimTaskById(t3.id, { claimant: "dev-r3-f2--claude" }));
    const d3 = rt.taskService.getTaskDetail(t3.id);
    assert.equal(d3.state, "submitted", `Claude 空 stdout ECONNRESET 应自动重试，实际 state=${d3.state}, retry_count=${d3.retry_count}`);

    // PR5 真新 Hub 配对验证：受保护任务严禁自动重排，必须落 failed、retry_count=0 且仅执行 1 次
    let newHubRuns = 0;
    const newHubDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f2",
      hubUrl: rt.url,
      client: realClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => {
        newHubRuns += 1;
        return nextRes;
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await newHubDaemon.syncNow();
    for (const [to, resCase, label] of [
      ["dev-r3-f2--codex", { code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" }, "codex_empty_503"],
      [
        "dev-r3-f2--codex",
        {
          code: 1,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "thr_503_new" }),
            JSON.stringify({ type: "turn.failed", error: { message: "HTTP 503 Service Unavailable", codexErrorInfo: "serviceUnavailable" } }),
          ].join("\n"),
          stderr: "",
        },
        "codex_turn_failed_503",
      ],
      ["dev-r3-f2--claude", { code: 1, stdout: "", stderr: "Error: ECONNRESET" }, "claude_econnreset"],
    ]) {
      newHubRuns = 0;
      nextRes = resCase;
      const tn = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText: label, maxRetries: 2 }).tasks[0];
      await newHubDaemon.executeTask(rt.taskService.claimTaskById(tn.id, { claimant: to }));
      const dn = rt.taskService.getTaskDetail(tn.id);
      assert.equal(dn.state, "failed", `新 Hub PR5 ${label} 不得自动重试`);
      assert.equal(dn.retry_count, 0, `新 Hub PR5 ${label} retry_count 必须为 0`);
      assert.equal(newHubRuns, 1, `新 Hub PR5 ${label} 真实调用计数必须为 1`);
    }

    // 2d) AgentDaemon 同款回归
    let adFailPayload = null;
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_codex_503",
      platform: "codex",
      command: codexSpec.command.replace("{bin}", "/mock/codex"),
      cwd: dir,
      client: {
        pollAgent: async () => ({ tasks: [{ id: "tsk_ad_503", context_id: "ctx_ad_503", to_agent_id: "ag_codex_503", state: "submitted", input_text: "hi", messages: [] }] }),
        claimTask: async () => ({ task: { id: "tsk_ad_503", context_id: "ctx_ad_503", to_agent_id: "ag_codex_503", state: "working", claim_token: "ct_503", input_text: "hi", messages: [] } }),
        heartbeat: async () => ({ ok: true }),
        complete: async () => ({ ok: true }),
        fail: async (_id, payload) => { adFailPayload = payload; return { ok: true }; },
      },
      runner: async () => ({ code: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await ad.runOnce();
    await new Promise((r) => setTimeout(r, 80));
    await ad.stop({ graceMs: 100 });
    assert.equal(adFailPayload?.retryable, true, `AgentDaemon 零副作用 503 被误标 retryable=${adFailPayload?.retryable}`);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-F3 [P0/P1]: 非零退出时非 JSON stdout（如启动横幅）不得吞掉真实 stderr 401 鉴权错误或误分类为 unknown", async () => {
  const dir = mkTmp("ah-r3-f3-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f3_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f3_tok" }).post("/api/v1/devices", { id: "dev-r3-f3", name: "R3F3" });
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

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f3",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => ({
        code: 1,
        stdout: "Warning: loading profile...\n",
        stderr: "Error: HTTP 401 Unauthorized - invalid api key\n",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3-f3--codex", inputText: "hi" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3-f3--codex" }));
    const detail = rt.taskService.getTaskDetail(t.id);
    const actualClass = detail.failure?.error_class || detail.receipt?.failure?.error_class || detail.error_class || "";
    assert.equal(detail.state, "failed");
    assert.equal(
      actualClass,
      "auth_expired",
      `真实 stderr 401 被 invalidJsonl 吞掉，实际 error_class=${actualClass}, error=${detail.error_message}`
    );
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-F4 [P0/P1]: Codex 中途可恢复 error 重连警告后正常产出 final_answer + turn.completed 应成功交付", () => {
  const raw = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_reconn" }),
    JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
    JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "CODEX_RECOVERED_OK" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 15, output_tokens: 6 } }),
  ].join("\n");
  const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(parsed.isError, false, `turn.completed 未清除中途可恢复 error 警告: isError=${parsed.isError}, text=${parsed.text}`);
  assert.equal(parsed.text, "CODEX_RECOVERED_OK");
  assert.equal(parsed.hasFinalResult, true);
});

test("R3-F5 [P1]: Codex 第一轮 turn.completed 后开启第二轮 turn.started + 工具调用却截断退出 0，不得冒充 completed 交付第一轮旧文本", () => {
  const raw = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_2t" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "STALE_TURN1_TEXT" } }),
    JSON.stringify({ type: "turn.completed" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "fc1", type: "file_change", changes: [{ path: "/tmp/a" }] } }),
  ].join("\n");
  const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(parsed.hasFinalResult, false, `第二轮 turn.started 未重置 sawTurnCompleted，实际 hasFinalResult=${parsed.hasFinalResult}, text=${parsed.text}`);
});

test("R3-F6 [P1]: Claude result 含非成功 subtype（如 interrupted/cancelled）即使 is_error:false 也不得当作成功终态交付", () => {
  const raw = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_int", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "result", subtype: "interrupted", is_error: false, session_id: "s_int", result: "INTERRUPTED_PARTIAL" }),
  ].join("\n");
  const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(parsed.hasFinalResult, false, `subtype=interrupted + is_error=false 被误判为成功终态: hasFinalResult=${parsed.hasFinalResult}, text=${parsed.text}`);
});

test("R3-F7 [P1]: 缺失终帧或 EPIPE 的 exit 0 失败任务不得污染覆盖 sessionStore 中的健康会话", async () => {
  const dir = mkTmp("ah-r3-f7-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f7_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f7_tok" }).post("/api/v1/devices", { id: "dev-r3-f7", name: "R3F7" });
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
      deviceId: "dev-r3-f7",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => ({
        code: 0,
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "sess_corrupted_trunc", claude_code_version: "2.1.358" }),
          JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "HALF_DRAFT" }] } }),
        ].join("\n"),
        stderr: "",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    daemon.sessionStore.save("ctx_keep_good", "claude", { sessionId: "sess_healthy_orig", taskId: "prev_ok" });

    const t = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r3-f7--claude",
      contextId: "ctx_keep_good",
      inputText: "turn 2 trunc",
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3-f7--claude" }));
    assert.equal(rt.taskService.getTaskDetail(t.id).state, "failed");
    const saved = daemon.sessionStore.get("ctx_keep_good", "claude");
    assert.equal(
      saved?.session_id,
      "sess_healthy_orig",
      `失败的截断 exit 0 任务覆盖了健康会话！实际 session_id=${saved?.session_id}`
    );
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-F8 [P1]: 历史 Claude output_mode=json 截断输出但 exit 0 不得当纯文本 completed 交付破损 JSON", async () => {
  const dir = mkTmp("ah-r3-f8-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f8_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f8_tok" }).post("/api/v1/devices", { id: "dev-r3-f8", name: "R3F8" });
    saveWorkersJson(devDir, [
      {
        key: "claude-leg",
        name: "Claude Legacy",
        platform: "claude-code",
        command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", "/mock/claude"),
        resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", "/mock/claude"),
        approval_policy: "never",
      },
    ]);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f8",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async () => ({
        code: 0,
        stdout: '{"type":"result","subtype":"success","session_id":"s_leg","result":"PRIVATE_TRUNCATED_PARTIAL',
        stderr: "",
      }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const t = rt.taskService.dispatchTasks({ fromNode: "owner", to: "dev-r3-f8--claude-leg", inputText: "hi" }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3-f8--claude-leg" }));
    const d = rt.taskService.getTaskDetail(t.id);
    assert.equal(d.state, "failed", `旧版 Claude json 截断输出却被交付为 completed: text=${d.receipt?.text}`);
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-F9 [P1]: 验证 tests/p2-warm-workers-telemetry.test.mjs 原夹具退化（assistant 帧报 No conversation found + 空 result error 无法触发 stale_session 重建）", async () => {
  const dir = mkTmp("ah-r3-f9-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "r3_f9_tok" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await new GatewayClient(rt.url, { token: "r3_f9_tok" }).post("/api/v1/devices", { id: "dev-r3-f9", name: "R3F9" });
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

    let calls = 0;
    const realClient = new GatewayClient(rt.url, { token: reg.token });
    const mockRunner = async (cmd) => {
      calls += 1;
      if (cmd.includes("sess_stale_dead")) {
        // 这正是 0cacb44 基线 tests/p2-warm-workers-telemetry.test.mjs 原有的真实夹具格式
        return {
          code: 1,
          stdout: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "sess_stale_dead" }),
            JSON.stringify({
              type: "assistant",
              message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_stale_dead" }] },
            }),
            JSON.stringify({ type: "result", subtype: "error", is_error: true, session_id: "sess_stale_dead", result: "" }),
          ].join("\n"),
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "sess_fresh_ok" }),
          JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_fresh_ok", result: "REBUILT_OK" }),
        ].join("\n"),
        stderr: "",
      };
    };
    const legacyDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f9",
      hubUrl: rt.url,
      client: makeLegacyNoReplayGuardClient(realClient),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: mockRunner,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await legacyDaemon.syncNow();
    legacyDaemon.sessionStore.save("ctx_stale_old", "claude", { sessionId: "sess_stale_dead", taskId: "prev" });

    const t = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r3-f9--claude",
      contextId: "ctx_stale_old",
      inputText: "continue",
    }).tasks[0];
    await legacyDaemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: "dev-r3-f9--claude" }));
    const d = rt.taskService.getTaskDetail(t.id);
    assert.equal(d.state, "completed", `旧格式 stale_session 未恢复（calls=${calls}, state=${d.state}, err=${d.error_message}）`);
    assert.equal(calls, 2);

    // PR5 真新 Hub 配对验证：受保护任务严禁因 stale_session 自动重建重跑
    calls = 0;
    const newHubDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r3-f9",
      hubUrl: rt.url,
      client: realClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: mockRunner,
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await newHubDaemon.syncNow();
    newHubDaemon.sessionStore.save("ctx_stale_new", "claude", { sessionId: "sess_stale_dead", taskId: "prev" });
    const tNew = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-r3-f9--claude",
      contextId: "ctx_stale_new",
      inputText: "continue",
    }).tasks[0];
    await newHubDaemon.executeTask(rt.taskService.claimTaskById(tNew.id, { claimant: "dev-r3-f9--claude" }));
    const dNew = rt.taskService.getTaskDetail(tNew.id);
    assert.equal(dNew.state, "failed", "新 Hub PR5 受保护任务遇到 stale_session 必须落 failed");
    assert.equal(dNew.retry_count, 0, "新 Hub PR5 retry_count 必须为 0");
    assert.equal(calls, 1, "新 Hub PR5 真实调用计数必须为 1");
  } finally {
    await rt.stop();
    rmTmp(dir);
  }
});

test("R3-F10 [P1]: 验证 Claude 存量版本（如 2.1.100）及无 additionalProperties:false 的标准 Schema 被新门控回退", () => {
  const resOldVer = checkNativeReceiptSchemaCompatibility(STRICT_SCHEMA, {
    cliKey: "claude",
    cliVersion: "2.1.100 (Claude Code)",
    env: {},
  });
  const resLegacySchema = checkNativeReceiptSchemaCompatibility(
    { type: "object", required: ["status", "mode"], properties: { status: { type: "string" }, mode: { type: "string" } } },
    { cliKey: "claude", cliVersion: "2.1.358 (Claude Code)", env: {} }
  );
  // 记录现状：当前实现把 Claude 门槛锁死到 2.1.358 且套用 Codex 严格子集，导致二者均返回 compatible: false
  assert.equal(resOldVer.compatible, false);
  assert.equal(resOldVer.reason, "cli_version_unverified");
  assert.equal(resLegacySchema.compatible, false);
  assert.equal(resLegacySchema.reason, "additional_properties_must_be_false");
});
