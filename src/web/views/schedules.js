import { api } from "../api.js";
import { buildEdgeQuickSnippets, isEventSchedule, slugifyScheduleId } from "../components/schedule-form.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { formatHumanSchedule } from "../cron-human.js";
import { agentAvatar, deviceAvatar, deviceStatusOf, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  agentDisplayName,
  escapeHtml,
  formatDateTime,
  formatDuration,
  formatInterval,
  formatRelativeTime,
  showToast,
  sortDevicesForDisplay,
  stateLabel,
} from "../utils.js";

export { buildEdgeQuickSnippets, slugifyScheduleId };

const SCHEDULE_FILTERS = [
  { id: "all", label: "全部" },
  { id: "abnormal", label: "异常" },
  { id: "hub", label: "中台编排" },
  { id: "event", label: "事件触发" },
  { id: "edge", label: "外部自管" },
  { id: "paused", label: "已暂停" },
];

export function isSchedulePanelOpen() {
  return Boolean(store.selectedScheduleKey || store.showScheduleModal);
}

function isAbnormal(sch) {
  return sch.health === "missed" || sch.health === "failing" || sch.health === "attention";
}

function scheduleDotClass(sch) {
  const h = sch.health || "idle";
  if (h === "paused") return "is-idle";
  if (h === "running") return "is-run";
  if (h === "attention") return "is-warn";
  if (h === "missed" || h === "failing") return "is-fail";
  if (h === "healthy") return "is-ok";
  return "is-idle";
}

function runBarClass(state) {
  if (state === "completed") return "is-ok";
  if (state === "failed" || state === "rejected" || state === "canceled") return "is-fail";
  if (state === "input-required" || state === "auth-required" || state === "dropped_overlap") return "is-warn";
  if (state === "working" || state === "submitted") return "is-run";
  if (
    state === "noop" ||
    state === "skipped_overlap" ||
    state === "skipped_paused" ||
    state === "debounced_canceled" ||
    state === "deduped"
  ) {
    return "is-noop";
  }
  return "is-empty";
}

function runStateLabel(state) {
  if (state === "noop") return "本次无新事（已打卡）";
  if (state === "skipped_overlap") return "上轮未完跳过";
  if (state === "skipped_paused") return "目标暂停跳过";
  if (state === "debounced_canceled") return "防抖窗口内已取消";
  if (state === "deduped") return "去重跳过";
  if (state === "dropped_overlap") return "重叠等待超时丢弃";
  return stateLabel(state);
}

function renderSparkline(sch) {
  const runs = Array.isArray(sch.recent_runs) ? sch.recent_runs : [];
  const totalSlots = 10;
  const emptyCount = Math.max(0, totalSlots - runs.length);
  const bars = [];
  for (let i = 0; i < emptyCount; i++) {
    bars.push(`<span class="run-bar is-empty" title="暂无记录"></span>`);
  }
  for (const r of runs.slice(-totalSlots)) {
    const cls = runBarClass(r.state);
    const cleanSummary = r.summary ? stripMarkdown(r.summary).slice(0, 60) : "";
    const tip = `${formatDateTime(r.created_at)} · ${runStateLabel(r.state)}${r.duration_ms != null ? ` (${formatDuration(r.duration_ms)})` : ""}${cleanSummary ? ` — ${cleanSummary}` : ""}`;
    if (r.context_id) {
      bars.push(
        `<button type="button" class="run-bar ${cls}" data-jump-thread="${escapeHtml(r.context_id)}" title="${escapeHtml(tip)}"></button>`
      );
    } else {
      bars.push(`<span class="run-bar ${cls}" title="${escapeHtml(tip)}"></span>`);
    }
  }
  return `<div class="run-sparkline" title="最近 ${totalSlots} 次状态（绿=成功 / 红=失败 / 灰矮柱=空转打卡）">${bars.join("")}</div>`;
}

