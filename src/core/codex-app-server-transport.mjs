// Codex `app-server` 原生控制通道（Issue #255 PR6 提交 B，零外部依赖）。
// 协议口径基于本机 Codex 0.180.0 `app-server` v2 JSON-RPC 2.0（stdio 每行一条 JSON）：
// 1. 单任务独占子进程，复用 buildSpawnSpec / buildProcEnv / createLineStreamer / createBoundedCapture / killEntryProcess；
// 2. 分离协议 stdout 与诊断 stderr，限制单行字节、stderr 缓冲、待处理请求数与分阶段超时；
// 3. 严格按 activeThreadId + activeTurnId 过滤通知，commentary/reasoning 绝不进入最终回执；
// 4. 所有服务端带 id 请求立即明确拒绝或返回错误，严禁静默挂死或自动批准；无 id 通知绝不回包；
// 5. 发送 turn/start 前失败（且未调 confirmReplayGuard）标记 preSendFallback 交由冷执行；一旦尝试发送 turn/start 绝不回退重跑。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
  extractLeadingCommandToken,
  isStandardBuiltinWorkerTemplate,
  matchesSpecBinaryToken,
  normalizeBinaryEquality,
  resolveWorkerCliSpec,
} from "./cli-catalog.mjs";
import {
  buildProcEnv,
  buildSpawnSpec,
  createBoundedCapture,
  createLineStreamer,
} from "./proc.mjs";
import { redactSensitiveText } from "./receipt.mjs";
import { parseValidIsoTime, sha256Hex } from "./runtime-transcript.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import { isValidModelInput, normalizeThinkingLevel, shellQuote } from "./thinking.mjs";
import { killEntryProcess, WARM_STDOUT_MAX_LINE_BYTES } from "./worker-transport.mjs";

export const CODEX_APP_SERVER_PROTOCOL = "codex-app-server";
export const CODEX_APP_SERVER_CLIENT_VERSION = "2.0.0";

const DEFAULT_MAX_PENDING_REQUESTS = 64;
const DEFAULT_INIT_TIMEOUT_MS = 5_000;
const DEFAULT_THREAD_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_START_TIMEOUT_MS = 15_000;
const DEFAULT_STEER_TIMEOUT_MS = 10_000;
const DEFAULT_INTERRUPT_GRACE_MS = 3_000;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_MODEL_PROBE_MAX_PAGES = 20;
const CODEX_MAX_MODELS = 200;
const MAX_PRE_TURN_BUFFER = 512;
const STDERR_HEAD_BYTES = 16 * 1024;
const STDERR_TAIL_BYTES = 64 * 1024;

const VALID_SANDBOX_MODES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const VALID_APPROVAL_POLICIES = new Set([
  "untrusted",
  "on-request",
  "never",
]);

const ALLOWED_STRUCTURAL_TOKENS = new Set([
  "--json",
  "--skip-git-repo-check",
  "{model_args}",
  "{thinking_args}",
  "{schema_args}",
]);

const STALE_THREAD_RE =
  /(?:thread[^\n]*(?:not\s+found|does\s+not\s+exist|unknown|missing)|no\s+conversation\s+found|failed\s+to\s+(?:resume|load)\s+(?:session|thread)|session[^\n]*(?:not\s+found|does\s+not\s+exist))/i;

const TURN_TOO_LATE_RE =
  /(?:expected\s*turn\s*id|expectedturnid|turn[^\n]*(?:mismatch|not\s+found|already|ended|completed|finished|interrupted|inactive|not\s+active|stale|wrong|invalid)|no\s+active\s+turn|cannot\s+steer)/i;

// 服务端带 id 请求的确定性拒绝映射（严禁自动批准，严禁静默挂死）。
export const CODEX_SERVER_REQUEST_RESPONSES = Object.freeze({
  "item/commandExecution/requestApproval": Object.freeze({ result: Object.freeze({ decision: "decline" }) }),
  "item/fileChange/requestApproval": Object.freeze({ result: Object.freeze({ decision: "decline" }) }),
  "item/permissions/requestApproval": Object.freeze({ result: Object.freeze({ permissions: Object.freeze({}) }) }),
  execCommandApproval: Object.freeze({ result: Object.freeze({ decision: "abort" }) }),
  applyPatchApproval: Object.freeze({ result: Object.freeze({ decision: "abort" }) }),
  "mcpServer/elicitation/request": Object.freeze({ result: Object.freeze({ action: "decline", content: null }) }),
  "item/tool/requestUserInput": Object.freeze({
    error: Object.freeze({ code: -32601, message: "Interactive user input is not supported" }),
  }),
  "item/tool/call": Object.freeze({
    error: Object.freeze({ code: -32601, message: "Dynamic tool call is not supported" }),
  }),
});

export function handleCodexServerRequest(method) {
  const key = typeof method === "string" ? method.trim() : "";
  if (key && Object.prototype.hasOwnProperty.call(CODEX_SERVER_REQUEST_RESPONSES, key)) {
    const preset = CODEX_SERVER_REQUEST_RESPONSES[key];
    return preset.error
      ? { error: { code: preset.error.code, message: preset.error.message } }
      : { result: structuredClone(preset.result) };
  }
  return { error: { code: -32601, message: "Method not found" } };
}

