// 共享编排运行时（RunRuntime）与编排原语。
// 统一 WorkflowService、CoordinatorService、TaskService 与 ScheduleService 的：
// 1) 目标派前校验（含 command_error 拦截与非机主脱敏）
// 2) 安全级联取消
// 3) Schedule 头态同步
// 4) 预算上限熔断
// 5) 基于现有 meta 表的持久化幂等 pending_advance Outbox（零新表、绝不回滚已提交任务）

import { assertAgentAcceptsDispatch, resolveEffectiveDispatchConfig } from "./capabilities.mjs";
import { makeHttpError } from "./errors.mjs";
import { serializeSchedule } from "../store/db.mjs";

export const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
export const BLOCKED_STATES = new Set(["input-required", "auth-required"]);
export const ACTIVE_WORKFLOW_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);
export const ACTIVE_COORDINATOR_STATUSES = new Set(["running", "waiting_subtasks"]);

const COORDINATOR_ORIGIN = "hub:coordinator:v1";
const COORDINATOR_ROUND_SOURCES = new Set(["coordinator", "coordinator_wakeup"]);
const COORDINATOR_SUBTASK_SOURCE = "coordinator_subtask";

export const PENDING_ADVANCE_PREFIX = "pending_advance:";
export const DEFAULT_MAX_PENDING_ADVANCES = 1000;
export const DEFAULT_PENDING_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const DEFAULT_PENDING_MAX_ATTEMPTS = 5;

function isCoordRoundTask(task) {
  return Boolean(
    task &&
    COORDINATOR_ROUND_SOURCES.has(task.source) &&
    task.params?.coordinator?.enabled === true &&
    task.params?.coordinator?._origin === COORDINATOR_ORIGIN
  );
}

function isCoordSubtask(task) {
  return Boolean(
    task &&
    task.source === COORDINATOR_SUBTASK_SOURCE &&
    task.params?._coord_subtask?.root_task_id &&
    task.params?._coord_subtask?._origin === COORDINATOR_ORIGIN
  );
}

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function storeStmt(store, sql) {
  if (typeof store?.stmt === "function") return store.stmt(sql);
  return store.db.prepare(sql);
}

// 统一按 schedule_id 查找 Hub 调度配置（供 WorkflowService 与 CoordinatorService 共享）。
export function findHubScheduleById(store, scheduleId) {
  if (!store || !scheduleId) return null;
  const sid = String(scheduleId).trim();
  if (!sid) return null;
  const direct = typeof store.getSchedule === "function" ? store.getSchedule("__hub__", sid) : null;
  if (direct && direct.driver === "hub") return direct;
  if (typeof store.stmt === "function" || store.db) {
    const row = storeStmt(
      store,
      "SELECT * FROM schedules WHERE id = ? AND driver = 'hub' ORDER BY updated_at DESC LIMIT 1"
    ).get(sid);
    return row ? serializeSchedule(row) : null;
  }
  return null;
}

// 统一目标派前校验（严格对齐 TaskService 校验顺序与脱敏边界）。
export function assertTargetDispatchable(
  store,
  agentId,
  {
    model = "",
    thinkingLevel = "",
    workspace = "",
    stepLabel = "",
    overrideSource = "dispatch",
    actor = null,
    fromNode = "owner",
    controllerErrorMessage = null,
  } = {}
) {
  const id = String(agentId || "").trim();
  const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
  const agent = store.getAgent(id);
  if (!agent) {
    throw makeHttpError(`${stepPrefix}目标 Agent 不存在: ${id}`, 404, "agent_not_found");
  }
  if (agent.kind === "controller") {
    throw makeHttpError(
      controllerErrorMessage || `${stepPrefix}控制端不可接收任务: ${agent.name || id}`,
      400,
      "controller_cannot_receive_tasks"
    );
  }
  if (!agent.enabled) {
    throw makeHttpError(`${stepPrefix}目标 Agent 已暂停: ${agent.name || id}`, 409, "agent_paused");
  }
  const cmdError = String(agent.metadata?.command_error || "").trim().slice(0, 240);
  if (cmdError) {
    const cleanFrom = String(fromNode || "owner");
    const isOwner = actor ? actor.kind === "owner" : cleanFrom === "owner";
    const detail = isOwner ? cmdError : "本地启动命令配置异常，请联系机主在所属电脑运行 ah doctor 检查修复";
    throw makeHttpError(
      `${stepPrefix}目标 Agent 配置异常，无法执行任务（${agent.name || id}）：${detail}`,
      400,
      "agent_command_invalid"
    );
  }
  if (agent.device_id) {
    const dev = store.getDevice(agent.device_id);
    if (dev && !dev.enabled) {
      throw makeHttpError(`${stepPrefix}目标设备已暂停: ${dev.name || dev.id}`, 409, "device_paused");
    }
  }
  const resolved = resolveEffectiveDispatchConfig(agent, {
    model,
    thinkingLevel,
    overrideSource,
  });
  assertAgentAcceptsDispatch(agent, {
    model: resolved.effective_model,
    thinkingLevel: resolved.effective_thinking,
    workspace,
    stepLabel,
    modelSource: resolved.model_source,
  });
  return { agent, resolved };
}

