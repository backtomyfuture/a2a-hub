// Agent 实证能力遥测（CapabilityTelemetry）：基于最近 50 条终态任务的滑动窗口统计
// 实时计算接单延迟 (pickup p50)、执行耗时 (exec p50/p95)、成功率、有效回执率与连续失败退化状态，
// 供 Playbook 推荐、Coordinator 路由与 MCP/Web 控制台展示使用。

const DEFAULT_WINDOW_SIZE = 50;
const DEGRADED_FAILURE_STREAK = 3;
const MAX_TELEMETRY_KEYS = 2048;
// 仅统计真实执行终态（completed/failed）；机主审批拒绝/超时的 rejected 并非执行节点故障，不计入连败退化。
const TERMINAL_OUTCOME_STATES = new Set(["completed", "failed"]);
const FAILURE_OUTCOME_STATES = new Set(["failed"]);
const MAX_SEEN_TASK_IDS = 2000;

function hasNonEmptyReceipt(taskOrRow) {
  if (!taskOrRow || taskOrRow.state !== "completed") return false;
  let receipt = taskOrRow.receipt;
  if (!receipt && typeof taskOrRow.receipt_json === "string" && taskOrRow.receipt_json.trim()) {
    try {
      receipt = JSON.parse(taskOrRow.receipt_json);
    } catch {
      receipt = null;
    }
  }
  if (!receipt || typeof receipt !== "object") return false;
  if (typeof receipt.text === "string" && receipt.text.trim()) return true;
  if (typeof receipt.summary === "string" && receipt.summary.trim()) return true;
  if (Array.isArray(receipt.artifacts) && receipt.artifacts.length > 0) return true;
  if (Array.isArray(receipt.deliverables) && receipt.deliverables.length > 0) return true;
  if (Array.isArray(receipt.attachments) && receipt.attachments.length > 0) return true;
  return false;
}

function toSample(taskOrRow) {
  const createdAt = Number(taskOrRow.created_at);
  const claimedAt = Number(taskOrRow.claimed_at);
  const completedAt = Number(taskOrRow.completed_at);

  const pickupMs =
    Number.isFinite(createdAt) &&
    Number.isFinite(claimedAt) &&
    createdAt > 0 &&
    claimedAt >= createdAt
      ? Math.round(claimedAt - createdAt)
      : null;

  const execMs =
    Number.isFinite(claimedAt) &&
    Number.isFinite(completedAt) &&
    claimedAt > 0 &&
    completedAt >= claimedAt
      ? Math.round(completedAt - claimedAt)
      : null;

  return {
    state: String(taskOrRow.state || ""),
    pickupMs,
    execMs,
    verified: hasNonEmptyReceipt(taskOrRow),
  };
}

function percentileNearestRank(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx =
    q <= 0.5
      ? Math.floor((sorted.length - 1) * q)
      : Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

function summarizeSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      sample_count: 0,
      pickup_p50_ms: null,
      exec_p50_ms: null,
      exec_p95_ms: null,
      success_rate: null,
      verified_rate: null,
      consecutive_failures: 0,
      health_status: "unknown",
    };
  }

  const sampleCount = samples.length;
  const pickupVals = [];
  const execVals = [];
  let successCount = 0;
  let verifiedCount = 0;

  for (const s of samples) {
    if (s.pickupMs !== null) pickupVals.push(s.pickupMs);
    if (s.execMs !== null) execVals.push(s.execMs);
    if (s.state === "completed") successCount += 1;
    if (s.verified) verifiedCount += 1;
  }

  pickupVals.sort((a, b) => a - b);
  execVals.sort((a, b) => a - b);

  let consecutiveFailures = 0;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (FAILURE_OUTCOME_STATES.has(samples[i].state)) {
      consecutiveFailures += 1;
    } else {
      break;
    }
  }

  return {
    sample_count: sampleCount,
    pickup_p50_ms: percentileNearestRank(pickupVals, 0.5),
    exec_p50_ms: percentileNearestRank(execVals, 0.5),
    exec_p95_ms: percentileNearestRank(execVals, 0.95),
    success_rate: Math.round((successCount / sampleCount) * 100) / 100,
    verified_rate: Math.round((verifiedCount / sampleCount) * 100) / 100,
    consecutive_failures: consecutiveFailures,
    health_status: consecutiveFailures >= DEGRADED_FAILURE_STREAK ? "degraded" : "healthy",
  };
}

