import { api } from "../api.js";
import { resetAddModalState } from "../components/add-modal.js";
import { resetDispatchModalState } from "../components/dispatch-modal.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "../components/workflow-actions.js";
import { agentAvatar, agentStatusOf, deviceAvatar, deviceStatusOf, uiIcon } from "../icons.js";
import { renderMarkdown, stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  actorDisplayName,
  agentDisplayName,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  escapeHtml,
  formatRelativeTime,
  renderAttachmentsBar,
  showToast,
  agentsInOnlineCount,
  onlineFractionLabel,
  sortAgentsForDisplay,
  sortDevicesForDisplay,
  stateLabel,
  stateTone,
  workflowStatusLabel,
  workflowStatusTone,
} from "../utils.js";

function renderFirstReceiptGuide({ hasConnectedPeer }) {
  const step1Class = hasConnectedPeer ? "is-done" : "is-current";
  const step2Class = hasConnectedPeer ? "is-current" : "is-pending";
  return `
    <section class="home-onboarding" id="home-onboarding" data-onboarding="${hasConnectedPeer ? "ready" : "fresh"}">
      <div class="home-onboarding-head">
        <h2 class="home-onboarding-title">${uiIcon("sparkles", 16)} 5 分钟看到第一条回执</h2>
        <p class="home-onboarding-lead">先接上一个总管或电脑，再用一句话派任务。回执、追问和一键审批都会出现在这个首页。</p>
      </div>
      <ol class="home-onboarding-steps">
        <li class="home-onboarding-step ${step1Class}">
          <button type="button" class="home-onboarding-action" id="home-onboarding-add" data-onboarding-step="1">
            <span class="home-onboarding-index">${hasConnectedPeer ? "✓" : "1"}</span>
            <span class="home-onboarding-copy">
              <strong>接入第一个总管或电脑</strong>
              <span>打开接入向导，按推荐方式连上 Muse、Claude Code 或一台执行电脑。</span>
            </span>
          </button>
        </li>
        <li class="home-onboarding-step ${step2Class}">
          <button type="button" class="home-onboarding-action" id="home-onboarding-dispatch" data-onboarding-step="2">
            <span class="home-onboarding-index">2</span>
            <span class="home-onboarding-copy">
              <strong>用自然语言发起第一条任务</strong>
              <span>${hasConnectedPeer ? "现在就可以说一句要做的事，中台会帮你派给合适的助手。" : "接上之后，这里会亮起来，用一句话派出第一条任务。"}</span>
            </span>
          </button>
        </li>
        <li class="home-onboarding-step is-pending">
          <div class="home-onboarding-action is-static" data-onboarding-step="3">
            <span class="home-onboarding-index">3</span>
            <span class="home-onboarding-copy">
              <strong>在这里看回执、追问或一键审批</strong>
              <span>任务开始后，进度、回复和需要你拍板的事项都会回到这个看板。</span>
            </span>
          </div>
        </li>
      </ol>
    </section>
  `;
}

function isActiveTaskState(state) {
  return state === "working" || state === "submitted" || state === "input-required" || state === "auth-required";
}

function isFailedTaskState(state) {
  return state === "failed" || state === "rejected";
}

function isUnresolvedFailedTask(t) {
  return Boolean(t && isFailedTaskState(t.state) && !t.resolved_at);
}

function isAbnormalSchedule(sch) {
  return sch.health === "missed" || sch.health === "failing" || sch.health === "attention";
}

function taskStatusDotClass(state) {
  if (state === "completed") return "is-ok";
  if (state === "failed" || state === "rejected") return "is-fail";
  if (state === "working" || state === "submitted") return "is-run";
  if (state === "input-required" || state === "auth-required") return "is-warn";
  return "is-idle";
}

function scheduleStatusDotClass(sch) {
  const h = sch.health || "idle";
  if (h === "missed" || h === "failing") return "is-fail";
  if (h === "attention") return "is-warn";
  if (h === "running") return "is-run";
  if (h === "healthy") return "is-ok";
  return "is-idle";
}

