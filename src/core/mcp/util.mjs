import { MAX_MCP_WAIT_SEC } from "./tools.mjs";

export function clampWaitSec(val, maxSec = MAX_MCP_WAIT_SEC) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const cap = Number.isFinite(Number(maxSec)) && Number(maxSec) > 0 ? Math.trunc(Number(maxSec)) : MAX_MCP_WAIT_SEC;
  return Math.min(Math.max(Math.round(n), 1), cap);
}

export { assertNoLegacyWorkflowStartFields as assertNoLegacyWorkflowArgs } from "../workflow-review.mjs";

export function makeToolError(message, code = "bad_request", statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}
