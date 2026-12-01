// MCP tools/call 出门前按 outputSchema 校验。失败只记服务端日志并返回明确错误，
// 绝不把残缺或不合规结果发给客户端。

import { findMcpToolEntry } from "./tools.mjs";
import { validateJsonSchema } from "./json-schema.mjs";

export function presentMcpToolResult(toolName, result, { logger } = {}) {
  const entry = findMcpToolEntry(toolName);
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
    return {
      isError: true,
      structuredContent: { ok: false, error: "schema_mismatch", message, schema_errors: errors },
    };
  }
  return { isError: false, structuredContent: result };
}
