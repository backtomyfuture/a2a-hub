// 零外部依赖原生 MCP (Model Context Protocol) 服务端出口（JSON-RPC 2.0）。
// 仅通过网关 Streamable HTTP 入口 `/api/v1/mcp` 提供服务，由 OAuth 2.1 Bearer Token 绑定 Agent 或控制端身份。
// 实现已按职责拆到 src/core/mcp/：tools（声明式注册表）、present（只读脱敏视图）、
// handlers（工具执行）、rpc（JSON-RPC 分发）。本文件保持既有导出不变。

export { MCP_PROTOCOL_VERSION, MAX_MCP_WAIT_SEC, getMcpToolsForRole } from "./mcp/tools.mjs";
export {
  MCP_EVENT_INBOX_TASK_READY,
  MCP_EVENT_LEADER_UPDATES_READY,
  SUPPORTED_MCP_LEGACY_VERSIONS,
  actorCanSubscribeEvent,
  actorCanSubscribeInboxEvent,
  actorCanSubscribeLeaderUpdatesEvent,
  getMcpEventsForActor,
  negotiateLegacyProtocolVersion,
} from "./mcp/events.mjs";
export { presentThreadForReader } from "./mcp/present.mjs";
export { handleMcpRpcMessage } from "./mcp/rpc.mjs";
