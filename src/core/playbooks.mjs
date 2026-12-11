// 内置协作场景模板目录（Playbooks）与步骤规范化工具。
// 借鉴 LoopForge 的角色分离、交叉验收与人工拍板/打回机制，同时去掉复杂流程画布与沙箱负担，
// 面向非技术个人用户提供开箱即用的「横向并行汇总 + 纵向多步接力」模板。

import { clampTimeoutSec, controlKeysIn, sanitizeSlug } from "./config.mjs";
import { makeHttpError } from "./errors.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateWorkspaceName } from "./workspace.mjs";

export const BUILTIN_PLAYBOOKS = [
  {
    id: "research-synth",
    name: "深度调研与汇总",
    icon: "🔍",
    category: "research",
    description: "先让多位擅长检索或分析的 Agent 同时查资料，全部完成后自动交给总管 Agent 核对并汇成一份结论。",
    builtin: true,
    steps: [
      {
        key: "gather",
        name: "多方并行调研",
        mode: "parallel",
        instruction: "请围绕总目标独立开展调研与资料搜集，列出关键事实、数据依据、主要观点与结论摘要。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "synthesize",
        name: "综合汇总报告",
        mode: "single",
        instruction: "请汇总上一步每位助手的调研结果，进行交叉核对、去重补漏与对比分析，输出一份结构清晰的最终报告。",
        default_agents: [],
        prefer_leader: true,
        confirm_after: false,
        optional: false,
      },
    ],
  },
  {
    id: "feature-dev",
    name: "软件功能开发",
    icon: "🛠️",
    category: "dev",
    description: "先出方案等你拍板，再按需设计界面、动手写代码，最后由另一位 Agent 独立测试验收（不满意可打回修改）。",
    builtin: true,
    steps: [
      {
        key: "plan",
        name: "需求调研与技术方案",
        mode: "single",
        instruction: "请先了解需求目标与相关代码结构，输出清晰的实施方案、改动范围与风险说明，等待确认后再开始编码。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: true,
        optional: false,
      },
      {
        key: "ui",
        name: "界面与交互设计",
        mode: "single",
        instruction: "请根据已确认的方案梳理页面布局、交互细节与界面文案（纯后台或脚本任务可跳过此步）。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: true,
      },
      {
        key: "code",
        name: "编码实现",
        mode: "single",
        instruction: "请严格按照前面确认的方案完成代码修改与自测，并清楚汇报改动的文件、运行验证情况与注意事项。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "verify",
        name: "独立测试与验收",
        mode: "single",
        instruction: "请站在独立测试与审查的角度检查前面已完成的实现：核对需求是否全部覆盖、运行验证或排查潜在缺陷，并给出明确验收结论。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: true,
        optional: false,
      },
    ],
  },
  {
    id: "multi-review",
    name: "多视角方案评审",
    icon: "⚖️",
    category: "decision",
    description: "让多位不同背景的 Agent 同时出主意或挑刺，最后由总管 Agent 对比优缺点并给出拍板建议。",
    builtin: true,
    steps: [
      {
        key: "perspectives",
        name: "多方独立评审",
        mode: "parallel",
        instruction: "请从你最擅长的视角独立评估本次主题，提出亮点、潜在风险、遗漏点以及你的推荐思路。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "compare",
        name: "优缺点对比与拍板建议",
        mode: "single",
        instruction: "请综合上一步所有评审意见，对比各方思路的优缺点与分歧点，给出明确可执行的最终推荐方案。",
        default_agents: [],
        prefer_leader: true,
        confirm_after: false,
        optional: false,
      },
    ],
  },
  {
    id: "content-pipeline",
    name: "内容创作与润色",
    icon: "✍️",
    category: "writing",
    description: "先由一位 Agent 整理素材写出初稿，再交给另一位 Agent 做事实核查、结构梳理与文风润色。",
    builtin: true,
    steps: [
      {
        key: "draft",
        name: "素材整理与初稿撰写",
        mode: "single",
        instruction: "请先梳理核心要点与结构提纲，并写出完整流畅的初稿内容。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
      {
        key: "polish",
        name: "事实核查与润色终稿",
        mode: "single",
        instruction: "请对上一步初稿做事实核对、逻辑与可读性优化及语言润色，直接输出可交付的最终版本。",
        default_agents: [],
        prefer_leader: false,
        confirm_after: false,
        optional: false,
      },
    ],
  },
];

function cloneBuiltinStep(s) {
  return {
    key: String(s.key),
    name: String(s.name),
    mode: s.mode === "parallel" ? "parallel" : "single",
    instruction: String(s.instruction || ""),
    default_agents: Array.isArray(s.default_agents) ? [...s.default_agents] : [],
    prefer_leader: Boolean(s.prefer_leader),
    confirm_after: Boolean(s.confirm_after),
    optional: Boolean(s.optional),
    gate: Boolean(s.gate),
    ...(s.model ? { model: String(s.model) } : {}),
    ...(s.thinking_level ? { thinking_level: normalizeThinkingLevel(s.thinking_level) } : {}),
    ...(s.timeout_sec !== undefined ? { timeout_sec: s.timeout_sec } : {}),
    ...(s.max_retries !== undefined ? { max_retries: s.max_retries } : {}),
  };
}

function normalizeStepBranches(rawBranches, stepIdx) {
  if (!Array.isArray(rawBranches) || !rawBranches.length) {
    throw makeHttpError(`第 ${stepIdx + 1} 步的 branches 必须是非空数组`, 400, "invalid_step");
  }
  const seenBranchKeys = new Set();
  return rawBranches.map((b, bIdx) => {
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支配置无效`, 400, "invalid_step");
    }
    // 顶层允许声明分支级 timeout_sec，同时对其余顶层键及 params 内层递归严查 EXEC_CONTROL_KEYS
    const { timeout_sec: _allowedBranchTimeout, ...branchCheckTarget } = b;
    const forbidden = controlKeysIn(branchCheckTarget);
    if (forbidden.length) {
      throw makeHttpError(
        `第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支严禁包含执行控制字段: ${forbidden.join(", ")}`,
        400,
        "exec_control_key_forbidden"
      );
    }
    const agent = typeof b.agent === "string" ? b.agent.trim() : "";
    if (!agent) {
      throw makeHttpError(`第 ${stepIdx + 1} 步第 ${bIdx + 1} 个分支缺少有效 agent`, 400, "missing_step_agents");
    }
    const bName = String(b.name || "").trim();
    let bKey = sanitizeSlug(b.key || bName || agent, `branch-${bIdx + 1}`);
    if (seenBranchKeys.has(bKey)) bKey = `${bKey}-${bIdx + 1}`;
    seenBranchKeys.add(bKey);

    if (!isValidModelInput(b.model)) {
      throw makeHttpError(`第 ${stepIdx + 1} 步分支 ${bKey} 模型参数无效`, 400, "invalid_model");
    }
    const bModel = String(b.model || "").trim();
    const rawThinking = b.thinking_level !== undefined ? b.thinking_level : b.thinkingLevel;
    const bThinking = normalizeThinkingLevel(rawThinking, { strict: true });
    const bWorkspace = validateWorkspaceName(b.workspace ?? "");
    const bInstr = String(b.instruction !== undefined ? b.instruction : (b.prompt !== undefined ? b.prompt : "")).trim();
    const bParams = b.params && typeof b.params === "object" && !Array.isArray(b.params) ? b.params : null;
    const hasTimeout = b.timeout_sec !== undefined && b.timeout_sec !== null && b.timeout_sec !== "";
    const bTimeoutSec =
      hasTimeout && Number.isFinite(Number(b.timeout_sec)) && Number(b.timeout_sec) > 0
        ? clampTimeoutSec(b.timeout_sec)
        : undefined;
    const hasRetries = b.max_retries !== undefined && b.max_retries !== null && b.max_retries !== "";
    const bMaxRetries =
      hasRetries && Number.isFinite(Number(b.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(b.max_retries)), 0), 5)
        : undefined;

    return {
      key: bKey,
      ...(bName ? { name: bName } : {}),
      agent,
      ...(bInstr ? { instruction: bInstr } : {}),
      ...(bModel ? { model: bModel } : {}),
      ...(bThinking ? { thinking_level: bThinking } : {}),
      ...(bWorkspace ? { workspace: bWorkspace } : {}),
      ...(bTimeoutSec !== undefined ? { timeout_sec: bTimeoutSec } : {}),
      ...(bMaxRetries !== undefined ? { max_retries: bMaxRetries } : {}),
      ...(bParams && Object.keys(bParams).length ? { params: bParams } : {}),
    };
  });
}

export function normalizePlaybookSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    const err = new Error("协作步骤不能为空，请至少保留 1 个步骤");
    err.statusCode = 400;
    err.code = "missing_steps";
    throw err;
  }
  const seenKeys = new Set();
  return rawSteps.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      const err = new Error(`第 ${idx + 1} 步配置无效`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }
    const name = String(raw.name || "").trim();
    if (!name) {
      const err = new Error(`第 ${idx + 1} 步缺少步骤名称`);
      err.statusCode = 400;
      err.code = "missing_step_name";
      throw err;
    }
    let key = sanitizeSlug(raw.key || name, `step-${idx + 1}`);
    if (seenKeys.has(key)) key = `${key}-${idx + 1}`;
    seenKeys.add(key);

    let dependsOn;
    if (raw.depends_on !== undefined) {
      if (!Array.isArray(raw.depends_on)) {
        throw makeHttpError(`第 ${idx + 1} 步的 depends_on 必须是步骤 key 字符串数组`, 400, "invalid_workflow_dag");
      }
      const dedupDeps = [];
      const seenDeps = new Set();
      for (const item of raw.depends_on) {
        if (typeof item !== "string" || !item.trim()) {
          throw makeHttpError(`第 ${idx + 1} 步的 depends_on 包含无效步骤 key`, 400, "invalid_workflow_dag");
        }
        const depKey = item.trim();
        if (depKey === key || (raw.key && depKey === String(raw.key).trim())) {
          throw makeHttpError(`第 ${idx + 1} 步「${name}」不能依赖自身 (${depKey})`, 400, "invalid_workflow_dag");
        }
        if (!seenDeps.has(depKey)) {
          seenDeps.add(depKey);
          dedupDeps.push(depKey);
        }
      }
      dependsOn = dedupDeps;
    }

    const normalizedBranches = raw.branches !== undefined ? normalizeStepBranches(raw.branches, idx) : undefined;

    const rawAgents = Array.isArray(raw.agents)
      ? raw.agents
      : Array.isArray(raw.default_agents)
        ? raw.default_agents
        : raw.to
          ? (Array.isArray(raw.to) ? raw.to : [raw.to])
          : [];
    const defaultAgents = normalizedBranches
      ? [...new Set(normalizedBranches.map((br) => br.agent))]
      : [...new Set(rawAgents.map((a) => String(a || "").trim()).filter(Boolean))];
    const mode =
      raw.mode === "parallel" || defaultAgents.length > 1 || (normalizedBranches && normalizedBranches.length > 1)
        ? "parallel"
        : "single";

    const rawParams = raw.params && typeof raw.params === "object" && !Array.isArray(raw.params) ? raw.params : null;
    if (rawParams) {
      const { receipt_schema: _ignoredReceiptSchema, ...paramsForControl } = rawParams;
      const forbidden = controlKeysIn(paramsForControl);
      if (forbidden.length) {
        const err = new Error(`第 ${idx + 1} 步参数严禁包含执行控制字段: ${forbidden.join(", ")}`);
        err.statusCode = 400;
        err.code = "exec_control_key_forbidden";
        throw err;
      }
    }
    if (!isValidModelInput(raw.model)) {
      const err = new Error(`第 ${idx + 1} 步模型参数无效`);
      err.statusCode = 400;
      err.code = "invalid_model";
      throw err;
    }
    const model = String(raw.model || "").trim();
    const rawThinking = raw.thinking_level !== undefined ? raw.thinking_level : raw.thinkingLevel;
    const thinkingLevel = normalizeThinkingLevel(rawThinking, { strict: true });
    const workspace = validateWorkspaceName(raw.workspace ?? "");
    const hasTimeout = raw.timeout_sec !== undefined && raw.timeout_sec !== null && raw.timeout_sec !== "";
    const hasRetries = raw.max_retries !== undefined && raw.max_retries !== null && raw.max_retries !== "";
    const stepTimeoutSec =
      hasTimeout && Number.isFinite(Number(raw.timeout_sec)) && Number(raw.timeout_sec) > 0
        ? clampTimeoutSec(raw.timeout_sec)
        : undefined;
    const stepMaxRetries =
      hasRetries && Number.isFinite(Number(raw.max_retries))
        ? Math.min(Math.max(Math.trunc(Number(raw.max_retries)), 0), 5)
        : undefined;

    if (raw.gate !== undefined && typeof raw.gate !== "boolean") {
      const err = new Error(`第 ${idx + 1} 步的 gate 必须是布尔值`);
      err.statusCode = 400;
      err.code = "invalid_step";
      throw err;
    }

    return {
      key,
      name,
      mode,
      instruction: String(raw.instruction || "").trim(),
      default_agents: defaultAgents,
      prefer_leader: Boolean(raw.prefer_leader),
      confirm_after: Boolean(raw.confirm_after),
      optional: Boolean(raw.optional),
      gate: raw.gate === true,
      ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
      ...(normalizedBranches ? { branches: normalizedBranches } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
      ...(workspace ? { workspace } : {}),
      ...(stepTimeoutSec !== undefined ? { timeout_sec: stepTimeoutSec } : {}),
      ...(stepMaxRetries !== undefined ? { max_retries: stepMaxRetries } : {}),
      ...(rawParams && Object.keys(rawParams).length ? { params: rawParams } : {}),
    };
  });
}

// 启动时幂等补齐缺失的内置模板，绝不覆盖用户保存过的默认 Agent 或步骤定制。
export function ensureBuiltinPlaybooks(store) {
  const existing = new Set(store.listPlaybooks().map((p) => p.id));
  for (const tpl of BUILTIN_PLAYBOOKS) {
    if (!existing.has(tpl.id)) {
      store.upsertPlaybook(
        {
          ...tpl,
          steps: tpl.steps.map(cloneBuiltinStep),
        },
        { silent: true }
      );
    }
  }
}

export function resetBuiltinPlaybook(store, id) {
  const builtin = BUILTIN_PLAYBOOKS.find((p) => p.id === String(id));
  if (!builtin) return null;
  return store.upsertPlaybook({
    ...builtin,
    steps: builtin.steps.map(cloneBuiltinStep),
  });
}

function scoreAgentForStep(agent, step, usedVerifyAvoid = new Set()) {
  let score = 0;
  if (agent.online) score += 100;
  if (step.prefer_leader && agent.role === "leader") score += 60;
  if (!step.prefer_leader && agent.role !== "leader") score += 15;

  // 软件开发模板的独立验收步优先避开编码同一 Agent，鼓励交叉检查
  if (step.key === "verify" && usedVerifyAvoid.has(agent.id)) {
    score -= 40;
  }

  // 存在本地命令异常、阻断约束或近期连续失败退化时主动降权，避免默认把故障节点推给用户
  const hasCommandError = Boolean(String(agent?.command_error || agent?.metadata?.command_error || "").trim());
  const hasBlockingConstraint =
    Array.isArray(agent?.constraints) && agent.constraints.some((c) => c && c.severity === "blocking");
  if (hasCommandError || hasBlockingConstraint) {
    score -= 200;
  }
  if (agent?.telemetry?.health_status === "degraded") {
    score -= 80;
  }
  return score;
}

// 将 created_at 规整为可比较的有限数值；缺失或非法输入（null/undefined/boolean/空白串/非有限数等）统一映射为 Infinity，
// 确保严格全序传递性：有效时间戳排在缺失者之前，双方同分或均缺失时降级到三级键 id ASCII 升序，结果与输入顺序无关。
function parseSortableCreatedAt(agent) {
  const raw = agent?.created_at;
  if (raw === null || raw === undefined || typeof raw === "boolean") return Infinity;
  if (typeof raw === "string") {
    if (!raw.trim()) return Infinity;
    const num = Number(raw);
    return Number.isFinite(num) ? num : Infinity;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : Infinity;
  }
  return Infinity;
}

// 为模板每一步返回推荐的可用 Agent 列表（优先使用用户保存的 default_agents，否则按在线状态、角色分工与验收错开推荐）。
export function suggestAgentsForPlaybook(playbook, allAgents = []) {
  const enabledAgents = (Array.isArray(allAgents) ? allAgents : []).filter((a) => a && a.enabled);
  const enabledMap = new Map(enabledAgents.map((a) => [a.id, a]));
  const result = {};
  const steps = Array.isArray(playbook?.steps) ? playbook.steps : [];
  const codeAgents = new Set();

  for (const step of steps) {
    const saved = (Array.isArray(step.default_agents) ? step.default_agents : []).filter((id) => enabledMap.has(id));
    if (saved.length) {
      result[step.key] = saved;
      if (step.key === "code") {
        for (const id of saved) codeAgents.add(id);
      }
      continue;
    }

    if (!enabledAgents.length) {
      result[step.key] = [];
      continue;
    }

    const ranked = [...enabledAgents].sort((a, b) => {
      const scoreDiff = scoreAgentForStep(b, step, codeAgents) - scoreAgentForStep(a, step, codeAgents);
      if (scoreDiff !== 0) return scoreDiff;
      const ca = parseSortableCreatedAt(a);
      const cb = parseSortableCreatedAt(b);
      // 有效 created_at 为有限数，缺失/非法统一为 Infinity；用 < 比较避免 Infinity 相减产生 NaN，并确保混合缺失场景满足严格全序。
      if (ca !== cb) return ca < cb ? -1 : 1;
      const aid = String(a.id || "");
      const bid = String(b.id || "");
      return aid < bid ? -1 : aid > bid ? 1 : 0;
    });

    if (step.mode === "parallel") {
      const nonLeaders = ranked.filter((a) => a.role !== "leader");
      const pool = nonLeaders.length >= 2 ? nonLeaders : ranked;
      const picked = pool.slice(0, Math.min(2, pool.length)).map((a) => a.id);
      result[step.key] = picked;
    } else {
      const picked = ranked[0] ? [ranked[0].id] : [];
      result[step.key] = picked;
      if (step.key === "code" && picked[0]) codeAgents.add(picked[0]);
    }
  }
  return result;
}
