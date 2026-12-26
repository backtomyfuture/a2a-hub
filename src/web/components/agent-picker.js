// Agent 分组与步骤/接力多选胶囊公共组件（供派单弹窗、定时步骤表单与线程接力区复用）。

import { resolveAgentAvailability } from "../agent-view-model.js";
import { agentAvatar } from "../icons.js";
import { isEn, tr } from "../i18n.js";
import { agentDisplayName, escapeHtml, sortAgentsForDisplay, sortDevicesForDisplay } from "../utils.js";

// 按设备归组：本机与各连接电脑各自成组，独立/云端 Agent 归于末尾组。
export function groupAgentsByDevice(rawAgents = [], devices = []) {
  const agents = sortAgentsForDisplay(rawAgents);
  const devOrder = sortDevicesForDisplay(devices);
  const devMap = new Map((devices || []).map((d) => [d.id, d]));
  const groups = [];
  const handledDeviceIds = new Set();

  for (const d of devOrder) {
    const items = agents.filter((a) => a.kind === "device-worker" && a.device_id === d.id);
    if (!items.length) continue;
    handledDeviceIds.add(d.id);
    groups.push({
      id: `dev:${d.id}`,
      title: d.name || d.id,
      subtitle: d.id,
      isLocal: Boolean(d.is_local),
      device: d,
      items,
    });
  }

  for (const a of agents) {
    if (a.kind !== "device-worker" || !a.device_id || handledDeviceIds.has(a.device_id)) continue;
    handledDeviceIds.add(a.device_id);
    const items = agents.filter((x) => x.kind === "device-worker" && x.device_id === a.device_id);
    const d = devMap.get(a.device_id);
    groups.push({
      id: `dev:${a.device_id}`,
      title: d?.name || a.device_name || a.device_id,
      subtitle: a.device_id,
      isLocal: Boolean(d?.is_local),
      device: d || { id: a.device_id },
      items,
    });
  }

  const cloudItems = agents.filter((a) => a.kind !== "device-worker");
  if (cloudItems.length) {
    groups.push({
      id: "cloud",
      title: tr("云端 / 独立 Agent", "Cloud / Standalone Agents"),
      subtitle: "",
      isLocal: false,
      items: cloudItems,
    });
  }

  return groups;
}

// 读取后端 /api/v1/state 或 /api/v1/playbooks 下发的 recommended agents，无推荐时仅回退模板默认配置。
export function pickSuggestedStepAgents(playbook) {
  const out = {};
  const suggested = playbook?.suggested_agents && typeof playbook.suggested_agents === "object"
    ? playbook.suggested_agents
    : {};
  for (const step of playbook?.steps || []) {
    const ids = Array.isArray(suggested[step.key]) && suggested[step.key].length
      ? suggested[step.key]
      : Array.isArray(step.default_agents)
        ? step.default_agents
        : [];
    out[step.key] = [...ids];
  }
  return out;
}

// 渲染多选 Agent 胶囊（支持回填已暂停或已删除的既有选择，以及可选的状态提示）。
export function renderAgentPills({
  agents = [],
  devices = [],
  tasks = [],
  selectedIds = [],
  inputName = "",
  dataAttr = "",
  dataValue = "",
  includeDisabledSelected = false,
  showPausedSuffix = false,
  showStatus = false,
  emptyHtml = "",
} = {}) {
  const selectedSet = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const visibleAgents = includeDisabledSelected
    ? (agents || []).filter((a) => a.enabled || selectedSet.has(a.id))
    : (agents || []);
  const knownIds = new Set((agents || []).map((a) => a.id));
  const deletedSelected = includeDisabledSelected
    ? [...selectedSet].filter((id) => !knownIds.has(id))
    : [];

  if (!visibleAgents.length && !deletedSelected.length) return emptyHtml;

  const inputAttrs = [
    'type="checkbox"',
    inputName ? `name="${escapeHtml(inputName)}"` : "",
    dataAttr ? `${dataAttr}="${escapeHtml(String(dataValue))}"` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const en = isEn();
  return `<div class="step-agent-pills">
    ${visibleAgents
      .map((ag) => {
        const avail = showStatus ? resolveAgentAvailability(ag, { devices, tasks }) : null;
        const statusSuffix = showStatus && avail && avail.code !== "online"
          ? en
            ? ` (${avail.label})`
            : `（${avail.label}）`
          : showPausedSuffix && !ag.enabled
            ? tr("（已暂停）", " (Paused)")
            : "";
        return `<label class="step-agent-pill">
          <input ${inputAttrs} value="${escapeHtml(ag.id)}" ${selectedSet.has(ag.id) ? "checked" : ""} />
          ${agentAvatar(ag, { size: "xs", status: avail ? avail.avatarStatus : "" })}
          <span>${escapeHtml(agentDisplayName(ag, ag.id))}${escapeHtml(statusSuffix)}</span>
        </label>`;
      })
      .join("")}
    ${deletedSelected
      .map(
        (id) => `<label class="step-agent-pill">
          <input ${inputAttrs} value="${escapeHtml(id)}" checked />
          ${agentAvatar({ id }, { size: "xs" })}
          <span>${escapeHtml(id)}${tr("（已删除）", " (Deleted)")}</span>
        </label>`
      )
      .join("")}
  </div>`;
}
