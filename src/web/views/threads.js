import { api } from "../api.js";
import { resetScheduleModalState } from "../components/schedule-modal.js";
import { bindWorkflowActionEvents, renderWorkflowActionControls } from "../components/workflow-actions.js";
import { agentAvatar, uiIcon } from "../icons.js";
import { renderMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  actorDisplayName,
  agentDisplayName,
  attachmentUniqueKey,
  bindAttachmentPreview,
  bindMarkdownCopy,
  buildControllerMap,
  copyText,
  escapeHtml,
  formatBytes,
  formatDateTime,
  formatRelativeTime,
  messageKindLabel,
  renderAttachmentsBar,
  showToast,
  sortAgentsForDisplay,
  stateLabel,
  stateTone,
  workflowStatusLabel,
  workflowStatusTone,
  uploadFilesToAttachments,
} from "../utils.js";

let loadingContextId = "";
const replyPendingFiles = new Map();
const rawMessageStore = new Map();
const rawViewMessageKeys = new Set();
const openRelayTaskIds = new Set();
const PLAIN_MSG_KINDS = new Set(["status", "error"]);

function countTaskUniqueAttachments(t) {
  const keys = new Set();
  for (const att of t.attachments || []) {
    keys.add(attachmentUniqueKey(att));
  }
  for (const m of t.messages || []) {
    for (const att of m.attachments || []) {
      keys.add(attachmentUniqueKey(att));
    }
  }
  return keys.size;
}

function getOrphanTaskAttachments(t) {
  const inMessages = new Set();
  for (const m of t.messages || []) {
    for (const att of m.attachments || []) {
      inMessages.add(attachmentUniqueKey(att));
    }
  }
  return (t.attachments || []).filter((att) => !inMessages.has(attachmentUniqueKey(att)));
}

function renderReplyPendingFilesHtml(taskId) {
  const files = replyPendingFiles.get(taskId) || [];
  return files
    .map(
      (f, idx) => `
    <span class="attachment-chip">
      <span>📎</span>
      <span class="attachment-name truncate">${escapeHtml(f.name)}</span>
      <span class="attachment-size">${escapeHtml(formatBytes(f.size))}</span>
      <button type="button" class="btn btn-ghost btn-sm attachment-action-btn" data-reply-file-rm="${escapeHtml(taskId)}:${idx}">×</button>
    </span>
  `
    )
    .join("");
}

function updateReplyPendingList(container, taskId) {
  const listEl = container.querySelector(`[data-reply-pending-list="${CSS.escape(taskId)}"]`);
  if (!listEl) return;
  listEl.innerHTML = renderReplyPendingFilesHtml(taskId);
  listEl.querySelectorAll("[data-reply-file-rm]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const raw = btn.getAttribute("data-reply-file-rm") || "";
      const sep = raw.lastIndexOf(":");
      const id = raw.slice(0, sep);
      const idx = Number(raw.slice(sep + 1));
      const cur = replyPendingFiles.get(id) || [];
      if (Number.isInteger(idx) && idx >= 0) {
        cur.splice(idx, 1);
        if (cur.length) replyPendingFiles.set(id, cur);
        else replyPendingFiles.delete(id);
        updateReplyPendingList(container, id);
      }
    });
  });
}

const THREAD_PAGE_SIZE = 12;
const THREAD_TASK_STEP = 5;
const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const FAILED_STATES = new Set(["failed", "rejected"]);

function threadUnresolvedFailCount(th) {
  if (Number.isFinite(Number(th?.unresolved_failed_count))) {
    return Number(th.unresolved_failed_count);
  }
  return Number(th?.states?.failed || 0) + Number(th?.states?.rejected || 0);
}

const THREAD_FILTERS = [
  { id: "all", label: "全部", match: () => true },
  { id: "pending", label: "待处理", match: (th) => th.pending_action_count > 0 || th.workflow?.status === "waiting_confirm" },
  { id: "active", label: "进行中", match: (th) => Boolean(th.states?.working || th.states?.submitted || th.workflow?.status === "running") },
  { id: "failed", label: "有失败", match: (th) => threadUnresolvedFailCount(th) > 0 || th.workflow?.status === "paused_error" },
];

function agentNameFromMap(agentMap, id) {
  const ag = agentMap.get(id);
  return ag ? agentDisplayName(ag, id) : id;
}

