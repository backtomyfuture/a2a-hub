// 平台唤醒索引（tenant_wake_index）、租户最早到期时刻计算、按期执行与冷户维护模块。
// 遵循「只允许 cloud/ 导入 src/」，直接复用原核心服务的常量与只读口径，不修改任何主仓表结构。

import { resolveApprovalSettings } from "../src/core/approval-links.mjs";
import { STALE_MIN } from "../src/core/config.mjs";
import { COORDINATOR_ORIGIN, DEFAULT_FINDING_COALESCE_MS } from "../src/core/coordinator-service.mjs";
import { HOOK_DEDUP_PREFIX, PENDING_HOOK_PREFIX } from "../src/core/event-hooks.mjs";
import { PENDING_ADVANCE_PREFIX } from "../src/core/run-runtime.mjs";
import { defaultGraceSecForInterval } from "../src/core/schedules.mjs";

export const DEFAULT_IDEMPOTENCY_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const DEFAULT_OAUTH_CLIENT_MAX_AGE_MS = 24 * 3600 * 1000;

const DEFAULT_ORPHAN_MIN = 30;
const DEFAULT_OFFLINE_ORPHAN_MIN = 15;
const DEFAULT_OFFLINE_GRACE_MIN = 15;
const POLL_ORPHAN_GRACE_MIN = 10;

const ACTIVE_TASK_STATES = new Set(["submitted", "working", "input-required", "auth-required"]);
const TERMINAL_TASK_STATES = new Set(["completed", "failed", "canceled", "rejected"]);

