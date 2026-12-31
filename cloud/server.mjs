// 云端平台单进程 HTTP 网关与租户分发入口（PR 05 / PR 06）。
// 职责：
// 1. 固定主站（portalHost）与单层租户子域（<slug>.<tenantBaseDomain>）严格分流；
//    未知 Host、伪造转发头、保留字与非法路径在打开任何租户库前直接拒绝；授权前重建规范 Host 与可信代理来源。
// 2. 主站托管门户 UI、Better Auth（邮箱 OTP + Google OAuth）、幂等开户、SSO 票据签发与登出，
//    并负责鉴权、来源、CSRF 与近 5 分钟重新验证后动态委派 cloud/export.mjs。
// 3. 租户子域托管 /_cloud/login、/_cloud/sso/consume、/_cloud/logout、动态委派 cloud/pair.mjs，
//    并通过真实 cloud/tenant-pool.mjs（缺依赖直接拒启，不降级）加载单户 hosted runtime 并透传 handleHttpRequest(req, res)。
// 4. 优雅停机：先停接新请求并断开全部 SSE 与长轮询、再 pool.stop() 排空关库、最后结束 HTTP 监听与平台库。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startHubRuntime as defaultStartHubRuntime } from "../src/core/hub-runtime.mjs";
import { resolveRequestLocale } from "../src/core/i18n.mjs";
import { HostedStorageQuotaCoordinator } from "../src/store/hosted-quota.mjs";
import { createCloudAuth } from "./auth.mjs";
import { ensureSecureDir, loadOrCreatePlatformSecret, openPlatformDb } from "./db.mjs";
import { PoolRateLimiter } from "./rate-limit.mjs";
import {
  DEFAULT_TRUSTED_PROXIES,
  PORTAL_CSRF_COOKIE,
  TENANT_CSRF_COOKIE,
  TENANT_SESSION_COOKIE,
  TENANT_SSO_NONCE_COOKIE,
  appendSetCookie,
  applySensitiveHeaders,
  classifyCloudHost,
  normalizeHostValue,
  parseCookies,
  readBodyBuffer,
  readJsonOrFormBody,
  redactForLog,
  resolveClientIp,
  sendCloudError,
  sendCloudJson,
  verifyOrigin,
  verifyOriginAndCsrf,
} from "./security.mjs";
import { CloudSsoService, SessionSseTracker, validateContinuationTarget } from "./sso.mjs";
import { TenantPool as DefaultTenantPool } from "./tenant-pool.mjs";
import { TenantRegistry } from "./tenants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORTAL_WEB_ROOT = path.join(__dirname, "web");

const MIME_BY_EXT = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
]);

const FORBIDDEN_REDIRECT_KEYS = ["next", "redirect", "redirect_to", "return_to", "returnUrl", "callback", "url"];
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hasForbiddenRedirectKey(searchParamsOrObj, { allowNext = false } = {}) {
  if (!searchParamsOrObj) return false;
  const keys = allowNext ? FORBIDDEN_REDIRECT_KEYS.filter((k) => k !== "next") : FORBIDDEN_REDIRECT_KEYS;
  if (typeof searchParamsOrObj.has === "function") {
    return keys.some((k) => searchParamsOrObj.has(k));
  }
  return keys.some((k) => Object.prototype.hasOwnProperty.call(searchParamsOrObj, k));
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wantsHtmlError(req) {
  const accept = String(req?.headers?.accept || "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

function sendSsoError(req, res, status, code, messageZh, messageEn) {
  if (wantsHtmlError(req)) {
    const locale = resolveRequestLocale(req);
    const isEn = locale === "en";
    const title = isEn ? "Sign-in Failed" : "登录验证失败";
    const bodyMsg = isEn ? messageEn : messageZh;
    const retryText = isEn ? "Restart sign-in" : "重新发起登录";
    applySensitiveHeaders(res);
    res.statusCode = status;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    res.end(`<!doctype html>
<html lang="${isEn ? "en" : "zh-CN"}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · a2a-hub</title>
<style>body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#f7f7f9;color:#09090b}main{max-width:460px;margin:48px auto;padding:0 16px}.card{background:#fff;border-radius:12px;padding:24px;border:1px solid rgba(15,23,42,.09)}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 16px;color:#52525b}a{display:inline-block;padding:8px 14px;border-radius:8px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600}</style>
</head><body><main><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(bodyMsg)}</p><a href="/_cloud/login">${escapeHtml(retryText)}</a></div></main></body></html>`);
    return true;
  }
  return sendCloudError(res, status, code, messageZh, messageEn);
}

function sendTenantSignedOutPage(req, res, portalOrigin) {
  const isEn = resolveRequestLocale(req) === "en";
  const title = isEn ? "Signed out of this hub" : "已退出当前中台";
  const description = isEn
    ? "Your portal account may still be signed in. Return to the portal to sign out there too."
    : "门户账号可能仍保持登录。如需彻底退出，请前往门户再退出账号。";
  applySensitiveHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  res.end(`<!doctype html>
<html lang="${isEn ? "en" : "zh-CN"}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · a2a-hub</title>
<style>body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#f7f7f9;color:#09090b}main{max-width:460px;margin:48px auto;padding:0 16px}.card{background:#fff;border-radius:12px;padding:24px;border:1px solid rgba(15,23,42,.09)}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 16px;color:#52525b}a{display:inline-block;margin:0 8px 8px 0;padding:8px 14px;border-radius:8px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600}a.secondary{background:#f4f4f5;color:#27272a}</style>
</head><body><main><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p><a href="/_cloud/login">${isEn ? "Re-enter this hub" : "重新进入当前中台"}</a><a class="secondary" href="${escapeHtml(portalOrigin)}/">${isEn ? "Go to portal" : "前往门户退出账号"}</a></div></main></body></html>`);
  return true;
}

async function tryImportOptionalModule(relPath) {
  try {
    return await import(new URL(relPath, import.meta.url).href);
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function buildPortalCsp({ protocol, tenantBaseDomain }) {
  const baseHost = String(tenantBaseDomain || "").replace(/:\d+$/, "");
  const tenantWildcard = baseHost ? `${protocol}://*.${tenantBaseDomain}` : `${protocol}:`;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    `form-action 'self' ${tenantWildcard}`,
  ].join("; ");
}

function isSafeRelativePortalPath(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || /[\r\n\x00]/.test(s)) {
    return false;
  }
  try {
    const parsed = new URL(s, "https://portal.invalid");
    return parsed.origin === "https://portal.invalid";
  } catch {
    return false;
  }
}

function hasPriorTenantDeletion(db, userId) {
  const uid = String(userId || "").trim();
  if (!db || !uid) return false;
  try {
    const tbl = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deletion_tombstones' LIMIT 1")
      .get();
    if (!tbl) return false;
    const row = db
      .prepare("SELECT 1 FROM deletion_tombstones WHERE owner_user_id = ? LIMIT 1")
      .get(uid);
    return Boolean(row);
  } catch {
    return false;
  }
}

function servePortalStatic(req, res, pathname, { cspHeader }) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (!rel || rel.includes("..") || rel.includes("\\") || rel.includes("\0")) {
    return sendCloudError(res, 404, "not_found", "页面不存在", "Not found");
  }
  const fullPath = path.resolve(PORTAL_WEB_ROOT, rel);
  if (!fullPath.startsWith(PORTAL_WEB_ROOT + path.sep) && fullPath !== path.join(PORTAL_WEB_ROOT, "index.html")) {
    return sendCloudError(res, 404, "not_found", "页面不存在", "Not found");
  }
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return sendCloudError(res, 404, "not_found", "页面不存在", "Not found");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return sendCloudError(res, 404, "not_found", "页面不存在", "Not found");
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_BY_EXT.get(ext) || "application/octet-stream";
  const body = fs.readFileSync(fullPath);
  // 门户 HTML 文档负责向租户子域提交 SSO 表单，设置 strict-origin 仅发送源站（不发路径与查询参数），
  // 避免浏览器因 no-referrer 发出 Origin: null；静态脚本与敏感 API 仍保持 no-referrer。
  applySensitiveHeaders(res, { referrerPolicy: ext === ".html" ? "strict-origin" : "no-referrer" });
  res.setHeader("Content-Security-Policy", cspHeader);
  res.setHeader("Content-Type", mime);
  res.statusCode = 200;
  res.end(body);
  return true;
}

function serializePublicTenant(tenant, tenantRegistry) {
  if (!tenant) return null;
  const origin = tenant.state === "deleted" ? null : tenantRegistry.tenantOriginFor(tenant);
  return {
    id: tenant.id,
    slug: tenant.slug,
    state: tenant.state,
    url: origin,
    login_url: origin ? `${origin}/_cloud/login` : null,
    created_at: tenant.created_at,
    updated_at: tenant.updated_at,
  };
}

function parseBoolEnv(raw, defaultValue) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return defaultValue;
  const s = String(raw).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return defaultValue;
}

function classifyTenantAcquireOptions(req, url) {
  const method = String(req?.method || "GET").toUpperCase();
  const pathname = url.pathname;
  const accept = String(req?.headers?.accept || "").toLowerCase();

  if (method === "GET" && pathname === "/api/v1/events") {
    return { purpose: "longpoll", reason: "sse", touchActivity: true, isLongLived: true, cost: "normal" };
  }
  if (
    method === "GET" &&
    (pathname === "/api/v1/poll" ||
      /^\/api\/v1\/devices\/[^/]+\/poll$/.test(pathname) ||
      /^\/api\/v1\/agents\/[^/]+\/poll$/.test(pathname))
  ) {
    return { purpose: "longpoll", reason: "longpoll", touchActivity: true, isLongLived: true, cost: "normal" };
  }
  if (
    method === "POST" &&
    (pathname === "/api/v1/mcp" || pathname.startsWith("/api/v1/mcp/")) &&
    accept.includes("text/event-stream")
  ) {
    return { purpose: "longpoll", reason: "mcp_stream", touchActivity: true, isLongLived: true, cost: "normal" };
  }
  // 健康探针、静态资源与无效/非业务路径一律不延长空闲保活时间。
  if (method === "GET" && (pathname === "/api/v1/health" || pathname === "/.well-known/agent.json")) {
    return { purpose: "interactive", reason: "health", touchActivity: false, isLongLived: false, cost: "normal" };
  }
  const isKnownStatic =
    method === "GET" &&
    (pathname === "/favicon.ico" ||
      /\.(?:css|js|mjs|png|svg|ico|woff2?|map|webp|jpg|jpeg)$/i.test(pathname));
  if (isKnownStatic) {
    return { purpose: "interactive", reason: "static", touchActivity: false, isLongLived: false, cost: "normal" };
  }
  const isKnownBusinessPrefix =
    pathname === "/" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/oauth/") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/approve/");
  if (!isKnownBusinessPrefix) {
    return { purpose: "interactive", reason: "invalid_route", touchActivity: false, isLongLived: false, cost: "normal" };
  }

  // 关键控制动作：心跳、审批、回执与取消在满载时受保护。
  if (
    method === "POST" &&
    (/^\/api\/v1\/tasks\/[^/]+\/(?:heartbeat|complete|fail|cancel|stop)$/.test(pathname) ||
      /^\/api\/v1\/approvals\/[^/]+\/decide$/.test(pathname) ||
      pathname.startsWith("/approve/"))
  ) {
    return { purpose: "interactive", reason: "critical", touchActivity: true, isLongLived: false, cost: "critical" };
  }

  // 高成本动作：全文搜索、文件上传/下载，满载时优先退让（503 + Retry-After）。
  const hasSearchQuery = Boolean(url.searchParams.get("q") || url.searchParams.get("query"));
  if (
    (method === "GET" && hasSearchQuery && (pathname === "/api/v1/threads" || pathname === "/api/v1/tasks")) ||
    pathname === "/api/v1/files" ||
    pathname.startsWith("/api/v1/files/")
  ) {
    return { purpose: "interactive", reason: "heavy", touchActivity: true, isLongLived: false, cost: "heavy" };
  }

  return { purpose: "interactive", reason: "http", touchActivity: true, isLongLived: false, cost: "normal" };
}

