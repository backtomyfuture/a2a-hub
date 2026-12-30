// MCP OAuth 2.1 + PKCE 发现端点与授权/令牌/撤销路由（零外部依赖、零 JS 同意页）。
// 安全红线：
// 1. /oauth/authorize 绝不开放 CORS，强制零 JS CSP、X-Frame-Options: DENY 与一次性 CSRF 校验。
// 2. client_id 或 redirect_uri 非法时绝不 302 重定向，直接返回 400 HTML 错误页。
// 3. 绝不允许将 OAuth 授权绑定到 owner 或 device-worker。

import {
  buildLocaleCookieHeader,
  isEnLocale,
  normalizeLocale,
  resolveRequestLocale,
} from "../../core/i18n.mjs";
import { isOAuthPath, parseOAuthDiscoveryPath, parseOAuthResource } from "../../core/mcp-path.mjs";
import {
  isLoopbackRemoteAddress,
  isValidCodeChallenge,
  matchRegisteredRedirectUri,
  normalizeOAuthScope,
  resolveOAuthOrigin,
  sanitizeDisplayText,
} from "../../core/oauth.mjs";
import {
  buildSetSessionCookieHeader,
  createSessionCookieValue,
  parseCookies,
  resolveRequestActorAsync,
  timingSafeEqualStr,
} from "../auth.mjs";
import { MAX_JSON_BODY_BYTES, readRawBody, sendError, sendJson } from "./helpers.mjs";

const CSRF_COOKIE_NAME = "ah_oauth_csrf";
const MAX_FORM_BYTES = 64 * 1024;

const OAUTH_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "600",
};

function escapeHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildAuthorizeLangSwitchHref(oauthParams, targetLang) {
  const qs = new URLSearchParams();
  for (const k of [
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "scope",
    "resource",
    "state",
  ]) {
    const v = oauthParams?.[k];
    if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
  }
  qs.set("lang", targetLang);
  return `/oauth/authorize?${qs.toString()}`;
}

function sendHtmlPage(res, status, title, inner, extraHeaders = {}, { locale = "zh-CN", langSwitchHref = "" } = {}) {
  if (res.writableEnded || res.destroyed) return true;
  const en = isEnLocale(locale);
  const switchLabel = en ? "中文" : "English";
  const topRow = langSwitchHref
    ? `<div class="top-row"><span class="brand">a2a-hub</span><a class="lang-link" href="${escapeHtml(langSwitchHref)}">${escapeHtml(switchLabel)}</a></div>`
    : "";
  const html = `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(title)} · a2a-hub</title>
<style>
body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#f4f5f7;color:#1f2329}
main{max-width:560px;margin:0 auto;padding:24px 16px}
.card{background:#fff;border-radius:12px;padding:22px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.top-row{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;font-size:12px;color:#646a73}
.brand{font-weight:600;color:#1f2329}
.lang-link{color:#1456f0;text-decoration:none;border:1px solid #dcdfe6;border-radius:6px;padding:2px 8px;font-size:12px}
.lang-link:hover{background:#f4f5f7}
h1{font-size:19px;margin:0 0 12px}
h2{font-size:14px;margin:16px 0 8px;color:#3c424d}
.banner{background:#eef3fe;border:1px solid #c9dbff;color:#1b46a8;border-radius:8px;padding:10px 12px;margin:12px 0;font-size:13px;word-break:break-all}
.banner-uri{font-size:12px;color:#4e5969;margin-top:4px;word-break:break-all}
.err{background:#fbe9eb;border:1px solid #f5c2c7;color:#b42318;border-radius:8px;padding:10px 12px;margin:12px 0;font-size:13px}
.opt{display:block;border:1px solid #dcdfe6;border-radius:10px;padding:10px 12px;margin:8px 0;cursor:pointer}
.opt-head{display:flex;align-items:center;gap:8px;font-weight:600}
.opt-meta{color:#646a73;font-size:13px;margin:4px 0 0 24px}
.badge{display:inline-block;font-size:11px;padding:1px 6px;border-radius:999px;background:#f0f2f5;color:#4e5969;font-weight:500}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;border:1px solid #d0d3d6;border-radius:8px;padding:9px 10px;font:inherit;margin-top:6px}
.row{display:flex;gap:10px;margin-top:18px}
button{flex:1;border:0;border-radius:8px;padding:12px;font:inherit;font-weight:600;cursor:pointer}
.ok{background:#1456f0;color:#fff}.no{background:#fbe9eb;color:#d83931}
.muted{color:#8f959e;font-size:12px;margin-top:12px}
</style></head>
<body><main><div class="card">${topRow}${inner}</div></main></body></html>`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    // 不设置 form-action 'self'：Chromium/Safari 按 CSP3 会将 form-action 套用到表单提交后的 302 跳转目标，
    // 导致 POST /oauth/authorize 返回 302 跳回第三方 redirect_uri（如 https://grok.com 或 cursor://）时被静默拦截。
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(html);
  return true;
}

