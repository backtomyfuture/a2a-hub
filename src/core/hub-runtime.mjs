// Hub 单进程运行时编排（v2.0）。
// 在单进程内串联 HubStore + FileStore + LongPollBroker + TaskService + HTTP 网关 + 本机 DeviceDaemon。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalLinkService, resolveApprovalSettings } from "./approval-links.mjs";
import { loadOrCreateServerSecret } from "./server-secret.mjs";
import { LongPollBroker } from "./broker.mjs";
import { ControllerPresence } from "./controller-presence.mjs";
import { OAuthService } from "./oauth.mjs";
import {
  DAEMON_VERSION,
  inferCloudPublicUrl,
  loadAppEnv,
  loadConfigJson,
  loadOwnerToken,
  resolveListenAddr,
  resolveNoDeviceSetting,
  sanitizeSlug,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
import { FeishuApprovalChannel } from "./feishu-approval.mjs";
import { HubHealthMonitor } from "./hub-health.mjs";
import { ExternalNotifier } from "./notifier.mjs";
import { ensureBuiltinPlaybooks } from "./playbooks.mjs";
import { pruneLocalArtifacts } from "./retention.mjs";
import { ScheduleService } from "./schedules.mjs";
import { TaskService } from "./task-service.mjs";
import { WebhookDispatcher } from "./webhooks.mjs";
import { WorkflowService } from "./workflow-service.mjs";
import { DeviceDaemon } from "../client/device-daemon.mjs";
import { GatewayClient } from "../client/gateway-client.mjs";
import { startHubHttpServer } from "../server/http-server.mjs";
import { HubStore } from "../store/db.mjs";
import { FileRetentionService, FileStore } from "../store/files.mjs";

export async function startHubRuntime({
  configDir,
  listen = "",
  env = process.env,
  withDeviceDaemon,
  logger = console,
} = {}) {
  fs.mkdirSync(configDir, { recursive: true });
  const cfg = loadConfigJson(configDir);
  const appEnv = { ...loadAppEnv(configDir), ...env };
  const enableDeviceDaemon = withDeviceDaemon !== undefined
    ? Boolean(withDeviceDaemon)
    : !resolveNoDeviceSetting({ env: appEnv, cfg });
  const addr = resolveListenAddr(listen || cfg.listen, appEnv);
  const serverSecret = loadOrCreateServerSecret(configDir);

  // 始终确保存在非空机主口令（未提供 AH_API_TOKEN 且 app.env/配置为空时自动生成并落盘）。
  let initialOwnerToken = loadOwnerToken(configDir, appEnv);
  if (!initialOwnerToken) {
    initialOwnerToken = `ah_owner_${crypto.randomBytes(18).toString("base64url")}`;
    writeLockedAppEnvVars(configDir, { AH_API_TOKEN: initialOwnerToken });
  }

  const dbPath = path.join(configDir, "hub.db");
  const store = new HubStore(dbPath);
  const fileStore = new FileStore(store, configDir);
  const fileRetention = new FileRetentionService(fileStore);
  const broker = new LongPollBroker(store);
  const controllerPresence = new ControllerPresence();
  const oauthService = new OAuthService({
    store,
    controllerPresence,
    serverSecret,
  });
  ensureBuiltinPlaybooks(store);

  let localUrl = addr.url;
  const resolvePublicUrl = () => {
    const latestCfg = loadConfigJson(configDir);
    const latestEnv = loadAppEnv(configDir);
    return (
      String(latestEnv.AH_PUBLIC_URL || "").replace(/\/+$/, "") ||
      String(latestCfg.publicUrl || "").replace(/\/+$/, "") ||
      inferCloudPublicUrl(latestEnv) ||
      localUrl
    );
  };

  const taskService = new TaskService(store);
  taskService.setCoordinatorDeps({ fileStore, broker });
  const workflowService = new WorkflowService(store, taskService, { fileStore });
  taskService.setWorkflowHook((ev, payload) => workflowService.handleTaskHook(ev, payload));
  try {
    workflowService.reconcileRunningRuns();
  } catch (err) {
    logger?.error?.(`[a2a-hub] workflow startup reconcile failed: ${err?.message || err}`);
  }
  const webhooks = new WebhookDispatcher(store, { hubUrlResolver: resolvePublicUrl });
  // 审批相关开关在控制台可改（写 app.env），每次使用时重读，无需重启
  const resolveEnv = () => ({ ...loadAppEnv(configDir), ...env });
  const approvalLinks = new ApprovalLinkService({
    store,
    serverSecret,
    hubUrlResolver: resolvePublicUrl,
    envResolver: resolveEnv,
  });
  const notifier = new ExternalNotifier(appEnv, {
    hubUrlResolver: resolvePublicUrl,
    approvalLinkResolver: (event) => (approvalLinks.isEnabled() ? approvalLinks.issueForTask(event.taskId)?.url || "" : ""),
    logger,
  });
  const feishuApproval = new FeishuApprovalChannel({
    store,
    taskService,
    envResolver: resolveEnv,
    hubUrlResolver: resolvePublicUrl,
    logger,
  });
  const schedules = new ScheduleService(store, taskService, { workflowService, envResolver: resolveEnv, logger });
  const healthMonitor = new HubHealthMonitor({ store, broker, envResolver: resolveEnv });

  store.setChangeHook((event) => {
    broker.publish(event);
    webhooks.handleEvent(event);
    notifier.handleEvent(event);
    feishuApproval.handleEvent(event);
  });

  const deviceId = sanitizeSlug(cfg.deviceId || os.hostname(), "hub-local");
  if (enableDeviceDaemon) {
    store.upsertDevice({
      id: deviceId,
      name: cfg.deviceName || os.hostname(),
      platform: os.platform(),
      os_info: `${os.type()} ${os.release()} (${os.arch()})`,
      transport: "longpoll",
      max_concurrent: Number(cfg.maxConcurrent || 4) || 4,
      summary: "Hub 本机运行设备",
      issueToken: false,
    });
  } else {
    // 禁用本机 DeviceDaemon 时，顺带清理旧版云端部署遗留的零 Worker 空壳本机设备
    const ghostRow = store.db.prepare("SELECT id, token_hash, summary FROM devices WHERE id = ?").get(deviceId);
    if (ghostRow && !ghostRow.token_hash && ghostRow.summary === "Hub 本机运行设备") {
      const agentCnt = store.db.prepare("SELECT COUNT(*) AS cnt FROM agents WHERE device_id = ?").get(deviceId);
      if (Number(agentCnt?.cnt || 0) === 0) {
        store.deleteDevice(deviceId);
      }
    }
  }

  const getToken = () => loadOwnerToken(configDir, appEnv) || initialOwnerToken;
  const { server, issueLoopbackLoginCode } = startHubHttpServer({
    configDir,
    hubDeviceId: enableDeviceDaemon ? deviceId : "",
    store,
    taskService,
    workflowService,
    broker,
    controllerPresence,
    oauthService,
    fileStore,
    webhooks,
    notifier,
    schedules,
    healthMonitor,
    approvalLinks,
    feishuApproval,
    serverSecret,
    ownerToken: getToken,
    listen: addr.listen,
    hubUrlResolver: resolvePublicUrl,
    env: appEnv,
  });

  await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(addr.port, addr.host);
  });

  const bound = server.address();
  const actualPort = typeof bound === "object" && bound ? bound.port : addr.port;
  const connectHost = addr.host === "0.0.0.0" || addr.host === "::" ? "127.0.0.1" : addr.host;
  localUrl = `http://${connectHost}:${actualPort}`;
  const publicUrl = resolvePublicUrl();

  const runtimePath = path.join(configDir, "hub_runtime.json");
  writeJsonAtomic(runtimePath, {
    pid: process.pid,
    version: DAEMON_VERSION,
    listen: `${addr.host}:${actualPort}`,
    url: localUrl,
    public_url: publicUrl,
    started_at: Date.now(),
  }, 0o600);

  fileRetention.start();
  feishuApproval.start();
  const scheduleTimer = setInterval(() => {
    try {
      schedules.tick();
    } catch (err) {
      logger?.error?.(`[a2a-hub] schedule tick failed: ${err?.message || err}`);
    }
    void schedules.tickAsync().catch((err) => {
      logger?.error?.(`[a2a-hub] schedule async check failed: ${err?.message || err}`);
    });
  }, 15_000);
  if (typeof scheduleTimer.unref === "function") scheduleTimer.unref();

  const staleTimer = setInterval(() => {
    try {
      taskService.reclaimStale();
    } catch (err) {
      logger?.error?.(`[a2a-hub] reclaimStale failed: ${err?.message || err}`);
    }
    try {
      taskService.expireApprovals(resolveApprovalSettings(resolveEnv()).timeoutMin);
    } catch (err) {
      logger?.error?.(`[a2a-hub] expireApprovals failed: ${err?.message || err}`);
    }
    try {
      workflowService.reconcileRunningRuns();
    } catch (err) {
      logger?.error?.(`[a2a-hub] workflow reconcile failed: ${err?.message || err}`);
    }
    try {
      healthMonitor.tick();
    } catch (err) {
      logger?.error?.(`[a2a-hub] health monitor tick failed: ${err?.message || err}`);
    }
  }, 60_000);
  if (typeof staleTimer.unref === "function") staleTimer.unref();

  let deviceDaemon = null;
  let deviceLoopPromise = null;

  const pruneLocalArtifactsWithStore = ({ nowMs = Date.now() } = {}) => {
    // 扩大保护集覆盖全部非终态任务（含 submitted / working / input-required / auth-required）及其线程会话，
    // 避免长审批或追问挂起超过 7 天后 runs/<task_id>/ 或 sessions/*.json 被误删。
    const nonTerminalTasks = store.listNonTerminalTaskRefs();
    const activeIds = new Set();
    const activeContextIds = new Set();
    for (const t of nonTerminalTasks) {
      if (t?.id) activeIds.add(t.id);
      if (t?.context_id) activeContextIds.add(t.context_id);
    }
    if (deviceDaemon) {
      for (const id of deviceDaemon.getActiveTaskIds()) activeIds.add(id);
    }
    return pruneLocalArtifacts(configDir, {
      activeTaskIds: activeIds,
      activeContextIds,
      nowMs,
    });
  };

  const maintenanceTimer = setInterval(() => {
    try {
      store.pruneIdempotency();
      store.pruneUnusedOAuthClients();
      store.checkpointWal("TRUNCATE");
    } catch {}
    try {
      pruneLocalArtifactsWithStore();
    } catch {}
  }, 3600 * 1000);
  if (typeof maintenanceTimer.unref === "function") maintenanceTimer.unref();

  if (enableDeviceDaemon) {
    const localClient = new GatewayClient(localUrl, { token: getToken() });
    deviceDaemon = new DeviceDaemon({
      configDir,
      deviceId,
      hubUrl: localUrl,
      token: getToken(),
      client: localClient,
      maxConcurrent: Number(cfg.maxConcurrent || 4) || 4,
      // 由 HubRuntime 统一持有本机 configDir 的清理定时器并注入完整活跃任务/线程保护集，避免与内嵌 DeviceDaemon 重复清理。
      manageLocalRetention: false,
      // 本机 Hub 设备默认允许控制台勾选可信工作区（可用 AH_REMOTE_WORKSPACE_EDIT=0 关闭）；远端设备默认关闭。
      allowRemoteWorkspaceEdit: true,
      env: appEnv,
      logger,
    });
    deviceLoopPromise = deviceDaemon.start().catch((err) => {
      logger.error?.(`[hub-runtime] 本机 DeviceDaemon 退出:`, err?.message || err);
    });
  }

  const stop = async () => {
    clearInterval(scheduleTimer);
    clearInterval(staleTimer);
    clearInterval(maintenanceTimer);
    schedules.abortInFlightChecks();
    fileRetention.stop();
    await feishuApproval.stop();
    if (deviceDaemon) {
      await deviceDaemon.stop();
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
    // 等待已中止的长轮询请求完成回调清理，再关闭 SQLite 句柄避免竞态报错
    await new Promise((resolve) => setImmediate(resolve));
    try { fs.unlinkSync(runtimePath); } catch {}
    store.close();
  };

  return {
    configDir,
    url: localUrl,
    publicUrl,
    port: actualPort,
    ownerToken: getToken(),
    serverSecret,
    store,
    taskService,
    workflowService,
    broker,
    controllerPresence,
    oauthService,
    fileStore,
    webhooks,
    notifier,
    schedules,
    healthMonitor,
    approvalLinks,
    feishuApproval,
    server,
    issueLoopbackLoginCode,
    deviceDaemon,
    deviceLoopPromise,
    pruneLocalArtifactsNow: pruneLocalArtifactsWithStore,
    stop,
  };
}
