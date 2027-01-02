// 共享本机节点管理后端路由。
// 同时挂载在 Hub 宿主机同机合流（/api/v1/local-node/*）与独立 ah ui 回环服务（/local-api/v1/*）。
// 仅保留本机独占能力：①连接状态与物理启停/断开 ②本机 T3 与 Mac iMessage 授权 ③离线 Doctor 与脱敏日志 ④高级本机 Workers/脚本管理。
// 严禁回显任何明文凭据（AH_API_TOKEN / deviceToken / access_token / pairingCredential）。

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KNOWN_CLIS,
  VALID_CLI_OUTPUT_MODES,
  applyWorkerTemplateUpgrade,
  controlKeysIn,
  discoverLocalWorkers,
  isT3Worker,
  loadAppEnv,
  loadConfigJson,
  loadWorkersJson,
  planWorkerTemplateUpgrade,
  saveConfigJson,
  writeLockedAppEnvVars,
} from "../../core/config.mjs";
import {
  resolveTranscriptExcerptsEnabled,
  resolveTranscriptExcerptsSource,
  supportsTranscriptExcerpts,
} from "../../core/cli-catalog.mjs";
import { readDaemonLockState } from "../../core/daemon-lock.mjs";
import { isEnLocale, resolveRequestLocale } from "../../core/i18n.mjs";
import {
  mutateWorkersJson,
  normalizeImessageWakeTargetsInput,
  patchNodeAppEnv,
  readNodeAppEnvState,
  resolveImessageWakeEnabled,
} from "../../core/node-config.mjs";
import { inspectInstalledService } from "../../core/node-runtime.mjs";
import { redactSensitiveText } from "../../core/receipt.mjs";
import { isScriptWorker, normalizeScriptApprovalPolicy } from "../../core/script-worker.mjs";
import {
  authorizeT3Mcp,
  inspectT3McpStatus,
  normalizeT3McpAccess,
  resolveT3BaseDir,
  revokeT3Mcp,
} from "../../core/t3-mcp-auth.mjs";
import {
  buildDoorbellMessage,
  parseImessageWakeTargets,
  validateImessageTarget,
} from "../../core/wake-channels.mjs";
import { collectDoctorReport } from "../../cli/doctor.mjs";
import { parseJoinHubUrl } from "../../cli/setup.mjs";
import {
  applyScannedWorkers,
  findReferencedScriptsUnderConfigDir,
  prepareAddWorkerEntry,
  removeWorkerEntry,
  runScriptWorkerDryTest,
  upsertWorkerEntry,
} from "../../cli/workers.mjs";
import { sendMacImessage } from "../../client/device-daemon.mjs";
import { readJsonBody, sendError, sendJson } from "./helpers.mjs";

