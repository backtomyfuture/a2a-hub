// 控制台远程设备设置白名单校验、能力快照清洗与 doctor 诊断报告脱敏（纯核心域）。
// 安全红线：
// 1. 远程通道仅允许修改 iMessage 提醒开关/白名单（AH_IMESSAGE_WAKE / AH_IMESSAGE_WAKE_TARGETS）、工作区根目录与已有 Worker 的执行过程留痕开关；
// 2. 严禁通过远程通道暴露或改写任何自定义 Worker 的 EXEC_CONTROL_KEYS、新增/删除 Worker 或修改敏感认证凭据；
// 3. doctor 检查明细与错误消息在设备上报前与 Hub 接收时双重脱敏并截断，杜绝凭据经内存快照回流控制台。

import { controlKeysIn } from "./config.mjs";
import { TRANSCRIPT_EXCERPTS_SOURCES } from "./cli-catalog.mjs";
import {
  normalizeImessageWakeTargetsInput,
  REMOTE_EDITABLE_ENV_KEYS,
} from "./node-config.mjs";
import { redactSensitiveText } from "./receipt.mjs";
import { isEnLocale } from "./i18n.mjs";
import { validateImessageTarget } from "./wake-channels.mjs";

const ALLOWED_TRANSCRIPT_EXCERPTS_SOURCES = new Set(TRANSCRIPT_EXCERPTS_SOURCES);

export const MAX_DOCTOR_CHECKS = 50;
export const MAX_DOCTOR_MESSAGE_LEN = 240;
export const MAX_SETTINGS_TARGETS = 64;

export const ALLOWED_LOGIN_CLIS = Object.freeze(new Set(["claude", "codex"]));
export const ALLOWED_LOGIN_STATUS_CODES = Object.freeze(
  new Set(["logged_in", "login_required", "unknown"])
);

const LOGIN_DOCTOR_LABELS = Object.freeze({
  claude: "Claude Code",
  codex: "Codex CLI",
  "": "CLI",
});

const LOGIN_DOCTOR_ZH_TEXT = Object.freeze({
  logged_in: {
    claude: "已登录（登录不代表当前有可用额度）",
    codex: "已登录（登录不代表当前有可用额度）",
    "": "已登录（登录不代表当前有可用额度）",
  },
  login_required: {
    claude: "需登录；请在本机终端运行 claude auth login 完成登录（登录不代表当前有可用额度）",
    codex: "需登录；请在本机终端运行 codex login 完成登录（登录不代表当前有可用额度）",
    "": "需登录；请在本机终端重新登录后重试（登录不代表当前有可用额度）",
  },
  unknown: {
    claude: "暂无法确认；请确认本机 CLI 版本支持 auth status 后在终端检查（登录不代表当前有可用额度）",
    codex: "暂无法确认；请确认本机 CLI 版本支持 login status 后在终端检查（登录不代表当前有可用额度）",
    "": "暂无法确认；请在本机终端检查登录状态（登录不代表当前有可用额度）",
  },
});

const LOGIN_DOCTOR_EN_TEXT = Object.freeze({
  logged_in: {
    claude: "Signed in (signed-in status does not guarantee available quota).",
    codex: "Signed in (signed-in status does not guarantee available quota).",
    "": "Signed in (signed-in status does not guarantee available quota).",
  },
  login_required: {
    claude: "Sign-in required. Run `claude auth login` in a local terminal (signed-in status does not guarantee available quota).",
    codex: "Sign-in required. Run `codex login` in a local terminal (signed-in status does not guarantee available quota).",
    "": "Sign-in required. Sign in again in a local terminal and retry (signed-in status does not guarantee available quota).",
  },
  unknown: {
    claude: "Unable to confirm. Check that the local CLI supports `auth status` and retry in a local terminal (signed-in status does not guarantee available quota).",
    codex: "Unable to confirm. Check that the local CLI supports `login status` and retry in a local terminal (signed-in status does not guarantee available quota).",
    "": "Unable to confirm. Check login status in a local terminal (signed-in status does not guarantee available quota).",
  },
});

