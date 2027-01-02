import { api } from "../api.js";
import {
  buildEdgeQuickSnippets,
  formatEventTriggerSummary,
  isEventSchedule,
  isScheduleNotifyDeliveryIssue,
  resolveNotifyDeliveryStatus,
  slugifyScheduleId,
} from "../components/schedule-form.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { formatHumanSchedule, formatNextRunAtText } from "../cron-human.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { agentAvatar, deviceAvatar, deviceStatusOf, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { registerUiModule, setState, store } from "../state.js";
import { normalizeScheduleFilter } from "../schedule-filter.js";
import {
  agentDisplayName,
  escapeHtml,
  formatInterval,
  formatRelativeTime,
  showToast,
  sortDevicesForDisplay,
} from "../utils.js";

export { buildEdgeQuickSnippets, normalizeScheduleFilter, slugifyScheduleId };

function getScheduleFilters() {
  return [
    { id: "all", label: tr("全部", "All") },
    { id: "attention", label: tr("需关注", "Needs Attention") },
    { id: "disabled", label: tr("已暂停或静音", "Paused or Muted") },
  ];
}

export function isSchedulePanelOpen() {
  return Boolean(store.selectedScheduleKey || store.showScheduleModal);
}

registerUiModule("schedules", { isSchedulePanelOpen });

function isAbnormal(sch) {
  return sch.health === "missed" || sch.health === "failing" || sch.health === "attention";
}

function formatOverdueText(overdueMs) {
  const overMin = Math.max(1, Math.round((Number(overdueMs) || 0) / 60_000));
  if (isEn()) {
    if (overMin < 60) return `${overMin} min`;
    if (overMin < 1440) return `${Math.round((overMin / 60) * 10) / 10} hr`;
    const days = Math.round((overMin / 1440) * 10) / 10;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (overMin < 60) return `${overMin} 分钟`;
  if (overMin < 1440) return `${Math.round((overMin / 60) * 10) / 10} 小时`;
  return `${Math.round((overMin / 1440) * 10) / 10} 天`;
}

function rowStatusInfo(sch) {
  const h = sch.health || "idle";
  const isEdge = sch.driver !== "hub";
  const isUnscheduledEdge = isEdge && sch.cadence_configured === false;
  if (h === "failing") return { dot: "is-fail", pill: "pill pill-danger", text: tr("上次失败", "Last Run Failed") };
  if (h === "attention") return { dot: "is-warn", pill: "pill pill-warning", text: tr("待你介入", "Needs Attention") };
  if (isUnscheduledEdge) {
    return { dot: "is-idle", pill: "pill", text: tr("仅记录打卡", "Log check-ins only") };
  }
  if (!sch.enabled || h === "paused") {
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
  if (isEventSchedule(sch)) return { dot: "is-idle", pill: "pill", text: tr("等待触发", "Waiting for Event") };
  return {
    dot: "is-idle",
    pill: "pill",
    text: isEdge ? tr("待首报", "Awaiting First Report") : tr("待运行", "Pending"),
  };
}

function collectScheduleParticipantIds(sch) {
  const ids = new Set();
  if (Array.isArray(sch.resolved_targets)) {
    for (const id of sch.resolved_targets) {
      if (id) ids.add(String(id));
    }
  }
  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  if (Array.isArray(tpl.steps)) {
    for (const st of tpl.steps) {
      for (const id of Array.isArray(st?.agents) ? st.agents : []) {
        if (id) ids.add(String(id));
      }
    }
  }
  if (tpl.summarize_by) ids.add(String(tpl.summarize_by));
  if (sch.summarize_by) ids.add(String(sch.summarize_by));
  if (Array.isArray(sch.last_run?.targets_summary)) {
    for (const ts of sch.last_run.targets_summary) {
      if (ts?.agent_id) ids.add(String(ts.agent_id));
    }
  }
  if (sch.agent_id && sch.agent_id !== "__hub__") ids.add(String(sch.agent_id));
  return [...ids];
}

// 搜索覆盖名称、步骤、执行助手与关联电脑（含多步骤与收尾步涉及的全部电脑），绝不包含密钥字段。
function matchesScheduleSearch(sch, rawQuery, agentMap, deviceMap) {
  const query = String(rawQuery || "").trim().toLowerCase();
  if (!query) return true;

  const parts = [
    sch.name,
    sch.id,
    sch.agent_name,
    sch.agent_id !== "__hub__" ? sch.agent_id : "",
    sch.agent_device_id,
    sch.agent_device_name,
    sch.summary,
    sch.created_by_name,
    sch.updated_by_name,
    sch.last_run?.error_message,
    sch.last_run?.summary,
  ];

  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  if (Array.isArray(tpl.steps)) {
    for (const st of tpl.steps) {
      parts.push(st?.name, st?.instruction);
    }
  }
  if (tpl.summarize_prompt) parts.push(tpl.summarize_prompt);

  const devIds = new Set();
  if (Array.isArray(sch.device_ids)) {
    for (const did of sch.device_ids) {
      if (did) devIds.add(String(did));
    }
  }
  if (sch.agent_device_id) devIds.add(String(sch.agent_device_id));

  for (const aid of collectScheduleParticipantIds(sch)) {
    const ag = agentMap.get(aid);
    parts.push(aid, ag?.name, ag ? agentDisplayName(ag, aid) : "");
    if (ag?.device_id) devIds.add(String(ag.device_id));
    if (ag?.device_name) parts.push(ag.device_name);
  }

  for (const did of devIds) {
    const dev = deviceMap.get(did);
    parts.push(did, dev?.name, dev?.hostname);
  }

  return parts.filter(Boolean).join(" ").toLowerCase().includes(query);
}

function needsAttentionSchedule(sch) {
  return isAbnormal(sch) || isScheduleNotifyDeliveryIssue(sch);
}

function matchesScheduleFilter(sch, filter) {
  const norm = normalizeScheduleFilter(filter);
  if (norm === "attention") return needsAttentionSchedule(sch);
  if (norm === "disabled") return !sch.enabled;
  return true;
}

function computeFilterCounts(searchedSchedules) {
  const counts = {};
  for (const item of getScheduleFilters()) {
    counts[item.id] = searchedSchedules.filter((sch) => matchesScheduleFilter(sch, item.id)).length;
  }
  return counts;
}

function renderGroupHealthPills(items) {
  const failing = items.filter((s) => s.health === "failing").length;
  const missed = items.filter((s) => s.health === "missed").length;
  const attention = items.filter((s) => s.health === "attention").length;
  const notifyFail = items.filter(isScheduleNotifyDeliveryIssue).length;
  const en = isEn();
  return [
    failing ? `<span class="pill pill-danger">${en ? `${failing} failed` : `${failing} 项执行失败`}</span>` : "",
    missed ? `<span class="pill pill-danger">${en ? `${missed} overdue` : `${missed} 项超时未报`}</span>` : "",
    attention ? `<span class="pill pill-warning">${en ? `${attention} need attention` : `${attention} 项待介入`}</span>` : "",
    notifyFail
      ? `<span class="pill pill-warning">${en ? `${notifyFail} ${notifyFail === 1 ? "notification" : "notifications"} failed` : `${notifyFail} 项通知未送达`}</span>`
      : "",
  ].join("");
}

function renderFilterChipsHtml(activeFilter, counts) {
  const norm = normalizeScheduleFilter(activeFilter);
  return getScheduleFilters().map((item) => {
    const cnt = counts[item.id] ?? 0;
    const isErrChip = item.id === "attention" && cnt > 0;
    return `
      <button
        type="button"
        class="filter-chip auto-filter-chip ${norm === item.id ? "active" : ""}"
        data-sch-filter="${item.id}"
      >
        ${escapeHtml(item.label)}<span class="auto-filter-count ${isErrChip && norm !== item.id ? "seg-err-count" : ""}" data-sch-filter-count="${item.id}">${cnt}</span>
      </button>
    `;
  }).join("");
}

function renderLastOutcomeText(sch) {
  const isEdge = sch.driver !== "hub";
  const lastRun = sch.last_run;
  const lastAtText = sch.last_tick_at ? formatRelativeTime(sch.last_tick_at) : "";
  const en = isEn();

  if (sch.health === "missed") {
    const reason = lastRun?.error_message
      ? localizeHubSystemText(stripMarkdown(lastRun.error_message)).slice(0, 120)
      : isEdge
        ? (en
            ? `No report received on time (${formatOverdueText(sch.overdue_ms)} overdue)`
            : `超过预期时间未收到上报（已逾期 ${formatOverdueText(sch.overdue_ms)}）`)
        : (en
            ? `Did not run on time (${formatOverdueText(sch.overdue_ms)} overdue)`
            : `超过预期时间未运行（已逾期 ${formatOverdueText(sch.overdue_ms)}）`);
    return `<span class="auto-fact-err">${escapeHtml(reason)}</span>`;
  }
  if (sch.health === "failing") {
    const reason = lastRun?.error_message
      ? localizeHubSystemText(stripMarkdown(lastRun.error_message)).slice(0, 140)
      : tr("未收到明确失败原因", "No failure reason provided");
    return `<span class="auto-fact-err">${escapeHtml(reason)}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (sch.health === "attention") {
    const detail = lastRun?.workflow_status === "waiting_confirm"
      ? tr("等待确认下一步", "Waiting to confirm next step")
      : lastRun?.state === "auth-required"
        ? tr("等待你审批", "Waiting for your approval")
        : tr("等待你回复", "Waiting for your reply");
    const summary = lastRun?.summary ? stripMarkdown(lastRun.summary).slice(0, 60) : "";
    return `<span class="auto-fact-warn">${escapeHtml(detail)}${summary ? ` · ${escapeHtml(summary)}` : ""}</span>`;
  }
  if (isScheduleNotifyDeliveryIssue(sch)) {
    const delivery = lastRun?.notify_audit?.delivery;
    const badge = resolveNotifyDeliveryStatus(delivery);
    const errPart = delivery?.error
      ? stripMarkdown(String(delivery.error)).slice(0, 60)
      : delivery?.reason
        ? stripMarkdown(String(delivery.reason)).slice(0, 60)
        : "";
    return en
      ? `<span class="auto-fact-warn">Completed, ${escapeHtml(badge.label)}${errPart ? ` · ${escapeHtml(errPart)}` : ""}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""} (view the result or check notification channels — no need to re-run)</span>`
      : `<span class="auto-fact-warn">已完成，${escapeHtml(badge.label)}${errPart ? ` · ${escapeHtml(errPart)}` : ""}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}（请查看结果或检查通知渠道，无需重复执行）</span>`;
  }
  if (sch.health === "running") {
    return en
      ? `<span>Running${lastAtText ? ` (started ${escapeHtml(lastAtText)})` : ""}</span>`
      : `<span>正在执行${lastAtText ? `（开始于 ${escapeHtml(lastAtText)}）` : ""}</span>`;
  }
  if (lastRun?.state === "noop") {
    return `<span class="muted">${tr("无新内容（已记录）", "No new items (logged)")}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (lastRun?.state === "canceled") {
    const reason = lastRun.error_message
      ? localizeHubSystemText(stripMarkdown(lastRun.error_message)).slice(0, 80)
      : tr("已取消", "Canceled");
    return `<span class="muted">${escapeHtml(reason)}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (lastRun?.state === "completed" || lastAtText) {
    const rawSum = sch.summary || (lastRun?.summary ? stripMarkdown(lastRun.summary) : "");
    const sum = rawSum ? localizeHubSystemText(rawSum).slice(0, 96) : "";
    const doneLabel = lastAtText
      ? (en ? `Completed ${escapeHtml(lastAtText)}` : `${escapeHtml(lastAtText)}完成`)
      : tr("已完成", "Completed");
    return `<span class="muted">${doneLabel}${sum ? ` · ${escapeHtml(sum)}` : ""}</span>`;
  }
  return `<span class="muted">${isEdge ? tr("等待首次上报", "Waiting for first report") : tr("尚未运行", "Not yet run")}</span>`;
}

function renderNextScheduleText(sch) {
  const isEdge = sch.driver !== "hub";
  const isEvent = isEventSchedule(sch);
  const pending = Math.max(0, Number(sch.pending_hooks_count || 0));
  const en = isEn();

  if (isEdge && sch.cadence_configured === false) {
    return `<span class="muted">${tr("仅记录打卡（未设置预期周期，不检查逾期）", "Log check-ins only (no expected cadence; overdue checks off)")}</span>`;
  }

  if (!sch.enabled) {
    if (isEvent) {
      return en
        ? `<span class="muted">Paused receiving events${pending > 0 ? ` (${pending} queued before pause)` : ""}</span>`
        : `<span class="muted">已暂停接收触发${pending > 0 ? `（暂停前遗留 ${pending} 条待派）` : ""}</span>`;
    }
    if (isEdge) {
      return `<span class="muted">${tr("已关闭逾期提醒（任务仍会自己执行，失败仍可能触发通知）", "Overdue alerts off (agent still runs on its own; failures may still notify)")}</span>`;
    }
    return `<span class="muted">${tr("已暂停运行", "Paused")}</span>`;
  }

  if (isEvent) {
    return pending > 0
      ? `<span class="sch-pending-badge">${en ? `${pending} queued` : `排队 ${pending} 条`}</span>`
      : `<span class="muted">${tr("等待触发", "Waiting for event")}</span>`;
  }

  if (sch.missed) {
    return `<span class="sch-overdue">${isEdge ? tr("预期上报已逾期", "Report overdue by") : tr("已逾期", "Overdue by")} ${escapeHtml(formatOverdueText(sch.overdue_ms))}</span>`;
  }

  const nextMs = Number(sch.next_expected_at || 0);
  if (nextMs > 0) {
    const humanAt = formatNextRunAtText(nextMs, sch.timezone || "Asia/Shanghai");
    if (isEdge) {
      return `<span class="muted">${tr("预期上报：", "Expected report: ")}${escapeHtml(humanAt || tr("按周期上报", "On schedule"))}</span>`;
    }
    return `<span class="muted">${tr("下次运行：", "Next run: ")}${escapeHtml(humanAt || tr("待排期", "Pending"))}</span>`;
  }

  return `<span class="muted">${isEdge ? tr("等待首次上报", "Waiting for first report") : tr("待排期", "Pending")}</span>`;
}

function renderParticipantsText(sch, agentMap) {
  if (sch.driver !== "hub") {
    const ag = agentMap.get(sch.agent_id);
    const label = ag ? agentDisplayName(ag, sch.agent_id) : (sch.agent_name || sch.agent_id);
    return `
      <span class="sch-avatar-chain">
        ${agentAvatar(ag || { id: sch.agent_id }, { size: "xs" })}
        <span class="truncate">${escapeHtml(label)}</span>
      </span>
    `;
  }
  const targets = Array.isArray(sch.resolved_targets) && sch.resolved_targets.length
    ? sch.resolved_targets
    : collectScheduleParticipantIds(sch);
  if (!targets.length) {
    return `<span class="muted">${tr("未指定执行助手", "No agent assigned")}</span>`;
  }
  const names = targets.slice(0, 3).map((id) => agentDisplayName(agentMap.get(id) || { id }, id));
  const en = isEn();
  const suffix = targets.length > 3 ? (en ? ` +${targets.length - 3} more` : ` 等 ${targets.length} 位`) : "";
  const avatars = targets
    .slice(0, 3)
    .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentDisplayName(agentMap.get(id) || { id }, id) }))
    .join("");
  return `
    <span class="sch-avatar-chain">
      <span class="avatar-stack">${avatars}</span>
      <span class="truncate">${escapeHtml(names.join(en ? ", " : "、") + suffix)}</span>
    </span>
  `;
}

function renderScheduleRow(sch, agentMap) {
  const key = `${sch.agent_id}:::${sch.id}`;
  const isEdge = sch.driver !== "hub";
  const isEvent = isEventSchedule(sch);
  const trig = sch.task_template?.trigger || {};
  const canTrigger = !isEdge || Boolean(sch.triggerable);
  const notifyIssue = isScheduleNotifyDeliveryIssue(sch);
  const st = rowStatusInfo(sch);
  const en = isEn();
  const rawPeriodTip = isEvent
    ? `${tr("Webhook 事件推送", "Webhook event")} · ${formatEventTriggerSummary(trig)}`
    : `${sch.cron_expr || formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const humanLabel = formatHumanSchedule(sch);
  const missingTargets = Array.isArray(sch.missing_targets) ? sch.missing_targets : [];
  const nextLabel = isEvent ? tr("触发状态", "Trigger") : isEdge ? tr("预计上报", "Expected") : tr("下次安排", "Next run");

  return `
    <div
      class="auto-row ${isAbnormal(sch) ? "is-alert" : notifyIssue ? "is-notify-warn" : ""} ${!sch.enabled ? "is-paused" : ""}"
      data-sch-open="${escapeHtml(key)}"
      data-sch-driver="${escapeHtml(sch.driver || "edge")}"
    >
      <div class="auto-row-main">
        <div class="auto-row-top">
          <span class="status-dot ${st.dot}"></span>
          <button type="button" class="auto-row-title" aria-label="${tr("查看自动化详情 ", "View automation details: ")}${escapeHtml(sch.name)}">${escapeHtml(sch.name)}</button>
          <span class="${st.pill}">${escapeHtml(st.text)}</span>
          ${
            isEvent
              ? ""
              : `<span class="chip sch-period-chip" title="${escapeHtml(rawPeriodTip)}">${escapeHtml(humanLabel)}</span>`
          }
          ${
            missingTargets.length
              ? `<span class="pill pill-warning" title="${en ? `Removed agents: ${escapeHtml(missingTargets.join(", "))}` : `以下参与助手已不存在：${escapeHtml(missingTargets.join("、"))}`}">${tr("部分助手已删除", "Missing Agent")}</span>`
              : ""
          }
          ${
            sch.has_invalid_model
              ? `<span class="pill pill-danger" title="${tr("部分步骤配置的模型不在最新可用目录中，请编辑调整", "One or more steps use a model no longer in the available catalog; edit to update")}">${tr("模型配置失效", "Invalid Model")}</span>`
              : ""
          }
          ${
            sch.legacy_top_level_ignored
              ? `<span class="pill pill-danger" title="${tr("检测到旧版顶层模型配置，需重新保存后恢复运行", "Legacy top-level model config detected; re-save to resume running")}">${tr("需重新保存", "Re-save Required")}</span>`
              : ""
          }
        </div>

        <div class="auto-row-facts">
          <div class="auto-fact-line is-result">
            <span class="auto-fact-label">${tr("上次结果", "Last run")}</span>
            <span class="auto-fact-body">${renderLastOutcomeText(sch)}</span>
          </div>
          <div class="auto-fact-line">
            <span class="auto-fact-label" ${isEvent ? `title="${escapeHtml(rawPeriodTip)}"` : ""}>${nextLabel}</span>
            <span class="auto-row-next">${renderNextScheduleText(sch)}</span>
            <span class="sch-sub-sep">·</span>
            ${renderParticipantsText(sch, agentMap)}
          </div>
        </div>
      </div>

      <div class="auto-row-actions">
        ${
          notifyIssue
            ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-view-result="${escapeHtml(key)}" data-sch-result-ctx="${escapeHtml(sch.last_run?.context_id || "")}">${tr("查看结果", "View Result")}</button>`
            : ""
        }
        ${
          sch.health === "failing" || sch.health === "missed"
            ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-ack="${escapeHtml(key)}" data-sch-health="${escapeHtml(sch.health)}">${sch.health === "missed" ? tr("忽略并顺延", "Dismiss & Snooze") : tr("忽略异常", "Dismiss")}</button>`
            : ""
        }
        <button type="button" class="btn btn-secondary btn-sm" data-sch-edit="${escapeHtml(key)}">${tr("编辑", "Edit")}</button>
        ${
          canTrigger
            ? `<button type="button" class="btn ${notifyIssue ? "btn-ghost btn-subtle-rerun" : "btn-secondary"} btn-sm" data-sch-run="${escapeHtml(key)}" title="${notifyIssue ? tr("仅在需要重新执行任务时使用；若只需补看结果请点「查看结果」", "Only use if you want to re-run the task; click \"View Result\" to check the output") : tr("立即运行一次", "Run now")}">${uiIcon("play", 11)} ${tr("运行", "Run")}</button>`
            : ""
        }
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-sch-toggle-btn="${escapeHtml(key)}"
          data-next-enabled="${sch.enabled ? "0" : "1"}"
          title="${escapeHtml(isEdge ? (sch.enabled ? tr("仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知", "Only silences hub overdue alerts; the agent's own schedule keeps running and failures may still notify") : tr("恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知", "Resume hub overdue alerts; the agent's schedule keeps running and failures may still notify")) : (sch.enabled ? tr("暂停此中台任务的后续运行", "Pause future runs of this automation") : tr("恢复此中台任务的后续运行", "Resume future runs of this automation")))}"
        >${sch.enabled ? (isEdge ? tr("关闭逾期提醒", "Mute Overdue") : tr("暂停运行", "Pause")) : (isEdge ? tr("恢复逾期提醒", "Unmute Overdue") : tr("恢复运行", "Resume"))}</button>
      </div>
    </div>
  `;
}

function renderCollapsibleDeviceSection(id, title, deviceObj, items, agentMap, collapsedSet) {
  const isCollapsed = collapsedSet.has(id);
  const en = isEn();
  return `
    <div class="device-node-card sch-device-group auto-device-card" data-sch-device-card="${escapeHtml(id)}">
      <div class="device-node-head">
        <div
          class="device-node-toggle auto-device-toggle"
          role="button"
          tabindex="0"
          aria-expanded="${isCollapsed ? "false" : "true"}"
          data-toggle-sch-collapse="${escapeHtml(id)}"
        >
          <span class="device-chevron ${isCollapsed ? "" : "is-open"}">${uiIcon("chevron-right", 14)}</span>
          ${deviceObj ? deviceAvatar(deviceObj, { size: "sm", status: deviceStatusOf(deviceObj) }) : `<span class="avatar avatar-sm avatar-glyph">${uiIcon("sparkles", 13)}</span>`}
          <div style="min-width:0;flex:1">
            <div class="row" style="flex-wrap:wrap;gap:6px">
              <strong style="font-size:13px">${escapeHtml(title)}</strong>
              ${deviceObj?.is_local ? `<span class="pill pill-primary">${tr("这台电脑", "This Computer")}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-shrink:0">
          ${renderGroupHealthPills(items)}
          <span class="muted" style="font-size:12px">${en ? `${items.length} ${items.length === 1 ? "item" : "items"}` : `${items.length} 项`}</span>
        </div>
      </div>
      ${
        isCollapsed
          ? ""
          : `<div class="schedule-group-body">${items.map((sch) => renderScheduleRow(sch, agentMap)).join("")}</div>`
      }
    </div>
  `;
}

function renderSchedulesByThreeGroups(filtered, devices, agentMap, collapsedSet) {
  const hubItems = filtered.filter((s) => s.driver === "hub" && !isEventSchedule(s));
  const eventItems = filtered.filter((s) => s.driver === "hub" && isEventSchedule(s));
  const edgeItems = filtered.filter((s) => s.driver !== "hub");
  const sections = [];
  const en = isEn();
  const fmtCount = (n) => (en ? `${n} ${n === 1 ? "item" : "items"}` : `${n} 项`);

  if (hubItems.length) {
    sections.push(`
      <section class="card schedule-group sch-hub-section auto-group-card">
        <header class="schedule-group-head auto-group-head row-between">
          <div class="auto-group-title-wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("clock", 13)}</span>
            <strong style="font-size:14px">${tr("按时间运行", "Scheduled")}</strong>
            <span class="muted" style="font-size:12px">${tr("由中台到点主动发起", "Triggered automatically by the hub on schedule")}</span>
          </div>
          <div class="auto-group-meta">
            ${renderGroupHealthPills(hubItems)}
            <span class="muted" style="font-size:12px">${fmtCount(hubItems.length)}</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${hubItems.map((sch) => renderScheduleRow(sch, agentMap)).join("")}
        </div>
      </section>
    `);
  }

  if (eventItems.length) {
    const eventPending = eventItems
      .filter((x) => x.enabled)
      .reduce((sum, x) => sum + Math.max(0, Number(x.pending_hooks_count || 0)), 0);
    // 仅在多条事件任务时于头部汇总排队数，避免单条时与行内重复
    const showHeaderPending = eventItems.length > 1 && eventPending > 0;
    sections.push(`
      <section class="card schedule-group sch-event-section auto-group-card">
        <header class="schedule-group-head sch-event-head auto-group-head row-between">
          <div class="auto-group-title-wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("zap", 13)}</span>
            <strong style="font-size:14px">${tr("事件触发", "Event-Triggered")}</strong>
            <span class="muted" style="font-size:12px">${tr("收到外部 Webhook 推送后按需发起", "Triggered on demand by external Webhook pushes")}</span>
          </div>
          <div class="auto-group-meta">
            ${showHeaderPending ? `<span class="sch-pending-badge">${en ? `${eventPending} queued` : `排队 ${eventPending} 条`}</span>` : ""}
            ${renderGroupHealthPills(eventItems)}
            <span class="muted" style="font-size:12px">${fmtCount(eventItems.length)}</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${eventItems.map((sch) => renderScheduleRow(sch, agentMap)).join("")}
        </div>
      </section>
    `);
  }

  if (edgeItems.length) {
    const deviceMap = new Map(devices.map((d) => [d.id, d]));
    const byDevice = new Map();
    const cloudEdge = [];

    for (const sch of edgeItems) {
      const ag = agentMap.get(sch.agent_id);
      const devId = ag?.device_id || sch.agent_device_id || null;
      if (devId) {
        if (!byDevice.has(devId)) byDevice.set(devId, []);
        byDevice.get(devId).push(sch);
      } else {
        cloudEdge.push(sch);
      }
    }

    const deviceSections = [];
    for (const d of sortDevicesForDisplay(devices)) {
      const list = byDevice.get(d.id);
      if (list?.length) {
        deviceSections.push(renderCollapsibleDeviceSection(`edge-dev:${d.id}`, d.name || d.id, d, list, agentMap, collapsedSet));
        byDevice.delete(d.id);
      }
    }
    for (const [devId, list] of byDevice.entries()) {
      const dev = deviceMap.get(devId) || { id: devId, name: list[0]?.agent_device_name || devId };
      deviceSections.push(renderCollapsibleDeviceSection(`edge-dev:${devId}`, dev.name || devId, dev, list, agentMap, collapsedSet));
    }
    if (cloudEdge.length) {
      deviceSections.push(renderCollapsibleDeviceSection("edge-cloud", tr("云端 / 独立助手", "Cloud / Standalone Agents"), null, cloudEdge, agentMap, collapsedSet));
    }

    sections.push(`
      <section class="card schedule-group sch-edge-section auto-group-card">
        <header class="schedule-group-head auto-group-head row-between">
          <div class="auto-group-title-wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("link", 13)}</span>
            <strong style="font-size:14px">${tr("助手自己管理", "Agent-Managed")}</strong>
            <span class="muted" style="font-size:12px">${tr("助手按自身定时运行；关闭提醒仅静默逾期提醒，不会停止任务，失败仍可能触发通知", "Managed by each agent's own scheduler; muting only silences overdue alerts and won't stop the task or failure notices")}</span>
          </div>
          <div class="auto-group-meta">
            ${renderGroupHealthPills(edgeItems)}
            <span class="muted" style="font-size:12px">${fmtCount(edgeItems.length)}</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${deviceSections.join("")}
        </div>
      </section>
    `);
  }

  return `<div class="stack-md">${sections.join("")}</div>`;
}

function renderSchedulesListBody(schedules, devices, agentMap, deviceMap, filter, rawQuery, collapsedSet) {
  const searched = schedules.filter((sch) => matchesScheduleSearch(sch, rawQuery, agentMap, deviceMap));
  const filtered = searched.filter((sch) => matchesScheduleFilter(sch, filter));
  if (!filtered.length) {
    const hasActiveConstraint = Boolean(String(rawQuery || "").trim() || (filter && filter !== "all"));
    return `<div class="empty-box">
      <div style="font-weight:600;margin-bottom:6px">${schedules.length ? tr("当前筛选下暂无自动化任务", "No automations match this filter") : tr("还没有自动化任务", "No automations yet")}</div>
      <div style="font-size:12px;margin-bottom:14px">
        ${schedules.length
          ? tr("可以调整搜索词或切换其他状态筛选查看。", "Try adjusting your search query or switching to another status filter.")
          : tr("点击「新建自动化」按时间或事件发起任务。自行定时的助手也可通过「接入助手上报」记录结果并接收异常提醒。", "Click \"New Automation\" to run tasks on a schedule or via Webhook events. Self-scheduled agents can also report in via \"Connect Check-in\".")}
      </div>
      ${
        !schedules.length
          ? `<button type="button" class="btn btn-primary btn-sm" id="btn-empty-new-sch">${tr("+ 新建自动化", "+ New Automation")}</button>`
          : hasActiveConstraint
            ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-sch-clear-filter">${tr("清除筛选与搜索", "Clear Filters & Search")}</button>`
            : ""
      }
    </div>`;
  }

  return renderSchedulesByThreeGroups(filtered, devices, agentMap, collapsedSet);
}

function bindScheduleListEvents(listRoot, schedules, container, refreshFn, syncListRegion) {
  if (!listRoot || typeof listRoot.querySelectorAll !== "function") return;

  listRoot.querySelector("#btn-empty-new-sch")?.addEventListener("click", () => {
    resetScheduleModalState("hub", null);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: null });
  });

  listRoot.querySelector("#btn-sch-clear-filter")?.addEventListener("click", () => {
    const searchEl = container.querySelector("#sch-search-input");
    if (searchEl) searchEl.value = "";
    setState({ scheduleFilter: "all", scheduleSearch: "" });
  });

  const toggleCollapseById = (id) => {
    const cur = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);
    if (cur.has(id)) cur.delete(id);
    else cur.add(id);
    store.collapsedScheduleDeviceIds = [...cur];
    syncListRegion();
  };

  listRoot.querySelectorAll("[data-toggle-sch-collapse]").forEach((el) => {
    const id = el.getAttribute("data-toggle-sch-collapse");
    el.addEventListener("click", () => toggleCollapseById(id));
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleCollapseById(id);
      }
    });
  });

  listRoot.querySelectorAll("[data-sch-open]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target?.closest?.("button:not(.auto-row-title), a, input, label")) return;
      const key = row.getAttribute("data-sch-open");
      const driver = row.getAttribute("data-sch-driver") || "edge";
      setState({
        selectedScheduleKey: key,
        scheduleDrawerTab: driver === "hub" ? "run" : "edit",
        selectedAgentId: null,
        showSettingsDrawer: false,
      });
    });
  });

  listRoot.querySelectorAll("[data-sch-edit]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = btn.getAttribute("data-sch-edit");
      setState({
        selectedScheduleKey: key,
        scheduleDrawerTab: "edit",
        selectedAgentId: null,
        showSettingsDrawer: false,
      });
    });
  });

  listRoot.querySelectorAll("[data-sch-view-result]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctxId = btn.getAttribute("data-sch-result-ctx") || "";
      const key = btn.getAttribute("data-sch-view-result");
      if (ctxId) {
        setState({
          activeTab: "threads",
          threadFilter: "all",
          threadSearch: "",
          selectedThreadId: ctxId,
          selectedThreadDetail: null,
        });
        return;
      }
      setState({
        selectedScheduleKey: key,
        scheduleDrawerTab: "run",
        selectedAgentId: null,
        showSettingsDrawer: false,
      });
    });
  });

  listRoot.querySelectorAll("[data-sch-ack]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const key = btn.getAttribute("data-sch-ack");
      const [agentId, schId] = key.split(":::");
      const health = btn.getAttribute("data-sch-health") || "";
      const curSchedules = store.state?.schedules || schedules;
      const target = curSchedules.find((x) => x.agent_id === agentId && x.id === schId);
      if (!target) return;
      if (
        health === "missed" &&
        !confirm(
          isEn()
            ? `Dismiss the overdue alert for "${target.name}" and wait until the next cycle?`
            : `确认忽略「${target.name}」本次超时告警，并顺延等待下一个周期吗？`
        )
      ) {
        return;
      }
      try {
        const res = await api.ackSchedule(schId, target.driver === "hub" ? null : agentId);
        showToast(
          res?.skipped_window
            ? (isEn()
                ? `Dismissed overdue alert for "${target.name}" and snoozed to next cycle`
                : `已忽略「${target.name}」本次超时，已顺延至下个周期`)
            : (isEn()
                ? `Dismissed alert for "${target.name}"`
                : `已消除「${target.name}」的异常提示`)
        );
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  listRoot.querySelectorAll("[data-sch-run]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const key = btn.getAttribute("data-sch-run");
      const [agentId, schId] = key.split(":::");
      const curSchedules = store.state?.schedules || schedules;
      const target = curSchedules.find((x) => x.agent_id === agentId && x.id === schId);
      if (!target) return;
      btn.disabled = true;
      try {
        const res = await api.triggerSchedule(schId, {}, target.driver === "hub" ? null : agentId);
        if (res?.noop) {
          showToast(
            res.reason === "duplicate" || res.reason === "dedup_hit"
              ? (isEn()
                  ? `Pre-check skipped "${target.name}" (duplicate / no new items)`
                  : `「${target.name}」前置检查已去重跳过（无新内容）`)
              : (isEn()
                  ? `Pre-check found no new items for "${target.name}", skipped`
                  : `「${target.name}」前置检查未发现新内容，已跳过`)
          );
        } else {
          showToast(isEn() ? `Triggered "${target.name}"` : `已触发「${target.name}」`);
        }
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  listRoot.querySelectorAll("[data-sch-toggle-btn]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      const key = btn.getAttribute("data-sch-toggle-btn");
      const [agentId, schId] = key.split(":::");
      const nextEnabled = btn.getAttribute("data-next-enabled") === "1";
      const curSchedules = store.state?.schedules || schedules;
      const target = curSchedules.find((x) => x.agent_id === agentId && x.id === schId);
      if (!target) return;
      const isEdge = target.driver !== "hub";
      btn.disabled = true;
      try {
        await api.upsertSchedule(schId, { enabled: nextEnabled }, isEdge ? agentId : null);
        showToast(
          nextEnabled
            ? (isEdge
                ? (isEn() ? `Resumed overdue alerts for "${target.name}"` : `已恢复「${target.name}」的逾期提醒`)
                : (isEn() ? `Resumed "${target.name}"` : `已恢复「${target.name}」的运行`))
            : (isEdge
                ? (isEn()
                    ? `Muted overdue alerts for "${target.name}" (agent still runs on its own; failures may still notify)`
                    : `已关闭「${target.name}」的逾期提醒（助手任务仍会继续执行，失败仍可能触发通知）`)
                : (isEn() ? `Paused "${target.name}"` : `已暂停「${target.name}」的运行`))
        );
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

export function renderSchedulesView(container, refreshFn) {
  const s = store.state;
  if (!s) return;

  const schedules = s.schedules || [];
  const agents = s.agents || [];
  const devices = s.devices || [];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const deviceMap = new Map(devices.map((d) => [d.id, d]));

  const filter = normalizeScheduleFilter(store.scheduleFilter);
  const rawQuery = store.scheduleSearch || "";
  const collapsedSet = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);
  const searched = schedules.filter((sch) => matchesScheduleSearch(sch, rawQuery, agentMap, deviceMap));
  const counts = computeFilterCounts(searched);
  const disabledRecoverableCount = schedules.filter(
    (sch) => !sch.enabled && !(sch.driver !== "hub" && sch.cadence_configured === false)
  ).length;

  container.innerHTML = `
    <div class="auto-toolbar">
      <div class="filter-bar auto-filter-bar" role="group" aria-label="${tr("自动化状态筛选", "Filter automations by status")}">
        ${renderFilterChipsHtml(filter, counts)}
      </div>
      <div class="auto-toolbar-right">
        <input
          type="search"
          id="sch-search-input"
          class="toolbar-search auto-search-input"
          value="${escapeHtml(rawQuery)}"
          placeholder="${tr("搜索名称、步骤、助手或电脑...", "Search name, steps, agents, or devices...")}"
          aria-label="${tr("搜索自动化任务", "Search automations")}"
        />
        ${
          disabledRecoverableCount > 0
            ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-schedules-enable-all">${uiIcon("play", 12)} ${tr("全部恢复", "Resume All")}</button>`
            : ""
        }
        <button type="button" class="btn btn-secondary btn-sm" id="btn-open-edge-modal">${uiIcon("link", 12)} ${tr("接入助手上报", "Connect Check-in")}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-open-hub-modal">${uiIcon("plus", 12)} ${tr("新建自动化", "New Automation")}</button>
      </div>
    </div>

    <div id="schedules-list-region">
      ${renderSchedulesListBody(schedules, devices, agentMap, deviceMap, filter, rawQuery, collapsedSet)}
    </div>
  `;

  const syncListRegion = () => {
    const curState = store.state || s;
    const curSchedules = curState.schedules || [];
    const curAgents = curState.agents || [];
    const curDevices = curState.devices || [];
    const curAgentMap = new Map(curAgents.map((a) => [a.id, a]));
    const curDeviceMap = new Map(curDevices.map((d) => [d.id, d]));
    const curFilter = normalizeScheduleFilter(store.scheduleFilter);
    const curQuery = store.scheduleSearch || "";
    const curCollapsed = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);

    const curSearched = curSchedules.filter((sch) => matchesScheduleSearch(sch, curQuery, curAgentMap, curDeviceMap));
    const nextCounts = computeFilterCounts(curSearched);
    for (const item of getScheduleFilters()) {
      const cntEl = container.querySelector(`[data-sch-filter-count="${item.id}"]`);
      if (cntEl) {
        const cnt = nextCounts[item.id] ?? 0;
        cntEl.textContent = String(cnt);
        cntEl.classList?.toggle?.("seg-err-count", item.id === "attention" && cnt > 0 && curFilter !== "attention");
      }
    }

    const listRegion = container.querySelector("#schedules-list-region");
    if (!listRegion) return;
    listRegion.innerHTML = renderSchedulesListBody(
      curSchedules,
      curDevices,
      curAgentMap,
      curDeviceMap,
      curFilter,
      curQuery,
      curCollapsed
    );
    bindScheduleListEvents(listRegion, curSchedules, container, refreshFn, syncListRegion);
  };

  container.querySelectorAll("[data-sch-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ scheduleFilter: normalizeScheduleFilter(btn.getAttribute("data-sch-filter")) });
    });
  });

  container.querySelector("#sch-search-input")?.addEventListener("input", (e) => {
    store.scheduleSearch = e.target.value;
    syncListRegion();
  });

  container.querySelector("#btn-open-hub-modal")?.addEventListener("click", () => {
    resetScheduleModalState("hub", null);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: null });
  });

  container.querySelector("#btn-open-edge-modal")?.addEventListener("click", () => {
    resetScheduleModalState("edge", null);
    setState({ showScheduleModal: "edge", scheduleModalPrefill: null });
  });

  container.querySelector("#btn-schedules-enable-all")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const curSchedules = store.state?.schedules || schedules;
    const countToResume = curSchedules.filter(
      (sch) => !sch.enabled && !(sch.driver !== "hub" && sch.cadence_configured === false)
    ).length;
    const en = isEn();
    const confirmFn = globalThis.confirm;
    if (typeof confirmFn === "function") {
      const promptMsg = en
        ? `Resume all ${countToResume} paused schedule${countToResume === 1 ? "" : "s"}? This will also re-enable any schedules you paused manually.`
        : `确认恢复全部 ${countToResume} 项已暂停的定时任务吗？这也会恢复你此前主动暂停的任务。`;
      if (!confirmFn(promptMsg)) return;
    }
    btn.disabled = true;
    try {
      const res = await api.enableAllSchedules();
      const enabledCount = Number(res?.enabled_count || 0);
      const skippedCount = Number(res?.skipped_count || 0);
      const warnings = Array.isArray(res?.warnings) ? res.warnings : [];
      let msg = en
        ? `Resumed ${enabledCount} schedule${enabledCount === 1 ? "" : "s"}`
        : `已恢复 ${enabledCount} 项定时任务`;
      if (skippedCount > 0) {
        msg += en ? ` (${skippedCount} skipped)` : `（跳过 ${skippedCount} 项）`;
      }
      if (warnings.length > 0) {
        const preview = warnings.slice(0, 2).map((w) => w.message).join(en ? "; " : "；");
        msg += en
          ? `. Notes: ${preview}${warnings.length > 2 ? ` (+${warnings.length - 2} more)` : ""}`
          : `。注意：${preview}${warnings.length > 2 ? ` 等 ${warnings.length} 项` : ""}`;
      }
      showToast(msg, warnings.length > 0 && enabledCount === 0, warnings.length > 0 ? 6000 : 2600);
      await refreshFn();
    } catch (err) {
      showToast(err.message || tr("批量恢复失败", "Failed to resume schedules"), true);
      btn.disabled = false;
    }
  });

  const initialListRegion = container.querySelector("#schedules-list-region");
  bindScheduleListEvents(
    initialListRegion && typeof initialListRegion.querySelectorAll === "function" ? initialListRegion : container,
    schedules,
    container,
    refreshFn,
    syncListRegion
  );
}
