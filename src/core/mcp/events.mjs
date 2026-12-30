// MCP Events 协议适配层（Issue #210 · B1 能力声明 / 目录 / 脱敏协议探针，预留 B2 投递委托）。
// 严格边界：
// 1. 仅对 OAuth 绑定的独立/云端 Agent（worker / leader，排除 controller 与 device-worker）暴露 inbox.task_ready，并额外对常驻 leader 暴露 leader.updates_ready；
// 2. 零业务文本、无过滤参数、无历史重放，且 events/list 不刷新 last_seen_at 防扫描假活跃；
// 3. 脱敏结构探测日志默认关闭（需显式开启 AH_MCP_EVENTS_PROBE=1），绝不记录 Token、Cookie、回调 URL、密钥或业务正文。

import crypto from "node:crypto";
import { MCP_PROTOCOL_VERSION } from "./tools.mjs";

export const MCP_EVENT_INBOX_TASK_READY = "inbox.task_ready";
export const MCP_EVENT_LEADER_UPDATES_READY = "leader.updates_ready";
export const SUPPORTED_MCP_EVENTS = Object.freeze([
  MCP_EVENT_INBOX_TASK_READY,
  MCP_EVENT_LEADER_UPDATES_READY,
]);

// 旧版 Streamable HTTP 握手白名单（按新到旧排序）；禁止无脑回显未实现的协议版本。
export const SUPPORTED_MCP_LEGACY_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const SUPPORTED_LEGACY_VERSION_SET = new Set(SUPPORTED_MCP_LEGACY_VERSIONS);

// 严格固定协议白名单：未知方法、客户端名、请求头、_meta 键、递归字段键及自由文本一律不原样入日志，仅输出类型/长度/不可逆短摘要。
const PROBE_ALLOWED_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "events/list",
  "events/subscribe",
  "events/unsubscribe",
  "logging/setLevel",
]);

const PROBE_EXPAND_PARAMS_METHODS = new Set([
  "initialize",
  "server/discover",
  "notifications/initialized",
  "events/list",
  "events/subscribe",
  "events/unsubscribe",
]);

const PROBE_ALLOWED_VERSIONS = new Set([
  "2026-07-28",
  ...SUPPORTED_MCP_LEGACY_VERSIONS,
]);

const PROBE_ALLOWED_CLIENT_NAMES = new Set([
  "openai-mcp",
  "openai-mcp (Codex)",
  "claude-code",
  "claude-ai",
  "cursor",
  "a2a-hub",
]);

const PROBE_ALLOWED_MEDIA_TYPES = new Set([
  "application/json",
  "text/event-stream",
  "text/plain",
  "*/*",
]);

const PROBE_ALLOWED_META_KEYS = new Set([
  "io.modelcontextprotocol/protocolVersion",
  "io.modelcontextprotocol/clientInfo",
  "io.modelcontextprotocol/clientCapabilities",
  "progressToken",
  "callId",
  "sessionId",
  "windowId",
  "itemId",
  "traceparent",
  "tracestate",
  "openai/userLocation",
  "openai/subject",
  "openai/request_id",
  "openai/session",
  "openai/organization",
]);

const PROBE_ALLOWED_PARAM_KEYS = new Set([
  "protocolVersion",
  "capabilities",
  "clientInfo",
  "name",
  "version",
  "experimental",
  "extensions",
  "elicitation",
  "enabled",
  "mimeTypes",
  "arguments",
  "delivery",
  "mode",
  "url",
  "secret",
  "ttlMs",
  "cursor",
  "_meta",
  "io.modelcontextprotocol/protocolVersion",
  "io.modelcontextprotocol/clientInfo",
  "io.modelcontextprotocol/clientCapabilities",
  "io.modelcontextprotocol/ui",
  "openai/visibility",
  "openai/elicitation",
  "userVerification",
]);

const PROBE_ALLOWED_ENUM_BY_KEY = new Map([
  ["protocolVersion", PROBE_ALLOWED_VERSIONS],
  ["io.modelcontextprotocol/protocolVersion", PROBE_ALLOWED_VERSIONS],
  ["mode", new Set(["webhook", "stream", "poll"])],
  ["name", new Set([MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY, ...PROBE_ALLOWED_CLIENT_NAMES])],
  ["event", new Set([MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY])],
]);

const SAFE_ERROR_REASON_RE = /^[a-z0-9_]{1,40}$/;

const PROBE_ALLOWED_HEADERS = [
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "accept",
  "content-type",
];

const INBOX_TASK_READY_DEFINITION = Object.freeze({
  name: MCP_EVENT_INBOX_TASK_READY,
  description:
    "当前授权 Agent 的收件箱存在可认领任务（新派发、追问恢复或审批通过重新排队）。收到后请调用 a2a_poll_inbox({ auto_claim: true }) 认领并处理，一次提醒可能覆盖多条待办。",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        enum: ["pending"],
        description: "收件箱存在待认领任务（零业务文本安全门铃）",
      },
    },
    required: ["reason"],
    additionalProperties: false,
  },
});

