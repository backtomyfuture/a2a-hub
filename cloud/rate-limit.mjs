// 云端多租户限频、预算控制与租户级有界状态（零外部依赖）。
// 职责：
// 1) 在打开租户 SQLite 前执行按 IP、按户、全站限频（返回 429 + Retry-After）；
// 2) 对内部定时分派、并行扇出、事件投递、FTS、下载与导出执行有界预算；
// 3) 维护租户作用域的有界防重放与限频状态，跨越单户卸载仍保留，单户撤权或冻结仅清理该户，严禁跨户串扰。

function makeRateLimitError(message, { status = 429, code = "rate_limited", retryAfterSec = 1 } = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  err.retryAfterSec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  return err;
}

// 有界 LRU 令牌桶表：避免恶意随机 IP 或租户探测撑爆内存。
export class BoundedTokenBucket {
  constructor({ capacity = 60, refillPerSec = 1, maxBuckets = 2048 } = {}) {
    this.capacity = Math.max(1, Number(capacity) || 60);
    this.refillPerSec = Math.max(0.001, Number(refillPerSec) || 1);
    this.maxBuckets = Math.max(8, Math.trunc(Number(maxBuckets) || 2048));
    this._buckets = new Map();
  }

  consume(key, { cost = 1, now = Date.now() } = {}) {
    const k = String(key ?? "default");
    const need = Math.max(0, Number(cost) || 0);
    const ts = Number(now);
    let entry = this._buckets.get(k);
    if (!entry) {
      if (this._buckets.size >= this.maxBuckets) {
        const oldest = this._buckets.keys().next().value;
        if (oldest !== undefined) this._buckets.delete(oldest);
      }
      entry = { tokens: this.capacity, lastAt: ts };
    } else {
      this._buckets.delete(k);
      const elapsedSec = Math.max(0, (ts - entry.lastAt) / 1000);
      entry.tokens = Math.min(this.capacity, entry.tokens + elapsedSec * this.refillPerSec);
      entry.lastAt = ts;
    }

    if (need === 0) {
      this._buckets.set(k, entry);
      return { allowed: true, remaining: Math.floor(entry.tokens), retryAfterSec: 0 };
    }

    if (entry.tokens >= need) {
      entry.tokens -= need;
      this._buckets.set(k, entry);
      return { allowed: true, remaining: Math.floor(entry.tokens), retryAfterSec: 0 };
    }

    this._buckets.set(k, entry);
    const retryAfterSec = Math.max(1, Math.ceil((need - entry.tokens) / this.refillPerSec));
    return { allowed: false, remaining: Math.floor(entry.tokens), retryAfterSec };
  }

  delete(key) {
    return this._buckets.delete(String(key ?? ""));
  }

