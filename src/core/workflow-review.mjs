// 协作步骤交付版本标识（review_ref）、严格入参校验与当前步修改资格判定。
// review_ref 仅用于乐观并发版本比对，不承担鉴权；不新增表、令牌存储或过期定时器。

import crypto from "node:crypto";
import { makeHttpError } from "./errors.mjs";
import { ACTIVE_WORKFLOW_STATUSES, TERMINAL_STATES } from "./run-runtime.mjs";
import { isScriptWorker } from "./script-worker.mjs";

export const MAX_STEP_ROUNDS = 5;

export const LEGACY_WORKFLOW_START_FIELDS = Object.freeze([
  "playbook_id",
  "step_agents",
  "skip_steps",
  "instruction_overrides",
  "confirm_overrides",
  "skip_confirm",
]);

const LEGACY_WORKFLOW_START_CAMEL_MAP = Object.freeze({
  playbookId: "playbook_id",
  stepAgents: "step_agents",
  skipSteps: "skip_steps",
  instructionOverrides: "instruction_overrides",
  confirmOverrides: "confirm_overrides",
  skipConfirm: "skip_confirm",
});

export const FORBIDDEN_REVIEW_OVERRIDE_FIELDS = Object.freeze([
  "target_step_index",
  "targetStepIndex",
  "agents",
  "agentsOverride",
  "force",
]);

const REVIEW_REF_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]/;
const APPROVAL_MESSAGE_KINDS = new Set(["auth_request", "auth_decision"]);

// 检查并拒绝已下线的模板与覆盖字段（含 null、""、[]、{}、false）。
export function assertNoLegacyWorkflowStartFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const hits = [];
  for (const key of LEGACY_WORKFLOW_START_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) hits.push(key);
  }
  for (const [camelKey, snakeKey] of Object.entries(LEGACY_WORKFLOW_START_CAMEL_MAP)) {
    if (Object.prototype.hasOwnProperty.call(input, camelKey)) {
      hits.push(`${camelKey} (${snakeKey})`);
    }
  }
  if (hits.length > 0) {
    throw makeHttpError(
      `协作模板与旧覆盖参数已下线，请显式提交非空 steps 数组（请移除字段：${hits.join("、")}）`,
      400,
      "legacy_workflow_field_removed"
    );
  }
}

export function assertNoForbiddenReviewFields(input, action = "confirm") {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const hits = FORBIDDEN_REVIEW_OVERRIDE_FIELDS.filter((key) =>
    Object.prototype.hasOwnProperty.call(input, key)
  );
  if (hits.length > 0) {
    const label = action === "revise" ? "修改当前步" : "确认步骤";
    throw makeHttpError(
      `${label}请求禁止携带覆盖参数：${hits.join("、")}`,
      400,
      "invalid_review_field"
    );
  }
}

export function resolveAliasedField(obj, snakeKey, camelKey) {
  if (!obj || typeof obj !== "object") return undefined;
  const hasSnake = Object.prototype.hasOwnProperty.call(obj, snakeKey);
  const hasCamel = Object.prototype.hasOwnProperty.call(obj, camelKey);
  if (hasSnake && hasCamel && obj[snakeKey] !== obj[camelKey]) {
    throw makeHttpError(`参数 ${snakeKey} 与 ${camelKey} 取值冲突`, 400, "conflicting_field");
  }
  return hasSnake ? obj[snakeKey] : hasCamel ? obj[camelKey] : undefined;
}

export function isDagWorkflowRun(run) {
  return Array.isArray(run?.steps) && run.steps.some((s) => Array.isArray(s?.depends_on));
}

// 线性流程统一视为链式 DAG 特例（step[i] 隐式依赖 step[i-1]），不改写持久化 steps JSON。
export function getEffectiveStepDeps(run, stepIndex) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const idx = Math.trunc(Number(stepIndex));
  if (!Number.isInteger(idx) || idx < 0 || idx >= steps.length) return [];
  if (isDagWorkflowRun(run)) {
    return Array.isArray(steps[idx]?.depends_on) ? steps[idx].depends_on : [];
  }
  if (idx === 0) return [];
  const prevKey = steps[idx - 1]?.key;
  return prevKey ? [prevKey] : [];
}

export function collectTransitiveDownstreamIndices(run, rootStepIndex) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const downstream = new Set();
  const rootKey = steps[rootStepIndex]?.key;
  if (!rootKey) return downstream;
  const queue = [rootKey];
  const visitedKeys = new Set([rootKey]);
  while (queue.length > 0) {
    const curKey = queue.shift();
    for (let i = 0; i < steps.length; i++) {
      if (getEffectiveStepDeps(run, i).includes(curKey)) {
        downstream.add(i);
        const stKey = steps[i]?.key;
        if (stKey && !visitedKeys.has(stKey)) {
          visitedKeys.add(stKey);
          queue.push(stKey);
        }
      }
    }
  }
  return downstream;
}

