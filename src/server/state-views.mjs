// 控制台状态快照与 Agent 公开列表视图（供 HTTP 与 MCP 共用）。

import { DAEMON_VERSION, loadWorkersJsonCached, resolveWorkerCliSpec, resolveWorkerSteerMode } from "../core/config.mjs";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import { suggestAgentsForPlaybook } from "../core/playbooks.mjs";
import { readonlyFieldsFor } from "../core/device-sync-fields.mjs";
import { getAgentQueueDepthMap } from "../core/hub-health.mjs";
import { hydrateTaskMessages } from "../core/task-present.mjs";
import { isScriptWorker, normalizeScriptApprovalPolicy } from "../core/script-worker.mjs";
import { serializeOAuthGrantSummary } from "../store/db.mjs";
import { parseJson, serializeMessage } from "../store/serialize.mjs";

function _storeStmt(store, sql) {
  return typeof store.stmt === "function" ? store.stmt(sql) : store.db.prepare(sql);
}

function _storeStmtForIn(store, sql, argCount = 0) {
  if (typeof store.stmtForIn === "function") return store.stmtForIn(sql, argCount);
  if (Number(argCount) <= 16) return _storeStmt(store, sql);
  return store.db.prepare(sql);
}

function resolveAgentModelMeta(agent) {
  const detectedThinking = String(agent?.metadata?.detected_thinking || "").trim();
  const defaultModel = String(agent?.default_model || "").trim();
  const available = Array.isArray(agent?.model_catalog)
    ? agent.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean)
    : [];
  const defaultModelInvalid = Boolean(
    defaultModel &&
      available.length > 0 &&
      !available.includes(defaultModel)
  );
  return {
    detected_thinking: detectedThinking,
    default_model_invalid: defaultModelInvalid,
    can_refresh_models: agent?.kind === "device-worker",
  };
}

// 思考原词只来自已同步的能力卡。没有卡时不拿静态目录冒充。
function resolveAgentThinkingView(agent, _localSpec = null) {
  const storedLevels = Array.isArray(agent?.thinking_levels) ? agent.thinking_levels : [];
  if (agent?.kind !== "device-worker") {
    return { thinking_levels: storedLevels, thinking_supported: true };
  }
  return { thinking_levels: storedLevels, thinking_supported: storedLevels.length > 0 };
}

function buildScriptMetaFields(a) {
  const isScript = isScriptWorker(a);
  return {
    worker_kind: isScript ? "script" : "agent",
    ...(isScript && a?.metadata?.args_schema && typeof a.metadata.args_schema === "object"
      ? { args_schema: a.metadata.args_schema }
      : {}),
    ...(isScript && a?.metadata?.output_mode
      ? { output_mode: a.metadata.output_mode }
      : {}),
  };
}

