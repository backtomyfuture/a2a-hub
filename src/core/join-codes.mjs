// 一次性电脑接入码引擎（Issue #310 Phase 2）。
// 零外部依赖：仅使用 Node >= 24 内置模块与现有 HubStore meta / devices 事务，零新表。
// 安全红线：
// 1. 仅持久化一次性接入码的 SHA-256 hex 摘要（code_hash），绝不落盘明文接入码；
// 2. 1-RTT 兑换在单笔 SQLite BEGIN IMMEDIATE 事务内完成校验、设备创建/重连、令牌轮换与重放密文保存；
// 3. 断网重试窗（默认 120s）仅凭同一 client_nonce 可取回经 serverSecret AES-256-GCM 加密的相同设备令牌；
// 4. 首次 POST /api/v1/devices/:id/sync 立即抹除 encrypted_token 并推进状态为 synced；
// 5. 新建设备遇到重名 ID 自动追加 -2/-3/...，绝不覆盖已有电脑；重连必须绑定 target_device_id，保留名称/简介/备注并自动恢复 enabled=1。

import crypto from "node:crypto";
import { RESERVED_AGENT_IDS, isValidAgentId, timingSafeEqualStr } from "./access.mjs";
import { EXEC_CONTROL_KEYS, sanitizeSlug } from "./config.mjs";
import { isEnLocale } from "./i18n.mjs";

export const JOIN_CODE_META_PREFIX = "join:code:";
export const DEFAULT_JOIN_CODE_TTL_MS = 10 * 60_000;
export const MIN_JOIN_CODE_TTL_MS = 50;
export const MAX_JOIN_CODE_TTL_MS = 60 * 60_000;
export const DEFAULT_REPLAY_WINDOW_MS = 120_000;
export const DEFAULT_JOIN_CODE_RETENTION_MS = 24 * 3600_000;
export const MIN_CLIENT_NONCE_LEN = 16;
export const MAX_CLIENT_NONCE_LEN = 512;

const MAX_TOOL_NAMES = 20;
const MAX_JOIN_BODY_DEPTH = 8;

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function deriveEncryptionKey(serverSecret) {
  return crypto
    .createHash("sha256")
    .update("ah-join-code-enc-v1:")
    .update(String(serverSecret))
    .digest();
}

