// PR1 (#253) 严格 Claude/Codex JSONL 协议判定、主帧归属、多轮与迟到终态、i18n 与旧 CLI 兼容测试集。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { classifyFailure } from "../src/core/failure-classify.mjs";
import { localizeHubSystemText } from "../src/core/i18n.mjs";
import {
  buildSafeStrictStreamFailure,
  classifyStreamEvent,
  createEventStreamState,
  isLegacyClaudeStaleSessionStream,
  parseCliOutput,
  validateCliStreamCompletion,
} from "../src/core/receipt.mjs";
import { mkTmp, rmTmp } from "./fixtures/pr1-test-helpers.mjs";


test("R3-FIX-F4/F5/F6/EXTRA: 重连清除边界、turn.started 重置、late/stale/cross/mixed/error-cut 与非成功 subtype", () => {
  const sid = { type: "thread.started", thread_id: "t1" };
  const start = { type: "turn.started" };
  const end = { type: "turn.completed" };
  const finalAns = (txt = "PRIVATE_STAGE") => ({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: txt } });
  const commentary = { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "PRIVATE_STAGE" } };

  // F4 正向：Reconnecting 警告可被 turn.completed 清除
  const okReconn = parseCliOutput(
    [sid, start, { type: "error", message: "Reconnecting... 1/5", error: { codexErrorInfo: "responseStreamDisconnected" } }, finalAns("RECOVERED"), end]
      .map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(okReconn.isError, false);
  assert.equal(okReconn.hasFinalResult, true);
  assert.equal(okReconn.text, "RECOVERED");

  // F4 负向：非重连 error 或带致命 codexErrorInfo 或 turn.failed 不得被 turn.completed 吞掉
  for (const [label, frames] of [
    ["non_reconnect_error", [sid, start, { type: "error", message: "Invalid API key" }, finalAns("BAD"), end]],
    ["fatal_codex_info", [sid, start, { type: "error", message: "Reconnecting... 1/5", error: { codexErrorInfo: "unauthorized" } }, finalAns("BAD"), end]],
    ["turn_failed_before_end", [sid, start, { type: "turn.failed", error: { message: "boom" } }, finalAns("BAD"), end]],
    ["turn_failed_after_end", [sid, start, finalAns("BAD"), end, { type: "turn.failed", error: { message: "boom" } }]],
  ]) {
    const p = parseCliOutput(frames.map(JSON.stringify).join("\n"), { outputMode: "jsonl", workerPlatform: "codex" });
    assert.equal(p.isError, true, `${label} 必须保留错误状态`);
    assert.equal(p.hasFinalResult, false, `${label} 不得标为 hasFinalResult`);
  }

  // F5 正常两轮：应取第二轮终稿
  const twoTurnsOk = parseCliOutput(
    [sid, start, finalAns("FIRST"), end, start, finalAns("SECOND"), end].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(twoTurnsOk.isError, false);
  assert.equal(twoTurnsOk.hasFinalResult, true);
  assert.equal(twoTurnsOk.text, "SECOND");

  // extra: late / stale / cross / mixed / error-cut 全部失败且不泄露无效正文
  const extraCases = [
    ["late", "codex", [sid, start, end, finalAns()], "late_final_answer"],
    ["stale", "codex", [sid, start, finalAns(), end, start, commentary], "stale_turn_result"],
    ["cross", "codex", [sid, start, { type: "result", subtype: "success", result: "PRIVATE_RESULT" }, end], "mixed_protocol_frames"],
    ["mixed", "claude-code", [{ type: "system", subtype: "init" }, finalAns(), end], "mixed_protocol_frames"],
    ["error-cut", "codex", [sid, start, finalAns(), end].map(JSON.stringify).join("\n") + '\n{"type":"turn.failed","error":"PRIVATE_CUT', "corrupt_terminal"],
  ];
  for (const [name, platform, payload, expectedReason] of extraCases) {
    const raw = typeof payload === "string" ? payload : payload.map(JSON.stringify).join("\n");
    const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: platform });
    const check = validateCliStreamCompletion(parsed, { outputMode: "jsonl", workerPlatform: platform });
    assert.equal(check.ok, false, `${name} 校验必须失败`);
    assert.equal(check.reason, expectedReason, `${name} reason 不符: ${check.reason}`);
    assert.equal(parsed.text, "", `${name} 不得返回无效正文`);
    assert.equal(JSON.stringify({ text: parsed.text, check }).includes("PRIVATE_"), false, `${name} 不得泄露 PRIVATE_`);
  }

  // 普通 [WARN] / 非 JSON 横幅不得误判为破损 JSON
  const withBanner = parseCliOutput(
    ["[WARN] using fallback profile", "Starting codex...", sid, start, finalAns("BANNER_OK"), end]
      .map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
      .join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(withBanner.isError, false);
  assert.equal(withBanner.hasFinalResult, true);
  assert.equal(withBanner.text, "BANNER_OK");

  // F6: Claude 非成功 subtype（即使 is_error:false）在 jsonl 与 json 模式均不可当成功
  for (const sub of ["interrupted", "cancelled", "canceled", "aborted", "partial"]) {
    const streamRes = parseCliOutput(
      [
        JSON.stringify({ type: "system", subtype: "init", session_id: "s_f6", claude_code_version: "2.1.358" }),
        JSON.stringify({ type: "result", subtype: sub, is_error: false, session_id: "s_f6", result: "PARTIAL_BAD" }),
      ].join("\n"),
      { outputMode: "jsonl", workerPlatform: "claude-code" }
    );
    assert.equal(streamRes.isError, true, `jsonl subtype=${sub} 必须判错`);
    assert.equal(streamRes.hasFinalResult, false, `jsonl subtype=${sub} 不得 hasFinalResult`);

    const singleRes = parseCliOutput(
      JSON.stringify({ type: "result", subtype: sub, is_error: false, session_id: "s_f6", result: "PARTIAL_BAD" }),
      { outputMode: "json", workerPlatform: "claude-code" }
    );
    assert.equal(singleRes.isError, true, `json subtype=${sub} 必须判错`);
  }
});

