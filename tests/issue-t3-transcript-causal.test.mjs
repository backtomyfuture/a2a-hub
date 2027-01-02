import { pairTestDevice } from "./join-fixture.mjs";
// PR 2 专项测试：T3 多轮过程留痕、正向因果链防串轮、双层结构化里程碑与三层预算。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { T3McpTransport } from "../src/core/t3-mcp-transport.mjs";
import {
  buildTranscriptDedupeKey,
  createT3CausalTracker,
  extractT3TranscriptExcerpts,
  formatSubagentMilestoneText,
  formatTodoMilestoneText,
  parseSubagentMilestone,
  parseTodoListSnapshot,
  parseTranscriptDedupeIdentity,
  parseTranscriptDedupeMeta,
  sanitizeTranscriptText,
  T3_ACTIVITY_SCAN_MAX_CHARS_PER_ITEM,
  T3_TRANSCRIPT_BATCH_MAX_BYTES,
  T3_TRANSCRIPT_MAX_CHARS,
  T3_TRANSCRIPT_MAX_ITEMS,
  T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT,
  T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM,
  T3_TRANSCRIPT_WORKING_MAX_ITEMS,
  trimTranscriptBatchToBytes,
} from "../src/core/t3-transcript.mjs";

function makeTempDir(prefix = "ah-t3-causal-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRealT3Item({
  sourceThreadId = "thr_1",
  runId = "run_4",
  position = 0,
  itemId = "",
  type = "assistant_message",
  text = "",
  status = "completed",
  visibility = "local",
  creationSource = "provider",
  ...extra
} = {}) {
  const id = itemId || `item_${position}`;
  return {
    type,
    itemId: id,
    messageId: type === "assistant_message" ? id : undefined,
    sourceThreadId,
    runId,
    position,
    status,
    visibility,
    creationSource,
    text,
    createdAt: "2026-12-25T09:00:00.000Z",
    ...extra,
  };
}

async function setupHub({ saveTranscript = true } = {}) {
  const dir = makeTempDir("ah-t3-causal-hub-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ah_owner_causal" },
    withDeviceDaemon: false,
  });
  const baseUrl = rt.url;
  const owner = new GatewayClient(baseUrl, { token: "ah_owner_causal" });
  const devRec = await pairTestDevice(owner, { id: "mac-causal", name: "Mac Causal" });
  const otherRec = await pairTestDevice(owner, { id: "mac-other", name: "Other" });
  const deviceClient = new GatewayClient(baseUrl, { token: devRec.token });
  const otherClient = new GatewayClient(baseUrl, { token: otherRec.token });
  await deviceClient.syncDevice("mac-causal", [
    { key: "t3", name: "T3", preset: "t3", platform: "t3", steer_mode: "native", metadata: { save_transcript_excerpts: saveTranscript } },
  ]);
  return {
    dir,
    rt,
    baseUrl,
    owner,
    device: { id: "mac-causal", token: devRec.token },
    deviceClient,
    otherClient,
    async close() {
      await rt.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("CAUSAL-A1 多轮委派 ordinal 4->5->6 正向因果链恢复中间轮汇报且终稿不重复（不把 completedRun.output 误当终稿）", async () => {
  const threadId = "thr_deleg_456";
  const activityItems = [
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_4", position: 0, type: "user_message", creationSource: "mcp", clientRequestId: "ah-launch-tsk_456-n1", text: "开始多轮编排" }),
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_4", position: 1, itemId: "a4", text: "已派发子任务调研" }),
    { type: "subagent", itemId: "sub_1", runId: "run_4", position: 2, title: "代码核查", status: "running", text: "SECRET_SUBAGENT_PROMPT" },
    { type: "notification", itemId: "n5", runId: "run_5", position: 3, text: 'Delegated task "代码核查" finished' },
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_5", position: 4, itemId: "a5", text: "子任务完成，准备汇总验证" }),
    { type: "subagent", itemId: "sub_2", runId: "run_5", position: 5, title: "汇总验证", status: "running", text: "SECRET_SUBAGENT_BODY" },
    { type: "notification", itemId: "n6", runId: "run_6", position: 6, text: 'Delegated task "汇总验证" finished' },
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_6", position: 7, itemId: "a6", text: "最终交付报告" }),
  ];

  let waitStep = 0;
  const milestones = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_project_list") return { projects: [{ id: "p1", workspaceRoot: "/tmp/ws" }] };
        if (name === "t3_thread_launch") return { threadId, runId: "run_4" };
        if (name === "t3_thread_wait") {
          waitStep += 1;
          if (waitStep === 1) {
            // 第一轮 run_4 结束时返回中间轮 output，绝不能被混入 finalReplyTexts
            return { runId: "run_4", status: "completed", output: "已派发子任务调研" };
          }
          // settling 完成时返回权威最终轮 run_6 与最终 output
          return {
            runId: "run_4",
            status: "completed",
            resultRun: { runId: "run_6", status: "completed", output: "最终交付报告" },
          };
        }
        if (name === "t3_thread_read" && args.view === "activity") {
          if (args.itemId) return { thread: { threadId }, items: [] };
          const after = Number.isInteger(args.afterPosition) ? args.afterPosition : -1;
          return {
            thread: { threadId, latestRunId: "run_6", status: "completed" },
            items: activityItems.filter((it) => it.position > after),
            hasMore: false,
            earlierPosition: null,
          };
        }
        if (name === "t3_thread_read" && args.view === "messages") {
          // 模拟终态 30KB 预算截断早期消息
          return {
            thread: { threadId, latestRunId: "run_6", status: "completed", model: "m1" },
            items: [activityItems[7]],
            earlierPosition: 6,
          };
        }
        return {};
      },
    },
    fsImpl: { realpathSync: (p) => p },
  });

  const exec = await transport.executeTask({
    task: { id: "tsk_456" },
    promptText: "执行多轮",
    workspaceDir: "/tmp/ws",
    attemptNonce: "n1",
    saveTranscriptExcerpts: true,
    onMilestones: (m) => milestones.push(...m),
  });

  assert.equal(exec.code, 0);
  const tr = exec._transcriptRead;
  assert.ok(tr, "必须返回 _transcriptRead");
  assert.deepEqual(tr.finalReplyTexts, ["最终交付报告"], "中间轮 completedRun.output 不得混入 finalReplyTexts");
  assert.ok(tr.allowedRunIds.includes("run_5"), "正向因果证明必须晋升中间轮 run_5");
  assert.ok(tr.delegatedIntermediateRunIds.includes("run_4"));
  assert.ok(tr.delegatedIntermediateRunIds.includes("run_5"));
  assert.ok(!tr.delegatedIntermediateRunIds.includes("run_6"), "最终轮 run_6 绝不得进入 delegatedIntermediateRunIds");

  const extracted = extractT3TranscriptExcerpts(tr.readRes, {
    allowedRunIds: tr.allowedRunIds,
    finalRunId: tr.finalRunId,
    delegatedIntermediateRunIds: tr.delegatedIntermediateRunIds,
    finalReplyTexts: tr.finalReplyTexts,
    threadId,
    isCompleted: true,
    initialPartial: Boolean(tr.partial),
  });
  assert.deepEqual(
    extracted.items.map((x) => x.text),
    ["已派发子任务调研", "子任务完成，准备汇总验证"],
    "应保留中间轮唯一阶段汇报且排除最终轮终稿"
  );
  assert.equal(extracted.partial, false, "连续无缺口扫完时不应保留终态 messages 的伪 earlierPosition");
  assert.ok(!JSON.stringify(milestones).includes("SECRET_SUBAGENT"), "subagent 正文绝不得进入里程碑");
});

