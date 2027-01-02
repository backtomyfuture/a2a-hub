// 助手与电脑统一状态/筛选/派发提示视图模型（零依赖纯函数，供卡片、列表、抽屉与派单选择器共用）。

import { isEn, tr } from "./i18n.js";
import {
  agentConfiguredModel,
  formatRelativeTime,
  isModelInAgentCatalog,
  isScriptAgent,
  stateLabel,
} from "./utils.js";

const LIVE_STATE_PRIORITY = {
  working: 0,
  "auth-required": 1,
  "input-required": 2,
  submitted: 3,
};

// 汇总单个 Agent 的实时活跃任务（含执行中、待处理、排队待认领），供卡片与「进行中」筛选共用。
export function getAgentLiveTaskSummary(agent, tasks = []) {
  if (!agent) return { hasLive: false, task: null, state: "", title: "", totalCount: 0 };
  const list = Array.isArray(tasks) ? tasks : [];
  const live = list.filter((t) => t && t.to_agent_id === agent.id && t.state in LIVE_STATE_PRIORITY);
  live.sort((a, b) => {
    if (agent.active_task_id) {
      if (a.id === agent.active_task_id && b.id !== agent.active_task_id) return -1;
      if (b.id === agent.active_task_id && a.id !== agent.active_task_id) return 1;
    }
    const pd = LIVE_STATE_PRIORITY[a.state] - LIVE_STATE_PRIORITY[b.state];
    if (pd !== 0) return pd;
    return Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0);
  });

  const primary = live[0] || null;
  if (primary) {
    return {
      hasLive: true,
      task: primary,
      state: primary.state,
      title: primary.title || primary.id,
      totalCount: live.length,
    };
  }
  if (agent.active_task_id) {
    return {
      hasLive: true,
      task: null,
      state: "working",
      title: agent.active_task_id,
      totalCount: 1,
    };
  }
  return { hasLive: false, task: null, state: "", title: "", totalCount: 0 };
}

export function getAgentBlockingConstraints(agent) {
  const list = Array.isArray(agent?.constraints) ? agent.constraints : [];
  return list.filter((c) => c && c.message && c.severity === "blocking");
}

export function getAgentWarningConstraints(agent) {
  const list = Array.isArray(agent?.constraints) ? agent.constraints : [];
  return list.filter((c) => c && c.message && c.severity !== "blocking");
}

export function getAgentCommandError(agent) {
  return String(agent?.command_error || agent?.metadata?.command_error || "").trim();
}

export function isAgentModelInvalid(agent) {
  if (!agent || isScriptAgent(agent)) return false;
  if (agent.default_model_invalid === true) return true;
  const configured = agentConfiguredModel(agent);
  if (!configured) return false;
  return !isModelInAgentCatalog(agent, configured).valid;
}

export function normalizeAgentFilter(filterId) {
  const raw = String(filterId || "all").trim();
  if (raw === "online") return "available";
  if (raw === "available" || raw === "running" || raw === "paused" || raw === "all") return raw;
  return "all";
}

function resolveEffectivePollMinutes(agentOrDevice) {
  const transport = String(agentOrDevice?.transport || "poll");
  const fallback = transport === "webhook" ? 30 : transport === "longpoll" ? 2 : 5;
  const raw = Number(agentOrDevice?.poll_interval_min || fallback);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  if (transport === "longpoll") return Math.max(raw, 2);
  return Math.max(raw, 1);
}

