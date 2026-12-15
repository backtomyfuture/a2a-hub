import { api } from "../api.js";
import { agentAvatar, agentStatusOf, deviceAvatar, uiIcon } from "../icons.js";
import { setState, store } from "../state.js";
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
  isModelInAgentCatalog,
  isScriptAgent,
  normalizeModelPickerEntries,
  parseCoordinatorGuardrails,
  renderAgentModelThinkingPair,
  renderModelPicker,
  renderThinkingSelect,
  resolveThinkingControlState,
  thinkingChoiceId,
  showToast,
  sortAgentsForDisplay,
  uploadFilesToAttachments,
} from "../utils.js";
import { groupAgentsByDevice, pickSuggestedStepAgents, renderAgentPills } from "./agent-picker.js";
import { appendPendingFiles, bindPendingFileList } from "./file-upload-list.js";

let pendingFiles = [];
let draftGoal = "";
let appliedPrefill = "";
let draftTitle = "";
let draftSummarizeBy = "";
let draftSummarizePrompt = "";
let draftQuickTargets = null;
let draftThinkingLevel = "";
let draftModel = "";
let draftWorkspace = "";
let draftCoordinatorEnabled = false;
let draftCoordinatorMaxRounds = 8;
let draftCoordinatorMaxSubtasks = 12;
let draftCoordinatorAllowedAgents = [];
let tplStepAgents = {};
let tplSkippedSteps = new Set();
let tplConfirmOverrides = {};
let tplInstructionOverrides = {};
let tplLastPlaybookId = "";
let customStepSeq = 1;
let customSteps = [
  { key: "step-1", name: "第 1 步", agents: [], instruction: "", confirm_after: false, model: "", thinking_level: "" },
];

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
  draftQuickTargets = null;
  draftThinkingLevel = "";
  draftModel = "";
  draftWorkspace = "";
  draftCoordinatorEnabled = false;
  draftCoordinatorMaxRounds = 8;
  draftCoordinatorMaxSubtasks = 12;
  draftCoordinatorAllowedAgents = [];
  tplStepAgents = {};
  tplSkippedSteps = new Set();
  tplConfirmOverrides = {};
  tplInstructionOverrides = {};
  tplLastPlaybookId = "";
  customStepSeq = 1;
  customSteps = [
    { key: "step-1", name: "第 1 步", agents: [], instruction: "", confirm_after: false, model: "", thinking_level: "" },
  ];
}

function renderDispatchOption(agent, preselect) {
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
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const sub = agent.summary || agent.worker_key || agentSourceLabel(agent);
  const constraints = Array.isArray(agent.constraints) ? agent.constraints.filter((c) => c && c.message) : [];
  const hasBlocking = constraints.some((c) => c.severity === "blocking");
  const constraintHtml = constraints.length
    ? `<div class="row" style="gap:4px;flex-wrap:wrap;margin-top:4px">${constraints
        .slice(0, 2)
        .map(
          (c) =>
            `<span class="pill ${c.severity === "blocking" ? "pill-danger" : "pill-warning"}" style="font-size:10px;padding:1px 6px">${c.severity === "blocking" ? "受限不可派单：" : "提醒："}${escapeHtml(c.message)}</span>`
        )
        .join("")}</div>`
    : "";

  const cardModel = effectiveAgentModel(agent);

  return `
    <label
      class="card dispatch-option"
      data-dispatch-item
      data-search-text="${escapeHtml(searchBlob)}"
      ${hasBlocking ? 'style="opacity:0.65;cursor:not-allowed"' : ""}
    >
      <input type="checkbox" name="targets" value="${escapeHtml(agent.id)}" ${!hasBlocking && preselect.has(agent.id) ? "checked" : ""} ${hasBlocking ? "disabled" : ""} style="margin-top:3px" />
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:6px;flex-wrap:wrap">
          ${agentAvatar(agent, { size: "sm", status: agentStatusOf(agent) })}
          <span style="font-weight:600;font-size:13px" class="truncate">${escapeHtml(agent.name)}</span>
          ${cardModel ? `<span class="chip chip-model">${escapeHtml(cardModel)}</span>` : ""}
          ${agent.default_thinking ? `<span class="chip chip-thinking" title="默认思考等级">${escapeHtml(agent.default_thinking)}</span>` : ""}
        </div>
        <div class="muted truncate" style="font-size:11px;margin-top:2px">${escapeHtml(sub)}</div>
        ${constraintHtml}
      </div>
    </label>
  `;
}

function resolveSelectedWorkspaces(agents, selectedTargets) {
  const selectedIds = [...selectedTargets];
  if (!selectedIds.length) return [];
  const selectedAgents = selectedIds.map((id) => agents.find((a) => a.id === id)).filter(Boolean);
  if (selectedAgents.length !== selectedIds.length) return [];
  const firstList = Array.isArray(selectedAgents[0].workspaces) ? selectedAgents[0].workspaces : [];
  if (!firstList.length) return [];
  if (selectedAgents.length === 1) return [...firstList];
  let common = [...firstList];
  for (let i = 1; i < selectedAgents.length; i++) {
    const set = new Set(Array.isArray(selectedAgents[i].workspaces) ? selectedAgents[i].workspaces : []);
    common = common.filter((ws) => set.has(ws));
    if (!common.length) return [];
  }
  return common;
}

function renderQuickWorkspaceField(agents, selectedTargets) {
  const workspaces = resolveSelectedWorkspaces(agents, selectedTargets);
  if (!workspaces.length) {
    draftWorkspace = "";
    return { visible: false, html: "" };
  }
  if (draftWorkspace && !workspaces.includes(draftWorkspace)) {
    draftWorkspace = "";
  }
  return {
    visible: true,
    html: `
      <label for="dispatch-workspace-select" style="font-weight:550;color:var(--muted);font-size:12px">工作区（可选）</label>
      <select name="workspace" id="dispatch-workspace-select">
        <option value="" ${!draftWorkspace ? "selected" : ""}>默认工作区（不指定）</option>
        ${workspaces.map((ws) => `<option value="${escapeHtml(ws)}" ${draftWorkspace === ws ? "selected" : ""}>${escapeHtml(ws)}</option>`).join("")}
      </select>
    `,
  };
}