test("CAUSAL-A2 独立纠偏轮或最终轮仍严格保持 final_reply_conservative 保护", () => {
  const threadId = "thr_indep";
  const items = [
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_a", position: 0, itemId: "a1", text: "中间委派汇报" }),
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_steer", position: 1, itemId: "s1", text: "独立纠偏轮唯一回复" }),
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_final", position: 2, itemId: "f1", text: "最终轮唯一未匹配终稿" }),
  ];
  const res = extractT3TranscriptExcerpts(
    { thread: { threadId }, items },
    {
      allowedRunIds: ["run_a", "run_steer", "run_final"],
      delegatedIntermediateRunIds: ["run_a"],
      finalRunId: "run_final",
      finalReplyTexts: [],
      threadId,
      isCompleted: true,
    }
  );
  assert.deepEqual(res.items.map((x) => x.text), ["中间委派汇报"]);
  assert.equal(res.skippedReasons.final_reply_conservative, 2);

  // 失败态且无可靠终稿证据时保守不盲目放开
  const failedRes = extractT3TranscriptExcerpts(
    { thread: { threadId }, items: [makeRealT3Item({ sourceThreadId: threadId, runId: "run_fail", position: 0, itemId: "x1", text: "失败前唯一输出" })] },
    {
      allowedRunIds: ["run_fail"],
      finalReplyTexts: [],
      threadId,
      isCompleted: false,
    }
  );
  assert.equal(failedRes.items.length, 0);
  assert.equal(failedRes.skippedReasons.final_reply_conservative, 1);
});

test("CAUSAL-A3 桌面端插话与分页缺口严格熔断（0 第三方私有轮泄露），且未证明轮次不进 t3_pulse", async () => {
  // 1) 桌面端 user_message 在视野内 -> 立即熔断
  const tracker1 = createT3CausalTracker({
    threadId: "thr_mix",
    seedRunIds: ["run_1"],
    startPosition: -1,
    clientRequestIds: ["ah-launch-1"],
  });
  const p1 = tracker1.ingestPage({
    items: [
      makeRealT3Item({ sourceThreadId: "thr_mix", runId: "run_1", position: 0, type: "user_message", clientRequestId: "ah-launch-1", text: "任务指令" }),
      makeRealT3Item({ sourceThreadId: "thr_mix", runId: "run_1", position: 1, itemId: "a1", text: "本任务回复" }),
      makeRealT3Item({ sourceThreadId: "thr_mix", runId: "run_web", position: 2, type: "user_message", creationSource: "web", clientRequestId: "web-req-9", text: "机主桌面端插话" }),
      makeRealT3Item({ sourceThreadId: "thr_mix", runId: "run_web", position: 3, itemId: "w1", text: "第三方私有答复" }),
      { type: "notification", itemId: "n_after", runId: "run_after", position: 4, text: 'Delegated task "某任务" finished' },
    ],
  });
  assert.equal(p1.halted, true);
  assert.equal(p1.haltReason, "foreign_user_message");
  assert.deepEqual(tracker1.getConfirmedRunIds(), ["run_1"], "第三方轮次与熔断后的轮次绝不得进入 confirmedRuns");

  // 2) 分页缺口 -> 立即熔断（即使后续看到 notification 也不得晋升）
  const tracker2 = createT3CausalTracker({
    threadId: "thr_gap",
    seedRunIds: ["run_1"],
    startPosition: -1,
    clientRequestIds: ["ah-launch-2"],
  });
  const p2 = tracker2.ingestPage({
    items: [
      makeRealT3Item({ sourceThreadId: "thr_gap", runId: "run_1", position: 0, type: "user_message", clientRequestId: "ah-launch-2", text: "任务指令" }),
      // 跳过 position 1（可能藏着桌面端插话）
      { type: "notification", itemId: "n2", runId: "run_2", position: 2, text: 'Delegated task "隐藏任务" finished' },
      makeRealT3Item({ sourceThreadId: "thr_gap", runId: "run_2", position: 3, itemId: "a2", text: "绝不可晋升" }),
    ],
  });
  assert.equal(p2.halted, true);
  assert.equal(p2.haltReason, "pagination_gap");
  assert.equal(p2.partial, true);
  assert.deepEqual(tracker2.getConfirmedRunIds(), ["run_1"]);

  // 3) 即使关闭 save_transcript_excerpts，t3_pulse 在合法委派唤醒轮可展示摘要，但绝不展示未证明第三方轮
  const t3Calls = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        t3Calls.push({ name, args });
        if (name === "t3_thread_read" && args.view === "activity") {
          return {
            thread: { threadId: "thr_p", latestRunId: "run_wake" },
            items: [
              makeRealT3Item({ sourceThreadId: "thr_p", runId: "run_1", position: 0, type: "user_message", clientRequestId: "ah-launch-p", text: "start" }),
              { type: "subagent", itemId: "sub_p", runId: "run_1", position: 1, title: "巡检", status: "running" },
              { type: "notification", itemId: "np", runId: "run_wake", position: 2, text: 'Delegated task "巡检" finished' },
              makeRealT3Item({ sourceThreadId: "thr_p", runId: "run_wake", position: 3, itemId: "aw", text: "委派唤醒实时进展" }),
            ],
          };
        }
        return {
          thread: { threadId: "thr_p", latestRunId: "run_wake", status: "running" },
          items: [makeRealT3Item({ sourceThreadId: "thr_p", runId: "run_wake", position: 3, itemId: "aw", text: "委派唤醒实时进展" })],
        };
      },
    },
  });
  transport.activeThreadId = "thr_p";
  transport._recordRunId("run_1");
  transport._registerOwnRequestId("ah-launch-p");
  await transport.syncActivity({ collectExcerpts: false, recheckActive: false });
  const pulseOk = await transport.readPulse("thr_p", { strictRunId: true, confirmedRunIds: transport.getConfirmedRunIds() });
  assert.equal(pulseOk.snippet, "委派唤醒实时进展");
  const pulseBlocked = await transport.readPulse("thr_p", { strictRunId: true, confirmedRunIds: ["run_1"] });
  assert.equal(pulseBlocked.snippet, "");
});

