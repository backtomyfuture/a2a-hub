// MCP Events（OpenAI 现行 Webhook Profile）核心服务（Issue #210 · B2）。
// 职责：
// 1. 以每条订阅独立 Key（meta 表 `mcp_sub:<id>`）持久化，利用既有 server.secret 派生 AES-256-GCM 加密回调 URL 与 whsec_ 签名密钥；
// 2. 复合订阅身份 (grant_id, actor_id, url, event_name, normalized_args) 派生确定性不可猜测订阅 ID，锁外同步 Challenge 验活并防并发复活；
// 3. 复用 safe-https.mjs 强制公网 HTTPS + 443 端口 + DNS/IP 绑定（含代理模式 IP CONNECT 绑定）+ 禁重定向，按 Standard Webhooks 签名投递零业务文本门铃；
// 4. 极简防抖 3 条规则（1.5s 固定合并窗、发前重检授权与待办、回执后 15s 去重复查）+ 有限退避重试（410/413 停推不删订）；
// 5. 分层健康状态与真实收件箱消费归因，接入 isAgentReachable，绝不把 initialize/tools/list 假活跃或仅 2xx 误判为长期健康。

import crypto from "node:crypto";
import { timingSafeEqualStr } from "./access.mjs";
import { createDisabledHostedOutboundSender } from "./hosted-policy.mjs";
import {
  MCP_EVENT_INBOX_TASK_READY,
  MCP_EVENT_LEADER_UPDATES_READY,
  SUPPORTED_MCP_EVENTS,
  actorCanSubscribeEvent,
  actorCanSubscribeInboxEvent,
  actorCanSubscribeLeaderUpdatesEvent,
  emitMcpProbeLog,
  isMcpEventsProbeEnabled,
} from "./mcp/events.mjs";
import {
  EgressConcurrencyLimiter,
  HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
  HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
  HOSTED_EGRESS_MAX_TIMEOUT_MS,
  assertStaticSafeHttpsUrl,
  sendStrictPublicHttpsRequest,
} from "./safe-https.mjs";

export const MCP_SUB_META_PREFIX = "mcp_sub:";
export const DEFAULT_SUBSCRIPTION_TTL_MS = 24 * 3600 * 1000;
export const MIN_SUBSCRIPTION_TTL_MS = 5 * 60 * 1000;
export const MAX_SUBSCRIPTION_TTL_MS = 7 * 24 * 3600 * 1000;
export const MAX_SUBS_PER_ACTOR = 8;
export const MAX_SUBS_PER_HOST = 8;
export const MAX_SUBS_GLOBAL = 100;
export const MAX_INFLIGHT_CHALLENGES_PER_ACTOR = 8;
export const MAX_INFLIGHT_CHALLENGES_PER_HOST = 8;
export const MAX_INFLIGHT_CHALLENGES_GLOBAL = 32;
export const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;
export const DEFAULT_CHALLENGE_TIMEOUT_MS = 10_000;
export const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_COALESCE_MS = 1_500;
export const DEFAULT_POST_RECEIPT_RECHECK_MS = 15_000;
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2_000, 8_000, 25_000]);
export const DEFAULT_SECRET_ROTATION_GRACE_MS = 5 * 60 * 1000;
export const DEFAULT_CHALLENGE_CACHE_TTL_MS = 60_000;
export const MAX_CHALLENGE_CACHE_ENTRIES = 64;
export const UNRESPONSIVE_DELIVERY_THRESHOLD = 3;
export const FAILURE_DEGRADE_THRESHOLD = 3;
export const REALTIME_ATTRIBUTION_WINDOW_MS = 3 * 60 * 1000;
export const AWAITING_RESPONSE_GRACE_MS = 15 * 60 * 1000;
export const VERIFIED_TRIAL_REACHABLE_MS = 24 * 3600 * 1000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);
const BASE64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function derivePurposeKey(serverSecret, purpose) {
  return crypto
    .createHash("sha256")
    .update(`${purpose}:`, "utf8")
    .update(Buffer.isBuffer(serverSecret) ? serverSecret : String(serverSecret || ""), "utf8")
    .digest();
}

function normalizePublicHubOrigin(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || LOOPBACK_HOSTS.has(host)) return "";
    return u.origin.toLowerCase();
  } catch {
    return "";
  }
}

// 严格校验 Standard Webhooks 对称密钥：whsec_ 前缀 + 标准 Base64 + 解码后 24~64 字节。
export function parseStandardWebhookSecret(rawSecret) {
  if (typeof rawSecret !== "string" || !rawSecret.startsWith("whsec_")) {
    return { ok: false, error: "delivery.secret 必须以 whsec_ 开头" };
  }
  const b64 = rawSecret.slice("whsec_".length);
  if (!b64 || b64.length % 4 !== 0 || !BASE64_STD_RE.test(b64)) {
    return { ok: false, error: "delivery.secret 必须包含合法的 Base64 编码密钥" };
  }
  const keyBytes = Buffer.from(b64, "base64");
  if (keyBytes.toString("base64") !== b64) {
    return { ok: false, error: "delivery.secret Base64 编码无效" };
  }
  if (keyBytes.byteLength < 24 || keyBytes.byteLength > 64) {
    return { ok: false, error: "delivery.secret 解码长度必须在 24 到 64 字节之间" };
  }
  return { ok: true, raw: rawSecret, keyBytes };
}

export function computeStandardWebhookSignatureHeader(secretKeyList, webhookId, timestampSec, rawBody) {
  const signedPayload = `${String(webhookId)}.${String(timestampSec)}.${String(rawBody)}`;
  const sigs = [];
  const seen = new Set();
  for (const keyBytes of secretKeyList) {
    if (!Buffer.isBuffer(keyBytes) || keyBytes.byteLength === 0) continue;
    const mac = crypto.createHmac("sha256", keyBytes).update(signedPayload, "utf8").digest("base64");
    const entry = `v1,${mac}`;
    if (!seen.has(entry)) {
      seen.add(entry);
      sigs.push(entry);
    }
  }
  return sigs.join(" ");
}

function encryptSecretPayload(encKey, subId, payloadObj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(Buffer.from(`mcp_sub:${subId}`, "utf8"));
  const plain = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

function decryptSecretPayload(encKey, subId, encObj) {
  if (!encObj || encObj.v !== 1 || !encObj.iv || !encObj.tag || !encObj.ct) {
    return null;
  }
  try {
    const iv = Buffer.from(String(encObj.iv), "base64");
    const tag = Buffer.from(String(encObj.tag), "base64");
    const ct = Buffer.from(String(encObj.ct), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, iv);
    decipher.setAAD(Buffer.from(`mcp_sub:${subId}`, "utf8"));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== "object" || !parsed.url || !parsed.secret) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clampTtlMs(rawTtlMs) {
  if (rawTtlMs === undefined || rawTtlMs === null) {
    return DEFAULT_SUBSCRIPTION_TTL_MS;
  }
  const n = Number(rawTtlMs);
  if (!Number.isFinite(n) || n <= 0) {
    return null;
  }
  return Math.min(MAX_SUBSCRIPTION_TTL_MS, Math.max(MIN_SUBSCRIPTION_TTL_MS, Math.trunc(n)));
}

function computeRefreshBeforeIso(now, expiresAt) {
  const ttl = Math.max(1000, expiresAt - now);
  const lead = Math.min(3600 * 1000, Math.floor(ttl * 0.1));
  const refreshAt = Math.max(now + 1000, expiresAt - lead);
  return new Date(refreshAt).toISOString();
}

function classifyOutboundError(err) {
  const code = String(err?.code || "").trim();
  if (code === "hosted_outbound_disabled") return "hosted_outbound_disabled";
  if (code === "egress_concurrency_limited") return "egress_concurrency_limited";
  if (code === "CANCELLED_BY_CALLER" || err?.cancelledByCaller) return "cancelled";
  if (code === "invalid_proxy_config") return "invalid_proxy_config";
  if (code === "response_body_too_large") return "response_body_too_large";
  if (code === "ssrf_fake_ip_blocked") return "ssrf_fake_ip_blocked";
  if (code === "ssrf_blocked" || code === "invalid_callback_url") return "ssrf_blocked";
  if (code === "ssrf_dns_failed") return "dns_failed";
  if (code === "redirect_blocked") return "redirect_blocked";
  if (err?.name === "AbortError" || code === "ABORT_ERR" || code === "ETIMEDOUT") return "timeout";
  return "network_error";
}

function isRetryableHttpStatus(status) {
  const s = Number(status || 0);
  return s === 425 || s === 429 || (s >= 500 && s < 600);
}

function isHardStopDeliveryStatus(status) {
  const s = Number(status || 0);
  return s === 410 || s === 413;
}

function makeRpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data ? { data } : {}),
    },
  };
}

export class McpEventService {
  constructor({
    store,
    serverSecret = "",
    hubUrlResolver = null,
    envResolver = () => process.env,
    hosted = false,
    outboundEnabled = undefined,
    egress = null,
    httpSender = null,
    lookupFn = null,
    requestFn = null,
    limiter = null,
    maxConcurrent = null,
    maxQueued = null,
    allowLoopback = false,
    tlsOptions = null,
    now = () => Date.now(),
    coalesceMs = DEFAULT_COALESCE_MS,
    postReceiptRecheckMs = DEFAULT_POST_RECEIPT_RECHECK_MS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    challengeTimeoutMs = DEFAULT_CHALLENGE_TIMEOUT_MS,
    deliveryTimeoutMs = DEFAULT_DELIVERY_TIMEOUT_MS,
    secretRotationGraceMs = DEFAULT_SECRET_ROTATION_GRACE_MS,
    challengeCacheTtlMs = DEFAULT_CHALLENGE_CACHE_TTL_MS,
    realtimeAttributionWindowMs = REALTIME_ATTRIBUTION_WINDOW_MS,
    awaitingResponseGraceMs = AWAITING_RESPONSE_GRACE_MS,
    logger = console,
  } = {}) {
    this.store = store;
    this.hosted = Boolean(hosted);
    const egressCfg = egress && typeof egress === "object" ? egress : {};
    this._outboundDisabled = Boolean(
      this.hosted &&
      (outboundEnabled === false || egressCfg.outboundEnabled === false || egressCfg.disabled === true)
    );
    const effectiveSecret =
      serverSecret && (typeof serverSecret === "string" ? serverSecret.length > 0 : serverSecret.byteLength > 0)
        ? serverSecret
        : crypto.randomBytes(32);
    if (!serverSecret) {
      logger?.warn?.("[mcp-events] 未提供 serverSecret，使用进程级临时密钥（重启后需重新订阅）");
    }
    this._encKey = derivePurposeKey(effectiveSecret, "ah-mcp-events-enc-v1");
    this._idKey = derivePurposeKey(effectiveSecret, "ah-mcp-events-subid-v1");
    this.hubUrlResolver = hubUrlResolver;
    this.envResolver = typeof envResolver === "function" ? envResolver : () => process.env;
    this._lookupFn = this._outboundDisabled
      ? null
      : (typeof lookupFn === "function" ? lookupFn : (typeof egressCfg.lookupFn === "function" ? egressCfg.lookupFn : null));
    this._requestFn = this._outboundDisabled
      ? null
      : (typeof requestFn === "function" ? requestFn : (typeof egressCfg.requestFn === "function" ? egressCfg.requestFn : null));
    this._httpSender = this._outboundDisabled
      ? createDisabledHostedOutboundSender("mcp_events")
      : typeof httpSender === "function"
        ? httpSender
        : typeof egressCfg.httpSender === "function"
          ? egressCfg.httpSender
          : sendStrictPublicHttpsRequest;
    this._limiter = this.hosted
      ? limiter instanceof EgressConcurrencyLimiter
        ? limiter
        : egressCfg.limiter instanceof EgressConcurrencyLimiter
          ? egressCfg.limiter
          : new EgressConcurrencyLimiter({
              maxConcurrent: maxConcurrent ?? egressCfg.maxConcurrent ?? HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
              maxQueued: maxQueued ?? egressCfg.maxQueued ?? HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
              hosted: true,
            })
      : null;
    this._allowLoopback = this.hosted ? false : Boolean(allowLoopback);
    this._tlsOptions = tlsOptions;
    this._now = typeof now === "function" ? now : () => Date.now();
    this.coalesceMs = Math.max(0, Number(coalesceMs ?? DEFAULT_COALESCE_MS));
    this.postReceiptRecheckMs = Math.max(0, Number(postReceiptRecheckMs ?? DEFAULT_POST_RECEIPT_RECHECK_MS));
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs.map((n) => Math.max(0, Number(n) || 0)) : [...DEFAULT_RETRY_DELAYS_MS];
    const rawChallengeTimeout = Math.max(100, Number(egressCfg.timeoutMs ?? challengeTimeoutMs ?? DEFAULT_CHALLENGE_TIMEOUT_MS));
    const rawDeliveryTimeout = Math.max(100, Number(egressCfg.timeoutMs ?? deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS));
    this.challengeTimeoutMs = this.hosted ? Math.min(rawChallengeTimeout, HOSTED_EGRESS_MAX_TIMEOUT_MS) : rawChallengeTimeout;
    this.deliveryTimeoutMs = this.hosted ? Math.min(rawDeliveryTimeout, HOSTED_EGRESS_MAX_TIMEOUT_MS) : rawDeliveryTimeout;
    this.secretRotationGraceMs = Math.max(0, Number(secretRotationGraceMs ?? DEFAULT_SECRET_ROTATION_GRACE_MS));
    this.challengeCacheTtlMs = Math.max(0, Number(challengeCacheTtlMs ?? DEFAULT_CHALLENGE_CACHE_TTL_MS));
    this.realtimeAttributionWindowMs = Math.max(1000, Number(realtimeAttributionWindowMs || REALTIME_ATTRIBUTION_WINDOW_MS));
    this.awaitingResponseGraceMs = Math.max(1000, Number(awaitingResponseGraceMs || AWAITING_RESPONSE_GRACE_MS));
    this.logger = logger;

    // 内存索引（SQLite meta 表始终是权威来源）
    this._subsById = new Map();
    this._subIdsByActor = new Map();
    // 进程级单调序号与在途操作计数：仅在有在途操作时记录撤销代数并在结束后自动回收，兼顾无锁防复活与零内存泄漏
    this._globalSeq = 0;
    this._cancelGenBySubId = new Map();
    this._revokedGenByActor = new Map();
    this._revokedGenByGrant = new Map();
    this._activeOpsBySubId = new Map();
    this._activeOpsByActor = new Map();
    this._activeOpsByGrant = new Map();
    // 同一订阅实例已提交的最高 subscribe 请求序号，防止并发乱序续订回滚最新签名密钥
    this._committedSubscribeSeqByInstance = new Map();
    // 按 instance_id 隔离的单飞投递集合与在途新任务脏标记：旧实例挂起绝不阻断重订新实例，在途新任务结束即补发一次且不重置重试预算
    this._inFlightDeliveryInstances = new Set();
    this._dirtyDeliveryInstances = new Set();
    // Challenge 阶段配额预占、实际出站并发限流、同代数验证合并与在途角色跟踪
    this._pendingQuotaBySubId = new Map();
    this._pendingQuotaByActor = new Map();
    this._pendingQuotaByHost = new Map();
    this._inFlightChallenges = new Map();
    this._inFlightChallengesByActor = new Map();
    this._inFlightChallengesByHost = new Map();
    this._inFlightChallengesGlobal = 0;
    this._inFlightSubscribeRolesByActor = new Map();
    // 近期 Challenge 成功缓存（防放大攻击）
    this._challengeCache = new Map();
    // 防抖、复查与退避重试定时器
    this._coalesceTimers = new Map();
    this._recheckTimers = new Map();
    this._retryTimers = new Map();
    // 在途出站请求中止控制器，供撤权/停止时尽力中止
    this._inFlightControllers = new Map();
    // 仅内存记录最近失效原因（例如 expired / revoked），供控制台向机主展示友好提示
    this._recentStatusByActor = new Map();
    // 记录 leader.updates_ready 订阅实例所属 Grant 最近一次经 a2a_check_updates 安全钳位读到的序号，防 ack_seq 未确认循环重推且不吞新更新
    this._lastSeenUpdateSeqByInstance = new Map();
    this._stopped = false;

    this._loadFromStore();
  }

