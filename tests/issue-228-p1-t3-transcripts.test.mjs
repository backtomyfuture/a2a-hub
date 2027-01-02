import { pairTestDevice } from "./join-fixture.mjs";
// Issue #228 PR 2 (P1) 单元测试、集成测试与对抗回归测试：
// 覆盖真实 T3 MCP local 格式、严格 runId 归属、微脉搏防串轮、短期单次授权（HTTP + 同进程）、
// 近 2 MiB 回执、零编排副作用、delivery_hint 仅被当前 claim 真实自报消除、
// 本机 Worker 默认关开关、Web 按需全分页/混合时间排序/晚到精准失效/防竞态。

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { enrichWorkerSyncEntry } from "../src/core/cli-catalog.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { parseT3ThreadShowOutput } from "../src/core/receipt.mjs";
import { T3McpTransport } from "../src/core/t3-mcp-transport.mjs";
import {
  T3_TRANSCRIPT_DEDUPE_PREFIX,
  T3_TRANSCRIPT_MAX_CHARS,
  T3_TRANSCRIPT_MAX_ITEMS,
  extractT3TranscriptExcerpts,
  normalizeServerTranscriptItems,
  sanitizeTranscriptText,
} from "../src/core/t3-transcript.mjs";
import { presentTaskActivity } from "../src/core/task-present.mjs";
import { handleLocalNodeRoutes } from "../src/server/routes/local-node.mjs";
import { classifySseRefresh } from "../src/web/live-sync.js";
import { buildThreadViewModel, parseMixedTimestampMs } from "../src/web/thread-view-model.js";
import { api } from "../src/web/api.js";
import { store } from "../src/web/state.js";
import {
  invalidateTaskActivitiesCache,
  renderActivityItem,
  renderThreadsView,
  resetThreadsViewState,
} from "../src/web/views/threads.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeTempDir(prefix = "ah-p1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function saveWorkersJson(dir, workers) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "workers.json"), JSON.stringify(workers, null, 2), { mode: 0o600 });
}