export class CapabilityTelemetry {
  constructor({ windowSize = DEFAULT_WINDOW_SIZE } = {}) {
    this.windowSize = Math.max(5, Math.trunc(Number(windowSize) || DEFAULT_WINDOW_SIZE));
    this._agentWindows = new Map(); // agent_id -> Sample[]（按时间从旧到新）
    this._modelWindows = new Map(); // `${agent_id}::${model}` -> Sample[]
    this._agentCache = new Map(); // agent_id -> summary
    this._modelCache = new Map(); // `${agent_id}::${model}` -> summary
    this._seenTaskIds = new Set();
  }

  _pushToWindow(map, cache, key, sample) {
    let win = map.get(key);
    if (!win) {
      if (map.size >= MAX_TELEMETRY_KEYS) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) {
          map.delete(oldest);
          cache.delete(oldest);
        }
      }
      win = [];
      map.set(key, win);
    }
    win.push(sample);
    if (win.length > this.windowSize) {
      win.shift();
    }
    cache.delete(key);
  }

  // 启动期单次查询近 1000 条终态任务预热滑动窗口（按时间正序回放，确保连续失败计数精确反映最新连败）。
  warmup(store) {
    this._agentWindows.clear();
    this._modelWindows.clear();
    this._agentCache.clear();
    this._modelCache.clear();
    this._seenTaskIds.clear();

    if (!store?.db) return 0;
    const rows = store.db
      .prepare(
        "SELECT id, to_agent_id, model, state, created_at, claimed_at, completed_at, receipt_json FROM tasks WHERE state IN ('completed', 'failed') ORDER BY updated_at DESC LIMIT 1000"
      )
      .all();

    // 查询按 updated_at DESC 返回（最新在前），倒序回放保证各窗口末尾为最新记录并填充去重集。
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row?.to_agent_id || !TERMINAL_OUTCOME_STATES.has(row.state)) continue;
      if (row.id) this._seenTaskIds.add(String(row.id));
      const sample = toSample(row);
      const agentId = String(row.to_agent_id);
      this._pushToWindow(this._agentWindows, this._agentCache, agentId, sample);
      const model = String(row.model || "").trim();
      if (model) {
        this._pushToWindow(this._modelWindows, this._modelCache, `${agentId}::${model}`, sample);
      }
    }
    return rows.length;
  }

  recordTaskOutcome(task) {
    if (!task || !task.to_agent_id || !TERMINAL_OUTCOME_STATES.has(task.state)) return false;
    if (task.id) {
      const tid = String(task.id);
      if (this._seenTaskIds.has(tid)) return false;
      this._seenTaskIds.add(tid);
      if (this._seenTaskIds.size > MAX_SEEN_TASK_IDS) {
        const first = this._seenTaskIds.values().next().value;
        if (first !== undefined) this._seenTaskIds.delete(first);
      }
    }

    const sample = toSample(task);
    const agentId = String(task.to_agent_id);
    this._pushToWindow(this._agentWindows, this._agentCache, agentId, sample);
    const model = String(task.model || "").trim();
    if (model) {
      this._pushToWindow(this._modelWindows, this._modelCache, `${agentId}::${model}`, sample);
    }
    return true;
  }

  getAgentTelemetry(agentId) {
    const aid = String(agentId || "").trim();
    if (!aid) return summarizeSamples(null);
    let cached = this._agentCache.get(aid);
    if (!cached) {
      cached = summarizeSamples(this._agentWindows.get(aid) || []);
      this._agentCache.set(aid, cached);
    }
    return { ...cached };
  }

  getModelTelemetry(agentId, model) {
    const aid = String(agentId || "").trim();
    const m = String(model || "").trim();
    if (!aid || !m) return summarizeSamples(null);
    const key = `${aid}::${m}`;
    let cached = this._modelCache.get(key);
    if (!cached) {
      cached = summarizeSamples(this._modelWindows.get(key) || []);
      this._modelCache.set(key, cached);
    }
    return { ...cached };
  }
}