function threadMatchesSearch(th, q, agentName, actorName = null) {
  if (!q) return true;
  const fromLabel = typeof actorName === "function" && th.from_node ? actorName(th.from_node) : "";
  const hay = [th.title, th.context_id, th.from_node, fromLabel, th.workflow?.playbook_name, ...(th.agents || []).map(agentName)]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

function renderThreadStateSummary(th) {
  const states = th?.states || {};
  const parts = [
    ["working", "is-run", (states.working || 0) + (states.submitted || 0), "进行中"],
    ["pending", "is-warn", (states["input-required"] || 0) + (states["auth-required"] || 0), "待处理"],
    ["failed", "is-fail", threadUnresolvedFailCount(th), "未处理失败"],
    ["completed", "is-ok", states.completed || 0, "完成"],
  ].filter(([, , n]) => n > 0);
  return parts
    .map(([, cls, n, label]) => `<span class="thread-state-chip" title="${label} ${n}"><span class="status-dot ${cls}"></span>${n}</span>`)
    .join("");
}

function renderThreadItems(pageThreads, activeContextId, agentMap, agentName) {
  if (!pageThreads.length) return `<div class="panel-empty">没有符合条件的任务记录</div>`;
  return pageThreads
    .map(
      (th) => `
    <div class="thread-item ${th.context_id === activeContextId ? "active" : ""}" data-select-thread="${escapeHtml(th.context_id)}">
      <div class="thread-item-head">
        <strong class="truncate">${escapeHtml(th.title || th.context_id)}</strong>
        <span class="thread-item-time">${formatRelativeTime(th.updated_at)}</span>
      </div>
      <div class="thread-agents">
        <span class="avatar-stack">${(th.agents || [])
          .slice(0, 4)
          .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentName(id) }))
          .join("")}</span>
        <span class="muted truncate">${(th.agents || []).map((id) => escapeHtml(agentName(id))).join(" · ")}</span>
      </div>
      <div class="thread-item-foot">
        <span class="thread-state-summary">${renderThreadStateSummary(th)}</span>
        <span class="muted">
          ${th.workflow ? `<span class="pill ${workflowStatusTone(th.workflow.status)}">${escapeHtml(th.workflow.playbook_name || "多步协作")} · ${th.workflow.current_step_index + 1}/${th.workflow.total_steps}</span> ` : ""}
          ${th.task_count} 项${th.attachment_count ? ` · 📎 ${th.attachment_count}` : ""}${
            th.pending_action_count ? ` · <span class="thread-pending">${th.pending_action_count} 待处理</span>` : ""
          }
        </span>
      </div>
    </div>
  `
    )
    .join("");
}

export function renderThreadsView(container, refreshFn) {
  const s = store.state;
  if (!s) return;
  const threads = s.threads || [];
  if (!threads.length) {
    container.innerHTML = `<div class="empty-box">暂无任务记录。点击右上角「+ 发起任务」开始让 Agent 为你工作。</div>`;
    return;
  }

  const agentMap = new Map((s.agents || []).map((a) => [a.id, a]));
  const controllerMap = buildControllerMap(s);
  const enabledAgents = sortAgentsForDisplay((s.agents || []).filter((a) => a.enabled));
  const agentName = (id) => agentNameFromMap(agentMap, id);
  const actorName = (id) => actorDisplayName(id, agentMap, controllerMap);
  const filterId = THREAD_FILTERS.some((f) => f.id === store.threadFilter) ? store.threadFilter : "all";
  const byFilter = threads.filter(THREAD_FILTERS.find((f) => f.id === filterId).match);

  const activeContextId = store.selectedThreadId || byFilter[0]?.context_id || threads[0].context_id;
  if (store.selectedThreadDetail?.context_id !== activeContextId && loadingContextId !== activeContextId) {
    loadingContextId = activeContextId;
    void api.getThread(activeContextId).then((res) => {
      loadingContextId = "";
      setState({ selectedThreadId: activeContextId, selectedThreadDetail: res.thread });
    }).catch(() => {
      loadingContextId = "";
    });
  }
  const detail = store.selectedThreadDetail?.context_id === activeContextId ? store.selectedThreadDetail : null;
  const counts = Object.fromEntries(THREAD_FILTERS.map((f) => [f.id, threads.filter(f.match).length]));

  container.innerHTML = `
    <div class="thread-layout">
      <aside class="thread-sidebar">
        <div class="thread-toolbar">
          <label class="thread-search">
            ${uiIcon("search", 14)}
            <input type="search" id="thread-search" placeholder="搜索任务标题、Agent 或记录编号" value="${escapeHtml(store.threadSearch || "")}" />
          </label>
          <div class="seg-control thread-filter">
            ${THREAD_FILTERS.map(
              (f) => `<button type="button" class="seg-btn ${filterId === f.id ? "active" : ""}" data-thread-filter="${f.id}">${f.label}${
                f.id === "all" || counts[f.id] ? ` <span class="${f.id === "failed" || f.id === "pending" ? "seg-err-count" : ""}">${counts[f.id]}</span>` : ""
              }</button>`
            ).join("")}
          </div>
        </div>
        <div class="thread-list" id="thread-list"></div>
        <div class="thread-pager" id="thread-pager"></div>
      </aside>

      <div class="card thread-detail">
        ${
          detail
            ? renderThreadDetail(detail, agentMap, enabledAgents, controllerMap)
            : `<div class="muted" style="padding:30px;text-align:center">正在加载协作详情...</div>`
        }
      </div>
    </div>
  `;

  const listEl = container.querySelector("#thread-list");
  const pagerEl = container.querySelector("#thread-pager");

  const renderListRegion = () => {
    const q = String(store.threadSearch || "").trim().toLowerCase();
    const matched = byFilter.filter((th) => threadMatchesSearch(th, q, agentName, actorName));
    const pageCount = Math.max(1, Math.ceil(matched.length / THREAD_PAGE_SIZE));
    const page = Math.min(Math.max(Number(store.threadPage) || 1, 1), pageCount);
    store.threadPage = page;
    const start = (page - 1) * THREAD_PAGE_SIZE;
    listEl.innerHTML = renderThreadItems(matched.slice(start, start + THREAD_PAGE_SIZE), activeContextId, agentMap, agentName);
    pagerEl.innerHTML =
      matched.length > THREAD_PAGE_SIZE
        ? `<button type="button" class="btn btn-ghost btn-sm btn-icon" data-thread-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页">${uiIcon("chevron-right", 14, "is-flipped")}</button>
           <span class="thread-pager-text">第 <strong>${page}</strong> / ${pageCount} 页 · 共 ${matched.length} 条记录</span>
           <button type="button" class="btn btn-ghost btn-sm btn-icon" data-thread-page="${page + 1}" ${page >= pageCount ? "disabled" : ""} aria-label="下一页">${uiIcon("chevron-right", 14)}</button>`
        : matched.length
          ? `<span class="thread-pager-text">共 ${matched.length} 条记录</span>`
          : "";

    listEl.querySelectorAll("[data-select-thread]").forEach((el) => {
      el.addEventListener("click", () => {
        const cid = el.getAttribute("data-select-thread");
        setState({ selectedThreadId: cid, selectedThreadDetail: null });
      });
    });
    pagerEl.querySelectorAll("[data-thread-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.threadPage = Number(btn.getAttribute("data-thread-page"));
        renderListRegion();
        listEl.scrollIntoView({ block: "nearest" });
      });
    });
  };
  renderListRegion();

  container.querySelector("#thread-search")?.addEventListener("input", (e) => {
    store.threadSearch = e.target.value;
    store.threadPage = 1;
    renderListRegion();
  });
  container.querySelectorAll("[data-thread-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ threadFilter: btn.getAttribute("data-thread-filter"), threadPage: 1 });
    });
  });

  container.querySelector("[data-thread-more]")?.addEventListener("click", (e) => {
    const cid = e.currentTarget.getAttribute("data-thread-more");
    store.threadTaskVisible = { ...(store.threadTaskVisible || {}), [cid]: visibleTaskCount(cid) + THREAD_TASK_STEP };
    setState({});
  });

  bindThreadActions(container, refreshFn);
}

