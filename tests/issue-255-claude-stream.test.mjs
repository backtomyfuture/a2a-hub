import { pairTestDevice } from "./join-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  CLAUDE_STREAM_PROTOCOL,
  createClaudeStreamAdapter,
  resolveClaudeStreamEligibility,
} from "../src/core/claude-stream-transport.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { resolveDeviceSyncWorkers } from "../src/core/device-sync.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { localizeHubSystemText as localizeServerText } from "../src/core/i18n.mjs";
import { patchNodeAppEnv } from "../src/core/node-config.mjs";
import { buildSpawnSpec, resolveNodeCmdShim } from "../src/core/proc.mjs";
import {
  formatSteerResultActivityBody,
  STEER_RESULT_DEDUPE_PREFIX,
  STEER_RESULT_VIAS,
} from "../src/core/receipt.mjs";
import { startExecution } from "../src/core/runtime-execution.mjs";
import { RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS } from "../src/core/runtime-transcript.mjs";
import { shellQuote } from "../src/core/thinking.mjs";
import {
  buildClaudeStreamCommand,
  encodeClaudeInterruptFrame,
  encodeClaudeUserFrame,
  parseClaudeControlResponse,
} from "../src/core/worker-transport.mjs";
import { localizeHubSystemText as localizeWebText, setLocale } from "../src/web/i18n.js";

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function mkTmp(prefix = "ah-255-pr7-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDirs(dirs) {
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeIsolatedEnv(homeDir, binDir, extra = {}) {
  const base = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`,
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) base[key] = process.env[key];
    }
  }
  return { ...base, ...extra };
}

function writeFakeClaudeBin(binDir, scriptBody, { name = "claude" } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const jsPath = path.join(binDir, `${name}.mjs`);
  fs.writeFileSync(jsPath, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      [
        "@echo off",
        `SET "node=${process.execPath}"`,
        `"%node%" "%~dp0${name}.mjs" %*`,
        "EXIT /B %ERRORLEVEL%",
        "",
      ].join("\r\n"),
      "utf8"
    );
    return cmdPath;
  }
  const shPath = path.join(binDir, name);
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(jsPath)} "$@"\n`,
    { mode: 0o755 }
  );
  return shPath;
}

function makeBuiltinClaudeWorker(binPath, extra = {}) {
  const binTok = shellQuote(binPath);
  return {
    key: "claude",
    name: "Claude Code",
    platform: "claude-code",
    command: `${binTok} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
    resume_command: `${binTok} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
    output_mode: "jsonl",
    approval_policy: "never",
    timeout_sec: 60,
    ...extra,
  };
}

