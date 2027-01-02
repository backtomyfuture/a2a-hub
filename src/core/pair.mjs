// 通用单 Hub 电脑短码配对核心引擎（Issue #75 A1）。
// 零外部依赖：仅使用 Node >= 24 内置模块与现有 HubStore meta / idempotency / devices 事务。
// 安全红线：
// 1. 仅持久化客户端私有随机值的 SHA-256 hex 摘要，绝不落盘明文 secret 或长期设备令牌；
// 2. 兑换在单笔 SQLite BEGIN IMMEDIATE 事务内完成状态抢占、冲突复核、幂等登记与设备凭据签发；
// 3. 仅在机主核对并确认同 ID 重新绑定后轮换凭据，保留暂停和备注；
// 4. 所有配对状态限定在当前 Hub 实例的 meta 表，支持重启恢复、到期标记与定期清理。

import crypto from "node:crypto";
import { RESERVED_AGENT_IDS, isValidAgentId, timingSafeEqualStr } from "./access.mjs";
import { EXEC_CONTROL_KEYS } from "./config.mjs";
import { isEnLocale } from "./i18n.mjs";

export const PAIR_META_PREFIX = "pair:session:";
export const PAIR_IDEMPOTENCY_SCOPE = "pair_exchange";
export const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 字符，去除 0/O/1/I/L 防抄错
export const DEFAULT_PAIR_TTL_MS = 10 * 60_000;
export const MIN_PAIR_TTL_MS = 50;
export const MAX_PAIR_TTL_MS = 15 * 60_000;
export const DEFAULT_PAIR_RETENTION_MS = 24 * 3600_000;
export const DEFAULT_POLL_INTERVAL_SEC = 2;
export const MAX_FAILED_SECRET_ATTEMPTS = 5;
export const MAX_ACTIVE_PENDING_PAIRS = 10;

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function isValidSecretHash(raw) {
  return typeof raw === "string" && /^[a-f0-9]{64}$/i.test(raw.trim());
}

export function normalizeUserCode(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  for (const ch of cleaned) {
    if (!USER_CODE_ALPHABET.includes(ch)) return "";
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function resolveDevicePairingEnabled(env = process.env) {
  const raw = String(env?.AH_DEVICE_PAIRING ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_ENV_VALUES.has(raw);
}

function resolveTtlMs(explicitTtlMs, env) {
  const raw = explicitTtlMs !== undefined ? explicitTtlMs : env?.AH_PAIR_TTL_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= MIN_PAIR_TTL_MS) {
      return Math.min(MAX_PAIR_TTL_MS, Math.trunc(n));
    }
  }
  return DEFAULT_PAIR_TTL_MS;
}

function resolveRetentionMs(explicitRetentionMs, env) {
  const raw = explicitRetentionMs !== undefined ? explicitRetentionMs : env?.AH_PAIR_RETENTION_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return Math.trunc(n);
    }
  }
  return DEFAULT_PAIR_RETENTION_MS;
}

function generateUserCode() {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

function hasForbiddenExecKeys(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenExecKeys(item, depth + 1));
  for (const [k, v] of Object.entries(value)) {
    if (EXEC_CONTROL_KEYS.has(k) || k === "__proto__" || k === "prototype" || k === "constructor") {
      return true;
    }
    if (hasForbiddenExecKeys(v, depth + 1)) return true;
  }
  return false;
}

function sanitizeCapabilities(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  const copyStr = (key, maxLen = 80) => {
    if (raw[key] === undefined || raw[key] === null) return;
    const s = String(raw[key]).trim().slice(0, maxLen);
    if (s) out[key] = s;
  };
  copyStr("cli_version", 32);
  copyStr("platform", 32);
  copyStr("arch", 32);
  copyStr("hostname", 64);
  return out;
}

