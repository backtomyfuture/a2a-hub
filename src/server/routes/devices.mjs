// 电脑节点、本机执行员扫描与设备长轮询。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KNOWN_CLIS,
  buildValidatedWorkerSyncEntry,
  detectConfiguredModels,
  detectDefaultModel,
  detectDefaultThinking,
  discoverLocalWorkers,
  enrichWorkerSyncEntry,
  expandCliCommandTemplate,
  findCliSpec,
  isT3TrustedFoldersPresent,
  isT3Worker,
  loadWorkersJson,
  loadWorkersJsonCached,
  mergeDiscoveredWorkers,
  probeCliModelCatalog,
  resolveSpecBinary,
  sanitizeSlug,
  saveWorkersJson,
} from "../../core/config.mjs";
import { capabilityFieldsFromSync } from "../../core/capabilities.mjs";
import {
  capabilityCardForWorker,
  isNonEmptyCapabilityCard,
  assertCapabilityDispatch,
} from "../../core/capability-card.mjs";
import { shellQuote } from "../../core/receipt.mjs";
import { collectDeviceControlSignals, normalizePollIdList } from "../../core/broker.mjs";
import { MAX_ROOT_PATH_LEN, WORKSPACE_ROOT_MODES } from "../../core/workspace-edit.mjs";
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

function saveWorkersJsonIfChanged(configDir, workers) {
  const filePath = path.join(configDir, "workers.json");
  const nextJson = JSON.stringify(workers, null, 2);
  let prevJson = "";
  try {
    prevJson = fs.readFileSync(filePath, "utf8").trim();
  } catch {
    prevJson = "";
  }
  if (prevJson === nextJson.trim()) return false;
  saveWorkersJson(configDir, workers);
  return true;
}

// 并发探测本机 Worker 的实时模型目录与配置文件状态；只刷新能力快照，绝不修改 default_model / default_thinking。
async function probeLocalWorkersCapabilities({ store, devId, workers, targetWorkerKey = "", env = process.env }) {
  const list = Array.isArray(workers) ? workers : [];
  const entries = await Promise.all(
    list.map(async (w) => {
      if (!w || !w.key) return null;
      if (targetWorkerKey && w.key !== targetWorkerKey) {
        return buildValidatedWorkerSyncEntry(w, { env, omitCapabilityCard: true });
      }

      const spec = findCliSpec(w.platform || w.key);
      const cmdBin = extractBinFromCommand(w.command);
      const binPath =
        (cmdBin && fs.existsSync(cmdBin) ? cmdBin : "") ||
        (spec ? resolveSpecBinary(spec) : "") ||
        cmdBin ||
        "";
      let probe = null;
      if (spec?.modelsCommand?.length && spec.key !== "t3") {
        probe = await probeCliModelCatalog(spec, binPath);
      }
      const card = capabilityCardForWorker(w, { probe });
      if (!isNonEmptyCapabilityCard(card)) {
        return buildValidatedWorkerSyncEntry(w, { env, omitCapabilityCard: true });
      }
      return buildValidatedWorkerSyncEntry(w, { env, capabilityCard: card });
    })
  );
  return entries.filter(Boolean);
}

const WORKER_PRESETS_TTL_MS = 60_000;
let _workerPresetsCache = { key: "", expiresAt: 0, presets: null };

function computeWorkerPresets() {
  return KNOWN_CLIS.map((spec) => {
    const binPath = resolveSpecBinary(spec) || "";
    const detected = detectDefaultModel(spec.key);
    const configured = detectConfiguredModels(spec.key);
    const binExpr = binPath || spec.bin;
    const models = [
      ...new Set(
        [detected, ...configured, ...(spec.defaultModels || [])]
          .map((x) => String(x || "").trim())
          .filter(Boolean)
      ),
    ];
    return {
      key: spec.key,
      name: spec.name,
      platform: spec.platform,
      summary: spec.summary,
      tools: spec.tools,
      models,
      default_model: "",
      detected_model: detected,
      default_thinking: "",
      detected_thinking: detectDefaultThinking(spec.key),
      thinking_levels: Array.isArray(spec.thinking?.levels) ? [...spec.thinking.levels] : [],
      has_model_probe: Boolean(spec.modelsCommand?.length),
      model_flag: spec.modelFlag,
      cwd: spec.defaultCwd || "",
      // 预设保留可移植的 ~/... 字面量（不在此按 Hub 宿主机家目录展开），避免远端电脑添加预设时被写死成 Hub 路径；
      // 执行端在 discoverLocalWorkers 或 renderWorkerCommand 渲染时再按目标本机环境展开。
      command: expandCliCommandTemplate(spec.command, { bin: binExpr, specKey: spec.key, expandHome: false }),
      resume_command: spec.resumeCommand
        ? expandCliCommandTemplate(spec.resumeCommand, { bin: binExpr, specKey: spec.key, expandHome: false })
        : "",
      timeout_sec: spec.timeoutSec,
      approval_policy: spec.approvalPolicy,
      installed: Boolean(binPath),
    };
  }).sort((a, b) => Number(b.installed) - Number(a.installed));
}