const EN_LOGIN_MESSAGE_PREFIX_RE = /^(?:Claude Code|Codex CLI|CLI)(?: \(#\d+\))? login status:/;

export function formatCliLoginDoctorMessage({ cli = "", code = "unknown", locale = "zh-CN", slot = 0 } = {}) {
  const normCli = ALLOWED_LOGIN_CLIS.has(String(cli || "").trim().toLowerCase())
    ? String(cli || "").trim().toLowerCase()
    : "";
  const normCode = ALLOWED_LOGIN_STATUS_CODES.has(String(code || "").trim().toLowerCase())
    ? String(code || "").trim().toLowerCase()
    : "unknown";
  const normSlot = Number.isInteger(slot) && slot >= 2 && slot <= MAX_DOCTOR_CHECKS ? slot : 0;
  const label = `${LOGIN_DOCTOR_LABELS[normCli]}${normSlot ? ` (#${normSlot})` : ""}`;
  if (isEnLocale(locale)) {
    return `${label} login status: ${LOGIN_DOCTOR_EN_TEXT[normCode][normCli]}`;
  }
  return `${label} 登录状态：${LOGIN_DOCTOR_ZH_TEXT[normCode][normCli]}`;
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "imessage",
  "worker_transcript_excerpts",
  "device_workspace_root",
  "worker_workspace_root",
]);
const ALLOWED_IMESSAGE_KEYS = new Set(["enabled", "targets"]);
const ALLOWED_WORKER_TRANSCRIPT_KEYS = new Set(["worker_key", "enabled"]);
const ALLOWED_DEVICE_WORKSPACE_KEYS = new Set(["mode", "path"]);
const ALLOWED_WORKER_WORKSPACE_KEYS = new Set(["worker_key", "mode", "path"]);
const ALLOWED_DEVICE_WORKSPACE_MODES = new Set(["default", "custom", "disabled"]);
const ALLOWED_WORKER_WORKSPACE_MODES = new Set(["inherit", "default", "custom", "disabled"]);
const MAX_WORKSPACE_ROOT_PATH_LEN = 1024;
const SAFE_WORKER_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALLOWED_REMOTE_SETTINGS_SOURCES = new Set(["default", "always_on"]);
const ALLOWED_DOCTOR_LEVELS = new Set(["OK", "WARN", "FAIL", "INFO"]);
const SAFE_CATEGORY_RE = /^[a-z0-9._-]{1,32}$/i;

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// 严格白名单校验远程设备设置补丁（Hub 下发前与设备落盘前共用，防 Hub 失陷穿透）。
export function validateRemoteDeviceSettingsPatch(rawPatch) {
  if (!isPlainObject(rawPatch)) {
    return { ok: false, code: "invalid_settings_patch", error: "设置载荷必须是 JSON 对象" };
  }

  const topKeys = Object.keys(rawPatch);
  if (topKeys.length === 0) {
    return { ok: false, code: "empty_settings_patch", error: "至少需要提供一项要修改的设备设置" };
  }

  const badControlTop = controlKeysIn(rawPatch);
  if (badControlTop.length > 0) {
    return {
      ok: false,
      code: "forbidden_control_key",
      error: `禁止通过远程设置修改执行控制字段: ${badControlTop.join(", ")}`,
    };
  }

  const unknownTop = topKeys.filter((k) => !ALLOWED_TOP_LEVEL_KEYS.has(k));
  if (unknownTop.length > 0) {
    return {
      ok: false,
      code: "unknown_settings_key",
      error: `不支持的远程设备设置字段: ${unknownTop.join(", ")}`,
    };
  }

  const normalized = {};

  if (Object.prototype.hasOwnProperty.call(rawPatch, "imessage")) {
    const im = rawPatch.imessage;
    if (!isPlainObject(im)) {
      return { ok: false, code: "invalid_imessage_settings", error: "imessage 设置必须是 JSON 对象" };
    }
    const imKeys = Object.keys(im);
    if (imKeys.length === 0) {
      return { ok: false, code: "invalid_imessage_settings", error: "imessage 设置不能为空对象" };
    }
    const badImControl = controlKeysIn(im);
    if (badImControl.length > 0) {
      return {
        ok: false,
        code: "forbidden_control_key",
        error: `imessage 设置包含禁止字段: ${badImControl.join(", ")}`,
      };
    }
    const unknownIm = imKeys.filter((k) => !ALLOWED_IMESSAGE_KEYS.has(k));
    if (unknownIm.length > 0) {
      return {
        ok: false,
        code: "unknown_settings_key",
        error: `imessage 不支持的字段: ${unknownIm.join(", ")}`,
      };
    }
    const nextIm = {};
    if (Object.prototype.hasOwnProperty.call(im, "enabled")) {
      if (typeof im.enabled !== "boolean") {
        return { ok: false, code: "invalid_imessage_enabled", error: "imessage.enabled 必须是布尔值" };
      }
      nextIm.enabled = im.enabled;
    }
    if (Object.prototype.hasOwnProperty.call(im, "targets")) {
      const tRes = normalizeImessageWakeTargetsInput(im.targets);
      if (!tRes.ok) {
        return {
          ok: false,
          code: tRes.code || "invalid_wake_target",
          error: tRes.error || "iMessage 联系人白名单格式不合法",
        };
      }
      if (tRes.targets.length > MAX_SETTINGS_TARGETS) {
        return {
          ok: false,
          code: "too_many_targets",
          error: `允许接收提醒的联系人数量不能超过 ${MAX_SETTINGS_TARGETS} 个`,
        };
      }
      nextIm.targets = tRes.targets;
    }
    normalized.imessage = nextIm;
  }

  if (Object.prototype.hasOwnProperty.call(rawPatch, "device_workspace_root")) {
    const dwr = rawPatch.device_workspace_root;
    if (!isPlainObject(dwr)) {
      return { ok: false, code: "invalid_workspace_root", error: "device_workspace_root 必须是 JSON 对象" };
    }
    const badCtrl = controlKeysIn(dwr);
    if (badCtrl.length > 0) {
      return {
        ok: false,
        code: "forbidden_control_key",
        error: `禁止通过远程通道修改执行控制字段: ${badCtrl.join(", ")}`,
      };
    }
    const unknownKeys = Object.keys(dwr).filter((k) => !ALLOWED_DEVICE_WORKSPACE_KEYS.has(k));
    if (unknownKeys.length > 0) {
      return {
        ok: false,
        code: "unknown_settings_key",
        error: `device_workspace_root 仅允许 mode 与 path，禁止传入: ${unknownKeys.join(", ")}`,
      };
    }
    const mode = typeof dwr.mode === "string" ? dwr.mode.trim() : "";
    if (!ALLOWED_DEVICE_WORKSPACE_MODES.has(mode)) {
      return { ok: false, code: "invalid_workspace_root", error: "device_workspace_root.mode 必须是 default / custom / disabled" };
    }
    const next = { mode };
    if (mode === "custom") {
      const rootPath = typeof dwr.path === "string" ? dwr.path.trim() : "";
      if (!rootPath || rootPath.length > MAX_WORKSPACE_ROOT_PATH_LEN || /[\x00-\x1f\x7f]/.test(rootPath)) {
        return { ok: false, code: "invalid_workspace_root", error: "自定义目录路径不合法" };
      }
      next.path = rootPath;
    }
    normalized.device_workspace_root = next;
  }

  if (Object.prototype.hasOwnProperty.call(rawPatch, "worker_workspace_root")) {
    const wwr = rawPatch.worker_workspace_root;
    if (!isPlainObject(wwr)) {
      return { ok: false, code: "invalid_workspace_root", error: "worker_workspace_root 必须是 JSON 对象" };
    }
    const badCtrl = controlKeysIn(wwr);
    if (badCtrl.length > 0) {
      return {
        ok: false,
        code: "forbidden_control_key",
        error: `禁止通过远程通道修改执行控制字段: ${badCtrl.join(", ")}`,
      };
    }
    const unknownKeys = Object.keys(wwr).filter((k) => !ALLOWED_WORKER_WORKSPACE_KEYS.has(k));
    if (unknownKeys.length > 0) {
      return {
        ok: false,
        code: "unknown_settings_key",
        error: `worker_workspace_root 仅允许 worker_key / mode / path，禁止传入: ${unknownKeys.join(", ")}`,
      };
    }
    if (typeof wwr.worker_key !== "string") {
      return { ok: false, code: "invalid_worker_key", error: "worker_key 必须是字符串" };
    }
    const workerKey = wwr.worker_key.trim();
    if (!SAFE_WORKER_KEY_RE.test(workerKey)) {
      return { ok: false, code: "invalid_worker_key", error: "worker_key 格式不合法" };
    }
    const mode = typeof wwr.mode === "string" ? wwr.mode.trim() : "";
    if (!ALLOWED_WORKER_WORKSPACE_MODES.has(mode)) {
      return { ok: false, code: "invalid_workspace_root", error: "worker_workspace_root.mode 必须是 inherit / default / custom / disabled" };
    }
    const next = { worker_key: workerKey, mode };
    if (mode === "custom") {
      const rootPath = typeof wwr.path === "string" ? wwr.path.trim() : "";
      if (!rootPath || rootPath.length > MAX_WORKSPACE_ROOT_PATH_LEN || /[\x00-\x1f\x7f]/.test(rootPath)) {
        return { ok: false, code: "invalid_workspace_root", error: "自定义目录路径不合法" };
      }
      next.path = rootPath;
    }
    normalized.worker_workspace_root = next;
  }

  if (Object.prototype.hasOwnProperty.call(rawPatch, "worker_transcript_excerpts")) {
    const wt = rawPatch.worker_transcript_excerpts;
    if (!isPlainObject(wt)) {
      return { ok: false, code: "invalid_worker_transcript_excerpts", error: "worker_transcript_excerpts 必须是 JSON 对象" };
    }
    const badWtControl = controlKeysIn(wt);
    if (badWtControl.length > 0) {
      return {
        ok: false,
        code: "forbidden_control_key",
        error: `禁止通过远程通道修改 Worker 执行控制字段: ${badWtControl.join(", ")}`,
      };
    }
    const wtKeys = Object.keys(wt);
    const unknownWt = wtKeys.filter((k) => !ALLOWED_WORKER_TRANSCRIPT_KEYS.has(k));
    if (unknownWt.length > 0) {
      return {
        ok: false,
        code: "unknown_settings_key",
        error: `worker_transcript_excerpts 仅允许 worker_key 与 enabled，禁止传入: ${unknownWt.join(", ")}`,
      };
    }
    if (typeof wt.worker_key !== "string") {
      return { ok: false, code: "invalid_worker_key", error: "worker_key 必须是字符串" };
    }
    const workerKey = wt.worker_key.trim();
    if (!SAFE_WORKER_KEY_RE.test(workerKey)) {
      return { ok: false, code: "invalid_worker_key", error: "worker_key 格式不合法" };
    }
    if (typeof wt.enabled !== "boolean") {
      return { ok: false, code: "invalid_worker_transcript_excerpts", error: "worker_transcript_excerpts.enabled 必须是布尔值" };
    }
    normalized.worker_transcript_excerpts = { worker_key: workerKey, enabled: wt.enabled };
  }

  return { ok: true, patch: normalized };
}

// 脱敏并截断单条 doctor 消息（清除 ah_*、Bearer、sk-* 等凭据与控制字符）。
export function redactDoctorMessage(raw, maxLen = MAX_DOCTOR_MESSAGE_LEN) {
  const cleaned = redactSensitiveText(String(raw ?? ""))
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const limit = Math.max(16, Math.trunc(Number(maxLen) || MAX_DOCTOR_MESSAGE_LEN));
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit - 1)}…`;
}

// 清洗并双重脱敏设备 doctor 自检报告（设备上报前与 Hub 接收时各跑一次，限制条数与单条长度）。
export function sanitizeDoctorReport(
  raw,
  { requestId = "", maxChecks = MAX_DOCTOR_CHECKS, maxMessageLen = MAX_DOCTOR_MESSAGE_LEN, now = Date.now(), locale = "" } = {}
) {
  const src = isPlainObject(raw) ? raw : {};
  const rawChecks = Array.isArray(src.checks) ? src.checks : [];
  const cap = Math.max(1, Math.min(MAX_DOCTOR_CHECKS, Math.trunc(Number(maxChecks) || MAX_DOCTOR_CHECKS)));

  const checks = [];
  const summary = { ok: 0, warn: 0, fail: 0, info: 0 };

  for (const item of rawChecks) {
    if (checks.length >= cap) break;
    if (!item || typeof item !== "object") continue;
    const rawLevel = String(item.level || "INFO").trim().toUpperCase();
    const level = ALLOWED_DOCTOR_LEVELS.has(rawLevel) ? rawLevel : "INFO";
    const rawCat = String(item.category || "general").trim().toLowerCase();
    const category = SAFE_CATEGORY_RE.test(rawCat) ? rawCat : "general";
    if (category === "login") {
      // 登录检查项一律按白名单 cli/code 重建固定文案，绝不透传原始输出、邮箱、组织、路径、令牌或异常信息。
      const rawCli = String(item.cli || "").trim().toLowerCase();
      const cli = ALLOWED_LOGIN_CLIS.has(rawCli) ? rawCli : "";
      const rawCode = String(item.code || "").trim().toLowerCase();
      const code = ALLOWED_LOGIN_STATUS_CODES.has(rawCode) ? rawCode : "unknown";
      const rawSlot = Number(item.slot);
      const slot = Number.isInteger(rawSlot) && rawSlot >= 2 && rawSlot <= MAX_DOCTOR_CHECKS ? rawSlot : 0;
      const rawMsg = String(item.message !== undefined ? item.message : item.msg ?? "");
      const useEn = locale ? isEnLocale(locale) : EN_LOGIN_MESSAGE_PREFIX_RE.test(rawMsg.trim());
      const fixedLevel = code === "logged_in" ? "OK" : "WARN";
      const message = formatCliLoginDoctorMessage({
        cli,
        code,
        locale: useEn ? "en" : "zh-CN",
        slot,
      });
      checks.push({
        level: fixedLevel,
        category: "login",
        ...(cli ? { cli } : {}),
        code,
        ...(slot ? { slot } : {}),
        message,
      });
      if (fixedLevel === "OK") summary.ok += 1;
      else summary.warn += 1;
      continue;
    }
    const message = redactDoctorMessage(item.message !== undefined ? item.message : item.msg, maxMessageLen);
    if (!message) continue;
    checks.push({ level, category, message });
    if (level === "OK") summary.ok += 1;
    else if (level === "WARN") summary.warn += 1;
    else if (level === "FAIL") summary.fail += 1;
    else summary.info += 1;
  }

  const rawReqId = String(requestId || src.request_id || "").trim().slice(0, 128);
  const rawCheckedAt = Number(src.checked_at ?? src.reported_at ?? src.generated_at);
  const checkedAt = Number.isFinite(rawCheckedAt) && rawCheckedAt > 0 ? Math.trunc(rawCheckedAt) : now;
  const rawPlatform = String(src.platform || "").trim().slice(0, 32);

  return {
    request_id: rawReqId,
    checked_at: checkedAt,
    platform: rawPlatform,
    summary,
    checks,
  };
}

export function sanitizeSettingsApplyResult(raw, now = Date.now()) {
  if (!isPlainObject(raw)) return null;
  const rawAt = Number(raw.at);
  const changedKeys = Array.isArray(raw.changed_keys)
    ? [...new Set(raw.changed_keys.map((k) => String(k || "").trim()).filter((k) => k && k.length <= 64))].slice(0, 32)
    : [];
  return {
    request_id: String(raw.request_id || "").trim().slice(0, 128),
    at: Number.isFinite(rawAt) && rawAt > 0 ? Math.trunc(rawAt) : now,
    ok: Boolean(raw.ok),
    code: String(raw.code || "").trim().slice(0, 64),
    message: redactDoctorMessage(raw.message || "", MAX_DOCTOR_MESSAGE_LEN),
    changed_keys: changedKeys,
    restart_required: Boolean(raw.restart_required),
  };
}

// 清洗设备上报的能力快照（严格白名单，防止远端设备注入任意键污染状态快照）。
export function sanitizeDeviceCapabilities(raw, now = Date.now()) {
  if (!isPlainObject(raw)) return {};
  const out = {};

  if (Object.prototype.hasOwnProperty.call(raw, "imessage_wake_enabled")) {
    out.imessage_wake_enabled = Boolean(raw.imessage_wake_enabled);
  }
  if (Object.prototype.hasOwnProperty.call(raw, "remote_settings_enabled")) {
    out.remote_settings_enabled = Boolean(raw.remote_settings_enabled);
  }
  if (isPlainObject(raw.device_workspace_state)) {
    const dws = raw.device_workspace_state;
    const rawMode = String(dws.root_mode || "default").trim();
    const rootMode = ALLOWED_DEVICE_WORKSPACE_MODES.has(rawMode) ? rawMode : "default";
    const rootPath = typeof dws.root_path === "string" ? dws.root_path.slice(0, MAX_WORKSPACE_ROOT_PATH_LEN) : "";
    const configuredPath = typeof dws.configured_path === "string" ? dws.configured_path.slice(0, MAX_WORKSPACE_ROOT_PATH_LEN) : "";
    const suggestions = Array.isArray(dws.suggestions)
      ? dws.suggestions
          .filter((p) => typeof p === "string" && p.trim() && p.length <= MAX_WORKSPACE_ROOT_PATH_LEN)
          .slice(0, 8)
      : [];
    out.device_workspace_state = {
      root_mode: rootMode,
      root_path: rootPath,
      ...(rootMode === "custom" && configuredPath ? { configured_path: configuredPath } : {}),
      suggestions,
    };
  }
  if (Object.prototype.hasOwnProperty.call(raw, "supports_worker_transcript_toggle")) {
    out.supports_worker_transcript_toggle = Boolean(raw.supports_worker_transcript_toggle);
  }
  if (Array.isArray(raw.transcript_excerpts_sources)) {
    const cleanSources = [];
    const seenSources = new Set();
    for (const s of raw.transcript_excerpts_sources) {
      const norm = String(s || "").trim().toLowerCase();
      if (!ALLOWED_TRANSCRIPT_EXCERPTS_SOURCES.has(norm) || seenSources.has(norm)) continue;
      seenSources.add(norm);
      cleanSources.push(norm);
    }
    out.transcript_excerpts_sources = cleanSources;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "remote_settings_source")) {
    const src = String(raw.remote_settings_source || "").trim();
    out.remote_settings_source = ALLOWED_REMOTE_SETTINGS_SOURCES.has(src) ? src : "default";
  }
  if (isPlainObject(raw.imessage_config)) {
    const cfg = raw.imessage_config;
    const targets = [];
    const seen = new Set();
    if (Array.isArray(cfg.targets)) {
      for (const t of cfg.targets) {
        if (targets.length >= MAX_SETTINGS_TARGETS) break;
        const chk = validateImessageTarget(t);
        if (!chk.ok) continue;
        const dedupKey = chk.target.includes("@") ? chk.target.toLowerCase() : chk.target;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        targets.push(chk.target);
      }
    }
    const overriddenByEnv = Array.isArray(cfg.overridden_by_env)
      ? [...new Set(cfg.overridden_by_env.map((k) => String(k || "").trim()).filter((k) => REMOTE_EDITABLE_ENV_KEYS.has(k)))]
      : [];
    const supported = Boolean(cfg.supported);
    const enabled = Boolean(cfg.enabled);
    const ready = supported && enabled && targets.length > 0;
    out.imessage_config = {
      supported,
      enabled,
      ready,
      targets,
      overridden_by_env: overriddenByEnv,
    };
  }
  if (Object.prototype.hasOwnProperty.call(raw, "settings_apply")) {
    out.settings_apply = raw.settings_apply === null ? null : sanitizeSettingsApplyResult(raw.settings_apply, now);
  }

  return out;
}
