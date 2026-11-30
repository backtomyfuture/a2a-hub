// 电脑节点、本机执行员扫描与设备长轮询。

import fs from "node:fs";
import path from "node:path";
import {
  KNOWN_CLIS,
  detectDefaultModel,
  discoverLocalWorkers,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  resolveSpecBinary,
  sanitizeSlug,
  saveWorkersJson,
} from "../../core/config.mjs";
import { shellQuote } from "../../core/receipt.mjs";
import { randomId } from "../../store/db.mjs";
import { buildDeviceJoinCommands } from "../../core/templates.mjs";
import { readJsonBody, requireOwner, sendError, sendJson } from "./helpers.mjs";

export async function handleDeviceRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, workflowService, broker, fileStore, webhooks, notifier, schedules,
    approvalPublicKey, approvalPrivateKey, feishuApproval,
    configDir, hubDeviceId, getOwnerToken, getHubUrl, curOwnerToken,
    enrichStateSnapshot, formatAgentsPublicList, loggedDeprecatedKit,
  } = ctx;
  let m;
  if (method === "GET" && pathname === "/api/v1/devices") {
    if (!requireOwner(res, actor)) return true;
    const now = Date.now();
    const devices = store.listDevices().map((d) => ({
      ...d,
      online: broker.isDeviceOnline(d, now),
      connected: broker.isDeviceConnected(d.id),
    }));
    return sendJson(res, 200, { ok: true, devices });
  }

  if (method === "POST" && pathname === "/api/v1/devices") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || body.id || "").trim();
    if (!name) return sendError(res, 400, "请填写设备名称 name", "missing_name");
    const id = sanitizeSlug(body.id || name, "device");
    const { device, token } = store.upsertDevice({
      id,
      name,
      platform: String(body.platform || ""),
      os_info: String(body.os_info || ""),
      transport: body.transport === "poll" ? "poll" : "longpoll",
      poll_interval_min: Number(body.poll_interval_min || 5),
      max_concurrent: Number(body.max_concurrent || 4),
      summary: String(body.summary || ""),
      note: String(body.note || ""),
      enabled: true,
      issueToken: true,
    });
    const join_commands = buildDeviceJoinCommands({
      hubUrl: getHubUrl(),
      deviceToken: token,
      deviceId: device.id,
    });
    return sendJson(res, 201, {
      ok: true,
      device,
      token,
      hub_url: getHubUrl(),
      join_command: join_commands.unix,
      join_commands,
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    if (!requireOwner(res, actor)) return true;
    const devId = m[1];
    if (method === "PATCH") {
      const body = await readJsonBody(req);
      const updated = store.updateDevice(devId, body);
      if (!updated) return sendError(res, 404, "设备不存在", "not_found");
      return sendJson(res, 200, { ok: true, device: updated });
    }
    if (method === "DELETE") {
      const ok = store.deleteDevice(devId);
      if (!ok) return sendError(res, 404, "设备不存在", "not_found");
      return sendJson(res, 200, { ok: true });
    }
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/rotate-token$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const rotated = store.rotateDeviceToken(m[1]);
    if (!rotated) return sendError(res, 404, "设备不存在", "not_found");
    const join_commands = buildDeviceJoinCommands({
      hubUrl: getHubUrl(),
      deviceToken: rotated.token,
      deviceId: rotated.device.id,
    });
    return sendJson(res, 200, { ok: true, ...rotated, join_command: join_commands.unix, join_commands });
  }

  if (method === "GET" && pathname === "/api/v1/worker-presets") {
    if (!requireOwner(res, actor)) return true;
    const presets = KNOWN_CLIS.map((spec) => {
      const binPath = resolveSpecBinary(spec) || "";
      const detected = detectDefaultModel(spec.key);
      const binExpr = binPath || spec.bin;
      return {
        key: spec.key,
        name: spec.name,
        platform: spec.platform,
        summary: spec.summary,
        skills: spec.skills,
        tools: spec.tools,
        models: spec.defaultModels,
        default_model: detected || spec.defaultModels?.[0] || "",
        model_flag: spec.modelFlag,
        command: spec.command.replace(/\{bin\}/g, binExpr),
        resume_command: spec.resumeCommand ? spec.resumeCommand.replace(/\{bin\}/g, binExpr) : "",
        timeout_sec: spec.timeoutSec,
        approval_policy: spec.approvalPolicy,
        installed: Boolean(binPath),
      };
    }).sort((a, b) => Number(b.installed) - Number(a.installed));
    return sendJson(res, 200, { ok: true, presets });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/scan$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");

    const body = await readJsonBody(req);
    if (hubDeviceId && devId === hubDeviceId) {
      const discovered = discoverLocalWorkers();
      const existing = loadWorkersJson(configDir);
      const merged = mergeDiscoveredWorkers(existing, discovered, { force: Boolean(body.force) });
      if (merged.added.length || merged.updated.length || !fs.existsSync(path.join(configDir, "workers.json"))) {
        saveWorkersJson(configDir, merged.workers);
      }
      const synced = store.syncDeviceWorkers(devId, merged.workers, {});
      return sendJson(res, 200, {
        ok: true,
        local: true,
        discovered_count: discovered.length,
        added: merged.added.map((w) => w.key),
        updated: merged.updated.map((w) => w.key),
        total: merged.workers.length,
        ...synced,
      });
    }

    return sendJson(res, 200, {
      ok: true,
      local: false,
      cli_command: "ah workers scan",
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");

    const body = await readJsonBody(req);
    const name = String(body.name || body.key || "").trim();
    const command = String(body.command || "").trim();
    const key = sanitizeSlug(body.key || name, "");
    if (!key) return sendError(res, 400, "请填写有效的 Worker Key（英文标识）", "missing_key");
    if (!name) return sendError(res, 400, "请填写 Worker 名称", "missing_name");
    if (!command) return sendError(res, 400, "请填写可执行命令 command", "missing_command");

    const skills = Array.isArray(body.skills)
      ? body.skills.map((s) => String(s).trim()).filter(Boolean)
      : String(body.skills || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
    const workerObj = {
      key,
      name,
      role: body.role === "leader" ? "leader" : "worker",
      platform: String(body.platform || "cli").trim() || "cli",
      summary: String(body.summary || "").trim(),
      skills,
      tools: Array.isArray(body.tools) ? body.tools.map((s) => String(s).trim()).filter(Boolean) : [],
      models: Array.isArray(body.models) ? body.models.map((s) => String(s).trim()).filter(Boolean) : [],
      default_model: String(body.default_model || "").trim(),
      model_flag: String(body.model_flag || "").trim(),
      command,
      resume_command: String(body.resume_command || "").trim(),
      cwd: String(body.cwd || "").trim() || "~",
      timeout_sec: Math.min(Math.max(Number(body.timeout_sec || 600) || 600, 10), 3600),
      approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
      enabled: true,
    };

    if (hubDeviceId && devId === hubDeviceId) {
      const workers = loadWorkersJson(configDir);
      const idx = workers.findIndex((w) => w && w.key === key);
      if (idx >= 0) workers[idx] = { ...workers[idx], ...workerObj };
      else workers.push(workerObj);
      saveWorkersJson(configDir, workers);
      const synced = store.syncDeviceWorkers(devId, workers, {});
      return sendJson(res, 201, {
        ok: true,
        local: true,
        worker: workerObj,
        ...synced,
      });
    }

    const cliParts = [
      "ah workers add",
      `--key ${shellQuote(workerObj.key)}`,
      `--name ${shellQuote(workerObj.name)}`,
      `--command ${shellQuote(workerObj.command)}`,
    ];
    if (workerObj.resume_command) cliParts.push(`--resume ${shellQuote(workerObj.resume_command)}`);
    if (workerObj.cwd && workerObj.cwd !== "~") cliParts.push(`--cwd ${shellQuote(workerObj.cwd)}`);
    if (workerObj.summary) cliParts.push(`--summary ${shellQuote(workerObj.summary)}`);
    if (workerObj.default_model) cliParts.push(`--model ${shellQuote(workerObj.default_model)}`);
    if (workerObj.model_flag) cliParts.push(`--model-flag ${shellQuote(workerObj.model_flag)}`);
    if (workerObj.skills.length) cliParts.push(`--skills ${shellQuote(workerObj.skills.join(","))}`);
    if (workerObj.approval_policy !== "never") cliParts.push(`--approval ${shellQuote(workerObj.approval_policy)}`);

    return sendJson(res, 200, {
      ok: true,
      local: false,
      worker: workerObj,
      cli_command: cliParts.join(" "),
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/sync$/.exec(pathname);
  if (method === "POST" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权同步其他设备", "forbidden");
    }
    const body = await readJsonBody(req);
    const isLocalHubDevice = Boolean(hubDeviceId && devId === hubDeviceId && fs.existsSync(path.join(configDir, "workers.json")));
    const workers = isLocalHubDevice
      ? loadWorkersJson(configDir)
      : Array.isArray(body.workers)
        ? body.workers
        : [];
    const synced = store.syncDeviceWorkers(devId, workers, {
      platform: body.platform,
      os_info: body.os_info,
      transport: body.transport || "longpoll",
      max_concurrent: body.max_concurrent,
    });
    if (!synced) return sendError(res, 404, "设备不存在", "not_found");
    return sendJson(res, 200, {
      ok: true,
      ...synced,
      approval_public_key: approvalPublicKey,
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
  if (method === "GET" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权轮询其他设备", "forbidden");
    }
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    store.touchDeviceSeen(devId);
    const since = Number(url.searchParams.get("since") || 0);
    const timeout = Number(url.searchParams.get("timeout") || 30);
    if (!dev.enabled) {
      return sendJson(res, 200, {
        ok: true,
        seq: broker.currentSeq(),
        woke: false,
        paused: true,
        pending_count: 0,
        tasks: [],
      });
    }
    const devAgents = store.listAgents({ device_id: devId });
    const enabledIds = devAgents.filter((a) => a.enabled).map((a) => a.id);
    const allIds = devAgents.map((a) => a.id);

    const pendingNow = enabledIds.length
      ? store.listTasks({ to_agent_ids: enabledIds, state: "submitted", order: "asc", limit: 50 })
      : [];
    if (pendingNow.length > 0 || timeout <= 0) {
      return sendJson(res, 200, {
        ok: true,
        seq: broker.currentSeq(),
        woke: pendingNow.length > 0,
        pending_count: pendingNow.length,
        tasks: pendingNow,
      });
    }

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.once("close", onAbort);
    let waitRes;
    try {
      waitRes = await broker.waitForChange({
        scope: "device",
        sinceSeq: since,
        timeoutSec: timeout,
        deviceId: devId,
        agentIds: allIds,
        signal: ac.signal,
      });
    } finally {
      req.off("close", onAbort);
    }
    if (waitRes.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return;
    store.touchDeviceSeen(devId);
    const devAgentsAfter = store.listAgents({ device_id: devId });
    const enabledAfter = devAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
    const tasksAfter = enabledAfter.length
      ? store.listTasks({ to_agent_ids: enabledAfter, state: "submitted", order: "asc", limit: 50 })
      : [];
    return sendJson(res, 200, {
      ok: true,
      ...waitRes,
      pending_count: tasksAfter.length,
      tasks: tasksAfter,
    });
  }
  return false;
}
