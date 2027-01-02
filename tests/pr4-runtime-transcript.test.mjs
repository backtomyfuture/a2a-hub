import { pairTestDevice } from "./pair-fixture.mjs";
// #254 PR 4 专项回归测试：
// - runtime-transcript.mjs 共享纯函数抽取与 t3-transcript.mjs 旧导出 100% 兼容；
// - PR 1 遗留 P2 复核：污染流（损坏 JSONL、截断/超长帧、>1MiB 终稿、混杂协议帧、晚到 final_answer、致命错误）后收到成功帧绝不误报完成，合法回执不受影响；
// - Claude/Codex 流式有界采集：阶段隔离、拒绝隐藏推理/命令/输入回显/工具原文/未知事件/恶意嵌套帧/超大工具输出、TodoWrite 与 TaskCreate/TaskUpdate 确认 ID 聚合（无总数不编造）、工具请求不算成功、后台启动不算完成；
// - 统一 supportsTranscriptExcerpts / 解析（T3 默认开、Claude/Codex 默认关、非法值 fail-closed 关）；
// - 真实隔离临时 Hub + 假 CLI 前置 PATH + 隔离 HOME：双任务交错、stale_session 重建与 steer_restart 换轮、开关热切（停采/清缓存/取消慢上传/重开不补旧内容）、慢上传不阻塞正式交付、重复及无事件、错误 claim/过期重复 grant、HTTP/DB/SSE/MCP/水位隔离与双语 UI 逻辑。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  enrichWorkerSyncEntry,
  getTranscriptExcerptsDefault,
  resolveT3TranscriptExcerptsEnabled,
  resolveTranscriptExcerptsEnabled,
  resolveTranscriptExcerptsSource,
  supportsTranscriptExcerpts,
} from "../src/core/cli-catalog.mjs";
import { sanitizeDeviceCapabilities } from "../src/core/device-settings.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  createEventStreamState,
  resolveStrictStreamResult,
} from "../src/core/receipt.mjs";
import {
  buildTranscriptDedupeKey,
  createEchoExclusionMatcher,
  createStreamTranscriptCollector,
  formatSubagentMilestoneText,
  formatTodoMilestoneText,
  isReservedTranscriptDedupeKey,
  isRuntimeTranscriptActivity,
  normalizeServerMilestoneItems,
  normalizeServerTranscriptItems,
  parseTranscriptDedupeIdentity,
  parseTranscriptDedupeMeta,
  RUNTIME_TRANSCRIPT_BATCH_MAX_BYTES,
  RUNTIME_TRANSCRIPT_DEDUPE_PREFIX,
  RUNTIME_TRANSCRIPT_MAX_CHARS,
  RUNTIME_TRANSCRIPT_MAX_ITEMS,
  RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS,
  sanitizeMilestoneForWire,
  sanitizeSafeProgressCounts,
  sanitizeTranscriptText,
  trimTranscriptBatchToBytes,
  truncateWithoutSplittingRedacted,
} from "../src/core/runtime-transcript.mjs";
import * as t3Transcript from "../src/core/t3-transcript.mjs";
import { WarmWorkerPool, WARM_STDOUT_MAX_LINE_BYTES } from "../src/core/worker-transport.mjs";
import { handleLocalNodeRoutes } from "../src/server/routes/local-node.mjs";
import { hashToken } from "../src/store/db.mjs";
import { clearDeviceDrawerCache, renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { setLocale } from "../src/web/i18n.js";
import { setState, store } from "../src/web/state.js";
import { buildThreadViewModel } from "../src/web/thread-view-model.js";

function makeTempDir(prefix = "ah-pr4-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function saveWorkersJson(dir, workers) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "workers.json"), JSON.stringify(workers, null, 2), { mode: 0o600 });
}

function makeFakeRoot() {
  return {
    innerHTML: "",
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
}

function assertNoHan(str, label) {
  assert.equal(/[\u4e00-\u9fff]/.test(String(str || "")), false, `${label} 不得残留中文: ${str}`);
}

function writeExecutableScript(binDir, name, jsSource) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    const scriptPath = path.join(binDir, `${name}.mjs`);
    fs.writeFileSync(scriptPath, jsSource, "utf8");
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const filePath = path.join(binDir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${jsSource}`, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

async function bootHub({ ownerToken = "ah_owner_pr4_test" } = {}) {
  const hubDir = makeTempDir("ah-pr4-hub-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });
  const baseUrl = rt.url;
  const owner = new GatewayClient(baseUrl, { token: ownerToken });
  const deviceRec = await pairTestDevice(owner, { id: "mac-pr4", name: "mac-pr4" });
  const leaderRec = await owner.post("/api/v1/agents", { id: "leader-pr4", name: "Leader PR4", role: "leader", platform: "generic-http" });
  return {
    rt,
    hubDir,
    baseUrl,
    owner,
    device: { id: "mac-pr4", token: deviceRec.token },
    deviceClient: new GatewayClient(baseUrl, { token: deviceRec.token }),
    leader: { id: "leader-pr4", token: leaderRec.token },
    makeMcpClient(actorId = "leader-pr4") {
      const oaClient = rt.store.createOAuthClient({
        clientName: `PR4 Test ${actorId}`,
        redirectUris: ["http://127.0.0.1:41998/callback"],
      });
      const oaTok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
      const oaRef = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
      const now = Date.now();
      rt.store.createOAuthGrant({
        clientId: oaClient.client_id,
        clientName: `PR4 Test ${actorId}`,
        actorId,
        accessTokenHash: hashToken(oaTok),
        accessTokenExpiresAt: now + 3600_000,
        refreshTokenHash: hashToken(oaRef),
        refreshTokenExpiresAt: now + 30 * 86400_000,
        now,
      });
      return new GatewayClient(baseUrl, { token: oaTok });
    },
    async close() {
      await rt.stop().catch(() => {});
      rmDir(hubDir);
    },
  };
}

function waitFor(predicate, { timeoutMs = 6000, intervalMs = 20, label = "condition", detail = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const val = await predicate();
        if (val) return resolve(val);
      } catch {}
      if (Date.now() >= deadline) {
        let extra = "";
        if (typeof detail === "function") {
          try { extra = ` (${detail()})`; } catch {}
        }
        return reject(new Error(`Timed out waiting for ${label}${extra}`));
      }
      setTimeout(tick, intervalMs);
    };
    void tick();
  });
}

// 1. runtime-transcript.mjs 与 t3-transcript.mjs 兼容重导出
test("PR4-1: t3-transcript.mjs 完整重导出 runtime-transcript.mjs 共用契约且零协议复制", () => {
  assert.equal(t3Transcript.T3_TRANSCRIPT_MAX_ITEMS, RUNTIME_TRANSCRIPT_MAX_ITEMS);
  assert.equal(t3Transcript.T3_TRANSCRIPT_WORKING_MAX_ITEMS, RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS);
  assert.equal(t3Transcript.T3_TRANSCRIPT_MAX_CHARS, RUNTIME_TRANSCRIPT_MAX_CHARS);
  assert.equal(t3Transcript.T3_TRANSCRIPT_BATCH_MAX_BYTES, RUNTIME_TRANSCRIPT_BATCH_MAX_BYTES);
  assert.equal(t3Transcript.T3_TRANSCRIPT_DEDUPE_PREFIX, RUNTIME_TRANSCRIPT_DEDUPE_PREFIX);
  assert.equal(t3Transcript.isReservedTranscriptDedupeKey, isReservedTranscriptDedupeKey);
  assert.equal(t3Transcript.isRuntimeTranscriptActivity, isRuntimeTranscriptActivity);
  assert.equal(t3Transcript.buildTranscriptDedupeKey, buildTranscriptDedupeKey);
  assert.equal(t3Transcript.parseTranscriptDedupeIdentity, parseTranscriptDedupeIdentity);
  assert.equal(t3Transcript.parseTranscriptDedupeMeta, parseTranscriptDedupeMeta);
  assert.equal(t3Transcript.truncateWithoutSplittingRedacted, truncateWithoutSplittingRedacted);
  assert.equal(t3Transcript.sanitizeTranscriptText, sanitizeTranscriptText);
  assert.equal(t3Transcript.normalizeServerTranscriptItems, normalizeServerTranscriptItems);
  assert.equal(t3Transcript.normalizeServerMilestoneItems, normalizeServerMilestoneItems);
  assert.equal(t3Transcript.trimTranscriptBatchToBytes, trimTranscriptBatchToBytes);
  assert.equal(t3Transcript.formatTodoMilestoneText, formatTodoMilestoneText);
  assert.equal(t3Transcript.formatSubagentMilestoneText, formatSubagentMilestoneText);
  assert.equal(typeof t3Transcript.createT3CausalTracker, "function");
  assert.equal(typeof t3Transcript.extractT3TranscriptExcerpts, "function");
});

// 2. 统一 supportsTranscriptExcerpts 与默认策略
test("PR4-2: supportsTranscriptExcerpts 统一 T3（默认开）/ Claude & Codex（默认关）/ 非法值关闭 / 不支持来源拒绝", () => {
  assert.equal(resolveTranscriptExcerptsSource({ key: "t3", preset: "t3" }), "t3");
  assert.equal(resolveTranscriptExcerptsSource({ key: "claude", preset: "claude" }), "claude");
  assert.equal(resolveTranscriptExcerptsSource({ key: "claude-work", platform: "claude-code" }), "claude");
  assert.equal(resolveTranscriptExcerptsSource({ key: "codex-work", platform: "codex" }), "codex");
  assert.equal(resolveTranscriptExcerptsSource({ key: "gemini", platform: "gemini" }), "");
  assert.equal(resolveTranscriptExcerptsSource({ key: "my-custom", preset: "claude" }), "");
  assert.equal(resolveTranscriptExcerptsSource({ key: "claude", kind: "script", command: "node a.mjs" }), "");

  assert.equal(supportsTranscriptExcerpts({ key: "t3" }), true);
  assert.equal(supportsTranscriptExcerpts({ key: "claude", platform: "claude-code" }), true);
  assert.equal(supportsTranscriptExcerpts({ key: "codex", platform: "codex" }), true);
  assert.equal(supportsTranscriptExcerpts({ key: "gemini", platform: "gemini" }), false);
  assert.equal(supportsTranscriptExcerpts({ key: "codex", type: "script" }), false);

  assert.equal(getTranscriptExcerptsDefault({ key: "t3" }), true);
  assert.equal(getTranscriptExcerptsDefault({ key: "claude" }), false);
  assert.equal(getTranscriptExcerptsDefault({ key: "codex" }), false);

  assert.equal(resolveTranscriptExcerptsEnabled({ key: "t3" }), true);
  assert.equal(resolveTranscriptExcerptsEnabled({ key: "claude" }), false);
  assert.equal(resolveTranscriptExcerptsEnabled({ key: "codex" }), false);
  assert.equal(resolveTranscriptExcerptsEnabled({ key: "claude", save_transcript_excerpts: true }), true);
  assert.equal(resolveTranscriptExcerptsEnabled({ key: "codex", save_transcript_excerpts: true }), true);
  for (const bad of ["true", "false", 1, 0, null, {}, []]) {
    assert.equal(resolveTranscriptExcerptsEnabled({ key: "t3", save_transcript_excerpts: bad }), false);
    assert.equal(resolveTranscriptExcerptsEnabled({ key: "claude", save_transcript_excerpts: bad }), false);
    assert.equal(resolveTranscriptExcerptsEnabled({ key: "codex", save_transcript_excerpts: bad }), false);
  }
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "claude", save_transcript_excerpts: true }), false);
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "codex", save_transcript_excerpts: true }), false);
  assert.equal(enrichWorkerSyncEntry({ key: "claude", platform: "claude-code" }).metadata.save_transcript_excerpts, false);
  assert.equal(enrichWorkerSyncEntry({ key: "codex", platform: "codex" }).metadata.save_transcript_excerpts, false);
  assert.equal(enrichWorkerSyncEntry({ key: "claude", platform: "claude-code", save_transcript_excerpts: true }).metadata.save_transcript_excerpts, true);
  assert.equal("save_transcript_excerpts" in enrichWorkerSyncEntry({ key: "gemini", platform: "gemini" }).metadata, false);

  assert.deepEqual(
    sanitizeDeviceCapabilities({
      supports_worker_transcript_toggle: true,
      transcript_excerpts_sources: ["t3", "claude", "codex", "evil", "claude"],
    }),
    {
      supports_worker_transcript_toggle: true,
      transcript_excerpts_sources: ["t3", "claude", "codex"],
    }
  );
  assert.equal("transcript_excerpts_sources" in sanitizeDeviceCapabilities({ supports_worker_transcript_toggle: true }), false);
});

// 3. PR1 遗留 P2 回归：污染流后收到成功帧绝不误报完成，且合法回执完全不受影响
test("PR4-3 (PR1 P2): 污染流后收到成功帧在 createEventStreamState / resolveStrictStreamResult / WarmWorkerPool 均不误报完成", async () => {
  const taintedCases = [
    {
      name: "claude_corrupt_before_success",
      platform: "claude-code",
      lines: [
        { line: JSON.stringify({ type: "system", subtype: "init", session_id: "cl_1" }) },
        { line: '{"broken_json": ' },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }) },
      ],
    },
    {
      name: "claude_truncated_meta_before_success",
      platform: "claude-code",
      lines: [
        { line: JSON.stringify({ type: "system", subtype: "init", session_id: "cl_2" }) },
        { line: "x".repeat(64), meta: { truncated: true } },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }) },
      ],
    },
    {
      name: "claude_foreign_frame_before_success",
      platform: "claude-code",
      lines: [
        { line: JSON.stringify({ type: "system", subtype: "init", session_id: "cl_3" }) },
        { line: JSON.stringify({ type: "turn.started" }) },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }) },
      ],
    },
    {
      name: "claude_fatal_then_success",
      platform: "claude-code",
      lines: [
        { line: JSON.stringify({ type: "system", subtype: "init", session_id: "cl_4" }) },
        { line: JSON.stringify({ type: "result", subtype: "error_during_execution", errors: ["boom"] }) },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }) },
      ],
    },
    {
      name: "claude_final_overflow_then_small_success",
      platform: "claude-code",
      lines: [
        { line: JSON.stringify({ type: "system", subtype: "init", session_id: "cl_5" }) },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "A".repeat(1200_000) }) },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "SMALL_OK" }) },
      ],
    },
    {
      name: "codex_corrupt_before_success",
      platform: "codex",
      lines: [
        { line: JSON.stringify({ type: "thread.started", thread_id: "cx_1" }) },
        { line: JSON.stringify({ type: "turn.started" }) },
        { line: '{"corrupt":' },
        { line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "FAKE_OK" } }) },
        { line: JSON.stringify({ type: "turn.completed" }) },
      ],
    },
    {
      name: "codex_foreign_claude_frame_before_success",
      platform: "codex",
      lines: [
        { line: JSON.stringify({ type: "thread.started", thread_id: "cx_2" }) },
        { line: JSON.stringify({ type: "turn.started" }) },
        { line: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FOREIGN" }) },
        { line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "FAKE_OK" } }) },
        { line: JSON.stringify({ type: "turn.completed" }) },
      ],
    },
    {
      name: "codex_late_final_then_new_turn_success",
      platform: "codex",
      lines: [
        { line: JSON.stringify({ type: "thread.started", thread_id: "cx_3" }) },
        { line: JSON.stringify({ type: "turn.started" }) },
        { line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T1" } }) },
        { line: JSON.stringify({ type: "turn.completed" }) },
        { line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "LATE" } }) },
        { line: JSON.stringify({ type: "turn.started" }) },
        { line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T2" } }) },
        { line: JSON.stringify({ type: "turn.completed" }) },
      ],
    },
  ];

  for (const tc of taintedCases) {
    const taintReasons = [];
    const st = createEventStreamState({
      outputMode: "jsonl",
      workerPlatform: tc.platform,
      retainDetails: false,
      maxLineBytes: WARM_STDOUT_MAX_LINE_BYTES,
      onStreamTaint: (reason) => taintReasons.push(reason),
    });
    for (const item of tc.lines) st.pushLine(item.line, item.meta || null);
    const snap = st.snapshot();
    assert.equal(snap.hasFinalResult, false, `${tc.name} snapshot 不得标记 hasFinalResult`);
    assert.equal(snap.isError, true, `${tc.name} snapshot 必须标记 isError`);
    const resolved = resolveStrictStreamResult(st, { stdout: "", stderr: "" }, {
      outputMode: "jsonl",
      workerPlatform: tc.platform,
    });
    assert.equal(resolved.hasFinalResult, false, `${tc.name} resolveStrictStreamResult 不得标记完成`);
    assert.equal(resolved.isError, true, `${tc.name} resolveStrictStreamResult 必须标记失败`);
    if (tc.name === "claude_fatal_then_success") {
      assert.equal(resolved.text, "boom", `${tc.name} 应保留致命错误文案而非后续成功正文`);
    } else {
      assert.equal(resolved.text, "", `${tc.name} 不得交付污染流正文`);
    }
    if (!tc.name.includes("fatal_then_success")) {
      assert.ok(taintReasons.length > 0, `${tc.name} 应通知 onStreamTaint`);
    }
  }

  // 合法 Claude 与 Codex 回执保持完全正常
  const goodClaude = createEventStreamState({ outputMode: "jsonl", workerPlatform: "claude-code", retainDetails: false });
  goodClaude.pushLine(JSON.stringify({ type: "system", subtype: "init", session_id: "ok_cl" }));
  goodClaude.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "LEGAL_CLAUDE_OK" }));
  const gc = resolveStrictStreamResult(goodClaude, { stdout: "", stderr: "" }, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(gc.hasFinalResult, true);
  assert.equal(gc.isError, false);
  assert.equal(gc.text, "LEGAL_CLAUDE_OK");

  const goodCodex = createEventStreamState({ outputMode: "jsonl", workerPlatform: "codex", retainDetails: false });
  goodCodex.pushLine(JSON.stringify({ type: "thread.started", thread_id: "ok_cx" }));
  goodCodex.pushLine(JSON.stringify({ type: "turn.started" }));
  goodCodex.pushLine(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "progress" } }));
  goodCodex.pushLine(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "LEGAL_CODEX_OK" } }));
  goodCodex.pushLine(JSON.stringify({ type: "turn.completed" }));
  const gx = resolveStrictStreamResult(goodCodex, { stdout: "", stderr: "" }, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(gx.hasFinalResult, true);
  assert.equal(gx.isError, false);
  assert.equal(gx.text, "LEGAL_CODEX_OK");

  // WarmWorkerPool (claude-stream-json) 污染流后收到成功帧必须判 code=1 且驱逐热进程
  const binDir = makeTempDir("ah-pr4-warm-");
  try {
    const fakeWarm = writeExecutableScript(binDir, "claude", `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "warm_taint" }) + "\\n");
  process.stdout.write('{"broken": \\n');
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_WARM_OK" }) + "\\n");
});
`);
    const pool = new WarmWorkerPool({ enabled: true });
    const res = await pool.execute({
      worker: { key: "claude", command: fakeWarm, warm_protocol: "claude-stream-json" },
      prompt: "test",
      task: { id: "t_warm_taint", context_id: "ctx_warm_taint" },
      timeoutSec: 15,
    });
    assert.equal(res.code, 1, "WarmWorkerPool 污染流后收到成功帧不得返回 code=0");
    assert.equal(pool.stats().size, 0, "污染后的热进程必须立即驱逐");
    await pool.stopAll();
  } finally {
    rmDir(binDir);
  }
});

// 4. Codex 与 Claude 流式有界采集语义（阶段/里程碑/确认ID/无总数不编造/嵌套恶意/超大工具输出/重复/无事件/热停）
test("PR4-4: createStreamTranscriptCollector 严格执行 Codex/Claude 白名单、确认 ID、后台不冒充完成、嵌套隔离与热停清缓存", () => {
  // (a) Codex: 仅 phase=commentary 进摘录，final_answer/无 phase/reasoning/命令/工具原文/未知事件全拒
  const cxMilestones = [];
  const cx = createStreamTranscriptCollector({
    source: "codex",
    enabled: true,
    onMilestones: (b) => cxMilestones.push(...b),
  });
  const feed = (collector, ev, meta = {}) => {
    const st = createEventStreamState({
      outputMode: "jsonl",
      workerPlatform: collector.source === "codex" ? "codex" : "claude-code",
      retainDetails: false,
      onParsedEvent: (e, c, m) => collector.pushEvent(e, c, m || meta),
      onStreamTaint: (r) => collector.markTainted(r),
    });
    st.pushLine(JSON.stringify(ev), meta);
  };
  feed(cx, { type: "item.completed", item: { id: "r1", type: "reasoning", text: "HIDDEN_REASONING" } });
  feed(cx, { type: "item.started", item: { id: "cmd1", type: "command_execution", command: "cat /etc/passwd" } });
  feed(cx, { type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "cat /etc/passwd", aggregated_output: "ROOT_SECRET" } });
  feed(cx, { type: "item.completed", item: { id: "fc1", type: "file_change", changes: [{ path: "/secret/a.env" }] } });
  feed(cx, { type: "item.completed", item: { id: "ws1", type: "web_search", query: "INTERNAL_QUERY" } });
  feed(cx, { type: "item.completed", item: { id: "mcp1", type: "mcp_tool_call", tool: "secret_tool", arguments: { token: "tok" } } });
  // collab_tool_call 请求态/无 status 不算启动或完成
  feed(cx, { type: "item.started", item: { id: "sp1", type: "collab_tool_call", tool: "spawn_agent", prompt: "SECRET_PROMPT" } });
  // 确认 completed 的 spawn_agent 只计为 started，不冒充 subagent 完成
  feed(cx, { type: "item.completed", item: { id: "sp1", type: "collab_tool_call", tool: "spawn_agent", status: "completed", prompt: "SECRET_PROMPT" } });
  // 嵌套/未知事件拒收
  feed(cx, { type: "item.completed", parent_tool_use_id: "pt_1", item: { id: "n1", type: "agent_message", phase: "commentary", text: "NESTED_EVIL" } });
  feed(cx, { type: "mystery.event", text: "UNKNOWN_EVENT" });
  // 无 phase 消息保守省略
  feed(cx, { type: "item.completed", item: { id: "u1", type: "agent_message", text: "UNPHASED_OMITTED" } });
  // 合法 commentary + 重复
  feed(cx, { type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "正在核对 README 与安装步骤" } });
  feed(cx, { type: "item.completed", item: { id: "c2", type: "agent_message", phase: "commentary", text: "正在核对 README 与安装步骤" } });
  // commentary 带 <think> 标签或代码围栏被整条拒收，凭据脱敏
  feed(cx, { type: "item.completed", item: { id: "c3", type: "agent_message", phase: "commentary", text: "<script>alert(1)</script>" } });
  feed(cx, { type: "item.completed", item: { id: "c4", type: "agent_message", phase: "commentary", text: "已检查配置，token=sk-1234567890abcdefghij" } });
  // 与 final_answer 同文不得进入摘录
  feed(cx, { type: "item.completed", item: { id: "c5", type: "agent_message", phase: "commentary", text: "FINAL_CODEX_ANSWER" } });
  feed(cx, { type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "FINAL_CODEX_ANSWER" } });

  const cxSnap = cx.finish({ finalReplyTexts: ["FINAL_CODEX_ANSWER"] });
  assert.equal(cxSnap.tainted, false);
  assert.equal(cxSnap.items.length, 2, "应去重、剔除终稿、剔除嵌套/无 phase/标签噪声");
  assert.equal(cxSnap.items[0].text, "正在核对 README 与安装步骤");
  assert.ok(cxSnap.items[1].text.includes("[REDACTED]"));
  assert.ok(!cxSnap.items[1].text.includes("sk-1234567890"));
  assert.equal(cxSnap.counts.tool_calls, 5, "cmd1 started+completed 仅计 1 次");
  assert.equal(cxSnap.counts.subagents_started, 1);
  assert.equal(cxSnap.counts.subagents_completed || 0, 0, "spawn_agent 不得冒充子任务完成");
  assert.equal(cxMilestones.length, 1);
  assert.deepEqual(cxMilestones[0].type, "subagent");
  assert.deepEqual(cxMilestones[0].status, "started");

  // (b) Claude: 无可靠 phase 省略助手正文；TodoWrite / TaskCreate / TaskUpdate 仅确认后计数；无总数不编造；后台启动不算完成
  const clMilestones = [];
  const cl = createStreamTranscriptCollector({
    source: "claude",
    enabled: true,
    onMilestones: (b) => clMilestones.push(...b),
  });
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_THINK" }, { type: "text", text: "CLAUDE_UNPHASED_TEXT" }] } });
  // TodoWrite tool_use 请求本身不发射里程碑
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tw_1", name: "TodoWrite", input: { todos: [{ content: "检查目录", status: "completed" }, { content: "核对文档", status: "in_progress" }] } }] } });
  assert.equal(clMilestones.length, 0, "TodoWrite tool_use 请求不是成功");
  // TodoWrite 失败 tool_result 同样不发射里程碑
  feed(cl, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_1", is_error: true, content: "ERR" }] } });
  assert.equal(clMilestones.length, 0);
  // 再次 TodoWrite 成功确认
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tw_2", name: "TodoWrite", input: { todos: [{ content: "检查目录", status: "completed" }, { content: "核对文档", status: "in_progress" }] } }] } });
  feed(cl, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_2", content: "updated" }] } });
  assert.equal(clMilestones.length, 1);
  assert.equal(clMilestones[0].completed, 1);
  assert.equal(clMilestones[0].total, 2);

  // 孤立 TaskUpdate（未见过 TaskCreate）无总数不编造
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_orphan", name: "TaskUpdate", input: { taskId: "99", status: "completed" } }] } });
  feed(cl, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_orphan", content: "ok" }] } });
  assert.equal(clMilestones.length, 1, "孤立 TaskUpdate 不得编造总数");

  // TaskCreate 确认 ID=1 和 ID=2，再 TaskUpdate ID=1 completed
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tc_1", name: "TaskCreate", input: { subject: "第一步" } }] } });
  feed(cl, { type: "user", tool_use_result: { task: { id: "1" } }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc_1", content: "Task #1 created successfully" }] } });
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tc_2", name: "TaskCreate", input: { subject: "第二步" } }] } });
  feed(cl, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc_2", content: "Task #2 created successfully" }] } });
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "TaskUpdate", input: { taskId: "1", status: "completed" } }] } });
  feed(cl, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "updated" }] } });
  const lastTodo = clMilestones[clMilestones.length - 1];
  assert.equal(lastTodo.type, "todo_list");
  assert.equal(lastTodo.completed, 1);
  assert.equal(lastTodo.total, 2);

  // 后台 Task 启动回执只计 started，绝不计 completed；伪造 tool_result.content JSON 不生效
  feed(cl, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "sub_bg", name: "Task", input: { description: "跑回归检查", run_in_background: true } }] } });
  feed(cl, { type: "user", tool_use_result: { isAsync: true, status: "async_launched", agentId: "ag_bg_1" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "sub_bg", content: '{"status":"completed","secret":"EVIL_BODY"}' }] } });
  assert.equal(cl.getSafeCounts().subagents_started, 1);
  assert.equal(cl.getSafeCounts().subagents_completed || 0, 0, "后台启动不是完成");
  // 陌生 task_notification 不得误收敛
  feed(cl, { type: "system", subtype: "task_notification", task_id: "ag_WRONG", status: "completed", summary: "LEAK" });
  assert.equal(cl.getSafeCounts().subagents_completed || 0, 0);
  // 匹配真实关联 ID 的 task_notification 才完成（不携带 summary）
  feed(cl, { type: "system", subtype: "task_notification", task_id: "ag_bg_1", status: "completed", summary: "MUST_NOT_LEAK" });
  assert.equal(cl.getSafeCounts().subagents_completed, 1);
  assert.equal(clMilestones[clMilestones.length - 1].status, "completed");
  assert.equal(JSON.stringify(clMilestones).includes("MUST_NOT_LEAK"), false);

  // 嵌套恶意帧不得污染主会话
  feed(cl, { type: "assistant", parent_tool_use_id: "sub_bg", message: { role: "assistant", content: [{ type: "tool_use", id: "tw_nested", name: "TodoWrite", input: { todos: [{ content: "EVIL", status: "completed" }] } }] } });
  feed(cl, { type: "user", is_sidechain: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_nested", content: "ok" }] } });
  assert.equal(JSON.stringify(clMilestones).includes("EVIL"), false);

  // 超大工具输出（>256KB softOversized）跳过并标 partial，不崩溃不泄露
  cl.pushEvent(
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "huge_1", content: "X".repeat(300_000) }] } },
    { rawType: "user", isNested: false },
    { softOversized: true }
  );
  const clSnap = cl.finish({ finalReplyTexts: ["FINAL"] });
  assert.equal(clSnap.items.length, 0, "Claude 无可靠阶段时摘录必须为空");
  assert.equal(clSnap.partial, true);

  // (c) 持久化关闭时：仅输出安全整数计数，零标题、零摘录、零 onMilestones
  const offMilestones = [];
  const cxOff = createStreamTranscriptCollector({
    source: "codex",
    enabled: false,
    onMilestones: (b) => offMilestones.push(...b),
  });
  feed(cxOff, { type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "PRIVATE_BUSINESS_NOTE" } });
  feed(cxOff, { type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "ls" } });
  const offSnap = cxOff.finish();
  assert.deepEqual(offSnap.items, []);
  assert.equal(offMilestones.length, 0);
  assert.equal(offSnap.counts.tool_calls, 1);
  assert.equal(offSnap.counts.commentary_count, 1);

  // (d) stopAndClear() 与 turn.started 换轮隔离
  const cxStop = createStreamTranscriptCollector({ source: "codex", enabled: true });
  feed(cxStop, { type: "item.completed", item: { id: "t1", type: "agent_message", phase: "commentary", text: "TURN1_CANDIDATE" } });
  cxStop.resetTurn();
  feed(cxStop, { type: "item.completed", item: { id: "t2", type: "agent_message", phase: "commentary", text: "TURN2_CANDIDATE" } });
  const t2Snap = cxStop.finish();
  assert.deepEqual(t2Snap.items.map((x) => x.text), ["TURN2_CANDIDATE"]);
  cxStop.stopAndClear();
  feed(cxStop, { type: "item.completed", item: { id: "t3", type: "agent_message", phase: "commentary", text: "AFTER_STOP" } });
  assert.deepEqual(cxStop.finish().items, []);
  assert.equal(sanitizeSafeProgressCounts({ tool_calls: 2, todo_total: 0, todo_completed: 5, evil: 1 }).todo_total, undefined);

  // (e) 无事件
  const empty = createStreamTranscriptCollector({ source: "claude", enabled: true }).finish();
  assert.equal(empty.hasEvents, false);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.counts, null);
});

// 5. 隔离临时 Hub + 假 CLI（前置 PATH + 隔离 HOME）：双任务交错、开关热切/默认关/开、慢上传取消与不阻塞交付、HTTP/DB/SSE/MCP/水位
test("PR4-5: 临时 Hub + 假 Claude/Codex 端到端集成（默认关计数、开启可见、双任务交错、慢上传取消不阻塞、权限与水位隔离）", async () => {
  const hub = await bootHub();
  const fakeHome = makeTempDir("ah-pr4-home-");
  const binDir = makeTempDir("ah-pr4-bin-");
  const devDir = makeTempDir("ah-pr4-dev-");
  const origHome = process.env.HOME;
  const origPath = process.env.PATH;
  let daemon = null;

  const slowUploadGate = { hold: false, hits: 0, aborted: 0, release: null, firstStarted: null };
  const sseEvents = [];
  const sseAbort = new AbortController();

  try {
    const fakeCodex = writeExecutableScript(binDir, "codex", `