// 解析所属电脑的连接状态：先判断暂停，再区分待首次连接（不标红）、已连接与暂时离线。
export function resolveDeviceConnectionStatus(device, allDevWorkers = [], { now = Date.now() } = {}) {
  const en = isEn();
  const workers = Array.isArray(allDevWorkers) ? allDevWorkers : [];
  if (!device) {
    return {
      code: "unknown",
      label: en ? "Unknown" : "状态未知",
      tone: "muted",
      avatarStatus: "offline",
      needsOnboarding: false,
      zeroWorkers: false,
      paused: false,
      pollOverdue: false,
      detail: "",
    };
  }
  if (device.needs_reconnect) {
    return {
      code: "needs_reconnect",
      label: en ? "Reconnect required" : "待重新连接",
      tone: "warning",
      avatarStatus: "offline",
      needsOnboarding: true,
      needsReconnect: true,
      zeroWorkers: workers.length === 0,
      paused: false,
      pollOverdue: false,
      detail: en
        ? "Credentials were cleared during migration. Click Reconnect to generate a one-time command."
        : "迁移后设备凭据已清空，请点击「重新连接」生成一次性接入命令恢复连接。",
    };
  }
  if (device.enabled === false) {
    return {
      code: "paused",
      label: en ? "Paused" : "已暂停",
      tone: "paused",
      avatarStatus: "paused",
      needsOnboarding: false,
      zeroWorkers: false,
      paused: true,
      pollOverdue: false,
      detail: en ? "Paused from receiving tasks. Resume this device anytime." : "已暂停接活，需要时可恢复电脑",
    };
  }
  const isOnline = Boolean(device.online || device.connected);
  const lastSeen = Number(device.last_seen_at || 0);
  if (!isOnline && !lastSeen) {
    return {
      code: "never_connected",
      label: en ? "Awaiting first connection" : "待首次连接",
      tone: "muted",
      avatarStatus: "offline",
      needsOnboarding: true,
      zeroWorkers: workers.length === 0,
      paused: false,
      pollOverdue: false,
      detail: en
        ? "Not connected yet. Run the join command on the target computer to bring it online."
        : "尚未连通中台，在目标电脑运行连接命令后自动上线",
    };
  }
  if (isOnline) {
    return {
      code: "online",
      label: en ? "Connected" : "已连接",
      tone: "ok",
      avatarStatus: "online",
      needsOnboarding: false,
      zeroWorkers: workers.length === 0,
      paused: false,
      pollOverdue: false,
      detail: workers.length === 0 ? (en ? "Connected, no tools added yet" : "已连接，尚未添加工具") : "",
    };
  }
  const pollMin = resolveEffectivePollMinutes(device);
  const pollOverdue = lastSeen > 0 && now - lastSeen > pollMin * 60_000 * 1.5;
  return {
    code: "offline",
    label: en ? "Offline" : "暂时离线",
    tone: "offline",
    avatarStatus: "offline",
    needsOnboarding: false,
    zeroWorkers: workers.length === 0,
    paused: false,
    pollOverdue,
    detail: lastSeen
      ? en
        ? `Last seen ${formatRelativeTime(lastSeen)}; will resume automatically once online`
        : `最近活跃 ${formatRelativeTime(lastSeen)}，恢复在线后继续接单`
      : en
        ? "Waiting for device to reconnect"
        : "等待电脑重新连接",
  };
}

