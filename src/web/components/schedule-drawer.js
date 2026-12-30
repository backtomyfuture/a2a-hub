import { api } from "../api.js";
import { formatHumanSchedule } from "../cron-human.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { agentAvatar, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { registerUiModule, setState, store } from "../state.js";
import { projectReceiptReading } from "../thread-view-model.js";
import {
  agentDisplayName,
  bindBackdropClose,
  coordinatorStatusLabel,
  coordinatorStatusTone,
  copyText,
  escapeHtml,
  formatDateTime,
  formatDuration,
  formatInterval,
  showToast,
  stateLabel,
  workflowStatusLabel,
  workflowStatusTone,
} from "../utils.js";
import { resetDispatchModalState } from "./dispatch-modal.js";
import {
  areAllStepsPureScript,
  bindHubFormEvents,
  buildEdgeQuickSnippets,
  buildHookAiGuide,
  buildHookQuickSnippets,
  buildHubSchedulePayload,
  clearHubFormError,
  createHubFormDraft,
  EDGE_EVERY_PRESETS,
  formatEventTriggerSummary,
  isEventSchedule,
  isScheduleNotifyDeliveryIssue,
  renderHubAdvancedWorkspace,
  renderHubNotifyQuickSection,
  renderHubWhoSection,
  renderHumanTimePicker,
  resolveNotifyDeliveryStatus,
  revealEventTriggerValidationError,
  revealHubFormValidationError,
} from "./schedule-form.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "./workflow-actions.js";

// 按 schedule.id 缓存编辑草稿（切换标签不丢输入）；按 run_id 缓存本轮详情；按 schedule.id 缓存 Webhook 接入信息
const hubEditDraftCache = new Map();
const wfDetailCache = new Map();
const hookInfoCache = new Map();
const hookTokenVisible = new Set();
let runFetchSeq = 0;
let hookFetchSeq = 0;

export function primeScheduleHookCache(scheduleId, hook) {
  if (scheduleId && hook && typeof hook === "object") {
    hookInfoCache.set(String(scheduleId), hook);
  }
}

export function clearScheduleEditDraft(scheduleId = null) {
  if (scheduleId) hubEditDraftCache.delete(String(scheduleId));
  else hubEditDraftCache.clear();
}

export function clearScheduleDrawerCache() {
  hubEditDraftCache.clear();
  wfDetailCache.clear();
  hookInfoCache.clear();
  hookTokenVisible.clear();
}

export function getScheduleEditDraftSnapshot(scheduleId) {
  return hubEditDraftCache.get(String(scheduleId || "")) || null;
}

function findSelectedSchedule() {
  const key = store.selectedScheduleKey;
  if (!key) return null;
  const idx = key.indexOf(":::");
  if (idx === -1) return null;
  return (store.state?.schedules || []).find((s) => s.agent_id === key.slice(0, idx) && s.id === key.slice(idx + 3)) || null;
}

function resolveDrawerActiveTab(sch) {
  const cur = store.scheduleDrawerTab;
  if (sch?.driver === "hub") {
    const valid = isEventSchedule(sch) ? ["run", "hook", "edit", "history"] : ["run", "edit", "history"];
    return valid.includes(cur) ? cur : "run";
  }
  return ["edit", "history", "checkin"].includes(cur) ? cur : "edit";
}

function findLatestWorkflowRun(sch) {
  const runs = Array.isArray(sch?.recent_runs) ? sch.recent_runs : [];
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i]?.run_id) return runs[i];
  }
  return sch?.last_run?.run_id ? sch.last_run : null;
}

function findLatestRunId(sch) {
  const wf = findLatestWorkflowRun(sch);
  return wf?.run_id ? String(wf.run_id) : null;
}

function healthInfo(sch) {
  const h = sch.health || "idle";
  const isEdge = sch.driver === "edge";
  const isUnscheduledEdge = isEdge && sch.cadence_configured === false;
  if (h === "failing") return { dot: "is-fail", pill: "pill pill-danger", text: tr("上次失败", "Last Run Failed") };
  if (h === "attention") return { dot: "is-warn", pill: "pill pill-warning", text: tr("待你介入", "Needs Attention") };
  if (isUnscheduledEdge) {
    return { dot: "is-idle", pill: "pill", text: tr("仅记录打卡", "Log check-ins only") };
  }
  if (h === "paused") {
    return {
      dot: "is-idle",
      pill: "pill",
      text: isEdge ? tr("已关闭逾期提醒", "Overdue alerts off") : tr("已暂停运行", "Paused"),
    };
  }
  if (h === "running") return { dot: "is-run", pill: "pill pill-primary", text: tr("执行中", "Running") };
  if (h === "missed") return { dot: "is-fail", pill: "pill pill-danger", text: tr("超时未报", "Overdue") };
  if (isScheduleNotifyDeliveryIssue(sch)) {
    return { dot: "is-warn", pill: "pill pill-warning", text: tr("已完成，通知未送达", "Completed · Notification Failed") };
  }
  if (h === "healthy") {
    return {
      dot: "is-ok",
      pill: "pill pill-success",
      text: isEdge ? tr("正常监测", "Monitoring") : tr("正常", "Healthy"),
    };
  }
  return {
    dot: "is-idle",
    pill: "pill",
    text: sch.driver === "hub"
      ? (isEventSchedule(sch) ? tr("等待触发", "Waiting for Event") : tr("待运行", "Pending"))
      : tr("待首报", "Awaiting First Report"),
  };
}

function runStateText(state) {
  if (state === "noop") return tr("无新内容", "No new items");
  if (state === "skipped_overlap") return tr("跳过重入", "Skipped (overlap)");
  if (state === "skipped_paused") return tr("目标暂停跳过", "Skipped (target paused)");
  if (state === "debounced_canceled") return tr("防抖窗口内已取消", "Canceled in debounce window");
  if (state === "deduped") return tr("去重跳过", "Skipped (duplicate)");
  if (state === "dropped_overlap") return tr("重叠等待超时丢弃", "Dropped (overlap wait timeout)");
  return stateLabel(state);
}

function runDotClass(state) {
  if (state === "completed") return "is-ok";
  if (state === "failed" || state === "rejected" || state === "canceled") return "is-fail";
  if (state === "input-required" || state === "auth-required" || state === "dropped_overlap") return "is-warn";
  if (state === "working" || state === "submitted") return "is-run";
  return "is-idle";
}

function stepStatusInfo(status) {
  if (status === "completed") return { dot: "is-ok", text: tr("已完成", "Completed") };
  if (status === "running") return { dot: "is-run", text: tr("执行中", "Running") };
  if (status === "waiting_confirm") return { dot: "is-warn", text: tr("待你确认", "Awaiting Confirmation") };
  if (status === "paused_error") return { dot: "is-fail", text: tr("出错暂停", "Paused on Error") };
  if (status === "skipped") return { dot: "is-muted", text: tr("已跳过", "Skipped") };
  if (status === "canceled") return { dot: "is-fail", text: tr("已终止", "Canceled") };
  return { dot: "is-idle", text: tr("待触发", "Pending") };
}

function renderAgentTags(agentIds, agentMap) {
  return `<div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px">${(agentIds || [])
    .map((id) => {
      const ag = agentMap.get(id);
      return `<span class="tag-subtle row" style="gap:4px">${agentAvatar(ag || { id }, { size: "xs" })}<span>${escapeHtml(ag ? agentDisplayName(ag, id) : id)}</span></span>`;
    })
    .join("")}</div>`;
}

function modelSourceLabel(src) {
  if (src === "step") return tr("步骤指定", "Step override");
  if (src === "agent_default") return tr("Agent 默认", "Agent default");
  if (src === "dispatch") return tr("派单指定", "Dispatch override");
  return tr("终端默认", "CLI default");
}

function renderEffectiveStepTargetsHtml(effStep) {
  const targets = Array.isArray(effStep?.targets) ? effStep.targets : [];
  if (!targets.length) return "";
  return `
    <div class="sch-effective-models">
      ${targets
        .map((t) => {
          const mText = t.effective_model || tr("跟随终端默认", "CLI default");
          const srcText = modelSourceLabel(t.model_source);
          const thinkText = t.effective_thinking
            ? ` · ${t.effective_thinking}`
            : t.thinking_source === "embedded"
              ? tr(" · 内置档位", " · built-in")
              : "";
          const isBad = t.model_valid === false;
          return `
            <div class="sch-effective-model-item ${isBad ? "is-invalid" : ""}">
              <div class="row" style="gap:5px;flex-wrap:wrap">
                ${targets.length > 1 ? `<span class="muted" style="font-size:11px">${escapeHtml(t.agent_name || t.agent_id)}:</span>` : ""}
                <span class="chip ${isBad ? "pill-danger" : "chip-model"}" style="font-size:11px">${escapeHtml(mText)}${escapeHtml(thinkText)}</span>
                <span class="tag-subtle">${escapeHtml(srcText)}</span>
              </div>
              ${isBad && t.model_error ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:3px;white-space:normal">⚠ ${escapeHtml(localizeHubSystemText(t.model_error))}</div>` : ""}
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function findLatestCoordinatorRun(sch) {
  const runs = Array.isArray(sch?.recent_runs) ? sch.recent_runs : [];
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i]?.source === "coordinator") return runs[i];
  }
  return sch?.last_run?.source === "coordinator" ? sch.last_run : null;
}

function shouldShowCoordinatorRunTab(sch) {
  const tpl = sch?.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  const coordRun = findLatestCoordinatorRun(sch);
  const wfRun = findLatestWorkflowRun(sch);
  if (coordRun && (!wfRun || Number(coordRun.created_at || 0) >= Number(wfRun.created_at || 0))) {
    return true;
  }
  if (tpl.coordinator?.enabled && !coordRun) return true;
  return false;
}

function formatNotifyDeliveryBadge(delivery) {
  const resolved = resolveNotifyDeliveryStatus(delivery);
  return { tone: resolved.tone, label: resolved.label, isFailure: resolved.isFailure };
}

