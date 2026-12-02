// 双模式定时任务与看门狗服务（ScheduleService）。
// 遵循第一性原理「简单、零介入、少概念」：
// 1. driver = 'hub'（仅机主管理）：由中台按排期主动派发任务，默认防重入（skip）+ 休眠合并补跑一次（fire_once）；
// 2. driver = 'edge'（外部自管）：Bot 或脚本按自身定时器运行，跑完报一次状态（成功/空转仅记打卡账本不刷屏线程，失败或带附件才归档任务并告警）。

import { randomId } from "../store/db.mjs";
import { clampTimeoutSec, controlKeysIn, sanitizeSlug } from "./config.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import {
  DEFAULT_TIMEZONE,
  defaultHubTimezone,
  estimateCronIntervalMin,
  formatCronSummary,
  formatScheduleWindowKey,
  minCronIntervalMin,
  nextCronRunMs,
  normalizeTimezone,
  parseCronExpr,
  parseEveryToMinutes,
} from "./cron.mjs";
import { sanitizeAlertDetail } from "./notifier.mjs";

export const HUB_SCHEDULE_OWNER = "__hub__";
export const LEADER_MIN_INTERVAL_MIN = 30;

const TERMINAL_OK_STATES = new Set(["completed"]);
const TERMINAL_FAIL_STATES = new Set(["failed", "rejected", "canceled"]);
const TERMINAL_ALL_STATES = new Set(["completed", "failed", "rejected", "canceled"]);
const ACTIVE_STATES = new Set(["submitted", "working", "input-required", "auth-required"]);