function renderConfirmCard(run, agentMap, controllerMap = null) {
  const isErr = run.status === "paused_error";
  const stepIdx = Number(run.current_step_index ?? 0);
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const step = steps[stepIdx] || {};
  const stepState = run.step_states?.[stepIdx] || {};
  const stepTasks = Array.isArray(run.step_tasks) ? run.step_tasks : [];

  const previewParts = [];
  const allAtts = [];
  for (const stTask of stepTasks) {
    const label = actorDisplayName(stTask.to_agent_id, agentMap, controllerMap);
    if (stTask.state === "completed") {
      const txt = stTask.receipt?.text || stTask.receipt?.summary || "";
      if (txt) previewParts.push(stepTasks.length > 1 ? `**${label}**：\n${txt}` : txt);
    } else if (stTask.error_message) {
      previewParts.push(`**${label}** 出错：${stTask.error_message}`);
    }
    for (const att of stTask.receipt?.attachments || stTask.attachments || []) {
      allAtts.push(att);
    }
  }
  const bodyText = previewParts.join("\n\n") || run.error_message || stepState.summary || `第 ${stepIdx + 1} 步已完成`;
  const bodyHtml = renderMarkdown(bodyText.slice(0, 2400)) || escapeHtml(bodyText);

  return `
    <div class="action-card ${isErr ? "is-auth" : ""}">
      <div class="action-card-head">
        <span class="avatar avatar-lg avatar-glyph">${uiIcon(isErr ? "shield" : "sparkles", 18)}</span>
        <div class="action-card-title">
          <div class="row" style="gap:8px;min-width:0;flex-wrap:wrap">
            <span class="pill ${workflowStatusTone(run.status)}">${workflowStatusLabel(run.status)}</span>
            <strong class="truncate">${escapeHtml(run.title || run.playbook_name || "多步协作")}</strong>
          </div>
          <div class="muted truncate action-card-sub">
            第 ${stepIdx + 1}/${steps.length} 步「${escapeHtml(step.name || stepState.name || "")}」${isErr ? "执行受阻" : "已完成，等你确认"} · ${formatRelativeTime(run.updated_at)}
          </div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-view-thread="${escapeHtml(run.context_id)}">查看详情 ${uiIcon("arrow-right", 12)}</button>
      </div>

      <div class="action-prompt md-content">${bodyHtml}</div>
      ${renderAttachmentsBar(allAtts)}
      ${renderWorkflowActionControls(run, { prefix: "wf" })}
    </div>
  `;
}

function renderActionCard(task, agentMap) {
  const isAuth = task.state === "auth-required";
  const ag = agentMap.get(task.to_agent_id);
  const agentLabel = ag ? agentDisplayName(ag, task.to_agent_id) : task.to_agent_id;
  const msgs = task.messages || [];
  const lastMsg = [...msgs].reverse().find((m) => m.kind === (isAuth ? "auth_request" : "question"));
  const promptText = lastMsg?.body || task.title;
  const promptHtml = renderMarkdown(promptText) || escapeHtml(promptText);

  return `
    <div class="action-card ${isAuth ? "is-auth" : ""}">
      <div class="action-card-head">
        ${agentAvatar(ag || { id: task.to_agent_id }, { size: "lg", status: ag ? agentStatusOf(ag) : "" })}
        <div class="action-card-title">
          <div class="row" style="gap:8px;min-width:0">
            <span class="pill ${stateTone(task.state)}">${stateLabel(task.state)}</span>
            <strong class="truncate">${escapeHtml(task.title)}</strong>
          </div>
          <div class="muted truncate action-card-sub">交给 ${escapeHtml(agentLabel)} · ${formatRelativeTime(task.updated_at)}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-view-thread="${escapeHtml(task.context_id)}">查看详情 ${uiIcon("arrow-right", 12)}</button>
      </div>
      <div class="action-prompt md-content">${promptHtml}</div>
      ${renderAttachmentsBar(task.attachments || [])}
      ${
        isAuth
          ? `<div class="stack-sm">
              <div class="action-reply-row">
                <input type="text" placeholder="可选备注说明..." data-auth-note="${escapeHtml(task.id)}" />
                <button type="button" class="btn btn-sm btn-danger" data-decide-deny="${escapeHtml(task.id)}">${uiIcon("x", 12)} 拒绝</button>
                <button type="button" class="btn btn-sm btn-primary" data-decide-approve="${escapeHtml(task.id)}" title="将使用你的专属密钥签名确认放行">${uiIcon("shield", 12)} 批准执行</button>
              </div>
              <div class="muted" style="font-size:11px">安全提示：点击「批准执行」会使用你的专属密钥签名确认，仅你本人可操作。</div>
            </div>`
          : `<form class="action-reply-row" data-reply-form="${escapeHtml(task.id)}">
              <input type="text" name="reply" placeholder="输入补充说明并恢复执行..." required />
              <button type="button" class="btn btn-sm btn-danger" data-cancel-task="${escapeHtml(task.id)}">${uiIcon("x", 12)} 取消</button>
              <button type="submit" class="btn btn-sm btn-primary">${uiIcon("send", 12)} 发送回复</button>
            </form>`
      }
    </div>
  `;
}

function shortDuration(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return min % 60 ? `${hr}h ${min % 60}m` : `${hr}h`;
}

