// Hub 单进程运行时编排（v2.0）。
// 在单进程内串联 HubStore + FileStore + LongPollBroker + TaskService + HTTP 网关 + 本机 DeviceDaemon。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalLinkService, resolveApprovalSettings } from "./approval-links.mjs";
import { actorCanAccessFile, actorCanOperateTaskAsWorker, actorCanReadTask, actorCanSeeTask } from "./access.mjs";
import { loadOrCreateServerSecret } from "./server-secret.mjs";
import { LongPollBroker } from "./broker.mjs";
import { ControllerPresence } from "./controller-presence.mjs";
import { pollDeviceState, resolveDeviceSyncWorkers } from "./device-sync.mjs";
import { OAuthService } from "./oauth.mjs";
import {
  DAEMON_VERSION,
  inferCloudPublicUrl,
  invalidateConfigCache,
  loadAppEnvCached,
  loadConfigJsonCached,
  resolveClientTokenCached,
  resolveListenAddr,
  resolveNoDeviceSetting,
  sanitizeSlug,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
import {
  createDisabledHostedOutboundFetch,
  createDisabledHostedOutboundSender,
  createRuntimeLifecycle,
  filterHostedEnv,
  normalizeHostedPublicUrl,
  readHostedTenantEnv,
  validateHostedPolicy,
} from "./hosted-policy.mjs";
import { EgressConcurrencyLimiter } from "./safe-https.mjs";
import { resolveEffectiveCliEnv } from "./node-config.mjs";
import { FeishuApprovalChannel } from "./feishu-approval.mjs";
import { HubHealthMonitor } from "./hub-health.mjs";
import { ExternalNotifier } from "./notifier.mjs";
import { pruneLocalArtifacts } from "./retention.mjs";
import { RunRuntime } from "./run-runtime.mjs";
import { ScheduleService } from "./schedules.mjs";
import { TaskService } from "./task-service.mjs";
import { CapabilityTelemetry } from "./telemetry.mjs";
import { WakeChannelScheduler } from "./wake-channels.mjs";
import { McpEventService } from "./mcp-events.mjs";
import { WebhookDispatcher } from "./webhooks.mjs";
import { WorkflowService } from "./workflow-service.mjs";
import { DeviceDaemon } from "../client/device-daemon.mjs";
import { GatewayClient } from "../client/gateway-client.mjs";
import { createHubRequestHandler, startHubHttpServer } from "../server/http-server.mjs";
import { HubStore } from "../store/db.mjs";
import { FileRetentionService, FileStore } from "../store/files.mjs";

function makeHttpLikeError(status, message, code = "error") {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  return err;
}

function makeAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function wrapServiceCall(fn) {
  try {
    return fn();
  } catch (err) {
    if (err && err.statusCode && !err.status) err.status = err.statusCode;
    throw err;
  }
}

function clampMaxConcurrent(raw, fallback = 4) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(32, Math.max(1, n));
}

