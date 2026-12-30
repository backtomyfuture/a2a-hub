import { api } from "../api.js";
import { isEn, tr } from "../i18n.js";
import { uiIcon } from "../icons.js";
import { registerUiModule, setState, store } from "../state.js";
import {
  agentDisplayName,
  bindBackdropClose,
  copyText,
  escapeHtml,
  showToast,
} from "../utils.js";
import {
  areAllStepsPureScript,
  bindHubFormEvents,
  buildEdgeQuickSnippets,
  buildHubSchedulePayload,
  clearHubFormError,
  createHubFormDraft,
  EDGE_EVERY_PRESETS,
  renderHubAdvancedWorkspace,
  renderHubNotifyQuickSection,
  renderHubWhoSection,
  renderHumanTimePicker,
  revealEventTriggerValidationError,
  revealHubFormValidationError,
  slugifyScheduleId,
} from "./schedule-form.js";
import { primeScheduleHookCache } from "./schedule-drawer.js";

let modalDraft = null;
let edgeDraft = {
  agentId: "",
  name: "",
  id: "",
  every: "1d",
  summary: "",
  triggerable: false,
};

export function resetScheduleModalState(mode = "hub", prefill = null) {
  const agents = store.state?.agents || [];
  if (mode === "hub") {
    modalDraft = createHubFormDraft({ existing: null, prefill, agents });
  } else {
    const externalFirst = [...agents].sort((a, b) => (a.kind === "device-worker" ? 1 : 0) - (b.kind === "device-worker" ? 1 : 0));
    edgeDraft = {
      agentId: externalFirst[0]?.id || "",
      name: "",
      id: "",
      every: "1d",
      summary: "",
      triggerable: false,
    };
  }
}

