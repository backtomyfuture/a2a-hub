// 持久化热 Worker 进程池与流式进度解析（Tier A 热池 + 崩溃/不兼容无缝回退 Tier B）。
// 支持 ndjson-stdio（自定义长驻 Worker）与 claude-stream-json（Claude Code 持久化流模式），
// 消除高频多轮任务每次冷启动 Node/CLI 的 0.5-3 秒开销，同时保证零孤儿进程与故障自愈。

import crypto from "node:crypto";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { expandCommandHomeTokens, resolveSpecBinary, resolveWorkerCliSpec } from "./cli-catalog.mjs";
import { buildProcEnv, buildSpawnSpec, createLineStreamer, formatSpawnError, splitCommandLine } from "./proc.mjs";
import { buildWorkerThinkingCommand, classifyStreamEvent, createEventStreamState } from "./receipt.mjs";
import { shellQuote } from "./thinking.mjs";

const REAPER_CAP_MS = 30_000;
const ENTRY_KILL_GRACE_MS = 800;
export const WARM_STDOUT_MAX_LINE_BYTES = 4 * 1024 * 1024;

function tryParseJsonObj(line) {
  const s = String(line || "").trim();
  if (!s || s[0] !== "{") return null;
  try {
    const obj = JSON.parse(s);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

// 增量解析单行 JSONL/NDJSON：复用 receipt.mjs 的共享事件判定，保持既有返回结构兼容（避免额外键影响测试）。
export function extractStreamProgressHint(line) {
  const classified = classifyStreamEvent(line);
  if (!classified) return null;
  const { sessionId, runId, progress } = classified;
  if (!sessionId && !runId && !progress) return null;
  return { sessionId, ...(runId ? { runId } : {}), progress };
}

export function killEntryProcess(
  child,
  sig = "SIGTERM",
  { exited = false, platform = process.platform, execFileFn = execFile } = {}
) {
  if (!child?.pid) return false;
  const alreadyExited = Boolean(exited || child.exitCode !== null || child.signalCode !== null);
  if (platform === "win32") {
    // Windows 无 POSIX 进程组且 PID 复用积极；主进程已退出后不再按旧 PID 调 taskkill，
    // 避免清不掉孙进程还误杀新复用同 PID 的无关进程树（与 proc.mjs 守卫对齐）。
    if (alreadyExited) return false;
    try {
      execFileFn(
        "taskkill",
        ["/pid", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 4000 },
        (err) => {
          if (err) {
            try { child.kill(sig); } catch {}
          }
        }
      );
      return true;
    } catch {
      try { child.kill(sig); } catch {}
      return true;
    }
  }
  try {
    process.kill(-child.pid, sig);
    return true;
  } catch {
    if (!alreadyExited) {
      try {
        child.kill(sig);
        return true;
      } catch {}
    }
    return false;
  }
}

// Claude stream-json 双向帧编解码与命令构造（与 claude-stream-transport.mjs 共享，零副作用）。
export function encodeClaudeUserFrame(text) {
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content: String(text ?? "") },
    }) + "\n"
  );
}

export function encodeClaudeInterruptFrame(requestId) {
  return (
    JSON.stringify({
      type: "control_request",
      request_id: String(requestId ?? ""),
      request: { subtype: "interrupt" },
    }) + "\n"
  );
}

export function parseClaudeControlResponse(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || obj.type !== "control_response") {
    return null;
  }
  const resp =
    obj.response && typeof obj.response === "object" && !Array.isArray(obj.response)
      ? obj.response
      : {};
  const rawReqId = resp.request_id ?? obj.request_id ?? "";
  const requestId =
    typeof rawReqId === "string" || typeof rawReqId === "number" ? String(rawReqId).trim() : "";
  const subtype = typeof resp.subtype === "string" ? resp.subtype.trim().toLowerCase() : "";
  const ok = subtype === "success";
  const rawErr = resp.error ?? obj.error;
  let errorMessage = "";
  if (typeof rawErr === "string") {
    errorMessage = rawErr.trim();
  } else if (rawErr && typeof rawErr === "object" && typeof rawErr.message === "string") {
    errorMessage = rawErr.message.trim();
  }
  return { requestId, subtype, ok, errorMessage };
}

const CLAUDE_PLACEHOLDER_TOKEN_RE = /^\{(?:prompt|prompt_file|session|model_args|thinking_args|schema_args|model|cwd)\}$/;
const WIN32_UNSAFE_STREAM_SCHEMA_RE = /[\\&|^<>%!\r\n]/;

