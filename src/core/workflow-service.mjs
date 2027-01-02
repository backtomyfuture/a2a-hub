// 横纵统一协作编排引擎（WorkflowService）。
// 用一个极简「步骤清单（Steps）」模型统一：
// 1. 横向并行 + 自动汇总（某一步选多个 Agent，下一步自动汇总）
// 2. 纵向多步接力（上一步完整结果与附件自动打包交给下一步）
// 3. 人工拍板确认与当前步修改（confirm_after 卡点，绑定交付版本 review_ref）
// 4. 事后临时交棒（任意已完成任务一键交给下一位或多位继续）
// 所有底层执行依然是 100% 标准 A2A 八态任务，流转本身 0 Token 消耗。

import { randomId } from "../store/db.mjs";
import { extractHubFileId } from "../store/files.mjs";
import { actorCanReadTask, actorCanSeeTask, isSelfIdentifiedSender } from "./access.mjs";
import { controlKeysIn } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { trustedTaskTitle } from "./event-hooks.mjs";
import {
  ACTIVE_WORKFLOW_STATUSES,
  assertBudgetWithinLimit,
  cascadeCancelTasks,
  findHubScheduleById,
  syncScheduleRunHead,
  TERMINAL_STATES,
  validateTargetsBatch,
} from "./run-runtime.mjs";
import {
  attachmentDisplayName,
  buildHandoffPackage,
  cleanupCreatedHandoffFiles,
  collectValidTaskAttachments,
  commitPreparedHandoff,
  discardPreparedHandoffs,
  HANDOFF_INLINE_LIMIT,
  isHandoffFilename,
  mergeUniqueAttachments,
  prepareHandoffPackage,
} from "./handoff.mjs";
import {
  collectTaskDeliverables,
  evaluateReceiptQuality,
  projectTaskReadableText,
  reviewReceiptData,
  formatDeliverablesLine,
  resolveEffectiveFlowAction,
} from "./task-present.mjs";
import { evaluateGateRule } from "./gate-rules.mjs";
import {
  evaluateScheduleNotification,
  extractNotifyBarkGroup,
  resolveScheduleNotifyMode,
  sanitizeAlertDetail,
} from "./notification-rules.mjs";
import { normalizeWorkflowSteps } from "./workflow-steps.mjs";
import {
  assertNoForbiddenReviewFields,
  assertNoLegacyWorkflowStartFields,
  collectTransitiveDownstreamIndices,
  evaluateStepReviseEligibility,
  getEffectiveStepDeps,
  getStepReviewRef,
  isDagWorkflowRun,
  matchesReviewRef,
  MAX_STEP_ROUNDS,
  normalizeReviewRef,
  normalizeStrictStepIndex,
  resolveWorkflowFinalStepIndices,
} from "./workflow-review.mjs";
import {
  formatReceiptTransferLines,
  formatTransferTruncatedNotice,
  normalizeReceiptSchema,
  normalizeReceiptTransfer,
} from "./receipt-schema.mjs";
import {
  hasAnyScriptInputFromBinding,
  isScriptWorker,
  resolveScriptInputsAtRuntime,
  validateWorkflowStepScriptInputRefs,
} from "./script-worker.mjs";
import {
  computeIdempotencyHash,
  readIdempotencyWithHash,
  saveIdempotencyWithHash,
} from "./task-service.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateGitBaseRef, validateWorkspaceIsolation, validateWorkspaceName } from "./workspace.mjs";

export { ACTIVE_WORKFLOW_STATUSES, resolveEffectiveFlowAction };

function mergeConfirmNotes(existingNote, newNote) {
  const prev = String(existingNote || "").trim();
  const next = String(newNote || "").trim();
  if (!prev) return next;
  if (!next || next === prev) return prev;
  return `跳过说明：${prev}\n确认备注：${next}`;
}

export class WorkflowService {
  constructor(store, taskService, { fileStore = null } = {}) {
    this.store = store;
    this.taskService = taskService;
    this.fileStore = fileStore;
  }

  _stepActorFromRun(run) {
    const from = String(run?.from_node || "owner").trim();
    if (!from || from === "owner") return { kind: "owner", id: "owner" };
    // 中台定时/事件触发的协作流仅在内部续派/重试时具有系统级调度身份，严禁用于任何 HTTP/MCP 入口鉴权
    if (from === "hub:cron" || from === "hub:event") return { kind: "owner", id: from };
    // 按 Store 中登记的真实角色还原发起身份，避免非 Leader 发起方被误抬权限
    const ag = this.store.getAgent(from);
    if (ag) return { kind: "agent", id: from, role: ag.role || "worker" };
    const controller = typeof this.store.getController === "function" ? this.store.getController(from) : null;
    if (controller) return { kind: "controller", id: from, role: "controller" };
    return { kind: "agent", id: from, role: "worker" };
  }

  _isFailedStepTask(t) {
    return (
      Boolean(t) &&
      (["failed", "rejected", "canceled"].includes(t.state) ||
        (t.state === "completed" && evaluateReceiptQuality(t) === "empty"))
    );
  }

  _syncScheduleActivity(run, status, now = Date.now(), { taskId = null } = {}) {
    if (!run?.schedule_id) return false;
    return syncScheduleRunHead(this.store, {
      scheduleId: run.schedule_id,
      runId: run.id,
      createdAt: run.created_at || 0,
      contextId: run.context_id,
      taskId,
      status,
      now,
    });
  }

  _hasActiveWorkflowInContext(contextId, { excludeRunId = null } = {}) {
    const cid = String(contextId || "").trim();
    if (!cid) return null;
    return (
      this.store
        .listWorkflowRunsByContext(cid)
        .find((r) => ACTIVE_WORKFLOW_STATUSES.has(r.status) && (!excludeRunId || r.id !== excludeRunId)) || null
    );
  }

  _validateTargets(
    agentIds,
    { model = "", thinkingLevel = "", workspace = "", stepLabel = "", overrideSource = "step", actor = null, fromNode = "owner" } = {}
  ) {
    const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
    return validateTargetsBatch(this.store, agentIds, {
      model,
      thinkingLevel,
      workspace,
      stepLabel,
      overrideSource,
      actor,
      fromNode,
      emptyErrorCode: "missing_step_agents",
      emptyErrorMessage: `${stepPrefix}每个步骤至少需要指定 1 位执行 Agent`,
      controllerErrorMessage: `${stepPrefix}控制端不可作为执行 Agent`,
    });
  }

  _agentDisplayName(agentId) {
    const ag = this.store.getAgent(agentId);
    if (!ag) return String(agentId);
    return ag.device_id ? `${ag.name}` : ag.name || String(agentId);
  }

  // 安全收集可向下一步交接的附件：严格阻断 Worker 回执夹带异上下文文件或未授权外部 URI。
  _collectValidTaskAttachments(tasks = [], { contextId = "", allowedInitFileIds = new Set() } = {}) {
    return collectValidTaskAttachments(this.store, tasks, {
      contextId,
      allowedInitFileIds,
      includeInputNonHub: true,
    });
  }

