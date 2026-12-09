// 横纵统一协作编排引擎（WorkflowService）。
// 用一个极简「步骤清单（Steps）」模型统一：
// 1. 横向并行 + 自动汇总（某一步选多个 Agent，下一步自动汇总）
// 2. 纵向多步接力（上一步完整结果与附件自动打包交给下一步）
// 3. 人工拍板确认与打回重做（confirm_after 卡点，复用到待我处理与手机通知）
// 4. 事后临时交棒（任意已完成任务一键交给下一位或多位继续）
// 所有底层执行依然是 100% 标准 A2A 八态任务，流转本身 0 Token 消耗。

import crypto from "node:crypto";
import { randomId } from "../store/db.mjs";
import { extractHubFileId } from "../store/files.mjs";
import { actorCanReadTask, actorCanSeeTask, deviceOwnsAgent, isSelfIdentifiedSender } from "./access.mjs";
import { assertAgentAcceptsDispatch, resolveEffectiveDispatchConfig } from "./capabilities.mjs";
import { controlKeysIn } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { evaluateReceiptQuality } from "./task-present.mjs";
import { normalizePlaybookSteps } from "./playbooks.mjs";
import { normalizeFlowAction, TERMINAL_STATES } from "./task-service.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateWorkspaceName } from "./workspace.mjs";

const HANDOFF_INLINE_LIMIT = 6000;
const HANDOFF_PREVIEW_LEN = 2500;
const HANDOFF_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_STEP_ROUNDS = 5;
export const ACTIVE_WORKFLOW_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);

function isHandoffFilename(name) {
  return /^(step_\d+_handoff\.md|handoff_[A-Za-z0-9_]+\.md|review_feedback_[a-z0-9]+\.md)$/.test(
    String(name || "").trim()
  );
}

function attachmentDisplayName(att, fallback = "attachment") {
  if (!att) return fallback;
  if (typeof att === "string") return att.split("/").pop()?.slice(0, 200) || fallback;
  return String(att.name || att.uri || att.url || att.id || fallback).slice(0, 200);
}

