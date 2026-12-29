// 零依赖 T3 Streamable HTTP MCP 客户端与任务执行器。
// 仅由 DeviceDaemon 按固定工具名调用，绝不把 T3 内部工具列表暴露给大模型。

import fs from "node:fs";
import path from "node:path";
import { normalizeSteerResultReason, runIdsMatch, safeDecodeRunId } from "./receipt.mjs";
import { isBareWrapperErrorText } from "./failure-classify.mjs";
import { normalizeThinkingLevel, parseT3ModelSelection } from "./thinking.mjs";
import {
  createT3CausalTracker,
  isCandidateTranscriptAssistant,
  parseSubagentMilestone,
  parseTodoListSnapshot,
  T3_ACTIVITY_SCAN_MAX_CHARS_PER_ITEM,
  T3_TRANSCRIPT_BACKFILL_MAX_CHARS,
  T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM,
  T3_TRANSCRIPT_WORKING_MAX_ITEMS,
} from "./t3-transcript.mjs";
import {
  getValidT3McpCredential,
  readLiveT3RuntimeState,
} from "./t3-mcp-auth.mjs";

export const T3_MCP_PROTOCOL_VERSION = "2025-06-18";
export const T3_MCP_WAIT_SLICE_MS = 15_000;
// 单次 wait RPC 在切片之外允许的最大额外等待；T3 挂起不应答时靠它把控制权交回总超时。
const T3_MCP_WAIT_RPC_GRACE_MS = 5_000;
const T3_MCP_RESTART_POLL_MS = 50;
const T3_ACTIVITY_PAGE_LIMIT = 50;
const T3_DEFAULT_MAX_PAGES_PULSE = 4;
const T3_DEFAULT_MAX_PAGES_TERMINAL = 16;
const T3_BACKFILL_MAX_READS = 2;
const T3_RECHECK_ITEMS_PER_PULSE = 4;
const T3_CACHED_ASSISTANT_MAX_ITEMS = 60;
const T3_TRACKED_TODOS_MAX = 20;
const T3_TRACKED_SUBAGENTS_MAX = 50;
const T3_BOUNDARY_READ_LIMIT = 10;
// 这些错误明确表示 T3 未接收/未执行消息，且继续发 restart 也不会成功，steer 失败时不得回退。
const STEER_NO_FALLBACK_CODES = new Set([
  "t3_mcp_unauthorized",
  "t3_mcp_server_offline",
  "t3_mcp_tool_forbidden",
  "thread_not_found",
  "ABORT_ERR",
  "AbortError",
]);
// 网络断开/超时/HTTP 5xx/空响应/会话失效类错误均无法确认 T3 是否已收下消息，严禁回退或重发。
const STEER_UNKNOWN_DELIVERY_CODES = new Set([
  "ABORT_ERR",
  "AbortError",
  "TimeoutError",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "t3_mcp_http_error",
  "t3_mcp_empty",
  "t3_mcp_session_invalid",
]);
const AUTO_UNSUPPORTED_PARAM_CODES = new Set([
  "invalid_mode",
  "unsupported_mode",
  "invalid_argument",
  "invalid_arguments",
  "invalid_params",
  "validation_error",
  "schema_validation_error",
  "-32602",
]);
const GENERIC_MCP_ERROR_CODES = new Set(["", "t3_mcp_tool_error", "t3_mcp_rpc_error"]);
// 严格要求独立词边界的 "mode"（杜绝误匹配 model）且仅匹配否定语义（杜绝误匹配肯定句 is valid）。
const AUTO_STRUCTURED_MODE_REJECT_RE =
  /(?:(?:invalid|unsupported|unknown|unexpected)\s+(?:enum\s+)?(?:value\s+(?:for|of)\s+)?["'`]?(?<![A-Za-z0-9_])mode(?![A-Za-z0-9_])["'`]?|["'`]?(?<![A-Za-z0-9_])mode(?![A-Za-z0-9_])["'`]?\s*(?:[:=]\s*["'`]?auto["'`]?\s*)?(?:is\s+(?:not\s+(?:supported|valid|allowed)|unsupported|invalid|disallowed)|must\s+be\s+one\s+of|not\s+one\s+of))/i;
const AUTO_TEXT_ONLY_MODE_REJECT_RE =
  /(?<![A-Za-z0-9_])(?:unsupported|invalid|unknown)\s+mode(?![A-Za-z0-9_])\s*[:=]?\s*["'`]?auto["'`]?\b|(?<![A-Za-z0-9_])mode(?![A-Za-z0-9_])\s*[:=]\s*["'`]?auto["'`]?\s+is\s+(?:not\s+supported|unsupported|invalid|disallowed)\b|\binvalid\s+enum\s+value\s+for\s+["'`]?(?<![A-Za-z0-9_])mode(?![A-Za-z0-9_])["'`]?\b/i;
const STEER_UNSUPPORTED_FALLBACK_CODES = new Set([
  "thread_not_sendable",
  "steer_not_supported",
  "unsupported_steer",
  "unsupported",
]);

function isTransportOrUncertainError(err) {
  const code = extractToolErrorCode(err);
  const name = String(err?.name || "");
  if (STEER_UNKNOWN_DELIVERY_CODES.has(code) || STEER_UNKNOWN_DELIVERY_CODES.has(name)) return true;
  if (Number(err?.status) >= 500 || Number(err?.statusCode) >= 500) return true;
  const upperCode = code.toUpperCase();
  if (
    upperCode.startsWith("UND_ERR_") ||
    upperCode === "ETIMEDOUT" ||
    upperCode === "ECONNRESET" ||
    upperCode === "ECONNREFUSED" ||
    upperCode === "ENOTFOUND" ||
    upperCode === "EAI_AGAIN"
  ) {
    return true;
  }
  const msg = String(err?.message || "");
  return /\b(?:fetch failed|socket hang up|network\s+error|timed?\s*out|econnreset|econnrefused|etimedout|enotfound|epipe)\b/i.test(msg);
}

function isNoSteerableRunError(err) {
  if (isTransportOrUncertainError(err)) return false;
  const code = extractToolErrorCode(err);
  if (STEER_NO_FALLBACK_CODES.has(code)) return false;
  const lowerCode = code.toLowerCase();
  if (lowerCode === "no_steerable_run" || lowerCode === "threadmanagementnosteerablerunerror") return true;
  const name = String(err?.name || "").toLowerCase();
  if (name === "threadmanagementnosteerablerunerror") return true;
  // 文案兜底仅在通用 MCP 容器码/无专用码时生效，防止 upstream_error/invalid_params 等具体码被文案误判。
  if (!GENERIC_MCP_ERROR_CODES.has(lowerCode)) return false;
  const msg = String(err?.message || "");
  return /ThreadManagementNoSteerableRunError|has no running turn that can be (?:steered|restarted)/i.test(msg);
}

function isAutoModeUnsupportedError(err) {
  // 最优先排除任何传输/不确定错误与明确不可回退错误，绝不因文案包含 mode/"auto" 误触重发。
  if (isTransportOrUncertainError(err)) return false;
  const rawCode = extractToolErrorCode(err);
  if (STEER_NO_FALLBACK_CODES.has(rawCode)) return false;
  const code = rawCode.toLowerCase();
  const rpcCode = String(err?.rpcError?.code ?? "").trim();
  const msg = String(err?.message || "");
  if (code === "invalid_mode" || code === "unsupported_mode") return true;
  if (AUTO_UNSUPPORTED_PARAM_CODES.has(code)) {
    return AUTO_STRUCTURED_MODE_REJECT_RE.test(msg);
  }
  // 只要存在非参数类的内层专用业务码，直接短路返回 false，绝不被外层 rpcCode(-32602) 或文案覆盖。
  if (!GENERIC_MCP_ERROR_CODES.has(code)) return false;
  if (AUTO_UNSUPPORTED_PARAM_CODES.has(rpcCode)) {
    return AUTO_STRUCTURED_MODE_REJECT_RE.test(msg);
  }
  return AUTO_TEXT_ONLY_MODE_REJECT_RE.test(msg);
}

function isExplicitSteerFallbackError(err) {
  if (isTransportOrUncertainError(err)) return false;
  const code = extractToolErrorCode(err).toLowerCase();
  if (STEER_UNSUPPORTED_FALLBACK_CODES.has(code)) return true;
  if (!GENERIC_MCP_ERROR_CODES.has(code)) return false;
  const msg = String(err?.message || "");
  return /mid[- ]turn steer|steer(?:ing)? (?:is )?not supported/i.test(msg);
}
const BOOLEAN_OFF_LEVELS = new Set(["off", "none", "false", "disabled", "no", "0"]);
const T3_MCP_TOOLS = new Set([
  "t3_project_list",
  "t3_project_create",
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_thread_interrupt",
  "t3_thread_read",
  "t3_pending_request",
]);

function makeError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

function headerGet(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) || "");
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want) return String(v || "");
  }
  return "";
}

function parseSseJsonRpc(text, wantId) {
  const lines = String(text || "").split(/\r?\n/);
  let matched = null;
  let last = null;
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const obj = JSON.parse(raw);
      last = obj;
      if (wantId !== undefined && obj && obj.id === wantId) matched = obj;
    } catch {}
  }
  return matched || last;
}

function unwrapToolResult(rpc) {
  if (!rpc || typeof rpc !== "object") {
    throw makeError("T3 MCP 返回空响应", "t3_mcp_empty");
  }
  if (rpc.error) {
    const msg = String(rpc.error.message || rpc.error.code || "t3_mcp_rpc_error");
    const dataCode = String(rpc.error.data?.code || rpc.error.code || "").trim();
    throw makeError(msg, dataCode || "t3_mcp_rpc_error", { rpcError: rpc.error });
  }
  const result = rpc.result;
  if (!result || typeof result !== "object") return result;
  if (result.isError) {
    const text = Array.isArray(result.content)
      ? result.content.map((c) => c?.text || "").join("\n")
      : "";
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    const code = String(parsed?.code || parsed?.error || "t3_mcp_tool_error");
    throw makeError(String(parsed?.message || text || "T3 MCP 工具调用失败"), code, { toolResult: result });
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    const text = result.content.map((c) => (c && c.type === "text" ? c.text : "")).join("\n").trim();
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    }
  }
  return result;
}

function extractToolErrorCode(err) {
  const code = String(err?.code || "").trim();
  if (code) return code;
  const msg = String(err?.message || "");
  if (/thread_not_found/i.test(msg)) return "thread_not_found";
  if (/thread_not_sendable/i.test(msg)) return "thread_not_sendable";
  return "";
}

function titleFromPrompt(promptText) {
  const first = String(promptText || "").trim().split(/\r?\n/, 1)[0] || "a2a-hub task";
  return first.slice(0, 80) || "a2a-hub task";
}

function realpathSafe(target, fsImpl) {
  try {
    return fsImpl.realpathSync(target);
  } catch {
    return path.resolve(String(target || ""));
  }
}