async function bootHub({ ownerToken = "ah_owner_p1_test" } = {}) {
  const hubDir = makeTempDir("ah-p1-hub-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });
  const baseUrl = rt.url;
  const owner = new GatewayClient(baseUrl, { token: ownerToken });
  const deviceRec = await pairTestDevice(owner, { name: "mac-p1", id: "mac-p1" });
  const otherDeviceRec = await pairTestDevice(owner, { name: "mac-other", id: "mac-other" });
  const leaderRec = await owner.post("/api/v1/agents", { id: "leader-p1", name: "Leader P1", role: "leader", platform: "generic-http" });
  const workerRec = await owner.post("/api/v1/agents", { id: "worker-p1", name: "Worker P1", role: "worker", platform: "generic-http" });
  return {
    rt,
    hubDir,
    baseUrl,
    owner,
    ownerToken,
    device: { id: "mac-p1", token: deviceRec.token },
    otherDevice: { id: "mac-other", token: otherDeviceRec.token },
    leader: { id: "leader-p1", token: leaderRec.token },
    workerAgent: { id: "worker-p1", token: workerRec.token },
    deviceClient: new GatewayClient(baseUrl, { token: deviceRec.token }),
    otherDeviceClient: new GatewayClient(baseUrl, { token: otherDeviceRec.token }),
    leaderClient: new GatewayClient(baseUrl, { token: leaderRec.token }),
    workerClient: new GatewayClient(baseUrl, { token: workerRec.token }),
    anonClient: new GatewayClient(baseUrl, { token: "" }),
    async close() {
      await rt.stop().catch(() => {});
      fs.rmSync(hubDir, { recursive: true, force: true });
    },
  };
}

function makeRealT3Item(overrides = {}) {
  return {
    position: 1,
    visibility: "local",
    sourceThreadId: "thr_real_1",
    itemId: "item_1",
    runId: "run_1",
    messageId: "msg_1",
    createdBy: "assistant",
    creationSource: "provider",
    type: "assistant_message",
    status: "completed",
    text: "阶段一已完成：已定位关键文件。",
    textTruncated: false,
    updatedAt: "2026-12-20T10:00:01.000Z",
    ...overrides,
  };
}

function makeMiniEl() {
  const listeners = new Map();
  let html = "";
  return {
    innerHTML: "",
    textContent: "",
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    style: {},
    value: "",
    checked: false,
    scrollTop: 0,
    setHTML(v) { html = v; this.innerHTML = v; },
    getHTML() { return html; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getAttribute() { return null; },
    setAttribute() {},
    focus() {},
  };
}

test("P1-1 真实 T3 MCP local/public 格式、严格排除矩阵、乱序/缺字段保守处理与脱敏截断", () => {
  const threadId = "thr_real_1";
  const nowMs = Date.parse("2026-12-20T10:05:00.000Z");

  // 实机 T3 MCP：visibility=local + creationSource=provider + sourceThreadId=本线程（阶段 + 最终 => 1）
  const localRead = {
    thread: { threadId },
    items: [
      makeRealT3Item({ position: 1, itemId: "i1", messageId: "m1", text: "正在扫描仓库结构。" }),
      makeRealT3Item({ position: 2, itemId: "i2", messageId: "m2", text: "最终答复：全部完成。", updatedAt: "2026-12-20T10:00:05.000Z" }),
    ],
  };
  const localRes = extractT3TranscriptExcerpts(localRead, {
    allowedRunIds: ["run_1"],
    threadId,
    finalReplyTexts: ["最终答复：全部完成。"],
    isCompleted: true,
    nowMs,
  });
  assert.equal(localRes.items.length, 1);
  assert.equal(localRes.items[0].text, "正在扫描仓库结构。");
  assert.equal(localRes.items[0].has_source_time, true);
  assert.equal(localRes.items[0].source_time, "2026-12-20T10:00:01.000Z");
  assert.equal(localRes.partial, false);

  // visibility=public 同样返回 1 条
  const pubRes = extractT3TranscriptExcerpts(
    {
      thread: { threadId },
      items: localRead.items.map((it) => ({ ...it, visibility: "public" })),
    },
    { allowedRunIds: ["run_1"], threadId, finalReplyTexts: ["最终答复：全部完成。"], isCompleted: true, nowMs }
  );
  assert.equal(pubRes.items.length, 1);
  assert.equal(pubRes.items[0].text, "正在扫描仓库结构。");

  // 严格拒绝继承、隐藏、跨线程、非 provider、未完成、截断、缺失 runId/messageId/status、工具载荷、思考块、噪声与纯密钥
  const badItems = [
    makeRealT3Item({ position: 10, itemId: "b1", messageId: "mb1", visibility: "hidden", text: "隐藏内容" }),
    makeRealT3Item({ position: 11, itemId: "b2", messageId: "mb2", visibility: "private", text: "私有内容" }),
    makeRealT3Item({ position: 12, itemId: "b3", messageId: "mb3", visibility: "internal", text: "内部内容" }),
    makeRealT3Item({ position: 13, itemId: "b4", messageId: "mb4", visibility: "", text: "缺可见性" }),
    makeRealT3Item({ position: 14, itemId: "b5", messageId: "mb5", sourceThreadId: "thr_other", text: "跨线程继承" }),
    makeRealT3Item({ position: 15, itemId: "b6", messageId: "mb6", sourceThreadId: "", text: "local 缺 sourceThreadId" }),
    makeRealT3Item({ position: 16, itemId: "b7", messageId: "mb7", creationSource: "inherited", text: "继承来源" }),
    makeRealT3Item({ position: 17, itemId: "b8", messageId: "mb8", creationSource: "", text: "local 缺 creationSource" }),
    makeRealT3Item({ position: 18, itemId: "b9", messageId: "mb9", itemId: "", messageId: "", id: "", text: "local 缺消息 ID" }),
    makeRealT3Item({ position: 19, itemId: "b10", messageId: "mb10", inherited: true, text: "显式 inherited" }),
    makeRealT3Item({ position: 20, itemId: "b11", messageId: "mb11", hidden: true, text: "显式 hidden" }),
    makeRealT3Item({ position: 21, itemId: "b12", messageId: "mb12", internal: true, text: "显式 internal" }),
    makeRealT3Item({ position: 22, itemId: "b13", messageId: "mb13", textTruncated: true, text: "被截断片段" }),
    makeRealT3Item({ position: 23, itemId: "b14", messageId: "mb14", status: "in_progress", text: "未完成" }),
    makeRealT3Item({ position: 24, itemId: "b15", messageId: "mb15", status: "", text: "缺 status" }),
    makeRealT3Item({ position: 25, itemId: "b16", messageId: "mb16", runId: "", text: "缺 runId" }),
    makeRealT3Item({ position: 26, itemId: "b17", messageId: "mb17", runId: "run_old", text: "旧轮回复" }),
    makeRealT3Item({ position: 27, itemId: "b18", messageId: "mb18", createdBy: "user", text: "用户消息伪造" }),
    makeRealT3Item({ position: 28, itemId: "b19", messageId: "mb19", createdBy: "tool", text: "工具伪造" }),
    makeRealT3Item({ position: 29, itemId: "b20", messageId: "mb20", type: "reasoning", text: "隐藏思考" }),
    makeRealT3Item({ position: 30, itemId: "b21", messageId: "mb21", text: [{ type: "thinking", text: "secret" }] }),
    makeRealT3Item({ position: 31, itemId: "b22", messageId: "mb22", text: "<think>未闭合思考片段" }),
    makeRealT3Item({ position: 32, itemId: "b23", messageId: "mb23", text: '{"tool_call":"bash","arguments":{}}' }),
    makeRealT3Item({ position: 33, itemId: "b24", messageId: "mb24", text: "ok" }),
    makeRealT3Item({ position: 34, itemId: "b25", messageId: "mb25", text: "Bearer sk-1234567890abcdefghij" }),
  ];
  const badRes = extractT3TranscriptExcerpts({ thread: { threadId }, items: badItems }, { allowedRunIds: ["run_1"], threadId, nowMs });
  assert.equal(badRes.items.length, 0);
  assert.equal(badRes.partial, true, "存在 textTruncated 应标 partial=true");
  assert.equal(badRes.skippedReasons.non_public, 5);
  assert.equal(badRes.skippedReasons.missing_visibility, 1);
  assert.equal(badRes.skippedReasons.other_thread, 1);
  assert.equal(badRes.skippedReasons.missing_source_thread, 1);
  assert.equal(badRes.skippedReasons.missing_msg_id, 1);
  assert.equal(badRes.skippedReasons.missing_status, 1);
  assert.equal(badRes.skippedReasons.missing_run_id, 1);
  assert.equal(badRes.skippedReasons.other_run, 1);
  assert.equal(badRes.skippedReasons.truncated, 1);

  // 乱序但 position 唯一：按 position 排序后排除最终答复；并验证 URL 编码 runId 匹配
  const unordered = extractT3TranscriptExcerpts(
    {
      thread: { threadId },
      items: [
        makeRealT3Item({ position: 5, itemId: "u2", messageId: "mu2", runId: "run%2F1", text: "第二轮最终答复" }),
        makeRealT3Item({ position: 2, itemId: "u1", messageId: "mu1", runId: "run/1", text: "第一阶段：准备补丁" }),
      ],
    },
    { allowedRunIds: ["run/1"], threadId, finalReplyTexts: ["第二轮最终答复"], isCompleted: true, nowMs }
  );
  assert.equal(unordered.items.length, 1);
  assert.equal(unordered.items[0].text, "第一阶段：准备补丁");

  // 多轮（续接/纠偏/委派）：每轮最终答复都必须被排除
  const multiRun = extractT3TranscriptExcerpts(
    {
      thread: { threadId },
      items: [
        makeRealT3Item({ position: 1, itemId: "r1a", messageId: "mr1a", runId: "run_a", text: "A 轮阶段进度" }),
        makeRealT3Item({ position: 2, itemId: "r1b", messageId: "mr1b", runId: "run_a", text: "A 轮结束" }),
        makeRealT3Item({ position: 3, itemId: "r2a", messageId: "mr2a", runId: "run_b", text: "B 轮阶段进度" }),
        makeRealT3Item({ position: 4, itemId: "r2b", messageId: "mr2b", runId: "run_b", text: "B 轮最终回答" }),
      ],
    },
    { allowedRunIds: ["run_a", "run_b"], threadId, finalReplyTexts: ["B 轮最终回答"], isCompleted: true, nowMs }
  );
  assert.deepEqual(multiRun.items.map((x) => x.text), ["A 轮阶段进度", "B 轮阶段进度"]);

  // 重复/缺失 position 且无匹配最终答复 -> ambiguousOrder 保守丢弃并标 partial
  const ambiguous = extractT3TranscriptExcerpts(
    {
      thread: { threadId },
      items: [
        makeRealT3Item({ position: 1, itemId: "a1", messageId: "ma1", text: "可能是阶段也可能是最终" }),
        makeRealT3Item({ position: 1, itemId: "a2", messageId: "ma2", text: "另一条重复位置消息" }),
      ],
    },
    { allowedRunIds: ["run_1"], threadId, finalReplyTexts: [], isCompleted: true, nowMs }
  );
  assert.equal(ambiguous.items.length, 0);
  assert.equal(ambiguous.partial, true);
  assert.equal(ambiguous.skippedReasons.ambiguous_order, 2);

  // 缺 allowedRunIds 一律弃用，绝不凭 threadId 猜测
  const noRun = extractT3TranscriptExcerpts(localRead, { allowedRunIds: [], threadId, nowMs });
  assert.equal(noRun.items.length, 0);
  assert.equal(noRun.skippedReasons.missing_run_ids, 1);

  // 脱敏先于截断，绝不腰斩 [REDACTED]
  const longWithSecret = `${"甲".repeat(235)} Bearer sk-secretvalue123456789 后续正文`;
  const redacted = sanitizeTranscriptText(longWithSecret, T3_TRANSCRIPT_MAX_CHARS);
  assert.ok(redacted.length <= T3_TRANSCRIPT_MAX_CHARS);
  assert.ok(!redacted.includes("sk-secretvalue"));
  assert.ok(!/\[REDACT(?!ED\])/.test(redacted), `不得截碎 [REDACTED]: ${redacted}`);

  // CLI 极简 messages[]（仅 role/runId/text，无时间戳）
  const cliRes = extractT3TranscriptExcerpts(
    {
      messages: [
        { role: "user", runId: "run_cli", text: "用户任务" },
        { role: "assistant", runId: "run_old", text: "旧轮助手" },
        { role: "assistant", runId: "run_cli", text: "CLI 阶段输出 <thinking>内部推理</thinking> 已完成检查" },
        { role: "assistant", runId: "run_cli", text: "CLI 最终答案" },
      ],
    },
    { allowedRunIds: ["run_cli"], finalReplyTexts: ["CLI 最终答案"], isCompleted: true, nowMs }
  );
  assert.equal(cliRes.items.length, 1);
  assert.equal(cliRes.items[0].text, "CLI 阶段输出 已完成检查");
  assert.equal(cliRes.items[0].has_source_time, false);
  assert.equal(cliRes.items[0].source_time, undefined);

  // parseT3ThreadShowOutput 在 strictRunId 下绝不泄露旧轮或无 runId 摘要
  const showOut = JSON.stringify({
    thread: { threadId: "thr_c", latestRunId: "run_old", status: "running", itemCount: 5, runCount: 2 },
    messages: [{ role: "assistant", runId: "run_old", text: "旧轮泄漏摘要" }],
  });
  const strictEmpty = parseT3ThreadShowOutput(showOut, { strictRunId: true, confirmedRunIds: [] });
  assert.equal(strictEmpty.snippet, "");
  assert.equal(strictEmpty.lastAssistantRunId, "");
  const strictMismatch = parseT3ThreadShowOutput(showOut, { strictRunId: true, confirmedRunIds: ["run_new"] });
  assert.equal(strictMismatch.snippet, "");
});

test("P1-2 DeviceDaemon: 默认关零增读、MCP 复用零增读、CLI 独立<=1次且不阻塞回执、微脉搏防串轮", async () => {
  const hub = await bootHub();
  const devDir = makeTempDir("ah-p1-dev-");
  const prevPoll = [];
  const inspectCalls = [];
  let runnerMode = "off_cli";
  let slowRelease = null;

  const t3Worker = {
    key: "t3",
    platform: "t3",
    command: "t3",
    save_transcript_excerpts: false,
  };
  saveWorkersJson(devDir, [t3Worker]);

  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: hub.device.id,
    hubUrl: hub.baseUrl,
    token: hub.device.token,
    heartbeatIntervalMs: 30,
    t3PulseIntervalMs: 30,
    logger: { info() {}, warn() {}, error() {} },
    inspectT3ThreadFn: async (_w, threadId, opts = {}) => {
      inspectCalls.push({ threadId, messages: opts.messages, includeRaw: opts.includeRaw, strictRunId: opts.strictRunId });
      if (opts.includeRaw) {
        if (runnerMode === "cli_slow_upload") {
          await new Promise((resolve) => {
            slowRelease = resolve;
            opts.signal?.addEventListener("abort", resolve, { once: true });
          });
          return null;
        }
        if (runnerMode === "cli_fail_upload") {
          throw new Error("cli_show_boom");
        }
        return {
          threadId,
          status: "completed",
          link: `http://127.0.0.1:3773/threads/${threadId}`,
          _raw: {
            messages: [
              { role: "assistant", runId: "run_cli_on", text: "CLI 阶段一：完成分析" },
              { role: "assistant", runId: "run_cli_on", text: "CLI 最终答案" },
            ],
          },
        };
      }
      // 模拟旧轮在未确认 runId 时返回带旧 runId 的摘要
      return {
        threadId,
        status: "running",
        link: `http://127.0.0.1:3773/threads/${threadId}`,
        itemCount: 3,
        runCount: 2,
        lastAssistantRunId: "run_old_prev",
        snippet: "上一轮遗留摘要",
      };
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, _env, hooks = {}) => {
      if (runnerMode === "resume_neutral") {
        await sleep(90);
        return { code: 0, stdout: JSON.stringify({ threadId: "thr_res", status: "completed", reply: "结束" }), stderr: "" };
      }
      const rid = runnerMode === "off_cli" ? "run_cli_off" : "run_cli_on";
      hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: "thr_cli_1", runId: rid }));
      await sleep(40);
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_cli_1", runId: rid, status: "completed", reply: "CLI 最终答案" }), stderr: "" };
    },
  });

  try {
    const origHb = daemon.client.heartbeat.bind(daemon.client);
    daemon.client.heartbeat = async (id, payload = {}) => {
      if (payload?.progress?.t3_pulse) prevPoll.push(payload.progress.t3_pulse);
      return origHb(id, payload);
    };
    await daemon.syncNow();

    // A) 续接线程未确认 runId -> 微脉搏保持中性，绝不展示旧轮摘要
    daemon.sessionStore.save("ctx_neutral", "t3", { sessionId: "thr_res", taskId: "prev" });
    runnerMode = "resume_neutral";
    const tNeutral = (await hub.owner.dispatchTask({ to: "mac-p1--t3", context_id: "ctx_neutral", input_text: "hi" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.ok(prevPoll.every((p) => !p.summary), "未确认 runId 时绝不能显示上一轮摘要");
    assert.ok(!hub.rt.store.getTask(tNeutral.id).progress?.t3_pulse?.summary);

    // B) 默认关（save_transcript_excerpts=false）-> 零额外 CLI 过程读、零摘录上传
    inspectCalls.length = 0;
    runnerMode = "off_cli";
    const tOff = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "off" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(inspectCalls.filter((c) => c.includeRaw).length, 0);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tOff.id }).length, 0);

    // C) 开启 CLI 过程摘录 -> 独立最多 1 次 messages=30 只读查询，落库为 runtime_transcript 且不含最终答案
    t3Worker.save_transcript_excerpts = true;
    saveWorkersJson(devDir, [t3Worker]);
    await daemon.syncNow();
    inspectCalls.length = 0;
    runnerMode = "on_cli";
    const tOn = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "on" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    const rawCalls = inspectCalls.filter((c) => c.includeRaw);
    assert.equal(rawCalls.length, 1);
    assert.equal(rawCalls[0].messages, 30);
    const actsOn = hub.rt.store.listTaskActivities({ taskId: tOn.id });
    assert.equal(actsOn.length, 1);
    assert.equal(actsOn[0].body, "CLI 阶段一：完成分析");
    const presented = presentTaskActivity(actsOn[0]);
    assert.equal(presented.source_type, "runtime_transcript");
    assert.equal(presented.transcript_meta.time_source, "captured");
    assert.deepEqual(presented.evidence, []);

    // D) CLI 摘录读取慢/挂起或异常：正式回执立即 completed，stop() 干净中止
    inspectCalls.length = 0;
    runnerMode = "cli_fail_upload";
    const tFailRead = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "fail read" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(hub.rt.store.getTask(tFailRead.id).state, "completed");

    runnerMode = "cli_slow_upload";
    const tSlow = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "slow read" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(hub.rt.store.getTask(tSlow.id).state, "completed", "慢摘录读取绝不阻塞正式回执");
    await daemon.stop();
    if (slowRelease) slowRelease();

    // E) T3McpTransport：正常完成复用唯一一次 t3_thread_read(view=messages, limit=100)，零额外读取且 _transcriptRead 不入 stdout
    const mcpCalls = [];
    const transport = new T3McpTransport({
      client: {
        async callTool(name, args) {
          mcpCalls.push({ name, args });
          if (name === "t3_project_list") return { projects: [{ id: "p1", workspaceRoot: "/tmp/ws" }] };
          if (name === "t3_thread_launch") return { threadId: "thr_mcp_1", runId: "run_mcp_1" };
          if (name === "t3_thread_wait") return { status: "completed", resultRun: { runId: "run_mcp_1" } };
          if (name === "t3_thread_read") {
            return {
              thread: { threadId: "thr_mcp_1", status: "completed", link: "http://127.0.0.1:3773/thr_mcp_1", model: "m1" },
              items: [
                makeRealT3Item({ sourceThreadId: "thr_mcp_1", runId: "run_mcp_1", position: 1, itemId: "m1", messageId: "m1", text: "MCP 阶段回复" }),
                makeRealT3Item({ sourceThreadId: "thr_mcp_1", runId: "run_mcp_1", position: 2, itemId: "m2", messageId: "m2", text: "MCP 最终答复" }),
              ],
            };
          }
          return {};
        },
      },
      fsImpl: { realpathSync: (p) => p },
    });
    const mcpExec = await transport.executeTask({ promptText: "hi", workspaceDir: "/tmp/ws" });
    assert.equal(mcpCalls.filter((c) => c.name === "t3_thread_read").length, 1);
    assert.equal(mcpCalls.find((c) => c.name === "t3_thread_read").args.view, "messages");
    assert.equal(mcpCalls.find((c) => c.name === "t3_thread_read").args.limit, 100);
    assert.ok(!mcpExec.stdout.includes("_transcriptRead"));
    assert.ok(mcpExec._transcriptRead?.readRes);
    const pulseCheck = await transport.readPulse("thr_mcp_1", { strictRunId: true, confirmedRunIds: ["run_mcp_1"] });
    assert.equal(pulseCheck.lastAssistantRunId, "run_mcp_1");
    assert.equal(pulseCheck.snippet, "MCP 最终答复");
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
    await hub.close();
  }
});

