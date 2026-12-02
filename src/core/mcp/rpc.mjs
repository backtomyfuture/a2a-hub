// MCP JSON-RPC 2.0 协议分发（initialize / ping / tools/list / tools/call）。

import { DAEMON_VERSION } from "../config.mjs";
import { MCP_PROTOCOL_VERSION, getMcpToolsForRole } from "./tools.mjs";
import { executeMcpTool } from "./handlers.mjs";
import { presentMcpToolResult } from "./output-guard.mjs";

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
    if (ctx.actorKind !== "controller" && ctx.agentId && ctx.agentId !== "owner") {
      ctx.store.touchAgentSeen(ctx.agentId);
    } else if (ctx.actorKind === "device" && ctx.rawActor?.id) {
      ctx.store.touchDeviceSeen(ctx.rawActor.id);
    }
    const rawClientName = msg.params?.clientInfo?.name;
    const clientLabel = typeof rawClientName === "string"
      ? rawClientName.replace(/[\r\n\t]+/g, " ").trim().slice(0, 48)
      : "";
    if (clientLabel && typeof ctx.onClientInfo === "function") {
      ctx.onClientInfo(clientLabel);
    }
    const clientProto = msg.params?.protocolVersion;
    const protocolVersion = typeof clientProto === "string" && clientProto.trim()
      ? clientProto.trim()
      : MCP_PROTOCOL_VERSION;
    const identityHint = ctx.actorKind === "controller"
      ? `当前会话已通过控制端凭证安全绑定「${ctx.agentId}」，调用工具无需传入 Token 或 URL。`
      : ctx.agentId && ctx.agentId !== "owner"
      ? `当前会话已通过凭据安全绑定 Agent「${ctx.agentId}」（角色: ${ctx.role}），调用工具无需传入 Token 或 URL。`
      : `当前会话以机主权限连接（角色视图: ${ctx.role}）。`;
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "a2a-hub",
          version: DAEMON_VERSION,
        },
        instructions: `a2a-hub 个人多 Agent 编排中台 MCP 服务。${identityHint}`,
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
    if (ctx.actorKind !== "controller" && ctx.agentId && ctx.agentId !== "owner") {
      ctx.store.touchAgentSeen(ctx.agentId);
    } else if (ctx.actorKind === "device" && ctx.rawActor?.id) {
      ctx.store.touchDeviceSeen(ctx.rawActor.id);
    }
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        tools: getMcpToolsForRole(ctx.role),
      },
    };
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
      // ctx.executeMcpTool 是测试注入点，生产路径走默认的 executeMcpTool。
      const result = await (ctx.executeMcpTool || executeMcpTool)(toolName, msg.params?.arguments || {}, ctx);
      const presented = presentMcpToolResult(toolName, result, { logger: ctx.logger });
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(presented.structuredContent, null, 2),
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
        ...(Array.isArray(err?.constraints) ? { constraints: err.constraints } : {}),
      };
      return {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(errPayload, null, 2),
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