// 仅在编排判定时读取有效 flow_action：结构化字段优先，缺省时兼容纯文本 CLI 末行哨兵。
export function resolveEffectiveFlowAction(task) {
  const direct = normalizeFlowAction(task?.receipt?.flow_action, { strict: false });
  if (direct) return direct;
  const lines = String(task?.receipt?.text || "").split(/\r?\n/);
  let lastLine = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) {
      lastLine = trimmed;
      break;
    }
  }
  if (!lastLine) return "";
  let cleaned = lastLine;
  for (let i = 0; i < 4; i++) {
    const next = cleaned
      .replace(/^`+([\s\S]*?)`+$/, "$1")
      .replace(/^\*\*([\s\S]*?)\*\*$/, "$1")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  const m = /^\[A2A_FLOW:\s*(CONTINUE|STOP)\]$/i.exec(cleaned);
  return m ? m[1].toLowerCase() : "";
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
    // 中台定时调度触发的协作流仅在内部续派/重试时具有系统级调度身份，严禁用于任何 HTTP/MCP 入口鉴权
    if (from === "hub:cron") return { kind: "owner", id: "hub:cron" };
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

  _isLatestScheduleWorkflowRun(run) {
    const sid = String(run?.schedule_id || "").trim();
    if (!sid) return false;
    if (this.store?.db) {
      const head = this.store.db
        .prepare("SELECT id FROM workflow_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(sid);
      return !head || head.id === run.id;
    }
    if (typeof this.store.listRecentScheduleWorkflowRuns === "function") {
      const head = this.store.listRecentScheduleWorkflowRuns([sid], 1)[0];
      return !head || head.id === run.id;
    }
    return true;
  }

  _syncScheduleActivity(run, status, now = Date.now(), { taskId = null } = {}) {
    if (!run?.schedule_id || typeof this.store.recordScheduleTaskActivity !== "function") return;
    // 只允许最新一轮定时协作流更新 schedule 头部状态；重试或收口已被新轮次取代的旧轮次时，不得覆盖当前结果。
    if (!this._isLatestScheduleWorkflowRun(run)) return;
    const durationMs = run.created_at ? Math.max(0, Number(now) - Number(run.created_at)) : undefined;
    if (status === "completed") {
      this.store.recordScheduleTaskActivity("__hub__", run.schedule_id, {
        ...(taskId ? { taskId } : {}),
        outcome: "completed",
        durationMs,
        clearAlert: true,
        contextId: run.context_id,
        now,
      });
    } else if (status === "paused_error" || status === "canceled") {
      this.store.recordScheduleTaskActivity("__hub__", run.schedule_id, {
        ...(taskId ? { taskId } : {}),
        outcome: "failed",
        contextId: run.context_id,
        now,
      });
    } else if (status === "waiting_confirm" || status === "running") {
      this.store.recordScheduleTaskActivity("__hub__", run.schedule_id, {
        ...(taskId ? { taskId } : {}),
        outcome: null,
        contextId: run.context_id,
        now,
      });
    }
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

  _validateTargets(agentIds, { model = "", thinkingLevel = "", workspace = "", stepLabel = "", overrideSource = "step" } = {}) {
    const ids = [
      ...new Set(
        (Array.isArray(agentIds) ? agentIds : [agentIds]).map((x) => String(x || "").trim()).filter(Boolean)
      ),
    ];
    const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
    if (!ids.length) {
      throw makeHttpError(`${stepPrefix}每个步骤至少需要指定 1 位执行 Agent`, 400, "missing_step_agents");
    }
    for (const id of ids) {
      const ag = this.store.getAgent(id);
      if (!ag) throw makeHttpError(`${stepPrefix}目标 Agent 不存在: ${id}`, 404, "agent_not_found");
      if (ag.kind === "controller") throw makeHttpError(`${stepPrefix}控制端不可作为执行 Agent: ${ag.name || id}`, 400, "controller_cannot_receive_tasks");
      if (!ag.enabled) throw makeHttpError(`${stepPrefix}目标 Agent 已暂停: ${ag.name || id}`, 409, "agent_paused");
      if (ag.device_id) {
        const dev = this.store.getDevice(ag.device_id);
        if (dev && !dev.enabled) {
          throw makeHttpError(`${stepPrefix}目标设备已暂停: ${dev.name || dev.id}`, 409, "device_paused");
        }
      }
      const resolved = resolveEffectiveDispatchConfig(ag, { model, thinkingLevel, overrideSource });
      assertAgentAcceptsDispatch(ag, {
        model: resolved.effective_model,
        thinkingLevel: resolved.effective_thinking,
        workspace,
        stepLabel,
        modelSource: resolved.model_source,
      });
    }
    return ids;
  }

  _agentDisplayName(agentId) {
    const ag = this.store.getAgent(agentId);
    if (!ag) return String(agentId);
    return ag.device_id ? `${ag.name}` : ag.name || String(agentId);
  }

  // 安全收集可向下一步交接的附件：严格阻断 Worker 回执夹带异上下文文件或未授权外部 URI。
  _collectValidTaskAttachments(tasks = [], { contextId = "", allowedInitFileIds = new Set() } = {}) {
    const valid = [];
    const trustedIds = new Set();
    const dropped = [];
    const missingHandoffNames = [];
    const expiredAttachmentNames = [];
    const seen = new Set();

    for (const t of tasks) {
      if (!t) continue;
      const inputHubIdsOnTask = new Set();

      for (const att of t.attachments || []) {
        if (!att) continue;
        const fid = extractHubFileId(att);
        const name = attachmentDisplayName(att, fid || "attachment");
        const key = fid ? `hub:${fid}` : String(att?.uri || att?.url || att?.name || JSON.stringify(att));
        if (fid) inputHubIdsOnTask.add(fid);
        if (!key || seen.has(key)) continue;

        if (fid) {
          const meta = this.store.getFileMeta(fid);
          if (!meta) {
            if (isHandoffFilename(name)) missingHandoffNames.push(name);
            else expiredAttachmentNames.push(name);
            dropped.push(name);
            continue;
          }
          seen.add(key);
          trustedIds.add(meta.id);
          valid.push({
            id: meta.id,
            uri: meta.uri,
            name: (typeof att === "object" && att?.name) || meta.name,
            mime: meta.mime,
            size: meta.size,
            sha256: meta.sha256,
            download_path: `/api/v1/files/${meta.id}`,
          });
        } else {
          seen.add(key);
          valid.push(att);
        }
      }

      for (const att of t.receipt?.attachments || []) {
        if (!att) continue;
        const fid = extractHubFileId(att);
        const name = attachmentDisplayName(att, fid || "external");
        // 回执中的非 Hub 外部链接一律不向下游自动透传，避免不可控外部链接注入
        if (!fid) {
          dropped.push(name);
          continue;
        }
        const key = `hub:${fid}`;
        if (seen.has(key)) continue;

        const meta = this.store.getFileMeta(fid);
        if (!meta) {
          dropped.push(name);
          continue;
        }

        const fromTaskInput = inputHubIdsOnTask.has(fid) || allowedInitFileIds.has(fid);
        if (!fromTaskInput) {
          const ownedByWorker = Boolean(
            meta.owner_node &&
              (meta.owner_node === t.to_agent_id ||
                deviceOwnsAgent(this.store, meta.owner_node, t.to_agent_id))
          );
          const linked = typeof this.store.listFileLinkedTasks === "function"
            ? this.store.listFileLinkedTasks(fid)
            : [];
          const directlyLinkedToTask = linked.some((lt) => lt.id === t.id);
          if (!ownedByWorker && !directlyLinkedToTask) {
            dropped.push(name);
            continue;
          }
          if (contextId && linked.some((lt) => lt.context_id && lt.context_id !== contextId)) {
            dropped.push(name);
            continue;
          }
        }

        seen.add(key);
        trustedIds.add(meta.id);
        valid.push({
          id: meta.id,
          uri: meta.uri,
          name: (typeof att === "object" && att?.name) || meta.name,
          mime: meta.mime,
          size: meta.size,
          sha256: meta.sha256,
          download_path: `/api/v1/files/${meta.id}`,
        });
      }
    }

    return { valid, trustedIds, dropped, missingHandoffNames, expiredAttachmentNames };
  }

  _formatTasksOutput(tasks, { maxPerTask = 16000 } = {}) {
    const validTasks = tasks.filter((t) => t && t.state === "completed" && evaluateReceiptQuality(t) !== "empty");
    const parts = [];
    for (const t of validTasks) {
      const raw = String(t.receipt?.text || t.receipt?.summary || "").trim();
      const body = raw.length > maxPerTask ? `${raw.slice(0, maxPerTask)}\n...(内容较长已节选)` : raw;
      const label = this._agentDisplayName(t.to_agent_id);
      if (validTasks.length <= 1) {
        if (body) parts.push(body);
      } else {
        parts.push(`### 来自「${label}」(${t.to_agent_id}) 的结果\n${body || "(无正文)"}`);
      }
    }
    return parts.join("\n\n");
  }

  _buildHandoffPackage({ handoffText, filename, contextId, sourceTaskId = null, trustedIds = null }) {
    const text = String(handoffText || "").trim();
    if (!text) return { inlineText: "", extraAttachment: null, createdFileId: null };
    if (text.length <= HANDOFF_INLINE_LIMIT || !this.fileStore) {
      return { inlineText: text, extraAttachment: null, createdFileId: null };
    }

    const buf = Buffer.from(text, "utf8");
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    let meta =
      typeof this.fileStore.findBySha256AndTask === "function"
        ? this.fileStore.findBySha256AndTask({ sha256, name: filename, taskId: sourceTaskId })
        : null;
    let createdFileId = null;

    if (!meta) {
      meta = this.fileStore.put({
        buffer: buf,
        name: filename,
        mime: "text/markdown",
        ownerNode: "hub",
        taskId: sourceTaskId,
        ttlMs: HANDOFF_TTL_MS,
      });
      createdFileId = meta.id;
    }

    if (trustedIds instanceof Set) trustedIds.add(meta.id);
    const extraAttachment = {
      id: meta.id,
      uri: meta.uri,
      name: meta.name,
      mime: meta.mime,
      size: meta.size,
      sha256: meta.sha256,
      download_path: `/api/v1/files/${meta.id}`,
    };
    const inlineText =
      `${text.slice(0, HANDOFF_PREVIEW_LEN)}\n\n` +
      `> 完整交接材料共 ${text.length} 字，已自动保存为附件「${meta.name}」(${meta.uri})，请先读取该附件获取全部细节。`;
    void contextId;
    return { inlineText, extraAttachment, createdFileId };
  }

  _buildStepInput(run, stepIndex, { confirmNote = "", feedback = "", reviewTasks = [] } = {}) {
    const steps = run.steps || [];
    const step = steps[stepIndex];
    const totalSteps = steps.length;
    const sections = [];

    const goal = String(run.goal_text || "").trim();
    const instr = String(step?.instruction || "").trim();
    const isCleanSingleStep =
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
      sections.push(`【退回修改意见】\n${feedback}`);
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

    const extraAttachments = [];
    const trustedFileIds = new Set(allowedInitFileIds);
    const createdFileIds = [];

    const prevState = stepIndex > 0 ? run.step_states?.[stepIndex - 1] : null;
    if (prevState && Array.isArray(prevState.skipped_failed) && prevState.skipped_failed.length) {
      const skippedDesc = prevState.skipped_failed
        .map((x) => `${x.name || this._agentDisplayName(x.agent_id)} (${x.agent_id})`)
        .join("、");
      sections.push(
        `【注意：上一步有节点失败并已跳过】\n以下节点未能完成产出，未包含在下文交接材料中，请在当前步骤中予以核对或说明：${skippedDesc}`
      );
    }

    if (prevState && Array.isArray(prevState.task_ids) && prevState.task_ids.length) {
      const prevTasks = prevState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
      const prevOutput = this._formatTasksOutput(prevTasks, { maxPerTask: 20000 });
      const attRes = this._collectValidTaskAttachments(prevTasks, {
        contextId: run.context_id,
        allowedInitFileIds,
      });
      if (attRes.missingHandoffNames.length) {
        throw makeHttpError(
          `上一步交接附件已丢失或过期（${attRes.missingHandoffNames.join("、")}），请重试上一步或重新生成`,
          409,
          "handoff_file_missing"
        );
      }
      expiredNames.push(...attRes.expiredAttachmentNames);
      for (const id of attRes.trustedIds) trustedFileIds.add(id);
      extraAttachments.push(...attRes.valid);

      if (prevOutput) {
        const pkg = this._buildHandoffPackage({
          handoffText: prevOutput,
          filename: `step_${stepIndex}_handoff.md`,
          contextId: run.context_id,
          sourceTaskId: prevTasks[0]?.id || null,
          trustedIds: trustedFileIds,
        });
        if (pkg.createdFileId) createdFileIds.push(pkg.createdFileId);
        if (pkg.extraAttachment) extraAttachments.push(pkg.extraAttachment);
        sections.push(`【上一步（${prevState.name}）完整产出】\n${pkg.inlineText}`);
      }
    }

    if (Array.isArray(reviewTasks) && reviewTasks.length) {
      const reviewOutput = this._formatTasksOutput(reviewTasks, { maxPerTask: 12000 });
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
        const pkg = this._buildHandoffPackage({
          handoffText: reviewOutput,
          filename: `review_feedback_${Date.now().toString(36)}.md`,
          contextId: run.context_id,
          sourceTaskId: reviewTasks[0]?.id || null,
          trustedIds: trustedFileIds,
        });
        if (pkg.createdFileId) createdFileIds.push(pkg.createdFileId);
        if (pkg.extraAttachment) extraAttachments.push(pkg.extraAttachment);
        sections.push(`【检查 / 验收环节反馈详情】\n${pkg.inlineText}`);
      }
    }

    if (expiredNames.length) {
      sections.push(`> 注意：以下历史附件已过期无法附带：${[...new Set(expiredNames)].join("、")}`);
    }

    if (step?.gate === true && stepIndex < totalSteps - 1) {
      sections.push(
        [
          "【检查关卡 · 必须明确给出流向判定】",
          "- 需要继续后续步骤：回执 `flow_action=\"continue\"`（纯文本 CLI 在回复最后单独一行写 `[A2A_FLOW: CONTINUE]`）",
          "- 无需继续、直接结束本轮：回执 `flow_action=\"stop\"`（纯文本 CLI 在回复最后单独一行写 `[A2A_FLOW: STOP]`），并在 `summary` 写明原因",
          "- 未明确表态时，中台将默认拦截后续步骤并告警。",
        ].join("\n")
      );
    }

    const seen = new Set();
    const mergedAttachments = [];
    for (const att of [...baseAttachments, ...extraAttachments]) {
      const fid = extractHubFileId(att);
      const key = fid
        ? `hub:${fid}`
        : typeof att === "string"
          ? `str:${att.trim()}`
          : String(att?.uri || att?.url || att?.name || JSON.stringify(att || {}));
      if (!key || seen.has(key)) continue;
      if (fid && !this.store.getFileMeta(fid)) continue;
      seen.add(key);
      mergedAttachments.push(att);
    }

    return {
      inputText: sections.join("\n\n"),
      attachments: mergedAttachments,
      trustedFileIds,
      createdFileIds,
    };
  }

  _dispatchStep(run, stepIndex, { confirmNote = "", feedback = "", reviewTasks = [] } = {}) {
    const step = run.steps?.[stepIndex];
    if (!step) throw makeHttpError(`步骤索引越界: ${stepIndex}`, 400, "invalid_step_index");
    const createdHandoffIds = [];

    try {
      return this.store.transaction(() => {
        const targets = this._validateTargets(step.agents, {
          model: String(step.model || "").trim(),
          thinkingLevel: step.thinking_level || "",
          workspace: step.workspace || "",
          stepLabel: `第 ${stepIndex + 1} 步（${step.name}）`,
        });
        const { inputText, attachments, trustedFileIds, createdFileIds } = this._buildStepInput(run, stepIndex, {
          confirmNote,
          feedback,
          reviewTasks,
        });
        createdHandoffIds.push(...createdFileIds);

        const stepStates = [...(run.step_states || [])];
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
        const stepTitlePrefix = run.title ? `${run.title} · ` : "";
        const stepTitle = `${stepTitlePrefix}${step.name}${nextRound > 1 ? ` (第${nextRound}轮)` : ""}`;

        const dispatched = this.taskService.dispatchTasks({
          fromNode: run.from_node || "owner",
          to: targets,
          title: stepTitle,
          inputText,
          params: step.params || {},
          attachments,
          actor: this._stepActorFromRun(run),
          trustedFileIds,
          model: step.model || "",
          thinkingLevel: step.thinking_level || "",
          workspace: step.workspace || "",
          priority: step.priority || 5,
          ...(step.timeout_sec !== undefined ? { timeoutSec: step.timeout_sec } : {}),
          ...(step.max_retries !== undefined ? { maxRetries: step.max_retries } : {}),
          contextId: run.context_id,
          runId: run.id,
          stepIndex,
          source: "workflow",
          scheduleId: run.schedule_id || null,
          touchScheduleRunAt: stepIndex === 0,
        });

        const newIds = dispatched.tasks.map((t) => t.id);
        const prevAll = Array.isArray(curState.all_task_ids) ? curState.all_task_ids : [];
        const now = Date.now();
        stepStates[stepIndex] = {
          ...curState,
          status: "running",
          round: nextRound,
          task_ids: newIds,
          all_task_ids: [...prevAll, ...newIds],
          ...(confirmNote ? { confirm_note: confirmNote } : {}),
          ...(feedback ? { feedback } : {}),
          summary: "",
          skipped_failed: [],
          gate_blocked: false,
          flow_action: "",
          skip_reason: "",
          error: "",
          started_at: now,
          completed_at: null,
        };

        const updatedRun = this.store.updateWorkflowRun(run.id, {
          status: "running",
          current_step_index: stepIndex,
          step_states: stepStates,
          error_message: null,
          completed_at: null,
        });
        if (!updatedRun) {
          throw makeHttpError(`更新协作步骤状态失败: ${run.id}`, 500, "workflow_update_failed");
        }
        this._syncScheduleActivity(updatedRun, "running", now);

        return { run: updatedRun, tasks: dispatched.tasks };
      });
    } catch (err) {
      // SAVEPOINT 回滚数据库写入的同时，清理本次新落盘的交接 .md 文件，避免产生磁盘孤儿
      for (const fid of createdHandoffIds) {
        try {
          this.fileStore?.delete(fid);
        } catch {}
      }
      throw err;
    }
  }

  startRun({
    fromNode = "owner",
    playbookId = null,
    title = "",
    goalText = "",
    steps = null,
    stepAgents = {},
    skipSteps = [],
    instructionOverrides = null,
    confirmOverrides = null,
    skipConfirm = false,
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
  } = {}) {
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
      let playbook = null;
      if (playbookId) {
        playbook = this.store.getPlaybook(playbookId);
        if (!playbook) {
          throw makeHttpError(`协作模板不存在: ${playbookId}`, 404, "playbook_not_found");
        }
      }

      const rawSteps = Array.isArray(steps) && steps.length ? steps : playbook?.steps || [];
      const normalized = normalizePlaybookSteps(rawSteps);
      const skipSet = new Set(
        (Array.isArray(skipSteps) ? skipSteps : []).map((x) => String(x || "").trim()).filter(Boolean)
      );

      const safePriority = Math.min(Math.max(Number(priority || 5), 1), 10);
      const activeSteps = [];
      for (let i = 0; i < normalized.length; i++) {
        const st = normalized[i];
        if (skipSet.has(st.key) || skipSet.has(String(i))) continue;
        const overrideAgents = stepAgents?.[st.key] ?? stepAgents?.[String(i)];
        const rawAgents =
          overrideAgents !== undefined
            ? Array.isArray(overrideAgents)
              ? overrideAgents
              : [overrideAgents]
            : st.default_agents;
        const rawParams = st.params && typeof st.params === "object" ? st.params : {};
        const forbidden = controlKeysIn(rawParams);
        if (forbidden.length) {
          throw makeHttpError(`步骤参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
        }
        const rawAgentsList = Array.isArray(rawAgents) ? rawAgents : rawAgents ? [rawAgents] : [];
        const dedupAgents = [...new Set(rawAgentsList.map((x) => String(x || "").trim()).filter(Boolean))];
        const effTimeoutSec = st.timeout_sec !== undefined ? st.timeout_sec : timeoutSec;
        const effMaxRetries = st.max_retries !== undefined ? st.max_retries : maxRetries;
        const overrideInstr = instructionOverrides?.[st.key] ?? instructionOverrides?.[String(i)];
        const effInstruction =
          overrideInstr !== undefined && overrideInstr !== null && String(overrideInstr).trim() !== ""
            ? String(overrideInstr).trim()
            : st.instruction;
        const overrideConfirm = confirmOverrides?.[st.key] ?? confirmOverrides?.[String(i)];
        const effConfirmAfter =
          overrideConfirm !== undefined
            ? Boolean(overrideConfirm)
            : skipConfirm
              ? false
              : Boolean(st.confirm_after);
        activeSteps.push({
          ...st,
          instruction: effInstruction,
          confirm_after: effConfirmAfter,
          agents: dedupAgents,
          mode: dedupAgents.length > 1 ? "parallel" : st.mode,
          model: String(st.model || "").trim(),
          thinking_level: st.thinking_level || defaultThinking,
          ...(st.workspace || defaultWorkspace ? { workspace: st.workspace || defaultWorkspace } : {}),
          priority: safePriority,
          ...(effTimeoutSec !== undefined ? { timeout_sec: effTimeoutSec } : {}),
          ...(effMaxRetries !== undefined ? { max_retries: effMaxRetries } : {}),
          params: rawParams,
        });
      }

      if (!activeSteps.length) {
        throw makeHttpError("请至少保留 1 个待执行的协作步骤", 400, "no_active_steps");
      }

      // 整轮起点 Fail-Closed 全步预检：在步骤 0 落库前校验每一步（含执行步与收尾步），任一步不合法立即报错
      for (let idx = 0; idx < activeSteps.length; idx++) {
        const st = activeSteps[idx];
        const validTargets = this._validateTargets(st.agents, {
          model: String(st.model || "").trim(),
          thinkingLevel: st.thinking_level || "",
          workspace: st.workspace || "",
          stepLabel: `第 ${idx + 1} 步（${st.name}）`,
        });
        st.agents = validTargets;
        st.mode = validTargets.length > 1 ? "parallel" : st.mode;
      }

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
      const runTitle =
        String(title || "").trim() || (playbook ? `${playbook.name}：${goal.slice(0, 48)}` : goal.slice(0, 64));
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
        playbook_id: playbook?.id || null,
        playbook_name: playbook?.name || "",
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

      const first = this._dispatchStep(created, 0);
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.started",
        seq,
        runId: first.run.id,
        contextId: first.run.context_id,
        fromNode: first.run.from_node,
        title: first.run.title,
        playbookId: first.run.playbook_id,
        playbookName: first.run.playbook_name,
      });

      return {
        workflow_run: first.run,
        context_id: first.run.context_id,
        tasks: first.tasks,
      };
    });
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
    title = "",
    inputText = "",
    params = {},
    attachments = [],
    actor = null,
    contextId = "",
    scheduleId = null,
    skipConfirm = false,
    priority = 5,
    model = "",
    thinkingLevel = "",
    thinking_level = "",
    workspace = "",
    timeoutSec = undefined,
    maxRetries = undefined,
  } = {}) {
    const targets = [
      ...new Set((Array.isArray(to) ? to : to ? [to] : []).map((x) => String(x || "").trim()).filter(Boolean)),
    ];
    const sumId = String(summarizeBy || "").trim();
    if (!targets.length) throw makeHttpError("请至少指定 1 位执行 Agent", 400, "missing_target");
    if (!sumId) throw makeHttpError("请指定负责综合汇总的 Agent (summarize_by)", 400, "missing_summarizer");

    const normThinking = normalizeThinkingLevel(
      thinkingLevel !== "" ? thinkingLevel : thinking_level,
      { strict: true }
    );
    const normWorkspace = validateWorkspaceName(workspace);
    if (!isValidModelInput(model)) {
      throw makeHttpError(`非法模型参数: ${String(model).slice(0, 40)}`, 400, "invalid_model");
    }
    const effSumModel = String(summarizeModel || summarize_model || "").trim();
    if (!isValidModelInput(effSumModel)) {
      throw makeHttpError(`非法模型参数: ${String(effSumModel).slice(0, 40)}`, 400, "invalid_model");
    }
    const rawSumThinking = summarizeThinkingLevel !== "" ? summarizeThinkingLevel : summarize_thinking_level;
    const normSumThinking = normalizeThinkingLevel(rawSumThinking, { strict: true });

    const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    const forbidden = controlKeysIn(safeParams);
    if (forbidden.length) {
      throw makeHttpError(`任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
    }

    const goal = String(inputText || "").trim() || String(title || "").trim();
    const sumInstr =
      String(summarizePrompt || "").trim() ||
      "请汇总上一步所有 Agent 的调研/执行结果与附件，进行对比去重与交叉核对，输出一份条理清晰的最终结论。";

    const steps = [
      {
        key: "parallel",
        name: targets.length > 1 ? "多方并行执行" : "执行任务",
        mode: targets.length > 1 ? "parallel" : "single",
        instruction: goal,
        agents: targets,
        confirm_after: false,
        optional: false,
        model: String(model || "").trim(),
        thinking_level: normThinking,
        ...(normWorkspace ? { workspace: normWorkspace } : {}),
        ...(Object.keys(safeParams).length ? { params: safeParams } : {}),
      },
      {
        key: "summarize",
        name: "综合汇总结论",
        mode: "single",
        instruction: sumInstr,
        agents: [sumId],
        confirm_after: false,
        optional: false,
        ...(effSumModel ? { model: effSumModel } : {}),
        thinking_level: normSumThinking || normThinking,
      },
    ];

    return this.startRun({
      fromNode,
      title: String(title || "").trim() || goal.slice(0, 64),
      goalText: goal,
      steps,
      attachments,
      actor,
      contextId,
      scheduleId,
      skipConfirm,
      priority,
      thinkingLevel: normThinking,
      timeoutSec,
      maxRetries,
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
    const normThinking = normalizeThinkingLevel(
      thinkingLevel !== "" ? thinkingLevel : thinking_level,
      { strict: true }
    );
    const normWorkspace = validateWorkspaceName(workspace);
    if (!isValidModelInput(model)) {
      throw makeHttpError(`非法模型参数: ${String(model).slice(0, 40)}`, 400, "invalid_model");
    }
    let createdHandoffId = null;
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
          model: String(model || "").trim(),
          thinkingLevel: normThinking,
          workspace: normWorkspace,
          ...(sumIdPreview ? { stepLabel: "第 1 步（多方并行接力）", overrideSource: "step" } : { overrideSource: "dispatch" }),
        });
        if (sumIdPreview) {
          this._validateTargets([sumIdPreview], {
            thinkingLevel: normThinking,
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

        const srcOutput = String(srcTask.receipt?.text || srcTask.receipt?.summary || srcTask.error_message || "").trim();
        const pkg = this._buildHandoffPackage({
          handoffText: srcOutput,
          filename: `handoff_${srcTask.id}.md`,
          contextId: srcTask.context_id,
          sourceTaskId: srcTask.id,
          trustedIds: trustedFileIds,
        });
        createdHandoffId = pkg.createdFileId || null;

        const seen = new Set();
        const mergedAtts = [];
        for (const att of [...srcAtts, ...(pkg.extraAttachment ? [pkg.extraAttachment] : []), ...callerAtts]) {
          const fid = extractHubFileId(att);
          const key = fid ? `hub:${fid}` : String(att?.uri || att?.url || att?.name || JSON.stringify(att));
          if (!key || seen.has(key)) continue;
          seen.add(key);
          mergedAtts.push(att);
        }

        const srcAgentName = this._agentDisplayName(srcTask.to_agent_id);
        const instr = String(instruction || "").trim();
        const sections = [];
        sections.push(`【接力来源】上一步由「${srcAgentName}」(${srcTask.to_agent_id}) 完成的任务「${srcTask.title || srcTask.id}」`);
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
        const relayTitle = String(title || "").trim() || `接力：${srcTask.title || srcTask.id}`;

        const sumId = String(summarizeBy || "").trim();
        if (sumId) {
          if (targets.length < 2) {
            throw makeHttpError("使用 summarize_by 自动汇总至少需要 2 位执行 Agent", 400, "summarize_requires_multiple_targets");
          }
          // 多人接力 + 自动汇总时直接建 run 并复用已通过权鉴的附件集合
          const sumSteps = [
            {
              key: "parallel",
              name: "多方并行接力",
              mode: "parallel",
              instruction: combinedInput,
              agents: targets,
              confirm_after: false,
              optional: false,
              model: String(model || "").trim(),
              thinking_level: normThinking,
              ...(normWorkspace ? { workspace: normWorkspace } : {}),
            },
            {
              key: "summarize",
              name: "综合汇总结论",
              mode: "single",
              instruction:
                String(summarizePrompt || "").trim() ||
                "请汇总上一步所有 Agent 的接力结果与附件，对比去重并给出最终结论。",
              agents: [sumId],
              confirm_after: false,
              optional: false,
              thinking_level: normThinking,
            },
          ];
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
            playbookId: null,
            playbookName: "",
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
      // 事务回滚时一并清理本次新建的接力交接 .md，防止磁盘遗留孤儿文件
      if (createdHandoffId) {
        try {
          this.fileStore?.delete(createdHandoffId);
        } catch {}
      }
      throw err;
    }
  }

  _completeEarlyStop(run, stepIdx, stepStates, stopTasks, stepSummary, { skippedFailed = null, now = Date.now() } = {}) {
    const totalSteps = Array.isArray(run.steps) ? run.steps.length : 0;
    const stepDef = run.steps?.[stepIdx];
    const curState = stepStates[stepIdx] || {};
    const reason = stopTasks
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
    const skipReason = (reason
      ? `第 ${stepIdx + 1} 步「${stepLabel}」判定无需继续：${reason}`
      : `第 ${stepIdx + 1} 步「${stepLabel}」判定无需继续`
    ).slice(0, 240);

    stepStates[stepIdx] = {
      ...curState,
      status: "completed",
      flow_action: "stop",
      gate_blocked: false,
      ...(Array.isArray(skippedFailed) ? { skipped_failed: skippedFailed } : {}),
      summary: stepSummary,
      error: "",
      completed_at: now,
    };
    for (let i = stepIdx + 1; i < totalSteps; i++) {
      stepStates[i] = {
        ...stepStates[i],
        status: "skipped",
        skip_reason: skipReason,
        error: "",
        completed_at: now,
      };
    }
    const finished = this.store.updateWorkflowRun(run.id, {
      status: "completed",
      step_states: stepStates,
      final_summary: stepSummary,
      error_message: null,
      completed_at: now,
    });
    this._syncScheduleActivity(finished, "completed", now);
    const seq = this.store.nextSeq();
    this.store.emitChange({
      type: "workflow.completed",
      seq,
      runId: finished.id,
      contextId: finished.context_id,
      fromNode: finished.from_node,
      title: finished.title,
      summary: stepSummary.slice(0, 240),
      early_stopped: true,
    });
    return { run: finished, tasks: [] };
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
    const paused = this.store.updateWorkflowRun(run.id, {
      status: "paused_error",
      ...(currentStepIndex !== undefined ? { current_step_index: currentStepIndex } : {}),
      step_states: stepStates,
      error_message: errMsg,
    });
    if (!paused) return null;
    this._syncScheduleActivity(paused, "paused_error");
    const seq = this.store.nextSeq();
    this.store.emitChange({
      type: "workflow.paused_error",
      seq,
      runId: paused.id,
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
    });
    return paused;
  }

  _advanceOrComplete(run, { confirmNote = "" } = {}) {
    const nextIdx = Number(run.current_step_index ?? 0) + 1;
    const steps = run.steps || [];
    if (nextIdx >= steps.length) {
      const curIdx = Number(run.current_step_index ?? 0);
      const lastState = run.step_states?.[curIdx];
      const lastTasks = (lastState?.task_ids || []).map((id) => this.store.getTask(id)).filter(Boolean);
      let finalSummary = this._formatTasksOutput(lastTasks, { maxPerTask: 16000 }) || lastState?.summary || "";
      if (Array.isArray(lastState?.skipped_failed) && lastState.skipped_failed.length) {
        const skippedList = lastState.skipped_failed
          .map((x) => `${x.name || this._agentDisplayName(x.agent_id)} (${x.agent_id})`)
          .join("、");
        finalSummary = `${finalSummary}\n\n> 注：本步存在跳过未完成的节点（${skippedList}）。`.trim();
      }
      const now = Date.now();
      const finished = this.store.updateWorkflowRun(run.id, {
        status: "completed",
        final_summary: finalSummary,
        error_message: null,
        completed_at: now,
      });
      this._syncScheduleActivity(finished, "completed", now);
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.completed",
        seq,
        runId: finished.id,
        contextId: finished.context_id,
        fromNode: finished.from_node,
        title: finished.title,
        summary: finalSummary.slice(0, 240),
      });
      return { run: finished, tasks: [] };
    }

    try {
      return this._dispatchStep(run, nextIdx, { confirmNote });
    } catch (err) {
      // 下一步目标 Agent 中途被暂停/删除或交接文件缺失时，绝不回滚上一步的完成态，而是优雅停在 paused_error 等待处理
      const errMsg = err?.message || String(err);
      const paused = this._pauseRunWithError(run, nextIdx, errMsg, {
        currentStepIndex: nextIdx,
        stepNameFallback: steps[nextIdx]?.name || `第 ${nextIdx + 1} 步`,
      });
      return { run: paused, tasks: [] };
    }
  }

  handleTaskHook(eventType, payload) {
    try {
      if (eventType === "task.retried") {
        this.onTaskRetried(payload);
        return;
      }
      this.onTaskStateChanged(eventType, payload);
    } catch (err) {
      // 兜底：绝不向 TaskService 提交外抛出未捕获异常；尽量把对应 run 置为 paused_error 便于机主处理
      const task = eventType === "task.retried" ? payload?.oldTask || payload?.newTask : payload;
      if (task?.run_id) {
        try {
          const run = this.store.getWorkflowRun(task.run_id);
          if (run && run.status === "running") {
            const idx = Number(run.current_step_index ?? 0);
            this._pauseRunWithError(run, idx, err?.message || String(err));
          }
        } catch {}
      }
    }
  }

  // 启动或周期巡检对账：若因意外中断导致 running 流程当前步任务已全部终态却未推进，自动补推进；若任务被物理删除缺失则转入 paused_error。
  _pauseMissingTasksIfNeeded(runId) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run || run.status !== "running") return false;
      const stepIdx = Number(run.current_step_index ?? 0);
      const curState = run.step_states?.[stepIdx];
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
    const running = this.store.listWorkflowRuns({ status: "running", limit: 200 });
    let advanced = 0;
    for (const run of running) {
      try {
        const stepIdx = Number(run.current_step_index ?? 0);
        const curState = run.step_states?.[stepIdx];
        const taskIds = Array.isArray(curState?.task_ids) ? curState.task_ids : [];
        if (!taskIds.length) continue;
        const stepTasks = taskIds.map((id) => this.store.getTask(id)).filter(Boolean);
        if (stepTasks.every((t) => TERMINAL_STATES.has(t.state))) {
          if (stepTasks.length < taskIds.length) {
            if (this._pauseMissingTasksIfNeeded(run.id)) advanced++;
            continue;
          }
          if (stepTasks.length > 0) {
            this.handleTaskHook("reconcile", stepTasks[stepTasks.length - 1]);
            advanced++;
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
      if (Number(stepIdx) !== Number(run.current_step_index ?? 0)) return;
      const stepStates = [...(run.step_states || [])];
      const st = stepStates[stepIdx];
      if (!st || !Array.isArray(st.task_ids) || !st.task_ids.includes(oldTask.id)) return;

      const nextIds = st.task_ids.map((id) => (id === oldTask.id ? newTask.id : id));
      const nextAll = [...(st.all_task_ids || []), newTask.id];
      const isCurPaused = run.status === "paused_error" && Number(run.current_step_index) === Number(stepIdx);
      stepStates[stepIdx] = {
        ...st,
        task_ids: nextIds,
        all_task_ids: nextAll,
        ...(isCurPaused ? { status: "running", gate_blocked: false, error: "" } : {}),
      };
      const updatedRun = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        ...(isCurPaused ? { status: "running", error_message: null } : {}),
      });
      if (isCurPaused && updatedRun) {
        this._syncScheduleActivity(updatedRun, "running", Date.now(), { taskId: newTask.id });
      }
    });
  }

  onTaskStateChanged(_eventType, task) {
    if (!task?.run_id) return;
    this.store.transaction(() => {
      const run = this.store.getWorkflowRun(task.run_id);
      if (!run || run.status !== "running") return;
      const stepIdx = Number(run.current_step_index ?? 0);
      if (task.step_index !== stepIdx) return;

      const stepStates = [...(run.step_states || [])];
      const curState = stepStates[stepIdx];
      if (!curState || !Array.isArray(curState.task_ids) || !curState.task_ids.includes(task.id)) return;

      const stepTasks = curState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
      const missingCount = curState.task_ids.length - stepTasks.length;
      if (stepTasks.some((t) => !TERMINAL_STATES.has(t.state))) return;
      if (missingCount > 0) {
        this._pauseMissingTasksIfNeeded(run.id);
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
      const totalSteps = Array.isArray(run.steps) ? run.steps.length : 0;
      const now = Date.now();
      let stepFlowAction = "";

      if (stepIdx < totalSteps - 1) {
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

      if (stepDef?.confirm_after) {
        stepStates[stepIdx] = {
          ...curState,
          status: "waiting_confirm",
          gate_blocked: false,
          ...(stepFlowAction ? { flow_action: stepFlowAction } : {}),
          summary: stepSummary,
          error: "",
          completed_at: now,
        };
        const waiting = this.store.updateWorkflowRun(run.id, {
          status: "waiting_confirm",
          step_states: stepStates,
          error_message: null,
        });
        this._syncScheduleActivity(waiting, "waiting_confirm", now);
        const seq = this.store.nextSeq();
        this.store.emitChange({
          type: "workflow.confirm_required",
          seq,
          runId: waiting.id,
          contextId: waiting.context_id,
          fromNode: waiting.from_node,
          stepIndex: stepIdx,
          stepName: curState.name,
          title: waiting.title,
          summary: stepSummary.slice(0, 240),
        });
        return;
      }

      stepStates[stepIdx] = {
        ...curState,
        status: "completed",
        gate_blocked: false,
        ...(stepFlowAction ? { flow_action: stepFlowAction } : {}),
        summary: stepSummary,
        error: "",
        completed_at: now,
      };
      const updatedRun = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        error_message: null,
      });
      this._advanceOrComplete(updatedRun);
    });
  }

  confirmStep(runId, { note = "" } = {}) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status !== "waiting_confirm") {
        throw makeHttpError(`当前状态 (${run.status}) 无需确认`, 409, "invalid_state");
      }
      const stepIdx = Number(run.current_step_index ?? 0);
      const stepStates = [...(run.step_states || [])];
      if (stepStates[stepIdx]?.status !== "waiting_confirm") {
        throw makeHttpError(`第 ${stepIdx + 1} 步当前状态异常 (${stepStates[stepIdx]?.status})，不可确认通过`, 409, "invalid_step_state");
      }
      stepStates[stepIdx] = {
        ...stepStates[stepIdx],
        status: "completed",
        confirm_note: String(note || "").trim(),
        completed_at: stepStates[stepIdx].completed_at || Date.now(),
      };
      const updated = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        error_message: null,
      });
      const res = this._advanceOrComplete(updated, { confirmNote: String(note || "").trim() });
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.confirmed",
        seq,
        runId: res.run.id,
        contextId: res.run.context_id,
        stepIndex: stepIdx,
      });
      return { workflow_run: res.run, tasks: res.tasks };
    });
  }

  sendBackStep(runId, { targetStepIndex = 0, feedback = "", agentsOverride = null, force = false } = {}) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (!["waiting_confirm", "paused_error", "completed"].includes(run.status)) {
        throw makeHttpError(`当前状态 (${run.status}) 不可退回修改`, 409, "invalid_state");
      }
      if (run.status === "completed") {
        const siblingActive = this._hasActiveWorkflowInContext(run.context_id, { excludeRunId: run.id });
        if (siblingActive) {
          throw makeHttpError("当前记录已有其他进行中的协作，不可同时唤醒已结束的旧协作", 409, "active_workflow_exists");
        }
      }

      const maxIdx = Math.min(Number(run.current_step_index ?? 0), (run.steps?.length || 1) - 1);
      const targetIdx = Math.trunc(Number(targetStepIndex));
      if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx > maxIdx) {
        throw makeHttpError("退回的目标步骤序号无效", 400, "invalid_step_index");
      }

      const curRound = Number(run.step_states?.[targetIdx]?.round || 0);
      if (!force && curRound >= MAX_STEP_ROUNDS) {
        throw makeHttpError(
          `第 ${targetIdx + 1} 步已连续执行 ${curRound} 轮（达到上限 ${MAX_STEP_ROUNDS}），请先调整方案或传 force=true 强制继续`,
          409,
          "max_rounds_exceeded"
        );
      }

      // 收集当前停驻步骤中已经完成的产出/审查结论，一并交给返工步骤（同一步返工也带上本步上一轮产出）
      const curIdx = Number(run.current_step_index ?? 0);
      const curState = run.step_states?.[curIdx];
      const reviewTasks = Array.isArray(curState?.task_ids)
        ? curState.task_ids.map((id) => this.store.getTask(id)).filter((t) => t && t.state === "completed")
        : [];

      const steps = [...(run.steps || [])];
      if (Array.isArray(agentsOverride) && agentsOverride.length) {
        const overriddenStep = steps[targetIdx] || {};
        const validAgents = this._validateTargets(agentsOverride, {
          model: String(overriddenStep.model || "").trim(),
          thinkingLevel: overriddenStep.thinking_level || "",
          workspace: overriddenStep.workspace || "",
        });
        steps[targetIdx] = {
          ...steps[targetIdx],
          agents: validAgents,
          mode: validAgents.length > 1 ? "parallel" : "single",
        };
      }

      const stepStates = [...(run.step_states || [])];
      for (let i = targetIdx + 1; i < stepStates.length; i++) {
        stepStates[i] = {
          ...stepStates[i],
          status: "pending",
          task_ids: [],
          skipped_failed: [],
          gate_blocked: false,
          flow_action: "",
          skip_reason: "",
          error: "",
          summary: "",
          completed_at: null,
        };
      }
      const nextRun = this.store.updateWorkflowRun(run.id, {
        steps,
        step_states: stepStates,
        completed_at: null,
        final_summary: "",
        error_message: null,
      });

      const fb = String(feedback || "").trim() || "请根据审核反馈进行修改并完善。";
      const dispatched = this._dispatchStep(nextRun, targetIdx, { feedback: fb, reviewTasks });
      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.sent_back",
        seq,
        runId: dispatched.run.id,
        contextId: dispatched.run.context_id,
        stepIndex: targetIdx,
      });
      return { workflow_run: dispatched.run, tasks: dispatched.tasks };
    });
  }

  retryStep(runId) {
    const res = this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status !== "paused_error") {
        throw makeHttpError(`当前状态 (${run.status}) 无需重试`, 409, "invalid_state");
      }
      const stepIdx = Number(run.current_step_index ?? 0);
      const curState = run.step_states?.[stepIdx];
      if (!curState || !Array.isArray(curState.task_ids) || curState.task_ids.length === 0) {
        const dispatched = this._dispatchStep(run, stepIdx);
        return { workflow_run: dispatched.run, tasks: dispatched.tasks, readAfterCommit: false };
      }

      const stepTasks = curState.task_ids.map((id) => this.store.getTask(id)).filter(Boolean);
      const failed = stepTasks.filter((t) => this._isFailedStepTask(t));
      if (!failed.length) {
        if (stepTasks.length < curState.task_ids.length || curState.gate_blocked === true) {
          const dispatched = this._dispatchStep(run, stepIdx);
          return { workflow_run: dispatched.run, tasks: dispatched.tasks, readAfterCommit: false };
        }
        throw makeHttpError("当前步骤没有失败的任务可重试", 409, "no_failed_tasks");
      }

      const newTasks = [];
      const actor = this._stepActorFromRun(run);
      for (const ft of failed) {
        const r = this.taskService.retryTask(ft.id, { fromNode: run.from_node || "owner", actor });
        if (r.task) newTasks.push(r.task);
      }
      return {
        workflow_run: null,
        tasks: newTasks,
        readAfterCommit: true,
      };
    });
    // taskService.retryTask 通过 afterCommit 触发 onTaskRetried，事务提交后再读一次以确保返回最新的 running 状态与 task_ids。
    return {
      workflow_run: res.readAfterCommit ? this.store.getWorkflowRun(runId) : res.workflow_run,
      tasks: res.tasks,
    };
  }

  skipFailedAndContinue(runId, { note = "", force = false } = {}) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status !== "paused_error") {
        throw makeHttpError(`当前状态 (${run.status}) 不可跳过异常继续`, 409, "invalid_state");
      }
      const stepIdx = Number(run.current_step_index ?? 0);
      const stepStates = [...(run.step_states || [])];
      const curState = stepStates[stepIdx];
      const stepTasks = (curState?.task_ids || []).map((id) => this.store.getTask(id)).filter(Boolean);
      const completedTasks = stepTasks.filter((t) => t.state === "completed" && evaluateReceiptQuality(t) !== "empty");
      const failedOrCanceled = stepTasks.filter((t) => this._isFailedStepTask(t));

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
          this.store.db.prepare("UPDATE tasks SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL").run(now, t.id);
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

      const totalSteps = Array.isArray(run.steps) ? run.steps.length : 0;
      const stopTasks = stepIdx < totalSteps - 1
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

      stepStates[stepIdx] = {
        ...curState,
        status: "completed",
        gate_blocked: false,
        summary: completedSummary || curState?.summary || "(已跳过失败步骤继续)",
        skipped_failed: skippedFailed,
        error: "",
        completed_at: now,
      };
      const updated = this.store.updateWorkflowRun(run.id, {
        step_states: stepStates,
        error_message: null,
      });
      const res = this._advanceOrComplete(updated, { confirmNote: String(note || "").trim() });
      return { workflow_run: res.run, tasks: res.tasks };
    });
  }

  cancelRun(runId, { fromNode = "owner", reason = "" } = {}) {
    return this.store.transaction(() => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) throw makeHttpError("协作流程不存在", 404, "workflow_not_found");
      if (run.status === "completed" || run.status === "canceled") {
        throw makeHttpError(`协作流程已结束 (${run.status})`, 409, "terminal_workflow");
      }
      const curIdx = Number(run.current_step_index ?? 0);
      const curIds = Array.isArray(run.step_states?.[curIdx]?.task_ids) ? run.step_states[curIdx].task_ids : [];
      const activeById = new Map();
      for (const id of curIds) {
        const t = this.store.getTask(id);
        if (t && !TERMINAL_STATES.has(t.state)) activeById.set(t.id, t);
      }
      for (const t of this.store.listTasks({ run_id: run.id, limit: 500 })) {
        if (!TERMINAL_STATES.has(t.state)) activeById.set(t.id, t);
      }

      // 先更新 workflow_run 状态，防止 task.cancel 触发的钩子误将流程标为 paused_error
      const stepStates = [...(run.step_states || [])];
      if (stepStates[curIdx] && stepStates[curIdx].status !== "completed") {
        stepStates[curIdx] = {
          ...stepStates[curIdx],
          status: "canceled",
          error: String(reason || "已终止"),
        };
      }
      const canceled = this.store.updateWorkflowRun(run.id, {
        status: "canceled",
        step_states: stepStates,
        error_message: String(reason || "已终止"),
        completed_at: Date.now(),
      });
      this._syncScheduleActivity(canceled, "canceled");

      for (const t of activeById.values()) {
        this.taskService.cancel(t.id, { fromNode, reason: reason || "协作流程已终止" });
      }

      const seq = this.store.nextSeq();
      this.store.emitChange({
        type: "workflow.canceled",
        seq,
        runId: canceled.id,
        contextId: canceled.context_id,
        fromNode: canceled.from_node,
      });
      return { workflow_run: canceled };
    });
  }
}
