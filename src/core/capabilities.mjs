// Agent 能力目录、运行模式与约束条件归一化及派前校验辅助。
// 兼容老节点仅传 string[] models 的历史行为，避免在未显式上报能力目录时误拒旧节点。

import { isValidModelInput } from "./thinking.mjs";

function makeCapError(message, statusCode = 400, code = "bad_request", extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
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
      throw makeCapError(`非法模型参数: ${id.slice(0, 40)}`, 400, "invalid_model");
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

  const prevReported = Boolean(existing?.capabilities_reported);
  const prevModels = Array.isArray(existing?.models) ? existing.models : [];
  const prevCatalog = Array.isArray(existing?.model_catalog) ? existing.model_catalog : [];

  let capabilitiesReported = prevReported;
  if (hasFlag) {
    capabilitiesReported = Boolean(input.capabilities_reported);
  } else if (hasCatalog || hasObjectModels) {
    capabilitiesReported = true;
  }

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
    if (capabilitiesReported) {
      modelCatalog = parsed;
    }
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

export function assertAgentAcceptsDispatch(agent, { model = "" } = {}) {
  if (!agent) return;
  const constraints = normalizeAgentConstraints(agent.constraints);
  const blocking = constraints.filter((c) => c.severity === "blocking");
  if (blocking.length > 0) {
    const reasons = blocking.map((c) => (c.code ? `[${c.code}] ${c.message}` : c.message)).join("；");
    throw makeCapError(
      `目标 Agent「${agent.name || agent.id}」当前受限不可派单：${reasons}`,
      400,
      "agent_constrained",
      { constraints: blocking }
    );
  }

  const requestedModel = String(model || "").trim();
  if (!requestedModel || !agent.capabilities_reported) return;

  const available = resolveAgentAvailableModels(agent);
  if (available.length > 0 && !available.includes(requestedModel)) {
    throw makeCapError(
      `目标 Agent「${agent.name || agent.id}」不支持模型「${requestedModel}」，可用模型：${available.join(", ")}`,
      400,
      "model_not_supported",
      { available_models: available, requested_model: requestedModel }
    );
  }
}