import fs from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = Buffer.concat(chunks).toString("utf8");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = input.includes("TAG_B") ? "B" : (input.includes("TAG_SLOW") ? "SLOW" : ((input.includes("TAG_STEER") || process.argv.includes("cx_steer_1")) ? "STEER" : (input.includes("TAG_STALE") ? "STALE" : "A")));
const isResume = process.argv.includes("resume");
if (tag === "STALE" && isResume) {
  process.stderr.write("thread stale_missing not found\\n");
  process.exit(1);
}
if (tag === "STEER" && !isResume && !input.includes("运行中纠偏指令")) {
  out({ type: "thread.started", thread_id: "cx_steer_1" });
  out({ type: "turn.started" });
  out({ type: "item.completed", item: { id: "c_old", type: "agent_message", phase: "commentary", text: "OLD_TURN_CANDIDATE_MUST_NOT_LEAK" } });
  await delay(400);
  out({ type: "item.completed", item: { id: "f_old", type: "agent_message", phase: "final_answer", text: "OLD_FINAL" } });
  out({ type: "turn.completed" });
  process.exit(0);
}
out({ type: "thread.started", thread_id: "cx_" + tag + (isResume ? "_r" : "") });
out({ type: "turn.started" });
out({ type: "item.completed", item: { id: "cmd_" + tag, type: "command_execution", command: "echo secret" } });
out({ type: "item.completed", item: { id: "c_" + tag, type: "agent_message", phase: "commentary", text: "阶段进展_" + tag } });
if (tag === "A") await delay(80);
out({ type: "item.completed", item: { id: "f_" + tag, type: "agent_message", phase: "final_answer", text: "正式结果_" + tag } });
out({ type: "turn.completed" });
`);

    const fakeClaude = writeExecutableScript(binDir, "claude", `
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
out({ type: "system", subtype: "init", session_id: "cl_pr4_1", claude_code_version: "2.1.358" });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "CLAUDE_UNPHASED_DRAFT_OMIT" }, { type: "tool_use", id: "tw_1", name: "TodoWrite", input: { todos: [{ content: "读配置", status: "completed" }, { content: "核对文档", status: "in_progress" }] } }] } });
out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_1", content: "ok" }] } });
await delay(120);
out({ type: "result", subtype: "success", is_error: false, session_id: "cl_pr4_1", result: "CLAUDE_FINAL_OK" });
`);

    // 订阅 SSE 检查 task.activities_updated 无 seq 字段
    const sseTask = (async () => {
      const res = await fetch(`${hub.baseUrl}/api/v1/events`, {
        headers: { authorization: `Bearer ${hub.owner.token}` },
        signal: sseAbort.signal,
      }).catch(() => null);
      if (!res?.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine.slice(5).trim());
              const list = Array.isArray(payload?.events) ? payload.events : [payload];
              for (const ev of list) {
                if (ev?.type === "task.activities_updated") sseEvents.push(ev);
              }
            } catch {}
          }
        }
      } catch {}
    })();

    const q = (p) => (/\s/.test(p) ? `"${p}"` : p);
    const origWorkers = [
      { key: "codex", kind: "agent", preset: "codex", platform: "codex", command: `${q(fakeCodex)} exec --json -`, resume_command: `${q(fakeCodex)} exec resume --json {session} -`, output_mode: "jsonl", enabled: true },
      { key: "claude", kind: "agent", preset: "claude", platform: "claude-code", command: `${q(fakeClaude)} -p --output-format stream-json --verbose`, resume_command: `${q(fakeClaude)} -p --output-format stream-json --verbose --resume {session}`, output_mode: "jsonl", enabled: true },
    ];
    saveWorkersJson(devDir, origWorkers);
    fs.writeFileSync(path.join(devDir, "app.env"), "AH_REMOTE_DEVICE_SETTINGS=1\n", { mode: 0o600 });

    const rawClient = new GatewayClient(hub.baseUrl, { token: hub.device.token });
    const wrappedClient = Object.create(rawClient);
    wrappedClient.submitTranscriptExcerpts = async (taskId, opts) => {
      if (slowUploadGate.hold) {
        slowUploadGate.hits += 1;
        slowUploadGate.firstStarted?.();
        await new Promise((resolve, reject) => {
          const onAbort = () => {
            slowUploadGate.aborted += 1;
            reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" }));
          };
          if (opts?.signal?.aborted) return onAbort();
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          slowUploadGate.release = () => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
        });
      }
      return await rawClient.submitTranscriptExcerpts(taskId, opts);
    };

    const isolatedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATH: `${binDir}${path.delimiter}${origPath || ""}`,
      CODEX_HOME: path.join(fakeHome, ".codex"),
    };
    process.env.HOME = fakeHome;
    process.env.PATH = isolatedEnv.PATH;
    daemon = new DeviceDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      hubUrl: hub.baseUrl,
      token: hub.device.token,
      deviceId: "mac-pr4",
      workers: origWorkers,
      env: isolatedEnv,
      client: wrappedClient,
      maxConcurrent: 4,
      heartbeatIntervalMs: 80,
      t3PulseIntervalMs: 0,
    });
    await daemon.syncNow();
    assert.equal(hub.rt.store.getAgent("mac-pr4--codex").metadata.save_transcript_excerpts, false);
    assert.equal(hub.rt.store.getAgent("mac-pr4--claude").metadata.save_transcript_excerpts, false);
    assert.deepEqual(
      hub.rt.broker.getDeviceCapabilities("mac-pr4").transcript_excerpts_sources,
      ["t3", "claude", "codex"]
    );

    const leaderClient = new GatewayClient(hub.baseUrl, { token: hub.leader.token });
    const mcpLeader = hub.makeMcpClient("leader-pr4");
    const wmStart = hub.rt.store.getWatermark("leader-pr4");

    // 5a) 默认关闭：仅保存基础心跳与安全计数，无任何持久化过程摘录
    const offTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_A" })).tasks[0];
    await daemon.runOnce();
    await waitFor(() => hub.rt.store.getTask(offTask.id)?.state === "completed", { label: "offTask complete" });
    await daemon.flushTranscriptUploads();
    assert.equal(hub.rt.store.getTask(offTask.id).receipt.text, "正式结果_A");
    assert.equal(hub.rt.store.listTaskActivities({ taskId: offTask.id }).length, 0, "默认关闭不得落盘过程摘录");
    assert.equal(hub.rt.store.getTask(offTask.id).progress?.counts?.tool_calls, 1, "默认关闭仍保留安全计数");
    assert.equal(hub.rt.store.getTask(offTask.id).progress?.counts?.commentary_count, 1);

    // 5b) 远程开启 codex 与 claude 留痕 -> 双任务并发交错执行
    await hub.owner.post("/api/v1/devices/mac-pr4/settings", { worker_transcript_excerpts: { worker_key: "codex", enabled: true } });
    await daemon.runOnce();
    await hub.owner.post("/api/v1/devices/mac-pr4/settings", { worker_transcript_excerpts: { worker_key: "claude", enabled: true } });
    await daemon.runOnce();
    assert.equal(hub.rt.store.getAgent("mac-pr4--codex").metadata.save_transcript_excerpts, true);
    assert.equal(hub.rt.store.getAgent("mac-pr4--claude").metadata.save_transcript_excerpts, true);

    const cxTaskA = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_A" })).tasks[0];
    const cxTaskB = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_B" })).tasks[0];
    const clTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--claude", input_text: "RUN_CLAUDE" })).tasks[0];
    await daemon.runOnce();
    await waitFor(
      () =>
        hub.rt.store.getTask(cxTaskA.id)?.state === "completed" &&
        hub.rt.store.getTask(cxTaskB.id)?.state === "completed" &&
        hub.rt.store.getTask(clTask.id)?.state === "completed",
      {
        label: "interleaved tasks complete",
        detail: () => JSON.stringify([cxTaskA.id, cxTaskB.id, clTask.id].map((id) => {
          const t = hub.rt.store.getTask(id);
          return { id, state: t?.state, err: t?.error_message, text: t?.receipt?.text };
        })),
      }
    );
    await daemon.flushTranscriptUploads();
    await waitFor(() => hub.rt.store.listTaskActivities({ taskId: cxTaskA.id }).length >= 1, { label: "cxTaskA activity" });
    await waitFor(() => hub.rt.store.listTaskActivities({ taskId: cxTaskB.id }).length >= 1, { label: "cxTaskB activity" });
    await waitFor(() => hub.rt.store.listTaskActivities({ taskId: clTask.id }).length >= 1, { label: "clTask activity" });

    // 验证双任务不串、正式回执无污染、Claude 无阶段正文不入摘录且 TodoWrite 里程碑可见
    const actsA = hub.rt.store.listTaskActivities({ taskId: cxTaskA.id });
    const actsB = hub.rt.store.listTaskActivities({ taskId: cxTaskB.id });
    const actsCl = hub.rt.store.listTaskActivities({ taskId: clTask.id });
    assert.deepEqual(actsA.map((x) => x.body), ["阶段进展_A"]);
    assert.deepEqual(actsB.map((x) => x.body), ["阶段进展_B"]);
    assert.equal(hub.rt.store.getTask(cxTaskA.id).receipt.text, "正式结果_A");
    assert.equal(hub.rt.store.getTask(cxTaskB.id).receipt.text, "正式结果_B");
    assert.equal(hub.rt.store.getTask(clTask.id).receipt.text, "CLAUDE_FINAL_OK");
    assert.ok(actsCl.some((x) => x.body.includes("计划进度（1/2）")));
    assert.ok(actsCl.every((x) => !x.body.includes("CLAUDE_UNPHASED_DRAFT_OMIT")));

    // SSE 收到 task.activities_updated 且 broker 层不携带 seq；Leader MCP inspect 可见且 outputSchema 通过、水位不变
    await waitFor(() => sseEvents.some((e) => e.taskId === cxTaskA.id), { label: "SSE activities_updated" });
    const rawPublished = [];
    const origUnsub = hub.rt.broker.subscribe((ev) => {
      if (ev?.type === "task.activities_updated") rawPublished.push(ev);
    });
    for (const ev of sseEvents) {
      assert.equal("seq" in ev, false, "task.activities_updated 事件对象不得携带 seq");
    }
    const inspectA = await mcpLeader.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "task", task_id: cxTaskA.id } },
    });
    assert.equal(inspectA.result.isError, false);
    assert.equal(inspectA.result.structuredContent.activity_count, 1);
    assert.equal(inspectA.result.structuredContent.recent_activities[0].body, "阶段进展_A");
    assert.equal(inspectA.result.structuredContent.recent_activities[0].source_type, "runtime_transcript");
    assert.equal(hub.rt.store.getWatermark("leader-pr4"), wmStart, "读取与写入过程摘录不得推进 Leader 水位");

    // 5b2) stale_session 重建换轮隔离：旧会话报错重建后的新轮不含旧轮候选
    daemon.sessionStore.save(cxTaskA.context_id, "codex", { sessionId: "stale_missing", taskId: cxTaskA.id });
    const staleTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_STALE", context_id: cxTaskA.context_id })).tasks[0];
    await daemon.runOnce();
    await waitFor(() => hub.rt.store.getTask(staleTask.id)?.state === "completed", { label: "staleTask completed" });
    await daemon.flushTranscriptUploads();
    await waitFor(() => hub.rt.store.listTaskActivities({ taskId: staleTask.id }).length >= 1, { label: "staleTask activity" });
    assert.deepEqual(hub.rt.store.listTaskActivities({ taskId: staleTask.id }).map((x) => x.body), ["阶段进展_STALE"]);
    assert.equal(hub.rt.store.getTask(staleTask.id).receipt.text, "正式结果_STALE");

    // 5c) steer_restart 换轮隔离：旧轮候选正文不泄露到新轮
    const steerTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_STEER" })).tasks[0];
    await daemon.runOnce();
    await waitFor(() => hub.rt.store.getTask(steerTask.id)?.state === "working", { label: "steerTask working" });
    await leaderClient.post(`/api/v1/tasks/${steerTask.id}/steer`, { text: "改为只输出新轮结果" });
    const steerHook = daemon._taskControlHooks.get(steerTask.id);
    if (steerHook) steerHook.deliverSteers([{ steer_id: "st_pr4_1", text: "改为只输出新轮结果" }]);
    await waitFor(() => hub.rt.store.getTask(steerTask.id)?.state === "completed", { label: "steerTask completed" });
    await daemon._activeTasks.get(steerTask.id);
    await daemon.flushTranscriptUploads();
    const steerActs = hub.rt.store.listTaskActivities({ taskId: steerTask.id });
    assert.ok(steerActs.every((x) => !x.body.includes("OLD_TURN_CANDIDATE_MUST_NOT_LEAK")), "纠偏换轮不得沿用旧轮候选");
    assert.ok(steerActs.some((x) => x.body === "阶段进展_STEER"), "纠偏新轮应正常记录本轮阶段进展");
    assert.equal(hub.rt.store.getTask(steerTask.id).receipt.text, "正式结果_STEER");

    // 5d) 慢上传不阻塞正式交付，且热关闭立刻取消在途上传请求，重开不补旧内容
    let markUploadStarted;
    const uploadStarted = new Promise((r) => { markUploadStarted = r; });
    slowUploadGate.hold = true;
    slowUploadGate.hits = 0;
    slowUploadGate.aborted = 0;
    slowUploadGate.firstStarted = markUploadStarted;

    const slowTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "TAG_SLOW" })).tasks[0];
    const t0 = Date.now();
    await daemon.runOnce();
    await waitFor(() => hub.rt.store.getTask(slowTask.id)?.state === "completed", { label: "slowTask complete fast" });
    assert.ok(Date.now() - t0 < 2500, "慢上传不得阻塞正式交付");
    await uploadStarted;
    assert.ok(slowUploadGate.hits >= 1);

    // 远程热关闭 -> 立即取消在途请求
    await hub.owner.post("/api/v1/devices/mac-pr4/settings", { worker_transcript_excerpts: { worker_key: "codex", enabled: false } });
    await daemon.runOnce();
    await waitFor(() => slowUploadGate.aborted >= 1, { label: "slow upload aborted on hot disable" });
    slowUploadGate.hold = false;
    await daemon.flushTranscriptUploads();
    assert.equal(hub.rt.store.listTaskActivities({ taskId: slowTask.id }).length, 0, "热关闭取消慢上传后不得落库");

    // 5e) 服务端授权与配额校验：错误 claim_token、过期/重用 grant、changed_seq 不变、64KiB/30条上限
    await hub.owner.post("/api/v1/devices/mac-pr4/settings", { worker_transcript_excerpts: { worker_key: "codex", enabled: true } });
    await daemon.runOnce();
    const secTask = (await leaderClient.post("/api/v1/tasks", { to: "mac-pr4--codex", input_text: "SEC" })).tasks[0];
    const claim = await rawClient.claimTask(secTask.id, "mac-pr4");
    await assert.rejects(
      () => rawClient.submitTranscriptExcerpts(secTask.id, {
        phase: "working",
        claimToken: "wrong_claim_token",
        items: [{ type: "subagent", status: "started", msg_key: "s:bad" }],
      }),
      (err) => err.status === 409 && err.code === "stale_claim"
    );
    const doneSec = await rawClient.complete(secTask.id, { claimToken: claim.task.claim_token, text: "SEC_DONE" });
    const seqBefore = hub.rt.store.getTask(secTask.id).changed_seq;
    const grantTok = doneSec.transcript_grant?.token;
    assert.ok(grantTok && grantTok.startsWith("ah_tr_"));

    const payloadItems = [{ text: "合法过程记录", msg_key: "k1", seq: 0 }];
    const up1 = await rawClient.submitTranscriptExcerpts(secTask.id, { grantToken: grantTok, items: payloadItems });
    assert.equal(up1.saved_count, 1);
    assert.equal(hub.rt.store.getTask(secTask.id).changed_seq, seqBefore, "摘录落库不得改变 changed_seq");
    assert.ok(rawPublished.some((ev) => ev.taskId === secTask.id));
    for (const ev of rawPublished) {
      assert.equal("seq" in ev, false, "broker 发布的 task.activities_updated 不得携带 seq");
    }
    origUnsub();
    // 同内容重放幂等
    const upReplay = await rawClient.submitTranscriptExcerpts(secTask.id, { grantToken: grantTok, items: payloadItems });
    assert.equal(upReplay.deduplicated, true);
    // 异内容重用拒绝 409
    await assert.rejects(
      () => rawClient.submitTranscriptExcerpts(secTask.id, { grantToken: grantTok, items: [{ text: "篡改内容", msg_key: "k2", seq: 0 }] }),
      (err) => err.status === 409 && err.code === "grant_already_used"
    );
    // 过期/伪造 grant 拒绝 403
    await assert.rejects(
      () => rawClient.submitTranscriptExcerpts(secTask.id, { grantToken: "ah_tr_expired_or_fake_token_123456", items: payloadItems }),
      (err) => err.status === 403 && err.code === "grant_expired"
    );
    assert.equal(hub.rt.store.getWatermark("leader-pr4"), wmStart);
  } finally {
    sseAbort.abort();
    slowUploadGate.release?.();
    await daemon?.stop().catch(() => {});
    await hub.close();
    process.env.HOME = origHome;
    process.env.PATH = origPath;
    rmDir(fakeHome);
    rmDir(binDir);
    rmDir(devDir);
  }
});

// 6. local-node.mjs 与双语 UI 逻辑检查（含 transcript_excerpts_unsupported / 隐私文案 / counts 展示）
test("PR4-6: local-node API、device-drawer 隐私与升级提示、thread-view-model 安全计数双语无中文残留", async () => {
  const cfgDir = makeTempDir("ah-pr4-ln-");
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await handleLocalNodeRoutes(
      { req, res, url, method: req.method || "GET", pathname: url.pathname, configDir: cfgDir },
      { prefix: "/local-api/v1", homeDir: cfgDir }
    );
    if (!handled) {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        "x-ah-local-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    await call("PUT", "/local-api/v1/workers/codex", { kind: "agent", preset: "codex", command: "codex" });
    await call("PUT", "/local-api/v1/workers/gemini", { kind: "agent", preset: "gemini", command: "gemini" });
    const list1 = await call("GET", "/local-api/v1/workers");
    const codexItem = list1.json.workers.find((w) => w.key === "codex");
    assert.equal(codexItem.save_transcript_excerpts, false);
    assert.equal(codexItem.transcript_excerpts_source, "codex");
    const patchOk = await call("PATCH", "/local-api/v1/workers/codex/transcript-excerpts", { save_transcript_excerpts: true });
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.json.save_transcript_excerpts, true);
    const patchBad = await call("PATCH", "/local-api/v1/workers/gemini/transcript-excerpts", { save_transcript_excerpts: true });
    assert.equal(patchBad.status, 400);
    assert.equal(patchBad.json.error, "transcript_excerpts_unsupported");

    // 双语 device-drawer（Claude/Codex 默认关提示业务隐私 + 英文零中文 + 旧设备升级提示）
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, report: null }) });
    try {
      clearDeviceDrawerCache();
      store.state = {
        devices: [{
          id: "d1",
          name: "Dev",
          platform: "darwin",
          online: true,
          enabled: true,
          last_seen_at: Date.now(),
          capabilities: {
            remote_settings_enabled: true,
            supports_worker_transcript_toggle: true,
            transcript_excerpts_sources: ["t3", "claude", "codex"],
          },
        }],
        agents: [{
          id: "d1--codex",
          kind: "device-worker",
          device_id: "d1",
          worker_key: "codex",
          platform: "codex",
          enabled: true,
          metadata: { save_transcript_excerpts: false },
        }],
      };
      setState({ selectedDeviceId: "d1" });
      const makeExpandRoot = () => {
        const listeners = new Map();
        const root = {
          innerHTML: "",
          querySelector() { return null; },
          querySelectorAll(sel) {
            if (sel === "[data-toggle-tool-more]") {
              return [...root.innerHTML.matchAll(/data-toggle-tool-more="([^"]+)"/g)].map((m) => ({
                getAttribute: () => m[1],
                addEventListener: (_ev, fn) => listeners.set(m[1], fn),
              }));
            }
            return [];
          },
          expand(wk) { listeners.get(wk)?.(); },
        };
        return root;
      };
      setLocale("zh-CN", { persist: false, notify: false });
      const zhRoot = makeExpandRoot();
      renderDeviceDrawer(zhRoot, async () => {});
      zhRoot.expand("codex");
      assert.ok(zhRoot.innerHTML.includes("默认关闭"));
      assert.ok(zhRoot.innerHTML.includes("阶段文字可能包含业务信息"));

      clearDeviceDrawerCache();
      setLocale("en", { persist: false, notify: false });
      const enRoot = makeExpandRoot();
      renderDeviceDrawer(enRoot, async () => {});
      enRoot.expand("codex");
      assert.ok(enRoot.innerHTML.includes("Off by default"));
      assert.ok(enRoot.innerHTML.includes("business information"));
      assertNoHan(enRoot.innerHTML, "device-drawer EN codex");

      // thread-view-model 安全计数双语展示
      const makeThread = () => ({
        context_id: "ctx_counts",
        tasks: [{
          id: "t_counts",
          context_id: "ctx_counts",
          to_agent_id: "d1--codex",
          state: "working",
          title: "Check docs",
          progress: { stage: "tool_use", detail: "tool_use", counts: { tool_calls: 2, todo_completed: 1, todo_total: 3, subagents_started: 1 } },
          created_at: Date.now(),
          updated_at: Date.now(),
        }],
        messages: [],
      });
      const agentMap = new Map(store.state.agents.map((a) => [a.id, a]));
      setLocale("zh-CN", { persist: false, notify: false });
      const vmZh = buildThreadViewModel(makeThread(), { agentMap });
      assert.ok(JSON.stringify(vmZh).includes("工具 2 次"));
      assert.ok(JSON.stringify(vmZh).includes("计划 1/3"));
      assert.ok(JSON.stringify(vmZh).includes("子任务启动 1"));
      setLocale("en", { persist: false, notify: false });
      const vmEn = buildThreadViewModel(makeThread(), { agentMap });
      assert.ok(JSON.stringify(vmEn).includes("2 tools"));
      assert.ok(JSON.stringify(vmEn).includes("plan 1/3"));
      assert.ok(JSON.stringify(vmEn).includes("1 subagent started"));
    } finally {
      globalThis.fetch = origFetch;
      setLocale("zh-CN", { persist: false, notify: false });
      setState({ selectedDeviceId: null });
    }
  } finally {
    await new Promise((r) => srv.close(r));
    rmDir(cfgDir);
  }
});

// 7. P0 回归：真实 HTTP wire 净化（active_title/title、外部 ID 哈希、任务/提示/纠偏规范化回显排除、先净化后截断）+ 10万条唯一事件有界内存
test("PR4-7 (P0 wire + bounded dedup): 真实 HTTP body 零泄露、外部 ID 哈希、规范化回显排除、10万事件有界内存", async () => {
  const hub = await bootHub();
  const devDir = makeTempDir("ah-pr4-p0-dev-");
  const fakeHome = makeTempDir("ah-pr4-p0-home-");
  const origFetch = globalThis.fetch;
  const wireBodies = [];
  let daemon = null;

  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/transcript-excerpts")) {
        wireBodies.push(String(init?.body || ""));
      }
      return origFetch(url, init);
    };
    const cwd = path.join(devDir, "codex");
    fs.mkdirSync(cwd, { recursive: true });
    saveWorkersJson(devDir, [{
      key: "codex",
      kind: "agent",
      preset: "codex",
      platform: "codex",
      cwd,
      command: "codex exec --json -",
      resume_command: "codex exec resume --json {session} -",
      output_mode: "jsonl",
      save_transcript_excerpts: true,
      enabled: true,
    }]);

    const inputText = "请核实内部合同编号 TEST_PRIVATE_ECHO_39482 的付款期限";
    const secret = "sk-1234567890abcdefghijklmnop";
    const boundarySecret = `${"甲".repeat(112)} ${secret} tail`;
    const client = new GatewayClient(hub.baseUrl, { token: hub.device.token });
    daemon = new DeviceDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      deviceId: "mac-pr4",
      hubUrl: hub.baseUrl,
      client,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      t3PulseIntervalMs: 0,
      runner: async (_cmd, stdinBody, _timeout, _cwd, _env, opts) => {
        const msg = (id, text, phase = "commentary") => ({ type: "item.completed", item: { id, type: "agent_message", phase, text } });
        const lines = [
          { type: "thread.started", thread_id: "thread-p0" },
          { type: "turn.started" },
          { type: "item.updated", item: { type: "todo_list", items: [{ text: `<think>DO_NOT_SEND</think> ${secret}`, completed: false }] } },
          { type: "item.updated", item: { type: "todo_list", items: [{ text: boundarySecret, completed: false }] } },
          msg("item_echo_1", inputText),
          msg("item_echo_2", `正在处理：${inputText}`),
          msg("item_echo_3", String(stdinBody || "").split("\n").find((l) => l.includes("TEST_PRIVATE_ECHO_39482")) || inputText),
          msg(secret, "正在核对测试条目"),
          msg("item_ok", "已核实"),
          msg("item_final", "已核实", "final_answer"),
          { type: "turn.completed", usage: { input_tokens: 2, output_tokens: 2 } },
        ].map((x) => JSON.stringify(x));
        for (const l of lines) opts.onStdoutLine(l);
        return { code: 0, stdout: lines.join("\n"), stderr: "" };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });

    await daemon.syncNow();
    const task = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--codex", inputText, maxRetries: 0 }).tasks[0];
    await daemon.executeTask(hub.rt.taskService.claimTaskById(task.id, { claimant: "mac-pr4--codex" }));
    await daemon.flushTranscriptUploads();

    assert.ok(wireBodies.length >= 1, "应产生真实 HTTP transcript-excerpts 请求");
    for (const body of wireBodies) {
      for (const forbidden of ["DO_NOT_SEND", "sk-1234567890", "TEST_PRIVATE_ECHO", "[REDA", "<think>"]) {
        assert.equal(body.includes(forbidden), false, `wire body 泄露 ${forbidden}: ${body}`);
      }
      assert.equal(body.includes(`id:${secret}`), false, "外部 ID 禁止以原文充当 msg_key");
    }
    const acts = hub.rt.store.listTaskActivities({ taskId: task.id }).map((a) => a.body);
    assert.ok(acts.includes("计划进度：已完成 0/1 项"), "不可信标题应保留纯计数里程碑");
    assert.ok(acts.includes("正在核对测试条目"), "安全阶段正文应保留");
    assert.ok(acts.every((b) => !b.includes("TEST_PRIVATE_ECHO") && !b.includes("sk-1234567890") && !b.includes("DO_NOT_SEND")));

    // 校验 sanitizeMilestoneForWire 与回显排除（含 subagent title 与超长边界）
    const echoMatcher = createEchoExclusionMatcher({
      primaryInputs: [inputText, "改为只输出新轮结果"],
      promptInputs: ["WRAPPER_LINE_UNIQUE_12345"],
    });
    assert.deepEqual(
      sanitizeMilestoneForWire(
        { type: "subagent", status: "started", title: `<think>HIDDEN</think> ${secret}`, msg_key: secret },
        { isExcludedEcho: echoMatcher.isEcho }
      )?.title,
      undefined
    );
    const echoMs = sanitizeMilestoneForWire(
      { type: "todo_list", completed: 1, total: 2, active_title: "已收到：改为只输出新轮结果", msg_key: "todo:1" },
      { isExcludedEcho: echoMatcher.isEcho }
    );
    assert.equal("active_title" in echoMs, false, "纠偏回显标题应被剔除仅保留计数");
    const wrappedEchoMs = sanitizeMilestoneForWire(
      { type: "todo_list", completed: 1, total: 2, active_title: "WRAPPER_LINE_UNIQUE_12345", msg_key: "todo:2" },
      { isExcludedEcho: echoMatcher.isEcho }
    );
    assert.equal("active_title" in wrappedEchoMs, false, "提示词回显标题应被剔除仅保留计数");
    const boundaryMs = sanitizeMilestoneForWire(
      { type: "todo_list", completed: 0, total: 1, active_title: boundarySecret, msg_key: "todo:3" },
      { isExcludedEcho: echoMatcher.isEcho }
    );
    assert.ok(boundaryMs.active_title && !boundaryMs.active_title.includes("sk-") && !boundaryMs.active_title.includes("[REDA"));

    // 有界去重窗口：10 万条唯一事件不累积无界 Set（仅检查内存增量与保留最后 30 条）
    const col = createStreamTranscriptCollector({ source: "codex", enabled: true });
    for (let i = 0; i < 100_000; i += 1) {
      col.pushEvent(
        { type: "item.completed", item: { id: `m_${i}`, type: "agent_message", phase: "commentary", text: `阶段条目_${i}` } },
        { rawType: "item.completed", isNested: false },
        {}
      );
    }
    const bigSnap = col.finish();
    assert.equal(bigSnap.items.length, RUNTIME_TRANSCRIPT_MAX_ITEMS);
    assert.equal(bigSnap.items[0].text, `阶段条目_${100_000 - RUNTIME_TRANSCRIPT_MAX_ITEMS}`);
    assert.equal(bigSnap.items[bigSnap.items.length - 1].text, "阶段条目_99999");
    assert.equal(bigSnap.partial, true);
    if (typeof globalThis.gc === "function") {
      globalThis.gc();
      const baseline = process.memoryUsage().heapUsed;
      const col2 = createStreamTranscriptCollector({ source: "codex", enabled: true });
      for (let i = 0; i < 100_000; i += 1) {
        col2.pushEvent(
          { type: "item.completed", item: { id: `u_${i}`, type: "agent_message", phase: "commentary", text: `唯一阶段_${i}` } },
          { rawType: "item.completed", isNested: false },
          {}
        );
      }
      globalThis.gc();
      const deltaMb = (process.memoryUsage().heapUsed - baseline) / (1024 * 1024);
      assert.ok(deltaMb < 4, `10万唯一事件 GC 后堆增长过大: ${deltaMb.toFixed(2)} MB`);
      col2.finish();
    }
  } finally {
    globalThis.fetch = origFetch;
    await daemon?.stop().catch(() => {});
    await hub.close();
    rmDir(devDir);
    rmDir(fakeHome);
  }
});

// 8. P1-1/2 回归：零延迟 Claude TodoWrite + result（50ms RTT 零等待不丢不重）、steer_restart 旧轮慢请求取消不阻塞/不污染新轮、turn.started 全重置、格式修复隔离
test("PR4-8 (P1-1/2): 零延迟慢网补交无重复、steer_restart 旧轮隔离、turn.started 全量重置、格式修复不覆盖业务摘录", async () => {
  const hub = await bootHub();
  const devDir = makeTempDir("ah-pr4-p1-dev-");
  const fakeHome = makeTempDir("ah-pr4-p1-home-");
  let daemon = null;

  try {
    const cwd = path.join(devDir, "claude");
    fs.mkdirSync(cwd, { recursive: true });
    const codexCwd = path.join(devDir, "codex");
    fs.mkdirSync(codexCwd, { recursive: true });
    saveWorkersJson(devDir, [
      {
        key: "claude",
        kind: "agent",
        preset: "claude",
        platform: "claude-code",
        cwd,
        command: "claude -p --output-format stream-json --verbose",
        resume_command: "claude -p --output-format stream-json --verbose --resume {session}",
        output_mode: "jsonl",
        save_transcript_excerpts: true,
        enabled: true,
      },
      {
        key: "codex",
        kind: "agent",
        preset: "codex",
        platform: "codex",
        cwd: codexCwd,
        command: "codex exec --json -",
        resume_command: "codex exec resume --json {session} -",
        repair_command: "codex-repair -",
        output_mode: "jsonl",
        save_transcript_excerpts: true,
        enabled: true,
      },
    ]);

    // 8a) Claude TodoWrite 确认后零延迟紧跟 result + 50ms RTT working 慢网（且模拟 working 实际上已在竞态边界落库一次，验证 stable_key 去重）
    const rawClient = new GatewayClient(hub.baseUrl, { token: hub.device.token });
    let workingCalls = 0;
    let workingAborted = 0;
    let terminalCalls = 0;
    const delayedClient = Object.create(rawClient);
    delayedClient.submitTranscriptExcerpts = async (taskId, opts) => {
      if (opts?.phase === "working") {
        workingCalls += 1;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            workingAborted += 1;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
        return await rawClient.submitTranscriptExcerpts(taskId, opts);
      }
      terminalCalls += 1;
      return await rawClient.submitTranscriptExcerpts(taskId, opts);
    };

    daemon = new DeviceDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      deviceId: "mac-pr4",
      hubUrl: hub.baseUrl,
      client: delayedClient,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      t3PulseIntervalMs: 0,
      runner: async () => {
        const lines = [
          { type: "system", subtype: "init", session_id: "cl_fast_1", claude_code_version: "2.1.358" },
          { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tw_fast", name: "TodoWrite", input: { todos: [{ content: "读取配置", status: "completed" }, { content: "生成报告", status: "in_progress" }] } }] } },
          { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_fast", content: "ok" }] } },
          { type: "result", subtype: "success", is_error: false, session_id: "cl_fast_1", result: "CLAUDE_FAST_DONE" },
        ].map((x) => JSON.stringify(x));
        return { code: 0, stdout: lines.join("\n"), stderr: "" };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    // 让假 runner 逐行同步回调模拟零延迟 TodoWrite -> result
    daemon.runner = async (_cmd, _in, _t, _cwd, _env, opts) => {
      const lines = [
        { type: "system", subtype: "init", session_id: "cl_fast_1", claude_code_version: "2.1.358" },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tw_fast", name: "TodoWrite", input: { todos: [{ content: "读取配置", status: "completed" }, { content: "生成报告", status: "in_progress" }] } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tw_fast", content: "ok" }] } },
        { type: "result", subtype: "success", is_error: false, session_id: "cl_fast_1", result: "CLAUDE_FAST_DONE" },
      ].map((x) => JSON.stringify(x));
      for (const l of lines) opts.onStdoutLine(l);
      return { code: 0, stdout: lines.join("\n"), stderr: "" };
    };
    await daemon.syncNow();
    const tFast = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--claude", inputText: "FAST", maxRetries: 0 }).tasks[0];
    const claimedFast = hub.rt.taskService.claimTaskById(tFast.id, { claimant: "mac-pr4--claude" });
    const startMs = Date.now();
    await daemon.executeTask(claimedFast);
    const execElapsedMs = Date.now() - startMs;
    assert.equal(hub.rt.store.getTask(tFast.id).state, "completed");
    assert.ok(execElapsedMs < 500, `正式交付不得等待 working 网络（实际 ${execElapsedMs}ms）`);
    await daemon.flushTranscriptUploads();
    assert.equal(workingCalls, 1);
    assert.equal(workingAborted, 1, "终态前必须同步取消在途 working 请求");
    assert.equal(terminalCalls, 1, "未确认里程碑应随单次终态 grant 补交");
    const fastActs = hub.rt.store.listTaskActivities({ taskId: tFast.id });
    assert.deepEqual(fastActs.map((a) => a.body), ["计划进度（1/2）：进行中「生成报告」"]);

    // 8a2) 竞态边界：working 已落库相同 msg_key，终态合并再次携带同 msg_key 时 stable_key 去重为零重复
    const tRace = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--claude", inputText: "RACE", maxRetries: 0 }).tasks[0];
    const claimedRace = hub.rt.taskService.claimTaskById(tRace.id, { claimant: "mac-pr4--claude" });
    const msPayload = { type: "todo_list", completed: 1, total: 2, active_title: "竞态验证", msg_key: "todo:race1234", seq: 0 };
    await rawClient.submitTranscriptExcerpts(tRace.id, { phase: "working", claimToken: claimedRace.claim_token, items: [msPayload] });
    const doneRace = await rawClient.complete(tRace.id, { claimToken: claimedRace.claim_token, text: "RACE_DONE" });
    const [normMs] = normalizeServerMilestoneItems([msPayload]).items;
    await rawClient.submitTranscriptExcerpts(tRace.id, {
      grantToken: doneRace.transcript_grant.token,
      items: [{ text: normMs.text, msg_key: normMs.msg_key, seq: 0 }],
    });
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tRace.id }).length, 1, "工作态与终态同 stable_key 必须去重");

    // 8b) steer_restart 旧轮慢 working 请求（即使忽略 AbortSignal 迟到返回）不污染 DB、不阻塞新轮
    let turn1WorkingStarted;
    const turn1StartedPromise = new Promise((r) => { turn1WorkingStarted = r; });
    let turn1AbortSeen = false;
    let releaseTurn1Late = null;
    let steerWorkingCount = 0;
    const steerClient = Object.create(rawClient);
    steerClient.submitTranscriptExcerpts = async (taskId, opts) => {
      if (opts?.phase === "working") {
        steerWorkingCount += 1;
        if (steerWorkingCount === 1) {
          turn1WorkingStarted();
          opts?.signal?.addEventListener("abort", () => { turn1AbortSeen = true; }, { once: true });
          // 刻意忽略 AbortSignal 挂住旧轮回调，验证新轮队列不被阻塞、旧轮回调不污染新轮
          await new Promise((r) => { releaseTurn1Late = r; });
          return { ok: true, saved_count: 1 };
        }
        return await rawClient.submitTranscriptExcerpts(taskId, opts);
      }
      return await rawClient.submitTranscriptExcerpts(taskId, opts);
    };
    daemon.client = steerClient;
    let runCall = 0;
    daemon.runner = async (_cmd, _in, _t, _cwd, _env, opts) => {
      runCall += 1;
      if (runCall === 1) {
        opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "cx_sr_1" }));
        opts.onStdoutLine(JSON.stringify({ type: "turn.started" }));
        opts.onStdoutLine(JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [{ text: "OLD_TURN_MILESTONE", completed: false }] } }));
        opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "o1", type: "agent_message", phase: "commentary", text: "OLD_TURN_COMMENTARY" } }));
        await new Promise((resolve) => {
          if (opts.signal.aborted) return resolve();
          opts.signal.addEventListener("abort", resolve, { once: true });
        });
        return { code: 1, stdout: "", stderr: "aborted" };
      }
      opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "cx_sr_1" }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.started" }));
      opts.onStdoutLine(JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [{ text: "NEW_TURN_MILESTONE", completed: false }] } }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "n1", type: "agent_message", phase: "commentary", text: "NEW_TURN_COMMENTARY" } }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "nf", type: "agent_message", phase: "final_answer", text: "NEW_FINAL" } }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
      return { code: 0, stdout: "", stderr: "" };
    };
    const tSteer = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--codex", inputText: "STEER_ISO", maxRetries: 0 }).tasks[0];
    const execSteerPromise = daemon.executeTask(hub.rt.taskService.claimTaskById(tSteer.id, { claimant: "mac-pr4--codex" }));
    await turn1StartedPromise;
    const hook = daemon._taskControlHooks.get(tSteer.id);
    assert.ok(hook);
    hook.deliverSteers([{ steer_id: "sr_1", text: "改为只处理新轮" }]);
    await execSteerPromise;
    assert.equal(turn1AbortSeen, true, "steer_restart 必须立即 abort 旧轮 working 请求");
    assert.equal(hub.rt.store.getTask(tSteer.id).state, "completed");
    releaseTurn1Late?.();
    await daemon.flushTranscriptUploads();
    const steerActs = hub.rt.store.listTaskActivities({ taskId: tSteer.id }).map((a) => a.body);
    assert.ok(steerActs.some((b) => b.includes("NEW_TURN_MILESTONE")));
    assert.ok(steerActs.includes("NEW_TURN_COMMENTARY"));
    assert.ok(steerActs.every((b) => !b.includes("OLD_TURN_")));

    // 8c) turn.started 同步重置全部轮次计数、签名、去重与里程碑限额
    const emittedTurns = [];
    const colTurn = createStreamTranscriptCollector({
      source: "codex",
      enabled: true,
      onMilestones: (b) => emittedTurns.push(...b),
    });
    const pushCodex = (ev) => colTurn.pushEvent(ev, { rawType: ev.type, isNested: false }, {});
    pushCodex({ type: "turn.started" });
    pushCodex({ type: "item.completed", item: { id: "cmd_1", type: "command_execution" } });
    pushCodex({ type: "item.completed", item: { id: "c_1", type: "agent_message", phase: "commentary", text: "轮一进展" } });
    pushCodex({ type: "item.updated", item: { type: "todo_list", items: [{ text: "步骤一", completed: false }] } });
    assert.equal(colTurn.getSafeCounts().tool_calls, 1);
    assert.equal(colTurn.getSafeCounts().commentary_count, 1);
    assert.equal(emittedTurns.length, 1);
    pushCodex({ type: "turn.started" });
    assert.equal(colTurn.getSafeCounts(), null, "turn.started 必须清空旧轮计数");
    // 同 ID、同签名 todo 与同文案 commentary 在新轮必须重新计入与发射
    pushCodex({ type: "item.completed", item: { id: "cmd_1", type: "command_execution" } });
    pushCodex({ type: "item.updated", item: { type: "todo_list", items: [{ text: "步骤一", completed: false }] } });
    pushCodex({ type: "item.completed", item: { id: "c_1", type: "agent_message", phase: "commentary", text: "轮一进展" } });
    assert.equal(colTurn.getSafeCounts().tool_calls, 1);
    assert.equal(colTurn.getSafeCounts().commentary_count, 1);
    assert.equal(emittedTurns.length, 2, "turn.started 重置签名和去重后新轮同 todo 应可再发射");
    const turnSnap = colTurn.finish();
    assert.deepEqual(turnSnap.items.map((x) => x.text), ["轮一进展"]);

    // 8d) 格式修复过程不得覆盖业务轮摘录/计数或产生新业务里程碑
    daemon.client = rawClient;
    let repairCall = 0;
    daemon.runner = async (cmd, _in, _t, _cwd, _env, opts) => {
      repairCall += 1;
      if (!String(cmd).includes("codex-repair")) {
        opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "cx_rep_1" }));
        opts.onStdoutLine(JSON.stringify({ type: "turn.started" }));
        opts.onStdoutLine(JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [{ text: "业务步骤", completed: false }] } }));
        opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "b1", type: "agent_message", phase: "commentary", text: "业务阶段进展" } }));
        opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "bf", type: "agent_message", phase: "final_answer", text: "not json yet" } }));
        opts.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
        return { code: 0, stdout: "", stderr: "" };
      }
      // 模拟修复过程意外吐出 todo_list 与 commentary
      opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "cx_rep_2" }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.started" }));
      opts.onStdoutLine(JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [{ text: "REPAIR_FAKE_TODO", completed: true }] } }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "agent_message", phase: "commentary", text: "REPAIR_FAKE_COMMENTARY" } }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "rf", type: "agent_message", phase: "final_answer", text: '{"summary":"ok"}' } }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
      return { code: 0, stdout: "", stderr: "" };
    };
    const tRep = hub.rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "mac-pr4--codex",
      inputText: "REPAIR_ISO",
      maxRetries: 0,
      params: { receipt_schema: { type: "object", additionalProperties: false, required: ["summary"], properties: { summary: { type: "string" } } } },
    }).tasks[0];
    await daemon.executeTask(hub.rt.taskService.claimTaskById(tRep.id, { claimant: "mac-pr4--codex" }));
    await daemon.flushTranscriptUploads();
    assert.equal(repairCall, 2);
    assert.equal(hub.rt.store.getTask(tRep.id).state, "completed");
    const repActs = hub.rt.store.listTaskActivities({ taskId: tRep.id }).map((a) => a.body);
    assert.ok(repActs.includes("业务阶段进展"));
    assert.ok(repActs.some((b) => b.includes("业务步骤")));
    assert.ok(repActs.every((b) => !b.includes("REPAIR_FAKE_")));
  } finally {
    await daemon?.stop().catch(() => {});
    await hub.close();
    rmDir(devDir);
    rmDir(fakeHome);
  }
});

// 9. P1-3/4/5 回归：corrupt/fatal 后 pushLine 锁存 error 且 DB 清污染 counts、max_chars=240 不腰斩 [REDACTED]、<think>+长终稿排重
test("PR4-9 (P1-3/4/5): 严格流污染/致命锁存 error 与清 counts、240 截断不断 [REDACTED]、<think>+长终稿排重", async () => {
  // P1-3a: 直接校验 pushLine 返回值与 counts 清零
  for (const mode of ["corrupt", "fatal"]) {
    const col = createStreamTranscriptCollector({ source: "claude", enabled: true });
    const st = createEventStreamState({
      outputMode: "jsonl",
      workerPlatform: "claude-code",
      retainDetails: false,
      onParsedEvent: (ev, classified, meta) => col.pushEvent(ev, classified, meta),
      onStreamTaint: (r) => col.markTainted(r),
    });
    st.pushLine(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_latch" }));
    st.pushLine(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }));
    assert.equal(col.getSafeCounts().tool_calls, 1);
    if (mode === "corrupt") {
      st.pushLine('{"broken": ');
      assert.equal(col.getSafeCounts(), null, "corrupt JSONL 后必须清空污染计数");
    } else {
      st.pushLine(JSON.stringify({ type: "result", subtype: "error_during_execution", errors: ["boom"] }));
    }
    const afterSuccess = st.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }));
    assert.equal(afterSuccess.progress.stage, "error", `${mode}: pushLine 不得返回 completed`);
    assert.equal(afterSuccess.progress.detail, "error", `${mode}: pushLine 不得返回 done`);
    assert.equal(afterSuccess.isError, true);
    assert.equal(st.snapshot().hasFinalResult, false);
    assert.equal(st.snapshot().isError, true);
  }

  // P1-3b: 端到端 corrupt JSONL + 成功帧 -> DB 失败态 stage=error、detail=error、counts 被清除
  const hub = await bootHub();
  const devDir = makeTempDir("ah-pr4-p13-dev-");
  const fakeHome = makeTempDir("ah-pr4-p13-home-");
  const origFetch = globalThis.fetch;
  let daemon = null;
  try {
    const cwd = path.join(devDir, "claude");
    const codexCwd = path.join(devDir, "codex");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(codexCwd, { recursive: true });
    saveWorkersJson(devDir, [
      { key: "claude", kind: "agent", preset: "claude", platform: "claude-code", cwd, command: "claude -p --output-format stream-json --verbose", output_mode: "jsonl", save_transcript_excerpts: true, enabled: true },
      { key: "codex", kind: "agent", preset: "codex", platform: "codex", cwd: codexCwd, command: "codex exec --json -", output_mode: "jsonl", save_transcript_excerpts: true, enabled: true },
    ]);
    const client = new GatewayClient(hub.baseUrl, { token: hub.device.token });
    daemon = new DeviceDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      deviceId: "mac-pr4",
      hubUrl: hub.baseUrl,
      client,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      t3PulseIntervalMs: 0,
      heartbeatIntervalMs: 25,
      runner: async (_cmd, _in, _t, _cwd, _env, opts) => {
        opts.onStdoutLine(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_e2e_c" }));
        opts.onStdoutLine(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tool_1", name: "Read", input: {} }] } }));
        await new Promise((r) => setTimeout(r, 60));
        opts.onStdoutLine('{"corrupt_frame":');
        opts.onStdoutLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FAKE_OK" }));
        return { code: 0, stdout: "", stderr: "" };
      },
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    });
    await daemon.syncNow();
    const tCorrupt = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--claude", inputText: "CORRUPT", maxRetries: 0 }).tasks[0];
    await daemon.executeTask(hub.rt.taskService.claimTaskById(tCorrupt.id, { claimant: "mac-pr4--claude" }));
    const savedCorrupt = hub.rt.store.getTask(tCorrupt.id);
    assert.equal(savedCorrupt.state, "failed");
    assert.equal(savedCorrupt.progress.stage, "error");
    assert.equal(savedCorrupt.progress.detail, "error");
    assert.equal(savedCorrupt.progress.counts, undefined, "污染失败后 DB 不得保留旧 counts");

    // P1-4: 旧 Hub grant.max_chars=240 不得把 [REDACTED] 截断成 [REDA
    const wire240 = [];
    const wireFetch240 = async (url, init) => {
      if (String(url).includes("/transcript-excerpts")) wire240.push(String(init?.body || ""));
      return origFetch(url, init);
    };
    const oldHubBase = new GatewayClient(hub.baseUrl, { token: hub.device.token, fetchFn: wireFetch240 });
    const oldHubClient = Object.create(oldHubBase);
    oldHubClient.complete = async (id, opts) => {
      const res = await oldHubBase.complete(id, opts);
      return {
        ...res,
        transcript_grant: res.transcript_grant
          ? { ...res.transcript_grant, max_chars: 240 }
          : null,
      };
    };
    daemon.client = oldHubClient;
    const redactedNear240 = `${"项".repeat(232)} sk-1234567890abcdefghijklmnop end`;
    daemon.runner = async (_cmd, _in, _t, _cwd, _env, opts) => {
      opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "cx_240" }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.started" }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "c240", type: "agent_message", phase: "commentary", text: redactedNear240 } }));
      opts.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "f240", type: "agent_message", phase: "final_answer", text: "OK_240" } }));
      opts.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
      return { code: 0, stdout: "", stderr: "" };
    };
    const t240 = hub.rt.taskService.dispatchTasks({ fromNode: "owner", to: "mac-pr4--codex", inputText: "CHECK_240", maxRetries: 0 }).tasks[0];
    await daemon.executeTask(hub.rt.taskService.claimTaskById(t240.id, { claimant: "mac-pr4--codex" }));
    await daemon.flushTranscriptUploads();
    assert.equal(wire240.length, 1);
    const parsed240 = JSON.parse(wire240[0]);
    assert.equal(parsed240.items.length, 1);
    assert.ok(parsed240.items[0].text.length <= 240);
    assert.equal(parsed240.items[0].text.includes("[REDA"), false, "240 截断不得腰斩 [REDACTED]");
    assert.equal(parsed240.items[0].text.includes("sk-1234567890"), false);
    assert.ok(parsed240.items[0].text.endsWith("…"));
  } finally {
    globalThis.fetch = origFetch;
    await daemon?.stop().catch(() => {});
    await hub.close();
    rmDir(devDir);
    rmDir(fakeHome);
  }

  // P1-5: commentary='<think>internal</think>' + 长正式回执(>500) 与 final_answer 同正文，前后到达均不得泄露前 500 字
  const longFinal = `${"这是正式交付正文内容".repeat(60)}末尾校验`;
  assert.ok(longFinal.length > 500);
  const colLong = createStreamTranscriptCollector({ source: "codex", enabled: true });
  colLong.pushEvent(
    { type: "item.completed", item: { id: "c_long_before", type: "agent_message", phase: "commentary", text: `<think>internal</think>${longFinal}` } },
    { rawType: "item.completed", isNested: false },
    {}
  );
  colLong.pushEvent(
    { type: "item.completed", item: { id: "f_long", type: "agent_message", phase: "final_answer", text: longFinal } },
    { rawType: "item.completed", isNested: false },
    {}
  );
  colLong.pushEvent(
    { type: "item.completed", item: { id: "c_long_after", type: "agent_message", phase: "commentary", text: `<think>internal</think>${longFinal}` } },
    { rawType: "item.completed", isNested: false },
    {}
  );
  colLong.pushEvent(
    { type: "item.completed", item: { id: "c_safe", type: "agent_message", phase: "commentary", text: "正常阶段说明" } },
    { rawType: "item.completed", isNested: false },
    {}
  );
  const longSnap = colLong.finish({ finalReplyTexts: [longFinal] });
  assert.deepEqual(longSnap.items.map((x) => x.text), ["正常阶段说明"], "长正式回执带思考标签前缀不得泄露前 500 字");

  // 合法旧版 Claude stale 判定仍保留
  const staleState = createEventStreamState({
    outputMode: "jsonl",
    workerPlatform: "claude-code",
    expectedSessionId: "sess_old_1",
    retainDetails: false,
  });
  staleState.pushLine(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session id: sess_old_1" }] } }));
  staleState.pushLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session id: sess_old_1"] }));
  assert.equal(staleState.finalize().legacyClaudeStaleSession, true);
  // 若致命错误后再追加成功帧，则不再判为干净 stale_session
  staleState.pushLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "SPOOF" }));
  assert.equal(Boolean(staleState.finalize().legacyClaudeStaleSession), false);
});
