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
import { agentAvatar, deviceAvatar, deviceStatusOf, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  agentDisplayName,
  escapeHtml,
  formatInterval,
  formatRelativeTime,
  showToast,
  sortDevicesForDisplay,
} from "../utils.js";

export { buildEdgeQuickSnippets, slugifyScheduleId };

const SCHEDULE_FILTERS = [
  { id: "all", label: "全部" },
  { id: "abnormal", label: "异常" },
  { id: "notify_failed", label: "通知未送达" },
  { id: "hub", label: "按时间运行" },
  { id: "event", label: "事件触发" },
  { id: "edge", label: "助手自己管理" },
  { id: "paused", label: "已暂停" },
  { id: "muted", label: "已静音" },
];

export function isSchedulePanelOpen() {
  return Boolean(store.selectedScheduleKey || store.showScheduleModal);
}

function isAbnormal(sch) {
  return sch.health === "missed" || sch.health === "failing" || sch.health === "attention";
}

function formatOverdueText(overdueMs) {
  const overMin = Math.max(1, Math.round((Number(overdueMs) || 0) / 60_000));
  if (overMin < 60) return `${overMin} 分钟`;
  if (overMin < 1440) return `${Math.round((overMin / 60) * 10) / 10} 小时`;
  return `${Math.round((overMin / 1440) * 10) / 10} 天`;
}

