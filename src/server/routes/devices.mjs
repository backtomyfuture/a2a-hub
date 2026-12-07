// 电脑节点、本机执行员扫描与设备长轮询。

import fs from "node:fs";
import path from "node:path";
import {
  KNOWN_CLIS,
  buildValidatedWorkerSyncEntry,
  detectConfiguredModels,
  detectDefaultModel,
  discoverLocalWorkers,
  enrichWorkerSyncEntry,
  findCliSpec,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  probeCliModels,
  resolveSpecBinary,
  sanitizeSlug,
  saveWorkersJson,
} from "../../core/config.mjs";
import { shellQuote } from "../../core/receipt.mjs";
import { buildDeviceJoinCommands } from "../../templates/index.mjs";
import { isValidModelInput, normalizeThinkingLevel, normalizeThinkingLevelsList } from "../../core/thinking.mjs";
import { readJsonBody, requireOwner, sendError, sendJson } from "./helpers.mjs";

function clampMaxConcurrent(raw, fallback = 4) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(32, Math.max(1, n));
}

function extractBinFromCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return "";
  if (raw.startsWith('"')) {
    const end = raw.indexOf('"', 1);
    return end > 1 ? raw.slice(1, end) : "";
  }
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1);
    return end > 1 ? raw.slice(1, end) : "";
  }
  return raw.split(/\s+/)[0] || "";
}

