// Agent 能力目录、运行模式与约束条件归一化及派前校验辅助。
// 兼容老节点仅传 string[] models 的历史行为，避免在未显式上报能力目录时误拒旧节点。

import {
  CATALOG_MODES,
  assertCapabilityDispatch,
  normalizeCatalogMode,
  reconcileOwnerDefaults,
  unionThinkingIds,
} from "./capability-card.mjs";
import { makeHttpError } from "./errors.mjs";
import { isScriptWorker } from "./script-worker.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";
import { validateWorkspaceName } from "./workspace.mjs";

const THINKING_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function normalizeCatalogThinkingValues(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = normalizeThinkingLevel(typeof item === "string" ? item : item?.id, { strict: false });
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && item?.label != null
      ? String(item.label).trim().slice(0, 80)
      : "";
    out.push(label ? { id, label } : { id });
  }
  return out.length ? out : undefined;
}

export function normalizeModelCatalog(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (item === null || item === undefined) continue;
    let id = "";
    let label = "";
    let options;
    let defaults;
    let thinkingValues;
    let thinkingKey = "";
    let thinkingType = "";
    if (typeof item === "string") {
      id = item.trim();
    } else if (typeof item === "object") {
      id = String(item.id || item.model || "").trim();
      if (item.label !== undefined && item.label !== null) {
        label = String(item.label).trim().slice(0, 120);
      }
      if (item.options && typeof item.options === "object" && !Array.isArray(item.options)) {
        options = item.options;
      }
      if (item.defaults && typeof item.defaults === "object" && !Array.isArray(item.defaults)) {
        defaults = item.defaults;
      }
      thinkingValues = normalizeCatalogThinkingValues(item.thinking_values);
      const key = String(item.thinking_key || "").trim();
      if (THINKING_KEY_RE.test(key)) thinkingKey = key;
      const type = String(item.thinking_type || "").trim();
      if (type === "boolean" || type === "select") thinkingType = type;
    }
    if (!id) continue;
    if (!isValidModelInput(id)) {
      throw makeHttpError(`非法模型参数: ${id.slice(0, 40)}`, 400, "invalid_model");
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = { id };
    if (label) entry.label = label;
    if (options) entry.options = options;
    if (defaults) entry.defaults = defaults;
    if (thinkingValues) entry.thinking_values = thinkingValues;
    if (thinkingKey) entry.thinking_key = thinkingKey;
    if (thinkingType) entry.thinking_type = thinkingType;
    out.push(entry);
  }
  return out;
}

export function normalizeRuntimeModes(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const val = typeof item === "object" && item !== null
      ? String(item.id || item.name || item.mode || "").trim()
      : String(item ?? "").trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val.slice(0, 80));
  }
  return out;
}

export function normalizeAgentConstraints(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string") {
      const msg = item.trim().slice(0, 300);
      if (!msg) continue;
      out.push({ message: msg, severity: "warning" });
      continue;
    }
    if (typeof item === "object") {
      const code = item.code !== undefined && item.code !== null ? String(item.code).trim().slice(0, 80) : "";
      const message = String(item.message || item.reason || code || "").trim().slice(0, 300);
      if (!message) continue;
      const severity = String(item.severity || "warning").trim().toLowerCase() === "blocking" ? "blocking" : "warning";
      out.push({
        ...(code ? { code } : {}),
        message,
        severity,
      });
    }
  }
  return out;
}

export function resolveAgentAvailableModels(agent) {
  const catalogIds = Array.isArray(agent?.model_catalog)
    ? agent.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean)
    : [];
  const rawIds = Array.isArray(agent?.models)
    ? agent.models.map((m) => String(m || "").trim()).filter(Boolean)
    : [];
  return [...new Set([...catalogIds, ...rawIds])];
}