function readJsonLines(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// 通用可脚本化 fake claude（支持 --version、单向冷执行与双向 stream-json），全部调用与帧落盘用于强断言。
function makeScriptedClaudeSource({ logFile, version = "2.1.358 (Claude Code)", behaviorFile = "" } = {}) {
  return `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const LOG = ${JSON.stringify(logFile)};
const BEHAVIOR_FILE = ${JSON.stringify(behaviorFile)};
const VERSION = ${JSON.stringify(version)};

const logEvent = (ev) => {
  fs.appendFileSync(LOG, JSON.stringify({ ts: Date.now(), pid: process.pid, ...ev }) + "\\n");
};

const readBehavior = () => {
  if (!BEHAVIOR_FILE) return {};
  try {
    return JSON.parse(fs.readFileSync(BEHAVIOR_FILE, "utf8"));
  } catch {
    return {};
  }
};

const args = process.argv.slice(2);
if (args.includes("--version")) {
  logEvent({ kind: "version", args });
  process.stdout.write(VERSION + "\\n");
  process.exit(0);
}

const isBidi = args.includes("--input-format") && args[args.indexOf("--input-format") + 1] === "stream-json";
const b = readBehavior();
logEvent({ kind: isBidi ? "bidi_spawn" : "cold_spawn", args, cwd: process.cwd(), mode: b.mode || "ok",
  localEnv: process.env.CLAUDE_CONFIG_DIR === "fixture-dir" && !!process.env.HOME && !process.env.AH_TEST_PRIVATE });

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

if (!isBidi) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (buf += c));
  process.stdin.on("end", () => {
    logEvent({ kind: "cold_stdin", text: buf.slice(0, 500) });
    send({ type: "system", subtype: "init", session_id: "cold-sess-1" });
    send({ type: "result", subtype: "success", is_error: false, session_id: "cold-sess-1", result: b.coldResult || "COLD_OK" });
    process.exit(0);
  });
} else {
  const resumeIdx = args.indexOf("--resume");
  const sessionId = resumeIdx >= 0 && args[resumeIdx + 1] ? args[resumeIdx + 1] : (b.sessionId || "cl-sess-" + process.pid);
  const mode = b.mode || "ok";
  let userRound = 0;
  let savedToken = "";
  let firstPrompt = "";
  let grandchildPid = 0;
  let pendingRoundTimer = null;
  let pendingInterruptReq = "";
  let interruptedRound = false;

  if (mode === "ignore_signals") {
    process.on("SIGTERM", () => {
      logEvent({ kind: "sigterm_ignored" });
    });
  } else if (mode === "self_exit_on_sigterm_after_clean_success") {
    process.on("SIGTERM", () => {
      process.exit(b.exitCode || 3);
    });
  } else if (mode === "sighup_on_sigterm_after_clean_success") {
    process.on("SIGTERM", () => {
      // 使用 SIGHUP 而非 SIGSEGV：Linux 下 V8 WASM 陷阱处理器会拦截 SIGSEGV 导致延迟被 SIGKILL 收割；
      // SIGHUP 在 macOS/Linux 上均无 core dump 且即时终止，稳定验证非 SIGTERM/SIGKILL 信号不被翻判为 0。
      process.kill(process.pid, "SIGHUP");
    });
  }

  const spawnGrandchild = () => {
    if (grandchildPid) return;
    const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: false,
    });
    grandchildPid = gc.pid;
    logEvent({ kind: "grandchild_spawned", grandchildPid });
  };

  const emitRoundResult = (text) => {
    if (b.schemaOutput) {
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        structured_output: b.schemaOutput,
        result: "prose should be ignored",
      });
    } else {
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        result: text,
      });
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (raw) => {
    const line = raw.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    logEvent({ kind: "stdin_frame", msg });

    if (mode === "inbound_control") {
      if (msg.type === "user") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        send({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", input: "private-fixture" } });
      } else if (msg.type === "control_response") {
        emitRoundResult("DENIAL_RECEIVED");
      }
      return;
    }

    if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      const reqId = msg.request_id || "";
      pendingInterruptReq = reqId;
      logEvent({ kind: "interrupt_received", reqId, round: userRound });

      if (mode === "control_error") {
        send({ type: "control_response", response: { subtype: "error", request_id: reqId, error: "cannot interrupt" } });
        return;
      }
      if (mode === "control_mismatch") {
        send({ type: "control_response", response: { subtype: "success", request_id: "wrong-req-id" } });
        send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
        return;
      }
      if (mode === "interrupt_timeout_no_result") {
        send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
        return;
      }
      if (mode === "interrupt_missing_control_resp") {
        send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
        return;
      }
      if (mode === "normal_wins_race") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        send({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "NORMAL_WON_RACE" });
        send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
        return;
      }
      if (mode === "error_during_exec_with_errors") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
        send({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["API Error: 429 rate limited"],
          session_id: sessionId,
        });
        return;
      }
      if (mode === "error_during_exec_with_text") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
        send({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Fatal database outage",
          session_id: sessionId,
        });
        return;
      }
      if (b.interruptResultFrame) {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        interruptedRound = true;
        send({
          type: "control_response",
          response: { subtype: "success", request_id: reqId, response: { still_queued: [] } },
        });
        if (b.interruptUserFrame) {
          send(b.interruptUserFrame);
        }
        send({ session_id: sessionId, ...b.interruptResultFrame });
        return;
      }
      if (mode === "ignore_signals") {
        // 后台工具与孙进程均不停止
        return;
      }
      if (mode === "cancel_window_no_new_user") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        // 延迟发回执，制造中断窗口
        setTimeout(() => {
          send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
          send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
        }, b.interruptDelayMs || 180);
        return;
      }
      if (mode === "coalesce_window") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        interruptedRound = true;
        setTimeout(() => {
          send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
          send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
        }, b.interruptDelayMs || 180);
        return;
      }
      if (mode === "out_of_order") {
        if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
        interruptedRound = true;
        // 先发旧轮 result，延迟发 control_response（且用顶层 request_id 验证兼容）
        send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
        setTimeout(() => {
          send({ type: "control_response", request_id: reqId, response: { subtype: "success" } });
        }, 60);
        return;
      }

      if (pendingRoundTimer) { clearTimeout(pendingRoundTimer); pendingRoundTimer = null; }
      interruptedRound = true;
      send({ type: "control_response", response: { subtype: "success", request_id: reqId } });
      send({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId });
      return;
    }

    if (msg.type === "user") {
      userRound += 1;
      const content = String(msg.message?.content || "");
      logEvent({ kind: "user_round", round: userRound, content });

      if (mode === "crash_after_first_user") {
        send({ type: "system", subtype: "hook_started", session_id: sessionId });
        setTimeout(() => process.exit(2), 40);
        return;
      }

      if (mode === "ignore_signals") {
        spawnGrandchild();
        send({ type: "system", subtype: "init", session_id: sessionId });
        send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 60" } }] } });
        return;
      }

      if (mode === "real_error_no_interrupt") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        send({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          session_id: sessionId,
          ...(Array.isArray(b.errors) ? { errors: b.errors } : {}),
        });
        return;
      }

      if (mode === "custom_round_flow") {
        if (userRound === 1) {
          send({ type: "system", subtype: "init", session_id: sessionId });
          if (Array.isArray(b.round1Frames)) {
            for (const f of b.round1Frames) send({ session_id: sessionId, ...f });
          }
          pendingRoundTimer = setTimeout(() => emitRoundResult("SHOULD_NOT_FINISH_R1"), b.round1DelayMs || 5000);
          return;
        }
        if (Array.isArray(b.round2PreFrames)) {
          for (const f of b.round2PreFrames) send({ session_id: sessionId, ...f });
        }
        if (b.round2SuppressStart) return;
        send({ type: "system", subtype: "init", session_id: sessionId });
        emitRoundResult(b.round2ResultText || "CUSTOM_R2_OK");
        return;
      }

      if (
        mode === "hang_after_clean_success" ||
        mode === "self_exit_on_sigterm_after_clean_success" ||
        mode === "sighup_on_sigterm_after_clean_success"
      ) {
        send({ type: "system", subtype: "init", session_id: sessionId });
        emitRoundResult(b.resultText || "HANG_CLEAN_OK");
        setInterval(() => {}, 1000);
        return;
      }

      if (mode === "self_exit_nonzero_after_clean_success") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        emitRoundResult(b.resultText || "EXIT3_TEXT");
        setTimeout(() => process.exit(b.exitCode || 3), 10);
        return;
      }

      if (mode === "taint_after_tool") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        send({
          type: "assistant",
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_taint_1", name: "Read", input: { file_path: "a.txt" } }],
          },
        });
        setTimeout(() => {
          if (b.taintKind === "line_overflow") {
            process.stdout.write(JSON.stringify({ type: "assistant", pad: "x".repeat(b.padBytes || 2048) }) + "\\n");
          } else {
            process.stdout.write('{"type":"assistant","broken\\n');
          }
          // 保持存活，验证 onStreamTaint 在进程结束前即刻触发
          setTimeout(() => process.exit(0), 1500);
        }, b.taintDelayMs || 60);
        return;
      }

      if (mode === "tool_then_success") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        send({
          type: "assistant",
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_cnt_1", name: "Read", input: { file_path: "a.txt" } }],
          },
        });
        setTimeout(() => emitRoundResult(b.resultText || "TOOL_DONE_OK"), b.finishDelayMs || 40);
        return;
      }

      if (mode === "transcript_throttle") {
        if (userRound === 1) {
          send({ type: "system", subtype: "init", session_id: sessionId });
          for (let i = 0; i < 6; i++) {
            const id = "th_r1_" + i;
            const todos = Array.from({ length: 6 }, (_, idx) => ({
              content: "r1 item " + idx,
              status: idx < i ? "completed" : (idx === i ? "in_progress" : "pending"),
            }));
            send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }] } });
            send({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
          }
          pendingRoundTimer = setTimeout(() => emitRoundResult("SHOULD_NOT_FINISH_TH_R1"), b.round1DelayMs || 5000);
          return;
        }
        send({ type: "system", subtype: "thinking_tokens", session_id: sessionId });
        send({ type: "system", subtype: "init", session_id: sessionId });
        for (let i = 0; i < 8; i++) {
          const id = "th_r2_" + i;
          const todos = [
            { content: "r2 task A step " + i, status: "in_progress" },
            { content: "r2 task B step " + i, status: "pending" },
          ];
          send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }] } });
          send({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
        }
        setTimeout(() => emitRoundResult("THROTTLE_R2_OK"), 120);
        return;
      }

      if (mode === "context_keep" || mode === "out_of_order" || mode === "coalesce_window" || mode === "transcript_isolation") {
        if (userRound === 1) {
          firstPrompt = content;
          const m = /TOKEN=([A-Za-z0-9_-]+)/.exec(content);
          savedToken = m ? m[1] : "";
          send({ type: "system", subtype: "hook_started", session_id: sessionId });
          send({ type: "system", subtype: "init", session_id: sessionId });
          // 嵌套子代理干扰帧：不得覆盖主 sessionId 或提前结束轮次
          send({ type: "system", subtype: "init", session_id: "subagent-bad-sess", parent_tool_use_id: "tool_sub_1" });
          send({ type: "result", subtype: "success", is_error: false, session_id: "subagent-bad-sess", parent_tool_use_id: "tool_sub_1", result: "SUBAGENT_BAD" });
          // 旧轮草稿：不得污染新轮最终答案
          send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "OLD_DRAFT_MUST_NOT_LEAK" }] } });
          if (mode === "transcript_isolation") {
            const todos = Array.from({ length: 3 }, (_, idx) => ({ content: "r1 step " + idx, status: idx === 0 ? "in_progress" : "pending" }));
            for (let i = 0; i < 3; i++) {
              const id = "td_" + i;
              send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos: todos.map((t, k) => k < i ? { ...t, status: "completed" } : t) } }] } });
              send({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
            }
          }
          pendingRoundTimer = setTimeout(() => {
            emitRoundResult("ROUND1_DONE:" + savedToken);
          }, b.round1DelayMs || 5000);
          return;
        }
        // Round >= 2
        const repeatedOrig = Boolean(savedToken && content.includes(savedToken));
        // 若收到新轮，先发 thinking_tokens / init 确认新轮启动
        send({ type: "system", subtype: "thinking_tokens", session_id: sessionId });
        send({ type: "system", subtype: "init", session_id: sessionId });
        if (mode === "transcript_isolation") {
          send({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "tool_use", id: "r2_td", name: "TodoWrite", input: { todos: [{ content: "fresh round2 task", status: "in_progress" }] } }] } });
          send({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r2_td", content: "ok" }] } });
          pendingRoundTimer = setTimeout(() => emitRoundResult("ROUND2_OK:" + (content.includes("REVERSE") ? savedToken.split("").reverse().join("") : savedToken) + ":REPEATED_ORIG=" + repeatedOrig), 120);
          return;
        }
        const transformed = savedToken ? savedToken.split("").reverse().join("") : "NO_TOKEN";
        const marker = content.includes("REVERSE") ? transformed : savedToken;
        emitRoundResult("ROUND2_OK:" + marker + ":REPEATED_ORIG=" + repeatedOrig);
        return;
      }

      if (mode === "budget_invariant") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        if (userRound >= 2) {
          // 第二轮故意挂很久，验证总超时不会因纠偏被重置
          pendingRoundTimer = setTimeout(() => {
            emitRoundResult("SHOULD_HAVE_TIMED_OUT");
          }, 10_000);
        }
        return;
      }

      if (mode === "hang_until_interrupt") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        if (userRound >= 2) {
          send({ type: "system", subtype: "init", session_id: sessionId });
          pendingRoundTimer = setTimeout(() => emitRoundResult("DONE_R2"), 4000);
        }
        return;
      }

      if (mode === "normal_wins_race") {
        send({ type: "system", subtype: "init", session_id: sessionId });
        pendingRoundTimer = setTimeout(() => emitRoundResult("NORMAL_FINISHED"), 4000);
        return;
      }

      if (
        mode === "control_error" ||
        mode === "control_mismatch" ||
        mode === "interrupt_timeout_no_result" ||
        mode === "interrupt_missing_control_resp" ||
        mode === "error_during_exec_with_errors" ||
        mode === "error_during_exec_with_text" ||
        mode === "cancel_window_no_new_user"
      ) {
        send({ type: "system", subtype: "init", session_id: sessionId });
        pendingRoundTimer = setTimeout(() => {
          emitRoundResult("SHOULD_NOT_FINISH_BEFORE_STEER");
        }, 4000);
        return;
      }

      if (mode === "new_round_no_start") {
        if (userRound === 1) {
          send({ type: "system", subtype: "init", session_id: sessionId });
          pendingRoundTimer = setTimeout(() => emitRoundResult("SHOULD_NOT_FINISH"), 4000);
        }
        // round >= 2 刻意不发任何新轮启动帧
        return;
      }

      send({ type: "system", subtype: "init", session_id: sessionId });
      if (b.nestedNoise) {
        send({ type: "system", subtype: "init", session_id: "nested-id", parent_tool_use_id: "tu_nested" });
        send({ type: "result", subtype: "success", is_error: false, session_id: "nested-id", parent_tool_use_id: "tu_nested", result: "WRONG_NESTED" });
      }
      if (b.emitMultiByte) {
        // 拆分 UTF-8 多字节字符 + CRLF
        const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "你好世界🚀" }) + "\\r\\n";
        const buf = Buffer.from(line, "utf8");
        const mid = buf.indexOf(Buffer.from("🚀", "utf8")) + 2;
        process.stdout.write(buf.subarray(0, mid));
        setTimeout(() => process.stdout.write(buf.subarray(mid)), 15);
        return;
      }
      const echo = b.echoResume ? ("RESUME=" + sessionId + ":FINAL_OK") : (b.resultText || "OK");
      setTimeout(() => emitRoundResult(echo), b.finishDelayMs || 20);
    }
  });

  rl.on("close", () => {
    if (pendingRoundTimer) clearTimeout(pendingRoundTimer);
    if (
      mode === "hang_after_clean_success" ||
      mode === "self_exit_nonzero_after_clean_success" ||
      mode === "self_exit_on_sigterm_after_clean_success" ||
      mode === "sighup_on_sigterm_after_clean_success" ||
      mode === "taint_after_tool"
    ) {
      return;
    }
    if (!interruptedRound || userRound >= 2 || mode !== "hang_until_interrupt") {
      setTimeout(() => process.exit(0), 10);
    }
  });
}
`;
}

async function startTempHubAndDaemon({ tmpDir, worker, logFile, envExtra = {}, appEnv = {}, replayGuard = true } = {}) {
  const hubDir = path.join(tmpDir, "hub");
  const devDir = path.join(tmpDir, "dev");
  const homeDir = path.join(tmpDir, "home");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ah_owner_test_token_pr7" },
    withDeviceDaemon: false,
  });

  const owner = new GatewayClient(rt.url, { token: "ah_owner_test_token_pr7" });
  const devId = "pr7-dev";
  const devReg = await pairTestDevice(owner, { id: devId, name: "PR7 Device", max_concurrent: 2 });
  saveWorkersJson(devDir, [worker]);
  if (Object.keys(appEnv).length > 0) {
    patchNodeAppEnv(devDir, appEnv, { source: "local", processEnv: {} });
  }

  const binDir = path.dirname(worker.command.split(/\s+/)[0].replace(/^['"]|['"]$/g, ""));
  const env = makeIsolatedEnv(homeDir, binDir, envExtra);
  const client = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: devId,
    hubUrl: rt.url,
    token: devReg.token,
    client,
    homeDir,
    env,
    pollTimeoutSec: 5,
    heartbeatIntervalMs: 40,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    replayGuardRetryDelaysMs: [20, 40],
    validateWorker: null,
    logger: silentLogger,
  });

  // 如测试需要模拟旧 Hub（无 replay_guard）
  if (!replayGuard) {
    const origSync = client.syncDevice.bind(client);
    client.syncDevice = async (...args) => {
      const res = await origSync(...args);
      return { ...res, hub_capabilities: { ...(res?.hub_capabilities || {}), replay_guard: false } };
    };
  }

  return { rt, owner, daemon, client, hubDir, devDir, homeDir, devId, env, logFile };
}