function taskRunMs(t) {
  const start = Number(t.claimed_at || t.created_at || 0);
  const end = Number(t.completed_at || t.updated_at || 0);
  return start && end >= start ? end - start : null;
}

function taskTimeCell(t, now) {
  if (t.state === "working") return { text: `已运行 ${shortDuration(now - Number(t.claimed_at || t.created_at))}`, title: "开始执行至今" };
  if (t.state === "submitted") return { text: `排队 ${shortDuration(now - Number(t.created_at))}`, title: "进入队列至今" };
  if (t.state === "completed") {
    const ms = taskRunMs(t);
    return { text: ms === null ? formatRelativeTime(t.updated_at) : `耗时 ${shortDuration(ms)}`, title: `完成于 ${formatRelativeTime(t.completed_at || t.updated_at)}` };
  }
  return { text: formatRelativeTime(t.updated_at), title: formatRelativeTime(t.updated_at) };
}

function renderTaskFeed(tasks, agentMap, emptyText, controllerMap = null) {
  if (!tasks.length) {
    return `<div class="panel-empty board-empty">${uiIcon("check", 16)}<span>${escapeHtml(emptyText)}</span></div>`;
  }
  const now = Date.now();
  return `
    <div class="task-feed">
      ${tasks
        .map((t) => {
          const ag = agentMap.get(t.to_agent_id);
          const agentLabel = ag ? agentDisplayName(ag, t.to_agent_id) : t.to_agent_id;
          const isErr = Boolean(t.error_message) || isFailedTaskState(t.state);
          const excerpt = t.error_message ? String(t.error_message).replace(/\s+/g, " ").trim() : stripMarkdown(t.receipt?.summary || "");
          const canCancel = t.state === "working" || t.state === "submitted";
          const canHandleFail = isUnresolvedFailedTask(t);
          const fromSuffix = t.from_node && t.from_node !== "owner" ? ` ← ${actorDisplayName(t.from_node, agentMap, controllerMap)}` : "";
          const attCount = Number.isFinite(Number(t.attachment_count))
            ? Number(t.attachment_count)
            : (t.attachments?.length || 0) + (t.receipt?.attachments?.length || 0);
          const time = taskTimeCell(t, now);

          return `
            <div class="task-feed-row ${isFailedTaskState(t.state) ? "is-err" : ""}" data-view-thread="${escapeHtml(t.context_id)}">
              ${agentAvatar(ag || { id: t.to_agent_id }, { size: "md" })}
              <div class="task-feed-body">
                <div class="task-feed-title">
                  <strong class="truncate">${escapeHtml(t.title)}</strong>
                  ${attCount ? `<span class="attachment-tag" title="含 ${attCount} 个附件">📎 ${attCount}</span>` : ""}
                </div>
                <div class="task-feed-sub">
                  <span class="task-feed-target">${escapeHtml(agentLabel)}${escapeHtml(fromSuffix)}</span>
                  ${excerpt ? `<span class="task-excerpt ${isErr ? "is-err" : ""}">${escapeHtml(excerpt)}</span>` : ""}
                </div>
              </div>
              <span class="task-state is-${taskStatusDotClass(t.state).slice(3)}"><span class="status-dot ${taskStatusDotClass(t.state)}"></span>${escapeHtml(stateLabel(t.state))}</span>
              <span class="task-time" title="${escapeHtml(time.title)}">${escapeHtml(time.text)}</span>
              <span class="task-action">${
                canCancel
                  ? `<button type="button" class="btn btn-ghost btn-sm btn-icon" data-cancel-task="${escapeHtml(t.id)}" title="取消任务" aria-label="取消任务">${uiIcon("x", 13)}</button>`
                  : canHandleFail
                    ? `<button type="button" class="btn btn-ghost btn-sm btn-icon" data-retry-task="${escapeHtml(t.id)}" title="重新执行" aria-label="重新执行">${uiIcon("retry", 13)}</button><button type="button" class="btn btn-ghost btn-sm btn-icon" data-resolve-task="${escapeHtml(t.id)}" title="标为已知晓（忽略异常）" aria-label="标为已知晓">${uiIcon("check", 13)}</button>`
                    : ""
              }</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderPresenceLoad(onlineCount, activeCount) {
  if (!activeCount) return "";
  return `<span class="mono">${onlineCount}/${activeCount}</span>
    <span class="muted" style="font-size:11px">在线</span>`;
}

function renderNodeCapacityPanel(devices, allAgents) {
  const agents = sortAgentsForDisplay(allAgents);
  const cloudAgents = agents.filter((a) => a.kind !== "device-worker");
  const cloudActive = agentsInOnlineCount(cloudAgents);
  const cloudOnline = cloudActive.filter((a) => a.online).length;
  const sortedDevices = sortDevicesForDisplay(devices);

  return `
    <section class="panel">
      <div class="panel-head">
        <h3 class="panel-title">${uiIcon("cpu", 14)} 电脑与 Agent 状态</h3>
        <button type="button" class="btn btn-ghost btn-sm" id="home-goto-agents">管理全部 →</button>
      </div>
      ${
        !sortedDevices.length && !cloudAgents.length
          ? `<div class="panel-empty">暂未接入电脑或 Agent，可点击右上角「+ 接入 Agent / 电脑」。</div>`
          : `<div>
              ${sortedDevices
                .map((d) => {
                  const devWorkers = agents.filter((a) => a.kind === "device-worker" && a.device_id === d.id);
                  const devActive = agentsInOnlineCount(devWorkers, { deviceEnabled: d.enabled !== false });
                  const devOnline = devActive.filter((a) => a.online).length;
                  const devPaused = onlineFractionLabel(devWorkers, { deviceEnabled: d.enabled !== false }) === "已暂停";
                  const devSub = [
                    devActive.length ? `${devActive.length} 个` : devPaused ? "已暂停" : "",
                    formatRelativeTime(d.last_seen_at),
                  ].filter(Boolean).join(" · ");
                  return `
                    <div class="host-row" data-focus-device="${escapeHtml(d.id)}">
                      ${deviceAvatar(d, { size: "lg", status: deviceStatusOf(d) })}
                      <div class="host-main">
                        <div class="row" style="min-width:0;gap:6px">
                          <strong class="truncate host-name">${escapeHtml(d.name || d.id)}</strong>
                          ${d.is_local ? `<span class="tag-subtle">本机</span>` : ""}
                        </div>
                        <div class="host-sub">
                          <span class="host-workers">${devActive
                            .slice(0, 5)
                            .map((w) => agentAvatar(w, { size: "xs", title: w.name }))
                            .join("")}</span>
                          <span>${devSub}</span>
                        </div>
                      </div>
                      <div class="host-load">
                        ${renderPresenceLoad(devOnline, devActive.length)}
                      </div>
                    </div>
                  `;
                })
                .join("")}
              ${
                cloudAgents.length
                  ? `<div class="host-row" id="home-goto-cloud">
                      <span class="avatar avatar-lg avatar-glyph">${uiIcon("sparkles", 18)}</span>
                      <div class="host-main">
                        <strong class="truncate host-name">云端 / 独立 Agent</strong>
                        <div class="host-sub">
                          <span class="host-workers">${cloudActive
                            .slice(0, 5)
                            .map((a) => agentAvatar(a, { size: "xs", title: a.name }))
                            .join("")}</span>
                          <span>${cloudActive.length ? `${cloudActive.length} 个` : "已暂停"}</span>
                        </div>
                      </div>
                      <div class="host-load">
                        ${renderPresenceLoad(cloudOnline, cloudActive.length)}
                      </div>
                    </div>`
                  : ""
              }
            </div>`
      }
    </section>
  `;
}

function renderScheduleSummaryPanel(schedules, agentMap) {
  const priority = (s) => (isAbnormalSchedule(s) ? 0 : s.health === "running" ? 1 : 2);
  const topSchedules = [...schedules]
    .sort((a, b) => {
      const pDiff = priority(a) - priority(b);
      if (pDiff !== 0) return pDiff;
      return Number(b.last_tick_at || b.last_run_at || 0) - Number(a.last_tick_at || a.last_run_at || 0);
    })
    .slice(0, 4);

  return `
    <section class="panel">
      <div class="panel-head">
        <h3 class="panel-title">${uiIcon("clock", 14)} 定时任务</h3>
        <button type="button" class="btn btn-ghost btn-sm" id="home-goto-schedules">查看全部 →</button>
      </div>
      ${
        topSchedules.length
          ? `<div>
              ${topSchedules
                .map((sch) => {
                  const targetIds = Array.isArray(sch.resolved_targets) && sch.resolved_targets.length
                    ? sch.resolved_targets
                    : (sch.agent_id && sch.agent_id !== "__hub__" ? [sch.agent_id] : []);
                  const primaryAg = targetIds.length ? agentMap.get(targetIds[0]) : null;
                  const targetLabel = targetIds.length
                    ? targetIds.map((id) => agentMap.get(id)?.name || id).join("、")
                    : (sch.agent_name && sch.agent_name !== "__hub__" ? sch.agent_name : "中台定时编排");
                  const avatarHtml = primaryAg || targetIds[0]
                    ? agentAvatar(primaryAg || { id: targetIds[0] }, { size: "lg" })
                    : `<span class="avatar avatar-lg avatar-glyph">${uiIcon("clock", 18)}</span>`;
                  const jumpCtx = sch.driver === "hub" ? sch.last_context_id : sch.last_run?.context_id;
                  const targetAttr = jumpCtx
                    ? `data-view-thread="${escapeHtml(jumpCtx)}"`
                    : `data-goto-schedules="1"`;
                  const lastAt = sch.last_tick_at || sch.last_run_at;
                  const timeText = lastAt ? formatRelativeTime(lastAt) : (sch.driver === "hub" ? "待触发" : "待首报");
                  return `
                    <div class="schedule-mini-row" ${targetAttr}>
                      ${avatarHtml}
                      <div class="host-main">
                        <div class="truncate host-name">${escapeHtml(sch.name)}</div>
                        <div class="host-sub truncate">${escapeHtml(targetLabel)}</div>
                      </div>
                      <div class="host-load">
                        <span class="status-dot ${scheduleStatusDotClass(sch)}"></span>
                        <span class="muted" style="font-size:11px">${escapeHtml(timeText)}</span>
                      </div>
                    </div>
                  `;
                })
                .join("")}
            </div>`
          : `<div class="panel-empty">暂无已设置的定时任务</div>`
      }
    </section>
  `;
}

export function renderHomeView(container, refreshFn) {
  const s = store.state;
  if (!s) return;

  const agents = s.agents || [];
  const devices = s.devices || [];
  const tasks = s.tasks || [];
  const actions = s.pending_actions || [];
  const confirms = s.pending_confirms || [];
  const playbooks = s.playbooks || [];
  const schedules = s.schedules || [];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);

  const cutoff24h = Date.now() - 86_400_000;
  const totalPending = actions.length + confirms.length;
  const authCount = actions.filter((t) => t.state === "auth-required").length;
  const inputCount = actions.length - authCount;
  const activeTasks = tasks.filter((t) => isActiveTaskState(t.state));
  const failedTasks = tasks.filter(isUnresolvedFailedTask);

  const done24h = tasks.filter((t) => t.state === "completed" && Number(t.updated_at || t.created_at || 0) >= cutoff24h).length;
  const fail24h = failedTasks.filter((t) => Number(t.updated_at || t.created_at || 0) >= cutoff24h).length;

  const pausedDeviceIds = new Set(devices.filter((d) => d.enabled === false).map((d) => d.id));
  const countableDevices = devices.filter((d) => d.enabled !== false);
  const onlineDevices = countableDevices.filter((d) => d.online).length;
  const offlineEnabledDevices = countableDevices.filter((d) => !d.online);
  const countableAgents = agentsInOnlineCount(agents, { pausedDeviceIds });
  const onlineAgents = countableAgents.filter((a) => a.online).length;
  const deviceKpi =
    devices.length > 0 && countableDevices.length === 0
      ? "已暂停"
      : `${onlineDevices}/${countableDevices.length} <span class="kpi-num-unit">台电脑在线</span>`;
  const agentKpi = agents.length > 0 && countableAgents.length === 0 ? "已暂停" : `${onlineAgents}/${countableAgents.length}`;
  const activeSlots = devices.reduce((sum, d) => sum + Number(d.active_count || 0), 0);
  const totalSlots = devices.filter((d) => d.enabled !== false).reduce((sum, d) => sum + Number(d.max_concurrent || 0), 0);

  const abnormalSchedules = schedules.filter(isAbnormalSchedule);
  const abnormalCount = abnormalSchedules.length;
  const runningSchCount = schedules.filter((sch) => sch.health === "running").length;
  const pausedSchCount = schedules.filter((sch) => sch.health === "paused").length;
  const idleSchCount = schedules.filter((sch) => sch.health === "idle").length;
  const scheduleQuietNotes = [
    runningSchCount ? `${runningSchCount} 运行中` : "",
    pausedSchCount ? `${pausedSchCount} 已暂停` : "",
    idleSchCount ? `${idleSchCount} 待运行` : "",
  ].filter(Boolean);
  const scheduleKpiNum = abnormalCount
    ? `${abnormalCount} <span class="kpi-num-unit">异常</span>`
    : `${schedules.length} <span class="kpi-num-unit">项</span>`;
  const scheduleKpiMeta = !schedules.length
    ? "暂未设置"
    : abnormalCount
      ? `共 ${schedules.length} 项`
      : scheduleQuietNotes.length
        ? scheduleQuietNotes.join(" · ")
        : "全部正常";

  const runningTasks = tasks.filter((t) => t.state === "working" || t.state === "submitted");
  const recentFailed = failedTasks.filter((t) => Number(t.updated_at || 0) >= cutoff24h);
  const recentDone = tasks
    .filter((t) => t.state === "completed" && Number(t.completed_at || t.updated_at || 0) >= cutoff24h)
    .sort((a, b) => Number(b.completed_at || b.updated_at) - Number(a.completed_at || a.updated_at));

  const BOARD_FILTERS = [
    { id: "running", label: `进行中 ${runningTasks.length}`, items: runningTasks, empty: "当前没有正在进行或排队的任务" },
    { id: "failed", label: `失败`, errCount: recentFailed.length, items: recentFailed, empty: "近 24 小时没有失败的任务" },
    { id: "done", label: `最近完成 ${recentDone.length}`, items: recentDone, empty: "近 24 小时还没有完成的任务" },
  ];
  const boardFilter = BOARD_FILTERS.find((f) => f.id === store.homeTaskFilter) || (runningTasks.length ? BOARD_FILTERS[0] : recentFailed.length ? BOARD_FILTERS[1] : BOARD_FILTERS[2]);
  const BOARD_LIMIT = 8;

  const pendingMetaParts = [];
  if (confirms.length) pendingMetaParts.push(`待确认 ${confirms.length}`);
  if (authCount) pendingMetaParts.push(`批准 ${authCount}`);
  if (inputCount) pendingMetaParts.push(`追问 ${inputCount}`);

  // 尚未出现第一条任务时展示 3 步引导；本机 DeviceDaemon 自动登记电脑也不打断这条「先看回执」主线。
  const hasConnectedPeer = devices.length > 0 || agents.length > 0;
  const onboardingHtml = tasks.length === 0 ? renderFirstReceiptGuide({ hasConnectedPeer }) : "";

  container.innerHTML = `
    ${onboardingHtml}
    <section class="kpi-strip">
      <div class="kpi-cell" id="kpi-actions">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("inbox", 13)} 待我处理</span>
          <span class="status-dot ${totalPending ? "is-fail" : "is-ok"}"></span>
        </div>
        <div class="kpi-num ${totalPending ? "is-alert" : ""}">${totalPending}</div>
        <div class="kpi-meta">${totalPending ? pendingMetaParts.join(" · ") : "目前都很顺畅"}</div>
      </div>

      <div class="kpi-cell" id="kpi-tasks">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("activity", 13)} 任务进度</span>
          <span class="status-dot ${activeTasks.length ? "is-run" : "is-idle"}"></span>
        </div>
        <div class="kpi-num">${activeTasks.length} <span class="kpi-num-unit">进行中</span></div>
        <div class="kpi-meta">24h 完成 ${done24h}${fail24h ? ` · 未处理失败 ${fail24h}` : ""}</div>
      </div>

      <div class="kpi-cell" id="kpi-nodes">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("cpu", 13)} 设备与 Agent</span>
          <span class="status-dot ${onlineDevices || onlineAgents ? "is-ok" : "is-idle"}"></span>
        </div>
        <div class="kpi-num">${deviceKpi}</div>
        <div class="kpi-meta">Agent ${agentKpi} · 同时执行 ${activeSlots}/${totalSlots}</div>
      </div>

      <div class="kpi-cell" id="kpi-schedules">
        <div class="kpi-cell-head">
          <span class="kpi-label-text">${uiIcon("clock", 13)} 定时任务</span>
          <span class="status-dot ${abnormalCount ? "is-fail" : schedules.length ? "is-ok" : "is-idle"}"></span>
        </div>
        <div class="kpi-num ${abnormalCount ? "is-alert" : ""}">${scheduleKpiNum}</div>
        <div class="kpi-meta">${scheduleKpiMeta}</div>
      </div>
    </section>

    ${
      offlineEnabledDevices.length || abnormalCount
        ? `<section class="home-anomaly-strip" id="home-anomaly-strip">
            <span class="home-anomaly-label">${uiIcon("alert", 13)} 需关注异常：</span>
            <div class="home-anomaly-items">
              ${offlineEnabledDevices
                .slice(0, 4)
                .map(
                  (d) => `<button type="button" class="pill pill-danger home-anomaly-chip" data-focus-device="${escapeHtml(d.id)}" title="点击查看设备状态">电脑离线 · ${escapeHtml(d.name || d.id)} (${formatRelativeTime(d.last_seen_at)})</button>`
                )
                .join("")}
              ${
                offlineEnabledDevices.length > 4
                  ? `<button type="button" class="pill pill-danger home-anomaly-chip" data-anomaly-goto-agents="1">还有 ${offlineEnabledDevices.length - 4} 台设备离线 →</button>`
                  : ""
              }
              ${abnormalSchedules
                .slice(0, 4)
                .map(
                  (sch) => `<button type="button" class="pill pill-warning home-anomaly-chip" data-anomaly-goto-schedules="1" title="点击查看异常定时任务">定时异常 · ${escapeHtml(sch.name)}</button>`
                )
                .join("")}
              ${
                abnormalSchedules.length > 4
                  ? `<button type="button" class="pill pill-warning home-anomaly-chip" data-anomaly-goto-schedules="1">还有 ${abnormalSchedules.length - 4} 项定时异常 →</button>`
                  : ""
              }
            </div>
          </section>`
        : ""
    }

    ${
      totalPending
        ? `<section id="home-actions-section" style="margin-bottom:18px">
            <div class="section-header" style="margin-top:0">
              <h2 class="section-title">待我处理 <span class="section-count">${totalPending}</span></h2>
            </div>
            <div class="action-list">
              ${confirms.map((run) => renderConfirmCard(run, agentMap, controllerMap)).join("")}
              ${actions.map((t) => renderActionCard(t, agentMap)).join("")}
            </div>
          </section>`
        : ""
    }

    ${
      playbooks.length
        ? `<section class="playbook-quick-bar">
            <span class="playbook-quick-label">${uiIcon("sparkles", 13)} 场景模板一键协作：</span>
            ${playbooks
              .slice(0, 6)
              .map(
                (p) => `<button type="button" class="playbook-quick-btn" data-quick-playbook="${escapeHtml(p.id)}" title="${escapeHtml(p.description || p.name)}">
                  <span>${escapeHtml(p.icon || "✨")}</span>
                  <span>${escapeHtml(p.name)}</span>
                </button>`
              )
              .join("")}
          </section>`
        : ""
    }

    <div class="dashboard-grid">
      <div class="dashboard-main">
        <section class="panel">
          <div class="panel-head">
            <div class="row" style="gap:10px;flex-wrap:nowrap;min-width:0">
              <h2 class="panel-title">${uiIcon("cpu", 14)} 任务动态</h2>
              <div class="seg-control">
                ${BOARD_FILTERS.map(
                  (item) => `
                  <button type="button" class="seg-btn ${boardFilter.id === item.id ? "active" : ""}" data-home-task-filter="${item.id}">
                    ${escapeHtml(item.label)}${item.errCount ? `<span class="seg-err-count">${item.errCount}</span>` : ""}
                  </button>
                `
                ).join("")}
              </div>
            </div>
            <div class="row" style="gap:6px;flex-shrink:0">
              ${
                boardFilter.id === "failed" && recentFailed.length > 0
                  ? `<button type="button" class="btn btn-ghost btn-sm" id="home-resolve-all-failed" data-resolve-since="${cutoff24h}" data-resolve-count="${recentFailed.length}" title="将近 24 小时内的未处理失败标为已知晓">${uiIcon("check", 12)} 全部已知晓</button>`
                  : ""
              }
              <button type="button" class="btn btn-ghost btn-sm" id="home-goto-threads">全部记录 →</button>
            </div>
          </div>
          ${renderTaskFeed(boardFilter.items.slice(0, BOARD_LIMIT), agentMap, boardFilter.empty, controllerMap)}
          ${
            boardFilter.items.length > BOARD_LIMIT
              ? `<button type="button" class="board-more" id="home-board-more">还有 ${boardFilter.items.length - BOARD_LIMIT} 条，去任务记录查看 →</button>`
              : ""
          }
        </section>
      </div>

      <aside class="dashboard-side">
        ${renderNodeCapacityPanel(devices, agents)}
        ${renderScheduleSummaryPanel(schedules, agentMap)}
      </aside>
    </div>
  `;

  container.querySelector("#kpi-actions")?.addEventListener("click", () => {
    const actionsEl = container.querySelector("#home-actions-section");
    if (actionsEl) actionsEl.scrollIntoView({ behavior: "smooth", block: "start" });
    else setState({ activeTab: "threads" });
  });
  container.querySelector("#kpi-tasks")?.addEventListener("click", () => setState({ activeTab: "threads" }));
  container.querySelector("#kpi-nodes")?.addEventListener("click", () => setState({ activeTab: "agents" }));
  container.querySelector("#kpi-schedules")?.addEventListener("click", () => {
    setState(abnormalCount > 0 ? { activeTab: "schedules", scheduleFilter: "abnormal" } : { activeTab: "schedules" });
  });

  container.querySelectorAll("[data-anomaly-goto-agents]").forEach((el) => {
    el.addEventListener("click", () => setState({ activeTab: "agents" }));
  });
  container.querySelectorAll("[data-anomaly-goto-schedules]").forEach((el) => {
    el.addEventListener("click", () => setState({ activeTab: "schedules", scheduleFilter: "abnormal" }));
  });

  container.querySelector("#home-goto-threads")?.addEventListener("click", () => setState({ activeTab: "threads" }));
  container.querySelector("#home-board-more")?.addEventListener("click", () => {
    const threadFilter = boardFilter.id === "running" ? "active" : boardFilter.id === "failed" ? "failed" : "all";
    setState({ activeTab: "threads", threadFilter, threadPage: 1 });
  });
  container.querySelector("#home-goto-agents")?.addEventListener("click", () => setState({ activeTab: "agents" }));
  container.querySelector("#home-onboarding-add")?.addEventListener("click", () => {
    resetAddModalState("agent");
    setState({ showAddModal: "agent", showDispatchModal: false, showSettingsDrawer: false });
  });
  container.querySelector("#home-onboarding-dispatch")?.addEventListener("click", () => {
    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      showAddModal: null,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: [],
      dispatchContextId: "",
    });
  });
  container.querySelector("#home-goto-cloud")?.addEventListener("click", () => {
    setState({ activeTab: "agents", agentFilter: "cloud" });
  });
  container.querySelector("#home-goto-schedules")?.addEventListener("click", () => setState({ activeTab: "schedules" }));

  container.querySelectorAll("[data-quick-playbook]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-quick-playbook") || "";
      setState({
        showDispatchModal: true,
        dispatchMode: "template",
        dispatchPlaybookId: pid,
        dispatchPreselect: [],
        dispatchContextId: "",
      });
    });
  });

  container.querySelectorAll("[data-goto-schedules]").forEach((el) => {
    el.addEventListener("click", () => setState({ activeTab: "schedules" }));
  });

  container.querySelectorAll("[data-focus-device]").forEach((el) => {
    el.addEventListener("click", () => {
      const devId = el.getAttribute("data-focus-device");
      const nextCollapsed = (store.collapsedDeviceIds || []).filter((id) => id !== devId);
      setState({
        activeTab: "agents",
        agentFilter: "all",
        collapsedDeviceIds: nextCollapsed,
        focusDeviceId: devId,
      });
    });
  });

  container.querySelectorAll("[data-home-task-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ homeTaskFilter: btn.getAttribute("data-home-task-filter") });
    });
  });

  bindHomeEvents(container, refreshFn);
}

