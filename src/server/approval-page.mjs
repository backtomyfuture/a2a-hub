// 一次性审批链接的落地页：GET 只展示确认页，POST 才真正决定。
// 聊天软件和邮件客户端会预抓取链接（GET），所以绝不能在 GET 上做任何状态变更。

import {
  buildLocaleCookieHeader,
  isEnLocale,
  localizeHttpError,
  localizeHubSystemText,
  normalizeLocale,
  resolveRequestLocale,
} from "../core/i18n.mjs";
import { timingSafeEqualStr } from "../core/access.mjs";
import { extractLastAuthRequest } from "../core/server-secret.mjs";
import { resolveRequestActorAsync } from "./auth.mjs";

const MAX_FORM_BYTES = 16 * 1024;

function escapeHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendPage(res, status, title, inner, { locale = "zh-CN", extraHeaders = {}, showLangSwitch = true } = {}) {
  if (res.writableEnded || res.destroyed) return;
  const en = isEnLocale(locale);
  const nextLang = en ? "zh-CN" : "en";
  const switchLabel = en ? "中文" : "English";
  const langSwitchHtml = showLangSwitch
    ? `<div class="top-row"><span class="brand">a2a-hub</span><a class="lang-link" href="?lang=${escapeHtml(nextLang)}">${escapeHtml(switchLabel)}</a></div>`
    : "";
  const html = `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(title)} · a2a-hub</title>
<style>
body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#f4f5f7;color:#1f2329}
main{max-width:520px;margin:0 auto;padding:24px 16px}
.card{background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.top-row{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;font-size:12px;color:#646a73}
.brand{font-weight:600;color:#1f2329}
.lang-link{color:#1456f0;text-decoration:none;border:1px solid #dcdfe6;border-radius:6px;padding:2px 8px;font-size:12px}
.lang-link:hover{background:#f4f5f7}
h1{font-size:19px;margin:0 0 14px}
dl{margin:0 0 16px;display:grid;grid-template-columns:auto 1fr;gap:6px 12px}
dt{color:#646a73}dd{margin:0;word-break:break-all}
pre{background:#f4f5f7;border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-all;font-size:13px;margin:0 0 16px}
textarea{width:100%;box-sizing:border-box;border:1px solid #d0d3d6;border-radius:8px;padding:8px;font:inherit;min-height:64px}
.row{display:flex;gap:10px;margin-top:14px}
button{flex:1;border:0;border-radius:8px;padding:12px;font:inherit;font-weight:600;cursor:pointer}
.ok{background:#1456f0;color:#fff}.no{background:#fbe9eb;color:#d83931}
.muted{color:#8f959e;font-size:13px}
</style></head>
<body><main><div class="card">${langSwitchHtml}${inner}</div></main></body></html>`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // 令牌在 URL 里：禁止经 Referer 外泄，禁止被嵌入第三方页面诱导点击
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(html);
}