test("CAUSAL-B1 单轮 0 中间 assistant_message：todo_list 原地更新 + subagent 启终标题捕获（语义未变不刷屏、正文绝不泄露、过滤降级）", async () => {
  // 纯函数校验
  const todo1 = parseTodoListSnapshot("[completed] 第一步\n[running] 修复边界\n[pending] 跑测试");
  const todo1Same = parseTodoListSnapshot("  [completed]  第一步 \n[running] 修复边界\n[pending] 跑测试");
  assert.equal(todo1.completed, 1);
  assert.equal(todo1.total, 3);
  assert.equal(todo1.activeTitle, "修复边界");
  assert.equal(todo1.signature, todo1Same.signature, "无语义变化签名必须一致");
  assert.equal(formatTodoMilestoneText(todo1), "计划进度（1/3）：进行中「修复边界」");
  assert.equal(
    formatTodoMilestoneText({ completed: 3, total: 3, activeTitle: "" }),
    "计划进度：已完成 3/3 项"
  );
  // 标题被安全过滤拒绝时降级保留计数摘要
  assert.equal(
    formatTodoMilestoneText({ completed: 2, total: 5, activeTitle: "<script>alert(1)</script>" }),
    "计划进度：已完成 2/5 项"
  );

  // Markdown 复选框兼容
  const todoMd = parseTodoListSnapshot("- [x] 完成调研\n- [ ] 实现功能");
  assert.equal(todoMd.completed, 1);
  assert.equal(todoMd.total, 2);

  // Subagent 严格忽略正文 + 过滤降级
  const subRaw = parseSubagentMilestone({
    title: "PR #237 对抗测试",
    status: "completed",
    text: "TOP_SECRET_SUBAGENT_TEXT",
    output: "TOP_SECRET_OUTPUT",
  });
  assert.deepEqual(subRaw, { status: "completed", title: "PR #237 对抗测试", terminal: true });
  assert.equal(formatSubagentMilestoneText(subRaw), "子任务完成：PR #237 对抗测试");
  assert.equal(
    formatSubagentMilestoneText({ status: "completed", title: "```rm -rf /```" }),
    "子任务完成"
  );

  // 端到端 T3McpTransport 原地更新感知
  let phase = 1;
  const emitted = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "todo_1") {
          return {
            items: [{
              type: "todo_list",
              itemId: "todo_1",
              runId: "run_s",
              position: 1,
              text: phase === 1
                ? "[completed] 初始化\n[running] 改代码\n[pending] 测试"
                : phase === 2
                  ? "[completed] 初始化\n[running] 改代码\n[pending] 测试"
                  : "[completed] 初始化\n[completed] 改代码\n[completed] 测试",
            }],
          };
        }
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "sub_1") {
          return {
            items: [{
              type: "subagent",
              itemId: "sub_1",
              runId: "run_s",
              position: 2,
              title: "PR #237 对抗测试",
              status: phase >= 3 ? "completed" : "running",
              text: "NEVER_LEAK_THIS_BODY",
            }],
          };
        }
        if (name === "t3_thread_read" && args.view === "activity") {
          if (phase > 1) return { thread: { threadId: "thr_s" }, items: [], hasMore: false };
          return {
            thread: { threadId: "thr_s" },
            items: [
              makeRealT3Item({ sourceThreadId: "thr_s", runId: "run_s", position: 0, type: "user_message", clientRequestId: "ah-launch-s", text: "go" }),
              { type: "todo_list", itemId: "todo_1", runId: "run_s", position: 1, text: "[completed] 初始化\n[running] 改代码\n[pending] 测试" },
              { type: "subagent", itemId: "sub_1", runId: "run_s", position: 2, title: "PR #237 对抗测试", status: "running", text: "NEVER_LEAK_THIS_BODY" },
            ],
            hasMore: false,
          };
        }
        return {};
      },
    },
  });
  transport.activeThreadId = "thr_s";
  transport._resetTranscriptState({
    startPosition: -1,
    saveTranscriptExcerpts: true,
    onMilestones: (batch) => emitted.push(...batch),
  });
  transport._recordRunId("run_s");
  transport._registerOwnRequestId("ah-launch-s");

  await transport.syncActivity();
  assert.equal(emitted.length, 2, "首轮应产出 1 条 todo + 1 条 subagent 启动");

  phase = 2; // 语义未变
  await transport.syncActivity();
  assert.equal(emitted.length, 2, "语义未变不得重复刷屏");

  phase = 3; // 原地更新完成
  await transport.syncActivity();
  assert.equal(emitted.length, 4, "原地更新应捕获 todo 完成与 subagent 完成");
  assert.equal(formatTodoMilestoneText(emitted[2]), "计划进度：已完成 3/3 项");
  assert.equal(formatSubagentMilestoneText(emitted[3]), "子任务完成：PR #237 对抗测试");
  assert.ok(!JSON.stringify(emitted).includes("NEVER_LEAK_THIS_BODY"));
});

test("CAUSAL-B2 canceled 保留运行中结构化里程碑、拒绝取消后旧 claim_token 补写、运行中关开关立刻拒收并停采、工作态禁长正文", async () => {
  const hub = await setupHub({ saveTranscript: true });
  try {
    const task = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "long task" })).tasks[0];
    const claimed = await hub.deviceClient.claimTask(task.id);
    const claimToken = claimed.task.claim_token;

    // 1) 工作态严禁提交任意长助手正文
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(task.id, {
        phase: "working",
        claimToken,
        items: [{ text: "任意长助手正文不应被工作态接受", msg_key: "id:bad1" }],
      }),
      (e) => e.status === 400 && e.code === "invalid_milestones"
    );

    // 2) 运行中提交合法结构化里程碑
    const sseEvents = [];
    const origPublish = hub.rt.broker.publish.bind(hub.rt.broker);
    hub.rt.broker.publish = (ev) => {
      sseEvents.push(ev);
      return origPublish(ev);
    };
    const w1 = await hub.deviceClient.submitTranscriptExcerpts(task.id, {
      phase: "working",
      claimToken,
      items: [
        { type: "todo_list", completed: 2, total: 5, active_title: "修复边界", msg_key: "todo:1:s1", seq: 0 },
        { type: "subagent", status: "started", title: "对抗测试", msg_key: "sub:1:started", seq: 1 },
      ],
    });
    assert.equal(w1.saved_count, 2);
    assert.ok(sseEvents.some((e) => e.type === "task.activities_updated" && e.taskId === task.id));

    // 错误 claim_token 与其他设备均被拒绝
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(task.id, {
        phase: "working",
        claimToken: "wrong_claim_token",
        items: [{ type: "subagent", status: "completed", title: "对抗测试", msg_key: "sub:1:done" }],
      }),
      (e) => e.status === 409 && e.code === "stale_claim"
    );
    await assert.rejects(
      () => hub.otherClient.submitTranscriptExcerpts(task.id, {
        phase: "working",
        claimToken,
        items: [{ type: "subagent", status: "completed", title: "对抗测试", msg_key: "sub:1:done" }],
      }),
      (e) => e.status === 403
    );

    // 3) 取消任务：保留取消前已落库里程碑，拒绝取消后旧 claim_token 补写
    await hub.owner.cancelTask(task.id, "owner canceled");
    const actsAfterCancel = hub.rt.store.listTaskActivities({ taskId: task.id });
    assert.equal(actsAfterCancel.length, 2);
    assert.equal(actsAfterCancel[0].body, "计划进度（2/5）：进行中「修复边界」");
    assert.equal(actsAfterCancel[1].body, "子任务启动：对抗测试");
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(task.id, {
        phase: "working",
        claimToken,
        items: [{ type: "subagent", status: "completed", title: "晚到完成", msg_key: "sub:1:late" }],
      }),
      (e) => e.status === 409 && e.code === "task_not_working"
    );

    // 4) 运行中关闭开关：Hub 复核拒绝 + DeviceDaemon 立刻停采丢缓存
    const task2 = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "toggle off mid run" })).tasks[0];
    const c2 = await hub.deviceClient.claimTask(task2.id);
    await hub.deviceClient.syncDevice(hub.device.id, [
      { key: "t3", name: "T3", preset: "t3", platform: "t3", steer_mode: "native", metadata: { save_transcript_excerpts: false } },
    ]);
    await assert.rejects(
      () => hub.deviceClient.submitTranscriptExcerpts(task2.id, {
        phase: "working",
        claimToken: c2.task.claim_token,
        items: [{ type: "subagent", status: "started", title: "应被拒绝", msg_key: "sub:2:s" }],
      }),
      (e) => e.status === 403 && e.code === "transcript_excerpts_disabled"
    );

    // 端侧停采丢缓存
    let readsAfterOff = 0;
    const trOff = new T3McpTransport({
      client: {
        async callTool() {
          readsAfterOff += 1;
          return { items: [] };
        },
      },
    });
    trOff.activeThreadId = "thr_off";
    let switchOn = true;
    trOff._resetTranscriptState({
      saveTranscriptExcerpts: true,
      isTranscriptEnabled: () => switchOn,
    });
    trOff._cacheAssistantItem(makeRealT3Item({ sourceThreadId: "thr_off", runId: "r1", position: 1, text: "cached" }));
    assert.equal(trOff._cachedAssistantItems.size, 1);
    switchOn = false;
    const resOff = await trOff.syncActivity();
    assert.equal(resOff.reason, "disabled");
    assert.equal(readsAfterOff, 0);
    assert.equal(trOff._cachedAssistantItems.size, 0, "关开关后必须立即清空缓存");
  } finally {
    await hub.close();
  }
});

