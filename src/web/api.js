import { getLocale, translateErrorMessage } from "./i18n.js";

async function apiFetch(path, { method = "GET", body = null } = {}) {
  const opts = {
    method,
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "X-AH-Locale": getLocale(),
    },
  };
  if (body !== null && body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(path, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data?.ok === false) {
    const rawMsg = data?.message || `HTTP ${resp.status}`;
    const code = data?.error || "";
    const err = new Error(translateErrorMessage(rawMsg, code));
    err.rawMessage = rawMsg;
    err.status = resp.status;
    err.code = code;
    throw err;
  }
  return data;
}

function withScheduleAgent(payload = {}, agentId = null) {
  const id = agentId ? String(agentId).trim() : "";
  if (!id || id === "__hub__" || payload?.agent_id !== undefined) return payload || {};
  return { ...(payload || {}), agent_id: id };
}

export const api = {
  session: () => apiFetch("/api/v1/auth/session"),
  login: (token) => apiFetch("/api/v1/auth/login", { method: "POST", body: { token } }),
  logout: () => apiFetch("/api/v1/auth/logout", { method: "POST", body: {} }),
  state: () => apiFetch("/api/v1/state"),
  statePending: ({ kind, state = "", limit = 50, cursor = "" } = {}) => {
    const qs = new URLSearchParams({ kind: String(kind || ""), limit: String(limit) });
    if (state) qs.set("state", String(state));
    if (cursor) qs.set("cursor", String(cursor));
    return apiFetch(`/api/v1/state/pending?${qs.toString()}`);
  },
  poll: (since, timeout = 30) => apiFetch(`/api/v1/poll?since=${since}&timeout=${timeout}`),
  connectEvents: ({ onReady, onDelta, onError } = {}) => {
    if (typeof EventSource !== "function") return null;
    const es = new EventSource("/api/v1/events", { withCredentials: true });
    es.addEventListener("ready", (ev) => {
      try {
        onReady?.(JSON.parse(ev.data || "{}"));
      } catch {}
    });
    es.addEventListener("delta", (ev) => {
      try {
        onDelta?.(JSON.parse(ev.data || "{}"));
      } catch {}
    });
    es.onerror = (err) => {
      onError?.(err, es);
    };
    return {
      close: () => {
        try { es.close(); } catch {}
      },
    };
  },
  templates: () => apiFetch("/api/v1/templates"),

  createJoinCode: (payload = {}) => apiFetch("/api/v1/devices/join-codes", { method: "POST", body: payload }),
  getJoinCodeStatus: (codeId) =>
    apiFetch(`/api/v1/devices/join-codes/${encodeURIComponent(String(codeId || "").trim())}`),
  updateDevice: (id, patch) => apiFetch(`/api/v1/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteDevice: (id) => apiFetch(`/api/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  workerPresets: () => apiFetch("/api/v1/worker-presets"),
  addDeviceWorker: (deviceId, payload) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/workers`, { method: "POST", body: payload }),
  scanDeviceWorkers: (deviceId, payload = {}) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/workers/scan`, { method: "POST", body: payload }),
  refreshDeviceCapabilities: (deviceId, { workerKey = "" } = {}) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/refresh-capabilities`, {
      method: "POST",
      body: workerKey ? { worker_key: workerKey } : {},
    }),
  enableAllDeviceWorkers: (deviceId) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/workers/enable-all`, {
      method: "POST",
      body: {},
    }),
  probeWorkerModels: (deviceId, workerKey) =>
    apiFetch(
      `/api/v1/devices/${encodeURIComponent(deviceId)}/workers/${encodeURIComponent(workerKey)}/probe-models`,
      { method: "POST", body: {} }
    ),
  updateDeviceSettings: (deviceId, patch) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/settings`, { method: "POST", body: patch }),
  testDeviceImessage: (deviceId, target = "") =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/imessage-test`, {
      method: "POST",
      body: target ? { target } : {},
    }),
  getDeviceDoctor: (deviceId) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/doctor`),
  refreshDeviceDoctor: (deviceId) =>
    apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/doctor`, { method: "POST", body: {} }),

  createAgent: (payload) => apiFetch("/api/v1/agents", { method: "POST", body: payload }),
  updateAgent: (id, patch) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteAgent: (id) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),
  rotateAgentToken: (id) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}/rotate-token`, { method: "POST", body: {} }),
  revokeAgentOAuthGrant: (agentId, grantId) =>
    apiFetch(`/api/v1/agents/${encodeURIComponent(agentId)}/oauth-grants/${encodeURIComponent(grantId)}/revoke`, {
      method: "POST",
      body: {},
    }),
  agentOnboarding: (id) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}/onboarding`),
  testWebhook: (id) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}/webhook-test`, { method: "POST", body: {} }),
  testWake: (id) => apiFetch(`/api/v1/agents/${encodeURIComponent(id)}/wake-test`, { method: "POST", body: {} }),

  dispatchTask: (payload) => apiFetch("/api/v1/tasks", { method: "POST", body: payload }),
  getTask: (id) => apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}`),
  replyTask: (id, bodyText, attachments = [], requestId = "") =>
    apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}/reply`, {
      method: "POST",
      body: {
        body: bodyText,
        ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
        ...(requestId ? { request_id: String(requestId) } : {}),
      },
    }),
  cancelTask: (id, reason = "") => apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST", body: { reason } }),
  resolveTask: (id) => apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}/resolve`, { method: "POST", body: {} }),
  resolveAllFailed: (opts = {}) => {
    const body = {};
    if (typeof opts === "string") {
      if (opts) body.context_id = opts;
    } else if (opts && typeof opts === "object") {
      if (opts.contextId || opts.context_id) body.context_id = opts.contextId || opts.context_id;
      if (opts.sinceMs || opts.since_ms) body.since_ms = opts.sinceMs || opts.since_ms;
    }
    return apiFetch("/api/v1/tasks/resolve-all", { method: "POST", body });
  },
  retryTask: (id, payload = {}) => apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}/retry`, { method: "POST", body: payload }),
  deleteTask: (id) => apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getTaskActivities: (id, { scope = "chain", afterId = 0, limit = 100 } = {}) => {
    const qs = new URLSearchParams();
    if (scope) qs.set("scope", String(scope));
    if (Number(afterId) > 0) qs.set("after_id", String(Number(afterId)));
    if (Number(limit) > 0) qs.set("limit", String(Number(limit)));
    return apiFetch(`/api/v1/tasks/${encodeURIComponent(id)}/activities?${qs.toString()}`);
  },
  decideApproval: (id, decision, note = "", requestId = "") =>
    apiFetch(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      body: { decision, note, ...(requestId ? { request_id: String(requestId) } : {}) },
    }),

  uploadFile: async (file, { taskId = null } = {}) => {
    const headers = {
      Accept: "application/json",
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name || "file.bin"),
      "X-File-Mime": file.type || "application/octet-stream",
    };
    if (taskId) headers["X-Task-Id"] = String(taskId);
    const resp = await fetch("/api/v1/files", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: file,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      const err = new Error(data?.message || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.code = data?.error || "";
      throw err;
    }
    return data;
  },
  fetchFileText: async (fileId) => {
    const resp = await fetch(`/api/v1/files/${encodeURIComponent(fileId)}?inline=1`, {
      method: "GET",
      credentials: "same-origin",
    });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const j = await resp.json();
        if (j?.message) msg = j.message;
      } catch {}
      throw new Error(msg);
    }
    return await resp.text();
  },

  listThreads: ({ summary = false, view = "", limit = 30, cursor = "", agent = "", titleContains = "" } = {}) => {
    const qs = new URLSearchParams();
    if (summary) qs.set("summary", "1");
    if (view) qs.set("view", String(view));
    if (limit !== undefined && limit !== null && limit !== "") qs.set("limit", String(limit));
    if (cursor) qs.set("cursor", String(cursor));
    if (agent) qs.set("agent", String(agent));
    if (titleContains) qs.set("title_contains", String(titleContains));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch(`/api/v1/threads${suffix}`);
  },
  getThread: (contextId, opts = {}) => {
    const qs = new URLSearchParams();
    if (opts?.limit !== undefined && opts.limit !== null && opts.limit !== "") {
      qs.set("limit", String(opts.limit));
    }
    const beforeCreated = opts?.before_created_at ?? opts?.beforeCreatedAt;
    if (beforeCreated !== undefined && beforeCreated !== null && beforeCreated !== "") {
      qs.set("before_created_at", String(beforeCreated));
    }
    const beforeRowid = opts?.before_rowid ?? opts?.beforeRowid;
    if (beforeRowid !== undefined && beforeRowid !== null && beforeRowid !== "") {
      qs.set("before_rowid", String(beforeRowid));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}${suffix}`);
  },
  searchThreads: (q, opts = {}) => {
    const qs = new URLSearchParams({ q: String(q || "") });
    if (opts.scope) qs.set("scope", String(opts.scope));
    if (opts.limit) qs.set("limit", String(opts.limit));
    return apiFetch(`/api/v1/threads/search?${qs.toString()}`);
  },
  deleteThread: (contextId) => apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}`, { method: "DELETE" }),
  cancelThread: (contextId, reason = "") =>
    apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}/cancel`, { method: "POST", body: { reason } }),
  stopCoordinator: (contextId, payload = {}) =>
    apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}/coordinator/stop`, { method: "POST", body: payload }),
  steerCoordinator: (contextId, payload = {}) =>
    apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}/coordinator/steer`, { method: "POST", body: payload }),
  continueCoordinator: (contextId, payload = {}) =>
    apiFetch(`/api/v1/threads/${encodeURIComponent(contextId)}/coordinator/continue`, { method: "POST", body: payload }),

  getWorkflow: (runId) => apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}`),
  startWorkflow: (payload) => apiFetch("/api/v1/workflows/runs", { method: "POST", body: payload }),
  confirmWorkflow: (runId, payload) => {
    const isObj = payload && typeof payload === "object" && !Array.isArray(payload);
    const stepIndex = isObj ? payload.step_index : undefined;
    const reviewRef = isObj ? String(payload.review_ref || "").trim() : "";
    if (!Number.isInteger(stepIndex) || stepIndex < 0 || !reviewRef) {
      const err = new Error(
        translateErrorMessage(
          "缺少当前交付的版本标识，请先刷新页面或升级 Hub",
          "missing_review_ref"
        )
      );
      err.code = "missing_review_ref";
      return Promise.reject(err);
    }
    const note = isObj && payload.note !== undefined && payload.note !== null ? String(payload.note) : "";
    return apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/confirm`, {
      method: "POST",
      body: { step_index: stepIndex, review_ref: reviewRef, note },
    });
  },
  reviseWorkflow: (runId, payload) => {
    const isObj = payload && typeof payload === "object" && !Array.isArray(payload);
    const stepIndex = isObj ? payload.step_index : undefined;
    const reviewRef = isObj ? String(payload.review_ref || "").trim() : "";
    if (!Number.isInteger(stepIndex) || stepIndex < 0 || !reviewRef) {
      const err = new Error(
        translateErrorMessage(
          "缺少当前交付的版本标识，请先刷新页面或升级 Hub",
          "missing_review_ref"
        )
      );
      err.code = "missing_review_ref";
      return Promise.reject(err);
    }
    const feedback = isObj ? String(payload.feedback ?? "").trim() : "";
    if (!feedback) {
      const err = new Error(
        translateErrorMessage("请先填写需要修改的具体意见", "missing_feedback")
      );
      err.code = "missing_feedback";
      return Promise.reject(err);
    }
    return apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/revise`, {
      method: "POST",
      body: { step_index: stepIndex, review_ref: reviewRef, feedback },
    });
  },
  retryWorkflow: (runId, payload = {}) =>
    apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/retry`, {
      method: "POST",
      body: payload && typeof payload === "object" ? payload : {},
    }),
  skipWorkflow: (runId, noteOrOpts = "") => {
    const isObj = typeof noteOrOpts === "object" && noteOrOpts !== null;
    const note = isObj ? String(noteOrOpts.note ?? "") : String(noteOrOpts ?? "");
    const force = isObj ? Boolean(noteOrOpts.force) : false;
    return apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/skip`, {
      method: "POST",
      body: { note, ...(force ? { force: true } : {}) },
    });
  },
  cancelWorkflow: (runId, reason = "") =>
    apiFetch(`/api/v1/workflows/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", body: { reason } }),
  relayTask: (taskId, payload) =>
    apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}/relay`, { method: "POST", body: payload }),

  // 统一使用单一 /api/v1/schedules 资源族，不再暴露重复双轨封装。
  createSchedule: (payload) =>
    apiFetch("/api/v1/schedules", { method: "POST", body: payload }),
  upsertSchedule: (scheduleId, payload = {}, agentId = null) =>
    apiFetch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "PUT",
      body: withScheduleAgent(payload, agentId),
    }),
  triggerSchedule: (scheduleId, payload = {}, agentId = null) =>
    apiFetch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/trigger`, {
      method: "POST",
      body: withScheduleAgent(payload, agentId),
    }),
  ackSchedule: (scheduleId, agentId = null) =>
    apiFetch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/ack`, {
      method: "POST",
      body: withScheduleAgent({}, agentId),
    }),
  deleteSchedule: (scheduleId, agentId = null) =>
    apiFetch(
      `/api/v1/schedules/${encodeURIComponent(scheduleId)}${agentId && agentId !== "__hub__" ? `?agent_id=${encodeURIComponent(agentId)}` : ""}`,
      { method: "DELETE" }
    ),
  getScheduleHook: (scheduleId) =>
    apiFetch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/hook`),
  rotateScheduleHookToken: (scheduleId) =>
    apiFetch(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/rotate-hook-token`, {
      method: "POST",
      body: {},
    }),
  enableAllSchedules: () =>
    apiFetch("/api/v1/schedules/enable-all", {
      method: "POST",
      body: {},
    }),

  getMigrationStatus: () => apiFetch("/api/v1/migration/status"),
  exportMigration: async () => {
    const resp = await fetch("/api/v1/migration/export", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "X-AH-Locale": getLocale(),
      },
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      const rawMsg = data?.message || `HTTP ${resp.status}`;
      const code = data?.error || "";
      const err = new Error(translateErrorMessage(rawMsg, code));
      err.rawMessage = rawMsg;
      err.status = resp.status;
      err.code = code;
      throw err;
    }
    const cd = String(resp.headers?.get?.("content-disposition") || "");
    const match = /filename="?([^";\r\n]+)"?/i.exec(cd);
    const filename = match ? match[1].trim() : "a2a-hub-migration.tar.gz";
    const blob = await resp.blob();
    return { blob, filename };
  },
  importMigration: async (file) => {
    const resp = await fetch("/api/v1/migration/import", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/gzip",
        "X-AH-Locale": getLocale(),
      },
      body: file,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      const rawMsg = data?.message || `HTTP ${resp.status}`;
      const code = data?.error || "";
      const err = new Error(translateErrorMessage(rawMsg, code));
      err.rawMessage = rawMsg;
      err.status = resp.status;
      err.code = code;
      if (data?.blockers) err.blockers = data.blockers;
      throw err;
    }
    return data;
  },

  getSettings: () => apiFetch("/api/v1/admin/settings"),
  listControllers: () => apiFetch("/api/v1/admin/controllers"),
  revokeController: (id) => apiFetch(`/api/v1/admin/controllers/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {} }),
  saveSettings: (payload) => apiFetch("/api/v1/admin/settings", { method: "POST", body: payload }),
  testNotifier: (payload = {}) => apiFetch("/api/v1/admin/notifier-test", { method: "POST", body: payload || {} }),
};