export function buildClaudeStreamCommand({
  worker,
  commandTemplate = "",
  model = "",
  thinkingLevel = "",
  sessionId = "",
  schemaJson = "",
  cwd: _cwd = "",
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const rawTpl = String(commandTemplate || worker?.warm_command || worker?.command || "").trim();
  if (!rawTpl) return "";

  const spec = resolveWorkerCliSpec(worker);
  let expandedTpl = expandCommandHomeTokens(rawTpl, {
    homeDir,
    platform,
    env,
    specKey: worker?.platform || worker?.key || "",
  });
  if (expandedTpl.includes("{bin}")) {
    const resolvedBin = (spec && resolveSpecBinary(spec)) || spec?.bin || worker?.key || "";
    if (!resolvedBin) return "";
    expandedTpl = expandedTpl.replace(/\{bin\}/g, () => shellQuote(resolvedBin, platform));
  }

  const tokens = splitCommandLine(expandedTpl);
  if (!tokens.length) return "";
  const bin = tokens[0];
  // 若启动器形如 `node /path/to/cli.mjs ...`（含测试替身与 Windows .cmd 解包），保留紧随的入口脚本，再追加流式参数
  const hasEntryScript = tokens.length > 1 && /\.(?:[cm]?js)$/i.test(tokens[1]) && !tokens[1].startsWith("-");
  const prefixTokens = hasEntryScript ? [bin, tokens[1]] : [bin];
  const startIdx = hasEntryScript ? 2 : 1;
  const cleanSchemaJson =
    typeof schemaJson === "string"
      ? schemaJson.trim()
      : schemaJson && typeof schemaJson === "object" && !Array.isArray(schemaJson)
        ? JSON.stringify(schemaJson)
        : "";
  const skipWithValue = new Set([
    "--output-format",
    "--input-format",
    "--resume",
    "-r",
    "--model",
    "-m",
    "--effort",
    "-p",
    "--print",
    ...(cleanSchemaJson ? ["--json-schema"] : []),
  ]);
  const safeArgs = [];
  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || CLAUDE_PLACEHOLDER_TOKEN_RE.test(tok)) {
      continue;
    }
    if (tok === "-p" || tok === "--print" || tok === "--verbose") continue;
    if (
      tok.startsWith("--output-format=") ||
      tok.startsWith("--input-format=") ||
      tok.startsWith("--resume=") ||
      tok.startsWith("--model=") ||
      tok.startsWith("--effort=") ||
      (cleanSchemaJson && tok.startsWith("--json-schema="))
    ) {
      continue;
    }
    if (skipWithValue.has(tok)) {
      // -p/--print 可能是布尔旗标，仅当下一个不是占位符或无紧跟值时才判断
      if (tok !== "-p" && tok !== "--print" && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    safeArgs.push(tok);
  }
  const finalArgs = [
    ...prefixTokens,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    ...safeArgs,
  ];
  if (model) {
    const mf = String(worker?.model_flag || spec?.modelFlag || "--model").trim() || "--model";
    finalArgs.push(mf, model);
  }
  if (thinkingLevel) {
    // 严格透传思考等级校验异常，绝不静默吞掉不受支持的模型/档位配置
    const built = buildWorkerThinkingCommand({ worker, model, thinkingLevel, resume: false });
    if (built.args) {
      for (const p of splitCommandLine(built.args)) finalArgs.push(p);
    }
  }
  if (cleanSchemaJson) {
    const maxBytes = platform === "win32" ? 2048 : 8192;
    const byteLen = Buffer.byteLength(cleanSchemaJson, "utf8");
    const win32Unsafe = platform === "win32" && WIN32_UNSAFE_STREAM_SCHEMA_RE.test(cleanSchemaJson);
    if (byteLen <= maxBytes && !win32Unsafe) {
      finalArgs.push("--json-schema", cleanSchemaJson);
    }
  }
  if (sessionId) {
    finalArgs.push("--resume", String(sessionId).trim());
  }
  return finalArgs.map((a) => shellQuote(a, platform)).join(" ");
}

// 从 worker 命令模板提取安全的基础可执行文件与透传旗标，构造持久化进程启动命令。
function buildWarmCommandString({ protocol, worker, model = "", thinkingLevel = "", sessionId = "", cwd = "", homeDir = os.homedir(), env = process.env }) {
  const rawTpl = String(worker?.warm_command || worker?.command || "").trim();
  if (!rawTpl) return "";

  if (protocol === "ndjson-stdio") {
    const spec = resolveWorkerCliSpec(worker);
    let expandedTpl = expandCommandHomeTokens(rawTpl, {
      homeDir,
      env,
      specKey: worker?.platform || worker?.key || "",
    });
    if (expandedTpl.includes("{bin}")) {
      const resolvedBin = (spec && resolveSpecBinary(spec)) || spec?.bin || worker?.key || "";
      if (!resolvedBin) return "";
      expandedTpl = expandedTpl.replace(/\{bin\}/g, () => shellQuote(resolvedBin));
    }
    // 剥离一次性运行占位符；保留 {model}/{cwd}（如模板显式使用了它们）。
    return expandedTpl
      .replace(/\{prompt_file\}|\{prompt\}|\{session\}|\{model_args\}|\{thinking_args\}|\{schema_args\}/g, "")
      .replace(/\{model\}/g, () => (model ? shellQuote(model) : ""))
      .replace(/\{cwd\}/g, () => (cwd ? shellQuote(cwd) : ""))
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  if (protocol === "claude-stream-json") {
    return buildClaudeStreamCommand({ worker, model, thinkingLevel, sessionId, cwd, homeDir, env });
  }

  return "";
}

export class WarmWorkerPool {
  constructor({
    maxWarmWorkers = 4,
    idleTtlMs = 5 * 60_000,
    enabled = undefined,
    env = process.env,
    logger = console,
  } = {}) {
    this.maxWarmWorkers = Math.max(1, Math.trunc(Number(maxWarmWorkers) || 4));
    this.idleTtlMs = Math.max(500, Number(idleTtlMs) || 5 * 60_000);
    this.enabled = enabled !== undefined ? Boolean(enabled) : String(env?.AH_WARM_WORKERS ?? "1").trim() !== "0";
    this.env = env && typeof env === "object" ? env : process.env;
    this.logger = logger;
    this._entries = new Map(); // poolKey -> entry
    this._reaperTimer = null;
    this._stopped = false;
  }

  stats() {
    let active = 0;
    let idle = 0;
    const keys = [];
    for (const [k, e] of this._entries) {
      keys.push(k);
      if (e.active) active += 1;
      else idle += 1;
    }
    return { size: this._entries.size, active, idle, keys };
  }

  _ensureReaper() {
    if (this._reaperTimer || this._stopped) return;
    const intervalMs = Math.min(REAPER_CAP_MS, Math.max(500, Math.floor(this.idleTtlMs / 2)));
    this._reaperTimer = setInterval(() => this._reapIdle(), intervalMs);
    if (typeof this._reaperTimer.unref === "function") this._reaperTimer.unref();
  }

  _reapIdle(now = Date.now()) {
    for (const [key, entry] of this._entries) {
      if (entry.active) continue;
      if (now - entry.lastUsedAt >= this.idleTtlMs) {
        this._evictEntry(key, "idle_ttl");
      }
    }
  }

  _evictLruIdle() {
    let oldestKey = "";
    let oldestTime = Infinity;
    for (const [key, entry] of this._entries) {
      if (entry.active) continue;
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) return false;
    this._evictEntry(oldestKey, "lru_evict");
    return true;
  }

  _evictEntry(key, reason = "evict") {
    const entry = this._entries.get(key);
    if (!entry) return;
    this._entries.delete(key);
    entry.disposed = true;
    this._terminateEntryChild(entry, reason);
  }

  _terminateEntryChild(entry, reason = "dispose") {
    if (!entry || entry.terminated) return;
    entry.terminated = true;
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = null;
    }
    const child = entry.child;
    if (!child) return;

    if (entry.currentTurn && !entry.currentTurn.settled) {
      entry.currentTurn.onTransportFailure(reason);
    }

    try { child.stdin?.end(); } catch {}
    if (!entry.exited) {
      killEntryProcess(child, "SIGTERM", { exited: entry.exited });
      const forceTimer = setTimeout(() => {
        if (!entry.exited) {
          killEntryProcess(child, "SIGKILL", { exited: entry.exited });
          for (const s of [child.stdin, child.stdout, child.stderr]) {
            try { s?.destroy(); } catch {}
          }
        }
      }, ENTRY_KILL_GRACE_MS);
      if (typeof forceTimer.unref === "function") forceTimer.unref();
      entry.forceTimer = forceTimer;
    }
  }

  // 按 (workerKey, contextId) 精准驱逐绑定上下文的有状态热进程（供 stale_session 重建会话时同步清理）。
  evictByContext(workerKey, contextId, reason = "stale_session") {
    const cleanWorkerKey = String(workerKey || "").trim();
    const cleanContextId = String(contextId || "").trim();
    if (!cleanWorkerKey || !cleanContextId) return 0;
    let evicted = 0;
    for (const [key, entry] of [...this._entries.entries()]) {
      if (entry.workerKey === cleanWorkerKey && entry.contextId === cleanContextId) {
        this._evictEntry(key, reason);
        evicted += 1;
      }
    }
    return evicted;
  }

  // 按 workerKey 精准驱逐该 Worker 的全部热进程（供单工具授权变更或撤权时失效旧进程，不影响其他工具）。
  evictByWorker(workerKey, reason = "grant_changed") {
    const cleanWorkerKey = String(workerKey || "").trim();
    if (!cleanWorkerKey) return 0;
    let evicted = 0;
    for (const [key, entry] of [...this._entries.entries()]) {
      if (entry.workerKey === cleanWorkerKey) {
        this._evictEntry(key, reason);
        evicted += 1;
      }
    }
    return evicted;
  }

  _spawnEntry({ poolKey, protocol, workerKey = "", contextId = "", command, cwd, extraEnv }) {
    // 持久化热进程会在多轮任务间复用，严禁把首单的任务级临时环境变量（AH_TASK_ID/AH_CONTEXT_ID/AH_RUN_DIR）固化进子进程 env。
    const persistentExtraEnv = extraEnv && typeof extraEnv === "object" ? { ...extraEnv } : {};
    delete persistentExtraEnv.AH_TASK_ID;
    delete persistentExtraEnv.AH_CONTEXT_ID;
    delete persistentExtraEnv.AH_RUN_DIR;
    const mergedEnv = buildProcEnv(
      { ...this.env, ...persistentExtraEnv },
      process.platform
    );
    const spec = buildSpawnSpec(command, {
      cwd: cwd || os.homedir(),
      env: mergedEnv,
      platform: process.platform,
      directPosix: true,
    });
    let child;
    try {
      child = spec.args === null ? spawn(spec.file, spec.options) : spawn(spec.file, spec.args, spec.options);
    } catch (err) {
      return { error: formatSpawnError(err, spec, { platform: process.platform, env: mergedEnv }) };
    }

    const entry = {
      poolKey,
      protocol,
      workerKey: String(workerKey || "").trim(),
      contextId: String(contextId || "").trim(),
      child,
      pid: child.pid,
      active: false,
      disposed: false,
      terminated: false,
      exited: false,
      closed: false,
      downSettled: false,
      hadPreviousBusiness: false,
      exitCode: null,
      exitSignal: null,
      lastUsedAt: Date.now(),
      turnChain: Promise.resolve(),
      currentTurn: null,
      stderrTail: [],
      forceTimer: null,
      drainTimer: null,
    };

    const outStreamer = createLineStreamer(
      (line, meta) => {
        if (entry.currentTurn) {
          entry.currentTurn.handleStdoutLine(line, meta);
        }
      },
      {
        maxLineBytes: WARM_STDOUT_MAX_LINE_BYTES,
        onOverflow: () => {
          if (entry.currentTurn) {
            entry.currentTurn.markStdoutOverflow();
          }
        },
      }
    );
    const errStreamer = createLineStreamer(
      (line) => {
        if (line) {
          entry.stderrTail.push(line.slice(0, 2048));
          if (entry.stderrTail.length > 50) entry.stderrTail.shift();
        }
        if (entry.currentTurn) {
          entry.currentTurn.handleStderrLine(line);
        }
      },
      { maxLineBytes: 64 * 1024 }
    );

    const settleChildDown = (reason) => {
      if (entry.downSettled) return;
      entry.downSettled = true;
      entry.exited = true;
      if (entry.forceTimer) {
        clearTimeout(entry.forceTimer);
        entry.forceTimer = null;
      }
      if (entry.drainTimer) {
        clearTimeout(entry.drainTimer);
        entry.drainTimer = null;
      }
      outStreamer.flush();
      errStreamer.flush();
      if (this._entries.get(poolKey) === entry) {
        this._entries.delete(poolKey);
      }
      if (entry.currentTurn && !entry.currentTurn.settled) {
        entry.currentTurn.onTransportFailure(reason);
      }
    };

    // 子进程 exit 可能早于 stdout/stderr 末尾管道 chunk 到达：先移出热池防复用，
    // 等待 close（或 500ms 排空上限）确保最后业务进展/溢出帧已完整消费后再决定是否回退冷执行。
    const scheduleChildDrain = (reason, { killIfAlive = false } = {}) => {
      if (entry.downSettled || entry.drainTimer) return;
      entry.drainTimer = setTimeout(() => {
        entry.drainTimer = null;
        if (killIfAlive && !entry.exited) {
          killEntryProcess(child, "SIGTERM", { exited: entry.exited });
        }
        for (const s of [child.stdin, child.stdout, child.stderr]) {
          try { s?.destroy(); } catch {}
        }
        settleChildDown(reason);
      }, 500);
    };

    child.stdout?.on("data", (d) => outStreamer.push(d));
    child.stderr?.on("data", (d) => errStreamer.push(d));
    child.stdin?.on("error", (err) => {
      if (this._entries.get(poolKey) === entry) {
        this._entries.delete(poolKey);
      }
      entry.disposed = true;
      const reason =
        err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED"
          ? "stdin_epipe"
          : (err?.message || "stdin_error");
      if (entry.closed) {
        settleChildDown(reason);
      } else {
        scheduleChildDrain(reason, { killIfAlive: true });
      }
    });

    child.on("error", (err) => {
      entry.exited = true;
      if (this._entries.get(poolKey) === entry) {
        this._entries.delete(poolKey);
      }
      const reason = `spawn_error: ${err?.message || err}`;
      if (!child.pid || entry.closed) {
        settleChildDown(reason);
      } else {
        scheduleChildDrain(reason);
      }
    });
    child.on("exit", (code, sig) => {
      entry.exitCode = code;
      entry.exitSignal = sig;
      entry.exited = true;
      if (entry.forceTimer) {
        clearTimeout(entry.forceTimer);
        entry.forceTimer = null;
      }
      if (this._entries.get(poolKey) === entry) {
        this._entries.delete(poolKey);
      }
      const reason = `worker_exited (code=${code}, signal=${sig || "none"})`;
      if (entry.closed) {
        settleChildDown(reason);
      } else {
        scheduleChildDrain(reason);
      }
    });
    child.on("close", (code, sig) => {
      if (entry.exitCode === null) entry.exitCode = code;
      if (entry.exitSignal === null) entry.exitSignal = sig;
      entry.exited = true;
      entry.closed = true;
      settleChildDown(`worker_closed (code=${code}, signal=${sig || "none"})`);
    });

    this._entries.set(poolKey, entry);
    this._ensureReaper();
    return { entry };
  }

  async _runTurnOnEntry(entry, {
    protocol,
    prompt,
    task,
    extraEnv = null,
    sessionId,
    cwd,
    model,
    thinkingLevel,
    timeoutSec,
    signal,
    onProgress,
    onSpawn,
    onStdoutLine,
    onStdoutLineOverflow,
    onStderrLine,
  }) {
    if (signal?.aborted) {
      return { fallbackToCold: false, code: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
    }
    if (entry.exited || entry.disposed || entry.terminated) {
      return { fallbackToCold: true, reason: "entry_not_alive" };
    }

    entry.active = true;
    entry.lastUsedAt = Date.now();
    entry.stderrTail = [];
    try { onSpawn?.(entry.child); } catch {}

    const turnId = `turn_${crypto.randomBytes(8).toString("hex")}`;
    const timeoutMs = Math.min(2_147_483_647, Math.max(1000, (Number(timeoutSec) || 600) * 1000));

    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let hadToolUse = false;
      let sawBusinessProgress = false;
      let writeAttempted = false;
      let sawLineOverflow = false;
      let hadAnyProtocolFrame = false;
      let capturedSessionId = String(sessionId || "");
      const claudeStreamState =
        protocol === "claude-stream-json"
          ? createEventStreamState({
              outputMode: "jsonl",
              workerPlatform: "claude-code",
              cliKey: "claude",
              expectedSessionId: sessionId,
              retainDetails: false,
              maxLineBytes: WARM_STDOUT_MAX_LINE_BYTES,
            })
          : null;
      const MAX_TURN_STDOUT_BYTES = 1024 * 1024;
      const turnStdoutLines = [];
      let turnStdoutBytes = 0;
      const pushTurnStdoutLine = (line) => {
        const len = Buffer.byteLength(line, "utf8") + 1;
        turnStdoutLines.push(line);
        turnStdoutBytes += len;
        while (turnStdoutBytes > MAX_TURN_STDOUT_BYTES && turnStdoutLines.length > 1) {
          const dropped = turnStdoutLines.shift();
          turnStdoutBytes -= Buffer.byteLength(dropped, "utf8") + 1;
        }
      };
      let timer = null;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (
          protocol === "claude-stream-json" &&
          !payload?.fallbackToCold &&
          (writeAttempted || hadAnyProtocolFrame || sawBusinessProgress || hadToolUse || payload?.code === 0)
        ) {
          entry.hadPreviousBusiness = true;
        }
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
        if (entry.currentTurn === turnState) entry.currentTurn = null;
        entry.active = false;
        entry.lastUsedAt = Date.now();
        resolve(payload);
      };

      const buildWarmFailurePayload = (reason) => ({
        fallbackToCold: false,
        code: entry.exitCode ?? 1,
        signal: entry.exitSignal || null,
        timedOut: false,
        pid: entry.pid,
        stdout: turnStdoutLines.join("\n"),
        stderr: entry.stderrTail.join("\n") || reason || "warm_worker_failed",
        ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
        ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
        ...(protocol === "claude-stream-json" && writeAttempted ? { writeAttempted: true } : {}),
        ...(reason ? { reason } : {}),
        warm: true,
        protocol,
      });

      const evictCurrentEntry = (reason) => {
        this._evictEntry(entry.poolKey, reason);
      };

      const killAndFinish = (payload) => {
        if (settled) return;
        evictCurrentEntry(payload.reason || "turn_abort");
        finish(payload);
      };

      const onAbort = () => {
        aborted = true;
        killAndFinish({
          fallbackToCold: false,
          code: null,
          signal: "SIGTERM",
          timedOut: false,
          pid: entry.pid,
          stdout: turnStdoutLines.join("\n"),
          stderr: entry.stderrTail.join("\n"),
          ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
          ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
          ...(protocol === "claude-stream-json" && writeAttempted ? { writeAttempted: true } : {}),
          reason: "aborted",
          warm: true,
          protocol,
        });
      };

      const turnState = {
        taskId: String(task?.id || ""),
        get settled() { return settled; },
        sendSteer(text, { steerId = "" } = {}) {
          if (settled || entry.exited || entry.disposed || entry.terminated) {
            return { delivered: false, reason: "turn_not_active" };
          }
          if (!entry.child?.stdin || entry.child.stdin.destroyed || !entry.child.stdin.writable) {
            return { delivered: false, reason: "stdin_not_writable" };
          }
          const steerLine =
            protocol === "ndjson-stdio"
              ? JSON.stringify({
                  type: "steer",
                  id: turnId,
                  steer_id: String(steerId || ""),
                  task_id: String(task?.id || ""),
                  text: String(text || ""),
                }) + "\n"
              : encodeClaudeUserFrame(text);
          try {
            entry.child.stdin.write(steerLine, "utf8");
            return { delivered: true, protocol };
          } catch (err) {
            return { delivered: false, reason: err?.message || "stdin_write_error" };
          }
        },
        handleStderrLine(line) {
          try { onStderrLine?.(line); } catch {}
        },
        markStdoutOverflow() {
          if (settled) return;
          sawLineOverflow = true;
          sawBusinessProgress = true;
          hadAnyProtocolFrame = true;
          claudeStreamState?.markOverflow();
          try { onStdoutLineOverflow?.(); } catch {}
        },
        handleStdoutLine(line, meta = null) {
          if (settled) return;
          if (meta?.truncated) {
            sawLineOverflow = true;
            sawBusinessProgress = true;
            hadAnyProtocolFrame = true;
          }
          const trimmed = String(line || "").trim();
          if (!trimmed) return;
          try { onStdoutLine?.(trimmed, meta); } catch {}
          if (meta?.truncated) {
            claudeStreamState?.pushLine(trimmed, meta);
            return;
          }

          const obj = tryParseJsonObj(trimmed);
          if (!obj) {
            // 尚未收到任何合法协议帧前就收到非 JSON 输出：
            // - claude-stream-json 一旦尝试写入业务或已有前轮业务，一律禁止透明回退冷执行；
            // - ndjson-stdio 若本轮已有业务进展/工具/溢出，同样禁止回退；仅零进展冷启动保留兼容回退。
            if (!hadAnyProtocolFrame) {
              if (protocol === "claude-stream-json" && (writeAttempted || entry.hadPreviousBusiness)) {
                killAndFinish(buildWarmFailurePayload("invalid_protocol_line"));
              } else if (protocol === "ndjson-stdio" && (hadToolUse || sawBusinessProgress || sawLineOverflow)) {
                killAndFinish(buildWarmFailurePayload("invalid_protocol_line"));
              } else {
                killAndFinish({ fallbackToCold: true, reason: `invalid_protocol_line: ${trimmed.slice(0, 120)}` });
              }
            } else {
              // 已有合法帧后的损坏行交由同一流式状态机锁存 corruptJsonl，禁止后续成功 result 放行。
              claudeStreamState?.pushLine(trimmed, meta);
            }
            return;
          }
          hadAnyProtocolFrame = true;

          if (protocol === "ndjson-stdio") {
            const nestedMeta = classifyStreamEvent(obj);
            if (nestedMeta?.isNested) {
              if (nestedMeta.sawTool) {
                hadToolUse = true;
                sawBusinessProgress = true;
              }
              return;
            }
            if (obj.id !== undefined && String(obj.id) !== turnId) {
              return;
            }
            if (obj.session_id || obj.sessionId) {
              capturedSessionId = String(obj.session_id || obj.sessionId).trim();
            }
            if (obj.type === "progress") {
              const stage = String(obj.stage || "running").trim();
              const detail = String(obj.detail || obj.message || stage).trim().slice(0, 120);
              if (stage === "tool_use" || stage === "tool_result") {
                hadToolUse = true;
                sawBusinessProgress = true;
              } else if (stage && stage !== "init") {
                sawBusinessProgress = true;
              }
              try { onProgress?.({ stage, detail, sessionId: capturedSessionId }); } catch {}
              return;
            }
            const isError = Boolean(obj.is_error || obj.error);
            const text = obj.text !== undefined
              ? String(obj.text ?? "")
              : obj.result !== undefined
                ? String(obj.result ?? "")
                : obj.summary !== undefined
                  ? String(obj.summary ?? "")
                  : "";
            const errStr = obj.error ? String(obj.error) : "";
            const normalizedOut = {
              result: text,
              ...(obj.summary !== undefined ? { summary: obj.summary } : {}),
              ...(capturedSessionId ? { session_id: capturedSessionId } : {}),
              ...(obj.usage !== undefined ? { usage: obj.usage } : {}),
              ...(obj.actual_model || obj.actualModel ? { actual_model: obj.actual_model || obj.actualModel } : {}),
              is_error: isError,
              ...(errStr ? { error: errStr } : {}),
            };
            const ndRes = {
              fallbackToCold: false,
              code: isError ? 1 : 0,
              signal: null,
              timedOut: false,
              pid: entry.pid,
              stdout: JSON.stringify(normalizedOut),
              stderr: isError ? errStr : entry.stderrTail.join("\n"),
              ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
              ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
              warm: true,
              protocol,
            };
            finish(ndRes);
            if (sawLineOverflow) {
              evictCurrentEntry("line_overflow");
            }
            return;
          }

          if (protocol === "claude-stream-json") {
            const ev = claudeStreamState.pushLine(trimmed, meta);
            if (!ev || (ev.mixedProtocol && ev.resultKind !== "claude_result")) {
              if (ev?.mixedProtocol) sawBusinessProgress = true;
              return;
            }
            if (!ev.latchedError) pushTurnStdoutLine(trimmed);
            if (ev.sawTool) {
              hadToolUse = true;
              sawBusinessProgress = true;
            }
            // 子代理嵌套帧不得覆盖主轮 session_id、提前结束当前轮或误报主任务终态进度，仅透传已净化的工具进度。
            if (ev.isNested) {
              if (ev.progress && (ev.progress.stage === "tool_use" || ev.progress.stage === "tool_result")) {
                hadToolUse = true;
                sawBusinessProgress = true;
                try { onProgress?.({ ...ev.progress, sessionId: capturedSessionId }); } catch {}
              }
              return;
            }
            if (ev.sessionId) capturedSessionId = ev.sessionId;
            const snap = claudeStreamState.snapshot();
            if (
              ev.isError ||
              ev.resultKind === "claude_result" ||
              snap.sawStageOutput
            ) {
              sawBusinessProgress = true;
            }
            if (ev.resultKind === "claude_result") {
              const taintedStream = Boolean(
                snap.sawLineOverflow ||
                snap.sawFinalOverflow ||
                snap.corruptJsonl ||
                snap.mixedProtocol ||
                snap.lateFinalAnswer ||
                (snap.sawFatalError && (!ev.isError || ev.latchedError))
              );
              const isError = Boolean(taintedStream || ev.isError || snap.isError || !snap.hasFinalResult);
              const resultProgress = isError ? { stage: "error", detail: "error" } : ev.progress;
              if (resultProgress) {
                try { onProgress?.({ ...resultProgress, sessionId: capturedSessionId }); } catch {}
              }
              finish({
                fallbackToCold: false,
                code: isError ? 1 : 0,
                signal: null,
                timedOut: false,
                pid: entry.pid,
                stdout: turnStdoutLines.join("\n"),
                stderr: entry.stderrTail.join("\n"),
                ...(sawLineOverflow || snap.sawLineOverflow || snap.sawFinalOverflow ? { stdoutLineOverflow: true } : {}),
                ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
                ...(writeAttempted ? { writeAttempted: true } : {}),
                warm: true,
                protocol,
              });
              if (taintedStream) {
                const evictReason = snap.sawLineOverflow || snap.sawFinalOverflow
                  ? "line_overflow"
                  : (snap.mixedProtocol
                      ? "mixed_protocol"
                      : (snap.corruptJsonl ? "corrupt_jsonl" : (snap.lateFinalAnswer ? "late_final_answer" : "fatal_protocol_desync")));
                evictCurrentEntry(evictReason);
              }
              return;
            }
            if (ev.progress) {
              if (ev.progress.stage === "tool_use" || ev.progress.stage === "tool_result") {
                hadToolUse = true;
                sawBusinessProgress = true;
              }
              try { onProgress?.({ ...ev.progress, sessionId: capturedSessionId }); } catch {}
            }
          }
        },
        onTransportFailure(reason) {
          if (settled) return;
          if (aborted) {
            finish({
              fallbackToCold: false,
              code: null,
              signal: "SIGTERM",
              timedOut: false,
              pid: entry.pid,
              stdout: turnStdoutLines.join("\n"),
              stderr: entry.stderrTail.join("\n"),
              ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
              ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
              ...(protocol === "claude-stream-json" && writeAttempted ? { writeAttempted: true } : {}),
              warm: true,
              protocol,
            });
            return;
          }
          if (timedOut) {
            finish({
              fallbackToCold: false,
              code: null,
              signal: "SIGKILL",
              timedOut: true,
              pid: entry.pid,
              stdout: turnStdoutLines.join("\n"),
              stderr: entry.stderrTail.join("\n") || "timed out",
              ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
              ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
              ...(protocol === "claude-stream-json" && writeAttempted ? { writeAttempted: true } : {}),
              warm: true,
              protocol,
            });
            return;
          }
          // claude-stream-json 一旦尝试写入业务（或已有前轮业务/进展/工具/溢出），禁止透明冷重放；
          // ndjson-stdio 保留原有零帧崩溃冷回退兼容，但本轮出现任何业务进展/工具/溢出时禁止冷重放。
          const blockFallback =
            (protocol === "claude-stream-json" && (writeAttempted || entry.hadPreviousBusiness)) ||
            hadToolUse ||
            sawBusinessProgress ||
            sawLineOverflow;
          if (!blockFallback) {
            finish({
              fallbackToCold: true,
              reason: reason || "warm_worker_crashed",
              stderr: entry.stderrTail.join("\n"),
            });
            return;
          }
          finish(buildWarmFailurePayload(reason));
        },
      };

      entry.currentTurn = turnState;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        timedOut = true;
        killAndFinish({
          fallbackToCold: false,
          code: null,
          signal: "SIGKILL",
          timedOut: true,
          pid: entry.pid,
          stdout: turnStdoutLines.join("\n"),
          stderr: entry.stderrTail.join("\n") || "timed out",
          ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
          ...(sawBusinessProgress || hadToolUse ? { sawBusinessProgress: true } : {}),
          ...(protocol === "claude-stream-json" && writeAttempted ? { writeAttempted: true } : {}),
          reason: "timeout",
          warm: true,
          protocol,
        });
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const requestLine =
        protocol === "ndjson-stdio"
          ? JSON.stringify({
              id: turnId,
              prompt,
              context_id: task?.context_id || "",
              task_id: task?.id || "",
              run_dir: extraEnv?.AH_RUN_DIR || "",
              session_id: sessionId || "",
              cwd: cwd || os.homedir(),
              model: model || "",
              thinking_level: thinkingLevel || "",
            }) + "\n"
          : encodeClaudeUserFrame(prompt);

      try {
        if (!entry.child.stdin || entry.child.stdin.destroyed || !entry.child.stdin.writable) {
          killAndFinish({ fallbackToCold: true, reason: "stdin_not_writable" });
          return;
        }
        writeAttempted = true;
        entry.child.stdin.write(requestLine, "utf8");
      } catch (err) {
        if (protocol === "claude-stream-json") {
          killAndFinish(buildWarmFailurePayload(`stdin_write_error: ${err?.message || err}`));
          return;
        }
        killAndFinish({ fallbackToCold: true, reason: `stdin_write_error: ${err?.message || err}` });
      }
    });
  }

  async execute({
    worker,
    prompt,
    task = null,
    sessionId = "",
    cwd = os.homedir(),
    model = "",
    thinkingLevel = "",
    timeoutSec = 600,
    env = null,
    homeDir = os.homedir(),
    signal = null,
    receiptSchema = null,
    schemaFile = "",
    schemaJson = "",
    onProgress = null,
    onSpawn = null,
    onStdoutLine = null,
    onStdoutLineOverflow = null,
    onStderrLine = null,
  } = {}) {
    if (!this.enabled || this._stopped) {
      return { fallbackToCold: true, reason: "warm_pool_disabled" };
    }
    if (signal?.aborted) {
      return { fallbackToCold: false, code: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" };
    }
    const protocol = String(worker?.warm_protocol || worker?.transport_mode || "").trim().toLowerCase();
    if (protocol !== "ndjson-stdio" && protocol !== "claude-stream-json") {
      return { fallbackToCold: true, reason: "unsupported_warm_protocol" };
    }

    // 临时 git worktree 会在任务结束后立刻删除目录，禁止进入常驻热池以免产生占用待删 cwd 的僵尸进程或锁目录冲突。
    const isWorktreeIsolation =
      String(task?.params?.isolation || "").trim().toLowerCase() === "worktree" ||
      Boolean(env?.AH_WORKTREE_PATH);
    if (isWorktreeIsolation) {
      return { fallbackToCold: true, reason: "worktree_isolation_requires_cold" };
    }

    // 声明 receipt_schema 的任务走冷启动路径以透传原生 --json-schema/--output-schema 约束，避免热池静默绕过 Schema；
    // 其中 receiptSchema/schemaFile/schemaJson 面向直接调用方兜底，DeviceDaemon 亦通过 task.params.receipt_schema 双重保护。
    const hasReceiptSchema = Boolean(
      (task?.params?.receipt_schema && typeof task.params.receipt_schema === "object" && !Array.isArray(task.params.receipt_schema)) ||
      (receiptSchema && typeof receiptSchema === "object" && !Array.isArray(receiptSchema)) ||
      String(schemaFile || "").trim() ||
      String(schemaJson || "").trim()
    );
    if (hasReceiptSchema) {
      return { fallbackToCold: true, reason: "receipt_schema_requires_cold" };
    }

    // claude-stream-json 同进程保留对话上下文，必须具备非空 context_id 才允许进池复用，杜绝空上下文串台。
    const effContextId = String(task?.context_id || "").trim();
    if (protocol === "claude-stream-json" && !effContextId) {
      return { fallbackToCold: true, reason: "missing_context_id_for_stateful_warm" };
    }

    const effCwd = cwd || os.homedir();
    const effModel = String(model || "").trim();
    const effThinking = String(thinkingLevel || "").trim();
    const effCmdTag = String(worker?.warm_command || worker?.command || "").trim();
    const poolKey =
      protocol === "claude-stream-json"
        ? `${worker.key}::${effContextId}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}`
        : `${worker.key}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}`;

    let entry = this._entries.get(poolKey);
    if (entry && (entry.exited || entry.disposed || entry.terminated)) {
      this._entries.delete(poolKey);
      entry = null;
    }

    if (!entry) {
      // 先构建启动命令再执行满池 LRU 驱逐，避免无效思考等级抛错或空命令白白驱逐无辜空闲热进程。
      const cmd = buildWarmCommandString({
        protocol,
        worker,
        model: effModel,
        thinkingLevel,
        sessionId,
        cwd: effCwd,
        homeDir,
        env: this.env,
      });
      if (!cmd) {
        return { fallbackToCold: true, reason: "empty_warm_command" };
      }
      if (this._entries.size >= this.maxWarmWorkers) {
        const evicted = this._evictLruIdle();
        if (!evicted) {
          return { fallbackToCold: true, reason: "warm_pool_saturated" };
        }
      }
      const spawned = this._spawnEntry({
        poolKey,
        protocol,
        workerKey: worker?.key || "",
        contextId: protocol === "claude-stream-json" ? effContextId : "",
        command: cmd,
        cwd: effCwd,
        extraEnv: env,
      });
      if (spawned.error || !spawned.entry) {
        return { fallbackToCold: true, reason: `spawn_failed: ${spawned.error?.message || "unknown"}` };
      }
      entry = spawned.entry;
    }

    // 同一池条目上串行化各轮对话，避免并发写入同一 stdin/stdout 管线交错；
    // 若排队期间调用方 signal 已中止，则立刻退出等待，不干等前序长轮次结束。
    const waitPrev = entry.turnChain.catch(() => {});
    const runTurn = () =>
      this._runTurnOnEntry(entry, {
        protocol,
        prompt,
        task,
        extraEnv: env,
        sessionId,
        cwd: effCwd,
        model: effModel,
        thinkingLevel,
        timeoutSec,
        signal,
        onProgress,
        onSpawn,
        onStdoutLine,
        onStdoutLineOverflow,
        onStderrLine,
      });

    if (signal) {
      let abortedInQueue = false;
      const queuedResult = await new Promise((resolve) => {
        if (signal.aborted) {
          abortedInQueue = true;
          resolve({ fallbackToCold: false, code: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" });
          return;
        }
        const onQueueAbort = () => {
          abortedInQueue = true;
          resolve({ fallbackToCold: false, code: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" });
        };
        signal.addEventListener("abort", onQueueAbort, { once: true });
        waitPrev.then(() => {
          signal.removeEventListener("abort", onQueueAbort);
          if (!abortedInQueue) resolve(null);
        });
      });
      if (queuedResult) return queuedResult;
    }

    const p = waitPrev.then(runTurn);
    entry.turnChain = p.catch(() => {});
    return await p;
  }

  steerActiveTask(taskId, { steerId = "", text = "" } = {}) {
    const cleanTaskId = String(taskId || "").trim();
    if (!cleanTaskId) return { delivered: false, reason: "missing_task_id" };
    for (const entry of this._entries.values()) {
      if (entry.active && entry.currentTurn && !entry.currentTurn.settled && entry.currentTurn.taskId === cleanTaskId) {
        return entry.currentTurn.sendSteer(text, { steerId });
      }
    }
    return { delivered: false, reason: "no_active_turn" };
  }

  async stopAll() {
    this._stopped = true;
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
    const entries = [...this._entries.values()];
    this._entries.clear();
    if (!entries.length) return;

    const waitExits = entries.map(
      (entry) =>
        new Promise((resolve) => {
          if (entry.exited || !entry.child) {
            resolve();
            return;
          }
          const done = () => resolve();
          entry.child.once("exit", done);
          entry.child.once("close", done);
          this._terminateEntryChild(entry, "stop_all");
          const t = setTimeout(() => {
            if (!entry.exited) killEntryProcess(entry.child, "SIGKILL", { exited: entry.exited });
            resolve();
          }, ENTRY_KILL_GRACE_MS + 300);
          if (typeof t.unref === "function") t.unref();
        })
    );
    await Promise.allSettled(waitExits);
  }
}