// 云端 Agent 归并 models（string[] 或结构化对象数组）与 model_catalog；设备 Worker 走 capabilityFieldsFromSync。
export function mergeAgentModelCapabilities(input = {}, existing = null) {
  const hasModels = Array.isArray(input.models);
  const hasCatalog = Array.isArray(input.model_catalog);
  const hasFlag = input.capabilities_reported !== undefined;
  const hasObjectModels = hasModels && input.models.some((m) => m && typeof m === "object");

  const prevReported = Boolean(existing?.capabilities_reported);
  const prevModels = Array.isArray(existing?.models) ? existing.models : [];
  const prevCatalog = Array.isArray(existing?.model_catalog) ? existing.model_catalog : [];

  let capabilitiesReported = prevReported;
  let models = prevModels;
  let modelCatalog = prevCatalog;

  if (hasCatalog) {
    modelCatalog = normalizeModelCatalog(input.model_catalog);
    const catalogIds = modelCatalog.map((m) => m.id);
    if (hasModels) {
      const fromModels = normalizeModelCatalog(input.models).map((m) => m.id);
      models = [...new Set([...catalogIds, ...fromModels])];
    } else {
      models = catalogIds;
    }
    capabilitiesReported = hasFlag ? Boolean(input.capabilities_reported) : modelCatalog.length > 0;
  } else if (hasModels) {
    const parsed = normalizeModelCatalog(input.models);
    models = parsed.map((m) => m.id);
    capabilitiesReported = hasFlag ? Boolean(input.capabilities_reported) : hasObjectModels;
    // 仅纯 string[] 且未声明能力目录时保持 modelCatalog 为空，保留老节点放行语义
    modelCatalog = capabilitiesReported ? parsed : [];
  } else if (hasFlag) {
    capabilitiesReported = Boolean(input.capabilities_reported);
    if (capabilitiesReported && !modelCatalog.length && models.length) {
      modelCatalog = normalizeModelCatalog(models);
    } else if (!capabilitiesReported) {
      modelCatalog = [];
    }
  }

  return {
    capabilities_reported: capabilitiesReported,
    models,
    model_catalog: modelCatalog,
  };
}

const MODEL_SOURCE_LABELS = {
  step: "步骤指定",
  agent_default: "Agent 默认",
  dispatch: "派单指定",
};

// 唯一权威模型与思考等级解析（2 层优先级：显式指定 > Agent 中台默认 > CLI 自身默认），
// 并结合权威目录/平台规则消除内嵌思考档位冲突。
export function resolveEffectiveDispatchConfig(agent, { model = "", thinkingLevel = "", overrideSource = "step" } = {}) {
  const requestedModel = String(model || "").trim();
  const agentDefaultModel = String(agent?.default_model || "").trim();
  const effective_model = requestedModel || agentDefaultModel || "";
  const model_source = requestedModel ? overrideSource : (agentDefaultModel ? "agent_default" : "cli_default");

  const requestedThinking = normalizeThinkingLevel(thinkingLevel, { strict: false });
  const agentDefaultThinking = normalizeThinkingLevel(agent?.default_thinking || "", { strict: false });
  const effective_thinking = requestedThinking || agentDefaultThinking || "";
  const thinking_source = requestedThinking
    ? overrideSource
    : (agentDefaultThinking ? "agent_default" : "cli_default");

  return {
    effective_model,
    model_source,
    effective_thinking,
    thinking_source,
  };
}