test("CAUSAL-C1 answerPendingQuestion 使用 view=activity 建立边界，边界不明时保守放弃该轮摘录", async () => {
  const seenCalls = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        seenCalls.push({ name, args });
        if (name === "t3_thread_read") {
          return {
            thread: { threadId: "thr_q", latestRunId: "run_q", activeRunId: "run_q", itemCount: 5 },
            // 故意缺少 position 与 id，模拟边界不明
            items: [{ type: "assistant_message", runId: "run_q", text: "无位置历史" }],
          };
        }
        if (name === "t3_pending_request" && args.action === "list") return { requestIds: ["req_1"] };
        if (name === "t3_pending_request" && args.action === "read") return { questions: [{ id: "q_1" }] };
        if (name === "t3_pending_request" && args.action === "respond") return { ok: true };
        return {};
      },
    },
  });
  const ans = await transport.answerPendingQuestion("thr_q", "同意");
  assert.equal(ans.responded, true);
  const preRead = seenCalls.find((c) => c.name === "t3_thread_read");
  assert.equal(preRead.args.view, "activity", "answerPendingQuestion 必须使用 view=activity 建立边界");
  assert.equal(ans.preAnswerBoundary.preAnswerBoundaryUnknown, true);

  const ex = extractT3TranscriptExcerpts(
    {
      thread: { threadId: "thr_q" },
      items: [makeRealT3Item({ sourceThreadId: "thr_q", runId: "run_q", position: 10, text: "不应采纳" })],
    },
    {
      allowedRunIds: ["run_q"],
      threadId: "thr_q",
      preAnswerBoundary: ans.preAnswerBoundary,
      isCompleted: true,
    }
  );
  assert.equal(ex.items.length, 0);
  assert.equal(ex.partial, true);
  assert.equal(ex.skippedReasons.pre_answer_boundary_unknown, 1);
});

