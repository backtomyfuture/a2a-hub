// 通用单 Hub 电脑短码配对 HTTP 路由与机主核对页（Issue #75 A1）。
// 公开接口（配对端无长期凭据）：
//   POST /api/v1/pair/start     { device_id, name, secret_hash } -> { pair_id, user_code, verification_url }
//   POST /api/v1/pair/exchange  { pair_id, secret }              -> { device_id, token }
// 机主独占接口（仅 owner）：
//   GET  /api/v1/pair/lookup?code=XXXX-XXXX
//   POST /api/v1/pair/confirm   { user_code }
//   POST /api/v1/pair/reject    { user_code }
// 机主核对网页：
//   GET  /pair[?code=XXXX-XXXX]

import crypto from "node:crypto";
import { timingSafeEqualStr } from "../../core/access.mjs";
import { buildLocaleCookieHeader, isEnLocale, normalizeLocale, resolveRequestLocale } from "../../core/i18n.mjs";
import { normalizeUserCode } from "../../core/pair.mjs";
import { SESSION_COOKIE_NAME, parseCookies, resolveRequestActor } from "../auth.mjs";
import { readRawBody, requireOwner, sendJson } from "./helpers.mjs";

const MAX_PAIR_BODY_BYTES = 16 * 1024;

const PAIR_SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
});

const PAIR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clientIpFromReq(req) {
  return String(req?.socket?.remoteAddress || "unknown").trim() || "unknown";
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function resolveHubOriginForPair(req, getHubUrl) {
  let configured = "";
  let configuredPath = "";
  let configuredLoopback = true;
  if (typeof getHubUrl === "function") {
    const raw = String(getHubUrl() || "").trim();
    if (raw) {
      try {
        const u = new URL(raw);
        if (u.protocol === "http:" || u.protocol === "https:") {
          configuredPath = u.pathname.replace(/\/+$/, "");
          configured = `${u.origin}${configuredPath}`;
          configuredLoopback = isLoopbackHost(u.hostname);
        }
      } catch {}
    }
  }
  if (configured && !configuredLoopback) return configured;

  const host = String(req?.headers?.host || "").trim();
  if (host) {
    const proto =
      req?.socket?.encrypted || String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase() === "https"
        ? "https"
        : "http";
    try {
      const u = new URL(`${proto}://${host}`);
      // 回环 AH_PUBLIC_URL 带子路径前缀时保留前缀，使 verification_url 指向反代子路径入口。
      if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}${configuredPath}`;
    } catch {}
  }
  return configured;
}

function allowedOriginsForReq(req, getHubUrl) {
  const origins = new Set();
  const primary = resolveHubOriginForPair(req, getHubUrl);
  if (primary) {
    try { origins.add(new URL(primary).origin); } catch {}
  }
  if (typeof getHubUrl === "function") {
    try { origins.add(new URL(String(getHubUrl() || "")).origin); } catch {}
  }
  const host = String(req?.headers?.host || "").trim();
  if (host) {
    for (const proto of ["http", "https"]) {
      try { origins.add(new URL(`${proto}://${host}`).origin); } catch {}
    }
  }
  return origins;
}

export function derivePairCsrfToken(secret, sessionKey) {
  const key = String(secret || "ah-pair-csrf");
  const msg = `pair-csrf:${String(sessionKey || "")}`;
  return `ah_csrf_${crypto.createHmac("sha256", key).update(msg, "utf8").digest("base64url")}`;
}

async function readPairPayload(req) {
  const buf = await readRawBody(req, MAX_PAIR_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  const ctype = String(req.headers?.["content-type"] || "").toLowerCase();
  if (ctype.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return { body: out, isForm: true };
  }
  if (!raw) return { body: {}, isForm: false };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("请求体必须是 JSON 对象");
      err.statusCode = 400;
      err.code = "invalid_body";
      throw err;
    }
    return { body: parsed, isForm: false };
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error("JSON 解析失败");
    parseErr.statusCode = 400;
    parseErr.code = "invalid_json";
    throw parseErr;
  }
}

