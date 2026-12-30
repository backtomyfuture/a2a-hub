// 托管模式策略校验、租户配置白名单、Cookie 写 CSRF 校验、敏感设置掩码与运行时生命周期跟踪（零外部依赖）。

import path from "node:path";
import { timingSafeEqualStr } from "./access.mjs";
import { readEnvFileCached } from "./config.mjs";

// 托管模式下仅允许读取的租户级配置白名单；严格屏蔽宿主机路径、代理、机主静态口令、公网地址覆盖及平台秘密。
export const HOSTED_ENV_WHITELIST = Object.freeze(new Set([
  "AH_LOCALE",
  "AH_NOTIFY_ON",
  "AH_FEISHU_WEBHOOK",
  "AH_BARK_URL",
  "AH_TELEGRAM_BOT_TOKEN",
  "AH_TELEGRAM_CHAT_ID",
  "AH_NOTIFY_WEBHOOK",
  "AH_APPROVAL_LINKS",
  "AH_APPROVAL_LINK_TTL_MIN",
  "AH_APPROVAL_TIMEOUT_MIN",
  "AH_FINDING_COALESCE_MS",
  "AH_MCP_EVENTS_ENABLED",
  "AH_TIMEZONE",
]));

export const MASKED_SECRET_MARKER = "••••••";

function makeError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

// 校验并规范化托管租户固定 publicUrl：仅允许 http/https，禁止用户信息、查询串和片段。
export function normalizeHostedPublicUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) {
    throw makeError("托管模式必须提供合法的 publicUrl", "invalid_hosted_public_url", 400);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw makeError(`托管模式 publicUrl 格式无效: ${s.slice(0, 120)}`, "invalid_hosted_public_url", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw makeError("托管模式 publicUrl 仅支持 http 或 https 协议", "invalid_hosted_public_url", 400);
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw makeError("托管模式 publicUrl 不能包含凭据、查询参数或片段", "invalid_hosted_public_url", 400);
  }
  const cleanUrl = parsed.toString().replace(/\/+$/, "");
  const cleanOrigin = parsed.origin.replace(/\/+$/, "");
  return { url: cleanUrl, origin: cleanOrigin };
}

// 校验宿主注入的 hostedPolicy 契约；必须在开库、生成密钥与启动回调前调用。
export function validateHostedPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw makeError("托管模式必须提供 hostedPolicy 对象", "hosted_policy_required", 400);
  }
  if (typeof policy.resolveOwner !== "function") {
    throw makeError("hostedPolicy 缺少 resolveOwner(req) 函数", "hosted_policy_required", 400);
  }
  if (typeof policy.beginLogin !== "function") {
    throw makeError("hostedPolicy 缺少 beginLogin(req, res) 函数", "hosted_policy_required", 400);
  }
  if (typeof policy.logout !== "function") {
    throw makeError("hostedPolicy 缺少 logout(req, res) 函数", "hosted_policy_required", 400);
  }
  return {
    resolveOwner: policy.resolveOwner,
    beginLogin: policy.beginLogin,
    logout: policy.logout,
    quota: policy.quota,
    allowOutbound: policy.allowOutbound === true,
    outbound: policy.outbound && typeof policy.outbound === "object" ? policy.outbound : null,
  };
}

export function filterHostedEnv(rawEnv = {}) {
  const out = {};
  if (!rawEnv || typeof rawEnv !== "object") return out;
  for (const key of HOSTED_ENV_WHITELIST) {
    const val = rawEnv[key];
    if (val !== undefined && val !== null) {
      out[key] = String(val);
    }
  }
  return out;
}

// 托管模式下仅读取租户目录的 app.env 白名单字段，并叠加宿主显式传入的过滤后环境（绝不合并 process.env）。
export function readHostedTenantEnv(configDir, baseEnv = {}) {
  const fromFile = configDir
    ? filterHostedEnv(readEnvFileCached(path.join(configDir, "app.env")))
    : {};
  const fromBase = filterHostedEnv(baseEnv);
  return { ...fromFile, ...fromBase };
}