function sendMessagePage(res, status, title, message, { locale = "zh-CN", extraHeaders = {}, showLangSwitch = false } = {}) {
  const en = isEnLocale(locale);
  const closeHint = en ? "You may close this page." : "可以关闭此页面。";
  sendPage(
    res,
    status,
    title,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p class="muted">${escapeHtml(closeHint)}</p>`,
    { locale, extraHeaders, showLangSwitch }
  );
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (c) => {
      if (settled) return;
      total += c.length;
      if (total > MAX_FORM_BYTES) {
        settled = true;
        req.pause();
        const err = new Error("表单过大");
        err.statusCode = 413;
        err.code = "payload_too_large";
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const VERIFY_STATUS = { invalid_link: 400, link_expired: 410, link_used: 410 };

function verifyFailureMessage(code, fallbackMsg, en) {
  if (!en) return fallbackMsg;
  if (code === "link_expired") return "This approval link has expired.";
  if (code === "link_used") return "This approval link has already been used.";
  return "Invalid or tampered approval link.";
}

// 校验令牌并确认任务仍停在同一条审批请求上；返回 { task, authReq, link } 或已渲染错误页的 null。
function loadPending(res, token, { approvalLinks, store, locale = "zh-CN", extraHeaders = {} }) {
  const en = isEnLocale(locale);
  const link = approvalLinks.verify(token);
  if (!link.ok) {
    sendMessagePage(
      res,
      VERIFY_STATUS[link.code] || 400,
      en ? "Approval link unavailable" : "审批链接不可用",
      verifyFailureMessage(link.code, link.message, en),
      { locale, extraHeaders }
    );
    return null;
  }
  const task = store.getTask(link.taskId);
  if (!task) {
    sendMessagePage(
      res,
      404,
      en ? "Task not found" : "任务不存在",
      en ? "This task may have been deleted." : "该任务可能已被删除。",
      { locale, extraHeaders }
    );
    return null;
  }
  if (task.state !== "auth-required") {
    sendMessagePage(
      res,
      409,
      en ? "No approval needed" : "无需审批",
      en
        ? `This task has already been handled. Current state: ${task.state}.`
        : `该任务已处理，当前状态：${task.state}。`,
      { locale, extraHeaders }
    );
    return null;
  }
  const authReq = extractLastAuthRequest({ messages: store.listMessages(task.id) });
  if (String(authReq?.data?.request_id || "default") !== link.requestId) {
    sendMessagePage(
      res,
      410,
      en ? "Approval link superseded" : "审批链接已过期",
      en
        ? "A newer approval request exists for this task. Please open the latest link from your notifications."
        : "该任务有更新的审批请求，请使用最新通知里的链接。",
      { locale, extraHeaders }
    );
    return null;
  }
  return { task, authReq, link };
}

export async function handleApprovalLinkRequest(
  req,
  res,
  token,
  {
    approvalLinks,
    taskService,
    store,
    url = null,
    configDir = null,
    env = null,
    processEnv = null,
    hosted = false,
    hostedPolicy = null,
    hostedOrigin = "",
  } = {}
) {
  const isHosted = hosted === true;
  const method = req.method || "GET";
  const parsedUrl = url || (() => {
    try {
      return new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return null;
    }
  })();
  const explicitQueryLang = normalizeLocale(parsedUrl?.searchParams?.get("lang"));
  let locale = resolveRequestLocale(req, { url: parsedUrl, configDir, env, processEnv });
  const extraHeaders = explicitQueryLang
    ? { "Set-Cookie": buildLocaleCookieHeader(req, explicitQueryLang) }
    : {};

  if (!approvalLinks || !approvalLinks.isEnabled()) {
    const en = isEnLocale(locale);
    return sendMessagePage(
      res,
      404,
      en ? "Approval links disabled" : "审批链接未启用",
      en
        ? "One-time approval links are not enabled by the owner. Please review this request in the console."
        : "机主尚未开启一次性审批链接，请到控制台处理。",
      { locale, extraHeaders }
    );
  }

  let hostedOwner = null;
  if (isHosted) {
    // 托管模式下审批短链仅定位待办，必须校验本户已登录机主会话，未登录时不暴露任务详情、不核销令牌。
    const actor = await resolveRequestActorAsync(req, {
      store,
      hosted: true,
      hostedPolicy,
    });
    const isOwner = Boolean(actor.authenticated && actor.kind === "owner");
    if (!isOwner) {
      if (method === "GET" && hostedPolicy && typeof hostedPolicy.beginLogin === "function") {
        await hostedPolicy.beginLogin(req, res, { returnTo: req.url || `/approve/${token}`, locale });
        if (res.writableEnded || res.destroyed) return;
      }
      const en = isEnLocale(locale);
      return sendMessagePage(
        res,
        401,
        en ? "Sign in required" : "请先登录本户账号",
        en
          ? "Please sign in as this workspace's owner to review and decide this approval request."
          : "请先登录当前托管账号的机主会话后再查看并决定此审批请求。",
        { locale, extraHeaders }
      );
    }
    hostedOwner = actor;
  }

  if (method === "GET") {
    const pending = loadPending(res, token, { approvalLinks, store, locale, extraHeaders });
    if (!pending) return;
    const en = isEnLocale(locale);
    const { task, authReq, link } = pending;
    const d = authReq?.data || {};
    const rawPreview = String(d.command_preview || "").trim();
    const preview = rawPreview ? localizeHubSystemText(rawPreview, locale) : "";
    const rawReason = String(d.reason || authReq?.body || "-");
    const displayReason = localizeHubSystemText(rawReason, locale);
    const expires = new Date(link.expiresAt).toLocaleString(en ? "en-US" : "zh-CN", { hour12: false });
    const csrfHidden = isHosted
      ? `\n  <input type="hidden" name="csrf_token" value="${escapeHtml(hostedOwner?.csrfToken || "")}" />`
      : "";
    return sendPage(
      res,
      200,
      en ? "Approval Required" : "待你审批",
      `
<h1>${en ? "Approval Required" : "待你审批"}</h1>
<dl>
  <dt>${en ? "Task" : "任务"}</dt><dd>${escapeHtml(task.title || task.id)}</dd>
  <dt>${en ? "Agent" : "执行节点"}</dt><dd>${escapeHtml(task.to_agent_id)}</dd>
  <dt>${en ? "Requester" : "发起方"}</dt><dd>${escapeHtml(task.from_node)}</dd>
  <dt>${en ? "Risk level" : "风险级别"}</dt><dd>${escapeHtml(d.risk_level || "-")}</dd>
  <dt>${en ? "Reason" : "原因"}</dt><dd>${escapeHtml(displayReason)}</dd>
</dl>
${preview ? `<pre>${escapeHtml(preview)}</pre>` : ""}
<form method="post">
  <input type="hidden" name="lang" value="${escapeHtml(locale)}" />${csrfHidden}
  <textarea name="note" maxlength="500" placeholder="${en ? "Note (optional)" : "备注（可选）"}"></textarea>
  <div class="row">
    <button class="no" type="submit" name="decision" value="deny">${en ? "Deny" : "拒绝"}</button>
    <button class="ok" type="submit" name="decision" value="approve">${en ? "Sign &amp; Approve" : "签名并放行"}</button>
  </div>
</form>
<p class="muted">${
        en
          ? `One-time use only. Valid until ${escapeHtml(expires)}.`
          : `链接仅能使用一次，${escapeHtml(expires)} 前有效。`
      }</p>`,
      { locale, extraHeaders, showLangSwitch: true }
    );
  }

  if (method === "POST") {
    let form;
    try {
      form = await readForm(req);
    } catch (err) {
      const en = isEnLocale(locale);
      const status = Number(err?.statusCode) || 400;
      res.once("finish", () => {
        if (!req.destroyed) req.destroy();
      });
      return sendMessagePage(
        res,
        status,
        status === 413
          ? (en ? "Request too large" : "表单过大")
          : (en ? "Invalid request" : "请求无效"),
        localizeHttpError(err, locale, "Request payload is too large."),
        { locale, extraHeaders: { ...extraHeaders, Connection: "close" } }
      );
    }
    const formLang = normalizeLocale(form.get("lang"));
    if (formLang) locale = formLang;
    const en = isEnLocale(locale);
    if (isHosted) {
      const secFetchSite = req?.headers?.["sec-fetch-site"];
      if (secFetchSite !== undefined && String(secFetchSite).trim() !== "" && String(secFetchSite).trim().toLowerCase() !== "same-origin") {
        return sendMessagePage(
          res,
          403,
          en ? "Cross-site request blocked" : "拒绝跨站提交",
          en ? "Approval decisions must be submitted from the same hosted origin." : "审批提交必须来自当前托管同源页面。",
          { locale, extraHeaders }
        );
      }
      const rawOrigin = String(req?.headers?.origin || "").trim();
      if (rawOrigin) {
        let originMatch = false;
        try {
          originMatch = new URL(rawOrigin).origin.toLowerCase() === String(hostedOrigin || "").trim().replace(/\/+$/, "").toLowerCase();
        } catch {
          originMatch = false;
        }
        if (!originMatch) {
          return sendMessagePage(
            res,
            403,
            en ? "Origin mismatch" : "来源校验失败",
            en ? "Request origin does not match this hosted workspace." : "请求来源与当前托管中台不匹配。",
            { locale, extraHeaders }
          );
        }
      }
      const submittedCsrf = String(form.get("csrf_token") || req?.headers?.["x-ah-csrf"] || "").trim();
      const expectedCsrf = String(hostedOwner?.csrfToken || "").trim();
      if (!expectedCsrf || !submittedCsrf || !timingSafeEqualStr(submittedCsrf, expectedCsrf)) {
        return sendMessagePage(
          res,
          403,
          en ? "Invalid CSRF token" : "CSRF 校验失败",
          en ? "Please reload the approval page and try again." : "安全令牌校验未通过，请刷新审批页面后重试。",
          { locale, extraHeaders }
        );
      }
    }
    const decision = String(form.get("decision") || "");
    if (decision !== "approve" && decision !== "deny") {
      return sendMessagePage(
        res,
        400,
        en ? "Invalid action" : "无效操作",
        en ? 'Please click "Sign & Approve" or "Deny" on the confirmation page.' : "请在确认页点击「签名并放行」或「拒绝」。",
        { locale, extraHeaders }
      );
    }
    const pending = loadPending(res, token, { approvalLinks, store, locale, extraHeaders });
    if (!pending) return;
    const { task, link } = pending;
    if (!approvalLinks.consume(link.nonce, { task_id: task.id, decision })) {
      return sendMessagePage(
        res,
        410,
        en ? "Approval link unavailable" : "审批链接不可用",
        en ? "This link has already been used." : "链接已被使用",
        { locale, extraHeaders }
      );
    }
    try {
      const updated = taskService.decideApproval(task.id, {
        fromNode: "owner",
        decision,
        note: String(form.get("note") || "").trim().slice(0, 500),
        requestId: link.requestId,
        channel: "link",
      });
      const taskLabel = updated.title || updated.id;
      return decision === "approve"
        ? sendMessagePage(
            res,
            200,
            en ? "Approved" : "已签名放行",
            en
              ? `Task "${taskLabel}" has been approved and queued for execution.`
              : `任务「${taskLabel}」已重新排队执行。`,
            { locale, extraHeaders }
          )
        : sendMessagePage(
            res,
            200,
            en ? "Denied" : "已拒绝",
            en ? `Task "${taskLabel}" has been denied.` : `任务「${taskLabel}」已被拒绝。`,
            { locale, extraHeaders }
          );
    } catch (err) {
      return sendMessagePage(
        res,
        Number(err?.statusCode) || 500,
        en ? "Approval failed" : "审批失败",
        localizeHttpError(err, locale, "Internal server error"),
        { locale, extraHeaders }
      );
    }
  }

  res.writeHead(405, { Allow: "GET, POST", "Cache-Control": "no-store" });
  res.end();
}
