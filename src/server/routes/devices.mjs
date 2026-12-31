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
  expandCliCommandTemplate,
  loadWorkersJson,
  resolveWorkerCliSpec,
  mergeDiscoveredWorkers,
  probeCliModelCatalog,
  resolveSpecBinary,
  sanitizeSlug,
  saveWorkersJson,
  isT3Worker,
  whichBinary,
} from "../../core/config.mjs";
import { resolveTranscriptExcerptsSource } from "../../core/cli-catalog.mjs";
import { resolveEffectiveCliEnv } from "../../core/node-config.mjs";
import { inspectT3McpStatus } from "../../core/t3-mcp-auth.mjs";
import { capabilityFieldsFromSync } from "../../core/capabilities.mjs";
import {
  CATALOG_MODES,
  capabilityCardForWorker,
  isExplicitCapabilityCard,
  assertCapabilityDispatch,
  resolveAgentCatalogMode,
  resolveCliThinkingFallbackLevels,
} from "../../core/capability-card.mjs";
import {
  sanitizeDoctorReport,
  sanitizeSettingsApplyResult,
  validateRemoteDeviceSettingsPatch,
} from "../../core/device-settings.mjs";
import { pollDeviceState, resolveDeviceSyncWorkers } from "../../core/device-sync.mjs";
import { shellQuote } from "../../core/receipt.mjs";
import {
  normalizeScriptApprovalPolicy,
  normalizeScriptOutputMode,
  normalizeWorkerKind,
  parseScriptBaseCommand,
  VALID_SCRIPT_OUTPUT_MODES,
} from "../../core/script-worker.mjs";
import { validateImessageTarget } from "../../core/wake-channels.mjs";
import { MAX_ROOT_PATH_LEN, WORKSPACE_ROOT_MODES } from "../../core/workspace-edit.mjs";
import { buildDeviceJoinCommands } from "../../templates/index.mjs";
import { isEnLocale, resolveRequestLocale } from "../../core/i18n.mjs";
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
function t3McpSyncOpt(worker, { configDir, env, homeDir } = {}) {
  if (!isT3Worker(worker) || !configDir) return {};
  return { t3McpStatus: inspectT3McpStatus({ configDir, env, homeDir, worker }) };
}

async function probeLocalWorkersCapabilities({
  store,
  devId,
  workers,
  targetWorkerKey = "",
  env = process.env,
  homeDir = os.homedir(),
  configDir = "",
}) {
  const list = Array.isArray(workers) ? workers : [];
  const entries = await Promise.all(
    list.map(async (w) => {
      if (!w || !w.key) return null;
      const t3Opt = t3McpSyncOpt(w, { configDir, env, homeDir });
      if (targetWorkerKey && w.key !== targetWorkerKey) {
        return buildValidatedWorkerSyncEntry(w, { env, omitCapabilityCard: true, ...t3Opt });
      }

      const spec = resolveWorkerCliSpec(w);
      const cmdBin = extractBinFromCommand(w.command);
      const binPath =
        (cmdBin && fs.existsSync(cmdBin) ? cmdBin : "") ||
        (spec ? resolveSpecBinary(spec, (name) => whichBinary(name, { env, homeDir })) : "") ||
        cmdBin ||
        "";
      let probe = null;
      if (spec?.modelsCommand?.length && spec.key !== "t3") {
        probe = await probeCliModelCatalog(spec, binPath, { env, homeDir });
      }
      const card = capabilityCardForWorker(w, { homeDir, env, probe });
      if (!isExplicitCapabilityCard(card, { isT3: isT3Worker(w) })) {
        return buildValidatedWorkerSyncEntry(w, { homeDir, env, omitCapabilityCard: true, ...t3Opt });
      }
      return buildValidatedWorkerSyncEntry(w, { homeDir, env, capabilityCard: card, ...t3Opt });
    })
  );
  return entries.filter(Boolean);
}

const WORKER_PRESETS_TTL_MS = 60_000;
let _workerPresetsCache = { key: "", expiresAt: 0, presets: null };