// Hub 同进程零拷贝设备传输通道：跳过本机回环 HTTP、Bearer 鉴权、JSON 往返与 50 MiB 文件 HTTP 中转。
export function createInProcessDeviceClient({
  store,
  taskService,
  broker,
  wakeChannels = null,
  fileStore,
  configDir,
  deviceId,
  hubDeviceId = "",
  hubUrlResolver = null,
  env = process.env,
} = {}) {
  const deviceActor = { kind: "device", id: deviceId, authenticated: true };

  const assertTaskOperable = (taskId) => {
    const existing = store.getTask(taskId);
    if (!existing) throw makeHttpLikeError(404, "任务不存在", "not_found");
    if (!actorCanOperateTaskAsWorker(deviceActor, existing, store)) {
      throw makeHttpLikeError(403, "无权以执行方操作此任务", "forbidden");
    }
    return existing;
  };

  return {
    async syncDevice(targetDeviceId, workers, deviceMeta = {}, opts = {}) {
      if (opts?.signal?.aborted) throw makeAbortError();
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权同步其他设备", "forbidden");
      }
      const isLocalHubDevice = Boolean(hubDeviceId && devId === hubDeviceId);
      const resolvedWorkers = resolveDeviceSyncWorkers({
        isLocalHubDevice,
        incomingWorkers: workers,
        configDir,
        env: resolveEffectiveCliEnv(configDir, env),
      });
      const synced = store.syncDeviceWorkers(devId, resolvedWorkers, {
        platform: deviceMeta.platform,
        os_info: deviceMeta.os_info,
        transport: deviceMeta.transport || "longpoll",
        max_concurrent: clampMaxConcurrent(deviceMeta.max_concurrent, undefined),
      });
      if (!synced) throw makeHttpLikeError(404, "设备不存在", "not_found");
      if (deviceMeta?.capabilities && typeof broker.setDeviceCapabilities === "function") {
        broker.setDeviceCapabilities(devId, deviceMeta.capabilities);
      }
      return { ok: true, ...synced, hub_capabilities: { catalog_mode: true, replay_guard: true } };
    },

    async reportWakeResult(targetDeviceId, result = {}) {
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权上报其他设备唤醒结果", "forbidden");
      }
      if (wakeChannels && typeof wakeChannels.recordDeviceWakeResult === "function") {
        return { ok: true, ...wakeChannels.recordDeviceWakeResult(devId, result) };
      }
      return { ok: true, recorded: false };
    },

    async reportSettingsResult(targetDeviceId, result = {}) {
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权上报其他设备设置结果", "forbidden");
      }
      const saved = typeof broker.setDeviceSettingsResult === "function"
        ? broker.setDeviceSettingsResult(devId, result)
        : null;
      if (saved && typeof broker.consumeConfirmedWorkerEnabled === "function") {
        const confirmed = broker.consumeConfirmedWorkerEnabled(devId, saved.request_id, { ok: saved.ok });
        if (confirmed) {
          const agentId = `${devId}--${confirmed.worker_key}`;
          if (store.getAgent(agentId)) {
            store.updateAgent(agentId, { enabled: confirmed.enabled });
          }
        }
      }
      broker.publish({ type: "device.settings_applied", seq: store.nextSeq(), deviceId: devId });
      return { ok: true, result: saved };
    },

    async reportDoctorReport(targetDeviceId, report = {}) {
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权上报其他设备诊断报告", "forbidden");
      }
      const saved = typeof broker.setDeviceDoctorReport === "function"
        ? broker.setDeviceDoctorReport(devId, report)
        : null;
      broker.publish({ type: "device.doctor_reported", seq: store.nextSeq(), deviceId: devId });
      return { ok: true, report: saved };
    },

    async pollDevice(targetDeviceId, {
      since = 0,
      timeout = 35,
      mode = "full",
      activeTaskIds = [],
      active_task_ids = [],
      seenSteerIds = [],
      seen_steer_ids = [],
      imessageWake = undefined,
      imessage_wake = undefined,
      signal = null,
    } = {}) {
      if (signal?.aborted) throw makeAbortError();
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权轮询其他设备", "forbidden");
      }
      const resolvedImessageWake = imessageWake !== undefined ? imessageWake : imessage_wake;
      const res = await pollDeviceState({
        store,
        broker,
        deviceId: devId,
        since,
        timeout,
        mode,
        activeTaskIds: Array.isArray(activeTaskIds) && activeTaskIds.length ? activeTaskIds : active_task_ids,
        seenSteerIds: Array.isArray(seenSteerIds) && seenSteerIds.length ? seenSteerIds : seen_steer_ids,
        imessageWake: typeof resolvedImessageWake === "boolean" ? resolvedImessageWake : undefined,
        signal,
      });
      if (res.status === "not_found") throw makeHttpLikeError(404, "设备不存在", "not_found");
      if (res.status === "aborted") throw makeAbortError();
      return res.payload;
    },

    async claimTask(taskId, { leaseSec } = {}) {
      const existing = assertTaskOperable(taskId);
      const devIds = store.listAgents({ device_id: deviceId }).map((a) => a.id);
      const task = wrapServiceCall(() =>
        taskService.claimTaskById(taskId, {
          claimant: existing.to_agent_id,
          allowedAgentIds: devIds,
          leaseSec,
        })
      );
      return { ok: true, task };
    },

    async claimNext({ agentIds = null, leaseSec } = {}) {
      const devIds = store.listAgents({ device_id: deviceId }).filter((a) => a.enabled).map((a) => a.id);
      const targetIds = Array.isArray(agentIds) && agentIds.length
        ? agentIds.filter((id) => devIds.includes(id))
        : devIds;
      const task = wrapServiceCall(() =>
        taskService.claimNext({ agentIds: targetIds, claimant: "", leaseSec })
      );
      return { ok: true, task };
    },

    async heartbeat(
      taskId,
      {
        progress = {},
        leaseSec,
        claimToken,
        claim_token,
        ackSteerIds,
        ack_steer_ids,
        steerResults,
        steer_results,
        replayGuardArm,
        replay_guard_arm,
      } = {}
    ) {
      const existing = assertTaskOperable(taskId);
      const effReplayGuardArm = replay_guard_arm !== undefined ? replay_guard_arm : replayGuardArm;
      const task = wrapServiceCall(() =>
        taskService.heartbeat(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          progress,
          leaseSec,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
          ackSteerIds: ackSteerIds ?? ack_steer_ids ?? [],
          steerResults: steerResults ?? steer_results ?? [],
          replayGuardArm: effReplayGuardArm,
        })
      );
      const slimTask = {
        id: task.id,
        state: task.state,
        lease_until: task.lease_until,
        updated_at: task.updated_at,
        progress: task.progress,
      };
      return {
        ok: true,
        task: slimTask,
        pending_steers: task.pending_steers || [],
        ...(task.replay_guard ? { replay_guard: task.replay_guard } : {}),
      };
    },

    async reportActivity(taskId, payload = {}) {
      const existing = assertTaskOperable(taskId);
      const res = wrapServiceCall(() =>
        taskService.reportActivity(taskId, {
          actorId: existing.to_agent_id,
          claimToken: payload.claimToken ?? payload.claim_token ?? null,
          kind: payload.kind || "progress",
          body: payload.body !== undefined ? payload.body : payload.text,
          evidence: payload.evidence || [],
          dedupeKey: payload.dedupe_key ?? payload.dedupeKey ?? "",
          ackInstructionIds: payload.ackInstructionIds ?? payload.ack_instruction_ids ?? [],
          actor: deviceActor,
          requireClaimToken: true,
        })
      );
      return { ok: true, ...res };
    },

    async complete(taskId, payload = {}) {
      const existing = assertTaskOperable(taskId);
      let transcriptGrant = null;
      const task = wrapServiceCall(() =>
        taskService.complete(taskId, {
          actorId: existing.to_agent_id,
          claimToken: payload.claimToken ?? payload.claim_token ?? null,
          summary: payload.summary || "",
          text: payload.text || payload.output || "",
          artifacts: payload.artifacts || [],
          deliverables: payload.deliverables || [],
          data: payload.data !== undefined ? payload.data : {},
          meta: payload.meta ?? null,
          transfer: payload.transfer ?? null,
          usage: payload.usage || null,
          attachments: payload.attachments || [],
          flowAction: payload.flow_action !== undefined ? payload.flow_action : payload.flowAction,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
          onTranscriptGrant: (g) => { transcriptGrant = g; },
        })
      );
      return { ok: true, task, ...(transcriptGrant ? { transcript_grant: transcriptGrant } : {}) };
    },

    async fail(taskId, { error = "execution_failed", retryable = false, data = {}, claimToken, claim_token } = {}) {
      const existing = assertTaskOperable(taskId);
      let transcriptGrant = null;
      const task = wrapServiceCall(() =>
        taskService.fail(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          error,
          retryable: Boolean(retryable),
          data,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
          onTranscriptGrant: (g) => { transcriptGrant = g; },
        })
      );
      return { ok: true, task, ...(transcriptGrant ? { transcript_grant: transcriptGrant } : {}) };
    },

    async submitTranscriptExcerpts(
      taskId,
      { grantToken, grant_token, claimToken, claim_token, phase = "", items = [], partial = false } = {}
    ) {
      const res = wrapServiceCall(() =>
        taskService.submitTranscriptExcerpts(taskId, {
          deviceId,
          grantToken: grantToken ?? grant_token ?? "",
          claimToken: claimToken ?? claim_token ?? "",
          phase: String(phase || "").trim(),
          items,
          partial: Boolean(partial),
          actor: deviceActor,
        })
      );
      return { ok: true, ...res };
    },

    async ask(taskId, { prompt, choices = [], data = {}, claimToken, claim_token } = {}) {
      const existing = assertTaskOperable(taskId);
      const task = wrapServiceCall(() =>
        taskService.ask(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          prompt: prompt || "",
          choices,
          data,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
        })
      );
      return { ok: true, task };
    },

    async requestAuth(taskId, { reason, commandPreview = "", actionSummary = "", riskLevel = "high", data = {}, claimToken, claim_token } = {}) {
      const existing = assertTaskOperable(taskId);
      const task = wrapServiceCall(() =>
        taskService.requestAuth(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          reason: reason || "",
          commandPreview,
          actionSummary,
          riskLevel,
          data,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
        })
      );
      return { ok: true, task };
    },

    async listTasks(params = {}) {
      const devAgents = store.listAgents({ device_id: deviceId }).map((a) => a.id);
      if (devAgents.length === 0) return { ok: true, tasks: [] };
      const rawStates = params.states;
      const states = Array.isArray(rawStates)
        ? rawStates.map((s) => String(s || "").trim()).filter(Boolean)
        : rawStates
          ? [...new Set(String(rawStates).split(",").map((s) => s.trim()).filter(Boolean))]
          : undefined;
      const filter = {
        state: params.state || undefined,
        ...(states?.length ? { states } : {}),
        to_agent_id: params.agent || params.to || undefined,
        context_id: params.context_id || undefined,
        summaryOnly: params.summary === "1" || params.summary === true,
        limit: Number(params.limit || 150),
        visible_to_any: devAgents,
      };
      return { ok: true, tasks: store.listTasks(filter) };
    },

    async getTask(taskId) {
      const existing = store.getTask(taskId);
      if (!existing) throw makeHttpLikeError(404, "任务不存在", "not_found");
      if (!actorCanReadTask(deviceActor, existing, store)) {
        throw makeHttpLikeError(403, "无权查看该任务", "forbidden");
      }
      const detail = typeof taskService?.getTaskDetail === "function"
        ? taskService.getTaskDetail(taskId, { includeContextHistory: true })
        : null;
      return { ok: true, task: detail || existing };
    },

    async downloadFile(fileId, { signal = null } = {}) {
      if (signal?.aborted) throw makeAbortError();
      if (!fileStore) throw makeHttpLikeError(500, "FileStore 未就绪", "no_file_store");
      const meta = store.getFileMeta(fileId);
      if (!meta) throw makeHttpLikeError(404, "文件不存在或已过期", "not_found");
      if (!actorCanAccessFile(deviceActor, meta, store)) {
        throw makeHttpLikeError(403, "无权下载该文件", "forbidden");
      }
      if (typeof fileStore.getBlobPath === "function") {
        const bp = fileStore.getBlobPath(fileId);
        const filePath = typeof bp === "string" ? bp : bp?.filePath;
        if (!filePath) throw makeHttpLikeError(404, "文件不存在或已过期", "not_found");
        return await fs.promises.readFile(filePath);
      }
      const read = fileStore.readBuffer(fileId);
      if (!read) throw makeHttpLikeError(404, "文件不存在或已过期", "not_found");
      return read.buffer;
    },

    async downloadFileToPath(fileId, destPath, { signal = null } = {}) {
      if (signal?.aborted) throw makeAbortError();
      if (!fileStore) throw makeHttpLikeError(500, "FileStore 未就绪", "no_file_store");
      if (!destPath || typeof destPath !== "string") {
        throw makeHttpLikeError(400, "缺少目标文件路径", "invalid_dest_path");
      }
      const meta = store.getFileMeta(fileId);
      if (!meta) throw makeHttpLikeError(404, "文件不存在或已过期", "not_found");
      if (!actorCanAccessFile(deviceActor, meta, store)) {
        throw makeHttpLikeError(403, "无权下载该文件", "forbidden");
      }
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
      const bp = typeof fileStore.getBlobPath === "function" ? fileStore.getBlobPath(fileId) : null;
      const srcPath = typeof bp === "string" ? bp : bp?.filePath;
      if (srcPath) {
        try {
          await fs.promises.copyFile(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
        } catch (err) {
          // 跨文件系统或不支持 reflink/CoW 时自动回退普通拷贝；严禁硬链接污染 Hub 原始 blob
          if (["ENOSYS", "EXDEV", "ENOTSUP", "EOPNOTSUPP", "EINVAL"].includes(err?.code)) {
            await fs.promises.copyFile(srcPath, destPath);
          } else {
            throw err;
          }
        }
        try {
          await fs.promises.chmod(destPath, 0o600);
        } catch {}
        const st = await fs.promises.stat(destPath).catch(() => null);
        return { ok: true, path: destPath, size: st?.size ?? meta.size };
      }
      const read = fileStore.readBuffer(fileId);
      if (!read) throw makeHttpLikeError(404, "文件不存在或已过期", "not_found");
      await fs.promises.writeFile(destPath, read.buffer, { mode: 0o600 });
      return { ok: true, path: destPath, size: read.buffer.byteLength };
    },

    async uploadFile({ buffer, filePath = "", stream = null, name = "file.bin", mime = "application/octet-stream", taskId = null } = {}) {
      if (!fileStore) throw makeHttpLikeError(500, "FileStore 未就绪", "no_file_store");
      if (taskId) {
        const targetTask = store.getTask(taskId);
        if (!targetTask) throw makeHttpLikeError(404, "关联任务不存在", "task_not_found");
        if (!actorCanSeeTask(deviceActor, targetTask, store)) {
          throw makeHttpLikeError(403, "无权向该任务上传附件", "forbidden");
        }
      }
      const effectiveName = name || (filePath ? path.basename(String(filePath)) : "file.bin") || "file.bin";
      const effectiveMime = mime || "application/octet-stream";
      let meta;
      if (stream || filePath) {
        const readable = stream || fs.createReadStream(String(filePath));
        try {
          if (typeof fileStore.putFromStream === "function") {
            meta = await fileStore.putFromStream(readable, {
              name: effectiveName,
              mime: effectiveMime,
              ownerNode: deviceId,
              taskId,
            });
          } else {
            const chunks = [];
            for await (const c of readable) {
              chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
            }
            meta = fileStore.put({
              buffer: Buffer.concat(chunks),
              name: effectiveName,
              mime: effectiveMime,
              ownerNode: deviceId,
              taskId,
            });
          }
        } finally {
          if (!stream && readable && typeof readable.destroy === "function") {
            try { readable.destroy(); } catch {}
          }
        }
      } else {
        meta = fileStore.put({
          buffer,
          name: effectiveName,
          mime: effectiveMime,
          ownerNode: deviceId,
          taskId,
        });
      }
      const downloadPath = `/api/v1/files/${meta.id}`;
      const baseUrl = typeof hubUrlResolver === "function" ? String(hubUrlResolver() || "").replace(/\/+$/, "") : "";
      return {
        ok: true,
        file: {
          ...meta,
          download_path: downloadPath,
          download_url: `${baseUrl}${downloadPath}`,
        },
      };
    },
  };
}