const DEFAULT_MAX_CONCURRENT = 4;
const MAX_LOG_TAIL_LINES = 500;
const DEFAULT_LOG_TAIL_LINES = 200;
const WORKER_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SHELL_METACHAR_RE = /[|;&><`$]|\$\(/;

// 进程内按 (configDir, base_dir) 加单飞锁，防止并发重复签发 T3 配对码或抢占回环回调端口。
const t3AuthInFlight = new Set();

export function redactLocalNodeText(raw) {
  let text = redactSensitiveText(String(raw ?? ""));
  text = text
    .replace(/\b(AH_API_TOKEN|deviceToken|device_token|access_token|pairingCredential|pairing_credential)\s*([=:])\s*([^\s"',;]+)/gi, "$1$2[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)([^:@/\s]{4,})@/gi, "$1[REDACTED]@");
  return text;
}

function redactDeep(val) {
  if (typeof val === "string") return redactLocalNodeText(val);
  if (Array.isArray(val)) return val.map(redactDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const lower = k.toLowerCase();
      if (
        lower === "token" ||
        lower === "devicetoken" ||
        lower === "device_token" ||
        lower === "access_token" ||
        lower === "pairingcredential" ||
        lower === "pairing_credential" ||
        lower === "ah_api_token"
      ) {
        continue;
      }
      out[k] = redactDeep(v);
    }
    return out;
  }
  return val;
}

function stripUrlCredentials(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    u.username = "";
    u.password = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return redactLocalNodeText(s);
  }
}

export function readRedactedDaemonLog(configDir, { tail = DEFAULT_LOG_TAIL_LINES, fsImpl = fs } = {}) {
  const n = Number(tail);
  const safeTail = Number.isFinite(n) && n > 0
    ? Math.min(MAX_LOG_TAIL_LINES, Math.floor(n))
    : DEFAULT_LOG_TAIL_LINES;
  const logPath = path.join(String(configDir || ""), "daemon.log");
  if (!fsImpl.existsSync(logPath)) {
    return {
      exists: false,
      path: logPath,
      total_lines: 0,
      tail: safeTail,
      lines: [],
      text: "",
    };
  }
  const raw = fsImpl.readFileSync(logPath, "utf8");
  const allLines = raw.split(/\r?\n/);
  if (allLines.length && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const sliced = allLines.slice(-safeTail).map((line) => redactLocalNodeText(line));
  return {
    exists: true,
    path: logPath,
    total_lines: allLines.length,
    tail: safeTail,
    lines: sliced,
    text: sliced.join("\n"),
  };
}

function sanitizeT3Status(st) {
  if (!st || typeof st !== "object") return null;
  return {
    ready: Boolean(st.ready),
    reason: String(st.reason || ""),
    has_credential: Boolean(st.has_credential),
    expired: Boolean(st.expired),
    expires_at: st.expires_at ?? null,
    server_online: Boolean(st.server_online),
    origin: String(st.origin || ""),
    server_version: String(st.server_version || ""),
    base_dir: String(st.base_dir || ""),
  };
}

function inspectServiceSafe({ mode, configDir, platform, homeDir }) {
  try {
    return inspectInstalledService({ role: mode, configDir, platform, homeDir });
  } catch (err) {
    return { installed: false, error: redactLocalNodeText(err?.message || "service_inspect_failed") };
  }
}

function defaultControlService({ action, serviceInfo, platform = process.platform, execFn = execFileSync }) {
  if (!serviceInfo?.installed) {
    return { ok: false, code: "service_not_installed", message: "尚未安装系统自启服务，请在终端使用 ah service 安装" };
  }
  try {
    if (platform === "darwin" && serviceInfo.label) {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const target = `gui/${uid}/${serviceInfo.label}`;
      if (action === "stop") {
        execFn("launchctl", ["bootout", target], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      } else if (serviceInfo.path || serviceInfo.plistPath) {
        const plist = serviceInfo.path || serviceInfo.plistPath;
        try {
          execFn("launchctl", ["kickstart", "-k", target], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        } catch {
          execFn("launchctl", ["bootstrap", `gui/${uid}`, plist], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        }
      } else {
        execFn("launchctl", ["kickstart", target], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      }
      return { ok: true, action };
    }
    if (platform === "linux" && serviceInfo.unit) {
      const args = serviceInfo.scope === "user"
        ? ["--user", action === "stop" ? "stop" : "start", serviceInfo.unit]
        : [action === "stop" ? "stop" : "start", serviceInfo.unit];
      execFn("systemctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, action };
    }
    if (platform === "win32" && serviceInfo.taskName) {
      const args = action === "stop"
        ? ["/End", "/TN", serviceInfo.taskName]
        : ["/Run", "/TN", serviceInfo.taskName];
      execFn("schtasks", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      return { ok: true, action };
    }
    return { ok: false, code: "service_control_unsupported", message: "当前平台暂不支持直接启停该服务，请在终端操作" };
  } catch (err) {
    return {
      ok: false,
      code: "service_control_failed",
      message: redactLocalNodeText(err?.stderr || err?.message || "操作本机服务失败"),
    };
  }
}

function buildConnectionSummary({ configDir, env, platform, homeDir, modeOverride = "" }) {
  const cfg = loadConfigJson(configDir) || {};
  const appEnvState = readNodeAppEnvState(configDir, { processEnv: env });
  const effectiveEnv = appEnvState.mergedEnv || {};
  const mode = modeOverride || (cfg.mode === "hub" ? "hub" : "device");
  const hasToken = Boolean(
    String(effectiveEnv.AH_API_TOKEN || "").trim() ||
    String(cfg.deviceToken || "").trim()
  );
  const daemonLock = readDaemonLockState(configDir);
  const service = inspectServiceSafe({ mode, configDir, platform, homeDir });
  const imessageEnabled = resolveImessageWakeEnabled(effectiveEnv, false);
  const imessageTargets = parseImessageWakeTargets(effectiveEnv.AH_IMESSAGE_WAKE_TARGETS || "");
  const hubUrl = stripUrlCredentials(cfg.hubUrl || "");
  const connected = mode === "hub"
    ? daemonLock?.status === "running"
    : Boolean(hubUrl && hasToken);
  return {
    mode,
    connected,
    config_dir: configDir,
    hub_url: hubUrl,
    listen: String(cfg.listen || ""),
    device_id: String(cfg.deviceId || ""),
    device_name: String(cfg.deviceName || ""),
    max_concurrent: Number(cfg.maxConcurrent || DEFAULT_MAX_CONCURRENT),
    has_token: hasToken,
    daemon_lock: daemonLock,
    service: redactDeep(service),
    platform,
    imessage: {
      supported: platform === "darwin",
      enabled: imessageEnabled,
      targets: imessageTargets,
    },
  };
}

function isScriptEntry(worker) {
  return Boolean(
    worker && (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script")
  );
}

function listLocalWorkersPayload({ configDir, env, homeDir, platform = process.platform }) {
  const raw = loadWorkersJson(configDir);
  const workersList = Array.isArray(raw) ? raw : [];
  const items = workersList
    .filter((w) => w && typeof w === "object" && w.key)
    .map((w) => {
      const key = String(w.key);
      const kind = isScriptEntry(w) ? "script" : "agent";
      const isT3 = isT3Worker(w);
      const rawAp = String(w.approval_policy || "").trim().toLowerCase();
      const approvalPolicy = kind === "script"
        ? normalizeScriptApprovalPolicy(w.approval_policy)
        : (rawAp === "always" || rawAp === "risk" ? "always" : "never");
      const item = {
        key,
        kind,
        type: kind,
        name: String(w.name || key),
        preset: String(w.preset || w.platform || ""),
        command: String(w.command || ""),
        resume_command: String(w.resume_command || ""),
        output_mode: String(w.output_mode || ""),
        description: String(w.summary || w.description || ""),
        cwd: String(w.cwd || ""),
        timeout_sec: w.timeout_sec ?? null,
        approval_policy: approvalPolicy,
        args_schema: w.args_schema ?? null,
        model: String(w.default_model || w.model || ""),
        enabled: w.enabled !== false,
      };
      if (kind !== "script") {
        const upPlan = planWorkerTemplateUpgrade(w, { env, platform });
        if (upPlan && upPlan.reason !== "not_upgradable_builtin") {
          item.template_upgrade = upPlan;
        }
      }
      const transcriptSource = kind !== "script" ? resolveTranscriptExcerptsSource(w) : "";
      if (transcriptSource) {
        item.save_transcript_excerpts = resolveTranscriptExcerptsEnabled(w);
        item.transcript_excerpts_source = transcriptSource;
      }
      if (kind !== "script" && isT3) {
        item.t3_status = sanitizeT3Status(
          inspectT3McpStatus({ configDir, worker: w, command: w.command, homeDir, env })
        );
      }
      return item;
    });
  const presets = (Array.isArray(KNOWN_CLIS) ? KNOWN_CLIS : []).map((def) => ({
    key: String(def?.key || ""),
    label: String(def?.name || def?.label || def?.key || ""),
    type: "agent",
    default_command: String(def?.command || def?.key || ""),
  }));
  return { workers: items, presets };
}

function listT3AuthItems({ configDir, env, homeDir }) {
  const raw = loadWorkersJson(configDir);
  const workersList = Array.isArray(raw) ? raw : [];
  const items = [];
  const seenBases = new Set();
  for (const w of workersList) {
    if (!w || typeof w !== "object" || !isT3Worker(w)) continue;
    const key = String(w.key || "t3");
    const status = sanitizeT3Status(
      inspectT3McpStatus({ configDir, worker: w, command: w.command, homeDir, env })
    );
    seenBases.add(status.base_dir);
    items.push({
      worker_key: key,
      name: String(w.name || key),
      command: String(w.command || ""),
      ...status,
    });
  }
  const defaultBaseDir = resolveT3BaseDir({ homeDir, env });
  if (!seenBases.has(defaultBaseDir)) {
    const status = sanitizeT3Status(
      inspectT3McpStatus({ configDir, baseDir: defaultBaseDir, homeDir, env })
    );
    items.push({
      worker_key: "t3",
      name: "T3 Code (默认目录)",
      command: "t3",
      ...status,
    });
  }
  return { items, default_base_dir: defaultBaseDir };
}

function buildManualT3PairingCmd({ workerKey = "", access = "full-access" } = {}) {
  const safeWorker = String(workerKey || "").trim();
  const workerFlag = safeWorker ? ` --worker ${safeWorker}` : "";
  return `ah workers auth t3${workerFlag} --access ${access} --browser`;
}

function buildManualT3CliPairingCmd(baseDir) {
  const safeBase = String(baseDir || "").trim() || "~/.t3";
  const quoted = /\s/.test(safeBase) ? `"${safeBase.replace(/"/g, '\\"')}"` : safeBase;
  return `t3 auth pairing create --base-dir ${quoted} --ttl 5m --label a2a-hub --json`;
}