function rowStatusInfo(sch) {
  const h = sch.health || "idle";
  const isEdge = sch.driver !== "hub";
  if (!sch.enabled || h === "paused") {
    return { dot: "is-idle", pill: "pill", text: isEdge ? "已关闭逾期提醒" : "已暂停运行" };
  }
  if (h === "running") return { dot: "is-run", pill: "pill pill-primary", text: "执行中" };
  if (h === "attention") return { dot: "is-warn", pill: "pill pill-warning", text: "待你介入" };
  if (h === "missed") return { dot: "is-fail", pill: "pill pill-danger", text: "超时未报" };
  if (h === "failing") return { dot: "is-fail", pill: "pill pill-danger", text: "上次失败" };
  if (isScheduleNotifyDeliveryIssue(sch)) return { dot: "is-warn", pill: "pill pill-warning", text: "已完成，通知未送达" };
  if (h === "healthy") return { dot: "is-ok", pill: "pill pill-success", text: "正常" };
  if (isEventSchedule(sch)) return { dot: "is-idle", pill: "pill", text: "等待触发" };
  return { dot: "is-idle", pill: "pill", text: isEdge ? "待首报" : "待运行" };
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

function matchesScheduleFilter(sch, filter) {
  if (filter === "abnormal") return isAbnormal(sch);
  if (filter === "notify_failed") return isScheduleNotifyDeliveryIssue(sch);
  if (filter === "hub") return sch.driver === "hub" && !isEventSchedule(sch);
  if (filter === "event") return isEventSchedule(sch);
  if (filter === "edge") return sch.driver !== "hub";
  if (filter === "paused") return sch.driver === "hub" && !sch.enabled;
  if (filter === "muted") return sch.driver !== "hub" && !sch.enabled;
  if (filter === "healthy") return sch.health === "healthy" || sch.health === "running";
  return true;
}

function computeFilterCounts(searchedSchedules) {
  const counts = {};
  for (const item of SCHEDULE_FILTERS) {
    counts[item.id] = searchedSchedules.filter((sch) => matchesScheduleFilter(sch, item.id)).length;
  }
  return counts;
}

function renderFilterChipsHtml(activeFilter, counts) {
  return SCHEDULE_FILTERS.map((item) => {
    const cnt = counts[item.id] ?? 0;
    const isErrChip = item.id === "abnormal" && cnt > 0;
    return `
      <button
        type="button"
        class="filter-chip auto-filter-chip ${activeFilter === item.id ? "active" : ""}"
        data-sch-filter="${item.id}"
      >
        ${escapeHtml(item.label)}<span class="auto-filter-count ${isErrChip && activeFilter !== item.id ? "seg-err-count" : ""}" data-sch-filter-count="${item.id}">${cnt}</span>
      </button>
    `;
  }).join("");
}

function renderLastOutcomeText(sch) {
  const isEdge = sch.driver !== "hub";
  const lastRun = sch.last_run;
  const lastAtText = sch.last_tick_at ? formatRelativeTime(sch.last_tick_at) : "";

  if (sch.health === "missed") {
    const reason = lastRun?.error_message
      ? stripMarkdown(lastRun.error_message).slice(0, 80)
      : isEdge
        ? `超过预期时间未收到上报（已逾期 ${formatOverdueText(sch.overdue_ms)}）`
        : `超过预期时间未运行（已逾期 ${formatOverdueText(sch.overdue_ms)}）`;
    return `<span class="auto-fact-err">${escapeHtml(reason)}</span>`;
  }
  if (sch.health === "failing") {
    const reason = lastRun?.error_message
      ? stripMarkdown(lastRun.error_message).slice(0, 100)
      : "未收到明确失败原因";
    return `<span class="auto-fact-err">${escapeHtml(reason)}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (sch.health === "attention") {
    const detail = lastRun?.workflow_status === "waiting_confirm"
      ? "等待确认下一步"
      : lastRun?.state === "auth-required"
        ? "等待你审批"
        : "等待你回复";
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
    return `<span class="auto-fact-warn">已完成，${escapeHtml(badge.label)}${errPart ? ` · ${escapeHtml(errPart)}` : ""}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (sch.health === "running") {
    return `<span>正在执行${lastAtText ? `（开始于 ${escapeHtml(lastAtText)}）` : ""}</span>`;
  }
  if (lastRun?.state === "noop") {
    return `<span class="muted">无新内容（已记录）${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (lastRun?.state === "canceled") {
    const reason = lastRun.error_message ? stripMarkdown(lastRun.error_message).slice(0, 60) : "已取消";
    return `<span class="muted">${escapeHtml(reason)}${lastAtText ? ` · ${escapeHtml(lastAtText)}` : ""}</span>`;
  }
  if (lastRun?.state === "completed" || lastAtText) {
    const sum = sch.summary || (lastRun?.summary ? stripMarkdown(lastRun.summary).slice(0, 72) : "");
    return `<span class="muted">${lastAtText ? `${escapeHtml(lastAtText)}完成` : "已完成"}${sum ? ` · ${escapeHtml(sum)}` : ""}</span>`;
  }
  return `<span class="muted">${isEdge ? "等待首次上报" : "尚未运行"}</span>`;
}

function renderNextScheduleText(sch) {
  const isEdge = sch.driver !== "hub";
  const isEvent = isEventSchedule(sch);
  const pending = Math.max(0, Number(sch.pending_hooks_count || 0));

  if (!sch.enabled) {
    if (isEvent) {
      return `<span class="muted">已暂停接收触发${pending > 0 ? `（暂停前遗留 ${pending} 条待派）` : ""}</span>`;
    }
    if (isEdge) {
      return `<span class="muted">已关闭逾期提醒（任务仍会自己执行，失败仍可能触发通知）</span>`;
    }
    return `<span class="muted">已暂停运行</span>`;
  }

  if (isEvent) {
    return pending > 0
      ? `<span class="sch-pending-badge">排队 ${pending} 条</span>`
      : `<span class="muted">等待触发</span>`;
  }

  if (sch.missed) {
    return `<span class="sch-overdue">${isEdge ? "预期上报已逾期" : "已逾期"} ${escapeHtml(formatOverdueText(sch.overdue_ms))}</span>`;
  }

  const nextMs = Number(sch.next_expected_at || 0);
  if (nextMs > 0) {
    const humanAt = formatNextRunAtText(nextMs, sch.timezone || "Asia/Shanghai");
    if (isEdge) {
      return `<span class="muted">预期上报：${escapeHtml(humanAt || "按周期上报")}</span>`;
    }
    return `<span class="muted">下次运行：${escapeHtml(humanAt || "待排期")}</span>`;
  }

  return `<span class="muted">${isEdge ? "等待首次上报" : "待排期"}</span>`;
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
    return `<span class="muted">未指定执行助手</span>`;
  }
  const names = targets.slice(0, 3).map((id) => agentDisplayName(agentMap.get(id) || { id }, id));
  const suffix = targets.length > 3 ? ` 等 ${targets.length} 位` : "";
  const avatars = targets
    .slice(0, 3)
    .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentDisplayName(agentMap.get(id) || { id }, id) }))
    .join("");
  return `
    <span class="sch-avatar-chain">
      <span class="avatar-stack">${avatars}</span>
      <span class="truncate">${escapeHtml(names.join("、") + suffix)}</span>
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
  const rawPeriodTip = isEvent
    ? `Webhook 事件推送 · ${formatEventTriggerSummary(trig)}`
    : `${sch.cron_expr || formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const humanLabel = formatHumanSchedule(sch);
  const missingTargets = Array.isArray(sch.missing_targets) ? sch.missing_targets : [];
  const nextLabel = isEvent ? "触发状态" : isEdge ? "预计上报" : "下次安排";

  return `
    <div
      class="auto-row ${isAbnormal(sch) ? "is-alert" : notifyIssue ? "is-notify-warn" : ""} ${!sch.enabled ? "is-paused" : ""}"
      data-sch-open="${escapeHtml(key)}"
      data-sch-driver="${escapeHtml(sch.driver || "edge")}"
    >
      <div class="auto-row-main">
        <div class="auto-row-top">
          <span class="status-dot ${st.dot}"></span>
          <button type="button" class="auto-row-title" aria-label="查看自动化详情 ${escapeHtml(sch.name)}">${escapeHtml(sch.name)}</button>
          <span class="${st.pill}">${escapeHtml(st.text)}</span>
          ${
            isEvent
              ? ""
              : `<span class="chip sch-period-chip" title="${escapeHtml(rawPeriodTip)}">${escapeHtml(humanLabel)}</span>`
          }
          ${
            missingTargets.length
              ? `<span class="pill pill-warning" title="以下参与助手已不存在：${escapeHtml(missingTargets.join("、"))}">部分助手已删除</span>`
              : ""
          }
          ${
            sch.has_invalid_model
              ? `<span class="pill pill-danger" title="部分步骤配置的模型不在最新可用目录中，请编辑调整">模型配置失效</span>`
              : ""
          }
          ${
            sch.legacy_top_level_ignored
              ? `<span class="pill pill-danger" title="检测到旧版顶层模型配置，需重新保存后恢复运行">需重新保存</span>`
              : ""
          }
        </div>

        <div class="auto-row-facts">
          <div class="auto-fact-line">
            <span class="auto-fact-label">上次结果</span>
            ${renderLastOutcomeText(sch)}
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
            ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-view-result="${escapeHtml(key)}" data-sch-result-ctx="${escapeHtml(sch.last_run?.context_id || "")}">查看结果</button>`
            : ""
        }
        ${
          sch.health === "failing" || sch.health === "missed"
            ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-ack="${escapeHtml(key)}" data-sch-health="${escapeHtml(sch.health)}">${sch.health === "missed" ? "忽略并顺延" : "忽略异常"}</button>`
            : ""
        }
        <button type="button" class="btn btn-secondary btn-sm" data-sch-edit="${escapeHtml(key)}">编辑</button>
        ${
          canTrigger
            ? `<button type="button" class="btn ${notifyIssue ? "btn-ghost btn-subtle-rerun" : "btn-secondary"} btn-sm" data-sch-run="${escapeHtml(key)}" title="${notifyIssue ? "仅在需要重新执行任务时使用；若只需补看结果请点「查看结果」" : "立即运行一次"}">${uiIcon("play", 11)} 运行</button>`
            : ""
        }
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-sch-toggle-btn="${escapeHtml(key)}"
          data-next-enabled="${sch.enabled ? "0" : "1"}"
          title="${escapeHtml(isEdge ? (sch.enabled ? "仅静默中台的逾期提醒，助手自己的定时任务仍会继续执行；失败仍可能触发通知" : "恢复中台的逾期提醒；助手任务本身一直在执行，失败仍可能触发通知") : (sch.enabled ? "暂停此中台任务的后续运行" : "恢复此中台任务的后续运行"))}"
        >${sch.enabled ? (isEdge ? "关闭异常提醒" : "暂停运行") : (isEdge ? "恢复异常提醒" : "恢复运行")}</button>
      </div>
    </div>
  `;
}

function renderCollapsibleDeviceSection(id, title, deviceObj, items, agentMap, collapsedSet) {
  const isCollapsed = collapsedSet.has(id);
  const abnormalCnt = items.filter(isAbnormal).length;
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
              ${deviceObj?.is_local ? `<span class="pill pill-primary">这台电脑</span>` : ""}
            </div>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-shrink:0">
          ${abnormalCnt ? `<span class="pill pill-danger">${abnormalCnt} 项异常</span>` : ""}
          <span class="muted" style="font-size:12px">${items.length} 项</span>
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

  if (hubItems.length) {
    const hubAbnormal = hubItems.filter(isAbnormal).length;
    const hubNotifyFail = hubItems.filter(isScheduleNotifyDeliveryIssue).length;
    sections.push(`
      <section class="card schedule-group sch-hub-section auto-group-card">
        <header class="schedule-group-head auto-group-head row-between">
          <div class="auto-group-title-wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("clock", 13)}</span>
            <strong style="font-size:14px">按时间运行</strong>
            <span class="muted" style="font-size:12px">由中台到点主动发起</span>
          </div>
          <div class="auto-group-meta">
            ${hubAbnormal ? `<span class="pill pill-danger">${hubAbnormal} 项异常</span>` : ""}
            ${hubNotifyFail ? `<span class="pill pill-warning">${hubNotifyFail} 项通知未送达</span>` : ""}
            <span class="muted" style="font-size:12px">${hubItems.length} 项</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${hubItems.map((sch) => renderScheduleRow(sch, agentMap)).join("")}
        </div>
      </section>
    `);
  }

  if (eventItems.length) {
    const eventAbnormal = eventItems.filter(isAbnormal).length;
    const eventNotifyFail = eventItems.filter(isScheduleNotifyDeliveryIssue).length;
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
            <strong style="font-size:14px">事件触发</strong>
            <span class="muted" style="font-size:12px">收到外部 Webhook 推送后按需发起</span>
          </div>
          <div class="auto-group-meta">
            ${showHeaderPending ? `<span class="sch-pending-badge">排队 ${eventPending} 条</span>` : ""}
            ${eventAbnormal ? `<span class="pill pill-danger">${eventAbnormal} 项异常</span>` : ""}
            ${eventNotifyFail ? `<span class="pill pill-warning">${eventNotifyFail} 项通知未送达</span>` : ""}
            <span class="muted" style="font-size:12px">${eventItems.length} 项</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${eventItems.map((sch) => renderScheduleRow(sch, agentMap)).join("")}
        </div>
      </section>
    `);
  }

  if (edgeItems.length) {
    const edgeAbnormal = edgeItems.filter(isAbnormal).length;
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
      deviceSections.push(renderCollapsibleDeviceSection("edge-cloud", "云端 / 独立助手", null, cloudEdge, agentMap, collapsedSet));
    }

    sections.push(`
      <section class="card schedule-group sch-edge-section auto-group-card">
        <header class="schedule-group-head auto-group-head row-between">
          <div class="auto-group-title-wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("link", 13)}</span>
            <strong style="font-size:14px">助手自己管理</strong>
            <span class="muted" style="font-size:12px">助手按自身定时运行；关闭提醒仅静默逾期提醒，不会停止任务，失败仍可能触发通知</span>
          </div>
          <div class="auto-group-meta">
            ${edgeAbnormal ? `<span class="pill pill-danger">${edgeAbnormal} 项异常</span>` : ""}
            <span class="muted" style="font-size:12px">${edgeItems.length} 项</span>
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
      <div style="font-weight:600;margin-bottom:6px">${schedules.length ? "当前筛选下暂无自动化任务" : "还没有自动化任务"}</div>
      <div style="font-size:12px;margin-bottom:14px">
        ${schedules.length
          ? "可以调整搜索词或切换其他状态筛选查看。"
          : "点击「新建自动化」按时间或事件发起任务。自行定时的助手也可通过「接入助手上报」记录结果并接收异常提醒。"}
      </div>
      ${
        !schedules.length
          ? `<button type="button" class="btn btn-primary btn-sm" id="btn-empty-new-sch">+ 新建自动化</button>`
          : hasActiveConstraint
            ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-sch-clear-filter">清除筛选与搜索</button>`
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
        setState({ activeTab: "threads", selectedThreadId: ctxId, selectedThreadDetail: null });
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
      if (health === "missed" && !confirm(`确认忽略「${target.name}」本次超时告警，并顺延等待下一个周期吗？`)) {
        return;
      }
      try {
        const res = await api.ackSchedule(schId, target.driver === "hub" ? null : agentId);
        showToast(
          res?.skipped_window
            ? `已忽略「${target.name}」本次超时，已顺延至下个周期`
            : `已消除「${target.name}」的异常提示`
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
              ? `「${target.name}」前置检查已去重跳过（无新内容）`
              : `「${target.name}」前置检查未发现新内容，已跳过`
          );
        } else {
          showToast(`已触发「${target.name}」`);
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
            ? (isEdge ? `已恢复「${target.name}」的逾期提醒` : `已恢复「${target.name}」的运行`)
            : (isEdge ? `已关闭「${target.name}」的逾期提醒（助手任务仍会继续执行，失败仍可能触发通知）` : `已暂停「${target.name}」的运行`)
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

  const filter = store.scheduleFilter || "all";
  const rawQuery = store.scheduleSearch || "";
  const collapsedSet = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);
  const searched = schedules.filter((sch) => matchesScheduleSearch(sch, rawQuery, agentMap, deviceMap));
  const counts = computeFilterCounts(searched);

  container.innerHTML = `
    <div class="auto-toolbar">
      <div class="filter-bar auto-filter-bar" role="group" aria-label="自动化状态筛选">
        ${renderFilterChipsHtml(filter, counts)}
      </div>
      <div class="auto-toolbar-right">
        <input
          type="search"
          id="sch-search-input"
          class="toolbar-search auto-search-input"
          value="${escapeHtml(rawQuery)}"
          placeholder="搜索名称、步骤、助手或电脑..."
          aria-label="搜索自动化任务"
        />
        <button type="button" class="btn btn-secondary btn-sm" id="btn-open-edge-modal">${uiIcon("link", 12)} 接入助手上报</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-open-hub-modal">${uiIcon("plus", 12)} 新建自动化</button>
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
    const curFilter = store.scheduleFilter || "all";
    const curQuery = store.scheduleSearch || "";
    const curCollapsed = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);

    const curSearched = curSchedules.filter((sch) => matchesScheduleSearch(sch, curQuery, curAgentMap, curDeviceMap));
    const nextCounts = computeFilterCounts(curSearched);
    for (const item of SCHEDULE_FILTERS) {
      const cntEl = container.querySelector(`[data-sch-filter-count="${item.id}"]`);
      if (cntEl) {
        const cnt = nextCounts[item.id] ?? 0;
        cntEl.textContent = String(cnt);
        cntEl.classList?.toggle?.("seg-err-count", item.id === "abnormal" && cnt > 0 && curFilter !== "abnormal");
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
      setState({ scheduleFilter: btn.getAttribute("data-sch-filter") });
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

  const initialListRegion = container.querySelector("#schedules-list-region");
  bindScheduleListEvents(
    initialListRegion && typeof initialListRegion.querySelectorAll === "function" ? initialListRegion : container,
    schedules,
    container,
    refreshFn,
    syncListRegion
  );
}