const LEADER_UPDATES_READY_DEFINITION = Object.freeze({
  name: MCP_EVENT_LEADER_UPDATES_READY,
  description:
    "仅在当前授权 Leader 派发的任务存在待处理增量更新（终态或追问/审批等阻塞态）时触发的零正文门铃。收到后请调用 a2a_check_updates 按现有水位协议消费（推荐将上次 next_seq 作为 ack_seq 传入以实现至少投递一次），一次提醒可能覆盖多条更新。",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        enum: ["pending"],
        description: "Leader 存在待消费的任务增量更新（零业务文本安全门铃）",
      },
    },
    required: ["reason"],
    additionalProperties: false,
  },
});

function cloneEventDefinition(def) {
  return {
    name: def.name,
    description: def.description,
    delivery: [...def.delivery],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          enum: ["pending"],
          description: def.payloadSchema.properties.reason.description,
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
  };
}

export function negotiateLegacyProtocolVersion(clientProto) {
  const raw = typeof clientProto === "string" ? clientProto.trim() : "";
  if (raw && SUPPORTED_LEGACY_VERSION_SET.has(raw)) {
    return raw;
  }
  return MCP_PROTOCOL_VERSION;
}

export function actorCanSubscribeInboxEvent(ctx) {
  if (!ctx || ctx.actorKind !== "agent") return false;
  if (ctx.role !== "worker" && ctx.role !== "leader") return false;
  const kind = String(ctx.agent?.kind || "");
  if (kind === "device-worker" || kind === "controller") return false;
  return Boolean(ctx.agentId);
}

export function actorCanSubscribeLeaderUpdatesEvent(ctx) {
  if (!ctx || ctx.actorKind !== "agent") return false;
  if (ctx.role !== "leader") return false;
  const kind = String(ctx.agent?.kind || "");
  if (kind === "device-worker" || kind === "controller") return false;
  return Boolean(ctx.agentId);
}

export function actorCanSubscribeEvent(ctx, eventName) {
  if (eventName === MCP_EVENT_INBOX_TASK_READY) return actorCanSubscribeInboxEvent(ctx);
  if (eventName === MCP_EVENT_LEADER_UPDATES_READY) return actorCanSubscribeLeaderUpdatesEvent(ctx);
  return false;
}

export function getMcpEventsForActor(ctx) {
  const out = [];
  if (actorCanSubscribeInboxEvent(ctx)) {
    out.push(cloneEventDefinition(INBOX_TASK_READY_DEFINITION));
  }
  if (actorCanSubscribeLeaderUpdatesEvent(ctx)) {
    out.push(cloneEventDefinition(LEADER_UPDATES_READY_DEFINITION));
  }
  return out;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function handleEventsList(msg, ctx) {
  if (ctx.actorKind !== "agent" && ctx.actorKind !== "controller") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32024,
        message: "MCP Events 仅支持 OAuth 绑定的 Agent 或控制端访问",
        data: { status: 403, error: "forbidden" },
      },
    };
  }
  if (msg.params !== undefined && msg.params !== null && !isPlainObject(msg.params)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32602, message: "events/list 的 params 必须是 JSON 对象" },
    };
  }
  const cursor = msg.params?.cursor;
  if (cursor !== undefined && cursor !== null && String(cursor).trim() !== "") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32602, message: "无效的分页游标 cursor" },
    };
  }
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    result: {
      events: getMcpEventsForActor(ctx),
    },
  };
}

export async function handleEventsSubscribe(msg, ctx) {
  if (!actorCanSubscribeInboxEvent(ctx)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32024,
        message:
          ctx?.actorKind === "controller"
            ? "外部控制端无收件箱认领权限，暂不支持订阅收件箱事件"
            : "MCP Events 订阅仅支持 OAuth 绑定的独立或云端 Agent",
        data: { status: 403, error: "forbidden" },
      },
    };
  }
  if (!isPlainObject(msg.params)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32602, message: "events/subscribe 缺少有效的 params 对象" },
    };
  }
  const requestedEvent = String(msg.params.name || "").trim();
  if (requestedEvent === MCP_EVENT_LEADER_UPDATES_READY && !actorCanSubscribeLeaderUpdatesEvent(ctx)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32024,
        message: "仅总管 Agent (Leader) 可订阅 leader.updates_ready",
        data: { status: 403, error: "leader_required" },
      },
    };
  }
  if (ctx.mcpEvents && typeof ctx.mcpEvents.subscribe === "function") {
    return await ctx.mcpEvents.subscribe(msg, ctx);
  }
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: {
      code: -32015,
      message: "MCP Events 订阅投递引擎尚未启用（当前处于 B1 协议探测阶段）",
      data: { reason: "not_enabled" },
    },
  };
}