  now() {
    return Number(this._now()) || Date.now();
  }

  _nextSeq() {
    this._globalSeq += 1;
    return this._globalSeq;
  }

  _currentHubOrigin() {
    if (typeof this.hubUrlResolver !== "function") return "";
    return normalizePublicHubOrigin(this.hubUrlResolver());
  }

  _isHubOriginMismatched(sub) {
    if (!sub?.hub_origin) return false;
    if (typeof this.hubUrlResolver !== "function") return false;
    const curOrigin = this._currentHubOrigin();
    return !curOrigin || sub.hub_origin !== curOrigin;
  }

  _incCounter(map, key) {
    if (!key) return;
    map.set(key, Number(map.get(key) || 0) + 1);
  }

  _decCounter(map, key) {
    if (!key) return 0;
    const next = Number(map.get(key) || 0) - 1;
    if (next <= 0) {
      map.delete(key);
      return 0;
    }
    map.set(key, next);
    return next;
  }

  _beginOp(subId, actorId = "", grantId = "") {
    this._incCounter(this._activeOpsBySubId, subId);
    this._incCounter(this._activeOpsByActor, actorId);
    this._incCounter(this._activeOpsByGrant, grantId);
  }

  _endOp(subId, actorId = "", grantId = "") {
    if (subId && this._decCounter(this._activeOpsBySubId, subId) === 0) {
      this._cancelGenBySubId.delete(subId);
    }
    if (actorId && this._decCounter(this._activeOpsByActor, actorId) === 0) {
      this._revokedGenByActor.delete(actorId);
    }
    if (grantId && this._decCounter(this._activeOpsByGrant, grantId) === 0) {
      this._revokedGenByGrant.delete(grantId);
    }
  }

  _getCancelGen(subId) {
    return Number(this._cancelGenBySubId.get(subId) || 0);
  }

  _bumpCancelGen(subId) {
    if (!subId) return 0;
    if (Number(this._activeOpsBySubId.get(subId) || 0) <= 0) return 0;
    const next = this._nextSeq();
    this._cancelGenBySubId.set(subId, next);
    return next;
  }

  _getActorRevokeGen(actorId) {
    return Number(this._revokedGenByActor.get(actorId) || 0);
  }

  _bumpActorRevokeGen(actorId) {
    if (!actorId) return 0;
    if (Number(this._activeOpsByActor.get(actorId) || 0) <= 0) return 0;
    const next = this._nextSeq();
    this._revokedGenByActor.set(actorId, next);
    return next;
  }

  _getGrantRevokeGen(grantId) {
    return Number(this._revokedGenByGrant.get(grantId) || 0);
  }

  _bumpGrantRevokeGen(grantId) {
    if (!grantId) return 0;
    if (Number(this._activeOpsByGrant.get(grantId) || 0) <= 0) return 0;
    const next = this._nextSeq();
    this._revokedGenByGrant.set(grantId, next);
    return next;
  }

  _indexSub(record) {
    this._subsById.set(record.id, record);
    let set = this._subIdsByActor.get(record.actor_id);
    if (!set) {
      set = new Set();
      this._subIdsByActor.set(record.actor_id, set);
    }
    set.add(record.id);
  }

  _unindexSub(subId, actorId = "") {
    const existing = this._subsById.get(subId);
    const aid = actorId || existing?.actor_id || "";
    if (existing?.instance_id) {
      this._committedSubscribeSeqByInstance.delete(existing.instance_id);
      this._dirtyDeliveryInstances.delete(existing.instance_id);
      this._lastSeenUpdateSeqByInstance.delete(existing.instance_id);
    }
    this._subsById.delete(subId);
    if (aid) {
      const set = this._subIdsByActor.get(aid);
      if (set) {
        set.delete(subId);
        if (set.size === 0) this._subIdsByActor.delete(aid);
      }
    }
  }

  _cancelSubTimers(subId) {
    for (const map of [this._coalesceTimers, this._recheckTimers, this._retryTimers]) {
      const t = map.get(subId);
      if (t) {
        clearTimeout(t);
        map.delete(subId);
      }
    }
    const ctrlSet = this._inFlightControllers.get(subId);
    if (ctrlSet) {
      for (const ac of ctrlSet) {
        try { ac.abort(); } catch {}
      }
      this._inFlightControllers.delete(subId);
    }
  }

  _trackInFlight(subId, ac) {
    let set = this._inFlightControllers.get(subId);
    if (!set) {
      set = new Set();
      this._inFlightControllers.set(subId, set);
    }
    set.add(ac);
    return () => {
      const cur = this._inFlightControllers.get(subId);
      if (!cur) return;
      cur.delete(ac);
      if (cur.size === 0) this._inFlightControllers.delete(subId);
    };
  }

  _metaKey(subId) {
    return `${MCP_SUB_META_PREFIX}${subId}`;
  }

