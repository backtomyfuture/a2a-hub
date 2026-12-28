// Claude Code 单任务双向流执行通道（Issue #255 PR7，零外部依赖）。
// 协议口径基于本机实测 Claude Code 2.1.358 (`-p --input-format stream-json --output-format stream-json --verbose`):
// 1. 单任务独占子进程，共享 worker-transport.mjs 的帧编解码与命令构造，绝不接管显式配置了 warm_protocol/transport_mode 的热池 Worker；
// 2. 启动进程与写首帧之前先完成 PR5 confirmReplayGuard()；进程启动（spawn 返回 pid）或首帧写出后严禁自动回退冷执行；
// 3. 每轮维护独立流式状态、缓冲与过程留痕轮次，严格过滤嵌套子代理帧（isNested），全局任务总超时 deadline 跨纠偏保持不变；
// 4. 纠偏走 control_request(interrupt) -> 核对乱序到达的 control_response(request_id, success) 与旧轮 result(error_during_execution)
//    -> 无真实失败证据且未取消/未超时才合并发送一次新 user 帧 -> 等新轮启动确认后上报 started (via: interrupt_continue)；
// 5. 取消/总超时最高优先级，立即升级 canceling=true 结算待决纠偏为 too_late(interrupted)，宽限后按平台清理进程树（含 POSIX 孙进程组）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
  isStandardBuiltinWorkerTemplate,
  resolveWorkerCliSpec,
} from "./cli-catalog.mjs";
import {
  buildProcEnv,
  buildSpawnSpec,
  createBoundedCapture,
  createLineStreamer,
  formatSpawnError,
} from "./proc.mjs";
import {
  classifyStreamEvent,
  createEventStreamState,
  isForeignStrictFrame,
  redactSensitiveText,
} from "./receipt.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import {
  buildClaudeStreamCommand,
  encodeClaudeInterruptFrame,
  encodeClaudeUserFrame,
  killEntryProcess,
  parseClaudeControlResponse,
  WARM_STDOUT_MAX_LINE_BYTES,
} from "./worker-transport.mjs";

export const CLAUDE_STREAM_PROTOCOL = "claude-stream";

const DEFAULT_MAX_INTERRUPT_CONTINUES = 5;
const DEFAULT_MAX_WINDOW_STEERS = 8;
const DEFAULT_OLD_RESULT_GRACE_MS = 5_000;
const DEFAULT_CONTROL_RESPONSE_GRACE_MS = 3_000;
const DEFAULT_NEW_ROUND_START_GRACE_MS = 8_000;
const DEFAULT_INTERRUPT_GRACE_MS = 3_000;
const DEFAULT_EXIT_GRACE_MS = 3_000;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const MAX_ROUND_STDOUT_BYTES = 1024 * 1024;
const STDERR_HEAD_BYTES = 16 * 1024;
const STDERR_TAIL_BYTES = 64 * 1024;

const INTERRUPT_RESULT_TEXT_RE =
  /^(?:\[?\s*(?:request\s+)?interrupted(?:\s+by\s+user)?(?:\s+for\s+tool\s+use)?\s*\]?|aborted(?:\s+by\s+user)?|user\s+interrupted)\.?$/i;
const BENIGN_EDE_DIAGNOSTIC_RE =
  /^\[ede_diagnostic\][ \t]+result_type=user(?:[ \t]+(?:last_content_type|stop_reason)=[a-z0-9_./-]+)*$/i;
const NON_TEXT_ERROR_KEYS = [
  "error",
  "errors",
  "detail",
  "details",
  "code",
  "error_code",
  "api_error_status",
  "stack",
  "cause",
];

function isPlainObj(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isNestedObj(obj) {
  if (!isPlainObj(obj)) return false;
  const p = obj.parent_tool_use_id;
  if (p === undefined || p === null || p === false) return false;
  if (typeof p === "string") return p.trim().length > 0;
  return true;
}

function pickClaudeSessionId(obj) {
  if (!isPlainObj(obj)) return "";
  const raw = obj.session_id || obj.sessionID || obj.sessionId || "";
  return typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
}

function isPresentErrorField(val) {
  return val !== undefined && val !== null && val !== false && val !== "";
}

function hasAnyErrorKey(obj) {
  for (const key of NON_TEXT_ERROR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && isPresentErrorField(obj[key])) {
      return true;
    }
  }
  return false;
}

function extractSimplePlainTextItem(item, { allowMessageKey = false } = {}) {
  if (typeof item === "string") return { ok: true, texts: [item] };
  if (!isPlainObj(item)) return { ok: false, texts: [] };
  const rawType = item.type;
  if (rawType !== undefined) {
    if (typeof rawType !== "string") return { ok: false, texts: [] };
    const normType = rawType.trim().toLowerCase();
    if (normType && normType !== "text") return { ok: false, texts: [] };
  }
  if (hasAnyErrorKey(item)) return { ok: false, texts: [] };
  const allowedKeys = allowMessageKey ? new Set(["type", "text", "message"]) : new Set(["type", "text"]);
  for (const key of Object.keys(item)) {
    if (!allowedKeys.has(key)) return { ok: false, texts: [] };
  }
  const texts = [];
  if (Object.prototype.hasOwnProperty.call(item, "text")) {
    if (typeof item.text !== "string") return { ok: false, texts: [] };
    texts.push(item.text);
  }
  if (allowMessageKey && Object.prototype.hasOwnProperty.call(item, "message")) {
    if (typeof item.message !== "string") return { ok: false, texts: [] };
    texts.push(item.message);
  }
  if (texts.length === 0) return { ok: false, texts: [] };
  return { ok: true, texts };
}

function hasExplicitNonInterruptErrorEvidence(ev) {
  if (!isPlainObj(ev)) return true;
  if (isPresentErrorField(ev.errors)) {
    if (!Array.isArray(ev.errors)) return true;
    for (const item of ev.errors) {
      if (typeof item !== "string") return true;
      const trimmed = item.trim();
      if (!trimmed) return true;
      if (!BENIGN_EDE_DIAGNOSTIC_RE.test(trimmed) && !INTERRUPT_RESULT_TEXT_RE.test(trimmed)) {
        return true;
      }
    }
  }
  if (
    isPresentErrorField(ev.error) ||
    isPresentErrorField(ev.error_code) ||
    isPresentErrorField(ev.api_error_status)
  ) {
    return true;
  }
  if (ev.result !== undefined && ev.result !== null) {
    if (typeof ev.result === "string") {
      const trimmed = ev.result.trim();
      if (trimmed && !INTERRUPT_RESULT_TEXT_RE.test(trimmed)) {
        return true;
      }
    } else if (Array.isArray(ev.result)) {
      if (ev.result.length > 0) {
        const parts = [];
        for (const item of ev.result) {
          const parsed = extractSimplePlainTextItem(item, { allowMessageKey: false });
          if (!parsed.ok) return true;
          for (const t of parsed.texts) {
            if (t) parts.push(t);
          }
        }
        const combined = parts.join("\n").trim();
        if (!combined || !INTERRUPT_RESULT_TEXT_RE.test(combined)) {
          return true;
        }
      }
    } else if (isPlainObj(ev.result)) {
      if (Object.keys(ev.result).length > 0) {
        const parsed = extractSimplePlainTextItem(ev.result, { allowMessageKey: true });
        if (!parsed.ok) return true;
        const nonEmptyTexts = parsed.texts.map((t) => t.trim()).filter(Boolean);
        if (nonEmptyTexts.length === 0) return true;
        for (const t of nonEmptyTexts) {
          if (!INTERRUPT_RESULT_TEXT_RE.test(t)) return true;
        }
      }
    } else if (ev.result !== false && ev.result !== "") {
      return true;
    }
  }
  return false;
}

