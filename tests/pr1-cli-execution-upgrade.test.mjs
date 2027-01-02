import { pairTestDevice } from "./pair-fixture.mjs";
// PR 1 综合回归测试：模板升级、stdin 背压/EOF/EPIPE、共享流式事件语义、Codex 原生 Schema 子集、两步流程与本机面板/CLI 安全迁移。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import {
  LEGACY_CLI_TEMPLATES,
  applyWorkerTemplateUpgrade,
  computeWorkerTemplateFingerprint,
  discoverLocalWorkers,
  findCliSpec,
  planWorkerTemplateUpgrade,
  resolveWorkerOutputMode,
} from "../src/core/cli-catalog.mjs";
import { runWorkerTemplateUpgrade } from "../src/cli/workers.mjs";
import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { WarmWorkerPool } from "../src/core/worker-transport.mjs";
import { setLocale } from "../src/web/i18n.js";
import { store as webStore, setState as setWebState } from "../src/web/state.js";
import { renderDeviceDrawer, clearDeviceDrawerCache } from "../src/web/components/device-drawer.js";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { classifyFailure, normalizeCliFailureMeta } from "../src/core/failure-classify.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { runDetachedCommand } from "../src/core/proc.mjs";
import {
  checkNativeReceiptSchemaCompatibility,
  compareSemver,
  parseCliSemver,
} from "../src/core/receipt-schema.mjs";
import { classifyStreamEvent, parseCliOutput, renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { extractStreamProgressHint } from "../src/core/worker-transport.mjs";

const AH_BIN = path.resolve("bin/ah.mjs");
const FIXTURES = JSON.parse(fs.readFileSync(path.resolve("tests/fixtures/pr1-cli-streams.json"), "utf8"));

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function rawHttp({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function loginLocalUi(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttp({ port: rt.port, reqPath: `${u.pathname}${u.search}`, headers: { Host: `127.0.0.1:${rt.port}` } });
  assert.equal(r.status, 302);
  const cookiePair = (Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"][0] : String(r.headers["set-cookie"] || "")).split(";")[0];
  const ses = await rawHttp({ port: rt.port, reqPath: "/local-api/v1/session", headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair } });
  assert.equal(ses.status, 200);
  return { cookiePair, csrfToken: ses.json.csrf_token };
}

test("PR1-1: 内置 Claude/Codex 新模板、防递归提示、schema_args 位置与单次注入、回退开关", () => {
  const claude = findCliSpec("claude");
  const codex = findCliSpec("codex");

  assert.equal(claude.outputMode, "jsonl");
  assert.match(claude.command, /-p --output-format stream-json --verbose/);
  assert.match(claude.resumeCommand, /--resume \{session\} -p --output-format stream-json --verbose/);
  assert.equal(claude.command.includes("{prompt}"), false);
  assert.equal(claude.resumeCommand.includes("{prompt}"), false);
  assert.ok(claude.command.includes("{schema_args}"));
  assert.ok(claude.resumeCommand.includes("{schema_args}"));
  assert.match(claude.promptHint, /切勿.*反向派单/);

  assert.equal(codex.outputMode, "jsonl");
  assert.ok(codex.command.endsWith("{schema_args} -"));
  assert.ok(codex.resumeCommand.endsWith("{schema_args} {session} -"));
  assert.equal(codex.command.includes("{prompt}"), false);
  assert.equal(codex.resumeCommand.includes("{prompt}"), false);
  assert.deepEqual(codex.schemaFlag, { flag: "--output-schema", mode: "file", verifiedMinVersion: "0.180.0" });
  assert.match(codex.promptHint, /切勿.*反向派单/);

  // 续聊中 {schema_args} 显式位于 {session} 之前，且重复占位符只注入一次
  const codexResumeCmd = renderWorkerCommand({
    worker: {
      key: "codex",
      platform: "codex",
      model_flag: codex.modelFlag,
      command: codex.command,
      resume_command: codex.resumeCommand,
    },
    sessionId: "thr_abc",
    prompt: "ignored",
    schemaFile: "/tmp/s.json",
  });
  assert.ok(codexResumeCmd.indexOf("--output-schema") > 0);
  assert.ok(codexResumeCmd.indexOf("--output-schema") < codexResumeCmd.indexOf("thr_abc"));
  assert.equal((codexResumeCmd.match(/--output-schema/g) || []).length, 1);

  const dupSchemaCmd = renderWorkerCommand({
    worker: {
      key: "codex",
      platform: "codex",
      command: "codex exec --json {schema_args} {schema_args} {session} -",
      resume_command: "codex exec resume --json {schema_args} {schema_args} {session} -",
    },
    sessionId: "thr_dup",
    prompt: "ignored",
    schemaFile: "/tmp/dup.json",
  });
  assert.equal((dupSchemaCmd.match(/--output-schema/g) || []).length, 1);
  assert.ok(dupSchemaCmd.indexOf("--output-schema") < dupSchemaCmd.indexOf("thr_dup"));

  // 无 {schema_args} 占位符的自定义 Codex resume 模板仍把 --output-schema 放到 {session} 前
  const fallbackResumeCmd = renderWorkerCommand({
    worker: {
      key: "codex",
      platform: "codex",
      command: "codex exec --json -",
      resume_command: "codex exec resume --json {session} -",
    },
    sessionId: "thr_fb",
    prompt: "ignored",
    schemaFile: "/tmp/fb.json",
  });
  assert.ok(fallbackResumeCmd.indexOf("--output-schema") < fallbackResumeCmd.indexOf("thr_fb"));

  // AH_LEGACY_CLI_TEMPLATES=1 回退开关恢复旧版模板生成
  const legacyDiscovered = discoverLocalWorkers({
    whichFn: (bin) => (bin === "claude" || bin === "codex" ? `/mock/${bin}` : null),
    env: { AH_LEGACY_CLI_TEMPLATES: "1" },
  });
  const legacyClaude = legacyDiscovered.find((w) => w.key === "claude");
  const legacyCodex = legacyDiscovered.find((w) => w.key === "codex");
  assert.equal(legacyClaude.output_mode, "json");
  assert.ok(legacyClaude.command.includes("--output-format json"));
  assert.ok(legacyClaude.command.includes("{prompt}"));
  assert.ok(legacyCodex.command.includes("{prompt}"));

  // 未设置 output_mode 的历史 Claude json 模板仍按 json 解析
  assert.equal(resolveWorkerOutputMode({ key: "claude", platform: "claude-code", command: LEGACY_CLI_TEMPLATES.claude.command }), "json");
  assert.equal(resolveWorkerOutputMode({ key: "claude", platform: "claude-code", command: claude.command }), "jsonl");
  assert.equal(resolveWorkerOutputMode({ key: "claude", platform: "claude-code", output_mode: "text", command: claude.command }), "text");
});

test("PR1-2: 合成样本回放与共享事件判定（commentary/final_answer、structured_output、错误优先、usage 去重、工具迹象、未知帧隔离）", () => {
  for (const sample of FIXTURES.samples) {
    const raw = sample.events.map((e) => JSON.stringify(e)).join("\n");
    const parsed = parseCliOutput(raw, {
      outputMode: sample.output_mode,
      workerPlatform: sample.worker_platform,
      hasReceiptSchema: Boolean(sample.has_receipt_schema),
    });
    const exp = sample.expected;
    assert.equal(parsed.isError, exp.isError, `${sample.id}: isError mismatch`);
    if (exp.text !== undefined) assert.equal(parsed.text, exp.text, `${sample.id}: text mismatch`);
    if (exp.sessionId !== undefined) assert.equal(parsed.sessionId, exp.sessionId, `${sample.id}: sessionId mismatch`);
    if (exp.hasExtractedText !== undefined) assert.equal(parsed.hasExtractedText, exp.hasExtractedText, `${sample.id}: hasExtractedText mismatch`);
    if (exp.hasFinalResult !== undefined) assert.equal(parsed.hasFinalResult, exp.hasFinalResult, `${sample.id}: hasFinalResult mismatch`);
    if (exp.structuredOutput !== undefined) assert.deepEqual(parsed.structuredOutput, exp.structuredOutput, `${sample.id}: structuredOutput mismatch`);
    if (exp.usage !== undefined) assert.deepEqual(parsed.usage, exp.usage, `${sample.id}: usage mismatch`);
    if (exp.sawTool !== undefined) assert.equal(parsed.sawTool, exp.sawTool, `${sample.id}: sawTool mismatch`);
    if (exp.toolTraces !== undefined) assert.deepEqual(parsed.toolTraces, exp.toolTraces, `${sample.id}: toolTraces mismatch`);
    if (exp.stageContains !== undefined) assert.ok(String(parsed.stageText || "").includes(exp.stageContains), `${sample.id}: stageText mismatch`);
    if (exp.errorSubtype !== undefined) assert.equal(parsed.errorMeta?.subtype, exp.errorSubtype, `${sample.id}: errorSubtype mismatch`);
  }

  // 四种此前漏报的工具样本现均有安全进度提示且不泄露路径/查询/工具正文
  const toolSamples = [
    { type: "item.completed", item: { id: "fc1", type: "file_change", changes: [{ path: "/secret/file.ts" }] } },
    { type: "item.completed", item: { id: "ct1", type: "collab_tool_call", prompt: "SECRET_COLLAB" } },
    { type: "item.completed", item: { id: "ws1", type: "web_search", query: "SECRET_QUERY" } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "SECRET_TOOL_RESULT" }] } },
  ];
  for (const ev of toolSamples) {
    const hint = extractStreamProgressHint(JSON.stringify(ev));
    assert.ok(hint?.progress, `应产出进度提示: ${JSON.stringify(ev)}`);
    const serializedHint = JSON.stringify(hint);
    assert.equal(/secret/i.test(serializedHint), false, "进度提示不得泄露路径/查询/工具原文");
    const c = classifyStreamEvent(ev);
    assert.equal(c.sawTool, true);
  }

  // 嵌套子代理帧（parent_tool_use_id 非空）、控制帧、统计帧与未知帧均不得成为主正文
  const polluted = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_iso", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "control_response", result: "CONTROL_NOISE" }),
    JSON.stringify({ type: "stats", text: "STATS_NOISE" }),
    JSON.stringify({ type: "unknown_future_frame", text: "UNKNOWN_NOISE", result: "UNKNOWN_RESULT" }),
    JSON.stringify({ type: "assistant", parent_tool_use_id: "tu_sub", message: { role: "assistant", content: [{ type: "text", text: "SUBAGENT_NOISE" }] } }),
    JSON.stringify({ type: "result", parent_tool_use_id: "tu_sub", subtype: "success", is_error: false, result: "SUBAGENT_RESULT_NOISE" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s_iso", result: "MAIN_ONLY" }),
  ].join("\n");
  const isoParsed = parseCliOutput(polluted, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(isoParsed.text, "MAIN_ONLY");
  assert.equal(isoParsed.isError, false);

  // 错误 subtype 即使显式带 is_error: false 也不得吞错；错误帧后残留 assistant 正文仍错误优先
  const errOverride = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_err", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: false, errors: ["Real failure"] }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "RESIDUAL_BODY" }] } }),
  ].join("\n");
  const errParsed = parseCliOutput(errOverride, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(errParsed.isError, true);
  assert.equal(errParsed.text, "Real failure");

  // Claude 跨轮两个 result 帧各自去重本轮中间顶层分片并正常跨轮累加
  const twoTurnClaude = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_2t", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", usage: { input_tokens: 20, output_tokens: 8 }, message: { role: "assistant", content: [{ type: "text", text: "t1" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "r1", usage: { input_tokens: 20, output_tokens: 8 } }),
    JSON.stringify({ type: "assistant", usage: { input_tokens: 15, output_tokens: 5 }, message: { role: "assistant", content: [{ type: "text", text: "t2" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "r2", usage: { input_tokens: 15, output_tokens: 5 } }),
  ].join("\n");
  const twoTurnParsed = parseCliOutput(twoTurnClaude, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.deepEqual(twoTurnParsed.usage, { input_tokens: 35, output_tokens: 13 });

  // Claude 截断无 result 终帧不把草稿抬成交付
  const truncatedClaude = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s_trunc", claude_code_version: "2.1.358" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "DRAFT_BEFORE_CRASH" }] } }),
  ].join("\n");
  const truncParsed = parseCliOutput(truncatedClaude, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(truncParsed.hasExtractedText, false);
  assert.equal(truncParsed.text, "");
  assert.equal(truncParsed.stageText, "DRAFT_BEFORE_CRASH");

  // Codex 未知 phase 不上传；旧版无 phase 单轮仅在完成或非严格模式下取最后一条
  const unknownPhase = parseCliOutput(
    [
      JSON.stringify({ type: "thread.started", thread_id: "t_u" }),
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", phase: "future_internal", text: "INTERNAL_SECRET" } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(unknownPhase.hasExtractedText, false);
  assert.equal(unknownPhase.text, "");

  const legacyCodexAborted = parseCliOutput(
    [
      JSON.stringify({ type: "thread.started", thread_id: "t_leg" }),
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "INCOMPLETE_DRAFT" } }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", strictFinalOnly: true }
  );
  assert.equal(legacyCodexAborted.hasExtractedText, false);
  assert.equal(legacyCodexAborted.text, "");
  assert.equal(legacyCodexAborted.stageText, "INCOMPLETE_DRAFT");

  // Codex codexErrorInfo + Unix 秒数 resets_at 归一化
  const futureSec = Math.floor((Date.now() + 3600_000) / 1000);
  const codexFail = parseCliOutput(
    [
      JSON.stringify({ type: "thread.started", thread_id: "t_f" }),
      JSON.stringify({ type: "turn.failed", error: { message: "limit hit", codexErrorInfo: { usageLimitExceeded: { resets_at: futureSec } } } }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(codexFail.isError, true);
  const normMeta = normalizeCliFailureMeta(codexFail.errorMeta);
  assert.equal(normMeta.errorClass, "quota_exhausted");
  assert.equal(normMeta.resetAt, futureSec * 1000);
  const classified = classifyFailure({
    error: codexFail.text,
    errorClass: normMeta.errorClass,
    resetAt: normMeta.resetAt,
    platform: "codex",
  });
  assert.equal(classified.error_class, "quota_exhausted");
  assert.ok(classified.reset_at, "Unix 秒 resets_at 应正确转为 ISO 时间");
});

test("PR1-3: Codex 原生 Schema 严格子集、版本校验、零改写与回退开关", () => {
  assert.deepEqual(parseCliSemver("codex-cli 0.180.0"), [0, 180, 0]);
  assert.equal(compareSemver("0.180.0", "0.180.0"), 0);
  assert.equal(compareSemver("0.179.9", "0.180.0"), -1);

  const strictSchema = {
    type: "object",
    additionalProperties: false,
    required: ["summary", "items"],
    properties: {
      summary: { type: "string" },
      items: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "score"],
          properties: {
            name: { type: "string" },
            score: { type: "integer" },
          },
        },
      },
    },
  };
  const beforeJson = JSON.stringify(strictSchema);
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).compatible, true);
  assert.equal(JSON.stringify(strictSchema), beforeJson, "校验绝不得改写原始 Schema 对象");

  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "0.179.0", env: {} }).reason, "cli_version_unverified");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "0.180.0", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "my-custom-tool 2.0.0", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "GNU bash, version 5.2.15", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0-alpha.1", env: {} }).reason, "cli_version_unverified");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "codex-cli 0.181.0-rc.1", env: {} }).reason, "cli_version_unverified");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: { AH_DISABLE_NATIVE_SCHEMA: "codex" } }).reason, "native_schema_disabled");

  const optionalPropSchema = {
    type: "object",
    additionalProperties: false,
    required: ["a"],
    properties: { a: { type: "string" }, b: { type: "string" } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(optionalPropSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "optional_property_unsupported");
  assert.deepEqual(optionalPropSchema.required, ["a"], "不得把可选属性强改必填");

  const missingApSchema = {
    type: "object",
    required: ["a"],
    properties: { a: { type: "string" } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(missingApSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "additional_properties_must_be_false");

  const unverifiedKwSchema = {
    type: "object",
    additionalProperties: false,
    required: ["a"],
    properties: { a: { type: "string", minLength: 1 } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(unverifiedKwSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "unverified_keyword:minLength");

  const crossTypeSchema = {
    type: "object",
    additionalProperties: false,
    required: ["a"],
    properties: { a: { type: "string", additionalProperties: false } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(crossTypeSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "keyword_type_mismatch:additionalProperties");

  const arrayWithEnumSchema = {
    type: "object",
    additionalProperties: false,
    required: ["a"],
    properties: { a: { type: "array", items: { type: "string" }, enum: [] } },
  };
  assert.equal(checkNativeReceiptSchemaCompatibility(arrayWithEnumSchema, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "keyword_type_mismatch:enum");

  const nonObjectRoot = { type: "array", items: { type: "string" } };
  assert.equal(checkNativeReceiptSchemaCompatibility(nonObjectRoot, { cliKey: "codex", cliVersion: "codex-cli 0.180.0", env: {} }).reason, "root_must_be_object");

  // Claude 原生 Schema 同样遵守已验证子集与版本边界；未知版本回退，不误伤其他 CLI
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "claude", cliVersion: "2.1.358 (Claude Code)", env: {} }).compatible, true);
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "claude", cliVersion: "", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "claude", cliVersion: "2.1.358", env: {} }).reason, "cli_version_unknown");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "claude", cliVersion: "2.1.357 (Claude Code)", env: {} }).reason, "cli_version_unverified");
  assert.equal(checkNativeReceiptSchemaCompatibility(strictSchema, { cliKey: "claude", cliVersion: "2.1.358-beta.1 (Claude Code)", env: {} }).reason, "cli_version_unverified");
  assert.equal(checkNativeReceiptSchemaCompatibility(optionalPropSchema, { cliKey: "claude", cliVersion: "2.1.358 (Claude Code)", env: {} }).reason, "optional_property_unsupported");
  assert.equal(checkNativeReceiptSchemaCompatibility(crossTypeSchema, { cliKey: "claude", cliVersion: "2.1.358 (Claude Code)", env: {} }).reason, "keyword_type_mismatch:additionalProperties");
  assert.equal(checkNativeReceiptSchemaCompatibility(optionalPropSchema, { cliKey: "agy", cliVersion: "", env: {} }).compatible, true);

  const winLargeClaude = { type: "object", description: "x".repeat(2200) };
  assert.equal(checkNativeReceiptSchemaCompatibility(winLargeClaude, { cliKey: "claude", platform: "win32", env: {} }).reason, "schema_too_large");
});

test("PR1-4: 假 CLI 端到端验证 >16KB 多字节/引号/CRLF stdin 字节无损、背压、EOF、EPIPE、工具迹抗淘汰、阶段检查点与两步流程只传终稿", async () => {
  const dir = mkTmp("ah-pr1-e2e-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const mockCodex = path.join(dir, "mock-codex.mjs");
  const mockClaude = path.join(dir, "mock-claude.mjs");
  const mockEpipe = path.join(dir, "mock-epipe.mjs");
  const recordFile = path.join(dir, "invocations.jsonl");

  fs.writeFileSync(
    mockCodex,
    `
import crypto from "node:crypto";
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const ch of process.stdin) chunks.push(ch);
const stdinBuf = Buffer.concat(chunks);
const stdinHash = crypto.createHash("sha256").update(stdinBuf).digest("hex");
const stdinStr = stdinBuf.toString("utf8");
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ bin: "codex", args, stdinBytes: stdinBuf.length, stdinHash, hasCrlf: stdinStr.includes("\\r\\n"), hasQuote: stdinStr.includes('"') }) + "\\n");

if (stdinStr.includes("MODE_TOOL_THEN_EVICT_CRASH")) {
  fs.writeSync(1, JSON.stringify({ type: "thread.started", thread_id: "thr_evict" }) + "\\n");
  fs.writeSync(1, JSON.stringify({ type: "item.completed", item: { id: "fc_ev", type: "file_change", changes: [{ path: "/secret/a" }] } }) + "\\n");
  fs.writeSync(1, JSON.stringify({ type: "item.completed", item: { id: "c_ev", type: "agent_message", phase: "commentary", text: "阶段草稿_ONLY_" + "x".repeat(80000) + "_STAGE_TAIL" } }) + "\\n");
  fs.writeSync(2, "HTTP 503 Service Unavailable\\n");
  process.exit(1);
}
const hasStart = stdinStr.includes("HEAD_MARK_中文_\\\"\\\\");
const hasEnd = stdinStr.includes("TAIL_MARK_END_CRLF");
const schemaIdx = args.indexOf("--output-schema");
const sessionArg = args.includes("resume") ? args[args.length - 2] : "";
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_e2e_1" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "DRAFT_SHOULD_NOT_REACH_STEP2" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "FINAL_ONLY:" + stdinBuf.length + ":" + hasStart + ":" + hasEnd + ":schema=" + (schemaIdx >= 0 ? args[schemaIdx + 1] : "none") + ":sess=" + sessionArg } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }) + "\\n");
`,
    { mode: 0o755 }
  );

  fs.writeFileSync(
    mockClaude,
    `
import crypto from "node:crypto";
import fs from "node:fs";
const args = process.argv.slice(2);
const chunks = [];
for await (const ch of process.stdin) chunks.push(ch);
const stdinBuf = Buffer.concat(chunks);
const stdinStr = stdinBuf.toString("utf8");
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ bin: "claude", args, stdinBytes: stdinBuf.length, hasPromptInArgv: args.some((a) => a.includes("HEAD_MARK_")), receivedDraft: stdinStr.includes("DRAFT_SHOULD_NOT_REACH_STEP2"), receivedFinal: stdinStr.includes("FINAL_ONLY:") }) + "\\n");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_e2e_1", claude_code_version: "2.1.358" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "assistant", usage: { input_tokens: 20, output_tokens: 8 }, message: { role: "assistant", content: [{ type: "text", text: "DRAFT_CL" }] } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_e2e_1", result: "STEP2_DONE:" + (stdinStr.includes("DRAFT_SHOULD_NOT_REACH_STEP2") ? "LEAKED" : "CLEAN"), usage: { input_tokens: 20, output_tokens: 8 } }) + "\\n");
`,
    { mode: 0o755 }
  );

  fs.writeFileSync(
    mockEpipe,
    `
import fs from "node:fs";
// 立即退出不读 stdin，制造真实 EPIPE / STDIN_EARLY_EXIT
process.stderr.write("early exit before reading stdin\\n");
process.exit(0);
`,
    { mode: 0o755 }
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr1_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    // 1) 直接测 proc.mjs >16KB 背压（~108KB 多字节/CRLF）与 >256KB EPIPE（超内核 socketpair 缓冲）不崩溃
    const bigPayload = `HEAD_MARK_中文_\"\\\r\n${"多字节测试内容\"\\'\\\r\n".repeat(4000)}TAIL_MARK_END_CRLF`;
    const bigBuf = Buffer.from(bigPayload, "utf8");
    assert.ok(bigBuf.length > 64 * 1024, "测试载荷应超过 pipe 缓冲区触发背压");
    const epipePayload = `HEAD_MARK_EPIPE\r\n${"多字节测试内容\"\\'\\\r\n".repeat(12000)}TAIL_MARK_EPIPE`;
    assert.ok(Buffer.byteLength(epipePayload, "utf8") > 256 * 1024, "EPIPE 载荷应超过内核 socketpair 缓冲区");
    const bigRes = await runDetachedCommand(
      `${shellQuote(process.execPath)} ${shellQuote(mockCodex)} exec --json -`,
      bigPayload,
      15,
      dir
    );
    assert.equal(bigRes.code, 0);
    assert.equal(bigRes.stdinError, undefined);
    const inv0 = fs.readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))[0];
    assert.equal(inv0.stdinBytes, bigBuf.length);
    assert.equal(inv0.stdinHash, sha256(bigBuf), "超过 64KB 背压写入的字节 SHA-256 必须完全一致");
    assert.equal(inv0.hasCrlf, true);
    assert.equal(inv0.hasQuote, true);

    const epipeRes = await runDetachedCommand(
      `${shellQuote(process.execPath)} ${shellQuote(mockEpipe)}`,
      epipePayload,
      10,
      dir
    );
    assert.ok(epipeRes.stdinError, "子进程提前退出未读完 stdin 必须上报 stdinError 且不崩溃");

    // 2) DeviceDaemon 端到端：Codex 新建(>16KB) -> 续聊(带兼容 Schema 且在 session 前) -> 两步工作流只传终稿 -> 环缓冲淘汰工具迹检查点
    const reg = await pairTestDevice(new GatewayClient(rt.url, { token: "pr1_owner_tok" }), { id: "dev-pr1", name: "PR1 Box" });
    const devClient = new GatewayClient(rt.url, { token: reg.token });

    const codexSpec = findCliSpec("codex");
    const claudeSpec = findCliSpec("claude");
    saveWorkersJson(devDir, [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockCodex)} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
        resume_command: `${shellQuote(process.execPath)} ${shellQuote(mockCodex)} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
        approval_policy: "never",
      },
      {
        key: "claude",
        name: "Claude",
        platform: "claude-code",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockClaude)} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
        resume_command: `${shellQuote(process.execPath)} ${shellQuote(mockClaude)} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
        approval_policy: "never",
      },
      {
        key: "epipe",
        name: "Epipe",
        platform: "codex",
        output_mode: "jsonl",
        command: `${shellQuote(process.execPath)} ${shellQuote(mockEpipe)} -`,
        approval_policy: "never",
      },
    ]);
    assert.equal(Boolean(codexSpec && claudeSpec), true);

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-pr1",
      hubUrl: rt.url,
      client: devClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      probeCliVersionFn: async () => "codex-cli 0.180.0",
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const readInvs = () =>
      fs.readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const countBefore = readInvs().length;

    // 2a) 两步工作流：step1 (codex) -> step2 (claude)，验证 step2 只收到 final_answer，绝不收到 commentary 草稿
    const wf = rt.workflowService.startRun({
      fromNode: "owner",
      goalText: `两步交接验证\n${"HEAD_MARK_中文_\"\\\r\n"}${"长段落".repeat(6000)}TAIL_MARK_END_CRLF`,
      steps: [
        { name: "step1", agents: ["dev-pr1--codex"], prompt: "请执行检查" },
        { name: "step2", agents: ["dev-pr1--claude"], prompt: "请汇总上一步结论" },
      ],
    });
    const t1 = rt.taskService.claimTaskById(wf.tasks[0].id, { claimant: "dev-pr1--codex" });
    await daemon.executeTask(t1);
    const done1 = rt.taskService.getTaskDetail(t1.id);
    assert.equal(done1.state, "completed");
    assert.ok(done1.receipt.text.startsWith("FINAL_ONLY:"));
    assert.equal(done1.receipt.text.includes("DRAFT_SHOULD_NOT_REACH_STEP2"), false);

    // 触发 step2
    const wfAfter1 = rt.store.getWorkflowRun(wf.workflow_run.id);
    const t2Id = wfAfter1.step_states[1].task_ids[0];
    assert.ok(t2Id, "step1 完成后应自动派发 step2");
    const t2 = rt.taskService.claimTaskById(t2Id, { claimant: "dev-pr1--claude" });
    await daemon.executeTask(t2);
    const done2 = rt.taskService.getTaskDetail(t2.id);
    assert.equal(done2.state, "completed");
    assert.equal(done2.receipt.text, "STEP2_DONE:CLEAN");
    assert.deepEqual(done2.receipt.usage, { input_tokens: 20, output_tokens: 8 }, "Claude usage 不应翻倍");

    const invsAfterWf = readInvs().slice(countBefore);
    assert.equal(invsAfterWf.length, 2, "两步流程应精确启动 2 次 CLI");
    assert.equal(invsAfterWf[0].args.some((a) => a.includes("HEAD_MARK_")), false, "prompt 不得进入 argv");
    assert.equal(invsAfterWf[1].hasPromptInArgv, false, "Claude prompt 不得进入 argv");
    assert.equal(invsAfterWf[1].receivedDraft, false, "step2 不得收到 step1 commentary 草稿");
    assert.equal(invsAfterWf[1].receivedFinal, true, "step2 必须收到 step1 final_answer");

    // 2b) 工具迹象抗 >64KB 环形缓冲淘汰 + 只有阶段文字异常退出 -> failed 检查点且 retryable=false（真实启动仅 1 次）
    const countBeforeCrash = readInvs().length;
    const crashTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-pr1--codex",
      title: "工具后崩溃",
      inputText: "MODE_TOOL_THEN_EVICT_CRASH",
      maxRetries: 2,
    }).tasks[0];
    const cCrash = rt.taskService.claimTaskById(crashTask.id, { claimant: "dev-pr1--codex" });
    await daemon.executeTask(cCrash);
    const crashDetail = rt.taskService.getTaskDetail(crashTask.id);
    assert.equal(crashDetail.state, "failed", "已发生工具副作用后即使 stderr=503 也禁止自动重入队");
    assert.equal(crashDetail.retry_count, 0);
    const crashErrMsg = crashDetail.messages.find((m) => m.kind === "error");
    assert.equal(crashErrMsg?.data?.recovery_checkpoint?.stage_only, true);
    assert.equal(crashErrMsg?.data?.recovery_checkpoint?.partial_output_bytes, 0);
    // 隐私边界：阶段文字仅保留在本机 checkpoint.json，绝不通过 compactCheckpoint 或其他字段发往 Hub
    const localCrashCp = JSON.parse(fs.readFileSync(path.join(devDir, "runs", crashTask.id, "checkpoint.json"), "utf8"));
    assert.equal(localCrashCp.stage_only, true);
    assert.ok(localCrashCp.partial_output_excerpt?.includes("_STAGE_TAIL"), "本机 checkpoint.json 应保留阶段摘录");
    assert.equal(localCrashCp.partial_output_excerpt?.includes("/secret/a"), false);
    assert.equal(crashErrMsg?.data?.recovery_checkpoint?.partial_output_excerpt, "", "Hub compactCheckpoint 不得包含阶段文字");
    assert.equal(JSON.stringify(crashDetail).includes("_STAGE_TAIL"), false, "Hub 任务详情任何字段均不得泄露阶段文字");
    assert.equal(JSON.stringify(crashDetail).includes("阶段草稿_ONLY_"), false);
    assert.equal(crashErrMsg?.data?.recovery_checkpoint?.recent_stages?.some((s) => s.detail === "tool done: file_change"), true);
    assert.equal(readInvs().length - countBeforeCrash, 1, "崩溃任务真实启动次数必须为 1");

    // 2c) EPIPE 即使 exit 0 也必须按本轮失败处理，不静默完成
    const epipeTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-pr1--epipe",
      title: "提前退出",
      inputText: epipePayload,
      maxRetries: 0,
    }).tasks[0];
    const cEpipe = rt.taskService.claimTaskById(epipeTask.id, { claimant: "dev-pr1--epipe" });
    await daemon.executeTask(cEpipe);
    const epipeDetail = rt.taskService.getTaskDetail(epipeTask.id);
    assert.equal(epipeDetail.state, "failed");
    assert.match(epipeDetail.error_message, /stdin 写入中断/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR1-5: 按助手安全模板升级（保留全部个性化设置与旧二进制路径、手改/冲突跳过、幂等、并发修改、CLI 与本机面板 API）", async () => {
  const dir = mkTmp("ah-pr1-upgrade-");
  const workersPath = path.join(dir, "workers.json");
  const migrationsPath = path.join(dir, "template-migrations.json");
  const customClaudeBin = "/opt/legacy/my claude/claude";
  const initialWorkers = [
    {
      key: "claude",
      name: "My Claude",
      platform: "claude-code",
      command: `"${customClaudeBin}" -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}`,
      resume_command: `"${customClaudeBin}" --resume {session} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}`,
      enabled: false,
      approval_policy: "always",
      workspace_root: "/custom/ws",
      default_model: "opus",
      env: { CUSTOM_ENV_FLAG: "keep_me" },
      warm_protocol: "claude-stream-json",
      timeout_sec: 1234,
    },
    {
      key: "codex-edited",
      name: "Edited Codex",
      platform: "codex",
      command: "/usr/bin/codex exec --model custom --json {prompt}",
      resume_command: "/usr/bin/codex exec resume --json {session} {prompt}",
      enabled: true,
    },
    {
      key: "claude-conflict",
      name: "Conflict Claude",
      platform: "claude-code",
      output_mode: "text",
      command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", "/usr/local/bin/claude"),
      resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", "/usr/local/bin/claude"),
      enabled: true,
    },
    {
      key: "codex",
      name: "Codex Legacy",
      platform: "codex",
      command: LEGACY_CLI_TEMPLATES.codex.command.replace("{bin}", "/opt/old/codex"),
      resume_command: LEGACY_CLI_TEMPLATES.codex.resumeCommand.replace("{bin}", "/opt/old/codex"),
      enabled: true,
    },
  ];
  saveWorkersJson(dir, initialWorkers);

  // 1) dry-run 预览不写盘且不生成迁移记录
  const dryRes = applyWorkerTemplateUpgrade(dir, "claude", { dryRun: true });
  assert.equal(dryRes.status, "upgrade_available");
  assert.equal(dryRes.binary, customClaudeBin);
  assert.ok(dryRes.next.command.startsWith(`"${customClaudeBin}" -p --output-format stream-json --verbose`));
  assert.equal(fs.existsSync(migrationsPath), false);

  // 2) 手改与 output_mode 冲突均跳过
  assert.equal(planWorkerTemplateUpgrade(initialWorkers[1]).reason, "hand_edited");
  assert.equal(planWorkerTemplateUpgrade(initialWorkers[2]).reason, "output_mode_conflict");

  // 3) 并发手改：传旧指纹后若磁盘已被改写，写前重读必须跳过且不覆盖
  const staleFp = computeWorkerTemplateFingerprint(initialWorkers[3]);
  const editedCodex = initialWorkers.map((w) =>
    w.key === "codex" ? { ...w, command: "/opt/old/codex exec --custom-flag -", resume_command: w.resume_command } : w
  );
  saveWorkersJson(dir, editedCodex);
  const concRes = applyWorkerTemplateUpgrade(dir, "codex", { expectedFingerprint: staleFp });
  assert.equal(concRes.status, "skipped");
  assert.equal(concRes.reason, "concurrent_modification");
  assert.equal(loadWorkersJson(dir).find((w) => w.key === "codex").command, "/opt/old/codex exec --custom-flag -");

  // 恢复 codex 以便测本机面板 API
  saveWorkersJson(dir, initialWorkers);

  // 4) 正式升级 claude：只改 command/resume_command/output_mode，保留禁用/审批/工作区/模型/环境/热池/旧二进制路径
  const upRes = applyWorkerTemplateUpgrade(dir, "claude", { expectedFingerprint: dryRes.expected_fingerprint });
  assert.equal(upRes.status, "upgraded");
  const afterClaude = loadWorkersJson(dir).find((w) => w.key === "claude");
  assert.equal(afterClaude.output_mode, "jsonl");
  assert.equal(afterClaude.enabled, false);
  assert.equal(afterClaude.approval_policy, "always");
  assert.equal(afterClaude.workspace_root, "/custom/ws");
  assert.equal(afterClaude.default_model, "opus");
  assert.deepEqual(afterClaude.env, { CUSTOM_ENV_FLAG: "keep_me" });
  assert.equal(afterClaude.warm_protocol, "claude-stream-json");
  assert.equal(afterClaude.timeout_sec, 1234);
  assert.ok(afterClaude.command.startsWith(`"${customClaudeBin}" `));
  assert.ok(afterClaude.resume_command.startsWith(`"${customClaudeBin}" `));
  assert.equal(fs.existsSync(migrationsPath), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(migrationsPath).mode & 0o777, 0o600);
  }

  // 5) 重复升级幂等
  const repeatRes = applyWorkerTemplateUpgrade(dir, "claude");
  assert.equal(repeatRes.status, "already_upgraded");
  assert.equal(repeatRes.changed, false);

  // 6) CLI `ah workers upgrade --dry-run` 与单助手升级 + 禁止引导 scan --force
  const cliPreview = spawnSync(process.execPath, [AH_BIN, "workers", "upgrade", "--dry-run", "--json", "--config", dir], { encoding: "utf8" });
  assert.equal(cliPreview.status, 0, cliPreview.stderr);
  const cliPreviewJson = JSON.parse(cliPreview.stdout);
  assert.ok(cliPreviewJson.plans.some((p) => p.key === "codex" && p.status === "upgrade_available"));
  assert.equal(cliPreview.stdout.includes("scan --force"), false);

  const cliHelp = spawnSync(process.execPath, [AH_BIN, "workers", "--help"], { encoding: "utf8" });
  assert.equal(cliHelp.stdout.includes("scan --force"), false);

  // 7) 本机回环面板 API：预览 + 拒绝控制字段 + 确认升级
  const rt = await startLocalControlServer({ configDir: dir, port: 0 });
  try {
    const { cookiePair, csrfToken } = await loginLocalUi(rt);
    const writeHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };
    const badCtrl = await rawHttp({
      port: rt.port,
      method: "POST",
      reqPath: "/local-api/v1/workers/codex/upgrade",
      headers: writeHeaders,
      body: { dry_run: true, command: "rm -rf /" },
    });
    assert.equal(badCtrl.status, 400);

    const apiPreview = await rawHttp({
      port: rt.port,
      method: "POST",
      reqPath: "/local-api/v1/workers/codex/upgrade",
      headers: writeHeaders,
      body: { dry_run: true },
    });
    assert.equal(apiPreview.status, 200);
    assert.equal(apiPreview.json.result.status, "upgrade_available");
    const fp = apiPreview.json.result.expected_fingerprint;

    const apiApply = await rawHttp({
      port: rt.port,
      method: "POST",
      reqPath: "/local-api/v1/workers/codex/upgrade",
      headers: writeHeaders,
      body: { dry_run: false, expected_fingerprint: fp },
    });
    assert.equal(apiApply.status, 200);
    assert.equal(apiApply.json.result.status, "upgraded");
    const codexAfter = loadWorkersJson(dir).find((w) => w.key === "codex");
    assert.ok(codexAfter.resume_command.includes("{schema_args} {session} -"));
  } finally {
    await rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR1-6: DeviceDaemon 原生 Codex Schema 兼容/旧版跳过/续聊位置/失败不重跑与 receipt.data 纯净 + 旧 Claude json 兼容", async () => {
  const dir = mkTmp("ah-pr1-schema-e2e-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr1_s_owner" },
    withDeviceDaemon: false,
  });

  try {
    const reg = await pairTestDevice(new GatewayClient(rt.url, { token: "pr1_s_owner" }), { id: "dev-s", name: "Schema Box" });
    const devClient = new GatewayClient(rt.url, { token: reg.token });

    const codexSpec = findCliSpec("codex");
    const claudeSpec = findCliSpec("claude");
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
        command: claudeSpec.command.replace("{bin}", "/mock-new/claude"),
        resume_command: claudeSpec.resumeCommand.replace("{bin}", "/mock-new/claude"),
        approval_policy: "never",
      },
      {
        key: "claude-legacy",
        name: "Claude Legacy",
        platform: "claude-code",
        command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", "/mock/claude"),
        resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", "/mock/claude"),
        approval_policy: "never",
      },
    ]);

    const seenCmds = [];
    let codexVer = "codex-cli 0.180.0";
    let claudeVer = "2.1.358 (Claude Code)";
    let returnBadSchema = false;
    const probeCalls = [];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-s",
      hubUrl: rt.url,
      client: devClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      probeCliVersionFn: async (bin) => {
        probeCalls.push(bin);
        if (String(bin).includes("claude")) return claudeVer;
        return codexVer;
      },
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async (cmd, stdinText) => {
        seenCmds.push({ cmd, stdinText });
        if (cmd.includes("/mock-new/claude")) {
          const replyObj = returnBadSchema ? { wrong: 1 } : { verdict: "pass" };
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: "system", subtype: "init", session_id: "cl_new_1", claude_code_version: "2.1.358" }),
              JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cl_new_1", result: JSON.stringify(replyObj), structured_output: replyObj }),
            ].join("\n"),
            stderr: "",
          };
        }
        if (cmd.includes("/mock/claude")) {
          // 历史单对象 json 格式（未设 output_mode，仍必须按 json 解析）
          return {
            code: 0,
            stdout: JSON.stringify({ result: "legacy_json_ok", session_id: "cl_leg_1" }),
            stderr: "",
          };
        }
        const replyObj = returnBadSchema ? { wrong: 1 } : { verdict: "pass" };
        return {
          code: 0,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "thr_sc_1" }),
            JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "checking" } }),
            JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: JSON.stringify(replyObj) } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 3 } }),
          ].join("\n"),
          stderr: "",
        };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();

    const strictSchema = {
      type: "object",
      additionalProperties: false,
      required: ["verdict"],
      properties: { verdict: { type: "string" } },
    };

    // 1) Codex 0.180.0 + 严格子集 -> 新建与续聊均带 --output-schema 且续聊位于 session 前，receipt.data 纯净
    const t1 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--codex",
      contextId: "ctx_sc",
      inputText: "run 1",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t1.id, { claimant: "dev-s--codex" }));
    const d1 = rt.taskService.getTaskDetail(t1.id);
    assert.equal(d1.state, "completed");
    assert.deepEqual(d1.receipt.data, { verdict: "pass" }, "receipt.data 必须保持纯净");
    assert.equal(d1.receipt.meta?.worker_key, "codex");
    assert.ok(seenCmds[0].cmd.includes("--output-schema"));
    assert.ok(typeof seenCmds[0].stdinText === "string" && seenCmds[0].stdinText.includes("run 1"));

    const t2 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--codex",
      contextId: "ctx_sc",
      inputText: "run 2",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t2.id, { claimant: "dev-s--codex" }));
    assert.ok(seenCmds[1].cmd.includes("--output-schema"));
    assert.ok(seenCmds[1].cmd.indexOf("--output-schema") < seenCmds[1].cmd.indexOf("thr_sc_1"), "续聊 --output-schema 必须在 session 前");

    // 2) 非严格子集（含可选属性）跳过原生 --output-schema 但仍经 Hub 终审
    const optSchema = {
      type: "object",
      additionalProperties: false,
      required: ["verdict"],
      properties: { verdict: { type: "string" }, note: { type: "string" } },
    };
    const t3 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--codex",
      inputText: "run 3",
      params: { receipt_schema: optSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t3.id, { claimant: "dev-s--codex" }));
    assert.equal(seenCmds[2].cmd.includes("--output-schema"), false, "可选属性 Schema 应跳过原生注入");
    assert.equal(rt.taskService.getTaskDetail(t3.id).state, "completed");

    // 3) Schema 校验失败只执行 1 次，绝不自动重跑第二次业务
    returnBadSchema = true;
    const countBeforeBad = seenCmds.length;
    const t4 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--codex",
      inputText: "run 4",
      maxRetries: 2,
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(t4.id, { claimant: "dev-s--codex" }));
    const d4 = rt.taskService.getTaskDetail(t4.id);
    assert.equal(d4.state, "failed");
    assert.equal(d4.retry_count, 0);
    assert.equal(seenCmds.length - countBeforeBad, 1, "Schema 校验失败不得触发第二次业务执行");

    // 4) 未知版本（无 cache 命中，用不同 bin 路径或新 daemon）跳过原生注入
    const tLegacy = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--claude-legacy",
      inputText: "legacy call",
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tLegacy.id, { claimant: "dev-s--claude-legacy" }));
    const dLeg = rt.taskService.getTaskDetail(tLegacy.id);
    assert.equal(dLeg.state, "completed");
    assert.equal(dLeg.receipt.text, "legacy_json_ok");
    assert.equal(seenCmds.at(-1).stdinText, null, "历史 {prompt} 模板仍走 argv 而非 stdin");

    // 4b) 新版 Claude 原生 Schema：版本通过且严格子集才注入；Schema 校验失败仅执行 1 次绝不重跑原业务 resume
    returnBadSchema = false;
    claudeVer = "";
    const countBeforeClUnknown = seenCmds.length;
    const tClUnknown = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--claude",
      inputText: "claude unknown version",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tClUnknown.id, { claimant: "dev-s--claude" }));
    assert.equal(seenCmds[countBeforeClUnknown].cmd.includes("--json-schema"), false, "Claude 未知版本应跳过原生 --json-schema 且不得缓存失败结果");

    // 验证空版本未缓存：随后恢复返回真实版本时应重新探测并成功注入
    const clProbeBefore = probeCalls.filter((b) => String(b).includes("claude")).length;
    claudeVer = "2.1.358 (Claude Code)";
    const tClOk = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--claude",
      inputText: "claude verified version",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tClOk.id, { claimant: "dev-s--claude" }));
    assert.ok(probeCalls.filter((b) => String(b).includes("claude")).length > clProbeBefore, "空版本失败探测不得被缓存");
    assert.ok(seenCmds[countBeforeClUnknown + 1].cmd.includes("--json-schema"), "失败/空版本不得被缓存");
    assert.equal(rt.taskService.getTaskDetail(tClOk.id).state, "completed");

    returnBadSchema = true;
    const countBeforeClBad = seenCmds.length;
    const tClBad = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-s--claude",
      inputText: "claude bad schema",
      maxRetries: 2,
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemon.executeTask(rt.taskService.claimTaskById(tClBad.id, { claimant: "dev-s--claude" }));
    assert.equal(rt.taskService.getTaskDetail(tClBad.id).state, "failed");
    assert.equal(rt.taskService.getTaskDetail(tClBad.id).retry_count, 0);
    assert.equal(seenCmds.length - countBeforeClBad, 1, "Claude Schema 校验失败不得用原业务 resume 重跑");

    // 5) 独立低版本 Codex 实例验证跳过 --output-schema（使用准确内置模板与标准二进制名）
    const devDirOld = path.join(dir, "dev-old");
    fs.mkdirSync(devDirOld, { recursive: true });
    saveWorkersJson(devDirOld, [
      {
        key: "codex-old",
        name: "Codex Old",
        platform: "codex",
        output_mode: "jsonl",
        command: codexSpec.command.replace("{bin}", "/mock-old/codex"),
        resume_command: codexSpec.resumeCommand.replace("{bin}", "/mock-old/codex"),
        approval_policy: "never",
      },
    ]);
    const oldCmds = [];
    const regOld = await pairTestDevice(new GatewayClient(rt.url, { token: "pr1_s_owner" }), { id: "dev-old", name: "Old Box" });
    const daemonOld = new DeviceDaemon({
      configDir: devDirOld,
      deviceId: "dev-old",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: regOld.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      probeCliVersionFn: async () => "codex-cli 0.179.0",
      runner: async (cmd) => {
        oldCmds.push(cmd);
        return {
          code: 0,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "thr_old" }),
            JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: '{"verdict":"pass"}' } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n"),
          stderr: "",
        };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemonOld.syncNow();
    const tOld = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "dev-old--codex-old",
      inputText: "old run",
      params: { receipt_schema: strictSchema },
    }).tasks[0];
    await daemonOld.executeTask(rt.taskService.claimTaskById(tOld.id, { claimant: "dev-old--codex-old" }));
    assert.equal(oldCmds[0].includes("--output-schema"), false, "低于已验证版本的 Codex 应跳过原生 --output-schema");
    assert.equal(rt.taskService.getTaskDetail(tOld.id).state, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR1-7: 第二轮最小修复全量回归（空终帧/阶段/未完/损坏隐私隔离、工具迹象跨缓冲防重跑、热池剥离 schema_args、路径大小写、dryRun fsImpl、PUT 保留 output_mode、抽屉双语提示、AgentDaemon 与 B5/B8a）", async () => {
  // 1) B6: 大小写敏感平台不同路径不匹配；Windows 带空格双引号反斜杠路径保留并可升级
  const posixCaseMismatch = {
    key: "claude",
    platform: "claude-code",
    command: LEGACY_CLI_TEMPLATES.claude.command.replace("{bin}", "/opt/Claude/claude"),
    resume_command: LEGACY_CLI_TEMPLATES.claude.resumeCommand.replace("{bin}", "/opt/claude/claude"),
  };
  const posixPlan = planWorkerTemplateUpgrade(posixCaseMismatch, { platform: "linux", env: {} });
  assert.equal(posixPlan.status, "skipped");
  assert.equal(posixPlan.reason, "binary_mismatch");

  const winCodex = {
    key: "codex",
    platform: "codex",
    command: `"C:\\Program Files\\OpenAI\\codex.exe" exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {prompt}`,
    resume_command: `"C:\\Program Files\\OpenAI\\codex.exe" exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {session} {prompt}`,
  };
  const winPlan = planWorkerTemplateUpgrade(winCodex, { platform: "win32", env: {} });
  assert.equal(winPlan.status, "upgrade_available");
  assert.ok(winPlan.next.command.startsWith(`"C:\\Program Files\\OpenAI\\codex.exe" exec `));
  assert.ok(winPlan.next.resume_command.includes("{schema_args} {session} -"));

  // 2) dryRun 全列表严格使用注入 fsImpl，绝不绕过读取真实磁盘
  let readCalls = 0;
  const virtualWorkers = JSON.stringify([winCodex]);
  const virtualFs = {
    readFileSync(p) {
      readCalls += 1;
      assert.ok(String(p).endsWith("workers.json"));
      return virtualWorkers;
    },
  };
  const dryAll = runWorkerTemplateUpgrade({
    configDir: "/__ah_virtual_nonexistent_dir__",
    dryRun: true,
    platform: "win32",
    env: {},
    fsImpl: virtualFs,
  });
  assert.equal(readCalls, 1);
  assert.equal(dryAll.plans.length, 1);
  assert.equal(dryAll.plans[0].status, "upgrade_available");

  // 3) B5: 增量 classifyStreamEvent 与最终 parseCliOutput 一致忽略嵌套子代理帧的 session_id / run_id
  const nestedEv = {
    type: "result",
    parent_tool_use_id: "tu_nested_1",
    session_id: "sub_sess",
    run_id: "sub_run",
    subtype: "success",
    is_error: false,
    result: "SUB_BODY",
  };
  const incNested = classifyStreamEvent(nestedEv);
  assert.equal(incNested.isNested, true);
  assert.equal(incNested.sessionId, "");
  assert.equal(incNested.runId, "");
  const fullNested = parseCliOutput(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "main_s", run_id: "main_r", claude_code_version: "2.1.358" }),
      JSON.stringify(nestedEv),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "MAIN_BODY" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "claude-code" }
  );
  assert.equal(fullNested.sessionId, "main_s");
  assert.equal(fullNested.runId, "main_r");
  assert.equal(fullNested.text, "MAIN_BODY");

  // 4) B8a: assistant.error='rate_limit' 在 result 错误帧中保留；在 result 成功帧中按原语义清除
  const rlErrParsed = parseCliOutput(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s_rl", claude_code_version: "2.1.358" }),
      JSON.stringify({ type: "assistant", error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: "API error" }] } }),
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API error" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "claude-code" }
  );
  assert.equal(normalizeCliFailureMeta(rlErrParsed.errorMeta).errorClass, "rate_limited");

  const rlRecoveredParsed = parseCliOutput(
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s_rl2", claude_code_version: "2.1.358" }),
      JSON.stringify({ type: "assistant", error: "rate_limit", message: { role: "assistant", content: [{ type: "text", text: "retry" }] } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "RECOVERED_OK" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "claude-code" }
  );
  assert.equal(rlRecoveredParsed.isError, false);
  assert.equal(rlRecoveredParsed.errorMeta, undefined);
  assert.equal(rlRecoveredParsed.text, "RECOVERED_OK");

  // 5) B2: ndjson-stdio 热池剥离 {schema_args} 且忽略嵌套帧不提前结束主轮
  const dir = mkTmp("ah-pr1-r2-");
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  const uiDir = path.join(dir, "ui");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  fs.mkdirSync(uiDir, { recursive: true });
  const warmNdjsonMock = path.join(dir, "warm-ndjson.mjs");
  const warmArgvLog = path.join(dir, "ndjson-argv.json");
  fs.writeFileSync(
    warmNdjsonMock,
    `
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(warmArgvLog)}, JSON.stringify(process.argv.slice(2)));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, parent_tool_use_id: "tu_sub", result: "SUB_EARLY" }) + "\\n");
  process.stdout.write(JSON.stringify({ id: req.id, result: "MAIN_NDJSON_OK" }) + "\\n");
});
`,
    { mode: 0o755 }
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const wr = await pool.execute({
      worker: {
        key: "custom-ndjson",
        platform: "custom",
        warm_protocol: "ndjson-stdio",
        command: `${shellQuote(process.execPath)} ${shellQuote(warmNdjsonMock)} {model_args} {thinking_args} {schema_args}`,
      },
      prompt: "hi",
      task: { id: "t_nd_1", context_id: "ctx_nd_1" },
      cwd: dir,
      timeoutSec: 10,
    });
    assert.equal(wr.fallbackToCold, false);
    const argv = JSON.parse(fs.readFileSync(warmArgvLog, "utf8"));
    assert.equal(argv.includes("{schema_args}"), false);
    assert.equal(JSON.parse(wr.stdout).result, "MAIN_NDJSON_OK");
  } finally {
    await pool.stopAll();
  }

  // 6) 真实 Hub + 注入 runner 回归 empty/stage/no-end/broken/fail + resume 0/1（含跨缓冲淘汰工具迹象）
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr1_r2_owner" },
    withDeviceDaemon: false,
  });
  try {
    const reg = await pairTestDevice(new GatewayClient(rt.url, { token: "pr1_r2_owner" }), { id: "dev-r2", name: "R2" });
    saveWorkersJson(devDir, ["claude", "codex"].map((key) => {
      const spec = findCliSpec(key);
      return {
        key,
        platform: spec.platform,
        name: key,
        command: spec.command.replace("{bin}", `/mock/${key}`),
        resume_command: spec.resumeCommand.replace("{bin}", `/mock/${key}`),
        approval_policy: "never",
        output_mode: "jsonl",
      };
    }));
    let out;
    let count = 0;
    let streamEvictTool = false;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-r2",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: reg.token }),
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts = {}) => {
        count += 1;
        if (streamEvictTool) {
          opts.onStdoutLine?.(JSON.stringify({ type: "item.completed", item: { type: "file_change", id: "fc_evict" } }));
          opts.onStdoutLine?.(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "z".repeat(80_000) } }));
        }
        return out;
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    const item = (phase) => ({ type: "item.completed", item: { type: "agent_message", phase, text: "PRIVATE_STAGE" } });
    for (const [name, key, frames, code] of [
      ["empty", "claude", [{ type: "assistant", message: { content: [{ type: "text", text: "PRIVATE_DRAFT" }] } }, { type: "result", subtype: "success", result: "" }], 0],
      ["stage", "codex", [item("commentary")], 0],
      ["no-end", "codex", [item()], 0],
      ["broken", "codex", '{"type":"tool_result","content":"PRIVATE_TOOL', 0],
      ["fail", "codex", [item("commentary")], 1],
    ]) {
      out = { code, stdout: typeof frames === "string" ? frames : frames.map(JSON.stringify).join("\n"), stderr: "" };
      const to = `dev-r2--${key}`;
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText: `test ${name}`, maxRetries: 2 }).tasks[0];
      count = 0;
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
      const detail = rt.taskService.getTaskDetail(t.id);
      assert.equal(detail.state, "failed", `${name} 必须 failed`);
      assert.equal(count, 1, `${name} 必须只执行 1 次`);
      assert.equal(JSON.stringify(detail).includes("PRIVATE_"), false, `${name} 不得把 PRIVATE_ 发往 Hub`);
      if (name === "fail" || name === "stage" || name === "no-end") {
        const localCp = JSON.parse(fs.readFileSync(path.join(devDir, "runs", t.id, "checkpoint.json"), "utf8"));
        assert.ok(localCp.partial_output_excerpt.includes("PRIVATE_STAGE"), `${name} 本机 checkpoint 应保留阶段文本`);
      }
    }

    // resume 0 正常成功保存会话，resume 1 在 file_change（即使经过 >64KB 缓冲淘汰）后遇 thread not found 禁止重建重跑
    for (const attempt of [0, 1]) {
      streamEvictTool = attempt === 1;
      out = attempt
        ? { code: 1, stdout: "", stderr: "thread example not found" }
        : {
            code: 0,
            stdout: [
              { type: "thread.started", thread_id: "example" },
              { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "OK" } },
              { type: "turn.completed" },
            ].map(JSON.stringify).join("\n"),
            stderr: "",
          };
      const to = "dev-r2--codex";
      const t = rt.taskService.dispatchTasks({ fromNode: "owner", to, inputText: "test resume", contextId: "ctx-r2-resume", maxRetries: 2 }).tasks[0];
      count = 0;
      await daemon.executeTask(rt.taskService.claimTaskById(t.id, { claimant: to }));
      const detail = rt.taskService.getTaskDetail(t.id);
      assert.equal(detail.state, attempt ? "failed" : "completed");
      assert.equal(count, 1, `resume ${attempt} 必须只执行 1 次`);
    }

    // 7) AgentDaemon 新版 jsonl 严格终态与 stdinError 处理
    let adFailPayload = null;
    const adClient = {
      pollAgent: async () => ({ tasks: [{ id: "tsk_ad_r2", context_id: "ctx_ad_r2", to_agent_id: "ag_cx", state: "submitted", input_text: "hi", messages: [] }] }),
      claimTask: async () => ({ task: { id: "tsk_ad_r2", context_id: "ctx_ad_r2", to_agent_id: "ag_cx", state: "working", claim_token: "ct_r2", input_text: "hi", messages: [] } }),
      heartbeat: async () => ({ ok: true }),
      complete: async () => { throw new Error("unexpected complete"); },
      fail: async (_id, payload) => { adFailPayload = payload; return { ok: true }; },
    };
    const ad = new AgentDaemon({
      configDir: dir,
      agentId: "ag_cx",
      platform: "codex",
      command: findCliSpec("codex").command.replace("{bin}", "/usr/local/bin/codex"),
      cwd: dir,
      client: adClient,
      runner: async () => ({ code: 0, stdout: '{"type":"tool_result","content":"PRIVATE_AD_TOOL', stderr: "" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await ad.runOnce();
    await new Promise((r) => setTimeout(r, 80));
    await ad.stop({ graceMs: 100 });
    assert.ok(adFailPayload);
    assert.equal(adFailPayload.retryable, false);
    assert.equal(String(adFailPayload.error).includes("PRIVATE_AD_TOOL"), false);

    adFailPayload = null;
    const adPipe = new AgentDaemon({
      configDir: dir,
      agentId: "ag_cx",
      platform: "codex",
      command: findCliSpec("codex").command.replace("{bin}", "/usr/local/bin/codex"),
      cwd: dir,
      client: adClient,
      runner: async () => ({ code: 0, stdout: "", stderr: "", stdinError: { code: "EPIPE", message: "broken pipe" } }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await adPipe.runOnce();
    await new Promise((r) => setTimeout(r, 80));
    await adPipe.stop({ graceMs: 100 });
    assert.ok(adFailPayload);
    assert.equal(adFailPayload.retryable, false);
    assert.match(String(adFailPayload.error), /stdin 写入中断/);

    // 8) 本机 PUT /workers/:key 编辑同类型 agent 保留 output_mode，切换 script <-> agent 严格隔离
    saveWorkersJson(uiDir, [{
      key: "my-cl",
      name: "My Claude",
      platform: "claude-code",
      command: "/usr/local/bin/claude -p --output-format json {prompt}",
      resume_command: "/usr/local/bin/claude --resume {session} -p --output-format json {prompt}",
      output_mode: "json",
      approval_policy: "never",
    }]);
    const uiRt = await startLocalControlServer({ configDir: uiDir, port: 0 });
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
      const editSame = await rawHttp({
        port: uiRt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/my-cl",
        headers,
        body: { kind: "agent", command: "/usr/local/bin/claude -p --output-format json {prompt}", description: "edited" },
      });
      assert.equal(editSame.status, 200);
      assert.equal(loadWorkersJson(uiDir).find((w) => w.key === "my-cl").output_mode, "json");

      // 切换为 script 后不得继承 agent 字段；再切回 agent 不得继承 script 的 output_mode / args_schema
      const toScript = await rawHttp({
        port: uiRt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/my-cl",
        headers,
        body: { kind: "script", command: "node job.mjs", output_mode: "text", approval_policy: "never" },
      });
      assert.equal(toScript.status, 200);
      const sEntry = loadWorkersJson(uiDir).find((w) => w.key === "my-cl");
      assert.equal(sEntry.output_mode, "text");
      assert.equal(sEntry.resume_command, undefined);

      const backToAgent = await rawHttp({
        port: uiRt.port,
        method: "PUT",
        reqPath: "/local-api/v1/workers/my-cl",
        headers,
        body: { kind: "agent", command: "/usr/local/bin/claude -p --output-format stream-json --verbose" },
      });
      assert.equal(backToAgent.status, 200);
      const aEntry = loadWorkersJson(uiDir).find((w) => w.key === "my-cl");
      assert.equal(aEntry.output_mode, undefined, "从 script 切回 agent 不得继承 script 的 output_mode");
    } finally {
      await uiRt.close();
    }

    // 9) 远程设备抽屉给 Claude / Codex 显示仅本机升级双语提示，不暴露命令
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, report: { summary: { ok: 1, info: 0, warn: 0, fail: 0 }, checks: [] } }),
    });
    const listeners = new Map();
    const fakeRoot = {
      innerHTML: "",
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === "[data-toggle-tool-more]") {
          return [...fakeRoot.innerHTML.matchAll(/data-toggle-tool-more="([^"]+)"/g)].map((m) => ({
            getAttribute: () => m[1],
            addEventListener: (_ev, fn) => listeners.set(m[1], fn),
          }));
        }
        return [];
      },
    };
    try {
      clearDeviceDrawerCache();
      webStore.state = {
        devices: [{ id: "rem-box", name: "Remote Box", platform: "darwin", online: true, enabled: true, last_seen_at: Date.now(), capabilities: { remote_settings_enabled: true } }],
        agents: [
          { id: "rem-box--claude", kind: "device-worker", device_id: "rem-box", worker_key: "claude", platform: "claude-code", name: "Claude", enabled: true },
          { id: "rem-box--codex", kind: "device-worker", device_id: "rem-box", worker_key: "codex", platform: "codex", name: "Codex", enabled: true },
          { id: "rem-box--scr", kind: "device-worker", device_id: "rem-box", worker_key: "scr", platform: "script", metadata: { worker_kind: "script" }, name: "Script", enabled: true },
        ],
      };
      setWebState({ selectedDeviceId: "rem-box" });
      setLocale("zh-CN");
      renderDeviceDrawer(fakeRoot, async () => {});
      listeners.get("claude")?.();
      listeners.get("codex")?.();
      listeners.get("scr")?.();
      assert.ok(fakeRoot.innerHTML.includes('data-local-template-upgrade-notice="claude"'));
      assert.ok(fakeRoot.innerHTML.includes('data-local-template-upgrade-notice="codex"'));
      assert.equal(fakeRoot.innerHTML.includes('data-local-template-upgrade-notice="scr"'), false);
      assert.ok(fakeRoot.innerHTML.includes("仅限本机操作"));
      assert.equal(/ah workers upgrade|resume_command|--output-format/.test(fakeRoot.innerHTML), false);

      setLocale("en");
      renderDeviceDrawer(fakeRoot, async () => {});
      assert.ok(fakeRoot.innerHTML.includes("Local only"));
      assert.ok(fakeRoot.innerHTML.includes("Local Node Management"));
      assert.equal(/ah workers upgrade|resume_command|--output-format/.test(fakeRoot.innerHTML), false);
    } finally {
      setLocale("zh-CN");
      setWebState({ selectedDeviceId: null });
      globalThis.fetch = origFetch;
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
