// 租户域 SSO 续办、一次性票据、租户独立 __Host- 会话与单会话 SSE 追踪（PR 06）。
// 安全红线：
// 1. 租户域先签浏览器随机 nonce（__Host-ah_sso_nonce），主站核对归属后签 >= 144 位随机、60 秒单次票据。
// 2. 票据绑定：portal_origin、tenant_origin、tenant_id、owner_user_id、nonce_hash、session_epoch、continuation_id。
// 3. 核销走固定 POST /_cloud/sso/consume，单次条件 UPDATE 防并发重放，成功后旋转会话并 303 到干净 URL。
// 4. 仅允许跳转到本户首页 / 或服务端保存的已验证 /oauth/authorize?... 请求，拒绝任意 next。
// 5. 撤权与冻结通过数据库 revoked_at 与 tenants.session_epoch 持久化，绝不因内存 LRU 失效重新放行。

import { recordAuditLog, withImmediateTransaction } from "./db.mjs";
import {
  TENANT_CSRF_COOKIE,
  TENANT_SESSION_COOKIE,
  TENANT_SSO_NONCE_COOKIE,
  buildCookieHeader,
  parseCookies,
  randomTokenBase64Url,
  sha256Hex,
  timingSafeEqualStr,
} from "./security.mjs";

export const SSO_TICKET_BYTES = 24; // 192 bits >= 144 bits
export const SSO_TICKET_TTL_MS = 60_000;
export const SSO_NONCE_TTL_SEC = 300;
export const CONTINUATION_TTL_MS = 10 * 60 * 1000;
export const TENANT_SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const TENANT_SESSION_TTL_SEC = Math.floor(TENANT_SESSION_TTL_MS / 1000);

const ALLOWED_OAUTH_QUERY_KEYS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "resource",
  "state",
  "lang",
];

// 严格白名单验证并重建允许的续办目标路径，绝不允许任意开放重定向。
export function validateContinuationTarget(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s || s === "/") {
    return { ok: true, kind: "home", targetPath: "/" };
  }
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || /[\r\n\x00]/.test(s)) {
    return { ok: false, code: "invalid_continuation_target" };
  }
  let parsed;
  try {
    parsed = new URL(s, "https://tenant.invalid");
  } catch {
    return { ok: false, code: "invalid_continuation_target" };
  }
  if (parsed.origin !== "https://tenant.invalid") {
    return { ok: false, code: "invalid_continuation_target" };
  }
  if (parsed.pathname === "/" && !parsed.search) {
    return { ok: true, kind: "home", targetPath: "/" };
  }
  if (parsed.pathname === "/_cloud/pair") {
    const rawCode = String(parsed.searchParams.get("code") || "").trim().toUpperCase();
    if (!rawCode) {
      return { ok: true, kind: "pair", targetPath: "/_cloud/pair" };
    }
    if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(rawCode)) {
      return { ok: true, kind: "pair", targetPath: `/_cloud/pair?code=${encodeURIComponent(rawCode)}` };
    }
    return { ok: false, code: "invalid_continuation_target" };
  }
  if (parsed.pathname !== "/oauth/authorize") {
    return { ok: false, code: "invalid_continuation_target" };
  }
  // OAuth 续办必须带基本参数，且只保留白名单键。
  const clientId = String(parsed.searchParams.get("client_id") || "").trim();
  const redirectUri = String(parsed.searchParams.get("redirect_uri") || "").trim();
  const responseType = String(parsed.searchParams.get("response_type") || "").trim();
  if (!clientId || !redirectUri || responseType !== "code") {
    return { ok: false, code: "invalid_oauth_continuation" };
  }
  const cleanQs = new URLSearchParams();
  for (const key of ALLOWED_OAUTH_QUERY_KEYS) {
    const val = parsed.searchParams.get(key);
    if (val !== null && val !== "") {
      cleanQs.set(key, val);
    }
  }
  return {
    ok: true,
    kind: "oauth_authorize",
    targetPath: `/oauth/authorize?${cleanQs.toString()}`,
  };
}

export class SessionSseTracker {
  constructor() {
    this._bySession = new Map();
    this._byTenant = new Map();
  }

