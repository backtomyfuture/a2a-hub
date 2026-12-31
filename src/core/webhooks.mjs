// Webhook 门铃派发器（WebhookDispatcher）。
// 当任务状态变化需要通知远程 Agent（新任务待认领、等待结果恢复、或 Leader 需关注的终态/阻塞态）时，
// 发送带 HMAC-SHA256 签名的轻量门铃 POST；严格禁止跟随 HTTP 重定向，屏蔽云元数据地址。
// 托管模式（options.hosted === true）复用 safe-https 严格公网 HTTPS 443 出站内核，执行并发、超时、响应体与重试上限。

import crypto from "node:crypto";
import { BROWSER_USER_AGENT } from "./config.mjs";
import { createDisabledHostedOutboundSender, createHostedOutboundDisabledError } from "./hosted-policy.mjs";
import {
  EgressConcurrencyLimiter,
  HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES,
  HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
  HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
  HOSTED_EGRESS_DEFAULT_TIMEOUT_MS,
  HOSTED_EGRESS_MAX_BODY_BYTES,
  HOSTED_EGRESS_MAX_TIMEOUT_MS,
  assertStaticSafeHttpsUrl,
  sendStrictPublicHttpsRequest,
} from "./safe-https.mjs";

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

export const HOSTED_WEBHOOK_MAX_ATTEMPTS = 2;
const HOSTED_WEBHOOK_DEFAULT_RETRY_DELAYS_MS = [200];
const HOSTED_WEBHOOK_MAX_RETRY_DELAY_MS = 2000;

const NON_RETRYABLE_EGRESS_ERROR_CODES = new Set([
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

function sleepAbortable(ms, signal = null) {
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

export function validateWebhookUrl(rawUrl, { hosted = false, urlLabel = "Webhook URL" } = {}) {
  if (hosted) {
    try {
      const target = assertStaticSafeHttpsUrl(rawUrl, {
        hosted: true,
        urlLabel,
        errorCode: "invalid_webhook_url",
      });
      return { ok: true, url: target.url };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || "Webhook URL 不符合托管公网 HTTPS 安全策略",
        code: err?.code || "ssrf_blocked",
      };
    }
  }
  const s = String(rawUrl || "").trim();
  if (!s) return { ok: false, error: "Webhook URL 不能为空" };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "Webhook URL 格式无效" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "Webhook 仅支持 http / https 协议" };
  }
  const host = u.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, error: "禁止指向云主机元数据保留地址" };
  }
  return { ok: true, url: u.toString() };
}

export function normalizeAuthorizationHeader(rawSecret) {
  // 兼容手填 Bearer 后又粘贴整行。先识别前缀分隔符，再拼回意外折行的密钥。
  const token = String(rawSecret ?? "")
    .trim()
    .replace(/^(?:authorization\s*:\s*|bearer\s+)+/i, "")
    .replace(/[\r\n]+/g, "")
    .trim();
  if (!token || /^bearer$/i.test(token)) return "";
  return `Bearer ${token}`;
}

export function signWebhookPayload(secret, bodyText) {
  const hex = crypto.createHmac("sha256", String(secret)).update(bodyText, "utf8").digest("hex");
  return `sha256=${hex}`;
}

