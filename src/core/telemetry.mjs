// Agent 实证能力遥测（CapabilityTelemetry）：基于「任务类别 × Worker × 模型」三维滑动窗口统计
// 实时计算接单延迟 (pickup p50)、执行耗时 (exec p50/p95)、成功率、有效回执率与连续失败退化状态，
// 供 Coordinator 路由、CLI 与 Web 控制台展示使用。

import {
  COOLDOWN_FAILURE_CLASSES,
  DEFAULT_QUOTA_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  extractErrorProvider,
  formatCooldownSummary,
  NO_DEGRADE_FAILURE_CLASSES,
  normalizeFailureClass,
  resolveModelProvider,
  TELEMETRY_EXEMPT_FAILURE_CLASSES,
} from "./failure-classify.mjs";
import { evaluateReceiptQuality } from "./task-present.mjs";

const DEFAULT_WINDOW_SIZE = 50;
const DEGRADED_FAILURE_STREAK = 3;
const MAX_TELEMETRY_KEYS = 2048;
// 仅统计真实执行终态（completed/failed）；机主审批拒绝/超时的 rejected 并非执行节点故障，不计入连败退化。
const TERMINAL_OUTCOME_STATES = new Set(["completed", "failed"]);
const FAILURE_OUTCOME_STATES = new Set(["failed"]);
const MAX_SEEN_TASK_IDS = 2000;
const COOLDOWN_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const CAPACITY_OR_AUTH_CLASSES = new Set(["quota_exhausted", "rate_limited", "auth_expired"]);
const COOLDOWN_SEVERITY = {
  rate_limited: 1,
  quota_exhausted: 2,
  auth_expired: 3,
};

export const VALID_TASK_CATEGORIES = ["coding", "research", "review", "browser", "quick", "general"];
const VALID_TASK_CATEGORY_SET = new Set(VALID_TASK_CATEGORIES);

export const STEP_KEY_CATEGORY_MAP = {
  plan: "coding",
  code: "coding",
  ui: "coding",
  verify: "review",
  review: "review",
  perspectives: "review",
  compare: "review",
  gather: "research",
  synthesize: "research",
  research: "research",
};