function renderNextWindow(sch) {
  if (!sch.enabled) {
    return `<span class="muted">${sch.driver === "edge" ? "已静默" : "已暂停"}</span>`;
  }
  if (isEventSchedule(sch)) {
    const pending = Math.max(0, Number(sch.pending_hooks_count || 0));
    return pending > 0
      ? `<span class="sch-pending-badge">挂起 ${pending} 条</span>`
      : `<span class="muted">等待事件推送</span>`;
  }
  if (sch.missed) {
    const overMin = Math.max(1, Math.round((sch.overdue_ms || 0) / 60_000));
    return `<span class="sch-overdue">已超时 ${overMin} 分钟</span>`;
  }
  if (sch.next_expected_at) {
    const diffMin = Math.round((Number(sch.next_expected_at) - Date.now()) / 60_000);
    if (diffMin <= 0) return `<span class="muted">即将触发</span>`;
    if (diffMin < 60) return `<span class="muted">${diffMin} 分钟后</span>`;
    if (diffMin < 1440) return `<span class="muted">${Math.round((diffMin / 60) * 10) / 10} 小时后</span>`;
    return `<span class="muted">${Math.round((diffMin / 1440) * 10) / 10} 天后</span>`;
  }
  return `<span class="muted">${sch.driver === "hub" ? "待排期" : "待首报"}</span>`;
}

function renderAvatarChain(sch, agentMap) {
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

  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  const steps = Array.isArray(tpl.steps) ? tpl.steps : [];
  const sumBy = sch.summarize_by || tpl.summarize_by || "";

  if (steps.length > 0) {
    const stepLabels = steps.map((st) => {
      const ids = (Array.isArray(st?.agents) ? st.agents : []).map(String).filter(Boolean);
      if (!ids.length) return "未分配";
      const names = ids.slice(0, 2).map((id) => agentMap.get(id)?.name || id);
      return ids.length > 2 ? `${names.join("+")}等${ids.length}人` : names.join("+");
    });
    if (sumBy) {
      stepLabels.push(`${agentMap.get(sumBy)?.name || sumBy}(收尾)`);
    }

    const stepAvatars = [];
    if (steps.length === 1 && sumBy) {
      const firstIds = (Array.isArray(steps[0]?.agents) ? steps[0].agents : []).map(String).filter(Boolean);
      const sumAg = agentMap.get(sumBy);
      const firstStack = firstIds
        .slice(0, 3)
        .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentMap.get(id)?.name || id }))
        .join("");
      stepAvatars.push(`<span class="avatar-stack">${firstStack}</span><span class="sch-chain-arrow">→</span>${agentAvatar(sumAg || { id: sumBy }, { size: "xs", title: sumAg?.name || sumBy })}`);
    } else {
      const uniqueIds = [
        ...new Set([
          ...steps.flatMap((st) => (Array.isArray(st?.agents) ? st.agents : []).map(String).filter(Boolean)),
          ...(sumBy ? [sumBy] : []),
        ]),
      ];
      const avatarsHtml = uniqueIds
        .slice(0, 4)
        .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentMap.get(id)?.name || id }))
        .join("");
      stepAvatars.push(`<span class="avatar-stack">${avatarsHtml}</span>`);
    }

    const chainText = steps.length > 1
      ? `${steps.length} 步 · ${stepLabels.join(" → ")}`
      : stepLabels.join(" → ");

    return `
      <span class="sch-avatar-chain">
        ${stepAvatars.join("")}
        <span class="truncate">${escapeHtml(chainText)}</span>
      </span>
    `;
  }

  if (sch.driver === "hub" && !Array.isArray(tpl.steps)) {
    const legacyTo = tpl.to ? (Array.isArray(tpl.to) ? tpl.to : [tpl.to]).map(String).filter(Boolean) : [];
    const label = legacyTo.length ? `${legacyTo.map((id) => agentMap.get(id)?.name || id).join("、")}（需重新保存）` : "旧版格式（需重新保存）";
    return `<span class="sch-avatar-chain muted">${escapeHtml(label)}</span>`;
  }

  const targets = Array.isArray(sch.resolved_targets) && sch.resolved_targets.length
    ? sch.resolved_targets
    : (sch.agent_id && sch.agent_id !== "__hub__" ? [sch.agent_id] : []);
  if (!targets.length) {
    return `<span class="sch-avatar-chain muted">未指定执行对象</span>`;
  }
  const avatars = targets
    .slice(0, 4)
    .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentMap.get(id)?.name || id }))
    .join("");
  const names = targets.map((id) => agentMap.get(id)?.name || id).join("、");
  return `
    <span class="sch-avatar-chain">
      <span class="avatar-stack">${avatars}</span>
      <span class="truncate">${escapeHtml(names)}${targets.length > 4 ? ` 等 ${targets.length} 位` : ""}</span>
    </span>
  `;
}

