import {
  resolveAgentAvailability,
  dispatchLeaderHint,
} from "../agent-view-model.js";
import { api } from "../api.js";
import { isEn, tr } from "../i18n.js";
import { agentAvatar, deviceAvatar, uiIcon } from "../icons.js";
import { registerUiModule, setState, store } from "../state.js";
import {
  agentConfiguredModel,
  agentDefaultModelOptionLabel,
  agentDisplayName,
  agentSourceLabel,
  bindAgentModelThinkingPair,
  bindBackdropClose,
  bindModelPicker,
  effectiveAgentModel,
  escapeHtml,
  isEligibleCoordinatorAgent,
  formatModelCatalogHint,
  isAgentSuggestedCatalog,
  isScriptAgent,
  normalizeModelPickerEntries,
  parseCoordinatorGuardrails,
  renderAgentModelThinkingPair,
  renderModelPicker,
  renderThinkingSelect,
  resolveThinkingControlState,
  resolveThinkingSelectionState,
  SAVED_THINKING_CONFLICT_VALUE,
  showToast,
  sortAgentsForDisplay,
  uploadFilesToAttachments,
} from "../utils.js";
import { renderScriptInputsFields } from "./script-inputs.js";
import { groupAgentsByDevice, renderAgentPills } from "./agent-picker.js";
import { appendPendingFiles, bindPendingFileList } from "./file-upload-list.js";
import {
  renderWorkspaceFieldContent,
  resolveWorkspaceFieldPolicy,
  validateWorkspacePolicyValue,
} from "./workspace-picker.js";

let pendingFiles = [];
let draftGoal = "";
let appliedPrefill = "";
let draftTitle = "";
let draftSummarizeBy = "";
let draftSummarizePrompt = "";
let draftSummarizeWorkspace = "";
let draftQuickTargets = null;
let draftThinkingLevel = "";
let draftModel = "";
let draftWorkspace = "";
let draftQuickWorkspaceBySelection = new Map();
let lastQuickSelectionKey = "";
let draftCoordinatorEnabled = false;
let draftCoordinatorMaxRounds = 8;
let draftCoordinatorMaxSubtasks = 12;
let draftCoordinatorAllowedAgents = [];
let draftCoordinatorWakeOnProgress = false;
let customStepSeq = 1;
let customSteps = null;

function quickSelectionKey(ids) {
  return [...new Set((ids || []).map(String).filter(Boolean))].sort().join("\0");
}

function isSelectionSuperset(prevKey, nextIds) {
  if (!prevKey) return false;
  const nextSet = new Set(nextIds);
  return prevKey.split("\0").filter(Boolean).every((id) => nextSet.has(id));
}

function defaultCustomStepName(n) {
  return isEn() ? `Step ${n}` : `第 ${n} 步`;
}

function formatCustomStepLabel(idx, rawName) {
  const base = isEn() ? `Step ${idx + 1}` : `第 ${idx + 1} 步`;
  const name = String(rawName || "").trim();
  if (!name) return base;
  // 切换语言后也省略默认步骤名。
  const normalized = name.replace(/\s+/g, "").toLowerCase();
  if (normalized === `step${idx + 1}` || normalized === `第${idx + 1}步`) return base;
  return isEn() ? `${base} (${name})` : `${base}（${name}）`;
}

function ensureCustomSteps() {
  if (!customSteps) {
    customSteps = [
      { key: "step-1", name: defaultCustomStepName(1), agents: [], instruction: "", confirm_after: false, model: "", thinking_level: "", workspace: "" },
    ];
  }
  return customSteps;
}

export function nextCustomStepKey() {
  customStepSeq += 1;
  return `step-${customStepSeq}`;
}

export function resetDispatchModalState() {
  pendingFiles = [];
  draftGoal = "";
  appliedPrefill = "";
  draftTitle = "";
  draftSummarizeBy = "";
  draftSummarizePrompt = "";
  draftSummarizeWorkspace = "";
  draftQuickTargets = null;
  draftThinkingLevel = "";
  draftModel = "";
  draftWorkspace = "";
  draftQuickWorkspaceBySelection.clear();
  lastQuickSelectionKey = "";
  draftCoordinatorEnabled = false;
  draftCoordinatorMaxRounds = 8;
  draftCoordinatorMaxSubtasks = 12;
  draftCoordinatorAllowedAgents = [];
  draftCoordinatorWakeOnProgress = false;
  customStepSeq = 1;
  customSteps = null;
}