test("PR7.1 资格校验、共享帧编解码与命令构造（含 schema/resume/model/effort 与 Win32 模式 3 shim）", () => {
  const tmp = mkTmp();
  try {
    // 1) 编解码纯函数
    assert.deepEqual(JSON.parse(encodeClaudeUserFrame("hello\n世界")), {
      type: "user",
      message: { role: "user", content: "hello\n世界" },
    });
    assert.deepEqual(JSON.parse(encodeClaudeInterruptFrame("req_1")), {
      type: "control_request",
      request_id: "req_1",
      request: { subtype: "interrupt" },
    });
    assert.deepEqual(
      parseClaudeControlResponse({ type: "control_response", response: { subtype: "success", request_id: "req_1" } }),
      { requestId: "req_1", subtype: "success", ok: true, errorMessage: "" }
    );
    assert.deepEqual(
      parseClaudeControlResponse({ type: "control_response", request_id: "top_2", response: { subtype: "error", error: "denied" } }),
      { requestId: "top_2", subtype: "error", ok: false, errorMessage: "denied" }
    );
    assert.equal(parseClaudeControlResponse({ type: "result" }), null);

    // 2) 资格校验
    const valid = makeBuiltinClaudeWorker("/usr/local/bin/claude");
    assert.equal(resolveClaudeStreamEligibility(valid, { platform: "darwin" }).supported, true);
    assert.equal(
      resolveClaudeStreamEligibility({ ...valid, warm_protocol: "claude-stream-json" }, { platform: "darwin" }).reason,
      "explicit_warm_protocol"
    );
    assert.equal(
      resolveClaudeStreamEligibility({ ...valid, transport_mode: "ndjson-stdio" }, { platform: "darwin" }).reason,
      "explicit_warm_protocol"
    );
    assert.equal(
      resolveClaudeStreamEligibility({ ...valid, output_mode: "json" }, { platform: "darwin" }).reason,
      "output_mode_conflict"
    );
    assert.equal(
      resolveClaudeStreamEligibility({
        ...valid,
        command: "/usr/local/bin/claude -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
        resume_command: "/usr/local/bin/claude --resume {session} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
        output_mode: "json",
      }, { platform: "darwin" }).supported,
      false
    );
    assert.equal(
      resolveClaudeStreamEligibility({ ...valid, type: "script", command: "/bin/echo hi" }, { platform: "darwin" }).supported,
      false
    );
    assert.equal(
      resolveClaudeStreamEligibility({
        ...valid,
        command: "/usr/local/bin/claude -p --output-format stream-json --verbose --permission-mode acceptEdits {model_args} {thinking_args} {schema_args}",
      }, { platform: "darwin" }).reason,
      "nonstandard_template"
    );

    // 3) 命令构造（绝不透传字面量 {schema_args}，保留权限标志，支持 model/effort/resume/json-schema）
    const schema = {
      type: "object",
      properties: { ans: { type: "string" } },
      required: ["ans"],
      additionalProperties: false,
    };
    const posixCmd = buildClaudeStreamCommand({
      worker: makeBuiltinClaudeWorker("/opt/my tools/claude"),
      model: "sonnet",
      thinkingLevel: "high",
      sessionId: "sess-abc",
      schemaJson: JSON.stringify(schema),
      platform: "darwin",
    });
    assert.ok(!posixCmd.includes("{schema_args}"));
    assert.ok(!posixCmd.includes("{model_args}"));
    assert.ok(!posixCmd.includes("{thinking_args}"));
    assert.match(posixCmd, /--input-format/);
    assert.match(posixCmd, /--output-format/);
    assert.match(posixCmd, /--verbose/);
    assert.match(posixCmd, /--dangerously-skip-permissions/);
    assert.match(posixCmd, /--model/);
    assert.match(posixCmd, /--effort/);
    assert.match(posixCmd, /--json-schema/);
    assert.match(posixCmd, /--resume/);

    // 4) Win32 模式 3 .cmd shim（含路径空格）走 shell: false
    const winDir = path.join(tmp, "win bin");
    fs.mkdirSync(winDir, { recursive: true });
    const entryJs = path.join(winDir, "claude-cli.mjs");
    const cmdShim = path.join(winDir, "claude.cmd");
    fs.writeFileSync(entryJs, "// fake\n", "utf8");
    fs.writeFileSync(
      cmdShim,
      [
        "@echo off",
        'SET "node=node"',
        '"%node%" "%~dp0claude-cli.mjs" %*',
        "EXIT /B %ERRORLEVEL%",
        "",
      ].join("\r\n"),
      "utf8"
    );
    const resolvedShim = resolveNodeCmdShim(cmdShim);
    assert.ok(resolvedShim, "should unwrap mode 3 .cmd shim");
    const winCmd = buildClaudeStreamCommand({
      worker: {
        key: "claude",
        platform: "claude-code",
        command: `${shellQuote(cmdShim, "win32")} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}`,
        output_mode: "jsonl",
      },
      model: "sonnet",
      thinkingLevel: "medium",
      sessionId: "s-win",
      schemaJson: JSON.stringify(schema),
      platform: "win32",
    });
    assert.ok(!winCmd.includes("{schema_args}"));
    const spec = buildSpawnSpec(winCmd, { cwd: tmp, platform: "win32" });
    assert.equal(spec.options.shell, false);
    assert.equal(spec.args[0], entryJs);
    assert.ok(spec.args.includes("--input-format"));
    assert.ok(spec.args.includes("--json-schema"));
    assert.ok(spec.args.includes("--resume"));
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.2 同进程上下文保留、旧轮隔离、单终态与诚实双语文案", async () => {
  const tmp = mkTmp();
  const dirs = [tmp];
  let rt = null;
  let daemon = null;
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "context_keep", round1DelayMs: 5000 }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const ctx = await startTempHubAndDaemon({ tmpDir: tmp, worker, logFile });
    rt = ctx.rt;
    daemon = ctx.daemon;

    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    const agentId = `${ctx.devId}--claude`;
    assert.equal(rt.store.getAgent(agentId)?.metadata?.steer_mode, "native");

    const randomTok = "Z8K3M9Q2";
    const task = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Context keep",
      input_text: `记住随机标记 TOKEN=${randomTok} 并等待输出`,
    })).tasks[0];
    const claimed = (await ctx.client.claimTask(task.id, { leaseSec: 120 })).task;
    const execPromise = daemon.executeTask(claimed);

    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round" && e.round === 1), { label: "round 1" });

    // 发送仅含转换规则的纠偏（绝不含原随机标记）
    const steerRes = rt.taskService.steerTask(task.id, {
      actor: { kind: "owner", id: "owner" },
      text: "请将上一轮标记按 REVERSE 规则倒序输出",
    });
    const sid = steerRes.steer.steer_id;
    await daemon._applyControlSignals({ pending_steers: [{ task_id: task.id, steers: [steerRes.steer] }] });

    await execPromise;

    const events = readJsonLines(logFile);
    assert.equal(events.filter((e) => e.kind === "bidi_spawn").length, 1, "must stay in single process");
    assert.equal(events.filter((e) => e.kind === "cold_spawn").length, 0, "must not fall back to cold");
    assert.equal(events.filter((e) => e.kind === "interrupt_received").length, 1);
    const r2 = events.find((e) => e.kind === "user_round" && e.round === 2);
    assert.ok(r2, "round 2 must run");
    assert.ok(!r2.content.includes(randomTok), "round 2 must not repeat original business token");

    const finalTask = rt.store.getTask(task.id);
    assert.equal(finalTask.state, "completed");
    assert.equal(finalTask.receipt?.text, `ROUND2_OK:${randomTok.split("").reverse().join("")}:REPEATED_ORIG=false`);
    assert.ok(!finalTask.receipt.text.includes("OLD_DRAFT_MUST_NOT_LEAK"));
    assert.ok(!finalTask.receipt.text.includes("SUBAGENT_BAD"));
    assert.equal(finalTask.progress?.execution_mode, "claude_stream");
    assert.equal(finalTask.progress?.actual_steer_mode, "native");

    // 校验纠偏活动为诚实的「已中断上一轮，正在按补充要求继续」文案及英文双语
    assert.ok(STEER_RESULT_VIAS.has("interrupt_continue"));
    const zhBody = formatSteerResultActivityBody("started", { via: "interrupt_continue" });
    assert.equal(zhBody, "已中断上一轮，正在按补充要求继续（不代表助手已采纳）。（方式：interrupt_continue）");
    assert.match(localizeServerText(zhBody, "en"), /Interrupted the previous round and continuing/);
    assert.match(localizeServerText(zhBody, "en"), /via: interrupt_continue/);
    setLocale("en", { persist: false, notify: false });
    assert.match(localizeWebText(zhBody), /Interrupted the previous round and continuing/);
    setLocale("zh-CN", { persist: false, notify: false });

    const acts = rt.store.listTaskActivities({ taskId: task.id });
    const srAct = acts.find((a) => a.dedupe_key === `${STEER_RESULT_DEDUPE_PREFIX}${sid}`);
    assert.ok(srAct, "steer_result activity must be recorded");
    assert.equal(srAct.body, zhBody);
  } finally {
    setLocale("zh-CN", { persist: false, notify: false });
    await daemon?.stop({ graceMs: 200 });
    await rt?.stop();
    cleanupDirs(dirs);
  }
});

