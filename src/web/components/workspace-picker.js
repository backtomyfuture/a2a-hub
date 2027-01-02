// 共享工作区目录策略解析与选择控件（仅由派单弹窗与定时表单按需导入，不进入首屏静态模块图）。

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

function splitGuidanceText(hasMixedOptional, hintContext) {
  if (hintContext === "quick") {
    return hasMixedOptional
      ? tr(
          "当前同时选了无需工作区的助手和需要选择目录的电脑（有多个授权目录），同一步无法共享同一目录。请切换下方「多步协作」分别安排步骤。",
          "You selected both an agent without a workspace and a computer with multiple authorized folders. One shared workspace cannot express both — switch to \"Multi-Step Workflow\" below to split them into separate steps."
        )
      : tr(
          "所选电脑没有共同的可用目录名，同一步只能指定一个目录。请切换下方「多步协作」为每台电脑分别建一步并选择各自目录。",
          "The selected computers have no authorized folder name in common, and a single step can only send one folder. Switch to \"Multi-Step Workflow\" below to give each computer its own step and folder."
        );
  }
  if (hintContext === "quick_followup") {
    return hasMixedOptional
      ? tr(
          "当前同时选了无需工作区的助手和需要选择目录的电脑（有多个授权目录），同一次发送无法共享同一目录。请在当前记录中分开多次发送，或取消冲突的接收方。",
          "You selected both an agent without a workspace and a computer with multiple authorized folders. One task cannot express both — send separate follow-up tasks in this thread or uncheck conflicting recipients."
        )
      : tr(
          "所选电脑没有共同的可用目录名，同一次发送只能指定一个目录。请在当前记录中按电脑分别发送，或取消冲突的接收方。",
          "The selected computers have no authorized folder name in common, and a single task can only send one folder. Send separate follow-up tasks for each computer or uncheck conflicting recipients."
        );
  }
  if (hintContext === "relay") {
    return hasMixedOptional
      ? tr(
          "当前同时选了无需工作区的助手和需要选择目录的电脑（有多个授权目录），一次接力无法共享同一目录。请分别为各自成员发起接力。",
          "You selected both an agent without a workspace and a computer with multiple authorized folders. One relay cannot express both — relay separately to each agent."
        )
      : tr(
          "所选电脑没有共同的可用目录名，一次接力只能指定一个目录。请分别为每台电脑发起接力并选择各自目录。",
          "The selected computers have no authorized folder name in common, and a single relay can only send one folder. Relay separately to each computer and pick its own folder."
        );
  }
  return hasMixedOptional
    ? tr(
        "当前步骤同时选了无需工作区的助手和需要选择目录的电脑（有多个授权目录），同一步无法共享同一目录。请点击「+ 添加一步」拆成独立步骤分别设置。",
        "This step mixes an agent without a workspace and a computer with multiple authorized folders. One shared workspace cannot express both — click \"+ Add Step\" to split them into separate steps."
      )
    : tr(
        "所选电脑没有共同的可用目录名，同一步只能指定一个目录。请点击「+ 添加一步」为每台电脑拆成独立步骤并分别选择目录。",
        "The selected computers have no authorized folder name in common, and a single step can only send one folder. Click \"+ Add Step\" to give each computer its own step and folder."
      );
}

function unsharedGuidanceText(hintContext) {
  if (hintContext === "quick") {
    return tr(
      "仅显示所选电脑共有的目录；如需使用各自独有目录，请切换下方「多步协作」拆步。",
      "Showing only folders shared by all selected computers. To use machine-specific folders, switch to \"Multi-Step Workflow\" below."
    );
  }
  if (hintContext === "quick_followup") {
    return tr(
      "仅显示所选电脑共有的目录；如需使用各自独有目录，请在当前记录中按电脑分开多次发送。",
      "Showing only folders shared by all selected computers. To use machine-specific folders, send separate follow-up tasks."
    );
  }
  if (hintContext === "relay") {
    return tr(
      "仅显示所选电脑共有的目录；如需使用各自独有目录，请分别为每台电脑发起接力。",
      "Showing only folders shared by all selected computers. To use machine-specific folders, relay separately to each computer."
    );
  }
  return tr(
    "仅显示所选电脑共有的目录；如需使用各自独有目录，请点击「+ 添加一步」拆步。",
    "Showing only folders shared by all selected computers. To use machine-specific folders, click \"+ Add Step\" to split."
  );
}