function renderDispatchOption(agent, preselect, { devices = [], tasks = [] } = {}) {
  const avail = resolveAgentAvailability(agent, { devices, tasks });
  const searchBlob = [
    agent.name,
    agent.id,
    agent.worker_key,
    agent.device_id,
    agent.device_name,
    agent.default_model,
    agent.detected_model,
    agent.default_thinking,
    agent.summary,
    avail.label,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const sub = agent.summary || agent.worker_key || agentSourceLabel(agent);
  const blocked = !avail.canDispatch;
  const checked = !blocked && preselect.has(agent.id);
  const waitHint = avail.canDispatch && !avail.canStartNow && avail.waitReason ? avail.waitReason : "";
  const statusToneClass = `is-${avail.tone}`;
  const firstLimit = avail.primaryRestriction;

  return `
    <label
      class="card dispatch-option ${blocked ? "is-blocked" : ""}"
      data-dispatch-item
      data-search-text="${escapeHtml(searchBlob)}"
      data-agent-status="${escapeHtml(avail.code)}"
    >
      <input type="checkbox" name="targets" value="${escapeHtml(agent.id)}" ${checked ? "checked" : ""} ${blocked ? "disabled" : ""} style="margin-top:3px" />
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:6px;flex-wrap:wrap;align-items:center">
          ${agentAvatar(agent, { size: "sm", status: avail.avatarStatus, title: avail.label })}
          <span style="font-weight:600;font-size:13px" class="truncate">${escapeHtml(agent.name)}</span>
          ${agent.role === "leader" ? `<span class="pill pill-primary" style="font-size:10px;padding:1px 6px">${tr("总管", "Leader")}</span>` : ""}
          ${isScriptAgent(agent) ? `<span class="pill" style="font-size:10px;padding:1px 6px">${tr("快捷命令", "Quick Command")}</span>` : ""}
        </div>
        <div class="dispatch-option-status ${escapeHtml(statusToneClass)}">
          ${uiIcon(avail.statusIcon, 11)}
          <span>${escapeHtml(avail.label)}</span>
          ${waitHint ? `<span class="muted">· ${escapeHtml(waitHint)}</span>` : ""}
        </div>
        <div class="muted truncate" style="font-size:11px;margin-top:2px">${escapeHtml(sub)}</div>
        ${
          firstLimit
            ? `<div class="agent-limit-note ${firstLimit.severity === "danger" ? "is-danger" : "is-warning"} truncate" style="margin-top:3px;font-size:10.5px" title="${escapeHtml(firstLimit.title || firstLimit.text)}">${uiIcon("alert", 11)} <span>${firstLimit.kind === "constraint_blocking" ? tr("受限不可派单：", "Blocked: ") : ""}${escapeHtml(firstLimit.text)}</span></div>`
            : ""
        }
      </div>
    </label>
  `;
}

function resolveTargetsWorkspacePolicy(agents, selectedTargets, { currentValue = "", hintContext = "quick" } = {}) {
  const selectedIds = [...selectedTargets];
  const selectedAgents = selectedIds.map((id) => agents.find((a) => a.id === id)).filter(Boolean);
  const missingAgentIds = selectedIds.filter((id) => !agents.some((a) => a.id === id));
  return resolveWorkspaceFieldPolicy(selectedAgents, {
    currentValue,
    missingAgentIds,
    hintContext,
  });
}

function renderQuickWorkspaceField(agents, selectedTargets, { hintContext = "quick" } = {}) {
  const policy = resolveTargetsWorkspacePolicy(agents, new Set(selectedTargets), {
    currentValue: draftWorkspace,
    hintContext,
  });
  // 自动解析或不可用时保持 draftWorkspace 为空，避免把一台机器的唯一目录名写入共享参数。
  if (policy.automatic || policy.blocked || policy.mode === "hidden") {
    draftWorkspace = "";
  } else if (draftWorkspace && !policy.workspaces.includes(draftWorkspace)) {
    draftWorkspace = "";
  }
  const rendered = renderWorkspaceFieldContent({
    policy,
    value: draftWorkspace,
    selectId: "dispatch-workspace-select",
    name: "workspace",
  });
  return { ...rendered, policy };
}

function renderQuickSummarizeWorkspaceField(agents, sumById) {
  const sumId = String(sumById || "").trim();
  if (!sumId) {
    draftSummarizeWorkspace = "";
    return { visible: false, html: "" };
  }
  const sumAgent = agents.find((a) => a.id === sumId) || null;
  const policy = resolveWorkspaceFieldPolicy(sumAgent ? [sumAgent] : [], {
    currentValue: draftSummarizeWorkspace,
    missingAgentIds: sumAgent ? [] : [sumId],
    hintContext: "summarize",
  });
  if (policy.automatic || policy.blocked || policy.mode === "hidden") {
    draftSummarizeWorkspace = "";
  } else if (draftSummarizeWorkspace && !policy.workspaces.includes(draftSummarizeWorkspace)) {
    draftSummarizeWorkspace = "";
  }
  return renderWorkspaceFieldContent({
    policy,
    value: draftSummarizeWorkspace,
    selectId: "dispatch-summarize-workspace-select",
    name: "summarize_workspace",
    label: policy.required
      ? tr("收尾工作区（必选）", "Summary workspace (required)")
      : tr("收尾工作区（可选）", "Summary workspace (optional)"),
  });
}

function renderQuickThinkingField(singleAgent, activeModel) {
  const thinkingState = resolveThinkingControlState(singleAgent, activeModel);
  const selState = resolveThinkingSelectionState({
    agent: singleAgent,
    model: activeModel,
    value: draftThinkingLevel,
    state: thinkingState,
  });
  let warningText = "";
  if (draftThinkingLevel && !selState.valid) {
    warningText = selState.warning;
    draftThinkingLevel = "";
  }
  if (!thinkingState.visible && !warningText) draftThinkingLevel = "";
  return {
    visible: Boolean(thinkingState.visible || warningText),
    html: `
      <label for="dispatch-thinking-select" style="font-weight:550;color:var(--muted);font-size:12px">${tr("思考等级", "Thinking level")}</label>
      ${renderThinkingSelect({
        selectId: "dispatch-thinking-select",
        name: "thinking_level",
        value: selState.value,
        state: thinkingState,
        agent: singleAgent,
        model: activeModel,
        allowSavedExtended: selState.savedAllowed,
      })}
      ${warningText ? `<div data-thinking-warning class="muted" style="font-size:11px;color:var(--warning);margin-top:4px">${escapeHtml(warningText)}</div>` : thinkingState.suggested && thinkingState.hint ? `<div class="muted" style="font-size:11px;margin-top:4px">${escapeHtml(thinkingState.hint)}</div>` : ""}
    `,
  };
}

function renderQuickScriptInputsBox(singleAgent) {
  return renderScriptInputsFields(singleAgent);
}

function renderQuickModelThinkingRow(agents, selectedTargets) {
  const selectedIds = [...selectedTargets];
  const selectedCount = selectedIds.length;
  const singleAgent = selectedCount === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;

  if (selectedCount >= 2) {
    return `
      <div class="field" style="grid-column:1 / -1">
        <div class="muted dispatch-multi-model-hint">${tr("多选时各助手使用各自默认模型与思考等级", "When multiple agents are selected, each uses its own default model and thinking level.")}</div>
      </div>
    `;
  }
  if (isScriptAgent(singleAgent)) {
    return "";
  }

  const isSingleDevice = singleAgent?.kind === "device-worker";
  const hintModel = singleAgent
    ? (isSingleDevice ? agentConfiguredModel(singleAgent) : effectiveAgentModel(singleAgent))
    : "";
  const catalogEntries = singleAgent
    ? normalizeModelPickerEntries(Array.isArray(singleAgent.model_catalog) ? singleAgent.model_catalog : [])
    : [];
  const allowCustom = isAgentSuggestedCatalog(singleAgent);
  const modelHint = formatModelCatalogHint(singleAgent, draftModel.trim());
  const hintColor = modelHint.tone === "warning" ? "color:var(--warning);" : "";
  const modelPlaceholder = singleAgent ? agentDefaultModelOptionLabel(singleAgent) : tr("跟随默认", "Use default");
  const activeModel = draftModel.trim() || hintModel;
  const thinkingField = renderQuickThinkingField(singleAgent, activeModel);

  // 先选模型（左），再根据当前有效模型带出思考等级（右）。
  return `
    <div class="field">
      <label for="${catalogEntries.length && !allowCustom ? "dispatch-model-select" : "dispatch-model-input"}" style="font-weight:550;color:var(--muted);font-size:12px">${tr("模型（可选）", "Model (optional)")}</label>
      ${renderModelPicker({
        selectId: "dispatch-model-select",
        inputId: "dispatch-model-input",
        inputName: "model",
        value: draftModel,
        options: catalogEntries,
        emptyLabel: modelPlaceholder,
        allowCustom,
      })}
      <div id="dispatch-model-hint" class="muted ${modelHint.text ? "" : "hidden"}" style="font-size:11px;${hintColor}margin-top:4px">${escapeHtml(modelHint.text)}</div>
    </div>
    <div id="dispatch-thinking-box" class="field ${thinkingField.visible ? "" : "hidden"}">
      ${thinkingField.html}
    </div>
  `;
}

function renderAttachmentsDropzone() {
  return `
    <div class="field">
      <span>${tr("附件材料（可选，仅发送给你选中的接收方）", "Attachments (optional, sent only to selected recipients)")}</span>
      <div class="attachment-dropzone" id="dispatch-dropzone">
        <input type="file" id="dispatch-file-input" multiple class="hidden" />
        <div class="row-between" style="flex-wrap:wrap;gap:8px">
          <span class="muted" style="font-size:12px">${tr("拖拽文件到这里，或点击右侧选择本地文件", "Drag files here, or click to select local files")}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="dispatch-file-pick-btn">${tr("+ 选择文件", "+ Add Files")}</button>
        </div>
        <div id="dispatch-file-list" class="attachment-pending-list"></div>
      </div>
    </div>
  `;
}

function renderQuickCoordinatorBoxContent(agents, selectedTargets) {
  const selectedIds = [...selectedTargets];
  const singleTarget = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
  if (!isEligibleCoordinatorAgent(singleTarget)) {
    return { eligible: false, html: "" };
  }
  const subAgents = agents.filter((a) => a.id !== singleTarget.id && a.kind !== "controller");
  const allowedSet = new Set(draftCoordinatorAllowedAgents.filter((id) => id !== singleTarget.id));
  return {
    eligible: true,
    html: `
      <label class="row" style="gap:8px;cursor:pointer;font-size:12px;font-weight:600;align-items:flex-start">
        <input type="checkbox" name="coordinator_enabled" id="dispatch-coordinator-chk" value="1" ${draftCoordinatorEnabled ? "checked" : ""} style="margin-top:2px" />
        <span>
          <span>${tr("让总管自己拆分任务并等待结果", "Let this Leader split tasks and wait for results")}</span>
          <span class="muted dispatch-coord-explain">${
            draftCoordinatorEnabled
              ? tr("已开启自主分派：总管可向其他已启用助手派发子任务并共享附件，完成后自动汇总。", "Auto-coordination enabled: the Leader can delegate subtasks to other enabled agents, share attachments, and synthesize results.")
              : tr("未勾选时为直接交给它本人处理，不会自动拆分子任务或转交附件给其他助手。", "Unchecked: handled directly by this agent without splitting subtasks or forwarding attachments.")
          }</span>
        </span>
      </label>
      <div id="dispatch-coordinator-opts" class="stack-sm ${draftCoordinatorEnabled ? "" : "hidden"}" style="padding-top:4px">
        <div class="muted" style="font-size:12px">${
          Number(draftCoordinatorMaxRounds || 8) === 8 && Number(draftCoordinatorMaxSubtasks || 12) === 12 && allowedSet.size === 0 && !draftCoordinatorWakeOnProgress
            ? tr("已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起", "Default guardrails active: up to 8 rounds · 12 subtasks")
            : isEn()
              ? `Guardrails active: up to ${escapeHtml(draftCoordinatorMaxRounds || 8)} rounds · ${escapeHtml(draftCoordinatorMaxSubtasks || 12)} subtasks${draftCoordinatorWakeOnProgress ? " · progress wake" : ""}${allowedSet.size ? ` · limited to ${allowedSet.size} agent${allowedSet.size === 1 ? "" : "s"}` : ""}`
              : `已启用安全护栏：最多 ${escapeHtml(draftCoordinatorMaxRounds || 8)} 轮 · ${escapeHtml(draftCoordinatorMaxSubtasks || 12)} 个子任务${draftCoordinatorWakeOnProgress ? " · 进展提前唤醒" : ""}${allowedSet.size ? ` · 限定 ${allowedSet.size} 位助手` : ""}`
        }</div>
        <details class="adv-details" ${draftCoordinatorWakeOnProgress || Number(draftCoordinatorMaxRounds || 8) !== 8 || Number(draftCoordinatorMaxSubtasks || 12) !== 12 || allowedSet.size > 0 ? "open" : ""}>
          <summary>${tr("高级护栏与白名单（轮次上限 / 子任务上限 / 限定可调用助手）", "Guardrails & allowlist (max rounds / max subtasks / allowed agents)")}</summary>
          <div class="stack-sm" style="margin-top:8px">
            <div class="dispatch-grid-2">
              <label class="field">
                <span>${tr("最多自动唤醒轮次 (2-20)", "Max auto-wakeup rounds (2–20)")}</span>
                <input type="number" name="coordinator_max_rounds" id="dispatch-coord-max-rounds" min="2" max="20" value="${escapeHtml(draftCoordinatorMaxRounds)}" />
              </label>
              <label class="field">
                <span>${tr("累计子任务上限 (1-50)", "Max total subtasks (1–50)")}</span>
                <input type="number" name="coordinator_max_subtasks" id="dispatch-coord-max-subtasks" min="1" max="50" value="${escapeHtml(draftCoordinatorMaxSubtasks)}" />
              </label>
            </div>
            <label class="row" style="gap:8px;cursor:pointer;font-size:12px;align-items:flex-start">
              <input type="checkbox" name="coordinator_wake_on_progress" id="dispatch-coord-wake-on-progress" value="1" ${draftCoordinatorWakeOnProgress ? "checked" : ""} style="margin-top:2px" />
              <span>${tr("子任务上报实质进展时提前唤醒总管（同子任务最多 2 次，间隔 ≥ 5 分钟）", "Wake leader early on substantive subtask progress (max 2 wakes/subtask, ≥5 min interval)")}</span>
            </label>
            ${
              subAgents.length
                ? `<div class="field">
                    <span>${tr("限定总管可调用的助手（不勾选则允许调用全部已启用助手）", "Limit agents this Leader can delegate to (leave all unchecked to allow all enabled agents)")}</span>
                    <div class="step-agent-pills">
                      ${subAgents
                        .map((a) => {
                          const modelHint = effectiveAgentModel(a);
                          const thinkHint = modelHint && a.default_thinking ? `/${a.default_thinking}` : "";
                          const modelBadge = modelHint
                            ? `<span class="muted" style="font-size:11px"> · ${escapeHtml(modelHint + thinkHint)}</span>`
                            : "";
                          return `<label class="step-agent-pill">
                            <input type="checkbox" name="coordinator_allowed_agents" data-coord-allowed value="${escapeHtml(a.id)}" ${allowedSet.has(a.id) ? "checked" : ""} />
                            <span>${escapeHtml(agentDisplayName(a, a.id))}${modelBadge}</span>
                          </label>`;
                        })
                        .join("")}
                    </div>
                  </div>`
                : ""
            }
          </div>
        </details>
      </div>
    `,
  };
}

function renderQuickModeBody(agents, groups, selectedTargets, contextId, { devices = [], tasks = [], leaderHint = "" } = {}) {
  const defaultSum = draftSummarizeBy || "";
  const checkedCount = selectedTargets.size;
  const selectedIds = [...selectedTargets];
  const singleAgent = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
  const scriptBox = renderQuickScriptInputsBox(singleAgent);
  const coordBox = renderQuickCoordinatorBoxContent(agents, selectedTargets);
  const hintContext = contextId ? "quick_followup" : "quick";
  const nextSelKey = quickSelectionKey(selectedIds);
  if (draftQuickWorkspaceBySelection.has(nextSelKey)) {
    draftWorkspace = draftQuickWorkspaceBySelection.get(nextSelKey) || "";
  }
  lastQuickSelectionKey = nextSelKey;
  const wsField = renderQuickWorkspaceField(agents, selectedTargets, { hintContext });
  const openMoreModes = Boolean(
    !contextId &&
      (wsField.policy?.mode === "split_required" || (wsField.policy?.mode === "select_required" && wsField.policy?.hasExtraUnshared))
  );
  const sumWsField = renderQuickSummarizeWorkspaceField(agents, defaultSum);
  const hasAdvDraft = Boolean(draftModel.trim() || draftThinkingLevel.trim() || draftTitle.trim() || contextId);
  const submitLabel = !agents.length
    ? tr("立即发送", "Send Task")
    : scriptBox.isScript
      ? tr("立即运行", "Run Now")
      : tr("立即发送", "Send Task");

  return `
    <div id="dispatch-script-inputs-box" class="${scriptBox.isScript ? "" : "hidden"}">
      ${scriptBox.html}
    </div>

    <label id="dispatch-input-text-field" class="field ${scriptBox.isScript ? "hidden" : ""}">
      <span>${tr("目标说明 *", "Task Goal *")}</span>
      <textarea name="input_text" rows="4" placeholder="${escapeHtml(tr("写下你想完成的目标、要求或背景...", "Describe the goal, requirements, or context..."))}" ${scriptBox.isScript ? "" : "required"}>${escapeHtml(draftGoal)}</textarea>
    </label>

    <div class="field">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span>${tr("交给谁负责（可多选并行） *", "Assign to (select multiple to run in parallel) *")}</span>
        ${
          agents.length > 4
            ? `<input type="text" id="dispatch-agent-search" class="toolbar-search" style="max-width:240px" placeholder="${escapeHtml(tr("搜索助手、电脑或状态...", "Search agents, devices, or status..."))}" />`
            : ""
        }
      </div>
      ${leaderHint ? `<div class="dispatch-leader-hint" data-dispatch-leader-hint>${escapeHtml(leaderHint)}</div>` : ""}
      ${
        agents.length
          ? `<div class="stack-sm dispatch-options-scroll">
              ${groups
                .map(
                  (g) => `
                <div class="dispatch-group" data-dispatch-group>
                  <div class="dispatch-group-title">
                    ${g.device ? deviceAvatar(g.device, { size: "xs" }) : `<span class="avatar avatar-xs avatar-glyph">${uiIcon("sparkles", 10)}</span>`}
                    <span>${escapeHtml(g.title)}</span>
                    ${g.isLocal ? `<span class="pill pill-primary">${tr("本机", "Local")}</span>` : ""}
                    <span class="muted">(${g.items.length})</span>
                  </div>
                  <div class="dispatch-options-grid">
                    ${g.items.map((a) => renderDispatchOption(a, selectedTargets, { devices, tasks })).join("")}
                  </div>
                </div>
              `
                )
                .join("")}
              <div id="dispatch-search-empty" class="empty-box hidden" style="padding:16px">${tr("未找到匹配的助手", "No matching agents found")}</div>
            </div>`
          : `<div class="error-banner">${tr("暂无可用的助手，请先接入助手或恢复暂停中的助手。", "No available agents yet. Connect an agent or resume a paused one first.")}</div>`
      }
    </div>

    <div id="dispatch-workspace-box" class="field ${wsField.visible ? "" : "hidden"}">
      ${wsField.html}
    </div>

    ${renderAttachmentsDropzone()}

    <div id="dispatch-coordinator-box" class="summarize-box ${coordBox.eligible ? "" : "hidden"}">
      ${coordBox.html}
    </div>

    <div id="dispatch-summarize-box" class="summarize-box ${checkedCount >= 2 ? "" : "hidden"}">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span style="font-size:12px;font-weight:600">${
          isEn()
            ? `<span id="dispatch-selected-count">${checkedCount}</span> agents selected in parallel — auto-synthesize when done?`
            : `已选 <span id="dispatch-selected-count">${checkedCount}</span> 位助手并行处理 — 完成后是否自动汇总？`
        }</span>
      </div>
      <div class="dispatch-grid-2">
        <label class="field">
          <span>${tr("由谁汇总成一份最终总结", "Synthesize final report with")}</span>
          <select name="summarize_by" id="dispatch-summarize-select">
            <option value="" ${!defaultSum ? "selected" : ""}>${tr("各自单独回复，不自动汇总（默认）", "Reply separately, no auto-synthesis (default)")}</option>
            ${agents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}" ${defaultSum === a.id ? "selected" : ""}>${
                    isEn()
                      ? `Synthesize with "${escapeHtml(agentDisplayName(a, a.id))}"${a.role === "leader" ? " (Leader)" : ""}`
                      : `交给「${escapeHtml(agentDisplayName(a, a.id))}」汇总${a.role === "leader" ? "（总管）" : ""}`
                  }</option>`
              )
              .join("")}
          </select>
        </label>
        <label class="field">
          <span>${tr("汇总要求（可选）", "Synthesis instructions (optional)")}</span>
          <input type="text" name="summarize_prompt" value="${escapeHtml(draftSummarizePrompt)}" placeholder="${escapeHtml(tr("默认：对比去重后输出完整总结", "Default: compare, deduplicate, and produce one complete summary"))}" />
        </label>
      </div>
      <div id="dispatch-summarize-workspace-box" class="field ${sumWsField.visible ? "" : "hidden"}">
        ${sumWsField.html}
      </div>
    </div>

    <details class="adv-details" id="dispatch-advanced-details" ${hasAdvDraft ? "open" : ""}>
      <summary>${tr("高级选项（模型、思考等级、标题与优先级）", "Advanced options (model, thinking level, title & priority)")}</summary>
      <div class="stack-sm" style="margin-top:8px">
        <div id="dispatch-quick-opts" class="dispatch-quick-opts">
          ${renderQuickModelThinkingRow(agents, selectedTargets)}
        </div>
        <label class="field">
          <span>${tr("任务标题（可选，留空会自动截取正文）", "Task title (optional; auto-generated from goal if blank)")}</span>
          <input type="text" name="title" value="${escapeHtml(draftTitle)}" placeholder="${escapeHtml(tr("例如：帮我调研下周分享主题", "e.g. Research next week's presentation topic"))}" />
        </label>
        <div class="dispatch-grid-2">
          <label class="field">
            <span>${tr("关联记录编号（留空新建）", "Thread ID (leave blank for a new thread)")}</span>
            <input type="text" name="context_id" value="${escapeHtml(contextId)}" placeholder="${escapeHtml(tr("自动生成", "Auto-generated"))}" />
          </label>
          <label class="field">
            <span>${tr("优先级 (1-10)", "Priority (1–10)")}</span>
            <input type="number" name="priority" min="1" max="10" value="5" />
          </label>
        </div>
      </div>
    </details>

    ${
      !contextId
        ? `<details class="adv-details dispatch-more-modes" id="dispatch-more-modes" ${openMoreModes ? "open" : ""}>
            <summary>${tr("需要按顺序分步协作？", "Need a multi-step workflow?")}</summary>
            <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
              <button type="button" class="btn btn-sm btn-secondary" data-dispatch-mode="custom">${tr("多步协作", "Multi-Step Workflow")}</button>
              <span class="muted" style="font-size:12px">${tr("切换时会保留已填写的目标与附件。", "Your goal and attachments are preserved when switching.")}</span>
            </div>
          </details>`
        : ""
    }

    <div class="row-between" style="flex-wrap:wrap;gap:8px">
      <span class="muted" style="font-size:12px">${tr("直接发给 1 位时不会自动拆分；选多位时可按需指定汇总者。", "Sending to 1 agent runs directly; with multiple agents, you can optionally choose a synthesizer.")}</span>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>${submitLabel}</button>
    </div>
  `;
}

function renderCustomStepModelHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length >= 2) {
    return `<div class="muted dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px">${tr("多位并行将各自使用自身默认模型与思考等级", "Parallel agents each use their own default model and thinking level.")}</div>`;
  }
  if (stepAgents.length !== 1) return "";
  const targetAgent = agentMap.get(stepAgents[0]) || null;
  return renderAgentModelThinkingPair({
    agent: targetAgent,
    modelValue: st?.model || "",
    thinkingValue: st?.thinking_level || "",
    selectId: `custom-step-${idx}-model-select`,
    inputId: `custom-step-${idx}-model-input`,
    inputName: `custom_step_${idx}_model`,
    thinkingBoxId: `custom-step-${idx}-thinking-box`,
    thinkingSelectId: `custom-step-${idx}-thinking`,
    thinkingName: `custom_step_${idx}_thinking`,
    warnId: `custom-step-${idx}-model-warn`,
  });
}

function renderCustomStepWorkspaceHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  const validAgents = stepAgents.map((id) => agentMap.get(id)).filter(Boolean);
  const missingAgentIds = stepAgents.filter((id) => !agentMap.has(id));
  const policy = resolveWorkspaceFieldPolicy(validAgents, {
    currentValue: st?.workspace || "",
    missingAgentIds,
    hintContext: "step",
  });
  const rendered = renderWorkspaceFieldContent({
    policy,
    value: st?.workspace || "",
    selectId: `custom-step-${idx}-workspace-select`,
    name: `custom_step_${idx}_workspace`,
    extraAttrs: `data-custom-step-workspace="${idx}"`,
  });
  return rendered.visible ? rendered.html : "";
}

function renderCustomModeBody(agents, { devices = [], tasks = [] } = {}) {
  const stepsList = ensureCustomSteps();
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  return `
    <label class="field">
      <span>${tr("1. 写下协作总目标 *", "1. Overall workflow goal *")}</span>
      <textarea name="goal_text" rows="3" placeholder="${escapeHtml(tr("描述最终要达成的目标，各步骤会围绕这个总目标接力推进...", "Describe the final goal; each step will build toward it in sequence..."))}" required>${escapeHtml(draftGoal)}</textarea>
    </label>

    ${renderAttachmentsDropzone()}

    <div class="field">
      <div class="row-between" style="flex-wrap:wrap;gap:6px">
        <span>${tr("2. 编排协作步骤（每步选 1 位串行接力，选多位并行处理）", "2. Arrange steps (pick 1 agent for handoff, or multiple to run in parallel)")}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-add-custom-step">${tr("+ 添加下一步", "+ Add Step")}</button>
      </div>
      <div class="stack-sm">
        ${stepsList
          .map((st, idx) => {
            const selectedSet = new Set(st.agents || []);
            return `
              <div class="step-editor-card">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="flex:1;min-width:180px">
                    <span class="pill ${selectedSet.size > 1 ? "pill-primary" : ""}" data-custom-step-badge="${idx}">${isEn() ? `Step ${idx + 1}` : `第 ${idx + 1} 步`}</span>
                    <input type="text" data-custom-step-name="${idx}" value="${escapeHtml(st.name)}" placeholder="${escapeHtml(tr("步骤名称，如：搜集资料 / 写初稿 / 汇总", "Step name, e.g. Research / Draft / Synthesize"))}" style="max-width:240px" required />
                  </div>
                  <div class="row" style="gap:8px">
                    <label class="row" style="font-size:12px;cursor:pointer;gap:4px">
                      <input type="checkbox" data-custom-step-confirm="${idx}" ${st.confirm_after ? "checked" : ""} />
                      <span>${tr("完成后等我确认", "Wait for my approval")}</span>
                    </label>
                    ${
                      stepsList.length > 1
                        ? `<button type="button" class="btn btn-ghost btn-sm" data-move-custom-step-up="${idx}" title="${escapeHtml(tr("上移此步", "Move step up"))}" aria-label="${escapeHtml(tr("上移此步", "Move step up"))}" ${idx === 0 ? "disabled" : ""}>↑</button>
                           <button type="button" class="btn btn-ghost btn-sm" data-move-custom-step-down="${idx}" title="${escapeHtml(tr("下移此步", "Move step down"))}" aria-label="${escapeHtml(tr("下移此步", "Move step down"))}" ${idx === stepsList.length - 1 ? "disabled" : ""}>↓</button>
                           <button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-remove-custom-step="${idx}">${tr("移除", "Remove")}</button>`
                        : ""
                    }
                  </div>
                </div>
                ${renderAgentPills({
                  agents,
                  devices,
                  tasks,
                  showStatus: true,
                  selectedIds: st.agents || [],
                  dataAttr: "data-custom-step-agent",
                  dataValue: idx,
                })}
                <div data-custom-step-workspace-slot="${idx}">
                  ${renderCustomStepWorkspaceHtml(idx, st, agentMap)}
                </div>
                <div data-custom-step-model-slot="${idx}">
                  ${renderCustomStepModelHtml(idx, st, agentMap)}
                </div>
                <input type="text" data-custom-step-instr="${idx}" value="${escapeHtml(st.instruction || "")}" placeholder="${escapeHtml(tr("这一步具体要做什么（可选，留空自动继承总目标或上一步结果）", "Instructions for this step (optional; inherits the overall goal or previous output if blank)"))}" />
              </div>
            `;
          })
          .join("")}
      </div>
    </div>

    <div class="row-between" style="flex-wrap:wrap;gap:10px">
      <span class="muted" style="font-size:12px">${tr("上一步完整结果与附件会自动交给下一步。", "Each step's full output and attachments pass automatically to the next.")}</span>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>${tr("开始多步协作", "Start Workflow")}</button>
    </div>
  `;
}

export function renderDispatchModal(root, refreshFn) {
  if (!store.showDispatchModal) {
    root.innerHTML = "";
    return;
  }

  if (store.dispatchGoalPrefill && store.dispatchGoalPrefill !== appliedPrefill) {
    draftGoal = store.dispatchGoalPrefill;
    appliedPrefill = store.dispatchGoalPrefill;
  }

  const agents = sortAgentsForDisplay((store.state?.agents || []).filter((a) => a.enabled));
  const devices = store.state?.devices || [];
  const tasks = store.state?.tasks || [];
  const groups = groupAgentsByDevice(agents, devices);
  const explicitPreselect = Array.isArray(store.dispatchPreselect)
    ? store.dispatchPreselect.filter((id) => agents.some((a) => a.id === id))
    : [];
  const contextId = store.dispatchContextId || "";
  const mode = !contextId && store.dispatchMode === "custom" ? "custom" : "quick";

  const selectedTargets = draftQuickTargets ?? new Set(explicitPreselect);
  const leaderHint = !contextId && !selectedTargets.size ? dispatchLeaderHint(agents, { devices, tasks }) : "";

  root.innerHTML = `
    <div class="modal-backdrop" data-dispatch-backdrop>
      <div class="modal-card dispatch-modal-card">
        <div class="row-between" style="margin-bottom:12px">
          <h2 style="margin:0;font-size:18px">${contextId ? tr("在当前记录继续发一次任务", "Send Follow-up Task in This Thread") : tr("发起新任务", "New Task")}</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="dispatch-close">${tr("关闭", "Close")}</button>
        </div>

        ${
          !contextId && mode === "custom"
            ? `<div class="stack-sm" style="margin-bottom:14px">
                <div class="filter-bar">
                  <button type="button" class="filter-chip" data-dispatch-mode="quick">${tr("返回直接发任务", "Back to Direct Task")}</button>
                  <button type="button" class="filter-chip active" data-dispatch-mode="custom">${tr("多步协作", "Multi-Step Workflow")}</button>
                </div>
                <div class="muted" style="font-size:12px">${escapeHtml(tr(
                  "按需要自由增删与排序协作步骤，上一步完整结果与附件会自动交给下一步，关键步骤可停下等你确认。",
                  "Add, remove, or reorder steps freely—each step's full output and attachments pass automatically to the next, with optional approval checkpoints."
                ))}</div>
              </div>`
            : ""
        }

        <form id="dispatch-form" class="stack-md">
          ${
            mode === "custom"
              ? renderCustomModeBody(agents, { devices, tasks })
              : renderQuickModeBody(agents, groups, selectedTargets, contextId, { devices, tasks, leaderHint })
          }
        </form>
      </div>
    </div>
  `;

  const closeModal = () => {
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchMode: "quick", dispatchPreselect: [], dispatchContextId: "", dispatchGoalPrefill: "" });
  };

  bindBackdropClose(root.querySelector("[data-dispatch-backdrop]"), closeModal);
  root.querySelector("#dispatch-close")?.addEventListener("click", closeModal);

  const syncCustomStepInputs = () => {
    const stepsList = ensureCustomSteps();
    root.querySelectorAll("[data-custom-step-name]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-name"));
      if (stepsList[i]) stepsList[i].name = el.value;
    });
    root.querySelectorAll("[data-custom-step-instr]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-instr"));
      if (stepsList[i]) stepsList[i].instruction = el.value;
    });
    root.querySelectorAll("[data-custom-step-confirm]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-confirm"));
      if (stepsList[i]) stepsList[i].confirm_after = el.checked;
    });
    stepsList.forEach((st, i) => {
      const chks = root.querySelectorAll(`[data-custom-step-agent="${i}"]:checked`);
      if (chks.length || root.querySelector(`[data-custom-step-agent="${i}"]`)) {
        st.agents = Array.from(chks).map((c) => c.value);
      }
      const mEl = root.querySelector(`#custom-step-${i}-model-select`) || root.querySelector(`#custom-step-${i}-model-input`);
      if (mEl) st.model = String(mEl.value || "").trim();
      const tEl = root.querySelector(`#custom-step-${i}-thinking`);
      if (tEl && !tEl.disabled) st.thinking_level = String(tEl.value || "").trim();
      const wsEl = root.querySelector(`#custom-step-${i}-workspace-select`);
      if (wsEl) st.workspace = String(wsEl.value || "").trim();
    });
  };

  const syncAllDrafts = () => {
    const goalEl = root.querySelector('textarea[name="input_text"], textarea[name="goal_text"]');
    if (goalEl) draftGoal = goalEl.value;
    const titleEl = root.querySelector('input[name="title"]');
    if (titleEl) draftTitle = titleEl.value;
    const sumSel = root.querySelector("#dispatch-summarize-select");
    if (sumSel) draftSummarizeBy = sumSel.value;
    const sumPrompt = root.querySelector('input[name="summarize_prompt"]');
    if (sumPrompt) draftSummarizePrompt = sumPrompt.value;
    if (root.querySelector('input[name="targets"]')) {
      draftQuickTargets = new Set(
        Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value)
      );
    }
    const coordChk = root.querySelector("#dispatch-coordinator-chk");
    if (coordChk) draftCoordinatorEnabled = Boolean(coordChk.checked);
    const coordRounds = root.querySelector("#dispatch-coord-max-rounds");
    if (coordRounds) draftCoordinatorMaxRounds = Number(coordRounds.value || 8);
    const coordSubtasks = root.querySelector("#dispatch-coord-max-subtasks");
    if (coordSubtasks) draftCoordinatorMaxSubtasks = Number(coordSubtasks.value || 12);
    if (root.querySelector("[data-coord-allowed]")) {
      draftCoordinatorAllowedAgents = Array.from(root.querySelectorAll("[data-coord-allowed]:checked")).map((el) => el.value);
    }
    const modelEl = root.querySelector("#dispatch-model-select") || root.querySelector("#dispatch-model-input");
    if (modelEl) draftModel = modelEl.value;
    const thinkingEl = root.querySelector('select[name="thinking_level"]');
    if (thinkingEl && !thinkingEl.disabled) draftThinkingLevel = thinkingEl.value;
    const wsEl = root.querySelector("#dispatch-workspace-select");
    if (wsEl) {
      draftWorkspace = String(wsEl.value || "").trim();
      if (lastQuickSelectionKey) {
        draftQuickWorkspaceBySelection.set(lastQuickSelectionKey, draftWorkspace);
      }
    }
    const sumWsEl = root.querySelector("#dispatch-summarize-workspace-select");
    if (sumWsEl) draftSummarizeWorkspace = sumWsEl.value;
    if (root.querySelector("[data-custom-step-name]")) {
      syncCustomStepInputs();
    }
  };

  root.querySelectorAll("[data-dispatch-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      setState({ dispatchMode: btn.getAttribute("data-dispatch-mode") || "quick" });
    });
  });

  // 附件拖拽与选择（三模式通用）
  const fileListEl = root.querySelector("#dispatch-file-list");
  const fileInputEl = root.querySelector("#dispatch-file-input");
  const dropzoneEl = root.querySelector("#dispatch-dropzone");
  const renderPendingFiles = () => {
    bindPendingFileList(fileListEl, () => pendingFiles, { attrName: "data-remove-dispatch-file" });
  };
  renderPendingFiles();

  root.querySelector("#dispatch-file-pick-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    fileInputEl?.click();
  });
  dropzoneEl?.addEventListener("click", (e) => {
    if (e.target.closest("button") || e.target.closest("input")) return;
    fileInputEl?.click();
  });
  fileInputEl?.addEventListener("change", () => {
    appendPendingFiles(pendingFiles, fileInputEl.files);
    fileInputEl.value = "";
    renderPendingFiles();
  });
  dropzoneEl?.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzoneEl.classList.add("is-dragover");
  });
  dropzoneEl?.addEventListener("dragleave", () => {
    dropzoneEl.classList.remove("is-dragover");
  });
  dropzoneEl?.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzoneEl.classList.remove("is-dragover");
    appendPendingFiles(pendingFiles, e.dataTransfer?.files);
    renderPendingFiles();
  });

  // 模式 1（直接发任务）：原地搜索过滤 + 动态多选自动汇总开关
  const searchEl = root.querySelector("#dispatch-agent-search");
  searchEl?.addEventListener("input", (e) => {
    const q = String(e.target.value || "").trim().toLowerCase();
    let visibleCount = 0;
    root.querySelectorAll("[data-dispatch-group]").forEach((grp) => {
      let grpVisible = 0;
      grp.querySelectorAll("[data-dispatch-item]").forEach((item) => {
        const hay = item.getAttribute("data-search-text") || "";
        const matched = !q || hay.includes(q);
        item.classList.toggle("hidden", !matched);
        if (matched) {
          grpVisible++;
          visibleCount++;
        }
      });
      grp.classList.toggle("hidden", grpVisible === 0);
    });
    root.querySelector("#dispatch-search-empty")?.classList.toggle("hidden", visibleCount > 0);
  });

  const bindQuickThinkingEvent = () => {
    root.querySelector("#dispatch-thinking-select")?.addEventListener("change", (e) => {
      const nextVal = String(e.target.value || "").trim();
      if (nextVal === SAVED_THINKING_CONFLICT_VALUE) return;
      draftThinkingLevel = nextVal;
      root.querySelector("#dispatch-thinking-box [data-thinking-warning]")?.remove?.();
    });
  };

  const bindQuickModelThinkingEvents = () => {
    const syncModelPairing = (rawVal) => {
      draftModel = String(rawVal ?? "");
      const selectedIds = Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value);
      const single = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
      const hintEl = root.querySelector("#dispatch-model-hint");
      if (hintEl) {
        const hint = formatModelCatalogHint(single, draftModel.trim());
        hintEl.textContent = hint.text;
        if (hintEl.style) hintEl.style.color = hint.tone === "warning" ? "var(--warning)" : "";
        hintEl.classList.toggle("hidden", !hint.text);
      }
      const thinkingBox = root.querySelector("#dispatch-thinking-box");
      if (thinkingBox) {
        const fallbackModel = single
          ? (single.kind === "device-worker" ? agentConfiguredModel(single) : effectiveAgentModel(single))
          : "";
        const activeModel = draftModel.trim() || fallbackModel;
        const nextField = renderQuickThinkingField(single, activeModel);
        thinkingBox.classList?.toggle("hidden", !nextField.visible);
        thinkingBox.innerHTML = nextField.html;
        bindQuickThinkingEvent();
      }
    };
    bindModelPicker({
      root,
      selectId: "dispatch-model-select",
      inputId: "dispatch-model-input",
      onChange: syncModelPairing,
    });
    bindQuickThinkingEvent();
  };
  bindQuickModelThinkingEvents();

  const bindQuickWorkspaceEvent = () => {
    root.querySelector("#dispatch-workspace-select")?.addEventListener("change", (e) => {
      draftWorkspace = String(e.target.value || "").trim();
      if (lastQuickSelectionKey) {
        draftQuickWorkspaceBySelection.set(lastQuickSelectionKey, draftWorkspace);
      }
    });
  };
  bindQuickWorkspaceEvent();

  const bindQuickSummarizeWorkspaceEvent = () => {
    root.querySelector("#dispatch-summarize-workspace-select")?.addEventListener("change", (e) => {
      draftSummarizeWorkspace = e.target.value;
    });
  };
  bindQuickSummarizeWorkspaceEvent();

  const syncQuickSummarizeWorkspaceBox = () => {
    const sumWsBox = root.querySelector("#dispatch-summarize-workspace-box");
    if (!sumWsBox) return;
    const nextSumWs = renderQuickSummarizeWorkspaceField(agents, draftSummarizeBy);
    sumWsBox.classList.toggle("hidden", !nextSumWs.visible);
    sumWsBox.innerHTML = nextSumWs.html;
    bindQuickSummarizeWorkspaceEvent();
  };

  root.querySelector("#dispatch-summarize-select")?.addEventListener("change", (e) => {
    const prevSum = draftSummarizeBy;
    draftSummarizeBy = String(e.target.value || "").trim();
    if (!draftSummarizeBy || draftSummarizeBy !== prevSum) {
      draftSummarizeWorkspace = "";
    }
    syncQuickSummarizeWorkspaceBox();
  });

  const bindQuickCoordinatorEvents = () => {
    const chk = root.querySelector("#dispatch-coordinator-chk");
    const opts = root.querySelector("#dispatch-coordinator-opts");
    const explainEl = root.querySelector(".dispatch-coord-explain");
    chk?.addEventListener("change", () => {
      draftCoordinatorEnabled = Boolean(chk.checked);
      opts?.classList?.toggle("hidden", !draftCoordinatorEnabled);
      if (explainEl) {
        explainEl.textContent = draftCoordinatorEnabled
          ? tr("已开启自主分派：总管可向其他已启用助手派发子任务并共享附件，完成后自动汇总。", "Auto-coordination enabled: the Leader can delegate subtasks to other enabled agents, share attachments, and synthesize results.")
          : tr("未勾选时为直接交给它本人处理，不会自动拆分子任务或转交附件给其他助手。", "Unchecked: handled directly by this agent without splitting subtasks or forwarding attachments.");
      }
    });
    root.querySelector("#dispatch-coord-max-rounds")?.addEventListener("input", (e) => {
      draftCoordinatorMaxRounds = e.target.value;
    });
    root.querySelector("#dispatch-coord-max-subtasks")?.addEventListener("input", (e) => {
      draftCoordinatorMaxSubtasks = e.target.value;
    });
    root.querySelector("#dispatch-coord-wake-on-progress")?.addEventListener("change", (e) => {
      draftCoordinatorWakeOnProgress = Boolean(e.target.checked);
    });
    root.querySelectorAll("[data-coord-allowed]").forEach((el) => {
      el.addEventListener("change", () => {
        draftCoordinatorAllowedAgents = Array.from(root.querySelectorAll("[data-coord-allowed]:checked")).map((c) => c.value);
      });
    });
  };
  bindQuickCoordinatorEvents();

  const syncQuickSummarizeBox = () => {
    const checkedIds = Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value);
    const checked = checkedIds.length;
    draftQuickTargets = new Set(checkedIds);
    const box = root.querySelector("#dispatch-summarize-box");
    const cntEl = root.querySelector("#dispatch-selected-count");
    if (cntEl) cntEl.textContent = String(checked);
    if (box) box.classList.toggle("hidden", checked < 2);

    const coordBoxEl = root.querySelector("#dispatch-coordinator-box");
    if (coordBoxEl) {
      const nextCoord = renderQuickCoordinatorBoxContent(agents, draftQuickTargets);
      if (!nextCoord.eligible) draftCoordinatorEnabled = false;
      coordBoxEl.classList.toggle("hidden", !nextCoord.eligible);
      coordBoxEl.innerHTML = nextCoord.html;
      bindQuickCoordinatorEvents();
    }

    const modelEl = root.querySelector("#dispatch-model-select") || root.querySelector("#dispatch-model-input");
    if (modelEl) draftModel = modelEl.value;
    const thinkingEl = root.querySelector("#dispatch-thinking-select");
    if (thinkingEl && !thinkingEl.disabled) draftThinkingLevel = thinkingEl.value;

    const singleAfter = checked === 1 ? agents.find((a) => a.id === checkedIds[0]) || null : null;
    const scriptBoxAfter = renderQuickScriptInputsBox(singleAfter);
    const scriptEl = root.querySelector("#dispatch-script-inputs-box");
    if (scriptEl) {
      scriptEl.classList.toggle("hidden", !scriptBoxAfter.isScript);
      scriptEl.innerHTML = scriptBoxAfter.html;
    }
    const textFieldEl = root.querySelector("#dispatch-input-text-field");
    if (textFieldEl) {
      textFieldEl.classList.toggle("hidden", scriptBoxAfter.isScript);
      const ta = textFieldEl.querySelector("textarea");
      if (ta) ta.required = !scriptBoxAfter.isScript;
    }
    const submitBtnEl = root.querySelector("#dispatch-submit-btn");
    if (submitBtnEl) submitBtnEl.textContent = scriptBoxAfter.isScript ? tr("立即运行", "Run Now") : tr("立即发送", "Send Task");

    const optsBox = root.querySelector("#dispatch-quick-opts");
    if (optsBox) {
      optsBox.innerHTML = renderQuickModelThinkingRow(agents, draftQuickTargets);
      bindQuickModelThinkingEvents();
    }

    const prevSelKey = lastQuickSelectionKey;
    const prevWsEl = root.querySelector("#dispatch-workspace-select");
    const prevWsVal = prevWsEl ? String(prevWsEl.value || "").trim() : draftWorkspace;
    if (prevWsEl && prevSelKey) {
      draftQuickWorkspaceBySelection.set(prevSelKey, prevWsVal);
    }
    const nextSelKey = quickSelectionKey(checkedIds);
    // 临时多选其他助手再取消后，按选择集合精确恢复原目录；仅在扩展勾选集合时尝试沿用当前仍有效的目录。
    if (draftQuickWorkspaceBySelection.has(nextSelKey)) {
      draftWorkspace = draftQuickWorkspaceBySelection.get(nextSelKey) || "";
    } else if (isSelectionSuperset(prevSelKey, checkedIds)) {
      draftWorkspace = prevWsVal;
    } else {
      draftWorkspace = "";
    }
    lastQuickSelectionKey = nextSelKey;
    const wsBox = root.querySelector("#dispatch-workspace-box");
    const hintContext = contextId ? "quick_followup" : "quick";
    if (wsBox) {
      const nextWs = renderQuickWorkspaceField(agents, draftQuickTargets, { hintContext });
      wsBox.classList.toggle("hidden", !nextWs.visible);
      wsBox.innerHTML = nextWs.html;
      bindQuickWorkspaceEvent();
      const moreModesEl = root.querySelector("#dispatch-more-modes");
      if (
        moreModesEl &&
        (nextWs.policy?.mode === "split_required" || (nextWs.policy?.mode === "select_required" && nextWs.policy?.hasExtraUnshared))
      ) {
        moreModesEl.open = true;
        moreModesEl.setAttribute?.("open", "");
      }
    }
    syncQuickSummarizeWorkspaceBox();
  };
  root.querySelectorAll('input[name="targets"]').forEach((chk) => {
    chk.addEventListener("change", syncQuickSummarizeBox);
  });

  // 多步协作步骤事件
  const customAgentMap = new Map(agents.map((a) => [a.id, a]));
  const bindOneCustomStepModel = (idx) => {
    const stepsList = ensureCustomSteps();
    const st = stepsList[idx];
    if (!st || (st.agents || []).length !== 1) return;
    const targetAgent = customAgentMap.get(st.agents[0]) || null;
    bindAgentModelThinkingPair({
      root,
      agent: targetAgent,
      selectId: `custom-step-${idx}-model-select`,
      inputId: `custom-step-${idx}-model-input`,
      thinkingBoxId: `custom-step-${idx}-thinking-box`,
      thinkingSelectId: `custom-step-${idx}-thinking`,
      thinkingName: `custom_step_${idx}_thinking`,
      warnId: `custom-step-${idx}-model-warn`,
      initialThinking: st.thinking_level || "",
      onModelChange: (m) => {
        if (stepsList[idx]) stepsList[idx].model = m;
      },
      onThinkingChange: (lv) => {
        if (stepsList[idx]) stepsList[idx].thinking_level = lv;
      },
    });
  };

  const bindOneCustomStepWorkspace = (idx) => {
    const stepsList = ensureCustomSteps();
    root.querySelector(`#custom-step-${idx}-workspace-select`)?.addEventListener("change", (e) => {
      if (stepsList[idx]) stepsList[idx].workspace = String(e.target.value || "").trim();
    });
  };

  if (mode === "custom") {
    const stepsList = ensureCustomSteps();
    stepsList.forEach((_, idx) => {
      bindOneCustomStepModel(idx);
      bindOneCustomStepWorkspace(idx);
    });
    root.querySelectorAll("[data-custom-step-agent]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.getAttribute("data-custom-step-agent"));
        if (!stepsList[idx]) return;
        const prevAgents = [...(stepsList[idx].agents || [])];
        const checked = Array.from(root.querySelectorAll(`[data-custom-step-agent="${idx}"]:checked`)).map((el) => el.value);
        const nextAgents = [...new Set(checked)];
        stepsList[idx].agents = nextAgents;
        if (nextAgents.length !== 1 || (prevAgents.length === 1 && prevAgents[0] !== nextAgents[0])) {
          stepsList[idx].model = "";
          stepsList[idx].thinking_level = "";
        }
        const nextPolicy = resolveWorkspaceFieldPolicy(
          nextAgents.map((id) => customAgentMap.get(id)).filter(Boolean),
          {
            currentValue: stepsList[idx].workspace || "",
            missingAgentIds: nextAgents.filter((id) => !customAgentMap.has(id)),
            hintContext: "step",
          }
        );
        if (
          !nextAgents.length ||
          (nextPolicy.mode !== "preserved_unknown" &&
            (nextPolicy.automatic ||
              nextPolicy.blocked ||
              nextPolicy.mode === "hidden" ||
              (stepsList[idx].workspace && !nextPolicy.workspaces.includes(stepsList[idx].workspace))))
        ) {
          stepsList[idx].workspace = "";
        }
        const badgeEl = root.querySelector(`[data-custom-step-badge="${idx}"]`);
        if (badgeEl) badgeEl.classList?.toggle?.("pill-primary", nextAgents.length > 1);
        const wsSlot = root.querySelector(`[data-custom-step-workspace-slot="${idx}"]`);
        if (wsSlot) {
          wsSlot.innerHTML = renderCustomStepWorkspaceHtml(idx, stepsList[idx], customAgentMap);
          bindOneCustomStepWorkspace(idx);
        }
        const slot = root.querySelector(`[data-custom-step-model-slot="${idx}"]`);
        if (slot) {
          slot.innerHTML = renderCustomStepModelHtml(idx, stepsList[idx], customAgentMap);
          bindOneCustomStepModel(idx);
        }
      });
    });
  }

  root.querySelector("#btn-add-custom-step")?.addEventListener("click", () => {
    syncAllDrafts();
    const stepsList = ensureCustomSteps();
    const n = stepsList.length + 1;
    stepsList.push({ key: nextCustomStepKey(), name: defaultCustomStepName(n), agents: [], instruction: "", confirm_after: false, model: "", thinking_level: "", workspace: "" });
    renderDispatchModal(root, refreshFn);
  });

  root.querySelectorAll("[data-move-custom-step-up]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      const stepsList = ensureCustomSteps();
      const i = Number(btn.getAttribute("data-move-custom-step-up"));
      if (Number.isInteger(i) && i > 0 && i < stepsList.length) {
        const tmp = stepsList[i - 1];
        stepsList[i - 1] = stepsList[i];
        stepsList[i] = tmp;
        renderDispatchModal(root, refreshFn);
      }
    });
  });

  root.querySelectorAll("[data-move-custom-step-down]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      const stepsList = ensureCustomSteps();
      const i = Number(btn.getAttribute("data-move-custom-step-down"));
      if (Number.isInteger(i) && i >= 0 && i < stepsList.length - 1) {
        const tmp = stepsList[i + 1];
        stepsList[i + 1] = stepsList[i];
        stepsList[i] = tmp;
        renderDispatchModal(root, refreshFn);
      }
    });
  });

  root.querySelectorAll("[data-remove-custom-step]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      const stepsList = ensureCustomSteps();
      const i = Number(btn.getAttribute("data-remove-custom-step"));
      if (stepsList.length > 1 && Number.isInteger(i)) {
        stepsList.splice(i, 1);
        renderDispatchModal(root, refreshFn);
      }
    });
  });

  // 提交处理
  root.querySelector("#dispatch-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = root.querySelector("#dispatch-submit-btn");
    const origBtnText = submitBtn?.textContent || tr("立即发送", "Send Task");

    const uploadAllPending = () =>
      uploadFilesToAttachments(pendingFiles, {
        onProgress: (cur, total) => {
          if (submitBtn) {
            submitBtn.textContent = isEn()
              ? `Uploading attachments (${cur}/${total})...`
              : `正在上传附件 (${cur}/${total})...`;
          }
        },
      });

    try {
      if (mode === "quick") {
        const targets = fd.getAll("targets").map(String).filter(Boolean);
        if (!targets.length) {
          showToast(tr("请至少勾选 1 位执行助手", "Please select at least one agent"), true);
          return;
        }
        const singleTarget = targets.length === 1 ? agents.find((a) => a.id === targets[0]) || null : null;
        let coordinatorPayload;
        if (targets.length === 1 && isEligibleCoordinatorAgent(singleTarget) && fd.get("coordinator_enabled") === "1") {
          let guardrails;
          try {
            guardrails = parseCoordinatorGuardrails({
              rawRounds: fd.get("coordinator_max_rounds"),
              rawSubtasks: fd.get("coordinator_max_subtasks"),
              allowedAgents: fd.getAll("coordinator_allowed_agents"),
              leaderId: singleTarget.id,
            });
          } catch (err) {
            showToast(err.message, true);
            return;
          }
          const wakeOnProgress = fd.get("coordinator_wake_on_progress") === "1";
          coordinatorPayload = {
            enabled: true,
            max_rounds: guardrails.maxRounds,
            max_subtasks: guardrails.maxSubtasks,
            ...(guardrails.allowedAgents.length ? { allowed_agents: guardrails.allowedAgents } : {}),
            ...(wakeOnProgress ? { wake_on_progress: true } : {}),
          };
        }
        const isSingleScript = isScriptAgent(singleTarget);
        const summarizeBy = !isSingleScript && targets.length >= 2 ? String(fd.get("summarize_by") || "").trim() : "";
        const summarizePrompt = summarizeBy ? String(fd.get("summarize_prompt") || "").trim() : "";
        const summarizeWorkspaceVal = summarizeBy ? String(fd.get("summarize_workspace") || "").trim() : "";
        const workspaceVal = String(fd.get("workspace") || "").trim();
        const wsPolicy = resolveTargetsWorkspacePolicy(agents, new Set(targets), {
          currentValue: workspaceVal,
          hintContext: contextId ? "quick_followup" : "quick",
        });
        const wsErr = validateWorkspacePolicyValue(wsPolicy, workspaceVal);
        if (wsErr) {
          showToast(wsErr, true);
          return;
        }
        if (summarizeBy) {
          const sumAgent = agents.find((a) => a.id === summarizeBy) || null;
          const sumPolicy = resolveWorkspaceFieldPolicy(sumAgent ? [sumAgent] : [], {
            currentValue: summarizeWorkspaceVal,
            missingAgentIds: sumAgent ? [] : [summarizeBy],
            hintContext: "summarize",
          });
          const sumWsErr = validateWorkspacePolicyValue(sumPolicy, summarizeWorkspaceVal, {
            stepLabel: tr("收尾汇总", "Summary step"),
          });
          if (sumWsErr) {
            showToast(sumWsErr, true);
            return;
          }
        }
        if (submitBtn) submitBtn.disabled = true;
        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = tr("正在发送...", "Sending...");

        const modelVal = !isSingleScript && targets.length === 1 ? String(fd.get("model") || "").trim() : "";
        const activeTargetModel = modelVal || (singleTarget ? effectiveAgentModel(singleTarget) : "");
        const rawThinkingVal = String(fd.get("thinking_level") || "").trim();
        const quickThinkingSel =
          !isSingleScript && targets.length === 1 && singleTarget && rawThinkingVal && rawThinkingVal !== SAVED_THINKING_CONFLICT_VALUE
            ? resolveThinkingSelectionState({
                agent: singleTarget,
                model: activeTargetModel,
                value: rawThinkingVal,
              })
            : null;
        const thinkingVal =
          !isSingleScript &&
          targets.length === 1 &&
          (activeTargetModel || isAgentSuggestedCatalog(singleTarget)) &&
          quickThinkingSel?.valid
            ? quickThinkingSel.value
            : "";
        let scriptInputsPayload = undefined;
        if (isSingleScript && singleTarget.args_schema && typeof singleTarget.args_schema === "object") {
          const parsedInputs = {};
          for (const [name, spec] of Object.entries(singleTarget.args_schema)) {
            const rawVal = fd.get(`script_input__${name}`);
            if (spec?.type === "boolean") {
              const checked = rawVal === "1";
              // 未勾选且无 default=true 时不显式发送 false，避免多余覆盖。
              if (checked) parsedInputs[name] = true;
              else if (spec?.default === true) parsedInputs[name] = false;
              continue;
            }
            const str = rawVal === null || rawVal === undefined ? "" : String(rawVal);
            if (str === "") continue;
            if (spec?.type === "integer" || spec?.type === "number") {
              const n = Number(str);
              if (!Number.isFinite(n) || (spec.type === "integer" && !Number.isInteger(n))) {
                showToast(
                  isEn()
                    ? `Parameter "${name}" must be ${spec.type === "integer" ? "an integer" : "a number"}`
                    : `参数「${name}」必须是${spec.type === "integer" ? "整数" : "数字"}`,
                  true
                );
                if (submitBtn) submitBtn.disabled = false;
                return;
              }
              parsedInputs[name] = n;
            } else {
              parsedInputs[name] = str;
            }
          }
          if (Object.keys(parsedInputs).length > 0) scriptInputsPayload = parsedInputs;
        }
        const res = await api.dispatchTask({
          to: targets,
          title:
            String(fd.get("title") || "").trim() ||
            (isSingleScript
              ? isEn()
                ? `Run ${singleTarget.name || singleTarget.id}`
                : `运行 ${singleTarget.name || singleTarget.id}`
              : ""),
          input_text: String(fd.get("input_text") || "").trim(),
          context_id: String(fd.get("context_id") || "").trim() || undefined,
          ...(modelVal ? { model: modelVal } : {}),
          ...(thinkingVal ? { thinking_level: thinkingVal } : {}),
          ...(workspaceVal ? { workspace: workspaceVal } : {}),
          ...(scriptInputsPayload ? { params: { inputs: scriptInputsPayload } } : {}),
          priority: Number(fd.get("priority") || 5),
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
          ...(summarizePrompt ? { summarize_prompt: summarizePrompt } : {}),
          ...(summarizeBy && summarizeWorkspaceVal ? { summarize_workspace: summarizeWorkspaceVal } : {}),
          ...(coordinatorPayload ? { coordinator: coordinatorPayload } : {}),
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        resetDispatchModalState();
        const warnSuffix =
          Array.isArray(res.warnings) && res.warnings.length
            ? isEn()
              ? ` (Note: ${res.warnings[0]})`
              : `（提示：${res.warnings[0]}）`
            : "";
        showToast(
          res.workflow_run
            ? isEn()
              ? `Parallel workflow with auto-synthesis started${warnSuffix}`
              : `已发起多人并行 + 自动汇总协作${warnSuffix}`
            : coordinatorPayload
              ? isEn()
                ? `Leader-coordinated workflow started${warnSuffix}`
                : `已启动负责人异步协作${warnSuffix}`
              : isEn()
                ? `Dispatched ${res.tasks.length} task${res.tasks.length === 1 ? "" : "s"}${warnSuffix}`
                : `已派发 ${res.tasks.length} 个任务${warnSuffix}`
        );
        setState({
          showDispatchModal: false,
          dispatchMode: "quick",
          dispatchPreselect: [],
          dispatchContextId: "",
          dispatchGoalPrefill: "",
          activeTab: "threads",
          selectedThreadId: res.context_id,
          selectedThreadDetail: null,
        });
        await refreshFn();
        return;
      }

      if (mode === "custom") {
        syncCustomStepInputs();
        const stepsList = ensureCustomSteps();
        const goalText = String(fd.get("goal_text") || "").trim();
        if (!goalText) {
          showToast(tr("请先写下协作总目标", "Please enter an overall workflow goal"), true);
          return;
        }
        const stepsPayload = stepsList.map((st, idx) => {
          const stepAgents = [...new Set((st.agents || []).map((x) => String(x || "").trim()).filter(Boolean))];
          const isSingle = stepAgents.length === 1;
          const stepModel = isSingle ? String(st.model || "").trim() : "";
          const targetAgent = isSingle ? customAgentMap.get(stepAgents[0]) || null : null;
          const activeModel = stepModel || (targetAgent ? effectiveAgentModel(targetAgent) : "");
          const tState = targetAgent ? resolveThinkingControlState(targetAgent, activeModel) : { visible: true, supported: true };
          const rawStepThinking = String(st.thinking_level || "").trim();
          const stepSel =
            isSingle && targetAgent && rawStepThinking && rawStepThinking !== SAVED_THINKING_CONFLICT_VALUE
              ? resolveThinkingSelectionState({ agent: targetAgent, model: activeModel, value: rawStepThinking, state: tState })
              : null;
          const stepThinking =
            isSingle && tState.visible && tState.supported && (!targetAgent || !rawStepThinking || stepSel?.valid)
              ? (stepSel ? stepSel.value : rawStepThinking)
              : "";
          const stepWorkspace = String(st.workspace || "").trim();
          return {
            key: st.key || `step-${idx + 1}`,
            name: String(st.name || defaultCustomStepName(idx + 1)).trim(),
            mode: stepAgents.length > 1 ? "parallel" : "single",
            agents: stepAgents,
            instruction: String(st.instruction || "").trim(),
            ...(stepModel ? { model: stepModel } : {}),
            ...(stepThinking ? { thinking_level: stepThinking } : {}),
            ...(stepWorkspace ? { workspace: stepWorkspace } : {}),
            confirm_after: Boolean(st.confirm_after),
            optional: false,
          };
        });
        for (let idx = 0; idx < stepsPayload.length; idx++) {
          const st = stepsPayload[idx];
          if (!st.agents.length) {
            showToast(
              isEn()
                ? `Please select at least one agent for "${st.name}"`
                : `请为「${st.name}」至少选择 1 位执行助手`,
              true
            );
            return;
          }
          const wsPolicy = resolveWorkspaceFieldPolicy(
            st.agents.map((id) => customAgentMap.get(id)).filter(Boolean),
            {
              currentValue: st.workspace || "",
              missingAgentIds: st.agents.filter((id) => !customAgentMap.has(id)),
              hintContext: "step",
            }
          );
          const wsErr = validateWorkspacePolicyValue(wsPolicy, st.workspace || "", {
            stepLabel: formatCustomStepLabel(idx, st.name),
          });
          if (wsErr) {
            showToast(wsErr, true);
            return;
          }
        }
        if (submitBtn) submitBtn.disabled = true;

        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = tr("正在启动协作...", "Starting workflow...");
        const res = await api.startWorkflow({
          goal_text: goalText,
          steps: stepsPayload,
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        resetDispatchModalState();
        showToast(tr("已启动多步协作", "Multi-step workflow started"));
        setState({
          showDispatchModal: false,
          dispatchMode: "quick",
          dispatchPreselect: [],
          dispatchContextId: "",
          dispatchGoalPrefill: "",
          activeTab: "threads",
          selectedThreadId: res.context_id,
          selectedThreadDetail: null,
        });
        await refreshFn();
      }
    } catch (err) {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origBtnText;
      }
      showToast(err.message, true);
    }
  });
}

registerUiModule("dispatch-modal", { reset: resetDispatchModalState });