function makeScheduleError(message, statusCode = 400, code = "bad_request") {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

// 未显式指定 grace_sec 时，按预期周期的 50% 动态计算宽限期（下限 30 秒，上限 2 小时 = 7200 秒），
// 配合 last_duration_ms 补偿后既兼容重型长耗时任务，又保证日更任务当天漏跑能及时告警。
export function defaultGraceSecForInterval(intervalMin) {
  const sec = Math.max(Number(intervalMin || 60), 1) * 60;
  return Math.min(Math.max(Math.round(sec * 0.5), 30), 7200);
}

// 确定性三规则判定：
// 1) 有非空 error（或显式 outcome='failed'）即失败；
// 2) 显式 noop:true（或 outcome='noop'）即静默空转；
// 3) 其余一律计成功（completed）。
export function normalizeOutcome(body = {}) {
  const raw = String(body.outcome || "").trim().toLowerCase();
  if (raw && !["completed", "failed", "noop"].includes(raw)) {
    throw makeScheduleError(`无效的 outcome "${body.outcome}"（仅支持 completed、failed、noop）`, 400, "invalid_outcome");
  }
  if (raw === "failed" || Boolean(String(body.error || "").trim())) return "failed";
  if (raw === "noop" || body.noop === true) return "noop";
  return "completed";
}

function computeNextRunTimestamp({ cronExpr, intervalMin, timezone, afterMs, preferInterval = false }) {
  const anchor = Number(afterMs);
  const intervalStepMs = Math.max(Number(intervalMin || 60), 1) * 60_000;
  if (cronExpr && !preferInterval) {
    return nextCronRunMs(cronExpr, anchor, timezone);
  }
  return anchor + intervalStepMs;
}

const EDGE_EARLY_CHECKIN_MAX_LEAD_MS = 10 * 60_000;

// 外部自管 Cron 打卡计算下次预期时刻：
// 外部调度器常在名义时点前几分钟提前派发，执行快的任务会在名义时点前完成打卡；
// 若严格取 > now 的最近时点，会把刚跑完的本轮名义时点当成「下次预期」，宽限到期后必误报 missed。
// 当最近时点距 now 不超过 min(10 分钟, 周期的 25%) 时，视为本次打卡归属该时点，顺延到再下一时点。
export function computeEdgeNextCronRunMs(parsedCron, now, timezone, { maxLeadMs = EDGE_EARLY_CHECKIN_MAX_LEAD_MS } = {}) {
  const firstNext = nextCronRunMs(parsedCron, now, timezone);
  const leadMs = firstNext - Number(now);
  if (leadMs <= 0 || leadMs > maxLeadMs) return firstNext;
  const secondNext = nextCronRunMs(parsedCron, firstNext, timezone);
  const cycleMs = Math.max(0, secondNext - firstNext);
  const earlyThresholdMs = Math.min(maxLeadMs, Math.floor(cycleMs * 0.25));
  return leadMs <= earlyThresholdMs ? secondNext : firstNext;
}

export class ScheduleService {
  constructor(store, taskService, { workflowService = null, envResolver = null, logger = console } = {}) {
    this.store = store;
    this.taskService = taskService;
    this.workflowService = workflowService;
    this.envResolver = envResolver;
    this.logger = logger;
  }

  _isAgentUsable(agent, devicesMap) {
    if (!agent || !agent.enabled) return false;
    if (agent.device_id) {
      const dev = devicesMap.get(agent.device_id);
      if (dev && !dev.enabled) return false;
    }
    return true;
  }

  _resolveScheduleMeta(sch, agentsMap, playbooksMap) {
    if (sch.driver !== "hub") {
      const ag = agentsMap.get(sch.agent_id);
      return {
        mode: "edge",
        resolved_targets: [sch.agent_id],
        summarize_by: null,
        playbook_id: null,
        playbook_name: "",
        missing_targets: ag ? [] : [sch.agent_id],
        device_ids: ag?.device_id ? [ag.device_id] : [],
      };
    }

    const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
    const mode =
      tpl.mode === "playbook" || tpl.playbook_id
        ? "playbook"
        : tpl.mode === "fanout_summarize" || tpl.summarize_by
          ? "fanout_summarize"
          : "direct";

    const playbookId = mode === "playbook" ? String(tpl.playbook_id || "").trim() || null : null;
    const playbook = playbookId ? playbooksMap.get(playbookId) || null : null;
    const summarizeBy = mode === "fanout_summarize" ? String(tpl.summarize_by || "").trim() || null : null;

    const participants = [];
    if (mode === "playbook") {
      const skipSet = new Set((Array.isArray(tpl.skip_steps) ? tpl.skip_steps : []).map((x) => String(x || "").trim()));
      const stepAgents = tpl.step_agents && typeof tpl.step_agents === "object" ? tpl.step_agents : {};
      const steps = Array.isArray(playbook?.steps) ? playbook.steps : [];
      if (steps.length) {
        steps.forEach((st, idx) => {
          if (skipSet.has(st.key) || skipSet.has(String(idx))) return;
          const raw = stepAgents[st.key] ?? stepAgents[String(idx)] ?? st.default_agents ?? [];
          const arr = Array.isArray(raw) ? raw : [raw];
          for (const id of arr) {
            const clean = String(id || "").trim();
            if (clean) participants.push(clean);
          }
        });
      } else {
        for (const raw of Object.values(stepAgents)) {
          const arr = Array.isArray(raw) ? raw : [raw];
          for (const id of arr) {
            const clean = String(id || "").trim();
            if (clean) participants.push(clean);
          }
        }
      }
    } else {
      const rawTo = tpl.to ? (Array.isArray(tpl.to) ? tpl.to : [tpl.to]) : (sch.agent_id !== HUB_SCHEDULE_OWNER ? [sch.agent_id] : []);
      for (const id of rawTo) {
        const clean = String(id || "").trim();
        if (clean) participants.push(clean);
      }
      if (summarizeBy) participants.push(summarizeBy);
    }

    const resolvedTargets = [...new Set(participants)];
    const missingTargets = resolvedTargets.filter((id) => !agentsMap.has(id));
    const deviceIds = [...new Set(resolvedTargets.map((id) => agentsMap.get(id)?.device_id).filter(Boolean))];
    return {
      mode,
      resolved_targets: resolvedTargets,
      summarize_by: summarizeBy,
      playbook_id: playbookId,
      playbook_name: playbook?.name || "",
      missing_targets: missingTargets,
      device_ids: deviceIds,
    };
  }

  _aggregateHubRounds(sch, rawTasks, wfRuns, agentsMap, now) {
    const wfById = new Map((wfRuns || []).map((w) => [w.id, w]));
    const groups = new Map();

    for (const t of rawTasks || []) {
      const groupKey = t.run_id
        ? `run:${t.run_id}`
        : `ctx:${t.context_id}:${Number(t.created_at || 0)}`;
      let g = groups.get(groupKey);
      if (!g) {
        g = { key: groupKey, run_id: t.run_id || null, context_id: t.context_id, tasks: [] };
        groups.set(groupKey, g);
      }
      g.tasks.push(t);
    }

    // 兜底：若某个 workflow_run 尚未找到对应任务行，仍需展示其状态
    for (const wf of wfRuns || []) {
      const key = `run:${wf.id}`;
      if (!groups.has(key)) {
        groups.set(key, { key, run_id: wf.id, context_id: wf.context_id, tasks: [] });
      }
    }

    const rounds = [];
    for (const g of groups.values()) {
      const tasksAsc = [...g.tasks].sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      const wfRun = g.run_id ? wfById.get(g.run_id) || null : null;
      const firstTask = tasksAsc[0] || null;
      const lastTask = tasksAsc[tasksAsc.length - 1] || null;
      const createdAt = Number(wfRun?.created_at || firstTask?.created_at || 0);

      const targetsSummary = tasksAsc.map((t) => ({
        task_id: t.id,
        agent_id: t.to_agent_id,
        agent_name: agentsMap.get(t.to_agent_id)?.name || t.to_agent_id,
        state: t.state,
        step_index: t.step_index ?? null,
        error_message: t.error_message || "",
      }));

      let state = "completed";
      let completedAt = null;
      let resolvedAt = null;
      let errorMessage = "";
      let summary = "";
      let workflowStatus = wfRun?.status || null;
      let workflowStep = null;

      if (wfRun) {
        const steps = Array.isArray(wfRun.steps) ? wfRun.steps : [];
        const curIdx = Number(wfRun.current_step_index ?? 0);
        if (steps.length) {
          workflowStep = {
            index: curIdx,
            total: steps.length,
            name: steps[curIdx]?.name || "",
          };
        }
        const failTasks = tasksAsc.filter((t) => TERMINAL_FAIL_STATES.has(t.state));
        const unresolvedFail = failTasks.find((t) => !t.resolved_at);
        if (wfRun.status === "paused_error") {
          state = "failed";
          errorMessage = wfRun.error_message || failTasks[0]?.error_message || "协作步骤执行异常";
          if (failTasks.length > 0) {
            resolvedAt = !unresolvedFail ? (failTasks[0].resolved_at || now) : null;
          } else {
            resolvedAt =
              sch.last_outcome !== "failed" && Number(sch.updated_at || 0) >= Number(wfRun.updated_at || 0)
                ? Number(sch.updated_at)
                : null;
          }
        } else if (wfRun.status === "waiting_confirm") {
          state = "input-required";
          summary = wfRun.step_states?.[curIdx]?.summary ? String(wfRun.step_states[curIdx].summary).slice(0, 300) : "";
        } else if (wfRun.status === "running") {
          const activeT = tasksAsc.find((t) => ACTIVE_STATES.has(t.state));
          state = activeT?.state || "working";
        } else if (wfRun.status === "canceled") {
          state = "canceled";
          completedAt = wfRun.completed_at ?? lastTask?.completed_at ?? null;
          errorMessage = wfRun.error_message || "协作已终止";
          if (failTasks.length > 0) {
            resolvedAt = !unresolvedFail ? (failTasks[0].resolved_at || now) : null;
          } else {
            resolvedAt =
              sch.last_outcome !== "failed" && Number(sch.updated_at || 0) >= Number(wfRun.updated_at || 0)
                ? Number(sch.updated_at)
                : null;
          }
        } else {
          state = "completed";
          completedAt = wfRun.completed_at ?? lastTask?.completed_at ?? null;
          summary = String(wfRun.final_summary || lastTask?.receipt_summary || lastTask?.receipt_text_head || "").slice(0, 300);
        }
      } else if (tasksAsc.length) {
        const attnTask = tasksAsc.find((t) => t.state === "input-required" || t.state === "auth-required");
        const activeTask = tasksAsc.find((t) => t.state === "working" || t.state === "submitted");
        const failTasks = tasksAsc.filter((t) => TERMINAL_FAIL_STATES.has(t.state));
        if (attnTask) {
          state = attnTask.state;
        } else if (activeTask) {
          state = activeTask.state;
        } else if (failTasks.length) {
          const unresolvedFail = failTasks.find((t) => !t.resolved_at);
          const pick = unresolvedFail || failTasks[0];
          state = pick.state;
          errorMessage = pick.error_message || "";
          completedAt = pick.completed_at ?? lastTask?.completed_at ?? null;
          resolvedAt = unresolvedFail ? null : (pick.resolved_at || now);
        } else {
          state = "completed";
          completedAt = tasksAsc.reduce((mx, t) => Math.max(mx, Number(t.completed_at || 0)), 0) || null;
          const withSum = [...tasksAsc].reverse().find((t) => t.receipt_summary || t.receipt_text_head);
          summary = String(withSum?.receipt_summary || withSum?.receipt_text_head || "").slice(0, 300);
        }
      }

      const endAt = completedAt || (state === "working" ? now : null);
      const durationMs = endAt && createdAt ? Math.max(0, Number(endAt) - createdAt) : null;

      rounds.push({
        id: lastTask?.id || wfRun?.id || null,
        context_id: g.context_id,
        run_id: g.run_id,
        state,
        source: wfRun ? "workflow" : firstTask?.source || "hub_cron",
        title: wfRun?.title || firstTask?.title || sch.name,
        summary,
        error_message: errorMessage,
        created_at: createdAt,
        completed_at: completedAt,
        resolved_at: resolvedAt,
        duration_ms: durationMs,
        workflow_status: workflowStatus,
        workflow_step: workflowStep,
        targets_summary: targetsSummary,
      });
    }

    return rounds.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  }

  defaultTimezone() {
    return this._defaultTimezone();
  }

  _defaultTimezone() {
    const env = typeof this.envResolver === "function" ? this.envResolver() : process.env;
    return defaultHubTimezone(env);
  }

  _effectiveGraceSec(sch) {
    if (sch.grace_sec !== null && sch.grace_sec !== undefined && Number(sch.grace_sec) >= 0) {
      return Math.trunc(Number(sch.grace_sec));
    }
    return defaultGraceSecForInterval(sch.interval_min);
  }

  // 外部任务预期完成时刻 = 下次排期起点 + 上次实测耗时（last_duration_ms），
  // 防止 08:00 开跑、耗时 20 分钟的重任务在次日 08:15 运行途中被误报「超时未报」。
  _resolveExpectedNextAt(sch) {
    let baseAt = null;
    if (sch.next_run_at) {
      baseAt = Number(sch.next_run_at);
    } else {
      const lastAnchor = sch.last_tick_at || sch.last_run_at || null;
      if (lastAnchor) {
        const intervalMs = Math.max(Number(sch.interval_min || 60), 1) * 60_000;
        baseAt = Number(lastAnchor) + intervalMs;
      }
    }
    if (baseAt === null) return null;
    if (sch.driver === "edge") {
      return baseAt + Math.max(0, Number(sch.last_duration_ms || 0));
    }
    return baseAt;
  }

  listWithStatus(agentId = null, now = Date.now()) {
    const allSchedules = this.store.listSchedules(null);
    if (!allSchedules.length) return [];
    const devices = new Map(this.store.listDevices().map((d) => [d.id, d]));
    const agents = new Map(this.store.listAgents().map((a) => [a.id, a]));
    const playbooks = new Map(
      (typeof this.store.listPlaybooks === "function" ? this.store.listPlaybooks() : []).map((p) => [p.id, p])
    );

    const targetFilter = agentId ? String(agentId) : null;
    const matched = [];
    for (const sch of allSchedules) {
      const meta = this._resolveScheduleMeta(sch, agents, playbooks);
      if (
        !targetFilter ||
        sch.agent_id === targetFilter ||
        (sch.driver === "hub" && meta.resolved_targets.includes(targetFilter))
      ) {
        matched.push({ sch, meta });
      }
    }
    if (!matched.length) return [];

    const edgeRows = this.store.listRecentScheduleTasks(targetFilter, 15);
    const hubScheduleIds = matched.filter(({ sch }) => sch.driver === "hub").map(({ sch }) => sch.id);
    const hubTaskRows =
      hubScheduleIds.length && typeof this.store.listRecentTasksByScheduleIds === "function"
        ? this.store.listRecentTasksByScheduleIds(hubScheduleIds, 45)
        : [];
    const hubWfRows =
      hubScheduleIds.length && typeof this.store.listRecentScheduleWorkflowRuns === "function"
        ? this.store.listRecentScheduleWorkflowRuns(hubScheduleIds, 15)
        : [];

    const edgeRunsByKey = new Map();
    const taskById = new Map();
    for (const t of edgeRows) {
      const endAt = t.completed_at || (t.state === "working" ? now : null);
      const durationMs = endAt && t.created_at ? Math.max(0, Number(endAt) - Number(t.created_at)) : null;
      const item = {
        id: t.id,
        context_id: t.context_id,
        state: t.state,
        source: t.source || "",
        title: t.title || "",
        summary: String(t.receipt_summary || t.receipt_text_head || "").slice(0, 300),
        error_message: t.error_message || "",
        created_at: Number(t.created_at),
        completed_at: t.completed_at ?? null,
        resolved_at: t.resolved_at ?? null,
        duration_ms: durationMs,
      };
      taskById.set(t.id, item);

      const key = `${t.to_agent_id}::${t.schedule_id}`;
      let arr = edgeRunsByKey.get(key);
      if (!arr) {
        arr = [];
        edgeRunsByKey.set(key, arr);
      }
      if (arr.length < 15) {
        arr.push(item);
      }
    }

    const hubTasksByScheduleId = new Map();
    for (const t of hubTaskRows) {
      let arr = hubTasksByScheduleId.get(t.schedule_id);
      if (!arr) {
        arr = [];
        hubTasksByScheduleId.set(t.schedule_id, arr);
      }
      arr.push(t);
    }

    const hubWfByScheduleId = new Map();
    for (const wf of hubWfRows) {
      let arr = hubWfByScheduleId.get(wf.schedule_id);
      if (!arr) {
        arr = [];
        hubWfByScheduleId.set(wf.schedule_id, arr);
      }
      arr.push(wf);
    }

    return matched.map(({ sch, meta }) => {
      const isHub = sch.driver === "hub";
      const ag = agents.get(sch.agent_id);
      const controller = !ag && typeof this.store.getController === "function"
        ? this.store.getController(sch.agent_id)
        : null;
      const dev = ag?.device_id ? devices.get(ag.device_id) : null;

      let taskRunsNewestFirst;
      if (isHub) {
        taskRunsNewestFirst = this._aggregateHubRounds(
          sch,
          hubTasksByScheduleId.get(sch.id) || [],
          hubWfByScheduleId.get(sch.id) || [],
          agents,
          now
        );
      } else {
        const key = `${sch.agent_id}::${sch.id}`;
        taskRunsNewestFirst = [...(edgeRunsByKey.get(key) || [])];
      }

      if (
        sch.last_task_id &&
        !taskRunsNewestFirst.some(
          (r) => r.id === sch.last_task_id || (Array.isArray(r.targets_summary) && r.targets_summary.some((ts) => ts.task_id === sch.last_task_id))
        )
      ) {
        const cached = taskById.get(sch.last_task_id);
        if (cached) {
          taskRunsNewestFirst.unshift(cached);
        } else {
          const explicitTask = this.store.getTask(sch.last_task_id);
          if (explicitTask) {
            const endAt = explicitTask.completed_at || null;
            taskRunsNewestFirst.unshift({
              id: explicitTask.id,
              context_id: explicitTask.context_id,
              state: explicitTask.state,
              source: explicitTask.source || "",
              title: explicitTask.title,
              summary: String(explicitTask.receipt?.summary || explicitTask.receipt?.text || "").slice(0, 300),
              error_message: explicitTask.error_message || "",
              created_at: Number(explicitTask.created_at),
              completed_at: explicitTask.completed_at,
              resolved_at: explicitTask.resolved_at ?? null,
              duration_ms: endAt ? Math.max(0, Number(endAt) - Number(explicitTask.created_at)) : null,
            });
          }
        }
      }

      const tickEntries = (Array.isArray(sch.recent_ticks) ? sch.recent_ticks : []).map((tk) => {
        const st = tk.outcome || "noop";
        const noteText = String(tk.summary ?? tk.note ?? "").slice(0, 300);
        const isFailTick = st === "failed";
        return {
          id: null,
          context_id: null,
          state: st,
          source: isHub ? "hub_cron" : "edge_cron",
          title:
            st === "skipped_overlap"
              ? "上轮未结束，跳过重入"
              : st === "skipped_paused"
                ? "目标已暂停，跳过本轮"
                : isFailTick
                  ? "定时派发失败"
                  : st === "completed"
                    ? sch.name
                    : "静默打卡（无新动作）",
          summary: isFailTick ? "" : noteText,
          error_message: isFailTick ? noteText : "",
          created_at: Number(tk.at || 0),
          completed_at: Number(tk.at || 0),
          resolved_at: tk.resolved_at ?? null,
          duration_ms: tk.duration_ms ?? null,
        };
      });

      const mergedChronological = [...taskRunsNewestFirst, ...tickEntries]
        .filter((x) => x.created_at > 0)
        .sort((a, b) => (a.completed_at || a.created_at) - (b.completed_at || b.created_at) || a.created_at - b.created_at);

      const mergedTimeline = mergedChronological.slice(-10);
      const substantiveNewestFirst = [...mergedChronological]
        .reverse()
        .filter((x) => x.state !== "noop" && x.state !== "skipped_overlap" && x.state !== "skipped_paused");

      const lastRun = substantiveNewestFirst[0] || null;
      const latestTaskRun = taskRunsNewestFirst[0] || null;
      const lastRunAt = sch.last_run_at || lastRun?.created_at || null;
      const lastTickAt = Math.max(Number(sch.last_tick_at || 0), Number(lastRunAt || 0)) || null;
      const effectiveGraceSec = this._effectiveGraceSec(sch);
      const graceMs = effectiveGraceSec * 1000;
      const nextExpectedAt = sch.enabled ? this._resolveExpectedNextAt(sch) : null;

      const activeTaskState = latestTaskRun && ACTIVE_STATES.has(latestTaskRun.state) ? latestTaskRun.state : null;
      const isCurrentlyActive = Boolean(
        activeTaskState ||
        (latestTaskRun?.workflow_status && ["running", "waiting_confirm"].includes(latestTaskRun.workflow_status))
      );

      const hubFailedCurrentTick = Boolean(
        isHub &&
        sch.last_outcome === "failed" &&
        sch.next_run_at &&
        Number(sch.last_tick_at || 0) >= Number(sch.next_run_at)
      );
      const canCheckMissed = Boolean(
        sch.enabled &&
        nextExpectedAt &&
        !isCurrentlyActive &&
        !hubFailedCurrentTick &&
        (lastTickAt || isHub || now > Number(nextExpectedAt) + graceMs)
      );
      const missed = Boolean(canCheckMissed && now > Number(nextExpectedAt) + graceMs);
      const overdueMs = missed && nextExpectedAt ? Math.max(0, now - Number(nextExpectedAt)) : 0;

      const terminalRuns = substantiveNewestFirst.filter((r) => TERMINAL_ALL_STATES.has(r.state)).slice(0, 10);
      const okRuns = terminalRuns.filter((r) => TERMINAL_OK_STATES.has(r.state));
      const successRate = terminalRuns.length > 0 ? Math.round((okRuns.length / terminalRuns.length) * 100) : null;

      const lastState = activeTaskState || lastRun?.state || sch.last_outcome || null;
      const lastFailResolved = Boolean(
        lastRun &&
        TERMINAL_FAIL_STATES.has(lastRun.state) &&
        lastRun.resolved_at &&
        (!sch.last_task_id ||
          sch.last_task_id === lastRun.id ||
          (Array.isArray(lastRun.targets_summary) && lastRun.targets_summary.some((ts) => ts.task_id === sch.last_task_id)))
      );
      let health = "idle";
      if (!sch.enabled) health = "paused";
      else if (latestTaskRun?.workflow_status === "waiting_confirm" || activeTaskState === "input-required" || activeTaskState === "auth-required") health = "attention";
      else if (latestTaskRun?.workflow_status === "running" || activeTaskState === "working" || activeTaskState === "submitted") health = "running";
      else if (missed) health = "missed";
      else if (
        (sch.last_outcome === "failed" && !lastFailResolved) ||
        (lastRun && TERMINAL_FAIL_STATES.has(lastRun.state) && !lastRun.resolved_at)
      ) {
        health = "failing";
      } else if (lastTickAt || lastRunAt) {
        health = "healthy";
      }

      const displayAgentName =
        sch.agent_id === HUB_SCHEDULE_OWNER
          ? meta.resolved_targets.map((id) => agents.get(id)?.name || id).join("、") || "中台调度"
          : ag?.name || controller?.name || sch.agent_id;
      const hubAgentEnabled =
        sch.agent_id === HUB_SCHEDULE_OWNER
          ? meta.resolved_targets.some((id) => Boolean(agents.get(id)?.enabled))
          : ag ? Boolean(ag.enabled) : true;

      const { recent_ticks: _omitTicks, ...restSch } = sch;
      const resolveActorName = (actorId) => {
        const id = String(actorId || "owner").trim() || "owner";
        if (id === "owner") return "机主";
        if (id.startsWith("controller:")) {
          const rawId = id.slice("controller:".length);
          return this.store.resolveActorName?.(rawId) || id;
        }
        return agents.get(id)?.name || this.store.resolveActorName?.(id) || id;
      };
      return {
        ...restSch,
        ...meta,
        created_by: sch.created_by || "owner",
        updated_by: sch.updated_by || "owner",
        created_by_name: resolveActorName(sch.created_by),
        updated_by_name: resolveActorName(sch.updated_by),
        effective_grace_sec: effectiveGraceSec,
        agent_name: displayAgentName,
        agent_kind: ag?.kind || (sch.agent_id === HUB_SCHEDULE_OWNER ? "hub" : controller ? "controller" : ""),
        agent_device_id: ag?.device_id || null,
        agent_device_name: dev?.name || "",
        agent_platform: ag?.platform || "",
        agent_enabled: hubAgentEnabled,
        last_tick_at: lastTickAt,
        last_run_at: lastRunAt,
        last_run: lastRun,
        last_task_state: lastState,
        last_task_title: lastRun?.title || "",
        last_context_id: latestTaskRun?.context_id || sch.pinned_context_id || null,
        recent_runs: mergedTimeline,
        next_expected_at: nextExpectedAt,
        overdue_ms: overdueMs,
        success_rate: successRate,
        missed,
        health,
      };
    });
  }

  _isOwner(actor) {
    return !actor || actor.kind === "owner";
  }

  _isAgentLeader(actor) {
    if (!actor || actor.kind !== "agent") return false;
    if (actor.agent?.role === "leader" || actor.role === "leader") return true;
    return this.store.getAgent(actor.id)?.role === "leader";
  }

  // 控制端（controller）与总管 Agent（role=leader）在 Hub 定时治理上同权，均受 ≥30 分钟护栏与审计推送约束。
  _isLeader(actor) {
    if (!actor) return false;
    if (actor.kind === "controller") return true;
    return this._isAgentLeader(actor);
  }

  _actorAuditId(actor) {
    if (!actor || actor.kind === "owner") return "owner";
    if (actor.kind === "agent" && actor.id) return String(actor.id);
    if (actor.kind && actor.id) return `${actor.kind}:${actor.id}`;
    return "unknown";
  }

  _actorDisplayName(actor) {
    if (!actor || actor.kind === "owner") return "机主";
    if (actor.kind === "controller") {
      const ctl = actor.controller || this.store.getController?.(actor.id);
      return ctl?.name || actor.id || "controller";
    }
    const ag = actor.agent || this.store.getAgent(actor.id);
    return ag?.name || actor.id || "leader";
  }

  _edgeSelfManagedError() {
    return makeScheduleError(
      "外部自管定时仅能由对应 Agent 自行维护上报，中台与总管不可直接修改；如需调整，请派发任务给对应 Agent 让它自行修改并重新上报",
      403,
      "edge_self_managed"
    );
  }

  _assertEdgeWriteAllowed(agentId, actor) {
    if (this._isOwner(actor)) return;
    // 仅允许所属独立 Agent 或控制端自身维护自己的 Edge 自管定时；device 与其他身份一律默认拒绝 403。
    const isSelf = (actor?.kind === "agent" || actor?.kind === "controller") && agentId === actor.id;
    if (isSelf) return;
    if (this._isAgentLeader(actor)) {
      throw this._edgeSelfManagedError();
    }
    throw makeScheduleError("无权修改其他 Agent 的外部自管定时条目，如需调整请派发任务由对方自行修改", 403, "forbidden");
  }

  _assertHubActor(actor, message = "仅机主或总管 Agent (Leader) 可操作中台派发 (driver=hub) 的定时任务") {
    if (!this._isOwner(actor) && !this._isLeader(actor)) {
      throw makeScheduleError(message, 403, "owner_or_leader_required");
    }
  }

  _emitLeaderChanged(actor, action, sch) {
    if (!this._isLeader(actor) || !sch) return;
    const human = formatCronSummary(sch);
    const scheduleDesc = sch.cron_expr && human !== sch.cron_expr ? `${human} (${sch.cron_expr})` : human;
    this.store.emitChange({
      type: "schedule.leader_changed",
      seq: this.store.nextSeq(),
      actorId: actor.id,
      actorName: this._actorDisplayName(actor),
      action,
      scheduleId: sch.id,
      scheduleName: sch.name || sch.id,
      scheduleDesc,
    });
  }

  _validateScheduleSecurity(body, existing, actor, agentId = null) {
    const isOwner = this._isOwner(actor);
    const isLeader = this._isLeader(actor);
    const targetDriver =
      agentId === HUB_SCHEDULE_OWNER
        ? "hub"
        : body.driver !== undefined
          ? (body.driver === "hub" ? "hub" : "edge")
          : (existing?.driver || "edge");
    const isHubTarget = Boolean(existing?.driver === "hub" || targetDriver === "hub");

    // 安全红线：普通 Worker 与 Device 无权创建或修改任何 driver='hub' 定时，防止提示注入高频刷单。
    if (!isOwner && !isLeader && isHubTarget) {
      throw makeScheduleError("仅机主或总管 Agent (Leader) 可创建或修改中台派发 (driver=hub) 的定时任务", 403, "owner_or_leader_required");
    }

    // Edge 自管铁律（白名单默认拒绝）：仅允许 owner 或本人 agent/controller 写入自身 Edge 条目，严禁将 Edge 改为 Hub，
    // 其余一切身份（含 device、其他 agent、越权 leader/controller）一律 403 拒绝。
    if (!isOwner && (existing?.driver === "edge" || targetDriver !== "hub")) {
      if (existing?.driver === "edge" && body.driver === "hub" && this._isAgentLeader(actor)) {
        throw this._edgeSelfManagedError();
      }
      if (existing?.driver === "edge" && body.driver === "hub" && agentId !== actor?.id) {
        this._assertEdgeWriteAllowed(agentId, actor);
      }
      if (targetDriver !== "hub") {
        this._assertEdgeWriteAllowed(agentId, actor);
      } else if (existing?.driver === "edge") {
        throw makeScheduleError("外部自管定时不可直接转为中台派发定时", 403, this._isAgentLeader(actor) ? "edge_self_managed" : "forbidden");
      }
    }

    if (body.task_template && typeof body.task_template === "object") {
      const forbidden = controlKeysIn(body.task_template.params || {});
      if (forbidden.length) {
        throw makeScheduleError(`定时任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, 400, "exec_control_key_forbidden");
      }
      // 仅受控放行模板顶层标量 timeout_sec 与 Playbook 步骤映射（步骤 key 可能叫 verify，与 EXEC_CONTROL_KEYS 同名），
      // 仍严格校验映射值内部（含数组元素）不允许夹带对象或执行控制字段，其余位置（含 params）受 EXEC_CONTROL_KEYS 严格拦截。
      const {
        timeout_sec: topTimeoutSec,
        step_agents: stepAgentsMap,
        instruction_overrides: instrOverridesMap,
        confirm_overrides: confirmOverridesMap,
        ...restTemplate
      } = body.task_template;
      if (topTimeoutSec !== undefined && topTimeoutSec !== null && topTimeoutSec !== "") {
        const n = typeof topTimeoutSec === "object" ? NaN : Number(topTimeoutSec);
        if (!Number.isFinite(n) || n <= 0) {
          throw makeScheduleError("定时任务模板的 timeout_sec 必须是大于 0 的数字", 400, "invalid_timeout_sec");
        }
      }
      for (const mapVal of [stepAgentsMap, instrOverridesMap, confirmOverridesMap]) {
        if (mapVal && typeof mapVal === "object") {
          for (const v of Object.values(mapVal)) {
            if (v && typeof v === "object") {
              const nestedForbidden = controlKeysIn(v);
              if (nestedForbidden.length) {
                throw makeScheduleError(`定时任务模板严禁包含执行控制字段: ${nestedForbidden.join(", ")}`, 400, "exec_control_key_forbidden");
              }
            }
          }
        }
      }
      const forbiddenTop = controlKeysIn(restTemplate);
      if (forbiddenTop.length) {
        throw makeScheduleError(`定时任务模板严禁包含执行控制字段: ${forbiddenTop.join(", ")}`, 400, "exec_control_key_forbidden");
      }
      if (body.task_template.model !== undefined && body.task_template.model !== null && !isValidModelInput(body.task_template.model)) {
        throw makeScheduleError(`非法模型参数: ${String(body.task_template.model).slice(0, 40)}`, 400, "invalid_model");
      }
      if (body.task_template.thinking_level !== undefined) {
        normalizeThinkingLevel(body.task_template.thinking_level, { strict: true });
      }
    }
  }

  _validateHubTemplate(tpl, agentId) {
    if (!tpl || typeof tpl !== "object" || Array.isArray(tpl)) return;
    const rawMode = tpl.mode;
    if (rawMode !== undefined && !["direct", "fanout_summarize", "playbook"].includes(rawMode)) {
      throw makeScheduleError(`无效的定时协作模式: ${rawMode}`, 400, "invalid_mode");
    }
    const mode =
      rawMode || (tpl.playbook_id ? "playbook" : tpl.summarize_by ? "fanout_summarize" : "direct");

    const checkAgentsExist = (ids) => {
      const missing = ids.filter((id) => !this.store.getAgent(id));
      if (missing.length) {
        throw makeScheduleError(`目标 Agent 不存在: ${missing.join(", ")}`, 400, "invalid_target");
      }
    };

    const toList = [...new Set(
      (Array.isArray(tpl.to) ? tpl.to : tpl.to ? [tpl.to] : [])
        .map((x) => String(x || "").trim())
        .filter(Boolean)
    )];
    if (toList.length) checkAgentsExist(toList);

    if (mode === "playbook") {
      const pbId = String(tpl.playbook_id || "").trim();
      if (!pbId) {
        throw makeScheduleError("模板模式需要选择协作模板 (playbook_id)", 400, "missing_playbook");
      }
      const pb = typeof this.store.getPlaybook === "function" ? this.store.getPlaybook(pbId) : null;
      if (!pb) {
        throw makeScheduleError(`协作模板不存在: ${pbId}`, 400, "invalid_playbook");
      }
      if (tpl.step_agents && typeof tpl.step_agents === "object") {
        const stepIds = [];
        for (const v of Object.values(tpl.step_agents)) {
          const arr = Array.isArray(v) ? v : [v];
          for (const id of arr) {
            const clean = String(id || "").trim();
            if (clean) stepIds.push(clean);
          }
        }
        checkAgentsExist([...new Set(stepIds)]);
      }
      return;
    }

    if (mode === "fanout_summarize") {
      const sumBy = String(tpl.summarize_by || "").trim();
      if (toList.length < 2) {
        throw makeScheduleError("并行自动汇总模式至少需要选择 2 位执行 Agent", 400, "summarize_requires_multiple_targets");
      }
      if (!sumBy) {
        throw makeScheduleError("请选择负责综合汇总的 Agent (summarize_by)", 400, "missing_summarizer");
      }
      checkAgentsExist([sumBy]);
      return;
    }

    if (agentId === HUB_SCHEDULE_OWNER && toList.length === 0) {
      throw makeScheduleError("请至少选择 1 位执行 Agent", 400, "missing_target");
    }
  }

  upsertForAgent(agentId, scheduleId, body = {}, { actor = null, now = Date.now() } = {}) {
    const existing = this.store.getSchedule(agentId, scheduleId);
    const isVirtualHub = agentId === HUB_SCHEDULE_OWNER;
    if (isVirtualHub) {
      if (body.driver !== undefined && body.driver !== "hub") {
        throw makeScheduleError("中台定时任务仅支持 driver=hub", 400, "invalid_driver");
      }
    } else {
      const agent = this.store.getAgent(agentId);
      const controller = !agent && typeof this.store.getController === "function"
        ? this.store.getController(agentId)
        : null;
      if (!agent && !(controller && !controller.revoked) && !(existing && existing.driver === "hub")) {
        throw makeScheduleError(`Agent 不存在: ${agentId}`, 404, "not_found");
      }
    }
    this._validateScheduleSecurity(body, existing, actor, agentId);

    const driver = isVirtualHub
      ? "hub"
      : (body.driver !== undefined ? body.driver : existing?.driver) === "hub"
        ? "hub"
        : "edge";
    const cronRaw = body.cron_expr !== undefined
      ? String(body.cron_expr || "").trim()
      : (existing?.cron_expr || "");
    const parsedCron = cronRaw ? parseCronExpr(cronRaw) : null;

    const defaultTz = this._defaultTimezone();
    const timezone = normalizeTimezone(
      body.timezone !== undefined ? body.timezone : (existing?.timezone || defaultTz),
      defaultTz
    );

    const everyMin = body.every !== undefined ? parseEveryToMinutes(body.every) : null;
    const explicitIntervalProvided =
      everyMin !== null || (body.interval_min !== undefined && body.interval_min !== null && body.interval_min !== "");
    let intervalMin;
    if (everyMin !== null) {
      intervalMin = everyMin;
    } else if (explicitIntervalProvided) {
      intervalMin = Math.max(1, Math.trunc(Number(body.interval_min) || 60));
    } else if (parsedCron) {
      intervalMin = estimateCronIntervalMin(parsedCron, now, timezone);
    } else {
      intervalMin = existing?.interval_min || 60;
    }

    if (driver === "hub" && !parsedCron && !explicitIntervalProvided && !existing) {
      throw makeScheduleError("中台定时任务请填写有效的 5 段 Cron 表达式或周期（every / interval_min）", 400, "missing_schedule_time");
    }

    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : (existing ? existing.enabled : true);
    const resumedFromPaused = Boolean(existing && !existing.enabled && enabled);
    const explicitLastRun = body.last_run_at !== undefined && body.last_run_at !== null
      ? Number(body.last_run_at)
      : undefined;
    const timingChanged =
      !existing ||
      existing.driver !== driver ||
      (body.cron_expr !== undefined && cronRaw !== (existing.cron_expr || "")) ||
      (body.timezone !== undefined && timezone !== (existing.timezone || defaultTz)) ||
      (explicitIntervalProvided && intervalMin !== Number(existing.interval_min || 60));

    // ≥30 分钟防刷护栏：总管新建、排期发生实际变更或从暂停恢复启用时，校验最小相邻触发间隔。
    // 若修改机主高频定时的非排期字段（如改名、暂停，即使重传了相同排期字段），则跳过护栏不误拦。
    const isLeaderActor = this._isLeader(actor);
    if (driver === "hub" && isLeaderActor && (!existing || timingChanged || resumedFromPaused)) {
      const effectiveMinInterval = parsedCron
        ? Math.min(
            minCronIntervalMin(parsedCron, now, timezone),
            explicitIntervalProvided ? intervalMin : Infinity
          )
        : intervalMin;
      if (effectiveMinInterval < LEADER_MIN_INTERVAL_MIN) {
        throw makeScheduleError(
          "为防高频误触发耗尽额度，总管 Agent 仅可设置周期不少于 30 分钟的中台定时；更高频定时请由机主在控制台设置",
          400,
          "leader_interval_too_short"
        );
      }
    }

    const effectiveTemplate = body.task_template !== undefined ? body.task_template : existing?.task_template;
    if (driver === "hub") {
      this._validateHubTemplate(effectiveTemplate, agentId);
    }

    const recordRun = Boolean(body.run);

    const anchorMs = explicitLastRun ?? existing?.last_tick_at ?? existing?.last_run_at ?? now;

    // 兼容显式传入短于 Cron 周期的 interval_min 探针场景
    const cronApproxMin = parsedCron ? estimateCronIntervalMin(parsedCron, anchorMs, timezone) : null;
    const preferInterval = Boolean(
      driver === "edge" &&
      explicitIntervalProvided &&
      cronApproxMin !== null &&
      intervalMin < cronApproxMin
    );

    let nextRunAt = existing?.next_run_at ?? null;
    const scheduleAnchorChanged = timingChanged || explicitLastRun !== undefined;

    if (enabled) {
      if (driver === "hub") {
        if (!existing || resumedFromPaused || !existing.next_run_at || scheduleAnchorChanged) {
          nextRunAt = computeNextRunTimestamp({
            cronExpr: parsedCron,
            intervalMin,
            timezone,
            afterMs: now,
            preferInterval: false,
          });
        }
      } else if (!existing || resumedFromPaused || !existing.next_run_at || scheduleAnchorChanged) {
        // 从静默恢复监控时以当前时刻起算，避免刚点恢复就立刻误报超时
        const effectiveAnchor = resumedFromPaused && explicitLastRun === undefined ? now : anchorMs;
        nextRunAt = computeNextRunTimestamp({
          cronExpr: parsedCron,
          intervalMin,
          timezone,
          afterMs: effectiveAnchor,
          preferInterval,
        });
        // 缩短或修改已有外部自管条目周期时若按旧锚点已过期，改按当前时刻推算，防止保存瞬间误炸超时告警
        if (existing && scheduleAnchorChanged && explicitLastRun === undefined && !resumedFromPaused && nextRunAt <= now) {
          nextRunAt = computeNextRunTimestamp({
            cronExpr: parsedCron,
            intervalMin,
            timezone,
            afterMs: now,
            preferInterval,
          });
        }
      }
    } else {
      nextRunAt = null;
    }

    const graceSec = body.grace_sec !== undefined
      ? (body.grace_sec === null || body.grace_sec === "" ? null : Math.max(0, Math.trunc(Number(body.grace_sec))))
      : existing?.grace_sec;

    const rawContextMode = body.context_mode !== undefined
      ? body.context_mode
      : (existing?.context_mode || (driver === "edge" ? "rolling" : "per_run"));
    const contextMode = rawContextMode === "rolling" ? "rolling" : "per_run";
    const pinnedContextId = contextMode === "rolling"
      ? (body.pinned_context_id || existing?.pinned_context_id || randomId("ctx"))
      : null;

    const triggerable = body.triggerable !== undefined
      ? Boolean(body.triggerable)
      : existing
        ? existing.triggerable
        : driver === "hub";

    const normalizedTemplate =
      body.task_template !== undefined
        ? (body.task_template && typeof body.task_template === "object"
            ? {
                ...body.task_template,
                ...(body.task_template.model !== undefined
                  ? { model: String(body.task_template.model || "").trim() }
                  : {}),
                ...(body.task_template.thinking_level !== undefined
                  ? { thinking_level: normalizeThinkingLevel(body.task_template.thinking_level, { strict: true }) }
                  : {}),
                ...(body.task_template.timeout_sec !== undefined &&
                body.task_template.timeout_sec !== null &&
                body.task_template.timeout_sec !== ""
                  ? { timeout_sec: clampTimeoutSec(body.task_template.timeout_sec) }
                  : {}),
              }
            : body.task_template)
        : existing?.task_template;

    const actorAuditId = this._actorAuditId(actor);
    const leaderAction =
      driver === "hub" && isLeaderActor
        ? !existing
          ? "created"
          : existing.enabled && !enabled
            ? "paused"
            : !existing.enabled && enabled
              ? "resumed"
              : "updated"
        : null;

    const sch = this.store.transaction(() => {
      const saved = this.store.upsertSchedule({
        id: scheduleId,
        agent_id: agentId,
        name: body.name !== undefined ? body.name : (existing?.name || scheduleId),
        driver,
        cron_expr: cronRaw,
        interval_min: intervalMin,
        timezone,
        grace_sec: graceSec,
        summary: body.summary !== undefined ? body.summary : existing?.summary,
        task_template: normalizedTemplate,
        context_mode: contextMode,
        pinned_context_id: pinnedContextId,
        overlap_policy: body.overlap_policy !== undefined ? body.overlap_policy : existing?.overlap_policy,
        misfire_policy: body.misfire_policy !== undefined ? body.misfire_policy : existing?.misfire_policy,
        triggerable,
        next_run_at: nextRunAt,
        last_tick_at: explicitLastRun !== undefined ? explicitLastRun : undefined,
        last_run_at: explicitLastRun,
        last_task_id: body.last_task_id,
        alerted_missed_at: !enabled || resumedFromPaused || explicitLastRun !== undefined || (existing && scheduleAnchorChanged) ? null : undefined,
        enabled,
        ...(existing ? {} : { created_by: actorAuditId }),
        updated_by: actorAuditId,
        now,
      });
      if (leaderAction) {
        this._emitLeaderChanged(actor, leaderAction, saved);
      }
      return saved;
    });

    if (recordRun) {
      if (driver === "hub") {
        const triggered = this.triggerNow(agentId, sch.id, {
          fromNode: (actor?.kind === "agent" || actor?.kind === "controller") ? actor.id : "owner",
          title: body.task_title || "",
          inputText: body.input_text || "",
          contextId: body.context_id || "",
          actor,
          now,
        });
        const tasks = triggered.tasks || [];
        return {
          schedule: this.store.getSchedule(agentId, scheduleId),
          task: tasks[0] || null,
          ...(tasks.length > 1 ? { tasks } : {}),
          ...(triggered.workflow_run ? { workflow_run: triggered.workflow_run } : {}),
        };
      }
      // 兼容按旧提示词发送 PUT .../schedules/<id> {"run":true} 的外部 Bot：
      // 统一按一次成功打卡入账，不再向其收件箱反向塞入待办任务消耗额外 Token。
      const edgeRes = this.recordEdgeRun(
        agentId,
        sch.id,
        { outcome: "completed", summary: body.summary || body.input_text || "" },
        { actor, now }
      );
      return { schedule: edgeRes.schedule, task: null };
    }

    return { schedule: this.store.getSchedule(agentId, scheduleId), task: null };
  }

  _findHubSchedule(scheduleId) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return null;
    const direct = this.store.getSchedule(HUB_SCHEDULE_OWNER, sid);
    if (direct && direct.driver === "hub") return direct;
    const rows = this.store
      .listSchedules()
      .filter((s) => s.id === sid && s.driver === "hub")
      .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
    return rows[0] || null;
  }

  _findEdgeSchedule(scheduleId) {
    const sid = String(scheduleId || "").trim();
    if (!sid) return null;
    return this.store.listSchedules().find((s) => s.id === sid && s.driver === "edge") || null;
  }

  upsertHubSchedule(scheduleId, body = {}, { actor = null, now = Date.now() } = {}) {
    this._assertHubActor(actor);
    let sid = String(scheduleId || body.id || "").trim();
    if (!sid) {
      const base = sanitizeSlug(body.name || body.task_template?.title || "job", "job");
      sid = base;
      if (this._findHubSchedule(sid) || this._findEdgeSchedule(sid)) {
        sid = `${base}-${randomId().slice(0, 4)}`;
      }
    }
    const existing = this._findHubSchedule(sid);
    if (!existing && this._findEdgeSchedule(sid)) {
      throw this._edgeSelfManagedError();
    }
    const ownerAgentId = existing ? existing.agent_id : HUB_SCHEDULE_OWNER;
    return this.upsertForAgent(ownerAgentId, sid, { ...body, driver: "hub" }, { actor, now });
  }

  triggerHubSchedule(scheduleId, opts = {}) {
    this._assertHubActor(opts.actor);
    const existing = this._findHubSchedule(scheduleId);
    if (!existing) {
      if (this._findEdgeSchedule(scheduleId)) throw this._edgeSelfManagedError();
      throw makeScheduleError(`中台定时条目不存在: ${scheduleId}`, 404, "not_found");
    }
    return this.triggerNow(existing.agent_id, existing.id, opts);
  }

  ackHubSchedule(scheduleId, opts = {}) {
    this._assertHubActor(opts.actor);
    const existing = this._findHubSchedule(scheduleId);
    if (!existing) {
      if (this._findEdgeSchedule(scheduleId)) throw this._edgeSelfManagedError();
      throw makeScheduleError(`中台定时条目不存在: ${scheduleId}`, 404, "not_found");
    }
    return this.acknowledge(existing.agent_id, existing.id, opts);
  }

  deleteHubSchedule(scheduleId, opts = {}) {
    this._assertHubActor(opts.actor);
    const existing = this._findHubSchedule(scheduleId);
    if (!existing) {
      if (this._findEdgeSchedule(scheduleId)) throw this._edgeSelfManagedError();
      return false;
    }
    return this.deleteForAgent(existing.agent_id, existing.id, opts);
  }

  // 立即派发一次定时任务（供 Web 控制台「立即运行」或 Hub Cron 到期共用）。
  triggerNow(agentId, scheduleId, {
    fromNode = "owner",
    source = "cron",
    title = "",
    inputText = "",
    contextId = "",
    idempotencyKey = "",
    targetsOverride = null,
    stepAgentsOverride = null,
    actor = null,
    advanceNextRunAt = null,
    now = Date.now(),
  } = {}) {
    return this.store.transaction(() => {
      const sch = this.store.getSchedule(agentId, scheduleId);
      if (!sch) throw makeScheduleError(`定时条目不存在: ${scheduleId}`, 404, "not_found");
      if (sch.driver === "edge" && !sch.triggerable) {
        throw makeScheduleError(`外部自管定时任务「${sch.name}」未开启反向触发能力`, 409, "not_triggerable");
      }

      const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
      const mode =
        sch.driver === "hub"
          ? tpl.mode || (tpl.playbook_id ? "playbook" : tpl.summarize_by ? "fanout_summarize" : "direct")
          : "direct";

      const finalContextId =
        String(contextId || "").trim() ||
        (sch.context_mode === "rolling" ? (sch.pinned_context_id || randomId("ctx")) : randomId("ctx"));

      const taskTitle =
        String(title || tpl.title || "").trim() ||
        `${sch.driver === "hub" ? "[定时调度]" : "[定时触发]"} ${sch.name}`;
      const promptText =
        String(inputText || tpl.input_text || sch.summary || "").trim() ||
        `定时任务「${sch.name}」开始执行`;

      const tplThinking = normalizeThinkingLevel(tpl.thinking_level ?? "", { strict: true });
      const idemScope = `schedule_trigger:${sch.agent_id}:${sch.id}`;
      let res;

      if (mode === "playbook" || mode === "fanout_summarize") {
        if (!this.workflowService) {
          throw makeScheduleError("WorkflowService 未就绪，无法触发多步/汇总定时任务", 500, "no_workflow_service");
        }
        if (idempotencyKey) {
          const cached = this.store.getIdempotency(idemScope, idempotencyKey);
          if (cached) return cached;
        }
        if (mode === "playbook") {
          const effectiveStepAgents =
            stepAgentsOverride && typeof stepAgentsOverride === "object"
              ? stepAgentsOverride
              : (tpl.step_agents && typeof tpl.step_agents === "object" ? tpl.step_agents : {});
          res = this.workflowService.startRun({
            fromNode,
            playbookId: String(tpl.playbook_id || "").trim(),
            title: taskTitle,
            goalText: promptText,
            stepAgents: effectiveStepAgents,
            skipSteps: Array.isArray(tpl.skip_steps) ? tpl.skip_steps : [],
            instructionOverrides: tpl.instruction_overrides && typeof tpl.instruction_overrides === "object" ? tpl.instruction_overrides : null,
            confirmOverrides: tpl.confirm_overrides && typeof tpl.confirm_overrides === "object" ? tpl.confirm_overrides : null,
            skipConfirm: tpl.skip_confirm !== false,
            contextId: finalContextId,
            scheduleId: sch.id,
            priority: tpl.priority ?? 5,
            thinkingLevel: tplThinking,
            timeoutSec: tpl.timeout_sec,
            maxRetries: tpl.max_retries,
            actor,
          });
        } else {
          const overrideList = Array.isArray(targetsOverride)
            ? targetsOverride.map((x) => String(x || "").trim()).filter(Boolean)
            : [];
          const rawTargets = overrideList.length ? overrideList : (tpl.to || []);
          const targets = (Array.isArray(rawTargets) ? rawTargets : [rawTargets]).map((x) => String(x || "").trim()).filter(Boolean);
          const sumBy = String(tpl.summarize_by || "").trim();
          const sumInstr =
            String(tpl.summarize_prompt || "").trim() ||
            "请汇总上一步所有 Agent 的调研/执行结果与附件，进行对比去重与交叉核对，输出一份条理清晰的最终结论。";
          const safeParams = tpl.params && typeof tpl.params === "object" && !Array.isArray(tpl.params) ? tpl.params : {};
          const steps = [
            {
              key: "parallel",
              name: targets.length > 1 ? "多方并行执行" : "执行任务",
              mode: targets.length > 1 ? "parallel" : "single",
              instruction: promptText,
              agents: targets,
              confirm_after: false,
              optional: false,
              model: String(tpl.model || "").trim(),
              thinking_level: tplThinking,
              ...(Object.keys(safeParams).length ? { params: safeParams } : {}),
            },
            {
              key: "summarize",
              name: "综合汇总结论",
              mode: "single",
              instruction: sumInstr,
              agents: [sumBy],
              confirm_after: false,
              optional: false,
              thinking_level: tplThinking,
            },
          ];
          res = this.workflowService.startRun({
            fromNode,
            title: taskTitle,
            goalText: promptText,
            steps,
            contextId: finalContextId,
            scheduleId: sch.id,
            skipConfirm: tpl.skip_confirm !== false,
            priority: tpl.priority ?? 5,
            thinkingLevel: tplThinking,
            timeoutSec: tpl.timeout_sec,
            maxRetries: tpl.max_retries,
            actor,
          });
        }
      } else {
        const overrideList = Array.isArray(targetsOverride)
          ? targetsOverride.map((x) => String(x || "").trim()).filter(Boolean)
          : [];
        const rawTargets = overrideList.length
          ? overrideList
          : (sch.driver === "hub" && tpl.to ? tpl.to : [agentId]);
        const targets = (Array.isArray(rawTargets) ? rawTargets : [rawTargets]).map((x) => String(x || "").trim()).filter(Boolean);
        if (!targets.length || (targets.length === 1 && targets[0] === HUB_SCHEDULE_OWNER)) {
          throw makeScheduleError("请先为该中台定时任务选择至少 1 位执行 Agent", 400, "missing_target");
        }

        res = this.taskService.dispatchTasks({
          fromNode,
          to: targets,
          title: taskTitle,
          inputText: promptText,
          params: tpl.params && typeof tpl.params === "object" ? tpl.params : {},
          model: tpl.model || "",
          thinkingLevel: tplThinking,
          priority: tpl.priority ?? 5,
          timeoutSec: tpl.timeout_sec,
          maxRetries: tpl.max_retries,
          contextId: finalContextId,
          source,
          scheduleId: sch.id,
          idempotencyKey,
          actor,
        });
      }

      const primaryTask = res.tasks[0] || null;
      const nextRunPatch = advanceNextRunAt !== null
        ? advanceNextRunAt
        : sch.enabled && sch.cron_expr
          ? nextCronRunMs(sch.cron_expr, now, sch.timezone || DEFAULT_TIMEZONE)
          : sch.enabled
            ? now + Math.max(sch.interval_min, 1) * 60_000
            : null;

      const updatedSchedule = this.store.upsertSchedule(
        {
          id: sch.id,
          agent_id: sch.agent_id,
          pinned_context_id: sch.context_mode === "rolling" ? finalContextId : null,
          last_tick_at: now,
          last_run_at: now,
          last_outcome: null,
          last_task_id: primaryTask?.id ?? sch.last_task_id,
          next_run_at: nextRunPatch,
          alerted_missed_at: null,
          now,
        },
        { eventType: null }
      );

      const out = {
        schedule: updatedSchedule,
        context_id: res.context_id,
        tasks: res.tasks,
        task: primaryTask,
        ...(res.workflow_run ? { workflow_run: res.workflow_run } : {}),
      };
      if ((mode === "playbook" || mode === "fanout_summarize") && idempotencyKey) {
        this.store.saveIdempotency(idemScope, idempotencyKey, out);
      }
      return out;
    });
  }

  // 外部自管定时任务跑完单步报备入口：
  // 平时成功或 noop 仅记录打卡轨迹（零任务噪音、零线程刷屏）；仅当失败、带附件或显式要求 record_task:true 时落地终态任务。
  recordEdgeRun(agentId, scheduleId, body = {}, { actor = null, idempotencyKey = "", now = Date.now() } = {}) {
    const idemKey = String(
      idempotencyKey || body.window_key || body.idempotency_key || body.client_token || ""
    ).trim();
    const idemScope = `schedule_run:${agentId}:${scheduleId}`;

    return this.store.transaction(() => {
      this._assertEdgeWriteAllowed(agentId, actor);
      const agent = this.store.getAgent(agentId);
      const controller = !agent && typeof this.store.getController === "function"
        ? this.store.getController(agentId)
        : null;
      if (!agent && !(controller && !controller.revoked)) {
        throw makeScheduleError(`Agent 不存在: ${agentId}`, 404, "not_found");
      }
      if (agent) this.store.touchAgentSeen(agentId, now);

      let sch = this.store.getSchedule(agentId, scheduleId);
      if (sch && sch.driver === "hub") {
        throw makeScheduleError("该定时条目由中台统一派发 (driver=hub)，不可作为外部自管条目上报", 409, "hub_schedule_managed_by_hub");
      }

      if (idemKey) {
        const cached = this.store.getIdempotency(idemScope, idemKey);
        if (cached) {
          return {
            ...cached,
            idempotent: true,
            muted: sch ? !sch.enabled : false,
            muted_schedules: this.store.listMutedScheduleIds(agentId),
          };
        }
      }

      const nameArg = typeof body.name === "string" ? body.name.trim() : "";
      const cronArg = typeof body.cron_expr === "string" ? body.cron_expr.trim() : "";
      const tzArg = typeof body.timezone === "string" ? body.timezone.trim() : "";
      const hasEvery = body.every !== undefined && body.every !== null && String(body.every).trim() !== "";
      const hasInterval = body.interval_min !== undefined && body.interval_min !== null && body.interval_min !== "";

      if (!sch) {
        // 首次上报自动建档（默认 triggerable=false 纯观测不介入，context_mode='rolling' 避免碎片线程）
        sch = this.upsertForAgent(
          agentId,
          scheduleId,
          {
            name: nameArg || scheduleId,
            driver: "edge",
            ...(cronArg ? { cron_expr: cronArg } : {}),
            ...(hasEvery ? { every: body.every } : {}),
            ...(hasInterval ? { interval_min: body.interval_min } : {}),
            ...(tzArg ? { timezone: tzArg } : {}),
            ...(body.grace_sec !== undefined ? { grace_sec: body.grace_sec } : {}),
            context_mode: body.context_mode === "per_run" ? "per_run" : "rolling",
            triggerable: Boolean(body.triggerable),
          },
          { actor, now }
        ).schedule;
      } else if (nameArg || cronArg || tzArg || hasEvery || hasInterval || body.grace_sec !== undefined) {
        // 仅当显式传入非空的排期字段时才更新，防止普通 ok/fail 上报空串清空既有 cron 或重置时区
        sch = this.upsertForAgent(
          agentId,
          scheduleId,
          {
            ...(nameArg ? { name: nameArg } : {}),
            ...(cronArg ? { cron_expr: cronArg } : {}),
            ...(hasEvery ? { every: body.every } : {}),
            ...(hasInterval ? { interval_min: body.interval_min } : {}),
            ...(tzArg ? { timezone: tzArg } : {}),
            ...(body.grace_sec !== undefined ? { grace_sec: body.grace_sec } : {}),
          },
          { actor, now }
        ).schedule;
      }

      const outcome = normalizeOutcome(body);
      const durationMs =
        body.duration_ms !== undefined && body.duration_ms !== null && Number.isFinite(Number(body.duration_ms))
          ? Math.max(0, Math.trunc(Number(body.duration_ms)))
          : null;

      const parsedCron = sch.cron_expr ? parseCronExpr(sch.cron_expr) : null;
      let nextRunAt = null;
      if (sch.enabled) {
        if (parsedCron) {
          nextRunAt = computeEdgeNextCronRunMs(parsedCron, now, sch.timezone || this._defaultTimezone());
        } else {
          // 按「本次开工时刻 (now - durationMs) + 周期」推算下次排期起点，消除因执行耗时波动导致的预期时间持续后漂
          const stepMs = Math.max(Number(sch.interval_min || 60), 1) * 60_000;
          const startedAt = durationMs !== null ? Math.max(0, now - durationMs) : now;
          nextRunAt = startedAt + stepMs > now ? startedAt + stepMs : now + stepMs;
        }
      }

      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      const shouldArchiveTask =
        outcome === "failed" || attachments.length > 0 || body.record_task === true;

      let task = null;
      if (!shouldArchiveTask) {
        const nextTicks = [
          ...(Array.isArray(sch.recent_ticks) ? sch.recent_ticks : []),
          {
            at: now,
            outcome,
            duration_ms: durationMs,
            summary: String(body.summary || body.text || "").slice(0, 300),
          },
        ].slice(-20);

        sch = this.store.upsertSchedule(
          {
            id: sch.id,
            agent_id: agentId,
            last_tick_at: now,
            ...(outcome === "completed" ? { last_run_at: now } : {}),
            ...(durationMs !== null ? { last_duration_ms: durationMs } : {}),
            last_outcome: outcome,
            next_run_at: nextRunAt,
            alerted_missed_at: null,
            recent_ticks: nextTicks,
            now,
          },
          { eventType: "schedule.ticked", includeActorScope: false }
        );
      } else {
        const finalContextId =
          String(body.context_id || "").trim() ||
          (sch.context_mode === "rolling" ? (sch.pinned_context_id || randomId("ctx")) : randomId("ctx"));

        task = this.taskService.ingestScheduleTask({
          agentId,
          scheduleId: sch.id,
          outcome,
          title: body.title || `[定时自报] ${sch.name}`,
          inputText: body.input_text || sch.summary || sch.name,
          summary: body.summary || "",
          text: body.text || "",
          error: body.error || "",
          data: body.data || {},
          artifacts: body.artifacts || [],
          usage: body.usage || null,
          attachments,
          contextId: finalContextId,
          durationMs,
          actor,
          now,
        });

        sch = this.store.upsertSchedule(
          {
            id: sch.id,
            agent_id: agentId,
            pinned_context_id: sch.context_mode === "rolling" ? finalContextId : null,
            last_tick_at: now,
            last_run_at: now,
            ...(durationMs !== null ? { last_duration_ms: durationMs } : {}),
            last_outcome: outcome,
            last_task_id: task.id,
            next_run_at: nextRunAt,
            alerted_missed_at: null,
            now,
          },
          { eventType: null }
        );
      }

      const { recent_ticks: _omitTicks, ...cleanSchedule } = sch || {};
      const resultPayload = {
        schedule: cleanSchedule,
        outcome,
        task,
        muted: !sch.enabled,
        muted_schedules: this.store.listMutedScheduleIds(agentId),
      };
      if (idemKey) {
        this.store.saveIdempotency(idemScope, idemKey, resultPayload);
      }
      return resultPayload;
    });
  }

  _recordHubDispatchFailure(sch, agents, { dueAt, nextFutureAt = null, graceMs = 60_000, err, now = Date.now(), failedOut = null } = {}) {
    const reason = sanitizeAlertDetail(err?.message || String(err || "定时派发异常"), 160);
    const prevTicks = Array.isArray(sch.recent_ticks) ? [...sch.recent_ticks] : [];
    const lastTk = prevTicks.length ? prevTicks[prevTicks.length - 1] : null;
    const sameDue = Boolean(lastTk && lastTk.outcome === "failed" && Number(lastTk.due_at || 0) === Number(dueAt || 0));

    if (sameDue && now - Number(lastTk.at || 0) < 60_000) {
      return;
    }

    const attempts = sameDue ? Number(lastTk.attempts || 1) + 1 : 1;
    const exhausted = Boolean(
      attempts >= 3 ||
      (nextFutureAt !== null && nextFutureAt !== undefined && now >= nextFutureAt) ||
      (dueAt && (now - dueAt) > Math.max(graceMs, 300_000))
    );

    const summary = exhausted
      ? `派发失败(已重试${attempts}次，跳过本轮): ${reason}`
      : `派发失败(第${attempts}次，待重试): ${reason}`;
    const tickEntry = {
      at: now,
      outcome: "failed",
      due_at: dueAt || now,
      attempts,
      duration_ms: 0,
      summary,
    };
    const nextTicks = sameDue
      ? [...prevTicks.slice(0, -1), tickEntry].slice(-20)
      : [...prevTicks, tickEntry].slice(-20);

    const nextRunPatch = exhausted && nextFutureAt !== null && nextFutureAt !== undefined
      ? nextFutureAt
      : (sch.next_run_at ?? (dueAt || null));

    const ag = agents.get(sch.agent_id);
    this.logger?.error?.(
      `[a2a-hub] schedule dispatch failed (${sch.agent_id}/${sch.id}, attempt=${attempts}${exhausted ? ", exhausted" : ""}): ${reason}`
    );

    try {
      this.store.upsertSchedule(
        {
          id: sch.id,
          agent_id: sch.agent_id,
          last_tick_at: now,
          last_outcome: "failed",
          next_run_at: nextRunPatch,
          recent_ticks: nextTicks,
          now,
        },
        {
          eventType: attempts === 1 ? "schedule.failed" : "schedule.ticked",
          includeActorScope: false,
          ...(attempts === 1
            ? {
                eventExtra: {
                  agentId: sch.agent_id,
                  agentName: this.store.resolveActorName?.(sch.agent_id) || ag?.name || sch.agent_id,
                  scheduleName: sch.name,
                  reason,
                  attempts,
                },
              }
            : {}),
        }
      );
    } catch (persistErr) {
      this.logger?.error?.(
        `[a2a-hub] persist schedule failure state error (${sch.agent_id}/${sch.id}): ${persistErr?.message || persistErr}`
      );
    }

    if (Array.isArray(failedOut)) {
      failedOut.push({
        agent_id: sch.agent_id,
        id: sch.id,
        error: reason,
        attempts,
        exhausted,
      });
    }
  }

  // 中台周期心跳入口：
  // 1) 扫描到期的 driver='hub' 任务自动派单（默认 misfire_policy='fire_once' 合并补跑一次，overlap_policy='skip' 防重入）；
  // 2) 扫描超过 next_expected_at + grace_sec 仍未报备的外部条目推送单次 schedule.missed 告警。
  tick(now = Date.now()) {
    const dispatched = [];
    const skipped = [];
    const failed = [];
    const missedAlerts = [];

    const allSchedules = this.store.listSchedules();
    if (!allSchedules.length) {
      return { dispatched, skipped, failed, missed_alerts: missedAlerts };
    }

    const agents = new Map(this.store.listAgents().map((a) => [a.id, a]));
    const devices = new Map(this.store.listDevices().map((d) => [d.id, d]));

    for (const sch of allSchedules) {
      if (!sch.enabled) continue;

      try {
        if (sch.driver === "hub") {
          const parsedCron = sch.cron_expr ? parseCronExpr(sch.cron_expr) : null;
          if (!sch.next_run_at) {
            const initNext = computeNextRunTimestamp({
              cronExpr: parsedCron,
              intervalMin: sch.interval_min,
              timezone: sch.timezone || this._defaultTimezone(),
              afterMs: now,
            });
            this.store.upsertSchedule(
              { id: sch.id, agent_id: sch.agent_id, next_run_at: initNext, now },
              { eventType: null }
            );
            continue;
          }

          if (now < Number(sch.next_run_at)) continue;

          const dueAt = Number(sch.next_run_at);
          const nextFutureAt = computeNextRunTimestamp({
            cronExpr: parsedCron,
            intervalMin: sch.interval_min,
            timezone: sch.timezone || this._defaultTimezone(),
            afterMs: now,
          });
          const graceMs = this._effectiveGraceSec(sch) * 1000;

          if (sch.misfire_policy === "skip" && now - dueAt > Math.max(graceMs, 60_000)) {
            this.store.upsertSchedule(
              { id: sch.id, agent_id: sch.agent_id, next_run_at: nextFutureAt, now },
              { eventType: "schedule.ticked", includeActorScope: false }
            );
            skipped.push({ agent_id: sch.agent_id, id: sch.id, reason: "misfire_skipped" });
            continue;
          }

          // 同一到期窗口失败重试冷却期（60s）内不重复拉起派发
          const recentTicks = Array.isArray(sch.recent_ticks) ? sch.recent_ticks : [];
          const lastTk = recentTicks.length ? recentTicks[recentTicks.length - 1] : null;
          if (
            lastTk &&
            lastTk.outcome === "failed" &&
            Number(lastTk.due_at || 0) === dueAt &&
            now - Number(lastTk.at || 0) < 60_000
          ) {
            skipped.push({ agent_id: sch.agent_id, id: sch.id, reason: "failure_cooldown" });
            continue;
          }

          if (sch.overlap_policy !== "allow") {
            const activeRun =
              typeof this.store.hasActiveScheduleWorkflowRun === "function"
                ? this.store.hasActiveScheduleWorkflowRun(sch.id)
                : null;
            let activeTask = null;
            if (!activeRun && sch.last_task_id) {
              const prevTask = this.store.getTask(sch.last_task_id);
              activeTask = prevTask && ACTIVE_STATES.has(prevTask.state) ? prevTask : null;
              if (!activeTask && prevTask) {
                activeTask = this.store.hasActiveScheduleSiblingTask(sch.id, prevTask.context_id);
              }
            }
            if (activeRun || activeTask) {
              const overlapSummary = activeRun
                ? `上轮协作流程 ${activeRun.id} 仍在 ${activeRun.status}`
                : `上轮任务 ${activeTask.id} 仍在 ${activeTask.state}`;
              const nextTicks = [
                ...recentTicks,
                { at: now, outcome: "skipped_overlap", duration_ms: 0, summary: overlapSummary },
              ].slice(-20);
              this.store.upsertSchedule(
                {
                  id: sch.id,
                  agent_id: sch.agent_id,
                  next_run_at: nextFutureAt,
                  recent_ticks: nextTicks,
                  now,
                },
                { eventType: "schedule.ticked", includeActorScope: false }
              );
              skipped.push({ agent_id: sch.agent_id, id: sch.id, reason: "overlap_skipped" });
              continue;
            }
          }

          const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
          const hubMode =
            tpl.mode || (tpl.playbook_id ? "playbook" : tpl.summarize_by ? "fanout_summarize" : "direct");

          let validTargets = null;
          let stepAgentsOverride = null;
          let allTargetsPaused = false;
          let pausedSummary = "目标 Agent 或设备已暂停，本轮跳过";

          if (hubMode === "playbook") {
            const pb = typeof this.store.getPlaybook === "function" ? this.store.getPlaybook(tpl.playbook_id) : null;
            if (pb) {
              const skipSet = new Set((Array.isArray(tpl.skip_steps) ? tpl.skip_steps : []).map((x) => String(x || "").trim()));
              const rawStepAgents = tpl.step_agents && typeof tpl.step_agents === "object" ? tpl.step_agents : {};
              const steps = Array.isArray(pb.steps) ? pb.steps : [];
              const filteredStepAgents = {};
              const pausedStepNames = [];
              let activeStepCount = 0;
              for (let i = 0; i < steps.length; i++) {
                const st = steps[i];
                if (skipSet.has(st.key) || skipSet.has(String(i))) continue;
                activeStepCount += 1;
                const raw = rawStepAgents[st.key] ?? rawStepAgents[String(i)] ?? st.default_agents ?? [];
                const arr = (Array.isArray(raw) ? raw : [raw]).map((x) => String(x || "").trim()).filter(Boolean);
                const enabledArr = arr.filter((id) => this._isAgentUsable(agents.get(id), devices));
                if (enabledArr.length === 0) {
                  pausedStepNames.push(st.name || st.key || `第${i + 1}步`);
                } else {
                  filteredStepAgents[st.key] = enabledArr;
                }
              }
              if (activeStepCount === 0 || pausedStepNames.length > 0) {
                allTargetsPaused = true;
                pausedSummary = pausedStepNames.length
                  ? `步骤「${pausedStepNames.join("、")}」无可用启用 Agent，本轮跳过`
                  : "协作模板无可执行的活跃步骤，本轮跳过";
              } else {
                stepAgentsOverride = filteredStepAgents;
              }
            }
          } else {
            const rawTargets = tpl.to ? (Array.isArray(tpl.to) ? tpl.to : [tpl.to]) : [sch.agent_id];
            validTargets = rawTargets
              .map((id) => String(id || "").trim())
              .filter((id) => this._isAgentUsable(agents.get(id), devices));
            const summarizerUsable =
              hubMode !== "fanout_summarize" ||
              this._isAgentUsable(agents.get(String(tpl.summarize_by || "").trim()), devices);
            allTargetsPaused = !validTargets.length || !summarizerUsable;
          }

          if (allTargetsPaused) {
            const nextTicks = [
              ...recentTicks,
              { at: now, outcome: "skipped_paused", duration_ms: 0, summary: pausedSummary },
            ].slice(-20);
            this.store.upsertSchedule(
              { id: sch.id, agent_id: sch.agent_id, next_run_at: nextFutureAt, recent_ticks: nextTicks, now },
              { eventType: "schedule.ticked", includeActorScope: false }
            );
            skipped.push({ agent_id: sch.agent_id, id: sch.id, reason: "target_paused" });
            continue;
          }

          const winKey = `hub_cron:${sch.agent_id}:${sch.id}:${formatScheduleWindowKey(dueAt, sch.timezone || this._defaultTimezone())}`;
          try {
            const runRes = this.triggerNow(sch.agent_id, sch.id, {
              fromNode: "hub:cron",
              source: "hub_cron",
              idempotencyKey: winKey,
              ...(validTargets ? { targetsOverride: validTargets } : {}),
              ...(stepAgentsOverride ? { stepAgentsOverride } : {}),
              advanceNextRunAt: nextFutureAt,
              now,
            });
            dispatched.push({
              agent_id: sch.agent_id,
              id: sch.id,
              context_id: runRes.context_id,
              task_ids: (runRes.tasks || []).map((t) => t.id),
            });
          } catch (err) {
            this._recordHubDispatchFailure(sch, agents, {
              dueAt,
              nextFutureAt,
              graceMs,
              err,
              now,
              failedOut: failed,
            });
          }
          continue;
        }

        // Edge 任务超时未报检测（expectedAt 已包含 last_duration_ms 耗时补偿）
        const expectedAt = this._resolveExpectedNextAt(sch);
        if (!expectedAt) continue;
        const graceMs = this._effectiveGraceSec(sch) * 1000;
        if (now <= expectedAt + graceMs) continue;
        if (sch.alerted_missed_at) continue;

        if (sch.last_task_id) {
          const lastTask = this.store.getTask(sch.last_task_id);
          if (lastTask && ACTIVE_STATES.has(lastTask.state)) continue;
        }

        const ag = agents.get(sch.agent_id);
        const overdueMin = Math.max(1, Math.round((now - expectedAt) / 60_000));
        const reason = `已超过预期完成窗口 ${overdueMin} 分钟未收到状态上报（排期: ${sch.cron_expr || `每 ${sch.interval_min} 分钟`}）`;
        this.store.upsertSchedule(
          {
            id: sch.id,
            agent_id: sch.agent_id,
            alerted_missed_at: now,
            now,
          },
          {
            eventType: "schedule.missed",
            includeActorScope: false,
            eventExtra: {
              agentId: sch.agent_id,
              agentName: this.store.resolveActorName?.(sch.agent_id) || ag?.name || sch.agent_id,
              scheduleName: sch.name,
              overdueMs: now - expectedAt,
              reason,
            },
          }
        );
        missedAlerts.push({ agent_id: sch.agent_id, id: sch.id, overdue_min: overdueMin });
      } catch (err) {
        this._recordHubDispatchFailure(sch, agents, {
          dueAt: Number(sch.next_run_at || now),
          nextFutureAt: null,
          graceMs: this._effectiveGraceSec(sch) * 1000,
          err,
          now,
          failedOut: failed,
        });
      }
    }

    return { dispatched, skipped, failed, missed_alerts: missedAlerts };
  }

  // 机主确认并消除定时任务的「上次失败 / 超时未报」告警：
  // - failing：只消红旧失败（任务与派发失败 tick），不修改 next_run_at，绝不跳过即将到期的本轮；
  // - missed（超时未报）：清除超时告警并顺延 next_run_at 至下一个周期窗口。
  acknowledge(agentId, scheduleId, { actor = null, now = Date.now() } = {}) {
    return this.store.transaction(() => {
      const sch = this.store.getSchedule(agentId, scheduleId);
      if (!sch) throw makeScheduleError(`定时条目不存在: ${scheduleId}`, 404, "not_found");
      if (actor && !this._isOwner(actor)) {
        if (sch.driver === "hub") {
          this._assertHubActor(actor, "仅机主或总管 Agent (Leader) 可消除中台定时告警");
        } else {
          this._assertEdgeWriteAllowed(agentId, actor);
        }
      }

      const lastTask = sch.last_task_id ? this.store.getTask(sch.last_task_id) : null;
      const isCurrentlyActive = Boolean(
        (lastTask && ACTIVE_STATES.has(lastTask.state)) ||
        (lastTask && this.store.hasActiveScheduleSiblingTask(sch.id, lastTask.context_id))
      );

      if (sch.driver === "hub") {
        this.store.db.prepare(`
          UPDATE tasks
          SET resolved_at = ?
          WHERE schedule_id = ? AND state IN ('failed', 'rejected', 'canceled') AND resolved_at IS NULL
        `).run(now, String(scheduleId));
        // 同步收口关联的 paused_error 协作流程，避免消红后列表仍残留异常状态
        this.store.db.prepare(`
          UPDATE workflow_runs
          SET status = 'canceled', completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE schedule_id = ? AND status = 'paused_error'
        `).run(now, now, String(scheduleId));
      } else if (lastTask?.context_id) {
        this.store.db.prepare(`
          UPDATE tasks
          SET resolved_at = ?
          WHERE schedule_id = ? AND state IN ('failed', 'rejected') AND resolved_at IS NULL
            AND (to_agent_id = ? OR context_id = ?)
        `).run(now, String(scheduleId), String(agentId), String(lastTask.context_id));
      } else {
        this.store.db.prepare(`
          UPDATE tasks
          SET resolved_at = ?
          WHERE to_agent_id = ? AND schedule_id = ? AND state IN ('failed', 'rejected') AND resolved_at IS NULL
        `).run(now, String(agentId), String(scheduleId));
      }

      // 兼容中台派发异常（仅记录在 recent_ticks、未落地 tasks 表的 failed tick）
      const rawTicks = Array.isArray(sch.recent_ticks) ? sch.recent_ticks : [];
      let ticksChanged = false;
      const nextTicks = rawTicks.map((tk) => {
        if (tk && tk.outcome === "failed" && !tk.resolved_at) {
          ticksChanged = true;
          return { ...tk, resolved_at: now };
        }
        return tk;
      });

      const parsedCron = sch.cron_expr ? parseCronExpr(sch.cron_expr) : null;
      const expectedAt = this._resolveExpectedNextAt(sch);
      const graceMs = this._effectiveGraceSec(sch) * 1000;
      const hubFailedCurrentTick = Boolean(
        sch.driver === "hub" &&
        sch.last_outcome === "failed" &&
        sch.next_run_at &&
        Number(sch.last_tick_at || 0) >= Number(sch.next_run_at)
      );
      const canCheckMissed = Boolean(
        sch.enabled &&
        expectedAt &&
        !isCurrentlyActive &&
        !hubFailedCurrentTick &&
        (sch.last_tick_at || sch.last_run_at || sch.driver === "hub" || now > Number(expectedAt) + graceMs)
      );
      const isMissed = Boolean(canCheckMissed && now > Number(expectedAt) + graceMs);

      let nextRunAt = sch.next_run_at;
      if (isMissed) {
        nextRunAt = computeNextRunTimestamp({
          cronExpr: parsedCron,
          intervalMin: sch.interval_min,
          timezone: sch.timezone || this._defaultTimezone(),
          afterMs: now,
        });
      }

      const updated = this.store.upsertSchedule(
        {
          id: sch.id,
          agent_id: sch.agent_id,
          last_outcome: sch.last_outcome === "failed" ? null : sch.last_outcome,
          next_run_at: nextRunAt,
          alerted_missed_at: null,
          ...(ticksChanged ? { recent_ticks: nextTicks } : {}),
          now,
        },
        { eventType: "schedule.acknowledged", includeActorScope: false }
      );
      return { schedule: updated, skipped_window: isMissed };
    });
  }

  deleteForAgent(agentId, scheduleId, { actor = null } = {}) {
    return this.store.transaction(() => {
      const existing = this.store.getSchedule(agentId, scheduleId);
      if (!existing) return false;
      const isOwner = this._isOwner(actor);
      const isLeader = this._isLeader(actor);
      if (existing.driver === "hub") {
        if (!isOwner && !isLeader) {
          throw makeScheduleError("仅机主或总管 Agent (Leader) 可删除中台派发 (driver=hub) 的定时任务", 403, "owner_or_leader_required");
        }
      } else {
        this._assertEdgeWriteAllowed(agentId, actor);
      }
      const deleted = this.store.deleteSchedule(agentId, scheduleId);
      if (deleted && existing.driver === "hub" && isLeader) {
        this._emitLeaderChanged(actor, "deleted", existing);
      }
      return deleted;
    });
  }
}