function sendHtmlError(res, status, title, message, extraHeaders = {}, locale = "zh-CN") {
  const en = isEnLocale(locale);
  const closeMsg = en
    ? "Please close this page or check your client configuration."
    : "请关闭此页面，或检查发起授权的客户端配置。";
  return sendHtmlPage(
    res,
    status,
    title,
    `<h1>${escapeHtml(title)}</h1><div class="err">${escapeHtml(message)}</div><p class="muted">${escapeHtml(closeMsg)}</p>`,
    extraHeaders,
    { locale }
  );
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) return false;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function buildCsrfCookieHeader(req, tokenValue, { forceSecure = false } = {}) {
  const parts = [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(tokenValue)}`,
    "Path=/oauth/authorize",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=900",
  ];
  if (forceSecure || isHttpsRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function extractBasicClientId(req) {
  const auth = String(req.headers.authorization || "").trim();
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth);
  if (!m) return "";
  try {
    const decoded = Buffer.from(m[1], "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    const rawId = idx >= 0 ? decoded.slice(0, idx) : decoded;
    return decodeURIComponent(rawId).trim();
  } catch {
    return "";
  }
}

function sendOAuthOptions(res, allowMethods) {
  if (res.writableEnded || res.destroyed) return true;
  res.writeHead(204, {
    ...OAUTH_CORS_HEADERS,
    "Access-Control-Allow-Methods": allowMethods,
    "Cache-Control": "no-store",
  });
  res.end();
  return true;
}

function sendOAuthError(res, status, error, description) {
  return sendJson(
    res,
    status,
    {
      error,
      error_description: description,
    },
    OAUTH_CORS_HEADERS
  );
}

async function readOAuthParamsBody(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  if (ct.includes("application/json")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const err = new Error("JSON 解析失败");
      err.statusCode = 400;
      throw err;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("请求体必须是 JSON 对象");
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  }
  const sp = new URLSearchParams(raw);
  const out = Object.fromEntries(sp);
  if (sp.getAll("resource").length > 1) out.resource = sp.getAll("resource");
  return out;
}

async function readFormParams(req) {
  const buf = await readRawBody(req, MAX_FORM_BYTES);
  return new URLSearchParams(buf.toString("utf8"));
}

function redirectWithOAuthParams(res, redirectUri, params = {}, extraSetCookies = []) {
  const target = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      target.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Location: target.toString(),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  };
  if (extraSetCookies.length === 1) {
    headers["Set-Cookie"] = extraSetCookies[0];
  } else if (extraSetCookies.length > 1) {
    headers["Set-Cookie"] = extraSetCookies;
  }
  res.writeHead(302, headers);
  res.end();
  return true;
}

function formatRedirectDestination(redirectUri) {
  try {
    const u = new URL(redirectUri);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.origin;
    }
    return u.host ? `${u.protocol}//${u.host}` : `${u.protocol}...`;
  } catch {
    return redirectUri;
  }
}

function agentRoleExplain(agent, locale = "zh-CN") {
  const en = isEnLocale(locale);
  if (agent.role === "leader") {
    return en
      ? {
          roleLabel: "Leader",
          permLabel: "Can view all threads, dispatch tasks to other agents, inspect results, and update its own card (cannot approve high-risk actions or change hub settings).",
        }
      : {
          roleLabel: "总管 (Leader)",
          permLabel: "可查看全部线程、向其他助手派发任务、查看结果与维护自身名片（不能审批放行或修改系统设置）",
        };
  }
  return en
    ? {
        roleLabel: "Worker",
        permLabel: "Can claim and execute tasks assigned to itself, and upload or read task attachments (cannot dispatch tasks or view other agents' tasks).",
      }
    : {
        roleLabel: "执行助手 (Worker)",
        permLabel: "可认领并处理分配给自己的任务、上传与读取任务附件（不能派单或查看他人任务）",
      };
}

function buildHiddenOAuthInputs(csrfToken, oauthParams, locale = "zh-CN") {
  return [
    ["csrf_token", csrfToken],
    ["lang", locale],
    ["client_id", oauthParams.client_id],
    ["redirect_uri", oauthParams.redirect_uri],
    ["response_type", oauthParams.response_type],
    ["code_challenge", oauthParams.code_challenge],
    ["code_challenge_method", oauthParams.code_challenge_method],
    ["scope", oauthParams.scope],
    ["resource", oauthParams.resource],
    ["state", oauthParams.state],
  ]
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join("\n");
}

function buildCallbackBannerHtml(redirectHost, redirectUri, locale = "zh-CN") {
  if (isEnLocale(locale)) {
    return `<div class="banner">After authorization, you will be redirected to: <strong>${escapeHtml(redirectHost)}</strong><div class="banner-uri">Callback URL: ${escapeHtml(redirectUri)}</div>Please verify this matches the client you are connecting.</div>`;
  }
  return `<div class="banner">授权完成后将跳回目标：<strong>${escapeHtml(redirectHost)}</strong><div class="banner-uri">完整回调地址：${escapeHtml(redirectUri)}</div>请确认该回调地址与你正在使用的客户端一致。</div>`;
}