function isNewRoundStartConfirmation(obj) {
  if (!isPlainObj(obj) || isNestedObj(obj)) return false;
  const rawType = typeof obj.type === "string" ? obj.type.trim() : "";
  if (rawType === "system") {
    const sub = typeof obj.subtype === "string" ? obj.subtype.trim().toLowerCase() : "";
    // 严格白名单：仅 init / hook_started / thinking_tokens 可证实新轮启动，拒绝 task_progress / status / api_retry 等杂帧。
    return sub === "init" || sub === "hook_started" || sub === "thinking_tokens";
  }
  return (
    rawType === "assistant" ||
    rawType === "content_block_start" ||
    rawType === "content_block_delta" ||
    rawType === "thinking" ||
    rawType === "result"
  );
}

function safeShortMessage(raw, fallback = "claude stream error") {
  const clean = redactSensitiveText(String(raw ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim());
  return (clean || fallback).slice(0, 240);
}

function makeClaudeStreamError(message, code, { preSendFallback = false } = {}) {
  const err = new Error(safeShortMessage(message, code || "claude_stream_error"));
  err.code = String(code || "claude_stream_error").trim().toLowerCase().slice(0, 48) || "claude_stream_error";
  err.preSendFallback = Boolean(preSendFallback);
  return err;
}

function safeCall(fn, ...args) {
  if (typeof fn !== "function") return;
  try {
    fn(...args);
  } catch {
    // 回调异常不得破坏状态机与进程清理。
  }
}

function waitWithTimeout(promise, timeoutMs) {
  const ms = Math.max(0, Number.isFinite(Number(timeoutMs)) ? Math.floor(Number(timeoutMs)) : 0);
  if (ms <= 0) return Promise.resolve({ timedOut: true });
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ timedOut });
    };
    timer = setTimeout(() => finish(true), ms);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(promise).then(
      () => finish(false),
      () => finish(false)
    );
  });
}

function formatMergedSteerMessage(steerTexts) {
  const list = Array.isArray(steerTexts) ? steerTexts.map((t) => String(t ?? "").trim()).filter(Boolean) : [];
  if (list.length <= 1) {
    return [
      "【运行中补充要求】",
      "以下为机主在执行过程中发出的补充要求，请结合上一轮上下文继续处理，无需重复已完成的工作：",
      "",
      list[0] || "",
    ].join("\n");
  }
  const sections = list.map((txt, idx) => `--- 补充要求 ${idx + 1} ---\n${txt}`);
  return [
    `【运行中补充要求（共 ${list.length} 条，按到达顺序合并）】`,
    "以下为机主在中断窗口内连续发出的补充要求，请结合上一轮上下文按顺序一并遵循，无需重复已完成的工作：",
    "",
    sections.join("\n\n"),
  ].join("\n");
}

function tryParseJsonObj(line) {
  const s = String(line || "").trim();
  if (!s || s[0] !== "{") return null;
  try {
    const obj = JSON.parse(s);
    return isPlainObj(obj) ? obj : null;
  } catch {
    return null;
  }
}

// 纯函数：判定 Worker 是否符合 Claude 单任务双向流启用资格（不扩权、不接管显式热池、不接收旧版/手改模板）。
export function resolveClaudeStreamEligibility(
  worker,
  { cliSpec = null, platform = process.platform } = {}
) {
  if (!worker || typeof worker !== "object") {
    return { supported: false, reason: "invalid_worker" };
  }
  if (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script") {
    return { supported: false, reason: "not_claude" };
  }
  const spec = cliSpec || resolveWorkerCliSpec(worker);
  if (!spec || spec.key !== "claude") {
    return { supported: false, reason: "not_claude" };
  }

  const warmProto = String(
    worker.warm_protocol ??
      worker.transport_mode ??
      worker.metadata?.warm_protocol ??
      worker.metadata?.transport_mode ??
      ""
  ).trim();
  if (warmProto) {
    return { supported: false, reason: "explicit_warm_protocol" };
  }

  const rawOutputMode =
    Object.prototype.hasOwnProperty.call(worker, "output_mode") &&
    worker.output_mode !== undefined &&
    worker.output_mode !== null
      ? String(worker.output_mode).trim().toLowerCase()
      : "";
  if (rawOutputMode && rawOutputMode !== "jsonl") {
    return { supported: false, reason: "output_mode_conflict" };
  }

  const builtinCmd = isStandardBuiltinWorkerTemplate(worker, {
    commandTemplate: worker.command,
    cliSpec: spec,
    platform,
  });
  if (!builtinCmd.matched) {
    return { supported: false, reason: builtinCmd.reason || "nonstandard_template" };
  }
  if (builtinCmd.isLegacy) {
    return { supported: false, reason: "legacy_template" };
  }

  const hasResume = Boolean(String(worker.resume_command || "").trim());
  if (hasResume) {
    const builtinResume = isStandardBuiltinWorkerTemplate(worker, {
      commandTemplate: worker.resume_command,
      cliSpec: spec,
      platform,
    });
    if (!builtinResume.matched) {
      return { supported: false, reason: builtinResume.reason || "nonstandard_template" };
    }
    if (builtinResume.isLegacy) {
      return { supported: false, reason: "legacy_template" };
    }
  }

  return {
    supported: true,
    isStandardBuiltin: true,
    binToken: builtinCmd.binToken,
    rawBinToken: builtinCmd.rawBinToken,
  };
}

