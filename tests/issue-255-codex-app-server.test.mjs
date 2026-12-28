import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  createCodexAppServerAdapter,
  probeCodexAppServerModels,
  resolveCodexAppServerPolicy,
} from "../src/core/codex-app-server-transport.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { resolveDeviceSyncWorkers } from "../src/core/device-sync.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { patchNodeAppEnv } from "../src/core/node-config.mjs";
import { buildSpawnSpec, resolveNodeCmdShim } from "../src/core/proc.mjs";
import { startExecution } from "../src/core/runtime-execution.mjs";
import { RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS } from "../src/core/runtime-transcript.mjs";
import { shellQuote } from "../src/core/thinking.mjs";
import { killEntryProcess } from "../src/core/worker-transport.mjs";

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function mkTmp(prefix = "ah-255-pr6b-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupDirs(dirs) {
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 20, label = "condition" } = {}) {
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
    CODEX_HOME: path.join(homeDir, ".codex"),
    PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`,
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) base[key] = process.env[key];
    }
  }
  return { ...base, ...extra };
}

function writeFakeCodexBin(binDir, scriptBody, { name = "codex" } = {}) {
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

function makeBuiltinCodexWorker(binPath, extra = {}) {
  const binTok = shellQuote(binPath);
  return {
    key: "codex",
    name: "Codex",
    platform: "codex",
    command: `${binTok} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
    resume_command: `${binTok} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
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

function readTextLines(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

// 通用可脚本化 fake codex（同时支持 --version、app-server 与冷执行 exec / exec resume），全部计数落盘便于强断言。
function makeScriptedCodexSource({ logFile, version = "codex-cli 0.180.0", behaviorFile = "" } = {}) {
  return `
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
  logEvent({ kind: "version" });
  process.stdout.write(VERSION + "\\n");
  process.exit(0);
}

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