function collectAgentRestrictions(agent, { isScript, commandError, blocking, onlineOrUsable, pollNoteNeeded }) {
  const en = isEn();
  const notes = [];
  if (commandError) {
    notes.push({ severity: "danger", kind: "command_error", text: commandError });
  }
  for (const c of blocking) {
    notes.push({ severity: "danger", kind: "constraint_blocking", text: c.message });
  }
  if (!isScript && isAgentModelInvalid(agent)) {
    const model = agentConfiguredModel(agent);
    notes.push({
      severity: "warning",
      kind: "model_invalid",
      text: model
        ? en
          ? `Default model ${model} is unavailable; please select another`
          : `默认模型 ${model} 已下线，请重选`
        : en
          ? "Default model is unavailable; please select another"
          : "默认模型已下线，请重选",
    });
  }
  const wakeHealth = agent?.wake_health && typeof agent.wake_health === "object" ? agent.wake_health : null;
  if (wakeHealth?.status === "degraded") {
    const suffix = pollNoteNeeded ? (en ? ", polling fallback still active" : "，仍可按周期轮询") : "";
    const detail = wakeHealth.last_error ? (en ? `: ${wakeHealth.last_error}` : `：${wakeHealth.last_error}`) : "";
    notes.push({
      severity: "warning",
      kind: "wake_degraded",
      text: `${en ? "Wake alert degraded" : "提醒异常"}${suffix}`,
      title: `${en ? "Wake alert degraded" : "提醒异常"}${detail}${suffix}`,
    });
  }
  const mcpEv = agent?.mcp_events_health && typeof agent.mcp_events_health === "object" ? agent.mcp_events_health : null;
  if (mcpEv?.status === "degraded") {
    const degradedEvents =
      mcpEv.by_event && typeof mcpEv.by_event === "object"
        ? Object.entries(mcpEv.by_event)
            .filter(([, ev]) => ev?.status === "degraded")
            .map(([name]) => name)
        : [];
    const evTag = degradedEvents.length ? ` (${degradedEvents.join(", ")})` : "";
    const suffix = pollNoteNeeded ? (en ? ", polling fallback still active" : "，仍可按周期轮询") : "";
    const detail = mcpEv.last_error ? (en ? `: ${mcpEv.last_error}` : `：${mcpEv.last_error}`) : "";
    notes.push({
      severity: "warning",
      kind: "mcp_events_degraded",
      text: `${en ? "Live events degraded" : "实时提醒异常"}${suffix}`,
      title: `${en ? "Live events degraded" : "实时提醒异常"}${evTag}${detail}${suffix}`,
    });
  } else if (mcpEv?.status === "expired") {
    const suffix = onlineOrUsable ? (en ? ", polling still available" : "，当前仍可轮询") : "";
    notes.push({
      severity: "warning",
      kind: "mcp_events_expired",
      text: `${en ? "Live events expired" : "实时提醒已过期"}${suffix}`,
      title: mcpEv.last_error || (en ? "Live events subscription expired; re-subscribe in the client" : "实时提醒订阅已过期，请在客户端重新订阅"),
    });
  }
  const tel = agent?.telemetry;
  if (tel && Number(tel.sample_count || 0) > 0 && (tel.health_status === "degraded" || tel.degraded === true)) {
    const fails = Number(tel.consecutive_failures || 0);
    notes.push({
      severity: "danger",
      kind: "telemetry_degraded",
      text: fails > 0
        ? en
          ? `Degraded (${fails} consecutive failures)`
          : `性能降级（连续失败 ${fails} 次）`
        : en
          ? "Degraded"
          : "性能降级",
      title: en ? `${fails} consecutive recent failures` : `近期连续失败 ${fails} 次`,
    });
  }
  for (const w of getAgentWarningConstraints(agent)) {
    notes.push({ severity: "warning", kind: "constraint_warning", text: w.message });
  }
  return notes;
}