test("R3-FIX-F9: 旧格式 Claude stale_session 仅在精确匹配/无工具/无其他业务输出/错误终帧时识别；新版 errors[] 同步保留覆盖", () => {
  const mkParsed = (events) =>
    parseCliOutput(events.map(JSON.stringify).join("\n"), { outputMode: "jsonl", workerPlatform: "claude-code" });

  // 正向：旧格式精确匹配
  const legacyHit = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_dead_1" }] } },
    { type: "result", subtype: "error", is_error: true, session_id: "sess_dead_1", result: "" },
  ]);
  assert.equal(legacyHit.text, "", "不得把 assistant 文本抬为 parsed.text");
  assert.equal(isLegacyClaudeStaleSessionStream(legacyHit, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), true);

  // 新版格式 errors[] 依然保留识别
  const modernHit = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "result", subtype: "error_during_execution", is_error: true, session_id: "sess_dead_1", errors: ["No conversation found with session ID: sess_dead_1"] },
  ]);
  assert.equal(modernHit.isError, true);
  assert.match(modernHit.text, /No conversation found with session ID: sess_dead_1/);

  // 负向 1：助手文本夹杂其他业务内容
  const extraText = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "已修改文件。\nNo conversation found with session ID: sess_dead_1" }] } },
    { type: "result", subtype: "error", is_error: true, session_id: "sess_dead_1", result: "" },
  ]);
  assert.equal(isLegacyClaudeStaleSessionStream(extraText, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), false);

  // 负向 2：session ID 不一致
  const wrongSid = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_other" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_other" }] } },
    { type: "result", subtype: "error", is_error: true, session_id: "sess_other", result: "" },
  ]);
  assert.equal(isLegacyClaudeStaleSessionStream(wrongSid, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), false);

  // 负向 3：包含工具调用
  const withTool = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_dead_1" }] } },
    { type: "result", subtype: "error", is_error: true, session_id: "sess_dead_1", result: "" },
  ]);
  assert.equal(isLegacyClaudeStaleSessionStream(withTool, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), false);

  // 负向 4：仅在嵌套子代理帧出现
  const nestedOnly = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "assistant", parent_tool_use_id: "tu_1", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_dead_1" }] } },
    { type: "result", subtype: "error", is_error: true, session_id: "sess_dead_1", result: "" },
  ]);
  assert.equal(isLegacyClaudeStaleSessionStream(nestedOnly, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), false);

  // 负向 5：非 error 终帧（如 interrupted）
  const interruptedEnd = mkParsed([
    { type: "system", subtype: "init", session_id: "sess_dead_1" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_dead_1" }] } },
    { type: "result", subtype: "interrupted", is_error: false, session_id: "sess_dead_1", result: "" },
  ]);
  assert.equal(isLegacyClaudeStaleSessionStream(interruptedEnd, { expectedSessionId: "sess_dead_1", workerPlatform: "claude-code" }), false);
});