function tMsg(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

function failResult(statusCode, code, message, { extra = null, headers = null } = {}) {
  return {
    ok: false,
    statusCode,
    code,
    message,
    ...(extra ? { extra } : {}),
    ...(headers ? { headers } : {}),
  };
}

export function createPairRateLimiter({
  startIpMax = 10,
  lookupMax = 20,
  confirmMax = 20,
  exchangeIpMax = 60,
  exchangePairMax = 30,
  windowMs = 60_000,
  maxKeys = 4096,
} = {}) {
  const buckets = new Map();

  const pruneIfLarge = (ts) => {
    if (buckets.size < maxKeys) return;
    for (const [k, v] of buckets.entries()) {
      if (!v.length || ts - v[v.length - 1] >= windowMs) {
        buckets.delete(k);
      }
      if (buckets.size < maxKeys / 2) break;
    }
  };

  const checkWindow = (key, limit, ts) => {
    if (!Number.isFinite(limit) || limit <= 0) return { ok: true, retryAfterSec: 0 };
    pruneIfLarge(ts);
    const list = (buckets.get(key) || []).filter((t) => ts - t < windowMs);
    if (list.length >= limit) {
      const oldest = list[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (ts - oldest)) / 1000));
      buckets.set(key, list);
      return { ok: false, retryAfterSec };
    }
    list.push(ts);
    buckets.set(key, list);
    return { ok: true, retryAfterSec: 0 };
  };

  return {
    checkStart(ip, ts) {
      return checkWindow(`start:ip:${ip || "unknown"}`, startIpMax, ts);
    },
    checkLookup(ip, ts) {
      return checkWindow(`lookup:ip:${ip || "unknown"}`, lookupMax, ts);
    },
    checkConfirm(ip, ts) {
      return checkWindow(`confirm:ip:${ip || "unknown"}`, confirmMax, ts);
    },
    checkExchange(ip, pairId, ts) {
      const r1 = checkWindow(`exchange:ip:${ip || "unknown"}`, exchangeIpMax, ts);
      if (!r1.ok) return r1;
      return checkWindow(`exchange:pair:${pairId || "unknown"}`, exchangePairMax, ts);
    },
    clear() {
      buckets.clear();
    },
  };
}

export function inspectDeviceConflict(store, deviceId) {
  if (!store || !deviceId) return null;
  const existingDev = typeof store.getDevice === "function" ? store.getDevice(deviceId) : null;
  if (existingDev) return null;
  const existingCtl = typeof store.getController === "function" ? store.getController(deviceId) : null;
  const existingAg = typeof store.getAgent === "function" ? store.getAgent(deviceId) : null;
  if (existingCtl || existingAg) {
    return {
      code: "id_conflict",
      msgZh: `设备 ID「${deviceId}」与已有助手或控制端冲突，请改用其他设备 ID`,
      msgEn: `Device ID "${deviceId}" conflicts with an existing agent or controller; choose another device ID`,
    };
  }
  return null;
}

function deviceBindingSnapshot(store, id) {
  const row = store.stmt("SELECT token_hash, created_at FROM devices WHERE id = ?").get(id);
  return row ? sha256Hex(JSON.stringify([row.token_hash, row.created_at])) : "";
}

function serializePairPublic(session, existingDevice = null) {
  const displayName = session.name_provided
    ? (session.name || session.device_id)
    : (existingDevice?.name || session.device_id);
  const displaySummary = session.summary_provided
    ? (session.summary || "")
    : (existingDevice?.summary || "");
  return {
    pair_id: session.id,
    user_code: session.user_code,
    device_id: session.device_id,
    name: displayName,
    platform: session.platform || "",
    os_info: session.os_info || "",
    summary: displaySummary,
    capabilities: session.capabilities || {},
    status: session.status,
    existing_device: Boolean(session.lookup_binding),
    created_at: session.created_at,
    expires_at: session.expires_at,
    ...(session.decided_at ? { decided_at: session.decided_at } : {}),
    ...(session.exchanged_at ? { exchanged_at: session.exchanged_at } : {}),
  };
}