function computeWorkerPresets({ env = process.env, homeDir = os.homedir() } = {}) {
  return KNOWN_CLIS.map((spec) => {
    const binPath = resolveSpecBinary(spec, (name) => whichBinary(name, { env, homeDir })) || "";
    const detected = detectDefaultModel(spec.key, homeDir, env);
    const configured = detectConfiguredModels(spec.key, homeDir, env);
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
      detected_thinking: detectDefaultThinking(spec.key, homeDir, env),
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

const CLI_SUMMARY_EN = Object.freeze({
  claude: "Local Anthropic Claude Code coding & repository CLI",
  codex: "Local OpenAI Codex non-interactive coding & test CLI",
  opencode: "Local multi-model OpenCode coding & task CLI",
  gemini: "Local Google Gemini terminal agent & search CLI",
  aider: "Local Aider AI Git pair-programming CLI",
  goose: "Local Goose open-source engineering automation CLI",
  amp: "Local Sourcegraph Amp autonomous coding CLI",
  droid: "Local Factory Droid multi-step engineering CLI",
  agy: "Local Google Antigravity terminal & multimodal agent CLI",
  grok: "Local xAI Grok Build coding & live-search CLI",
  cursor: "Local Cursor Agent CLI for code editing & terminal tasks",
  codebuddy: "Local Tencent CodeBuddy Code multi-model development CLI",
  cli: "Local CodeBuddy Code Enterprise (cli) development CLI",
  copilot: "Local GitHub Copilot terminal coding & repo CLI",
  qwen: "Local Alibaba Qwen Code terminal coding CLI",
  kimi: "Local Moonshot Kimi Code terminal agent CLI",
  kiro: "Local AWS Kiro spec-driven development & cloud CLI",
  cline: "Local Cline autonomous multi-model coding CLI",
  kilo: "Local Kilo Code open-source multi-model coding CLI",
  auggie: "Local Augment Code context engine & codebase analysis CLI",
  vibe: "Local Mistral Vibe Devstral lightweight coding CLI",
  crush: "Local Charmbracelet Crush terminal multi-model CLI",
  pi: "Local Pi minimal extensible terminal coding agent CLI",
  devin: "Local Cognition Devin autonomous software engineering CLI",
  openhands: "Local OpenHands open-source end-to-end coding CLI",
  iflow: "Local iFlow terminal engineering & automation CLI",
  qoder: "Local Qoder autonomous terminal coding & repo review CLI",
  t3: "Local multi-agent orchestration worker (T3 Code CLI) for complex local decomposition; requires T3 Code desktop or server online",
});

function localizeWorkerPresets(presets, locale) {
  if (!isEnLocale(locale)) return presets;
  return (presets || []).map((p) => ({
    ...p,
    name: p.key === "cli" ? "CodeBuddy Code (Enterprise)" : p.name,
    summary: CLI_SUMMARY_EN[p.key] || p.summary,
  }));
}

export async function handleDeviceRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, broker, wakeChannels, configDir, hubDeviceId, getHubUrl, hosted = false } = ctx;
  // 仅从 app.env 动态叠加白名单目录键（CODEX_HOME / T3CODE_HOME），显式进程/注入环境优先，绝不把其余 app.env 密钥传入探测或执行子进程。
  // 托管模式下严禁触碰宿主机环境变量或路径探测。
  const cliEnv = hosted ? {} : resolveEffectiveCliEnv(configDir, ctx.processEnv || ctx.env || process.env);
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
    if (hosted) {
      return sendError(res, 403, "托管模式下不支持直接签发设备长期令牌，请通过配对流程接入", "hosted_pairing_required");
    }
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
      const childAgentIds = store.listAgents({ device_id: devId }).map((a) => a.id);
      const ok = store.deleteDevice(devId);
      if (!ok) return sendError(res, 404, "设备不存在", "not_found");
      broker.deleteDeviceCapabilities?.(devId, { agentIds: childAgentIds });
      return sendJson(res, 200, { ok: true });
    }
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/rotate-token$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(res, 403, "托管模式下不支持轮换设备长期令牌，请撤销后重新配对", "hosted_token_rotation_disabled");
    }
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
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用宿主机工具预设扫描", "hosted_feature_disabled");
    }
    const reqLocale = resolveRequestLocale(req, { url, env: ctx.env, configDir, processEnv: ctx.processEnv });
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const cacheKey = `${configDir || ""}\0${cliEnv.PATH || process.env.PATH || ""}\0${cliEnv.HOME || os.homedir()}\0${cliEnv.CODEX_HOME || ""}\0${cliEnv.T3CODE_HOME || ""}`;
    const now = Date.now();
    let presets;
    if (!forceRefresh && _workerPresetsCache.presets && _workerPresetsCache.key === cacheKey && now < _workerPresetsCache.expiresAt) {
      presets = _workerPresetsCache.presets;
    } else {
      presets = computeWorkerPresets({ env: cliEnv, homeDir: os.homedir() });
      _workerPresetsCache = { key: cacheKey, expiresAt: now + WORKER_PRESETS_TTL_MS, presets };
    }
    return sendJson(res, 200, { ok: true, presets: localizeWorkerPresets(presets, reqLocale) });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/scan$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用本机执行器扫描", "hosted_feature_disabled");
    }
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");

    const body = await readJsonBody(req);
    if (hubDeviceId && devId === hubDeviceId) {
      const discovered = discoverLocalWorkers({ env: cliEnv });
      const existing = loadWorkersJson(configDir);
      const merged = mergeDiscoveredWorkers(existing, discovered, { force: Boolean(body.force), repairBroken: true });
      const shouldWrite = Boolean(
        merged.added.length ||
        merged.updated.length ||
        merged.repaired.length ||
        merged.workers.length ||
        !fs.existsSync(path.join(configDir, "workers.json"))
      );
      if (shouldWrite) {
        saveWorkersJsonIfChanged(configDir, merged.workers);
      }
      // 优先复用内嵌 DeviceDaemon 的刷新机制，确保本机内存能力卡与 hub.db 同步一致；无内嵌 daemon 时走直写回退。
      let synced = null;
      if (typeof ctx.refreshLocalCapabilities === "function") {
        const refreshed = await ctx.refreshLocalCapabilities({ reason: "workers_changed", forceSync: true });
        synced = refreshed?.synced || { device: store.getDevice(devId), agents: store.listAgents({ device_id: devId }) };
      } else {
        const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers: merged.workers, env: cliEnv, configDir });
        synced = store.syncDeviceWorkers(devId, syncEntries, {});
      }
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
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用 CLI 能力刷新入口", "hosted_feature_disabled");
    }
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");

    const body = await readJsonBody(req);
    const workerKey = String(body.worker_key || body.workerKey || "").trim();
    if (!hosted && hubDeviceId && devId === hubDeviceId) {
      const workers = loadWorkersJson(configDir);
      if (workerKey && !workers.some((w) => w && w.key === workerKey)) {
        return sendError(res, 404, `Worker 不存在: ${workerKey}`, "worker_not_found");
      }
      let agents = [];
      let refreshedCount = 0;
      if (typeof ctx.refreshLocalCapabilities === "function") {
        const refreshed = await ctx.refreshLocalCapabilities({ reason: "manual", forceSync: true, workerKey });
        agents = refreshed?.synced?.agents || store.listAgents({ device_id: devId });
        refreshedCount = workerKey ? 1 : workers.filter((w) => w && w.key).length;
      } else {
        const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers, targetWorkerKey: workerKey, env: cliEnv, configDir });
        if (workers.length > 0 || fs.existsSync(path.join(configDir, "workers.json"))) {
          saveWorkersJsonIfChanged(configDir, workers);
        }
        const synced = store.syncDeviceWorkers(devId, syncEntries, {});
        agents = synced?.agents || [];
        refreshedCount = workerKey ? 1 : syncEntries.length;
      }
      return sendJson(res, 200, {
        ok: true,
        local: true,
        queued: false,
        refreshed_count: refreshedCount,
        agents,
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
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用远程工作区根目录设置", "hosted_feature_disabled");
    }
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
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用本机模型探测入口", "hosted_feature_disabled");
    }
    const [, devId, workerKey] = m;
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    if (hosted || !hubDeviceId || devId !== hubDeviceId) {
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

    let targetEntry = null;
    let cardSnapshot = null;
    if (typeof ctx.refreshLocalCapabilities === "function") {
      const refreshed = await ctx.refreshLocalCapabilities({ reason: "manual", forceSync: true, workerKey });
      cardSnapshot = refreshed?.cards?.get?.(workerKey) || null;
    } else {
      const syncEntries = await probeLocalWorkersCapabilities({ store, devId, workers, targetWorkerKey: workerKey, env: cliEnv, configDir });
      saveWorkersJsonIfChanged(configDir, workers);
      store.syncDeviceWorkers(devId, syncEntries, {});
      targetEntry = syncEntries.find((e) => e.key === workerKey) || null;
    }
    const updatedAgent = store.getAgent(`${devId}--${workerKey}`);
    const agentCatalog = Array.isArray(updatedAgent?.model_catalog) ? updatedAgent.model_catalog : [];
    const targetCatalog = Array.isArray(targetEntry?.model_catalog) ? targetEntry.model_catalog : agentCatalog;
    const probedCount = cardSnapshot
      ? (cardSnapshot.included ? cardSnapshot.count : 0)
      : (targetEntry?.capability_card_included ? targetCatalog.length : 0);
    const probedMode = resolveAgentCatalogMode(updatedAgent);
    const cliThinkingLevels =
      probedMode === CATALOG_MODES.SUGGESTED && updatedAgent
        ? resolveCliThinkingFallbackLevels(updatedAgent)
        : [];
    const storedThinkingLevels = Array.isArray(updatedAgent?.thinking_levels) ? updatedAgent.thinking_levels : [];
    const defaultModel = updatedAgent?.default_model || "";
    const catalogIds = agentCatalog.map((entry) => String(entry?.id || "").trim()).filter(Boolean);
    const defaultModelInvalid = Boolean(
      probedMode !== CATALOG_MODES.SUGGESTED && defaultModel && catalogIds.length > 0 && !catalogIds.includes(defaultModel)
    );
    return sendJson(res, 200, {
      ok: true,
      local: true,
      worker_key: workerKey,
      models: updatedAgent?.models || targetEntry?.models || [],
      model_catalog: updatedAgent?.model_catalog || targetCatalog,
      capabilities_reported: Boolean(updatedAgent?.capabilities_reported),
      catalog_mode: probedMode,
      default_model: defaultModel,
      default_model_invalid: defaultModelInvalid,
      detected_model: updatedAgent?.detected_model || "",
      detected_thinking: updatedAgent?.metadata?.detected_thinking || "",
      thinking_levels: storedThinkingLevels,
      thinking_supported: storedThinkingLevels.length > 0 || cliThinkingLevels.length > 0,
      ...(cliThinkingLevels.length > 0 ? { cli_thinking_levels: cliThinkingLevels } : {}),
      probed_count: probedCount,
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用通过中台直接添加本机或命令行执行器", "hosted_feature_disabled");
    }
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

    const workerKind = normalizeWorkerKind(body.kind ?? body.worker_kind ?? "");
    const isScript = workerKind === "script";
    const isLocalHub = Boolean(hubDeviceId && devId === hubDeviceId);
    if (isScript && !isLocalHub) {
      return sendError(
        res,
        400,
        "远端电脑的快捷命令请在对应电脑的 ~/.a2a-hub/workers.json 中配置 kind: \"script\"（支持可选 args_schema 与 output_mode: json|text）",
        "remote_script_edit_workers_json"
      );
    }
    const rawOutMode = String(body.output_mode || "").trim().toLowerCase();
    if (rawOutMode && !VALID_SCRIPT_OUTPUT_MODES.has(rawOutMode)) {
      return sendError(res, 400, "output_mode 仅支持 json / text", "invalid_output_mode");
    }
    const outputMode = isScript ? normalizeScriptOutputMode(rawOutMode) : "";
    if (isScript) {
      try {
        parseScriptBaseCommand(command, { homeDir: os.homedir(), platform: process.platform });
      } catch (err) {
        return sendError(res, err.statusCode || 400, err.message, err.code || "invalid_script_command");
      }
    }
    let approvalPolicy = "never";
    if (isScript) {
      try {
        approvalPolicy = normalizeScriptApprovalPolicy(body.approval_policy, { strict: true, allowEmpty: true });
      } catch (err) {
        return sendError(res, err.statusCode || 400, err.message, err.code || "invalid_approval_policy");
      }
    } else {
      approvalPolicy = ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never";
    }
    const defaultThinking = isScript ? "" : normalizeThinkingLevel(body.default_thinking ?? "", { strict: true });
    const platform = isScript ? "script" : (String(body.platform || "cli").trim() || "cli");
    const spec = isScript ? null : resolveWorkerCliSpec({ key, platform });
    const thinkingLevels =
      !isScript && body.thinking_levels !== undefined
        ? normalizeThinkingLevelsList(body.thinking_levels)
        : [];
    const detectedModel = isScript
      ? ""
      : body.detected_model !== undefined
        ? String(body.detected_model || "").trim()
        : (isLocalHub && spec ? detectDefaultModel(spec.key, os.homedir(), cliEnv) : "");

    const explicitDefaultModel = isScript ? "" : String(body.default_model || "").trim();
    const workerObj = {
      key,
      name,
      ...(isScript ? { kind: "script", output_mode: outputMode } : {}),
      role: isScript ? "worker" : (body.role === "leader" ? "leader" : "worker"),
      platform,
      summary: String(body.summary || "").trim(),
      tools: Array.isArray(body.tools) ? body.tools.map((s) => String(s).trim()).filter(Boolean) : [],
      models: isScript ? [] : (Array.isArray(body.models) ? body.models.map((s) => String(s).trim()).filter(Boolean) : []),
      default_model: explicitDefaultModel,
      detected_model: detectedModel,
      default_thinking: defaultThinking,
      thinking_levels: thinkingLevels,
      model_flag: isScript ? "" : String(body.model_flag || "").trim(),
      command,
      resume_command: isScript ? "" : String(body.resume_command || "").trim(),
      cwd: String(body.cwd || "").trim() || "~",
      timeout_sec: Math.min(Math.max(Number(body.timeout_sec || (isScript ? 120 : 600)) || (isScript ? 120 : 600), 10), 3600),
      approval_policy: approvalPolicy,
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
      // 先在内存中构造同步条目并校验默认模型/思考等级，失败时严禁写 workers.json 或 hub.db；
      // 首次 Codex 建档且缓存暂不可读时，预检与实际 sync 统一持久化同一明确空建议卡。
      let reusedPreviewEntry = null;
      if (explicitDefaultModel || defaultThinking || spec?.key === "codex") {
        const existingAgent = store.getAgent(`${devId}--${key}`);
        const diskIsT3 = isT3Worker(localWorkerDisk);
        const hasExistingCard = Boolean(
          existingAgent &&
            ((Array.isArray(existingAgent.model_catalog) && existingAgent.model_catalog.length > 0) ||
              (Array.isArray(existingAgent.models) && existingAgent.models.length > 0) ||
              existingAgent.detected_model ||
              resolveAgentCatalogMode(existingAgent))
        );
        let previewCard = null;
        let omitCard = false;
        if (diskIsT3) {
          previewCard = capabilityCardForWorker(localWorkerDisk, { env: cliEnv });
        } else if (spec?.key === "codex") {
          previewCard = capabilityCardForWorker(localWorkerDisk, { env: cliEnv });
          if (!previewCard) {
            if (!hasExistingCard) {
              previewCard = {
                detected_model: "",
                models: [],
                catalog_mode: CATALOG_MODES.SUGGESTED,
              };
            } else {
              // 已有快照遇暂时读取失败必须省略能力卡，绝不覆盖旧卡与模式。
              omitCard = true;
            }
          }
        }
        const previewEntry = buildValidatedWorkerSyncEntry(localWorkerDisk, {
          env: cliEnv,
          ...(isExplicitCapabilityCard(previewCard, { isT3: diskIsT3 })
            ? { capabilityCard: previewCard }
            : omitCard
              ? { omitCapabilityCard: true }
              : {}),
          ...t3McpSyncOpt(localWorkerDisk, { configDir, env: cliEnv }),
        });
        reusedPreviewEntry = previewEntry;
        if (explicitDefaultModel || defaultThinking) {
          const cardFields = capabilityFieldsFromSync(previewEntry, {
            platform: localWorkerDisk.platform,
            key,
          });
          const tempMeta = { ...(existingAgent?.metadata || {}) };
          if (cardFields) {
            if (cardFields.catalog_mode) tempMeta.catalog_mode = cardFields.catalog_mode;
            else delete tempMeta.catalog_mode;
          }
          const tempAgent = {
            id: `${devId}--${key}`,
            kind: "device-worker",
            device_id: devId,
            worker_key: key,
            name: previewEntry.name || name,
            platform: previewEntry.platform || platform,
            model_catalog: cardFields ? cardFields.model_catalog : (existingAgent?.model_catalog || []),
            detected_model: cardFields ? cardFields.detected_model : (existingAgent?.detected_model || ""),
            metadata: tempMeta,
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
      }
      const idx = workers.findIndex((w) => w && w.key === key);
      if (idx >= 0) workers[idx] = { ...workers[idx], ...localWorkerDisk };
      else workers.push(localWorkerDisk);
      saveWorkersJson(configDir, workers);
      let synced = store.syncDeviceWorkers(
        devId,
        workers.map((w) =>
          reusedPreviewEntry && w?.key === key
            ? reusedPreviewEntry
            : buildValidatedWorkerSyncEntry(w, { env: cliEnv, ...t3McpSyncOpt(w, { configDir, env: cliEnv }) })
        ),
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
    const isLocalHubDevice = Boolean(!hosted && hubDeviceId && devId === hubDeviceId);
    const workers = resolveDeviceSyncWorkers({
      isLocalHubDevice,
      incomingWorkers: body.workers,
      configDir,
      env: cliEnv,
    });
    const synced = store.syncDeviceWorkers(devId, workers, {
      platform: body.platform,
      os_info: body.os_info,
      transport: body.transport || "longpoll",
      max_concurrent: clampMaxConcurrent(body.max_concurrent, undefined),
    });
    if (!synced) return sendError(res, 404, "设备不存在", "not_found");
    if (typeof broker.setDeviceCapabilities === "function") {
      broker.setDeviceCapabilities(
        devId,
        body.capabilities && typeof body.capabilities === "object" ? body.capabilities : {}
      );
    }
    return sendJson(res, 200, {
      ok: true,
      ...synced,
      hub_capabilities: { catalog_mode: true, replay_guard: true },
    });
  }

  // 机主在控制台下发远程设备设置（iMessage 开关/白名单、已有 Worker 启停）：
  // 安全边界：强制 requireOwner，且仅转发白名单字段；设备侧执行前还会二次核验本地开关与载荷。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/settings$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用远程设备设置", "hosted_feature_disabled");
    }
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    const body = await readJsonBody(req);
    const validated = validateRemoteDeviceSettingsPatch(body);
    if (!validated.ok) {
      return sendError(res, 400, validated.error, validated.code || "invalid_settings_patch");
    }
    if (validated.patch.worker_enabled) {
      const wk = validated.patch.worker_enabled.worker_key;
      const agent = store.getAgent(`${devId}--${wk}`);
      if (!agent || agent.device_id !== devId) {
        return sendError(res, 404, `Worker 不存在: ${wk}`, "worker_not_found");
      }
    }
    if (validated.patch.worker_transcript_excerpts) {
      const wk = validated.patch.worker_transcript_excerpts.worker_key;
      const agent = store.getAgent(`${devId}--${wk}`);
      if (!agent || agent.device_id !== devId) {
        return sendError(res, 404, `Worker 不存在: ${wk}`, "worker_not_found");
      }
      const caps = broker.getDeviceCapabilities?.(devId) || null;
      const targetSource = resolveTranscriptExcerptsSource({
        key: wk,
        worker_key: wk,
        platform: agent.platform,
        type: agent.metadata?.worker_kind,
      });
      if (caps?.remote_settings_enabled === true) {
        const supportsToggle = caps?.supports_worker_transcript_toggle === true;
        const supportsSource =
          targetSource === "t3" ||
          !targetSource ||
          (Array.isArray(caps?.transcript_excerpts_sources) && caps.transcript_excerpts_sources.includes(targetSource));
        if (!supportsToggle || !supportsSource) {
          return sendError(
            res,
            409,
            "该电脑客户端版本较旧，不支持远程修改该助手的执行过程留痕开关，请先在该电脑运行 ah update 升级",
            "device_upgrade_required"
          );
        }
      }
    }
    const caps = broker.getDeviceCapabilities?.(devId) || null;
    if (caps?.remote_settings_enabled !== true) {
      return sendError(
        res,
        403,
        "该电脑未开启远程设备设置开关：请在该电脑配置目录的 app.env 加入 AH_REMOTE_DEVICE_SETTINGS=1（无需重启，下轮巡检即生效）",
        "remote_settings_disabled"
      );
    }
    if (validated.patch.worker_transcript_excerpts && caps?.supports_worker_transcript_toggle !== true) {
      return sendError(
        res,
        409,
        "该电脑客户端版本较旧，不支持远程修改执行过程留痕开关，请先在该电脑运行 ah update 升级",
        "device_upgrade_required"
      );
    }
    if (!broker.isDeviceOnline(dev)) {
      return sendError(res, 409, "设备当前离线，修改未提交，请设备上线后重试", "device_offline");
    }
    const requestId = crypto.randomUUID();
    broker.requestDeviceSettingsApply(devId, { requestId, patch: validated.patch, operator: actor.kind });
    const changedFields = [];
    if (validated.patch.imessage) {
      const parts = [];
      if (validated.patch.imessage.enabled !== undefined) parts.push(`enabled=${validated.patch.imessage.enabled}`);
      if (validated.patch.imessage.targets !== undefined) parts.push(`targets_count=${validated.patch.imessage.targets.length}`);
      changedFields.push(`imessage(${parts.join(",")})`);
    }
    if (validated.patch.worker_enabled) {
      changedFields.push(`worker_enabled(${validated.patch.worker_enabled.worker_key}=${validated.patch.worker_enabled.enabled})`);
    }
    if (validated.patch.worker_transcript_excerpts) {
      changedFields.push(`worker_transcript_excerpts(${validated.patch.worker_transcript_excerpts.worker_key}=${validated.patch.worker_transcript_excerpts.enabled})`);
    }
    console.log(`[a2a-hub] 机主下发远程设备设置 device=${devId} request=${requestId} changes=${changedFields.join("; ")}`);
    void ctx.notifier
      ?.sendAlert?.({
        title: "a2a-hub · 机主修改了设备设置",
        body: `设备: ${dev.name || devId}\n变更: ${changedFields.join("；")}`,
      })
      .catch(() => {});
    return sendJson(res, 202, { ok: true, pending: true, request_id: requestId });
  }

  // 设备回传远程设置执行结果：严格校验调用方身份防跨设备冒充。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/settings-results$/.exec(pathname);
  if (method === "POST" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权上报其他设备设置结果", "forbidden");
    }
    if (!store.getDevice(devId)) return sendError(res, 404, "设备不存在", "not_found");
    const body = await readJsonBody(req);
    const sanitized = sanitizeSettingsApplyResult(body || {});
    broker.setDeviceSettingsResult?.(devId, sanitized);
    if (sanitized && typeof broker.consumeConfirmedWorkerEnabled === "function") {
      const confirmed = broker.consumeConfirmedWorkerEnabled(devId, sanitized.request_id, { ok: sanitized.ok });
      if (confirmed) {
        const agentId = `${devId}--${confirmed.worker_key}`;
        if (store.getAgent(agentId)) {
          store.updateAgent(agentId, { enabled: confirmed.enabled });
        }
      }
    }
    const seq = store.nextSeq();
    broker.publish({
      type: "device.settings_applied",
      seq,
      deviceId: devId,
      requestId: sanitized.request_id,
      ok: sanitized.ok,
      code: sanitized.code,
    });
    return sendJson(res, 200, { ok: true, result: sanitized });
  }

  // 机主在控制台测试某台 Mac 设备的 iMessage 通道连通性（强制 requireOwner）。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/imessage-test$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用 iMessage 提醒通道", "hosted_feature_disabled");
    }
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    const body = await readJsonBody(req);
    const caps = broker.getDeviceCapabilities?.(devId) || null;
    const target = String(body.target || "").trim() || String(caps?.imessage_config?.targets?.[0] || "").trim();
    const targetCheck = validateImessageTarget(target);
    if (!targetCheck.ok) {
      return sendError(res, 400, targetCheck.error, targetCheck.code || "invalid_wake_target");
    }
    if (!wakeChannels || typeof wakeChannels.testDeviceImessageWake !== "function") {
      return sendError(res, 503, "当前 Hub 未启用提醒调度器", "wake_scheduler_unavailable");
    }
    const result = await wakeChannels.testDeviceImessageWake(devId, targetCheck.target);
    const ok = Boolean(result?.ok);
    return sendJson(res, ok ? 200 : 400, {
      ok,
      ...(ok
        ? {}
        : {
            message: result?.error || result?.error_code || "测试提醒失败",
            error: result?.error_code || "imessage_test_failed",
            error_code: result?.error_code || "imessage_test_failed",
          }),
      result,
    });
  }

  // 机主触发设备即时刷新脱敏 doctor 自检报告（强制 requireOwner）或查看明细（仅机主可见）。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/doctor$/.exec(pathname);
  if (m) {
    if (!requireOwner(res, actor)) return true;
    const devId = m[1];
    const dev = store.getDevice(devId);
    if (!dev) return sendError(res, 404, "设备不存在", "not_found");
    if (method === "GET") {
      const report = broker.getDeviceDoctorReport?.(devId) || null;
      return sendJson(res, 200, {
        ok: true,
        device_id: devId,
        online: broker.isDeviceOnline(dev),
        report,
      });
    }
    if (method === "POST") {
      if (!broker.isDeviceOnline(dev)) {
        return sendError(res, 409, "设备当前离线，无法触发自检，请设备上线后重试", "device_offline");
      }
      const requestId = crypto.randomUUID();
      broker.requestDeviceDoctor?.(devId, { requestId, operator: actor.kind });
      return sendJson(res, 202, { ok: true, pending: true, request_id: requestId });
    }
  }

  // 设备上报脱敏 doctor 自检报告：严格校验身份，Hub 侧再次脱敏截断后存入内存 Map。
  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/doctor-report$/.exec(pathname);
  if (method === "POST" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权上报其他设备自检报告", "forbidden");
    }
    if (!store.getDevice(devId)) return sendError(res, 404, "设备不存在", "not_found");
    const body = await readJsonBody(req);
    const sanitized = sanitizeDoctorReport(body || {});
    broker.setDeviceDoctorReport?.(devId, sanitized);
    const seq = store.nextSeq();
    broker.publish({
      type: "device.doctor_reported",
      seq,
      deviceId: devId,
      requestId: sanitized.request_id,
      summary: sanitized.summary,
    });
    return sendJson(res, 200, {
      ok: true,
      report: {
        checked_at: sanitized.checked_at,
        platform: sanitized.platform,
        request_id: sanitized.request_id,
        summary: sanitized.summary,
      },
    });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/wake-results$/.exec(pathname);
  if (method === "POST" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权上报其他设备唤醒结果", "forbidden");
    }
    const body = await readJsonBody(req);
    const rec = wakeChannels && typeof wakeChannels.recordDeviceWakeResult === "function"
      ? wakeChannels.recordDeviceWakeResult(devId, body || {})
      : { recorded: false };
    return sendJson(res, 200, { ok: true, ...rec });
  }

  m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
  if (method === "GET" && m) {
    const devId = m[1];
    if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
      return sendError(res, 403, "无权轮询其他设备", "forbidden");
    }
    const since = Number(url.searchParams.get("since") || 0);
    const rawTimeout = url.searchParams.get("timeout");
    const timeout = rawTimeout === null || rawTimeout === "" ? 30 : Math.max(0, Number(rawTimeout) || 0);
    const pollMode = url.searchParams.get("mode") === "control_only" ? "control_only" : "full";
    const activeTaskIds = url.searchParams.get("active_task_ids") || "";
    const seenSteerIds = url.searchParams.get("seen_steer_ids") || "";
    const rawImessageWake = url.searchParams.get("imessage_wake");
    const imessageWake =
      rawImessageWake === "1" || rawImessageWake === "true"
        ? true
        : rawImessageWake === "0" || rawImessageWake === "false"
          ? false
          : undefined;

    const ac = new AbortController();
    const unregPoll = typeof ctx.registerLongPoll === "function" ? ctx.registerLongPoll(ac) : () => {};
    const onAbort = () => ac.abort();
    req.once("close", onAbort);
    let pollRes;
    try {
      pollRes = await pollDeviceState({
        store,
        broker,
        deviceId: devId,
        since,
        timeout,
        mode: pollMode,
        activeTaskIds,
        seenSteerIds,
        imessageWake,
        signal: ac.signal,
      });
    } finally {
      unregPoll();
      req.off("close", onAbort);
    }
    if (pollRes.status === "not_found") return sendError(res, 404, "设备不存在", "not_found");
    if (pollRes.status === "aborted" || ac.signal.aborted) {
      if (!res.destroyed && !res.writableEnded) {
        if (req.destroyed || req.aborted) return true;
        return sendJson(
          res,
          503,
          { ok: false, error: "runtime_draining", message: "租户运行时正在排空，请稍后重试" },
          { "Retry-After": "1" }
        );
      }
      return true;
    }
    if (res.destroyed || res.writableEnded) return true;
    return sendJson(res, 200, pollRes.payload);
  }
  return false;
}