  deleteByPrefix(prefix) {
    const p = String(prefix ?? "");
    let removed = 0;
    for (const k of [...this._buckets.keys()]) {
      if (k.startsWith(p)) {
        this._buckets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this._buckets.clear();
  }

  get size() {
    return this._buckets.size;
  }
}

// 租户作用域有界防重放存储：跨单户卸载仍保留未过期记录；按 tenantId 严格隔离，撤销/冻结可独立失效。
export class TenantReplayStore {
  constructor({ maxTenants = 1024, maxEntriesPerTenant = 512 } = {}) {
    this.maxTenants = Math.max(16, Math.trunc(Number(maxTenants) || 1024));
    this.maxEntriesPerTenant = Math.max(16, Math.trunc(Number(maxEntriesPerTenant) || 512));
    this._byTenant = new Map(); // tenantId -> { epoch, entries: Map<scopeKey, expiresAt> }
  }

  _getOrCreateTenant(tenantId) {
    const tid = String(tenantId || "").trim();
    if (!tid) throw new Error("tenantId 不能为空");
    let rec = this._byTenant.get(tid);
    if (rec) {
      this._byTenant.delete(tid);
      this._byTenant.set(tid, rec);
      return rec;
    }
    if (this._byTenant.size >= this.maxTenants) {
      const oldest = this._byTenant.keys().next().value;
      if (oldest !== undefined) this._byTenant.delete(oldest);
    }
    rec = { epoch: 1, entries: new Map() };
    this._byTenant.set(tid, rec);
    return rec;
  }

  _pruneTenant(rec, now) {
    for (const [k, exp] of rec.entries.entries()) {
      if (exp <= now) rec.entries.delete(k);
    }
  }

  // 原子消费一次性防重放键：首次返回 true，过期前重复返回 false。
  consumeOnce(tenantId, scope, key, { ttlMs = 10 * 60_000, now = Date.now() } = {}) {
    const rec = this._getOrCreateTenant(tenantId);
    const ts = Number(now);
    this._pruneTenant(rec, ts);
    const fullKey = `${String(scope || "default")}:${String(key || "")}`;
    const existing = rec.entries.get(fullKey);
    if (existing !== undefined && existing > ts) {
      return false;
    }
    if (rec.entries.size >= this.maxEntriesPerTenant) {
      // 满载时仅驱逐最早过期项；若全部仍未过期，宁可按安全默认拒绝而不让未过期记录被挤掉导致重放。
      let earliestKey = null;
      let earliestExp = Infinity;
      for (const [k, exp] of rec.entries.entries()) {
        if (exp < earliestExp) {
          earliestExp = exp;
          earliestKey = k;
        }
      }
      if (earliestKey !== null && earliestExp <= ts) {
        rec.entries.delete(earliestKey);
      } else {
        throw makeRateLimitError("租户防重放状态已满，请稍后重试", {
          status: 503,
          code: "replay_guard_full",
          retryAfterSec: 5,
        });
      }
    }
    const effectiveTtl = Math.max(1000, Number(ttlMs) || 60_000);
    rec.entries.set(fullKey, ts + effectiveTtl);
    return true;
  }

  has(tenantId, scope, key, now = Date.now()) {
    const rec = this._byTenant.get(String(tenantId || "").trim());
    if (!rec) return false;
    const fullKey = `${String(scope || "default")}:${String(key || "")}`;
    const exp = rec.entries.get(fullKey);
    if (exp === undefined) return false;
    if (exp <= Number(now)) {
      rec.entries.delete(fullKey);
      return false;
    }
    return true;
  }

  getEpoch(tenantId) {
    return this._byTenant.get(String(tenantId || "").trim())?.epoch || 0;
  }

  // 单户撤权/冻结时仅推进该户代次并清空旧代次临时状态，绝不影响其他租户。
  invalidateTenant(tenantId) {
    const tid = String(tenantId || "").trim();
    if (!tid) return 0;
    const rec = this._byTenant.get(tid);
    if (!rec) {
      const created = this._getOrCreateTenant(tid);
      created.epoch += 1;
      return created.epoch;
    }
    rec.epoch += 1;
    rec.entries.clear();
    return rec.epoch;
  }

  clear() {
    this._byTenant.clear();
  }
}

export const DEFAULT_BUDGET_LIMITS = Object.freeze({
  dispatch: { capacity: 30, refillPerSec: 1 },
  fanout: { capacity: 15, refillPerSec: 0.5 },
  event_delivery: { capacity: 40, refillPerSec: 2 },
  fts: { capacity: 12, refillPerSec: 0.5 },
  download: { capacity: 20, refillPerSec: 1 },
  export: { capacity: 2, refillPerSec: 0.05 },
  signup: { capacity: 10, refillPerSec: 0.1 },
});

// 统一流量保护器：在开库前按 IP / 租户 / 全站限频，并对内部高成本动作执行预算。
export class PoolRateLimiter {
  constructor({
    perIp = { capacity: 120, refillPerSec: 10, maxBuckets: 4096 },
    perTenant = { capacity: 180, refillPerSec: 15, maxBuckets: 2048 },
    global = { capacity: 600, refillPerSec: 60, maxBuckets: 16 },
    budgets = DEFAULT_BUDGET_LIMITS,
    enabled = true,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.ipBucket = perIp ? new BoundedTokenBucket(perIp) : null;
    this.tenantBucket = perTenant ? new BoundedTokenBucket(perTenant) : null;
    this.globalBucket = global ? new BoundedTokenBucket(global) : null;
    this.budgetBuckets = new Map();
    for (const [kind, cfg] of Object.entries(budgets || {})) {
      if (cfg && typeof cfg === "object") {
        this.budgetBuckets.set(kind, new BoundedTokenBucket(cfg));
      }
    }
  }

  checkPreOpen({ ip = null, tenantId = null, cost = "normal", now = Date.now() } = {}) {
    if (!this.enabled) return { allowed: true, retryAfterSec: 0 };
    // 关键控制动作（心跳、审批、回执、取消）在正常限频内豁免普通突发扣减，仅在显式全局过载保护时兜底。
    const weight = cost === "critical" ? 0 : cost === "heavy" ? 3 : 1;

    if (this.globalBucket) {
      const res = this.globalBucket.consume("global", { cost: weight, now });
      if (!res.allowed) {
        return {
          allowed: false,
          scope: "global",
          code: "rate_limited_global",
          retryAfterSec: res.retryAfterSec,
        };
      }
    }
    if (ip && this.ipBucket) {
      const res = this.ipBucket.consume(`ip:${String(ip)}`, { cost: weight, now });
      if (!res.allowed) {
        return {
          allowed: false,
          scope: "ip",
          code: "rate_limited_ip",
          retryAfterSec: res.retryAfterSec,
        };
      }
    }
    if (tenantId && this.tenantBucket) {
      const res = this.tenantBucket.consume(`tenant:${String(tenantId)}`, { cost: weight, now });
      if (!res.allowed) {
        return {
          allowed: false,
          scope: "tenant",
          code: "rate_limited_tenant",
          retryAfterSec: res.retryAfterSec,
        };
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  assertPreOpen(opts = {}) {
    const res = this.checkPreOpen(opts);
    if (!res.allowed) {
      throw makeRateLimitError("请求过于频繁，请稍后重试", {
        status: 429,
        code: res.code || "rate_limited",
        retryAfterSec: res.retryAfterSec,
      });
    }
    return res;
  }

  consumeBudget(kind, { tenantId = "global", cost = 1, now = Date.now() } = {}) {
    if (!this.enabled) return { allowed: true, remaining: Infinity, retryAfterSec: 0 };
    const bucket = this.budgetBuckets.get(String(kind || ""));
    if (!bucket) return { allowed: true, remaining: Infinity, retryAfterSec: 0 };
    const key = `${String(tenantId || "global")}`;
    const res = bucket.consume(key, { cost, now });
    if (!res.allowed) {
      return {
        allowed: false,
        kind: String(kind),
        code: `budget_exceeded_${String(kind)}`,
        remaining: res.remaining,
        retryAfterSec: res.retryAfterSec,
      };
    }
    return { allowed: true, kind: String(kind), remaining: res.remaining, retryAfterSec: 0 };
  }

  assertBudget(kind, opts = {}) {
    const res = this.consumeBudget(kind, opts);
    if (!res.allowed) {
      throw makeRateLimitError(`操作 ${kind} 超出当前速率预算，请稍后重试`, {
        status: 429,
        code: res.code || "budget_exceeded",
        retryAfterSec: res.retryAfterSec,
      });
    }
    return res;
  }

  clearTenant(tenantId) {
    const tid = String(tenantId || "");
    if (!tid) return;
    this.tenantBucket?.delete(`tenant:${tid}`);
    for (const bucket of this.budgetBuckets.values()) {
      bucket.delete(tid);
    }
  }

  clear() {
    this.ipBucket?.clear();
    this.tenantBucket?.clear();
    this.globalBucket?.clear();
    for (const bucket of this.budgetBuckets.values()) {
      bucket.clear();
    }
  }
}

export { makeRateLimitError };