function isPlainObj(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function safeCodeToken(raw, fallback = "app_server_error") {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return s ? s.slice(0, 48) : fallback;
}

function safeShortMessage(raw, fallback = "codex app-server error") {
  const clean = redactSensitiveText(String(raw ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim());
  return (clean || fallback).slice(0, 240);
}

function makeAppServerError(message, code, extra = {}) {
  const err = new Error(safeShortMessage(message, code || "app_server_error"));
  err.code = safeCodeToken(code, "app_server_error");
  if (extra.preSendFallback !== undefined) err.preSendFallback = Boolean(extra.preSendFallback);
  if (extra.staleSession !== undefined) err.staleSession = Boolean(extra.staleSession);
  if (extra.rpcCode !== undefined) err.rpcCode = extra.rpcCode;
  if (extra.errorMeta) err.errorMeta = extra.errorMeta;
  if (extra.tooLate !== undefined) err.tooLate = Boolean(extra.tooLate);
  if (extra.timedOut !== undefined) err.timedOut = Boolean(extra.timedOut);
  if (extra.disconnected !== undefined) err.disconnected = Boolean(extra.disconnected);
  return err;
}

function makeRpcIdKey(id) {
  return typeof id === "number" ? `n:${id}` : `s:${String(id)}`;
}

function safeCall(fn, ...args) {
  if (typeof fn !== "function") return;
  try {
    fn(...args);
  } catch {
    // 回调异常不得破坏协议状态机与进程清理。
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

function tokenizeTemplateArgs(rawRest) {
  const s = String(rawRest || "").trim();
  if (!s) return { ok: true, tokens: [] };
  const tokens = [];
  let cur = "";
  let inQuote = "";
  let hasTok = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inQuote) {
      if (ch === " " || ch === "\t") {
        if (hasTok || cur.length > 0) {
          tokens.push(cur);
          cur = "";
          hasTok = false;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        inQuote = ch;
        hasTok = true;
        continue;
      }
      if (/[|&;><$`\n\r()*?]/.test(ch)) {
        return { ok: false, reason: "unsupported_local_flags" };
      }
      cur += ch;
      hasTok = true;
    } else if (ch === inQuote) {
      inQuote = "";
    } else {
      if (inQuote === '"' && /[$`\n\r\\]/.test(ch)) {
        return { ok: false, reason: "unsupported_local_flags" };
      }
      cur += ch;
    }
  }
  if (inQuote) return { ok: false, reason: "unsupported_local_flags" };
  if (hasTok || cur.length > 0) tokens.push(cur);
  return { ok: true, tokens };
}

function parseCodexExecPolicyTokens(rest, { isResume = false } = {}) {
  const tokenized = tokenizeTemplateArgs(rest);
  if (!tokenized.ok) return { supported: false, reason: tokenized.reason };
  const tokens = tokenized.tokens;
  if (tokens[0] !== "exec") return { supported: false, reason: "unsupported_local_flags" };
  let startIdx = 1;
  if (isResume) {
    if (tokens[1] !== "resume") return { supported: false, reason: "unsupported_local_flags" };
    startIdx = 2;
  }

  let bypass = false;
  let explicitSandbox = "";
  let explicitApproval = "";
  let sawSession = false;
  let sawStdinDash = false;

  for (let i = startIdx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "{prompt}" || tok === "{prompt_file}") {
      return { supported: false, reason: "legacy_template" };
    }
    if (tok === "-") {
      // 只接受位于末尾的单个 stdin 标记 `-`。
      if (sawStdinDash || i !== tokens.length - 1) {
        return { supported: false, reason: "unsupported_local_flags" };
      }
      sawStdinDash = true;
      continue;
    }
    if (ALLOWED_STRUCTURAL_TOKENS.has(tok)) {
      continue;
    }
    if (isResume && tok === "{session}") {
      if (sawSession) return { supported: false, reason: "unsupported_local_flags" };
      sawSession = true;
      continue;
    }
    if (tok === "--dangerously-bypass-approvals-and-sandbox" || tok === "--yolo") {
      bypass = true;
      continue;
    }

    const eqIdx = tok.indexOf("=");
    const flag = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    const hasInline = eqIdx >= 0;
    const inlineVal = hasInline ? tok.slice(eqIdx + 1) : "";

    if (flag === "--sandbox" || flag === "-s") {
      let val = "";
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= tokens.length) return { supported: false, reason: "unsupported_local_flags" };
        val = tokens[++i];
      }
      const norm = String(val || "").trim();
      if (!VALID_SANDBOX_MODES.has(norm)) {
        return { supported: false, reason: "unsupported_local_flags" };
      }
      if (explicitSandbox && explicitSandbox !== norm) {
        return { supported: false, reason: "unsupported_local_flags" };
      }
      explicitSandbox = norm;
      continue;
    }

    if (flag === "--ask-for-approval" || flag === "-a") {
      let val = "";
      if (hasInline) {
        val = inlineVal;
      } else {
        if (i + 1 >= tokens.length) return { supported: false, reason: "unsupported_local_flags" };
        val = tokens[++i];
      }
      const norm = String(val || "").trim();
      if (!VALID_APPROVAL_POLICIES.has(norm)) {
        return { supported: false, reason: "unsupported_local_flags" };
      }
      if (explicitApproval && explicitApproval !== norm) {
        return { supported: false, reason: "unsupported_local_flags" };
      }
      explicitApproval = norm;
      continue;
    }

    // 其余任何自定义/限制标志（如 -c/--config、--profile、--add-dir、--oss、--local-provider、--full-auto 等）
    // 一律拒走原生路径，交由冷执行保留本机完整语义，绝不扩大权限。
    return { supported: false, reason: "unsupported_local_flags" };
  }

  if (!sawStdinDash) return { supported: false, reason: "legacy_template" };
  if (isResume && !sawSession) return { supported: false, reason: "unsupported_local_flags" };

  if (bypass && (explicitSandbox || explicitApproval)) {
    return { supported: false, reason: "unsupported_local_flags" };
  }
  if (bypass) {
    return {
      supported: true,
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    };
  }
  if (explicitSandbox && explicitApproval) {
    return {
      supported: true,
      sandbox: explicitSandbox,
      approvalPolicy: explicitApproval,
    };
  }
  // 缺少显式 sandbox 或 approvalPolicy 时无法保证不扩大本机默认权限，一律交冷执行。
  return { supported: false, reason: "unsupported_local_flags" };
}

// 纯函数：提取与本地 Codex 模板等价的 app-server 权限策略；无法等价表达时返回 { supported: false, reason }。
export function resolveCodexAppServerPolicy(
  worker,
  { cliSpec = null, platform = process.platform } = {}
) {
  if (!worker || typeof worker !== "object") {
    return { supported: false, reason: "invalid_worker" };
  }
  if (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script") {
    return { supported: false, reason: "not_codex" };
  }
  const spec = cliSpec || resolveWorkerCliSpec(worker);
  if (!spec || spec.key !== "codex") {
    return { supported: false, reason: "not_codex" };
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

  const rawOutputMode = Object.prototype.hasOwnProperty.call(worker, "output_mode") &&
    worker.output_mode !== undefined && worker.output_mode !== null
    ? String(worker.output_mode).trim().toLowerCase()
    : "";
  if (rawOutputMode && rawOutputMode !== "jsonl") {
    return { supported: false, reason: "output_mode_conflict" };
  }

  const cmdParts = extractLeadingCommandToken(worker.command);
  if (!cmdParts || !matchesSpecBinaryToken(cmdParts.value, spec)) {
    return { supported: false, reason: "binary_mismatch" };
  }
  const hasResume = Boolean(String(worker.resume_command || "").trim());
  const resumeParts = hasResume ? extractLeadingCommandToken(worker.resume_command) : null;
  if (hasResume) {
    if (!resumeParts || !matchesSpecBinaryToken(resumeParts.value, spec)) {
      return { supported: false, reason: "binary_mismatch" };
    }
    if (!normalizeBinaryEquality(cmdParts.value, resumeParts.value, { platform })) {
      return { supported: false, reason: "binary_mismatch" };
    }
  }

  const builtinCmd = isStandardBuiltinWorkerTemplate(worker, {
    commandTemplate: worker.command,
    cliSpec: spec,
    platform,
  });
  if (builtinCmd.matched) {
    if (builtinCmd.isLegacy) {
      return { supported: false, reason: "legacy_template" };
    }
    if (hasResume) {
      const builtinResume = isStandardBuiltinWorkerTemplate(worker, {
        commandTemplate: worker.resume_command,
        cliSpec: spec,
        platform,
      });
      if (!builtinResume.matched || builtinResume.isLegacy) {
        return { supported: false, reason: builtinResume.matched && builtinResume.isLegacy ? "legacy_template" : "nonstandard_template" };
      }
    }
    return {
      supported: true,
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      isStandardBuiltin: true,
      binToken: builtinCmd.binToken,
      rawBinToken: builtinCmd.rawBinToken,
    };
  }

  const cmdPolicy = parseCodexExecPolicyTokens(cmdParts.rest, { isResume: false });
  if (!cmdPolicy.supported) {
    return cmdPolicy;
  }
  if (hasResume) {
    const resumePolicy = parseCodexExecPolicyTokens(resumeParts.rest, { isResume: true });
    if (!resumePolicy.supported) {
      return resumePolicy;
    }
    if (
      resumePolicy.sandbox !== cmdPolicy.sandbox ||
      resumePolicy.approvalPolicy !== cmdPolicy.approvalPolicy
    ) {
      return { supported: false, reason: "policy_mismatch" };
    }
  }

  return {
    supported: true,
    sandbox: cmdPolicy.sandbox,
    approvalPolicy: cmdPolicy.approvalPolicy,
    isStandardBuiltin: false,
    binToken: cmdParts.value,
    rawBinToken: cmdParts.rawToken,
  };
}

function normalizeCodexTokenUsage(raw) {
  if (!isPlainObj(raw)) return null;
  const src = isPlainObj(raw.total)
    ? raw.total
    : (isPlainObj(raw.last) ? raw.last : raw);
  const input = Number(src.inputTokens ?? src.input_tokens);
  const cached = Number(src.cachedInputTokens ?? src.cached_input_tokens);
  const output = Number(src.outputTokens ?? src.output_tokens);
  const reasoning = Number(src.reasoningOutputTokens ?? src.reasoning_output_tokens);
  const total = Number(src.totalTokens ?? src.total_tokens);
  const out = {};
  if (Number.isFinite(input) && input >= 0) out.input_tokens = Math.trunc(input);
  if (Number.isFinite(cached) && cached >= 0) out.cached_input_tokens = Math.trunc(cached);
  if (Number.isFinite(output) && output >= 0) out.output_tokens = Math.trunc(output);
  if (Number.isFinite(reasoning) && reasoning >= 0) out.reasoning_output_tokens = Math.trunc(reasoning);
  if (Number.isFinite(total) && total >= 0) out.total_tokens = Math.trunc(total);
  else if (out.input_tokens !== undefined && out.output_tokens !== undefined) {
    out.total_tokens = out.input_tokens + out.output_tokens;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeBoundedResetsAt(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string") {
    const s = raw.trim();
    return s && s.length <= 128 ? s : undefined;
  }
  return undefined;
}

function extractCodexErrorMeta(rawErr) {
  if (!isPlainObj(rawErr)) return null;
  let codexErrorInfo = "";
  let resetsAt;
  const rawInfo = rawErr.codexErrorInfo ?? rawErr.codex_error_info;
  if (typeof rawInfo === "string" && rawInfo.trim()) {
    codexErrorInfo = rawInfo.trim().slice(0, 80);
  } else if (isPlainObj(rawInfo)) {
    const keys = Object.keys(rawInfo);
    if (keys.length === 1) {
      codexErrorInfo = String(keys[0] || "").trim().slice(0, 80);
      const inner = rawInfo[keys[0]];
      if (isPlainObj(inner)) {
        resetsAt = normalizeBoundedResetsAt(inner.resets_at ?? inner.resetsAt ?? inner.reset_at ?? inner.resetAt);
      }
    }
  }
  if (resetsAt === undefined) {
    resetsAt = normalizeBoundedResetsAt(rawErr.resets_at ?? rawErr.resetsAt ?? rawErr.reset_at ?? rawErr.resetAt);
  }
  const msg = typeof rawErr.message === "string" ? safeShortMessage(rawErr.message, "") : "";
  const extraDetail = typeof rawErr.additionalDetails === "string"
    ? safeShortMessage(rawErr.additionalDetails, "")
    : "";
  const errors = [msg, extraDetail].filter(Boolean);
  const meta = {};
  if (codexErrorInfo) meta.codex_error_info = codexErrorInfo;
  if (resetsAt !== undefined) meta.resets_at = resetsAt;
  if (errors.length > 0) meta.errors = errors;
  return Object.keys(meta).length > 0 ? meta : null;
}

function normalizeCollabToolName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s === "spawnAgent" || s === "spawn_agent") return "spawn_agent";
  return s.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().slice(0, 64);
}

function normalizeCollabStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "succeeded" || s === "finished") return "completed";
  if (s === "failed" || s === "error") return "failed";
  if (s === "interrupted" || s === "canceled" || s === "cancelled" || s === "aborted") return "interrupted";
  if (s === "inprogress" || s === "in_progress" || s === "running" || s === "started" || s === "pending") return "in_progress";
  return "";
}

function normalizePlanSnapshot(rawPlan) {
  if (!Array.isArray(rawPlan) || rawPlan.length === 0 || rawPlan.length > 999) return null;
  let completed = 0;
  let activeTitle = "";
  const sigParts = [];
  for (const item of rawPlan) {
    if (!isPlainObj(item) || typeof item.step !== "string") return null;
    const rawStatus = typeof item.status === "string" ? item.status.trim() : "";
    let status = "";
    if (rawStatus === "completed") status = "completed";
    else if (rawStatus === "inProgress" || rawStatus === "in_progress") status = "in_progress";
    else if (rawStatus === "pending") status = "pending";
    else return null;
    if (status === "completed") completed += 1;
    if (status === "in_progress" && !activeTitle && item.step.trim()) {
      activeTitle = item.step.trim();
    }
    sigParts.push(`${status[0]}:${sha256Hex(item.step, 8)}`);
  }
  const total = rawPlan.length;
  const sig = sha256Hex(`${completed}/${total}\0${sigParts.join(",")}`, 16);
  return { completed, total, activeTitle, sig };
}

function mapToolItemToSnake(itType) {
  switch (itType) {
    case "commandExecution": return "command_execution";
    case "fileChange": return "file_change";
    case "webSearch": return "web_search";
    case "mcpToolCall":
    case "dynamicToolCall":
    case "imageView":
    case "imageGeneration":
      return "mcp_tool_call";
    default:
      return "";
  }
}

function isStaleThreadError(err) {
  if (!err) return false;
  const hay = `${err.code || ""}\n${err.rpcCode || ""}\n${err.message || ""}\n${err.rawDataText || ""}`;
  return STALE_THREAD_RE.test(hay);
}

function isTurnTooLateError(err) {
  if (!err) return false;
  const hay = `${err.message || ""}\n${err.rawDataText || ""}`;
  return TURN_TOO_LATE_RE.test(hay);
}