export function renderNotifyAuditCardHtml(sch, run) {
  if (!sch || sch.driver === "edge") return "";
  const audit = run?.notify_audit && typeof run.notify_audit === "object" ? run.notify_audit : null;
  if (!audit) return "";
  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  const mode = String(audit.mode || tpl.notify_mode || (tpl.notify_rule ? "rule" : "errors_only"));
  const modeLabel =
    mode === "always"
      ? tr("每次完成都提醒", "Notify on every completion")
      : mode === "receipt"
        ? tr("按脚本回执自动提醒", "Notify from receipt")
        : mode === "rule"
          ? tr("单条条件规则", "Conditional rule")
          : tr("仅出错提醒", "Errors only");
  const delivery = audit.delivery && typeof audit.delivery === "object" ? audit.delivery : null;
  const channels = Array.isArray(delivery?.channels) ? delivery.channels : [];
  const badge = formatNotifyDeliveryBadge(delivery);
  const en = isEn();

  return `
    <div class="card stack-sm" style="padding:10px 12px;background:var(--bg)" data-sch-notify-audit-card>
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <strong style="font-size:12px">${tr("通知审计", "Notification Audit")}</strong>
          <span class="tag-subtle">${escapeHtml(modeLabel)}</span>
          <span class="tag-subtle" data-sch-notify-badge-tone="${escapeHtml(badge.tone)}">${escapeHtml(badge.label)}</span>
        </div>
      </div>
      <div class="stack-sm" style="font-size:12px">
        <div class="muted">
          <strong>${tr("评估：", "Evaluation: ")}</strong>${audit.matched ? tr("命中推送条件", "Matched push condition") : tr("未触发推送", "No push triggered")}
          ${audit.urgency ? (en ? ` · Urgency <span class="mono">${escapeHtml(audit.urgency)}</span>` : ` · 紧急度 <span class="mono">${escapeHtml(audit.urgency)}</span>`) : ""}
          ${audit.capped_urgency ? ` <span class="tag-subtle">${tr("已防越权降级为 high", "Capped to high")}</span>` : ""}
          ${audit.reason ? ` · ${escapeHtml(audit.reason)}` : ""}
        </div>
        ${audit.title ? `<div><span class="muted">${tr("标题：", "Title: ")}</span>${escapeHtml(localizeHubSystemText(audit.title))}</div>` : ""}
        ${audit.body_preview ? `<div class="muted" style="white-space:normal">${escapeHtml(localizeHubSystemText(audit.body_preview))}</div>` : ""}
        ${
          delivery
            ? `<div class="muted">
                <strong>${tr("投递：", "Delivery: ")}</strong>${escapeHtml(badge.label || delivery.status || "-")}
                ${delivery.reason ? ` · ${escapeHtml(delivery.reason)}` : ""}
                ${delivery.error ? ` · <span style="color:var(--err,#dc2626)">${escapeHtml(delivery.error)}</span>` : ""}
              </div>`
            : ""
        }
        ${
          channels.length
            ? `<div class="row" style="gap:6px;flex-wrap:wrap">
                ${channels
                  .map((c) => {
                    const detail = c.ok
                      ? `HTTP ${c.status || 200}${c.attempts > 1 ? (en ? ` · ${c.attempts} tries` : ` · ${c.attempts}次`) : ""}`
                      : `${c.status ? `HTTP ${c.status}` : ""}${c.business_code != null ? ` code=${c.business_code}` : ""} ${c.error || tr("失败", "Failed")}`;
                    return `<span class="tag-subtle">${escapeHtml(c.channel)}: ${c.ok ? tr("成功", "OK") : tr("失败", "Failed")} (${escapeHtml(detail.trim())})</span>`;
                  })
                  .join("")}
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

// 统一渲染「本轮过程」（未跑过时展示步骤预览+试跑按钮，有 run 时叠加各步实时状态、产出与就地操作栏）
function renderRunTabHtml(sch, wfDetail, agentMap) {
  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  const coordRun = findLatestCoordinatorRun(sch);
  const en = isEn();
  if (shouldShowCoordinatorRunTab(sch)) {
    const c = coordRun?.coordinator || null;
    const isCoordActive = Boolean(c && ["running", "waiting_subtasks"].includes(c.status));
    const leaderId = c?.agent_id || tpl.steps?.[0]?.agents?.[0] || "";
    const leaderAg = leaderId ? agentMap.get(leaderId) : null;
    const summaryText = (coordRun?.error_message ? localizeHubSystemText(coordRun.error_message) : "") || stripMarkdown(coordRun?.summary || "") || tpl.input_text || sch.summary || "";
    return `
      <div class="stack-md">
        ${
          coordRun && c
            ? `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:8px;flex-wrap:wrap">
                    <span class="pill ${coordinatorStatusTone(c.status)}">${escapeHtml(coordinatorStatusLabel(c.status))}</span>
                    <strong style="font-size:13px">${escapeHtml(coordRun.title || sch.name)}</strong>
                    <span class="tag-subtle">${en ? `Round ${c.current_round}/${c.max_rounds} · ${c.total_subtasks}/${c.max_subtasks} subtasks` : `第 ${c.current_round}/${c.max_rounds} 轮 · 已派 ${c.total_subtasks}/${c.max_subtasks} 子任务`}</span>
                  </div>
                  <div class="row" style="gap:6px">
                    ${
                      isCoordActive && coordRun.context_id
                        ? `<button type="button" class="btn btn-danger btn-sm" data-sch-coord-stop="${escapeHtml(coordRun.context_id)}" data-sch-coord-root="${escapeHtml(c.root_task_id || "")}">${tr("停止协作", "Stop Run")}</button>`
                        : ""
                    }
                    ${
                      coordRun.context_id
                        ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-jump-thread="${escapeHtml(coordRun.context_id)}">${tr("查看过程树 →", "View Thread →")}</button>`
                        : ""
                    }
                  </div>
                </div>
                <div class="row" style="gap:6px;margin-top:4px">
                  ${leaderId ? `${agentAvatar(leaderAg || { id: leaderId }, { size: "xs" })}<span class="muted" style="font-size:12px">${tr("负责人：", "Leader: ")}${escapeHtml(leaderAg ? agentDisplayName(leaderAg, leaderId) : leaderId)}</span>` : ""}
                  ${coordRun.duration_ms != null ? `<span class="muted" style="font-size:11px">${en ? `· Duration ${escapeHtml(formatDuration(coordRun.duration_ms))}` : `· 耗时 ${escapeHtml(formatDuration(coordRun.duration_ms))}`}</span>` : ""}
                </div>
                ${summaryText ? `<div class="${coordRun.error_message ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;white-space:normal;margin-top:4px">${escapeHtml(summaryText)}</div>` : ""}
              </div>`
            : `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:8px">
                    <span class="chip chip-hub">${tr("负责人异步协作", "Leader Autonomous Run")}</span>
                    <strong style="font-size:13px">${tr("尚未运行过 · 当前配置预览", "Never run yet · Configuration Preview")}</strong>
                  </div>
                  <button type="button" class="btn btn-primary btn-sm" id="sch-run-preview-trigger">${uiIcon("play", 12)} ${tr("立即试跑", "Test Run")}</button>
                </div>
                <div class="muted" style="font-size:12px">
                  ${en
                    ? `Leader: ${escapeHtml(leaderAg ? agentDisplayName(leaderAg, leaderId) : (leaderId || "-"))} · Up to ${Number(tpl.coordinator?.max_rounds || 8)} rounds · Up to ${Number(tpl.coordinator?.max_subtasks || 12)} subtasks`
                    : `负责人：${escapeHtml(leaderAg ? agentDisplayName(leaderAg, leaderId) : (leaderId || "-"))} · 最多 ${Number(tpl.coordinator?.max_rounds || 8)} 轮 · 最多 ${Number(tpl.coordinator?.max_subtasks || 12)} 子任务`}
                </div>
                ${summaryText ? `<div class="muted" style="font-size:12px">${escapeHtml(summaryText)}</div>` : ""}
              </div>`
        }
      </div>
    `;
  }

  const latestRunId = findLatestRunId(sch);
  if (latestRunId && (!wfDetail || !wfDetail.run)) {
    return `<div class="muted" style="padding:16px">${tr("正在加载本轮协作过程...", "Loading latest run...")}</div>`;
  }

  const run = wfDetail?.run || null;
  const tasks = Array.isArray(wfDetail?.tasks) ? wfDetail.tasks : [];
  const effSteps = Array.isArray(sch.effective_steps) ? sch.effective_steps : [];
  const hasCanonicalSteps = Array.isArray(tpl.steps) && tpl.steps.length > 0;
  const legacyTo = !hasCanonicalSteps && tpl.to ? (Array.isArray(tpl.to) ? tpl.to : [tpl.to]).map(String).filter(Boolean) : [];
  const steps = run
    ? (Array.isArray(run.steps) ? run.steps : [])
    : [
        ...(hasCanonicalSteps
          ? tpl.steps.map((st, idx, arr) => ({
              key: `step-${idx + 1}`,
              name: (st.name ? localizeHubSystemText(st.name) : "") || (arr.length === 1 ? tr("执行任务", "Run Task") : (en ? `Step ${idx + 1}` : `第 ${idx + 1} 步`)),
              agents: Array.isArray(st.agents) ? st.agents : [],
              instruction: String(st.instruction || "").trim(),
              gate: Boolean(st.gate),
            }))
          : legacyTo.length
            ? [{ key: "step-1", name: legacyTo.length > 1 ? tr("多方并行执行", "Parallel Execution") : tr("执行任务", "Run Task"), agents: legacyTo, instruction: "" }]
            : []),
        ...(sch.summarize_by || tpl.summarize_by
          ? [{ key: "summarize", name: tr("收尾汇总", "Final Summary"), agents: [sch.summarize_by || tpl.summarize_by], instruction: String(tpl.summarize_prompt || "").trim() }]
          : []),
      ];
  const stepStates = Array.isArray(run?.step_states) ? run.step_states : [];

  const headerHtml = run
    ? `<div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:8px;flex-wrap:wrap;min-width:0">
          <span class="pill ${workflowStatusTone(run.status)}">${escapeHtml(workflowStatusLabel(run.status))}</span>
          <strong style="font-size:13px" class="truncate">${escapeHtml(run.title ? localizeHubSystemText(run.title) : tr("本轮执行", "Latest Run"))}</strong>
        </div>
        <div class="row" style="gap:6px">
          ${run.status === "running" ? `<button type="button" class="btn btn-danger btn-sm" data-sch-wf-running-cancel="${escapeHtml(run.id)}">${tr("终止本轮", "Stop Run")}</button>` : ""}
          ${run.context_id ? `<button type="button" class="btn btn-ghost btn-sm" data-sch-jump-thread="${escapeHtml(run.context_id)}">${tr("完整记录", "Full Thread")} ${uiIcon("arrow-right", 12)}</button>` : ""}
        </div>
      </div>`
    : `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px">${hasCanonicalSteps ? tr("尚未运行过 · 当前编排预览", "Never run yet · Workflow Preview") : tr("旧版格式 · 需重新保存后继续运行", "Legacy format · Re-save to resume")}</strong>
          ${hasCanonicalSteps ? `<button type="button" class="btn btn-primary btn-sm" id="sch-run-preview-trigger">${uiIcon("play", 12)} ${tr("立即试跑", "Test Run")}</button>` : ""}
        </div>
        ${tpl.input_text || sch.summary ? `<div class="muted" style="font-size:12px">${escapeHtml(tpl.input_text || sch.summary)}</div>` : ""}
      </div>`;

  const legacyModelBannerHtml = sch.legacy_top_level_ignored
    ? `<div class="schedule-snippet is-err" style="white-space:normal;padding:8px 10px;border-radius:8px;background:var(--danger-soft,rgba(239,68,68,.08))">${tr("⚠ 检测到旧版顶层模型配置已废除，已拦截自动运行以防静默换模型；请点右上角「编辑」按步骤重新指定模型并保存。", "⚠ Legacy top-level model configuration is deprecated and blocked from running to prevent silent model changes. Open \"Edit\" to assign per-step models and save.")}</div>`
    : "";
  const runDelivery = run?.notify_audit?.delivery || sch.last_run?.notify_audit?.delivery || null;
  const runDeliveryInfo = runDelivery ? resolveNotifyDeliveryStatus(runDelivery) : null;
  const showNotifyFailedBanner = Boolean(
    ((run && run.status === "completed") || (!run && sch.last_run?.state === "completed")) &&
      runDeliveryInfo?.isFailure
  );
  const notifyFailedBannerHtml = showNotifyFailedBanner
    ? `<div class="auto-notify-banner" role="status" data-sch-notify-failed-banner>
        <div style="min-width:0;flex:1">
          <strong>${tr("已完成，", "Completed · ")}${escapeHtml(runDeliveryInfo.label)}</strong>
          <div class="muted" style="font-size:12px;margin-top:2px">${tr("任务本身已执行成功，无需重跑；请检查通知渠道或直接查看结果。", "The task itself succeeded — no need to re-run. Check your notification channels or view the result directly.")}</div>
        </div>
        ${run?.context_id || sch.last_run?.context_id ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-jump-thread="${escapeHtml(run?.context_id || sch.last_run?.context_id)}">${tr("查看结果", "View Result")} ${uiIcon("arrow-right", 12)}</button>` : ""}
      </div>`
    : "";

  const timelineHtml = `
    ${legacyModelBannerHtml}
    ${notifyFailedBannerHtml}
    <div class="sch-run-timeline">
      ${steps
        .map((st, idx) => {
          const ss = stepStates[idx] || {};
          const stInfo = stepStatusInfo(run ? (ss.status || "pending") : "pending");
          const stepTasks = run ? tasks.filter((t) => Number(t.step_index) === idx) : [];
          const durationMs = ss.completed_at && ss.started_at ? Math.max(0, Number(ss.completed_at) - Number(ss.started_at)) : null;
          const effStep = effSteps.find((es) => es && es.key === st.key) || effSteps[idx] || null;
          const effModelsHtml = renderEffectiveStepTargetsHtml(effStep);

          const bodyHtml = stepTasks.length
            ? `<div class="stack-sm" style="margin-top:8px">
                ${stepTasks
                  .map((t) => {
                    const ag = agentMap.get(t.to_agent_id);
                    const emptyRec =
                      t.state === "completed" &&
                      (t.receipt_quality === "empty" ||
                        (!t.receipt_quality && !String(t.receipt?.summary || t.receipt?.text || "").trim() && !(t.receipt?.attachments?.length || t.receipt?.deliverables?.length)));
                    const tDur = t.completed_at && t.created_at ? Math.max(0, Number(t.completed_at) - Number(t.created_at)) : null;
                    const reading = projectReceiptReading(t);
                    const preview = t.error_message
                      ? localizeHubSystemText(t.error_message)
                      : emptyRec
                        ? tr("空回执（未提交有效内容）", "Empty receipt (no output submitted)")
                        : stripMarkdown(reading.body || t.receipt?.summary || t.receipt?.text || "").slice(0, 180);
                    return `
                      <div class="sch-run-task">
                        <div class="row-between" style="gap:6px;flex-wrap:wrap">
                          <div class="row" style="gap:6px">
                            ${agentAvatar(ag || { id: t.to_agent_id }, { size: "xs" })}
                            <span style="font-size:12px;font-weight:600">${escapeHtml(ag ? agentDisplayName(ag, t.to_agent_id) : t.to_agent_id)}</span>
                            <span class="status-dot ${emptyRec ? "is-warn" : runDotClass(t.state)}"></span>
                            <span class="muted" style="font-size:11px">${emptyRec ? tr("空回执", "Empty receipt") : escapeHtml(stateLabel(t.state))}</span>
                          </div>
                          ${tDur !== null ? `<span class="muted" style="font-size:11px">${escapeHtml(formatDuration(tDur))}</span>` : ""}
                        </div>
                        ${preview ? `<div class="${t.error_message || emptyRec ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;margin-top:4px;white-space:normal">${escapeHtml(preview)}</div>` : ""}
                      </div>
                    `;
                  })
                  .join("")}
              </div>`
            : ss.status === "skipped"
              ? `${renderAgentTags(st.agents, agentMap)}<div class="muted" style="font-size:12px;margin-top:6px">${escapeHtml(ss.skip_reason || tr("前序检查关卡已判定无需继续，本步已跳过", "Skipped by previous check gate"))}</div>`
              : `${renderAgentTags(st.agents, agentMap)}${!run && st.instruction ? `<div class="muted" style="font-size:12px;margin-top:6px">${escapeHtml(st.instruction)}</div>` : ""}`;

          return `
            <div class="sch-run-step card" style="padding:10px 12px;background:var(--bg)">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:6px">
                  <span class="status-dot ${stInfo.dot}"></span>
                  <strong style="font-size:12px">${en ? `Step ${idx + 1} · ${escapeHtml(st.name ? localizeHubSystemText(st.name) : `Step ${idx + 1}`)}` : `第 ${idx + 1} 步 · ${escapeHtml(st.name || `第 ${idx + 1} 步`)}`}</strong>
                  ${st.gate && idx < steps.length - 1 ? `<span class="tag-subtle">${tr("检查关卡", "Gate")}</span>` : ""}
                  ${st.key === "summarize" ? `<span class="tag-subtle">${tr("收尾", "Summary")}</span>` : ""}
                </div>
                <div class="row" style="gap:6px">
                  ${durationMs !== null ? `<span class="muted" style="font-size:11px">${escapeHtml(formatDuration(durationMs))}</span>` : ""}
                  <span class="muted" style="font-size:11px">${escapeHtml(stInfo.text)}</span>
                </div>
              </div>
              ${effModelsHtml}
              ${bodyHtml}
            </div>
          `;
        })
        .join("")}
    </div>
  `;

  return `
    <div class="stack-md">
      ${headerHtml}
      ${timelineHtml}
      ${renderNotifyAuditCardHtml(sch, run)}
      ${run && (run.status === "paused_error" || run.status === "waiting_confirm")
        ? renderWorkflowActionControls(run, {
            prefix: "sch-wf",
            tasks,
            agentMap,
            showDeliveryPreview: true,
            previewLimit: 800,
            detailJumpAttr: run.context_id ? "data-sch-jump-thread" : "",
            detailJumpVal: run.context_id || "",
          })
        : ""}
    </div>
  `;
}

function renderHistoryHtml(sch) {
  const runs = [...(Array.isArray(sch.recent_runs) ? sch.recent_runs : [])].reverse();
  if (!runs.length) return `<div class="empty-box" style="padding:20px">${tr("暂无运行或上报记录", "No run or check-in history yet")}</div>`;
  const en = isEn();
  return `
    <div class="stack-sm">
      ${runs
        .map((r) => {
          const cleanSum = r.error_message
            ? localizeHubSystemText(r.error_message)
            : localizeHubSystemText(stripMarkdown(r.summary || ""));
          const targets = Array.isArray(r.targets_summary) ? r.targets_summary : [];
          return `
            <div class="card sch-history-item" style="padding:10px 12px;background:var(--bg)">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:7px">
                  <span class="status-dot ${runDotClass(r.state)}"></span>
                  <strong style="font-size:12px">${escapeHtml(runStateText(r.state))}</strong>
                  ${r.workflow_step?.total ? `<span class="tag-subtle">${en ? `Step ${Number(r.workflow_step.index) + 1}/${r.workflow_step.total}${r.workflow_step.name ? ` · ${escapeHtml(localizeHubSystemText(r.workflow_step.name))}` : ""}` : `第 ${Number(r.workflow_step.index) + 1}/${r.workflow_step.total} 步${r.workflow_step.name ? ` · ${escapeHtml(r.workflow_step.name)}` : ""}`}</span>` : ""}
                </div>
                <div class="row" style="gap:8px">
                  ${r.notify_audit?.delivery?.status ? `<span class="tag-subtle">${escapeHtml(formatNotifyDeliveryBadge(r.notify_audit.delivery).label)}</span>` : ""}
                  ${r.duration_ms != null ? `<span class="muted" style="font-size:11px">${escapeHtml(formatDuration(r.duration_ms))}</span>` : ""}
                  <span class="muted" style="font-size:11px">${escapeHtml(formatDateTime(r.created_at))}</span>
                </div>
              </div>
              ${cleanSum ? `<div class="${r.error_message ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;margin-top:6px;white-space:normal">${escapeHtml(cleanSum)}</div>` : ""}
              ${
                targets.length > 1
                  ? `<div class="row" style="flex-wrap:wrap;gap:5px;margin-top:6px">
                      ${targets.map((ts) => `<span class="tag-subtle" title="${escapeHtml(ts.error_message ? localizeHubSystemText(ts.error_message) : "")}"><span class="status-dot ${runDotClass(ts.state)}" style="width:6px;height:6px;margin-right:4px"></span>${escapeHtml(ts.agent_name || ts.agent_id)}</span>`).join("")}
                    </div>`
                  : ""
              }
              ${r.context_id ? `<div style="margin-top:6px;text-align:right"><button type="button" class="btn btn-ghost btn-sm" data-sch-jump-thread="${escapeHtml(r.context_id)}">${tr("查看记录", "View Thread")} ${uiIcon("arrow-right", 12)}</button></div>` : ""}
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function bindJumpThreadButtons(container) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  container.querySelectorAll("[data-sch-jump-thread]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sch = findSelectedSchedule();
      if (sch) clearScheduleEditDraft(sch.id);
      setState({
        selectedScheduleKey: null,
        activeTab: "threads",
        selectedThreadId: btn.getAttribute("data-sch-jump-thread"),
        selectedThreadDetail: null,
      });
    });
  });
}