if (args[0] === "app-server") {
  const b = readBehavior();
  logEvent({ kind: "app_server_spawn", mode: b.mode || "ok",
    taskId: process.env.AH_TASK_ID, localEnv: process.env.LOCAL_FIXTURE === "kept" && !!process.env.HOME && !process.env.AH_TEST_PRIVATE });

  let curThreadId = "";
  let curTurnId = "";
  let turnSeq = 0;
  let activePrompt = "";
  let steeredTexts = [];
  let interrupted = false;
  let turnTimer = null;
  let replyCount = 0;

  if (b.mode === "ignore_signals") {
    process.on("SIGTERM", () => {
      logEvent({ kind: "sigterm_ignored" });
    });
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (raw) => {
    const line = raw.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    // 收到服务端带 id 请求的回包
    if (msg.id !== undefined && !msg.method) {
      replyCount += 1;
      logEvent({ kind: "server_req_reply", id: msg.id, result: msg.result, error: msg.error });
      return;
    }

    // 通知（无 id）
    if (msg.method && msg.id === undefined) {
      logEvent({ kind: "client_notify", method: msg.method });
      return;
    }

    const { id, method, params = {} } = msg;
    logEvent({ kind: "rpc", method, params, id });

    if (method === "initialize") {
      if (b.mode === "init_fail") {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "init boom" } });
        return;
      }
      if (b.mode === "init_bad_json") {
        process.stdout.write("NOT_JSON_HANDSHAKE\\n");
        return;
      }
      if (b.mode === "init_delay") {
        await new Promise((r) => setTimeout(r, b.delayMs || 350));
      }
      if (b.mode === "init_hang") {
        return;
      }
      send({ jsonrpc: "2.0", id, result: { userAgent: "fake-codex/0.180.0" } });
      return;
    }

    if (method === "model/list") {
      if (b.mode === "model_list_fail") {
        send({ jsonrpc: "2.0", id, error: { code: -32603, message: "model list unavailable" } });
        return;
      }
      if (b.mode === "model_list_loop") {
        send({ jsonrpc: "2.0", id, result: { data: [{ id: "loop-m", model: "loop-m", displayName: "Loop", hidden: false, isDefault: true, supportedReasoningEfforts: [] }], nextCursor: "same-cursor" } });
        return;
      }
      const pages = b.modelPages || [
        {
          data: [
            {
              id: "cx-alpha",
              model: "cx-alpha",
              displayName: "Codex Alpha",
              hidden: false,
              isDefault: true,
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "fast" },
                { reasoningEffort: "high", description: "deep" },
              ],
            },
            {
              id: "cx-hidden",
              model: "cx-hidden",
              displayName: "Hidden Model",
              hidden: true,
              isDefault: false,
              supportedReasoningEfforts: [],
            },
            {
              id: "--bad-flag-model",
              model: "--bad-flag-model",
              displayName: "Bad",
              hidden: false,
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: "page-2",
        },
        {
          data: [
            {
              id: "cx-beta",
              model: "cx-beta",
              displayName: "Codex Beta",
              hidden: false,
              isDefault: false,
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: null,
        },
      ];
      const idx = params.cursor === "page-2" ? 1 : (params.cursor ? 99 : 0);
      const pg = pages[idx] || { data: [], nextCursor: null };
      send({ jsonrpc: "2.0", id, result: pg });
      return;
    }

    if (method === "thread/start") {
      curThreadId = b.threadId || ("thr_" + process.pid + "_" + (b.threadSuffix || "1"));
      if (b.mode === "corrupt_before_thread_response") {
        process.stdout.write("CORRUPT_BEFORE_GUARD\\n");
      }
      send({ jsonrpc: "2.0", id, result: { thread: { id: curThreadId }, model: b.actualModel || params.model || "cx-default" } });
      if (b.mode === "exit_after_thread_start") {
        setTimeout(() => process.exit(3), 10);
      }
      return;
    }

    if (method === "thread/resume") {
      if (b.mode === "resume_not_found") {
        send({ jsonrpc: "2.0", id, error: { code: -32004, message: "thread " + params.threadId + " not found" } });
        return;
      }
      curThreadId = params.threadId;
      send({ jsonrpc: "2.0", id, result: { thread: { id: curThreadId }, model: b.actualModel || params.model || "cx-resumed" } });
      return;
    }

    if (method === "turn/start") {
      turnSeq += 1;
      const myTurnId = "turn_" + process.pid + "_" + turnSeq;
      curTurnId = myTurnId;
      activePrompt = (params.input && params.input[0] && params.input[0].text) || "";
      steeredTexts = [];
      interrupted = false;
      logEvent({ kind: "turn_start_exec", threadId: params.threadId, turnId: myTurnId, prompt: activePrompt, model: params.model, effort: params.effort, outputSchema: params.outputSchema, cwd: params.cwd, approvalPolicy: params.approvalPolicy });

      if (b.mode === "crash_after_turn_start") {
        send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
        setTimeout(() => process.exit(2), 40);
        return;
      }

      if (b.mode === "bad_json_after_turn_start") {
        send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
        setTimeout(() => { process.stdout.write("CORRUPT_AFTER_SEND\\n"); }, 30);
        return;
      }

      if (b.mode === "overflow_after_turn_start") {
        send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId: params.threadId, turnId: myTurnId, item: { type: "agentMessage", id: "big", phase: "commentary", text: "x".repeat(4 * 1024 * 1024 + 1024) } } }) + "\\n");
        }, 30);
        return;
      }

      if (b.mode === "pre_turn_flood") {
        for (let i = 0; i < 600; i += 1) {
          send({ jsonrpc: "2.0", method: "item/started", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "flood_" + i, type: "commandExecution" } } });
        }
        // 故意延迟返回 turn/start 响应且不发 turn/completed，验证立即中止而非干等 timeoutSec。
        setTimeout(() => {
          send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
        }, 80);
        return;
      }

      if (b.mode === "grandchild_hold_stdio") {
        const { spawn } = await import("node:child_process");
        const gc = spawn(
          process.execPath,
          ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
          { stdio: ["ignore", "inherit", "inherit"], detached: false }
        );
        logEvent({ kind: "grandchild_spawned", grandchildPid: gc.pid });
        send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: curThreadId, turn: { id: myTurnId, status: "inProgress" } } });
        // 父进程立刻退出，留孙进程继续占住 stdout/stderr 且忽略 SIGTERM。
        setTimeout(() => process.exit(0), 60);
        return;
      }

      if (b.mode === "out_of_order_start") {
        // 先于 turn/start 响应推送旧 turn 与新 turn 事件
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: "turn_old_stale", status: "completed" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: "turn_old_stale", item: { id: "old_msg", type: "agentMessage", phase: "final_answer", text: "OLD_STALE_BAD" } } });
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: curThreadId, turn: { id: myTurnId, status: "inProgress" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "new_msg", type: "agentMessage", phase: "final_answer", text: "OUT_OF_ORDER_OK" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        setTimeout(() => send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "completed" } } }), 30);
        return;
      }

      send({ jsonrpc: "2.0", id, result: { turn: { id: myTurnId, status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: curThreadId, turn: { id: myTurnId, status: "inProgress" } } });

      if (b.mode === "all_server_requests") {
        const reqs = [
          { id: 101, method: "item/commandExecution/requestApproval", params: { command: "rm -rf /" } },
          { id: 102, method: "item/fileChange/requestApproval", params: { path: "/etc/passwd" } },
          { id: 103, method: "item/permissions/requestApproval", params: { permissions: { network: true } } },
          { id: 104, method: "execCommandApproval", params: {} },
          { id: 105, method: "applyPatchApproval", params: {} },
          { id: 106, method: "mcpServer/elicitation/request", params: {} },
          { id: 107, method: "item/tool/requestUserInput", params: { question: "hi?" } },
          { id: 108, method: "item/tool/call", params: { name: "x" } },
          { id: 0, method: "vendor/unknownMethod", params: {} },
        ];
        for (const r of reqs) send({ jsonrpc: "2.0", ...r });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "m_req_ok", type: "agentMessage", phase: "final_answer", text: "REQS_HANDLED:" + replyCount } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        }, 120);
        return;
      }

      if (b.mode === "isolation_and_transcript") {
        // 污染事件：旧 turn、子线程、reasoning、commentary、unphased、计划与子代理
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "child_thread_99", turnId: myTurnId, item: { id: "child_m", type: "agentMessage", phase: "final_answer", text: "CHILD_POISON" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: "turn_old_99", item: { id: "old_m", type: "agentMessage", phase: "final_answer", text: "OLD_TURN_POISON" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "rsn_1", type: "reasoning", summary: ["SECRET_REASONING_TOKEN_123"], text: "SECRET_REASONING_TOKEN_123" } } });
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "cmd_1", type: "commandExecution" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "cmd_1", type: "commandExecution" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "msg_cmt", type: "agentMessage", phase: "commentary", text: "正在检查模块依赖关系" } } });
        send({ jsonrpc: "2.0", method: "turn/plan/updated", params: { threadId: curThreadId, turnId: myTurnId, plan: [{ step: "扫描配置", status: "completed" }, { step: "运行验证", status: "inProgress" }] } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "collab_1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "subact_1", type: "subAgentActivity", status: "completed", title: "单测检查子任务" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "msg_unphased", type: "agentMessage", phase: null, text: "UNPHASED_IGNORED_WHEN_FINAL_EXISTS" } } });
        send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: curThreadId, turnId: myTurnId, tokenUsage: { last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } } });
        send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: curThreadId, turnId: myTurnId, tokenUsage: { last: { inputTokens: 50, outputTokens: 30, totalTokens: 80 }, total: { inputTokens: 150, outputTokens: 50, totalTokens: 200 } } } });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "msg_final", type: "agentMessage", phase: "final_answer", text: "ISOLATED_FINAL_OK" } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
          // 迟到通知不得污染
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "msg_late", type: "agentMessage", phase: "final_answer", text: "LATE_POISON" } } });
        }, 80);
        return;
      }

      if (b.mode === "commentary_only") {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "c1", type: "agentMessage", phase: "commentary", text: "COMMENTARY_NOT_FINAL" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        return;
      }

      if (b.mode === "unphased_on_complete") {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "u1", type: "agentMessage", text: "UNPHASED_OK" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        return;
      }

      if (b.mode === "unphased_on_fail") {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "u1", type: "agentMessage", text: "UNPHASED_SHOULD_NOT_WIN" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "failed", error: { message: "usage limit exceeded", codexErrorInfo: { usageLimitExceeded: { resets_at: Math.floor(Date.now() / 1000) + 3600 } } } } } });
        return;
      }

      if (b.mode === "schema_json") {
        const finalText = JSON.stringify({ ok: Boolean(params.outputSchema) });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "sf", type: "agentMessage", phase: "final_answer", text: finalText } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        return;
      }

      if (b.mode === "wait_for_steer" || b.mode === "wait_for_interrupt" || b.mode === "ignore_signals" || b.mode === "steer_mismatch" || b.mode === "steer_timeout") {
        turnTimer = setTimeout(() => {
          if (interrupted) return;
          if (b.mode === "ignore_signals") return;
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "mf", type: "agentMessage", phase: "final_answer", text: "SLOW_DONE:" + steeredTexts.join("|") } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
        }, b.turnWaitMs || 8000);
        return;
      }

      const tag = b.replyPrefix ? (b.replyPrefix + ":" + curThreadId + ":" + myTurnId) : ("APP_OK:" + curThreadId);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: myTurnId, item: { id: "mf1", type: "agentMessage", phase: "final_answer", text: tag } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: myTurnId, status: "completed" } } });
      }, b.turnWaitMs || 25);
      return;
    }

    if (method === "turn/steer") {
      if (b.mode === "steer_mismatch") {
        send({ jsonrpc: "2.0", id, error: { code: -32001, message: "expectedTurnId mismatch: turn already completed" } });
        return;
      }
      if (b.mode === "steer_timeout") {
        // 故意不回包
        return;
      }
      if (params.expectedTurnId !== curTurnId || !curTurnId) {
        send({ jsonrpc: "2.0", id, error: { code: -32001, message: "expectedTurnId mismatch" } });
        return;
      }
      const st = (params.input && params.input[0] && params.input[0].text) || "";
      steeredTexts.push(st);
      send({ jsonrpc: "2.0", id, result: { turnId: curTurnId } });
      if (b.mode === "wait_for_steer") {
        if (turnTimer) clearTimeout(turnTimer);
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: curThreadId, turnId: curTurnId, item: { id: "ms1", type: "agentMessage", phase: "final_answer", text: "STEERED_FINAL:" + steeredTexts.join("|") } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: curTurnId, status: "completed" } } });
        }, 40);
      }
      return;
    }

    if (method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id, result: {} });
      if (b.mode === "ignore_signals") {
        // 顽固进程拒绝中止
        return;
      }
      interrupted = true;
      if (turnTimer) clearTimeout(turnTimer);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: curThreadId, turn: { id: curTurnId, status: "interrupted" } } });
      }, 30);
      return;
    }

    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  rl.on("close", () => {
    if (b.mode !== "ignore_signals") {
      setTimeout(() => process.exit(0), 20);
    }
  });
} else {
  // 冷执行 exec / exec resume
  let stdin = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { stdin += c; });
  process.stdin.on("end", () => {
    const b = readBehavior();
    logEvent({ kind: "cold_exec", args, stdin });
    if (b.coldWaitForSteer && !stdin.includes("COLD_STEER_MARKER")) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_cold_1" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "COLD_FIRST" } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      }, 3000);
      return;
    }
    const text = stdin.includes("COLD_STEER_MARKER") ? "COLD_RESTARTED_OK" : "COLD_OK";
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_cold_1" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
    process.exit(0);
  });
}
`;
}

test("PR6-B 1: resolveCodexAppServerPolicy 权限等价映射、不扩权降级与 Windows .cmd shim 解包", () => {
  const posixBin = "/usr/local/bin/codex";
  const posixQuoted = shellQuote(posixBin, "posix");
  const builtin = {
    key: "codex",
    name: "Codex",
    platform: "codex",
    command: `${posixQuoted} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
    resume_command: `${posixQuoted} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
    output_mode: "jsonl",
    approval_policy: "never",
    timeout_sec: 60,
  };
  assert.deepEqual(resolveCodexAppServerPolicy(builtin, { platform: "posix" }), {
    supported: true,
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    isStandardBuiltin: true,
    binToken: posixBin,
    rawBinToken: posixQuoted,
  });

  // Windows 双引号路径验证
  const winBinPath = "C:\\Program Files\\Codex\\codex.cmd";
  const winQuoted = shellQuote(winBinPath, "win32");
  assert.equal(winQuoted, `"${winBinPath}"`);
  const winBuiltin = {
    key: "codex",
    name: "Codex",
    platform: "codex",
    command: `${winQuoted} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -`,
    resume_command: `${winQuoted} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -`,
    output_mode: "jsonl",
    approval_policy: "never",
    timeout_sec: 60,
  };
  assert.deepEqual(resolveCodexAppServerPolicy(winBuiltin, { platform: "win32" }), {
    supported: true,
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    isStandardBuiltin: true,
    binToken: winBinPath,
    rawBinToken: winQuoted,
  });

  // --yolo 等价映射
  const yoloW = {
    key: "codex",
    platform: "codex",
    command: "/usr/local/bin/codex exec --yolo --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    output_mode: "jsonl",
  };
  const yoloRes = resolveCodexAppServerPolicy(yoloW);
  assert.equal(yoloRes.supported, true);
  assert.equal(yoloRes.sandbox, "danger-full-access");
  assert.equal(yoloRes.approvalPolicy, "never");
  assert.equal(yoloRes.isStandardBuiltin, false);

  // 显式 --sandbox / --ask-for-approval 一对一映射
  const roW = {
    key: "codex",
    platform: "codex",
    command: "/usr/local/bin/codex exec --sandbox read-only --ask-for-approval untrusted --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    resume_command: "/usr/local/bin/codex exec resume --sandbox=read-only --ask-for-approval=untrusted --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -",
    output_mode: "jsonl",
  };
  const roRes = resolveCodexAppServerPolicy(roW);
  assert.equal(roRes.supported, true);
  assert.equal(roRes.sandbox, "read-only");
  assert.equal(roRes.approvalPolicy, "untrusted");

  const wsW = {
    key: "codex",
    platform: "codex",
    command: "/usr/local/bin/codex exec -s workspace-write -a on-request --json -",
    output_mode: "jsonl",
  };
  const wsRes = resolveCodexAppServerPolicy(wsW);
  assert.equal(wsRes.supported, true);
  assert.equal(wsRes.sandbox, "workspace-write");
  assert.equal(wsRes.approvalPolicy, "on-request");

  // 无法等价表达的本地限制 / 自定义标志 / 冲突 / 旧版 / 热池显式配置一律拒绝
  const unsupportedCases = [
    ["-c", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox -c sandbox_mode=read-only --json -" }],
    ["--config", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --config model=x --json -" }],
    ["--profile", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --profile prod --json -" }],
    ["--add-dir", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --add-dir /tmp/extra --json -" }],
    ["--oss", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --oss --json -" }],
    ["--local-provider", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --local-provider ollama --json -" }],
    ["--full-auto", { ...builtin, command: "/usr/local/bin/codex exec --full-auto --json -" }],
    ["missing approvalPolicy", { ...builtin, command: "/usr/local/bin/codex exec --sandbox read-only --json -" }],
    ["conflicting bypass+sandbox", { ...builtin, command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --sandbox read-only --ask-for-approval never --json -" }],
    ["mismatched resume policy", { ...roW, resume_command: "/usr/local/bin/codex exec resume --sandbox danger-full-access --ask-for-approval never --json {session} -" }],
    ["legacy template", { key: "codex", platform: "codex", command: "/usr/local/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {prompt}" }],
    ["warm_protocol", { ...builtin, warm_protocol: "ndjson-stdio" }],
    ["transport_mode", { ...builtin, transport_mode: "ndjson-stdio" }],
    ["output_mode conflict", { ...builtin, output_mode: "text" }],
    ["script worker", { ...builtin, type: "script" }],
  ];
  for (const [label, w] of unsupportedCases) {
    const r = resolveCodexAppServerPolicy(w, { platform: "posix" });
    assert.equal(r.supported, false, `${label} 必须拒绝原生 app-server`);
  }

  // Windows .cmd shim 模式 3 解包（零黑框 shell:false）与已退出 PID 防误杀
  const winDir = mkTmp("ah-255-winshim-");
  try {
    const jsEntry = path.join(winDir, "codex-entry.mjs");
    const cmdShim = path.join(winDir, "codex.cmd");
    fs.writeFileSync(jsEntry, "console.log('ok');\n", "utf8");
    fs.writeFileSync(
      cmdShim,
      [
        "@echo off",
        `SET "node=${process.execPath}"`,
        `"%node%" "%~dp0codex-entry.mjs" %*`,
        "EXIT /B %ERRORLEVEL%",
        "",
      ].join("\r\n"),
      "utf8"
    );
    const unwrapped = resolveNodeCmdShim(cmdShim);
    assert.ok(unwrapped, "模式 3 .cmd shim 必须被 resolveNodeCmdShim 成功解包");
    assert.equal(unwrapped.node, process.execPath);
    assert.deepEqual(unwrapped.args, [jsEntry]);

    const spec = buildSpawnSpec(`${shellQuote(cmdShim, "win32")} app-server`, {
      cwd: winDir,
      platform: "win32",
      execPath: process.execPath,
      directPosix: true,
    });
    assert.equal(spec.file, process.execPath);
    assert.deepEqual(spec.args, [jsEntry, "app-server"]);
    assert.equal(spec.options.shell, false);
    assert.equal(spec.options.detached, false);
    assert.equal(spec.options.windowsHide, true);

    const exitedChild = new EventEmitter();
    exitedChild.pid = 88888;
    exitedChild.exitCode = 0;
    exitedChild.signalCode = null;
    let taskkillCalled = false;
    const killed = killEntryProcess(exitedChild, "SIGTERM", {
      exited: true,
      platform: "win32",
      execFileFn: () => { taskkillCalled = true; },
    });
    assert.equal(killed, false);
    assert.equal(taskkillCalled, false);
  } finally {
    cleanupDirs([winDir]);
  }
});

test("PR6-B 2: 握手/新建/续聊、model/effort/outputSchema、worktree 隔离与 stale_session 重建", async () => {
  const hubDir = mkTmp("ah-255-p6b-2h-");
  const devDir = mkTmp("ah-255-p6b-2d-");
  const homeDir = mkTmp("ah-255-p6b-2home-");
  const binDir = path.join(homeDir, "bin");
  const repoDir = path.join(homeDir, "repo");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", actualModel: "cx-alpha", replyPrefix: "R" }));

  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [
    makeBuiltinCodexWorker(codexBin, { workspace_root: homeDir }),
  ]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b2" },
    withDeviceDaemon: false,
  });

  const owner = new GatewayClient(rt.url, { token: "owner_p6b2" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b2", name: "DevP6B2", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b2",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir),
    client: devClient,
    heartbeatIntervalMs: 30,
    replayGuardRetryDelaysMs: [5],
    validateWorker: null,
    logger: silentLogger,
  });

  try {
    await daemon.syncNow();
    // 未探测版本前不得标为 native
    assert.equal(rt.store.getAgent("dev-p6b2--codex").metadata.steer_mode, "restart");

    await daemon.refreshCapabilities({ reason: "startup" });
    assert.equal(rt.store.getAgent("dev-p6b2--codex").metadata.steer_mode, "native");

    // 1) 新建会话 + model + effort + 兼容 outputSchema
    const strictSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
      additionalProperties: false,
    };
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "schema_json", actualModel: "cx-alpha", threadId: "thr_s1" }));
    const t1 = (await owner.dispatchTask({
      to: "dev-p6b2--codex",
      context_id: "ctx_resume_test",
      title: "T1",
      input_text: "hello",
      model: "cx-alpha",
      thinking_level: "high",
      receipt_schema: strictSchema,
    })).tasks[0];
    const c1 = (await devClient.claimTask(t1.id, { leaseSec: 60 })).task;
    await daemon.executeTask(c1);
    assert.equal(rt.store.getTask(t1.id).state, "completed");
    assert.deepEqual(rt.store.getTask(t1.id).receipt?.data, { ok: true });

    let events = readJsonLines(logFile);
    const startEvt1 = events.find((e) => e.kind === "turn_start_exec" && e.threadId === "thr_s1");
    assert.ok(startEvt1);
    assert.equal(startEvt1.model, "cx-alpha");
    assert.equal(startEvt1.effort, "high");
    assert.deepEqual(startEvt1.outputSchema, strictSchema);
    assert.equal(events.some((e) => e.kind === "client_notify" && e.method === "initialized"), true);

    // 2) 同 context 续聊调用 thread/resume，且不兼容 schema（含可选字段）不得注入 turn/start
    const optionalSchema = {
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" }, note: { type: "string" } },
      additionalProperties: false,
    };
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", actualModel: "cx-alpha", replyPrefix: "RES" }));
    const t2 = (await owner.dispatchTask({
      to: "dev-p6b2--codex",
      context_id: "ctx_resume_test",
      title: "T2",
      input_text: "follow up",
      model: "cx-alpha",
      receipt_schema: optionalSchema,
    })).tasks[0];
    const c2 = (await devClient.claimTask(t2.id, { leaseSec: 60 })).task;
    await daemon.executeTask(c2);
    // 可选 schema 不下发但回执文本不是 JSON 会由 Hub/本地 schema 校验失败，此处只验调用了 thread/resume 且未下发 outputSchema
    events = readJsonLines(logFile);
    const resumeRpc = events.find((e) => e.kind === "rpc" && e.method === "thread/resume" && e.params.threadId === "thr_s1");
    assert.ok(resumeRpc, "第二轮同 context 任务必须走 thread/resume");
    const startEvt2 = events.filter((e) => e.kind === "turn_start_exec")[1];
    assert.equal(startEvt2.outputSchema, undefined, "不兼容 schema 不得下发到 turn/start");

    // 3) thread/resume 返回 thread not found 时保留 staleSession 语义（适配器不盲降级冷执行），由 DeviceDaemon 清理旧会话并新建 thread/start
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "resume_not_found", threadId: "thr_reborn" }));
    await assert.rejects(
      () => startExecution({
        taskId: "task_stale_direct",
        mode: "codex_app_server",
        steerMode: "native",
        adapter: createCodexAppServerAdapter({
          bin: codexBin,
          policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
          promptText: "hi",
          cwd: homeDir,
          env: makeIsolatedEnv(homeDir, binDir),
          sessionId: "thr_missing_direct",
        }),
      }).result,
      (err) => err?.staleSession === true && err?.preSendFallback === false
    );

    const t3 = (await owner.dispatchTask({
      to: "dev-p6b2--codex",
      context_id: "ctx_resume_test",
      title: "T3Stale",
      input_text: "after delete",
      model: "cx-alpha",
    })).tasks[0];
    const c3 = (await devClient.claimTask(t3.id, { leaseSec: 60 })).task;
    await daemon.executeTask(c3);
    const t3Done = rt.store.getTask(t3.id);
    assert.equal(t3Done.state, "completed", "未 arm 保护且无副作用的 stale thread/resume 应重建新线程完成");
    assert.equal(t3Done.receipt?.data?.session_id, "thr_reborn");
    const t3Events = readJsonLines(logFile);
    assert.ok(t3Events.some((e) => e.kind === "rpc" && e.method === "thread/resume" && e.params.threadId === "thr_s1"));
    assert.ok(t3Events.some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_reborn"));
    assert.equal(t3Events.filter((e) => e.kind === "cold_exec").length, 0);

    // 用独立新 context 先保存一条健康会话再模拟 thread_not_found -> 重建成功
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", threadId: "thr_alive", replyPrefix: "ALIVE" }));
    const t4 = (await owner.dispatchTask({
      to: "dev-p6b2--codex",
      context_id: "ctx_stale_ok",
      title: "T4",
      input_text: "seed",
      model: "cx-alpha",
    })).tasks[0];
    await daemon.executeTask((await devClient.claimTask(t4.id, { leaseSec: 60 })).task);
    assert.equal(rt.store.getTask(t4.id).state, "completed");

    // 4) git worktree 隔离：使用临时工作树目录且不复用旧会话
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hi\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const tWt = (await owner.dispatchTask({
      to: "dev-p6b2--codex",
      context_id: "ctx_stale_ok",
      workspace: "repo",
      title: "TWt",
      input_text: "worktree task",
      model: "cx-alpha",
      params: { isolation: "worktree" },
    })).tasks[0];
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", threadId: "thr_wt_new", replyPrefix: "WT" }));
    await daemon.executeTask((await devClient.claimTask(tWt.id, { leaseSec: 60 })).task);
    const tWtDone = rt.store.getTask(tWt.id);
    assert.equal(tWtDone.state, "completed");
    assert.equal(tWtDone.receipt?.data?.isolation, "worktree");
    const wtStart = readJsonLines(logFile).find((e) => e.kind === "turn_start_exec" && e.threadId === "thr_wt_new");
    assert.ok(wtStart);
    assert.notEqual(wtStart.cwd, repoDir, "worktree 模式必须在临时工作树 cwd 执行");
    assert.equal(tWtDone.receipt?.data?.worktree_removed, true);
  } finally {
    await daemon.stop({ graceMs: 200 });
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 3: turn/steer 三态（steered / too_late 不补发 / unknown）、全部服务端带 id 拒绝与无 id 通知不回包", async () => {
  const hubDir = mkTmp("ah-255-p6b-3h-");
  const devDir = mkTmp("ah-255-p6b-3d-");
  const homeDir = mkTmp("ah-255-p6b-3home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b3" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b3" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b3", name: "DevP6B3", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b3",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir),
    client: devClient,
    heartbeatIntervalMs: 30,
    replayGuardRetryDelaysMs: [5],
    validateWorker: null,
    logger: silentLogger,
  });

  try {
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup" });

    // 1) turn/steer 命中匹配响应 -> steered (via: native)
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "wait_for_steer", threadId: "thr_st1" }));
    const tOk = (await owner.dispatchTask({ to: "dev-p6b3--codex", title: "SteerHit", input_text: "orig" })).tasks[0];
    const execOk = daemon.executeTask((await devClient.claimTask(tOk.id, { leaseSec: 60 })).task);
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_st1"), { label: "turn start" });
    await owner.post(`/api/v1/tasks/${tOk.id}/steer`, { text: "改为方案B" });
    await execOk;
    const doneOk = rt.store.getTask(tOk.id);
    assert.equal(doneOk.state, "completed");
    assert.equal(doneOk.receipt?.text, "STEERED_FINAL:改为方案B");
    assert.equal(doneOk.receipt?.data?.steered_via, "native");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "turn_start_exec" && e.threadId === "thr_st1").length, 1);

    // 2) turn/steer 冲突 -> too_late，绝不另开 turn 补发，也不切重启
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "steer_mismatch", threadId: "thr_st2", turnWaitMs: 350 }));
    const tLate = (await owner.dispatchTask({ to: "dev-p6b3--codex", title: "SteerLate", input_text: "orig" })).tasks[0];
    const execLate = daemon.executeTask((await devClient.claimTask(tLate.id, { leaseSec: 60 })).task);
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_st2"), { label: "turn start late" });
    await owner.post(`/api/v1/tasks/${tLate.id}/steer`, { text: "迟到纠偏" });
    await execLate;
    const lateActs = rt.store.listTaskActivities(tLate.id, { limit: 20 });
    assert.ok(lateActs.some((a) => String(a.dedupe_key || "").startsWith("sys:steer_result:") && String(a.body || "").includes("收尾")), "必须上报 too_late");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "turn_start_exec" && e.threadId === "thr_st2").length, 1, "too_late 不得另开新 turn");
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "cold_exec").length, 0);

    // 3) turn/steer 超时 -> unknown（直接用适配器短超时验证，不误判 steered 或 restart）
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "steer_timeout", threadId: "thr_st3", turnWaitMs: 400 }));
    const execTimeout = startExecution({
      taskId: "task_st3",
      mode: "codex_app_server",
      steerMode: "native",
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "hi",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        steerTimeoutMs: 120,
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_st3"), { label: "turn start timeout" });
    const stRes = await execTimeout.steer("超时纠偏", { steerId: "s_to" });
    assert.deepEqual(stRes, { delivered: false, status: "unknown", reason: "timeout" });
    await execTimeout.result;

    // 4) 全部服务端带 id 请求明确拒绝 / -32601，且无 id 通知绝不回包
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "all_server_requests", threadId: "thr_reqs" }));
    const tReqs = (await owner.dispatchTask({ to: "dev-p6b3--codex", title: "AllReqs", input_text: "check" })).tasks[0];
    await daemon.executeTask((await devClient.claimTask(tReqs.id, { leaseSec: 60 })).task);
    const doneReqs = rt.store.getTask(tReqs.id);
    assert.equal(doneReqs.state, "completed");
    assert.equal(doneReqs.receipt?.text, "REQS_HANDLED:9");
    const replies = new Map(readJsonLines(logFile).filter((e) => e.kind === "server_req_reply").map((e) => [e.id, e]));
    assert.deepEqual(replies.get(101).result, { decision: "decline" });
    assert.deepEqual(replies.get(102).result, { decision: "decline" });
    assert.deepEqual(replies.get(103).result, { permissions: {} });
    assert.deepEqual(replies.get(104).result, { decision: "abort" });
    assert.deepEqual(replies.get(105).result, { decision: "abort" });
    assert.deepEqual(replies.get(106).result, { action: "decline", content: null });
    assert.equal(replies.get(107).error.code, -32601);
    assert.equal(replies.get(108).error.code, -32601);
    assert.equal(replies.get(0).error.code, -32601);
  } finally {
    await daemon.stop({ graceMs: 200 });
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 4: turn/interrupt（早到取消 0 次 turn、3s 协议退出、顽固进程强杀确认退出后释放锁）", async () => {
  const homeDir = mkTmp("ah-255-p6b-4home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));

  try {
    // 1) 早到取消：在 initialize 期间中止，0 次 turn/start
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "init_delay", delayMs: 400 }));
    let guardCalled = 0;
    const earlyExec = startExecution({
      taskId: "task_early",
      mode: "codex_app_server",
      steerMode: "native",
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "never sent",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        confirmReplayGuard: async () => { guardCalled += 1; },
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "rpc" && e.method === "initialize"), { label: "init rpc" });
    await earlyExec.interrupt("canceled");
    await earlyExec.result;
    assert.equal(guardCalled, 0, "早到取消不得调用 confirmReplayGuard");
    assert.equal(readJsonLines(logFile).some((e) => e.kind === "turn_start_exec"), false, "早到取消不得发送 turn/start");

    // 2) 协议中止：发送 turn/interrupt，快速收到 turn/completed(interrupted) 并退出
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "wait_for_interrupt", threadId: "thr_int_ok" }));
    let spawnedPid = 0;
    const intExec = startExecution({
      taskId: "task_int_ok",
      mode: "codex_app_server",
      steerMode: "native",
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "work",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        interruptGraceMs: 3000,
        onSpawn: (child) => { spawnedPid = child?.pid || 0; },
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_int_ok"), { label: "turn start int" });
    const t0 = Date.now();
    await intExec.interrupt("canceled");
    const intRes = await intExec.result;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2500, `协议中止应在宽限内快速退出，实际 ${elapsed}ms`);
    assert.equal(intRes.code, null);
    assert.ok(readJsonLines(logFile).some((e) => e.kind === "rpc" && e.method === "turn/interrupt"));
    assert.ok(spawnedPid > 0);
    assert.throws(() => process.kill(spawnedPid, 0), /ESRCH|EPERM/, "进程必须已退出");

    // 3) 顽固进程忽略 turn/interrupt 与 SIGTERM -> 升级 SIGKILL 且进程确认退出后才释放工作区锁
    const { WorkspaceLockManager } = await import("../src/core/workspace.mjs");
    const lockMgr = new WorkspaceLockManager();
    const lockDir = path.join(homeDir, "ws-lock-target");
    fs.mkdirSync(lockDir, { recursive: true });
    let lockHeldDuringRun = false;
    let processExitedBeforeUnlock = false;
    let stubbornPid = 0;

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ignore_signals", threadId: "thr_stubborn" }));
    const releaseLock = await lockMgr.acquire(lockDir, { mode: "write" });
    lockHeldDuringRun = true;
    const lockWaiter = lockMgr.acquire(lockDir, { mode: "write" }).then((releaseNext) => {
      try {
        process.kill(stubbornPid, 0);
        processExitedBeforeUnlock = false;
      } catch {
        processExitedBeforeUnlock = true;
      }
      releaseNext();
    });

    const stubExec = startExecution({
      taskId: "task_stubborn",
      mode: "codex_app_server",
      steerMode: "native",
      interruptGraceMs: 250,
      killConfirmMs: 1000,
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "stubborn",
        cwd: lockDir,
        env: makeIsolatedEnv(homeDir, binDir),
        interruptGraceMs: 250,
        killConfirmMs: 1000,
        onSpawn: (child) => { stubbornPid = child?.pid || 0; },
      }),
    });
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec" && e.threadId === "thr_stubborn"), { label: "turn start stubborn" });
    await stubExec.interrupt("canceled");
    await stubExec.result;
    releaseLock();
    await lockWaiter;
    assert.equal(lockHeldDuringRun, true);
    assert.ok(stubbornPid > 0);
    assert.equal(processExitedBeforeUnlock, true, "顽固进程必须确认退出后才释放工作区锁");
    assert.throws(() => process.kill(stubbornPid, 0), /ESRCH|EPERM/, "顽固进程在 interrupt 返回时必须已被 SIGKILL 清理");
  } finally {
    cleanupDirs([homeDir]);
  }
});

test("PR6-B 5: 严格 threadId/turnId 隔离、commentary/reasoning 过滤、乱序回放、权威 token 用量、quota 分类与 PR4 留痕开关", async () => {
  const hubDir = mkTmp("ah-255-p6b-5h-");
  const devDir = mkTmp("ah-255-p6b-5d-");
  const homeDir = mkTmp("ah-255-p6b-5home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b5" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b5" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b5", name: "DevP6B5", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

  const makeDaemon = () => new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b5",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir),
    client: devClient,
    heartbeatIntervalMs: 30,
    replayGuardRetryDelaysMs: [5],
    validateWorker: null,
    logger: silentLogger,
  });

  try {
    // 1) 留痕关闭（默认）：仅上报安全整数 counts，零摘录/标题落盘
    saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin, { save_transcript_excerpts: false })]);
    const daemonOff = makeDaemon();
    await daemonOff.syncNow();
    await daemonOff.refreshCapabilities({ reason: "startup" });

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "isolation_and_transcript", threadId: "thr_iso_off" }));
    const tOff = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "IsoOff", input_text: "go" })).tasks[0];
    await daemonOff.executeTask((await devClient.claimTask(tOff.id, { leaseSec: 60 })).task);
    await daemonOff.flushTranscriptUploads();
    const doneOff = rt.store.getTask(tOff.id);
    assert.equal(doneOff.state, "completed");
    assert.equal(doneOff.receipt?.text, "ISOLATED_FINAL_OK");
    // 权威 token 用量覆盖（150/50/200），绝不累加为 250/70/320
    assert.deepEqual(doneOff.receipt?.usage, {
      input_tokens: 150,
      output_tokens: 50,
      total_tokens: 200,
    });
    const offActs = rt.store.listTaskActivities(tOff.id, { limit: 30 });
    assert.equal(offActs.length, 0, "留痕关闭时不得落盘任何过程摘录或标题");
    assert.equal(doneOff.progress?.counts?.commentary_count, 1);
    assert.equal(doneOff.progress?.counts?.todo_completed, 1);
    assert.equal(doneOff.progress?.counts?.todo_total, 2);
    assert.equal(doneOff.progress?.counts?.subagents_started, 1);
    assert.equal(doneOff.progress?.counts?.subagents_completed, 1);
    await daemonOff.stop({ graceMs: 100 });

    // 2) 留痕开启：commentary、turn/plan/updated（含进行中标题）、collabAgentToolCall、subAgentActivity 落盘；reasoning 与 final_answer 绝不泄露
    saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin, { save_transcript_excerpts: true })]);
    const daemonOn = makeDaemon();
    await daemonOn.syncNow();
    await daemonOn.refreshCapabilities({ reason: "startup" });

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "isolation_and_transcript", threadId: "thr_iso_on" }));
    const tOn = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "IsoOn", input_text: "go" })).tasks[0];
    await daemonOn.executeTask((await devClient.claimTask(tOn.id, { leaseSec: 60 })).task);
    await daemonOn.flushTranscriptUploads();
    const doneOn = rt.store.getTask(tOn.id);
    assert.equal(doneOn.state, "completed");
    assert.equal(doneOn.receipt?.text, "ISOLATED_FINAL_OK");
    const onActs = rt.store.listTaskActivities(tOn.id, { limit: 30 });
    const joined = onActs.map((a) => a.body).join("\n");
    assert.ok(joined.includes("正在检查模块依赖关系"), "应包含 commentary 摘录");
    assert.ok(joined.includes("运行验证"), "应包含 turn/plan/updated 当前进行中标题");
    assert.ok(joined.includes("子任务启动"), "应包含 collabAgentToolCall 启动里程碑");
    assert.ok(joined.includes("单测检查子任务"), "应包含 subAgentActivity 完成标题");
    assert.equal(joined.includes("SECRET_REASONING_TOKEN_123"), false, "reasoning 严禁泄露");
    assert.equal(joined.includes("ISOLATED_FINAL_OK"), false, "final_answer 不得混入过程摘录");
    assert.equal(joined.includes("CHILD_POISON"), false);
    assert.equal(joined.includes("OLD_TURN_POISON"), false);
    assert.equal(joined.includes("LATE_POISON"), false);

    // 3) 仅 commentary 无 final_answer -> fail-closed
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "commentary_only", threadId: "thr_cmt_only" }));
    const tCmt = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "CmtOnly", input_text: "go" })).tasks[0];
    await daemonOn.executeTask((await devClient.claimTask(tCmt.id, { leaseSec: 60 })).task);
    assert.equal(rt.store.getTask(tCmt.id).state, "failed");
    assert.equal(String(rt.store.getTask(tCmt.id).error_message || "").includes("COMMENTARY_NOT_FINAL"), false);

    // 4) 无 phase 在 completed 取最后一条；在 failed 绝不升格为回执，且 codexErrorInfo 归类 quota_exhausted
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "unphased_on_complete", threadId: "thr_up_ok" }));
    const tUpOk = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "UpOk", input_text: "go" })).tasks[0];
    await daemonOn.executeTask((await devClient.claimTask(tUpOk.id, { leaseSec: 60 })).task);
    assert.equal(rt.store.getTask(tUpOk.id).state, "completed");
    assert.equal(rt.store.getTask(tUpOk.id).receipt?.text, "UNPHASED_OK");

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "unphased_on_fail", threadId: "thr_up_fail" }));
    const tUpFail = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "UpFail", input_text: "go" })).tasks[0];
    await daemonOn.executeTask((await devClient.claimTask(tUpFail.id, { leaseSec: 60 })).task);
    const failTask = rt.store.getTask(tUpFail.id);
    assert.equal(failTask.state, "failed");
    assert.equal(failTask.receipt?.meta?.error_class || failTask.error_class, "quota_exhausted");
    assert.equal(String(failTask.error_message || "").includes("UNPHASED_SHOULD_NOT_WIN"), false);

    // 5) 乱序通知（先于 turn/start 响应到达）过滤旧 turn 并采纳当前 turn
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "out_of_order_start", threadId: "thr_ooo" }));
    const tOoo = (await owner.dispatchTask({ to: "dev-p6b5--codex", title: "OOO", input_text: "go" })).tasks[0];
    await daemonOn.executeTask((await devClient.claimTask(tOoo.id, { leaseSec: 60 })).task);
    assert.equal(rt.store.getTask(tOoo.id).state, "completed");
    assert.equal(rt.store.getTask(tOoo.id).receipt?.text, "OUT_OF_ORDER_OK");

    await daemonOn.stop({ graceMs: 100 });
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 6: 发送前降级冷执行（含排队纠偏 fallback_to_cold）vs 发送后断线/坏帧/超长行禁回退重跑 + reclaimStale 落 failed", async () => {
  const hubDir = mkTmp("ah-255-p6b-6h-");
  const devDir = mkTmp("ah-255-p6b-6d-");
  const homeDir = mkTmp("ah-255-p6b-6home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b6" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b6" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b6", name: "DevP6B6", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b6",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir),
    client: devClient,
    heartbeatIntervalMs: 30,
    replayGuardRetryDelaysMs: [5],
    validateWorker: null,
    logger: silentLogger,
  });

  try {
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup" });

    // 1) 发送前降级（initialize 失败）+ 冷执行正常完成且支持新 restart 纠偏
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "init_fail", coldWaitForSteer: true }));
    const tFb = (await owner.dispatchTask({ to: "dev-p6b6--codex", title: "Fallback", input_text: "orig" })).tasks[0];
    const execFb = daemon.executeTask((await devClient.claimTask(tFb.id, { leaseSec: 60 })).task);
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "cold_exec"), { label: "cold fallback started" });
    // 降级后发一条新的冷执行纠偏 -> 应走 restart 续跑完成
    await owner.post(`/api/v1/tasks/${tFb.id}/steer`, { text: "COLD_STEER_MARKER" });
    await execFb;
    const fbDone = rt.store.getTask(tFb.id);
    assert.equal(fbDone.state, "completed");
    assert.equal(fbDone.receipt?.text, "COLD_RESTARTED_OK");
    assert.equal(fbDone.progress?.execution_mode, "cold_cli");
    assert.equal(fbDone.progress?.actual_steer_mode, "restart");

    // 2) 直接用延迟 init 失败测试准备期排队纠偏必须结算为 fallback_to_cold 且不转重启
    const logPre = path.join(homeDir, "pre-steer.log");
    const preModeChanges = [];
    const preExec = startExecution({
      taskId: "task_pre_steer",
      mode: "codex_app_server",
      steerMode: "native",
      onModeChange: (ev) => preModeChanges.push(ev),
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "hi",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        coldSteerMode: "restart",
        initTimeoutMs: 120,
        onSpawn: () => fs.writeFileSync(logPre, "spawned"),
      }),
    });
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "init_hang" }));
    const queuedSteerP = preExec.steer("初始化时排队的纠偏", { steerId: "s_pre_1" });
    await assert.rejects(() => preExec.result);
    assert.deepEqual(await queuedSteerP, { delivered: false, status: "failed", reason: "fallback_to_cold" });
    assert.equal(preModeChanges[0].executionMode, "cold_cli");
    assert.equal(preModeChanges[0].actualSteerMode, "restart");

    // 3) 发送 turn/start 后崩溃 / 非法 JSON / 单行超限：绝不回退冷执行重跑，且 retryable=false
    for (const [m, label] of [
      ["crash_after_turn_start", "Crash"],
      ["bad_json_after_turn_start", "BadJson"],
      ["overflow_after_turn_start", "Overflow"],
    ]) {
      fs.writeFileSync(logFile, "");
      fs.writeFileSync(behaviorFile, JSON.stringify({ mode: m, threadId: `thr_${label}` }));
      const t = (await owner.dispatchTask({ to: "dev-p6b6--codex", title: label, input_text: "mutate", max_retries: 2 })).tasks[0];
      const c = (await devClient.claimTask(t.id, { leaseSec: 60 })).task;
      await daemon.executeTask(c);
      const after = rt.store.getTask(t.id);
      assert.equal(after.state, "failed", `${label} 必须落 failed`);
      const evs = readJsonLines(logFile);
      assert.equal(evs.filter((e) => e.kind === "turn_start_exec").length, 1, `${label} 仅执行 1 次`);
      assert.equal(evs.filter((e) => e.kind === "cold_exec").length, 0, `${label} 严禁回退冷执行`);
    }

    // 4) 发送前已 armed 防重放保护后模拟设备失联 -> Hub reclaimStale 直接落 failed，绝不回 submitted
    const tReclaim = (await owner.dispatchTask({ to: "dev-p6b6--codex", title: "ReclaimFail", input_text: "go", max_retries: 3 })).tasks[0];
    const cReclaim = (await devClient.claimTask(tReclaim.id, { leaseSec: 10 })).task;
    await devClient.heartbeat(tReclaim.id, { claimToken: cReclaim.claim_token, leaseSec: 10, replayGuardArm: true, noRetry: true });
    rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 1000, tReclaim.id);
    rt.taskService.reclaimStale();
    assert.equal(rt.store.getTask(tReclaim.id).state, "failed", "已 arm 防重放的任务租约过期后必须直接 failed");
  } finally {
    await daemon.stop({ graceMs: 100 });
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 7: model/list 分页/隐藏过滤/账户切换/失败回退缓存/循环上限 + 5s 巡检不启 CLI", async () => {
  const hubDir = mkTmp("ah-255-p6b-7h-");
  const devDir = mkTmp("ah-255-p6b-7d-");
  const homeDir = mkTmp("ah-255-p6b-7home-");
  const codexHome = path.join(homeDir, ".codex");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "cache-fallback-1", visibility: "list" }] })
  );
  fs.writeFileSync(behaviorFile, JSON.stringify({}));
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b7" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b7" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b7", name: "DevP6B7" });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b7",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir),
    validateWorker: null,
    modelProbeIntervalMs: 0,
    configWatchIntervalMs: 0,
    logger: silentLogger,
  });

  try {
    // 1) 直接分页探测 + 隐藏/非法过滤
    const p1 = await probeCodexAppServerModels({
      bin: codexBin,
      cwd: homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      homeDir,
    });
    assert.equal(p1.ok, true);
    assert.deepEqual(p1.models, ["cx-alpha", "cx-beta"]);
    assert.equal(p1.detected_model, "cx-alpha");
    assert.equal(p1.catalog_mode, "authoritative");
    assert.deepEqual(
      p1.model_catalog.find((m) => m.id === "cx-alpha").thinking_values.map((v) => v.id),
      ["low", "high"]
    );

    // 2) 账户切换覆盖旧目录；再切到空可见账号清除旧目录
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "manual" });
    assert.deepEqual(rt.store.getAgent("dev-p6b7--codex").models, ["cx-alpha", "cx-beta"]);

    fs.writeFileSync(
      behaviorFile,
      JSON.stringify({
        modelPages: [
          { data: [{ id: "acct2-model", model: "acct2-model", displayName: "Acct2", hidden: false, isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null },
        ],
      })
    );
    await daemon.refreshCapabilities({ reason: "remote", forceSync: true });
    assert.deepEqual(rt.store.getAgent("dev-p6b7--codex").models, ["acct2-model"]);
    assert.equal(rt.store.getAgent("dev-p6b7--codex").detected_model, "acct2-model");

    fs.writeFileSync(behaviorFile, JSON.stringify({ modelPages: [{ data: [], nextCursor: null }] }));
    await daemon.refreshCapabilities({ reason: "remote", forceSync: true });
    assert.deepEqual(rt.store.getAgent("dev-p6b7--codex").models, []);

    // 3) 探测失败 / cursor 死循环 -> 优雅回退 models_cache.json
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "model_list_fail" }));
    await daemon.refreshCapabilities({ reason: "manual" });
    assert.deepEqual(rt.store.getAgent("dev-p6b7--codex").models, ["cache-fallback-1"]);

    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "model_list_loop" }));
    const loopRes = await probeCodexAppServerModels({
      bin: codexBin,
      cwd: homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      homeDir,
      maxPages: 3,
    });
    assert.equal(loopRes.ok, false);
    assert.equal(loopRes.reason, "pagination_limit");

    // 4) 5 秒巡检（变更缓存文件）绝不启动 CLI
    fs.writeFileSync(logFile, "");
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "cache-fallback-2", visibility: "list" }] })
    );
    await daemon._flushLocalConfigChanges();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(readTextLines(logFile).length, 0, "5 秒配置巡检严禁启动 codex CLI");
    assert.deepEqual(rt.store.getAgent("dev-p6b7--codex").models, ["cache-fallback-2"]);
  } finally {
    await daemon.stop({ graceMs: 100 });
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 8: AH_NATIVE_CODEX=0 热关仅影响下一轮、旧 Hub/低版本降级能力与双任务并发隔离", async () => {
  const hubDir = mkTmp("ah-255-p6b-8h-");
  const devDir = mkTmp("ah-255-p6b-8d-");
  const homeDir = mkTmp("ah-255-p6b-8home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "wait_for_steer", threadSuffix: "a" }));
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b8" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b8" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b8", name: "DevP6B8", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "dev-p6b8",
    hubUrl: rt.url,
    token: devReg.token,
    homeDir,
    env: makeIsolatedEnv(homeDir, binDir, { LOCAL_FIXTURE: "kept", AH_TEST_PRIVATE: "fixture" }),
    client: devClient,
    heartbeatIntervalMs: 30,
    replayGuardRetryDelaysMs: [5],
    validateWorker: null,
    logger: silentLogger,
  });

  try {
    // 1) 旧 Hub（无 replay_guard）绝不标 native
    const oldDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b8",
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: { syncDevice: async () => ({ ok: true }) },
      validateWorker: null,
      logger: silentLogger,
    });
    await oldDaemon.syncNow();
    assert.equal(oldDaemon._evaluateCodexAppServerSupport(makeBuiltinCodexWorker(codexBin)).ready, false);

    // 2) 低版本 Codex 绝不标 native
    const oldVerDir = path.join(homeDir, "bin-old");
    const oldCodexBin = writeFakeCodexBin(oldVerDir, makeScriptedCodexSource({ logFile, version: "codex-cli 0.179.9" }));
    const oldVerDevDir = mkTmp("ah-255-p6b-8oldv-");
    saveWorkersJson(oldVerDevDir, [makeBuiltinCodexWorker(oldCodexBin)]);
    const oldVerDaemon = new DeviceDaemon({
      configDir: oldVerDevDir,
      deviceId: "dev-p6b8",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, oldVerDir),
      validateWorker: null,
      logger: silentLogger,
    });
    await oldVerDaemon.syncNow();
    await oldVerDaemon.refreshCapabilities({ reason: "startup" });
    assert.equal(rt.store.getAgent("dev-p6b8--codex").metadata.steer_mode, "restart");
    await oldVerDaemon.stop({ graceMs: 100 });
    cleanupDirs([oldVerDevDir]);

    // 3) 恢复标准 0.180.0，校验 resolveDeviceSyncWorkers 内嵌 Hub 设备保留 native 且尊重 AH_NATIVE_CODEX=0
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup" });
    assert.equal(rt.store.getAgent("dev-p6b8--codex").metadata.steer_mode, "native");

    const localResolvedOn = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      configDir: devDir,
      env: makeIsolatedEnv(homeDir, binDir),
      incomingWorkers: [{ key: "codex", metadata: { steer_mode: "native" } }],
    });
    assert.equal(localResolvedOn[0].metadata.steer_mode, "native");

    // 4) 热关 AH_NATIVE_CODEX=0：运行中任务 1 仍走 native app-server 收尾，下一轮任务 2 走 cold_cli + restart
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "wait_for_steer", threadSuffix: "hot" }));
    const t1 = (await owner.dispatchTask({ to: "dev-p6b8--codex", context_id: "ctx_hot_1", title: "Hot1", input_text: "go" })).tasks[0];
    const exec1 = daemon.executeTask((await devClient.claimTask(t1.id, { leaseSec: 60 })).task);
    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "turn_start_exec"), { label: "hot task1 started" });

    patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "0" }, { source: "local", processEnv: makeIsolatedEnv(homeDir, binDir) });
    await daemon._flushLocalConfigChanges();
    assert.equal(rt.store.getAgent("dev-p6b8--codex").metadata.steer_mode, "restart");

    const localResolvedOff = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      configDir: devDir,
      env: makeIsolatedEnv(homeDir, binDir),
      incomingWorkers: [{ key: "codex", metadata: { steer_mode: "native" } }],
    });
    assert.equal(localResolvedOff[0].metadata.steer_mode, "restart");

    // 任务 1 仍可在原 app-server 通道接收原生纠偏并完成
    await owner.post(`/api/v1/tasks/${t1.id}/steer`, { text: "热关后老任务仍原生" });
    await exec1;
    assert.equal(rt.store.getTask(t1.id).receipt?.text, "STEERED_FINAL:热关后老任务仍原生");
    assert.equal(readJsonLines(logFile).find(e => e.kind === "app_server_spawn" && e.taskId === t1.id)?.localEnv, true);

    // 任务 2 在 AH_NATIVE_CODEX=0 下走冷执行
    const t2 = (await owner.dispatchTask({ to: "dev-p6b8--codex", context_id: "ctx_hot_2", title: "Hot2", input_text: "go" })).tasks[0];
    await daemon.executeTask((await devClient.claimTask(t2.id, { leaseSec: 60 })).task);
    assert.equal(rt.store.getTask(t2.id).receipt?.text, "COLD_OK");
    assert.equal(rt.store.getTask(t2.id).progress?.execution_mode, "cold_cli");

    // 5) 重新开启 AH_NATIVE_CODEX=1，验证双任务并发严格隔离
    patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "1" }, { source: "local", processEnv: makeIsolatedEnv(homeDir, binDir) });
    await daemon._flushLocalConfigChanges();
    assert.equal(rt.store.getAgent("dev-p6b8--codex").metadata.steer_mode, "native");

    fs.writeFileSync(logFile, "");
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "wait_for_steer", turnWaitMs: 5000 }));
    const ta = (await owner.dispatchTask({ to: "dev-p6b8--codex", context_id: "ctx_conc_a", title: "ConcA", input_text: "A" })).tasks[0];
    const tb = (await owner.dispatchTask({ to: "dev-p6b8--codex", context_id: "ctx_conc_b", title: "ConcB", input_text: "B" })).tasks[0];
    const execA = daemon.executeTask((await devClient.claimTask(ta.id, { leaseSec: 60 })).task);
    const execB = daemon.executeTask((await devClient.claimTask(tb.id, { leaseSec: 60 })).task);
    await waitFor(() => readJsonLines(logFile).filter((e) => e.kind === "turn_start_exec").length === 2, { label: "both concurrent tasks started" });
    await Promise.all([
      owner.post(`/api/v1/tasks/${ta.id}/steer`, { text: "ONLY_A" }),
      owner.post(`/api/v1/tasks/${tb.id}/steer`, { text: "ONLY_B" }),
    ]);
    await Promise.all([execA, execB]);
    assert.equal(rt.store.getTask(ta.id).receipt?.text, "STEERED_FINAL:ONLY_A");
    assert.equal(rt.store.getTask(tb.id).receipt?.text, "STEERED_FINAL:ONLY_B");
    assert.notEqual(
      rt.store.getTask(ta.id).receipt?.data?.session_id,
      rt.store.getTask(tb.id).receipt?.data?.session_id,
      "双并发任务必须拥有独立 threadId"
    );
  } finally {
    await daemon.stop({ graceMs: 100 });
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 9: 单队列纠偏竞态修复（5ms 极速 preSendFallback 与 initialize 双纠偏 s1/s2 均 fallback_to_cold，冷跑 s3 正常重启）", async () => {
  const hubDir = mkTmp("ah-255-p6b-9h-");
  const devDir = mkTmp("ah-255-p6b-9d-");
  const homeDir = mkTmp("ah-255-p6b-9home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));
  saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin)]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b9" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b9" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b9", name: "DevP6B9", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

  try {
    // 场景 A：codexExec 5ms 极速 preSendFallback 窗口到达单条纠偏 -> 必须结算 fallback_to_cold，绝不转 cold_restart
    let triggerFastFail;
    const daemonA = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b9",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: devClient,
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      codexAppServerTransportFactory: (opts) => ({
        mode: "codex_app_server",
        steerMode: "native",
        start(ctrl) {
          return new Promise((resolve, reject) => {
            triggerFastFail = () => {
              const err = Object.assign(new Error("fast init fail"), { code: "init_failed", preSendFallback: true });
              ctrl.transitionModeBeforeSend("cold_cli", opts.coldSteerMode || "restart", "fallback_to_cold");
              reject(err);
            };
            // 等待测试注入纠偏后再触发 5ms 极速失败窗口，确定性复现旧双队列 40ms 睡眠竞态
            triggerFastFail = () => {
              setTimeout(() => {
                const err = Object.assign(new Error("fast init fail"), { code: "init_failed", preSendFallback: true });
                ctrl.transitionModeBeforeSend("cold_cli", opts.coldSteerMode || "restart", "fallback_to_cold");
                reject(err);
              }, 5);
            };
          });
        },
        steer() {
          return { delivered: false, status: "too_late", reason: "too_late" };
        },
        interrupt() {},
      }),
      logger: silentLogger,
    });
    await daemonA.syncNow();
    await daemonA.refreshCapabilities({ reason: "startup" });

    fs.writeFileSync(behaviorFile, JSON.stringify({ coldWaitForSteer: false }));
    const tA = (await owner.dispatchTask({ to: "dev-p6b9--codex", title: "FastFallback", input_text: "go" })).tasks[0];
    const execA = daemonA.executeTask((await devClient.claimTask(tA.id, { leaseSec: 60 })).task);
    await waitFor(() => typeof triggerFastFail === "function", { timeoutMs: 2000, intervalMs: 2, label: "adapter started" });
    const stA = await owner.post(`/api/v1/tasks/${tA.id}/steer`, { text: "COLD_STEER_MARKER" });
    daemonA._taskControlHooks.get(tA.id).deliverSteers([stA.steer]);
    triggerFastFail();
    await execA;
    const doneA = rt.store.getTask(tA.id);
    assert.equal(doneA.state, "completed");
    assert.equal(doneA.receipt?.text, "COLD_OK", "5ms 窗口排队纠偏绝不得转为 cold_restart");
    assert.equal(doneA.receipt?.data?.steered_via, undefined);
    const actsA = rt.store.listTaskActivities(tA.id, { limit: 20 });
    assert.equal(
      actsA.some((a) => String(a.dedupe_key || "").startsWith("sys:steer_result:") && String(a.body || "").includes("fallback_to_cold")),
      true,
      `预期上报 fallback_to_cold，实际: ${JSON.stringify(actsA.map((a) => [a.dedupe_key, a.body]))}`
    );
    await daemonA.stop({ graceMs: 100 });

    // 场景 B：initialize 期间同时入队双纠偏 s1/s2 遇 preSendFallback -> 均结算 fallback_to_cold（不为 too_late 也不重启）；降级冷跑后再到达 s3 正常走冷重启
    fs.writeFileSync(logFile, "");
    const observedResults = [];
    let releaseInitFail = null;
    const daemonB = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b9",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: {
        ...devClient,
        syncDevice: devClient.syncDevice.bind(devClient),
        claimTask: devClient.claimTask.bind(devClient),
        complete: devClient.complete.bind(devClient),
        fail: devClient.fail.bind(devClient),
        heartbeat: async (id, payload) => {
          if (Array.isArray(payload?.steerResults)) observedResults.push(...payload.steerResults);
          return await devClient.heartbeat(id, payload);
        },
        reportActivity: devClient.reportActivity?.bind(devClient),
      },
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      codexAppServerTransportFactory: (opts) => ({
        mode: "codex_app_server",
        steerMode: "native",
        start(ctrl) {
          return new Promise((resolve, reject) => {
            releaseInitFail = () => {
              const err = Object.assign(new Error("init aborted"), { code: "init_failed", preSendFallback: true });
              ctrl.transitionModeBeforeSend("cold_cli", opts.coldSteerMode || "restart", "fallback_to_cold");
              reject(err);
            };
          });
        },
        steer() {
          return new Promise(() => {});
        },
        interrupt() {},
      }),
      logger: silentLogger,
    });
    await daemonB.syncNow();
    await daemonB.refreshCapabilities({ reason: "startup" });

    fs.writeFileSync(behaviorFile, JSON.stringify({ coldWaitForSteer: true }));
    const tB = (await owner.dispatchTask({ to: "dev-p6b9--codex", title: "DualFallback", input_text: "go" })).tasks[0];
    const execB = daemonB.executeTask((await devClient.claimTask(tB.id, { leaseSec: 60 })).task);
    await waitFor(() => typeof releaseInitFail === "function", { timeoutMs: 2000, intervalMs: 5, label: "init waiting" });

    // 同时入队 s1 和 s2
    const [st1, st2] = await Promise.all([
      owner.post(`/api/v1/tasks/${tB.id}/steer`, { text: "EARLY_1" }),
      owner.post(`/api/v1/tasks/${tB.id}/steer`, { text: "EARLY_2" }),
    ]);
    // 直接通过控制钩子同步注入同一批双纠偏，确定性覆盖双队列并发入队
    daemonB._taskControlHooks.get(tB.id).deliverSteers([st1.steer, st2.steer]);
    releaseInitFail();

    await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "cold_exec"), { label: "cold exec after dual fallback" });
    await waitFor(
      () => observedResults.some((r) => r.steer_id === st1.steer.steer_id) && observedResults.some((r) => r.steer_id === st2.steer.steer_id),
      { label: "s1 and s2 settled" }
    );
    const r1 = observedResults.find((r) => r.steer_id === st1.steer.steer_id);
    const r2 = observedResults.find((r) => r.steer_id === st2.steer.steer_id);
    assert.deepEqual(r1, { steer_id: st1.steer.steer_id, status: "failed", reason: "fallback_to_cold" });
    assert.deepEqual(r2, { steer_id: st2.steer.steer_id, status: "failed", reason: "fallback_to_cold" });
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "cold_exec").length, 1, "s1/s2 不得触发冷重启");

    // 降级为冷执行后再到达的新纠偏 s3 必须正常触发冷重启
    const st3 = await owner.post(`/api/v1/tasks/${tB.id}/steer`, { text: "COLD_STEER_MARKER" });
    await execB;
    const doneB = rt.store.getTask(tB.id);
    assert.equal(doneB.state, "completed");
    assert.equal(doneB.receipt?.text, "COLD_RESTARTED_OK");
    assert.ok(
      doneB.receipt?.data?.steered_via === "restart" || doneB.receipt?.data?.steered_via === "cold_restart",
      `预期 s3 触发冷重启，实际 steered_via=${doneB.receipt?.data?.steered_via}`
    );
    const r3 = observedResults.find((r) => r.steer_id === st3.steer.steer_id);
    assert.equal(r3?.status, "started");
    await daemonB.stop({ graceMs: 100 });
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 10: actual_steer_mode 诚实上报、Hub 白名单校验与热关后路由优先读本轮值", async () => {
  const hubDir = mkTmp("ah-255-p6b-10h-");
  const devDir = mkTmp("ah-255-p6b-10d-");
  const homeDir = mkTmp("ah-255-p6b-10home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b10" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b10" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b10", name: "DevP6B10", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

  try {
    // 1) 热池因 receipt_schema 跳过冷跑：绝不得谎报 actual_steer_mode: "native"
    const fakeWarmPath = path.join(binDir, "warm-worker.mjs");
    fs.writeFileSync(
      fakeWarmPath,
      `
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
    process.exit(0);
  }, 100);
});
`,
      "utf8"
    );
    saveWorkersJson(devDir, [
      {
        key: "warm-skip",
        name: "WarmSkip",
        command: `${shellQuote(process.execPath)} ${shellQuote(fakeWarmPath)}`,
        output_mode: "text",
        warm_protocol: "ndjson-stdio",
        native_steer: true,
        approval_policy: "never",
        timeout_sec: 30,
      },
      makeBuiltinCodexWorker(codexBin),
    ]);
    const observedProgress = [];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b10",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: {
        ...devClient,
        syncDevice: devClient.syncDevice.bind(devClient),
        claimTask: devClient.claimTask.bind(devClient),
        complete: devClient.complete.bind(devClient),
        fail: devClient.fail.bind(devClient),
        heartbeat: async (id, payload) => {
          if (payload?.progress) observedProgress.push({ taskId: id, ...payload.progress });
          return await devClient.heartbeat(id, payload);
        },
        reportActivity: devClient.reportActivity?.bind(devClient),
      },
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      logger: silentLogger,
    });
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup" });

    const tWarmSkip = (await owner.dispatchTask({
      to: "dev-p6b10--warm-skip",
      title: "WarmSkipSchema",
      input_text: "go",
      receipt_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false },
    })).tasks[0];
    await daemon.executeTask((await devClient.claimTask(tWarmSkip.id, { leaseSec: 60 })).task);
    const warmSkipProg = observedProgress.filter((p) => p.taskId === tWarmSkip.id);
    assert.ok(warmSkipProg.length > 0);
    assert.equal(warmSkipProg.some((p) => p.actual_steer_mode === "native"), false, "热池因 receipt_schema 跳过冷跑不得谎报 native");
    assert.equal(warmSkipProg.every((p) => p.execution_mode === "cold_cli" && p.actual_steer_mode === "none"), true);

    // 2) Hub heartbeat 严格丢弃非法 execution_mode / actual_steer_mode
    const tBadMode = (await owner.dispatchTask({ to: "dev-p6b10--codex", title: "BadMode", input_text: "go" })).tasks[0];
    const cBadMode = (await devClient.claimTask(tBadMode.id, { leaseSec: 60 })).task;
    await devClient.heartbeat(tBadMode.id, {
      claimToken: cBadMode.claim_token,
      leaseSec: 60,
      progress: {
        stage: "running",
        execution_mode: "BAD_MODE_sk-secret-123",
        actual_steer_mode: "INVALID_STEER_MODE",
      },
    });
    const afterBad = rt.store.getTask(tBadMode.id);
    assert.equal(afterBad.progress?.execution_mode, undefined);
    assert.equal(afterBad.progress?.actual_steer_mode, undefined);

    // 合法值归一为小写白名单值
    await devClient.heartbeat(tBadMode.id, {
      claimToken: cBadMode.claim_token,
      leaseSec: 60,
      progress: {
        stage: "running",
        execution_mode: "CODEX_APP_SERVER",
        actual_steer_mode: "NATIVE",
      },
    });
    const afterGood = rt.store.getTask(tBadMode.id);
    assert.equal(afterGood.progress?.execution_mode, "codex_app_server");
    assert.equal(afterGood.progress?.actual_steer_mode, "native");

    // 3) 热关 AH_NATIVE_CODEX=0 后，在途旧任务 sendTaskInstruction 仍按本轮 actual_steer_mode="native" 走 native_steer
    patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "0" }, { source: "local", processEnv: makeIsolatedEnv(homeDir, binDir) });
    await daemon._flushLocalConfigChanges();
    assert.equal(rt.store.getAgent("dev-p6b10--codex").metadata.steer_mode, "restart");

    const instRes = await owner.post(`/api/v1/tasks/${tBadMode.id}/instructions`, { text: "热关后依然走原生纠偏" });
    assert.equal(instRes.channel, "native_steer");
    assert.equal(instRes.steer_mode, "native");

    // 4) 降级 actual_steer_mode="none" 后，steerTask 拒绝写入幽灵 pending_steers
    const tDown = (await owner.dispatchTask({ to: "dev-p6b10--codex", title: "DownNone", input_text: "go" })).tasks[0];
    const cDown = (await devClient.claimTask(tDown.id, { leaseSec: 60 })).task;
    await devClient.heartbeat(tDown.id, {
      claimToken: cDown.claim_token,
      leaseSec: 60,
      progress: { stage: "running", execution_mode: "cold_cli", actual_steer_mode: "none" },
    });
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${tDown.id}/steer`, { text: "不应写入" }),
      (err) => err?.status === 400 && err?.code === "steer_not_supported"
    );
    assert.equal(rt.store.getTask(tDown.id).progress?.pending_steers, undefined);

    await daemon.stop({ graceMs: 100 });
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});