// 校验目标 Agent 是否接受最终生效模型（非权威目录仅做输入字符安全校验，不误杀内置别名）。
export function validateAgentModelDispatch(agent, { model = "", thinkingLevel = "", stepLabel = "", modelSource = "" } = {}) {
  if (!agent) return;
  const fallbackOverride = stepLabel ? "step" : "dispatch";
  const resolved = resolveEffectiveDispatchConfig(agent, {
    model,
    thinkingLevel,
    overrideSource: fallbackOverride,
  });
  const effectiveModel = resolved.effective_model;
  const effectiveSource = modelSource || resolved.model_source;
  if (effectiveModel && !isValidModelInput(effectiveModel)) {
    throw makeHttpError(`非法模型参数: ${effectiveModel.slice(0, 40)}`, 400, "invalid_model");
  }
  if (isScriptWorker(agent)) {
    if (effectiveModel || resolved.effective_thinking) {
      const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
      throw makeHttpError(
        `${stepPrefix}快捷命令「${agent.name || agent.id}」(${agent.id}) 不使用 LLM 模型或思考等级，请留空 model / thinking_level`,
        400,
        "script_does_not_accept_model"
      );
    }
    return;
  }
  if (agent.kind === "device-worker") {
    assertCapabilityDispatch(agent, {
      model: effectiveModel,
      thinkingLevel: resolved.effective_thinking,
      stepLabel,
    });
    return;
  }
  if (!effectiveModel) return;

  // 云端 Agent 只要有可用模型目录（model_catalog）即校验，不再依赖 capabilities_reported 开关
  const available = Array.isArray(agent?.model_catalog)
    ? [...new Set(agent.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean))]
    : [];
  if (available.length > 0 && !available.includes(effectiveModel)) {
    const sourceLabel = MODEL_SOURCE_LABELS[effectiveSource] || effectiveSource || "指定";
    const previewModels = available.slice(0, 12).join(", ");
    const extraHint = available.length > 12 ? ` 等共 ${available.length} 个` : "";
    const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
    const agentLabel = `Agent「${agent.name || agent.id}」(${agent.id})`;
    const defaultFixHint =
      effectiveSource === "agent_default"
        ? "；请机主在控制台修改该 Agent 默认模型或切回「跟随终端默认」，或在派单时显式指定可用模型"
        : "";
    const details = {
      step: stepLabel || "",
      agent_id: agent.id,
      requested_model: effectiveModel,
      model_source: effectiveSource,
      available_models: available,
    };
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不支持${sourceLabel}的模型「${effectiveModel}」，可用模型：${previewModels}${extraHint}${defaultFixHint}`,
      400,
      "model_not_supported",
      {
        available_models: available,
        requested_model: effectiveModel,
        details,
      }
    );
  }
}

export function publicAgentWorkspaceCapabilities(agent) {
  const meta = agent?.metadata || {};
  const fields = {};
  for (const key of ["workspace_required", "grant_controlled", "sandbox_enforced", "grant_unavailable"]) {
    if (typeof meta[key] === "boolean") fields[key] = meta[key];
  }
  if (meta.grant_controlled === true) fields.workspace_required = true;
  if (["strict", "restricted", "trusted"].includes(meta.grant_mode)) fields.grant_mode = meta.grant_mode;
  if (["read-only", "workspace-write"].includes(meta.grant_access_level)) fields.grant_access_level = meta.grant_access_level;
  return fields;
}

export function safeAgentWorkspaces(agent) {
  return [...new Set((Array.isArray(agent?.workspaces) ? agent.workspaces : []).filter((w) => {
    try { return typeof w === "string" && !!validateWorkspaceName(w); } catch { return false; }
  }))];
}

export function validateAgentWorkspaceDispatch(agent, { workspace = "", stepLabel = "" } = {}) {
  const normWorkspace = validateWorkspaceName(workspace);
  if (!agent) return normWorkspace;
  const available = safeAgentWorkspaces(agent);
  const required = agent.metadata?.workspace_required === true || agent.metadata?.grant_controlled === true;
  const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
  if (agent.metadata?.grant_unavailable === true) {
    throw makeHttpError(`${stepPrefix}目标电脑授权不可用，请联系机主重新授权`, 409, "grant_unavailable", { agent_id: agent.id, available_workspaces: [] });
  }
  if (!normWorkspace && required) {
    if (available.length === 1) return available[0];
    if (!available.length) throw makeHttpError(`${stepPrefix}目标电脑没有可用的授权工作区，请联系机主`, 400, "workspace_unavailable", { agent_id: agent.id, available_workspaces: [] });
    throw makeHttpError(`${stepPrefix}目标电脑需要指定工作区`, 400, "workspace_required", { agent_id: agent.id, available_workspaces: available });
  }
  if (!normWorkspace) return "";
  const agentLabel = `Agent「${agent.name || agent.id}」(${agent.id})`;
  if (available.length === 0) {
    const isT3 =
      String(agent.platform || "").trim().toLowerCase() === "t3" ||
      String(agent.worker_key || "").trim().toLowerCase() === "t3";
    const reasonHint = isT3
      ? "可能 T3 可信文件夹清单为空或校验失败，或未开启 workspace_root / 目录不存在"
      : "可能未开启 workspace_root 或目录不存在";
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 未上报可用工作区（${reasonHint}），不能指定工作区「${normWorkspace}」`,
      400,
      "invalid_workspace",
      { agent_id: agent.id, requested_workspace: normWorkspace, available_workspaces: [] }
    );
  }
  if (!available.includes(normWorkspace)) {
    const preview = available.slice(0, 12).join("、");
    const extra = available.length > 12 ? ` 等共 ${available.length} 个` : "";
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不存在工作区「${normWorkspace}」，可选工作区：${preview}${extra}`,
      400,
      "invalid_workspace",
      { agent_id: agent.id, requested_workspace: normWorkspace, available_workspaces: available }
    );
  }
  return normWorkspace;
}

export function assertAgentAcceptsDispatch(
  agent,
  { model = "", thinkingLevel = "", workspace = "", stepLabel = "", modelSource = "" } = {}
) {
  if (!agent) return;
  const constraints = normalizeAgentConstraints(agent.constraints);
  const blocking = constraints.filter((c) => c.severity === "blocking");
  if (blocking.length > 0) {
    const reasons = blocking.map((c) => (c.code ? `[${c.code}] ${c.message}` : c.message)).join("；");
    const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
    throw makeHttpError(
      `${stepPrefix}目标 Agent「${agent.name || agent.id}」(${agent.id}) 当前受限不可派单：${reasons}`,
      400,
      "agent_constrained",
      { constraints: blocking }
    );
  }

  validateAgentModelDispatch(agent, { model, thinkingLevel, stepLabel, modelSource });
  return validateAgentWorkspaceDispatch(agent, { workspace, stepLabel });
}

// 设备同步带来能力卡（含显式空建议卡）时，替换目录并核对机主默认值。
// 省略载荷或空权威/旧协议空卡返回 null，调用方保留上一快照与原 mode。
export function capabilityFieldsFromSync(worker, { defaultModel = "", defaultThinking = "", platform = "", key = "" } = {}) {
  if (!worker) return null;
  const rawCatalog = Array.isArray(worker.model_catalog) ? worker.model_catalog : [];
  const hasCatalog = rawCatalog.length > 0;
  const isT3 =
    String(platform || worker.platform || "").trim().toLowerCase() === "t3" ||
    String(key || worker.key || "").trim().toLowerCase() === "t3";
  const rawIncomingMode = normalizeCatalogMode(worker.metadata?.catalog_mode ?? worker.catalog_mode);
  // T3 始终按权威/严格语义处理，统一忽略 suggested 标记，防止异常空建议卡清掉旧目录与机主默认。
  const incomingMode = isT3 && rawIncomingMode === CATALOG_MODES.SUGGESTED ? "" : rawIncomingMode;
  if (worker.capability_card_included !== true && !hasCatalog) return null;
  const catalog = normalizeModelCatalog(rawCatalog);
  const rawDetected = String(worker.detected_model || "").trim();
  const detected = rawDetected && isValidModelInput(rawDetected) ? rawDetected : "";
  const isExplicitEmptySuggested =
    !isT3 &&
    worker.capability_card_included === true &&
    incomingMode === CATALOG_MODES.SUGGESTED &&
    catalog.length === 0 &&
    !detected;
  if (!catalog.length && !detected && !isExplicitEmptySuggested) return null;
  const reconciled = reconcileOwnerDefaults({
    defaultModel,
    defaultThinking,
    detectedModel: detected,
    models: catalog,
    isT3,
    catalogMode: incomingMode,
  });
  return {
    models: catalog.map((m) => m.id),
    model_catalog: catalog,
    capabilities_reported: catalog.length > 0,
    detected_model: detected,
    default_model: reconciled.default_model,
    default_thinking: reconciled.default_thinking,
    thinking_levels: unionThinkingIds(catalog),
    catalog_mode: incomingMode,
    cleared_defaults: reconciled.cleared,
  };
}