// 适配 PR6-A startExecution(ctx) 接口的 Claude Code 单任务双向流适配器。
export function createClaudeStreamAdapter({
  worker = null,
  commandTemplate = "",
  promptText = "",
  cwd = os.homedir(),
  homeDir = os.homedir(),
  model = "",
  thinkingLevel = "",
  sessionId = "",
  outputSchema = null,
  hasReceiptSchema = false,
  timeoutSec = 900,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  signal = null,
  confirmReplayGuard = null,
  coldSteerMode = "none",
  maxInterruptContinues = DEFAULT_MAX_INTERRUPT_CONTINUES,
  maxWindowSteers = DEFAULT_MAX_WINDOW_STEERS,
  oldResultGraceMs = DEFAULT_OLD_RESULT_GRACE_MS,
  controlResponseGraceMs = DEFAULT_CONTROL_RESPONSE_GRACE_MS,
  newRoundStartGraceMs = DEFAULT_NEW_ROUND_START_GRACE_MS,
  interruptGraceMs = DEFAULT_INTERRUPT_GRACE_MS,
  exitGraceMs = DEFAULT_EXIT_GRACE_MS,
  killConfirmMs = DEFAULT_KILL_CONFIRM_MS,
  maxLineBytes = WARM_STDOUT_MAX_LINE_BYTES,
  onSpawn = null,
  onRoundReset = null,
  onTranscriptEvent = null,
  onStreamTaint = null,
  onPreSendFallback = null,
  logger = null,
} = {}) {
  const safeMaxInterruptContinues = Math.max(1, Math.trunc(Number(maxInterruptContinues) || DEFAULT_MAX_INTERRUPT_CONTINUES));
  const safeMaxWindowSteers = Math.max(1, Math.trunc(Number(maxWindowSteers) || DEFAULT_MAX_WINDOW_STEERS));
  const safeOldResultGraceMs = Math.max(50, Math.floor(Number(oldResultGraceMs) || DEFAULT_OLD_RESULT_GRACE_MS));
  const safeControlRespGraceMs = Math.max(50, Math.floor(Number(controlResponseGraceMs) || DEFAULT_CONTROL_RESPONSE_GRACE_MS));
  const safeNewRoundStartGraceMs = Math.max(50, Math.floor(Number(newRoundStartGraceMs) || DEFAULT_NEW_ROUND_START_GRACE_MS));
  const safeInterruptGraceMs = Math.max(50, Math.floor(Number(interruptGraceMs) || DEFAULT_INTERRUPT_GRACE_MS));
  const safeExitGraceMs = Math.max(50, Math.floor(Number(exitGraceMs) || DEFAULT_EXIT_GRACE_MS));
  const safeKillConfirmMs = Math.max(50, Math.floor(Number(killConfirmMs) || DEFAULT_KILL_CONFIRM_MS));
  const safeMaxLineBytes = Math.max(1024, Math.trunc(Number(maxLineBytes) || WARM_STDOUT_MAX_LINE_BYTES));
  const schemaActive = Boolean(
    hasReceiptSchema || (isPlainObj(outputSchema) && Object.keys(outputSchema).length > 0)
  );
  const schemaJsonStr =
    isPlainObj(outputSchema) && Object.keys(outputSchema).length > 0
      ? JSON.stringify(outputSchema)
      : "";

  let ctrlRef = null;
  let child = null;
  let spawnStarted = false;
  let writeAttempted = false;
  let firstFrameWriteInProgress = false;
  let exited = false;
  let closed = false;
  let stdioClosed = false;
  let exitCode = null;
  let exitSignal = null;
  let closing = false;
  let canceling = false;
  let interrupted = false;
  let timedOut = false;
  let steerClosed = false;
  let roundCompleted = false;
  let settled = false;
  let cleanupFailed = false;
  let killedByGracefulCleanup = false;
  let sawToolAcrossRounds = false;
  let sawLineOverflow = false;
  let sawSoftLineOverflow = false;
  let sawCorruptJsonl = false;
  let sawMixedProtocol = false;
  let sawLateFinal = false;
  let sawTerminalFailure = false;
  let terminalFailureMessage = "";
  let emittedTaints = new Set();
  let mainSessionId = String(sessionId || "").trim();
  let confirmedMainSession = false;
  let roundSeq = 1;
  let controlReqSeq = 0;
  let interruptContinueCount = 0;
  let deadline = 0;
  let deadlineTimer = null;
  let pendingInterrupt = null;
  let interruptPromise = null;
  let closePromise = null;
  let runPromise = null;
  let resolveRoundDone = null;
  let roundDonePromise = null;
  let resolveExit = null;
  let exitPromise = null;
  let resolveStdioClose = null;
  let stdioClosePromise = null;
  let drainTimer = null;
  let roundStdoutLines = [];
  let roundStdoutBytes = 0;
  let roundStreamState = null;
  let stderrCap = createBoundedCapture(STDERR_HEAD_BYTES, STDERR_TAIL_BYTES);
  let outStreamer = null;

  const emitStreamTaint = (reason) => {
    const norm = String(reason || "stream_taint").trim() || "stream_taint";
    if (emittedTaints.has(norm)) return;
    emittedTaints.add(norm);
    safeCall(onStreamTaint, norm);
  };

  const createRoundStreamState = () =>
    createEventStreamState({
      outputMode: "jsonl",
      hasReceiptSchema: schemaActive,
      workerPlatform: "claude-code",
      cliKey: "claude",
      expectedSessionId: mainSessionId || String(sessionId || "").trim(),
      retainDetails: false,
      maxLineBytes: safeMaxLineBytes,
      onStreamTaint: (reason) => {
        emitStreamTaint(reason);
      },
    });

  const resetRoundBuffer = () => {
    roundStdoutLines = [];
    roundStdoutBytes = 0;
    emittedTaints.clear();
    roundStreamState = createRoundStreamState();
  };

  const pushRoundStdoutLine = (line) => {
    const len = Buffer.byteLength(line, "utf8") + 1;
    roundStdoutLines.push(line);
    roundStdoutBytes += len;
    while (roundStdoutBytes > MAX_ROUND_STDOUT_BYTES && roundStdoutLines.length > 1) {
      const dropped = roundStdoutLines.shift();
      roundStdoutBytes -= Buffer.byteLength(dropped, "utf8") + 1;
    }
  };

  const clearPendingTimers = (pending) => {
    if (!pending) return;
    if (pending.waitTimer) {
      clearTimeout(pending.waitTimer);
      pending.waitTimer = null;
    }
    if (pending.startTimer) {
      clearTimeout(pending.startTimer);
      pending.startTimer = null;
    }
  };

  const settlePendingSteers = (pending, result) => {
    if (!pending || !Array.isArray(pending.steers) || pending.steers.length === 0) return;
    clearPendingTimers(pending);
    const items = pending.steers.splice(0, pending.steers.length);
    for (const item of items) {
      try {
        item.resolve({ ...result });
      } catch {}
    }
  };

  const markStdioClosed = () => {
    if (stdioClosed) return;
    stdioClosed = true;
    if (resolveStdioClose) {
      const fn = resolveStdioClose;
      resolveStdioClose = null;
      fn();
    }
  };

  const markExitDone = () => {
    if (resolveExit) {
      const fn = resolveExit;
      resolveExit = null;
      fn();
    }
  };

  const resolveDone = () => {
    if (resolveRoundDone) {
      const fn = resolveRoundDone;
      resolveRoundDone = null;
      fn();
    }
  };

  const writeRaw = (data) => {
    if (closed || exited || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(data, "utf8");
      return true;
    } catch {
      return false;
    }
  };

  const closeChild = ({ gracefulStdin = false, stdinGraceMs = safeExitGraceMs, forceInterrupted = false } = {}) => {
    if (closePromise) return closePromise;
    closed = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    const forceGroupKill = Boolean(forceInterrupted && platform !== "win32" && child?.pid);
    closePromise = (async () => {
      if (!child) {
        exited = true;
        markStdioClosed();
        markExitDone();
        return { exited: true, cleanupFailed };
      }
      if (exited && stdioClosed && !forceGroupKill) {
        return { exited: true, cleanupFailed };
      }
      if (gracefulStdin && !exited) {
        try { child.stdin?.end(); } catch {}
        if (stdinGraceMs > 0) {
          await waitWithTimeout(exitPromise, stdinGraceMs);
        }
      } else if (!exited) {
        try { child.stdin?.end(); } catch {}
      }
      if (!exited) {
        const wasGracefulCleanup = Boolean(gracefulStdin);
        const stillAliveBeforeTerm = !exited && child.exitCode === null && child.signalCode === null;
        const termSent = killEntryProcess(child, "SIGTERM", { exited, platform });
        if (termSent) {
          if (wasGracefulCleanup && stillAliveBeforeTerm) killedByGracefulCleanup = true;
          await waitWithTimeout(exitPromise, Math.min(500, Math.max(100, Math.floor(safeKillConfirmMs / 2))));
        }
        if (!exited) {
          const stillAliveBeforeKill = !exited && child.exitCode === null && child.signalCode === null;
          const killSent = killEntryProcess(child, "SIGKILL", { exited, platform });
          if (killSent && wasGracefulCleanup && stillAliveBeforeKill) killedByGracefulCleanup = true;
          const waited = await waitWithTimeout(exitPromise, safeKillConfirmMs);
          if (waited.timedOut && !exited) {
            cleanupFailed = true;
            logger?.warn?.("[claude-stream] 子进程强杀后仍未确认退出");
          }
        }
      }
      // POSIX 主进程已退出但孙进程仍占 stdio 管道（或中断清理要求扫尾 stdio:ignore 孙进程组）时，补发进程组 SIGTERM -> SIGKILL。
      if (exited && (!stdioClosed || forceGroupKill)) {
        if (platform !== "win32" && child?.pid) {
          if (!stdioClosed) {
            const shortDrainMs = Math.min(150, Math.max(50, Math.floor(safeKillConfirmMs / 4)));
            await waitWithTimeout(stdioClosePromise, shortDrainMs);
          }
          if (!stdioClosed || forceGroupKill) {
            const termSent = killEntryProcess(child, "SIGTERM", { exited: true, platform });
            if (termSent) {
              const termWaitMs = Math.min(400, Math.max(100, Math.floor(safeKillConfirmMs / 2)));
              if (!stdioClosed) {
                await waitWithTimeout(stdioClosePromise, termWaitMs);
              } else {
                const waitGroupDeadBy = Date.now() + termWaitMs;
                while (Date.now() < waitGroupDeadBy) {
                  let alive = false;
                  try {
                    process.kill(-child.pid, 0);
                    alive = true;
                  } catch (err) {
                    alive = err?.code === "EPERM";
                  }
                  if (!alive) break;
                  await new Promise((r) => setTimeout(r, 25));
                }
              }
            }
          }
          let needGroupKill = !stdioClosed;
          if (!needGroupKill && forceGroupKill) {
            try {
              process.kill(-child.pid, 0);
              needGroupKill = true;
            } catch (err) {
              needGroupKill = err?.code === "EPERM";
            }
          }
          if (needGroupKill) {
            const killSent = killEntryProcess(child, "SIGKILL", { exited: true, platform });
            if (killSent && !stdioClosed) {
              await waitWithTimeout(stdioClosePromise, Math.min(600, safeKillConfirmMs));
            }
          }
        } else {
          await waitWithTimeout(stdioClosePromise, Math.min(600, safeKillConfirmMs));
        }
      }
      if (!stdioClosed) {
        for (const s of [child?.stdin, child?.stdout, child?.stderr]) {
          try { s?.destroy(); } catch {}
        }
        await waitWithTimeout(stdioClosePromise, 200);
        markStdioClosed();
      }
      markExitDone();
      return { exited: exited || Boolean(child?.exitCode !== null || child?.signalCode !== null), cleanupFailed };
    })();
    return closePromise;
  };

  const failAndStopRound = (message, { settlePending = null } = {}) => {
    sawTerminalFailure = true;
    if (!terminalFailureMessage && message) {
      terminalFailureMessage = safeShortMessage(message);
    }
    steerClosed = true;
    closing = true;
    if (pendingInterrupt) {
      const p = pendingInterrupt;
      pendingInterrupt = null;
      if (settlePending) {
        settlePendingSteers(p, settlePending);
      } else {
        settlePendingSteers(p, {
          delivered: false,
          status: canceling || interrupted ? "too_late" : "unknown",
          reason: canceling || interrupted ? "interrupted" : "steer_unconfirmed",
        });
      }
    }
    roundCompleted = true;
    resolveDone();
    void closeChild({ gracefulStdin: false, stdinGraceMs: 0, forceInterrupted: true });
  };

  const sendMergedNextRound = () => {
    const pending = pendingInterrupt;
    if (!pending || pending.sealed || pending.newUserSent) return;
    clearPendingTimers(pending);

    // 写新 user 帧前二次检查取消信号、连接状态与全局总超时预算（绝不重置 deadline）。
    if (canceling || interrupted || ctrlRef?.isInterrupted()) {
      pendingInterrupt = null;
      settlePendingSteers(pending, { delivered: false, status: "too_late", reason: "interrupted" });
      return;
    }
    if (deadline > 0 && Date.now() >= deadline) {
      pendingInterrupt = null;
      timedOut = true;
      settlePendingSteers(pending, { delivered: false, status: "too_late", reason: "interrupted" });
      void triggerInterrupt("timeout");
      return;
    }
    if (exited || closed || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      failAndStopRound("stdin closed before next round", {
        settlePending: { delivered: false, status: "unknown", reason: "network_error" },
      });
      return;
    }

    pending.sealed = true;
    pending.newUserSent = true;
    const steerTexts = pending.steers.map((s) => s.text);
    const mergedText = formatMergedSteerMessage(steerTexts);

    // 清空上一轮缓冲、流状态与过程留痕，防止旧轮草稿/工具/文本污染新轮最终答案或过程记录。
    roundSeq += 1;
    interruptContinueCount += 1;
    resetRoundBuffer();
    safeCall(onRoundReset, { roundSeq, steerTexts });

    const ok = writeRaw(encodeClaudeUserFrame(mergedText));
    if (!ok) {
      failAndStopRound("failed writing merged user frame", {
        settlePending: { delivered: false, status: "unknown", reason: "network_error" },
      });
      return;
    }

    const remainingBudget = deadline > 0 ? Math.max(50, deadline - Date.now()) : safeNewRoundStartGraceMs;
    const startWaitMs = Math.min(safeNewRoundStartGraceMs, remainingBudget);
    pending.startTimer = setTimeout(() => {
      if (pendingInterrupt !== pending || pending.startConfirmed) return;
      failAndStopRound("new round start confirmation timeout", {
        settlePending: { delivered: false, status: "unknown", reason: "steer_unconfirmed" },
      });
    }, startWaitMs);
    if (typeof pending.startTimer.unref === "function") pending.startTimer.unref();
  };

  const armWaitForOldResult = (pending) => {
    clearPendingTimers(pending);
    const remainingBudget = deadline > 0 ? Math.max(50, deadline - Date.now()) : safeOldResultGraceMs;
    const waitMs = Math.min(safeOldResultGraceMs, remainingBudget);
    pending.waitTimer = setTimeout(() => {
      if (pendingInterrupt !== pending || pending.oldResultSeen || pending.sealed) return;
      failAndStopRound("old round did not stop after interrupt", {
        settlePending: { delivered: false, status: "unknown", reason: "steer_unconfirmed" },
      });
    }, waitMs);
    if (typeof pending.waitTimer.unref === "function") pending.waitTimer.unref();
  };

  const armWaitForControlResponse = (pending) => {
    clearPendingTimers(pending);
    const remainingBudget = deadline > 0 ? Math.max(50, deadline - Date.now()) : safeControlRespGraceMs;
    const waitMs = Math.min(safeControlRespGraceMs, remainingBudget);
    pending.waitTimer = setTimeout(() => {
      if (pendingInterrupt !== pending || pending.controlOk !== null || pending.sealed) return;
      failAndStopRound("missing interrupt control_response", {
        settlePending: { delivered: false, status: "unknown", reason: "steer_unconfirmed" },
      });
    }, waitMs);
    if (typeof pending.waitTimer.unref === "function") pending.waitTimer.unref();
  };

  const handleControlResponse = (ctrlResp) => {
    const pending = pendingInterrupt;
    if (!pending || pending.sealed || pending.newUserSent) return;
    if (!ctrlResp.requestId || ctrlResp.requestId !== pending.requestId) {
      // request_id 不匹配：绝不误认，继续等待匹配回执或超时失败。
      return;
    }
    if (pending.kind === "cancel") {
      clearPendingTimers(pending);
      return;
    }
    if (!ctrlResp.ok) {
      clearPendingTimers(pending);
      pending.controlOk = false;
      failAndStopRound(ctrlResp.errorMessage || "interrupt rejected", {
        settlePending: { delivered: false, status: "failed", reason: "steer_failed" },
      });
      return;
    }
    pending.controlOk = true;
    if (pending.oldResultSeen) {
      sendMergedNextRound();
    } else {
      armWaitForOldResult(pending);
    }
  };

  const handleStdoutLine = (line, meta = null) => {
    if (roundCompleted) return;
    if (meta?.truncated) {
      sawLineOverflow = true;
      roundStreamState?.markOverflow();
      emitStreamTaint("line_overflow");
      failAndStopRound("stdout line overflow");
      return;
    }
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    const isSoftOversized = trimmed.length > 256 * 1024;
    if (isSoftOversized) sawSoftLineOverflow = true;

    const obj = tryParseJsonObj(trimmed);
    if (!obj) {
      roundStreamState?.pushLine(trimmed, meta);
      const snap = roundStreamState?.snapshot();
      if (snap?.sawLineOverflow || snap?.rawCorruptJsonl || snap?.corruptJsonl) {
        if (snap.sawLineOverflow) {
          sawLineOverflow = true;
          emitStreamTaint("line_overflow");
        }
        if (snap.rawCorruptJsonl || snap.corruptJsonl) {
          sawCorruptJsonl = true;
          if (!snap.sawLineOverflow) emitStreamTaint("corrupt_jsonl");
        }
        failAndStopRound(snap.sawLineOverflow ? "stdout line overflow" : "corrupt jsonl");
      }
      return;
    }

    // 入站请求与本机发出的 interrupt 分流。未接入逐工具审批，明确拒绝，禁止回显工具输入。
    if (obj.type === "control_request") {
      const id = obj.request_id;
      if (typeof id !== "string" || !id.trim() || id.length > 512) {
        failAndStopRound("invalid control request id");
        return;
      }
      const response = { subtype: "error", request_id: id, error: "unsupported_control_request" };
      if (!writeRaw(JSON.stringify({ type: "control_response", response }) + "\n")) {
        failAndStopRound("control response write failed");
      }
      return;
    }

    // 1) 控制响应帧：独立分流，不写入业务流状态与 roundStdoutLines。
    if (obj.type === "control_response") {
      const ctrlResp = parseClaudeControlResponse(obj);
      if (ctrlResp) handleControlResponse(ctrlResp);
      return;
    }

    // 2) 嵌套子代理帧：严格隔离，不得覆盖主 sessionId、不得提前结案、不得确认新轮启动。
    if (isNestedObj(obj)) {
      const nestedEv = roundStreamState?.pushLine(trimmed, meta);
      if (nestedEv?.sawTool) sawToolAcrossRounds = true;
      if (nestedEv?.progress && (nestedEv.progress.stage === "tool_use" || nestedEv.progress.stage === "tool_result")) {
        ctrlRef?.emitProgress(nestedEv.progress);
      }
      return;
    }

    const frameSessionId = pickClaudeSessionId(obj);
    if (confirmedMainSession && mainSessionId && frameSessionId && frameSessionId !== mainSessionId) {
      // 跨 session 杂帧不得覆盖主 sessionId、确认新轮启动或结案主轮。
      return;
    }

    // 3) 若正在等待新轮启动确认，先以真实非嵌套新轮流帧确认启动并结算本批全部 steer_id。
    if (pendingInterrupt?.newUserSent && !pendingInterrupt.startConfirmed) {
      if (isNewRoundStartConfirmation(obj)) {
        const startedPending = pendingInterrupt;
        startedPending.startConfirmed = true;
        pendingInterrupt = null;
        settlePendingSteers(startedPending, {
          delivered: true,
          status: "started",
          via: "interrupt_continue",
        });
        // 若本帧就是终帧 result，不再唤醒下一轮纠偏等待者，直接进入终帧收尾。
        if (obj.type !== "result") {
          ctrlRef?.notifySteerReady();
        }
      } else {
        // 等待新轮启动确认期间严禁吞掉混协议帧或非嵌套错误帧，仅无害杂项帧（rate_limit_event / user 回显 / system.task_progress 等）继续等待。
        const c = classifyStreamEvent(obj);
        const isForeignFrame =
          isForeignStrictFrame("claude-code", c) ||
          c.rawType === "response.failed" ||
          c.rawType.startsWith("item.");
        if (isForeignFrame) {
          pushRoundStdoutLine(trimmed);
          const ev = roundStreamState?.pushLine(trimmed, meta);
          sawMixedProtocol = true;
          emitStreamTaint("mixed_protocol");
          safeCall(onTranscriptEvent, obj, { ...(ev || c), mixedProtocol: true }, isSoftOversized ? { softOversized: true } : null);
          ctrlRef?.emitProgress({ stage: "error", detail: "error" });
          failAndStopRound("mixed protocol frames", {
            settlePending: { delivered: false, status: "unknown", reason: "steer_unconfirmed" },
          });
          return;
        }
        if (!c.isNested && (c.isError || c.isFatalError || c.isRecoverableError)) {
          pushRoundStdoutLine(trimmed);
          const ev = roundStreamState?.pushLine(trimmed, meta);
          if (ev && !ev.latchedError) {
            safeCall(onTranscriptEvent, obj, ev, isSoftOversized ? { softOversized: true } : null);
          }
          ctrlRef?.emitProgress(ev?.progress || c.progress || { stage: "error", detail: "error" });
          failAndStopRound(c.errorText || "claude stream error", {
            settlePending: { delivered: false, status: "unknown", reason: "steer_unconfirmed" },
          });
          return;
        }
        return;
      }
    }

    const snapBefore = roundStreamState ? roundStreamState.snapshot() : null;
    const isResultFrame = obj.type === "result";

    // 4) 主轮 result 帧判定：严格区分正常抢先完成 / 预期中断 / 真实失败（绝不误吞）。
    if (isResultFrame) {
      const subtypeLower = typeof obj.subtype === "string" ? obj.subtype.trim().toLowerCase() : "";
      const isCleanSuccess = subtypeLower === "success" && obj.is_error !== true && !(Array.isArray(obj.errors) && obj.errors.length > 0);
      const streamCleanBefore = Boolean(
        !snapBefore?.sawFatalError &&
          !snapBefore?.sawNonReconnectError &&
          !snapBefore?.isError &&
          !snapBefore?.errorMeta &&
          !snapBefore?.sawLineOverflow &&
          !snapBefore?.sawFinalOverflow &&
          !snapBefore?.corruptJsonl &&
          !snapBefore?.mixedProtocol &&
          !snapBefore?.lateFinalAnswer
      );
      const activeSteerInterrupt = Boolean(
        pendingInterrupt &&
          pendingInterrupt.kind === "steer" &&
          pendingInterrupt.roundSeq === roundSeq &&
          !pendingInterrupt.sealed &&
          !pendingInterrupt.newUserSent &&
          !canceling &&
          !interrupted
      );

      // 预期中断候选：仅限 error_during_execution + 无真实错误证据 + 当前确有待决 steer 中断 + 流未污染。
      if (
        activeSteerInterrupt &&
        subtypeLower === "error_during_execution" &&
        streamCleanBefore &&
        !hasExplicitNonInterruptErrorEvidence(obj)
      ) {
        const pending = pendingInterrupt;
        pending.oldResultSeen = true;
        if (pending.controlOk === true) {
          sendMergedNextRound();
          return;
        }
        if (pending.controlOk === false) {
          failAndStopRound("interrupt rejected", {
            settlePending: { delivered: false, status: "failed", reason: "steer_failed" },
          });
          return;
        }
        // result 先于 control_response 到达：保留本轮等待短暂核对 control_response(request_id, success)。
        armWaitForControlResponse(pending);
        return;
      }

      // 非预期中断（正常完成抢先 / 真实业务失败 / 无待决中断的 error_during_execution / 取消中收尾）：
      // 将本帧交给最终轮状态机，并确定性结算所有待决纠偏。
      if (pendingInterrupt) {
        const p = pendingInterrupt;
        pendingInterrupt = null;
        if (canceling || interrupted) {
          settlePendingSteers(p, { delivered: false, status: "too_late", reason: "interrupted" });
        } else {
          settlePendingSteers(p, { delivered: false, status: "too_late", reason: "too_late" });
        }
      }
      pushRoundStdoutLine(trimmed);
      const ev = roundStreamState?.pushLine(trimmed, meta);
      if (ev?.sawTool) sawToolAcrossRounds = true;
      if (ev?.sessionId && !confirmedMainSession) {
        mainSessionId = ev.sessionId;
        confirmedMainSession = true;
        ctrlRef?.emitSessionId(mainSessionId);
      }
      if (ev && !ev.latchedError) {
        safeCall(onTranscriptEvent, obj, ev, isSoftOversized ? { softOversized: true } : null);
      }
      const snapAfter = roundStreamState?.snapshot();
      if (snapAfter?.sawLineOverflow) sawLineOverflow = true;
      if (snapAfter?.corruptJsonl) sawCorruptJsonl = true;
      if (snapAfter?.mixedProtocol) sawMixedProtocol = true;
      if (snapAfter?.lateFinalAnswer) sawLateFinal = true;
      if (isCleanSuccess && !snapAfter?.isError) {
        ctrlRef?.emitProgress({ stage: "completed", detail: "done" });
      } else {
        ctrlRef?.emitProgress({ stage: "error", detail: "error" });
      }
      steerClosed = true;
      roundCompleted = true;
      resolveDone();
      return;
    }

    // 5) 常规主轮流帧（system / assistant / user tool_result 等）。
    pushRoundStdoutLine(trimmed);
    const ev = roundStreamState?.pushLine(trimmed, meta);
    if (!ev) return;
    if (ev.sawTool) sawToolAcrossRounds = true;
    if (ev.sessionId && !confirmedMainSession) {
      mainSessionId = ev.sessionId;
      confirmedMainSession = true;
      ctrlRef?.emitSessionId(mainSessionId);
    }
    if (ev.mixedProtocol) {
      sawMixedProtocol = true;
      emitStreamTaint("mixed_protocol");
      safeCall(onTranscriptEvent, obj, ev, isSoftOversized ? { softOversized: true } : null);
      failAndStopRound("mixed protocol frames");
      return;
    }
    if (!ev.latchedError) {
      safeCall(onTranscriptEvent, obj, ev, isSoftOversized ? { softOversized: true } : null);
    }
    if (ev.progress && !isSoftOversized) {
      ctrlRef?.emitProgress(ev.progress);
    }
    const snapNow = roundStreamState?.snapshot();
    if (snapNow?.sawLineOverflow || snapNow?.sawFinalOverflow) {
      sawLineOverflow = true;
      emitStreamTaint(snapNow.sawLineOverflow ? "line_overflow" : "final_overflow");
      failAndStopRound("stdout line overflow");
    }
  };

  const triggerInterrupt = (reason = "canceled") => {
    if (interruptPromise) return interruptPromise;
    canceling = true;
    interrupted = true;
    steerClosed = true;
    closing = true;
    if (reason === "timeout") timedOut = true;
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    const existingPending = pendingInterrupt;
    const alreadySentCancelableInterrupt = Boolean(
      existingPending && existingPending.kind === "steer" && !existingPending.newUserSent && !existingPending.sealed
    );
    if (existingPending) {
      settlePendingSteers(existingPending, { delivered: false, status: "too_late", reason: "interrupted" });
      if (alreadySentCancelableInterrupt) {
        existingPending.kind = "cancel";
      } else {
        pendingInterrupt = null;
      }
    }

    interruptPromise = (async () => {
      if (!child || exited) {
        pendingInterrupt = null;
        resolveDone();
        if (child) {
          await closeChild({ gracefulStdin: false, stdinGraceMs: 0, forceInterrupted: true });
          if (exited) ctrlRef?.markChildExited();
        }
        return;
      }
      const canSendInterrupt = Boolean(writeAttempted && !roundCompleted && !exited);
      if (canSendInterrupt) {
        if (!alreadySentCancelableInterrupt) {
          const reqId = `cl_int_${roundSeq}_${++controlReqSeq}`;
          writeRaw(encodeClaudeInterruptFrame(reqId));
        }
        await waitWithTimeout(Promise.race([roundDonePromise || Promise.resolve(), exitPromise]), safeInterruptGraceMs);
      }
      pendingInterrupt = null;
      resolveDone();
      await closeChild({
        gracefulStdin: canSendInterrupt && (roundCompleted || exited),
        stdinGraceMs: canSendInterrupt && roundCompleted ? 250 : 0,
        forceInterrupted: true,
      });
      if (exited) ctrlRef?.markChildExited();
    })();
    return interruptPromise;
  };

  const buildResultPayload = ({
    code = 1,
    sig = null,
    isTimedOut = false,
    stderr = "",
    preSend = false,
    forceError = false,
    forceErrorMessage = "",
  } = {}) => {
    const finalized = roundStreamState
      ? roundStreamState.finalize()
      : {
          text: "",
          sessionId: mainSessionId,
          actualModel: "",
          threadLink: "",
          usage: null,
          structured: null,
          isError: true,
          status: "",
          needsInput: false,
          hasExtractedText: false,
          sawTool: false,
          hasFinalResult: false,
        };
    const isErr = Boolean(forceError || sawTerminalFailure || finalized.isError || isTimedOut || code !== 0 || sig);
    const parsed = {
      ...finalized,
      sessionId: finalized.sessionId || mainSessionId,
      sawTool: Boolean(sawToolAcrossRounds || finalized.sawTool),
      isError: isErr,
      hasFinalResult: isErr ? false : finalized.hasFinalResult,
      ...(sawLineOverflow ? { lineOverflow: true } : {}),
      ...(sawCorruptJsonl ? { corruptJsonl: true } : {}),
      ...(sawMixedProtocol ? { mixedProtocol: true } : {}),
      ...(sawLateFinal ? { lateFinalAnswer: true } : {}),
      ...(isErr && (forceErrorMessage || terminalFailureMessage) && !finalized.text
        ? { text: forceErrorMessage || terminalFailureMessage }
        : {}),
    };
    return {
      code,
      signal: sig,
      timedOut: Boolean(isTimedOut),
      stdout: roundStdoutLines.join("\n"),
      stderr: String(stderr || stderrCap.text() || terminalFailureMessage || ""),
      sessionId: parsed.sessionId,
      protocol: CLAUDE_STREAM_PROTOCOL,
      ...(sawLineOverflow || sawSoftLineOverflow ? { stdoutLineOverflow: sawLineOverflow } : {}),
      ...(writeAttempted || spawnStarted ? { writeAttempted: true, sawBusinessProgress: true } : {}),
      ...(preSend ? { preSend: true } : {}),
      parsed,
    };
  };

  return {
    mode: "claude_stream",
    steerMode: "native",
    isCoalescingSteer() {
      return Boolean(
        pendingInterrupt &&
          pendingInterrupt.kind === "steer" &&
          !pendingInterrupt.sealed &&
          !pendingInterrupt.newUserSent &&
          !canceling &&
          !interrupted &&
          !closing &&
          !roundCompleted &&
          !exited
      );
    },
    isSteerReady() {
      if (canceling || interrupted || closing || steerClosed || roundCompleted || exited) return false;
      if (!writeAttempted || firstFrameWriteInProgress) return false;
      if (pendingInterrupt) {
        return pendingInterrupt.kind === "steer" && !pendingInterrupt.sealed && !pendingInterrupt.newUserSent;
      }
      return true;
    },
    closeSteerWindow() {
      steerClosed = true;
    },
    start(ctrl) {
      ctrlRef = ctrl;
      const execSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      resetRoundBuffer();

      const maybeFallbackBeforeSend = (err) => {
        if (err?.preSendFallback && !spawnStarted && !writeAttempted && !ctrl.isInterrupted() && !interrupted) {
          ctrl.transitionModeBeforeSend("cold_cli", coldSteerMode, "fallback_to_cold");
          safeCall(onPreSendFallback, err);
        }
      };

      const run = async () => {
        if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
          settled = true;
          return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
        }

        const eligibility = resolveClaudeStreamEligibility(worker, { platform });
        if (!eligibility.supported) {
          const err = makeClaudeStreamError(
            `unsupported claude stream worker: ${eligibility.reason}`,
            eligibility.reason,
            { preSendFallback: true }
          );
          maybeFallbackBeforeSend(err);
          throw err;
        }

        let cmd = "";
        try {
          cmd = buildClaudeStreamCommand({
            worker,
            commandTemplate: commandTemplate || worker?.command || "",
            model,
            thinkingLevel,
            sessionId: mainSessionId,
            schemaJson: schemaJsonStr,
            cwd,
            homeDir,
            env,
            platform,
          });
        } catch (err) {
          // 思考等级等显式参数校验失败不得静默降级吞错，且在 confirmReplayGuard 之前失败。
          throw err;
        }
        if (!cmd) {
          const err = makeClaudeStreamError("empty claude stream command", "empty_command", { preSendFallback: true });
          maybeFallbackBeforeSend(err);
          throw err;
        }

        const procEnv = buildProcEnv(env, platform);
        const spec = buildSpawnSpec(cmd, {
          cwd: cwd || os.homedir(),
          env: procEnv,
          platform,
          fsImpl,
          directPosix: true,
        });

        if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
          settled = true;
          return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
        }

        // PR5：资格校验、命令与 spawn 参数全部就绪后，在真正 spawn 前一刻才执行防重放确认。
        if (typeof confirmReplayGuard === "function") {
          await confirmReplayGuard();
        }
        if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
          settled = true;
          return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
        }

        roundDonePromise = new Promise((resolve) => {
          resolveRoundDone = resolve;
        });
        exitPromise = new Promise((resolve) => {
          resolveExit = resolve;
        });
        stdioClosePromise = new Promise((resolve) => {
          resolveStdioClose = resolve;
        });

        let asyncSpawnErr = null;
        try {
          child = spec.args === null ? spawn(spec.file, spec.options) : spawn(spec.file, spec.args, spec.options);
        } catch (err) {
          const formatted = formatSpawnError(err, spec, { platform, fsImpl, env: procEnv });
          const wrapped = makeClaudeStreamError(formatted?.message || "spawn_failed", formatted?.code || "spawn_failed", {
            preSendFallback: true,
          });
          markStdioClosed();
          markExitDone();
          maybeFallbackBeforeSend(wrapped);
          throw wrapped;
        }

        if (child?.pid) {
          spawnStarted = true;
          ctrl.attachChild(child, { owned: true });
          safeCall(onSpawn, child);
        }

        outStreamer = createLineStreamer(
          (line, meta) => {
            handleStdoutLine(line, meta);
          },
          {
            maxLineBytes: safeMaxLineBytes,
            onOverflow: () => {
              sawLineOverflow = true;
              roundStreamState?.markOverflow();
              emitStreamTaint("line_overflow");
              failAndStopRound("stdout line overflow");
            },
          }
        );

        child.stdout?.on("data", (chunk) => {
          outStreamer?.push(chunk);
        });
        child.stderr?.on("data", (chunk) => {
          stderrCap.push(chunk);
        });
        child.stdin?.on("error", () => {
          // EPIPE 交由 exit/close 统一收口。
        });
        child.on("error", (err) => {
          const formatted = formatSpawnError(err, spec, { platform, fsImpl, env: procEnv });
          if (!child?.pid && !spawnStarted && !writeAttempted) {
            asyncSpawnErr = makeClaudeStreamError(formatted?.message || "spawn_error", formatted?.code || "spawn_error", {
              preSendFallback: true,
            });
            exited = true;
            closed = true;
            markStdioClosed();
            markExitDone();
            resolveDone();
            return;
          }
          if (!roundCompleted) {
            failAndStopRound(formatted?.message || "process_error");
          }
        });
        child.on("exit", (code, sig) => {
          exitCode = code;
          exitSignal = sig;
          exited = true;
          if (!drainTimer && !closePromise) {
            drainTimer = setTimeout(() => {
              for (const s of [child?.stdin, child?.stdout, child?.stderr]) {
                try { s?.destroy(); } catch {}
              }
              markStdioClosed();
              markExitDone();
              resolveDone();
            }, 500);
            if (typeof drainTimer.unref === "function") drainTimer.unref();
          }
        });
        child.on("close", (code, sig) => {
          if (exitCode === null) exitCode = code;
          if (exitSignal === null) exitSignal = sig;
          exited = true;
          closed = true;
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = null;
          }
          outStreamer?.flush();
          if (pendingInterrupt && !roundCompleted) {
            const pending = pendingInterrupt;
            pendingInterrupt = null;
            if (canceling || interrupted) {
              settlePendingSteers(pending, { delivered: false, status: "too_late", reason: "interrupted" });
            } else if (pending.newUserSent && !pending.startConfirmed) {
              settlePendingSteers(pending, { delivered: false, status: "unknown", reason: "steer_unconfirmed" });
            } else {
              settlePendingSteers(pending, { delivered: false, status: "unknown", reason: "network_error" });
            }
          }
          markStdioClosed();
          markExitDone();
          resolveDone();
        });

        const onAbort = () => {
          void triggerInterrupt("canceled");
        };
        execSignal.addEventListener("abort", onAbort, { once: true });

        try {
          // 异步 ENOENT 场景：若 spawn 尚未返回 pid，微等待一拍以确认无即时启动错误。
          if (!child?.pid) {
            await waitWithTimeout(exitPromise, 200);
            if (asyncSpawnErr) {
              maybeFallbackBeforeSend(asyncSpawnErr);
              throw asyncSpawnErr;
            }
            if (exited && !spawnStarted && !writeAttempted) {
              const err = makeClaudeStreamError("claude process exited before start", "spawn_failed", {
                preSendFallback: true,
              });
              maybeFallbackBeforeSend(err);
              throw err;
            }
          }

          if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
            await closeChild({ gracefulStdin: false, stdinGraceMs: 0, forceInterrupted: true });
            return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted" });
          }

          // 全局任务总超时截止时间：跨所有纠偏轮次保持不变。
          const taskTimeoutMs = Math.min(2_147_483_647, Math.max(1000, (Number(timeoutSec) || 900) * 1000));
          deadline = Date.now() + taskTimeoutMs;
          deadlineTimer = setTimeout(() => {
            if (roundCompleted || exited) return;
            void triggerInterrupt("timeout");
          }, taskTimeoutMs);
          if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

          // 确保首帧始终是业务 user 帧，先置 firstFrameWriteInProgress 防止 STARTING 期间排队的纠偏在 markBusinessSendAttempted 时抢先写出 interrupt。
          firstFrameWriteInProgress = true;
          writeAttempted = true;
          ctrl.markBusinessSendAttempted();
          const wroteFirst = writeRaw(encodeClaudeUserFrame(promptText));
          firstFrameWriteInProgress = false;
          if (!wroteFirst) {
            failAndStopRound("failed writing initial user frame");
          } else {
            ctrl.notifySteerReady();
          }

          await roundDonePromise;

          if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }

          if (interrupted || canceling || ctrl.isInterrupted()) {
            await closeChild({ gracefulStdin: false, stdinGraceMs: 0, forceInterrupted: true });
            return buildResultPayload({
              code: null,
              sig: "SIGTERM",
              isTimedOut: timedOut,
              stderr: timedOut ? `claude stream timed out (${timeoutSec}s)` : "interrupted",
              forceError: true,
              forceErrorMessage: timedOut ? `claude stream timed out (${timeoutSec}s)` : "interrupted",
            });
          }

          // 正常收到终帧后关闭 stdin，确认进程退出并排空输出。
          await closeChild({ gracefulStdin: true, stdinGraceMs: safeExitGraceMs, forceInterrupted: false });

          if (sawTerminalFailure) {
            return buildResultPayload({
              code: exitCode ?? 1,
              sig: exitSignal || null,
              forceError: true,
              forceErrorMessage: terminalFailureMessage || "claude stream failed",
            });
          }

          const snapDone = roundStreamState?.snapshot();
          const exitedByGracefulSignal =
            platform === "win32"
              ? killedByGracefulCleanup
              : Boolean(
                  killedByGracefulCleanup &&
                    exitCode === null &&
                    (exitSignal === "SIGTERM" || exitSignal === "SIGKILL")
                );
          const treatGracefulCleanupAsZero = Boolean(
            roundCompleted &&
              !sawTerminalFailure &&
              !interrupted &&
              !canceling &&
              exitedByGracefulSignal &&
              snapDone?.hasFinalResult &&
              !snapDone?.isError
          );
          const finalExitCode = treatGracefulCleanupAsZero
            ? 0
            : (exitCode === null ? (exitSignal ? null : 0) : exitCode);
          const finalExitSig = treatGracefulCleanupAsZero ? null : (exitSignal || null);
          return buildResultPayload({
            code: finalExitCode,
            sig: finalExitSig,
          });
        } finally {
          execSignal.removeEventListener("abort", onAbort);
          if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }
          steerClosed = true;
          if (pendingInterrupt) {
            const p = pendingInterrupt;
            pendingInterrupt = null;
            settlePendingSteers(p, {
              delivered: false,
              status: canceling || interrupted ? "too_late" : "unknown",
              reason: canceling || interrupted ? "interrupted" : "steer_unconfirmed",
            });
          }
          closing = true;
          if (child) {
            await closeChild({
              gracefulStdin: roundCompleted && !sawTerminalFailure && !interrupted,
              stdinGraceMs: roundCompleted && !sawTerminalFailure && !interrupted ? Math.min(500, safeExitGraceMs) : 0,
              forceInterrupted: Boolean(interrupted || sawTerminalFailure),
            });
          }
          if (exited) ctrl.markChildExited();
          settled = true;
        }
      };

      runPromise = run();
      return runPromise;
    },
    steer(text, { steerId } = {}) {
      if (canceling || interrupted) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      if (closing || steerClosed || roundCompleted || exited || !child || !writeAttempted) {
        return { delivered: false, status: "too_late", reason: "too_late" };
      }
      if (deadline > 0 && Date.now() >= deadline) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      const cleanText = String(text ?? "");
      if (!cleanText.trim()) {
        return { delivered: false, status: "failed", reason: "steer_failed" };
      }

      // 中断窗口内（已发 interrupt、尚未发新 user 帧）：并入当前批次队列，上限 8 条。
      if (pendingInterrupt) {
        if (pendingInterrupt.kind !== "steer" || pendingInterrupt.sealed || pendingInterrupt.newUserSent) {
          return { delivered: false, status: "too_late", reason: "too_late" };
        }
        if (pendingInterrupt.steers.length >= safeMaxWindowSteers) {
          return { delivered: false, status: "failed", reason: "limit_reached" };
        }
        return new Promise((resolve) => {
          pendingInterrupt.steers.push({ steerId, text: cleanText, resolve });
        });
      }

      // 最多 5 次中断续接，超限明确拒绝。
      if (interruptContinueCount >= safeMaxInterruptContinues) {
        return { delivered: false, status: "failed", reason: "limit_reached" };
      }

      const requestId = `cl_int_${roundSeq}_${++controlReqSeq}`;
      return new Promise((resolve) => {
        const pending = {
          kind: "steer",
          requestId,
          roundSeq,
          steers: [{ steerId, text: cleanText, resolve }],
          sealed: false,
          newUserSent: false,
          startConfirmed: false,
          controlOk: null,
          oldResultSeen: false,
          waitTimer: null,
          startTimer: null,
        };
        pendingInterrupt = pending;

        const sent = writeRaw(encodeClaudeInterruptFrame(requestId));
        if (!sent) {
          pendingInterrupt = null;
          settlePendingSteers(pending, { delivered: false, status: "unknown", reason: "network_error" });
          return;
        }
        armWaitForOldResult(pending);
      });
    },
    interrupt(reason = "canceled") {
      return triggerInterrupt(reason);
    },
    async waitClosed({ graceMs = safeInterruptGraceMs } = {}) {
      if (settled && (!child || exited)) return { closed: true, timedOut: false };
      const waiters = [];
      if (runPromise) waiters.push(runPromise);
      if (exitPromise) waiters.push(exitPromise);
      if (!waiters.length) return { closed: true, timedOut: false };
      const waited = await waitWithTimeout(Promise.allSettled(waiters), graceMs);
      return { closed: !waited.timedOut, timedOut: waited.timedOut };
    },
  };
}
