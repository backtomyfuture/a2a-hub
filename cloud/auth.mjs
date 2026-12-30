// 云端主站身份认证（PR 05）：锁版 Better Auth + Node 内置 SQLite + 邮箱 OTP + Google OAuth。
// 安全边界：
// 1. 固定主站 Origin（portalOrigin），Google OAuth 回调只回主站，绝不在租户子域挂载。
// 2. 邮箱 OTP：6 位数字、5 分钟有效、最多 3 次校验、重发废旧、摘要落库（storeOTP: "hashed"）。
// 3. 限流：按邮箱 60 秒 1 次、按可信 IP 每小时 10 次、全局日预算 + 存量用户预留额度。
// 4. 禁止将未证实归属的同邮箱账号自动合并（accountLinking.enabled = false + 未验证邮箱冲突拦截）。
// 5. 所有主站会话 Cookie 使用 __Host- 前缀、Secure、HttpOnly、Path=/、SameSite=Lax、无 Domain。

import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins/email-otp";
import { getMigrations } from "better-auth/db/migration";
import { recordAuditLog, withImmediateTransaction } from "./db.mjs";
import {
  PORTAL_CSRF_COOKIE,
  PORTAL_SESSION_COOKIE,
  buildCookieHeader,
  hmacSha256Hex,
  parseCookies,
} from "./security.mjs";

export const OTP_LENGTH = 6;
export const OTP_EXPIRES_IN_SEC = 300;
export const OTP_MAX_ATTEMPTS = 3;
export const OTP_EMAIL_COOLDOWN_MS = 60_000;
export const OTP_IP_WINDOW_MS = 60 * 60 * 1000;
export const OTP_IP_MAX_PER_HOUR = 10;
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;
export const PORTAL_SESSION_TTL_SEC = 7 * 24 * 3600;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw) {
  return String(raw ?? "").trim().toLowerCase();
}

export function isValidEmail(email) {
  const norm = normalizeEmail(email);
  return norm.length >= 5 && norm.length <= 254 && EMAIL_RE.test(norm);
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function createResendEmailSender({ apiKey, from, fetchImpl = globalThis.fetch } = {}) {
  const key = String(apiKey || "").trim();
  const sender = String(from || "").trim();
  if (!key || !sender) return null;
  return async ({ email, otp, type, locale = "zh-CN" }) => {
    const isEn = String(locale || "").toLowerCase().startsWith("en");
    const subject = isEn ? `Your a2a-hub sign-in code: ${otp}` : `你的 a2a-hub 登录验证码：${otp}`;
    const text = isEn
      ? `Your 6-digit verification code is: ${otp}\n\nThis code expires in 5 minutes. If you did not request this, you can safely ignore this email.`
      : `你的 6 位验证码为：${otp}\n\n验证码 5 分钟内有效，最多可验证 3 次。如非本人操作请忽略本邮件。`;
    const resp = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: sender,
        to: [email],
        subject,
        text,
      }),
      redirect: "manual",
    });
    if (!resp.ok) {
      const err = new Error(`Resend API error (HTTP ${resp.status})`);
      err.code = "email_delivery_failed";
      err.status = 502;
      throw err;
    }
    return { ok: true, provider: "resend", type };
  };
}