function bindHomeEvents(container, refreshFn) {
  container.querySelectorAll("[data-view-thread]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (
        e.target.closest("[data-cancel-task]") ||
        e.target.closest("[data-retry-task]") ||
        e.target.closest("[data-resolve-task]") ||
        e.target.closest(".attachment-bar")
      ) {
        return;
      }
      setState({ activeTab: "threads", selectedThreadId: el.getAttribute("data-view-thread"), selectedThreadDetail: null });
    });
  });

  bindWorkflowActionEvents(container, { prefix: "wf", reloadFn: refreshFn, cancelSource: "在首页概览" });

  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-cancel-task");
      if (btn.closest(".action-card") && !confirm("确认取消这个等待回复的任务吗？")) return;
      try {
        await api.cancelTask(id, "控制台概览取消任务");
        showToast("任务已取消");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-retry-task");
      try {
        const res = await api.retryTask(id);
        const dropped = Number(res?.dropped_attachments || 0);
        showToast(
          dropped > 0
            ? `已重新发起任务（原任务有 ${dropped} 个临时附件已过期未携带）`
            : "已重新发起任务"
        );
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-resolve-task]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-resolve-task");
      try {
        await api.resolveTask(id);
        showToast("已标为已知晓");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelector("#home-resolve-all-failed")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const sinceMs = Number(btn?.getAttribute?.("data-resolve-since") || 0) || undefined;
    const cnt = Number(btn?.getAttribute?.("data-resolve-count") || 0);
    if (!confirm(`确认将近 24 小时内的 ${cnt || "全部"} 条未处理失败标为已知晓吗？`)) return;
    try {
      const res = await api.resolveAllFailed(sinceMs ? { sinceMs } : {});
      showToast(res.resolved_count ? `已将 ${res.resolved_count} 条失败标为已知晓` : "当前没有未处理的失败任务");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  container.querySelectorAll("[data-decide-approve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-decide-approve");
      const note = container.querySelector(`[data-auth-note="${CSS.escape(id)}"]`)?.value || "";
      try {
        await api.decideApproval(id, "approve", note);
        showToast("已签名批准执行");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-decide-deny]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-decide-deny");
      const note = container.querySelector(`[data-auth-note="${CSS.escape(id)}"]`)?.value || "拒绝执行";
      try {
        await api.decideApproval(id, "deny", note);
        showToast("已拒绝该任务");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = form.getAttribute("data-reply-form");
      const text = new FormData(form).get("reply");
      try {
        await api.replyTask(id, String(text || "").trim());
        showToast("回复已发送，任务继续执行");
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}