test("Claude 未支持的入站请求按 ID 明确拒绝，不回显输入或开启新轮", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "inbound_control" }));
    const worker = makeBuiltinClaudeWorker(writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile })));
    const exec = startExecution({
      taskId: "inbound", mode: "claude_stream", steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker, promptText: "hi", cwd: tmp, homeDir: tmp, timeoutSec: 5, env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    const result = await exec.result;
    const frames = readJsonLines(logFile).filter(e => e.kind === "stdin_frame").map(e => e.msg);
    assert.deepEqual(frames.map(f => f.type), ["user", "control_response"]);
    assert.equal(frames[1].response.request_id, "p1");
    assert.equal(frames[1].response.subtype, "error");
    assert.doesNotMatch(JSON.stringify(frames[1]), /private-fixture/);
    assert.equal(result.code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PR7.3 真实 error_during_execution 绝不误吞（无待决中断、errors[]、显式错误文本）", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);

    // 1) 无待决中断的 error_during_execution
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "real_error_no_interrupt" }));
    const h1 = startExecution({
      taskId: "t-real-1",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    const r1 = await h1.result;
    assert.equal(r1.parsed.isError, true);
    assert.equal(r1.parsed.hasFinalResult, false);

    // 2) 待决中断窗口内但 errors[] 带真实 429 错误
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "error_during_exec_with_errors" }));
    const h2 = startExecution({
      taskId: "t-real-2",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length >= 2, { label: "r2 user" });
    const s2 = await h2.steer("update", { steerId: "s_err_arr" });
    const r2 = await h2.result;
    assert.equal(s2.delivered, false);
    assert.equal(s2.status, "too_late");
    assert.equal(r2.parsed.isError, true);
    assert.match(r2.parsed.text, /429/);

    // 3) 待决中断窗口内但 result 带显式非中断文本
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "error_during_exec_with_text" }));
    const h3 = startExecution({
      taskId: "t-real-3",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length >= 3, { label: "r3 user" });
    const s3 = await h3.steer("update", { steerId: "s_err_txt" });
    const r3 = await h3.result;
    assert.equal(s3.delivered, false);
    assert.equal(s3.status, "too_late");
    assert.equal(r3.parsed.isError, true);
    assert.match(r3.parsed.text, /Fatal database outage/);
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.4 乱序到达、request_id 不匹配、control_response.error、中断超时未停与新轮未启动", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const env = makeIsolatedEnv(tmp, binDir);

    // 1) result 先于 control_response（顶层 request_id 兼容）
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "out_of_order" }));
    const h1 = startExecution({
      taskId: "t-ooo",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({ worker, promptText: "TOKEN=AAA111", cwd: tmp, homeDir: tmp, env }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round"), { label: "ooo r1" });
    const s1 = await h1.steer("REVERSE", { steerId: "s_ooo" });
    const r1 = await h1.result;
    assert.deepEqual(s1, { delivered: true, status: "started", via: "interrupt_continue" });
    assert.equal(r1.code, 0);
    assert.equal(r1.parsed.text, "ROUND2_OK:111AAA:REPEATED_ORIG=false");

    // 2) request_id 不匹配 -> 不发新轮，报 unknown 并失败
    const countBefore2 = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "control_mismatch" }));
    const h2 = startExecution({
      taskId: "t-mismatch",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        controlResponseGraceMs: 250,
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > countBefore2, { label: "mismatch r1" });
    const s2 = await h2.steer("update", { steerId: "s_mismatch" });
    const r2 = await h2.result;
    assert.equal(s2.delivered, false);
    assert.equal(s2.status, "unknown");
    assert.equal(r2.parsed.isError, true);
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "user_round").length, countBefore2 + 1, "must not send round 2");

    // 3) control_response.subtype === "error"
    const countBefore3 = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "control_error" }));
    const h3 = startExecution({
      taskId: "t-ctrl-err",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({ worker, promptText: "hi", cwd: tmp, homeDir: tmp, env }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > countBefore3, { label: "ctrl err r1" });
    const s3 = await h3.steer("update", { steerId: "s_ctrl_err" });
    const r3 = await h3.result;
    assert.equal(s3.delivered, false);
    assert.equal(s3.status, "failed");
    assert.equal(r3.parsed.isError, true);

    // 4) control_response(success) 后旧轮 result 超时未停 -> unknown，禁盲发新轮
    const countBefore4 = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "interrupt_timeout_no_result" }));
    const h4 = startExecution({
      taskId: "t-old-hang",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        oldResultGraceMs: 250,
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > countBefore4, { label: "hang r1" });
    const s4 = await h4.steer("update", { steerId: "s_old_hang" });
    const r4 = await h4.result;
    assert.equal(s4.delivered, false);
    assert.equal(s4.status, "unknown");
    assert.equal(r4.parsed.isError, true);
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "user_round").length, countBefore4 + 1);

    // 5) result 先于 control_response 但 control_response 永远缺失 -> unknown 并失败
    const countBefore5 = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "interrupt_missing_control_resp" }));
    const h5miss = startExecution({
      taskId: "t-miss-ctrl",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        controlResponseGraceMs: 250,
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > countBefore5, { label: "missctrl r1" });
    const s5miss = await h5miss.steer("update", { steerId: "s_miss_ctrl" });
    const r5miss = await h5miss.result;
    assert.equal(s5miss.delivered, false);
    assert.equal(s5miss.status, "unknown");
    assert.equal(r5miss.parsed.isError, true);
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "user_round").length, countBefore5 + 1);

    // 6) 新 user 发出后迟迟无启动确认 -> unknown 并失败
    const countBefore6 = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "new_round_no_start" }));
    const h5 = startExecution({
      taskId: "t-no-start",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        newRoundStartGraceMs: 250,
      }),
    });
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > countBefore6, { label: "nostart r1" });
    const s5 = await h5.steer("update", { steerId: "s_no_start" });
    const r5 = await h5.result;
    assert.equal(s5.delivered, false);
    assert.equal(s5.status, "unknown");
    assert.equal(r5.parsed.isError, true);
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.5 正常完成抢先于中断：保留正常结果、返回 too_late、不发新轮", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "normal_wins_race" }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const h = startExecution({
      taskId: "t-race",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round"), { label: "race r1" });
    const s = await h.steer("late update", { steerId: "s_late" });
    const res = await h.result;
    assert.deepEqual(s, { delivered: false, status: "too_late", reason: "too_late" });
    assert.equal(res.code, 0);
    assert.equal(res.parsed.text, "NORMAL_WON_RACE");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "user_round").length, 1);
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.6 中断窗口内连续两条纠偏合并为一次新 user 帧且分别确认，窗口上限 8 与续接上限 5", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "coalesce_window", interruptDelayMs: 220 }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const h = startExecution({
      taskId: "t-coalesce",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "TOKEN=ORIG9999",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round"), { label: "coalesce r1" });
    const p1 = h.steer("第一条补充 REVERSE", { steerId: "s1" });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "interrupt_received"), { label: "interrupt received" });
    const p2 = h.steer("第二条补充：简洁一点", { steerId: "s2" });
    const [r1, r2] = await Promise.all([p1, p2]);
    const finalRes = await h.result;
    assert.deepEqual(r1, { delivered: true, status: "started", via: "interrupt_continue" });
    assert.deepEqual(r2, { delivered: true, status: "started", via: "interrupt_continue" });
    assert.equal(finalRes.code, 0);
    const rounds = readJsonLines(logFile).filter((e) => e.kind === "user_round");
    assert.equal(rounds.length, 2, "s1 and s2 must coalesce into a single new user frame");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "interrupt_received").length, 1);
    assert.match(rounds[1].content, /补充要求 1/);
    assert.match(rounds[1].content, /补充要求 2/);
    assert.match(rounds[1].content, /第一条补充 REVERSE/);
    assert.match(rounds[1].content, /第二条补充：简洁一点/);
    assert.ok(!rounds[1].content.includes("ORIG9999"), "must not repeat original business token");

    // 窗口上限 8 条验证 + 第 9 条返回 limit_reached
    const logLimit = path.join(tmp, "calls-limit.jsonl");
    const claudeBinLimit = writeFakeClaudeBin(path.join(tmp, "bin-limit"), makeScriptedClaudeSource({ logFile: logLimit, behaviorFile }));
    const hLimit = startExecution({
      taskId: "t-limit",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker: makeBuiltinClaudeWorker(claudeBinLimit),
        promptText: "TOKEN=LIM123",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, path.join(tmp, "bin-limit")),
      }),
    });
    await waitFor(() => readJsonLines(logLimit).some((e) => e.kind === "user_round"), { label: "limit r1" });
    const winPromises = [];
    for (let i = 1; i <= 8; i++) {
      winPromises.push(hLimit.steer(`补充 ${i}`, { steerId: `sw_${i}` }));
    }
    const ninth = await hLimit.steer("补充 9", { steerId: "sw_9" });
    assert.deepEqual(ninth, { delivered: false, status: "failed", reason: "limit_reached" });
    const winResults = await Promise.all(winPromises);
    assert.ok(winResults.every((r) => r.delivered && r.status === "started" && r.via === "interrupt_continue"));
    await hLimit.result;

    // 续接上限 5 次验证（第 6 次返回 limit_reached）
    const log5 = path.join(tmp, "calls-5.jsonl");
    const beh5 = path.join(tmp, "beh-5.json");
    fs.writeFileSync(beh5, JSON.stringify({ mode: "hang_until_interrupt" }));
    const claudeBin5 = writeFakeClaudeBin(path.join(tmp, "bin-5"), makeScriptedClaudeSource({ logFile: log5, behaviorFile: beh5 }));
    const h5 = startExecution({
      taskId: "t-limit-5",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker: makeBuiltinClaudeWorker(claudeBin5),
        promptText: "start",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, path.join(tmp, "bin-5")),
      }),
    });
    await waitFor(() => readJsonLines(log5).some((e) => e.kind === "user_round"), { label: "limit5 r1" });
    for (let i = 1; i <= 5; i++) {
      const sr = await h5.steer(`round-steer-${i}`, { steerId: `sc_${i}` });
      assert.deepEqual(sr, { delivered: true, status: "started", via: "interrupt_continue" });
    }
    const sixth = await h5.steer("round-steer-6", { steerId: "sc_6" });
    assert.deepEqual(sixth, { delivered: false, status: "failed", reason: "limit_reached" });
    await h5.interrupt("canceled");
    await h5.result;
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.7 取消抢占（早到取消 0 启动、窗口内取消不发新轮、忽略 SIGTERM 强杀含孙进程后才释放工作区锁）", async () => {
  const tmp = mkTmp();
  let rt = null;
  let daemon = null;
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "cancel_window_no_new_user", interruptDelayMs: 200 }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const env = makeIsolatedEnv(tmp, binDir);

    // 1) 早到取消：0 次启动
    const aborted = new AbortController();
    aborted.abort(new Error("early_cancel"));
    const hEarly = startExecution({
      taskId: "t-early",
      mode: "claude_stream",
      steerMode: "native",
      signal: aborted.signal,
      adapter: createClaudeStreamAdapter({ worker, promptText: "hi", cwd: tmp, homeDir: tmp, env }),
    });
    await hEarly.result;
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "bidi_spawn").length, 0);

    // 2) 中断窗口内取消：不发新 user 帧，待决纠偏结算 too_late(interrupted)
    const hWin = startExecution({
      taskId: "t-cancel-win",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({ worker, promptText: "hi", cwd: tmp, homeDir: tmp, env }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round"), { label: "cancel win r1" });
    const pSteer = hWin.steer("should cancel", { steerId: "s_cancel" });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "interrupt_received"), { label: "cancel win int" });
    await hWin.interrupt("canceled");
    const sCancel = await pSteer;
    await hWin.result;
    assert.deepEqual(sCancel, { delivered: false, status: "too_late", reason: "interrupted" });
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "user_round").length, 1, "must not send round 2 after cancel");

    // 3) 忽略 SIGTERM 且带 stdio:ignore 孙进程：确认退出后才释放工作区锁
    if (process.platform !== "win32") {
      const wsRoot = path.join(tmp, "docs");
      const wsProj = path.join(wsRoot, "projA");
      fs.mkdirSync(wsProj, { recursive: true });
      const logIgnore = path.join(tmp, "calls-ignore.jsonl");
      const behIgnore = path.join(tmp, "beh-ignore.json");
      fs.writeFileSync(behIgnore, JSON.stringify({ mode: "ignore_signals" }));
      const claudeIgnore = writeFakeClaudeBin(path.join(tmp, "bin-ignore"), makeScriptedClaudeSource({ logFile: logIgnore, behaviorFile: behIgnore }));
      const ctx = await startTempHubAndDaemon({
        tmpDir: path.join(tmp, "sub-ignore"),
        worker: makeBuiltinClaudeWorker(claudeIgnore, { workspace_root: wsRoot }),
        logFile: logIgnore,
      });
      rt = ctx.rt;
      daemon = ctx.daemon;
      await daemon.syncNow();
      await daemon.refreshCapabilities({ reason: "startup", forceSync: true });
      const agentId = `${ctx.devId}--claude`;
      const task = (await ctx.owner.dispatchTask({
        to: agentId,
        title: "Ignore SIGTERM",
        input_text: "run hanging tool",
        workspace: "projA",
      })).tasks[0];
      const claimed = (await ctx.client.claimTask(task.id, { leaseSec: 120 })).task;
      const execPromise = daemon.executeTask(claimed);

      await waitFor(() => readJsonLines(logIgnore).some((e) => e.kind === "grandchild_spawned"), { label: "grandchild spawned" });
      const gcEvent = readJsonLines(logIgnore).find((e) => e.kind === "grandchild_spawned");
      const mainPid = gcEvent.pid;
      const gcPid = gcEvent.grandchildPid;
      assert.ok(isPidAlive(mainPid));
      assert.ok(isPidAlive(gcPid));

      await daemon._applyControlSignals({ canceled_task_ids: [task.id] });
      await execPromise;
      // 确认执行结束后主进程与孙进程均已退出，且工作区锁已释放
      await waitFor(() => !isPidAlive(mainPid) && !isPidAlive(gcPid), { label: "process tree reaped" });
      const releaseCheck = await daemon.workspaceLocks.acquire(wsProj, { mode: "write" });
      releaseCheck();
    }
  } finally {
    await daemon?.stop({ graceMs: 200 });
    await rt?.stop();
    cleanupDirs([tmp]);
  }
});

