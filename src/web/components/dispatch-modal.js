import { api } from "../api.js";
import { agentAvatar, agentStatusOf, deviceAvatar, uiIcon } from "../icons.js";
import { setState, store } from "../state.js";
import { agentSourceLabel, bindBackdropClose, escapeHtml, formatBytes, showToast, sortAgentsForDisplay, sortDevicesForDisplay, uploadFilesToAttachments } from "../utils.js";

let pendingFiles = [];
let draftGoal = "";
let appliedPrefill = "";
let draftTitle = "";
let draftSummarizeBy = "";
let draftSummarizePrompt = "";
let draftQuickTargets = null;
let draftThinkingLevel = "";
let draftModel = "";
let tplStepAgents = {};
let tplSkippedSteps = new Set();
let tplConfirmOverrides = {};
let tplInstructionOverrides = {};
let tplLastPlaybookId = "";
let customStepSeq = 1;
let customSteps = [
  { key: "step-1", name: "第 1 步", agents: [], instruction: "", confirm_after: false },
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
  tplStepAgents = {};
  tplSkippedSteps = new Set();
  tplConfirmOverrides = {};
  tplInstructionOverrides = {};
  tplLastPlaybookId = "";
  customStepSeq = 1;
  customSteps = [
    { key: "step-1", name: "第 1 步", agents: [], instruction: "", confirm_after: false },
  ];
}

function appendPendingFiles(fileList) {
  for (const f of Array.from(fileList || [])) {
    if (!f) continue;
    const dup = pendingFiles.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified);
    if (!dup) pendingFiles.push(f);
  }
}

function groupEnabledAgents(rawAgents, devices) {
  const agents = sortAgentsForDisplay(rawAgents);
  const devOrder = sortDevicesForDisplay(devices);
  const devMap = new Map(devices.map((d) => [d.id, d]));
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
      title: "云端 / 独立 Agent",
      subtitle: "",
      isLocal: false,
      items: cloudItems,
    });
  }

  return groups;
}