export function normalizeStrictStepIndex(raw, maxLen = Infinity) {
  let index = NaN;
  if (typeof raw === "number" && Number.isInteger(raw)) {
    index = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      index = Number(trimmed);
    }
  }
  if (!Number.isSafeInteger(index) || index < 0 || index >= maxLen) {
    return { ok: false, code: "invalid_step_index", error: "请显式传入有效的零基步骤序号 step_index" };
  }
  return { ok: true, index };
}

export function normalizeReviewRef(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || REVIEW_REF_CONTROL_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function deriveReviewRef({ runId, stepIndex, round, taskIds }) {
  const payload = JSON.stringify([
    "wf-review-v1",
    String(runId),
    stepIndex,
    round,
    taskIds,
  ]);
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 32);
}

// 仅当交付状态完整（活跃运行、waiting_confirm、round>=1、有序非空 task_ids 且关联任务全部存在）时生成标识。
export function getStepReviewRef(run, stepIndex, { store = null } = {}) {
  if (!run || !run.id || typeof run.id !== "string") return null;
  if (!ACTIVE_WORKFLOW_STATUSES.has(run.status)) return null;
  const stepStates = Array.isArray(run.step_states) ? run.step_states : [];
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= stepStates.length) return null;
  const stepState = stepStates[stepIndex];
  if (!stepState || stepState.status !== "waiting_confirm") return null;

  const round = Number(stepState.round);
  if (!Number.isSafeInteger(round) || round < 1) return null;

  const rawTaskIds = stepState.task_ids;
  if (!Array.isArray(rawTaskIds) || rawTaskIds.length === 0) return null;
  const taskIds = [];
  for (const tid of rawTaskIds) {
    if (typeof tid !== "string" || !tid.trim()) return null;
    taskIds.push(tid.trim());
  }

  if (store && typeof store.getTask === "function") {
    for (const tid of taskIds) {
      const task = store.getTask(tid);
      if (task?.run_id !== run.id || task.step_index !== stepIndex || !TERMINAL_STATES.has(task.state)) return null;
    }
  }
  return deriveReviewRef({ runId: run.id, stepIndex, round, taskIds });
}