test("P1-3 短期单次授权（HTTP + 同进程）、近 2 MiB 回执、权限/过期/重放/冲突、零副作用与旧端兼容", async () => {
  const hub = await bootHub();
  try {
    // 同步两个设备侧 Worker：默认关不签发授权，显式开启才签发
    await hub.deviceClient.syncDevice(hub.device.id, [
      { key: "t3", name: "T3", preset: "t3", platform: "t3", steer_mode: "none", metadata: { save_transcript_excerpts: true } },
      { key: "t3-off", name: "T3 Off", preset: "t3", platform: "t3", steer_mode: "none", metadata: { save_transcript_excerpts: false } },
    ]);

    const tOffGrant = (await hub.owner.dispatchTask({ to: "mac-p1--t3-off", input_text: "off grant" })).tasks[0];
    const cOffGrant = await hub.deviceClient.claimTask(tOffGrant.id);
    const doneOffGrant = await hub.deviceClient.complete(tOffGrant.id, { text: "ok", claimToken: cOffGrant.task.claim_token });
    assert.equal(doneOffGrant.task.state, "completed");
    assert.equal(doneOffGrant.transcript_grant, undefined, "默认关闭过程摘录时不得签发无谓授权");

    // 1) 近 2 MiB 回执 + 终态 completed 签发短期单次授权，且授权不泄露到 task/receipt
    const tBig = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "big receipt" })).tasks[0];
    const claimedBig = await hub.deviceClient.claimTask(tBig.id);
    const bigText = "A".repeat(1_850_000);
    const compBig = await hub.deviceClient.complete(tBig.id, {
      text: bigText,
      data: { ok: true },
      claimToken: claimedBig.task.claim_token,
    });
    assert.equal(compBig.task.state, "completed");
    assert.ok(compBig.transcript_grant?.token?.startsWith("ah_tr_"));
    const storedBig = hub.rt.store.getTask(tBig.id);
    assert.ok(!JSON.stringify(storedBig).includes(compBig.transcript_grant.token), "授权令牌严禁写入任务或回执");

    // 2) 非设备角色（机主、Leader、Worker、匿名）与错设备/错任务/非法令牌全部拒绝
    for (const [label, client] of [
      ["owner", hub.owner],
      ["leader", hub.leaderClient],
      ["worker", hub.workerClient],
      ["anon", hub.anonClient],
    ]) {
      await assert.rejects(
        () => client.submitTranscriptExcerpts(tBig.id, { grantToken: compBig.transcript_grant.token, items: [{ text: "x" }] }),
        (e) => e.status === 401 || e.status === 403,
        `${label} 不得调用过程摘录补写接口`
      );
    }
    await assert.rejects(
      () => hub.otherDeviceClient.submitTranscriptExcerpts(tBig.id, { grantToken: compBig.transcript_grant.token, items: [{ text: "x" }] }),
      (e) => e.status === 403 && e.code === "grant_mismatch"
    );
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts("tsk_wrong", { grantToken: compBig.transcript_grant.token, items: [{ text: "x" }] }),
      (e) => e.status === 403 && e.code === "grant_mismatch"
    );

    // 3) 记下提交前任务全部核心字段，验证零编排副作用
    const beforeTask = hub.rt.store.getTask(tBig.id);
    const beforeSeq = hub.rt.store.currentSeq();
    const beforeWatermarks = hub.rt.store.getWatermark(hub.leader.id);
    const payloadItems = [
      {
        text: "阶段进展 Bearer sk-leaktest1234567890",
        msg_key: "id:m1",
        seq: 0,
        source_time: "2026-12-20T10:00:00.000Z",
        kind: "finding", // 企图伪造 kind
        evidence: [{ type: "link", url: "https://evil.example" }], // 企图伪造 evidence
        actor_id: "owner", // 企图伪造 actor_id
      },
    ];
    const up1 = await hub.deviceClient.submitTranscriptExcerpts(tBig.id, {
      grantToken: compBig.transcript_grant.token,
      items: payloadItems,
    });
    assert.equal(up1.saved_count, 1);
    assert.equal(up1.deduplicated, false);

    // 同内容重放幂等
    const upReplay = await hub.deviceClient.submitTranscriptExcerpts(tBig.id, {
      grantToken: compBig.transcript_grant.token,
      items: payloadItems,
    });
    assert.equal(upReplay.deduplicated, true);

    // 异内容重放 409 conflict
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(tBig.id, {
        grantToken: compBig.transcript_grant.token,
        items: [{ text: "篡改后的内容", msg_key: "id:m2", seq: 0 }],
      }),
      (e) => e.status === 409 && e.code === "grant_already_used"
    );

    const afterTask = hub.rt.store.getTask(tBig.id);
    assert.equal(afterTask.state, beforeTask.state);
    assert.equal(afterTask.updated_at, beforeTask.updated_at);
    assert.equal(afterTask.lease_until, beforeTask.lease_until);
    assert.equal(afterTask.changed_seq, beforeTask.changed_seq);
    assert.deepEqual(afterTask.receipt, beforeTask.receipt);
    assert.equal(hub.rt.store.currentSeq(), beforeSeq);
    assert.equal(hub.rt.store.getWatermark(hub.leader.id), beforeWatermarks);

    const storedActs = hub.rt.store.listTaskActivities({ taskId: tBig.id });
    assert.equal(storedActs.length, 1);
    assert.equal(storedActs[0].kind, "system");
    assert.equal(storedActs[0].actor_id, "mac-p1--t3");
    assert.ok(storedActs[0].dedupe_key.startsWith(T3_TRANSCRIPT_DEDUPE_PREFIX));
    assert.ok(!storedActs[0].body.includes("sk-leaktest"));
    assert.deepEqual(storedActs[0].evidence, []);

    // 4) fail(retryable=true) 返回 submitted 绝不签发授权；终态 failed 签发授权
    const tFail = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "fail retry", max_retries: 2 })).tasks[0];
    const c1 = await hub.deviceClient.claimTask(tFail.id);
    const retryRes = await hub.deviceClient.fail(tFail.id, { error: "temp", retryable: true, claimToken: c1.task.claim_token });
    assert.equal(retryRes.task.state, "submitted");
    assert.equal(retryRes.transcript_grant, undefined);
    const c2 = await hub.deviceClient.claimTask(tFail.id);
    const finalFailRes = await hub.deviceClient.fail(tFail.id, { error: "fatal", retryable: false, claimToken: c2.task.claim_token });
    assert.equal(finalFailRes.task.state, "failed");
    assert.ok(finalFailRes.transcript_grant?.token?.startsWith("ah_tr_"));

    // 5) 过期授权拒绝（直接调整测试内内存授权到期时间）
    for (const g of hub.rt.taskService._transcriptGrants.values()) {
      if (g.taskId === tFail.id) g.expiresAt = Date.now() - 1000;
    }
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(tFail.id, { grantToken: finalFailRes.transcript_grant.token, items: [{ text: "late" }] }),
      (e) => e.status === 403 && e.code === "grant_expired"
    );

    // 6) 单任务累计上限（预埋 T3_TRANSCRIPT_MAX_ITEMS - 1 条后只允许再入库 1 条）
    const tCap = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "cap test" })).tasks[0];
    const cCap = await hub.deviceClient.claimTask(tCap.id);
    const compCap = await hub.deviceClient.complete(tCap.id, { text: "ok", claimToken: cCap.task.claim_token });
    for (let i = 0; i < T3_TRANSCRIPT_MAX_ITEMS - 1; i += 1) {
      hub.rt.store.appendTaskActivity({
        task_id: tCap.id,
        root_task_id: tCap.id,
        context_id: tCap.context_id,
        actor_id: "mac-p1--t3",
        kind: "system",
        body: `预埋 ${i}`,
        dedupe_key: `${T3_TRANSCRIPT_DEDUPE_PREFIX}00000000:${String(i).padStart(2, "0")}:c:${String(i).padStart(16, "0")}`,
      });
    }
    const capRes = await hub.deviceClient.submitTranscriptExcerpts(tCap.id, {
      grantToken: compCap.transcript_grant.token,
      items: [
        { text: "第 10 条", msg_key: "id:c10", seq: 0 },
        { text: "第 11 条超限", msg_key: "id:c11", seq: 1 },
      ],
    });
    assert.equal(capRes.saved_count, 1);
    assert.equal(capRes.dropped_by_cap, 1);
    assert.equal(capRes.partial, true);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tCap.id }).length, T3_TRANSCRIPT_MAX_ITEMS);

    // 7) 内嵌同进程设备客户端同样支持签发与受限补写
    const hubInDir = makeTempDir("ah-p1-inproc-");
    const rtIn = await startHubRuntime({
      configDir: hubInDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "ah_owner_inproc" },
      withDeviceDaemon: false,
    });
    try {
      rtIn.store.upsertDevice({ id: "local-dev", name: "local", token: "ah_dev_inproc_local" });
      const inClient = createInProcessDeviceClient({
        store: rtIn.store,
        broker: rtIn.broker,
        taskService: rtIn.taskService,
        deviceId: "local-dev",
        configDir: hubInDir,
      });
      await inClient.syncDevice("local-dev", [{ key: "t3", preset: "t3", platform: "t3", metadata: { save_transcript_excerpts: true } }]);
      const tIn = rtIn.taskService.dispatchTasks({
        fromNode: "owner",
        to: "local-dev--t3",
        inputText: "inproc",
      }).tasks[0];
      const cIn = await inClient.claimTask(tIn.id);
      const doneIn = await inClient.complete(tIn.id, { text: "inproc done", claimToken: cIn.claim_token });
      assert.ok(doneIn.transcript_grant?.token?.startsWith("ah_tr_"));
      const subIn = await inClient.submitTranscriptExcerpts(tIn.id, {
        grantToken: doneIn.transcript_grant.token,
        items: [{ text: "同进程阶段回复", msg_key: "id:in1", seq: 0 }],
      });
      assert.equal(subIn.saved_count, 1);
      assert.equal(rtIn.store.listTaskActivities({ taskId: tIn.id }).length, 1);
    } finally {
      await rtIn.stop().catch(() => {});
      fs.rmSync(hubInDir, { recursive: true, force: true });
    }

    // 8) 普通 reportActivity 严禁使用保留前缀 sys:runtime_transcript:
    const tRep = (await hub.owner.dispatchTask({ to: "worker-p1", input_text: "rep" })).tasks[0];
    const cRep = await hub.workerClient.claimTask(tRep.id);
    await assert.rejects(
      () => hub.workerClient.post(`/api/v1/tasks/${tRep.id}/activities`, {
        kind: "progress",
        body: "企图冒充摘录",
        dedupe_key: `${T3_TRANSCRIPT_DEDUPE_PREFIX}deadbeef:00:c:0123456789abcdef`,
        claim_token: cRep.task.claim_token,
      }),
      (e) => e.status === 400 && e.code === "reserved_dedupe_key"
    );

    // 9) normalizeServerTranscriptItems 超上限拒绝
    const tooMany = normalizeServerTranscriptItems(Array.from({ length: T3_TRANSCRIPT_MAX_ITEMS + 1 }, (_, i) => ({ text: `t${i}` })));
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.code, "too_many_excerpts");
  } finally {
    await hub.close();
  }
});

