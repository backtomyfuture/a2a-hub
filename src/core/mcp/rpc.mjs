// MCP JSON-RPC 2.0 协议分发（initialize / ping / tools/* / resources/* / events/*）。

import { actorCanAccessFile } from "../access.mjs";
import { controlKeysIn, DAEMON_VERSION } from "../config.mjs";
import { extractHubFileId } from "../../store/files.mjs";
import {
  actorCanSubscribeInboxEvent,
  handleEventsList,
  handleEventsSubscribe,
  handleEventsUnsubscribe,
  negotiateLegacyProtocolVersion,
} from "./events.mjs";
import { MCP_PROTOCOL_VERSION, assertMcpToolAccess, getMcpToolsForRole, resolveMcpToolEntry } from "./tools.mjs";
import { executeMcpTool } from "./handlers.mjs";
import { validateJsonSchema } from "./json-schema.mjs";
import { presentMcpToolResult } from "./output-guard.mjs";
import { assertNoLegacyWorkflowArgs, makeToolError } from "./util.mjs";

// 兼容历史/测试别名字段，不放入 tools/list schema，但允许入参透传到 handler 校验或忽略。
const COMPAT_ALIASES = {
  a2a_register: new Set(["skills", "tools"]),
  a2a_dispatch_task: new Set(["instruction", "prompt", "params"]),
  a2a_check_updates: new Set(["since_seq", "leader_id"]),
  a2a_submit_receipt: new Set(["flowAction"]),
  a2a_reply_task: new Set(["add_rounds", "add_subtasks"]),
  a2a_create_schedule: new Set([
    "goal_text",
    "mode",
    "playbook_id",
    "step_agents",
    "command",
    "cwd",
    "env",
    "approval_policy",
    "args",
    "shell",
    "executable",
    "script",
  ]),
};

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = tmp;
    }
  }
  return dp[m];
}

function findClosestKey(unknownKey, validKeys) {
  if (!validKeys.length) return "";
  const snake = unknownKey.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (validKeys.includes(snake)) return snake;
  const lower = unknownKey.toLowerCase();
  let best = "";
  let bestDist = Infinity;
  for (const k of validKeys) {
    const d = Math.min(levenshtein(lower, k.toLowerCase()), levenshtein(snake, k.toLowerCase()));
    if (d < bestDist) {
      bestDist = d;
      best = k;
    }
  }
  const threshold = Math.max(2, Math.min(4, Math.ceil(unknownKey.length / 2)));
  return bestDist <= threshold ? best : "";
}