// 托管模式 Cookie 会话写请求 CSRF 与精确 Origin 校验。
export function verifyHostedCookieWriteCsrf(
  req,
  { expectedOrigin = "", expectedCsrfToken = "", requireCsrfToken = true, providedCsrfToken = undefined } = {}
) {
  const secFetchSite = req?.headers?.["sec-fetch-site"];
  if (secFetchSite !== undefined && String(secFetchSite).trim() !== "") {
    if (String(secFetchSite).trim().toLowerCase() !== "same-origin") {
      return {
        ok: false,
        reason: "cross_site_fetch",
        error: "拒绝跨站写请求（Sec-Fetch-Site 必须为 same-origin）",
      };
    }
  }

  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (!rawOrigin) {
    return {
      ok: false,
      reason: "missing_origin",
      error: "写请求缺少精确同源 Origin 头",
    };
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return {
      ok: false,
      reason: "invalid_origin",
      error: "Origin 请求头格式无效",
    };
  }

  const targetOrigin = String(expectedOrigin || "").trim().replace(/\/+$/, "").toLowerCase();
  if (!targetOrigin || parsedOrigin.origin.toLowerCase() !== targetOrigin) {
    return {
      ok: false,
      reason: "origin_mismatch",
      error: "Origin 与当前托管租户来源不匹配",
    };
  }

  if (requireCsrfToken) {
    const token = providedCsrfToken !== undefined
      ? String(providedCsrfToken || "").trim()
      : String(req?.headers?.["x-ah-csrf"] || "").trim();
    const expected = String(expectedCsrfToken || "").trim();
    if (!expected || !token || !timingSafeEqualStr(token, expected)) {
      return {
        ok: false,
        reason: "csrf_forbidden",
        error: "缺少或无效的 X-AH-CSRF 校验令牌",
      };
    }
  }

  return { ok: true };
}

// 敏感 URL 只回显来源域名与掩码，不暴露路径密钥或查询参数凭据。
export function maskSensitiveUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    return `${u.origin}/${MASKED_SECRET_MARKER}`;
  } catch {
    return MASKED_SECRET_MARKER;
  }
}

// 解析托管敏感设置的保留 / 更新 / 删除三种显式动作，防止掩码值或空值意外覆盖真实密钥。
export function parseSensitiveSettingAction(rawValue, clearFlag = false) {
  if (clearFlag === true || rawValue === null) {
    return { ok: true, action: "delete" };
  }
  if (rawValue === undefined) {
    return { ok: true, action: "keep" };
  }
  if (typeof rawValue === "object" && !Array.isArray(rawValue)) {
    const act = String(rawValue.action || "").trim().toLowerCase();
    if (act === "keep") return { ok: true, action: "keep" };
    if (act === "delete" || act === "clear") return { ok: true, action: "delete" };
    if (act === "update" || act === "set") {
      const v = String(rawValue.value ?? "").trim();
      if (!v) return { ok: false, code: "invalid_setting_value", error: "更新敏感设置时 value 不能为空" };
      if (v.includes(MASKED_SECRET_MARKER)) {
        return { ok: false, code: "masked_value_rejected", error: "不能提交掩码占位符作为新的敏感配置值" };
      }
      return { ok: true, action: "update", value: v };
    }
    return { ok: false, code: "invalid_setting_action", error: "敏感设置 action 仅支持 keep / update / delete" };
  }
  if (typeof rawValue !== "string") {
    return { ok: false, code: "invalid_setting_value", error: "敏感设置值必须为字符串、null 或动作对象" };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: true, action: "keep" };
  }
  if (trimmed.includes(MASKED_SECRET_MARKER)) {
    return { ok: false, code: "masked_value_rejected", error: "不能提交掩码占位符作为新的敏感配置值" };
  }
  return { ok: true, action: "update", value: trimmed };
}

export function createHostedOutboundDisabledError(channel = "outbound") {
  const err = new Error(`托管模式默认关闭未隔离出站（${channel}）`);
  err.code = "hosted_outbound_disabled";
  err.statusCode = 403;
  return err;
}

export function createDisabledHostedOutboundFetch(channel = "outbound") {
  return async function disabledHostedOutboundFetch() {
    throw createHostedOutboundDisabledError(channel);
  };
}

export function createDisabledHostedOutboundSender(channel = "outbound") {
  return async function disabledHostedOutboundSender() {
    throw createHostedOutboundDisabledError(channel);
  };
}

