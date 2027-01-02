// 共享本机节点管理后端路由（Issue #205 PR 2）。
// 同时挂载在 Hub 宿主机同机合流（/api/v1/local-node/*）与独立 ah ui 回环服务（/local-api/v1/*）。
// 严格克制在本机独占 4 项：①连接与重连 ②离线 doctor 与脱敏日志 ③本机 Workers 命令表单 ④T3 配对与 Mac iMessage 引导。
// 严禁回显任何明文凭据（AH_API_TOKEN / deviceToken / access_token / pairingCredential）。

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
  canonicalJson,
  decideDevicePendingConfirmation,
  DEVICE_CANCELLATION_NOTICE,
  disableDeviceLocal,
  enableDeviceLocal,
  evaluateToolGrantCapabilities,
  getDeviceGrants,
  GRANT_ACCESS_LEVELS,
  GRANT_MODES,
  grantDeviceWorker,
  isLocalHubGrantDevice,
  isPairedGrantDevice,
  isRemotePairedDevice,
  mergeControlledScannedWorkers,
  normalizeGrantHubUrl,
  revokeDeviceLocal,
  revokeDeviceWorkerGrant,
} from "../../core/device-grants.mjs";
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
import { parseJoinHubUrl, parseMaxConcurrent } from "../../cli/setup.mjs";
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
  // 额外脱敏常见环境变量、JSON 字段与 URL 凭据，防止日志或错误文案泄漏。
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
  let service = null;
  try {
    service = inspectInstalledService({
      role: mode,
      configDir,
      platform,
      homeDir,
    });
  } catch (err) {
    service = { installed: false, error: redactLocalNodeText(err?.message || "service_inspect_failed") };
  }
  const imessageEnabled = resolveImessageWakeEnabled(effectiveEnv, false);
  const imessageTargets = parseImessageWakeTargets(effectiveEnv.AH_IMESSAGE_WAKE_TARGETS || "");
  const grantControlled = isPairedGrantDevice(configDir, { cfg });
  const localHub = isLocalHubGrantDevice(configDir, { cfg, mode });
  const remotePaired = grantControlled && !localHub;
  const grantsView = grantControlled ? getDeviceGrants(configDir) : null;
  return {
    mode,
    paired: remotePaired,
    grant_controlled: grantControlled,
    is_local_hub: localHub,
    config_dir: configDir,
    hub_url: stripUrlCredentials(cfg.hubUrl || ""),
    listen: String(cfg.listen || ""),
    device_id: String(cfg.deviceId || ""),
    device_name: String(cfg.deviceName || ""),
    max_concurrent: Number(cfg.maxConcurrent || DEFAULT_MAX_CONCURRENT),
    has_token: hasToken,
    daemon_lock: daemonLock,
    service: redactDeep(service),
    platform,
    ...(grantsView
      ? {
          grant_status: {
            disabled: Boolean(grantsView.disabled),
            disabled_reason: grantsView.disabled_reason || "",
            revoked: Boolean(grantsView.revoked),
            revoked_by: grantsView.revoked_by || "",
            revoked_reason: grantsView.revoked_reason || "",
            corrupted: Boolean(grantsView.corrupted),
            granted_worker_count: Object.keys(grantsView.grants || {}).length,
            granted_workspace_count: Object.keys(grantsView.workspaces || {}).length,
            pending_confirmations_count: Array.isArray(grantsView.pending_confirmations)
              ? grantsView.pending_confirmations.length
              : 0,
          },
        }
      : {}),
    imessage: {
      supported: !remotePaired && platform === "darwin",
      enabled: remotePaired ? false : imessageEnabled,
      targets: remotePaired ? [] : imessageTargets,
    },
  };
}