export function enrichStateSnapshot(deps, now = Date.now()) {
  const {
    store, broker, wakeChannels = null, mcpEvents = null, configDir, hubDeviceId, taskService, schedules,
    getHubUrl, getOwnerToken, notifier, telemetry = null,
  } = deps;
  const telEngine = telemetry || store?._telemetry || null;
  const devicesRaw = store.listDevices();
  const agentsRaw = store.listAgents();
  const activeTaskByAgent = typeof store.listActiveTaskIdsByAgent === "function"
    ? store.listActiveTaskIdsByAgent()
    : new Map();
  const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
  const agentsByDevice = new Map();
  for (const a of agentsRaw) {
    if (!a.device_id) continue;
    let list = agentsByDevice.get(a.device_id);
    if (!list) {
      list = [];
      agentsByDevice.set(a.device_id, list);
    }
    list.push(a);
  }
  const localWorkerMap = new Map(
    (loadWorkersJsonCached(configDir) || []).filter((w) => w && w.key).map((w) => [String(w.key), w])
  );

  const activeCountByDevice = new Map();
  const queueMap = getAgentQueueDepthMap(store);
  const devices = devicesRaw.map((d) => {
    const devAgents = agentsByDevice.get(d.id) || [];
    let activeCount = 0;
    for (const a of devAgents) {
      if (activeTaskByAgent.has(a.id)) activeCount += 1;
    }
    activeCountByDevice.set(d.id, activeCount);
    // 安全边界：capabilities（含 imessage_config.targets）与 doctor 摘要仅附在机主独占的 /state 快照中，
    // 绝不进入 formatAgentsPublicList 或任何非机主/MCP 公开接口。
    const rawCaps = typeof broker.getDeviceCapabilities === "function" ? broker.getDeviceCapabilities(d.id) : null;
    const settingsResult = typeof broker.getDeviceSettingsResult === "function" ? broker.getDeviceSettingsResult(d.id) : null;
    const deviceCaps = rawCaps || settingsResult
      ? {
          ...(rawCaps || {}),
          ...(settingsResult ? { settings_apply: settingsResult } : {}),
        }
      : null;
    const doctorReport = typeof broker.getDeviceDoctorReport === "function" ? broker.getDeviceDoctorReport(d.id) : null;
    return {
      ...d,
      is_local: Boolean(hubDeviceId && d.id === hubDeviceId),
      online: broker.isDeviceOnline(d, now),
      connected: broker.isDeviceConnected(d.id),
      ...(deviceCaps ? { capabilities: deviceCaps } : {}),
      ...(doctorReport
        ? {
            doctor: {
              checked_at: doctorReport.checked_at,
              platform: doctorReport.platform,
              request_id: doctorReport.request_id || "",
              summary: doctorReport.summary,
            },
          }
        : {}),
      worker_count: devAgents.length,
      active_count: activeCount,
    };
  });

  const activeAgentGrants = typeof store.listOAuthGrants === "function"
    ? store.listOAuthGrants({ actorKind: "agent" })
    : [];
  const grantsByAgentId = new Map();
  for (const g of activeAgentGrants) {
    if (!grantsByAgentId.has(g.actor_id)) grantsByAgentId.set(g.actor_id, []);
    grantsByAgentId.get(g.actor_id).push(serializeOAuthGrantSummary(g));
  }

  const agents = agentsRaw.map((a) => {
    const dev = a.device_id ? devMap.get(a.device_id) : null;
    const isLocalWorker = Boolean(hubDeviceId && a.kind === "device-worker" && a.device_id === hubDeviceId);
    const localCfg = isLocalWorker ? localWorkerMap.get(a.worker_key) : null;
    const cliSpec = resolveWorkerCliSpec({ platform: a.platform, worker_key: a.worker_key });
    const localSpec = localCfg ? resolveWorkerCliSpec(localCfg) : null;
    const thinkingView = resolveAgentThinkingView(a, localSpec);
    const commandError = String(a.metadata?.command_error || "").trim();
    const modelMeta = resolveAgentModelMeta(a);
    const rawTel = telEngine && typeof telEngine.getAgentTelemetry === "function" ? telEngine.getAgentTelemetry(a.id) : null;
    const byCategory =
      rawTel && rawTel.sample_count > 0 && typeof telEngine.getAgentCategoryBreakdown === "function"
        ? telEngine.getAgentCategoryBreakdown(a.id)
        : null;
    const agentTelemetry =
      rawTel && rawTel.sample_count > 0
        ? {
            ...rawTel,
            ...(byCategory && Object.keys(byCategory).length > 0 ? { by_category: byCategory } : {}),
          }
        : null;
    const deviceLoad = dev
      ? { active: activeCountByDevice.get(dev.id) || 0, max_concurrent: Number(dev.max_concurrent || 4) }
      : null;
    const providerCooldowns =
      telEngine && typeof telEngine.getAgentProviderCooldowns === "function"
        ? telEngine.getAgentProviderCooldowns(a.id, now)
        : [];
    return {
      ...a,
      ...(isScriptWorker(a) ? { approval_policy: normalizeScriptApprovalPolicy(a.approval_policy) } : {}),
      ...modelMeta,
      active_task_id: activeTaskByAgent.get(a.id) ?? null,
      queue_depth: Number(queueMap.get(a.id) || 0),
      supports_resume: Boolean(cliSpec?.resumeCommand),
      // 非设备托管节点没有本机 steer 消费通道，与 task-service 鉴权口径一致固定为 none。
      steer_mode: a.device_id
        ? resolveWorkerSteerMode(localCfg ? { ...a, ...localCfg } : a)
        : "none",
      device_load: deviceLoad,
      telemetry: agentTelemetry,
      provider_cooldowns: providerCooldowns,
      ...buildScriptMetaFields(a),
      thinking_levels: thinkingView.thinking_levels,
      thinking_supported: thinkingView.thinking_supported,
      device_name: dev?.name || "",
      is_local_worker: isLocalWorker,
      readonly_fields: readonlyFieldsFor(a, hubDeviceId),
      ...(commandError ? { command_error: commandError } : {}),
      ...(a.kind !== "device-worker"
        ? { oauth_grants: grantsByAgentId.get(a.id) || [] }
        : {}),
      ...(localCfg
        ? {
            worker_config: {
              command: localCfg.command || "",
              resume_command: localCfg.resume_command || "",
              cwd: localCfg.cwd || "",
              model_flag: localCfg.model_flag || "",
              default_thinking: localCfg.default_thinking || "",
              thinking_levels: Array.isArray(localCfg.thinking_levels) ? localCfg.thinking_levels : [],
              has_model_probe: Boolean(localSpec?.modelsCommand?.length),
              timeout_sec: Number(localCfg.timeout_sec || 600),
            },
          }
        : {}),
      online: broker.isAgentOnline(a, devMap, now),
      reachable: typeof broker.isAgentReachable === "function" ? broker.isAgentReachable(a, devMap, now, wakeChannels) : broker.isAgentOnline(a, devMap, now),
      ...(wakeChannels && typeof wakeChannels.getAgentWakeHealth === "function" ? { wake_health: wakeChannels.getAgentWakeHealth(a, now) } : {}),
      ...(mcpEvents && typeof mcpEvents.getAgentEventsHealth === "function" ? { mcp_events_health: mcpEvents.getAgentEventsHealth(a, now) } : {}),
      connected: a.kind === "device-worker" && a.device_id ? broker.isDeviceConnected(a.device_id) : broker.isAgentConnected(a.id),
    };
  });

  const controllers = store.listAgents({ kind: "controller" }).map((c) => ({
    id: c.id,
    name: c.name,
    revoked: !c.enabled || Boolean(c.metadata?.revoked_at),
  }));

  const tasks = store.listTasks({ limit: 300, summaryOnly: true });
  // 查询层分池 200 条快照：按手动线程、活跃/待处理/异常定时线程、常规已完成定时线程分层取数，
  // 即使定时任务超过 300 条也绝不把手动协作记录冲出主视图窗口；同时用全库 SQL 精确统计今日定时成功数。
  const THREAD_SNAPSHOT_CAP = 200;
  const isThreadActiveOrAbnormal = (th) => {
    const st = th.states || {};
    const hasActive = Boolean(
      (st.working || 0) + (st.submitted || 0) > 0 ||
      (th.workflow && th.workflow.status === "running") ||
      (th.coordinator && ["running", "waiting_subtasks"].includes(th.coordinator.status))
    );
    const hasPending = Boolean(
      Number(th.pending_action_count || 0) > 0 ||
      th.workflow?.status === "waiting_confirm"
    );
    const attentionFails = Number(
      th.needs_attention_fail_count !== undefined ? th.needs_attention_fail_count : (th.unresolved_failed_count || 0)
    );
    const capacityBlocked = Number(th.capacity_blocked_count || 0);
    const hasAbnormal = Boolean(
      attentionFails > 0 ||
      capacityBlocked > 0 ||
      th.workflow?.status === "paused_error" ||
      (th.coordinator && th.coordinator.status === "failed")
    );
    return { hasActive, hasPending, hasAbnormal };
  };

  const manualThreads = taskService.listThreads({
    limit: THREAD_SNAPSHOT_CAP,
    includeTasks: false,
    scheduledFilter: "manual",
  });
  const scheduledAttentionRaw = taskService.listThreads({
    limit: 100,
    includeTasks: false,
    scheduledFilter: "scheduled_attention",
  });

  const priorityMap = new Map();
  for (const th of manualThreads) {
    priorityMap.set(th.context_id, th);
  }
  let scheduledAbnormalCount = 0;
  for (const th of scheduledAttentionRaw) {
    const { hasActive, hasPending, hasAbnormal } = isThreadActiveOrAbnormal(th);
    if (hasActive || hasPending || hasAbnormal) {
      if (!priorityMap.has(th.context_id)) priorityMap.set(th.context_id, th);
      if (hasPending || hasAbnormal) scheduledAbnormalCount += 1;
    }
  }
  const priorityThreads = [...priorityMap.values()]
    .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))
    .slice(0, THREAD_SNAPSHOT_CAP);

  const remainingSlots = Math.max(0, THREAD_SNAPSHOT_CAP - priorityThreads.length);
  const routineScheduledThreads = [];
  if (remainingSlots > 0) {
    const schedCandidates = taskService.listThreads({
      limit: Math.min(300, remainingSlots + scheduledAttentionRaw.length),
      includeTasks: false,
      scheduledFilter: "scheduled",
    });
    const pickedIds = new Set(priorityThreads.map((t) => t.context_id));
    for (const th of schedCandidates) {
      if (pickedIds.has(th.context_id)) continue;
      routineScheduledThreads.push(th);
      if (routineScheduledThreads.length >= remainingSlots) break;
    }
  }

  const threads = [...priorityThreads, ...routineScheduledThreads].sort(
    (a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0)
  );

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const scheduledTodayOkCount = Number(
    _storeStmt(
      store,
      `SELECT COUNT(*) AS cnt FROM (
        SELECT t.context_id, MAX(t.updated_at) AS max_u
        FROM tasks t
        WHERE EXISTS (
          SELECT 1 FROM tasks t_s
          WHERE t_s.context_id = t.context_id
            AND ((t_s.schedule_id IS NOT NULL AND t_s.schedule_id != '') OR t_s.source IN ('hub_cron', 'edge_cron'))
        )
          AND NOT EXISTS (
            SELECT 1 FROM tasks t_a
            WHERE t_a.context_id = t.context_id
              AND (t_a.state IN ('submitted', 'working', 'input-required', 'auth-required')
                OR (t_a.state IN ('failed', 'rejected') AND t_a.resolved_at IS NULL
                  AND NOT (
                    t_a.source = 'coordinator_subtask'
                    AND EXISTS (
                      SELECT 1 FROM tasks t_ca
                      WHERE t_ca.context_id = t_a.context_id
                        AND t_ca.source = 'coordinator'
                        AND json_extract(t_ca.params_json, '$.coordinator.enabled') = 1
                        AND json_extract(t_ca.params_json, '$.coordinator.round') = 1
                        AND json_extract(t_ca.params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks', 'completed')
                    )
                  )))
          )
          AND NOT EXISTS (
            SELECT 1 FROM workflow_runs wr
            WHERE wr.context_id = t.context_id
              AND wr.status IN ('running', 'waiting_confirm', 'paused_error')
          )
          AND NOT EXISTS (
            SELECT 1 FROM tasks t_c
            WHERE t_c.context_id = t.context_id
              AND t_c.source = 'coordinator'
              AND json_extract(t_c.params_json, '$.coordinator.round') = 1
              AND json_extract(t_c.params_json, '$.coordinator.status') IN ('running', 'waiting_subtasks', 'failed')
          )
        GROUP BY t.context_id
        HAVING max_u >= ?
      )`
    ).get(todayStartMs)?.cnt || 0
  );
  const scheduledSummary = {
    today_ok_count: scheduledTodayOkCount,
    abnormal_count: scheduledAbnormalCount,
  };

  // 全库精准 24h KPI 统计（走状态/部分覆盖索引，不受 300 条展示窗口截断影响）。
  const cutoff24h = now - 86_400_000;
  const activeStateRows = _storeStmt(
    store,
    "SELECT state, COUNT(*) AS cnt FROM tasks WHERE state IN ('submitted', 'working', 'input-required', 'auth-required') GROUP BY state"
  ).all();
  const activeMap = new Map(activeStateRows.map((r) => [r.state, Number(r.cnt || 0)]));
  const runningCount = (activeMap.get("working") || 0) + (activeMap.get("submitted") || 0);
  const activeCount = runningCount + (activeMap.get("input-required") || 0) + (activeMap.get("auth-required") || 0);
  const completed24h = Number(
    _storeStmt(
      store,
      `SELECT (
        (SELECT COUNT(*) FROM tasks WHERE state = 'completed' AND completed_at >= ?) +
        (SELECT COUNT(*) FROM tasks WHERE state = 'completed' AND completed_at IS NULL AND updated_at >= ?)
      ) AS cnt`
    ).get(cutoff24h, cutoff24h)?.cnt || 0
  );
  const failedUnresolved24h = Number(
    _storeStmt(
      store,
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL AND updated_at >= ?"
    ).get(cutoff24h)?.cnt || 0
  );
  const failedUnresolvedTotal = Number(
    _storeStmt(
      store,
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL"
    ).get()?.cnt || 0
  );
  const taskStats = {
    active_count: activeCount,
    running_count: runningCount,
    completed_24h: completed24h,
    failed_unresolved_24h: failedUnresolved24h,
    failed_unresolved_total: failedUnresolvedTotal,
  };

  const pendingActionTasks = tasks.filter((t) => t.state === "auth-required" || t.state === "input-required");
  let pendingActions = [];
  if (pendingActionTasks.length > 0) {
    const actionIds = pendingActionTasks.map((t) => t.id);
    const ph = actionIds.map(() => "?").join(",");
    const attByTaskId = new Map();
    const hydrateSourceByTaskId = new Map();
    const attRows = _storeStmtForIn(
      store,
      `SELECT id, attachments_json, input_text, receipt_json FROM tasks WHERE id IN (${ph})`,
      actionIds.length
    ).all(...actionIds);
    for (const r of attRows) {
      const parsed = parseJson(r.attachments_json, []);
      attByTaskId.set(r.id, Array.isArray(parsed) ? parsed : []);
      hydrateSourceByTaskId.set(r.id, {
        input_text: r.input_text || "",
        receipt: r.receipt_json ? parseJson(r.receipt_json, null) : null,
      });
    }
    const msgsByTaskId = new Map();
    const msgRows = _storeStmtForIn(store, `SELECT * FROM messages WHERE task_id IN (${ph}) ORDER BY id ASC`, actionIds.length).all(...actionIds);
    for (const r of msgRows) {
      const m = serializeMessage(r);
      let arr = msgsByTaskId.get(m.task_id);
      if (!arr) {
        arr = [];
        msgsByTaskId.set(m.task_id, arr);
      }
      arr.push(m);
    }
    pendingActions = pendingActionTasks.map((t) => {
      const src = hydrateSourceByTaskId.get(t.id);
      const hydrateTask = src
        ? { ...t, input_text: src.input_text, receipt: src.receipt ?? t.receipt }
        : t;
      return {
        ...t,
        attachments: attByTaskId.get(t.id) || [],
        messages: hydrateTaskMessages(hydrateTask, msgsByTaskId.get(t.id) || []),
      };
    });
  }
  const scheduleList = schedules
    ? schedules.listWithStatus(null, now, { devices: devicesRaw, agents: agentsRaw })
    : [];
  const playbooks =
    typeof store.listPlaybooks === "function"
      ? store.listPlaybooks().map((p) => ({
          ...p,
          suggested_agents: suggestAgentsForPlaybook(p, agents),
        }))
      : [];
  const rawWorkflowRuns = typeof store.listWorkflowRuns === "function" ? store.listWorkflowRuns({ limit: 60 }) : [];
  const workflowRuns = rawWorkflowRuns.map((r) => {
    const curIdx = Number(r.current_step_index ?? 0);
    const steps = Array.isArray(r.steps) ? r.steps : [];
    return {
      id: r.id,
      context_id: r.context_id,
      playbook_id: r.playbook_id ?? null,
      playbook_name: r.playbook_name || "",
      title: r.title,
      status: r.status,
      current_step_index: curIdx,
      total_steps: steps.length,
      current_step_name: steps[curIdx]?.name || "",
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });

  // 独立按待确认/受阻状态查询，避免最近已完成的大量历史 run 把待处理卡片挤出前 60 条窗口
  const confirmRuns =
    typeof store.listWorkflowRuns === "function"
      ? store.listWorkflowRuns({ states: ["waiting_confirm", "paused_error"], limit: 60 })
      : [];
  const confirmTaskIds = [
    ...new Set(
      confirmRuns.flatMap((r) => {
        const curState = r.step_states?.[r.current_step_index];
        return Array.isArray(curState?.task_ids) ? curState.task_ids : [];
      })
    ),
  ];
  const confirmTaskMap = new Map();
  if (confirmTaskIds.length) {
    const ph = confirmTaskIds.map(() => "?").join(",");
    const rows = _storeStmtForIn(store, `SELECT * FROM tasks WHERE id IN (${ph})`, confirmTaskIds.length).all(...confirmTaskIds);
    for (const row of rows) {
      const parsedReceipt = (() => {
        try {
          return row.receipt_json ? JSON.parse(row.receipt_json) : null;
        } catch {
          return null;
        }
      })();
      const parsedAtts = (() => {
        try {
          return JSON.parse(row.attachments_json || "[]");
        } catch {
          return [];
        }
      })();
      confirmTaskMap.set(row.id, {
        id: row.id,
        to_agent_id: row.to_agent_id,
        state: row.state,
        receipt: parsedReceipt,
        error_message: row.error_message || null,
        attachments: Array.isArray(parsedAtts) ? parsedAtts : [],
      });
    }
  }

  const pendingConfirms = confirmRuns.map((r) => {
    const curIdx = Number(r.current_step_index ?? 0);
    const curState = r.step_states?.[curIdx] || null;
    const stepTasks = (curState?.task_ids || [])
      .map((id) => confirmTaskMap.get(id))
      .filter(Boolean)
      .map((t) => {
        const rawText = String(t.receipt?.text || "");
        const truncatedText = rawText.length > 2400 ? rawText.slice(0, 2400) : rawText;
        return {
          id: t.id,
          to_agent_id: t.to_agent_id,
          state: t.state,
          receipt: t.receipt
            ? {
                summary: String(t.receipt.summary || "").slice(0, 600),
                text: truncatedText,
                ...(rawText.length > 2400 ? { text_truncated: true } : {}),
                attachments: t.receipt.attachments || [],
              }
            : null,
          error_message: t.error_message || null,
          attachments: t.attachments || [],
        };
      });
    return {
      id: r.id,
      context_id: r.context_id,
      playbook_id: r.playbook_id ?? null,
      playbook_name: r.playbook_name || "",
      title: r.title,
      status: r.status,
      current_step_index: curIdx,
      error_message: r.error_message || null,
      updated_at: r.updated_at,
      created_at: r.created_at,
      steps: (r.steps || []).map((s) => ({ key: s.key, name: s.name, mode: s.mode, agents: s.agents })),
      step_states: (r.step_states || []).map((ss, idx) => ({
        index: ss.index ?? idx,
        key: ss.key,
        name: ss.name,
        status: ss.status,
        round: ss.round || 0,
        task_ids: ss.task_ids || [],
        error: ss.error || "",
        ...(idx === curIdx && ss.summary ? { summary: String(ss.summary).slice(0, 2400) } : {}),
      })),
      step_tasks: stepTasks,
    };
  });

  return {
    seq: broker.currentSeq(),
    version: DAEMON_VERSION,
    hub_url: getHubUrl(),
    hub_device_id: hubDeviceId,
    hub_timezone: schedules ? schedules.defaultTimezone() : DEFAULT_TIMEZONE,
    auth_required: Boolean(getOwnerToken()),
    notifier: notifier ? notifier.configuredChannels() : { notify_on: "action", notify_muted: false, notify_on_source: "default" },
    devices,
    agents,
    controllers,
    tasks,
    task_stats: taskStats,
    threads,
    pending_actions: pendingActions,
    playbooks,
    workflow_runs: workflowRuns,
    pending_confirms: pendingConfirms,
    scheduled_summary: scheduledSummary,
    schedules: scheduleList,
  };
}