function resolveLockedAgent(store, agentId, locale = "zh-CN") {
  const en = isEnLocale(locale);
  const ag = agentId ? store.getAgent(agentId) : null;
  if (!ag) {
    return {
      ok: false,
      status: 404,
      title: en ? "Agent not found" : "助手不存在",
      message: en
        ? "The agent referenced by this dedicated connection URL is not registered on this hub."
        : "此专属连接地址对应的助手尚未在中台注册。",
    };
  }
  if (ag.kind === "device-worker" || ag.kind === "controller") {
    return {
      ok: false,
      status: 403,
      title: en ? "Forbidden identity type" : "禁止绑定的身份类型",
      message: en
        ? "Local device workers or external controllers cannot be bound via a dedicated agent URL."
        : "本机 CLI 执行器或外部控制端不可通过助手专属连接地址绑定。",
    };
  }
  return { ok: true, agent: ag };
}

function issueAuthorizeFormCsrf(oauthService, browserBinding, oauthParams) {
  const binding = browserBinding || oauthService.ensureCsrfBrowserBinding("");
  const csrfToken = oauthService.issueFormCsrfToken({
    browserToken: binding.browserToken,
    intent: oauthParams,
  });
  return { csrfToken, browserCookieValue: binding.browserCookieValue };
}

// 第 1 步登录页：未登录状态下绝不查询或输出任何 Agent 名单、ID 或角色信息。
function renderLoginStepPage({
  req,
  res,
  status = 200,
  oauthService,
  browserBinding = null,
  client,
  oauthParams,
  errorMessage = "",
  locale = "zh-CN",
  extraSetCookies = [],
}) {
  const en = isEnLocale(locale);
  const { csrfToken, browserCookieValue } = issueAuthorizeFormCsrf(oauthService, browserBinding, oauthParams);
  const clientLabel = sanitizeDisplayText(client.client_name, 120) || client.client_id;
  const redirectHost = formatRedirectDestination(oauthParams.redirect_uri);
  const hiddenInputs = buildHiddenOAuthInputs(csrfToken, oauthParams, locale);
  const langSwitchHref = buildAuthorizeLangSwitchHref(oauthParams, en ? "zh-CN" : "en");

  const inner = en
    ? `
<h1>Authorize External Tool for a2a-hub</h1>
<p>Application <strong>${escapeHtml(clientLabel)}</strong> requests MCP access to your hub.</p>
${buildCallbackBannerHtml(redirectHost, oauthParams.redirect_uri, locale)}
${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
<form method="post">
${hiddenInputs}
<h2>Step 1: Verify Owner Token</h2>
<label for="owner_token" class="muted">Enter your owner token (AH_API_TOKEN) to choose an authorized identity</label>
<input id="owner_token" type="password" name="owner_token" autocomplete="current-password" required placeholder="Enter owner token" />
<div class="row">
  <button class="no" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
  <button class="ok" type="submit" name="decision" value="login">Verify &amp; Continue</button>
</div>
</form>
<p class="muted">No agent list or controller details are shown until owner verification succeeds.</p>`
    : `
<h1>授权外部工具连接 a2a-hub</h1>
<p>应用 <strong>${escapeHtml(clientLabel)}</strong> 请求通过 MCP 访问你的中台。</p>
${buildCallbackBannerHtml(redirectHost, oauthParams.redirect_uri, locale)}
${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
<form method="post">
${hiddenInputs}
<h2>第 1 步：机主口令验证</h2>
<label for="owner_token" class="muted">请输入机主口令（AH_API_TOKEN）后继续选择授权身份</label>
<input id="owner_token" type="password" name="owner_token" autocomplete="current-password" required placeholder="输入机主口令" />
<div class="row">
  <button class="no" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
  <button class="ok" type="submit" name="decision" value="login">验证口令并继续</button>
</div>
</form>
<p class="muted">未验证机主身份前，本页面不会展示任何助手列表或控制端信息。</p>`;

  const cookies = [buildCsrfCookieHeader(req, browserCookieValue), ...extraSetCookies].filter(Boolean);
  return sendHtmlPage(
    res,
    status,
    en ? "MCP Owner Verification" : "MCP 机主身份验证",
    inner,
    { "Set-Cookie": cookies.length === 1 ? cookies[0] : cookies },
    { locale, langSwitchHref }
  );
}