export function validateTargetsBatch(
  store,
  agentIds,
  {
    model = "",
    thinkingLevel = "",
    workspace = "",
    stepLabel = "",
    overrideSource = "step",
    actor = null,
    fromNode = "owner",
    emptyErrorMessage = "",
    emptyErrorCode = "missing_target",
    controllerErrorMessage = null,
  } = {}
) {
  const ids = [
    ...new Set(
      (Array.isArray(agentIds) ? agentIds : [agentIds]).map((x) => String(x || "").trim()).filter(Boolean)
    ),
  ];
  const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
  if (!ids.length) {
    throw makeHttpError(
      emptyErrorMessage || `${stepPrefix}请至少指定 1 位目标 Agent`,
      400,
      emptyErrorCode
    );
  }
  for (const id of ids) {
    assertTargetDispatchable(store, id, {
      model,
      thinkingLevel,
      workspace,
      stepLabel,
      overrideSource,
      actor,
      fromNode,
      controllerErrorMessage,
    });
  }
  return ids;
}

// 统一级联取消：安全跳过已终态或已删除任务，绝不因单任务状态竞态抛错。
export function cascadeCancelTasks(taskService, taskIds, { fromNode = "owner", reason = "", now = Date.now() } = {}) {
  void now;
  const ids = [
    ...new Set(
      (Array.isArray(taskIds) ? taskIds : [taskIds]).map((x) => String(x || "").trim()).filter(Boolean)
    ),
  ];
  const canceledIds = [];
  if (!taskService || !ids.length) {
    return { canceledIds, count: 0 };
  }
  const store = taskService.store;
  for (const id of ids) {
    try {
      const existing = typeof store?.getTask === "function" ? store.getTask(id) : null;
      if (store && (!existing || TERMINAL_STATES.has(existing.state))) {
        continue;
      }
      taskService.cancel(id, {
        fromNode: String(fromNode || "owner"),
        reason: String(reason || "canceled"),
      });
      canceledIds.push(id);
    } catch (err) {
      // 并发状态下任务可能已到达终态或被删除，忽略 404/409 状态竞态
      if (err?.statusCode === 404 || err?.statusCode === 409) {
        continue;
      }
      throw err;
    }
  }
  return { canceledIds, count: canceledIds.length };
}