  _readSubFromDb(subId) {
    if (!this.store || typeof this.store.getMeta !== "function") return null;
    const raw = this.store.getMeta(this._metaKey(subId), null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.id !== subId) return null;
      const decrypted = decryptSecretPayload(this._encKey, subId, parsed.enc);
      if (!decrypted) return null;
      return {
        ...parsed,
        instance_id: String(parsed.instance_id || parsed.id),
        actor_role: String(parsed.actor_role || ""),
        _url: decrypted.url,
        _secret: decrypted.secret,
        _prev_secret: decrypted.prev_secret || "",
        _prev_secret_until: Number(decrypted.prev_secret_until || 0),
      };
    } catch {
      return null;
    }
  }

  _writeSubToDb(record) {
    if (!this.store || typeof this.store.setMeta !== "function") return;
    const enc = encryptSecretPayload(this._encKey, record.id, {
      url: record._url,
      secret: record._secret,
      ...(record._prev_secret ? { prev_secret: record._prev_secret } : {}),
      ...(record._prev_secret_until ? { prev_secret_until: record._prev_secret_until } : {}),
    });
    const toStore = {
      v: 1,
      id: record.id,
      instance_id: String(record.instance_id || record.id),
      event_name: record.event_name,
      actor_id: record.actor_id,
      actor_role: String(record.actor_role || ""),
      grant_id: record.grant_id,
      client_id: record.client_id || "",
      normalized_args: record.normalized_args || "{}",
      host_hash: record.host_hash || "",
      url_hash: record.url_hash || "",
      hub_origin: record.hub_origin || "",
      rev: Number(record.rev || 1),
      created_at: Number(record.created_at || 0),
      verified_at: Number(record.verified_at || 0),
      updated_at: Number(record.updated_at || 0),
      expires_at: Number(record.expires_at || 0),
      refresh_before: String(record.refresh_before || ""),
      health: record.health || {},
      enc,
    };
    this.store.setMeta(this._metaKey(record.id), JSON.stringify(toStore));
  }

  _deleteSubFromDb(subId) {
    if (!this.store || typeof this.store.deleteMeta !== "function") return false;
    return this.store.deleteMeta(this._metaKey(subId));
  }

  _isGrantAndActorAuthorized(
    actorId,
    grantId,
    { now = this.now(), requireEnabled = true, expectedRole = "", eventName = MCP_EVENT_INBOX_TASK_READY } = {}
  ) {
    if (!this.store || !actorId || !grantId) return { ok: false, reason: "invalid_principal" };
    const agent = this.store.getAgent(actorId);
    if (!agent) return { ok: false, reason: "agent_deleted" };
    if (
      !actorCanSubscribeEvent(
        {
          actorKind: agent.kind === "controller" ? "controller" : "agent",
          agentId: agent.id,
          role: agent.role,
          agent,
        },
        eventName
      )
    ) {
      return { ok: false, reason: "role_forbidden" };
    }
    if (expectedRole && String(agent.role || "") !== String(expectedRole)) {
      return { ok: false, reason: "role_changed" };
    }
    if (requireEnabled && !agent.enabled) {
      return { ok: false, reason: "agent_paused" };
    }
    const grant = typeof this.store.getOAuthGrant === "function" ? this.store.getOAuthGrant(grantId) : null;
    if (!grant) return { ok: false, reason: "grant_deleted" };
    if (grant.actor_id !== actorId) return { ok: false, reason: "grant_actor_mismatch" };
    if (grant.revoked_at !== null && grant.revoked_at !== undefined) {
      return { ok: false, reason: "grant_revoked" };
    }
    if (grant.refresh_token_expires_at && Number(grant.refresh_token_expires_at) <= now) {
      return { ok: false, reason: "grant_expired" };
    }
    return { ok: true, agent, grant };
  }

  _hasClaimableTask(actorId) {
    if (!this.store || !actorId) return false;
    try {
      const row = this.store
        .stmt("SELECT 1 AS hit FROM tasks WHERE to_agent_id = ? AND state = 'submitted' LIMIT 1")
        .get(String(actorId));
      return Boolean(row?.hit);
    } catch {
      return false;
    }
  }

  _getPendingLeaderUpdatesMaxSeq(actorId) {
    if (!this.store || !actorId) return 0;
    try {
      const wm = typeof this.store.getWatermark === "function" ? Number(this.store.getWatermark(String(actorId)) || 0) : 0;
      const row = this.store
        .stmt(`
          SELECT MAX(t.changed_seq) AS max_seq FROM tasks t
          WHERE t.from_node = ? AND t.changed_seq > ?
            AND t.state IN ('completed', 'failed', 'canceled', 'rejected', 'input-required', 'auth-required')
            AND NOT (COALESCE(t.source, '') = 'coordinator_subtask' AND t.state NOT IN ('input-required', 'auth-required'))
            AND COALESCE(t.source, '') != 'edge_cron'
            AND NOT (t.to_agent_id = t.from_node AND t.state IN ('completed', 'failed', 'input-required', 'auth-required'))
            AND NOT (
              t.state = 'canceled'
              AND EXISTS (
                SELECT 1 FROM messages m
                WHERE m.task_id = t.id AND m.kind = 'cancel' AND m.from_node = t.from_node
              )
            )
        `)
        .get(String(actorId), wm);
      return Number(row?.max_seq || 0);
    } catch {
      return 0;
    }
  }

  _checkPendingForSub(sub, { respectSeen = false } = {}) {
    if (!sub) return { pending: false, reason: "not_found" };
    if (sub.event_name === MCP_EVENT_LEADER_UPDATES_READY) {
      const maxSeq = this._getPendingLeaderUpdatesMaxSeq(sub.actor_id);
      if (maxSeq <= 0) return { pending: false, reason: "updates_empty" };
      if (respectSeen) {
        const seenSeq = Number(this._lastSeenUpdateSeqByInstance.get(sub.instance_id) || 0);
        if (maxSeq <= seenSeq) return { pending: false, reason: "already_seen" };
      }
      return { pending: true, reason: "pending" };
    }
    return this._hasClaimableTask(sub.actor_id)
      ? { pending: true, reason: "pending" }
      : { pending: false, reason: "inbox_empty" };
  }

  _hasPendingForSub(sub, { respectSeen = false } = {}) {
    return this._checkPendingForSub(sub, { respectSeen }).pending;
  }

  _loadFromStore() {
    if (!this.store || typeof this.store.listMetaByPrefix !== "function") return;
    const now = this.now();
    const rows = this.store.listMetaByPrefix(MCP_SUB_META_PREFIX);
    for (const row of rows) {
      const subId = String(row.key || "").slice(MCP_SUB_META_PREFIX.length);
      if (!subId) continue;
      let parsed;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        this._deleteSubFromDb(subId);
        continue;
      }
      const decrypted = decryptSecretPayload(this._encKey, subId, parsed?.enc);
      if (!decrypted) {
        this.logger?.warn?.(`[mcp-events] 订阅 ${subId} 无法解密（可能 server.secret 已更换），已清理`);
        this._deleteSubFromDb(subId);
        continue;
      }
      if (Number(parsed.expires_at || 0) <= now) {
        this._deleteSubFromDb(subId);
        if (parsed.actor_id) {
          this._recentStatusByActor.set(parsed.actor_id, {
            status: "expired",
            updated_at: now,
            last_error: "实时提醒订阅已过期，请在客户端重新订阅",
          });
        }
        continue;
      }
      const authChk = this._isGrantAndActorAuthorized(parsed.actor_id, parsed.grant_id, {
        now,
        requireEnabled: false,
        expectedRole: parsed.actor_role || "",
        eventName: parsed.event_name || MCP_EVENT_INBOX_TASK_READY,
      });
      if (!authChk.ok) {
        this._deleteSubFromDb(subId);
        continue;
      }
      const rec = {
        ...parsed,
        instance_id: String(parsed.instance_id || parsed.id),
        actor_role: String(parsed.actor_role || ""),
        _url: decrypted.url,
        _secret: decrypted.secret,
        _prev_secret: decrypted.prev_secret || "",
        _prev_secret_until: Number(decrypted.prev_secret_until || 0),
      };
      this._indexSub(rec);
    }
  }

  // 启动完成后对有积压待领任务的活跃订阅安排一次合并检查
  reconcileOnStartup() {
    if (this._stopped || this._outboundDisabled) return;
    const now = this.now();
    for (const sub of [...this._subsById.values()]) {
      if (Number(sub.expires_at || 0) <= now) continue;
      const authChk = this._isGrantAndActorAuthorized(sub.actor_id, sub.grant_id, {
        now,
        requireEnabled: true,
        expectedRole: sub.actor_role || "",
        eventName: sub.event_name,
      });
      if (!authChk.ok) continue;
      if (this._isHubOriginMismatched(sub)) continue;
      if (this._hasPendingForSub(sub, { respectSeen: true })) {
        this._scheduleCoalescedDelivery(sub.id, { fromRecheck: false });
      }
    }
  }

  _deriveSubscriptionId({ grantId, actorId, eventName, canonicalUrl, canonicalArgs }) {
    const material = JSON.stringify([
      String(grantId),
      String(actorId),
      String(eventName),
      String(canonicalUrl),
      String(canonicalArgs),
    ]);
    const digest = crypto.createHmac("sha256", this._idKey).update(material, "utf8").digest("hex").slice(0, 24);
    return `sub_${digest}`;
  }

  _pruneChallengeCache(now) {
    for (const [k, entry] of this._challengeCache) {
      if (!entry || Number(entry.exp || 0) <= now) this._challengeCache.delete(k);
    }
    while (this._challengeCache.size > MAX_CHALLENGE_CACHE_ENTRIES) {
      const oldest = this._challengeCache.keys().next().value;
      if (!oldest) break;
      this._challengeCache.delete(oldest);
    }
  }

  _clearChallengeCacheForSub(subId) {
    if (!subId) return;
    for (const [k, entry] of [...this._challengeCache.entries()]) {
      if (entry?.subId === subId) this._challengeCache.delete(k);
    }
    for (const [fk, entry] of [...this._inFlightChallenges.entries()]) {
      if (entry?.subId === subId) this._inFlightChallenges.delete(fk);
    }
  }

  _maybeLogProbe(details) {
    try {
      const env = this.envResolver() || process.env;
      if (!isMcpEventsProbeEnabled(env)) return;
      emitMcpProbeLog(
        {
          ts: new Date(this.now()).toISOString(),
          component: "mcp-events",
          ...details,
        },
        this.logger
      );
    } catch {}
  }

  async _performChallengeVerification({
    subId,
    eventName = "",
    hostHash = "",
    hubOrigin = "",
    flightGenTag = "",
    url,
    secretBytes,
    prevSecretBytes = null,
    grantId,
    actorId,
    secretRaw,
    isStillValid = null,
    bypassCache = false,
  }) {
    if (this._outboundDisabled) {
      return { ok: false, disabled: true, reason: "hosted_outbound_disabled" };
    }
    const now = this.now();
    this._pruneChallengeCache(now);
    // 缓存键绑定订阅 ID 与当前 Hub 公网源：不同事件拥有不同 X-MCP-Subscription-Id，域名变化时也绝不命中旧域名的验证缓存
    const cacheKey = sha256Hex(`${grantId}\0${actorId}\0${subId}\0${url}\0${secretRaw}\0${hubOrigin}`);
    if (!bypassCache) {
      const cachedEntry = this._challengeCache.get(cacheKey);
      if (cachedEntry && Number(cachedEntry.exp || 0) > now) {
        if (typeof isStillValid === "function" && !isStillValid()) {
          return { ok: false, reason: "concurrent_revoked" };
        }
        return { ok: true, cached: true };
      }
    }

    // 在途验证按撤销代数隔离：退订后立即重订拥有新代数，绝不复用已取消请求的挂起 Promise；
    // 同一代数/同一密钥/同一公网源的并发验证仍自动合并为单次出站请求。
    const flightKey = `${cacheKey}\0${flightGenTag}`;
    const existingFlight = this._inFlightChallenges.get(flightKey);
    if (existingFlight) {
      const sharedRes = await existingFlight.promise;
      if (typeof isStillValid === "function" && !isStillValid()) {
        return { ok: false, reason: "concurrent_revoked" };
      }
      return sharedRes;
    }

    // 独立限制实际出站 Challenge 并发数（覆盖同订阅并发换不同密钥或公网源切换场景）
    const actorFlight = Number(this._inFlightChallengesByActor.get(actorId) || 0);
    const hostFlight = Number(this._inFlightChallengesByHost.get(hostHash) || 0);
    if (
      actorFlight >= MAX_INFLIGHT_CHALLENGES_PER_ACTOR ||
      hostFlight >= MAX_INFLIGHT_CHALLENGES_PER_HOST ||
      this._inFlightChallengesGlobal >= MAX_INFLIGHT_CHALLENGES_GLOBAL
    ) {
      return { ok: false, reason: "limit_exceeded" };
    }
    this._incCounter(this._inFlightChallengesByActor, actorId);
    this._incCounter(this._inFlightChallengesByHost, hostHash);
    this._inFlightChallengesGlobal += 1;

    const runVerification = async () => {
      const challenge = crypto.randomBytes(24).toString("base64url");
      const webhookId = `msg_verify_${crypto.randomBytes(12).toString("hex")}`;
      const timestampSec = String(Math.floor(this.now() / 1000));
      const rawBody = JSON.stringify({ type: "verification", challenge });
      const sigKeys = prevSecretBytes ? [secretBytes, prevSecretBytes] : [secretBytes];
      const signature = computeStandardWebhookSignatureHeader(sigKeys, webhookId, timestampSec, rawBody);

      const ac = new AbortController();
      const untrack = this._trackInFlight(subId, ac);
      const startedAt = this.now();
      try {
        const res = await this._httpSender({
          url,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "a2a-hub-mcp-events/1.0",
            "webhook-id": webhookId,
            "webhook-timestamp": timestampSec,
            "webhook-signature": signature,
            "X-MCP-Subscription-Id": subId,
          },
          body: rawBody,
          timeoutMs: this.challengeTimeoutMs,
          maxBodyBytes: 16 * 1024,
          discardBodyOnNon2xx: true,
          signal: ac.signal,
          ...(this.hosted
            ? {
                hosted: true,
                outboundEnabled: !this._outboundDisabled,
                env: {},
                requestFn: this._requestFn,
                limiter: this._limiter,
              }
            : {
                env: this.envResolver() || process.env,
                ...(this._requestFn ? { requestFn: this._requestFn } : {}),
              }),
          lookupFn: this._lookupFn,
          allowLoopback: this._allowLoopback,
          tlsOptions: this._tlsOptions,
        });

        const durationMs = Math.max(0, this.now() - startedAt);
        if (typeof isStillValid === "function" && !isStillValid()) {
          return { ok: false, reason: "concurrent_revoked" };
        }
        if (res.status < 200 || res.status >= 300) {
          this._maybeLogProbe({ phase: "challenge", ...(eventName ? { event_name: eventName } : {}), ok: false, http_status: res.status, reason: "http_status", duration_ms: durationMs });
          return { ok: false, reason: "http_status" };
        }
        let parsed;
        try {
          parsed = JSON.parse(res.text || "");
        } catch {
          this._maybeLogProbe({ phase: "challenge", ...(eventName ? { event_name: eventName } : {}), ok: false, http_status: res.status, reason: "challenge_failed", duration_ms: durationMs });
          return { ok: false, reason: "challenge_failed" };
        }
        if (!parsed || typeof parsed !== "object" || typeof parsed.challenge !== "string" || !timingSafeEqualStr(parsed.challenge, challenge)) {
          this._maybeLogProbe({ phase: "challenge", ...(eventName ? { event_name: eventName } : {}), ok: false, http_status: res.status, reason: "challenge_failed", duration_ms: durationMs });
          return { ok: false, reason: "challenge_failed" };
        }
        // 仅当验证期间未被退订、撤权或角色变更时写入挑战缓存，并立即裁剪维持上限
        if (typeof isStillValid === "function" && !isStillValid()) {
          return { ok: false, reason: "concurrent_revoked" };
        }
        if (this.challengeCacheTtlMs > 0) {
          const writeNow = this.now();
          this._challengeCache.set(cacheKey, { exp: writeNow + this.challengeCacheTtlMs, subId });
          this._pruneChallengeCache(writeNow);
        }
        this._maybeLogProbe({ phase: "challenge", ...(eventName ? { event_name: eventName } : {}), ok: true, http_status: res.status, duration_ms: durationMs });
        return { ok: true, cached: false };
      } catch (err) {
        if (typeof isStillValid === "function" && !isStillValid()) {
          return { ok: false, reason: "concurrent_revoked" };
        }
        const reason = classifyOutboundError(err);
        this._maybeLogProbe({ phase: "challenge", ...(eventName ? { event_name: eventName } : {}), ok: false, reason, duration_ms: Math.max(0, this.now() - startedAt) });
        return { ok: false, reason };
      } finally {
        untrack();
        this._decCounter(this._inFlightChallengesByActor, actorId);
        this._decCounter(this._inFlightChallengesByHost, hostHash);
        this._inFlightChallengesGlobal = Math.max(0, this._inFlightChallengesGlobal - 1);
      }
    };

    const flightPromise = runVerification();
    this._inFlightChallenges.set(flightKey, { promise: flightPromise, subId });
    try {
      return await flightPromise;
    } finally {
      if (this._inFlightChallenges.get(flightKey)?.promise === flightPromise) {
        this._inFlightChallenges.delete(flightKey);
      }
    }
  }

  _countActiveSubsForHost(hostHash, excludeSubId = "") {
    let count = 0;
    for (const sub of this._subsById.values()) {
      if (sub.id === excludeSubId) continue;
      if (sub.host_hash === hostHash) count += 1;
    }
    return count;
  }

  _countEffectiveActorSubs(actorId) {
    const active = this._subIdsByActor.get(actorId);
    const pending = this._pendingQuotaByActor.get(actorId);
    if (!pending || pending.size === 0) return active?.size || 0;
    if (!active || active.size === 0) return pending.size;
    let count = active.size;
    for (const sid of pending) {
      if (!active.has(sid)) count += 1;
    }
    return count;
  }

  _countEffectiveHostSubs(hostHash) {
    const seen = new Set();
    for (const sub of this._subsById.values()) {
      if (sub.host_hash === hostHash) seen.add(sub.id);
    }
    const pending = this._pendingQuotaByHost.get(hostHash);
    if (pending) {
      for (const sid of pending) seen.add(sid);
    }
    return seen.size;
  }

  _countEffectiveGlobalSubs() {
    let count = this._subsById.size;
    for (const sid of this._pendingQuotaBySubId.keys()) {
      if (!this._subsById.has(sid)) count += 1;
    }
    return count;
  }

  // 在发起锁外 Challenge 前同步预占配额，防止并发突发绕过单 Agent / 单主机 / 全局上限
  _reservePendingQuota(subId, actorId, hostHash) {
    if (this._subsById.has(subId)) {
      return { ok: true, reserved: false };
    }
    const existingPending = this._pendingQuotaBySubId.get(subId);
    if (existingPending) {
      existingPending.count += 1;
      return { ok: true, reserved: true };
    }
    if (this._countEffectiveActorSubs(actorId) >= MAX_SUBS_PER_ACTOR) {
      return { ok: false, message: "当前 Agent 的事件订阅数已达上限" };
    }
    if (this._countEffectiveHostSubs(hostHash) >= MAX_SUBS_PER_HOST) {
      return { ok: false, message: "该回调主机的事件订阅数已达上限" };
    }
    if (this._countEffectiveGlobalSubs() >= MAX_SUBS_GLOBAL) {
      return { ok: false, message: "中台全局事件订阅数已达上限" };
    }
    this._pendingQuotaBySubId.set(subId, { actorId, hostHash, count: 1 });
    let aSet = this._pendingQuotaByActor.get(actorId);
    if (!aSet) {
      aSet = new Set();
      this._pendingQuotaByActor.set(actorId, aSet);
    }
    aSet.add(subId);
    let hSet = this._pendingQuotaByHost.get(hostHash);
    if (!hSet) {
      hSet = new Set();
      this._pendingQuotaByHost.set(hostHash, hSet);
    }
    hSet.add(subId);
    return { ok: true, reserved: true };
  }

  _releasePendingQuota(subId) {
    const entry = this._pendingQuotaBySubId.get(subId);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count > 0) return;
    this._pendingQuotaBySubId.delete(subId);
    const aSet = this._pendingQuotaByActor.get(entry.actorId);
    if (aSet) {
      aSet.delete(subId);
      if (aSet.size === 0) this._pendingQuotaByActor.delete(entry.actorId);
    }
    const hSet = this._pendingQuotaByHost.get(entry.hostHash);
    if (hSet) {
      hSet.delete(subId);
      if (hSet.size === 0) this._pendingQuotaByHost.delete(entry.hostHash);
    }
  }

  async subscribe(msg, ctx) {
    const id = msg?.id ?? null;
    if (!actorCanSubscribeInboxEvent(ctx)) {
      return makeRpcError(id, -32024, "MCP Events 订阅仅支持 OAuth 绑定的独立或云端 Agent", {
        status: 403,
        error: "forbidden",
      });
    }
    const grantId = String(ctx?.rawActor?.oauthGrantId || "").trim();
    const clientId = String(ctx?.rawActor?.oauthClientId || "").trim();
    if (!grantId) {
      return makeRpcError(id, -32024, "缺少 OAuth 授权上下文，禁止订阅事件", {
        status: 403,
        error: "forbidden",
      });
    }

    const params = msg?.params;
    if (!isPlainObject(params)) {
      return makeRpcError(id, -32602, "events/subscribe 缺少 params 对象");
    }
    const eventName = String(params.name || "").trim();
    if (!SUPPORTED_MCP_EVENTS.includes(eventName)) {
      return makeRpcError(id, -32602, `未知或无权订阅的事件: ${eventName || "(空)"}`);
    }
    if (eventName === MCP_EVENT_LEADER_UPDATES_READY && !actorCanSubscribeLeaderUpdatesEvent(ctx)) {
      return makeRpcError(id, -32024, "仅总管 Agent (Leader) 可订阅 leader.updates_ready", {
        status: 403,
        error: "leader_required",
      });
    }
    if (this._outboundDisabled) {
      return makeRpcError(id, -32015, "托管模式默认关闭未隔离出站（mcp_events）", {
        status: 403,
        error: "hosted_outbound_disabled",
        reason: "hosted_outbound_disabled",
      });
    }
    const rawArgs = params.arguments;
    if (rawArgs !== undefined && rawArgs !== null) {
      if (!isPlainObject(rawArgs) || Object.keys(rawArgs).length > 0) {
        return makeRpcError(id, -32602, `${eventName} 不接受过滤参数`);
      }
    }
    const canonicalArgs = "{}";

    const delivery = params.delivery;
    if (!isPlainObject(delivery) || String(delivery.mode || "").trim() !== "webhook") {
      return makeRpcError(id, -32602, "当前仅支持 delivery.mode = \"webhook\"");
    }
    let staticCheck;
    try {
      staticCheck = assertStaticSafeHttpsUrl(delivery.url, {
        hosted: this.hosted,
        allowLoopback: this._allowLoopback,
        allowedPorts: new Set([443]),
        forbidFragment: true,
        urlLabel: "回调 URL",
        errorCode: "invalid_callback_url",
      });
    } catch (err) {
      const reason = classifyOutboundError(err);
      return makeRpcError(id, -32015, "回调 URL 不符合安全策略", { reason });
    }
    const parsedSecret = parseStandardWebhookSecret(delivery.secret);
    if (!parsedSecret.ok) {
      return makeRpcError(id, -32602, parsedSecret.error);
    }
    const ttlMs = clampTtlMs(params.ttlMs);
    if (ttlMs === null) {
      return makeRpcError(id, -32602, "ttlMs 必须是正数或 null");
    }

    const actorId = ctx.agentId;
    const authPre = this._isGrantAndActorAuthorized(actorId, grantId, { requireEnabled: true, eventName });
    if (!authPre.ok) {
      return makeRpcError(id, -32024, "当前 Agent 或 OAuth 授权不可用", {
        status: 403,
        error: authPre.reason,
      });
    }

    const subId = this._deriveSubscriptionId({
      grantId,
      actorId,
      eventName,
      canonicalUrl: staticCheck.url,
      canonicalArgs,
    });
    const hostHash = sha256Hex(staticCheck.host).slice(0, 16);
    const urlHash = sha256Hex(staticCheck.url).slice(0, 16);

    const existingBefore = this._readSubFromDb(subId);
    const preHubOrigin = this._currentHubOrigin();
    if (existingBefore?.hub_origin && !preHubOrigin) {
      return makeRpcError(id, -32015, "Hub 当前缺少公网访问地址，无法续订已绑定公网域名的订阅", {
        reason: "hub_origin_unavailable",
      });
    }
    const quotaReservation = this._reservePendingQuota(subId, actorId, hostHash);
    if (!quotaReservation.ok) {
      return makeRpcError(id, -32015, quotaReservation.message || "事件订阅数已达上限", {
        reason: "limit_exceeded",
      });
    }

    const expectedRole = String(authPre.agent?.role || "");
    const reqSeq = this._nextSeq();
    this._beginOp(subId, actorId, grantId);
    let actorRoleMap = this._inFlightSubscribeRolesByActor.get(actorId);
    if (!actorRoleMap) {
      actorRoleMap = new Map();
      this._inFlightSubscribeRolesByActor.set(actorId, actorRoleMap);
    }
    actorRoleMap.set(reqSeq, { role: expectedRole, subId });

    const startCancelGen = this._getCancelGen(subId);
    const startActorRevokeGen = this._getActorRevokeGen(actorId);
    const startGrantRevokeGen = this._getGrantRevokeGen(grantId);
    const isSubscribeStillValid = () => {
      if (this._stopped) return false;
      if (
        this._getCancelGen(subId) !== startCancelGen ||
        this._getActorRevokeGen(actorId) !== startActorRevokeGen ||
        this._getGrantRevokeGen(grantId) !== startGrantRevokeGen
      ) {
        return false;
      }
      const curAgent = this.store?.getAgent?.(actorId);
      if (!curAgent || !curAgent.enabled) return false;
      if (expectedRole && String(curAgent.role || "") !== expectedRole) return false;
      return true;
    };

    let savedRecord = null;
    let commitDenied = null;
    try {
      // 若是同身份换密钥刷新，Challenge 验证期同样支持平滑过渡
      let prevSecretForChallenge = null;
      if (existingBefore && existingBefore._secret && existingBefore._secret !== parsedSecret.raw) {
        const oldParsed = parseStandardWebhookSecret(existingBefore._secret);
        if (oldParsed.ok) prevSecretForChallenge = oldParsed.keyBytes;
      }
      const originChangedOnRenew = Boolean(
        existingBefore?.hub_origin && preHubOrigin && existingBefore.hub_origin !== preHubOrigin
      );

      // 严禁在 SQLite 事务内执行 Challenge 网络握手，且不持锁阻塞并发退订！
      const verify = await this._performChallengeVerification({
        subId,
        eventName,
        hostHash,
        hubOrigin: preHubOrigin,
        flightGenTag: `${startCancelGen}:${startActorRevokeGen}:${startGrantRevokeGen}`,
        url: staticCheck.url,
        secretBytes: parsedSecret.keyBytes,
        prevSecretBytes: prevSecretForChallenge,
        grantId,
        actorId,
        secretRaw: parsedSecret.raw,
        isStillValid: isSubscribeStillValid,
        bypassCache: originChangedOnRenew,
      });
      if (!verify.ok) {
        return makeRpcError(id, -32015, "回调地址验证未通过", { reason: verify.reason });
      }

      // 锁外网络完成后，短事务内重检授权、角色一致、公网源未漂移、配额、并发退订/撤权代数以及续订请求序号
      const commitNow = this.now();
      this.store.transaction(() => {
        if (!isSubscribeStillValid()) {
          commitDenied = { code: -32015, message: "订阅在验证期间被并发取消、撤销或角色变更", reason: "concurrent_revoked" };
          return;
        }
        const authPost = this._isGrantAndActorAuthorized(actorId, grantId, {
          now: commitNow,
          requireEnabled: true,
          expectedRole,
          eventName,
        });
        if (!authPost.ok) {
          commitDenied = { code: -32024, message: "授权或角色在验证期间已失效", reason: authPost.reason };
          return;
        }
        const latestDb = this._readSubFromDb(subId);
        const commitHubOrigin = this._currentHubOrigin();
        if (latestDb?.hub_origin && !commitHubOrigin) {
          commitDenied = {
            code: -32015,
            message: "Hub 当前缺少公网访问地址，拒绝覆盖已有公网域名绑定",
            reason: "hub_origin_unavailable",
          };
          return;
        }
        // 验证与落库之间若 Hub 公网域名发生变化，禁止把新域名借旧验证结果落库
        if (commitHubOrigin !== preHubOrigin) {
          commitDenied = {
            code: -32015,
            message: "Hub 公网域名在订阅验证期间发生变化，请重试订阅",
            reason: "hub_origin_changed",
          };
          return;
        }
        if (latestDb) {
          const committedSeq = Number(this._committedSubscribeSeqByInstance.get(latestDb.instance_id) || 0);
          if (reqSeq <= committedSeq) {
            commitDenied = {
              code: -32015,
              message: "存在更新的并发订阅或密钥轮换请求，已放弃旧请求写入",
              reason: "concurrent_superseded",
            };
            return;
          }
        } else {
          const actorSubsNow = this._subIdsByActor.get(actorId)?.size || 0;
          if (
            actorSubsNow >= MAX_SUBS_PER_ACTOR ||
            this._countActiveSubsForHost(hostHash) >= MAX_SUBS_PER_HOST ||
            this._subsById.size >= MAX_SUBS_GLOBAL
          ) {
            commitDenied = { code: -32015, message: "事件订阅数已达上限", reason: "limit_exceeded" };
            return;
          }
        }
        // 订阅有效期不得超过已知 OAuth Refresh Token 有效期
        const grantExp = Number(authPost.grant?.refresh_token_expires_at || 0);
        let expiresAt = commitNow + ttlMs;
        if (grantExp > commitNow && expiresAt > grantExp) {
          expiresAt = grantExp;
        }
        const refreshBefore = computeRefreshBeforeIso(commitNow, expiresAt);

        const instanceId = latestDb?.instance_id || `inst_${crypto.randomBytes(8).toString("hex")}`;
        const rotatedSecret = Boolean(latestDb && latestDb._secret && latestDb._secret !== parsedSecret.raw);
        const prevHealth = latestDb?.health && typeof latestDb.health === "object" ? latestDb.health : null;
        const nextHealth = prevHealth
          ? {
              ...prevHealth,
              status: prevHealth.status === "healthy" ? "healthy" : "verified",
              consecutive_failures: 0,
              last_error: "",
              last_error_code: "",
            }
          : {
              status: "verified",
              last_delivery_status: "idle",
              last_delivery_at: 0,
              last_success_delivery_at: 0,
              last_consumed_at: 0,
              last_consumed_seq: 0,
              awaiting_since: 0,
              unacked_deliveries: 0,
              consecutive_failures: 0,
              last_error: "",
              last_error_code: "",
            };

        savedRecord = {
          v: 1,
          id: subId,
          instance_id: instanceId,
          event_name: eventName,
          actor_id: actorId,
          actor_role: expectedRole || String(authPost.agent?.role || ""),
          grant_id: grantId,
          client_id: clientId,
          normalized_args: canonicalArgs,
          host_hash: hostHash,
          url_hash: urlHash,
          hub_origin: commitHubOrigin || latestDb?.hub_origin || "",
          rev: Number(latestDb?.rev || 0) + 1,
          created_at: Number(latestDb?.created_at || commitNow),
          verified_at: commitNow,
          updated_at: commitNow,
          expires_at: expiresAt,
          refresh_before: refreshBefore,
          health: nextHealth,
          _url: staticCheck.url,
          _secret: parsedSecret.raw,
          _prev_secret: rotatedSecret ? latestDb._secret : (latestDb?._prev_secret || ""),
          _prev_secret_until: rotatedSecret
            ? commitNow + this.secretRotationGraceMs
            : (Number(latestDb?._prev_secret_until || 0) > commitNow ? Number(latestDb._prev_secret_until) : 0),
        };
        this._writeSubToDb(savedRecord);
        this._committedSubscribeSeqByInstance.set(instanceId, reqSeq);
      });
    } finally {
      const rMap = this._inFlightSubscribeRolesByActor.get(actorId);
      if (rMap) {
        rMap.delete(reqSeq);
        if (rMap.size === 0) this._inFlightSubscribeRolesByActor.delete(actorId);
      }
      this._endOp(subId, actorId, grantId);
      if (quotaReservation.reserved) this._releasePendingQuota(subId);
    }

    if (commitDenied || !savedRecord) {
      return makeRpcError(
        id,
        commitDenied?.code || -32015,
        commitDenied?.message || "订阅激活失败",
        { reason: commitDenied?.reason || "commit_aborted" }
      );
    }

    this._indexSub(savedRecord);
    this._recentStatusByActor.delete(actorId);
    // 刚建好订阅若已存在待处理任务/未确认更新，立刻合并安排一次唤醒
    if (this._hasPendingForSub(savedRecord, { respectSeen: true })) {
      this._scheduleCoalescedDelivery(savedRecord.id, { fromRecheck: false });
    }
    return {
      jsonrpc: "2.0",
      id,
      result: {
        id: savedRecord.id,
        refreshBefore: savedRecord.refresh_before,
        cursor: null,
        truncated: false,
      },
    };
  }

  async unsubscribe(msg, ctx) {
    const id = msg?.id ?? null;
    if (!actorCanSubscribeInboxEvent(ctx)) {
      return makeRpcError(id, -32024, "MCP Events 退订仅支持 OAuth 绑定的独立或云端 Agent", {
        status: 403,
        error: "forbidden",
      });
    }
    const grantId = String(ctx?.rawActor?.oauthGrantId || "").trim();
    if (!grantId) {
      return makeRpcError(id, -32024, "缺少 OAuth 授权上下文", { status: 403, error: "forbidden" });
    }
    const params = msg?.params;
    if (!isPlainObject(params)) {
      return makeRpcError(id, -32602, "events/unsubscribe 缺少 params 对象");
    }
    const eventName = String(params.name || "").trim();
    if (!eventName) {
      return makeRpcError(id, -32602, "events/unsubscribe 缺少事件名 params.name");
    }
    const rawArgs = params.arguments;
    if (rawArgs !== undefined && rawArgs !== null && (!isPlainObject(rawArgs) || Object.keys(rawArgs).length > 0)) {
      return makeRpcError(id, -32602, "events/unsubscribe 参数 arguments 无效");
    }
    const delivery = params.delivery;
    if (!isPlainObject(delivery) || typeof delivery.url !== "string" || !delivery.url.trim()) {
      return makeRpcError(id, -32602, "events/unsubscribe 缺少 delivery.url");
    }
    if (delivery.mode !== undefined && String(delivery.mode).trim() !== "webhook") {
      return makeRpcError(id, -32602, "不支持的 delivery.mode");
    }
    let canonicalUrl;
    try {
      canonicalUrl = assertStaticSafeHttpsUrl(delivery.url, {
        hosted: this.hosted,
        allowLoopback: this._allowLoopback,
        allowedPorts: new Set([443]),
        forbidFragment: true,
        urlLabel: "回调 URL",
        errorCode: "invalid_callback_url",
      }).url;
    } catch {
      // 不合法 URL 肯定不存在对应订阅；按 OpenAI 指南对不存在的订阅幂等返回成功
      return { jsonrpc: "2.0", id, result: {} };
    }

    const actorId = ctx.agentId;
    const subId = this._deriveSubscriptionId({
      grantId,
      actorId,
      eventName,
      canonicalUrl,
      canonicalArgs: "{}",
    });

    // 立即递增在途操作代数并中止正在进行的同身份 Challenge / 投递，同时清除挑战缓存避免重订跳过验证（零阻塞、零 Map 泄漏）
    this._bumpCancelGen(subId);
    this._cancelSubTimers(subId);
    this._clearChallengeCacheForSub(subId);
    this.store.transaction(() => {
      this._deleteSubFromDb(subId);
    });
    this._unindexSub(subId, actorId);
    // 遵循 OpenAI 实测行为：不存在也幂等成功返回 {}
    return { jsonrpc: "2.0", id, result: {} };
  }

  revokeByGrant(grantId, { reason = "revoked" } = {}) {
    const gid = String(grantId || "").trim();
    if (!gid) return 0;
    this._bumpGrantRevokeGen(gid);
    let removed = 0;
    const now = this.now();
    for (const sub of [...this._subsById.values()]) {
      if (sub.grant_id !== gid) continue;
      this._bumpCancelGen(sub.id);
      this._cancelSubTimers(sub.id);
      this._clearChallengeCacheForSub(sub.id);
      this._deleteSubFromDb(sub.id);
      this._unindexSub(sub.id, sub.actor_id);
      this._recentStatusByActor.set(sub.actor_id, {
        status: reason,
        updated_at: now,
        last_error: "OAuth 授权已撤销，实时提醒已停止",
      });
      removed += 1;
    }
    return removed;
  }

  revokeByActor(actorId, { reason = "revoked", recordNotice = true } = {}) {
    const aid = String(actorId || "").trim();
    if (!aid) return 0;
    this._bumpActorRevokeGen(aid);
    const ids = [...(this._subIdsByActor.get(aid) || [])];
    let removed = 0;
    const now = this.now();
    for (const subId of ids) {
      this._bumpCancelGen(subId);
      this._cancelSubTimers(subId);
      this._clearChallengeCacheForSub(subId);
      this._deleteSubFromDb(subId);
      this._unindexSub(subId, aid);
      removed += 1;
    }
    if (removed > 0 && recordNotice) {
      this._recentStatusByActor.set(aid, {
        status: reason,
        updated_at: now,
        last_error: "授权或节点状态变更，实时提醒已停止",
      });
    } else if (!recordNotice) {
      this._recentStatusByActor.delete(aid);
    }
    return removed;
  }

  _scheduleCoalescedDelivery(subId, { fromRecheck = false } = {}) {
    if (this._stopped || this._outboundDisabled) return;
    const sub = this._subsById.get(subId);
    if (!sub) return;
    // 若当前订阅实例正有在途投递，记录脏标记待本轮结束后再合并检查，既不叠加并发也不丢新任务提醒
    if (this._inFlightDeliveryInstances.has(sub.instance_id)) {
      this._dirtyDeliveryInstances.add(sub.instance_id);
      return;
    }
    // 规则 1：每个订阅首次触发后固定短窗合并，连续事件不无限延长窗口；已有退避重试在途时不重置重试预算
    if (this._coalesceTimers.has(subId) || this._retryTimers.has(subId)) {
      return;
    }
    const waitMs = this.coalesceMs;
    const timer = setTimeout(() => {
      this._coalesceTimers.delete(subId);
      void this._deliverForSubscription(subId, { fromRecheck }).catch((err) => {
        this.logger?.warn?.(`[mcp-events] 投递异常 (${subId}): ${err?.message || err}`);
      });
    }, waitMs);
    if (typeof timer.unref === "function") timer.unref();
    this._coalesceTimers.set(subId, timer);
  }

  _scheduleForActorEvent(actorId, eventName) {
    const aid = String(actorId || "").trim();
    if (!aid || !eventName) return;
    const subIds = this._subIdsByActor.get(aid);
    if (!subIds || subIds.size === 0) return;
    for (const subId of [...subIds]) {
      const sub = this._subsById.get(subId);
      if (!sub || sub.event_name !== eventName) continue;
      this._scheduleCoalescedDelivery(subId, { fromRecheck: false });
    }
  }

  _schedulePostReceiptRecheck(agentId) {
    if (this._stopped || this._outboundDisabled || !agentId) return;
    const subIds = this._subIdsByActor.get(agentId);
    if (!subIds || subIds.size === 0) return;
    if (!this._hasClaimableTask(agentId)) return;
    for (const subId of [...subIds]) {
      const sub = this._subsById.get(subId);
      if (sub && sub.event_name !== MCP_EVENT_INBOX_TASK_READY) continue;
      // 按订阅去重，不重复叠加复查定时器
      if (this._recheckTimers.has(subId)) continue;
      const timer = setTimeout(() => {
        this._recheckTimers.delete(subId);
        if (this._stopped) return;
        const curSub = this._subsById.get(subId);
        if (!curSub || curSub.event_name !== MCP_EVENT_INBOX_TASK_READY) return;
        if (this._hasClaimableTask(curSub.actor_id)) {
          this._scheduleCoalescedDelivery(subId, { fromRecheck: true });
        }
      }, this.postReceiptRecheckMs);
      if (typeof timer.unref === "function") timer.unref();
      this._recheckTimers.set(subId, timer);
    }
  }

  _cancelRechecksForActor(
    agentId,
    { grantId = "", cancelRetriesIfEmpty = false, eventName = MCP_EVENT_INBOX_TASK_READY } = {}
  ) {
    const subIds = this._subIdsByActor.get(agentId);
    if (!subIds) return;
    const isEmpty = cancelRetriesIfEmpty
      ? eventName === MCP_EVENT_LEADER_UPDATES_READY
        ? this._getPendingLeaderUpdatesMaxSeq(agentId) === 0
        : !this._hasClaimableTask(agentId)
      : false;
    for (const subId of [...subIds]) {
      const sub = this._subsById.get(subId);
      if (eventName) {
        const effectiveEvent = sub ? (sub.event_name || MCP_EVENT_INBOX_TASK_READY) : MCP_EVENT_INBOX_TASK_READY;
        if (effectiveEvent !== eventName) continue;
      }
      if (grantId && (!sub || sub.grant_id !== grantId)) continue;
      const t = this._recheckTimers.get(subId);
      if (t) {
        clearTimeout(t);
        this._recheckTimers.delete(subId);
      }
      if (isEmpty) {
        const ct = this._coalesceTimers.get(subId);
        if (ct) {
          clearTimeout(ct);
          this._coalesceTimers.delete(subId);
        }
        const rt = this._retryTimers.get(subId);
        if (rt) {
          clearTimeout(rt);
          this._retryTimers.delete(subId);
        }
      }
    }
  }

  // 在短事务内基于最新持久化健康态执行增量更新，防止异步投递与实时消费交错时互相覆盖。
  _updateSubHealth(subId, expectedInstanceId, mutateFn) {
    let updated = null;
    this.store.transaction(() => {
      const latest = this._readSubFromDb(subId);
      if (!latest) return;
      if (expectedInstanceId && latest.instance_id !== expectedInstanceId) return;
      const prevHealth = latest.health && typeof latest.health === "object" ? { ...latest.health } : {};
      const nextHealth = mutateFn(prevHealth, latest);
      if (!nextHealth) return;
      updated = {
        ...latest,
        updated_at: this.now(),
        health: nextHealth,
      };
      this._writeSubToDb(updated);
    });
    if (updated) this._indexSub(updated);
    return updated;
  }

  async _deliverForSubscription(
    subId,
    { attempt = 0, existingEventId = "", existingBody = "", fromRecheck = false, expectedInstanceId = "" } = {}
  ) {
    if (this._stopped) return { ok: false, skipped: true, reason: "stopped" };
    if (this._outboundDisabled) {
      return { ok: false, skipped: true, disabled: true, reason: "hosted_outbound_disabled" };
    }
    const now = this.now();
    // 规则 2：每次投递及重试前都从权威数据库重检订阅、实例、有效期、授权与待办
    const sub = this._readSubFromDb(subId);
    if (!sub) {
      this._unindexSub(subId);
      this._cancelSubTimers(subId);
      return { ok: false, skipped: true, reason: "not_found" };
    }
    if (expectedInstanceId && sub.instance_id !== expectedInstanceId) {
      return { ok: false, skipped: true, reason: "instance_changed" };
    }
    if (this._inFlightDeliveryInstances.has(sub.instance_id)) {
      this._dirtyDeliveryInstances.add(sub.instance_id);
      return { ok: false, skipped: true, reason: "already_in_flight" };
    }
    if (Number(sub.expires_at || 0) <= now) {
      this._cancelSubTimers(subId);
      this._deleteSubFromDb(subId);
      this._unindexSub(subId, sub.actor_id);
      this._recentStatusByActor.set(sub.actor_id, {
        status: "expired",
        updated_at: now,
        last_error: "实时提醒订阅已过期，请在客户端重新订阅",
      });
      return { ok: false, skipped: true, reason: "expired" };
    }

    const authChk = this._isGrantAndActorAuthorized(sub.actor_id, sub.grant_id, {
      now,
      requireEnabled: true,
      expectedRole: sub.actor_role || "",
      eventName: sub.event_name,
    });
    if (!authChk.ok) {
      if (authChk.reason === "agent_paused") {
        // 暂停仅静音不删有效期内订阅，恢复后自动可用
        return { ok: false, skipped: true, reason: "agent_paused" };
      }
      this._cancelSubTimers(subId);
      this._deleteSubFromDb(subId);
      this._unindexSub(subId, sub.actor_id);
      this._recentStatusByActor.set(sub.actor_id, {
        status: "revoked",
        updated_at: now,
        last_error: "授权或节点权限已变更，实时提醒已停止",
      });
      return { ok: false, skipped: true, reason: authChk.reason };
    }

    // 公网域名切换/消失防护：已绑定公网源的订阅在当前公网源不可用或不匹配时立即停推并降级
    if (this._isHubOriginMismatched(sub)) {
      const curOrigin = this._currentHubOrigin();
      const msg = !curOrigin
        ? "Hub 公网地址已失效或回退为本机地址，已暂停实时提醒，请恢复公网暴露后重新订阅"
        : "Hub 公网域名已变更，请在客户端重新连接并订阅事件";
      this._updateSubHealth(sub.id, sub.instance_id, (prev) => ({
        ...prev,
        status: "degraded",
        last_error_code: "hub_origin_changed",
        last_error: msg,
      }));
      return { ok: false, skipped: true, reason: "hub_origin_changed" };
    }

    const pendingCheck = this._checkPendingForSub(sub, { respectSeen: true });
    if (!pendingCheck.pending) {
      return { ok: true, skipped: true, reason: pendingCheck.reason };
    }

    const secretParsed = parseStandardWebhookSecret(sub._secret);
    if (!secretParsed.ok) {
      return { ok: false, skipped: true, reason: "invalid_stored_secret" };
    }
    const sigKeys = [secretParsed.keyBytes];
    if (sub._prev_secret && Number(sub._prev_secret_until || 0) > now) {
      const prevParsed = parseStandardWebhookSecret(sub._prev_secret);
      if (prevParsed.ok) sigKeys.push(prevParsed.keyBytes);
    }

    const eventId = existingEventId || `evt_${crypto.randomBytes(12).toString("hex")}`;
    const rawBody =
      existingBody ||
      JSON.stringify({
        eventId,
        name: sub.event_name,
        timestamp: new Date(now).toISOString(),
        data: { reason: "pending" },
        cursor: null,
      });
    if (Buffer.byteLength(rawBody, "utf8") > MAX_EVENT_PAYLOAD_BYTES) {
      return { ok: false, error: "payload_too_large" };
    }

    // 重试时保持相同 eventId / webhook-id，但重新计算签名时间戳与签名
    const timestampSec = String(Math.floor(now / 1000));
    const signature = computeStandardWebhookSignatureHeader(sigKeys, eventId, timestampSec, rawBody);

    const instanceId = sub.instance_id;
    this._inFlightDeliveryInstances.add(instanceId);
    this._dirtyDeliveryInstances.delete(instanceId);
    this._beginOp(subId, sub.actor_id, sub.grant_id);
    const startCancelGen = this._getCancelGen(subId);
    const startActorRevokeGen = this._getActorRevokeGen(sub.actor_id);
    const startGrantRevokeGen = this._getGrantRevokeGen(sub.grant_id);

    const ac = new AbortController();
    const untrack = this._trackInFlight(subId, ac);
    const startedAt = this.now();
    const startConsumedSeq = Number(sub.health?.last_consumed_seq || 0);
    const isDeliveryStillValid = () =>
      !this._stopped &&
      !ac.signal.aborted &&
      this._getCancelGen(subId) === startCancelGen &&
      this._getActorRevokeGen(sub.actor_id) === startActorRevokeGen &&
      this._getGrantRevokeGen(sub.grant_id) === startGrantRevokeGen &&
      this._subsById.get(subId)?.instance_id === instanceId;

    try {
      const res = await this._httpSender({
        url: sub._url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "a2a-hub-mcp-events/1.0",
          "webhook-id": eventId,
          "webhook-timestamp": timestampSec,
          "webhook-signature": signature,
          "X-MCP-Subscription-Id": sub.id,
        },
        body: rawBody,
        timeoutMs: this.deliveryTimeoutMs,
        maxBodyBytes: 16 * 1024,
        ignoreBody: true,
        signal: ac.signal,
        ...(this.hosted
          ? {
              hosted: true,
              outboundEnabled: !this._outboundDisabled,
              env: {},
              requestFn: this._requestFn,
              limiter: this._limiter,
            }
          : {
              env: this.envResolver() || process.env,
              ...(this._requestFn ? { requestFn: this._requestFn } : {}),
            }),
        lookupFn: this._lookupFn,
        allowLoopback: this._allowLoopback,
        tlsOptions: this._tlsOptions,
      });

      if (!isDeliveryStillValid()) {
        return { ok: false, skipped: true, reason: "cancelled" };
      }

      const finishNow = this.now();
      const durationMs = Math.max(0, finishNow - startedAt);
      if (res.status >= 200 && res.status < 300) {
        this._updateSubHealth(subId, instanceId, (prev) => {
          // 若本次投递期间发生过新的真实收件箱消费（严格单调序号递增，免疫同毫秒时钟重叠），保留消费记录并确认为健康
          const consumedDuringFlight = Number(prev.last_consumed_seq || 0) > startConsumedSeq;
          if (consumedDuringFlight) {
            return {
              ...prev,
              status: "healthy",
              last_delivery_status: "ok",
              last_delivery_at: finishNow,
              last_success_delivery_at: finishNow,
              awaiting_since: 0,
              unacked_deliveries: 0,
              consecutive_failures: 0,
              last_error_code: "",
              last_error: "",
            };
          }
          const nextUnacked = Number(prev.unacked_deliveries || 0) + 1;
          const nextAwaitingSince = Number(prev.awaiting_since || 0) || finishNow;
          let nextStatus = prev.status === "healthy" ? "healthy" : "awaiting_response";
          let errCode = "";
          let errMsg = "";
          if (nextUnacked >= UNRESPONSIVE_DELIVERY_THRESHOLD) {
            nextStatus = "degraded";
            errCode = "unresponsive";
            errMsg =
              sub.event_name === MCP_EVENT_LEADER_UPDATES_READY
                ? "连续多次发送更新提醒后对方尚未拉取任务更新"
                : "连续多次发送实时提醒后对方尚未检查收件箱";
          }
          return {
            ...prev,
            status: nextStatus,
            last_delivery_status: "ok",
            last_delivery_at: finishNow,
            last_success_delivery_at: finishNow,
            awaiting_since: nextAwaitingSince,
            unacked_deliveries: nextUnacked,
            consecutive_failures: 0,
            last_error_code: errCode,
            last_error: errMsg,
          };
        });
        this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: true, http_status: res.status, attempt, from_recheck: fromRecheck, duration_ms: durationMs });
        return { ok: true, status: res.status, event_id: eventId };
      }

      if (isHardStopDeliveryStatus(res.status)) {
        // 410/413 仅停止本次事件重试，不自动删除整条订阅，且绝不刷新 last_success_delivery_at
        this._updateSubHealth(subId, instanceId, (prev) => {
          const nextFails = Number(prev.consecutive_failures || 0) + 1;
          return {
            ...prev,
            status: nextFails >= FAILURE_DEGRADE_THRESHOLD ? "degraded" : (prev.status || "verified"),
            last_delivery_status: `http_${res.status}`,
            last_delivery_at: finishNow,
            consecutive_failures: nextFails,
            last_error_code: `http_${res.status}`,
            last_error: `回调端拒绝接收本次事件 (HTTP ${res.status})`,
          };
        });
        this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, http_status: res.status, attempt, hard_stop: true, duration_ms: durationMs });
        return { ok: false, status: res.status, retryable: false };
      }

      if (isRetryableHttpStatus(res.status) && attempt < this.retryDelaysMs.length) {
        this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, http_status: res.status, attempt, will_retry: true, duration_ms: durationMs });
        this._scheduleRetry(subId, {
          attempt: attempt + 1,
          existingEventId: eventId,
          existingBody: rawBody,
          fromRecheck,
          expectedInstanceId: instanceId,
        });
        return { ok: false, status: res.status, retrying: true };
      }

      this._recordDeliveryFailure(subId, instanceId, {
        code: `http_${res.status}`,
        message: `实时提醒投递失败 (HTTP ${res.status})`,
        now: finishNow,
      });
      this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, http_status: res.status, attempt, will_retry: false, duration_ms: durationMs });
      return { ok: false, status: res.status };
    } catch (err) {
      // 主动退订/撤权/停止导致的中止立即退出，绝不写健康状态也绝不安排重试
      if (!isDeliveryStillValid()) {
        return { ok: false, skipped: true, reason: "cancelled" };
      }
      const finishNow = this.now();
      const errHttpStatus = Number(err?.httpStatus || 0);
      if (errHttpStatus && isHardStopDeliveryStatus(errHttpStatus)) {
        this._updateSubHealth(subId, instanceId, (prev) => {
          const nextFails = Number(prev.consecutive_failures || 0) + 1;
          return {
            ...prev,
            status: nextFails >= FAILURE_DEGRADE_THRESHOLD ? "degraded" : (prev.status || "verified"),
            last_delivery_status: `http_${errHttpStatus}`,
            last_delivery_at: finishNow,
            consecutive_failures: nextFails,
            last_error_code: `http_${errHttpStatus}`,
            last_error: `回调端拒绝接收本次事件 (HTTP ${errHttpStatus})`,
          };
        });
        this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, http_status: errHttpStatus, attempt, hard_stop: true, duration_ms: Math.max(0, finishNow - startedAt) });
        return { ok: false, status: errHttpStatus, retryable: false };
      }
      const reason = classifyOutboundError(err);
      if (reason === "cancelled") {
        return { ok: false, skipped: true, reason: "cancelled" };
      }
      const retryableErr = reason === "timeout" || reason === "network_error" || reason === "dns_failed";
      if (!this._stopped && retryableErr && attempt < this.retryDelaysMs.length) {
        this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, reason, attempt, will_retry: true, duration_ms: Math.max(0, finishNow - startedAt) });
        this._scheduleRetry(subId, {
          attempt: attempt + 1,
          existingEventId: eventId,
          existingBody: rawBody,
          fromRecheck,
          expectedInstanceId: instanceId,
        });
        return { ok: false, reason, retrying: true };
      }
      const friendlyMsg =
        reason === "invalid_proxy_config"
          ? "代理环境变量配置无效（仅支持 http/https 代理），已拒绝降级直连"
          : reason === "ssrf_fake_ip_blocked"
            ? "回调域名命中本机 fake-IP 代理被安全策略拦截（定时兜底仍可用）"
            : reason === "ssrf_blocked" || reason === "redirect_blocked"
              ? "回调地址触发安全策略拦截"
              : reason === "response_body_too_large"
                ? "回调响应体超过安全大小上限"
                : reason === "timeout"
                  ? "实时提醒投递超时"
                  : "实时提醒投递网络异常";
      this._recordDeliveryFailure(subId, instanceId, { code: reason, message: friendlyMsg, now: finishNow });
      this._maybeLogProbe({ phase: "delivery", event_name: sub.event_name, ok: false, reason, attempt, will_retry: false, duration_ms: Math.max(0, finishNow - startedAt) });
      return { ok: false, reason };
    } finally {
      untrack();
      this._inFlightDeliveryInstances.delete(instanceId);
      const hadPendingTrigger = this._dirtyDeliveryInstances.delete(instanceId);
      this._endOp(subId, sub.actor_id, sub.grant_id);
      if (
        hadPendingTrigger &&
        !this._stopped &&
        !this._retryTimers.has(subId) &&
        this._subsById.get(subId)?.instance_id === instanceId &&
        this._hasPendingForSub(sub, { respectSeen: true })
      ) {
        this._scheduleCoalescedDelivery(subId, { fromRecheck: false });
      }
    }
  }

  _scheduleRetry(subId, { attempt, existingEventId, existingBody, fromRecheck, expectedInstanceId = "" }) {
    if (this._stopped || this._outboundDisabled) return;
    if (expectedInstanceId && this._subsById.get(subId)?.instance_id !== expectedInstanceId) return;
    const delayMs = this.retryDelaysMs[attempt - 1] ?? 5_000;
    const prevTimer = this._retryTimers.get(subId);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this._retryTimers.delete(subId);
      void this._deliverForSubscription(subId, {
        attempt,
        existingEventId,
        existingBody,
        fromRecheck,
        expectedInstanceId,
      }).catch((err) => {
        this.logger?.warn?.(`[mcp-events] 重试投递异常 (${subId}): ${err?.message || err}`);
      });
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    this._retryTimers.set(subId, timer);
  }

  _recordDeliveryFailure(subId, expectedInstanceId, { code, message, now }) {
    const immediateDegrade =
      code === "ssrf_fake_ip_blocked" || code === "ssrf_blocked" || code === "invalid_proxy_config";
    this._updateSubHealth(subId, expectedInstanceId, (prev) => {
      const nextFails = Number(prev.consecutive_failures || 0) + 1;
      return {
        ...prev,
        status: nextFails >= FAILURE_DEGRADE_THRESHOLD || immediateDegrade ? "degraded" : (prev.status || "verified"),
        last_delivery_status: "failed",
        last_delivery_at: now,
        consecutive_failures: nextFails,
        last_error_code: String(code || "delivery_failed"),
        last_error: String(message || "实时提醒投递失败").slice(0, 200),
      };
    });
  }

  _markSubscriptionConsumed(sub, now = this.now()) {
    this._updateSubHealth(sub.id, sub.instance_id, (prev) => {
      const lastSuccessAt = Number(prev.last_success_delivery_at || 0);
      const lastDeliveryOk =
        prev.last_delivery_status === "ok" && Number(prev.consecutive_failures || 0) === 0;
      const withinRealtimeWindow =
        lastDeliveryOk &&
        lastSuccessAt > 0 &&
        now >= lastSuccessAt &&
        now - lastSuccessAt <= this.realtimeAttributionWindowMs;
      const hadUnackedDelivery =
        Number(prev.unacked_deliveries || 0) > 0 || Number(prev.awaiting_since || 0) > 0;
      const hasDeliveryFailure =
        Number(prev.consecutive_failures || 0) > 0 ||
        (Boolean(prev.last_delivery_status) &&
          prev.last_delivery_status !== "idle" &&
          prev.last_delivery_status !== "ok");

      const hardDegraded =
        Number(prev.consecutive_failures || 0) >= FAILURE_DEGRADE_THRESHOLD ||
        ["ssrf_fake_ip_blocked", "ssrf_blocked", "invalid_proxy_config", "hub_origin_changed"].includes(
          String(prev.last_error_code || "")
        );

      let nextStatus;
      if (hardDegraded) {
        nextStatus = "degraded";
      } else if (withinRealtimeWindow) {
        nextStatus = "healthy";
      } else if (hasDeliveryFailure || hadUnackedDelivery) {
        // 存在失败投递或未确认投递且本次消费落在实时窗口之外：绝不保留/恢复 healthy，统一回落 verified 并清除等待态
        nextStatus = "verified";
      } else if (prev.status === "healthy") {
        nextStatus = "healthy";
      } else if (
        prev.status === "awaiting_response" ||
        (prev.status === "degraded" && prev.last_error_code === "unresponsive")
      ) {
        nextStatus = "verified";
      } else {
        nextStatus = prev.status || "verified";
      }

      return {
        ...prev,
        status: nextStatus,
        last_consumed_at: Math.max(Number(prev.last_consumed_at || 0), now),
        last_consumed_seq: Number(prev.last_consumed_seq || 0) + 1,
        awaiting_since: 0,
        unacked_deliveries: 0,
        ...(prev.last_error_code === "unresponsive" ? { last_error_code: "", last_error: "" } : {}),
      };
    });
  }

  // 仅当发生真实收件箱消费（成功的 a2a_poll_inbox / a2a_claim_task / 带 grantId 的 task.working）时调用；
  // 严格按 grantId 与事件名隔离归因，且仅采信最近一次成功 2xx 投递时间，绝不把失败投递、他方 Grant 或 10 分钟兜底轮询误升为实时健康。
  onAgentInboxConsumed(agentId, { grantId = "", now = this.now() } = {}) {
    const aid = String(agentId || "").trim();
    const gid = String(grantId || "").trim();
    if (!aid) return;
    this._cancelRechecksForActor(aid, {
      grantId: gid,
      cancelRetriesIfEmpty: true,
      eventName: MCP_EVENT_INBOX_TASK_READY,
    });
    if (!gid) return;
    const subIds = this._subIdsByActor.get(aid);
    if (!subIds || subIds.size === 0) return;
    for (const subId of [...subIds]) {
      const sub = this._subsById.get(subId);
      if (!sub || sub.event_name !== MCP_EVENT_INBOX_TASK_READY || sub.grant_id !== gid) continue;
      this._markSubscriptionConsumed(sub, now);
    }
  }

  // 仅当发生真实 Leader 增量消费（成功的 a2a_check_updates / GET /agents/:id/updates）时调用；
  // 对 hasCustomSinceSeq 或超大序号执行安全钳位防游标毒化，严格按 grantId 与事件名隔离健康归因。
  onLeaderUpdatesConsumed(
    agentId,
    { grantId = "", seenSeq = 0, watermark = 0, hasCustomSinceSeq = false, now = this.now() } = {}
  ) {
    const aid = String(agentId || "").trim();
    const gid = String(grantId || "").trim();
    if (!aid) return;
    const subIds = this._subIdsByActor.get(aid);
    if (!subIds || subIds.size === 0) return;

    const rawCurSeq = typeof this.store?.currentSeq === "function" ? Number(this.store.currentSeq() || 0) : 0;
    const curSeqCap = Number.isFinite(rawCurSeq) && rawCurSeq > 0 ? rawCurSeq : Number.MAX_SAFE_INTEGER;
    const rawWm = Number(watermark);
    const wm = Number.isFinite(rawWm) ? Math.min(curSeqCap, Math.max(0, Math.trunc(rawWm))) : 0;
    const rawSeen = Number(seenSeq);
    const clampedSeen = Number.isFinite(rawSeen) ? Math.max(0, Math.trunc(rawSeen)) : 0;
    const safeSeenSeq = hasCustomSinceSeq ? wm : Math.max(wm, Math.min(curSeqCap, clampedSeen));
    const pendingMaxSeq = this._getPendingLeaderUpdatesMaxSeq(aid);

    for (const subId of [...subIds]) {
      const sub = this._subsById.get(subId);
      if (!sub || sub.event_name !== MCP_EVENT_LEADER_UPDATES_READY) continue;
      if (!gid) {
        if (pendingMaxSeq === 0) {
          for (const map of [this._coalesceTimers, this._retryTimers]) {
            const t = map.get(subId);
            if (t) {
              clearTimeout(t);
              map.delete(subId);
            }
          }
        }
        continue;
      }
      if (sub.grant_id !== gid) continue;
      const prevSeen = Number(this._lastSeenUpdateSeqByInstance.get(sub.instance_id) || 0);
      const nextSeen = Math.max(prevSeen, safeSeenSeq);
      this._lastSeenUpdateSeqByInstance.set(sub.instance_id, nextSeen);
      if (pendingMaxSeq <= nextSeen) {
        for (const map of [this._coalesceTimers, this._retryTimers]) {
          const t = map.get(subId);
          if (t) {
            clearTimeout(t);
            map.delete(subId);
          }
        }
      } else if (nextSeen > prevSeen) {
        // 分页截断（如单页 LIMIT 200）且本次消费确实推进了序号、库中仍有剩余更新：补排一次合并唤醒，单调有限步不循环。
        this._scheduleCoalescedDelivery(subId, { fromRecheck: false });
      }
      this._markSubscriptionConsumed(sub, now);
    }
  }

  handleEvent(event) {
    if (this._stopped || !event || typeof event !== "object") return;
    try {
      const type = String(event.type || "");
      if (type === "oauth.grant_revoked" && event.grantId) {
        this.revokeByGrant(event.grantId);
        return;
      }
      if (type === "oauth.actor_grants_revoked" && event.actorId) {
        this.revokeByActor(event.actorId);
        return;
      }
      if (type === "agent.deleted" && event.agentId) {
        this.revokeByActor(event.agentId, { recordNotice: false });
        return;
      }
      if (type === "agent.updated" && event.agentId) {
        const subIds = this._subIdsByActor.get(event.agentId);
        const hasActiveActorOps = Number(this._activeOpsByActor.get(event.agentId) || 0) > 0;
        if ((!subIds || subIds.size === 0) && !hasActiveActorOps) return;
        const agent = this.store?.getAgent?.(event.agentId);
        if (!agent) {
          this.revokeByActor(event.agentId, { recordNotice: false });
          return;
        }
        const canInbox = actorCanSubscribeInboxEvent({
          actorKind: agent.kind === "controller" ? "controller" : "agent",
          agentId: agent.id,
          role: agent.role,
          agent,
        });
        if (!canInbox) {
          this.revokeByActor(event.agentId, { reason: "revoked" });
          return;
        }
        // 检查所有在途首次/续订订阅的角色一致性：即便经历 leader -> worker -> leader 往返，也立即作废旧验证；
        // 同时当场移除已作废的在途条目，防止后续无关编辑（如修改备注）重复触发撤销代数误伤新角色发起的订阅。
        const inFlightRoleMap = this._inFlightSubscribeRolesByActor.get(event.agentId);
        if (inFlightRoleMap && inFlightRoleMap.size > 0) {
          let roleOrEnableChanged = !agent.enabled;
          const affectedSubIds = new Set();
          for (const [rSeq, info] of [...inFlightRoleMap.entries()]) {
            if (!agent.enabled || (info.role && String(agent.role || "") !== info.role)) {
              roleOrEnableChanged = true;
              if (info.subId) affectedSubIds.add(info.subId);
              inFlightRoleMap.delete(rSeq);
            }
          }
          if (inFlightRoleMap.size === 0) {
            this._inFlightSubscribeRolesByActor.delete(event.agentId);
          }
          if (roleOrEnableChanged) {
            this._bumpActorRevokeGen(event.agentId);
            for (const sid of affectedSubIds) {
              this._clearChallengeCacheForSub(sid);
            }
          }
        }
        if (!subIds || subIds.size === 0) {
          return;
        }
        // 角色发生变更（含 leader -> worker 降级或升级）时撤销旧角色下建立或不再授权的订阅
        const agentCtx = {
          actorKind: agent.kind === "controller" ? "controller" : "agent",
          agentId: agent.id,
          role: agent.role,
          agent,
        };
        const now = this.now();
        let roleChangedRevoked = false;
        for (const subId of [...subIds]) {
          const sub = this._subsById.get(subId);
          if (!sub) continue;
          const roleMismatch = Boolean(sub.actor_role && String(agent.role || "") !== String(sub.actor_role));
          if (roleMismatch || !actorCanSubscribeEvent(agentCtx, sub.event_name)) {
            this._bumpCancelGen(subId);
            this._cancelSubTimers(subId);
            this._clearChallengeCacheForSub(subId);
            this._deleteSubFromDb(subId);
            this._unindexSub(subId, agent.id);
            roleChangedRevoked = true;
          }
        }
        if (roleChangedRevoked) {
          this._recentStatusByActor.set(agent.id, {
            status: "revoked",
            updated_at: now,
            last_error: "Agent 角色已变更，实时提醒订阅已自动撤销，请重新订阅",
          });
        }
        const remainingIds = this._subIdsByActor.get(event.agentId);
        if (agent.enabled && remainingIds?.size) {
          for (const subId of [...remainingIds]) {
            const sub = this._subsById.get(subId);
            if (sub && this._hasPendingForSub(sub, { respectSeen: true })) {
              this._scheduleCoalescedDelivery(subId, { fromRecheck: false });
            }
          }
        }
        return;
      }

      if (!event.taskId || (!event.agentId && !event.fromNode)) return;

      if (type === "task.working") {
        if (event.agentId) {
          if (event.grantId) {
            this.onAgentInboxConsumed(event.agentId, { grantId: event.grantId });
          } else {
            // 非 OAuth 路径认领时不跨 Grant 升级健康度，仅在收件箱已空时清理无意义的复查/重试定时器
            this._cancelRechecksForActor(event.agentId, {
              cancelRetriesIfEmpty: true,
              eventName: MCP_EVENT_INBOX_TASK_READY,
            });
          }
        }
        return;
      }

      if (type === "task.canceled") {
        // 排队任务被取消后若收件箱已空，立即撤掉无意义的 inbox 合并/复查/重试门铃定时器。
        if (event.agentId) {
          this._cancelRechecksForActor(event.agentId, {
            cancelRetriesIfEmpty: true,
            eventName: MCP_EVENT_INBOX_TASK_READY,
          });
        }
        if (
          !event.coordinatorSubtask &&
          event.fromNode &&
          event.fromNode !== "owner" &&
          event.canceledBy !== event.fromNode
        ) {
          this._scheduleForActorEvent(event.fromNode, MCP_EVENT_LEADER_UPDATES_READY);
        }
        return;
      }

      if (
        (type === "task.created" || type === "task.resumed" || type === "task.requeued") &&
        event.state === "submitted"
      ) {
        if (event.agentId) {
          this._scheduleForActorEvent(event.agentId, MCP_EVENT_INBOX_TASK_READY);
        }
        return;
      }

      if (
        ["task.completed", "task.failed", "task.input_required", "task.auth_required", "task.rejected"].includes(type)
      ) {
        if (event.agentId) {
          this._schedulePostReceiptRecheck(event.agentId);
        }
        const isCoordSubtaskBlocked =
          Boolean(event.coordinatorSubtask) &&
          (type === "task.input_required" || type === "task.auth_required");
        const isSelfEcho =
          event.source === "edge_cron" ||
          (event.fromNode === event.agentId && type !== "task.rejected");
        if (
          (!event.coordinatorSubtask || isCoordSubtaskBlocked) &&
          !isSelfEcho &&
          event.fromNode &&
          event.fromNode !== "owner"
        ) {
          this._scheduleForActorEvent(event.fromNode, MCP_EVENT_LEADER_UPDATES_READY);
        }
      }
    } catch (err) {
      this.logger?.warn?.(`[mcp-events] handleEvent 异常: ${err?.message || err}`);
    }
  }

  _evaluateSubEffectiveStatus(sub, now = this.now()) {
    if (!sub) return { status: "none", reachable: false, error: "" };
    if (Number(sub.expires_at || 0) <= now) {
      return { status: "expired", reachable: false, error: "实时提醒已过期，请在客户端重新订阅" };
    }
    const authChk = this._isGrantAndActorAuthorized(sub.actor_id, sub.grant_id, {
      now,
      requireEnabled: true,
      expectedRole: sub.actor_role || "",
      eventName: sub.event_name,
    });
    if (!authChk.ok) {
      if (authChk.reason === "agent_paused") {
        return { status: "paused", reachable: false, error: "节点已暂停" };
      }
      return { status: "revoked", reachable: false, error: "OAuth 授权或角色权限已失效" };
    }
    if (this._outboundDisabled) {
      return { status: "paused", reachable: false, error: "托管模式已关闭出站事件回调" };
    }
    if (this._isHubOriginMismatched(sub)) {
      const curOrigin = this._currentHubOrigin();
      return {
        status: "degraded",
        reachable: false,
        error: !curOrigin
          ? "Hub 公网地址已失效或回退为本机地址，已暂停实时提醒，请恢复公网暴露后重新订阅"
          : "Hub 公网域名已变更，请重新连接并订阅",
      };
    }
    const h = sub.health || {};
    let status = String(h.status || "verified");
    let error = String(h.last_error || "");

    if (
      Number(h.awaiting_since || 0) > 0 &&
      now - Number(h.awaiting_since) > this.awaitingResponseGraceMs &&
      Number(h.unacked_deliveries || 0) > 0
    ) {
      status = "degraded";
      error =
        error ||
        (sub.event_name === MCP_EVENT_LEADER_UPDATES_READY
          ? "发送更新提醒后长时间未观察到拉取任务更新"
          : "发送实时提醒后长时间未观察到收件箱检查");
    }
    if (Number(h.consecutive_failures || 0) >= FAILURE_DEGRADE_THRESHOLD) {
      status = "degraded";
      error = error || "连续多次实时提醒投递失败";
    }

    let reachable = false;
    if (status === "healthy") {
      reachable = true;
    } else if (status === "awaiting_response") {
      reachable = Number(h.awaiting_since || 0) > 0 && now - Number(h.awaiting_since) <= this.awaitingResponseGraceMs;
    } else if (status === "verified") {
      reachable = now - Number(sub.verified_at || sub.created_at || 0) <= VERIFIED_TRIAL_REACHABLE_MS;
    }
    return { status, reachable, error };
  }

  // 供 LongPollBroker.isAgentReachable 调用（同步零网络、强授权复验）。
  // 仅 inbox.task_ready 可达时代表可即时唤醒接单；仅订阅 leader.updates_ready 不计入接单可达性。
  isAgentEventReachable(agentOrId, now = this.now()) {
    if (this._outboundDisabled) return false;
    const aid = typeof agentOrId === "string" ? agentOrId : agentOrId?.id;
    if (!aid) return false;
    const subIds = this._subIdsByActor.get(aid);
    if (!subIds || subIds.size === 0) return false;
    for (const subId of subIds) {
      const sub = this._subsById.get(subId);
      if (!sub || sub.event_name !== MCP_EVENT_INBOX_TASK_READY) continue;
      const ev = this._evaluateSubEffectiveStatus(sub, now);
      if (ev.reachable) return true;
    }
    return false;
  }

  // 仅供机主（owner）读取的脱敏实时提醒状态摘要；绝不返回回调 URL、Grant ID、Client ID 或签名密钥。
  getAgentEventsHealth(agentOrId, now = this.now()) {
    const aid = typeof agentOrId === "string" ? agentOrId : agentOrId?.id;
    if (!aid) {
      return { enabled: false, active_count: 0, status: "none", reachable: false };
    }
    const subIds = this._subIdsByActor.get(aid);
    if (!subIds || subIds.size === 0) {
      const recent = this._recentStatusByActor.get(aid);
      if (recent) {
        return {
          enabled: false,
          active_count: 0,
          status: recent.status,
          reachable: false,
          last_error: recent.last_error || "",
          updated_at: recent.updated_at || 0,
        };
      }
      return { enabled: false, active_count: 0, status: "none", reachable: false };
    }

    const STATUS_PRIORITY = { healthy: 5, awaiting_response: 4, verified: 3, degraded: 2, paused: 1, expired: 0, revoked: 0 };
    const eventRank = new Map(SUPPORTED_MCP_EVENTS.map((name, idx) => [name, idx]));
    let best = null;
    let activeCount = 0;
    let earliestExpiry = 0;
    let latestDeliveryAt = 0;
    let latestConsumedAt = 0;
    let latestDeliveryStatus = "idle";
    const groupAcc = new Map();

    for (const subId of subIds) {
      const sub = this._subsById.get(subId);
      if (!sub) continue;
      const evName = String(sub.event_name || MCP_EVENT_INBOX_TASK_READY);
      const ev = this._evaluateSubEffectiveStatus(sub, now);
      let grp = groupAcc.get(evName);
      if (!grp) {
        grp = {
          best: null,
          activeCount: 0,
          earliestExpiry: 0,
          latestDeliveryAt: 0,
          latestConsumedAt: 0,
          latestDeliveryStatus: "idle",
          anyReachable: false,
        };
        groupAcc.set(evName, grp);
      }

      if (ev.status !== "expired" && ev.status !== "revoked") {
        activeCount += 1;
        grp.activeCount += 1;
        if (!earliestExpiry || Number(sub.expires_at) < earliestExpiry) {
          earliestExpiry = Number(sub.expires_at);
        }
        if (!grp.earliestExpiry || Number(sub.expires_at) < grp.earliestExpiry) {
          grp.earliestExpiry = Number(sub.expires_at);
        }
      }
      if (ev.reachable) grp.anyReachable = true;
      const h = sub.health || {};
      if (Number(h.last_delivery_at || 0) > latestDeliveryAt) {
        latestDeliveryAt = Number(h.last_delivery_at);
        latestDeliveryStatus = String(h.last_delivery_status || "idle");
      }
      if (Number(h.last_delivery_at || 0) > grp.latestDeliveryAt) {
        grp.latestDeliveryAt = Number(h.last_delivery_at);
        grp.latestDeliveryStatus = String(h.last_delivery_status || "idle");
      }
      if (Number(h.last_consumed_at || 0) > latestConsumedAt) {
        latestConsumedAt = Number(h.last_consumed_at);
      }
      if (Number(h.last_consumed_at || 0) > grp.latestConsumedAt) {
        grp.latestConsumedAt = Number(h.last_consumed_at);
      }
      if (!best || (STATUS_PRIORITY[ev.status] ?? -1) > (STATUS_PRIORITY[best.status] ?? -1)) {
        best = ev;
      }
      if (!grp.best || (STATUS_PRIORITY[ev.status] ?? -1) > (STATUS_PRIORITY[grp.best.status] ?? -1)) {
        grp.best = ev;
      }
    }

    const allEventNames = [...groupAcc.keys()].sort((a, b) => {
      const ra = eventRank.has(a) ? eventRank.get(a) : Number.MAX_SAFE_INTEGER;
      const rb = eventRank.has(b) ? eventRank.get(b) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
    const events = allEventNames.filter((evName) => (groupAcc.get(evName)?.activeCount || 0) > 0);
    const by_event = {};
    let degradedEventError = null;
    for (const evName of allEventNames) {
      const grp = groupAcc.get(evName);
      const evStatus = grp.best?.status || "none";
      const evError =
        evStatus === "degraded" || evStatus === "expired" || evStatus === "revoked"
          ? (grp.best?.error || "")
          : "";
      by_event[evName] = {
        enabled: grp.activeCount > 0,
        active_count: grp.activeCount,
        status: evStatus,
        reachable: grp.anyReachable,
        expires_at: grp.earliestExpiry || 0,
        last_delivery_status: grp.latestDeliveryStatus,
        last_delivery_at: grp.latestDeliveryAt || 0,
        last_consumed_at: grp.latestConsumedAt || 0,
        last_error: evError,
      };
      if (evStatus === "degraded" && degradedEventError === null) {
        degradedEventError = evError;
      }
    }

    // 跨不同事件聚合时，任一已订阅事件处于 degraded 均在顶层体现异常，不被另一条正常事件掩盖。
    const topStatus = degradedEventError !== null ? "degraded" : (best?.status || "none");
    const topError =
      degradedEventError !== null
        ? degradedEventError
        : (topStatus === "degraded" || topStatus === "expired" || topStatus === "revoked" ? (best?.error || "") : "");
    const inboxReachable = Boolean(by_event[MCP_EVENT_INBOX_TASK_READY]?.reachable);

    return {
      enabled: activeCount > 0,
      active_count: activeCount,
      status: topStatus,
      reachable: inboxReachable,
      events,
      by_event,
      expires_at: earliestExpiry || 0,
      last_delivery_status: latestDeliveryStatus,
      last_delivery_at: latestDeliveryAt || 0,
      last_consumed_at: latestConsumedAt || 0,
      last_error: topError,
    };
  }

  // 供 HubHealthMonitor / staleTimer 定期调用：清理过期与失效订阅，检查公网源变化。
  tick(now = this.now()) {
    if (this._stopped) return { pruned: 0 };
    let pruned = 0;
    for (const sub of [...this._subsById.values()]) {
      if (Number(sub.expires_at || 0) <= now) {
        this._cancelSubTimers(sub.id);
        this._deleteSubFromDb(sub.id);
        this._unindexSub(sub.id, sub.actor_id);
        this._recentStatusByActor.set(sub.actor_id, {
          status: "expired",
          updated_at: now,
          last_error: "实时提醒订阅已过期，请在客户端重新订阅",
        });
        pruned += 1;
        continue;
      }
      const authChk = this._isGrantAndActorAuthorized(sub.actor_id, sub.grant_id, {
        now,
        requireEnabled: false,
        expectedRole: sub.actor_role || "",
        eventName: sub.event_name,
      });
      if (!authChk.ok) {
        this._bumpCancelGen(sub.id);
        this._cancelSubTimers(sub.id);
        this._clearChallengeCacheForSub(sub.id);
        this._deleteSubFromDb(sub.id);
        this._unindexSub(sub.id, sub.actor_id);
        this._recentStatusByActor.set(sub.actor_id, {
          status: "revoked",
          updated_at: now,
          last_error: "授权或节点已失效，实时提醒已停止",
        });
        pruned += 1;
      }
    }
    return { pruned };
  }

  stop() {
    this._stopped = true;
    for (const subId of [...this._subsById.keys()]) {
      this._cancelSubTimers(subId);
    }
    for (const map of [this._coalesceTimers, this._recheckTimers, this._retryTimers]) {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    }
    for (const ctrlSet of this._inFlightControllers.values()) {
      for (const ac of ctrlSet) {
        try { ac.abort(); } catch {}
      }
    }
    this._inFlightControllers.clear();
  }
}