test("CAUSAL-C2 有界补读 textTruncated、500 字脱敏不腰斩 [REDACTED]、64 KiB UTF-8 裁剪、30 条额度与先去重再扣额度", async () => {
  // 1) 有界补读（最多 2 次）
  const chunkCalls = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "msg_ok") {
          chunkCalls.push(args.textOffset);
          if (args.textOffset === 4000) return { items: [{ itemId: "msg_ok", text: "B".repeat(4000), textTruncated: true }] };
          return { items: [{ itemId: "msg_ok", text: "C".repeat(100), textTruncated: false }] };
        }
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "msg_too_long") {
          return { items: [{ itemId: "msg_too_long", text: "X".repeat(9000), textTruncated: false }] };
        }
        if (name === "t3_thread_read" && args.view === "activity") {
          return {
            thread: { threadId: "thr_bf" },
            items: [
              makeRealT3Item({ sourceThreadId: "thr_bf", runId: "r_bf", position: 0, itemId: "msg_ok", text: "A".repeat(4000), textTruncated: true }),
              makeRealT3Item({ sourceThreadId: "thr_bf", runId: "r_bf", position: 1, itemId: "msg_too_long", text: "Y".repeat(4000), textTruncated: true }),
            ],
            hasMore: false,
          };
        }
        return {};
      },
    },
  });
  transport.activeThreadId = "thr_bf";
  transport._resetTranscriptState({ startPosition: -1, saveTranscriptExcerpts: true });
  transport._recordRunId("r_bf");
  await transport.syncActivity();
  assert.deepEqual(chunkCalls, [4000, 8000], "应按 textOffset 最多有界补读 2 次");
  assert.equal(transport._cachedAssistantItems.get("msg_ok")?.text.length, 8100);
  assert.equal(transport._cachedAssistantItems.has("msg_too_long"), false, "超 12000 字符上限的条目必须弃用");
  assert.equal(transport._activityPartial, true, "弃用超限条目必须标 partial=true");

  // 2) >500 字先脱敏再截断且绝不腰斩 [REDACTED]
  const longSecret = `${"甲".repeat(495)} Bearer sk-supersecret123456789 尾巴`;
  const safe = sanitizeTranscriptText(longSecret, T3_TRANSCRIPT_MAX_CHARS);
  assert.ok(safe.length <= T3_TRANSCRIPT_MAX_CHARS);
  assert.ok(!safe.includes("sk-supersecret"));
  assert.ok(!/\[REDACT(?!ED\])/.test(safe), `不得腰斩 [REDACTED]: ${safe}`);

  // 3) UTF-8 JSON 字节数 64 KiB 优雅裁剪（含多字节中文）
  const bigItems = Array.from({ length: 60 }, (_, i) => ({
    text: `${"汉".repeat(480)}${i}`,
    msg_key: `id:b${i}`,
    seq: i,
  }));
  const trimmed = trimTranscriptBatchToBytes({ items: bigItems, partial: false }, T3_TRANSCRIPT_BATCH_MAX_BYTES);
  assert.ok(trimmed.bytes <= T3_TRANSCRIPT_BATCH_MAX_BYTES);
  assert.ok(trimmed.dropped > 0);
  assert.equal(trimmed.partial, true);

  // 4) 稳定去重身份（seq/partial 变化不产生新身份）
  const k1 = buildTranscriptDedupeKey({ taskId: "t1", attemptId: "a1", seq: 0, msgKey: "id:m1", partial: false });
  const k2 = buildTranscriptDedupeKey({ taskId: "t1", attemptId: "a1", seq: 7, msgKey: "id:m1", partial: true });
  assert.equal(parseTranscriptDedupeIdentity(k1).stable_key, parseTranscriptDedupeIdentity(k2).stable_key);
  assert.equal(parseTranscriptDedupeMeta(k2).partial, true);

  // 5) 30 条总额度（运行中 <=10）+ 先去重再扣额度 + partial 空新增提示（HTTP 与内嵌一致）
  const hub = await setupHub({ saveTranscript: true });
  try {
    const task = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "quota test" })).tasks[0];
    const claimed = await hub.deviceClient.claimTask(task.id);
    const claimToken = claimed.task.claim_token;

    // 工作态最多 10 条（分两批共 12 条新里程碑 -> 只落 10 条）
    const mBatch1 = Array.from({ length: 8 }, (_, i) => ({
      type: "subagent",
      status: "started",
      title: `子任务 ${i}`,
      msg_key: `sub:${i}:started`,
      seq: i,
    }));
    const wm1 = await hub.deviceClient.submitTranscriptExcerpts(task.id, { phase: "working", claimToken, items: mBatch1 });
    assert.equal(wm1.saved_count, 8);

    // 第二批包含 1 条重叠（改了 seq）+ 3 条新的 -> 先去重再扣额度，应保存 2 条、去重 1 条、超限丢弃 1 条
    const wm2 = await hub.deviceClient.submitTranscriptExcerpts(task.id, {
      phase: "working",
      claimToken,
      items: [
        { type: "subagent", status: "started", title: "子任务 0", msg_key: "sub:0:started", seq: 99 },
        { type: "subagent", status: "started", title: "子任务 8", msg_key: "sub:8:started", seq: 1 },
        { type: "subagent", status: "started", title: "子任务 9", msg_key: "sub:9:started", seq: 2 },
        { type: "subagent", status: "started", title: "子任务 10", msg_key: "sub:10:started", seq: 3 },
      ],
    });
    assert.equal(wm2.deduplicated_count, 1);
    assert.equal(wm2.saved_count, 2);
    assert.equal(wm2.dropped_by_cap, 1);
    assert.equal(wm2.partial, true);

    // 终态总额度 30 条（已有 10 条里程碑 -> 终态还能再落 20 条）
    const done = await hub.deviceClient.complete(task.id, { text: "ok", claimToken });
    assert.equal(done.transcript_grant.max_items, T3_TRANSCRIPT_MAX_ITEMS);
    assert.equal(done.transcript_grant.max_working_items, T3_TRANSCRIPT_WORKING_MAX_ITEMS);
    assert.equal(done.transcript_grant.max_chars, T3_TRANSCRIPT_MAX_CHARS);

    const termItems = [
      { text: "子任务启动：子任务 0", msg_key: "sub:0:started", seq: 90 },
      ...Array.from({ length: 21 }, (_, i) => ({
        text: `终端摘录 ${i}`,
        msg_key: `id:t${i}`,
        seq: i,
      })),
    ];
    const termRes = await hub.deviceClient.submitTranscriptExcerpts(task.id, {
      grantToken: done.transcript_grant.token,
      items: termItems,
      partial: false,
    });
    assert.equal(termRes.deduplicated_count, 1, "终态重叠工作态条目必须先去重");
    assert.equal(termRes.saved_count, 20);
    assert.equal(termRes.dropped_by_cap, 1);
    assert.equal(termRes.partial, true);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: task.id }).length, 30);

    // partial: true 且本批未新增行时仍写入轻提示（未达上限）
    const taskP = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "partial notice" })).tasks[0];
    const cP = await hub.deviceClient.claimTask(taskP.id);
    const doneP = await hub.deviceClient.complete(taskP.id, { text: "ok", claimToken: cP.task.claim_token });
    const pRes = await hub.deviceClient.submitTranscriptExcerpts(taskP.id, {
      grantToken: doneP.transcript_grant.token,
      items: [],
      partial: true,
    });
    assert.equal(pRes.saved_count, 1);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: taskP.id })[0].body, T3_TRANSCRIPT_PARTIAL_NOTICE_TEXT);

    // 内嵌 createInProcessDeviceClient 支持同样工作态里程碑通道
    const inClient = createInProcessDeviceClient({
      store: hub.rt.store,
      taskService: hub.rt.taskService,
      broker: hub.rt.broker,
      deviceId: hub.device.id,
      configDir: hub.dir,
    });
    const tIn = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "inproc milestone" })).tasks[0];
    const cIn = await inClient.claimTask(tIn.id);
    const mIn = await inClient.submitTranscriptExcerpts(tIn.id, {
      phase: "working",
      claimToken: cIn.task.claim_token,
      items: [{ type: "todo_list", completed: 1, total: 2, active_title: "内嵌验证", msg_key: "todo:in:1" }],
    });
    assert.equal(mIn.saved_count, 1);
    assert.equal(hub.rt.store.listTaskActivities({ taskId: tIn.id })[0].body, "计划进度（1/2）：进行中「内嵌验证」");
  } finally {
    await hub.close();
  }
});