function renderStepChip(sch) {
  if (sch.driver !== "hub") return "";
  const tpl = sch.task_template && typeof sch.task_template === "object" ? sch.task_template : {};
  const notifyBadge = tpl.notify_rule
    ? `<span class="tag-subtle">条件提醒</span>`
    : tpl.notify_mode === "always"
      ? `<span class="tag-subtle">每次提醒</span>`
      : "";
  if (tpl.coordinator?.enabled) {
    return `<span class="chip chip-hub">负责人协作</span>${notifyBadge}`;
  }
  const stepsCount = Number(
    sch.steps_count ?? (Array.isArray(tpl.steps) && tpl.steps.length ? tpl.steps.length : 1)
  );
  const hasSum = Boolean(sch.summarize_by || tpl.summarize_by);
  if (stepsCount > 1 && hasSum) {
    return `<span class="chip chip-hub">${stepsCount} 步 + 收尾</span>${notifyBadge}`;
  }
  if (stepsCount > 1) {
    return `<span class="chip chip-hub">${stepsCount} 步</span>${notifyBadge}`;
  }
  if (hasSum) {
    return `<span class="chip chip-hub">1 步 + 收尾</span>${notifyBadge}`;
  }
  const firstAgents = Array.isArray(tpl.steps?.[0]?.agents)
    ? tpl.steps[0].agents.length
    : (Array.isArray(sch.resolved_targets) ? sch.resolved_targets.length : 0);
  if (firstAgents > 1) return `<span class="chip chip-hub">并行 ×${firstAgents}</span>${notifyBadge}`;
  return notifyBadge;
}

