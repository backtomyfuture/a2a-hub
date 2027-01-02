// 可选工作区子目录选择控件（仅由派单弹窗与定时表单按需导入，不进入首屏静态模块图）。
// 不再强制单/多工作区必选或阻断混派；仅在所选助手存在可用子目录时提供可选下拉。

import { isEn, tr } from "../i18n.js";
import { escapeHtml } from "../utils.js";

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const val = typeof item === "string" ? item.trim() : "";
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function intersectWorkspaces(agents) {
  if (!agents.length) return [];
  const first = uniqueStrings(agents[0].workspaces);
  if (!first.length) return [];
  if (agents.length === 1) return first;
  let common = first;
  for (let i = 1; i < agents.length; i++) {
    const set = new Set(uniqueStrings(agents[i].workspaces));
    common = common.filter((ws) => set.has(ws));
    if (!common.length) return [];
  }
  return common;
}

export function resolveWorkspaceFieldPolicy(
  selectedAgents = [],
  { currentValue = "", missingAgentIds = [] } = {}
) {
  const cleanVal = String(currentValue || "").trim();
  const validAgents = (Array.isArray(selectedAgents) ? selectedAgents : []).filter(Boolean);
  const missingIds = uniqueStrings(missingAgentIds);
  const hasMissing = missingIds.length > 0;
  const en = isEn();

  if (!validAgents.length) {
    if (hasMissing && cleanVal) {
      return {
        mode: "preserved_unknown",
        workspaces: [],
        autoWorkspace: "",
        required: false,
        blocked: false,
        automatic: false,
        staleValue: false,
        hasMixedOptional: false,
        message: en
          ? `Preserved workspace "${cleanVal}" (agent is offline or unavailable).`
          : `已保留原工作区「${cleanVal}」（对应助手当前不在列表中，保存时原样保留）。`,
      };
    }
    return {
      mode: "hidden",
      workspaces: [],
      autoWorkspace: "",
      required: false,
      blocked: false,
      automatic: false,
      staleValue: false,
      hasMixedOptional: false,
      message: "",
    };
  }

  const commonWorkspaces = intersectWorkspaces(validAgents);
  const staleValue = Boolean(cleanVal && !hasMissing && !commonWorkspaces.includes(cleanVal));

  if (commonWorkspaces.length > 0) {
    return {
      mode: "select_optional",
      workspaces: commonWorkspaces,
      autoWorkspace: "",
      required: false,
      blocked: false,
      automatic: false,
      staleValue,
      hasMixedOptional: false,
      message: staleValue
        ? (en
            ? `Saved workspace "${cleanVal}" is no longer in the available list. Pick another folder or reset to default.`
            : `原工作区「${cleanVal}」已不在可用列表中，请重新选择或切回默认。`)
        : "",
    };
  }

  if (hasMissing && cleanVal) {
    return {
      mode: "preserved_unknown",
      workspaces: [],
      autoWorkspace: "",
      required: false,
      blocked: false,
      automatic: false,
      staleValue: false,
      hasMixedOptional: false,
      message: en
        ? `Preserved workspace "${cleanVal}" (agent is offline or unavailable).`
        : `已保留原工作区「${cleanVal}」（对应助手当前不在列表中，保存时原样保留）。`,
    };
  }

  const hasUnreportedWorkspaces = validAgents.some((a) => !Array.isArray(a.workspaces));
  if (hasUnreportedWorkspaces && cleanVal) {
    return {
      mode: "preserved_unknown",
      workspaces: [],
      autoWorkspace: "",
      required: false,
      blocked: false,
      automatic: false,
      staleValue: false,
      hasMixedOptional: false,
      message: en
        ? `Preserved workspace "${cleanVal}" (agent has not reported its workspace list).`
        : `已保留原工作区「${cleanVal}」（目标助手未上报工作区列表，保存时原样保留）。`,
    };
  }

  if (staleValue) {
    return {
      mode: "stale_value",
      workspaces: [],
      autoWorkspace: "",
      required: false,
      blocked: true,
      automatic: false,
      staleValue: true,
      hasMixedOptional: false,
      message: en
        ? `Saved workspace "${cleanVal}" is no longer available. Clear it to use the default workspace.`
        : `原工作区「${cleanVal}」已不在可用列表中，请清空以使用默认工作区。`,
    };
  }

  return {
    mode: "hidden",
    workspaces: [],
    autoWorkspace: "",
    required: false,
    blocked: false,
    automatic: false,
    staleValue: false,
    hasMixedOptional: false,
    message: "",
  };
}

export function validateWorkspacePolicyValue(policy, value = "", { stepLabel = "" } = {}) {
  if (!policy || policy.mode === "hidden" || policy.mode === "preserved_unknown") return "";
  const en = isEn();
  const prefix = stepLabel ? (en ? `${stepLabel}: ` : `${stepLabel}：`) : "";
  const cleanVal = String(value || "").trim();

  if (policy.mode === "stale_value") {
    if (cleanVal && !policy.workspaces.includes(cleanVal)) {
      return `${prefix}${policy.message}`;
    }
    return "";
  }
  if (policy.mode === "select_optional" && cleanVal && !policy.workspaces.includes(cleanVal)) {
    return `${prefix}${en ? `Workspace "${cleanVal}" is not in the available list.` : `工作区「${cleanVal}」不在可用列表中，请重新选择或切回默认`}`;
  }
  return "";
}

export function renderWorkspaceFieldContent({
  policy,
  value = "",
  selectId = "",
  name = "",
  extraAttrs = "",
  label = "",
} = {}) {
  if (!policy || policy.mode === "hidden") return { visible: false, html: "" };
  const cleanVal = String(value || "").trim();
  const en = isEn();

  if (policy.mode === "preserved_unknown") {
    return {
      visible: true,
      html: `<div class="muted" style="font-size:12px" data-workspace-notice="${escapeHtml(policy.mode)}">${escapeHtml(policy.message)}</div>`,
    };
  }

  const fieldLabel = label || tr("工作区（可选）", "Workspace (optional)");
  const emptyOptionText = tr("默认工作区（不指定）", "Default workspace (unspecified)");
  const idAttr = selectId ? `id="${escapeHtml(selectId)}"` : "";
  const nameAttr = name ? `name="${escapeHtml(name)}"` : "";
  const showStaleOption = Boolean(cleanVal && !policy.workspaces.includes(cleanVal));
  const staleOptionLabel = en
    ? `${cleanVal} (unavailable — please re-select)`
    : `${cleanVal}（当前不可用，请重选）`;

  return {
    visible: true,
    html: `
      <label ${selectId ? `for="${escapeHtml(selectId)}"` : ""} style="font-weight:550;color:var(--muted);font-size:12px">${escapeHtml(fieldLabel)}</label>
      <select ${nameAttr} ${idAttr} ${extraAttrs}>
        <option value="" ${!cleanVal ? "selected" : ""}>${escapeHtml(emptyOptionText)}</option>
        ${showStaleOption ? `<option value="${escapeHtml(cleanVal)}" selected>${escapeHtml(staleOptionLabel)}</option>` : ""}
        ${policy.workspaces
          .map((ws) => `<option value="${escapeHtml(ws)}" ${cleanVal === ws ? "selected" : ""}>${escapeHtml(ws)}</option>`)
          .join("")}
      </select>
      ${policy.message ? `<div class="muted" style="font-size:11px;${policy.staleValue ? "color:var(--warning);" : ""}margin-top:4px" data-workspace-notice="${escapeHtml(policy.mode)}">${escapeHtml(policy.message)}</div>` : ""}
    `,
  };
}