test("CAUSAL-C3 新 Device + 旧 Hub（10/240 grant）预算协商兼容", async () => {
  const devDir = makeTempDir("ah-t3-oldhub-");
  const uploaded = [];
  saveWorkersJson(devDir, [{ key: "t3", platform: "t3", command: "t3", save_transcript_excerpts: true }]);
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-old",
    hubUrl: "http://127.0.0.1:1",
    token: "ah_dev_old",
    logger: { info() {}, warn() {}, error() {} },
    client: {
      async submitTranscriptExcerpts(taskId, payload) {
        uploaded.push({ taskId, ...payload });
        return { ok: true, saved_count: payload.items.length };
      },
    },
  });
  try {
    daemon._loadWorkersIfChanged();
    const items = Array.from({ length: 15 }, (_, i) =>
      makeRealT3Item({ sourceThreadId: "thr_old", runId: "r_old", position: i, itemId: `m${i}`, text: `${"测".repeat(300)}_${i}` })
    );
    daemon._scheduleTranscriptUpload({
      task: { id: "tsk_old" },
      worker: daemon.workers[0],
      // 旧 Hub 只允许 10 条 × 240 字符
      grant: { token: "ah_tr_oldhub_token_123456", max_items: 10, max_chars: 240 },
      sessionId: "thr_old",
      mcpTranscriptRead: {
        readRes: { thread: { threadId: "thr_old" }, items },
        threadId: "thr_old",
        allowedRunIds: ["r_old"],
        finalReplyTexts: [items[14].text],
        isCompleted: true,
      },
    });
    await daemon.flushTranscriptUploads();
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0].items.length, 10, "应平稳降级到旧 Hub 的 max_items=10");
    assert.ok(uploaded[0].items.every((it) => it.text.length <= 240), "应平稳降级到旧 Hub 的 max_chars=240");
    assert.equal(uploaded[0].partial, true);
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("CAUSAL-R1 [P0-1] 30KB 预算下 152 步线程采用紧凑扫描 800 字扫完全部，且截断 todo_list 延后 4000 字拉全后再发", async () => {
  const threadId = "thr_30kb_152";
  const allItems = [];
  for (let i = 0; i < 152; i += 1) {
    if (i === 0) {
      allItems.push(makeRealT3Item({ sourceThreadId: threadId, runId: "r_long", position: i, type: "user_message", clientRequestId: "ah-launch-152", text: "go" }));
    } else if (i === 10) {
      allItems.push({
        type: "todo_list",
        itemId: "todo_big",
        runId: "r_long",
        position: i,
        text: "[completed] S1\n[completed] S2\n[running] S3\n[pending] S4\n[pending] S5",
      });
    } else if (i === 75 || i === 130) {
      allItems.push(makeRealT3Item({ sourceThreadId: threadId, runId: "r_long", position: i, itemId: `stage_${i}`, text: `第 ${i} 步阶段汇报` }));
    } else if (i === 151) {
      allItems.push(makeRealT3Item({ sourceThreadId: threadId, runId: "r_long", position: i, itemId: "final_151", text: "最终答复 151" }));
    } else {
      allItems.push({
        type: "command_execution",
        itemId: `cmd_${i}`,
        runId: "r_long",
        position: i,
        text: "X".repeat(3800),
      });
    }
  }

  const scanMaxCharsSeen = [];
  const todoRecheckMaxCharsSeen = [];
  const emitted = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "todo_big") {
          todoRecheckMaxCharsSeen.push(args.maxCharsPerItem);
          return { items: [allItems[10]] };
        }
        if (name === "t3_thread_read" && args.view === "activity") {
          const cap = Number(args.maxCharsPerItem || 4000);
          scanMaxCharsSeen.push(cap);
          const after = Number.isInteger(args.afterPosition) ? args.afterPosition : -1;
          const rest = allItems.filter((it) => it.position > after);
          // 模拟真实 T3 30KB 预算按 maxCharsPerItem 装页
          const page = [];
          let bytes = 0;
          for (const it of rest) {
            const rawText = typeof it.text === "string" ? it.text : "";
            const clipped = rawText.length > cap ? rawText.slice(0, cap) : rawText;
            const entry = {
              ...it,
              text: clipped,
              ...(rawText.length > cap ? { textTruncated: true, nextTextOffset: cap } : {}),
            };
            // 模拟截断 todo_list 在紧凑扫描页带 textTruncated: true
            if (it.itemId === "todo_big" && cap < 4000) {
              entry.text = "[completed] S1\n";
              entry.textTruncated = true;
            }
            const sz = Buffer.byteLength(JSON.stringify(entry), "utf8");
            if (page.length > 0 && bytes + sz > 30_000) break;
            page.push(entry);
            bytes += sz;
            if (page.length >= (args.limit || 50)) break;
          }
          const lastPos = page.length ? page[page.length - 1].position : after;
          return {
            thread: { threadId, latestRunId: "r_long" },
            items: page,
            hasMore: lastPos < allItems.length - 1,
            earlierPosition: null,
          };
        }
        return {};
      },
    },
  });
  transport.activeThreadId = threadId;
  transport._resetTranscriptState({
    startPosition: -1,
    saveTranscriptExcerpts: true,
    onMilestones: (m) => emitted.push(...m),
  });
  transport._recordRunId("r_long");
  transport._registerOwnRequestId("ah-launch-152");

  const syncRes = await transport.syncActivity({ maxPages: 16, forTerminal: true, recheckActive: true });
  assert.equal(scanMaxCharsSeen.every((c) => c === T3_ACTIVITY_SCAN_MAX_CHARS_PER_ITEM), true, "扫描页必须使用紧凑 800 字预算");
  assert.equal(syncRes.state.cursor, 151, "152 步线程应在 16 页内完整扫到末尾");
  assert.equal(syncRes.state.partial, false, "扫完所有分页后 hasMore 应清零，partial=false");
  assert.ok(transport._cachedAssistantItems.has("stage_75"));
  assert.ok(transport._cachedAssistantItems.has("stage_130"));
  assert.deepEqual(todoRecheckMaxCharsSeen, [T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM], "被截断 todo_list 必须以 4000 字拉全");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].completed, 2);
  assert.equal(emitted[0].total, 5, "不得发出截断 todo_list 的残缺分母 1/1");
});

test("CAUSAL-R2 [P0-2] 多页 hasMore: true -> false 清零 partial，永久性缺口仍保持 partial=true", () => {
  const tracker = createT3CausalTracker({
    threadId: "thr_mp",
    seedRunIds: ["r1"],
    startPosition: -1,
    clientRequestIds: ["ah-launch-mp"],
  });
  const p1 = tracker.ingestPage({
    items: [
      makeRealT3Item({ sourceThreadId: "thr_mp", runId: "r1", position: 0, type: "user_message", clientRequestId: "ah-launch-mp", text: "go" }),
    ],
    hasMore: true,
  });
  assert.equal(p1.partial, true, "还有下一页时瞬态 partial=true");
  const p2 = tracker.ingestPage({
    items: [makeRealT3Item({ sourceThreadId: "thr_mp", runId: "r1", position: 1, itemId: "a1", text: "done" })],
    hasMore: false,
  });
  assert.equal(p2.partial, false, "全部扫完后 partial 必须清零");
  assert.equal(tracker.getState().partial, false);

  // 一旦出现 truncated 或分页缺口，后续 hasMore: false 也不得清零
  const tGap = createT3CausalTracker({ threadId: "thr_mg", seedRunIds: ["r1"], startPosition: -1 });
  tGap.ingestPage({ items: [makeRealT3Item({ sourceThreadId: "thr_mg", runId: "r1", position: 0, text: "a" })], truncated: true, hasMore: true });
  const g2 = tGap.ingestPage({ items: [makeRealT3Item({ sourceThreadId: "thr_mg", runId: "r1", position: 1, text: "b" })], hasMore: false });
  assert.equal(g2.partial, true, "永久性 truncated 不得被下一页 hasMore: false 清零");
});

test("CAUSAL-R3 [P0-3] preAnswerBoundary（含 unknown 与 excludeItemIds）严禁旧轮 todo_list/subagent 泄漏进工作态里程碑", async () => {
  for (const scenario of ["known", "unknown"]) {
    const emitted = [];
    const transport = new T3McpTransport({
      client: {
        async callTool(name, args) {
          if (name === "t3_thread_read" && args.view === "activity") {
            return {
              thread: { threadId: "thr_pb" },
              items: [
                { type: "todo_list", itemId: "old_todo", runId: "run_q", position: 2, text: "[running] 旧轮待办" },
                { type: "subagent", itemId: "old_sub", runId: "run_q", position: 3, title: "旧轮子任务", status: "running" },
                { type: "todo_list", itemId: "new_todo", runId: "run_q", position: 6, text: "[running] 新轮待办" },
              ],
              hasMore: false,
            };
          }
          return {};
        },
      },
    });
    transport.activeThreadId = "thr_pb";
    transport._resetTranscriptState({
      startPosition: scenario === "known" ? 1 : -1,
      saveTranscriptExcerpts: true,
      onMilestones: (m) => emitted.push(...m),
    });
    transport._preAnswerBoundary = scenario === "known"
      ? { excludeItemIds: ["old_todo", "old_sub"], minPositionAfter: 5, preAnswerBoundaryUnknown: false }
      : { excludeItemIds: [], minPositionAfter: null, preAnswerBoundaryUnknown: true };
    transport._recordRunId("run_q");

    await transport.syncActivity();
    if (scenario === "known") {
      assert.deepEqual(emitted.map((m) => m.msg_key.split(":")[1]), ["new_todo"], "必须过滤回答前 todo_list/subagent");
    } else {
      assert.equal(emitted.length, 0, "preAnswerBoundaryUnknown=true 时不得发任何工作态里程碑");
    }
  }
});

