// 控制台状态、长轮询与机主设置。

import crypto from "node:crypto";
import { loadAppEnv, writeLockedAppEnvVars } from "../../core/config.mjs";
import {
  maskSensitiveUrl,
  parseSensitiveSettingAction,
  readHostedTenantEnv,
} from "../../core/hosted-policy.mjs";
import { resolveApprovalSettings } from "../../core/approval-links.mjs";
import { buildHubBrief } from "../../core/hub-health.mjs";
import { isEnLocale, normalizeLocale, resolveHubLocale } from "../../core/i18n.mjs";
import { resolveNotifyOnState, sanitizeAlertDetail } from "../../core/notifier.mjs";
import { MAX_NOTIFY_TITLE_LEN, VALID_NOTIFY_URGENCIES, normalizeBarkOptions } from "../../core/notification-rules.mjs";
import { validateWebhookUrl } from "../../core/webhooks.mjs";
import { checkStrictLocalControlRequest } from "../loopback-login.mjs";
import { queryStatePendingPage } from "../state-views.mjs";
import {
  etagMatches,
  readJsonBody,
  requireOwner,
  requireOwnerOrLeader,
  sendError,
  sendJson,
} from "./helpers.mjs";

const SSE_BATCH_MS = 50;
const SSE_PING_MS = 25_000;