export class WebhookDispatcher {
  constructor(
    store,
    {
      fetchFn = globalThis.fetch,
      hubUrlResolver = null,
      timeoutMs = 8000,
      hosted = false,
      outboundEnabled = undefined,
      egress = null,
      lookupFn = null,
      requestFn = null,
      httpSender = null,
      maxAttempts = null,
      maxResponseBytes = null,
      maxConcurrent = null,
      maxQueued = null,
      retryDelaysMs = null,
      disabled = false,
    } = {}
  ) {
    this.store = store;
    this.fetchFn = fetchFn;
    this.hubUrlResolver = hubUrlResolver;
    this.hosted = Boolean(hosted);

    const egressCfg = egress && typeof egress === "object" ? egress : {};
    this._outboundDisabled = Boolean(
      this.hosted &&
      (outboundEnabled === false || egressCfg.outboundEnabled === false)
    );
    this._lookupFn = this._outboundDisabled
      ? null
      : (typeof lookupFn === "function" ? lookupFn : (typeof egressCfg.lookupFn === "function" ? egressCfg.lookupFn : null));
    this._requestFn = this._outboundDisabled
      ? null
      : (typeof requestFn === "function" ? requestFn : (typeof egressCfg.requestFn === "function" ? egressCfg.requestFn : null));
    this._httpSender = this._outboundDisabled
      ? createDisabledHostedOutboundSender("webhook")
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

    const rawAttempts = Number(maxAttempts ?? egressCfg.maxAttempts ?? HOSTED_WEBHOOK_MAX_ATTEMPTS);
    this.maxAttempts = this.hosted
      ? Math.min(Math.max(Number.isFinite(rawAttempts) ? Math.trunc(rawAttempts) : HOSTED_WEBHOOK_MAX_ATTEMPTS, 1), HOSTED_WEBHOOK_MAX_ATTEMPTS)
      : 2;

    const rawRetryDelays = retryDelaysMs ?? egressCfg.retryDelaysMs ?? HOSTED_WEBHOOK_DEFAULT_RETRY_DELAYS_MS;
    this.retryDelaysMs = Array.isArray(rawRetryDelays)
      ? rawRetryDelays.map((n) => Math.min(Math.max(0, Number(n) || 0), HOSTED_WEBHOOK_MAX_RETRY_DELAY_MS))
      : [...HOSTED_WEBHOOK_DEFAULT_RETRY_DELAYS_MS];

    this._limiter = this.hosted
      ? egressCfg.limiter instanceof EgressConcurrencyLimiter
        ? egressCfg.limiter
        : new EgressConcurrencyLimiter({
            maxConcurrent: maxConcurrent ?? egressCfg.maxConcurrent ?? HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
            maxQueued: maxQueued ?? egressCfg.maxQueued ?? HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
            hosted: true,
          })
      : null;

    this._disabled = Boolean(disabled || egressCfg.disabled);
    this._stopped = false;
    this._stopController = new AbortController();
    this._dedupe = new Map();
    this._maxDedupe = 2000;
  }

  isEnabled() {
    return !this._outboundDisabled && !this._disabled && !this._stopped;
  }

  _outboundDisabledResult(attempts = 0, startedAt = Date.now()) {
    const err = createHostedOutboundDisabledError("webhook");
    return {
      ok: false,
      skipped: true,
      disabled: true,
      status: 0,
      attempts,
      latency_ms: Math.max(0, Date.now() - startedAt),
      code: err.code,
      error: err.message,
    };
  }

  setEnabled(enabled) {
    this._disabled = !enabled;
    return this.isEnabled();
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._stopController.abort();
  }

  _remember(key) {
    if (this._dedupe.has(key)) return false;
    this._dedupe.set(key, Date.now());
    if (this._dedupe.size > this._maxDedupe) {
      const first = this._dedupe.keys().next().value;
      if (first) this._dedupe.delete(first);
    }
    return true;
  }

  _hubBaseUrl() {
    if (typeof this.hubUrlResolver === "function") {
      return String(this.hubUrlResolver() || "").replace(/\/+$/, "");
    }
    return "";
  }