function createCodexAppServerClient({
  bin,
  cwd,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  maxPendingRequests = DEFAULT_MAX_PENDING_REQUESTS,
  maxLineBytes = WARM_STDOUT_MAX_LINE_BYTES,
  killConfirmMs = DEFAULT_KILL_CONFIRM_MS,
  onNotification = null,
  onProtocolError = null,
  onExit = null,
  onSpawn = null,
  onServerRequest = null,
  logger = null,
} = {}) {
  const procEnv = buildProcEnv(env, platform);
  const cmdStr = `${shellQuote(String(bin || "").trim(), platform)} app-server`;
  const spec = buildSpawnSpec(cmdStr, {
    cwd: cwd || os.homedir(),
    env: procEnv,
    platform,
    fsImpl,
    directPosix: true,
  });

  let child = null;
  let nextId = 1;
  let exited = false;
  let closed = false;
  let stdioClosed = false;
  let exitCode = null;
  let exitSignal = null;
  let handshakeCompleted = false;
  let cleanupFailed = false;
  let protocolFailed = false;
  let stderrCap = createBoundedCapture(STDERR_HEAD_BYTES, STDERR_TAIL_BYTES);
  let resolveExit = null;
  let resolveStdioClose = null;
  let drainTimer = null;
  let closePromise = null;
  const pending = new Map();

  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const stdioClosePromise = new Promise((resolve) => {
    resolveStdioClose = resolve;
  });
  const markStdioClosed = () => {
    if (stdioClosed) return;
    stdioClosed = true;
    if (resolveStdioClose) {
      const fn = resolveStdioClose;
      resolveStdioClose = null;
      fn();
    }
  };

  const rejectAllPending = (err) => {
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const p of entries) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
  };

  const writeLine = (obj) => {
    if (closed || exited || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  };

  const triggerProtocolFailure = (code, message) => {
    if (protocolFailed) return;
    protocolFailed = true;
    const err = makeAppServerError(message, code, { preSendFallback: !handshakeCompleted });
    rejectAllPending(err);
    safeCall(onProtocolError, err);
  };

  const outStreamer = createLineStreamer(
    (line, meta) => {
      if (meta?.truncated) {
        triggerProtocolFailure("line_overflow", "codex app-server 输出单行超过上限");
        return;
      }
      const trimmed = String(line || "").trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        triggerProtocolFailure("invalid_protocol_line", "codex app-server 输出非合法 JSON 行");
        return;
      }
      if (!isPlainObj(msg)) {
        triggerProtocolFailure("invalid_protocol_line", "codex app-server 协议帧必须为 JSON 对象");
        return;
      }
      if (msg.jsonrpc !== undefined && msg.jsonrpc !== "2.0") {
        triggerProtocolFailure("invalid_protocol_line", "codex app-server 返回了非 JSON-RPC 2.0 帧");
        return;
      }

      const hasId = msg.id !== undefined && msg.id !== null;
      const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

      // 1) 服务端带 id 请求：立即确定性拒绝或返回错误，绝不挂死或自动批准。
      if (hasId && hasMethod) {
        safeCall(onServerRequest, msg.method);
        const body = handleCodexServerRequest(msg.method);
        writeLine({ jsonrpc: "2.0", id: msg.id, ...body });
        return;
      }

      // 2) 出站请求的响应帧。
      if (hasId && !hasMethod) {
        const key = makeRpcIdKey(msg.id);
        const entry = pending.get(key);
        if (!entry) return;
        pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error !== undefined && msg.error !== null) {
          const rpcErr = isPlainObj(msg.error) ? msg.error : { message: String(msg.error) };
          const rawDataText = rpcErr.data !== undefined
            ? (typeof rpcErr.data === "string" ? rpcErr.data : JSON.stringify(rpcErr.data))
            : "";
          const err = makeAppServerError(
            rpcErr.message || `rpc_error_${rpcErr.code ?? "unknown"}`,
            "rpc_error",
            { rpcCode: rpcErr.code }
          );
          err.rawDataText = rawDataText.slice(0, 1000);
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // 3) 服务端通知（无 id）：严禁回包。
      if (hasMethod && !hasId) {
        safeCall(onNotification, msg.method, isPlainObj(msg.params) ? msg.params : {});
        return;
      }

      triggerProtocolFailure("invalid_protocol_line", "codex app-server 返回了无法识别的协议帧");
    },
    {
      maxLineBytes,
      onOverflow: () => {
        triggerProtocolFailure("line_overflow", "codex app-server 输出单行超过上限");
      },
    }
  );

  let exitNotified = false;
  const finishExit = (reason) => {
    if (exitNotified) return;
    exitNotified = true;
    exited = true;
    closed = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    outStreamer?.flush();
    const err = makeAppServerError(reason || "codex app-server exited", "app_server_exited", {
      preSendFallback: !handshakeCompleted,
      disconnected: true,
    });
    rejectAllPending(err);
    safeCall(onExit, { code: exitCode, signal: exitSignal, reason: err.message });
    if (resolveExit) {
      const fn = resolveExit;
      resolveExit = null;
      fn();
    }
  };

  try {
    child = spec.args === null ? spawn(spec.file, spec.options) : spawn(spec.file, spec.args, spec.options);
  } catch (err) {
    const wrapped = makeAppServerError(err?.message || "spawn_failed", "spawn_failed", { preSendFallback: true });
    markStdioClosed();
    finishExit(wrapped.message);
    throw wrapped;
  }

  safeCall(onSpawn, child);

  child.stdout?.on("data", (chunk) => {
    outStreamer?.push(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    stderrCap.push(chunk);
  });
  child.stdin?.on("error", () => {
    // EPIPE 等管道断开交由 exit/close 统一收口，防止未捕获异常。
  });
  child.on("error", (err) => {
    if (!child.pid) {
      markStdioClosed();
      finishExit(`spawn_error:${err?.code || "error"}`);
      return;
    }
    if (closed) {
      markStdioClosed();
      finishExit(`spawn_error:${err?.code || "error"}`);
    }
  });
  child.on("exit", (code, sig) => {
    exitCode = code;
    exitSignal = sig;
    exited = true;
    // 若 close() 已启动，由 close() 负责 POSIX 进程组排空与孙进程清理，避免 drainTimer 抢先关流掩盖孙进程。
    if (!drainTimer && !closePromise) {
      drainTimer = setTimeout(() => {
        for (const s of [child.stdin, child.stdout, child.stderr]) {
          try { s?.destroy(); } catch {}
        }
        finishExit(`exited(code=${code},signal=${sig || "none"})`);
      }, 500);
      if (typeof drainTimer.unref === "function") drainTimer.unref();
    }
  });
  child.on("close", (code, sig) => {
    if (exitCode === null) exitCode = code;
    if (exitSignal === null) exitSignal = sig;
    closed = true;
    markStdioClosed();
    finishExit(`closed(code=${code},signal=${sig || "none"})`);
  });

  const request = (method, params, { timeoutMs = 15_000 } = {}) => {
    if (protocolFailed) {
      return Promise.reject(makeAppServerError("codex app-server 协议已失效", "protocol_failed"));
    }
    if (closed || exited || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(
        makeAppServerError("codex app-server 连接已关闭", "app_server_exited", { disconnected: true })
      );
    }
    if (pending.size >= maxPendingRequests) {
      return Promise.reject(makeAppServerError("codex app-server 待处理请求超过上限", "too_many_pending_requests"));
    }
    const id = nextId++;
    const key = makeRpcIdKey(id);
    const safeTimeoutMs = Math.max(50, Math.floor(Number(timeoutMs) || 15_000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(key)) return;
        pending.delete(key);
        reject(makeAppServerError(`codex app-server ${method} timeout`, "timeout", { timedOut: true }));
      }, safeTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      pending.set(key, { resolve, reject, timer, method });
      const ok = writeLine({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      if (!ok) {
        clearTimeout(timer);
        pending.delete(key);
        reject(makeAppServerError("codex app-server stdin 不可写", "stdin_error", { disconnected: true }));
      }
    });
  };

  const notify = (method, params) => {
    return writeLine({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  };

  const close = ({ gracefulStdin = handshakeCompleted, stdinGraceMs = 300, interrupted = false } = {}) => {
    if (closePromise) return closePromise;
    closed = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    const forceGroupKill = Boolean(interrupted && platform !== "win32" && child?.pid);
    closePromise = (async () => {
      if (exited && exitNotified && stdioClosed && !forceGroupKill) {
        return { exited: true, cleanupFailed };
      }
      // 仅在握手成功后才先关 stdin 等待优雅退出；握手失败/超时直接杀进程，避免兼容型 stdin 批处理替身误触发执行。
      if (gracefulStdin && !exited) {
        try { child.stdin?.end(); } catch {}
        if (stdinGraceMs > 0) {
          await waitWithTimeout(exitPromise, stdinGraceMs);
        }
      }
      if (!exited) {
        const termSent = killEntryProcess(child, "SIGTERM", { exited, platform });
        if (termSent) {
          await waitWithTimeout(exitPromise, Math.min(500, Math.max(100, Math.floor(killConfirmMs / 2))));
        }
        if (!exited) {
          killEntryProcess(child, "SIGKILL", { exited, platform });
          const waited = await waitWithTimeout(exitPromise, killConfirmMs);
          if (waited.timedOut && !exited) {
            cleanupFailed = true;
            logger?.warn?.("[codex-app-server] 子进程强杀后仍未确认退出");
          }
        }
      }
      // POSIX 主进程已退出但 stdio 仍未关闭（常见于占管道的孙进程），或中断收口时即便 stdioClosed 已为 true，也尽力向进程组补发 SIGTERM -> SIGKILL。
      if (exited && (!stdioClosed || forceGroupKill)) {
        if (platform !== "win32" && child?.pid) {
          if (!stdioClosed) {
            const shortDrainMs = Math.min(150, Math.max(50, Math.floor(killConfirmMs / 4)));
            await waitWithTimeout(stdioClosePromise, shortDrainMs);
          }
          if (!stdioClosed || forceGroupKill) {
            const termSent = killEntryProcess(child, "SIGTERM", { exited: true, platform });
            if (termSent) {
              const termWaitMs = Math.min(400, Math.max(100, Math.floor(killConfirmMs / 2)));
              if (!stdioClosed) {
                await waitWithTimeout(stdioClosePromise, termWaitMs);
              } else {
                const deadline = Date.now() + termWaitMs;
                while (Date.now() < deadline) {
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
              await waitWithTimeout(stdioClosePromise, Math.min(600, killConfirmMs));
            }
          }
        } else {
          await waitWithTimeout(stdioClosePromise, Math.min(600, killConfirmMs));
        }
      }
      if (!stdioClosed) {
        for (const s of [child?.stdin, child?.stdout, child?.stderr]) {
          try { s?.destroy(); } catch {}
        }
        await waitWithTimeout(stdioClosePromise, 200);
        markStdioClosed();
      }
      if (!exitNotified) {
        finishExit(`closed(code=${exitCode},signal=${exitSignal || "none"})`);
      }
      return { exited: exited || exitNotified, cleanupFailed };
    })();
    return closePromise;
  };

  return {
    get child() { return child; },
    get exited() { return exited; },
    get stdioClosed() { return stdioClosed; },
    get protocolFailed() { return protocolFailed; },
    get exitCode() { return exitCode; },
    get exitSignal() { return exitSignal; },
    get cleanupFailed() { return cleanupFailed; },
    get stderrText() { return stderrCap.text(); },
    markHandshakeCompleted() { handshakeCompleted = true; },
    request,
    notify,
    close,
    waitExit: () => exitPromise,
  };
}

// 显式刷新专用的 Codex app-server model/list 分页探测；严禁在 5 秒巡检或周期巡检中调用。
export async function probeCodexAppServerModels({
  bin,
  cwd = os.homedir(),
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  timeoutMs = DEFAULT_MODEL_PROBE_TIMEOUT_MS,
  maxPages = DEFAULT_MODEL_PROBE_MAX_PAGES,
  fsImpl = fs,
  signal = null,
} = {}) {
  const cleanBin = String(bin || "").trim();
  if (!cleanBin) return { ok: false, reason: "missing_bin" };
  if (signal?.aborted) return { ok: false, reason: "aborted" };

  const effectiveTimeoutMs = Math.max(500, Math.floor(Number(timeoutMs) || DEFAULT_MODEL_PROBE_TIMEOUT_MS));
  const deadline = Date.now() + effectiveTimeoutMs;
  const remainingMs = () => Math.max(100, deadline - Date.now());
  const safeMaxPages = Math.max(1, Math.min(50, Math.trunc(Number(maxPages) || DEFAULT_MODEL_PROBE_MAX_PAGES)));

  let client = null;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    void client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
  };
  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    client = createCodexAppServerClient({
      bin: cleanBin,
      cwd: cwd || homeDir || os.homedir(),
      env,
      platform,
      fsImpl,
    });

    const initTimeout = Math.min(remainingMs(), DEFAULT_INIT_TIMEOUT_MS);
    await client.request(
      "initialize",
      {
        clientInfo: {
          name: "a2a-hub",
          title: "a2a-hub",
          version: CODEX_APP_SERVER_CLIENT_VERSION,
        },
        capabilities: null,
      },
      { timeoutMs: initTimeout }
    );
    if (aborted || signal?.aborted) return { ok: false, reason: "aborted" };
    client.markHandshakeCompleted();
    client.notify("initialized");

    const models = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let defaultModelId = "";
    let cursor = "";

    for (let page = 0; page < safeMaxPages; page += 1) {
      if (aborted || signal?.aborted) return { ok: false, reason: "aborted" };
      if (Date.now() >= deadline) return { ok: false, reason: "timeout" };
      const res = await client.request(
        "model/list",
        {
          includeHidden: false,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
        { timeoutMs: remainingMs() }
      );
      if (!isPlainObj(res) || !Array.isArray(res.data)) {
        return { ok: false, reason: "invalid_model_list" };
      }
      for (const item of res.data) {
        if (!isPlainObj(item)) continue;
        if (item.hidden === true) continue;
        const rawId = typeof item.id === "string" ? item.id : (typeof item.model === "string" ? item.model : "");
        const id = rawId.trim();
        if (!id || /\s/.test(id) || seenIds.has(id) || !isValidModelInput(id)) continue;
        seenIds.add(id);

        const label = typeof item.displayName === "string" ? item.displayName.trim().slice(0, 120) : "";
        const entry = {
          id,
          ...(label && label !== id ? { label } : {}),
        };
        if (Array.isArray(item.supportedReasoningEfforts)) {
          const vals = [];
          const seenLv = new Set();
          for (const eff of item.supportedReasoningEfforts) {
            const rawEff = typeof eff === "string" ? eff : (isPlainObj(eff) ? eff.reasoningEffort : "");
            const lv = normalizeThinkingLevel(typeof rawEff === "string" ? rawEff : "", { strict: false });
            if (!lv || seenLv.has(lv)) continue;
            seenLv.add(lv);
            const desc = isPlainObj(eff) && typeof eff.description === "string" ? eff.description.trim().slice(0, 80) : "";
            vals.push(desc ? { id: lv, label: lv } : { id: lv });
          }
          if (vals.length > 0) {
            entry.thinking_values = vals;
          } else {
            entry.options = { thinking: false };
          }
        }
        if (item.isDefault === true && !defaultModelId) {
          defaultModelId = id;
        }
        if (models.length < CODEX_MAX_MODELS) {
          models.push(entry);
        }
      }

      const nextCursor = typeof res.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : "";
      if (!nextCursor) {
        // 完整分页拉取成功：空目录走 explicit empty suggested 以清除旧账号缓存；非空走权威目录替换旧目录。
        if (models.length === 0) {
          return {
            ok: true,
            models: [],
            model_catalog: [],
            detected_model: "",
            authoritative: false,
            catalog_mode: "suggested",
          };
        }
        return {
          ok: true,
          models: models.map((m) => m.id),
          model_catalog: models,
          detected_model: defaultModelId,
          authoritative: true,
          catalog_mode: "authoritative",
        };
      }
      if (seenCursors.has(nextCursor) || page >= safeMaxPages - 1) {
        return { ok: false, reason: "pagination_limit" };
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { ok: false, reason: "pagination_limit" };
  } catch (err) {
    return { ok: false, reason: safeCodeToken(err?.code || "probe_failed", "probe_failed") };
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (client) {
      await client.close({ stdinGraceMs: 250 });
    }
  }
}

// 适配 PR6-A startExecution(ctx) 接口的 Codex app-server 原生执行适配器。
export function createCodexAppServerAdapter({
  bin,
  worker = null,
  policy = null,
  promptText = "",
  cwd = os.homedir(),
  model = "",
  effort = "",
  sessionId = "",
  outputSchema = null,
  timeoutSec = 900,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  signal = null,
  confirmReplayGuard = null,
  coldSteerMode = "none",
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  threadTimeoutMs = DEFAULT_THREAD_TIMEOUT_MS,
  turnStartTimeoutMs = DEFAULT_TURN_START_TIMEOUT_MS,
  steerTimeoutMs = DEFAULT_STEER_TIMEOUT_MS,
  interruptGraceMs = DEFAULT_INTERRUPT_GRACE_MS,
  killConfirmMs = DEFAULT_KILL_CONFIRM_MS,
  maxPendingRequests = DEFAULT_MAX_PENDING_REQUESTS,
  onSpawn = null,
  onTranscriptEvent = null,
  onPlanUpdate = null,
  onSubagentActivity = null,
  onServerRequest = null,
  onPreSendFallback = null,
  logger = null,
} = {}) {
  let client = null;
  let ctrlRef = null;
  let activeThreadId = "";
  let activeTurnId = "";
  let actualModel = "";
  let turnStartInFlight = false;
  let turnStartAttempted = false;
  let turnCompleted = false;
  let turnTerminalStatus = "";
  let interrupted = false;
  let closing = false;
  let sawTool = false;
  let finalAnswerText = "";
  let lastUnphasedAssistantText = "";
  let latestUsage = null;
  let lastFatalErrorMeta = null;
  let lastFatalErrorMessage = "";
  let protocolError = null;
  let sawLineOverflow = false;
  let sawCorruptJsonl = false;
  let preTurnBuffer = [];
  let preTurnBufferOverflow = false;
  let resolveTurnDone = null;
  let turnDonePromise = null;
  let interruptPromise = null;
  let runPromise = null;
  let settled = false;
  let steerClosed = false;
  let lastTodoSig = "";
  const inFlightSteers = new Set();

  const resolveDone = () => {
    if (resolveTurnDone) {
      const fn = resolveTurnDone;
      resolveTurnDone = null;
      fn();
    }
  };

  const buildParsed = ({
    isError = false,
    hasFinalResult = false,
    text = "",
    errorMeta = null,
  } = {}) => ({
    structured: true,
    hasFinalResult: Boolean(hasFinalResult),
    hasExtractedText: Boolean(String(text || "").trim()),
    text: String(text || ""),
    stageText: "",
    sessionId: activeThreadId,
    runId: activeTurnId,
    actualModel,
    usage: latestUsage ? { ...latestUsage } : null,
    isError: Boolean(isError),
    needsInput: false,
    sawTool,
    errorMeta: errorMeta || lastFatalErrorMeta || null,
    lineOverflow: sawLineOverflow,
    corruptJsonl: sawCorruptJsonl,
    invalidJsonl: false,
    invalidJson: false,
    mixedProtocol: false,
    lateFinalAnswer: false,
  });

  const buildResultPayload = ({
    code = 1,
    sig = null,
    timedOut = false,
    isError = false,
    hasFinalResult = false,
    text = "",
    stderr = "",
    errorMeta = null,
    preSend = false,
  } = {}) => ({
    code,
    signal: sig,
    timedOut: Boolean(timedOut),
    stdout: "",
    stderr: String(stderr || client?.stderrText || ""),
    sessionId: activeThreadId || String(sessionId || "").trim(),
    runId: activeTurnId,
    protocol: CODEX_APP_SERVER_PROTOCOL,
    ...(sawLineOverflow ? { stdoutLineOverflow: true } : {}),
    ...(turnStartAttempted ? { writeAttempted: true, sawBusinessProgress: true } : {}),
    ...(preSend ? { preSend: true } : {}),
    parsed: buildParsed({ isError, hasFinalResult, text, errorMeta }),
  });

  const handlePlanNotification = (params, sourceTime) => {
    const snap = normalizePlanSnapshot(params.plan);
    if (!snap) return;
    const isChanged = snap.sig !== lastTodoSig;
    lastTodoSig = snap.sig;
    safeCall(onPlanUpdate, {
      completed: snap.completed,
      total: snap.total,
      activeTitle: snap.activeTitle,
      sig: snap.sig,
      changed: isChanged,
      sourceTime,
    });
  };

  const handleItemNotification = (method, params) => {
    const it = params.item;
    if (!isPlainObj(it)) return;
    const isStarted = method === "item/started";
    const isCompleted = method === "item/completed";
    if (!isStarted && !isCompleted) return;
    const itType = typeof it.type === "string" ? it.type.trim() : "";
    const itId = typeof it.id === "string" || typeof it.id === "number" ? String(it.id).trim() : "";
    const sourceTime = parseValidIsoTime(it.createdAt ?? it.created_at ?? params.timestamp ?? "");

    // 严禁读取 reasoning 内容进入回执或过程摘录。
    if (itType === "reasoning") {
      ctrlRef?.emitProgress({ stage: "thinking", detail: "thinking" });
      return;
    }

    if (itType === "agentMessage") {
      if (isCompleted) {
        const rawPhase = typeof it.phase === "string" ? it.phase.trim().toLowerCase() : "";
        const text = typeof it.text === "string" ? it.text : "";
        if (rawPhase === "commentary") {
          ctrlRef?.emitProgress({ stage: "responding", detail: "responding" });
          safeCall(
            onTranscriptEvent,
            {
              type: "item.completed",
              ...(sourceTime ? { timestamp: sourceTime } : {}),
              item: { id: itId, type: "agent_message", phase: "commentary", text },
            },
            { rawType: "item.completed" }
          );
        } else if (rawPhase === "final_answer") {
          if (text) finalAnswerText = text;
          ctrlRef?.emitProgress({ stage: "responding", detail: "responding" });
          safeCall(
            onTranscriptEvent,
            {
              type: "item.completed",
              ...(sourceTime ? { timestamp: sourceTime } : {}),
              item: { id: itId, type: "agent_message", phase: "final_answer", text },
            },
            { rawType: "item.completed" }
          );
        } else if (!rawPhase && text) {
          // 无 phase 的主助手消息仅在 turn.status === "completed" 且无 final_answer 时使用，且不进入过程摘录。
          lastUnphasedAssistantText = text;
          ctrlRef?.emitProgress({ stage: "responding", detail: "responding" });
        }
      }
      return;
    }

    if (itType === "collabAgentToolCall") {
      sawTool = true;
      ctrlRef?.emitProgress({
        stage: isStarted ? "tool_use" : "tool_result",
        detail: isStarted ? "tool: collab_tool_call" : "tool done: collab_tool_call",
      });
      safeCall(
        onTranscriptEvent,
        {
          type: isStarted ? "item.started" : "item.completed",
          ...(sourceTime ? { timestamp: sourceTime } : {}),
          item: {
            id: itId,
            type: "collab_tool_call",
            tool: normalizeCollabToolName(it.tool),
            status: normalizeCollabStatus(it.status),
          },
        },
        { rawType: isStarted ? "item.started" : "item.completed" }
      );
      return;
    }

    if (itType === "subAgentActivity") {
      const rawStatus = String(it.status ?? it.state ?? "").trim().toLowerCase();
      let normStatus = "";
      if (["started", "running", "working", "inprogress", "in_progress", "pending"].includes(rawStatus)) {
        normStatus = "started";
      } else if (["completed", "done", "succeeded", "finished"].includes(rawStatus)) {
        normStatus = "completed";
      } else if (["failed", "error"].includes(rawStatus)) {
        normStatus = "failed";
      } else if (["interrupted", "canceled", "cancelled", "aborted"].includes(rawStatus)) {
        normStatus = "interrupted";
      }
      if (normStatus && itId) {
        const rawTitle = typeof it.title === "string" ? it.title : (typeof it.label === "string" ? it.label : "");
        safeCall(onSubagentActivity, {
          id: itId,
          status: normStatus,
          title: rawTitle,
          sourceTime,
        });
      }
      return;
    }

    const mappedSnake = mapToolItemToSnake(itType);
    if (mappedSnake) {
      sawTool = true;
      ctrlRef?.emitProgress({
        stage: isStarted ? "tool_use" : "tool_result",
        detail: isStarted ? `tool: ${mappedSnake}` : `tool done: ${mappedSnake}`,
      });
      safeCall(
        onTranscriptEvent,
        {
          type: isStarted ? "item.started" : "item.completed",
          ...(sourceTime ? { timestamp: sourceTime } : {}),
          item: { id: itId, type: mappedSnake },
        },
        { rawType: isStarted ? "item.started" : "item.completed" }
      );
      return;
    }

    if (itType === "plan") {
      ctrlRef?.emitProgress({ stage: "running", detail: "running" });
    }
  };

  const processTurnNotification = (method, params) => {
    if (turnCompleted) return;
    const msgThreadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    if (!activeThreadId || msgThreadId !== activeThreadId) return;

    if (method === "turn/started" || method === "turn/completed") {
      const turnObj = isPlainObj(params.turn) ? params.turn : null;
      const msgTurnId = typeof turnObj?.id === "string" ? turnObj.id.trim() : "";
      if (!activeTurnId || msgTurnId !== activeTurnId) return;
      if (typeof turnObj?.model === "string" && turnObj.model.trim()) {
        actualModel = turnObj.model.trim();
      }
      if (method === "turn/started") {
        ctrlRef?.emitProgress({ stage: "running", detail: "turn started" });
        return;
      }
      const status = typeof turnObj?.status === "string" ? turnObj.status.trim() : "";
      if (status === "inProgress" || !status) return;
      if (isPlainObj(turnObj?.usage)) {
        const u = normalizeCodexTokenUsage(turnObj.usage);
        if (u) latestUsage = u;
      }
      if (status === "failed") {
        const errMeta = extractCodexErrorMeta(turnObj?.error);
        if (errMeta) lastFatalErrorMeta = errMeta;
        if (typeof turnObj?.error?.message === "string" && turnObj.error.message.trim()) {
          lastFatalErrorMessage = safeShortMessage(turnObj.error.message);
        }
      }
      turnTerminalStatus = status;
      turnCompleted = true;
      steerClosed = true;
      resolveDone();
      return;
    }

    const msgTurnId = typeof params.turnId === "string" ? params.turnId.trim() : "";
    if (!activeTurnId || msgTurnId !== activeTurnId) return;

    if (method === "item/started" || method === "item/completed") {
      handleItemNotification(method, params);
      return;
    }

    if (method === "turn/plan/updated") {
      const sourceTime = parseValidIsoTime(params.timestamp ?? "");
      handlePlanNotification(params, sourceTime);
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      // 权威 token 快照覆盖更新，严禁重复累加。
      const usage = normalizeCodexTokenUsage(params.tokenUsage);
      if (usage) latestUsage = usage;
      return;
    }

    if (method === "error") {
      if (params.willRetry === true) {
        return;
      }
      const errMeta = extractCodexErrorMeta(params.error);
      if (errMeta) lastFatalErrorMeta = errMeta;
      if (typeof params.error?.message === "string" && params.error.message.trim()) {
        lastFatalErrorMessage = safeShortMessage(params.error.message);
      }
      ctrlRef?.emitProgress({ stage: "error", detail: "error" });
    }
  };

  const failPreTurnBufferOverflow = (turnIdOverride = "") => {
    const already = preTurnBufferOverflow;
    preTurnBufferOverflow = true;
    if (!protocolError) {
      protocolError = makeAppServerError(
        "codex app-server 通知缓冲溢出，已中止当前轮次",
        "pre_turn_buffer_overflow",
        { preSendFallback: false }
      );
    }
    steerClosed = true;
    closing = true;
    preTurnBuffer = [];
    const targetTurnId = String(turnIdOverride || activeTurnId || "").trim();
    if (!already && activeThreadId && targetTurnId && !turnCompleted && client && !client.exited) {
      void client
        .request(
          "turn/interrupt",
          { threadId: activeThreadId, turnId: targetTurnId },
          { timeoutMs: Math.min(1000, interruptGraceMs) }
        )
        .catch(() => {});
    }
    resolveDone();
    void client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
  };

  const onNotification = (method, params) => {
    if (turnStartInFlight && !activeTurnId) {
      if (preTurnBuffer.length < MAX_PRE_TURN_BUFFER) {
        preTurnBuffer.push({ method, params });
      } else {
        failPreTurnBufferOverflow();
      }
      return;
    }
    processTurnNotification(method, params);
  };

  const flushPreTurnBuffer = () => {
    const buffered = preTurnBuffer;
    preTurnBuffer = [];
    for (const ev of buffered) {
      processTurnNotification(ev.method, ev.params);
    }
  };

  return {
    mode: "codex_app_server",
    steerMode: "native",
    isSteerReady() {
      return Boolean(
        activeThreadId &&
        activeTurnId &&
        !turnCompleted &&
        !closing &&
        !steerClosed &&
        !interrupted &&
        client &&
        !client.exited
      );
    },
    closeSteerWindow() {
      steerClosed = true;
    },
    start(ctrl) {
      ctrlRef = ctrl;
      const execSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      const cleanBin = String(bin || "").trim();
      const effPolicy = policy || (worker ? resolveCodexAppServerPolicy(worker, { platform }) : null);

      const maybeFallbackBeforeSend = (err) => {
        if (err?.preSendFallback && !ctrl.hasAttemptedBusinessSend() && !ctrl.isInterrupted() && !interrupted) {
          ctrl.transitionModeBeforeSend("cold_cli", coldSteerMode, "fallback_to_cold");
          safeCall(onPreSendFallback, err);
        }
      };

      const run = async () => {
        if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
          settled = true;
          return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
        }

        if (!cleanBin) {
          const err = makeAppServerError("missing codex binary", "missing_bin", { preSendFallback: true });
          maybeFallbackBeforeSend(err);
          throw err;
        }
        if (!effPolicy || effPolicy.supported !== true) {
          const err = makeAppServerError(
            `unsupported codex policy: ${effPolicy?.reason || "unsupported_local_flags"}`,
            effPolicy?.reason || "unsupported_local_flags",
            { preSendFallback: true }
          );
          maybeFallbackBeforeSend(err);
          throw err;
        }

        turnDonePromise = new Promise((resolve) => {
          resolveTurnDone = resolve;
        });

        try {
          // 1) 准备期：spawn -> initialize -> initialized -> thread/start|resume（尚未调 confirmReplayGuard）。
          try {
            client = createCodexAppServerClient({
              bin: cleanBin,
              cwd,
              env,
              platform,
              fsImpl,
              maxPendingRequests,
              killConfirmMs,
              logger,
              onSpawn: (child) => {
                ctrl.attachChild(child, { owned: true });
                safeCall(onSpawn, child);
              },
              onServerRequest,
              onNotification,
              onProtocolError: (err) => {
                if (!protocolError) protocolError = err;
                if (err.code === "line_overflow") sawLineOverflow = true;
                else if (err.code === "invalid_protocol_line") sawCorruptJsonl = true;
                resolveDone();
                void client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
              },
              onExit: () => {
                resolveDone();
              },
            });
          } catch (err) {
            if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
              return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
            }
            const wrapped = err?.preSendFallback !== undefined
              ? err
              : makeAppServerError(err?.message || "spawn_failed", err?.code || "spawn_failed", { preSendFallback: true });
            maybeFallbackBeforeSend(wrapped);
            throw wrapped;
          }

          const onAbort = () => {
            void this.interrupt("canceled");
          };
          execSignal.addEventListener("abort", onAbort, { once: true });

          try {
            try {
              await client.request(
                "initialize",
                {
                  clientInfo: {
                    name: "a2a-hub",
                    title: "a2a-hub",
                    version: CODEX_APP_SERVER_CLIENT_VERSION,
                  },
                  capabilities: null,
                },
                { timeoutMs: initTimeoutMs }
              );
              client.markHandshakeCompleted();
              client.notify("initialized");
            } catch (err) {
              if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
                return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
              }
              const wrapped = makeAppServerError(
                err?.message || "initialize_failed",
                err?.code === "timeout" ? "initialize_timeout" : (err?.code || "initialize_failed"),
                { preSendFallback: true }
              );
              maybeFallbackBeforeSend(wrapped);
              throw wrapped;
            }

            if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
              return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
            }

            const cleanResumeId = String(sessionId || "").trim();
            const cleanModel = String(model || "").trim();
            const threadParams = {
              ...(cleanResumeId ? { threadId: cleanResumeId } : {}),
              cwd,
              ...(cleanModel && isValidModelInput(cleanModel) ? { model: cleanModel } : {}),
              sandbox: effPolicy.sandbox,
              approvalPolicy: effPolicy.approvalPolicy,
            };

            let threadRes;
            try {
              threadRes = await client.request(
                cleanResumeId ? "thread/resume" : "thread/start",
                threadParams,
                { timeoutMs: threadTimeoutMs }
              );
            } catch (err) {
              if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
                return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
              }
              // thread/resume 因旧会话不存在失败时保留 staleSession 语义，严禁静默丢上下文切冷执行。
              if (cleanResumeId && isStaleThreadError(err)) {
                activeThreadId = cleanResumeId;
                throw makeAppServerError(
                  `thread not found: ${cleanResumeId}`,
                  "thread_not_found",
                  { preSendFallback: false, staleSession: true }
                );
              }
              const wrapped = makeAppServerError(
                err?.message || "thread_init_failed",
                err?.code || "thread_init_failed",
                { preSendFallback: true }
              );
              maybeFallbackBeforeSend(wrapped);
              throw wrapped;
            }

            const returnedThreadId = typeof threadRes?.thread?.id === "string" ? threadRes.thread.id.trim() : "";
            if (!returnedThreadId) {
              const wrapped = makeAppServerError("thread response missing thread.id", "invalid_thread_response", {
                preSendFallback: true,
              });
              maybeFallbackBeforeSend(wrapped);
              throw wrapped;
            }
            activeThreadId = returnedThreadId;
            if (typeof threadRes?.model === "string" && threadRes.model.trim()) {
              actualModel = threadRes.model.trim();
            }
            ctrl.emitSessionId(activeThreadId);

            // 2) 业务发送前：再次检查早到取消与连接/协议健康 -> confirmReplayGuard -> markBusinessSendAttempted -> turn/start。
            if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
              return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
            }
            if (client.exited || protocolError) {
              const wrapped = protocolError
                ? makeAppServerError(protocolError.message || "protocol_failed", protocolError.code || "protocol_failed", { preSendFallback: true })
                : makeAppServerError("codex app-server exited before turn/start", "app_server_exited", { preSendFallback: true });
              maybeFallbackBeforeSend(wrapped);
              throw wrapped;
            }
            if (typeof confirmReplayGuard === "function") {
              await confirmReplayGuard();
            }
            if (ctrl.isInterrupted() || execSignal.aborted || interrupted) {
              return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted", preSend: true });
            }

            turnStartAttempted = true;
            ctrl.markBusinessSendAttempted();
            turnStartInFlight = true;

            const cleanEffort = normalizeThinkingLevel(effort, { strict: false });
            const hasOutputSchema = Boolean(isPlainObj(outputSchema) && Object.keys(outputSchema).length > 0);
            const turnParams = {
              threadId: activeThreadId,
              input: [{ type: "text", text: String(promptText ?? "") }],
              cwd,
              approvalPolicy: effPolicy.approvalPolicy,
              ...(cleanModel && isValidModelInput(cleanModel) ? { model: cleanModel } : {}),
              ...(cleanEffort ? { effort: cleanEffort } : {}),
              ...(hasOutputSchema ? { outputSchema } : {}),
            };

            let turnRes;
            try {
              turnRes = await client.request("turn/start", turnParams, { timeoutMs: turnStartTimeoutMs });
            } catch (err) {
              if (interrupted || ctrl.isInterrupted() || execSignal.aborted) {
                return buildResultPayload({ code: null, sig: "SIGTERM", stderr: "aborted" });
              }
              if (preTurnBufferOverflow || protocolError || sawLineOverflow || sawCorruptJsonl) {
                return buildResultPayload({
                  code: 1,
                  isError: true,
                  hasFinalResult: false,
                  text: safeShortMessage(protocolError?.message || "codex app-server 通知缓冲溢出"),
                });
              }
              return buildResultPayload({
                code: 1,
                isError: true,
                text: safeShortMessage(err?.message || "turn_start_failed"),
                errorMeta: err?.errorMeta || null,
              });
            } finally {
              turnStartInFlight = false;
            }

            const startedTurnId = typeof turnRes?.turn?.id === "string" ? turnRes.turn.id.trim() : "";
            if (!startedTurnId) {
              return buildResultPayload({
                code: 1,
                isError: true,
                text: "codex app-server turn/start 未返回有效 turn.id",
              });
            }
            activeTurnId = startedTurnId;
            ctrl.emitRunId(activeTurnId);
            if (preTurnBufferOverflow || protocolError || sawLineOverflow || sawCorruptJsonl) {
              if (preTurnBufferOverflow) {
                failPreTurnBufferOverflow(startedTurnId);
              } else {
                steerClosed = true;
                closing = true;
                resolveDone();
                void client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
              }
              await client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
              return buildResultPayload({
                code: 1,
                isError: true,
                hasFinalResult: false,
                text: safeShortMessage(protocolError?.message || "codex app-server 协议异常"),
              });
            }
            ctrl.emitProgress({ stage: "running", detail: "turn started" });
            ctrl.notifySteerReady();
            flushPreTurnBuffer();

            if (preTurnBufferOverflow || protocolError || sawLineOverflow || sawCorruptJsonl) {
              if (preTurnBufferOverflow) {
                failPreTurnBufferOverflow(startedTurnId);
              } else {
                steerClosed = true;
                closing = true;
                resolveDone();
              }
              await client?.close({ gracefulStdin: false, stdinGraceMs: 0 });
              return buildResultPayload({
                code: 1,
                isError: true,
                hasFinalResult: false,
                text: safeShortMessage(protocolError?.message || "codex app-server 协议异常"),
              });
            }

            const taskTimeoutMs = Math.min(2_147_483_647, Math.max(1000, (Number(timeoutSec) || 900) * 1000));
            const turnWait = await waitWithTimeout(turnDonePromise, taskTimeoutMs);
            if (turnWait.timedOut && !turnCompleted) {
              await this.interrupt("timeout");
              return buildResultPayload({
                code: null,
                sig: "SIGTERM",
                timedOut: true,
                isError: true,
                text: `codex app-server timed out (${timeoutSec}s)`,
              });
            }

            if (interrupted || ctrl.isInterrupted() || turnTerminalStatus === "interrupted") {
              return buildResultPayload({
                code: null,
                sig: "SIGTERM",
                isError: true,
                text: "interrupted",
              });
            }

            if (protocolError || sawLineOverflow || sawCorruptJsonl || preTurnBufferOverflow) {
              return buildResultPayload({
                code: 1,
                isError: true,
                hasFinalResult: false,
                text: safeShortMessage(protocolError?.message || "codex app-server 协议异常"),
              });
            }

            if (!turnCompleted) {
              return buildResultPayload({
                code: 1,
                isError: true,
                hasFinalResult: false,
                text: lastFatalErrorMessage || "codex app-server 在 turn 完成前断开连接",
              });
            }

            if (turnTerminalStatus === "failed") {
              return buildResultPayload({
                code: 1,
                isError: true,
                hasFinalResult: false,
                text: lastFatalErrorMessage || "codex app-server turn failed",
                errorMeta: lastFatalErrorMeta,
              });
            }

            if (turnTerminalStatus === "completed") {
              const selectedFinal = finalAnswerText || lastUnphasedAssistantText;
              if (!selectedFinal.trim()) {
                return buildResultPayload({
                  code: 1,
                  isError: false,
                  hasFinalResult: true,
                  text: "",
                });
              }
              return buildResultPayload({
                code: 0,
                isError: false,
                hasFinalResult: true,
                text: selectedFinal,
              });
            }

            return buildResultPayload({
              code: 1,
              isError: true,
              hasFinalResult: false,
              text: `codex app-server unexpected turn status: ${safeCodeToken(turnTerminalStatus, "unknown")}`,
            });
          } finally {
            execSignal.removeEventListener("abort", onAbort);
            steerClosed = true;
            if (inFlightSteers.size > 0) {
              await waitWithTimeout(Promise.allSettled([...inFlightSteers]), Math.min(2000, steerTimeoutMs));
            }
            closing = true;
            if (client) {
              await client.close({ stdinGraceMs: 300, interrupted: Boolean(interrupted) });
            }
            if (client?.exited) {
              ctrl.markChildExited();
            }
          }
        } finally {
          settled = true;
        }
      };

      runPromise = run();
      return runPromise;
    },
    steer(text) {
      if (
        !activeThreadId ||
        !activeTurnId ||
        turnCompleted ||
        closing ||
        steerClosed ||
        interrupted ||
        !client ||
        client.exited
      ) {
        return {
          delivered: false,
          status: "too_late",
          reason: interrupted ? "interrupted" : "too_late",
        };
      }
      const expectedTurnId = activeTurnId;
      const p = client
        .request(
          "turn/steer",
          {
            threadId: activeThreadId,
            expectedTurnId,
            input: [{ type: "text", text: String(text ?? "") }],
          },
          { timeoutMs: steerTimeoutMs }
        )
        .then(
          (res) => {
            const returnedTurnId = typeof res?.turnId === "string" ? res.turnId.trim() : "";
            if (returnedTurnId && returnedTurnId === expectedTurnId) {
              return { delivered: true, status: "steered", via: "native", runId: expectedTurnId };
            }
            if (returnedTurnId && returnedTurnId !== expectedTurnId) {
              return { delivered: false, status: "too_late", reason: "too_late" };
            }
            return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
          },
          (err) => {
            if (isTurnTooLateError(err)) {
              return { delivered: false, status: "too_late", reason: "too_late" };
            }
            if (err?.timedOut || err?.code === "timeout") {
              return { delivered: false, status: "unknown", reason: "timeout" };
            }
            if (err?.disconnected || err?.code === "app_server_exited" || err?.code === "stdin_error") {
              return { delivered: false, status: "unknown", reason: "network_error" };
            }
            return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
          }
        )
        .finally(() => {
          inFlightSteers.delete(p);
        });
      inFlightSteers.add(p);
      return p;
    },
    interrupt(reason = "canceled") {
      if (interruptPromise) return interruptPromise;
      interrupted = true;
      steerClosed = true;
      closing = true;
      interruptPromise = (async () => {
        if (!client || client.exited) {
          resolveDone();
          if (client) {
            await client.close({ gracefulStdin: false, stdinGraceMs: 0, interrupted: true });
            if (client.exited) ctrlRef?.markChildExited();
          }
          return;
        }
        const canSendInterrupt = Boolean(turnStartAttempted && activeThreadId && activeTurnId && !turnCompleted);
        if (canSendInterrupt) {
          // 发送 turn/interrupt 后宽限 3s 等 turn/completed 或进程退出，超时走进程树清理。
          void client
            .request("turn/interrupt", { threadId: activeThreadId, turnId: activeTurnId }, { timeoutMs: interruptGraceMs })
            .catch(() => {});
          await waitWithTimeout(Promise.race([turnDonePromise || Promise.resolve(), client.waitExit()]), interruptGraceMs);
        }
        resolveDone();
        await client.close({
          gracefulStdin: canSendInterrupt && (turnCompleted || client.exited),
          stdinGraceMs: canSendInterrupt && turnCompleted ? 250 : 0,
          interrupted: true,
        });
        if (client?.exited) {
          ctrlRef?.markChildExited();
        }
      })();
      return interruptPromise;
    },
    async waitClosed({ graceMs = interruptGraceMs } = {}) {
      if (settled && (!client || client.exited)) return { closed: true, timedOut: false };
      const waiters = [];
      if (runPromise) waiters.push(runPromise);
      if (client) waiters.push(client.waitExit());
      if (!waiters.length) return { closed: true, timedOut: false };
      const waited = await waitWithTimeout(Promise.allSettled(waiters), graceMs);
      return { closed: !waited.timedOut, timedOut: waited.timedOut };
    },
  };
}
