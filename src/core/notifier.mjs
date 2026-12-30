// 外部机主告警通知器（飞书自定义群机器人 / Bark / Telegram / 通用 Webhook）。
// 默认仅在需要机主介入（auth-required / input-required / failed）时主动推送，避免完成态轰炸。

import path from "node:path";
import { validateWebhookUrl } from "./webhooks.mjs";
import { BROWSER_USER_AGENT, readEnvFileCached } from "./config.mjs";
import { createDisabledHostedOutboundSender, createHostedOutboundDisabledError } from "./hosted-policy.mjs";
import {
  EgressConcurrencyLimiter,
  HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES,
  HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
  HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
  HOSTED_EGRESS_DEFAULT_TIMEOUT_MS,
  HOSTED_EGRESS_MAX_BODY_BYTES,
  HOSTED_EGRESS_MAX_TIMEOUT_MS,
  sendStrictPublicHttpsRequest,
} from "./safe-https.mjs";
import { isBareWrapperErrorText, normalizeFailureClass } from "./failure-classify.mjs";
import { isEnLocale, localizeHubEventTitle, localizeHubSystemText, resolveHubLocale } from "./i18n.mjs";
import {
  BARK_CONTROL_CHARS_RE,
  BARK_LEVELS,
  BARK_SOUND_RE,
  MAX_NOTIFY_BARK_GROUP_LEN,
  MAX_NOTIFY_TITLE_LEN,
  VALID_NOTIFY_URGENCIES,
  sanitizeAlertDetail,
  sanitizeDeliverableUrl,
} from "./notification-rules.mjs";

export { sanitizeAlertDetail };

function formatNotificationDeliverables(rawList, en = false) {
  if (!Array.isArray(rawList) || !rawList.length) return "";
  const lines = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const cleanUrl = sanitizeDeliverableUrl(item.url, 240);
    if (!cleanUrl || seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);
    const fallbackLabel = en ? "Link" : "链接";
    const label = sanitizeAlertDetail(item.label || item.title || item.type || fallbackLabel, 40) || fallbackLabel;
    lines.push(`- ${label}: ${cleanUrl}`);
    if (lines.length >= 2) break;
  }
  return lines.length ? `${en ? "Deliverables" : "交付物"}:\n${lines.join("\n")}` : "";
}

const COORD_TASK_SOURCES = new Set(["coordinator", "coordinator_wakeup", "coordinator_subtask"]);
const DEFAULT_RETRY_DELAYS_MS = [400, 1200];

