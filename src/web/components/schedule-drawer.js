import { api } from "../api.js";
import { formatHumanSchedule } from "../cron-human.js";
import { agentAvatar, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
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
  if (h === "paused") return { dot: "is-idle", pill: "pill", text: sch.driver === "edge" ? "已关闭逾期提醒" : "已暂停运行" };
  if (h === "running") return { dot: "is-run", pill: "pill pill-primary", text: "执行中" };
  if (h === "attention") return { dot: "is-warn", pill: "pill pill-warning", text: "待你介入" };
  if (h === "missed") return { dot: "is-fail", pill: "pill pill-danger", text: "超时未报" };
  if (h === "failing") return { dot: "is-fail", pill: "pill pill-danger", text: "上次失败" };
  if (isScheduleNotifyDeliveryIssue(sch)) return { dot: "is-warn", pill: "pill pill-warning", text: "已完成，通知未送达" };
  if (h === "healthy") return { dot: "is-ok", pill: "pill pill-success", text: "正常" };
  return { dot: "is-idle", pill: "pill", text: sch.driver === "hub" ? (isEventSchedule(sch) ? "等待触发" : "待运行") : "待首报" };
}

function runStateText(state) {
  if (state === "noop") return "无新内容";
  if (state === "skipped_overlap") return "跳过重入";
  if (state === "skipped_paused") return "目标暂停跳过";
  if (state === "debounced_canceled") return "防抖窗口内已取消";
  if (state === "deduped") return "去重跳过";
  if (state === "dropped_overlap") return "重叠等待超时丢弃";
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
  if (status === "completed") return { dot: "is-ok", text: "已完成" };
  if (status === "running") return { dot: "is-run", text: "执行中" };
  if (status === "waiting_confirm") return { dot: "is-warn", text: "待你确认" };
  if (status === "paused_error") return { dot: "is-fail", text: "出错暂停" };
  if (status === "skipped") return { dot: "is-muted", text: "已跳过" };
  if (status === "canceled") return { dot: "is-fail", text: "已终止" };
  return { dot: "is-idle", text: "待触发" };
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
  if (src === "step") return "步骤指定";
  if (src === "agent_default") return "Agent 默认";
  if (src === "dispatch") return "派单指定";
  return "终端默认";
}