test("R4-01a/01b: 明确非 Claude 平台不被 assistant.message/tools 误认，同时保留未指明平台、Claude 与 Codex 严格行为", () => {
  // 正向：kimi（传 workerPlatform 或仅传 cliKey）无 result 终帧仍正常提取正文
  const kimiStream = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "km_1", tools: ["bash"] }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "KIMI_REAL_ANSWER" }] } }),
  ].join("\n");
  for (const opts of [
    { outputMode: "jsonl", workerPlatform: "kimi", cliKey: "kimi" },
    { outputMode: "jsonl", cliKey: "kimi" },
  ]) {
    const p = parseCliOutput(kimiStream, opts);
    assert.equal(p.isError, false);
    assert.equal(p.text, "KIMI_REAL_ANSWER");
    assert.equal(p.hasExtractedText, true);
  }

  // 正向：amp（传 workerPlatform 或仅传 cliKey）带 tools/assistant.message 保留分步 usage 累加
  const ampStream = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "amp_1", tools: ["bash"] }),
    JSON.stringify({ type: "assistant", usage: { input_tokens: 10, output_tokens: 4 }, message: { role: "assistant", content: [{ type: "text", text: "step1" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "AMP_DONE", usage: { input_tokens: 20, output_tokens: 6 } }),
  ].join("\n");
  for (const opts of [
    { outputMode: "jsonl", workerPlatform: "amp", cliKey: "amp" },
    { outputMode: "jsonl", cliKey: "amp" },
  ]) {
    const p = parseCliOutput(ampStream, opts);
    assert.equal(p.isError, false);
    assert.equal(p.text, "AMP_DONE");
    assert.deepEqual(p.usage, { input_tokens: 30, output_tokens: 10 });
  }

  // 负向：未指明平台仍保留已有 Claude 特征识别与同轮 usage 去重
  const unspecNoResult = parseCliOutput(kimiStream, { outputMode: "jsonl" });
  assert.equal(unspecNoResult.text, "");
  assert.equal(unspecNoResult.hasExtractedText, false);
  const unspecUsage = parseCliOutput(ampStream, { outputMode: "jsonl" });
  assert.deepEqual(unspecUsage.usage, { input_tokens: 20, output_tokens: 6 });

  // 负向：明确 Claude 平台仍拦截无 result 终帧草稿并去重同轮 usage
  const claudeDraft = parseCliOutput(kimiStream, { outputMode: "jsonl", workerPlatform: "claude-code", cliKey: "claude" });
  assert.equal(claudeDraft.text, "");
  assert.equal(claudeDraft.hasFinalResult, false);
  const claudeUsage = parseCliOutput(ampStream, { outputMode: "jsonl", workerPlatform: "claude-code", cliKey: "claude" });
  assert.deepEqual(claudeUsage.usage, { input_tokens: 20, output_tokens: 6 });

  // 负向：Codex 混入 Claude assistant.message/tools/result 仍判 mixedProtocol
  const codexMixed = parseCliOutput(ampStream, { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" });
  assert.equal(codexMixed.isError, true);
  assert.equal(codexMixed.mixedProtocol, true);
  assert.equal(codexMixed.hasFinalResult, false);
  assert.equal(codexMixed.text, "");
});

test("R4-02: run_result 错误形态必须置 isError 且无成功结果；嵌套错误不污染主任务", () => {
  const errCases = [
    ["is_error_with_text", { type: "run_result", is_error: true, text: "RUN_FAIL_1" }, "RUN_FAIL_1"],
    ["is_error_without_text", { type: "run_result", is_error: true }, ""],
    ["is_error_with_error_field", { type: "run_result", is_error: true, error: "ERR_OBJ" }, "ERR_OBJ"],
    ["subtype_error", { type: "run_result", subtype: "error", is_error: false, text: "SUB_ERR" }, "SUB_ERR"],
    ["subtype_interrupted", { type: "run_result", subtype: "interrupted", is_error: false, text: "PARTIAL" }, "PARTIAL"],
    ["status_failed", { type: "run_result", status: "failed", text: "STATUS_FAIL" }, "STATUS_FAIL"],
    ["errors_array", { type: "run_result", errors: ["ARR_ERR"] }, "ARR_ERR"],
  ];
  for (const [label, frame, expectedText] of errCases) {
    const raw = [
      JSON.stringify({ type: "session", id: "rr_s" }),
      JSON.stringify({ type: "say", say: "text", text: "OLD_BODY" }),
      JSON.stringify(frame),
      JSON.stringify({ type: "say", say: "text", text: "AFTER_ERR_BODY" }),
    ].join("\n");
    const parsed = parseCliOutput(raw, { outputMode: "jsonl", workerPlatform: "cline" });
    assert.equal(parsed.isError, true, `${label} 必须 isError=true`);
    assert.equal(parsed.hasFinalResult, false, `${label} 必须 hasFinalResult=false`);
    assert.equal(parsed.text, expectedText, `${label} 错误优先且不回退旧/新正文`);
  }

  // 正向：正常 run_result 仍成功交付
  const okRes = parseCliOutput(
    [
      JSON.stringify({ type: "session", id: "rr_ok" }),
      JSON.stringify({ type: "run_result", text: "RUN_OK" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "cline" }
  );
  assert.equal(okRes.isError, false);
  assert.equal(okRes.hasFinalResult, true);
  assert.equal(okRes.text, "RUN_OK");

  // 负向：无 text 的 is_error:false run_result 不得清除前序 error
  const noClear = parseCliOutput(
    [
      JSON.stringify({ type: "error", message: "REAL_ERR" }),
      JSON.stringify({ type: "run_result", is_error: false }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "custom" }
  );
  assert.equal(noClear.isError, true);
  assert.equal(noClear.hasFinalResult, false);
  assert.equal(noClear.text, "REAL_ERR");

  // 嵌套子代理错误 run_result 不污染主任务
  const nestedErr = parseCliOutput(
    [
      JSON.stringify({ type: "run_result", parent_tool_use_id: "tu_1", is_error: true, text: "SUB_FAIL" }),
      JSON.stringify({ type: "run_result", text: "MAIN_OK" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "custom" }
  );
  assert.equal(nestedErr.isError, false);
  assert.equal(nestedErr.hasFinalResult, true);
  assert.equal(nestedErr.text, "MAIN_OK");
});

test("R4-03: 恢复 Cline say/text 与其他已支持 CLI 正文提取，严防工具/推理/未知帧回显及 Claude/Codex 放宽", () => {
  // Cline say/text 与 say/completion_result 正向
  const clineText = parseCliOutput(
    JSON.stringify({ type: "say", say: "text", text: "CLINE_REAL_OUTPUT" }),
    { outputMode: "jsonl", workerPlatform: "cline", cliKey: "cline" }
  );
  assert.equal(clineText.isError, false);
  assert.equal(clineText.text, "CLINE_REAL_OUTPUT");

  const clineFinal = parseCliOutput(
    [
      JSON.stringify({ type: "say", say: "reasoning", text: "SECRET_REASONING" }),
      JSON.stringify({ type: "say", say: "command", text: "SECRET_CMD" }),
      JSON.stringify({ type: "say", say: "command_output", text: "SECRET_CMD_OUT" }),
      JSON.stringify({ type: "say", say: "shell_output", text: "SECRET_SHELL_OUT" }),
      JSON.stringify({ type: "say", say: "tool", text: "SECRET_TOOL" }),
      JSON.stringify({ type: "say", say: "error", text: "SECRET_SAY_ERR" }),
      JSON.stringify({ type: "say", text: "NO_SUBTYPE_NOISE" }),
      JSON.stringify({ type: "say", say: "text", parent_tool_use_id: "sub_1", text: "SUB_SAY_NOISE" }),
      JSON.stringify({ type: "say", say: "completion_result", text: "CLINE_FINAL_OK" }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "cline", cliKey: "cline" }
  );
  assert.equal(clineFinal.isError, false);
  assert.equal(clineFinal.text, "CLINE_FINAL_OK");

  // 负向：Claude/Codex 收到 say/text 绝不进入 text 或 stageText
  for (const platform of ["claude-code", "codex"]) {
    const p = parseCliOutput(
      JSON.stringify({ type: "say", say: "text", text: "CROSS_SAY_SECRET" }),
      { outputMode: "jsonl", workerPlatform: platform }
    );
    assert.equal(p.text, "");
    assert.equal(p.hasFinalResult, false);
    assert.equal(String(p.stageText || ""), "");
  }

  // 负向：工具、隐藏推理、控制/统计、未知原始帧与 role=tool/system 均不得回显为正文
  const noiseOnly = parseCliOutput(
    [
      JSON.stringify({ type: "thinking", text: "SECRET_THINK" }),
      JSON.stringify({ type: "reasoning", text: "SECRET_REASON" }),
      JSON.stringify({ type: "tool_use", name: "bash", text: "SECRET_TOOL_USE" }),
      JSON.stringify({ type: "tool_result", content: "SECRET_TOOL_RES" }),
      JSON.stringify({ type: "stats", text: "SECRET_STATS" }),
      JSON.stringify({ type: "control_response", result: "SECRET_CTRL" }),
      JSON.stringify({ type: "unknown_future_frame", text: "SECRET_UNKNOWN", result: "SECRET_UNKNOWN_RES" }),
      JSON.stringify({ type: "assistant", role: "tool", text: "SECRET_TOOL_ROLE" }),
      JSON.stringify({ type: "assistant", role: "system", text: "SECRET_SYS_ROLE" }),
      JSON.stringify({ type: "text", content: { nested: "OBJ_NOT_STRING" } }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "cline" }
  );
  assert.equal(noiseOnly.hasExtractedText, false);
  assert.equal(noiseOnly.text, "");

  // 其他已支持 CLI 正文提取回归（opencode / kilo / droid / agy / grok / pi / assistant 顶层 text）
  const assistantPlain = parseCliOutput(
    JSON.stringify({ type: "assistant", text: "PLAIN_ASSISTANT_OK" }),
    { outputMode: "jsonl", workerPlatform: "kimi", cliKey: "kimi" }
  );
  assert.equal(assistantPlain.text, "PLAIN_ASSISTANT_OK");

  const assistantErrNotText = parseCliOutput(
    JSON.stringify({ type: "assistant", error: "rate_limit", text: "STALE_ERR_TEXT" }),
    { outputMode: "jsonl", workerPlatform: "kimi", cliKey: "kimi" }
  );
  assert.equal(assistantErrNotText.isError, true);
  assert.equal(assistantErrNotText.text, "rate_limit");

  const oc = parseCliOutput(
    [
      JSON.stringify({ type: "step_start", sessionID: "oc_1" }),
      JSON.stringify({ type: "text", sessionID: "oc_1", part: { text: "OPENCODE_OK" } }),
      JSON.stringify({ type: "step_finish", usage: { input_tokens: 5, output_tokens: 2 } }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "opencode", cliKey: "opencode" }
  );
  assert.equal(oc.text, "OPENCODE_OK");
  assert.deepEqual(oc.usage, { input_tokens: 5, output_tokens: 2 });

  const pi = parseCliOutput(
    [
      JSON.stringify({ type: "session", id: "pi_1" }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "PI_OK" }] } }),
    ].join("\n"),
    { outputMode: "jsonl", workerPlatform: "pi", cliKey: "pi" }
  );
  assert.equal(pi.text, "PI_OK");

  const sayEv = classifyStreamEvent({ type: "say", say: "reasoning", text: "HIDDEN" });
  assert.equal(sayEv.text, "");
  assert.equal(sayEv.progress, null);
});

test("R4-04: 老 Codex 无 turn.started 且无 phase 多轮已完成兼容；缺结束、跨轮及 phase 明确迟到答案必须拦截", () => {
  const sid = { type: "thread.started", thread_id: "thr_cx" };
  const start = { type: "turn.started" };
  const end = { type: "turn.completed" };
  const legacyMsg = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
  const phasedMsg = (phase, text) => ({ type: "item.completed", item: { type: "agent_message", phase, text } });

  // 正向：无 turn.started 且无 phase 的两轮已完成老流
  const legacyOk = parseCliOutput(
    [sid, legacyMsg("第一段"), { ...end, usage: { input_tokens: 10, output_tokens: 4 } }, legacyMsg("第二段"), { ...end, usage: { input_tokens: 5, output_tokens: 2 } }]
      .map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(legacyOk.isError, false);
  assert.equal(legacyOk.hasFinalResult, true);
  assert.equal(legacyOk.text, "第一段\n第二段");
  assert.deepEqual(legacyOk.usage, { input_tokens: 15, output_tokens: 6 });

  // 负向 1：第二轮缺 turn.completed 不得放行第一轮或第二轮
  for (const opts of [
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" },
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex", strictFinalOnly: true },
  ]) {
    const incomplete = parseCliOutput(
      [sid, legacyMsg("TURN1_OLD"), end, legacyMsg("TURN2_UNFINISHED")].map(JSON.stringify).join("\n"),
      opts
    );
    assert.equal(incomplete.hasFinalResult, false);
    assert.equal(incomplete.text, "");
    assert.equal(validateCliStreamCompletion(incomplete, opts).ok, false);
  }

  // 负向 2：已见 turn.started 后跨轮缺 turn.started 的消息判 lateFinalAnswer
  const crossTurnNoStart = parseCliOutput(
    [sid, start, legacyMsg("T1"), end, legacyMsg("T2"), end].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(crossTurnNoStart.isError, true);
  assert.equal(crossTurnNoStart.lateFinalAnswer, true);
  assert.equal(crossTurnNoStart.hasFinalResult, false);
  assert.equal(crossTurnNoStart.text, "");

  // 负向 3：已见 phase 后出现 turn.completed 后的无 phase 消息判 lateFinalAnswer
  const phasedThenLegacyLate = parseCliOutput(
    [sid, phasedMsg("commentary", "DRAFT"), legacyMsg("T1"), end, legacyMsg("T2"), end].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(phasedThenLegacyLate.isError, true);
  assert.equal(phasedThenLegacyLate.lateFinalAnswer, true);
  assert.equal(phasedThenLegacyLate.hasFinalResult, false);
  assert.equal(phasedThenLegacyLate.text, "");

  // 负向 4：老流 turn.completed 后收到 phase=final_answer 的迟到答案判 lateFinalAnswer
  const latePhased = parseCliOutput(
    [sid, legacyMsg("T1"), end, phasedMsg("final_answer", "LATE_FINAL")].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(latePhased.isError, true);
  assert.equal(latePhased.lateFinalAnswer, true);
  assert.equal(latePhased.hasFinalResult, false);
  assert.equal(latePhased.text, "");

  // 负向 5：turn.completed 后跟 phase=commentary 或 turn.started 未结束
  const lateCommentary = parseCliOutput(
    [sid, legacyMsg("T1"), end, phasedMsg("commentary", "LATE_DRAFT")].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(lateCommentary.hasFinalResult, false);
  assert.equal(lateCommentary.text, "");

  const staleNextTurn = parseCliOutput(
    [sid, legacyMsg("T1"), end, start, legacyMsg("T2_CUT")].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" }
  );
  assert.equal(staleNextTurn.staleTurn, true);
  assert.equal(staleNextTurn.hasFinalResult, false);
  assert.equal(staleNextTurn.text, "");
});

test("R4-06: 容量/鉴权/限流失败文案在有无 provider 及有无 reset_at 场景下英文翻译均无中文残留", () => {
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const cases = [
    classifyFailure({ error: "HTTP 401 Unauthorized", platform: "" }),
    classifyFailure({ error: "HTTP 401 Unauthorized", platform: "codex" }),
    classifyFailure({ error: "HTTP 429 Too Many Requests", platform: "" }),
    classifyFailure({ error: "HTTP 429 Too Many Requests", platform: "claude-code" }),
    classifyFailure({ error: "HTTP 429 Too Many Requests", platform: "", resetAt: futureIso }),
    classifyFailure({ error: "HTTP 429 Too Many Requests", platform: "codex", resetAt: futureIso }),
    classifyFailure({ error: "insufficient_quota", platform: "" }),
    classifyFailure({ error: "insufficient_quota", platform: "claude-code" }),
    classifyFailure({ error: "insufficient_quota", platform: "", resetAt: futureIso }),
    classifyFailure({ error: "insufficient_quota", platform: "codex", resetAt: futureIso }),
    classifyFailure({ error: "HTTP 503 Service Unavailable", platform: "" }),
    classifyFailure({ error: "HTTP 503 Service Unavailable", platform: "codex" }),
  ];
  for (const cls of cases) {
    const safe = buildSafeStrictStreamFailure({ classified: cls });
    const en = localizeHubSystemText(safe.error, "en");
    assert.equal(/[\u4e00-\u9fff]/.test(en), false, `英文翻译残留中文: ${safe.error} -> ${en}`);
  }
});

test("R5-01: 严格 Claude/Codex JSONL 拦截通用与跨平台协议帧，不影响其他 CLI 与未知忽略帧", () => {
  const cxSid = { type: "thread.started", thread_id: "thr_r5" };
  const cxStart = { type: "turn.started" };
  const cxAns = { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "VALID_CX" } };
  const cxEnd = { type: "turn.completed" };
  const clInit = { type: "system", subtype: "init", session_id: "cl_r5", claude_code_version: "2.1.358" };
  const clRes = { type: "result", subtype: "success", is_error: false, session_id: "cl_r5", result: "VALID_CL" };

  const foreignCases = [
    ["codex foreign run_result ok", "codex", [cxSid, cxStart, { type: "run_result", is_error: false, text: "PRIVATE_OTHER" }, cxEnd]],
    ["codex foreign run_result err", "codex", [cxSid, cxStart, { type: "run_result", is_error: true, text: "PRIVATE_OTHER" }, cxEnd]],
    ["codex foreign completion ok", "codex", [cxSid, cxStart, { type: "completion", is_error: false, result: "PRIVATE_OTHER" }, cxEnd]],
    ["codex override run_result", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "run_result", is_error: false, text: "PRIVATE_OTHER" }]],
    ["codex override completion", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "completion", is_error: false, text: "PRIVATE_OTHER" }]],
    ["codex foreign assistant", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "assistant", error: "PRIVATE_OTHER" }]],
    ["codex foreign message_end", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "message_end", message: { role: "assistant", content: "PRIVATE_OTHER" } }]],
    ["codex foreign text", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "text", text: "PRIVATE_OTHER" }]],
    ["codex foreign say", "codex", [cxSid, cxStart, cxAns, cxEnd, { type: "say", say: "text", text: "PRIVATE_OTHER" }]],
    ["claude foreign completion ok", "claude-code", [{ type: "completion", is_error: false, result: "PRIVATE_OTHER", text: "PRIVATE_OTHER" }]],
    ["claude foreign completion err", "claude-code", [{ type: "completion", is_error: true, error: "PRIVATE_OTHER" }]],
    ["claude foreign run_result ok", "claude-code", [clInit, { type: "run_result", is_error: false, text: "PRIVATE_OTHER" }]],
    ["claude override completion", "claude-code", [clInit, clRes, { type: "completion", is_error: false, text: "PRIVATE_OTHER" }]],
    ["claude alias platform foreign", "claude", [clInit, clRes, { type: "run_result", is_error: false, text: "PRIVATE_OTHER" }]],
    ["claude foreign codex item", "claude-code", [clInit, { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "PRIVATE_OTHER" } }]],
    ["claude foreign text", "claude-code", [clInit, clRes, { type: "text", text: "PRIVATE_OTHER" }]],
    ["claude foreign message_end", "claude-code", [clInit, clRes, { type: "message_end", message: { role: "assistant", content: "PRIVATE_OTHER" } }]],
  ];

  for (const [label, platform, frames] of foreignCases) {
    const opts = { outputMode: "jsonl", workerPlatform: platform };
    const parsed = parseCliOutput(frames.map(JSON.stringify).join("\n"), opts);
    assert.equal(parsed.isError, true, `${label}: 必须 isError=true`);
    assert.equal(parsed.mixedProtocol, true, `${label}: 必须 mixedProtocol=true`);
    assert.equal(parsed.hasFinalResult, false, `${label}: 必须 hasFinalResult=false`);
    assert.equal(parsed.text, "", `${label}: 不得返回外来或被覆盖正文`);
    const sc = validateCliStreamCompletion(parsed, opts);
    assert.equal(sc.ok, false, `${label}: 校验必须失败`);
    const safe = buildSafeStrictStreamFailure({ streamCompletion: sc, parsed });
    assert.equal(safe.error.includes("PRIVATE_OTHER"), false, `${label}: 安全错误不得泄露 PRIVATE_OTHER`);
    assert.equal(safe.error_text, "");
  }

  // 美化多行单 JSON 与 JSON 数组形态的外部帧同样不得绕过严格模式
  const prettyForeign = JSON.stringify({ type: "completion", is_error: false, text: "PRIVATE_OTHER" }, null, 2);
  const pPretty = parseCliOutput(prettyForeign, { outputMode: "jsonl", workerPlatform: "claude-code" });
  assert.equal(pPretty.isError, true);
  assert.equal(pPretty.mixedProtocol, true);
  assert.equal(pPretty.text, "");

  const arrForeign = JSON.stringify([{ type: "run_result", is_error: false, text: "PRIVATE_OTHER" }]);
  const pArr = parseCliOutput(arrForeign, { outputMode: "jsonl", workerPlatform: "codex" });
  assert.equal(pArr.isError, true);
  assert.equal(pArr.mixedProtocol, true);
  assert.equal(pArr.text, "");

  // 正向：未知忽略帧仍不影响合法 Claude/Codex 终帧；其他 CLI 仍正常消费 completion/run_result
  const cxWithUnknown = parseCliOutput(
    [cxSid, cxStart, { type: "unknown_future_frame", text: "IGNORE" }, cxAns, cxEnd].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "codex" }
  );
  assert.equal(cxWithUnknown.isError, false);
  assert.equal(cxWithUnknown.text, "VALID_CX");

  const clWithUnknown = parseCliOutput(
    [clInit, { type: "unknown_future_frame", text: "IGNORE" }, clRes].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "claude" }
  );
  assert.equal(clWithUnknown.isError, false);
  assert.equal(clWithUnknown.text, "VALID_CL");

  const droid = parseCliOutput(
    JSON.stringify({ type: "completion", is_error: false, finalText: "DROID_OK" }),
    { outputMode: "jsonl", workerPlatform: "droid", cliKey: "droid" }
  );
  assert.equal(droid.isError, false);
  assert.equal(droid.text, "DROID_OK");

  const cline = parseCliOutput(
    JSON.stringify({ type: "run_result", text: "CLINE_OK" }),
    { outputMode: "jsonl", workerPlatform: "cline", cliKey: "cline" }
  );
  assert.equal(cline.isError, false);
  assert.equal(cline.text, "CLINE_OK");
});

