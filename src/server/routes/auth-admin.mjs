// 控制台状态、长轮询、Skill/Kit 与机主设置。

import fs from "node:fs";
import path from "node:path";
import { loadAppEnv, writeLockedAppEnvVars } from "../../core/config.mjs";
import { resolveApprovalSettings } from "../../core/approval-links.mjs";
import { buildHubBrief } from "../../core/hub-health.mjs";
import { validateWebhookUrl } from "../../core/webhooks.mjs";
import {
  SKILLS_ROOT,
  readJsonBody,
  requireOwner,
  requireOwnerOrLeader,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleAuthAdminRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, workflowService, broker, fileStore, webhooks, notifier, schedules,
    approvalPublicKey, approvalPrivateKey, feishuApproval,
    configDir, hubDeviceId, getOwnerToken, getHubUrl, curOwnerToken,
    enrichStateSnapshot, formatAgentsPublicList, loggedDeprecatedKit,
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

  // ---- 4. Skills 与脚本套件 ----
  if (method === "GET" && pathname === "/api/v1/skills") {
    const names = ["ah", "ah-inbox", "a2a-leader", "a2a-worker"].filter((n) =>
      fs.existsSync(path.join(SKILLS_ROOT, n, "SKILL.md"))
    );
    return sendJson(res, 200, { ok: true, skills: names });
  }

  let m = /^\/api\/v1\/skills\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (method === "GET" && m) {
    const skillFile = path.resolve(SKILLS_ROOT, m[1], "SKILL.md");
    if (!skillFile.startsWith(SKILLS_ROOT + path.sep) || !fs.existsSync(skillFile)) {
      return sendError(res, 404, "Skill 不存在", "not_found");
    }
    const md = fs.readFileSync(skillFile, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    res.end(md);
    return true;
  }

  m = /^\/api\/v1\/kit\/(a2a_check\.(?:py|sh))$/.exec(pathname);
  if (method === "GET" && m) {
    const kitPath = path.resolve(SKILLS_ROOT, "a2a-check", m[1]);
    if (!kitPath.startsWith(SKILLS_ROOT + path.sep) || !fs.existsSync(kitPath)) {
      return sendError(res, 404, "脚本不存在", "not_found");
    }
    // 保留老节点兼容并记录弃用观测日志（按文件+调用方去重限频，避免旧轮询节点刷屏），确认存量无访问后再下线
    const kitWarnKey = `${m[1]}:${actor.kind}:${actor.id || "-"}`;
    if (!loggedDeprecatedKit.has(kitWarnKey)) {
      loggedDeprecatedKit.add(kitWarnKey);
      console.warn?.(`[a2a-hub] deprecated /api/v1/kit/${m[1]} accessed by ${actor.kind}:${actor.id || "-"}`);
    }
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      Deprecation: "true",
    });
    res.end(fs.readFileSync(kitPath, "utf8"));
    return true;
  }


  if (method === "GET" && pathname === "/api/v1/admin/settings") {
    if (!requireOwner(res, actor)) return true;
    const appEnv = loadAppEnv(configDir);
    return sendJson(res, 200, {
      ok: true,
      hub_url: getHubUrl(),
      public_key: approvalPublicKey,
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
