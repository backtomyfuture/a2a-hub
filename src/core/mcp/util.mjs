import { MAX_MCP_WAIT_SEC } from "./tools.mjs";

export function clampWaitSec(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.max(Math.round(n), 1), MAX_MCP_WAIT_SEC);
}

export function makeToolError(message, code = "bad_request", statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}