// 统一 Schedule 头态同步：仅允许与该 schedule_id 关联的最新运行记录更新 schedules 头部状态。
export function syncScheduleRunHead(
  store,
  {
    scheduleId,
    runId = null,
    rootTaskId = null,
    createdAt = 0,
    contextId = null,
    taskId = null,
    status,
    now = Date.now(),
    isCoordinator = false,
  } = {}
) {
  const sid = String(scheduleId || "").trim();
  if (!sid || typeof store?.recordScheduleTaskActivity !== "function") return false;

  let latestWfRow = null;
  if (store?.db) {
    latestWfRow = storeStmt(
      store,
      "SELECT id, created_at FROM workflow_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).get(sid);
  } else if (typeof store.listRecentScheduleWorkflowRuns === "function") {
    latestWfRow = store.listRecentScheduleWorkflowRuns([sid], 1)[0] || null;
  }

  if (isCoordinator) {
    if (store?.db) {
      const latestCoordRow = storeStmt(
        store,
        `SELECT id, created_at FROM tasks
         WHERE schedule_id = ?
           AND source = 'coordinator'
           AND json_extract(params_json, '$.coordinator.enabled') = 1
           AND json_extract(params_json, '$.coordinator._origin') = ?
           AND json_extract(params_json, '$.coordinator.round') = 1
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      ).get(sid, COORDINATOR_ORIGIN);
      if (latestCoordRow && rootTaskId && latestCoordRow.id !== rootTaskId) {
        return false;
      }
    }
    if (latestWfRow && Number(latestWfRow.created_at || 0) > Number(createdAt || 0)) {
      return false;
    }
  } else if (latestWfRow && runId && latestWfRow.id !== runId) {
    return false;
  }

  const durationMs = createdAt ? Math.max(0, Number(now) - Number(createdAt)) : undefined;
  if (status === "completed") {
    store.recordScheduleTaskActivity("__hub__", sid, {
      ...(taskId ? { taskId } : {}),
      outcome: "completed",
      durationMs,
      clearAlert: true,
      contextId,
      now,
    });
  } else if (status === "paused_error" || status === "canceled" || status === "failed") {
    store.recordScheduleTaskActivity("__hub__", sid, {
      ...(taskId ? { taskId } : {}),
      outcome: "failed",
      contextId,
      now,
    });
  } else if (status === "waiting_confirm" || status === "running") {
    store.recordScheduleTaskActivity("__hub__", sid, {
      ...(taskId ? { taskId } : {}),
      outcome: null,
      contextId,
      now,
    });
  }
  return true;
}

// 共享预算熔断辅助：统一返工轮次上限、协作链轮次/子任务上限检查。
export function assertBudgetWithinLimit({
  current,
  limit,
  allowEqual = true,
  code = "budget_exceeded",
  message = "已达到运行预算上限",
  statusCode = 409,
} = {}) {
  const cur = Number(current);
  const lim = Number(limit);
  if (!Number.isFinite(cur) || !Number.isFinite(lim)) return;
  const exceeded = allowEqual ? cur > lim : cur >= lim;
  if (exceeded) {
    throw makeHttpError(message, statusCode, code);
  }
}

export function pendingAdvanceKey(kind, entityId) {
  return `${PENDING_ADVANCE_PREFIX}${String(kind)}:${String(entityId)}`;
}

// 持久化幂等 pending_advance Outbox 运行时：
// 事务提交前写入 meta 表幂等推进记录，提交后在独立错误边界内驱动对应规划器推进，
// 任何非预期崩溃绝不回滚已提交的任务结果，并在下次对账时按序幂等重放。
export class RunRuntime {
  constructor({
    store,
    taskService = null,
    workflowService = null,
    coordinatorService = null,
    logger = console,
    maxPendingKeys = DEFAULT_MAX_PENDING_ADVANCES,
  } = {}) {
    this.store = store;
    this.taskService = taskService;
    this.workflowService = workflowService;
    this.coordinatorService = coordinatorService;
    this.logger = logger;
    this.maxPendingKeys = Math.max(10, Math.trunc(Number(maxPendingKeys) || DEFAULT_MAX_PENDING_ADVANCES));
    this.planners = new Map();
    this._drainingKeys = new Set();

    this.registerPlanner("workflow", (record, contextPayload) => this._runWorkflowPlanner(record, contextPayload));
    this.registerPlanner("coordinator", (record, contextPayload) => this._runCoordinatorPlanner(record, contextPayload));
  }

  registerPlanner(kind, fn) {
    const cleanKind = String(kind || "").trim();
    if (!cleanKind || typeof fn !== "function") return;
    this.planners.set(cleanKind, fn);
  }

  _getMeta(key) {
    return this.store.getMeta(key, null);
  }

  _setMeta(key, value) {
    this.store.setMeta(key, value);
  }

  _deleteMeta(key) {
    if (typeof this.store.deleteMeta === "function") {
      this.store.deleteMeta(key);
      return;
    }
    storeStmt(this.store, "DELETE FROM meta WHERE key = ?").run(String(key));
  }

  _listRawPendingRows() {
    if (typeof this.store.listMetaByPrefix === "function") {
      return this.store.listMetaByPrefix(PENDING_ADVANCE_PREFIX);
    }
    return storeStmt(this.store, "SELECT key, value FROM meta WHERE key LIKE 'pending_advance:%'").all();
  }

  _countPendingRows() {
    const escapedPrefix = `${PENDING_ADVANCE_PREFIX.replace(/[\\%_]/g, "\\$&")}%`;
    const row = storeStmt(this.store, "SELECT COUNT(*) AS cnt FROM meta WHERE key LIKE ? ESCAPE '\\'").get(escapedPrefix);
    return Number(row?.cnt || 0);
  }

  _isEntityTerminalOrMissing(kind, entityId) {
    if (!entityId) return true;
    if (kind === "workflow") {
      const run = typeof this.store.getWorkflowRun === "function" ? this.store.getWorkflowRun(entityId) : null;
      return !run || run.status === "completed" || run.status === "canceled";
    }
    if (kind === "coordinator") {
      const rootTask = typeof this.store.getTask === "function" ? this.store.getTask(entityId) : null;
      if (!rootTask || !isCoordRoundTask(rootTask)) return true;
      const rc = rootTask.params?.coordinator;
      return !rc || Boolean(rc.stopped) || !ACTIVE_COORDINATOR_STATUSES.has(rc.status);
    }
    return false;
  }

  _pruneOverflowPendingAdvances(now = Date.now(), maxAgeMs = DEFAULT_PENDING_MAX_AGE_MS) {
    const entries = this.listPendingAdvances();
    for (const entry of entries) {
      if (entry.corrupted) {
        this._deleteMeta(entry.key);
        continue;
      }
      const age = now - Number(entry.created_at || 0);
      if (age > maxAgeMs || this._isEntityTerminalOrMissing(entry.kind, entry.entity_id)) {
        this._deleteMeta(entry.key);
      }
    }
  }

  listPendingAdvances() {
    const rows = this._listRawPendingRows();
    const out = [];
    for (const r of rows) {
      const parsed = safeParseJson(r.value, null);
      if (!parsed || typeof parsed !== "object") {
        out.push({ key: r.key, corrupted: true, created_at: 0 });
        continue;
      }
      out.push({ key: r.key, ...parsed });
    }
    out.sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  _extractAdvanceSpecs(eventType, payload) {
    const specs = [];
    const isRetried = eventType === "task.retried";
    const oldTask = isRetried ? payload?.oldTask || null : null;
    const newTask = isRetried ? payload?.newTask || null : null;
    const task = isRetried ? oldTask || newTask : payload;
    if (!task) return specs;

    // 若调用方通过旧接口 setWorkflowHook 显式接管 workflow 推进，尊重测试/兼容钩子，避免双推进
    const hasExplicitWorkflowHook = typeof this.taskService?.workflowHook === "function";
    if (
      task.run_id &&
      !hasExplicitWorkflowHook &&
      eventType !== "task.input_required" &&
      eventType !== "task.auth_required"
    ) {
      const run = typeof this.store.getWorkflowRun === "function" ? this.store.getWorkflowRun(task.run_id) : null;
      if (run && ACTIVE_WORKFLOW_STATUSES.has(run.status)) {
        specs.push({
          kind: "workflow",
          entityId: String(task.run_id),
          eventType,
          taskId: String(newTask?.id || task.id),
          ...(isRetried ? { oldTaskId: String(oldTask?.id || ""), newTaskId: String(newTask?.id || "") } : {}),
        });
      }
    }

    if (!isRetried) {
      let rootTaskId = "";
      if (isCoordRoundTask(task) && TERMINAL_STATES.has(task.state)) {
        rootTaskId = String(task.params?.coordinator?.root_task_id || task.id);
      } else if (isCoordSubtask(task) && (TERMINAL_STATES.has(task.state) || BLOCKED_STATES.has(task.state))) {
        rootTaskId = String(task.params?._coord_subtask?.root_task_id || "");
      }
      if (rootTaskId) {
        const rootTask = rootTaskId === task.id ? task : this.store.getTask(rootTaskId);
        const rc = rootTask?.params?.coordinator;
        if (rootTask && isCoordRoundTask(rootTask) && rc && !rc.stopped && ACTIVE_COORDINATOR_STATUSES.has(rc.status)) {
          specs.push({
            kind: "coordinator",
            entityId: rootTaskId,
            eventType,
            taskId: String(task.id),
          });
        }
      }
    }

    return specs;
  }

  _eventDedupKey(ev) {
    if (!ev || typeof ev !== "object") return "";
    return `${String(ev.event_type || "")}|${String(ev.task_id || "")}|${String(ev.old_task_id || "")}|${String(ev.new_task_id || "")}`;
  }

  _extractRecordEvents(record) {
    if (!record || typeof record !== "object") return [];
    const out = [];
    const seen = new Set();
    const pushUnique = (ev) => {
      if (!ev || !ev.event_type || (!ev.task_id && !ev.old_task_id)) return;
      const dk = this._eventDedupKey(ev);
      if (seen.has(dk)) return;
      seen.add(dk);
      out.push(ev);
    };
    if (Array.isArray(record.events) && record.events.length > 0) {
      for (const ev of record.events) {
        if (!ev || typeof ev !== "object") continue;
        pushUnique({
          event_type: String(ev.event_type || ""),
          task_id: String(ev.task_id || ev.new_task_id || ev.old_task_id || ""),
          ...(ev.old_task_id ? { old_task_id: String(ev.old_task_id), new_task_id: String(ev.new_task_id || "") } : {}),
          created_at: Number(ev.created_at || record.created_at || 0),
        });
      }
      return out;
    }
    // 兼容无 events[] 字段的旧单事件/retries 记录
    if (Array.isArray(record.retries)) {
      for (const pair of record.retries) {
        if (!pair?.old_task_id || !pair?.new_task_id) continue;
        pushUnique({
          event_type: "task.retried",
          task_id: String(pair.new_task_id),
          old_task_id: String(pair.old_task_id),
          new_task_id: String(pair.new_task_id),
          created_at: Number(record.created_at || 0),
        });
      }
    }
    if (record.event_type && (record.task_id || record.old_task_id)) {
      pushUnique({
        event_type: String(record.event_type),
        task_id: String(record.task_id || record.new_task_id || record.old_task_id || ""),
        ...(record.old_task_id
          ? { old_task_id: String(record.old_task_id), new_task_id: String(record.new_task_id || "") }
          : {}),
        created_at: Number(record.created_at || 0),
      });
    }
    return out;
  }

  // 在 TaskService 状态变更事务提交前同步写入幂等 Outbox 记录。
  // 按实体维护有序去重事件队列 events[]，确保同一 DAG 并行步骤或同链多子任务连续完成时绝不相互覆盖丢失。
  recordPendingAdvanceInTx(eventType, payload, { now = Date.now() } = {}) {
    const specs = this._extractAdvanceSpecs(eventType, payload);
    if (!specs.length) return [];

    const writtenKeys = [];
    for (const spec of specs) {
      const key = pendingAdvanceKey(spec.kind, spec.entityId);
      const existingRaw = this._getMeta(key);
      const existing = existingRaw ? safeParseJson(existingRaw, null) : null;

      if (!existing && this._countPendingRows() >= this.maxPendingKeys) {
        this._pruneOverflowPendingAdvances(now);
      }

      const events = this._extractRecordEvents(existing);
      const newEv = {
        event_type: spec.eventType,
        task_id: spec.taskId,
        ...(spec.oldTaskId ? { old_task_id: spec.oldTaskId, new_task_id: spec.newTaskId || "" } : {}),
        created_at: now,
      };
      const newDk = this._eventDedupKey(newEv);
      if (!events.some((e) => this._eventDedupKey(e) === newDk)) {
        events.push(newEv);
      }
      const boundedEvents = events.length > 200 ? events.slice(-200) : events;

      const nextRecord = {
        kind: spec.kind,
        entity_id: spec.entityId,
        event_type: spec.eventType,
        task_id: spec.taskId,
        ...(spec.oldTaskId ? { old_task_id: spec.oldTaskId, new_task_id: spec.newTaskId || "" } : {}),
        events: boundedEvents,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        attempts: Number(existing?.attempts || 0),
        last_error: String(existing?.last_error || ""),
      };
      this._setMeta(key, JSON.stringify(nextRecord));
      writtenKeys.push(key);
    }
    return writtenKeys;
  }

  handleTransitionAfterCommit(eventType, payload, { now = Date.now(), beforeCommitFailed = false } = {}) {
    const isRetried = eventType === "task.retried";
    const task = isRetried ? payload?.oldTask || payload?.newTask : payload;
    if (!task) return [];

    const results = [];
    if (
      task.run_id &&
      typeof this.taskService?.workflowHook !== "function" &&
      eventType !== "task.input_required" &&
      eventType !== "task.auth_required"
    ) {
      const wfKey = pendingAdvanceKey("workflow", task.run_id);
      if (this._getMeta(wfKey)) {
        results.push(this.drainByKey(wfKey, { eventType, payload, now }));
      } else if (beforeCommitFailed && this.workflowService) {
        // 即使事务内写 Outbox 异常被隔离，提交后仍尽力直推工作流，保证已完成任务绝不丢推进
        try {
          this.workflowService.handleTaskHook(eventType, payload);
        } catch {}
      }
    }

    if (!isRetried) {
      let rootTaskId = "";
      if (isCoordRoundTask(task)) {
        rootTaskId = String(task.params?.coordinator?.root_task_id || task.id);
      } else if (isCoordSubtask(task)) {
        rootTaskId = String(task.params?._coord_subtask?.root_task_id || "");
      }
      if (rootTaskId) {
        const coordKey = pendingAdvanceKey("coordinator", rootTaskId);
        if (this._getMeta(coordKey)) {
          results.push(this.drainByKey(coordKey, { eventType, payload, now }));
        }
      }
    }

    return results;
  }

  _runWorkflowPlanner(record, contextPayload = null) {
    if (!this.workflowService) return;
    if (record.event_type === "task.retried") {
      const oldTask =
        (contextPayload?.payload?.oldTask?.id === record.old_task_id ? contextPayload.payload.oldTask : null) ||
        this.store.getTask(record.old_task_id);
      const newTask =
        (contextPayload?.payload?.newTask?.id === record.new_task_id ? contextPayload.payload.newTask : null) ||
        this.store.getTask(record.new_task_id);
      if (oldTask && newTask) {
        this.workflowService.handleTaskHook("task.retried", { oldTask, newTask }, { rethrow: true });
      }
      return;
    }

    const task =
      (contextPayload?.payload?.id === record.task_id ? contextPayload.payload : null) ||
      this.store.getTask(record.task_id);
    if (!task) return;
    this.workflowService.handleTaskHook(record.event_type, task, { rethrow: true });
  }

  _runCoordinatorPlanner(record, contextPayload = null) {
    const coordSvc = this.coordinatorService || this.taskService?.coordinatorService;
    if (!coordSvc) return;
    const task = this.store.getTask(record.task_id) || (contextPayload?.payload?.id === record.task_id ? contextPayload.payload : null);
    if (!task) return;
    const now = Number(contextPayload?.now || Date.now());
    // 编排规划与大交接预写盘在锁外执行；各状态写操作在 CoordinatorService 内部各自开启细粒度事务。
    if (isCoordSubtask(task)) {
      const rootId = String(task.params?._coord_subtask?.root_task_id || "");
      const rootTask = rootId ? this.store.getTask(rootId) : null;
      const rc = rootTask?.params?.coordinator;
      if (rootTask && isCoordRoundTask(rootTask) && rc && !rc.stopped && rc.status === "running") {
        const latestRoundId = String(rc.latest_round_task_id || rootTask.id);
        const latestRoundTask = latestRoundId === rootTask.id ? rootTask : this.store.getTask(latestRoundId);
        if (
          latestRoundTask &&
          isCoordRoundTask(latestRoundTask) &&
          TERMINAL_STATES.has(latestRoundTask.state) &&
          !latestRoundTask.params?.coordinator?.wakeup_task_id
        ) {
          coordSvc.handleTaskTerminalInTx(latestRoundTask, { now, rethrowUnexpected: true });
        }
      }
    }
    if (record.event_type === "task.input_required" || record.event_type === "task.auth_required" || BLOCKED_STATES.has(task.state)) {
      coordSvc.handleTaskBlockedInTx(task, { now, rethrowUnexpected: true });
      return;
    }
    if (TERMINAL_STATES.has(task.state)) {
      coordSvc.handleTaskTerminalInTx(task, { now, rethrowUnexpected: true });
    }
  }

  _pauseWorkflowImmediatelyFor4xx(runId, taskId, errMsg) {
    if (!this.workflowService || !runId) return false;
    try {
      return Boolean(
        this.store.transaction(() => {
          const run = this.store.getWorkflowRun(runId);
          if (!run || !ACTIVE_WORKFLOW_STATUSES.has(run.status)) return false;
          const task = taskId ? this.store.getTask(taskId) : null;
          const isDag = Array.isArray(run.steps) && run.steps.some((s) => Array.isArray(s?.depends_on));
          const stepIdx =
            isDag && Number.isInteger(Number(task?.step_index))
              ? Number(task.step_index)
              : Number(run.current_step_index ?? 0);
          if (run.status === "running" || (isDag && run.step_states?.[stepIdx]?.status === "running")) {
            this.workflowService._pauseRunWithError(run, stepIdx, errMsg);
            return true;
          }
          return false;
        })
      );
    } catch {
      return false;
    }
  }

  drainByKey(key, contextPayload = null) {
    if (this._drainingKeys.has(key)) {
      return { ok: true, skipped: "reentrant", key };
    }
    this._drainingKeys.add(key);
    try {
      let lastRes = { ok: true, skipped: true, reason: "already_drained", key };
      for (let pass = 0; pass < 3; pass++) {
        lastRes = this._drainByKeyOnce(key, pass === 0 ? contextPayload : null);
        // 本轮全部成功但期间因嵌套变更追加了新事件时，有界继续排空（最多 3 轮），避免重入跳过后延迟到巡检
        if (!lastRes.ok || !lastRes.remaining) break;
      }
      return lastRes;
    } finally {
      this._drainingKeys.delete(key);
    }
  }

  _drainByKeyOnce(key, contextPayload = null) {
    const raw = this._getMeta(key);
    if (!raw) {
      return { ok: true, skipped: true, reason: "already_drained", key };
    }
    const record = safeParseJson(raw, null);
    if (!record || typeof record !== "object") {
      this._deleteMeta(key);
      return { ok: false, key, error: "corrupted_pending_advance" };
    }
    const planner = this.planners.get(record.kind);
    if (typeof planner !== "function") {
      return { ok: false, skipped: true, key, error: `missing_planner:${record.kind}` };
    }

    const events = this._extractRecordEvents(record);
    if (!events.length) {
      this._deleteMeta(key);
      return { ok: true, key, kind: record.kind, entity_id: record.entity_id };
    }

    const drainedKeys = new Set();
    const failedEvents = [];
    let lastErrMsg = "";

    for (const ev of events) {
      const evRecord = {
        ...record,
        event_type: ev.event_type,
        task_id: ev.task_id,
        ...(ev.old_task_id ? { old_task_id: ev.old_task_id, new_task_id: ev.new_task_id || "" } : {}),
      };
      try {
        planner(evRecord, contextPayload);
        drainedKeys.add(this._eventDedupKey(ev));
      } catch (err) {
        const errMsg = String(err?.message || err || "pending_advance_failed").slice(0, 500);
        const status = Number(err?.statusCode ?? err?.status ?? 0);
        const isDeterministic4xx = Number.isInteger(status) && status >= 400 && status < 500;
        // 工作流遇到确定性 4xx 业务错误（如目标 Agent 暂停/配置异常）立即置 paused_error，不拖延 5 分钟等待重试耗尽
        if (record.kind === "workflow" && isDeterministic4xx) {
          this._pauseWorkflowImmediatelyFor4xx(record.entity_id, ev.task_id, errMsg);
          drainedKeys.add(this._eventDedupKey(ev));
          continue;
        }
        failedEvents.push(ev);
        lastErrMsg = errMsg;
      }
    }

    // 重读最新 meta：若本次重放期间有新事件并发追加，保留新事件不误删；仅删除已成功消费的事件
    const latestRaw = this._getMeta(key);
    const latestRec = latestRaw ? safeParseJson(latestRaw, null) : null;
    const latestEvents = latestRec ? this._extractRecordEvents(latestRec) : [];
    const remainingEvents = [];
    const remainingKeys = new Set();
    for (const ev of failedEvents) {
      const dk = this._eventDedupKey(ev);
      if (!remainingKeys.has(dk)) {
        remainingKeys.add(dk);
        remainingEvents.push(ev);
      }
    }
    for (const ev of latestEvents) {
      const dk = this._eventDedupKey(ev);
      if (drainedKeys.has(dk) || remainingKeys.has(dk)) continue;
      remainingKeys.add(dk);
      remainingEvents.push(ev);
    }

    if (remainingEvents.length === 0) {
      this._deleteMeta(key);
      return {
        ok: true,
        key,
        kind: record.kind,
        entity_id: record.entity_id,
      };
    }

    // 绝不回滚已提交任务结果：保留未消费/失败事件并累计 attempts，供后续对账幂等重放
    const tailEv = remainingEvents[remainingEvents.length - 1];
    const nextAttempts = failedEvents.length > 0 ? Number(latestRec?.attempts ?? record.attempts ?? 0) + 1 : Number(latestRec?.attempts ?? record.attempts ?? 0);
    const nextRecord = {
      kind: record.kind,
      entity_id: record.entity_id,
      event_type: tailEv.event_type,
      task_id: tailEv.task_id,
      ...(tailEv.old_task_id ? { old_task_id: tailEv.old_task_id, new_task_id: tailEv.new_task_id || "" } : {}),
      events: remainingEvents.slice(-200),
      created_at: latestRec?.created_at ?? record.created_at ?? Date.now(),
      updated_at: Date.now(),
      attempts: nextAttempts,
      last_error: lastErrMsg || String(latestRec?.last_error || record.last_error || ""),
    };
    try {
      this._setMeta(key, JSON.stringify(nextRecord));
    } catch {}
    if (failedEvents.length > 0) {
      this.logger?.error?.(
        `[a2a-hub] pending_advance drain failed (${key}, attempt=${nextRecord.attempts}, remaining=${remainingEvents.length}): ${nextRecord.last_error}`
      );
      return {
        ok: false,
        key,
        kind: record.kind,
        entity_id: record.entity_id,
        attempts: nextRecord.attempts,
        error: nextRecord.last_error,
      };
    }
    return {
      ok: true,
      key,
      kind: record.kind,
      entity_id: record.entity_id,
      remaining: remainingEvents.length,
    };
  }

  _degradeExhaustedPending(entry, maxAttempts, now = Date.now()) {
    const reason = `连续重放推进失败已达上限 (${maxAttempts} 次): ${entry.last_error || "未知异常"}`;
    try {
      if (entry.kind === "workflow" && this.workflowService) {
        this.store.transaction(() => {
          const run = this.store.getWorkflowRun(entry.entity_id);
          if (!run || !ACTIVE_WORKFLOW_STATUSES.has(run.status)) return;
          const task = entry.task_id ? this.store.getTask(entry.task_id) : null;
          const isDag = Array.isArray(run.steps) && run.steps.some((s) => Array.isArray(s?.depends_on));
          const stepIdx =
            isDag && Number.isInteger(Number(task?.step_index))
              ? Number(task.step_index)
              : Number(run.current_step_index ?? 0);
          if (run.status === "running" || (isDag && run.step_states?.[stepIdx]?.status === "running")) {
            this.workflowService._pauseRunWithError(run, stepIdx, reason);
          }
        });
      } else if (entry.kind === "coordinator") {
        const coordSvc = this.coordinatorService || this.taskService?.coordinatorService;
        if (coordSvc) {
          this.store.transaction(() => {
            const rootTask = this.store.getTask(entry.entity_id);
            if (!rootTask || !isCoordRoundTask(rootTask)) return;
            const rc = rootTask.params?.coordinator;
            if (!rc || rc.stopped || !ACTIVE_COORDINATOR_STATUSES.has(rc.status)) return;
            coordSvc._finalizeChainInTx(rootTask, {
              status: "failed",
              now,
              errorMessage: reason,
              cancelInFlight: true,
              cancelFromNode: "hub",
              cancelReason: reason,
              scheduleTaskId: rootTask.id,
              eventType: "coordinator.wakeup_failed",
              eventExtra: { error: reason },
            });
          });
        }
      }
    } catch (err) {
      this.logger?.error?.(`[a2a-hub] pending_advance degrade failed (${entry.key}): ${err?.message || err}`);
    }
    this._deleteMeta(entry.key);
  }

  reconcilePendingAdvances({
    maxAttempts = DEFAULT_PENDING_MAX_ATTEMPTS,
    maxAgeMs = DEFAULT_PENDING_MAX_AGE_MS,
    now = Date.now(),
  } = {}) {
    const entries = this.listPendingAdvances();
    let advanced = 0;
    let cleaned = 0;
    let failed = 0;
    let degraded = 0;

    for (const entry of entries) {
      if (entry.corrupted) {
        this._deleteMeta(entry.key);
        cleaned += 1;
        continue;
      }
      const age = now - Number(entry.created_at || 0);
      if (age > maxAgeMs || this._isEntityTerminalOrMissing(entry.kind, entry.entity_id)) {
        this._deleteMeta(entry.key);
        cleaned += 1;
        continue;
      }
      if (Number(entry.attempts || 0) >= maxAttempts) {
        this._degradeExhaustedPending(entry, maxAttempts, now);
        degraded += 1;
        cleaned += 1;
        continue;
      }
      const res = this.drainByKey(entry.key, { now, isReconcile: true });
      if (res.ok && !res.skipped) {
        advanced += 1;
      } else if (!res.ok) {
        failed += 1;
      }
    }

    const coordSvc = this.coordinatorService || this.taskService?.coordinatorService;
    if (coordSvc && typeof coordSvc.reconcilePendingFindings === "function") {
      try {
        coordSvc.reconcilePendingFindings(now);
      } catch (err) {
        this.logger?.error?.(`[a2a-hub] pending_findings reconcile failed: ${err?.message || err}`);
      }
    }

    return {
      scanned: entries.length,
      advanced,
      cleaned,
      failed,
      degraded,
    };
  }
}