function renderEffectiveStepTargetsHtml(effStep) {
  const targets = Array.isArray(effStep?.targets) ? effStep.targets : [];
  if (!targets.length) return "";
  return `
    <div class="sch-effective-models">
      ${targets
        .map((t) => {
          const mText = t.effective_model || "跟随终端默认";
          const srcText = modelSourceLabel(t.model_source);
          const thinkText = t.effective_thinking
            ? ` · ${t.effective_thinking}`
            : t.thinking_source === "embedded"
              ? " · 内置档位"
              : "";
          const isBad = t.model_valid === false;
          return `
            <div class="sch-effective-model-item ${isBad ? "is-invalid" : ""}">
              <div class="row" style="gap:5px;flex-wrap:wrap">
                ${targets.length > 1 ? `<span class="muted" style="font-size:11px">${escapeHtml(t.agent_name || t.agent_id)}:</span>` : ""}
                <span class="chip ${isBad ? "pill-danger" : "chip-model"}" style="font-size:11px">${escapeHtml(mText)}${escapeHtml(thinkText)}</span>
                <span class="tag-subtle">${escapeHtml(srcText)}</span>
              </div>
              ${isBad && t.model_error ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:3px;white-space:normal">⚠ ${escapeHtml(t.model_error)}</div>` : ""}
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
      ? "每次完成都提醒"
      : mode === "receipt"
        ? "按脚本回执自动提醒"
        : mode === "rule"
          ? "单条条件规则"
          : "仅出错提醒";
  const delivery = audit.delivery && typeof audit.delivery === "object" ? audit.delivery : null;
  const channels = Array.isArray(delivery?.channels) ? delivery.channels : [];
  const badge = formatNotifyDeliveryBadge(delivery);

  return `
    <div class="card stack-sm" style="padding:10px 12px;background:var(--bg)" data-sch-notify-audit-card>
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <strong style="font-size:12px">通知审计</strong>
          <span class="tag-subtle">${escapeHtml(modeLabel)}</span>
          <span class="tag-subtle" data-sch-notify-badge-tone="${escapeHtml(badge.tone)}">${escapeHtml(badge.label)}</span>
        </div>
      </div>
      <div class="stack-sm" style="font-size:12px">
        <div class="muted">
          <strong>评估：</strong>${audit.matched ? "命中推送条件" : "未触发推送"}
          ${audit.urgency ? ` · 紧急度 <span class="mono">${escapeHtml(audit.urgency)}</span>` : ""}
          ${audit.capped_urgency ? ` <span class="tag-subtle">已防越权降级为 high</span>` : ""}
          ${audit.reason ? ` · ${escapeHtml(audit.reason)}` : ""}
        </div>
        ${audit.title ? `<div><span class="muted">标题：</span>${escapeHtml(audit.title)}</div>` : ""}
        ${audit.body_preview ? `<div class="muted" style="white-space:normal">${escapeHtml(audit.body_preview)}</div>` : ""}
        ${
          delivery
            ? `<div class="muted">
                <strong>投递：</strong>${escapeHtml(badge.label || delivery.status || "-")}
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
                      ? `HTTP ${c.status || 200}${c.attempts > 1 ? ` · ${c.attempts}次` : ""}`
                      : `${c.status ? `HTTP ${c.status}` : ""}${c.business_code != null ? ` code=${c.business_code}` : ""} ${c.error || "失败"}`;
                    return `<span class="tag-subtle">${escapeHtml(c.channel)}: ${c.ok ? "成功" : "失败"} (${escapeHtml(detail.trim())})</span>`;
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
  if (shouldShowCoordinatorRunTab(sch)) {
    const c = coordRun?.coordinator || null;
    const isCoordActive = Boolean(c && ["running", "waiting_subtasks"].includes(c.status));
    const leaderId = c?.agent_id || tpl.steps?.[0]?.agents?.[0] || "";
    const leaderAg = leaderId ? agentMap.get(leaderId) : null;
    const summaryText = coordRun?.error_message || stripMarkdown(coordRun?.summary || "") || tpl.input_text || sch.summary || "";
    return `
      <div class="stack-md">
        ${
          coordRun && c
            ? `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:8px;flex-wrap:wrap">
                    <span class="pill ${coordinatorStatusTone(c.status)}">${escapeHtml(coordinatorStatusLabel(c.status))}</span>
                    <strong style="font-size:13px">${escapeHtml(coordRun.title || sch.name)}</strong>
                    <span class="tag-subtle">第 ${c.current_round}/${c.max_rounds} 轮 · 已派 ${c.total_subtasks}/${c.max_subtasks} 子任务</span>
                  </div>
                  <div class="row" style="gap:6px">
                    ${
                      isCoordActive && coordRun.context_id
                        ? `<button type="button" class="btn btn-danger btn-sm" data-sch-coord-stop="${escapeHtml(coordRun.context_id)}" data-sch-coord-root="${escapeHtml(c.root_task_id || "")}">停止协作</button>`
                        : ""
                    }
                    ${
                      coordRun.context_id
                        ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-jump-thread="${escapeHtml(coordRun.context_id)}">查看过程树 →</button>`
                        : ""
                    }
                  </div>
                </div>
                <div class="row" style="gap:6px;margin-top:4px">
                  ${leaderId ? `${agentAvatar(leaderAg || { id: leaderId }, { size: "xs" })}<span class="muted" style="font-size:12px">负责人：${escapeHtml(leaderAg ? agentDisplayName(leaderAg, leaderId) : leaderId)}</span>` : ""}
                  ${coordRun.duration_ms != null ? `<span class="muted" style="font-size:11px">· 耗时 ${escapeHtml(formatDuration(coordRun.duration_ms))}</span>` : ""}
                </div>
                ${summaryText ? `<div class="${coordRun.error_message ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;white-space:normal;margin-top:4px">${escapeHtml(summaryText)}</div>` : ""}
              </div>`
            : `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:8px">
                    <span class="chip chip-hub">负责人异步协作</span>
                    <strong style="font-size:13px">尚未运行过 · 当前配置预览</strong>
                  </div>
                  <button type="button" class="btn btn-primary btn-sm" id="sch-run-preview-trigger">${uiIcon("play", 12)} 立即试跑</button>
                </div>
                <div class="muted" style="font-size:12px">
                  负责人：${escapeHtml(leaderAg ? agentDisplayName(leaderAg, leaderId) : (leaderId || "-"))} · 最多 ${Number(tpl.coordinator?.max_rounds || 8)} 轮 · 最多 ${Number(tpl.coordinator?.max_subtasks || 12)} 子任务
                </div>
                ${summaryText ? `<div class="muted" style="font-size:12px">${escapeHtml(summaryText)}</div>` : ""}
              </div>`
        }
      </div>
    `;
  }

  const latestRunId = findLatestRunId(sch);
  if (latestRunId && (!wfDetail || !wfDetail.run)) {
    return `<div class="muted" style="padding:16px">正在加载本轮协作过程...</div>`;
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
              name: st.name || (arr.length === 1 ? "执行任务" : `第 ${idx + 1} 步`),
              agents: Array.isArray(st.agents) ? st.agents : [],
              instruction: String(st.instruction || "").trim(),
              gate: Boolean(st.gate),
            }))
          : legacyTo.length
            ? [{ key: "step-1", name: legacyTo.length > 1 ? "多方并行执行" : "执行任务", agents: legacyTo, instruction: "" }]
            : []),
        ...(sch.summarize_by || tpl.summarize_by
          ? [{ key: "summarize", name: "收尾汇总", agents: [sch.summarize_by || tpl.summarize_by], instruction: String(tpl.summarize_prompt || "").trim() }]
          : []),
      ];
  const stepStates = Array.isArray(run?.step_states) ? run.step_states : [];

  const headerHtml = run
    ? `<div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:8px;flex-wrap:wrap;min-width:0">
          <span class="pill ${workflowStatusTone(run.status)}">${escapeHtml(workflowStatusLabel(run.status))}</span>
          <strong style="font-size:13px" class="truncate">${escapeHtml(run.title || "本轮执行")}</strong>
        </div>
        <div class="row" style="gap:6px">
          ${run.status === "running" ? `<button type="button" class="btn btn-danger btn-sm" data-sch-wf-running-cancel="${escapeHtml(run.id)}">终止本轮</button>` : ""}
          ${run.context_id ? `<button type="button" class="btn btn-ghost btn-sm" data-sch-jump-thread="${escapeHtml(run.context_id)}">完整记录 ${uiIcon("arrow-right", 12)}</button>` : ""}
        </div>
      </div>`
    : `<div class="card stack-sm" style="padding:12px;background:var(--bg)">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px">${hasCanonicalSteps ? "尚未运行过 · 当前编排预览" : "旧版格式 · 需重新保存后继续运行"}</strong>
          ${hasCanonicalSteps ? `<button type="button" class="btn btn-primary btn-sm" id="sch-run-preview-trigger">${uiIcon("play", 12)} 立即试跑</button>` : ""}
        </div>
        ${tpl.input_text || sch.summary ? `<div class="muted" style="font-size:12px">${escapeHtml(tpl.input_text || sch.summary)}</div>` : ""}
      </div>`;

  const legacyModelBannerHtml = sch.legacy_top_level_ignored
    ? `<div class="schedule-snippet is-err" style="white-space:normal;padding:8px 10px;border-radius:8px;background:var(--danger-soft,rgba(239,68,68,.08))">⚠ 检测到旧版顶层模型配置已废除，已拦截自动运行以防静默换模型；请点右上角「编辑」按步骤重新指定模型并保存。</div>`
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
          <strong>已完成，${escapeHtml(runDeliveryInfo.label)}</strong>
          <div class="muted" style="font-size:12px;margin-top:2px">任务本身已执行成功，无需重跑；请检查通知渠道或直接查看结果。</div>
        </div>
        ${run?.context_id || sch.last_run?.context_id ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-jump-thread="${escapeHtml(run?.context_id || sch.last_run?.context_id)}">查看结果 ${uiIcon("arrow-right", 12)}</button>` : ""}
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
                    const preview = t.error_message
                      ? t.error_message
                      : emptyRec
                        ? "空回执（未提交有效内容）"
                        : stripMarkdown(t.receipt?.summary || t.receipt?.text || "").slice(0, 180);
                    return `
                      <div class="sch-run-task">
                        <div class="row-between" style="gap:6px;flex-wrap:wrap">
                          <div class="row" style="gap:6px">
                            ${agentAvatar(ag || { id: t.to_agent_id }, { size: "xs" })}
                            <span style="font-size:12px;font-weight:600">${escapeHtml(ag ? agentDisplayName(ag, t.to_agent_id) : t.to_agent_id)}</span>
                            <span class="status-dot ${emptyRec ? "is-warn" : runDotClass(t.state)}"></span>
                            <span class="muted" style="font-size:11px">${emptyRec ? "空回执" : escapeHtml(stateLabel(t.state))}</span>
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
              ? `${renderAgentTags(st.agents, agentMap)}<div class="muted" style="font-size:12px;margin-top:6px">${escapeHtml(ss.skip_reason || "前序检查关卡已判定无需继续，本步已跳过")}</div>`
              : `${renderAgentTags(st.agents, agentMap)}${!run && st.instruction ? `<div class="muted" style="font-size:12px;margin-top:6px">${escapeHtml(st.instruction)}</div>` : ""}`;

          return `
            <div class="sch-run-step card" style="padding:10px 12px;background:var(--bg)">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:6px">
                  <span class="status-dot ${stInfo.dot}"></span>
                  <strong style="font-size:12px">第 ${idx + 1} 步 · ${escapeHtml(st.name || `第 ${idx + 1} 步`)}</strong>
                  ${st.gate && idx < steps.length - 1 ? `<span class="tag-subtle">检查关卡</span>` : ""}
                  ${st.key === "summarize" ? `<span class="tag-subtle">收尾</span>` : ""}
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
      ${run && (run.status === "paused_error" || run.status === "waiting_confirm") ? renderWorkflowActionControls(run, { prefix: "sch-wf" }) : ""}
    </div>
  `;
}

function renderHistoryHtml(sch) {
  const runs = [...(Array.isArray(sch.recent_runs) ? sch.recent_runs : [])].reverse();
  if (!runs.length) return `<div class="empty-box" style="padding:20px">暂无运行或上报记录</div>`;
  return `
    <div class="stack-sm">
      ${runs
        .map((r) => {
          const cleanSum = r.error_message ? r.error_message : stripMarkdown(r.summary || "");
          const targets = Array.isArray(r.targets_summary) ? r.targets_summary : [];
          return `
            <div class="card sch-history-item" style="padding:10px 12px;background:var(--bg)">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:7px">
                  <span class="status-dot ${runDotClass(r.state)}"></span>
                  <strong style="font-size:12px">${escapeHtml(runStateText(r.state))}</strong>
                  ${r.workflow_step?.total ? `<span class="tag-subtle">第 ${Number(r.workflow_step.index) + 1}/${r.workflow_step.total} 步${r.workflow_step.name ? ` · ${escapeHtml(r.workflow_step.name)}` : ""}</span>` : ""}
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
                      ${targets.map((ts) => `<span class="tag-subtle" title="${escapeHtml(ts.error_message || "")}"><span class="status-dot ${runDotClass(ts.state)}" style="width:6px;height:6px;margin-right:4px"></span>${escapeHtml(ts.agent_name || ts.agent_id)}</span>`).join("")}
                    </div>`
                  : ""
              }
              ${r.context_id ? `<div style="margin-top:6px;text-align:right"><button type="button" class="btn btn-ghost btn-sm" data-sch-jump-thread="${escapeHtml(r.context_id)}">查看记录 ${uiIcon("arrow-right", 12)}</button></div>` : ""}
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

function formatTriggerToast(res, name, fallbackVerb = "已触发") {
  if (res?.noop) {
    if (res.reason === "duplicate" || res.reason === "dedup_hit") return `「${name}」前置检查已去重跳过（无新内容）`;
    return `「${name}」前置检查未发现新内容，已跳过`;
  }
  return `${fallbackVerb}「${name}」`;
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
      showToast(formatTriggerToast(res, sch.name, "已开始试跑"));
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
      if (!confirm("确认终止这项定时协作的本轮执行吗？")) return;
      try {
        await api.cancelWorkflow(runId, "在定时任务抽屉终止本轮");
        showToast("已终止本轮协作");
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
      if (!cid || !confirm("确认停止本轮负责人异步协作并取消全部在途任务吗？")) return;
      try {
        await api.stopCoordinator(cid, { ...(rootId ? { root_task_id: rootId } : {}), reason: "在定时任务抽屉停止协作" });
        showToast("已停止本轮负责人协作");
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
    cancelSource: "在定时任务抽屉",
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
        <span>加载本轮过程失败：${escapeHtml(err?.message || "网络异常")}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="sch-run-reload-btn">重试加载</button>
      </div>`;
      runPanel.querySelector("#sch-run-reload-btn")?.addEventListener("click", () => {
        runPanel.innerHTML = `<div class="muted" style="padding:16px">正在加载本轮协作过程...</div>`;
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

  const summaryCard = `
    <div class="card stack-sm" style="padding:12px;background:var(--bg)">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">Webhook 事件触发参数</strong>
        <div class="row" style="gap:6px">
          <span class="tag-subtle">版本 v${escapeHtml(String(keyVersion))}</span>
          <span class="${pendingCount > 0 ? "sch-pending-badge" : "tag-subtle"}" data-sch-hook-pending>${pendingCount} 条排队</span>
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
        <strong style="font-size:12px">方式 C：复制给本机 AI 助手的接入说明</strong>
        <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-ai-guide">复制接入说明</button>
      </div>
      <div class="muted" style="font-size:11px">仅含安全占位与协议说明，永远不包含真实令牌（即使上方已显示）、真实地址、私密数据或任务提示词。</div>
      <details class="adv-details" data-sch-hook-ai-guide-details>
        <summary style="font-size:11px">查看接入说明内容</summary>
        <div class="code-box" id="sch-hook-ai-guide-box" style="font-size:11px;user-select:all;margin-top:6px">${escapeHtml(aiGuideText)}</div>
      </details>
    </div>
  `;

  if (loadError) {
    return `
      <div class="stack-md">
        ${summaryCard}
        <div class="error-banner row-between" style="gap:8px;flex-wrap:wrap">
          <span>加载 Webhook 令牌失败：${escapeHtml(loadError)}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-reload-btn">重试加载</button>
        </div>
        ${aiGuideCard}
      </div>
    `;
  }

  if (!hookInfo) {
    return `
      <div class="stack-md">
        ${summaryCard}
        <div class="muted" style="padding:16px">正在加载 Webhook 地址与令牌...</div>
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
          <strong style="font-size:12px">触发地址 (POST)</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-url">复制 URL</button>
        </div>
        <div class="code-box mono" id="sch-hook-url-box" style="word-break:break-all">${escapeHtml(hookUrl)}</div>

        <div class="row-between" style="gap:8px;flex-wrap:wrap;margin-top:6px">
          <strong style="font-size:12px">专用 HMAC 令牌 (ah_hk_*)</strong>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-ghost btn-sm" id="sch-hook-toggle-token">${isTokenVisible ? "隐藏令牌" : "显示令牌"}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-token">复制令牌</button>
            <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-rotate-token">轮换令牌</button>
          </div>
        </div>
        <div class="code-box mono" id="sch-hook-token-box" style="word-break:break-all">${escapeHtml(displayToken)}</div>
        <div class="muted" style="font-size:11px">请通过 <code class="mono">Authorization: Bearer ...</code> 或 <code class="mono">X-AH-Hook-Token</code> 请求头发送，勿将令牌放进 URL 查询参数；该令牌仅可触发当前任务，无法访问其他 API。</div>
      </div>

      <div class="stack-sm">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:12px">方式 A：curl 触发示例（fire）</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-fire">复制触发命令</button>
        </div>
        <div class="code-box" id="sch-hook-fire-curl">${escapeHtml(snippets.fireCurl)}</div>
      </div>

      ${
        allowCancel && snippets.cancelCurl
          ? `<div class="stack-sm">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <strong style="font-size:12px">防抖窗内撤销示例（cancel）</strong>
                <button type="button" class="btn btn-secondary btn-sm" id="sch-hook-copy-cancel">复制撤销命令</button>
              </div>
              <div class="code-box" id="sch-hook-cancel-curl">${escapeHtml(snippets.cancelCurl)}</div>
            </div>`
          : ""
      }

      <div class="stack-sm" style="background:var(--surface-2);padding:12px;border-radius:10px">
        <strong style="font-size:12px">方式 B：iPhone / Mac 快捷指令（获取 URL 内容）</strong>
        <div class="muted" style="font-size:11px">
          方法选 <code class="mono">POST</code>；头部添加 <code class="mono">Authorization: Bearer &lt;令牌&gt;</code> 与 <code class="mono">Content-Type: application/json</code>；请求体如下（注意 <code class="mono">key</code> 仅允许字母、数字、<code class="mono">.</code> <code class="mono">_</code> <code class="mono">-</code>，不可含 <code class="mono">=</code>）：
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
    void copyText(hookUrl, "已复制 Hook URL");
  });
  hookPanel.querySelector("#sch-hook-copy-token")?.addEventListener("click", () => {
    if (!hookToken) {
      showToast("令牌尚未加载完成，请稍后重试", true);
      return;
    }
    void copyText(hookToken, "已复制 Hook Token");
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
      showToast("令牌尚未加载完成，请稍后重试", true);
      return;
    }
    const s = buildHookQuickSnippets({ hookUrl, hookToken, allowCancel, maskToken: false });
    void copyText(s.fireCurl, "已复制触发命令");
  });
  hookPanel.querySelector("#sch-hook-copy-cancel")?.addEventListener("click", () => {
    if (!hookToken) {
      showToast("令牌尚未加载完成，请稍后重试", true);
      return;
    }
    const s = buildHookQuickSnippets({ hookUrl, hookToken, allowCancel, maskToken: false });
    void copyText(s.cancelCurl, "已复制撤销命令");
  });
  hookPanel.querySelector("#sch-hook-copy-ai-guide")?.addEventListener("click", () => {
    void copyText(
      buildHookAiGuide({ trigger: trig }),
      "已复制接入说明（仅含安全占位，不含令牌与提示词）"
    );
  });
  const rotateBtn = hookPanel.querySelector("#sch-hook-rotate-token");
  rotateBtn?.addEventListener("click", async () => {
    if (rotateBtn.disabled) return;
    if (!confirm(`确认轮换「${sch.name}」的 Webhook 令牌吗？轮换后旧 ah_hk_ 令牌将立即失效。`)) return;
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
      showToast("Webhook 令牌已轮换，旧令牌已立即失效");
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
        showToast(`令牌已轮换，但刷新列表失败：${refreshErr?.message || "请手动刷新"}`, true);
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
          loadError: "服务端未返回有效 Webhook 令牌，请点击重试或检查权限",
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
        loadError: err?.message || "请求失败（仅机主或总管可查看或轮换触发器令牌）",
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
    toggleBtn.textContent = sch.enabled ? (isEdge ? "关闭逾期提醒" : "暂停运行") : (isEdge ? "恢复逾期提醒" : "恢复运行");
    toggleBtn.setAttribute?.("data-next-enabled", sch.enabled ? "0" : "1");
    toggleBtn.title = isEdge
      ? (sch.enabled ? "仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知" : "恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知")
      : (sch.enabled ? "暂停此中台任务的后续运行" : "恢复此中台任务的后续运行");
  }
  const histCount = root.querySelector("[data-sch-history-count]");
  if (histCount) histCount.textContent = String((sch.recent_runs || []).length);

  const activeTab = resolveDrawerActiveTab(sch);
  if (activeTab === "hook" && isEventSchedule(sch)) {
    const pendingEl = root.querySelector("[data-sch-hook-pending]");
    if (pendingEl) {
      const pending = Math.max(0, Number(sch.pending_hooks_count || 0));
      pendingEl.textContent = `${pending} 条排队`;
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
  const playbooks = store.state?.playbooks || [];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const isHub = sch.driver === "hub";
  const isEvent = isEventSchedule(sch);
  const canTrigger = isHub || Boolean(sch.triggerable);
  const activeTab = resolveDrawerActiveTab(sch);
  const hi = healthInfo(sch);
  const sourceLabel = isHub
    ? (isEvent ? "事件触发" : "按时间运行")
    : `助手自己管理 · ${sch.agent_device_name || agentMap.get(sch.agent_id)?.name || sch.agent_id}`;

  // 仅展示服务端实际提供的创建/修改归属，缺失时不补造历史归属
  const rawCreatedBy = typeof sch.created_by === "string" ? sch.created_by.trim() : "";
  const rawUpdatedBy = typeof sch.updated_by === "string" ? sch.updated_by.trim() : "";
  const formatActorName = (id, nameHint) => {
    if (id === "owner") return "机主";
    return nameHint || agentMap.get(id)?.name || id;
  };
  const auditParts = [];
  if (rawCreatedBy) auditParts.push(`由 ${formatActorName(rawCreatedBy, sch.created_by_name)} 创建`);
  if (rawUpdatedBy && rawUpdatedBy !== rawCreatedBy) {
    auditParts.push(`最近由 ${formatActorName(rawUpdatedBy, sch.updated_by_name)} 修改`);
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
  const edgePeriodRaw = sch.cron_expr ? `${sch.cron_expr} · ${sch.timezone || "Asia/Shanghai"}` : `${formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const edgePresetEvery = EDGE_EVERY_PRESETS.find((p) => p.min === sch.interval_min)?.id || `${sch.interval_min || 60}m`;
  const snippets = !isHub
    ? buildEdgeQuickSnippets({ hubUrl: store.state?.hub_url, schId: sch.id, schName: sch.name, every: edgePresetEvery })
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
              ${sch.has_invalid_model ? `<span class="pill pill-danger">模型配置失效</span>` : ""}
            </div>
            <div class="muted" style="font-size:12px;margin-top:4px">${escapeHtml(sourceLabel)} · ${escapeHtml(formatHumanSchedule(sch))}</div>
            ${auditParts.length ? `<div class="muted" style="font-size:11px;margin-top:3px">${escapeHtml(auditParts.join(" · "))}</div>` : ""}
          </div>
          <div class="auto-drawer-head-actions">
            ${canTrigger ? `<button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-run">${uiIcon("play", 12)} 立即运行</button>` : ""}
            <button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-toggle-enabled" data-next-enabled="${sch.enabled ? "0" : "1"}" title="${escapeHtml(!isHub ? (sch.enabled ? "仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知" : "恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知") : (sch.enabled ? "暂停此中台任务的后续运行" : "恢复此中台任务的后续运行"))}">${sch.enabled ? (!isHub ? "关闭逾期提醒" : "暂停运行") : (!isHub ? "恢复逾期提醒" : "恢复运行")}</button>
            <button type="button" class="btn btn-ghost btn-sm btn-icon btn-danger-ghost" id="sch-drawer-delete" title="移除定时" aria-label="移除定时">${uiIcon("trash", 14)}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="sch-drawer-close">关闭</button>
          </div>
        </div>

        <div class="seg-control auto-drawer-tabs" style="margin-bottom:14px">
          ${
            isHub
              ? `<button type="button" class="seg-btn ${activeTab === "run" ? "active" : ""}" data-sch-drawer-tab="run">本轮过程</button>
                 ${isEvent ? `<button type="button" class="seg-btn ${activeTab === "hook" ? "active" : ""}" data-sch-drawer-tab="hook">Webhook 接入</button>` : ""}
                 <button type="button" class="seg-btn ${activeTab === "edit" ? "active" : ""}" data-sch-drawer-tab="edit">编辑设置</button>
                 <button type="button" class="seg-btn ${activeTab === "history" ? "active" : ""}" data-sch-drawer-tab="history">执行历史 (<span data-sch-history-count>${(sch.recent_runs || []).length}</span>)</button>`
              : `<button type="button" class="seg-btn ${activeTab === "edit" ? "active" : ""}" data-sch-drawer-tab="edit">编辑设置</button>
                 <button type="button" class="seg-btn ${activeTab === "history" ? "active" : ""}" data-sch-drawer-tab="history">执行历史 (<span data-sch-history-count>${(sch.recent_runs || []).length}</span>)</button>
                 <button type="button" class="seg-btn ${activeTab === "checkin" ? "active" : ""}" data-sch-drawer-tab="checkin">接入上报</button>`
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
                        ? `<div class="error-banner" style="font-size:12px">检测到模型配置失效：${escapeHtml(
                            (Array.isArray(sch.effective_steps) ? sch.effective_steps : [])
                              .flatMap((st) => (Array.isArray(st.targets) ? st.targets : []))
                              .find((t) => t.model_valid === false && t.model_error)?.model_error ||
                              "部分步骤配置的模型不在最新可用目录中，请在下方高级设置中重新选择"
                          )}</div>`
                        : ""
                    }
                    <div class="field">
                      <span>1. 什么时候</span>
                      <div data-sch-time-slot>${renderHumanTimePicker(draft, { isCreate: false })}</div>
                    </div>
                    <div class="stack-sm">
                      <label class="field">
                        <span>2. 做什么${areAllStepsPureScript(draft, agentMap) ? "（快捷命令可留空）" : " *"}</span>
                        <textarea name="input_text" data-sch-goal-input rows="3" placeholder="写明执行目标与预期交付物..." ${areAllStepsPureScript(draft, agentMap) ? "" : "required"}>${escapeHtml(draft.inputText)}</textarea>
                      </label>
                      <label class="field">
                        <span>任务名称</span>
                        <input type="text" name="name" data-sch-name-input value="${escapeHtml(draft.name)}" placeholder="例如：每日代码巡检" />
                      </label>
                    </div>
                    <div class="field">
                      <span>3. 谁来做</span>
                      <div data-sch-who-slot>${renderHubWhoSection(draft, agents, devices, playbooks)}</div>
                    </div>
                    <div class="field">
                      <span>4. 何时提醒</span>
                      <div data-sch-notify-quick-slot>${renderHubNotifyQuickSection(draft)}</div>
                    </div>
                    ${renderHubAdvancedWorkspace(draft, { agents, devices, playbooks, isCreate: false })}
                    <div class="error-banner auto-form-error-banner hidden" role="alert" data-sch-form-error></div>
                    <div class="row-between" style="padding-top:4px;flex-wrap:wrap;gap:8px">
                      <span class="muted" style="font-size:11px">仅改名或调整时间不会覆盖既有步骤与规则</span>
                      <button type="submit" class="btn btn-primary" data-sch-submit-btn>保存修改</button>
                    </div>
                  </form>`
                : `<form id="sch-drawer-edge-form" class="stack-md" data-sch-edit-panel>
                    <div class="sch-edge-notice row-between" style="gap:10px;flex-wrap:wrap;align-items:center">
                      <span style="flex:1;min-width:200px">此定时由外部助手/脚本自行管理，中台与总管不直接修改其排期；如需调整，请直接给它派发任务让它自己修改并重新上报。</span>
                      <button type="button" class="btn btn-secondary btn-sm" id="sch-edge-dispatch-adjust">派任务让它调整</button>
                    </div>
                    <div class="card stack-sm" style="padding:12px;background:var(--bg)">
                      <div class="row-between">
                        <span class="muted" style="font-size:12px">所属节点</span>
                        <div class="row" style="gap:6px">
                          ${agentAvatar(edgeAgent || { id: sch.agent_id }, { size: "xs" })}
                          <strong style="font-size:13px">${escapeHtml(edgeAgent ? agentDisplayName(edgeAgent, sch.agent_id) : sch.agent_id)}</strong>
                        </div>
                      </div>
                      <div class="row-between" style="gap:10px">
                        <span class="muted" style="font-size:12px">当前排期（只读）</span>
                        <div style="text-align:right">
                          <div style="font-weight:600;font-size:13px">${escapeHtml(formatHumanSchedule(sch))}</div>
                          <div class="muted mono" style="font-size:11px" id="edge-readonly-period">${escapeHtml(edgePeriodRaw)}</div>
                        </div>
                      </div>
                    </div>
                    <label class="field"><span>显示名称</span><input type="text" name="name" value="${escapeHtml(sch.name)}" required /></label>
                    <label class="field"><span>备注说明（选填）</span><input type="text" name="summary" value="${escapeHtml(sch.summary || "")}" placeholder="例如：每周自动续签开发证书" /></label>
                    <label class="field"><span>超时宽限期（秒，留空则按周期自动计算）</span><input type="number" name="grace_sec" min="0" max="86400" value="${sch.grace_sec ?? ""}" placeholder="自动（当前 ${escapeHtml(sch.effective_grace_sec ?? "-")} 秒）" /></label>
                    <label class="row" style="font-size:13px;cursor:pointer;align-items:flex-start"><input type="checkbox" name="enabled" value="1" ${sch.enabled ? "checked" : ""} /><span>开启逾期提醒（关闭后仅静默逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知）</span></label>
                    <label class="row" style="font-size:13px;cursor:pointer"><input type="checkbox" name="triggerable" value="1" ${sch.triggerable ? "checked" : ""} /><span>显示「立即运行」按钮（仅当该助手同时监听中台新任务时勾选）</span></label>
                    <div style="text-align:right"><button type="submit" class="btn btn-primary">保存观测设置</button></div>
                  </form>`
              : activeTab === "history"
                ? `<div data-sch-history-list>${renderHistoryHtml(sch)}</div>`
                : `<div class="stack-md">
                    <div class="muted" style="font-size:12px">让助手或脚本在每次运行后上报结果。未按时上报时，按你的提醒设置处理。</div>
                    <div class="stack-sm">
                      <div class="row-between"><strong style="font-size:12px">方式 A：Bot 提示词片段</strong><button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-bot">复制提示词</button></div>
                      <div class="code-box" id="sch-drawer-bot-code">${escapeHtml(snippets.botPrompt)}</div>
                    </div>
                    <div class="stack-sm">
                      <div class="row-between"><strong style="font-size:12px">方式 B：ah schedule run 包装命令（0 Token）</strong><button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-cli">复制命令</button></div>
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
      showToast(formatTriggerToast(res, sch.name, "已触发"));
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
          ? (isHub ? `已恢复「${sch.name}」的运行` : `已恢复「${sch.name}」的逾期提醒`)
          : (isHub ? `已暂停「${sch.name}」的运行` : `已关闭「${sch.name}」的逾期提醒（助手任务仍会继续执行，失败仍可能触发通知）`)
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
    if (!confirm(`确认移除定时「${sch.name}」吗？历史任务记录仍保留。`)) return;
    try {
      await api.deleteSchedule(sch.id, isHub ? null : sch.agent_id);
      clearScheduleEditDraft(sch.id);
      hookInfoCache.delete(sch.id);
      hookTokenVisible.delete(sch.id);
      setState({ selectedScheduleKey: null });
      showToast("已移除");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  bindJumpThreadButtons(root);
  root.querySelector("#sch-drawer-copy-bot")?.addEventListener("click", () => void copyText(root.querySelector("#sch-drawer-bot-code")?.textContent || "", "已复制提示词"));
  root.querySelector("#sch-drawer-copy-cli")?.addEventListener("click", () => void copyText(root.querySelector("#sch-drawer-cli-code")?.textContent || "", "已复制包装命令"));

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
    bindHubFormEvents(root, draft, { agents, devices, playbooks, isCreate: false });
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
        showToast("定时设置已保存");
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
        dispatchPlaybookId: "",
        dispatchContextId: "",
        dispatchPreselect: sch.agent_id ? [sch.agent_id] : [],
        dispatchGoalPrefill: `请帮我调整你自管的定时任务「${sch.name}」（代号 ${sch.id}，当前周期：${formatHumanSchedule(sch)}）的排期或执行内容：`,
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
        showToast("已保存外部定时观测设置");
        await refreshFn();
        renderScheduleDrawer(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}