// 运行时生命周期控制器：跟踪在途 HTTP 请求、长连接（SSE / Longpoll）与异步后台回调，
// 保证 drain() 先拒新流量并排空在途工作，再由 stop() 安全关库，防止关库后回调访问已关闭的 SQLite 句柄。
export function createRuntimeLifecycle() {
  let state = "running"; // "running" | "draining" | "stopped"
  let drainTimedOut = false;

  const activeHttp = new Set();
  const activeAsync = new Set();
  const activeSse = new Set();
  const activeLongPolls = new Set();
  const idleWaiters = new Set();

  const notifyIfQuiescent = () => {
    if (activeHttp.size === 0 && activeAsync.size === 0) {
      for (const resolve of [...idleWaiters]) {
        idleWaiters.delete(resolve);
        resolve();
      }
    }
  };

  return {
    get state() {
      return state;
    },
    get drainTimedOut() {
      return drainTimedOut;
    },
    isAcceptingRequests() {
      return state === "running";
    },
    isDraining() {
      return state === "draining";
    },
    isStopped() {
      return state === "stopped";
    },
    markDraining() {
      if (state === "running") state = "draining";
    },
    markStopped() {
      state = "stopped";
    },
    markDrainTimedOut() {
      drainTimedOut = true;
    },

    // 单次释放语义：无论 finish、close、aborted、error 或 handler 异常以何种顺序触发，引用只释放一次。
    beginHttpRequest(req, res) {
      const entry = {
        released: false,
        handlerDone: false,
        responseDone: false,
      };
      activeHttp.add(entry);

      const detach = () => {
        res?.off?.("finish", onResponseDone);
        res?.off?.("close", onResponseDone);
        res?.off?.("error", onResponseDone);
        req?.off?.("aborted", onReqAborted);
        req?.off?.("error", onReqAborted);
      };

      const release = () => {
        if (entry.released) return;
        entry.released = true;
        detach();
        activeHttp.delete(entry);
        notifyIfQuiescent();
      };

      const maybeRelease = () => {
        if (entry.handlerDone && (entry.responseDone || res?.writableFinished || res?.destroyed)) {
          release();
        }
      };

      const onResponseDone = () => {
        entry.responseDone = true;
        maybeRelease();
      };

      const onReqAborted = () => {
        entry.responseDone = true;
        maybeRelease();
      };

      res?.once?.("finish", onResponseDone);
      res?.once?.("close", onResponseDone);
      res?.once?.("error", onResponseDone);
      req?.once?.("aborted", onReqAborted);
      req?.once?.("error", onReqAborted);

      return {
        markHandlerDone({ forceRelease = false } = {}) {
          entry.handlerDone = true;
          if (forceRelease || entry.responseDone || res?.writableFinished || res?.destroyed) {
            release();
          } else if (res?.writableEnded) {
            // 某些无真实 socket 的测试 mock 只设置 writableEnded 而不触发 finish 事件；微任务兜底释放。
            setImmediate(() => {
              if (!entry.released && (res?.writableEnded || res?.destroyed)) {
                release();
              }
            });
          }
        },
        forceRelease() {
          release();
        },
      };
    },

    registerSse(closeFn) {
      if (typeof closeFn !== "function") return () => {};
      activeSse.add(closeFn);
      return () => {
        activeSse.delete(closeFn);
      };
    },

    registerLongPoll(abortController) {
      if (!abortController || typeof abortController.abort !== "function") return () => {};
      activeLongPolls.add(abortController);
      return () => {
        activeLongPolls.delete(abortController);
      };
    },

    abortLiveConnections() {
      for (const ac of [...activeLongPolls]) {
        try { ac.abort(); } catch {}
      }
      activeLongPolls.clear();
      for (const closeFn of [...activeSse]) {
        try { closeFn(); } catch {}
      }
      activeSse.clear();
    },

    trackAsync(label, fn) {
      const token = { label: String(label || "async"), startedAt: Date.now() };
      activeAsync.add(token);
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        activeAsync.delete(token);
        notifyIfQuiescent();
      };
      try {
        const result = fn();
        if (result && typeof result.then === "function") {
          return Promise.resolve(result).finally(done);
        }
        done();
        return Promise.resolve(result);
      } catch (err) {
        done();
        return Promise.reject(err);
      }
    },

    async waitForQuiescent(timeoutMs = 5000) {
      if (activeHttp.size === 0 && activeAsync.size === 0) {
        return { timedOut: false, remainingHttp: 0, remainingAsync: 0 };
      }
      const limit = Math.max(0, Number(timeoutMs) || 0);
      if (limit === 0) {
        return {
          timedOut: activeHttp.size > 0 || activeAsync.size > 0,
          remainingHttp: activeHttp.size,
          remainingAsync: activeAsync.size,
        };
      }
      let timer = null;
      let timedOut = false;
      await new Promise((resolve) => {
        const onDone = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          idleWaiters.delete(onDone);
          resolve();
        };
        idleWaiters.add(onDone);
        timer = setTimeout(() => {
          timedOut = true;
          onDone();
        }, limit);
        if (typeof timer.unref === "function") timer.unref();
      });
      return {
        timedOut: timedOut && (activeHttp.size > 0 || activeAsync.size > 0),
        remainingHttp: activeHttp.size,
        remainingAsync: activeAsync.size,
      };
    },

    getCounts() {
      return {
        http: activeHttp.size,
        async: activeAsync.size,
        sse: activeSse.size,
        longpoll: activeLongPolls.size,
      };
    },
  };
}