function validateToolArguments(toolName, entry, rawArgs, { role = "worker" } = {}) {
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    throw makeToolError("arguments 必须是 JSON 对象", "invalid_arguments", 400);
  }
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const schema = entry?.tool?.inputSchema;
  if (!schema || typeof schema !== "object") return args;

  const isLeaderOrCtl = role === "leader" || role === "controller";

  if (toolName === "a2a_start_workflow") {
    // 优先拦截已下线的场景模板与覆盖参数（含空值/false/混传），给出明确迁移指引。
    assertNoLegacyWorkflowArgs(args);
  }

  // Worker 定时工具在 schema 校验前优先拦截 EXEC_CONTROL_KEYS，避免被 generic invalid_arguments 掩盖。
  if (!isLeaderOrCtl && (toolName === "a2a_create_schedule" || toolName === "a2a_schedule_checkin")) {
    const forbiddenExec = controlKeysIn(args);
    if (forbiddenExec.length) {
      throw makeToolError(
        `定时任务参数严禁包含执行控制字段: ${forbiddenExec.join(", ")}`,
        "exec_control_key_forbidden",
        400
      );
    }
  }

  const props = schema.properties || {};
  const validKeys = Object.keys(props);
  // COMPAT_ALIASES 按角色隔离：Worker 调用 a2a_create_schedule 时严禁复用 Leader 兼容别名。
  const compat = toolName === "a2a_create_schedule" && !isLeaderOrCtl ? null : COMPAT_ALIASES[toolName];

  if (schema.additionalProperties === false) {
    for (const key of Object.getOwnPropertyNames(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, key) && !compat?.has(key)) {
        const hint = findClosestKey(key, validKeys);
        const hintText = hint ? `，你是不是想传 "${hint}"？` : "";
        throw makeToolError(`未知参数 "${key}"${hintText} (工具 ${toolName})`, "invalid_arguments", 400);
      }
    }
  }

  // 剥离兼容别名与由业务 handler 返回更精确域错误码的字段，再执行结构与类型校验。
  const checkArgs = { ...args };
  if (compat) {
    for (const k of compat) delete checkArgs[k];
  }
  if (toolName === "a2a_inspect" && typeof checkArgs.view === "string" && !props.view?.enum?.includes(checkArgs.view)) {
    delete checkArgs.view;
  }
  if (toolName === "a2a_submit_receipt") {
    if (typeof checkArgs.flow_action === "string" && !props.flow_action?.enum?.includes(checkArgs.flow_action)) {
      delete checkArgs.flow_action;
    }
    // 标量根 receipt_schema 允许传入 boolean/number/string/null 作为 data，交由 handler 与 TaskService 按契约校验。
    if (
      Object.prototype.hasOwnProperty.call(checkArgs, "data") &&
      (checkArgs.data === null || typeof checkArgs.data !== "object")
    ) {
      delete checkArgs.data;
    }
  }
  if (toolName === "a2a_create_schedule") {
    if (checkArgs.timeout_sec !== undefined && typeof checkArgs.timeout_sec !== "number") {
      delete checkArgs.timeout_sec;
    }
    if (Array.isArray(checkArgs.steps)) {
      checkArgs.steps = checkArgs.steps.map((st) => {
        if (!st || typeof st !== "object" || Array.isArray(st)) return st;
        const copy = { ...st };
        const { receipt_schema: _ignoredStepSchema, ...restForControl } = copy;
        for (const ck of controlKeysIn(restForControl)) delete copy[ck];
        if (copy.gate !== undefined && typeof copy.gate !== "boolean") delete copy.gate;
        return copy;
      });
    }
  }

  const errors = validateJsonSchema(schema, checkArgs);
  if (errors.length) {
    throw makeToolError(`参数校验失败: ${errors[0]}`, "invalid_arguments", 400);
  }
  return args;
}

function isTextResourceBuffer(buffer, mime) {
  const baseMime = String(mime || "").split(";")[0].trim().toLowerCase();
  const textLikeMime =
    baseMime.startsWith("text/") ||
    [
      "application/json",
      "application/xml",
      "application/yaml",
      "application/javascript",
      "application/typescript",
      "application/x-sh",
    ].includes(baseMime);
  const isValidUtf8 = !buffer.includes(0) && Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
  return textLikeMime || isValidUtf8;
}

function handleResourcesList(msg, ctx) {
  if (ctx.actorKind !== "agent" && ctx.actorKind !== "controller") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32003, message: "MCP 仅支持 OAuth 绑定的 Agent 或控制端调用", data: { status: 403, error: "forbidden" } },
    };
  }
  const isLeaderOrCtl = ctx.actorKind === "controller" || ctx.role === "leader";
  const resources = isLeaderOrCtl
    ? [
        {
          uri: "hub://agents",
          name: "可用 Agent 节点目录",
          description: "当前 a2a-hub 全网 Agent 能力、在线状态与可用工作区",
          mimeType: "application/json",
        },
      ]
    : [];
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    result: { resources },
  };
}