function formatTriggerToast(res, name, isTestRun = false) {
  if (res?.noop) {
    if (res.reason === "duplicate" || res.reason === "dedup_hit") {
      return isEn()
        ? `Pre-check skipped "${name}" (duplicate / no new items)`
        : `「${name}」前置检查已去重跳过（无新内容）`;
    }
    return isEn()
      ? `Pre-check found no new items for "${name}", skipped`
      : `「${name}」前置检查未发现新内容，已跳过`;
  }
  if (isTestRun) {
    return isEn() ? `Test run started for "${name}"` : `已开始试跑「${name}」`;
  }
  return isEn() ? `Triggered "${name}"` : `已触发「${name}」`;
}

function bindRunPanelEvents(panelEl, sch, root, refreshFn, syncRunFn) {
  if (!panelEl || typeof panelEl.querySelector !== "function") return;
  bindJumpThreadButtons(panelEl);

  const previewTrigBtn = panelEl.querySelector("#sch-run-preview-trigger");
  previewTrigBtn?.addEventListener("click", async () => {
    if (previewTrigBtn.disabled) return;
    previewTrigBtn.disabled = true;
    try {
      const res = await api.triggerSchedule(sch.id);
      showToast(formatTriggerToast(res, sch.name, true));
      await refreshFn();
      await syncRunFn();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      previewTrigBtn.disabled = false;
    }
  });

  panelEl.querySelectorAll?.("[data-sch-wf-running-cancel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const runId = btn.getAttribute("data-sch-wf-running-cancel");
      if (!confirm(tr("确认终止这项定时协作的本轮执行吗？", "Stop the current run of this automation?"))) return;
      try {
        await api.cancelWorkflow(runId, tr("在定时任务抽屉终止本轮", "Stopped from automation drawer"));
        showToast(tr("已终止本轮协作", "Run stopped"));
        await refreshFn();
        await syncRunFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  panelEl.querySelectorAll?.("[data-sch-coord-stop]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.getAttribute("data-sch-coord-stop");
      const rootId = btn.getAttribute("data-sch-coord-root") || "";
      if (!cid || !confirm(tr("确认停止本轮负责人异步协作并取消全部在途任务吗？", "Stop this autonomous leader run and cancel all in-flight tasks?"))) return;
      try {
        await api.stopCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), reason: tr("在定时任务抽屉停止协作", "Stopped from automation drawer") });
        showToast(tr("已停止本轮负责人协作", "Autonomous run stopped"));
        await refreshFn();
        await syncRunFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  bindWorkflowActionEvents(panelEl, {
    prefix: "sch-wf",
    reloadFn: async () => {
      await refreshFn();
      await syncRunFn();
    },
    cancelSource: tr("在定时任务抽屉", "From automation drawer"),
  });
}

function loadRunDetailAndUpdate(sch, root, refreshFn) {
  const latestRunId = findLatestRunId(sch);
  if (!latestRunId || typeof api.getWorkflow !== "function") return Promise.resolve();
  const seq = ++runFetchSeq;
  const targetSchKey = `${sch.agent_id}:::${sch.id}`;
  return api
    .getWorkflow(latestRunId)
    .then((res) => {
      if (seq !== runFetchSeq || store.selectedScheduleKey !== targetSchKey) return;
      const run = res?.workflow_run || res?.run || null;
      if (!run) return;
      const detail = { run, tasks: Array.isArray(res?.tasks) ? res.tasks : [] };
      wfDetailCache.set(latestRunId, detail);

      const curSch = findSelectedSchedule();
      if (!curSch || resolveDrawerActiveTab(curSch) !== "run") return;
      const runPanel = root.querySelector("[data-sch-run-panel]");
      if (!runPanel) return;

      // 用户正在面板内填写意见且流程仍停在需处理态时跳过重绘，避免打断输入
      const activeEl = typeof globalThis.document !== "undefined" ? globalThis.document.activeElement : null;
      if (
        activeEl &&
        typeof runPanel.contains === "function" &&
        runPanel.contains(activeEl) &&
        ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName) &&
        ["waiting_confirm", "paused_error"].includes(run.status)
      ) {
        return;
      }

      const agentMap = new Map((store.state?.agents || []).map((a) => [a.id, a]));
      runPanel.innerHTML = renderRunTabHtml(curSch, detail, agentMap);
      bindRunPanelEvents(runPanel, curSch, root, refreshFn, () => loadRunDetailAndUpdate(curSch, root, refreshFn));
    })
    .catch((err) => {
      if (seq !== runFetchSeq || store.selectedScheduleKey !== targetSchKey) return;
      const curSch = findSelectedSchedule();
      if (!curSch || resolveDrawerActiveTab(curSch) !== "run") return;
      const runPanel = root.querySelector("[data-sch-run-panel]");
      if (!runPanel) return;
      runPanel.innerHTML = `<div class="error-banner row-between" style="gap:8px;flex-wrap:wrap">
        <span>${tr("加载本轮过程失败：", "Failed to load latest run: ")}${escapeHtml(err?.message || tr("网络异常", "Network error"))}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="sch-run-reload-btn">${tr("重试加载", "Retry")}</button>
      </div>`;
      runPanel.querySelector("#sch-run-reload-btn")?.addEventListener("click", () => {
        runPanel.innerHTML = `<div class="muted" style="padding:16px">${tr("正在加载本轮协作过程...", "Loading latest run...")}</div>`;
        void loadRunDetailAndUpdate(curSch, root, refreshFn);
      });
    });
}

