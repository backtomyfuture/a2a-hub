// Hub 全局健康简报、派单风险提醒与无人值守失联/积压巡检。
// 遵循「正常静默、异常才响」原则：
// 1. buildHubBrief：基于全局 SQL 聚合，为 Leader（a2a_hub_status）和 HTTP /api/v1/status/brief 提供准确的一句话全局体检；
// 2. buildDispatchWarnings：派单成功时即时提醒离线目标或高排队深度，不破坏原子契约；
// 3. HubHealthMonitor：定期检测孤儿 submitted 积压（按目标节点聚合、避让离线设备与长周期轮询节点）、设备离线、Leader 失联，每轮异常只告警一次，恢复后自动重置。

import path from "node:path";
import { readEnvFileCached } from "./config.mjs";
import { resolveNotifyOnState, sanitizeAlertDetail } from "./notifier.mjs";
import { isScriptWorker } from "./script-worker.mjs";

const DEFAULT_ORPHAN_MIN = 30;
const DEFAULT_OFFLINE_ORPHAN_MIN = 15;
const DEFAULT_OFFLINE_GRACE_MIN = 15;
const POLL_ORPHAN_GRACE_MIN = 10;

function parseMinSetting(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

function resolveOrphanMinSetting({ env = null, configDir = null, processEnv = null } = {}) {
  const effectiveProcessEnv = processEnv ?? (env ? null : process.env);
  // 与 mergeAppEnv 对齐：进程 env 显式声明了该键（含空字符串）时直接按进程值生效，不再穿透回退 app.env。
  if (
    effectiveProcessEnv &&
    typeof effectiveProcessEnv === "object" &&
    Object.prototype.hasOwnProperty.call(effectiveProcessEnv, "AH_ORPHAN_TASK_MIN") &&
    effectiveProcessEnv.AH_ORPHAN_TASK_MIN !== undefined
  ) {
    return parseMinSetting(effectiveProcessEnv.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
  }
  if (configDir) {
    try {
      const fileEnv = readEnvFileCached(path.join(configDir, "app.env"));
      if (
        fileEnv &&
        Object.prototype.hasOwnProperty.call(fileEnv, "AH_ORPHAN_TASK_MIN") &&
        fileEnv.AH_ORPHAN_TASK_MIN !== undefined
      ) {
        return parseMinSetting(fileEnv.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
      }
    } catch {}
  }
  if (env && env.AH_ORPHAN_TASK_MIN !== undefined) {
    return parseMinSetting(env.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
  }
  return DEFAULT_ORPHAN_MIN;
}

// 统一只读聚合超时未认领的 submitted 任务（供 HubHealthMonitor.tick 与 buildHubBrief 共用）：
// - 按进入当前 submitted 的 updated_at 计等待时长（避免失败重试/审批放行立刻误报）；
// - 已上线过但掉线的设备由 device.offline 统一归口告警，从未上线设备走兜底提示；
// - 非 device.offline 覆盖的独立/云端节点已离线且无健康门铃可达时，短路采用较短阈值（默认 15 分钟，不超过 AH_ORPHAN_TASK_MIN）；
// - 在线/可达轮询节点按 max(orphanMin, poll_interval_min + 10) 判定（覆盖单轮漂移而非死等 1.5x）；
// - 按目标 Agent 聚合为单条摘要，避免积压引发推送风暴。
export function collectOrphanSubmittedItems({
  store,
  broker,
  wakeChannels = null,
  devices = null,
  agents = null,
  devMap = null,
  orphanMin = DEFAULT_ORPHAN_MIN,
  now = Date.now(),
} = {}) {
  if (!store || !broker || orphanMin <= 0) return [];
  const deviceList = Array.isArray(devices) ? devices : store.listDevices();
  const resolvedDevMap = devMap instanceof Map ? devMap : new Map(deviceList.map((d) => [d.id, d]));
  const agentList = Array.isArray(agents) ? agents : store.listAgents();
  const agentMap = new Map(agentList.map((a) => [a.id, a]));

  const _stmt =
    typeof store.stmt === "function"
      ? (sql) => store.stmt(sql)
      : (sql) => store.db.prepare(sql);
  const rows = _stmt(`
    SELECT t.id, t.context_id, t.from_node, t.to_agent_id, t.title, t.retry_count, t.updated_at,
           a.name AS agent_name, a.device_id, a.transport AS agent_transport,
           a.poll_interval_min AS agent_poll_min,
           EXISTS (
             SELECT 1 FROM tasks wt
             WHERE wt.to_agent_id = a.id AND wt.state = 'working'
           ) AS is_busy
    FROM tasks t
    JOIN agents a ON a.id = t.to_agent_id
    LEFT JOIN devices d ON d.id = a.device_id
    WHERE t.state = 'submitted'
      AND a.enabled = 1
      AND a.kind != 'controller'
      AND (a.device_id IS NULL OR d.enabled = 1)
    ORDER BY t.updated_at ASC
  `).all();

  const offlineShortCircuitMin = Math.min(orphanMin, DEFAULT_OFFLINE_ORPHAN_MIN);
  const overdueByAgent = new Map();

  for (const r of rows) {
    let devNeverSeen = false;
    let devName = "";
    let isOfflineStandalone = false;
    const ag = agentMap.get(r.to_agent_id) || null;

    if (r.device_id) {
      const dev = resolvedDevMap.get(r.device_id);
      if (dev && !broker.isDeviceOnline(dev, now)) {
        // 已上线过但掉线的设备由 device.offline 统一告警；从未连上的设备不会触发 device.offline，需在此兜底提示。
        if (dev.last_seen_at) continue;
        devNeverSeen = true;
        devName = dev.name || dev.id;
      }
    } else if (ag) {
      const online = broker.isAgentOnline(ag, resolvedDevMap, now);
      const reachable =
        typeof broker.isAgentReachable === "function"
          ? broker.isAgentReachable(ag, resolvedDevMap, now, wakeChannels)
          : online;
      if (!online && !reachable) {
        isOfflineStandalone = true;
      }
    }

    const pollMin = r.agent_transport === "poll" ? (Number(r.agent_poll_min || 5) || 5) : 0;
    const effectiveMin = isOfflineStandalone
      ? offlineShortCircuitMin
      : pollMin > 0
        ? Math.max(orphanMin, pollMin + POLL_ORPHAN_GRACE_MIN)
        : orphanMin;

    if (now - Number(r.updated_at || 0) <= effectiveMin * 60_000) continue;

    let entry = overdueByAgent.get(r.to_agent_id);
    if (!entry) {
      entry = {
        agent: ag,
        effectiveMin,
        isOfflineStandalone,
        list: [],
      };
      overdueByAgent.set(r.to_agent_id, entry);
    }
    entry.list.push({ ...r, _devNeverSeen: devNeverSeen, _devName: devName });
  }

  const items = [];
  for (const [agentId, entry] of overdueByAgent.entries()) {
    const { list, agent: ag, effectiveMin, isOfflineStandalone } = entry;
    const oldest = list[0];
    const waitMin = Math.max(1, Math.round((now - Number(oldest.updated_at || now)) / 60_000));
    const hasRetry = list.some((x) => Number(x.retry_count || 0) > 0);
    const isBusy = Boolean(oldest.is_busy);
    const agLabel = oldest.agent_name || ag?.name || agentId;
    const countPrefix = list.length > 1 ? `共 ${list.length} 个任务（最早「${oldest.title || oldest.id}」）` : "任务";
    const stageLabel = hasRetry ? "失败重试后重新排队" : "已排队";
    const tailHint = oldest._devNeverSeen
      ? `所属电脑「${oldest._devName}」尚未上线连接，任务无法认领`
      : isOfflineStandalone
        ? `${agLabel} 当前已离线（上次活跃：${formatAgo(ag?.last_seen_at, now)}），排队中任务无法认领，可在控制台一键取消或改派`
        : isBusy
          ? `${agLabel} 当前在线但有其他任务正在执行，队列出现积压`
          : `仍未被 ${agLabel} 认领，请检查目标节点是否在线`;

    items.push({
      agent_id: agentId,
      agent_name: agLabel,
      task_id: oldest.id,
      context_id: oldest.context_id,
      from_node: oldest.from_node,
      count: list.length,
      title: list.length > 1 ? `${oldest.title || oldest.id} 等 ${list.length} 个任务` : (oldest.title || oldest.id),
      wait_min: waitMin,
      effective_min: effectiveMin,
      offline_short_circuit: isOfflineStandalone,
      tasks: list.map((x) => ({ id: x.id, updated_at: Number(x.updated_at || 0) })),
      reason: sanitizeAlertDetail(`${countPrefix}${stageLabel} ${waitMin} 分钟，${tailHint}`, 180),
    });
  }
  return items;
}

function formatAgo(ms, now = Date.now()) {
  if (!ms) return "从未上线";
  const diffMin = Math.max(0, Math.round((now - Number(ms)) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const hr = Math.round((diffMin / 60) * 10) / 10;
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.round((hr / 24) * 10) / 10} 天前`;
}

export function getAgentQueueDepthMap(store) {
  const rows = (typeof store.stmt === "function" ? store.stmt.bind(store) : store.db.prepare.bind(store.db))(
    "SELECT to_agent_id, COUNT(*) AS cnt FROM tasks WHERE state = 'submitted' GROUP BY to_agent_id"
  ).all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.to_agent_id, Number(r.cnt || 0));
  }
  return map;
}

export function buildDispatchWarnings({ tasks = [], store, broker, wakeChannels = null, now = Date.now() } = {}) {
  if (!Array.isArray(tasks) || !tasks.length || !store || !broker) return [];
  const devMap = new Map(store.listDevices().map((d) => [d.id, d]));
  const queueMap = getAgentQueueDepthMap(store);
  const seen = new Set();
  const warnings = [];

  for (const t of tasks) {
    const agentId = t?.to_agent_id;
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    const ag = store.getAgent(agentId);
    if (!ag) continue;
    const online = broker.isAgentOnline(ag, devMap, now);
    // 配有健康门铃唤醒通道的云端节点视为可达，派单时不误报离线告警
    const reachable = typeof broker.isAgentReachable === "function"
      ? broker.isAgentReachable(ag, devMap, now, wakeChannels)
      : online;
    if (!online && !reachable) {
      warnings.push(`${agentId} 当前离线（上次活跃：${formatAgo(ag.last_seen_at, now)}），任务已入队等待上线`);
    }
    const qDepth = Math.max(0, Number(queueMap.get(agentId) || 0) - 1);
    if (qDepth >= 3) {
      warnings.push(`${agentId} 队列较忙（前面已有 ${qDepth} 个排队任务）`);
    }
    const constraints = Array.isArray(ag.constraints) ? ag.constraints : [];
    for (const c of constraints) {
      if (!c || c.severity === "blocking" || !c.message) continue;
      warnings.push(`${agentId} 限制提醒：${c.message}`);
    }
    const telEngine = store?._telemetry || null;
    if (telEngine && typeof telEngine.getProviderCooldown === "function") {
      const cd = telEngine.getProviderCooldown(
        agentId,
        {
          model: t?.model || ag.default_model || ag.detected_model || "",
          platform: ag.platform || ag.worker_key || "",
        },
        now
      );
      if (cd) {
        warnings.push(`${agentId} 提示：${cd.reason || `${cd.provider} 当前处于冷却中`}（不阻断派单，如有其他可用模型/节点可考虑切换）`);
      }
    }
    // 快捷命令只读取 params.inputs，不解析自然语言 input_text；调用方错传时给非阻断提示以免静默漏参
    if (isScriptWorker(ag)) {
      const schema =
        ag.metadata?.args_schema && typeof ag.metadata.args_schema === "object"
          ? ag.metadata.args_schema
          : ag.args_schema && typeof ag.args_schema === "object"
            ? ag.args_schema
            : null;
      const schemaKeys = schema ? Object.keys(schema) : [];
      const hasInputText = Boolean(String(t?.input_text || "").trim());
      const rawInputs = t?.params?.inputs;
      const hasInputs = Boolean(
        rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs) && Object.keys(rawInputs).length > 0
      );
      if (schemaKeys.length > 0 && hasInputText && !hasInputs) {
        warnings.push(
          `[script_input_text_ignored] ${agentId} 是快捷命令，只读取 inputs 结构化参数而不会解析自然语言 input_text；允许的参数：${schemaKeys.join(", ")}`
        );
      }
    } else {
      const rawInputs = t?.params?.inputs;
      const hasInputs = Boolean(
        rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs) && Object.keys(rawInputs).length > 0
      );
      if (hasInputs) {
        warnings.push(
          `[non_script_inputs_ignored] ${agentId} 是普通 AI Agent，不会按快捷命令解析 inputs 参数，请将具体要求写入 input_text`
        );
      }
    }
  }
  return warnings;
}

export function buildHubBrief({
  store,
  broker,
  schedules = null,
  wakeChannels = null,
  hubUrlResolver = null,
  notifier = null,
  configDir = null,
  env = null,
  processEnv = null,
  now = Date.now(),
} = {}) {
  const devices = store.listDevices();
  const agents = store.listAgents();
  const devMap = new Map(devices.map((d) => [d.id, d]));
  const base = typeof hubUrlResolver === "function" ? String(hubUrlResolver() || "").replace(/\/+$/, "") : "";
  const linkFor = (ctxId, taskId) => {
    if (!base) return "";
    const qs = new URLSearchParams();
    if (ctxId) qs.set("thread", ctxId);
    if (taskId) qs.set("task", taskId);
    return `${base}/?${qs.toString()}`;
  };

  const enabledDevices = devices.filter((d) => d.enabled);
  const onlineDevices = enabledDevices.filter((d) => broker.isDeviceOnline(d, now));
  const offlineDevices = enabledDevices.filter((d) => !broker.isDeviceOnline(d, now));

  const enabledAgents = agents.filter((a) => a.enabled);
  const onlineAgents = enabledAgents.filter((a) => broker.isAgentOnline(a, devMap, now));
  const reachableAgents = enabledAgents.filter((a) =>
    typeof broker.isAgentReachable === "function"
      ? broker.isAgentReachable(a, devMap, now, wakeChannels)
      : broker.isAgentOnline(a, devMap, now)
  );

  const _stmt = typeof store.stmt === "function" ? (sql) => store.stmt(sql) : (sql) => store.db.prepare(sql);

  // 全量按状态 SQL 聚合统计，不受 listTasks(limit) 窗口截断影响，确保待审批/待追问永远不会被定时任务挤出视野
  const stateRows = _stmt(
    "SELECT state, COUNT(*) AS cnt FROM tasks WHERE state IN ('auth-required', 'input-required', 'working', 'submitted') GROUP BY state"
  ).all();
  const stateCount = new Map(stateRows.map((r) => [r.state, Number(r.cnt || 0)]));
  const pendingApprovalCount = stateCount.get("auth-required") || 0;
  const pendingQuestionCount = stateCount.get("input-required") || 0;
  const workingCount = stateCount.get("working") || 0;
  const submittedCount = stateCount.get("submitted") || 0;

  const cutoff24h = now - 86_400_000;
  // 按 state = 'completed' AND completed_at >= ? 走 idx_tasks_state_completed 部分索引，避免修改历史交付物/元数据引起计数漂移。
  const completed24h = Number(
    _stmt(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state = 'completed' AND completed_at >= ?"
    ).get(cutoff24h)?.cnt || 0
  );
  const failed24h = Number(
    _stmt(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL AND updated_at >= ?"
    ).get(cutoff24h)?.cnt || 0
  );

  const pendingApprovals = pendingApprovalCount > 0
    ? _stmt(
        "SELECT id, context_id, from_node, to_agent_id, title FROM tasks WHERE state = 'auth-required' ORDER BY updated_at ASC LIMIT 5"
      ).all()
    : [];
  const pendingQuestions = pendingQuestionCount > 0
    ? _stmt(
        "SELECT id, context_id, from_node, to_agent_id, title FROM tasks WHERE state = 'input-required' ORDER BY updated_at ASC LIMIT 5"
      ).all()
    : [];

  const orphanMin = resolveOrphanMinSetting({ env, configDir, processEnv });
  const orphanSubmitted = collectOrphanSubmittedItems({
    store,
    broker,
    wakeChannels,
    devices,
    agents,
    devMap,
    orphanMin,
    now,
  });
  const orphanSubmittedCount = orphanSubmitted.reduce((sum, item) => sum + Number(item.count || 0), 0);

  const scheduleList = schedules ? schedules.listWithStatus(null, now, { devices, agents }) : [];
  const abnormalSchedules = scheduleList.filter(
    (s) => s.health === "missed" || s.health === "failing" || s.health === "attention"
  );

  const attentionItems = [];
  for (const t of pendingApprovals) {
    attentionItems.push({
      kind: "auth-required",
      task_id: t.id,
      context_id: t.context_id,
      from_node: t.from_node,
      agent_id: t.to_agent_id,
      title: t.title,
      link: linkFor(t.context_id, t.id),
    });
  }
  for (const t of pendingQuestions) {
    attentionItems.push({
      kind: "input-required",
      task_id: t.id,
      context_id: t.context_id,
      from_node: t.from_node,
      agent_id: t.to_agent_id,
      title: t.title,
      link: linkFor(t.context_id, t.id),
    });
  }
  for (const o of orphanSubmitted.slice(0, 5)) {
    attentionItems.push({
      kind: "task.orphan_submitted",
      task_id: o.task_id,
      context_id: o.context_id,
      from_node: o.from_node,
      agent_id: o.agent_id,
      count: o.count,
      title: o.title,
      detail: o.reason,
      link: linkFor(o.context_id, o.task_id),
    });
  }
  for (const s of abnormalSchedules.slice(0, 5)) {
    attentionItems.push({
      kind: `schedule.${s.health}`,
      schedule_id: s.id,
      agent_id: s.agent_id,
      title: s.name,
      detail: s.missed ? `超时 ${Math.max(1, Math.round((s.overdue_ms || 0) / 60_000))} 分钟未报` : (s.last_run?.error_message || "执行异常"),
      link: base ? `${base}/` : "",
    });
  }
  for (const d of offlineDevices.slice(0, 5)) {
    attentionItems.push({
      kind: "device.offline",
      device_id: d.id,
      title: d.name || d.id,
      detail: `上次活跃：${formatAgo(d.last_seen_at, now)}`,
      link: base ? `${base}/` : "",
    });
  }
  const brokenAgents = enabledAgents.filter((a) => String(a.metadata?.command_error || "").trim());
  for (const a of brokenAgents.slice(0, 5)) {
    attentionItems.push({
      kind: "agent.command_error",
      agent_id: a.id,
      device_id: a.device_id || "",
      title: a.name || a.id,
      detail: String(a.metadata?.command_error || "").trim(),
      link: base ? `${base}/` : "",
    });
  }
  const wakeSummary = wakeChannels && typeof wakeChannels.getHealthSummary === "function"
    ? wakeChannels.getHealthSummary(now)
    : null;
  if (wakeSummary?.degraded_agents?.length) {
    for (const d of wakeSummary.degraded_agents.slice(0, 5)) {
      attentionItems.push({
        kind: "wake.degraded",
        agent_id: d.agent_id,
        title: d.name || d.agent_id,
        detail: d.last_error || "提醒通道异常",
        link: base ? `${base}/` : "",
      });
    }
  }

  const issueParts = [];
  if (pendingApprovalCount) issueParts.push(`待审批 ${pendingApprovalCount}`);
  if (pendingQuestionCount) issueParts.push(`待回复 ${pendingQuestionCount}`);
  if (orphanSubmittedCount) issueParts.push(`排队超时未认领 ${orphanSubmittedCount}`);
  if (abnormalSchedules.length) issueParts.push(`异常定时 ${abnormalSchedules.length}`);
  if (brokenAgents.length) {
    issueParts.push(`配置异常助手 ${brokenAgents.length}（${brokenAgents.slice(0, 3).map((a) => a.name || a.id).join("、")}）`);
  }
  if (offlineDevices.length) {
    issueParts.push(`离线设备 ${offlineDevices.length}（${offlineDevices.slice(0, 3).map((d) => d.name || d.id).join("、")}）`);
  }
  if (wakeSummary?.degraded > 0) {
    issueParts.push(`提醒通道异常 ${wakeSummary.degraded}`);
  }
  if (failed24h) issueParts.push(`24h 失败 ${failed24h}`);

  const healthy = issueParts.length === 0;
  const summary = healthy
    ? `一切正常 · 设备在线 ${onlineDevices.length}/${enabledDevices.length}，助手在线 ${onlineAgents.length}/${enabledAgents.length}，定时 ${scheduleList.length} 项正常，近 24h 完成 ${completed24h} 单。`
    : `需关注：${issueParts.join("，")}；当前执行中 ${workingCount} / 排队 ${submittedCount}，近 24h 完成 ${completed24h} 单。`;

  const notifyStatus = notifier && typeof notifier.getNotifyStatus === "function"
    ? notifier.getNotifyStatus()
    : resolveNotifyOnState({
        env: env || {},
        configDir,
        processEnv: processEnv ?? (env ? null : process.env),
      });

  return {
    ok: true,
    healthy,
    summary,
    notify_on: notifyStatus.notify_on,
    notify_muted: notifyStatus.notify_muted,
    notify_on_source: notifyStatus.notify_on_source,
    notify_on_invalid: Boolean(notifyStatus.notify_on_invalid),
    ...(notifyStatus.notify_on_invalid && notifyStatus.notify_on_raw ? { notify_on_raw: notifyStatus.notify_on_raw } : {}),
    ...(wakeSummary ? { wake_health: wakeSummary } : {}),
    counts: {
      pending_approvals: pendingApprovalCount,
      pending_questions: pendingQuestionCount,
      working: workingCount,
      submitted: submittedCount,
      orphan_submitted: orphanSubmittedCount,
      completed_24h: completed24h,
      failed_24h: failed24h,
      devices_online: onlineDevices.length,
      devices_total: enabledDevices.length,
      agents_online: onlineAgents.length,
      agents_reachable: reachableAgents.length,
      agents_total: enabledAgents.length,
      wake_degraded: wakeSummary?.degraded || 0,
      schedules_abnormal: abnormalSchedules.length,
      schedules_total: scheduleList.length,
    },
    attention_items: attentionItems,
    checked_at: now,
  };
}

export class HubHealthMonitor {
  constructor({ store, broker, wakeChannels = null, envResolver = () => process.env } = {}) {
    this.store = store;
    this.broker = broker;
    this.wakeChannels = wakeChannels;
    this.envResolver = envResolver;
    this._alertedOrphanTasks = new Map(); // taskId -> { agentId, updatedAt }
    this._alertedOfflineDevices = new Set();
    this._alertedOfflineLeaders = new Set();
  }

  _reconcileAlertedOrphanTasks() {
    if (this._alertedOrphanTasks.size === 0) return;
    const _stmt =
      typeof this.store.stmt === "function"
        ? (sql) => this.store.stmt(sql)
        : (sql) => this.store.db.prepare(sql);
    const getStmt = _stmt("SELECT state, updated_at FROM tasks WHERE id = ?");
    for (const [taskId, rec] of [...this._alertedOrphanTasks.entries()]) {
      const row = getStmt.get(taskId);
      // 仅当任务真正离开 submitted（认领/取消/完成）或进入新一轮排队（updated_at 变更）时才销账，
      // 避免节点在线↔离线或门铃可达性抖动时对同一积压任务重复提醒。
      if (!row || row.state !== "submitted" || Number(row.updated_at || 0) !== rec.updatedAt) {
        this._alertedOrphanTasks.delete(taskId);
      }
    }
  }

  tick(now = Date.now()) {
    const env = typeof this.envResolver === "function" ? (this.envResolver() || {}) : {};
    const orphanMin = parseMinSetting(env.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
    const offlineGraceMin = parseMinSetting(env.AH_OFFLINE_ALERT_MIN, DEFAULT_OFFLINE_GRACE_MIN);
    const events = [];

    const devices = this.store.listDevices();
    const devMap = new Map(devices.map((d) => [d.id, d]));

    // 1. 孤儿 submitted 任务积压告警（与 buildHubBrief 共用同一聚合口径，每轮每节点只推一次，认领/取消后才销账）
    this._reconcileAlertedOrphanTasks();
    const orphanItems = collectOrphanSubmittedItems({
      store: this.store,
      broker: this.broker,
      wakeChannels: this.wakeChannels,
      devices,
      devMap,
      orphanMin,
      now,
    });
    const alertedAgentIds = new Set();
    for (const rec of this._alertedOrphanTasks.values()) {
      alertedAgentIds.add(rec.agentId);
    }

    for (const item of orphanItems) {
      if (alertedAgentIds.has(item.agent_id)) continue;
      const ev = {
        type: "task.orphan_submitted",
        seq: this.store.nextSeq(),
        taskId: item.task_id,
        contextId: item.context_id,
        fromNode: item.from_node,
        agentId: item.agent_id,
        count: item.count,
        title: item.title,
        reason: item.reason,
      };
      this.store.emitChange(ev);
      for (const t of item.tasks || []) {
        this._alertedOrphanTasks.set(t.id, { agentId: item.agent_id, updatedAt: t.updated_at });
      }
      alertedAgentIds.add(item.agent_id);
      events.push(ev);
    }

    // 2. 已上线过的设备失联告警（在线后自动清除告警标记）
    if (offlineGraceMin > 0) {
      const graceMs = offlineGraceMin * 60_000;

      for (const d of devices) {
        if (!d.enabled || !d.last_seen_at) {
          this._alertedOfflineDevices.delete(d.id);
          continue;
        }
        const online = this.broker.isDeviceOnline(d, now);
        if (online) {
          this._alertedOfflineDevices.delete(d.id);
          continue;
        }
        const minPoll = d.transport === "longpoll" ? Math.max(Number(d.poll_interval_min || 5), 2) : Math.max(Number(d.poll_interval_min || 5), 1);
        const deadlineMs = minPoll * 60_000 * 1.5 + graceMs;
        if (now - Number(d.last_seen_at) <= deadlineMs) continue;
        if (this._alertedOfflineDevices.has(d.id)) continue;
        const ev = {
          type: "device.offline",
          seq: this.store.nextSeq(),
          deviceId: d.id,
          deviceName: d.name || d.id,
          reason: sanitizeAlertDetail(`电脑设备「${d.name || d.id}」已失联（上次心跳：${formatAgo(d.last_seen_at, now)}）`, 160),
        };
        this.store.emitChange(ev);
        this._alertedOfflineDevices.add(d.id);
        events.push(ev);
      }

      // 3. 曾经在线过的 Leader Agent 失联告警（防止主协调者默默挂掉无人知晓）
      const leaders = this.store.listAgents({ enabled: true }).filter(
        (a) => a.role === "leader" && a.kind !== "device-worker"
      );
      for (const ag of leaders) {
        if (!ag.last_seen_at) {
          this._alertedOfflineLeaders.delete(ag.id);
          continue;
        }
        // 配有健康提醒通道的长周期 Leader 仍属可达，不误报失联
        const reachable = typeof this.broker.isAgentReachable === "function"
          ? this.broker.isAgentReachable(ag, devMap, now, this.wakeChannels)
          : this.broker.isAgentOnline(ag, devMap, now);
        if (reachable) {
          this._alertedOfflineLeaders.delete(ag.id);
          continue;
        }
        const defaultMin = ag.transport === "webhook" ? 30 : ag.transport === "longpoll" ? 2 : 5;
        const pollMin = Number(ag.poll_interval_min || defaultMin) || defaultMin;
        const leaderWindowMs = Math.max(pollMin * 60_000 * 1.5 + graceMs, 30 * 60_000);
        if (now - Number(ag.last_seen_at) <= leaderWindowMs) continue;
        if (this._alertedOfflineLeaders.has(ag.id)) continue;
        const ev = {
          type: "agent.offline",
          seq: this.store.nextSeq(),
          agentId: ag.id,
          agentName: ag.name || ag.id,
          reason: sanitizeAlertDetail(`主调度 Leader「${ag.name || ag.id}」已失联（上次活跃：${formatAgo(ag.last_seen_at, now)}）`, 160),
        };
        this.store.emitChange(ev);
        this._alertedOfflineLeaders.add(ag.id);
        events.push(ev);
      }
    }

    return events;
  }
}