function renderScheduleRow(sch, agentMap, { showDriverTag = false } = {}) {
  const key = `${sch.agent_id}:::${sch.id}`;
  const isEdge = sch.driver !== "hub";
  const isEvent = isEventSchedule(sch);
  const trig = sch.task_template?.trigger || {};
  const canTrigger = !isEdge || Boolean(sch.triggerable);
  const lastRun = sch.last_run;
  const isErr = sch.health === "failing" || sch.health === "missed" || sch.health === "attention";
  const rawPeriodTip = isEvent
    ? `Webhook 事件推送 · 防抖 ${Number(trig.debounce_sec || 0)}s (${trig.debounce_mode === "sliding" ? "滑动" : "固定"}) · 去重 ${Number(trig.dedup_window_sec || 0)}s · 最长等待 ${Number(trig.max_wait_sec || 3600)}s`
    : `${sch.cron_expr || formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const humanLabel = formatHumanSchedule(sch);
  const errSnippet = lastRun?.error_message || (sch.missed ? `已超过预期窗口未收到打卡` : "");
  const normalSummary = sch.summary || stripMarkdown(lastRun?.summary || "");
  const subText = errSnippet || normalSummary;
  const lastAtText = sch.last_tick_at ? formatRelativeTime(sch.last_tick_at) : "尚未运行";
  const missingTargets = Array.isArray(sch.missing_targets) ? sch.missing_targets : [];
  const wfStep = lastRun?.workflow_step;
  const coordRun = lastRun?.source === "coordinator" ? lastRun?.coordinator : null;
  const showStepProgress = Boolean(
    wfStep &&
      wfStep.total > 0 &&
      (sch.health === "running" ||
        sch.health === "attention" ||
        sch.health === "failing" ||
        (lastRun?.workflow_status && lastRun.workflow_status !== "completed") ||
        wfStep.total > 1)
  );
  const stepProgressText = coordRun
    ? `第 ${coordRun.current_round}/${coordRun.max_rounds} 轮 · ${coordRun.total_subtasks} 子任务`
    : showStepProgress
      ? `第 ${Number(wfStep.index) + 1}/${wfStep.total} 步${wfStep.name ? ` · ${wfStep.name}` : ""}`
      : "";

  return `
    <div class="sch-row ${isAbnormal(sch) ? "is-alert" : ""} ${!sch.enabled ? "is-paused" : ""}" data-sch-open="${escapeHtml(key)}" data-sch-driver="${escapeHtml(sch.driver || "edge")}">
      <div class="sch-row-main">
        <div class="sch-row-top">
          <span class="status-dot ${scheduleDotClass(sch)}"></span>
          <strong class="sch-row-title truncate">${escapeHtml(sch.name)}</strong>
          <span class="chip sch-period-chip" title="${escapeHtml(rawPeriodTip)}">${escapeHtml(humanLabel)}</span>
          ${renderStepChip(sch)}
          ${
            stepProgressText
              ? `<span class="chip sch-step-progress ${sch.health === "running" ? "is-run" : sch.health === "attention" ? "is-warn" : sch.health === "failing" ? "is-fail" : ""}">${escapeHtml(stepProgressText)}</span>`
              : ""
          }
          ${
            showDriverTag
              ? `<span class="chip ${isEdge ? "chip-edge" : "chip-hub"}">${isEdge ? "自管打卡" : "中台派发"}</span>`
              : ""
          }
          ${
            missingTargets.length
              ? `<span class="pill pill-warning" title="以下参与对象已不存在：${escapeHtml(missingTargets.join("、"))}">部分对象已删除</span>`
              : ""
          }
          ${
            sch.has_invalid_model
              ? `<span class="pill pill-danger" title="部分步骤配置的模型不在对应 Agent 最新可用目录中，请点开编辑调整">模型配置失效</span>`
              : ""
          }
        </div>
        <div class="sch-row-sub">
          ${renderAvatarChain(sch, agentMap)}
          ${
            subText
              ? `<span class="sch-sub-sep">·</span><span class="truncate ${errSnippet && isErr ? "sch-sub-err" : "muted"}">${escapeHtml(subText)}</span>`
              : ""
          }
        </div>
      </div>

      <div class="sch-row-right">
        <div class="sch-row-timing">
          <span>上次 ${escapeHtml(lastAtText)}</span>
          <span>${isEvent ? "状态" : "下次"} ${renderNextWindow(sch)}</span>
        </div>
        ${renderSparkline(sch)}
        <div class="sch-row-actions">
          ${
            sch.health === "failing" || sch.health === "missed"
              ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-ack="${escapeHtml(key)}" data-sch-health="${escapeHtml(sch.health)}">${sch.health === "missed" ? "忽略并顺延" : "忽略异常"}</button>`
              : ""
          }
          ${
            canTrigger
              ? `<button type="button" class="btn btn-secondary btn-sm" data-sch-run="${escapeHtml(key)}" title="立即运行一次">${uiIcon("play", 11)} 运行</button>`
              : ""
          }
          <label class="sch-switch" title="${sch.enabled ? (isEdge ? "静默告警" : "暂停定时") : (isEdge ? "恢复告警" : "启用定时")}">
            <input type="checkbox" data-sch-toggle="${escapeHtml(key)}" ${sch.enabled ? "checked" : ""} />
            <span class="sch-switch-track"></span>
          </label>
        </div>
      </div>
    </div>
  `;
}

function matchesScheduleFilter(sch, filter, rawQuery, agentMap) {
  if (filter === "abnormal" && !isAbnormal(sch)) return false;
  if (filter === "healthy" && sch.health !== "healthy" && sch.health !== "running") return false;
  if (filter === "hub" && sch.driver !== "hub") return false;
  if (filter === "event" && !isEventSchedule(sch)) return false;
  if (filter === "edge" && sch.driver === "hub") return false;
  if (filter === "paused" && sch.health !== "paused") return false;
  const query = String(rawQuery || "").trim().toLowerCase();
  if (query) {
    const targetNames = (sch.resolved_targets || [])
      .map((id) => `${id} ${agentMap.get(id)?.name || ""}`)
      .join(" ");
    const stepNames = (Array.isArray(sch.task_template?.steps) ? sch.task_template.steps : [])
      .map((st) => st?.name || "")
      .join(" ");
    const hay = `${sch.name} ${sch.id} ${sch.agent_name || ""} ${sch.agent_id} ${targetNames} ${stepNames} ${sch.summary || ""}`.toLowerCase();
    if (!hay.includes(query)) return false;
  }
  return true;
}

function renderCollapsibleDeviceSection(id, title, deviceObj, items, agentMap, collapsedSet, { subtitle = "", showDriverTag = false } = {}) {
  const isCollapsed = collapsedSet.has(id);
  const abnormalCnt = items.filter(isAbnormal).length;
  return `
    <section class="device-node-card sch-device-group" data-sch-device-card="${escapeHtml(id)}">
      <div class="device-node-head">
        <div
          class="device-node-toggle"
          role="button"
          tabindex="0"
          aria-expanded="${isCollapsed ? "false" : "true"}"
          data-toggle-sch-collapse="${escapeHtml(id)}"
        >
          <span class="device-chevron ${isCollapsed ? "" : "is-open"}">${uiIcon("chevron-right", 14)}</span>
          ${deviceObj ? deviceAvatar(deviceObj, { size: "md", status: deviceStatusOf(deviceObj) }) : `<span class="avatar avatar-md avatar-glyph">${uiIcon("sparkles", 15)}</span>`}
          <div style="min-width:0;flex:1">
            <div class="row" style="flex-wrap:wrap;gap:8px">
              <strong style="font-size:14px">${escapeHtml(title)}</strong>
              ${deviceObj?.is_local ? `<span class="pill pill-primary">这台电脑</span>` : ""}
              ${subtitle ? `<span class="muted" style="font-size:12px">${escapeHtml(subtitle)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="row" style="gap:8px">
          ${abnormalCnt ? `<span class="pill pill-danger">${abnormalCnt} 项异常</span>` : `<span class="pill pill-success">正常</span>`}
          <span class="muted" style="font-size:12px">${items.length} 项</span>
        </div>
      </div>
      ${
        isCollapsed
          ? ""
          : `<div class="schedule-group-body">${items.map((sch) => renderScheduleRow(sch, agentMap, { showDriverTag })).join("")}</div>`
      }
    </section>
  `;
}

function renderSchedulesBySource(filtered, agents, devices, agentMap, collapsedSet) {
  const hubItems = filtered.filter((s) => s.driver === "hub" && !isEventSchedule(s));
  const eventItems = filtered.filter((s) => s.driver === "hub" && isEventSchedule(s));
  const edgeItems = filtered.filter((s) => s.driver !== "hub");
  const sections = [];

  if (hubItems.length) {
    const hubAbnormal = hubItems.filter(isAbnormal).length;
    sections.push(`
      <section class="card schedule-group sch-hub-section" style="padding:0;overflow:hidden">
        <header class="schedule-group-head row-between">
          <div class="row" style="gap:8px">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("clock", 13)}</span>
            <strong style="font-size:14px">中台定时编排</strong>
            <span class="muted" style="font-size:12px">由中台到点主动派发（支持 1~6 步协作流、条件提醒与可选收尾汇总）</span>
          </div>
          <div class="row" style="gap:8px">
            ${hubAbnormal ? `<span class="pill pill-danger">${hubAbnormal} 项异常</span>` : `<span class="pill pill-success">正常</span>`}
            <span class="muted" style="font-size:12px">${hubItems.length} 项</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${hubItems.map((sch) => renderScheduleRow(sch, agentMap, { showDriverTag: false })).join("")}
        </div>
      </section>
    `);
  }

  if (eventItems.length) {
    const eventAbnormal = eventItems.filter(isAbnormal).length;
    const eventPending = eventItems.reduce((sum, x) => sum + Math.max(0, Number(x.pending_hooks_count || 0)), 0);
    // 仅在多条事件任务时于头部汇总挂起数，避免单条时与行内徽章重复
    const showHeaderPending = eventItems.length > 1 && eventPending > 0;
    sections.push(`
      <section class="card schedule-group sch-event-section" style="padding:0;overflow:hidden">
        <header class="schedule-group-head sch-event-head row-between">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <span class="avatar avatar-sm avatar-glyph">${uiIcon("zap", 13)}</span>
            <strong style="font-size:13px">事件触发</strong>
            <span class="muted" style="font-size:12px">由外部 Webhook 推送按需触发（防抖 / 去重 / 条件提醒）</span>
          </div>
          <div class="row" style="gap:8px">
            ${showHeaderPending ? `<span class="sch-pending-badge">挂起 ${eventPending} 条</span>` : ""}
            ${eventAbnormal ? `<span class="pill pill-danger">${eventAbnormal} 项异常</span>` : `<span class="pill pill-success">正常</span>`}
            <span class="muted" style="font-size:12px">${eventItems.length} 项</span>
          </div>
        </header>
        <div class="schedule-group-body">
          ${eventItems.map((sch) => renderScheduleRow(sch, agentMap, { showDriverTag: false })).join("")}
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
        deviceSections.push(renderCollapsibleDeviceSection(`edge-dev:${d.id}`, d.name || d.id, d, list, agentMap, collapsedSet, { showDriverTag: false }));
        byDevice.delete(d.id);
      }
    }
    for (const [devId, list] of byDevice.entries()) {
      const dev = deviceMap.get(devId) || { id: devId, name: list[0]?.agent_device_name || devId };
      deviceSections.push(renderCollapsibleDeviceSection(`edge-dev:${devId}`, dev.name || devId, dev, list, agentMap, collapsedSet, { showDriverTag: false }));
    }
    if (cloudEdge.length) {
      deviceSections.push(renderCollapsibleDeviceSection("edge-cloud", "云端 / 独立 Agent 自管打卡", null, cloudEdge, agentMap, collapsedSet, { showDriverTag: false }));
    }

    sections.push(`
      <div class="stack-sm">
        <div class="sch-section-caption">各设备与助手自管定时</div>
        <div class="stack-md">${deviceSections.join("")}</div>
      </div>
    `);
  }

  return `<div class="stack-md">${sections.join("")}</div>`;
}