test("PR7.8 任务总超时预算跨纠偏保持不变", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "budget_invariant" }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const h = startExecution({
      taskId: "t-budget",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "start",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
        timeoutSec: 1.5,
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "user_round" && e.round === 1), { label: "budget r1" });
    const r1At = Date.now();
    await new Promise((r) => setTimeout(r, 350));
    const s = await h.steer("keep going", { steerId: "s_budget" });
    assert.equal(s.delivered, true);
    const res = await h.result;
    const elapsed = Date.now() - r1At;
    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 3500, `deadline must not reset across steer, elapsed=${elapsed}ms`);
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.9 receipt_schema（structured_output 优先）、worktree、--resume、PR4 换轮隔离、PR5 首帧后禁冷回退与 spawn ENOENT 回退", async () => {
  const tmp = mkTmp();
  let rt = null;
  let daemon = null;
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const schema = {
      type: "object",
      properties: { status: { type: "string" }, count: { type: "integer" } },
      required: ["status", "count"],
      additionalProperties: false,
    };
    const wsRoot = path.join(tmp, "ws");
    const repoDir = path.join(wsRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hi\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin, {
      workspace_root: wsRoot,
      save_transcript_excerpts: true,
    });
    const ctx = await startTempHubAndDaemon({ tmpDir: tmp, worker, logFile });
    rt = ctx.rt;
    daemon = ctx.daemon;
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    const agentId = `${ctx.devId}--claude`;

    // 1) receipt_schema structured_output + worktree
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", schemaOutput: { status: "ok", count: 7 } }));
    const tSchema = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Schema",
      input_text: "return schema",
      workspace: "repo",
      receipt_schema: schema,
      isolation: "worktree",
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(tSchema.id, { leaseSec: 120 })).task);
    const doneSchema = rt.store.getTask(tSchema.id);
    assert.equal(doneSchema.state, "completed");
    assert.deepEqual(doneSchema.receipt?.data, { status: "ok", count: 7 });
    const schemaSpawn = readJsonLines(logFile).find((e) => e.kind === "bidi_spawn");
    assert.ok(schemaSpawn.args.includes("--json-schema"));
    assert.notEqual(path.resolve(schemaSpawn.cwd), fs.realpathSync(repoDir), "worktree must use isolated cwd");
    assert.equal(fs.existsSync(schemaSpawn.cwd), false, "temporary worktree must be cleaned up after completion");

    // 1b) 不兼容 schema（含可选字段）不注入 --json-schema，回退提示词 + 终审校验
    const optionalSchema = {
      type: "object",
      properties: { status: { type: "string" }, note: { type: "string" } },
      required: ["status"],
      additionalProperties: false,
    };
    const bidiBeforeOpt = readJsonLines(logFile).filter((e) => e.kind === "bidi_spawn").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", resultText: JSON.stringify({ status: "ok" }) }));
    const tOpt = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Optional schema",
      input_text: "return optional schema",
      receipt_schema: optionalSchema,
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(tOpt.id, { leaseSec: 120 })).task);
    assert.equal(rt.store.getTask(tOpt.id).state, "completed");
    assert.deepEqual(rt.store.getTask(tOpt.id).receipt?.data, { status: "ok" });
    const optSpawn = readJsonLines(logFile).filter((e) => e.kind === "bidi_spawn")[bidiBeforeOpt];
    assert.ok(!optSpawn.args.includes("--json-schema"), "incompatible schema must not be passed to --json-schema");

    // 2) --resume 续聊
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", sessionId: "sess-keep-1", echoResume: true }));
    const t1 = (await ctx.owner.dispatchTask({
      to: agentId,
      context_id: "ctx-resume-pr7",
      title: "Resume 1",
      input_text: "first turn",
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(t1.id, { leaseSec: 120 })).task);
    const t2 = (await ctx.owner.dispatchTask({
      to: agentId,
      context_id: "ctx-resume-pr7",
      title: "Resume 2",
      input_text: "second turn",
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(t2.id, { leaseSec: 120 })).task);
    assert.equal(rt.store.getTask(t2.id).receipt?.text, "RESUME=sess-keep-1:FINAL_OK");
    const lastSpawn = readJsonLines(logFile).filter((e) => e.kind === "bidi_spawn").at(-1);
    assert.ok(lastSpawn.args.includes("--resume"));
    assert.equal(lastSpawn.args[lastSpawn.args.indexOf("--resume") + 1], "sess-keep-1");

    // 3) PR4 换轮隔离（旧轮 todo_total=3 清零后新轮里程碑 fresh round2 task 正常落库，且 counts.todo_total 重置为 1）
    const rCountBeforeIso = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "transcript_isolation", round1DelayMs: 5000 }));
    const tIso = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Transcript isolation",
      input_text: "TOKEN=TRISO123 run todos",
    })).tasks[0];
    const claimedIso = (await ctx.client.claimTask(tIso.id, { leaseSec: 120 })).task;
    const isoPromise = daemon.executeTask(claimedIso);
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > rCountBeforeIso, { label: "iso r1" });
    const stIso = rt.taskService.steerTask(tIso.id, { actor: { kind: "owner", id: "owner" }, text: "REVERSE" });
    await daemon._applyControlSignals({ pending_steers: [{ task_id: tIso.id, steers: [stIso.steer] }] });
    await isoPromise;
    await daemon.flushTranscriptUploads();
    const isoActs = rt.store.listTaskActivities({ taskId: tIso.id }).filter((a) => String(a.dedupe_key || "").startsWith("sys:runtime_transcript:"));
    assert.ok(isoActs.length <= RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS + 1, "must stay within bounded milestone cap");
    assert.ok(isoActs.some((a) => a.body.includes("fresh round2 task")), "round 2 milestone must be recorded cleanly after reset");
    const isoProgressCounts = rt.store.getTask(tIso.id).progress?.counts;
    if (isoProgressCounts) {
      assert.equal(isoProgressCounts.todo_total, 1, "round 2 counts must reset cleanly");
    }

    // 3a) P2-2: 跨两轮累计超 10 条里程碑（Round 1 产 6 条 + Round 2 产 8 条）验证节流封顶与换轮计数重置
    const rCountBeforeThrottle = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "transcript_throttle", round1DelayMs: 5000 }));
    const tThrottle = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Transcript throttle",
      input_text: "TOKEN=THROT123 run 6+8 todos",
    })).tasks[0];
    const throttlePromise = daemon.executeTask((await ctx.client.claimTask(tThrottle.id, { leaseSec: 120 })).task);
    await waitFor(
      () => rt.store.listTaskActivities({ taskId: tThrottle.id }).filter((a) => String(a.dedupe_key || "").startsWith("sys:runtime_transcript:")).length >= 6,
      { label: "throttle r1 milestones uploaded" }
    );
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > rCountBeforeThrottle, { label: "throttle r1" });
    const stThrottle = rt.taskService.steerTask(tThrottle.id, { actor: { kind: "owner", id: "owner" }, text: "switch to 2-item round2" });
    await daemon._applyControlSignals({ pending_steers: [{ task_id: tThrottle.id, steers: [stThrottle.steer] }] });
    await throttlePromise;
    await daemon.flushTranscriptUploads();
    const throttleActs = rt.store.listTaskActivities({ taskId: tThrottle.id }).filter((a) => String(a.dedupe_key || "").startsWith("sys:runtime_transcript:"));
    assert.ok(throttleActs.length <= RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS + 1, `cross-round milestones must stay capped, got ${throttleActs.length}`);
    assert.equal(rt.store.getTask(tThrottle.id).progress?.counts?.todo_total, 2, "round 2 todo_total must reset from 6 to 2");

    // 3b) PR4 热关 save_transcript_excerpts 后立即停采且换轮后仍保持关闭
    saveWorkersJson(ctx.devDir, [{ ...worker, save_transcript_excerpts: false }]);
    daemon._workersMtime = -1;
    daemon._loadWorkersIfChanged();
    await daemon.syncNow();
    const rCountBeforeOff = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
    const tOff = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Transcript off",
      input_text: "TOKEN=TROFF123 run todos",
    })).tasks[0];
    const offPromise = daemon.executeTask((await ctx.client.claimTask(tOff.id, { leaseSec: 120 })).task);
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > rCountBeforeOff, { label: "off r1" });
    const stOff = rt.taskService.steerTask(tOff.id, { actor: { kind: "owner", id: "owner" }, text: "REVERSE" });
    await daemon._applyControlSignals({ pending_steers: [{ task_id: tOff.id, steers: [stOff.steer] }] });
    await offPromise;
    await daemon.flushTranscriptUploads();
    assert.equal(
      rt.store.listTaskActivities({ taskId: tOff.id }).filter((a) => String(a.dedupe_key || "").startsWith("sys:runtime_transcript:")).length,
      0,
      "no transcript excerpts must be stored when disabled"
    );
    saveWorkersJson(ctx.devDir, [worker]);
    daemon._workersMtime = -1;
    daemon._loadWorkersIfChanged();
    await daemon.syncNow();

    // 4) PR5 首帧后崩溃禁冷回退 + reclaimStale 落 failed
    const coldBefore = readJsonLines(logFile).filter((e) => e.kind === "cold_spawn").length;
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "crash_after_first_user" }));
    const tCrash = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Crash",
      input_text: "crash after first frame",
      max_retries: 3,
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(tCrash.id, { leaseSec: 120 })).task);
    assert.equal(rt.store.getTask(tCrash.id).state, "failed", "must not auto-retry after replay_guard armed");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "cold_spawn").length, coldBefore, "must not fall back to cold after first frame");

    const tReclaim = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Stale armed",
      input_text: "stale armed task",
      max_retries: 3,
    })).tasks[0];
    const recClaim = (await ctx.client.claimTask(tReclaim.id, { leaseSec: 120 })).task;
    await ctx.client.heartbeat(tReclaim.id, {
      claimToken: recClaim.claim_token,
      leaseSec: 120,
      replayGuardArm: true,
    });
    rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 5000, tReclaim.id);
    rt.taskService.reclaimStale(Date.now());
    assert.equal(rt.store.getTask(tReclaim.id).state, "failed", "reclaimStale must mark armed task failed, not submitted");

    // 5) spawn ENOENT（writeAttempted === false）回退冷执行，排队纠偏结算 fallback_to_cold
    const hEnoent = startExecution({
      taskId: "t-enoent",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker: makeBuiltinClaudeWorker(path.join(tmp, "missing-dir", "claude")),
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env: makeIsolatedEnv(tmp, binDir),
        coldSteerMode: "none",
      }),
    });
    const pQueued = hEnoent.steer("queued before spawn fail", { steerId: "s_enoent" });
    await assert.rejects(() => hEnoent.result);
    assert.equal(hEnoent.getActualMode(), "cold_cli");
    assert.deepEqual(await pQueued, { delivered: false, status: "failed", reason: "fallback_to_cold" });
  } finally {
    await daemon?.stop({ graceMs: 200 });
    await rt?.stop();
    cleanupDirs([tmp]);
  }
});