export const WAKE_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tenant_wake_index (
  tenant_id       TEXT PRIMARY KEY,
  generation      INTEGER NOT NULL DEFAULT 0,
  dirty           INTEGER NOT NULL DEFAULT 0,
  wake_at         INTEGER,
  reason          TEXT NOT NULL DEFAULT '',
  maintenance_at  INTEGER,
  updated_at      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tenant_wake_due
  ON tenant_wake_index(wake_at) WHERE wake_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tenant_wake_maint
  ON tenant_wake_index(maintenance_at) WHERE maintenance_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tenant_wake_dirty
  ON tenant_wake_index(dirty, updated_at) WHERE dirty = 1;
`;

export function ensureWakeIndexSchema(db) {
  if (!db || typeof db.exec !== "function") {
    throw new Error("需要有效的平台 SQLite DatabaseSync 实例");
  }
  db.exec(WAKE_INDEX_SCHEMA_SQL);
}

function hasTable(db, tableName) {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(String(tableName));
    return Boolean(row);
  } catch {
    return false;
  }
}

function runPlatformTx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

function parseMinSetting(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

function storePrepare(store, sql) {
  if (!store) return null;
  if (typeof store.stmt === "function") return store.stmt(sql);
  if (store.db && typeof store.db.prepare === "function") return store.db.prepare(sql);
  return null;
}

function storeHasTable(store, tableName) {
  const stmt = storePrepare(store, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
  if (!stmt) return false;
  try {
    return Boolean(stmt.get(String(tableName)));
  } catch {
    return false;
  }
}

function isEventTriggerTemplate(tpl) {
  return Boolean(tpl && typeof tpl === "object" && tpl.trigger?.type === "event");
}

function isEdgeUnscheduledTemplate(tpl) {
  return Boolean(tpl && typeof tpl === "object" && tpl._edge_unscheduled === true);
}

function effectiveGraceSec(sch) {
  if (sch.grace_sec !== null && sch.grace_sec !== undefined && Number(sch.grace_sec) >= 0) {
    return Math.trunc(Number(sch.grace_sec));
  }
  return defaultGraceSecForInterval(sch.interval_min);
}

function resolveEdgeExpectedNextAt(sch, tpl) {
  if (isEventTriggerTemplate(tpl) || isEdgeUnscheduledTemplate(tpl)) return null;
  let baseAt = null;
  if (sch.next_run_at !== null && sch.next_run_at !== undefined && Number.isFinite(Number(sch.next_run_at))) {
    baseAt = Number(sch.next_run_at);
  } else {
    const lastAnchor = sch.last_tick_at || sch.last_run_at || null;
    if (lastAnchor !== null && Number.isFinite(Number(lastAnchor))) {
      const intervalMs = Math.max(Number(sch.interval_min || 60), 1) * 60_000;
      baseAt = Number(lastAnchor) + intervalMs;
    }
  }
  if (baseAt === null) return null;
  return baseAt + Math.max(0, Number(sch.last_duration_ms || 0));
}

function hasActiveHubRunForSchedule(store, scheduleId) {
  const sid = String(scheduleId || "").trim();
  if (!sid) return false;
  const wfStmt = storePrepare(
    store,
    "SELECT 1 FROM workflow_runs WHERE schedule_id = ? AND status IN ('running', 'waiting_confirm') LIMIT 1"
  );
  if (wfStmt && wfStmt.get(sid)) return true;

  const coordStmt = storePrepare(
    store,
    `SELECT 1 FROM tasks
     WHERE schedule_id = ?
       AND source = 'coordinator'
       AND json_extract(params_json, '$.coordinator.enabled') = 1
       AND json_extract(params_json, '$.coordinator._origin') = ?
       AND json_extract(params_json, '$.coordinator.round') = 1
       AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
     LIMIT 1`
  );
  if (coordStmt && coordStmt.get(sid, COORDINATOR_ORIGIN)) return true;
  return false;
}

// 检查运行时内是否存在不可跨卸载持久化的内存态回调/重试/定时器；默认安全：任何不确定的活跃态都阻止休眠。
export function collectRuntimeActiveReasons(runtime, now = Date.now()) {
  const reasons = [];
  if (!runtime || typeof runtime !== "object") {
    return ["missing_runtime"];
  }

  if (typeof runtime.isIdle === "function") {
    try {
      const idleRes = runtime.isIdle(now);
      if (typeof idleRes === "boolean") {
        if (!idleRes) {
          let detailed = null;
          if (typeof runtime.getIdleStatus === "function") {
            try {
              const st = runtime.getIdleStatus(now);
              if (st && Array.isArray(st.reasons) && st.reasons.length) {
                detailed = st.reasons.map((r) => String(r));
              }
            } catch {}
          }
          if (detailed && detailed.length) {
            for (const r of detailed) reasons.push(r);
          } else {
            reasons.push("runtime_not_idle");
          }
        }
      } else if (idleRes && typeof idleRes === "object" && typeof idleRes.idle === "boolean") {
        if (!idleRes.idle) {
          if (Array.isArray(idleRes.reasons) && idleRes.reasons.length) {
            for (const r of idleRes.reasons) reasons.push(String(r));
          } else {
            reasons.push("runtime_not_idle");
          }
        }
      } else {
        reasons.push("runtime_idle_unknown");
      }
    } catch {
      reasons.push("runtime_idle_error");
    }
  } else if (typeof runtime.getIdleStatus === "function") {
    try {
      const st = runtime.getIdleStatus(now);
      if (!st || typeof st.idle !== "boolean") {
        reasons.push("runtime_idle_unknown");
      } else if (!st.idle) {
        if (Array.isArray(st.reasons) && st.reasons.length) {
          for (const r of st.reasons) reasons.push(String(r));
        } else {
          reasons.push("runtime_not_idle");
        }
      }
    } catch {
      reasons.push("runtime_idle_error");
    }
  } else {
    reasons.push("runtime_idle_unsupported");
  }

  // 非持久化的前置 HTTP 检查、MCP Events 门铃重试/防抖、唤醒通道复查与负责人合并窗期间必须保活
  const schedules = runtime.schedules;
  if (schedules) {
    if (schedules._tickAsyncRunning || (schedules._inFlightChecks && schedules._inFlightChecks.size > 0)) {
      reasons.push("schedule_http_check_in_flight");
    }
    if (schedules._flushingEventHooks) {
      reasons.push("schedule_event_hook_flushing");
    }
  }

  const mcpEvents = runtime.mcpEvents;
  if (mcpEvents) {
    const hasTimers =
      (mcpEvents._coalesceTimers && mcpEvents._coalesceTimers.size > 0) ||
      (mcpEvents._recheckTimers && mcpEvents._recheckTimers.size > 0) ||
      (mcpEvents._retryTimers && mcpEvents._retryTimers.size > 0);
    const hasDeliveryOrChallenge =
      (mcpEvents._inFlightDeliveryInstances && mcpEvents._inFlightDeliveryInstances.size > 0) ||
      (mcpEvents._dirtyDeliveryInstances && mcpEvents._dirtyDeliveryInstances.size > 0) ||
      (mcpEvents._inFlightChallenges && mcpEvents._inFlightChallenges.size > 0) ||
      (mcpEvents._inFlightSubscribeRolesByActor && mcpEvents._inFlightSubscribeRolesByActor.size > 0) ||
      Number(mcpEvents._inFlightChallengesGlobal || 0) > 0 ||
      (mcpEvents._activeOpsBySubId && mcpEvents._activeOpsBySubId.size > 0);
    let hasInFlight = false;
    if (mcpEvents._inFlightControllers && mcpEvents._inFlightControllers.size > 0) {
      for (const set of mcpEvents._inFlightControllers.values()) {
        if (set && set.size > 0) {
          hasInFlight = true;
          break;
        }
      }
    }
    if (hasTimers || hasDeliveryOrChallenge || hasInFlight) {
      reasons.push("mcp_events_in_flight");
    }
  }

  const wakeChannels = runtime.wakeChannels;
  if (wakeChannels) {
    if (
      (wakeChannels._recheckTimers && wakeChannels._recheckTimers.size > 0) ||
      (wakeChannels._inFlightDeviceWakes && wakeChannels._inFlightDeviceWakes.size > 0)
    ) {
      reasons.push("wake_channels_in_flight");
    }
  }

  const coord = runtime.coordinatorService || runtime.taskService?.coordinatorService;
  if (coord && coord._findingTimers && coord._findingTimers.size > 0) {
    reasons.push("coordinator_finding_timer");
  }

  const broker = runtime.broker;
  if (broker) {
    const waiterCount =
      typeof broker.activeWaiterCount === "function"
        ? Number(broker.activeWaiterCount() || 0)
        : (broker._waiters?.size || broker.waiters?.size || 0);
    if (waiterCount > 0) {
      reasons.push("broker_waiters_active");
    }
  }

  return reasons;
}

// 严格只读计算单户最早业务唤醒时间（wakeAt）与最早冷库维护时间（maintenanceAt）。
// 绝不推进任何业务水位、绝不写表。
export function computeTenantWakeSchedule(
  runtime,
  now = Date.now(),
  {
    approvalTimeoutMin = undefined,
    idempotencyMaxAgeMs = DEFAULT_IDEMPOTENCY_MAX_AGE_MS,
    oauthClientMaxAgeMs = DEFAULT_OAUTH_CLIENT_MAX_AGE_MS,
  } = {}
) {
  const ts = Number(now);
  let wakeAt = null;
  let wakeReason = "";
  let maintenanceAt = null;
  let maintenanceReason = "";

  const considerWake = (candidate, reason) => {
    if (candidate === null || candidate === undefined) return;
    const n = Number(candidate);
    if (!Number.isFinite(n)) return;
    const rounded = Math.ceil(n);
    if (wakeAt === null || rounded < wakeAt) {
      wakeAt = rounded;
      wakeReason = String(reason || "wake");
    }
  };

  const considerMaintenance = (candidate, reason) => {
    if (candidate === null || candidate === undefined) return;
    const n = Number(candidate);
    if (!Number.isFinite(n)) return;
    const rounded = Math.ceil(n);
    if (maintenanceAt === null || rounded < maintenanceAt) {
      maintenanceAt = rounded;
      maintenanceReason = String(reason || "maintenance");
    }
  };

  // 1) 若 runtime 自身实现了 getNextWakeAt(now)，先合并其结果（支持模拟运行时与未来主仓原生实现）
  if (runtime && typeof runtime.getNextWakeAt === "function") {
    const custom = runtime.getNextWakeAt(ts);
    if (typeof custom === "number") {
      considerWake(custom, "runtime.custom");
    } else if (custom && typeof custom === "object") {
      const customWake = custom.wakeAt !== undefined ? custom.wakeAt : custom.wake_at;
      const customMaint = custom.maintenanceAt !== undefined ? custom.maintenanceAt : custom.maintenance_at;
      if (customWake !== undefined && customWake !== null) {
        considerWake(customWake, custom.reason || "runtime.custom");
      }
      if (customMaint !== undefined && customMaint !== null) {
        considerMaintenance(customMaint, custom.maintenanceReason || custom.maintenance_reason || "runtime.maintenance");
      }
    }
  }

  const store = runtime?.store || null;
  if (!store || (!store.db && typeof store.stmt !== "function")) {
    return {
      wakeAt,
      reason: wakeReason,
      maintenanceAt,
      maintenanceReason,
    };
  }

  // 2) 中台定时（Cron / HTTP 前置检查）与外部自管 Edge 漏报监控
  if (storeHasTable(store, "schedules")) {
    const hubRows = storePrepare(
      store,
      "SELECT id, agent_id, driver, cron_expr, interval_min, timezone, grace_sec, task_template_json, next_run_at, last_tick_at, last_run_at, last_duration_ms, last_task_id, alerted_missed_at, recent_ticks_json FROM schedules WHERE enabled = 1"
    ).all();

    for (const row of hubRows) {
      const tpl = safeJsonParse(row.task_template_json, {}) || {};
      if (row.driver === "hub") {
        // 无 Cron 的事件触发器不能因 next_run_at 为空而反复唤醒，仅由 pending_hook:* 驱动
        if (isEventTriggerTemplate(tpl)) continue;
        if (row.next_run_at === null || row.next_run_at === undefined) {
          considerWake(ts, "schedule.init");
          continue;
        }
        const dueAt = Number(row.next_run_at);
        const recentTicks = safeJsonParse(row.recent_ticks_json, []) || [];
        const lastTk = Array.isArray(recentTicks) && recentTicks.length ? recentTicks[recentTicks.length - 1] : null;
        if (
          dueAt <= ts &&
          lastTk &&
          lastTk.outcome === "failed" &&
          Number(lastTk.due_at || 0) === dueAt &&
          ts - Number(lastTk.at || 0) < 60_000
        ) {
          considerWake(Number(lastTk.at) + 60_000, "schedule.cooldown");
        } else {
          considerWake(dueAt, tpl?.check ? "schedule.http_check" : "schedule.cron");
        }
      } else if (row.driver === "edge") {
        if (row.alerted_missed_at !== null && row.alerted_missed_at !== undefined) continue;
        const expectedAt = resolveEdgeExpectedNextAt(row, tpl);
        if (expectedAt === null) continue;
        const graceMs = effectiveGraceSec(row) * 1000;
        const missedAt = expectedAt + graceMs + 1;
        // 若最近归档任务仍在活跃态且已越过宽限，不反复立刻唤醒；由该任务自身租约/截止时间接管
        if (missedAt <= ts && row.last_task_id && storeHasTable(store, "tasks")) {
          const lastTask = storePrepare(store, "SELECT state FROM tasks WHERE id = ?").get(row.last_task_id);
          if (lastTask && ACTIVE_TASK_STATES.has(lastTask.state)) {
            continue;
          }
        }
        considerWake(missedAt, "schedule.edge_missed");
      }
    }
  }

  // 3) 入站事件触发器（pending_hook:*）与 pending_advance:* Outbox，以及 hook_dedup:* 清理
  if (storeHasTable(store, "meta")) {
    const pendingHookRows = storePrepare(
      store,
      "SELECT key, value FROM meta WHERE key LIKE 'pending_hook:%'"
    ).all();
    for (const row of pendingHookRows) {
      const parsed = safeJsonParse(row.value, null);
      if (!parsed || typeof parsed !== "object" || !parsed.schedule_id) {
        considerWake(ts, "event_hook.cleanup");
        continue;
      }
      const fireAt = Number.isFinite(Number(parsed.fire_at)) ? Number(parsed.fire_at) : 0;
      const isRetry = Number(parsed.attempts || 0) > 0;
      if (fireAt > ts) {
        considerWake(fireAt, isRetry ? "event_hook.retry" : "event_hook.fire");
        continue;
      }
      // 已到 fire_at：若同触发器已有活跃流程，则在 expires_at 之前不空转，等待活跃流程结束或 expires_at 超时丢弃
      const schRow = storeHasTable(store, "schedules")
        ? storePrepare(
            store,
            "SELECT id, enabled, driver, task_template_json FROM schedules WHERE id = ? AND driver = 'hub' ORDER BY updated_at DESC LIMIT 1"
          ).get(String(parsed.schedule_id))
        : null;
      const schTpl = schRow ? safeJsonParse(schRow.task_template_json, {}) : null;
      if (schRow && schRow.enabled && isEventTriggerTemplate(schTpl) && hasActiveHubRunForSchedule(store, schRow.id)) {
        const expiresAt = Number.isFinite(Number(parsed.expires_at)) ? Number(parsed.expires_at) : 0;
        if (ts <= expiresAt) {
          considerWake(expiresAt + 1, "event_hook.expire");
        } else {
          considerWake(ts, "event_hook.expire");
        }
      } else {
        considerWake(fireAt, isRetry ? "event_hook.retry" : "event_hook.fire");
      }
    }

    const hasPendingAdvance = storePrepare(
      store,
      `SELECT 1 FROM meta WHERE key LIKE '${PENDING_ADVANCE_PREFIX}%' LIMIT 1`
    ).get();
    if (hasPendingAdvance) {
      considerWake(ts, "workflow.pending_advance");
    }

    // 过期 hook_dedup 纳入冷库维护
    const dedupRows = storePrepare(
      store,
      `SELECT value FROM meta WHERE key LIKE '${HOOK_DEDUP_PREFIX}%'`
    ).all();
    for (const row of dedupRows) {
      const parsed = safeJsonParse(row.value, null);
      const exp = parsed && Number.isFinite(Number(parsed.expires_at)) ? Number(parsed.expires_at) : ts;
      considerMaintenance(exp, "maintenance.hook_dedup");
    }
  }

  // 4) 任务租约回收、审批超时、负责人协作链总时限与未消费 finding
  if (storeHasTable(store, "tasks")) {
    const minLeaseRow = storePrepare(
      store,
      "SELECT MIN(lease_until) AS min_lease FROM tasks WHERE state = 'working' AND lease_until IS NOT NULL"
    ).get();
    if (minLeaseRow && minLeaseRow.min_lease !== null && minLeaseRow.min_lease !== undefined) {
      considerWake(Number(minLeaseRow.min_lease) + 1, "task.lease_expire");
    }

    const minUnleasedRow = storePrepare(
      store,
      "SELECT MIN(updated_at) AS min_upd FROM tasks WHERE state = 'working' AND lease_until IS NULL"
    ).get();
    if (minUnleasedRow && minUnleasedRow.min_upd !== null && minUnleasedRow.min_upd !== undefined) {
      considerWake(Number(minUnleasedRow.min_upd) + STALE_MIN * 60_000 + 1, "task.stale_reclaim");
    }

    const effectiveApprovalTimeoutMin =
      approvalTimeoutMin !== undefined
        ? Number(approvalTimeoutMin)
        : typeof runtime?.approvalLinks?.settings === "function"
          ? Number(runtime.approvalLinks.settings()?.timeoutMin ?? 0)
          : resolveApprovalSettings(typeof runtime?.envResolver === "function" ? runtime.envResolver() || {} : {}).timeoutMin;

    if (Number.isFinite(effectiveApprovalTimeoutMin) && effectiveApprovalTimeoutMin > 0) {
      const minAuthRow = storePrepare(
        store,
        "SELECT MIN(updated_at) AS min_upd FROM tasks WHERE state = 'auth-required'"
      ).get();
      if (minAuthRow && minAuthRow.min_upd !== null && minAuthRow.min_upd !== undefined) {
        considerWake(
          Number(minAuthRow.min_upd) + effectiveApprovalTimeoutMin * 60_000 + 1,
          "task.approval_timeout"
        );
      }
    }

    const minCoordDeadlineRow = storePrepare(
      store,
      `SELECT MIN(CAST(json_extract(params_json, '$.coordinator.deadline_at') AS INTEGER)) AS min_deadline
       FROM tasks
       WHERE source = 'coordinator'
         AND json_extract(params_json, '$.coordinator.enabled') = 1
         AND json_extract(params_json, '$.coordinator._origin') = ?
         AND json_extract(params_json, '$.coordinator.round') = 1
         AND json_extract(params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks')
         AND json_extract(params_json, '$.coordinator.deadline_at') IS NOT NULL`
    ).get(COORDINATOR_ORIGIN);
    if (minCoordDeadlineRow && minCoordDeadlineRow.min_deadline !== null && minCoordDeadlineRow.min_deadline !== undefined) {
      considerWake(Number(minCoordDeadlineRow.min_deadline), "coordinator.deadline");
    }
  }

  // 5) 负责人未消费 finding 合并窗
  if (storeHasTable(store, "task_activities") && typeof store.listRootsWithUnconsumedFindings === "function") {
    const coord = runtime?.coordinatorService || runtime?.taskService?.coordinatorService;
    const coalesceMs = Number.isFinite(Number(coord?.findingCoalesceMs))
      ? Math.max(0, Number(coord.findingCoalesceMs))
      : DEFAULT_FINDING_COALESCE_MS;
    const pendingRoots = store.listRootsWithUnconsumedFindings({ limit: 50, subtaskOnly: true }) || [];
    for (const item of pendingRoots) {
      if (!item?.root_task_id) continue;
      const rootTask = typeof store.getTask === "function" ? store.getTask(item.root_task_id) : null;
      const rc = rootTask?.params?.coordinator;
      if (!rc || !rc.enabled || rc._origin !== COORDINATOR_ORIGIN || rc.stopped) continue;
      if (rc.status !== "running" && rc.status !== "waiting_subtasks") continue;
      if (rc.deadline_at && ts >= Number(rc.deadline_at)) continue;
      const earliestMs = Date.parse(item.earliest_created_at);
      const dueAt = (Number.isFinite(earliestMs) ? earliestMs : ts) + coalesceMs;
      considerWake(dueAt, "coordinator.pending_finding");
    }
  }

  // 6) 运行中工作流步骤任务已全部终态但尚未推进的待对账流程
  if (storeHasTable(store, "workflow_runs") && storeHasTable(store, "tasks")) {
    const runRows = storePrepare(
      store,
      "SELECT id, status, current_step_index, step_states_json FROM workflow_runs WHERE status IN ('running', 'waiting_confirm', 'paused_error') LIMIT 200"
    ).all();
    const getTaskStateStmt = storePrepare(store, "SELECT state FROM tasks WHERE id = ?");
    for (const r of runRows) {
      const stepStates = safeJsonParse(r.step_states_json, []) || [];
      if (!Array.isArray(stepStates) || !stepStates.length) continue;
      const indices =
        r.status === "running"
          ? stepStates.map((st, idx) => (st?.status === "running" ? idx : -1)).filter((i) => i >= 0)
          : [];
      if (r.status === "running" && !indices.length) {
        const curIdx = Number(r.current_step_index ?? 0);
        if (curIdx >= 0 && curIdx < stepStates.length) indices.push(curIdx);
      }
      for (const idx of indices) {
        const taskIds = Array.isArray(stepStates[idx]?.task_ids) ? stepStates[idx].task_ids : [];
        if (!taskIds.length) continue;
        const allTerminal = taskIds.every((tid) => {
          const t = getTaskStateStmt.get(tid);
          return !t || TERMINAL_TASK_STATES.has(t.state);
        });
        if (allTerminal) {
          considerWake(ts, "workflow.reconcile");
          break;
        }
      }
    }
  }

  // 7) 健康巡检（孤儿 submitted 积压、设备离线、Leader 失联），跳过已告警条目防重复空转
  if (runtime?.healthMonitor && runtime?.broker && storeHasTable(store, "tasks") && storeHasTable(store, "agents")) {
    const hm = runtime.healthMonitor;
    const broker = runtime.broker;
    const env = typeof hm.envResolver === "function" ? hm.envResolver() || {} : {};
    const orphanMin = parseMinSetting(env.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
    const offlineGraceMin = parseMinSetting(env.AH_OFFLINE_ALERT_MIN, DEFAULT_OFFLINE_GRACE_MIN);
    const devices = typeof store.listDevices === "function" ? store.listDevices() : [];
    const devMap = new Map(devices.map((d) => [d.id, d]));

    if (orphanMin > 0) {
      const alertedOrphans = hm._alertedOrphanTasks instanceof Map ? hm._alertedOrphanTasks : new Map();
      const agents = typeof store.listAgents === "function" ? store.listAgents() : [];
      const agentMap = new Map(agents.map((a) => [a.id, a]));
      const offlineShortCircuitMin = Math.min(orphanMin, DEFAULT_OFFLINE_ORPHAN_MIN);
      const subRows = storePrepare(
        store,
        `SELECT t.id, t.to_agent_id, t.updated_at, a.device_id, a.transport AS agent_transport, a.poll_interval_min AS agent_poll_min
         FROM tasks t
         JOIN agents a ON a.id = t.to_agent_id
         LEFT JOIN devices d ON d.id = a.device_id
         WHERE t.state = 'submitted'
           AND a.enabled = 1
           AND a.kind != 'controller'
           AND (a.device_id IS NULL OR d.enabled = 1)`
      ).all();

      for (const r of subRows) {
        const alertedRec = alertedOrphans.get(r.id);
        if (alertedRec && Number(alertedRec.updatedAt) === Number(r.updated_at || 0)) {
          continue;
        }
        let isOfflineStandalone = false;
        if (r.device_id) {
          const dev = devMap.get(r.device_id);
          if (dev && !broker.isDeviceOnline(dev, ts) && dev.last_seen_at) continue;
        } else {
          const ag = agentMap.get(r.to_agent_id);
          if (ag) {
            const online = broker.isAgentOnline(ag, devMap, ts);
            const reachable =
              typeof broker.isAgentReachable === "function"
                ? broker.isAgentReachable(ag, devMap, ts, runtime.wakeChannels || null)
                : online;
            if (!online && !reachable) isOfflineStandalone = true;
          }
        }
        const pollMin = r.agent_transport === "poll" ? Number(r.agent_poll_min || 5) || 5 : 0;
        const effectiveMin = isOfflineStandalone
          ? offlineShortCircuitMin
          : pollMin > 0
            ? Math.max(orphanMin, pollMin + POLL_ORPHAN_GRACE_MIN)
            : orphanMin;
        considerWake(Number(r.updated_at || 0) + effectiveMin * 60_000 + 1, "health.orphan_submitted");
      }
    }

    if (offlineGraceMin > 0) {
      const graceMs = offlineGraceMin * 60_000;
      const alertedDevs = hm._alertedOfflineDevices instanceof Set ? hm._alertedOfflineDevices : new Set();
      for (const d of devices) {
        if (!d.enabled || !d.last_seen_at || alertedDevs.has(d.id)) continue;
        const minPoll =
          d.transport === "longpoll"
            ? Math.max(Number(d.poll_interval_min || 5), 2)
            : Math.max(Number(d.poll_interval_min || 5), 1);
        const deadlineMs = minPoll * 60_000 * 1.5 + graceMs;
        considerWake(Number(d.last_seen_at) + deadlineMs + 1, "health.device_offline");
      }

      const alertedLeaders = hm._alertedOfflineLeaders instanceof Set ? hm._alertedOfflineLeaders : new Set();
      const leaders = (typeof store.listAgents === "function" ? store.listAgents({ enabled: true }) : []).filter(
        (a) => a.role === "leader" && a.kind !== "device-worker"
      );
      for (const ag of leaders) {
        if (!ag.last_seen_at || alertedLeaders.has(ag.id)) continue;
        const defaultMin = ag.transport === "webhook" ? 30 : ag.transport === "longpoll" ? 2 : 5;
        const pollMin = Number(ag.poll_interval_min || defaultMin) || defaultMin;
        const leaderWindowMs = Math.max(pollMin * 60_000 * 1.5 + graceMs, 30 * 60_000);
        considerWake(Number(ag.last_seen_at) + leaderWindowMs + 1, "health.agent_offline");
      }
    }
  }

  // 8) 冷库维护来源：过期附件（排除活跃流程保护文件）、幂等记录、未用 OAuth 客户端、MCP 订阅过期
  if (storeHasTable(store, "files")) {
    const fileRows = storePrepare(
      store,
      "SELECT id, expires_at FROM files WHERE expires_at IS NOT NULL ORDER BY expires_at ASC LIMIT 32"
    ).all();
    for (const f of fileRows) {
      if (typeof store.hasActiveWorkflowForFile === "function" && store.hasActiveWorkflowForFile(f.id)) {
        continue;
      }
      considerMaintenance(Number(f.expires_at), "maintenance.files");
      break;
    }
  }

  if (storeHasTable(store, "idempotency")) {
    const minIdem = storePrepare(store, "SELECT MIN(created_at) AS min_created FROM idempotency").get();
    if (minIdem && minIdem.min_created !== null && minIdem.min_created !== undefined) {
      considerMaintenance(Number(minIdem.min_created) + idempotencyMaxAgeMs + 1, "maintenance.idempotency");
    }
  }

  if (storeHasTable(store, "oauth_clients") && storeHasTable(store, "oauth_grants")) {
    const minClient = storePrepare(
      store,
      `SELECT MIN(COALESCE(c.last_used_at, c.created_at)) AS min_used
       FROM oauth_clients c
       WHERE NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)`
    ).get();
    if (minClient && minClient.min_used !== null && minClient.min_used !== undefined) {
      considerMaintenance(Number(minClient.min_used) + oauthClientMaxAgeMs + 1, "maintenance.oauth_clients");
    }
  }

  if (runtime?.mcpEvents?._subsById instanceof Map) {
    for (const sub of runtime.mcpEvents._subsById.values()) {
      if (sub && Number.isFinite(Number(sub.expires_at))) {
        considerMaintenance(Number(sub.expires_at), "maintenance.mcp_events");
      }
    }
  }

  return {
    wakeAt,
    reason: wakeReason,
    maintenanceAt,
    maintenanceReason,
  };
}

// 执行单户所有已到期的业务推进工作（仅在 now >= wakeAt 或崩溃恢复时调用，严禁在预热期提前调用）。
export async function executeTenantDueWork(
  runtime,
  now = Date.now(),
  { approvalTimeoutMin = undefined, logger = null } = {}
) {
  const ts = Number(now);
  const summary = {
    pendingAdvances: null,
    reconciledRuns: null,
    reclaimedStale: null,
    expiredApprovals: null,
    pendingFindings: null,
    scheduleTick: null,
    scheduleTickAsync: null,
    healthEvents: null,
    wakeChannelRetries: null,
    mcpEventsTick: null,
    errors: [],
  };

  const runSync = (label, fn) => {
    try {
      return fn();
    } catch (err) {
      summary.errors.push({ step: label, message: err?.message || String(err) });
      logger?.warn?.(`[wake-index] due work ${label} failed: ${err?.message || err}`);
      return null;
    }
  };

  if (runtime?.runRuntime && typeof runtime.runRuntime.reconcilePendingAdvances === "function") {
    summary.pendingAdvances = runSync("reconcilePendingAdvances", () =>
      runtime.runRuntime.reconcilePendingAdvances({ now: ts })
    );
  }
  if (runtime?.workflowService && typeof runtime.workflowService.reconcileRunningRuns === "function") {
    summary.reconciledRuns = runSync("reconcileRunningRuns", () =>
      runtime.workflowService.reconcileRunningRuns()
    );
  }
  if (runtime?.taskService && typeof runtime.taskService.reclaimStale === "function") {
    summary.reclaimedStale = runSync("reclaimStale", () =>
      runtime.taskService.reclaimStale(ts)
    );
  }
  if (runtime?.taskService && typeof runtime.taskService.expireApprovals === "function") {
    const timeoutMin =
      approvalTimeoutMin !== undefined
        ? Number(approvalTimeoutMin)
        : typeof runtime?.approvalLinks?.settings === "function"
          ? Number(runtime.approvalLinks.settings()?.timeoutMin ?? 0)
          : resolveApprovalSettings(typeof runtime?.envResolver === "function" ? runtime.envResolver() || {} : {}).timeoutMin;
    if (Number.isFinite(timeoutMin) && timeoutMin > 0) {
      summary.expiredApprovals = runSync("expireApprovals", () =>
        runtime.taskService.expireApprovals(timeoutMin, ts)
      );
    }
  }
  const coord = runtime?.coordinatorService || runtime?.taskService?.coordinatorService;
  if (coord && typeof coord.reconcilePendingFindings === "function") {
    summary.pendingFindings = runSync("reconcilePendingFindings", () =>
      coord.reconcilePendingFindings(ts)
    );
  }
  if (runtime?.schedules && typeof runtime.schedules.tick === "function") {
    summary.scheduleTick = runSync("schedules.tick", () => runtime.schedules.tick(ts));
  }
  if (runtime?.schedules && typeof runtime.schedules.tickAsync === "function") {
    try {
      summary.scheduleTickAsync = await runtime.schedules.tickAsync(ts);
    } catch (err) {
      summary.errors.push({ step: "schedules.tickAsync", message: err?.message || String(err) });
      logger?.warn?.(`[wake-index] due work schedules.tickAsync failed: ${err?.message || err}`);
    }
  }
  // 二次补扫 pending_advance，确保本轮 tick/reclaim 新产生的推进立即落位
  if (runtime?.runRuntime && typeof runtime.runRuntime.reconcilePendingAdvances === "function") {
    runSync("reconcilePendingAdvances.post", () => runtime.runRuntime.reconcilePendingAdvances({ now: ts }));
  }
  if (runtime?.healthMonitor && typeof runtime.healthMonitor.tick === "function") {
    summary.healthEvents = runSync("healthMonitor.tick", () => runtime.healthMonitor.tick(ts));
  }
  if (runtime?.wakeChannels && typeof runtime.wakeChannels.tick === "function") {
    try {
      summary.wakeChannelRetries = await runtime.wakeChannels.tick(ts);
    } catch (err) {
      summary.errors.push({ step: "wakeChannels.tick", message: err?.message || String(err) });
      logger?.warn?.(`[wake-index] due work wakeChannels.tick failed: ${err?.message || err}`);
    }
  }
  if (runtime?.mcpEvents && typeof runtime.mcpEvents.tick === "function") {
    summary.mcpEventsTick = runSync("mcpEvents.tick", () => runtime.mcpEvents.tick(ts));
  }

  return summary;
}

// 执行单户冷库维护（不推进业务水位、不刷新用户活跃时间）：清理过期附件、幂等记录、未用 OAuth 客户端、过期 hook_dedup 与 WAL 截断。
export async function executeTenantMaintenance(
  runtime,
  now = Date.now(),
  {
    idempotencyMaxAgeMs = DEFAULT_IDEMPOTENCY_MAX_AGE_MS,
    oauthClientMaxAgeMs = DEFAULT_OAUTH_CLIENT_MAX_AGE_MS,
    logger = null,
  } = {}
) {
  const ts = Number(now);
  const result = {
    filesRemoved: 0,
    idempotencyPruned: 0,
    oauthClientsPruned: 0,
    hookDedupPruned: 0,
    mcpEventsPruned: 0,
    walCheckpointed: false,
    errors: [],
  };

  const runStep = (label, fn) => {
    try {
      return fn();
    } catch (err) {
      result.errors.push({ step: label, message: err?.message || String(err) });
      logger?.warn?.(`[wake-index] maintenance ${label} failed: ${err?.message || err}`);
      return null;
    }
  };

  if (runtime?.fileStore && typeof runtime.fileStore.sweepExpired === "function") {
    const n = runStep("fileStore.sweepExpired", () => runtime.fileStore.sweepExpired(ts));
    if (Number.isFinite(Number(n))) result.filesRemoved = Number(n);
  }
  if (runtime?.store && typeof runtime.store.pruneIdempotency === "function") {
    const n = runStep("store.pruneIdempotency", () => runtime.store.pruneIdempotency(idempotencyMaxAgeMs, ts));
    if (Number.isFinite(Number(n))) result.idempotencyPruned = Number(n);
  }
  if (runtime?.store && typeof runtime.store.pruneUnusedOAuthClients === "function") {
    const n = runStep("store.pruneUnusedOAuthClients", () =>
      runtime.store.pruneUnusedOAuthClients(oauthClientMaxAgeMs, ts)
    );
    if (Number.isFinite(Number(n))) result.oauthClientsPruned = Number(n);
  }
  if (runtime?.schedules && typeof runtime.schedules.pruneExpiredHookDedup === "function") {
    const n = runStep("schedules.pruneExpiredHookDedup", () => runtime.schedules.pruneExpiredHookDedup(ts));
    if (Number.isFinite(Number(n))) result.hookDedupPruned = Number(n);
  }
  if (runtime?.mcpEvents && typeof runtime.mcpEvents.tick === "function") {
    const res = runStep("mcpEvents.tick", () => runtime.mcpEvents.tick(ts));
    if (Number.isFinite(Number(res?.pruned))) result.mcpEventsPruned = Number(res.pruned);
  }
  if (runtime?.store && typeof runtime.store.checkpointWal === "function") {
    const ok = runStep("store.checkpointWal", () => {
      runtime.store.checkpointWal("TRUNCATE");
      return true;
    });
    result.walCheckpointed = Boolean(ok);
  }

  return result;
}

// 平台侧 tenant_wake_index 表存取与 dirty / generation 事务协议封装。
export class WakeIndexStore {
  constructor(db) {
    if (!db) throw new Error("WakeIndexStore 需要平台 DatabaseSync 实例");
    this.db = db;
    ensureWakeIndexSchema(db);
  }

  _hasTenantsTable() {
    return hasTable(this.db, "tenants");
  }

  getTenant(tenantId) {
    if (!this._hasTenantsTable()) return null;
    return (
      this.db
        .prepare("SELECT id, slug, owner_user_id, state, session_epoch FROM tenants WHERE id = ?")
        .get(String(tenantId)) || null
    );
  }

  getRow(tenantId) {
    return (
      this.db
        .prepare(
          "SELECT tenant_id, generation, dirty, wake_at, reason, maintenance_at, updated_at FROM tenant_wake_index WHERE tenant_id = ?"
        )
        .get(String(tenantId)) || null
    );
  }

  // 加载租户库前必须先在平台库同一事务核验 active 状态并提交 dirty=1 与递增 generation。
  markDirtyForLoad(tenantId, now = Date.now(), { requireActiveTenant = true } = {}) {
    const tid = String(tenantId || "").trim();
    if (!tid) throw new Error("tenantId 不能为空");
    const ts = Number(now);

    return runPlatformTx(this.db, () => {
      let tenantRow = null;
      if (requireActiveTenant && this._hasTenantsTable()) {
        tenantRow =
          this.db
            .prepare("SELECT id, slug, owner_user_id, state, session_epoch FROM tenants WHERE id = ?")
            .get(tid) || null;
        if (!tenantRow) {
          const err = new Error(`租户不存在: ${tid}`);
          err.status = 404;
          err.statusCode = 404;
          err.code = "tenant_not_found";
          throw err;
        }
        if (tenantRow.state !== "active") {
          const status = tenantRow.state === "deleted" || tenantRow.state === "deleting" ? 410 : 403;
          const err = new Error(`租户当前状态不可服务: ${tenantRow.state}`);
          err.status = status;
          err.statusCode = status;
          err.code = tenantRow.state === "suspended" ? "tenant_suspended" : "tenant_not_active";
          throw err;
        }
      }

      this.db
        .prepare(
          `INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, maintenance_at, updated_at)
           VALUES (?, 1, 1, NULL, '', NULL, ?)
           ON CONFLICT(tenant_id) DO UPDATE SET
             generation = tenant_wake_index.generation + 1,
             dirty = 1,
             updated_at = excluded.updated_at`
        )
        .run(tid, ts);

      const row = this.db
        .prepare(
          "SELECT tenant_id, generation, dirty, wake_at, reason, maintenance_at, updated_at FROM tenant_wake_index WHERE tenant_id = ?"
        )
        .get(tid);

      return {
        generation: Number(row.generation),
        row,
        tenant: tenantRow,
      };
    });
  }

  // 正常关库后按 generation 条件更新唤醒索引并清 dirty=0；代次不匹配则静默放弃，防过期回调覆写新一代。
  commitCleanUnload(
    tenantId,
    expectedGeneration,
    { wakeAt = null, reason = "", maintenanceAt = null, now = Date.now() } = {}
  ) {
    const tid = String(tenantId || "").trim();
    const gen = Math.trunc(Number(expectedGeneration));
    const ts = Number(now);
    const normWake = wakeAt !== null && wakeAt !== undefined && Number.isFinite(Number(wakeAt)) ? Math.ceil(Number(wakeAt)) : null;
    const normMaint =
      maintenanceAt !== null && maintenanceAt !== undefined && Number.isFinite(Number(maintenanceAt))
        ? Math.ceil(Number(maintenanceAt))
        : null;

    return runPlatformTx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE tenant_wake_index
           SET dirty = 0,
               wake_at = ?,
               reason = ?,
               maintenance_at = ?,
               updated_at = ?
           WHERE tenant_id = ? AND generation = ?`
        )
        .run(normWake, String(reason || ""), normMaint, ts, tid, gen);
      return {
        updated: res.changes === 1,
        changes: res.changes,
      };
    });
  }

  // 冻结租户：仅将 active 改为 suspended（不覆盖 deleting/deleted）。
  markTenantSuspended(tenantId) {
    if (!this._hasTenantsTable()) return { updated: false };
    return runPlatformTx(this.db, () => {
      const res = this.db
        .prepare("UPDATE tenants SET state = 'suspended' WHERE id = ? AND state = 'active'")
        .run(String(tenantId));
      return { updated: res.changes > 0 };
    });
  }

  // 扫描异常退出残留的 dirty=1 活跃租户。
  listDirtyActiveTenants({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.trunc(Number(limit) || 50));
    if (this._hasTenantsTable()) {
      return this.db
        .prepare(
          `SELECT t.id, t.slug, t.owner_user_id, t.state, t.session_epoch,
                  w.generation, w.dirty, w.wake_at, w.reason, w.maintenance_at, w.updated_at
           FROM tenant_wake_index w
           JOIN tenants t ON t.id = w.tenant_id
           WHERE t.state = 'active' AND w.dirty = 1
           ORDER BY w.updated_at ASC, t.id ASC
           LIMIT ?`
        )
        .all(lim);
    }
    return this.db
      .prepare(
        `SELECT tenant_id AS id, generation, dirty, wake_at, reason, maintenance_at, updated_at
         FROM tenant_wake_index
         WHERE dirty = 1
         ORDER BY updated_at ASC, tenant_id ASC
         LIMIT ?`
      )
      .all(lim);
  }

  // 扫描缺失唤醒索引行的活跃租户（支持崩溃或补建索引场景）。
  listMissingIndexActiveTenants({ limit = 50, afterTenantId = "" } = {}) {
    if (!this._hasTenantsTable()) return [];
    const lim = Math.max(1, Math.trunc(Number(limit) || 50));
    const after = String(afterTenantId || "");
    if (after) {
      return this.db
        .prepare(
          `SELECT t.id, t.slug, t.owner_user_id, t.state, t.session_epoch
           FROM tenants t
           LEFT JOIN tenant_wake_index w ON w.tenant_id = t.id
           WHERE t.state = 'active' AND w.tenant_id IS NULL AND t.id > ?
           ORDER BY t.id ASC
           LIMIT ?`
        )
        .all(after, lim);
    }
    return this.db
      .prepare(
        `SELECT t.id, t.slug, t.owner_user_id, t.state, t.session_epoch
         FROM tenants t
         LEFT JOIN tenant_wake_index w ON w.tenant_id = t.id
         WHERE t.state = 'active' AND w.tenant_id IS NULL
         ORDER BY t.id ASC
         LIMIT ?`
      )
      .all(lim);
  }

  // 扫描业务到期或进入预热窗口的活跃租户（仅包含 dirty=0 或全部按需扫描）。
  listDueActiveTenants(horizonMs, { limit = 50, includeDirty = false } = {}) {
    const lim = Math.max(1, Math.trunc(Number(limit) || 50));
    const horizon = Math.ceil(Number(horizonMs));
    const dirtyClause = includeDirty ? "" : "AND w.dirty = 0";
    if (this._hasTenantsTable()) {
      return this.db
        .prepare(
          `SELECT t.id, t.slug, t.owner_user_id, t.state, t.session_epoch,
                  w.generation, w.dirty, w.wake_at, w.reason, w.maintenance_at, w.updated_at
           FROM tenant_wake_index w
           JOIN tenants t ON t.id = w.tenant_id
           WHERE t.state = 'active' ${dirtyClause}
             AND w.wake_at IS NOT NULL AND w.wake_at <= ?
           ORDER BY w.wake_at ASC, t.id ASC
           LIMIT ?`
        )
        .all(horizon, lim);
    }
    return this.db
      .prepare(
        `SELECT tenant_id AS id, generation, dirty, wake_at, reason, maintenance_at, updated_at
         FROM tenant_wake_index
         WHERE ${includeDirty ? "1=1" : "dirty = 0"}
           AND wake_at IS NOT NULL AND wake_at <= ?
         ORDER BY wake_at ASC, tenant_id ASC
         LIMIT ?`
      )
      .all(horizon, lim);
  }

  // 扫描到达冷库维护时间的活跃租户（只看冷户 dirty=0）。
  listDueMaintenanceTenants(nowMs, { limit = 20 } = {}) {
    const lim = Math.max(1, Math.trunc(Number(limit) || 20));
    const ts = Math.ceil(Number(nowMs));
    if (this._hasTenantsTable()) {
      return this.db
        .prepare(
          `SELECT t.id, t.slug, t.owner_user_id, t.state, t.session_epoch,
                  w.generation, w.dirty, w.wake_at, w.reason, w.maintenance_at, w.updated_at
           FROM tenant_wake_index w
           JOIN tenants t ON t.id = w.tenant_id
           WHERE t.state = 'active' AND w.dirty = 0
             AND w.maintenance_at IS NOT NULL AND w.maintenance_at <= ?
           ORDER BY w.maintenance_at ASC, t.id ASC
           LIMIT ?`
        )
        .all(ts, lim);
    }
    return this.db
      .prepare(
        `SELECT tenant_id AS id, generation, dirty, wake_at, reason, maintenance_at, updated_at
         FROM tenant_wake_index
         WHERE dirty = 0
           AND maintenance_at IS NOT NULL AND maintenance_at <= ?
         ORDER BY maintenance_at ASC, tenant_id ASC
         LIMIT ?`
      )
      .all(ts, lim);
  }
}