function renderSchedulesByDevice(filtered, agents, devices, agentMap, collapsedSet) {
  const deviceMap = new Map(devices.map((d) => [d.id, d]));
  const byDevice = new Map();
  const cloudItems = [];
  const crossItems = [];

  for (const sch of filtered) {
    const targets = Array.isArray(sch.resolved_targets) && sch.resolved_targets.length
      ? sch.resolved_targets
      : (sch.agent_id && sch.agent_id !== "__hub__" ? [sch.agent_id] : []);
    const devSet = new Set();
    let hasCloud = false;
    for (const id of targets) {
      const ag = agentMap.get(id);
      const devId = ag?.device_id || (sch.driver !== "hub" ? sch.agent_device_id : null);
      if (devId) devSet.add(devId);
      else hasCloud = true;
    }

    if (devSet.size > 1 || (devSet.size === 1 && hasCloud)) {
      crossItems.push(sch);
    } else if (devSet.size === 1) {
      const [onlyDev] = [...devSet];
      if (!byDevice.has(onlyDev)) byDevice.set(onlyDev, []);
      byDevice.get(onlyDev).push(sch);
    } else {
      cloudItems.push(sch);
    }
  }

  const blocks = [];
  for (const d of sortDevicesForDisplay(devices)) {
    const list = byDevice.get(d.id);
    if (list?.length) {
      blocks.push(renderCollapsibleDeviceSection(`node-dev:${d.id}`, d.name || d.id, d, list, agentMap, collapsedSet, { showDriverTag: true }));
      byDevice.delete(d.id);
    }
  }
  for (const [devId, list] of byDevice.entries()) {
    const dev = deviceMap.get(devId) || { id: devId, name: devId };
    blocks.push(renderCollapsibleDeviceSection(`node-dev:${devId}`, dev.name || devId, dev, list, agentMap, collapsedSet, { showDriverTag: true }));
  }
  if (cloudItems.length) {
    blocks.push(renderCollapsibleDeviceSection("node-cloud", "云端 / 独立 Agent", null, cloudItems, agentMap, collapsedSet, { showDriverTag: true }));
  }
  if (crossItems.length) {
    blocks.push(renderCollapsibleDeviceSection("node-cross", "跨设备联合编排", null, crossItems, agentMap, collapsedSet, { subtitle: "涉及多台电脑或云端与本机协同", showDriverTag: true }));
  }

  return `<div class="stack-md">${blocks.join("")}</div>`;
}