export class PairService {
  constructor({
    store,
    broker = null,
    hubDeviceId = "",
    env = process.env,
    envResolver = null,
    now = () => Date.now(),
    ttlMs = undefined,
    retentionMs = undefined,
    pollIntervalSec = DEFAULT_POLL_INTERVAL_SEC,
    maxActivePending = MAX_ACTIVE_PENDING_PAIRS,
    maxFailedAttempts = MAX_FAILED_SECRET_ATTEMPTS,
    rateLimiter = null,
  } = {}) {
    if (!store) throw new Error("PairService requires a HubStore instance");
    this.store = store;
    this.broker = broker;
    this.hubDeviceId = hubDeviceId;
    this._env = env;
    this._envResolver = typeof envResolver === "function" ? envResolver : null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this._explicitTtlMs = ttlMs;
    this._explicitRetentionMs = retentionMs;
    this.pollIntervalSec = Math.min(30, Math.max(1, Math.trunc(Number(pollIntervalSec) || DEFAULT_POLL_INTERVAL_SEC)));
    this.maxActivePending = Math.max(1, Math.trunc(Number(maxActivePending) || MAX_ACTIVE_PENDING_PAIRS));
    this.maxFailedAttempts = Math.max(1, Math.trunc(Number(maxFailedAttempts) || MAX_FAILED_SECRET_ATTEMPTS));
    this.rateLimiter = rateLimiter || createPairRateLimiter();
  }

  _activeEnv() {
    return this._envResolver ? (this._envResolver() || this._env || process.env) : (this._env || process.env);
  }

  isEnabled() {
    return resolveDevicePairingEnabled(this._activeEnv());
  }

  getCapabilityStatus({ locale = "zh-CN" } = {}) {
    const enabled = this.isEnabled();
    return {
      device_pairing: enabled,
      device_pairing_reason: enabled
        ? ""
        : tMsg(
            locale,
            "当前中台已关闭设备短码配对（AH_DEVICE_PAIRING=0）。请移除关闭项并重启中台后重新配对。",
            "Device pairing is disabled on this hub (AH_DEVICE_PAIRING=0). Re-enable pairing and restart the hub."
          ),
    };
  }

  _ttlMs() {
    return resolveTtlMs(this._explicitTtlMs, this._activeEnv());
  }

  _retentionMs() {
    return resolveRetentionMs(this._explicitRetentionMs, this._activeEnv());
  }

  _metaKey(pairId) {
    return `${PAIR_META_PREFIX}${pairId}`;
  }

  _loadSessionById(pairId) {
    const raw = this.store.getMeta(this._metaKey(pairId), null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  _saveSession(session) {
    this.store.setMeta(this._metaKey(session.id), JSON.stringify(session));
  }

  _loadAllSessions() {
    const rows = this.store.listMetaByPrefix(PAIR_META_PREFIX);
    const out = [];
    for (const row of rows) {
      if (!row?.key || !row.key.startsWith(PAIR_META_PREFIX)) continue;
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === "object" && parsed.id) {
          out.push(parsed);
        }
      } catch {
        // 清理损坏的元数据条目
        this.store.deleteMeta(row.key);
      }
    }
    return out;
  }

  _findLatestByUserCode(normCode) {
    const all = this._loadAllSessions();
    let best = null;
    for (const s of all) {
      if (s.user_code !== normCode) continue;
      if (!best || Number(s.created_at || 0) > Number(best.created_at || 0)) {
        best = s;
      }
    }
    return best;
  }

  _pruneLocked(ts) {
    const retentionMs = this._retentionMs();
    const all = this._loadAllSessions();
    let expiredCount = 0;
    let deletedCount = 0;
    for (const s of all) {
      const exp = Number(s.expires_at || 0);
      const isActiveStatus = s.status === "pending" || s.status === "confirmed";
      if (isActiveStatus && ts >= exp) {
        s.status = "expired";
        s.decided_at = s.decided_at || ts;
        expiredCount += 1;
        if (ts >= exp + retentionMs) {
          this.store.deleteMeta(this._metaKey(s.id));
          deletedCount += 1;
        } else {
          this._saveSession(s);
        }
        continue;
      }
      if (!isActiveStatus) {
        const refTs = Number(s.exchanged_at || s.decided_at || exp || s.created_at || 0);
        if (ts >= refTs + retentionMs || ts >= exp + retentionMs) {
          this.store.deleteMeta(this._metaKey(s.id));
          deletedCount += 1;
        }
      }
    }
    return { expiredCount, deletedCount };
  }

  pruneExpired(ts = this.now()) {
    return this.store.transaction(() => this._pruneLocked(Number(ts)));
  }

