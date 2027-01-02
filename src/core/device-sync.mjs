// 本机 Hub 设备 Worker 合并与设备长轮询核心状态机（纯核心域，供同进程客户端与 HTTP 路由共同复用）。
// 严守安全边界：本机 Hub 设备的 Worker 清单、名称、角色与审批策略严格只信磁盘 workers.json 与 T3 trusted-folders。

import { collectDeviceControlSignals, normalizePollIdList } from "./broker.mjs";
import { CATALOG_MODES, isExplicitCapabilityCard, normalizeCatalogMode } from "./capability-card.mjs";
import {
  enrichWorkerSyncEntry,
  isStandardBuiltinWorkerTemplate,
  isT3TrustedFoldersPresent,
  isT3Worker,
  loadWorkersJsonCached,
  resolveWorkerCliSpec,
} from "./config.mjs";
import { resolveCodexAppServerPolicy } from "./codex-app-server-transport.mjs";
import { resolveClaudeStreamEligibility } from "./claude-stream-transport.mjs";
import { readNodeAppEnvState, resolveNativeClaudeEnabled, resolveNativeCodexEnabled } from "./node-config.mjs";
import { isPairedGrantDevice, loadDeviceGrants, resolveEffectiveGrantedWorker, listGrantedWorkspacesForWorker } from "./device-grants.mjs";
import { inspectT3McpStatus } from "./t3-mcp-auth.mjs";

// 解析设备 sync 应落库的 Worker 列表；本机 Hub 设备严格只信磁盘 workers.json，远端设备直接采用上报清单。
export function resolveDeviceSyncWorkers({
  isLocalHubDevice = false,
  incomingWorkers = [],
  configDir,
  env = process.env,
} = {}) {
  if (!isLocalHubDevice) {
    return Array.isArray(incomingWorkers) ? incomingWorkers : [];
  }
  // 安全边界：本机 Hub 设备的 Worker 清单与名称/角色/审批策略严格只信磁盘 workers.json，
  // 严禁通过请求体增删本机 Worker 或篡改配置；仅对磁盘已有同 key Worker 合并上报的 command_error 与能力目录。
  const incomingByKey = new Map(
    (Array.isArray(incomingWorkers) ? incomingWorkers : [])
      .filter((w) => w && typeof w === "object" && String(w.key || "").trim())
      .map((w) => [String(w.key).trim(), w])
  );
  const diskWorkers = loadWorkersJsonCached(configDir);
  const hasAnyT3 = diskWorkers.some((w) => isT3Worker(w));
  const t3TrustedPresent = hasAnyT3 ? isT3TrustedFoldersPresent({ env }) : false;
  const localAppEnv = readNodeAppEnvState(configDir, { processEnv: env }).mergedEnv;
  const localNativeCodexEnabled = resolveNativeCodexEnabled(localAppEnv, true);
  const localNativeClaudeEnabled = resolveNativeClaudeEnabled(localAppEnv, true);

  const entries = diskWorkers.map((diskW) => {
    const inc = incomingByKey.get(String(diskW?.key || "").trim());
    const incomingErr = inc?.metadata?.command_error;
    const errOpt = incomingErr !== undefined ? { commandError: incomingErr } : {};
    const t3HasTrusted = isT3Worker(diskW) && t3TrustedPresent;
    const diskWsDisabled =
      diskW &&
      Object.prototype.hasOwnProperty.call(diskW, "workspace_root") &&
      String(diskW.workspace_root ?? "").trim() === "";
    const wsOpt = t3HasTrusted
      ? {}
      : diskWsDisabled
        ? { workspaces: [] }
        : Array.isArray(inc?.workspaces)
          ? { workspaces: inc.workspaces }
          : {};
    // 远程修改开关与最近一次修改结果只是展示数据（授权在设备本机守护），照单转入；其余字段仍只信磁盘。
    const editOpt = inc?.metadata?.workspace_edit ? { workspaceEdit: inc.metadata.workspace_edit } : {};
    // 本机 Hub 同步会按磁盘 workers.json 重算 metadata；T3 必须带上实时 MCP 就绪态，否则会把 native 盖回 none。
    const t3Opt = isT3Worker(diskW)
      ? { t3McpStatus: inspectT3McpStatus({ configDir, env, worker: diskW }) }
      : {};
    const diskSpec = resolveWorkerCliSpec(diskW);
    const codexNativeAllowed =
      !isT3Worker(diskW) &&
      diskSpec?.key === "codex" &&
      localNativeCodexEnabled &&
      inc?.metadata?.steer_mode === "native" &&
      (() => {
        const builtin = isStandardBuiltinWorkerTemplate(diskW, {
          commandTemplate: diskW.command,
          cliSpec: diskSpec,
        });
        if (!builtin.matched || builtin.isLegacy) return false;
        const policy = resolveCodexAppServerPolicy(diskW, { cliSpec: diskSpec });
        return Boolean(policy.supported && policy.isStandardBuiltin);
      })();
    const codexOpt = codexNativeAllowed ? { codexAppServerReady: true } : {};
    const claudeNativeAllowed =
      !isT3Worker(diskW) &&
      diskSpec?.key === "claude" &&
      localNativeClaudeEnabled &&
      inc?.metadata?.steer_mode === "native" &&
      Boolean(resolveClaudeStreamEligibility(diskW, { cliSpec: diskSpec }).supported);
    const claudeOpt = claudeNativeAllowed ? { claudeStreamReady: true } : {};
    const diskIsT3 = isT3Worker(diskW);
    const rawIncomingMode = normalizeCatalogMode(inc?.metadata?.catalog_mode ?? inc?.catalog_mode);
    // T3 始终忽略 suggested 标记，异常空建议卡不得清除旧权威目录。
    const incomingMode = diskIsT3 && rawIncomingMode === CATALOG_MODES.SUGGESTED ? "" : rawIncomingMode;
    const incomingCard = {
      detected_model: String(inc?.detected_model || "").trim(),
      models: Array.isArray(inc?.model_catalog) ? inc.model_catalog : [],
      ...(incomingMode ? { catalog_mode: incomingMode } : {}),
    };
    if (inc?.capability_card_included && isExplicitCapabilityCard(incomingCard, { isT3: diskIsT3 })) {
      return enrichWorkerSyncEntry(diskW, {
        env,
        ...errOpt,
        ...wsOpt,
        ...editOpt,
        ...t3Opt,
        ...codexOpt,
        ...claudeOpt,
        capabilityCard: incomingCard,
      });
    }
    return enrichWorkerSyncEntry(diskW, { env, ...errOpt, ...wsOpt, ...editOpt, ...t3Opt, ...codexOpt, ...claudeOpt, omitCapabilityCard: true });
  });
  return applyEmbeddedGrants(configDir, entries, diskWorkers);
}

