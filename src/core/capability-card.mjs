// 电脑 Worker 能力卡：模型 ID 与每个模型自己的思考原词。中台只认这张卡。

import {
  detectConfiguredModels,
  detectDefaultModel,
  readCodexCapabilityCard,
  resolveWorkerCliSpec,
  readT3CapabilityCard,
} from "./cli-catalog.mjs";
import { makeHttpError } from "./errors.mjs";
import { isThinkingEmbeddedInModel, isValidModelInput, normalizeThinkingLevel } from "./thinking.mjs";

export const CATALOG_MODES = Object.freeze({
  SUGGESTED: "suggested",
  AUTHORITATIVE: "authoritative",
});

const CODEX_SAVED_EXTENDED_THINKING_LEVELS = new Set(["ultra", "persistent"]);

function agentIsCodex(agent) {
  const spec = resolveWorkerCliSpec({
    key: agent?.worker_key || agent?.key || "",
    platform: agent?.platform || "",
  });
  return spec?.key === "codex";
}

export function normalizeCatalogMode(raw) {
  const mode = String(raw || "").trim().toLowerCase();
  if (mode === CATALOG_MODES.SUGGESTED || mode === CATALOG_MODES.AUTHORITATIVE) return mode;
  return "";
}

export function resolveAgentCatalogMode(agent) {
  const mode = normalizeCatalogMode(agent?.metadata?.catalog_mode ?? agent?.catalog_mode);
  // T3 始终只认权威目录，任何来源附带的 suggested 标记均统一忽略。
  if (mode === CATALOG_MODES.SUGGESTED && agentIsT3(agent)) return "";
  return mode;
}

// 仅限 Codex 建议卡缺模型或该模型缺思考档位证据时，允许与机主既有已保存配置完全一致的
// 非空同模型 + 安全可透传扩展档位（ultra / persistent）按原值交终端确认；
// 绝不为其他模型、其他 CLI 或新草稿推断扩展支持。
export function isSavedCodexExtendedThinkingAllowed(agent, modelId, thinkingLevel) {
  if (!agent || agent.kind !== "device-worker" || agentIsT3(agent) || !agentIsCodex(agent)) return false;
  if (resolveAgentCatalogMode(agent) !== CATALOG_MODES.SUGGESTED) return false;
  const reqModel = String(modelId || "").trim();
  const reqThinking = normalizeThinkingLevel(thinkingLevel, { strict: false });
  if (!reqModel || !CODEX_SAVED_EXTENDED_THINKING_LEVELS.has(reqThinking)) return false;
  const savedModel = String(agent.default_model || "").trim();
  const savedThinking = normalizeThinkingLevel(agent.default_thinking || "", { strict: false });
  if (!savedModel || savedModel !== reqModel || savedThinking !== reqThinking) return false;
  if (isThinkingEmbeddedInModel(reqModel, agent.platform || agent.worker_key || "")) return false;
  const entry = findCardEntry(agent, reqModel);
  if (entry) {
    if (entry.options?.thinking === false || entry.options?.thinking_embedded === true) return false;
    if (thinkingValueIds(entry).length > 0) return false;
  }
  return true;
}

// 仅当本 CLI 明确声明可传递的思考参数及安全原词时返回回退列表，绝不对无依据或 T3 节点猜测档位。
export function resolveCliThinkingFallbackLevels(agent) {
  if (agentIsT3(agent)) return [];
  const spec = resolveWorkerCliSpec({
    key: agent?.worker_key || agent?.key || "",
    platform: agent?.platform || "",
  });
  const thinking = spec?.thinking;
  if (!thinking || thinking.mode === "none" || thinking.mode === "t3-option") return [];
  const canPass =
    (thinking.mode === "flag" && Boolean(String(thinking.flag || "").trim())) ||
    (thinking.mode === "template" && String(thinking.template || "").includes("{level}"));
  if (!canPass) return [];
  return Array.isArray(thinking.levels)
    ? [...new Set(thinking.levels.map((lv) => String(lv || "").trim()).filter(Boolean))]
    : [];
}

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
  const explicitMode = normalizeCatalogMode(probe?.catalog_mode);
  const catalogMode = explicitMode || (
    probe?.authoritative === false ? CATALOG_MODES.SUGGESTED : CATALOG_MODES.AUTHORITATIVE
  );
  return {
    detected_model: detected && isValidModelInput(detected) ? detected : "",
    models,
    catalog_mode: catalogMode,
  };
}

export function capabilityCardFromFiles(spec, homeDir, env, opts = {}) {
  if (!spec || spec.key === "t3" || (spec.modelsCommand?.length && spec.key !== "droid")) return null;
  if (spec.key === "codex") {
    return readCodexCapabilityCard(homeDir, env, opts);
  }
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
  return {
    detected_model: detected && seen.has(detected) ? detected : "",
    models,
    catalog_mode: CATALOG_MODES.SUGGESTED,
  };
}

export function capabilityCardForWorker(worker, { homeDir, env, probe = null, fsImpl } = {}) {
  const spec = resolveWorkerCliSpec(worker);
  if (!spec) return null;
  if (spec.key === "t3") return readT3CapabilityCard(homeDir, env);
  if (probe && (Array.isArray(probe.model_catalog) ? probe.model_catalog.length : Array.isArray(probe) && probe.length)) {
    return capabilityCardFromProbe(spec, probe);
  }
  if (spec.modelsCommand?.length) return null;
  return capabilityCardFromFiles(spec, homeDir, env, fsImpl ? { fsImpl } : {});
}