// 统一助手接活状态判定：卡片、筛选、抽屉与派单选择器同源使用。
// 严格区分：暂停 / 配置阻塞 / 待首次连接 / 在线 / 可唤醒 / 周期检查待命 / 轮询逾期 / 离线可排队；
// 同时区分 canDispatch（是否允许派给它）与 canStartNow（现在能否立刻开始）。
export function resolveAgentAvailability(agent, { device = null, devices = [], tasks = [], now = Date.now() } = {}) {
  const en = isEn();
  const isScript = isScriptAgent(agent);
  const dev =
    device ||
    (agent?.kind === "device-worker" && agent?.device_id
      ? (Array.isArray(devices) ? devices.find((d) => d && d.id === agent.device_id) || null : null)
      : null);
  const devicePaused = Boolean(agent?.kind === "device-worker" && dev && dev.enabled === false);
  const agentManuallyPaused = Boolean(
    agent?.manually_paused === true ||
    (agent?.manually_paused === undefined && agent?.enabled === false)
  );
  const paused = Boolean(agentManuallyPaused || devicePaused);
  const commandError = getAgentCommandError(agent);
  const blocking = getAgentBlockingConstraints(agent);
  const live = getAgentLiveTaskSummary(agent, tasks);
  const queueDepth = Number(agent?.queue_depth || 0);

  const wakeHealth = agent?.wake_health && typeof agent.wake_health === "object" ? agent.wake_health : null;
  const mcpEv = agent?.mcp_events_health && typeof agent.mcp_events_health === "object" ? agent.mcp_events_health : null;
  const inboxEv =
    mcpEv?.by_event && typeof mcpEv.by_event === "object" && mcpEv.by_event["inbox.task_ready"]
      ? mcpEv.by_event["inbox.task_ready"]
      : mcpEv;
  const hasWakeHealthy = Boolean(
    wakeHealth?.enabled && wakeHealth?.reachable && wakeHealth?.status !== "degraded"
  );
  const hasMcpEventsHealthy = Boolean(
    mcpEv?.enabled &&
      mcpEv?.reachable &&
      !["degraded", "expired", "revoked", "paused"].includes(String(inboxEv?.status || ""))
  );
  const hasWebhookReady = Boolean(agent?.transport === "webhook" && agent?.webhook_url);
  const isDeviceWorker = agent?.kind === "device-worker";
  const lastSeenAt = Number(agent?.last_seen_at || 0);
  const pollMin = resolveEffectivePollMinutes(agent);
  const transport = String(agent?.transport || "poll");

  // 0) 迁移后凭据已清空：独立助手优先显示「待重新连接」，避免被归入「已暂停」而漏掉重授权入口
  if (!isDeviceWorker && agent?.needs_reconnect) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "needs_reconnect",
      label: tr("待重新连接", "Reconnect required"),
      tone: "warning",
      avatarStatus: "offline",
      canDispatch: false,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: false,
      needsReconnect: true,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: tr("请重新授权 MCP 或重设访问令牌", "Re-authorize MCP or reset token"),
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "link",
    };
  }

  // 0.5) 设备工具所属电脑待重连：保持可见并引导机主先重连所属电脑
  if (isDeviceWorker && dev?.needs_reconnect) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "needs_reconnect",
      label: tr("电脑待重新连接", "Host reconnect required"),
      tone: "warning",
      avatarStatus: "offline",
      canDispatch: false,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: false,
      needsReconnect: true,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: tr("请先重新连接所属电脑", "Reconnect the host computer first"),
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "link",
    };
  }

  // 1) 暂停优先级最高
  if (paused) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "paused",
      label: devicePaused ? tr("电脑已暂停", "Device paused") : tr("已暂停", "Paused"),
      tone: "paused",
      avatarStatus: "paused",
      canDispatch: false,
      canStartNow: false,
      isAvailable: false,
      isPaused: true,
      isBlocked: Boolean(commandError || blocking.length),
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: "",
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "pause",
    };
  }

  // 2) 配置阻塞（启动命令异常或服务端 blocking 约束）
  if (commandError || blocking.length > 0) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "blocked",
      label: commandError ? tr("配置阻塞", "Config blocked") : tr("受限不可派单", "Blocked"),
      tone: "danger",
      avatarStatus: "offline",
      canDispatch: false,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: true,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: "",
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "alert",
    };
  }

  // 3) 设备工具：以所属电脑连接事实为准，不把局部异常误报为整机离线
  if (isDeviceWorker) {
    const devStatus = dev ? resolveDeviceConnectionStatus(dev, [], { now }) : null;
    if (devStatus?.code === "never_connected") {
      const restrictions = collectAgentRestrictions(agent, {
        isScript,
        commandError,
        blocking,
        onlineOrUsable: false,
        pollNoteNeeded: false,
      });
      return {
        code: "awaiting_connect",
        label: tr("待首次连接", "Awaiting connection"),
        tone: "muted",
        avatarStatus: "offline",
        canDispatch: true,
        canStartNow: false,
        isAvailable: false,
        isPaused: false,
        isBlocked: false,
        hasLive: live.hasLive,
        live,
        queueDepth,
        waitReason: tr("电脑首次连通后自动开始", "Starts once the device connects"),
        restrictions,
        primaryRestriction: restrictions[0] || null,
        statusIcon: "clock",
      };
    }

    const devOnline = dev ? devStatus.code === "online" : Boolean(agent?.online || agent?.connected);
    const workerOnline = devOnline && agent?.online !== false;
    if (workerOnline) {
      const restrictions = collectAgentRestrictions(agent, {
        isScript,
        commandError,
        blocking,
        onlineOrUsable: true,
        pollNoteNeeded: false,
      });
      return {
        code: "online",
        label: tr("在线", "Online"),
        tone: "ok",
        avatarStatus: "online",
        canDispatch: true,
        canStartNow: true,
        isAvailable: true,
        isPaused: false,
        isBlocked: false,
        hasLive: live.hasLive,
        live,
        queueDepth,
        waitReason: "",
        restrictions,
        primaryRestriction: restrictions[0] || null,
        statusIcon: "check",
      };
    }

    const hasSeenBefore = Boolean(dev?.last_seen_at || lastSeenAt);
    const isNeverConnected = !hasSeenBefore && !dev;
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: isNeverConnected ? "awaiting_connect" : "offline",
      label: isNeverConnected
        ? tr("待首次连接", "Awaiting connection")
        : dev && devStatus?.code === "offline"
          ? tr("电脑离线 · 可排队", "Device offline · Queueable")
          : tr("暂时离线 · 可排队", "Offline · Queueable"),
      tone: isNeverConnected ? "muted" : "offline",
      avatarStatus: "offline",
      canDispatch: true,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: isNeverConnected
        ? tr("首次连通后自动开始", "Starts once connected")
        : dev && devStatus?.code === "offline"
          ? tr("电脑上线后自动开始", "Starts when the device is back online")
          : tr("恢复在线后自动开始", "Starts when back online"),
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "clock",
    };
  }

  // 4) 独立 / 云端 Agent：结合实时连接、健康唤醒渠道与真实轮询窗口
  const isLiveConnected = Boolean(agent?.connected || (transport === "longpoll" && agent?.online));
  const isOnline = Boolean(agent?.online);
  const wakeChannelReachable = Boolean(hasMcpEventsHealthy || hasWakeHealthy || (!isOnline && agent?.reachable));

  // 实时在线（长连接或活跃连接）
  if (isLiveConnected) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: true,
      pollNoteNeeded: false,
    });
    return {
      code: "online",
      label: tr("在线", "Online"),
      tone: "ok",
      avatarStatus: "online",
      canDispatch: true,
      canStartNow: true,
      isAvailable: true,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: "",
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "check",
    };
  }

  // 唤醒渠道健康可达（MCP Events / iMessage / 服务端可达判定 / 已配置门铃的在线 Webhook）
  if (hasMcpEventsHealthy || hasWakeHealthy || (isOnline && hasWebhookReady) || wakeChannelReachable) {
    const wakeViaLabel = hasMcpEventsHealthy
      ? tr("实时事件唤醒", "Live event wake")
      : hasWakeHealthy
        ? tr("Mac 信息提醒唤醒", "Mac iMessage wake")
        : hasWebhookReady || transport === "webhook"
          ? tr("门铃唤醒", "Webhook wake")
          : tr("可随时唤醒", "Wakeable on demand");
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: true,
      pollNoteNeeded: false,
    });
    return {
      code: "wakeable",
      label: tr("可唤醒", "Wakeable"),
      tone: "ok",
      avatarStatus: "online",
      canDispatch: true,
      canStartNow: true,
      isAvailable: true,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: wakeViaLabel,
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "zap",
    };
  }

  // 在线轮询窗口内（有近期联系证据；仅配置周期不足以判为可用）
  if (isOnline && transport === "poll") {
    const hasPollProof = lastSeenAt > 0 || agent?.online === true;
    if (hasPollProof) {
      const restrictions = collectAgentRestrictions(agent, {
        isScript,
        commandError,
        blocking,
        onlineOrUsable: true,
        pollNoteNeeded: true,
      });
      return {
        code: "polling",
        label: tr("待命 · 周期检查", "Standby · Polling"),
        tone: "ok",
        avatarStatus: "online",
        canDispatch: true,
        canStartNow: false,
        isAvailable: true,
        isPaused: false,
        isBlocked: false,
        hasLive: live.hasLive,
        live,
        queueDepth,
        waitReason: en ? `Checks every ${pollMin} min` : `每 ${pollMin} 分钟检查领取`,
        restrictions,
        primaryRestriction: restrictions[0] || null,
        statusIcon: "clock",
      };
    }
  }

  // 其他情况但服务端标记 online === true（兼容未传 transport 的节点）
  if (isOnline) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: true,
      pollNoteNeeded: true,
    });
    return {
      code: "online",
      label: tr("在线", "Online"),
      tone: "ok",
      avatarStatus: "online",
      canDispatch: true,
      canStartNow: true,
      isAvailable: true,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: "",
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "check",
    };
  }

  // 尚未首次连通：不标红，允许排队等待首次连通
  if (!lastSeenAt) {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "awaiting_connect",
      label: tr("待首次连接", "Awaiting connection"),
      tone: "muted",
      avatarStatus: "offline",
      canDispatch: true,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: tr("首次连通后自动开始", "Starts once connected"),
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "clock",
    };
  }

  // 周期检查逾期（曾联系过但已超过轮询窗口且无健康唤醒）
  if (transport === "poll") {
    const restrictions = collectAgentRestrictions(agent, {
      isScript,
      commandError,
      blocking,
      onlineOrUsable: false,
      pollNoteNeeded: false,
    });
    return {
      code: "poll_overdue",
      label: tr("轮询逾期", "Poll overdue"),
      tone: "warning",
      avatarStatus: "offline",
      canDispatch: true,
      canStartNow: false,
      isAvailable: false,
      isPaused: false,
      isBlocked: false,
      hasLive: live.hasLive,
      live,
      queueDepth,
      waitReason: en
        ? `Expected every ${pollMin}m, last seen ${formatRelativeTime(lastSeenAt)}`
        : `预期每 ${pollMin} 分钟检查，上次 ${formatRelativeTime(lastSeenAt)}`,
      restrictions,
      primaryRestriction: restrictions[0] || null,
      statusIcon: "alert",
    };
  }

  // 曾在线的 longpoll / webhook 当前失联，仍可排队
  const restrictions = collectAgentRestrictions(agent, {
    isScript,
    commandError,
    blocking,
    onlineOrUsable: false,
    pollNoteNeeded: false,
  });
  return {
    code: "offline",
    label: tr("暂时失联 · 可排队", "Offline · Queueable"),
    tone: "offline",
    avatarStatus: "offline",
    canDispatch: true,
    canStartNow: false,
    isAvailable: false,
    isPaused: false,
    isBlocked: false,
    hasLive: live.hasLive,
    live,
    queueDepth,
    waitReason: en
      ? `Starts once back online (last seen ${formatRelativeTime(lastSeenAt)})`
      : `恢复联系后开始（上次 ${formatRelativeTime(lastSeenAt)}）`,
    restrictions,
    primaryRestriction: restrictions[0] || null,
    statusIcon: "clock",
  };
}