test("R5-05 [ADV-04]: Codex turn.completed 后非嵌套 commentary/未知 phase/工具 item 不得交付旧轮，保留老版无 turn.started 多轮兼容与错误/计费", () => {
  const sid = { type: "thread.started", thread_id: "thr_adv04" };
  const start = { type: "turn.started" };
  const end = (usage) => (usage ? { type: "turn.completed", usage } : { type: "turn.completed" });
  const final = (text) => ({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text } });
  const comm = (text = "STAGE") => ({ type: "item.completed", item: { type: "agent_message", phase: "commentary", text } });
  const unk = (text = "UNK") => ({ type: "item.completed", item: { type: "agent_message", phase: "draft_v2", text } });
  const legacy = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
  const opts = { outputMode: "jsonl", workerPlatform: "codex", cliKey: "codex" };

  const invalidated = [
    ["phased + commentary", [sid, start, final("OLD"), end(), comm("NEW_STAGE")]],
    ["phased + commentary empty", [sid, start, final("OLD"), end(), comm("")]],
    ["phased + commentary started", [sid, start, final("OLD"), end(), { type: "item.started", item: { type: "agent_message", phase: "commentary" } }]],
    ["phased + unknown phase", [sid, start, final("OLD"), end(), unk("DRAFT")]],
    ["phased + unknown phase empty", [sid, start, final("OLD"), end(), unk("")]],
    ["phased + unknown phase started", [sid, start, final("OLD"), end(), { type: "item.started", item: { type: "agent_message", phase: "future_phase" } }]],
    ["phased + file_change started", [sid, start, final("OLD"), end(), { type: "item.started", item: { type: "file_change", id: "fc1" } }]],
    ["phased + command_execution completed", [sid, start, final("OLD"), end(), { type: "item.completed", item: { type: "command_execution", id: "cmd1" } }]],
    ["phased + mcp_tool_call updated", [sid, start, final("OLD"), end(), { type: "item.updated", item: { type: "mcp_tool_call", id: "m1" } }]],
    ["phased + web_search completed", [sid, start, final("OLD"), end(), { type: "item.completed", item: { type: "web_search", id: "w1" } }]],
    ["phased + collab_tool_call completed", [sid, start, final("OLD"), end(), { type: "item.completed", item: { type: "collab_tool_call", id: "co1" } }]],
    ["phased + commentary + bare end", [sid, start, final("OLD"), end(), comm("C2"), end()]],
    ["phased + tool + bare end", [sid, start, final("OLD"), end(), { type: "item.completed", item: { type: "file_change", id: "fc2" } }, end()]],
    ["legacy + tool no end", [sid, legacy("OLD"), end(), { type: "item.completed", item: { type: "file_change", id: "fc3" } }]],
    ["legacy + tool + bare end", [sid, legacy("OLD"), end(), { type: "item.completed", item: { type: "file_change", id: "fc4" } }, end()]],
  ];
  for (const [label, frames] of invalidated) {
    const p = parseCliOutput(frames.map(JSON.stringify).join("\n"), opts);
    assert.equal(p.hasFinalResult, false, `${label}: 不得交付旧轮`);
    assert.equal(p.text, "", `${label}: 正文必须为空`);
    assert.equal(validateCliStreamCompletion(p, opts).ok, false, `${label}: 终态校验必须失败`);
  }

  // 无 turn.started 隔开、但在 turn.completed 后又发 tool + 新 final_answer -> 必须判 lateFinalAnswer
  const lateAfterTool = parseCliOutput(
    [sid, start, final("OLD"), end(), { type: "item.completed", item: { type: "file_change", id: "fc5" } }, final("LATE"), end()]
      .map(JSON.stringify).join("\n"),
    opts
  );
  assert.equal(lateAfterTool.isError, true);
  assert.equal(lateAfterTool.lateFinalAnswer, true);
  assert.equal(lateAfterTool.hasFinalResult, false);
  assert.equal(lateAfterTool.text, "");

  // 正向：有新 turn.started 开启新轮次并完成，交付新轮
  const newTurnOk = parseCliOutput(
    [sid, start, final("OLD"), end({ input_tokens: 10, output_tokens: 3 }), comm("BETWEEN"), start, final("NEW_OK"), end({ input_tokens: 4, output_tokens: 2 })]
      .map(JSON.stringify).join("\n"),
    opts
  );
  assert.equal(newTurnOk.isError, false);
  assert.equal(newTurnOk.hasFinalResult, true);
  assert.equal(newTurnOk.text, "NEW_OK");
  assert.deepEqual(newTurnOk.usage, { input_tokens: 14, output_tokens: 5 });

  // 正向：旧版无 turn.started 无 phase 且每轮都有 turn.completed，保留多轮兼容与累计计费
  const legacyOk = parseCliOutput(
    [sid, legacy("轮1"), end({ input_tokens: 10, output_tokens: 4 }), legacy("轮2"), end({ input_tokens: 6, output_tokens: 1 })]
      .map(JSON.stringify).join("\n"),
    opts
  );
  assert.equal(legacyOk.isError, false);
  assert.equal(legacyOk.hasFinalResult, true);
  assert.equal(legacyOk.text, "轮1\n轮2");
  assert.deepEqual(legacyOk.usage, { input_tokens: 16, output_tokens: 5 });

  // 正向：嵌套子代理工具 item 出现在 turn.completed 后不得撤销主轮完成态，但保留 sawTool
  const nestedToolAfterEnd = parseCliOutput(
    [sid, start, final("MAIN_OK"), end(), { type: "item.completed", parent_tool_use_id: "tu_sub", item: { type: "file_change", id: "fc_sub" } }]
      .map(JSON.stringify).join("\n"),
    opts
  );
  assert.equal(nestedToolAfterEnd.isError, false);
  assert.equal(nestedToolAfterEnd.hasFinalResult, true);
  assert.equal(nestedToolAfterEnd.text, "MAIN_OK");
  assert.equal(nestedToolAfterEnd.sawTool, true);

  // 正向：错误优先
  const errAfterPost = parseCliOutput(
    [sid, start, final("OLD"), end(), comm("C2"), { type: "turn.failed", error: { message: "REAL_ERR" } }]
      .map(JSON.stringify).join("\n"),
    opts
  );
  assert.equal(errAfterPost.isError, true);
  assert.equal(errAfterPost.hasFinalResult, false);
  assert.equal(errAfterPost.text, "REAL_ERR");

  // 正向：Claude 同轮 usage 去重不受影响
  const claudeDedup = parseCliOutput(
    [
      { type: "system", subtype: "init", session_id: "cl_u", claude_code_version: "2.1.358" },
      { type: "assistant", usage: { input_tokens: 20, output_tokens: 8 }, message: { role: "assistant", content: [{ type: "text", text: "draft" }] } },
      { type: "result", subtype: "success", is_error: false, session_id: "cl_u", result: "OK", usage: { input_tokens: 20, output_tokens: 8 } },
    ].map(JSON.stringify).join("\n"),
    { outputMode: "jsonl", workerPlatform: "claude-code", cliKey: "claude" }
  );
  assert.equal(claudeDedup.isError, false);
  assert.equal(claudeDedup.text, "OK");
  assert.deepEqual(claudeDedup.usage, { input_tokens: 20, output_tokens: 8 });
});