function hasActiveProgressTimers(taskService) {
  const map = taskService?._progressPublishState;
  if (!(map instanceof Map) || map.size === 0) return false;
  for (const entry of map.values()) {
    if (entry?.timer) return true;
  }
  return false;
}

export async function startHubRuntime({
  configDir,
  listen = "",
  hosted = false,
  publicUrl: explicitPublicUrl = "",
  env = undefined,
  hostedPolicy = null,
  withDeviceDaemon,
  logger = console,
} = {}) {
  if (!configDir || typeof configDir !== "string") {
    throw makeHttpLikeError(400, "缺少 configDir", "missing_config_dir");
  }

  // 托管模式只能由宿主装配参数显式开启，禁止从请求、租户环境或配置文件切换。
  const isHosted = hosted === true;
  let normalizedHostedPublic = null;
  let validatedHostedPolicy = null;
  let hostedOutboundEnabled = false;

  if (isHosted) {
    if (withDeviceDaemon === true) {
      throw makeHttpLikeError(400, "托管模式禁止启用本机 DeviceDaemon", "hosted_device_daemon_forbidden");
    }
    normalizedHostedPublic = normalizeHostedPublicUrl(explicitPublicUrl);
    validatedHostedPolicy = validateHostedPolicy(hostedPolicy);
    hostedOutboundEnabled = validatedHostedPolicy.allowOutbound === true;
  }

  const rawProcessEnv = isHosted
    ? filterHostedEnv(env && typeof env === "object" ? env : {})
    : (env ?? process.env);

  const cleanups = [];
  const registerCleanup = (fn) => {
    if (typeof fn === "function") cleanups.push(fn);
  };

  try {
    fs.mkdirSync(configDir, { recursive: true });
    const cfg = isHosted ? {} : loadConfigJsonCached(configDir);
    const appEnv = isHosted
      ? readHostedTenantEnv(configDir, rawProcessEnv)
      : loadAppEnvCached(configDir, rawProcessEnv);
    const enableDeviceDaemon = isHosted
      ? false
      : (withDeviceDaemon !== undefined ? Boolean(withDeviceDaemon) : !resolveNoDeviceSetting({ env: appEnv, cfg }));
    const addr = isHosted ? null : resolveListenAddr(listen || cfg.listen, appEnv);
    const serverSecret = loadOrCreateServerSecret(configDir);

    // 仅自托管模式自动生成并落盘机主静态口令；托管模式永不生成机主口令。
    let initialOwnerToken = "";
    if (!isHosted) {
      initialOwnerToken = resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" });
      if (!initialOwnerToken) {
        initialOwnerToken = `ah_owner_${crypto.randomBytes(18).toString("base64url")}`;
        writeLockedAppEnvVars(configDir, { AH_API_TOKEN: initialOwnerToken });
      }
    }

    const lifecycle = createRuntimeLifecycle();
    const dbPath = path.join(configDir, "hub.db");
    const store = new HubStore(dbPath);
    registerCleanup(() => {
      try { store.setChangeHook(null); } catch {}
      try { store.close(); } catch {}
      try { invalidateConfigCache(configDir); } catch {}
    });

    const telemetry = new CapabilityTelemetry();
    telemetry.warmup(store);
    store._telemetry = telemetry;
    const fileStore = isHosted
      ? new FileStore(store, configDir, {
          hosted: true,
          ...(validatedHostedPolicy.quota !== undefined ? { quota: validatedHostedPolicy.quota } : {}),
        })
      : new FileStore(store, configDir);
    registerCleanup(() => {
      try { fileStore.close?.(); } catch {}
    });
    const fileRetention = new FileRetentionService(fileStore);
    registerCleanup(() => {
      try { fileRetention.stop(); } catch {}
    });
    const broker = new LongPollBroker(store);
    const controllerPresence = new ControllerPresence();
    const oauthService = new OAuthService({
      store,
      controllerPresence,
      serverSecret,
      // 托管模式使用实例级临时 CSRF 密钥，卸载重开后自动作废旧代次未消费表单令牌。
      ...(isHosted ? { csrfSecret: crypto.randomBytes(32) } : {}),
    });
    registerCleanup(() => {
      try { oauthService.clearTransientState(); } catch {}
    });

    let localUrl = isHosted ? normalizedHostedPublic.url : addr.url;
    const resolvePublicUrl = isHosted
      ? () => normalizedHostedPublic.url
      : () => {
          const latestCfg = loadConfigJsonCached(configDir);
          const latestEnv = loadAppEnvCached(configDir);
          return (
            String(latestEnv.AH_PUBLIC_URL || "").replace(/\/+$/, "") ||
            String(latestCfg.publicUrl || "").replace(/\/+$/, "") ||
            inferCloudPublicUrl(latestEnv) ||
            localUrl
          );
        };

    const rawCoalesceMs = appEnv.AH_FINDING_COALESCE_MS ?? rawProcessEnv?.AH_FINDING_COALESCE_MS;
    const findingCoalesceMs =
      rawCoalesceMs !== undefined && rawCoalesceMs !== null && String(rawCoalesceMs).trim() !== ""
        ? Number(rawCoalesceMs)
        : undefined;
    const taskService = new TaskService(store, { findingCoalesceMs });
    registerCleanup(() => {
      try { taskService.stop?.(); } catch {}
      try { taskService.coordinatorService?.stop?.(); } catch {}
    });
    const workflowService = new WorkflowService(store, taskService, { fileStore });
    const runRuntime = new RunRuntime({
      store,
      taskService,
      workflowService,
      coordinatorService: taskService.coordinatorService,
      logger,
    });
    taskService.setBeforeCommitTransitionHook((ev, payload, ctx) =>
      runRuntime.recordPendingAdvanceInTx(ev, payload, ctx)
    );
    taskService.addTransitionListener((ev, payload, ctx) =>
      runRuntime.handleTransitionAfterCommit(ev, payload, ctx)
    );

    const resolveEnv = isHosted
      ? () => readHostedTenantEnv(configDir, rawProcessEnv)
      : () => loadAppEnvCached(configDir, rawProcessEnv);

    const hostedOutboundCfg =
      isHosted && hostedOutboundEnabled && validatedHostedPolicy.outbound
        ? validatedHostedPolicy.outbound
        : null;
    const hostedEgressLimiter =
      isHosted && hostedOutboundEnabled
        ? hostedOutboundCfg?.limiter instanceof EgressConcurrencyLimiter
          ? hostedOutboundCfg.limiter
          : new EgressConcurrencyLimiter({
              maxConcurrent: hostedOutboundCfg?.maxConcurrent,
              maxQueued: hostedOutboundCfg?.maxQueued,
              hosted: true,
            })
        : null;
    const hostedEgress =
      isHosted && hostedOutboundEnabled
        ? {
            ...(hostedOutboundCfg || {}),
            limiter: hostedEgressLimiter,
            outboundEnabled: true,
          }
        : null;

    const webhooks = new WebhookDispatcher(store, {
      hubUrlResolver: resolvePublicUrl,
      ...(isHosted
        ? {
            hosted: true,
            outboundEnabled: hostedOutboundEnabled,
            ...(hostedOutboundEnabled
              ? { egress: hostedEgress }
              : {
                  disabled: true,
                  fetchFn: createDisabledHostedOutboundFetch("webhook"),
                  httpSender: createDisabledHostedOutboundSender("webhook"),
                }),
          }
        : {}),
    });
    registerCleanup(() => {
      try { webhooks.stop?.(); } catch {}
    });
    const rawWebhookSendToAgent = webhooks.sendToAgent.bind(webhooks);
    if (isHosted && hostedOutboundEnabled) webhooks.sendToAgent = (agentId, payload) => {
      if (lifecycle.isStopped()) return Promise.resolve({ ok: false, skipped: true, reason: "stopped" });
      if (isHosted && !hostedOutboundEnabled) {
        return rawWebhookSendToAgent(agentId, payload);
      }
      let cfgSecret;
      try {
        cfgSecret = store.getAgentWebhookSecret(agentId);
      } catch {
        return Promise.resolve({ ok: false, skipped: true, reason: "store_unavailable" });
      }
      if (!cfgSecret || !cfgSecret.url) return Promise.resolve({ ok: false, skipped: true, reason: "no_webhook" });
      return lifecycle.trackAsync("webhooks.sendToAgent", () => rawWebhookSendToAgent(agentId, payload));
    };

    // 聊天类门铃（iMessage）与 Webhook 投递分路：Webhook 保持原样回调，互不接管。
    const wakeChannels = new WakeChannelScheduler({
      store,
      broker,
      webhooks,
      taskService,
      envResolver: resolveEnv,
      logger,
    });
    registerCleanup(() => {
      try { wakeChannels.stop(); } catch {}
    });

    const mcpEvents = new McpEventService({
      store,
      serverSecret,
      hubUrlResolver: resolvePublicUrl,
      envResolver: resolveEnv,
      logger,
      ...(isHosted
        ? {
            hosted: true,
            outboundEnabled: hostedOutboundEnabled,
            ...(hostedOutboundEnabled
              ? { egress: hostedEgress }
              : {
                  httpSender: createDisabledHostedOutboundSender("mcp_events"),
                }),
          }
        : {}),
    });
    if (typeof mcpEvents._deliverForSubscription === "function") {
      const rawDeliver = mcpEvents._deliverForSubscription.bind(mcpEvents);
      mcpEvents._deliverForSubscription = (...args) => {
        if (lifecycle.isStopped()) return Promise.resolve();
        return lifecycle.trackAsync("mcpEvents.deliver", () => rawDeliver(...args));
      };
    }
    if (typeof mcpEvents._performChallengeVerification === "function") {
      const rawChallenge = mcpEvents._performChallengeVerification.bind(mcpEvents);
      mcpEvents._performChallengeVerification = (...args) => {
        if (lifecycle.isStopped()) return Promise.resolve({ ok: false, code: "stopped", message: "runtime stopped" });
        return lifecycle.trackAsync("mcpEvents.challenge", () => rawChallenge(...args));
      };
    }
    registerCleanup(() => {
      try { mcpEvents.stop(); } catch {}
    });

    const unregReachability = broker.registerReachabilityProvider((agent, _deviceMap, now) =>
      mcpEvents.isAgentEventReachable(agent, now)
    );
    registerCleanup(() => {
      try { unregReachability(); } catch {}
    });

    taskService.setCoordinatorDeps({ fileStore, broker, wakeChannels, findingCoalesceMs });
    const approvalLinks = new ApprovalLinkService({
      store,
      serverSecret,
      hubUrlResolver: resolvePublicUrl,
      envResolver: resolveEnv,
    });

    const notifier = new ExternalNotifier(appEnv, {
      configDir,
      processEnv: rawProcessEnv,
      hubUrlResolver: resolvePublicUrl,
      approvalLinkResolver: (event) => (approvalLinks.isEnabled() ? approvalLinks.issueForTask(event.taskId)?.url || "" : ""),
      onDeliverySettled: ({ event, status, reason, error, notifyOn, result }) => {
        if (lifecycle.isStopped()) return;
        // 仅对 workflow 自身终态/出错暂停事件回写审计，严禁 task.auth_required 等子任务事件污染或覆盖 workflow_runs.notify_audit
        if (!event?.runId || (event.type !== "workflow.completed" && event.type !== "workflow.paused_error")) {
          return;
        }
        try {
          store.patchWorkflowRunNotifyAudit(
            event.runId,
            {
              delivery: {
                status: status || "sent",
                event_type: event.type,
                ...(Number.isFinite(Number(event.seq)) ? { event_seq: Number(event.seq) } : {}),
                notify_on: notifyOn || "action",
                sent: Number(result?.sent || 0),
                total: Number(result?.total || 0),
                channels: Array.isArray(result?.channels) ? result.channels : [],
                finished_at: Date.now(),
                ...(reason ? { reason } : {}),
                ...(error ? { error } : {}),
              },
            },
            {
              expectedEventSeq: Number.isFinite(Number(event.seq)) ? Number(event.seq) : null,
              requireExisting: true,
            }
          );
        } catch (err) {
          logger?.warn?.(`[notifier] 写回 notify_audit 失败: ${err?.message || err}`);
        }
      },
      logger,
      ...(isHosted
        ? {
            hosted: true,
            outboundEnabled: hostedOutboundEnabled,
            ...(hostedOutboundEnabled
              ? { egress: hostedEgress }
              : {
                  fetchFn: createDisabledHostedOutboundFetch("notifier"),
                  httpSender: createDisabledHostedOutboundSender("notifier"),
                }),
          }
        : {}),
    });
    registerCleanup(() => {
      try { notifier.stop?.(); } catch {}
    });
    const rawNotifierSendAlert = notifier.sendAlert.bind(notifier);
    notifier.sendAlert = (...args) => {
      if (lifecycle.isStopped()) return Promise.resolve({ ok: false, sent: 0, total: 0, channels: [] });
      if (isHosted && !hostedOutboundEnabled) {
        return rawNotifierSendAlert(...args);
      }
      return lifecycle.trackAsync("notifier.sendAlert", () => rawNotifierSendAlert(...args));
    };

    // 托管模式默认禁用飞书审批长连接（未完成多租户隔离前不启常驻 WS）。
    const feishuApproval = isHosted
      ? null
      : new FeishuApprovalChannel({
          store,
          taskService,
          envResolver: resolveEnv,
          hubUrlResolver: resolvePublicUrl,
          logger,
        });
    if (feishuApproval) {
      registerCleanup(() => feishuApproval.stop());
    }

    const schedules = new ScheduleService(store, taskService, {
      workflowService,
      envResolver: resolveEnv,
      serverSecret,
      logger,
      ...(isHosted
        ? {
            hosted: true,
            outboundEnabled: hostedOutboundEnabled,
            ...(hostedOutboundEnabled
              ? { egress: hostedEgress }
              : {
                  fetchFn: createDisabledHostedOutboundFetch("schedule_http_check"),
                  httpSender: createDisabledHostedOutboundSender("schedule_http_check"),
                }),
          }
        : {}),
    });
    registerCleanup(() => {
      try { schedules.abortInFlightChecks(); } catch {}
    });
    const healthMonitor = new HubHealthMonitor({ store, broker, wakeChannels, envResolver: resolveEnv });

    store.setChangeHook((event) => {
      if (lifecycle.isStopped()) return;
      if (
        event?.taskId &&
        (event.type === "task.completed" || event.type === "task.failed" || event.type === "task.rejected")
      ) {
        try {
          const terminalTask = store.getTask(event.taskId);
          if (terminalTask) {
            const ag = store.getAgent(terminalTask.to_agent_id);
            telemetry.recordTaskOutcome(terminalTask, {
              agentPlatform: ag?.platform || ag?.worker_key || "",
            });
          }
        } catch {}
      }
      broker.publish(event);
      if (!isHosted || hostedOutboundEnabled) {
        webhooks.handleEvent(event);
        notifier.handleEvent(event);
      }
      wakeChannels.handleEvent(event);
      mcpEvents.handleEvent(event);
      feishuApproval?.handleEvent(event);
      schedules.handleRunTerminalEvent(event);
    });

    // 启动对账必须在 changeHook 与 notifier 就绪后执行，确保补偿完成的协作流不丢失外部推送
    try {
      runRuntime.reconcilePendingAdvances();
    } catch (err) {
      logger?.error?.(`[a2a-hub] pending_advance startup reconcile failed: ${err?.message || err}`);
    }
    try {
      workflowService.reconcileRunningRuns();
    } catch (err) {
      logger?.error?.(`[a2a-hub] workflow startup reconcile failed: ${err?.message || err}`);
    }
    try {
      runRuntime.reconcilePendingAdvances();
    } catch (err) {
      logger?.error?.(`[a2a-hub] pending_advance post-reconcile failed: ${err?.message || err}`);
    }
    try {
      taskService.coordinatorService.reconcilePendingFindings();
    } catch (err) {
      logger?.error?.(`[a2a-hub] pending_findings startup reconcile failed: ${err?.message || err}`);
    }
    try {
      mcpEvents.reconcileOnStartup();
    } catch (err) {
      logger?.error?.(`[a2a-hub] mcp_events startup reconcile failed: ${err?.message || err}`);
    }

    let deviceId = "";
    if (!isHosted) {
      deviceId = sanitizeSlug(cfg.deviceId || os.hostname(), "hub-local");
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
        const ghostRow = store.stmt("SELECT id, token_hash, summary FROM devices WHERE id = ?").get(deviceId);
        if (ghostRow && !ghostRow.token_hash && ghostRow.summary === "Hub 本机运行设备") {
          const agentCnt = store.stmt("SELECT COUNT(*) AS cnt FROM agents WHERE device_id = ?").get(deviceId);
          if (Number(agentCnt?.cnt || 0) === 0) {
            store.deleteDevice(deviceId);
          }
        }
      }
    }

    const getToken = isHosted
      ? () => ""
      : () => resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" }) || initialOwnerToken;

    let deviceDaemon = null;
    let deviceLoopPromise = null;

    const httpDeps = {
      configDir,
      hubDeviceId: enableDeviceDaemon ? deviceId : "",
      hosted: isHosted,
      hostedPolicy: validatedHostedPolicy,
      hostedOrigin: isHosted ? normalizedHostedPublic.origin : "",
      hostedOutboundEnabled: isHosted ? hostedOutboundEnabled : true,
      store,
      taskService,
      workflowService,
      runRuntime,
      broker,
      controllerPresence,
      oauthService,
      fileStore,
      webhooks,
      wakeChannels,
      mcpEvents,
      notifier,
      schedules,
      healthMonitor,
      telemetry,
      approvalLinks,
      feishuApproval,
      serverSecret,
      ownerToken: getToken,
      listen: addr ? addr.listen : "",
      hubUrlResolver: resolvePublicUrl,
      env: appEnv,
      processEnv: rawProcessEnv,
      envResolver: resolveEnv,
      lifecycle,
      // 复用内嵌 DeviceDaemon 的串行刷新机制，确保本机 HTTP 探测/刷新与 daemon 内存能力卡及 hub.db 始终一致；
      // 无内嵌 daemon 时保持 null，自动走原有 HTTP 本地探测路径。
      refreshLocalCapabilities: enableDeviceDaemon
        ? async (opts = {}) => {
            if (!deviceDaemon || deviceDaemon._pollAbort?.signal?.aborted) return null;
            const synced = await deviceDaemon.refreshCapabilities(opts);
            const cards =
              typeof deviceDaemon.getCapabilityCardSnapshot === "function"
                ? deviceDaemon.getCapabilityCardSnapshot()
                : null;
            return { synced, cards };
          }
        : null,
      logger,
    };

    let server = null;
    let httpHandler = null;
    let issueLoopbackLoginCode = null;
    let actualPort = null;
    let runtimePath = "";

    if (isHosted) {
      httpHandler = createHubRequestHandler(httpDeps);
      registerCleanup(() => {
        try { httpHandler.dispose(); } catch {}
      });
    } else {
      const started = startHubHttpServer(httpDeps);
      server = started.server;
      issueLoopbackLoginCode = started.issueLoopbackLoginCode;
      httpHandler = {
        handleRequest: started.handleRequest,
        dispose: started.dispose,
      };
      registerCleanup(() => {
        try { started.dispose(); } catch {}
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
      registerCleanup(async () => {
        await new Promise((resolve) => {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
        });
      });

      const bound = server.address();
      actualPort = typeof bound === "object" && bound ? bound.port : addr.port;
      const connectHost = addr.host === "0.0.0.0" || addr.host === "::" ? "127.0.0.1" : addr.host;
      localUrl = `http://${connectHost}:${actualPort}`;
    }

    const publicUrl = resolvePublicUrl();

    if (!isHosted) {
      runtimePath = path.join(configDir, "hub_runtime.json");
      writeJsonAtomic(runtimePath, {
        pid: process.pid,
        version: DAEMON_VERSION,
        listen: `${addr.host}:${actualPort}`,
        url: localUrl,
        public_url: publicUrl,
        started_at: Date.now(),
      }, 0o600);
      registerCleanup(() => {
        try { fs.unlinkSync(runtimePath); } catch {}
      });
    }

    fileRetention.start();
    feishuApproval?.start();

    const scheduleTimer = setInterval(() => {
      if (!lifecycle.isAcceptingRequests()) return;
      try {
        schedules.tick();
      } catch (err) {
        logger?.error?.(`[a2a-hub] schedule tick failed: ${err?.message || err}`);
      }
      void lifecycle
        .trackAsync("schedules.tickAsync", () => schedules.tickAsync())
        .catch((err) => {
          logger?.error?.(`[a2a-hub] schedule async check failed: ${err?.message || err}`);
        });
    }, 15_000);
    if (typeof scheduleTimer.unref === "function") scheduleTimer.unref();
    registerCleanup(() => clearInterval(scheduleTimer));

    const staleTimer = setInterval(() => {
      if (!lifecycle.isAcceptingRequests()) return;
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
        runRuntime.reconcilePendingAdvances();
      } catch (err) {
        logger?.error?.(`[a2a-hub] pending_advance reconcile failed: ${err?.message || err}`);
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
      void lifecycle
        .trackAsync("wakeChannels.tick", () => Promise.resolve().then(() => wakeChannels.tick()))
        .catch((err) => {
          logger?.error?.(`[a2a-hub] wake channels tick failed: ${err?.message || err}`);
        });
      try {
        mcpEvents.tick();
      } catch (err) {
        logger?.error?.(`[a2a-hub] mcp events tick failed: ${err?.message || err}`);
      }
    }, 60_000);
    if (typeof staleTimer.unref === "function") staleTimer.unref();
    registerCleanup(() => clearInterval(staleTimer));

    const pruneLocalArtifactsWithStore = isHosted
      ? null
      : ({ nowMs = Date.now() } = {}) => {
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

    const startupPruneTimer = isHosted
      ? null
      : setTimeout(() => {
          if (!lifecycle.isAcceptingRequests()) return;
          try {
            pruneLocalArtifactsWithStore();
          } catch {}
        }, 15_000);
    if (startupPruneTimer && typeof startupPruneTimer.unref === "function") {
      startupPruneTimer.unref();
    }
    if (startupPruneTimer) {
      registerCleanup(() => clearTimeout(startupPruneTimer));
    }

    const maintenanceTimer = setInterval(() => {
      if (!lifecycle.isAcceptingRequests()) return;
      try {
        runRuntime.reconcilePendingAdvances();
      } catch {}
      try {
        store.pruneIdempotency();
        store.pruneUnusedOAuthClients();
        schedules.pruneExpiredHookDedup?.();
        store.checkpointWal("TRUNCATE");
      } catch {}
      if (pruneLocalArtifactsWithStore) {
        try {
          pruneLocalArtifactsWithStore();
        } catch {}
      }
    }, 3600 * 1000);
    if (typeof maintenanceTimer.unref === "function") maintenanceTimer.unref();
    registerCleanup(() => clearInterval(maintenanceTimer));

    const presenceTimer = setInterval(() => {
      if (!lifecycle.isAcceptingRequests()) return;
      try {
        store.flushPresence?.();
      } catch {}
    }, 30_000);
    if (typeof presenceTimer.unref === "function") presenceTimer.unref();
    registerCleanup(() => clearInterval(presenceTimer));

    if (enableDeviceDaemon) {
      const useInProcessDevice = String(appEnv.AH_INPROCESS_DEVICE ?? "1").trim() !== "0";
      const localClient = useInProcessDevice
        ? createInProcessDeviceClient({
            store,
            taskService,
            broker,
            wakeChannels,
            fileStore,
            configDir,
            deviceId,
            hubDeviceId: deviceId,
            hubUrlResolver: resolvePublicUrl,
            // 传入原始外部 env 而非启动期合并 app.env 的快照，防止旧磁盘值永久遮蔽运行期热更新。
            env: rawProcessEnv,
          })
        : new GatewayClient(localUrl, { token: getToken() });
      deviceDaemon = new DeviceDaemon({
        configDir,
        deviceId,
        hubUrl: localUrl,
        token: getToken(),
        client: localClient,
        maxConcurrent: Number(cfg.maxConcurrent || 4) || 4,
        // 由 HubRuntime 统一持有本机 configDir 的清理定时器并注入完整活跃任务/线程保护集，避免与内嵌 DeviceDaemon 重复清理。
        manageLocalRetention: false,
        // 本机 Hub 设备默认允许控制台远程调整工作区/本机设置（可用 AH_REMOTE_DEVICE_SETTINGS=0 或旧键 AH_REMOTE_WORKSPACE_EDIT=0 关闭）；远端设备默认关闭。
        allowRemoteWorkspaceEdit: true,
        // 必须传入原始外部 env 而非 appEnv 快照，确保 DeviceDaemon 运行期可热加载磁盘 app.env 变更。
        env: rawProcessEnv,
        logger,
      });
      registerCleanup(() => deviceDaemon.stop());
      deviceLoopPromise = deviceDaemon.start().catch((err) => {
        logger.error?.(`[hub-runtime] 本机 DeviceDaemon 退出:`, err?.message || err);
      });
    }

    const getIdleStatus = (now = Date.now()) => {
      const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      const reasons = [];
      const counts = lifecycle.getCounts();

      if (lifecycle.isDraining()) reasons.push("draining");
      if (counts.http > 0) reasons.push("http_in_flight");
      if (counts.async > 0) reasons.push("async_callbacks_in_flight");

      // 只检查真实外部 SSE 订阅与长轮询等待者，绝不把 broker._invalidationListeners 内部状态缓存监听误判为活跃长连。
      const sseCount = Math.max(counts.sse, broker?._subscribers?.size || 0);
      if (sseCount > 0) reasons.push("sse_connected");

      const longPollCount = Math.max(
        counts.longpoll,
        broker?._waiters?.size || 0,
        broker?._liveDevices?.size || 0,
        broker?._liveAgents?.size || 0
      );
      if (longPollCount > 0) reasons.push("longpoll_connected");

      if (
        schedules?._tickAsyncRunning ||
        (schedules?._inFlightChecks?.size || 0) > 0 ||
        schedules?._flushingEventHooks
      ) {
        reasons.push("schedule_checks_in_flight");
      }

      if (
        (mcpEvents?._inFlightDeliveryInstances?.size || 0) > 0 ||
        (mcpEvents?._dirtyDeliveryInstances?.size || 0) > 0 ||
        (mcpEvents?._inFlightChallenges?.size || 0) > 0 ||
        (mcpEvents?._inFlightControllers?.size || 0) > 0 ||
        (mcpEvents?._inFlightSubscribeRolesByActor?.size || 0) > 0
      ) {
        reasons.push("mcp_events_in_flight");
      }

      if (
        (mcpEvents?._coalesceTimers?.size || 0) > 0 ||
        (mcpEvents?._recheckTimers?.size || 0) > 0 ||
        (mcpEvents?._retryTimers?.size || 0) > 0
      ) {
        reasons.push("mcp_events_delayed_work");
      }

      if ((wakeChannels?._inFlightDeviceWakes?.size || 0) > 0) {
        reasons.push("wake_channels_in_flight");
      }
      if ((wakeChannels?._recheckTimers?.size || 0) > 0) {
        reasons.push("wake_channels_delayed_work");
      }

      if (hasActiveProgressTimers(taskService)) {
        reasons.push("task_progress_delayed_work");
      }
      if ((taskService?.coordinatorService?._findingTimers?.size || 0) > 0) {
        reasons.push("coordinator_delayed_work");
      }

      if (oauthService?.hasActiveAuthCodes?.(ts)) {
        reasons.push("oauth_auth_code_pending");
      }

      if (lifecycle.isStopped()) {
        return {
          idle: reasons.length === 0,
          reasons,
          counts: {
            ...counts,
            sse: sseCount,
            longpoll: longPollCount,
            nonTerminalTasks: 0,
            runningWorkflows: 0,
            pendingAdvances: 0,
          },
        };
      }

      let nonTerminalTasks = 0;
      let runningWorkflows = 0;
      let pendingAdvances = 0;
      try {
        const refs = store.listNonTerminalTaskRefs();
        nonTerminalTasks = Array.isArray(refs) ? refs.length : 0;
        if (nonTerminalTasks > 0) reasons.push("active_tasks");

        const wfRow = store.stmt("SELECT 1 AS hit FROM workflow_runs WHERE status = 'running' LIMIT 1").get();
        runningWorkflows = wfRow ? 1 : 0;
        if (runningWorkflows > 0) reasons.push("running_workflows");

        const paRow = store.stmt("SELECT 1 AS hit FROM meta WHERE key LIKE 'pending_advance:%' LIMIT 1").get();
        pendingAdvances = paRow ? 1 : 0;
        if (pendingAdvances > 0) reasons.push("pending_advances");
      } catch {
        // 未知状态一律保守保留实例，防止误卸载正在执行或未落账的租户。
        reasons.push("unknown_store_state");
      }

      return {
        idle: reasons.length === 0,
        reasons,
        counts: {
          ...counts,
          sse: sseCount,
          longpoll: longPollCount,
          nonTerminalTasks,
          runningWorkflows,
          pendingAdvances,
        },
      };
    };

    const isIdle = (now = Date.now()) => Boolean(getIdleStatus(now).idle);

    let drainPromise = null;
    const drain = ({ timeoutMs = 5000 } = {}) => {
      if (drainPromise) return drainPromise;
      drainPromise = (async () => {
        lifecycle.markDraining();
        if (startupPruneTimer) clearTimeout(startupPruneTimer);
        clearInterval(scheduleTimer);
        clearInterval(staleTimer);
        clearInterval(maintenanceTimer);
        clearInterval(presenceTimer);
        taskService.stop?.();
        taskService.coordinatorService?.stop?.();
        wakeChannels.stop();
        mcpEvents.stop();
        schedules.abortInFlightChecks();
        fileRetention.stop();
        if (feishuApproval) {
          await feishuApproval.stop();
        }
        if (deviceDaemon) {
          await deviceDaemon.stop();
        }
        lifecycle.abortLiveConnections();
        const waitRes = await lifecycle.waitForQuiescent(timeoutMs);
        if (waitRes.timedOut) {
          lifecycle.markDrainTimedOut();
        }
        await new Promise((resolve) => setImmediate(resolve));
        if (!lifecycle.isStopped()) {
          try { store.flushPresence?.(); } catch {}
        }
        return {
          ok: !waitRes.timedOut,
          timedOut: waitRes.timedOut,
          remainingHttp: waitRes.remainingHttp,
          remainingAsync: waitRes.remainingAsync,
        };
      })();
      return drainPromise;
    };

    let stopPromise = null;
    const stop = ({ timeoutMs = 5000 } = {}) => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        let firstErr = null;
        const recordErr = (err) => {
          if (!firstErr) firstErr = err;
        };
        try {
          await drain({ timeoutMs });
        } catch (err) {
          recordErr(err);
        }
        if (server) {
          try {
            await new Promise((resolve) => {
              server.close(() => resolve());
              if (typeof server.closeAllConnections === "function") {
                server.closeAllConnections();
              }
            });
          } catch (err) {
            recordErr(err);
          }
        }
        // 等待已中止的长轮询/SSE 与微任务回调完成清理，再解绑并关闭 SQLite 句柄避免竞态报错。
        await new Promise((resolve) => setImmediate(resolve));
        lifecycle.markStopped();
        try { webhooks.stop?.(); } catch (err) { recordErr(err); }
        try { notifier.stop?.(); } catch (err) { recordErr(err); }
        try { store.setChangeHook(null); } catch (err) { recordErr(err); }
        try { unregReachability(); } catch (err) { recordErr(err); }
        try { httpHandler.dispose(); } catch (err) { recordErr(err); }
        try { oauthService.clearTransientState(); } catch (err) { recordErr(err); }
        try { fileStore.close?.(); } catch (err) { recordErr(err); }
        try { store.flushPresence?.(); } catch (err) { recordErr(err); }
        if (runtimePath) {
          try { fs.unlinkSync(runtimePath); } catch {}
        }
        try { store.close(); } catch (err) { recordErr(err); }
        try { invalidateConfigCache(configDir); } catch {}
        if (firstErr) throw firstErr;
      })();
      return stopPromise;
    };

    return {
      configDir,
      hosted: isHosted,
      url: localUrl,
      publicUrl,
      port: actualPort,
      ownerToken: getToken(),
      serverSecret,
      store,
      taskService,
      workflowService,
      runRuntime,
      broker,
      controllerPresence,
      oauthService,
      fileStore,
      webhooks,
      wakeChannels,
      mcpEvents,
      notifier,
      schedules,
      healthMonitor,
      telemetry,
      approvalLinks,
      feishuApproval,
      server,
      issueLoopbackLoginCode,
      deviceDaemon,
      deviceLoopPromise,
      pruneLocalArtifactsNow: pruneLocalArtifactsWithStore,
      handleHttpRequest: httpHandler.handleRequest,
      isIdle,
      getIdleStatus,
      drain,
      stop,
    };
  } catch (err) {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        await cleanups[i]();
      } catch {}
    }
    throw err;
  }
}