function sendPairResult(res, result) {
  const headers = { ...PAIR_SECURITY_HEADERS, ...(result.headers || {}) };
  if (result.ok) {
    return sendJson(res, result.statusCode || 200, result.data, headers);
  }
  return sendJson(
    res,
    result.statusCode || 400,
    {
      ok: false,
      error: result.code || "error",
      message: result.message || "Request failed",
      ...(result.extra && typeof result.extra === "object" ? result.extra : {}),
    },
    headers
  );
}

function sendPairHtml(res, status, html, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return true;
  const buf = Buffer.from(String(html), "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buf.byteLength,
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    "Content-Security-Policy": PAIR_PAGE_CSP,
    ...PAIR_SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(buf);
  return true;
}

function checkCookieWriteCsrf(req, { actor, getHubUrl, serverSecret, curOwnerToken, isForm, body, locale }) {
  if (!actor?.viaCookie) return null;
  const en = isEnLocale(locale);
  const secFetchSite = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return {
      ok: false,
      statusCode: 403,
      code: "cross_site_forbidden",
      message: en ? "Cross-site request rejected" : "已拒绝跨站请求",
    };
  }
  const rawOrigin = String(req.headers?.origin || "").trim();
  const allowed = allowedOriginsForReq(req, getHubUrl);
  if (rawOrigin) {
    let parsedOrigin = "";
    try { parsedOrigin = new URL(rawOrigin).origin; } catch {}
    if (!parsedOrigin || !allowed.has(parsedOrigin)) {
      return {
        ok: false,
        statusCode: 403,
        code: "invalid_origin",
        message: en ? "Origin mismatch; request rejected" : "请求来源不匹配，已拒绝操作",
      };
    }
  } else if (isForm) {
    return {
      ok: false,
      statusCode: 403,
      code: "invalid_origin",
      message: en ? "Missing Origin header on form submission" : "表单提交缺少来源校验头，已拒绝操作",
    };
  }

  const cookies = parseCookies(req);
  const sessionKey = cookies[SESSION_COOKIE_NAME] || "";
  const expectedCsrf = derivePairCsrfToken(serverSecret || curOwnerToken || "ah-pair", sessionKey);
  const headerCsrf = String(req.headers?.["x-ah-csrf"] || "").trim();
  const formCsrf = String(body?.csrf_token || "").trim();
  const providedCsrf = headerCsrf || formCsrf;

  if (isForm && (!providedCsrf || !timingSafeEqualStr(providedCsrf, expectedCsrf))) {
    return {
      ok: false,
      statusCode: 403,
      code: "invalid_csrf",
      message: en ? "Invalid CSRF token; refresh and try again" : "安全校验令牌无效，请刷新页面重试",
    };
  }
  if (providedCsrf && !timingSafeEqualStr(providedCsrf, expectedCsrf)) {
    return {
      ok: false,
      statusCode: 403,
      code: "invalid_csrf",
      message: en ? "Invalid CSRF token; refresh and try again" : "安全校验令牌无效，请刷新页面重试",
    };
  }
  return null;
}