  async _sendStrictHosted(url, headers, bodyText, startedAt) {
    if (this._outboundDisabled) {
      return this._outboundDisabledResult(0, startedAt);
    }
    let lastResult = { ok: false, status: 0, latency_ms: 0, attempts: 0, error: "unknown_error" };
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (this._outboundDisabled) {
        return this._outboundDisabledResult(attempt - 1, startedAt);
      }
      if (this._stopped || this._disabled) {
        return {
          ok: false,
          skipped: true,
          disabled: true,
          status: 0,
          attempts: attempt - 1,
          latency_ms: Math.max(0, Date.now() - startedAt),
          code: "channel_disabled",
          error: "Webhook 出站已停用",
        };
      }
      let retryable = false;
      try {
        const res = await this._httpSender({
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
          urlLabel: "Webhook URL",
          errorCode: "invalid_webhook_url",
        });
        const status = Number(res?.status || 0);
        const latency_ms = Math.max(0, Date.now() - startedAt);
        if (status >= 300 && status < 400) {
          return {
            ok: false,
            status,
            attempts: attempt,
            latency_ms,
            code: "redirect_blocked",
            error: "安全策略拒绝 Webhook 重定向",
          };
        }
        if (status >= 200 && status < 300) {
          return { ok: true, status, attempts: attempt, latency_ms };
        }
        lastResult = {
          ok: false,
          status,
          attempts: attempt,
          latency_ms,
          error: `HTTP ${status}`,
        };
        retryable = isTransientHttpStatus(status);
      } catch (err) {
        const code = String(err?.code || "");
        const latency_ms = Math.max(0, Date.now() - startedAt);
        const nonRetryable = Boolean(err?.cancelledByCaller) || NON_RETRYABLE_EGRESS_ERROR_CODES.has(code);
        lastResult = {
          ok: false,
          status: 0,
          attempts: attempt,
          latency_ms,
          ...(code ? { code } : {}),
          error: err?.message || String(err),
        };
        retryable = !nonRetryable;
      }

      if (!retryable || attempt >= this.maxAttempts || this._stopped) break;
      await sleepAbortable(this.retryDelaysMs[attempt - 1] ?? 200, this._stopController.signal);
    }
    return lastResult;
  }

  async sendToAgent(agentId, payload) {
    if (this._outboundDisabled) {
      return this._outboundDisabledResult(0);
    }
    if (this._stopped || this._disabled) {
      return {
        ok: false,
        skipped: true,
        disabled: true,
        status: 0,
        attempts: 0,
        code: "channel_disabled",
        error: "Webhook 出站已停用",
      };
    }
    const cfg = this.store.getAgentWebhookSecret(agentId);
    if (!cfg || !cfg.url) return { ok: false, skipped: true, reason: "no_webhook" };
    const valid = validateWebhookUrl(cfg.url, { hosted: this.hosted });
    if (!valid.ok) {
      return {
        ok: false,
        status: 0,
        attempts: 0,
        ...(valid.code ? { code: valid.code } : {}),
        error: valid.error,
      };
    }

    const bodyText = JSON.stringify(payload);
    const headers = {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "User-Agent": BROWSER_USER_AGENT,
      "X-A2A-Event": String(payload.event || "task.event"),
    };
    if (cfg.secret) {
      const headerName = String(cfg.header || "X-A2A-Signature").trim() || "X-A2A-Signature";
      if (headerName.toLowerCase() === "authorization") {
        const authValue = normalizeAuthorizationHeader(cfg.secret);
        // 已配置鉴权却只粘贴了前缀时，不发送未认证的任务通知。
        if (!authValue) return { ok: false, error: "Webhook Authorization 缺少访问密钥" };
        headers[headerName] = authValue;
        headers["X-A2A-Signature"] = signWebhookPayload(cfg.secret, bodyText);
      } else {
        headers[headerName] = signWebhookPayload(cfg.secret, bodyText);
      }
    }

    const startedAt = Date.now();
    if (this.hosted) {
      return this._sendStrictHosted(valid.url, headers, bodyText, startedAt);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      try {
        const resp = await this.fetchFn(valid.url, {
          method: "POST",
          headers,
          body: bodyText,
          redirect: "manual",
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (resp.status >= 300 && resp.status < 400) {
          return { ok: false, status: resp.status, latency_ms: Date.now() - startedAt, error: "安全策略拒绝 Webhook 重定向" };
        }
        if (resp.status >= 200 && resp.status < 300) {
          return { ok: true, status: resp.status, latency_ms: Date.now() - startedAt };
        }
        if (resp.status >= 500 && attempt === 0) continue;
        return { ok: false, status: resp.status, latency_ms: Date.now() - startedAt, error: `HTTP ${resp.status}` };
      } catch (err) {
        clearTimeout(timer);
        if (attempt === 0) continue;
        return { ok: false, status: 0, latency_ms: Date.now() - startedAt, error: err?.message || String(err) };
      }
    }
    return { ok: false, error: "unknown_error" };
  }

  async testAgentWebhook(agentId) {
    if (this._outboundDisabled) {
      return this._outboundDisabledResult(0);
    }
    const agent = this.store.getAgent(agentId);
    if (!agent) return { ok: false, error: "Agent 不存在" };
    return this.sendToAgent(agentId, {
      event: "webhook.test",
      agent_id: agent.id,
      hub_url: this._hubBaseUrl(),
      timestamp: Date.now(),
      message: "来自 a2a-hub 的 Webhook 连通性测试消息",
    });
  }

  handleEvent(event) {
    if (!event || this._stopped || this._disabled || this._outboundDisabled) return;
    const hasCustomSender = this.sendToAgent !== WebhookDispatcher.prototype.sendToAgent;
    if (
      event.runId &&
      event.fromNode &&
      event.fromNode !== "owner" &&
      ["workflow.completed", "workflow.confirm_required", "workflow.paused_error"].includes(event.type)
    ) {
      // 先确认发起方确实配置了 Webhook，再读取 Hub URL，避免无 Webhook 节点高频触发配置读取。
      if (!hasCustomSender) {
        const cfg = this.store.getAgentWebhookSecret(event.fromNode);
        if (!cfg || !cfg.url) return;
      }
      const dedupeKey = `${event.type}:${event.fromNode}:${event.runId}:${event.seq || 0}`;
      if (this._remember(dedupeKey)) {
        const payload = {
          event: event.type,
          seq: Number(event.seq || 0),
          run_id: event.runId,
          context_id: event.contextId || "",
          from_node: event.fromNode || "",
          step_index: event.stepIndex ?? null,
          step_name: event.stepName || "",
          title: event.title || "",
          ...(event.early_stopped === true ? { early_stopped: true } : {}),
          hub_url: this._hubBaseUrl(),
          timestamp: Date.now(),
        };
        void this.sendToAgent(event.fromNode, payload).catch(() => {});
      }
      return;
    }
    if (!event.taskId) return;
    const targets = [];

    // 1) Worker 侧门铃：新任务入队或暂停后恢复
    if (event.type === "task.created" && event.state === "submitted" && event.agentId) {
      targets.push({ targetId: event.agentId, webhookEvent: "task.submitted" });
    } else if ((event.type === "task.resumed" || event.type === "task.requeued") && event.agentId) {
      targets.push({ targetId: event.agentId, webhookEvent: "task.resumed" });
    }

    // 2) Leader 侧门铃：如果任务发起方是注册在 Hub 上的 Leader Agent，在阻塞或终态时回调通知
    // 负责人异步协作的子任务在正常终态时由中台汇总后统一生成下一轮唤醒任务（task.created）通知，
    // 避免中途单子任务提前或重复响铃；但进入 input-required / auth-required 阻塞追问/审批时必须立即响铃通知发起方。
    const isCoordSubtaskBlocked =
      event.coordinatorSubtask && ["task.input_required", "task.auth_required"].includes(event.type);
    if (
      (!event.coordinatorSubtask || isCoordSubtaskBlocked) &&
      event.fromNode &&
      event.fromNode !== "owner" &&
      ["task.completed", "task.failed", "task.input_required", "task.auth_required", "task.rejected"].includes(event.type)
    ) {
      targets.push({ targetId: event.fromNode, webhookEvent: event.type });
    }

    if (targets.length === 0) return;

    const configuredTargets = hasCustomSender
      ? targets
      : targets.filter((item) => {
          const cfg = this.store.getAgentWebhookSecret(item.targetId);
          return Boolean(cfg && cfg.url);
        });
    if (configuredTargets.length === 0) return;

    const hubUrl = this._hubBaseUrl();
    for (const item of configuredTargets) {
      const dedupeKey = `${item.webhookEvent}:${item.targetId}:${event.taskId}:${event.seq || 0}:${event.messageId || 0}`;
      if (!this._remember(dedupeKey)) continue;
      const payload = {
        event: item.webhookEvent,
        seq: Number(event.seq || 0),
        task_id: event.taskId,
        context_id: event.contextId || "",
        agent_id: event.agentId || "",
        from_node: event.fromNode || "",
        state: event.state || "",
        title: event.title || "",
        hub_url: hubUrl,
        timestamp: Date.now(),
      };
      // 异步发送不阻塞核心请求链路
      void this.sendToAgent(item.targetId, payload).catch(() => {});
    }
  }
}
