// Hub 单进程运行时编排（v2.0）。
// 在单进程内串联 HubStore + FileStore + LongPollBroker + TaskService + HTTP 网关 + 本机 DeviceDaemon。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalLinkService, resolveApprovalSettings } from "./approval-links.mjs";
import { actorCanAccessFile, actorCanOperateTaskAsWorker, actorCanReadTask, actorCanSeeTask } from "./access.mjs";
import { isNonEmptyCapabilityCard } from "./capability-card.mjs";
import { loadOrCreateServerSecret } from "./server-secret.mjs";
import { LongPollBroker, collectDeviceControlSignals, normalizePollIdList } from "./broker.mjs";
import { ControllerPresence } from "./controller-presence.mjs";
import { OAuthService } from "./oauth.mjs";
import {
  DAEMON_VERSION,
  enrichWorkerSyncEntry,
  inferCloudPublicUrl,
  isT3TrustedFoldersPresent,
  isT3Worker,
  loadAppEnvCached,
  loadConfigJsonCached,
  loadWorkersJsonCached,
  readEnvFileCached,
  resolveClientTokenCached,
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
import { RunRuntime } from "./run-runtime.mjs";
import { ScheduleService } from "./schedules.mjs";
import { TaskService } from "./task-service.mjs";
import { CapabilityTelemetry } from "./telemetry.mjs";
import { WebhookDispatcher } from "./webhooks.mjs";
import { WorkflowService } from "./workflow-service.mjs";
import { DeviceDaemon } from "../client/device-daemon.mjs";
import { GatewayClient } from "../client/gateway-client.mjs";
import { startHubHttpServer } from "../server/http-server.mjs";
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
      let resolvedWorkers;
      if (isLocalHubDevice) {
        // 与 HTTP /sync 保持完全一致的安全边界：本机 Hub 设备严格只信磁盘 workers.json 与 T3 trusted-folders
        const incomingByKey = new Map(
          (Array.isArray(workers) ? workers : [])
            .filter((w) => w && typeof w === "object" && String(w.key || "").trim())
            .map((w) => [String(w.key).trim(), w])
        );
        const diskWorkers = loadWorkersJsonCached(configDir);
        const hasAnyT3 = diskWorkers.some((w) => isT3Worker(w));
        const t3TrustedPresent = hasAnyT3 ? isT3TrustedFoldersPresent({ env }) : false;
        resolvedWorkers = diskWorkers.map((diskW) => {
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
          if (
            inc?.capability_card_included &&
            isNonEmptyCapabilityCard({ detected_model: inc.detected_model, models: inc.model_catalog })
          ) {
            return enrichWorkerSyncEntry(diskW, {
              env,
              ...errOpt,
              ...wsOpt,
              ...editOpt,
              capabilityCard: {
                detected_model: String(inc.detected_model || "").trim(),
                models: Array.isArray(inc.model_catalog) ? inc.model_catalog : [],
              },
            });
          }
          return enrichWorkerSyncEntry(diskW, { env, ...errOpt, ...wsOpt, ...editOpt, omitCapabilityCard: true });
        });
      } else {
        resolvedWorkers = Array.isArray(workers) ? workers : [];
      }
      const synced = store.syncDeviceWorkers(devId, resolvedWorkers, {
        platform: deviceMeta.platform,
        os_info: deviceMeta.os_info,
        transport: deviceMeta.transport || "longpoll",
        max_concurrent: clampMaxConcurrent(deviceMeta.max_concurrent, undefined),
      });
      if (!synced) throw makeHttpLikeError(404, "设备不存在", "not_found");
      return { ok: true, ...synced };
    },

    async pollDevice(targetDeviceId, {
      since = 0,
      timeout = 35,
      mode = "full",
      activeTaskIds = [],
      active_task_ids = [],
      seenSteerIds = [],
      seen_steer_ids = [],
      signal = null,
    } = {}) {
      if (signal?.aborted) throw makeAbortError();
      const devId = String(targetDeviceId || deviceId);
      if (devId !== deviceId) {
        throw makeHttpLikeError(403, "无权轮询其他设备", "forbidden");
      }
      const dev = store.getDevice(devId);
      if (!dev) throw makeHttpLikeError(404, "设备不存在", "not_found");
      store.touchDeviceSeen(devId);
      const pollMode = mode === "control_only" ? "control_only" : "full";
      const activeIdsList = normalizePollIdList(
        Array.isArray(activeTaskIds) && activeTaskIds.length ? activeTaskIds : active_task_ids,
        64
      );
      const seenSteerList = normalizePollIdList(
        Array.isArray(seenSteerIds) && seenSteerIds.length ? seenSteerIds : seen_steer_ids,
        128
      );
      const pendingRefresh = broker.consumeDeviceRefresh(devId);
      const pendingApply = broker.consumeWorkspaceApply(devId);
      const refreshFields = (reqObj, applyList = []) => ({
        ...(reqObj
          ? {
              refresh_capabilities: true,
              ...(reqObj.worker_key ? { refresh_worker_key: reqObj.worker_key } : {}),
            }
          : {}),
        ...(applyList.length ? { workspace_apply: applyList } : {}),
      });
      const controlSignalFields = (signals) => ({
        ...(signals?.canceled_task_ids?.length ? { canceled_task_ids: signals.canceled_task_ids } : {}),
        ...(signals?.pending_steers?.length ? { pending_steers: signals.pending_steers } : {}),
      });
      const hasControlSignalWake = (signals) =>
        Boolean(signals?.canceled_task_ids?.length || signals?.pending_steers?.length);

      if (!dev.enabled) {
        const pausedAgents = store.listAgents({ device_id: devId });
        const pausedAllIds = pausedAgents.map((a) => a.id);
        const signalsNow = collectDeviceControlSignals({
          store,
          deviceId: devId,
          agentIds: pausedAllIds,
          activeTaskIds: activeIdsList,
          seenSteerIds: seenSteerList,
        });
        const hasSignalsNow = hasControlSignalWake(signalsNow);
        if (timeout <= 0 || pendingRefresh || pendingApply.length > 0 || hasSignalsNow) {
          return {
            ok: true,
            seq: broker.currentSeq(),
            woke: Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
            ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
            paused: true,
            pending_count: 0,
            tasks: [],
            ...refreshFields(pendingRefresh, pendingApply),
            ...controlSignalFields(signalsNow),
          };
        }
        const pausedWait = await broker.waitForChange({
          scope: pollMode === "control_only" ? "device_control" : "device",
          sinceSeq: pollMode === "control_only" ? (since > 0 ? since : broker.currentSeq()) : broker.currentSeq(),
          timeoutSec: Math.min(timeout, 15),
          deviceId: dev.id,
          agentIds: pausedAllIds,
          signal,
        });
        if (pausedWait.aborted || signal?.aborted) throw makeAbortError();
        store.touchDeviceSeen(devId);
        const freshDev = store.getDevice(devId);
        const refreshAfterPause = broker.consumeDeviceRefresh(devId);
        const applyAfterPause = broker.consumeWorkspaceApply(devId);
        const pausedAgentsAfter = store.listAgents({ device_id: devId });
        const signalsAfterPause = collectDeviceControlSignals({
          store,
          deviceId: devId,
          agentIds: pausedAgentsAfter.map((a) => a.id),
          activeTaskIds: activeIdsList,
          seenSteerIds: seenSteerList,
        });
        if (!freshDev || !freshDev.enabled || pollMode === "control_only") {
          return {
            ok: true,
            seq: pausedWait.seq || broker.currentSeq(),
            woke: Boolean(refreshAfterPause) || applyAfterPause.length > 0 || hasControlSignalWake(signalsAfterPause),
            ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
            paused: !freshDev || !freshDev.enabled,
            pending_count: 0,
            tasks: [],
            ...refreshFields(refreshAfterPause, applyAfterPause),
            ...controlSignalFields(signalsAfterPause),
          };
        }
        const resumedEnabledIds = pausedAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
        const resumedTasks = resumedEnabledIds.length
          ? store.listTasks({ to_agent_ids: resumedEnabledIds, state: "submitted", order: "asc", limit: 50 })
          : [];
        return {
          ok: true,
          seq: pausedWait.seq || broker.currentSeq(),
          woke: resumedTasks.length > 0 || Boolean(refreshAfterPause) || applyAfterPause.length > 0 || hasControlSignalWake(signalsAfterPause),
          paused: false,
          pending_count: resumedTasks.length,
          tasks: resumedTasks,
          ...refreshFields(refreshAfterPause, applyAfterPause),
          ...controlSignalFields(signalsAfterPause),
        };
      }

      const devAgents = store.listAgents({ device_id: devId });
      const allIds = devAgents.map((a) => a.id);
      const signalsNow = collectDeviceControlSignals({
        store,
        deviceId: devId,
        agentIds: allIds,
        activeTaskIds: activeIdsList,
        seenSteerIds: seenSteerList,
      });
      const hasSignalsNow = hasControlSignalWake(signalsNow);

      if (pollMode === "control_only") {
        if (pendingRefresh || pendingApply.length > 0 || hasSignalsNow || timeout <= 0) {
          return {
            ok: true,
            seq: broker.currentSeq(),
            woke: Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
            mode: "control_only",
            pending_count: 0,
            tasks: [],
            ...refreshFields(pendingRefresh, pendingApply),
            ...controlSignalFields(signalsNow),
          };
        }
        const controlWait = await broker.waitForChange({
          scope: "device_control",
          sinceSeq: since > 0 ? since : broker.currentSeq(),
          timeoutSec: timeout,
          deviceId: devId,
          agentIds: allIds,
          signal,
        });
        if (controlWait.aborted || signal?.aborted) throw makeAbortError();
        store.touchDeviceSeen(devId);
        const refreshAfter = broker.consumeDeviceRefresh(devId);
        const applyAfter = broker.consumeWorkspaceApply(devId);
        const devAgentsAfter = store.listAgents({ device_id: devId });
        const signalsAfter = collectDeviceControlSignals({
          store,
          deviceId: devId,
          agentIds: devAgentsAfter.map((a) => a.id),
          activeTaskIds: activeIdsList,
          seenSteerIds: seenSteerList,
        });
        return {
          ok: true,
          ...controlWait,
          mode: "control_only",
          pending_count: 0,
          tasks: [],
          ...refreshFields(refreshAfter, applyAfter),
          ...controlSignalFields(signalsAfter),
        };
      }

      const enabledIds = devAgents.filter((a) => a.enabled).map((a) => a.id);
      const pendingNow = enabledIds.length
        ? store.listTasks({ to_agent_ids: enabledIds, state: "submitted", order: "asc", limit: 50 })
        : [];
      if (pendingNow.length > 0 || pendingRefresh || pendingApply.length > 0 || hasSignalsNow || timeout <= 0) {
        return {
          ok: true,
          seq: broker.currentSeq(),
          woke: pendingNow.length > 0 || Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
          pending_count: pendingNow.length,
          tasks: pendingNow,
          ...refreshFields(pendingRefresh, pendingApply),
          ...controlSignalFields(signalsNow),
        };
      }

      const waitRes = await broker.waitForChange({
        scope: "device",
        sinceSeq: Number(since || 0),
        timeoutSec: timeout,
        deviceId: devId,
        agentIds: allIds,
        signal,
      });
      if (waitRes.aborted || signal?.aborted) throw makeAbortError();
      store.touchDeviceSeen(devId);
      const refreshAfter = broker.consumeDeviceRefresh(devId);
      const applyAfter = broker.consumeWorkspaceApply(devId);
      const devAgentsAfter = store.listAgents({ device_id: devId });
      const enabledAfter = devAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
      const tasksAfter = enabledAfter.length
        ? store.listTasks({ to_agent_ids: enabledAfter, state: "submitted", order: "asc", limit: 50 })
        : [];
      const signalsAfter = collectDeviceControlSignals({
        store,
        deviceId: devId,
        agentIds: devAgentsAfter.map((a) => a.id),
        activeTaskIds: activeIdsList,
        seenSteerIds: seenSteerList,
      });
      return {
        ok: true,
        ...waitRes,
        pending_count: tasksAfter.length,
        tasks: tasksAfter,
        ...refreshFields(refreshAfter, applyAfter),
        ...controlSignalFields(signalsAfter),
      };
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

    async heartbeat(taskId, { progress = {}, leaseSec, claimToken, claim_token, ackSteerIds, ack_steer_ids } = {}) {
      const existing = assertTaskOperable(taskId);
      const task = wrapServiceCall(() =>
        taskService.heartbeat(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          progress,
          leaseSec,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
          ackSteerIds: ackSteerIds ?? ack_steer_ids ?? [],
        })
      );
      const slimTask = {
        id: task.id,
        state: task.state,
        lease_until: task.lease_until,
        updated_at: task.updated_at,
        progress: task.progress,
      };
      return { ok: true, task: slimTask, pending_steers: task.pending_steers || [] };
    },

    async complete(taskId, payload = {}) {
      const existing = assertTaskOperable(taskId);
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
        })
      );
      return { ok: true, task };
    },

    async fail(taskId, { error = "execution_failed", retryable = false, data = {}, claimToken, claim_token } = {}) {
      const existing = assertTaskOperable(taskId);
      const task = wrapServiceCall(() =>
        taskService.fail(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          error,
          retryable: Boolean(retryable),
          data,
          actor: deviceActor,
          requireClaimTokenOnRetry: true,
        })
      );
      return { ok: true, task };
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

    async requestAuth(taskId, { reason, commandPreview = "", riskLevel = "high", data = {}, claimToken, claim_token } = {}) {
      const existing = assertTaskOperable(taskId);
      const task = wrapServiceCall(() =>
        taskService.requestAuth(taskId, {
          actorId: existing.to_agent_id,
          claimToken: claimToken ?? claim_token ?? null,
          reason: reason || "",
          commandPreview,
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
  logger = console,
} = {}) {
  fs.mkdirSync(configDir, { recursive: true });
  const cfg = loadConfigJsonCached(configDir);
  const appEnv = loadAppEnvCached(configDir, env);
  const enableDeviceDaemon = withDeviceDaemon !== undefined
    ? Boolean(withDeviceDaemon)
    : !resolveNoDeviceSetting({ env: appEnv, cfg });
  const addr = resolveListenAddr(listen || cfg.listen, appEnv);
  const serverSecret = loadOrCreateServerSecret(configDir);

  // 始终确保存在非空机主口令（未提供 AH_API_TOKEN 且 app.env/配置为空时自动生成并落盘）。
  let initialOwnerToken = resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" });
  if (!initialOwnerToken) {
    initialOwnerToken = `ah_owner_${crypto.randomBytes(18).toString("base64url")}`;
    writeLockedAppEnvVars(configDir, { AH_API_TOKEN: initialOwnerToken });
  }

  const dbPath = path.join(configDir, "hub.db");
  const store = new HubStore(dbPath);
  const telemetry = new CapabilityTelemetry();
  telemetry.warmup(store);
  store._telemetry = telemetry;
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
    const latestCfg = loadConfigJsonCached(configDir);
    const latestEnv = loadAppEnvCached(configDir);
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
  const webhooks = new WebhookDispatcher(store, { hubUrlResolver: resolvePublicUrl });
  // 审批相关开关在控制台可改（写 app.env），每次使用时重读，无需重启
  const resolveEnv = () => loadAppEnvCached(configDir, env);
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
  const schedules = new ScheduleService(store, taskService, { workflowService, envResolver: resolveEnv, serverSecret, logger });
  const healthMonitor = new HubHealthMonitor({ store, broker, envResolver: resolveEnv });

  store.setChangeHook((event) => {
    if (
      event?.taskId &&
      (event.type === "task.completed" || event.type === "task.failed" || event.type === "task.rejected")
    ) {
      try {
        const terminalTask = store.getTask(event.taskId);
        if (terminalTask) telemetry.recordTaskOutcome(terminalTask);
      } catch {}
    }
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
    const ghostRow = store.stmt("SELECT id, token_hash, summary FROM devices WHERE id = ?").get(deviceId);
    if (ghostRow && !ghostRow.token_hash && ghostRow.summary === "Hub 本机运行设备") {
      const agentCnt = store.stmt("SELECT COUNT(*) AS cnt FROM agents WHERE device_id = ?").get(deviceId);
      if (Number(agentCnt?.cnt || 0) === 0) {
        store.deleteDevice(deviceId);
      }
    }
  }

  const getToken = () => resolveClientTokenCached(configDir, { env: appEnv, prefer: "owner" }) || initialOwnerToken;
  const { server, issueLoopbackLoginCode } = startHubHttpServer({
    configDir,
    hubDeviceId: enableDeviceDaemon ? deviceId : "",
    store,
    taskService,
    workflowService,
    runRuntime,
    broker,
    controllerPresence,
    oauthService,
    fileStore,
    webhooks,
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
      runRuntime.reconcilePendingAdvances();
    } catch {}
    try {
      store.pruneIdempotency();
      store.pruneUnusedOAuthClients();
      schedules.pruneExpiredHookDedup?.();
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
          fileStore,
          configDir,
          deviceId,
          hubDeviceId: deviceId,
          hubUrlResolver: resolvePublicUrl,
          env: appEnv,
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
    clearInterval(presenceTimer);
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
    try { store.flushPresence?.(); } catch {}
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
    runRuntime,
    broker,
    controllerPresence,
    oauthService,
    fileStore,
    webhooks,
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
    stop,
  };
}