test("R7-04 [D1]: errorMeta.resets_at 仅保留有限数字或 <=128 字符字符串，200KB 异常值必须丢弃", () => {
  const st = createEventStreamState({ outputMode: "jsonl", workerPlatform: "codex", retainDetails: false });
  for (let i = 0; i < 5000; i++) {
    st.pushLine(JSON.stringify({ type: "stats", payload: "x".repeat(500) }));
  }
  st.pushLine(JSON.stringify({ type: "turn.failed", error: { message: "E".repeat(50000), resets_at: "R".repeat(200000) } }));
  const snap = st.snapshot();
  assert.ok(JSON.stringify(snap).length < 4096);
  assert.equal(snap.errorMeta?.resets_at, undefined);

  for (const [input, expected] of [
    [1798377587, 1798377587],
    ["2026-12-27T12:00:00Z", "2026-12-27T12:00:00Z"],
    ["a".repeat(128), "a".repeat(128)],
    ["a".repeat(129), undefined],
    [{ huge: "x".repeat(500) }, undefined],
    [["x"], undefined],
    [true, undefined],
  ]) {
    const s = createEventStreamState({ outputMode: "jsonl", workerPlatform: "codex", retainDetails: false });
    s.pushLine(JSON.stringify({ type: "turn.failed", error: { message: "limit", resets_at: input } }));
    assert.equal(s.snapshot().errorMeta?.resets_at, expected);
  }
});