  expireAllPending(ts = this.now()) {
    const nowTs = Number(ts);
    return this.store.transaction(() => {
      const all = this._loadAllSessions();
      let expiredCount = 0;
      for (const s of all) {
        if (s.status === "pending" || s.status === "confirmed") {
          s.status = "expired";
          s.decided_at = nowTs;
          s.decided_by = "disabled";
          this._saveSession(s);
          expiredCount += 1;
        }
      }
      return { expiredCount };
    });
  }

  listSessions() {
    return this._loadAllSessions()
      .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
      .map(serializePairPublic);
  }

  start(payload = {}, { ip = "unknown", hubOrigin = "", locale = "zh-CN" } = {}) {
    if (!this.isEnabled()) {
      return failResult(
        403,
        "pairing_disabled",
        tMsg(locale, "当前中台已关闭设备短码配对", "Device pairing is disabled on this hub")
      );
    }
    const ts = Number(this.now());
    const lim = this.rateLimiter.checkStart(ip, ts);
    if (!lim.ok) {
      return failResult(
        429,
        "rate_limited",
        tMsg(locale, "发起配对过于频繁，请稍后再试", "Too many pairing requests; please retry later"),
        { extra: { retry_after: lim.retryAfterSec }, headers: { "Retry-After": String(lim.retryAfterSec) } }
      );
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return failResult(400, "invalid_body", tMsg(locale, "请求体必须是 JSON 对象", "Request body must be a JSON object"));
    }
    if (hasForbiddenExecKeys(payload)) {
      return failResult(
        400,
        "exec_control_key_forbidden",
        tMsg(locale, "配对请求不允许携带执行控制字段", "Execution-control keys are not allowed in pairing requests")
      );
    }

    const rawDeviceId = payload.device_id;
    if (typeof rawDeviceId !== "string" || !rawDeviceId.trim()) {
      return failResult(
        400,
        "invalid_device_id",
        tMsg(locale, "缺少合法的 device_id", "Missing or invalid device_id")
      );
    }
    const deviceId = rawDeviceId.trim();
    if (deviceId.length > 64 || RESERVED_AGENT_IDS.has(deviceId) || !isValidAgentId(deviceId)) {
      return failResult(
        400,
        "invalid_device_id",
        tMsg(
          locale,
          "device_id 仅支持 1~64 位字母、数字、点、下划线或短横线，且不可为系统保留字",
          "device_id must be 1-64 chars of [A-Za-z0-9._-] and not reserved"
        )
      );
    }

    if (payload.name !== undefined && payload.name !== null && typeof payload.name !== "string") {
      return failResult(400, "invalid_name", tMsg(locale, "设备名称 name 必须是字符串", "Device name must be a string"));
    }
    const trimmedName = typeof payload.name === "string" ? payload.name.trim().slice(0, 80) : "";
    const nameProvided = trimmedName.length > 0;
    const name = nameProvided ? trimmedName : deviceId;

    if (!isValidSecretHash(payload.secret_hash)) {
      return failResult(
        400,
        "invalid_secret_hash",
        tMsg(
          locale,
          "secret_hash 必须是 64 位十六进制 SHA-256 摘要",
          "secret_hash must be a 64-character hex SHA-256 digest"
        )
      );
    }
    const secretHash = payload.secret_hash.trim().toLowerCase();
    const platform = typeof payload.platform === "string" ? payload.platform.trim().slice(0, 40) : "";
    const osInfo = typeof payload.os_info === "string" ? payload.os_info.trim().slice(0, 120) : "";
    const summaryProvided = typeof payload.summary === "string";
    const summary = summaryProvided ? payload.summary.trim().slice(0, 500) : "";
    const capabilities = sanitizeCapabilities(payload.capabilities);
    const ttlMs = this._ttlMs();

    return this.store.transaction(() => {
      this._pruneLocked(ts);

      if (deviceId === this.hubDeviceId) return failResult(409, "id_conflict", tMsg(locale, "Hub 本机无需配对，请使用其他设备 ID", "The embedded device cannot be paired"));
      const conflict = inspectDeviceConflict(this.store, deviceId);
      if (conflict) {
        return failResult(409, conflict.code, tMsg(locale, conflict.msgZh, conflict.msgEn));
      }

      const all = this._loadAllSessions();
      const activeCodes = new Set();
      let activePending = 0;
      for (const s of all) {
        if ((s.status === "pending" || s.status === "confirmed") && Number(s.expires_at) > ts) {
          activeCodes.add(s.user_code);
          if (s.status === "pending") activePending += 1;
        }
      }
      if (activePending >= this.maxActivePending) {
        return failResult(
          429,
          "too_many_pending_pairs",
          tMsg(
            locale,
            "当前待确认的配对请求过多，请先处理或等待过期后再试",
            "Too many pending pairing requests; confirm, reject, or wait for existing ones to expire"
          ),
          { extra: { retry_after: 30 }, headers: { "Retry-After": "30" } }
        );
      }

      let userCode = "";
      for (let attempt = 0; attempt < 16; attempt++) {
        const candidate = generateUserCode();
        if (!activeCodes.has(candidate)) {
          userCode = candidate;
          break;
        }
      }
      if (!userCode) {
        return failResult(
          503,
          "code_generation_failed",
          tMsg(locale, "生成配对短码失败，请重试", "Failed to generate pairing code; please retry")
        );
      }

      const pairId = `pair_${crypto.randomBytes(18).toString("base64url")}`;
      const expiresAt = ts + ttlMs;
      const session = {
        id: pairId,
        user_code: userCode,
        secret_hash: secretHash,
        device_id: deviceId,
        name,
        name_provided: nameProvided,
        platform,
        os_info: osInfo,
        summary,
        summary_provided: summaryProvided,
        capabilities,
        status: "pending",
        failed_attempts: 0,
        created_at: ts,
        expires_at: expiresAt,
        decided_at: null,
        decided_by: "",
        exchanged_at: null,
      };
      this._saveSession(session);

      const cleanOrigin = String(hubOrigin || "").replace(/\/+$/, "");
      const verificationUrl = cleanOrigin ? `${cleanOrigin}/pair` : "/pair";
      return {
        ok: true,
        statusCode: 201,
        data: {
          ok: true,
          pair_id: pairId,
          user_code: userCode,
          verification_url: verificationUrl,
          device_id: deviceId,
          name,
          expires_at: expiresAt,
          expires_in: Math.max(1, Math.round(ttlMs / 1000)),
          poll_interval_sec: this.pollIntervalSec,
        },
      };
    });
  }