function resolveHookFullUrl(hookInfo, sch) {
  if (hookInfo?.url) return String(hookInfo.url);
  const pathPart = hookInfo?.path || `/api/v1/hooks/${encodeURIComponent(sch?.id || "")}`;
  const base = String(store.state?.hub_url || globalThis.location?.origin || "").replace(/\/+$/, "");
  return base ? `${base}${pathPart}` : pathPart;
}

function renderHookTabHtml(sch, hookInfo, { isTokenVisible = false, loadError = "" } = {}) {
  const trig = sch?.task_template?.trigger || {};
  const allowedActions = Array.isArray(trig.allowed_actions) ? trig.allowed_actions : ["fire", "cancel"];
  const allowCancel = allowedActions.includes("cancel");
  const pendingCount = Math.max(0, Number(sch?.pending_hooks_count || 0));
  const keyVersion = hookInfo?.key_version ?? trig.key_version ?? 1;
  const triggerSummaryText = formatEventTriggerSummary(trig);
  const aiGuideText = buildHookAiGuide({ trigger: trig });
  const en = isEn();

  const summaryCard = `
    <div class="card stack-sm" style="padding:12px;background:var(--bg)">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">${tr("Webhook 事件触发参数", "Webhook Trigger Settings")}</strong>
        <div class="row" style="gap:6px">
          <span class="tag-subtle">${tr("版本 ", "Version ")}v${escapeHtml(String(keyVersion))}</span>
          <span class="${pendingCount > 0 ? "sch-pending-badge" : "tag-subtle"}" data-sch-hook-pending>${en ? `${pendingCount} queued` : `${pendingCount} 条排队`}</span>
        </div>
      </div>
      <div class="muted" style="font-size:12px" data-sch-hook-summary>
        ${escapeHtml(triggerSummaryText)}
      </div>
    </div>
  `;

  const aiGuideCard = `
    <div class="stack-sm" style="background:var(--surface-2);padding:12px;border-radius:10px" data-sch-hook-ai-guide>
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <strong style="font-size:12px">${tr("方式 C：复制给本机 AI 助手的接入说明", "Option C: Integration guide for a local AI assistant")}</strong>
        <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-ai-guide">${tr("复制接入说明", "Copy Guide")}</button>
      </div>
      <div class="muted" style="font-size:11px">${tr("仅含安全占位与协议说明，永远不包含真实令牌（即使上方已显示）、真实地址、私密数据或任务提示词。", "Contains only safe placeholders and protocol specs — never includes real tokens (even when revealed above), URLs, secrets, or task prompts.")}</div>
      <details class="adv-details" data-sch-hook-ai-guide-details>
        <summary style="font-size:11px">${tr("查看接入说明内容", "View guide content")}</summary>
        <div class="code-box" id="sch-hook-ai-guide-box" style="font-size:11px;user-select:all;margin-top:6px">${escapeHtml(aiGuideText)}</div>
      </details>
    </div>
  `;

  if (loadError) {
    return `
      <div class="stack-md">
        ${summaryCard}
        <div class="error-banner row-between" style="gap:8px;flex-wrap:wrap">
          <span>${tr("加载 Webhook 令牌失败：", "Failed to load Webhook token: ")}${escapeHtml(loadError)}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-reload-btn">${tr("重试加载", "Retry")}</button>
        </div>
        ${aiGuideCard}
      </div>
    `;
  }

  if (!hookInfo) {
    return `
      <div class="stack-md">
        ${summaryCard}
        <div class="muted" style="padding:16px">${tr("正在加载 Webhook 地址与令牌...", "Loading Webhook URL and token...")}</div>
      </div>
    `;
  }

  const hookUrl = resolveHookFullUrl(hookInfo, sch);
  const hookToken = String(hookInfo.token || "");
  const displayToken = isTokenVisible ? hookToken : "ah_hk_••••••••••••";
  const snippets = buildHookQuickSnippets({
    hookUrl,
    hookToken,
    allowCancel,
    maskToken: !isTokenVisible,
  });

  return `
    <div class="stack-md">
      ${summaryCard}
      <div class="card stack-sm" style="padding:12px;background:var(--bg)">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:12px">${tr("触发地址 (POST)", "Trigger URL (POST)")}</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-url">${tr("复制 URL", "Copy URL")}</button>
        </div>
        <div class="code-box mono" id="sch-hook-url-box" style="word-break:break-all">${escapeHtml(hookUrl)}</div>

        <div class="row-between" style="gap:8px;flex-wrap:wrap;margin-top:6px">
          <strong style="font-size:12px">${tr("专用 HMAC 令牌 (ah_hk_*)", "Dedicated HMAC Token (ah_hk_*)")}</strong>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-ghost btn-sm" id="sch-hook-toggle-token">${isTokenVisible ? tr("隐藏令牌", "Hide Token") : tr("显示令牌", "Show Token")}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-token">${tr("复制令牌", "Copy Token")}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-rotate-token">${tr("轮换令牌", "Rotate Token")}</button>
          </div>
        </div>
        <div class="code-box mono" id="sch-hook-token-box" style="word-break:break-all">${escapeHtml(displayToken)}</div>
        <div class="muted" style="font-size:11px">${
          en
            ? 'Send via <code class="mono">Authorization: Bearer ...</code> or <code class="mono">X-AH-Hook-Token</code> header. Never pass the token in URL query parameters. This token can only trigger this automation and cannot access other APIs.'
            : '请通过 <code class="mono">Authorization: Bearer ...</code> 或 <code class="mono">X-AH-Hook-Token</code> 请求头发送，勿将令牌放进 URL 查询参数；该令牌仅可触发当前任务，无法访问其他 API。'
        }</div>
      </div>

      <div class="stack-sm">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:12px">${tr("方式 A：curl 触发示例（fire）", "Option A: curl Trigger Example (fire)")}</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-fire">${tr("复制触发命令", "Copy Trigger Command")}</button>
        </div>
        <div class="code-box" id="sch-hook-fire-curl">${escapeHtml(snippets.fireCurl)}</div>
      </div>

      ${
        allowCancel && snippets.cancelCurl
          ? `<div class="stack-sm">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <strong style="font-size:12px">${tr("防抖窗内撤销示例（cancel）", "Cancel Pending Event Example (cancel)")}</strong>
                <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-cancel">${tr("复制撤销命令", "Copy Cancel Command")}</button>
              </div>
              <div class="code-box" id="sch-hook-cancel-curl">${escapeHtml(snippets.cancelCurl)}</div>
            </div>`
          : ""
      }

      <div class="stack-sm" style="background:var(--surface-2);padding:12px;border-radius:10px">
        <strong style="font-size:12px">${tr("方式 B：iPhone / Mac 快捷指令（获取 URL 内容）", "Option B: Apple Shortcuts (Get Contents of URL)")}</strong>
        <div class="muted" style="font-size:11px">
          ${
            en
              ? 'Method: <code class="mono">POST</code>; Headers: <code class="mono">Authorization: Bearer &lt;token&gt;</code> and <code class="mono">Content-Type: application/json</code>; Request body below (note: <code class="mono">key</code> only allows letters, digits, <code class="mono">.</code> <code class="mono">_</code> <code class="mono">-</code>, and no <code class="mono">=</code>):'
              : '方法选 <code class="mono">POST</code>；头部添加 <code class="mono">Authorization: Bearer &lt;令牌&gt;</code> 与 <code class="mono">Content-Type: application/json</code>；请求体如下（注意 <code class="mono">key</code> 仅允许字母、数字、<code class="mono">.</code> <code class="mono">_</code> <code class="mono">-</code>，不可含 <code class="mono">=</code>）：'
          }
        </div>
        <div class="code-box mono" style="max-height:110px">${escapeHtml(snippets.shortcutBody)}</div>
      </div>

      ${aiGuideCard}
    </div>
  `;
}

