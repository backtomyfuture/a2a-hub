// Hub 全局健康简报、派单风险提醒与无人值守失联/积压巡检。
// 遵循「正常静默、异常才响」原则：
// 1. buildHubBrief：基于全局 SQL 聚合，为 Leader（a2a_hub_status）和 HTTP /api/v1/status/brief 提供准确的一句话全局体检；
// 2. buildDispatchWarnings：派单成功时即时提醒离线目标或高排队深度，不破坏原子契约；
// 3. HubHealthMonitor：定期检测孤儿 submitted 积压（按目标节点聚合、避让离线设备与长周期轮询节点）、设备离线、Leader 失联，每轮异常只告警一次，恢复后自动重置。

import { resolveNotifyOnState, sanitizeAlertDetail } from "./notifier.mjs";
import { isScriptWorker } from "./script-worker.mjs";

const DEFAULT_ORPHAN_MIN = 30;
const DEFAULT_OFFLINE_GRACE_MIN = 15;

function parseMinSetting(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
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
    this._alertedOrphanAgents = new Set();
    this._alertedOfflineDevices = new Set();
    this._alertedOfflineLeaders = new Set();
  }

  tick(now = Date.now()) {
    const env = typeof this.envResolver === "function" ? (this.envResolver() || {}) : {};
    const orphanMin = parseMinSetting(env.AH_ORPHAN_TASK_MIN, DEFAULT_ORPHAN_MIN);
    const offlineGraceMin = parseMinSetting(env.AH_OFFLINE_ALERT_MIN, DEFAULT_OFFLINE_GRACE_MIN);
    const events = [];

    const devices = this.store.listDevices();
    const devMap = new Map(devices.map((d) => [d.id, d]));

    // 1. 孤儿 submitted 任务积压告警：
    //    - 按进入当前 submitted 的 updated_at 计等待时长（避免失败重试/审批放行立刻误报）；
    //    - 跳过已暂停 Agent/设备，且长周期轮询节点按 1.5x poll_interval_min 自动放宽阈值；
    //    - 目标所属设备已离线时不再逐条刷屏（由 device.offline 统一归口告警）；
    //    - 按目标 Agent 聚合为单条摘要告警，避免积压 50 单触发 50 条推送风暴。
    if (orphanMin > 0) {
      const _stmt = typeof this.store.stmt === "function"
        ? (sql) => this.store.stmt(sql)
        : (sql) => this.store.db.prepare(sql);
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

      const overdueByAgent = new Map();
      for (const r of rows) {
        let devNeverSeen = false;
        let devName = "";
        if (r.device_id) {
          const dev = devMap.get(r.device_id);
          if (dev && !this.broker.isDeviceOnline(dev, now)) {
            // 已上线过但掉线的设备由 device.offline 统一告警；从未连上的设备不会触发 device.offline，需在此兜底提示。
            if (dev.last_seen_at) continue;
            devNeverSeen = true;
            devName = dev.name || dev.id;
          }
        }
        const pollMin = r.agent_transport === "poll" ? (Number(r.agent_poll_min || 5) || 5) : 0;
        const effectiveMin = pollMin > 0 ? Math.max(orphanMin, Math.ceil(pollMin * 1.5)) : orphanMin;
        if (now - Number(r.updated_at || 0) <= effectiveMin * 60_000) continue;

        let list = overdueByAgent.get(r.to_agent_id);
        if (!list) {
          list = [];
          overdueByAgent.set(r.to_agent_id, list);
        }
        list.push({ ...r, _devNeverSeen: devNeverSeen, _devName: devName });
      }

      for (const oldAgentId of [...this._alertedOrphanAgents]) {
        if (!overdueByAgent.has(oldAgentId)) this._alertedOrphanAgents.delete(oldAgentId);
      }

      for (const [agentId, list] of overdueByAgent.entries()) {
        if (this._alertedOrphanAgents.has(agentId)) continue;
        const oldest = list[0];
        const waitMin = Math.max(1, Math.round((now - Number(oldest.updated_at || now)) / 60_000));
        const hasRetry = list.some((x) => Number(x.retry_count || 0) > 0);
        const isBusy = Boolean(oldest.is_busy);
        const agLabel = oldest.agent_name || agentId;
        const countPrefix = list.length > 1 ? `共 ${list.length} 个任务（最早「${oldest.title || oldest.id}」）` : `任务`;
        const stageLabel = hasRetry ? "失败重试后重新排队" : "已排队";
        const tailHint = oldest._devNeverSeen
          ? `所属电脑「${oldest._devName}」尚未上线连接，任务无法认领`
          : isBusy
            ? `${agLabel} 当前在线但有其他任务正在执行，队列出现积压`
            : `仍未被 ${agLabel} 认领，请检查目标节点是否在线`;
        const ev = {
          type: "task.orphan_submitted",
          seq: this.store.nextSeq(),
          taskId: oldest.id,
          contextId: oldest.context_id,
          fromNode: oldest.from_node,
          agentId,
          count: list.length,
          title: list.length > 1 ? `${oldest.title || oldest.id} 等 ${list.length} 个任务` : oldest.title,
          reason: sanitizeAlertDetail(`${countPrefix}${stageLabel} ${waitMin} 分钟，${tailHint}`, 180),
        };
        this.store.emitChange(ev);
        this._alertedOrphanAgents.add(agentId);
        events.push(ev);
      }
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