function handleResourcesRead(msg, ctx) {
  if (ctx.actorKind !== "agent" && ctx.actorKind !== "controller") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32003, message: "MCP 仅支持 OAuth 绑定的 Agent 或控制端调用", data: { status: 403, error: "forbidden" } },
    };
  }
  const uri = String(msg.params?.uri || "").trim();
  if (!uri) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32602, message: "缺少资源 URI params.uri" },
    };
  }
  const isLeaderOrCtl = ctx.actorKind === "controller" || ctx.role === "leader";

  if (uri === "hub://agents") {
    if (!isLeaderOrCtl) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32003, message: "仅总管 Agent (Leader) 或控制端可读取 hub://agents", data: { status: 403, error: "leader_required" } },
      };
    }
    const agents = typeof ctx.formatAgentsPublicList === "function"
      ? ctx.formatAgentsPublicList(ctx.rawActor)
      : ctx.store.listAgents();
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        contents: [
          {
            uri: "hub://agents",
            mimeType: "application/json",
            text: JSON.stringify({ ok: true, count: agents.length, agents }),
          },
        ],
      },
    };
  }

  if (uri === "hub://playbooks") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32002,
        message: "资源 hub://playbooks 已下线：协作场景模板已移除，请直接调用 a2a_start_workflow 传入显式 steps（或使用 a2a_dispatch_task / summarize_by）",
        data: { status: 404, error: "resource_not_found" },
      },
    };
  }

  const fileId = extractHubFileId(uri);
  if (fileId) {
    if (!ctx.fileStore || !ctx.store) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32603, message: "FileStore 未就绪" },
      };
    }
    const meta = ctx.store.getFileMeta(fileId);
    if (!meta) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32002, message: "文件不存在或已过期", data: { status: 404, error: "not_found" } },
      };
    }
    if (!actorCanAccessFile(ctx.rawActor, meta, ctx.store)) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32003, message: "无权读取该文件", data: { status: 403, error: "forbidden" } },
      };
    }
    if (Number(meta.size || 0) > 2097152) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32002, message: "文件大小超过直接读取上限 (2MB)，请通过 /api/v1/files 下载", data: { status: 413, error: "file_too_large" } },
      };
    }
    const read = ctx.fileStore.readBuffer(fileId);
    if (!read) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32002, message: "文件不存在或已过期", data: { status: 404, error: "not_found" } },
      };
    }
    if (read.buffer.byteLength > 2097152) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32002, message: "文件大小超过直接读取上限 (2MB)，请通过 /api/v1/files 下载", data: { status: 413, error: "file_too_large" } },
      };
    }
    const mimeType = read.meta.mime || "application/octet-stream";
    const item = isTextResourceBuffer(read.buffer, mimeType)
      ? { uri, mimeType, text: read.buffer.toString("utf8") }
      : { uri, mimeType, blob: read.buffer.toString("base64") };
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: { contents: [item] },
    };
  }

  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code: -32002, message: `未知资源 URI: ${uri}`, data: { status: 404, error: "resource_not_found" } },
  };
}