test("PR6-B 11: preTurnBufferOverflow 立即中止（不等 30s 超时且 0 次冷回退）与 POSIX 孙进程组清理", async () => {
  const homeDir = mkTmp("ah-255-p6b-11home-");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile }));

  try {
    // 1) turn/start 响应前涌入 >512 条通知 + timeoutSec: 30 -> 必须在 <2s 内快速失败中止，0 次冷回退
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "pre_turn_flood", threadId: "thr_flood" }));
    const t0 = Date.now();
    const floodExec = startExecution({
      taskId: "task_flood",
      mode: "codex_app_server",
      steerMode: "native",
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "flood test",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        timeoutSec: 30,
      }),
    });
    const floodRes = await floodExec.result;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `preTurnBufferOverflow 必须快速中止（<2s），实际 ${elapsed}ms`);
    assert.equal(floodRes.code, 1);
    assert.equal(floodRes.timedOut, false);
    assert.equal(floodRes.parsed?.isError, true);
    assert.equal(floodRes.writeAttempted, true);
    assert.ok(String(floodRes.parsed?.text || "").includes("缓冲溢出"));
    assert.equal(readJsonLines(logFile).filter((e) => e.kind === "cold_exec").length, 0);

    // 2) POSIX 孙进程占管道且忽略 SIGTERM：主进程已退出后 interrupt() 必须向进程组补发 SIGTERM -> SIGKILL 清理孙进程
    if (process.platform !== "win32") {
      fs.writeFileSync(logFile, "");
      fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "grandchild_hold_stdio", threadId: "thr_gc" }));
      const gcExec = startExecution({
        taskId: "task_gc",
        mode: "codex_app_server",
        steerMode: "native",
        interruptGraceMs: 250,
        killConfirmMs: 600,
        adapter: createCodexAppServerAdapter({
          bin: codexBin,
          policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
          promptText: "gc test",
          cwd: homeDir,
          env: makeIsolatedEnv(homeDir, binDir),
          interruptGraceMs: 250,
          killConfirmMs: 600,
        }),
      });
      await waitFor(() => readJsonLines(logFile).some((e) => e.kind === "grandchild_spawned"), { label: "grandchild spawned" });
      const gcPid = readJsonLines(logFile).find((e) => e.kind === "grandchild_spawned").grandchildPid;
      assert.ok(gcPid > 0);
      // 等待父进程自行退出但孙进程仍占住管道
      await new Promise((r) => setTimeout(r, 120));
      await gcExec.interrupt("canceled");
      await gcExec.result;
      await waitFor(
        () => {
          try {
            process.kill(gcPid, 0);
            return false;
          } catch (err) {
            return err?.code === "ESRCH" || err?.code === "EPERM";
          }
        },
        { timeoutMs: 2000, label: `grandchild ${gcPid} exited` }
      );
    }
  } finally {
    cleanupDirs([homeDir]);
  }
});