export async function createCloudAuth({
  db,
  portalOrigin,
  platformSecret,
  googleClientId = "",
  googleClientSecret = "",
  resendApiKey = "",
  emailFrom = "",
  sendEmail = null,
  emailDailyBudget = 100,
  emailExistingReserve = 30,
  signupEnabled = true,
  otpEmailCooldownMs = OTP_EMAIL_COOLDOWN_MS,
  otpIpWindowMs = OTP_IP_WINDOW_MS,
  otpIpMaxPerHour = OTP_IP_MAX_PER_HOUR,
  reauthWindowMs = REAUTH_WINDOW_MS,
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  if (!db) throw new Error("createCloudAuth requires db");
  if (!portalOrigin) throw new Error("createCloudAuth requires portalOrigin");
  if (!platformSecret || String(platformSecret).length < 32) {
    throw new Error("createCloudAuth requires high-entropy platformSecret (>=32 chars)");
  }

  const normalizedOrigin = String(portalOrigin).replace(/\/+$/, "");
  const effectiveSendEmail =
    typeof sendEmail === "function"
      ? sendEmail
      : createResendEmailSender({ apiKey: resendApiKey, from: emailFrom, fetchImpl });

  const googleEnabled = Boolean(String(googleClientId || "").trim() && String(googleClientSecret || "").trim());
  const socialProviders = googleEnabled
    ? {
        google: {
          clientId: String(googleClientId).trim(),
          clientSecret: String(googleClientSecret).trim(),
          redirectURI: `${normalizedOrigin}/api/auth/callback/google`,
        },
      }
    : undefined;

  let currentOtpLocale = "zh-CN";

  const auth = betterAuth({
    database: db,
    baseURL: normalizedOrigin,
    trustedOrigins: [normalizedOrigin],
    secret: String(platformSecret),
    emailAndPassword: { enabled: false },
    session: {
      expiresIn: PORTAL_SESSION_TTL_SEC,
      updateAge: 24 * 3600,
    },
    account: {
      // 严禁按同邮箱自动静默合并两个账号，避免未证实归属账号接管。
      accountLinking: {
        enabled: false,
      },
    },
    advanced: {
      useSecureCookies: false,
      defaultCookieAttributes: {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      },
      cookies: {
        session_token: {
          name: PORTAL_SESSION_COOKIE,
        },
        session_data: {
          name: "__Host-ah_cloud_session_data",
        },
        dont_remember: {
          name: "__Host-ah_cloud_dont_remember",
        },
        state: {
          name: "__Host-ah_cloud_oauth_state",
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!signupEnabled) {
              const err = new Error("New user signups are currently paused");
              err.code = "signup_disabled";
              throw err;
            }
            if (!user?.emailVerified) {
              const err = new Error("Email ownership must be verified before creating an account");
              err.code = "email_not_verified";
              throw err;
            }
            return { data: user };
          },
        },
      },
    },
    ...(socialProviders ? { socialProviders } : {}),
    plugins: [
      emailOTP({
        otpLength: OTP_LENGTH,
        expiresIn: OTP_EXPIRES_IN_SEC,
        allowedAttempts: OTP_MAX_ATTEMPTS,
        storeOTP: "hashed",
        async sendVerificationOTP({ email, otp, type }) {
          if (!effectiveSendEmail) {
            const err = new Error("Email sender is not configured");
            err.code = "email_sender_unconfigured";
            err.status = 503;
            throw err;
          }
          await effectiveSendEmail({ email, otp, type, locale: currentOtpLocale });
        },
      }),
    ],
  });

  const migrations = await getMigrations(auth.options);
  await migrations.runMigrations();

  function derivePortalCsrfToken(sessionId) {
    return hmacSha256Hex(platformSecret, `portal-csrf:${sessionId}`);
  }

  function buildPortalCsrfCookie(sessionId, { clear = false } = {}) {
    return buildCookieHeader(PORTAL_CSRF_COOKIE, clear ? "" : derivePortalCsrfToken(sessionId), {
      httpOnly: false,
      sameSite: "Lax",
      maxAge: PORTAL_SESSION_TTL_SEC,
      clear,
    });
  }

  function findUserByEmail(email) {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    return db.prepare("SELECT id, email, name, emailVerified, createdAt FROM user WHERE lower(email) = ?").get(norm) || null;
  }

  function hasUnverifiedEmailConflict(email) {
    const existing = findUserByEmail(email);
    if (!existing) return false;
    return Number(existing.emailVerified) === 0;
  }

  function recordReauth(sessionId, userId, method = "otp", atMs = now()) {
    if (!sessionId || !userId) return;
    const ts = Math.trunc(atMs);
    db.prepare(
      `INSERT INTO cloud_portal_reauth (session_id, user_id, reauth_at, method, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET reauth_at = excluded.reauth_at, method = excluded.method, updated_at = excluded.updated_at`
    ).run(String(sessionId), String(userId), ts, String(method || "otp"), ts);
  }

  function getReauthInfo(session, atMs = now()) {
    if (!session?.id) return { reauthenticated: false, reauthAt: 0, remainingSec: 0 };
    const row = db
      .prepare("SELECT reauth_at FROM cloud_portal_reauth WHERE session_id = ?")
      .get(String(session.id));
    let reauthAt = row ? Number(row.reauth_at) : 0;
    if (!reauthAt && session.createdAt) {
      const parsed = Date.parse(String(session.createdAt));
      if (Number.isFinite(parsed)) reauthAt = parsed;
    }
    const elapsed = atMs - reauthAt;
    const ok = reauthAt > 0 && elapsed >= 0 && elapsed <= reauthWindowMs;
    const remainingSec = ok ? Math.max(0, Math.ceil((reauthWindowMs - elapsed) / 1000)) : 0;
    return { reauthenticated: ok, reauthAt, remainingSec };
  }

  function checkAndReserveEmailQuota({ email, ip, atMs = now() }) {
    const normEmail = normalizeEmail(email);
    const emailHash = hmacSha256Hex(platformSecret, `email:${normEmail}`);
    const ipHash = hmacSha256Hex(platformSecret, `ip:${String(ip || "unknown")}`);
    const dayKey = utcDayKey(atMs);
    const existingUser = findUserByEmail(normEmail);
    const isExisting = Boolean(existingUser && Number(existingUser.emailVerified) !== 0);

    return withImmediateTransaction(db, () => {
      // 1. 按邮箱 60 秒 1 次
      const lastEmail = db
        .prepare("SELECT created_at FROM cloud_email_sends WHERE email_hash = ? ORDER BY created_at DESC LIMIT 1")
        .get(emailHash);
      if (lastEmail && atMs - Number(lastEmail.created_at) < otpEmailCooldownMs) {
        const retryAfterSec = Math.max(1, Math.ceil((otpEmailCooldownMs - (atMs - Number(lastEmail.created_at))) / 1000));
        return {
          ok: false,
          status: 429,
          code: "otp_email_rate_limited",
          retryAfterSec,
          message: `发送过于频繁，请 ${retryAfterSec} 秒后重试`,
          message_en: `Please wait ${retryAfterSec} seconds before requesting another code`,
        };
      }

      // 2. 按可信 IP 每小时 10 次
      const ipSince = atMs - otpIpWindowMs;
      const ipCountRow = db
        .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM cloud_email_sends WHERE ip_hash = ? AND created_at > ?")
        .get(ipHash, ipSince);
      const ipCount = Number(ipCountRow?.cnt || 0);
      if (ipCount >= otpIpMaxPerHour) {
        const oldest = Number(ipCountRow?.oldest || atMs);
        const retryAfterSec = Math.max(1, Math.ceil((otpIpWindowMs - (atMs - oldest)) / 1000));
        return {
          ok: false,
          status: 429,
          code: "otp_ip_rate_limited",
          retryAfterSec,
          message: "当前网络请求验证码次数过多，请稍后再试",
          message_en: "Too many verification code requests from this network; please try again later",
        };
      }

      // 3. 全局日预算与存量用户预留
      const dayRow = db.prepare("SELECT COUNT(*) AS cnt FROM cloud_email_sends WHERE day_key = ?").get(dayKey);
      const totalToday = Number(dayRow?.cnt || 0);
      const dailyLimit = Math.max(0, Math.trunc(Number(emailDailyBudget)));
      const reserve = Math.min(dailyLimit, Math.max(0, Math.trunc(Number(emailExistingReserve))));
      const newUserCap = Math.max(0, dailyLimit - reserve);

      if (totalToday >= dailyLimit) {
        return {
          ok: false,
          status: 429,
          code: "email_daily_budget_exhausted",
          retryAfterSec: 3600,
          message: "今日邮件验证码发送额度已满，请明日再试或使用 Google 登录",
          message_en: "Daily email code quota reached; please try again tomorrow or sign in with Google",
        };
      }
      if (!isExisting && totalToday >= newUserCap) {
        return {
          ok: false,
          status: 429,
          code: "email_new_user_budget_exhausted",
          retryAfterSec: 3600,
          message: "当前新用户邮件验证码配额已暂满，请稍后再试或使用 Google 登录",
          message_en: "New-user email verification quota is temporarily full; please try later or sign in with Google",
        };
      }

      db.prepare(
        "INSERT INTO cloud_email_sends (email_hash, ip_hash, day_key, is_existing_user, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(emailHash, ipHash, dayKey, isExisting ? 1 : 0, Math.trunc(atMs));

      return { ok: true, isExisting };
    });
  }

  async function sendEmailOtp({ email, ip, locale = "zh-CN" }) {
    const normEmail = normalizeEmail(email);
    if (!isValidEmail(normEmail)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_email",
        message: "请输入有效的电子邮箱地址",
        message_en: "Please enter a valid email address",
      };
    }
    if (hasUnverifiedEmailConflict(normEmail)) {
      recordAuditLog(db, {
        action: "auth.otp_send_blocked",
        outcome: "unverified_email_conflict",
        detail: {},
        now: now(),
      });
      return {
        ok: false,
        status: 409,
        code: "email_account_unverified_conflict",
        message: "该邮箱存在未证实归属的账号记录，禁止直接合并，请联系支持处理",
        message_en: "An unverified account exists for this email; automatic merging is forbidden",
      };
    }
    if (!signupEnabled && !findUserByEmail(normEmail)) {
      recordAuditLog(db, {
        action: "auth.otp_send_blocked",
        outcome: "signup_disabled",
        detail: {},
        now: now(),
      });
      return {
        ok: false,
        status: 403,
        code: "signup_disabled",
        message: "当前已暂停新用户注册，已有账号仍可正常登录",
        message_en: "New sign-ups are currently paused; existing accounts can still sign in",
      };
    }
    if (!effectiveSendEmail) {
      return {
        ok: false,
        status: 503,
        code: "email_sender_unconfigured",
        message: "邮件验证码服务尚未配置",
        message_en: "Email verification service is not configured",
      };
    }

    const quota = checkAndReserveEmailQuota({ email: normEmail, ip });
    if (!quota.ok) {
      recordAuditLog(db, {
        action: "auth.otp_send_rate_limited",
        outcome: quota.code,
        detail: { retryAfterSec: quota.retryAfterSec },
        now: now(),
      });
      return quota;
    }

    currentOtpLocale = locale;
    try {
      const resp = await auth.handler(
        new Request(`${normalizedOrigin}/api/auth/email-otp/send-verification-otp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: normalizedOrigin,
          },
          body: JSON.stringify({ email: normEmail, type: "sign-in" }),
        })
      );
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        return {
          ok: false,
          status: resp.status >= 500 ? 502 : resp.status,
          code: String(body?.code || "otp_send_failed").toLowerCase(),
          message: "验证码发送失败，请稍后重试",
          message_en: "Failed to send verification code; please try again later",
        };
      }
      recordAuditLog(db, {
        action: "auth.otp_sent",
        outcome: "ok",
        detail: { existingUser: quota.isExisting },
        now: now(),
      });
      return {
        ok: true,
        status: 200,
        expiresInSec: OTP_EXPIRES_IN_SEC,
        cooldownSec: Math.ceil(otpEmailCooldownMs / 1000),
      };
    } catch (err) {
      logger?.warn?.(`[cloud-auth] OTP delivery failed: ${err?.code || err?.message || "unknown"}`);
      return {
        ok: false,
        status: 502,
        code: "email_delivery_failed",
        message: "验证码发送失败，请稍后重试",
        message_en: "Failed to deliver verification code; please try again later",
      };
    }
  }

  async function verifyEmailOtp({ email, otp, existingSession = null }) {
    const normEmail = normalizeEmail(email);
    const code = String(otp ?? "").trim();
    if (!isValidEmail(normEmail)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_email",
        message: "请输入有效的电子邮箱地址",
        message_en: "Please enter a valid email address",
      };
    }
    if (!/^\d{6}$/.test(code)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_otp_format",
        message: "请输入 6 位数字验证码",
        message_en: "Please enter the 6-digit verification code",
      };
    }
    if (hasUnverifiedEmailConflict(normEmail)) {
      return {
        ok: false,
        status: 409,
        code: "email_account_unverified_conflict",
        message: "该邮箱存在未证实归属的账号记录，禁止直接合并",
        message_en: "An unverified account exists for this email; automatic merging is forbidden",
      };
    }
    if (!signupEnabled && !findUserByEmail(normEmail)) {
      return {
        ok: false,
        status: 403,
        code: "signup_disabled",
        message: "当前已暂停新用户注册，已有账号仍可正常登录",
        message_en: "New sign-ups are currently paused; existing accounts can still sign in",
      };
    }

    const resp = await auth.handler(
      new Request(`${normalizedOrigin}/api/auth/sign-in/email-otp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: normalizedOrigin,
        },
        body: JSON.stringify({ email: normEmail, otp: code }),
      })
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const baCode = String(data?.code || "").toUpperCase();
      if (baCode === "TOO_MANY_ATTEMPTS") {
        return {
          ok: false,
          status: 403,
          code: "otp_too_many_attempts",
          message: "验证码错误次数过多，请重新获取验证码",
          message_en: "Too many failed attempts; please request a new code",
        };
      }
      if (baCode === "OTP_EXPIRED") {
        return {
          ok: false,
          status: 400,
          code: "otp_expired",
          message: "验证码已过期，请重新获取",
          message_en: "Verification code expired; please request a new one",
        };
      }
      return {
        ok: false,
        status: 400,
        code: "invalid_otp",
        message: "验证码无效或已失效",
        message_en: "Invalid or expired verification code",
      };
    }

    const setCookies = typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
    const sessionCookiePair = setCookies.find((c) => c.startsWith(`${PORTAL_SESSION_COOKIE}=`))?.split(";")[0] || "";
    const resolved = sessionCookiePair
      ? await auth.api.getSession({ headers: new Headers({ cookie: sessionCookiePair }) })
      : null;

    const ts = now();
    if (resolved?.session?.id && resolved?.user?.id) {
      recordReauth(resolved.session.id, resolved.user.id, "email_otp", ts);
      if (existingSession?.session?.id && existingSession.user?.id === resolved.user.id) {
        recordReauth(existingSession.session.id, existingSession.user.id, "email_otp", ts);
      }
      setCookies.push(buildPortalCsrfCookie(resolved.session.id));
    }

    recordAuditLog(db, {
      actorUserId: resolved?.user?.id || data?.user?.id || null,
      action: "auth.otp_verified",
      outcome: "ok",
      detail: {},
      now: ts,
    });

    return {
      ok: true,
      status: 200,
      user: resolved?.user || data?.user || null,
      session: resolved?.session || null,
      csrfToken: resolved?.session?.id ? derivePortalCsrfToken(resolved.session.id) : "",
      setCookies,
    };
  }

  async function getPortalSession(req) {
    const cookies = parseCookies(req);
    const rawCookie = cookies[PORTAL_SESSION_COOKIE];
    if (!rawCookie) return null;
    const headers = new Headers();
    headers.set("cookie", `${PORTAL_SESSION_COOKIE}=${encodeURIComponent(rawCookie)}`);
    const sess = await auth.api.getSession({ headers });
    if (!sess?.session || !sess?.user) return null;
    const reauth = getReauthInfo(sess.session);
    return {
      user: sess.user,
      session: sess.session,
      csrfToken: derivePortalCsrfToken(sess.session.id),
      reauthenticated: reauth.reauthenticated,
      reauthAt: reauth.reauthAt,
      reauthRemainingSec: reauth.remainingSec,
    };
  }

  async function signOutPortal(req) {
    const cookies = parseCookies(req);
    const rawCookie = cookies[PORTAL_SESSION_COOKIE];
    const setCookies = [
      buildCookieHeader(PORTAL_SESSION_COOKIE, "", { httpOnly: true, clear: true }),
      buildCookieHeader("__Host-ah_cloud_session_data", "", { httpOnly: true, clear: true }),
      buildCookieHeader("__Host-ah_cloud_dont_remember", "", { httpOnly: true, clear: true }),
      buildPortalCsrfCookie("", { clear: true }),
    ];
    if (rawCookie) {
      const current = await getPortalSession(req).catch(() => null);
      let signOutOk = false;
      try {
        const resp = await auth.handler(
          new Request(`${normalizedOrigin}/api/auth/sign-out`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: normalizedOrigin,
              cookie: `${PORTAL_SESSION_COOKIE}=${encodeURIComponent(rawCookie)}`,
            },
            body: "{}",
          })
        );
        signOutOk = Boolean(resp?.ok);
      } catch {}

      if (current?.session?.id) {
        const ts = Math.trunc(now());
        try {
          withImmediateTransaction(db, () => {
            // 兜底确保 Better Auth 会话表记录已被删除，防止旧 Cookie 被重放
            db.prepare("DELETE FROM session WHERE id = ?").run(String(current.session.id));
            db.prepare("DELETE FROM cloud_portal_reauth WHERE session_id = ?").run(String(current.session.id));
            if (current.user?.id) {
              db.prepare(
                "UPDATE cloud_sso_tickets SET consumed_at = COALESCE(consumed_at, ?) WHERE owner_user_id = ? AND consumed_at IS NULL"
              ).run(ts, String(current.user.id));
            }
          });
        } catch (err) {
          logger?.warn?.(`[cloud-auth] portal logout DB cleanup failed: ${err?.code || err?.message || "unknown"}`);
          if (!signOutOk) {
            return {
              ok: false,
              status: 500,
              code: "logout_failed",
              message: "退出登录失败，请稍后重试",
              message_en: "Failed to sign out; please try again",
            };
          }
        }
        recordAuditLog(db, {
          actorUserId: current.user?.id || null,
          action: "auth.portal_logout",
          outcome: "ok",
          detail: {},
          now: ts,
        });
      }
    }
    return { ok: true, setCookies };
  }

  function purgeExpiredReauth(atMs = now()) {
    const cutoff = Math.trunc(Number(atMs) || now()) - reauthWindowMs;
    const res = db.prepare("DELETE FROM cloud_portal_reauth WHERE reauth_at <= ?").run(cutoff);
    return { expiredReauth: Number(res.changes || 0) };
  }

  // 直接暴露 Better Auth handler 供 Google OAuth 发起与固定主站回调使用（受调用方固定 Host 保护）。
  async function handleBetterAuthRequest(webRequest) {
    const response = await auth.handler(webRequest);
    // 若是回调成功签发了主站会话 Cookie，则同步补记 reauth 与 CSRF Cookie。
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    const sessCookie = setCookies.find((c) => c.startsWith(`${PORTAL_SESSION_COOKIE}=`));
    if (sessCookie && !sessCookie.includes("Max-Age=0")) {
      const cookiePair = sessCookie.split(";")[0];
      const resolved = await auth.api.getSession({ headers: new Headers({ cookie: cookiePair }) }).catch(() => null);
      if (resolved?.session?.id && resolved?.user?.id) {
        recordReauth(resolved.session.id, resolved.user.id, "google", now());
        const clonedHeaders = new Headers(response.headers);
        clonedHeaders.append("set-cookie", buildPortalCsrfCookie(resolved.session.id));
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: clonedHeaders,
        });
      }
    }
    return response;
  }

  return {
    auth,
    portalOrigin: normalizedOrigin,
    providers: {
      email_otp: Boolean(effectiveSendEmail),
      google: googleEnabled,
    },
    sendEmailOtp,
    verifyEmailOtp,
    getPortalSession,
    signOutPortal,
    handleBetterAuthRequest,
    derivePortalCsrfToken,
    buildPortalCsrfCookie,
    recordReauth,
    getReauthInfo,
    purgeExpiredReauth,
  };
}