function formatPairHostDisplay(hubOrigin) {
  try {
    const u = new URL(hubOrigin);
    return `${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "a2a-hub";
  }
}

function getHubSubpath(hubOrigin) {
  try {
    return new URL(hubOrigin).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function renderPairLoginPage({ locale, hubOrigin, initialCode = "" }) {
  const en = isEnLocale(locale);
  const t = (zh, enTxt) => (en ? enTxt : zh);
  const nextLang = en ? "zh-CN" : "en";
  const langQuery = initialCode ? `?code=${encodeURIComponent(initialCode)}&lang=${nextLang}` : `?lang=${nextLang}`;
  const hostDisplay = formatPairHostDisplay(hubOrigin);
  const loginMessages = JSON.stringify({
    authFail: t("机主密钥不正确，请重试", "Invalid owner token; please try again"),
    routeFail: t(
      "登录接口路径不可用，请检查反向代理是否正确转发子路径",
      "Login endpoint unavailable; check that your reverse proxy forwards this subpath"
    ),
    httpFail: t("登录请求失败，请稍后重试", "Sign-in request failed; please try again later"),
    networkFail: t(
      "网络异常，无法连接登录接口，请检查网络或反向代理",
      "Network error while reaching the login endpoint; check connectivity or proxy config"
    ),
  });

  return `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(t("机主登录以核对配对 · a2a-hub", "Owner Sign-In for Pairing · a2a-hub"))}</title>
  <style>
    :root { color-scheme: light dark; --bg: #f6f7fb; --card: #fff; --text: #111827; --muted: #6b7280; --border: #e5e7eb; --primary: #4f46e5; --danger: #dc2626; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0f1117; --card: #181b24; --text: #f3f4f6; --muted: #9ca3af; --border: #2a2f3d; --primary: #6366f1; --danger: #f87171; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 440px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-shadow: 0 10px 30px rgba(0,0,0,.08); }
    .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; font-size: 12px; color: var(--muted); }
    .pill { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); }
    .lang { color: var(--primary); text-decoration: none; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    p { margin: 0 0 16px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: var(--text); font-size: 14px; margin-bottom: 12px; }
    button { width: 100%; padding: 10px 16px; border-radius: 8px; border: 0; cursor: pointer; font-size: 14px; font-weight: 600; background: var(--primary); color: #fff; }
    button:disabled { opacity: .55; cursor: not-allowed; }
    .err { margin-top: 12px; color: var(--danger); font-size: 13px; display: none; }
    .err.show { display: block; }
  </style>
</head>
<body>
  <main class="card" data-pair-login="1">
    <div class="top">
      <span class="pill">${escapeHtml(hostDisplay)}</span>
      <a class="lang" href="${langQuery}">${escapeHtml(en ? "中文" : "English")}</a>
    </div>
    <h1>${escapeHtml(t("请先以机主身份登录", "Sign in as Hub Owner"))}</h1>
    <p>${escapeHtml(t("输入机主密钥后即可继续核对并确认电脑配对短码。", "Enter your Hub owner token to review and confirm the device pairing code."))}</p>
    <form id="login-form" autocomplete="off">
      <input type="password" id="owner-token" name="token" placeholder="${escapeHtml(t("机主密钥 (AH_API_TOKEN)", "Owner token (AH_API_TOKEN)"))}" required />
      <button type="submit" id="login-btn">${escapeHtml(t("登录并继续", "Sign In & Continue"))}</button>
    </form>
    <div id="login-err" class="err" role="alert"></div>
  </main>
  <script>
  (() => {
    const form = document.getElementById("login-form");
    const input = document.getElementById("owner-token");
    const btn = document.getElementById("login-btn");
    const errEl = document.getElementById("login-err");
    const M = ${loginMessages};
    const rawBase = location.pathname.replace(/\\/pair\\/?$/, "").replace(/\\/+$/, "");
    const basePath = rawBase.startsWith("/") ? rawBase.replace(/^\\/+/, "/") : "";
    const apiUrl = (rel) => basePath + rel;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.classList.remove("show");
      btn.disabled = true;
      try {
        const resp = await fetch(apiUrl("/api/v1/auth/login"), {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ token: input.value.trim() })
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          if (resp.status === 401 || resp.status === 403) {
            errEl.textContent = data.message || M.authFail;
          } else if ((resp.status === 404 || resp.status === 405) && !data.error) {
            errEl.textContent = M.routeFail + " (HTTP " + resp.status + ")";
          } else {
            errEl.textContent = data.message || (M.httpFail + " (HTTP " + resp.status + ")");
          }
          errEl.classList.add("show");
          return;
        }
        location.reload();
      } catch {
        errEl.textContent = M.networkFail;
        errEl.classList.add("show");
      } finally {
        btn.disabled = false;
      }
    });
  })();
  </script>