  lookup({ user_code = "", ip = "unknown", locale = "zh-CN" } = {}) {
    if (!this.isEnabled()) {
      return failResult(
        403,
        "pairing_disabled",
        tMsg(locale, "当前中台已关闭设备短码配对", "Device pairing is disabled on this hub")
      );
    }
    const ts = Number(this.now());
    const lim = this.rateLimiter.checkLookup(ip, ts);
    if (!lim.ok) {
      return failResult(
        429,
        "rate_limited",
        tMsg(locale, "核对过于频繁，请稍后再试", "Too many lookup attempts; please wait and try again"),
        { extra: { retry_after: lim.retryAfterSec }, headers: { "Retry-After": String(lim.retryAfterSec) } }
      );
    }
    const normCode = normalizeUserCode(user_code);
    if (!normCode) {
      return failResult(
        400,
        "invalid_pair_code",
        tMsg(
          locale,
          "配对短码格式不正确（应为 8 位，如 ABCD-EFGH）",
          "Invalid pairing code format (expected 8 characters like ABCD-EFGH)"
        )
      );
    }

    return this.store.transaction(() => {
      this._pruneLocked(ts);
      const session = this._findLatestByUserCode(normCode);
      if (!session) {
        return failResult(
          404,
          "pair_not_found",
          tMsg(locale, "未找到该配对短码，请确认短码是否正确", "Pairing code not found on this hub")
        );
      }
      if (session.status === "expired" || ts >= Number(session.expires_at)) {
        if (session.status === "pending" || session.status === "confirmed") {
          session.status = "expired";
          session.decided_at = session.decided_at || ts;
          this._saveSession(session);
        }
        return failResult(
          410,
          "pair_expired",
          tMsg(locale, "该配对短码已过期，请在原电脑重新发起", "This pairing code has expired; restart pairing on the computer")
        );
      }
      if (session.status === "rejected" || session.status === "canceled") {
        return failResult(
          410,
          "pair_rejected",
          tMsg(locale, "该配对请求已被拒绝", "This pairing request was rejected")
        );
      }
      if (session.status !== "pending") {
        return failResult(
          409,
          "pair_already_processed",
          tMsg(locale, "该配对请求已被处理", "This pairing request has already been processed")
        );
      }
      const conflict = inspectDeviceConflict(this.store, session.device_id);
      if (conflict) {
        return failResult(409, conflict.code, tMsg(locale, conflict.msgZh, conflict.msgEn));
      }
      session.lookup_binding = deviceBindingSnapshot(this.store, session.device_id);
      session.lookup_done = true;
      this._saveSession(session);
      const existingDevice = typeof this.store.getDevice === "function" ? this.store.getDevice(session.device_id) : null;
      return {
        ok: true,
        statusCode: 200,
        data: {
          ok: true,
          pair: serializePairPublic(session, existingDevice),
        },
      };
    });
  }