test("首单共享启动版本探测，就地升级后按需重探，发送前降级立即同步实际路由", async () => {
  const tmp = mkTmp();
  const logFile = path.join(tmp, "calls.jsonl");
  const bin = writeFakeClaudeBin(path.join(tmp, "bin"), makeScriptedClaudeSource({ logFile }));
  const ctx = await startTempHubAndDaemon({ tmpDir: tmp, worker: makeBuiltinClaudeWorker(bin), logFile });
  const { daemon, client, owner, rt, devId } = ctx;
  const dispatch = async () => {
    const task = (await owner.dispatchTask({ to: devId + "--claude", input_text: "test" })).tasks[0];
    return (await client.claimTask(task.id, { leaseSec: 120 })).task;
  };
  try {
    daemon.heartbeatIntervalMs = 60_000;
    await daemon.syncNow();
    const first = await dispatch();
    const probe = daemon.probeCliVersionFn;
    const gate = Promise.withResolvers();
    daemon.probeCliVersionFn = async (...args) => {
      await gate.promise;
      return probe(...args);
    };
    const refresh = daemon.refreshCapabilities({ reason: "startup" });
    const firstExec = daemon.executeTask(first);
    gate.resolve();
    await Promise.all([refresh, firstExec]);
    assert.equal(rt.store.getTask(first.id).progress.execution_mode, "claude_stream");
    const probes = () => readJsonLines(logFile).filter(e => e.kind === "version").length;
    assert.equal(probes(), 1);
    fs.appendFileSync(bin, process.platform === "win32" ? "\r\n" : "\n");
    await daemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probes(), 1);
    const second = await dispatch();
    await daemon.executeTask(second);
    assert.equal(probes(), 2);
    assert.equal(rt.store.getTask(second.id).progress.execution_mode, "claude_stream");

    daemon.claudeStreamTransportFactory = opts => ({
      mode: "claude_stream", steerMode: "native",
      async start(ctrl) {
        await opts.confirmReplayGuard();
        ctrl.transitionModeBeforeSend("cold_cli", "restart", "fallback_to_cold");
        throw Object.assign(new Error("spawn failed"), { preSendFallback: true });
      },
      interrupt() {},
    });
    const third = await dispatch();
    await daemon.executeTask(third);
    const done = rt.store.getTask(third.id);
    assert.equal(done.receipt?.text, "COLD_OK");
    assert.equal(done.progress.execution_mode, "cold_cli");
    assert.equal(done.progress.actual_steer_mode, "restart");
    assert.equal(readJsonLines(logFile).filter(e => e.kind === "cold_spawn").length, 1);
  } finally {
    await daemon.stop({ graceMs: 200 });
    await rt.stop();
    cleanupDirs([tmp]);
  }
});

test("PR7.10 AH_NATIVE_CLAUDE 热开关独立于 Codex、0->1 补探升格、mock runner 不误调真实 CLI、旧 Hub/低版本降级与双任务并发隔离", async () => {
  const tmp = mkTmp();
  let rt = null;
  let daemon = null;
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", finishDelayMs: 60, emitMultiByte: true }));
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const ctx = await startTempHubAndDaemon({
      tmpDir: tmp,
      worker,
      logFile,
      appEnv: { AH_NATIVE_CLAUDE: "0", AH_NATIVE_CODEX: "1" },
      envExtra: { CLAUDE_CONFIG_DIR: "fixture-dir", AH_TEST_PRIVATE: "fixture" },
    });
    rt = ctx.rt;
    daemon = ctx.daemon;
    const agentId = `${ctx.devId}--claude`;

    // 1) AH_NATIVE_CLAUDE=0 时降级 restart，且 AH_NATIVE_CODEX 仍保持 true
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    assert.equal(daemon.nativeClaudeEnabled, false);
    assert.equal(daemon.nativeCodexEnabled, true);
    assert.equal(rt.store.getAgent(agentId)?.metadata?.steer_mode, "restart");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "version").length, 0, "must not probe version when disabled");

    // 2) 热开 0 -> 1 自动补探 Claude 版本并升格 native
    patchNodeAppEnv(ctx.devDir, { AH_NATIVE_CLAUDE: "1" }, { source: "local", processEnv: {} });
    await daemon._flushLocalConfigChanges();
    await waitFor(() => rt.store.getAgent(agentId)?.metadata?.steer_mode === "native", { label: "upgrade to native" });
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "version").length, 1);

    // 3) device-sync.mjs 受本机 AH_NATIVE_CLAUDE 独立控制
    const synced = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      configDir: ctx.devDir,
      incomingWorkers: [{ key: "claude", metadata: { steer_mode: "native" } }],
      env: {},
    });
    assert.equal(synced[0].metadata.steer_mode, "native");
    patchNodeAppEnv(ctx.devDir, { AH_NATIVE_CLAUDE: "0" }, { source: "local", processEnv: {} });
    const syncedOff = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      configDir: ctx.devDir,
      incomingWorkers: [{ key: "claude", metadata: { steer_mode: "native" } }],
      env: {},
    });
    assert.equal(syncedOff[0].metadata.steer_mode, "restart");
    patchNodeAppEnv(ctx.devDir, { AH_NATIVE_CLAUDE: "1" }, { source: "local", processEnv: {} });

    // 4) 双任务并发隔离（含 CRLF 与多字节拆分）
    await daemon.syncNow();
    const ta = (await ctx.owner.dispatchTask({ to: agentId, title: "A", input_text: "task A" })).tasks[0];
    const tb = (await ctx.owner.dispatchTask({ to: agentId, title: "B", input_text: "task B" })).tasks[0];
    await Promise.all([
      daemon.executeTask((await ctx.client.claimTask(ta.id, { leaseSec: 120 })).task),
      daemon.executeTask((await ctx.client.claimTask(tb.id, { leaseSec: 120 })).task),
    ]);
    assert.equal(rt.store.getTask(ta.id).receipt?.text, "你好世界🚀");
    assert.equal(rt.store.getTask(tb.id).receipt?.text, "你好世界🚀");
    assert.equal(readJsonLines(logFile).filter(e => e.kind === "bidi_spawn" && e.localEnv).length, 2);

    // 5) mock runner 且未注入 probeCliVersionFn 绝不调用真实 CLI --version
    const logMock = path.join(tmp, "calls-mock.jsonl");
    const mockDir = path.join(tmp, "mock-dev");
    fs.mkdirSync(mockDir, { recursive: true });
    const claudeMock = writeFakeClaudeBin(path.join(tmp, "bin-mock"), makeScriptedClaudeSource({ logFile: logMock }));
    saveWorkersJson(mockDir, [makeBuiltinClaudeWorker(claudeMock)]);
    const mockDaemon = new DeviceDaemon({
      configDir: mockDir,
      deviceId: "mock-dev",
      client: {
        syncDevice: async () => ({ ok: true, hub_capabilities: { replay_guard: true } }),
      },
      runner: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: ctx.homeDir,
      env: ctx.env,
      logger: silentLogger,
    });
    await mockDaemon.syncNow();
    await mockDaemon.refreshCapabilities({ reason: "startup", forceSync: true });
    assert.equal(readJsonLines(logMock).length, 0, "mock runner must never invoke real CLI");

    // 6) 旧 Hub（replay_guard=false）与低版本均降级 restart
    const oldHubCtx = await startTempHubAndDaemon({
      tmpDir: path.join(tmp, "old-hub"),
      worker,
      logFile,
      replayGuard: false,
    });
    try {
      await oldHubCtx.daemon.syncNow();
      await oldHubCtx.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
      assert.equal(oldHubCtx.rt.store.getAgent(`${oldHubCtx.devId}--claude`)?.metadata?.steer_mode, "restart");
    } finally {
      await oldHubCtx.daemon.stop({ graceMs: 200 });
      await oldHubCtx.rt.stop();
    }

    const logOldVer = path.join(tmp, "calls-oldver.jsonl");
    const claudeOld = writeFakeClaudeBin(
      path.join(tmp, "bin-oldver"),
      makeScriptedClaudeSource({ logFile: logOldVer, version: "2.1.300 (Claude Code)" })
    );
    const oldVerCtx = await startTempHubAndDaemon({
      tmpDir: path.join(tmp, "old-ver"),
      worker: makeBuiltinClaudeWorker(claudeOld),
      logFile: logOldVer,
    });
    try {
      await oldVerCtx.daemon.syncNow();
      await oldVerCtx.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
      assert.equal(oldVerCtx.rt.store.getAgent(`${oldVerCtx.devId}--claude`)?.metadata?.steer_mode, "restart");
    } finally {
      await oldVerCtx.daemon.stop({ graceMs: 200 });
      await oldVerCtx.rt.stop();
    }
  } finally {
    await daemon?.stop({ graceMs: 200 });
    await rt?.stop();
    cleanupDirs([tmp]);
  }
});