async function handleSingleRpc(msg, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
    };
  }

  const method = String(msg.method || "");
  const hasId = msg.id !== undefined && msg.id !== null;

  // MCP 通知帧（如 notifications/initialized, notifications/cancelled）无需返回响应体
  if (!hasId && method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    if (ctx.actorKind === "agent" && ctx.agentId) {
      ctx.store.touchAgentSeen(ctx.agentId);
    }
    const rawClientName = msg.params?.clientInfo?.name;
    const clientLabel = typeof rawClientName === "string"
      ? rawClientName.replace(/[\r\n\t]+/g, " ").trim().slice(0, 48)
      : "";
    if (clientLabel && typeof ctx.onClientInfo === "function") {
      ctx.onClientInfo(clientLabel);
    }
    const protocolVersion = negotiateLegacyProtocolVersion(msg.params?.protocolVersion);
    const identityHint = ctx.actorKind === "controller"
      ? `当前会话已通过 OAuth 授权绑定控制端「${ctx.agentId}」，调用工具无需传入 Token 或 URL。`
      : `当前会话已通过 OAuth 授权绑定 Agent「${ctx.agentId}」（角色: ${ctx.role}），调用工具无需传入 Token 或 URL。`;
    const capabilities = {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      // 首版仅向拥有收件箱权限的独立/云端 Agent 宣告 events 能力，控制端暂不暴露空事件入口。
      ...(actorCanSubscribeInboxEvent(ctx) ? { events: {} } : {}),
    };
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion,
        capabilities,
        serverInfo: {
          name: "a2a-hub",
          version: DAEMON_VERSION,
        },
        instructions: `a2a-hub 个人多 Agent 编排中台 MCP 服务。${identityHint}本服务用于中台任务协作与回执，不限制客户端使用其他已获授权的执行能力，也不授予额外权限。`,
      },
    };
  }

  if (method === "ping") {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {},
    };
  }

  if (method === "tools/list") {
    if (ctx.actorKind === "agent" && ctx.agentId) {
      ctx.store.touchAgentSeen(ctx.agentId);
    }
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        tools: getMcpToolsForRole(ctx.role),
      },
    };
  }

  if (method === "resources/list") {
    return handleResourcesList(msg, ctx);
  }

  if (method === "resources/read") {
    return handleResourcesRead(msg, ctx);
  }

  if (method === "events/list") {
    return handleEventsList(msg, ctx);
  }

  if (method === "events/subscribe") {
    return await handleEventsSubscribe(msg, ctx);
  }

  if (method === "events/unsubscribe") {
    return await handleEventsUnsubscribe(msg, ctx);
  }

  if (method === "tools/call") {
    const toolName = String(msg.params?.name || "").trim();
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: { code: -32602, message: "缺少工具名称 params.name" },
      };
    }
    try {
      const hasCustomExec = typeof ctx.executeMcpTool === "function";
      if (!hasCustomExec) {
        assertMcpToolAccess(toolName, ctx, makeToolError);
      }
      const entry = resolveMcpToolEntry(toolName, ctx.role);
      if (!entry && !hasCustomExec) {
        const notFoundErr = new Error(
          toolName === "a2a_list_playbooks"
            ? "未知 MCP 工具: a2a_list_playbooks（协作场景模板已下线，请直接调用 a2a_start_workflow 传入显式 steps，或使用 a2a_dispatch_task / summarize_by）"
            : `未知 MCP 工具: ${toolName}`
        );
        notFoundErr.rpcCode = -32602;
        throw notFoundErr;
      }
      const validatedArgs = entry
        ? validateToolArguments(toolName, entry, msg.params?.arguments, { role: ctx.role })
        : (msg.params?.arguments || {});
      // ctx.executeMcpTool 是测试注入点，生产路径走默认的 executeMcpTool。
      const result = await (ctx.executeMcpTool || executeMcpTool)(toolName, validatedArgs, ctx);
      const presented = presentMcpToolResult(toolName, result, { logger: ctx.logger });
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(presented.structuredContent),
            },
          ],
          structuredContent: presented.structuredContent,
          isError: presented.isError,
        },
      };
    } catch (err) {
      if (err?.rpcCode) {
        return {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: err.rpcCode, message: err.message },
        };
      }
      const errPayload = {
        ok: false,
        error: err?.code || "tool_error",
        message: err?.message || String(err),
        ...(Array.isArray(err?.available_models) ? { available_models: err.available_models } : {}),
        ...(err?.requested_model ? { requested_model: err.requested_model } : {}),
        ...(Array.isArray(err?.available_thinking) ? { available_thinking: err.available_thinking } : {}),
        ...(err?.requested_thinking ? { requested_thinking: err.requested_thinking } : {}),
        ...(Array.isArray(err?.available_workspaces) ? { available_workspaces: err.available_workspaces } : {}),
        ...(err?.requested_workspace ? { requested_workspace: err.requested_workspace } : {}),
        ...(Array.isArray(err?.constraints) ? { constraints: err.constraints } : {}),
        ...(err?.details && typeof err.details === "object" ? { details: err.details } : {}),
      };
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(errPayload),
            },
          ],
          structuredContent: errPayload,
          isError: true,
        },
      };
    }
  }

  if (!hasId) return null;
  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `未知 MCP 方法: ${method}` },
  };
}

export async function handleMcpRpcMessage(payload, ctx) {
  if (Array.isArray(payload)) {
    if (!payload.length) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Empty batch" },
      };
    }
    const results = (await Promise.all(payload.map((item) => handleSingleRpc(item, ctx)))).filter(Boolean);
    return results.length ? results : null;
  }
  return await handleSingleRpc(payload, ctx);
}