export async function handleAuthAdminRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, broker, wakeChannels, notifier, schedules,
    feishuApproval,
    configDir, getHubUrl, curOwnerToken,
    enrichStateSnapshot,
    issueLoopbackLoginCode, getListeningPort,
    hosted = false, hostedOutboundEnabled = true,
  } = ctx;

  // 本机回环 + 机主专用：供同机 ah ui 换取一次性登录码直达 /#local-node，禁止经代理或非回环调用。
  if (method === "POST" && pathname === "/api/v1/auth/loopback-login-code") {
    if (hosted) {
      return sendError(res, 403, "托管模式已禁用本机回环登录码", "hosted_feature_disabled");
    }
    if (!requireOwner(res, actor, "仅机主可签发本机一次性登录码")) return true;
    const port = typeof getListeningPort === "function" ? getListeningPort() : null;
    const check = checkStrictLocalControlRequest(req, port);
    if (!check.ok) {
      return sendError(res, 403, check.error || "仅允许本机回环直连签发登录码", check.reason || "local_control_forbidden");
    }
    if (typeof issueLoopbackLoginCode !== "function") {
      return sendError(res, 500, "本机登录码签发器未初始化", "loopback_login_unavailable");
    }
    const issued = issueLoopbackLoginCode();
    return sendJson(res, 200, {
      ok: true,
      code: issued.code,
      expires_at: issued.expiresAt,
      ttl_ms: issued.ttlMs,
    });
  }

  if (method === "GET" && pathname === "/api/v1/status/brief") {
    if (!requireOwnerOrLeader(res, actor, "仅机主或 Leader Agent 可查看中台健康简报")) return true;
    if (actor.kind === "agent") store.touchAgentSeen(actor.id);
    return sendJson(
      res,
      200,
      buildHubBrief({
        store,
        broker,
        schedules,
        wakeChannels,
        hubUrlResolver: getHubUrl,
        notifier,
        configDir,
        processEnv: ctx.processEnv,
      })
    );
  }

  if (method === "GET" && pathname === "/api/v1/state") {
    if (!requireOwner(res, actor)) return true;
    if (typeof ctx.getCachedStatePayload === "function") {
      const entry = ctx.getCachedStatePayload();
      return sendJson(
        res,
        200,
        null,
        { "Cache-Control": "private, no-cache" },
        { req, etag: entry.etag, preSerializedJson: entry.jsonBuf }
      );
    }
    const snap = enrichStateSnapshot();
    const payload = hosted ? { ok: true, hosted: true, ...snap } : { ok: true, ...snap };
    // 基于真实响应内容摘要生成弱 ETag（排除逐毫秒递增的 now/server_time/overdue_ms/duration_ms），
    // 既能命中 304 省流，又能即时感知仅依赖时间或内存 presence 的在线状态/定时健康变化。
    const canonical = JSON.stringify(payload, (k, v) =>
      k === "now" || k === "server_time" || k === "overdue_ms" || k === "duration_ms" ? undefined : v
    );
    const digest = crypto.createHash("sha1").update(canonical).digest("hex").slice(0, 16);
    const etag = `W/"state-${snap.seq}-${digest}"`;
    return sendJson(res, 200, payload, { "Cache-Control": "private, no-cache" }, { req, etag });
  }

  if (method === "GET" && pathname === "/api/v1/state/pending") {
    if (!requireOwner(res, actor)) return true;
    const limit = Number(url.searchParams.get("limit") || 50);
    if (!Number.isSafeInteger(limit) || limit < 1) return sendError(res, 400, "limit 必须为正整数", "invalid_limit");
    const result = queryStatePendingPage(store, {
      kind: url.searchParams.get("kind") || "",
      state: url.searchParams.get("state") || "",
      limit,
      cursor: url.searchParams.get("cursor") || null,
    });
    if (!result) {
      return sendError(res, 400, "kind 仅支持 actions、confirms 或 unresolved_failed", "invalid_kind");
    }
    return sendJson(res, 200, { ok: true, ...result }, { "Cache-Control": "private, no-cache" });
  }

  if (method === "GET" && pathname === "/api/v1/events") {
    if (!requireOwner(res, actor)) return true;
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    let closed = false;
    let batchTimer = null;
    let pingTimer = null;
    let batch = [];
    let batchMaxSeq = broker.currentSeq();

    const safeWrite = (chunk) => {
      if (closed || res.destroyed || res.writableEnded) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const flushBatch = () => {
      batchTimer = null;
      if (closed || batch.length === 0) return;
      const events = batch;
      batch = [];
      const payload = JSON.stringify({ seq: batchMaxSeq, events });
      safeWrite(`event: delta\ndata: ${payload}\n\n`);
    };

    const unsubscribe = typeof broker.subscribe === "function"
      ? broker.subscribe((ev) => {
          if (closed || !ev) return;
          const evSeq = Number(ev.seq || 0);
          if (evSeq > batchMaxSeq) batchMaxSeq = evSeq;
          batch.push({
            type: ev.type || "",
            taskId: ev.taskId || "",
            contextId: ev.contextId || "",
            agentId: ev.agentId || "",
            deviceId: ev.deviceId || "",
            state: ev.state || "",
            ...(ev.scheduleId ? { scheduleId: ev.scheduleId } : {}),
            ...(ev.type === "task.progress" && ev.progress && typeof ev.progress === "object"
              ? { progress: ev.progress, updatedAt: Number(ev.updatedAt || Date.now()) }
              : {}),
          });
          if (!batchTimer) {
            // 50ms 合并窗口：高并发扇出或状态连跳时聚合成单次 delta 推送，避免浏览器高频重刷
            batchTimer = setTimeout(flushBatch, SSE_BATCH_MS);
            if (typeof batchTimer.unref === "function") batchTimer.unref();
          }
        })
      : () => {};

    let unregSse = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unregSse();
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      batch = [];
      unsubscribe();
      req.off("close", cleanup);
      res.off("close", cleanup);
      res.off("error", cleanup);
    };

    unregSse = typeof ctx.registerSse === "function"
      ? ctx.registerSse(() => {
          cleanup();
          try {
            if (!res.writableEnded && !res.destroyed) res.end();
          } catch {}
        })
      : () => {};

    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    pingTimer = setInterval(() => {
      safeWrite(": ping\n\n");
    }, SSE_PING_MS);
    if (typeof pingTimer.unref === "function") pingTimer.unref();

    safeWrite(`event: ready\ndata: ${JSON.stringify({ seq: batchMaxSeq })}\n\n`);
    return true;
  }

  if (method === "GET" && pathname === "/api/v1/poll") {
    if (!requireOwner(res, actor)) return true;
    const since = Number(url.searchParams.get("since") || 0);
    const timeout = Number(url.searchParams.get("timeout") || 30);
    const ac = new AbortController();
    const unregPoll = typeof ctx.registerLongPoll === "function" ? ctx.registerLongPoll(ac) : () => {};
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
      unregPoll();
      req.off("close", onAbort);
    }
    if (resWait.aborted || ac.signal.aborted) {
      if (!res.destroyed && !res.writableEnded) {
        if (req.destroyed || req.aborted) return true;
        return sendJson(
          res,
          503,
          { ok: false, error: "runtime_draining", message: "租户运行时正在排空，请稍后重试" },
          { "Retry-After": "1" }
        );
      }
      return true;
    }
    if (res.destroyed || res.writableEnded) return true;
    return sendJson(res, 200, { ok: true, ...resWait });
  }

  if (method === "GET" && pathname === "/api/v1/admin/settings") {
    if (!requireOwner(res, actor)) return true;
    // 托管模式下严格只读本租户白名单配置，绝不合并宿主机 process.env。
    const appEnv = hosted ? readHostedTenantEnv(configDir, ctx.processEnv) : loadAppEnv(configDir);
    const notifyStatus = notifier && typeof notifier.getNotifyStatus === "function"
      ? notifier.getNotifyStatus()
      : resolveNotifyOnState({ env: appEnv, configDir, processEnv: ctx.processEnv });
    const feishuWebhookRaw = appEnv.AH_FEISHU_WEBHOOK || "";
    const barkUrlRaw = appEnv.AH_BARK_URL || "";
    const notifyWebhookRaw = appEnv.AH_NOTIFY_WEBHOOK || "";
    return sendJson(res, 200, {
      ok: true,
      hub_url: getHubUrl(),
      auth_required: hosted ? true : Boolean(curOwnerToken),
      ...(hosted
        ? {
            hosted: true,
            public_url_locked: true,
            outbound_enabled: Boolean(hostedOutboundEnabled),
          }
        : {}),
      locale: normalizeLocale(appEnv.AH_LOCALE),
      notifier: {
        feishu_webhook: hosted ? maskSensitiveUrl(feishuWebhookRaw) : feishuWebhookRaw,
        feishu_webhook_set: Boolean(feishuWebhookRaw),
        bark_url: hosted ? maskSensitiveUrl(barkUrlRaw) : barkUrlRaw,
        bark_url_set: Boolean(barkUrlRaw),
        telegram_bot_token_set: Boolean(appEnv.AH_TELEGRAM_BOT_TOKEN),
        telegram_chat_id: appEnv.AH_TELEGRAM_CHAT_ID || "",
        notify_webhook: hosted ? maskSensitiveUrl(notifyWebhookRaw) : notifyWebhookRaw,
        notify_webhook_set: Boolean(notifyWebhookRaw),
        notify_on: notifyStatus.notify_on,
        notify_muted: notifyStatus.notify_muted,
        notify_on_source: notifyStatus.notify_on_source,
        notify_on_invalid: Boolean(notifyStatus.notify_on_invalid),
        ...(notifyStatus.notify_on_invalid && notifyStatus.notify_on_raw ? { notify_on_raw: notifyStatus.notify_on_raw } : {}),
      },
      approval: (() => {
        const a = resolveApprovalSettings(appEnv);
        return {
          links_enabled: a.linksEnabled,
          link_ttl_min: a.linkTtlMin,
          timeout_min: a.timeoutMin,
        };
      })(),
      feishu_app: hosted
        ? {
            app_id: "",
            app_secret_set: false,
            approvers: "",
            chat_id: "",
            status: { configured: false, state: "disabled", hosted_disabled: true },
          }
        : {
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
    const notifierUpdates = {};

    if (hosted) {
      if (body.public_url !== undefined) {
        const reqPublicUrl = String(body.public_url || "").trim().replace(/\/+$/, "");
        if (reqPublicUrl !== getHubUrl()) {
          return sendError(res, 403, "托管模式下公网地址由平台固定，不可修改", "hosted_public_url_locked");
        }
      }
      if (
        (body.feishu_app_id !== undefined && String(body.feishu_app_id || "").trim() !== "") ||
        (body.feishu_app_secret !== undefined && String(body.feishu_app_secret || "").trim() !== "") ||
        (body.feishu_approvers !== undefined && String(body.feishu_approvers || "").trim() !== "") ||
        (body.feishu_chat_id !== undefined && String(body.feishu_chat_id || "").trim() !== "")
      ) {
        return sendError(res, 403, "托管模式已禁用飞书应用审批长连接配置", "hosted_feature_disabled");
      }

      const sensitiveSpecs = [
        ["feishu_webhook", "AH_FEISHU_WEBHOOK", true],
        ["bark_url", "AH_BARK_URL", true],
        ["telegram_bot_token", "AH_TELEGRAM_BOT_TOKEN", false],
        ["notify_webhook", "AH_NOTIFY_WEBHOOK", true],
      ];
      for (const [field, envKey, isUrl] of sensitiveSpecs) {
        const parsed = parseSensitiveSettingAction(body[field], body[`clear_${field}`] === true);
        if (!parsed.ok) {
          return sendError(res, 400, `${field}: ${parsed.error}`, parsed.code || "invalid_setting");
        }
        if (parsed.action === "delete") {
          updates[envKey] = null;
          notifierUpdates[envKey] = "";
        } else if (parsed.action === "update") {
          if (isUrl) {
            const chk = validateWebhookUrl(parsed.value);
            if (!chk.ok) return sendError(res, 400, `${envKey}: ${chk.error}`, "invalid_url");
          }
          updates[envKey] = parsed.value;
          notifierUpdates[envKey] = parsed.value;
        }
      }
      if (body.telegram_chat_id !== undefined) {
        const chatId = String(body.telegram_chat_id || "").trim();
        updates.AH_TELEGRAM_CHAT_ID = chatId || null;
        notifierUpdates.AH_TELEGRAM_CHAT_ID = chatId;
      }
    } else {
      if (body.feishu_webhook !== undefined) {
        updates.AH_FEISHU_WEBHOOK = String(body.feishu_webhook || "").trim();
        notifierUpdates.AH_FEISHU_WEBHOOK = updates.AH_FEISHU_WEBHOOK;
      }
      if (body.bark_url !== undefined) {
        updates.AH_BARK_URL = String(body.bark_url || "").trim();
        notifierUpdates.AH_BARK_URL = updates.AH_BARK_URL;
      }
      if (body.telegram_bot_token !== undefined && body.telegram_bot_token !== "") {
        updates.AH_TELEGRAM_BOT_TOKEN = String(body.telegram_bot_token).trim();
        notifierUpdates.AH_TELEGRAM_BOT_TOKEN = updates.AH_TELEGRAM_BOT_TOKEN;
      }
      if (body.telegram_chat_id !== undefined) {
        updates.AH_TELEGRAM_CHAT_ID = String(body.telegram_chat_id || "").trim();
        notifierUpdates.AH_TELEGRAM_CHAT_ID = updates.AH_TELEGRAM_CHAT_ID;
      }
      if (body.notify_webhook !== undefined) {
        updates.AH_NOTIFY_WEBHOOK = String(body.notify_webhook || "").trim();
        notifierUpdates.AH_NOTIFY_WEBHOOK = updates.AH_NOTIFY_WEBHOOK;
      }
      if (body.public_url !== undefined) updates.AH_PUBLIC_URL = String(body.public_url || "").trim().replace(/\/+$/, "");
    }

    if (body.notify_on !== undefined) {
      const mode = String(body.notify_on ?? "").trim().toLowerCase();
      if (!mode) {
        updates.AH_NOTIFY_ON = "action";
      } else if (mode === "all" || mode === "action") {
        updates.AH_NOTIFY_ON = mode;
      } else if (["off", "none", "false", "0", "disabled", "no"].includes(mode)) {
        updates.AH_NOTIFY_ON = "off";
      } else {
        return sendError(
          res,
          400,
          `无效的 notify_on "${String(body.notify_on).slice(0, 40)}"（仅支持 action / all / off）`,
          "invalid_notify_on"
        );
      }
      notifierUpdates.AH_NOTIFY_ON = updates.AH_NOTIFY_ON;
    }
    if (body.locale !== undefined) {
      const rawLoc = String(body.locale ?? "").trim();
      if (!rawLoc || rawLoc.toLowerCase() === "auto") {
        updates.AH_LOCALE = "";
      } else {
        const normLoc = normalizeLocale(rawLoc);
        if (!normLoc) {
          return sendError(
            res,
            400,
            `无效的 locale "${rawLoc.slice(0, 32)}"（仅支持 auto / zh-CN / en）`,
            "invalid_locale"
          );
        }
        updates.AH_LOCALE = normLoc;
      }
    }
    if (body.approval_links !== undefined) updates.AH_APPROVAL_LINKS = body.approval_links ? "1" : "0";
    if (body.approval_link_ttl_min !== undefined) {
      updates.AH_APPROVAL_LINK_TTL_MIN = String(resolveApprovalSettings({ AH_APPROVAL_LINK_TTL_MIN: body.approval_link_ttl_min }).linkTtlMin);
    }
    if (body.approval_timeout_min !== undefined) {
      updates.AH_APPROVAL_TIMEOUT_MIN = String(resolveApprovalSettings({ AH_APPROVAL_TIMEOUT_MIN: body.approval_timeout_min }).timeoutMin);
    }
    const feishuKeys = [];
    if (!hosted) {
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
    }

    if (Object.keys(updates).length > 0) {
      writeLockedAppEnvVars(configDir, updates);
    }
    if (notifier && Object.keys(notifierUpdates).length > 0) notifier.updateEnv(notifierUpdates);
    if (!hosted && feishuApproval && feishuKeys.length) await feishuApproval.reload();
    return sendJson(res, 200, { ok: true, notifier: notifier ? notifier.configuredChannels() : {} });
  }

  if (method === "POST" && pathname === "/api/v1/admin/notifier-test") {
    if (!requireOwner(res, actor)) return true;
    if (hosted && !hostedOutboundEnabled) {
      return sendError(res, 403, "托管模式默认关闭未隔离出站通知", "hosted_outbound_disabled");
    }
    if (!notifier) return sendError(res, 400, "Notifier 未初始化", "no_notifier");
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "请求体必须是 JSON 对象", "invalid_body");
    }
    if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
      return sendError(res, 400, "title 必须是字符串", "invalid_body");
    }
    if (body.body !== undefined && body.body !== null && typeof body.body !== "string") {
      return sendError(res, 400, "body 必须是字符串", "invalid_body");
    }
    if (body.urgency !== undefined && body.urgency !== null && typeof body.urgency !== "string") {
      return sendError(res, 400, "urgency 必须是字符串", "invalid_body");
    }
    const rawUrgency = typeof body.urgency === "string" ? body.urgency.trim().toLowerCase() : "";
    const urgency = VALID_NOTIFY_URGENCIES.has(rawUrgency) && rawUrgency !== "none" ? rawUrgency : null;
    const hubEn = isEnLocale(resolveHubLocale({ env: ctx.env, configDir, processEnv: ctx.processEnv }));
    const title = typeof body.title === "string" && body.title.trim()
      ? sanitizeAlertDetail(body.title, MAX_NOTIFY_TITLE_LEN)
      : (hubEn ? "a2a-hub · Test Alert" : "a2a-hub · 通知测试");
    const msgBody = typeof body.body === "string" && body.body.trim()
      ? sanitizeAlertDetail(body.body, 240)
      : (hubEn
          ? "If you received this message, your owner notification channel is configured correctly."
          : "如果你收到这条消息，说明机主推送通道配置成功。");
    const bark = body.bark !== undefined && body.bark !== null ? normalizeBarkOptions(body.bark) : null;
    const r = await notifier.sendAlert({
      title,
      body: msgBody,
      link: getHubUrl(),
      ...(bark ? { bark } : {}),
      ...(urgency ? { urgency } : {}),
    });
    const notifyStatus = typeof notifier.getNotifyStatus === "function"
      ? notifier.getNotifyStatus()
      : { notify_on: "action", notify_muted: false, notify_on_source: "default", notify_on_invalid: false };
    return sendJson(res, 200, {
      ok: true,
      result: r,
      channels: r.channels || [],
      notify_on: notifyStatus.notify_on,
      notify_muted: notifyStatus.notify_muted,
      notify_on_source: notifyStatus.notify_on_source,
      notify_on_invalid: Boolean(notifyStatus.notify_on_invalid),
      ...(notifyStatus.notify_muted
        ? { warning: `当前全局通知处于关闭状态 (AH_NOTIFY_ON=${notifyStatus.notify_on})，测试推送仍会执行，但正式自动通知将被静音。` }
        : {}),
    });
  }
  return false;
}