export function renderScheduleModal(root, refreshFn) {
  const mode = store.showScheduleModal;
  if (!mode) {
    root.innerHTML = "";
    return;
  }

  const agents = store.state?.agents || [];
  const devices = store.state?.devices || [];
  const closeModal = () => {
    modalDraft = null;
    setState({ showScheduleModal: null, scheduleModalPrefill: null });
  };

  if (mode === "hub") {
    if (!modalDraft) {
      modalDraft = createHubFormDraft({
        existing: null,
        prefill: store.scheduleModalPrefill || null,
        agents,
      });
    }
    const draft = modalDraft;
    const hasPrefill = Boolean(store.scheduleModalPrefill);
    const goalRequired = !areAllStepsPureScript(draft, new Map(agents.map((a) => [a.id, a])));

    root.innerHTML = `
      <div class="modal-backdrop" data-modal-backdrop>
        <div class="modal-card sch-modal-card">
          <div class="row-between" style="margin-bottom:14px">
            <div class="row" style="gap:8px">
              <h2 style="margin:0;font-size:18px">${uiIcon("clock", 18)} ${tr("新建自动化", "New Automation")}</h2>
              ${hasPrefill ? `<span class="pill pill-primary">${tr("已从任务记录预填", "Prefilled from task")}</span>` : ""}
            </div>
            <button type="button" class="btn btn-ghost btn-sm" id="sch-modal-close">${tr("关闭", "Close")}</button>
          </div>

          <form id="sch-modal-hub-form" class="stack-md" novalidate>
            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">1</span> ${tr("什么时候", "When")}</div>
              <div data-sch-time-slot>${renderHumanTimePicker(draft, { isCreate: true })}</div>
            </div>

            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">2</span> ${tr("做什么", "What")}</div>
              <div class="stack-sm">
                <label class="field">
                  <span>${tr("任务目标", "Task goal")}${goalRequired ? " *" : tr("（快捷命令可留空）", " (optional for quick scripts)")}</span>
                  <textarea name="input_text" data-sch-goal-input rows="3" placeholder="${tr("直接写要完成的事情，例如：检查仓库未合并 PR 与单测状态并汇总...", "Describe what should be done, e.g. Check open PRs and test status, then summarize...")}" ${goalRequired ? "required" : ""}>${escapeHtml(draft.inputText)}</textarea>
                </label>
                <label class="field">
                  <span>${tr("任务名称（选填，留空自动取目标前 22 字）", "Automation name (optional; defaults to start of goal)")}</span>
                  <input type="text" name="name" data-sch-name-input value="${escapeHtml(draft.name)}" placeholder="${tr("例如：每日代码巡检", "e.g. Daily Code Check")}" />
                </label>
              </div>
            </div>

            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">3</span> ${tr("谁来做", "Who")}</div>
              <div data-sch-who-slot>${renderHubWhoSection(draft, agents, devices)}</div>
            </div>

            <div class="sch-wizard-step" style="border-bottom:none;padding-bottom:2px">
              <div class="sch-wizard-title"><span class="sch-step-num">4</span> ${tr("何时提醒", "Notifications")}</div>
              <div data-sch-notify-quick-slot>${renderHubNotifyQuickSection(draft)}</div>
            </div>

            ${renderHubAdvancedWorkspace(draft, { agents, devices, isCreate: true })}

            <div class="error-banner auto-form-error-banner hidden" role="alert" data-sch-form-error></div>

            <div class="row-between" style="flex-wrap:wrap;gap:10px;padding-top:4px">
              <label class="row" style="font-size:12px;cursor:pointer">
                <input type="checkbox" name="run" data-sch-run-after ${draft.runAfterSave ? "checked" : ""} />
                <span>${tr("保存后立刻试跑一次", "Run once right after saving")}</span>
              </label>
              <div class="row">
                <button type="button" class="btn btn-secondary" id="sch-modal-cancel">${tr("取消", "Cancel")}</button>
                <button type="submit" class="btn btn-primary" data-sch-submit-btn ${agents.length ? "" : "disabled"}>${draft.triggerMode === "event" ? tr("创建事件触发器", "Create Event Trigger") : tr("开启定时任务", "Create Automation")}</button>
              </div>
            </div>
          </form>
        </div>
      </div>
    `;

    bindBackdropClose(root.querySelector("[data-modal-backdrop]"), closeModal);
    root.querySelector("#sch-modal-close")?.addEventListener("click", closeModal);
    root.querySelector("#sch-modal-cancel")?.addEventListener("click", closeModal);
    bindHubFormEvents(root, draft, { agents, devices, isCreate: true });

    root.querySelector("#sch-modal-hub-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearHubFormError(root);
      try {
        const payload = buildHubSchedulePayload(draft, { isCreate: true });
        const res = await api.createSchedule(payload);
        if (res?.hook?.token && res?.schedule?.id) {
          primeScheduleHookCache(res.schedule.id, res.hook);
          closeModal();
          showToast(tr("事件触发器已创建，请在右侧复制 Webhook 地址与令牌", "Event trigger created. Copy the Webhook URL and token on the right."));
          try {
            await refreshFn();
          } catch (refreshErr) {
            const curSchedules = Array.isArray(store.state?.schedules) ? store.state.schedules : [];
            const agentKey = res.schedule.agent_id || "__hub__";
            if (!curSchedules.some((s) => s.id === res.schedule.id && (s.agent_id || "__hub__") === agentKey)) {
              setState({
                state: {
                  ...(store.state || {}),
                  schedules: [res.schedule, ...curSchedules],
                },
              });
            }
            showToast(
              isEn()
                ? `Trigger created, but failed to refresh list: ${refreshErr?.message || "please refresh later"}`
                : `触发器已创建，但刷新列表失败：${refreshErr?.message || "请稍后刷新"}`,
              true
            );
          }
          setState({
            selectedScheduleKey: `${res.schedule.agent_id || "__hub__"}:::${res.schedule.id}`,
            scheduleDrawerTab: "hook",
          });
          return;
        }
        closeModal();
        showToast(
          payload.run
            ? tr("定时任务已开启并开始试跑", "Automation created and test run started")
            : tr("定时任务已开启", "Automation created")
        );
        await refreshFn();
      } catch (err) {
        revealEventTriggerValidationError(root, draft);
        revealHubFormValidationError(root, draft, err);
        showToast(err.message, true);
      }
    });
    return;
  }

  // mode === "edge": 接入外部自管打卡
  const externalFirst = [...agents].sort((a, b) => (a.kind === "device-worker" ? 1 : 0) - (b.kind === "device-worker" ? 1 : 0));
  if (!edgeDraft.agentId && externalFirst[0]) edgeDraft.agentId = externalFirst[0].id;
  const selectedEdgeAgent = externalFirst.find((a) => a.id === edgeDraft.agentId) || null;
  const effId = edgeDraft.id || slugifyScheduleId(edgeDraft.name || "my-job", "my-job");
  const snippets = buildEdgeQuickSnippets({
    hubUrl: store.state?.hub_url,
    schId: effId,
    schName: edgeDraft.name || tr("我的定时任务", "My Scheduled Job"),
    every: edgeDraft.every || "1d",
    agent: selectedEdgeAgent,
    templates: store.templates || [],
    isExisting: false,
  });

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-card sch-modal-card">
        <div class="row-between" style="margin-bottom:10px">
          <h2 style="margin:0;font-size:18px">${uiIcon("link", 18)} ${tr("接入助手上报", "Connect Agent Check-in")}</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="sch-modal-close">${tr("关闭", "Close")}</button>
        </div>
        <div class="muted" style="font-size:12px;margin-bottom:14px">
          ${tr("适用于自行定时运行的助手或本机脚本。让它在运行结束后上报结果，首次上报时会自动创建记录。", "For agents or local scripts with their own scheduler. Report results after each run — the record is created automatically on first check-in.")}
        </div>

        <form id="sch-modal-edge-form" class="stack-md">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px">
            <label class="field">
              <span>${tr("哪个 Agent 自己跑", "Reporting Agent")}</span>
              <select name="agent_id" id="edge-modal-agent" required>
                ${externalFirst
                  .map(
                    (a) =>
                      `<option value="${escapeHtml(a.id)}" ${edgeDraft.agentId === a.id ? "selected" : ""}>${escapeHtml(agentDisplayName(a, a.id))}</option>`
                  )
                  .join("")}
              </select>
            </label>
            <label class="field">
              <span>${tr("任务名称", "Job Name")}</span>
              <input type="text" name="name" id="edge-modal-name" value="${escapeHtml(edgeDraft.name)}" placeholder="${tr("例如：每日巡检汇报", "e.g. Daily Health Report")}" required />
            </label>
            <label class="field">
              <span>${tr("简短英文代号", "Short ID")}</span>
              <input type="text" name="id" id="edge-modal-id" value="${escapeHtml(edgeDraft.id)}" placeholder="${escapeHtml(effId)}" />
            </label>
            <label class="field">
              <span>${tr("预期多久跑一次", "Expected Frequency")}</span>
              <select name="every" id="edge-modal-every">
                ${EDGE_EVERY_PRESETS.map(
                  (p) => `<option value="${escapeHtml(p.id)}" ${edgeDraft.every === p.id ? "selected" : ""}>${escapeHtml(p.label)}</option>`
                ).join("")}
              </select>
            </label>
          </div>

          <div class="stack-sm" style="background:var(--surface-2);padding:12px;border-radius:10px">
            <div class="row-between">
              <span style="font-size:12px;font-weight:600">${tr("方式 A：粘贴到云端助手的定时指令末尾", "Option A: Append to your cloud agent's scheduled prompt")}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="edge-modal-copy-bot">${tr("复制提示词", "Copy Prompt")}</button>
            </div>
            <div class="code-box" id="edge-modal-bot-box" style="max-height:92px">${escapeHtml(snippets.botPrompt)}</div>
            <div class="muted ${snippets.isMcp && !snippets.mcpAuthorized ? "" : "hidden"}" id="edge-modal-mcp-hint" style="font-size:11px">
              ${tr("提示：该助手尚未完成 MCP 连接授权，请先在助手详情完成 MCP 连接后再发送这段指令。", "Note: This agent has not completed MCP authorization yet. Connect MCP in the agent drawer before sending this snippet.")}
            </div>

            <div class="row-between" style="margin-top:6px">
              <span style="font-size:12px;font-weight:600">${tr("方式 B：用 ah schedule run 包裹本地脚本（0 Token）", "Option B: Wrap a local script with ah schedule run (0 tokens)")}</span>
              <button type="button" class="btn btn-secondary btn-sm" id="edge-modal-copy-cli">${tr("复制命令", "Copy Command")}</button>
            </div>
            <div class="code-box" id="edge-modal-cli-box" style="max-height:70px">${escapeHtml(snippets.cliWrap)}</div>
          </div>

          <div class="auto-edge-remark-row">
            <label class="field">
              <span>${tr("备注说明（可选）", "Notes (optional)")}</span>
              <input type="text" name="summary" value="${escapeHtml(edgeDraft.summary)}" placeholder="${tr("例如：每天定时巡检并汇报异常", "e.g. Run daily checks and report anomalies")}" />
            </label>
            <label class="row" style="font-size:12px;cursor:pointer;padding-bottom:8px">
              <input type="checkbox" name="triggerable" value="1" ${edgeDraft.triggerable ? "checked" : ""} />
              <span>${tr("支持反向立即触发", "Support remote \"Run now\" trigger")}</span>
            </label>
          </div>

          <div class="row-between" style="flex-wrap:wrap;gap:10px">
            <button type="button" class="btn btn-secondary" id="sch-modal-cancel">${tr("关闭，首次上报时自动建档", "Close (auto-register on first check-in)")}</button>
            <button type="submit" class="btn btn-primary" ${externalFirst.length ? "" : "disabled"}>${tr("提前登记到监控列表", "Register in Monitor List")}</button>
          </div>
        </form>
      </div>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-modal-backdrop]"), closeModal);
  root.querySelector("#sch-modal-close")?.addEventListener("click", closeModal);
  root.querySelector("#sch-modal-cancel")?.addEventListener("click", closeModal);

  const syncEdgeSnippets = () => {
    edgeDraft.agentId = root.querySelector("#edge-modal-agent")?.value || edgeDraft.agentId;
    edgeDraft.name = root.querySelector("#edge-modal-name")?.value || "";
    edgeDraft.id = root.querySelector("#edge-modal-id")?.value || "";
    edgeDraft.every = root.querySelector("#edge-modal-every")?.value || "1d";
    const nextId = edgeDraft.id || slugifyScheduleId(edgeDraft.name || "my-job", "my-job");
    const nextAgent = externalFirst.find((a) => a.id === edgeDraft.agentId) || null;
    const next = buildEdgeQuickSnippets({
      hubUrl: store.state?.hub_url,
      schId: nextId,
      schName: edgeDraft.name || nextId,
      every: edgeDraft.every,
      agent: nextAgent,
      templates: store.templates || [],
      isExisting: false,
    });
    const botEl = root.querySelector("#edge-modal-bot-box");
    const cliEl = root.querySelector("#edge-modal-cli-box");
    const hintEl = root.querySelector("#edge-modal-mcp-hint");
    if (botEl) botEl.textContent = next.botPrompt;
    if (cliEl) cliEl.textContent = next.cliWrap;
    if (hintEl) hintEl.classList?.toggle?.("hidden", !(next.isMcp && !next.mcpAuthorized));
  };
  root.querySelector("#edge-modal-agent")?.addEventListener("change", syncEdgeSnippets);
  root.querySelector("#edge-modal-name")?.addEventListener("input", syncEdgeSnippets);
  root.querySelector("#edge-modal-id")?.addEventListener("input", syncEdgeSnippets);
  root.querySelector("#edge-modal-every")?.addEventListener("change", syncEdgeSnippets);

  root.querySelector("#edge-modal-copy-bot")?.addEventListener("click", () => {
    void copyText(root.querySelector("#edge-modal-bot-box")?.textContent || "", tr("已复制提示词", "Prompt copied"));
  });
  root.querySelector("#edge-modal-copy-cli")?.addEventListener("click", () => {
    void copyText(root.querySelector("#edge-modal-cli-box")?.textContent || "", tr("已复制包装命令", "Command copied"));
  });

  root.querySelector("#sch-modal-edge-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget || e.target);
    const agentId = String(fd.get("agent_id") || "").trim();
    const name = String(fd.get("name") || "").trim() || tr("外部定时", "External Schedule");
    const schId = String(fd.get("id") || "").trim() || slugifyScheduleId(name, "edge");
    const payload = {
      name,
      driver: "edge",
      expected_driver: "edge",
      every: String(fd.get("every") || "1d"),
      summary: String(fd.get("summary") || "").trim(),
      triggerable: Boolean(fd.get("triggerable")),
    };
    try {
      await api.upsertSchedule(schId, payload, agentId);
      closeModal();
      showToast(tr("已登记外部定时监控", "External schedule registered"));
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

registerUiModule("schedule-modal", { reset: resetScheduleModalState });