// 托管模式下已由严格公网 HTTPS 443 内核覆盖的通知渠道白名单；未覆盖的渠道默认关闭。
export const HOSTED_COVERED_NOTIFY_CHANNELS = new Set(["feishu", "bark", "telegram", "webhook"]);
export const HOSTED_NOTIFIER_MAX_ATTEMPTS = 3;
const HOSTED_NOTIFIER_MAX_RETRY_DELAY_MS = 2000;
const UNSAFE_TELEGRAM_TOKEN_RE = /[\s/?#@\r\n\0\\]/;

const NON_RETRYABLE_NOTIFY_EGRESS_CODES = new Set([
  "ssrf_blocked",
  "ssrf_fake_ip_blocked",
  "redirect_blocked",
  "invalid_webhook_url",
  "invalid_callback_url",
  "invalid_check_url",
  "invalid_proxy_config",
  "response_body_too_large",
  "egress_concurrency_limited",
  "channel_disabled",
  "hosted_outbound_disabled",
  "CANCELLED_BY_CALLER",
]);

// 渠道报错与日志脱敏：除常规 Token 外，剥离 URL 路径密钥（Bark device_key / Telegram bot token / Webhook URL）
export function sanitizeChannelError(raw, maxLen = 160) {
  const masked = String(raw || "")
    .replace(/\/bot[0-9]+:[A-Za-z0-9._-]+/gi, "/bot[REDACTED]")
    .replace(/(https?:\/\/[^/\s?#]+)(?:\/[^\s?#]*)?(?:\?[^\s#]*)?/gi, "$1/[REDACTED]");
  return sanitizeAlertDetail(masked, maxLen);
}

const MUTED_NOTIFY_VALUES = new Set(["off", "none", "false", "0", "disabled", "no"]);
const VALID_NOTIFY_ON_VALUES = new Set(["action", "all", ...MUTED_NOTIFY_VALUES]);

export function resolveNotifyOnState({ env = {}, configDir = null, processEnv = null } = {}) {
  const procRaw = processEnv && typeof processEnv === "object" ? processEnv.AH_NOTIFY_ON : undefined;
  let fileRaw;
  if (configDir) {
    try {
      fileRaw = readEnvFileCached(path.join(configDir, "app.env"))?.AH_NOTIFY_ON;
    } catch {
      fileRaw = undefined;
    }
  }
  let raw = "action";
  let source = "default";
  if (procRaw !== undefined && String(procRaw).trim() !== "") {
    raw = procRaw;
    source = "process_env";
  } else if (fileRaw !== undefined && String(fileRaw).trim() !== "") {
    raw = fileRaw;
    source = "app_env";
  } else if (env && env.AH_NOTIFY_ON !== undefined && String(env.AH_NOTIFY_ON).trim() !== "") {
    raw = env.AH_NOTIFY_ON;
    source = configDir ? "app_env" : "process_env";
  }
  const normalized = String(raw || "action").trim().toLowerCase() || "action";
  const isKnown = VALID_NOTIFY_ON_VALUES.has(normalized);
  const isMuted = MUTED_NOTIFY_VALUES.has(normalized);
  return {
    notify_on: isKnown ? normalized : "action",
    notify_muted: isMuted,
    notify_on_source: source,
    notify_on_invalid: !isKnown,
    ...(!isKnown ? { notify_on_raw: String(raw).trim().slice(0, 64) } : {}),
  };
}

// 跨渠道语义化紧急度映射：Bark 用级别/响铃表达，飞书/Telegram 用标题前缀表达，Webhook 带结构化 urgency 字段。
export function resolveUrgencyChannelOptions(urgency, customBark = null, { locale = "zh-CN" } = {}) {
  const en = isEnLocale(locale);
  const cleanCustom = customBark && typeof customBark === "object" && !Array.isArray(customBark) ? { ...customBark } : null;
  if (urgency === undefined || urgency === null || urgency === "") {
    return {
      urgency: null,
      bark: cleanCustom,
      titlePrefix: "",
      webhookUrgency: null,
    };
  }
  const u = String(urgency).trim().toLowerCase();
  if (!VALID_NOTIFY_URGENCIES.has(u)) {
    return {
      urgency: "normal",
      bark: { level: "active", ...(cleanCustom || {}) },
      titlePrefix: "",
      webhookUrgency: "normal",
    };
  }
  if (u === "none") return null;

  let baseBark;
  let titlePrefix = "";
  if (u === "low") {
    baseBark = { level: "passive" };
  } else if (u === "normal") {
    baseBark = { level: "active" };
  } else if (u === "high") {
    baseBark = { level: "timeSensitive" };
    titlePrefix = en ? "[High] " : "[重要] ";
  } else {
    baseBark = { level: "critical", sound: "alarm", call: true, volume: 8 };
    titlePrefix = en ? "[Urgent] " : "[紧急] ";
  }
  return {
    urgency: u,
    bark: cleanCustom ? { ...baseBark, ...cleanCustom } : baseBark,
    titlePrefix,
    webhookUrgency: u,
  };
}

function applyTitleUrgencyPrefix(title, titlePrefix) {
  const base = String(title || "").trim();
  if (!titlePrefix) return base;
  if (/\[(?:重要|紧急|High|Urgent)\]/i.test(base)) return base;
  return `${titlePrefix}${base}`.slice(0, MAX_NOTIFY_TITLE_LEN);
}

function sleepMs(ms, signal = null) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay === 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    if (typeof t.unref === "function") t.unref();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export class ExternalNotifier {
  constructor(
    env = {},
    {
      fetchFn = globalThis.fetch,
      hubUrlResolver = null,
      approvalLinkResolver = null,
      logger = console,
      retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
      onDeliverySettled = null,
      configDir = null,
      processEnv = null,
      hosted = false,
      outboundEnabled = undefined,
      egress = null,
      lookupFn = null,
      requestFn = null,
      httpSender = null,
      timeoutMs = 8000,
      maxResponseBytes = null,
      maxAttempts = null,
      maxConcurrent = null,
      maxQueued = null,
      allowedChannels = null,
      disabledChannels = null,
    } = {}
  ) {
    this.env = { ...env };
    this.fetchFn = fetchFn;
    this.hubUrlResolver = hubUrlResolver;
    // (event) => 一次性审批链接 URL 或空串；未开启审批链接时返回空串
    this.approvalLinkResolver = approvalLinkResolver;
    this.logger = logger;
    this.hosted = Boolean(hosted);

    const egressCfg = egress && typeof egress === "object" ? egress : {};
    this._outboundDisabled = Boolean(
      this.hosted &&
      (outboundEnabled === false || egressCfg.outboundEnabled === false || egressCfg.disabled === true)
    );
    this._lookupFn = this._outboundDisabled
      ? null
      : (typeof lookupFn === "function" ? lookupFn : (typeof egressCfg.lookupFn === "function" ? egressCfg.lookupFn : null));
    this._requestFn = this._outboundDisabled
      ? null
      : (typeof requestFn === "function" ? requestFn : (typeof egressCfg.requestFn === "function" ? egressCfg.requestFn : null));
    this._httpSender = this._outboundDisabled
      ? createDisabledHostedOutboundSender("notifier")
      : typeof httpSender === "function"
        ? httpSender
        : typeof egressCfg.httpSender === "function"
          ? egressCfg.httpSender
          : sendStrictPublicHttpsRequest;

    const rawTimeout = Number(egressCfg.timeoutMs ?? timeoutMs ?? HOSTED_EGRESS_DEFAULT_TIMEOUT_MS);
    this.timeoutMs = this.hosted
      ? Math.min(Math.max(Number.isFinite(rawTimeout) ? Math.trunc(rawTimeout) : HOSTED_EGRESS_DEFAULT_TIMEOUT_MS, 100), HOSTED_EGRESS_MAX_TIMEOUT_MS)
      : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : 8000);

    const rawMaxBody = Number(maxResponseBytes ?? egressCfg.maxResponseBytes ?? HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES);
    this.maxResponseBytes = this.hosted
      ? Math.min(Math.max(Number.isFinite(rawMaxBody) ? Math.trunc(rawMaxBody) : HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES, 1), HOSTED_EGRESS_MAX_BODY_BYTES)
      : Math.max(Number.isFinite(rawMaxBody) ? Math.trunc(rawMaxBody) : HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES, 1);

    const rawDelays = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
    this.retryDelaysMs = this.hosted
      ? rawDelays.slice(0, HOSTED_NOTIFIER_MAX_ATTEMPTS - 1).map((n) => Math.min(Math.max(0, Number(n) || 0), HOSTED_NOTIFIER_MAX_RETRY_DELAY_MS))
      : rawDelays.map((n) => Math.max(0, Number(n) || 0));

    const defaultMaxAttempts = 1 + this.retryDelaysMs.length;
    const rawAttempts = Number(maxAttempts ?? egressCfg.maxAttempts ?? defaultMaxAttempts);
    this.maxAttempts = this.hosted
      ? Math.min(Math.max(Number.isFinite(rawAttempts) ? Math.trunc(rawAttempts) : defaultMaxAttempts, 1), HOSTED_NOTIFIER_MAX_ATTEMPTS)
      : defaultMaxAttempts;

    this._limiter = this.hosted
      ? egressCfg.limiter instanceof EgressConcurrencyLimiter
        ? egressCfg.limiter
        : new EgressConcurrencyLimiter({
            maxConcurrent: maxConcurrent ?? egressCfg.maxConcurrent ?? HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
            maxQueued: maxQueued ?? egressCfg.maxQueued ?? HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
            hosted: true,
          })
      : null;

    // 托管渠道策略：仅放行已覆盖的公网 HTTPS 渠道，支持按渠道独立启停，互不影响其他渠道或租户。
    const rawAllowed = allowedChannels ?? egressCfg.allowedChannels;
    if (this.hosted) {
      if (Array.isArray(rawAllowed) || rawAllowed instanceof Set) {
        this._allowedChannels = new Set(
          [...rawAllowed].map((c) => String(c || "").trim().toLowerCase()).filter((c) => HOSTED_COVERED_NOTIFY_CHANNELS.has(c))
        );
      } else {
        this._allowedChannels = new Set(HOSTED_COVERED_NOTIFY_CHANNELS);
      }
    } else {
      this._allowedChannels = null;
    }

    const rawDisabled = disabledChannels ?? egressCfg.disabledChannels;
    this._disabledChannels = new Set(
      Array.isArray(rawDisabled) || rawDisabled instanceof Set
        ? [...rawDisabled].map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)
        : []
    );

    this.onDeliverySettled = typeof onDeliverySettled === "function" ? onDeliverySettled : null;
    this.configDir = configDir || null;
    this.processEnv = processEnv && typeof processEnv === "object" ? processEnv : null;
    this._stopped = false;
    this._stopController = new AbortController();
    this._dedupe = new Map();
  }

  isChannelEnabled(channel) {
    if (this._stopped || this._outboundDisabled) return false;
    const ch = String(channel || "").trim().toLowerCase();
    if (!ch) return false;
    if (this._disabledChannels.has(ch)) return false;
    if (this.hosted) {
      return Boolean(this._allowedChannels && this._allowedChannels.has(ch));
    }
    return true;
  }

  _outboundDisabledChannelResult(channel, attempts = 0, startedAt = Date.now()) {
    const err = createHostedOutboundDisabledError("notifier");
    return {
      channel,
      ok: false,
      status: 0,
      business_code: null,
      code: err.code,
      disabled: true,
      error: err.message,
      attempts,
      latency_ms: Math.max(0, Date.now() - startedAt),
    };
  }

  setChannelEnabled(channel, enabled) {
    const ch = String(channel || "").trim().toLowerCase();
    if (!ch) return false;
    if (enabled) {
      this._disabledChannels.delete(ch);
    } else {
      this._disabledChannels.add(ch);
    }
    return this.isChannelEnabled(ch);
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._stopController.abort();
  }

  // 从本实例已配置的 URL/Token 中提取敏感凭据片段，防止上游回显裸密钥（无 URL 前缀）时经报错外泄
  _configuredSecretTokens() {
    const tokens = new Set();
    const tgToken = String(this.env?.AH_TELEGRAM_BOT_TOKEN || "").trim();
    if (tgToken.length >= 6) tokens.add(tgToken);
    for (const rawUrl of [
      this.env?.AH_BARK_URL,
      this.env?.AH_FEISHU_WEBHOOK,
      this.env?.AH_NOTIFY_WEBHOOK,
    ]) {
      const s = String(rawUrl || "").trim();
      if (!s) continue;
      try {
        const u = new URL(s);
        for (const seg of u.pathname.split("/").filter(Boolean)) {
          if (seg.length >= 6 && seg !== "open-apis" && seg !== "hook" && seg !== "push") {
            tokens.add(seg);
          }
        }
        for (const [, val] of u.searchParams.entries()) {
          if (val && val.length >= 6) tokens.add(val);
        }
      } catch {
        /* 忽略非法 URL 解析 */
      }
    }
    return [...tokens].sort((a, b) => b.length - a.length);
  }

  _sanitizeError(raw, maxLen = 160) {
    let text = String(raw || "");
    for (const secret of this._configuredSecretTokens()) {
      if (text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
      }
    }
    return sanitizeChannelError(text, maxLen);
  }

  _notifyDeliverySettled(payload) {
    if (typeof this.onDeliverySettled !== "function") return;
    try {
      this.onDeliverySettled(payload);
    } catch {}
  }

  _dispatchAlert(opts) {
    void this.sendAlert(opts)
      .then((res) => {
        if (res && Number(res.total || 0) > 0 && !res.ok) {
          this.logger?.warn?.(`[notifier] 告警推送全部通道失败 (${opts.title || opts.event?.type || "alert"})`);
        }
        const total = Number(res?.total || 0);
        const sent = Number(res?.sent || 0);
        const status = total === 0
          ? "no_channels"
          : sent === total
            ? "sent"
            : sent > 0
              ? "partial"
              : "failed";
        const errSummary = (res?.channels || [])
          .filter((c) => !c.ok && c.error)
          .map((c) => `${c.channel}:${c.error}`)
          .join("; ");
        this._notifyDeliverySettled({
          event: opts.event || {},
          title: opts.title || "",
          status,
          reason: total === 0 ? "no_channels_configured" : "",
          error: errSummary || "",
          notifyOn: this.getNotifyStatus().notify_on,
          result: res,
        });
      })
      .catch((err) => {
        const safeErr = sanitizeChannelError(err?.message || err);
        this.logger?.warn?.(`[notifier] 告警推送异常 (${opts.title || opts.event?.type || "alert"}): ${safeErr}`);
        this._notifyDeliverySettled({
          event: opts.event || {},
          title: opts.title || "",
          status: "failed",
          reason: "exception",
          error: safeErr,
          notifyOn: this.getNotifyStatus().notify_on,
          result: null,
        });
      });
  }

  updateEnv(nextEnv = {}) {
    this.env = { ...this.env, ...nextEnv };
    // 进程级环境变量 AH_NOTIFY_ON 优先级高于 app.env 写入，避免控制台修改产生与重启后不一致的幻觉
    if (this.processEnv?.AH_NOTIFY_ON !== undefined && String(this.processEnv.AH_NOTIFY_ON).trim() !== "") {
      this.env.AH_NOTIFY_ON = this.processEnv.AH_NOTIFY_ON;
    }
  }

  getNotifyStatus() {
    return resolveNotifyOnState({
      env: this.env,
      configDir: this.configDir,
      processEnv: this.processEnv,
    });
  }

  _remember(key, ttlMs = 30_000) {
    const now = Date.now();
    const prev = this._dedupe.get(key);
    if (prev && now - prev < ttlMs) return false;
    this._dedupe.set(key, now);
    if (this._dedupe.size > 1000) {
      const first = this._dedupe.keys().next().value;
      if (first) this._dedupe.delete(first);
    }
    return true;
  }

  _deepLink(event) {
    const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
    if (!base) return "";
    const qs = new URLSearchParams();
    if (event.contextId) qs.set("thread", event.contextId);
    if (event.taskId) qs.set("task", event.taskId);
    return `${base}/?${qs.toString()}`;
  }

  configuredChannels() {
    const e = this.env;
    const ns = this.getNotifyStatus();
    return {
      feishu: Boolean(e.AH_FEISHU_WEBHOOK) && this.isChannelEnabled("feishu"),
      bark: Boolean(e.AH_BARK_URL) && this.isChannelEnabled("bark"),
      telegram: Boolean(e.AH_TELEGRAM_BOT_TOKEN && e.AH_TELEGRAM_CHAT_ID) && this.isChannelEnabled("telegram"),
      webhook: Boolean(e.AH_NOTIFY_WEBHOOK) && this.isChannelEnabled("webhook"),
      notify_on: ns.notify_on,
      notify_muted: ns.notify_muted,
      notify_on_source: ns.notify_on_source,
      notify_on_invalid: Boolean(ns.notify_on_invalid),
      ...(ns.notify_on_invalid && ns.notify_on_raw ? { notify_on_raw: ns.notify_on_raw } : {}),
    };
  }

  _isEn() {
    return isEnLocale(
      resolveHubLocale({
        env: this.env,
        configDir: this.configDir,
        processEnv: this.processEnv,
      })
    );
  }

  async sendAlert({ title, body, link = "", approvalUrl = "", bark = null, urgency = null, event = {} } = {}) {
    const e = this.env;
    if (this._outboundDisabled) {
      const err = createHostedOutboundDisabledError("notifier");
      const channels = [];
      if (e.AH_FEISHU_WEBHOOK) channels.push(this._outboundDisabledChannelResult("feishu"));
      if (e.AH_BARK_URL) channels.push(this._outboundDisabledChannelResult("bark"));
      if (e.AH_TELEGRAM_BOT_TOKEN && e.AH_TELEGRAM_CHAT_ID) channels.push(this._outboundDisabledChannelResult("telegram"));
      if (e.AH_NOTIFY_WEBHOOK) channels.push(this._outboundDisabledChannelResult("webhook"));
      return {
        ok: false,
        skipped: true,
        disabled: true,
        code: err.code,
        error: err.message,
        sent: 0,
        total: channels.length,
        channels,
      };
    }
    const en = this._isEn();
    const urgencyOpts = resolveUrgencyChannelOptions(urgency, bark, { locale: en ? "en" : "zh-CN" });
    if (urgencyOpts === null) {
      return { ok: true, sent: 0, total: 0, channels: [], suppressed: true };
    }
    const effectiveBark = urgencyOpts.bark;
    const textTitle = applyTitleUrgencyPrefix(title, urgencyOpts.titlePrefix);

    const channelTasks = [];
    const textLines = [body];
    if (approvalUrl) textLines.push(en ? `Approve: ${approvalUrl}` : `一键审批：${approvalUrl}`);
    if (link) textLines.push(en ? `Open: ${link}` : `处理链接：${link}`);
    const fullText = textLines.join("\n");

    const disabledChannelResult = (channel) =>
      Promise.resolve({
        channel,
        ok: false,
        status: 0,
        business_code: null,
        code: "channel_disabled",
        disabled: true,
        error: "通知渠道已停用",
        attempts: 0,
        latency_ms: 0,
      });

    if (e.AH_FEISHU_WEBHOOK) {
      if (!this.isChannelEnabled("feishu")) {
        channelTasks.push(disabledChannelResult("feishu"));
      } else {
        const v = validateWebhookUrl(e.AH_FEISHU_WEBHOOK, { hosted: this.hosted, urlLabel: "飞书 Webhook URL" });
        if (v.ok) {
          channelTasks.push(
            this._postJson(
              v.url,
              {
                msg_type: "text",
                content: { text: `【${textTitle}】\n${fullText}` },
              },
              { channel: "feishu" }
            )
          );
        } else {
          this.logger?.warn?.(`[notifier] 已跳过非法 AH_FEISHU_WEBHOOK: ${v.error || "invalid_url"}`);
          channelTasks.push(Promise.resolve({
            channel: "feishu",
            ok: false,
            status: 0,
            business_code: null,
            ...(v.code ? { code: v.code } : {}),
            error: this._sanitizeError(v.error || "invalid_url"),
            attempts: 0,
            latency_ms: 0,
          }));
        }
      }
    }

    if (e.AH_BARK_URL) {
      if (!this.isChannelEnabled("bark")) {
        channelTasks.push(disabledChannelResult("bark"));
      } else {
        const v = validateWebhookUrl(e.AH_BARK_URL, { hosted: this.hosted, urlLabel: "Bark URL" });
        if (v.ok) {
          const url = v.url.replace(/\/+$/, "");
          // 手机上点通知直接打开审批确认页
          const tapUrl = approvalUrl || link;
          const barkExtras = effectiveBark && typeof effectiveBark === "object" && !Array.isArray(effectiveBark) ? effectiveBark : {};
          const groupVal =
            typeof barkExtras.group === "string" && !BARK_CONTROL_CHARS_RE.test(barkExtras.group)
              ? barkExtras.group.trim()
              : "";
          const validGroup = groupVal && groupVal.length <= MAX_NOTIFY_BARK_GROUP_LEN ? groupVal : "";
          const rawSound = typeof barkExtras.sound === "string" ? barkExtras.sound.trim() : "";
          const validSound = rawSound && BARK_SOUND_RE.test(rawSound) ? rawSound : "";
          const rawLevel = typeof barkExtras.level === "string" ? barkExtras.level.trim() : "";
          const validLevel = rawLevel && BARK_LEVELS.has(rawLevel) ? rawLevel : "";
          const hasVolume =
            typeof barkExtras.volume === "number" &&
            Number.isFinite(barkExtras.volume) &&
            Number.isInteger(barkExtras.volume) &&
            barkExtras.volume >= 0 &&
            barkExtras.volume <= 10;
          channelTasks.push(
            this._postJson(
              url,
              {
                title,
                body: fullText,
                ...(tapUrl ? { url: tapUrl } : {}),
                ...(validSound ? { sound: validSound } : {}),
                ...(validLevel ? { level: validLevel } : {}),
                ...(barkExtras.call === true || barkExtras.call === "1" || barkExtras.call === 1 ? { call: "1" } : {}),
                ...(validGroup ? { group: validGroup } : {}),
                ...(hasVolume ? { volume: barkExtras.volume } : {}),
              },
              { channel: "bark" }
            )
          );
        } else {
          this.logger?.warn?.(`[notifier] 已跳过非法 AH_BARK_URL: ${v.error || "invalid_url"}`);
          channelTasks.push(Promise.resolve({
            channel: "bark",
            ok: false,
            status: 0,
            business_code: null,
            ...(v.code ? { code: v.code } : {}),
            error: this._sanitizeError(v.error || "invalid_url"),
            attempts: 0,
            latency_ms: 0,
          }));
        }
      }
    }

    if (e.AH_TELEGRAM_BOT_TOKEN && e.AH_TELEGRAM_CHAT_ID) {
      if (!this.isChannelEnabled("telegram")) {
        channelTasks.push(disabledChannelResult("telegram"));
      } else {
        const tgToken = String(e.AH_TELEGRAM_BOT_TOKEN).trim();
        if (this.hosted && (!tgToken || UNSAFE_TELEGRAM_TOKEN_RE.test(tgToken))) {
          channelTasks.push(Promise.resolve({
            channel: "telegram",
            ok: false,
            status: 0,
            business_code: null,
            code: "invalid_webhook_url",
            error: "Telegram Bot Token 包含非法字符",
            attempts: 0,
            latency_ms: 0,
          }));
        } else {
          const tgUrl = `https://api.telegram.org/bot${tgToken}/sendMessage`;
          channelTasks.push(
            this._postJson(
              tgUrl,
              {
                chat_id: e.AH_TELEGRAM_CHAT_ID,
                // 不用 Markdown 解析：令牌里的 "_" 和任务标题会被当成格式符，导致链接被截断或发送失败
                text: `${textTitle}\n${fullText}`,
              },
              { channel: "telegram" }
            )
          );
        }
      }
    }

    if (e.AH_NOTIFY_WEBHOOK) {
      if (!this.isChannelEnabled("webhook")) {
        channelTasks.push(disabledChannelResult("webhook"));
      } else {
        const v = validateWebhookUrl(e.AH_NOTIFY_WEBHOOK, { hosted: this.hosted, urlLabel: "通知 Webhook URL" });
        if (v.ok) {
          channelTasks.push(
            this._postJson(
              v.url,
              {
                title,
                body,
                link,
                ...(urgencyOpts.webhookUrgency ? { urgency: urgencyOpts.webhookUrgency } : {}),
                ...(approvalUrl ? { approval_url: approvalUrl } : {}),
                event,
                timestamp: Date.now(),
              },
              { channel: "webhook" }
            )
          );
        } else {
          this.logger?.warn?.(`[notifier] 已跳过非法 AH_NOTIFY_WEBHOOK: ${v.error || "invalid_url"}`);
          channelTasks.push(Promise.resolve({
            channel: "webhook",
            ok: false,
            status: 0,
            business_code: null,
            ...(v.code ? { code: v.code } : {}),
            error: this._sanitizeError(v.error || "invalid_url"),
            attempts: 0,
            latency_ms: 0,
          }));
        }
      }
    }

    if (!channelTasks.length) return { ok: true, sent: 0, total: 0, channels: [] };
    const settled = await Promise.allSettled(channelTasks);
    const channels = settled.map((r) =>
      r.status === "fulfilled" && r.value
        ? r.value
        : {
            channel: "unknown",
            ok: false,
            status: 0,
            business_code: null,
            error: sanitizeChannelError(r.reason?.message || "unexpected_rejection"),
            attempts: 1,
            latency_ms: 0,
          }
    );
    const okCount = channels.filter((c) => c.ok).length;
    return { ok: okCount > 0, sent: okCount, total: channels.length, channels };
  }

  async _parseResponsePayload(res) {
    if (!res) return { rawText: "", parsed: null };
    let rawText = "";
    let parsed = null;
    if (typeof res.text === "function") {
      try {
        rawText = await res.text();
      } catch {
        rawText = "";
      }
      const trimmed = String(rawText || "").trim();
      if (trimmed && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          parsed = null;
        }
      }
      return { rawText, parsed };
    }
    if (typeof res.json === "function") {
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
    }
    return { rawText, parsed };
  }

  _evaluateChannelResponse(channel, res, parsed, rawText) {
    const httpOk = Boolean(res?.ok);
    const isOpaqueRedirect = res?.type === "opaqueredirect";
    const status = Number.isFinite(Number(res?.status)) ? Number(res.status) : (httpOk ? 200 : 0);
    const bodyObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;

    if (isOpaqueRedirect || (status >= 300 && status < 400)) {
      return {
        ok: false,
        status: status || 302,
        business_code: null,
        error: `不允许跨站重定向 (HTTP ${status || 302})`,
        retryable: false,
      };
    }

    const sanitizeErr = (raw) => this._sanitizeError(raw);
    if (channel === "bark" && bodyObj && typeof bodyObj.code === "number") {
      const bizOk = httpOk && bodyObj.code === 200;
      if (!bizOk) {
        return {
          ok: false,
          status,
          business_code: bodyObj.code,
          error: sanitizeErr(bodyObj.message || `Bark code ${bodyObj.code}`),
          retryable: isTransientHttpStatus(status),
        };
      }
      return { ok: true, status, business_code: 200, error: "", retryable: false };
    }

    if (channel === "telegram" && bodyObj && bodyObj.ok === false) {
      const bizCode = typeof bodyObj.error_code === "number" ? bodyObj.error_code : null;
      return {
        ok: false,
        status,
        business_code: bizCode,
        error: sanitizeErr(bodyObj.description || "Telegram API ok=false"),
        retryable: isTransientHttpStatus(status),
      };
    }

    if (channel === "feishu" && bodyObj) {
      const hasNonZeroCode = typeof bodyObj.code === "number" && bodyObj.code !== 0;
      const hasNonZeroStatusCode = typeof bodyObj.StatusCode === "number" && bodyObj.StatusCode !== 0;
      if (hasNonZeroCode || hasNonZeroStatusCode) {
        const bizCode = hasNonZeroCode ? bodyObj.code : bodyObj.StatusCode;
        return {
          ok: false,
          status,
          business_code: bizCode,
          error: sanitizeErr(bodyObj.msg || bodyObj.StatusMessage || bodyObj.message || `Feishu code ${bizCode}`),
          retryable: isTransientHttpStatus(status),
        };
      }
    }

    if (httpOk) {
      return { ok: true, status, business_code: null, error: "", retryable: false };
    }

    const bizCode = bodyObj && typeof bodyObj.code === "number" ? bodyObj.code : null;
    const rawMsg = bodyObj?.message || bodyObj?.msg || bodyObj?.error || bodyObj?.description || rawText || `HTTP ${status || "error"}`;
    return {
      ok: false,
      status,
      business_code: bizCode,
      error: sanitizeErr(rawMsg),
      retryable: isTransientHttpStatus(status),
    };
  }

  async _postJson(url, payload, { channel = "webhook" } = {}) {
    if (this._outboundDisabled) {
      return this._outboundDisabledChannelResult(channel);
    }
    if (!this.isChannelEnabled(channel)) {
      return {
        channel,
        ok: false,
        status: 0,
        business_code: null,
        code: "channel_disabled",
        disabled: true,
        error: "通知渠道已停用",
        attempts: 0,
        latency_ms: 0,
      };
    }
    const startedAt = Date.now();
    const maxAttempts = this.hosted ? this.maxAttempts : (1 + this.retryDelaysMs.length);
    let lastResult = {
      channel,
      ok: false,
      status: 0,
      business_code: null,
      error: "unknown_error",
      attempts: 0,
      latency_ms: 0,
    };

    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": BROWSER_USER_AGENT,
    };
    const bodyText = JSON.stringify(payload);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this._outboundDisabled) {
        return this._outboundDisabledChannelResult(channel, attempt - 1, startedAt);
      }
      if (this._stopped || !this.isChannelEnabled(channel)) {
        return {
          channel,
          ok: false,
          status: 0,
          business_code: null,
          code: "channel_disabled",
          disabled: true,
          error: "通知渠道已停用",
          attempts: attempt - 1,
          latency_ms: Math.max(0, Date.now() - startedAt),
        };
      }
      let retryable = false;
      if (this.hosted) {
        try {
          const rawRes = await this._httpSender({
            url,
            method: "POST",
            headers,
            body: bodyText,
            timeoutMs: this.timeoutMs,
            maxBodyBytes: this.maxResponseBytes,
            signal: this._stopController.signal,
            hosted: true,
            outboundEnabled: !this._outboundDisabled,
            env: {},
            lookupFn: this._lookupFn,
            requestFn: this._requestFn,
            limiter: this._limiter,
            urlLabel: `${channel} 通知 URL`,
            errorCode: "invalid_webhook_url",
          });
          const status = Number(rawRes?.status || 0);
          const rawText = typeof rawRes?.text === "string" ? rawRes.text : "";
          let parsed = null;
          const trimmed = rawText.trim();
          if (trimmed && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              parsed = null;
            }
          }
          const evalRes = this._evaluateChannelResponse(
            channel,
            { ok: status >= 200 && status < 300, status },
            parsed,
            rawText
          );
          lastResult = {
            channel,
            ok: evalRes.ok,
            status: evalRes.status,
            business_code: evalRes.business_code,
            error: evalRes.error,
            attempts: attempt,
            latency_ms: Math.max(0, Date.now() - startedAt),
          };
          if (evalRes.ok) return lastResult;
          retryable = evalRes.retryable;
        } catch (err) {
          const code = String(err?.code || "");
          const nonRetryable = Boolean(err?.cancelledByCaller) || NON_RETRYABLE_NOTIFY_EGRESS_CODES.has(code);
          retryable = !nonRetryable;
          lastResult = {
            channel,
            ok: false,
            status: 0,
            business_code: null,
            ...(code ? { code } : {}),
            error: this._sanitizeError(
              err?.name === "AbortError" ? "请求超时 (AbortError)" : (err?.message || "网络异常")
            ),
            attempts: attempt,
            latency_ms: Math.max(0, Date.now() - startedAt),
          };
        }
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        try {
          const res = await this.fetchFn(url, {
            method: "POST",
            headers,
            body: bodyText,
            redirect: "manual",
            signal: controller.signal,
          });
          const { rawText, parsed } = await this._parseResponsePayload(res);
          const evalRes = this._evaluateChannelResponse(channel, res, parsed, rawText);
          lastResult = {
            channel,
            ok: evalRes.ok,
            status: evalRes.status,
            business_code: evalRes.business_code,
            error: evalRes.error,
            attempts: attempt,
            latency_ms: Math.max(0, Date.now() - startedAt),
          };
          if (evalRes.ok) return lastResult;
          retryable = evalRes.retryable;
        } catch (err) {
          retryable = true;
          lastResult = {
            channel,
            ok: false,
            status: 0,
            business_code: null,
            error: this._sanitizeError(err?.name === "AbortError" ? "请求超时 (AbortError)" : (err?.message || "网络异常")),
            attempts: attempt,
            latency_ms: Math.max(0, Date.now() - startedAt),
          };
        } finally {
          clearTimeout(timer);
        }
      }

      if (!retryable || attempt >= maxAttempts || this._stopped) break;
      await sleepMs(this.retryDelaysMs[attempt - 1] ?? 400, this._stopController.signal);
    }

    return lastResult;
  }

  handleEvent(event) {
    if (!event) return;
    if (this._stopped || this._outboundDisabled) {
      if (
        this._outboundDisabled &&
        ((event.type === "workflow.completed" && event.early_stopped !== true && event.notify_suppressed !== true) ||
          event.type === "workflow.paused_error")
      ) {
        const err = createHostedOutboundDisabledError("notifier");
        this._notifyDeliverySettled({
          event,
          title: "",
          status: "disabled",
          reason: err.code,
          error: err.message,
          notifyOn: this.getNotifyStatus().notify_on,
          result: null,
        });
      }
      return;
    }
    const en = this._isEn();
    const locale = en ? "en" : "zh-CN";
    const { notify_on: notifyMode, notify_muted: isMuted } = this.getNotifyStatus();
    if (isMuted) {
      if (
        (event.type === "workflow.completed" && event.early_stopped !== true && event.notify_suppressed !== true) ||
        event.type === "workflow.paused_error"
      ) {
        this._notifyDeliverySettled({
          event,
          title: "",
          status: "muted",
          reason: `AH_NOTIFY_ON=${notifyMode}`,
          error: "",
          notifyOn: notifyMode,
          result: null,
        });
      }
      return;
    }
    if (event.type === "schedule.leader_changed") {
      const dedupeKey = `schedule.leader_changed:${event.scheduleId || ""}:${event.action || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const actionVerbMap = en
        ? {
            created: "created",
            updated: "updated",
            paused: "paused",
            resumed: "resumed",
            deleted: "deleted",
            rotated_hook_token: "rotated hook token for",
          }
        : {
            created: "新建了",
            updated: "修改了",
            paused: "暂停了",
            resumed: "恢复了",
            deleted: "删除了",
            rotated_hook_token: "轮换了事件令牌",
          };
      const verb = actionVerbMap[event.action] || (en ? "changed" : "变更了");
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en
        ? event.action === "rotated_hook_token"
          ? "a2a-hub · Leader rotated event trigger token"
          : `a2a-hub · Leader ${verb} a schedule`
        : event.action === "rotated_hook_token"
          ? "a2a-hub · 总管轮换了事件触发器令牌"
          : `a2a-hub · 总管${verb}定时任务`;
      const actorLabel = sanitizeAlertDetail(event.actorName || event.actorId || "-", 60);
      const schLabel = sanitizeAlertDetail(event.scheduleName || event.scheduleId || "-", 80);
      const descLabel = sanitizeAlertDetail(localizeHubSystemText(event.scheduleDesc || "-", locale), 120);
      const body = en
        ? `Leader: ${actorLabel}\nSchedule: ${schLabel}\nCadence: ${descLabel}`
        : `总管: ${actorLabel}\n定时: ${schLabel}\n周期: ${descLabel}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "schedule.missed") {
      const dedupeKey = `schedule.missed:${event.agentId || ""}:${event.scheduleId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en ? "a2a-hub · Schedule missed check-in" : "a2a-hub · 定时任务超时未报";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || (en ? "Expected schedule window elapsed without check-in or run" : "超过预期调度窗口仍未打卡或执行"),
          locale
        ),
        160
      );
      const body = en
        ? `Agent: ${event.agentName || event.agentId || "-"}\nSchedule: ${event.scheduleName || event.scheduleId || "-"}\nDetail: ${detail}`
        : `Agent: ${event.agentName || event.agentId || "-"}\n定时: ${event.scheduleName || event.scheduleId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "schedule.failed") {
      const dedupeKey = `schedule.failed:${event.agentId || ""}:${event.scheduleId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en ? "a2a-hub · Scheduled dispatch failed" : "a2a-hub · 定时任务派发失败";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || event.error || (en ? "Scheduled dispatch failed" : "定时派发异常"),
          locale
        ),
        160
      );
      const body = en
        ? `Agent: ${event.agentName || event.agentId || "-"}\nSchedule: ${event.scheduleName || event.scheduleId || "-"}\nDetail: ${detail}`
        : `Agent: ${event.agentName || event.agentId || "-"}\n定时: ${event.scheduleName || event.scheduleId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "schedule.hook_dropped") {
      const dedupeKey = `schedule.hook_dropped:${event.agentId || ""}:${event.scheduleId || ""}:${event.hookKey || "default"}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en ? "a2a-hub · Event trigger dropped after queue timeout" : "a2a-hub · 事件触发排队超时已丢弃";
      const schLabel = sanitizeAlertDetail(event.scheduleName || event.scheduleId || "-", 80);
      const droppedCount = Number(event.droppedCount || 1);
      const droppedKeys = Array.isArray(event.droppedKeys) && event.droppedKeys.length
        ? event.droppedKeys.slice(0, 5).map((k) => sanitizeAlertDetail(k, 48)).join(", ")
        : sanitizeAlertDetail(event.hookKey || "default", 64);
      const keyLabel = droppedCount > 5
        ? (en ? `${droppedKeys} (+${droppedCount - 5} more, ${droppedCount} total)` : `${droppedKeys} 等共 ${droppedCount} 条`)
        : droppedKeys;
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || (en ? "Timed out waiting for the previous run; event dropped" : "等待上轮流程超时，已丢弃事件"),
          locale
        ),
        160
      );
      const body = en
        ? `Trigger: ${schLabel}\nEvent key: ${keyLabel}\nReason: ${detail}`
        : `触发器: ${schLabel}\n事件键: ${keyLabel}\n原因: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "workflow.confirm_required") {
      const dedupeKey = `workflow.confirm_required:${event.runId || ""}:${event.stepIndex ?? 0}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const stepNum = (event.stepIndex ?? 0) + 1;
      const title = en ? "a2a-hub · Workflow step awaiting confirmation" : "a2a-hub · 协作步骤等你确认";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.summary || (en ? `Step ${stepNum} completed and is awaiting your confirmation` : `第 ${stepNum} 步已完成，等待确认进入下一步`),
          locale
        ),
        160
      );
      const stepLabel = event.stepName
        ? localizeHubSystemText(event.stepName, locale)
        : (en ? `Step ${stepNum}` : `第 ${stepNum} 步`);
      const wfTitle = localizeHubSystemText(event.title || event.runId || "-", locale);
      const body = en
        ? `Workflow: ${wfTitle}\nStep: ${stepLabel}\nDetail: ${detail}`
        : `协作: ${event.title || event.runId || "-"}\n步骤: ${stepLabel}\n详情: ${detail}`;
      const link = this._deepLink(event);
      this._dispatchAlert({ title, body, link, event });
      return;
    }
    if (event.type === "workflow.paused_error") {
      const dedupeKey = `workflow.paused_error:${event.runId || ""}:${event.stepIndex ?? 0}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const stepNum = (event.stepIndex ?? 0) + 1;
      const title = en ? "a2a-hub · Workflow paused on error" : "a2a-hub · 协作步骤出错暂停";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(event.error || (en ? "A workflow step failed" : "某一步执行失败"), locale),
        160
      );
      const stepLabel = event.stepName
        ? localizeHubSystemText(event.stepName, locale)
        : (en ? `Step ${stepNum}` : `第 ${stepNum} 步`);
      const wfTitle = localizeHubSystemText(event.title || event.runId || "-", locale);
      const body = en
        ? `Workflow: ${wfTitle}\nStep: ${stepLabel}\nReason: ${detail}`
        : `协作: ${event.title || event.runId || "-"}\n步骤: ${stepLabel}\n原因: ${detail}`;
      const link = this._deepLink(event);
      const errGroupRaw = event.notify_bark?.group;
      const errGroup =
        typeof errGroupRaw === "string" && !BARK_CONTROL_CHARS_RE.test(errGroupRaw)
          ? errGroupRaw.trim()
          : "";
      const errBark = errGroup && errGroup.length <= MAX_NOTIFY_BARK_GROUP_LEN ? { group: errGroup } : null;
      this._dispatchAlert({ title, body, link, ...(errBark ? { bark: errBark } : {}), event });
      return;
    }
    if (event.type === "workflow.completed") {
      // 检查关卡主动早退或回执显式声明 urgency="none" 属正常静默结束，即使 AH_NOTIFY_ON=all 也不打扰机主
      if (event.early_stopped === true || event.notify_suppressed === true) return;
      const forced = event.notify_matched === true;
      if (notifyMode !== "all" && !forced) return;
      const dedupeKey = `workflow.completed:${event.runId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const customTitle = forced && event.notify_title ? sanitizeAlertDetail(localizeHubSystemText(event.notify_title, locale), MAX_NOTIFY_TITLE_LEN) : "";
      const wfTitle = localizeHubSystemText(event.title || event.runId || "-", locale);
      const title = forced
        ? (customTitle || `a2a-hub · ${sanitizeAlertDetail(localizeHubSystemText(event.title || (en ? "Automation alert" : "自动化提醒"), locale), 60)}`)
        : (en ? "a2a-hub · Workflow completed" : "a2a-hub · 多步协作已完成");
      const delivBlock = forced ? formatNotificationDeliverables(event.notify_deliverables, en) : "";
      const rawDetail = forced
        ? (event.notify_message !== undefined
            ? (event.notify_message || (delivBlock ? "" : (event.summary || wfTitle)))
            : (event.summary || wfTitle))
        : (event.summary || wfTitle);
      const detail = rawDetail ? sanitizeAlertDetail(localizeHubSystemText(rawDetail, locale), forced ? 240 : 160) : "";
      const forcedBody = [detail, delivBlock].filter(Boolean).join("\n") || (en ? "Task completed" : "任务已完成");
      const body = forced
        ? forcedBody
        : (en
            ? `Workflow: ${wfTitle}\nSummary: ${detail}`
            : `协作: ${event.title || event.runId || "-"}\n结论: ${detail}`);
      const link = this._deepLink(event);
      this._dispatchAlert({
        title,
        body,
        link,
        ...(forced && event.notify_bark ? { bark: event.notify_bark } : {}),
        ...(forced && event.notify_urgency ? { urgency: event.notify_urgency } : {}),
        event,
      });
      return;
    }
    if (event.type === "coordinator.failed" || event.type === "coordinator.wakeup_failed") {
      const dedupeKey = `${event.type}:${event.rootTaskId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const title = en ? "a2a-hub · Coordinated run failed" : "a2a-hub · 负责人协作异常中止";
      const coordLabel = sanitizeAlertDetail(localizeHubSystemText(event.title || event.rootTaskId || "-", locale), 80);
      const agentLabel = sanitizeAlertDetail(event.agentName || event.agentId || "-", 60);
      const reason = sanitizeAlertDetail(
        localizeHubSystemText(
          event.error || event.summary || (en ? "Coordinated run stopped unexpectedly" : "负责人协作异常中止"),
          locale
        ),
        160
      );
      const roundLabel = Number(event.round || 1);
      const body = en
        ? `Run: ${coordLabel}\nLeader: ${agentLabel}\nRound: #${roundLabel}\nReason: ${reason}`
        : `协作: ${coordLabel}\n负责人: ${agentLabel}\n轮次: 第 ${roundLabel} 轮\n原因: ${reason}`;
      const link = this._deepLink({ ...event, taskId: event.taskId || event.rootTaskId });
      this._dispatchAlert({ title, body, link, event });
      return;
    }
    if (event.type === "coordinator.completed") {
      if (event.notify_suppressed === true) return;
      const forced = event.notify_matched === true;
      if (notifyMode !== "all" && !forced) return;
      const dedupeKey = `coordinator.completed:${event.rootTaskId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const customTitle = forced && event.notify_title ? sanitizeAlertDetail(localizeHubSystemText(event.notify_title, locale), MAX_NOTIFY_TITLE_LEN) : "";
      const title = forced
        ? (customTitle || `a2a-hub · ${sanitizeAlertDetail(localizeHubSystemText(event.title || (en ? "Automation alert" : "自动化提醒"), locale), 60)}`)
        : (en ? "a2a-hub · Coordinated run completed" : "a2a-hub · 负责人协作已完成");
      const coordLabel = sanitizeAlertDetail(localizeHubSystemText(event.title || event.rootTaskId || "-", locale), 80);
      const agentLabel = sanitizeAlertDetail(event.agentName || event.agentId || "-", 60);
      const delivBlock = forced ? formatNotificationDeliverables(event.notify_deliverables, en) : "";
      const rawDetail = forced
        ? (event.notify_message !== undefined
            ? (event.notify_message || (delivBlock ? "" : (event.summary || event.title || event.rootTaskId)))
            : (event.summary || event.title || event.rootTaskId))
        : (event.summary || event.title || event.rootTaskId);
      const detail = rawDetail ? sanitizeAlertDetail(rawDetail, forced ? 240 : 160) : "";
      const roundLabel = Number(event.round || 1);
      const forcedBody = [detail, delivBlock].filter(Boolean).join("\n") || (en ? "Task completed" : "任务已完成");
      const body = forced
        ? forcedBody
        : (en
            ? `Run: ${coordLabel}\nLeader: ${agentLabel}\nRounds: ${roundLabel}\nSummary: ${detail}`
            : `协作: ${coordLabel}\n负责人: ${agentLabel}\n轮次: 共 ${roundLabel} 轮\n结论: ${detail}`);
      const link = this._deepLink({ ...event, taskId: event.taskId || event.finalTaskId || event.rootTaskId });
      this._dispatchAlert({
        title,
        body,
        link,
        ...(forced && event.notify_bark ? { bark: event.notify_bark } : {}),
        ...(forced && event.notify_urgency ? { urgency: event.notify_urgency } : {}),
        event,
      });
      return;
    }
    if (event.type === "coordinator.stopped") {
      return;
    }
    if (event.type === "device.offline") {
      const dedupeKey = `device.offline:${event.deviceId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en ? "a2a-hub · Device offline" : "a2a-hub · 电脑设备失联";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || (en ? "Device has not sent a heartbeat recently" : "设备已长时间未上报心跳"),
          locale
        ),
        160
      );
      const body = en
        ? `Device: ${event.deviceName || event.deviceId || "-"}\nDetail: ${detail}`
        : `设备: ${event.deviceName || event.deviceId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "agent.offline") {
      const dedupeKey = `agent.offline:${event.agentId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = en ? "a2a-hub · Leader offline" : "a2a-hub · 主控 Leader 失联";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || (en ? "Leader has not checked in recently" : "Leader 长时间未巡检"),
          locale
        ),
        160
      );
      const body = en
        ? `Agent: ${event.agentName || event.agentId || "-"}\nDetail: ${detail}`
        : `Agent: ${event.agentName || event.agentId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "task.orphan_submitted") {
      const dedupeKey = `task.orphan_submitted:${event.agentId || ""}:${event.taskId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const title = en ? "a2a-hub · Task unclaimed past timeout" : "a2a-hub · 任务排队超时未认领";
      const detail = sanitizeAlertDetail(
        localizeHubSystemText(
          event.reason || (en ? "Target agent has not claimed this task in time" : "任务长时间未被目标节点认领"),
          locale
        ),
        160
      );
      const taskTitle = localizeHubEventTitle(event.title || event.taskId || "-", locale);
      const body = en
        ? `Agent: ${event.agentId || "-"}\nTask: ${taskTitle}\nDetail: ${detail}`
        : `Agent: ${event.agentId || "-"}\n任务: ${event.title || event.taskId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: this._deepLink(event), event });
      return;
    }
    if (!event.taskId) return;
    // 属于协作流或负责人异步协作的任务终态由各自整链级事件统一推送，避免中间子任务/轮次刷屏（阻塞审批与追问照常推送）
    if ((event.type === "task.failed" || event.type === "task.completed") && (event.runId || COORD_TASK_SOURCES.has(event.source))) {
      return;
    }
    if (event.type === "task.failed" && event.suppressNotify) {
      return;
    }
    const actionable = ["task.auth_required", "task.input_required", "task.failed"].includes(event.type);
    const completed = event.type === "task.completed";
    if (!actionable && !(notifyMode === "all" && completed)) return;

    const dedupeKey = `${event.type}:${event.taskId}:${event.seq || 0}`;
    if (!this._remember(dedupeKey)) return;

    const labelMap = en
      ? {
          "task.auth_required": "Approval Required",
          "task.input_required": "Agent Needs Input",
          "task.failed": "Task Failed",
          "task.completed": "Task Completed",
        }
      : {
          "task.auth_required": "待审批确认",
          "task.input_required": "Agent 向你追问",
          "task.failed": "任务执行失败",
          "task.completed": "任务已完成",
        };
    let eventLabel = labelMap[event.type] || event.type;
    let rawDetail = localizeHubSystemText(
      event.prompt || event.reason || event.error || event.summary || event.title || event.taskId,
      locale
    );
    if (event.type === "task.failed") {
      const errClass = event.error_class ? normalizeFailureClass(event.error_class) : "";
      if (errClass === "quota_exhausted") eventLabel = en ? "Task Blocked (Quota)" : "任务额度阻塞";
      else if (errClass === "rate_limited") eventLabel = en ? "Task Rate-Limited" : "任务暂时限流";
      else if (errClass === "auth_expired") eventLabel = en ? "Auth Expired" : "登录授权已过期";
      const preferred = event.summary || event.error || event.title || event.taskId;
      rawDetail = isBareWrapperErrorText(preferred)
        ? (en ? "Execution failed (no upstream error details returned)" : "执行失败（上游未返回具体错误详情）")
        : localizeHubSystemText(preferred, locale);
    }
    const title = `a2a-hub · ${eventLabel}`;
    const detail = sanitizeAlertDetail(rawDetail, 160);
    const taskTitle = localizeHubSystemText(event.title || event.taskId, locale);
    const body = en
      ? `Agent: ${event.agentId || "-"}\nTask: ${taskTitle}\nDetail: ${detail}`
      : `Agent: ${event.agentId || "-"}\n任务: ${event.title || event.taskId}\n详情: ${detail}`;
    const link = this._deepLink(event);
    let approvalUrl = "";
    if (event.type === "task.auth_required" && typeof this.approvalLinkResolver === "function") {
      try {
        approvalUrl = String(this.approvalLinkResolver(event) || "");
      } catch {}
    }
    this._dispatchAlert({ title, body, link, approvalUrl, event });
  }
}
