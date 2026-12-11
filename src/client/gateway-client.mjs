// 统一 Hub HTTP 客户端（GatewayClient），供电脑设备守护进程、独立 Agent 进程与 ah CLI 共用。

import { BROWSER_USER_AGENT } from "../core/config.mjs";

function withClaimToken(body, claimToken, claim_token) {
  const tok = claimToken ?? claim_token;
  return tok !== undefined && tok !== null && tok !== "" ? { ...body, claim_token: String(tok) } : body;
}

export class GatewayClient {
  constructor(baseUrl, { token = "", fetchFn = globalThis.fetch, defaultTimeoutMs = 20_000 } = {}) {
    this.baseUrl = String(baseUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    this.token = String(token || "").trim();
    this.fetchFn = fetchFn;
    this.defaultTimeoutMs = defaultTimeoutMs;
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

  pollDevice(deviceId, { since = 0, timeout = 35, signal = null } = {}) {
    const qs = new URLSearchParams({ since: String(since), timeout: String(timeout) });
    return this.get(`/api/v1/devices/${encodeURIComponent(deviceId)}/poll?${qs}`, {
      timeoutMs: (timeout + 15) * 1000,
      signal,
    });
  }

  // ---- Agent 接口 ----

  listAgents() {
    return this.get("/api/v1/agents");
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

  // ---- Task 接口 ----

  listTasks(params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    }
    const q = qs.toString();
    return this.get(`/api/v1/tasks${q ? `?${q}` : ""}`);
  }

  getTask(taskId) {
    return this.get(`/api/v1/tasks/${encodeURIComponent(taskId)}`);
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

  heartbeat(taskId, { progress = {}, leaseSec, claimToken, claim_token, ackSteerIds, ack_steer_ids } = {}) {
    const acks = Array.isArray(ackSteerIds) ? ackSteerIds : Array.isArray(ack_steer_ids) ? ack_steer_ids : [];
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/heartbeat`, withClaimToken({
      progress,
      ...(leaseSec !== undefined && leaseSec !== null && leaseSec !== "" ? { lease_sec: leaseSec } : {}),
      ...(acks.length ? { ack_steer_ids: acks } : {}),
    }, claimToken, claim_token));
  }

  complete(taskId, payload = {}) {
    const { claimToken, claim_token, ...rest } = payload || {};
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/complete`, withClaimToken(rest, claimToken, claim_token));
  }

  fail(taskId, { error = "execution_failed", retryable = false, data = {}, claimToken, claim_token } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/fail`, withClaimToken({
      error,
      retryable,
      data,
    }, claimToken, claim_token));
  }

  ask(taskId, { prompt, choices = [], data = {}, claimToken, claim_token } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/ask`, withClaimToken({
      prompt,
      choices,
      data,
    }, claimToken, claim_token));
  }

  requestAuth(taskId, { reason, commandPreview = "", riskLevel = "high", data = {}, claimToken, claim_token } = {}) {
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/auth`, withClaimToken({
      reason,
      command_preview: commandPreview,
      risk_level: riskLevel,
      data,
    }, claimToken, claim_token));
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
    return this.post(`/api/v1/tasks/${encodeURIComponent(taskId)}/retry`, payload);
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

  // ---- Playbooks & Workflows ----

  listPlaybooks() {
    return this.get("/api/v1/playbooks");
  }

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

  confirmWorkflow(runId, noteOrOpts = "") {
    const note =
      typeof noteOrOpts === "object" && noteOrOpts !== null
        ? String(noteOrOpts.note ?? "")
        : String(noteOrOpts ?? "");
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/confirm`, { note });
  }

  sendBackWorkflow(runId, payload = {}) {
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/send-back`, payload);
  }

  retryWorkflow(runId) {
    return this.post(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/retry`, {});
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