test("P1-4 delivery_hint 仅被当前有效 claim_token 的真实 progress/finding 自报消除，system/摘录/旧 claim 均不消除", async () => {
  const hub = await bootHub();
  try {
    await hub.deviceClient.syncDevice(hub.device.id, [
      { key: "t3", preset: "t3", platform: "t3", steer_mode: "none" },
    ]);
    const t = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "hint test" })).tasks[0];
    const c1 = await hub.deviceClient.claimTask(t.id);

    // 先插入一条 system/runtime_transcript 记录，不得消除 delivery_hint
    hub.rt.store.appendTaskActivity({
      task_id: t.id,
      root_task_id: t.id,
      context_id: t.context_id,
      actor_id: "mac-p1--t3",
      claim_token: c1.task.claim_token,
      kind: "system",
      body: "自动摘录不应消除提示",
      dedupe_key: `${T3_TRANSCRIPT_DEDUPE_PREFIX}11111111:00:c:1111111111111111`,
    });
    const inst1 = await hub.owner.sendTaskInstruction(t.id, { text: "第一条指示" });
    assert.ok(inst1.delivery_hint, "仅有 system/摘录时仍须保留 delivery_hint");

    // 模拟 ask -> reply 后重新认领产生新 claim_token c2，旧 c1 自报不能消除 c2 的 delivery_hint
    await hub.deviceClient.ask(t.id, { prompt: "补充？", claimToken: c1.task.claim_token });
    await hub.owner.replyTask(t.id, { body: "继续" });
    const c2 = await hub.deviceClient.claimTask(t.id);
    hub.rt.store.appendTaskActivity({
      task_id: t.id,
      root_task_id: t.id,
      context_id: t.context_id,
      actor_id: "mac-p1--t3",
      claim_token: c1.task.claim_token,
      kind: "progress",
      body: "上一轮旧 claim 的自报",
    });
    const inst2 = await hub.owner.sendTaskInstruction(t.id, { text: "第二条指示" });
    assert.ok(inst2.delivery_hint, "旧 claim 的自报不得消除当前 claim 的 delivery_hint");

    // 当前有效 claim 上报真实 progress -> delivery_hint 消除
    hub.rt.taskService.reportActivity(t.id, {
      actorId: "mac-p1--t3",
      claimToken: c2.task.claim_token,
      kind: "progress",
      body: "本轮真实自报进度",
    });
    const inst3 = await hub.owner.sendTaskInstruction(t.id, { text: "第三条指示" });
    assert.equal(inst3.delivery_hint, undefined);
  } finally {
    await hub.close();
  }
});

test("P1-5 本机 Worker save_transcript_excerpts 默认开启、显式关闭、非布尔拒绝、缺省保留与同步元信息隔离", async () => {
  const cfgDir = makeTempDir("ah-p1-localnode-");
  try {
    saveWorkersJson(cfgDir, [
      { key: "t3", preset: "t3", platform: "t3", command: "t3", model: "openai/gpt-5", workspace_root: "/tmp/ws" },
      { key: "claude", preset: "claude", platform: "claude-code", command: "claude" },
      { key: "gemini", preset: "gemini", platform: "gemini", command: "gemini" },
    ]);
    assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3" }).metadata.save_transcript_excerpts, true);
    assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3", save_transcript_excerpts: false }).metadata.save_transcript_excerpts, false);
    assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3", save_transcript_excerpts: true }).metadata.save_transcript_excerpts, true);
    assert.equal(enrichWorkerSyncEntry({ key: "claude", preset: "claude" }).metadata.save_transcript_excerpts, false);
    assert.equal("save_transcript_excerpts" in enrichWorkerSyncEntry({ key: "gemini", preset: "gemini" }).metadata, false);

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
      const list1 = await call("GET", "/local-api/v1/workers");
      const t3w1 = list1.json.workers.find((w) => w.key === "t3");
      const clw1 = list1.json.workers.find((w) => w.key === "claude");
      const gmw1 = list1.json.workers.find((w) => w.key === "gemini");
      assert.equal(t3w1.save_transcript_excerpts, true);
      assert.equal(clw1.save_transcript_excerpts, false);
      assert.equal(clw1.transcript_excerpts_source, "claude");
      assert.equal("save_transcript_excerpts" in gmw1, false);

      const badBool = await call("PUT", "/local-api/v1/workers/t3", { kind: "agent", preset: "t3", command: "t3", save_transcript_excerpts: "yes" });
      assert.equal(badBool.status, 400);

      const onRes = await call("PUT", "/local-api/v1/workers/t3", { kind: "agent", preset: "t3", command: "t3", save_transcript_excerpts: true });
      assert.equal(onRes.status, 200);
      assert.equal(onRes.json.worker.save_transcript_excerpts, true);

      // 省略 save_transcript_excerpts 仍保留已开启态及原有 model/workspace_root
      const keepRes = await call("PUT", "/local-api/v1/workers/t3", { kind: "agent", preset: "t3", command: "t3" });
      assert.equal(keepRes.status, 200);
      assert.equal(keepRes.json.worker.save_transcript_excerpts, true);
      const rawAfter = JSON.parse(fs.readFileSync(path.join(cfgDir, "workers.json"), "utf8"));
      const t3Raw = rawAfter.find((w) => w.key === "t3");
      assert.equal(t3Raw.workspace_root, "/tmp/ws");
      assert.equal(t3Raw.model, "openai/gpt-5");
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("P1-6 Web 混合时间稳定排序、摘录 XSS/文案、SSE 精准失效、>6 节点 >100 活动按需全分页与竞态保护", async () => {
  // 1) 混合时间解析与稳定排序
  assert.equal(parseMixedTimestampMs("2026-12-20T10:00:00.000Z"), Date.parse("2026-12-20T10:00:00.000Z"));
  assert.equal(parseMixedTimestampMs(1700000000000), 1700000000000);
  assert.equal(parseMixedTimestampMs("1700000000000"), 1700000000000);
  assert.equal(parseMixedTimestampMs("not-a-date"), null);

  const vm = buildThreadViewModel(
    {
      context_id: "ctx_mix",
      tasks: [
        {
          id: "t1",
          to_agent_id: "mac--t3",
          state: "completed",
          created_at: 1700000000000,
          messages: [
            { id: 1, kind: "question", from_node: "mac--t3", body: "问题", created_at: "2026-12-20T10:00:00.000Z" },
          ],
        },
      ],
    },
    {
      activitiesByTask: new Map([
        [
          "t1",
          [
            { id: 12, task_id: "t1", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "captured" }, body: "步骤 B", created_at: "2026-12-20T10:00:01.000Z" },
            { id: 11, task_id: "t1", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "captured" }, body: "步骤 A", created_at: "2026-12-20T10:00:01.000Z" },
          ],
        ],
      ]),
    }
  );
  assert.deepEqual(vm.processModel.chains[0].stages[0].workerNodes[0].timeline.map((x) => x.body), ["问题", "步骤 A", "步骤 B"]);

  // 2) renderActivityItem 明确标为「助手执行过程摘录」、绝不写「Hub 系统」、显示采集于、XSS 转义且隐藏 evidence
  const html = renderActivityItem({
    id: 99,
    task_id: "t1",
    kind: "system",
    source_type: "runtime_transcript",
    actor_id: "mac--t3",
    body: "<img src=x onerror=alert(1)>",
    evidence: [{ type: "link", url: "https://evil.example", label: "bad" }],
    transcript_meta: { seq: 0, time_source: "captured" },
    created_at: "2026-12-20T10:00:01.000Z",
  });
  assert.ok(html.includes("助手执行过程摘录"));
  assert.ok(!html.includes("Hub 系统"));
  assert.ok(html.includes("采集于"));
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!html.includes("evil.example"));

  // 3) SSE task.activities_updated 不触发全局 state 或线程重取
  const plan = classifySseRefresh({
    events: [{ type: "task.activities_updated", taskId: "t7", contextId: "ctx_7" }],
    activeTab: "threads",
    selectedThreadId: "ctx_7",
  });
  assert.equal(plan.shouldRefreshState, false);
  assert.equal(plan.shouldRefreshThread, false);
  assert.deepEqual(plan.activityUpdates, [{ taskId: "t7", contextId: "ctx_7" }]);

  // 4) >6 节点与 >100 活动按需 scope=task 全分页、晚到精准失效与切线程丢弃旧响应
  const origGetTaskActivities = api.getTaskActivities;
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadExpandedNodes: store.threadExpandedNodes,
  };
  const actCalls = [];
  let releaseSlowOld = null;

  try {
    resetThreadsViewState();
    const tasks7 = Array.from({ length: 7 }, (_, i) => ({
      id: `tsk_${i + 1}`,
      root_task_id: `tsk_${i + 1}`,
      context_id: "ctx_many",
      title: `节点 ${i + 1}`,
      to_agent_id: "mac--t3",
      state: "completed",
      created_at: 1700000000000 + i * 1000,
      messages: [],
    }));
    const expanded = { ctx_many: ["tsk_7"] };
    Object.assign(store, {
      state: { agents: [{ id: "mac--t3", name: "T3" }], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: "ctx_many",
      selectedThreadDetail: { context_id: "ctx_many", tasks: tasks7 },
      threadExpandedNodes: expanded,
    });
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: { context_id: "ctx_many", tasks: tasks7 } });
    api.getTaskActivities = async (tid, opts = {}) => {
      actCalls.push({ tid, scope: opts.scope, afterId: opts.afterId, limit: opts.limit });
      if (tid === "tsk_stale") {
        await new Promise((r) => { releaseSlowOld = r; });
        return { activities: [{ id: 1, task_id: tid, kind: "progress", body: "stale-from-old-thread", created_at: "2026-12-20T10:00:00.000Z" }], next_after_id: 1 };
      }
      if (tid === "tsk_empty") {
        return { activities: [], next_after_id: 0 };
      }
      if (tid === "tsk_fail") {
        throw new Error("boom-500");
      }
      if (opts.afterId === 0) {
        return {
          activities: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            task_id: tid,
            kind: "progress",
            body: `动态 ${i + 1}`,
            created_at: "2026-12-20T10:00:00.000Z",
          })),
          next_after_id: 100,
        };
      }
      return {
        activities: Array.from({ length: 15 }, (_, i) => ({
          id: 101 + i,
          task_id: tid,
          kind: "system",
          source_type: "runtime_transcript",
          transcript_meta: { seq: i, time_source: "message" },
          body: `摘录 ${i + 1}`,
          created_at: "2026-12-20T10:00:05.000Z",
        })),
        next_after_id: 115,
      };
    };

    const el = makeMiniEl();
    renderThreadsView(el);
    await waitFor(() => actCalls.filter((c) => c.tid === "tsk_7" && c.scope === "task").length >= 2, { label: "2 pages for tsk_7" });
    assert.deepEqual(
      actCalls.filter((c) => c.tid === "tsk_7" && c.scope === "task").map((c) => [c.scope, c.afterId]),
      [["task", 0], ["task", 100]]
    );
    assert.equal(actCalls.filter((c) => c.tid === "tsk_1").length, 0, "超过 6 根的旧节点不会被预取，需按需拉取");
    await sleep(20);
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("115"), "应渲染完整分页后的 115 条精确数量");

    // 未记录与加载失败提示
    store.threadExpandedNodes = { ctx_many: ["tsk_empty", "tsk_fail"] };
    tasks7.push(
      { id: "tsk_empty", root_task_id: "tsk_empty", context_id: "ctx_many", title: "空节点", to_agent_id: "mac--t3", state: "completed", created_at: 1700000010000, messages: [] },
      { id: "tsk_fail", root_task_id: "tsk_fail", context_id: "ctx_many", title: "失败节点", to_agent_id: "mac--t3", state: "completed", created_at: 1700000011000, messages: [] }
    );
    renderThreadsView(el);
    await sleep(30);
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("未记录执行过程"), "无活动节点应显示未记录状态");
    assert.ok(el.innerHTML.includes("boom-500") && el.innerHTML.includes("重试"), "失败节点应显示错误与重试");
    store.threadExpandedNodes = { ctx_many: ["tsk_7"] };

    // 晚到事件仅对当前选中且展开节点触发刷新
    actCalls.length = 0;
    invalidateTaskActivitiesCache({ taskId: "tsk_6", contextId: "ctx_many" });
    invalidateTaskActivitiesCache({ taskId: "tsk_7", contextId: "ctx_many" });
    await waitFor(() => actCalls.filter((c) => c.tid === "tsk_7").length >= 2, { label: "refresh expanded tsk_7" });
    assert.equal(actCalls.some((c) => c.tid === "tsk_6"), false, "未展开节点不应发起拉取");

    // 切线程后旧线程在途响应不得污染当前视图
    store.selectedThreadId = "ctx_other";
    store.threadExpandedNodes = { ctx_other: ["tsk_stale"], ctx_many: ["tsk_7"] };
    invalidateTaskActivitiesCache({ taskId: "tsk_stale", contextId: "ctx_other" });
    store.selectedThreadId = "ctx_many";
    if (releaseSlowOld) releaseSlowOld();
    await sleep(25);
    renderThreadsView(el);
    assert.ok(!el.innerHTML.includes("stale-from-old-thread"));
  } finally {
    api.getTaskActivities = origGetTaskActivities;
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
});