test("PR7.11 [P0-REAL + P1-3] 真机 Claude Code 2.1.358 ede_diagnostic 中断帧兼容与严格 fail-closed", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const env = makeIsolatedEnv(tmp, binDir);

    const runCase = async (label, behavior, { expectSteer, expectError }) => {
      const beforeRounds = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
      fs.writeFileSync(behaviorFile, JSON.stringify(behavior));
      const h = startExecution({
        taskId: `t-p0-${label}`,
        mode: "claude_stream",
        steerMode: "native",
        adapter: createClaudeStreamAdapter({
          worker,
          promptText: "run",
          cwd: tmp,
          homeDir: tmp,
          env,
          controlResponseGraceMs: 400,
          oldResultGraceMs: 400,
        }),
      });
      await waitFor(
        () => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > beforeRounds,
        { label: `${label} r1` }
      );
      const steerRes = await h.steer("continue with round 2", { steerId: `s_${label}` });
      const res = await h.result;
      assert.equal(steerRes.status, expectSteer, `${label}: steer status`);
      assert.equal(res.parsed.isError, expectError, `${label}: isError`);
      if (expectSteer !== "started") {
        assert.equal(
          readJsonLines(logFile).filter((e) => e.kind === "user_round").length,
          beforeRounds + 1,
          `${label}: must not send round 2`
        );
      }
      return res;
    };

    // 1) 真机中断工具调用（含 tool_result(is_error:true) + [Request interrupted by user for tool use] + ede_diagnostic result_type=user stop_reason=tool_use）
    const rTool = await runCase(
      "real_tool",
      {
        mode: "custom_round_flow",
        round1Frames: [
          {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu_bash_1", is_error: true, content: "interrupted" }],
            },
          },
        ],
        interruptUserFrame: {
          type: "user",
          message: { role: "user", content: "[Request interrupted by user for tool use]" },
        },
        interruptResultFrame: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
          stop_reason: "tool_use",
          result: "[Request interrupted by user for tool use]",
        },
        round2ResultText: "REAL_TOOL_R2_OK",
      },
      { expectSteer: "started", expectError: false }
    );
    assert.equal(rTool.parsed.text, "REAL_TOOL_R2_OK");

    // 2) 真机中断 thinking（stop_reason=null）
    const rThink = await runCase(
      "real_think",
      {
        mode: "custom_round_flow",
        interruptUserFrame: {
          type: "user",
          message: { role: "user", content: "[Request interrupted by user]" },
        },
        interruptResultFrame: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
          stop_reason: null,
        },
        round2ResultText: "REAL_THINK_R2_OK",
      },
      { expectSteer: "started", expectError: false }
    );
    assert.equal(rThink.parsed.text, "REAL_THINK_R2_OK");

    // 3) 无待决 steer 中断时，即便仅有 ede_diagnostic result_type=user 仍必须按失败收尾
    fs.writeFileSync(
      behaviorFile,
      JSON.stringify({
        mode: "real_error_no_interrupt",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
      })
    );
    const hNoInt = startExecution({
      taskId: "t-p0-no-int",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({ worker, promptText: "hi", cwd: tmp, homeDir: tmp, env }),
    });
    const rNoInt = await hNoInt.result;
    assert.equal(rNoInt.parsed.isError, true);
    assert.equal(rNoInt.parsed.hasFinalResult, false);

    // 4) 以下全部必须在中断窗口内 fail-closed，绝不误吞
    const rejectCases = [
      [
        "mixed_ede_and_429",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [
            "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
            "API Error: 429",
          ],
        },
      ],
      [
        "ede_assistant",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["[ede_diagnostic] result_type=assistant last_content_type=text stop_reason=end_turn"],
        },
      ],
      [
        "ede_newline_inject_429",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use\nAPI Error: 429"],
        },
      ],
      [
        "ede_inline_suffix_429",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["[ede_diagnostic] result_type=user API Error: 429 rate limited"],
        },
      ],
      [
        "errors_object_item",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [{ message: "boom" }],
        },
      ],
      [
        "errors_non_array",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: "fatal",
        },
      ],
      [
        "error_code_present",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          error_code: "rate_limit",
        },
      ],
      [
        "api_error_status_present",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          api_error_status: 503,
        },
      ],
      [
        "result_structured_error_array",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: [{ type: "error", detail: "database crash" }],
        },
      ],
      [
        "result_obj_hidden_error",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: { text: "[Request interrupted by user]", error: "hidden" },
        },
      ],
      [
        "result_blank_text_array",
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: [{ type: "text", text: "   " }],
        },
      ],
    ];
    for (const [label, frame] of rejectCases) {
      await runCase(
        label,
        { mode: "custom_round_flow", interruptResultFrame: frame },
        { expectSteer: "too_late", expectError: true }
      );
    }
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.12 [P1-1 + P1-2] 中断前错误帧绝不误吞 & 新轮确认窗口白名单与混协议/错误拦截", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const env = makeIsolatedEnv(tmp, binDir);

    const runCustom = async (label, behavior, opts = {}) => {
      const beforeRounds = readJsonLines(logFile).filter((e) => e.kind === "user_round").length;
      const taints = [];
      fs.writeFileSync(behaviorFile, JSON.stringify(behavior));
      const h = startExecution({
        taskId: `t-p12-${label}`,
        mode: "claude_stream",
        steerMode: "native",
        adapter: createClaudeStreamAdapter({
          worker,
          promptText: "start",
          cwd: tmp,
          homeDir: tmp,
          env,
          newRoundStartGraceMs: 250,
          onStreamTaint: (reason) => taints.push(reason),
          ...opts,
        }),
      });
      await waitFor(
        () => readJsonLines(logFile).filter((e) => e.kind === "user_round").length > beforeRounds,
        { label: `${label} r1` }
      );
      const steerRes = await h.steer("next round", { steerId: `s_${label}` });
      const res = await h.result;
      return { steerRes, res, taints };
    };

    // P1-1a: assistant.error = "rate_limit" 后接空 error_during_execution
    const a1 = await runCustom("assistant_error", {
      mode: "custom_round_flow",
      round1Frames: [
        { type: "assistant", error: "rate_limit", message: { role: "assistant", content: [] } },
      ],
      interruptResultFrame: { type: "result", subtype: "error_during_execution", is_error: true },
    });
    assert.equal(a1.steerRes.status, "too_late");
    assert.equal(a1.res.parsed.isError, true);

    // P1-1b: 顶层 { type: "error", message: "API Error: 503" } 后接空 error_during_execution
    const a2 = await runCustom("top_error", {
      mode: "custom_round_flow",
      round1Frames: [{ type: "error", message: "API Error: 503" }],
      interruptResultFrame: { type: "result", subtype: "error_during_execution", is_error: true },
    });
    assert.equal(a2.steerRes.status, "too_late");
    assert.equal(a2.res.parsed.isError, true);

    // P1-2a: 新轮等待确认期间 system.task_progress 不得误判启动确认
    const a3 = await runCustom("task_progress_no_confirm", {
      mode: "custom_round_flow",
      interruptResultFrame: { type: "result", subtype: "error_during_execution", is_error: true },
      round2PreFrames: [{ type: "system", subtype: "task_progress", progress: 50 }],
      round2SuppressStart: true,
    });
    assert.deepEqual(a3.steerRes, { delivered: false, status: "unknown", reason: "steer_unconfirmed" });
    assert.equal(a3.res.parsed.isError, true);

    // P1-2b: 新轮等待确认期间混协议 { type: "turn.completed" } 不得静默丢弃
    const a4 = await runCustom("mixed_while_confirm", {
      mode: "custom_round_flow",
      interruptResultFrame: { type: "result", subtype: "error_during_execution", is_error: true },
      round2PreFrames: [{ type: "turn.completed", usage: {} }],
      round2SuppressStart: true,
    });
    assert.deepEqual(a4.steerRes, { delivered: false, status: "unknown", reason: "steer_unconfirmed" });
    assert.equal(a4.res.parsed.isError, true);
    assert.equal(a4.res.parsed.mixedProtocol, true);
    assert.ok(a4.taints.includes("mixed_protocol"));

    // P1-2c: 新轮等待确认期间 { type: "error" } 不得静默丢弃
    const a5 = await runCustom("error_while_confirm", {
      mode: "custom_round_flow",
      interruptResultFrame: { type: "result", subtype: "error_during_execution", is_error: true },
      round2PreFrames: [{ type: "error", message: "API Error: 429 rate limited" }],
      round2SuppressStart: true,
    });
    assert.deepEqual(a5.steerRes, { delivered: false, status: "unknown", reason: "steer_unconfirmed" });
    assert.equal(a5.res.parsed.isError, true);
    assert.match(a5.res.parsed.text, /429/);
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.13 [P1-4 + P2-1] 干净终帧后清理强杀不翻判失败、自行非零退出仍失败、cmd 校验失败不调用 confirmReplayGuard", async () => {
  const tmp = mkTmp();
  try {
    const binDir = path.join(tmp, "bin");
    const logFile = path.join(tmp, "calls.jsonl");
    const behaviorFile = path.join(tmp, "behavior.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const worker = makeBuiltinClaudeWorker(claudeBin);
    const env = makeIsolatedEnv(tmp, binDir);

    // P1-4a: 干净 result(success) 后挂住超 exitGraceMs 被主动 SIGTERM 清理 -> code: 0, isError: false, hasFinalResult: true
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "hang_after_clean_success", resultText: "HANG_CLEAN_OK" }));
    const hHang = startExecution({
      taskId: "t-p14-hang",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        exitGraceMs: 120,
      }),
    });
    const rHang = await hHang.result;
    assert.equal(rHang.code, 0);
    assert.equal(rHang.signal, null);
    assert.equal(rHang.parsed.isError, false);
    assert.equal(rHang.parsed.hasFinalResult, true);
    assert.equal(rHang.parsed.text, "HANG_CLEAN_OK");

    // P1-4b: 干净 result(success) 后在 exitGraceMs 前自行退出 code=3 -> 仍失败
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "self_exit_nonzero_after_clean_success", exitCode: 3 }));
    const hExit3 = startExecution({
      taskId: "t-p14-exit3",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        exitGraceMs: 2000,
      }),
    });
    const rExit3 = await hExit3.result;
    assert.equal(rExit3.code, 3);
    assert.equal(rExit3.parsed.isError, true);
    assert.equal(rExit3.parsed.hasFinalResult, false);

    if (process.platform !== "win32") {
      // P1-4c (P1-B): 干净 result(success) 后在收到清理 SIGTERM 时自行 process.exit(3) -> exitCode=3, exitSignal=null，不得翻判为 0
      fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "self_exit_on_sigterm_after_clean_success", exitCode: 3 }));
      const hTermExit3 = startExecution({
        taskId: "t-p1b-term-exit3",
        mode: "claude_stream",
        steerMode: "native",
        adapter: createClaudeStreamAdapter({
          worker,
          promptText: "hi",
          cwd: tmp,
          homeDir: tmp,
          env,
          exitGraceMs: 120,
        }),
      });
      const rTermExit3 = await hTermExit3.result;
      assert.equal(rTermExit3.code, 3);
      assert.equal(rTermExit3.signal, null);
      assert.equal(rTermExit3.parsed.isError, true);
      assert.equal(rTermExit3.parsed.hasFinalResult, false);

      // P1-4d (P1-B): 干净 result(success) 后在收到清理 SIGTERM 时死于非清理信号 SIGHUP -> exitCode=null, exitSignal="SIGHUP"，不得翻判为 0
      fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "sighup_on_sigterm_after_clean_success" }));
      const hTermSighup = startExecution({
        taskId: "t-p1b-term-sighup",
        mode: "claude_stream",
        steerMode: "native",
        adapter: createClaudeStreamAdapter({
          worker,
          promptText: "hi",
          cwd: tmp,
          homeDir: tmp,
          env,
          exitGraceMs: 120,
        }),
      });
      const rTermSighup = await hTermSighup.result;
      assert.equal(rTermSighup.code, null);
      assert.equal(rTermSighup.signal, "SIGHUP");
      assert.equal(rTermSighup.parsed.isError, true);
      assert.equal(rTermSighup.parsed.hasFinalResult, false);
    }

    // P2-1a: 不支持的思考参数导致 buildClaudeStreamCommand 抛错 -> 不调用 confirmReplayGuard
    let guardCallsInvalidThink = 0;
    const hBadThink = startExecution({
      taskId: "t-p21-think",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker: { ...worker, thinking: { mode: "none" } },
        promptText: "hi",
        thinkingLevel: "high",
        cwd: tmp,
        homeDir: tmp,
        env,
        confirmReplayGuard: async () => { guardCallsInvalidThink += 1; },
      }),
    });
    await assert.rejects(() => hBadThink.result, /thinking_not_supported|不支持传递思考等级/);
    assert.equal(guardCallsInvalidThink, 0, "must not call confirmReplayGuard when buildClaudeStreamCommand throws");

    // P2-1b: 空命令 -> 不调用 confirmReplayGuard
    let guardCallsEmptyCmd = 0;
    const hEmptyCmd = startExecution({
      taskId: "t-p21-empty",
      mode: "claude_stream",
      steerMode: "native",
      adapter: createClaudeStreamAdapter({
        worker,
        commandTemplate: "   ",
        promptText: "hi",
        cwd: tmp,
        homeDir: tmp,
        env,
        confirmReplayGuard: async () => { guardCallsEmptyCmd += 1; },
      }),
    });
    await assert.rejects(() => hEmptyCmd.result);
    assert.equal(guardCallsEmptyCmd, 0, "must not call confirmReplayGuard when command is empty");
  } finally {
    cleanupDirs([tmp]);
  }
});