  _decide({ action, user_code = "", pair_id = "", expected_device_id = "", replace_existing = false, decidedBy = "owner", ip = "unknown", locale = "zh-CN" } = {}) {
    if (!this.isEnabled()) {
      return failResult(
        403,
        "pairing_disabled",
        tMsg(locale, "当前中台已关闭设备短码配对", "Device pairing is disabled on this hub")
      );
    }
    const ts = Number(this.now());
    const lim = this.rateLimiter.checkConfirm(ip, ts);
    if (!lim.ok) {
      return failResult(
        429,
        "rate_limited",
        tMsg(locale, "确认操作过于频繁，请稍后再试", "Too many confirmation attempts; please wait"),
        { extra: { retry_after: lim.retryAfterSec }, headers: { "Retry-After": String(lim.retryAfterSec) } }
      );
    }

    const rawPairId = String(pair_id || "").trim();
    const rawCode = String(user_code || "").trim();
    let normCode = "";
    if (rawCode) {
      normCode = normalizeUserCode(rawCode);
      if (!normCode) {
        return failResult(
          400,
          "invalid_pair_code",
          tMsg(
            locale,
            "配对短码格式不正确（应为 8 位，如 ABCD-EFGH）",
            "Invalid pairing code format (expected 8 characters like ABCD-EFGH)"
          )
        );
      }
    }
    if (!rawPairId && !normCode) {
      return failResult(
        400,
        "missing_pair_code",
        tMsg(locale, "缺少 user_code", "Missing user_code")
      );
    }

    return this.store.transaction(() => {
      this._pruneLocked(ts);
      const session = rawPairId ? this._loadSessionById(rawPairId) : this._findLatestByUserCode(normCode);
      if (!session) {
        return failResult(
          404,
          "pair_not_found",
          tMsg(locale, "未找到对应的配对请求", "Pairing request not found")
        );
      }
      if (normCode && session.user_code !== normCode) {
        return failResult(
          409,
          "pair_mismatch",
          tMsg(locale, "配对短码与请求不匹配", "Pairing code does not match request")
        );
      }
      if (expected_device_id !== undefined && String(expected_device_id).trim() && String(expected_device_id).trim() !== session.device_id) {
        return failResult(
          409,
          "pair_mismatch",
          tMsg(locale, "设备标识与核对信息不一致，已拒绝", "Device ID mismatch; action rejected")
        );
      }

      if (session.status === "expired" || ts >= Number(session.expires_at)) {
        if (session.status === "pending" || session.status === "confirmed") {
          session.status = "expired";
          session.decided_at = session.decided_at || ts;
          this._saveSession(session);
        }
        return failResult(
          410,
          "pair_expired",
          tMsg(locale, "配对请求已过期", "Pairing request has expired")
        );
      }
      if (session.status === "rejected" || session.status === "canceled") {
        return failResult(
          410,
          "pair_rejected",
          tMsg(locale, "配对请求已被拒绝", "Pairing request was already rejected")
        );
      }
      if (session.status !== "pending") {
        return failResult(
          409,
          "pair_already_processed",
          tMsg(locale, "配对请求已被处理", "Pairing request has already been processed")
        );
      }

      if (action === "reject") {
        session.status = "rejected";
        session.decided_at = ts;
        session.decided_by = String(decidedBy || "owner");
        this._saveSession(session);
        return {
          ok: true,
          statusCode: 200,
          data: {
            ok: true,
            status: "rejected",
            pair_id: session.id,
            user_code: session.user_code,
            device_id: session.device_id,
          },
        };
      }

      const conflict = inspectDeviceConflict(this.store, session.device_id);
      if (conflict) {
        return failResult(409, conflict.code, tMsg(locale, conflict.msgZh, conflict.msgEn));
      }

      const binding = deviceBindingSnapshot(this.store, session.device_id);
      if (session.lookup_done && binding !== session.lookup_binding) {
        return failResult(409, "device_changed", tMsg(locale, "设备状态已变化，请重新核对", "Device changed; look it up again"));
      }
      if (binding && (!session.lookup_done || replace_existing !== true)) {
        return failResult(409, "replace_confirmation_required", tMsg(locale, "该设备已存在，请核对后明确确认重新绑定", "Device already exists; explicitly confirm rebinding after lookup"));
      }
      session.confirmed_binding = binding;
      session.status = "confirmed";
      session.decided_at = ts;
      session.decided_by = String(decidedBy || "owner");
      this._saveSession(session);
      const existingDevice = typeof this.store.getDevice === "function" ? this.store.getDevice(session.device_id) : null;
      const confirmName = session.name_provided
        ? (session.name || session.device_id)
        : (existingDevice?.name || session.device_id);
      return {
        ok: true,
        statusCode: 200,
        data: {
          ok: true,
          status: "confirmed",
          pair_id: session.id,
          user_code: session.user_code,
          device_id: session.device_id,
          name: confirmName,
        },
      };
    });
  }