export function buildT3McpModelSelection({
  requestedModel = "",
  thinkingLevel = "",
  modelCatalog = [],
} = {}) {
  // 与 CLI 路径（buildWorkerThinkingCommand）保持同一失败语义：显式参数无法落地时报错，不静默回落默认值。
  const modelId = String(requestedModel || "").trim();
  const level = normalizeThinkingLevel(thinkingLevel, { strict: false });
  const parsed = parseT3ModelSelection(modelId);
  if (parsed && !parsed.valid) {
    throw makeError(
      `T3 Code 模型需使用 <provider>/<model> 格式（例如 grok/grok-4.7），当前值: ${modelId.slice(0, 40)}`,
      "invalid_model",
      { status: 400, statusCode: 400 }
    );
  }
  const options = [];
  if (level) {
    const entry = Array.isArray(modelCatalog) && modelId
      ? modelCatalog.find((m) => m && m.id === modelId) || null
      : null;
    const key = String(entry?.thinking_key || "").trim();
    if (!key) {
      throw makeError(
        `能力卡没有给出模型「${modelId}」的思考参数名，无法传递「${level}」`,
        "thinking_not_supported",
        { status: 400, statusCode: 400 }
      );
    }
    if (String(entry?.thinking_type || "").trim().toLowerCase() === "boolean") {
      options.push({ id: key, value: !BOOLEAN_OFF_LEVELS.has(level.toLowerCase()) });
    } else {
      options.push({ id: key, value: level });
    }
  }
  if (!parsed) return null;
  return {
    instanceId: parsed.provider,
    model: parsed.model,
    ...(options.length ? { options } : {}),
  };
}

export class T3McpClient {
  constructor({
    configDir,
    homeDir,
    env = process.env,
    worker = null,
    fetchImpl = globalThis.fetch,
    fsImpl = fs,
    isAliveFn,
    nowFn = () => Date.now(),
  } = {}) {
    this.configDir = configDir;
    this.homeDir = homeDir;
    this.env = env;
    this.worker = worker;
    this.fetchImpl = fetchImpl;
    this.fsImpl = fsImpl;
    this.isAliveFn = isAliveFn;
    this.nowFn = nowFn;
    this.sessionId = "";
    this.origin = "";
    this.nextRpcId = 1;
    this.initialized = false;
  }

  currentRuntime() {
    const runtime = readLiveT3RuntimeState({
      worker: this.worker,
      homeDir: this.homeDir,
      env: this.env,
      fsImpl: this.fsImpl,
      ...(this.isAliveFn ? { isAliveFn: this.isAliveFn } : {}),
    });
    if (!runtime) {
      throw makeError("T3 Code 服务未运行或 server-runtime.json 不可用", "t3_mcp_server_offline");
    }
    return runtime;
  }

  currentCredential() {
    const cred = getValidT3McpCredential(this.configDir, {
      worker: this.worker,
      homeDir: this.homeDir,
      env: this.env,
      now: this.nowFn(),
      fsImpl: this.fsImpl,
    });
    if (!cred) {
      throw makeError("T3 MCP 凭据无效或已过期", "t3_mcp_unauthorized");
    }
    return cred;
  }

  resetSession() {
    this.sessionId = "";
    this.initialized = false;
  }