test("PR1-PROTO-OWNERSHIP: 严格流仅允许受信任原生主事件更新 session_id，stats/progress/session 不劫持归属且不泄密", () => {
  for (const key of ["claude-code", "codex"]) {
    const opts = { workerPlatform: key, outputMode: "jsonl" };
    for (const type of ["stats", "progress", "session"]) {
      for (const slot of ["session_id", "thread_id", "sessionId"]) {
        const frames =
          key === "codex"
            ? [
                { type: "thread.started", thread_id: "ok" },
                { type: "turn.started" },
                { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "ok" } },
                { type: "turn.completed" },
              ]
            : [
                { type: "system", subtype: "init", session_id: "ok" },
                { type: "result", subtype: "success", is_error: false, result: "ok" },
              ];
        frames.splice(1, 0, { type, [slot]: "foreign", id: "foreign", stage: "PRIVATE", detail: "PRIVATE" });

        const st = createEventStreamState({ ...opts, retainDetails: false });
        for (const frame of frames) {
          const ev = st.pushEvent(frame);
          assert.equal(JSON.stringify(ev?.progress || {}).includes("PRIVATE"), false, `${key}/${type}/${slot} 不得泄露 progress`);
          if (frame.type === "progress") {
            assert.notEqual(ev?.progress?.stage, "completed", `${key}/${type}/${slot} 不得由进度帧伪造 completed`);
          }
        }
        const snap = st.snapshot();
        assert.equal(snap.sessionId, "ok", `${key}/${type}/${slot} 流式归属必须保持 ok`);
        const parsed = parseCliOutput(frames.map(JSON.stringify).join("\n"), opts);
        assert.equal(parsed.sessionId, "ok", `${key}/${type}/${slot} 批解析归属必须保持 ok`);
        if (type === "stats") {
          assert.equal(parsed.text, "ok");
          assert.equal(st.finalize().text, "ok");
        }
      }
    }
  }
});