test("PR6-B 12: P2 加固（低版本跳过 model/list、AH_NATIVE_CODEX 0->1 自动探测版本、里程碑节流与 taint 清零、准备期边界）", async () => {
  const hubDir = mkTmp("ah-255-p6b-12h-");
  const devDir = mkTmp("ah-255-p6b-12d-");
  const homeDir = mkTmp("ah-255-p6b-12home-");
  const codexHome = path.join(homeDir, ".codex");
  const binDir = path.join(homeDir, "bin");
  const logFile = path.join(homeDir, "codex.log");
  const behaviorFile = path.join(homeDir, "behavior.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "cache-only-model", visibility: "list" }] })
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_p6b12" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "owner_p6b12" });
  const devReg = await owner.post("/api/v1/devices", { id: "dev-p6b12", name: "DevP6B12", max_concurrent: 2 });
  const devClient = new GatewayClient(rt.url, { token: devReg.token, heartbeatRetryDelaysMs: [5] });

  try {
    // 1) P2-2：低版本 Codex (0.179.9) 显式刷新必须跳过 probeCodexAppServerModelsFn 回退缓存
    const oldBinDir = path.join(homeDir, "bin-old");
    const oldCodexBin = writeFakeCodexBin(oldBinDir, makeScriptedCodexSource({ logFile, version: "codex-cli 0.179.9" }));
    const oldDevDir = mkTmp("ah-255-p6b-12old-");
    saveWorkersJson(oldDevDir, [makeBuiltinCodexWorker(oldCodexBin)]);
    let appServerModelProbeCalls = 0;
    const oldDaemon = new DeviceDaemon({
      configDir: oldDevDir,
      deviceId: "dev-p6b12",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, oldBinDir),
      probeCodexAppServerModelsFn: async () => {
        appServerModelProbeCalls += 1;
        return { ok: true, models: ["should-not-use"], model_catalog: [{ id: "should-not-use" }], authoritative: true, catalog_mode: "authoritative" };
      },
      validateWorker: null,
      logger: silentLogger,
    });
    await oldDaemon.syncNow();
    await oldDaemon.refreshCapabilities({ reason: "manual", forceSync: true });
    assert.equal(appServerModelProbeCalls, 0, "低版本 Codex 显式刷新不得启动 app-server 探测 model/list");
    assert.deepEqual(rt.store.getAgent("dev-p6b12--codex").models, ["cache-only-model"]);
    await oldDaemon.stop({ graceMs: 100 });
    cleanupDirs([oldDevDir]);

    // 2) P2-4：从 AH_NATIVE_CODEX=0 启动，热开为 1 后自动触发版本探测并升格 native（无需手动 refreshCapabilities）
    const codexBin = writeFakeCodexBin(binDir, makeScriptedCodexSource({ logFile, behaviorFile, version: "codex-cli 0.180.0" }));
    saveWorkersJson(devDir, [makeBuiltinCodexWorker(codexBin, { save_transcript_excerpts: true })]);
    patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "0" }, { source: "local", processEnv: makeIsolatedEnv(homeDir, binDir) });
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b12",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: devClient,
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      logger: silentLogger,
    });
    await daemon.syncNow();
    await daemon.refreshCapabilities({ reason: "startup" });
    assert.equal(rt.store.getAgent("dev-p6b12--codex").metadata.steer_mode, "restart");

    patchNodeAppEnv(devDir, { AH_NATIVE_CODEX: "1" }, { source: "local", processEnv: makeIsolatedEnv(homeDir, binDir) });
    await daemon._flushLocalConfigChanges();
    await waitFor(
      () => rt.store.getAgent("dev-p6b12--codex").metadata.steer_mode === "native",
      { timeoutMs: 4000, intervalMs: 25, label: "auto promoted native after AH_NATIVE_CODEX=1" }
    );

    // 3) P2-5：onPlanUpdate / onSubagentActivity 遵循 RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS (10) 上限，且 tainted 清零 codexExtraCounts
    let workingMilestoneTotal = 0;
    const observedCounts = [];
    const daemonMs = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b12",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: {
        ...devClient,
        syncDevice: devClient.syncDevice.bind(devClient),
        claimTask: devClient.claimTask.bind(devClient),
        complete: devClient.complete.bind(devClient),
        fail: devClient.fail.bind(devClient),
        heartbeat: async (id, payload) => {
          if (payload?.progress && Object.prototype.hasOwnProperty.call(payload.progress, "counts")) {
            observedCounts.push({ taskId: id, counts: payload.progress.counts });
          }
          return await devClient.heartbeat(id, payload);
        },
        submitTranscriptExcerpts: async (_taskId, payload) => {
          if (payload?.phase === "working" && Array.isArray(payload.items)) {
            workingMilestoneTotal += payload.items.length;
          }
          return { ok: true, accepted: payload?.items?.length || 0 };
        },
      },
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      codexAppServerTransportFactory: (opts) => ({
        mode: "codex_app_server",
        steerMode: "native",
        start(ctrl) {
          ctrl.markBusinessSendAttempted();
          for (let i = 1; i <= 7; i += 1) {
            opts.onPlanUpdate({ completed: i - 1, total: 7, activeTitle: `步骤 ${i}`, sig: `sig_${i}`, changed: true, sourceTime: "" });
          }
          for (let i = 1; i <= 6; i += 1) {
            opts.onSubagentActivity({ id: `sub_${i}`, status: "started", title: `子任务 ${i}`, sourceTime: "" });
          }
          // 先让心跳上报一次非空 counts，再触发 mixedProtocol taint，最后等待心跳确认 counts 被清零为 null
          return new Promise((resolve) => {
            setTimeout(() => {
              opts.onTranscriptEvent({ type: "item.completed", item: { id: "m", type: "agent_message", phase: "commentary", text: "污染" } }, { mixedProtocol: true });
            }, 55);
            setTimeout(() => {
              resolve({
                code: 0,
                signal: null,
                timedOut: false,
                stdout: "",
                stderr: "",
                sessionId: "thr_ms",
                protocol: "codex-app-server",
                parsed: {
                  structured: true,
                  hasFinalResult: true,
                  hasExtractedText: true,
                  text: "DONE_TAINTED",
                  stageText: "",
                  sessionId: "thr_ms",
                  runId: "turn_ms",
                  actualModel: "cx-alpha",
                  usage: null,
                  isError: false,
                  needsInput: false,
                  sawTool: false,
                  errorMeta: null,
                  lineOverflow: false,
                  corruptJsonl: false,
                  invalidJsonl: false,
                  invalidJson: false,
                  mixedProtocol: true,
                  lateFinalAnswer: false,
                },
              });
            }, 140);
          });
        },
        steer() { return { delivered: false, status: "too_late", reason: "too_late" }; },
        interrupt() {},
      }),
      logger: silentLogger,
    });
    await daemonMs.syncNow();
    await daemonMs.refreshCapabilities({ reason: "startup" });
    const tMs = (await owner.dispatchTask({ to: "dev-p6b12--codex", title: "MilestoneCap", input_text: "go" })).tasks[0];
    await daemonMs.executeTask((await devClient.claimTask(tMs.id, { leaseSec: 60 })).task);
    await daemonMs.flushTranscriptUploads();
    assert.equal(
      workingMilestoneTotal,
      RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS,
      `单轮工作态里程碑上限应为 ${RUNTIME_TRANSCRIPT_WORKING_MAX_ITEMS}，实际 ${workingMilestoneTotal}`
    );
    const taskCountEntries = observedCounts.filter((c) => c.taskId === tMs.id);
    assert.ok(taskCountEntries.some((c) => c.counts && c.counts.todo_total === 7), "taint 前应曾上报 todo_total=7");
    assert.equal(taskCountEntries.at(-1)?.counts, null, "stream tainted 后 counts 必须清零为 null");
    await daemonMs.stop({ graceMs: 100 });

    // 4) P2-6a：同步 spawn 抛错走 maybeFallbackBeforeSend（同步切 cold_cli 并以 fallback_to_cold 结算已排队纠偏）
    const spawnModeChanges = [];
    const spawnFailExec = startExecution({
      taskId: "task_spawn_fail",
      mode: "codex_app_server",
      steerMode: "native",
      onModeChange: (ev) => spawnModeChanges.push(ev),
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        cwd: `${homeDir}\0invalid`,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "hi",
        env: makeIsolatedEnv(homeDir, binDir),
        coldSteerMode: "restart",
      }),
    });
    await assert.rejects(() => spawnFailExec.result, (err) => err?.preSendFallback === true);
    assert.deepEqual(spawnModeChanges[0], {
      executionMode: "cold_cli",
      actualSteerMode: "restart",
      previousMode: "codex_app_server",
      previousSteerMode: "native",
      reason: "fallback_to_cold",
    });

    // 通过 DeviceDaemon 验证：极早期 preExecSteerQueue 中的纠偏遇同步 spawn 抛错时必须结算为 fallback_to_cold
    const observedSpawnSteers = [];
    const daemonSpawn = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dev-p6b12",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: makeIsolatedEnv(homeDir, binDir),
      client: {
        ...devClient,
        syncDevice: devClient.syncDevice.bind(devClient),
        claimTask: devClient.claimTask.bind(devClient),
        complete: devClient.complete.bind(devClient),
        fail: devClient.fail.bind(devClient),
        heartbeat: async (id, payload) => {
          if (Array.isArray(payload?.steerResults)) observedSpawnSteers.push(...payload.steerResults);
          return await devClient.heartbeat(id, payload);
        },
        reportActivity: devClient.reportActivity?.bind(devClient),
      },
      heartbeatIntervalMs: 30,
      replayGuardRetryDelaysMs: [5],
      validateWorker: null,
      codexAppServerTransportFactory: (opts) => createCodexAppServerAdapter({
        ...opts,
        cwd: `${homeDir}\0invalid`,
      }),
      logger: silentLogger,
    });
    await daemonSpawn.syncNow();
    await daemonSpawn.refreshCapabilities({ reason: "startup" });
    const origPrepare = daemonSpawn._prepareRunDir.bind(daemonSpawn);
    let injectedPreSteer = null;
    daemonSpawn._prepareRunDir = async (t, o) => {
      const prepared = await origPrepare(t, o);
      const stPre = await owner.post(`/api/v1/tasks/${t.id}/steer`, { text: "EARLY_BEFORE_SPAWN" });
      injectedPreSteer = stPre.steer;
      daemonSpawn._taskControlHooks.get(t.id).deliverSteers([stPre.steer]);
      return prepared;
    };
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "ok", coldWaitForSteer: false }));
    const tSpawnPre = (await owner.dispatchTask({ to: "dev-p6b12--codex", title: "SyncSpawnPreSteer", input_text: "go" })).tasks[0];
    await daemonSpawn.executeTask((await devClient.claimTask(tSpawnPre.id, { leaseSec: 60 })).task);
    assert.ok(injectedPreSteer);
    assert.deepEqual(
      observedSpawnSteers.find((r) => r.steer_id === injectedPreSteer.steer_id),
      { steer_id: injectedPreSteer.steer_id, status: "failed", reason: "fallback_to_cold" }
    );
    await daemonSpawn.stop({ graceMs: 100 });

    // 5) P2-6b：thread/start 前已出现 protocolError -> confirmReplayGuard 前短路 preSendFallback，0 次调用 confirmReplayGuard
    fs.writeFileSync(behaviorFile, JSON.stringify({ mode: "corrupt_before_thread_response", threadId: "thr_corrupt_pre_guard" }));
    let guardCalls = 0;
    const preGuardModeChanges = [];
    const exitPreGuardExec = startExecution({
      taskId: "task_exit_pre_guard",
      mode: "codex_app_server",
      steerMode: "native",
      onModeChange: (ev) => preGuardModeChanges.push(ev),
      adapter: createCodexAppServerAdapter({
        bin: codexBin,
        policy: { supported: true, sandbox: "danger-full-access", approvalPolicy: "never" },
        promptText: "hi",
        cwd: homeDir,
        env: makeIsolatedEnv(homeDir, binDir),
        coldSteerMode: "restart",
        confirmReplayGuard: async () => {
          guardCalls += 1;
        },
      }),
    });
    await assert.rejects(
      () => exitPreGuardExec.result,
      (err) => err?.preSendFallback === true
    );
    assert.equal(guardCalls, 0, "thread/start 后已发生 protocolError 时不得再调用 confirmReplayGuard");
    assert.equal(preGuardModeChanges[0]?.executionMode, "cold_cli");
    await daemon.stop({ graceMs: 100 });
  } finally {
    await rt.stop();
    cleanupDirs([hubDir, devDir, homeDir]);
  }
});
