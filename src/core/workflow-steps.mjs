import { clampTimeoutSec, controlKeysIn, sanitizeSlug } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateWorkspaceName } from "./workspace.mjs";
import { normalizeGateRule } from "./gate-rules.mjs";

function normalizeStepBranches(rawBranches, stepIdx) {
  if (!Array.isArray(rawBranches) || !rawBranches.length) {
    throw makeHttpError(`第 ${stepIdx + 1} 步的 branches 必须是非空数组`, 400, "invalid_step");
  }
  const seenBranchKeys = new Set();
  return rawBranches.map((b, bIdx) => {
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支配置无效`, 400, "invalid_step");
    }
    // 顶层允许声明分支级 timeout_sec，同时对其余顶层键及 params 内层递归严查 EXEC_CONTROL_KEYS
    const { timeout_sec: _allowedBranchTimeout, ...branchCheckTarget } = b;
    const forbidden = controlKeysIn(branchCheckTarget);
    if (forbidden.length) {
      throw makeHttpError(
        `第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支严禁包含执行控制字段: ${forbidden.join(", ")}`,
        400,
        "exec_control_key_forbidden"
      );
    }
    const agent = typeof b.agent === "string" ? b.agent.trim() : "";
    if (!agent) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支缺少有效 agent`, 400, "missing_step_agents");
    }
    const bName = String(b.name || "").trim();
    let bKey = sanitizeSlug(b.key || bName || agent, `branch-${bIdx + 1}`);
    if (seenBranchKeys.has(bKey)) bKey = `${bKey}-${bIdx + 1}`;
    seenBranchKeys.add(bKey);

    if (!isValidModelInput(b.model)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步分支 ${bKey} 模型参数无效`, 400, "invalid_model");
    }
    const bModel = String(b.model || "").trim();
    const rawThinking = b.thinking_level !== undefined ? b.thinking_level : b.thinkingLevel;
    const bThinking = normalizeThinkingLevel(rawThinking, { strict: true });
    const bWorkspace = validateWorkspaceName(b.workspace ?? "");
    const bInstr = String(b.instruction !== undefined ? b.instruction : (b.prompt !== undefined ? b.prompt : "")).trim();
    const bParams = b.params && typeof b.params === "object" && !Array.isArray(b.params) ? b.params : null;
    const hasTimeout = b.timeout_sec !== undefined && b.timeout_sec !== null && b.timeout_sec !== "";
    const bTimeoutSec =
      hasTimeout && Number.isFinite(Number(b.timeout_sec)) && Number(b.timeout_sec) > 0
        ? clampTimeoutSec(b.timeout_sec)
        : undefined;
    const hasRetries = b.max_retries !== undefined && b.max_retries !== null && b.max_retries !== "";
    const bMaxRetries =
      hasRetries && Number.isFinite(Number(b.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(b.max_retries)), 0), 5)
        : undefined;

    return {
      key: bKey,
      ...(bName ? { name: bName } : {}),
      agent,
      ...(bInstr ? { instruction: bInstr } : {}),
      ...(bModel ? { model: bModel } : {}),
      ...(bThinking ? { thinking_level: bThinking } : {}),
      ...(bWorkspace ? { workspace: bWorkspace } : {}),
      ...(bTimeoutSec !== undefined ? { timeout_sec: bTimeoutSec } : {}),
      ...(bMaxRetries !== undefined ? { max_retries: bMaxRetries } : {}),
      ...(bParams && Object.keys(bParams).length ? { params: bParams } : {}),
    };
  });
}

export function normalizeWorkflowSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    const err = new Error("协作步骤不能为空，请至少保留 1 个步骤");
    err.statusCode = 400;
    err.code = "missing_steps";
    throw err;
  }
  const seenKeys = new Set();
  return rawSteps.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      const err = new Error(`第 ${idx + 1} 步配置无效`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }
    const name = String(raw.name || "").trim();
    if (!name) {
      const err = new Error(`第 ${idx + 1} 步缺少步骤名称`);
      err.statusCode = 400;
      err.code = "missing_step_name";
      throw err;
    }
    let key = sanitizeSlug(raw.key || name, `step-${idx + 1}`);
    if (seenKeys.has(key)) key = `${key}-${idx + 1}`;
    seenKeys.add(key);

    let dependsOn;
    if (raw.depends_on !== undefined) {
      if (!Array.isArray(raw.depends_on)) {
        throw makeHttpError(`第 ${idx + 1} 步的 depends_on 必须是步骤 key 字符串数组`, 400, "invalid_workflow_dag");
      }
      const dedupDeps = [];
      const seenDeps = new Set();
      for (const item of raw.depends_on) {
        if (typeof item !== "string" || !item.trim()) {
          throw makeHttpError(`第 ${idx + 1} 步的 depends_on 包含无效步骤 key`, 400, "invalid_workflow_dag");
        }
        const depKey = item.trim();
        if (depKey === key || (raw.key && depKey === String(raw.key).trim())) {
          throw makeHttpError(`第 ${idx + 1} 步「${name}」不能依赖自身 (${depKey})`, 400, "invalid_workflow_dag");
        }
        if (!seenDeps.has(depKey)) {
          seenDeps.add(depKey);
          dedupDeps.push(depKey);
        }
      }
      dependsOn = dedupDeps;
    }

    const normalizedBranches = raw.branches !== undefined ? normalizeStepBranches(raw.branches, idx) : undefined;

    const rawAgents = Array.isArray(raw.agents)
      ? raw.agents
      : Array.isArray(raw.default_agents)
        ? raw.default_agents
        : raw.to
          ? (Array.isArray(raw.to) ? raw.to : [raw.to])
          : [];
    const defaultAgents = normalizedBranches
      ? [...new Set(normalizedBranches.map((br) => br.agent))]
      : [...new Set(rawAgents.map((a) => String(a || "").trim()).filter(Boolean))];
    const mode =
      raw.mode === "parallel" || defaultAgents.length > 1 || (normalizedBranches && normalizedBranches.length > 1)
        ? "parallel"
        : "single";

    let rawParams = raw.params && typeof raw.params === "object" && !Array.isArray(raw.params) ? { ...raw.params } : null;
    if (raw.inputs !== undefined && raw.inputs !== null) {
      if (typeof raw.inputs !== "object" || Array.isArray(raw.inputs)) {
        throw makeHttpError(`第 ${idx + 1} 步 inputs 必须是 JSON 对象`, 400, "invalid_script_input");
      }
      const forbiddenInputs = controlKeysIn(raw.inputs);
      if (forbiddenInputs.length) {
        throw makeHttpError(
          `第 ${idx + 1} 步 inputs 严禁包含执行控制字段: ${forbiddenInputs.join(", ")}`,
          400,
          "exec_control_key_forbidden"
        );
      }
      if (!rawParams) rawParams = {};
      if (rawParams.inputs === undefined) rawParams.inputs = raw.inputs;
    }
    if (rawParams) {
      const { receipt_schema: _ignoredReceiptSchema, ...paramsForControl } = rawParams;
      const forbidden = controlKeysIn(paramsForControl);
      if (forbidden.length) {
        const err = new Error(`第 ${idx + 1} 步参数严禁包含执行控制字段: ${forbidden.join(", ")}`);
        err.statusCode = 400;
        err.code = "exec_control_key_forbidden";
        throw err;
      }
    }
    if (!isValidModelInput(raw.model)) {
      const err = new Error(`第 ${idx + 1} 步模型参数无效`);
      err.statusCode = 400;
      err.code = "invalid_model";
      throw err;
    }
    const model = String(raw.model || "").trim();
    const rawThinking = raw.thinking_level !== undefined ? raw.thinking_level : raw.thinkingLevel;
    const thinkingLevel = normalizeThinkingLevel(rawThinking, { strict: true });
    const workspace = validateWorkspaceName(raw.workspace ?? "");
    const hasTimeout = raw.timeout_sec !== undefined && raw.timeout_sec !== null && raw.timeout_sec !== "";
    const hasRetries = raw.max_retries !== undefined && raw.max_retries !== null && raw.max_retries !== "";
    const stepTimeoutSec =
      hasTimeout && Number.isFinite(Number(raw.timeout_sec)) && Number(raw.timeout_sec) > 0
        ? clampTimeoutSec(raw.timeout_sec)
        : undefined;
    const stepMaxRetries =
      hasRetries && Number.isFinite(Number(raw.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(raw.max_retries)), 0), 5)
        : undefined;

    if (raw.gate !== undefined && typeof raw.gate !== "boolean") {
      const err = new Error(`第 ${idx + 1} 步的 gate 必须是布尔值`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }
    const gateRule = raw.gate_rule !== undefined && raw.gate_rule !== null ? normalizeGateRule(raw.gate_rule) : undefined;

    return {
      key,
      name,
      mode,
      instruction: String(raw.instruction || "").trim(),
      default_agents: defaultAgents,
      prefer_leader: Boolean(raw.prefer_leader),
      confirm_after: Boolean(raw.confirm_after),
      optional: Boolean(raw.optional),
      gate: raw.gate === true,
      ...(gateRule ? { gate_rule: gateRule } : {}),
      ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
      ...(normalizedBranches ? { branches: normalizedBranches } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
      ...(workspace ? { workspace } : {}),
      ...(stepTimeoutSec !== undefined ? { timeout_sec: stepTimeoutSec } : {}),
      ...(stepMaxRetries !== undefined ? { max_retries: stepMaxRetries } : {}),
      ...(rawParams && Object.keys(rawParams).length ? { params: rawParams } : {}),
    };
  });
}