// 专属资源直接确认身份，不渲染其他助手或控制端选项。
function renderLockedAgent(agent, locale) {
  const en = isEnLocale(locale);
  const { roleLabel, permLabel } = agentRoleExplain(agent, locale);
  return `
<input type="hidden" name="target" value="agent:${escapeHtml(agent.id)}" />
<h2>${en ? "Locked to this agent" : "确认绑定助手"}</h2>
<div class="opt" style="cursor:default">
  <div class="opt-head">
    <span>${escapeHtml(agent.name || agent.id)}</span>
    <span class="badge">${escapeHtml(roleLabel)}</span>
    <span class="badge">${escapeHtml(agent.id)}</span>
  </div>
  <div class="opt-meta" style="margin-left:0">${en ? "This dedicated URL connects only to this agent." : "已按专属连接地址锁定此助手，确认后将直接绑定。"}</div>
  <div class="opt-meta" style="margin-left:0">${escapeHtml(permLabel)}</div>
</div>`;
}

function renderConsentPage({
  req,
  res,
  status = 200,
  oauthService,
  browserBinding = null,
  client,
  oauthParams,
  agents = [],
  lockedAgent = null,
  selectedTarget = "",
  controllerName = "",
  errorMessage = "",
  extraSetCookies = [],
  locale = "zh-CN",
  forceSecureCsrfCookie = false,
}) {
  const en = isEnLocale(locale);
  const { csrfToken, browserCookieValue } = issueAuthorizeFormCsrf(oauthService, browserBinding, oauthParams);
  const clientLabel = sanitizeDisplayText(client.client_name, 120) || client.client_id;
  const redirectHost = formatRedirectDestination(oauthParams.redirect_uri);
  // 始终默认选中外部控制端，绑定已有 Agent 需机主显式点选，避免撞名误绑。
  const defaultTarget = selectedTarget || "controller";
  const ctlNameVal = sanitizeDisplayText(controllerName || client.client_name, 80);

  const agentRadios = agents.map((ag) => {
    const val = `agent:${ag.id}`;
    const checked = defaultTarget === val ? " checked" : "";
    const { roleLabel, permLabel } = agentRoleExplain(ag, locale);
    return `
<label class="opt">
  <div class="opt-head">
    <input type="radio" name="target" value="${escapeHtml(val)}"${checked} />
    <span>${escapeHtml(ag.name || ag.id)}</span>
    <span class="badge">${escapeHtml(roleLabel)}</span>
    <span class="badge">${escapeHtml(ag.id)}</span>
  </div>
  <div class="opt-meta">${escapeHtml(permLabel)}</div>
</label>`;
  }).join("");

  const ctlChecked = defaultTarget === "controller" ? " checked" : "";
  const hiddenInputs = buildHiddenOAuthInputs(csrfToken, oauthParams, locale);
  const langSwitchHref = buildAuthorizeLangSwitchHref(oauthParams, en ? "zh-CN" : "en");

  const identity = lockedAgent ? renderLockedAgent(lockedAgent, locale) : en
    ? `<h2>Choose identity (direct binding to owner or local device workers is forbidden)</h2>
<label class="opt">
  <div class="opt-head">
    <input type="radio" name="target" value="controller"${ctlChecked} />
    <span>Connect as External Controller</span>
    <span class="badge">controller</span>
  </div>
  <div class="opt-meta">Recommended for Cursor, Claude Code, and desktop clients. Does not occupy an agent slot; matches leader control scope without owner approvals or hub settings.</div>
  <div class="opt-meta">
    <input type="text" name="controller_name" maxlength="80" value="${escapeHtml(ctlNameVal)}" placeholder="Controller display name (e.g. Cursor / Claude Code)" />
  </div>
</label>
${agentRadios || `<p class="muted">No standalone or cloud agents available to bind. Use the External Controller option above.</p>`}`
    : `<h2>选择接入身份（禁止直接绑定机主或本机执行器）</h2>
<label class="opt">
  <div class="opt-head">
    <input type="radio" name="target" value="controller"${ctlChecked} />
    <span>作为外部控制端指挥中台</span>
    <span class="badge">controller</span>
  </div>
  <div class="opt-meta">适合 Cursor / Claude Code 等外部工具，不占助手名额；权限对齐总管控制面，不能审批或改系统设置。</div>
  <div class="opt-meta">
    <input type="text" name="controller_name" maxlength="80" value="${escapeHtml(ctlNameVal)}" placeholder="控制端显示名称（如 Cursor / Claude Code）" />
  </div>
</label>
${agentRadios || `<p class="muted">暂无可绑定的独立或云端 Agent，可直接使用上方外部控制端接入。</p>`}`;

  const inner = en
    ? `
<h1>Authorize External Tool for a2a-hub</h1>
<p>Application <strong>${escapeHtml(clientLabel)}</strong> requests MCP access to your hub.</p>
${buildCallbackBannerHtml(redirectHost, oauthParams.redirect_uri, locale)}
${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
<form method="post">
${hiddenInputs}
${identity}
<p class="muted">Verified via your active browser owner session.</p>
<div class="row">
  <button class="no" type="submit" name="decision" value="deny">Deny</button>
  <button class="ok" type="submit" name="decision" value="approve">Approve</button>
</div>
</form>
<p class="muted">This grant only enables MCP tools and attachments. Hub settings and owner high-risk approvals remain restricted.</p>`
    : `
<h1>授权外部工具连接 a2a-hub</h1>
<p>应用 <strong>${escapeHtml(clientLabel)}</strong> 请求通过 MCP 访问你的中台。</p>
${buildCallbackBannerHtml(redirectHost, oauthParams.redirect_uri, locale)}
${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
<form method="post">
${hiddenInputs}
${identity}
<p class="muted">已通过当前浏览器机主会话认证，无需重复输入口令。</p>
<div class="row">
  <button class="no" type="submit" name="decision" value="deny">拒绝</button>
  <button class="ok" type="submit" name="decision" value="approve">同意授权</button>
</div>
</form>
<p class="muted">本授权仅开放 MCP 工具与附件接口，不包含系统设置与机主高危审批签名权限。</p>`;

  const cookies = [buildCsrfCookieHeader(req, browserCookieValue, { forceSecure: forceSecureCsrfCookie }), ...extraSetCookies].filter(Boolean);
  return sendHtmlPage(
    res,
    status,
    en ? "MCP Authorization" : "MCP 授权确认",
    inner,
    { "Set-Cookie": cookies.length === 1 ? cookies[0] : cookies },
    { locale, langSwitchHref }
  );
}