function isScriptEntry(worker) {
  return Boolean(
    worker && (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script")
  );
}

// 统一清洗授权写入/撤权错误，避免把原子写临时文件等本机内部绝对路径透传给用户。
function sanitizeGrantWriteError(err, fallbackZh = "撤销旧授权失败，已取消操作并保留原工具") {
  const code = String(err?.code || "").trim();
  const safeKnownMessages = {
    grants_corrupted: "本机授权文件已损坏或不可信，已取消操作并保留原工具",
    grants_invalid_schema: "本机授权文件格式异常，已取消操作并保留原工具",
    grants_parse_failed: "本机授权文件解析失败，已取消操作并保留原工具",
    grants_symlink_forbidden: "拒绝读取或写入符号链接授权文件，已取消操作并保留原工具",
    symlink_target_forbidden: "拒绝向符号链接目标写入授权文件，已取消操作并保留原工具",
    device_revoked_repair_required: "该设备已被永久撤权，请先重新配对后再操作",
    grant_not_found: "未找到对应工具授权",
    workspace_grant_not_found: "未找到对应目录授权",
    invalid_workspace: "工作区名称非法",
  };
  if (Object.prototype.hasOwnProperty.call(safeKnownMessages, code)) {
    return {
      status: Number(err?.statusCode) || 400,
      code,
      message: safeKnownMessages[code],
    };
  }
  const fsCodeMap = {
    EACCES: "权限不足，无法写入授权文件，已取消操作并保留原工具",
    EPERM: "操作被拒绝，无法写入授权文件，已取消操作并保留原工具",
    EROFS: "授权目录为只读，无法写入授权文件，已取消操作并保留原工具",
    ENOSPC: "磁盘空间不足，无法写入授权文件，已取消操作并保留原工具",
    EISDIR: "授权文件目标异常，无法写入授权文件，已取消操作并保留原工具",
    ENOENT: "授权目录不存在或不可用，无法写入授权文件，已取消操作并保留原工具",
    ENOTDIR: "授权路径异常，无法写入授权文件，已取消操作并保留原工具",
  };
  if (Object.prototype.hasOwnProperty.call(fsCodeMap, code)) {
    return {
      status: 500,
      code: "revoke_grant_failed",
      message: fsCodeMap[code],
    };
  }
  return {
    status: Number(err?.statusCode) || 500,
    code: "revoke_grant_failed",
    message: fallbackZh,
  };
}

// 受控设备在改写关键脚本配置或删除工具前统一确认旧授权已撤销（或确实不存在）；撤销失败时绝不继续写盘。
function ensureWorkerGrantRevoked(configDir, workerKey) {
  try {
    revokeDeviceWorkerGrant(configDir, workerKey);
    return { ok: true, revoked: true };
  } catch (err) {
    if (err?.code === "grant_not_found") {
      return { ok: true, revoked: false };
    }
    return {
      ok: false,
      ...sanitizeGrantWriteError(err, "撤销旧授权失败，已取消操作并保留原工具"),
    };
  }
}

function listLocalWorkersPayload({ configDir, env, homeDir, platform = process.platform, modeOverride = "" }) {
  const cfg = loadConfigJson(configDir) || {};
  const mode = modeOverride || (cfg.mode === "hub" ? "hub" : "device");
  const raw = loadWorkersJson(configDir);
  const workersList = Array.isArray(raw) ? raw : [];
  const grantControlled = isPairedGrantDevice(configDir, { cfg });
  const localHub = isLocalHubGrantDevice(configDir, { cfg, mode });
  const remotePaired = grantControlled && !localHub;
  const grantsView = grantControlled ? getDeviceGrants(configDir) : null;
  const items = workersList
    .filter((w) => w && typeof w === "object" && w.key)
    .map((w) => {
      const key = String(w.key);
      const kind = isScriptEntry(w) ? "script" : "agent";
      const isT3 = isT3Worker(w);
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
        approval_policy: kind === "script"
          ? normalizeScriptApprovalPolicy(w.approval_policy)
          : String(w.approval_policy || ""),
        args_schema: w.args_schema ?? null,
        model: String(w.default_model || w.model || ""),
        enabled: w.enabled !== false,
      };
      if (grantControlled) {
        const grant = grantsView?.grants?.[key] || null;
        const caps = evaluateToolGrantCapabilities(w, { platform });
        item.grant_authorized = Boolean(grant && grant.enabled !== false);
        item.grant_mode = grant?.mode || "";
        item.grant_access_level = grant?.access_level || "";
        item.sandbox_enforced = Boolean(grant?.sandbox_enforced);
        item.granted_workspaces = Array.isArray(grant?.workspace_names) ? [...grant.workspace_names] : [];
        item.grant_command_blocked_reason = String(w.grant_command_blocked_reason || "");
        item.grant_reconfirm_required = Boolean(w.grant_reconfirm_required);
        if (w.grant_reconfirm_required && w.grant_pending_command) {
          item.grant_pending_command = redactLocalNodeText(String(w.grant_pending_command));
          item.grant_command_changed_reason = String(w.grant_command_changed_reason || "command_changed");
        }
        item.grant_capabilities = {
          spec_key: caps.specKey,
          sandbox_supported: Boolean(caps.sandboxSupported),
          strict_supported: Boolean(caps.strictSupported),
          strict_blocked_reason: String(caps.strictBlockedReason || ""),
          reason: String(caps.reason || ""),
          supported_modes: [...caps.supportedModes],
          supported_access_levels: [...caps.supportedAccessLevels],
          default_access_level: caps.defaultAccessLevel || "",
          summary_zh: caps.summaryZh || "",
          summary_en: caps.summaryEn || "",
        };
        if (kind !== "script" && isT3) {
          item.t3_status = sanitizeT3Status(
            inspectT3McpStatus({ configDir, worker: w, command: w.command, homeDir, env })
          );
        }
        return item;
      }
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
  return {
    workers: items,
    presets,
    ...(grantControlled ? { paired: remotePaired, grant_controlled: true, is_local_hub: localHub } : {}),
  };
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
  const getCsrfToken = typeof opts.getCsrfToken === "function" ? opts.getCsrfToken : () => "";

  // 1. GET /session
  const modeOverride = String(opts.mode || "");
  const getModeFlags = (cfgObj = null) => {
    const cfg = cfgObj || loadConfigJson(configDir) || {};
    const nodeMode = modeOverride || (cfg.mode === "hub" ? "hub" : "device");
    const grantControlled = isPairedGrantDevice(configDir, { cfg });
    const localHub = isLocalHubGrantDevice(configDir, { cfg, mode: nodeMode });
    const remotePaired = grantControlled && !localHub;
    return { cfg, nodeMode, grantControlled, localHub, remotePaired };
  };

  if (method === "GET" && subPath === "/session") {
    const { nodeMode, grantControlled, localHub, remotePaired } = getModeFlags();
    return sendJson(res, 200, {
      ok: true,
      mode: nodeMode,
      paired: remotePaired,
      grant_controlled: grantControlled,
      is_local_hub: localHub,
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

  // 3. POST /connection
  if (method === "POST" && subPath === "/connection") {
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
    }
    const cfg = { ...(loadConfigJson(configDir) || {}) };
    const { remotePaired } = getModeFlags(cfg);
    const envUpdates = {};

    const rawHubUrl = body.hub_url !== undefined ? body.hub_url : body.hubUrl;
    if (rawHubUrl !== undefined) {
      const s = String(rawHubUrl || "").trim();
      if (remotePaired) {
        if (s) {
          let parsed;
          try {
            parsed = parseJoinHubUrl(s);
          } catch (err) {
            return sendError(res, 400, redactLocalNodeText(err?.message || "Hub 地址格式非法"), "invalid_hub_url");
          }
          if (parsed.token) {
            return sendError(
              res,
              403,
              "配对受控模式禁止在 Hub 地址中写入长期凭据，请使用 ah join --pair 重新配对",
              "paired_url_token_forbidden"
            );
          }
          if (cfg.hubUrl && normalizeGrantHubUrl(parsed.baseUrl) !== normalizeGrantHubUrl(cfg.hubUrl)) {
            return sendError(
              res,
              403,
              "配对受控模式切换中台必须通过短码配对协议（ah join --pair）建立独立配置",
              "paired_hub_change_requires_repair"
            );
          }
        }
      } else if (!s) {
        cfg.hubUrl = "";
      } else {
        try {
          const parsed = parseJoinHubUrl(s);
          cfg.hubUrl = parsed.baseUrl;
          if (parsed.token) {
            envUpdates.AH_API_TOKEN = parsed.token;
          }
        } catch (err) {
          return sendError(res, 400, redactLocalNodeText(err?.message || "Hub 地址格式非法"), "invalid_hub_url");
        }
      }
    }

    if (body.token !== undefined && body.token !== null && String(body.token).trim() !== "") {
      if (remotePaired) {
        return sendError(
          res,
          403,
          "配对受控模式禁止手动写入长期凭据，请通过 ah join --pair 重新配对",
          "paired_manual_token_forbidden"
        );
      }
      envUpdates.AH_API_TOKEN = String(body.token).trim();
    }

    const rawDeviceId = body.device_id !== undefined ? body.device_id : body.deviceId;
    if (rawDeviceId !== undefined) {
      const devId = String(rawDeviceId || "").trim();
      if (devId && !/^[A-Za-z0-9._-]{1,64}$/.test(devId)) {
        return sendError(res, 400, "device_id 仅允许字母、数字与 . _ -（最多 64 字符）", "invalid_device_id");
      }
      if (devId) cfg.deviceId = devId;
    }

    const rawDeviceName = body.device_name !== undefined ? body.device_name : body.deviceName;
    if (rawDeviceName !== undefined) {
      cfg.deviceName = String(rawDeviceName || "").trim().slice(0, 80);
    }

    const rawMax = body.max_concurrent !== undefined ? body.max_concurrent : body.maxConcurrent;
    if (rawMax !== undefined && rawMax !== null && rawMax !== "") {
      let parsedMax;
      try {
        parsedMax = parseMaxConcurrent(rawMax);
      } catch (err) {
        return sendError(
          res,
          400,
          redactLocalNodeText(err?.message || "max_concurrent 必须是 1~32 之间的正整数"),
          "invalid_max_concurrent"
        );
      }
      if (!parsedMax || !Number.isInteger(parsedMax) || parsedMax < 1) {
        return sendError(res, 400, "max_concurrent 必须是 1~32 之间的正整数", "invalid_max_concurrent");
      }
      cfg.maxConcurrent = parsedMax;
    }

    // 清理 config.json 中遗留明文 deviceToken，统一改写到 0600 app.env
    if (Object.keys(envUpdates).length > 0) {
      writeLockedAppEnvVars(configDir, envUpdates);
      if (cfg.deviceToken) delete cfg.deviceToken;
    }
    saveConfigJson(configDir, cfg);

    return sendJson(res, 200, {
      ok: true,
      restart_required: true,
      connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
    });
  }

  // 4. POST /connection/test
  if (method === "POST" && subPath === "/connection/test") {
    const body = await readJsonBody(req);
    const cfg = loadConfigJson(configDir) || {};
    const appEnv = loadAppEnv(configDir);
    const rawTarget = String(body?.hub_url ?? body?.hubUrl ?? cfg.hubUrl ?? "").trim();
    if (!rawTarget) {
      return sendError(res, 400, "请先填写目标 Hub 地址", "missing_hub_url");
    }
    let targetUrl = "";
    let embeddedToken = "";
    try {
      const parsed = parseJoinHubUrl(rawTarget);
      targetUrl = parsed.baseUrl;
      embeddedToken = parsed.token || "";
    } catch (err) {
      return sendError(res, 400, redactLocalNodeText(err?.message || "Hub 地址格式非法"), "invalid_hub_url");
    }
    const token = String(body?.token || embeddedToken || appEnv.AH_API_TOKEN || cfg.deviceToken || "").trim();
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

  // 5. GET /doctor
  if (method === "GET" && subPath === "/doctor") {
    const reqLocale = resolveRequestLocale(req, { url, configDir, processEnv });
    const report = await collectDoctorReportFn({
      configDir,
      env: processEnv,
      platform,
      locale: reqLocale,
    });
    const { grantControlled, localHub } = getModeFlags();
    if (grantControlled && report && Array.isArray(report.checks)) {
      const enReq = isEnLocale(reqLocale);
      const gv = getDeviceGrants(configDir);
      const workerCount = Object.keys(gv.grants || {}).length;
      const wsCount = Object.keys(gv.workspaces || {}).length;
      const modeTitleZh = localHub ? "本机中台授权模式" : "配对本机授权模式";
      const modeTitleEn = localHub ? "Local Hub grant mode" : "Paired local-grant mode";
      report.checks.push({
        level: gv.corrupted ? "ERROR" : gv.revoked || gv.disabled ? "WARN" : "OK",
        category: "device_grants",
        message: enReq
          ? `${modeTitleEn}: ${gv.revoked ? "revoked" : gv.disabled ? "disabled offline" : "active"} · authorized tools=${workerCount}, isolated dirs=${wsCount}, remote settings & transcripts=locked off`
          : `${modeTitleZh}：${gv.revoked ? "已永久撤权" : gv.disabled ? "已离线暂停" : "运行就绪"} · 已授权工具=${workerCount}，隔离目录=${wsCount}，远程设置与过程摘录=已锁定关闭`,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      report: redactDeep(report),
    });
  }

  // 6. GET /logs
  if (method === "GET" && subPath === "/logs") {
    const tail = url.searchParams.get("tail");
    return sendJson(res, 200, {
      ok: true,
      ...readRedactedDaemonLog(configDir, { tail }),
    });
  }

  // 7. GET /workers
  if (method === "GET" && subPath === "/workers") {
    return sendJson(res, 200, {
      ok: true,
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
    });
  }

  // 8. POST /workers/scan
  if (method === "POST" && subPath === "/workers/scan") {
    const discovered = await discoverLocalWorkersFn({ platform });
    const { grantControlled, localHub, remotePaired } = getModeFlags();
    if (grantControlled) {
      // 受控模式重新扫描按稳定 key 原子合并：保留写入授权、模板、脚本、自定义模型与个性化设置；
      // 新工具默认关闭；程序身份或命令变化时标记待重新确认，绝不自动转移既有授权。
      const grantsSnapshot = getDeviceGrants(configDir).grants || {};
      let merged = null;
      mutateWorkersJson(configDir, (existingWorkers) => {
        merged = mergeControlledScannedWorkers(existingWorkers, discovered, {
          grants: grantsSnapshot,
          platform,
        });
        return merged.workers;
      });
      return sendJson(res, 200, {
        ok: true,
        paired: remotePaired,
        grant_controlled: true,
        is_local_hub: localHub,
        added: merged?.added || [],
        updated: merged?.updated || [],
        repaired: merged?.repaired || [],
        reconfirm_required: merged?.reconfirm_required || [],
        discovered_count: Array.isArray(discovered) ? discovered.length : 0,
        restart_required: false,
        grants: getDeviceGrants(configDir),
        ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
      });
    }
    const { merged } = applyScannedWorkers(configDir, discovered);
    return sendJson(res, 200, {
      ok: true,
      added: merged?.added || [],
      updated: merged?.updated || [],
      repaired: merged?.repaired || [],
      discovered_count: Array.isArray(discovered) ? discovered.length : Object.keys(discovered || {}).length,
      restart_required: true,
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
    });
  }

  // 8b. PATCH /workers/:key/transcript-excerpts（严格只修改单个布尔开关，不重建条目、不经由网络回传 command）
  const transcriptToggleMatch = /^\/workers\/([^/]+)\/transcript-excerpts$/.exec(subPath);
  if (transcriptToggleMatch && method === "PATCH") {
    if (isPairedGrantDevice(configDir)) {
      return sendError(res, 403, "配对受控模式禁止开启或修改过程摘录开关", "paired_transcript_forbidden");
    }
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
      restart_required: true,
    });
  }

  // 8c. POST /workers/:key/upgrade（按单个助手预览或执行安全模板升级；写前重读并校验指纹，保留所有个性化设置）
  const upgradeMatch = /^\/workers\/([^/]+)\/upgrade$/.exec(subPath);
  if (upgradeMatch && method === "POST") {
    if (isPairedGrantDevice(configDir)) {
      return sendError(res, 403, "配对受控模式固定使用受限命令模板，不支持普通全权限模板升级", "paired_template_upgrade_forbidden");
    }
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
      ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
    });
  }

  // 9. PUT /workers/:key & DELETE /workers/:key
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
      const { grantControlled, localHub, remotePaired } = getModeFlags();
      if (remotePaired) {
        if (kind === "script") {
          return sendError(res, 403, "配对受控模式当前不开放脚本 Worker", "paired_script_forbidden");
        }
        return sendError(
          res,
          403,
          "配对受控模式禁止自定义覆盖 Worker 执行命令，请通过本机授权接口授权工具与隔离目录",
          "paired_custom_command_forbidden"
        );
      }
      if (grantControlled && localHub && kind !== "script") {
        return sendError(
          res,
          403,
          "本机授权模式禁止直接覆盖 Agent 执行命令，请先扫描并通过本机授权接口授权工具与隔离目录",
          "local_grant_custom_command_forbidden"
        );
      }
      if (kind !== "agent" && kind !== "script") {
        return sendError(res, 400, "kind 仅支持 agent 或 script", "invalid_worker_kind");
      }
      const existingForKey = loadWorkersJson(configDir).find((w) => w && w.key === workerKey) || null;
      // 内嵌本机新增/保存脚本时，在试跑与写盘前拒绝与非脚本工具重名，避免无意覆盖 CLI 工具。
      if (grantControlled && localHub && kind === "script" && existingForKey && !isScriptEntry(existingForKey)) {
        return sendError(
          res,
          409,
          `已存在同名非脚本工具「${workerKey}」，请换一个脚本名称（key）以避免覆盖`,
          "worker_key_conflict"
        );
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
      if (kind === "script" && approvalPolicy === "risk") {
        return sendError(
          res,
          400,
          "script 类型 Worker 不支持 approval_policy=risk（请改用 never 或 always）",
          "invalid_approval_policy"
        );
      }

      // 编辑同类型 agent Worker 时若请求未传 resume_command / output_mode / save_transcript_excerpts，保留既有值；
      // 切换 script <-> agent 时严格隔离，绝不跨类型继承字段。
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

      const existingScript = kind === "script" && grantControlled && localHub && isScriptEntry(existingForKey)
        ? existingForKey
        : null;
      const effectiveApprovalPolicy = approvalPolicy || (existingScript ? normalizeScriptApprovalPolicy(existingScript.approval_policy) : "");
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
        ...(effectiveApprovalPolicy ? { approval: effectiveApprovalPolicy } : {}),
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
          // 未传且原有未写时保持省略，由 resolveTranscriptExcerptsEnabled 决定默认值（T3 默认开，Claude/Codex 默认关）。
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

      let regrantRequired = false;
      const isLocalHubScript = grantControlled && localHub && entryKind === "script";
      const toSave = isLocalHubScript
        ? {
            ...entry,
            key: workerKey,
            // 本机中台脚本管理保持个人版能力，但默认禁用且受本机授权约束，必须显式授予「信任模式」才可执行并沿用原审批策略。
            enabled: false,
            grant_managed: true,
            workspace_root: "",
            save_transcript_excerpts: false,
          }
        : { ...entry, key: workerKey };
      if (isLocalHubScript) {
        const existingBeforeSave = loadWorkersJson(configDir).find((w) => w && w.key === workerKey) || null;
        if (existingBeforeSave && !isScriptEntry(existingBeforeSave)) {
          return sendError(
            res,
            409,
            `已存在同名非脚本工具「${workerKey}」，请换一个脚本名称（key）以避免覆盖`,
            "worker_key_conflict"
          );
        }
        const grantsBefore = getDeviceGrants(configDir);
        if (grantsBefore.corrupted) {
          return sendError(
            res,
            400,
            "本机授权文件已损坏或不可信，已取消保存脚本并保留原配置",
            grantsBefore.disabled_reason || "grants_corrupted"
          );
        }
        if (grantsBefore.grants?.[workerKey]) {
          const prev = existingBeforeSave;
          const prevSchemaSig = canonicalJson(prev?.args_schema || {});
          const nextSchemaSig = canonicalJson(toSave.args_schema || {});
          const prevApproval = prev ? normalizeScriptApprovalPolicy(prev.approval_policy) : "";
          const nextApproval = normalizeScriptApprovalPolicy(toSave.approval_policy);
          const changedSensitive =
            !prev ||
            String(prev.command || "").trim() !== String(toSave.command || "").trim() ||
            String(prev.cwd || "").trim() !== String(toSave.cwd || "").trim() ||
            prevApproval !== nextApproval ||
            prevSchemaSig !== nextSchemaSig;
          if (changedSensitive) {
            const rev = ensureWorkerGrantRevoked(configDir, workerKey);
            if (!rev.ok) {
              return sendError(res, rev.status, rev.message, rev.code);
            }
            regrantRequired = rev.revoked;
          }
        }
      }

      upsertWorkerEntry(configDir, toSave, { kind: entryKind });
      return sendJson(res, 200, {
        ok: true,
        worker: redactDeep(toSave),
        dry_test: dryTestResult ? redactDeep(dryTestResult) : null,
        restart_required: true,
        ...(isLocalHubScript
          ? {
              requires_trusted_grant: true,
              regrant_required: regrantRequired,
              grants: getDeviceGrants(configDir),
              ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
            }
          : {}),
      });
    }

    if (method === "DELETE") {
      const existingList = loadWorkersJson(configDir);
      const existing = existingList.find((w) => w && w.key === workerKey);
      if (!existing) {
        return sendError(res, 404, `未找到 Worker: ${workerKey}`, "worker_not_found");
      }
      const { grantControlled } = getModeFlags();
      if (grantControlled) {
        const rev = ensureWorkerGrantRevoked(configDir, workerKey);
        if (!rev.ok) {
          return sendError(res, rev.status, rev.message, rev.code);
        }
      }
      const referencedScripts = findReferencedScriptsUnderConfigDir(existing, configDir, { homeDir, platform }) || [];
      removeWorkerEntry(configDir, workerKey);
      return sendJson(res, 200, {
        ok: true,
        removed: workerKey,
        referenced_scripts: referencedScripts,
        restart_required: true,
      });
    }
  }

  // 10. GET /t3-auth
  if (method === "GET" && subPath === "/t3-auth") {
    return sendJson(res, 200, {
      ok: true,
      ...listT3AuthItems({ configDir, env: processEnv, homeDir }),
    });
  }

  // 11. POST /t3-auth/pair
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

  // 12. POST /t3-auth/revoke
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

  // 13. PUT /imessage
  if (method === "PUT" && subPath === "/imessage") {
    if (isRemotePairedDevice(configDir, { mode: modeOverride })) {
      return sendError(res, 403, "配对受控模式不开放 iMessage 唤醒通道", "paired_imessage_forbidden");
    }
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

  // 14. POST /imessage/test
  if (method === "POST" && subPath === "/imessage/test") {
    if (isRemotePairedDevice(configDir, { mode: modeOverride })) {
      return sendError(res, 403, "配对受控模式不开放 iMessage 唤醒通道", "paired_imessage_forbidden");
    }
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

  // 15. 受控设备本机授权、离线暂停与永久撤权接口（仅本机回环 + CSRF 守卫开放）
  if (subPath === "/grants" || subPath.startsWith("/grants/")) {
    const { grantControlled, localHub, remotePaired } = getModeFlags();
    if (!grantControlled) {
      return sendError(res, 400, "当前节点不是配对本机授权模式", "not_paired_grant_device");
    }

    if (method === "GET" && subPath === "/grants") {
      return sendJson(res, 200, {
        ok: true,
        paired: remotePaired,
        grant_controlled: true,
        is_local_hub: localHub,
        grants: getDeviceGrants(configDir),
      });
    }

    const grantWorkerMatch = /^\/grants\/workers\/([^/]+)$/.exec(subPath);
    if ((method === "POST" && subPath === "/grants/worker") || (grantWorkerMatch && method === "PUT")) {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
      }
      const badCtrl = controlKeysIn(body);
      if (badCtrl.length > 0) {
        return sendError(res, 400, `禁止传入执行控制字段: ${badCtrl.join(", ")}`, "exec_control_key_forbidden");
      }
      let workerKey = "";
      if (grantWorkerMatch) {
        try {
          workerKey = decodeURIComponent(grantWorkerMatch[1]).trim();
        } catch {
          return sendError(res, 400, "Worker key 编码非法", "invalid_worker_key");
        }
      } else {
        workerKey = String(body.workerKey ?? body.worker_key ?? "").trim();
      }
      const workspaceName = String(body.workspaceName ?? body.workspace_name ?? body.workspace ?? "").trim();
      const rawPath = String(body.path ?? "").trim();
      const mode = body.mode !== undefined ? body.mode : undefined;
      const accessLevel =
        body.accessLevel !== undefined
          ? body.accessLevel
          : (body.access_level !== undefined ? body.access_level : undefined);
      const confirmCommandChange = Boolean(body.confirmCommandChange ?? body.confirm_command_change);
      let view;
      try {
        view = grantDeviceWorker(
          configDir,
          { workerKey, workspaceName, path: rawPath, mode, accessLevel, confirmCommandChange },
          { homeDir, platform }
        );
      } catch (err) {
        return sendError(
          res,
          Number(err?.statusCode) || 400,
          redactLocalNodeText(err?.message || "本机授权失败"),
          err?.code || "grant_worker_failed"
        );
      }
      return sendJson(res, 200, {
        ok: true,
        grants: view,
        ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
      });
    }

    if (method === "GET" && subPath === "/grants/confirmations") {
      const view = getDeviceGrants(configDir);
      return sendJson(res, 200, {
        ok: true,
        pending_confirmations: view.pending_confirmations || [],
        recent_confirmations: view.recent_confirmations || [],
        grant_modes: [...GRANT_MODES],
        grant_access_levels: [...GRANT_ACCESS_LEVELS],
      });
    }

    const confirmDecideMatch = /^\/grants\/confirmations\/([^/]+)\/decide$/.exec(subPath);
    if (method === "POST" && (subPath === "/grants/confirmations/decide" || confirmDecideMatch)) {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
      }
      let confirmationKey = "";
      if (confirmDecideMatch) {
        try {
          confirmationKey = decodeURIComponent(confirmDecideMatch[1]).trim();
        } catch {
          return sendError(res, 400, "confirmation_key 编码非法", "invalid_confirmation_key");
        }
      } else {
        confirmationKey = String(body.confirmation_key ?? body.confirmationKey ?? "").trim();
      }
      if (!confirmationKey) {
        return sendError(res, 400, "缺少 confirmation_key", "missing_confirmation_key");
      }
      const decision = String(body.decision ?? "").trim();
      if (!decision) {
        return sendError(res, 400, "缺少确认决定（approved / rejected）", "missing_decision");
      }
      let record;
      try {
        record = decideDevicePendingConfirmation(configDir, confirmationKey, { decision });
      } catch (err) {
        return sendError(
          res,
          Number(err?.statusCode) || 400,
          redactLocalNodeText(err?.message || "处理本机确认失败"),
          err?.code || "confirmation_decide_failed"
        );
      }
      const sanitizedRecord = {
        confirmation_id: record.confirmation_id,
        confirmation_key: record.confirmation_key,
        worker_key: record.worker_key,
        task_id: record.task_id,
        execution_round: record.execution_round,
        workspace: record.workspace,
        mode: record.mode,
        access_level: record.access_level,
        decision: record.decision,
        issued_at: record.issued_at,
        expires_at: record.expires_at,
        used_at: record.used_at ?? null,
      };
      return sendJson(res, 200, {
        ok: true,
        confirmation: sanitizedRecord,
        grants: getDeviceGrants(configDir),
      });
    }

    if (grantWorkerMatch && method === "DELETE") {
      let workerKey = "";
      try {
        workerKey = decodeURIComponent(grantWorkerMatch[1]).trim();
      } catch {
        return sendError(res, 400, "Worker key 编码非法", "invalid_worker_key");
      }
      const workspaceName = String(url.searchParams.get("workspace") || "").trim();
      let view;
      try {
        view = revokeDeviceWorkerGrant(configDir, workerKey, { workspaceName });
      } catch (err) {
        const safe = sanitizeGrantWriteError(err, "撤销工具授权失败");
        return sendError(res, safe.status, safe.message, safe.code);
      }
      return sendJson(res, 200, {
        ok: true,
        worker_key: workerKey,
        ...(workspaceName ? { workspace: workspaceName } : {}),
        grants: view,
        ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
      });
    }

    if (method === "POST" && subPath === "/grants/disable") {
      const body = await readJsonBody(req).catch(() => ({}));
      let view;
      try {
        view = disableDeviceLocal(configDir, {
          reason: String(body?.reason || "disabled_by_user"),
        });
      } catch (err) {
        return sendError(
          res,
          Number(err?.statusCode) || 400,
          redactLocalNodeText(err?.message || "离线暂停失败"),
          err?.code || "disable_failed"
        );
      }
      return sendJson(res, 200, {
        ok: true,
        grants: view,
        connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
        cancellation_notice: DEVICE_CANCELLATION_NOTICE,
      });
    }

    if (method === "POST" && subPath === "/grants/enable") {
      let view;
      try {
        view = enableDeviceLocal(configDir);
      } catch (err) {
        return sendError(
          res,
          Number(err?.statusCode) || 400,
          redactLocalNodeText(err?.message || "恢复启用失败"),
          err?.code || "enable_failed"
        );
      }
      return sendJson(res, 200, {
        ok: true,
        grants: view,
        connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
      });
    }

    if (method === "POST" && subPath === "/grants/revoke") {
      const body = await readJsonBody(req).catch(() => ({}));
      let out;
      try {
        out = revokeDeviceLocal(configDir, {
          reason: String(body?.reason || "revoked_locally"),
          wipeCredentials: body?.wipe_credentials !== false,
          clearSessions: body?.clear_sessions !== false,
        });
      } catch (err) {
        const safe = sanitizeGrantWriteError(err, "永久撤权失败");
        return sendError(res, safe.status, safe.message, safe.code);
      }
      return sendJson(res, 200, {
        ok: true,
        credentials_wiped: out.credentials_wiped,
        sessions_cleared: out.sessions_cleared,
        grants: getDeviceGrants(configDir),
        connection: buildConnectionSummary({ configDir, env: processEnv, platform, homeDir, modeOverride }),
        ...listLocalWorkersPayload({ configDir, env: processEnv, homeDir, platform, modeOverride }),
        cancellation_notice: out.cancellation_notice,
      });
    }
  }

  return sendError(res, 404, `未知本机节点接口: ${method} ${subPath}`, "not_found");
}
