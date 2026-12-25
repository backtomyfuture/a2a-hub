// MCP 只读脱敏视图薄导出：领域实现在 ../task-present.mjs，避免 core 服务反向依赖 mcp/。

export {
  annotateThreadView,
  collectTaskAttachments,
  collectTaskDeliverables,
  evaluateReceiptQuality,
  evaluateReceiptSchemaValidation,
  normalizeDeliverables,
  normalizeStructuredConfirmFields,
  presentTaskActivity,
  presentTaskFailure,
  presentThreadForReader,
  summarizeWorkflowRun,
  tagTaskMine,
} from "../task-present.mjs";

export function readerActorId(ctx) {
  if (ctx.actorKind === "agent") return String(ctx.agentId || "");
  if (ctx.agentId && ctx.agentId !== "owner") return String(ctx.agentId);
  return "owner";
}