export async function handleDeviceRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, broker, configDir, hubDeviceId, getHubUrl } = ctx;
  const routeEnv = ctx.env || process.env;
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
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const cacheKey = `${process.env.PATH || ""}\0${process.env.HOME || os.homedir()}`;
    const now = Date.now();
    let presets;
    if (!forceRefresh && _workerPresetsCache.presets && _workerPresetsCache.key === cacheKey && now < _workerPresetsCache.expiresAt) {
      presets = _workerPresetsCache.presets;
    } else {
      presets = computeWorkerPresets();
      _workerPresetsCache = { key: cacheKey, expiresAt: now + WORKER_PRESETS_TTL_MS, presets };
    }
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
      // 本机扫描后同步刷新已有 Worker 的实时能力（不覆盖中台 default_model / default_thinking）
      const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers: merged.workers, env: routeEnv });
      if (merged.added.length || merged.updated.length || merged.repaired.length || syncEntries.length || !fs.existsSync(path.join(configDir, "workers.json"))) {
        saveWorkersJsonIfChanged(configDir, merged.workers);
      }
      const synced = store.syncDeviceWorkers(devId, syncEntries, {});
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

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/refresh-capabilities$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");

    const body = await readJsonBody(req);
    const workerKey = String(body.worker_key || body.workerKey || "").trim();
    if (hubDeviceId && devId === hubDeviceId) {
      const workers = loadWorkersJson(configDir);
      if (workerKey && !workers.some((w) => w && w.key === workerKey)) {
        return sendError(res, 404, `Worker 不存在: ${workerKey}`, "worker_not_found");
      }
      const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers, targetWorkerKey: workerKey, env: routeEnv });
      if (workers.length > 0 || fs.existsSync(path.join(configDir, "workers.json"))) {
        saveWorkersJsonIfChanged(configDir, workers);
      }
      const synced = store.syncDeviceWorkers(devId, syncEntries, {});
      return sendJson(res, 200, {
        ok: true,
        local: true,
        queued: false,
        refreshed_count: workerKey ? 1 : syncEntries.length,
        agents: synced?.agents || [],
      });
    }

    broker.requestDeviceRefresh(devId, { workerKey });
    const seq = store.nextSeq();
    broker.publish({
      type: "device.refresh_requested",
      seq,
      deviceId: devId,
      ...(workerKey ? { workerKey } : {}),
    });
    return sendJson(res, 200, {
      ok: true,
      local: false,
      queued: true,
      online: broker.isDeviceOnline(dev),
      ...(workerKey ? { worker_key: workerKey } : {}),
    });
  }

  // 机主在控制台设置某个 Worker 的工作区根目录：Hub 只做基本格式校验并转交，设备本机校验后写入 workers.json。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/([A-Za-z0-9._-]+)\/workspace-root$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, devId, workerKey] = m;
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    const agent = store.getAgent(`${devId}--${workerKey}`);
    if (!agent || agent.device_id !== devId) return sendError(res, 404, `Worker 不存在: ${workerKey}`, "worker_not_found");
    const body = await readJsonBody(req);
    const mode = body.mode;
    const rootPath = typeof body.path === "string" ? body.path : "";
    if (!WORKSPACE_ROOT_MODES.includes(mode)) {
      return sendError(res, 400, "mode 必须是 default / custom / disabled", "invalid_workspace_root");
    }
    if (mode === "custom" && (!rootPath.trim() || rootPath.length > MAX_ROOT_PATH_LEN || /[\x00-\x1f\x7f]/.test(rootPath))) {
      return sendError(res, 400, "自定义目录路径不合法", "invalid_workspace_root");
    }
    if (agent.metadata?.workspace_edit?.remote_edit !== true) {
      return sendError(
        res,
        403,
        "该电脑未开启远程修改工作区根目录：请在该电脑配置目录的 app.env 加入 AH_REMOTE_WORKSPACE_EDIT=1 并重启 ah",
        "remote_edit_disabled"
      );
    }
    if (!broker.isDeviceOnline(dev)) {
      return sendError(res, 409, "设备当前离线，修改未提交，请设备上线后重试", "device_offline");
    }
    const requestId = crypto.randomUUID();
    const root = { mode, ...(mode === "custom" ? { path: rootPath.trim() } : {}) };
    broker.requestWorkspaceApply(devId, { workerKey, root, requestId, operator: actor.kind });
    console.log(`[a2a-hub] 机主修改工作区根目录 device=${devId} worker=${workerKey} request=${requestId} mode=${mode}${root.path ? ` path=${root.path}` : ""}`);
    void ctx.notifier
      ?.sendAlert?.({
        title: "a2a-hub · 机主修改了工作区根目录",
        body: `设备: ${dev.name || devId}\nWorker: ${workerKey}\n模式: ${mode}\n路径: ${root.path || "-"}`,
      })
      .catch(() => {});
    return sendJson(res, 202, { ok: true, pending: true, request_id: requestId });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/([A-Za-z0-9._-]+)\/probe-models$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const [, devId, workerKey] = m;
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    if (!hubDeviceId || devId !== hubDeviceId) {
      // 远端设备通过长轮询信令队列下发刷新，零新连接唤醒远端节点
      broker.requestDeviceRefresh(devId, { workerKey });
      const seq = store.nextSeq();
      broker.publish({ type: "device.refresh_requested", seq, deviceId: devId, workerKey });
      return sendJson(res, 200, {
        ok: true,
        local: false,
        queued: true,
        online: broker.isDeviceOnline(dev),
        worker_key: workerKey,
      });
    }
    const workers = loadWorkersJson(configDir);
    const idx = workers.findIndex((w) => w && w.key === workerKey);
    if (idx < 0) return sendError(res, 404, `Worker 不存在: ${workerKey}`, "worker_not_found");

    const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers, targetWorkerKey: workerKey, env: routeEnv });
    saveWorkersJsonIfChanged(configDir, workers);
    store.syncDeviceWorkers(devId, syncEntries, {});
    const targetEntry = syncEntries.find((e) => e.key === workerKey);
    const updatedAgent = store.getAgent(`${devId}--${workerKey}`);
    return sendJson(res, 200, {
      ok: true,
      local: true,
      worker_key: workerKey,
      models: updatedAgent?.models || targetEntry?.models || [],
      model_catalog: updatedAgent?.model_catalog || targetEntry?.model_catalog || [],
      capabilities_reported: Boolean(updatedAgent?.capabilities_reported),
      default_model: updatedAgent?.default_model || "",
      detected_model: updatedAgent?.detected_model || "",
      detected_thinking: updatedAgent?.metadata?.detected_thinking || "",
      probed_count: targetEntry?.capability_card_included ? targetEntry.model_catalog.length : 0,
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
        : [];
    const isLocalHub = Boolean(hubDeviceId && devId === hubDeviceId);
    const detectedModel =
      body.detected_model !== undefined
        ? String(body.detected_model || "").trim()
        : (isLocalHub && spec ? detectDefaultModel(spec.key) : "");

    const explicitDefaultModel = String(body.default_model || "").trim();
    const workerObj = {
      key,
      name,
      role: body.role === "leader" ? "leader" : "worker",
      platform,
      summary: String(body.summary || "").trim(),
      tools: Array.isArray(body.tools) ? body.tools.map((s) => String(s).trim()).filter(Boolean) : [],
      models: Array.isArray(body.models) ? body.models.map((s) => String(s).trim()).filter(Boolean) : [],
      default_model: explicitDefaultModel,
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
      const localWorkerDisk = {
        ...workerObj,
        // 本机 workers.json 不存默认模型/思考等级偏好，统一由中台 agents 表管理
        default_model: "",
        default_thinking: "",
      };
      // 先在内存中校验新同步卡片与默认模型/思考等级，失败时严禁写 workers.json 或 hub.db
      if (explicitDefaultModel || defaultThinking) {
        const existingAgent = store.getAgent(`${devId}--${key}`);
        const previewEntry = buildValidatedWorkerSyncEntry(localWorkerDisk, { env: routeEnv });
        const cardFields = capabilityFieldsFromSync(previewEntry, {
          platform: localWorkerDisk.platform,
          key,
        });
        const tempAgent = {
          id: `${devId}--${key}`,
          kind: "device-worker",
          device_id: devId,
          worker_key: key,
          name: previewEntry.name || name,
          platform: previewEntry.platform || platform,
          model_catalog: cardFields ? cardFields.model_catalog : (existingAgent?.model_catalog || []),
          detected_model: cardFields ? cardFields.detected_model : (existingAgent?.detected_model || ""),
        };
        try {
          assertCapabilityDispatch(tempAgent, {
            model: explicitDefaultModel,
            thinkingLevel: defaultThinking,
          });
        } catch (err) {
          return sendError(res, err.statusCode || 400, err.message, err.code || "invalid_dispatch");
        }
      }
      const idx = workers.findIndex((w) => w && w.key === key);
      if (idx >= 0) workers[idx] = { ...workers[idx], ...localWorkerDisk };
      else workers.push(localWorkerDisk);
      saveWorkersJson(configDir, workers);
      let synced = store.syncDeviceWorkers(
        devId,
        workers.map((w) => buildValidatedWorkerSyncEntry(w, { env: routeEnv })),
        {}
      );
      if (explicitDefaultModel || defaultThinking) {
        store.updateAgent(`${devId}--${key}`, {
          ...(explicitDefaultModel ? { default_model: explicitDefaultModel } : {}),
          ...(defaultThinking ? { default_thinking: defaultThinking } : {}),
        });
        synced = {
          device: store.getDevice(devId),
          agents: store.listAgents({ device_id: devId }),
        };
      }
      return sendJson(res, 201, {
        ok: true,
        local: true,
        worker: workerObj,
        ...synced,
      });
    }

    // SSOT 边界：远端 workers.json 不承载 default_model / default_thinking，接入命令不拼 --model / --thinking，
    // 避免用户执行后同步到中台被静默忽略。
    const cliParts = [
      "ah workers add",
      `--key ${shellQuote(workerObj.key)}`,
      `--name ${shellQuote(workerObj.name)}`,
      `--command ${shellQuote(workerObj.command)}`,
    ];
    if (workerObj.resume_command) cliParts.push(`--resume ${shellQuote(workerObj.resume_command)}`);
    if (workerObj.cwd && workerObj.cwd !== "~") cliParts.push(`--cwd ${shellQuote(workerObj.cwd)}`);
    if (workerObj.summary) cliParts.push(`--summary ${shellQuote(workerObj.summary)}`);
    if (workerObj.model_flag) cliParts.push(`--model-flag ${shellQuote(workerObj.model_flag)}`);
    if (workerObj.approval_policy !== "never") cliParts.push(`--approval ${shellQuote(workerObj.approval_policy)}`);
    const modelNotice =
      explicitDefaultModel || defaultThinking
        ? "默认模型与思考等级由中台统一管理，远端 Worker 上线后请在 Agent 详情抽屉中设置。"
        : "";

    return sendJson(res, 200, {
      ok: true,
      local: false,
      worker: { ...workerObj, default_model: "", default_thinking: "" },
      cli_command: cliParts.join(" "),
      ...(modelNotice ? { model_notice: modelNotice } : {}),
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/sync$/.exec(pathname);
  if (method === "POST" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权同步其他设备", "forbidden");
    }
    const body = await readJsonBody(req);
    // 安全边界：本机 Hub 设备始终只信磁盘 workers.json（即使文件尚不存在也同步为空，绝不回退信任请求体）
    const isLocalHubDevice = Boolean(hubDeviceId && devId === hubDeviceId);
    let workers;
    if (isLocalHubDevice) {
      // 安全边界：本机 Hub 设备的 Worker 清单与名称/角色/审批策略严格只信磁盘 workers.json，
      // 严禁通过请求体增删本机 Worker 或篡改配置；仅对磁盘已有同 key Worker 合并本机守护进程上报的 command_error 与能力目录。
      const incomingByKey = new Map(
        (Array.isArray(body.workers) ? body.workers : [])
          .filter((w) => w && typeof w === "object" && String(w.key || "").trim())
          .map((w) => [String(w.key).trim(), w])
      );
      const diskWorkers = loadWorkersJsonCached(configDir);
      const hasAnyT3 = diskWorkers.some((w) => isT3Worker(w));
      const t3TrustedPresent = hasAnyT3 ? isT3TrustedFoldersPresent({ env: routeEnv }) : false;
      workers = diskWorkers.map((diskW) => {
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
            env: routeEnv,
            ...errOpt,
            ...wsOpt,
            ...editOpt,
            capabilityCard: {
              detected_model: String(inc.detected_model || "").trim(),
              models: Array.isArray(inc.model_catalog) ? inc.model_catalog : [],
            },
          });
        }
        return enrichWorkerSyncEntry(diskW, { env: routeEnv, ...errOpt, ...wsOpt, ...editOpt, omitCapabilityCard: true });
      });
    } else {
      workers = Array.isArray(body.workers) ? body.workers : [];
    }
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
    const rawTimeout = url.searchParams.get("timeout");
    const timeout = rawTimeout === null || rawTimeout === "" ? 30 : Math.max(0, Number(rawTimeout) || 0);
    const pollMode = url.searchParams.get("mode") === "control_only" ? "control_only" : "full";
    const activeTaskIds = normalizePollIdList(url.searchParams.get("active_task_ids") || "", 64);
    const seenSteerIds = normalizePollIdList(url.searchParams.get("seen_steer_ids") || "", 128);
    const pendingRefresh = broker.consumeDeviceRefresh(devId);
    // 机主在控制台勾选的可信工作区（只含 name）；设备在本机校验并落盘，路径不经过 Hub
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
        activeTaskIds,
        seenSteerIds,
      });
      const hasSignalsNow = hasControlSignalWake(signalsNow);
      if (timeout <= 0 || pendingRefresh || pendingApply.length > 0 || hasSignalsNow) {
        return sendJson(res, 200, {
          ok: true,
          seq: broker.currentSeq(),
          woke: Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
          ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
          paused: true,
          pending_count: 0,
          tasks: [],
          ...refreshFields(pendingRefresh, pendingApply),
          ...controlSignalFields(signalsNow),
        });
      }
      // 暂停状态下仍保持长轮询挂起（最长 15s），避免守护进程收到 200 后毫秒级空转打满 CPU/连接数
      const acPaused = new AbortController();
      const onAbortPaused = () => acPaused.abort();
      req.once("close", onAbortPaused);
      let pausedWait;
      try {
        pausedWait = await broker.waitForChange({
          scope: pollMode === "control_only" ? "device_control" : "device",
          sinceSeq: pollMode === "control_only" ? (since > 0 ? since : broker.currentSeq()) : broker.currentSeq(),
          timeoutSec: Math.min(timeout, 15),
          deviceId: dev.id,
          agentIds: pausedAllIds,
          signal: acPaused.signal,
        });
      } finally {
        req.off("close", onAbortPaused);
      }
      if (pausedWait.aborted || acPaused.signal.aborted || res.destroyed || res.writableEnded) return true;
      store.touchDeviceSeen(devId);
      const freshDev = store.getDevice(devId);
      const refreshAfterPause = broker.consumeDeviceRefresh(devId);
      const applyAfterPause = broker.consumeWorkspaceApply(devId);
      const pausedAgentsAfter = store.listAgents({ device_id: devId });
      const signalsAfterPause = collectDeviceControlSignals({
        store,
        deviceId: devId,
        agentIds: pausedAgentsAfter.map((a) => a.id),
        activeTaskIds,
        seenSteerIds,
      });
      if (!freshDev || !freshDev.enabled || pollMode === "control_only") {
        return sendJson(res, 200, {
          ok: true,
          seq: pausedWait.seq || broker.currentSeq(),
          woke: Boolean(refreshAfterPause) || applyAfterPause.length > 0 || hasControlSignalWake(signalsAfterPause),
          ...(pollMode === "control_only" ? { mode: "control_only" } : {}),
          paused: !freshDev || !freshDev.enabled,
          pending_count: 0,
          tasks: [],
          ...refreshFields(refreshAfterPause, applyAfterPause),
          ...controlSignalFields(signalsAfterPause),
        });
      }
      const resumedEnabledIds = pausedAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
      const resumedTasks = resumedEnabledIds.length
        ? store.listTasks({ to_agent_ids: resumedEnabledIds, state: "submitted", order: "asc", limit: 50 })
        : [];
      return sendJson(res, 200, {
        ok: true,
        seq: pausedWait.seq || broker.currentSeq(),
        woke: resumedTasks.length > 0 || Boolean(refreshAfterPause) || applyAfterPause.length > 0 || hasControlSignalWake(signalsAfterPause),
        paused: false,
        pending_count: resumedTasks.length,
        tasks: resumedTasks,
        ...refreshFields(refreshAfterPause, applyAfterPause),
        ...controlSignalFields(signalsAfterPause),
      });
    }

    const devAgents = store.listAgents({ device_id: devId });
    const allIds = devAgents.map((a) => a.id);
    const signalsNow = collectDeviceControlSignals({
      store,
      deviceId: devId,
      agentIds: allIds,
      activeTaskIds,
      seenSteerIds,
    });
    const hasSignalsNow = hasControlSignalWake(signalsNow);

    if (pollMode === "control_only") {
      if (pendingRefresh || pendingApply.length > 0 || hasSignalsNow || timeout <= 0) {
        return sendJson(res, 200, {
          ok: true,
          seq: broker.currentSeq(),
          woke: Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
          mode: "control_only",
          pending_count: 0,
          tasks: [],
          ...refreshFields(pendingRefresh, pendingApply),
          ...controlSignalFields(signalsNow),
        });
      }
      const acControl = new AbortController();
      const onAbortControl = () => acControl.abort();
      req.once("close", onAbortControl);
      let controlWait;
      try {
        controlWait = await broker.waitForChange({
          scope: "device_control",
          sinceSeq: since > 0 ? since : broker.currentSeq(),
          timeoutSec: timeout,
          deviceId: devId,
          agentIds: allIds,
          signal: acControl.signal,
        });
      } finally {
        req.off("close", onAbortControl);
      }
      if (controlWait.aborted || acControl.signal.aborted || res.destroyed || res.writableEnded) return true;
      store.touchDeviceSeen(devId);
      const refreshAfter = broker.consumeDeviceRefresh(devId);
      const applyAfter = broker.consumeWorkspaceApply(devId);
      const devAgentsAfter = store.listAgents({ device_id: devId });
      const signalsAfter = collectDeviceControlSignals({
        store,
        deviceId: devId,
        agentIds: devAgentsAfter.map((a) => a.id),
        activeTaskIds,
        seenSteerIds,
      });
      return sendJson(res, 200, {
        ok: true,
        ...controlWait,
        mode: "control_only",
        pending_count: 0,
        tasks: [],
        ...refreshFields(refreshAfter, applyAfter),
        ...controlSignalFields(signalsAfter),
      });
    }

    const enabledIds = devAgents.filter((a) => a.enabled).map((a) => a.id);
    const pendingNow = enabledIds.length
      ? store.listTasks({ to_agent_ids: enabledIds, state: "submitted", order: "asc", limit: 50 })
      : [];
    if (pendingNow.length > 0 || pendingRefresh || pendingApply.length > 0 || hasSignalsNow || timeout <= 0) {
      return sendJson(res, 200, {
        ok: true,
        seq: broker.currentSeq(),
        woke: pendingNow.length > 0 || Boolean(pendingRefresh) || pendingApply.length > 0 || hasSignalsNow,
        pending_count: pendingNow.length,
        tasks: pendingNow,
        ...refreshFields(pendingRefresh, pendingApply),
        ...controlSignalFields(signalsNow),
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
      activeTaskIds,
      seenSteerIds,
    });
    return sendJson(res, 200, {
      ok: true,
      ...waitRes,
      pending_count: tasksAfter.length,
      tasks: tasksAfter,
      ...refreshFields(refreshAfter, applyAfter),
      ...controlSignalFields(signalsAfter),
    });
  }
  return false;
}