function bindHookPanelEvents(hookPanel, sch, root, refreshFn) {
  if (!hookPanel || typeof hookPanel.querySelector !== "function") return;
  const cachedInfo = hookInfoCache.get(sch.id) || null;
  const hookUrl = resolveHookFullUrl(cachedInfo, sch);
  const hookToken = String(cachedInfo?.token || "");
  const trig = sch?.task_template?.trigger || {};
  const allowCancel = Array.isArray(trig.allowed_actions) ? trig.allowed_actions.includes("cancel") : true;

  hookPanel.querySelector("#sch-hook-reload-btn")?.addEventListener("click", () => {
    hookPanel.innerHTML = renderHookTabHtml(sch, null, { isTokenVisible: hookTokenVisible.has(sch.id) });
    void loadHookDetailAndUpdate(sch, root, refreshFn);
  });
  hookPanel.querySelector("#sch-hook-copy-url")?.addEventListener("click", () => {
    void copyText(hookUrl, tr("已复制 Hook URL", "Hook URL copied"));
  });
  hookPanel.querySelector("#sch-hook-copy-token")?.addEventListener("click", () => {
    if (!hookToken) {
      showToast(tr("令牌尚未加载完成，请稍后重试", "Token is still loading, please try again shortly"), true);
      return;
    }
    void copyText(hookToken, tr("已复制 Hook Token", "Hook token copied"));
  });
  hookPanel.querySelector("#sch-hook-toggle-token")?.addEventListener("click", () => {
    if (hookTokenVisible.has(sch.id)) hookTokenVisible.delete(sch.id);
    else hookTokenVisible.add(sch.id);
    const info = hookInfoCache.get(sch.id) || null;
    hookPanel.innerHTML = renderHookTabHtml(sch, info, { isTokenVisible: hookTokenVisible.has(sch.id) });
    bindHookPanelEvents(hookPanel, sch, root, refreshFn);
  });
  hookPanel.querySelector("#sch-hook-copy-fire")?.addEventListener("click", () => {
    if (!hookToken) {
      showToast(tr("令牌尚未加载完成，请稍后重试", "Token is still loading, please try again shortly"), true);
      return;
    }
    const s = buildHookQuickSnippets({ hookUrl, hookToken, allowCancel, maskToken: false });
    void copyText(s.fireCurl, tr("已复制触发命令", "Trigger command copied"));
  });
  hookPanel.querySelector("#sch-hook-copy-cancel")?.addEventListener("click", () => {
    if (!hookToken) {
      showToast(tr("令牌尚未加载完成，请稍后重试", "Token is still loading, please try again shortly"), true);
      return;
    }
    const s = buildHookQuickSnippets({ hookUrl, hookToken, allowCancel, maskToken: false });
    void copyText(s.cancelCurl, tr("已复制撤销命令", "Cancel command copied"));
  });
  hookPanel.querySelector("#sch-hook-copy-ai-guide")?.addEventListener("click", () => {
    void copyText(
      buildHookAiGuide({ trigger: trig }),
      tr("已复制接入说明（仅含安全占位，不含令牌与提示词）", "Guide copied (safe placeholders only, no token or prompts)")
    );
  });
  const rotateBtn = hookPanel.querySelector("#sch-hook-rotate-token");
  rotateBtn?.addEventListener("click", async () => {
    if (rotateBtn.disabled) return;
    if (
      !confirm(
        isEn()
          ? `Rotate the Webhook token for "${sch.name}"? The previous ah_hk_ token will stop working immediately.`
          : `确认轮换「${sch.name}」的 Webhook 令牌吗？轮换后旧 ah_hk_ 令牌将立即失效。`
      )
    ) {
      return;
    }
    rotateBtn.disabled = true;
    const targetSchKey = `${sch.agent_id}:::${sch.id}`;
    const rotateSeq = ++hookFetchSeq;
    let rotated = false;
    try {
      const res = await api.rotateScheduleHookToken(sch.id);
      if (store.selectedScheduleKey !== targetSchKey) return;
      hookFetchSeq = Math.max(hookFetchSeq, rotateSeq) + 1;
      if (res?.hook) hookInfoCache.set(sch.id, res.hook);
      hookTokenVisible.add(sch.id);
      rotated = true;
      showToast(tr("Webhook 令牌已轮换，旧令牌已立即失效", "Webhook token rotated; the previous token is now invalid"));
      const immediateSch = findSelectedSchedule() || res?.schedule || sch;
      if (resolveDrawerActiveTab(immediateSch) === "hook") {
        hookPanel.innerHTML = renderHookTabHtml(immediateSch, hookInfoCache.get(sch.id) || res?.hook || null, {
          isTokenVisible: hookTokenVisible.has(sch.id),
        });
        bindHookPanelEvents(hookPanel, immediateSch, root, refreshFn);
      }
      try {
        await refreshFn();
      } catch (refreshErr) {
        showToast(
          isEn()
            ? `Token rotated, but failed to refresh list: ${refreshErr?.message || "please refresh manually"}`
            : `令牌已轮换，但刷新列表失败：${refreshErr?.message || "请手动刷新"}`,
          true
        );
        return;
      }
      const curSch = findSelectedSchedule() || res?.schedule || sch;
      if (store.selectedScheduleKey === targetSchKey && resolveDrawerActiveTab(curSch) === "hook") {
        const latestPanel = root.querySelector("[data-sch-hook-panel]") || hookPanel;
        latestPanel.innerHTML = renderHookTabHtml(curSch, hookInfoCache.get(sch.id) || res?.hook || null, {
          isTokenVisible: hookTokenVisible.has(sch.id),
        });
        bindHookPanelEvents(latestPanel, curSch, root, refreshFn);
      }
    } catch (err) {
      if (!rotated) showToast(err.message, true);
    } finally {
      rotateBtn.disabled = false;
    }
  });
}

