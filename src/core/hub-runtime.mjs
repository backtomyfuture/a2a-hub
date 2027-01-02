import { resolveOutboundPolicy, createOutboundFetch, createOutboundSender } from "./outbound-policy.mjs";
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
import { deviceGrantsPath, initDeviceGrants } from "./device-grants.mjs";
import { PairService } from "./pair.mjs";
import {
  DAEMON_VERSION,
  inferCloudPublicUrl,
  loadAppEnvCached,
  loadConfigJsonCached,
  readEnvFileCached,
  resolveClientTokenCached,
  resolveListenAddr,
  resolveNoDeviceSetting,
  sanitizeSlug,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "./config.mjs";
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
        verifyOnly,
        verify_only,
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
          verifyOnly: verify_only !== undefined ? verify_only : verifyOnly,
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
        ...(Number.isFinite(task.server_now) ? { server_now: task.server_now } : {}),
        ...(task.replay_guard ? { replay_guard: task.replay_guard } : {}),
        ...(task.verify_only ? { verify_only: true } : {}),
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

export async function startHubRuntime({
  configDir,
  listen = "",
  env = process.env,
  withDeviceDaemon,
  pairOptions = null,
  httpListen = true,
  logger = console,
} = {}) {
  fs.mkdirSync(configDir, { recursive: true });
  const cfg = loadConfigJsonCached(configDir);
  const appEnv = loadAppEnvCached(configDir, env);
  const fileEnv = readEnvFileCached(path.join(configDir, "app.env"));
  const rank = { default: 0, "public-https": 1, off: 2 };
  const modes = [resolveOutboundPolicy(fileEnv.AH_OUTBOUND_POLICY), resolveOutboundPolicy(env?.AH_OUTBOUND_POLICY)];
  const outboundMode = modes.reduce((a, b) => rank[a] >= rank[b] ? a : b);
  const outboundFetch = createOutboundFetch(outboundMode, appEnv);
  const quotas = [fileEnv.AH_FILE_QUOTA_BYTES, env?.AH_FILE_QUOTA_BYTES].filter(v => v !== undefined && v !== null && v !== "");
  for (const value of quotas) {
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) throw new Error("AH_FILE_QUOTA_BYTES 必须是正整数");
  }
  const quotaBytes = quotas.length ? Math.min(...quotas.map(Number)) : null;
  const enableDeviceDaemon = withDeviceDaemon !== undefined
    ? Boolean(withDeviceDaemon)
    : !resolveNoDeviceSetting({ env: appEnv, cfg });
  if (!httpListen && enableDeviceDaemon) throw new Error("无监听实例必须关闭内嵌设备");
  const addr = resolveListenAddr(listen || cfg.listen, appEnv);
  const serverSecret = loadOrCreateServerSecret(configDir);

  // 始终确保存在非空机主口令（未提供 AH_API_TOKEN 且 app.env/配置为空时自动生成并落盘）。
  let initialOwnerToken = resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" });
  if (!initialOwnerToken) {
    initialOwnerToken = `ah_owner_${crypto.randomBytes(18).toString("base64url")}`;
    writeLockedAppEnvVars(configDir, { AH_API_TOKEN: initialOwnerToken });
  }

  const dbPath = path.join(configDir, "hub.db");
  const deviceId = sanitizeSlug(cfg.deviceId || os.hostname(), "hub-local");
  const store = new HubStore(dbPath);
  try {
    if (enableDeviceDaemon && !fs.existsSync(deviceGrantsPath(configDir))) {
      initDeviceGrants(configDir, { deviceId, clearSessions: false });
    }
    store.upgradeDeviceBindings(enableDeviceDaemon ? deviceId : "");
  } catch (err) {
    store.close();
    throw err;
  }
  const telemetry = new CapabilityTelemetry();
  telemetry.warmup(store);
  store._telemetry = telemetry;
  const fileStore = new FileStore(store, configDir, { quotaBytes, env: appEnv });
  const fileRetention = new FileRetentionService(fileStore);
  const broker = new LongPollBroker(store);
  const controllerPresence = new ControllerPresence();
  const oauthService = new OAuthService({
    store,
    controllerPresence,
    serverSecret,
  });

  let localUrl = httpListen ? addr.url : "";
  const resolvePublicUrl = () => {
    const latestCfg = loadConfigJsonCached(configDir);
    const latestEnv = loadAppEnvCached(configDir, env);
    return (
      String(latestEnv.AH_PUBLIC_URL || "").replace(/\/+$/, "") ||
      String(latestCfg.publicUrl || "").replace(/\/+$/, "") ||
      inferCloudPublicUrl(latestEnv) ||
      localUrl
    );
  };

  const rawCoalesceMs = appEnv.AH_FINDING_COALESCE_MS ?? env?.AH_FINDING_COALESCE_MS;
  const findingCoalesceMs =
    rawCoalesceMs !== undefined && rawCoalesceMs !== null && String(rawCoalesceMs).trim() !== ""
      ? Number(rawCoalesceMs)
      : undefined;
  const taskService = new TaskService(store, { findingCoalesceMs });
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
  const webhooks = new WebhookDispatcher(store, { hubUrlResolver: resolvePublicUrl, fetchFn: outboundFetch });
  // 审批相关开关在控制台可改（写 app.env），每次使用时重读，无需重启
  const resolveEnv = () => loadAppEnvCached(configDir, env);
  // 聊天类门铃（iMessage）与 Webhook 投递分路：Webhook 保持原样回调，互不接管。
  const wakeChannels = new WakeChannelScheduler({
    store,
    broker,
    webhooks,
    taskService,
    envResolver: resolveEnv,
    logger,
  });
  const mcpEvents = new McpEventService({
    httpSender: createOutboundSender(outboundMode),
    store,
    serverSecret,
    hubUrlResolver: resolvePublicUrl,
    envResolver: resolveEnv,
    logger,
  });
  broker.registerReachabilityProvider((agent, _deviceMap, now) =>
    mcpEvents.isAgentEventReachable(agent, now)
  );
  taskService.setCoordinatorDeps({ fileStore, broker, wakeChannels, findingCoalesceMs });
  const approvalLinks = new ApprovalLinkService({
    store,
    serverSecret,
    hubUrlResolver: resolvePublicUrl,
    envResolver: resolveEnv,
  });
  const notifier = new ExternalNotifier(appEnv, {
    fetchFn: outboundFetch,
    configDir,
    processEnv: env,
    hubUrlResolver: resolvePublicUrl,
    approvalLinkResolver: (event) => (approvalLinks.isEnabled() ? approvalLinks.issueForTask(event.taskId)?.url || "" : ""),
    onDeliverySettled: ({ event, status, reason, error, notifyOn, result }) => {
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
  });
  const feishuApproval = new FeishuApprovalChannel({
    fetchFn: outboundFetch,
    outboundMode,
    store,
    taskService,
    envResolver: resolveEnv,
    hubUrlResolver: resolvePublicUrl,
    logger,
  });
  const schedules = new ScheduleService(store, taskService, { workflowService, envResolver: resolveEnv, outboundMode, serverSecret, logger });
  const healthMonitor = new HubHealthMonitor({ store, broker, wakeChannels, envResolver: resolveEnv });
  const pairService = new PairService({
    hubDeviceId: enableDeviceDaemon ? deviceId : "",
    store,
    broker,
    env: appEnv,
    envResolver: resolveEnv,
    ...(pairOptions && typeof pairOptions === "object" ? pairOptions : {}),
  });

  // 关闭配对后重新开启，也不应恢复旧的待兑换授权。
  if (!pairService.isEnabled()) pairService.expireAllPending();

  store.setChangeHook((event) => {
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
    webhooks.handleEvent(event);
    wakeChannels.handleEvent(event);
    mcpEvents.handleEvent(event);
    notifier.handleEvent(event);
    feishuApproval.handleEvent(event);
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

  const getToken = () => resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" }) || initialOwnerToken;
  const httpDeps = {
    configDir,
    hubDeviceId: enableDeviceDaemon ? deviceId : "",
    store,
    taskService,
    workflowService,
    runRuntime,
    broker,
    controllerPresence,
    oauthService,
    pairService,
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
    listen: addr.listen,
    hubUrlResolver: resolvePublicUrl,
    env: appEnv,
    processEnv: env,
    envResolver: resolveEnv,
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
  const http = httpListen ? startHubHttpServer(httpDeps) : createHubRequestHandler(httpDeps);
  const { server = null, handleRequest, dispose, issueLoopbackLoginCode } = http;

  if (server) await new Promise((resolve, reject) => {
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

  const bound = server?.address();
  const actualPort = server ? (typeof bound === "object" && bound ? bound.port : addr.port) : null;
  const connectHost = addr.host === "0.0.0.0" || addr.host === "::" ? "127.0.0.1" : addr.host;
  if (server) localUrl = `http://${connectHost}:${actualPort}`;
  const publicUrl = resolvePublicUrl();

  const runtimePath = path.join(configDir, "hub_runtime.json");
  if (server) writeJsonAtomic(runtimePath, {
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
    void Promise.resolve()
      .then(() => wakeChannels.tick())
      .catch((err) => {
        logger?.error?.(`[a2a-hub] wake channels tick failed: ${err?.message || err}`);
      });
    try {
      mcpEvents.tick();
    } catch (err) {
      logger?.error?.(`[a2a-hub] mcp events tick failed: ${err?.message || err}`);
    }
    try {
      pairService.pruneExpired();
    } catch (err) {
      logger?.error?.(`[a2a-hub] pair pruneExpired failed: ${err?.message || err}`);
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

  const startupPruneTimer = setTimeout(() => {
    try {
      pruneLocalArtifactsWithStore();
    } catch {}
  }, 15_000);
  if (typeof startupPruneTimer.unref === "function") startupPruneTimer.unref();

  const maintenanceTimer = setInterval(() => {
    try {
      runRuntime.reconcilePendingAdvances();
    } catch {}
    try {
      store.pruneIdempotency();
      store.pruneUnusedOAuthClients();
      schedules.pruneExpiredHookDedup?.();
      pairService.pruneExpired();
      store.checkpointWal("TRUNCATE");
    } catch {}
    try {
      pruneLocalArtifactsWithStore();
    } catch {}
  }, 3600 * 1000);
  if (typeof maintenanceTimer.unref === "function") maintenanceTimer.unref();

  const presenceTimer = setInterval(() => {
    try {
      store.flushPresence?.();
    } catch {}
  }, 30_000);
  if (typeof presenceTimer.unref === "function") presenceTimer.unref();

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
          env,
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
      // 同机执行池使用本机授权，无需网络配对。
      embedded: true,
      // 必须传入原始外部 env 而非 appEnv 快照，确保 DeviceDaemon 运行期可热加载磁盘 app.env 变更。
      env,
      logger,
    });
    deviceLoopPromise = deviceDaemon.start().catch((err) => {
      logger.error?.(`[hub-runtime] 本机 DeviceDaemon 退出:`, err?.message || err);
    });
  }

  let stopPromise = null;
  const stop = () => stopPromise ||= (async () => {
    dispose();
    clearTimeout(startupPruneTimer);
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
    await feishuApproval.stop();
    if (deviceDaemon) {
      await deviceDaemon.stop();
    }
    if (server) await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    // 等待已中止的长轮询请求完成回调清理，再关闭 SQLite 句柄避免竞态报错
    await new Promise((resolve) => setImmediate(resolve));
    try { store.flushPresence?.(); } catch {}
    if (server) try { fs.unlinkSync(runtimePath); } catch {}
    store.close();
  })();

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
    runRuntime,
    broker,
    controllerPresence,
    oauthService,
    pairService,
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
    handleRequest,
    issueLoopbackLoginCode,
    deviceDaemon,
    deviceLoopPromise,
    pruneLocalArtifactsNow: pruneLocalArtifactsWithStore,
    stop,
  };
}

// 嵌入实例只拥有自身资源，HTTP 连接由调用方管理。
export function createHubRuntime(options = {}) {
  return startHubRuntime({ ...options, httpListen: false, withDeviceDaemon: false, env: options.env ?? {} });
}