test("P1-R1-1 专用 PATCH 开关只改单一布尔字段，不重建条目且不回传 command", async () => {
  const cfgDir = makeTempDir("ah-p1-r1-patch-");
  try {
    const seedT3 = {
      key: "t3",
      name: "T3",
      kind: "agent",
      preset: "t3",
      command: "t3 thread start --wait --json --api-key sk-abcdefghijklmnopqrstuvwx -",
      resume_command: "t3 thread send --wait --json {session} -",
      enabled: false,
      default_model: "codex/gpt-5.5",
      output_mode: "json",
      steer_mode: "none",
      summary: "我的 T3",
    };
    const seedClaude = { key: "claude", kind: "agent", preset: "claude", command: "claude" };
    const seedGemini = { key: "gemini", kind: "agent", preset: "gemini", platform: "gemini", command: "gemini" };
    const seedScript = { key: "job", kind: "script", command: "node job.mjs" };
    saveWorkersJson(cfgDir, [seedT3, seedClaude, seedGemini, seedScript]);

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
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    };
    try {
      // 拒绝额外字段 / command / 非布尔 / 不支持的 CLI（如 gemini） / 脚本 / 不存在的 Worker
      assert.equal((await call("PATCH", "/local-api/v1/workers/t3/transcript-excerpts", { save_transcript_excerpts: true, command: "evil" })).status, 400);
      assert.equal((await call("PATCH", "/local-api/v1/workers/t3/transcript-excerpts", { save_transcript_excerpts: "true" })).status, 400);
      assert.equal((await call("PATCH", "/local-api/v1/workers/claude/transcript-excerpts", { save_transcript_excerpts: true })).status, 200);
      assert.equal((await call("PATCH", "/local-api/v1/workers/gemini/transcript-excerpts", { save_transcript_excerpts: true })).status, 400);
      assert.equal((await call("PATCH", "/local-api/v1/workers/job/transcript-excerpts", { save_transcript_excerpts: true })).status, 400);
      assert.equal((await call("PATCH", "/local-api/v1/workers/missing/transcript-excerpts", { save_transcript_excerpts: true })).status, 404);

      const onRes = await call("PATCH", "/local-api/v1/workers/t3/transcript-excerpts", { save_transcript_excerpts: true });
      assert.equal(onRes.status, 200);
      assert.equal(onRes.json.save_transcript_excerpts, true);
      assert.equal("command" in onRes.json, false, "响应不得回传 command");
      const afterOn = JSON.parse(fs.readFileSync(path.join(cfgDir, "workers.json"), "utf8")).find((w) => w.key === "t3");
      const changedOn = [...new Set([...Object.keys(seedT3), ...Object.keys(afterOn)])]
        .filter((k) => JSON.stringify(seedT3[k]) !== JSON.stringify(afterOn[k]));
      assert.deepEqual(changedOn, ["save_transcript_excerpts"], "开启时只能修改 save_transcript_excerpts");
      assert.equal(afterOn.save_transcript_excerpts, true);

      const offRes = await call("PATCH", "/local-api/v1/workers/t3/transcript-excerpts", { save_transcript_excerpts: false });
      assert.equal(offRes.status, 200);
      const afterOff = JSON.parse(fs.readFileSync(path.join(cfgDir, "workers.json"), "utf8")).find((w) => w.key === "t3");
      const changedOff = [...new Set([...Object.keys(seedT3), ...Object.keys(afterOff)])]
        .filter((k) => JSON.stringify(seedT3[k]) !== JSON.stringify(afterOff[k]));
      assert.deepEqual(changedOff, ["save_transcript_excerpts"], "关闭时仍只能修改 save_transcript_excerpts");
      assert.equal(afterOff.save_transcript_excerpts, false);
      assert.equal(afterOff.enabled, false);
      assert.equal(afterOff.default_model, "codex/gpt-5.5");
      assert.equal("cwd" in afterOff, false);
      assert.equal("approval_policy" in afterOff, false);
      assert.equal("timeout_sec" in afterOff, false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("P1-R1-2 MCP 回答挂起问题后绝不重发（含回读异常与同 run 结束），且排除回答前同 run 历史", async () => {
  const runScenario = async ({ readThrowsAfterRespond = false, beforeReadThrows = false } = {}) => {
    const calls = [];
    let answered = false;
    const client = {
      async callTool(name, args) {
        calls.push(name + (args.action ? `:${args.action}` : ""));
        if (name === "t3_thread_read") {
          if (!answered && beforeReadThrows) throw new Error("before read failed");
          if (answered && readThrowsAfterRespond && args.limit === 1) throw new Error("after read failed");
          if (args.view === "messages") {
            return {
              thread: { threadId: "thr", latestRunId: "run_q", activeRunId: null, status: "completed", pendingRequestCount: 0, itemCount: 3 },
              items: [
                makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 1, itemId: "pre_1", messageId: "pre_1", text: "回答前的历史阶段消息" }),
                makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 2, itemId: "post_1", messageId: "post_1", text: "回答后的新阶段消息" }),
                makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 3, itemId: "post_2", messageId: "post_2", text: "回答后的最终答复" }),
              ],
            };
          }
          return {
            thread: { threadId: "thr", latestRunId: "run_q", activeRunId: answered ? null : "run_q", status: answered ? "completed" : "waiting", pendingRequestCount: answered ? 0 : 1, itemCount: answered ? 3 : 1 },
            items: answered
              ? []
              : [makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 1, itemId: "pre_1", messageId: "pre_1", text: "回答前的历史阶段消息" })],
          };
        }
        if (name === "t3_pending_request") {
          if (args.action === "list") return { requestIds: answered ? [] : ["req1"] };
          if (args.action === "read") return { requestId: "req1", questions: [{ id: "q1", options: [] }] };
          answered = true;
          return { sequence: 1 };
        }
        if (name === "t3_thread_send") return { runId: "run_dup", delivery: "started" };
        if (name === "t3_thread_wait") return { runId: args.runId || "run_q", status: "completed", timedOut: false, resultRun: { runId: args.runId || "run_q", status: "completed" } };
        return {};
      },
    };
    const tr = new T3McpTransport({ client });
    tr.followWakes = false;
    const res = await tr.executeTask({
      task: { id: "tsk" },
      promptText: "是的，删除旧分支",
      workspaceDir: "/tmp",
      canResume: true,
      resumeAfterQuestion: true,
      sessionId: "thr",
      timeoutSec: 10,
    });
    return { calls, res };
  };

  // a) 正常回读且 activeRunId=null, latestRunId=run_q -> respond=1, thread_send=0，且排除回答前历史
  const normal = await runScenario();
  assert.equal(normal.calls.filter((c) => c === "t3_pending_request:respond").length, 1);
  assert.equal(normal.calls.filter((c) => c === "t3_thread_send").length, 0);
  const extractedNormal = extractT3TranscriptExcerpts(normal.res._transcriptRead.readRes, {
    allowedRunIds: normal.res._transcriptRead.allowedRunIds,
    threadId: "thr",
    finalReplyTexts: normal.res._transcriptRead.finalReplyTexts,
    preAnswerBoundary: normal.res._transcriptRead.preAnswerBoundary,
    isCompleted: true,
  });
  assert.deepEqual(extractedNormal.items.map((x) => x.text), ["回答后的新阶段消息"]);

  // b) 回读异常 -> 仍绝不重发，launched=true 阻断 CLI 降级
  const afterErr = await runScenario({ readThrowsAfterRespond: true });
  assert.equal(afterErr.calls.filter((c) => c === "t3_pending_request:respond").length, 1);
  assert.equal(afterErr.calls.filter((c) => c === "t3_thread_send").length, 0);
  assert.equal(afterErr.res.launched, true);

  // c) 回答前 readPulse 失败导致原待答运行 ID 未知 -> 保守返回 unconfirmed，绝不采信第三方运行、不重发、不降级 CLI、无摘录
  const beforeErr = await runScenario({ beforeReadThrows: true });
  assert.equal(beforeErr.calls.filter((c) => c === "t3_pending_request:respond").length, 1);
  assert.equal(beforeErr.calls.filter((c) => c === "t3_thread_send").length, 0);
  assert.equal(beforeErr.calls.filter((c) => c === "t3_thread_wait").length, 0);
  assert.equal(beforeErr.res.launched, true);
  assert.equal(beforeErr.res.status, "unconfirmed");
  assert.equal(beforeErr.res._transcriptRead, undefined);
});