  async rawPost(origin, token, body, { signal } = {}) {
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
      headers["mcp-protocol-version"] = T3_MCP_PROTOCOL_VERSION;
    }
    // 严禁携带 Origin：T3 McpHttpServer 见 Origin 直接 403。
    const resp = await this.fetchImpl(`${origin}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    return resp;
  }

  async parseRpcResponse(resp, wantId) {
    if (resp.status === 401) {
      throw makeError("T3 MCP 凭据被拒绝", "t3_mcp_unauthorized", { status: 401 });
    }
    const sid = headerGet(resp.headers, "mcp-session-id");
    if (sid) this.sessionId = sid;
    const ctype = headerGet(resp.headers, "content-type").toLowerCase();
    const text = await resp.text();
    // 仅以 HTTP 404 判定 MCP session 失效，严禁对 200/5xx 响应体做模糊正则猜测触发自动重放。
    if (resp.status === 404) {
      throw makeError("T3 MCP session 失效", "t3_mcp_session_invalid", { status: resp.status });
    }
    if (!resp.ok) {
      // 不保留响应体：上游可能回显 Authorization，错误对象会进日志与回执。
      throw makeError(`T3 MCP HTTP ${resp.status}`, "t3_mcp_http_error", { status: resp.status });
    }
    if (!text) return null;
    if (ctype.includes("text/event-stream")) {
      return parseSseJsonRpc(text, wantId);
    }
    try {
      return JSON.parse(text);
    } catch {
      return parseSseJsonRpc(text, wantId);
    }
  }

  async initialize({ signal } = {}) {
    const runtime = this.currentRuntime();
    const cred = this.currentCredential();
    this.origin = runtime.origin;
    this.resetSession();
    const id = this.nextRpcId++;
    const resp = await this.rawPost(
      runtime.origin,
      cred.access_token,
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: T3_MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "a2a-hub", version: "2.0.0" },
        },
      },
      { signal }
    );
    await this.parseRpcResponse(resp, id);
    const note = await this.rawPost(
      runtime.origin,
      cred.access_token,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { signal }
    );
    if (note.status === 401) {
      throw makeError("T3 MCP 凭据被拒绝", "t3_mcp_unauthorized", { status: 401 });
    }
    this.initialized = true;
  }

  async ensureSession({ signal } = {}) {
    const runtime = this.currentRuntime();
    if (!this.initialized || runtime.origin !== this.origin) {
      await this.initialize({ signal });
    }
    return runtime;
  }

  async rpc(method, params, { signal, retry = true } = {}) {
    await this.ensureSession({ signal });
    const cred = this.currentCredential();
    const runtime = this.currentRuntime();
    if (runtime.origin !== this.origin) {
      this.resetSession();
      await this.initialize({ signal });
    }
    const id = this.nextRpcId++;
    try {
      const resp = await this.rawPost(
        this.origin,
        cred.access_token,
        { jsonrpc: "2.0", id, method, params },
        { signal }
      );
      return await this.parseRpcResponse(resp, id);
    } catch (err) {
      if (retry && (err?.code === "t3_mcp_session_invalid" || err?.code === "t3_mcp_server_offline")) {
        this.resetSession();
        await this.initialize({ signal });
        return await this.rpc(method, params, { signal, retry: false });
      }
      throw err;
    }
  }

  async callTool(name, args = {}, { signal, retry = true } = {}) {
    if (!T3_MCP_TOOLS.has(name)) {
      throw makeError(`拒绝调用未授权的 T3 工具: ${name}`, "t3_mcp_tool_forbidden");
    }
    const rpc = await this.rpc("tools/call", { name, arguments: args }, { signal, retry });
    return unwrapToolResult(rpc);
  }
}

// 本轮有明确标识时，无归属的晚到消息不得覆盖正式回执。旧版无标识答复仅用于回执，绝不用于摘录。
function terminalMessages(readRes, runId) {
  const items = Array.isArray(readRes?.items) ? readRes.items : [];
  const messages = Array.isArray(readRes?.messages) ? readRes.messages : [];
  const id = (entry) => String(entry?.runId || entry?.run_id || "").trim();
  const matches = (entry) => runIdsMatch(id(entry), runId);
  if (!items.some(id) && !messages.some(id)) return readRes;
  if (items.some(matches) || messages.some(matches)) {
    return { items: items.filter(matches), messages: messages.filter(matches) };
  }
  // 旧版委派收尾可能只给首轮标 ID。若线程已切到其他轮次，不取无标识的兜底文本。
  const latest = readRes?.thread?.activeRunId || readRes?.thread?.latestRunId;
  if (!runIdsMatch(latest, runId)) return null;
  return { items: items.filter(m => !id(m)), messages: messages.filter(m => !id(m)) };
}

function inConfirmedRuns(item, confirmedRunIds) {
  const itemRun = String(item?.runId || item?.run_id || "").trim();
  if (!itemRun) return false;
  return confirmedRunIds.some((rid) => runIdsMatch(itemRun, rid));
}

function extractErrorText(val, depth = 0) {
  if (depth > 4 || val === undefined || val === null) return "";
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => extractErrorText(item, depth + 1))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (val && typeof val === "object") {
    for (const key of ["message", "text", "detail", "reason", "error", "content"]) {
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      const nested = extractErrorText(val[key], depth + 1);
      if (nested) return nested;
    }
  }
  return "";
}

function lastAssistantEntry(readRes, { strictRunId = false, confirmedRunIds = [] } = {}) {
  const matches = (item) => !strictRunId || inConfirmedRuns(item, confirmedRunIds);
  const items = Array.isArray(readRes?.items) ? readRes.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!matches(item)) continue;
    const type = String(item?.type || "").toLowerCase();
    if (type === "assistant_message" || type === "assistant" || String(item?.role || "").toLowerCase() === "assistant") {
      const text = extractErrorText(item?.text ?? item?.content);
      if (text) return { text, runId: String(item?.runId ?? item?.run_id ?? "").trim() };
    }
  }
  const messages = Array.isArray(readRes?.messages) ? readRes.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!matches(m)) continue;
    if (String(m?.role || "").toLowerCase() === "assistant") {
      const text = extractErrorText(m?.text ?? m?.content);
      if (text) return { text, runId: String(m?.runId ?? m?.run_id ?? "").trim() };
    }
  }
  return { text: "", runId: "" };
}

function extractSafeFailureMeta(...sources) {
  let code = "";
  let cls = "";
  let resetAt;
  for (const src of sources) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    if (!code && typeof src.code === "string" && src.code.trim()) {
      code = src.code.trim().slice(0, 80);
    }
    if (!cls && typeof src.class === "string" && src.class.trim()) {
      cls = src.class.trim().slice(0, 64);
    }
    if (!cls && typeof src.error_class === "string" && src.error_class.trim()) {
      cls = src.error_class.trim().slice(0, 64);
    }
    if (resetAt === undefined) {
      const rawReset = src.resetAt ?? src.reset_at ?? src.resetsAt ?? src.resets_at;
      if (typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0) {
        resetAt = Math.trunc(rawReset);
      } else if (typeof rawReset === "string") {
        const trimmed = rawReset.trim();
        if (trimmed && trimmed.length <= 128) resetAt = trimmed;
      }
    }
  }
  const meta = {};
  if (code) meta.code = code;
  if (cls) meta.class = cls;
  if (resetAt !== undefined) meta.resetAt = resetAt;
  return Object.keys(meta).length > 0 ? meta : null;
}

function formatErrorEntryText(item) {
  if (!item || typeof item !== "object") return "";
  const title = typeof item.title === "string" ? item.title.trim() : "";
  let body = "";
  for (const cand of [item.text, item.content, item.message, item.failure?.message, item.error]) {
    const extracted = extractErrorText(cand);
    if (extracted) {
      body = extracted;
      break;
    }
  }
  if (title && body) {
    return body.toLowerCase().includes(title.toLowerCase()) ? body : `${title}: ${body}`;
  }
  return title || body || "";
}

function lastErrorEntry(readRes) {
  const entries = [
    ...(Array.isArray(readRes?.messages) ? readRes.messages : []),
    ...(Array.isArray(readRes?.items) ? readRes.items : []),
  ];
  let fallbackFailure = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i];
    if (!item || typeof item !== "object") continue;
    const type = String(item?.type || "").toLowerCase();
    const role = String(item?.role || "").toLowerCase();
    if (type !== "error" && role !== "error") continue;
    const failure = extractSafeFailureMeta(item?.failure);
    if (!fallbackFailure && failure) fallbackFailure = failure;
    const text = formatErrorEntryText(item);
    if (text) return { text, failure: failure || fallbackFailure };
  }
  return { text: "", failure: fallbackFailure };
}

// 失败兜底仅按 error > system/warning 优先级提取人话文本，严禁将普通 assistant_message 冒充为报错。
function lastFallbackText(readRes) {
  const entries = [
    ...(Array.isArray(readRes?.items) ? readRes.items : []),
    ...(Array.isArray(readRes?.messages) ? readRes.messages : []),
  ];
  let errTxt = "";
  let sysTxt = "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i];
    if (!item || typeof item !== "object") continue;
    const type = String(item?.type || "").toLowerCase();
    const role = String(item?.role || "").toLowerCase();
    if (!errTxt && (type === "error" || role === "error")) {
      const text = formatErrorEntryText(item);
      if (text) errTxt = text;
    } else if (!sysTxt && (type === "system" || type === "warning" || role === "system" || role === "warning")) {
      const text = extractErrorText(item?.text ?? item?.content ?? item?.message ?? item?.error);
      if (text) sysTxt = text;
    }
  }
  return errTxt || sysTxt || "";
}

function extractItemIds(item) {
  if (!item || typeof item !== "object") return [];
  const out = [];
  for (const k of ["itemId", "item_id", "messageId", "message_id", "id"]) {
    const v = String(item[k] ?? "").trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

function primaryItemId(item) {
  return extractItemIds(item)[0] || "";
}

function readActivityBoundary(readRes) {
  const thread = readRes?.thread && typeof readRes.thread === "object" ? readRes.thread : null;
  const items = Array.isArray(readRes?.items) ? readRes.items : [];
  const excludeIds = new Set();
  let maxPos = null;
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    for (const eid of extractItemIds(it)) excludeIds.add(eid);
    if (Number.isInteger(it.position) && it.position >= 0) {
      if (maxPos === null || it.position > maxPos) maxPos = it.position;
    }
  }
  const itemCount = Number(thread?.itemCount || 0);
  const unknown = !readRes || !thread || ((itemCount > 0 || items.length > 0) && maxPos === null && excludeIds.size === 0) || (itemCount > 0 && maxPos === null);
  return {
    thread,
    excludeItemIds: [...excludeIds],
    minPositionAfter: maxPos,
    startPosition: maxPos !== null ? maxPos : (itemCount === 0 && items.length === 0 ? -1 : -1),
    unknown,
  };
}

export class T3McpTransport {
  constructor(opts = {}) {
    this.client = opts.client || new T3McpClient(opts);
    this.fsImpl = opts.fsImpl || fs;
    this.activeThreadId = "";
    this.currentRunId = "";
    this.observedRunIds = new Set();
    this.settledRunIds = new Set();
    this.finalReplyTexts = [];
    this._restartsInFlight = 0;
    this._steerInFlight = 0;
    this._steerInFlightWaiters = new Set();
    this._steerClosed = false;
    this._abortWaitSlice = null;
    this.launched = false;
    this.finished = false;
    this.interruptReason = "";
    this._interrupts = new Map();
    this.followUpRunIds = [];
    this.waitAbort = new AbortController();
    this.followWakes = true;
    this._causalTracker = null;
    this._saveTranscriptExcerpts = false;
    this._isTranscriptEnabled = null;
    this._onMilestones = null;
    this._transcriptStopped = false;
    this._cachedAssistantItems = new Map();
    this._trackedTodos = new Map();
    this._trackedSubagents = new Map();
    this._activitySyncPromise = null;
    this._activityPartial = false;
    this._activitySyncedOnce = false;
    this._ownClientRequestIds = new Set();
  }

  _resetTranscriptState({ startPosition = -1, saveTranscriptExcerpts = false, isTranscriptEnabled = null, onMilestones = null } = {}) {
    this._saveTranscriptExcerpts = Boolean(saveTranscriptExcerpts);
    this._isTranscriptEnabled = typeof isTranscriptEnabled === "function" ? isTranscriptEnabled : null;
    this._onMilestones = typeof onMilestones === "function" ? onMilestones : null;
    this._transcriptStopped = false;
    this._cachedAssistantItems = new Map();
    this._trackedTodos = new Map();
    this._trackedSubagents = new Map();
    this._activitySyncPromise = null;
    this._activityPartial = false;
    this._activitySyncedOnce = false;
    this._ownClientRequestIds = new Set();
    this._causalTracker = createT3CausalTracker({
      threadId: this.activeThreadId,
      seedRunIds: [...this.observedRunIds],
      startPosition,
      clientRequestIds: [...this._ownClientRequestIds],
    });
  }

  _ensureCausalTracker(startPosition = -1) {
    if (!this._causalTracker) {
      this._causalTracker = createT3CausalTracker({
        threadId: this.activeThreadId,
        seedRunIds: [...this.observedRunIds],
        startPosition,
        clientRequestIds: [...this._ownClientRequestIds],
      });
    }
    return this._causalTracker;
  }

  _registerOwnRequestId(reqId) {
    const s = String(reqId || "").trim();
    if (!s) return;
    this._ownClientRequestIds.add(s);
    this._causalTracker?.addOwnClientRequestId(s);
  }

  _recordRunId(raw) {
    const s = String(raw || "").trim();
    if (!s) return;
    this.observedRunIds.add(s);
    const decoded = safeDecodeRunId(s);
    if (decoded) this.observedRunIds.add(decoded);
    this._causalTracker?.addSeedRunId(s);
  }

  stopTranscriptCollection() {
    this._transcriptStopped = true;
    this._saveTranscriptExcerpts = false;
    this._onMilestones = null;
    this._cachedAssistantItems.clear();
    this._trackedTodos.clear();
    this._trackedSubagents.clear();
  }

  getConfirmedRunIds() {
    const out = new Set();
    for (const rid of this.observedRunIds) {
      if (rid) out.add(rid);
    }
    if (this._causalTracker) {
      for (const rid of this._causalTracker.getConfirmedRunIds()) {
        if (rid) out.add(rid);
      }
    }
    return [...out];
  }

  getDelegatedIntermediateRunIds(finalRunId = "") {
    if (!this._causalTracker) return [];
    return this._causalTracker.getDelegatedIntermediateRunIds(finalRunId);
  }

  _isSettledRun(raw) {
    const s = String(raw || "").trim();
    if (!s) return false;
    for (const done of this.settledRunIds) {
      if (runIdsMatch(s, done)) return true;
    }
    return false;
  }

  _markSettledRun(raw) {
    const s = String(raw || "").trim();
    if (!s) return;
    this.settledRunIds.add(s);
    const decoded = safeDecodeRunId(s);
    if (decoded) this.settledRunIds.add(decoded);
    this.followUpRunIds = this.followUpRunIds.filter((id) => !runIdsMatch(id, s));
  }

  _enqueueFollowUpRun(raw) {
    const s = String(raw || "").trim();
    if (!s) return false;
    this._recordRunId(s);
    if (this._isSettledRun(s)) return false;
    if (this.currentRunId && runIdsMatch(s, this.currentRunId)) return false;
    if (this.followUpRunIds.some((id) => runIdsMatch(id, s))) return false;
    this.followUpRunIds.push(s);
    return true;
  }

  // 普通完成分支与 settling 结算分支共用同一套后续运行消费逻辑，按 runId 去重并跳过已结算 run。
  _consumeNextFollowUpRun() {
    while (this.followUpRunIds.length > 0) {
      const next = String(this.followUpRunIds.shift() || "").trim();
      if (!next) continue;
      if (this._isSettledRun(next)) continue;
      if (this.currentRunId && runIdsMatch(next, this.currentRunId)) continue;
      this.currentRunId = next;
      this._recordRunId(next);
      return next;
    }
    return "";
  }

  _notifySteerInFlightIdle() {
    if (this._steerInFlight > 0 || this._steerInFlightWaiters.size === 0) return;
    const waiters = [...this._steerInFlightWaiters];
    this._steerInFlightWaiters.clear();
    for (const fn of waiters) {
      try { fn(); } catch {}
    }
  }

  _waitSteersInFlight({ signal = null, timeoutMs = Number.POSITIVE_INFINITY } = {}) {
    if (this._steerInFlight <= 0 || signal?.aborted || timeoutMs <= 0) {
      return Promise.resolve(this._steerInFlight <= 0);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (idle) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this._steerInFlightWaiters.delete(onIdle);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(idle);
      };
      const onIdle = () => done(true);
      const onAbort = () => done(false);
      this._steerInFlightWaiters.add(onIdle);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => done(this._steerInFlight <= 0), Math.max(1, Math.floor(timeoutMs)));
      }
      if (this._steerInFlight <= 0) done(true);
    });
  }

  _switchToRun(runId) {
    const next = String(runId || "").trim();
    if (!next) return false;
    this._recordRunId(next);
    // 已结算的旧 run 绝不能回写覆盖当前 run，防止乱序响应回退旧结果。
    if (this._isSettledRun(next)) return false;
    if (this.currentRunId && runIdsMatch(next, this.currentRunId)) return false;
    this.currentRunId = next;
    // 仅中断当前 15s wait 切片以降低延迟；严禁触发 waitAbort（整单取消）。
    try { this._abortWaitSlice?.(); } catch {}
    return true;
  }

  _applySteerDelivery(delivery, runId, { forceVia = "", read } = {}) {
    if (delivery === "steered") {
      if (runId) this._recordRunId(runId);
      return {
        delivered: true,
        status: "steered",
        via: forceVia || "native",
        delivery,
        ...(read !== undefined ? { read } : {}),
        ...(runId ? { runId } : {}),
      };
    }
    if (delivery === "queued") {
      if (runId) this._enqueueFollowUpRun(runId);
      return {
        delivered: true,
        status: "queued",
        via: forceVia || "queued",
        delivery,
        ...(runId ? { runId } : { tracked: false }),
      };
    }
    if (delivery === "started") {
      if (runId) this._switchToRun(runId);
      return {
        delivered: true,
        status: "started",
        via: forceVia || "started",
        delivery,
        ...(runId ? { runId } : {}),
      };
    }
    if (delivery === "restarted") {
      if (runId) this._switchToRun(runId);
      return {
        delivered: true,
        status: "started",
        via: forceVia || "restart",
        delivery,
        ...(runId ? { runId } : {}),
      };
    }
    return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
  }

  _recordFinalText(raw) {
    if (typeof raw !== "string") return;
    const s = raw.trim();
    if (s) this.finalReplyTexts.push(s);
  }

  getObservedRunIds() {
    return this.getConfirmedRunIds();
  }

  // 计数而非布尔：并发两次 restart 时，先完成的一次不能把仍在途的另一次标记清掉。
  get steerRestartInFlight() {
    return this._restartsInFlight > 0;
  }

  set steerRestartInFlight(v) {
    this._restartsInFlight = v ? Math.max(1, this._restartsInFlight) : 0;
  }

  abortWait(reason) {
    try {
      this.waitAbort.abort(reason ? new Error(String(reason)) : undefined);
    } catch {}
  }

  async resolveProject(targetDir, { signal } = {}) {
    const want = realpathSafe(targetDir, this.fsImpl);
    const projects = [];
    let cursor = 0;
    for (let i = 0; i < 50; i += 1) {
      const page = await this.client.callTool(
        "t3_project_list",
        { cursor, limit: 100 },
        { signal }
      );
      const list = Array.isArray(page?.projects) ? page.projects : [];
      projects.push(...list);
      if (page?.nextCursor === null || page?.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    let best = null;
    let bestLen = -1;
    for (const proj of projects) {
      const root = String(proj?.workspaceRoot || proj?.workspace_root || "").trim();
      if (!root) continue;
      const realRoot = realpathSafe(root, this.fsImpl);
      if (want === realRoot || want.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep)) {
        if (realRoot.length > bestLen) {
          best = proj;
          bestLen = realRoot.length;
        }
      }
    }
    if (best) return best;
    try {
      const created = await this.client.callTool(
        "t3_project_create",
        {
          title: path.basename(want) || "workspace",
          workspaceRoot: targetDir,
          createWorkspaceRootIfMissing: false,
        },
        { signal }
      );
      if (created?.id || created?.projectId) {
        return { id: created.id || created.projectId, workspaceRoot: created.workspaceRoot || targetDir, ...created };
      }
    } catch (err) {
      const again = await this.client.callTool("t3_project_list", { cursor: 0, limit: 100 }, { signal });
      const list = Array.isArray(again?.projects) ? again.projects : [];
      const hit = list.find((p) => realpathSafe(p?.workspaceRoot || "", this.fsImpl) === want);
      if (hit) return hit;
      throw err;
    }
    throw makeError(`无法解析 T3 项目: ${targetDir}`, "t3_project_unresolved");
  }

  async readPulse(threadId, { signal, strictRunId = false, confirmedRunIds = null } = {}) {
    const readRes = await this.client.callTool(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1 },
      { signal }
    );
    const thread = readRes?.thread && typeof readRes.thread === "object" ? readRes.thread : {};
    const effectiveRunIds = Array.isArray(confirmedRunIds)
      ? confirmedRunIds.map((x) => String(x || "").trim()).filter(Boolean)
      : this.getConfirmedRunIds();
    const assistant = lastAssistantEntry(readRes, {
      strictRunId: Boolean(strictRunId),
      confirmedRunIds: effectiveRunIds,
    });
    return {
      status: String(thread.status || "").trim(),
      link: String(thread.link || "").trim(),
      itemCount: thread.itemCount,
      runCount: thread.runCount,
      pendingRequestCount: thread.pendingRequestCount,
      snippet: assistant.text,
      lastAssistantText: assistant.text,
      lastAssistantRunId: assistant.runId,
      thread,
      raw: readRes,
    };
  }

  _cacheAssistantItem(item) {
    const id = primaryItemId(item);
    const key = id || `pos:${Number.isInteger(item.position) ? item.position : this._cachedAssistantItems.size}`;
    const existing = this._cachedAssistantItems.get(key);
    // 优先保留完整未截断版本，避免尾部轻量复查覆盖已补读完整文本。
    if (existing && existing.textTruncated !== true && item.textTruncated === true) return;
    this._cachedAssistantItems.set(key, { ...item });
    while (this._cachedAssistantItems.size > T3_CACHED_ASSISTANT_MAX_ITEMS) {
      const oldestKey = this._cachedAssistantItems.keys().next().value;
      if (oldestKey === undefined) break;
      this._cachedAssistantItems.delete(oldestKey);
      this._activityPartial = true;
    }
  }

  async _backfillTruncatedAssistant(threadId, item, { signal } = {}) {
    const itemId = primaryItemId(item);
    if (!itemId) {
      this._activityPartial = true;
      return null;
    }
    let assembled = typeof item.text === "string" ? item.text : "";
    let truncated = Boolean(item.textTruncated || item.text_truncated);
    // 优先使用 T3 官方返回的 nextTextOffset，避免多字节/裁剪偏移不一致造成重叠或漏字。
    let prevOffset = 0;
    let nextOffset;
    if (Number.isInteger(item.nextTextOffset)) {
      if (item.nextTextOffset <= 0) {
        this._activityPartial = true;
        return null;
      }
      nextOffset = item.nextTextOffset;
    } else {
      nextOffset = assembled.length;
    }
    for (let attempt = 0; attempt < T3_BACKFILL_MAX_READS && truncated; attempt += 1) {
      if (assembled.length >= T3_TRANSCRIPT_BACKFILL_MAX_CHARS || signal?.aborted || this._transcriptStopped) {
        break;
      }
      if (!Number.isInteger(nextOffset) || nextOffset <= prevOffset) {
        truncated = true;
        break;
      }
      const chunkRes = await this.client.callTool(
        "t3_thread_read",
        {
          threadId,
          view: "activity",
          itemId,
          textOffset: nextOffset,
          maxCharsPerItem: T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM,
        },
        { signal }
      ).catch(() => null);
      prevOffset = nextOffset;
      const chunkItem = Array.isArray(chunkRes?.items)
        ? chunkRes.items.find((it) => primaryItemId(it) === itemId) || chunkRes.items[0]
        : chunkRes?.item || null;
      const chunkText = typeof chunkItem?.text === "string" ? chunkItem.text : "";
      if (!chunkText) {
        truncated = true;
        break;
      }
      assembled += chunkText;
      if (assembled.length > T3_TRANSCRIPT_BACKFILL_MAX_CHARS) {
        this._activityPartial = true;
        return null;
      }
      truncated = Boolean(chunkItem?.textTruncated || chunkItem?.text_truncated);
      if (truncated) {
        if (Number.isInteger(chunkItem?.nextTextOffset)) {
          if (chunkItem.nextTextOffset <= prevOffset) {
            truncated = true;
            break;
          }
          nextOffset = chunkItem.nextTextOffset;
        } else {
          nextOffset = assembled.length;
        }
      }
    }
    if (truncated || !assembled.trim()) {
      this._activityPartial = true;
      return null;
    }
    return {
      ...item,
      text: assembled,
      textTruncated: false,
      text_truncated: false,
    };
  }

  _passesPreAnswerBoundary(item) {
    const boundary = this._preAnswerBoundary;
    if (!boundary) return true;
    if (boundary.preAnswerBoundaryUnknown) return false;
    const excludeIds = Array.isArray(boundary.excludeItemIds) ? boundary.excludeItemIds : [];
    if (excludeIds.length > 0) {
      const itemIds = extractItemIds(item);
      if (itemIds.some((id) => excludeIds.includes(id))) return false;
    }
    if (Number.isInteger(boundary.minPositionAfter)) {
      const pos = Number.isInteger(item?.position) && item.position >= 0 ? item.position : null;
      if (pos === null || pos <= boundary.minPositionAfter) return false;
    }
    return true;
  }

  _processStructuredMilestone(item, emittedMilestones, { nowMs = Date.now() } = {}) {
    if (!item || typeof item !== "object" || this._transcriptStopped) return;
    // 回答追问前边界守卫：杜绝旧轮 todo_list / subagent 绕过边界泄漏进工作态里程碑。
    if (!this._passesPreAnswerBoundary(item)) return;
    const rawType = String(item.type || "").trim().toLowerCase();
    const itemRunId = String(item.runId ?? item.run_id ?? "").trim();
    const tracker = this._causalTracker;
    if (!itemRunId || !tracker || !tracker.isConfirmed(itemRunId)) return;
    const itemId = primaryItemId(item) || `pos:${Number.isInteger(item.position) ? item.position : "x"}`;
    const pos = Number.isInteger(item.position) ? item.position : null;
    const sourceTime = typeof (item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.created_at) === "string"
      ? String(item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.created_at)
      : "";

    if (rawType === "todo_list") {
      const isTruncated = Boolean(item.textTruncated || item.text_truncated);
      if (isTruncated) {
        // 紧凑扫描截断的 todo_list 不得发出残缺分母，登记待复查以 4000 字拉全后再投影。
        if (!itemId.startsWith("pos:")) {
          const prev = this._trackedTodos.get(itemId);
          this._trackedTodos.set(itemId, {
            itemId,
            lastSig: prev?.lastSig || "",
            position: pos,
            completed: prev?.completed || false,
            needsFullRead: true,
            lastCheckedAt: 0,
          });
          while (this._trackedTodos.size > T3_TRACKED_TODOS_MAX) {
            const oldestKey = this._trackedTodos.keys().next().value;
            if (oldestKey === undefined) break;
            this._trackedTodos.delete(oldestKey);
          }
        }
        return;
      }
      const snap = parseTodoListSnapshot(typeof item.text === "string" ? item.text : "");
      if (!snap) return;
      const prev = this._trackedTodos.get(itemId);
      const isComplete = snap.completed >= snap.total;
      this._trackedTodos.set(itemId, {
        itemId,
        lastSig: snap.signature,
        position: pos,
        completed: isComplete,
        needsFullRead: false,
        lastCheckedAt: nowMs,
      });
      while (this._trackedTodos.size > T3_TRACKED_TODOS_MAX) {
        const oldestKey = this._trackedTodos.keys().next().value;
        if (oldestKey === undefined) break;
        this._trackedTodos.delete(oldestKey);
      }
      if (!prev || prev.lastSig !== snap.signature) {
        emittedMilestones.push({
          type: "todo_list",
          completed: snap.completed,
          total: snap.total,
          active_title: snap.activeTitle,
          msg_key: `todo:${String(itemId).slice(0, 32)}:${snap.signature}`,
          ...(sourceTime ? { source_time: sourceTime } : {}),
        });
      }
      return;
    }

    if (rawType === "subagent") {
      // 严禁读取或保存 subagent.text / output / prompt / content 正文。
      const sub = parseSubagentMilestone(item);
      if (!sub) return;
      const prev = this._trackedSubagents.get(itemId);
      const shouldEmit = !prev
        ? true
        : (!prev.terminal && sub.terminal);
      this._trackedSubagents.set(itemId, {
        itemId,
        lastStatus: sub.status,
        title: sub.title,
        position: pos,
        terminal: sub.terminal,
        lastCheckedAt: nowMs,
      });
      while (this._trackedSubagents.size > T3_TRACKED_SUBAGENTS_MAX) {
        const oldestKey = this._trackedSubagents.keys().next().value;
        if (oldestKey === undefined) break;
        this._trackedSubagents.delete(oldestKey);
      }
      if (shouldEmit) {
        emittedMilestones.push({
          type: "subagent",
          status: sub.status,
          title: sub.title,
          msg_key: `sub:${String(itemId).slice(0, 44)}:${sub.status}`,
          ...(sourceTime ? { source_time: sourceTime } : {}),
        });
      }
    }
  }

  async _recheckActiveTrackedItems(threadId, emittedMilestones, { signal, skipIds = null } = {}) {
    const candidates = [];
    for (const todo of this._trackedTodos.values()) {
      if ((todo.needsFullRead || !todo.completed) && todo.itemId && !todo.itemId.startsWith("pos:") && !skipIds?.has(todo.itemId)) {
        candidates.push({ kind: "todo", priority: todo.needsFullRead ? -1 : 0, ...todo });
      }
    }
    for (const sub of this._trackedSubagents.values()) {
      if (!sub.terminal && sub.itemId && !sub.itemId.startsWith("pos:") && !skipIds?.has(sub.itemId)) {
        candidates.push({ kind: "subagent", priority: 1, ...sub });
      }
    }
    if (!candidates.length) return;
    candidates.sort((a, b) => (a.priority - b.priority) || (a.lastCheckedAt - b.lastCheckedAt));
    const batch = candidates.slice(0, T3_RECHECK_ITEMS_PER_PULSE);
    const nowMs = Date.now();
    for (const target of batch) {
      if (signal?.aborted || this._transcriptStopped) break;
      const res = await this.client.callTool(
        "t3_thread_read",
        {
          threadId,
          view: "activity",
          itemId: target.itemId,
          maxCharsPerItem: T3_TRANSCRIPT_READ_MAX_CHARS_PER_ITEM,
        },
        { signal }
      ).catch(() => null);
      const updated = Array.isArray(res?.items)
        ? res.items.find((it) => primaryItemId(it) === target.itemId) || res.items[0]
        : res?.item || null;
      if (updated && typeof updated === "object") {
        this._processStructuredMilestone(updated, emittedMilestones, { nowMs });
      } else {
        target.lastCheckedAt = nowMs;
        if (target.kind === "todo" && this._trackedTodos.has(target.itemId)) {
          this._trackedTodos.get(target.itemId).lastCheckedAt = nowMs;
        } else if (target.kind === "subagent" && this._trackedSubagents.has(target.itemId)) {
          this._trackedSubagents.get(target.itemId).lastCheckedAt = nowMs;
        }
      }
    }
  }

  // 串行/合并增量读取 view=activity：推进正向因果链、有界补读截断候选助手消息、复查活跃 todo/subagent。
  async syncActivity({
    signal = null,
    maxPages = T3_DEFAULT_MAX_PAGES_PULSE,
    recheckActive = true,
    forTerminal = false,
    collectExcerpts = undefined,
  } = {}) {
    const threadId = this.activeThreadId;
    if (!threadId) return { skipped: true, reason: "no_thread", promotedRunIds: [] };
    const wantCollect = collectExcerpts !== undefined ? Boolean(collectExcerpts) : this._saveTranscriptExcerpts;
    if (wantCollect && this._transcriptStopped) {
      return { skipped: true, reason: "stopped", promotedRunIds: [] };
    }
    if (wantCollect && this._isTranscriptEnabled && !this._isTranscriptEnabled()) {
      this.stopTranscriptCollection();
      return { skipped: true, reason: "disabled", promotedRunIds: [] };
    }
    if (this._activitySyncPromise) {
      await this._activitySyncPromise.catch(() => {});
      if (!forTerminal) {
        return { skipped: true, reason: "coalesced", promotedRunIds: [] };
      }
    }

    const runner = (async () => {
      const tracker = this._ensureCausalTracker(-1);
      const emittedMilestones = [];
      const promotedRunIds = [];
      const seenItemIdsInPass = new Set();
      const pageCap = Math.max(1, Math.min(20, Math.trunc(Number(maxPages) || T3_DEFAULT_MAX_PAGES_PULSE)));
      let fetchedPages = 0;

      for (let p = 0; p < pageCap; p += 1) {
        if (signal?.aborted || (wantCollect && this._transcriptStopped)) break;
        if (wantCollect && this._isTranscriptEnabled && !this._isTranscriptEnabled()) {
          this.stopTranscriptCollection();
          break;
        }
        const prevCursor = tracker.getState().cursor;
        const page = await this.client.callTool(
          "t3_thread_read",
          {
            threadId,
            view: "activity",
            afterPosition: prevCursor,
            limit: T3_ACTIVITY_PAGE_LIMIT,
            // 增量翻页采用紧凑扫描预算（800 字），防止大工具输出吃满 30KB 导致每页仅返回几条。
            maxCharsPerItem: T3_ACTIVITY_SCAN_MAX_CHARS_PER_ITEM,
          },
          { signal }
        ).catch(() => null);
        if (!page || typeof page !== "object") break;
        fetchedPages += 1;
        this._activitySyncedOnce = true;

        const items = Array.isArray(page.items) ? page.items : [];
        const ingest = tracker.ingestPage({
          items,
          earlierPosition: page.earlierPosition ?? page.earlier_position ?? null,
          hasMore: Boolean(page.hasMore || page.has_more),
          truncated: Boolean(page.truncated),
        });
        if (ingest.promotedRunIds.length) promotedRunIds.push(...ingest.promotedRunIds);
        if (ingest.revokedRunIds.length) {
          for (const [k, cached] of this._cachedAssistantItems) {
            const cRun = String(cached?.runId ?? cached?.run_id ?? "").trim();
            if (cRun && ingest.revokedRunIds.some((rv) => runIdsMatch(rv, cRun))) {
              this._cachedAssistantItems.delete(k);
            }
          }
        }

        if (wantCollect && !this._transcriptStopped) {
          const confirmed = tracker.getConfirmedRunIds();
          const nowMs = Date.now();
          const newlySeenSet = new Set(ingest.newlySeenItems);
          // 仅处理本轮新见条目或已在活跃跟踪表中的原地更新项，严禁无条件遍历整页绕过边界。
          for (const item of items) {
            if (!item || typeof item !== "object") continue;
            const rawType = String(item.type || "").trim().toLowerCase();
            if (rawType !== "todo_list" && rawType !== "subagent") continue;
            const iid = primaryItemId(item);
            const isTracked = rawType === "todo_list"
              ? Boolean(iid && this._trackedTodos.has(iid))
              : Boolean(iid && this._trackedSubagents.has(iid));
            if (!newlySeenSet.has(item) && !isTracked) continue;
            if (iid && !(rawType === "todo_list" && (item.textTruncated || item.text_truncated))) {
              seenItemIdsInPass.add(iid);
            }
            this._processStructuredMilestone(item, emittedMilestones, { nowMs });
          }
          for (const item of ingest.newlySeenItems) {
            if (!isCandidateTranscriptAssistant(item, { allowedRunIds: confirmed, threadId })) continue;
            if (item.textTruncated === true || item.text_truncated === true) {
              const full = await this._backfillTruncatedAssistant(threadId, item, { signal });
              if (full) this._cacheAssistantItem(full);
            } else {
              this._cacheAssistantItem(item);
            }
          }
        }

        const nextCursor = tracker.getState().cursor;
        const hasMore = Boolean(page.hasMore || page.has_more);
        if (!items.length || (!hasMore && nextCursor <= prevCursor) || nextCursor <= prevCursor) {
          break;
        }
        if (!hasMore && items.length < T3_ACTIVITY_PAGE_LIMIT) {
          break;
        }
      }

      if (wantCollect && recheckActive && !this._transcriptStopped && !signal?.aborted) {
        if (this._isTranscriptEnabled && !this._isTranscriptEnabled()) {
          this.stopTranscriptCollection();
        } else {
          await this._recheckActiveTrackedItems(threadId, emittedMilestones, { signal, skipIds: seenItemIdsInPass });
        }
      }

      if (wantCollect && emittedMilestones.length > 0 && !this._transcriptStopped && typeof this._onMilestones === "function") {
        if (this._isTranscriptEnabled && !this._isTranscriptEnabled()) {
          this.stopTranscriptCollection();
        } else {
          try {
            // 单批不超过工作态上限，超出部分留给下轮或按顺序裁剪由调用方管理。
            this._onMilestones(emittedMilestones.slice(0, T3_TRANSCRIPT_WORKING_MAX_ITEMS * 2));
          } catch {}
        }
      }

      return {
        skipped: false,
        pages: fetchedPages,
        promotedRunIds,
        emittedMilestones: emittedMilestones.length,
        state: tracker.getState(),
      };
    })();

    this._activitySyncPromise = runner;
    try {
      return await runner;
    } finally {
      if (this._activitySyncPromise === runner) {
        this._activitySyncPromise = null;
      }
    }
  }

  _mergeTerminalWithCachedItems(terminalReadRes) {
    if (!this._cachedAssistantItems.size) return terminalReadRes;
    const base = terminalReadRes && typeof terminalReadRes === "object" ? { ...terminalReadRes } : { items: [] };
    const byKey = new Map();
    const put = (item, fromCache) => {
      if (!item || typeof item !== "object") return;
      const id = primaryItemId(item);
      const key = id
        ? `id:${id}`
        : (Number.isInteger(item.position) ? `pos:${item.position}` : `raw:${byKey.size}`);
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, item);
        return;
      }
      const prevTrunc = Boolean(prev.textTruncated || prev.text_truncated);
      const curTrunc = Boolean(item.textTruncated || item.text_truncated);
      if (prevTrunc && !curTrunc) {
        byKey.set(key, item);
      } else if (!fromCache && !curTrunc) {
        byKey.set(key, item);
      }
    };
    for (const item of this._cachedAssistantItems.values()) put(item, true);
    for (const item of Array.isArray(base.items) ? base.items : []) put(item, false);
    const mergedItems = [...byKey.values()];
    const allHavePos = mergedItems.every((it) => Number.isInteger(it?.position));
    if (allHavePos) mergedItems.sort((a, b) => a.position - b.position);
    base.items = mergedItems;
    // 仅当增量 activity 已连续无缺口无截断扫完本任务全部内容时，才清除终态 messages 30KB 预算导致的伪 earlierPosition。
    const trackerState = this._causalTracker?.getState() || null;
    if (this._activitySyncedOnce && !this._activityPartial && trackerState && !trackerState.partial && !trackerState.halted) {
      delete base.earlierPosition;
      delete base.earlier_position;
    }
    return base;
  }

  async answerPendingQuestion(threadId, answerText, { signal } = {}) {
    // 回答前改用与采集一致的 view="activity" 建立 excludeItemIds + minPositionAfter 边界。
    const beforeRead = await this.client.callTool(
      "t3_thread_read",
      { threadId, view: "activity", limit: T3_BOUNDARY_READ_LIMIT, maxCharsPerItem: 200, runLimit: 1 },
      { signal }
    ).catch(() => null);
    const boundary = readActivityBoundary(beforeRead);
    const beforeThread = boundary.thread;
    const prevLatest = String(beforeThread?.latestRunId || "").trim();
    const prevActive = String(beforeThread?.activeRunId || "").trim();

    const listed = await this.client.callTool(
      "t3_pending_request",
      { action: "list", threadId },
      { signal }
    );
    const ids = Array.isArray(listed?.requestIds) ? listed.requestIds : [];
    if (ids.length !== 1) return null;
    const requestId = ids[0];
    const detail = await this.client.callTool(
      "t3_pending_request",
      { action: "read", threadId, requestId },
      { signal }
    );
    const questions = Array.isArray(detail?.questions) ? detail.questions : [];
    if (questions.length !== 1) return null;
    const qid = questions[0]?.id;
    if (!qid) return null;
    await this.client.callTool(
      "t3_pending_request",
      {
        action: "respond",
        threadId,
        requestId,
        answers: { [qid]: String(answerText || "") },
      },
      { signal }
    );
    // respond 已成功投递：严格绑定回答前确证的待答运行，无需额外回读脉冲（事后脉冲既不能覆盖也不应触发重发或 CLI 降级）。
    const preRunId = prevActive || prevLatest || "";
    return {
      responded: true,
      runId: preRunId,
      startPosition: boundary.startPosition,
      preAnswerBoundary: {
        excludeItemIds: boundary.excludeItemIds,
        minPositionAfter: boundary.minPositionAfter,
        preAnswerBoundaryUnknown: boundary.unknown || !preRunId,
      },
    };
  }

  async waitForRun({
    threadId,
    timeoutMs,
    signal,
    onPulseSnapshot,
  }) {
    const started = Date.now();
    const combined = () => (signal ? AbortSignal.any([this.waitAbort.signal, signal]) : this.waitAbort.signal);
    const remaining = () => (timeoutMs > 0 ? timeoutMs - (Date.now() - started) : Number.POSITIVE_INFINITY);
    const ABORTED = Symbol("aborted");
    let activeSliceAbort = null;
    const abortCurrentSlice = () => {
      try { activeSliceAbort?.abort(new Error("steer_run_switched")); } catch {}
    };
    this._abortWaitSlice = abortCurrentSlice;
    const waitCall = async (args) => {
      const rem = remaining();
      const budget = Number.isFinite(rem)
        ? Math.min(args.timeoutMs + T3_MCP_WAIT_RPC_GRACE_MS, Math.max(1, rem) + 1000)
        : args.timeoutMs + T3_MCP_WAIT_RPC_GRACE_MS;
      const outer = combined();
      const deadline = AbortSignal.timeout(Math.max(1, Math.floor(budget)));
      const sliceAbort = new AbortController();
      activeSliceAbort = sliceAbort;
      try {
        return await this.client.callTool("t3_thread_wait", args, {
          signal: AbortSignal.any([outer, deadline, sliceAbort.signal]),
        });
      } catch (err) {
        if (outer.aborted) throw ABORTED;
        // 切片被纠偏切换主动打断：立刻回到外层循环跟踪新 run，绝不触发任务级取消。
        if (sliceAbort.signal.aborted) return { timedOut: true, status: "running", sliceSwitched: true };
        // T3 不应答时把这一片当作超时，交回外层总超时与 pending 检查。
        if (deadline.aborted) return { timedOut: true, status: "running", rpcTimedOut: true };
        throw err;
      } finally {
        if (activeSliceAbort === sliceAbort) activeSliceAbort = null;
      }
    };
    const closeAndReturn = (result) => {
      this._steerClosed = true;
      return result;
    };
    // 严格同步零 await 临界区：只要 _steerInFlight > 0 就等待后重算；直到为 0 且同步复核无切换/排队才置位 _steerClosed。
    const tryCloseTerminal = async (syncDecide) => {
      while (true) {
        if (this._steerInFlight > 0) {
          const rem = remaining();
          if (combined().aborted) {
            return { exit: closeAndReturn({ aborted: true, status: "interrupted" }) };
          }
          if (rem <= 0) {
            return { exit: closeAndReturn({ timedOut: true, status: "timeout" }) };
          }
          await this._waitSteersInFlight({ signal: combined(), timeoutMs: rem });
          continue;
        }
        if (combined().aborted) {
          return { exit: closeAndReturn({ aborted: true, status: "interrupted" }) };
        }
        if (remaining() <= 0) {
          return { exit: closeAndReturn({ timedOut: true, status: "timeout" }) };
        }
        const decision = syncDecide();
        if (decision?.shouldContinue) {
          return { shouldContinue: true };
        }
        this._steerClosed = true;
        return { exit: decision.value };
      }
    };
    const hasPendingRequest = async () => {
      const rem = remaining();
      const pulseTimeoutMs = Number.isFinite(rem) ? Math.min(15_000, Math.max(1, rem)) : 15_000;
      const pulse = await this.readPulse(threadId, {
        signal: AbortSignal.any([combined(), AbortSignal.timeout(pulseTimeoutMs)]),
      }).catch(() => null);
      if (pulse && typeof onPulseSnapshot === "function") onPulseSnapshot(pulse);
      return Number(pulse?.pendingRequestCount || pulse?.thread?.pendingRequestCount || 0) > 0;
    };
    const needsInput = (extra = {}) => ({ needsInput: true, status: "waiting", runId: this.currentRunId, ...extra });

    let settling = false;
    let completedRun = null;
    try {
      while (true) {
        if (combined().aborted) return closeAndReturn({ aborted: true, status: "interrupted" });
        if (remaining() <= 0) return closeAndReturn({ timedOut: true, status: "timeout" });
        const slice = Math.max(1, Math.min(T3_MCP_WAIT_SLICE_MS, remaining()));

        if (settling) {
          const waitedRunId = this.currentRunId;
          const settled = await waitCall({
            threadId,
            runId: waitedRunId,
            timeoutMs: slice,
            untilDelegatedWorkSettled: true,
          });
          // 等待期间 currentRunId 被 steer/restart 切走或切片主动中断：忽略旧 run 结果，立刻转跟新 run。
          if (settled?.sliceSwitched || this.currentRunId !== waitedRunId) {
            settling = false;
            completedRun = null;
            continue;
          }
          if (settled?.timedOut) {
            // 子 Agent 唤醒期间也可能出现待回答请求，必须每片检查，否则会拖到总超时。
            if (await hasPendingRequest()) {
              const gate = await tryCloseTerminal(() => {
                if (this.currentRunId !== waitedRunId) return { shouldContinue: true };
                return { value: needsInput() };
              });
              if (gate.shouldContinue) {
                settling = false;
                completedRun = null;
                continue;
              }
              return gate.exit;
            }
            continue;
          }

          const gate = await tryCloseTerminal(() => {
            const resultRun = settled?.resultRun && typeof settled.resultRun === "object" ? settled.resultRun : null;
            const topRunId = String(settled?.runId || "").trim();
            const finalRunId = String(resultRun?.runId || topRunId || waitedRunId || "").trim();
            const status = String(resultRun?.status || settled?.status || "completed").trim();
            const statusLower = status.toLowerCase();
            const isCompleted = statusLower === "completed";
            const sameRun = !finalRunId || !waitedRunId || runIdsMatch(finalRunId, waitedRunId);

            // 同步临界区内复核：若在途纠偏刚切换 currentRunId，绝不采信旧 run 结算结果，也不把新 run 误标 settled。
            if (this.currentRunId !== waitedRunId) {
              if (waitedRunId && !runIdsMatch(waitedRunId, this.currentRunId)) this._markSettledRun(waitedRunId);
              if (finalRunId && !runIdsMatch(finalRunId, this.currentRunId)) this._markSettledRun(finalRunId);
              return { shouldContinue: true };
            }

            if (waitedRunId) this._markSettledRun(waitedRunId);
            if (finalRunId) {
              this._markSettledRun(finalRunId);
              this._recordRunId(finalRunId);
            }

            // 与普通完成分支共用后续运行消费：若 steer 已排队未结算的新 run，必须继续等待。
            if (isCompleted && this._consumeNextFollowUpRun()) {
              return { shouldContinue: true };
            }

            if (finalRunId) this.currentRunId = finalRunId;
            // 仅将本任务真正最终交付的 output 计入 finalReplyTexts，绝不把中间委派轮的 completedRun.output 混入终稿排除集。
            if (resultRun?.output !== undefined) this._recordFinalText(resultRun.output);
            else if (settled?.output !== undefined) this._recordFinalText(settled.output);
            else if (sameRun && completedRun?.output !== undefined) this._recordFinalText(completedRun.output);
            if (statusLower === "waiting" || statusLower === "needs_input") {
              return {
                value: needsInput({
                  ...(finalRunId ? { runId: finalRunId } : {}),
                  ...(resultRun?.output !== undefined ? { output: resultRun.output } : {}),
                }),
              };
            }
            // T3 0.1.17 的 settle 顶层 runId 仍是原轮，但 output 是整个任务的权威结果；仅失败时不带旧输出。
            const output = isCompleted
              ? resultRun?.output !== undefined
                ? resultRun.output
                : settled?.output !== undefined
                  ? settled.output
                  : sameRun
                    ? completedRun?.output
                    : undefined
              : undefined;
            const topMatchesResultRun = topRunId ? runIdsMatch(topRunId, finalRunId) : sameRun;
            const error = resultRun?.error !== undefined
              ? resultRun.error
              : topMatchesResultRun
                ? settled?.error
                : undefined;
            const ret = {
              ...settled,
              ...(finalRunId ? { runId: finalRunId } : {}),
              status,
            };
            if (output !== undefined) ret.output = output;
            else delete ret.output;
            if (error !== undefined) ret.error = error;
            else delete ret.error;
            return { value: ret };
          });
          if (gate.shouldContinue) {
            settling = false;
            completedRun = null;
            continue;
          }
          return gate.exit;
        }

        const waitedRunId = this.currentRunId;
        let waited = await waitCall({ threadId, ...(waitedRunId ? { runId: waitedRunId } : {}), timeoutMs: slice });
        if (waited?.sliceSwitched || this.currentRunId !== waitedRunId) continue;
        if (waited?.timedOut) {
          if (!(await hasPendingRequest())) continue;
          const confirm = await waitCall({ threadId, ...(this.currentRunId ? { runId: this.currentRunId } : {}), timeoutMs: 1 });
          if (confirm?.sliceSwitched || this.currentRunId !== waitedRunId) continue;
          if (confirm?.timedOut) {
            const gate = await tryCloseTerminal(() => {
              if (this.currentRunId !== waitedRunId) return { shouldContinue: true };
              return { value: needsInput() };
            });
            if (gate.shouldContinue) continue;
            return gate.exit;
          }
          waited = confirm;
        }
        // steer 期间 currentRunId 已换到新 run：旧 run 的任何终态都不是本任务结果。
        if (this.currentRunId !== waitedRunId) continue;
        const status = String(waited?.status || "").trim().toLowerCase();
        if (status === "interrupted" || status === "cancelled" || status === "canceled") {
          if (this.steerRestartInFlight) {
            await sleepAbortable(T3_MCP_RESTART_POLL_MS, combined());
            continue;
          }
          const gate = await tryCloseTerminal(() => {
            if (this.currentRunId !== waitedRunId || this.steerRestartInFlight) return { shouldContinue: true };
            return { value: waited };
          });
          if (gate.shouldContinue) {
            if (this.steerRestartInFlight) await sleepAbortable(T3_MCP_RESTART_POLL_MS, combined());
            continue;
          }
          return gate.exit;
        }
        if (status === "completed") {
          const gate = await tryCloseTerminal(() => {
            // 在途纠偏刚切换 currentRunId 时，跳过旧 run 结算与文本记录，直奔新 run。
            if (this.currentRunId !== waitedRunId) {
              if (waitedRunId && !runIdsMatch(waitedRunId, this.currentRunId)) this._markSettledRun(waitedRunId);
              if (waited?.runId && !runIdsMatch(waited.runId, this.currentRunId)) this._markSettledRun(waited.runId);
              return { shouldContinue: true };
            }
            if (waitedRunId) this._markSettledRun(waitedRunId);
            if (waited?.runId) {
              this._recordRunId(waited.runId);
              this._markSettledRun(waited.runId);
            }
            if (this._consumeNextFollowUpRun()) {
              return { shouldContinue: true };
            }
            if (this.followWakes) {
              completedRun = waited;
              settling = true;
              return { shouldContinue: true };
            }
            if (waited?.output !== undefined) this._recordFinalText(waited.output);
            return { value: waited };
          });
          if (gate.shouldContinue) continue;
          return gate.exit;
        }
        if (status === "waiting" || status === "needs_input") {
          const gate = await tryCloseTerminal(() => {
            if (this.currentRunId !== waitedRunId) return { shouldContinue: true };
            return { value: needsInput({ output: waited?.output }) };
          });
          if (gate.shouldContinue) continue;
          return gate.exit;
        }
        const gate = await tryCloseTerminal(() => {
          if (this.currentRunId !== waitedRunId) return { shouldContinue: true };
          return { value: waited };
        });
        if (gate.shouldContinue) continue;
        return gate.exit;
      }
    } catch (err) {
      if (err === ABORTED || combined().aborted) return closeAndReturn({ aborted: true, status: "interrupted" });
      throw err;
    } finally {
      if (this._abortWaitSlice === abortCurrentSlice) this._abortWaitSlice = null;
    }
  }

  async executeTask({
    task,
    promptText,
    workspaceDir,
    requestedModel = "",
    thinkingLevel = "",
    modelCatalog = [],
    outputSchema = null,
    canResume = false,
    resumeAfterQuestion = false,
    sessionId = "",
    timeoutSec = 3600,
    signal = null,
    onSessionId = null,
    onPulseSnapshot = null,
    attemptNonce = "",
    saveTranscriptExcerpts = false,
    isTranscriptEnabled = null,
    onMilestones = null,
  } = {}) {
    this.waitAbort = new AbortController();
    this.launched = false;
    this.finished = false;
    this._steerClosed = false;
    this._steerInFlight = 0;
    this.followWakes = true;
    this.followUpRunIds = [];
    this.currentRunId = "";
    this.observedRunIds = new Set();
    this.settledRunIds = new Set();
    this.finalReplyTexts = [];
    this._preAnswerBoundary = null;
    this._resetTranscriptState({
      startPosition: -1,
      saveTranscriptExcerpts: Boolean(saveTranscriptExcerpts),
      isTranscriptEnabled,
      onMilestones,
    });
    const timeoutMs = Math.max(1, Number(timeoutSec) || 3600) * 1000;
    const clientRequestBase = `${task?.id || "task"}-${attemptNonce || Date.now()}`;
    let threadId = canResume ? String(sessionId || "").trim() : "";

    try {
      if (canResume && threadId) {
        this.activeThreadId = threadId;
        this._causalTracker = createT3CausalTracker({
          threadId,
          seedRunIds: [...this.observedRunIds],
          startPosition: -1,
          clientRequestIds: [...this._ownClientRequestIds],
        });
        if (typeof onSessionId === "function") onSessionId(threadId);
        try {
          let answered = null;
          if (resumeAfterQuestion) {
            answered = await this.answerPendingQuestion(threadId, promptText, { signal });
            if (answered?.responded) {
              this.launched = true;
              this._preAnswerBoundary = answered.preAnswerBoundary || { preAnswerBoundaryUnknown: true };
              this._causalTracker = createT3CausalTracker({
                threadId,
                seedRunIds: [...this.observedRunIds],
                startPosition: Number.isInteger(answered.startPosition) ? answered.startPosition : -1,
                clientRequestIds: [...this._ownClientRequestIds],
              });
              if (this._preAnswerBoundary.preAnswerBoundaryUnknown) {
                this._causalTracker.setBoundaryUnknown();
              }
              if (answered.runId) {
                this.currentRunId = answered.runId;
                this._recordRunId(answered.runId);
              }
            }
          }
          // 只要 respond 已成功投递，绝不再走 t3_thread_send 重发。
          if (answered?.responded && !this.currentRunId) {
            // 缺 runId 时不得发送无 runId 的线程级 t3_thread_interrupt，避免误中断并发第三方运行；仅中止本地等待并明示 T3 侧可能仍在继续。
            if (this.interruptReason) this.abortWait(this.interruptReason);
            return {
              code: 1,
              stdout: JSON.stringify({
                threadId,
                status: "unconfirmed",
                error: "回答已投递（T3 侧可能仍在继续），但未能确证原待答运行 ID，为避免误采第三方内容或误中断其他运行已停止等待且未重发",
                threadLink: "",
              }),
              stderr: "unconfirmed_answered_run",
              sessionId: threadId,
              launched: true,
              status: "unconfirmed",
            };
          }
          if (!answered?.responded) {
            // 续接线程发单前无论是否开启摘录均建立 view=activity startPosition 边界，避免关开关时 t3_pulse 纯因果核验被旧轮 user_message 熔断。
            const preSendRead = await this.client.callTool(
              "t3_thread_read",
              { threadId, view: "activity", limit: T3_BOUNDARY_READ_LIMIT, maxCharsPerItem: 200, runLimit: 1 },
              { signal }
            ).catch(() => null);
            const preBoundary = readActivityBoundary(preSendRead);
            this._causalTracker = createT3CausalTracker({
              threadId,
              seedRunIds: [...this.observedRunIds],
              startPosition: preBoundary.startPosition,
              clientRequestIds: [...this._ownClientRequestIds],
            });
            if (preBoundary.unknown) {
              this._causalTracker.setBoundaryUnknown();
            }
            const sendReqId = `ah-send-${clientRequestBase}`;
            this._registerOwnRequestId(sendReqId);
            const sent = await this.client.callTool(
              "t3_thread_send",
              {
                threadId,
                message: promptText,
                mode: "queue",
                ...(outputSchema ? { outputSchema } : {}),
                clientRequestId: sendReqId,
              },
              { signal }
            );
            // 消息已投递：之后任何失败都不得回退 CLI 重发，否则同一任务会执行两次。
            this.launched = true;
            this.currentRunId = sent?.runId || "";
            this._recordRunId(this.currentRunId);
          }
        } catch (err) {
          if (extractToolErrorCode(err) === "thread_not_found") {
            throw makeError("T3 线程不存在", "thread_not_found", { cause: err });
          }
          throw err;
        }
      } else {
        // 先在本地校验模型与思考参数，失败时不产生任何远端副作用。
        const modelSelection = buildT3McpModelSelection({
          requestedModel,
          thinkingLevel,
          modelCatalog,
        });
        const project = await this.resolveProject(workspaceDir, { signal });
        const launchReqId = `ah-launch-${clientRequestBase}`;
        this._registerOwnRequestId(launchReqId);
        const launched = await this.client.callTool(
          "t3_thread_launch",
          {
            projectId: project.id || project.projectId,
            title: titleFromPrompt(promptText),
            generateTitle: true,
            message: promptText,
            ...(modelSelection ? { modelSelection } : {}),
            ...(outputSchema ? { outputSchema } : {}),
            clientRequestId: launchReqId,
          },
          { signal }
        );
        threadId = String(launched?.threadId || "").trim();
        this.activeThreadId = threadId;
        this._causalTracker = createT3CausalTracker({
          threadId,
          seedRunIds: [...this.observedRunIds],
          startPosition: -1,
          clientRequestIds: [...this._ownClientRequestIds],
        });
        this.currentRunId = String(launched?.runId || "").trim();
        this._recordRunId(this.currentRunId);
        this.launched = true;
        if (!threadId) {
          throw makeError("t3_thread_launch 未返回 threadId", "t3_mcp_launch_failed");
        }
        if (typeof onSessionId === "function") onSessionId(threadId);
      }

      // 取消可能早于 launch/send 返回到达：此时才拿到 threadId，必须补发中断，避免孤儿运行。
      if (this.interruptReason) {
        await this.interrupt(this.interruptReason);
      }

      const waited = await this.waitForRun({
        threadId,
        timeoutMs,
        signal,
        onPulseSnapshot,
      });

      if (waited?.timedOut) {
        await this.interrupt("timeout");
        return {
          code: null,
          timedOut: true,
          stdout: "",
          stderr: "timeout",
          sessionId: threadId,
          launched: this.launched,
        };
      }
      if (waited?.aborted) {
        await this.interrupt(this.interruptReason || "aborted");
        return {
          code: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "aborted",
          sessionId: threadId,
          launched: this.launched,
        };
      }

      const finalRunId = String(waited?.resultRun?.runId || waited?.runId || this.currentRunId || "").trim();
      if (finalRunId) this._recordRunId(finalRunId);
      if (this._saveTranscriptExcerpts && !this._transcriptStopped && (!this._isTranscriptEnabled || this._isTranscriptEnabled())) {
        await this.syncActivity({
          signal: AbortSignal.timeout(10_000),
          maxPages: T3_DEFAULT_MAX_PAGES_TERMINAL,
          recheckActive: true,
          forTerminal: true,
          collectExcerpts: true,
        }).catch(() => null);
      }
      const readRes = await this.client.callTool(
        "t3_thread_read",
        { threadId, view: "messages", limit: 100, maxCharsPerItem: 20000, runLimit: 1 },
        { signal: AbortSignal.timeout(15_000) }
      ).catch(() => null);
      const thread = readRes?.thread || {};
      const terminal = terminalMessages(readRes, finalRunId);
      const reply = lastAssistantEntry(terminal).text;
      if (reply) this._recordFinalText(reply);
      if (waited?.output !== undefined) this._recordFinalText(waited.output);
      const status = waited?.needsInput ? "waiting" : String(waited?.status || thread.status || "").trim();
      const statusLower = status.toLowerCase();
      const isNonCompletedFailure =
        Boolean(statusLower) && statusLower !== "completed" && statusLower !== "waiting" && statusLower !== "needs_input";
      const msgErrEntry = lastErrorEntry(terminal);
      const rawWaitedErrText = extractErrorText(waited?.resultRun?.error) || extractErrorText(waited?.error);
      const waitedErrText = rawWaitedErrText && !isBareWrapperErrorText(rawWaitedErrText) ? rawWaitedErrText : "";
      let errText = msgErrEntry.text || waitedErrText;
      let activityTerminal = null;
      let activityErrEntry = { text: "", failure: null };
      // T3 view=messages 不含 type="error" 项；仅在失败且未拿到真实报错时按需补读一次 activity 尾部（严禁影响 completed/waiting）。
      if (isNonCompletedFailure && !errText) {
        const activityReadRes = await this.client.callTool(
          "t3_thread_read",
          { threadId, view: "activity", limit: 20, maxCharsPerItem: 4000, runLimit: 1 },
          { signal: AbortSignal.timeout(10_000) }
        ).catch(() => null);
        activityTerminal = terminalMessages(activityReadRes, finalRunId);
        activityErrEntry = lastErrorEntry(activityTerminal);
        errText = activityErrEntry.text;
      }
      // 失败兜底只取本轮 error / system / warning，绝不把普通 assistant_message 冒充成报错。
      if (isNonCompletedFailure && !errText) {
        errText = lastFallbackText(terminal) || lastFallbackText(activityTerminal);
      }
      const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
      const failureMeta = isNonCompletedFailure
        ? extractSafeFailureMeta(
            msgErrEntry.failure,
            activityErrEntry.failure,
            waited?.resultRun?.failure,
            waited?.failure,
            isPlainObj(waited?.resultRun?.error) ? waited.resultRun.error : null,
            isPlainObj(waited?.error) ? waited.error : null
          )
        : null;
      const actualModel =
        thread.providerInstanceId && thread.model
          ? `${thread.providerInstanceId}/${thread.model}`
          : String(thread.model || "");
      const needsInput = Boolean(waited?.needsInput) || statusLower === "waiting" || statusLower === "needs_input";
      const failed = !needsInput && Boolean(statusLower) && statusLower !== "completed";
      const payload = {
        threadId,
        runId: finalRunId,
        status,
        reply: reply || undefined,
        error: failed ? errText || undefined : undefined,
        ...(failed && failureMeta ? { failure: failureMeta } : {}),
        threadLink: thread.link || "",
        actualModel,
        providerInstanceId: thread.providerInstanceId || "",
        model: thread.model || "",
        ...(waited?.output !== undefined ? { output: waited.output } : {}),
      };
      const transcriptReadRes = readRes && !this._transcriptStopped
        ? this._mergeTerminalWithCachedItems(readRes)
        : (this._cachedAssistantItems.size && !this._transcriptStopped ? this._mergeTerminalWithCachedItems(null) : null);
      const trackerState = this._causalTracker?.getState() || null;
      const delegatedIntermediateRunIds = this.getDelegatedIntermediateRunIds(finalRunId);
      const transcriptPartial = Boolean(this._activityPartial || trackerState?.partial);
      return {
        code: needsInput ? 2 : failed ? 1 : 0,
        stdout: JSON.stringify(payload),
        stderr: needsInput ? "waiting for an answer" : failed ? String(errText || status) : "",
        sessionId: threadId,
        needsInput,
        launched: this.launched,
        threadLink: payload.threadLink,
        actualModel,
        status,
        ...(transcriptReadRes
          ? {
              // 内部非 stdout 旁路通道：绝不污染模型输出或正式回执。
              _transcriptRead: {
                readRes: transcriptReadRes,
                threadId,
                finalRunId,
                allowedRunIds: this.getConfirmedRunIds(),
                ...(delegatedIntermediateRunIds.length ? { delegatedIntermediateRunIds } : {}),
                finalReplyTexts: [...new Set(this.finalReplyTexts)],
                isCompleted: !needsInput && !failed,
                ...(transcriptPartial ? { partial: true } : {}),
                ...(this._preAnswerBoundary ? { preAnswerBoundary: this._preAnswerBoundary } : {}),
              },
            }
          : {}),
      };
    } catch (err) {
      // 已在 T3 侧产生运行的任务异常退出时尽力中断，避免本地释放工作区后 T3 仍在改文件。
      if (this.launched && this.activeThreadId) {
        await this.interrupt(`a2a-hub transport error: ${String(err?.code || "error").slice(0, 80)}`);
      }
      throw err;
    } finally {
      this._steerClosed = true;
      this.finished = true;
    }
  }

  // 取消竞态补偿中止：不复用已完成 _interrupts Promise，独立带 3s 短超时且禁重试，防止迟到新 run 无人认领。
  async _compensateInterruptRun(threadId, runId, reason) {
    if (!threadId || !runId) return;
    try {
      await this.client.callTool(
        "t3_thread_interrupt",
        {
          threadId,
          runId,
          stop: true,
          reason: String(reason || "canceled during steer").slice(0, 500),
          clientRequestId: `ah-stop-comp-${runId}-${Date.now()}`,
        },
        { signal: AbortSignal.timeout(3000), retry: false }
      );
    } catch {
      // 补偿中止失败不抛出，避免覆盖原取消状态。
    }
  }

  // 仅在调用方已同步判定取消后才进入本异步补偿函数，确保未取消主路径零 await 让出微任务。
  async _compensateAfterCancel(threadId, delivery, runId) {
    if (runId && (delivery === "started" || delivery === "restarted" || delivery === "queued" || !delivery)) {
      await this._compensateInterruptRun(threadId, runId, this.interruptReason || "canceled during steer");
    }
    return { delivered: false, status: "too_late", reason: "interrupted" };
  }

  _classifySteerSendError(err, fallbackReason = "unknown") {
    const code = extractToolErrorCode(err) || String(err?.name || "");
    if (isTransportOrUncertainError(err)) {
      return {
        delivered: false,
        status: "unknown",
        reason: normalizeSteerResultReason(code, code.toLowerCase().includes("timeout") ? "timeout" : "unknown"),
      };
    }
    if (STEER_NO_FALLBACK_CODES.has(code)) {
      const isUnknown = STEER_UNKNOWN_DELIVERY_CODES.has(code);
      return {
        delivered: false,
        status: isUnknown ? "unknown" : "failed",
        reason: normalizeSteerResultReason(code, isUnknown ? "timeout" : "steer_failed"),
      };
    }
    if (isNoSteerableRunError(err) || code === "thread_not_sendable") {
      return {
        delivered: false,
        status: "failed",
        reason: normalizeSteerResultReason(isNoSteerableRunError(err) ? "no_steerable_run" : code, "steer_failed"),
      };
    }
    return {
      delivered: false,
      status: "unknown",
      reason: normalizeSteerResultReason(code, fallbackReason),
    };
  }

  async _sendSteerQueueFallback({ threadId, message, sid }) {
    if (this._steerClosed || this.finished) return { delivered: false, status: "too_late", reason: "too_late" };
    if (this.interruptReason || this.waitAbort.signal.aborted) {
      return { delivered: false, status: "too_late", reason: "interrupted" };
    }
    try {
      const qReqId = `ah-steer-q-${sid}`;
      this._registerOwnRequestId(qReqId);
      const queued = await this.client.callTool(
        "t3_thread_send",
        {
          threadId,
          message,
          mode: "queue",
          clientRequestId: qReqId,
        },
        { signal: this.waitAbort.signal, retry: false }
      );
      const delivery = String(queued?.delivery || "").trim();
      const runId = String(queued?.runId || "").trim();
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return await this._compensateAfterCancel(threadId, delivery || "queued", runId);
      }
      if (delivery) return this._applySteerDelivery(delivery, runId, { read: queued?.read });
      if (runId) return this._applySteerDelivery("queued", runId);
      return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
    } catch (err) {
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      return this._classifySteerSendError(err, "unknown");
    }
  }

  async _sendSteerLegacyFallback({ threadId, message, sid }) {
    if (this._steerClosed || this.finished) return { delivered: false, status: "too_late", reason: "too_late" };
    if (this.interruptReason || this.waitAbort.signal.aborted) {
      return { delivered: false, status: "too_late", reason: "interrupted" };
    }
    try {
      const fbReqId = `ah-steer-fb-${sid}`;
      this._registerOwnRequestId(fbReqId);
      const steered = await this.client.callTool(
        "t3_thread_send",
        {
          threadId,
          message,
          mode: "steer",
          clientRequestId: fbReqId,
        },
        { signal: this.waitAbort.signal, retry: false }
      );
      const delivery = String(steered?.delivery || "").trim();
      const runId = String(steered?.runId || "").trim();
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return await this._compensateAfterCancel(threadId, delivery, runId);
      }
      return this._applySteerDelivery(delivery, runId, { read: steered?.read });
    } catch (err) {
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      // 最优先短路传输/不确定错误，严禁误触 NoSteerableRun 或 restart 回退。
      if (isTransportOrUncertainError(err)) {
        return this._classifySteerSendError(err, "unknown");
      }
      if (isNoSteerableRunError(err)) {
        return await this._sendSteerQueueFallback({ threadId, message, sid });
      }
      const code = extractToolErrorCode(err) || String(err?.name || "");
      if (STEER_NO_FALLBACK_CODES.has(code) || !isExplicitSteerFallbackError(err)) {
        return this._classifySteerSendError(err, "unknown");
      }
    }
    if (this._steerClosed || this.finished) return { delivered: false, status: "too_late", reason: "too_late" };
    if (this.interruptReason || this.waitAbort.signal.aborted) {
      return { delivered: false, status: "too_late", reason: "interrupted" };
    }
    this._restartsInFlight += 1;
    try {
      const rstReqId = `ah-steer-rst-${sid}`;
      this._registerOwnRequestId(rstReqId);
      const restarted = await this.client.callTool(
        "t3_thread_send",
        {
          threadId,
          message,
          mode: "restart",
          clientRequestId: rstReqId,
        },
        { signal: this.waitAbort.signal, retry: false }
      );
      const delivery = String(restarted?.delivery || "").trim();
      const nextRunId = String(restarted?.runId || "").trim();
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return await this._compensateAfterCancel(threadId, delivery || "restarted", nextRunId);
      }
      if (delivery === "restarted" || delivery === "started" || delivery === "queued" || delivery === "steered") {
        return this._applySteerDelivery(delivery, nextRunId, {
          forceVia: delivery === "restarted" ? "restart" : "",
          read: restarted?.read,
        });
      }
      if (nextRunId && !delivery) {
        return this._applySteerDelivery("restarted", nextRunId, { forceVia: "restart" });
      }
      return { delivered: false, status: "unknown", reason: "steer_unconfirmed" };
    } catch (err) {
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      if (isTransportOrUncertainError(err)) {
        return this._classifySteerSendError(err, "unknown");
      }
      if (isNoSteerableRunError(err)) {
        return await this._sendSteerQueueFallback({ threadId, message, sid });
      }
      // restart 遇未知工具错误一律返 unknown，仅明确永久拒绝返回 failed。
      return this._classifySteerSendError(err, "unknown");
    } finally {
      this._restartsInFlight = Math.max(0, this._restartsInFlight - 1);
    }
  }

  async steer(text, { steerId } = {}) {
    // 终态入口关闭或任务已结束后不再发送，防止对空闲 thread 拉起无人认领的新 turn。
    if (this._steerClosed || this.finished) return { delivered: false, status: "too_late", reason: "too_late" };
    if (this.interruptReason || this.waitAbort.signal.aborted) {
      return { delivered: false, status: "too_late", reason: "interrupted" };
    }
    const threadId = this.activeThreadId;
    if (!threadId) return { delivered: false, status: "failed", reason: "no_active_thread" };
    const sid = String(steerId || Date.now());
    const message = String(text || "");
    // 在首次 RPC 发出前就计入在途屏障，确保 waitForRun 不会抢先关闭入口并返回终态。
    this._steerInFlight += 1;
    try {
      const autoReqId = `ah-steer-${sid}`;
      this._registerOwnRequestId(autoReqId);
      const sent = await this.client.callTool(
        "t3_thread_send",
        {
          threadId,
          message,
          mode: "auto",
          clientRequestId: autoReqId,
        },
        { signal: this.waitAbort.signal, retry: false }
      );
      const delivery = String(sent?.delivery || "").trim();
      const runId = String(sent?.runId || "").trim();
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return await this._compensateAfterCancel(threadId, delivery, runId);
      }
      return this._applySteerDelivery(delivery, runId, { read: sent?.read });
    } catch (err) {
      if (this.interruptReason || this.waitAbort.signal.aborted) {
        return { delivered: false, status: "too_late", reason: "interrupted" };
      }
      // 最优先短路传输/不确定错误，绝对禁止回退或重发。
      if (isTransportOrUncertainError(err)) {
        return this._classifySteerSendError(err, "unknown");
      }
      // 仅当 T3 明确拒绝 auto 模式枚举/参数时才兼容回退老路径。
      if (isAutoModeUnsupportedError(err)) {
        return await this._sendSteerLegacyFallback({ threadId, message, sid });
      }
      return this._classifySteerSendError(err, "unknown");
    } finally {
      this._steerInFlight = Math.max(0, this._steerInFlight - 1);
      this._notifySteerInFlightIdle();
    }
  }

  // 幂等：取消路径（远端取消、hb 中止、finally 收尾）可能并发调用，同一 thread 只发一次。
  async interrupt(reason) {
    if (!this.interruptReason) this.interruptReason = String(reason || "canceled by a2a-hub");
    this.abortWait(reason);
    const threadId = this.activeThreadId;
    if (!threadId) return;
    const existing = this._interrupts.get(threadId);
    if (existing) return await existing;
    const pending = (async () => {
      try {
        await this.client.callTool(
          "t3_thread_interrupt",
          {
            threadId,
            stop: true,
            reason: String(reason || "canceled by a2a-hub").slice(0, 500),
            clientRequestId: `ah-stop-${threadId}-${Date.now()}`,
          },
          { signal: AbortSignal.timeout(5000), retry: true }
        );
      } catch {
        // 中断失败不阻断本地收尾，避免取消路径被远端抖动卡住。
      }
    })();
    this._interrupts.set(threadId, pending);
    return await pending;
  }
}

export function createT3McpTransport(opts) {
  return new T3McpTransport(opts);
}
