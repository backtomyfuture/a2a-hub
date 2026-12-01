// 控制端在场登记：按 MCP 会话，不写入 agents.last_seen_at。
// HTTP（无下行 SSE）使用 3 分钟活动租约；stdio 等持有会话直到 DELETE / 进程退出，
// 另设 15 分钟无活动安全过期，避免桥接进程崩溃后一直挂在「当前控制端」。

export const HTTP_CONTROLLER_LEASE_MS = 3 * 60_000;
export const STDIO_CONTROLLER_STALE_MS = 15 * 60_000;
export const MAX_CONTROLLER_SESSIONS = 256;
export const MAX_SESSIONS_PER_CONTROLLER = 16;

function defaultNow() {
  return Date.now();
}

export class ControllerPresence {
  constructor({ now = defaultNow } = {}) {
    this._now = typeof now === "function" ? now : defaultNow;
    this._sessions = new Map();
  }

  setNow(nowFn) {
    this._now = typeof nowFn === "function" ? nowFn : defaultNow;
  }

  now() {
    return Number(this._now()) || Date.now();
  }

  _sessionKey(controllerId, sessionId, transport) {
    const id = String(controllerId || "").trim();
    const sid = String(sessionId || "").trim();
    if (sid) return `${id}::${sid}`;
    if (transport === "stdio") return `${id}::stdio`;
    return `${id}::http`;
  }

  touch({
    controllerId,
    name = "",
    transport = "http",
    sessionId = "",
    clientLabel = "",
  } = {}) {
    const id = String(controllerId || "").trim();
    if (!id) return null;
    const kind = String(transport || "http").trim().toLowerCase() === "stdio" ? "stdio" : "http";
    const key = this._sessionKey(id, sessionId, kind);
    const ts = this.now();
    this.prune(ts);
    const prev = this._sessions.get(key);
    const record = {
      key,
      controller_id: id,
      name: String(name || prev?.name || ""),
      transport: kind,
      session_id: String(sessionId || prev?.session_id || ""),
      client_label: String(clientLabel || prev?.client_label || ""),
      started_at: prev?.started_at || ts,
      last_active_at: ts,
    };
    if (!prev) {
      const mine = [...this._sessions.values()]
        .filter((row) => row.controller_id === id)
        .sort((a, b) => Number(a.last_active_at || 0) - Number(b.last_active_at || 0));
      if (mine.length >= MAX_SESSIONS_PER_CONTROLLER) {
        this._sessions.delete(mine[0].key);
      }
      if (this._sessions.size >= MAX_CONTROLLER_SESSIONS) {
        const oldest = [...this._sessions.values()]
          .sort((a, b) => Number(a.last_active_at || 0) - Number(b.last_active_at || 0))[0];
        if (oldest) this._sessions.delete(oldest.key);
      }
    }
    this._sessions.set(key, record);
    return record;
  }

  end({ controllerId, sessionId = "", transport = "" } = {}) {
    const id = String(controllerId || "").trim();
    if (!id) return 0;
    const sid = String(sessionId || "").trim();
    if (sid) {
      const kind = String(transport || "").trim().toLowerCase() === "stdio" ? "stdio" : "http";
      return this._sessions.delete(this._sessionKey(id, sid, kind)) ? 1 : 0;
    }
    let removed = 0;
    for (const key of [...this._sessions.keys()]) {
      if (key.startsWith(`${id}::`)) {
        this._sessions.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  endAll(controllerId) {
    return this.end({ controllerId });
  }

  _isExpired(record, now) {
    const last = Number(record.last_active_at || 0);
    if (!last) return true;
    const ttl = record.transport === "stdio" ? STDIO_CONTROLLER_STALE_MS : HTTP_CONTROLLER_LEASE_MS;
    return now - last > ttl;
  }

  prune(now = this.now()) {
    for (const [key, record] of this._sessions) {
      if (this._isExpired(record, now)) this._sessions.delete(key);
    }
  }

  list({ now = this.now(), includeExpired = false } = {}) {
    if (!includeExpired) this.prune(now);
    const rows = [...this._sessions.values()]
      .filter((record) => includeExpired || !this._isExpired(record, now))
      .sort((a, b) => Number(b.last_active_at || 0) - Number(a.last_active_at || 0));
    return rows.map((record) => ({
      ...record,
      status: record.transport === "stdio" ? "正在使用" : "刚刚在用",
    }));
  }
}

export function readMcpTransportHint(req) {
  const raw = String(req?.headers?.["x-a2a-mcp-transport"] || "").trim().toLowerCase();
  return raw === "stdio" ? "stdio" : "http";
}

export function readMcpSessionId(req) {
  const headers = req?.headers || {};
  return String(
    headers["x-a2a-mcp-session"] ||
    headers["mcp-session-id"] ||
    ""
  ).trim();
}