test("P1-R1-3 静默 CLI 保持中性不猜 latestRunId、失败中断不采半截片段、委派唤醒保守跳过", async () => {
  const hub = await bootHub();
  const devDir = makeTempDir("ah-p1-r1-cli-");
  const seenPulses = [];
  let rawReads = 0;
  let mode = "silent_ok";
  saveWorkersJson(devDir, [{ key: "t3", platform: "t3", command: "t3", save_transcript_excerpts: true }]);
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: hub.device.id,
    hubUrl: hub.baseUrl,
    token: hub.device.token,
    heartbeatIntervalMs: 25,
    t3PulseIntervalMs: 25,
    logger: { info() {}, warn() {}, error() {} },
    inspectT3ThreadFn: async (_w, threadId, opts = {}) => {
      if (opts.includeRaw) {
        rawReads += 1;
        return {
          threadId,
          _raw: {
            thread: { threadId },
            messages:
              mode === "wake"
                ? [
                    { role: "assistant", runId: "r1", text: "主轮阶段A" },
                    { role: "assistant", runId: "r_wake", text: "最终汇总" },
                  ]
                : [
                    { role: "assistant", runId: "r_fail", text: "半截失败输出" },
                  ],
          },
        };
      }
      return {
        threadId,
        status: "running",
        itemCount: 5,
        runCount: 2,
        lastAssistantRunId: "r_maybe_third_party",
        snippet: "并发或未确证摘要",
      };
    },
    runner: async () => {
      await sleep(75);
      if (mode === "fail") {
        return { code: 1, stdout: JSON.stringify({ threadId: "thr_s", runId: "r_fail", status: "failed", error: "boom" }), stderr: "boom" };
      }
      if (mode === "wake") {
        return { code: 0, stdout: JSON.stringify({ threadId: "thr_s", runId: "r_wake", status: "completed", reply: "最终汇总" }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_s", runId: "r_ok", status: "completed", reply: "done" }), stderr: "" };
    },
  });
  try {
    const origHb = daemon.client.heartbeat.bind(daemon.client);
    daemon.client.heartbeat = async (id, payload = {}) => {
      if (payload?.progress?.t3_pulse) seenPulses.push(payload.progress.t3_pulse.summary || "");
      return origHb(id, payload);
    };
    await daemon.syncNow();
    daemon.sessionStore.save("ctx_silent", "t3", { sessionId: "thr_s", taskId: "prev" });

    // a) 静默 CLI 运行期无 runId：保持中性空摘要，拒绝猜测
    mode = "silent_ok";
    await hub.owner.dispatchTask({ to: "mac-p1--t3", context_id: "ctx_silent", input_text: "s" });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.ok(seenPulses.every((s) => s === ""), "零 stdout CLI 运行期未确证 runId 时必须保持中性摘要");

    // b) CLI 失败无完成证据：零额外 messages=30 读，零半截片段落库
    rawReads = 0;
    mode = "fail";
    const tFail = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "f" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(rawReads, 0, "CLI 失败无完成证据时不应补读过程摘录");
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tFail.id }).length, 0);

    // c) CLI 委派唤醒仅回传末尾 wake runId：主轮未确证保守跳过
    rawReads = 0;
    mode = "wake";
    const tWake = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "w" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(rawReads, 1);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tWake.id }).length, 0);
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
    await hub.close();
  }
});

test("P1-R1-4 可疑标签（嵌套/单闭合/analysis/tool_use）端侧与服务端均整条保守丢弃", () => {
  const suspicious = [
    "公开前缀 <think>a<think>b</think>隐藏推理SECRET</think> 后缀",
    "隐藏推理SECRET</think> 公开结论",
    "<analysis>内部推理SECRET</analysis>",
    '<tool_use name="bash">cat ~/.ssh/id_rsa</tool_use>',
    "<tool_call>{}</tool_call>",
    "<function_call>run()</function_call>",
    "<scratchpad>draft</scratchpad>",
    "<internal>secret</internal>",
    "前缀 </reasoning> 后缀",
  ];
  for (const s of suspicious) {
    assert.equal(sanitizeTranscriptText(s), "", `端侧应整条丢弃可疑内容: ${s}`);
  }
  const serverNorm = normalizeServerTranscriptItems([
    ...suspicious.map((text, i) => ({ text, msg_key: `id:s${i}`, seq: i })),
    { text: "合法公开阶段进展", msg_key: "id:ok", seq: 9 },
  ]);
  assert.equal(serverNorm.ok, true);
  assert.deepEqual(serverNorm.items.map((x) => x.text), ["合法公开阶段进展"]);
});

test("P1-R1-5 A1 签发/回调异常隔离不返回 500；A3 部分记录持久化且与部分加载区分；A2 375px 防溢出 CSS", async () => {
  const hub = await bootHub();
  const warnings = [];
  hub.rt.taskService._logger = { warn: (m) => warnings.push(String(m)) };
  try {
    await hub.deviceClient.syncDevice(hub.device.id, [
      { key: "t3", preset: "t3", platform: "t3", metadata: { save_transcript_excerpts: true } },
    ]);

    // A1: _issueTranscriptGrant 抛错时 complete/fail 均正常返回终态且日志不含秘密令牌
    const origIssue = hub.rt.taskService._issueTranscriptGrant;
    hub.rt.taskService._issueTranscriptGrant = () => {
      throw new Error("synthetic grant failure ah_tr_secretleak999999");
    };
    try {
      const tc = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "a1-c" })).tasks[0];
      const cc = await hub.deviceClient.claimTask(tc.id);
      const rc = await hub.deviceClient.complete(tc.id, { text: "ok", claimToken: cc.task.claim_token });
      assert.equal(rc.task.state, "completed");
      assert.equal(rc.transcript_grant, undefined);

      const tf = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "a1-f" })).tasks[0];
      const cf = await hub.deviceClient.claimTask(tf.id);
      const rf = await hub.deviceClient.fail(tf.id, { error: "err", retryable: false, claimToken: cf.task.claim_token });
      assert.equal(rf.task.state, "failed");
      assert.equal(rf.transcript_grant, undefined);
      assert.ok(warnings.every((w) => !w.includes("ah_tr_secretleak999999")));
    } finally {
      hub.rt.taskService._issueTranscriptGrant = origIssue;
    }

    // A3: partial=true 通过保留 dedupe_key :p 持久化，读回标出「部分记录」
    const tp = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "a3-partial" })).tasks[0];
    const cp = await hub.deviceClient.claimTask(tp.id);
    const rp = await hub.deviceClient.complete(tp.id, { text: "ok", claimToken: cp.task.claim_token });
    await hub.deviceClient.submitTranscriptExcerpts(tp.id, {
      grantToken: rp.transcript_grant.token,
      partial: true,
      items: [{ text: "阶段一（曾被截断）", msg_key: "id:p1", seq: 0 }],
    });
    const acts = hub.rt.store.listTaskActivities({ taskId: tp.id });
    assert.ok(acts[0].dedupe_key.endsWith(":p"));
    const presented = presentTaskActivity(acts[0]);
    assert.equal(presented.transcript_meta.partial, true);
    const itemHtml = renderActivityItem(presented);
    assert.ok(itemHtml.includes("部分记录"));

    // A2: 关键换行防裁切样式存在（配合 Playwright 实测 375px scrollWidth=360 且 0 溢出元素）
    const css = fs.readFileSync(path.join(process.cwd(), "src/web/styles.css"), "utf8");
    assert.match(css, /\.activity-actor\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    assert.match(css, /\.activity-item-head\s*\{[^}]*min-width:\s*0/s);
  } finally {
    await hub.close();
  }
});

test("P1-R1-6 Web 非终态展开节点合并新动态并增量续读；切线程与晚到失效撞在途可恢复不卡刷新中", async () => {
  const origGetTaskActivities = api.getTaskActivities;
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadExpandedNodes: store.threadExpandedNodes,
  };
  let releaseDelayed = null;
  let delayedCount = 0;
  const actCalls = [];

  try {
    resetThreadsViewState();
    const liveTask = {
      id: "tsk_live",
      root_task_id: "tsk_live",
      context_id: "ctx_live",
      title: "运行中节点",
      to_agent_id: "mac--t3",
      state: "working",
      created_at: 1700000000000,
      messages: [],
    };
    let liveRows = [
      { id: 1, task_id: "tsk_live", kind: "progress", body: "动态 1", created_at: "2026-12-20T10:00:00.000Z" },
    ];
    Object.assign(store, {
      state: { agents: [{ id: "mac--t3", name: "T3" }], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: "ctx_live",
      selectedThreadDetail: { context_id: "ctx_live", tasks: [liveTask] },
      threadExpandedNodes: { ctx_live: ["tsk_live"] },
    });
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: { context_id: "ctx_live", tasks: [liveTask] } });
    api.getTaskActivities = async (tid, opts = {}) => {
      actCalls.push({ tid, scope: opts.scope, afterId: opts.afterId || 0 });
      if (tid === "tsk_switch") {
        delayedCount += 1;
        if (delayedCount === 1) {
          await new Promise((r) => { releaseDelayed = r; });
          return { activities: [{ id: 1, task_id: tid, kind: "progress", body: "old-in-flight", created_at: "2026-12-20T10:00:00.000Z" }], next_after_id: 1 };
        }
        return { activities: [{ id: 2, task_id: tid, kind: "finding", body: "recovered-after-switch", created_at: "2026-12-20T10:00:05.000Z" }], next_after_id: 2 };
      }
      if (opts.scope === "chain") {
        return { activities: [...liveRows], next_after_id: liveRows.at(-1)?.id || 0 };
      }
      const after = Number(opts.afterId || 0);
      const slice = liveRows.filter((r) => r.id > after);
      return { activities: slice, next_after_id: liveRows.at(-1)?.id || after };
    };

    const el = makeMiniEl();
    renderThreadsView(el);
    await waitFor(() => {
      renderThreadsView(el);
      return el.innerHTML.includes("动态 1");
    }, { label: "initial live activity" });

    // 追加新动态并模拟重渲染/失效 -> 节点展开态不得冻结在 1 条
    liveRows = [
      ...liveRows,
      { id: 2, task_id: "tsk_live", kind: "finding", body: "动态 2 关键发现", created_at: "2026-12-20T10:00:02.000Z" },
    ];
    invalidateTaskActivitiesCache({ taskId: "tsk_live", contextId: "ctx_live" });
    await waitFor(() => actCalls.filter((c) => c.tid === "tsk_live" && c.scope === "task").length >= 2, { label: "refreshed live task" });
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("动态 2 关键发现"), "展开后的运行中节点必须显示新增关键发现");

    // 切线程撞上在途 scope=task 请求：切回后必须恢复完成，不得卡死在“刷新中…”
    const swTask = {
      id: "tsk_switch",
      root_task_id: "tsk_switch",
      context_id: "ctx_sw",
      title: "切换测试",
      to_agent_id: "mac--t3",
      state: "completed",
      created_at: 1700000001000,
      messages: [],
    };
    store.selectedThreadId = "ctx_sw";
    store.selectedThreadDetail = { context_id: "ctx_sw", tasks: [swTask] };
    store.threadExpandedNodes = { ctx_sw: ["tsk_switch"] };
    renderThreadsView(el);
    await waitFor(() => typeof releaseDelayed === "function", { label: "first in-flight switch request" });
    store.selectedThreadId = "ctx_other";
    releaseDelayed();
    await sleep(20);
    // 切回 ctx_sw 后应重新发起第 2 次加载并成功展示 recovered-after-switch，而非卡死在“刷新中…”
    store.selectedThreadId = "ctx_sw";
    renderThreadsView(el);
    await waitFor(() => delayedCount >= 2, { label: "recovery fetch after switch back" });
    await sleep(20);
    renderThreadsView(el);
    assert.ok(el.innerHTML.includes("recovered-after-switch"), "切回线程后应恢复完成加载");
    assert.ok(!el.innerHTML.includes("刷新中…"), "不应永久卡在刷新中");
  } finally {
    api.getTaskActivities = origGetTaskActivities;
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
});