export function matchesReviewRef(expected, actual) {
  const normExpected = normalizeReviewRef(expected);
  const normActual = normalizeReviewRef(actual);
  if (!normExpected || !normActual) return false;
  const a = Buffer.from(normExpected, "utf8");
  const b = Buffer.from(normActual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function stepHistoryRequiredApproval(step, taskIds, allTaskIds, store) {
  if (step?.params?.require_approval) return true;
  const historyIds = [
    ...new Set(
      [...(Array.isArray(taskIds) ? taskIds : []), ...(Array.isArray(allTaskIds) ? allTaskIds : [])]
        .filter((id) => typeof id === "string" && id.trim())
        .map((id) => id.trim())
    ),
  ];
  if (!historyIds.length || !store) return false;

  if (typeof store.getTask === "function") {
    for (const tid of historyIds) {
      const t = store.getTask(tid);
      if (!t) continue;
      if (t.params?.require_approval || t.state === "auth-required") return true;
    }
  }
  if (typeof store.hasTaskApprovalHistory === "function") {
    return historyIds.some((id) => store.hasTaskApprovalHistory(id));
  }
  if (typeof store.listMessagesByTaskIds === "function") {
    const msgs = store.listMessagesByTaskIds(historyIds);
    if (msgs.some((m) => APPROVAL_MESSAGE_KINDS.has(m?.kind))) return true;
  } else if (typeof store.listMessages === "function") {
    for (const tid of historyIds) {
      const msgs = store.listMessages(tid) || [];
      if (msgs.some((m) => APPROVAL_MESSAGE_KINDS.has(m?.kind))) return true;
    }
  }
  return false;
}

// 判定指定待确认步骤是否允许机主发起「仅修改当前步」。
export function evaluateStepReviseEligibility(run, stepIndex, { store = null } = {}) {
  const deny = (code, reason, statusCode = 409) => ({
    can_revise: false,
    code,
    reason,
    statusCode,
  });

  if (!run || !ACTIVE_WORKFLOW_STATUSES.has(run.status)) {
    return deny("invalid_state", "当前协作已结束，无法修改", 409);
  }
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const stepStates = Array.isArray(run.step_states) ? run.step_states : [];
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= stepStates.length) {
    return deny("invalid_step_index", "步骤序号无效", 400);
  }
  const step = steps[stepIndex];
  const stepState = stepStates[stepIndex];
  if (!step || !stepState || stepState.status !== "waiting_confirm") {
    return deny("invalid_step_state", "当前步骤不在待确认状态，无法修改", 409);
  }
  const reviewRef = getStepReviewRef(run, stepIndex, { store });
  if (!reviewRef) {
    return deny("delivery_incomplete", "当前交付状态不完整或关联任务缺失，请刷新或终止后重试", 409);
  }

  const downstream = collectTransitiveDownstreamIndices(run, stepIndex);
  for (const dIdx of downstream) {
    const dState = stepStates[dIdx];
    if (!dState) continue;
    if (
      // 其他分支早退可能已跳过汇合点，未曾执行的汇合点保持跳过。
      !["pending", "skipped"].includes(dState.status) ||
      dState.all_task_ids?.length > 0 ||
      Number(dState.round || 0) > 0 ||
      (Array.isArray(dState.task_ids) && dState.task_ids.length > 0)
    ) {
      return deny("downstream_already_started", "依赖此步骤的下游任务已经启动，无法修改当前步，请重新安排协作", 409);
    }
  }

  if (Array.isArray(step.branches) && step.branches.length > 0) {
    return deny("revise_not_supported_branches", "异构分支步骤不支持一键修改，请确认或终止后重新安排", 409);
  }
  const stepAgents = Array.isArray(step.agents)
    ? step.agents
    : Array.isArray(step.default_agents)
      ? step.default_agents
      : [];
  const taskIds = Array.isArray(stepState.task_ids) ? stepState.task_ids : [];
  if (step.mode === "parallel" || stepAgents.length !== 1 || taskIds.length !== 1) {
    return deny("revise_not_supported_multi_agent", "多执行者步骤不支持一键修改，请确认或终止后单独派单", 409);
  }

  const targetAgentId = String(stepAgents[0] || "").trim();
  if (!targetAgentId) {
    return deny("revise_agent_missing", "无法确认原执行助手，请终止后重新安排", 409);
  }
  const curTask = store && typeof store.getTask === "function" ? store.getTask(taskIds[0]) : null;
  if (!curTask) {
    return deny("delivery_incomplete", "原交付任务已缺失，请刷新或终止后重试", 409);
  }
  if (curTask.state !== "completed") {
    return deny("revise_not_supported_state", "当前步骤任务未正常完成，请使用重试、跳过或终止处理", 409);
  }
  if (String(curTask.to_agent_id || "").trim() !== targetAgentId) {
    return deny("revise_agent_mismatch", "原执行助手与当前交付任务不一致，无法安全修改", 409);
  }

  const agent = store && typeof store.getAgent === "function" ? store.getAgent(targetAgentId) : null;
  if (!agent) {
    return deny("revise_agent_missing", `原执行助手不存在: ${targetAgentId}`, 404);
  }
  if (
    isScriptWorker(agent) ||
    step.params?.worker_kind === "script" ||
    curTask.params?.worker_kind === "script"
  ) {
    return deny("revise_not_supported_script", "脚本步骤不支持一键修改，请确认或终止后重新运行", 409);
  }
  if (
    agent.approval_policy === "always" ||
    stepHistoryRequiredApproval(step, taskIds, stepState.all_task_ids, store)
  ) {
    return deny("revise_not_supported_approval", "该步骤曾要求高危执行审批，不支持一键修改；请确认或终止后单独派单", 409);
  }

  const curRound = Number(stepState.round || 0);
  if (curRound >= MAX_STEP_ROUNDS) {
    return deny(
      "max_rounds_exceeded",
      `当前步骤已达到修改轮次上限（${MAX_STEP_ROUNDS} 轮），仍可确认通过或终止协作`,
      409
    );
  }

  if (agent.kind === "controller") {
    return deny("revise_agent_unavailable", "控制端不可接收修改任务", 409);
  }
  if (!agent.enabled) {
    return deny("revise_agent_unavailable", `原执行助手已暂停: ${agent.name || targetAgentId}`, 409);
  }
  if (String(agent.metadata?.command_error || "").trim()) {
    return deny("revise_agent_unavailable", `原执行助手启动配置异常: ${agent.name || targetAgentId}`, 409);
  }
  if (agent.device_id && store && typeof store.getDevice === "function") {
    const dev = store.getDevice(agent.device_id);
    if (dev && !dev.enabled) {
      return deny("revise_agent_unavailable", `原执行助手所属电脑已停用: ${dev.name || agent.device_id}`, 409);
    }
  }

  return { can_revise: true, code: "", reason: "", statusCode: 200 };
}

// 仅用于机主可操作的待确认步骤读面；绝不向非机主或非 waiting_confirm 步骤附加 review_ref / can_revise。
export function decorateWorkflowRunForOwnerReview(run, store = null) {
  if (!run || typeof run !== "object") return run;
  const rawStates = Array.isArray(run.step_states) ? run.step_states : [];
  if (!rawStates.length || !ACTIVE_WORKFLOW_STATUSES.has(run.status)) return run;

  let changed = false;
  const nextStates = rawStates.map((ss, idx) => {
    if (!ss || ss.status !== "waiting_confirm") return ss;
    changed = true;
    const reviewRef = getStepReviewRef(run, idx, { store });
    if (!reviewRef) {
      return {
        ...ss,
        can_revise: false,
        revise_block_code: "delivery_incomplete",
        revise_block_reason: "当前交付状态不完整或关联任务缺失，请刷新或终止后重试",
      };
    }
    const elig = evaluateStepReviseEligibility(run, idx, { store });
    return {
      ...ss,
      review_ref: reviewRef,
      can_revise: Boolean(elig.can_revise),
      ...(elig.can_revise
        ? {}
        : {
            revise_block_code: elig.code,
            revise_block_reason: elig.reason,
          }),
    };
  });

  if (!changed) return run;
  return { ...run, step_states: nextStates };
}
