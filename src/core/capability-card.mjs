// 电脑 Worker 能力卡：模型 ID 与每个模型自己的思考原词。中台只认这张卡。

import {
  detectConfiguredModels,
  detectDefaultModel,
  resolveWorkerCliSpec,
  readT3CapabilityCard,
} from "./cli-catalog.mjs";
import { makeHttpError } from "./errors.mjs";
import { isThinkingEmbeddedInModel, isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";

export function thinkingValueIds(entry) {
  const raw = entry?.thinking_values;
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function unionThinkingIds(models) {
  const out = [];
  const seen = new Set();
  for (const model of Array.isArray(models) ? models : []) {
    for (const id of thinkingValueIds(model)) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function specThinkingValues(spec) {
  const thinking = spec?.thinking;
  if (!thinking || thinking.mode === "none" || thinking.mode === "t3-option") return undefined;
  const levels = Array.isArray(thinking.levels) ? thinking.levels : [];
  const labels = thinking.labels && typeof thinking.labels === "object" ? thinking.labels : {};
  const values = [];
  const seen = new Set();
  for (const level of levels) {
    const id = String(level || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(labels[id] || "").trim();
    values.push(label ? { id, label } : { id });
  }
  return values.length ? values : undefined;
}

function explicitThinkingValues(raw) {
  if (!Array.isArray(raw)) return [];
  const values = [];
  const seen = new Set();
  for (const item of raw) {
    const id = normalizeThinkingLevel(typeof item === "string" ? item : item?.id, { strict: false });
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && item?.label != null
      ? String(item.label).trim().slice(0, 80)
      : "";
    values.push(label ? { id, label } : { id });
  }
  return values;
}

function withStaticThinking(spec, id, extra = {}) {
  // 探测结果里显式给出的档位（含空数组）优先于清单上的静态档位，这样每个模型可以不一样。
  const hasExplicit = Object.prototype.hasOwnProperty.call(extra, "thinking_values");
  const { thinking_values: explicitRaw, ...rest } = extra;
  const entry = { id, ...rest };
  if (isThinkingEmbeddedInModel(id, spec?.key || spec?.platform || "")) {
    return entry;
  }
  if (extra.options?.thinking === false || extra.options?.thinking_embedded === true) {
    return entry;
  }
  if (hasExplicit) {
    const values = explicitThinkingValues(explicitRaw);
    if (values.length) entry.thinking_values = values;
    return entry;
  }
  const values = specThinkingValues(spec);
  if (values) entry.thinking_values = values;
  return entry;
}

export function capabilityCardFromProbe(spec, probe) {
  const raw = Array.isArray(probe?.model_catalog)
    ? probe.model_catalog
    : Array.isArray(probe)
      ? probe
      : [];
  const models = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.model || "").trim();
    if (!id || seen.has(id) || !isValidModelInput(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && item?.label ? String(item.label).trim().slice(0, 120) : "";
    const options = typeof item === "object" && item?.options && typeof item.options === "object" ? item.options : null;
    const hasThinking = typeof item === "object" && item !== null && Array.isArray(item.thinking_values);
    models.push(withStaticThinking(spec, id, {
      ...(label ? { label } : {}),
      ...(options ? { options } : {}),
      ...(hasThinking ? { thinking_values: item.thinking_values } : {}),
    }));
  }
  const detected = String(probe?.detected_model || "").trim();
  return {
    detected_model: detected && isValidModelInput(detected) ? detected : "",
    models,
  };
}

export function capabilityCardFromFiles(spec, homeDir, env) {
  if (!spec || spec.key === "t3" || spec.modelsCommand?.length) return null;
  const detected = detectDefaultModel(spec.key, homeDir, env);
  const configured = detectConfiguredModels(spec.key, homeDir, env);
  const defaults = Array.isArray(spec.defaultModels) ? spec.defaultModels : [];
  const models = [];
  const seen = new Set();
  for (const raw of [detected, ...configured, ...defaults]) {
    const id = String(raw || "").trim();
    if (!id || seen.has(id) || !isValidModelInput(id)) continue;
    seen.add(id);
    models.push(withStaticThinking(spec, id));
  }
  return { detected_model: detected && seen.has(detected) ? detected : "", models };
}

export function capabilityCardForWorker(worker, { homeDir, env, probe = null } = {}) {
  const spec = resolveWorkerCliSpec(worker);
  if (!spec) return null;
  if (spec.key === "t3") return readT3CapabilityCard(homeDir, env);
  if (probe && (Array.isArray(probe.model_catalog) ? probe.model_catalog.length : Array.isArray(probe) && probe.length)) {
    return capabilityCardFromProbe(spec, probe);
  }
  if (spec.modelsCommand?.length) return null;
  return capabilityCardFromFiles(spec, homeDir, env);
}

export function isNonEmptyCapabilityCard(card) {
  if (!card || typeof card !== "object") return false;
  return Boolean(String(card.detected_model || "").trim()) || (Array.isArray(card.models) && card.models.length > 0);
}

export function reconcileOwnerDefaults({
  defaultModel = "",
  defaultThinking = "",
  detectedModel = "",
  models = [],
  isT3 = false,
} = {}) {
  const list = Array.isArray(models) ? models : [];
  const ids = new Set(list.map((m) => String(m?.id || "").trim()).filter(Boolean));
  const model = String(defaultModel || "").trim();
  const thinking = normalizeThinkingLevel(defaultThinking, { strict: false });
  const cleared = [];
  if (model && !ids.has(model)) {
    cleared.push({ field: "default_model", old_value: model, reason: "新能力卡不再包含该模型" });
    if (thinking) {
      cleared.push({ field: "default_thinking", old_value: thinking, reason: "关联默认模型已从能力卡移除" });
    }
    return { default_model: "", default_thinking: "", cleared };
  }
  if (!thinking) return { default_model: model, default_thinking: "", cleared };
  if (isT3 && !model) {
    cleared.push({
      field: "default_thinking",
      old_value: thinking,
      reason: "T3 Code 未指定默认模型时不能单独保留默认思考等级",
    });
    return { default_model: "", default_thinking: "", cleared };
  }
  const targetId = model || String(detectedModel || "").trim();
  const entry = list.find((m) => String(m?.id || "").trim() === targetId);
  const values = thinkingValueIds(entry);
  if (!entry || !values.includes(thinking)) {
    const reason = entry
      ? `模型「${targetId}」的新能力卡不再支持该思考等级`
      : `新能力卡未找到模型「${targetId}」的思考能力声明`;
    cleared.push({ field: "default_thinking", old_value: thinking, reason });
    return { default_model: model, default_thinking: "", cleared };
  }
  return { default_model: model, default_thinking: thinking, cleared };
}

function agentIsT3(agent) {
  const platform = String(agent?.platform || "").trim().toLowerCase();
  const key = String(agent?.worker_key || agent?.key || "").trim().toLowerCase();
  return platform === "t3" || key === "t3";
}

function findCardEntry(agent, modelId) {
  const catalog = Array.isArray(agent?.model_catalog) ? agent.model_catalog : [];
  const id = String(modelId || "").trim();
  if (!id) return null;
  return catalog.find((m) => String(m?.id || "").trim() === id) || null;
}

// 电脑 Worker：模型必须在卡里（卡为空时允许手填）；思考原词必须命中该模型。云端 Agent 不走这道卡。
export function assertCapabilityDispatch(agent, { model = "", thinkingLevel = "", stepLabel = "" } = {}) {
  if (!agent || agent.kind !== "device-worker") return;
  const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
  const agentLabel = `Agent「${agent.name || agent.id}」(${agent.id})`;
  const modelId = String(model || "").trim();
  const thinking = normalizeThinkingLevel(thinkingLevel, { strict: true });
  const catalog = Array.isArray(agent.model_catalog) ? agent.model_catalog : [];
  if (modelId && catalog.length > 0 && !findCardEntry(agent, modelId)) {
    const available = catalog.map((m) => String(m?.id || "").trim()).filter(Boolean);
    const preview = available.slice(0, 12).join("、");
    const extra = available.length > 12 ? ` 等共 ${available.length} 个` : "";
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不支持模型「${modelId}」，可选模型：${preview}${extra}`,
      400,
      "model_not_supported",
      { available_models: available, requested_model: modelId }
    );
  }
  if (!thinking) return;
  if (agentIsT3(agent) && !modelId) {
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 是 T3 Code，指定思考等级时必须同时指定模型`,
      400,
      "thinking_requires_model"
    );
  }
  const entry = modelId
    ? findCardEntry(agent, modelId)
    : findCardEntry(agent, agent.detected_model);
  const values = thinkingValueIds(entry);
  if (!entry || values.length === 0 || !values.includes(thinking)) {
    const hint = values.length ? `可选：${values.join("、")}` : "该模型不支持思考等级";
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，${hint}`,
      400,
      "thinking_not_supported",
      { requested_thinking: thinking, available_thinking: values }
    );
  }
}