export async function handleOAuthRoutes(ctx) {
  const {
    req,
    res,
    url,
    method,
    pathname,
    store,
    oauthService,
    getHubUrl,
    curOwnerToken,
    serverSecret,
    configDir = null,
    env = null,
    processEnv = null,
    hosted = false,
    hostedPolicy = null,
    hostedOrigin = "",
  } = ctx;
  const isHosted = hosted === true;
  const forceSecureCsrfCookie = isHosted && String(hostedOrigin || "").startsWith("https://");

  if (!isOAuthPath(pathname)) return false;

  // ---- 1 & 2. RFC 9728 受保护资源元数据 与 RFC 8414 授权服务器元数据（含专属路径别名，零枚举不查 DB） ----
  const discovery = parseOAuthDiscoveryPath(pathname);
  if (discovery) {
    if (method === "OPTIONS") return sendOAuthOptions(res, "GET, OPTIONS");
    if (method !== "GET") {
      res.writeHead(405, { ...OAUTH_CORS_HEADERS, Allow: "GET, OPTIONS", "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    const origin = resolveOAuthOrigin(req, getHubUrl, { fixedOrigin: isHosted });
    const meta = discovery.surface === "prm"
      ? oauthService.getProtectedResourceMetadata(origin, discovery.agentId)
      : oauthService.getAuthorizationServerMetadata(origin);
    return sendJson(res, 200, meta, OAUTH_CORS_HEADERS);
  }

  // ---- 3. RFC 7591 动态客户端注册 ----
  if (pathname === "/oauth/register") {
    if (method === "OPTIONS") return sendOAuthOptions(res, "POST, OPTIONS");
    if (method !== "POST") {
      res.writeHead(405, { ...OAUTH_CORS_HEADERS, Allow: "POST, OPTIONS", "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    let body = {};
    try {
      const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
      const raw = buf.toString("utf8").trim();
      body = raw ? JSON.parse(raw) : {};
    } catch (err) {
      if (err?.statusCode === 413) {
        return sendOAuthError(res, 413, "invalid_request", "请求体过大");
      }
      return sendOAuthError(res, 400, "invalid_client_metadata", "JSON 解析失败");
    }
    const clientIp = String(req.socket?.remoteAddress || "");
    const result = oauthService.registerClient(body, { ip: clientIp });
    if (!result.ok) {
      return sendOAuthError(res, result.status, result.error, result.error_description);
    }
    return sendJson(res, 201, result.payload, OAUTH_CORS_HEADERS);
  }

  // ---- 4. 授权同意页（绝不开放 CORS） ----
  if (pathname === "/oauth/authorize") {
    if (method !== "GET" && method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    let form = null;
    const explicitQueryLang = normalizeLocale(url?.searchParams?.get("lang"));
    let locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
    const localeCookie = explicitQueryLang ? buildLocaleCookieHeader(req, explicitQueryLang) : "";

    const cookies = parseCookies(req);
    if (method === "POST") {
      form = await readFormParams(req);
      const formLang = normalizeLocale(form.get("lang"));
      if (formLang) locale = formLang;
    }
    const en = isEnLocale(locale);

    // POST 时严格只读取表单字段参与授权意图绑定，防止删除隐藏域后回落 URL query 绕过或错配。
    const pickParam = (key) => {
      if (form) return form.has(key) ? String(form.get(key) ?? "") : "";
      return String(url.searchParams.get(key) ?? "");
    };

    const clientId = pickParam("client_id").trim();
    const redirectUri = pickParam("redirect_uri");
    const responseType = pickParam("response_type").trim();
    const codeChallenge = pickParam("code_challenge").trim();
    const codeChallengeMethod = pickParam("code_challenge_method").trim();
    const scope = normalizeOAuthScope(pickParam("scope"));
    const resource = pickParam("resource");
    const state = pickParam("state");

    const oauthIntent = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: responseType,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      scope,
      resource,
      state,
    };

    if (method === "POST") {
      const csrfCheck = oauthService.consumeFormCsrfToken({
        browserCookie: cookies[CSRF_COOKIE_NAME],
        formToken: form.get("csrf_token"),
        intent: oauthIntent,
      });
      if (!csrfCheck.ok) {
        return sendHtmlError(
          res,
          403,
          en ? "Request expired" : "请求已失效",
          en
            ? "CSRF verification failed or the form expired. Please restart authorization from your client."
            : "CSRF 校验未通过或表单已过期，请返回客户端重新发起授权。",
          {},
          locale
        );
      }
    }
    const browserBinding = oauthService.ensureCsrfBrowserBinding(cookies[CSRF_COOKIE_NAME]);

    // client_id 与 redirect_uri 未通过白名单校验前，绝不允许任何 302 重定向。
    const client = clientId ? store.getOAuthClient(clientId) : null;
    if (!client) {
      return sendHtmlError(
        res,
        400,
        en ? "Invalid client" : "无效的客户端",
        en ? "OAuth client_id was not found. Redirect refused." : "未找到对应的 OAuth client_id，拒绝重定向。",
        {},
        locale
      );
    }
    if (!redirectUri || !matchRegisteredRedirectUri(client.redirect_uris, redirectUri)) {
      return sendHtmlError(
        res,
        400,
        en ? "Invalid callback URL" : "无效的回调地址",
        en ? "redirect_uri is not registered for this client. Redirect refused." : "redirect_uri 未在客户端注册列表中，拒绝重定向。",
        {},
        locale
      );
    }

    const origin = resolveOAuthOrigin(req, getHubUrl, { fixedOrigin: isHosted });
    const oauthParams = {
      ...oauthIntent,
      client_id: client.client_id,
    };

    if (responseType !== "code") {
      return redirectWithOAuthParams(res, redirectUri, {
        error: "unsupported_response_type",
        error_description: en ? "Only response_type=code is supported" : "仅支持 response_type=code",
        state,
      });
    }
    if (!isValidCodeChallenge(codeChallenge) || codeChallengeMethod !== "S256") {
      return redirectWithOAuthParams(res, redirectUri, {
        error: "invalid_request",
        error_description: en ? "A valid PKCE S256 code_challenge is required" : "必须提供有效的 PKCE S256 code_challenge",
        state,
      });
    }
    const parsedResource = parseOAuthResource(resource, origin);
    if (!parsedResource.ok || (form || url.searchParams).getAll("resource").length > 1) {
      return redirectWithOAuthParams(res, redirectUri, {
        error: "invalid_target",
        error_description: en ? "resource does not match this Hub MCP resource" : "resource 参数与当前 Hub MCP 资源不匹配",
        state,
      });
    }

    const sessionActor = await resolveRequestActorAsync(req, {
      ownerToken: curOwnerToken,
      store,
      serverSecret,
      hosted: isHosted,
      hostedPolicy: isHosted ? hostedPolicy : null,
    });
    const isOwnerLoggedIn = Boolean(sessionActor.authenticated && sessionActor.kind === "owner");

    const renderAuthorizedConsent = (extraSetCookies = []) => {
      let lockedAgent = null;
      if (parsedResource.kind === "agent") {
        const locked = resolveLockedAgent(store, parsedResource.agentId, locale);
        if (!locked.ok) {
          const headers = extraSetCookies.length
            ? { "Set-Cookie": extraSetCookies.length === 1 ? extraSetCookies[0] : extraSetCookies }
            : {};
          return sendHtmlError(res, locked.status, locked.title, locked.message, headers, locale);
        }
        lockedAgent = locked.agent;
      }
      return renderConsentPage({
        req,
        res,
        status: 200,
        oauthService,
        browserBinding,
        client,
        oauthParams,
        lockedAgent,
        agents: lockedAgent ? [] : store.listAgents().filter((ag) => ag.kind !== "device-worker"),
        locale,
        extraSetCookies,
        forceSecureCsrfCookie,
      });
    };

    if (method === "GET") {
      const extraCookies = localeCookie ? [localeCookie] : [];
      if (!isOwnerLoggedIn) {
        if (isHosted) {
          // 托管模式由宿主登录流程接管交互 OAuth 续办，绝不展示机主静态口令表单。
          await hostedPolicy.beginLogin(req, res, { returnTo: req.url || pathname, oauthParams, locale });
          if (res.writableEnded || res.destroyed) return true;
          return sendHtmlError(
            res,
            401,
            en ? "Sign in required" : "请先登录",
            en ? "Please sign in to your hosted account before authorizing this client." : "请先登录当前托管账号后再完成授权。",
            {},
            locale
          );
        }
        // 未登录仅校验格式，绝不查询目标 Agent 存在性，避免枚举泄漏。
        return renderLoginStepPage({
          req,
          res,
          status: 200,
          oauthService,
          browserBinding,
          client,
          oauthParams,
          locale,
          extraSetCookies: extraCookies,
        });
      }
      return renderAuthorizedConsent(extraCookies);
    }

    const decision = String(form.get("decision") || "").trim();
    if (isHosted && !isOwnerLoggedIn) {
      return sendHtmlError(
        res,
        401,
        en ? "Session expired" : "登录状态已失效",
        en
          ? "Your hosted owner session is no longer active. Please restart authorization after signing in."
          : "当前托管机主会话已失效，请重新登录后再从客户端发起授权。",
        {},
        locale
      );
    }
    if (decision === "deny") {
      // 多标签页共享浏览器绑定 Cookie，拒绝或完成单个标签时不清除，避免打断其他标签。
      return redirectWithOAuthParams(res, redirectUri, {
        error: "access_denied",
        error_description: en ? "Owner denied the authorization request" : "机主拒绝了本次授权请求",
        state,
      });
    }
    if ((isHosted && decision === "login") || (decision !== "login" && decision !== "approve")) {
      return sendHtmlError(
        res,
        400,
        en ? "Invalid action" : "无效操作",
        en ? "Please submit approval or denial via the authorization form." : "请通过授权页面按钮提交同意或拒绝。",
        {},
        locale
      );
    }

    let sessionSetCookie = "";
    if (!isOwnerLoggedIn) {
      const clientIp = String(req.socket?.remoteAddress || "");
      const rateCheck = oauthService.checkOwnerAuthRateLimit(clientIp);
      if (!rateCheck.allowed) {
        return sendHtmlError(
          res,
          429,
          en ? "Too many attempts" : "口令尝试次数过多",
          en
            ? `Too many failed owner token attempts. Please retry in ${rateCheck.retryAfterSec} seconds.`
            : `机主口令验证失败次数过多，请在 ${rateCheck.retryAfterSec} 秒后重试。`,
          {
            "Retry-After": String(rateCheck.retryAfterSec),
          },
          locale
        );
      }

      const ownerInput = String(form.get("owner_token") || "").trim();
      if (!ownerInput || !timingSafeEqualStr(ownerInput, curOwnerToken)) {
        const failState = oauthService.recordOwnerAuthFailure(clientIp);
        if (failState.blocked) {
          return sendHtmlError(
            res,
            429,
            en ? "Too many attempts" : "口令尝试次数过多",
            en
              ? `Too many failed owner token attempts. Please retry in ${failState.retryAfterSec} seconds.`
              : `机主口令验证失败次数过多，请在 ${failState.retryAfterSec} 秒后重试。`,
            {
              "Retry-After": String(failState.retryAfterSec),
            },
            locale
          );
        }
        return renderLoginStepPage({
          req,
          res,
          status: 401,
          oauthService,
          browserBinding,
          client,
          oauthParams,
          errorMessage: en ? "Incorrect owner token. Please try again." : "机主口令不正确，请重新输入。",
          locale,
        });
      }

      oauthService.clearOwnerAuthFailures(clientIp);
      const cookieVal = createSessionCookieValue(curOwnerToken, serverSecret);
      sessionSetCookie = buildSetSessionCookieHeader(req, cookieVal);
    }

    if (decision === "login") {
      return renderAuthorizedConsent(sessionSetCookie ? [sessionSetCookie] : []);
    }

    const selectedTarget = String(form.get("target") || "").trim();
    const controllerName = sanitizeDisplayText(form.get("controller_name"), 80);
    const setCookies = sessionSetCookie ? [sessionSetCookie] : [];

    // 严格阻断任何越权绑定 owner 或 device-worker 的尝试。
    const explicitActorKind = String(form.get("actor_kind") || "").trim().toLowerCase();
    if (explicitActorKind && explicitActorKind !== "agent" && explicitActorKind !== "controller") {
      return sendHtmlError(
        res,
        403,
        en ? "Forbidden identity type" : "禁止绑定的身份类型",
        en ? "OAuth grants may only bind standalone/cloud agents or external controllers." : "OAuth 授权仅允许绑定独立/云端 Agent 或外部控制端。",
        {},
        locale
      );
    }

    let targetKind = "";
    let targetId = "";
    if (parsedResource.kind === "agent") {
      // 专属路径审批二次核验：target 必须与专属 resource 严格匹配，不允许篡改或回退到控制端/其他助手。
      const expectedTarget = `agent:${parsedResource.agentId}`;
      if (selectedTarget !== expectedTarget) {
        return sendHtmlError(
          res,
          403,
          en ? "Identity mismatch" : "授权身份不匹配",
          en
            ? "This dedicated connection URL only allows binding its designated agent."
            : "此专属连接地址仅允许绑定对应的助手，拒绝改绑其他身份。",
          {},
          locale
        );
      }
      const locked = resolveLockedAgent(store, parsedResource.agentId, locale);
      if (!locked.ok) {
        return sendHtmlError(res, locked.status, locked.title, locked.message, {}, locale);
      }
      targetKind = "agent";
      targetId = locked.agent.id;
    } else if (selectedTarget === "controller") {
      targetKind = "controller";
    } else if (selectedTarget.startsWith("agent:")) {
      const aid = selectedTarget.slice("agent:".length).trim();
      const ag = aid ? store.getAgent(aid) : null;
      if (!ag) {
        return sendHtmlError(
          res,
          400,
          en ? "Agent not found" : "Agent 不存在",
          en ? "The selected agent is not registered on this hub." : "所选 Agent 未在 Hub 注册。",
          {},
          locale
        );
      }
      if (ag.kind === "device-worker" || ag.kind === "controller") {
        return sendHtmlError(
          res,
          403,
          en ? "Forbidden identity type" : "禁止绑定的身份类型",
          en ? "Local device workers or controllers cannot be bound as standalone agents." : "本机 CLI 执行器或控制端不可直接作为独立 Agent 绑定。",
          {},
          locale
        );
      }
      targetKind = "agent";
      targetId = ag.id;
    } else {
      return sendHtmlError(
        res,
        403,
        en ? "Invalid identity" : "无效的授权身份",
        en ? "Please choose a valid standalone/cloud agent or external controller." : "请选择合法的独立/云端 Agent 或外部控制端。",
        {},
        locale
      );
    }

    const issued = oauthService.issueAuthorizationCode({
      clientId: client.client_id,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      scope,
      resource: parsedResource.empty ? "" : parsedResource.resource,
      targetKind,
      targetId,
      controllerName: controllerName || sanitizeDisplayText(client.client_name, 80),
    });

    return redirectWithOAuthParams(
      res,
      redirectUri,
      { code: issued.code, state },
      setCookies
    );
  }

  // ---- 5. 令牌交换与滚动刷新 ----
  if (pathname === "/oauth/token") {
    if (method === "OPTIONS") return sendOAuthOptions(res, "POST, OPTIONS");
    if (method !== "POST") {
      res.writeHead(405, { ...OAUTH_CORS_HEADERS, Allow: "POST, OPTIONS", "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    let body;
    try {
      body = await readOAuthParamsBody(req);
    } catch (err) {
      return sendOAuthError(res, Number(err?.statusCode) || 400, "invalid_request", err?.message || "请求格式错误");
    }
    const origin = resolveOAuthOrigin(req, getHubUrl, { fixedOrigin: isHosted });
    const clientId = String(body.client_id || "").trim() || extractBasicClientId(req);
    const grantType = String(body.grant_type || "").trim();
    if (grantType === "authorization_code") {
      const result = oauthService.exchangeCode({
        code: body.code,
        clientId,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
        resource: body.resource,
        origin,
      });
      if (!result.ok) {
        return sendOAuthError(res, result.status, result.error, result.error_description);
      }
      return sendJson(res, 200, result.payload, OAUTH_CORS_HEADERS);
    }
    if (grantType === "refresh_token") {
      const result = oauthService.refreshAccessToken({
        refreshToken: body.refresh_token,
        clientId,
        resource: body.resource,
        origin,
      });
      if (!result.ok) {
        return sendOAuthError(res, result.status, result.error, result.error_description);
      }
      return sendJson(res, 200, result.payload, OAUTH_CORS_HEADERS);
    }
    return sendOAuthError(res, 400, "unsupported_grant_type", "仅支持 authorization_code 与 refresh_token");
  }

  // ---- 6. RFC 7009 令牌撤销 ----
  if (pathname === "/oauth/revoke") {
    if (method === "OPTIONS") return sendOAuthOptions(res, "POST, OPTIONS");
    if (method !== "POST") {
      res.writeHead(405, { ...OAUTH_CORS_HEADERS, Allow: "POST, OPTIONS", "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    let body;
    try {
      body = await readOAuthParamsBody(req);
    } catch (err) {
      return sendOAuthError(res, Number(err?.statusCode) || 400, "invalid_request", err?.message || "请求格式错误");
    }
    const clientId = String(body.client_id || "").trim() || extractBasicClientId(req);
    const result = oauthService.revokeToken({
      token: body.token,
      clientId,
    });
    if (!result.ok) {
      return sendOAuthError(res, result.status, result.error, result.error_description);
    }
    return sendJson(res, 200, { ok: true }, OAUTH_CORS_HEADERS);
  }

  return sendError(res, 404, "未知 OAuth 接口", "not_found");
}