export async function handleDeviceRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, broker, configDir, hubDeviceId, getHubUrl } = ctx;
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
    const explicitId = String(body.id || "").trim();
    let id;
    if (explicitId) {
      id = sanitizeSlug(explicitId, "");
      if (!id || id.length > 64) {
        return sendError(res, 400, "英文代号仅支持 1~64 位字母、数字、点、下划线或短横线", "invalid_device_id");
      }
      // 显式指定已存在的电脑代号时默认拒绝，防止意外覆盖并吊销线上电脑令牌（需重设连接命令请走 rotate-token 或显式 rotate: true）
      if (store.getDevice(id) && body.rotate !== true) {
        return sendError(
          res,
          409,
          `电脑代号「${id}」已存在，请换一个代号；如需重新生成该电脑的连接命令，请在列表页点击「获取连接命令」`,
          "already_exists"
        );
      }
    } else {
      // 未显式传 id 时截断基名并顺延后缀（如 device-2），避开已有电脑/控制端/Agent ID，防止纯中文名退化后冲突或静默覆盖
      const baseId = sanitizeSlug(name, "device").slice(0, 56).replace(/-+$/, "") || "device";
      id = baseId;
      let seq = 2;
      while (store.getDevice(id) || store.getController?.(id) || store.getAgent?.(id)) {
        id = `${baseId}-${seq}`;
        seq += 1;
      }
    }
    const { device, token } = store.upsertDevice({
      id,
      name,
      platform: String(body.platform || ""),
      os_info: String(body.os_info || ""),
      transport: body.transport === "poll" ? "poll" : "longpoll",
      poll_interval_min: Number(body.poll_interval_min || 5),
      max_concurrent: clampMaxConcurrent(body.max_concurrent, 4),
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
      const models = [
        ...new Set(
          [detected, ...(spec.defaultModels || [])]
            .map((x) => String(x || "").trim())
            .filter(Boolean)
        ),
      ];
      return {
        key: spec.key,
        name: spec.name,
        platform: spec.platform,
        summary: spec.summary,
        skills: spec.skills,
        tools: spec.tools,
        models,
        default_model: detected,
        detected_model: detected,
        default_thinking: "",
        thinking_levels: Array.isArray(spec.thinking?.levels) ? [...spec.thinking.levels] : [],
        has_model_probe: Boolean(spec.modelsCommand?.length),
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
      const merged = mergeDiscoveredWorkers(existing, discovered, { force: Boolean(body.force), repairBroken: true });
      if (merged.added.length || merged.updated.length || merged.repaired.length || !fs.existsSync(path.join(configDir, "workers.json"))) {
        saveWorkersJson(configDir, merged.workers);
      }
      const synced = store.syncDeviceWorkers(devId, merged.workers.map((w) => buildValidatedWorkerSyncEntry(w)), {});
      return sendJson(res, 200, {
        ok: true,
        local: true,
        discovered_count: discovered.length,
        added: merged.added.map((w) => w.key),
        updated: merged.updated.map((w) => w.key),
        repaired: merged.repaired.map((w) => w.key),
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

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/([A-Za-z0-9._-]+)\/probe-models$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, devId, workerKey] = m;
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    if (!hubDeviceId || devId !== hubDeviceId) {
      return sendError(
        res,
        400,
        "仅支持本机设备按需探测可用模型，远端设备可运行 ah workers scan --probe-models",
        "local_device_only"
      );
    }
    const workers = loadWorkersJson(configDir);
    const idx = workers.findIndex((w) => w && w.key === workerKey);
    if (idx < 0) return sendError(res, 404, `Worker 不存在: ${workerKey}`, "worker_not_found");

    const cur = workers[idx];
    const spec = findCliSpec(cur.platform || cur.key);
    const cmdBin = extractBinFromCommand(cur.command);
    const binPath =
      (cmdBin && fs.existsSync(cmdBin) ? cmdBin : "") ||
      (spec ? resolveSpecBinary(spec) : "") ||
      cmdBin ||
      "";
    const probed = spec ? await probeCliModels(spec, binPath) : [];
    const refreshedDetected = spec ? detectDefaultModel(spec.key) : "";
    const configuredModels = spec ? detectConfiguredModels(spec.key) : [];
    const detectedModel = refreshedDetected || cur.detected_model || "";
    const mergedModels = [
      ...new Set(
        [
          detectedModel,
          ...probed,
          ...configuredModels,
          ...(Array.isArray(cur.models) ? cur.models : []),
          ...(spec?.defaultModels || []),
        ]
          .map((x) => String(x || "").trim())
          .filter(Boolean)
      ),
    ];

    cur.models = mergedModels;
    cur.detected_model = detectedModel;
    if (!cur.default_model && detectedModel) {
      cur.default_model = detectedModel;
    }
    if (!Array.isArray(cur.thinking_levels) && spec?.thinking?.levels) {
      cur.thinking_levels = [...spec.thinking.levels];
    }
    saveWorkersJson(configDir, workers);
    store.syncDeviceWorkers(devId, workers.map((w) => buildValidatedWorkerSyncEntry(w)), {});
    return sendJson(res, 200, {
      ok: true,
      worker_key: workerKey,
      models: mergedModels,
      default_model: cur.default_model || "",
      detected_model: detectedModel,
      probed_count: probed.length,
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
    if (body.default_model !== undefined && !isValidModelInput(body.default_model)) {
      return sendError(res, 400, `非法模型参数: ${String(body.default_model).slice(0, 40)}`, "invalid_model");
    }
    if (body.detected_model !== undefined && !isValidModelInput(body.detected_model)) {
      return sendError(res, 400, `非法模型参数: ${String(body.detected_model).slice(0, 40)}`, "invalid_model");
    }

    const defaultThinking = normalizeThinkingLevel(body.default_thinking ?? "", { strict: true });
    const platform = String(body.platform || "cli").trim() || "cli";
    const spec = findCliSpec(platform) || findCliSpec(key);
    const thinkingLevels =
      body.thinking_levels !== undefined
        ? normalizeThinkingLevelsList(body.thinking_levels)
        : (Array.isArray(spec?.thinking?.levels) ? [...spec.thinking.levels] : []);
    const isLocalHub = Boolean(hubDeviceId && devId === hubDeviceId);
    const detectedModel =
      body.detected_model !== undefined
        ? String(body.detected_model || "").trim()
        : (isLocalHub && spec ? detectDefaultModel(spec.key) : "");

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
      platform,
      summary: String(body.summary || "").trim(),
      skills,
      tools: Array.isArray(body.tools) ? body.tools.map((s) => String(s).trim()).filter(Boolean) : [],
      models: Array.isArray(body.models) ? body.models.map((s) => String(s).trim()).filter(Boolean) : [],
      default_model: String(body.default_model || "").trim(),
      detected_model: detectedModel,
      default_thinking: defaultThinking,
      thinking_levels: thinkingLevels,
      model_flag: String(body.model_flag || "").trim(),
      command,
      resume_command: String(body.resume_command || "").trim(),
      cwd: String(body.cwd || "").trim() || "~",
      timeout_sec: Math.min(Math.max(Number(body.timeout_sec || 600) || 600, 10), 3600),
      approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
      enabled: true,
    };

    if (isLocalHub) {
      const workers = loadWorkersJson(configDir);
      const idx = workers.findIndex((w) => w && w.key === key);
      if (idx >= 0) workers[idx] = { ...workers[idx], ...workerObj };
      else workers.push(workerObj);
      saveWorkersJson(configDir, workers);
      const synced = store.syncDeviceWorkers(devId, workers.map((w) => buildValidatedWorkerSyncEntry(w)), {});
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
    if (workerObj.default_thinking) cliParts.push(`--thinking ${shellQuote(workerObj.default_thinking)}`);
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
    const incomingByKey = new Map(
      (Array.isArray(body.workers) ? body.workers : [])
        .filter((w) => w && w.key)
        .map((w) => [String(w.key), w])
    );
    const workers = isLocalHubDevice
      ? loadWorkersJson(configDir).map((w) => {
          const incoming = incomingByKey.get(String(w.key));
          const incomingErr = incoming?.metadata?.command_error;
          return enrichWorkerSyncEntry(
            w,
            incomingErr !== undefined ? { commandError: incomingErr } : {}
          );
        })
      : Array.isArray(body.workers)
        ? body.workers
        : [];
    const synced = store.syncDeviceWorkers(devId, workers, {
      platform: body.platform,
      os_info: body.os_info,
      transport: body.transport || "longpoll",
      max_concurrent: clampMaxConcurrent(body.max_concurrent, undefined),
    });
    if (!synced) return sendError(res, 404, "设备不存在", "not_found");
    return sendJson(res, 200, {
      ok: true,
      ...synced,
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
    if (waitRes.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return true;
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