test("PR1-PROTO-LATE-AND-PHASE: lateFinalAnswer 不被 turn.started 清除，正常多轮与老版无 phase 多轮仍重置兼容；progress 禁伪造 completed", () => {
  // 1) COLD-M4: turn.completed 后收到异常 final_answer，再遇 turn.started 仍必须保持失败
  const rogue = createEventStreamState({ workerPlatform: "codex", outputMode: "jsonl", retainDetails: false });
  for (const ev of [
    { type: "thread.started", thread_id: "cx_lt" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T1" } },
    { type: "turn.completed" },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "ROGUE_LATE" } },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T2_AFTER_ROGUE" } },
    { type: "turn.completed" },
  ]) {
    rogue.pushEvent(ev);
  }
  const rogueRes = rogue.finalize();
  assert.equal(rogueRes.lateFinalAnswer, true);
  assert.equal(rogueRes.hasFinalResult, false);
  assert.equal(rogueRes.text, "");

  // 2) 合法多轮 phased Codex 仍可正常由 turn.started 重置
  const validMulti = createEventStreamState({ workerPlatform: "codex", outputMode: "jsonl", retainDetails: false });
  for (const ev of [
    { type: "thread.started", thread_id: "cx_ok" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T1" } },
    { type: "turn.completed" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "T2" } },
    { type: "turn.completed" },
  ]) {
    validMulti.pushEvent(ev);
  }
  const validRes = validMulti.finalize();
  assert.equal(validRes.hasFinalResult, true);
  assert.equal(validRes.text, "T2");

  // 3) COLD-M3 短流一致性：commentary 后接 unphased agent_message 禁交付
  const shortM3 = createEventStreamState({ workerPlatform: "codex", outputMode: "jsonl", retainDetails: false });
  for (const ev of [
    { type: "thread.started", thread_id: "cx_ph" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "step 1" } },
    { type: "item.completed", item: { type: "agent_message", text: "UNPHASED_LEAK" } },
    { type: "turn.completed" },
  ]) {
    shortM3.pushEvent(ev);
  }
  assert.equal(shortM3.finalize().hasFinalResult, false);
  assert.equal(shortM3.finalize().text, "");

  // 4) progress 帧严禁伪造 completed 或泄露任意 stage/detail
  for (const plat of ["claude-code", "codex"]) {
    const st = createEventStreamState({ workerPlatform: plat, outputMode: "jsonl", retainDetails: false });
    const p1 = st.pushEvent({ type: "progress", stage: "completed", detail: "done" });
    assert.deepEqual(p1.progress, { stage: "running", detail: "running" });
    const p2 = st.pushEvent({ type: "progress", stage: "SECRET_STAGE", detail: "SECRET_DETAIL" });
    assert.deepEqual(p2.progress, { stage: "running", detail: "running" });
    const p3 = st.pushEvent({ type: "progress", stage: "tool_use", detail: "PRIVATE_CMD" });
    assert.deepEqual(p3.progress, { stage: "tool_use", detail: "tool_use" });
  }
});