  track({ tenantId, sessionId, res }) {
    if (!tenantId || !res) return () => {};
    let tSet = this._byTenant.get(tenantId);
    if (!tSet) {
      tSet = new Set();
      this._byTenant.set(tenantId, tSet);
    }
    tSet.add(res);

    let sSet = null;
    if (sessionId) {
      sSet = this._bySession.get(sessionId);
      if (!sSet) {
        sSet = new Set();
        this._bySession.set(sessionId, sSet);
      }
      sSet.add(res);
    }

    let cleaned = false;
    const untrack = () => {
      if (cleaned) return;
      cleaned = true;
      tSet.delete(res);
      if (tSet.size === 0) this._byTenant.delete(tenantId);
      if (sSet) {
        sSet.delete(res);
        if (sSet.size === 0) this._bySession.delete(sessionId);
      }
    };
    res.once?.("close", untrack);
    res.once?.("finish", untrack);
    return untrack;
  }

  disconnectSession(sessionId) {
    const sSet = this._bySession.get(sessionId);
    if (!sSet) return 0;
    const targets = [...sSet];
    for (const res of targets) {
      try {
        if (!res.writableEnded) res.end();
      } catch {}
      try {
        if (!res.destroyed) res.destroy();
      } catch {}
    }
    return targets.length;
  }

  disconnectTenant(tenantId) {
    const tSet = this._byTenant.get(tenantId);
    if (!tSet) return 0;
    const targets = [...tSet];
    for (const res of targets) {
      try {
        if (!res.writableEnded) res.end();
      } catch {}
      try {
        if (!res.destroyed) res.destroy();
      } catch {}
    }
    return targets.length;
  }

  disconnectAll() {
    let total = 0;
    for (const tid of [...this._byTenant.keys()]) {
      total += this.disconnectTenant(tid);
    }
    return total;
  }

  countForSession(sessionId) {
    return this._bySession.get(sessionId)?.size || 0;
  }

  countForTenant(tenantId) {
    return this._byTenant.get(tenantId)?.size || 0;
  }
}

export class CloudSsoService {
  constructor({
    db,
    tenantRegistry,
    portalOrigin,
    sseTracker = null,
    ticketTtlMs = SSO_TICKET_TTL_MS,
    continuationTtlMs = CONTINUATION_TTL_MS,
    tenantSessionTtlMs = TENANT_SESSION_TTL_MS,
    now = () => Date.now(),
  } = {}) {
    if (!db) throw new Error("CloudSsoService requires db");
    if (!tenantRegistry) throw new Error("CloudSsoService requires tenantRegistry");
    if (!portalOrigin) throw new Error("CloudSsoService requires portalOrigin");
    this.db = db;
    this.tenantRegistry = tenantRegistry;
    this.portalOrigin = String(portalOrigin).replace(/\/+$/, "");
    this.sseTracker = sseTracker || new SessionSseTracker();
    this.ticketTtlMs = Math.max(5_000, Math.trunc(Number(ticketTtlMs)));
    this.continuationTtlMs = Math.max(30_000, Math.trunc(Number(continuationTtlMs)));
    this.tenantSessionTtlMs = Math.max(60_000, Math.trunc(Number(tenantSessionTtlMs)));
    this.now = typeof now === "function" ? now : () => Date.now();
  }