  confirm(opts = {}) {
    return this._decide({ ...opts, action: "confirm" });
  }

  reject(opts = {}) {
    return this._decide({ ...opts, action: "reject" });
  }

  exchange(payload = {}, { ip = "unknown", hubOrigin = "", locale = "zh-CN" } = {}) {
    if (!this.isEnabled()) {
      return failResult(
        403,
        "pairing_disabled",
        tMsg(locale, "当前中台已关闭设备短码配对", "Device pairing is disabled on this hub")
      );
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return failResult(400, "invalid_body", tMsg(locale, "请求体必须是 JSON 对象", "Request body must be a JSON object"));
    }

    const pairId = typeof payload.pair_id === "string" ? payload.pair_id.trim() : "";
    const secret = typeof payload.secret === "string" ? payload.secret : "";
    if (!pairId || !secret) {
      return failResult(
        400,
        "missing_pair_credentials",
        tMsg(locale, "缺少 pair_id 或 secret", "Missing pair_id or secret")
      );
    }

    const ts = Number(this.now());
    const lim = this.rateLimiter.checkExchange(ip, pairId, ts);
    if (!lim.ok) {
      return failResult(
        429,
        "rate_limited",
        tMsg(locale, "轮询或兑换过于频繁，请稍后重试", "Too many exchange attempts; please retry later"),
        { extra: { retry_after: lim.retryAfterSec }, headers: { "Retry-After": String(lim.retryAfterSec) } }
      );
    }

    // 整段校验、状态抢占、幂等检查、同名冲突复核与设备凭据签发均在单笔 BEGIN IMMEDIATE 事务内原子完成。
    return this.store.transaction(() => {
      const session = this._loadSessionById(pairId);
      if (!session) {
        return failResult(
          404,
          "pair_not_found",
          tMsg(locale, "配对请求不存在或已清理", "Pairing request not found")
        );
      }

      if (!timingSafeEqualStr(sha256Hex(secret), session.secret_hash)) {
        const nextFails = Number(session.failed_attempts || 0) + 1;
        session.failed_attempts = nextFails;
        if (nextFails >= this.maxFailedAttempts && (session.status === "pending" || session.status === "confirmed")) {
          session.status = "rejected";
          session.decided_at = ts;
          session.decided_by = "security_lockout";
        }
        this._saveSession(session);
        return failResult(
          401,
          "invalid_pair_secret",
          tMsg(locale, "配对私有密钥不正确", "Invalid pairing secret")
        );
      }

      if (session.status === "exchanged") {
        return failResult(
          410,
          "pair_already_exchanged",
          tMsg(
            locale,
            "该配对码已兑换并作废；如未收到凭据，请撤销旧设备后重新发起配对",
            "This pairing code was already redeemed; revoke the device and start a new pairing if needed"
          )
        );
      }
      if (session.status === "rejected" || session.status === "canceled") {
        return failResult(
          410,
          "pair_rejected",
          tMsg(locale, "该配对请求已被拒绝或作废", "This pairing request was rejected or invalidated")
        );
      }
      if (session.status === "expired" || ts >= Number(session.expires_at)) {
        if (session.status === "pending" || session.status === "confirmed") {
          session.status = "expired";
          session.decided_at = session.decided_at || ts;
          this._saveSession(session);
        }
        return failResult(
          410,
          "pair_expired",
          tMsg(locale, "配对请求已过期，请重新发起", "Pairing request has expired; please start again")
        );
      }
      if (session.status === "pending") {
        return {
          ok: true,
          statusCode: 202,
          data: {
            ok: true,
            status: "pending",
            pair_id: pairId,
            poll_interval_sec: this.pollIntervalSec,
            expires_at: session.expires_at,
          },
        };
      }
      if (session.status !== "confirmed") {
        return failResult(
          410,
          "pair_rejected",
          tMsg(locale, "配对请求已失效", "Pairing request is no longer valid")
        );
      }

      const dup = this.store.getIdempotency(PAIR_IDEMPOTENCY_SCOPE, pairId);
      if (dup) {
        session.status = "exchanged";
        session.exchanged_at = session.exchanged_at || ts;
        this._saveSession(session);
        return failResult(
          410,
          "pair_already_exchanged",
          tMsg(locale, "该配对请求已兑换过", "This pairing request was already redeemed")
        );
      }

      const conflict = inspectDeviceConflict(this.store, session.device_id);
      if (conflict) {
        session.status = "rejected";
        session.decided_at = ts;
        session.decided_by = "id_conflict";
        this._saveSession(session);
        return failResult(409, conflict.code, tMsg(locale, conflict.msgZh, conflict.msgEn));
      }

      if (session.device_id === this.hubDeviceId || deviceBindingSnapshot(this.store, session.device_id) !== (session.confirmed_binding || "")) {
        return failResult(409, "device_changed", tMsg(locale, "设备状态已变化，请重新发起配对", "Device changed; start pairing again"));
      }
      const isRebind = Boolean(session.confirmed_binding);
      // 区分未提供与显式修改，避免原 ID 重配覆盖机主已有的名称、简介、备注或暂停状态。
      const nextName = session.name_provided
        ? (session.name || session.device_id)
        : (isRebind ? undefined : (session.name || session.device_id));
      const nextSummary = session.summary_provided
        ? session.summary
        : (isRebind ? undefined : "");
      const upserted = this.store.upsertDevice({
        id: session.device_id,
        ...(nextName !== undefined ? { name: nextName } : {}),
        platform: session.platform || "",
        os_info: session.os_info || "",
        transport: "longpoll",
        ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
        enabled: isRebind ? undefined : true,
        issueToken: true,
      });

      if (session.confirmed_binding) {
        this.store.suspendDeviceWorkers(session.device_id);
        const agentIds = this.store.listAgents({ device_id: session.device_id }).map((agent) => agent.id);
        this.store.afterCommit(() => this.broker?.deleteDeviceCapabilities?.(session.device_id, { agentIds }));
      }
      this.store.setMeta(`device_paired:${session.device_id}`, sha256Hex(upserted.token));
      this.store.saveIdempotency(
        PAIR_IDEMPOTENCY_SCOPE,
        pairId,
        {
          device_id: session.device_id,
          exchanged_at: ts,
        },
        ts
      );

      session.status = "exchanged";
      session.exchanged_at = ts;
      this._saveSession(session);

      const cleanHubUrl = String(hubOrigin || "").replace(/\/+$/, "");
      return {
        ok: true,
        statusCode: 200,
        data: {
          ok: true,
          status: "exchanged",
          pair_id: pairId,
          device_id: upserted.device.id,
          device: upserted.device,
          token: upserted.token,
          ...(cleanHubUrl ? { hub_url: cleanHubUrl } : {}),
        },
      };
    });
  }
}