export function formatLiveTaskText(live) {
  if (!live?.hasLive) return "";
  const en = isEn();
  const extra = live.totalCount > 1 ? (en ? ` (+${live.totalCount - 1})` : `（+${live.totalCount - 1}）`) : "";
  if (live.state === "working") return `${en ? "Running: " : "执行中："}${live.title}${extra}`;
  if (live.state === "auth-required" || live.state === "input-required") {
    return `${stateLabel(live.state)}${en ? ": " : "："}${live.title}${extra}`;
  }
  return `${en ? "Queued: " : "排队中："}${live.title}${extra}`;
}

// 只在用户从具体助手发起时预选接收方。助手自报的元数据不代表机主偏好。
export function dispatchLeaderHint(agents, options) {
  const en = isEn();
  const leaders = agents.filter((a) => a.enabled && a.role === "leader" && a.kind !== "controller");
  if (!leaders.length) return "";
  if (leaders.length > 1) return en ? "Multiple leaders available. Choose who should handle this task." : "有多位总管，请选择这次交给谁。";
  const [leader] = leaders;
  const status = resolveAgentAvailability(leader, options);
  if (status.isAvailable) return "";
  return en
    ? `Leader "${leader.name || leader.id}" is currently ${status.label}; you can also pick another available agent.`
    : `总管「${leader.name || leader.id}」当前${status.label}，也可选择其他可用助手。`;
}
