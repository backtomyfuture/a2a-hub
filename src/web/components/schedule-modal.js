import { api } from "../api.js";
import { uiIcon } from "../icons.js";
import { setState, store } from "../state.js";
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
  createHubFormDraft,
  EDGE_EVERY_PRESETS,
  renderHubAdvancedDetails,
  renderHubCheckSection,
  renderHubCoordinatorSection,
  renderHubNotifyRuleSection,
  renderHubStepsEditor,
  renderHubSummarizeSection,
  renderHumanTimePicker,
  resolveScheduleCoordinatorEligibility,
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
  const playbooks = store.state?.playbooks || [];
  if (mode === "hub") {
    modalDraft = createHubFormDraft({ existing: null, prefill, agents, playbooks });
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
  const playbooks = store.state?.playbooks || [];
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
        playbooks,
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
              <h2 style="margin:0;font-size:18px">${uiIcon("clock", 18)} 新建定时任务</h2>
              ${hasPrefill ? `<span class="pill pill-primary">已从任务记录预填</span>` : ""}
            </div>
            <button type="button" class="btn btn-ghost btn-sm" id="sch-modal-close">关闭</button>
          </div>

          <form id="sch-modal-hub-form" class="stack-md">
            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">1</span> 什么时候运行？</div>
              <div data-sch-time-slot>${renderHumanTimePicker(draft, { isCreate: true })}</div>
              <div data-sch-check-slot style="margin-top:10px">${renderHubCheckSection(draft)}</div>
            </div>

            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">2</span> 任务目标与名称</div>
              <div class="stack-sm">
                <label class="field">
                  <span>任务目标 *</span>
                  <textarea name="input_text" data-sch-goal-input rows="3" placeholder="直接写任务内容，例如：每天检查仓库未合并 PR 与单测状态并汇总..." ${goalRequired ? "required" : ""}>${escapeHtml(draft.inputText)}</textarea>
                </label>
                <label class="field">
                  <span>任务名称（选填，留空自动截取目标前 22 字）</span>
                  <input type="text" name="name" data-sch-name-input value="${escapeHtml(draft.name)}" placeholder="例如：每日代码巡检" />
                </label>
              </div>
            </div>

            <div class="sch-wizard-step">
              <div class="sch-wizard-title"><span class="sch-step-num">3</span> 执行步骤</div>
              <div data-sch-steps-slot>${renderHubStepsEditor(draft, agents, devices, playbooks)}</div>
              <div data-sch-coordinator-slot style="margin-top:10px">${renderHubCoordinatorSection(draft, agents)}</div>
            </div>

            <div class="sch-wizard-step" data-sch-summarize-step style="border-bottom:none;padding-bottom:2px">
              <div class="sch-wizard-title"><span class="sch-step-num">4</span> 收尾与通知（可选）</div>
              ${renderHubSummarizeSection(draft, agents)}
              <div data-sch-notify-slot style="margin-top:10px">${renderHubNotifyRuleSection(draft)}</div>
            </div>

            ${renderHubAdvancedDetails(draft, { isCreate: true })}

            <div class="row-between" style="flex-wrap:wrap;gap:10px;padding-top:4px">
              <label class="row" style="font-size:12px;cursor:pointer">
                <input type="checkbox" name="run" data-sch-run-after ${draft.runAfterSave ? "checked" : ""} />
                <span>保存后立刻试跑一次</span>
              </label>
              <div class="row">
                <button type="button" class="btn btn-secondary" id="sch-modal-cancel">取消</button>
                <button type="submit" class="btn btn-primary" data-sch-submit-btn ${agents.length ? "" : "disabled"}>${draft.triggerMode === "event" ? "创建事件触发器" : "开启定时任务"}</button>
              </div>
            </div>
          </form>
        </div>
      </div>
    `;

    bindBackdropClose(root.querySelector("[data-modal-backdrop]"), closeModal);
    root.querySelector("#sch-modal-close")?.addEventListener("click", closeModal);
    root.querySelector("#sch-modal-cancel")?.addEventListener("click", closeModal);
    bindHubFormEvents(root, draft, { agents, devices, playbooks, isCreate: true });

    root.querySelector("#sch-modal-hub-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const payload = buildHubSchedulePayload(draft, { isCreate: true });
        const res = await api.createSchedule(payload);
        if (res?.hook?.token && res?.schedule?.id) {
          primeScheduleHookCache(res.schedule.id, res.hook);
          closeModal();
          showToast("事件触发器已创建，请在右侧复制 Webhook 地址与令牌");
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
            showToast(`触发器已创建，但刷新列表失败：${refreshErr?.message || "请稍后刷新"}`, true);
          }
          setState({
            selectedScheduleKey: `${res.schedule.agent_id || "__hub__"}:::${res.schedule.id}`,
            scheduleDrawerTab: "hook",
          });
          return;
        }
        closeModal();
        showToast(payload.run ? "定时任务已开启并开始试跑" : "定时任务已开启");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    return;
  }

  // mode === "edge": 接入外部自管打卡
  const externalFirst = [...agents].sort((a, b) => (a.kind === "device-worker" ? 1 : 0) - (b.kind === "device-worker" ? 1 : 0));
  if (!edgeDraft.agentId && externalFirst[0]) edgeDraft.agentId = externalFirst[0].id;
  const effId = edgeDraft.id || slugifyScheduleId(edgeDraft.name || "my-job", "my-job");
  const snippets = buildEdgeQuickSnippets({
    hubUrl: store.state?.hub_url,
    schId: effId,
    schName: edgeDraft.name || "我的定时任务",
    every: edgeDraft.every || "1d",
  });

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-card sch-modal-card">
        <div class="row-between" style="margin-bottom:10px">
          <h2 style="margin:0;font-size:18px">${uiIcon("link", 18)} 接入外部自管定时打卡</h2>
          <button type="button" class="btn btn-ghost btn-sm" id="sch-modal-close">关闭</button>
        </div>
        <div class="muted" style="font-size:12px;margin-bottom:14px">
          适合自带定时能力的 Bot 或本机脚本：<strong>不用提前建表</strong>，只需让它在跑完后顺手调一次中台打卡接口，首次上报即自动建档监控。
        </div>

        <form id="sch-modal-edge-form" class="stack-md">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px">
            <label class="field">
              <span>哪个 Agent 自己跑</span>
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
              <span>任务名称</span>
              <input type="text" name="name" id="edge-modal-name" value="${escapeHtml(edgeDraft.name)}" placeholder="例如：每日巡检汇报" required />
            </label>
            <label class="field">
              <span>简短英文代号</span>
              <input type="text" name="id" id="edge-modal-id" value="${escapeHtml(edgeDraft.id)}" placeholder="${escapeHtml(effId)}" />
            </label>
            <label class="field">
              <span>预期多久跑一次</span>
              <select name="every" id="edge-modal-every">
                ${EDGE_EVERY_PRESETS.map(
                  (p) => `<option value="${escapeHtml(p.id)}" ${edgeDraft.every === p.id ? "selected" : ""}>${escapeHtml(p.label)}</option>`
                ).join("")}
              </select>
            </label>
          </div>

          <div class="stack-sm" style="background:var(--surface-2);padding:12px;border-radius:10px">
            <div class="row-between">
              <span style="font-size:12px;font-weight:600">方式 A：粘贴到云端助手的定时指令末尾</span>
              <button type="button" class="btn btn-secondary btn-sm" id="edge-modal-copy-bot">复制提示词</button>
            </div>
            <div class="code-box" id="edge-modal-bot-box" style="max-height:92px">${escapeHtml(snippets.botPrompt)}</div>

            <div class="row-between" style="margin-top:6px">
              <span style="font-size:12px;font-weight:600">方式 B：用 ah schedule run 包裹本地脚本（0 Token）</span>
              <button type="button" class="btn btn-secondary btn-sm" id="edge-modal-copy-cli">复制命令</button>
            </div>
            <div class="code-box" id="edge-modal-cli-box" style="max-height:70px">${escapeHtml(snippets.cliWrap)}</div>
          </div>

          <div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:end">
            <label class="field">
              <span>备注说明（可选）</span>
              <input type="text" name="summary" value="${escapeHtml(edgeDraft.summary)}" placeholder="例如：每天定时巡检并汇报异常" />
            </label>
            <label class="row" style="font-size:12px;cursor:pointer;padding-bottom:8px">
              <input type="checkbox" name="triggerable" value="1" ${edgeDraft.triggerable ? "checked" : ""} />
              <span>支持反向立即触发</span>
            </label>
          </div>

          <div class="row-between" style="flex-wrap:wrap;gap:10px">
            <button type="button" class="btn btn-secondary" id="sch-modal-cancel">仅复制代码，稍后首次打卡建档</button>
            <button type="submit" class="btn btn-primary" ${externalFirst.length ? "" : "disabled"}>提前登记到监控列表</button>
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
    const next = buildEdgeQuickSnippets({
      hubUrl: store.state?.hub_url,
      schId: nextId,
      schName: edgeDraft.name || nextId,
      every: edgeDraft.every,
    });
    const botEl = root.querySelector("#edge-modal-bot-box");
    const cliEl = root.querySelector("#edge-modal-cli-box");
    if (botEl) botEl.textContent = next.botPrompt;
    if (cliEl) cliEl.textContent = next.cliWrap;
  };
  root.querySelector("#edge-modal-agent")?.addEventListener("change", syncEdgeSnippets);
  root.querySelector("#edge-modal-name")?.addEventListener("input", syncEdgeSnippets);
  root.querySelector("#edge-modal-id")?.addEventListener("input", syncEdgeSnippets);
  root.querySelector("#edge-modal-every")?.addEventListener("change", syncEdgeSnippets);

  root.querySelector("#edge-modal-copy-bot")?.addEventListener("click", () => {
    void copyText(root.querySelector("#edge-modal-bot-box")?.textContent || "", "已复制提示词");
  });
  root.querySelector("#edge-modal-copy-cli")?.addEventListener("click", () => {
    void copyText(root.querySelector("#edge-modal-cli-box")?.textContent || "", "已复制包装命令");
  });

  root.querySelector("#sch-modal-edge-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget || e.target);
    const agentId = String(fd.get("agent_id") || "").trim();
    const name = String(fd.get("name") || "").trim() || "外部定时";
    const schId = String(fd.get("id") || "").trim() || slugifyScheduleId(name, "edge");
    const payload = {
      name,
      driver: "edge",
      every: String(fd.get("every") || "1d"),
      summary: String(fd.get("summary") || "").trim(),
      triggerable: Boolean(fd.get("triggerable")),
    };
    try {
      await api.upsertSchedule(schId, payload, agentId);
      closeModal();
      showToast("已登记外部定时监控");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}
