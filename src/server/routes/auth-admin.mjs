// 控制台状态、长轮询与机主设置。

import { loadAppEnv, writeLockedAppEnvVars } from "../../core/config.mjs";
import { resolveApprovalSettings } from "../../core/approval-links.mjs";
import { buildHubBrief } from "../../core/hub-health.mjs";
import { validateWebhookUrl } from "../../core/webhooks.mjs";
import {
  readJsonBody,
  requireOwner,
  requireOwnerOrLeader,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleAuthAdminRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, broker, notifier, schedules,
    feishuApproval,
    configDir, getHubUrl, curOwnerToken,
    enrichStateSnapshot,
  } = ctx;
  if (method === "GET" && pathname === "/api/v1/status/brief") {
    if (!requireOwnerOrLeader(res, actor, "仅机主或 Leader Agent 可查看中台健康简报")) return true;
    if (actor.kind === "agent") store.touchAgentSeen(actor.id);
    return sendJson(res, 200, buildHubBrief({ store, broker, schedules, hubUrlResolver: getHubUrl }));
  }

  if (method === "GET" && pathname === "/api/v1/state") {
    if (!requireOwner(res, actor)) return true;
    return sendJson(res, 200, { ok: true, ...enrichStateSnapshot() });
  }

  if (method === "GET" && pathname === "/api/v1/poll") {
    if (!requireOwner(res, actor)) return true;
    const since = Number(url.searchParams.get("since") || 0);
    const timeout = Number(url.searchParams.get("timeout") || 30);
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.once("close", onAbort);
    let resWait;
    try {
      resWait = await broker.waitForChange({
        scope: "web",
        sinceSeq: since,
        timeoutSec: timeout,
        signal: ac.signal,
      });
    } finally {
      req.off("close", onAbort);
    }
    if (resWait.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return true;
    return sendJson(res, 200, { ok: true, ...resWait });
  }

  if (method === "GET" && pathname === "/api/v1/admin/settings") {
    if (!requireOwner(res, actor)) return true;
    const appEnv = loadAppEnv(configDir);
    return sendJson(res, 200, {
      ok: true,
      hub_url: getHubUrl(),
      auth_required: Boolean(curOwnerToken),
      notifier: {
        feishu_webhook: appEnv.AH_FEISHU_WEBHOOK || "",
        bark_url: appEnv.AH_BARK_URL || "",
        telegram_bot_token_set: Boolean(appEnv.AH_TELEGRAM_BOT_TOKEN),
        telegram_chat_id: appEnv.AH_TELEGRAM_CHAT_ID || "",
        notify_webhook: appEnv.AH_NOTIFY_WEBHOOK || "",
        notify_on: appEnv.AH_NOTIFY_ON || "action",
      },
      approval: (() => {
        const a = resolveApprovalSettings(appEnv);
        return {
          links_enabled: a.linksEnabled,
          link_ttl_min: a.linkTtlMin,
          timeout_min: a.timeoutMin,
        };
      })(),
      feishu_app: {
        app_id: appEnv.AH_FEISHU_APP_ID || "",
        app_secret_set: Boolean(appEnv.AH_FEISHU_APP_SECRET),
        approvers: appEnv.AH_FEISHU_APPROVERS || "",
        chat_id: appEnv.AH_FEISHU_CHAT_ID || "",
        status: feishuApproval ? feishuApproval.status() : { configured: false, state: "disabled" },
      },
    });
  }

  if (method === "POST" && pathname === "/api/v1/admin/settings") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const updates = {};
    if (body.feishu_webhook !== undefined) updates.AH_FEISHU_WEBHOOK = String(body.feishu_webhook || "").trim();
    if (body.bark_url !== undefined) updates.AH_BARK_URL = String(body.bark_url || "").trim();
    if (body.telegram_bot_token !== undefined && body.telegram_bot_token !== "") {
      updates.AH_TELEGRAM_BOT_TOKEN = String(body.telegram_bot_token).trim();
    }
    if (body.telegram_chat_id !== undefined) updates.AH_TELEGRAM_CHAT_ID = String(body.telegram_chat_id || "").trim();
    if (body.notify_webhook !== undefined) updates.AH_NOTIFY_WEBHOOK = String(body.notify_webhook || "").trim();
    if (body.notify_on !== undefined) updates.AH_NOTIFY_ON = body.notify_on === "all" ? "all" : "action";
    if (body.public_url !== undefined) updates.AH_PUBLIC_URL = String(body.public_url || "").trim().replace(/\/+$/, "");
    if (body.approval_links !== undefined) updates.AH_APPROVAL_LINKS = body.approval_links ? "1" : "0";
    if (body.approval_link_ttl_min !== undefined) {
      updates.AH_APPROVAL_LINK_TTL_MIN = String(resolveApprovalSettings({ AH_APPROVAL_LINK_TTL_MIN: body.approval_link_ttl_min }).linkTtlMin);
    }
    if (body.approval_timeout_min !== undefined) {
      updates.AH_APPROVAL_TIMEOUT_MIN = String(resolveApprovalSettings({ AH_APPROVAL_TIMEOUT_MIN: body.approval_timeout_min }).timeoutMin);
    }
    const feishuKeys = [];
    if (body.feishu_app_id !== undefined) feishuKeys.push(["AH_FEISHU_APP_ID", String(body.feishu_app_id || "").trim()]);
    if (body.feishu_app_secret !== undefined && body.feishu_app_secret !== "") {
      feishuKeys.push(["AH_FEISHU_APP_SECRET", String(body.feishu_app_secret).trim()]);
    }
    if (body.feishu_approvers !== undefined) feishuKeys.push(["AH_FEISHU_APPROVERS", String(body.feishu_approvers || "").trim()]);
    if (body.feishu_chat_id !== undefined) feishuKeys.push(["AH_FEISHU_CHAT_ID", String(body.feishu_chat_id || "").trim()]);
    for (const [k, v] of feishuKeys) updates[k] = v;

    for (const k of ["AH_FEISHU_WEBHOOK", "AH_BARK_URL", "AH_NOTIFY_WEBHOOK", "AH_PUBLIC_URL"]) {
      if (updates[k]) {
        const chk = validateWebhookUrl(updates[k]);
        if (!chk.ok) return sendError(res, 400, `${k}: ${chk.error}`, "invalid_url");
      }
    }

    writeLockedAppEnvVars(configDir, updates);
    if (notifier) notifier.updateEnv(updates);
    if (feishuApproval && feishuKeys.length) await feishuApproval.reload();
    return sendJson(res, 200, { ok: true, notifier: notifier ? notifier.configuredChannels() : {} });
  }

  if (method === "POST" && pathname === "/api/v1/admin/notifier-test") {
    if (!requireOwner(res, actor)) return true;
    if (!notifier) return sendError(res, 400, "Notifier 未初始化", "no_notifier");
    const r = await notifier.sendAlert({
      title: "a2a-hub · 通知测试",
      body: "如果你收到这条消息，说明机主推送通道配置成功。",
      link: getHubUrl(),
    });
    return sendJson(res, 200, { ok: true, result: r });
  }
  return false;
}
