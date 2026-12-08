// Agent 能力目录、运行模式与约束条件归一化及派前校验辅助。
// 兼容老节点仅传 string[] models 的历史行为，避免在未显式上报能力目录时误拒旧节点。

import { makeHttpError } from "./errors.mjs";
import { isThinkingEmbeddedInModel, isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";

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

// 统一归并 models（string[] 或结构化对象数组）、model_catalog 与 capabilities_reported。
export function mergeAgentModelCapabilities(input = {}, existing = null) {
  const hasModels = Array.isArray(input.models);
  const hasCatalog = Array.isArray(input.model_catalog);
  const hasFlag = input.capabilities_reported !== undefined;
  const hasObjectModels = hasModels && input.models.some((m) => m && typeof m === "object");
  const forceClear = Boolean(input.force_clear_capabilities);

  const prevReported = Boolean(existing?.capabilities_reported);
  const prevModels = Array.isArray(existing?.models) ? existing.models : [];
  const prevCatalog = Array.isArray(existing?.model_catalog) ? existing.model_catalog : [];

  const incomingReported = hasFlag
    ? Boolean(input.capabilities_reported)
    : (hasCatalog || hasObjectModels ? true : prevReported);
  const hasNewAuthoritativeCatalog = Boolean(
    incomingReported &&
      ((hasCatalog && input.model_catalog.length > 0) || hasObjectModels || (hasFlag && Boolean(input.capabilities_reported) && hasModels && input.models.length > 0))
  );

  // 单调保护：已有权威目录时，重连首次同步（省略目录或空 models）或单次探测失败发来的非权威载荷不得降级或清空，
  // 除非上报了新的非空权威目录，或调用方显式传 force_clear_capabilities: true（例如连续探测失败达到阈值）。
  if (prevReported && (prevCatalog.length > 0 || prevModels.length > 0) && !forceClear && !hasNewAuthoritativeCatalog) {
    return {
      capabilities_reported: true,
      models: prevModels,
      model_catalog: prevCatalog,
    };
  }

  let capabilitiesReported = incomingReported;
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
  } else if (hasModels) {
    const parsed = normalizeModelCatalog(input.models);
    models = parsed.map((m) => m.id);
    // 显式降级或原本非权威上报时清空历史结构化目录，防止残留已下线模型的旧元数据
    modelCatalog = capabilitiesReported ? parsed : [];
  } else if (hasFlag && capabilitiesReported && !modelCatalog.length && models.length) {
    modelCatalog = normalizeModelCatalog(models);
  } else if (hasFlag && !capabilitiesReported && !hasCatalog) {
    modelCatalog = [];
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

  const catalogEntry =
    effective_model && Array.isArray(agent?.model_catalog)
      ? agent.model_catalog.find((m) => String(m?.id || "").trim() === effective_model) || null
      : null;
  const isEmbedded = Boolean(
    effective_model &&
      (isThinkingEmbeddedInModel(effective_model, agent?.platform || agent?.worker_key) ||
        catalogEntry?.options?.thinking_embedded === true)
  );
  const isThinkingDisabled = Boolean(catalogEntry?.options?.thinking === false);

  let effective_thinking = "";
  let thinking_source = "cli_default";
  if (isEmbedded || isThinkingDisabled) {
    effective_thinking = "";
    thinking_source = isEmbedded ? "embedded" : "none";
  } else {
    effective_thinking = requestedThinking || agentDefaultThinking || "";
    thinking_source = requestedThinking ? overrideSource : (agentDefaultThinking ? "agent_default" : "cli_default");
  }

  return {
    effective_model,
    model_source,
    effective_thinking,
    thinking_source,
  };
}

// 校验目标 Agent 是否接受最终生效模型（非权威目录仅做输入字符安全校验，不误杀内置别名）。
export function validateAgentModelDispatch(agent, { model = "", stepLabel = "", modelSource = "" } = {}) {
  if (!agent) return;
  const fallbackOverride = stepLabel ? "step" : "dispatch";
  const resolved = resolveEffectiveDispatchConfig(agent, { model, overrideSource: fallbackOverride });
  const effectiveModel = resolved.effective_model;
  const effectiveSource = modelSource || resolved.model_source;
  if (!effectiveModel) return;

  if (!isValidModelInput(effectiveModel)) {
    throw makeHttpError(`非法模型参数: ${effectiveModel.slice(0, 40)}`, 400, "invalid_model");
  }
  if (!agent.capabilities_reported) return;

  const available = resolveAgentAvailableModels(agent);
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

export function assertAgentAcceptsDispatch(agent, { model = "", stepLabel = "", modelSource = "" } = {}) {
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

  validateAgentModelDispatch(agent, { model, stepLabel, modelSource });
}