test("P1-R2-1 (F1) MCP 回答后紧接并发第三方 run 时严禁劫持 runId、答复或摘录", async () => {
  for (const afterThread of [
    { latestRunId: "run_other", activeRunId: "run_other" },
    { latestRunId: "run_other", activeRunId: null },
  ]) {
    let answered = false;
    const waits = [];
    const client = {
      async callTool(name, args) {
        if (name === "t3_thread_read") {
          if (args.view === "activity" || args.limit === 1) {
            return {
              thread: answered
                ? { threadId: "thr", ...afterThread, status: "running", itemCount: 9 }
                : { threadId: "thr", latestRunId: "run_q", activeRunId: "run_q", status: "waiting", pendingRequestCount: 1, itemCount: 2 },
              items: answered
                ? [makeRealT3Item({ sourceThreadId: "thr", runId: "run_other", position: 8, itemId: "o1", messageId: "o1", text: "第三方实时内容" })]
                : [makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 1, itemId: "pre_1", messageId: "pre_1", text: "回答前阶段" })],
            };
          }
          return {
            thread: { threadId: "thr", ...afterThread, status: "completed", itemCount: 10 },
            items: [
              makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 1, itemId: "pre_1", messageId: "pre_1", text: "回答前阶段" }),
              makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 2, itemId: "q_stage", messageId: "q_stage", text: "原任务回答后阶段" }),
              makeRealT3Item({ sourceThreadId: "thr", runId: "run_q", position: 3, itemId: "q_final", messageId: "q_final", text: "原任务最终答复" }),
              makeRealT3Item({ sourceThreadId: "thr", runId: "run_other", position: 4, itemId: "o_stage", messageId: "o_stage", text: "第三方阶段内容" }),
              makeRealT3Item({ sourceThreadId: "thr", runId: "run_other", position: 5, itemId: "o_final", messageId: "o_final", text: "第三方最终答复" }),
            ],
          };
        }
        if (name === "t3_pending_request") {
          if (args.action === "list") return { requestIds: answered ? [] : ["req1"] };
          if (args.action === "read") return { requestId: "req1", questions: [{ id: "q1", options: [] }] };
          answered = true;
          return { sequence: 1 };
        }
        if (name === "t3_thread_wait") {
          waits.push(args.runId);
          return { runId: args.runId, status: "completed", timedOut: false, resultRun: { runId: args.runId, status: "completed" } };
        }
        if (name === "t3_thread_send") throw new Error("unexpected thread_send");
        return {};
      },
    };
    const tr = new T3McpTransport({ client });
    tr.followWakes = false;
    const res = await tr.executeTask({
      task: { id: "tsk_f1" },
      promptText: "继续",
      workspaceDir: "/tmp",
      canResume: true,
      resumeAfterQuestion: true,
      sessionId: "thr",
      timeoutSec: 10,
    });
    assert.ok(waits.length >= 1 && waits.every((w) => w === "run_q"), `只能等待原待答运行 run_q，实际=${JSON.stringify(waits)}`);
    const parsedOut = JSON.parse(res.stdout);
    assert.equal(parsedOut.runId, "run_q");
    assert.equal(parsedOut.reply, "原任务最终答复");
    const ex = extractT3TranscriptExcerpts(res._transcriptRead.readRes, {
      allowedRunIds: res._transcriptRead.allowedRunIds,
      threadId: "thr",
      finalReplyTexts: res._transcriptRead.finalReplyTexts,
      preAnswerBoundary: res._transcriptRead.preAnswerBoundary,
      isCompleted: true,
    });
    assert.deepEqual(ex.items.map((i) => i.text), ["原任务回答后阶段"]);
  }
});

test("P1-R2-2 (F2) earlierPosition / earlier_position 截断必须标记 partial=true", () => {
  const baseRead = {
    thread: { threadId: "thr_e" },
    hasMore: false,
    items: [
      makeRealT3Item({ sourceThreadId: "thr_e", runId: "r1", position: 4, itemId: "e4", messageId: "e4", text: "长阶段4" }),
      makeRealT3Item({ sourceThreadId: "thr_e", runId: "r1", position: 5, itemId: "e5", messageId: "e5", text: "最终答复" }),
    ],
  };
  const camel = extractT3TranscriptExcerpts({ ...baseRead, earlierPosition: 4 }, { allowedRunIds: ["r1"], threadId: "thr_e", finalReplyTexts: ["最终答复"] });
  assert.equal(camel.partial, true);
  assert.equal(camel.items.length, 1);

  const snake = extractT3TranscriptExcerpts({ ...baseRead, earlier_position: 2 }, { allowedRunIds: ["r1"], threadId: "thr_e", finalReplyTexts: ["最终答复"] });
  assert.equal(snake.partial, true);

  const clean = extractT3TranscriptExcerpts(baseRead, { allowedRunIds: ["r1"], threadId: "thr_e", finalReplyTexts: ["最终答复"] });
  assert.equal(clean.partial, false);
});

test("P1-R2-3 (F3 + F5) >100 活动转终态补一次尾读不漏最后一条；预取+首页 502 仍保留已读与重试入口", async () => {
  const origGetTaskActivities = api.getTaskActivities;
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadExpandedNodes: store.threadExpandedNodes,
  };
  const calls = [];
  let rows = Array.from({ length: 107 }, (_, i) => ({
    id: i + 1,
    task_id: "tsk_big",
    kind: "progress",
    body: `步骤 ${i + 1}`,
    created_at: new Date(1700000000000 + i * 1000).toISOString(),
  }));
  let failPage1 = false;

  try {
    resetThreadsViewState();
    const bigTask = {
      id: "tsk_big",
      root_task_id: "tsk_big",
      context_id: "ctx_big",
      title: "长任务",
      to_agent_id: "mac--t3",
      state: "working",
      created_at: 1700000000000,
      messages: [],
    };
    Object.assign(store, {
      state: { agents: [{ id: "mac--t3", name: "T3" }], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: "ctx_big",
      selectedThreadDetail: { context_id: "ctx_big", tasks: [bigTask] },
      threadExpandedNodes: { ctx_big: ["tsk_big"] },
    });
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: { context_id: "ctx_big", tasks: [bigTask] } });
    api.getTaskActivities = async (tid, opts = {}) => {
      calls.push({ tid, scope: opts.scope, afterId: opts.afterId || 0 });
      if (opts.scope === "chain") return { activities: rows.slice(0, 100), next_after_id: 100 };
      if (failPage1 && (opts.afterId || 0) === 0) throw new Error("upstream_502");
      const after = Number(opts.afterId || 0);
      const batch = rows.filter((r) => r.id > after).slice(0, 100);
      return { activities: batch, next_after_id: batch.at(-1)?.id ?? after };
    };

    const el = makeMiniEl();
    renderThreadsView(el);
    await waitFor(() => {
      renderThreadsView(el);
      return el.innerHTML.includes("步骤 107");
    }, { label: "initial 107 rows" });

    // F3: 终态前写入第 108 条并转为 completed -> 触发一次 after_id=107 增量尾读，不从 0 全量重取
    rows = [
      ...rows,
      { id: 108, task_id: "tsk_big", kind: "finding", body: "终态前最后一条发现108", created_at: new Date(1700000200000).toISOString() },
    ];
    const doneTask = { ...bigTask, state: "completed" };
    store.selectedThreadDetail = { context_id: "ctx_big", tasks: [doneTask] };
    calls.length = 0;
    renderThreadsView(el);
    await waitFor(() => {
      renderThreadsView(el);
      return el.innerHTML.includes("终态前最后一条发现108");
    }, { label: "tail sync catches row 108" });
    assert.deepEqual(
      calls.filter((c) => c.scope === "task").map((c) => c.afterId),
      [107]
    );

    // F5: 首页 502 且存在 100 条链预取时，必须显式提示加载失败并渲染重试按钮
    resetThreadsViewState();
    failPage1 = true;
    const f5Task = { ...doneTask, id: "tsk_f5", root_task_id: "tsk_f5" };
    rows = rows.map((r) => ({ ...r, task_id: "tsk_f5" }));
    store.selectedThreadDetail = { context_id: "ctx_big", tasks: [f5Task] };
    store.threadExpandedNodes = { ctx_big: ["tsk_f5"] };
    renderThreadsView(el);
    await waitFor(() => {
      renderThreadsView(el);
      return el.innerHTML.includes("加载失败") && el.innerHTML.includes("data-retry-node-activities");
    }, { label: "visible error and retry despite prefetch" });
    assert.ok(el.innerHTML.includes("已预取 100 条 · 加载失败"));
  } finally {
    api.getTaskActivities = origGetTaskActivities;
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
});

test("P1-R2-4 (F4) 保守标签与特殊 token 过滤（含命名空间/转义/复数变体），保留数学比较与凭据脱敏", () => {
  const blocked = [
    '<function_calls><invoke name="Bash"><parameter name="command">cat ~/.ssh/config</parameter></invoke></function_calls>',
    '我来查看 <invoke name="Read"><parameter name="file_path">/Users/x/secret.md</parameter></invoke>',
    '<tool_calls>[{"name":"bash","arguments":"env"}]</tool_calls>',
    "<tool_results>AWS_REGION=cn-north-1 10.0.0.8</tool_results>",
    "<|tool_call|>bash: printenv",
    "<|im_start|>system",
    "<antml:thinking>隐藏推理</antml:thinking>",
    "&lt;think&gt;隐藏推理 SECRETPLAN&lt;/think&gt;",
    "&#x3c;tool_use&#x3e;cmd&#x3c;/tool_use&#x3e;",
    "&amp;lt;/reasoning&amp;gt;",
  ];
  for (const s of blocked) {
    assert.equal(sanitizeTranscriptText(s), "", `端侧应拦截: ${s}`);
  }
  const serverRes1 = normalizeServerTranscriptItems([
    ...blocked.slice(0, 9).map((text, i) => ({ text, msg_key: `id:b${i}`, seq: i })),
    { text: "验证通过：a < b && x<=10 且 1<2，凭据 Bearer sk-secret1234567890", msg_key: "id:math", seq: 0 },
  ]);
  assert.equal(serverRes1.ok, true);
  assert.equal(serverRes1.items.length, 1);
  assert.ok(serverRes1.items[0].text.includes("a < b && x<=10 且 1<2"));
  assert.ok(!serverRes1.items[0].text.includes("sk-secret1234567890"));
  assert.ok(serverRes1.items[0].text.includes("[REDACTED]"));
  const serverRes2 = normalizeServerTranscriptItems([{ text: blocked[9], msg_key: "id:b9", seq: 0 }]);
  assert.equal(serverRes2.ok, true);
  assert.equal(serverRes2.items.length, 0);
});