// 重建授权与业务处理所见的规范请求头：固定规范 Host，清除不可信/易漂移转发头。
function sanitizeForwardedRequestHeaders(req, canonicalHost) {
  if (!req?.headers) return;
  req.headers.host = canonicalHost;
  delete req.headers["x-forwarded-host"];
  delete req.headers["x-forwarded-proto"];
  delete req.headers["x-forwarded-for"];
  delete req.headers["x-real-ip"];
  delete req.headers.forwarded;
}

export function isMainModule(metaUrl, argv1) {
  if (!metaUrl || !argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(metaUrl));
    const entryPath = fs.realpathSync(path.resolve(argv1));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

export function loadCloudConfigFromEnv(env = process.env) {
  const portalHost = String(env.CLOUD_PORTAL_HOST || "hub.localhost").trim();
  const tenantBaseDomain = String(env.CLOUD_TENANT_BASE_DOMAIN || portalHost).trim();
  const protocol = String(env.CLOUD_PROTOCOL || "https").trim().toLowerCase() === "http" ? "http" : "https";
  const dataDir = path.resolve(String(env.CLOUD_DATA_DIR || path.join(process.cwd(), ".cloud-data")));
  const listen = String(env.CLOUD_LISTEN || "127.0.0.1:8790").trim();
  const trustProxy = parseBoolEnv(env.CLOUD_TRUST_PROXY, false);
  const trustedProxies = env.CLOUD_TRUSTED_PROXIES
    ? String(env.CLOUD_TRUSTED_PROXIES).split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_TRUSTED_PROXIES;

  // 默认关闭注册；只有显式 CLOUD_SIGNUP_ENABLED=1 才允许新用户和新租户开户。
  // 默认关闭自动卸载（CLOUD_AUTO_UNLOAD=0，待 PR08 验收后显式置 1 开启）；
  // 托管外发通道默认关闭（CLOUD_ALLOW_OUTBOUND=0，未验收出口一律关闭）。
  const signupEnabled = parseBoolEnv(env.CLOUD_SIGNUP_ENABLED, false);
  const autoUnload = parseBoolEnv(env.CLOUD_AUTO_UNLOAD, false);
  const allowOutbound = parseBoolEnv(env.CLOUD_ALLOW_OUTBOUND, false);
  const platformSecret = String(env.CLOUD_PLATFORM_SECRET || env.BETTER_AUTH_SECRET || "").trim();

  return {
    portalHost,
    tenantBaseDomain,
    protocol,
    dataDir,
    listen,
    trustProxy,
    trustedProxies,
    signupEnabled,
    autoUnload,
    allowOutbound,
    maxTenants: Number(env.CLOUD_MAX_TENANTS ?? 50),
    maxHot: Number(env.CLOUD_MAX_HOT ?? 20),
    idleTtlMs: Number(env.CLOUD_IDLE_TTL_MS ?? 10 * 60 * 1000),
    googleClientId: String(env.GOOGLE_CLIENT_ID || "").trim(),
    googleClientSecret: String(env.GOOGLE_CLIENT_SECRET || "").trim(),
    resendApiKey: String(env.RESEND_API_KEY || "").trim(),
    emailFrom: String(env.CLOUD_EMAIL_FROM || "").trim(),
    emailDailyBudget: Number(env.CLOUD_EMAIL_DAILY_BUDGET ?? 100),
    emailExistingReserve: Number(env.CLOUD_EMAIL_EXISTING_RESERVE ?? 30),
    ...(platformSecret.length >= 32 ? { platformSecret } : {}),
  };
}

export async function createCloudServer(options = {}) {
  const envDefaults = loadCloudConfigFromEnv(options.env || process.env);
  const protocol = options.protocol ? (options.protocol === "http" ? "http" : "https") : envDefaults.protocol;
  const parsedPortalHost = normalizeHostValue(options.portalHost || envDefaults.portalHost);
  const parsedBaseDomain = normalizeHostValue(options.tenantBaseDomain || envDefaults.tenantBaseDomain);
  if (!parsedPortalHost || !parsedBaseDomain) {
    throw new Error("Invalid portalHost or tenantBaseDomain");
  }
  const portalHost = parsedPortalHost.host;
  const tenantBaseDomain = parsedBaseDomain.host;
  const portalOrigin = `${protocol}://${portalHost}`;
  const dataDir = ensureSecureDir(path.resolve(options.dataDir || envDefaults.dataDir));
  const tenantsDir = ensureSecureDir(path.join(dataDir, "tenants"));
  const dbPath = options.dbPath || path.join(dataDir, "platform.db");
  const trustProxy = options.trustProxy ?? envDefaults.trustProxy;
  const trustedProxies = options.trustedProxies ?? envDefaults.trustedProxies;
  const signupEnabled = options.signupEnabled ?? envDefaults.signupEnabled;
  const autoUnload = options.autoUnload ?? envDefaults.autoUnload;
  const allowOutbound = options.allowOutbound ?? envDefaults.allowOutbound;
  const configuredMaxTenants = Math.max(0, Math.trunc(Number(options.maxTenants ?? envDefaults.maxTenants)));
  const maxHot = Math.max(1, Math.trunc(Number(options.maxHot ?? envDefaults.maxHot)));
  // 关闭自动卸载时严禁承诺超过可常驻热实例名额的开户数，避免超卖后新户永远无法加载。
  const maxTenants = !autoUnload ? Math.min(configuredMaxTenants, maxHot) : configuredMaxTenants;
  const idleTtlMs = options.idleTtlMs ?? envDefaults.idleTtlMs;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const logger = options.logger || console;

  const startHubRuntimeFn = options.startHubRuntime !== undefined ? options.startHubRuntime : defaultStartHubRuntime;
  if (typeof startHubRuntimeFn !== "function") {
    throw new Error("Missing required runtime dependency: startHubRuntime");
  }

  const PoolCtor = options.TenantPoolClass !== undefined ? options.TenantPoolClass : DefaultTenantPool;
  if (!options.pool && typeof PoolCtor !== "function") {
    throw new Error("Missing required dependency: TenantPool (cloud/tenant-pool.mjs)");
  }

  const platformSecret = options.platformSecret || envDefaults.platformSecret || loadOrCreatePlatformSecret(dataDir);
  const db = options.db || openPlatformDb(dbPath);
  const ownsDb = !options.db;

  const tenantRegistry = new TenantRegistry({
    db,
    tenantsDir,
    tenantBaseDomain,
    protocol,
    maxTenants,
    signupEnabled,
    capacityRetryAfterSec: options.capacityRetryAfterSec ?? 300,
    now,
    onProvisionStage: options.onProvisionStage || null,
    logger,
  });

  const sseTracker = new SessionSseTracker();
  const activeLongPolls = new Set(); // { req, res, abortController }
  const activeSockets = new Set();

  const ssoService = new CloudSsoService({
    db,
    tenantRegistry,
    portalOrigin,
    sseTracker,
    ticketTtlMs: options.ssoTicketTtlMs,
    continuationTtlMs: options.continuationTtlMs,
    tenantSessionTtlMs: options.tenantSessionTtlMs,
    now,
  });

  const cloudAuth = await createCloudAuth({
    db,
    portalOrigin,
    platformSecret,
    googleClientId: options.googleClientId ?? envDefaults.googleClientId,
    googleClientSecret: options.googleClientSecret ?? envDefaults.googleClientSecret,
    resendApiKey: options.resendApiKey ?? envDefaults.resendApiKey,
    emailFrom: options.emailFrom ?? envDefaults.emailFrom,
    sendEmail: options.sendEmail || null,
    emailDailyBudget: options.emailDailyBudget ?? envDefaults.emailDailyBudget,
    emailExistingReserve: options.emailExistingReserve ?? envDefaults.emailExistingReserve,
    signupEnabled,
    otpEmailCooldownMs: options.otpEmailCooldownMs,
    otpIpWindowMs: options.otpIpWindowMs,
    otpIpMaxPerHour: options.otpIpMaxPerHour,
    reauthWindowMs: options.reauthWindowMs,
    now,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    logger,
  });

  // 平台级共享配额协调器：全站仅实例化一次，统一核算并发上传预留与宿主机 1.5 GiB 磁盘底线。
  const quotaCoordinator =
    options.quotaCoordinator ||
    new HostedStorageQuotaCoordinator({
      diskPath: tenantsDir,
      ...(options.quotaOptions || {}),
    });

  // 平台级开库前流量保护器（按 IP / 租户 / 全站限频 + 高成本动作预算，默认启用）。
  const rateLimiter =
    options.rateLimiter ||
    new PoolRateLimiter({
      enabled: options.rateLimitEnabled !== false,
      ...(options.rateLimitOptions || {}),
    });

  function buildHostedPolicy(tenant) {
    return {
      async resolveOwner(req) {
        return ssoService.resolveOwnerForTenant(req, tenant);
      },
      async beginLogin(req, res, info = null) {
        const rawUrl = String(info?.returnTo || req?.url || "/");
        const cont = ssoService.createContinuation({ tenantId: tenant.id, rawTargetPath: rawUrl });
        const location =
          cont.ok && cont.kind === "oauth_authorize"
            ? `/_cloud/login?continuation_id=${encodeURIComponent(cont.id)}`
            : "/_cloud/login";
        applySensitiveHeaders(res);
        res.statusCode = 302;
        res.setHeader("Location", location);
        res.end();
      },
      async logout(req, res) {
        const result = ssoService.revokeSingleTenantSession(req, tenant);
        if (res && !res.headersSent && !res.writableEnded) {
          sendCloudJson(res, 200, { ok: true }, { "Set-Cookie": result.clearCookies });
        }
        return result;
      },
      quota: {
        coordinator: quotaCoordinator,
        tenantId: tenant.id,
      },
      allowOutbound: Boolean(allowOutbound),
    };
  }

  async function loadTenantRuntime(tenant) {
    const check = tenantRegistry.verifyTenantStorage(tenant);
    if (!check.ok) {
      const err = new Error(`Tenant storage missing or corrupted: ${check.reason}`);
      err.status = 503;
      err.code = "tenant_storage_corrupted";
      throw err;
    }
    const configDir = tenantRegistry.configDirFor(tenant);
    const publicUrl = tenantRegistry.tenantOriginFor(tenant);
    const hostedPolicy = buildHostedPolicy(tenant);
    return await startHubRuntimeFn({
      configDir,
      hosted: true,
      publicUrl,
      env: {},
      withDeviceDaemon: false,
      hostedPolicy,
      logger,
    });
  }

  // 严禁缺模块静默降级：必须使用注入的池或真实的 cloud/tenant-pool.mjs TenantPool。
  const pool =
    options.pool ||
    new PoolCtor({
      db,
      load: loadTenantRuntime,
      configDirFor: (tenant) => tenantRegistry.configDirFor(tenant),
      maxHot,
      idleTtlMs,
      autoEvict: Boolean(autoUnload),
      maxTenants,
      rateLimiter,
      now,
      logger,
    });

  if (typeof pool.acquire !== "function" || typeof pool.stop !== "function" || typeof pool.suspend !== "function") {
    throw new Error("Invalid TenantPool instance: missing acquire/stop/suspend");
  }
  pool.start?.();

  let cachedPairHandler = typeof options.handlePair === "function" ? options.handlePair : undefined;
  let cachedDataHandler = typeof options.handleData === "function" ? options.handleData : undefined;
  let cachedPurgeExpiredExports =
    typeof options.purgeExpiredExports === "function" ? options.purgeExpiredExports : undefined;
  const exportsDir = path.join(tenantsDir, ".exports");

  async function resolvePairHandler() {
    if (cachedPairHandler !== undefined) return cachedPairHandler;
    const mod = await tryImportOptionalModule("./pair.mjs");
    cachedPairHandler = typeof mod?.handlePair === "function" ? mod.handlePair : null;
    return cachedPairHandler;
  }

  async function resolveDataModule() {
    const mod = await tryImportOptionalModule("./export.mjs");
    if (cachedDataHandler === undefined) {
      cachedDataHandler = typeof mod?.handleData === "function" ? mod.handleData : null;
    }
    if (cachedPurgeExpiredExports === undefined) {
      cachedPurgeExpiredExports = typeof mod?.purgeExpiredExports === "function" ? mod.purgeExpiredExports : null;
    }
    return mod;
  }

  async function resolveDataHandler() {
    if (cachedDataHandler !== undefined) return cachedDataHandler;
    await resolveDataModule();
    return cachedDataHandler;
  }

  async function resolvePurgeExpiredExports() {
    if (cachedPurgeExpiredExports !== undefined) return cachedPurgeExpiredExports;
    await resolveDataModule();
    return cachedPurgeExpiredExports;
  }

  const portalCsp = buildPortalCsp({ protocol, tenantBaseDomain });
  let closing = false;
  let maintenancePromise = null;

  async function runMaintenance() {
    if (closing) return null;
    if (maintenancePromise) return maintenancePromise;
    maintenancePromise = (async () => {
      const ts = Math.trunc(Number(now()) || Date.now());
      let exportsResult = null;
      let ssoResult = null;
      let reauthResult = null;
      try {
        const purgeFn = await resolvePurgeExpiredExports();
        if (purgeFn && !closing) {
          exportsResult = purgeFn({ db, exportsDir, now: ts });
        }
      } catch (err) {
        logger?.warn?.("[cloud-server] maintenance purgeExpiredExports failed:", redactForLog(err));
      }
      if (!closing) {
        try {
          ssoResult = ssoService.purgeExpired(ts);
        } catch (err) {
          logger?.warn?.("[cloud-server] maintenance sso purge failed:", redactForLog(err));
        }
      }
      if (!closing) {
        try {
          reauthResult = cloudAuth.purgeExpiredReauth(ts);
        } catch (err) {
          logger?.warn?.("[cloud-server] maintenance reauth purge failed:", redactForLog(err));
        }
      }
      return {
        exports: exportsResult,
        sso: ssoResult,
        reauth: reauthResult,
      };
    })().finally(() => {
      maintenancePromise = null;
    });
    return maintenancePromise;
  }

  // 启动时执行一次对账清理（收尾上次进程中断遗留的过期导出、过期票据/续办与过期会话，保留撤销删除记录）。
  await runMaintenance();

  const rawMaintenanceInterval =
    options.maintenanceIntervalMs !== undefined
      ? Number(options.maintenanceIntervalMs)
      : Number(process.env.CLOUD_MAINTENANCE_INTERVAL_MS ?? 5 * 60 * 1000);
  const maintenanceIntervalMs =
    Number.isFinite(rawMaintenanceInterval) && rawMaintenanceInterval > 0
      ? Math.max(50, Math.trunc(rawMaintenanceInterval))
      : 0;
  let maintenanceTimer = null;
  if (maintenanceIntervalMs > 0) {
    maintenanceTimer = setInterval(() => {
      if (closing) return;
      runMaintenance().catch(() => {});
    }, maintenanceIntervalMs);
    maintenanceTimer.unref?.();
  }

  async function handlePortalRequest(req, res, url, { clientIp }) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const locale = resolveRequestLocale(req, { url });

    if (method === "GET" && pathname === "/api/cloud/health") {
      return sendCloudJson(res, 200, { ok: true, service: "a2a-hub-cloud" });
    }

    if (method === "GET" && pathname === "/api/cloud/status") {
      return sendCloudJson(res, 200, {
        ok: true,
        portal_origin: portalOrigin,
        tenant_base_domain: tenantBaseDomain,
        signup_enabled: Boolean(signupEnabled),
        auto_unload: Boolean(autoUnload),
        providers: cloudAuth.providers,
      });
    }

    // ---- 1. 邮箱 OTP 登录（走本层限流、全局预算、未验证同邮箱防合并、CLOUD_SIGNUP_ENABLED 守卫） ----
    if (method === "POST" && pathname === "/api/cloud/auth/otp/send") {
      const originCheck = verifyOrigin(req, [portalOrigin]);
      if (!originCheck.ok) {
        return sendCloudError(res, 403, originCheck.code, originCheck.message, originCheck.message_en);
      }
      const body = await readJsonOrFormBody(req);
      const result = await cloudAuth.sendEmailOtp({ email: body.email, ip: clientIp, locale });
      if (!result.ok) {
        const extraHeaders = result.retryAfterSec ? { "Retry-After": String(result.retryAfterSec) } : {};
        return sendCloudError(
          res,
          result.status,
          result.code,
          result.message,
          result.message_en,
          result.retryAfterSec ? { retry_after_sec: result.retryAfterSec } : {},
          extraHeaders
        );
      }
      return sendCloudJson(res, 200, {
        ok: true,
        expires_in_sec: result.expiresInSec,
        cooldown_sec: result.cooldownSec,
      });
    }

    if (method === "POST" && pathname === "/api/cloud/auth/otp/verify") {
      const originCheck = verifyOrigin(req, [portalOrigin]);
      if (!originCheck.ok) {
        return sendCloudError(res, 403, originCheck.code, originCheck.message, originCheck.message_en);
      }
      const body = await readJsonOrFormBody(req);
      const existingSession = await cloudAuth.getPortalSession(req).catch(() => null);
      const result = await cloudAuth.verifyEmailOtp({
        email: body.email,
        otp: body.otp,
        existingSession,
      });
      if (!result.ok) {
        return sendCloudError(res, result.status, result.code, result.message, result.message_en);
      }
      return sendCloudJson(
        res,
        200,
        {
          ok: true,
          user: result.user
            ? {
                id: result.user.id,
                email: result.user.email,
                name: result.user.name || "",
                email_verified: Boolean(result.user.emailVerified),
              }
            : null,
          csrf_token: result.csrfToken,
          reauthenticated: true,
        },
        { "Set-Cookie": result.setCookies }
      );
    }

    // ---- 2. Better Auth Google OAuth（仅挂载于固定主站；白名单收口并封堵绕过限流的直调 OTP 路径） ----
    if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
      if (pathname.startsWith("/api/auth/email-otp") || pathname === "/api/auth/sign-in/email-otp") {
        return sendCloudError(
          res,
          404,
          "use_cloud_otp_endpoint",
          "请通过 /api/cloud/auth/otp/* 获取和验证邮箱验证码",
          "Use /api/cloud/auth/otp/* for email OTP verification"
        );
      }
      const isGoogleStart = method === "POST" && pathname === "/api/auth/sign-in/social";
      const isGoogleCallback = method === "GET" && pathname === "/api/auth/callback/google";
      const isAuthErrorPage = method === "GET" && pathname === "/api/auth/error";
      if (!isGoogleStart && !isGoogleCallback && !isAuthErrorPage) {
        return sendCloudError(res, 404, "not_found", "认证接口不存在", "Auth endpoint not found");
      }
      if ((isGoogleStart || isGoogleCallback) && !cloudAuth.providers.google) {
        return sendCloudError(res, 404, "google_auth_disabled", "未启用 Google 登录", "Google sign-in is not enabled");
      }
      if (WRITE_METHODS.has(method)) {
        const originCheck = verifyOrigin(req, [portalOrigin]);
        if (!originCheck.ok) {
          return sendCloudError(res, 403, originCheck.code, originCheck.message, originCheck.message_en);
        }
      }
      const targetUrl = `${portalOrigin}${url.pathname}${url.search}`;
      let bodyBuf;
      if (method !== "GET" && method !== "HEAD") {
        bodyBuf = await readBodyBuffer(req, 64 * 1024);
        if (isGoogleStart) {
          try {
            const parsed = JSON.parse(bodyBuf.toString("utf8") || "{}");
            if (parsed.provider !== "google") {
              return sendCloudError(res, 400, "unsupported_provider", "仅支持 Google 登录", "Only Google sign-in is supported");
            }
            for (const urlField of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"]) {
              if (parsed[urlField] !== undefined && !isSafeRelativePortalPath(parsed[urlField])) {
                return sendCloudError(res, 400, "invalid_callback_url", "非法的回调路径", `Invalid ${urlField}`);
              }
            }
          } catch {
            return sendCloudError(res, 400, "invalid_json", "请求体不是有效 JSON", "Invalid JSON body");
          }
        }
      }
      const webHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (lower === "host" || lower.startsWith("x-forwarded-") || lower === "forwarded" || lower === "x-real-ip") {
          continue;
        }
        if (Array.isArray(v)) {
          for (const item of v) webHeaders.append(k, item);
        } else {
          webHeaders.set(k, v);
        }
      }
      webHeaders.set("host", portalHost);

      const webReq = new Request(targetUrl, {
        method,
        headers: webHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
      });
      const webRes = await cloudAuth.handleBetterAuthRequest(webReq);
      webRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (
          lower === "set-cookie" ||
          lower === "access-control-allow-origin" ||
          lower === "access-control-allow-credentials" ||
          lower === "cache-control" ||
          lower === "pragma" ||
          lower === "referrer-policy" ||
          lower === "x-content-type-options" ||
          lower === "x-frame-options" ||
          lower === "content-length"
        ) {
          return;
        }
        res.setHeader(key, value);
      });
      applySensitiveHeaders(res);
      const setCookies = typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
      appendSetCookie(res, setCookies);
      res.statusCode = webRes.status;
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
      return true;
    }

    // ---- 3. 需主站登录的云端接口 ----
    if (method === "GET" && pathname === "/api/cloud/me") {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      const tenant = tenantRegistry.getTenantByOwner(sess.user.id);
      const hasDeletedTenant = !tenant && hasPriorTenantDeletion(db, sess.user.id);
      const cookies = parseCookies(req);
      const extraHeaders = {};
      if (cookies[PORTAL_CSRF_COOKIE] !== sess.csrfToken) {
        extraHeaders["Set-Cookie"] = cloudAuth.buildPortalCsrfCookie(sess.session.id);
      }
      return sendCloudJson(
        res,
        200,
        {
          ok: true,
          user: {
            id: sess.user.id,
            email: sess.user.email,
            name: sess.user.name || "",
            email_verified: Boolean(sess.user.emailVerified),
          },
          tenant: serializePublicTenant(tenant, tenantRegistry),
          has_deleted_tenant: hasDeletedTenant,
          reauthenticated: sess.reauthenticated,
          reauth_remaining_sec: sess.reauthRemainingSec,
          csrf_token: sess.csrfToken,
          signup_enabled: Boolean(signupEnabled),
          providers: cloudAuth.providers,
        },
        extraHeaders
      );
    }

    if (method === "POST" && pathname === "/api/cloud/logout") {
      const sess = await cloudAuth.getPortalSession(req);
      if (sess) {
        const csrfCheck = verifyOriginAndCsrf(req, {
          expectedOrigin: portalOrigin,
          expectedCsrfToken: sess.csrfToken,
        });
        if (!csrfCheck.ok) {
          return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
        }
      } else {
        const originCheck = verifyOrigin(req, [portalOrigin]);
        if (!originCheck.ok) {
          return sendCloudError(res, 403, originCheck.code, originCheck.message, originCheck.message_en);
        }
      }
      const out = await cloudAuth.signOutPortal(req);
      if (!out.ok) {
        return sendCloudError(
          res,
          out.status || 500,
          out.code || "logout_failed",
          out.message || "退出登录失败，请稍后重试",
          out.message_en || "Failed to sign out; please try again"
        );
      }
      return sendCloudJson(res, 200, { ok: true }, { "Set-Cookie": out.setCookies });
    }

    // ---- 4. 已登录用户近 5 分钟重新验证（邮箱 OTP） ----
    if (method === "POST" && pathname === "/api/cloud/reauth/otp/send") {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      const csrfCheck = verifyOriginAndCsrf(req, {
        expectedOrigin: portalOrigin,
        expectedCsrfToken: sess.csrfToken,
      });
      if (!csrfCheck.ok) {
        return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
      }
      const result = await cloudAuth.sendEmailOtp({ email: sess.user.email, ip: clientIp, locale });
      if (!result.ok) {
        const extraHeaders = result.retryAfterSec ? { "Retry-After": String(result.retryAfterSec) } : {};
        return sendCloudError(
          res,
          result.status,
          result.code,
          result.message,
          result.message_en,
          result.retryAfterSec ? { retry_after_sec: result.retryAfterSec } : {},
          extraHeaders
        );
      }
      return sendCloudJson(res, 200, {
        ok: true,
        expires_in_sec: result.expiresInSec,
        cooldown_sec: result.cooldownSec,
      });
    }

    if (method === "POST" && pathname === "/api/cloud/reauth/otp/verify") {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      const csrfCheck = verifyOriginAndCsrf(req, {
        expectedOrigin: portalOrigin,
        expectedCsrfToken: sess.csrfToken,
      });
      if (!csrfCheck.ok) {
        return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
      }
      const body = await readJsonOrFormBody(req);
      const result = await cloudAuth.verifyEmailOtp({
        email: sess.user.email,
        otp: body.otp,
        existingSession: sess,
      });
      if (!result.ok) {
        return sendCloudError(res, result.status, result.code, result.message, result.message_en);
      }
      return sendCloudJson(
        res,
        200,
        {
          ok: true,
          reauthenticated: true,
          csrf_token: result.csrfToken || sess.csrfToken,
        },
        { "Set-Cookie": result.setCookies }
      );
    }

    // ---- 5. 幂等开通个人中台 ----
    if (method === "POST" && pathname === "/api/cloud/tenant") {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      const csrfCheck = verifyOriginAndCsrf(req, {
        expectedOrigin: portalOrigin,
        expectedCsrfToken: sess.csrfToken,
      });
      if (!csrfCheck.ok) {
        return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
      }
      if (!sess.user.emailVerified) {
        return sendCloudError(res, 403, "email_not_verified", "请先验证邮箱后再开通中台", "Please verify your email before provisioning");
      }
      const existingBeforeProv = tenantRegistry.getTenantByOwner(sess.user.id);
      if (!existingBeforeProv) {
        // 满载时先拒新开户并带 Retry-After，保护已有热租户。
        if (typeof pool.consumeBudget === "function") {
          const budget = pool.consumeBudget("signup", { tenantId: sess.user.id, cost: 1 });
          if (!budget.allowed) {
            return sendCloudError(
              res,
              budget.status || 503,
              budget.code || "pool_overloaded_shed",
              "当前云端负载较高，暂时无法开通新中台，请稍后重试",
              "Cloud service is currently under high load; please retry provisioning shortly",
              { retry_after_sec: budget.retryAfterSec || 10 },
              { "Retry-After": String(budget.retryAfterSec || 10) }
            );
          }
        }
      }
      const resProv = await tenantRegistry.provisionForUser(sess.user.id);
      if (!resProv.ok && resProv.status === "signup_disabled") {
        return sendCloudError(
          res,
          403,
          "signup_disabled",
          "当前已暂停新开户，已有用户仍可正常使用",
          "New tenant provisioning is currently paused"
        );
      }
      if (!resProv.ok && resProv.status === "capacity_full") {
        return sendCloudError(
          res,
          503,
          "capacity_full",
          `当前云端容量暂满，请在 ${resProv.retryAfterSec} 秒后重试`,
          `Cloud capacity is temporarily full; please retry in ${resProv.retryAfterSec} seconds`,
          { retry_after_sec: resProv.retryAfterSec },
          { "Retry-After": String(resProv.retryAfterSec) }
        );
      }
      return sendCloudJson(res, 200, {
        ok: true,
        created: Boolean(resProv.created),
        tenant: serializePublicTenant(resProv.tenant, tenantRegistry),
      });
    }

    // ---- 6. 签发单次租户 SSO 票据 ----
    if (method === "POST" && pathname === "/api/cloud/sso") {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      const csrfCheck = verifyOriginAndCsrf(req, {
        expectedOrigin: portalOrigin,
        expectedCsrfToken: sess.csrfToken,
      });
      if (!csrfCheck.ok) {
        return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
      }
      const body = await readJsonOrFormBody(req);
      if (hasForbiddenRedirectKey(body)) {
        return sendCloudError(
          res,
          400,
          "invalid_redirect_param",
          "不允许指定任意跳转目标，请通过受信任续办流程发起",
          "Arbitrary redirect targets are not allowed"
        );
      }
      const issued = ssoService.issueTicket({
        userId: sess.user.id,
        tenantSlug: String(body.tenant_slug || body.slug || "").trim().toLowerCase(),
        nonce: String(body.nonce || "").trim(),
        continuationId: String(body.continuation_id || "").trim(),
      });
      if (!issued.ok) {
        return sendCloudError(res, issued.status, issued.code, issued.message, issued.message_en);
      }
      return sendCloudJson(res, 200, {
        ok: true,
        ticket: issued.ticket,
        tenant_slug: issued.tenant_slug,
        tenant_origin: issued.tenant_origin,
        consume_url: issued.consume_url,
        expires_in_sec: issued.expires_in_sec,
      });
    }

    // ---- 7. 数据导出与账号/租户删除（统一前置鉴权、Origin/CSRF、近 5 分钟重验，再委派 cloud/export.mjs） ----
    const isDataRoute =
      pathname === "/api/cloud/exports" ||
      pathname.startsWith("/api/cloud/exports/") ||
      pathname === "/api/cloud/delete";
    if (isDataRoute) {
      const sess = await cloudAuth.getPortalSession(req);
      if (!sess) {
        return sendCloudError(res, 401, "unauthorized", "请先登录云端账号", "Please sign in first");
      }
      if (WRITE_METHODS.has(method)) {
        const csrfCheck = verifyOriginAndCsrf(req, {
          expectedOrigin: portalOrigin,
          expectedCsrfToken: sess.csrfToken,
        });
        if (!csrfCheck.ok) {
          return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
        }
        if (!sess.reauthenticated) {
          return sendCloudError(
            res,
            403,
            "reauth_required",
            "该高敏操作需要近 5 分钟内重新验证身份，请先完成二次验证",
            "This action requires re-authentication within the last 5 minutes",
            { reauthenticated: false }
          );
        }
      }
      const tenant = tenantRegistry.getTenantByOwner(sess.user.id);
      if (!tenant) {
        return sendCloudError(res, 404, "tenant_not_found", "尚未开通个人中台", "No tenant hub provisioned yet");
      }
      if (method === "POST" && pathname === "/api/cloud/exports" && typeof pool.consumeBudget === "function") {
        const budget = pool.consumeBudget("export", { tenantId: tenant.id, cost: 1 });
        if (!budget.allowed) {
          return sendCloudError(
            res,
            budget.status || 503,
            budget.code || "pool_overloaded_shed",
            "当前导出队列繁忙或服务满载，请稍后重试",
            "Export queue is busy or service is overloaded; please retry shortly",
            { retry_after_sec: budget.retryAfterSec || 10 },
            { "Retry-After": String(budget.retryAfterSec || 10) }
          );
        }
      }
      const handleData = await resolveDataHandler();
      if (!handleData) {
        return sendCloudError(
          res,
          501,
          "data_service_not_available",
          "导出与删除服务模块尚未安装",
          "Export and deletion service is not available yet"
        );
      }
      const configDir = tenantRegistry.configDirFor(tenant);
      await handleData({
        req,
        res,
        db,
        tenant,
        pool,
        configDir,
        exportsDir,
        reauthenticated: Boolean(sess.reauthenticated),
        now,
      });
      if (method === "POST" && pathname === "/api/cloud/delete" && res.statusCode === 202) {
        sseTracker.disconnectTenant(tenant.id);
      }
      return true;
    }

    // ---- 8. 门户静态资源 ----
    if (method === "GET" && !pathname.startsWith("/api/")) {
      return servePortalStatic(req, res, pathname, { cspHeader: portalCsp });
    }

    return sendCloudError(res, 404, "not_found", "接口不存在", "Not found");
  }

  async function acquireTenantRuntime(tenant, acquireOpts = {}) {
    const acquired = await pool.acquire(tenant, acquireOpts);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      try {
        acquired.release?.();
      } catch {}
    };
    return { runtime: acquired.runtime, releaseOnce };
  }

  async function handleTenantRequest(req, res, url, hostInfo, { clientIp }) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const tenant = tenantRegistry.getTenantBySlug(hostInfo.slug);
    if (!tenant) {
      return sendCloudError(res, 404, "tenant_not_found", "中台不存在", "Tenant hub not found");
    }
    if (tenant.state === "suspended") {
      return sendCloudError(res, 403, "tenant_suspended", "该个人中台已被冻结", "This tenant hub is suspended");
    }
    if (tenant.state === "deleting" || tenant.state === "deleted") {
      return sendCloudError(res, 410, "tenant_deleted", "该个人中台正在删除或已注销", "This tenant hub has been deleted");
    }
    if (tenant.state === "provisioning") {
      return sendCloudError(
        res,
        503,
        "tenant_provisioning",
        "个人中台正在准备中，请稍后重试",
        "Tenant hub is still provisioning; please retry shortly",
        {},
        { "Retry-After": "3" }
      );
    }

    const tenantOrigin = tenantRegistry.tenantOriginFor(tenant);

    if (method === "GET" && pathname === "/_cloud/signed-out") {
      return sendTenantSignedOutPage(req, res, portalOrigin);
    }

    // ---- 1. 租户域统一登录入口：签浏览器随机 nonce 并跳转主站 ----
    if (method === "GET" && pathname === "/_cloud/login") {
      if (hasForbiddenRedirectKey(url.searchParams, { allowNext: true })) {
        return sendSsoError(
          req,
          res,
          400,
          "invalid_redirect_param",
          "拒绝任意跳转参数，请通过受信任入口重新登录",
          "Arbitrary redirect parameters are forbidden"
        );
      }
      let continuationId = String(url.searchParams.get("continuation_id") || "").trim();
      const rawNext = url.searchParams.get("next");
      if (rawNext !== null) {
        // 仅允许配对核对页固定内部路径 /_cloud/pair（可选规范 code），拒绝其他任意 next。
        const nextCheck = validateContinuationTarget(rawNext);
        if (!nextCheck.ok || nextCheck.kind !== "pair") {
          return sendSsoError(
            req,
            res,
            400,
            "invalid_redirect_param",
            "拒绝任意跳转参数，请通过受信任入口重新登录",
            "Arbitrary redirect parameters are forbidden"
          );
        }
        const createdCont = ssoService.createContinuation({ tenantId: tenant.id, rawTargetPath: nextCheck.targetPath });
        if (!createdCont.ok) {
          return sendSsoError(req, res, 400, "invalid_continuation", "无法创建续办记录", "Failed to create continuation");
        }
        continuationId = createdCont.id;
      }
      const started = ssoService.startTenantLogin({ tenant, continuationId });
      if (!started.ok) {
        return sendSsoError(req, res, started.status, started.code, started.message, started.message_en);
      }
      applySensitiveHeaders(res);
      appendSetCookie(res, started.nonceCookie);
      res.statusCode = 302;
      res.setHeader("Location", started.portalRedirectUrl);
      res.end();
      return true;
    }

    // ---- 2. 固定回调 POST /_cloud/sso/consume：核销单次票据、旋转会话、303 到干净 URL ----
    if (pathname === "/_cloud/sso/consume") {
      if (method !== "POST") {
        applySensitiveHeaders(res);
        res.setHeader("Allow", "POST");
        return sendCloudError(res, 405, "method_not_allowed", "仅支持 POST 核销登录票据", "Method not allowed");
      }
      if (hasForbiddenRedirectKey(url.searchParams)) {
        return sendSsoError(req, res, 400, "invalid_redirect_param", "拒绝任意跳转参数", "Arbitrary redirect parameters are forbidden");
      }
      // 强制校验来源必须为配置的主站 Origin（拒绝缺失、null、跨站或非主站 Origin）。
      const originCheck = verifyOrigin(req, [portalOrigin]);
      if (!originCheck.ok) {
        return sendSsoError(req, res, 403, originCheck.code, originCheck.message, originCheck.message_en);
      }
      const body = await readJsonOrFormBody(req);
      if (hasForbiddenRedirectKey(body)) {
        return sendSsoError(req, res, 400, "invalid_redirect_param", "拒绝任意跳转参数", "Arbitrary redirect parameters are forbidden");
      }
      const cookies = parseCookies(req);
      const consumed = ssoService.consumeTicket({
        tenant,
        ticket: body.ticket,
        nonceCookie: cookies[TENANT_SSO_NONCE_COOKIE] || "",
        oldSessionCookie: cookies[TENANT_SESSION_COOKIE] || "",
      });
      if (!consumed.ok) {
        return sendSsoError(req, res, consumed.status, consumed.code, consumed.message, consumed.message_en);
      }
      applySensitiveHeaders(res);
      appendSetCookie(res, consumed.setCookies);
      res.statusCode = 303;
      res.setHeader("Location", consumed.redirectPath);
      res.end();
      return true;
    }

    // ---- 3. 租户域单会话登出 ----
    if (method === "POST" && pathname === "/_cloud/logout") {
      const rec = ssoService.resolveTenantSessionRecord(req, tenant);
      if (rec) {
        const csrfCheck = verifyOriginAndCsrf(req, {
          expectedOrigin: tenantOrigin,
          expectedCsrfToken: rec.csrfToken,
          cookieCsrfToken: parseCookies(req)[TENANT_CSRF_COOKIE] || "",
        });
        if (!csrfCheck.ok) {
          return sendCloudError(res, 403, csrfCheck.code, csrfCheck.message, csrfCheck.message_en);
        }
      } else {
        const originCheck = verifyOrigin(req, [tenantOrigin]);
        if (!originCheck.ok) {
          return sendCloudError(res, 403, originCheck.code, originCheck.message, originCheck.message_en);
        }
      }
      const out = ssoService.revokeSingleTenantSession(req, tenant);
      return sendCloudJson(res, 200, { ok: true }, { "Set-Cookie": out.clearCookies });
    }

    // ---- 4. 动态加载并行模块 cloud/pair.mjs 处理 /_cloud/pair/* ----
    if (pathname === "/_cloud/pair" || pathname.startsWith("/_cloud/pair/")) {
      const handlePair = await resolvePairHandler();
      if (!handlePair) {
        return sendCloudError(
          res,
          501,
          "pair_not_available",
          "配对服务模块尚未安装",
          "Pairing service is not available yet"
        );
      }
      const ac = new AbortController();
      req.once("close", () => ac.abort());
      const { runtime, releaseOnce } = await acquireTenantRuntime(tenant, {
        purpose: "interactive",
        reason: "pair",
        touchActivity: true,
        ip: clientIp,
        signal: ac.signal,
      });
      res.once("finish", releaseOnce);
      res.once("close", releaseOnce);
      req.once("aborted", releaseOnce);
      try {
        await handlePair({
          req,
          res,
          db,
          tenant,
          runtime,
          resolveOwner: (r) => ssoService.resolveOwnerForTenant(r, tenant),
        });
      } catch (err) {
        releaseOnce();
        throw err;
      } finally {
        if (res.writableEnded || res.destroyed) releaseOnce();
      }
      return true;
    }

    // 保留 /_cloud/* 命名空间，未命中的子路径一律 404，不透传给核心 Hub。
    if (pathname === "/_cloud" || pathname.startsWith("/_cloud/")) {
      return sendCloudError(res, 404, "not_found", "云端接口不存在", "Cloud endpoint not found");
    }

    // ---- 5. 透传给单户 hosted Hub 运行时 ----
    const ac = new AbortController();
    const onReqClose = () => ac.abort();
    req.once("close", onReqClose);
    const acquireClass = classifyTenantAcquireOptions(req, url);
    let runtime;
    let releaseOnce;
    try {
      const acquired = await acquireTenantRuntime(tenant, {
        purpose: acquireClass.purpose,
        reason: acquireClass.reason,
        touchActivity: acquireClass.touchActivity,
        ip: clientIp,
        signal: ac.signal,
        cost: acquireClass.cost,
      });
      runtime = acquired.runtime;
      releaseOnce = acquired.releaseOnce;
    } finally {
      req.off("close", onReqClose);
    }

    let longPollEntry = null;
    const cleanupLongPoll = () => {
      if (longPollEntry) {
        activeLongPolls.delete(longPollEntry);
        longPollEntry = null;
      }
    };
    if (acquireClass.isLongLived) {
      longPollEntry = { req, res, abortController: ac };
      activeLongPolls.add(longPollEntry);
    }

    const onDone = () => {
      cleanupLongPoll();
      releaseOnce();
    };
    res.once("finish", onDone);
    res.once("close", onDone);
    req.once("aborted", onDone);

    if (method === "GET" && pathname === "/api/v1/events") {
      const sessionRec = ssoService.resolveTenantSessionRecord(req, tenant);
      sseTracker.track({ tenantId: tenant.id, sessionId: sessionRec?.sessionId || null, res });
    }

    try {
      await runtime.handleHttpRequest(req, res);
    } catch (err) {
      onDone();
      throw err;
    } finally {
      if (res.writableEnded || res.destroyed) onDone();
    }
    return true;
  }

  async function handleRequest(req, res) {
    if (closing) {
      return sendCloudError(
        res,
        503,
        "server_shutting_down",
        "服务正在优雅停机，请稍后重试",
        "Server is shutting down; please retry shortly",
        {},
        { Connection: "close", "Retry-After": "5" }
      );
    }

    try {
      const hostInfo = classifyCloudHost(req, {
        portalHost,
        tenantBaseDomain,
        protocol,
        trustProxy,
        trustedProxies,
      });
      if (!hostInfo.ok) {
        return sendCloudError(
          res,
          hostInfo.status,
          hostInfo.code,
          "未识别的访问域名或非法请求头",
          hostInfo.reason
        );
      }

      // 在任何鉴权或路由逻辑前提取可信客户端 IP，并重写规范 Host / 清理转发头。
      const clientIp = resolveClientIp(req, { trustProxy, trustedProxies });
      sanitizeForwardedRequestHeaders(req, hostInfo.host);

      const rawUrl = String(req.url || "/");
      if (rawUrl.includes("\0") || rawUrl.includes("\\")) {
        return sendCloudError(res, 400, "invalid_path", "非法请求路径", "Invalid request path");
      }
      let url;
      try {
        url = new URL(rawUrl, `${protocol}://${hostInfo.host}`);
      } catch {
        return sendCloudError(res, 400, "invalid_url", "无法解析请求 URL", "Malformed request URL");
      }

      if (hostInfo.kind === "portal") {
        await handlePortalRequest(req, res, url, { clientIp });
        return;
      }
      await handleTenantRequest(req, res, url, hostInfo, { clientIp });
    } catch (err) {
      const status = Number(err?.status || err?.statusCode) || 500;
      const code = String(err?.code || "internal_error");
      if (status >= 500) {
        logger?.error?.("[cloud-server] request error:", redactForLog({
          url: req?.url,
          method: req?.method,
          error: err,
        }));
      }
      if (!res.headersSent && !res.writableEnded) {
        const extraHeaders = err?.retryAfterSec ? { "Retry-After": String(err.retryAfterSec) } : {};
        sendCloudError(
          res,
          status,
          code,
          status >= 500 ? "云端服务内部错误" : String(err?.message || "请求失败"),
          status >= 500 ? "Internal cloud server error" : String(err?.message || "Request failed"),
          err?.retryAfterSec ? { retry_after_sec: err.retryAfterSec } : {},
          extraHeaders
        );
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res);
  });
  server.requestTimeout = 90_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  async function suspendTenant(tenantId, opts = {}) {
    sseTracker.disconnectTenant(tenantId);
    return tenantRegistry.suspendTenant(tenantId, { ...opts, pool });
  }

  async function listen(listenAddr = options.listen || envDefaults.listen) {
    const m = /^(.+):(\d+)$/.exec(String(listenAddr || "127.0.0.1:0").trim());
    const host = m ? m[1] : "127.0.0.1";
    const port = m ? Number(m[2]) : 0;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return {
      host: typeof addr === "object" && addr ? addr.address : host,
      port: typeof addr === "object" && addr ? addr.port : port,
    };
  }

  let closed = false;
  let closePromise = null;
  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (closed) return;
      closed = true;
      closing = true;

      if (maintenanceTimer) {
        clearInterval(maintenanceTimer);
        maintenanceTimer = null;
      }

      // 1. 停止接收新连接（不先阻塞等长连关闭）
      const serverClosed = new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });

      // 2. 立即断开全部 SSE 与长轮询连接，触发其释放 tenant-pool 引用
      sseTracker.disconnectAll();
      for (const entry of [...activeLongPolls]) {
        activeLongPolls.delete(entry);
        try {
          entry.abortController?.abort?.();
        } catch {}
        try {
          if (entry.res && !entry.res.writableEnded) entry.res.end();
        } catch {}
        try {
          if (entry.res && !entry.res.destroyed) entry.res.destroy();
        } catch {}
        try {
          if (entry.req && !entry.req.destroyed) entry.req.destroy();
        } catch {}
      }
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }

      // 3. 排空并关闭所有热租户运行时与唤醒索引
      try {
        await pool.stop();
      } catch (err) {
        logger?.warn?.("[cloud-server] pool.stop error:", redactForLog(err));
      }

      // 4. 清理残余保活连接，确保 HTTP server 确定性收尾
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy();
        } catch {}
      }
      await serverClosed;

      // 4.5 等待在途维护任务收敛后再关闭平台库，避免关闭竞态
      if (maintenancePromise) {
        try {
          await maintenancePromise;
        } catch {}
      }

      // 5. 关闭平台 SQLite 库
      if (ownsDb) {
        try {
          db.close();
        } catch {}
      }
    })();
    return closePromise;
  }

  return {
    server,
    db,
    auth: cloudAuth,
    tenantRegistry,
    ssoService,
    pool,
    rateLimiter,
    quotaCoordinator,
    sseTracker,
    config: {
      portalHost,
      tenantBaseDomain,
      portalOrigin,
      protocol,
      dataDir,
      tenantsDir,
      exportsDir,
      trustProxy,
      signupEnabled,
      autoUnload,
      allowOutbound,
      maxTenants,
      maxHot,
      idleTtlMs,
      maintenanceIntervalMs,
    },
    handleRequest,
    suspendTenant,
    runMaintenance,
    listen,
    close,
  };
}

// 作为独立进程启动（使用 realpath 比较，确保 systemd 经 current 符号链接启动能够可靠执行）
if (isMainModule(import.meta.url, process.argv[1])) {
  const cloud = await createCloudServer();
  const bound = await cloud.listen();
  console.log(
    `[a2a-hub-cloud] listening on http://${bound.host}:${bound.port} (portal=${cloud.config.portalOrigin}, base=*.${cloud.config.tenantBaseDomain}, signup=${cloud.config.signupEnabled ? 1 : 0}, autoUnload=${cloud.config.autoUnload ? 1 : 0})`
  );
  const shutdown = async () => {
    await cloud.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