export async function handleEventsUnsubscribe(msg, ctx) {
  if (!actorCanSubscribeInboxEvent(ctx)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32024,
        message:
          ctx?.actorKind === "controller"
            ? "外部控制端无收件箱订阅权限"
            : "MCP Events 退订仅支持 OAuth 绑定的独立或云端 Agent",
        data: { status: 403, error: "forbidden" },
      },
    };
  }
  if (!isPlainObject(msg.params)) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32602, message: "events/unsubscribe 缺少有效的 params 对象" },
    };
  }
  if (ctx.mcpEvents && typeof ctx.mcpEvents.unsubscribe === "function") {
    return await ctx.mcpEvents.unsubscribe(msg, ctx);
  }
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: {
      code: -32015,
      message: "MCP Events 订阅投递引擎尚未启用（当前处于 B1 协议探测阶段）",
      data: { reason: "not_enabled" },
    },
  };
}

export function isMcpEventsProbeEnabled(env) {
  const raw = String(env?.AH_MCP_EVENTS_PROBE || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function shortHash(text) {
  const s = String(text || "");
  if (!s) return "";
  return crypto.createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);
}

function describeStringShape(val, keyHint = "") {
  if (val.length === 0) return "string(empty)";
  if (/^https:\/\//i.test(val)) return `string(https,len=${val.length})`;
  if (/^http:\/\//i.test(val)) return `string(http,len=${val.length})`;
  if (/^whsec_/i.test(val)) return `string(whsec,len=${val.length})`;
  const allowedSet = PROBE_ALLOWED_ENUM_BY_KEY.get(keyHint);
  if (allowedSet && allowedSet.has(val)) {
    return `string(${val})`;
  }
  return `string(len=${val.length})`;
}

// 递归提取脱敏结构骨架：仅保留固定白名单协议键名、类型、数组长度与安全特征标签；
// 所有非白名单键名折叠计数，绝不原样输出任何 URL、密钥、Token、未知键名或业务正文。
export function describeRedactedShape(value, keyHint = "", depth = 0) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "boolean" || t === "number") return t;
  if (t === "string") return describeStringShape(value, keyHint);
  if (depth >= 5) return Array.isArray(value) ? `array(len=${value.length},max_depth)` : "object(max_depth)";
  if (Array.isArray(value)) {
    const sample = value.slice(0, 3).map((item) => describeRedactedShape(item, "", depth + 1));
    return { _type: "array", len: value.length, sample };
  }
  if (t === "object") {
    const keys = Object.keys(value);
    const out = {};
    let otherKeysCount = 0;
    let shown = 0;
    for (const k of keys) {
      if (!PROBE_ALLOWED_PARAM_KEYS.has(k)) {
        otherKeysCount += 1;
        continue;
      }
      if (shown >= 24) {
        otherKeysCount += 1;
        continue;
      }
      out[k] = describeRedactedShape(value[k], k, depth + 1);
      shown += 1;
    }
    if (otherKeysCount > 0) out._other_keys_count = otherKeysCount;
    return out;
  }
  return t;
}

function hashGrantShort(grantId) {
  const s = String(grantId || "").trim();
  if (!s) return "";
  return shortHash(s);
}

function sanitizeMediaTypeHeader(rawVal) {
  const parts = String(rawVal || "")
    .split(",")
    .map((segment) => segment.split(";")[0].trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return "";
  const out = [];
  for (const mt of parts.slice(0, 4)) {
    out.push(PROBE_ALLOWED_MEDIA_TYPES.has(mt) ? mt : "other");
  }
  return out.join(", ");
}

function sanitizeHeaderValue(name, rawVal) {
  const s = String(rawVal ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!s) return "";
  if (name === "mcp-protocol-version") {
    return PROBE_ALLOWED_VERSIONS.has(s) ? s : `redacted(len=${s.length})`;
  }
  if (name === "mcp-method") {
    return PROBE_ALLOWED_METHODS.has(s) ? s : `redacted(len=${s.length})`;
  }
  if (name === "mcp-name") {
    return s === MCP_EVENT_INBOX_TASK_READY || s === MCP_EVENT_LEADER_UPDATES_READY
      ? s
      : `redacted(len=${s.length})`;
  }
  if (name === "accept" || name === "content-type") {
    return sanitizeMediaTypeHeader(s);
  }
  return `redacted(len=${s.length})`;
}

function shouldExpandParamsShape(method) {
  return PROBE_EXPAND_PARAMS_METHODS.has(String(method || ""));
}

function summarizeRpcResponse(rpcRes) {
  if (rpcRes === null || rpcRes === undefined) return { kind: "empty" };
  if (Array.isArray(rpcRes)) {
    return { kind: "batch", count: rpcRes.length };
  }
  if (rpcRes.error && typeof rpcRes.error === "object") {
    const reason =
      typeof rpcRes.error.data?.reason === "string" && SAFE_ERROR_REASON_RE.test(rpcRes.error.data.reason)
        ? rpcRes.error.data.reason
        : undefined;
    return {
      kind: "error",
      code: Number(rpcRes.error.code),
      ...(reason ? { reason } : {}),
    };
  }
  if (rpcRes.result && typeof rpcRes.result === "object") {
    const out = { kind: "result", keys: Object.keys(rpcRes.result).slice(0, 16) };
    if (typeof rpcRes.result.protocolVersion === "string" && PROBE_ALLOWED_VERSIONS.has(rpcRes.result.protocolVersion)) {
      out.protocol_version = rpcRes.result.protocolVersion;
    }
    if (rpcRes.result.capabilities && typeof rpcRes.result.capabilities === "object") {
      out.capability_keys = Object.keys(rpcRes.result.capabilities).slice(0, 16);
    }
    if (Array.isArray(rpcRes.result.events)) {
      out.events_count = rpcRes.result.events.length;
    }
    return out;
  }
  return { kind: "other" };
}

export function buildMcpProbeEntry({
  req,
  rpcPayload = null,
  rpcRes = null,
  httpStatus = 200,
  durationMs = 0,
  mcpCtx = null,
} = {}) {
  const headers = {};
  const rawHeaders = req?.headers || {};
  for (const name of PROBE_ALLOWED_HEADERS) {
    const val = sanitizeHeaderValue(name, rawHeaders[name]);
    if (val) headers[name] = val;
  }

  const isBatch = Array.isArray(rpcPayload);
  const single = !isBatch && isPlainObject(rpcPayload) ? rpcPayload : null;
  const rawMethod = single ? String(single.method || "") : "";
  const method = isBatch
    ? "__batch__"
    : !rawMethod
      ? ""
      : PROBE_ALLOWED_METHODS.has(rawMethod)
        ? rawMethod
        : `unknown(len=${rawMethod.length},h=${shortHash(rawMethod)})`;

  const rawClientName = typeof single?.params?.clientInfo?.name === "string" ? single.params.clientInfo.name.trim() : "";
  const clientName = !rawClientName
    ? ""
    : PROBE_ALLOWED_CLIENT_NAMES.has(rawClientName)
      ? rawClientName
      : `client(len=${rawClientName.length},h=${shortHash(rawClientName)})`;

  let metaKeys = [];
  let unknownMetaKeysCount = 0;
  if (isPlainObject(single?.params?._meta)) {
    for (const k of Object.keys(single.params._meta)) {
      if (PROBE_ALLOWED_META_KEYS.has(k) && metaKeys.length < 16) metaKeys.push(k);
      else unknownMetaKeysCount += 1;
    }
  }

  const httpMethodRaw = String(req?.method || "POST").toUpperCase();
  const httpMethod = ["GET", "POST", "DELETE", "HEAD", "OPTIONS"].includes(httpMethodRaw) ? httpMethodRaw : "OTHER";

  const entry = {
    ts: new Date().toISOString(),
    http_method: httpMethod,
    http_status: Number(httpStatus || 200),
    duration_ms: Math.max(0, Math.round(Number(durationMs || 0))),
    actor_kind: String(mcpCtx?.actorKind || ""),
    actor_role: String(mcpCtx?.role || ""),
    ...(mcpCtx?.rawActor?.oauthGrantId ? { grant_hash: hashGrantShort(mcpCtx.rawActor.oauthGrantId) } : {}),
    headers,
    is_batch: isBatch,
    ...(isBatch ? { batch_len: rpcPayload.length } : {}),
    ...(method ? { rpc_method: method } : {}),
    ...(single ? { has_id: single.id !== undefined && single.id !== null } : {}),
    ...(clientName ? { client_name: clientName } : {}),
    ...(metaKeys.length ? { meta_keys: metaKeys } : {}),
    ...(unknownMetaKeysCount > 0 ? { unknown_meta_keys_count: unknownMetaKeysCount } : {}),
    ...(single && shouldExpandParamsShape(rawMethod) && single.params !== undefined
      ? { params_shape: describeRedactedShape(single.params, "params", 0) }
      : {}),
    response: summarizeRpcResponse(rpcRes),
  };
  return entry;
}

export function emitMcpProbeLog(entry, logger = console) {
  try {
    const line = `[mcp-probe] ${JSON.stringify(entry)}`;
    if (typeof logger?.info === "function") logger.info(line);
    else if (typeof logger?.log === "function") logger.log(line);
  } catch {}
}