function renderQuickThinkingField(singleAgent, activeModel) {
  const thinkingState = resolveThinkingControlState(singleAgent, activeModel);
  const levelIds = thinkingState.levels.map((lv) => thinkingChoiceId(lv));
  const effectiveThinking =
    thinkingState.supported && levelIds.includes(draftThinkingLevel) ? draftThinkingLevel : "";
  if (!thinkingState.visible) draftThinkingLevel = "";
  return {
    visible: thinkingState.visible,
    html: `
      <label for="dispatch-thinking-select" style="font-weight:550;color:var(--muted);font-size:12px">思考等级</label>
      ${renderThinkingSelect({
        selectId: "dispatch-thinking-select",
        name: "thinking_level",
        value: effectiveThinking,
        state: thinkingState,
      })}
    `,
  };
}

function renderQuickScriptInputsBox(singleAgent) {
  if (!isScriptAgent(singleAgent)) return { isScript: false, html: "" };
  const schema = singleAgent.args_schema && typeof singleAgent.args_schema === "object" ? singleAgent.args_schema : {};
  const entries = Object.entries(schema);
  if (!entries.length) {
    return {
      isScript: true,
      html: `<div class="card" style="padding:10px 12px;background:var(--bg);font-size:12px">此快捷命令无需参数，零 Token 直跑；点击「立即运行」即可执行。</div>`,
    };
  }
  return {
    isScript: true,
    html: `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
      <div style="font-size:12px;font-weight:600">快捷命令参数（按白名单校验 · 零 shell 传参）</div>
      ${entries
        .map(([name, spec]) => {
          const fieldName = `script_input__${name}`;
          const label = spec?.description ? `${name} — ${spec.description}` : name;
          const reqMark = spec?.required ? " *" : "";
          const reqAttr = spec?.required ? "required" : "";
          if (spec?.type === "boolean") {
            const checked = spec?.default === true ? "checked" : "";
            return `<label class="row" style="gap:8px;font-size:13px">
              <input type="checkbox" name="${escapeHtml(fieldName)}" value="1" ${checked} />
              <span>${escapeHtml(label)}</span>
            </label>`;
          }
          if (Array.isArray(spec?.enum) && spec.enum.length > 0) {
            return `<label class="field">
              <span>${escapeHtml(label)}${reqMark}</span>
              <select name="${escapeHtml(fieldName)}" ${reqAttr}>
                ${!spec?.required ? `<option value="">（不指定）</option>` : ""}
                ${spec.enum
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(String(opt))}" ${spec?.default === opt ? "selected" : ""}>${escapeHtml(String(opt))}</option>`
                  )
                  .join("")}
              </select>
            </label>`;
          }
          const isNum = spec?.type === "integer" || spec?.type === "number";
          const defVal = spec?.default !== undefined ? String(spec.default) : "";
          return `<label class="field">
            <span>${escapeHtml(label)}${reqMark}</span>
            <input
              type="${isNum ? "number" : "text"}"
              name="${escapeHtml(fieldName)}"
              value="${escapeHtml(defVal)}"
              ${isNum && spec?.type === "integer" ? 'step="1"' : ""}
              ${reqAttr}
            />
          </label>`;
        })
        .join("")}
    </div>`,
  };
}