export function formatAgentsPublicList(deps, actor, optsOrNow = Date.now()) {
  const { store, broker, wakeChannels = null, mcpEvents = null, hubDeviceId, telemetry = null } = deps;
  const telEngine = telemetry || store?._telemetry || null;
  const opts = typeof optsOrNow === "object" && optsOrNow !== null ? optsOrNow : { now: optsOrNow };
  const now = Number(opts.now || Date.now());
  const devicesRaw = store.listDevices();
  const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
  const queueMap = getAgentQueueDepthMap(store);
  const activeTaskByAgent = typeof store.listActiveTaskIdsByAgent === "function"
    ? store.listActiveTaskIdsByAgent()
    : new Map();
  const agentsRaw = store.listAgents();
  const activeCountByDevice = new Map();
  for (const ag of agentsRaw) {
    if (ag.device_id && activeTaskByAgent.has(ag.id)) {
      activeCountByDevice.set(ag.device_id, (activeCountByDevice.get(ag.device_id) || 0) + 1);
    }
  }
  const list = agentsRaw.map((a) => {
    const dev = a.device_id ? devMap.get(a.device_id) : null;
    const online = broker.isAgentOnline(a, devMap, now);
    const reachable = typeof broker.isAgentReachable === "function" ? broker.isAgentReachable(a, devMap, now, wakeChannels) : online;
    const wakeHealth = wakeChannels && typeof wakeChannels.getAgentWakeHealth === "function" ? wakeChannels.getAgentWakeHealth(a, now) : null;
    const mcpEventsHealth = mcpEvents && typeof mcpEvents.getAgentEventsHealth === "function" ? mcpEvents.getAgentEventsHealth(a, now) : null;
    const rawCommandError = String(a.metadata?.command_error || "").trim().slice(0, 240);
    const publicCommandError = rawCommandError ? "本地启动命令配置异常，请机主在所属电脑运行 ah doctor 检查修复" : "";
    const queue_depth = Number(queueMap.get(a.id) || 0);
    const activeTaskId = activeTaskByAgent.get(a.id) ?? null;
    const thinkingView = resolveAgentThinkingView(a);
    const modelMeta = resolveAgentModelMeta(a);
    const cliSpec = resolveWorkerCliSpec({ platform: a.platform, worker_key: a.worker_key });
    const supports_resume = Boolean(cliSpec?.resumeCommand);
    // 非设备托管节点即使声明了 resume / metadata.steer_mode 也不得对外表现为可运行中纠偏。
    const steer_mode = a.device_id ? resolveWorkerSteerMode(a) : "none";
    const device_load = dev
      ? { active: activeCountByDevice.get(dev.id) || 0, max_concurrent: Number(dev.max_concurrent || 4) }
      : null;
    const rawTel = telEngine && typeof telEngine.getAgentTelemetry === "function" ? telEngine.getAgentTelemetry(a.id) : null;
    const byCategory =
      rawTel && rawTel.sample_count > 0 && typeof telEngine.getAgentCategoryBreakdown === "function"
        ? telEngine.getAgentCategoryBreakdown(a.id)
        : null;
    const agentTelemetry =
      rawTel && rawTel.sample_count > 0
        ? {
            ...rawTel,
            ...(byCategory && Object.keys(byCategory).length > 0 ? { by_category: byCategory } : {}),
          }
        : null;
    const providerCooldowns =
      telEngine && typeof telEngine.getAgentProviderCooldowns === "function"
        ? telEngine.getAgentProviderCooldowns(a.id, now)
        : [];
    const scriptMetaFields = buildScriptMetaFields(a);
    const isScript = isScriptWorker(a);
    if (isScript) {
      const cmdErr = actor.kind === "owner" ? rawCommandError : publicCommandError;
      const scriptWorkspaces = Array.isArray(a.workspaces) ? a.workspaces.filter(Boolean) : [];
      const scriptEntry = {
        id: a.id,
        kind: a.kind,
        ...scriptMetaFields,
        device_id: a.device_id,
        device_name: dev?.name || "",
        worker_key: a.worker_key,
        name: a.name,
        role: a.role,
        platform: a.platform,
        summary: a.summary,
        approval_policy: normalizeScriptApprovalPolicy(a.approval_policy),
        tools: a.tools,
        ...(scriptWorkspaces.length ? { workspaces: scriptWorkspaces } : {}),
        constraints: Array.isArray(a.constraints) ? a.constraints : [],
        readonly_fields: readonlyFieldsFor(a, hubDeviceId),
        device_load,
        telemetry: agentTelemetry,
        provider_cooldowns: providerCooldowns,
        transport: a.transport,
        enabled: a.enabled,
        online,
        reachable,
        ...(cmdErr ? { command_error: cmdErr } : {}),
        queue_depth,
        active_task_id: activeTaskId,
        last_seen_at: a.last_seen_at,
        created_at: a.created_at,
      };
      if (actor.kind === "owner") {
        return {
          ...scriptEntry,
          note: a.note || "",
          poll_interval_min: a.poll_interval_min,
          metadata: a.metadata || {},
          updated_at: a.updated_at,
        };
      }
      return scriptEntry;
    }
    const base = {
      id: a.id,
      kind: a.kind,
      ...scriptMetaFields,
      device_id: a.device_id,
      device_name: dev?.name || "",
      worker_key: a.worker_key,
      name: a.name,
      role: a.role,
      platform: a.platform,
      summary: a.summary,
      skills: a.skills,
      tools: a.tools,
      models: a.models,
      capabilities_reported: Boolean(a.capabilities_reported),
      model_catalog: Array.isArray(a.model_catalog) ? a.model_catalog : [],
      runtime_modes: Array.isArray(a.runtime_modes) ? a.runtime_modes : [],
      constraints: Array.isArray(a.constraints) ? a.constraints : [],
      default_model: a.default_model,
      detected_model: a.detected_model || "",
      default_thinking: a.default_thinking || "",
      readonly_fields: readonlyFieldsFor(a, hubDeviceId),
      ...modelMeta,
      thinking_levels: thinkingView.thinking_levels,
      thinking_supported: thinkingView.thinking_supported,
      supports_resume,
      steer_mode,
      device_load,
      telemetry: agentTelemetry,
      provider_cooldowns: providerCooldowns,
      workspaces: Array.isArray(a.workspaces) ? a.workspaces : [],
      transport: a.transport,
      enabled: a.enabled,
      online,
      reachable,
      ...(publicCommandError ? { command_error: publicCommandError } : {}),
      queue_depth,
      active_task_id: activeTaskId,
      last_seen_at: a.last_seen_at,
      // 公开保留低敏不可变注册时间戳以对齐 /state 与 HTTP/MCP 的 playbooks 预填排序；updated_at 及其他机主私有字段继续仅对 owner 返回。
      created_at: a.created_at,
    };
    if (actor.kind === "owner") {
      return {
        ...a,
        ...scriptMetaFields,
        ...modelMeta,
        active_task_id: activeTaskId,
        thinking_levels: thinkingView.thinking_levels,
        thinking_supported: thinkingView.thinking_supported,
        supports_resume,
        steer_mode,
        device_load,
        telemetry: agentTelemetry,
        provider_cooldowns: providerCooldowns,
        device_name: dev?.name || "",
        online,
        reachable,
        ...(wakeHealth ? { wake_health: wakeHealth } : {}),
        ...(mcpEventsHealth ? { mcp_events_health: mcpEventsHealth } : {}),
        readonly_fields: readonlyFieldsFor(a, hubDeviceId),
        ...(rawCommandError ? { command_error: rawCommandError } : {}),
        queue_depth,
      };
    }
    return base;
  });
  return list.filter((a) => {
    if (opts.onlyEnabled && !a.enabled) return false;
    if (opts.onlyOnline && !a.online) return false;
    return true;
  });
}