export function resolveWorkspaceFieldPolicy(
  selectedAgents = [],
  { currentValue = "", missingAgentIds = [], hintContext = "step" } = {}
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

  const unavailableAgents = validAgents.filter((a) => a.grant_unavailable === true);
  if (unavailableAgents.length > 0) {
    return {
      mode: "unavailable",
      workspaces: [],
      autoWorkspace: "",
      required: true,
      blocked: true,
      automatic: false,
      staleValue: false,
      hasMixedOptional: false,
      message: tr(
        "目标电脑授权不可用，请先在该电脑重新授权工作区，或改选其他助手。",
        "Authorization on the target computer is unavailable. Re-authorize a folder on that computer or pick another agent."
      ),
    };
  }

  const requiredTargets = validAgents.filter((a) => a.workspace_required === true);
  const noneRequired = requiredTargets.filter((a) => uniqueStrings(a.workspaces).length === 0);
  if (noneRequired.length > 0) {
    return {
      mode: "none_required",
      workspaces: [],
      autoWorkspace: "",
      required: true,
      blocked: true,
      automatic: false,
      staleValue: false,
      hasMixedOptional: false,
      message:
        hintContext === "summarize"
          ? tr(
              "该收尾助手所在电脑暂无可用授权目录，请先在该电脑本机授权目录，或改选其他收尾助手。",
              "The selected summary computer has no authorized folder. Authorize a folder on that computer first, or pick another summary agent."
            )
          : tr(
              "目标电脑暂无可用授权目录，请先在该电脑本机授权工作区。",
              "No authorized folder is available on the target computer. Authorize a workspace on that computer first."
            ),
    };
  }

  const commonWorkspaces = intersectWorkspaces(validAgents);
  const staleValue = Boolean(cleanVal && !hasMissing && !commonWorkspaces.includes(cleanVal));

  if (requiredTargets.length > 0) {
    const allRequiredSingle = requiredTargets.every((a) => uniqueStrings(a.workspaces).length === 1);
    if (allRequiredSingle && !hasMissing) {
      if (staleValue) {
        return {
          mode: "stale_value",
          workspaces: commonWorkspaces,
          autoWorkspace: "",
          required: false,
          blocked: true,
          automatic: true,
          staleValue: true,
          hasMixedOptional: false,
          message: en
            ? `Saved workspace "${cleanVal}" is no longer available. Clear it to use each computer's unique authorized folder, or pick an available one.`
            : `原工作区「${cleanVal}」已不可用，请清空以自动使用各电脑唯一授权目录，或重新选择。`,
        };
      }
      if (validAgents.length === 1) {
        const onlyWs = uniqueStrings(validAgents[0].workspaces)[0];
        return {
          mode: "auto_single",
          workspaces: [onlyWs],
          autoWorkspace: onlyWs,
          required: false,
          blocked: false,
          automatic: true,
          staleValue: false,
          hasMixedOptional: false,
          message: en
            ? `Automatically uses the only authorized folder: ${onlyWs}`
            : `将自动使用唯一授权目录：${onlyWs}`,
        };
      }
      return {
        mode: "auto_multi",
        workspaces: commonWorkspaces,
        autoWorkspace: "",
        required: false,
        blocked: false,
        automatic: true,
        staleValue: false,
        hasMixedOptional: false,
        message: tr(
          "每台电脑将使用各自唯一的授权目录。",
          "Each computer will use its own authorized folder."
        ),
      };
    }

    if (hasMissing && cleanVal && !commonWorkspaces.includes(cleanVal)) {
      return {
        mode: "preserved_unknown",
        workspaces: commonWorkspaces,
        autoWorkspace: "",
        required: false,
        blocked: false,
        automatic: false,
        staleValue: false,
        hasMixedOptional: false,
        message: en
          ? `Preserved workspace "${cleanVal}" (some agents are offline or unavailable).`
          : `已保留原工作区「${cleanVal}」（部分助手当前不在列表中，保存时原样保留）。`,
      };
    }

    if (commonWorkspaces.length > 0) {
      const hasExtraUnshared =
        validAgents.length > 1 &&
        validAgents.some((a) => uniqueStrings(a.workspaces).length > commonWorkspaces.length);
      return {
        mode: "select_required",
        workspaces: commonWorkspaces,
        autoWorkspace: "",
        required: true,
        blocked: false,
        automatic: false,
        staleValue,
        hasMixedOptional: false,
        hasExtraUnshared,
        message: staleValue
          ? (en
              ? `Saved workspace "${cleanVal}" is no longer available. Please select an authorized folder below.`
              : `原工作区「${cleanVal}」已不可用，请重新选择下方授权目录。`)
          : hasExtraUnshared
            ? unsharedGuidanceText(hintContext)
            : "",
      };
    }

    const hasMixedOptional = validAgents.some((a) => a.workspace_required !== true);
    return {
      mode: "split_required",
      workspaces: [],
      autoWorkspace: "",
      required: true,
      blocked: true,
      automatic: false,
      staleValue: false,
      hasMixedOptional,
      message: splitGuidanceText(hasMixedOptional, hintContext),
    };
  }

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

  const hasUnreportedWorkspaces = validAgents.some(
    (a) => a.workspace_required !== true && !Array.isArray(a.workspaces)
  );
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

  if (policy.mode === "unavailable" || policy.mode === "none_required" || policy.mode === "split_required") {
    return `${prefix}${policy.message}`;
  }
  if (policy.mode === "stale_value") {
    if (cleanVal && !policy.workspaces.includes(cleanVal)) {
      return `${prefix}${policy.message}`;
    }
    return "";
  }
  if (policy.mode === "select_required") {
    if (!cleanVal) {
      return `${prefix}${tr("请选择工作区", "Select a workspace")}`;
    }
    if (!policy.workspaces.includes(cleanVal)) {
      return `${prefix}${en ? `Workspace "${cleanVal}" is not in the authorized list.` : `工作区「${cleanVal}」不在可用授权列表中，请重新选择`}`;
    }
    return "";
  }
  if (policy.mode === "select_optional" && cleanVal && !policy.workspaces.includes(cleanVal)) {
    return `${prefix}${en ? `Workspace "${cleanVal}" is not in the available list.` : `工作区「${cleanVal}」不在可用列表中，请重新选择或切回默认`}`;
  }
  if ((policy.mode === "auto_single" || policy.mode === "auto_multi") && cleanVal && !policy.workspaces.includes(cleanVal)) {
    return `${prefix}${en ? `Workspace "${cleanVal}" is no longer valid.` : `原工作区「${cleanVal}」已不可用，请清空或重新选择`}`;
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

  if (
    policy.mode === "unavailable" ||
    policy.mode === "none_required" ||
    policy.mode === "split_required"
  ) {
    return {
      visible: true,
      html: `<div class="agent-limit-note is-warning" style="font-size:12px" data-workspace-notice="${escapeHtml(policy.mode)}">${escapeHtml(policy.message)}</div>`,
    };
  }

  if (policy.mode === "preserved_unknown" || policy.mode === "auto_single" || policy.mode === "auto_multi") {
    return {
      visible: true,
      html: `<div class="muted" style="font-size:12px" data-workspace-notice="${escapeHtml(policy.mode)}">${escapeHtml(policy.message)}</div>`,
    };
  }

  const isReq = policy.required;
  const fieldLabel = label || (isReq ? tr("工作区（必选）", "Workspace (required)") : tr("工作区（可选）", "Workspace (optional)"));
  const emptyOptionText =
    policy.mode === "stale_value" && policy.automatic
      ? tr("自动使用各电脑唯一授权目录", "Automatically use each computer's unique folder")
      : isReq
        ? tr("请选择工作区", "Select a workspace")
        : tr("默认工作区（不指定）", "Default workspace (unspecified)");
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
