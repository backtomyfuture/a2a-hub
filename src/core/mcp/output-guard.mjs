// MCP tools/call 出门前按 outputSchema 校验。失败只记服务端日志并返回明确错误，
// 绝不把残缺或不合规结果发给客户端；若已落库写结果被拦截，仅附带最小安全 committed_hint 便于对账。

import { MCP_TOOL_REGISTRY } from "./tools.mjs";
import { validateJsonSchema } from "./json-schema.mjs";

const MCP_TOOL_MAP = new Map(MCP_TOOL_REGISTRY.map((entry) => [entry.tool.name, entry]));

function extractCommittedHint(result) {
  if (!result || typeof result !== "object") return null;
  const taskId =
    (typeof result.task_id === "string" && result.task_id) ||
    (typeof result.task?.id === "string" && result.task.id) ||
    (Array.isArray(result.tasks) && typeof result.tasks[0]?.id === "string" && result.tasks[0].id) ||
    undefined;
  const contextId =
    (typeof result.context_id === "string" && result.context_id) ||
    (typeof result.task?.context_id === "string" && result.task.context_id) ||
    (typeof result.thread?.context_id === "string" && result.thread.context_id) ||
    undefined;
  const nextSeq = Number.isFinite(Number(result.next_seq)) ? Number(result.next_seq) : undefined;
  if (!taskId && !contextId && nextSeq === undefined) return null;
  return {
    ...(taskId ? { task_id: taskId } : {}),
    ...(contextId ? { context_id: contextId } : {}),
    ...(nextSeq !== undefined ? { next_seq: nextSeq } : {}),
  };
}

export function presentMcpToolResult(toolName, result, { logger } = {}) {
  const entry = MCP_TOOL_MAP.get(toolName) || null;
  const schema = entry?.tool?.outputSchema;
  if (!schema) {
    const message = `工具 ${toolName} 未声明 outputSchema，结果未发送给客户端`;
    (logger || console).error?.(`[a2a-hub] ${message}`);
    return {
      isError: true,
      structuredContent: { ok: false, error: "schema_mismatch", message, schema_errors: [message] },
    };
  }
  const errors = validateJsonSchema(schema, result);
  if (errors.length) {
    const message = `工具 ${toolName} 的返回值未通过 outputSchema 校验，结果未发送给客户端。${errors[0]}`;
    (logger || console).error?.(`[a2a-hub] MCP outputSchema mismatch for ${toolName}: ${errors.join("; ")}`);
    const committedHint = extractCommittedHint(result);
    return {
      isError: true,
      structuredContent: {
        ok: false,
        error: "schema_mismatch",
        message,
        schema_errors: errors,
        ...(committedHint ? { committed_hint: committedHint } : {}),
      },
    };
  }
  return { isError: false, structuredContent: result };
}