export function aes256gcmEncrypt(serverSecret, plaintext, aad = "") {
  const key = deriveEncryptionKey(serverSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), "utf8"));
  const ct = Buffer.concat([cipher.update(Buffer.from(String(plaintext), "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function aes256gcmDecrypt(serverSecret, payload, aad = "") {
  if (!payload || typeof payload !== "object" || payload.v !== 1 || !payload.iv || !payload.tag || !payload.ct) {
    return null;
  }
  try {
    const key = deriveEncryptionKey(serverSecret);
    const iv = Buffer.from(String(payload.iv), "base64");
    const tag = Buffer.from(String(payload.tag), "base64");
    const ct = Buffer.from(String(payload.ct), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    if (aad) decipher.setAAD(Buffer.from(String(aad), "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function hasForbiddenKeys(value, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_JOIN_BODY_DEPTH || !value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1, seen));
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (
      EXEC_CONTROL_KEYS.has(key) ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      return true;
    }
    if (hasForbiddenKeys(value[key], depth + 1, seen)) return true;
  }
  return false;
}

function resolveTtlMs(explicitTtlMs, env) {
  const raw = explicitTtlMs !== undefined ? explicitTtlMs : env?.AH_JOIN_CODE_TTL_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= MIN_JOIN_CODE_TTL_MS) {
      return Math.min(MAX_JOIN_CODE_TTL_MS, Math.trunc(n));
    }
  }
  return DEFAULT_JOIN_CODE_TTL_MS;
}

function resolveRetentionMs(explicitRetentionMs, env) {
  const raw = explicitRetentionMs !== undefined ? explicitRetentionMs : env?.AH_JOIN_CODE_RETENTION_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return Math.trunc(n);
    }
  }
  return DEFAULT_JOIN_CODE_RETENTION_MS;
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

function normalizeHubUrlForCommand(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password || u.search || u.hash) return "";
    const out = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    if (/[\s"'`$\\;\x00-\x1f\x7f]/.test(out)) return "";
    return out;
  } catch {
    return "";
  }
}

export function buildJoinCommands({ hubUrl, code, locale = "zh-CN" } = {}) {
  const cleanUrl = normalizeHubUrlForCommand(hubUrl);
  if (!cleanUrl) {
    const err = new Error(
      isEnLocale(locale) ? "Invalid Hub URL for join command" : "无法解析合法的中台访问地址"
    );
    err.statusCode = 400;
    err.code = "invalid_hub_url";
    throw err;
  }
  const cleanCode = String(code || "").trim();
  const command_sh = `curl -fsSL "${cleanUrl}/install.sh" | sh -s -- --join "${cleanUrl}" --code "${cleanCode}"`;
  const command_ps1 = `$env:AH_JOIN="${cleanUrl}"; $env:AH_CODE="${cleanCode}"; irm "${cleanUrl}/install.ps1" | iex`;
  const ai_prompt = isEnLocale(locale)
    ? [
        `Please connect this computer to my a2a-hub (${cleanUrl}) by running the single-use onboarding command for this operating system:`,
        "",
        `macOS / Linux:`,
        command_sh,
        "",
        `Windows PowerShell:`,
        command_ps1,
        "",
        "This command installs or updates the a2a-hub CLI (if needed), connects with a one-time code valid for 10 minutes, automatically discovers local AI CLI tools, and registers the background service.",
        "Do not ask for or store any Hub owner token. Tell me once the command finishes.",
      ].join("\n")
    : [
        `请帮我把这台电脑接入我的 a2a-hub 中台（${cleanUrl}），根据当前系统执行下面对应的一键接入命令：`,
        "",
        `macOS / Linux：`,
        command_sh,
        "",
        `Windows PowerShell：`,
        command_ps1,
        "",
        "这条命令会自动安装或更新 a2a-hub CLI（如尚未安装），使用 10 分钟内有效的一次性接入码完成连接，自动扫描本机可用的 AI CLI 工具，并启动后台常驻服务。",
        "无需向我索要中台机主密钥，执行完成后告诉我结果即可。",
      ].join("\n");
  return { command_sh, command_ps1, ai_prompt };
}

export function createJoinRateLimiter({
  exchangeIpMax = 60,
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

  return {
    checkExchange(ip, ts) {
      if (!Number.isFinite(exchangeIpMax) || exchangeIpMax <= 0) {
        return { ok: true, retryAfterSec: 0 };
      }
      pruneIfLarge(ts);
      const key = `exchange:ip:${ip || "unknown"}`;
      const list = (buckets.get(key) || []).filter((t) => ts - t < windowMs);
      if (list.length >= exchangeIpMax) {
        const retryAfterSec = Math.max(1, Math.ceil((windowMs - (ts - list[0])) / 1000));
        buckets.set(key, list);
        return { ok: false, retryAfterSec };
      }
      list.push(ts);
      buckets.set(key, list);
      return { ok: true, retryAfterSec: 0 };
    },
    clear() {
      buckets.clear();
    },
  };
}

function allocateUniqueDeviceId(store, rawCandidate, hubDeviceId = "") {
  let base = sanitizeSlug(rawCandidate, "device").slice(0, 58).replace(/-+$/, "");
  if (!base || base === "." || base === ".." || RESERVED_AGENT_IDS.has(base) || !isValidAgentId(base)) {
    base = "device";
  }
  const collides = (candidate) => {
    if (!candidate) return true;
    if (hubDeviceId && candidate === hubDeviceId) return true;
    if (store.getDevice?.(candidate)) return true;
    if (store.getAgent?.(candidate)) return true;
    if (store.getController?.(candidate)) return true;
    return false;
  };
  if (!collides(base)) return base;
  for (let i = 2; i <= 10_000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/, "") || "device"}${suffix}`;
    if (!collides(candidate)) return candidate;
  }
  const fallbackSuffix = `-${crypto.randomBytes(3).toString("hex")}`;
  return `${base.slice(0, 64 - fallbackSuffix.length).replace(/-+$/, "") || "device"}${fallbackSuffix}`;
}

function clampMaxConcurrent(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return undefined;
  return Math.min(32, Math.max(1, n));
}

function serializeStatus(rec, nowTs) {
  const rawStatus = String(rec.status || "pending");
  const status = rawStatus === "pending" && nowTs > Number(rec.expires_at || 0) ? "expired" : rawStatus;
  return {
    ok: true,
    code_id: rec.code_id,
    status,
    expires_at: Number(rec.expires_at || 0),
    target_device_id: rec.target_device_id || null,
    device_id: rec.device_id || null,
    device_name: rec.device_name || null,
    reconnected: Boolean(rec.reconnected),
    worker_count: Number(rec.worker_count || 0),
    tool_names: Array.isArray(rec.tool_names) ? rec.tool_names : [],
    agent_ids: Array.isArray(rec.agent_ids) ? rec.agent_ids : [],
  };
}

export class JoinCodeService {
  constructor({
    store,
    broker = null,
    serverSecret = "",
    hubDeviceId = "",
    env = process.env,
    envResolver = null,
    now = () => Date.now(),
    ttlMs = undefined,
    retentionMs = undefined,
    replayWindowMs = DEFAULT_REPLAY_WINDOW_MS,
    rateLimiter = null,
  } = {}) {
    if (!store) throw new Error("JoinCodeService requires a HubStore instance");
    this.store = store;
    this.broker = broker;
    this._serverSecret = String(serverSecret || "").trim() || crypto.randomBytes(32).toString("hex");
    this.hubDeviceId = String(hubDeviceId || "").trim();
    this._env = env;
    this._envResolver = typeof envResolver === "function" ? envResolver : null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this._explicitTtlMs = ttlMs;
    this._explicitRetentionMs = retentionMs;
    this.replayWindowMs = Math.max(1_000, Math.trunc(Number(replayWindowMs) || DEFAULT_REPLAY_WINDOW_MS));
    this.rateLimiter = rateLimiter || createJoinRateLimiter();
  }

  _activeEnv() {
    return this._envResolver ? (this._envResolver() || this._env || process.env) : (this._env || process.env);
  }

  _ttlMs() {
    return resolveTtlMs(this._explicitTtlMs, this._activeEnv());
  }

  _retentionMs() {
    return resolveRetentionMs(this._explicitRetentionMs, this._activeEnv());
  }

  _metaKey(codeId) {
    return `${JOIN_CODE_META_PREFIX}${codeId}`;
  }

  _loadById(codeId) {
    const raw = this.store.getMeta(this._metaKey(codeId), null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && parsed.code_id ? parsed : null;
    } catch {
      return null;
    }
  }

  _saveRecord(rec) {
    this.store.setMeta(this._metaKey(rec.code_id), JSON.stringify(rec));
  }

  _loadAllRecords() {
    const rows = this.store.listMetaByPrefix(JOIN_CODE_META_PREFIX);
    const out = [];
    for (const row of rows) {
      if (!row?.key || !row.key.startsWith(JOIN_CODE_META_PREFIX)) continue;
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === "object" && parsed.code_id) {
          out.push(parsed);
        }
      } catch {
        this.store.deleteMeta(row.key);
      }
    }
    return out;
  }

  _findByCodeHash(codeHash) {
    const all = this._loadAllRecords();
    let matched = null;
    for (const rec of all) {
      if (typeof rec.code_hash !== "string" || !rec.code_hash) continue;
      if (timingSafeEqualStr(codeHash, rec.code_hash)) {
        matched = rec;
      }
    }
    return matched;
  }

  _pruneLocked(ts) {
    const retentionMs = this._retentionMs();
    const all = this._loadAllRecords();
    let expiredCount = 0;
    let scrubbedCount = 0;
    let deletedCount = 0;
    for (const rec of all) {
      let dirty = false;
      if (rec.status === "pending" && ts > Number(rec.expires_at || 0)) {
        rec.status = "expired";
        delete rec.encrypted_token;
        rec.replay_expires_at = null;
        expiredCount += 1;
        dirty = true;
      } else if (
        rec.status === "exchanged" &&
        rec.encrypted_token &&
        ts > Number(rec.replay_expires_at || 0)
      ) {
        delete rec.encrypted_token;
        scrubbedCount += 1;
        dirty = true;
      }
      const refTs = Number(rec.synced_at || rec.exchanged_at || rec.expires_at || rec.created_at || 0);
      if (rec.status !== "pending" && ts >= refTs + retentionMs && ts >= Number(rec.expires_at || 0) + retentionMs) {
        this.store.deleteMeta(this._metaKey(rec.code_id));
        deletedCount += 1;
      } else if (dirty) {
        this._saveRecord(rec);
      }
    }
    return { expiredCount, scrubbedCount, deletedCount };
  }

  pruneExpired(ts = this.now()) {
    return this.store.transaction(() => this._pruneLocked(Number(ts)));
  }

  issue(payload = {}, { hubUrl = "", locale = "zh-CN" } = {}) {
    if (payload !== null && payload !== undefined && (typeof payload !== "object" || Array.isArray(payload))) {
      return failResult(400, "invalid_body", tMsg(locale, "请求体必须是 JSON 对象", "Request body must be a JSON object"));
    }
    const body = payload || {};
    if (hasForbiddenKeys(body)) {
      return failResult(
        400,
        "exec_control_key_forbidden",
        tMsg(locale, "请求不允许携带执行控制字段", "Execution-control keys are not allowed")
      );
    }

    const rawDeviceId = body.device_id;
    let targetDeviceId = null;
    if (rawDeviceId !== undefined && rawDeviceId !== null && rawDeviceId !== "") {
      if (typeof rawDeviceId !== "string") {
        return failResult(400, "invalid_device_id", tMsg(locale, "device_id 必须是字符串", "device_id must be a string"));
      }
      targetDeviceId = rawDeviceId.trim();
      if (!targetDeviceId) {
        targetDeviceId = null;
      } else if (this.hubDeviceId && targetDeviceId === this.hubDeviceId) {
        return failResult(
          400,
          "cannot_reconnect_hub_device",
          tMsg(locale, "这台电脑已是当前中台本机设备，无需生成重连命令", "This is the local Hub device and does not need a reconnect command")
        );
      }
    }

    const cleanHubUrl = normalizeHubUrlForCommand(hubUrl);
    if (!cleanHubUrl) {
      return failResult(
        400,
        "invalid_hub_url",
        tMsg(locale, "无法解析合法的中台访问地址", "Could not resolve a valid Hub URL")
      );
    }

    const ts = Number(this.now());
    const ttlMs = this._ttlMs();
    return this.store.transaction(() => {
      this._pruneLocked(ts);
      let targetDeviceCreatedAt = null;
      let targetDeviceTokenFp = null;
      if (targetDeviceId) {
        const existing = this.store.getDevice(targetDeviceId);
        if (!existing) {
          return failResult(404, "device_not_found", tMsg(locale, "目标电脑不存在", "Target device not found"));
        }
        targetDeviceCreatedAt = Number(existing.created_at || 0);
        if (typeof this.store.stmt === "function") {
          const rawRow = this.store.stmt("SELECT created_at, token_hash FROM devices WHERE id = ?").get(targetDeviceId);
          if (rawRow) {
            targetDeviceCreatedAt = Number(rawRow.created_at ?? targetDeviceCreatedAt);
            if (rawRow.token_hash) targetDeviceTokenFp = sha256Hex(rawRow.token_hash);
          }
        }
      }

      const codeId = `jc_${crypto.randomBytes(12).toString("base64url")}`;
      const code = `ah_join_${crypto.randomBytes(24).toString("base64url")}`;
      const expiresAt = ts + ttlMs;
      const rec = {
        code_id: codeId,
        code_hash: sha256Hex(code),
        status: "pending",
        created_at: ts,
        expires_at: expiresAt,
        target_device_id: targetDeviceId,
        ...(targetDeviceId
          ? {
              target_device_created_at: targetDeviceCreatedAt,
              ...(targetDeviceTokenFp ? { target_device_token_fp: targetDeviceTokenFp } : {}),
            }
          : {}),
        device_id: null,
        device_name: null,
        reconnected: false,
        client_nonce_hash: null,
        exchanged_at: null,
        replay_expires_at: null,
        synced_at: null,
        worker_count: 0,
        tool_names: [],
        agent_ids: [],
      };
      this._saveRecord(rec);

      const commands = buildJoinCommands({ hubUrl: cleanHubUrl, code, locale });
      return {
        ok: true,
        statusCode: 201,
        data: {
          ok: true,
          code_id: codeId,
          code,
          expires_at: expiresAt,
          server_now: ts,
          ttl_ms: ttlMs,
          target_device_id: targetDeviceId,
          hub_url: cleanHubUrl,
          ...commands,
        },
      };
    });
  }

  getStatus(codeId, { locale = "zh-CN" } = {}) {
    const id = String(codeId || "").trim();
    if (!id || !/^jc_[A-Za-z0-9_-]{8,64}$/.test(id)) {
      return failResult(404, "join_code_not_found", tMsg(locale, "未找到该接入码记录", "Join code not found"));
    }
    const rec = this._loadById(id);
    if (!rec) {
      return failResult(404, "join_code_not_found", tMsg(locale, "未找到该接入码记录", "Join code not found"));
    }
    return {
      ok: true,
      statusCode: 200,
      data: serializeStatus(rec, Number(this.now())),
    };
  }

  exchange(payload = {}, { ip = "unknown", locale = "zh-CN" } = {}) {
    const ts = Number(this.now());
    const lim = this.rateLimiter.checkExchange(ip, ts);
    if (!lim.ok) {
      return failResult(
        429,
        "rate_limited",
        tMsg(locale, "请求过于频繁，请稍后重试", "Too many exchange attempts; please retry later"),
        { extra: { retry_after: lim.retryAfterSec }, headers: { "Retry-After": String(lim.retryAfterSec) } }
      );
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return failResult(400, "invalid_body", tMsg(locale, "请求体必须是 JSON 对象", "Request body must be a JSON object"));
    }
    if (hasForbiddenKeys(payload)) {
      return failResult(
        400,
        "exec_control_key_forbidden",
        tMsg(locale, "接入请求不允许携带执行控制字段", "Execution-control keys are not allowed in join requests")
      );
    }

    const code = typeof payload.code === "string" ? payload.code.trim() : "";
    const clientNonce = typeof payload.client_nonce === "string" ? payload.client_nonce.trim() : "";
    if (!code) {
      return failResult(400, "missing_join_code", tMsg(locale, "缺少一次性接入码 code", "Missing one-time join code"));
    }
    if (clientNonce.length < MIN_CLIENT_NONCE_LEN || clientNonce.length > MAX_CLIENT_NONCE_LEN) {
      return failResult(
        400,
        "invalid_client_nonce",
        tMsg(
          locale,
          `client_nonce 长度须在 ${MIN_CLIENT_NONCE_LEN}~${MAX_CLIENT_NONCE_LEN} 字符之间`,
          `client_nonce must be ${MIN_CLIENT_NONCE_LEN}-${MAX_CLIENT_NONCE_LEN} characters long`
        )
      );
    }

    const codeHash = sha256Hex(code);
    const nonceHash = sha256Hex(clientNonce);
    const cleanPlatform = typeof payload.platform === "string" ? payload.platform.trim().slice(0, 40) : "";
    const cleanOsInfo = typeof payload.os_info === "string" ? payload.os_info.trim().slice(0, 120) : "";
    const cleanName = typeof payload.name === "string" ? payload.name.trim().slice(0, 80) : "";
    const cleanRequestedId = typeof payload.device_id === "string" ? payload.device_id.trim() : "";
    const cleanHostname = typeof payload.hostname === "string" ? payload.hostname.trim() : "";
    const maxConcurrent = clampMaxConcurrent(payload.max_concurrent);

    return this.store.transaction(() => {
      const rec = this._findByCodeHash(codeHash);
      if (!rec) {
        return failResult(404, "invalid_join_code", tMsg(locale, "接入码无效，请在控制台重新生成", "Invalid join code; generate a new command in the console"));
      }

      if (rec.status === "expired") {
        return failResult(410, "join_code_expired", tMsg(locale, "该一次性接入码已过期，请在控制台重新生成", "This join code has expired; generate a new command in the console"));
      }

      if (rec.status === "pending" && ts > Number(rec.expires_at || 0)) {
        rec.status = "expired";
        delete rec.encrypted_token;
        rec.replay_expires_at = null;
        this._saveRecord(rec);
        return failResult(410, "join_code_expired", tMsg(locale, "该一次性接入码已过期，请在控制台重新生成", "This join code has expired; generate a new command in the console"));
      }

      if (rec.status === "pending") {
        let upserted;
        let reconnected = false;
        if (rec.target_device_id) {
          if (this.hubDeviceId && rec.target_device_id === this.hubDeviceId) {
            return failResult(400, "cannot_reconnect_hub_device", tMsg(locale, "本机中台设备无需重连", "The local Hub device cannot be reconnected via join code"));
          }
          const existing = this.store.getDevice(rec.target_device_id);
          if (!existing) {
            return failResult(404, "device_not_found", tMsg(locale, "目标电脑已被删除，无法重连", "Target device no longer exists"));
          }
          const createdMismatch =
            rec.target_device_created_at !== undefined &&
            rec.target_device_created_at !== null &&
            Number(existing.created_at || 0) !== Number(rec.target_device_created_at);
          let tokenFpMismatch = false;
          if (!createdMismatch && rec.target_device_token_fp && typeof this.store.stmt === "function") {
            const rawRow = this.store.stmt("SELECT token_hash FROM devices WHERE id = ?").get(rec.target_device_id);
            const currentFp = rawRow?.token_hash ? sha256Hex(rawRow.token_hash) : "";
            tokenFpMismatch = !currentFp || !timingSafeEqualStr(currentFp, rec.target_device_token_fp);
          }
          if (createdMismatch || tokenFpMismatch) {
            rec.status = "expired";
            delete rec.encrypted_token;
            rec.replay_expires_at = null;
            this._saveRecord(rec);
            return failResult(
              409,
              "device_replaced",
              tMsg(
                locale,
                "目标电脑已被删除或重建，该重连码已失效，请重新生成",
                "Target device was removed or replaced; this reconnect code is no longer valid"
              )
            );
          }
          reconnected = true;
          upserted = this.store.upsertDevice({
            id: existing.id,
            name: existing.name,
            summary: existing.summary,
            note: existing.note,
            platform: cleanPlatform || existing.platform,
            os_info: cleanOsInfo || existing.os_info,
            transport: "longpoll",
            max_concurrent: maxConcurrent ?? existing.max_concurrent,
            enabled: true,
            issueToken: true,
          });
        } else {
          const finalId = allocateUniqueDeviceId(
            this.store,
            cleanRequestedId || cleanName || cleanHostname || "device",
            this.hubDeviceId
          );
          upserted = this.store.upsertDevice({
            id: finalId,
            name: cleanName || finalId,
            platform: cleanPlatform,
            os_info: cleanOsInfo,
            transport: "longpoll",
            max_concurrent: maxConcurrent ?? 4,
            enabled: true,
            issueToken: true,
          });
        }

        const finalDeviceId = upserted.device.id;
        const finalDeviceName = upserted.device.name || finalDeviceId;
        const deviceToken = upserted.token;

        rec.status = "exchanged";
        rec.device_id = finalDeviceId;
        rec.device_name = finalDeviceName;
        rec.reconnected = reconnected;
        rec.client_nonce_hash = nonceHash;
        rec.exchanged_at = ts;
        rec.replay_expires_at = Math.min(Number(rec.expires_at || ts), ts + this.replayWindowMs);
        rec.encrypted_token = aes256gcmEncrypt(this._serverSecret, deviceToken, rec.code_id);
        this._saveRecord(rec);

        const seq = this.store.nextSeq();
        this.store.afterCommit(() => {
          this.broker?.publish?.({
            type: "device.joined",
            seq,
            deviceId: finalDeviceId,
            codeId: rec.code_id,
            ...(reconnected ? { reconnected: true } : {}),
          });
        });

        return {
          ok: true,
          statusCode: 200,
          data: {
            ok: true,
            device_id: finalDeviceId,
            token: deviceToken,
            reconnected,
          },
        };
      }

      // Replay / retry within short window for the exact same client_nonce only.
      if (
        rec.status === "exchanged" &&
        rec.encrypted_token &&
        ts <= Number(rec.replay_expires_at || 0) &&
        rec.client_nonce_hash &&
        timingSafeEqualStr(nonceHash, rec.client_nonce_hash) &&
        rec.device_id &&
        this.store.getDevice(rec.device_id)
      ) {
        const decrypted = aes256gcmDecrypt(this._serverSecret, rec.encrypted_token, rec.code_id);
        if (decrypted) {
          return {
            ok: true,
            statusCode: 200,
            data: {
              ok: true,
              device_id: rec.device_id,
              token: decrypted,
              reconnected: Boolean(rec.reconnected),
            },
          };
        }
      }

      return failResult(
        409,
        "join_code_used",
        tMsg(
          locale,
          "该一次性接入码已被使用，请在控制台重新生成",
          "This one-time join code has already been used; generate a new command in the console"
        )
      );
    });
  }

  revokeForDevice(deviceId) {
    const devId = String(deviceId || "").trim();
    if (!devId) return 0;
    return this.store.transaction(() => {
      const all = this._loadAllRecords();
      let count = 0;
      for (const rec of all) {
        if (
          (rec.status === "pending" || rec.status === "exchanged") &&
          (rec.target_device_id === devId || rec.device_id === devId)
        ) {
          this.store.deleteMeta(this._metaKey(rec.code_id));
          count += 1;
        }
      }
      return count;
    });
  }

  markDeviceSynced(deviceId, agents = []) {
    const devId = String(deviceId || "").trim();
    if (!devId) return 0;
    const ts = Number(this.now());
    return this.store.transaction(() => {
      const all = this._loadAllRecords();
      const matched = all.filter((rec) => rec.status === "exchanged" && rec.device_id === devId);
      if (!matched.length) return 0;

      const present = (Array.isArray(agents) ? agents : []).filter(
        (a) => a && a.metadata?.local_missing !== true
      );
      const workerCount = present.length;
      const toolNames = present
        .map((a) => String(a.name || a.worker_key || a.id || "").trim())
        .filter(Boolean)
        .slice(0, MAX_TOOL_NAMES);
      const agentIds = present
        .map((a) => String(a.id || "").trim())
        .filter(Boolean)
        .slice(0, MAX_TOOL_NAMES);

      for (const rec of matched) {
        rec.status = "synced";
        delete rec.encrypted_token;
        rec.replay_expires_at = null;
        rec.synced_at = ts;
        rec.worker_count = workerCount;
        rec.tool_names = toolNames;
        rec.agent_ids = agentIds;
        this._saveRecord(rec);

        const seq = this.store.nextSeq();
        this.store.afterCommit(() => {
          this.broker?.publish?.({
            type: "device.join_synced",
            seq,
            deviceId: devId,
            codeId: rec.code_id,
          });
        });
      }
      return matched.length;
    });
  }
}
