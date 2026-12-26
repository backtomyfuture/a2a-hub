import { MAX_MCP_WAIT_SEC } from "./tools.mjs";

export function clampWaitSec(val, maxSec = MAX_MCP_WAIT_SEC) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const cap = Number.isFinite(Number(maxSec)) && Number(maxSec) > 0 ? Math.trunc(Number(maxSec)) : MAX_MCP_WAIT_SEC;
  return Math.min(Math.max(Math.round(n), 1), cap);
}

export const LEGACY_WORKFLOW_ARGS = [
  "playbook_id",
  "step_agents",
  "skip_steps",
  "instruction_overrides",
  "confirm_overrides",
  "skip_confirm",
];

export function findLegacyWorkflowArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const keys = new Set(Object.getOwnPropertyNames(args));
  return LEGACY_WORKFLOW_ARGS.filter((k) => keys.has(k));
}

export function assertNoLegacyWorkflowArgs(args) {
  const hits = findLegacyWorkflowArgs(args);
  if (hits.length > 0) {
    throw makeToolError(
      `协作模板参数已下线: ${hits.join(", ")}；请移除旧参数，改用显式 steps 数组提交多步协作（例: { goal_text, steps: [{ key, name, agents, instruction, confirm_after }] }）`,
      "deprecated_workflow_field",
      400
    );
  }
}

export function makeToolError(message, code = "bad_request", statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}