export function isNonEmptyCapabilityCard(card) {
  if (!card || typeof card !== "object") return false;
  return Boolean(String(card.detected_model || "").trim()) || (Array.isArray(card.models) && card.models.length > 0);
}

// 区分「显式空建议卡」（可清除过期严格目录）与「空/失败/省略载荷」（必须保留上次快照）。
// T3 永远不接受空建议卡覆盖旧权威目录。
export function isExplicitCapabilityCard(card, { isT3 = false } = {}) {
  if (!card || typeof card !== "object") return false;
  if (isNonEmptyCapabilityCard(card)) return true;
  if (isT3) return false;
  return normalizeCatalogMode(card.catalog_mode) === CATALOG_MODES.SUGGESTED;
}

export function reconcileOwnerDefaults({
  defaultModel = "",
  defaultThinking = "",
  detectedModel = "",
  models = [],
  isT3 = false,
  catalogMode = "",
} = {}) {
  const list = Array.isArray(models) ? models : [];
  const ids = new Set(list.map((m) => String(m?.id || "").trim()).filter(Boolean));
  const model = String(defaultModel || "").trim();
  const thinking = normalizeThinkingLevel(defaultThinking, { strict: false });
  const mode = normalizeCatalogMode(catalogMode);
  const isSuggested = mode === CATALOG_MODES.SUGGESTED && !isT3;
  const cleared = [];

  if (isSuggested) {
    // 建议卡是非权威参考，即使声明 thinking=false 或缩减档位也绝不自动清空机主已保存默认；
    // 已知冲突交由派发与配置变更校验显式拒绝，目录恢复后即可直接使用。
    return { default_model: model, default_thinking: thinking, cleared };
  }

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

// 电脑 Worker：
// - authoritative 或无标记旧卡：模型必须在卡里（卡为空时允许手填）；思考原词必须命中该模型。
// - suggested（且非 T3）：允许合法手填模型；已知模型严格按自身 thinking_values 校验（绝不取并集）；
//   缺失时仅允许本 CLI 明确支持的安全原词尝试，无依据则明确拒绝。云端 Agent 不走这道卡。
export function assertCapabilityDispatch(agent, { model = "", thinkingLevel = "", stepLabel = "" } = {}) {
  if (!agent || agent.kind !== "device-worker") return;
  const stepPrefix = stepLabel ? `${stepLabel} · ` : "";
  const agentLabel = `Agent「${agent.name || agent.id}」(${agent.id})`;
  const modelId = String(model || "").trim();
  if (modelId && !isValidModelInput(modelId)) {
    throw makeHttpError(`非法模型参数: ${modelId.slice(0, 40)}`, 400, "invalid_model");
  }
  const thinking = normalizeThinkingLevel(thinkingLevel, { strict: true });
  const isT3 = agentIsT3(agent);
  const catalogMode = resolveAgentCatalogMode(agent);
  const isSuggested = catalogMode === CATALOG_MODES.SUGGESTED && !isT3;
  const catalog = Array.isArray(agent.model_catalog) ? agent.model_catalog : [];
  if (modelId && catalog.length > 0 && !findCardEntry(agent, modelId) && !isSuggested) {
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
  if (isT3 && !modelId) {
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 是 T3 Code，指定思考等级时必须同时指定模型`,
      400,
      "thinking_requires_model"
    );
  }
  const targetModelId = modelId || String(agent.detected_model || "").trim();
  const entry = modelId
    ? findCardEntry(agent, modelId)
    : findCardEntry(agent, agent.detected_model);
  if (entry) {
    const disabledByEntry =
      isThinkingEmbeddedInModel(targetModelId, agent.platform || agent.worker_key || "") ||
      entry.options?.thinking === false ||
      entry.options?.thinking_embedded === true;
    if (disabledByEntry) {
      throw makeHttpError(
        `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，该模型不支持思考等级`,
        400,
        "thinking_not_supported",
        { requested_thinking: thinking, available_thinking: [] }
      );
    }
    const values = thinkingValueIds(entry);
    if (values.length > 0) {
      if (!values.includes(thinking)) {
        throw makeHttpError(
          `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，可选：${values.join("、")}`,
          400,
          "thinking_not_supported",
          { requested_thinking: thinking, available_thinking: values }
        );
      }
      return;
    }
    if (!isSuggested) {
      throw makeHttpError(
        `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，该模型不支持思考等级`,
        400,
        "thinking_not_supported",
        { requested_thinking: thinking, available_thinking: [] }
      );
    }
  } else if (!isSuggested) {
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，该模型不支持思考等级`,
      400,
      "thinking_not_supported",
      { requested_thinking: thinking, available_thinking: [] }
    );
  }

  // 建议目录且未查到该模型自己的思考声明时，仅允许本 CLI 明确支持的安全原词。
  if (targetModelId && isThinkingEmbeddedInModel(targetModelId, agent.platform || agent.worker_key || "")) {
    throw makeHttpError(
      `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，该模型不支持思考等级`,
      400,
      "thinking_not_supported",
      { requested_thinking: thinking, available_thinking: [] }
    );
  }
  const cliLevels = resolveCliThinkingFallbackLevels(agent);
  if (cliLevels.length > 0 && cliLevels.includes(thinking)) {
    return;
  }
  if (isSavedCodexExtendedThinkingAllowed(agent, modelId, thinking)) {
    return;
  }
  const hint = cliLevels.length ? `可选：${cliLevels.join("、")}` : "当前终端不支持传递思考等级";
  throw makeHttpError(
    `${stepPrefix}目标 ${agentLabel} 不接受思考等级「${thinking}」，${hint}`,
    400,
    "thinking_not_supported",
    { requested_thinking: thinking, available_thinking: cliLevels }
  );
}