  createContinuation({ tenantId, rawTargetPath }) {
    const validated = validateContinuationTarget(rawTargetPath);
    if (!validated.ok) return validated;
    const id = `cnt_${randomTokenBase64Url(18)}`;
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO cloud_continuations (id, tenant_id, nonce_hash, kind, target_path, created_at, expires_at, consumed_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, NULL)`
      )
      .run(id, tenantId, validated.kind, validated.targetPath, ts, ts + this.continuationTtlMs);
    return { ok: true, id, kind: validated.kind, targetPath: validated.targetPath };
  }

  startTenantLogin({ tenant, continuationId = "" }) {
    const nonce = randomTokenBase64Url(24);
    const nonceHash = sha256Hex(nonce);
    const ts = this.now();
    let validContinuationId = "";

    if (continuationId) {
      const cid = String(continuationId).trim();
      const updated = this.db
        .prepare(
          `UPDATE cloud_continuations
           SET nonce_hash = ?
           WHERE id = ? AND tenant_id = ? AND nonce_hash IS NULL AND consumed_at IS NULL AND expires_at > ?`
        )
        .run(nonceHash, cid, tenant.id, ts);
      if (!updated.changes) {
        return {
          ok: false,
          status: 400,
          code: "invalid_continuation",
          message: "续办请求无效或已过期，请重新发起",
          message_en: "Continuation request is invalid or expired; please restart",
        };
      }
      validContinuationId = cid;
    }

    const nonceCookie = buildCookieHeader(TENANT_SSO_NONCE_COOKIE, nonce, {
      httpOnly: true,
      sameSite: "Lax",
      maxAge: SSO_NONCE_TTL_SEC,
    });
    const qs = new URLSearchParams({
      sso_tenant: tenant.slug,
      sso_nonce: nonce,
    });
    if (validContinuationId) qs.set("continuation_id", validContinuationId);

    return {
      ok: true,
      nonce,
      nonceCookie,
      continuationId: validContinuationId,
      portalRedirectUrl: `${this.portalOrigin}/?${qs.toString()}`,
    };
  }

  issueTicket({ userId, tenantSlug = "", nonce, continuationId = "" }) {
    const uid = String(userId || "").trim();
    const rawNonce = String(nonce || "").trim();
    if (!uid) {
      return { ok: false, status: 401, code: "unauthorized", message: "未登录", message_en: "Unauthorized" };
    }
    if (rawNonce.length < 16 || rawNonce.length > 256) {
      return {
        ok: false,
        status: 400,
        code: "invalid_sso_nonce",
        message: "缺少有效的浏览器续办 nonce",
        message_en: "Missing or invalid browser SSO nonce",
      };
    }

    const tenant = tenantSlug
      ? this.tenantRegistry.getTenantBySlug(tenantSlug)
      : this.tenantRegistry.getTenantByOwner(uid);

    if (!tenant || tenant.owner_user_id !== uid) {
      recordAuditLog(this.db, {
        tenantId: tenant?.id || null,
        actorUserId: uid,
        action: "sso.issue_rejected",
        outcome: "ownership_mismatch",
        detail: {},
        now: this.now(),
      });
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: "无权登录该租户中台",
        message_en: "You do not own this tenant hub",
      };
    }

    if (tenant.state !== "active") {
      const code = tenant.state === "suspended" ? "tenant_suspended" : "tenant_not_active";
      return {
        ok: false,
        status: 403,
        code,
        message: tenant.state === "suspended" ? "该中台已被冻结" : "该中台当前不可用",
        message_en: tenant.state === "suspended" ? "This tenant hub is suspended" : "This tenant hub is not active",
      };
    }

    const nonceHash = sha256Hex(rawNonce);
    const ts = this.now();
    let boundContinuationId = null;

    if (continuationId) {
      const cid = String(continuationId).trim();
      const row = this.db
        .prepare("SELECT * FROM cloud_continuations WHERE id = ? AND tenant_id = ?")
        .get(cid, tenant.id);
      if (!row || row.consumed_at !== null || Number(row.expires_at) <= ts) {
        return {
          ok: false,
          status: 400,
          code: "invalid_continuation",
          message: "续办请求已过期或无效",
          message_en: "Continuation request is invalid or expired",
        };
      }
      if (!row.nonce_hash || !timingSafeEqualStr(row.nonce_hash, nonceHash)) {
        return {
          ok: false,
          status: 403,
          code: "sso_nonce_mismatch",
          message: "浏览器续办标识不匹配",
          message_en: "Browser continuation nonce mismatch",
        };
      }
      boundContinuationId = cid;
    }

    const ticket = randomTokenBase64Url(SSO_TICKET_BYTES);
    const tokenHash = sha256Hex(ticket);
    const tenantOrigin = this.tenantRegistry.tenantOriginFor(tenant);

    this.db
      .prepare(
        `INSERT INTO cloud_sso_tickets (
           token_hash, tenant_id, owner_user_id, portal_origin, tenant_origin,
           nonce_hash, session_epoch, continuation_id, created_at, expires_at, consumed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        tokenHash,
        tenant.id,
        uid,
        this.portalOrigin,
        tenantOrigin,
        nonceHash,
        tenant.session_epoch,
        boundContinuationId,
        ts,
        ts + this.ticketTtlMs
      );

    recordAuditLog(this.db, {
      tenantId: tenant.id,
      actorUserId: uid,
      action: "sso.ticket_issued",
      outcome: "ok",
      detail: { hasContinuation: Boolean(boundContinuationId) },
      now: ts,
    });

    return {
      ok: true,
      status: 200,
      ticket,
      tenant_slug: tenant.slug,
      tenant_origin: tenantOrigin,
      consume_url: `${tenantOrigin}/_cloud/sso/consume`,
      expires_in_sec: Math.floor(this.ticketTtlMs / 1000),
    };
  }