function loadHookDetailAndUpdate(sch, root, refreshFn) {
  if (!sch || typeof api.getScheduleHook !== "function") return Promise.resolve();
  const seq = ++hookFetchSeq;
  const targetSchKey = `${sch.agent_id}:::${sch.id}`;
  return api
    .getScheduleHook(sch.id)
    .then((res) => {
      if (seq !== hookFetchSeq || store.selectedScheduleKey !== targetSchKey) return;
      const curSch = findSelectedSchedule();
      if (!curSch || resolveDrawerActiveTab(curSch) !== "hook") return;
      const hookPanel = root.querySelector("[data-sch-hook-panel]");
      if (!hookPanel) return;
      const info = res?.hook || res;
      if (!info || !info.token) {
        hookPanel.innerHTML = renderHookTabHtml(curSch, null, {
          isTokenVisible: hookTokenVisible.has(curSch.id),
          loadError: tr("服务端未返回有效 Webhook 令牌，请点击重试或检查权限", "Server did not return a valid Webhook token. Please retry or check permissions."),
        });
        bindHookPanelEvents(hookPanel, curSch, root, refreshFn);
        return;
      }
      hookInfoCache.set(sch.id, info);
      hookPanel.innerHTML = renderHookTabHtml(curSch, info, {
        isTokenVisible: hookTokenVisible.has(curSch.id),
      });
      bindHookPanelEvents(hookPanel, curSch, root, refreshFn);
    })
    .catch((err) => {
      if (seq !== hookFetchSeq || store.selectedScheduleKey !== targetSchKey) return;
      const curSch = findSelectedSchedule();
      if (!curSch || resolveDrawerActiveTab(curSch) !== "hook") return;
      const hookPanel = root.querySelector("[data-sch-hook-panel]");
      if (!hookPanel) return;
      hookPanel.innerHTML = renderHookTabHtml(curSch, null, {
        isTokenVisible: hookTokenVisible.has(curSch.id),
        loadError: err?.message || tr("请求失败（仅机主或总管可查看或轮换触发器令牌）", "Request failed (only the owner or a leader can view or rotate trigger tokens)"),
      });
      bindHookPanelEvents(hookPanel, curSch, root, refreshFn);
    });
}

// 长轮询刷新时只更新头部状态、「本轮过程」与「执行历史」，绝不重建「编辑设置」表单
export function refreshScheduleDrawerStatus(root, refreshFn = () => {}) {
  if (!root || !store.selectedScheduleKey) return;
  const sch = findSelectedSchedule();
  if (!sch) {
    const key = String(store.selectedScheduleKey || "");
    const sepIdx = key.indexOf(":::");
    const schId = sepIdx === -1 ? "" : key.slice(sepIdx + 3);
    if (schId) {
      clearScheduleEditDraft(schId);
      hookInfoCache.delete(schId);
      hookTokenVisible.delete(schId);
    }
    root.innerHTML = "";
    setState({ selectedScheduleKey: null });
    return;
  }
  if (store.scheduleDrawerTab === "hook" && !isEventSchedule(sch)) {
    hookInfoCache.delete(sch.id);
    hookTokenVisible.delete(sch.id);
    setState({ scheduleDrawerTab: "run" });
    if (root.querySelector?.("[data-sch-hook-panel]")) {
      renderScheduleDrawer(root, refreshFn);
    }
    return;
  }
  const hi = healthInfo(sch);
  const dot = root.querySelector("[data-sch-drawer-status-dot]");
  if (dot) dot.className = `status-dot ${hi.dot}`;
  const pill = root.querySelector("[data-sch-drawer-health-pill]");
  if (pill) {
    pill.className = hi.pill;
    pill.textContent = hi.text;
  }
  const toggleBtn = root.querySelector("#sch-drawer-toggle-enabled");
  if (toggleBtn) {
    const isEdge = sch.driver !== "hub";
    toggleBtn.textContent = sch.enabled
      ? (isEdge ? tr("关闭逾期提醒", "Mute Overdue") : tr("暂停运行", "Pause"))
      : (isEdge ? tr("恢复逾期提醒", "Unmute Overdue") : tr("恢复运行", "Resume"));
    toggleBtn.setAttribute?.("data-next-enabled", sch.enabled ? "0" : "1");
    toggleBtn.title = isEdge
      ? (sch.enabled
          ? tr("仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知", "Only silences hub overdue alerts; the agent's own schedule keeps running and failures may still notify")
          : tr("恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知", "Resume hub overdue alerts; the agent's schedule keeps running and failures may still notify"))
      : (sch.enabled ? tr("暂停此中台任务的后续运行", "Pause future runs of this automation") : tr("恢复此中台任务的后续运行", "Resume future runs of this automation"));
  }
  const histCount = root.querySelector("[data-sch-history-count]");
  if (histCount) histCount.textContent = String((sch.recent_runs || []).length);

  const activeTab = resolveDrawerActiveTab(sch);
  if (activeTab === "hook" && isEventSchedule(sch)) {
    const pendingEl = root.querySelector("[data-sch-hook-pending]");
    if (pendingEl) {
      const pending = Math.max(0, Number(sch.pending_hooks_count || 0));
      pendingEl.textContent = isEn() ? `${pending} queued` : `${pending} 条排队`;
      pendingEl.className = pending > 0 ? "sch-pending-badge" : "tag-subtle";
    }
  } else if (activeTab === "history") {
    const histBox = root.querySelector("[data-sch-history-list]");
    if (histBox) {
      histBox.innerHTML = renderHistoryHtml(sch);
      bindJumpThreadButtons(histBox);
    }
  } else if (activeTab === "run" && sch.driver === "hub") {
    const runPanel = root.querySelector("[data-sch-run-panel]");
    if (!runPanel) return;
    if (shouldShowCoordinatorRunTab(sch) || !findLatestRunId(sch)) {
      const agentMap = new Map((store.state?.agents || []).map((a) => [a.id, a]));
      runPanel.innerHTML = renderRunTabHtml(sch, null, agentMap);
      bindRunPanelEvents(runPanel, sch, root, refreshFn, () => loadRunDetailAndUpdate(sch, root, refreshFn));
    } else {
      void loadRunDetailAndUpdate(sch, root, refreshFn);
    }
  }
}