export async function handleLocalNodeRoutes(ctx, opts = {}) {
  const {
    req,
    res,
    url,
    method,
    pathname,
    configDir,
    processEnv = process.env,
  } = ctx;

  const prefix = String(opts.prefix || "/api/v1/local-node").replace(/\/+$/, "");
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
    return false;
  }

  const subPath = pathname.slice(prefix.length) || "/";
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const collectDoctorReportFn = opts.collectDoctorReportFn || collectDoctorReport;
  const discoverLocalWorkersFn = opts.discoverLocalWorkersFn || discoverLocalWorkers;
  const runScriptWorkerDryTestFn = opts.runScriptWorkerDryTestFn || runScriptWorkerDryTest;
  const authorizeT3McpFn = opts.authorizeT3McpFn || authorizeT3Mcp;
  const revokeT3McpFn = opts.revokeT3McpFn || revokeT3Mcp;
  const sendMacImessageFn = opts.sendMacImessageFn || sendMacImessage;
  const controlServiceFn = opts.controlServiceFn || defaultControlService;
  const getCsrfToken = typeof opts.getCsrfToken === "function" ? opts.getCsrfToken : () => "";
  const modeOverride = String(opts.mode || "");

  const currentMode = () => {
    const cfg = loadConfigJson(configDir) || {};
    return modeOverride || (cfg.mode === "hub" ? "hub" : "device");
  };

  // 1. GET /session
  if (method === "GET" && subPath === "/session") {
    return sendJson(res, 200, {
      ok: true,
      mode: currentMode(),
      csrf_token: getCsrfToken(),
      platform,
      config_dir: configDir,
      read_only: false,
    });
  }

  // 2. GET /connection
  if (method === "GET" && subPath === "/connection") {
    return sendJson(res, 200, {
      ok: true,
      connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
    });
  }

  // 3. POST /connection/test（不接受手填 Token，使用本机已存凭据探测连通性）
  if (method === "POST" && subPath === "/connection/test") {
    const cfg = loadConfigJson(configDir) || {};
    const appEnv = loadAppEnv(configDir);
    const rawTarget = String(cfg.hubUrl || "").trim();
    if (!rawTarget) {
      return sendError(res, 400, "本机尚未连接任何中台，请在控制台获取接入命令后重新连接", "missing_hub_url");
    }
    let targetUrl = "";
    try {
      const parsed = parseJoinHubUrl(rawTarget);
      targetUrl = parsed.baseUrl;
    } catch (err) {
      return sendError(res, 400, redactLocalNodeText(err?.message || "Hub 地址格式非法"), "invalid_hub_url");
    }
    const token = String(appEnv.AH_API_TOKEN || cfg.deviceToken || "").trim();
    const started = Date.now();
    try {
      const healthResp = await fetchImpl(`${targetUrl}/api/v1/health`, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      const latencyMs = Date.now() - started;
      if (!healthResp.ok) {
        return sendJson(res, 200, {
          ok: false,
          reachable: false,
          auth_ok: false,
          status: healthResp.status,
          latency_ms: latencyMs,
          hub_url: targetUrl,
          error: `Hub 健康检查返回 HTTP ${healthResp.status}`,
        });
      }
      let authOk = null;
      let authStatus = null;
      if (token) {
        const authResp = await fetchImpl(`${targetUrl}/api/v1/agents`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3000),
        });
        authStatus = authResp.status;
        authOk = authResp.ok;
      }
      return sendJson(res, 200, {
        ok: authOk === false ? false : true,
        reachable: true,
        auth_ok: authOk,
        status: authStatus ?? healthResp.status,
        latency_ms: latencyMs,
        hub_url: targetUrl,
        ...(authOk === false
          ? {
              error: isEnLocale(resolveRequestLocale(req, { url, configDir, processEnv }))
                ? `Hub is reachable but token verification failed (HTTP ${authStatus})`
                : `Hub 可达但凭据校验失败（HTTP ${authStatus}）`,
            }
          : {}),
      });
    } catch (err) {
      const enReq = isEnLocale(resolveRequestLocale(req, { url, configDir, processEnv }));
      return sendJson(res, 200, {
        ok: false,
        reachable: false,
        auth_ok: false,
        status: 0,
        latency_ms: Date.now() - started,
        hub_url: targetUrl,
        error: redactLocalNodeText(err?.message || (enReq ? "Could not connect to target Hub" : "无法连接到目标 Hub")),
      });
    }
  }

  // 4. POST /service/start & POST /service/stop（真实物理服务启停，不设本地逻辑暂停开关）
  if (method === "POST" && (subPath === "/service/start" || subPath === "/service/stop")) {
    const action = subPath.endsWith("/stop") ? "stop" : "start";
    const mode = currentMode();
    const serviceInfo = inspectServiceSafe({ mode, configDir, platform, homeDir });
    const out = await controlServiceFn({ action, serviceInfo, platform, configDir, mode });
    if (!out?.ok) {
      return sendError(
        res,
        out?.code === "service_not_installed" ? 409 : 500,
        redactLocalNodeText(out?.message || "操作本机服务失败"),
        out?.code || "service_control_failed"
      );
    }
    return sendJson(res, 200, {
      ok: true,
      action,
      connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
    });
  }

  // 5. POST /connection/disconnect（物理停服务 + 清除 Hub URL 与凭据，保留 workers.json）
  if (method === "POST" && subPath === "/connection/disconnect") {
    const mode = currentMode();
    const serviceInfo = inspectServiceSafe({ mode, configDir, platform, homeDir });
    let serviceStopped = false;
    let serviceWarning = "";
    if (serviceInfo?.installed) {
      try {
        const stopRes = await controlServiceFn({ action: "stop", serviceInfo, platform, configDir, mode });
        serviceStopped = Boolean(stopRes?.ok);
        if (!stopRes?.ok) {
          serviceWarning = redactLocalNodeText(stopRes?.message || "");
        }
      } catch (err) {
        serviceWarning = redactLocalNodeText(err?.message || "");
      }
    }
    const cfg = { ...(loadConfigJson(configDir) || {}) };
    delete cfg.hubUrl;
    delete cfg.deviceToken;
    delete cfg.token;
    saveConfigJson(configDir, cfg);
    try {
      writeLockedAppEnvVars(configDir, { AH_API_TOKEN: null });
    } catch {}
    return sendJson(res, 200, {
      ok: true,
      disconnected: true,
      workers_preserved: true,
      service_stopped: serviceStopped,
      ...(serviceWarning ? { warning: serviceWarning } : {}),
      reconnect_command: "ah join <hub-url> --device <id>",
      connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
    });
  }

  // 6. GET /doctor
  if (method === "GET" && subPath === "/doctor") {
    const reqLocale = resolveRequestLocale(req, { url, configDir, processEnv });
    const report = await collectDoctorReportFn({
      configDir,
      env: processEnv,
      platform,
      locale: reqLocale,
    });
    return sendJson(res, 200, {
      ok: true,
      report: redactDeep(report),
    });
  }

  // 7. GET /logs
  if (method === "GET" && subPath === "/logs") {
    const tail = url.searchParams.get("tail");
    return sendJson(res, 200, {
      ok: true,
      ...readRedactedDaemonLog(configDir, { tail }),
    });
  }

  // 8. GET /workers
  if (method === "GET" && subPath === "/workers") {
    return sendJson(res, 200, {
      ok: true,
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform }),
    });
  }

  // 9. POST /workers/scan
  if (method === "POST" && subPath === "/workers/scan") {
    const discovered = await discoverLocalWorkersFn({ platform });
    const { merged } = applyScannedWorkers(configDir, discovered);
    return sendJson(res, 200, {
      ok: true,
      added: merged?.added || [],
      updated: merged?.updated || [],
      repaired: merged?.repaired || [],
      discovered_count: Array.isArray(discovered) ? discovered.length : Object.keys(discovered || {}).length,
      restart_required: false,
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform }),
    });
  }

  // 9b. PATCH /workers/:key/transcript-excerpts
  const transcriptToggleMatch = /^\/workers\/([^/]+)\/transcript-excerpts$/.exec(subPath);
  if (transcriptToggleMatch && method === "PATCH") {
    let workerKey = "";
    try {
      workerKey = decodeURIComponent(transcriptToggleMatch[1]).trim();
    } catch {
      return sendError(res, 400, "Worker key 编码非法", "invalid_worker_key");
    }
    if (!WORKER_KEY_RE.test(workerKey)) {
      return sendError(res, 400, "Worker key 仅允许字母、数字与 . _ -（最多 64 字符）", "invalid_worker_key");
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
    }
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "save_transcript_excerpts" || typeof body.save_transcript_excerpts !== "boolean") {
      return sendError(
        res,
        400,
        "请求体仅允许包含布尔字段 save_transcript_excerpts",
        "invalid_save_transcript_excerpts"
      );
    }
    const nextVal = body.save_transcript_excerpts;
    let outcome = null;
    mutateWorkersJson(configDir, (workers) => {
      const idx = workers.findIndex((w) => w && w.key === workerKey);
      if (idx < 0) {
        outcome = { status: 404, error: "worker_not_found", message: `未找到 Worker: ${workerKey}` };
        return workers;
      }
      const existing = workers[idx];
      if (!supportsTranscriptExcerpts(existing)) {
        outcome = {
          status: 400,
          error: "transcript_excerpts_unsupported",
          message: "仅 T3、Claude Code 与 Codex Agent Worker 支持设置执行过程摘要开关",
        };
        return workers;
      }
      workers[idx] = { ...existing, save_transcript_excerpts: nextVal };
      outcome = { status: 200 };
      return workers;
    });
    if (outcome?.status !== 200) {
      return sendError(res, outcome?.status || 400, outcome?.message || "更新失败", outcome?.error || "update_failed");
    }
    return sendJson(res, 200, {
      ok: true,
      worker_key: workerKey,
      save_transcript_excerpts: nextVal,
      restart_required: false,
    });
  }

  // 9c. POST /workers/:key/upgrade
  const upgradeMatch = /^\/workers\/([^/]+)\/upgrade$/.exec(subPath);
  if (upgradeMatch && method === "POST") {
    let workerKey = "";
    try {
      workerKey = decodeURIComponent(upgradeMatch[1]).trim();
    } catch {
      return sendError(res, 400, "Worker key 编码非法", "invalid_worker_key");
    }
    if (!WORKER_KEY_RE.test(workerKey)) {
      return sendError(res, 400, "Worker key 仅允许字母、数字与 . _ -（最多 64 字符）", "invalid_worker_key");
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
    }
    const badCtrl = controlKeysIn(body);
    if (badCtrl.length > 0) {
      return sendError(res, 400, `禁止传入执行控制字段: ${badCtrl.join(", ")}`, "exec_control_key_forbidden");
    }
    const allowedKeys = new Set(["dry_run", "expected_fingerprint"]);
    const unknownKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
    if (unknownKeys.length > 0) {
      return sendError(res, 400, `不支持的升级参数: ${unknownKeys.join(", ")}`, "invalid_params");
    }
    if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
      return sendError(res, 400, "dry_run 必须是布尔值", "invalid_params");
    }
    if (body.expected_fingerprint !== undefined && typeof body.expected_fingerprint !== "string") {
      return sendError(res, 400, "expected_fingerprint 必须是字符串", "invalid_params");
    }
    const result = applyWorkerTemplateUpgrade(configDir, workerKey, {
      dryRun: Boolean(body.dry_run),
      expectedFingerprint: String(body.expected_fingerprint || "").trim(),
      env: processEnv,
      platform,
    });
    if (result.reason === "worker_not_found") {
      return sendError(res, 404, `未找到 Worker: ${workerKey}`, "worker_not_found");
    }
    return sendJson(res, 200, {
      ok: true,
      dry_run: Boolean(body.dry_run),
      result: redactDeep(result),
      restart_required: Boolean(result.changed && !body.dry_run),
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform }),
    });
  }

  // 10. PUT /workers/:key & DELETE /workers/:key
  const workerMatch = /^\/workers\/([^/]+)$/.exec(subPath);
  if (workerMatch) {
    let workerKey = "";
    try {
      workerKey = decodeURIComponent(workerMatch[1]).trim();
    } catch {
      return sendError(res, 400, "Worker key 编码非法", "invalid_worker_key");
    }
    if (!WORKER_KEY_RE.test(workerKey)) {
      return sendError(res, 400, "Worker key 仅允许字母、数字与 . _ -（最多 64 字符）", "invalid_worker_key");
    }

    if (method === "PUT") {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
      }
      const kind = String(body.kind || body.type || "agent").trim().toLowerCase();
      if (kind !== "agent" && kind !== "script") {
        return sendError(res, 400, "kind 仅支持 agent 或 script", "invalid_worker_kind");
      }
      const command = String(body.command || "").trim();
      if (!command) {
        return sendError(res, 400, "Worker 命令不能为空", "missing_command");
      }
      if (SHELL_METACHAR_RE.test(command)) {
        return sendError(
          res,
          400,
          "Worker 命令禁止包含 Shell 管道、重定向或命令替换元字符（| ; & > < ` $(）",
          "shell_injection_forbidden"
        );
      }
      const approvalPolicy = String(body.approval_policy || body.approvalPolicy || "").trim().toLowerCase();
      if (approvalPolicy && approvalPolicy !== "never" && approvalPolicy !== "always") {
        return sendError(
          res,
          400,
          "approval_policy 仅支持 never 或 always",
          "invalid_approval_policy"
        );
      }

      const existingForKey = loadWorkersJson(configDir).find((w) => w && w.key === workerKey) || null;
      const existingWorker = kind === "agent" && existingForKey && !isScriptEntry(existingForKey)
        ? existingForKey
        : null;
      const resolvedResume = body.resume_command !== undefined
        ? String(body.resume_command)
        : existingWorker?.resume_command
          ? String(existingWorker.resume_command)
          : undefined;
      if (body.save_transcript_excerpts !== undefined && typeof body.save_transcript_excerpts !== "boolean") {
        return sendError(res, 400, "save_transcript_excerpts 必须是布尔值", "invalid_save_transcript_excerpts");
      }
      const hasExistingTranscript = Boolean(
        existingWorker && Object.prototype.hasOwnProperty.call(existingWorker, "save_transcript_excerpts")
      );
      const hasExistingOutputMode = Boolean(
        existingWorker && Object.prototype.hasOwnProperty.call(existingWorker, "output_mode")
      );
      let explicitAgentOutputMode;
      let clearAgentOutputMode = false;
      if (kind === "agent" && body.output_mode !== undefined) {
        if (body.output_mode === null) {
          clearAgentOutputMode = true;
        } else if (typeof body.output_mode !== "string") {
          const enReq = isEnLocale(resolveRequestLocale(req, { url, configDir, processEnv }));
          return sendError(
            res,
            400,
            enReq ? "output_mode must be a string" : "output_mode 必须是字符串",
            "invalid_output_mode"
          );
        } else {
          const normOut = body.output_mode.trim().toLowerCase();
          if (!normOut) {
            clearAgentOutputMode = true;
          } else if (!VALID_CLI_OUTPUT_MODES.has(normOut)) {
            const allowed = [...VALID_CLI_OUTPUT_MODES].join(" / ");
            const enReq = isEnLocale(resolveRequestLocale(req, { url, configDir, processEnv }));
            return sendError(
              res,
              400,
              enReq ? `output_mode only supports: ${allowed}` : `output_mode 仅支持 ${allowed}`,
              "invalid_output_mode"
            );
          } else {
            explicitAgentOutputMode = normOut;
          }
        }
      }

      const flags = {
        key: workerKey,
        command,
        kind,
        ...(body.name !== undefined ? { name: String(body.name) } : {}),
        ...(body.preset !== undefined ? { platform: String(body.preset) } : {}),
        ...(body.description !== undefined || body.summary !== undefined
          ? { summary: String(body.summary ?? body.description ?? "") }
          : {}),
        ...(body.cwd !== undefined && String(body.cwd).trim() !== "" ? { cwd: String(body.cwd) } : {}),
        ...(body.timeout_sec !== undefined && body.timeout_sec !== "" ? { timeout: String(body.timeout_sec) } : {}),
        ...(approvalPolicy ? { approval: approvalPolicy } : {}),
        ...(body.model !== undefined && kind === "agent" ? { model: String(body.model) } : {}),
        ...(resolvedResume !== undefined && kind === "agent" ? { resume: resolvedResume } : {}),
        ...(body.output_mode !== undefined && kind === "script" ? { "output-mode": String(body.output_mode) } : {}),
        ...(body.args_schema !== undefined && body.args_schema !== null && kind === "script"
          ? { "args-schema": typeof body.args_schema === "string" ? body.args_schema : JSON.stringify(body.args_schema) }
          : {}),
      };

      let prepared;
      try {
        prepared = prepareAddWorkerEntry(flags, { homeDir, platform });
      } catch (err) {
        return sendError(res, 400, redactLocalNodeText(err?.message || "Worker 配置校验失败"), "invalid_worker_config");
      }

      const entry = prepared?.entry || prepared;
      const entryKind = prepared?.kind || kind;
      if (entryKind === "agent") {
        if (clearAgentOutputMode) {
          delete entry.output_mode;
        } else if (explicitAgentOutputMode !== undefined) {
          entry.output_mode = explicitAgentOutputMode;
        } else if (existingWorker && hasExistingOutputMode) {
          entry.output_mode = existingWorker.output_mode;
        }
      }
      if (entryKind === "agent" && supportsTranscriptExcerpts(entry)) {
        if (body.save_transcript_excerpts !== undefined) {
          entry.save_transcript_excerpts = body.save_transcript_excerpts;
        } else if (hasExistingTranscript) {
          entry.save_transcript_excerpts = existingWorker.save_transcript_excerpts;
        } else {
          delete entry.save_transcript_excerpts;
        }
      } else {
        delete entry.save_transcript_excerpts;
      }
      let dryTestResult = null;
      const shouldDryTest = Boolean(body.dry_test || body.dryTest);
      if (shouldDryTest && entryKind === "script") {
        const dryArgs = body.dry_args && typeof body.dry_args === "object" ? body.dry_args : {};
        try {
          const rawDry = await runScriptWorkerDryTestFn(entry, dryArgs, {
            homeDir,
            platform,
            explicitCwd: Boolean(body.cwd),
          });
          if (rawDry && rawDry.ok === false) {
            return sendJson(res, 400, {
              ok: false,
              error: "script_dry_test_failed",
              message: redactLocalNodeText(rawDry.error || "脚本试跑失败，未写入 workers.json"),
              dry_test: redactDeep(rawDry),
            });
          }
          dryTestResult = { ok: true, ...(rawDry && typeof rawDry === "object" ? rawDry : {}) };
        } catch (err) {
          return sendJson(res, 400, {
            ok: false,
            error: "script_dry_test_failed",
            message: redactLocalNodeText(err?.message || "脚本试跑失败，未写入 workers.json"),
            dry_test: { ok: false, error: redactLocalNodeText(err?.message || "script_dry_test_failed") },
          });
        }
      }

      const toSave = { ...entry, key: workerKey };
      upsertWorkerEntry(configDir, toSave, { kind: entryKind });
      return sendJson(res, 200, {
        ok: true,
        worker: redactDeep(toSave),
        dry_test: dryTestResult ? redactDeep(dryTestResult) : null,
        restart_required: false,
        ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform }),
      });
    }

    if (method === "DELETE") {
      const existingList = loadWorkersJson(configDir);
      const existing = existingList.find((w) => w && w.key === workerKey);
      if (!existing) {
        return sendError(res, 404, `未找到 Worker: ${workerKey}`, "worker_not_found");
      }
      const referencedScripts = findReferencedScriptsUnderConfigDir(existing, configDir, { homeDir, platform }) || [];
      removeWorkerEntry(configDir, workerKey);
      return sendJson(res, 200, {
        ok: true,
        removed: workerKey,
        referenced_scripts: referencedScripts,
        restart_required: false,
      });
    }
  }

  // 11. GET /t3-auth
  if (method === "GET" && subPath === "/t3-auth") {
    return sendJson(res, 200, {
      ok: true,
      ...listT3AuthItems({ configDir, env: processEnv, homeDir }),
    });
  }

  // 12. POST /t3-auth/pair
  if (method === "POST" && subPath === "/t3-auth/pair") {
    const body = await readJsonBody(req);
    const workerKey = String(body?.worker_key || "").trim();
    const workersList = loadWorkersJson(configDir);
    const worker = workerKey ? workersList.find((w) => w && w.key === workerKey) || null : null;
    const baseDir = resolveT3BaseDir({
      baseDir: String(body?.base_dir || "").trim(),
      worker,
      command: worker?.command || "",
      homeDir,
      env: processEnv,
    });

    let access = "full-access";
    try {
      access = normalizeT3McpAccess(body?.access);
    } catch (err) {
      return sendError(res, 400, redactLocalNodeText(err?.message || "非法 access 参数"), "invalid_t3_access");
    }

    const rawMode = String(body?.mode || "headless").trim().toLowerCase();
    const mode = rawMode === "browser" ? "browser" : "headless";
    const lockKey = `${path.resolve(configDir)}::${baseDir}`;
    if (t3AuthInFlight.has(lockKey)) {
      return sendError(res, 409, "该 T3 目录已有配对流程正在进行，请勿重复提交", "auth_in_progress");
    }

    t3AuthInFlight.add(lockKey);
    try {
      const result = await authorizeT3McpFn({
        configDir,
        baseDir,
        worker,
        command: worker?.command || "",
        homeDir,
        env: processEnv,
        authMode: mode,
        access,
        openBrowser: mode === "browser",
      });
      const status = sanitizeT3Status(
        inspectT3McpStatus({ configDir, baseDir, homeDir, env: processEnv })
      );
      return sendJson(res, 200, {
        ok: true,
        method: result?.method || mode,
        access: result?.access || access,
        base_dir: baseDir,
        expires_at: result?.expires_at ?? status?.expires_at ?? null,
        status,
      });
    } catch (err) {
      const safeReason = redactLocalNodeText(err?.message || "T3 配对失败");
      return sendJson(res, 502, {
        ok: false,
        error: "t3_pair_failed",
        message: safeReason,
        reason: safeReason,
        mode,
        worker_key: workerKey,
        base_dir: baseDir,
        fallback_available: mode === "headless",
        manual_pairing_cmd: buildManualT3PairingCmd({ workerKey, access }),
        manual_t3_cli_cmd: buildManualT3CliPairingCmd(baseDir),
      });
    } finally {
      t3AuthInFlight.delete(lockKey);
    }
  }

  // 13. POST /t3-auth/revoke
  if (method === "POST" && subPath === "/t3-auth/revoke") {
    const body = await readJsonBody(req);
    const workerKey = String(body?.worker_key || "").trim();
    const workersList = loadWorkersJson(configDir);
    const worker = workerKey ? workersList.find((w) => w && w.key === workerKey) || null : null;
    const baseDir = resolveT3BaseDir({
      baseDir: String(body?.base_dir || "").trim(),
      worker,
      command: worker?.command || "",
      homeDir,
      env: processEnv,
    });
    const r = await revokeT3McpFn({
      configDir,
      baseDir,
      worker,
      command: worker?.command || "",
      homeDir,
      env: processEnv,
    });
    const status = sanitizeT3Status(
      inspectT3McpStatus({ configDir, baseDir, homeDir, env: processEnv })
    );
    return sendJson(res, 200, {
      ok: true,
      revoked_remote: Boolean(r?.revoked_remote),
      base_dir: baseDir,
      status,
    });
  }

  // 14. PUT /imessage
  if (method === "PUT" && subPath === "/imessage") {
    if (platform !== "darwin") {
      return sendError(res, 400, "iMessage 本机提醒仅支持 macOS（darwin）设备", "unsupported_platform");
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
    }
    const updates = {};
    if (body.enabled !== undefined) {
      updates.AH_IMESSAGE_WAKE = body.enabled ? "1" : "0";
    }
    if (body.targets !== undefined) {
      const normalized = normalizeImessageWakeTargetsInput(body.targets);
      if (!normalized.ok) {
        return sendError(res, 400, normalized.error || "iMessage 联系人列表非法", "invalid_imessage_targets");
      }
      updates.AH_IMESSAGE_WAKE_TARGETS = normalized.value;
    }
    if (Object.keys(updates).length > 0) {
      const patched = patchNodeAppEnv(configDir, updates, { source: "local", processEnv });
      if (!patched?.ok) {
        return sendError(res, 400, patched?.error || "保存 iMessage 配置失败", patched?.code || "imessage_save_failed");
      }
    }
    const appEnvState = readNodeAppEnvState(configDir, { processEnv });
    const effective = appEnvState.mergedEnv || {};
    return sendJson(res, 200, {
      ok: true,
      imessage: {
        supported: true,
        enabled: resolveImessageWakeEnabled(effective, false),
        targets: parseImessageWakeTargets(effective.AH_IMESSAGE_WAKE_TARGETS || ""),
      },
      restart_required: false,
    });
  }

  // 15. POST /imessage/test
  if (method === "POST" && subPath === "/imessage/test") {
    if (platform !== "darwin") {
      return sendError(res, 400, "iMessage 本机提醒仅支持 macOS（darwin）设备", "unsupported_platform");
    }
    const body = await readJsonBody(req);
    const appEnvState = readNodeAppEnvState(configDir, { processEnv });
    const effective = appEnvState.mergedEnv || {};
    const savedTargets = parseImessageWakeTargets(effective.AH_IMESSAGE_WAKE_TARGETS || "");
    const targetRaw = String(body?.target || savedTargets[0] || "").trim();
    const targetCheck = validateImessageTarget(targetRaw);
    if (!targetCheck.ok) {
      return sendError(res, 400, targetCheck.error || "请先填写有效的手机号或 Apple ID 邮箱", "invalid_imessage_target");
    }
    const message = buildDoorbellMessage({ isTest: true });
    const result = await sendMacImessageFn({ target: targetCheck.target, message, platform });
    if (result?.ok) {
      return sendJson(res, 200, {
        ok: true,
        target: targetCheck.target,
        message,
        latency_ms: result.latency_ms ?? null,
      });
    }
    const errCode = String(result?.error_code || result?.status || "imessage_failed");
    const isPermDenied = errCode === "macos_permission_denied" || String(result?.error || "").includes("-1743");
    return sendJson(res, 200, {
      ok: false,
      error_code: isPermDenied ? "macos_permission_denied" : errCode,
      error: isPermDenied
        ? "macOS 拒绝了「信息 (Messages)」自动化权限（-1743）。请打开「系统设置 → 隐私与安全性 → 自动化」，为终端 / Node 勾选「信息 (Messages)」后重试。"
        : redactLocalNodeText(result?.error || "iMessage 测试发送失败"),
      ...(isPermDenied
        ? {
            guidance: [
              "打开「系统设置 → 隐私与安全性 → 自动化」",
              "找到运行 a2a-hub 的终端或 Node 进程，勾选「信息 (Messages)」",
              "勾选后回到本页再次点击「测试发送」",
            ],
          }
        : {}),
    });
  }

  return sendError(res, 404, `未知本机节点接口: ${method} ${subPath}`, "not_found");
}