  consumeTicket({ tenant, ticket, nonceCookie, oldSessionCookie = "" }) {
    const rawTicket = String(ticket || "").trim();
    const rawNonce = String(nonceCookie || "").trim();
    if (!rawTicket) {
      return {
        ok: false,
        status: 400,
        code: "missing_sso_ticket",
        message: "缺少单次登录票据",
        message_en: "Missing one-time SSO ticket",
      };
    }
    if (!rawNonce) {
      return {
        ok: false,
        status: 403,
        code: "missing_sso_nonce",
        message: "缺少浏览器登录校验 Cookie，请重新从本户入口发起登录",
        message_en: "Missing browser SSO nonce cookie; please restart login from your hub",
      };
    }

    const tokenHash = sha256Hex(rawTicket);
    const nonceHash = sha256Hex(rawNonce);
    const expectedTenantOrigin = this.tenantRegistry.tenantOriginFor(tenant);
    const ts = this.now();

    let rotatedOldSessionId = null;
    const txResult = withImmediateTransaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM cloud_sso_tickets WHERE token_hash = ?").get(tokenHash);
      if (!row) {
        return {
          ok: false,
          status: 403,
          code: "invalid_sso_ticket",
          message: "登录票据无效",
          message_en: "Invalid SSO ticket",
        };
      }
      if (row.consumed_at !== null) {
        return {
          ok: false,
          status: 403,
          code: "sso_ticket_reused",
          message: "登录票据已被使用，请重新登录",
          message_en: "SSO ticket has already been used; please sign in again",
        };
      }
      if (Number(row.expires_at) <= ts) {
        return {
          ok: false,
          status: 403,
          code: "sso_ticket_expired",
          message: "登录票据已过期，请重新登录",
          message_en: "SSO ticket has expired; please sign in again",
        };
      }
      if (
        row.tenant_id !== tenant.id ||
        row.tenant_origin !== expectedTenantOrigin ||
        row.portal_origin !== this.portalOrigin
      ) {
        return {
          ok: false,
          status: 403,
          code: "sso_tenant_mismatch",
          message: "票据与当前租户域名不匹配",
          message_en: "SSO ticket does not match this tenant hub",
        };
      }
      if (!timingSafeEqualStr(row.nonce_hash, nonceHash)) {
        return {
          ok: false,
          status: 403,
          code: "sso_nonce_mismatch",
          message: "浏览器会话绑定校验失败，请重新发起登录",
          message_en: "Browser nonce binding mismatch; please restart sign-in",
        };
      }

      const liveTenant = this.tenantRegistry.getTenantById(tenant.id);
      if (
        !liveTenant ||
        liveTenant.state !== "active" ||
        liveTenant.owner_user_id !== row.owner_user_id ||
        Number(liveTenant.session_epoch) !== Number(row.session_epoch)
      ) {
        return {
          ok: false,
          status: 403,
          code: "sso_session_invalidated",
          message: "租户状态或会话版本已变更，请重新登录",
          message_en: "Tenant status or session epoch changed; please sign in again",
        };
      }

      // 单次条件更新：并发重放只允许首个事务命中 changes === 1。
      const consumed = this.db
        .prepare("UPDATE cloud_sso_tickets SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?")
        .run(ts, tokenHash, ts);
      if (consumed.changes !== 1) {
        return {
          ok: false,
          status: 403,
          code: "sso_ticket_reused",
          message: "登录票据已被使用",
          message_en: "SSO ticket has already been consumed",
        };
      }

      let redirectPath = "/";
      if (row.continuation_id) {
        const contRow = this.db
          .prepare("SELECT * FROM cloud_continuations WHERE id = ? AND tenant_id = ?")
          .get(row.continuation_id, tenant.id);
        if (!contRow || contRow.consumed_at !== null || Number(contRow.expires_at) <= ts) {
          return {
            ok: false,
            status: 403,
            code: "continuation_expired",
            message: "授权续办请求已过期，请返回客户端重新发起",
            message_en: "Authorization continuation expired; please restart from your client",
          };
        }
        if (!contRow.nonce_hash || !timingSafeEqualStr(contRow.nonce_hash, nonceHash)) {
          return {
            ok: false,
            status: 403,
            code: "sso_nonce_mismatch",
            message: "授权续办绑定不匹配",
            message_en: "Continuation nonce mismatch",
          };
        }
        const recheck = validateContinuationTarget(contRow.target_path);
        if (!recheck.ok) {
          return {
            ok: false,
            status: 403,
            code: "invalid_continuation_target",
            message: "非法的续办目标地址",
            message_en: "Invalid continuation target path",
          };
        }
        const contUpdate = this.db
          .prepare("UPDATE cloud_continuations SET consumed_at = ? WHERE id = ? AND tenant_id = ? AND consumed_at IS NULL AND expires_at > ?")
          .run(ts, contRow.id, tenant.id, ts);
        if (contUpdate.changes !== 1) {
          return {
            ok: false,
            status: 403,
            code: "continuation_reused",
            message: "授权续办已被消费",
            message_en: "Continuation already consumed",
          };
        }
        redirectPath = recheck.targetPath;
      }

      // 旋转会话：若浏览器带有旧租户会话，立即作废旧会话并签发全新令牌与 CSRF。
      if (oldSessionCookie) {
        const oldHash = sha256Hex(oldSessionCookie);
        const oldRow = this.db
          .prepare("SELECT session_id FROM tenant_sessions WHERE token_hash = ? AND tenant_id = ?")
          .get(oldHash, tenant.id);
        if (oldRow?.session_id) {
          rotatedOldSessionId = oldRow.session_id;
        }
        this.db
          .prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ? AND tenant_id = ?")
          .run(ts, oldHash, tenant.id);
      }

      const sessionToken = randomTokenBase64Url(32);
      const sessionId = `ts_${randomTokenBase64Url(16)}`;
      const csrfToken = randomTokenBase64Url(24);
      const sessionHash = sha256Hex(sessionToken);

      this.db
        .prepare(
          `INSERT INTO tenant_sessions (
             token_hash, session_id, tenant_id, owner_user_id, session_epoch,
             csrf_token, created_at, expires_at, revoked_at, last_seen_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        )
        .run(
          sessionHash,
          sessionId,
          tenant.id,
          row.owner_user_id,
          liveTenant.session_epoch,
          csrfToken,
          ts,
          ts + this.tenantSessionTtlMs,
          ts
        );

      recordAuditLog(this.db, {
        tenantId: tenant.id,
        actorUserId: row.owner_user_id,
        action: "sso.consumed",
        outcome: "ok",
        detail: { sessionId, redirectKind: redirectPath === "/" ? "home" : "oauth_authorize" },
        now: ts,
      });

      const setCookies = [
        buildCookieHeader(TENANT_SSO_NONCE_COOKIE, "", { httpOnly: true, clear: true }),
        buildCookieHeader(TENANT_SESSION_COOKIE, sessionToken, {
          httpOnly: true,
          sameSite: "Lax",
          maxAge: Math.floor(this.tenantSessionTtlMs / 1000),
        }),
        buildCookieHeader(TENANT_CSRF_COOKIE, csrfToken, {
          httpOnly: false,
          sameSite: "Lax",
          maxAge: Math.floor(this.tenantSessionTtlMs / 1000),
        }),
      ];

      return {
        ok: true,
        status: 303,
        sessionId,
        csrfToken,
        redirectPath,
        setCookies,
      };
    });

    if (txResult.ok && rotatedOldSessionId) {
      this.sseTracker.disconnectSession(rotatedOldSessionId);
    }
    return txResult;
  }

  resolveTenantSessionRecord(req, tenant) {
    if (!tenant?.id) return null;
    const cookies = parseCookies(req);
    const rawToken = cookies[TENANT_SESSION_COOKIE];
    if (!rawToken) return null;
    const tokenHash = sha256Hex(rawToken);
    const row = this.db.prepare("SELECT * FROM tenant_sessions WHERE token_hash = ?").get(tokenHash);
    if (!row) return null;
    const ts = this.now();
    if (row.revoked_at !== null || Number(row.expires_at) <= ts) return null;
    if (row.tenant_id !== tenant.id) return null;

    const liveTenant = this.tenantRegistry.getTenantById(tenant.id);
    if (
      !liveTenant ||
      liveTenant.state !== "active" ||
      liveTenant.owner_user_id !== row.owner_user_id ||
      Number(liveTenant.session_epoch) !== Number(row.session_epoch)
    ) {
      return null;
    }

    return {
      sessionId: row.session_id,
      tenantId: row.tenant_id,
      ownerUserId: row.owner_user_id,
      sessionEpoch: Number(row.session_epoch),
      csrfToken: row.csrf_token,
      expiresAt: Number(row.expires_at),
    };
  }

  async resolveOwnerForTenant(req, tenant) {
    const rec = this.resolveTenantSessionRecord(req, tenant);
    if (!rec) return null;
    return {
      id: "owner",
      kind: "owner",
      authenticated: true,
      viaCookie: true,
      csrfToken: rec.csrfToken,
    };
  }

  revokeSingleTenantSession(req, tenant) {
    const cookies = parseCookies(req);
    const rawToken = cookies[TENANT_SESSION_COOKIE];
    let revokedSessionId = null;
    let disconnectedSse = 0;

    if (rawToken && tenant?.id) {
      const tokenHash = sha256Hex(rawToken);
      const row = this.db
        .prepare("SELECT session_id, owner_user_id FROM tenant_sessions WHERE token_hash = ? AND tenant_id = ?")
        .get(tokenHash, tenant.id);
      const ts = this.now();
      this.db
        .prepare("UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ? AND tenant_id = ?")
        .run(ts, tokenHash, tenant.id);
      if (row?.session_id) {
        revokedSessionId = row.session_id;
        disconnectedSse = this.sseTracker.disconnectSession(row.session_id);
        recordAuditLog(this.db, {
          tenantId: tenant.id,
          actorUserId: row.owner_user_id || null,
          action: "tenant.session_logout",
          outcome: "ok",
          detail: { sessionId: row.session_id, disconnectedSse },
          now: ts,
        });
      }
    }

    const clearCookies = [
      buildCookieHeader(TENANT_SESSION_COOKIE, "", { httpOnly: true, clear: true }),
      buildCookieHeader(TENANT_CSRF_COOKIE, "", { httpOnly: false, clear: true }),
    ];

    return { ok: true, revokedSessionId, disconnectedSse, clearCookies };
  }

  // 清理自然到期的短期票据、续办记录与已过期租户会话；绝不触碰删除墓碑、租户表或审计记录。
  purgeExpired(atMs = this.now()) {
    const ts = Math.trunc(Number(atMs) || this.now());
    return withImmediateTransaction(this.db, () => {
      const tickets = this.db.prepare("DELETE FROM cloud_sso_tickets WHERE expires_at <= ?").run(ts);
      const continuations = this.db.prepare("DELETE FROM cloud_continuations WHERE expires_at <= ?").run(ts);
      const sessions = this.db.prepare("DELETE FROM tenant_sessions WHERE expires_at <= ?").run(ts);
      return {
        expiredTickets: Number(tickets.changes || 0),
        expiredContinuations: Number(continuations.changes || 0),
        expiredSessions: Number(sessions.changes || 0),
      };
    });
  }
}