const UPSTREAM_SECTION_RE =
  /\n(?:###\s*(?:上游|前序|历史|汇总|背景|前情|交付物|上下文)|【(?:上游步骤|上一步|检查\s*\/\s*验收环节反馈|退回修改意见|机主修改意见|本轮待修改原稿|机主确认补充说明|已确认决策|确定性门控条件|前序|历史上下文)[^】]*】)/;
const EXPLICIT_BROWSER_ACTION_RE =
  /(?:网页自动化|网页操作|页面截图|网页截图|打开网页|填表|点击按钮|浏览器操作|爬虫|\b(?:ego-browser|tabbit|scrape|crawler|webpage)\b)/i;
const BROWSER_TOOL_RE = /(?:浏览器|\b(?:browser|playwright|puppeteer|chromium|selenium)\b)/i;
const STRONG_CODING_VERB_RE =
  /(?:修复|实现|重构|调试|编写代码|写代码|单测|单元测试|\b(?:fix|implement|refactor|debug|patch|flake|build)\b)/i;
const EXPLICIT_REVIEW_RE =
  /(?:代码审查|独立审查|独立复审|对抗审查|方案评审|多视角评审|安全审计|审查|评审|复审|验收|挑刺|审计|\b(?:code\s+review|pr\s+review|review|audit|critique|perspectives)\b)/i;
const CODING_RE =
  /(?:代码|编码|开发|实现|修复|重构|调试|单测|单元测试|编译|构建|脚本|函数|接口|\b(?:bug|fix|implement|refactor|debug|code|coding|programming|typescript|javascript|python|rust|golang|git|commit|patch|sql|api|cli|test|tests|npm|pytest)\b)/i;
const SOFT_REVIEW_RE = /(?:复核|代码检查|安全检查|\b(?:verify|verification|inspect)\b)/i;
const RESEARCH_RE =
  /(?:调研|研究|检索|搜集|资料|报告|分析|综述|总结|汇总|对比调研|文献|竞品|\b(?:research|investigate|survey|analyze|analysis|synthesize|gather|report|benchmark|literature)\b)/i;
const QUICK_RE =
  /(?:查询|查一下|检查|状态|健康|翻译|简报|通知|提醒|你好|\b(?:ping|health|status|check|translate|lookup|count|list|echo|hello|hi)\b)/i;

function parseParamsSafe(taskOrRow) {
  if (taskOrRow?.params && typeof taskOrRow.params === "object" && !Array.isArray(taskOrRow.params)) {
    return taskOrRow.params;
  }
  if (typeof taskOrRow?.params_json === "string" && taskOrRow.params_json.trim()) {
    try {
      const parsed = JSON.parse(taskOrRow.params_json);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseReceiptSafe(taskOrRow) {
  if (taskOrRow?.receipt && typeof taskOrRow.receipt === "object") {
    return taskOrRow.receipt;
  }
  if (typeof taskOrRow?.receipt_json === "string" && taskOrRow.receipt_json.trim()) {
    try {
      const parsed = JSON.parse(taskOrRow.receipt_json);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractClassificationHead(title, inputText) {
  const t = String(title || "").trim();
  const rawInput = String(inputText || "").trim();
  // 仅截取上游上下文注入之前的指令前缀（上限 600 字），防止工作流前序长文本劫持当前步分类
  const cutIdx = rawInput.search(UPSTREAM_SECTION_RE);
  const cleanInput = (cutIdx >= 0 ? rawInput.slice(0, cutIdx) : rawInput).slice(0, 600);
  return {
    title: t,
    headText: t && cleanInput ? `${t}\n${cleanInput}` : (t || cleanInput),
    headLen: t.length + cleanInput.length,
  };
}

// 轻量确定性任务分类器（零 LLM、零新表）：
// 1) 显式 params.task_category / params.category
// 2) step_key 语义映射
// 3) 仅基于标题与指令前缀的有界关键词及结构信号（避免上游注入文本、URL 或模糊词误分类）
// 4) 兜底 general
export function classifyTaskCategory(taskOrRow) {
  if (!taskOrRow || typeof taskOrRow !== "object") return "general";
  const params = parseParamsSafe(taskOrRow);

  const explicit = String(params.task_category ?? params.category ?? "").trim().toLowerCase();
  if (explicit && VALID_TASK_CATEGORY_SET.has(explicit)) {
    return explicit;
  }

  const stepKey = String(taskOrRow.step_key ?? params.step_key ?? params._step_key ?? "").trim().toLowerCase();
  if (stepKey && STEP_KEY_CATEGORY_MAP[stepKey]) {
    return STEP_KEY_CATEGORY_MAP[stepKey];
  }

  const { headText, headLen } = extractClassificationHead(taskOrRow.title, taskOrRow.input_text);
  const workspace = String(taskOrRow.workspace || "").trim();
  const isolation = String(params.isolation || "").trim().toLowerCase();

  if (isolation === "worktree") return "coding";
  if (EXPLICIT_BROWSER_ACTION_RE.test(headText)) return "browser";
  const hasExplicitReview = EXPLICIT_REVIEW_RE.test(headText);
  const hasStrongCoding = STRONG_CODING_VERB_RE.test(headText);
  if (hasExplicitReview && !hasStrongCoding) return "review";
  if (BROWSER_TOOL_RE.test(headText) && !hasStrongCoding && !hasExplicitReview) return "browser";
  if (CODING_RE.test(headText)) return "coding";
  if (SOFT_REVIEW_RE.test(headText)) return "review";
  if (RESEARCH_RE.test(headText)) return "research";
  if (workspace) return "coding";
  if (headLen > 0 && headLen < 120 && QUICK_RE.test(headText)) return "quick";
  return "general";
}

function extractTaskModel(taskOrRow) {
  const direct = String(taskOrRow?.model || "").trim();
  if (direct) return direct;
  const receipt = parseReceiptSafe(taskOrRow);
  if (receipt && typeof receipt === "object") {
    const fromMeta = typeof receipt.meta?.actual_model === "string" ? receipt.meta.actual_model.trim() : "";
    if (fromMeta) return fromMeta;
    const fromData = typeof receipt.data?.actual_model === "string" ? receipt.data.actual_model.trim() : "";
    if (fromData) return fromData;
  }
  return "";
}

function hasNonEmptyReceipt(taskOrRow) {
  if (!taskOrRow || taskOrRow.state !== "completed") return false;
  const receipt = parseReceiptSafe(taskOrRow);
  if (!receipt || typeof receipt !== "object") return false;
  if (Array.isArray(receipt.artifacts) && receipt.artifacts.length > 0) return true;
  const params = parseParamsSafe(taskOrRow);
  return evaluateReceiptQuality({ ...taskOrRow, receipt, params }) !== "empty";
}

function extractFailureClass(taskOrRow) {
  const receipt = parseReceiptSafe(taskOrRow);
  const raw = receipt?.meta?.error_class;
  if (!raw) return "unknown";
  return normalizeFailureClass(raw);
}

function extractTaskProvider(taskOrRow, agentPlatform = "") {
  const receipt = parseReceiptSafe(taskOrRow);
  const resolved = extractErrorProvider({
    errorProvider: receipt?.meta?.error_provider || "",
    actualModel: receipt?.meta?.actual_model || receipt?.data?.actual_model || "",
    model: taskOrRow?.model || "",
    platform: agentPlatform || "",
  });
  return resolved || "*";
}

function toSample(taskOrRow, failureClass = "unknown") {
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
    noDegrade: String(taskOrRow.state || "") === "failed" && NO_DEGRADE_FAILURE_CLASSES.has(failureClass),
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
      // 上游服务抖动（provider_error）保留样本但跳过连败计数，避免误标节点 degraded。
      if (samples[i].noDegrade) continue;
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

// 目标级效率汇总纯函数（零新表）：从已有 tasks 与 workflowRuns 计算任务浪费率、门控跳过步数、墙钟耗时、费用与人工介入数。
export function computeGoalEfficiencyMetrics({ tasks = [], workflowRuns = [] } = {}) {
  const taskList = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  const runList = Array.isArray(workflowRuns) ? workflowRuns.filter(Boolean) : [];

  let completedTasks = 0;
  let failedTasks = 0;
  let capacityBlockedTasks = 0;
  let executionFailedTasks = 0;
  let wastedTasks = 0;
  let totalCostUsd = 0;
  let humanInterventions = 0;
  let minCreatedAt = null;
  let maxEndedAt = null;

  const trackTime = (created, ended) => {
    const c = Number(created);
    if (Number.isFinite(c) && c > 0) {
      minCreatedAt = minCreatedAt === null ? c : Math.min(minCreatedAt, c);
    }
    const e = Number(ended);
    if (Number.isFinite(e) && e > 0) {
      maxEndedAt = maxEndedAt === null ? e : Math.max(maxEndedAt, e);
    }
  };

  for (const t of taskList) {
    const st = String(t.state || "");
    if (st === "completed") completedTasks += 1;
    if (st === "failed") {
      failedTasks += 1;
      const errClass = extractFailureClass(t);
      if (CAPACITY_OR_AUTH_CLASSES.has(errClass)) capacityBlockedTasks += 1;
      else executionFailedTasks += 1;
    }
    if (st === "failed" || st === "canceled" || st === "rejected" || (st === "completed" && !hasNonEmptyReceipt(t))) {
      wastedTasks += 1;
    }

    const receipt = parseReceiptSafe(t);
    const rawCost =
      receipt?.meta?.cost_usd ??
      receipt?.cost_usd ??
      receipt?.usage?.cost_usd ??
      0;
    const costNum = Number(rawCost);
    if (Number.isFinite(costNum) && costNum > 0) {
      totalCostUsd += costNum;
    }

    const hadBlockedMsg =
      Array.isArray(t.messages) &&
      t.messages.some((m) => ["input-required", "auth-required", "question", "auth_request"].includes(m?.kind));
    if (st === "input-required" || st === "auth-required" || hadBlockedMsg) {
      humanInterventions += 1;
    }

    trackTime(t.created_at, t.completed_at ?? t.updated_at);
  }

  let skippedStepsByGate = 0;
  for (const r of runList) {
    trackTime(r.created_at, r.completed_at ?? r.updated_at);
    const stepStates = Array.isArray(r.step_states) ? r.step_states : [];
    for (const ss of stepStates) {
      if (!ss || ss.status !== "skipped") continue;
      // 优先只信精确标记 skipped_by_gate === true；对旧版本落盘的历史 run（字段缺失）仅匹配系统确定性早退文案
      const reasonStr = String(ss.skip_reason || "");
      const isGateSkip =
        ss.skipped_by_gate === true ||
        (ss.skipped_by_gate === undefined &&
          (reasonStr.includes("判定无需继续") || reasonStr.includes("确定性门控")));
      if (isGateSkip) skippedStepsByGate += 1;
    }
  }

  const totalTasks = taskList.length;
  const redundantCallRatio = totalTasks > 0 ? Number((wastedTasks / totalTasks).toFixed(4)) : 0;
  const wallClockMs =
    minCreatedAt !== null && maxEndedAt !== null && maxEndedAt >= minCreatedAt
      ? Math.round(maxEndedAt - minCreatedAt)
      : 0;

  return {
    total_tasks: totalTasks,
    completed_tasks: completedTasks,
    failed_tasks: failedTasks,
    capacity_blocked_tasks: capacityBlockedTasks,
    execution_failed_tasks: executionFailedTasks,
    wasted_tasks: wastedTasks,
    redundant_call_ratio: redundantCallRatio,
    skipped_steps_by_gate: skippedStepsByGate,
    wall_clock_ms: wallClockMs,
    total_cost_usd: Math.round(totalCostUsd * 1e6) / 1e6,
    human_interventions: humanInterventions,
  };
}

export class CapabilityTelemetry {
  constructor({ windowSize = DEFAULT_WINDOW_SIZE } = {}) {
    this.windowSize = Math.max(5, Math.trunc(Number(windowSize) || DEFAULT_WINDOW_SIZE));
    this._agentWindows = new Map(); // agent_id -> Sample[]（按时间从旧到新）
    this._modelWindows = new Map(); // `${agent_id}::${model}` -> Sample[]
    this._categoryWindows = new Map(); // `${agent_id}::cat::${category}` -> Sample[]
    this._categoryModelWindows = new Map(); // `${agent_id}::cat::${category}::${model}` -> Sample[]
    this._agentCache = new Map(); // agent_id -> summary
    this._modelCache = new Map(); // `${agent_id}::${model}` -> summary
    this._categoryCache = new Map(); // `${agent_id}::cat::${category}` -> summary
    this._categoryModelCache = new Map(); // `${agent_id}::cat::${category}::${model}` -> summary
    this._seenTaskIds = new Set();
    this._cooldowns = new Map(); // agent_id -> Map<provider, cooldownEntry>
    this._agentPlatforms = new Map(); // agent_id -> platform/worker_key
  }

  _updateCooldown(rowOrTask, { agentPlatform = "", eventTs = Date.now() } = {}) {
    const agentId = String(rowOrTask?.to_agent_id || "").trim();
    if (!agentId) return;
    if (agentPlatform) this._agentPlatforms.set(agentId, String(agentPlatform));
    const effectivePlatform = agentPlatform || this._agentPlatforms.get(agentId) || "";
    const provider = extractTaskProvider(rowOrTask, effectivePlatform);
    const state = String(rowOrTask?.state || "");

    if (state === "completed") {
      const byProvider = this._cooldowns.get(agentId);
      if (byProvider) {
        // 仅允许时间上不早于冷却写入时刻的完成事件自愈清除，防止补挂交付物等乱序事件误清较新冷却。
        for (const key of [provider, "*"]) {
          const existing = byProvider.get(key);
          if (existing && eventTs >= Number(existing.updated_at || 0)) {
            byProvider.delete(key);
          }
        }
        if (byProvider.size === 0) this._cooldowns.delete(agentId);
      }
      return;
    }

    if (state !== "failed") return;
    let errClass = extractFailureClass(rowOrTask);
    if (!COOLDOWN_FAILURE_CLASSES.has(errClass)) return;

    const receipt = parseReceiptSafe(rowOrTask);
    const rawResetMs = receipt?.meta?.reset_at ? Date.parse(String(receipt.meta.reset_at)) : NaN;
    let resetAt = null;
    let resetAtMs = null;
    let estimated = false;
    if (errClass === "auth_expired") {
      resetAt = null;
      resetAtMs = null;
      estimated = false;
    } else if (Number.isFinite(rawResetMs)) {
      resetAt = new Date(rawResetMs).toISOString();
      resetAtMs = rawResetMs;
      estimated = false;
    } else {
      const ttl = errClass === "rate_limited" ? DEFAULT_RATE_LIMIT_COOLDOWN_MS : DEFAULT_QUOTA_COOLDOWN_MS;
      resetAtMs = eventTs + ttl;
      resetAt = new Date(resetAtMs).toISOString();
      estimated = true;
    }

    let byProvider = this._cooldowns.get(agentId);
    if (!byProvider) {
      byProvider = new Map();
      this._cooldowns.set(agentId, byProvider);
    }
    const prev = byProvider.get(provider);
    if (prev) {
      if (eventTs < Number(prev.updated_at || 0)) return;
      const prevActive = prev.reset_at_ms === null || prev.reset_at_ms > eventTs;
      if (prevActive) {
        // auth_expired 优先级最高，不得被限流或额度冷却降级覆盖。
        if (prev.error_class === "auth_expired" && errClass !== "auth_expired") {
          return;
        }
        const prevRank = COOLDOWN_SEVERITY[prev.error_class] || 0;
        const nextRank = COOLDOWN_SEVERITY[errClass] || 0;
        if (prev.reset_at_ms !== null && resetAtMs !== null && prev.reset_at_ms > resetAtMs) {
          resetAtMs = prev.reset_at_ms;
          resetAt = new Date(resetAtMs).toISOString();
          estimated = Boolean(prev.estimated);
        }
        if (prevRank > nextRank) {
          errClass = prev.error_class;
        }
      }
    }
    const entry = {
      provider,
      error_class: errClass,
      reset_at: resetAt,
      reset_at_ms: resetAtMs,
      estimated,
      updated_at: eventTs,
    };
    entry.reason = formatCooldownSummary(entry);
    byProvider.set(provider, entry);
  }

  _pruneExpiredCooldowns(agentId, now = Date.now()) {
    const byProvider = this._cooldowns.get(agentId);
    if (!byProvider) return null;
    for (const [prov, entry] of byProvider.entries()) {
      if (entry.reset_at_ms !== null && entry.reset_at_ms <= now) {
        byProvider.delete(prov);
      }
    }
    if (byProvider.size === 0) {
      this._cooldowns.delete(agentId);
      return null;
    }
    return byProvider;
  }

  _formatCooldownEntry(entry) {
    return {
      provider: entry.provider,
      error_class: entry.error_class,
      reset_at: entry.reset_at,
      estimated: Boolean(entry.estimated),
      reason: entry.reason,
      updated_at: entry.updated_at,
    };
  }

  getAgentProviderCooldowns(agentId, now = Date.now()) {
    const aid = String(agentId || "").trim();
    if (!aid) return [];
    const byProvider = this._pruneExpiredCooldowns(aid, now);
    if (!byProvider) return [];
    return [...byProvider.values()]
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0))
      .map((entry) => this._formatCooldownEntry(entry));
  }

  getProviderCooldown(agentId, { model = "", provider = "", platform = "" } = {}, now = Date.now()) {
    const aid = String(agentId || "").trim();
    if (!aid) return null;
    const byProvider = this._pruneExpiredCooldowns(aid, now);
    if (!byProvider) return null;
    const effectivePlatform = platform || this._agentPlatforms.get(aid) || "";
    const target = String(provider || "").trim().toLowerCase() || resolveModelProvider(model, effectivePlatform);
    const hit = byProvider.get(target) || byProvider.get("*");
    return hit ? this._formatCooldownEntry(hit) : null;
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

  _recordSample(rowOrTask) {
    const failureClass = String(rowOrTask?.state || "") === "failed" ? extractFailureClass(rowOrTask) : "unknown";
    // 容量阻塞与鉴权过期不污染执行节点性能样本窗口。
    if (String(rowOrTask?.state || "") === "failed" && TELEMETRY_EXEMPT_FAILURE_CLASSES.has(failureClass)) {
      return false;
    }
    const sample = toSample(rowOrTask, failureClass);
    const agentId = String(rowOrTask.to_agent_id);
    const model = extractTaskModel(rowOrTask);
    const category = classifyTaskCategory(rowOrTask);

    this._pushToWindow(this._agentWindows, this._agentCache, agentId, sample);
    if (model) {
      this._pushToWindow(this._modelWindows, this._modelCache, `${agentId}::${model}`, sample);
    }
    this._pushToWindow(this._categoryWindows, this._categoryCache, `${agentId}::cat::${category}`, sample);
    if (model) {
      this._pushToWindow(
        this._categoryModelWindows,
        this._categoryModelCache,
        `${agentId}::cat::${category}::${model}`,
        sample
      );
    }
    return true;
  }

  // 启动期单次查询近 1000 条终态任务预热三维滑动窗口与近 24h (agent, provider) 冷却态。
  warmup(store, { now = Date.now() } = {}) {
    this._agentWindows.clear();
    this._modelWindows.clear();
    this._categoryWindows.clear();
    this._categoryModelWindows.clear();
    this._agentCache.clear();
    this._modelCache.clear();
    this._categoryCache.clear();
    this._categoryModelCache.clear();
    this._seenTaskIds.clear();
    this._cooldowns.clear();
    this._agentPlatforms.clear();

    if (!store?.db) return 0;
    try {
      const agents = store.db.prepare("SELECT id, platform, worker_key FROM agents").all();
      for (const a of agents) {
        if (!a?.id) continue;
        this._agentPlatforms.set(String(a.id), String(a.platform || a.worker_key || ""));
      }
    } catch {}

    let stepKeyCol = "";
    try {
      const cols = new Set(store.db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name));
      if (cols.has("step_key")) stepKeyCol = ", step_key";
    } catch {}

    const rows = store.db
      .prepare(
        `SELECT id, to_agent_id, model, state, title, input_text, params_json, workspace${stepKeyCol}, created_at, claimed_at, completed_at, updated_at, receipt_json FROM tasks WHERE state IN ('completed', 'failed') ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT 1000`
      )
      .all();

    const cooldownCutoff = now - COOLDOWN_REPLAY_WINDOW_MS;
    // 查询按完成时间倒序返回（最新在前），倒序回放保证各窗口末尾与冷却表均反映真实最新终态。
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row?.to_agent_id || !TERMINAL_OUTCOME_STATES.has(row.state)) continue;
      if (row.id) this._seenTaskIds.add(String(row.id));
      const eventTs = Number(row.completed_at || row.updated_at || now);
      if (Number.isFinite(eventTs) && eventTs >= cooldownCutoff) {
        this._updateCooldown(row, {
          agentPlatform: this._agentPlatforms.get(String(row.to_agent_id)) || "",
          eventTs,
        });
      }
      this._recordSample(row);
    }
    for (const aid of [...this._cooldowns.keys()]) {
      this._pruneExpiredCooldowns(aid, now);
    }
    return rows.length;
  }

  recordTaskOutcome(task, { agentPlatform = "", now = Date.now() } = {}) {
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

    const eventTs = Number(task.completed_at || task.updated_at || now);
    this._updateCooldown(task, { agentPlatform, eventTs });
    return this._recordSample(task);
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

  getCategoryTelemetry(agentId, category) {
    const aid = String(agentId || "").trim();
    const cat = String(category || "").trim().toLowerCase();
    if (!aid || !cat) return summarizeSamples(null);
    const key = `${aid}::cat::${cat}`;
    let cached = this._categoryCache.get(key);
    if (!cached) {
      cached = summarizeSamples(this._categoryWindows.get(key) || []);
      this._categoryCache.set(key, cached);
    }
    return { ...cached };
  }

  getCategoryModelTelemetry(agentId, category, model) {
    const aid = String(agentId || "").trim();
    const cat = String(category || "").trim().toLowerCase();
    const m = String(model || "").trim();
    if (!aid || !cat || !m) return summarizeSamples(null);
    const key = `${aid}::cat::${cat}::${m}`;
    let cached = this._categoryModelCache.get(key);
    if (!cached) {
      cached = summarizeSamples(this._categoryModelWindows.get(key) || []);
      this._categoryModelCache.set(key, cached);
    }
    return { ...cached };
  }

  getAgentCategoryBreakdown(agentId) {
    const aid = String(agentId || "").trim();
    if (!aid) return {};
    const out = {};
    for (const cat of VALID_TASK_CATEGORIES) {
      const sum = this.getCategoryTelemetry(aid, cat);
      if (sum.sample_count > 0) {
        out[cat] = sum;
      }
    }
    return out;
  }

  // 严格分层回退选路查询：category_model (n>=minSamples) -> category (n>=minSamples) -> model (n>=minSamples) -> agent
  resolveRoutingTelemetry(agentId, { category = "", model = "", minSamples = 3 } = {}) {
    const aid = String(agentId || "").trim();
    const cat = String(category || "").trim().toLowerCase();
    const m = String(model || "").trim();
    const minN = Math.max(1, Math.trunc(Number(minSamples) || 3));

    if (aid && cat && m) {
      const cm = this.getCategoryModelTelemetry(aid, cat, m);
      if (cm.sample_count >= minN) {
        return { ...cm, scope: "category_model", category: cat, model: m };
      }
    }
    if (aid && cat) {
      const c = this.getCategoryTelemetry(aid, cat);
      if (c.sample_count >= minN) {
        return { ...c, scope: "category", category: cat, model: m };
      }
    }
    if (aid && m) {
      const mod = this.getModelTelemetry(aid, m);
      if (mod.sample_count >= minN) {
        return { ...mod, scope: "model", category: cat, model: m };
      }
    }
    const ag = this.getAgentTelemetry(aid);
    return { ...ag, scope: "agent", category: cat, model: m };
  }
}