function suggestStepAgentsClient(playbook, agents) {
  const enabledMap = new Map(agents.map((a) => [a.id, a]));
  const out = {};
  const codeIds = new Set();
  for (const step of playbook?.steps || []) {
    const saved = (step.default_agents || []).filter((id) => enabledMap.has(id));
    if (saved.length) {
      out[step.key] = [...saved];
      if (step.key === "code") saved.forEach((id) => codeIds.add(id));
      continue;
    }
    if (!agents.length) {
      out[step.key] = [];
      continue;
    }
    const hints = (step.skill_hints || []).map((x) => String(x).toLowerCase());
    const ranked = [...agents].sort((a, b) => {
      const score = (ag) => {
        let sc = ag.online ? 100 : 0;
        if (step.prefer_leader && ag.role === "leader") sc += 60;
        if (!step.prefer_leader && ag.role !== "leader") sc += 15;
        const sk = new Set((ag.skills || []).map((x) => String(x).toLowerCase()));
        const blob = `${ag.summary || ""} ${ag.name || ""} ${ag.worker_key || ""}`.toLowerCase();
        for (const h of hints) {
          if (sk.has(h)) sc += 25;
          else if (blob.includes(h)) sc += 10;
        }
        if (step.key === "verify" && codeIds.has(ag.id)) sc -= 40;
        return sc;
      };
      return score(b) - score(a);
    });
    if (step.mode === "parallel") {
      const workers = ranked.filter((a) => a.role !== "leader");
      const pool = workers.length >= 2 ? workers : ranked;
      out[step.key] = pool.slice(0, Math.min(2, pool.length)).map((a) => a.id);
    } else {
      const pick = ranked[0]?.id ? [ranked[0].id] : [];
      out[step.key] = pick;
      if (step.key === "code" && pick[0]) codeIds.add(pick[0]);
    }
  }
  return out;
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
    ...(Array.isArray(agent.skills) ? agent.skills : []),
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
          ${
            agent.default_model
              ? `<span class="chip chip-model">${escapeHtml(agent.default_model)}</span>`
              : agent.detected_model
                ? `<span class="chip chip-model chip-model-auto" title="跟随工具默认模型">自动 · ${escapeHtml(agent.detected_model)}</span>`
                : ""
          }
          ${agent.default_thinking ? `<span class="chip chip-thinking" title="默认思考等级">${escapeHtml(agent.default_thinking)}</span>` : ""}
        </div>
        <div class="muted truncate" style="font-size:11px;margin-top:2px">${escapeHtml(sub)}</div>
        ${constraintHtml}
      </div>
    </label>
  `;
}

const ALL_THINKING_LEVELS = ["off", "low", "medium", "high", "max"];

function renderQuickModelThinkingRow(agents, selectedTargets) {
  const selectedIds = [...selectedTargets];
  const selectedCount = selectedIds.length;
  const singleAgent = selectedCount === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;

  const thinkingUnsupported = Boolean(
    singleAgent &&
      (singleAgent.thinking_supported === false ||
        (singleAgent.thinking_supported === undefined &&
          singleAgent.kind === "device-worker" &&
          Array.isArray(singleAgent.thinking_levels) &&
          singleAgent.thinking_levels.length === 0))
  );
  const thinkingLevels =
    singleAgent &&
    singleAgent.kind === "device-worker" &&
    Array.isArray(singleAgent.thinking_levels) &&
    singleAgent.thinking_levels.length > 0
      ? singleAgent.thinking_levels
      : ALL_THINKING_LEVELS;
  const effectiveThinking = thinkingLevels.includes(draftThinkingLevel) ? draftThinkingLevel : "";

  const thinkingHtml = `
    <label class="field">
      <span>思考等级</span>
      ${
        thinkingUnsupported
          ? `<select name="thinking_level" id="dispatch-thinking-select" disabled>
              <option value="" selected>该工具不支持</option>
            </select>`
          : `<select name="thinking_level" id="dispatch-thinking-select">
              <option value="" ${!effectiveThinking ? "selected" : ""}>跟随默认</option>
              ${thinkingLevels
                .map((lv) => `<option value="${escapeHtml(lv)}" ${effectiveThinking === lv ? "selected" : ""}>${escapeHtml(lv)}</option>`)
                .join("")}
            </select>`
      }
    </label>
  `;

  if (selectedCount >= 2) {
    return `
      ${thinkingHtml}
      <div class="field">
        <span>模型</span>
        <div class="muted dispatch-multi-model-hint">多选时各 Agent 使用各自默认模型</div>
      </div>
    `;
  }

  const catalogEntries = [];
  const seenModelIds = new Set();
  const pushModelEntry = (id, label = "") => {
    const clean = String(id || "").trim();
    if (!clean || seenModelIds.has(clean)) return;
    seenModelIds.add(clean);
    catalogEntries.push({ id: clean, label: String(label || "").trim() });
  };
  if (singleAgent) {
    pushModelEntry(singleAgent.detected_model);
    if (Array.isArray(singleAgent.model_catalog)) {
      for (const m of singleAgent.model_catalog) {
        if (m && typeof m === "object") pushModelEntry(m.id, m.label);
        else pushModelEntry(m);
      }
    }
    if (Array.isArray(singleAgent.models)) {
      for (const m of singleAgent.models) pushModelEntry(m);
    }
  }
  const candidateModels = catalogEntries.map((m) => m.id);
  const strictCatalogIds = singleAgent?.capabilities_reported
    ? [
        ...new Set([
          ...(Array.isArray(singleAgent.model_catalog) ? singleAgent.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean) : []),
          ...(Array.isArray(singleAgent.models) ? singleAgent.models.map((m) => String(m || "").trim()).filter(Boolean) : []),
        ]),
      ]
    : [];
  const modelMismatch = Boolean(
    singleAgent?.capabilities_reported &&
      strictCatalogIds.length > 0 &&
      draftModel.trim() &&
      !strictCatalogIds.includes(draftModel.trim())
  );
  const hintModel = singleAgent ? singleAgent.default_model || singleAgent.detected_model || "" : "";
  const modelPlaceholder = hintModel ? `跟随 Agent 默认（${hintModel}）` : "跟随 Agent 默认";

  return `
    ${thinkingHtml}
    <label class="field">
      <span>模型（可选）</span>
      <input
        type="text"
        name="model"
        id="dispatch-model-input"
        list="dispatch-model-list"
        value="${escapeHtml(draftModel)}"
        placeholder="${escapeHtml(modelPlaceholder)}"
      />
      <datalist id="dispatch-model-list">
        ${catalogEntries
          .map((m) => `<option value="${escapeHtml(m.id)}"${m.label && m.label !== m.id ? ` label="${escapeHtml(m.label)}"` : ""}></option>`)
          .join("")}
      </datalist>
      <div id="dispatch-model-hint" class="muted ${modelMismatch ? "" : "hidden"}" style="font-size:11px;color:var(--warning);margin-top:4px">${
        modelMismatch
          ? `提示：「${escapeHtml(draftModel.trim())}」不在该节点已上报的模型目录中（可用：${escapeHtml(strictCatalogIds.slice(0, 6).join("、"))}）`
          : ""
      }</div>
    </label>
  `;
}

function renderWorkflowThinkingSelect() {
  return `
    <label class="row" style="font-size:12px;gap:6px">
      <span class="muted">思考等级</span>
      <select name="thinking_level" style="width:auto;padding:4px 8px;font-size:12px">
        <option value="" ${!draftThinkingLevel ? "selected" : ""}>跟随默认</option>
        ${ALL_THINKING_LEVELS.map(
          (lv) => `<option value="${lv}" ${draftThinkingLevel === lv ? "selected" : ""}>${lv}</option>`
        ).join("")}
      </select>
    </label>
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

function renderQuickModeBody(agents, groups, preselect, contextId) {
  const selectedTargets = draftQuickTargets || preselect;
  const defaultSum = draftSummarizeBy || "";
  const checkedCount = selectedTargets.size;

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
                  `<option value="${escapeHtml(a.id)}" ${defaultSum === a.id ? "selected" : ""}>自动交给「${escapeHtml(a.name)}」汇总${a.role === "leader" ? "（推荐 · 总管）" : ""}</option>`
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

    <label class="field">
      <span>要做什么 *</span>
      <textarea name="input_text" rows="4" placeholder="描述你想让 Agent 完成的目标和要求..." required>${escapeHtml(draftGoal)}</textarea>
    </label>

    <div id="dispatch-quick-opts" class="dispatch-quick-opts">
      ${renderQuickModelThinkingRow(agents, selectedTargets)}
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
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>立即发送</button>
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
    const rawSuggested =
      activePb.suggested_agents && typeof activePb.suggested_agents === "object"
        ? activePb.suggested_agents
        : suggestStepAgentsClient(activePb, agents);
    tplStepAgents = {};
    for (const [k, list] of Object.entries(rawSuggested)) {
      tplStepAgents[k] = Array.isArray(list) ? [...list] : [];
    }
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
                    : `<div class="step-agent-pills">
                        ${agents
                          .map(
                            (ag) => `
                          <label class="step-agent-pill">
                            <input type="checkbox" data-tpl-step-agent="${escapeHtml(st.key)}" value="${escapeHtml(ag.id)}" ${selectedSet.has(ag.id) ? "checked" : ""} />
                            ${agentAvatar(ag, { size: "xs" })}
                            <span>${escapeHtml(ag.name)}</span>
                          </label>
                        `
                          )
                          .join("")}
                      </div>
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
        ${renderWorkflowThinkingSelect()}
        <label class="row" style="font-size:12px;cursor:pointer">
          <input type="checkbox" name="save_step_defaults" value="1" />
          <span>记住这次的 Agent 分配到该模板，下次直接一键用</span>
        </label>
      </div>
      <button type="submit" id="dispatch-submit-btn" class="btn btn-primary" ${agents.length ? "" : "disabled"}>按模板开始协作</button>
    </div>
  `;
}

function renderCustomModeBody(agents) {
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
                    <span class="pill ${selectedSet.size > 1 ? "pill-primary" : ""}">第 ${idx + 1} 步</span>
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
                <div class="step-agent-pills">
                  ${agents
                    .map(
                      (ag) => `
                    <label class="step-agent-pill">
                      <input type="checkbox" data-custom-step-agent="${idx}" value="${escapeHtml(ag.id)}" ${selectedSet.has(ag.id) ? "checked" : ""} />
                      ${agentAvatar(ag, { size: "xs" })}
                      <span>${escapeHtml(ag.name)}</span>
                    </label>
                  `
                    )
                    .join("")}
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
        ${renderWorkflowThinkingSelect()}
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
  const groups = groupEnabledAgents(agents, devices);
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
    const modelEl = root.querySelector("#dispatch-model-input");
    if (modelEl) draftModel = modelEl.value;
    const thinkingEl = root.querySelector('select[name="thinking_level"]');
    if (thinkingEl && !thinkingEl.disabled) draftThinkingLevel = thinkingEl.value;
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
    if (!fileListEl) return;
    if (!pendingFiles.length) {
      fileListEl.innerHTML = "";
      return;
    }
    fileListEl.innerHTML = pendingFiles
      .map(
        (f, idx) => `
      <span class="attachment-chip">
        <span>📎</span>
        <span class="attachment-name truncate">${escapeHtml(f.name)}</span>
        <span class="attachment-size">${escapeHtml(formatBytes(f.size))}</span>
        <button type="button" class="btn btn-ghost btn-sm attachment-action-btn" data-remove-dispatch-file="${idx}" title="移除">×</button>
      </span>
    `
      )
      .join("");
    fileListEl.querySelectorAll("[data-remove-dispatch-file]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.getAttribute("data-remove-dispatch-file"));
        if (Number.isInteger(idx) && idx >= 0) {
          pendingFiles.splice(idx, 1);
          renderPendingFiles();
        }
      });
    });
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
    appendPendingFiles(fileInputEl.files);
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
    appendPendingFiles(e.dataTransfer?.files);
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

  const bindQuickModelThinkingEvents = () => {
    root.querySelector("#dispatch-model-input")?.addEventListener("input", (e) => {
      draftModel = e.target.value;
      const hintEl = root.querySelector("#dispatch-model-hint");
      if (!hintEl) return;
      const selectedIds = Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value);
      const single = selectedIds.length === 1 ? agents.find((a) => a.id === selectedIds[0]) || null : null;
      const allowed = single?.capabilities_reported
        ? [
            ...new Set([
              ...(Array.isArray(single.model_catalog) ? single.model_catalog.map((m) => String(m?.id || "").trim()).filter(Boolean) : []),
              ...(Array.isArray(single.models) ? single.models.map((m) => String(m || "").trim()).filter(Boolean) : []),
            ]),
          ]
        : [];
      const val = draftModel.trim();
      if (single?.capabilities_reported && allowed.length > 0 && val && !allowed.includes(val)) {
        hintEl.textContent = `提示：「${val}」不在该节点已上报的模型目录中（可用：${allowed.slice(0, 6).join("、")}）`;
        hintEl.classList.remove("hidden");
      } else {
        hintEl.textContent = "";
        hintEl.classList.add("hidden");
      }
    });
    root.querySelector("#dispatch-thinking-select")?.addEventListener("change", (e) => {
      draftThinkingLevel = e.target.value;
    });
  };
  bindQuickModelThinkingEvents();

  const syncQuickSummarizeBox = () => {
    const checkedIds = Array.from(root.querySelectorAll('input[name="targets"]:checked')).map((el) => el.value);
    const checked = checkedIds.length;
    draftQuickTargets = new Set(checkedIds);
    const box = root.querySelector("#dispatch-summarize-box");
    const cntEl = root.querySelector("#dispatch-selected-count");
    if (cntEl) cntEl.textContent = String(checked);
    if (box) box.classList.toggle("hidden", checked < 2);

    const modelEl = root.querySelector("#dispatch-model-input");
    if (modelEl) draftModel = modelEl.value;
    const thinkingEl = root.querySelector("#dispatch-thinking-select");
    if (thinkingEl && !thinkingEl.disabled) draftThinkingLevel = thinkingEl.value;

    const optsBox = root.querySelector("#dispatch-quick-opts");
    if (optsBox) {
      optsBox.innerHTML = renderQuickModelThinkingRow(agents, draftQuickTargets);
      bindQuickModelThinkingEvents();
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
  root.querySelector("#btn-add-custom-step")?.addEventListener("click", () => {
    syncAllDrafts();
    const n = customSteps.length + 1;
    customSteps.push({ key: nextCustomStepKey(), name: `第 ${n} 步`, agents: [], instruction: "", confirm_after: false });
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
        if (submitBtn) submitBtn.disabled = true;
        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = "正在发送...";

        const summarizeBy = targets.length >= 2 ? String(fd.get("summarize_by") || "").trim() : "";
        const summarizePrompt = summarizeBy ? String(fd.get("summarize_prompt") || "").trim() : "";
        const modelVal = targets.length === 1 ? String(fd.get("model") || "").trim() : "";
        const thinkingVal = String(fd.get("thinking_level") || "").trim();
        const res = await api.dispatchTask({
          to: targets,
          title: String(fd.get("title") || "").trim(),
          input_text: String(fd.get("input_text") || "").trim(),
          context_id: String(fd.get("context_id") || "").trim() || undefined,
          ...(modelVal ? { model: modelVal } : {}),
          ...(thinkingVal ? { thinking_level: thinkingVal } : {}),
          priority: Number(fd.get("priority") || 5),
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
          ...(summarizePrompt ? { summarize_prompt: summarizePrompt } : {}),
          ...(uploadedAttachments.length ? { attachments: uploadedAttachments } : {}),
        });
        resetDispatchModalState();
        const warnSuffix = Array.isArray(res.warnings) && res.warnings.length ? `（提示：${res.warnings[0]}）` : "";
        showToast(res.workflow_run ? `已发起多人并行 + 自动汇总协作${warnSuffix}` : `已派发 ${res.tasks.length} 个任务${warnSuffix}`);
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
        const wfThinking = String(fd.get("thinking_level") || "").trim();
        const res = await api.startWorkflow({
          playbook_id: activePb.id,
          goal_text: goalText,
          steps: activeSteps,
          ...(wfThinking ? { thinking_level: wfThinking } : {}),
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
        const stepsPayload = customSteps.map((st, idx) => ({
          key: st.key || `step-${idx + 1}`,
          name: String(st.name || `第 ${idx + 1} 步`).trim(),
          mode: (st.agents || []).length > 1 ? "parallel" : "single",
          agents: st.agents || [],
          instruction: String(st.instruction || "").trim(),
          confirm_after: Boolean(st.confirm_after),
          optional: false,
        }));
        for (const st of stepsPayload) {
          if (!st.agents.length) {
            showToast(`请为「${st.name}」至少选择 1 位执行 Agent`, true);
            return;
          }
        }
        if (submitBtn) submitBtn.disabled = true;

        const uploadedAttachments = await uploadAllPending();
        if (submitBtn) submitBtn.textContent = "正在启动协作...";
        const wfThinking = String(fd.get("thinking_level") || "").trim();
        const res = await api.startWorkflow({
          goal_text: goalText,
          steps: stepsPayload,
          ...(wfThinking ? { thinking_level: wfThinking } : {}),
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