function visibleTaskCount(contextId) {
  return Number(store.threadTaskVisible?.[contextId]) || THREAD_TASK_STEP;
}

function renderWorkflowBanner(wf, tasks, agentMap, allRuns = [], controllerMap = null) {
  if (!wf) return "";
  const steps = Array.isArray(wf.steps) ? wf.steps : [];
  const stepStates = Array.isArray(wf.step_states) ? wf.step_states : [];
  const curIdx = Number(wf.current_step_index ?? 0);
  const bannerCls =
    wf.status === "waiting_confirm"
      ? "is-waiting"
      : wf.status === "paused_error"
        ? "is-error"
        : wf.status === "completed"
          ? "is-done"
          : "";

  const lastStepTaskIds = stepStates[steps.length - 1]?.task_ids || [];
  const finalAtts = [];
  for (const tid of lastStepTaskIds) {
    const t = tasks.find((x) => x.id === tid);
    if (t?.receipt?.attachments) finalAtts.push(...t.receipt.attachments);
  }

  let confirmPreviewHtml = "";
  if (wf.status === "waiting_confirm") {
    const curTaskIds = stepStates[curIdx]?.task_ids || [];
    const previewParts = [];
    for (const tid of curTaskIds) {
      const t = tasks.find((x) => x.id === tid);
      if (t?.state === "completed") {
        const txt = t.receipt?.text || t.receipt?.summary || "";
        if (txt) {
          previewParts.push(curTaskIds.length > 1 ? `**${actorDisplayName(t.to_agent_id, agentMap, controllerMap)}**：\n${txt}` : txt);
        }
      }
    }
    const previewText = previewParts.join("\n\n") || stepStates[curIdx]?.summary || "";
    if (previewText) {
      confirmPreviewHtml = `<div class="action-prompt md-content" style="margin:6px 0">${renderMarkdown(previewText.slice(0, 2400)) || escapeHtml(previewText)}</div>`;
    }
  }

  const olderRuns = Array.isArray(allRuns) ? allRuns.filter((r) => r && r.id !== wf.id) : [];

  return `
    ${
      wf.status === "completed" && wf.final_summary
        ? `<div class="wf-final-card">
            <div class="row-between" style="margin-bottom:8px">
              <strong style="font-size:14px">${uiIcon("check", 14)} 最终总结</strong>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-wf-final">复制最终总结</button>
            </div>
            <div class="md-content" id="wf-final-content">${renderMarkdown(wf.final_summary)}</div>
            ${renderAttachmentsBar(finalAtts)}
          </div>`
        : ""
    }

    <div class="wf-banner ${bannerCls}">
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <div class="row" style="gap:8px">
          <span class="pill ${workflowStatusTone(wf.status)}">${workflowStatusLabel(wf.status)}</span>
          <strong style="font-size:13px">${escapeHtml(wf.playbook_name || "多步协作")}</strong>
          <span class="muted" style="font-size:12px">进度 ${Math.min(curIdx + 1, steps.length)}/${steps.length}</span>
        </div>
        ${
          wf.status === "running"
            ? `<button type="button" class="btn btn-sm btn-danger" data-thread-wf-cancel="${escapeHtml(wf.id)}">终止协作</button>`
            : ""
        }
      </div>

      <div class="wf-stepper">
        ${steps
          .map((st, idx) => {
            const ss = stepStates[idx] || {};
            const stStatus = ss.status || "pending";
            const nodeCls =
              stStatus === "completed"
                ? "is-completed"
                : stStatus === "running"
                  ? "is-running"
                  : stStatus === "waiting_confirm"
                    ? "is-waiting"
                    : stStatus === "paused_error"
                      ? "is-error"
                      : "";
            const mark =
              stStatus === "completed"
                ? "✓"
                : stStatus === "running"
                  ? "●"
                  : stStatus === "waiting_confirm"
                    ? "⏸"
                    : stStatus === "paused_error"
                      ? "!"
                      : "○";
            const stepAgents = Array.isArray(st.agents) ? st.agents : [];
            return `
              <div class="wf-step-node ${nodeCls}">
                <div class="wf-step-head">
                  <span class="truncate">${idx + 1}. ${escapeHtml(st.name)}</span>
                  <span>${mark}${ss.round > 1 ? ` · 第${ss.round}轮` : ""}</span>
                </div>
                <div class="wf-step-agents">
                  <span class="avatar-stack">${stepAgents.slice(0, 3).map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs" })).join("")}</span>
                  <span class="truncate">${stepAgents.map((id) => escapeHtml(actorDisplayName(id, agentMap, controllerMap))).join("、")}</span>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>

      ${confirmPreviewHtml}
      ${renderWorkflowActionControls(wf, { prefix: "thread-wf" })}
    </div>

    ${
      olderRuns.length
        ? `<details class="adv-details" style="margin-bottom:10px">
            <summary>查看本记录的更早协作轮次（${olderRuns.length} 次）</summary>
            <div class="stack-sm">
              ${olderRuns
                .map(
                  (r) => `<div class="row-between card" style="padding:8px 10px;background:var(--surface)">
                    <div class="row" style="gap:8px;min-width:0">
                      <span class="pill ${workflowStatusTone(r.status)}">${workflowStatusLabel(r.status)}</span>
                      <span class="truncate" style="font-size:12px">${escapeHtml(r.playbook_name || r.title || "多步协作")}</span>
                    </div>
                    <span class="muted" style="font-size:11px">第 ${Math.min(Number(r.current_step_index ?? 0) + 1, (r.steps || []).length)}/${(r.steps || []).length} 步</span>
                  </div>`
                )
                .join("")}
            </div>
          </details>`
        : ""
    }
  `;
}

function renderRelayInlineBox(t, enabledAgents) {
  return `
    <form class="relay-inline-box stack-sm" data-relay-form="${escapeHtml(t.id)}">
      <div class="row-between">
        <strong style="font-size:12px">接力交给下一位 Agent（自动带上本条完整结果与附件）</strong>
        <button type="button" class="btn btn-ghost btn-sm" data-toggle-relay="${escapeHtml(t.id)}">收起</button>
      </div>
      <div class="step-agent-pills">
        ${enabledAgents
          .map(
            (ag) => `
          <label class="step-agent-pill">
            <input type="checkbox" name="relay_to" value="${escapeHtml(ag.id)}" />
            ${agentAvatar(ag, { size: "xs" })}
            <span>${escapeHtml(agentDisplayName(ag, ag.id))}</span>
          </label>
        `
          )
          .join("")}
      </div>
      <div class="hidden" data-relay-sum-wrap="${escapeHtml(t.id)}">
        <label class="field">
          <span>已选多位接力对象，全部完成后是否自动汇总成一份最终总结？</span>
          <select name="summarize_by">
            <option value="" selected>各自单独回复，不需要汇总（默认）</option>
            ${enabledAgents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}">自动交给「${escapeHtml(agentDisplayName(a, a.id))}」汇总${a.role === "leader" ? "（总管）" : ""}</option>`
              )
              .join("")}
          </select>
        </label>
      </div>
      <div class="row" style="gap:8px">
        <input type="text" name="instruction" placeholder="补充接力要求（可选，如：请根据上述结果帮我写一版总结）" />
        <button type="submit" class="btn btn-sm btn-primary" style="white-space:nowrap">立即交棒</button>
      </div>
    </form>
  `;
}

function renderThreadDetail(detail, agentMap = new Map(), enabledAgents = [], controllerMap = null) {
  rawMessageStore.clear();
  const total = detail.tasks.length;
  const visible = Math.min(total, visibleTaskCount(detail.context_id));
  const hidden = total - visible;
  const shownTasks = detail.tasks.slice(total - visible);
  const doneCount = detail.tasks.filter((t) => t.state === "completed").length;
  const wf = detail.workflow_run || null;
  const wfActive = wf && ["running", "waiting_confirm", "paused_error"].includes(wf.status);
  const canDeleteThread = !wfActive && detail.tasks.every((t) => TERMINAL_STATES.has(t.state));
  const canMakeSchedule = total > 0 || Boolean(wf);

  return `
    <div class="thread-detail-head">
      <div style="min-width:0">
        <h2 class="thread-detail-title">${escapeHtml(detail.title)}</h2>
        <div class="thread-detail-meta">
          <span class="avatar-stack">${detail.agents
            .slice(0, 6)
            .map((id) => agentAvatar(agentMap.get(id) || { id }, { size: "xs", title: agentNameFromMap(agentMap, id) }))
            .join("")}</span>
          <span>共 ${total} 项执行 · 完成 ${doneCount}</span>
          <span>发起人：${escapeHtml(actorDisplayName(detail.from_node, agentMap, controllerMap))}</span>
          <button type="button" class="msg-head-btn mono" data-copy-ctx="${escapeHtml(detail.context_id)}" title="点击复制记录编号">${escapeHtml(detail.context_id)}</button>
        </div>
      </div>
      <div class="thread-detail-actions">
        ${
          canMakeSchedule
            ? `<button type="button" class="btn btn-secondary btn-sm" id="thread-make-schedule-btn" title="基于此任务的参数一键创建定时任务">
                ${uiIcon("clock", 12)} 设为定时
              </button>`
            : ""
        }
        <button class="btn btn-primary btn-sm" id="thread-continue-btn" data-ctx="${escapeHtml(detail.context_id)}" data-agents="${escapeHtml(detail.agents.join(","))}">
          ${uiIcon("plus", 12)} 在此记录继续派任务
        </button>
        ${
          canDeleteThread
            ? `<button type="button" class="btn btn-ghost btn-sm btn-icon btn-danger-ghost" data-delete-thread="${escapeHtml(detail.context_id)}" title="删除整条记录" aria-label="删除整条记录">${uiIcon("trash", 14)}</button>`
            : ""
        }
      </div>
    </div>

    ${renderWorkflowBanner(wf, detail.tasks, agentMap, detail.workflow_runs || [], controllerMap)}

    ${
      hidden > 0
        ? `<button type="button" class="thread-more-btn" data-thread-more="${escapeHtml(detail.context_id)}">
            ${uiIcon("chevron-down", 13, "is-flipped-v")} 显示更早的 ${Math.min(hidden, THREAD_TASK_STEP)} 项记录 <span class="muted">（还有 ${hidden} 项）</span>
          </button>`
        : ""
    }

    <div class="stack-md">
      ${shownTasks
        .map((t) => {
          const taskAttCount = countTaskUniqueAttachments(t);
          const orphanAtts = getOrphanTaskAttachments(t);
          const isTerminal = TERMINAL_STATES.has(t.state);
          const isFailed = FAILED_STATES.has(t.state);
          const isResolvedFail = isFailed && Boolean(t.resolved_at);
          const canRetry = isFailed || t.state === "canceled";
          const pillHtml = isResolvedFail
            ? `<span class="pill" title="该失败已处理，不再触发告警">${escapeHtml(stateLabel(t.state))} · 已处理</span>`
            : `<span class="pill ${stateTone(t.state)}">${stateLabel(t.state)}</span>`;
          const stepLabel = t.step_index !== null && t.step_index !== undefined && wf?.steps?.[t.step_index]
            ? `<span class="tag-subtle">第 ${Number(t.step_index) + 1} 步 · ${escapeHtml(wf.steps[t.step_index].name)}</span>`
            : "";

          return `
        <div class="card thread-task-card${isResolvedFail ? " is-resolved-fail" : ""}" style="background:var(--bg);padding:14px">
          <div class="row-between">
            <div class="row" style="flex-wrap:wrap">
              ${pillHtml}
              ${stepLabel}
              <strong>${escapeHtml(t.title)}</strong>
              <span class="thread-task-target" title="${escapeHtml(agentNameFromMap(agentMap, t.to_agent_id))}">${uiIcon("arrow-right", 12)}${agentAvatar(agentMap.get(t.to_agent_id) || { id: t.to_agent_id }, { size: "xs" })}<span>${escapeHtml(agentNameFromMap(agentMap, t.to_agent_id))}</span></span>
              ${
                t.model
                  ? `<span class="chip chip-model">${escapeHtml(t.model)}</span>`
                  : t.receipt?.data?.actual_model
                    ? `<span class="chip chip-model chip-model-auto" title="工具实际使用模型">${escapeHtml(t.receipt.data.actual_model)}</span>`
                    : ""
              }
              ${t.thinking_level ? `<span class="chip chip-thinking" title="思考等级">${escapeHtml(t.thinking_level)}</span>` : ""}
              ${taskAttCount ? `<span class="attachment-tag">📎 ${taskAttCount}</span>` : ""}
            </div>
            <div class="row" style="gap:6px;flex-shrink:0">
              ${
                t.state === "completed" && enabledAgents.length
                  ? `<button type="button" class="btn btn-sm btn-secondary" data-toggle-relay="${escapeHtml(t.id)}">接力给下一位 →</button>`
                  : ""
              }
              ${
                !isTerminal
                  ? `<button type="button" class="btn btn-sm btn-danger" data-cancel-task="${escapeHtml(t.id)}">取消任务</button>`
                  : `
                    ${
                      canRetry
                        ? `<button type="button" class="btn btn-sm ${isFailed && !isResolvedFail ? "btn-secondary" : "btn-ghost"}" data-retry-task="${escapeHtml(t.id)}">${uiIcon("retry", 12)} 重试</button>`
                        : ""
                    }
                    ${
                      isFailed && !isResolvedFail
                        ? `<button type="button" class="btn btn-sm btn-ghost" data-resolve-task="${escapeHtml(t.id)}">${uiIcon("check", 12)} 已处理</button>`
                        : ""
                    }
                    <button type="button" class="btn btn-sm btn-ghost btn-icon btn-danger-ghost" data-delete-task="${escapeHtml(t.id)}" title="删除这条记录" aria-label="删除任务">${uiIcon("trash", 13)}</button>
                  `
              }
            </div>
          </div>

          ${orphanAtts.length ? `<div style="margin-top:8px">${renderAttachmentsBar(orphanAtts)}</div>` : ""}

          <div class="msg-timeline">
            ${(t.messages || [])
              .filter((m) => m.kind !== "status")
              .map((m, mIdx) => {
                const actorName = actorDisplayName(m.from_node, agentMap, controllerMap);
                const kindLabel = messageKindLabel(m.kind);
                const cls =
                  m.kind === "receipt"
                    ? "is-receipt"
                    : m.kind === "error"
                      ? "is-error"
                      : m.kind === "auth_request" || m.kind === "auth_decision" || m.kind === "question"
                        ? "is-auth"
                        : "";
                const hasBodyText = typeof m.body === "string" && m.body.trim().length > 0;
                const rawText = hasBodyText ? m.body : JSON.stringify(m.data || {});
                const canRenderMd = hasBodyText && !PLAIN_MSG_KINDS.has(m.kind);
                const msgKey = String(m.id || `${t.id}:${mIdx}`);
                rawMessageStore.set(msgKey, rawText);
                const showRaw = rawViewMessageKeys.has(msgKey);
                const bodyHtml =
                  canRenderMd && !showRaw
                    ? `<div class="msg-body md-content" data-msg-body="${escapeHtml(msgKey)}">${renderMarkdown(rawText)}</div>`
                    : `<div class="msg-body" data-msg-body="${escapeHtml(msgKey)}">${escapeHtml(rawText)}</div>`;
                return `
                  <div class="msg-bubble ${cls}">
                    <div class="msg-head">
                      <span><strong>${escapeHtml(actorName)}</strong> · ${escapeHtml(kindLabel)} ${m.signature ? "· 已防伪验证 ✓" : ""}</span>
                      <span class="msg-head-right">
                        ${
                          canRenderMd
                            ? `<button type="button" class="msg-head-btn" data-toggle-msg-raw="${escapeHtml(msgKey)}" title="切换排版与纯文本">${showRaw ? "排版" : "原文"}</button>`
                            : ""
                        }
                        <button type="button" class="msg-head-btn" data-copy-msg="${escapeHtml(msgKey)}" title="复制正文">复制</button>
                        <span>${formatDateTime(m.created_at)}</span>
                      </span>
                    </div>
                    ${bodyHtml}
                    ${renderAttachmentsBar(m.attachments || [])}
                  </div>
                `;
              })
              .join("")}
          </div>

          ${openRelayTaskIds.has(t.id) && enabledAgents.length ? renderRelayInlineBox(t, enabledAgents) : ""}

          ${
            t.state === "auth-required"
              ? `<div class="stack-sm" style="margin-top:10px">
                  <div class="row-between">
                    <input type="text" placeholder="备注说明..." data-thread-note="${escapeHtml(t.id)}" style="max-width:300px" />
                    <div class="row">
                      <button class="btn btn-sm btn-danger" data-thread-deny="${escapeHtml(t.id)}">拒绝</button>
                      <button class="btn btn-sm btn-primary" data-thread-approve="${escapeHtml(t.id)}" title="将使用你的专属密钥签名确认放行">批准执行</button>
                    </div>
                  </div>
                  <div class="muted" style="font-size:11px">安全提示：点击「批准执行」会使用你的专属密钥签名确认，仅你本人可操作。</div>
                </div>`
              : t.state === "input-required"
                ? `<form class="stack-sm" style="margin-top:10px" data-thread-reply="${escapeHtml(t.id)}">
                    <div class="row">
                      <input type="text" name="body" placeholder="输入补充说明..." />
                      <input type="file" multiple class="hidden" data-reply-file-input="${escapeHtml(t.id)}" />
                      <button type="button" class="btn btn-sm btn-secondary" data-reply-file-btn="${escapeHtml(t.id)}" style="white-space:nowrap">📎 附件</button>
                      <button type="submit" class="btn btn-sm btn-primary" style="white-space:nowrap">回复并继续</button>
                    </div>
                    <div class="attachment-pending-list" data-reply-pending-list="${escapeHtml(t.id)}">${renderReplyPendingFilesHtml(t.id)}</div>
                  </form>`
                : ""
          }
        </div>
      `;
        })
        .join("")}
    </div>
  `;
}

export function extractSchedulePrefillFromThread(detail, playbooks = []) {
  if (!detail) return null;
  const wf = detail.workflow_run || (Array.isArray(detail.workflow_runs) ? detail.workflow_runs[0] : null) || null;
  const baseName = String(detail.title || wf?.title || "").trim();

  if (wf?.playbook_id) {
    const stepAgents = {};
    const presentKeys = new Set();
    for (const st of wf.steps || []) {
      if (st?.key) {
        presentKeys.add(st.key);
        stepAgents[st.key] = Array.isArray(st.agents) ? [...st.agents] : [];
      }
    }
    const pb = (playbooks || []).find((p) => p.id === wf.playbook_id);
    const skipSteps = pb
      ? (pb.steps || []).filter((s) => !presentKeys.has(s.key)).map((s) => s.key)
      : [];
    return {
      mode: "playbook",
      name: baseName,
      playbook_id: wf.playbook_id,
      step_agents: stepAgents,
      skip_steps: skipSteps,
      skip_confirm: true,
      input_text: String(wf.goal_text || "").trim(),
    };
  }

  if (wf && Array.isArray(wf.steps) && wf.steps.length === 2 && (wf.steps[0]?.agents?.length || 0) >= 2 && wf.steps[1]?.agents?.length === 1) {
    return {
      mode: "fanout_summarize",
      name: baseName,
      to: [...wf.steps[0].agents],
      summarize_by: wf.steps[1].agents[0],
      summarize_prompt: String(wf.steps[1].instruction || "").trim(),
      input_text: String(wf.goal_text || wf.steps[0].instruction || "").trim(),
    };
  }

  const tasks = Array.isArray(detail.tasks) ? detail.tasks : [];
  if (!tasks.length) {
    return { mode: "direct", name: baseName, to: [...(detail.agents || [])], input_text: baseName };
  }
  const firstCreated = Number(tasks[0]?.created_at || 0);
  const firstRound = tasks.filter(
    (t) => !t.parent_task_id && Math.abs(Number(t.created_at || 0) - firstCreated) <= 2000
  );
  const pickTasks = firstRound.length ? firstRound : [tasks[0]];
  const to = [...new Set(pickTasks.map((t) => t.to_agent_id).filter(Boolean))];
  return {
    mode: "direct",
    name: baseName,
    to,
    input_text: String(pickTasks[0]?.input_text || baseName).trim(),
  };
}

function bindThreadActions(container, refreshFn) {
  container.querySelector("#thread-make-schedule-btn")?.addEventListener("click", () => {
    const prefill = extractSchedulePrefillFromThread(store.selectedThreadDetail, store.state?.playbooks || []);
    if (!prefill) return;
    resetScheduleModalState("hub", prefill);
    setState({ showScheduleModal: "hub", scheduleModalPrefill: prefill });
  });

  const contBtn = container.querySelector("#thread-continue-btn");
  contBtn?.addEventListener("click", () => {
    const ctx = contBtn.getAttribute("data-ctx") || "";
    const agents = (contBtn.getAttribute("data-agents") || "").split(",").filter(Boolean);
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchContextId: ctx,
      dispatchPreselect: agents,
    });
  });

  container.querySelectorAll("[data-copy-ctx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void copyText(btn.getAttribute("data-copy-ctx") || "", "已复制记录编号");
    });
  });

  container.querySelector("#btn-copy-wf-final")?.addEventListener("click", () => {
    const text = store.selectedThreadDetail?.workflow_run?.final_summary || "";
    if (text) void copyText(text, "已复制最终结论");
  });

  const reloadThreadAndState = async () => {
    if (store.selectedThreadId) {
      const r = await api.getThread(store.selectedThreadId);
      setState({ selectedThreadDetail: r.thread });
    }
    await refreshFn();
  };

  bindWorkflowActionEvents(container, { prefix: "thread-wf", reloadFn: reloadThreadAndState, cancelSource: "在协作详情页" });

  container.querySelectorAll("[data-toggle-relay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.getAttribute("data-toggle-relay");
      if (openRelayTaskIds.has(tid)) openRelayTaskIds.delete(tid);
      else openRelayTaskIds.add(tid);
      renderThreadsView(container, refreshFn);
    });
  });

  container.querySelectorAll("[data-relay-form]").forEach((form) => {
    const tid = form.getAttribute("data-relay-form");
    const sumWrap = form.querySelector(`[data-relay-sum-wrap="${CSS.escape(tid)}"]`);
    form.querySelectorAll('input[name="relay_to"]').forEach((chk) => {
      chk.addEventListener("change", () => {
        const cnt = form.querySelectorAll('input[name="relay_to"]:checked').length;
        sumWrap?.classList.toggle("hidden", cnt < 2);
      });
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const targets = fd.getAll("relay_to").map(String).filter(Boolean);
      if (!targets.length) {
        showToast("请至少选择 1 位下一棒 Agent", true);
        return;
      }
      const summarizeBy = targets.length >= 2 ? String(fd.get("summarize_by") || "").trim() : "";
      const instruction = String(fd.get("instruction") || "").trim();
      try {
        await api.relayTask(tid, {
          to: targets,
          instruction,
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
        });
        openRelayTaskIds.delete(tid);
        showToast("已接力交给下一位继续");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api.cancelTask(btn.getAttribute("data-cancel-task"), "控制台手动取消");
        showToast("任务已取消");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api.retryTask(btn.getAttribute("data-retry-task"));
        const dropped = Number(res?.dropped_attachments || 0);
        showToast(
          dropped > 0
            ? `已重新发起任务（原任务有 ${dropped} 个临时附件已过期未携带）`
            : "已重新发起任务"
        );
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-resolve-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api.resolveTask(btn.getAttribute("data-resolve-task"));
        showToast("已标为已处理");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-delete-task]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认删除这条任务记录吗？将一并删除该任务下的全部聊天和附件关联，删除后不可恢复。")) return;
      const id = btn.getAttribute("data-delete-task");
      const wasOnlyTask = (store.selectedThreadDetail?.tasks?.length || 0) <= 1;
      try {
        await api.deleteTask(id);
        showToast("任务记录已删除");
        if (wasOnlyTask) {
          setState({ selectedThreadId: null, selectedThreadDetail: null });
          await refreshFn();
        } else {
          await reloadThreadAndState();
        }
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-delete-thread]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认删除整条协作记录吗？将一并清理其下所有任务和附件关联，删除后不可恢复。")) return;
      const cid = btn.getAttribute("data-delete-thread");
      try {
        await api.deleteThread(cid);
        showToast("协作记录已删除");
        setState({ selectedThreadId: null, selectedThreadDetail: null });
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-thread-approve]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-thread-approve");
      const note = container.querySelector(`[data-thread-note="${CSS.escape(id)}"]`)?.value || "";
      try {
        await api.decideApproval(id, "approve", note);
        showToast("已签名批准执行");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-thread-deny]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-thread-deny");
      const note = container.querySelector(`[data-thread-note="${CSS.escape(id)}"]`)?.value || "拒绝";
      try {
        await api.decideApproval(id, "deny", note);
        showToast("已拒绝");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-reply-file-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-reply-file-btn");
      const input = container.querySelector(`[data-reply-file-input="${CSS.escape(id)}"]`);
      input?.click();
    });
  });

  container.querySelectorAll("[data-reply-file-input]").forEach((input) => {
    input.addEventListener("change", () => {
      const id = input.getAttribute("data-reply-file-input");
      const cur = replyPendingFiles.get(id) || [];
      for (const f of Array.from(input.files || [])) {
        const dup = cur.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified);
        if (!dup) cur.push(f);
      }
      replyPendingFiles.set(id, cur);
      input.value = "";
      updateReplyPendingList(container, id);
    });
  });

  for (const form of container.querySelectorAll("[data-thread-reply]")) {
    const id = form.getAttribute("data-thread-reply");
    if (id) updateReplyPendingList(container, id);
  }

  container.querySelectorAll("[data-thread-reply]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = form.getAttribute("data-thread-reply");
      const text = String(new FormData(form).get("body") || "").trim();
      const files = replyPendingFiles.get(id) || [];
      if (!text && !files.length) {
        showToast("请输入补充说明或附加文件", true);
        return;
      }
      try {
        const uploaded = await uploadFilesToAttachments(files, { taskId: id });
        await api.replyTask(id, text, uploaded);
        replyPendingFiles.delete(id);
        showToast("已发送回复");
        await reloadThreadAndState();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll("[data-toggle-msg-raw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-toggle-msg-raw") || "";
      if (!key || !rawMessageStore.has(key)) return;
      const bodyEl = container.querySelector(`[data-msg-body="${CSS.escape(key)}"]`);
      if (!bodyEl) return;
      const nextRaw = !rawViewMessageKeys.has(key);
      if (nextRaw) {
        rawViewMessageKeys.add(key);
        bodyEl.classList.remove("md-content");
        bodyEl.textContent = rawMessageStore.get(key) || "";
        btn.textContent = "排版";
      } else {
        rawViewMessageKeys.delete(key);
        bodyEl.classList.add("md-content");
        bodyEl.innerHTML = renderMarkdown(rawMessageStore.get(key) || "");
        bindMarkdownCopy(bodyEl);
        btn.textContent = "原文";
      }
    });
  });

  container.querySelectorAll("[data-copy-msg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-copy-msg") || "";
      if (!key || !rawMessageStore.has(key)) return;
      void copyText(rawMessageStore.get(key) || "", "已复制正文");
    });
  });

  bindMarkdownCopy(container);
  bindAttachmentPreview(container);
}