function renderSchedulesListBody(schedules, agents, devices, agentMap, filter, rawQuery, groupMode, collapsedSet) {
  const filtered = schedules.filter((sch) => matchesScheduleFilter(sch, filter, rawQuery, agentMap));
  if (!filtered.length) {
    return `<div class="empty-box">
      <div style="font-weight:600;margin-bottom:6px">${schedules.length ? "当前筛选下暂无定时任务" : "还没有定时任务"}</div>
      <div style="font-size:12px;margin-bottom:14px">
        点击右上角「+ 新建定时任务」按天/周/月编排分步协作定时；自带定时的 Bot 也可通过「接入外部打卡」顺手汇报状态。
      </div>
      ${!schedules.length ? `<button type="button" class="btn btn-primary btn-sm" id="btn-empty-new-sch">+ 新建定时任务</button>` : ""}
    </div>`;
  }

  if (groupMode === "device") {
    return renderSchedulesByDevice(filtered, agents, devices, agentMap, collapsedSet);
  }
  return renderSchedulesBySource(filtered, agents, devices, agentMap, collapsedSet);
}

function bindScheduleListEvents(listRoot, schedules, container, refreshFn, syncListRegion) {
  if (!listRoot || typeof listRoot.querySelectorAll !== "function") return;

  listRoot.querySelector("#btn-empty-new-sch")?.addEventListener("click", () => {
    resetScheduleModalState("hub", null);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: null });
  });

  listRoot.querySelectorAll("[data-toggle-sch-collapse]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-toggle-sch-collapse");
      const cur = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);
      if (cur.has(id)) cur.delete(id);
      else cur.add(id);
      store.collapsedScheduleDeviceIds = [...cur];
      syncListRegion();
    });
  });

  listRoot.querySelectorAll("[data-sch-open]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target?.closest?.("button, a, input, label.sch-switch")) return;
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

  listRoot.querySelectorAll("[data-jump-thread]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setState({ activeTab: "threads", selectedThreadId: btn.getAttribute("data-jump-thread"), selectedThreadDetail: null });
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

  listRoot.querySelectorAll("[data-sch-toggle]").forEach((chk) => {
    chk.addEventListener("change", async (e) => {
      e.stopPropagation();
      const key = chk.getAttribute("data-sch-toggle");
      const [agentId, schId] = key.split(":::");
      const nextEnabled = Boolean(chk.checked);
      const curSchedules = store.state?.schedules || schedules;
      const target = curSchedules.find((x) => x.agent_id === agentId && x.id === schId);
      if (!target) return;
      const isEdge = target.driver !== "hub";
      try {
        await api.upsertSchedule(schId, { enabled: nextEnabled }, isEdge ? agentId : null);
        showToast(nextEnabled ? (isEdge ? "已恢复告警" : "已启用") : (isEdge ? "已静默告警" : "已暂停"));
        await refreshFn();
      } catch (err) {
        chk.checked = !nextEnabled;
        showToast(err.message, true);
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

  const totalCount = schedules.length;
  const hubCount = schedules.filter((x) => x.driver === "hub").length;
  const edgeCount = totalCount - hubCount;
  const healthyCount = schedules.filter((x) => x.health === "healthy" || x.health === "running").length;
  const abnormalCount = schedules.filter((x) => isAbnormal(x)).length;
  const pausedCount = schedules.filter((x) => x.health === "paused").length;

  const filter = store.scheduleFilter || "all";
  const groupMode = store.scheduleGroupMode || "source";
  const collapsedSet = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);

  container.innerHTML = `
    <section class="kpi-strip">
      <div class="kpi-cell ${filter === "all" ? "is-selected" : ""}" data-sch-kpi="all">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("clock", 13)} 全部定时</span>
          <span class="status-dot ${totalCount ? "is-ok" : "is-idle"}"></span>
        </div>
        <div class="kpi-num">${totalCount} <span class="kpi-num-unit">项</span></div>
        <div class="kpi-meta">${hubCount} 中台编排 · ${edgeCount} 外部自管</div>
      </div>

      <div class="kpi-cell ${filter === "healthy" ? "is-selected" : ""}" data-sch-kpi="healthy">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("check", 13)} 运行正常</span>
          <span class="status-dot ${healthyCount ? "is-ok" : "is-idle"}"></span>
        </div>
        <div class="kpi-num">${healthyCount}</div>
        <div class="kpi-meta">含执行中任务</div>
      </div>

      <div class="kpi-cell ${filter === "abnormal" ? "is-selected" : ""}" data-sch-kpi="abnormal">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("alert", 13)} 需关注异常</span>
          <span class="status-dot ${abnormalCount ? "is-fail" : "is-ok"}"></span>
        </div>
        <div class="kpi-num ${abnormalCount ? "is-alert" : ""}">${abnormalCount}</div>
        <div class="kpi-meta">${abnormalCount ? "点击筛选异常项" : "当前一切顺畅"}</div>
      </div>

      <div class="kpi-cell ${filter === "paused" ? "is-selected" : ""}" data-sch-kpi="paused">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("pause", 13)} 已暂停 / 静默</span>
          <span class="status-dot is-idle"></span>
        </div>
        <div class="kpi-num">${pausedCount}</div>
        <div class="kpi-meta">点击查看已暂停项</div>
      </div>
    </section>

    <div class="section-header" style="margin-top:0;gap:10px;flex-wrap:wrap">
      <div class="row" style="gap:10px;flex-wrap:wrap">
        <div class="filter-bar">
          ${SCHEDULE_FILTERS.map(
            (item) => `
            <button type="button" class="filter-chip ${filter === item.id ? "active" : ""}" data-sch-filter="${item.id}">
              ${item.label}${item.id === "abnormal" && abnormalCount ? ` <span class="seg-err-count">${abnormalCount}</span>` : ""}
            </button>
          `
          ).join("")}
        </div>
        <div class="seg-control" title="分组视角">
          <button type="button" class="seg-btn ${groupMode === "source" ? "active" : ""}" data-sch-group="source">按触发源</button>
          <button type="button" class="seg-btn ${groupMode === "device" ? "active" : ""}" data-sch-group="device">按设备与节点</button>
        </div>
      </div>
      <div class="row" style="flex-wrap:wrap;gap:8px">
        <input type="search" id="sch-search-input" class="toolbar-search" value="${escapeHtml(store.scheduleSearch || "")}" placeholder="搜索定时、步骤或 Agent..." style="width:200px" />
        <button type="button" class="btn btn-secondary btn-sm" id="btn-open-edge-modal">${uiIcon("link", 12)} 接入外部打卡</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-open-hub-modal">${uiIcon("plus", 12)} 新建定时任务</button>
      </div>
    </div>

    <div id="schedules-list-region">
      ${renderSchedulesListBody(schedules, agents, devices, agentMap, filter, store.scheduleSearch || "", groupMode, collapsedSet)}
    </div>
  `;

  const syncListRegion = () => {
    const listRegion = container.querySelector("#schedules-list-region");
    if (!listRegion) return;
    const curState = store.state || s;
    const curSchedules = curState.schedules || [];
    const curAgents = curState.agents || [];
    const curDevices = curState.devices || [];
    const curAgentMap = new Map(curAgents.map((a) => [a.id, a]));
    const curCollapsed = new Set(Array.isArray(store.collapsedScheduleDeviceIds) ? store.collapsedScheduleDeviceIds : []);
    listRegion.innerHTML = renderSchedulesListBody(
      curSchedules,
      curAgents,
      curDevices,
      curAgentMap,
      store.scheduleFilter || "all",
      store.scheduleSearch || "",
      store.scheduleGroupMode || "source",
      curCollapsed
    );
    bindScheduleListEvents(listRegion, curSchedules, container, refreshFn, syncListRegion);
  };

  container.querySelectorAll("[data-sch-kpi]").forEach((cell) => {
    cell.addEventListener("click", () => {
      setState({ scheduleFilter: cell.getAttribute("data-sch-kpi") });
    });
  });

  container.querySelectorAll("[data-sch-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ scheduleFilter: btn.getAttribute("data-sch-filter") });
    });
  });

  container.querySelectorAll("[data-sch-group]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ scheduleGroupMode: btn.getAttribute("data-sch-group") });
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