  _cleanSingleLine(value, maxLen = 400) {
    const raw = String(value ?? "")
      .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!raw) return "";
    if (raw.length <= maxLen) return raw;
    return `${raw.slice(0, maxLen)}…`;
  }

  _formatTaskHandoffBody(
    t,
    { maxPerTask = 16000, preferTransfer = true, fallbackError = false, includeReceiptData = false } = {}
  ) {
    if (!t) return "";
    const rawText = String(t.receipt?.text || "").trim();
    const rawSummary = String(t.receipt?.summary || "").trim();
    // 结构化原稿不可按字符节选，长内容由既有交接附件机制承载。
    const data = includeReceiptData && (!rawText || t.params?.receipt_schema) && t.state === "completed" ? reviewReceiptData(t) : undefined;
    const dataBlock = data === undefined ? "" : `结构化回执数据（receipt.data）：\n${JSON.stringify(data, null, 2)}`;
    const transfer =
      preferTransfer && t.state === "completed"
        ? normalizeReceiptTransfer(t.receipt?.transfer, { strict: false })
        : null;
    if (transfer) {
      const transferLines = formatReceiptTransferLines(transfer, {
        agentId: t.to_agent_id,
        taskId: t.id,
      });
      const delivLine = formatDeliverablesLine(t);
      const fullTextLen = rawText.length;
      const parts = [];
      if (rawSummary) parts.push(`摘要：${rawSummary}`);
      parts.push(...transferLines);
      if (dataBlock) parts.push(dataBlock);
      if (delivLine) parts.push(delivLine);
      if (fullTextLen > 0) {
        parts.push(
          `> 完整原文已存档（task_id: \`${t.id}\`，共 ${fullTextLen} 字），需要逐字细节时可按 task_id 回查。`
        );
      }
      return parts.join("\n");
    }
    const raw = rawText || rawSummary || (fallbackError ? String(t.error_message || "").trim() : "");
    const text = raw.length > maxPerTask ? `${raw.slice(0, maxPerTask)}\n...(内容较长已节选)` : raw;
    // 交付物（PR/文档链接）随正文交接，与 Coordinator 口径一致；仅交交付物的回执也不会丢失
    return [text, dataBlock, formatDeliverablesLine(t)].filter(Boolean).join("\n");
  }

  _formatTasksOutput(tasks, { maxPerTask = 16000, preferTransfer = true, includeReceiptData = false } = {}) {
    const validTasks = tasks.filter((t) => t && t.state === "completed" && evaluateReceiptQuality(t) !== "empty");
    const parts = [];
    for (const t of validTasks) {
      const body = this._formatTaskHandoffBody(t, { maxPerTask, preferTransfer, includeReceiptData });
      const label = this._agentDisplayName(t.to_agent_id);
      if (validTasks.length <= 1) {
        if (body) parts.push(body);
      } else {
        parts.push(`### 来自「${label}」(${t.to_agent_id}) 的结果\n${body || "(无正文)"}`);
      }
    }
    return parts.join("\n\n");
  }

  // 独立于步骤交接的终态人话格式化：仅在裸 JSON 回声且存在可读 notify/summary 时替换正文，不改落库回执或下游交接。
  _formatFinalTaskOutput(t, { maxPerTask = 16000 } = {}) {
    if (!t) return "";
    const rawText = String(t.receipt?.text || "").trim();
    const rawSummary = String(t.receipt?.summary || "").trim();
    const transfer =
      t.state === "completed"
        ? normalizeReceiptTransfer(t.receipt?.transfer, { strict: false })
        : null;
    if (transfer) {
      const transferLines = formatReceiptTransferLines(transfer, {
        agentId: t.to_agent_id,
        taskId: t.id,
      });
      const delivLine = formatDeliverablesLine(t);
      const fullTextLen = rawText.length;
      const parts = [];
      if (rawSummary) parts.push(`摘要：${rawSummary}`);
      parts.push(...transferLines);
      if (delivLine) parts.push(delivLine);
      if (fullTextLen > 0) {
        parts.push(
          `> 完整原文已存档（task_id: \`${t.id}\`，共 ${fullTextLen} 字），需要逐字细节时可按 task_id 回查。`
        );
      }
      return parts.join("\n");
    }
    const reading = projectTaskReadableText(t);
    // 裸 JSON 回声或无 receipt.text 时，优先提取可读的 notify / summary 作为终态正文。
    const useReadable =
      (reading.isJsonEcho || !rawText) &&
      (reading.source === "notify" || reading.source === "summary") &&
      Boolean(reading.text);
    const raw = useReadable ? reading.text : (rawText || rawSummary);
    const text = raw.length > maxPerTask ? `${raw.slice(0, maxPerTask)}\n...(内容较长已节选)` : raw;
    // 保留精确自动交付物行，确保 notification-rules.mjs always 模式去重与长度预算 100% 兼容。
    return [text, formatDeliverablesLine(t)].filter(Boolean).join("\n");
  }

  _formatFinalTasksOutput(tasks, { maxPerTask = 16000 } = {}) {
    const validTasks = tasks.filter((t) => t && t.state === "completed" && evaluateReceiptQuality(t) !== "empty");
    const parts = [];
    for (const t of validTasks) {
      const body = this._formatFinalTaskOutput(t, { maxPerTask });
      const label = this._agentDisplayName(t.to_agent_id);
      if (validTasks.length <= 1) {
        if (body) parts.push(body);
      } else {
        parts.push(`### 来自「${label}」(${t.to_agent_id}) 的结果\n${body || "(无正文)"}`);
      }
    }
    return parts.join("\n\n");
  }

  _stmt(sql) {
    return typeof this.store.stmt === "function" ? this.store.stmt(sql) : this.store.db.prepare(sql);
  }

  _buildHandoffPackage({ handoffText, filename, contextId, sourceTaskId = null, trustedIds = null }) {
    void contextId;
    return buildHandoffPackage(this.fileStore, {
      handoffText,
      filename,
      sourceTaskId,
      trustedIds,
    });
  }

  // 在进入 SQLite 事务写锁之前预先准备大交接附件的磁盘写入与 SHA-256，避免写锁期间执行同步 fs.writeFileSync。
  _preStageStepHandoffs(run, stepIndices = [], { reviewTasks = [] } = {}) {
    const byStep = new Map();
    const list = [];
    if (!this.fileStore || !run || this.store._txDepth > 0) {
      return { byStep, list };
    }
    const indices = [...new Set((Array.isArray(stepIndices) ? stepIndices : []).filter((x) => Number.isInteger(x) && x >= 0))];
    if (!indices.length) return { byStep, list };

    for (const stepIdx of indices) {
      const stepMap = new Map();
      const upstreamIndices = this._collectUpstreamIndices(run, stepIdx);
      for (const upIdx of upstreamIndices) {
        const upState = run.step_states?.[upIdx];
        if (!upState || !Array.isArray(upState.task_ids) || !upState.task_ids.length) continue;
        const prevTasks = upState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
        const prevOutput = this._formatTasksOutput(prevTasks, { maxPerTask: 20000 });
        if (prevOutput && prevOutput.length > HANDOFF_INLINE_LIMIT) {
          const pkg = prepareHandoffPackage(this.fileStore, {
            handoffText: prevOutput,
            filename: `step_${upIdx + 1}_handoff.md`,
            sourceTaskId: prevTasks[0]?.id || null,
          });
          if (pkg.prepared) list.push(pkg.prepared);
          stepMap.set(`up:${upIdx}`, { handoffText: prevOutput, pkg });
        }
      }
      if (Array.isArray(reviewTasks) && reviewTasks.length) {
        // 与事务内 _buildStepInput 保持完全相同的格式化参数，确保锁外预暂存的长 JSON 原稿可被直接复用。
        const reviewOutput = this._formatTasksOutput(reviewTasks, { maxPerTask: 12000, includeReceiptData: true });
        if (reviewOutput && reviewOutput.length > HANDOFF_INLINE_LIMIT) {
          const pkg = prepareHandoffPackage(this.fileStore, {
            handoffText: reviewOutput,
            filename: `review_feedback_${Date.now().toString(36)}.md`,
            sourceTaskId: reviewTasks[0]?.id || null,
          });
          if (pkg.prepared) list.push(pkg.prepared);
          stepMap.set("review", { handoffText: reviewOutput, pkg });
        }
      }
      if (stepMap.size > 0) byStep.set(stepIdx, stepMap);
    }
    return { byStep, list };
  }

  _collectReadyIndicesAfterComplete(run, completedStepIdx = null) {
    if (!run || !Array.isArray(run.steps)) return [];
    const steps = run.steps;
    const stepStates = [...(run.step_states || [])];
    const statusByKey = new Map();
    for (let i = 0; i < steps.length; i++) {
      statusByKey.set(steps[i]?.key, i === completedStepIdx ? "completed" : stepStates[i]?.status);
    }
    const ready = [];
    for (let i = 0; i < steps.length; i++) {
      if (i === completedStepIdx) continue;
      if (stepStates[i]?.status !== "pending") continue;
      const deps = this._getEffectiveStepDeps(run, i);
      if (deps.every((k) => statusByKey.get(k) === "completed")) ready.push(i);
    }
    return ready;
  }

  _isDagRun(run) {
    return isDagWorkflowRun(run);
  }

  // 线性流程统一视为链式 DAG 特例（step[i] 隐式依赖 step[i-1]），不改写持久化 steps JSON。
  _getEffectiveStepDeps(run, stepIndex) {
    return getEffectiveStepDeps(run, stepIndex);
  }

  _validateDagSteps(activeSteps) {
    const stepIndexByKey = new Map();
    for (let i = 0; i < activeSteps.length; i++) {
      stepIndexByKey.set(activeSteps[i].key, i);
    }
    const inDegree = new Array(activeSteps.length).fill(0);
    const dependents = Array.from({ length: activeSteps.length }, () => []);
    for (let i = 0; i < activeSteps.length; i++) {
      const st = activeSteps[i];
      const deps = Array.isArray(st.depends_on) ? st.depends_on : [];
      for (const depKey of deps) {
        if (!stepIndexByKey.has(depKey)) {
          throw makeHttpError(
            `步骤「${st.name}」依赖了不存在或已跳过的步骤: ${depKey}`,
            400,
            "invalid_workflow_dag"
          );
        }
        if (depKey === st.key) {
          throw makeHttpError(`步骤「${st.name}」不能依赖自身 (${depKey})`, 400, "invalid_workflow_dag");
        }
        const depIdx = stepIndexByKey.get(depKey);
        dependents[depIdx].push(i);
        inDegree[i] += 1;
      }
    }
    const queue = [];
    for (let i = 0; i < activeSteps.length; i++) {
      if (inDegree[i] === 0) queue.push(i);
    }
    let visited = 0;
    while (queue.length > 0) {
      const u = queue.shift();
      visited += 1;
      for (const v of dependents[u]) {
        inDegree[v] -= 1;
        if (inDegree[v] === 0) queue.push(v);
      }
    }
    if (visited !== activeSteps.length) {
      throw makeHttpError("协作步骤依赖关系存在环路，无法构成有效有向无环图 (DAG)", 400, "invalid_workflow_dag");
    }
  }

  _hasDependents(run, stepIndex) {
    const steps = Array.isArray(run?.steps) ? run.steps : [];
    const stepKey = steps[stepIndex]?.key;
    if (!stepKey) return false;
    for (let i = 0; i < steps.length; i++) {
      if (i === stepIndex) continue;
      if (this._getEffectiveStepDeps(run, i).includes(stepKey)) return true;
    }
    return false;
  }

  _collectUpstreamIndices(run, stepIndex) {
    const deps = this._getEffectiveStepDeps(run, stepIndex);
    if (!deps.length) return [];
    const depSet = new Set(deps);
    const indices = [];
    const steps = run?.steps || [];
    for (let i = 0; i < steps.length; i++) {
      if (depSet.has(steps[i]?.key)) indices.push(i);
    }
    return indices;
  }

  _collectTransitiveUpstreamIndices(run, stepIndex) {
    const steps = Array.isArray(run?.steps) ? run.steps : [];
    const indexByKey = new Map();
    for (let i = 0; i < steps.length; i++) {
      if (steps[i]?.key) indexByKey.set(steps[i].key, i);
    }
    const visited = new Set();
    const queue = [...this._getEffectiveStepDeps(run, stepIndex)];
    while (queue.length > 0) {
      const depKey = queue.shift();
      const idx = indexByKey.get(depKey);
      if (idx === undefined || visited.has(idx)) continue;
      visited.add(idx);
      for (const pk of this._getEffectiveStepDeps(run, idx)) {
        queue.push(pk);
      }
    }
    return [...visited].sort((a, b) => a - b);
  }

  _findStepHandoffRefs(run, stepIndex, upTasks = [], { allowedInitFileIds = new Set() } = {}) {
    const refs = [];
    const seen = new Set();
    const expectedHandoffName = `step_${stepIndex + 1}_handoff.md`;
    const addValidatedAtt = (att, { requireHubOwner = false } = {}) => {
      if (!att) return;
      const fid = extractHubFileId(att);
      if (!fid || seen.has(fid)) return;
      const meta = this.store.getFileMeta(fid);
      if (!meta) return;
      if (requireHubOwner && meta.owner_node !== "hub") return;
      const name = String(att.name || meta.name || "").trim();
      if (!isHandoffFilename(name) && !/\.md$/i.test(name)) return;
      seen.add(fid);
      refs.push({ name: name || meta.name, uri: meta.uri || att.uri });
    };

    // 复用统一跨上下文附件过滤，严禁把其他 context_id 的回执附件名或 URI 泄露进下游 L1 prompt
    if (upTasks.length > 0) {
      const validUp = this._collectValidTaskAttachments(upTasks, {
        contextId: run.context_id,
        allowedInitFileIds,
      });
      for (const att of validUp.valid) {
        addValidatedAtt(att, { requireHubOwner: false });
      }
    }

    const stepTasks = [];
    for (const st of run.step_states || []) {
      for (const tid of st?.task_ids || []) {
        const dt = this.store.getTask(tid);
        if (dt) stepTasks.push(dt);
      }
    }
    if (stepTasks.length > 0) {
      const validStepAtts = this._collectValidTaskAttachments(stepTasks, {
        contextId: run.context_id,
        allowedInitFileIds,
      });
      for (const att of validStepAtts.valid) {
        if (String(att?.name || "").trim() === expectedHandoffName) {
          // 仅认中台落盘（owner_node="hub"）的自动交接文件，避免用户同名上传文件冒充步骤交接文件
          addValidatedAtt(att, { requireHubOwner: true });
        }
      }
    }
    return refs;
  }

  _buildL1AncestorSection(run, stepIndex, { isDag, step, confirmNote = "", allowedInitFileIds = new Set() } = {}) {
    const MAX_L1_SECTION_CHARS = 6000;
    const steps = Array.isArray(run?.steps) ? run.steps : [];
    const stepStates = Array.isArray(run?.step_states) ? run.step_states : [];
    const allUpstreamIndices = this._collectTransitiveUpstreamIndices(run, stepIndex);
    if (!allUpstreamIndices.length) return "";

    const directUpstreamSet = new Set(this._collectUpstreamIndices(run, stepIndex));
    const currentConfirmNote = String(confirmNote || "").trim();
    const blocks = [];
    let usedChars = 0;

    for (const upIdx of allUpstreamIndices) {
      const upState = stepStates[upIdx];
      const upStep = steps[upIdx];
      if (!upState || upState.status !== "completed") continue;

      const isDirect = directUpstreamSet.has(upIdx);
      const stepLabel = upState.name || upStep?.name || `第 ${upIdx + 1} 步`;
      const confirmTag = upStep?.confirm_after ? "（已人工确认）" : "（已完成）";
      const noteText = String(upState.confirm_note || "").trim();
      const includeNote = Boolean(noteText) && !(isDirect && noteText === currentConfirmNote);

      if (isDirect) {
        if (!includeNote) continue;
        const block = [
          `- 第 ${upIdx + 1} 步「${stepLabel}」${confirmTag}`,
          `  - 机主确认批注：${this._cleanSingleLine(noteText, 600)}`,
        ].join("\n");
        blocks.push(block);
        usedChars += block.length + 1;
        continue;
      }

      const upTasks = (Array.isArray(upState.task_ids) ? upState.task_ids : [])
        .map((id) => this.store.getTask(id))
        .filter((t) => t && t.state === "completed" && evaluateReceiptQuality(t) !== "empty");

      const lines = [`- 第 ${upIdx + 1} 步「${stepLabel}」${confirmTag}`];
      if (includeNote) {
        lines.push(`  - 机主确认批注：${this._cleanSingleLine(noteText, 600)}`);
      }
      const handoffRefs = this._findStepHandoffRefs(run, upIdx, upTasks, { allowedInitFileIds });

      for (const t of upTasks) {
        const agLabel = this._agentDisplayName(t.to_agent_id);
        const taskHeader =
          upTasks.length > 1
            ? `  - 节点「${agLabel}」(${t.to_agent_id}) [task_id: ${t.id}]`
            : `  - 关联任务 [task_id: ${t.id}]`;

        // L1 总预算防膨胀：超出预算时优先保留机主 confirm_note 与 task_id 回查锚点，避免长 DAG 撑爆下游 prompt
        const currentBlockLen = lines.reduce((sum, l) => sum + l.length + 1, 0);
        if (usedChars + currentBlockLen >= MAX_L1_SECTION_CHARS) {
          lines.push(`${taskHeader}（已达 L1 预算上限，按 task_id 回查原文）`);
          continue;
        }

        const taskLines = [taskHeader];
        const transfer = normalizeReceiptTransfer(t.receipt?.transfer, { strict: false });
        const rawSummary = String(t.receipt?.summary || "").trim();
        const rawText = String(t.receipt?.text || "").trim();
        if (transfer) {
          if (rawSummary) {
            taskLines.push(`    - 摘要：${this._cleanSingleLine(rawSummary, 400)}`);
          }
          for (const [key, label] of [
            ["decisions", "决策"],
            ["conclusions", "结论"],
            ["files", "改动文件"],
          ]) {
            const items = transfer[key];
            if (Array.isArray(items) && items.length) {
              taskLines.push(`    - ${label}：${items.map((x) => this._cleanSingleLine(x, 200)).join("；")}`);
            }
          }
          const truncNotice = formatTransferTruncatedNotice(transfer.truncated);
          if (truncNotice) {
            taskLines.push(`    - ${truncNotice}`);
          }
        } else {
          const snippet = this._cleanSingleLine(rawSummary || rawText, 400);
          if (snippet) {
            taskLines.push(`    - 核心摘要：${snippet}`);
          }
        }
        const delivs = collectTaskDeliverables(t);
        if (delivs.length) {
          const delivText = delivs
            .map(
              (d) =>
                `${this._cleanSingleLine(d.title || d.type, 80).replace(/`/g, "")}(${this._cleanSingleLine(d.url, 300).replace(/`/g, "")})`
            )
            .join("、");
          taskLines.push(`    - 关联交付：${delivText}`);
        }
        const candidateLen = taskLines.reduce((sum, l) => sum + l.length + 1, 0);
        if (usedChars + currentBlockLen + candidateLen > MAX_L1_SECTION_CHARS && blocks.length > 0) {
          lines.push(`${taskHeader}（已达 L1 预算上限，按 task_id 回查原文）`);
        } else {
          lines.push(...taskLines);
        }
      }
      if (handoffRefs.length) {
        lines.push(`  - 交接附件：${handoffRefs.map((r) => `${r.name} (${r.uri})`).join("、")}`);
      }
      if (lines.length > 1) {
        const block = lines.join("\n");
        blocks.push(block);
        usedChars += block.length + 1;
      }
    }

    if (!blocks.length) return "";
    return `【前置已确认决策与关键背景（L1）】\n${blocks.join("\n")}`;
  }

  _collectTransitiveDownstreamIndices(run, rootStepIndex) {
    return collectTransitiveDownstreamIndices(run, rootStepIndex);
  }

  _validateStepOrBranchesTargets(step, stepLabel = "", { actor = null, fromNode = "owner" } = {}) {
    if (Array.isArray(step?.branches) && step.branches.length > 0) {
      const branchAgents = [];
      for (const br of step.branches) {
        const brLabel = br.name || br.key || br.agent;
        this._validateTargets([br.agent], {
          model: String(br.model || "").trim(),
          thinkingLevel: br.thinking_level || "",
          workspace: br.workspace || "",
          stepLabel: `${stepLabel} · ${brLabel}`,
          actor,
          fromNode,
        });
        if (!branchAgents.includes(br.agent)) branchAgents.push(br.agent);
      }
      return branchAgents;
    }
    return this._validateTargets(step.agents, {
      model: String(step.model || "").trim(),
      thinkingLevel: step.thinking_level || "",
      workspace: step.workspace || "",
      stepLabel,
      actor,
      fromNode,
    });
  }

  _buildStepInput(
    run,
    stepIndex,
    {
      confirmNote = "",
      feedback = "",
      feedbackHeading = "机主修改意见",
      reviewTasks = [],
      reviewHeading = "本轮待修改原稿",
      preStaged = null,
    } = {}
  ) {
    const steps = run.steps || [];
    const step = steps[stepIndex];
    const totalSteps = steps.length;
    const isDag = this._isDagRun(run);
    const sections = [];

    const goal = String(run.goal_text || "").trim();
    const instr = String(step?.instruction || "").trim();
    const isCleanSingleStep =
      !isDag &&
      totalSteps === 1 &&
      (!instr || instr === goal) &&
      !confirmNote &&
      !feedback &&
      (!Array.isArray(reviewTasks) || reviewTasks.length === 0);

    if (isCleanSingleStep) {
      if (goal) sections.push(goal);
    } else {
      if (goal) {
        sections.push(`【协作总目标】\n${goal}`);
      }
      if (instr && instr !== goal) {
        sections.push(`【当前任务：第 ${stepIndex + 1}/${totalSteps} 步 · ${step.name}】\n${instr}`);
      } else {
        sections.push(`【当前任务：第 ${stepIndex + 1}/${totalSteps} 步 · ${step.name}】`);
      }
    }

    if (confirmNote) {
      sections.push(`【机主确认补充说明】\n${confirmNote}`);
    }
    if (feedback) {
      sections.push(`【${feedbackHeading}】\n${feedback}`);
    }

    const allowedInitFileIds = new Set();
    const baseAttachments = [];
    const expiredNames = [];
    for (const att of Array.isArray(run.attachments) ? run.attachments : []) {
      if (!att) continue;
      const fid = extractHubFileId(att);
      if (!fid) {
        baseAttachments.push(att);
        continue;
      }
      const meta = this.store.getFileMeta(fid);
      if (!meta) {
        expiredNames.push(attachmentDisplayName(att, fid));
        continue;
      }
      allowedInitFileIds.add(meta.id);
      baseAttachments.push(att);
    }

    const l1Section = isCleanSingleStep
      ? ""
      : this._buildL1AncestorSection(run, stepIndex, { isDag, step, confirmNote, allowedInitFileIds });
    if (l1Section) {
      sections.push(l1Section);
    }

    const extraAttachments = [];
    const trustedFileIds = new Set(allowedInitFileIds);
    const createdFileIds = [];

    const appendUpstreamFromState = (upState, filenameNum, labelPrefix) => {
      if (!upState) return;
      if (Array.isArray(upState.skipped_failed) && upState.skipped_failed.length) {
        const skippedDesc = upState.skipped_failed
          .map((x) => `${x.name || this._agentDisplayName(x.agent_id)} (${x.agent_id})`)
          .join("、");
        sections.push(
          `【注意：${labelPrefix}（${upState.name}）有节点失败并已跳过】\n以下节点未能完成产出，未包含在下文交接材料中，请在当前步骤中予以核对或说明：${skippedDesc}`
        );
      }

      if (Array.isArray(upState.task_ids) && upState.task_ids.length) {
        const prevTasks = upState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
        const prevOutput = this._formatTasksOutput(prevTasks, { maxPerTask: 20000 });
        const attRes = this._collectValidTaskAttachments(prevTasks, {
          contextId: run.context_id,
          allowedInitFileIds,
        });
        if (attRes.missingHandoffNames.length) {
          throw makeHttpError(
            `${labelPrefix}交接附件已丢失或过期（${attRes.missingHandoffNames.join("、")}），请重试或重新生成`,
            409,
            "handoff_file_missing"
          );
        }
        expiredNames.push(...attRes.expiredAttachmentNames);
        for (const id of attRes.trustedIds) trustedFileIds.add(id);
        extraAttachments.push(...attRes.valid);

        if (prevOutput) {
          const pre = preStaged?.get(`up:${filenameNum - 1}`);
          let pkg;
          if (pre && pre.handoffText === prevOutput && pre.pkg) {
            const committedAtt = pre.pkg.prepared
              ? commitPreparedHandoff(this.fileStore, pre.pkg.prepared, {
                  trustedIds: trustedFileIds,
                  createdFileIds,
                })
              : pre.pkg.extraAttachment;
            pkg = {
              inlineText: pre.pkg.inlineText,
              extraAttachment: committedAtt,
            };
          } else {
            pkg = this._buildHandoffPackage({
              handoffText: prevOutput,
              filename: `step_${filenameNum}_handoff.md`,
              contextId: run.context_id,
              sourceTaskId: prevTasks[0]?.id || null,
              trustedIds: trustedFileIds,
            });
            if (pkg.createdFileId) createdFileIds.push(pkg.createdFileId);
          }
          if (pkg.extraAttachment) extraAttachments.push(pkg.extraAttachment);
          sections.push(`【${labelPrefix}（${upState.name}）完整产出】\n${pkg.inlineText}`);
        }
      }
    };

    const upstreamIndices = this._collectUpstreamIndices(run, stepIndex);
    for (const upIdx of upstreamIndices) {
      appendUpstreamFromState(run.step_states?.[upIdx], upIdx + 1, isDag ? "上游步骤" : "上一步");
    }

    if (Array.isArray(reviewTasks) && reviewTasks.length) {
      const reviewOutput = this._formatTasksOutput(reviewTasks, { maxPerTask: 12000, includeReceiptData: true });
      const revAttRes = this._collectValidTaskAttachments(reviewTasks, {
        contextId: run.context_id,
        allowedInitFileIds,
      });
      if (revAttRes.missingHandoffNames.length) {
        throw makeHttpError(
          `审查环节交接附件已丢失（${revAttRes.missingHandoffNames.join("、")}）`,
          409,
          "handoff_file_missing"
        );
      }
      expiredNames.push(...revAttRes.expiredAttachmentNames);
      for (const id of revAttRes.trustedIds) trustedFileIds.add(id);
      extraAttachments.push(...revAttRes.valid);
      if (reviewOutput) {
        const preRev = preStaged?.get("review");
        let pkg;
        if (preRev && preRev.handoffText === reviewOutput && preRev.pkg) {
          const committedAtt = preRev.pkg.prepared
            ? commitPreparedHandoff(this.fileStore, preRev.pkg.prepared, {
                trustedIds: trustedFileIds,
                createdFileIds,
              })
            : preRev.pkg.extraAttachment;
          pkg = {
            inlineText: preRev.pkg.inlineText,
            extraAttachment: committedAtt,
          };
        } else {
          pkg = this._buildHandoffPackage({
            handoffText: reviewOutput,
            filename: `review_feedback_${Date.now().toString(36)}.md`,
            contextId: run.context_id,
            sourceTaskId: reviewTasks[0]?.id || null,
            trustedIds: trustedFileIds,
          });
          if (pkg.createdFileId) createdFileIds.push(pkg.createdFileId);
        }
        if (pkg.extraAttachment) extraAttachments.push(pkg.extraAttachment);
        sections.push(`【${reviewHeading}】\n${pkg.inlineText}`);
      }
    }

    if (expiredNames.length) {
      sections.push(`> 注意：以下历史附件已过期无法附带：${[...new Set(expiredNames)].join("、")}`);
    }

    const hasDownstream = this._hasDependents(run, stepIndex);
    if (step?.gate_rule && hasDownstream) {
      const gr = step.gate_rule;
      const targetDesc =
        gr.source === "text"
          ? "回执正文 `text`"
          : `回执结构化数据 \`receipt.data${gr.field ? `.${gr.field}` : ""}\``;
      const expectedPart = gr.value !== undefined ? ` \`${JSON.stringify(gr.value)}\`` : "";
      sections.push(
        [
          "【确定性门控条件】",
          `- 中台将自动依据 ${targetDesc}（判定: \`${gr.op}\`${expectedPart}）决定是否触发后续步骤，请如实填报对应字段。`,
          ...(step.gate === true
            ? ["- 如需显式提前结束，仍可提交 `flow_action=\"stop\"`（或 `[A2A_FLOW: STOP]`）；满足门控时将自动放行，无需手写 `[A2A_FLOW: CONTINUE]`。"]
            : []),
        ].join("\n")
      );
    } else if (step?.gate === true && hasDownstream) {
      sections.push(
        [
          "【检查关卡 · 必须明确给出流向判定】",
          "- 需要继续后续步骤：回执 `flow_action=\"continue\"`（纯文本 CLI 在回复最后单独一行写 `[A2A_FLOW: CONTINUE]`）",
          "- 无需继续、直接结束本轮：回执 `flow_action=\"stop\"`（纯文本 CLI 在回复最后单独一行写 `[A2A_FLOW: STOP]`），并在 `summary` 写明原因",
          "- 未明确表态时，中台将默认拦截后续步骤并告警。",
        ].join("\n")
      );
    }

    const mergedAttachments = mergeUniqueAttachments(this.store, [baseAttachments, extraAttachments], {
      checkMetaExists: true,
    });

    return {
      inputText: sections.join("\n\n"),
      attachments: mergedAttachments,
      trustedFileIds,
      createdFileIds,
    };
  }

  _dispatchStep(
    run,
    stepIndex,
    {
      confirmNote = "",
      feedback = "",
      feedbackHeading = "机主修改意见",
      reviewTasks = [],
      reviewHeading = "本轮待修改原稿",
      touchScheduleRunAt = undefined,
      preStaged = null,
    } = {}
  ) {
    const createdHandoffIds = [];

    try {
      return this.store.transaction(() => {
        const freshRun = this.store.getWorkflowRun(run.id) || run;
        const step = freshRun.steps?.[stepIndex];
        if (!step) throw makeHttpError(`步骤索引越界: ${stepIndex}`, 400, "invalid_step_index");

        const actor = this._stepActorFromRun(freshRun);
        const targets = this._validateStepOrBranchesTargets(step, `第 ${stepIndex + 1} 步（${step.name}）`, {
          actor,
          fromNode: freshRun.from_node || "owner",
        });
        const { inputText, attachments, trustedFileIds, createdFileIds } = this._buildStepInput(freshRun, stepIndex, {
          confirmNote,
          feedback,
          feedbackHeading,
          reviewTasks,
          reviewHeading,
          preStaged,
        });
        createdHandoffIds.push(...createdFileIds);

        const stepStates = [...(freshRun.step_states || [])];
        const curState = stepStates[stepIndex] || {
          index: stepIndex,
          key: step.key,
          name: step.name,
          status: "pending",
          round: 0,
          task_ids: [],
          all_task_ids: [],
        };
        const nextRound = Number(curState.round || 0) + 1;
        const stepTitlePrefix = freshRun.title ? `${freshRun.title} · ` : "";
        const roundSuffix = nextRound > 1 ? ` (第${nextRound}轮)` : "";
        const shouldTouchSchedule = touchScheduleRunAt !== undefined ? Boolean(touchScheduleRunAt) : stepIndex === 0;

        let stepRuntimeInputs = undefined;
        let resolvedInputRefs = null;
        if (!Array.isArray(step.branches) || step.branches.length === 0) {
          const rawInputs = step.params?.inputs;
          if (rawInputs !== undefined) {
            if (targets.length === 1) {
              const targetAg = this.store.getAgent(targets[0]);
              if (targetAg && isScriptWorker(targetAg)) {
                const resInputs = resolveScriptInputsAtRuntime({
                  rawInputs,
                  targetAgent: targetAg,
                  stepIndex,
                  stepName: step.name,
                  steps: freshRun.steps || [],
                  stepStates: freshRun.step_states || [],
                  hookPayload: step.params?.hook_event?.payload,
                  getTaskFn: (tid) => this.store.getTask(tid),
                  upstreamIndices: this._collectTransitiveUpstreamIndices(freshRun, stepIndex),
                });
                stepRuntimeInputs = resInputs.resolvedInputs;
                resolvedInputRefs = resInputs.resolvedInputRefs;
              } else if (hasAnyScriptInputFromBinding(rawInputs)) {
                const err = makeHttpError(
                  `第 ${stepIndex + 1} 步（${step.name}）目标不是快捷命令，无法解析 $from 参数`,
                  400,
                  "invalid_script_input"
                );
                err.isScriptInputRuntimeError = true;
                throw err;
              }
            } else if (hasAnyScriptInputFromBinding(rawInputs)) {
              const err = makeHttpError(
                `第 ${stepIndex + 1} 步（${step.name}）快捷命令 $from 参数仅支持单目标步骤`,
                400,
                "script_inputs_single_target_only"
              );
              err.isScriptInputRuntimeError = true;
              throw err;
            }
          }
        }

        let dispatchedTasks = [];
        if (Array.isArray(step.branches) && step.branches.length > 0) {
          for (let bIdx = 0; bIdx < step.branches.length; bIdx++) {
            const br = step.branches[bIdx];
            const branchLabel = br.name || br.key || br.agent;
            const branchInstr = String(br.instruction || "").trim();
            const branchInput = branchInstr ? `${inputText}\n\n【分支指令：${branchLabel}】\n${branchInstr}` : inputText;
            const branchTitle = `${stepTitlePrefix}${step.name} · ${branchLabel}${roundSuffix}`;
            const brTimeout = br.timeout_sec !== undefined ? br.timeout_sec : step.timeout_sec;
            const brRetries = br.max_retries !== undefined ? br.max_retries : step.max_retries;
            const brBaseParams = br.params || step.params || {};
            const brParams =
              step.key && !Object.prototype.hasOwnProperty.call(brBaseParams, "step_key")
                ? { ...brBaseParams, step_key: step.key }
                : brBaseParams;
            const dispatched = this.taskService.dispatchTasks({
              fromNode: freshRun.from_node || "owner",
              to: [br.agent],
              title: branchTitle,
              inputText: branchInput,
              params: brParams,
              attachments,
              actor,
              trustedFileIds,
              model: br.model || "",
              thinkingLevel: br.thinking_level || "",
              workspace: br.workspace || "",
              priority: step.priority || 5,
              ...(brTimeout !== undefined ? { timeoutSec: brTimeout } : {}),
              ...(brRetries !== undefined ? { maxRetries: brRetries } : {}),
              contextId: freshRun.context_id,
              runId: freshRun.id,
              stepIndex,
              source: "workflow",
              scheduleId: freshRun.schedule_id || null,
              touchScheduleRunAt: shouldTouchSchedule && bIdx === 0,
            });
            dispatchedTasks.push(...dispatched.tasks);
          }
        } else {
          const stepTitle = `${stepTitlePrefix}${step.name}${roundSuffix}`;
          const stepBaseParams = step.params || {};
          const withResolvedInputs =
            stepRuntimeInputs !== undefined
              ? { ...stepBaseParams, inputs: stepRuntimeInputs }
              : stepBaseParams;
          const stepParams =
            step.key && !Object.prototype.hasOwnProperty.call(withResolvedInputs, "step_key")
              ? { ...withResolvedInputs, step_key: step.key }
              : withResolvedInputs;
          const dispatched = this.taskService.dispatchTasks({
            fromNode: freshRun.from_node || "owner",
            to: targets,
            title: stepTitle,
            inputText,
            params: stepParams,
            attachments,
            actor,
            trustedFileIds,
            model: step.model || "",
            thinkingLevel: step.thinking_level || "",
            workspace: step.workspace || "",
            priority: step.priority || 5,
            ...(step.timeout_sec !== undefined ? { timeoutSec: step.timeout_sec } : {}),
            ...(step.max_retries !== undefined ? { maxRetries: step.max_retries } : {}),
            contextId: freshRun.context_id,
            runId: freshRun.id,
            stepIndex,
            source: "workflow",
            scheduleId: freshRun.schedule_id || null,
            touchScheduleRunAt: shouldTouchSchedule,
          });
          dispatchedTasks = dispatched.tasks;
        }

        const newIds = dispatchedTasks.map((t) => t.id);
        const prevAll = Array.isArray(curState.all_task_ids) ? curState.all_task_ids : [];
        const now = Date.now();
        const cleanedCurState = { ...curState };
        delete cleanedCurState.gate_rule_result;
        delete cleanedCurState.skipped_by_gate;
        delete cleanedCurState.skipped_by_step_key;
        delete cleanedCurState.resolved_input_refs;
        stepStates[stepIndex] = {
          ...cleanedCurState,
          status: "running",
          round: nextRound,
          task_ids: newIds,
          all_task_ids: [...prevAll, ...newIds],
          summary: "",
          skipped_failed: [],
          gate_blocked: false,
          flow_action: "",
          skip_reason: "",
          // 新一轮派发（含 revise）会替换旧交付及其跳过/门控状态，不沿用上一轮的跳过备注。
          confirm_note: "",
          feedback: feedback || "",
          error: "",
          ...(resolvedInputRefs ? { resolved_input_refs: resolvedInputRefs } : {}),
          started_at: now,
          completed_at: null,
        };

        const isDagDispatch = this._isDagRun(freshRun);
        const derivedDispatch = isDagDispatch ? this._deriveDagRunState(stepStates, freshRun.error_message) : null;
        const nextStatus = derivedDispatch ? derivedDispatch.status : "running";
        const nextCurrentIdx =
          derivedDispatch && derivedDispatch.status !== "running" ? derivedDispatch.currentStepIndex : stepIndex;
        const nextErrorMsg = derivedDispatch ? derivedDispatch.errorMessage : null;
        const updatedRun = this.store.updateWorkflowRun(freshRun.id, {
          status: nextStatus,
          current_step_index: nextCurrentIdx,
          step_states: stepStates,
          error_message: nextErrorMsg,
          completed_at: null,
        });
        if (!updatedRun) {
          throw makeHttpError(`更新协作步骤状态失败: ${freshRun.id}`, 500, "workflow_update_failed");
        }
        this._syncScheduleActivity(updatedRun, nextStatus, now);

        return { run: updatedRun, tasks: dispatchedTasks };
      });
    } catch (err) {
      // SAVEPOINT 回滚数据库写入的同时，清理本次新落盘的交接 .md 文件，避免产生磁盘孤儿
      cleanupCreatedHandoffFiles(this.fileStore, createdHandoffIds);
      throw err;
    }
  }

  startRun(rawOpts = {}) {
    assertNoLegacyWorkflowStartFields(rawOpts);
    const {
      fromNode = "owner",
      title = "",
      goalText = "",
      steps = null,
      scheduleId = null,
      attachments = [],
      actor = null,
      contextId = "",
      priority = 5,
      thinkingLevel = "",
      thinking_level = "",
      workspace = "",
      timeoutSec = undefined,
      maxRetries = undefined,
      idempotencyScope = "",
      idempotencyKey = "",
      idempotencyHash = "",
    } = rawOpts || {};
    if (actor?.kind === "device") {
      throw makeHttpError("电脑宿主凭据不可发起协作流程", 403, "forbidden");
    }
    const defaultThinking = normalizeThinkingLevel(
      thinkingLevel !== "" ? thinkingLevel : thinking_level,
      { strict: true }
    );
    const defaultWorkspace = validateWorkspaceName(workspace);
    const goal = String(goalText || "").trim();
    if (!goal) {
      throw makeHttpError("请填写任务目标内容", 400, "missing_goal");
    }

    return this.store.transaction(() => {
      if (idempotencyScope && idempotencyKey) {
        const cachedRun = readIdempotencyWithHash(this.store, idempotencyScope, idempotencyKey, idempotencyHash);
        if (cachedRun) return cachedRun;
      }
      const normalized = normalizeWorkflowSteps(Array.isArray(steps) ? steps : []);

      const safePriority = Math.min(Math.max(Number(priority || 5), 1), 10);
      const activeSteps = [];
      for (let i = 0; i < normalized.length; i++) {
        const st = normalized[i];
        const rawAgents = st.default_agents;
        const rawParams = st.params && typeof st.params === "object" ? st.params : {};
        const paramsForControl = { ...rawParams };
        delete paramsForControl.receipt_schema;
        const forbidden = controlKeysIn(paramsForControl);
        if (forbidden.length) {
          throw makeHttpError(`步骤参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
        }
        const rawAgentsList = Array.isArray(rawAgents) ? rawAgents : rawAgents ? [rawAgents] : [];
        const dedupAgents = [...new Set(rawAgentsList.map((x) => String(x || "").trim()).filter(Boolean))];
        const effTimeoutSec = st.timeout_sec;
        const effMaxRetries = st.max_retries !== undefined ? st.max_retries : maxRetries;
        const effInstruction = st.instruction;
        const effConfirmAfter = Boolean(st.confirm_after);
        const stepModel = String(st.model || "").trim();
        const stepThinking = st.thinking_level || defaultThinking;
        const stepWorkspace = st.workspace || defaultWorkspace;

        let resolvedBranches;
        if (Array.isArray(st.branches) && st.branches.length > 0) {
          resolvedBranches = st.branches.map((br) => {
            const brParams = br.params && typeof br.params === "object" ? br.params : {};
            const mergedParams = { ...rawParams, ...brParams };
            const brTimeout = br.timeout_sec !== undefined ? br.timeout_sec : effTimeoutSec;
            const brRetries = br.max_retries !== undefined ? br.max_retries : effMaxRetries;
            const brWorkspace = br.workspace || stepWorkspace;
            return {
              ...br,
              model: String(br.model || stepModel).trim(),
              thinking_level: br.thinking_level || stepThinking,
              ...(brWorkspace ? { workspace: brWorkspace } : {}),
              ...(brTimeout !== undefined ? { timeout_sec: brTimeout } : {}),
              ...(brRetries !== undefined ? { max_retries: brRetries } : {}),
              ...(Object.keys(mergedParams).length ? { params: mergedParams } : {}),
            };
          });
        }
        const finalAgents = resolvedBranches
          ? [...new Set(resolvedBranches.map((br) => br.agent))]
          : dedupAgents;

        const { branches: _ignoredBranches, ...stepBase } = st;
        activeSteps.push({
          ...stepBase,
          instruction: effInstruction,
          confirm_after: effConfirmAfter,
          agents: finalAgents,
          ...(resolvedBranches ? { branches: resolvedBranches } : {}),
          mode: finalAgents.length > 1 || (resolvedBranches && resolvedBranches.length > 1) ? "parallel" : st.mode,
          model: stepModel,
          thinking_level: stepThinking,
          ...(stepWorkspace ? { workspace: stepWorkspace } : {}),
          priority: safePriority,
          ...(effTimeoutSec !== undefined ? { timeout_sec: effTimeoutSec } : {}),
          ...(effMaxRetries !== undefined ? { max_retries: effMaxRetries } : {}),
          params: rawParams,
        });
      }

      if (!activeSteps.length) {
        throw makeHttpError("请至少保留 1 个待执行的协作步骤", 400, "no_active_steps");
      }

      // 混合工作流中，若模板仅在顶层设了 timeoutSec（如 LLM 900s）而未在纯 Script 步骤显式设 timeout_sec，
      // 不应将该 LLM 超时广播覆盖到本地 Script Worker 自身的 timeout_sec。
      const isStepPureScript = (stItem) => {
        if (Array.isArray(stItem?.branches) && stItem.branches.length > 0) {
          return stItem.branches.every((br) => isScriptWorker(this.store.getAgent(br.agent)));
        }
        const ags = Array.isArray(stItem?.agents) ? stItem.agents : [];
        return ags.length > 0 && ags.every((aid) => isScriptWorker(this.store.getAgent(aid)));
      };
      const hasNonScriptStep = activeSteps.some((stItem) => !isStepPureScript(stItem));
      if (timeoutSec !== undefined) {
        for (const stItem of activeSteps) {
          const pureScript = isStepPureScript(stItem);
          if (stItem.timeout_sec === undefined && !(hasNonScriptStep && pureScript)) {
            stItem.timeout_sec = timeoutSec;
          }
          if (Array.isArray(stItem.branches)) {
            for (const br of stItem.branches) {
              const brIsScript = isScriptWorker(this.store.getAgent(br.agent));
              const brInherit =
                stItem.timeout_sec !== undefined
                  ? stItem.timeout_sec
                  : !(hasNonScriptStep && brIsScript)
                    ? timeoutSec
                    : undefined;
              if (br.timeout_sec === undefined && brInherit !== undefined) {
                br.timeout_sec = brInherit;
              }
            }
          }
        }
      }

      const isDag = activeSteps.some((st) => Array.isArray(st.depends_on));
      if (isDag) {
        this._validateDagSteps(activeSteps);
      }

      // 整轮起点 Fail-Closed 全步预检：在步骤落库前校验每一步（含执行步、异构分支与收尾步），任一步不合法立即报错
      for (let idx = 0; idx < activeSteps.length; idx++) {
        const st = activeSteps[idx];
        const validTargets = this._validateStepOrBranchesTargets(st, `第 ${idx + 1} 步（${st.name}）`, {
          actor,
          fromNode,
        });
        st.agents = validTargets;
        st.mode = validTargets.length > 1 || (Array.isArray(st.branches) && st.branches.length > 1) ? "parallel" : st.mode;
      }

      const schForRun = scheduleId ? findHubScheduleById(this.store, scheduleId) : null;
      const triggerTypeForRun = schForRun?.task_template?.trigger?.type === "event" ? "event" : "manual";
      const hasHookEventForRun = activeSteps.some((st) => Boolean(st?.params?.hook_event));
      validateWorkflowStepScriptInputRefs({
        steps: activeSteps,
        store: this.store,
        triggerType: triggerTypeForRun,
        hasHookEvent: hasHookEventForRun,
        getTransitiveUpstreamIndices: (stepIdx) => this._collectTransitiveUpstreamIndices({ steps: activeSteps }, stepIdx),
      });

      const reqContextId = String(contextId || "").trim();
      if (reqContextId) {
        const existingTasks = this.store.listTasks({ context_id: reqContextId, limit: 200 });
        if (isSelfIdentifiedSender(actor) && existingTasks.length > 0) {
          const canSee = existingTasks.some((t) => actorCanSeeTask(actor, t, this.store));
          if (!canSee) {
            throw makeHttpError("无权将协作流程挂载到他人记录 (context_id)", 403, "forbidden");
          }
        }
        const existingRuns = this.store.listWorkflowRunsByContext(reqContextId);
        if (isSelfIdentifiedSender(actor) && existingTasks.length === 0 && existingRuns.some((r) => r.from_node !== actor.id)) {
          throw makeHttpError("无权将协作流程挂载到他人记录 (context_id)", 403, "forbidden");
        }
        if (existingRuns.some((r) => ACTIVE_WORKFLOW_STATUSES.has(r.status))) {
          throw makeHttpError("该记录下仍有未结束的多步协作，请先完成、处理或终止后再发起新协作", 409, "active_workflow_exists");
        }
      }

      const { attachments: resolvedAttachments } = this.taskService._resolveAttachments(attachments, {
        actor,
        fromNode,
      });

      const finalContextId = reqContextId || randomId("ctx");
      const runTitle = String(title || "").trim() || goal.slice(0, 64);
      const runId = randomId("wf");
      const now = Date.now();
      const stepStates = activeSteps.map((s, idx) => ({
        index: idx,
        key: s.key,
        name: s.name,
        status: "pending",
        round: 0,
        task_ids: [],
        all_task_ids: [],
        confirm_note: "",
        feedback: "",
        error: "",
        summary: "",
        skipped_failed: [],
        started_at: null,
        completed_at: null,
      }));

      const created = this.store.createWorkflowRun({
        id: runId,
        context_id: finalContextId,
        schedule_id: scheduleId ? String(scheduleId).trim() : null,
        playbook_id: null,
        playbook_name: "",
        from_node: String(fromNode || "owner"),
        title: runTitle,
        goal_text: goal,
        attachments: resolvedAttachments,
        status: "running",
        current_step_index: 0,
        steps: activeSteps,
        step_states: stepStates,
        now,
      });

      let latestRun = created;
      let dispatchedTasks = [];
      const rootIndices = [];
      for (let i = 0; i < activeSteps.length; i++) {
        if (this._getEffectiveStepDeps(created, i).length === 0) rootIndices.push(i);
      }
      for (let rIdx = 0; rIdx < rootIndices.length; rIdx++) {
        const rootIdx = rootIndices[rIdx];
        try {
          const res = this._dispatchStep(latestRun, rootIdx, { touchScheduleRunAt: rIdx === 0 });
          latestRun = res.run;
          dispatchedTasks.push(...res.tasks);
        } catch (err) {
          if (err?.isScriptInputRuntimeError) {
            const errMsg = err?.message || String(err);
            const paused = this._pauseRunWithError(latestRun, rootIdx, errMsg, {
              currentStepIndex: rootIdx,
              stepNameFallback: activeSteps[rootIdx]?.name || `第 ${rootIdx + 1} 步`,
            });
            if (paused) latestRun = paused;
            break;
          }
          throw err;
        }
      }

      if (latestRun.status !== "paused_error") {
        const seq = this.store.nextSeq();
        this.store.emitChange({
          type: "workflow.started",
          seq,
          runId: latestRun.id,
          contextId: latestRun.context_id,
          fromNode: latestRun.from_node,
          title: latestRun.title,
        });
      }

      const out = {
        workflow_run: latestRun,
        context_id: latestRun.context_id,
        tasks: dispatchedTasks,
      };
      if (idempotencyScope && idempotencyKey) {
        saveIdempotencyWithHash(this.store, idempotencyScope, idempotencyKey, idempotencyHash, out);
      }
      return out;
    });
  }

  // 统一校验并归一化并行+汇总派单（startParallelSummarize 与 relayFromTask 共用）。
  _parseSummarizeDispatchOptions({
    model = "",
    thinkingLevel = "",
    thinking_level = "",
    workspace = "",
    summarizeModel = "",
    summarize_model = "",
    summarizeThinkingLevel = "",
    summarize_thinking_level = "",
    summarizeWorkspace = "",
    summarize_workspace = "",
  } = {}) {
    const normThinking = normalizeThinkingLevel(
      thinkingLevel !== "" ? thinkingLevel : thinking_level,
      { strict: true }
    );
    const normWorkspace = validateWorkspaceName(workspace);
    const cleanModel = String(model || "").trim();
    if (!isValidModelInput(model)) {
      throw makeHttpError(`非法模型参数: ${String(model).slice(0, 40)}`, 400, "invalid_model");
    }
    const effSumModel = String(summarizeModel || summarize_model || "").trim();
    if (!isValidModelInput(effSumModel)) {
      throw makeHttpError(`非法模型参数: ${String(effSumModel).slice(0, 40)}`, 400, "invalid_model");
    }
    const rawSumThinking = summarizeThinkingLevel !== "" ? summarizeThinkingLevel : summarize_thinking_level;
    const normSumThinking = normalizeThinkingLevel(rawSumThinking, { strict: true });
    const rawSumWorkspace = summarizeWorkspace !== "" ? summarizeWorkspace : summarize_workspace;
    const normSumWorkspace = validateWorkspaceName(rawSumWorkspace);
    return {
      model: cleanModel,
      normThinking,
      normWorkspace,
      effSumModel,
      normSumThinking,
      normSumWorkspace,
    };
  }

  // 构造「并行/单点执行 + 综合汇总结论」两步清单（startParallelSummarize 与 relayFromTask 共用）。
  _buildSummarizeSteps({
    targets,
    step0Name,
    step0Mode,
    step0Instruction,
    step0Model = "",
    step0Thinking = "",
    step0Workspace = "",
    step0Params = null,
    summarizeBy,
    summarizePrompt = "",
    defaultSummarizePrompt,
    summarizeModel = "",
    summarizeThinking = "",
    summarizeWorkspace = "",
  }) {
    const sumInstr = String(summarizePrompt || "").trim() || defaultSummarizePrompt;
    return {
      sumInstr,
      steps: [
        {
          key: "parallel",
          name: step0Name,
          mode: step0Mode,
          instruction: step0Instruction,
          agents: targets,
          confirm_after: false,
          optional: false,
          model: step0Model,
          thinking_level: step0Thinking,
          ...(step0Workspace ? { workspace: step0Workspace } : {}),
          ...(step0Params && Object.keys(step0Params).length ? { params: step0Params } : {}),
        },
        {
          key: "summarize",
          name: "综合汇总结论",
          mode: "single",
          instruction: sumInstr,
          agents: [summarizeBy],
          confirm_after: false,
          optional: false,
          ...(summarizeModel ? { model: summarizeModel } : {}),
          ...(summarizeThinking ? { thinking_level: summarizeThinking } : {}),
          ...(summarizeWorkspace ? { workspace: summarizeWorkspace } : {}),
        },
      ],
    };
  }

  startParallelSummarize({
    fromNode = "owner",
    to,
    summarizeBy,
    summarizePrompt = "",
    summarizeModel = "",
    summarize_model = "",
    summarizeThinkingLevel = "",
    summarize_thinking_level = "",
    summarizeWorkspace = "",
    summarize_workspace = "",
    title = "",
    inputText = "",
    params = {},
    attachments = [],
    actor = null,
    contextId = "",
    scheduleId = null,
    priority = 5,
    model = "",
    thinkingLevel = "",
    thinking_level = "",
    workspace = "",
    isolation = "",
    baseRef = "",
    base_ref = "",
    receiptSchema = null,
    receipt_schema = null,
    idempotencyKey = "",
    timeoutSec = undefined,
    maxRetries = undefined,
  } = {}) {
    const targets = [
      ...new Set((Array.isArray(to) ? to : to ? [to] : []).map((x) => String(x || "").trim()).filter(Boolean)),
    ];
    const sumId = String(summarizeBy || "").trim();
    if (!targets.length) throw makeHttpError("请至少指定 1 位执行 Agent", 400, "missing_target");
    if (!sumId) throw makeHttpError("请指定负责综合汇总的 Agent (summarize_by)", 400, "missing_summarizer");

    const {
      model: cleanModel,
      normThinking,
      normWorkspace,
      effSumModel,
      normSumThinking,
      normSumWorkspace,
    } = this._parseSummarizeDispatchOptions({
      model,
      thinkingLevel,
      thinking_level,
      workspace,
      summarizeModel,
      summarize_model,
      summarizeThinkingLevel,
      summarize_thinking_level,
      summarizeWorkspace,
      summarize_workspace,
    });

    const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    const normIsolation = validateWorkspaceIsolation(isolation !== "" ? isolation : safeParams.isolation);
    const rawBaseRef = baseRef !== "" ? baseRef : (base_ref !== "" ? base_ref : (safeParams.base_ref ?? ""));
    const normBaseRef = validateGitBaseRef(rawBaseRef);
    const rawReceiptSchema = receiptSchema ?? receipt_schema ?? safeParams.receipt_schema ?? null;
    const normReceiptSchema = normalizeReceiptSchema(rawReceiptSchema);

    const paramsForControl = { ...safeParams };
    delete paramsForControl.receipt_schema;
    const forbidden = controlKeysIn(paramsForControl);
    if (forbidden.length) {
      throw makeHttpError(`任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
    }

    const step0Params = {
      ...safeParams,
      ...(normIsolation ? { isolation: normIsolation } : {}),
      ...(normBaseRef ? { base_ref: normBaseRef } : {}),
      ...(normReceiptSchema ? { receipt_schema: normReceiptSchema } : {}),
    };

    const goal = String(inputText || "").trim() || String(title || "").trim();
    const { sumInstr, steps } = this._buildSummarizeSteps({
      targets,
      step0Name: targets.length > 1 ? "多方并行执行" : "执行任务",
      step0Mode: targets.length > 1 ? "parallel" : "single",
      step0Instruction: goal,
      step0Model: cleanModel,
      step0Thinking: normThinking,
      step0Workspace: normWorkspace,
      step0Params,
      summarizeBy: sumId,
      summarizePrompt,
      defaultSummarizePrompt:
        "请汇总上一步所有 Agent 的调研/执行结果与附件，进行对比去重与交叉核对，输出一份条理清晰的最终结论。",
      summarizeModel: effSumModel,
      summarizeThinking: normSumThinking,
      summarizeWorkspace: normSumWorkspace,
    });

    const cleanIdemKey = String(idempotencyKey || "").trim();
    const idemScope = cleanIdemKey ? `summarize:${fromNode}` : "";
    const idemHash = cleanIdemKey
      ? computeIdempotencyHash({
          to: targets,
          summarizeBy: sumId,
          summarizePrompt: sumInstr,
          summarizeModel: effSumModel,
          summarizeThinking: normSumThinking,
          ...(normSumWorkspace ? { summarizeWorkspace: normSumWorkspace } : {}),
          title: String(title || "").trim(),
          goal,
          params: step0Params,
          attachments: Array.isArray(attachments) ? attachments : [],
          contextId: String(contextId || "").trim(),
          priority: Number(priority || 5),
          model: cleanModel,
          thinking: normThinking,
          workspace: normWorkspace,
        })
      : "";

    return this.startRun({
      fromNode,
      title: String(title || "").trim() || goal.slice(0, 64),
      goalText: goal,
      steps,
      attachments,
      actor,
      contextId,
      scheduleId,
      priority,
      thinkingLevel: "",
      timeoutSec,
      maxRetries,
      idempotencyScope: idemScope,
      idempotencyKey: cleanIdemKey,
      idempotencyHash: idemHash,
    });
  }

  relayFromTask(
    taskId,
    {
      fromNode = "owner",
      to,
      title = "",
      instruction = "",
      summarizeBy = "",
      summarizePrompt = "",
      summarizeModel = "",
      summarize_model = "",
      summarizeThinkingLevel = "",
      summarize_thinking_level = "",
      summarizeWorkspace = "",
      summarize_workspace = "",
      attachments = [],
      actor = null,
      priority = 5,
      model = "",
      thinkingLevel = "",
      thinking_level = "",
      workspace = "",
      timeoutSec = undefined,
      maxRetries = undefined,
    } = {}
  ) {
    if (!actor) {
      throw makeHttpError("缺少调用身份上下文，禁止越权接力", 403, "forbidden");
    }
    const {
      model: cleanModel,
      normThinking,
      normWorkspace,
      effSumModel,
      normSumThinking,
      normSumWorkspace,
    } = this._parseSummarizeDispatchOptions({
      model,
      thinkingLevel,
      thinking_level,
      workspace,
      summarizeModel,
      summarize_model,
      summarizeThinkingLevel,
      summarize_thinking_level,
      summarizeWorkspace,
      summarize_workspace,
    });
    let createdHandoffId = null;
    let preRelay = null;
    if (this.fileStore && this.store._txDepth === 0) {
      const peekSrc = this.store.getTask(taskId);
      if (peekSrc && actorCanReadTask(actor, peekSrc, this.store) && TERMINAL_STATES.has(peekSrc.state)) {
        const peekOutput = this._formatTaskHandoffBody(peekSrc, {
          maxPerTask: 16000,
          preferTransfer: true,
          fallbackError: true,
        });
        if (peekOutput && peekOutput.length > HANDOFF_INLINE_LIMIT) {
          preRelay = {
            handoffText: peekOutput,
            pkg: prepareHandoffPackage(this.fileStore, {
              handoffText: peekOutput,
              filename: `handoff_${peekSrc.id}.md`,
              sourceTaskId: peekSrc.id,
            }),
          };
        }
      }
    }
    try {
      return this.store.transaction(() => {
        const srcTask = this.store.getTask(taskId);
        if (!srcTask) throw makeHttpError("源任务不存在", 404, "task_not_found");
        // Leader 只读可见全局终态任务，因此可以替他人已结束的任务发起接力。
        // 新任务的 from_node 是当前调用方，不改源任务，也不推进原发起方水位。
        if (!actorCanReadTask(actor, srcTask, this.store)) {
          throw makeHttpError("无权基于此任务发起接力", 403, "forbidden");
        }
        if (!TERMINAL_STATES.has(srcTask.state)) {
          throw makeHttpError("当前任务尚未结束，请等待完成后再接力交给下一位", 409, "invalid_state");
        }

        const activeRun = this._hasActiveWorkflowInContext(srcTask.context_id);
        if (activeRun) {
          throw makeHttpError("该记录中存在未结束的多步协作，请先完成或终止后再发起临时接力", 409, "active_workflow_exists");
        }

        const sumIdPreview = String(summarizeBy || "").trim();
        const targets = this._validateTargets(to, {
          model: cleanModel,
          thinkingLevel: normThinking,
          workspace: normWorkspace,
          actor,
          fromNode,
          ...(sumIdPreview ? { stepLabel: "第 1 步（多方并行接力）", overrideSource: "step" } : { overrideSource: "dispatch" }),
        });
        if (sumIdPreview) {
          this._validateTargets([sumIdPreview], {
            model: effSumModel,
            thinkingLevel: normSumThinking,
            workspace: normSumWorkspace,
            actor,
            fromNode,
            stepLabel: "第 2 步（综合汇总结论）",
            overrideSource: "step",
          });
        }
        // 先按调用方真实权限校验新上传的附件，防止越权引用
        const { attachments: callerAtts, fileIds: callerFileIds } = this.taskService._resolveAttachments(attachments, {
          actor,
          fromNode,
        });
        const attRes = this._collectValidTaskAttachments([srcTask], {
          contextId: srcTask.context_id,
        });
        const srcAtts = attRes.valid;
        const dropped = [...attRes.dropped];
        const trustedFileIds = new Set([...attRes.trustedIds, ...callerFileIds]);

        const srcOutput = this._formatTaskHandoffBody(srcTask, {
          maxPerTask: 16000,
          preferTransfer: true,
          fallbackError: true,
        });
        let pkg;
        if (preRelay && preRelay.handoffText === srcOutput && preRelay.pkg) {
          const createdIds = [];
          const committedAtt = preRelay.pkg.prepared
            ? commitPreparedHandoff(this.fileStore, preRelay.pkg.prepared, {
                trustedIds: trustedFileIds,
                createdFileIds: createdIds,
              })
            : preRelay.pkg.extraAttachment;
          createdHandoffId = createdIds[0] || null;
          pkg = {
            inlineText: preRelay.pkg.inlineText,
            extraAttachment: committedAtt,
          };
        } else {
          pkg = this._buildHandoffPackage({
            handoffText: srcOutput,
            filename: `handoff_${srcTask.id}.md`,
            contextId: srcTask.context_id,
            sourceTaskId: srcTask.id,
            trustedIds: trustedFileIds,
          });
          createdHandoffId = pkg.createdFileId || null;
        }

        const mergedAtts = mergeUniqueAttachments(this.store, [
          srcAtts,
          pkg.extraAttachment ? [pkg.extraAttachment] : [],
          callerAtts,
        ]);

        const srcAgentName = this._agentDisplayName(srcTask.to_agent_id);
        const safeSrcTitle = trustedTaskTitle(srcTask) || srcTask.id;
        const instr = String(instruction || "").trim();
        const sections = [];
        sections.push(`【接力来源】上一步由「${srcAgentName}」(${srcTask.to_agent_id}) 完成的任务「${safeSrcTitle}」`);
        if (attRes.missingHandoffNames.length || attRes.expiredAttachmentNames.length) {
          const missingList = [...new Set([...attRes.missingHandoffNames, ...attRes.expiredAttachmentNames])];
          sections.push(`> 注意：源任务中的部分附件已过期或缺失（${missingList.join("、")}），未随本次接力下发。`);
        }
        if (pkg.inlineText) {
          sections.push(`【上一棒产出内容】\n${pkg.inlineText}`);
        }
        if (instr) {
          sections.push(`【本步接力要求】\n${instr}`);
        } else {
          sections.push("【本步接力要求】\n请基于上一步产出继续处理并给出完整结果。");
        }
        const combinedInput = sections.join("\n\n");
        const relayTitle = String(title || "").trim() || `接力：${safeSrcTitle}`;

        const sumId = String(summarizeBy || "").trim();
        if (sumId) {
          if (targets.length < 2) {
            throw makeHttpError("使用 summarize_by 自动汇总至少需要 2 位执行 Agent", 400, "summarize_requires_multiple_targets");
          }
          // 多人接力 + 自动汇总时直接建 run 并复用已通过权鉴的附件集合
          const { steps: sumSteps } = this._buildSummarizeSteps({
            targets,
            step0Name: "多方并行接力",
            step0Mode: "parallel",
            step0Instruction: combinedInput,
            step0Model: cleanModel,
            step0Thinking: normThinking,
            step0Workspace: normWorkspace,
            summarizeBy: sumId,
            summarizePrompt,
            defaultSummarizePrompt: "请汇总上一步所有 Agent 的接力结果与附件，对比去重并给出最终结论。",
            summarizeModel: effSumModel,
            summarizeThinking: normSumThinking,
            summarizeWorkspace: normSumWorkspace,
          });
          const safePriority = Math.min(Math.max(Number(priority || 5), 1), 10);
          const now = Date.now();
          const runId = randomId("wf");
          const stepStates = sumSteps.map((s, idx) => ({
            index: idx,
            key: s.key,
            name: s.name,
            status: "pending",
            round: 0,
            task_ids: [],
            all_task_ids: [],
            confirm_note: "",
            feedback: "",
            error: "",
            summary: "",
            skipped_failed: [],
            started_at: null,
            completed_at: null,
          }));
          const created = this.store.createWorkflowRun({
            id: runId,
            context_id: srcTask.context_id,
            playbook_id: null,
            playbook_name: "",
            from_node: String(fromNode),
            title: relayTitle,
            goal_text: combinedInput,
            attachments: mergedAtts,
            status: "running",
            current_step_index: 0,
            steps: sumSteps.map((s) => ({
              ...s,
              priority: safePriority,
              ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
              ...(maxRetries !== undefined ? { max_retries: maxRetries } : {}),
            })),
            step_states: stepStates,
            now,
          });
          const first = this._dispatchStep(created, 0);
          const seq = this.store.nextSeq();
          this.store.emitChange({
            type: "workflow.started",
            seq,
            runId: first.run.id,
            contextId: first.run.context_id,
            fromNode: first.run.from_node,
            title: first.run.title,
          });
          return {
            workflow_run: first.run,
            context_id: first.run.context_id,
            tasks: first.tasks,
            relayed_from: srcTask.id,
            dropped_attachments: dropped.length,
            dropped_attachment_names: dropped,
          };
        }

        const dispatched = this.taskService.dispatchTasks({
          fromNode,
          to: targets,
          title: relayTitle,
          inputText: combinedInput,
          attachments: mergedAtts,
          actor,
          trustedFileIds,
          model,
          thinkingLevel: normThinking,
          workspace: normWorkspace,
          priority,
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          ...(maxRetries !== undefined ? { maxRetries } : {}),
          contextId: srcTask.context_id,
          parentTaskId: srcTask.id,
          source: "relay",
        });

        return {
          ...dispatched,
          relayed_from: srcTask.id,
          dropped_attachments: dropped.length,
          dropped_attachment_names: dropped,
        };
      });
    } catch (err) {
      // 事务回滚时清理本次新建的接力交接 .md，防止数据库与磁盘遗留孤儿文件
      if (createdHandoffId) {
        cleanupCreatedHandoffFiles(this.fileStore, [createdHandoffId]);
      }
      throw err;
    } finally {
      // 无论事务成功未复用（内容变化）还是抛错回滚，一律释放未被提交的 staged Blob
      if (preRelay?.pkg?.prepared) {
        discardPreparedHandoffs(this.fileStore, [preRelay.pkg.prepared]);
      }
    }
  }

  _looksLikeRawJsonText(raw) {
    const s = String(raw ?? "").trim();
    if (!s || (!s.startsWith("{") && !s.startsWith("["))) return false;
    try {
      const parsed = JSON.parse(s);
      return parsed !== null && typeof parsed === "object";
    } catch {
      return /^\{\s*"[^"\r\n]+"\s*:/.test(s) || /^\[\s*\{\s*"[^"\r\n]+"\s*:/.test(s);
    }
  }

  _buildSilentNoopSummary({ earlyStopped = false, stepStates = [], sinkTasks = [], notifyEval = null } = {}) {
    const firstNonJson = (...candidates) => {
      for (const c of candidates) {
        if (typeof c !== "string" && typeof c !== "number") continue;
        const text = String(c).trim();
        if (!text || this._looksLikeRawJsonText(text)) continue;
        const flat = sanitizeAlertDetail(text, 160);
        if (flat) return flat;
      }
      return "";
    };
    const primaryReceipt = sinkTasks[0]?.receipt || null;
    const dataReason =
      typeof primaryReceipt?.data?.reason === "string" ? primaryReceipt.data.reason.trim() : "";

    if (earlyStopped) {
      const gateSkipped = (Array.isArray(stepStates) ? stepStates : []).find(
        (st) => st?.status === "skipped" && st?.skipped_by_gate && st?.skip_reason
      );
      return (
        firstNonJson(
          gateSkipped?.skip_reason,
          primaryReceipt?.summary,
          notifyEval?.body,
          notifyEval?.title,
          dataReason
        ) || "早停跳过（无新动作）"
      );
    }
    if (notifyEval?.mode === "receipt") {
      const title = String(notifyEval?.title || "").trim();
      const body = String(notifyEval?.body || "").trim();
      const joined = title && body ? (body === title || body.startsWith(title) ? body : `${title} · ${body}`) : (body || title);
      return firstNonJson(joined, dataReason, primaryReceipt?.summary) || "静默空跑（urgency=none）";
    }
    return (
      firstNonJson(primaryReceipt?.summary, dataReason, notifyEval?.reason) || "静默空跑（未命中通知规则）"
    );
  }

  _resolveSilentNoopCompaction({
    run,
    sch,
    stepStates,
    completedIndices,
    sinkTasks,
    earlyStopped,
    notifyEval,
  }) {
    if (!run || !sch || sch.driver !== "hub" || !notifyEval || notifyEval.matched) return null;
    // 仅折叠自动触发的 Hub 定时/事件运行，保留机主或 Agent 手动 trigger 的记录便于排查调试
    if (run.from_node !== "hub:cron" && run.from_node !== "hub:event") return null;
    if (sch.context_mode === "rolling" || (sch.pinned_context_id && sch.pinned_context_id === run.context_id)) {
      return null;
    }
    if (run.error_message) return null;
    if (Array.isArray(run.attachments) && run.attachments.length > 0) return null;

    const steps = Array.isArray(run.steps) ? run.steps : [];
    const taskIdSet = new Set();
    for (let i = 0; i < stepStates.length; i++) {
      const st = stepStates[i];
      if (!st) return null;
      const isCleanCompleted = st.status === "completed";
      const isGateSkipped = st.status === "skipped" && st.skipped_by_gate === true;
      if (!isCleanCompleted && !isGateSkipped) return null;
      if (st.error || Boolean(st.confirm_note) || Boolean(st.feedback)) return null;
      if (Array.isArray(st.skipped_failed) && st.skipped_failed.length > 0) return null;
      if (isCleanCompleted) {
        if (steps[i]?.confirm_after === true) return null;
        if (Number(st.round || 0) > 1) return null;
      }
      for (const tid of Array.isArray(st.task_ids) ? st.task_ids : []) {
        if (tid) taskIdSet.add(String(tid));
      }
      for (const tid of Array.isArray(st.all_task_ids) ? st.all_task_ids : []) {
        if (tid) taskIdSet.add(String(tid));
      }
    }

    if (completedIndices.length !== 1) return null;

    const isEarlyStopNoop = Boolean(earlyStopped && !notifyEval.matched);
    const isReceiptQuietNoop =
      notifyEval.mode === "receipt" &&
      notifyEval.suppressed === true;
    const isRuleMissNoop =
      notifyEval.mode === "rule" &&
      !notifyEval.matched &&
      !String(notifyEval.reason || "").startsWith("[notify_rule]");
    if (!isEarlyStopNoop && !isReceiptQuietNoop && !isRuleMissNoop) return null;

    const candidateTaskIds = [...taskIdSet];
    if (!candidateTaskIds.length) return null;
    for (const tid of candidateTaskIds) {
      const t = this.store.getTask(tid);
      if (!t || t.state !== "completed" || t.error_message) return null;
      const targetAg = t.to_agent_id ? this.store.getAgent(t.to_agent_id) : null;
      if (!isScriptWorker(targetAg)) return null;
      if (Array.isArray(t.attachments) && t.attachments.length > 0) return null;
      if (Array.isArray(t.receipt?.attachments) && t.receipt.attachments.length > 0) return null;
      if (Array.isArray(t.receipt?.deliverables) && t.receipt.deliverables.length > 0) return null;
      if (Array.isArray(t.deliverables) && t.deliverables.length > 0) return null;
      if (Array.isArray(t.receipt?.artifacts) && t.receipt.artifacts.length > 0) return null;
      if (collectTaskDeliverables(t).length > 0) return null;
    }

    return {
      taskIds: candidateTaskIds,
      summary: this._buildSilentNoopSummary({ earlyStopped, stepStates, sinkTasks, notifyEval }),
    };
  }

  _completeRun(run, stepStates, { now = Date.now(), earlyStopped = false } = {}) {
    // 幂等防重入守卫：若协作流已处于 completed 终态（如重启连续对账），绝不二次结算或重复发送外部推送
    if (!run || run.status === "completed") {
      return { run, tasks: [] };
    }
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const completedIndices = [];
    for (let i = 0; i < stepStates.length; i++) {
      if (stepStates[i]?.status === "completed") completedIndices.push(i);
    }
    // 终态汇总结论取「无任何已完成下游依赖」的末端已完成步骤（通常为 DAG 汇合点、线性末步或早停节点）
    const sinkIndices = resolveWorkflowFinalStepIndices(run, stepStates);

    const summaryParts = [];
    const sinkTasks = [];
    for (const idx of sinkIndices) {
      const st = stepStates[idx];
      const tasks = (st?.task_ids || []).map((id) => this.store.getTask(id)).filter(Boolean);
      sinkTasks.push(...tasks);
      let out = this._formatFinalTasksOutput(tasks, { maxPerTask: 16000 }) || st?.summary || "";
      if (Array.isArray(st?.skipped_failed) && st.skipped_failed.length) {
        const skippedList = st.skipped_failed
          .map((x) => `${x.name || this._agentDisplayName(x.agent_id)} (${x.agent_id})`)
          .join("、");
        out = `${out}\n\n> 注：本步存在跳过未完成的节点（${skippedList}）。`.trim();
      }
      if (out) {
        summaryParts.push(sinkIndices.length > 1 ? `### ${st?.name || steps[idx]?.name || `第 ${idx + 1} 步`}\n${out}` : out);
      }
    }
    const finalSummary = summaryParts.join("\n\n");

    let sch = null;
    let notifyEval = null;
    if (run.schedule_id) {
      sch = findHubScheduleById(this.store, run.schedule_id);
      const allCompletedTasks = [];
      for (let ci = completedIndices.length - 1; ci >= 0; ci -= 1) {
        const st = stepStates[completedIndices[ci]];
        const tasks = (st?.task_ids || []).map((id) => this.store.getTask(id)).filter(Boolean);
        allCompletedTasks.push(...tasks);
      }
      notifyEval = evaluateScheduleNotification({
        schedule: sch,
        sinkTasks,
        allTasks: allCompletedTasks,
        finalSummary,
        earlyStopped,
        store: this.store,
        logger: this.logger,
      });

      const compaction = this._resolveSilentNoopCompaction({
        run,
        sch,
        stepStates,
        completedIndices,
        sinkTasks,
        earlyStopped,
        notifyEval,
      });
      if (compaction && typeof this.store.compactSilentScheduleNoop === "function") {
        const durationMs = run.created_at ? Math.max(0, Math.trunc(now - Number(run.created_at))) : null;
        const tickEntry = { at: now, outcome: "noop", duration_ms: durationMs, summary: compaction.summary };
        const compactRes = this.store.compactSilentScheduleNoop({
          scheduleAgentId: sch.agent_id,
          scheduleId: sch.id,
          runId: run.id,
          contextId: run.context_id,
          taskIds: compaction.taskIds,
          tickEntry,
          now,
        });
        if (compactRes?.compacted) {
          return { run: null, compacted: true, schedule_id: sch.id, tick: compactRes.tick || tickEntry, tasks: [] };
        }
      }
    }

    const seq = this.store.nextSeq();
    let notifyExtra = {};
    let notifyAudit = null;
    if (run.schedule_id && notifyEval) {
      notifyExtra = notifyEval.notifyExtra || {};
      notifyAudit = {
        mode: notifyEval.mode,
        event_type: "workflow.completed",
        event_seq: seq,
        evaluated_at: now,
        matched: Boolean(notifyEval.matched),
        source: notifyEval.source,
        urgency: notifyEval.urgency ?? null,
        capped_urgency: Boolean(notifyEval.capped_urgency),
        title: notifyEval.title || "",
        body_preview: notifyEval.matched ? sanitizeAlertDetail(notifyEval.body || finalSummary, 160) : "",
        reason: notifyEval.reason || "",
        ...(notifyEval.legacy_array_truncated ? { legacy_array_truncated: true } : {}),
        delivery: notifyEval.matched
          ? { status: "pending", event_type: "workflow.completed", event_seq: seq }
          : { status: "skipped", reason: notifyEval.reason || "not_matched", finished_at: now },
      };
    }

    const finished = this.store.updateWorkflowRun(run.id, {
      status: "completed",
      step_states: stepStates,
      final_summary: finalSummary,
      error_message: null,
      ...(notifyAudit ? { notify_audit: notifyAudit } : {}),
      completed_at: now,
    });
    this._syncScheduleActivity(finished, "completed", now);
    this.store.emitChange({
      type: "workflow.completed",
      seq,
      runId: finished.id,
      ...(finished.schedule_id ? { scheduleId: finished.schedule_id } : {}),
      contextId: finished.context_id,
      fromNode: finished.from_node,
      title: finished.title,
      summary: finalSummary.slice(0, 240),
      ...(earlyStopped ? { early_stopped: true } : {}),
      ...notifyExtra,
    });
    return { run: finished, tasks: [] };
  }

  // 单一权威 DAG 聚合状态推导：优先级 paused_error > waiting_confirm > running > completed，防止多分支并发下 run.status 与 step_states 脱节卡死。
  _deriveDagRunState(stepStates = [], fallbackError = null) {
    const list = Array.isArray(stepStates) ? stepStates : [];
    if (list.length > 0 && list.every((s) => s?.status === "completed" || s?.status === "skipped")) {
      return {
        status: "completed",
        currentStepIndex: Math.max(0, list.length - 1),
        errorMessage: null,
      };
    }
    const pausedIdx = list.findIndex((s) => s?.status === "paused_error");
    if (pausedIdx >= 0) {
      return {
        status: "paused_error",
        currentStepIndex: pausedIdx,
        errorMessage: list[pausedIdx]?.error || fallbackError || "步骤执行异常",
      };
    }
    const waitIdx = list.findIndex((s) => s?.status === "waiting_confirm");
    if (waitIdx >= 0) {
      return {
        status: "waiting_confirm",
        currentStepIndex: waitIdx,
        errorMessage: null,
      };
    }
    const runningIdx = list.findIndex((s) => s?.status === "running");
    const pendingIdx = list.findIndex((s) => s?.status === "pending");
    return {
      status: "running",
      currentStepIndex: runningIdx >= 0 ? runningIdx : Math.max(0, pendingIdx),
      errorMessage: null,
    };
  }

  _completeEarlyStop(
    run,
    stepIdx,
    stepStates,
    stopTasks,
    stepSummary,
    { skippedFailed = null, gateRuleResult = null, earlyStopReason = "", now = Date.now() } = {}
  ) {
    const totalSteps = Array.isArray(run.steps) ? run.steps.length : 0;
    const isDag = this._isDagRun(run);
    const stepDef = run.steps?.[stepIdx];
    const curState = stepStates[stepIdx] || {};
    const reason = earlyStopReason
      ? String(earlyStopReason).trim().slice(0, 200)
      : stopTasks
          .map((t) =>
            String(t.receipt?.summary || t.receipt?.text || "")
              .replace(/(?:^|\n)\s*\**`?\[A2A_FLOW:\s*(?:CONTINUE|STOP)\]`?\**\s*(?=\n|$)/gi, "")
              .replace(/\s+/g, " ")
              .trim()
          )
          .filter(Boolean)
          .join("；")
          .slice(0, 200);
    const stepLabel = stepDef?.name || curState.name || `第 ${stepIdx + 1} 步`;
    const skipReason = (earlyStopReason
      ? `第 ${stepIdx + 1} 步「${stepLabel}」${reason}`
      : reason
        ? `第 ${stepIdx + 1} 步「${stepLabel}」判定无需继续：${reason}`
        : `第 ${stepIdx + 1} 步「${stepLabel}」判定无需继续`
    ).slice(0, 240);

    const cleanedStopState = { ...curState };
    delete cleanedStopState.gate_rule_result;
    stepStates[stepIdx] = {
      ...cleanedStopState,
      status: "completed",
      flow_action: "stop",
      gate_blocked: false,
      ...(gateRuleResult ? { gate_rule_result: gateRuleResult } : {}),
      ...(Array.isArray(skippedFailed) ? { skipped_failed: skippedFailed } : {}),
      summary: stepSummary,
      error: "",
      completed_at: now,
    };

    const downstream = this._collectTransitiveDownstreamIndices(run, stepIdx);
    for (const i of downstream) {
      if (stepStates[i]?.status === "pending") {
        stepStates[i] = {
          ...stepStates[i],
          status: "skipped",
          skipped_by_gate: true,
          skipped_by_step_key: String(stepDef?.key || ""),
          skip_reason: skipReason,
          error: "",
          completed_at: now,
        };
      }
    }
    if (stepStates.every((s) => s.status === "completed" || s.status === "skipped")) {
      return this._completeRun(run, stepStates, { now, earlyStopped: true });
    }
    const derived = this._deriveDagRunState(stepStates, run.error_message);
    const updated = this.store.updateWorkflowRun(run.id, {
      status: derived.status,
      current_step_index: derived.currentStepIndex,
      step_states: stepStates,
      error_message: derived.errorMessage,
    });
    if (updated && derived.status !== run.status) {
      this._syncScheduleActivity(updated, derived.status, now);
    }
    if (derived.status === "running" && updated) {
      return this._advanceOrComplete(updated);
    }
    return { run: updated, tasks: [] };
  }

  _pauseRunWithError(
    run,
    stepIdx,
    errMsg,
    { stepPatch = {}, currentStepIndex = undefined, stepNameFallback = "" } = {}
  ) {
    const stepStates = [...(run.step_states || [])];
    if (stepStates[stepIdx]) {
      stepStates[stepIdx] = {
        ...stepStates[stepIdx],
        status: "paused_error",
        error: errMsg,
        ...stepPatch,
      };
    }
    const now = Date.now();
    const seq = this.store.nextSeq();
    const errSch = run.schedule_id ? findHubScheduleById(this.store, run.schedule_id) : null;
    const pausedNotifyAudit = errSch
      ? {
          mode: resolveScheduleNotifyMode(errSch.task_template),
          event_type: "workflow.paused_error",
          event_seq: seq,
          evaluated_at: now,
          matched: true,
          source: "paused_error",
          urgency: "high",
          capped_urgency: false,
          title: "a2a-hub · 协作步骤出错暂停",
          body_preview: sanitizeAlertDetail(errMsg, 160),
          reason: "workflow.paused_error",
          delivery: { status: "pending", event_type: "workflow.paused_error", event_seq: seq },
        }
      : undefined;
    // 在 DAG 与线性模式中，paused_error 均具有最高优先级，确保即使另有步骤处于 waiting_confirm 也能立即告警并允许重试/跳过
    const nextCurrentIdx = currentStepIndex !== undefined ? currentStepIndex : stepIdx;
    const paused = this.store.updateWorkflowRun(run.id, {
      status: "paused_error",
      current_step_index: nextCurrentIdx,
      step_states: stepStates,
      error_message: errMsg,
      ...(pausedNotifyAudit ? { notify_audit: pausedNotifyAudit } : {}),
      now,
    });
    if (!paused) return null;
    this._syncScheduleActivity(paused, "paused_error", now);
    const errGroup = errSch ? extractNotifyBarkGroup(errSch?.task_template?.notify_rule) : "";
    this.store.emitChange({
      type: "workflow.paused_error",
      seq,
      runId: paused.id,
      ...(paused.schedule_id ? { scheduleId: paused.schedule_id } : {}),
      contextId: paused.context_id,
      fromNode: paused.from_node,
      stepIndex: stepIdx,
      stepName:
        stepNameFallback ||
        stepStates[stepIdx]?.name ||
        paused.steps?.[stepIdx]?.name ||
        `第 ${stepIdx + 1} 步`,
      title: paused.title,
      error: errMsg,
      ...(errGroup ? { notify_bark: { group: errGroup } } : {}),
    });
    return paused;
  }

  _advanceOrComplete(run, { confirmNote = "", preStagedByStep = null } = {}) {
    let curRun = this.store.getWorkflowRun(run.id) || run;
    const isDag = this._isDagRun(curRun);
    const steps = curRun.steps || [];
    const stepStates = [...(curRun.step_states || [])];

    if (stepStates.every((s) => s.status === "completed" || s.status === "skipped")) {
      return this._completeRun(curRun, stepStates);
    }

    const statusByKey = new Map();
    for (let i = 0; i < steps.length; i++) {
      statusByKey.set(steps[i]?.key, stepStates[i]?.status);
    }

    const readyIndices = [];
    for (let i = 0; i < steps.length; i++) {
      if (stepStates[i]?.status !== "pending") continue;
      const deps = this._getEffectiveStepDeps(curRun, i);
      if (deps.every((k) => statusByKey.get(k) === "completed")) {
        readyIndices.push(i);
      }
    }

    const dispatchedTasks = [];
    for (const nextIdx of readyIndices) {
      try {
        const res = this._dispatchStep(curRun, nextIdx, {
          confirmNote,
          touchScheduleRunAt: false,
          preStaged: preStagedByStep?.get(nextIdx) || null,
        });
        curRun = res.run;
        dispatchedTasks.push(...res.tasks);
      } catch (err) {
        // 下一步目标 Agent 中途被暂停/删除或交接文件缺失时，绝不回滚上一步完成态，而是优雅停在 paused_error 等待处理
        const errMsg = err?.message || String(err);
        const paused = this._pauseRunWithError(curRun, nextIdx, errMsg, {
          currentStepIndex: nextIdx,
          stepNameFallback: steps[nextIdx]?.name || `第 ${nextIdx + 1} 步`,
        });
        return { run: paused, tasks: dispatchedTasks };
      }
    }

    let latest = this.store.getWorkflowRun(curRun.id) || curRun;
    if (isDag && ACTIVE_WORKFLOW_STATUSES.has(latest.status)) {
      if ((latest.step_states || []).every((s) => s?.status === "completed" || s?.status === "skipped")) {
        return this._completeRun(latest, latest.step_states);
      }
      const derived = this._deriveDagRunState(latest.step_states, latest.error_message);
      if (
        derived.status !== latest.status ||
        derived.currentStepIndex !== latest.current_step_index ||
        (derived.errorMessage ?? null) !== (latest.error_message ?? null)
      ) {
        const prevStatus = latest.status;
        latest = this.store.updateWorkflowRun(latest.id, {
          status: derived.status,
          current_step_index: derived.currentStepIndex,
          error_message: derived.errorMessage,
        });
        if (latest && derived.status !== prevStatus) {
          this._syncScheduleActivity(latest, derived.status);
        }
      }
    }
    return { run: latest, tasks: dispatchedTasks };
  }

  handleTaskHook(eventType, payload, { rethrow = false } = {}) {
    try {
      if (eventType === "task.retried") {
        this.onTaskRetried(payload);
        return;
      }
      this.onTaskStateChanged(eventType, payload);
    } catch (err) {
      if (rethrow) throw err;
      // 兜底：绝不向 TaskService 提交外抛出未捕获异常；尽量把对应 run 置为 paused_error 便于机主处理
      const task = eventType === "task.retried" ? payload?.oldTask || payload?.newTask : payload;
      if (task?.run_id) {
        try {
          const run = this.store.getWorkflowRun(task.run_id);
          if (run && run.status === "running") {
            const idx =
              this._isDagRun(run) && Number.isInteger(Number(task.step_index))
                ? Number(task.step_index)
                : Number(run.current_step_index ?? 0);
            this._pauseRunWithError(run, idx, err?.message || String(err));
          }
        } catch {}
      }
    }
  }

  // 启动或周期巡检对账：若因意外中断导致 running 流程当前步任务已全部终态却未推进，自动补推进；若任务被物理删除缺失则转入 paused_error。
  _pauseMissingTasksIfNeeded(runId, targetStepIdx = null) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run || !ACTIVE_WORKFLOW_STATUSES.has(run.status)) return false;
      const isDag = this._isDagRun(run);
      if (!isDag && run.status !== "running") return false;
      const stepIdx = targetStepIdx !== null && targetStepIdx !== undefined ? Number(targetStepIdx) : Number(run.current_step_index ?? 0);
      const curState = run.step_states?.[stepIdx];
      if (isDag && curState?.status !== "running") return false;
      const taskIds = Array.isArray(curState?.task_ids) ? curState.task_ids : [];
      if (!taskIds.length) return false;
      const stepTasks = taskIds.map((id) => this.store.getTask(id)).filter(Boolean);
      const missingCount = taskIds.length - stepTasks.length;
      if (missingCount <= 0 || stepTasks.some((t) => !TERMINAL_STATES.has(t.state))) {
        return false;
      }
      const errMsg = `当前步骤有 ${missingCount} 项任务已被删除，无法自动推进，请重试该步或终止协作`;
      this._pauseRunWithError(run, stepIdx, errMsg, {
        stepNameFallback: curState.name || run.steps?.[stepIdx]?.name || `第 ${stepIdx + 1} 步`,
      });
      return true;
    });
  }

  reconcileRunningRuns() {
    const seenIds = new Set();
    const candidates = [];
    for (const st of ["running", "waiting_confirm", "paused_error"]) {
      for (const run of this.store.listWorkflowRuns({ status: st, limit: 200 })) {
        if (seenIds.has(run.id)) continue;
        // 线性流程仅巡检 running；DAG 流程在 waiting_confirm / paused_error 期间仍可能有并行步骤处于 running，一并兜底巡检
        if (st !== "running" && !this._isDagRun(run)) continue;
        seenIds.add(run.id);
        candidates.push(run);
      }
    }
    let advanced = 0;
    for (const run of candidates) {
      try {
        const isDag = this._isDagRun(run);
        const indicesToCheck = isDag
          ? (run.step_states || []).map((st, idx) => (st?.status === "running" ? idx : -1)).filter((idx) => idx >= 0)
          : [Number(run.current_step_index ?? 0)];
        for (const stepIdx of indicesToCheck) {
          const curState = run.step_states?.[stepIdx];
          const taskIds = Array.isArray(curState?.task_ids) ? curState.task_ids : [];
          if (!taskIds.length) continue;
          const stepTasks = taskIds.map((id) => this.store.getTask(id)).filter(Boolean);
          if (stepTasks.every((t) => TERMINAL_STATES.has(t.state))) {
            if (stepTasks.length < taskIds.length) {
              if (this._pauseMissingTasksIfNeeded(run.id, stepIdx)) advanced++;
              continue;
            }
            if (stepTasks.length > 0) {
              this.handleTaskHook("reconcile", stepTasks[stepTasks.length - 1]);
              advanced++;
            }
          }
        }
        // DAG 状态自愈兜底：若步骤表已无对应阻塞状态但 run.status 仍滞留，按权威聚合状态推导并推进
        if (isDag) {
          let dagPreStaged = { byStep: new Map(), list: [] };
          if (this.fileStore && this.store._txDepth === 0) {
            const peekRun = this.store.getWorkflowRun(run.id);
            if (peekRun && ACTIVE_WORKFLOW_STATUSES.has(peekRun.status)) {
              const peekDerived = this._deriveDagRunState(peekRun.step_states, peekRun.error_message);
              if (peekDerived.status === "running") {
                dagPreStaged = this._preStageStepHandoffs(peekRun, this._collectReadyIndicesAfterComplete(peekRun, null));
              }
            }
          }
          try {
            const repaired = this.store.transaction(() => {
              const fresh = this.store.getWorkflowRun(run.id);
              if (!fresh || !ACTIVE_WORKFLOW_STATUSES.has(fresh.status)) return false;
              const derived = this._deriveDagRunState(fresh.step_states, fresh.error_message);
              if (derived.status === fresh.status) return false;
              if (derived.status === "completed") {
                this._completeRun(fresh, fresh.step_states);
                return true;
              }
              const nextRun = this.store.updateWorkflowRun(fresh.id, {
                status: derived.status,
                current_step_index: derived.currentStepIndex,
                error_message: derived.errorMessage,
              });
              if (nextRun && derived.status === "running") {
                this._advanceOrComplete(nextRun, { preStagedByStep: dagPreStaged.byStep });
              }
              return true;
            });
            if (repaired) advanced++;
          } finally {
            discardPreparedHandoffs(this.fileStore, dagPreStaged.list);
          }
        }
      } catch {}
    }
    return advanced;
  }

  onTaskRetried({ oldTask, newTask } = {}) {
    if (!oldTask?.run_id || !newTask?.id) return;
    this.store.transaction(() => {
      const run = this.store.getWorkflowRun(oldTask.run_id);
      if (!run) return;
      const stepIdx = oldTask.step_index;
      if (stepIdx === null || stepIdx === undefined) return;
      const isDag = this._isDagRun(run);
      if (!isDag && Number(stepIdx) !== Number(run.current_step_index ?? 0)) return;
      const stepStates = [...(run.step_states || [])];
      const st = stepStates[stepIdx];
      if (!st || !Array.isArray(st.task_ids) || !st.task_ids.includes(oldTask.id)) return;

      const nextIds = st.task_ids.map((id) => (id === oldTask.id ? newTask.id : id));
      const nextAll = [...(st.all_task_ids || []), newTask.id];
      const isStepPaused = isDag
        ? st.status === "paused_error"
        : run.status === "paused_error" && Number(run.current_step_index) === Number(stepIdx);
      stepStates[stepIdx] = {
        ...st,
        task_ids: nextIds,
        all_task_ids: nextAll,
        ...(isStepPaused ? { status: "running", gate_blocked: false, error: "" } : {}),
      };

      if (isDag) {
        const derived = this._deriveDagRunState(stepStates, run.error_message);
        const updatedRun = this.store.updateWorkflowRun(run.id, {
          step_states: stepStates,
          status: derived.status,
          current_step_index: derived.currentStepIndex,
          error_message: derived.errorMessage,
        });
        if (updatedRun && derived.status !== run.status) {
          this._syncScheduleActivity(updatedRun, derived.status, Date.now(), { taskId: newTask.id });
        }
        return;
      }

      const updatedRun = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        ...(isStepPaused ? { status: "running", error_message: null } : {}),
      });
      if (isStepPaused && updatedRun) {
        this._syncScheduleActivity(updatedRun, "running", Date.now(), { taskId: newTask.id });
      }
    });
  }

  // 统一收口「进入人工待确认」状态转换（供正常完成与跳过异常共用），避免重复通知或覆盖并发分支错误。
  _enterWaitingConfirm(
    run,
    stepIdx,
    stepStates,
    {
      curState,
      stepSummary,
      gateRuleResult = null,
      stepFlowAction = "",
      skippedFailed = undefined,
      confirmNote = undefined,
      now = Date.now(),
    } = {}
  ) {
    const isDag = this._isDagRun(run);
    const wasAlreadyWaiting = curState?.status === "waiting_confirm";
    const cleanedState = { ...curState };
    delete cleanedState.gate_rule_result;
    stepStates[stepIdx] = {
      ...cleanedState,
      status: "waiting_confirm",
      gate_blocked: false,
      ...(gateRuleResult ? { gate_rule_result: gateRuleResult } : {}),
      ...(stepFlowAction ? { flow_action: stepFlowAction } : {}),
      ...(Array.isArray(skippedFailed) ? { skipped_failed: skippedFailed } : {}),
      ...(confirmNote !== undefined ? { confirm_note: confirmNote } : {}),
      summary: stepSummary,
      error: "",
      completed_at: now,
    };

    const derived = isDag ? this._deriveDagRunState(stepStates, run.error_message) : null;
    const nextStatus = derived ? derived.status : "waiting_confirm";
    const nextCurrentIdx = derived ? derived.currentStepIndex : stepIdx;
    const nextErrorMsg = derived ? derived.errorMessage : null;
    const waiting = this.store.updateWorkflowRun(run.id, {
      status: nextStatus,
      current_step_index: nextCurrentIdx,
      error_message: nextErrorMsg,
      step_states: stepStates,
    });
    if (waiting && waiting.status !== run.status) {
      this._syncScheduleActivity(waiting, waiting.status, now);
    }
    if (waiting && !wasAlreadyWaiting) {
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.confirm_required",
        seq,
        runId: waiting.id,
        contextId: waiting.context_id,
        fromNode: waiting.from_node,
        stepIndex: stepIdx,
        stepName: curState?.name || waiting.steps?.[stepIdx]?.name || `第 ${stepIdx + 1} 步`,
        title: waiting.title,
        summary: String(stepSummary || "").slice(0, 240),
      });
    }
    return waiting;
  }

  onTaskStateChanged(_eventType, task) {
    if (!task?.run_id) return;
    let preStaged = { byStep: new Map(), list: [] };
    if (this.fileStore && this.store._txDepth === 0) {
      const peekRun = this.store.getWorkflowRun(task.run_id);
      if (peekRun && (this._isDagRun(peekRun) ? ACTIVE_WORKFLOW_STATUSES.has(peekRun.status) : peekRun.status === "running")) {
        const peekIsDag = this._isDagRun(peekRun);
        const peekIdx = peekIsDag ? Number(task.step_index) : Number(peekRun.current_step_index ?? 0);
        const peekCurState = Number.isInteger(peekIdx) && peekIdx >= 0 ? peekRun.step_states?.[peekIdx] : null;
        if (
          peekCurState &&
          (!peekIsDag || peekCurState.status === "running") &&
          Array.isArray(peekCurState.task_ids) &&
          peekCurState.task_ids.includes(task.id) &&
          !peekRun.steps?.[peekIdx]?.confirm_after
        ) {
          const peekTasks = peekCurState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
          if (
            peekTasks.length === peekCurState.task_ids.length &&
            peekTasks.length > 0 &&
            peekTasks.every((t) => TERMINAL_STATES.has(t.state)) &&
            !peekTasks.some((t) => this._isFailedStepTask(t))
          ) {
            const readyIndices = this._collectReadyIndicesAfterComplete(peekRun, peekIdx);
            if (readyIndices.length > 0) {
              // 模拟当前步的产出以便下游步骤在锁外完成大交接写盘
              const peekStepSummary = this._formatTasksOutput(peekTasks, { maxPerTask: 16000 });
              const simStates = [...(peekRun.step_states || [])];
              simStates[peekIdx] = { ...peekCurState, status: "completed", summary: peekStepSummary };
              preStaged = this._preStageStepHandoffs({ ...peekRun, step_states: simStates }, readyIndices);
            }
          }
        }
      }
    }
    try {
      this.store.transaction(() => {
      const run = this.store.getWorkflowRun(task.run_id);
      if (!run) return;
      const isDag = this._isDagRun(run);
      if (isDag) {
        if (!ACTIVE_WORKFLOW_STATUSES.has(run.status)) return;
      } else if (run.status !== "running") {
        return;
      }

      const stepIdx = isDag ? Number(task.step_index) : Number(run.current_step_index ?? 0);
      if (!Number.isInteger(stepIdx) || stepIdx < 0 || task.step_index !== stepIdx) return;

      const stepStates = [...(run.step_states || [])];
      const curState = stepStates[stepIdx];
      if (!curState || (isDag && curState.status !== "running") || !Array.isArray(curState.task_ids) || !curState.task_ids.includes(task.id)) {
        return;
      }

      const stepTasks = curState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
      const missingCount = curState.task_ids.length - stepTasks.length;
      if (stepTasks.some((t) => !TERMINAL_STATES.has(t.state))) return;
      if (missingCount > 0) {
        this._pauseMissingTasksIfNeeded(run.id, stepIdx);
        return;
      }
      if (!stepTasks.length) return;

      const failedTasks = stepTasks.filter((t) => this._isFailedStepTask(t));
      if (failedTasks.length > 0) {
        const errMsg = failedTasks
          .map((t) => {
            const reason =
              t.state === "completed" && evaluateReceiptQuality(t) === "empty"
                ? "空回执（未提交有效内容）"
                : t.error_message || t.state;
            return `${this._agentDisplayName(t.to_agent_id)}: ${reason}`;
          })
          .join("；");
        this._pauseRunWithError(run, stepIdx, errMsg, { stepNameFallback: curState.name });
        return;
      }

      const stepSummary = this._formatTasksOutput(stepTasks, { maxPerTask: 16000 });
      const stepDef = run.steps?.[stepIdx];
      const hasDownstream = this._hasDependents(run, stepIdx);
      const now = Date.now();
      let stepFlowAction = "";
      let gateRuleResult = null;

      if (hasDownstream) {
        const actions = stepTasks.map((t) => ({ task: t, action: resolveEffectiveFlowAction(t) }));
        const stopItems = actions.filter((a) => a.action === "stop");
        if (stopItems.length > 0) {
          this._completeEarlyStop(
            run,
            stepIdx,
            stepStates,
            stopItems.map((a) => a.task),
            stepSummary,
            { now }
          );
          return;
        }

        if (stepDef?.gate_rule) {
          const gateEval = evaluateGateRule(stepDef.gate_rule, stepTasks);
          gateRuleResult = gateEval;
          if (!gateEval.passed) {
            if (gateEval.on_false === "pause") {
              const stepLabel = stepDef.name || curState.name || `第 ${stepIdx + 1} 步`;
              const errMsg = `第 ${stepIdx + 1} 步「${stepLabel}」确定性门控未通过（${gateEval.reason}），已暂停等待介入`;
              this._pauseRunWithError(run, stepIdx, errMsg, {
                stepPatch: {
                  gate_blocked: true,
                  gate_rule_result: gateEval,
                  summary: stepSummary,
                  completed_at: now,
                },
                stepNameFallback: curState.name,
              });
              return;
            }
            this._completeEarlyStop(
              run,
              stepIdx,
              stepStates,
              [],
              stepSummary,
              {
                now,
                gateRuleResult: gateEval,
                earlyStopReason: `确定性门控未触发后续步骤（${gateEval.reason}）`,
              }
            );
            return;
          }
          stepFlowAction = "continue";
        } else {
          if (stepDef?.gate === true && actions.some((a) => a.action !== "continue")) {
            const missingNames = actions
              .filter((a) => a.action !== "continue")
              .map((a) => this._agentDisplayName(a.task.to_agent_id));
            const stepLabel = stepDef.name || curState.name || `第 ${stepIdx + 1} 步`;
            const errMsg = `第 ${stepIdx + 1} 步「${stepLabel}」检查关卡未收到明确放行/停止判定 flow_action（${missingNames.join("、")}），已拦截后续步骤以防误执行`;
            this._pauseRunWithError(run, stepIdx, errMsg, {
              stepPatch: { gate_blocked: true, summary: stepSummary, completed_at: now },
              stepNameFallback: curState.name,
            });
            return;
          }

          if (actions.every((a) => a.action === "continue")) {
            stepFlowAction = "continue";
          }
        }
      }

      if (stepDef?.confirm_after) {
        this._enterWaitingConfirm(run, stepIdx, stepStates, {
          curState,
          stepSummary,
          gateRuleResult,
          stepFlowAction,
          now,
        });
        return;
      }

      stepStates[stepIdx] = {
        ...curState,
        status: "completed",
        gate_blocked: false,
        ...(gateRuleResult ? { gate_rule_result: gateRuleResult } : {}),
        ...(stepFlowAction ? { flow_action: stepFlowAction } : {}),
        summary: stepSummary,
        error: "",
        completed_at: now,
      };
      const updatedRun = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        ...(isDag && run.status !== "running" ? {} : { error_message: null }),
      });
      if (!isDag || updatedRun.status === "running") {
        this._advanceOrComplete(updatedRun, { preStagedByStep: preStaged.byStep });
      }
    });
    } finally {
      discardPreparedHandoffs(this.fileStore, preStaged.list);
    }
  }

  confirmStep(runId, opts = {}) {
    assertNoForbiddenReviewFields(opts, "confirm");
    const { note = "", stepIndex, reviewRef } = opts || {};
    const stepCheck = normalizeStrictStepIndex(stepIndex);
    if (!stepCheck.ok) {
      throw makeHttpError(stepCheck.error, 400, stepCheck.code);
    }
    const cleanReviewRef = normalizeReviewRef(reviewRef);
    if (!cleanReviewRef) {
      throw makeHttpError("缺少有效的交付版本标识 review_ref，请刷新后重试", 400, "missing_review_ref");
    }
    const targetIdx = stepCheck.index;

    let preStaged = { byStep: new Map(), list: [] };
    if (this.fileStore && this.store._txDepth === 0) {
      const peekRun = this.store.getWorkflowRun(runId);
      if (peekRun && ACTIVE_WORKFLOW_STATUSES.has(peekRun.status) && targetIdx < (peekRun.step_states?.length || 0)) {
        const peekExpectedRef = getStepReviewRef(peekRun, targetIdx, { store: this.store });
        if (peekExpectedRef && matchesReviewRef(peekExpectedRef, cleanReviewRef)) {
          const readyIndices = this._collectReadyIndicesAfterComplete(peekRun, targetIdx);
          if (readyIndices.length > 0) {
            preStaged = this._preStageStepHandoffs(peekRun, readyIndices);
          }
        }
      }
    }
    try {
      return this.store.transaction(() => {
        const run = this.store.getWorkflowRun(runId);
        if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
        if (!ACTIVE_WORKFLOW_STATUSES.has(run.status)) {
          throw makeHttpError(`当前状态 (${run.status}) 无需确认`, 409, "invalid_state");
        }
        const isDag = this._isDagRun(run);
        const stepStates = [...(run.step_states || [])];
        if (targetIdx >= stepStates.length) {
          throw makeHttpError("确认的步骤序号无效", 400, "invalid_step_index");
        }
        if (stepStates[targetIdx]?.status !== "waiting_confirm") {
          throw makeHttpError(
            `第 ${targetIdx + 1} 步当前状态异常 (${stepStates[targetIdx]?.status})，不可确认通过`,
            409,
            "invalid_step_state"
          );
        }
        const expectedRef = getStepReviewRef(run, targetIdx, { store: this.store });
        if (!expectedRef) {
          throw makeHttpError("当前交付状态不完整或关联任务缺失，请刷新或处理异常后再确认", 409, "delivery_incomplete");
        }
        if (!matchesReviewRef(expectedRef, cleanReviewRef)) {
          throw makeHttpError("当前交付版本已变化或已处理，请刷新查看最新版后再确认", 409, "review_ref_mismatch");
        }

        const cleanNote = String(note || "").trim();
        // 空确认保留此前 skip 写入的说明；两者均有且不同则按时间顺序并列保留。
        const effectiveNote = mergeConfirmNotes(stepStates[targetIdx].confirm_note, cleanNote);
        stepStates[targetIdx] = {
          ...stepStates[targetIdx],
          status: "completed",
          confirm_note: effectiveNote,
          completed_at: stepStates[targetIdx].completed_at || Date.now(),
        };
        // DAG 下严禁硬编码 status="running"，交由 _advanceOrComplete 统一推导权威聚合状态，避免踩踏并发 waiting_confirm/paused_error
        const updated = this.store.updateWorkflowRun(run.id, {
          step_states: stepStates,
          ...(!isDag ? { error_message: null } : {}),
        });
        const res = this._advanceOrComplete(updated, { confirmNote: effectiveNote, preStagedByStep: preStaged.byStep });
        if (res.run && res.run.status !== run.status && res.run.status !== "completed" && res.run.status !== "running") {
          this._syncScheduleActivity(res.run, res.run.status);
        }
        const seq = this.store.nextSeq();
        this.store.emitChange({
          type: "workflow.confirmed",
          seq,
          runId: res.run.id,
          contextId: res.run.context_id,
          stepIndex: targetIdx,
        });
        return { workflow_run: res.run, tasks: res.tasks };
      });
    } finally {
      discardPreparedHandoffs(this.fileStore, preStaged.list);
    }
  }

  // 仅允许机主将当前待确认步骤的这一版交还原执行者修改；不重置、不取消其他分支，也不改派执行者。
  reviseStep(runId, opts = {}) {
    assertNoForbiddenReviewFields(opts, "revise");
    const { stepIndex, reviewRef, feedback } = opts || {};
    const stepCheck = normalizeStrictStepIndex(stepIndex);
    if (!stepCheck.ok) {
      throw makeHttpError(stepCheck.error, 400, stepCheck.code);
    }
    const cleanReviewRef = normalizeReviewRef(reviewRef);
    if (!cleanReviewRef) {
      throw makeHttpError("缺少有效的交付版本标识 review_ref，请刷新后重试", 400, "missing_review_ref");
    }
    const cleanFeedback = typeof feedback === "string" ? feedback.trim() : "";
    if (!cleanFeedback) {
      throw makeHttpError("请填写具体的修改意见 feedback", 400, "missing_feedback");
    }
    const targetIdx = stepCheck.index;

    let preStaged = { byStep: new Map(), list: [] };
    if (this.fileStore && this.store._txDepth === 0) {
      const peekRun = this.store.getWorkflowRun(runId);
      if (peekRun && ACTIVE_WORKFLOW_STATUSES.has(peekRun.status) && targetIdx < (peekRun.step_states?.length || 0)) {
        const peekExpectedRef = getStepReviewRef(peekRun, targetIdx, { store: this.store });
        if (peekExpectedRef && matchesReviewRef(peekExpectedRef, cleanReviewRef)) {
          const peekElig = evaluateStepReviseEligibility(peekRun, targetIdx, { store: this.store });
          if (peekElig.can_revise) {
            const peekState = peekRun.step_states[targetIdx];
            const peekRevTasks = (Array.isArray(peekState?.task_ids) ? peekState.task_ids : [])
              .map((id) => this.store.getTask(id))
              .filter((t) => t && t.state === "completed");
            preStaged = this._preStageStepHandoffs(peekRun, [targetIdx], { reviewTasks: peekRevTasks });
          }
        }
      }
    }

    try {
      return this.store.transaction(() => {
        const run = this.store.getWorkflowRun(runId);
        if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
        if (!ACTIVE_WORKFLOW_STATUSES.has(run.status)) {
          throw makeHttpError(`当前状态 (${run.status}) 不可修改`, 409, "invalid_state");
        }
        const stepStates = run.step_states || [];
        if (targetIdx >= stepStates.length) {
          throw makeHttpError("修改的步骤序号无效", 400, "invalid_step_index");
        }
        const curState = stepStates[targetIdx];
        if (curState?.status !== "waiting_confirm") {
          throw makeHttpError(
            `第 ${targetIdx + 1} 步当前状态 (${curState?.status}) 不可提交修改`,
            409,
            "invalid_step_state"
          );
        }
        const expectedRef = getStepReviewRef(run, targetIdx, { store: this.store });
        if (!expectedRef) {
          throw makeHttpError("当前交付状态不完整或关联任务缺失，请刷新或处理异常后再修改", 409, "delivery_incomplete");
        }
        if (!matchesReviewRef(expectedRef, cleanReviewRef)) {
          throw makeHttpError("当前交付版本已变化或已处理，请刷新查看最新版后再提交修改", 409, "review_ref_mismatch");
        }

        const elig = evaluateStepReviseEligibility(run, targetIdx, { store: this.store });
        if (!elig.can_revise) {
          throw makeHttpError(elig.reason, elig.statusCode || 409, elig.code);
        }

        const curRound = Number(curState.round || 0);
        assertBudgetWithinLimit({
          current: curRound,
          limit: MAX_STEP_ROUNDS,
          allowEqual: false,
          code: "max_rounds_exceeded",
          message: `第 ${targetIdx + 1} 步已达到修改轮次上限（${MAX_STEP_ROUNDS} 轮），仍可确认通过或终止协作`,
        });

        const reviewTasks = (Array.isArray(curState.task_ids) ? curState.task_ids : [])
          .map((id) => this.store.getTask(id))
          .filter((t) => t && t.state === "completed");

        const dispatched = this._dispatchStep(run, targetIdx, {
          feedback: cleanFeedback,
          feedbackHeading: "机主修改意见",
          reviewTasks,
          reviewHeading: `本轮待修改原稿（第 ${curRound} 轮）`,
          touchScheduleRunAt: false,
          preStaged: preStaged.byStep.get(targetIdx) || null,
        });
        const seq = this.store.nextSeq();
        this.store.emitChange({
          type: "workflow.revised",
          seq,
          runId: dispatched.run.id,
          contextId: dispatched.run.context_id,
          stepIndex: targetIdx,
          round: Number(dispatched.run.step_states?.[targetIdx]?.round || curRound + 1),
        });
        return { workflow_run: dispatched.run, tasks: dispatched.tasks };
      });
    } finally {
      discardPreparedHandoffs(this.fileStore, preStaged.list);
    }
  }

  retryStep(runId, { confirmReplay = false } = {}) {
    let preStaged = { byStep: new Map(), list: [] };
    if (this.fileStore && this.store._txDepth === 0) {
      const peekRun = this.store.getWorkflowRun(runId);
      if (peekRun && peekRun.status === "paused_error") {
        const peekIsDag = this._isDagRun(peekRun);
        const peekIndices = peekIsDag
          ? (peekRun.step_states || []).map((st, idx) => (st?.status === "paused_error" ? idx : -1)).filter((idx) => idx >= 0)
          : [Number(peekRun.current_step_index ?? 0)];
        if (!peekIndices.length) peekIndices.push(Number(peekRun.current_step_index ?? 0));
        preStaged = this._preStageStepHandoffs(peekRun, peekIndices);
      }
    }
    let res;
    try {
      res = this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status !== "paused_error") {
        throw makeHttpError(`当前状态 (${run.status}) 无需重试`, 409, "invalid_state");
      }
      const isDag = this._isDagRun(run);
      const pausedIndices = isDag
        ? (run.step_states || []).map((st, idx) => (st?.status === "paused_error" ? idx : -1)).filter((idx) => idx >= 0)
        : [Number(run.current_step_index ?? 0)];
      if (!pausedIndices.length) {
        pausedIndices.push(Number(run.current_step_index ?? 0));
      }

      const newTasks = [];
      let latestRun = run;
      let readAfterCommit = false;
      const actor = this._stepActorFromRun(run);

      for (const stepIdx of pausedIndices) {
        const curState = latestRun.step_states?.[stepIdx];
        if (!curState || !Array.isArray(curState.task_ids) || curState.task_ids.length === 0) {
          const dispatched = this._dispatchStep(latestRun, stepIdx, { preStaged: preStaged.byStep.get(stepIdx) || null });
          latestRun = dispatched.run;
          newTasks.push(...dispatched.tasks);
          continue;
        }
        const stepTasks = curState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
        const failed = stepTasks.filter((t) => this._isFailedStepTask(t));
        if (!failed.length) {
          if (stepTasks.length < curState.task_ids.length || curState.gate_blocked === true) {
            const dispatched = this._dispatchStep(latestRun, stepIdx, { preStaged: preStaged.byStep.get(stepIdx) || null });
            latestRun = dispatched.run;
            newTasks.push(...dispatched.tasks);
            continue;
          }
          throw makeHttpError("当前步骤没有失败的任务可重试", 409, "no_failed_tasks");
        }
        for (const ft of failed) {
          const r = this.taskService.retryTask(ft.id, {
            fromNode: run.from_node || "owner",
            actor,
            confirmReplay: Boolean(confirmReplay),
          });
          if (r.task) newTasks.push(r.task);
        }
        readAfterCommit = true;
      }

      return {
        workflow_run: readAfterCommit ? null : latestRun,
        tasks: newTasks,
        readAfterCommit,
      };
    });
    } finally {
      discardPreparedHandoffs(this.fileStore, preStaged.list);
    }
    // taskService.retryTask 通过 afterCommit 触发 onTaskRetried，事务提交后再读一次以确保返回最新的 running 状态与 task_ids。
    return {
      workflow_run: res.readAfterCommit ? this.store.getWorkflowRun(runId) : res.workflow_run,
      tasks: res.tasks,
    };
  }

  skipFailedAndContinue(runId, { note = "", force = false } = {}) {
    let preStaged = { byStep: new Map(), list: [] };
    if (this.fileStore && this.store._txDepth === 0) {
      const peekRun = this.store.getWorkflowRun(runId);
      if (peekRun && peekRun.status === "paused_error") {
        const peekIsDag = this._isDagRun(peekRun);
        let peekIdx = Number(peekRun.current_step_index ?? 0);
        if (peekIsDag && peekRun.step_states?.[peekIdx]?.status !== "paused_error") {
          const found = (peekRun.step_states || []).findIndex((s) => s.status === "paused_error");
          if (found >= 0) peekIdx = found;
        }
        // 带人工确认点的步骤跳过异常后只会进入 waiting_confirm，不预暂存下游交接附件。
        if (!peekRun.steps?.[peekIdx]?.confirm_after) {
          const readyIndices = this._collectReadyIndicesAfterComplete(peekRun, peekIdx);
          if (readyIndices.length > 0) {
            preStaged = this._preStageStepHandoffs(peekRun, readyIndices);
          }
        }
      }
    }
    try {
      return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status !== "paused_error") {
        throw makeHttpError(`当前状态 (${run.status}) 不可跳过异常继续`, 409, "invalid_state");
      }
      const isDag = this._isDagRun(run);
      const stepStates = [...(run.step_states || [])];
      let stepIdx = Number(run.current_step_index ?? 0);
      if (isDag && stepStates[stepIdx]?.status !== "paused_error") {
        const found = stepStates.findIndex((s) => s.status === "paused_error");
        if (found >= 0) stepIdx = found;
      }
      const curState = stepStates[stepIdx];
      if (!curState || curState.status !== "paused_error") {
        throw makeHttpError("当前没有处于异常暂停状态的步骤可跳过", 409, "invalid_step_state");
      }
      const stepDef = run.steps?.[stepIdx];
      const stepTasks = (curState?.task_ids || []).map((id) => this.store.getTask(id)).filter(Boolean);
      const completedTasks = stepTasks.filter((t) => t.state === "completed" && evaluateReceiptQuality(t) !== "empty");
      const failedOrCanceled = stepTasks.filter((t) => this._isFailedStepTask(t));

      if (stepDef?.confirm_after && completedTasks.length === 0) {
        throw makeHttpError("没有可供确认的交付，请重试失败项或终止协作", 409, "no_reviewable_delivery");
      }
      if (!force && completedTasks.length === 0) {
        throw makeHttpError(
          "当前步骤尚无已完成的节点产出，无可用结果可以继续；请点击「重试失败项」或「终止协作」（如确需空产出跳过请显式传 force=true）",
          409,
          "no_completed_output_to_skip"
        );
      }

      const completedSummary = this._formatTasksOutput(completedTasks, { maxPerTask: 16000 });
      const now = Date.now();

      for (const t of stepTasks) {
        if (t.state === "failed" || t.state === "rejected") {
          if (!t.resolved_at) this.taskService.resolveTask(t.id, { now });
        } else if (t.state === "canceled" && !t.resolved_at) {
          this._stmt("UPDATE tasks SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL").run(now, t.id);
        }
      }

      const skippedFailed = failedOrCanceled.map((t) => ({
        agent_id: t.to_agent_id,
        name: this._agentDisplayName(t.to_agent_id),
        state: t.state === "completed" ? "empty_receipt" : t.state,
        error: String(
          t.state === "completed" && evaluateReceiptQuality(t) === "empty"
            ? "空回执（未提交有效内容）"
            : (t.error_message || t.state)
        ),
      }));

      const hasDownstream = this._hasDependents(run, stepIdx);
      const stopTasks = hasDownstream
        ? completedTasks.filter((t) => resolveEffectiveFlowAction(t) === "stop")
        : [];
      if (stopTasks.length > 0) {
        // 并行步中若有已完成节点明确判定 stop，跳过失败节点时仍须尊重 stop 优先原则，绝不误派后续步骤
        const res = this._completeEarlyStop(
          run,
          stepIdx,
          stepStates,
          stopTasks,
          completedSummary || curState?.summary || "(已跳过失败步骤并按 stop 早退)",
          { skippedFailed, now }
        );
        return { workflow_run: res.run, tasks: res.tasks };
      }

      const cleanSkipNote = String(note || "").trim();
      if (stepDef?.confirm_after) {
        // 规则被拦后放行或部分节点跳过时，若配置了 confirm_after，必须先进入待确认而不得借 force 自动批准或直派下游。
        const waiting = this._enterWaitingConfirm(run, stepIdx, stepStates, {
          curState,
          stepSummary: completedSummary || curState?.summary || "(已跳过失败步骤，待机主确认)",
          skippedFailed,
          confirmNote: cleanSkipNote ? cleanSkipNote : undefined,
          now,
        });
        return { workflow_run: waiting, tasks: [] };
      }

      const cleanedSkipState = { ...curState };
      delete cleanedSkipState.gate_rule_result;
      stepStates[stepIdx] = {
        ...cleanedSkipState,
        status: "completed",
        gate_blocked: false,
        summary: completedSummary || curState?.summary || "(已跳过失败步骤继续)",
        skipped_failed: skippedFailed,
        ...(cleanSkipNote ? { confirm_note: cleanSkipNote } : {}),
        error: "",
        completed_at: now,
      };
      const updated = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        ...(!isDag ? { error_message: null } : {}),
      });
      const res = this._advanceOrComplete(updated, { confirmNote: cleanSkipNote, preStagedByStep: preStaged.byStep });
      if (res.run && res.run.status !== run.status && res.run.status !== "completed" && res.run.status !== "running") {
        this._syncScheduleActivity(res.run, res.run.status);
      }
      return { workflow_run: res.run, tasks: res.tasks };
    });
    } finally {
      discardPreparedHandoffs(this.fileStore, preStaged.list);
    }
  }

  // 在现有事务内取消单条协作流：回收未终结任务、更新 step_states/run 状态并发送 workflow.canceled 事件。
  _cancelRunRecordInTx(
    run,
    {
      fromNode = "owner",
      cancelReason = "协作流程已终止",
      stepStates,
      errorMessage = undefined,
      completedAt = Date.now(),
      now = undefined,
      syncSchedule = false,
      collectAllSteps = false,
      filterStepActive = false,
    } = {}
  ) {
    const activeSet = new Set();
    const curIdx = Number(run.current_step_index ?? 0);
    const collectIds = collectAllSteps
      ? (run.step_states || []).flatMap((st) => (Array.isArray(st?.task_ids) ? st.task_ids : []))
      : (Array.isArray(run.step_states?.[curIdx]?.task_ids) ? run.step_states[curIdx].task_ids : []);
    for (const id of collectIds) {
      if (!id) continue;
      if (filterStepActive) {
        const t = this.store.getTask(id);
        if (t && !TERMINAL_STATES.has(t.state)) activeSet.add(t.id);
      } else {
        activeSet.add(id);
      }
    }
    for (const t of this.store.listTasks({ run_id: run.id, limit: 500 })) {
      if (!TERMINAL_STATES.has(t.state)) activeSet.add(t.id);
    }

    // 先更新 workflow_run 状态，防止 task.cancel 触发的钩子误将流程标为 paused_error
    const canceled = this.store.updateWorkflowRun(run.id, {
      status: "canceled",
      step_states: stepStates,
      ...(errorMessage !== undefined ? { error_message: errorMessage } : {}),
      completed_at: completedAt,
    });
    if (!canceled) return { canceled: null, canceledIds: [] };

    if (syncSchedule) {
      this._syncScheduleActivity(canceled, "canceled");
    }

    const { canceledIds } = cascadeCancelTasks(this.taskService, [...activeSet], {
      fromNode,
      reason: cancelReason,
      ...(now !== undefined ? { now } : {}),
    });

    const seq = this.store.nextSeq();
    this.store.emitChange({
      type: "workflow.canceled",
      seq,
      runId: canceled.id,
      ...(canceled.schedule_id ? { scheduleId: canceled.schedule_id } : {}),
      contextId: canceled.context_id,
      fromNode: canceled.from_node,
    });
    return { canceled, canceledIds };
  }

  cancelRun(runId, { fromNode = "owner", reason = "" } = {}) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status === "completed" || run.status === "canceled") {
        throw makeHttpError(`协作流程已结束 (${run.status})`, 409, "terminal_workflow");
      }
      const isDag = this._isDagRun(run);
      const curIdx = Number(run.current_step_index ?? 0);
      const stepStates = [...(run.step_states || [])];
      if (isDag) {
        for (let i = 0; i < stepStates.length; i++) {
          if (stepStates[i] && ACTIVE_WORKFLOW_STATUSES.has(stepStates[i].status)) {
            stepStates[i] = {
              ...stepStates[i],
              status: "canceled",
              error: String(reason || "已终止"),
            };
          }
        }
      } else if (stepStates[curIdx] && stepStates[curIdx].status !== "completed") {
        stepStates[curIdx] = {
          ...stepStates[curIdx],
          status: "canceled",
          error: String(reason || "已终止"),
        };
      }
      const { canceled, canceledIds } = this._cancelRunRecordInTx(run, {
        fromNode,
        cancelReason: reason || "协作流程已终止",
        stepStates,
        errorMessage: String(reason || "已终止"),
        completedAt: Date.now(),
        syncSchedule: true,
        collectAllSteps: isDag,
        filterStepActive: true,
      });
      return { workflow_run: canceled, canceled_task_ids: canceledIds };
    });
  }

  // 收口指定定时条目的所有 paused_error 协作流程，并级联取消其可能残留的活跃在途分支任务。
  cancelPausedScheduleRuns(scheduleId, { now = Date.now() } = {}) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return { canceledCount: 0, canceledRunIds: [], canceledTaskIds: [] };
    return this.store.transaction(() => {
      const pausedRuns = this.store.db
        ? this._stmt("SELECT id FROM workflow_runs WHERE schedule_id = ? AND status = 'paused_error'")
            .all(sid)
            .map((r) => this.store.getWorkflowRun(r.id))
            .filter(Boolean)
        : [];
      const canceledRunIds = [];
      const canceledTaskIds = [];
      for (const run of pausedRuns) {
        const nextStepStates = (run.step_states || []).map((st) => {
          if (st && (st.status === "paused_error" || st.status === "running" || st.status === "waiting_confirm")) {
            return {
              ...st,
              status: "canceled",
              completed_at: st.completed_at || now,
            };
          }
          return st;
        });

        const { canceled, canceledIds } = this._cancelRunRecordInTx(run, {
          fromNode: "owner",
          cancelReason: "定时异常已确认收口",
          stepStates: nextStepStates,
          completedAt: run.completed_at || now,
          now,
          syncSchedule: false,
          collectAllSteps: true,
          filterStepActive: false,
        });
        if (!canceled) continue;
        canceledRunIds.push(canceled.id);
        canceledTaskIds.push(...canceledIds);
      }
      return {
        canceledCount: canceledRunIds.length,
        canceledRunIds,
        canceledTaskIds,
      };
    });
  }
}
