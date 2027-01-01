// 统一 Hub HTTP 客户端（GatewayClient），供电脑设备守护进程、独立 Agent 进程与 ah CLI 共用。

import { BROWSER_USER_AGENT } from "../core/config.mjs";

const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const DEFAULT_HEARTBEAT_RETRY_DELAYS_MS = [500, 1500];
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
]);

function withClaimToken(body, claimToken, claim_token) {
  const tok = claimToken ?? claim_token;
  // 原样透传 tok，避免把数组等非字符串隐式 String() 强转为合法令牌绕过服务端类型校验
  return tok !== undefined && tok !== null && tok !== "" ? { ...body, claim_token: tok } : body;
}

function isTransientNetworkCode(code) {
  const s = String(code || "").trim().toUpperCase();
  return Boolean(s) && (TRANSIENT_NETWORK_CODES.has(s) || s.startsWith("UND_ERR_"));
}

export function isTransientGatewayError(err, externalSignal = null) {
  if (!err || externalSignal?.aborted) return false;
  if (err?.name === "AbortError") return false;
  const status = Number(err?.status);
  if (Number.isFinite(status) && status > 0) {
    return TRANSIENT_HTTP_STATUSES.has(status);
  }
  if (err instanceof TypeError && /fetch failed/i.test(String(err.message || ""))) {
    return true;
  }
  return isTransientNetworkCode(err?.code) || isTransientNetworkCode(err?.cause?.code);
}