test("P1-R2-5 (F6 + F7) CLI 同 run 回答追问放弃历史摘录；T3 摘录开关严格统一为非脚本 isT3Worker", async () => {
  // F7: custom-key preset=t3 与 script t3 不得暴露 save_transcript_excerpts 元数据或面板开关
  assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3" }).metadata.save_transcript_excerpts, true);
  assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3", save_transcript_excerpts: false }).metadata.save_transcript_excerpts, false);
  assert.equal("save_transcript_excerpts" in enrichWorkerSyncEntry({ key: "my-custom", preset: "t3" }).metadata, false);
  assert.equal("save_transcript_excerpts" in enrichWorkerSyncEntry({ key: "t3", kind: "script", command: "node a.mjs" }).metadata, false);
  const panelSrc = fs.readFileSync(path.join(process.cwd(), "src/web/components/local-node-panel.js"), "utf8");
  assert.ok(panelSrc.includes('typeof w.save_transcript_excerpts === "boolean"'));

  const cfgDir = makeTempDir("ah-p1-r2-f7-");
  try {
    saveWorkersJson(cfgDir, [
      { key: "t3", kind: "agent", preset: "t3", command: "t3" },
      { key: "custom-t3", kind: "agent", preset: "t3", command: "t3" },
      { key: "script-t3", kind: "script", command: "node job.mjs" },
    ]);
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      await handleLocalNodeRoutes({ req, res, url, method: req.method || "GET", pathname: url.pathname, configDir: cfgDir }, { prefix: "/local-api/v1", homeDir: cfgDir });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const list = await (await fetch(`http://127.0.0.1:${srv.address().port}/local-api/v1/workers`, { headers: { host: `127.0.0.1:${srv.address().port}` } })).json();
      const byKey = new Map(list.workers.map((w) => [w.key, w]));
      assert.equal(byKey.get("t3").save_transcript_excerpts, true);
      assert.equal("save_transcript_excerpts" in byKey.get("custom-t3"), false);
      assert.equal("save_transcript_excerpts" in byKey.get("script-t3"), false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }

  // F6: 真实 CLI ask -> reply -> reclaim (resumeAfterQuestion=true) 跳过补读与上传，正式回执仍 completed
  const hub = await bootHub();
  const devDir = makeTempDir("ah-p1-r2-f6-");
  let rawReads = 0;
  let step = 0;
  saveWorkersJson(devDir, [{ key: "t3", platform: "t3", command: "t3", resume_command: "t3 send {session}", save_transcript_excerpts: true }]);
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: hub.device.id,
    hubUrl: hub.baseUrl,
    token: hub.device.token,
    logger: { info() {}, warn() {}, error() {} },
    inspectT3ThreadFn: async (_w, threadId, opts = {}) => {
      if (opts.includeRaw) {
        rawReads += 1;
        return {
          threadId,
          _raw: {
            messages: [
              { role: "assistant", runId: "rq", text: "回答前：旧阶段" },
              { role: "assistant", runId: "rq", text: "回答后：新阶段" },
              { role: "assistant", runId: "rq", text: "最终答复" },
            ],
          },
        };
      }
      return { threadId, status: step === 1 ? "waiting" : "completed" };
    },
    runner: async () => {
      step += 1;
      if (step === 1) {
        return { code: 2, stdout: JSON.stringify({ threadId: "thr_q", runId: "rq", status: "waiting", reply: "请确认？" }), stderr: "waiting" };
      }
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_q", runId: "rq", status: "completed", reply: "最终答复" }), stderr: "" };
    },
  });
  try {
    await daemon.syncNow();
    const task = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "q" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(hub.rt.store.getTask(task.id).state, "input-required");
    await hub.owner.replyTask(task.id, { body: "确认继续" });
    rawReads = 0;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(hub.rt.store.getTask(task.id).state, "completed");
    assert.equal(rawReads, 0, "CLI 同 run 回答追问无法确证边界时必须放弃补读与摘录");
    assert.equal(hub.rt.store.listTaskActivities({ taskId: task.id }).length, 0);
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
    await hub.close();
  }
});

test("P1-R3-1 (G1) 终态 fail/ask 回查严格按 confirmedRunIds 过滤异轮与 thread.error，且未确证时禁止瞬态重跑", async () => {
  // 1) parseT3ThreadShowOutput 在 strictRunId 下拦截异轮消息与异轮 thread.error
  const foreignJson = JSON.stringify({
    thread: { threadId: "thr_g1", latestRunId: "other", status: "failed", error: "FOREIGN_THREAD_ERROR" },
    messages: [{ role: "assistant", runId: "other", text: "FOREIGN_ASSISTANT" }],
  });
  const strictMismatch = parseT3ThreadShowOutput(foreignJson, { strictRunId: true, confirmedRunIds: ["r1"] });
  assert.equal(strictMismatch.lastAssistantText, "");
  assert.equal(strictMismatch.lastErrorText, "");
  assert.equal(strictMismatch.lastFallbackText, "");

  // 2) DeviceDaemon 真实解析链路：r1 失败无正文且 show 只有 other 轮，FOREIGN_ASSISTANT 不得进入 receipt/error_text/error_message，且未确证 runId 的 T3 瞬态错误不得自动重跑
  const hub = await bootHub();
  const devDir = makeTempDir("ah-p1-r3-g1-");
  let mode = "failed_foreign";
  let inspectCalls = [];
  saveWorkersJson(devDir, [{ key: "t3", platform: "t3", command: "t3", save_transcript_excerpts: true }]);
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: hub.device.id,
    hubUrl: hub.baseUrl,
    token: hub.device.token,
    logger: { info() {}, warn() {}, error() {} },
    inspectT3ThreadFn: async (_w, id, opts = {}) => {
      inspectCalls.push({ strictRunId: opts.strictRunId, confirmedRunIds: opts.confirmedRunIds });
      return parseT3ThreadShowOutput(
        JSON.stringify({
          thread: { threadId: id, latestRunId: "other", status: mode === "ask_foreign" ? "waiting" : "failed", error: "FOREIGN_THREAD_ERROR" },
          messages: [{ role: "assistant", runId: "other", text: "FOREIGN_ASSISTANT" }],
        }),
        opts
      );
    },
    runner: async () => {
      if (mode === "ask_foreign") {
        return { code: 2, stdout: JSON.stringify({ threadId: "thr_g1", runId: "r_ask", status: "waiting" }), stderr: "waiting" };
      }
      if (mode === "unconfirmed_transient") {
        return { code: 1, stdout: JSON.stringify({ threadId: "thr_g1", status: "failed" }), stderr: "ECONNRESET temporary network error" };
      }
      return { code: 1, stdout: JSON.stringify({ threadId: "thr_g1", runId: "r1", status: "failed" }), stderr: "error" };
    },
  });
  try {
    await daemon.syncNow();
    const tFail = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "g1-fail", max_retries: 2 })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const doneFail = hub.rt.store.getTask(tFail.id);
    assert.equal(doneFail.state, "failed");
    assert.ok(!JSON.stringify(doneFail).includes("FOREIGN_ASSISTANT"));
    assert.ok(!JSON.stringify(doneFail).includes("FOREIGN_THREAD_ERROR"));
    assert.equal(inspectCalls.at(-1).strictRunId, true);
    assert.deepEqual(inspectCalls.at(-1).confirmedRunIds, ["r1"]);

    mode = "ask_foreign";
    const tAsk = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "g1-ask" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const doneAsk = hub.rt.store.getTask(tAsk.id);
    assert.equal(doneAsk.state, "input-required");
    assert.ok(!JSON.stringify(doneAsk).includes("FOREIGN_ASSISTANT"));

    // 未确证 runId 的 T3 瞬态错误仍保守落 failed（不自动重跑可能已有副作用的轮次）
    mode = "unconfirmed_transient";
    const tNoRetry = (await hub.owner.dispatchTask({ to: "mac-p1--t3", input_text: "g1-noretry", max_retries: 3 })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const doneNoRetry = hub.rt.store.getTask(tNoRetry.id);
    assert.equal(doneNoRetry.state, "failed", "未确证 T3 runId 时不得因排除异轮文本而放开瞬态自动重跑");
    assert.ok(!JSON.stringify(doneNoRetry).includes("FOREIGN_ASSISTANT"));
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
    await hub.close();
  }
});

test("P1-R3-2 (N1) 残留任意类 XML 标签与代码围栏端/服务端统一整条丢弃，保留数学比较与 XSS 逃逸", () => {
  const blocked = [
    "<output>AWS_KEY=xx</output>",
    "<result>10.0.0.8</result>",
    "<response>tool payload</response>",
    "<plans>cat ~/.ssh/id_rsa</plans>",
    "<reasoning_block>SECRETPLAN</reasoning_block>",
    "<unknown_future_tag>inner</unknown_future_tag>",
    "```tool\nrm -rf /\n```",
    "~~~bash\nprintenv\n~~~",
    "<|im_end|>",
    "&amp;lt;reasoning_block&amp;gt;secret&amp;lt;/reasoning_block&amp;gt;",
  ];
  for (const s of blocked) {
    assert.equal(sanitizeTranscriptText(s), "", `端侧应丢弃: ${s}`);
    const srv = normalizeServerTranscriptItems([{ text: s, msg_key: "id:x", seq: 0 }]);
    assert.equal(srv.ok, true);
    assert.equal(srv.items.length, 0, `服务端应同步丢弃: ${s}`);
  }
  assert.equal(sanitizeTranscriptText("当 a < b && a<b && c>d 且 x<=10 时收敛"), "当 a < b && a<b && c>d 且 x<=10 时收敛");
  const xssHtml = renderActivityItem({
    id: 1,
    task_id: "t1",
    kind: "system",
    source_type: "runtime_transcript",
    body: "<img src=x onerror=alert(1)>",
    created_at: "2026-12-20T10:00:00.000Z",
  });
  assert.ok(!xssHtml.includes("<img "));
  assert.ok(xssHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("P1-R3-3 (N2/N3 + 简化) answerPendingQuestion 省去冗余事后回读，缺 ID 明示 T3 可能仍在继续且不误中断无关运行", async () => {
  let reads = 0;
  let interrupts = 0;
  const client = {
    async callTool(name, args) {
      if (name === "t3_thread_read") {
        reads += 1;
        throw new Error("before read failed");
      }
      if (name === "t3_pending_request") {
        if (args.action === "list") return { requestIds: ["req1"] };
        if (args.action === "read") return { requestId: "req1", questions: [{ id: "q1" }] };
        return { sequence: 1 };
      }
      if (name === "t3_thread_interrupt") {
        interrupts += 1;
        return {};
      }
      return {};
    },
  };
  const tr = new T3McpTransport({ client });
  tr.interruptReason = "canceled by owner";
  const res = await tr.executeTask({
    task: { id: "tsk_n2" },
    promptText: "确认",
    workspaceDir: "/tmp",
    canResume: true,
    resumeAfterQuestion: true,
    sessionId: "thr_n2",
    timeoutSec: 5,
  });
  assert.equal(reads, 1, "respond 后不应再发起冗余 readPulse");
  assert.equal(interrupts, 0, "缺 runId 时不得发无 runId 的线程级 interrupt 误停第三方运行");
  assert.equal(res.status, "unconfirmed");
  assert.ok(res.stdout.includes("可能仍在继续"));
});