test("CAUSAL-R4 [P1-1] 非字符串恶意字段返回 HTTP 400（绝不 500），且 phase=terminal 严禁借 claim_token 绕进工作态", async () => {
  const hub = await setupHub({ saveTranscript: true });
  try {
    const task = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "malicious" })).tasks[0];
    const claimed = await hub.deviceClient.claimTask(task.id);
    const claimToken = claimed.task.claim_token;

    const badPayloads = [
      { phase: { toString: 1 }, claim_token: claimToken, items: [] },
      { phase: "working", claim_token: { toString: 1 }, items: [] },
      { phase: "working", claim_token: claimToken, items: [{ type: { toString: 1 } }] },
      { phase: "working", claim_token: claimToken, items: [{ type: "subagent", status: { toString: 1 } }] },
      { phase: "working", claim_token: claimToken, items: [{ type: "todo_list", total: { toString: 1 }, completed: 0 }] },
      { phase: "working", claim_token: claimToken, items: [{ type: "todo_list", total: 3, completed: { toString: 1 } }] },
      { phase: "bogus", claim_token: claimToken, items: [] },
    ];
    for (const payload of badPayloads) {
      const resp = await fetch(`${hub.baseUrl}/api/v1/tasks/${task.id}/transcript-excerpts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${hub.device.token}`,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(resp.status, 400, `恶意 payload 必须返 400，实际=${resp.status} payload=${JSON.stringify(payload)}`);
    }

    // phase="terminal" 即使带有效 claim_token 也必须走终态 ah_tr_ 授权校验
    const termBypass = await fetch(`${hub.baseUrl}/api/v1/tasks/${task.id}/transcript-excerpts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hub.device.token}`,
      },
      body: JSON.stringify({
        phase: "terminal",
        claim_token: claimToken,
        items: [{ type: "subagent", status: "started", title: "绕过测试", msg_key: "sub:bypass:s" }],
      }),
    });
    assert.equal(termBypass.status, 403, "phase=terminal 严禁借 claim_token 绕进工作态");
    const bypassJson = await termBypass.json();
    assert.equal(bypassJson.error, "invalid_grant");
  } finally {
    await hub.close();
  }
});

test("CAUSAL-R5 [P1-2] 续接线程即使关闭摘录开关，发单前仍建立 startPosition 边界以免 t3_pulse 纯因果核验被旧轮熔断", async () => {
  const threadId = "thr_resume_off";
  const allItems = [
    // 旧轮第三方历史（position 0..1）
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_prev", position: 0, type: "user_message", creationSource: "web", text: "旧任务指令" }),
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_prev", position: 1, itemId: "p1", text: "旧任务回复" }),
    // 本轮续接（position 2..5）
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_cur", position: 2, type: "user_message", creationSource: "mcp", text: "续接任务" }),
    { type: "subagent", itemId: "sub_cur", runId: "run_cur", position: 3, title: "子检查", status: "running" },
    { type: "notification", itemId: "n_cur", runId: "run_wake", position: 4, text: 'Delegated task "子检查" finished' },
    makeRealT3Item({ sourceThreadId: threadId, runId: "run_wake", position: 5, itemId: "aw_cur", text: "续接委派实时进展" }),
  ];

  let sent = false;
  let checkedPulse = null;
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_thread_read" && args.view === "activity") {
          if (!sent) {
            return { thread: { threadId, itemCount: 2 }, items: allItems.slice(0, 2) };
          }
          const after = Number.isInteger(args.afterPosition) ? args.afterPosition : -1;
          return { thread: { threadId, latestRunId: "run_wake" }, items: allItems.filter((it) => it.position > after), hasMore: false };
        }
        if (name === "t3_thread_send") {
          sent = true;
          return { runId: "run_cur", delivery: "started" };
        }
        if (name === "t3_thread_wait") {
          if (!checkedPulse) {
            await transport.syncActivity({ collectExcerpts: false, recheckActive: false });
            checkedPulse = await transport.readPulse(threadId, { strictRunId: true, confirmedRunIds: transport.getConfirmedRunIds() });
          }
          return { status: "completed", resultRun: { runId: "run_wake", status: "completed", output: "done" } };
        }
        if (name === "t3_thread_read" && args.view === "messages") {
          return { thread: { threadId, status: "completed" }, items: [allItems[5]] };
        }
        return { thread: { threadId, latestRunId: "run_wake" }, items: [allItems[5]] };
      },
    },
  });
  await transport.executeTask({
    task: { id: "tsk_res_off" },
    promptText: "续接",
    workspaceDir: "/tmp",
    canResume: true,
    sessionId: threadId,
    saveTranscriptExcerpts: false,
  });
  assert.equal(checkedPulse?.snippet, "续接委派实时进展", "关开关续接时 t3_pulse 必须成功晋升 run_wake 且不被旧轮 user_message 熔断");
});

test("CAUSAL-R6 [P1-3] :thread-send:<clientRequestId> 精确全等匹配（含 decodeURIComponent），禁止宽松子串匹配", () => {
  const tracker = createT3CausalTracker({
    threadId: "thr_tsend",
    seedRunIds: ["run_1"],
    startPosition: -1,
    clientRequestIds: ["ah-steer-s1"],
  });
  const res = tracker.ingestPage({
    items: [
      // 无顶层 clientRequestId，仅在 messageId 尾部携带 :thread-send:ah-steer-s1
      { type: "user_message", messageId: "msg:abc:thread-send:ah-steer-s1", runId: "run_q_untracked", position: 0, text: "纠偏" },
      // 伪造前缀/后缀包含子串，必须被拒收并熔断
      { type: "user_message", messageId: "msg:def:thread-send:ah-steer-s1-evil", runId: "run_evil", position: 1, text: "冒充" },
    ],
  });
  assert.equal(res.halted, true);
  assert.equal(res.haltReason, "foreign_user_message");

  // 单独校验合法 encoded :thread-send: 不触发熔断
  const trackerOk = createT3CausalTracker({
    threadId: "thr_tsend_ok",
    seedRunIds: ["run_1"],
    startPosition: -1,
    clientRequestIds: ["ah-steer-a:b"],
  });
  const okRes = trackerOk.ingestPage({
    items: [
      { type: "user_message", messageId: "msg:1:thread-send:ah-steer-a%3Ab", runId: "run_q2", position: 0, text: "纠偏" },
    ],
  });
  assert.equal(okRes.halted, false, "精确匹配 decodeURIComponent 后的 :thread-send: 后缀不得误熔断");
});