function renderQuickModelThinkingRow(agents, selectedTargets) {
  const selectedIds = [...selectedTargets];
  const selectedCount = selectedIds.length;
  const singleAgent = selectedCount === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;

  if (selectedCount >= 2) {
    return `
      <div class="field" style="grid-column:1 / -1">
        <div class="muted dispatch-multi-model-hint">多选时各 Agent 使用各自默认模型与思考等级</div>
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
  const catalogCheck = isModelInAgentCatalog(singleAgent, draftModel.trim());
  const modelMismatch = !catalogCheck.valid;
  const modelPlaceholder = singleAgent ? agentDefaultModelOptionLabel(singleAgent) : "跟随默认";
  const activeModel = draftModel.trim() || hintModel;
  const thinkingField = renderQuickThinkingField(singleAgent, activeModel);

  // 先选模型（左），再根据当前有效模型带出思考等级（右）。
  return `
    <div class="field">
      <label for="${catalogEntries.length ? "dispatch-model-select" : "dispatch-model-input"}" style="font-weight:550;color:var(--muted);font-size:12px">模型（可选）</label>
      ${renderModelPicker({
        selectId: "dispatch-model-select",
        inputId: "dispatch-model-input",
        inputName: "model",
        value: draftModel,
        options: catalogEntries,
        emptyLabel: modelPlaceholder,
      })}
      <div id="dispatch-model-hint" class="muted ${modelMismatch ? "" : "hidden"}" style="font-size:11px;color:var(--warning);margin-top:4px">${
        modelMismatch
          ? `提示：「${escapeHtml(draftModel.trim())}」不在该节点已上报的模型目录中（可用：${escapeHtml(catalogCheck.available.slice(0, 6).join("、"))}）`
          : ""
      }</div>
    </div>
    <div id="dispatch-thinking-box" class="field ${thinkingField.visible ? "" : "hidden"}">
      ${thinkingField.html}
    </div>
  `;
}

function renderAttachmentsDropzone() {
  return `
    <div class="field">
      <span>附件材料（可选，会自动同步给参与执行的 Agent）</span>
      <div class="attachment-dropzone" id="dispatch-dropzone">
        <input type="file" id="dispatch-file-input" multiple class="hidden" />
        <div class="row-between" style="flex-wrap:wrap;gap:8px">
          <span class="muted" style="font-size:12px">拖拽文件到这里，或点击右侧选择本地文件</span>
          <button type="button" class="btn btn-secondary btn-sm" id="dispatch-file-pick-btn">+ 选择文件</button>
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
      <label class="row" style="gap:8px;cursor:pointer;font-size:12px;font-weight:600">
        <input type="checkbox" name="coordinator_enabled" id="dispatch-coordinator-chk" value="1" ${draftCoordinatorEnabled ? "checked" : ""} />
        <span>让总管自己拆分任务并等待结果</span>
        <span class="muted" style="font-weight:400">（自主派发子任务，全部完成后自动汇总闭环）</span>
      </label>
      <div id="dispatch-coordinator-opts" class="stack-sm ${draftCoordinatorEnabled ? "" : "hidden"}" style="padding-top:4px">
        <div class="muted" style="font-size:12px">${
          Number(draftCoordinatorMaxRounds || 8) === 8 && Number(draftCoordinatorMaxSubtasks || 12) === 12 && allowedSet.size === 0
            ? "已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起"
            : `已启用安全护栏：最多 ${escapeHtml(draftCoordinatorMaxRounds || 8)} 轮 · ${escapeHtml(draftCoordinatorMaxSubtasks || 12)} 个子任务${allowedSet.size ? ` · 限定 ${allowedSet.size} 位 Agent` : ""}`
        }</div>
        <details class="adv-details" ${Number(draftCoordinatorMaxRounds || 8) !== 8 || Number(draftCoordinatorMaxSubtasks || 12) !== 12 || allowedSet.size > 0 ? "open" : ""}>
          <summary>高级护栏与白名单（轮次上限 / 子任务上限 / 限定可调用 Agent）</summary>
          <div class="stack-sm" style="margin-top:8px">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label class="field">
                <span>最多自动唤醒轮次 (2-20)</span>
                <input type="number" name="coordinator_max_rounds" id="dispatch-coord-max-rounds" min="2" max="20" value="${escapeHtml(draftCoordinatorMaxRounds)}" />
              </label>
              <label class="field">
                <span>累计子任务上限 (1-50)</span>
                <input type="number" name="coordinator_max_subtasks" id="dispatch-coord-max-subtasks" min="1" max="50" value="${escapeHtml(draftCoordinatorMaxSubtasks)}" />
              </label>
            </div>
            ${
              subAgents.length
                ? `<div class="field">
                    <span>限定总管可调用的 Agent（不勾选则允许调用全部已启用 Agent）</span>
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

function renderQuickModeBody(agents, groups, preselect, contextId) {
  const selectedTargets = draftQuickTargets || preselect;
  const defaultSum = draftSummarizeBy || "";
  const checkedCount = selectedTargets.size;
  const selectedIds = [...selectedTargets];
  const singleAgent = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
  const scriptBox = renderQuickScriptInputsBox(singleAgent);
  const coordBox = renderQuickCoordinatorBoxContent(agents, selectedTargets);
  const wsField = renderQuickWorkspaceField(agents, selectedTargets);

  return `
    <div class="field">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span>选择交给谁做（可多选，勾选多个时会同时并行执行）*</span>
        ${
          agents.length > 4
            ? `<input type="text" id="dispatch-agent-search" class="toolbar-search" style="max-width:240px" placeholder="搜索 Agent 名称、电脑或能力..." />`
            : ""
        }
      </div>
      ${
        agents.length
          ? `<div class="stack-sm" style="max-height:250px;overflow-y:auto;padding-right:2px">
              ${groups
                .map(
                  (g) => `
                <div class="dispatch-group" data-dispatch-group>
                  <div class="dispatch-group-title">
                    ${g.device ? deviceAvatar(g.device, { size: "xs" }) : `<span class="avatar avatar-xs avatar-glyph">${uiIcon("sparkles", 10)}</span>`}
                    <span>${escapeHtml(g.title)}</span>
                    ${g.isLocal ? `<span class="pill pill-primary">本机</span>` : ""}
                    <span class="muted">(${g.items.length})</span>
                  </div>
                  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px">
                    ${g.items.map((a) => renderDispatchOption(a, selectedTargets)).join("")}
                  </div>
                </div>
              `
                )
                .join("")}
              <div id="dispatch-search-empty" class="empty-box hidden" style="padding:16px">未找到匹配的 Agent</div>
            </div>`
          : `<div class="error-banner">暂无可用的 Agent，请先接入 Agent 或恢复暂停中的 Agent。</div>`
      }
    </div>

    <div id="dispatch-summarize-box" class="summarize-box ${checkedCount >= 2 ? "" : "hidden"}">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span style="font-size:12px;font-weight:600">✨ 已选 <span id="dispatch-selected-count">${checkedCount}</span> 位 Agent 同时做 — 全部完成后，是否自动汇总结论？</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label class="field">
          <span>由谁汇总成一份最终总结</span>
          <select name="summarize_by" id="dispatch-summarize-select">
            <option value="" ${!defaultSum ? "selected" : ""}>各自单独回复，不需要自动汇总（默认）</option>
            ${agents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}" ${defaultSum === a.id ? "selected" : ""}>自动交给「${escapeHtml(agentDisplayName(a, a.id))}」汇总${a.role === "leader" ? "（推荐 · 总管）" : ""}</option>`
              )
              .join("")}
          </select>
        </label>
        <label class="field">
          <span>汇总要求（可选）</span>
          <input type="text" name="summarize_prompt" value="${escapeHtml(draftSummarizePrompt)}" placeholder="默认：对比去重后输出完整总结" />
        </label>
      </div>
    </div>

    <div id="dispatch-coordinator-box" class="summarize-box ${coordBox.eligible ? "" : "hidden"}">
      ${coordBox.html}
    </div>

    <div id="dispatch-script-inputs-box" class="${scriptBox.isScript ? "" : "hidden"}">
      ${scriptBox.html}
    </div>

    <label id="dispatch-input-text-field" class="field ${scriptBox.isScript ? "hidden" : ""}">
      <span>要做什么 *</span>
      <textarea name="input_text" rows="4" placeholder="描述你想让 Agent 完成的目标和要求..." ${scriptBox.isScript ? "" : "required"}>${escapeHtml(draftGoal)}</textarea>
    </label>

    <div id="dispatch-quick-opts" class="dispatch-quick-opts">
      ${renderQuickModelThinkingRow(agents, selectedTargets)}
    </div>

    <div id="dispatch-workspace-box" class="field ${wsField.visible ? "" : "hidden"}">
      ${wsField.html}
    </div>

    ${renderAttachmentsDropzone()}

    <details class="adv-details" ${contextId ? "open" : ""}>
      <summary>更多设置（任务标题 / 关联记录编号 / 优先级）</summary>
      <div class="stack-sm">
        <label class="field">
          <span>任务标题（可选，留空会自动截取正文）</span>
          <input type="text" name="title" value="${escapeHtml(draftTitle)}" placeholder="例如：帮我调研下周分享主题" />
        </label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <label class="field">
            <span>关联记录编号（留空新建）</span>
            <input type="text" name="context_id" value="${escapeHtml(contextId)}" placeholder="自动生成" />
          </label>
          <label class="field">
            <span>优先级 (1-10)</span>
            <input type="number" name="priority" min="1" max="10" value="5" />
          </label>
        </div>
      </div>
    </details>

    <div class="row-between">
      <span class="muted" style="font-size:12px">选 1 位直接执行；选多位时可让总管 Agent 自动汇总结论。</span>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>${scriptBox.isScript ? "立即运行" : "立即发送"}</button>
    </div>
  `;
}

function renderTemplateModeBody(agents, playbooks) {
  if (!playbooks.length) {
    return `<div class="empty-box">暂无可用协作模板，请切换为「自定义多步协作」自己编排步骤。</div>`;
  }
  const activePb = playbooks.find((p) => p.id === store.dispatchPlaybookId) || playbooks[0];
  if (tplLastPlaybookId !== activePb.id) {
    tplLastPlaybookId = activePb.id;
    tplStepAgents = pickSuggestedStepAgents(activePb);
    tplSkippedSteps = new Set();
    tplConfirmOverrides = {};
    tplInstructionOverrides = {};
    for (const st of activePb.steps || []) {
      tplConfirmOverrides[st.key] = Boolean(st.confirm_after);
      tplInstructionOverrides[st.key] = st.instruction || "";
    }
  }

  return `
    <div class="field">
      <span>1. 选择协作场景模板</span>
      <div class="playbook-grid">
        ${playbooks
          .map(
            (pb) => `
          <button type="button" class="playbook-card ${pb.id === activePb.id ? "selected" : ""}" data-select-playbook="${escapeHtml(pb.id)}">
            <div class="row-between">
              <strong style="font-size:13px">${escapeHtml(pb.icon || "✨")} ${escapeHtml(pb.name)}</strong>
              <span class="tag-subtle">${pb.builtin ? "内置" : "自定义"}</span>
            </div>
            <div class="muted" style="font-size:11px;line-height:1.4">${escapeHtml(pb.description || "")}</div>
            <div class="muted" style="font-size:11px;margin-top:2px">${(pb.steps || []).map((s, idx) => `${idx + 1}.${escapeHtml(s.name)}`).join(" → ")}</div>
          </button>
        `
          )
          .join("")}
      </div>
    </div>

    <label class="field">
      <span>2. 写下这次协作的总目标 *</span>
      <textarea name="goal_text" rows="3" placeholder="例如：调研市面上主流个人知识库方案并给出一份对比报告..." required>${escapeHtml(draftGoal)}</textarea>
    </label>

    ${renderAttachmentsDropzone()}

    <div class="field">
      <div class="row-between">
        <span>3. 检查每一步由谁负责（上一步结果会自动完整交给下一步）</span>
        ${
          activePb.builtin
            ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-reset-playbook" data-pb-id="${escapeHtml(activePb.id)}">恢复默认配置</button>`
            : `<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" id="btn-delete-playbook" data-pb-id="${escapeHtml(activePb.id)}">删除此模板</button>`
        }
      </div>
      <div class="stack-sm">
        ${(activePb.steps || [])
          .map((st, idx) => {
            const isSkipped = tplSkippedSteps.has(st.key);
            const selectedSet = new Set(tplStepAgents[st.key] || []);
            const confirmOn = tplConfirmOverrides[st.key] !== undefined ? Boolean(tplConfirmOverrides[st.key]) : Boolean(st.confirm_after);
            const instrVal = tplInstructionOverrides[st.key] !== undefined ? tplInstructionOverrides[st.key] : st.instruction || "";
            return `
              <div class="step-editor-card ${isSkipped ? "is-skipped" : ""}">
                <div class="row-between" style="flex-wrap:wrap;gap:6px">
                  <div class="row" style="gap:6px">
                    <strong>第 ${idx + 1} 步 · ${escapeHtml(st.name)}</strong>
                    <span class="pill ${st.mode === "parallel" || selectedSet.size > 1 ? "pill-primary" : ""}">${st.mode === "parallel" || selectedSet.size > 1 ? "多人并行" : "单步接力"}</span>
                    ${st.optional ? `<span class="tag-subtle">可选</span>` : ""}
                  </div>
                  <div class="row" style="gap:10px">
                    <label class="row" style="font-size:12px;cursor:pointer;gap:4px">
                      <input type="checkbox" data-tpl-confirm="${escapeHtml(st.key)}" ${confirmOn ? "checked" : ""} ${isSkipped ? "disabled" : ""} />
                      <span>完成后等我确认</span>
                    </label>
                    ${
                      st.optional
                        ? `<label class="row" style="font-size:12px;cursor:pointer;gap:4px">
                            <input type="checkbox" data-tpl-skip="${escapeHtml(st.key)}" ${isSkipped ? "checked" : ""} />
                            <span>跳过此步</span>
                          </label>`
                        : ""
                    }
                  </div>
                </div>

                ${
                  isSkipped
                    ? `<div class="muted" style="font-size:12px">已跳过此步，将自动把上一步结果转给下一步。</div>`
                    : `${renderAgentPills({
                        agents,
                        selectedIds: tplStepAgents[st.key] || [],
                        dataAttr: "data-tpl-step-agent",
                        dataValue: st.key,
                      })}
                      <details class="adv-details">
                        <summary>微调这一步的具体要求</summary>
                        <textarea rows="2" data-tpl-instr="${escapeHtml(st.key)}">${escapeHtml(instrVal)}</textarea>
                      </details>`
                }
              </div>
            `;
          })
          .join("")}
      </div>
    </div>

    <div class="row-between" style="flex-wrap:wrap;gap:10px">
      <div class="row" style="flex-wrap:wrap;gap:12px">
        <label class="row" style="font-size:12px;cursor:pointer">
          <input type="checkbox" name="save_step_defaults" value="1" />
          <span>记住这次的 Agent 分配到该模板，下次直接一键用</span>
        </label>
      </div>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>按模板开始协作</button>
    </div>
  `;
}

function renderCustomStepModelHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length >= 2) {
    return `<div class="muted dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px">多位并行将各自使用自身默认模型与思考等级</div>`;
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

function renderCustomModeBody(agents) {
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  return `
    <label class="field">
      <span>1. 写下协作总目标 *</span>
      <textarea name="goal_text" rows="3" placeholder="描述最终要达成的目标，各步骤会围绕这个总目标接力推进..." required>${escapeHtml(draftGoal)}</textarea>
    </label>

    ${renderAttachmentsDropzone()}

    <div class="field">
      <div class="row-between">
        <span>2. 编排协作步骤（每步选 1 位串行接力，选多位并行处理）</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-add-custom-step">+ 添加下一步</button>
      </div>
      <div class="stack-sm">
        ${customSteps
          .map((st, idx) => {
            const selectedSet = new Set(st.agents || []);
            return `
              <div class="step-editor-card">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="flex:1;min-width:180px">
                    <span class="pill ${selectedSet.size > 1 ? "pill-primary" : ""}" data-custom-step-badge="${idx}">第 ${idx + 1} 步</span>
                    <input type="text" data-custom-step-name="${idx}" value="${escapeHtml(st.name)}" placeholder="步骤名称，如：搜集资料 / 写初稿 / 汇总" style="max-width:240px" required />
                  </div>
                  <div class="row" style="gap:8px">
                    <label class="row" style="font-size:12px;cursor:pointer;gap:4px">
                      <input type="checkbox" data-custom-step-confirm="${idx}" ${st.confirm_after ? "checked" : ""} />
                      <span>完成后等我确认</span>
                    </label>
                    ${
                      customSteps.length > 1
                        ? `<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-remove-custom-step="${idx}">移除</button>`
                        : ""
                    }
                  </div>
                </div>
                ${renderAgentPills({
                  agents,
                  selectedIds: st.agents || [],
                  dataAttr: "data-custom-step-agent",
                  dataValue: idx,
                })}
                <div data-custom-step-model-slot="${idx}">
                  ${renderCustomStepModelHtml(idx, st, agentMap)}
                </div>
                <input type="text" data-custom-step-instr="${idx}" value="${escapeHtml(st.instruction || "")}" placeholder="这一步具体要做什么（可选，留空自动继承总目标或上一步结果）" />
              </div>
            `;
          })
          .join("")}
      </div>
    </div>

    <div class="row-between" style="flex-wrap:wrap;gap:10px">
      <div class="row" style="flex-wrap:wrap;gap:10px">
        <label class="row" style="font-size:12px;cursor:pointer">
          <input type="checkbox" name="save_as_playbook" id="chk-save-as-playbook" value="1" />
          <span>存为常用模板</span>
        </label>
        <input type="text" name="playbook_name" id="input-save-playbook-name" placeholder="给模板起个名字..." style="width:180px" />
      </div>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>开始多步协作</button>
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
  const playbooks = store.state?.playbooks || [];
  const groups = groupAgentsByDevice(agents, devices);
  const preselect = new Set(store.dispatchPreselect || []);
  const contextId = store.dispatchContextId || "";
  const mode = contextId ? "quick" : (store.dispatchMode || "quick");

  const modeHints = {
    quick: "适合交代给 1 位 Agent 处理，或同时派给多位并行后按需由总管汇总。",
    template: "按预设成熟套路分步接力（如深度调研、软件开发、方案评审），关键节点停下等你确认。",
    custom: "按你的需要自由增删协作步骤，上一步完整结果与附件会自动交给下一步。",
  };

  root.innerHTML = `
    <div class="modal-backdrop" data-dispatch-backdrop>
      <div class="modal-card" style="max-width:740px">
        <div class="row-between" style="margin-bottom:12px">
          <h2 style="margin:0;font-size:18px">${contextId ? "在当前记录继续发一次任务" : "发起新任务"}</h2>
          <button class="btn btn-ghost btn-sm" id="dispatch-close">关闭</button>
        </div>

        ${
          !contextId
            ? `<div class="stack-sm" style="margin-bottom:14px">
                <div class="filter-bar">
                  <button type="button" class="filter-chip ${mode === "quick" ? "active" : ""}" data-dispatch-mode="quick">直接发任务</button>
                  <button type="button" class="filter-chip ${mode === "template" ? "active" : ""}" data-dispatch-mode="template">按场景模板协作</button>
                  <button type="button" class="filter-chip ${mode === "custom" ? "active" : ""}" data-dispatch-mode="custom">自定义多步协作</button>
                </div>
                <div class="muted" style="font-size:12px">${escapeHtml(modeHints[mode] || modeHints.quick)}</div>
              </div>`
            : ""
        }

        <form id="dispatch-form" class="stack-md">
          ${
            mode === "template"
              ? renderTemplateModeBody(agents, playbooks)
              : mode === "custom"
                ? renderCustomModeBody(agents)
                : renderQuickModeBody(agents, groups, preselect, contextId)
          }
        </form>
      </div>
    </div>
  `;

  const closeModal = () => {
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchMode: "quick", dispatchPlaybookId: "", dispatchPreselect: [], dispatchContextId: "", dispatchGoalPrefill: "" });
  };

  bindBackdropClose(root.querySelector("[data-dispatch-backdrop]"), closeModal);
  root.querySelector("#dispatch-close")?.addEventListener("click", closeModal);

  const syncCustomStepInputs = () => {
    root.querySelectorAll("[data-custom-step-name]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-name"));
      if (customSteps[i]) customSteps[i].name = el.value;
    });
    root.querySelectorAll("[data-custom-step-instr]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-instr"));
      if (customSteps[i]) customSteps[i].instruction = el.value;
    });
    root.querySelectorAll("[data-custom-step-confirm]").forEach((el) => {
      const i = Number(el.getAttribute("data-custom-step-confirm"));
      if (customSteps[i]) customSteps[i].confirm_after = el.checked;
    });
    customSteps.forEach((st, i) => {
      const chks = root.querySelectorAll(`[data-custom-step-agent="${i}"]:checked`);
      if (chks.length || root.querySelector(`[data-custom-step-agent="${i}"]`)) {
        st.agents = Array.from(chks).map((c) => c.value);
      }
      const mEl = root.querySelector(`#custom-step-${i}-model-select`) || root.querySelector(`#custom-step-${i}-model-input`);
      if (mEl) st.model = String(mEl.value || "").trim();
      const tEl = root.querySelector(`#custom-step-${i}-thinking`);
      if (tEl && !tEl.disabled) st.thinking_level = String(tEl.value || "").trim();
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
    if (wsEl) draftWorkspace = wsEl.value;
    if (root.querySelector("[data-custom-step-name]")) {
      syncCustomStepInputs();
    }
    root.querySelectorAll("[data-tpl-instr]").forEach((ta) => {
      tplInstructionOverrides[ta.getAttribute("data-tpl-instr")] = ta.value;
    });
    root.querySelectorAll("[data-tpl-confirm]").forEach((chk) => {
      tplConfirmOverrides[chk.getAttribute("data-tpl-confirm")] = chk.checked;
    });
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
      draftThinkingLevel = e.target.value;
    });
  };

  const bindQuickModelThinkingEvents = () => {
    const syncModelPairing = (rawVal) => {
      draftModel = String(rawVal ?? "");
      const selectedIds = Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value);
      const single = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
      const hintEl = root.querySelector("#dispatch-model-hint");
      if (hintEl) {
        const val = draftModel.trim();
        const check = isModelInAgentCatalog(single, val);
        if (!check.valid) {
          hintEl.textContent = `提示：「${val}」不在该节点已上报的模型目录中（可用：${check.available.slice(0, 6).join("、")}）`;
          hintEl.classList.remove("hidden");
        } else {
          hintEl.textContent = "";
          hintEl.classList.add("hidden");
        }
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
      draftWorkspace = e.target.value;
    });
  };
  bindQuickWorkspaceEvent();

  const bindQuickCoordinatorEvents = () => {
    const chk = root.querySelector("#dispatch-coordinator-chk");
    const opts = root.querySelector("#dispatch-coordinator-opts");
    chk?.addEventListener("change", () => {
      draftCoordinatorEnabled = Boolean(chk.checked);
      opts?.classList?.toggle("hidden", !draftCoordinatorEnabled);
    });
    root.querySelector("#dispatch-coord-max-rounds")?.addEventListener("input", (e) => {
      draftCoordinatorMaxRounds = e.target.value;
    });
    root.querySelector("#dispatch-coord-max-subtasks")?.addEventListener("input", (e) => {
      draftCoordinatorMaxSubtasks = e.target.value;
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
    if (submitBtnEl) submitBtnEl.textContent = scriptBoxAfter.isScript ? "立即运行" : "立即发送";

    const optsBox = root.querySelector("#dispatch-quick-opts");
    if (optsBox) {
      optsBox.innerHTML = renderQuickModelThinkingRow(agents, draftQuickTargets);
      bindQuickModelThinkingEvents();
    }

    const wsEl = root.querySelector("#dispatch-workspace-select");
    if (wsEl) draftWorkspace = wsEl.value;
    const wsBox = root.querySelector("#dispatch-workspace-box");
    if (wsBox) {
      const nextWs = renderQuickWorkspaceField(agents, draftQuickTargets);
      wsBox.classList.toggle("hidden", !nextWs.visible);
      wsBox.innerHTML = nextWs.html;
      bindQuickWorkspaceEvent();
    }
  };
  root.querySelectorAll('input[name="targets"]').forEach((chk) => {
    chk.addEventListener("change", syncQuickSummarizeBox);
  });

  // 模式 2（按场景模板协作）事件
  root.querySelectorAll("[data-select-playbook]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      setState({ dispatchPlaybookId: btn.getAttribute("data-select-playbook") || "" });
    });
  });

  root.querySelectorAll("[data-tpl-step-agent]").forEach((chk) => {
    chk.addEventListener("change", () => {
      const key = chk.getAttribute("data-tpl-step-agent");
      const vals = Array.from(root.querySelectorAll(`[data-tpl-step-agent="${CSS.escape(key)}"]:checked`)).map((el) => el.value);
      tplStepAgents[key] = vals;
    });
  });

  root.querySelectorAll("[data-tpl-confirm]").forEach((chk) => {
    chk.addEventListener("change", () => {
      tplConfirmOverrides[chk.getAttribute("data-tpl-confirm")] = chk.checked;
    });
  });

  root.querySelectorAll("[data-tpl-instr]").forEach((ta) => {
    ta.addEventListener("input", () => {
      tplInstructionOverrides[ta.getAttribute("data-tpl-instr")] = ta.value;
    });
  });

  root.querySelectorAll("[data-tpl-skip]").forEach((chk) => {
    chk.addEventListener("change", () => {
      syncAllDrafts();
      const key = chk.getAttribute("data-tpl-skip");
      if (chk.checked) tplSkippedSteps.add(key);
      else tplSkippedSteps.delete(key);
      renderDispatchModal(root, refreshFn);
    });
  });

  root.querySelector("#btn-reset-playbook")?.addEventListener("click", async (e) => {
    const id = e.currentTarget.getAttribute("data-pb-id");
    try {
      await api.resetPlaybook(id);
      tplLastPlaybookId = "";
      showToast("已恢复模板默认配置");
      await refreshFn();
      renderDispatchModal(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#btn-delete-playbook")?.addEventListener("click", async (e) => {
    const id = e.currentTarget.getAttribute("data-pb-id");
    if (!confirm("确认删除这个自定义模板吗？")) return;
    try {
      await api.deletePlaybook(id);
      tplLastPlaybookId = "";
      setState({ dispatchPlaybookId: "" });
      showToast("模板已删除");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 模式 3（自定义多步协作）事件
  const customAgentMap = new Map(agents.map((a) => [a.id, a]));
  const bindOneCustomStepModel = (idx) => {
    const st = customSteps[idx];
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
        if (customSteps[idx]) customSteps[idx].model = m;
      },
      onThinkingChange: (lv) => {
        if (customSteps[idx]) customSteps[idx].thinking_level = lv;
      },
    });
  };

  if (mode === "custom") {
    customSteps.forEach((_, idx) => bindOneCustomStepModel(idx));
    root.querySelectorAll("[data-custom-step-agent]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.getAttribute("data-custom-step-agent"));
        if (!customSteps[idx]) return;
        const prevAgents = [...(customSteps[idx].agents || [])];
        const checked = Array.from(root.querySelectorAll(`[data-custom-step-agent="${idx}"]:checked`)).map((el) => el.value);
        const nextAgents = [...new Set(checked)];
        customSteps[idx].agents = nextAgents;
        if (nextAgents.length !== 1 || (prevAgents.length === 1 && prevAgents[0] !== nextAgents[0])) {
          customSteps[idx].model = "";
          customSteps[idx].thinking_level = "";
        }
        const badgeEl = root.querySelector(`[data-custom-step-badge="${idx}"]`);
        if (badgeEl) badgeEl.classList?.toggle?.("pill-primary", nextAgents.length > 1);
        const slot = root.querySelector(`[data-custom-step-model-slot="${idx}"]`);
        if (slot) {
          slot.innerHTML = renderCustomStepModelHtml(idx, customSteps[idx], customAgentMap);
          bindOneCustomStepModel(idx);
        }
      });
    });
  }

  root.querySelector("#btn-add-custom-step")?.addEventListener("click", () => {
    syncAllDrafts();
    const n = customSteps.length + 1;
    customSteps.push({ key: nextCustomStepKey(), name: `第 ${n} 步`, agents: [], instruction: "", confirm_after: false, model: "", thinking_level: "" });
    renderDispatchModal(root, refreshFn);
  });

  root.querySelectorAll("[data-remove-custom-step]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncAllDrafts();
      const i = Number(btn.getAttribute("data-remove-custom-step"));
      if (customSteps.length > 1 && Number.isInteger(i)) {
        customSteps.splice(i, 1);
        renderDispatchModal(root, refreshFn);
      }
    });
  });

  // 提交处理
  root.querySelector("#dispatch-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submitBtn = root.querySelector("#dispatch-submit-btn");
    const origBtnText = submitBtn?.textContent || "立即发送";

    const uploadAllPending = () =>
      uploadFilesToAttachments(pendingFiles, {
        onProgress: (cur, total) => {
          if (submitBtn) submitBtn.textContent = `正在上传附件 (${cur}/${total})...`;
        },
      });

    try {
      if (mode === "quick") {
        const targets = fd.getAll("targets").map(String).filter(Boolean);
        if (!targets.length) {
          showToast("请至少勾选 1 位执行 Agent", true);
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
          coordinatorPayload = {
            enabled: true,
            max_rounds: guardrails.maxRounds,
            max_subtasks: guardrails.maxSubtasks,
            ...(guardrails.allowedAgents.length ? { allowed_agents: guardrails.allowedAgents } : {}),
          };
        }
        if (submitBtn) submitBtn.disabled = true;
        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = "正在发送...";

        const isSingleScript = isScriptAgent(singleTarget);
        const summarizeBy = !isSingleScript && targets.length >= 2 ? String(fd.get("summarize_by") || "").trim() : "";
        const summarizePrompt = summarizeBy ? String(fd.get("summarize_prompt") || "").trim() : "";
        const modelVal = !isSingleScript && targets.length === 1 ? String(fd.get("model") || "").trim() : "";
        const activeTargetModel = modelVal || (singleTarget ? effectiveAgentModel(singleTarget) : "");
        const thinkingVal = !isSingleScript && targets.length === 1 && activeTargetModel ? String(fd.get("thinking_level") || "").trim() : "";
        const workspaceVal = String(fd.get("workspace") || "").trim();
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
                showToast(`参数「${name}」必须是${spec.type === "integer" ? "整数" : "数字"}`, true);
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
          title: String(fd.get("title") || "").trim() || (isSingleScript ? `运行 ${singleTarget.name || singleTarget.id}` : ""),
          input_text: String(fd.get("input_text") || "").trim(),
          context_id: String(fd.get("context_id") || "").trim() || undefined,
          ...(modelVal ? { model: modelVal } : {}),
          ...(thinkingVal ? { thinking_level: thinkingVal } : {}),
          ...(workspaceVal ? { workspace: workspaceVal } : {}),
          ...(scriptInputsPayload ? { params: { inputs: scriptInputsPayload } } : {}),
          priority: Number(fd.get("priority") || 5),
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
          ...(summarizePrompt ? { summarize_prompt: summarizePrompt } : {}),
          ...(coordinatorPayload ? { coordinator: coordinatorPayload } : {}),
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        resetDispatchModalState();
        const warnSuffix = Array.isArray(res.warnings) && res.warnings.length ? `（提示：${res.warnings[0]}）` : "";
        showToast(
          res.workflow_run
            ? `已发起多人并行 + 自动汇总协作${warnSuffix}`
            : coordinatorPayload
              ? `已启动负责人异步协作${warnSuffix}`
              : `已派发 ${res.tasks.length} 个任务${warnSuffix}`
        );
        setState({
          showDispatchModal: false,
          dispatchMode: "quick",
          dispatchPlaybookId: "",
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

      if (mode === "template") {
        const activePb = playbooks.find((p) => p.id === store.dispatchPlaybookId) || playbooks[0];
        if (!activePb) return;
        const goalText = String(fd.get("goal_text") || "").trim();
        if (!goalText) {
          showToast("请先写下协作总目标", true);
          return;
        }
        const activeSteps = [];
        for (const st of activePb.steps || []) {
          if (tplSkippedSteps.has(st.key)) continue;
          const ags = (tplStepAgents[st.key] || []).filter(Boolean);
          if (!ags.length) {
            showToast(`请为「${st.name}」至少选择 1 位执行 Agent`, true);
            return;
          }
          activeSteps.push({
            key: st.key,
            name: st.name,
            mode: ags.length > 1 ? "parallel" : "single",
            instruction: String(tplInstructionOverrides[st.key] ?? st.instruction ?? "").trim(),
            agents: ags,
            confirm_after: tplConfirmOverrides[st.key] !== undefined ? Boolean(tplConfirmOverrides[st.key]) : Boolean(st.confirm_after),
            optional: Boolean(st.optional),
          });
        }
        if (!activeSteps.length) {
          showToast("不能跳过全部步骤，请至少保留 1 步", true);
          return;
        }

        if (submitBtn) submitBtn.disabled = true;
        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = "正在启动协作...";
        const res = await api.startWorkflow({
          playbook_id: activePb.id,
          goal_text: goalText,
          steps: activeSteps,
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        if (fd.get("save_step_defaults") === "1") {
          try {
            const updatedSteps = (activePb.steps || []).map((st) => ({
              ...st,
              default_agents: (tplStepAgents[st.key] || st.default_agents || []).filter(Boolean),
              confirm_after: tplConfirmOverrides[st.key] !== undefined ? Boolean(tplConfirmOverrides[st.key]) : Boolean(st.confirm_after),
            }));
            await api.updatePlaybook(activePb.id, { steps: updatedSteps });
          } catch (saveErr) {
            showToast(`协作已启动，但保存默认分配失败：${saveErr.message}`, true);
          }
        }
        resetDispatchModalState();
        showToast(`已按「${activePb.name}」模板启动协作`);
        setState({
          showDispatchModal: false,
          dispatchMode: "quick",
          dispatchPlaybookId: "",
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
        const goalText = String(fd.get("goal_text") || "").trim();
        if (!goalText) {
          showToast("请先写下协作总目标", true);
          return;
        }
        const stepsPayload = customSteps.map((st, idx) => {
          const stepAgents = [...new Set((st.agents || []).map((x) => String(x || "").trim()).filter(Boolean))];
          const isSingle = stepAgents.length === 1;
          const stepModel = isSingle ? String(st.model || "").trim() : "";
          const targetAgent = isSingle ? customAgentMap.get(stepAgents[0]) || null : null;
          const activeModel = stepModel || (targetAgent ? effectiveAgentModel(targetAgent) : "");
          const tState = targetAgent ? resolveThinkingControlState(targetAgent, activeModel) : { visible: true, supported: true };
          const stepThinking = isSingle && tState.visible && tState.supported ? String(st.thinking_level || "").trim() : "";
          return {
            key: st.key || `step-${idx + 1}`,
            name: String(st.name || `第 ${idx + 1} 步`).trim(),
            mode: stepAgents.length > 1 ? "parallel" : "single",
            agents: stepAgents,
            instruction: String(st.instruction || "").trim(),
            ...(stepModel ? { model: stepModel } : {}),
            ...(stepThinking ? { thinking_level: stepThinking } : {}),
            confirm_after: Boolean(st.confirm_after),
            optional: false,
          };
        });
        for (const st of stepsPayload) {
          if (!st.agents.length) {
            showToast(`请为「${st.name}」至少选择 1 位执行 Agent`, true);
            return;
          }
        }
        if (submitBtn) submitBtn.disabled = true;

        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = "正在启动协作...";
        const res = await api.startWorkflow({
          goal_text: goalText,
          steps: stepsPayload,
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        if (fd.get("save_as_playbook") === "1") {
          try {
            const pbName = String(fd.get("playbook_name") || "").trim() || `自定义协作 ${new Date().toLocaleDateString("zh-CN")}`;
            await api.createPlaybook({
              name: pbName,
              icon: "🧩",
              description: `${stepsPayload.length} 步多步协作模板`,
              steps: stepsPayload.map((s) => ({ ...s, default_agents: s.agents })),
            });
          } catch (saveErr) {
            showToast(`协作已启动，但保存模板失败：${saveErr.message}`, true);
          }
        }
        resetDispatchModalState();
        showToast("已启动多步协作");
        setState({
          showDispatchModal: false,
          dispatchMode: "quick",
          dispatchPlaybookId: "",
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