</body>
</html>`;
}

function renderPairVerificationPage({ locale, hubOrigin, csrfToken, initialCode = "" }) {
  const en = isEnLocale(locale);
  const t = (zh, enTxt) => (en ? enTxt : zh);
  const nextLang = en ? "zh-CN" : "en";
  const langQuery = initialCode ? `?code=${encodeURIComponent(initialCode)}&lang=${nextLang}` : `?lang=${nextLang}`;
  const hostDisplay = formatPairHostDisplay(hubOrigin);
  const hubSubpath = getHubSubpath(hubOrigin);
  const subpathConsoleNote = t(
    "控制台本身仍需根路径部署；子路径反代仅支持 CLI/API 与本独立核对页。",
    "The web console requires root-path deployment; subpath proxying only supports CLI/API and this verification page."
  );

  const i18nPayload = JSON.stringify({
    en,
    lookupEmpty: t(
      "请输入电脑终端显示的 8 位配对短码（如 ABCD-EFGH）",
      "Enter the 8-character pairing code shown in your terminal (e.g. ABCD-EFGH)."
    ),
    confirmedTitle: t("已确认电脑配对", "Device Pairing Confirmed"),
    confirmedBody: t(
      "本页面不会展示任何长期凭据。请回到你的电脑终端，客户端会在几秒内单次兑换凭据并写入独立配置目录（默认零工具）。",
      "No long-term credentials are displayed on this page. Return to your computer terminal; the client will redeem its credential once into an isolated config directory with zero enabled tools."
    ),
    rejectedTitle: t("已拒绝本次配对请求", "Pairing Request Rejected"),
    rejectedBody: t(
      "发起配对的电脑将无法兑换凭据。如非本人操作，无需其他处理。",
      "The requesting computer will not receive any credentials. No further action is required."
    ),
    labelHub: t("目标中台", "Target Hub"),
    labelDeviceId: t("设备 ID", "Device ID"),
    labelName: t("显示名称", "Display Name"),
    labelPlatform: t("系统环境", "Platform / OS"),
    labelCaps: t("客户端信息", "Client Details"),
    labelExpiry: t("过期时间", "Expires At"),
    zeroToolsNote: t(
      "安全说明：新配对电脑采用独立配置且默认零工具，不会覆盖已有配置，也不会自动启用本机 CLI。",
      "Security note: Newly paired computers use an isolated config with zero enabled tools by default; existing configs are untouched and no local CLI is auto-enabled."
    ),
    replaceNote: t("此设备 ID 已存在。确认重新绑定将使旧凭据失效，请仔细核对设备。", "This device ID already exists. Confirming will replace its credential; check the device carefully."),
    replaceConfirm: t("确认重新绑定此设备并使旧凭据失效？", "Replace the existing device credential?"),
    errGeneric: t("操作失败，请核对短码或刷新后重试。", "Action failed. Check the code or refresh and try again."),
    routeErr: t(
      "配对接口路径不可用，请检查反向代理是否正确转发子路径",
      "Pairing endpoint unavailable; check that your reverse proxy forwards this subpath"
    ),
    httpErr: t("请求失败，请稍后重试。", "Request failed; please try again later."),
    networkErr: t(
      "网络异常，无法连接配对接口，请检查网络或反向代理。",
      "Network error while reaching the pairing endpoint; check connectivity or proxy config."
    ),
    subpathConsoleNote,
  });

  return `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(t("核对电脑配对短码 · a2a-hub", "Verify Device Pairing Code · a2a-hub"))}</title>
  <style>
    :root { color-scheme: light dark; --bg: #f6f7fb; --card: #ffffff; --text: #111827; --muted: #6b7280; --border: #e5e7eb; --primary: #4f46e5; --primary-hover: #4338ca; --danger: #dc2626; --info-bg: #eff6ff; --info-text: #1e40af; --ok-bg: #ecfdf5; --ok-text: #065f46; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0f1117; --card: #181b24; --text: #f3f4f6; --muted: #9ca3af; --border: #2a2f3d; --primary: #6366f1; --primary-hover: #818cf8; --danger: #f87171; --info-bg: #172554; --info-text: #bfdbfe; --ok-bg: #064e3b; --ok-text: #a7f3d0; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-shadow: 0 10px 30px rgba(0,0,0,.08); }
    .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; font-size: 12px; color: var(--muted); }
    .pill { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); }
    .lang { color: var(--primary); text-decoration: none; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    .row { display: flex; gap: 8px; align-items: center; }
    input[type="text"] { flex: 1; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: var(--text); font-size: 16px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
    button { padding: 10px 16px; border-radius: 8px; border: 1px solid var(--border); cursor: pointer; font-size: 14px; font-weight: 500; background: transparent; color: var(--text); }
    button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
    button.primary:hover { background: var(--primary-hover); }
    button.danger { color: var(--danger); border-color: var(--danger); }
    button:disabled { opacity: .55; cursor: not-allowed; }
    .msg { margin-top: 14px; padding: 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; display: none; }
    .msg.show { display: block; }
    .msg.err { border: 1px solid var(--danger); color: var(--danger); }
    .msg.info { background: var(--info-bg); color: var(--info-text); display: block; }
    .msg.ok { background: var(--ok-bg); color: var(--ok-text); }
    .details { margin-top: 16px; border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: none; }
    .details.show { display: block; }
    dl { margin: 0; display: grid; grid-template-columns: 110px 1fr; row-gap: 8px; column-gap: 10px; font-size: 13px; }
    dt { color: var(--muted); }
    dd { margin: 0; word-break: break-word; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .actions { margin-top: 16px; display: flex; gap: 10px; justify-content: flex-end; }
    .footer-link { margin-top: 16px; font-size: 12px; text-align: center; }
    .footer-link a { color: var(--muted); text-decoration: none; }
    .footer-link a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card" data-pair-page="1">
    <div class="top">
      <span class="pill">${escapeHtml(hostDisplay)}</span>
      <a class="lang" href="${langQuery}">${escapeHtml(en ? "中文" : "English")}</a>
    </div>
    <h1>${escapeHtml(t("核对电脑配对短码", "Verify Device Pairing Code"))}</h1>
    <p>${escapeHtml(t("请核对下方设备 ID 与名称。确认后仅原电脑可单次兑换凭据，本页面不会显示任何密钥。", "Verify the computer ID and name below. Only the initiating computer can exchange credentials once; no token is displayed here."))}</p>

    <form id="pair-lookup-form" class="row" autocomplete="off">
      <input type="text" id="pair-code-input" name="code" value="${escapeHtml(initialCode)}" placeholder="ABCD-EFGH" maxlength="12" aria-label="${escapeHtml(t("配对短码", "Pairing code"))}" required />
      <button type="submit" class="primary" id="pair-lookup-btn">${escapeHtml(t("核对", "Look up"))}</button>
    </form>

    <div id="pair-error" class="msg err" role="alert"></div>
    <div id="pair-result" class="msg ok" role="status"></div>

    <section id="pair-details" class="details" aria-live="polite">
      <dl id="pair-dl"></dl>
      <div id="pair-note" class="msg info"></div>
      <div class="actions">
        <button type="button" class="danger" id="pair-reject-btn">${escapeHtml(t("拒绝", "Reject"))}</button>
        <button type="button" class="primary" id="pair-confirm-btn">${escapeHtml(t("确认配对", "Confirm Pairing"))}</button>
      </div>
    </section>

    <div class="footer-link" id="pair-footer">${
      hubSubpath
        ? `<span>${escapeHtml(subpathConsoleNote)}</span>`
        : `<a href="/">${escapeHtml(t("返回控制台首页", "Back to Console"))}</a>`
    }</div>
  </main>

  <script>
  (() => {
    const CSRF = ${JSON.stringify(String(csrfToken || ""))};
    const T = ${i18nPayload};
    const rawBase = location.pathname.replace(/\\/pair\\/?$/, "").replace(/\\/+$/, "");
    const basePath = rawBase.startsWith("/") ? rawBase.replace(/^\\/+/, "/") : "";
    const apiUrl = (rel) => basePath + rel;
    const footerEl = document.getElementById("pair-footer");
    if (basePath && footerEl) {
      footerEl.textContent = T.subpathConsoleNote;
    }
    const form = document.getElementById("pair-lookup-form");
    const input = document.getElementById("pair-code-input");
    const lookupBtn = document.getElementById("pair-lookup-btn");
    const errEl = document.getElementById("pair-error");
    const resEl = document.getElementById("pair-result");
    const detailsEl = document.getElementById("pair-details");
    const dlEl = document.getElementById("pair-dl");
    const noteEl = document.getElementById("pair-note");
    const confirmBtn = document.getElementById("pair-confirm-btn");
    const rejectBtn = document.getElementById("pair-reject-btn");
    let currentPair = null;

    function showErr(msg) {
      errEl.textContent = msg || T.errGeneric;
      errEl.classList.add("show");
      resEl.classList.remove("show");
    }
    function clearMsg() {
      errEl.classList.remove("show");
      resEl.classList.remove("show");
    }
    function addRow(label, value, mono) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      if (mono) dd.className = "mono";
      dd.textContent = value;
      dlEl.appendChild(dt);
      dlEl.appendChild(dd);
    }
    function renderDetails(pair) {
      currentPair = pair;
      dlEl.innerHTML = "";
      addRow(T.labelHub, location.host + basePath, true);
      addRow(T.labelDeviceId, pair.device_id, true);
      addRow(T.labelName, pair.name || pair.device_id, false);
      addRow(T.labelPlatform, [pair.platform, pair.os_info].filter(Boolean).join(" · ") || "-", true);
      const caps = pair.capabilities || {};
      const capParts = [caps.cli_version ? "CLI v" + caps.cli_version : "", caps.platform || "", caps.arch || ""].filter(Boolean);
      if (capParts.length) addRow(T.labelCaps, capParts.join(" · "), true);
      if (pair.expires_at) addRow(T.labelExpiry, new Date(pair.expires_at).toLocaleTimeString(), true);
      noteEl.textContent = pair.existing_device
        ? T.replaceNote
        : T.zeroToolsNote;
      detailsEl.classList.add("show");
    }

    async function doLookup(rawCode) {
      const code = String(rawCode || "").trim();
      if (!code) { showErr(T.lookupEmpty); return; }
      clearMsg();
      detailsEl.classList.remove("show");
      currentPair = null;
      lookupBtn.disabled = true;
      try {
        const resp = await fetch(apiUrl("/api/v1/pair/lookup?code=" + encodeURIComponent(code)), {
          credentials: "same-origin",
          headers: { Accept: "application/json" }
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          if ((resp.status === 404 || resp.status === 405) && !data.error) {
            showErr(T.routeErr + " (HTTP " + resp.status + ")");
          } else {
            showErr(data.message || (T.httpErr + " (HTTP " + resp.status + ")"));
          }
          return;
        }
        renderDetails(data.pair);
      } catch {
        showErr(T.networkErr);
      } finally {
        lookupBtn.disabled = false;
      }
    }

    async function doDecide(endpoint, isReject) {
      if (!currentPair) return;
      clearMsg();
      if (!isReject && currentPair.existing_device && !window.confirm(T.replaceConfirm)) return;
      confirmBtn.disabled = true;
      rejectBtn.disabled = true;
      try {
        const resp = await fetch(apiUrl(endpoint), {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-AH-CSRF": CSRF
          },
          body: JSON.stringify({
            user_code: currentPair.user_code,
            pair_id: currentPair.pair_id,
            expected_device_id: currentPair.device_id,
            ...(!isReject && currentPair.existing_device ? { replace_existing: true } : {})
          })
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          if ((resp.status === 404 || resp.status === 405) && !data.error) {
            showErr(T.routeErr + " (HTTP " + resp.status + ")");
          } else {
            showErr(data.message || (T.httpErr + " (HTTP " + resp.status + ")"));
          }
          return;
        }
        detailsEl.classList.remove("show");
        currentPair = null;
        resEl.innerHTML = "";
        const strong = document.createElement("strong");
        strong.textContent = isReject ? T.rejectedTitle : T.confirmedTitle;
        const br = document.createElement("br");
        const span = document.createElement("span");
        span.textContent = isReject ? T.rejectedBody : T.confirmedBody;
        resEl.appendChild(strong);
        resEl.appendChild(br);
        resEl.appendChild(span);
        resEl.classList.add("show");
      } catch {
        showErr(T.networkErr);
      } finally {
        confirmBtn.disabled = false;
        rejectBtn.disabled = false;
      }
    }

    form.addEventListener("submit", (e) => { e.preventDefault(); void doLookup(input.value); });
    confirmBtn.addEventListener("click", () => void doDecide("/api/v1/pair/confirm", false));
    rejectBtn.addEventListener("click", () => void doDecide("/api/v1/pair/reject", true));
    if (input.value && input.value.trim()) void doLookup(input.value);
  })();
  </script>
</body>
</html>`;
}

export async function handlePairPageRequest(ctx) {
  const { req, res, url, method, pathname, store, pairService, serverSecret, curOwnerToken, getHubUrl, configDir, env, processEnv } = ctx;
  if (method !== "GET" || (pathname !== "/pair" && pathname !== "/pair/")) {
    return false;
  }
  const explicitQueryLang = normalizeLocale(url?.searchParams?.get("lang"));
  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
  const en = isEnLocale(locale);
  const extraHeaders = explicitQueryLang ? { "Set-Cookie": buildLocaleCookieHeader(req, explicitQueryLang) } : {};

  if (pairService && !pairService.isEnabled()) {
    const accept = String(req.headers?.accept || "");
    const msg = en ? "Device pairing is currently disabled on this hub." : "当前中台已关闭电脑短码配对。";
    if (accept.includes("application/json") && !accept.includes("text/html")) {
      return sendJson(
        res,
        403,
        { ok: false, error: "pairing_disabled", message: msg },
        { ...PAIR_SECURITY_HEADERS, ...extraHeaders }
      );
    }
    const title = en ? "Pairing Disabled · a2a-hub" : "配对已关闭 · a2a-hub";
    const heading = en ? "Device Pairing Disabled" : "设备配对已关闭";
    const html = `<!doctype html><html lang="${en ? "en" : "zh-CN"}"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" /><title>${escapeHtml(title)}</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f6f7fb;color:#111827;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}.card{max-width:440px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px}h1{margin:0 0 8px;font-size:20px}p{margin:0;color:#6b7280;font-size:14px;line-height:1.5}</style></head><body><main class="card" data-pair-disabled="1"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(msg)}</p></main></body></html>`;
    return sendPairHtml(res, 403, html, extraHeaders);
  }

  const hubOrigin = resolveHubOriginForPair(req, getHubUrl);
  const initialCode = normalizeUserCode(url?.searchParams?.get("code") || "");

  const actor = resolveRequestActor(req, {
    ownerToken: curOwnerToken,
    store,
    serverSecret,
  });

  if (!actor.authenticated || actor.kind !== "owner") {
    const accept = String(req.headers?.accept || "");
    if (accept.includes("application/json") && !accept.includes("text/html")) {
      return sendJson(
        res,
        401,
        {
          ok: false,
          error: "unauthorized",
          message: isEnLocale(locale) ? "Owner authentication required" : "请先以机主身份登录",
        },
        { ...PAIR_SECURITY_HEADERS, ...extraHeaders }
      );
    }
    return sendPairHtml(
      res,
      200,
      renderPairLoginPage({ locale, hubOrigin, initialCode }),
      extraHeaders
    );
  }

  const cookies = parseCookies(req);
  const sessionKey = cookies[SESSION_COOKIE_NAME] || "bearer";
  const csrfToken = derivePairCsrfToken(serverSecret || curOwnerToken || "ah-pair", sessionKey);
  return sendPairHtml(
    res,
    200,
    renderPairVerificationPage({ locale, hubOrigin, csrfToken, initialCode }),
    extraHeaders
  );
}

export async function handlePublicPairRoutes(ctx) {
  const { req, res, url, method, pathname, pairService, getHubUrl, configDir, env, processEnv } = ctx;
  if (!pairService) return false;
  if (method !== "POST" || (pathname !== "/api/v1/pair/start" && pathname !== "/api/v1/pair/exchange")) {
    return false;
  }

  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
  const ip = clientIpFromReq(req);
  const hubOrigin = resolveHubOriginForPair(req, getHubUrl);

  let parsed;
  try {
    parsed = await readPairPayload(req);
  } catch (err) {
    return sendPairResult(res, {
      ok: false,
      statusCode: err.statusCode || 400,
      code: err.code || "invalid_body",
      message: err.message || "Invalid request body",
    });
  }

  if (pathname === "/api/v1/pair/start") {
    const result = pairService.start(parsed.body, { ip, hubOrigin, locale });
    return sendPairResult(res, result);
  }

  if (pathname === "/api/v1/pair/exchange") {
    const result = pairService.exchange(parsed.body, { ip, hubOrigin, locale });
    return sendPairResult(res, result);
  }

  return false;
}

export async function handleOwnerPairRoutes(ctx) {
  const { req, res, url, method, pathname, actor, pairService, getHubUrl, serverSecret, curOwnerToken, configDir, env, processEnv } = ctx;
  if (!pairService) return false;
  const isLookup = method === "GET" && pathname === "/api/v1/pair/lookup";
  const isConfirm = method === "POST" && pathname === "/api/v1/pair/confirm";
  const isReject = method === "POST" && pathname === "/api/v1/pair/reject";
  if (!isLookup && !isConfirm && !isReject) return false;

  if (!requireOwner(res, actor)) return true;

  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
  const ip = clientIpFromReq(req);

  if (isLookup) {
    const code = url?.searchParams?.get("code") || url?.searchParams?.get("user_code") || "";
    const result = pairService.lookup({ user_code: code, ip, locale });
    return sendPairResult(res, result);
  }

  let parsed;
  try {
    parsed = await readPairPayload(req);
  } catch (err) {
    return sendPairResult(res, {
      ok: false,
      statusCode: err.statusCode || 400,
      code: err.code || "invalid_body",
      message: err.message || "Invalid request body",
    });
  }

  const csrfErr = checkCookieWriteCsrf(req, {
    actor,
    getHubUrl,
    serverSecret,
    curOwnerToken,
    isForm: parsed.isForm,
    body: parsed.body,
    locale,
  });
  if (csrfErr) {
    return sendPairResult(res, csrfErr);
  }

  const body = parsed.body || {};
  const decideArgs = {
    user_code: body.user_code ?? body.code ?? "",
    pair_id: body.pair_id ?? "",
    expected_device_id: body.expected_device_id,
    replace_existing: body.replace_existing,
    decidedBy: actor.id || "owner",
    ip,
    locale,
  };

  const result = isConfirm ? pairService.confirm(decideArgs) : pairService.reject(decideArgs);
  return sendPairResult(res, result);
}