// 本机仍展示已发现工具及模型目录。能否派单、可用目录只由本机授权决定。
export function applyEmbeddedGrants(configDir, entries, workers = loadWorkersJsonCached(configDir)) {
  if (!isPairedGrantDevice(configDir)) return entries;
  const state = loadDeviceGrants(configDir);
  const byKey = new Map(workers.map((w) => [w.key, w]));
  return entries.map((entry) => {
    const worker = byKey.get(entry.key);
    const workspaces = listGrantedWorkspacesForWorker(state, entry.key, { configDir });
    const resolved = worker && workspaces.length ? resolveEffectiveGrantedWorker(worker, state.grants[entry.key]) : null;
    const allowed = Boolean(resolved?.ok);
    const metadata = {
      ...entry.metadata, grant_controlled: true, workspace_required: true, grant_unavailable: !allowed,
      grant_mode: allowed ? resolved.mode : "", grant_access_level: allowed ? resolved.accessLevel : "",
      sandbox_enforced: Boolean(resolved?.sandboxEnforced), remote_settings_forbidden: true,
      workspace_edit: { remote_edit: false }, transcript_excerpts_supported: false, save_transcript_excerpts: false,
    };
    delete metadata.workspace_state;
    return { ...entry, enabled: worker?.grant_managed || entry.enabled !== false, metadata,
      workspaces: allowed ? workspaces : [], workspace_state: { root_mode: "grant_allowlist", root_path: "", suggestions: [] } };
  });
}

function refreshFields(reqObj, applyList = [], wakeList = [], { settingsApplyList = [], doctorRefresh = null, syncRequested = false } = {}) {
  return {
    ...(reqObj
      ? {
          refresh_capabilities: true,
          ...(reqObj.worker_key ? { refresh_worker_key: reqObj.worker_key } : {}),
        }
      : {}),
    ...(applyList.length ? { workspace_apply: applyList } : {}),
    ...(wakeList.length ? { pending_wakes: wakeList } : {}),
    ...(settingsApplyList.length ? { device_settings_apply: settingsApplyList } : {}),
    ...(doctorRefresh ? { doctor_refresh: doctorRefresh } : {}),
    ...(syncRequested ? { sync_requested: true } : {}),
  };
}