function sleepWithSignal(ms, signal = null) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, waitMs);
    // 重试退避等待必须保持 ref，避免 CLI 或守护进程在 502 退避等待期间因事件循环无其他活跃句柄而静默退出丢回执。
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export class GatewayClient {
  constructor(
    baseUrl,
    {
      token = "",
      fetchFn = globalThis.fetch,
      defaultTimeoutMs = 20_000,
      transientRetryDelaysMs = DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
      heartbeatRetryDelaysMs = DEFAULT_HEARTBEAT_RETRY_DELAYS_MS,
    } = {}
  ) {
    this.baseUrl = String(baseUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    this.token = String(token || "").trim();
    this.fetchFn = fetchFn;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.transientRetryDelaysMs = Array.isArray(transientRetryDelaysMs)
      ? transientRetryDelaysMs
      : DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    this.heartbeatRetryDelaysMs = Array.isArray(heartbeatRetryDelaysMs)
      ? heartbeatRetryDelaysMs
      : DEFAULT_HEARTBEAT_RETRY_DELAYS_MS;
  }

  async requestWithTransientRetry(method, path, { retryDelaysMs = this.transientRetryDelaysMs, ...opts } = {}) {
    const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        return await this.request(method, path, opts);
      } catch (err) {
        lastErr = err;
        if (attempt >= delays.length || !isTransientGatewayError(err, opts.signal)) {
          throw err;
        }
        await sleepWithSignal(delays[attempt], opts.signal);
      }
    }
    throw lastErr;
  }

  async request(method, path, { body = null, rawBuffer = null, headers = {}, timeoutMs, signal = null } = {}) {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const reqHeaders = {
      "User-Agent": BROWSER_USER_AGENT,
      "Accept": "application/json",
      ...headers,
    };
    if (this.token) {
      reqHeaders.Authorization = `Bearer ${this.token}`;
    }
    let payload;
    if (rawBuffer !== null) {
      payload = rawBuffer;
    } else if (body !== null && body !== undefined) {
      reqHeaders["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const controller = new AbortController();
    const waitMs = Number(timeoutMs || this.defaultTimeoutMs);
    const timer = setTimeout(() => controller.abort(), waitMs);
    if (typeof timer.unref === "function") timer.unref();
    // 要求 Node >= 24，原生 AbortSignal.any 始终可用。
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;

    try {
      const resp = await this.fetchFn(url, {
        method,
        headers: reqHeaders,
        body: payload,
        signal: combinedSignal,
      });
      const ct = String(resp.headers?.get?.("content-type") || "").toLowerCase();
      if (!resp.ok) {
        let parsed = null;
        if (ct.includes("application/json")) {
          try { parsed = await resp.json(); } catch {}
        } else {
          try { parsed = { message: await resp.text() }; } catch {}
        }
        const err = new Error(parsed?.message || `HTTP ${resp.status}`);
        err.status = resp.status;
        err.code = parsed?.error || `http_${resp.status}`;
        err.payload = parsed;
        throw err;
      }
      if (ct.includes("application/json")) {
        return await resp.json();
      }
      return await resp.text();
    } finally {
      clearTimeout(timer);
    }
  }

  get(path, opts = {}) {
    return this.request("GET", path, opts);
  }

  post(path, body = {}, opts = {}) {
    return this.request("POST", path, { ...opts, body });
  }

  put(path, body = {}, opts = {}) {
    return this.request("PUT", path, { ...opts, body });
  }

  patch(path, body = {}, opts = {}) {
    return this.request("PATCH", path, { ...opts, body });
  }

  del(path, opts = {}) {
    return this.request("DELETE", path, opts);
  }

  health() {
    return this.get("/api/v1/health");
  }

  wellKnown() {
    return this.get("/.well-known/agent.json");
  }

  // ---- Device 接口 ----

  syncDevice(deviceId, workers, deviceMeta = {}, opts = {}) {
    return this.post(`/api/v1/devices/${encodeURIComponent(deviceId)}/sync`, {
      workers,
      ...deviceMeta,
    }, opts);
  }

  reportWakeResult(deviceId, result = {}, opts = {}) {
    return this.post(`/api/v1/devices/${encodeURIComponent(deviceId)}/wake-results`, result, opts);
  }

  reportSettingsResult(deviceId, result = {}, opts = {}) {
    return this.post(`/api/v1/devices/${encodeURIComponent(deviceId)}/settings-results`, result, opts);
  }

  reportDoctorReport(deviceId, report = {}, opts = {}) {
    return this.post(`/api/v1/devices/${encodeURIComponent(deviceId)}/doctor-report`, report, opts);
  }

  pollDevice(deviceId, { since = 0, timeout = 35, mode = "full", activeTaskIds = [], seenSteerIds = [], imessageWake = undefined, signal = null } = {}) {
    const qs = new URLSearchParams({ since: String(since), timeout: String(timeout) });
    if (mode && mode !== "full") {
      qs.set("mode", String(mode));
    }
    if (Array.isArray(activeTaskIds) && activeTaskIds.length > 0) {
      const cleanActive = activeTaskIds.slice(0, 64).map((id) => String(id || "").trim()).filter(Boolean);
      if (cleanActive.length > 0) qs.set("active_task_ids", cleanActive.join(","));
    }
    if (Array.isArray(seenSteerIds) && seenSteerIds.length > 0) {
      const cleanSteers = seenSteerIds.slice(0, 128).map((id) => String(id || "").trim()).filter(Boolean);
      if (cleanSteers.length > 0) qs.set("seen_steer_ids", cleanSteers.join(","));
    }
    if (imessageWake !== undefined && imessageWake !== null) {
      qs.set("imessage_wake", imessageWake ? "1" : "0");
    }
    return this.get(`/api/v1/devices/${encodeURIComponent(deviceId)}/poll?${qs}`, {
      timeoutMs: (timeout + 15) * 1000,
      signal,
    });
  }

  // ---- Agent 接口 ----

  listAgents({ enabled = false, online = false } = {}) {
    const qs = new URLSearchParams();
    if (enabled) qs.set("enabled", "1");
    if (online) qs.set("online", "1");
    const query = qs.toString();
    return this.get(query ? `/api/v1/agents?${query}` : "/api/v1/agents");
  }

  registerAgent(payload, opts = {}) {
    return this.post("/api/v1/agents/register", payload, opts);
  }

  checkAgent(agentId) {
    return this.get(`/api/v1/agents/${encodeURIComponent(agentId)}/check`);
  }

  pollAgent(agentId, { since = 0, timeout = 35, excludeIds = null, minSeq = null, signal = null } = {}) {
    const qs = new URLSearchParams({ since: String(since), timeout: String(timeout) });
    if (Array.isArray(excludeIds) && excludeIds.length > 0) {
      qs.set("exclude_ids", excludeIds.slice(0, 50).join(","));
    }
    if (minSeq !== null && minSeq !== undefined && Number(minSeq) > 0) {
      qs.set("min_seq", String(minSeq));
    }
    return this.get(`/api/v1/agents/${encodeURIComponent(agentId)}/poll?${qs}`, {
      timeoutMs: (timeout + 15) * 1000,
      signal,
    });
  }

  inboxAgent(agentId, { state = "", limit = 100 } = {}) {
    return this.listTasks({
      agent: agentId,
      ...(state ? { state } : {}),
      limit,
    });
  }

  getAgentUpdates(agentId, { since = null, ack = null, advance = false, full = false, includeWorking = false } = {}) {
    const qs = new URLSearchParams();
    if (since !== null && since !== undefined && since !== "") qs.set("since", String(since));
    if (ack !== null && ack !== undefined && ack !== "") qs.set("ack", String(ack));
    if (advance) qs.set("new", "1");
    if (full) qs.set("full", "1");
    if (includeWorking) qs.set("include_working", "1");
    const q = qs.toString();
    return this.get(`/api/v1/agents/${encodeURIComponent(agentId)}/updates${q ? `?${q}` : ""}`);
  }

  upsertSchedule(agentId, scheduleId, payload = {}) {
    const body =
      agentId && agentId !== "__hub__" && payload && typeof payload === "object" && payload.agent_id === undefined
        ? { agent_id: agentId, ...payload }
        : payload;
    return this.put(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, body);
  }

  deleteSchedule(agentId, scheduleId, { driver = "" } = {}) {
    const params = new URLSearchParams();
    if (agentId) params.set("agent_id", agentId);
    if (driver) params.set("driver", driver);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return this.del(`/api/v1/schedules/${encodeURIComponent(scheduleId)}${qs}`);
  }

  reportScheduleRun(agentId, scheduleId, payload = {}, idempotencyKey = "") {
    const body =
      agentId && agentId !== "__hub__" && payload && typeof payload === "object" && payload.agent_id === undefined
        ? { agent_id: agentId, ...payload }
        : payload;
    return this.post(
      `/api/v1/schedules/${encodeURIComponent(scheduleId)}/runs`,
      body,
      {
        headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
      }
    );
  }

  upsertHubSchedule(scheduleId, payload = {}) {
    const body =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? { ...payload, driver: "hub" }
        : { driver: "hub" };
    return this.put(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, body);
  }

  getScheduleHook(scheduleId) {
    return this.get(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/hook`);
  }

  rotateScheduleHookToken(scheduleId) {
    return this.post(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/rotate-hook-token`, {});
  }

  fireEventHook(scheduleId, hookToken, body = {}) {
    // 构造独立客户端避免 this.token（owner/agent 身份）覆盖外部 Hook Bearer 令牌。
    const hookClient = new GatewayClient(this.baseUrl, {
      token: String(hookToken || ""),
      fetchFn: this.fetchFn,
      defaultTimeoutMs: this.defaultTimeoutMs,
    });
    return hookClient.post(`/api/v1/hooks/${encodeURIComponent(scheduleId)}`, body);
  }

  // ---- Task 接口 ----

  listTasks(params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const q = qs.toString();
    return this.get(`/api/v1/tasks${q ? `?${q}` : ""}`);
  }

  getTask(taskId, opts = {}) {
    return this.get(`/api/v1/tasks/${encodeURIComponent(taskId)}`, opts);
  }

  dispatchTask(payload, idempotencyKey = "") {
    return this.post("/api/v1/tasks", payload, {
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    });
  }

  claimNext({ agentIds = null, leaseSec } = {}) {
    return this.post("/api/v1/tasks/claim", {
      ...(Array.isArray(agentIds) ? { agent_ids: agentIds } : {}),
      ...(leaseSec !== undefined && leaseSec !== null && leaseSec !== "" ? { lease_sec: leaseSec } : {}),
    });
  }

  claimTask(taskId, { leaseSec } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/claim`, {
      ...(leaseSec !== undefined && leaseSec !== null && leaseSec !== "" ? { lease_sec: leaseSec } : {}),
    });
  }

  heartbeat(
    taskId,
    {
      progress = {},
      leaseSec,
      claimToken,
      claim_token,
      ackSteerIds,
      ack_steer_ids,
      steerResults,
      steer_results,
      replayGuardArm,
      replay_guard_arm,
      verifyOnly,
      verify_only,
      timeoutMs,
      noRetry = false,
      retryDelaysMs,
      signal = null,
    } = {}
  ) {
    const acks = Array.isArray(ackSteerIds) ? ackSteerIds : Array.isArray(ack_steer_ids) ? ack_steer_ids : [];
    const results = Array.isArray(steerResults) ? steerResults : Array.isArray(steer_results) ? steer_results : [];
    const effectiveDelays = noRetry
      ? []
      : (Array.isArray(retryDelaysMs) ? retryDelaysMs : this.heartbeatRetryDelaysMs);
    const body = {
      progress,
      ...(leaseSec !== undefined && leaseSec !== null && leaseSec !== "" ? { lease_sec: leaseSec } : {}),
      ...(acks.length ? { ack_steer_ids: acks } : {}),
      ...(results.length ? { steer_results: results } : {}),
    };
    if (replay_guard_arm !== undefined) {
      body.replay_guard_arm = replay_guard_arm;
    } else if (replayGuardArm !== undefined && replayGuardArm !== false) {
      body.replay_guard_arm = replayGuardArm;
    }
    if (verify_only !== undefined) {
      body.verify_only = verify_only;
    } else if (verifyOnly !== undefined && verifyOnly !== false) {
      body.verify_only = verifyOnly;
    }
    return this.requestWithTransientRetry("POST", `/api/v1/tasks/${encodeURIComponent(taskId)}/heartbeat`, {
      body: withClaimToken(body, claimToken, claim_token),
      retryDelaysMs: effectiveDelays,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal,
    });
  }

  reportActivity(taskId, payload = {}) {
    const { claimToken, claim_token, ackInstructionIds, ack_instruction_ids, signal = null, timeoutMs = 5000, ...rest } = payload || {};
    const body = { ...rest };
    if (ackInstructionIds !== undefined && body.ack_instruction_ids === undefined) {
      body.ack_instruction_ids = ackInstructionIds;
    } else if (ack_instruction_ids !== undefined && body.ack_instruction_ids === undefined) {
      body.ack_instruction_ids = ack_instruction_ids;
    }
    // 单次短超时 POST，不走多秒瞬态重试，确保工作动态上报绝不拖慢或阻塞主任务执行。
    return this.post(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/activities`,
      withClaimToken(body, claimToken, claim_token),
      { timeoutMs, signal }
    );
  }

  submitTranscriptExcerpts(
    taskId,
    { grantToken, grant_token, claimToken, claim_token, phase = "", items = [], partial = false, timeoutMs = 5000, signal = null } = {}
  ) {
    const effGrant = grantToken ?? grant_token ?? "";
    const effClaim = claimToken ?? claim_token ?? "";
    const effPhase = String(phase || "").trim();
    const body = {
      ...(effPhase ? { phase: effPhase } : {}),
      ...(effGrant ? { grant_token: effGrant } : {}),
      ...(effClaim ? { claim_token: effClaim } : {}),
      items: Array.isArray(items) ? items : [],
      partial: Boolean(partial),
    };
    // 单次短超时 POST，不做瞬态重试，确保过程摘录补写绝不阻塞或影响正式回执与后续领单。
    return this.post(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/transcript-excerpts`,
      body,
      { timeoutMs, signal }
    );
  }

  listTaskActivities(taskId, { scope = "", afterId = 0, after_id = 0, limit = 0, signal = null } = {}) {
    const qs = new URLSearchParams();
    if (scope) qs.set("scope", String(scope));
    const aid = Number(afterId || after_id || 0);
    if (Number.isFinite(aid) && aid > 0) qs.set("after_id", String(Math.trunc(aid)));
    const lim = Number(limit || 0);
    if (Number.isFinite(lim) && lim > 0) qs.set("limit", String(Math.trunc(lim)));
    const q = qs.toString();
    return this.get(`/api/v1/tasks/${encodeURIComponent(taskId)}/activities${q ? `?${q}` : ""}`, { signal });
  }

  complete(taskId, payload = {}) {
    const { claimToken, claim_token, signal = null, ...rest } = payload || {};
    return this.requestWithTransientRetry("POST", `/api/v1/tasks/${encodeURIComponent(taskId)}/complete`, {
      body: withClaimToken(rest, claimToken, claim_token),
      signal,
    });
  }

  fail(
    taskId,
    {
      error = "execution_failed",
      retryable = false,
      error_class,
      errorClass,
      error_text,
      errorText,
      reset_at,
      resetAt,
      error_provider,
      errorProvider,
      actual_model,
      actualModel,
      timezone,
      data = {},
      claimToken,
      claim_token,
      signal = null,
    } = {}
  ) {
    const body = {
      error,
      retryable,
      data,
    };
    const effClass = error_class ?? errorClass;
    const effText = error_text ?? errorText;
    const effReset = reset_at ?? resetAt;
    const effProvider = error_provider ?? errorProvider;
    const effActualModel = actual_model ?? actualModel;
    if (effClass !== undefined && effClass !== null && String(effClass).trim() !== "") {
      body.error_class = String(effClass).trim();
    }
    if (effText !== undefined && effText !== null) {
      body.error_text = String(effText);
    }
    if (effReset !== undefined && effReset !== null && String(effReset).trim() !== "") {
      body.reset_at = String(effReset).trim();
    }
    if (effProvider !== undefined && effProvider !== null && String(effProvider).trim() !== "") {
      body.error_provider = String(effProvider).trim();
    }
    if (effActualModel !== undefined && effActualModel !== null && String(effActualModel).trim() !== "") {
      body.actual_model = String(effActualModel).trim();
    }
    if (timezone !== undefined && timezone !== null && String(timezone).trim() !== "") {
      body.timezone = String(timezone).trim();
    }
    return this.requestWithTransientRetry("POST", `/api/v1/tasks/${encodeURIComponent(taskId)}/fail`, {
      body: withClaimToken(body, claimToken, claim_token),
      signal,
    });
  }

  ask(taskId, { prompt, choices = [], data = {}, claimToken, claim_token, signal = null } = {}) {
    return this.requestWithTransientRetry("POST", `/api/v1/tasks/${encodeURIComponent(taskId)}/ask`, {
      body: withClaimToken({
        prompt,
        choices,
        data,
      }, claimToken, claim_token),
      signal,
    });
  }

  requestAuth(taskId, { reason, commandPreview = "", actionSummary = "", riskLevel = "high", data = {}, claimToken, claim_token, signal = null } = {}) {
    return this.requestWithTransientRetry("POST", `/api/v1/tasks/${encodeURIComponent(taskId)}/auth`, {
      body: withClaimToken({
        reason,
        command_preview: commandPreview,
        ...(actionSummary ? { action_summary: actionSummary } : {}),
        risk_level: riskLevel,
        data,
      }, claimToken, claim_token),
      signal,
    });
  }

  replyTask(taskId, { body, data = {}, attachments = [], requestId = "", request_id = "", idempotencyKey = "" } = {}) {
    const reqId = String(requestId || request_id || "").trim();
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/reply`, {
      body,
      data,
      attachments,
      ...(reqId ? { request_id: reqId } : {}),
    }, {
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    });
  }

  steerTask(taskId, { text = "", idempotencyKey = "" } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/steer`, {
      text,
    }, {
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    });
  }

  sendTaskInstruction(taskId, { text = "", idempotencyKey = "" } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/instructions`, {
      text,
    }, {
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    });
  }

  replyPendingRequest(requestId, { body = "", data = {}, attachments = [], idempotencyKey = "" } = {}) {
    return this.post(`/api/v1/pending-requests/${encodeURIComponent(requestId)}/reply`, {
      body,
      data,
      attachments,
    }, {
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    });
  }

  cancelTask(taskId, reason = "") {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { reason });
  }

  resolveTask(taskId) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/resolve`, {});
  }

  resolveAllFailed(opts = "") {
    if (opts && typeof opts === "object") {
      const body = {};
      if (opts.contextId || opts.context_id) body.context_id = opts.contextId || opts.context_id;
      if (opts.sinceMs || opts.since_ms) body.since_ms = opts.sinceMs || opts.since_ms;
      return this.post("/api/v1/tasks/resolve-all", body);
    }
    return this.post("/api/v1/tasks/resolve-all", opts ? { context_id: opts } : {});
  }

  retryTask(taskId, payload = {}) {
    const body = payload && typeof payload === "object" ? { ...payload } : {};
    if (body.confirmReplay === true && body.confirm_replay === undefined) {
      body.confirm_replay = true;
    }
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/retry`, body);
  }

  deleteTask(taskId) {
    return this.del(`/api/v1/tasks/${encodeURIComponent(taskId)}`);
  }

  deleteThread(contextId) {
    return this.del(`/api/v1/threads/${encodeURIComponent(contextId)}`);
  }

  stopCoordinator(contextId, { rootTaskId = null, reason = "" } = {}) {
    return this.post(`/api/v1/threads/${encodeURIComponent(contextId)}/coordinator/stop`, {
      ...(rootTaskId ? { root_task_id: rootTaskId } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  // ---- Workflows ----

  listWorkflows(params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const q = qs.toString();
    return this.get(`/api/v1/workflows/runs${q ? `?${q}` : ""}`);
  }

  getWorkflow(runId) {
    return this.get(`/api/v1/workflows/runs/${encodeURIComponent(runId)}`);
  }

  startWorkflow(payload = {}) {
    return this.post("/api/v1/workflows/runs", payload);
  }

  confirmWorkflow(runId, payload = {}) {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new Error("confirmWorkflow 参数必须为对象 { step_index, review_ref, note? }");
    }
    const body = { ...payload };
    if (body.note === undefined) body.note = "";
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/confirm`, body);
  }

  reviseWorkflow(runId, payload = {}) {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new Error("reviseWorkflow 参数必须为对象 { step_index, review_ref, feedback }");
    }
    const body = { ...payload };
    if (body.feedback === undefined) body.feedback = "";
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/revise`, body);
  }

  retryWorkflow(runId, opts = {}) {
    const body =
      opts && typeof opts === "object" && (opts.confirmReplay === true || opts.confirm_replay === true)
        ? { confirm_replay: true }
        : {};
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/retry`, body);
  }

  skipWorkflow(runId, noteOrOpts = "") {
    const isObj = typeof noteOrOpts === "object" && noteOrOpts !== null;
    const note = isObj ? String(noteOrOpts.note ?? "") : String(noteOrOpts ?? "");
    const force = isObj ? Boolean(noteOrOpts.force) : false;
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/skip`, {
      note,
      ...(force ? { force: true } : {}),
    });
  }

  cancelWorkflow(runId, reasonOrOpts = "") {
    const reason =
      typeof reasonOrOpts === "object" && reasonOrOpts !== null
        ? String(reasonOrOpts.reason ?? "")
        : String(reasonOrOpts ?? "");
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/cancel`, { reason });
  }

  relayTask(taskId, payload = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/relay`, payload);
  }

  ackSchedule(agentId, scheduleId) {
    const hasAgent = scheduleId !== undefined && scheduleId !== null && scheduleId !== "";
    const sid = hasAgent ? scheduleId : agentId;
    const body = hasAgent && agentId && agentId !== "__hub__" ? { agent_id: agentId } : {};
    return this.post(`/api/v1/schedules/${encodeURIComponent(sid)}/ack`, body);
  }

  decideApproval(taskId, { decision, note = "", requestId = "", channel = "" } = {}) {
    return this.post(`/api/v1/approvals/${encodeURIComponent(taskId)}/decide`, {
      decision,
      note,
      request_id: requestId,
      ...(channel ? { channel } : {}),
    });
  }

  // ---- Files ----

  uploadFile({ buffer, name = "file.bin", mime = "application/octet-stream", taskId = null, timeoutMs = 120_000, signal = null } = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
    // 使用原生二进制流 + 头部元数据直传（对齐 routes/files.mjs，规避 JSON base64 膨胀触发 2 MiB 上限 413）
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(String(name || "file.bin")),
      ...(mime ? { "X-File-Mime": String(mime) } : {}),
      ...(taskId ? { "X-Task-Id": String(taskId) } : {}),
    };
    return this.request("POST", "/api/v1/files", {
      rawBuffer: buf,
      headers,
      timeoutMs,
      signal,
    });
  }

  async downloadFile(fileId, { timeoutMs = 60_000, signal = null } = {}) {
    const url = `${this.baseUrl}/api/v1/files/${encodeURIComponent(fileId)}`;
    const headers = { "User-Agent": BROWSER_USER_AGENT };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const controller = new AbortController();
    const waitMs = Math.max(1000, Number(timeoutMs) || 60_000);
    const timer = setTimeout(() => controller.abort(), waitMs);
    if (typeof timer.unref === "function") timer.unref();
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const resp = await this.fetchFn(url, { headers, signal: combinedSignal });
      if (!resp.ok) {
        const err = new Error(`下载文件失败: HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const ab = await resp.arrayBuffer();
      return Buffer.from(ab);
    } finally {
      clearTimeout(timer);
    }
  }
}