test("PR7.14 [P1-5 + P1-6 + P2-3] mock runner 门控、默认关闭摘录仍计首帧 tool_calls、corrupt/overflow 即时清零 counts", async () => {
  const tmp = mkTmp();
  let rt = null;
  let daemon = null;
  try {
    // P1-5: mock runner + 缓存版本 + rawReceiptSchema 绝不调真实 --version 且绝不绕过 this.runner
    const logMock = path.join(tmp, "calls-mock-p15.jsonl");
    const mockDir = path.join(tmp, "mock-dev-p15");
    fs.mkdirSync(mockDir, { recursive: true });
    const claudeMock = writeFakeClaudeBin(path.join(tmp, "bin-mock-p15"), makeScriptedClaudeSource({ logFile: logMock }));
    const mockWorker = makeBuiltinClaudeWorker(claudeMock);
    saveWorkersJson(mockDir, [mockWorker]);
    const mockRunnerCalls = [];
    const mockDaemon = new DeviceDaemon({
      configDir: mockDir,
      deviceId: "mock-p15",
      client: {
        syncDevice: async () => ({ ok: true, hub_capabilities: { replay_guard: true } }),
        heartbeat: async (tid, payload) => {
          if (payload?.verifyOnly) return verifiedClaim(tid);
          const now = Date.now();
          return {
            ok: true,
            server_now: now,
            task: { id: tid, state: "working", updated_at: now, lease_until: now + 120_000 },
            ...(payload?.replayGuardArm || payload?.replay_guard_arm
              ? { replay_guard: { armed: true, armed_at: now } }
              : {}),
          };
        },
        complete: async () => ({ ok: true }),
        fail: async () => ({ ok: true }),
      },
      runner: async (cmd) => {
        mockRunnerCalls.push(cmd);
        return {
          code: 0,
          stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: '{"ans":"ok"}' }) + "\n",
          stderr: "",
        };
      },
      homeDir: tmp,
      env: makeIsolatedEnv(tmp, path.join(tmp, "bin-mock-p15")),
      logger: silentLogger,
    });
    await mockDaemon.syncNow();
    mockDaemon._cliVersionCache.set(claudeMock, { key: mockDaemon._cliVersionCacheKey(claudeMock), version: "2.1.358 (Claude Code)" });
    assert.equal(mockDaemon._getCachedCliVersion(claudeMock), "2.1.358 (Claude Code)");
    const evalRes = mockDaemon._evaluateClaudeStreamSupport(mockWorker);
    assert.equal(evalRes.ready, false);
    assert.equal(evalRes.reason, "custom_runner");
    await mockDaemon.executeTask({
      id: "task-mock-schema",
      to_agent_id: "mock-p15--claude",
      title: "Mock schema",
      input_text: "return json",
      claim_token: "tok",
      params: {
        receipt_schema: {
          type: "object",
          properties: { ans: { type: "string" } },
          required: ["ans"],
          additionalProperties: false,
        },
      },
    });
    assert.equal(mockRunnerCalls.length, 1, "mock runner must handle execution");
    assert.equal(readJsonLines(logMock).length, 0, "must never invoke real claude binary or --version");

    // P1-6: 默认关闭 save_transcript_excerpts（未显式设置）时首帧 tool_use 仍计入 progress.counts.tool_calls === 1
    const binDir = path.join(tmp, "bin-live");
    const logFile = path.join(tmp, "calls-live.jsonl");
    const behaviorFile = path.join(tmp, "behavior-live.json");
    const claudeBin = writeFakeClaudeBin(binDir, makeScriptedClaudeSource({ logFile, behaviorFile }));
    const defaultWorker = makeBuiltinClaudeWorker(claudeBin);
    const ctx = await startTempHubAndDaemon({ tmpDir: path.join(tmp, "hub-live"), worker: defaultWorker, logFile });
    rt = ctx.rt;
    daemon = ctx.daemon;
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    const agentId = `${ctx.devId}--claude`;

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "tool_then_success", finishDelayMs: 40 }));
    const tCount = (await ctx.owner.dispatchTask({
      to: agentId,
      title: "Default off counts",
      input_text: "run one tool",
    })).tasks[0];
    await daemon.executeTask((await ctx.client.claimTask(tCount.id, { leaseSec: 120 })).task);
    const doneCountTask = rt.store.getTask(tCount.id);
    assert.equal(doneCountTask.state, "completed");
    assert.equal(doneCountTask.progress?.counts?.tool_calls, 1, "first tool_use must be counted even when save_transcript_excerpts defaults to false");

    // P2-3: corrupt_jsonl 与 line_overflow 在进程结束前即刻触发 onStreamTaint 并清零 counts
    for (const taintKind of ["corrupt_jsonl", "line_overflow"]) {
      const taintEvents = [];
      let sawToolBeforeTaint = false;
      const origFactory = daemon.claudeStreamTransportFactory;
      daemon.claudeStreamTransportFactory = (opts) => {
        const origOnTaint = opts.onStreamTaint;
        const origOnEv = opts.onTranscriptEvent;
        return origFactory({
          ...opts,
          ...(taintKind === "line_overflow" ? { maxLineBytes: 1024 } : {}),
          onTranscriptEvent: (ev, classified, meta) => {
            if (classified?.sawTool) sawToolBeforeTaint = true;
            origOnEv?.(ev, classified, meta);
          },
          onStreamTaint: (reason) => {
            taintEvents.push({ reason, ts: Date.now() });
            origOnTaint?.(reason);
          },
        });
      };
      try {
        fs.writeFileSync(
          behaviorFile,
          JSON.stringify({ mode: "taint_after_tool", taintKind, taintDelayMs: 50, padBytes: 2048 })
        );
        const tTaint = (await ctx.owner.dispatchTask({
          to: agentId,
          title: `Taint ${taintKind}`,
          input_text: "run tool then taint",
        })).tasks[0];
        const claimedTaint = (await ctx.client.claimTask(tTaint.id, { leaseSec: 120 })).task;
        const execStart = Date.now();
        await daemon.executeTask(claimedTaint);
        assert.equal(sawToolBeforeTaint, true, `${taintKind} fixture must emit tool_use before taint`);
        assert.ok(taintEvents.some((e) => e.reason === taintKind), `expected immediate onStreamTaint(${taintKind}), got ${JSON.stringify(taintEvents)}`);
        assert.ok(taintEvents[0].ts - execStart < 1200, `${taintKind} taint must fire immediately before process exit`);
        const finalCounts = rt.store.getTask(tTaint.id).progress?.counts;
        assert.equal(finalCounts, undefined, `${taintKind} must clear progress.counts`);
      } finally {
        daemon.claudeStreamTransportFactory = origFactory;
      }
    }
  } finally {
    await daemon?.stop({ graceMs: 200 });
    await rt?.stop();
    cleanupDirs([tmp]);
  }
});