function controlSignalFields(signals) {
  return {
    ...(signals?.canceled_task_ids?.length ? { canceled_task_ids: signals.canceled_task_ids } : {}),
    ...(signals?.pending_steers?.length ? { pending_steers: signals.pending_steers } : {}),
  };
}

function hasControlSignalWake(signals) {
  return Boolean(signals?.canceled_task_ids?.length || signals?.pending_steers?.length);
}

// 设备长轮询核心状态机（暂停态挂起、control_only、full 候选采集与等待唤醒）。
// 外层调用方负责身份鉴权、参数解析、AbortSignal 绑定以及将 not_found/aborted 映射为 HTTP 响应或异常。
export async function pollDeviceState({
  store,
  broker,
  deviceId,
  since = 0,
  timeout = 30,
  mode = "full",
  activeTaskIds = [],
  seenSteerIds = [],
  imessageWake = undefined,
  signal = null,
} = {}) {
  const dev = store.getDevice(deviceId);
  if (!dev) return { status: "not_found" };

  store.touchDeviceSeen(deviceId);
  // 必须在写入 imessageWake 前检查内存能力快照是否为空：Hub 重启后内存快照清空，
  // 仅对携带 imessage_wake 探测参数的活跃 DeviceDaemon（且非暂停态）触发一次 sync_requested: true 补同步；
  // 随后立即写入 imessageWake 防止旧版不识别该字段的设备 0ms 空转，且不打断暂停态长轮询挂起。
  const syncRequested =
    Boolean(dev.enabled) &&
    typeof imessageWake === "boolean" &&
    typeof broker?.getDeviceCapabilities === "function" &&
    broker.getDeviceCapabilities(deviceId) === null;
  if (typeof imessageWake === "boolean" && typeof broker?.setDeviceCapabilities === "function") {
    broker.setDeviceCapabilities(deviceId, { imessage_wake_enabled: imessageWake });
  }
  const pollMode = mode === "control_only" ? "control_only" : "full";
  const activeIdsList = normalizePollIdList(activeTaskIds, 64);
  const seenSteerList = normalizePollIdList(seenSteerIds, 128);
  const pendingRefresh = broker.consumeDeviceRefresh(deviceId);
  // 机主在控制台勾选的可信工作区（只含 name）；设备在本机校验并落盘，路径不经过 Hub
  const pendingApply = broker.consumeWorkspaceApply(deviceId);
  // 门铃唤醒控制信号（仅内存 TTL 队列，用于 Mac iMessage 等设备侧提醒）
  const pendingWakes = typeof broker.consumeDeviceWakes === "function" ? broker.consumeDeviceWakes(deviceId) : [];
  // 远程设备设置与按需 doctor 诊断控制信号（仅内存 TTL 队列，设备端做二次白名单校验）
  const pendingSettingsApply = typeof broker.consumeDeviceSettingsApply === "function" ? broker.consumeDeviceSettingsApply(deviceId) : [];
  const pendingDoctor = typeof broker.consumeDeviceDoctor === "function" ? broker.consumeDeviceDoctor(deviceId) : null;
  const extraNow = { settingsApplyList: pendingSettingsApply, doctorRefresh: pendingDoctor, syncRequested };
  const hasExtraNow = pendingSettingsApply.length > 0 || Boolean(pendingDoctor) || syncRequested;

  if (!dev.enabled) {
    const pausedAgents = store.listAgents({ device_id: deviceId });
    const pausedAllIds = pausedAgents.map((a) => a.id);
    const signalsNow = collectDeviceControlSignals({
      store,
      deviceId,
      agentIds: pausedAllIds,
      activeTaskIds: activeIdsList,
      seenSteerIds: seenSteerList,
    });
    const hasSignalsNow = hasControlSignalWake(signalsNow);
    if (timeout <= 0 || pendingRefresh || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow) {
      return {
        status: "ok",
        payload: {
          ok: true,
          seq: broker.currentSeq(),
          woke: Boolean(pendingRefresh) || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow,
          ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
          paused: true,
          pending_count: 0,
          tasks: [],
          ...refreshFields(pendingRefresh, pendingApply, pendingWakes, extraNow),
          ...controlSignalFields(signalsNow),
        },
      };
    }

    // 暂停状态下仍保持长轮询挂起（最长 15s），避免守护进程收到 200 后毫秒级空转打满 CPU/连接数
    const pausedWait = await broker.waitForChange({
      scope: pollMode === "control_only" ? "device_control" : "device",
      sinceSeq: pollMode === "control_only" ? (since > 0 ? since : broker.currentSeq()) : broker.currentSeq(),
      timeoutSec: Math.min(timeout, 15),
      deviceId: dev.id,
      agentIds: pausedAllIds,
      signal,
    });
    if (pausedWait.deleted) return { status: "not_found" };
    if (pausedWait.aborted || signal?.aborted) return { status: "aborted" };

    const freshDev = store.getDevice(deviceId);
    if (!freshDev) return { status: "not_found" };
    store.touchDeviceSeen(deviceId);
    const refreshAfterPause = broker.consumeDeviceRefresh(deviceId);
    const applyAfterPause = broker.consumeWorkspaceApply(deviceId);
    const wakesAfterPause = typeof broker.consumeDeviceWakes === "function" ? broker.consumeDeviceWakes(deviceId) : [];
    const settingsAfterPause = typeof broker.consumeDeviceSettingsApply === "function" ? broker.consumeDeviceSettingsApply(deviceId) : [];
    const doctorAfterPause = typeof broker.consumeDeviceDoctor === "function" ? broker.consumeDeviceDoctor(deviceId) : null;
    const extraAfterPause = { settingsApplyList: settingsAfterPause, doctorRefresh: doctorAfterPause };
    const hasExtraAfterPause = settingsAfterPause.length > 0 || Boolean(doctorAfterPause);
    const pausedAgentsAfter = store.listAgents({ device_id: deviceId });
    const signalsAfterPause = collectDeviceControlSignals({
      store,
      deviceId,
      agentIds: pausedAgentsAfter.map((a) => a.id),
      activeTaskIds: activeIdsList,
      seenSteerIds: seenSteerList,
    });
    if (!freshDev || !freshDev.enabled || pollMode === "control_only") {
      return {
        status: "ok",
        payload: {
          ok: true,
          seq: pausedWait.seq || broker.currentSeq(),
          woke: Boolean(refreshAfterPause) || applyAfterPause.length > 0 || wakesAfterPause.length > 0 || hasExtraAfterPause || hasControlSignalWake(signalsAfterPause),
          ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
          paused: !freshDev || !freshDev.enabled,
          pending_count: 0,
          tasks: [],
          ...refreshFields(refreshAfterPause, applyAfterPause, wakesAfterPause, extraAfterPause),
          ...controlSignalFields(signalsAfterPause),
        },
      };
    }
    const resumedEnabledIds = pausedAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
    const resumedTasks = resumedEnabledIds.length
      ? store.listTasks({ to_agent_ids: resumedEnabledIds, state: "submitted", order: "asc", limit: 50 })
      : [];
    return {
      status: "ok",
      payload: {
        ok: true,
        seq: pausedWait.seq || broker.currentSeq(),
        woke: resumedTasks.length > 0 || Boolean(refreshAfterPause) || applyAfterPause.length > 0 || wakesAfterPause.length > 0 || hasExtraAfterPause || hasControlSignalWake(signalsAfterPause),
        paused: false,
        pending_count: resumedTasks.length,
        tasks: resumedTasks,
        ...refreshFields(refreshAfterPause, applyAfterPause, wakesAfterPause, extraAfterPause),
        ...controlSignalFields(signalsAfterPause),
      },
    };
  }

  const devAgents = store.listAgents({ device_id: deviceId });
  const allIds = devAgents.map((a) => a.id);
  const signalsNow = collectDeviceControlSignals({
    store,
    deviceId,
    agentIds: allIds,
    activeTaskIds: activeIdsList,
    seenSteerIds: seenSteerList,
  });
  const hasSignalsNow = hasControlSignalWake(signalsNow);

  if (pollMode === "control_only") {
    if (pendingRefresh || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow || timeout <= 0) {
      return {
        status: "ok",
        payload: {
          ok: true,
          seq: broker.currentSeq(),
          woke: Boolean(pendingRefresh) || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow,
          mode: "control_only",
          pending_count: 0,
          tasks: [],
          ...refreshFields(pendingRefresh, pendingApply, pendingWakes, extraNow),
          ...controlSignalFields(signalsNow),
        },
      };
    }
    const controlWait = await broker.waitForChange({
      scope: "device_control",
      sinceSeq: since > 0 ? since : broker.currentSeq(),
      timeoutSec: timeout,
      deviceId,
      agentIds: allIds,
      signal,
    });
    if (controlWait.deleted) return { status: "not_found" };
    if (controlWait.aborted || signal?.aborted) return { status: "aborted" };
    if (!store.getDevice(deviceId)) return { status: "not_found" };

    store.touchDeviceSeen(deviceId);
    const refreshAfter = broker.consumeDeviceRefresh(deviceId);
    const applyAfter = broker.consumeWorkspaceApply(deviceId);
    const wakesAfter = typeof broker.consumeDeviceWakes === "function" ? broker.consumeDeviceWakes(deviceId) : [];
    const settingsAfter = typeof broker.consumeDeviceSettingsApply === "function" ? broker.consumeDeviceSettingsApply(deviceId) : [];
    const doctorAfter = typeof broker.consumeDeviceDoctor === "function" ? broker.consumeDeviceDoctor(deviceId) : null;
    const extraAfter = { settingsApplyList: settingsAfter, doctorRefresh: doctorAfter };
    const hasExtraAfter = settingsAfter.length > 0 || Boolean(doctorAfter);
    const devAgentsAfter = store.listAgents({ device_id: deviceId });
    const signalsAfter = collectDeviceControlSignals({
      store,
      deviceId,
      agentIds: devAgentsAfter.map((a) => a.id),
      activeTaskIds: activeIdsList,
      seenSteerIds: seenSteerList,
    });
    return {
      status: "ok",
      payload: {
        ok: true,
        ...controlWait,
        woke: Boolean(controlWait.woke) || Boolean(refreshAfter) || applyAfter.length > 0 || wakesAfter.length > 0 || hasExtraAfter || hasControlSignalWake(signalsAfter),
        mode: "control_only",
        pending_count: 0,
        tasks: [],
        ...refreshFields(refreshAfter, applyAfter, wakesAfter, extraAfter),
        ...controlSignalFields(signalsAfter),
      },
    };
  }

  const enabledIds = devAgents.filter((a) => a.enabled).map((a) => a.id);
  const pendingNow = enabledIds.length
    ? store.listTasks({ to_agent_ids: enabledIds, state: "submitted", order: "asc", limit: 50 })
    : [];
  if (pendingNow.length > 0 || pendingRefresh || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow || timeout <= 0) {
    return {
      status: "ok",
      payload: {
        ok: true,
        seq: broker.currentSeq(),
        woke: pendingNow.length > 0 || Boolean(pendingRefresh) || pendingApply.length > 0 || pendingWakes.length > 0 || hasExtraNow || hasSignalsNow,
        pending_count: pendingNow.length,
        tasks: pendingNow,
        ...refreshFields(pendingRefresh, pendingApply, pendingWakes, extraNow),
        ...controlSignalFields(signalsNow),
      },
    };
  }

  const waitRes = await broker.waitForChange({
    scope: "device",
    sinceSeq: Number(since || 0),
    timeoutSec: timeout,
    deviceId,
    agentIds: allIds,
    signal,
  });
  if (waitRes.deleted) return { status: "not_found" };
  if (waitRes.aborted || signal?.aborted) return { status: "aborted" };
  if (!store.getDevice(deviceId)) return { status: "not_found" };

  store.touchDeviceSeen(deviceId);
  const refreshAfter = broker.consumeDeviceRefresh(deviceId);
  const applyAfter = broker.consumeWorkspaceApply(deviceId);
  const wakesAfter = typeof broker.consumeDeviceWakes === "function" ? broker.consumeDeviceWakes(deviceId) : [];
  const settingsAfter = typeof broker.consumeDeviceSettingsApply === "function" ? broker.consumeDeviceSettingsApply(deviceId) : [];
  const doctorAfter = typeof broker.consumeDeviceDoctor === "function" ? broker.consumeDeviceDoctor(deviceId) : null;
  const extraAfter = { settingsApplyList: settingsAfter, doctorRefresh: doctorAfter };
  const hasExtraAfter = settingsAfter.length > 0 || Boolean(doctorAfter);
  const devAgentsAfter = store.listAgents({ device_id: deviceId });
  const enabledAfter = devAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
  const tasksAfter = enabledAfter.length
    ? store.listTasks({ to_agent_ids: enabledAfter, state: "submitted", order: "asc", limit: 50 })
    : [];
  const signalsAfter = collectDeviceControlSignals({
    store,
    deviceId,
    agentIds: devAgentsAfter.map((a) => a.id),
    activeTaskIds: activeIdsList,
    seenSteerIds: seenSteerList,
  });
  return {
    status: "ok",
    payload: {
      ok: true,
      ...waitRes,
      woke: Boolean(waitRes.woke) || tasksAfter.length > 0 || Boolean(refreshAfter) || applyAfter.length > 0 || wakesAfter.length > 0 || hasExtraAfter || hasControlSignalWake(signalsAfter),
      pending_count: tasksAfter.length,
      tasks: tasksAfter,
      ...refreshFields(refreshAfter, applyAfter, wakesAfter, extraAfter),
      ...controlSignalFields(signalsAfter),
    },
  };
}