export function renderScheduleDrawer(root, refreshFn) {
  const sch = findSelectedSchedule();
  if (!sch) {
    root.innerHTML = "";
    return;
  }

  const agents = store.state?.agents || [];
  const devices = store.state?.devices || [];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const isHub = sch.driver === "hub";
  const isEvent = isEventSchedule(sch);
  const canTrigger = isHub || Boolean(sch.triggerable);
  const activeTab = resolveDrawerActiveTab(sch);
  const hi = healthInfo(sch);
  const en = isEn();
  const sourceLabel = isHub
    ? (isEvent ? tr("事件触发", "Event-Triggered") : tr("按时间运行", "Scheduled"))
    : `${tr("助手自己管理", "Agent-Managed")} · ${sch.agent_device_name || agentMap.get(sch.agent_id)?.name || sch.agent_id}`;

  // 仅展示服务端实际提供的创建/修改归属，缺失时不补造历史归属
  const rawCreatedBy = typeof sch.created_by === "string" ? sch.created_by.trim() : "";
  const rawUpdatedBy = typeof sch.updated_by === "string" ? sch.updated_by.trim() : "";
  const formatActorName = (id, nameHint) => {
    if (id === "owner") return tr("机主", "Owner");
    return nameHint || agentMap.get(id)?.name || id;
  };
  const auditParts = [];
  if (rawCreatedBy) {
    auditParts.push(
      en
        ? `Created by ${formatActorName(rawCreatedBy, sch.created_by_name)}`
        : `由 ${formatActorName(rawCreatedBy, sch.created_by_name)} 创建`
    );
  }
  if (rawUpdatedBy && rawUpdatedBy !== rawCreatedBy) {
    auditParts.push(
      en
        ? `Last edited by ${formatActorName(rawUpdatedBy, sch.updated_by_name)}`
        : `最近由 ${formatActorName(rawUpdatedBy, sch.updated_by_name)} 修改`
    );
  }

  let draft = null;
  if (isHub && activeTab === "edit") {
    draft = hubEditDraftCache.get(sch.id);
    if (!draft) {
      draft = createHubFormDraft({ existing: sch });
      hubEditDraftCache.set(sch.id, draft);
    }
  }

  const cachedHookInfo = isEvent ? (hookInfoCache.get(sch.id) || null) : null;
  const latestRunId = isHub && !shouldShowCoordinatorRunTab(sch) ? findLatestRunId(sch) : null;
  const cachedWfDetail = latestRunId ? wfDetailCache.get(latestRunId) || null : null;

  const edgeAgent = !isHub ? agentMap.get(sch.agent_id) : null;
  const isUnscheduledEdge = !isHub && sch.cadence_configured === false;
  const edgePeriodRaw = isUnscheduledEdge
    ? tr("仅记录打卡（未设置预期周期）", "Log check-ins only (no expected schedule)")
    : sch.cron_expr
      ? `${sch.cron_expr} · ${sch.timezone || "Asia/Shanghai"}`
      : `${formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const edgePresetEvery = isUnscheduledEdge
    ? ""
    : EDGE_EVERY_PRESETS.find((p) => p.min === sch.interval_min)?.id || `${sch.interval_min || 60}m`;
  const snippets = !isHub
    ? buildEdgeQuickSnippets({
        hubUrl: store.state?.hub_url,
        schId: sch.id,
        schName: sch.name,
        every: edgePresetEvery,
        agent: edgeAgent,
        templates: store.templates || [],
        cronExpr: isUnscheduledEdge ? "" : sch.cron_expr || "",
        timezone: sch.timezone || "",
        isExisting: true,
        cadenceConfigured: !isUnscheduledEdge,
      })
    : null;

  const closeDrawer = () => {
    clearScheduleEditDraft(sch.id);
    hookTokenVisible.delete(sch.id);
    setState({ selectedScheduleKey: null });
  };

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer-panel sch-drawer-panel">
        <div class="row-between" style="margin-bottom:12px;gap:10px;align-items:flex-start">
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <span class="status-dot ${hi.dot}" data-sch-drawer-status-dot></span>
              <h2 style="margin:0;font-size:17px" class="truncate">${escapeHtml(sch.name)}</h2>
              <span class="${hi.pill}" data-sch-drawer-health-pill>${escapeHtml(hi.text)}</span>
              ${sch.has_invalid_model ? `<span class="pill pill-danger">${tr("模型配置失效", "Invalid Model")}</span>` : ""}
            </div>
            <div class="muted" style="font-size:12px;margin-top:4px">${escapeHtml(sourceLabel)} · ${escapeHtml(formatHumanSchedule(sch))}</div>
            ${auditParts.length ? `<div class="muted" style="font-size:11px;margin-top:3px">${escapeHtml(auditParts.join(" · "))}</div>` : ""}
          </div>
          <div class="auto-drawer-head-actions">
            ${canTrigger ? `<button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-run">${uiIcon("play", 12)} ${tr("立即运行", "Run Now")}</button>` : ""}
            <button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-toggle-enabled" data-next-enabled="${sch.enabled ? "0" : "1"}" ${isUnscheduledEdge ? "disabled" : ""} title="${escapeHtml(isUnscheduledEdge ? tr("未配置预期周期（仅记录打卡），请先让助手设置周期后再开启逾期提醒", "No expected cadence configured (log check-ins only). Ask the agent to set a cadence before enabling overdue alerts.") : !isHub ? (sch.enabled ? tr("仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知", "Only silences hub overdue alerts; the agent's own schedule keeps running and failures may still notify") : tr("恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知", "Resume hub overdue alerts; the agent's schedule keeps running and failures may still notify")) : (sch.enabled ? tr("暂停此中台任务的后续运行", "Pause future runs of this automation") : tr("恢复此中台任务的后续运行", "Resume future runs of this automation")))}">${sch.enabled ? (!isHub ? tr("关闭逾期提醒", "Mute Overdue") : tr("暂停运行", "Pause")) : (!isHub ? tr("恢复逾期提醒", "Unmute Overdue") : tr("恢复运行", "Resume"))}</button>
            <button type="button" class="btn btn-ghost btn-sm btn-icon btn-danger-ghost" id="sch-drawer-delete" title="${tr("移除定时", "Delete Automation")}" aria-label="${tr("移除定时", "Delete Automation")}">${uiIcon("trash", 14)}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="sch-drawer-close">${tr("关闭", "Close")}</button>
          </div>
        </div>

        <div class="seg-control auto-drawer-tabs" style="margin-bottom:14px">
          ${
            isHub
              ? `<button type="button" class="seg-btn ${activeTab === "run" ? "active" : ""}" data-sch-drawer-tab="run">${tr("本轮过程", "Latest Run")}</button>
                 ${isEvent ? `<button type="button" class="seg-btn ${activeTab === "hook" ? "active" : ""}" data-sch-drawer-tab="hook">${tr("Webhook 接入", "Webhook Setup")}</button>` : ""}
                 <button type="button" class="seg-btn ${activeTab === "edit" ? "active" : ""}" data-sch-drawer-tab="edit">${tr("编辑设置", "Settings")}</button>
                 <button type="button" class="seg-btn ${activeTab === "history" ? "active" : ""}" data-sch-drawer-tab="history">${tr("执行历史", "History")} (<span data-sch-history-count>${(sch.recent_runs || []).length}</span>)</button>`
              : `<button type="button" class="seg-btn ${activeTab === "edit" ? "active" : ""}" data-sch-drawer-tab="edit">${tr("编辑设置", "Settings")}</button>
                 <button type="button" class="seg-btn ${activeTab === "history" ? "active" : ""}" data-sch-drawer-tab="history">${tr("执行历史", "History")} (<span data-sch-history-count>${(sch.recent_runs || []).length}</span>)</button>
                 <button type="button" class="seg-btn ${activeTab === "checkin" ? "active" : ""}" data-sch-drawer-tab="checkin">${tr("接入上报", "Check-in Setup")}</button>`
          }
        </div>

        ${
          activeTab === "run" && isHub
            ? `<div data-sch-run-panel>${renderRunTabHtml(sch, cachedWfDetail, agentMap)}</div>`
            : activeTab === "hook" && isEvent
              ? `<div data-sch-hook-panel>${renderHookTabHtml(sch, cachedHookInfo, { isTokenVisible: hookTokenVisible.has(sch.id) })}</div>`
            : activeTab === "edit"
              ? isHub
                ? `<form id="sch-drawer-hub-form" class="stack-md" data-sch-edit-panel novalidate>
                    ${
                      sch.has_invalid_model
                        ? `<div class="error-banner" style="font-size:12px">${tr("检测到模型配置失效：", "Invalid model configuration: ")}${escapeHtml(
                            (() => {
                              const rawErr = (Array.isArray(sch.effective_steps) ? sch.effective_steps : [])
                                .flatMap((st) => (Array.isArray(st.targets) ? st.targets : []))
                                .find((t) => t.model_valid === false && t.model_error)?.model_error;
                              return rawErr
                                ? localizeHubSystemText(rawErr)
                                : tr("部分步骤配置的模型不在最新可用目录中，请在下方高级设置中重新选择", "One or more steps use a model no longer in the available catalog. Choose a valid model in Advanced Settings below.");
                            })()
                          )}</div>`
                        : ""
                    }
                    <div class="field">
                      <span>1. ${tr("什么时候", "When")}</span>
                      <div data-sch-time-slot>${renderHumanTimePicker(draft, { isCreate: false })}</div>
                    </div>
                    <div class="stack-sm">
                      <label class="field">
                        <span>2. ${tr("做什么", "What")}${areAllStepsPureScript(draft, agentMap) ? tr("（快捷命令可留空）", " (optional for quick scripts)") : " *"}</span>
                        <textarea name="input_text" data-sch-goal-input rows="3" placeholder="${tr("写明执行目标与预期交付物...", "Describe the goal and expected deliverables...")}" ${areAllStepsPureScript(draft, agentMap) ? "" : "required"}>${escapeHtml(draft.inputText)}</textarea>
                      </label>
                      <label class="field">
                        <span>${tr("任务名称", "Automation Name")}</span>
                        <input type="text" name="name" data-sch-name-input value="${escapeHtml(draft.name)}" placeholder="${tr("例如：每日代码巡检", "e.g. Daily Code Check")}" />
                      </label>
                    </div>
                    <div class="field">
                      <span>3. ${tr("谁来做", "Who")}</span>
                      <div data-sch-who-slot>${renderHubWhoSection(draft, agents, devices)}</div>
                    </div>
                    <div class="field">
                      <span>4. ${tr("何时提醒", "Notifications")}</span>
                      <div data-sch-notify-quick-slot>${renderHubNotifyQuickSection(draft)}</div>
                    </div>
                    ${renderHubAdvancedWorkspace(draft, { agents, devices, isCreate: false })}
                    <div class="error-banner auto-form-error-banner hidden" role="alert" data-sch-form-error></div>
                    <div class="row-between" style="padding-top:4px;flex-wrap:wrap;gap:8px">
                      <span class="muted" style="font-size:11px">${tr("仅改名或调整时间不会覆盖既有步骤与规则", "Renaming or changing the schedule preserves existing steps and rules")}</span>
                      <button type="submit" class="btn btn-primary" data-sch-submit-btn>${tr("保存修改", "Save Changes")}</button>
                    </div>
                  </form>`
                : `<form id="sch-drawer-edge-form" class="stack-md" data-sch-edit-panel>
                    <div class="sch-edge-notice row-between" style="gap:10px;flex-wrap:wrap;align-items:center">
                      <span style="flex:1;min-width:200px">${tr("此定时由外部助手/脚本自行管理，中台与总管不直接修改其排期；如需调整，请直接给它派发任务让它自己修改并重新上报。", "This schedule is managed by an external agent or script; the hub will not modify its schedule directly. To adjust it, dispatch a task asking the agent to update it and report back.")}</span>
                      <button type="button" class="btn btn-secondary btn-sm" id="sch-edge-dispatch-adjust">${tr("派任务让它调整", "Ask Agent to Adjust")}</button>
                    </div>
                    <div class="card stack-sm" style="padding:12px;background:var(--bg)">
                      <div class="row-between">
                        <span class="muted" style="font-size:12px">${tr("所属节点", "Reporting Agent")}</span>
                        <div class="row" style="gap:6px">
                          ${agentAvatar(edgeAgent || { id: sch.agent_id }, { size: "xs" })}
                          <strong style="font-size:13px">${escapeHtml(edgeAgent ? agentDisplayName(edgeAgent, sch.agent_id) : sch.agent_id)}</strong>
                        </div>
                      </div>
                      <div class="row-between" style="gap:10px">
                        <span class="muted" style="font-size:12px">${tr("当前排期（只读）", "Current Schedule (Read-only)")}</span>
                        <div style="text-align:right">
                          <div style="font-weight:600;font-size:13px">${escapeHtml(formatHumanSchedule(sch))}</div>
                          <div class="muted mono" style="font-size:11px" id="edge-readonly-period">${escapeHtml(edgePeriodRaw)}</div>
                        </div>
                      </div>
                    </div>
                    <label class="field"><span>${tr("显示名称", "Display Name")}</span><input type="text" name="name" value="${escapeHtml(sch.name)}" required /></label>
                    <label class="field"><span>${tr("备注说明（选填）", "Notes (optional)")}</span><input type="text" name="summary" value="${escapeHtml(sch.summary || "")}" placeholder="${tr("例如：每周自动续签开发证书", "e.g. Auto-renew dev certificates weekly")}" /></label>
                    <label class="field"><span>${tr("超时宽限期（秒，留空则按周期自动计算）", "Overdue grace period (seconds; leave blank for auto)")}</span><input type="number" name="grace_sec" min="0" max="86400" value="${sch.grace_sec ?? ""}" placeholder="${en ? `Auto (currently ${escapeHtml(sch.effective_grace_sec ?? "-")}s)` : `自动（当前 ${escapeHtml(sch.effective_grace_sec ?? "-")} 秒）`}" /></label>
                    <label class="row" style="font-size:13px;cursor:${isUnscheduledEdge ? "not-allowed" : "pointer"};align-items:flex-start;${isUnscheduledEdge ? "opacity:.7" : ""}"><input type="checkbox" name="enabled" value="1" ${sch.enabled && !isUnscheduledEdge ? "checked" : ""} ${isUnscheduledEdge ? "disabled" : ""} /><span>${isUnscheduledEdge ? tr("开启逾期提醒（当前为「仅记录打卡」且未配置预期周期，请先让助手设置周期后再开启）", "Enable overdue alerts (currently log check-ins only with no cadence; ask the agent to set a cadence first)") : tr("开启逾期提醒（关闭后仅静默逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知）", "Enable overdue alerts (disabling only silences overdue alerts; the agent's own schedule keeps running and failures may still notify)")}</span></label>
                    <label class="row" style="font-size:13px;cursor:pointer"><input type="checkbox" name="triggerable" value="1" ${sch.triggerable ? "checked" : ""} /><span>${tr("显示「立即运行」按钮（仅当该助手同时监听中台新任务时勾选）", "Show \"Run Now\" button (enable only if this agent listens for new hub tasks)")}</span></label>
                    <div style="text-align:right"><button type="submit" class="btn btn-primary">${tr("保存观测设置", "Save Monitor Settings")}</button></div>
                  </form>`
              : activeTab === "history"
                ? `<div data-sch-history-list>${renderHistoryHtml(sch)}</div>`
                : `<div class="stack-md">
                    <div class="muted" style="font-size:12px">${tr("让助手或脚本在每次运行后上报结果。未按时上报时，按你的提醒设置处理。", "Have the agent or script report results after each run. Missed check-ins follow your alert settings.")}</div>
                    <div class="stack-sm">
                      <div class="row-between"><strong style="font-size:12px">${tr("方式 A：Bot 提示词片段", "Option A: Agent Prompt Snippet")}</strong><button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-bot">${tr("复制提示词", "Copy Prompt")}</button></div>
                      <div class="code-box" id="sch-drawer-bot-code">${escapeHtml(snippets.botPrompt)}</div>
                      ${snippets.isMcp && !snippets.mcpAuthorized ? `<div class="muted" style="font-size:11px">${tr("提示：该助手尚未完成 MCP 连接授权，请先在助手详情完成 MCP 连接后再发送这段指令。", "Note: This agent has not completed MCP authorization yet. Connect MCP in the agent drawer before sending this snippet.")}</div>` : ""}
                    </div>
                    <div class="stack-sm">
                      <div class="row-between"><strong style="font-size:12px">${tr("方式 B：ah schedule run 包装命令（0 Token）", "Option B: ah schedule run Wrapper Command (0 tokens)")}</strong><button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-cli">${tr("复制命令", "Copy Command")}</button></div>
                      <div class="code-box" id="sch-drawer-cli-code">${escapeHtml(snippets.cliWrap)}</div>
                    </div>
                  </div>`
        }
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), closeDrawer);
  root.querySelector("#sch-drawer-close")?.addEventListener("click", closeDrawer);
  root.querySelectorAll("[data-sch-drawer-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTab = btn.getAttribute("data-sch-drawer-tab");
      if (nextTab !== "hook") hookTokenVisible.delete(sch.id);
      setState({ scheduleDrawerTab: nextTab });
    });
  });

  const drawerRunBtn = root.querySelector("#sch-drawer-run");
  drawerRunBtn?.addEventListener("click", async () => {
    if (drawerRunBtn.disabled) return;
    drawerRunBtn.disabled = true;
    const targetAgent = isHub ? null : sch.agent_id;
    try {
      const res = await api.triggerSchedule(sch.id, {}, targetAgent);
      showToast(formatTriggerToast(res, sch.name, false));
      await refreshFn();
      refreshScheduleDrawerStatus(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      drawerRunBtn.disabled = false;
    }
  });

  const drawerToggleBtn = root.querySelector("#sch-drawer-toggle-enabled");
  drawerToggleBtn?.addEventListener("click", async () => {
    if (drawerToggleBtn.disabled) return;
    const nextEnabled = drawerToggleBtn.getAttribute("data-next-enabled") === "1";
    drawerToggleBtn.disabled = true;
    try {
      await api.upsertSchedule(sch.id, { enabled: nextEnabled }, isHub ? null : sch.agent_id);
      showToast(
        nextEnabled
          ? (isHub
              ? (isEn() ? `Resumed "${sch.name}"` : `已恢复「${sch.name}」的运行`)
              : (isEn() ? `Resumed overdue alerts for "${sch.name}"` : `已恢复「${sch.name}」的逾期提醒`))
          : (isHub
              ? (isEn() ? `Paused "${sch.name}"` : `已暂停「${sch.name}」的运行`)
              : (isEn()
                  ? `Muted overdue alerts for "${sch.name}" (agent still runs on its own; failures may still notify)`
                  : `已关闭「${sch.name}」的逾期提醒（助手任务仍会继续执行，失败仍可能触发通知）`))
      );
      await refreshFn();
      refreshScheduleDrawerStatus(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      drawerToggleBtn.disabled = false;
    }
  });

  root.querySelector("#sch-drawer-delete")?.addEventListener("click", async () => {
    const confirmMsg = !isHub
      ? (isEn()
          ? `Deleting stops the hub from tracking "${sch.name}"; the agent's own schedule keeps running and future check-ins may re-register it. Remove?`
          : `删除后中台将停止跟踪这项任务；助手自己的定时任务仍会继续执行，后续打卡可能重新登记。确认移除「${sch.name}」吗？`)
      : (isEn()
          ? `Delete automation "${sch.name}"? Past task history will be kept.`
          : `确认移除定时「${sch.name}」吗？历史任务记录仍保留。`);
    if (!confirm(confirmMsg)) {
      return;
    }
    try {
      await api.deleteSchedule(sch.id, isHub ? null : sch.agent_id);
      clearScheduleEditDraft(sch.id);
      hookInfoCache.delete(sch.id);
      hookTokenVisible.delete(sch.id);
      setState({ selectedScheduleKey: null });
      showToast(tr("已移除", "Deleted"));
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  bindJumpThreadButtons(root);
  root.querySelector("#sch-drawer-copy-bot")?.addEventListener("click", () => void copyText(root.querySelector("#sch-drawer-bot-code")?.textContent || "", tr("已复制提示词", "Prompt copied")));
  root.querySelector("#sch-drawer-copy-cli")?.addEventListener("click", () => void copyText(root.querySelector("#sch-drawer-cli-code")?.textContent || "", tr("已复制包装命令", "Command copied")));

  if (activeTab === "run" && isHub) {
    const runPanel = root.querySelector("[data-sch-run-panel]");
    if (runPanel) bindRunPanelEvents(runPanel, sch, root, refreshFn, () => loadRunDetailAndUpdate(sch, root, refreshFn));
    if (latestRunId) void loadRunDetailAndUpdate(sch, root, refreshFn);
  }

  if (activeTab === "hook" && isEvent) {
    const hookPanel = root.querySelector("[data-sch-hook-panel]");
    if (hookPanel) bindHookPanelEvents(hookPanel, sch, root, refreshFn);
    const cachedKeyVer = cachedHookInfo?.key_version ?? null;
    const curKeyVer = sch.task_template?.trigger?.key_version ?? null;
    if (!cachedHookInfo || (curKeyVer !== null && cachedKeyVer !== null && Number(cachedKeyVer) !== Number(curKeyVer))) {
      void loadHookDetailAndUpdate(sch, root, refreshFn);
    }
  }

  if (activeTab === "edit" && isHub && draft) {
    bindHubFormEvents(root, draft, { agents, devices, isCreate: false });
    root.querySelector("#sch-drawer-hub-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearHubFormError(root);
      try {
        const saveRes = await api.upsertSchedule(sch.id, buildHubSchedulePayload(draft, { isCreate: false }));
        if (saveRes?.hook) {
          hookInfoCache.set(sch.id, saveRes.hook);
        } else if (saveRes?.schedule && !isEventSchedule(saveRes.schedule)) {
          hookInfoCache.delete(sch.id);
          hookTokenVisible.delete(sch.id);
        }
        clearScheduleEditDraft(sch.id);
        showToast(tr("定时设置已保存", "Automation saved"));
        await refreshFn();
        renderScheduleDrawer(root, refreshFn);
      } catch (err) {
        revealEventTriggerValidationError(root, draft);
        revealHubFormValidationError(root, draft, err);
        showToast(err.message, true);
      }
    });
  }

  if (activeTab === "edit" && !isHub) {
    root.querySelector("#sch-edge-dispatch-adjust")?.addEventListener("click", () => {
      resetDispatchModalState();
      setState({
        selectedScheduleKey: null,
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchContextId: "",
        dispatchPreselect: sch.agent_id ? [sch.agent_id] : [],
        dispatchGoalPrefill: isEn()
          ? `Please adjust your self-managed scheduled job "${sch.name}" (ID: ${sch.id}, current schedule: ${formatHumanSchedule(sch)}): `
          : `请帮我调整你自管的定时任务「${sch.name}」（代号 ${sch.id}，当前周期：${formatHumanSchedule(sch)}）的排期或执行内容：`,
      });
    });

    root.querySelector("#sch-drawer-edge-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget || e.target);
      const graceRaw = String(fd.get("grace_sec") || "").trim();
      // 严守 Edge 边界：仅提交中台观测属性，绝不携带 cron_expr / every / interval_min / timezone
      const payload = {
        name: String(fd.get("name") || "").trim() || sch.name,
        summary: String(fd.get("summary") || "").trim(),
        grace_sec: graceRaw === "" ? null : Math.max(0, Math.trunc(Number(graceRaw))),
        enabled: Boolean(fd.get("enabled")),
        triggerable: Boolean(fd.get("triggerable")),
      };
      try {
        await api.upsertSchedule(sch.id, payload, sch.agent_id);
        showToast(tr("已保存外部定时观测设置", "Monitor settings saved"));
        await refreshFn();
        renderScheduleDrawer(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}

registerUiModule("schedule-drawer", { clearCache: clearScheduleDrawerCache });