test("CAUSAL-R7 [P1-4] DeviceDaemon 终态前有界等待最后一批里程碑落定，避免 complete() 抢先触发 409 task_not_working", async () => {
  const hub = await setupHub({ saveTranscript: true });
  const devDir = makeTempDir("ah-t3-flush-");
  saveWorkersJson(devDir, [{ key: "t3", platform: "t3", command: "t3", save_transcript_excerpts: true }]);
  let milestoneAttempts = 0;
  let milestoneStatuses = [];
  const origSubmit = GatewayClient.prototype.submitTranscriptExcerpts;
  const origFetch = globalThis.fetch;
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: hub.device.id,
    hubUrl: hub.baseUrl,
    token: hub.device.token,
    t3PulseIntervalMs: 0,
    logger: { info() {}, warn() {}, error() {} },
    validateWorker: null,
    t3McpTransportFactory: () => ({
      launched: true,
      activeThreadId: "thr_flush",
      getObservedRunIds: () => ["r_fl"],
      getConfirmedRunIds: () => ["r_fl"],
      stopTranscriptCollection() {},
      async executeTask({ onMilestones }) {
        onMilestones?.([{ type: "todo_list", completed: 3, total: 3, active_title: "", msg_key: "todo:fl:done" }]);
        return { code: 0, stdout: JSON.stringify({ threadId: "thr_flush", runId: "r_fl", status: "completed", reply: "all done" }), stderr: "", sessionId: "thr_flush", status: "completed" };
      },
      async interrupt() {},
    }),
  });
  daemon._inspectT3Mcp = () => ({ ready: true, state: "ready", auth_state: "authorized" });
  // 给工作态里程碑上报增加 60ms 延迟，验证 complete() 会等待其落定而不是抢跑 409
  daemon.client.submitTranscriptExcerpts = async function (taskId, payload) {
    if (payload?.phase === "working") {
      milestoneAttempts += 1;
      await new Promise((r) => setTimeout(r, 60));
      try {
        const res = await origSubmit.call(this, taskId, payload);
        milestoneStatuses.push(200);
        return res;
      } catch (err) {
        milestoneStatuses.push(err?.status || 500);
        throw err;
      }
    }
    return origSubmit.call(this, taskId, payload);
  };
  try {
    await daemon.syncNow();
    const task = (await hub.owner.dispatchTask({ to: "mac-causal--t3", input_text: "flush test" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    await daemon.flushTranscriptUploads();
    assert.equal(hub.rt.store.getTask(task.id).state, "completed");
    assert.equal(milestoneAttempts, 1);
    assert.deepEqual(milestoneStatuses, [200], "最终里程碑必须在 complete() 前落库返回 200");
    assert.equal(hub.rt.store.listTaskActivities({ taskId: task.id })[0].body, "计划进度：已完成 3/3 项");
  } finally {
    globalThis.fetch = origFetch;
    await daemon.stop().catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
    await hub.close();
  }
});

test("CAUSAL-R8 [P1-5] 严格拦截未派发与标题不匹配的第三方子任务唤醒，保留 Background activity updated", () => {
  // (a) 本轮未派发任何 subagent，历史遗留第三方子任务通知必须拒收
  const t1 = createT3CausalTracker({ threadId: "thr_w1", seedRunIds: ["r1"], startPosition: -1 });
  t1.ingestPage({
    items: [
      makeRealT3Item({ sourceThreadId: "thr_w1", runId: "r1", position: 0, itemId: "a1", text: "doing work" }),
      { type: "notification", itemId: "n1", runId: "r_foreign", position: 1, text: 'Delegated task "私有任务" finished' },
    ],
  });
  assert.deepEqual(t1.getConfirmedRunIds(), ["r1"], "无已知 subagent 时严禁晋升点名子任务唤醒");

  // (b) 本轮派发了「任务A」，通知是「私有任务B」必须拒收
  const t2 = createT3CausalTracker({ threadId: "thr_w2", seedRunIds: ["r1"], startPosition: -1 });
  t2.ingestPage({
    items: [
      { type: "subagent", itemId: "sub_a", runId: "r1", position: 0, title: "任务A", status: "running" },
      { type: "notification", itemId: "n2", runId: "r_foreign_b", position: 1, text: 'Delegated task "私有任务B" finished' },
    ],
  });
  assert.deepEqual(t2.getConfirmedRunIds(), ["r1"], "标题不匹配的子任务唤醒严禁晋升");

  // (c) 紧承已确认轮次无缺口无外部消息的 Background activity updated 允许晋升
  const t3 = createT3CausalTracker({ threadId: "thr_w3", seedRunIds: ["r1"], startPosition: -1 });
  t3.ingestPage({
    items: [
      { type: "command_execution", itemId: "c1", runId: "r1", position: 0, text: "npm test" },
      { type: "notification", itemId: "n3", runId: "r_bg", position: 1, text: "Background activity updated" },
    ],
  });
  assert.deepEqual(t3.getConfirmedRunIds(), ["r1", "r_bg"]);
});

test("CAUSAL-R9 [P1-6] _backfillTruncatedAssistant 优先遵循 T3 官方 nextTextOffset，防重叠或死循环", async () => {
  const offsetsSeen = [];
  const transport = new T3McpTransport({
    client: {
      async callTool(name, args) {
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "m_off") {
          offsetsSeen.push(args.textOffset);
          if (args.textOffset === 120) {
            return { items: [{ itemId: "m_off", text: "SECOND", textTruncated: true, nextTextOffset: 250 }] };
          }
          return { items: [{ itemId: "m_off", text: "THIRD", textTruncated: false }] };
        }
        if (name === "t3_thread_read" && args.view === "activity" && args.itemId === "m_stall") {
          return { items: [{ itemId: "m_stall", text: "LOOP", textTruncated: true, nextTextOffset: 50 }] };
        }
        if (name === "t3_thread_read" && args.view === "activity") {
          return {
            thread: { threadId: "thr_off" },
            items: [
              makeRealT3Item({ sourceThreadId: "thr_off", runId: "r_off", position: 0, itemId: "m_off", text: "FIRST:", textTruncated: true, nextTextOffset: 120 }),
              makeRealT3Item({ sourceThreadId: "thr_off", runId: "r_off", position: 1, itemId: "m_stall", text: "STALL:", textTruncated: true, nextTextOffset: 50 }),
            ],
            hasMore: false,
          };
        }
        return {};
      },
    },
  });
  transport.activeThreadId = "thr_off";
  transport._resetTranscriptState({ startPosition: -1, saveTranscriptExcerpts: true });
  transport._recordRunId("r_off");
  await transport.syncActivity();
  assert.deepEqual(offsetsSeen, [120, 250], "必须严格使用 T3 官方 nextTextOffset");
  assert.equal(transport._cachedAssistantItems.get("m_off")?.text, "FIRST:SECONDTHIRD");
  assert.equal(transport._cachedAssistantItems.has("m_stall"), false, "nextTextOffset 未推进必须中止并丢弃");
  assert.equal(transport._activityPartial, true);
});