test("PR1-PROTO-I18N: 所有 buildSafeStrictStreamFailure 固定错误文案（含超长帧）英文翻译无中文残留", () => {
  const samples = [
    buildSafeStrictStreamFailure({ parsed: { lineOverflow: true } }),
    buildSafeStrictStreamFailure({ parsed: { mixedProtocol: true } }),
    buildSafeStrictStreamFailure({ parsed: { lateFinalAnswer: true } }),
    buildSafeStrictStreamFailure({ parsed: { invalidJson: true } }),
    buildSafeStrictStreamFailure({ parsed: { invalidJsonl: true } }),
    buildSafeStrictStreamFailure({ parsed: { corruptJsonl: true } }),
    buildSafeStrictStreamFailure({ timedOut: true }),
    buildSafeStrictStreamFailure({ timedOut: true, signal: "SIGKILL" }),
    buildSafeStrictStreamFailure({ signal: "SIGTERM" }),
    buildSafeStrictStreamFailure({ code: 1 }),
    buildSafeStrictStreamFailure({ stdinError: { code: "EPIPE" } }),
    buildSafeStrictStreamFailure({ classified: { error_class: "provider_error", error_provider: "anthropic" } }),
  ];
  for (const s of samples) {
    const en = localizeHubSystemText(s.error, "en");
    assert.equal(/[\u4e00-\u9fff]/.test(en), false, `英文翻译残留中文: ${s.error} -> ${en}`);
    assert.equal(s.error_text, "");
  }
});
